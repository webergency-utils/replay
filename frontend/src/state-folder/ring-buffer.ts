import
{
    OP_NAMES,
    cloneVisualStyleRecord,
    collectEventStyleRefs,
    encodeReplayFrame,
    estimateCompactEventBytes,
    estimateCompactStyleBytes,
    expandTransitiveStyleIds
}
    from '../codec';
import
{
    DEFAULT_RING_BUFFER_MS,
    REPLAY_CAPTURE_MODE,
    REPLAY_PROTOCOL_VERSION
}
    from '../constants';
import type
{
    DecodedReplayFrame,
    ReplayAnimationEvent,
    ReplayEvent,
    ReplayRecording,
    ReplaySnapshotEvent,
    ReplayStats,
    VisualBox,
    VisualStyleRecord
}
    from '../types';
import { interpolateAnimationKeyframeAt } from './easing-color';
import
{
    applyKeyframeGeometryToBox,
    buildSnapshotFromFolded,
    cloneReplayEvent,
    computeRecordingDuration,
    foldEventsToState,
    insertReplayEventSorted,
    sliceAnimationAtCutoff
}
    from './folder';
import { eventEndTs } from './keyframer';

const [ T_SNAP, T_PATCH, T_PTR, T_CLICK, , , , T_ERR, T_ANIM, T_FLAW, T_HOVER ] = OP_NAMES;
const { max }                                                                    = Math;
const objKeys                                                                    = Object.keys;

export type RingBufferExportContext
    =
        {
            styles       : Record<number, VisualStyleRecord>
            rootStyle  ? : VisualStyleRecord
            /** Root style in effect at a given time; the clip header must describe the clip start, not the export moment. */
            rootStyleAt? : ( timestampMs: number ) => VisualStyleRecord | undefined
            sessionId  ? : string
            frameNumber? : number
            createdAt  ? : number
        };

type CachedStyleTuple
    = [ number | undefined, number, number, number, number ];

function measureTransitiveStyles(
    styles: Record<number, VisualStyleRecord>,
    seedIds: Iterable<number>,
    prunedOut?: Record<number, VisualStyleRecord>
): [ number, number ]
{
    const expanded = expandTransitiveStyleIds( styles, seedIds );
    let bytes      = 0;

    for( const id of expanded )
    {
        const record = styles[ id ];

        if( record != null )
        {
            const target = prunedOut
                ? ( prunedOut[ id ] = cloneVisualStyleRecord( record ))
                : record;
            bytes += estimateCompactStyleBytes( target );
        }
    }

    return [ expanded.size, bytes ];
}

export function pickReferencedStyles(
    styles: Record<number, VisualStyleRecord>,
    events: readonly ReplayEvent[]
): Record<number, VisualStyleRecord>
{
    const pruned: Record<number, VisualStyleRecord> = {};
    measureTransitiveStyles( styles, collectEventStyleRefs( events ), pruned );

    return pruned;
}

function buildReplayStats(
    context: RingBufferExportContext,
    offsetMs: number,
    rootStyle: VisualStyleRecord | undefined,
    totalDomNodes: number,
    capturedBoxes: number,
    skippedNodes: number,
    uniqueStyles: number,
    styleBytes: number,
    eventCount: number,
    errorCount: number,
    eventsBytes: number
): ReplayStats
{
    const rootBytes     = rootStyle != null ? estimateCompactStyleBytes( rootStyle ) : 0;
    const envelopeBytes = 68
        + ( context.sessionId != null ? 9 + context.sessionId.length : 0 )
        + ( context.frameNumber != null ? 7 : 0 )
        + ( offsetMs > 0 ? 11 : 0 )
        + ( uniqueStyles > 0 ? 13 : 0 )
        + ( eventCount > 1 ? eventCount - 1 : 0 )
        + ( rootBytes > 10 ? 3 + rootBytes : 0 );

    return {
        totalDomNodes  : totalDomNodes,
        capturedBoxes  : capturedBoxes,
        skippedNodes   : skippedNodes,
        uniqueStyles   : uniqueStyles,
        eventCount     : eventCount,
        errorCount     : errorCount,
        estimatedBytes : envelopeBytes + styleBytes + eventsBytes
    };
}

