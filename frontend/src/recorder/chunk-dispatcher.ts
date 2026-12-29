import
{
    cloneSessionDictionaryState,
    createSessionDictionaryState,
    encodeReplayFrame
}
    from '../codec';
import { REPLAY_PROTOCOL_VERSION } from '../constants';
import
{
    cloneReplayEvent,
    computeRecordingDuration,
    insertReplayEventSorted,
    pickReferencedStyles,
    sliceAnimationAtCutoff
}
    from '../state-folder';
import { ReplayTransport } from '../transport';
import type
{
    DecodedReplayFrame,
    ReplayCaptureMode,
    ReplayEvent,
    ReplayRecorderOptions,
    ReplayRecording,
    ReplaySnapshotEvent,
    ReplayStats,
    SessionDictionaryState,
    VisualStyleRecord
}
    from '../types';
import
{
    MODE_CONT,
    MODE_RING,
    T_ANIM,
    T_SNAP,
    hasStyleKeys,
    isFin,
    max
}
    from './error-redactor';
import type { RingBaseOpts, UnconfirmedTuple } from './error-redactor';

let fallbackSessionCounter = 0;

function allocSessionId(): string
{
    return globalThis.crypto?.randomUUID?.()
        ?? `replay-${Date.now().toString( 36 )}-${( ++fallbackSessionCounter ).toString( 36 )}-${Math.random().toString( 36 ).slice( 2, 10 )}`;
}

export type ChunkDispatcherHooks
=
{
    isRecording                     : () => boolean
    runSuppressed                   : <T>( fn: () => T ) => T
    getCachedStyles                 : () => Record<number, VisualStyleRecord>
    getRootStyle                    : () => VisualStyleRecord | undefined
    getStats                        : () => ReplayStats
    getWatermarkTs                  : () => number
    getSettledSnapshot              : () => ReplaySnapshotEvent | null
    getSettledTs                    : () => number
    getLookaheadEvents              : () => ReplayEvent[]
    getPendingChunk                 : () => ReplayEvent[]
    setPendingChunk                 : ( next: ReplayEvent[]) => void
    drainPendingChunk               : () => ReplayEvent[]
    oldestStoredTimestamp           : () => number
    isRageBurstHeld                 : () => boolean
    getRingBufferEventCount         : () => number
    exportDecodedRingClip           : ( baseOpts: RingBaseOpts, frameNumber?: number ) => DecodedReplayFrame
    exportContinuousEvents          : () => ReplayEvent[]
    flushPendingScrollEvents        : ( maxTs?: number, drop?: boolean ) => void
    settleCompactor                 : ( upToTs: number, final?: boolean ) => void
    drainCompactorTail              : ( nowTs: number ) => void
    settleLookaheadUpTo             : ( targetTs: number, drainAll?: boolean ) => void
    drainBoundedDirtyAndForceSettle : ( nowTs: number, flushScroll: boolean, finalSettle?: boolean ) => void
    takeSnapshot                    : () => ReplaySnapshotEvent
};

export class ChunkDispatcher
{
    #options           : ReplayRecorderOptions;
    #hooks             : ChunkDispatcherHooks;
    #mode              : ReplayCaptureMode;
    #chunkIntervalMs   : number;
    #lookaheadWindowMs : number;
    #transport         : ReplayTransport;
    #transportDisposed = false;

    #sessionId!       : string;
    #startedAt        = 0;
    #nextFrame        = 1;
    #dict!            : SessionDictionaryState;
    #confirmedDict!   : SessionDictionaryState;
    #confirmedFrame   = 0;
    #unconfirmed      : UnconfirmedTuple[] = [];
    #rootStyleHistory : Array<[ ts: number, style: VisualStyleRecord ]> = [];
    #resendingFrames  = false;
    #needsPostTruncKf = false;
    #healingPostTrunc = false;
    #chunkTimer       : ReturnType<typeof setInterval> | null = null;

    constructor(
        options: ReplayRecorderOptions,
        mode: ReplayCaptureMode,
        lookaheadWindowMs: number,
        hooks: ChunkDispatcherHooks
    )
    {
        this.#options           = options;
        this.#mode              = mode;
        this.#lookaheadWindowMs = lookaheadWindowMs;
        this.#chunkIntervalMs   = options.chunkIntervalMs ?? 0;
        this.#hooks             = hooks;
        this.#transport         = this.#makeTransport();
        this.resetSessionVars();
    }

