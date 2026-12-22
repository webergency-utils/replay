import
{
    OP_NAMES,
    UTF8_ENCODER,
    cloneSessionDictionaryState,
    cloneVisualStyleRecord,
    commitSessionDictionaryState,
    compressReplayFrame,
    encodeReplayFrame,
    estimateCompactBoxBytes,
    estimateCompactEventBytes
}
    from './codec';
import
{
    DEFAULT_FLAW_MAX_COALESCE_MS,
    DEFAULT_FLAW_SETTLEMENT_MS,
    DEFAULT_FLUSH_COOLDOWN_MS,
    DEFAULT_UNLOAD_BEACON_CAP_BYTES,
    DEFAULT_UNLOAD_MIN_PREROLL_MS,
    REPLAY_FLAW_PRIORITY
}
    from './constants';
import
{
    buildSnapshotFromFolded,
    cloneReplayEvent,
    computeRecordingDuration,
    foldEventsToState,
    pickReferencedStyles,
    sliceAnimationAtCutoff
}
    from './state-folder';
import
{
    measureUtf8Bytes
}
    from './styles';
import type
{
    DecodedReplayFrame,
    ReplayAnimationEvent,
    ReplayEndpointResolver,
    ReplayErrorEvent,
    ReplayEvent,
    ReplayFlushEncoding,
    ReplayFlushMeta,
    ReplayHeadersResolver,
    ReplayRecording,
    ReplaySnapshotEvent,
    SessionDictionaryState,
    VisualBox,
    VisualStyleRecord
}
    from './types';

export { measureUtf8Bytes };

const [
    T_SNAP, T_PATCH, T_PTR, T_CLICK, , T_RESIZE, T_INPUT, T_ERR, T_ANIM, T_FLAW, T_HOVER
] = OP_NAMES;

const { max, min, round : rnd } = Math;
const { isFinite : isFin }      = Number;
const objKeys                   = Object.keys;
const objEntries                = Object.entries;
const JSON_MIME                 = 'application/json';
const BEACON_MIME               = 'text/plain;charset=UTF-8';
const NO_FETCH_MSG              = 'Global fetch API is unavailable';

export type ReplayTransportOptions
    =
        {
            endpoint            ? : string | ReplayEndpointResolver
            headers             ? : Record<string, string> | ReplayHeadersResolver
            onFlush             ? : ( payload: ReplayRecording, meta: ReplayFlushMeta ) => void | Promise<void>
            onTransportError    ? : ( error: unknown ) => void
            timeoutMs           ? : number
            settlementWindowMs  ? : number
            maxCoalesceWindowMs ? : number
            flushCooldownMs     ? : number
            unloadBeaconCapBytes? : number
            unloadMinPrerollMs  ? : number
            now                 ? : () => number
        };

export type ScheduleClipOptions
    =
        {
            bypassCooldown? : boolean
        };

export type SendChunkOptions
    =
        {
            onDispatchInitiated? : () => void
            /** Every sink answered and none accepted the frame (HTTP error status, rejected `onFlush`), so it was not stored. */
            onRefused?           : () => void
        };

export type UnloadShedResult
    =
        {
            frame      : ReplayRecording
            json       : string
            byteLength : number
        };

type TrialEncodeTuple = [ ReplayRecording, number, SessionDictionaryState | undefined ];
type TrialShedTuple   = [ ReplayRecording, number, SessionDictionaryState | undefined, Set<number> ];

function isPromiseLike( value: unknown ): value is PromiseLike<unknown>
{
    return Boolean( value && typeof ( value as PromiseLike<unknown> ).then === 'function' );
}

function isHighPriorityTriggerEvent( ev: ReplayEvent ): boolean
{
    return ev.type === T_ERR || ( ev.type === T_FLAW && ev.priority === REPLAY_FLAW_PRIORITY.HIGH );
}

function getAnchorSnapshot( events: readonly ReplayEvent[]): ReplaySnapshotEvent | null
{
    return events[ 0 ]?.type === T_SNAP ? events[ 0 ] : null;
}

function forEachFrameBox( events: readonly ReplayEvent[], visit: ( box: VisualBox ) => void ): void
{
    for( const ev of events )
    {
        if( ev.type === T_SNAP || ev.type === T_PATCH )
        {
            for( const box of ( ev.type === T_SNAP ? ev.boxes : ev.upserts )){ visit( box ) }
        }
    }
}

function dropEventsWhere(
    rec: DecodedReplayFrame,
    shouldDrop: ( ev: ReplayEvent, idx: number ) => boolean
): boolean
{
    const prevLen = rec.events.length;
    rec.events    = rec.events.filter(( ev, idx ) => !shouldDrop( ev, idx ));

    return rec.events.length !== prevLen;
}

function setBoxPlaceholder( box: VisualBox, labelTag = box.tag ): void
{
    box.placeholderLabel ??= `${ labelTag } ${ rnd( box.w ) }×${ rnd( box.h ) }`;
}

