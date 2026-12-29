import
{
    KF_NUM_KEYS,
    estimateCompactEventBytes,
    estimateCompactStyleBytes
}
    from '../codec';
import
{
    DEFAULT_IDLE_CALLBACK_TIMEOUT_MS,
    DEFAULT_LOOKAHEAD_WINDOW_MS,
    DEFAULT_R11_WINDOW_MS,
    DEFAULT_RING_BUFFER_MS,
    DEFAULT_SCROLL_THROTTLE_MS,
    REPLAY_FLAW_KIND,
    REPLAY_FLAW_PRIORITY
}
    from '../constants';
import type { FlawEmitMeta } from '../flaws';
import
{
    AdaptiveKeyframer,
    RollingRingBuffer,
    applyBoxMutationEvent,
    cloneReplayEvent,
    cloneVisualBox,
    insertReplayEventSorted,
    interpolateAnimationKeyframeAt,
    pickReferencedStyles,
    sliceAnimationAtCutoff
}
    from '../state-folder';
import type
{
    DecodedReplayFrame,
    ReplayAnimationEvent,
    ReplayCaptureMode,
    ReplayEvent,
    ReplayFlawEvent,
    ReplayPatchEvent,
    ReplayRecorderOptions,
    ReplayScrollEvent,
    ReplaySnapshotEvent,
    ReplayStats,
    VisualBox,
    VisualGeometryUpdate,
    VisualStyleRecord
}
    from '../types';
import
{
    BARRIER_TYPES,
    GEOM_MERGE_KEYS,
    MODE_CONT,
    MODE_RING,
    RAGE_BURST_HOLD_MAX_MS,
    STAGE_TYPES,
    TRANSIENT_STATE_MAX_MS,
    T_ANIM,
    T_FLAW,
    T_HOVER,
    T_PATCH,
    T_RESIZE,
    T_SCROLL,
    T_SNAP,
    abs,
    byOrder,
    deleteFromCols,
    findLast,
    foldToSnapshot,
    fromIter,
    hasContentChange,
    isEmptyPatch,
    isFin,
    makePatch,
    max,
    min,
    objKeys,
    sliceActiveAnimationsAt
}
    from './error-redactor';
import type { RingBaseOpts, StagedTuple } from './error-redactor';

export type LookaheadPipelineHooks
=
{
    isRecording                : () => boolean
    hasSink                    : () => boolean
    now                        : () => number
    getTotalDomNodes           : () => number
    getSkippedNodes            : () => number
    getCachedStyles            : () => Record<number, VisualStyleRecord>
    isStyleEmitted             : ( styleId: number ) => boolean
    getPendingScrollTimestamps : () => Iterable<number>
    getLeadWakeTs              : ( id: number ) => number | undefined
    deleteLeadWakeTs           : ( id: number ) => void
    getStickyCount             : () => number
    isStickyId                 : ( id: number ) => boolean
    getKnownBox                : ( id: number ) => VisualBox | undefined
    hasLastMotionEnd           : ( id: number ) => boolean
    dispatchPendingChunkAsync  : () => void
    scheduleHighPrioRingClip   : () => void
    notifyUserOnEvent          : ( event: ReplayEvent ) => void
};

export class LookaheadPipeline
{
    #hooks             : LookaheadPipelineHooks;
    #mode              : ReplayCaptureMode;
    #lookaheadWindowMs : number;
    #scrollThrottleMs  : number;
    #maxDurationMs     : number;
    #rageWindowMs      : number;
    #keyframer         : AdaptiveKeyframer;
    #ringBuffer        : RollingRingBuffer;

    #lookahead         : StagedTuple[] = [];
    #settledBoxesById  = new Map<number, VisualBox>();
    #settledVisIds     = new Set<number>();
    #settledAnims      : ReplayAnimationEvent[] = [];
    #watermarkTs       = -Infinity;
    #lastResetSnapTs   = -Infinity;
    #settledSnapCache  : ReplaySnapshotEvent | null = null;
    #hasSettledStage   = false;
    #settledTs         = 0;
    #settledVw         = 0;
    #settledVh         = 0;
    #settledSx         = 0;
    #settledSy         = 0;
    #settledBg         = '';
    #settledFonts      = '';
    #settledDom        = 0;
    #settledSkip       = 0;
    #settlingLookahead = false;
    #emittingKf        = false;
    #events            : ReplayEvent[] = [];
    #pendingChunk      : ReplayEvent[] = [];
    #eventsByteSum     = 0;
    #latestTs          = 0;
    #flawContinuations = new Map<string, number>();
    #rageBurst         : [ flawTs: number, lastTs: number ] | null = null;
    #rageCarry         : [ flawTs: number, carryTs: number ] | null = null;

    constructor( options: ReplayRecorderOptions, mode: ReplayCaptureMode, hooks: LookaheadPipelineHooks )
    {
        this.#hooks             = hooks;
        this.#mode              = mode;
        const rawLookahead      = options.lookaheadWindowMs;
        this.#lookaheadWindowMs = rawLookahead !== undefined && isFin( rawLookahead ) ? max( 0, rawLookahead ) : DEFAULT_LOOKAHEAD_WINDOW_MS;
        this.#scrollThrottleMs  = options.scrollThrottleMs ?? DEFAULT_SCROLL_THROTTLE_MS;
        const rawMaxDur         = options.maxDurationMs;
        this.#maxDurationMs     = rawMaxDur && rawMaxDur > 0 ? rawMaxDur : 0;
        this.#rageWindowMs      = options.flawThresholds?.repeatedClickWindowMs ?? DEFAULT_R11_WINDOW_MS;
        const rawRing           = options.ringBufferMs ?? ( rawMaxDur !== undefined && rawMaxDur >= 0 ? rawMaxDur : DEFAULT_RING_BUFFER_MS );
        const ringMs            = isFin( rawRing ) && rawRing >= 0 ? ( rawRing === 0 ? Number.MAX_SAFE_INTEGER : rawRing ) : DEFAULT_RING_BUFFER_MS;
        this.#keyframer         = new AdaptiveKeyframer( options.keyframeBudget );
        this.#ringBuffer        = new RollingRingBuffer( ringMs );
    }

