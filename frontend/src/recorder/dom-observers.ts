import
{
    DEFAULT_IDLE_CALLBACK_TIMEOUT_MS,
    DEFAULT_IDLE_SLICE_BUDGET_MS,
    DEFAULT_MICRO_CHECKPOINT_DEADLINE_MS,
    DEFAULT_MICRO_CHECKPOINT_MAX_NODES,
    DEFAULT_SCROLL_THROTTLE_MS,
    IGNORED_TAGS,
    INTERACTIVE_SELECTOR,
    escapeCssString
}
    from '../constants';
import type { FlawDetector, NormalizeReplayErrorInput } from '../flaws';
import
{
    childElementsOf,
    getPseudoBoxIds,
    isInRootOrShadow,
    isInScrollableAncestorLead,
    isVisibleComputed,
    maskText,
    maskValue,
    parentElementOrHost,
    readComputed,
    readViewportSize,
    readWindowScroll,
    scanDirtySlice,
    scanMicroCheckpoint,
    scanViewport,
    scanViewportSliced,
    tryReadIframeBody
}
    from '../scanner';
import type { InheritableStyleKey, ScrollerRectCache } from '../scanner';
import { cloneVisualBox } from '../state-folder';
import { collectFontFaceCss, safeClosest, safeMatches } from '../styles';
import type
{
    ReplayPatchEvent,
    ReplayRecorderOptions,
    ReplayScrollEvent,
    ReplaySnapshotEvent,
    VisualBox,
    VisualGeometryUpdate
}
    from '../types';
import type { RecorderBoxStore } from './box-store';
import type { ChunkDispatcher } from './chunk-dispatcher';
import
{
    ACTION_KEYS,
    CSS_UI_DIRTY_DEPTH,
    CSS_UI_DIRTY_LIMIT,
    MASKED_CHECKABLE_VALUE,
    MICRO_ADD_CAP,
    NESTED_LEAD_PROBE_MAX_CHILDREN,
    OBSERVED_WEAKREF_COMPACT_THRESHOLD,
    T_CLICK,
    T_INPUT,
    T_RESIZE,
    T_SCROLL,
    T_SNAP,
    abs,
    buildMove,
    byOrder,
    clearCols,
    deleteFromCols,
    fromIter,
    hasGeomChange,
    hasStyleKeys,
    hasVisualChange,
    isDocHidden,
    isEmptyPatch,
    isFin,
    isPasswordInput,
    isPasswordType,
    makePatch,
    max,
    min,
    round,
    tagOfEl,
    takeAll
}
    from './error-redactor';
import type
{
    BoxRect,
    ListenerReg,
    PendingScrollTuple,
    ScanSliceLike,
    ScrollPairTuple
}
    from './error-redactor';
import type { HoverController } from './hover-controller';
import type { LookaheadPipeline } from './lookahead-pipeline';
import type { MotionTracker } from './motion-tracker';

export type DomObserverHooks
=
{
    isRecording       : () => boolean
    isSuppressReads   : () => boolean
    isDrainingDirty   : () => boolean
    setDrainingDirty  : ( v: boolean ) => void
    runSuppressed     : <T>( fn: () => T ) => T
    getTotalDomNodes  : () => number
    getSkippedNodes   : () => number
    setScanNodeCounts : ( total: number, skipped: number ) => void
    captureAutoError  : ( source: NormalizeReplayErrorInput[ 'source' ], extra: Partial<NormalizeReplayErrorInput> ) => void
};

type SnapshotPrep
=
{
    nowTs           : number
    preserveDormant : boolean
    prevInh         : Map<number, Partial<Record<InheritableStyleKey, string>>> | null
    rootChanged     : boolean
    geom            : { viewportW : number, viewportH : number, scrollX : number, scrollY : number }
};

const PURE_MOTION_STYLE_PROPS = /* @__PURE__ */ new Set([ 'transform', 'translate', 'rotate', 'scale', 'opacity', 'will-change' ]);
const MAX_MICRO_SPILL_SLICES  = 4;
const MAX_MICRO_STAMP_AGE_MS  = 250;

function parseInlineDecls( raw: string | null ): Map<string, string>
{
    const map = new Map<string, string>();

    if( !raw ){ return map }

    for( const decl of raw.split( ';' ))
    {
        const colon = decl.indexOf( ':' );

        if( colon > 0 )
        {
            const prop = decl.slice( 0, colon ).trim().toLowerCase();
            const val  = decl.slice( colon + 1 ).trim();

            if( prop ){ map.set( prop, val ) }
        }
    }

    return map;
}

function isPureMotionStyleDiff( oldStyle: string | null, newStyle: string | null ): boolean
{
    const prev = parseInlineDecls( oldStyle );
    const next = parseInlineDecls( newStyle );

    for( const [ k, v ] of prev )
    {
        if( next.get( k ) !== v && !PURE_MOTION_STYLE_PROPS.has( k )){ return false }
    }

    for( const [ k, v ] of next )
    {
        if( prev.get( k ) !== v && !PURE_MOTION_STYLE_PROPS.has( k )){ return false }
    }

    return true;
}

export class DomObserverBridge
{
    #options           : ReplayRecorderOptions;
    #boxStore          : RecorderBoxStore;
    #hover             : HoverController;
    #motion            : MotionTracker;
    #lookahead         : LookaheadPipeline;
    #dispatcher        : ChunkDispatcher;
    #flawDetector      : FlawDetector;
    #hooks             : DomObserverHooks;
    #idleSliceBudgetMs : number;
    #pointerThrottleMs : number;
    #scrollThrottleMs  : number;

    #dirtyEls               = new Set<Element>();
    #dirtyStyleEls          = new Set<Element>();
    #mutationStyleEls       = new Set<Element>();
    #dirtySubtrees          = new Set<Element>();
    #microTargets           = new Set<Element>();
    #pendingLeadDormancy    = new Set<Element>();
    #nestedLeadProbe        = new Set<Element>();
    #nestedLeadHeld         = new Set<Element>();
    #sameTurnTimers         = new Set<ReturnType<typeof setTimeout>>();
    #removedCandidates      = new Set<Element>();
    #lastScrollWallByTarget = new Map<number, number>();
    #lastScrollByTarget     = new Map<number, ScrollPairTuple>();
    #lastInputByTarget      = new Map<number, string>();
    #pendingScroll          = new Map<number, PendingScrollTuple>();
    #scrollTimers           = new Map<number, ReturnType<typeof setTimeout>>();

    #mutatedNodes          = new WeakSet<Node>();
    #observedEls           = new WeakSet<Element>();
    #resizeObserved        = new WeakSet<Element>();
    #subtreeInvalidatedEls = new WeakSet<Element>();
    #observedContainers    = new WeakSet<Node>();
    #styleWriteTs          = new WeakMap<Element, number>();

    #observedWeakRefs      : Array<WeakRef<Element>> = [];
    #nextWeakRefCompactAt  = OBSERVED_WEAKREF_COMPACT_THRESHOLD;
    #microFocusOnly        = true;
    #hadChildList          = false;
    #sheetInvalid          = false;
    #needsSweep            = false;
    #needFullRemovedSweep  = false;
    #isScrolling           = false;
    #lastPageBg            = '';
    #lastFontCss           = '';
    #longTaskWalls         : number[] = [];
    #backpressureUntil     = -Infinity;

    #cancelIdle            : (() => void ) | null = null;
    #cancelMicro           : (() => void ) | null = null;
    #microToken            = 0;
    #microOriginTs         = 0;
    #microSpills           = 0;
    #resizeSweepTimer      : ReturnType<typeof setTimeout> | null = null;
    #inputMicroTimer       : ReturnType<typeof setTimeout> | null = null;
    #scrollResumeTimer     : ReturnType<typeof setTimeout> | null = null;

    #mutationObserver       : MutationObserver | null = null;
    #headMutationObserver   : MutationObserver | null = null;
    #pageMutationObserver   : MutationObserver | null = null;
    #shadowMutationObserver : MutationObserver | null = null;
    #intersectionObserver   : IntersectionObserver | null = null;
    #resizeObserver         : ResizeObserver | null = null;
    #longTaskObserver       : PerformanceObserver | null = null;
    #lastRootSize           : [ number, number ] | null = null;

    #prevConsoleErr    : (( ...args: unknown[]) => void ) | null = null;
    #installedConErr   : (( ...args: unknown[]) => void ) | null = null;
    #deactivateConErr  : (() => void ) | null = null;
    #deactivateHistory : (() => void ) | null = null;
    #listeners         : ListenerReg[] = [];

    constructor(
        options: ReplayRecorderOptions,
        boxStore: RecorderBoxStore,
        hover: HoverController,
        motion: MotionTracker,
        lookahead: LookaheadPipeline,
        dispatcher: ChunkDispatcher,
        flawDetector: FlawDetector,
        hooks: DomObserverHooks
    )
    {
        this.#options           = options;
        this.#boxStore          = boxStore;
        this.#hover             = hover;
        this.#motion            = motion;
        this.#lookahead         = lookahead;
        this.#dispatcher        = dispatcher;
        this.#flawDetector      = flawDetector;
        this.#hooks             = hooks;
        this.#idleSliceBudgetMs = options.idleSliceBudgetMs ?? DEFAULT_IDLE_SLICE_BUDGET_MS;
        this.#pointerThrottleMs = options.pointerThrottleMs ?? 40;
        this.#scrollThrottleMs  = options.scrollThrottleMs ?? DEFAULT_SCROLL_THROTTLE_MS;
    }