function cloneDecodedFrame( rec: DecodedReplayFrame ): DecodedReplayFrame
{
    const styles: Record<number, VisualStyleRecord> = {};

    for( const [ key, record ] of objEntries( rec.styles ))
    {
        if( isFin( +key )){ styles[ +key ] = cloneVisualStyleRecord( record ) }
    }

    return {
        ...rec,
        styles : styles,
        events : rec.events.map(( ev ) => cloneReplayEvent( ev, 0 )),
        stats  : { ...rec.stats },
        ...( rec.rootStyle != null ? { rootStyle : cloneVisualStyleRecord( rec.rootStyle ) } : {})
    };
}

function pruneUnusedStyles( rec: DecodedReplayFrame ): void
{
    rec.styles = pickReferencedStyles( rec.styles, rec.events );
}

function encodeTrialCandidate(
    rec: DecodedReplayFrame,
    baseDict: SessionDictionaryState | undefined,
    refreshStats: boolean
): TrialEncodeTuple
{
    if( refreshStats )
    {
        const boxIds      = new Set<number>();
        let errorCount    = 0;
        let totalDomNodes = rec.stats.totalDomNodes;
        let skippedNodes  = rec.stats.skippedNodes;

        for( const ev of rec.events )
        {
            if( ev.type === T_SNAP )
            {
                totalDomNodes = ev.totalDomNodes;
                skippedNodes  = ev.skippedNodes;
            }
            else if( ev.type === T_ERR )
            {
                errorCount += 1;
            }
        }

        forEachFrameBox( rec.events, ( box ) => boxIds.add( box.id ));

        rec.duration = computeRecordingDuration( rec.events );
        rec.stats    =
        {
            ...rec.stats,
            totalDomNodes : totalDomNodes,
            capturedBoxes : boxIds.size,
            skippedNodes  : skippedNodes,
            uniqueStyles  : objKeys( rec.styles ).length,
            eventCount    : rec.events.length,
            errorCount    : errorCount
        };
    }

    const trialDict = baseDict ? cloneSessionDictionaryState( baseDict ) : undefined;
    const frame     = encodeReplayFrame( rec, trialDict );

    return [ frame, frame.st[ 6 ], trialDict ];
}

function trimPreFlawHistory( rec: DecodedReplayFrame, minPrerollMs: number ): boolean
{
    let firstHighPrioTs = Infinity;

    for( const ev of rec.events )
    {
        if( isHighPriorityTriggerEvent( ev ) && ev.timestamp < firstHighPrioTs )
        {
            firstHighPrioTs = ev.timestamp;
        }
    }

    const anchor = getAnchorSnapshot( rec.events );
    const cutoff = firstHighPrioTs - minPrerollMs;

    if( !isFin( firstHighPrioTs ) || cutoff <= 0 || !anchor || cutoff <= anchor.timestamp )
    {
        return false;
    }

    const evicted: ReplayEvent[]                = [];
    const retained: ReplayEvent[]               = [];
    let totalDomNodes                           = anchor.totalDomNodes;
    let skippedNodes                            = anchor.skippedNodes;
    let latestRootStyle: VisualStyleRecord | undefined;

    for( let i = 1; i < rec.events.length; i++ )
    {
        const ev = rec.events[ i ]!;

        if( ev.timestamp <= cutoff )
        {
            if( ev.type === T_SNAP )
            {
                totalDomNodes = ev.totalDomNodes;
                skippedNodes  = ev.skippedNodes;
            }
            else if( ev.type === T_RESIZE && ev.rootStyle != null )
            {
                latestRootStyle = ev.rootStyle;
            }

            evicted.push( ev );
        }
        else
        {
            retained.push( cloneReplayEvent( ev, cutoff ));
        }
    }

    const folded   = foldEventsToState( anchor, evicted, cutoff );
    const crossing = folded.activeAnimations
        .filter(( a ) => a.timestamp <= cutoff )
        .map(( a ): ReplayAnimationEvent => ({ ...sliceAnimationAtCutoff( a, cutoff ), timestamp : 0 }));

    if( latestRootStyle != null )
    {
        rec.rootStyle = cloneVisualStyleRecord( latestRootStyle );
    }

    rec.events =
    [
        buildSnapshotFromFolded( folded, 0, totalDomNodes, skippedNodes, anchor ),
        ...crossing,
        ...retained
    ];
    rec.sessionOffsetMs = ( rec.sessionOffsetMs ?? 0 ) + cutoff;
    pruneUnusedStyles( rec );

    return true;
}

function shedBatchLoop(
    working: DecodedReplayFrame,
    initialCurrent: TrialEncodeTuple,
    capBytes: number,
    baseDict: SessionDictionaryState | undefined,
    prune: boolean,
    stepBatch: ( estimate: number ) => boolean
): TrialEncodeTuple
{
    let current = initialCurrent;

    while( current[ 1 ] > capBytes && stepBatch( current[ 1 ]))
    {
        if( prune ){ pruneUnusedStyles( working ) }

        current = encodeTrialCandidate( working, baseDict, true );
    }

    return current;
}