function adjustRefCount( map: Map<number, number>, id: number, delta: 1 | -1 ): boolean
{
    const prev = map.get( id ) ?? 0;
    const next = prev + delta;

    if( next > 0 )
    {
        map.set( id, next );

        return prev === 0;
    }

    return prev > 0 && map.delete( id );
}

function createRingBufferCore( rawWindowMs: number )
{
    const windowMs   = Number.isFinite( rawWindowMs ) && rawWindowMs > 0 ? max( 1, rawWindowMs ) : DEFAULT_RING_BUFFER_MS;
    const eventBytes = new WeakMap<ReplayEvent, number>();
    const boxRefs    = new Map<number, number>();
    const styleRefs  = new Map<number, number>();

    let anchor!: ReplaySnapshotEvent | null;
    let events!: ReplayEvent[];
    let cachedStyles!: CachedStyleTuple | null;
    let anchorBytes!: number;
    let eventsByteSum!: number;
    let errorCount!: number;
    let latestDomNodes!: number;
    let latestSkipped!: number;
    let latestSnapTs!: number;
    let styleRefsVer!: number;
    let latestTs!: number;
    // Source timestamps of the clip-start pointer [0] and hover [1] state; its synthetic events sit at the anchor time
    let carriedSrc!: [ number, number ];

    const getCount  = (): number => ( anchor !== null ? 1 : 0 ) + events.length;
    const getOffset = (): number => anchor !== null ? anchor.timestamp : ( events[ 0 ]?.timestamp ?? 0 );

    const clear = (): void =>
    {
        anchor         = null;
        anchorBytes    = 0;
        events         = [];
        eventsByteSum  = 0;
        errorCount     = 0;
        latestDomNodes = 0;
        latestSkipped  = 0;
        latestSnapTs   = -Infinity;
        boxRefs.clear();
        styleRefs.clear();
        styleRefsVer   = 0;
        latestTs       = 0;
        cachedStyles   = null;
        carriedSrc     = [ -Infinity, -Infinity ];
    };
    clear();

    const adjustBoxRef = ( box: VisualBox, delta: 1 | -1 ): void =>
    {
        adjustRefCount( boxRefs, box.id, delta );

        if( adjustRefCount( styleRefs, box.styleId, delta )){ styleRefsVer += 1 }

        if( box.hoverStyleId != null && adjustRefCount( styleRefs, box.hoverStyleId, delta )){ styleRefsVer += 1 }
    };

    const setAnchor = ( nextAnchor: ReplaySnapshotEvent | null ): void =>
    {
        for( const box of anchor?.boxes ?? []){ adjustBoxRef( box, -1 ) }

        anchor      = nextAnchor;
        anchorBytes = nextAnchor !== null ? estimateCompactEventBytes( nextAnchor ) : 0;

        for( const box of nextAnchor?.boxes ?? []){ adjustBoxRef( box, 1 ) }
    };

    const adjustQueued = ( ev: ReplayEvent, delta: 1 | -1 ): void =>
    {
        let sz = eventBytes.get( ev );

        if( sz == null )
        {
            sz = estimateCompactEventBytes( ev );
            eventBytes.set( ev, sz );
        }

        eventsByteSum = max( 0, eventsByteSum + delta * sz );

        if( ev.type === T_ERR )
        {
            errorCount = max( 0, errorCount + delta );
        }
        else if( ev.type === T_SNAP || ev.type === T_PATCH )
        {
            for( const box of ( ev.type === T_SNAP ? ev.boxes : ev.upserts )){ adjustBoxRef( box, delta ) }
        }
    };

    const insertOne = ( rawEvent: ReplayEvent ): void =>
    {
        let cloned  = cloneReplayEvent( rawEvent, 0 );
        const endTs = eventEndTs( cloned );

        if( endTs > latestTs ){ latestTs = endTs }

        if( cloned.type === T_SNAP && cloned.timestamp >= latestSnapTs && ( anchor === null || cloned.timestamp > anchor.timestamp ))
        {
            latestSnapTs   = cloned.timestamp;
            latestDomNodes = cloned.totalDomNodes;
            latestSkipped  = cloned.skippedNodes;
        }

        if( anchor === null && cloned.type === T_SNAP )
        {
            const hadEarlier = events.length > 0 && cloned.timestamp > events[ 0 ]!.timestamp;
            setAnchor( cloned );

            if( hadEarlier )
            {
                const keep: ReplayEvent[] = [];

                for( const ev of events )
                {
                    if( ev.timestamp >= cloned.timestamp ){ keep.push( ev ) }
                    else { adjustQueued( ev, -1 ) }
                }

                events = keep;
            }

            return;
        }

        if( anchor !== null && cloned.timestamp < anchor.timestamp )
        {
            if( cloned.type === T_ANIM && endTs > anchor.timestamp )
            {
                const sliced = sliceAnimationAtCutoff( cloned, anchor.timestamp );
                applyKeyframeGeometryToBox(
                    anchor.boxes.find(( b ) => b.id === sliced.targetId ),
                    interpolateAnimationKeyframeAt( cloned, anchor.timestamp )
                );
                insertReplayEventSorted( events, sliced );
                adjustQueued( sliced, 1 );

                return;
            }

            if( cloned.type === T_ERR || cloned.type === T_FLAW )
            {
                if( cloned.timestamp < latestTs - windowMs ){ return }

                cloned.timestamp = anchor.timestamp;
                insertReplayEventSorted( events, cloned );
                adjustQueued( cloned, 1 );

                return;
            }

            if( cloned.type === T_CLICK ){ cloned = { type : T_PTR, timestamp : cloned.timestamp, x : cloned.x, y : cloned.y } }

            const slot = cloned.type === T_PTR ? 0 : ( cloned.type === T_HOVER ? 1 : -1 );

            if( slot === -1 ){ return }

            if( cloned.timestamp < carriedSrc[ slot ]){ return }

            carriedSrc[ slot ] = cloned.timestamp;
            cloned.timestamp   = anchor.timestamp;
            const at           = events.findIndex(( ev ) => ev.type === cloned.type && ev.timestamp <= cloned.timestamp );

            if( at >= 0 ){ adjustQueued( events.splice( at, 1 )[ 0 ]!, -1 ) }
        }

        insertReplayEventSorted( events, cloned );
        adjustQueued( cloned, 1 );
    };

    const carryInteraction = (
        cutoffMs: number,
        hoveredIds: readonly number[],
        pointerX: number | null,
        pointerY: number | null
    ): ReplayEvent[] =>
    {
        const carried: ReplayEvent[] = [];

        if( hoveredIds.length > 0 )
        {
            carried.push({ type : T_HOVER, timestamp : cutoffMs, targetId : hoveredIds[ 0 ] ?? null, hoveredIds : [ ...hoveredIds ] });
        }

        if( pointerX !== null && pointerY !== null )
        {
            carried.push({ type : T_PTR, timestamp : cutoffMs, x : pointerX, y : pointerY });
        }

        for( const ev of carried ){ adjustQueued( ev, 1 ) }

        return carried;
    };

    const pushMany = ( incoming: readonly ReplayEvent[]): void =>
    {
        if( incoming.length === 0 ){ return }

        for( const ev of incoming ){ insertOne( ev ) }

        const cutoffMs = latestTs - windowMs;

        if( anchor === null || cutoffMs <= anchor.timestamp ){ return }

        let splitIdx                 = 0;
        let hasMutation              = false;
        let domNodes                 = anchor.totalDomNodes;
        let skipped                  = anchor.skippedNodes;
        let ptrX                     = null as number | null;
        let ptrY                     = null as number | null;
        let hoverIds                 = [] as readonly number[];
        const keepAtCutoff: ReplayEvent[] = [];

        while( splitIdx < events.length && events[ splitIdx ]!.timestamp <= cutoffMs )
        {
            const ev   = events[ splitIdx ]!;
            const real = ev.timestamp > anchor.timestamp;

            if( ev.type === T_PTR || ev.type === T_CLICK )
            {
                ptrX = ev.x;
                ptrY = ev.y;

                if( real ){ carriedSrc[ 0 ] = ev.timestamp }
            }
            else if( ev.type === T_HOVER )
            {
                hoverIds = ev.hoveredIds;

                if( real ){ carriedSrc[ 1 ] = ev.timestamp }
            }
            else if( ev.type !== T_FLAW && ev.type !== T_ERR ){ hasMutation = true }
            else if( ev.timestamp >= cutoffMs ){ keepAtCutoff.push( ev ) }

            if( ev.type === T_SNAP )
            {
                domNodes = ev.totalDomNodes;
                skipped  = ev.skippedNodes;
            }

            adjustQueued( ev, -1 );
            splitIdx += 1;
        }

        for( const ev of keepAtCutoff ){ adjustQueued( ev, 1 ) }

        if( !hasMutation )
        {
            if( splitIdx > 0 ){ events.splice( 0, splitIdx, ...carryInteraction( cutoffMs, hoverIds, ptrX, ptrY ), ...keepAtCutoff ) }

            anchor.timestamp = cutoffMs;
        }
        else
        {
            const folded    = foldEventsToState( anchor, events.slice( 0, splitIdx ), cutoffMs );
            const preserved = carryInteraction( cutoffMs, folded.hoveredIds, folded.pointerX, folded.pointerY );

            for( const activeAnim of folded.activeAnimations )
            {
                const next = activeAnim.timestamp < cutoffMs
                    ? sliceAnimationAtCutoff( activeAnim, cutoffMs )
                    : ( cloneReplayEvent( activeAnim, 0 ) as ReplayAnimationEvent );

                adjustQueued( next, 1 );
                preserved.push( next );
            }

            for( const ev of keepAtCutoff ){ preserved.push( ev ) }

            setAnchor( buildSnapshotFromFolded( folded, cutoffMs, domNodes, skipped ));
            events = preserved.length > 0 ? [ ...preserved, ...events.slice( splitIdx ) ] : events.slice( splitIdx );
        }

        if( events.length === 0 )
        {
            eventsByteSum = 0;
            errorCount    = 0;
        }
    };

    const clipRootStyle = ( context: RingBufferExportContext, offset: number ): VisualStyleRecord | undefined =>
        context.rootStyleAt?.( offset ) ?? context.rootStyle;

    const exportDecoded = ( context: RingBufferExportContext ): DecodedReplayFrame =>
    {
        const offset        = getOffset();
        const rootStyle     = clipRootStyle( context, offset );
        const rawEvents     = anchor !== null ? [ anchor, ...events ] : events;
        const rebasedEvents = rawEvents.map(( ev ) => cloneReplayEvent( ev, offset ));

        const retainedBoxIds = new Set<number>();
        let errCnt           = 0;
        let domNodes         = 0;
        let skipped          = 0;
        let evBytes          = 0;

        for( const ev of rebasedEvents )
        {
            evBytes += estimateCompactEventBytes( ev );

            if( ev.type === T_SNAP || ev.type === T_PATCH )
            {
                if( ev.type === T_SNAP )
                {
                    domNodes = ev.totalDomNodes;
                    skipped  = ev.skippedNodes;
                }

                for( const box of ( ev.type === T_SNAP ? ev.boxes : ev.upserts )){ retainedBoxIds.add( box.id ) }
            }
            else if( ev.type === T_ERR )
            {
                errCnt += 1;
            }
        }

        const prunedStyles: Record<number, VisualStyleRecord> = {};
        const [ uniqueStyles, stylesBytes ] = measureTransitiveStyles(
            context.styles,
            collectEventStyleRefs( rebasedEvents ),
            prunedStyles
        );

        const decoded: DecodedReplayFrame =
        {
            version   : REPLAY_PROTOCOL_VERSION,
            createdAt : context.createdAt ?? Date.now(),
            duration  : computeRecordingDuration( rebasedEvents ),
            styles    : prunedStyles,
            events    : rebasedEvents,
            stats     : buildReplayStats(
                context,
                offset,
                rootStyle,
                domNodes,
                retainedBoxIds.size,
                skipped,
                uniqueStyles,
                stylesBytes,
                rebasedEvents.length,
                errCnt,
                evBytes
            ),
            mode            : REPLAY_CAPTURE_MODE.RING_BUFFER,
            sessionOffsetMs : offset,
            ...( rootStyle && objKeys( rootStyle ).length > 0 ? { rootStyle : { ...rootStyle } } : {}),
            ...( context.sessionId != null ? { sessionId : context.sessionId } : {}),
            ...( context.frameNumber != null ? { frameNumber : context.frameNumber } : {})
        };

        return decoded;
    };

    return [
        windowMs,
        getCount,
        getOffset,
        clear,
        pushMany,
        ( context: RingBufferExportContext & { styleCacheVersion? : number }): ReplayStats =>
        {
            const styleVer   = context.styleCacheVersion;
            const styleCount = styleVer != null ? -1 : objKeys( context.styles ).length;

            if(
                cachedStyles === null ||
                cachedStyles[ 0 ] !== styleVer ||
                cachedStyles[ 1 ] !== styleCount ||
                cachedStyles[ 2 ] !== styleRefsVer
            )
            {
                const [ unique, bytes ] = measureTransitiveStyles( context.styles, styleRefs.keys());
                cachedStyles            = [ styleVer, styleCount, styleRefsVer, unique, bytes ];
            }

            const offset = getOffset();

            return buildReplayStats(
                context,
                offset,
                clipRootStyle( context, offset ),
                latestDomNodes,
                boxRefs.size,
                latestSkipped,
                cachedStyles[ 3 ],
                cachedStyles[ 4 ],
                getCount(),
                errorCount,
                anchorBytes + eventsByteSum
            );
        },
        exportDecoded
    ] as const;
}

export class RollingRingBuffer
{
    #c : ReturnType<typeof createRingBufferCore>;

    constructor( ringBufferMs = DEFAULT_RING_BUFFER_MS )
    {
        this.#c = createRingBufferCore( ringBufferMs );
    }

    get ringBufferMs(): number
    {
        return this.#c[ 0 ];
    }

    get eventCount(): number
    {
        return this.#c[ 1 ]();
    }

    get sessionOffsetMs(): number
    {
        return this.#c[ 2 ]();
    }

    clear(): void
    {
        this.#c[ 3 ]();
    }

    push( event: ReplayEvent ): void
    {
        this.#c[ 4 ]([ event ]);
    }

    pushMany( events: readonly ReplayEvent[]): void
    {
        this.#c[ 4 ]( events );
    }

    getStats( context: RingBufferExportContext & { styleCacheVersion? : number }): ReplayStats
    {
        return this.#c[ 5 ]( context );
    }

    exportDecodedClip( context: RingBufferExportContext ): DecodedReplayFrame
    {
        return this.#c[ 6 ]( context );
    }

    exportClip( context: RingBufferExportContext ): ReplayRecording
    {
        return encodeReplayFrame( this.#c[ 6 ]( context ));
    }
}