    get pointerThrottleMs(): number { return this.#pointerThrottleMs }

    get lastFontCss(): string { return this.#lastFontCss }

    get lastPageBg(): string { return this.#lastPageBg }

    getPendingScrollTimestamps(): number[]
    {
        return fromIter( this.#pendingScroll.values(), ( s ) => s[ 1 ]);
    }

    getStyleWriteAgo( el: Element, startedAtTs: number ): number
    {
        return startedAtTs - ( this.#styleWriteTs.get( el ) ?? -Infinity );
    }

    addDirtyEl( el: Element ): void { this.#dirtyEls.add( el ) }

    deleteDirtyEl( el: Element ): void { this.#dirtyEls.delete( el ) }

    clearDirtyStyleEl( el: Element ): void { this.#dirtyStyleEls.delete( el ) }

    addDirtySubtree( el: Element ): void { this.#dirtySubtrees.add( el ) }

    clearDirtyForResting( el: Element ): void
    {
        deleteFromCols([ this.#dirtyEls, this.#dirtyStyleEls ], el );
    }

    reset(): void
    {
        this.#observedWeakRefs     = [];
        this.#nextWeakRefCompactAt = OBSERVED_WEAKREF_COMPACT_THRESHOLD;
        this.#lastPageBg           = this.#lastFontCss = '';
        this.#microFocusOnly       = true;
        this.#microSpills          = 0;
        this.#mutatedNodes         = new WeakSet();
        this.#observedEls          = new WeakSet();
        this.#resizeObserved       = new WeakSet();
        this.#subtreeInvalidatedEls = new WeakSet();
        this.#styleWriteTs         = new WeakMap();
        this.#hadChildList         = this.#sheetInvalid = this.#needsSweep =
            this.#isScrolling = this.#needFullRemovedSweep = false;
        this.#longTaskWalls        = [];
        this.#backpressureUntil    = -Infinity;

        clearCols([
            this.#dirtyEls,
            this.#dirtyStyleEls,
            this.#mutationStyleEls,
            this.#dirtySubtrees,
            this.#microTargets,
            this.#lastScrollWallByTarget,
            this.#lastScrollByTarget,
            this.#lastInputByTarget,
            this.#pendingScroll,
            this.#pendingLeadDormancy,
            this.#nestedLeadProbe,
            this.#nestedLeadHeld,
            this.#removedCandidates
        ]);
    }

    stopCleanup(): void
    {
        this.clearAllTimers();
        this.detachListeners();

        for( const obs of [
            this.#mutationObserver,
            this.#headMutationObserver,
            this.#pageMutationObserver,
            this.#shadowMutationObserver,
            this.#intersectionObserver,
            this.#resizeObserver,
            this.#longTaskObserver
        ] )
        {
            obs?.disconnect();
        }

        this.#mutationObserver       = this.#headMutationObserver = this.#pageMutationObserver =
            this.#shadowMutationObserver = this.#intersectionObserver = this.#resizeObserver =
            this.#longTaskObserver = null;
        this.#observedContainers   = new WeakSet();
        this.#resizeObserved       = new WeakSet();
        this.#observedEls          = new WeakSet();
        this.#observedWeakRefs     = [];
        this.#nextWeakRefCompactAt = OBSERVED_WEAKREF_COMPACT_THRESHOLD;

        clearCols([
            this.#dirtyEls,
            this.#dirtyStyleEls,
            this.#mutationStyleEls,
            this.#dirtySubtrees,
            this.#microTargets,
            this.#pendingLeadDormancy,
            this.#nestedLeadProbe,
            this.#nestedLeadHeld,
            this.#lastInputByTarget,
            this.#removedCandidates,
            this.#pendingScroll,
            this.#lastScrollWallByTarget
        ]);
    }

    resetObserversOnClear(): void
    {
        this.clearAllTimers();

        if( this.#intersectionObserver )
        {
            this.#intersectionObserver.disconnect();
            this.#intersectionObserver = null;

            if( this.#hooks.isRecording()){ this.setupIntersectionObserver() }
        }

        if( this.#resizeObserver )
        {
            this.#resizeObserver.disconnect();
            this.#resizeObserver = null;

            if( this.#hooks.isRecording()){ this.setupResizeObserver() }
        }
    }

    onElementEvicted( el: Element ): void
    {
        deleteFromCols([
            this.#dirtyEls,
            this.#dirtyStyleEls,
            this.#mutationStyleEls,
            this.#dirtySubtrees,
            this.#microTargets,
            this.#pendingLeadDormancy,
            this.#nestedLeadProbe,
            this.#nestedLeadHeld
        ], el );
    }

    onBoxIdEvicted( boxId: number ): void
    {
        if( boxId !== 0 )
        {
            deleteFromCols([ this.#lastScrollWallByTarget, this.#lastScrollByTarget ], boxId );
        }

        this.#lastInputByTarget.delete( boxId );
    }

    #clearStyleFlags( checkQueues = false ): void
    {
        if( !checkQueues || ( this.#dirtyEls.size === 0 && this.#boxStore.scanCtx.pendingExpandElements.size === 0 ))
        {
            clearCols([ this.#dirtySubtrees, this.#mutationStyleEls ]);
            this.#sheetInvalid = false;
        }
    }

    #walkToRoot( start: Element | null, visit: ( el: Element, id: number | undefined ) => boolean | void ): void
    {
        this.#boxStore.walkToRoot( start, visit );
    }

    #hasDirtySubtreeAncestor( el: Element ): boolean
    {
        if( this.#dirtySubtrees.size === 0 ){ return false }

        let hit = false;
        this.#walkToRoot( el, ( c ) => ( hit = this.#dirtySubtrees.has( c )));

        return hit;
    }

    isElementStyleDirty( el: Element ): boolean
    {
        return this.#sheetInvalid || this.#dirtyStyleEls.has( el ) || this.#hasDirtySubtreeAncestor( el );
    }

    markStylesheetInvalidated(): void
    {
        this.#sheetInvalid = true;
        this.#needsSweep   = true;
        this.#boxStore.clearHydrated();
        this.#hover.clearHoverClean();
        this.#boxStore.clearInheritedCache();
    }

    // <svg> is a scan leaf (children are never boxes): a mutation inside it must re-serialize the outermost svg host
    #dirtySvgHost( el: Element ): void
    {
        let host: Element | null = null;
        const root               = this.#boxStore.root;

        for( let anc = parentElementOrHost( el ); anc && anc !== root; anc = parentElementOrHost( anc ))
        {
            if( anc.tagName.toLowerCase() === 'svg' ){ host = anc }
        }

        if( !host || this.#boxStore.isIgnored( host )){ return }

        this.#dirtyStyleEls.add( host );
        this.#dirtyEls.add( host );
        this.#boxStore.unhydrateElement( host );
    }

    markElementStyleDirty( el: Element, fromMutation = true ): void
    {
        if( fromMutation )
        {
            this.#mutationStyleEls.add( el );
            this.#hover.clearHoverCleanEl( el );
        }

        this.#mutatedNodes.add( el );
        this.#dirtyStyleEls.add( el );
        this.#dirtyEls.add( el );
        this.#boxStore.unhydrateElement( el );
        this.#dirtySvgHost( el );
        this.#walkToRoot( el, ( _c, id ) =>
        {
            if( id !== undefined ){ this.#boxStore.inheritedCache.delete( id ) }
        });
    }

    observeIntersection = ( el: Element ): void =>
    {
        if( this.#intersectionObserver && !this.#observedEls.has( el ))
        {
            this.#observedEls.add( el );

            if( typeof WeakRef === 'function' )
            {
                this.#observedWeakRefs.push( new WeakRef( el ));

                if( this.#observedWeakRefs.length > this.#nextWeakRefCompactAt )
                {
                    this.#observedWeakRefs     = this.#observedWeakRefs.filter(( ref ) => Boolean( ref.deref()));
                    this.#nextWeakRefCompactAt = max( OBSERVED_WEAKREF_COMPACT_THRESHOLD, this.#observedWeakRefs.length * 2 );
                }
            }

            this.#intersectionObserver.observe( el );
        }
    };

    #observeSubContainer( container: Node | null | undefined ): void
    {
        if( typeof MutationObserver === 'undefined' || !this.#shadowMutationObserver || !container || this.#observedContainers.has( container )){ return }

        this.#observedContainers.add( container );
        this.#shadowMutationObserver.observe( container, {
            subtree           : true,
            childList         : true,
            attributes        : true,
            attributeOldValue : true,
            characterData     : true
        });
    }

    observeElementHostRoots = ( el: Element ): void =>
    {
        if( el.shadowRoot && el.shadowRoot.mode === 'open' ){ this.#observeSubContainer( el.shadowRoot ) }

        if( tagOfEl( el ) === 'iframe' )
        {
            const iframeBody = tryReadIframeBody( el );

            if( iframeBody ){ this.#observeSubContainer( iframeBody ) }
        }
    };

    observeResize( el: Element ): void
    {
        if( this.#resizeObserver && !this.#resizeObserved.has( el ))
        {
            this.#resizeObserved.add( el );
            this.#resizeObserver.observe( el );
        }
    }

    unobserveResize( el: Element ): void
    {
        this.#resizeObserved.delete( el );
        this.#resizeObserver?.unobserve( el );
    }

    setupIntersectionObserver(): void
    {
        this.#intersectionObserver = null;

        if( typeof IntersectionObserver === 'function' )
        {
            try
            {
                this.#intersectionObserver = new IntersectionObserver(
                    this.#handleIntersectionEntries,
                    {
                        rootMargin : `${max( 0, this.#boxStore.viewportMarginPx )}px ${max( 0, this.#boxStore.viewportMarginXPx )}px`,
                        threshold  : 0
                    }
                );
            }
            catch
            {
                // Unsupported host IntersectionObserver options
            }
        }
    }

    refreshIntersectionObserverOnMarginChange(): void
    {
        if( !this.#intersectionObserver ){ return }

        const prevObserved = this.#observedEls;
        const prevRefs     = this.#observedWeakRefs;
        this.#intersectionObserver.disconnect();
        this.#observedEls          = new WeakSet();
        this.#observedWeakRefs     = [];
        this.#nextWeakRefCompactAt = OBSERVED_WEAKREF_COMPACT_THRESHOLD;
        this.setupIntersectionObserver();

        // Re-watch everything the old IO watched without walking the live DOM via querySelectorAll
        for( const ref of prevRefs )
        {
            const el = ref.deref();

            if( el && el.isConnected && prevObserved.has( el )){ this.observeIntersection( el ) }
        }
    }

    setupResizeObserver(): void
    {
        this.#resizeObserver = null;
        this.#resizeObserved = new WeakSet();
        this.#lastRootSize   = null;

        if( typeof ResizeObserver === 'function' )
        {
            try
            {
                this.#resizeObserver = new ResizeObserver( this.#handleResizeEntries );
                const root           = this.#boxStore.root;

                if( root )
                {
                    this.#resizeObserved.add( root );
                    this.#resizeObserver.observe( root );
                }
            }
            catch
            {
                // Unsupported host ResizeObserver
            }
        }
    }

    setupLongTaskAndMutationObservers(): void
    {
        if( typeof PerformanceObserver === 'function' )
        {
            try
            {
                const sup = ( PerformanceObserver as unknown as { supportedEntryTypes? : string[] }).supportedEntryTypes;

                if( !sup || sup.includes( 'longtask' ))
                {
                    this.#longTaskObserver = new PerformanceObserver(( list ) =>
                    {
                        const wall = Date.now();

                        for( const entry of list.getEntries())
                        {
                            void entry;
                            this.#longTaskWalls.push( wall );
                        }

                        while( this.#longTaskWalls.length > 0 && wall - this.#longTaskWalls[ 0 ]! > 1000 )
                        {
                            this.#longTaskWalls.shift();
                        }

                        if( this.#longTaskWalls.length > 2 ){ this.#backpressureUntil = wall + 2000 }
                    });
                    this.#longTaskObserver.observe({ type : 'longtask', buffered : false });
                }
            }
            catch
            {
                this.#longTaskObserver = null;
            }
        }

        if( typeof MutationObserver !== 'undefined' )
        {
            const opts: MutationObserverInit =
            {
                subtree           : true,
                childList         : true,
                attributes        : true,
                attributeOldValue : true,
                characterData     : true
            };
            const root = this.#boxStore.root;

            if( root )
            {
                this.#mutationObserver       = new MutationObserver( this.#handleRootMutations );
                this.#shadowMutationObserver = new MutationObserver( this.#handleRootMutations );
                this.#mutationObserver.observe( root, opts );
            }

            if( document.head && ( !root || !root.contains( document.head )))
            {
                this.#headMutationObserver = new MutationObserver(( recs ) =>
                {
                    if( this.#headRecordsTouchStylesheet( recs ))
                    {
                        this.markStylesheetInvalidated();
                        this.scheduleIdleWork();
                    }
                });
                this.#headMutationObserver.observe( document.head, opts );
            }

            const pageEls = [ document.documentElement, document.body ].filter(( el ) => el && ( !root || !root.contains( el )));

            if( pageEls.length > 0 )
            {
                this.#pageMutationObserver = new MutationObserver(() =>
                {
                    this.#boxStore.rootStyleDirty = true;
                    this.markStylesheetInvalidated();
                    this.scheduleIdleWork();
                });

                for( const el of pageEls ){ this.#pageMutationObserver.observe( el, { attributes : true }) }
            }
        }
    }

    #clearIdle(): void
    {
        this.#cancelIdle?.();
        this.#cancelIdle = null;
    }

    #clearMicro( reset = true ): void
    {
        this.#cancelMicro?.();
        this.#cancelMicro = null;

        if( reset )
        {
            this.#microTargets.clear();
            this.#microFocusOnly = true;
            this.#microSpills    = 0;
        }
    }

    clearIdleAndMicro(): void
    {
        this.#clearIdle();
        this.#clearMicro();
    }

    clearAllTimers(): void
    {
        this.#clearIdle();
        this.#clearMicro();
        this.#motion.clearTimers();
        this.#dispatcher.armChunkTimer( false );
        this.#hover.clearSuppressTimer();
        clearTimeout( this.#resizeSweepTimer ?? undefined );
        this.#resizeSweepTimer = null;
        clearTimeout( this.#inputMicroTimer ?? undefined );
        this.#inputMicroTimer = null;
        clearTimeout( this.#scrollResumeTimer ?? undefined );
        this.#scrollResumeTimer = null;
        this.#isScrolling       = false;

        for( const t of this.#sameTurnTimers ){ clearTimeout( t ) }

        this.#sameTurnTimers.clear();
        this.flushPendingScrollEvents( Infinity, true );
    }

    #isUnderLongTaskBackpressure(): boolean
    {
        return Date.now() < this.#backpressureUntil;
    }

    flushResizeSweep(): void
    {
        if( this.#resizeSweepTimer !== null )
        {
            clearTimeout( this.#resizeSweepTimer );
            this.#resizeSweepTimer = null;
            this.markStylesheetInvalidated();
        }
    }

    #commitPendingScroll( key: number, wall = Date.now(), fresh = false ): void
    {
        const t = this.#scrollTimers.get( key );

        if( t !== undefined )
        {
            clearTimeout( t );
            this.#scrollTimers.delete( key );
        }

        const s = this.#pendingScroll.get( key );
        this.#pendingScroll.delete( key );

        if( !s || !this.#hooks.isRecording()){ return }

        const [ el, ts, tid, lastSx, lastSy ] = s;
        let sx = lastSx;
        let sy = lastSy;

        if( el )
        {
            if( !el.isConnected ){ return }

            if( !this.#hooks.isSuppressReads() && !fresh )
            {
                sy = round( el.scrollTop || 0 );
                sx = round( el.scrollLeft || 0 );
            }

            const known = tid !== undefined ? this.#boxStore.knownBoxes.get( tid ) : undefined;

            if( known )
            {
                known.scrollable = true;
                known.scrollTop  = sy;
                known.scrollLeft = sx;

                if( !this.#hooks.isSuppressReads()){ this.#boxStore.syncScanBox( known ) }
            }
        }
        else if( !this.#hooks.isSuppressReads() && !fresh )
        {
            ({ scrollX : sx, scrollY : sy } = readWindowScroll());
        }

        const prev = this.#lastScrollByTarget.get( key );

        if( prev?.[ 0 ] === sx && prev[ 1 ] === sy ){ return }

        this.#lastScrollWallByTarget.set( key, wall );
        this.#lastScrollByTarget.set( key, [ sx, sy ]);

        if( this.#boxStore.stickyEls.size > 0 )
        {
            let queuedSticky = false;

            for( const stickyEl of fromIter( this.#boxStore.stickyEls ))
            {
                if( !this.#boxStore.isConnectedInRoot( stickyEl ) || this.#boxStore.isIgnored( stickyEl ))
                {
                    this.#boxStore.stickyEls.delete( stickyEl );

                    continue;
                }

                if( !el || el.contains( stickyEl ))
                {
                    this.#dirtyEls.add( stickyEl );
                    queuedSticky = true;
                }
            }

            if( queuedSticky ){ this.scheduleIdleWork() }
        }

        this.#lookahead.pushEvent({
            type      : T_SCROLL,
            timestamp : ts,
            scrollX   : sx,
            scrollY   : sy,
            ...( tid !== undefined ? { targetId : tid } : {})
        });
    }

    flushPendingScrollEvents = ( maxTs = Infinity, drop = false ): void =>
    {
        const all = drop || !isFin( maxTs );

        if( all )
        {
            for( const t of this.#scrollTimers.values()){ clearTimeout( t ) }

            this.#scrollTimers.clear();
        }

        if( drop || !this.#hooks.isRecording())
        {
            if( all ){ this.#pendingScroll.clear() }

            return;
        }

        const wall = Date.now();

        for( const [ key, sample ] of fromIter( this.#pendingScroll ))
        {
            if( sample[ 1 ] <= maxTs ){ this.#commitPendingScroll( key, wall ) }
        }
    };

    #headNodeTouchesSheet( node: Node ): boolean
    {
        if( node.nodeType !== 1 )
        {
            return node.parentElement?.tagName.toLowerCase() === 'style';
        }

        const stack: Element[] = [ node as Element ];

        for( let n = 0; stack.length > 0 && n < 32; n++ )
        {
            const cur = stack.pop()!;
            const tag = cur.tagName.toLowerCase();

            if( tag === 'style' ){ return true }

            if( tag === 'link' )
            {
                const rel = ( cur.getAttribute( 'rel' ) ?? '' ).toLowerCase();

                if( rel.split( /\s+/ ).includes( 'stylesheet' )){ return true }
            }

            for( let c = cur.firstElementChild; c; c = c.nextElementSibling ){ stack.push( c ) }
        }

        return false;
    }

    #headRecordsTouchStylesheet( records: MutationRecord[]): boolean
    {
        for( const rec of records )
        {
            if( rec.type === 'attributes' )
            {
                const el  = rec.target as Element;
                const tag = el.tagName?.toLowerCase();

                if( tag === 'style' ){ return true }

                if( tag === 'link' )
                {
                    if( rec.attributeName?.toLowerCase() === 'rel' ){ return true }

                    const rel = ( el.getAttribute( 'rel' ) ?? '' ).toLowerCase();

                    if( rel.split( /\s+/ ).includes( 'stylesheet' )){ return true }
                }

                continue;
            }

            if( rec.type === 'characterData' )
            {
                if( rec.target.parentElement?.tagName.toLowerCase() === 'style' ){ return true }

                continue;
            }

            if( this.#headNodeTouchesSheet( rec.target )){ return true }

            for( const n of rec.addedNodes ){ if( this.#headNodeTouchesSheet( n )){ return true } }

            for( const n of rec.removedNodes ){ if( this.#headNodeTouchesSheet( n )){ return true } }
        }

        return false;
    }

    // Editing-host value with ignored subtrees dropped and masked descendants redacted (textContent would leak both)
    #readEditableText( host: Element ): string
    {
        if( IGNORED_TAGS.has( tagOfEl( host ))){ return '' }

        const parts: string[] = [];
        const maskedByParent  = new Map<Element, boolean>();
        const walker          = document.createTreeWalker( host, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
            acceptNode : ( n ) =>
            {
                if( n.nodeType === 1 && n !== host )
                {
                    const el = n as Element;

                    if( IGNORED_TAGS.has( tagOfEl( el )) || this.#boxStore.isIgnored( el )){ return NodeFilter.FILTER_REJECT }
                }

                return NodeFilter.FILTER_ACCEPT;
            }
        });

        for( let n = walker.nextNode(); n; n = walker.nextNode())
        {
            const p = n.nodeType === 3 ? n.parentElement : null;

            if( !p ){ continue }

            let m = maskedByParent.get( p );

            if( m === undefined )
            {
                m = this.#boxStore.shouldMask( p );
                maskedByParent.set( p, m );
            }

            parts.push( m ? maskText( n.nodeValue ?? '' ) : ( n.nodeValue ?? '' ));
        }

        return parts.join( '' ).replace( /\s+/g, ' ' ).trim();
    }

    #ingestDiscoveredAnimatedAndHovered(
        animEls: Iterable<Element>,
        hoverEls: Iterable<Element>,
        nowTs: number
    ): void
    {
        for( const el of animEls ){ this.#motion.enrollActiveAnimatedElement( el, nowTs ) }

        this.#hover.ingestDiscoveredHovered( hoverEls );
    }

    #applyIncrementalScanResult(
        slices: readonly ScanSliceLike[],
        nowTs: number,
        checkDisconnectedAll: boolean
    ): ReplayPatchEvent | null
    {
        const upsertsById = new Map<number, VisualBox>();
        const removedSet  = new Set<number>();
        const rectsById   = new Map<number, DOMRect>();
        let mountedNew    = false;

        this.#hover.expireHoverSuppress();

        for( const s of slices )
        {
            if( s.measuredRects )
            {
                for( const [ id, r ] of s.measuredRects ){ rectsById.set( id, r ) }
            }

            for( const id of s.removedIds )
            {
                upsertsById.delete( id );
                removedSet.add( id );
            }

            for( const b of s.upserts )
            {
                removedSet.delete( b.id );
                upsertsById.set( b.id, b );
            }
        }

        const { scrollX, scrollY } = readWindowScroll();
        const hadChild             = this.#hadChildList;
        const sweepRemoved         = checkDisconnectedAll || this.#needFullRemovedSweep;

        if( this.#dirtyEls.size === 0 ){ this.#hadChildList = false }

        if( sweepRemoved )
        {
            this.#needFullRemovedSweep = false;
            this.#removedCandidates.clear();

            for( const [ id, el ] of fromIter( this.#boxStore.knownElements ))
            {
                if( !this.#boxStore.isConnectedInRoot( el ))
                {
                    upsertsById.delete( id );

                    if( this.#boxStore.knownBoxes.has( id )){ removedSet.add( id ) }
                    else { this.#boxStore.evictKnownBox( id ) }

                    for( const pid of getPseudoBoxIds( this.#boxStore.scanCtx, id ))
                    {
                        upsertsById.delete( pid );

                        if( this.#boxStore.knownBoxes.has( pid )){ removedSet.add( pid ) }
                    }
                }
            }
        }
        else if( this.#removedCandidates.size > 0 )
        {
            const candidates         = takeAll( this.#removedCandidates );
            const queueIds: number[] = [];
            const seenIds            = new Set<number>();

            for( const el of candidates )
            {
                if( this.#boxStore.isConnectedInRoot( el )){ continue }

                const id = this.#boxStore.peekNodeId( el );

                if( id !== undefined && !seenIds.has( id ))
                {
                    seenIds.add( id );
                    queueIds.push( id );
                }
            }

            for( let qi = 0; qi < queueIds.length; qi++ )
            {
                const id = queueIds[ qi ]!;

                for( const cid of this.#boxStore.scanCtx.retainedChildIdsByParentId.get( id ) ?? [])
                {
                    if( !seenIds.has( cid ))
                    {
                        seenIds.add( cid );
                        queueIds.push( cid );
                    }
                }

                upsertsById.delete( id );

                if( this.#boxStore.knownBoxes.has( id )){ removedSet.add( id ) }
                else { this.#boxStore.evictKnownBox( id ) }

                for( const pid of getPseudoBoxIds( this.#boxStore.scanCtx, id ))
                {
                    upsertsById.delete( pid );

                    if( this.#boxStore.knownBoxes.has( pid )){ removedSet.add( pid ) }
                }
            }
        }

        for( const s of slices )
        {
            this.#ingestDiscoveredAnimatedAndHovered( s.animatedElements, s.hoverTaintedElements, nowTs );
        }

        const prevBoxes                         = new Map<number, VisualBox>();
        const upserts: VisualBox[]              = [];
        const activeUp: VisualBox[]             = [];
        const moves: VisualGeometryUpdate[]     = [];
        const removals: number[]                = [];
        const hidOut: number[]                  = [];
        const shownIds: number[]                = [];
        const scrollResets: ReplayScrollEvent[] = [];

        const hidCache       = new Map<Element, number>();
        const shiftedParents = new Set<number | null>();

        for( const prevId of removedSet )
        {
            const prev = this.#boxStore.knownBoxes.get( prevId );

            if( prev )
            {
                const beforeCount = removals.length + hidOut.length;

                if( this.#boxStore.reconcileUnscannedBox( prevId, nowTs, hidCache, removals, hidOut, rectsById.get( prevId )))
                {
                    this.scheduleIdleWork();
                }

                if( removals.length + hidOut.length > beforeCount && !prev.fixed && !prev.inline && ( prev.w > 0 || prev.h > 0 ))
                {
                    shiftedParents.add( prev.parentId ?? null );
                }
            }
        }

        for( const box of fromIter( upsertsById.values()).sort( byOrder ))
        {
            const el = this.#boxStore.scanCtx.elementById.get( box.id ) ?? this.#boxStore.knownElements.get( box.id );

            if( el )
            {
                const prevEl = this.#boxStore.knownElements.get( box.id );
                this.#boxStore.setKnownElement( box.id, el );

                try
                {
                    this.#boxStore.normalizeBoxGeometry(
                        box,
                        el,
                        scrollX,
                        scrollY,
                        rectsById.get( box.id ),
                        box.parentId !== undefined ? rectsById.get( box.parentId ) : undefined
                    );
                }
                catch
                {
                    if( prevEl ){ this.#boxStore.setKnownElement( box.id, prevEl ) }
                    else { this.#boxStore.knownElements.delete( box.id ) }

                    continue;
                }
            }

            if( this.#motion.hasInFlightMotion( box.id ))
            {
                this.#boxStore.syncScanBox( box );
                this.#boxStore.markBoxVisible( box.id );

                continue;
            }

            this.#motion.pruneExpiredMutation( box.id, nowTs );

            const prev    = this.#boxStore.knownBoxes.get( box.id );
            const wasHid  = this.#boxStore.hiddenIds.has( box.id );
            const wasAnc  = this.#boxStore.ancHiddenIds.has( box.id );
            const realMut = Boolean( el && ( this.#sheetInvalid || this.#mutationStyleEls.has( el ) || this.#hasDirtySubtreeAncestor( el )));

            if( el ){ this.#mutationStyleEls.delete( el ) }

            if( prev && !hadChild ){ box.order = prev.order }

            this.#hover.reconcileBoxHoverOnScan( box, prev, el, realMut );
            this.#boxStore.syncScanBox( box );
            this.#boxStore.markBoxVisible( box.id );

            if( !prev )
            {
                mountedNew = true;

                if( this.#hover.suppressHover && el && safeMatches( el, ':hover' )){ this.#hover.addScrollHoverFirst( box.id ) }

                if( !box.fixed && !box.inline && ( box.w > 0 || box.h > 0 ) && ( realMut || hadChild || Boolean( el && this.#mutatedNodes.has( el ))))
                {
                    shiftedParents.add( box.parentId ?? null );
                }

                upserts.push( box );

                if( hadChild || ( el && this.#mutatedNodes.has( el ))){ activeUp.push( box ) }

                this.#boxStore.saveKnownBox( box, nowTs, false );

                continue;
            }

            const lastScroll = this.#lastScrollByTarget.get( box.id );
            const sx         = box.scrollLeft ?? 0;
            const sy         = box.scrollTop ?? 0;

            // Re-inserting a scroller (itself or via an ancestor move) resets its offset without firing a scroll event
            if( hadChild && lastScroll && ( lastScroll[ 0 ] !== sx || lastScroll[ 1 ] !== sy ))
            {
                this.#lastScrollByTarget.set( box.id, [ sx, sy ]);
                prev.scrollLeft = sx;
                prev.scrollTop  = sy;
                scrollResets.push({ type : T_SCROLL, timestamp : nowTs, scrollX : sx, scrollY : sy, targetId : box.id });
            }

            this.#hover.pruneScrollHoverFirst( el, box.id );

            const visChg  = hasVisualChange( prev, box ) || this.#boxStore.leftOldParent( prev, box, el );
            const geomChg = hasGeomChange( prev, box, hadChild );

            if( !box.fixed && !box.inline && ( wasHid || prev.w !== box.w || prev.h !== box.h ))
            {
                shiftedParents.add( box.parentId ?? null );
            }

            // Also with an upsert: the lookahead trim only treats explicit show/hide ids as visibility barriers
            if( wasHid ){ shownIds.push( box.id ) }

            if( visChg )
            {
                prevBoxes?.set( box.id, prev );
                upserts.push( box );
                activeUp.push( box );
                this.#boxStore.saveKnownBox( box, nowTs, false );
            }
            else
            {
                if( geomChg ){ moves.push( buildMove( box )) }

                if( wasHid || wasAnc || geomChg ){ this.#boxStore.saveKnownBox( box, nowTs, false ) }
            }
        }

        if( shiftedParents.size > 0 && !this.#hooks.isSuppressReads())
        {
            const seen      = new Set<number>();
            const remeasure = ( cid: number ): boolean =>
            {
                if(
                    seen.has( cid )
                    || upsertsById.has( cid )
                    || removedSet.has( cid )
                    || !this.#boxStore.visibleIds.has( cid )
                    || this.#motion.hasInFlightMotion( cid )
                )
                {
                    return false;
                }

                seen.add( cid );
                const cel   = this.#boxStore.knownElements.get( cid );
                const cprev = this.#boxStore.knownBoxes.get( cid );
                const ccomp = cel && cprev && this.#boxStore.isConnectedInRoot( cel ) && !cprev.fixed && !cprev.inline ? readComputed( cel ) : null;

                if( !cprev || !cel || !ccomp || !isVisibleComputed( ccomp )){ return false }

                let g: BoxRect;

                try
                {
                    g = this.#boxStore.measureUntransformedBoxGeometry( cel, ccomp, cprev, cprev );
                }
                catch
                {
                    return false;
                }

                if( g.x === cprev.x && g.y === cprev.y && g.w === cprev.w && g.h === cprev.h ){ return false }

                const moved = { ...cprev, ...g };
                this.#boxStore.saveKnownBox( moved, nowTs );
                moves.push( buildMove( moved ));

                return g.w !== cprev.w || g.h !== cprev.h;
            };

            for( const pk of fromIter( shiftedParents ))
            {
                for( let cur = pk; cur !== null && remeasure( cur ); )
                {
                    const nextKey = this.#boxStore.knownBoxes.get( cur )?.parentId ?? null;
                    shiftedParents.add( nextKey );
                    cur = nextKey;
                }
            }

            for( const pk of shiftedParents )
            {
                for( const cid of this.#boxStore.scanCtx.retainedChildIdsByParentId.get( pk ) ?? []){ remeasure( cid ) }
            }
        }

        for( const ev of scrollResets ){ this.#lookahead.pushEvent( ev ) }

        const patch: ReplayPatchEvent =
        {
            ...makePatch( nowTs, upserts, moves, removals ),
            ...( hidOut.length > 0 ? { hiddenIds : hidOut } : {}),
            ...( shownIds.length > 0 ? { shownIds : shownIds } : {})
        };

        if( isEmptyPatch( patch )){ return null }

        this.#flawDetector.notifyPatch( patch, {
            previousBoxes : prevBoxes,
            resolveStyle  : this.#boxStore.resolveStyle
        });

        this.#lookahead.pushEvent( patch, activeUp.length === upserts.length ? undefined : { ...patch, upserts : activeUp });

        // A stationary pointer never fires mouseover for elements mounted underneath it
        if( mountedNew ){ this.#hover.reevalPointerHover() }

        return patch;
    }

    hasNonLoopIdleWork(): boolean
    {
        return Boolean(
            this.#dirtyEls.size
            || this.#needsSweep
            || this.#needFullRemovedSweep
            || this.#removedCandidates.size > 0
            || this.#dispatcher.needsPostTruncKf
            || this.#boxStore.rootStyleDirty
            || this.#motion.hasPendingWork()
            || this.#hover.hasPendingWork()
            || this.#pendingLeadDormancy.size
            || this.#nestedLeadProbe.size
        );
    }

    #drainDeferredQueues( nowTs: number, sampleAnims: boolean ): void
    {
        const backpressured = this.#isUnderLongTaskBackpressure();

        if( this.#hover.expireHoverSuppress()){ this.#hover.reevalPointerHover() }

        this.#motion.drainQueues( nowTs, sampleAnims, backpressured );
        this.#hover.drainHoverQueues( nowTs, backpressured );
    }

    #hasScrollHydrationWork(): boolean
    {
        return Boolean(
            this.#dirtyEls.size
            || this.#boxStore.scanCtx.pendingExpandElements.size
            || this.#needsSweep
            || this.#pendingLeadDormancy.size
            || this.#nestedLeadProbe.size
        );
    }

    scheduleIdleWork = (): void =>
    {
        if( !this.#hooks.isRecording() || ( this.#isScrolling && !this.#hasScrollHydrationWork())){ return }

        if( this.#cancelIdle ){ return }

        const runSlice = ( deadline?: IdleDeadline ): void =>
        {
            this.#cancelIdle = null;

            if( this.#hooks.isRecording() && ( !this.#isScrolling || this.#hasScrollHydrationWork()))
            {
                const scrolling = this.#isScrolling;
                const capBudget = this.#isUnderLongTaskBackpressure()
                    ? max( 1, min( 1.5, this.#idleSliceBudgetMs ))
                    : ( scrolling ? max( 1, min( 2, this.#idleSliceBudgetMs )) : this.#idleSliceBudgetMs );
                this.runDirtyPass(
                    this.#dispatcher.now(),
                    deadline ? max( 1, min( capBudget, deadline.timeRemaining() || capBudget )) : capBudget,
                    Infinity,
                    !scrolling
                );
            }
        };

        if( typeof window.requestIdleCallback === 'function' )
        {
            // Always bounded: a busy main thread must not starve short-lived DOM (menus, toasts) until after it unmounts
            const id         = window.requestIdleCallback( runSlice, { timeout : DEFAULT_IDLE_CALLBACK_TIMEOUT_MS });
            this.#cancelIdle = () => window.cancelIdleCallback?.( id );
        }
        else
        {
            const t          = setTimeout(() => runSlice(), min( 50, this.#options.mutationThrottleMs ?? 80 ));
            this.#cancelIdle = () => clearTimeout( t );
        }
    };

    pushRootCarrier( ts: number ): void
    {
        const rs = this.#boxStore.rootStyle;
        this.#lookahead.pushEvent({ type : T_RESIZE, timestamp : ts, ...readViewportSize(), ...( rs ? { rootStyle : { ...rs } } : {}) });
    }

    runDirtyPass(
        nowTs: number,
        budgetMs: number,
        maxNodes = Infinity,
        sampleAnims = true,
        forceSweep = false,
        healFirst = true
    ): ReplayPatchEvent | null
    {
        if( healFirst && this.#dispatcher.tryHealPostTruncation())
        {
            if( !forceSweep && this.hasNonLoopIdleWork()){ this.scheduleIdleWork() }

            return null;
        }

        this.#drainPendingObservers( true );
        this.#drainLeadQueues( nowTs );

        const root = this.#boxStore.root;

        if(
            this.#boxStore.rootStyleDirty
            || ( root && this.#dirtyEls.has( root ))
            || this.#dirtyEls.has( document.documentElement )
            || ( document.body && this.#dirtyEls.has( document.body ))
        )
        {
            this.#boxStore.rootStyleDirty = false;

            if( this.#boxStore.refreshRootStyle( nowTs ))
            {
                this.markStylesheetInvalidated();

                // A frame with no other events is never dispatched: the resize carrier also places the change at its real time
                this.pushRootCarrier( nowTs );
            }
        }

        this.#drainDeferredQueues( nowTs, sampleAnims );
        this.#subtreeInvalidatedEls = new WeakSet();

        if( forceSweep || this.#needsSweep )
        {
            this.#needsSweep = false;

            if( root )
            {
                this.#dirtyEls.add( root );
                this.#boxStore.scanCtx.pendingExpandElements.add( root );
            }

            for( const el of this.#boxStore.knownElements.values())
            {
                if( !this.#motion.hasInFlightMotion( this.#boxStore.peekNodeId( el ) ?? -1 )){ this.#dirtyEls.add( el ) }
            }
        }

        let patch: ReplayPatchEvent | null = null;

        if(( forceSweep || this.#dirtyEls.size > 0 || this.#needFullRemovedSweep || this.#removedCandidates.size > 0 ) && !this.#dispatcher.tryHealPostTruncation())
        {
            this.#boxStore.refreshScanOptions();
            const startMs                 = performance.now();
            const slices: ScanSliceLike[] = [];
            let processed                 = 0;

            while( this.#dirtyEls.size > 0 )
            {
                const elapsed = performance.now() - startMs;

                if( processed >= maxNodes || ( processed > 0 && elapsed >= budgetMs )){ break }

                const remBudget = isFin( budgetMs ) ? max( 0.25, budgetMs - elapsed ) : Infinity;
                const remNodes  = isFin( maxNodes ) ? max( 1, maxNodes - processed ) : Infinity;

                try
                {
                    let checks    = -1;
                    const partial = scanDirtySlice(
                        this.#dirtyEls,
                        this.#boxStore.scanCtx,
                        remBudget,
                        () => ( ++checks >= remNodes ? Infinity : performance.now())
                    );
                    processed += max( 1, partial.processedNodes );
                    slices.push( partial );

                    if( partial.processedNodes === 0 ){ break }
                }
                catch
                {
                    processed += 1;

                    break;
                }
            }

            if( !this.#boxStore.rootStyle && this.#boxStore.scanCtx.rootStyleInitialized && hasStyleKeys( this.#boxStore.scanCtx.rootStyle ))
            {
                this.#boxStore.adoptRootStyle( this.#boxStore.scanCtx.rootStyle );
            }

            patch = this.#applyIncrementalScanResult( slices, nowTs, forceSweep );
            this.#clearStyleFlags( true );
        }

        if( !forceSweep && this.hasNonLoopIdleWork()){ this.scheduleIdleWork() }

        return patch;
    }

    scheduleMicroCheckpoint( target: Element | null, focusOnly: boolean, keepStamp = false ): void
    {
        if( !this.#hooks.isRecording()){ return }

        if( target )
        {
            this.#microTargets.add( target );

            if( !focusOnly || ( target.isConnected && !this.#boxStore.scanCtx.visitedElements.has( target ))){ this.#microFocusOnly = false }
        }
        else if( keepStamp )
        {
            this.#microFocusOnly = focusOnly;
        }
        else
        {
            this.#microFocusOnly = false;
        }

        if( this.#cancelMicro ){ return }

        if( !keepStamp )
        {
            this.#microOriginTs = this.#dispatcher.now();
            this.#microSpills   = 0;
        }

        const token = ++this.#microToken;
        const fire  = (): void =>
        {
            if( token !== this.#microToken ){ return }

            this.#microToken += 1;
            this.#clearMicro( false );

            if( !this.#hooks.isRecording()){ return }

            this.#drainPendingObservers( false );

            const root       = this.#boxStore.root;
            const seeds      = new Set<Element>( this.#microTargets.size > 0 ? this.#microTargets : ( root ? [ root ] : []));
            const fOnly      = this.#microFocusOnly;
            const spillCount = this.#microSpills;
            this.#clearMicro();

            if( this.#dispatcher.tryHealPostTruncation()){ return }

            const nowTs         = this.#dispatcher.now();
            const floorTs       = max( 0, this.#lookahead.lastResetSnapTs );
            const stampTs       = max( floorTs, nowTs - this.#microOriginTs > MAX_MICRO_STAMP_AGE_MS ? nowTs : this.#microOriginTs );
            this.#microOriginTs = stampTs;

            this.#drainDeferredQueues( stampTs, false );
            this.#subtreeInvalidatedEls = new WeakSet();
            let spilled                 = false;
            const canKeepSpilling       = spillCount < MAX_MICRO_SPILL_SLICES && ( nowTs - stampTs ) < MAX_MICRO_STAMP_AGE_MS;

            if( !fOnly )
            {
                for( const el of this.#dirtyEls )
                {
                    if( seeds.size >= DEFAULT_MICRO_CHECKPOINT_MAX_NODES )
                    {
                        if( canKeepSpilling )
                        {
                            this.#microTargets.add( el );
                            spilled = true;
                            continue;
                        }

                        break;
                    }

                    seeds.add( el );
                }
            }

            this.#boxStore.refreshScanOptions();

            try
            {
                const res = scanMicroCheckpoint(
                    seeds,
                    this.#boxStore.scanCtx,
                    fOnly ? min( DEFAULT_MICRO_CHECKPOINT_MAX_NODES, seeds.size ) : undefined,
                    DEFAULT_IDLE_SLICE_BUDGET_MS
                );

                const overflow = new Set<Element>( res.overflowElements );

                for( const el of seeds )
                {
                    if( res.remainingNodes === 0 || !overflow.has( el )){ this.#dirtyEls.delete( el ) }
                }

                for( const el of res.overflowElements )
                {
                    if( !this.#boxStore.isConnectedInRoot( el )){ continue }

                    if( canKeepSpilling )
                    {
                        this.#microTargets.add( el );
                        spilled = true;
                    }
                    else
                    {
                        this.#dirtyEls.add( el );
                    }
                }

                // The slice budget stays, but every slice of this insert keeps the mutation's timestamp within the micro window
                this.#applyIncrementalScanResult([ res ], stampTs, false );
                this.#clearStyleFlags( true );

                if( spilled )
                {
                    this.#microSpills = spillCount + 1;
                    this.scheduleMicroCheckpoint( null, fOnly, true );
                }
                else if( this.hasNonLoopIdleWork()){ this.scheduleIdleWork() }
            }
            catch
            {
                if( this.hasNonLoopIdleWork() || this.#motion.hasActiveAnims ){ this.scheduleIdleWork() }
            }
        };
        let postPaintId: ReturnType<typeof setTimeout> | undefined;
        const fbId  = setTimeout( fire, keepStamp ? 16 : DEFAULT_MICRO_CHECKPOINT_DEADLINE_MS );
        const rafId = keepStamp ? undefined : window.requestAnimationFrame?.(() =>
        {
            if( token !== this.#microToken ){ return }

            if( typeof setTimeout === 'function' )
            {
                clearTimeout( fbId );
                postPaintId = setTimeout( fire, 0 );
            }
            else
            {
                fire();
            }
        });

        this.#cancelMicro = () =>
        {
            if( this.#microToken === token ){ this.#microToken += 1 }

            clearTimeout( fbId );

            if( postPaintId !== undefined ){ clearTimeout( postPaintId ) }

            if( rafId !== undefined ){ window.cancelAnimationFrame?.( rafId ) }
        };
    }

    #handleResizeEntries = ( entries: ResizeObserverEntry[]): void =>
    {
        if( !this.#hooks.isRecording()){ return }

        if( entries.length === 0 )
        {
            this.#needsSweep = true;
            this.scheduleIdleWork();

            return;
        }

        let schedule = false;
        const root   = this.#boxStore.root;

        for( const entry of entries )
        {
            const el = entry.target;
            const id = this.#boxStore.peekNodeId( el );
            const kb = id !== undefined ? this.#boxStore.knownBoxes.get( id ) : undefined;

            if( !this.#boxStore.isConnectedInRoot( el )){ continue }

            const size = entry.borderBoxSize?.[ 0 ];
            const w    = size ? size.inlineSize : entry.contentRect?.width;
            const h    = size ? size.blockSize : entry.contentRect?.height;

            if( !kb && el === root )
            {
                const prev = this.#lastRootSize;
                w !== undefined && h !== undefined && ( this.#lastRootSize = [ w, h ]);

                if( prev && w !== undefined && h !== undefined && ( abs( prev[ 0 ] - w ) > 1 || abs( prev[ 1 ] - h ) > 1 ))
                {
                    for( const sid of this.#boxStore.scanCtx.retainedChildIdsByParentId.get( null ) ?? [])
                    {
                        const sEl = this.#boxStore.visibleIds.has( sid ) ? this.#boxStore.knownElements.get( sid ) : undefined;

                        if( sEl ){ this.#dirtyEls.add( sEl ) }
                    }

                    schedule = true;
                }

                continue;
            }

            if( kb && w !== undefined && h !== undefined && abs( kb.w - w ) <= 1 && abs( kb.h - h ) <= 1 ){ continue }

            this.markElementStyleDirty( el, false );

            if( el.firstElementChild ){ this.#dirtySubtrees.add( el ) }

            schedule = true;

            if( !kb ){ continue }

            const pEl = kb.parentId !== undefined ? this.#boxStore.knownElements.get( kb.parentId ) : undefined;

            if( pEl ){ this.#dirtyEls.add( pEl ) }

            for( const sid of this.#boxStore.scanCtx.retainedChildIdsByParentId.get( kb.parentId ?? null ) ?? [])
            {
                const sEl = sid !== id ? this.#boxStore.knownElements.get( sid ) : undefined;

                if( sEl ){ this.#dirtyEls.add( sEl ) }
            }
        }

        if( schedule ){ this.scheduleIdleWork() }
    };

    // Idle-only: nested lead dormancy decisions and child probes of scrolled containers read layout here, never in callbacks
    #drainLeadQueues( nowTs: number ): void
    {
        if( this.#hooks.isSuppressReads() || ( this.#pendingLeadDormancy.size === 0 && this.#nestedLeadProbe.size === 0 )){ return }

        const startMs                          = performance.now();
        const scrollerRects: ScrollerRectCache = new Map();
        const vw                               = window.innerWidth || 0;
        const vh                               = window.innerHeight || 0;
        const evicted: number[]                = [];
        const marginY                          = this.#boxStore.viewportMarginPx;
        const marginX                          = this.#boxStore.viewportMarginXPx;

        // The IO will not fire again for an already-outside element: re-check held boxes whenever their scroller moves
        for( const el of fromIter( this.#nestedLeadHeld ))
        {
            if( ( performance.now() - startMs ) >= 4 ){ break }

            if( !el.isConnected )
            {
                this.#nestedLeadHeld.delete( el );

                continue;
            }

            for( const container of this.#nestedLeadProbe )
            {
                if( container.contains( el ))
                {
                    this.#pendingLeadDormancy.add( el );

                    break;
                }
            }
        }

        for( const el of this.#pendingLeadDormancy )
        {
            if( ( performance.now() - startMs ) >= 4 ){ break }

            this.#pendingLeadDormancy.delete( el );
            const id = this.#boxStore.peekNodeId( el );
            this.#nestedLeadHeld.delete( el );

            if(
                id === undefined
                || !el.isConnected
                || !this.#boxStore.visibleIds.has( id )
                || this.#boxStore.hiddenIds.has( id )
                || this.#boxStore.ancHiddenIds.has( id )
                || this.#boxStore.dormantIds.has( id )
            )
            {
                continue;
            }

            // Raw rect may sit on screen while the scroller clips it (that is why the IO reported it outside): only the scroller lead counts
            if( this.#isInNestedLead( el, vw, vh, marginX, marginY, scrollerRects ))
            {
                this.#nestedLeadHeld.add( el );

                continue;
            }

            this.#boxStore.visibleIds.delete( id );

            if( this.#boxStore.transitionBoxToDormant( id, evicted )){ this.scheduleIdleWork() }
        }

        for( const container of this.#nestedLeadProbe )
        {
            if( ( performance.now() - startMs ) >= 4 ){ break }

            this.#nestedLeadProbe.delete( container );

            if( !container.isConnected ){ continue }

            const cr     = container.getBoundingClientRect();
            let count    = 0;
            const inLead = ( r: DOMRect ): boolean =>
                r.width > 0 && r.height > 0
                && r.bottom >= cr.top - marginY && r.top <= cr.bottom + marginY
                && r.right >= cr.left - marginX && r.left <= cr.right + marginX;
            const queueUnhydrated = ( el: Element ): void =>
            {
                if( this.#boxStore.isHydrated( el ) || this.#boxStore.isIgnored( el )){ return }

                const r = el.getBoundingClientRect();

                if( !inLead( r )){ return }

                this.#dirtyEls.add( el );
                this.#boxStore.scanCtx.pendingExpandElements.add( el );
            };

            // Hydrated nodes are wrappers the list already captured. Keep walking those, a few levels down,
            // until an unhydrated row that just entered this scroller's lead.
            const probeWrapped = ( el: Element, depth: number ): void =>
            {
                if( count >= NESTED_LEAD_PROBE_MAX_CHILDREN ){ return }

                count += 1;
                const wrapped = this.#boxStore.isHydrated( el ) && !this.#boxStore.isIgnored( el );
                queueUnhydrated( el );

                if( !wrapped || depth >= 4 ){ return }

                for( const child of el.children )
                {
                    if( count >= NESTED_LEAD_PROBE_MAX_CHILDREN ){ break }

                    probeWrapped( child, depth + 1 );
                }
            };

            for( const child of container.children )
            {
                if( count >= NESTED_LEAD_PROBE_MAX_CHILDREN ){ break }

                probeWrapped( child, 1 );
            }
        }

        if( evicted.length > 0 ){ this.#lookahead.pushEvent( makePatch( nowTs, [], [], evicted )) }
    }

    #isInNestedLead(
        el: Element,
        vw: number,
        vh: number,
        marginX: number,
        marginY: number,
        scrollerRects: ScrollerRectCache
    ): boolean
    {
        return isInScrollableAncestorLead( el, el.getBoundingClientRect(), vw, vh, marginX, marginY, undefined, scrollerRects );
    }

    #handleIntersectionEntries = ( entries: IntersectionObserverEntry[]): void =>
    {
        if( !this.#hooks.isRecording()){ return }

        let schedule     = false;
        const leavingIds = new Set<number>();

        for( const entry of entries )
        {
            const eid = this.#boxStore.peekNodeId( entry.target );

            if( eid !== undefined )
            {
                if( entry.isIntersecting ){ leavingIds.delete( eid ) }
                else { leavingIds.add( eid ) }
            }
        }

        for( const entry of entries )
        {
            const target = entry.target;
            const id     = this.#boxStore.peekNodeId( target );

            if( !entry.isIntersecting )
            {
                if(
                    id !== undefined
                    && this.#boxStore.visibleIds.has( id )
                    && !this.#boxStore.hiddenIds.has( id )
                    && !this.#boxStore.ancHiddenIds.has( id )
                    && !this.#boxStore.dormantIds.has( id )
                    && !this.#motion.hasInFlightMotion( id )
                )
                {
                    let hasVisibleChild = false;

                    for( const cid of this.#boxStore.scanCtx.retainedChildIdsByParentId.get( id ) ?? [])
                    {
                        if(
                            !this.#boxStore.scanCtx.pseudoHostById.has( cid )
                            && this.#boxStore.visibleIds.has( cid )
                            && !leavingIds.has( cid )
                        )
                        {
                            hasVisibleChild = true;

                            break;
                        }
                    }

                    if( hasVisibleChild ){ continue }

                    // Document IO clips at nested scrollers with 0px margin: let the idle slice decide against the scroller's lead band
                    if( this.#boxStore.hasScrollableKnownAncestor( target ))
                    {
                        this.#pendingLeadDormancy.add( target );
                        schedule = true;

                        continue;
                    }

                    this.#boxStore.visibleIds.delete( id );
                    const evicted: number[] = [];

                    if( this.#boxStore.transitionBoxToDormant( id, evicted )){ schedule = true }

                    if( evicted.length > 0 ){ this.#lookahead.pushEvent( makePatch( this.#dispatcher.now(), [], [], evicted )) }
                }

                continue;
            }

            this.#pendingLeadDormancy.delete( target );
            this.#nestedLeadHeld.delete( target );

            if( !this.#boxStore.inRoot( target )){ continue }

            const wasDormant = id !== undefined && this.#boxStore.dormantIds.delete( id );

            if( this.#boxStore.isHydrated( target ) && !this.isElementStyleDirty( target ))
            {
                if(
                    id !== undefined
                    && ( wasDormant || this.#boxStore.knownBoxes.has( id ))
                    && !this.#boxStore.hiddenIds.has( id )
                    && !this.#boxStore.ancHiddenIds.has( id )
                )
                {
                    this.#boxStore.visibleIds.add( id );

                    continue;
                }

                if( !wasDormant ){ continue }
            }

            if( id !== undefined ){ this.#boxStore.leadWakeTs.set( id, this.#dispatcher.now()) }

            this.#dirtyEls.add( target );
            this.#boxStore.scanCtx.pendingExpandElements.add( target );
            schedule = true;
        }

        if( this.#boxStore.leadWakeTs.size > 1024 )
        {
            const cutoff = this.#dispatcher.now() - max( this.#scrollThrottleMs + DEFAULT_IDLE_CALLBACK_TIMEOUT_MS, 350 );

            for( const [ wid, wts ] of this.#boxStore.leadWakeTs )
            {
                if( wts < cutoff ){ this.#boxStore.leadWakeTs.delete( wid ) }
            }
        }

        if( schedule ){ this.scheduleIdleWork() }
    };

    #drainPendingObservers( includeIo: boolean ): void
    {
        if( this.#headMutationObserver )
        {
            const headRecs = this.#headMutationObserver.takeRecords();

            if( headRecs.length > 0 && this.#headRecordsTouchStylesheet( headRecs ))
            {
                this.markStylesheetInvalidated();
            }
        }

        if( this.#pageMutationObserver && this.#pageMutationObserver.takeRecords().length > 0 )
        {
            this.#boxStore.rootStyleDirty = true;
            this.markStylesheetInvalidated();
        }

        if( this.#mutationObserver )
        {
            const recs = this.#mutationObserver.takeRecords();

            if( recs.length > 0 ){ this.#handleRootMutations( recs ) }
        }

        if( this.#shadowMutationObserver )
        {
            const sRecs = this.#shadowMutationObserver.takeRecords();

            if( sRecs.length > 0 ){ this.#handleRootMutations( sRecs ) }
        }

        if( includeIo && this.#intersectionObserver )
        {
            const io = this.#intersectionObserver.takeRecords();

            if( io.length > 0 ){ this.#handleIntersectionEntries( io ) }
        }
    }

    #handleRootMutations = ( records: MutationRecord[]): void =>
    {
        if( !this.#hooks.isRecording()){ return }

        const nowTs                                 = this.#dispatcher.now();
        let dirty                                   = false;
        let microAdds                               = 0;
        let removedMicroTarget: Element | null      = null;
        const root                                  = this.#boxStore.root;
        const sameTurn: Array<[ Element, Element ]> = [];
        const expandSub                         = ( el: Element ): void =>
        {
            this.#dirtySubtrees.add( el );
            this.#boxStore.scanCtx.pendingExpandElements.add( el );
        };
        const walkSubtree = ( startEl: Element, limit: number, visit: ( el: Element ) => boolean | void ): boolean =>
        {
            const stack = [ startEl ];

            for( let n = 0; stack.length > 0 && n < limit; n++ )
            {
                const cur = stack.pop()!;

                if( visit( cur )){ return true }

                for( const c of childElementsOf( cur )){ stack.push( c ) }
            }

            return false;
        };

        const isSheetNode = ( node: Node ): boolean =>
            node.nodeType !== 1
                ? node.parentElement?.tagName.toLowerCase() === 'style'
                : walkSubtree( node as Element, 32, ( cur ) => /^(?:style|link)$/i.test( cur.tagName ));
        const listTouchesSheet = ( nodes: NodeList ): boolean => fromIter( nodes ).some( isSheetNode );

        for( const rec of records )
        {
            const isTargetEl = rec.target.nodeType === 1;
            const targetEl   = isTargetEl
                ? ( rec.target as Element )
                : ( typeof ShadowRoot !== 'undefined' && rec.target instanceof ShadowRoot ? rec.target.host : rec.target.parentElement );

            if(
                rec.type === 'attributes'
                && isTargetEl
                && targetEl
                && rec.attributeName?.toLowerCase() === 'type'
                && targetEl.tagName.toLowerCase() === 'input'
                && ( isPasswordType( rec.oldValue ) || isPasswordInput( targetEl ))
            )
            {
                this.#boxStore.addEverPasswordNodeId( this.#boxStore.getNodeId( targetEl ));
            }

            if( this.#boxStore.isIgnored( targetEl ))
            {
                if(
                    rec.type === 'attributes'
                    && isTargetEl
                    && targetEl
                    && root
                    && isInRootOrShadow( root, targetEl )
                    && (
                        this.#boxStore.scanCtx.visitedElements.has( targetEl )
                        || ( this.#boxStore.peekNodeId( targetEl ) !== undefined && this.#boxStore.knownBoxes.has( this.#boxStore.peekNodeId( targetEl )! ))
                    )
                )
                {
                    this.#boxStore.scanCtx.visitedElements.delete( targetEl );
                    this.#dirtyEls.add( targetEl );
                    dirty = true;
                }

                continue;
            }

            if(
                !this.#sheetInvalid && (
                    rec.type === 'attributes'
                        ? /^(?:style|link)$/i.test( targetEl?.tagName ?? '' )
                        : ( isSheetNode( rec.target ) || listTouchesSheet( rec.addedNodes ) || listTouchesSheet( rec.removedNodes ))
                )
            )
            {
                this.markStylesheetInvalidated();
                dirty = true;
            }

            const targetInRoot = Boolean( targetEl && root && isInRootOrShadow( root, targetEl ));
            const dirtyTarget  = (): void =>
            {
                if( targetInRoot && targetEl )
                {
                    this.markElementStyleDirty( targetEl );
                    dirty = true;
                }
            };

            if( rec.type === 'childList' )
            {
                this.#hadChildList = true;

                if( rec.removedNodes.length > 0 )
                {
                    let anyElRemoved = false;

                    for( const rem of rec.removedNodes )
                    {
                        if( rem.nodeType === 1 )
                        {
                            anyElRemoved = true;
                            const remEl  = rem as Element;

                            if( !removedMicroTarget && !remEl.isConnected ){ removedMicroTarget = remEl }

                            if( !this.#needFullRemovedSweep )
                            {
                                const stack = [ remEl ];
                                let cnt     = 0;

                                while( stack.length > 0 )
                                {
                                    const cur = stack.pop()!;

                                    if( ++cnt > 256 )
                                    {
                                        this.#needFullRemovedSweep = true;

                                        break;
                                    }

                                    if( this.#boxStore.hasNodeId( cur ))
                                    {
                                        this.#removedCandidates.add( cur );

                                        if( !cur.isConnected ){ removedMicroTarget = cur }
                                    }

                                    for( const c of childElementsOf( cur )){ stack.push( c ) }
                                }
                            }
                        }
                    }

                    if( anyElRemoved ){ dirty = true }

                    dirtyTarget();
                }

                for( const added of rec.addedNodes )
                {
                    if( added.nodeType === 1 )
                    {
                        const el = added as Element;
                        this.#boxStore.markPasswordInputsInSubtree( el );

                        if( this.#boxStore.isIgnored( el )){ continue }

                        walkSubtree( el, 128, ( c ) => { this.observeElementHostRoots( c ) });
                        this.#mutatedNodes.add( el );
                        this.#boxStore.unhydrateElement( el );
                        this.observeIntersection( el );
                        this.#dirtyEls.add( el );
                        this.#dirtySvgHost( el );
                        expandSub( el );
                        dirty = true;

                        // Short-lived DOM (menus, toasts, tooltips) may unmount before an idle slice runs: give the added root a fast scan.
                        // A node added and removed in the same turn is already disconnected here, so it never had a layout read.
                        if( el.isConnected && microAdds < MICRO_ADD_CAP && targetInRoot )
                        {
                            microAdds += 1;
                            this.scheduleMicroCheckpoint( el, false );
                        }
                        else if( !el.isConnected && targetInRoot && targetEl )
                        {
                            sameTurn.push([ el, targetEl ]);
                        }
                    }
                    else
                    {
                        this.#mutatedNodes.add( added );
                        dirtyTarget();
                    }
                }
            }
            else if( rec.type === 'characterData' )
            {
                this.#mutatedNodes.add( rec.target );
                dirtyTarget();
            }
            else if( rec.type === 'attributes' && isTargetEl && targetInRoot && targetEl )
            {
                const inFlightStyle = rec.attributeName === 'style'
                    && this.#motion.hasInFlightMotion( this.#boxStore.peekNodeId( targetEl ) ?? -1 )
                    && isPureMotionStyleDiff( rec.oldValue, targetEl.getAttribute( 'style' ));
                this.markElementStyleDirty( targetEl );

                if( targetEl.firstElementChild && !inFlightStyle )
                {
                    expandSub( targetEl );

                    if( !this.#subtreeInvalidatedEls.has( targetEl ))
                    {
                        this.#subtreeInvalidatedEls.add( targetEl );
                        walkSubtree( targetEl, 512, ( cur ) =>
                        {
                            this.#boxStore.unhydrateElement( cur );
                            const cid = this.#boxStore.peekNodeId( cur );

                            if( cid !== undefined ){ this.#boxStore.inheritedCache.delete( cid ) }
                        });
                    }
                }

                if( ( rec.attributeName === 'style' || rec.attributeName === 'class' ) && !this.#boxStore.isNoAnim( targetEl ))
                {
                    this.#motion.onStyleOrClassMutation( targetEl, nowTs );
                    this.#styleWriteTs.set( targetEl, nowTs );
                }

                dirty = true;
            }
        }

        if( sameTurn.length > 0 )
        {
            const upserts: VisualBox[] = [];
            const ids: number[]        = [];

            for( const pair of sameTurn )
            {
                const el     = pair[ 0 ];
                const parent = pair[ 1 ];

                if( this.#boxStore.isIgnored( el ) || this.#boxStore.isIgnored( parent )){ continue }

                const pid       = this.#boxStore.peekNodeId( parent );
                const parentBox = pid !== undefined ? this.#boxStore.knownBoxes.get( pid ) : undefined;

                if( !parentBox ){ continue }

                const id  = this.#boxStore.getNodeId( el );
                const raw = this.#readEditableText( el ).slice( 0, 240 );
                const box: VisualBox =
                {
                    id       : id,
                    tag      : tagOfEl( el ),
                    parentId : parentBox.id,
                    x        : 0,
                    y        : 0,
                    w        : parentBox.w,
                    h        : min( parentBox.h, 48 ),
                    styleId  : parentBox.styleId,
                    order    : parentBox.order + 0.001
                };

                if( raw ){ box.text = this.#boxStore.shouldMask( el ) || this.#boxStore.shouldMask( parent ) ? maskText( raw ) : raw }

                upserts.push( box );
                ids.push( id );
            }

            if( upserts.length > 0 )
            {
                this.#lookahead.pushEvent( makePatch( nowTs, upserts ));
                const doomed = ids.slice();
                const t      = setTimeout(() =>
                {
                    this.#sameTurnTimers.delete( t );

                    if( !this.#hooks.isRecording()){ return }

                    this.#lookahead.pushEvent( makePatch( this.#dispatcher.now(), [], [], doomed ));
                }, 16 );
                this.#sameTurnTimers.add( t );
            }
        }

        if( removedMicroTarget && ( this.#needFullRemovedSweep || this.#removedCandidates.size > 0 ))
        {
            this.scheduleMicroCheckpoint( removedMicroTarget, true );
        }

        if( dirty ){ this.scheduleIdleWork() }
    };

    drainBoundedDirtyAndForceSettle = ( nowTs: number, flushScroll: boolean, finalSettle = false ): void =>
    {
        if( this.#hooks.isDrainingDirty()){ return }

        this.#hooks.setDrainingDirty( true );

        try
        {
            if( this.#hooks.isRecording() && !this.#hooks.isSuppressReads())
            {
                this.flushResizeSweep();
                this.#drainPendingObservers( true );

                if( this.#microTargets.size > 0 )
                {
                    for( const t of this.#microTargets )
                    {
                        this.#dirtyEls.add( t );

                        if( !this.#microFocusOnly ){ this.#boxStore.scanCtx.pendingExpandElements.add( t ) }
                    }

                    this.#clearMicro();
                }

                this.runDirtyPass( nowTs, 16, 256, true, false, false );
            }

            // Flush scroll after lead dirty so PATCH upserts can land at/before SCROLL timestamps
            if( flushScroll ){ this.flushPendingScrollEvents() }

            if( !this.#hooks.isSuppressReads()){ this.#motion.settleCompactor( nowTs, finalSettle || !this.#hooks.isRecording()) }

            this.#lookahead.settleLookaheadUpTo( nowTs, true );
        }
        finally
        {
            this.#hooks.setDrainingDirty( false );
        }
    };

    prepareSnapshot(): SnapshotPrep
    {
        const nowTs = this.#dispatcher.now();

        this.flushResizeSweep();
        this.flushPendingScrollEvents( Infinity, true );
        this.#clearMicro();
        this.#drainPendingObservers( false );

        if( !this.#hooks.isSuppressReads()){ this.#motion.settleCompactor( nowTs, false ) }

        this.#lookahead.settleLookaheadUpTo( nowTs );

        if( this.#dispatcher.needsPostTruncKf )
        {
            this.#dispatcher.needsPostTruncKf = false;
            this.#boxStore.clearForPostTruncation();
        }

        const preserveDormant = this.#boxStore.knownBoxes.size > 0;
        const prevInh         = preserveDormant ? new Map( this.#boxStore.scanCtx.inheritedByBoxId ) : null;
        this.#boxStore.rootStyleDirty = false;
        const rootChanged     = Boolean( this.#boxStore.rootStyle ) && this.#boxStore.refreshRootStyle( nowTs );
        const geom            = this.#boxStore.refreshScanOptions();
        this.#boxStore.refreshRoot();
        this.#boxStore.syncScanRoot();

        return {
            nowTs           : nowTs,
            preserveDormant : preserveDormant,
            prevInh         : prevInh,
            rootChanged     : rootChanged,
            geom            : geom
        };
    }

    commitScannedViewport(
        prep: SnapshotPrep,
        scanned: ReturnType<typeof scanViewport>
    ): ReplaySnapshotEvent
    {
        const { nowTs, preserveDormant, prevInh, rootChanged, geom } = prep;

        clearCols([ this.#dirtyEls, this.#dirtyStyleEls ]);
        this.#clearStyleFlags();
        this.#subtreeInvalidatedEls = new WeakSet();

        if( !this.#boxStore.rootStyle && hasStyleKeys( scanned.rootStyle )){ this.#boxStore.adoptRootStyle( scanned.rootStyle ) }

        this.#hover.pruneDisconnectedTainted();

        for( const sEl of fromIter( this.#boxStore.stickyEls ))
        {
            if( !this.#boxStore.isConnectedInRoot( sEl ) || this.#boxStore.isIgnored( sEl )){ this.#boxStore.stickyEls.delete( sEl ) }
        }

        const prevEls   = new Map( this.#boxStore.knownElements );
        const motionIds = this.#motion.collectSnapshotMotionIds();
        this.#motion.finalizeDisconnectedSnapshotMotion( motionIds, scanned.elementById, prevEls, nowTs );

        const removals: number[]       = [];
        const newlyHidden: VisualBox[] = [];
        const skippedIds               = new Set<number>();
        const pseudoHostById           = this.#boxStore.scanCtx.pseudoHostById;

        for( const [ bid, bel ] of scanned.elementById )
        {
            if( !this.#boxStore.isConnectedInRoot( bel )){ skippedIds.add( bid ) }
        }

        if( skippedIds.size > 0 )
        {
            for( const [ pid, hostId ] of pseudoHostById )
            {
                if( skippedIds.has( hostId )){ skippedIds.add( pid ) }
            }
        }

        const liveBoxes = skippedIds.size > 0
            ? scanned.boxes.filter(( box ) =>
            {
                if(
                    skippedIds.has( box.id )
                    || ( box.parentId !== undefined && skippedIds.has( box.parentId ))
                    || skippedIds.has( pseudoHostById.get( box.id ) ?? -1 )
                )
                {
                    skippedIds.add( box.id );

                    return false;
                }

                return true;
            })
            : scanned.boxes;

        if( preserveDormant )
        {
            const hidCache = new Map<Element, number>();

            for( const prevId of fromIter( this.#boxStore.knownBoxes.keys()))
            {
                if(
                    !this.#boxStore.knownBoxes.has( prevId )
                    || ( !skippedIds.has( prevId ) && ( scanned.elementById.has( prevId ) || scanned.pseudoIds.has( prevId )))
                )
                {
                    continue;
                }

                const wasHidden = this.#boxStore.hiddenIds.has( prevId );

                if( this.#boxStore.reconcileUnscannedBox( prevId, nowTs, hidCache, removals ))
                {
                    this.scheduleIdleWork();
                }

                // A preserveDormant snapshot keeps prior boxes as they were: the hide must travel inside it
                const known = this.#boxStore.knownBoxes.get( prevId );

                if( !wasHidden && known?.hidden ){ newlyHidden.push( cloneVisualBox( known )) }
            }
        }
        else
        {
            this.#boxStore.clearSnapshotState();
        }

        for( const sid of skippedIds )
        {
            if( !this.#boxStore.knownBoxes.has( sid ) && this.#boxStore.scanCtx.boxById.has( sid ))
            {
                this.#boxStore.evictKnownBox( sid );
            }
        }

        this.#boxStore.visibleIds.clear();
        this.#motion.clearLastMotionEnd();
        this.#hadChildList = this.#needsSweep = this.#needFullRemovedSweep = false;
        this.#removedCandidates.clear();
        this.#lastScrollByTarget.set( 0, [ geom.scrollX, geom.scrollY ]);

        for( const box of liveBoxes )
        {
            const el = scanned.elementById.get( box.id );

            if( el )
            {
                this.#boxStore.normalizeBoxGeometry(
                    box,
                    el,
                    geom.scrollX,
                    geom.scrollY,
                    scanned.rectById.get( box.id ),
                    box.parentId !== undefined ? scanned.rectById.get( box.parentId ) : undefined
                );
                this.#boxStore.setKnownElement( box.id, el );
            }

            if( preserveDormant ){ box.hoverStyleId ??= this.#boxStore.knownBoxes.get( box.id )?.hoverStyleId }

            this.#boxStore.saveKnownBox( box, nowTs );
            this.#boxStore.markBoxVisible( box.id );

            if( box.scrollable ){ this.#lastScrollByTarget.set( box.id, [ box.scrollLeft ?? 0, box.scrollTop ?? 0 ]) }
        }

        if( preserveDormant )
        {
            for( const [ id, box ] of this.#boxStore.knownBoxes )
            {
                if( this.#boxStore.visibleIds.has( id )){ continue }

                const el = this.#boxStore.knownElements.get( id );

                if( this.#boxStore.isConnectedInRoot( el ))
                {
                    this.#boxStore.scanCtx.elementById.set( id, el );
                    this.#boxStore.scanCtx.idByElement.set( el, id );
                    this.#boxStore.scanCtx.visitedElements.add( el );

                    const inh = prevInh?.get( id );

                    if( inh && !this.#boxStore.scanCtx.inheritedByBoxId.has( id )){ this.#boxStore.scanCtx.inheritedByBoxId.set( id, inh ) }

                    if( !this.#boxStore.hiddenIds.has( id ) && !this.#boxStore.ancHiddenIds.has( id )){ this.#boxStore.syncScanBox( box ) }
                }
            }
        }

        for( const cid of fromIter( this.#boxStore.inheritedCache.keys()))
        {
            if( ( !scanned.elementById.has( cid ) || skippedIds.has( cid )) && !this.#boxStore.isConnectedInRoot( this.#boxStore.knownElements.get( cid )))
            {
                this.#boxStore.inheritedCache.delete( cid );
            }
        }

        for( const id of motionIds )
        {
            const el = prevEls.get( id );

            if( !this.#boxStore.knownElements.has( id ) && el?.isConnected ){ this.#boxStore.setKnownElement( id, el ) }
        }

        this.#ingestDiscoveredAnimatedAndHovered(
            skippedIds.size > 0 ? scanned.animatedElements.filter(( aEl ) => this.#boxStore.isConnectedInRoot( aEl )) : scanned.animatedElements,
            skippedIds.size > 0 ? scanned.hoverTaintedElements.filter(( hEl ) => this.#boxStore.isConnectedInRoot( hEl )) : scanned.hoverTaintedElements,
            nowTs
        );

        this.#hooks.setScanNodeCounts( scanned.totalDomNodes, scanned.skippedNodes );
        const pageBg = [ document.body, document.documentElement ]
            .map(( el ) => ( el ? readComputed( el )?.backgroundColor ?? '' : '' ))
            .find(( c ) => !this.#isTransparentColor( c )) ?? '#ffffff';
        this.#lastPageBg = pageBg;
        const fonts      = collectFontFaceCss({ baseHref : this.#boxStore.scanOpts.baseHref });

        const snapshot: ReplaySnapshotEvent =
        {
            type          : T_SNAP,
            timestamp     : nowTs,
            ...geom,
            background    : pageBg,
            boxes         : newlyHidden.length > 0 ? [ ...liveBoxes, ...newlyHidden ] : liveBoxes,
            totalDomNodes : scanned.totalDomNodes,
            skippedNodes  : scanned.skippedNodes,
            ...( preserveDormant ? { preserveDormant : true } : {}),
            ...( removals.length > 0 ? { removals : removals } : {}),
            ...( fonts && fonts !== this.#lastFontCss ? { fonts : fonts } : {})
        };

        if( fonts ){ this.#lastFontCss = fonts }

        this.#lookahead.pushEvent( snapshot );

        if( rootChanged ){ this.pushRootCarrier( nowTs ) }

        this.#lookahead.settleLookaheadUpTo( nowTs );

        return snapshot;
    }

    #isTransparentColor( c: string ): boolean
    {
        return !c || c === 'transparent' || c === 'rgba(0, 0, 0, 0)';
    }

    takeSnapshot = (): ReplaySnapshotEvent =>
    {
        const prep    = this.prepareSnapshot();
        const scanned = scanViewport( this.#boxStore.root, this.#boxStore.scanOpts, this.#boxStore.scanCtx );

        return this.commitScannedViewport( prep, scanned );
    };

    bootSliced( isActiveBoot: () => boolean ): Promise<void>
    {
        const prep = this.prepareSnapshot();

        return scanViewportSliced(
            this.#boxStore.root,
            this.#boxStore.scanOpts,
            this.#boxStore.scanCtx,
            6,
            () => !this.#hooks.isRecording() || !isActiveBoot()
        ).then(( scanned ) =>
        {
            if( !this.#hooks.isRecording() || !isActiveBoot()){ return }

            const prevDirty    = fromIter( this.#dirtyEls );
            const prevRemoved  = fromIter( this.#removedCandidates );
            const prevNeedFull = this.#needFullRemovedSweep;
            this.commitScannedViewport( prep, scanned );

            for( const el of prevDirty ){ if( el.isConnected ){ this.#dirtyEls.add( el ) } }

            if( prevNeedFull ){ this.#needFullRemovedSweep = true }

            for( const el of prevRemoved )
            {
                const id = this.#boxStore.peekNodeId( el );

                if( !this.#boxStore.isConnectedInRoot( el ) && id !== undefined && this.#boxStore.knownBoxes.has( id ))
                {
                    this.#removedCandidates.add( el );
                }
            }

            if( this.#dirtyEls.size > 0 || this.hasNonLoopIdleWork()){ this.scheduleIdleWork() }
        }).catch(( err ) =>
        {
            if( this.#hooks.isRecording() && isActiveBoot()){ console.warn( '[replay] bootSliced failed:', err ) }
        });
    }

    #handleResize( isUrlChange: boolean ): void
    {
        if( !this.#hooks.isRecording()){ return }

        if( isUrlChange ){ this.#flawDetector.notifyUrlChange() }

        const vp       = readViewportSize();
        const scanOpts = this.#boxStore.scanOpts;

        if( !isUrlChange || vp.viewportW !== scanOpts.viewportW || vp.viewportH !== scanOpts.viewportH )
        {
            this.#boxStore.updateViewportSize( vp.viewportW, vp.viewportH );
            this.#lookahead.pushEvent({ type : T_RESIZE, timestamp : this.#dispatcher.now(), ...vp });
            this.#boxStore.refreshViewportLeadMargin();
        }

        if( isUrlChange && this.#boxStore.root ){ this.scheduleMicroCheckpoint( this.#boxStore.root, false ) }
        else
        {
            clearTimeout( this.#resizeSweepTimer ?? undefined );
            this.#resizeSweepTimer = setTimeout(() =>
            {
                this.#resizeSweepTimer = null;

                if( !this.#hooks.isRecording()){ return }

                this.markStylesheetInvalidated();
                this.scheduleIdleWork();
            }, 150 );
        }
    }

    #handleFontsLoadingDone = (): void =>
    {
        if( !this.#hooks.isRecording()){ return }

        const fonts = collectFontFaceCss({ baseHref : this.#boxStore.scanOpts.baseHref });

        if( !fonts || fonts === this.#lastFontCss ){ return }

        this.#lastFontCss = fonts;
        this.#lookahead.pushEvent(
        {
            type            : T_SNAP,
            timestamp       : this.#dispatcher.now(),
            ...readViewportSize(),
            ...readWindowScroll(),
            background      : this.#lastPageBg || this.#lookahead.settledBg || '#ffffff',
            boxes           : [],
            totalDomNodes   : this.#hooks.getTotalDomNodes(),
            skippedNodes    : this.#hooks.getSkippedNodes(),
            preserveDormant : true,
            fonts           : fonts
        });
    };

    #eventTargetEl( e: Event ): Element | null
    {
        const path = typeof e.composedPath === 'function' ? e.composedPath() : null;
        const raw  = path && path.length > 0 ? path[ 0 ] : e.target;

        return raw instanceof Element ? raw : null;
    }

    #liveEventEl( e: Event ): Element | null
    {
        const el = this.#hooks.isRecording() ? this.#eventTargetEl( e ) : null;

        return el && this.#boxStore.inRoot( el ) ? el : null;
    }

    detachListeners(): void
    {
        for( const [ target, type, fn, opts ] of this.#listeners ){ target.removeEventListener( type, fn, opts ) }

        this.#listeners = [];

        this.#deactivateConErr?.();
        this.#deactivateConErr = null;

        if( this.#installedConErr )
        {
            if( console.error === this.#installedConErr && this.#prevConsoleErr ){ console.error = this.#prevConsoleErr }

            this.#installedConErr = this.#prevConsoleErr = null;
        }

        this.#deactivateHistory?.();
        this.#deactivateHistory = null;
    }

    attachListeners(): void
    {
        this.detachListeners();

        const readFormControl = ( ctrl: Element ): [ string, boolean | undefined ] =>
        {
            const ctag = tagOfEl( ctrl );

            if( ctag === 'select' )
            {
                const sel = ctrl as HTMLSelectElement;

                if( sel.multiple )
                {
                    return [ fromIter( sel.selectedOptions ?? []).map(( o ) => o.text.trim()).filter( Boolean ).join( ', ' ), undefined ];
                }

                return [ ( sel.selectedIndex >= 0 ? sel.options[ sel.selectedIndex ] : sel.selectedOptions?.[ 0 ])?.text?.trim() ?? sel.value ?? '', undefined ];
            }

            if( ctag === 'input' && /^(?:checkbox|radio)$/i.test(( ctrl as HTMLInputElement ).type ))
            {
                const chk = Boolean(( ctrl as HTMLInputElement ).checked );

                return [ chk ? 'checked' : 'unchecked', chk ];
            }

            return [ ( ctrl as HTMLInputElement ).value ?? '', undefined ];
        };
        const emitInputEvent = ( ctrl: Element, cid: number, val: string, chk: boolean | undefined, force = false ): void =>
        {
            const key = `${chk}:${val}`;

            if( force || this.#lastInputByTarget.get( cid ) !== key )
            {
                const sel = this.#boxStore.resolveEventSelector( ctrl, cid );
                this.#lastInputByTarget.set( cid, key );
                this.#lookahead.pushEvent({
                    type      : T_INPUT,
                    timestamp : this.#dispatcher.now(),
                    targetId  : cid,
                    value     : val,
                    ...( sel !== undefined ? { selector : sel } : {}),
                    ...( chk !== undefined ? { checked : chk } : {})
                });
            }
        };
        const dirtyCheckableRelatives = ( ctrl: Element ): void =>
        {
            for( const rel of [
                ctrl.nextElementSibling,
                ctrl.previousElementSibling,
                ctrl.parentElement,
                safeClosest( ctrl, 'label' )
            ])
            {
                if( this.#boxStore.inRoot( rel )){ this.markElementStyleDirty( rel, false ) }
            }
        };

        const pas: AddEventListenerOptions = { passive : true };
        const cap: AddEventListenerOptions = { capture : true, passive : true };

        for( const [ types, fn, opts, target = window ] of [
            [
                'mousemove',
                ( e: MouseEvent ) =>
                {
                    if( !this.#hooks.isRecording()){ return }

                    this.#hover.onPointerMove( e.clientX, e.clientY );
                },
                pas
            ],
            [
                'mouseover',
                ( e: MouseEvent ) =>
                {
                    if( !this.#hooks.isRecording()){ return }

                    this.#hover.onMouseOver( e.clientX, e.clientY, this.#eventTargetEl( e ));
                },
                pas
            ],
            [
                'mouseout',
                ( e: MouseEvent ) =>
                {
                    if( !this.#hooks.isRecording()){ return }

                    const rel = e.relatedTarget instanceof Element ? e.relatedTarget : null;
                    this.#hover.onMouseOut( this.#eventTargetEl( e ), rel );
                },
                pas
            ],
            [
                'pointerdown mousedown',
                ( e: Event ) =>
                {
                    const t = this.#liveEventEl( e );

                    if( !t || this.#boxStore.isNoAnim( t )){ return }

                    // Menus / popovers are routinely dismissed or opened by the press itself, ahead of any click
                    const host = this.#boxStore.findNearestRetained( t )?.[ 1 ] ?? t;
                    this.markElementStyleDirty( t, false );
                    this.#hover.dirtyDescendants( t, CSS_UI_DIRTY_LIMIT, CSS_UI_DIRTY_DEPTH );

                    if( this.#boxStore.inRoot( host.parentElement )){ this.#hover.dirtyDescendants( host.parentElement, CSS_UI_DIRTY_LIMIT, 1 ) }

                    this.scheduleMicroCheckpoint( t, false );
                },
                cap
            ],
            [
                'keydown',
                ( e: KeyboardEvent ) =>
                {
                    if( !this.#hooks.isRecording() || !ACTION_KEYS.has( e.key )){ return }

                    const active = document.activeElement;
                    const el     = this.#boxStore.inRoot( active ) && active !== this.#boxStore.root ? active : null;

                    if( el )
                    {
                        this.markElementStyleDirty( el, false );
                        this.#hover.dirtyDescendants( el, CSS_UI_DIRTY_LIMIT, CSS_UI_DIRTY_DEPTH );

                        if( el.parentElement && this.#boxStore.inRoot( el.parentElement )){ this.#hover.dirtyDescendants( el.parentElement, CSS_UI_DIRTY_LIMIT, 1 ) }
                    }

                    this.scheduleMicroCheckpoint( el ?? this.#boxStore.root, false );
                },
                cap
            ],
            [ 'resize', () => this.#handleResize( false ), pas ],
            [ 'popstate hashchange', () => this.#handleResize( true ), pas ],
            [
                'click',
                ( e: MouseEvent ) =>
                {
                    if( !this.#hooks.isRecording()){ return }

                    const t = this.#eventTargetEl( e );

                    if( t && !this.#boxStore.inRoot( t )){ return }

                    const nowTs   = this.#dispatcher.now();
                    const x       = round( e.clientX );
                    const y       = round( e.clientY );
                    const rawInt  = t ? safeClosest( t, INTERACTIVE_SELECTOR ) : null;
                    const intEl   = this.#boxStore.inRoot( rawInt ) ? rawInt : null;
                    const nearest = this.#boxStore.findNearestRetained( t );
                    let targetId: number | undefined;
                    let selEl: Element | null = null;

                    if( t )
                    {
                        if(
                            nearest && (
                                nearest[ 1 ] === t
                                || ( this.#boxStore.scanCtx.visitedElements.has( t ) && ( !intEl || isInRootOrShadow( intEl, nearest[ 1 ])))
                            )
                        )
                        {
                            [ targetId, selEl ] = nearest;
                        }
                        else
                        {
                            selEl    = intEl ?? t;
                            targetId = this.#boxStore.getNodeId( selEl );
                        }
                    }

                    const selector = selEl && targetId !== undefined
                        ? this.#boxStore.resolveEventSelector( selEl, targetId, t ?? undefined )
                        : undefined;

                    this.#lookahead.pushEvent({
                        type      : T_CLICK,
                        timestamp : nowTs,
                        x         : x,
                        y         : y,
                        ...( targetId !== undefined ? { targetId : targetId } : {}),
                        ...( selector !== undefined ? { selector : selector } : {})
                    });
                    this.#flawDetector.recordClick({
                        target              : t,
                        x                   : x,
                        y                   : y,
                        timestamp           : nowTs,
                        styleLookup         : this.#boxStore.resolveStyle,
                        targetId            : targetId,
                        interactiveTargetId : intEl ? ( this.#boxStore.findNearestRetained( intEl )?.[ 0 ] ?? targetId ) : undefined,
                        selector            : selector
                    });

                    if( t ){ this.markElementStyleDirty( t, false ) }

                    this.scheduleMicroCheckpoint( t, false );

                    if( this.#flawDetector.hasPendingChecks ){ this.scheduleIdleWork() }
                },
                cap
            ],
            [
                'scroll',
                ( e: Event ) =>
                {
                    if( !this.#hooks.isRecording()){ return }

                    const wall          = Date.now();
                    this.#isScrolling   = true;
                    clearTimeout( this.#scrollResumeTimer ?? undefined );
                    this.#scrollResumeTimer = setTimeout(() =>
                    {
                        this.#scrollResumeTimer = null;
                        this.#isScrolling       = false;

                        if( this.#hooks.isRecording() && ( this.hasNonLoopIdleWork() || this.#motion.hasActiveAnims )){ this.scheduleIdleWork() }
                    }, 150 );
                    this.#hover.onScroll( wall );
                    this.#flawDetector.notifyScroll();

                    const t                    = e.target;
                    const isDoc                = t === document || t === window || t === document.documentElement || t === document.body;
                    let el: HTMLElement | null = null;
                    let key                    = 0;
                    let tid: number | undefined;

                    if( !isDoc && t instanceof HTMLElement )
                    {
                        if( !this.#boxStore.inRoot( t )){ return }

                        const id = this.#boxStore.peekNodeId( t );

                        if( id === undefined || !this.#boxStore.knownBoxes.has( id ))
                        {
                            if( !this.#intersectionObserver )
                            {
                                this.#needsSweep = true;
                                this.scheduleIdleWork();
                            }

                            return;
                        }

                        el  = t;
                        key = tid = id;
                        this.#nestedLeadProbe.add( t );
                        this.scheduleIdleWork();
                    }

                    if( !this.#intersectionObserver )
                    {
                        this.#needsSweep = true;
                        this.scheduleIdleWork();
                    }
                    else
                    {
                        // Targeted idle drain only — never global needsSweep while IO is installed
                        this.scheduleIdleWork();
                    }

                    const cur = el ? { scrollX : round( el.scrollLeft || 0 ), scrollY : round( el.scrollTop || 0 ) } : readWindowScroll();
                    this.#pendingScroll.set( key, [ el, this.#dispatcher.now(), tid, cur.scrollX, cur.scrollY ]);
                    const elapsed = wall - ( this.#lastScrollWallByTarget.get( key ) ?? -Infinity );

                    if( elapsed >= this.#scrollThrottleMs )
                    {
                        this.#commitPendingScroll( key, wall, true );
                    }
                    else if( !this.#scrollTimers.has( key ))
                    {
                        this.#scrollTimers.set( key, setTimeout(() => this.#commitPendingScroll( key ), max( 1, this.#scrollThrottleMs - elapsed )));
                    }
                },
                cap
            ],
            [
                'scrollend',
                () =>
                {
                    for( const key of fromIter( this.#pendingScroll.keys())){ this.#commitPendingScroll( key, Date.now(), false ) }

                    this.#isScrolling = false;
                    clearTimeout( this.#scrollResumeTimer ?? undefined );
                    this.#scrollResumeTimer = null;

                    if( this.#hooks.isRecording() && ( this.hasNonLoopIdleWork() || this.#motion.hasActiveAnims )){ this.scheduleIdleWork() }
                },
                cap
            ],
            [
                'touchstart touchmove',
                ( e: TouchEvent ) =>
                {
                    if( !this.#hooks.isRecording()){ return }

                    const touch = e.touches?.[ 0 ] ?? e.changedTouches?.[ 0 ];

                    if( touch )
                    {
                        this.#hover.onTouchPointerSample( touch.clientX, touch.clientY, e.type === 'touchstart' );
                    }

                    if( e.type === 'touchstart' )
                    {
                        const t = this.#liveEventEl( e );

                        if( t && !this.#boxStore.isNoAnim( t ))
                        {
                            this.markElementStyleDirty( t, false );
                            this.#hover.dirtyDescendants( t, CSS_UI_DIRTY_LIMIT, CSS_UI_DIRTY_DEPTH );
                            this.scheduleMicroCheckpoint( t, false );
                        }
                    }
                },
                cap
            ],
            [
                'touchend touchcancel',
                ( e: TouchEvent ) =>
                {
                    if( !this.#hooks.isRecording()){ return }

                    const t = this.#liveEventEl( e );

                    if( t && !this.#boxStore.isNoAnim( t ))
                    {
                        this.markElementStyleDirty( t, false );
                        this.scheduleMicroCheckpoint( t, false );
                    }
                },
                cap
            ],
            [
                'toggle',
                ( e: Event ) =>
                {
                    const t = this.#liveEventEl( e );

                    if( !t ){ return }

                    this.markElementStyleDirty( t, false );
                    this.#dirtySubtrees.add( t );
                    this.#boxStore.scanCtx.pendingExpandElements.add( t );
                    this.#hover.dirtyDescendants( t, CSS_UI_DIRTY_LIMIT, CSS_UI_DIRTY_DEPTH );
                    this.scheduleMicroCheckpoint( t, false );
                },
                cap
            ],
            [
                'load',
                ( e: Event ) =>
                {
                    const t = this.#liveEventEl( e );

                    if( !t ){ return }

                    const lTag = tagOfEl( t );

                    if( lTag === 'img' )
                    {
                        this.markElementStyleDirty( t, false );
                        this.scheduleMicroCheckpoint( t, false );
                    }
                    else if( lTag === 'iframe' )
                    {
                        this.observeElementHostRoots( t );
                        this.markElementStyleDirty( t, false );
                        this.#dirtySubtrees.add( t );
                        this.#boxStore.scanCtx.pendingExpandElements.add( t );
                        this.scheduleIdleWork();
                    }
                },
                cap
            ],
            [
                'input change',
                ( e: Event ) =>
                {
                    const rawTarget = this.#liveEventEl( e );

                    if( !rawTarget ){ return }

                    this.#flawDetector.notifyInput();

                    const tag                    = rawTarget.tagName.toLowerCase();
                    let targetEl: Element | null = null;
                    let rawVal                   = '';
                    let checked: boolean | undefined;
                    const formControl            = /^(?:input|textarea|select)$/.test( tag );

                    if( formControl )
                    {
                        targetEl            = rawTarget;
                        [ rawVal, checked ] = readFormControl( rawTarget );
                    }
                    else
                    {
                        const ce = safeClosest( rawTarget, '[contenteditable]:not([contenteditable="false"])' );

                        if( this.#boxStore.inRoot( ce ))
                        {
                            targetEl = ce;
                            rawVal   = this.#readEditableText( ce );
                        }
                    }

                    if( !targetEl ){ return }

                    const id        = this.#boxStore.getNodeId( targetEl );
                    const masked    = this.#boxStore.shouldMask( targetEl, id );
                    const checkable = checked !== undefined;

                    if( masked && checkable ){ checked = undefined }

                    const val   = masked ? ( checkable ? MASKED_CHECKABLE_VALUE : maskValue( rawVal )) : rawVal;
                    const known = this.#boxStore.knownBoxes.get( id );

                    // Only form controls carry `value`; editing hosts get their text from child box upserts
                    if( known && formControl && !( masked && checkable ))
                    {
                        if( checked !== undefined ){ known.checked = checked }
                        else if( val ){ known.value = val }
                        else { delete known.value }

                        this.#boxStore.syncScanBox( known );
                    }

                    // `change` mostly repeats the preceding `input`; masked typing repeats identical values but each keystroke still counts
                    emitInputEvent( targetEl, id, val, checked, e.type === 'input' );
                    this.markElementStyleDirty( targetEl, false );

                    // :checked + sibling / adjacent label paints often have no DOM mutation — force a style rescan
                    if( checkable )
                    {
                        dirtyCheckableRelatives( targetEl );

                        if( tag === 'input' && ( targetEl as HTMLInputElement ).type.toLowerCase() === 'radio' )
                        {
                            const radio = targetEl as HTMLInputElement;
                            const scope = radio.form ?? this.#boxStore.root;

                            if( radio.name && scope )
                            {
                                for( const peer of fromIter( scope.querySelectorAll( `input[type="radio"][name="${escapeCssString( radio.name )}"]` )))
                                {
                                    if( peer === radio || !this.#boxStore.inRoot( peer ) || ( !radio.form && ( peer as HTMLInputElement ).form )){ continue }

                                    const peerId    = this.#boxStore.getNodeId( peer );
                                    const peerKnown = this.#boxStore.knownBoxes.get( peerId );
                                    const peerChk   = Boolean(( peer as HTMLInputElement ).checked );

                                    if( !this.#boxStore.shouldMask( peer, peerId ) && peerKnown && peerKnown.checked !== peerChk )
                                    {
                                        peerKnown.checked = peerChk;
                                        this.#boxStore.syncScanBox( peerKnown );
                                        emitInputEvent( peer, peerId, peerChk ? 'checked' : 'unchecked', peerChk );
                                    }

                                    this.markElementStyleDirty( peer, false );
                                    dirtyCheckableRelatives( peer );
                                }
                            }
                        }
                    }

                    if( e.type === 'input' && !checkable )
                    {
                        clearTimeout( this.#inputMicroTimer ?? undefined );
                        this.#inputMicroTimer = setTimeout(() =>
                        {
                            this.#inputMicroTimer = null;

                            if( this.#hooks.isRecording()){ this.scheduleMicroCheckpoint( targetEl, false ) }
                        }, 150 );
                    }
                    else
                    {
                        clearTimeout( this.#inputMicroTimer ?? undefined );
                        this.#inputMicroTimer = null;
                        this.scheduleMicroCheckpoint( targetEl, false );
                    }
                },
                cap
            ],
            [
                'focusin focusout submit reset',
                ( e: Event ) =>
                {
                    const el = this.#liveEventEl( e );

                    if( !this.#hooks.isRecording() || ( e.target instanceof Element && !el )){ return }

                    if( e.type === 'submit' )
                    {
                        this.#flawDetector.notifyInput();
                        const target = el ?? this.#boxStore.root;

                        if( target ){ this.scheduleMicroCheckpoint( target, false ) }

                        return;
                    }

                    if( e.type === 'reset' )
                    {
                        this.#flawDetector.notifyInput();
                        const formEl = el && tagOfEl( el ) === 'form' ? ( el as HTMLFormElement ) : null;

                        if( formEl )
                        {
                            queueMicrotask(() =>
                            {
                                if( !this.#hooks.isRecording() || e.defaultPrevented || !this.#boxStore.inRoot( formEl )){ return }

                                for( const ctrl of fromIter( formEl.elements ))
                                {
                                    if( !( ctrl instanceof Element ) || !this.#boxStore.inRoot( ctrl ) || !/^(?:input|textarea|select)$/.test( tagOfEl( ctrl ))){ continue }

                                    const cid                = this.#boxStore.getNodeId( ctrl );
                                    const masked             = this.#boxStore.shouldMask( ctrl, cid );
                                    const [ rawVal, rawChk ] = readFormControl( ctrl );
                                    const isChk              = rawChk !== undefined;
                                    const chk                = masked && isChk ? undefined : rawChk;
                                    const val                = masked ? ( isChk ? MASKED_CHECKABLE_VALUE : maskValue( rawVal )) : rawVal;
                                    const known              = this.#boxStore.knownBoxes.get( cid );
                                    let changed              = false;

                                    if( known && !( masked && isChk ))
                                    {
                                        if( chk !== undefined )
                                        {
                                            changed       = known.checked !== chk;
                                            known.checked = chk;
                                        }
                                        else
                                        {
                                            changed = ( known.value ?? '' ) !== val;

                                            if( val ){ known.value = val }
                                            else { delete known.value }
                                        }

                                        if( changed ){ this.#boxStore.syncScanBox( known ) }
                                    }

                                    if( changed || this.#lastInputByTarget.has( cid )){ emitInputEvent( ctrl, cid, val, chk ) }

                                    this.markElementStyleDirty( ctrl, false );
                                }

                                this.scheduleMicroCheckpoint( formEl, false );
                            });
                        }

                        return;
                    }

                    if( e.type === 'focusin' ){ this.#flawDetector.notifyFocus( this.#eventTargetEl( e ) ?? e.target ) }

                    if( el )
                    {
                        this.markElementStyleDirty( el, false );
                        this.scheduleMicroCheckpoint( el, true );
                    }
                },
                cap
            ],
            [
                'transitionrun transitionstart',
                ( e: Event ) =>
                {
                    const t = this.#liveEventEl( e );

                    if( !t || this.#boxStore.isNoAnim( t )){ return }

                    this.#motion.onTransitionRunOrStart( t, ( e as TransitionEvent ).propertyName );
                },
                cap
            ],
            [
                'transitionend transitioncancel animationstart animationend animationcancel',
                ( e: Event ) =>
                {
                    const t = this.#liveEventEl( e );

                    if( !t || this.#boxStore.isNoAnim( t )){ return }

                    const nowTs = this.#dispatcher.now();

                    if( e.type[ 0 ] === 't' )
                    {
                        this.#motion.onTransitionEndOrCancel( t, nowTs );
                    }
                    else if( e.type === 'animationstart' )
                    {
                        this.#motion.onAnimationStart( t, nowTs );
                    }
                    else
                    {
                        this.#motion.onAnimationEndOrCancel( t, nowTs );
                    }
                },
                cap
            ],
            [ 'error', ( e: ErrorEvent ) => this.#hooks.captureAutoError( 'onerror', { event : e }) ],
            [ 'unhandledrejection', ( e: PromiseRejectionEvent ) => this.#hooks.captureAutoError( 'unhandledrejection', { event : e }) ],
            [ 'pagehide', this.#dispatcher.handleUnloadFlush ],
            [
                'visibilitychange',
                () =>
                {
                    if( !this.#hooks.isRecording() || typeof document === 'undefined' ){ return }

                    if( isDocHidden())
                    {
                        this.#motion.onVisibilityHidden( this.#dispatcher.now());

                        if( this.#dispatcher.hasSink )
                        {
                            this.#dispatcher.handleUnloadFlush();
                        }
                        else
                        {
                            this.#hooks.runSuppressed(() =>
                            {
                                const nowTs = this.#dispatcher.now();
                                this.#motion.drainPendingTail( nowTs );
                                this.#lookahead.settleLookaheadUpTo( nowTs, true );
                            });
                        }
                    }
                    else if( document.visibilityState === 'visible' )
                    {
                        const hasMotion = this.#motion.onVisibilityVisible();

                        if( this.#dispatcher.needsPostTruncKf || hasMotion ){ this.scheduleIdleWork() }
                    }
                },
                undefined,
                document
            ]
        ] as Array<[ string, ( e: never ) => void, AddEventListenerOptions?, EventTarget? ]> )
        {
            const cb = fn as EventListener;

            for( const type of types.split( ' ' ))
            {
                target.addEventListener( type, cb, opts );
                this.#listeners.push([ target, type, cb, opts ]);
            }
        }

        const vv = typeof window !== 'undefined' ? window.visualViewport : undefined;

        if( typeof vv?.addEventListener === 'function' )
        {
            const onVvResize = (): void => { if( this.#hooks.isRecording()){ this.#handleResize( false ) } };
            const onVvScroll = (): void =>
            {
                if( !this.#hooks.isRecording()){ return }

                const cur     = readWindowScroll();
                const wall    = Date.now();
                this.#hover.onScroll( wall );
                this.#flawDetector.notifyScroll();
                this.#pendingScroll.set( 0, [ null, this.#dispatcher.now(), undefined, cur.scrollX, cur.scrollY ]);
                const elapsed = wall - ( this.#lastScrollWallByTarget.get( 0 ) ?? -Infinity );

                if( elapsed >= this.#scrollThrottleMs ){ this.#commitPendingScroll( 0, wall, true ) }
                else if( !this.#scrollTimers.has( 0 ))
                {
                    this.#scrollTimers.set( 0, setTimeout(() => this.#commitPendingScroll( 0 ), max( 1, this.#scrollThrottleMs - elapsed )));
                }
            };
            vv.addEventListener( 'resize', onVvResize, pas );
            vv.addEventListener( 'scroll', onVvScroll, pas );
            this.#listeners.push([ vv, 'resize', onVvResize, pas ], [ vv, 'scroll', onVvScroll, pas ]);
        }

        const fontSet = typeof document !== 'undefined' ? ( document.fonts as EventTarget | undefined ) : undefined;

        if( typeof fontSet?.addEventListener === 'function' )
        {
            try
            {
                fontSet.addEventListener( 'loadingdone', this.#handleFontsLoadingDone );

                if( typeof fontSet.removeEventListener === 'function' )
                {
                    this.#listeners.push([ fontSet, 'loadingdone', this.#handleFontsLoadingDone, undefined ]);
                }
            }
            catch
            {
                // FontFaceSet is optional and may throw in locked-down hosts
            }
        }

        if( this.#options.captureConsoleError !== false && !this.#installedConErr )
        {
            let conActive          = true;
            const prev             = console.error;
            this.#prevConsoleErr   = prev;
            this.#deactivateConErr = () => { conActive = false };
            this.#installedConErr  = ( ...args: unknown[]): void =>
            {
                if( conActive ){ this.#hooks.captureAutoError( 'console.error', { args : args }) }

                prev.apply( console, args );
            };
            console.error          = this.#installedConErr;
        }

        if( typeof window !== 'undefined' && window.history && !this.#deactivateHistory )
        {
            try
            {
                const hist        = window.history;
                const prevPush    = hist.pushState;
                const prevReplace = hist.replaceState;
                const onUrlChange = (): void => { if( this.#hooks.isRecording()){ this.#handleResize( true ) } };
                let histActive    = true;
                const wrapHistory = <F extends ( ...a: never[]) => unknown>( orig: F ): F =>
                    function( this: History, ...args: Parameters<F> ): ReturnType<F>
                    {
                        const res = orig.apply( this, args ) as ReturnType<F>;

                        if( histActive ){ onUrlChange() }

                        return res;
                    } as F;
                const instPush    = typeof prevPush === 'function' ? wrapHistory( prevPush ) : null;
                const instReplace = typeof prevReplace === 'function' ? wrapHistory( prevReplace ) : null;

                if( instPush ){ hist.pushState = instPush }

                if( instReplace ){ hist.replaceState = instReplace }

                this.#deactivateHistory = (): void =>
                {
                    histActive = false;

                    try
                    {
                        if( instPush && hist.pushState === instPush ){ hist.pushState = prevPush }

                        if( instReplace && hist.replaceState === instReplace ){ hist.replaceState = prevReplace }
                    }
                    catch
                    {
                        // Ignore read-only history descriptors in restricted environments
                    }
                };
            }
            catch
            {
                // Ignore read-only history descriptors in restricted environments
            }
        }
    }
}