function shedAnchorBoxes(
    working: DecodedReplayFrame,
    initialCurrent: TrialEncodeTuple,
    capBytes: number,
    protectedBoxIds: Set<number>,
    allowProtectedFallback: boolean,
    baseDict: SessionDictionaryState | undefined
): TrialEncodeTuple
{
    return shedBatchLoop( working, initialCurrent, capBytes, baseDict, true, ( startEstimate ) =>
    {
        const anchor = getAnchorSnapshot( working.events );

        if( !anchor || anchor.boxes.length === 0 ){ return false }

        const boxById = new Map<number, VisualBox>( anchor.boxes.map(( box ) => [ box.id, box ]));
        const sorted  = [ ...anchor.boxes ].sort(( a, b ) => ( a.w * a.h ) - ( b.w * b.h ));
        const unprot  = sorted.filter(( box ) => !protectedBoxIds.has( box.id ));
        const pool    = unprot.length > 0 ? unprot : ( allowProtectedFallback ? sorted : []);

        let estimate    = startEstimate;
        const removeIds = new Set<number>();

        for( const box of pool )
        {
            if( estimate <= capBytes ){ break }

            removeIds.add( box.id );
            estimate -= estimateCompactBoxBytes( box );
        }

        if( removeIds.size === 0 ){ return false }

        for( const child of anchor.boxes )
        {
            if( removeIds.has( child.id ) || child.parentId == null || !removeIds.has( child.parentId ))
            {
                continue;
            }

            const seen        = new Set<number>([ child.id ]);
            let ancId         : number | undefined = child.parentId;
            let anc           : VisualBox | undefined;
            let dx            = 0;
            let dy            = 0;
            let promotedFixed = false;

            while( ancId != null && removeIds.has( ancId ) && !seen.has( ancId ) && ( anc = boxById.get( ancId )))
            {
                seen.add( ancId );
                dx += anc.x - ( anc.scrollLeft ?? 0 );
                dy += anc.y - ( anc.scrollTop ?? 0 );

                if( anc.fixed )
                {
                    promotedFixed = true;
                    ancId         = undefined;
                    break;
                }

                ancId = anc.parentId;
            }

            child.x = ( rnd(( child.x + dx ) * 1000 ) / 1000 ) || 0;
            child.y = ( rnd(( child.y + dy ) * 1000 ) / 1000 ) || 0;

            if( ancId != null && boxById.has( ancId ) && !removeIds.has( ancId ))
            {
                child.parentId = ancId;
            }
            else
            {
                delete child.parentId;

                if( promotedFixed ){ child.fixed = true }
            }
        }

        anchor.boxes = anchor.boxes.filter(( box ) => !removeIds.has( box.id ));

        return true;
    });
}

function shedEventsByFilter(
    working: DecodedReplayFrame,
    initialCurrent: TrialEncodeTuple,
    capBytes: number,
    baseDict: SessionDictionaryState | undefined,
    canDrop: ( ev: ReplayEvent, idx: number ) => boolean,
    prune = true
): TrialEncodeTuple
{
    return shedBatchLoop( working, initialCurrent, capBytes, baseDict, prune, ( startEstimate ) =>
    {
        let estimate  = startEstimate;
        const dropSet = new Set<number>();

        for( let i = 0; i < working.events.length && estimate > capBytes; i++ )
        {
            const ev = working.events[ i ]!;

            if( canDrop( ev, i ))
            {
                dropSet.add( i );
                estimate -= estimateCompactEventBytes( ev );
            }
        }

        return dropSet.size > 0 && dropEventsWhere( working, ( _ev, idx ) => dropSet.has( idx ));
    });
}