    get mode(): ReplayCaptureMode { return this.#mode }

    get sessionId(): string { return this.#sessionId }

    get startedAt(): number { return this.#startedAt }

    get hasSink(): boolean { return this.#transport.hasSink }

    get isInSyncInternalOp(): boolean { return this.#transport.isInSyncInternalOp }

    get needsPostTruncKf(): boolean { return this.#needsPostTruncKf }

    set needsPostTruncKf( v: boolean ) { this.#needsPostTruncKf = v }

    get healingPostTrunc(): boolean { return this.#healingPostTrunc }

    set healingPostTrunc( v: boolean ) { this.#healingPostTrunc = v }

    #makeTransport(): ReplayTransport
    {
        return new ReplayTransport({
            ...this.#options,
            ...this.#options.flawThresholds,
            now : () => Date.now()
        });
    }

    now = (): number => max( 0, Date.now() - this.#startedAt );

    isStyleEmitted( styleId: number ): boolean
    {
        return this.#dict.emittedStyleIds.has( styleId );
    }

    ensureLiveTransport(): void
    {
        // stop() disposes the transport for good (sink detached); a restart on the same instance needs a live one
        if( this.#transportDisposed )
        {
            this.#transport         = this.#makeTransport();
            this.#transportDisposed = false;
        }
    }

    disposeTransport(): void
    {
        this.#transport.dispose();
        this.#transportDisposed = true;
    }

    resetTransportSession(): void
    {
        this.#transport.resetSession();
    }

    resetSessionVars(): void
    {
        this.#sessionId        = allocSessionId();
        this.#startedAt        = Date.now();
        this.#nextFrame        = 1;
        this.#dict             = createSessionDictionaryState();
        this.#confirmedDict    = createSessionDictionaryState();
        this.#confirmedFrame   = 0;
        this.#unconfirmed      = [];
        this.#rootStyleHistory = [];
        this.#needsPostTruncKf = false;
        this.#healingPostTrunc = false;
    }

    #setConfirmed( d: SessionDictionaryState, fn: number ): void
    {
        this.#confirmedDict  = cloneSessionDictionaryState( d );
        this.#confirmedFrame = fn;
    }

    #shiftConfirmed(): void
    {
        while( this.#unconfirmed[ 0 ]?.[ 4 ])
        {
            const c = this.#unconfirmed.shift()!;
            this.#setConfirmed( c[ 2 ], c[ 0 ]);
        }
    }

    #mergeUnconfirmed( clonePending: boolean ): ReplayEvent[]
    {
        const out: ReplayEvent[] = [];

        for( const u of this.#unconfirmed )
        {
            for( const ev of u[ 1 ]){ insertReplayEventSorted( out, ev ) }
        }

        for( const ev of this.#hooks.getPendingChunk())
        {
            insertReplayEventSorted( out, clonePending ? cloneReplayEvent( ev, 0 ) : ev );
        }

        return out;
    }

    // A style is droppable only once a later change already covers the oldest timestamp a future frame can ask for
    #oldestRootStyleQuery(): number
    {
        let oldest   = this.#hooks.oldestStoredTimestamp();
        const unconf = this.#unconfirmed[ 0 ]?.[ 1 ][ 0 ]?.timestamp;

        if( unconf !== undefined && unconf < oldest ){ oldest = unconf }

        return isFin( oldest ) ? oldest : 0;
    }

    #trimRootStyleHistory(): void
    {
        const keepFrom = this.#oldestRootStyleQuery();

        while( this.#rootStyleHistory.length > 1 && this.#rootStyleHistory[ 1 ]![ 0 ] <= keepFrom ){ this.#rootStyleHistory.shift() }
    }

    // Frame headers describe the frame start, not the flush moment: keep when each root style took effect
    noteRootStyle( ts: number, rootStyle: VisualStyleRecord | undefined ): void
    {
        if( !rootStyle ){ return }

        this.#rootStyleHistory.push([ ts, rootStyle ]);
        this.#trimRootStyleHistory();
    }

    rootStyleAt( ts: number, fallbackRootStyle: VisualStyleRecord | undefined ): VisualStyleRecord | undefined
    {
        this.#trimRootStyleHistory();
        let hit = this.#rootStyleHistory[ 0 ]?.[ 1 ] ?? fallbackRootStyle;

        for( const [ t, style ] of this.#rootStyleHistory )
        {
            if( t > ts ){ break }

            hit = style;
        }

        return hit;
    }

    ringBaseOpts(): RingBaseOpts
    {
        const rootStyle = this.#hooks.getRootStyle();

        return {
            styles      : this.#hooks.getCachedStyles(),
            sessionId   : this.#sessionId,
            createdAt   : this.#startedAt || Date.now(),
            rootStyle   : rootStyle,
            rootStyleAt : ( ts ) => this.rootStyleAt( ts, this.#hooks.getRootStyle())
        };
    }

    armChunkTimer( active = this.#hooks.isRecording()): void
    {
        clearInterval( this.#chunkTimer ?? undefined );
        this.#chunkTimer = null;

        if( active && this.#mode === MODE_CONT && this.#chunkIntervalMs > 0 && this.#transport.hasSink )
        {
            this.#chunkTimer = setInterval(() =>
            {
                if( !this.#hooks.isRecording() || !this.#transport.hasSink || this.#mode !== MODE_CONT ){ return }

                const wm = max( this.#hooks.getWatermarkTs(), this.now() - this.#lookaheadWindowMs );

                if( wm >= 0 )
                {
                    this.#hooks.runSuppressed(() =>
                    {
                        this.#hooks.flushPendingScrollEvents( wm );
                        this.#hooks.settleCompactor( wm, false );
                        this.#hooks.settleLookaheadUpTo( wm );
                    });
                }

                // A dispatched chunk cannot be amended: hold it while a rage-click burst in it is still raising clickCount
                if( this.#hooks.isRageBurstHeld()){ return }

                void this.takeAndDispatchPendingChunk();
            }, this.#chunkIntervalMs );
        }
    }

    tryHealPostTruncation(): boolean
    {
        if( !this.#needsPostTruncKf || this.#healingPostTrunc || this.#mode !== MODE_CONT ){ return false }

        this.#healingPostTrunc = true;

        try
        {
            this.#hooks.takeSnapshot();
        }
        finally
        {
            this.#healingPostTrunc = false;
        }

        return true;
    }

    buildContinuousFrame(
        evs: ReplayEvent[],
        styles: Record<number, VisualStyleRecord>,
        offset: number,
        frameNumber?: number
    ): DecodedReplayFrame
    {
        const frameRoot = this.rootStyleAt( offset, this.#hooks.getRootStyle());

        return {
            version         : REPLAY_PROTOCOL_VERSION,
            createdAt       : this.#startedAt || Date.now(),
            duration        : computeRecordingDuration( evs ),
            styles          : styles,
            events          : evs,
            stats           : this.#hooks.getStats(),
            mode            : MODE_CONT,
            sessionId       : this.#sessionId,
            sessionOffsetMs : offset,
            ...( frameNumber !== undefined ? { frameNumber : frameNumber } : {}),
            ...( hasStyleKeys( frameRoot ) ? { rootStyle : { ...frameRoot } } : {})
        };
    }

    buildDecodedContinuousChunk( batch: ReplayEvent[], frameNumber: number ): DecodedReplayFrame
    {
        const firstSnap = batch.find(( ev ): ev is ReplaySnapshotEvent => ev.type === T_SNAP );
        let offset      = firstSnap?.timestamp ?? batch[ 0 ]?.timestamp ?? 0;

        for( const ev of batch )
        {
            if(( !firstSnap || ev.type !== T_ANIM ) && ev.timestamp < offset ){ offset = ev.timestamp }
        }

        const hoist               = firstSnap && firstSnap.timestamp <= offset ? firstSnap : null;
        const norm: ReplayEvent[] = hoist ? [ cloneReplayEvent( hoist, offset ) ] : [];

        for( const ev of batch )
        {
            if( ev === hoist ){ continue }

            if( ev.timestamp >= offset )
            {
                norm.push( cloneReplayEvent( ev, offset ));
            }
            else if( ev.type === T_ANIM && ev.timestamp + max( 0, ev.duration ) > offset )
            {
                norm.push( cloneReplayEvent( sliceAnimationAtCutoff( ev, offset ), offset ));
            }
        }

        return this.buildContinuousFrame( norm, pickReferencedStyles( this.#hooks.getCachedStyles(), norm ), offset, frameNumber );
    }

    buildDecodedRingBufferClip( frameNumber?: number ): DecodedReplayFrame
    {
        return this.#hooks.exportDecodedRingClip( this.ringBaseOpts(), frameNumber );
    }

    buildNextRingBufferWireClip = ( alreadyDrained = false ): ReplayRecording | null =>
    {
        if( !alreadyDrained ){ this.#hooks.drainBoundedDirtyAndForceSettle( this.now(), true ) }

        return this.#hooks.getRingBufferEventCount() === 0
            ? null
            : encodeReplayFrame( this.buildDecodedRingBufferClip( this.#nextFrame++ ));
    };

    scheduleHighPrioRingClip(): void
    {
        if( this.#hooks.isRecording() && this.#mode === MODE_RING && this.#transport.hasSink )
        {
            this.#transport.scheduleHighPriorityClip( this.buildNextRingBufferWireClip );
        }
    }

    // A refused attempt was never stored, so it adds no evidence that this frame number reached the server
    async #sendUnconfirmed( frame: ReplayRecording, ent: UnconfirmedTuple, sid: string ): Promise<boolean>
    {
        const mayHaveArrived = ent[ 3 ];
        let refused          = false;
        const ok             = await this.#transport.sendChunk( frame, {
            onDispatchInitiated : () =>
            {
                if( this.#sessionId === sid ){ ent[ 3 ] = true }
            },
            onRefused : () =>
            {
                refused = true;
            }
        });

        if( refused && this.#sessionId === sid && !ent[ 4 ]){ ent[ 3 ] = mayHaveArrived }

        return ok;
    }

    // Oldest first, one request at a time, stopping at the first failure so an outage costs one retry per tick
    async resendDueFrames(): Promise<void>
    {
        if( this.#resendingFrames ){ return }

        this.#resendingFrames = true;
        const sid             = this.#sessionId;
        const nextDue         = (): UnconfirmedTuple | undefined => this.#unconfirmed.find(( u ) => u[ 5 ] && !u[ 4 ]);

        try
        {
            for( let u = nextDue(); u && this.#sessionId === sid; u = nextDue())
            {
                u[ 5 ]     = false;
                const i    = this.#unconfirmed.indexOf( u );
                // Re-encoded from the predecessor's dictionary so the resent frame matches what the receiver may already hold
                const base = cloneSessionDictionaryState( i > 0 ? this.#unconfirmed[ i - 1 ]![ 2 ] : this.#confirmedDict );
                const ok   = await this.#sendUnconfirmed( encodeReplayFrame( this.buildDecodedContinuousChunk( u[ 1 ], u[ 0 ]), base ), u, sid );

                if( this.#sessionId !== sid || !this.#unconfirmed.includes( u ) || u[ 4 ]){ continue }

                if( !ok )
                {
                    u[ 5 ] = true;

                    return;
                }

                u[ 2 ] = base;
                u[ 4 ] = true;
                this.#shiftConfirmed();
            }
        }
        finally
        {
            this.#resendingFrames = false;
        }
    }

    async takeAndDispatchPendingChunk(): Promise<ReplayRecording | null>
    {
        if( this.#mode === MODE_CONT && this.#transport.hasSink ){ void this.resendDueFrames() }

        if( this.#mode !== MODE_CONT || this.#hooks.getPendingChunk().length === 0 ){ return null }

        let batch = this.#hooks.drainPendingChunk();

        if( this.#transport.hasSink && this.#unconfirmed.length >= 64 )
        {
            this.#transport.abortInFlightChunks();
            this.#sessionId        = allocSessionId();
            this.#dict             = createSessionDictionaryState();
            this.#confirmedDict    = createSessionDictionaryState();
            this.#confirmedFrame   = 0;
            this.#nextFrame        = 1;
            this.#unconfirmed      = [];
            this.#needsPostTruncKf = true;
            const snap             = batch[ 0 ]?.type === T_SNAP && !batch[ 0 ].preserveDormant ? null : this.#hooks.getSettledSnapshot();

            if( snap )
            {
                batch = [
                    { ...( cloneReplayEvent( snap, 0 ) as ReplaySnapshotEvent ), timestamp : batch[ 0 ]?.timestamp ?? this.#hooks.getSettledTs() },
                    ...batch
                ];
            }
        }

        if( this.#unconfirmed.length === 0 && this.#confirmedDict.nextStringId > this.#dict.nextStringId )
        {
            this.#dict = cloneSessionDictionaryState( this.#confirmedDict );
        }

        const fn    = this.#nextFrame++;
        const sid   = this.#sessionId;
        const chunk = encodeReplayFrame( this.buildDecodedContinuousChunk( batch, fn ), this.#dict );

        if( !this.#transport.hasSink )
        {
            this.#setConfirmed( this.#dict, fn );

            return chunk;
        }

        const entry: UnconfirmedTuple = [
            fn,
            batch.map(( ev ) => cloneReplayEvent( ev, 0 )),
            cloneSessionDictionaryState( this.#dict ),
            false,
            false,
            false
        ];
        this.#unconfirmed.push( entry );

        let ok = await this.#sendUnconfirmed( chunk, entry, sid );

        if( !ok && this.#sessionId === sid && this.#unconfirmed.includes( entry ) && this.#unconfirmed.some(( u ) => u[ 4 ]))
        {
            ok = await this.#sendUnconfirmed( chunk, entry, sid );
        }

        if( this.#sessionId === sid && this.#unconfirmed.includes( entry ))
        {
            if( ok || entry[ 4 ])
            {
                entry[ 4 ] = true;
                this.#shiftConfirmed();
            }
            // A frame number whose request may have reached the server is never reused for different content
            else if( !this.#unconfirmed.some(( u ) => u[ 3 ] || u[ 4 ]))
            {
                if( this.#unconfirmed.length > 1 ){ this.#transport.abortInFlightChunks() }

                this.#hooks.setPendingChunk( this.#mergeUnconfirmed( false ));
                this.#unconfirmed = [];
                this.#dict        = cloneSessionDictionaryState( this.#confirmedDict );
                this.#nextFrame   = this.#confirmedFrame + 1;

                if( this.#hooks.isRecording() && this.#chunkIntervalMs > 0 && this.#chunkTimer === null ){ this.armChunkTimer() }
            }
            else
            {
                entry[ 5 ] = true;
            }
        }

        return chunk;
    }

    handleUnloadFlush = (): void =>
    {
        if( !this.#hooks.isRecording() || !this.#transport.hasSink ){ return }

        this.#hooks.runSuppressed(() =>
        {
            this.#hooks.flushPendingScrollEvents();
            const nowTs = this.now();
            this.#hooks.drainCompactorTail( nowTs );
            this.#hooks.settleLookaheadUpTo( nowTs, true );

            if( this.#mode === MODE_RING )
            {
                if( this.#transport.hasPendingHighPrioFlaw && this.#hooks.getRingBufferEventCount() > 0 )
                {
                    const fn = this.#nextFrame;

                    if( this.#transport.flushOnUnload(() => this.buildDecodedRingBufferClip( fn )) !== null )
                    {
                        this.#nextFrame = fn + 1;
                    }
                }

                return;
            }

            this.#transport.abortInFlightChunks();

            const tryFlushBatch = ( batch: ReplayEvent[], fn: number, baseDict: SessionDictionaryState ): SessionDictionaryState | null =>
            {
                const d       = cloneSessionDictionaryState( baseDict );
                const prevSid = d.nextStringId;
                const sent    = this.#transport.flushOnUnload(() => this.buildDecodedContinuousChunk( batch, fn ), d );

                if( !sent ){ return null }

                if( sent.tu === 1 ){ this.#needsPostTruncKf = true }

                if( d.nextStringId === prevSid && ( sent.s?.length || sent.sy?.length || sent.rs ))
                {
                    const chainDict = cloneSessionDictionaryState( baseDict );

                    if( sent.s )
                    {
                        const sb = sent.sb ?? 0;

                        for( let i = 0; i < sent.s.length; i++ )
                        {
                            const str = sent.s[ i ]!;

                            if( !chainDict.stringToId.has( str )){ chainDict.stringToId.set( str, sb + i ) }
                        }

                        if( sb + sent.s.length > chainDict.nextStringId ){ chainDict.nextStringId = sb + sent.s.length }
                    }

                    if( sent.sy )
                    {
                        for( const tuple of sent.sy )
                        {
                            const id = Array.isArray( tuple ) ? tuple[ 0 ] : undefined;

                            if( typeof id === 'number' && id > 0 ){ chainDict.emittedStyleIds.add( id ) }
                        }
                    }

                    return chainDict;
                }

                return d;
            };

            // A frame number whose request may have reached the server is never reused for different content
            if( !this.#unconfirmed.some(( u ) => u[ 3 ] || u[ 4 ]))
            {
                const combined    = this.#mergeUnconfirmed( true );
                const fn          = this.#confirmedFrame + 1;
                this.#unconfirmed = [];

                if( combined.length > 0 )
                {
                    const unloadDict = tryFlushBatch( combined, fn, this.#confirmedDict );

                    if( unloadDict )
                    {
                        this.#hooks.setPendingChunk([]);
                        this.#confirmedDict  = unloadDict;
                        this.#confirmedFrame = fn;
                        this.#dict           = cloneSessionDictionaryState( unloadDict );
                        this.#nextFrame      = fn + 1;

                        return;
                    }

                    this.#hooks.setPendingChunk( combined );
                }

                this.#dict      = cloneSessionDictionaryState( this.#confirmedDict );
                this.#nextFrame = fn;

                return;
            }

            let prevDict = this.#confirmedDict;

            for( const u of this.#unconfirmed )
            {
                if( !u[ 4 ])
                {
                    const holeDict = tryFlushBatch( u[ 1 ], u[ 0 ], prevDict );

                    if( holeDict )
                    {
                        u[ 2 ] = holeDict;
                        u[ 3 ] = u[ 4 ] = true;
                    }
                    else
                    {
                        const rebased = cloneSessionDictionaryState( prevDict );
                        encodeReplayFrame( this.buildDecodedContinuousChunk( u[ 1 ], u[ 0 ]), rebased );
                        u[ 2 ] = rebased;
                        u[ 5 ] = true;
                    }
                }

                prevDict = u[ 2 ];
            }

            this.#shiftConfirmed();

            const lastUnc  = this.#unconfirmed.at( -1 );
            const tailBase = lastUnc ? lastUnc[ 2 ] : this.#confirmedDict;
            const tailFn   = ( lastUnc ? lastUnc[ 0 ] : this.#confirmedFrame ) + 1;
            const pend     = this.#hooks.getPendingChunk();

            if( pend.length > 0 )
            {
                const tailBatch  = pend.map(( ev ) => cloneReplayEvent( ev, 0 ));
                const unloadDict = tryFlushBatch( tailBatch, tailFn, tailBase );

                if( unloadDict )
                {
                    this.#hooks.setPendingChunk([]);
                    this.#dict      = cloneSessionDictionaryState( unloadDict );
                    this.#nextFrame = tailFn + 1;

                    if( this.#unconfirmed.length === 0 ){ this.#setConfirmed( unloadDict, tailFn ) }
                    else { this.#unconfirmed.push([ tailFn, tailBatch, unloadDict, true, true, false ]) }

                    return;
                }
            }

            this.#dict      = cloneSessionDictionaryState( tailBase );
            this.#nextFrame = tailFn;
        });
    };

    exportRecording(): ReplayRecording
    {
        this.#hooks.drainBoundedDirtyAndForceSettle( this.now(), false );

        if( this.#mode === MODE_RING ){ return encodeReplayFrame( this.buildDecodedRingBufferClip()) }

        const evs    = this.#hooks.getLookaheadEvents();
        const offset = evs[ 0 ]?.timestamp ?? 0;

        return encodeReplayFrame(
            this.buildContinuousFrame( this.#hooks.exportContinuousEvents(), this.#hooks.getCachedStyles(), offset )
        );
    }

    async flushChunk(): Promise<ReplayRecording | null>
    {
        this.#hooks.drainBoundedDirtyAndForceSettle( this.now(), true );

        return this.takeAndDispatchPendingChunk();
    }

    async flushClip(): Promise<ReplayRecording | null>
    {
        if( this.#mode === MODE_CONT ){ return this.flushChunk() }

        this.#hooks.drainBoundedDirtyAndForceSettle( this.now(), true );

        if( this.#hooks.getRingBufferEventCount() === 0 ){ return null }

        if( !this.#transport.hasSink ){ return this.buildNextRingBufferWireClip( true ) }

        let built: ReplayRecording | null = null;
        await this.#transport.flushNow(() => ( built = this.buildNextRingBufferWireClip( true )), { bypassCooldown : true });

        return built;
    }
}
