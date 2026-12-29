import
{
    createReplayDecodeContext,
    decompressReplayFrame,
    ingestContiguousReplayFrame,
    parseReplayRecordingInput,
    resetReplayDecodeContext
}
    from '../codec';
import
{
    DEFAULT_FLAW_REEL_POST_ROLL_MS,
    DEFAULT_FLAW_REEL_PRE_ROLL_MS,
    DEFAULT_INPUT_PIN_COALESCE_MS,
    REPLAY_FLAW_PRIORITY
}
    from '../constants';
import { StateFolder, insertReplayEventSorted } from '../state-folder';
import type
{
    DecodedReplayFrame,
    FlawReelWindow,
    ReplayDecodeContext,
    ReplayErrorEvent,
    ReplayEvent,
    ReplayFlawEvent,
    ReplayFrameInput,
    ReplayPlayerOptions,
    ReplayRecording,
    VisualBox
}
    from '../types';
import
{
    T_ANIM,
    T_CLICK,
    T_ERR,
    T_FLAW,
    T_INPUT,
    T_PATCH,
    T_RESIZE,
    T_SNAP,
    callCb,
    clamp,
    clampPlaybackSpeed,
    fmtPinSec,
    isBinaryReplayInput,
    max,
    min,
    nowMs,
    parseSyncFrames,
    prepareFrameInputs,
    resolveTimelinePinLabel,
    round,
    shiftReplayEvent,
    sortReplayFrameBatch
}
    from './sanitize';
import type { StageReconciler } from './stage-reconciler';
import type { StageStylesheetManager } from './stylesheet-manager';

export type TimelineUIHooks
=
{
    syncControls      : () => void
    syncScale         : () => void
    syncPauseAttr     : ( playing: boolean ) => void
    rebuildPins       : ( pins: Array<[ string, number, number, string ]>, durationMs: number ) => void
    isFullscreen      : () => boolean
    restoreFullscreen : () => void
    destroyUI         : () => void
};

export class TimelineController
{
    #stateFolder   = new StateFolder([]);
    #mergedEvents  : ReplayEvent[] = [];
    #flawPins      : Array<ReplayErrorEvent | ReplayFlawEvent> = [];
    #flawWindows   : FlawReelWindow[] = [];
    #rafId         : number | null = null;
    #playbackGen   = 0;
    #ingestEpoch   = 0;
    #decodeContext : ReplayDecodeContext = createReplayDecodeContext();

    #hasStandalonePreview = false;
    #flawReelTouched      = false;
    #pendingAsyncOps      = 0;
    #constructorError     : unknown = null;
    #ingestChain          : Promise<void> = Promise.resolve();
    #readyPromise         : Promise<void> = Promise.resolve();
    #baseSessionOffsetMs  : number | null = null;
    #destroyed            = false;
    #playing              = false;
    #includeStartEdge     = false;
    #currentTimeMs        = 0;
    #durationMs           = 0;
    #lastFrameWall        = 0;
    #speed                : number;
    #loop                 : boolean;
    #requestedFlawReel    : boolean;
    #flawReel             : boolean;

    #onTick        : ReplayPlayerOptions[ 'onTick' ];
    #onError       : ReplayPlayerOptions[ 'onError' ];
    #onFlaw        : ReplayPlayerOptions[ 'onFlaw' ];
    #onStateChange : ReplayPlayerOptions[ 'onStateChange' ];
    #stylesheets   : StageStylesheetManager;
    #reconciler    : StageReconciler;
    #hooks         : TimelineUIHooks;

    constructor(
        options: ReplayPlayerOptions,
        stylesheets: StageStylesheetManager,
        reconciler: StageReconciler,
        hooks: TimelineUIHooks
    )
    {
        this.#speed             = options.speed ? clampPlaybackSpeed( options.speed ) : 1;
        this.#loop              = !!options.loop;
        this.#requestedFlawReel = !!options.flawReel;
        this.#flawReel          = this.#requestedFlawReel;
        this.#onTick            = options.onTick;
        this.#onError           = options.onError;
        this.#onFlaw            = options.onFlaw;
        this.#onStateChange     = options.onStateChange;
        this.#stylesheets       = stylesheets;
        this.#reconciler        = reconciler;
        this.#hooks             = hooks;
    }