function runTrialShedding(
    candidate: DecodedReplayFrame,
    capBytes: number,
    minPrerollMs: number,
    baseDict: SessionDictionaryState | undefined
): TrialShedTuple
{
    const strippedBgIds = new Set<number>();
    const finish        = ( state: TrialEncodeTuple ): TrialShedTuple => [ state[ 0 ], state[ 1 ], state[ 2 ], strippedBgIds ];
    const initial       = encodeTrialCandidate( candidate, baseDict, false );

    if( initial[ 1 ] <= capBytes ){ return finish( initial ) }

    const working           = cloneDecodedFrame( candidate );
    working.truncatedUnload = true;

    let current: TrialEncodeTuple | null = null;

    const cheapSteps: Array<() => boolean> =
    [
        () =>
        {
            let mod = false;

            forEachFrameBox( working.events, ( box ) =>
            {
                if( box.src?.startsWith( 'data:image/' ))
                {
                    delete box.src;
                    setBoxPlaceholder( box );
                    mod = true;
                }
            });

            for( const [ key, record ] of objEntries( working.styles ))
            {
                const id = Number( key );

                if( isFin( id ) && baseDict?.emittedStyleIds.has( id )){ continue }

                let stripped = false;

                if( record.bgImage?.includes( 'data:image/' ))
                {
                    delete record.bgImage;
                    stripped = true;
                }

                if( record.maskImage?.includes( 'data:image/' ))
                {
                    delete record.maskImage;
                    stripped = true;
                }

                if( stripped )
                {
                    if( isFin( id )){ strippedBgIds.add( id ) }

                    mod = true;
                }
            }

            return mod;
        },
        () =>
        {
            let mod = false;

            forEachFrameBox( working.events, ( box ) =>
            {
                if( box.svg != null && ( box.svg.length > 512 || measureUtf8Bytes( box.svg ) > 512 ))
                {
                    delete box.svg;
                    setBoxPlaceholder( box, 'svg' );
                    mod = true;
                }
            });

            return mod;
        },
        () => trimPreFlawHistory( working, minPrerollMs ),
        () => dropEventsWhere( working, ( ev ) => ev.type === T_PTR ),
        () =>
        {
            let mod = false;

            for( const ev of working.events )
            {
                if(( ev.type === T_CLICK || ev.type === T_INPUT || ev.type === T_FLAW ) && ev.selector != null )
                {
                    delete ev.selector;
                    mod = true;
                }
            }

            return mod;
        },
        () =>
        {
            let mod = false;

            forEachFrameBox( working.events, ( box ) =>
            {
                if( box.hoverStyleId != null )
                {
                    delete box.hoverStyleId;
                    mod = true;
                }
            });

            if( dropEventsWhere( working, ( ev ) => ev.type === T_HOVER )){ mod = true }

            if( mod ){ pruneUnusedStyles( working ) }

            return mod;
        },
        () =>
        {
            let mod = false;

            for( const ev of working.events )
            {
                if( ev.type === T_SNAP && ev.fonts != null )
                {
                    delete ev.fonts;
                    mod = true;
                }
            }

            return mod;
        }
    ];

    for( const step of cheapSteps )
    {
        if( step())
        {
            current = encodeTrialCandidate( working, baseDict, true );

            if( current[ 1 ] <= capBytes ){ return finish( current ) }
        }
    }

    current ??= encodeTrialCandidate( working, baseDict, true );

    current = shedEventsByFilter(
        working,
        current,
        capBytes,
        baseDict,
        ( ev ) => ev.type === T_ANIM || ev.type === T_PATCH
    );

    if( current[ 1 ] <= capBytes ){ return finish( current ) }

    current = shedEventsByFilter(
        working,
        current,
        capBytes,
        baseDict,
        ( ev, idx ) => !( idx === 0 && ev.type === T_SNAP ) && !isHighPriorityTriggerEvent( ev )
    );

    if( current[ 1 ] <= capBytes ){ return finish( current ) }

    const anchor       = getAnchorSnapshot( working.events );
    const boxById      = new Map<number, VisualBox>( anchor ? anchor.boxes.map(( box ) => [ box.id, box ]) : []);
    const protectedIds = new Set<number>();

    for( const ev of working.events )
    {
        if( ev.type === T_FLAW && ev.priority === REPLAY_FLAW_PRIORITY.HIGH )
        {
            for( let id = ev.targetId; id != null && !protectedIds.has( id ); id = boxById.get( id )?.parentId )
            {
                protectedIds.add( id );
            }
        }
    }

    current = shedAnchorBoxes( working, current, capBytes, protectedIds, false, baseDict );

    if( current[ 1 ] > capBytes )
    {
        let truncatedAny = false;

        for( const ev of working.events )
        {
            if( ev.type === T_ERR && ev.stack && ev.stack.length > 300 )
            {
                ev.stack     = ev.stack.slice( 0, 300 );
                truncatedAny = true;
            }
        }

        if( truncatedAny ){ current = encodeTrialCandidate( working, baseDict, true ) }

        if( current[ 1 ] > capBytes )
        {
            const errors = working.events.filter(( ev ): ev is ReplayErrorEvent => ev.type === T_ERR );

            if( errors.length > 2 )
            {
                const firstErr = errors[ 0 ]!;
                const lastErr  = errors.at( -1 )!;
                const sigOf    = ( ev: ReplayErrorEvent ): string => `${ ev.source }::${ ev.message }`;
                const seenSigs = new Set([ sigOf( firstErr ), sigOf( lastErr ) ]);

                if(
                    dropEventsWhere( working, ( ev ) =>
                    {
                        if( ev.type !== T_ERR || ev === firstErr || ev === lastErr ){ return false }

                        const sig = sigOf( ev );
                        const had = seenSigs.has( sig );
                        seenSigs.add( sig );

                        return had;
                    })
                )
                {
                    current = encodeTrialCandidate( working, baseDict, true );
                }

                if( current[ 1 ] > capBytes )
                {
                    current = shedEventsByFilter(
                        working,
                        current,
                        capBytes,
                        baseDict,
                        ( ev ) => ev.type === T_ERR && ev !== firstErr && ev !== lastErr,
                        false
                    );
                }
            }
        }
    }

    return finish( current[ 1 ] > capBytes ? shedAnchorBoxes( working, current, capBytes, protectedIds, true, baseDict ) : current );
}

export function shedDecodedFrameForUnload(
    candidate: DecodedReplayFrame,
    capBytes = DEFAULT_UNLOAD_BEACON_CAP_BYTES,
    minPrerollMs = DEFAULT_UNLOAD_MIN_PREROLL_MS,
    sessionDict?: SessionDictionaryState
): UnloadShedResult
{
    const [ frame, byteLength, trialDict, strippedIds ] = runTrialShedding(
        candidate,
        capBytes,
        minPrerollMs,
        sessionDict
    );

    if( sessionDict && trialDict && byteLength <= capBytes )
    {
        commitSessionDictionaryState( sessionDict, trialDict, strippedIds );
    }

    return {
        frame      : frame,
        json       : JSON.stringify( frame ),
        byteLength : byteLength
    };
}

