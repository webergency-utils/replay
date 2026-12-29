import { estimateCompactStyleBytes } from './codec';
import { DEFAULT_LOOKAHEAD_WINDOW_MS } from './constants';
import { FlawDetector } from './flaws';
import type { NormalizeReplayErrorInput } from './flaws';
import { readComputed } from './scanner';
import type
{
    ReplayCaptureMode,
    ReplayErrorEvent,
    ReplayPatchEvent,
    ReplayRecorderOptions,
    ReplayRecording,
    ReplaySnapshotEvent,
    ReplayStats
}
    from './types';
import { RecorderBoxStore } from './recorder/box-store';
import { ChunkDispatcher } from './recorder/chunk-dispatcher';
import { DomObserverBridge } from './recorder/dom-observers';
import { MODE_RING, hasStyleKeys, isFin, max, redactErrorEvent } from './recorder/error-redactor';
import { HoverController } from './recorder/hover-controller';
import { LookaheadPipeline } from './recorder/lookahead-pipeline';
import { MotionTracker, readTransitionDelayMs } from './recorder/motion-tracker';

export { readTransitionDelayMs };

export class ReplayRecorder
{
    #options           : ReplayRecorderOptions;
    #maskErrorMessages : boolean;
    #mode              : ReplayCaptureMode;

    #isRecording   = false;
    #bootEpoch     = 0;
    #bootPromise   : Promise<void> | null = null;
    #suppressReads = false;
    #drainingDirty = false;
    #inCallback    = false;
    #errorCount    = 0;
    #totalDomNodes = 0;
    #skippedNodes  = 0;

    #flawDetector : FlawDetector;
    #boxStore     : RecorderBoxStore;
    #hover        : HoverController;
    #motion       : MotionTracker;
    #lookahead    : LookaheadPipeline;
    #dispatcher   : ChunkDispatcher;
    #dom          : DomObserverBridge;