    get ready(): Promise<void> { return this.#readyPromise }

    get isPlaying(): boolean { return this.#playing }

    get isDestroyed(): boolean { return this.#destroyed }

    get ingestEpoch(): number { return this.#ingestEpoch }

    get currentTime(): number { return this.#currentTimeMs }

    get duration(): number { return this.#durationMs }

    get speed(): number { return this.#speed }

    get flawReel(): boolean { return this.#flawReel }

    get flawPinCount(): number { return this.#flawPins.length }

    getFlawWindows(): FlawReelWindow[]
    {
        return this.#flawWindows.map(( w ) => ({ startMs : w.startMs, endMs : w.endMs, pins : [ ...w.pins ] }));
    }

    loadInitial( recording: ReplayFrameInput | ReadonlyArray<ReplayFrameInput>, autoPlay: boolean ): void
    {
        void this.#runResetLoad( recording, autoPlay, true );
    }

    loadRecording(
        rec: ReplayFrameInput | ReadonlyArray<ReplayFrameInput>,
        autoPlay: boolean
    ): void | Promise<void>
    {
        return this.#runResetLoad( rec, autoPlay, false );
    }

    appendChunk( chunk: ReplayFrameInput | ReadonlyArray<ReplayFrameInput> ): void | Promise<void>
    {
        const [ items, hasBinary ] = prepareFrameInputs( chunk );

        if( this.#destroyed ){ return hasBinary ? Promise.resolve() : undefined }

        if( !hasBinary )
        {
            if( items.length === 0 ){ return }

            const parsedFrames = parseSyncFrames( items );

            if( this.#pendingAsyncOps === 0 ){ this.#applyAppendedFrames( parsedFrames ) }
            else
            {
                void this.#enqueueBinaryOperation( parsedFrames, this.#ingestEpoch, false, false, false, true ).catch(( err ) =>
                {
                    if( err !== this.#constructorError ){ throw err }
                });
            }

            return;
        }

        return this.#enqueueBinaryOperation( items, this.#ingestEpoch, false, false, false );
    }

    reconcileCurrent(): void
    {
        if( this.#destroyed ){ return }

        this.#reconcileAtTime( this.#currentTimeMs );
    }

    play(): void
    {
        if( this.#destroyed || this.#playing ){ return }

        let jumpedToFlawEdge = false;

        if( this.#flawReel && this.#flawWindows.length > 0 )
        {
            if( !this.#findContainingFlawWindow( this.#currentTimeMs ))
            {
                this.seek( this.#resolveInitialFlawReelTime( this.#currentTimeMs ));
                jumpedToFlawEdge = true;
            }
            else if( this.#speed > 0 ? this.#currentTimeMs >= this.#edgeFlawMs( false ) : this.#currentTimeMs <= this.#edgeFlawMs( true ))
            {
                this.seek( this.#edgeFlawMs( this.#speed > 0 ));
                jumpedToFlawEdge = true;
            }
        }
        else if( this.#speed > 0 ? this.#currentTimeMs >= this.#durationMs : this.#currentTimeMs <= 0 )
        {
            this.seek( this.#speed > 0 ? 0 : this.#durationMs );
        }

        if( this.#destroyed ){ return }

        ++this.#playbackGen;
        this.#playing          = true;
        this.#includeStartEdge = jumpedToFlawEdge
            || ( this.#speed >= 0 ? this.#currentTimeMs === 0 : ( this.#durationMs > 0 && this.#currentTimeMs === this.#durationMs ));
        this.#lastFrameWall    = nowMs();
        this.#hooks.syncPauseAttr( true );

        if( this.#reconciler.hasState ){ this.#reconcileAtTime( this.#currentTimeMs ) }

        this.#hooks.syncControls();
        callCb( this.#onStateChange, true );
        this.#scheduleFrame();
    }

    pause(): void
    {
        if( this.#destroyed || !this.#playing ){ return }

        ++this.#playbackGen;
        this.#playing = false;
        this.#stopRaf();
        this.#reconciler.cancelAllWaapiHandles();
        this.#hooks.syncPauseAttr( false );

        if( this.#reconciler.hasState ){ this.#reconcileAtTime( this.#currentTimeMs ) }

        this.#hooks.syncControls();
        callCb( this.#onStateChange, false );
    }

    seek( targetTimeMs: number ): void
    {
        if( this.#destroyed ){ return }

        ++this.#playbackGen;
        this.#currentTimeMs = clamp( targetTimeMs, 0, this.#durationMs );
        this.#reconciler.cancelAllWaapiHandles();
        this.#reconciler.clearClickRipples();

        if( this.#playing )
        {
            this.#lastFrameWall = nowMs();
            this.#scheduleFrame();
        }

        this.#refreshView();
        this.#emitTick();
    }

    seekFromUserControl( ts: number ): void
    {
        if( this.#flawReel && !this.#findContainingFlawWindow( ts ))
        {
            this.#flawReel        = false;
            this.#flawReelTouched = true;
        }

        this.seek( ts );
    }

    onScrubberChange( ts: number ): void
    {
        if( ts !== round( this.#currentTimeMs ) || ( this.#flawReel && !this.#findContainingFlawWindow( ts )))
        {
            this.seekFromUserControl( ts );
        }
    }

    setSpeed( rate: number ): void
    {
        if( this.#destroyed ){ return }

        if( rate === 0 )
        {
            this.pause();

            return;
        }

        ++this.#playbackGen;
        this.#speed = clampPlaybackSpeed( rate );
        this.#reconciler.cancelAllWaapiHandles();

        if( this.#playing && this.#reconciler.hasState )
        {
            this.#lastFrameWall = nowMs();
            this.#reconcileAtTime( this.#currentTimeMs );
        }

        this.#hooks.syncControls();
    }

    setFlawReel( enabled: boolean ): void
    {
        if( this.#destroyed ){ return }

        ++this.#playbackGen;
        this.#flawReelTouched = true;
        this.#flawReel        = !!enabled;

        if( this.#flawReel && this.#flawWindows.length > 0 && !this.#findContainingFlawWindow( this.#currentTimeMs ))
        {
            this.seek( this.#resolveInitialFlawReelTime( this.#currentTimeMs ));
        }

        this.#hooks.syncControls();
    }

    stepFlaw( forward: boolean ): ReplayErrorEvent | ReplayFlawEvent | null
    {
        if( this.#destroyed || !this.#flawPins.length ){ return null }

        const pred   = ( pin: ReplayErrorEvent | ReplayFlawEvent ): boolean =>
            forward ? pin.timestamp > this.#currentTimeMs + 0.5 : pin.timestamp < this.#currentTimeMs - 0.5;
        const target = ( forward ? this.#flawPins.find( pred ) : this.#flawPins.findLast( pred ))
            ?? this.#flawPins[ forward ? 0 : this.#flawPins.length - 1 ]!;
        this.seek( target.timestamp );

        return target;
    }

    destroy(): void
    {
        if( this.#destroyed ){ return }

        const wasPlaying      = this.#playing;
        this.#destroyed       = true;
        this.#playing         = false;
        this.#pendingAsyncOps = 0;
        ++this.#ingestEpoch;
        ++this.#playbackGen;

        this.#stopRaf();
        this.#stylesheets.destroy();
        this.#reconciler.clearStageBoxes();

        if( wasPlaying ){ callCb( this.#onStateChange, false ) }

        this.#hooks.destroyUI();
    }

    #stopRaf(): void
    {
        if( this.#rafId !== null )
        {
            cancelAnimationFrame( this.#rafId );
            this.#rafId = null;
        }
    }

    #emitTick(): void
    {
        callCb( this.#onTick, this.#currentTimeMs, this.#durationMs );
    }

    #edgeFlawMs( first: boolean ): number
    {
        return first ? this.#flawWindows[ 0 ]!.startMs : this.#flawWindows[ this.#flawWindows.length - 1 ]!.endMs;
    }

    #findContainingFlawWindow( timeMs: number ): FlawReelWindow | undefined
    {
        return this.#flawWindows.find(( win ) => timeMs >= win.startMs && timeMs <= win.endMs );
    }

    #resolveInitialFlawReelTime( fromMs: number ): number
    {
        if( !this.#flawWindows.length ){ return fromMs }

        const fwd  = this.#speed >= 0;
        const pred = ( w: FlawReelWindow ): boolean => fwd ? w.startMs >= fromMs : w.endMs <= fromMs;
        const hit  = fwd ? this.#flawWindows.find( pred ) : this.#flawWindows.findLast( pred );

        return hit ? ( fwd ? hit.startMs : hit.endMs ) : this.#edgeFlawMs( fwd );
    }

    #reconcileAtTime( targetTimeMs: number ): void
    {
        if( this.#destroyed ){ return }

        const state = this.#stateFolder.seek( targetTimeMs );
        this.#reconciler.reconcileAtTime( targetTimeMs, state, this.#playing, this.#speed );
    }

    #refreshView(): void
    {
        this.#reconcileAtTime( this.#currentTimeMs );
        this.#hooks.syncScale();
        this.#hooks.syncControls();
    }

    #commitPlaybackTime( timeMs: number, fireFromMs?: number, forward = true ): void
    {
        const startGen      = this.#playbackGen;
        this.#currentTimeMs = timeMs;
        this.#reconcileAtTime( timeMs );

        if( fireFromMs !== undefined ){ this.#fireCrossedEvents( fireFromMs, timeMs, forward ) }

        if( this.#destroyed || this.#playbackGen !== startGen ){ return }

        this.#hooks.syncControls();
        this.#emitTick();
    }

    #fireCrossedEvents( fromMs: number, toMs: number, forward: boolean ): void
    {
        const dir = forward ? 1 : -1;

        if(( toMs - fromMs ) * dir <= 0 ){ return }

        const startGen = this.#playbackGen;
        const len      = this.#mergedEvents.length;
        let lo         = 0;
        let hi         = len;

        while( lo < hi )
        {
            const mid = ( lo + hi ) >>> 1;
            const ts  = this.#mergedEvents[ mid ]!.timestamp;

            if( forward ? ts <= fromMs : ts < fromMs ){ lo = mid + 1 }
            else { hi = mid }
        }

        for(
            let idx = forward ? lo : lo - 1;
            ( forward ? idx < len : idx >= 0 ) && !this.#destroyed && this.#playbackGen === startGen;
            idx += dir
        )
        {
            const ev = this.#mergedEvents[ idx ]!;

            if(( ev.timestamp - toMs ) * dir > 0 ){ break }

            if( ev.type === T_ERR ){ callCb( this.#onError, ev ) }
            else if( ev.type === T_FLAW ){ callCb( this.#onFlaw, ev ) }
            else if( forward && ev.type === T_CLICK ){ this.#reconciler.spawnClickRipple( ev.x, ev.y ) }
        }
    }

    #scheduleFrame(): void
    {
        if( this.#destroyed || !this.#playing || this.#rafId !== null ){ return }

        this.#rafId = requestAnimationFrame(( now ) =>
        {
            this.#rafId = null;

            if( this.#destroyed || !this.#playing ){ return }

            const frameGen         = this.#playbackGen;
            const stale            = ( g = frameGen ): boolean => this.#destroyed || !this.#playing || this.#playbackGen !== g;
            const prevTime         = this.#currentTimeMs;
            const delta            = ( now - this.#lastFrameWall ) * this.#speed;
            this.#lastFrameWall    = now;
            const fwd              = this.#speed >= 0;
            const fireFrom         = this.#includeStartEdge
                ? ( fwd ? prevTime - 1 : prevTime + 1 )
                : prevTime;
            this.#includeStartEdge = false;

            const wrapOrPause = ( canLoop: boolean, targetMs: number, exact = false ): boolean =>
            {
                if( !canLoop ){ this.pause(); return true }

                const preWrapGen = this.#playbackGen;
                this.seek( targetMs );

                if( stale( preWrapGen + 1 )){ this.#scheduleFrame(); return true }

                this.#includeStartEdge = !exact || this.#currentTimeMs === targetMs;
                this.#lastFrameWall    = nowMs();

                return false;
            };

            if( this.#flawReel && this.#flawWindows.length > 0 )
            {
                const rawNext = fwd ? max( prevTime, prevTime + delta ) : min( prevTime, prevTime + delta );
                const currWin = this.#findContainingFlawWindow( prevTime );

                if( !currWin )
                {
                    this.#commitPlaybackTime( this.#resolveInitialFlawReelTime( prevTime ));

                    if( stale()){ return this.#scheduleFrame() }

                    this.#includeStartEdge = true;
                }
                else
                {
                    const boundMs = fwd ? currWin.endMs : currWin.startMs;

                    if( fwd ? rawNext <= boundMs : rawNext >= boundMs )
                    {
                        this.#commitPlaybackTime( rawNext, fireFrom, fwd );

                        if( stale()){ return this.#scheduleFrame() }
                    }
                    else
                    {
                        this.#fireCrossedEvents( fireFrom, boundMs, fwd );

                        if( stale()){ return this.#scheduleFrame() }

                        const adjPred = ( cand: FlawReelWindow ): boolean => fwd ? cand.startMs > boundMs : cand.endMs < boundMs;
                        const adjWin  = fwd ? this.#flawWindows.find( adjPred ) : this.#flawWindows.findLast( adjPred );

                        if( adjWin )
                        {
                            this.#commitPlaybackTime( fwd ? adjWin.startMs : adjWin.endMs );

                            if( stale()){ return this.#scheduleFrame() }

                            this.#includeStartEdge = true;
                        }
                        else
                        {
                            this.#commitPlaybackTime( boundMs );

                            if( stale()){ return this.#scheduleFrame() }

                            if( wrapOrPause( this.#loop && this.#edgeFlawMs( false ) > this.#edgeFlawMs( true ), this.#edgeFlawMs( fwd ))){ return }
                        }
                    }
                }
            }
            else
            {
                const clampedNext = clamp( prevTime + delta, 0, this.#durationMs );
                this.#commitPlaybackTime( clampedNext, fireFrom, fwd );

                if( stale()){ return this.#scheduleFrame() }

                if(( fwd ? clampedNext >= this.#durationMs : clampedNext <= 0 ) && wrapOrPause( this.#loop && this.#durationMs > 0, fwd ? 0 : this.#durationMs, true ))
                {
                    return;
                }
            }

            this.#scheduleFrame();
        });
    }

    #resetStageAndTimeline( clearBroken: boolean ): void
    {
        this.#mergedEvents = [];
        this.#stylesheets.reset();
        this.#baseSessionOffsetMs  = null;
        this.#durationMs           = 0;
        this.#hasStandalonePreview = false;
        this.#reconciler.clearStageBoxes();

        if( clearBroken )
        {
            this.#reconciler.clearBrokenImages();
            this.#currentTimeMs = 0;
        }
    }

    #rebuildStateFolderAndPins(): void
    {
        this.#stateFolder = new StateFolder( this.#mergedEvents );
        const boxesById   = new Map<number, VisualBox>();

        for( const ev of this.#mergedEvents )
        {
            if( ev.type === T_SNAP || ev.type === T_PATCH )
            {
                for( const box of ( ev.type === T_SNAP ? ev.boxes : ev.upserts ))
                {
                    boxesById.set( box.id, box );
                }
            }
        }

        const nextFlawPins: Array<ReplayErrorEvent | ReplayFlawEvent> = [];
        const pins: Array<[ string, number, number, string ]>         = [];

        let burstTarget = -1;
        let burstLastTs = 0;
        let burstPin: [ string, number, number, string ] | null = null;
        let burstHasSel = false;

        for( const ev of this.#mergedEvents )
        {
            const tsText = fmtPinSec( ev.timestamp );

            if( ev.type === T_ERR )
            {
                nextFlawPins.push( ev );
                pins.push([ 'error', 5, ev.timestamp, `Error at ${tsText}: ${ev.message}` ]);
            }
            else if( ev.type === T_FLAW )
            {
                nextFlawPins.push( ev );
                const isHigh = ev.priority === REPLAY_FLAW_PRIORITY.HIGH;
                const label  = resolveTimelinePinLabel( ev.selector, ev.targetId, isHigh ? 'element' : 'control', boxesById );
                pins.push(
                    isHigh
                        ? [ 'flaw', 4, ev.timestamp, `High-priority flaw (${ev.clickCount} clicks on ${label}) at ${tsText}` ]
                        : [ 'flaw', 3, ev.timestamp, `Low-priority dead control (${label}) at ${tsText}` ]
                );
            }
            else if( ev.type === T_CLICK )
            {
                burstPin    = null;
                const label = resolveTimelinePinLabel( ev.selector, ev.targetId, 'element', boxesById );
                pins.push([ 'click', 2, ev.timestamp, `Click on ${label} at ${tsText}` ]);
            }
            else if( ev.type === T_INPUT )
            {
                const explicitSel = ev.selector?.trim() || undefined;

                if( burstPin !== null && burstTarget === ev.targetId && ( ev.timestamp - burstLastTs ) <= DEFAULT_INPUT_PIN_COALESCE_MS )
                {
                    burstLastTs = ev.timestamp;

                    if( !burstHasSel && explicitSel !== undefined )
                    {
                        burstHasSel   = true;
                        burstPin[ 3 ] = `Input on ${explicitSel} at ${fmtPinSec( burstPin[ 2 ])}`;
                    }
                }
                else
                {
                    const label = resolveTimelinePinLabel( ev.selector, ev.targetId, 'input', boxesById );
                    burstPin    = [ 'input', 1, ev.timestamp, `Input on ${label} at ${tsText}` ];
                    pins.push( burstPin );
                    burstTarget = ev.targetId;
                    burstLastTs = ev.timestamp;
                    burstHasSel = explicitSel !== undefined;
                }
            }
        }

        this.#flawPins = nextFlawPins;

        const windows: FlawReelWindow[] = [];

        for( const pin of nextFlawPins )
        {
            const startMs = max( 0, pin.timestamp - DEFAULT_FLAW_REEL_PRE_ROLL_MS );
            const endMs   = min( this.#durationMs, pin.timestamp + DEFAULT_FLAW_REEL_POST_ROLL_MS );
            const lastWin = windows[ windows.length - 1 ];

            if( lastWin && startMs <= lastWin.endMs )
            {
                lastWin.endMs = max( lastWin.endMs, endMs );
                lastWin.pins.push( pin );
            }
            else
            {
                windows.push({ startMs : startMs, endMs : endMs, pins : [ pin ] });
            }
        }

        this.#flawWindows = windows;

        if( windows.length === 0 ){ this.#flawReel = false }
        else if( this.#requestedFlawReel && !this.#flawReelTouched ){ this.#flawReel = true }

        this.#hooks.rebuildPins( pins, this.#durationMs );
    }

    #mergeDecodedFrame( chunk: DecodedReplayFrame ): void
    {
        const rawOffset = chunk.sessionOffsetMs ?? 0;

        if( this.#baseSessionOffsetMs === null )
        {
            this.#baseSessionOffsetMs = rawOffset;
        }
        else if( rawOffset < this.#baseSessionOffsetMs )
        {
            const rebaseShift = this.#baseSessionOffsetMs - rawOffset;
            this.#mergedEvents = this.#mergedEvents.map(( ev ) => shiftReplayEvent( ev, rebaseShift ));

            if( this.#durationMs > 0 || this.#mergedEvents.length > 0 ){ this.#durationMs += rebaseShift }

            if( this.#currentTimeMs > 0 ){ this.#currentTimeMs += rebaseShift }

            this.#stylesheets.rebaseTimeline( rebaseShift );
            this.#baseSessionOffsetMs = rawOffset;
            this.#reconciler.cancelAllWaapiHandles();
        }

        const offsetDelta   = rawOffset - this.#baseSessionOffsetMs;
        const styleIdOffset = this.#stylesheets.resolveStyleIdOffset(
            chunk.dictReset || ( chunk.mode === 'ring-buffer' && this.#mergedEvents.length > 0 )
        );

        this.#stylesheets.mergeStyles( chunk.styles, styleIdOffset );

        if( chunk.rootStyle ){ this.#stylesheets.setRootStyleAt( offsetDelta, chunk.rootStyle ) }
        else if( chunk.dictReset ){ this.#stylesheets.setRootStyleAt( offsetDelta, {} ) }

        let chunkEventsMaxEndMs = 0;

        for( const ev of chunk.events )
        {
            if( styleIdOffset > 0 && ( ev.type === T_SNAP || ev.type === T_PATCH ))
            {
                for( const box of ( ev.type === T_SNAP ? ev.boxes : ev.upserts ))
                {
                    if( box.styleId > 0 ){ box.styleId += styleIdOffset }

                    if( box.hoverStyleId !== undefined && box.hoverStyleId > 0 ){ box.hoverStyleId += styleIdOffset }
                }
            }

            const shifted = shiftReplayEvent( ev, offsetDelta );

            if( ev.type === T_RESIZE && ev.rootStyle ){ this.#stylesheets.setRootStyleAt( shifted.timestamp, ev.rootStyle ) }

            if( ev.type === T_SNAP && ev.fonts ){ this.#stylesheets.addFonts( ev.fonts ) }

            insertReplayEventSorted( this.#mergedEvents, shifted );
            const evEnd = shifted.type === T_ANIM ? shifted.timestamp + shifted.duration : shifted.timestamp;

            if( evEnd > chunkEventsMaxEndMs ){ chunkEventsMaxEndMs = evEnd }
        }

        this.#durationMs = max( this.#durationMs, max( 0, offsetDelta + ( chunk.duration || 0 )), chunkEventsMaxEndMs );
    }

    #ingestFrameEnvelope( frame: ReplayRecording ): boolean
    {
        const prevSessionId    = this.#decodeContext.sessionId;
        const isSessionChange  = frame.sid !== undefined && prevSessionId !== undefined && frame.sid !== prevSessionId;
        const drained          = ingestContiguousReplayFrame( frame, this.#decodeContext );
        const didSwitchSession = isSessionChange && this.#decodeContext.sessionId === frame.sid;

        if( didSwitchSession ){ this.#resetStageAndTimeline( true ) }

        if( drained.length === 0 ){ return didSwitchSession }

        if( this.#hasStandalonePreview && frame.fn !== undefined ){ this.#resetStageAndTimeline( false ) }

        if( frame.fn === undefined ){ this.#hasStandalonePreview = true }

        for( const decoded of drained ){ this.#mergeDecodedFrame( decoded ) }

        return true;
    }

    #applyResetFrames(
        frames: readonly ReplayRecording[],
        autoPlay: boolean,
        initLoad: boolean
    ): void
    {
        if( this.#destroyed ){ return }

        const wasFullscreen = !initLoad && this.#hooks.isFullscreen();
        ++this.#playbackGen;
        this.pause();
        resetReplayDecodeContext( this.#decodeContext );
        this.#resetStageAndTimeline( true );

        const sorted     = sortReplayFrameBatch( frames );
        const firstFrame = sorted[ 0 ];

        if( firstFrame && firstFrame.m !== 1 && firstFrame.fn !== undefined && firstFrame.fn > 1 && firstFrame.sb === undefined )
        {
            this.#decodeContext.nextExpectedFrameNumber = firstFrame.fn;
        }

        for( const frame of sorted ){ this.#ingestFrameEnvelope( frame ) }

        if( initLoad && this.#requestedFlawReel && !this.#flawReelTouched ){ this.#flawReel = true }

        this.#rebuildStateFolderAndPins();
        this.#stylesheets.rebuildScopedStyleSheet( this.#currentTimeMs );

        if( wasFullscreen ){ this.#hooks.restoreFullscreen() }

        this.seek( this.#flawReel && this.#flawWindows.length > 0 ? this.#resolveInitialFlawReelTime( 0 ) : 0 );

        if( autoPlay ){ this.play() }
    }

    #applyAppendedFrames( frames: readonly ReplayRecording[]): void
    {
        if( this.#destroyed || frames.length === 0 ){ return }

        let didMutate = false;

        for( const frame of sortReplayFrameBatch( frames ))
        {
            if( this.#ingestFrameEnvelope( frame )){ didMutate = true }
        }

        if( !didMutate ){ return }

        this.#currentTimeMs = clamp( this.#currentTimeMs, 0, this.#durationMs );
        this.#rebuildStateFolderAndPins();

        if( this.#stylesheets.isDirty ){ this.#stylesheets.rebuildScopedStyleSheet( this.#currentTimeMs ) }

        this.#refreshView();
    }

    #enqueueBinaryOperation(
        items: readonly ReplayFrameInput[],
        epoch: number,
        isReset: boolean,
        autoPlayAfterLoad: boolean,
        initLoad: boolean,
        alreadyParsed = false
    ): Promise<void>
    {
        this.#pendingAsyncOps += 1;
        const opPromise        = this.#ingestChain.then( async () =>
        {
            try
            {
                if( !isReset && this.#constructorError !== null ){ throw this.#constructorError }

                const frames: ReplayRecording[] = [];

                for( const item of items )
                {
                    if( this.#destroyed || epoch !== this.#ingestEpoch ){ return }

                    frames.push(
                        alreadyParsed
                            ? ( item as ReplayRecording )
                            : (
                                isBinaryReplayInput( item )
                                    ? await decompressReplayFrame( item )
                                    : parseReplayRecordingInput( item )
                            )
                    );
                }

                if( this.#destroyed || epoch !== this.#ingestEpoch ){ return }

                if( isReset ){ this.#applyResetFrames( frames, autoPlayAfterLoad, initLoad ) }
                else { this.#applyAppendedFrames( frames ) }
            }
            catch( err )
            {
                if( err !== this.#constructorError && ( this.#destroyed || epoch !== this.#ingestEpoch )){ return }

                if( initLoad )
                {
                    this.#constructorError = err;
                    this.destroy();
                }
                else if( isReset && epoch === this.#ingestEpoch )
                {
                    ++this.#ingestEpoch;
                    this.#pendingAsyncOps = 0;
                }

                throw err;
            }
            finally
            {
                if( epoch === this.#ingestEpoch && this.#pendingAsyncOps > 0 ){ this.#pendingAsyncOps -= 1 }
            }
        });

        this.#ingestChain = opPromise.catch(() => undefined );

        if( isReset ){ this.#readyPromise = opPromise }

        return opPromise;
    }

    #runResetLoad(
        rec: ReplayFrameInput | ReadonlyArray<ReplayFrameInput>,
        autoPlay: boolean,
        initLoad: boolean
    ): void | Promise<void>
    {
        const [ items, hasBinary ] = prepareFrameInputs( rec );

        if( this.#destroyed ){ return hasBinary ? Promise.resolve() : undefined }

        const epoch           = ++this.#ingestEpoch;
        this.#pendingAsyncOps = 0;

        if( !hasBinary )
        {
            try
            {
                this.#applyResetFrames( parseSyncFrames( items ), !!autoPlay, initLoad );
                this.#readyPromise = Promise.resolve();
            }
            catch( err )
            {
                if( initLoad ){ this.destroy() }

                throw err;
            }

            return;
        }

        if( initLoad )
        {
            this.#hooks.syncScale();
            this.#hooks.syncControls();
        }
        else
        {
            this.pause();
        }

        const p = this.#enqueueBinaryOperation( items, epoch, true, !!autoPlay, initLoad );

        if( !initLoad ){ return p }
    }
}