export function shedPayloadForUnload(
    candidate: DecodedReplayFrame,
    capBytes?: number,
    minPrerollMs?: number,
    sessionDict?: SessionDictionaryState
): ReplayRecording
{
    return shedDecodedFrameForUnload( candidate, capBytes, minPrerollMs, sessionDict ).frame;
}

function buildFlushMeta(
    frame: ReplayRecording,
    encoding: ReplayFlushEncoding,
    uncompressedBytes: number,
    wireBytes: number,
    wireData: Uint8Array | string,
    isUnload: boolean
): ReplayFlushMeta
{
    return {
        sessionId         : frame.sid,
        frameNumber       : frame.fn,
        encoding          : encoding,
        uncompressedBytes : uncompressedBytes,
        wireBytes         : wireBytes,
        wireData          : wireData,
        isUnload          : isUnload
    };
}

function createTransportCore(
    self: ReplayTransport,
    options: ReplayTransportOptions
): [ () => boolean, () => boolean, () => boolean, () => boolean, () => boolean ]
{
    const rawTimeout          = options.timeoutMs ?? 10000;
    const endpoint            = options.endpoint;
    const headers             = typeof options.headers === 'function'
        ? options.headers
        : ( options.headers ? { ...options.headers } : undefined );
    let onFlush               = options.onFlush;
    let onTransportError      = options.onTransportError;
    const timeoutMs           = isFin( rawTimeout ) && rawTimeout > 0 ? rawTimeout : 0;
    const settlementWindowMs  = options.settlementWindowMs ?? DEFAULT_FLAW_SETTLEMENT_MS;
    const maxCoalesceWindowMs = options.maxCoalesceWindowMs ?? DEFAULT_FLAW_MAX_COALESCE_MS;
    const flushCooldownMs     = options.flushCooldownMs ?? DEFAULT_FLUSH_COOLDOWN_MS;
    const unloadCapBytes      = options.unloadBeaconCapBytes ?? DEFAULT_UNLOAD_BEACON_CAP_BYTES;
    const unloadPrerollMs     = options.unloadMinPrerollMs ?? DEFAULT_UNLOAD_MIN_PREROLL_MS;
    const now                 = options.now ?? (() => Date.now());

    let settlementTimer: ReturnType<typeof setTimeout> | null    = null;
    let firstTriggerAt: number | null                            = null;
    let pendingBuilder: (() => ReplayRecording | null ) | null   = null;
    let disposed                                                 = false;
    let sessionEpoch                                             = 0;
    let abortEpoch                                               = 0;
    let preDispatchEpoch                                         = 0;
    let internalOpDepth                                          = 0;
    let syncInternalOpDepth                                      = 0;
    let hasPendingFlaw                                           = false;
    let hasDeferredFlaw                                          = false;
    let lastClipFlushAt                                          = -Infinity;
    const inFlightControllers                                    = new Set<AbortController>();

    const hasSink  = (): boolean => Boolean( endpoint || onFlush );
    const isStale  = ( se: number, ae: number ): boolean => disposed || sessionEpoch !== se || abortEpoch !== ae;
    const isPreCut = ( se: number, ae: number, pe: number ): boolean => isStale( se, ae ) || preDispatchEpoch !== pe;
    const inCool   = ( ts: number ): boolean => isFin( lastClipFlushAt ) && flushCooldownMs > 0 && ( ts - lastClipFlushAt ) < flushCooldownMs;

    const cancelClip = (): void =>
    {
        clearTimeout( settlementTimer ?? undefined );
        settlementTimer = firstTriggerAt = pendingBuilder = null;
        hasPendingFlaw  = false;
    };

    const abortInFlight = (): void =>
    {
        preDispatchEpoch += 1;
        abortEpoch       += 1;

        for( const controller of [ ...inFlightControllers ])
        {
            try
            {
                controller.abort();
            }
            catch
            {
                // Ignore AbortController errors during teardown or session reset
            }
        }

        inFlightControllers.clear();
    };

    const runInternal = <T>( fn: () => T ): T =>
    {
        internalOpDepth     += 1;
        syncInternalOpDepth += 1;
        let asyncTracked     = false;
        const dec            = (): void =>
        {
            internalOpDepth = max( 0, internalOpDepth - 1 );
        };

        try
        {
            const result = fn();

            if( isPromiseLike( result ))
            {
                asyncTracked = true;

                return result.then(
                    ( value ) =>
                    {
                        dec();

                        return value;
                    },
                    ( err: unknown ) =>
                    {
                        dec();

                        throw err;
                    }
                ) as unknown as T;
            }

            return result;
        }
        finally
        {
            syncInternalOpDepth = max( 0, syncInternalOpDepth - 1 );

            if( !asyncTracked ){ dec() }
        }
    };

    const reportError = ( error: unknown, se?: number, ae?: number ): void =>
    {
        if( disposed || !onTransportError || ( se != null && sessionEpoch !== se ) || ( ae != null && abortEpoch !== ae ))
        {
            return;
        }

        try
        {
            const res: unknown = runInternal(() => onTransportError!( error ));

            if( isPromiseLike( res )){ void res.then( undefined, () => undefined ) }
        }
        catch
        {
            // Ignore errors from diagnostic hooks
        }
    };

    const failWith = ( err: unknown, se?: number, ae?: number ): false =>
    {
        reportError( err, se, ae );

        return false;
    };

    const tryInternal = <T>( fn: () => T, se?: number, ae?: number ): [ T ] | null =>
    {
        try
        {
            return [ runInternal( fn ) ];
        }
        catch( err )
        {
            failWith( err, se, ae );

            return null;
        }
    };

    const resolveEndpoint = ( meta: ReplayFlushMeta, se?: number, ae?: number ): [ string, Record<string, string> ] | null =>
    {
        if( !endpoint ){ return null }

        return tryInternal((): [ string, Record<string, string> ] =>
        {
            const hdrs = typeof headers === 'function' ? headers( meta ) : headers;

            return [
                typeof endpoint === 'function' ? endpoint( meta ) : endpoint,
                hdrs ? { ...hdrs } : {}
            ];
        }, se, ae )?.[ 0 ] ?? null;
    };

    const invokeOnFlush = (
        payload: ReplayRecording,
        meta: ReplayFlushMeta,
        se: number,
        ae?: number
    ): boolean | Promise<boolean> =>
    {
        if( !onFlush || ( ae != null ? isStale( se, ae ) : disposed )){ return false }

        const res = tryInternal(() => onFlush!( payload, meta ), se, ae );

        if( !res ){ return false }

        const p = isPromiseLike( res[ 0 ])
            ? ( res[ 0 ].then(() => ae == null ? ( !disposed && sessionEpoch === se ) : !isStale( se, ae ), ( err: unknown ) => failWith( err, se, ae )) as Promise<boolean> )
            : null;

        return p ?? ( ae == null ? !disposed : !isStale( se, ae ));
    };

    const settleFetch = ( promise: Promise<Response>, se: number, ae?: number, onAnswer?: ( ok: boolean ) => void ): Promise<boolean> =>
        promise.then(
            ( response ) =>
            {
                if( ae != null && isStale( se, ae )){ return false }

                onAnswer?.( response.ok );

                return response.ok ? true : failWith( new Error( `Replay transport HTTP ${ response.status }` ), se, ae );
            },
            ( err: unknown ) => failWith( err, se, ae )
        );

    const makePostInit = (
        ct: string,
        extraHeaders: Record<string, string>,
        body: BodyInit,
        keepalive?: boolean
    ): RequestInit => ({
        method   : 'POST',
        headers  : { 'Content-Type' : ct, ...extraHeaders },
        body     : body,
        priority : 'low',
        ...( keepalive ? { keepalive : true } : {})
    });

    const dispatchFetchAsync = async (
        url: string,
        extraHeaders: Record<string, string>,
        contentType: string,
        wireData: Uint8Array | string,
        se: number,
        ae: number,
        onAnswer?: ( ok: boolean ) => void
    ): Promise<boolean> =>
    {
        if( isStale( se, ae )){ return false }

        if( typeof fetch !== 'function' )
        {
            return failWith( new Error( NO_FETCH_MSG ), se, ae );
        }

        const controller                                    = typeof AbortController !== 'undefined' ? new AbortController() : null;
        let timeoutId: ReturnType<typeof setTimeout> | null = null;
        const init                                          = makePostInit( contentType, extraHeaders, wireData as BodyInit );

        if( controller )
        {
            inFlightControllers.add( controller );
            init.signal = controller.signal;

            if( timeoutMs > 0 )
            {
                timeoutId = setTimeout(() => controller.abort(), timeoutMs );
            }
        }

        try
        {
            const wrapped = tryInternal((): Promise<Response> =>
            {
                const rawFetch = fetch( url, init );

                if( !controller ){ return rawFetch }

                return new Promise<Response>(( resolve, reject ) =>
                {
                    const onAbort = (): void => queueMicrotask(() =>
                        reject( controller.signal.reason ?? new DOMException( 'Aborted', 'AbortError' ))
                    );

                    if( controller.signal.aborted ){ onAbort() }
                    else { controller.signal.addEventListener( 'abort', onAbort, { once : true }) }

                    const cleanup = (): void =>
                    {
                        controller.signal.removeEventListener( 'abort', onAbort );
                    };

                    rawFetch.then(
                        ( res ) =>
                        {
                            cleanup();
                            resolve( res );
                        },
                        ( err: unknown ) =>
                        {
                            cleanup();
                            reject( err );
                        }
                    );
                });
            }, se, ae );

            return wrapped ? await settleFetch( wrapped[ 0 ], se, ae, onAnswer ) : false;
        }
        finally
        {
            clearTimeout( timeoutId ?? undefined );

            if( controller ){ inFlightControllers.delete( controller ) }
        }
    };

    const sendChunkForEpoch = async (
        frame: ReplayRecording,
        se: number,
        ae: number,
        pe: number,
        sendOpts?: SendChunkOptions
    ): Promise<boolean> =>
    {
        if( isPreCut( se, ae, pe ) || !hasSink()){ return false }

        return await runInternal( async (): Promise<boolean> =>
        {
            let rawLen                        = frame.st[ 6 ] ?? 0;
            let encoding: ReplayFlushEncoding = 'identity';
            let wireData: Uint8Array | string = '';
            let wireBytes                     = 0;
            let contentType                   = JSON_MIME;

            if( endpoint )
            {
                const jsonWrap = tryInternal(() => JSON.stringify( frame ), se, ae );

                if( !jsonWrap ){ return false }

                const json   = jsonWrap[ 0 ];
                const utf8   = UTF8_ENCODER.encode( json );
                rawLen       = utf8.byteLength;
                wireData     = json;
                wireBytes    = rawLen;

                if( typeof globalThis.CompressionStream === 'function' )
                {
                    try
                    {
                        const gz = await compressReplayFrame( utf8 );

                        if( isPreCut( se, ae, pe )){ return false }

                        encoding    = 'gzip';
                        wireData    = gz;
                        wireBytes   = gz.byteLength;
                        contentType = 'application/gzip';
                    }
                    catch
                    {
                        if( isPreCut( se, ae, pe )){ return false }
                    }
                }
            }

            if( isPreCut( se, ae, pe ) || !hasSink()){ return false }

            if( sendOpts?.onDispatchInitiated && !tryInternal(() => sendOpts.onDispatchInitiated!(), se, ae ))
            {
                return false;
            }

            if( isStale( se, ae )){ return false }

            const meta  = buildFlushMeta( frame, encoding, rawLen, wireBytes, wireData, false );
            let ok      = onFlush ? await invokeOnFlush( frame, meta, se, ae ) : true;
            let refused = !ok;

            if( isStale( se, ae )){ return false }

            if( endpoint )
            {
                const resolved = resolveEndpoint( meta, se, ae );

                if( !resolved || isStale( se, ae )){ return false }

                let answeredError = false;
                const fetched    = await dispatchFetchAsync( resolved[ 0 ], resolved[ 1 ], contentType, wireData, se, ae, ( resOk ) =>
                {
                    answeredError = !resOk;
                });

                refused = answeredError && ( !onFlush || refused );
                ok      = fetched && ok;
            }

            if( isStale( se, ae )){ return false }

            if( !ok && refused ){ sendOpts?.onRefused?.() }

            return ok;
        });
    };

    const buildAndSendClip = async (
        builder: () => ReplayRecording | null,
        se: number,
        hadDeferred: boolean,
        flushTs?: number
    ): Promise<boolean> =>
    {
        const ae      = abortEpoch;
        const pe      = preDispatchEpoch;
        const payload = tryInternal( builder, se, ae )?.[ 0 ];

        if( isPreCut( se, ae, pe ) || !payload || payload.e.length === 0 )
        {
            return false;
        }

        hasDeferredFlaw = false;
        lastClipFlushAt = flushTs ?? now();

        const sent = await sendChunkForEpoch( payload, se, ae, pe );

        if( !sent && hadDeferred && !isStale( se, ae )){ hasDeferredFlaw = true }

        return sent;
    };

    const clearSessionWork = (): void =>
    {
        hasDeferredFlaw = false;
        cancelClip();
        abortInFlight();
    };

    Object.assign( self, {
        cancelPreDispatchChunks : (): void =>
        {
            preDispatchEpoch += 1;
        },
        abortInFlightChunks : abortInFlight,
        resetSession        : (): void =>
        {
            sessionEpoch   += 1;
            lastClipFlushAt = -Infinity;
            clearSessionWork();
        },
        sendChunk : ( frame: ReplayRecording, sendOpts?: SendChunkOptions ): Promise<boolean> =>
            sendChunkForEpoch( frame, sessionEpoch, abortEpoch, preDispatchEpoch, sendOpts ),
        scheduleHighPriorityClip : ( buildPayload: () => ReplayRecording | null, clipOpts?: ScheduleClipOptions ): boolean =>
        {
            if( disposed || !hasSink()){ return false }

            const currentNow = now();

            if( settlementTimer === null )
            {
                if( !clipOpts?.bypassCooldown && inCool( currentNow ))
                {
                    hasDeferredFlaw = true;

                    return false;
                }

                firstTriggerAt = currentNow;
            }
            else
            {
                clearTimeout( settlementTimer );
                firstTriggerAt ??= currentNow;
            }

            hasPendingFlaw = true;
            pendingBuilder = buildPayload;

            settlementTimer = setTimeout(() =>
            {
                const se          = sessionEpoch;
                const builder     = pendingBuilder;
                const hadDeferred = hasDeferredFlaw;
                cancelClip();

                if( !disposed && sessionEpoch === se && hasSink() && builder )
                {
                    void buildAndSendClip( builder, se, hadDeferred );
                }
            }, max( 0, min( settlementWindowMs, maxCoalesceWindowMs - ( currentNow - firstTriggerAt ))));

            return true;
        },
        flushNow : async ( buildPayload: () => ReplayRecording | null, clipOpts?: ScheduleClipOptions ): Promise<boolean> =>
        {
            if( disposed || !hasSink()){ return false }

            const se         = sessionEpoch;
            const currentNow = now();

            if( clipOpts?.bypassCooldown === false && inCool( currentNow ))
            {
                return false;
            }

            const hadDeferred = hasDeferredFlaw;
            cancelClip();

            return await buildAndSendClip( buildPayload, se, hadDeferred, currentNow );
        },
        flushOnUnload : ( buildCandidate: () => DecodedReplayFrame | null, sessionDict?: SessionDictionaryState ): ReplayRecording | null =>
        {
            if( disposed || !hasSink()){ return null }

            cancelClip();

            const candidate = tryInternal( buildCandidate )?.[ 0 ];

            if( !candidate || candidate.events.length === 0 ){ return null }

            const shedWrap = tryInternal((): [ TrialShedTuple, string ] =>
            {
                const res = runTrialShedding( candidate, unloadCapBytes, unloadPrerollMs, sessionDict );

                return [ res, JSON.stringify( res[ 0 ]) ];
            });

            if( !shedWrap ){ return null }

            const [[ frame, byteLength, trialDict, strippedIds ], shedJson ] = shedWrap[ 0 ];
            const meta                                                       = buildFlushMeta( frame, 'identity', byteLength, byteLength, shedJson, true );
            const se                                       = sessionEpoch;
            const pendingConfirms: Array<Promise<boolean>> = [];
            const res                                      = onFlush ? invokeOnFlush( frame, meta, se ) : false;
            const onFlushOk                                = isPromiseLike( res ) ? ( pendingConfirms.push( res ), true ) : res;
            let networkOk                                  = false;

            if( endpoint )
            {
                const resolved = resolveEndpoint( meta );

                if( resolved )
                {
                    const [ url, extraHeaders ] = resolved;
                    let beaconOk                = false;

                    if(
                        objKeys( extraHeaders ).length === 0
                        && typeof navigator !== 'undefined'
                        && typeof navigator.sendBeacon === 'function'
                    )
                    {
                        beaconOk = tryInternal(
                            () => navigator.sendBeacon( url, new Blob([ shedJson ], { type : BEACON_MIME }))
                        )?.[ 0 ] === true;
                    }

                    if( beaconOk )
                    {
                        networkOk = true;
                    }
                    else if( !disposed )
                    {
                        if( byteLength > 65536 )
                        {
                            reportError( new Error( `Unload exceeds 65536B (${ byteLength }B)` ));
                        }
                        else if( typeof fetch !== 'function' )
                        {
                            reportError( new Error( NO_FETCH_MSG ));
                        }
                        else
                        {
                            const wrapped = tryInternal(() =>
                                fetch( url, makePostInit( JSON_MIME, extraHeaders, shedJson, true ))
                            );

                            if( wrapped )
                            {
                                pendingConfirms.push( settleFetch( wrapped[ 0 ], se ));
                                networkOk = true;
                            }
                        }
                    }
                }
            }

            const accepted = ( onFlush ? onFlushOk : true ) && ( endpoint ? networkOk : true );

            if( !accepted ){ return null }

            if( candidate.mode === 'ring-buffer' )
            {
                lastClipFlushAt = now();
            }

            hasDeferredFlaw = false;

            if( sessionDict && trialDict )
            {
                const commit = (): void => commitSessionDictionaryState( sessionDict, trialDict, strippedIds );

                if( pendingConfirms.length === 0 ){ commit() }
                else
                {
                    void Promise.all( pendingConfirms ).then(( r ) =>
                    {
                        if( !disposed && sessionEpoch === se && r.every( Boolean )){ commit() }
                    });
                }
            }

            return frame;
        },
        cancelPendingClip : cancelClip,
        dispose           : (): void =>
        {
            disposed         = true;
            onFlush          = undefined;
            onTransportError = undefined;
            clearSessionWork();
        }
    });

    return [
        hasSink,
        (): boolean => !disposed && Boolean( onFlush ),
        (): boolean => internalOpDepth > 0,
        (): boolean => hasPendingFlaw || hasDeferredFlaw,
        (): boolean => syncInternalOpDepth > 0
    ];
}