    get lookaheadWindowMs(): number { return this.#lookaheadWindowMs }

    get watermarkTs(): number { return this.#watermarkTs }

    get settledTs(): number { return this.#settledTs }

    get lastResetSnapTs(): number { return this.#lastResetSnapTs }

    get emittingKf(): boolean { return this.#emittingKf }

    set emittingKf( v: boolean ) { this.#emittingKf = v }

    get events(): ReplayEvent[] { return this.#events }

    get pendingChunk(): ReplayEvent[] { return this.#pendingChunk }

    get eventsByteSum(): number { return this.#eventsByteSum }

    get ringBufferEventCount(): number { return this.#ringBuffer.eventCount }

    get settledBg(): string { return this.#settledBg }

    setPendingChunk( next: ReplayEvent[]): void
    {
        this.#pendingChunk = next;
    }

    drainPendingChunk(): ReplayEvent[]
    {
        const batch        = this.#pendingChunk;
        this.#pendingChunk = [];

        return batch;
    }

    reset(): void
    {
        this.#lookahead         = [];
        this.#settledAnims      = [];
        this.#events            = [];
        this.#pendingChunk      = [];
        this.#settledSnapCache  = null;
        this.#settledBg         = '';
        this.#settledFonts      = '';
        this.#rageBurst         = null;
        this.#rageCarry         = null;
        this.#settledTs         = this.#settledVw = this.#settledVh = this.#settledSx = this.#settledSy =
            this.#settledDom = this.#settledSkip = this.#eventsByteSum = this.#latestTs = 0;
        this.#watermarkTs       = -Infinity;
        this.#lastResetSnapTs   = -Infinity;
        this.#hasSettledStage   = this.#settlingLookahead = this.#emittingKf = false;
        this.#settledBoxesById.clear();
        this.#settledVisIds.clear();
        this.#flawContinuations.clear();
        this.#keyframer.reset();
        this.#ringBuffer.clear();
    }

    isRageBurstHeld( nowTs = this.#hooks.now()): boolean
    {
        return Boolean(
            this.#rageBurst
            && nowTs - this.#rageBurst[ 1 ] <= this.#rageWindowMs
            && nowTs - this.#rageBurst[ 0 ] < RAGE_BURST_HOLD_MAX_MS
            && this.#pendingChunk.some(( ev ) => ev.type === T_FLAW && ev.timestamp === this.#rageBurst![ 0 ])
        );
    }

    oldestStoredTimestamp(): number
    {
        let oldest    = this.#events[ 0 ]?.timestamp ?? Infinity;
        const pending = this.#pendingChunk[ 0 ]?.timestamp;

        if( pending !== undefined && pending < oldest ){ oldest = pending }

        if( this.#mode === MODE_RING )
        {
            const ringTs = this.#ringBuffer.sessionOffsetMs;

            if( ringTs < oldest ){ oldest = ringTs }
        }

        return oldest;
    }

    handleFlawEvent( event: ReplayFlawEvent, meta: FlawEmitMeta ): void
    {
        if( !this.#hooks.isRecording()){ return }

        if( this.#mode === MODE_RING )
        {
            this.#flawContinuations.set( `${event.kind}:${event.timestamp}`, event.clickCount ?? 1 );

            if( this.#flawContinuations.size > 64 )
            {
                const minTs = this.#ringBuffer.sessionOffsetMs;

                for( const key of this.#flawContinuations.keys())
                {
                    const sep = key.lastIndexOf( ':' );

                    if( sep >= 0 && Number( key.slice( sep + 1 )) < minTs ){ this.#flawContinuations.delete( key ) }
                }

                while( this.#flawContinuations.size > 128 )
                {
                    const oldest = this.#flawContinuations.keys().next().value;

                    if( oldest === undefined ){ break }

                    this.#flawContinuations.delete( oldest );
                }
            }
        }

        if( this.#mode === MODE_CONT && event.kind === REPLAY_FLAW_KIND.REPEATED_NON_CLICKABLE ){ this.#rageBurst = [ event.timestamp, this.#hooks.now() ] }

        if( !meta.isContinuation )
        {
            this.pushEvent( cloneReplayEvent( event, 0 ));
        }
        else if( event.clickCount !== undefined )
        {
            const isTargetFlaw = ( ev: ReplayEvent ): ev is ReplayFlawEvent =>
                ev.type === T_FLAW && ev.kind === event.kind && ev.timestamp === event.timestamp;
            const lists        = [ this.#lookahead.map(( l ) => l[ 0 ]), this.#events, this.#pendingChunk ];
            let inUnsent       = false;

            for( const list of [ lists[ 0 ]!, this.#pendingChunk ])
            {
                if( list.some( isTargetFlaw )){ inUnsent = true }
            }

            for( const list of lists )
            {
                const hit = findLast( list, isTargetFlaw );

                if( hit ){ hit.clickCount = event.clickCount }
            }

            // A chunk that already left cannot be amended, so the raised count rides the next one
            if( !inUnsent && this.#mode === MODE_CONT )
            {
                const carryTs = this.#rageCarry?.[ 0 ] === event.timestamp ? this.#rageCarry[ 1 ] : undefined;
                const isCarry = ( ev: ReplayEvent ): ev is ReplayFlawEvent =>
                    ev.type === T_FLAW && ev.kind === event.kind && ev.timestamp === carryTs;
                let carryPending = carryTs !== undefined && this.#pendingChunk.some( isCarry );

                if( !carryPending && carryTs !== undefined )
                {
                    for( const entry of this.#lookahead )
                    {
                        if( isCarry( entry[ 0 ]))
                        {
                            carryPending = true;

                            break;
                        }
                    }
                }

                if( carryPending )
                {
                    for( const list of lists )
                    {
                        const hit = findLast( list, isCarry );

                        if( hit ){ hit.clickCount = event.clickCount }
                    }
                }
                else
                {
                    const carried     = cloneReplayEvent( event, 0 ) as ReplayFlawEvent;
                    carried.timestamp = this.#hooks.now();
                    this.#rageCarry   = [ event.timestamp, carried.timestamp ];
                    this.pushEvent( carried );
                }
            }
        }

        if( event.priority === REPLAY_FLAW_PRIORITY.HIGH ){ this.#hooks.scheduleHighPrioRingClip() }
    }

    // Latest staged/pending SCROLL a lead upsert at `ts` may move to: within one throttle+idle gap, no interaction barrier between
    findLeadScrollTs( ts: number ): number | undefined
    {
        let best: number | undefined;

        for( const item of this.#lookahead )
        {
            const cur = item[ 0 ];

            if( cur.timestamp > ts ){ break }

            if( cur.type === T_SCROLL ){ best = cur.timestamp }
        }

        for( const sampleTs of this.#hooks.getPendingScrollTimestamps())
        {
            if( sampleTs <= ts ){ best = best === undefined ? sampleTs : max( best, sampleTs ) }
        }

        if( best === undefined || best >= ts || ts - best > this.#scrollThrottleMs + DEFAULT_IDLE_CALLBACK_TIMEOUT_MS + 150 ){ return undefined }

        for( const item of this.#lookahead )
        {
            const cur = item[ 0 ];

            if( cur.timestamp > ts ){ break }

            if( cur.timestamp > best && BARRIER_TYPES.has( cur.type )){ return undefined }
        }

        return best;
    }

    // Moves only first-mount upserts (never updates of already-mounted boxes) to the lead SCROLL timestamp
    splitLeadUpserts(
        ev: ReplayPatchEvent,
        kf: ReplayEvent | undefined
    ): [ ReplayPatchEvent, ReplayEvent | undefined, ReplayPatchEvent | null, ReplayEvent | undefined ] | null
    {
        const scrollTs = this.findLeadScrollTs( ev.timestamp );

        if( scrollTs === undefined ){ return null }

        const ids       = new Set( ev.upserts.map(( b ) => b.id ));
        const mountedAt = new Map<number, boolean>();
        const touched   = new Set<number>();

        for( const b of ev.upserts )
        {
            mountedAt.set( b.id, this.#settledBoxesById.has( b.id ));

            if( b.parentId !== undefined && !ids.has( b.parentId )){ mountedAt.set( b.parentId, this.#settledBoxesById.has( b.parentId )) }
        }

        const parentMountedAtScroll = new Map<number, boolean>();

        for( const item of this.#lookahead )
        {
            const cur = item[ 0 ];

            if( cur.timestamp > ev.timestamp ){ break }

            if( cur.type === T_SNAP )
            {
                const snapIds = new Set( cur.boxes.map(( b ) => b.id ));

                for( const id of mountedAt.keys())
                {
                    if( snapIds.has( id )){ mountedAt.set( id, true ) }
                    else if( !cur.preserveDormant ){ mountedAt.set( id, false ) }
                }
            }
            else if( cur.type === T_PATCH )
            {
                for( const b of cur.upserts )
                {
                    if( mountedAt.has( b.id )){ mountedAt.set( b.id, true ) }
                }

                for( const id of cur.removals )
                {
                    if( mountedAt.has( id )){ mountedAt.set( id, false ) }
                }

                if( cur.timestamp > scrollTs )
                {
                    for( const id of [ ...cur.removals, ...( cur.hiddenIds ?? []), ...( cur.shownIds ?? []), ...cur.moves.map(( m ) => m.id ) ])
                    {
                        touched.add( id );
                    }
                }
            }

            if( cur.timestamp <= scrollTs )
            {
                for( const [ id, m ] of mountedAt ){ parentMountedAtScroll.set( id, m ) }
            }
        }

        const leadGapMs  = this.#scrollThrottleMs + DEFAULT_IDLE_CALLBACK_TIMEOUT_MS + 150;
        const scrollWoke = ( id: number ): boolean =>
        {
            const wts = this.#hooks.getLeadWakeTs( id );

            return wts !== undefined && wts >= scrollTs && ev.timestamp - wts <= leadGapMs;
        };
        const firstMount = ( id: number ): boolean => !touched.has( id ) && ( !mountedAt.get( id ) || scrollWoke( id ));
        const lead       = new Set( ev.upserts.filter(( b ) => firstMount( b.id )).map(( b ) => b.id ));

        for( let changed = true; changed; )
        {
            changed = false;

            for( const b of ev.upserts )
            {
                if(
                    lead.has( b.id )
                    && b.parentId !== undefined
                    && !lead.has( b.parentId )
                    && !( parentMountedAtScroll.get( b.parentId ) ?? this.#settledBoxesById.has( b.parentId ))
                )
                {
                    lead.delete( b.id );
                    changed = true;
                }
            }
        }

        if( lead.size === 0 ){ return null }

        const isLead    = ( b: VisualBox ): boolean => lead.has( b.id );
        const leadPatch = makePatch( scrollTs, ev.upserts.filter( isLead ));
        const restPatch = { ...ev, upserts : ev.upserts.filter(( b ) => !isLead( b )) };
        const kfPatch   = kf?.type === T_PATCH ? kf : undefined;
        const leadKf    = kfPatch ? makePatch( scrollTs, kfPatch.upserts.filter( isLead )) : undefined;
        const restKf    = kfPatch ? { ...kfPatch, upserts : kfPatch.upserts.filter(( b ) => !isLead( b )) } : kf;

        return [ leadPatch, leadKf, isEmptyPatch( restPatch ) ? null : restPatch, restKf ];
    }

    // Span folding re-stamps every delta at the span end. Style/geometry churn may fold; content that was on screen for
    // TRANSIENT_STATE_MAX_MS (a mount that stayed, a removal of a lasting box, a text/value/checked change) must not.
    foldHidesVisibleContent( deltas: StagedTuple[], tEnd: number ): boolean
    {
        const state     = new Map<number, VisualBox | null>();
        const mountedAt = new Map<number, number>();
        const animated  = new Set<number>();

        for( const item of deltas )
        {
            const ev = item[ 0 ];

            if( ev.type === T_ANIM ){ animated.add( ev.targetId ) }
        }

        const lookup    = ( id: number ): VisualBox | null => ( state.has( id ) ? state.get( id )! : this.#settledBoxesById.get( id ) ?? null );
        const goneSoon  = ( id: number, from: number, ts: number ): boolean =>
        {
            for( let j = from + 1; j < deltas.length; j++ )
            {
                const d = deltas[ j ]![ 0 ];

                if( d.timestamp - ts >= TRANSIENT_STATE_MAX_MS ){ return false }

                if( d.type === T_PATCH && ( d.removals.includes( id ) || d.hiddenIds?.includes( id ))){ return true }
            }

            return false;
        };
        const followedSoon = ( id: number, from: number, ts: number ): boolean =>
        {
            for( let j = from + 1; j < deltas.length; j++ )
            {
                const nxt = deltas[ j ]![ 0 ];

                if( nxt.timestamp - ts >= TRANSIENT_STATE_MAX_MS ){ return false }

                if( nxt.type === T_ANIM && nxt.targetId === id ){ return true }

                if( nxt.type === T_PATCH && ( nxt.removals.includes( id ) || nxt.upserts.some(( x ) => x.id === id ))){ return true }
            }

            return false;
        };

        for( let i = 0; i < deltas.length; i++ )
        {
            const d = deltas[ i ]![ 0 ];

            if( d.type !== T_PATCH ){ continue }

            const seen = tEnd - d.timestamp >= TRANSIENT_STATE_MAX_MS;

            for( const id of [ ...d.removals, ...( d.hiddenIds ?? []) ])
            {
                const m = mountedAt.get( id );

                if( seen && lookup( id ) && ( m === undefined || d.timestamp - m >= TRANSIENT_STATE_MAX_MS )){ return true }
            }

            for( const id of d.removals ){ state.set( id, null ) }

            for( const b of d.upserts )
            {
                const prev = lookup( b.id );

                const styleHeld = Boolean(
                    prev
                    && !animated.has( b.id )
                    && !this.#hooks.hasLastMotionEnd( b.id )
                    && ( prev.styleId !== b.styleId || prev.hoverStyleId !== b.hoverStyleId )
                    && !followedSoon( b.id, i, d.timestamp )
                );

                if( seen && ( prev ? ( hasContentChange( prev, b ) || styleHeld ) : !goneSoon( b.id, i, d.timestamp ))){ return true }

                if( !prev ){ mountedAt.set( b.id, d.timestamp ) }

                state.set( b.id, b );
            }
        }

        return false;
    }

    pushEvent( event: ReplayEvent, kfEvent?: ReplayEvent ): void
    {
        let ev: ReplayEvent | null = event;
        let kf                     = kfEvent;

        if( ev.type === T_PATCH && ev.upserts.length > 0 && this.#lookahead.length > 0 )
        {
            const upsertById = new Map( ev.upserts.map(( b ) => [ b.id, b ]));
            let cleared      = false;
            const locMount   = new Map<number, boolean>();
            const isMounted  = ( id: number ): boolean => locMount.get( id ) ?? ( !cleared && this.#settledBoxesById.has( id ));
            const earliest   = new Map<number, number>();

            for( let i = 0; i < this.#lookahead.length; i++ )
            {
                const curEv = this.#lookahead[ i ]![ 0 ];

                if( curEv.timestamp > ev.timestamp ){ break }

                const refs = curEv.type === T_HOVER
                    ? curEv.hoveredIds
                    : ( 'targetId' in curEv && curEv.targetId !== undefined && curEv.type !== T_ANIM ? [ curEv.targetId ] : []);

                for( const tid of refs )
                {
                    if( upsertById.has( tid ) && !earliest.has( tid ) && !isMounted( tid ))
                    {
                        for(
                            let cur = upsertById.get( tid );
                            cur && !isMounted( cur.id );
                            cur = cur.parentId !== undefined ? upsertById.get( cur.parentId ) : undefined
                        )
                        {
                            earliest.set( cur.id, min( i, earliest.get( cur.id ) ?? i ));
                        }
                    }
                }

                if( curEv.type === T_SNAP || curEv.type === T_PATCH )
                {
                    if( curEv.type === T_SNAP && !curEv.preserveDormant )
                    {
                        cleared = true;
                        locMount.clear();
                    }
                    else
                    {
                        for( const id of curEv.removals ?? []){ locMount.set( id, false ) }
                    }

                    for( const b of curEv.type === T_SNAP ? curEv.boxes : curEv.upserts ){ locMount.set( b.id, true ) }
                }
            }

            if( earliest.size > 0 )
            {
                const grouped = new Map<number, VisualBox[]>();

                for( const [ boxId, idx ] of earliest )
                {
                    const list = grouped.get( idx ) ?? [];
                    list.push( upsertById.get( boxId )! );
                    grouped.set( idx, list );
                }

                for( const [ idx, boxes ] of [ ...grouped ].sort(( a, b ) => b[ 0 ] - a[ 0 ]))
                {
                    this.#lookahead.splice( idx, 0, [ makePatch( this.#lookahead[ idx ]![ 0 ].timestamp, boxes.sort( byOrder )) ]);
                }

                const keep                      = ( b: VisualBox ): boolean => !earliest.has( b.id );
                const trimmed: ReplayPatchEvent = { ...ev, upserts : ev.upserts.filter( keep ) };
                ev                              = isEmptyPatch( trimmed ) ? null : trimmed;

                if( ev && kf?.type === T_PATCH ){ kf = { ...kf, upserts : kf.upserts.filter( keep ) } }
            }
        }

        if( ev?.type === T_PATCH && ev.upserts.length > 0 )
        {
            const upIds = ev.upserts.map(( b ) => b.id );
            const split = this.splitLeadUpserts( ev, kf );

            for( const id of upIds ){ this.#hooks.deleteLeadWakeTs( id ) }

            if( split )
            {
                this.pushEvent( split[ 0 ], split[ 1 ]);
                ev = split[ 2 ];
                kf = split[ 3 ];
            }
        }

        if( ev?.type === T_PATCH && ev.moves.length > 0 && this.#hooks.getStickyCount() > 0 && this.#lookahead.length > 0 )
        {
            const aligned  = new Set<number>();
            const inserts  = new Map<number, VisualGeometryUpdate[]>();
            const gapMs    = this.#scrollThrottleMs + DEFAULT_IDLE_CALLBACK_TIMEOUT_MS * 2;
            const clampPos = ( p: number, n: number, ps: number, ns: number, cs: number ): number =>
                abs(( p - ps ) - ( n - ns )) <= 1
                    ? cs + n - ns
                    : ( n > p ? max( p, min( n, cs + n - ns )) : ( n < p ? min( p, max( n, cs + p - ps )) : n ));

            for( const m of ev.moves )
            {
                if( !this.#hooks.isStickyId( m.id )){ continue }

                let scrollTid: number | undefined;

                for( let pid = m.parentId ?? this.#hooks.getKnownBox( m.id )?.parentId, d = 0; pid !== undefined && d < 32; d++ )
                {
                    const pb = this.#hooks.getKnownBox( pid );

                    if( pb?.scrollable ){ scrollTid = pid; break }

                    pid = pb?.parentId;
                }

                const sb = this.#settledBoxesById.get( m.id );
                let px   = sb?.x;
                let py   = sb?.y;
                let csx  = scrollTid === undefined ? this.#settledSx : ( this.#settledBoxesById.get( scrollTid )?.scrollLeft ?? 0 );
                let csy  = scrollTid === undefined ? this.#settledSy : ( this.#settledBoxesById.get( scrollTid )?.scrollTop ?? 0 );
                let psx  = csx;
                let psy  = csy;
                let scs: Array<[ number, ReplayScrollEvent ]> = [];

                for( let i = 0; i < this.#lookahead.length; i++ )
                {
                    const cur = this.#lookahead[ i ]![ 0 ];

                    if( cur.timestamp > ev.timestamp ){ break }

                    if( cur.type === T_SCROLL && cur.targetId === scrollTid )
                    {
                        csx = cur.scrollX;
                        csy = cur.scrollY;
                        scs.push([ i, cur ]);
                    }
                    else if( cur.type === T_SNAP || cur.type === T_PATCH )
                    {
                        const up = ( cur.type === T_SNAP ? cur.boxes : cur.upserts ).find(( b ) => b.id === m.id );
                        const mv = !up && cur.type === T_PATCH ? cur.moves.find(( b ) => b.id === m.id ) : undefined;

                        if( up || mv )
                        {
                            px  = up ? up.x : ( mv!.x ?? px );
                            py  = up ? up.y : ( mv!.y ?? py );
                            psx = cur.type === T_SNAP && scrollTid === undefined ? cur.scrollX : csx;
                            psy = cur.type === T_SNAP && scrollTid === undefined ? cur.scrollY : csy;
                            scs = [];
                        }
                    }
                    else if( BARRIER_TYPES.has( cur.type ))
                    {
                        scs = [];
                    }
                }

                if( !scs.length ){ continue }

                const [ lastIdx, lastSc ] = scs[ scs.length - 1 ]!;

                if( ev.timestamp <= lastSc.timestamp || ev.timestamp - lastSc.timestamp > gapMs ){ continue }

                aligned.add( m.id );
                const add = ( sIdx: number, mv: VisualGeometryUpdate ): void =>
                {
                    const arr = inserts.get( sIdx );

                    if( arr ){ arr.push( mv ) }
                    else { inserts.set( sIdx, [ mv ]) }
                };

                if( scs.length > 1 && px !== undefined && py !== undefined )
                {
                    for( let k = 0; k < scs.length - 1; k++ )
                    {
                        const [ sIdx, sc ] = scs[ k ]!;
                        add( sIdx, {
                            ...m,
                            ...( m.x !== undefined ? { x : clampPos( px, m.x, psx, lastSc.scrollX, sc.scrollX ) } : {}),
                            ...( m.y !== undefined ? { y : clampPos( py, m.y, psy, lastSc.scrollY, sc.scrollY ) } : {})
                        });
                    }
                }

                add( lastIdx, { ...m });
            }

            if( aligned.size > 0 )
            {
                for( const [ sIdx, mvList ] of [ ...inserts ].sort(( a, b ) => b[ 0 ] - a[ 0 ]))
                {
                    this.#lookahead.splice( sIdx + 1, 0, [ makePatch( this.#lookahead[ sIdx ]![ 0 ].timestamp, [], mvList ) ]);
                }

                const keepMove = ( m: VisualGeometryUpdate ): boolean => !aligned.has( m.id );
                const trimmed  = { ...ev, moves : ev.moves.filter( keepMove ) };
                ev             = isEmptyPatch( trimmed ) ? null : trimmed;

                if( ev && kf?.type === T_PATCH ){ kf = { ...kf, moves : kf.moves.filter( keepMove ) } }
            }
        }

        if( ev )
        {
            let idx = this.#lookahead.length;

            while( idx > 0 && this.#lookahead[ idx - 1 ]![ 0 ].timestamp > ev.timestamp ){ idx -= 1 }

            // Same-timestamp SCROLL must not precede its lead PATCH
            while(
                idx > 0
                && this.#lookahead[ idx - 1 ]![ 0 ].timestamp === ev.timestamp
                && this.#lookahead[ idx - 1 ]![ 0 ].type === T_SCROLL
                && ev.type === T_PATCH
                && ev.upserts.length > 0
            )
            {
                idx -= 1;
            }

            if( ev.type === T_PATCH && idx > 0 && ( ev.upserts.length > 0 || ev.moves.length > 0 ))
            {
                if( ev.moves.length > 0 )
                {
                    ev = { ...ev, moves : ev.moves.map(( m ) => ({ ...m })) };

                    if( kf?.type === T_PATCH ){ kf = { ...kf, moves : ev.moves } }
                }

                const upIds     = new Set( ev.upserts.map(( b ) => b.id ));
                const evUpById  = new Map( ev.upserts.map(( b ) => [ b.id, b ]));
                const mvById    = new Map( ev.moves.filter(( m ) => !upIds.has( m.id )).map(( m ) => [ m.id, m ]));
                const childRefs = new Set<number>();

                const boxBefore = ( id: number, beforeIdx: number ): VisualBox | null =>
                {
                    for( let j = beforeIdx - 1; j >= 0; j-- )
                    {
                        const e = this.#lookahead[ j ]![ 0 ];

                        if( e.type === T_PATCH || e.type === T_SNAP )
                        {
                            const hit = ( e.type === T_SNAP ? e.boxes : e.upserts ).find(( x ) => x.id === id );

                            if( hit ){ return hit }

                            if(( e.type === T_SNAP && !e.preserveDormant ) || e.removals?.includes( id )){ return null }
                        }
                    }

                    return this.#settledBoxesById.get( id ) ?? null;
                };

                for( let i = idx - 1; i >= 0 && ( upIds.size > 0 || mvById.size > 0 ); i-- )
                {
                    const item = this.#lookahead[ i ]!;
                    const prev = item[ 0 ];

                    if( BARRIER_TYPES.has( prev.type )){ break }

                    if( prev.type === T_SCROLL )
                    {
                        if( prev.targetId !== undefined ){ deleteFromCols([ upIds, mvById ], prev.targetId ) }

                        if( this.#hooks.getStickyCount() > 0 )
                        {
                            for( const sid of fromIter( mvById.keys()))
                            {
                                if( this.#hooks.isStickyId( sid )){ mvById.delete( sid ) }
                            }
                        }

                        continue;
                    }

                    if( prev.type === T_ANIM && prev.targetId !== undefined )
                    {
                        deleteFromCols([ upIds, mvById ], prev.targetId );

                        continue;
                    }

                    if( prev.type !== T_PATCH ){ continue }

                    for( const id of [ ...prev.removals, ...( prev.hiddenIds ?? []), ...( prev.shownIds ?? []) ])
                    {
                        deleteFromCols([ upIds, mvById ], id );
                    }

                    // A change that stayed on screen long enough was seen, including a restyle. Content this patch still shows
                    // would be re-timed onto it by the merge (a click's new count followed by a restyle): keep that too.
                    // Sub-100ms churn of either kind still collapses.
                    const held        = ev.timestamp - prev.timestamp >= TRANSIENT_STATE_MAX_MS;
                    const animBetween = ( id: number ): boolean =>
                    {
                        for( let j = i + 1; j < idx; j++ )
                        {
                            const mid = this.#lookahead[ j ]![ 0 ];

                            if( mid.type === T_ANIM && mid.targetId === id ){ return true }
                        }

                        return false;
                    };

                    for( const b of prev.upserts )
                    {
                        const next        = evUpById.get( b.id );
                        const styleStayed = held && !this.#hooks.hasLastMotionEnd( b.id ) && !animBetween( b.id );

                        if( next && upIds.has( b.id ) && ( hasContentChange( b, next ) ? held : ( styleStayed || hasContentChange( boxBefore( b.id, i ) ?? b, b ))))
                        {
                            upIds.delete( b.id );
                        }
                    }

                    for( const b of prev.upserts )
                    {
                        mvById.delete( b.id );

                        if( !upIds.has( b.id ) && b.parentId !== undefined ){ childRefs.add( b.parentId ) }
                    }

                    // A kept child needs its parent's state from the same patch: keep the parent chain too
                    for( let changed = true; changed; )
                    {
                        changed = false;

                        for( const b of prev.upserts )
                        {
                            if( upIds.has( b.id ) && ( childRefs.has( b.id ) || boxBefore( b.id, i ) === null ))
                            {
                                upIds.delete( b.id );

                                if( b.parentId !== undefined ){ childRefs.add( b.parentId ) }

                                changed = true;
                            }
                        }
                    }

                    for( let j = prev.moves.length - 1; j >= 0; j-- )
                    {
                        const pm  = prev.moves[ j ]!;
                        const inc = mvById.get( pm.id );

                        if( inc )
                        {
                            for( const k of GEOM_MERGE_KEYS )
                            {
                                if( inc[ k ] === undefined && pm[ k ] !== undefined )
                                {
                                    ( inc as Record<string, unknown> )[ k ] = pm[ k ];
                                }
                            }
                        }
                    }

                    const trimPatch = ( p: ReplayPatchEvent ): void =>
                    {
                        p.upserts = p.upserts.filter(( x ) => !upIds.has( x.id ));
                        p.moves   = p.moves.filter(( x ) => !upIds.has( x.id ) && !mvById.has( x.id ));
                    };
                    trimPatch( prev );

                    if( item[ 1 ]?.type === T_PATCH )
                    {
                        item[ 1 ] = { ...item[ 1 ] };
                        trimPatch( item[ 1 ]);
                    }

                    if( isEmptyPatch( prev ))
                    {
                        this.#lookahead.splice( i, 1 );
                        idx -= 1;
                    }
                }
            }

            this.#lookahead.splice( idx, 0, kf !== undefined ? [ ev, kf ] : [ ev ]);
        }

        if( !this.#settlingLookahead && this.#lookahead.length > 0 )
        {
            const nowTs = this.#hooks.now();

            if( this.#lookaheadWindowMs <= 0 ){ this.settleLookaheadUpTo( this.#lookahead.at( -1 )![ 0 ].timestamp ) }
            else if( nowTs - this.#lookahead[ 0 ]![ 0 ].timestamp >= 2 * this.#lookaheadWindowMs )
            {
                this.settleLookaheadUpTo( nowTs - this.#lookaheadWindowMs );
            }
        }
    }

    applyAnimEndGeom( box: VisualBox | undefined, anim: ReplayAnimationEvent, ts: number ): void
    {
        if( !box ){ return }

        const kf = interpolateAnimationKeyframeAt( anim, ts );

        for( const k of KF_NUM_KEYS )
        {
            if( kf[ k ] !== undefined ){ box[ k ] = kf[ k ]! }
        }
    }

    advanceSettledAnims( upToTs: number, sliceRemaining: boolean ): void
    {
        if( this.#settledAnims.length === 0 ){ return }

        const done: Array<[ ReplayAnimationEvent, number ]> = [];
        const rem: ReplayAnimationEvent[]                   = [];

        for( const anim of this.#settledAnims )
        {
            if( !this.#settledBoxesById.has( anim.targetId )){ continue }

            const endTs = anim.timestamp + max( 0, anim.duration );

            if( endTs <= upToTs ){ done.push([ anim, endTs ]) }
            else { rem.push( anim ) }
        }

        if( done.length > 1 ){ done.sort(( a, b ) => a[ 1 ] - b[ 1 ]) }

        for( const [ anim, endTs ] of done )
        {
            this.applyAnimEndGeom( this.#settledBoxesById.get( anim.targetId ), anim, endTs );
        }

        if( !sliceRemaining )
        {
            this.#settledAnims = rem;

            return;
        }

        const next: ReplayAnimationEvent[] = [];

        for( const anim of rem )
        {
            const b = this.#settledBoxesById.get( anim.targetId );

            if( b && upToTs < anim.timestamp + anim.duration )
            {
                this.applyAnimEndGeom( b, anim, upToTs );
                next.push( anim.timestamp < upToTs ? sliceAnimationAtCutoff( anim, upToTs ) : ( cloneReplayEvent( anim, 0 ) as ReplayAnimationEvent ));
            }
        }

        this.#settledAnims = next;
    }

    getSettledSnapshot(): ReplaySnapshotEvent | null
    {
        if( !this.#hasSettledStage ){ return null }

        if( !this.#settledSnapCache )
        {
            this.#settledSnapCache =
            {
                type          : T_SNAP,
                timestamp     : this.#settledTs,
                viewportW     : this.#settledVw,
                viewportH     : this.#settledVh,
                scrollX       : this.#settledSx,
                scrollY       : this.#settledSy,
                background    : this.#settledBg,
                boxes         : fromIter( this.#settledBoxesById.values(), cloneVisualBox ).sort( byOrder ),
                totalDomNodes : this.#hooks.getTotalDomNodes() || this.#settledDom,
                skippedNodes  : this.#hooks.getSkippedNodes() || this.#settledSkip,
                ...( this.#settledFonts ? { fonts : this.#settledFonts } : {})
            };
        }

        return this.#settledSnapCache;
    }

    commitSettledItem( item: StagedTuple ): void
    {
        let event = item[ 0 ];

        if( event.type !== T_ANIM && event.timestamp < this.#lastResetSnapTs )
        {
            event = { ...event, timestamp : this.#lastResetSnapTs } as ReplayEvent;
        }

        if( STAGE_TYPES.has( event.type ))
        {
            const resetSnap = event.type === T_SNAP && ( !this.#hasSettledStage || !event.preserveDormant );

            if( resetSnap || this.#hasSettledStage )
            {
                const targetTs = resetSnap ? event.timestamp : max( this.#settledTs, event.timestamp );

                if( !resetSnap ){ this.advanceSettledAnims( min( event.timestamp, targetTs ), false ) }

                if( event.type === T_SNAP )
                {
                    this.#hasSettledStage = true;
                    this.#settledVw       = event.viewportW;
                    this.#settledVh       = event.viewportH;
                    this.#settledSx       = event.scrollX;
                    this.#settledSy       = event.scrollY;
                    this.#settledBg       = event.background;
                    this.#settledDom      = event.totalDomNodes;
                    this.#settledSkip     = event.skippedNodes;

                    if( event.fonts ){ this.#settledFonts = event.fonts }

                    if( resetSnap )
                    {
                        this.#settledBoxesById.clear();
                        this.#settledVisIds.clear();

                        if( event.timestamp > this.#lastResetSnapTs ){ this.#lastResetSnapTs = event.timestamp }
                    }
                    else
                    {
                        for( const remId of event.removals ?? []){ this.#settledVisIds.delete( remId ) }
                    }

                    applyBoxMutationEvent( event, this.#settledBoxesById, this.#settledAnims );

                    for( const b of event.boxes )
                    {
                        if( b.hidden ){ this.#settledVisIds.delete( b.id ) }
                        else { this.#settledVisIds.add( b.id ) }
                    }
                }
                else
                {
                    this.#settledDom  = this.#hooks.getTotalDomNodes() || this.#settledDom;
                    this.#settledSkip = this.#hooks.getSkippedNodes() || this.#settledSkip;

                    if( event.type === T_SCROLL && event.targetId == null )
                    {
                        this.#settledSx = event.scrollX;
                        this.#settledSy = event.scrollY;
                    }
                    else if( event.type === T_RESIZE )
                    {
                        this.#settledVw = event.viewportW;
                        this.#settledVh = event.viewportH;
                    }
                    else if( event.type === T_ANIM )
                    {
                        const tb = this.#settledBoxesById.get( event.targetId );

                        if( tb )
                        {
                            if( event.duration > 0 ){ this.#settledAnims.push( cloneReplayEvent( event, 0 ) as ReplayAnimationEvent ) }
                            else { this.applyAnimEndGeom( tb, event, event.timestamp ) }
                        }
                    }
                    else
                    {
                        applyBoxMutationEvent( event, this.#settledBoxesById, this.#settledAnims );

                        if( event.type === T_PATCH )
                        {
                            for( const id of [ ...event.removals, ...( event.hiddenIds ?? []) ]){ this.#settledVisIds.delete( id ) }

                            for( const sid of event.shownIds ?? [])
                            {
                                if( this.#settledBoxesById.has( sid )){ this.#settledVisIds.add( sid ) }
                            }

                            for( const b of event.upserts )
                            {
                                if( b.hidden ){ this.#settledVisIds.delete( b.id ) }
                                else { this.#settledVisIds.add( b.id ) }
                            }
                        }
                    }
                }

                if( resetSnap ){ this.#settledAnims = sliceActiveAnimationsAt( this.#settledAnims, targetTs, this.#settledBoxesById ) }
                else { this.advanceSettledAnims( targetTs, true ) }

                this.#settledTs        = targetTs;
                this.#settledSnapCache = null;
            }
        }

        if( this.#mode === MODE_RING )
        {
            this.#ringBuffer.push( event );
        }
        else
        {
            const head             = this.#events[ 0 ];
            let stored: ReplayEvent | null = event;

            // CSS loops settle at loop end stamped with their start: never let them (or any late event) precede a trimmed head snapshot
            if( head?.type === T_SNAP && event.timestamp < head.timestamp )
            {
                if( event.type !== T_ANIM )
                {
                    stored = { ...event, timestamp : head.timestamp } as ReplayEvent;
                }
                else if( event.timestamp + max( 0, event.duration ) > head.timestamp )
                {
                    stored = sliceAnimationAtCutoff( event, head.timestamp );
                }
                else
                {
                    stored = null;
                }
            }

            if( stored )
            {
                insertReplayEventSorted( this.#events, stored );
                insertReplayEventSorted( this.#pendingChunk, stored );
                this.#eventsByteSum += estimateCompactEventBytes( stored );
            }
            const endTs          = event.type === T_ANIM ? event.timestamp + max( 0, event.duration ) : event.timestamp;

            if( endTs > this.#latestTs ){ this.#latestTs = endTs }

            const autoRetain = this.#maxDurationMs === 0 && this.#hooks.hasSink() && this.#events.length > 512
                ? max( DEFAULT_RING_BUFFER_MS, this.#lookaheadWindowMs * 4 )
                : 0;
            const winMs      = this.#maxDurationMs > 0 ? this.#maxDurationMs : autoRetain;

            if( winMs > 0 && this.#events.length >= 2 )
            {
                let cutoff      = this.#latestTs - winMs;
                const leading   = this.#events[ 0 ];
                const burstTrim = autoRetain > 0 && this.#events.length > 2048;

                if( burstTrim )
                {
                    cutoff = max( cutoff, this.#events[ this.#events.length - 1024 ]!.timestamp );
                }

                if(
                    leading?.type === T_SNAP
                    && (
                        ( cutoff > 0 && leading.timestamp < cutoff && ( this.#maxDurationMs > 0 || burstTrim || leading.timestamp + 5000 <= cutoff ))
                        || ( burstTrim && cutoff >= 0 && leading.timestamp <= cutoff )
                    )
                )
                {
                    const maxSplit = burstTrim && leading.timestamp === cutoff ? this.#events.length - 1024 : this.#events.length;
                    let split      = 1;
                    let domCnt     = leading.totalDomNodes;
                    let skipCnt    = leading.skippedNodes;

                    while( split < maxSplit && this.#events[ split ]!.timestamp <= cutoff )
                    {
                        const ev = this.#events[ split++ ]!;

                        if( ev.type === T_SNAP )
                        {
                            domCnt  = ev.totalDomNodes;
                            skipCnt = ev.skippedNodes;
                        }
                    }

                    const [ snap, anims ] = foldToSnapshot( leading, this.#events.slice( 1, split ), cutoff, domCnt, skipCnt, false );
                    this.#events          = [ snap, ...sliceActiveAnimationsAt( anims, cutoff ), ...this.#events.slice( split ) ];
                    this.#eventsByteSum   = this.#events.reduce(( s, ev ) => s + estimateCompactEventBytes( ev ), 0 );

                    if( !this.#hooks.hasSink() && this.#pendingChunk.length > 0 && this.#pendingChunk[ 0 ]!.timestamp <= cutoff )
                    {
                        this.#pendingChunk = this.#events.slice();
                    }
                }
            }
        }

        if( event.type === T_SNAP )
        {
            this.#keyframer.markKeyframeEmitted( event.timestamp );
        }
        else if(
            this.#hooks.isRecording()
            && !this.#emittingKf
            && this.#hasSettledStage
            && this.#keyframer.recordEvent( item[ 1 ] ?? event, this.#settledVisIds.size )
        )
        {
            const snap = this.getSettledSnapshot();

            if( snap )
            {
                this.#emittingKf = true;

                try
                {
                    if( this.#hooks.hasSink() && !this.isRageBurstHeld()){ this.#hooks.dispatchPendingChunkAsync() }

                    this.commitSettledItem([
                        { ...( cloneReplayEvent( snap, 0 ) as ReplaySnapshotEvent ), timestamp : event.timestamp }
                    ]);
                }
                finally
                {
                    this.#emittingKf = false;
                }
            }
        }

        this.#hooks.notifyUserOnEvent( event );
    }

    settleLookaheadUpTo( targetTs: number, drainAll = false ): void
    {
        const top = drainAll ? max( targetTs, this.#lookahead.at( -1 )?.[ 0 ].timestamp ?? targetTs ) : targetTs;

        if( top > this.#watermarkTs ){ this.#watermarkTs = top }

        if( this.#settlingLookahead || this.#watermarkTs < 0 || this.#lookahead.length === 0 ){ return }

        this.#settlingLookahead = true;

        try
        {
            const estBytes = ( evs: readonly ReplayEvent[], allStyles: Record<number, VisualStyleRecord> ): number =>
            {
                let bytes = 0;

                for( const ev of evs ){ bytes += estimateCompactEventBytes( ev ) + ( ev.type === T_SNAP ? 12 : 0 ) }

                const refs = pickReferencedStyles( allStyles, evs );

                for( const id of objKeys( refs ))
                {
                    if( !this.#hooks.isStyleEmitted( +id )){ bytes += estimateCompactStyleBytes( refs[ +id ]! ) }
                }

                return bytes;
            };

            while( this.#lookahead.length > 0 && this.#lookahead[ 0 ]![ 0 ].timestamp <= this.#watermarkTs )
            {
                const cutoff = this.#watermarkTs;
                let due      = 0;

                while( due < this.#lookahead.length && this.#lookahead[ due ]![ 0 ].timestamp <= cutoff ){ due += 1 }

                let span: StagedTuple[] = [];
                const flushSpan         = (): void =>
                {
                    if( span.length === 0 ){ return }

                    const cur    = span;
                    span         = [];
                    const deltas = cur.filter(( x ) => x[ 0 ].type === T_PATCH || x[ 0 ].type === T_ANIM );

                    if( this.#hasSettledStage && deltas.length >= 2 && !this.foldHidesVisibleContent( deltas, deltas.at( -1 )![ 0 ].timestamp ))
                    {
                        const baseSnap             = this.getSettledSnapshot()!;
                        const lastDelta            = deltas.at( -1 )!;
                        const tEnd                 = lastDelta[ 0 ].timestamp;
                        const stageEvents          = cur.map(( x ) => x[ 0 ]).filter(( ev ) => STAGE_TYPES.has( ev.type ) && ev.timestamp <= tEnd );
                        const [ candidate, anims ] = foldToSnapshot(
                            baseSnap,
                            [ ...this.#settledAnims, ...stageEvents ],
                            tEnd,
                            this.#hooks.getTotalDomNodes() || baseSnap.totalDomNodes,
                            this.#hooks.getSkippedNodes() || baseSnap.skippedNodes
                        );
                        const allStyles = this.#hooks.getCachedStyles();

                        if( anims.length === 0 && estBytes([ candidate ], allStyles ) < estBytes( deltas.map(( x ) => x[ 0 ]), allStyles ))
                        {
                            const after: StagedTuple[] = [];

                            for( const item of cur )
                            {
                                if( item[ 0 ].type !== T_PATCH && item[ 0 ].type !== T_ANIM )
                                {
                                    if( item[ 0 ].timestamp > tEnd ){ after.push( item ) }
                                    else { this.commitSettledItem( item ) }
                                }
                                else if( item === lastDelta ){ this.commitSettledItem([ candidate ]) }
                            }

                            for( const item of after ){ this.commitSettledItem( item ) }

                            return;
                        }
                    }

                    for( const item of cur ){ this.commitSettledItem( item ) }
                };

                for( const item of this.#lookahead.splice( 0, due ))
                {
                    if( BARRIER_TYPES.has( item[ 0 ].type ) || item[ 0 ].type === T_ANIM )
                    {
                        flushSpan();
                        this.commitSettledItem( item );
                    }
                    else
                    {
                        span.push( item );
                    }
                }

                flushSpan();
            }
        }
        finally
        {
            this.#settlingLookahead = false;
        }
    }

    getRingStats( baseOpts: RingBaseOpts & { styleCacheVersion : number }): Omit<ReplayStats, 'errorCount'>
    {
        return this.#ringBuffer.getStats( baseOpts );
    }

    exportDecodedRingClip( baseOpts: RingBaseOpts, frameNumber?: number ): DecodedReplayFrame
    {
        const decoded = this.#ringBuffer.exportDecodedClip({ ...baseOpts, frameNumber : frameNumber });

        for( const ev of decoded.events )
        {
            if( ev.type === T_FLAW )
            {
                const cnt = this.#flawContinuations.get( `${ev.kind}:${ev.timestamp + ( decoded.sessionOffsetMs ?? 0 )}` );

                if( cnt !== undefined && cnt > ( ev.clickCount ?? 1 )){ ev.clickCount = cnt }
            }
        }

        return decoded;
    }

    exportContinuousEvents(): ReplayEvent[]
    {
        const offset = this.#events[ 0 ]?.timestamp ?? 0;

        return this.#events.map(( ev ) => cloneReplayEvent( ev, offset ));
    }
}