    constructor( options: ReplayRecorderOptions = {})
    {
        this.#options           = options;
        this.#maskErrorMessages = options.maskErrorMessages ?? Boolean( options.maskSelector || options.maskAllInputs );
        const ringBufferMs      = options.ringBufferMs;
        this.#mode              = options.mode ?? ( ringBufferMs && ringBufferMs > 0 ? MODE_RING : 'continuous' );
        const rawLookahead      = options.lookaheadWindowMs;
        const lookaheadWindowMs = rawLookahead !== undefined && isFin( rawLookahead ) ? max( 0, rawLookahead ) : DEFAULT_LOOKAHEAD_WINDOW_MS;
        const noAnimSelector    = options.noAnimSelector ?? '';

        this.#boxStore = new RecorderBoxStore( options, {
            preserveStyleForBoxId : ( boxId, el ) =>
            {
                if( this.#motion.hasInFlightMotion( boxId )){ return this.#boxStore.knownBoxes.get( boxId )?.styleId }

                if( this.#dom.isElementStyleDirty( el ))
                {
                    this.#dom.clearDirtyStyleEl( el );

                    return undefined;
                }

                const prev = this.#boxStore.knownBoxes.get( boxId );

                if( !prev || prev.tag === 'canvas' || !this.#boxStore.isHydrated( el ))
                {
                    return undefined;
                }

                return this.#hover.shouldPreserveHoverStyle(
                    boxId,
                    el,
                    prev,
                    this.#boxStore.scanOpts.nowMs ?? 0,
                    this.#boxStore.inheritedCache.has( boxId )
                )
                    ? prev.styleId
                    : undefined;
            },
            onElementVisited            : ( el ) =>
            {
                this.#dom.observeIntersection( el );
                this.#dom.observeElementHostRoots( el );
            },
            onElementEvicted            : ( el ) =>
            {
                this.#dom.onElementEvicted( el );
                this.#motion.onElementEvicted( el );
                this.#hover.onElementEvicted( el );
            },
            onBoxIdEvicted              : ( boxId ) =>
            {
                this.#dom.onBoxIdEvicted( boxId );
                this.#motion.onBoxIdEvicted( boxId );
                this.#hover.onBoxIdEvicted( boxId );
            },
            onElementResizeObserve      : ( el ) => this.#dom.observeResize( el ),
            onElementResizeUnobserve    : ( el ) => this.#dom.unobserveResize( el ),
            finalizeMotionBeforeRemoval : ( targetId, nowTs, el ) => this.#motion.finalizeMotionBeforeRemoval( targetId, nowTs, el ),
            isInFlightMotion            : ( boxId ) => this.#motion.hasInFlightMotion( boxId ),
            markDirtyEl                 : ( el ) => this.#dom.addDirtyEl( el ),
            onViewportMarginChanged     : () => this.#dom.refreshIntersectionObserverOnMarginChange(),
            noteRootStyle               : ( ts, rootStyle ) => this.#dispatcher.noteRootStyle( ts, rootStyle ),
            now                         : () => this.#dispatcher.now()
        });

        this.#flawDetector = new FlawDetector({
            onFlaw       : ( event, meta ) => this.#lookahead.handleFlawEvent( event, meta ),
            resolveStyle : this.#boxStore.resolveStyle,
            now          : () => this.#dispatcher.now(),
            thresholds   : options.flawThresholds,
            isRelatedBox : ( boxId, el ) =>
            {
                const boxEl = this.#boxStore.knownElements.get( boxId );

                return Boolean( boxEl && ( boxEl === el || boxEl.contains( el ) || el.contains( boxEl )));
            }
        });

        this.#hover = new HoverController({
            isRecording           : () => this.#isRecording,
            now                   : () => this.#dispatcher.now(),
            getWatermarkTs        : () => this.#lookahead.watermarkTs,
            getPointerThrottleMs  : () => this.#dom.pointerThrottleMs,
            inRoot                : this.#boxStore.inRoot,
            isConnectedInRoot     : this.#boxStore.isConnectedInRoot,
            isIgnored             : this.#boxStore.isIgnored,
            isBoxHidden           : ( id ) => this.#boxStore.hiddenIds.has( id ) || this.#boxStore.ancHiddenIds.has( id ),
            isElOrAncHidden       : ( el ) =>
            {
                const comp = readComputed( el );

                return !comp || this.#boxStore.isElOrAncHidden( el, comp );
            },
            peekNodeId            : ( el ) => this.#boxStore.peekNodeId( el ),
            getKnownBox           : ( id ) => this.#boxStore.knownBoxes.get( id ),
            getKnownElement       : ( id ) => this.#boxStore.knownElements.get( id ),
            getRetainedChildIds   : ( parentId ) => this.#boxStore.scanCtx.retainedChildIdsByParentId.get( parentId ),
            walkToRoot            : ( start, visit ) => this.#boxStore.walkToRoot( start, visit ),
            saveKnownBox          : ( box, syncTs, syncScan ) => this.#boxStore.saveKnownBox( box, syncTs, syncScan ),
            setLastBoxSyncTs      : ( id, ts ) => { this.#boxStore.lastBoxSyncTs.set( id, ts ) },
            sampleHoverStyle      : ( el ) => this.#boxStore.sampleHoverStyle( el, false ),
            resolveStyle          : this.#boxStore.resolveStyle,
            isInFlightMotion      : ( id ) => this.#motion.hasInFlightMotion( id ),
            hasActiveTransition   : ( id ) => this.#motion.hasActiveTransition( id ),
            hasRunningTransition  : ( el ) => this.#motion.hasRunningTransition( el ),
            markElementStyleDirty : ( el, fromMutation ) => this.#dom.markElementStyleDirty( el, fromMutation ),
            clearDirtyStyleEl     : ( el ) => this.#dom.clearDirtyStyleEl( el ),
            scheduleIdleWork      : () => this.#dom.scheduleIdleWork(),
            pushEvent             : ( ev ) => this.#lookahead.pushEvent( ev )
        });

        this.#motion = new MotionTracker( noAnimSelector, {
            isRecording                     : () => this.#isRecording,
            isSuppressReads                 : () => this.#suppressReads,
            isEmittingKf                    : () => this.#lookahead.emittingKf,
            setEmittingKf                   : ( v ) => { this.#lookahead.emittingKf = v },
            now                             : () => this.#dispatcher.now(),
            getLastHoverTs                  : () => this.#hover.lastHoverTs,
            isConnectedInRoot               : this.#boxStore.isConnectedInRoot,
            inRoot                          : this.#boxStore.inRoot,
            isNoAnim                        : this.#boxStore.isNoAnim,
            peekNodeId                      : ( el ) => this.#boxStore.peekNodeId( el ),
            getNodeId                       : ( el ) => this.#boxStore.getNodeId( el ),
            getKnownBox                     : ( id ) => this.#boxStore.knownBoxes.get( id ),
            getKnownElement                 : ( id ) => this.#boxStore.knownElements.get( id ),
            getScanBox                      : ( id ) => this.#boxStore.scanCtx.boxById.get( id ),
            getLastBoxSyncTs                : ( id ) => this.#boxStore.lastBoxSyncTs.get( id ),
            getRootStyleColor               : () => this.#boxStore.rootStyle?.color,
            resolveStyle                    : this.#boxStore.resolveStyle,
            sampleHoverStyle                : ( el ) => this.#boxStore.sampleHoverStyle( el, true ),
            measureUntransformedBoxGeometry : ( el, comp, refBox, fallback ) => this.#boxStore.measureUntransformedBoxGeometry( el, comp, refBox, fallback ),
            isElOrAncHidden                 : ( el, comp ) => this.#boxStore.isElOrAncHidden( el, comp ),
            leftOldParent                   : ( prev, next, el ) => this.#boxStore.leftOldParent( prev, next, el ),
            saveKnownBox                    : ( box, syncTs, syncScan ) => this.#boxStore.saveKnownBox( box, syncTs, syncScan ),
            markBoxVisible                  : ( boxId ) => this.#boxStore.markBoxVisible( boxId ),
            isBoxHidden                     : ( boxId ) => this.#boxStore.hiddenIds.has( boxId ),
            markBoxHiddenFromMotion         : ( boxId ) => this.#boxStore.markBoxHiddenFromMotion( boxId ),
            markElementHydrated             : ( el ) => this.#boxStore.markElementHydrated( el ),
            markElementStyleDirty           : ( el, fromMutation ) => this.#dom.markElementStyleDirty( el, fromMutation ),
            clearDirtyForResting            : ( el ) => this.#dom.clearDirtyForResting( el ),
            deleteDirtyEl                   : ( el ) => this.#dom.deleteDirtyEl( el ),
            addDirtyEl                      : ( el ) => this.#dom.addDirtyEl( el ),
            addDirtySubtree                 : ( el ) => this.#dom.addDirtySubtree( el ),
            addPendingExpandElement         : ( el ) => { this.#boxStore.scanCtx.pendingExpandElements.add( el ) },
            scheduleIdleWork                : () => this.#dom.scheduleIdleWork(),
            notifyAnimationFlaw             : ( targetId ) => this.#flawDetector.notifyAnimation( targetId ),
            pushEvent                       : ( ev ) => this.#lookahead.pushEvent( ev ),
            getSuppressHover                : () => this.#hover.suppressHover,
            isElementStyleDirty             : ( el ) => this.#dom.isElementStyleDirty( el ),
            getStyleWriteAgo                : ( el, startedAtTs ) => this.#dom.getStyleWriteAgo( el, startedAtTs ),
            setScrollTainted                : ( id, untilWall ) => this.#hover.setScrollTainted( id, untilWall ),
            clearScrollTainted              : ( id ) => this.#hover.clearScrollTainted( id ),
            isParentHovered                 : ( box ) => this.#hover.isParentHovered( box ),
            isElHovered                     : ( el, box ) => this.#hover.isElHovered( el, box ),
            addHoveredId                    : ( id ) => this.#hover.addHoveredId( id ),
            enqueuePendingHoverIfNeeded     : ( el, clearClean ) => this.#hover.enqueuePendingHoverIfNeeded( el, clearClean ),
            resolveRestingHoverState        : ( el, targetId, prevBox, sampled ) => this.#hover.resolveRestingHoverState( el, targetId, prevBox, sampled )
        });

        this.#lookahead = new LookaheadPipeline( options, this.#mode, {
            isRecording                : () => this.#isRecording,
            hasSink                    : () => this.#dispatcher.hasSink,
            now                        : () => this.#dispatcher.now(),
            getTotalDomNodes           : () => this.#totalDomNodes,
            getSkippedNodes            : () => this.#skippedNodes,
            getCachedStyles            : () => this.#boxStore.getCachedStyles(),
            isStyleEmitted             : ( styleId ) => this.#dispatcher.isStyleEmitted( styleId ),
            getPendingScrollTimestamps : () => this.#dom.getPendingScrollTimestamps(),
            getLeadWakeTs              : ( id ) => this.#boxStore.leadWakeTs.get( id ),
            deleteLeadWakeTs           : ( id ) => { this.#boxStore.leadWakeTs.delete( id ) },
            getStickyCount             : () => this.#boxStore.stickyEls.size,
            isStickyId                 : ( id ) =>
            {
                const el = this.#boxStore.knownElements.get( id );

                return Boolean( el && this.#boxStore.stickyEls.has( el ));
            },
            getKnownBox                : ( id ) => this.#boxStore.knownBoxes.get( id ),
            hasLastMotionEnd           : ( id ) => this.#motion.hasLastMotionEnd( id ),
            dispatchPendingChunkAsync  : () => { void this.#dispatcher.takeAndDispatchPendingChunk() },
            scheduleHighPrioRingClip   : () => this.#dispatcher.scheduleHighPrioRingClip(),
            notifyUserOnEvent          : ( event ) =>
            {
                if( this.#options.onEvent && !this.#inCallback )
                {
                    const stats = this.getStats();
                    this.#runUserCallback(() => this.#options.onEvent!( event, stats ));
                }
            }
        });

        this.#dispatcher = new ChunkDispatcher( options, this.#mode, lookaheadWindowMs, {
            isRecording                     : () => this.#isRecording,
            runSuppressed                   : ( fn ) => this.#runSuppressed( fn ),
            getCachedStyles                 : () => this.#boxStore.getCachedStyles(),
            getRootStyle                    : () => this.#boxStore.rootStyle,
            getStats                        : () => this.getStats(),
            getWatermarkTs                  : () => this.#lookahead.watermarkTs,
            getSettledSnapshot              : () => this.#lookahead.getSettledSnapshot(),
            getSettledTs                    : () => this.#lookahead.settledTs,
            getLookaheadEvents              : () => this.#lookahead.events,
            getPendingChunk                 : () => this.#lookahead.pendingChunk,
            setPendingChunk                 : ( next ) => this.#lookahead.setPendingChunk( next ),
            drainPendingChunk               : () => this.#lookahead.drainPendingChunk(),
            oldestStoredTimestamp           : () => this.#lookahead.oldestStoredTimestamp(),
            isRageBurstHeld                 : () => this.#lookahead.isRageBurstHeld(),
            getRingBufferEventCount         : () => this.#lookahead.ringBufferEventCount,
            exportDecodedRingClip           : ( baseOpts, frameNumber ) => this.#lookahead.exportDecodedRingClip( baseOpts, frameNumber ),
            exportContinuousEvents          : () => this.#lookahead.exportContinuousEvents(),
            flushPendingScrollEvents        : ( maxTs, drop ) => this.#dom.flushPendingScrollEvents( maxTs, drop ),
            settleCompactor                 : ( upToTs, final ) => this.#motion.settleCompactor( upToTs, final ),
            drainCompactorTail              : ( nowTs ) => this.#motion.drainPendingTail( nowTs ),
            settleLookaheadUpTo             : ( targetTs, drainAll ) => this.#lookahead.settleLookaheadUpTo( targetTs, drainAll ),
            drainBoundedDirtyAndForceSettle : ( nowTs, flushScroll, finalSettle ) => this.#dom.drainBoundedDirtyAndForceSettle( nowTs, flushScroll, finalSettle ),
            takeSnapshot                    : () => this.takeSnapshot()
        });

        this.#dom = new DomObserverBridge(
            options,
            this.#boxStore,
            this.#hover,
            this.#motion,
            this.#lookahead,
            this.#dispatcher,
            this.#flawDetector,
            {
                isRecording       : () => this.#isRecording,
                isSuppressReads   : () => this.#suppressReads,
                isDrainingDirty   : () => this.#drainingDirty,
                setDrainingDirty  : ( v ) => { this.#drainingDirty = v },
                runSuppressed     : ( fn ) => this.#runSuppressed( fn ),
                getTotalDomNodes  : () => this.#totalDomNodes,
                getSkippedNodes   : () => this.#skippedNodes,
                setScanNodeCounts : ( total, skipped ) =>
                {
                    this.#totalDomNodes = total;
                    this.#skippedNodes  = skipped;
                },
                captureAutoError  : ( source, extra ) => this.#captureAutoError( source, extra )
            }
        );
    }

    get isRecording(): boolean { return this.#isRecording }

    get mode(): ReplayCaptureMode { return this.#mode }

    get sessionId(): string { return this.#dispatcher.sessionId }

    #runSuppressed<T>( fn: () => T ): T
    {
        const prev          = this.#suppressReads;
        this.#suppressReads = true;

        try
        {
            return fn();
        }
        finally
        {
            this.#suppressReads = prev;
        }
    }

    #runUserCallback( fn: () => void ): void
    {
        this.#inCallback = true;

        try
        {
            fn();
        }
        catch
        {
            // Isolate consumer callback exceptions
        }
        finally
        {
            this.#inCallback = false;
        }
    }

    #resetSessionVars(): void
    {
        this.#dispatcher.resetSessionVars();
        this.#lookahead.reset();
        this.#hover.reset();
        this.#motion.reset();
        this.#dom.reset();
        this.#boxStore.reset( this.#dispatcher.startedAt );
        this.#totalDomNodes = this.#skippedNodes = this.#errorCount = 0;
        this.#suppressReads = this.#drainingDirty = this.#inCallback = false;
    }

    #resetCaptureState(): void
    {
        this.#dispatcher.resetTransportSession();
        this.#resetSessionVars();
        this.#flawDetector.reset();
    }

    #captureAutoError( source: NormalizeReplayErrorInput[ 'source' ], extra: Partial<NormalizeReplayErrorInput> ): void
    {
        if( this.#isRecording && !this.#inCallback && !this.#dispatcher.isInSyncInternalOp )
        {
            this.#captureNormalizedError({ source : source, timestamp : this.#dispatcher.now(), ...extra } as NormalizeReplayErrorInput );
        }
    }

    #captureNormalizedError( input: NormalizeReplayErrorInput ): ReplayErrorEvent
    {
        let rawErr: ReplayErrorEvent;

        try
        {
            rawErr = this.#flawDetector.normalizeError( input );
        }
        catch
        {
            rawErr =
            {
                type      : 'error',
                source    : input.source,
                timestamp : input.timestamp ?? this.#dispatcher.now(),
                message   : '[Unserializable error]'
            };
        }

        const errEvt = this.#maskErrorMessages ? redactErrorEvent( rawErr ) : rawErr;
        this.#errorCount += 1;
        this.#lookahead.pushEvent( errEvt );

        if( this.#isRecording ){ this.#dom.scheduleMicroCheckpoint( this.#boxStore.root, false ) }

        if( this.#options.onError && !this.#inCallback )
        {
            const rec = this.#runSuppressed(() =>
            {
                this.#dom.drainBoundedDirtyAndForceSettle( max( this.#dispatcher.now(), errEvt.timestamp ), true );

                return this.exportRecording();
            });
            this.#runUserCallback(() => this.#options.onError!( errEvt, rec ));
        }

        this.#dispatcher.scheduleHighPrioRingClip();

        return errEvt;
    }

    #beginRecording( asyncBoot: boolean ): Promise<void>
    {
        if( this.#isRecording ){ return this.#bootPromise ?? Promise.resolve() }

        this.#dispatcher.ensureLiveTransport();
        this.#isRecording = true;
        this.#boxStore.refreshRoot();
        this.#resetCaptureState();
        this.#motion.setCompactor( true );

        this.#boxStore.markPasswordInputsInSubtree( this.#boxStore.root );
        this.#dom.setupIntersectionObserver();
        this.#dom.setupResizeObserver();

        const token = ++this.#bootEpoch;

        if( !asyncBoot )
        {
            this.takeSnapshot();
            this.#bootPromise = null;
        }
        else
        {
            this.#bootPromise = this.#dom.bootSliced(() => this.#bootEpoch === token );
        }

        this.#dom.setupLongTaskAndMutationObservers();

        return this.#bootPromise ?? Promise.resolve();
    }

    #startWithMode( asyncBoot: boolean ): Promise<void>
    {
        if( this.#isRecording ){ return this.#bootPromise ?? Promise.resolve() }

        const pendingBoot = this.#beginRecording( asyncBoot );
        this.#dom.attachListeners();
        this.#dispatcher.armChunkTimer();
        this.#motion.syncAnimTimer();

        return pendingBoot;
    }

    start(): void
    {
        void this.#startWithMode( Boolean( this.#options.nonBlockingBoot ));
    }

    startAsync(): Promise<void>
    {
        return this.#startWithMode( true );
    }

    stop(): ReplayRecording
    {
        if( !this.#isRecording ){ return this.exportRecording() }

        try
        {
            const stopTs = this.#dispatcher.now();
            this.#dom.drainBoundedDirtyAndForceSettle( stopTs, true, true );
            this.#motion.syncInFlightOnStop( stopTs );
            this.#lookahead.settleLookaheadUpTo( Infinity );
        }
        finally
        {
            this.#bootEpoch++;
            this.#bootPromise = null;
            this.#isRecording = false;
            this.#dom.stopCleanup();
            this.#motion.clearTimers();
            this.#motion.reset();
            this.#motion.setCompactor( false );
            this.#hover.clearSuppressTimer();
            this.#hover.clearQueuesOnStop();
            this.#flawDetector.dispose();
            this.#dispatcher.disposeTransport();
            this.#boxStore.clearOnStop();
        }

        return this.exportRecording();
    }

    clear(): void
    {
        this.#bootEpoch++;
        this.#bootPromise = null;
        this.#dom.resetObserversOnClear();
        this.#resetCaptureState();
        this.#motion.setCompactor( this.#isRecording );

        if( this.#isRecording )
        {
            this.#boxStore.markPasswordInputsInSubtree( this.#boxStore.root );
            this.takeSnapshot();
            this.#dispatcher.armChunkTimer();
            this.#motion.syncAnimTimer();
        }
    }

    takeSnapshot(): ReplaySnapshotEvent
    {
        return this.#dom.takeSnapshot();
    }

    flushDiff(): ReplayPatchEvent | null
    {
        if( !this.#isRecording ){ return null }

        this.#dom.flushResizeSweep();
        this.#dom.clearIdleAndMicro();

        const nowTs = this.#dispatcher.now();
        const patch = this.#dom.runDirtyPass( nowTs, Infinity, Infinity, false, true );
        this.#motion.settleCompactor( nowTs, false );
        this.#lookahead.settleLookaheadUpTo( nowTs );

        return patch;
    }

    recordError( error: unknown, meta?: Record<string, unknown> ): ReplayErrorEvent
    {
        return this.#captureNormalizedError({
            source    : 'manual',
            timestamp : this.#dispatcher.now(),
            error     : error,
            ...( meta !== undefined ? { meta : meta } : {})
        });
    }

    getStats(): ReplayStats
    {
        if( this.#mode === MODE_RING && this.#lookahead.ringBufferEventCount > 0 )
        {
            return {
                ...this.#lookahead.getRingStats({
                    ...this.#dispatcher.ringBaseOpts(),
                    styleCacheVersion : this.#boxStore.styleRegistry.cacheVersion
                }),
                errorCount : this.#errorCount
            };
        }

        const rootBytes = hasStyleKeys( this.#boxStore.rootStyle ) ? 8 + estimateCompactStyleBytes( this.#boxStore.rootStyle ) : 0;
        const count     = this.#lookahead.events.length;

        return {
            totalDomNodes  : this.#totalDomNodes,
            capturedBoxes  : this.#boxStore.visibleIds.size,
            skippedNodes   : this.#skippedNodes,
            uniqueStyles   : this.#boxStore.styleRegistry.size,
            eventCount     : count,
            errorCount     : this.#errorCount,
            estimatedBytes : 64 + rootBytes + this.#boxStore.getCachedStylesBytes() + this.#lookahead.eventsByteSum + ( count > 1 ? count - 1 : 0 )
        };
    }

    exportRecording(): ReplayRecording
    {
        return this.#dispatcher.exportRecording();
    }

    flushChunk(): Promise<ReplayRecording | null>
    {
        return this.#dispatcher.flushChunk();
    }

    flushClip(): Promise<ReplayRecording | null>
    {
        return this.#dispatcher.flushClip();
    }
}