export class ReplayTransport
{
    #g                               : [ () => boolean, () => boolean, () => boolean, () => boolean, () => boolean ];
    declare cancelPreDispatchChunks  : () => void;
    declare abortInFlightChunks      : () => void;
    declare resetSession             : () => void;
    declare sendChunk                : ( frame: ReplayRecording, options?: SendChunkOptions ) => Promise<boolean>;
    declare scheduleHighPriorityClip : ( buildPayload: () => ReplayRecording | null, options?: ScheduleClipOptions ) => boolean;
    declare flushNow                 : ( buildPayload: () => ReplayRecording | null, options?: ScheduleClipOptions ) => Promise<boolean>;
    declare flushOnUnload            : ( buildCandidate: () => DecodedReplayFrame | null, sessionDict?: SessionDictionaryState ) => ReplayRecording | null;
    declare cancelPendingClip        : () => void;
    declare dispose                  : () => void;

    constructor( options: ReplayTransportOptions = {})
    {
        this.#g = createTransportCore( this, options );
    }

    get hasSink(): boolean { return this.#g[ 0 ]() }

    get hasOnFlushSink(): boolean { return this.#g[ 1 ]() }

    get isInInternalOp(): boolean { return this.#g[ 2 ]() }

    get hasPendingHighPrioFlaw(): boolean { return this.#g[ 3 ]() }

    get isInSyncInternalOp(): boolean { return this.#g[ 4 ]() }
}
