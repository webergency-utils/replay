import
{
    BOX_STR_KEYS,
    KF_NUM_KEYS,
    KF_STR_KEYS,
    OP_NAMES,
    cloneSessionDictionaryState,
    createSessionDictionaryState,
    encodeReplayFrame,
    estimateCompactEventBytes,
    estimateCompactStyleBytes
}
    from './codec';
import
{
    CompactorWorkerClient
}
    from './compactor';
import type
{
    CompactorCssLoopSpecItem,
    CompactorInputItem,
    CompactorKeyframeProps
}
    from './compactor';
import
{
    DEFAULT_IDLE_CALLBACK_TIMEOUT_MS,
    DEFAULT_IDLE_SLICE_BUDGET_MS,
    DEFAULT_LOOKAHEAD_WINDOW_MS,
    DEFAULT_MAX_DORMANT_BOXES,
    DEFAULT_MICRO_CHECKPOINT_DEADLINE_MS,
    DEFAULT_MICRO_CHECKPOINT_MAX_NODES,
    DEFAULT_MOTION_SETTLE_IDLE_MS,
    DEFAULT_R11_WINDOW_MS,
    DEFAULT_RING_BUFFER_MS,
    DEFAULT_SCROLL_THROTTLE_MS,
    IGNORED_TAGS,
    INTERACTIVE_SELECTOR,
    REPLAY_CAPTURE_MODE,
    REPLAY_FLAW_KIND,
    REPLAY_FLAW_PRIORITY,
    REPLAY_PROTOCOL_VERSION,
    escapeCssString,
    resolveEffectiveViewportMarginPx,
    resolveHorizontalViewportMarginPx
}
    from './constants';
import
{
    FlawDetector,
    isFocusRingOnlyStyleDiff,
    isFocusRingTransitionProperty
}
    from './flaws';
import type
{
    FlawEmitMeta,
    NormalizeReplayErrorInput
}
    from './flaws';
import
{
    StyleRegistry,
    createIncrementalScanContext,
    eachRunningTransitionKeyframes,
    extractRootInheritedStyle,
    getElementRect,
    getPseudoBoxIds,
    hasActiveAnimation,
    isIgnoredNode,
    isInScrollableAncestorLead,
    isNonVisibleOverflow,
    isTransparentColor,
    isVisibleComputed,
    isZeroOpacity,
    maskText,
    maskValue,
    projectUntransformedBoxGeometry,
    readCombinedTransform,
    readComputed,
    readViewportSize,
    readWindowScroll,
    resolveEffectiveStyleRecord,
    resolveLazyEventSelector,
    sampleElementHoverStyle,
    scanDirtySlice,
    scanMicroCheckpoint,
    scanViewport,
    shouldMaskElement
}
    from './scanner';
import type
{
    IncrementalScanContext,
    InheritableStyleKey,
    ScanViewportOptions,
    ScrollerRectCache
}
    from './scanner';
import
{
    AdaptiveKeyframer,
    RollingRingBuffer,
    applyBoxMutationEvent,
    buildSnapshotFromFolded,
    cloneReplayEvent,
    cloneVisualBox,
    computeRecordingDuration,
    foldEventsToState,
    insertReplayEventSorted,
    interpolateAnimationKeyframeAt,
    pickReferencedStyles,
    sliceAnimationAtCutoff
}
    from './state-folder';
import
{
    collectFontFaceCss,
    safeClosest,
    safeMatches
}
    from './styles';
import
{
    ReplayTransport
}
    from './transport';
import type
{
    DecodedReplayFrame,
    ReplayAnimationEvent,
    ReplayAnimationKeyframe,
    ReplayCaptureMode,
    ReplayErrorEvent,
    ReplayEvent,
    ReplayFlawEvent,
    ReplayPatchEvent,
    ReplayRecorderOptions,
    ReplayRecording,
    ReplayScrollEvent,
    ReplaySnapshotEvent,
    ReplayStats,
    SessionDictionaryState,
    VisualBox,
    VisualGeometryUpdate,
    VisualStyleRecord
}
    from './types';

const { max, min, round, abs, ceil }  = Math;
const { isFinite : isFin, isNaN }     = Number;
const fromIter                        = Array.from;
const { keys : objKeys, values : objValues, assign : objAssign } = Object;

const [
    T_SNAP, T_PATCH, T_PTR, T_CLICK, T_SCROLL, T_RESIZE, T_INPUT, T_ERR, T_ANIM, T_FLAW, T_HOVER
] = OP_NAMES;

const [ MODE_CONT, MODE_RING ]: [ ReplayCaptureMode, ReplayCaptureMode ] = [
    REPLAY_CAPTURE_MODE.CONTINUOUS,
    REPLAY_CAPTURE_MODE.RING_BUFFER
];
const MOTION_SETTLE_MS  = DEFAULT_MOTION_SETTLE_IDLE_MS;
const HOVER_SUPPRESS_MS = 200;
const MASKED_CHECKABLE_VALUE         = '•••';
const TRANSIENT_STATE_MAX_MS         = 100;
const LEAD_MARGIN_REFRESH_RATIO      = 0.25;
const NESTED_LEAD_PROBE_MAX_CHILDREN = 2000;
const RAGE_BURST_HOLD_MAX_MS         = 10000;
const HOVER_FULL_DEPTH  = 3;
const HOVER_SELF_DEPTH  = 8;
const HOVER_SAMPLE_CAP  = 96;
const HOVER_DIRTY_CAP   = 48;
const CSS_UI_DIRTY_LIMIT = 64;
const CSS_UI_DIRTY_DEPTH = 4;
const MICRO_ADD_CAP     = 8;
const OBSERVED_WEAKREF_COMPACT_THRESHOLD = 4096;
const PSEUDO_KINDS      = [ 'before', 'marker', 'after' ] as const;
const tagOfEl            = ( el: Element ): string => el.tagName.toLowerCase();
const ACTION_KEYS       = /* @__PURE__ */ new Set([ 'Escape', 'Enter', ' ', 'Spacebar' ]);
const ERROR_NAME_RE     = /^([A-Za-z_$][\w$]*(?:Error|Exception)|Error):\s+/;
const STACK_FRAME_RE    = /^\s*at\s+(?:.+?\s+\([^)]*\)|(?:async\s+)?(?:\S+:\/\/|\/|\S+:\d+)|\S+\s*\[as\s)|^\S*@\S*:\d+(?::\d+)?\s*$/;
const GENERIC_ERROR_MESSAGES = /* @__PURE__ */ new Set([ 'Unknown error', 'Unhandled promise rejection', 'console.error' ]);

const CSS_TIME_RE = /(?:^|\s)(-?\d*\.?\d+)(ms|s)(?=\s|$)/gi;

export function readTransitionDelayMs( delayList: string, shorthand = '' ): number
{
    const toMs = ( val: string, unit: string ): number => parseFloat( val ) * ( unit.length > 1 ? 1 : 1000 );
    let delayMs = 0;

    for( const part of delayList.split( ',' ))
    {
        const m = new RegExp( CSS_TIME_RE.source, 'i' ).exec( part.trim());

        if( m ){ delayMs = max( delayMs, toMs( m[ 1 ]!, m[ 2 ]! )) }
    }

    if( delayMs > 0 || delayList.trim()){ return delayMs }

    // Shorthand fallback: second <time> in a clause is the delay
    for( const clause of shorthand.replace( /\([^)]*\)/g, '' ).split( ',' ))
    {
        const times = fromIter( clause.trim().matchAll( CSS_TIME_RE ));

        if( times.length > 1 ){ delayMs = max( delayMs, toMs( times[ 1 ]![ 1 ]!, times[ 1 ]![ 2 ]! )) }
    }

    return delayMs;
}

const ANIMATABLE_KEYS: ReadonlyArray<keyof CompactorKeyframeProps> = [ ...KF_STR_KEYS, ...KF_NUM_KEYS ];
const GEOM_MERGE_KEYS = [ ...KF_NUM_KEYS, 'order', 'parentId', 'fixed' ] as const;
const WAAPI_META_KEYS = new Set([ 'offset', 'computedOffset', 'easing', 'composite' ]);
const WAAPI_PROP_MAP: Record<string, keyof CompactorKeyframeProps> =
{
    transform       : 'transform',
    translate       : 'transform',
    rotate          : 'transform',
    scale           : 'transform',
    opacity         : 'opacity',
    backgroundColor : 'bg',
    bg              : 'bg',
    color           : 'color',
    filter          : 'filter',
    boxShadow       : 'shadow'
};
const WAAPI_PX_PROP_MAP: Record<string, 'w' | 'h'> =
{
    width  : 'w',
    height : 'h'
};
const BARRIER_TYPES = new Set<ReplayEvent[ 'type' ]>([ T_SNAP, T_CLICK, T_INPUT, T_HOVER, T_ERR, T_FLAW ]);
const STAGE_TYPES   = new Set<ReplayEvent[ 'type' ]>([ T_SNAP, T_PATCH, T_INPUT, T_SCROLL, T_RESIZE, T_ANIM ]);

type StagedTuple        = [ event: ReplayEvent, keyframerEvent?: ReplayEvent ];
type UnconfirmedTuple   = [ fn: number, rawEvents: ReplayEvent[], stagedDictAfter: SessionDictionaryState, dispatched: boolean, resolvedOk: boolean, resendDue: boolean ];
type MotionMutTuple     = [ baselineFull: CompactorKeyframeProps, baselineTs: number, firstFull: CompactorKeyframeProps, firstTs: number, lastTs: number, dirtyProps: Set<keyof CompactorKeyframeProps>, promoted: boolean ];
type StyleMutCountTuple = [ count: number, firstTs: number, lastTs: number ];
type PendingTransTuple  = [ startedAtTs: number, nonFocusSeen: boolean, sawAnyProp: boolean ];
type ActiveTransTuple   = [ toSignature: string, startTs: number ];
type ActiveAnimTuple    = [ targetId: number, startedAtTs: number, lastSampleTs: number, mode: 0 | 1 | 2, lastTransform?: string, lastOpacity?: string, prevIdleTs?: number ];
type PendingScrollTuple = [ targetEl: HTMLElement | null, timestamp: number, targetId: number | undefined, scrollX: number, scrollY: number ];
type ScrollPairTuple    = [ scrollX: number, scrollY: number ];
type LastMotionTuple    = [ endTs: number, truncated: boolean, lastKeyframe: ReplayAnimationKeyframe | undefined, x?: number, y?: number, w?: number, h?: number ];
type BoxRect            = { x : number, y : number, w : number, h : number };
type ListenerReg        = [ EventTarget, string, EventListener, AddEventListenerOptions | undefined ];
type ScanSliceLike      = {
    upserts              : VisualBox[]
    removedIds           : Iterable<number>
    animatedElements     : Iterable<Element>
    hoverTaintedElements : Iterable<Element>
    measuredRects      ? : ReadonlyMap<number, DOMRect>
};

let fallbackSessionCounter = 0;

const getComp      = readComputed;
const isDocHidden  = (): boolean => typeof document !== 'undefined' && document.visibilityState === 'hidden';
const normTf       = ( v: string | undefined ): string => ( v && v !== 'none' ? v : 'none' );
const hasStyleKeys = ( st: VisualStyleRecord | undefined ): st is VisualStyleRecord => Boolean( st && objKeys( st ).length > 0 );
const byOrder      = ( a: VisualBox, b: VisualBox ): number => a.order - b.order;

function takeAll<T>( col: Iterable<T> & { size : number, clear : () => void }): T[]
{
    if( !col.size ){ return [] }

    const out = fromIter( col );
    col.clear();

    return out;
}

function clearCols( cols: ReadonlyArray<{ clear : () => void }> ): void
{
    for( const c of cols ){ c.clear() }
}

function deleteFromCols<K>( cols: ReadonlyArray<{ delete : ( key: K ) => unknown }>, key: K ): void
{
    for( const c of cols ){ c.delete( key ) }
}

function findLast<T, S extends T>( list: readonly T[], pred: ( item: T ) => item is S ): S | undefined
{
    for( let i = list.length - 1; i >= 0; i-- )
    {
        const item = list[ i ]!;

        if( pred( item )){ return item }
    }

    return undefined;
}

function makePatch(
    timestamp: number,
    upserts: VisualBox[] = [],
    moves: VisualGeometryUpdate[] = [],
    removals: number[] = []
): ReplayPatchEvent
{
    return {
        type      : T_PATCH,
        timestamp : timestamp,
        upserts   : upserts,
        moves     : moves,
        removals  : removals
    };
}

function isEmptyPatch( p: ReplayPatchEvent ): boolean
{
    return !( p.upserts.length || p.moves.length || p.removals.length || p.hiddenIds?.length || p.shownIds?.length );
}

function hasVisualChange( prev: VisualBox, next: VisualBox ): boolean
{
    for( const k of [
        ...BOX_STR_KEYS,
        ...( 'styleId hoverStyleId checked disabled fixed inline clip scrollable interactive'.split( ' ' ))
    ] as ReadonlyArray<keyof VisualBox> )
    {
        if( prev[ k ] !== next[ k ]){ return true }
    }

    return false;
}

function hasContentChange( prev: VisualBox, next: VisualBox ): boolean
{
    return prev.text !== next.text || prev.value !== next.value || prev.checked !== next.checked;
}

function hasGeomChange( prev: VisualBox, next: VisualBox, hadChildList: boolean ): boolean
{
    return prev.x !== next.x || prev.y !== next.y || prev.w !== next.w || prev.h !== next.h
        || prev.parentId !== next.parentId || ( hadChildList && prev.order !== next.order );
}

function buildMove( box: VisualBox ): VisualGeometryUpdate
{
    return {
        id    : box.id,
        x     : box.x,
        y     : box.y,
        w     : box.w,
        h     : box.h,
        order : box.order,
        ...( box.parentId !== undefined ? { parentId : box.parentId } : {}),
        ...( box.fixed !== undefined ? { fixed : box.fixed } : {})
    };
}

function collectDirtyKeys(
    base: CompactorKeyframeProps,
    target: CompactorKeyframeProps,
    out = new Set<keyof CompactorKeyframeProps>()
): Set<keyof CompactorKeyframeProps>
{
    for( const k of ANIMATABLE_KEYS )
    {
        if( base[ k ] !== target[ k ]){ out.add( k ) }
    }

    return out;
}

function ensureIdentityBaseline(
    dirty: ReadonlySet<keyof CompactorKeyframeProps>,
    baseline: CompactorKeyframeProps,
    template: string | undefined
): void
{
    if( dirty.has( 'transform' ) && baseline.transform === 'none' && template && template !== 'none' )
    {
        baseline.transform = template.replace(
            /([\w-]+)\(([^)]*)\)/g,
            ( _m, fn: string, args: string ) =>
            {
                const low = fn.toLowerCase();

                if( low === 'matrix' ){ return 'matrix(1, 0, 0, 1, 0, 0)' }

                if( low === 'matrix3d' ){ return 'matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1)' }

                return `${fn}(${args.replace( /[+-]?(?:\d*\.?\d+)(?:e[+-]?\d+)?/gi, /^scale/i.test( low ) ? '1' : '0' )})`;
            }
        );
    }
}

function pickDirtyProps(
    full: CompactorKeyframeProps,
    dirty: ReadonlySet<keyof CompactorKeyframeProps>
): CompactorKeyframeProps
{
    const out: Record<string, unknown> = {};

    for( const k of dirty )
    {
        if( full[ k ] !== undefined ){ out[ k ] = full[ k ] }
    }

    return out as CompactorKeyframeProps;
}

function makeFullMotionProps(
    opacity: string,
    transform: string,
    geom: BoxRect,
    bg?: string,
    color?: string
): CompactorKeyframeProps
{
    return {
        opacity   : opacity,
        transform : transform,
        ...geom,
        ...( bg && !isTransparentColor( bg ) ? { bg : bg } : {}),
        ...( color && !isTransparentColor( color ) ? { color : color } : {})
    };
}

function tryExtractWaapiLoopSpec( el: Element, targetId: number, timestamp: number ): CompactorCssLoopSpecItem | null
{
    try
    {
        for( const anim of ( el as Element & { getAnimations? : () => Animation[] }).getAnimations?.() ?? [])
        {
            const effect = anim?.effect as ( KeyframeEffect & { getKeyframes? : () => Array<Record<string, unknown>> }) | null | undefined;
            const timing = effect?.getComputedTiming?.() ?? effect?.getTiming?.();
            const dur    = +( timing?.duration ?? 0 );
            const iters  = timing?.iterations ?? 1;

            if( !( dur > 0 && dur < Infinity && iters > 1 )){ continue }

            const dir                    = String( timing?.direction ?? 'normal' );
            const rev                    = dir.endsWith( 'reverse' );
            const alt                    = dir.includes( 'alternate' );
            let kfs: ReplayAnimationKeyframe[];
            let easing                   = 'linear';

            if( typeof effect?.getKeyframes === 'function' )
            {
                const rawKfs = effect.getKeyframes();

                if( !Array.isArray( rawKfs ) || rawKfs.length < 2 ){ continue }

                let unsupported = false;
                let kfEasing    = '';
                const extracted: ReplayAnimationKeyframe[] = [];
                const sigs      = new Set<string>();

                for( let i = 0; i < rawKfs.length; i++ )
                {
                    const raw = rawKfs[ i ];

                    if( !raw || typeof raw !== 'object' )
                    {
                        unsupported = true;

                        break;
                    }

                    const rawOff  = raw.computedOffset ?? raw.offset;
                    const baseOff = typeof rawOff === 'number' && isFin( rawOff )
                        ? max( 0, min( 1, rawOff ))
                        : i / ( rawKfs.length - 1 );
                    const kf: ReplayAnimationKeyframe = { offset : rev ? 1 - baseOff : baseOff };
                    const tfParts: Record<string, string> = {};
                    let hasTfPart = false;
                    let propCount = 0;

                    for( const k of objKeys( raw ))
                    {
                        if( WAAPI_META_KEYS.has( k )){ continue }

                        const rawVal = raw[ k ];

                        if( rawVal == null || rawVal === '' ){ continue }

                        const mapped = WAAPI_PROP_MAP[ k ] ?? WAAPI_PX_PROP_MAP[ k ];

                        if( !mapped || typeof rawVal !== 'string' )
                        {
                            unsupported = true;

                            break;
                        }

                        const strVal = rawVal.trim();

                        if( !strVal ){ continue }

                        if( k in WAAPI_PX_PROP_MAP )
                        {
                            const px = /^(-?\d*\.?\d+)(?:px)?$/.exec( strVal );

                            if( !px )
                            {
                                unsupported = true;

                                break;
                            }

                            ( kf as unknown as Record<string, unknown> )[ mapped ] = +px[ 1 ]!;
                        }
                        else if( mapped === 'transform' )
                        {
                            tfParts[ k ] = strVal;
                            hasTfPart    = true;
                        }
                        else
                        {
                            ( kf as unknown as Record<string, unknown> )[ mapped ] = strVal;
                        }

                        propCount += 1;
                    }

                    if( unsupported ){ break }

                    if( hasTfPart )
                    {
                        kf.transform = readCombinedTransform( tfParts as unknown as CSSStyleDeclaration );
                    }

                    if( !kfEasing && typeof raw.easing === 'string' )
                    {
                        const trEas = raw.easing.trim();

                        if( trEas && trEas !== 'linear' ){ kfEasing = trEas }
                    }

                    if( propCount > 0 )
                    {
                        sigs.add( `${kf.transform ?? ''}|${kf.opacity ?? ''}|${kf.bg ?? ''}|${kf.color ?? ''}|${kf.filter ?? ''}|${kf.shadow ?? ''}|${kf.w ?? ''}|${kf.h ?? ''}` );
                        extracted.push( kf );
                    }
                }

                if( unsupported || extracted.length < 2 || sigs.size < 2 ){ continue }

                kfs = extracted.sort(( a, b ) => a.offset - b.offset );
                const tmEas = typeof timing?.easing === 'string' ? timing.easing.trim() : '';
                easing      = ( tmEas && tmEas !== 'linear' ) ? tmEas : ( kfEasing || 'linear' );
            }
            else
            {
                const hint = `${( anim as { animationName? : unknown }).animationName ?? ''} ${el.getAttribute( 'class' ) ?? ''} ${getComp( el )?.animationName ?? ''}`;

                if( !/(?:spin|rotat)/i.test( hint )){ continue }

                kfs = [ rev ? 360 : 0, rev ? 0 : 360 ].map(( d, offset ) => ({ offset : offset, transform : `rotate(${d}deg)` }));
            }

            return {
                kind      : 'css-loop',
                targetId  : targetId,
                timestamp : timestamp,
                periodMs  : dur,
                easing    : easing,
                keyframes : kfs,
                ...( alt ? { alternate : true } : {}),
                ...( isFin( iters ) ? { duration : dur * iters } : {})
            };
        }
    }
    catch
    {
        // Ignore throwing host getAnimations implementations
    }

    return null;
}

function foldToSnapshot(
    base: ReplaySnapshotEvent,
    evs: readonly ReplayEvent[],
    timestamp: number,
    totalDomNodes: number,
    skippedNodes: number,
    sortBoxes = true
): [ ReplaySnapshotEvent, ReplayAnimationEvent[] ]
{
    const folded = foldEventsToState( base, evs, timestamp );
    const snap   = buildSnapshotFromFolded( folded, timestamp, totalDomNodes, skippedNodes );

    if( sortBoxes ){ snap.boxes.sort( byOrder ) }

    return [ snap, folded.activeAnimations ];
}

function sliceActiveAnimationsAt(
    anims: readonly ReplayAnimationEvent[],
    cutoffTs: number,
    liveIds?: { has : ( id: number ) => boolean }
): ReplayAnimationEvent[]
{
    const out: ReplayAnimationEvent[] = [];

    for( const a of anims )
    {
        if( liveIds && ( !liveIds.has( a.targetId ) || a.timestamp + max( 0, a.duration ) <= cutoffTs )){ continue }

        out.push( a.timestamp < cutoffTs ? sliceAnimationAtCutoff( a, cutoffTs ) : ( cloneReplayEvent( a, 0 ) as ReplayAnimationEvent ));
    }

    return out;
}

function initRecorder(
    self: ReplayRecorder,
    options: ReplayRecorderOptions = {}
): [ () => boolean, () => ReplayCaptureMode, () => string ]
{
    const {
        ringBufferMs,
        maxDurationMs     : rawMaxDur,
        chunkIntervalMs   = 0,
        lookaheadWindowMs : rawLookahead,
        idleSliceBudgetMs = DEFAULT_IDLE_SLICE_BUDGET_MS,
        pointerThrottleMs = 40,
        scrollThrottleMs  = DEFAULT_SCROLL_THROTTLE_MS,
        maxDormantBoxes   = DEFAULT_MAX_DORMANT_BOXES,
        onEvent,
        onError
    } = options;
    const explicitViewportMarginPx = options.viewportMarginPx;
    let viewportMarginPx           = resolveEffectiveViewportMarginPx(
        explicitViewportMarginPx,
        typeof window !== 'undefined' ? window.innerHeight || 0 : 0
    );
    const viewportMarginXPx        = resolveHorizontalViewportMarginPx( explicitViewportMarginPx );

    const rawRing           = ringBufferMs ?? ( rawMaxDur !== undefined && rawMaxDur >= 0 ? rawMaxDur : DEFAULT_RING_BUFFER_MS );
    let root: HTMLElement | null = options.root || document.body || document.documentElement || null;
    const refreshRoot       = (): void =>
    {
        if( !options.root && document.body && root !== document.body ){ root = document.body }
        else if( !root ){ root = options.root || document.body || document.documentElement || null }
    };
    const ignoreSelector    = options.ignoreSelector || '[data-replay-ignore]';
    const mode              = options.mode ?? ( ringBufferMs && ringBufferMs > 0 ? MODE_RING : MODE_CONT );
    const maxDurationMs     = rawMaxDur && rawMaxDur > 0 ? rawMaxDur : 0;
    const maskErrorMessages = options.maskErrorMessages ?? Boolean( options.maskSelector || options.maskAllInputs );
    const lookaheadWindowMs = rawLookahead !== undefined && isFin( rawLookahead ) ? max( 0, rawLookahead ) : DEFAULT_LOOKAHEAD_WINDOW_MS;

    const nodeToId       = new WeakMap<Node, number>();
    const canvasLastCap  = new Map<number, number>();
    const canvasDataUrl  = new Map<number, string>();
    const inheritedCache = new Map<number, Partial<Record<InheritableStyleKey, string>>>();
    const styleRegistry  = new StyleRegistry();

    const settledBoxesById       = new Map<number, VisualBox>();
    const settledVisIds          = new Set<number>();
    const flawContinuations      = new Map<string, number>();
    const rageWindowMs           = options.flawThresholds?.repeatedClickWindowMs ?? DEFAULT_R11_WINDOW_MS;
    let rageBurst: [ flawTs: number, lastTs: number ] | null = null;
    let rageCarry: [ flawTs: number, carryTs: number ] | null = null;
    let rootStyleHistory: Array<[ ts: number, style: VisualStyleRecord ]> = [];
    const knownBoxes             = new Map<number, VisualBox>();
    const knownElements          = new Map<number, Element>();
    const lastBoxSyncTs          = new Map<number, number>();
    const visibleIds             = new Set<number>();
    const hiddenIds              = new Set<number>();
    const ancHiddenIds           = new Set<number>();
    const dormantIds             = new Set<number>();
    const leadWakeTs             = new Map<number, number>();
    const pendingLeadDormancy    = new Set<Element>();
    const nestedLeadProbe        = new Set<Element>();
    const nestedLeadHeld         = new Set<Element>();
    const stickyEls              = new Set<Element>();
    const hiddenMotionEls        = new Set<Element>();
    const sameTurnTimers         = new Set<ReturnType<typeof setTimeout>>();
    let observedWeakRefs: Array<WeakRef<Element>> = [];
    let nextWeakRefCompactAt = OBSERVED_WEAKREF_COMPACT_THRESHOLD;
    const dirtyEls               = new Set<Element>();
    const dirtyStyleEls          = new Set<Element>();
    const mutationStyleEls       = new Set<Element>();
    const dirtySubtrees          = new Set<Element>();
    const microTargets           = new Set<Element>();
    const scrollTaintedUntil     = new Map<number, number>();
    const scrollHoverFirstIds    = new Set<number>();
    const lastScrollWallByTarget = new Map<number, number>();
    const lastScrollByTarget     = new Map<number, ScrollPairTuple>();
    const lastInputByTarget      = new Map<number, string>();
    const pendingScroll          = new Map<number, PendingScrollTuple>();
    const scrollTimers           = new Map<number, ReturnType<typeof setTimeout>>();

    const inFlightMotion        = new Set<number>();
    const activeTransitions     = new Map<number, ActiveTransTuple>();
    const motionMutations       = new Map<number, MotionMutTuple>();
    const styleMutations        = new Map<Element, StyleMutCountTuple>();
    const pendingTransitions    = new Map<Element, PendingTransTuple>();
    const pendingTransitionEnds = new Map<Element, number>();
    const pendingAnimStarts     = new Map<Element, number>();
    const pendingAnimEnds       = new Map<Element, number>();
    const activeAnims           = new Map<Element, ActiveAnimTuple>();
    const pendingHover          = new Set<Element>();
    const pendingHoverRec       = new Set<Element>();
    const pendingHoverChain     = new Set<Element>();
    const hoverTainted          = new Set<Element>();
    const lastMotionEnd         = new Map<number, LastMotionTuple>();

    const inFlightMotionCols = [
        inFlightMotion,
        activeTransitions,
        motionMutations,
        styleMutations,
        pendingTransitions,
        pendingTransitionEnds,
        pendingAnimStarts,
        pendingAnimEnds
    ];
    const runtimeQueueCols = [ ...inFlightMotionCols, activeAnims, pendingHover, pendingHoverRec, pendingHoverChain, hoverTainted, lastMotionEnd ];
    const boxStateCols     = [ knownBoxes, knownElements, lastBoxSyncTs, hiddenIds, ancHiddenIds, dormantIds ];

    let nextNodeId = 1;
    let isRecording = false;
    let sessionId!: string;
    let startedAt!: number;
    let nextFrame!: number;
    let dict!: SessionDictionaryState;
    let confirmedDict!: SessionDictionaryState;
    let confirmedFrame!: number;
    let unconfirmed!: UnconfirmedTuple[];
    let lookahead!: StagedTuple[];
    let watermarkTs!: number;
    let settledSnapCache: ReplaySnapshotEvent | null;
    let hasSettledStage!: boolean;
    let settledTs!: number;
    let settledVw!: number;
    let settledVh!: number;
    let settledSx!: number;
    let settledSy!: number;
    let settledBg!: string;
    let lastPageBg!: string;
    let settledFonts!: string;
    let lastFontCss!: string;
    let settledDom!: number;
    let settledSkip!: number;
    let settledAnims!: ReplayAnimationEvent[];
    let needsPostTruncKf!: boolean;
    let healingPostTrunc!: boolean;
    let suppressReads!: boolean;
    let drainingDirty!: boolean;
    let settlingLookahead!: boolean;
    let emittingKf!: boolean;
    let inCallback!: boolean;
    let scanCtx!: IncrementalScanContext;
    let rootStyle: VisualStyleRecord | undefined;
    let rootProbe: VisualStyleRecord | undefined;
    let rootStyleDirty!: boolean;
    let cachedStyles: Record<number, VisualStyleRecord> | null;
    let cachedStylesVer!: number;
    let cachedStylesBytes!: number;
    let cachedStylesBytesVer!: number;
    let eventsByteSum!: number;
    let latestTs!: number;
    let events!: ReplayEvent[];
    let pendingChunk!: ReplayEvent[];
    let totalDomNodes!: number;
    let skippedNodes!: number;
    let errorCount!: number;
    let mutatedNodes!: WeakSet<Node>;
    let observedEls!: WeakSet<Element>;
    let resizeObserved!: WeakSet<Element>;
    let hydratedEls!: WeakSet<Element>;
    let subtreeInvalidatedEls!: WeakSet<Element>;
    let hoverCleanEls!: WeakSet<Element>;
    let styleWriteTs!: WeakMap<Element, number>;
    let microFocusOnly!: boolean;
    let hadChildList!: boolean;
    let hadChildRemoval!: boolean;
    let sheetInvalid!: boolean;
    let needsSweep!: boolean;
    let lastPtrWall!: number;
    let lastScrollWall!: number;
    let ptrX!: number;
    let ptrY!: number;
    let lastHoveredIds!: number[];
    let lastHoverTs!: number;
    let suppressHover!: boolean;

    let compactor            : CompactorWorkerClient | null = null;
    let cancelIdle           : (() => void ) | null = null;
    let cancelMicro          : (() => void ) | null = null;
    let microToken           = 0;
    let microOriginTs        = 0;
    let animSampleTimer      : ReturnType<typeof setTimeout> | null = null;
    let motionSettleTimer    : ReturnType<typeof setTimeout> | null = null;
    let hoverSuppressTimer   : ReturnType<typeof setTimeout> | null = null;
    let chunkTimer           : ReturnType<typeof setInterval> | null = null;
    let mutationObserver     : MutationObserver | null = null;
    let headMutationObserver : MutationObserver | null = null;
    let pageMutationObserver : MutationObserver | null = null;
    let intersectionObserver : IntersectionObserver | null = null;
    let resizeObserver       : ResizeObserver | null = null;
    let prevConsoleErr       : (( ...args: unknown[]) => void ) | null = null;
    let installedConErr      : (( ...args: unknown[]) => void ) | null = null;
    let deactivateConErr     : (() => void ) | null = null;
    let deactivateHistory    : (() => void ) | null = null;
    let listeners            : ListenerReg[] = [];

    const allocSessionId = (): string =>
        globalThis.crypto?.randomUUID?.()
        ?? `replay-${Date.now().toString( 36 )}-${( ++fallbackSessionCounter ).toString( 36 )}-${Math.random().toString( 36 ).slice( 2, 10 )}`;

    const now = (): number => max( 0, Date.now() - startedAt );

    const runSuppressed = <T>( fn: () => T ): T =>
    {
        const prev    = suppressReads;
        suppressReads = true;

        try
        {
            return fn();
        }
        finally
        {
            suppressReads = prev;
        }
    };

    const runUserCallback = ( fn: () => void ): void =>
    {
        inCallback = true;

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
            inCallback = false;
        }
    };

    const setConfirmed = ( d: SessionDictionaryState, fn: number ): void =>
    {
        confirmedDict  = cloneSessionDictionaryState( d );
        confirmedFrame = fn;
    };

    const shiftConfirmed = (): void =>
    {
        while( unconfirmed[ 0 ]?.[ 4 ])
        {
            const c = unconfirmed.shift()!;
            setConfirmed( c[ 2 ], c[ 0 ]);
        }
    };

    const mergeUnconfirmed = ( clonePending: boolean ): ReplayEvent[] =>
    {
        const out: ReplayEvent[] = [];

        for( const u of unconfirmed )
        {
            for( const ev of u[ 1 ]){ insertReplayEventSorted( out, ev ) }
        }

        for( const ev of pendingChunk )
        {
            insertReplayEventSorted( out, clonePending ? cloneReplayEvent( ev, 0 ) : ev );
        }

        return out;
    };

    const clearStyleFlags = ( checkQueues = false ): void =>
    {
        if( !checkQueues || ( dirtyEls.size === 0 && scanCtx.pendingExpandElements.size === 0 ))
        {
            clearCols([ dirtySubtrees, mutationStyleEls ]);
            sheetInvalid = false;
        }
    };

    const getNodeId = ( node: Node ): number =>
    {
        let id = nodeToId.get( node );

        if( id === undefined )
        {
            id = nextNodeId++;
            nodeToId.set( node, id );
        }

        if( node.nodeType === 1 && scanCtx )
        {
            scanCtx.idByElement.set( node as Element, id );

            if( id >= scanCtx.nextLocalId ){ scanCtx.nextLocalId = id + 1 }
        }

        return id;
    };

    const observeIntersection = ( el: Element ): void =>
    {
        if( intersectionObserver && !observedEls.has( el ))
        {
            observedEls.add( el );

            if( typeof WeakRef === 'function' )
            {
                observedWeakRefs.push( new WeakRef( el ));

                if( observedWeakRefs.length > nextWeakRefCompactAt )
                {
                    observedWeakRefs     = observedWeakRefs.filter(( ref ) => Boolean( ref.deref()));
                    nextWeakRefCompactAt = max( OBSERVED_WEAKREF_COMPACT_THRESHOLD, observedWeakRefs.length * 2 );
                }
            }

            intersectionObserver.observe( el );
        }
    };

    const walkToRoot = ( start: Element | null, visit: ( el: Element, id: number | undefined ) => boolean | void ): void =>
    {
        for( let cur = start; cur; cur = cur === root ? null : cur.parentElement )
        {
            if( visit( cur, nodeToId.get( cur ))){ return }
        }
    };

    const hasDirtySubtreeAncestor = ( el: Element ): boolean =>
    {
        if( dirtySubtrees.size === 0 ){ return false }

        let hit = false;
        walkToRoot( el, ( c ) => ( hit = dirtySubtrees.has( c )));

        return hit;
    };

    const isElementStyleDirty = ( el: Element ): boolean =>
        sheetInvalid || dirtyStyleEls.has( el ) || hasDirtySubtreeAncestor( el );

    const scanOpts: ScanViewportOptions =
    {
        ...options,
        viewportMarginPx          : viewportMarginPx,
        viewportMarginXPx         : viewportMarginXPx,
        styleRegistry             : styleRegistry,
        ignoreSelector            : ignoreSelector,
        everPasswordNodeIds       : new Set(),
        canvasLastCaptureByNodeId : canvasLastCap,
        canvasDataUrlByNodeId     : canvasDataUrl,
        inheritedCache            : inheritedCache,
        preserveStyleForBoxId     : ( boxId, el ) =>
        {
            if( inFlightMotion.has( boxId )){ return knownBoxes.get( boxId )?.styleId }

            if( isElementStyleDirty( el ))
            {
                dirtyStyleEls.delete( el );

                return undefined;
            }

            const prev = knownBoxes.get( boxId );

            if( !prev || prev.tag === 'canvas' || scrollHoverFirstIds.has( boxId ) || !hydratedEls.has( el ))
            {
                return undefined;
            }

            const until   = scrollTaintedUntil.get( boxId );
            const tainted = until !== undefined && ( scanOpts.nowMs ?? 0 ) < until;

            if( until !== undefined && !tainted ){ scrollTaintedUntil.delete( boxId ) }

            return (
                suppressHover
                || tainted
                || inheritedCache.has( boxId )
                || lastHoveredIds.includes( boxId )
                || isElHovered( el, prev )
            )
                ? prev.styleId
                : undefined;
        },
        getNodeId     : getNodeId,
        allocPseudoId : (): number =>
        {
            const id = nextNodeId++;

            if( scanCtx && id >= scanCtx.nextLocalId ){ scanCtx.nextLocalId = id + 1 }

            return id;
        },
        onElementVisited  : observeIntersection,
        onElementHydrated : ( el ) =>
        {
            hydratedEls.add( el );
        },
        onStickyElement : ( el, sticky ) =>
        {
            if( sticky ){ stickyEls.add( el ) }
            else { stickyEls.delete( el ) }
        }
    };

    const isPasswordType = ( v: string | null | undefined ): boolean => v?.trim().toLowerCase() === 'password';

    const isPasswordInput = ( el: Element ): boolean =>
        el.tagName.toLowerCase() === 'input'
        && ( isPasswordType( el.getAttribute( 'type' )) || isPasswordType(( el as HTMLInputElement ).type ));

    const markPasswordInputsInSubtree = ( el: Element | null ): void =>
    {
        if( !el ){ return }

        for( const inp of [ el, ...( el.firstElementChild ? fromIter( el.getElementsByTagName( 'input' )) : []) ])
        {
            if( isPasswordInput( inp )){ scanOpts.everPasswordNodeIds?.add( getNodeId( inp )) }
        }
    };

    const getCachedStyles = (): Record<number, VisualStyleRecord> =>
    {
        const ver = styleRegistry.cacheVersion;

        if( !cachedStyles || cachedStylesVer !== ver )
        {
            cachedStyles    = styleRegistry.exportStyles();
            cachedStylesVer = ver;
        }

        return cachedStyles;
    };

    const resolveStyle = ( styleId: number ): VisualStyleRecord | undefined =>
        styleId === 0 ? {} : ( styleRegistry.getStyle( styleId ) ?? resolveEffectiveStyleRecord( styleId, getCachedStyles()));

    const keyframer    = new AdaptiveKeyframer( options.keyframeBudget );
    const ringBuffer   = new RollingRingBuffer( rawRing === 0 ? Number.MAX_SAFE_INTEGER : rawRing );
    const flawDetector = new FlawDetector({
        onFlaw : ( event: ReplayFlawEvent, meta: FlawEmitMeta ): void =>
        {
            if( !isRecording ){ return }

            if( mode === MODE_RING )
            {
                flawContinuations.set( `${event.kind}:${event.timestamp}`, event.clickCount ?? 1 );

                if( flawContinuations.size > 64 )
                {
                    const minTs = ringBuffer.sessionOffsetMs;

                    for( const key of flawContinuations.keys())
                    {
                        const sep = key.lastIndexOf( ':' );

                        if( sep >= 0 && Number( key.slice( sep + 1 )) < minTs ){ flawContinuations.delete( key ) }
                    }
                }
            }

            if( mode === MODE_CONT && event.kind === REPLAY_FLAW_KIND.REPEATED_NON_CLICKABLE ){ rageBurst = [ event.timestamp, now() ] }

            if( !meta.isContinuation )
            {
                pushEvent( cloneReplayEvent( event, 0 ));
            }
            else if( event.clickCount !== undefined )
            {
                const isTargetFlaw = ( ev: ReplayEvent ): ev is ReplayFlawEvent =>
                    ev.type === T_FLAW && ev.kind === event.kind && ev.timestamp === event.timestamp;
                const lists        = [ lookahead.map(( l ) => l[ 0 ]), events, pendingChunk ];
                let inUnsent       = false;

                for( const list of [ lists[ 0 ]!, pendingChunk ])
                {
                    if( list.some( isTargetFlaw )){ inUnsent = true }
                }

                for( const list of lists )
                {
                    const hit = findLast( list, isTargetFlaw );

                    if( hit ){ hit.clickCount = event.clickCount }
                }

                // A chunk that already left cannot be amended, so the raised count rides the next one
                if( !inUnsent )
                {
                    const carryTs = rageCarry?.[ 0 ] === event.timestamp ? rageCarry[ 1 ] : undefined;
                    const isCarry = ( ev: ReplayEvent ): ev is ReplayFlawEvent =>
                        ev.type === T_FLAW && ev.kind === event.kind && ev.timestamp === carryTs;
                    let carryPending = carryTs !== undefined && pendingChunk.some( isCarry );

                    if( !carryPending && carryTs !== undefined )
                    {
                        for( const entry of lookahead )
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
                        const carried = cloneReplayEvent( event, 0 ) as ReplayFlawEvent;
                        carried.timestamp = now();
                        rageCarry         = [ event.timestamp, carried.timestamp ];
                        pushEvent( carried );
                    }
                }
            }

            if( event.priority === REPLAY_FLAW_PRIORITY.HIGH ){ scheduleHighPrioRingClip() }
        },
        resolveStyle : resolveStyle,
        now          : now,
        thresholds   : options.flawThresholds,
        isRelatedBox : ( boxId: number, el: Element ): boolean =>
        {
            const boxEl = knownElements.get( boxId );

            return Boolean( boxEl && ( boxEl === el || boxEl.contains( el ) || el.contains( boxEl )));
        }
    });
    const makeTransport = (): ReplayTransport => new ReplayTransport({
        ...options,
        ...options.flawThresholds,
        now : () => Date.now()
    });
    let transport         = makeTransport();
    let transportDisposed = false;

    const resetSessionVars = (): void =>
    {
        sessionId        = allocSessionId();
        startedAt        = Date.now();
        nextFrame        = 1;
        dict             = createSessionDictionaryState();
        confirmedDict    = createSessionDictionaryState();
        unconfirmed      = [];
        lookahead        = [];
        settledAnims     = [];
        events           = [];
        pendingChunk     = [];
        lastHoveredIds       = [];
        observedWeakRefs     = [];
        nextWeakRefCompactAt = OBSERVED_WEAKREF_COMPACT_THRESHOLD;
        settledSnapCache = cachedStyles = null;
        settledBg        = lastPageBg = settledFonts = lastFontCss = '';
        rootStyle        = rootProbe = undefined;
        rootStyleHistory = [];
        rageBurst        = null;
        rageCarry        = null;
        microFocusOnly   = true;
        mutatedNodes          = new WeakSet();
        observedEls           = new WeakSet();
        resizeObserved        = new WeakSet();
        hydratedEls           = new WeakSet();
        subtreeInvalidatedEls = new WeakSet();
        hoverCleanEls         = new WeakSet();
        styleWriteTs          = new WeakMap();

        confirmedFrame = settledTs = settledVw = settledVh = settledSx = settledSy = settledDom = settledSkip =
            cachedStylesBytes = eventsByteSum = latestTs = totalDomNodes = skippedNodes = errorCount = 0;
        cachedStylesVer = cachedStylesBytesVer = -1;
        watermarkTs = lastPtrWall = lastScrollWall = lastHoverTs = -Infinity;
        ptrX = ptrY = NaN;
        hasSettledStage = needsPostTruncKf = healingPostTrunc = suppressReads = drainingDirty = settlingLookahead =
            emittingKf = inCallback = hadChildList = hadChildRemoval = sheetInvalid = needsSweep = suppressHover = rootStyleDirty = false;

        clearCols([
            ...runtimeQueueCols,
            ...boxStateCols,
            settledBoxesById,
            settledVisIds,
            dirtyEls,
            dirtyStyleEls,
            mutationStyleEls,
            dirtySubtrees,
            microTargets,
            inheritedCache,
            scrollTaintedUntil,
            scrollHoverFirstIds,
            lastScrollWallByTarget,
            lastScrollByTarget,
            lastInputByTarget,
            pendingScroll,
            leadWakeTs,
            pendingLeadDormancy,
            nestedLeadProbe,
            nestedLeadHeld,
            stickyEls,
            hiddenMotionEls,
            visibleIds,
            flawContinuations,
            canvasLastCap,
            canvasDataUrl,
            styleRegistry
        ]);

        scanOpts.nowMs             = startedAt;
        scanOpts.baselineRootStyle = undefined;
        scanCtx                    = createIncrementalScanContext( root as HTMLElement, scanOpts );
    };

    resetSessionVars();

    const resetCaptureState = (): void =>
    {
        transport.resetSession();
        resetSessionVars();
        keyframer.reset();
        ringBuffer.clear();
        flawDetector.reset();
    };

    const setCompactor = ( active: boolean ): void =>
    {
        if( compactor )
        {
            try
            {
                compactor.destroy();
            }
            catch
            {
                // Isolate worker teardown errors
            }

            compactor = null;
        }

        if( active )
        {
            compactor = new CompactorWorkerClient({ onEvents : ( evs ) => ingestCompactedEvents( evs ) });
        }
    };

    const settleCompactor = ( upToTs: number, final = false ): void =>
    {
        if( compactor ){ ingestCompactedEvents( compactor.settleNow( upToTs, final )) }
    };

    const enqueueCompactor = ( items: CompactorInputItem[], ts = now()): void =>
    {
        if( compactor && items.length > 0 ){ compactor.enqueue( items, ts ) }
    };

    const clearIdle = (): void =>
    {
        cancelIdle?.();
        cancelIdle = null;
    };

    const clearMicro = ( reset = true ): void =>
    {
        cancelMicro?.();
        cancelMicro = null;

        if( reset )
        {
            microTargets.clear();
            microFocusOnly = true;
        }
    };

    const isRageBurstHeld = ( nowTs = now()): boolean =>
        Boolean(
            rageBurst
            && nowTs - rageBurst[ 1 ] <= rageWindowMs
            && nowTs - rageBurst[ 0 ] < RAGE_BURST_HOLD_MAX_MS
            && pendingChunk.some(( ev ) => ev.type === T_FLAW && ev.timestamp === rageBurst![ 0 ])
        );

    const armChunkTimer = ( active = isRecording ): void =>
    {
        clearInterval( chunkTimer ?? undefined );
        chunkTimer = null;

        if( active && mode === MODE_CONT && chunkIntervalMs > 0 && transport.hasSink )
        {
            chunkTimer = setInterval(() =>
            {
                if( !isRecording || !transport.hasSink || mode !== MODE_CONT ){ return }

                const wm = max( watermarkTs, now() - lookaheadWindowMs );

                if( wm >= 0 )
                {
                    runSuppressed(() =>
                    {
                        flushPendingScrollEvents( wm );
                        settleCompactor( wm, false );
                        settleLookaheadUpTo( wm );
                    });
                }

                // A dispatched chunk cannot be amended: hold it while a rage-click burst in it is still raising clickCount
                if( isRageBurstHeld()){ return }

                void takeAndDispatchPendingChunk();
            }, chunkIntervalMs );
        }
    };

    const clearAllTimers = (): void =>
    {
        clearIdle();
        clearMicro();
        syncAnimTimer( true );
        armChunkTimer( false );
        clearTimeout( motionSettleTimer ?? undefined );
        motionSettleTimer = null;
        clearTimeout( hoverSuppressTimer ?? undefined );
        hoverSuppressTimer = null;

        for( const t of sameTurnTimers ){ clearTimeout( t ) }

        sameTurnTimers.clear();
        flushPendingScrollEvents( Infinity, true );
    };

    const commitPendingScroll = ( key: number, wall = Date.now(), fresh = false ): void =>
    {
        const t = scrollTimers.get( key );

        if( t !== undefined )
        {
            clearTimeout( t );
            scrollTimers.delete( key );
        }

        const s = pendingScroll.get( key );
        pendingScroll.delete( key );

        if( !s || !isRecording ){ return }

        const [ el, ts, tid, lastSx, lastSy ] = s;
        let sx = lastSx;
        let sy = lastSy;

        if( el )
        {
            if( !el.isConnected ){ return }

            if( !suppressReads && !fresh )
            {
                sy = round( el.scrollTop || 0 );
                sx = round( el.scrollLeft || 0 );
            }

            const known = tid !== undefined ? knownBoxes.get( tid ) : undefined;

            if( known )
            {
                known.scrollable = true;
                known.scrollTop  = sy;
                known.scrollLeft = sx;

                if( !suppressReads ){ syncScanBox( known ) }
            }
        }
        else if( !suppressReads && !fresh )
        {
            ({ scrollX : sx, scrollY : sy } = readWindowScroll());
        }

        const prev = lastScrollByTarget.get( key );

        if( prev?.[ 0 ] === sx && prev[ 1 ] === sy ){ return }

        lastScrollWallByTarget.set( key, wall );
        lastScrollByTarget.set( key, [ sx, sy ]);

        if( stickyEls.size > 0 )
        {
            let queuedSticky = false;

            for( const stickyEl of fromIter( stickyEls ))
            {
                if( !isConnectedInRoot( stickyEl ) || isIgnored( stickyEl ))
                {
                    stickyEls.delete( stickyEl );

                    continue;
                }

                if( !el || el.contains( stickyEl ))
                {
                    dirtyEls.add( stickyEl );
                    queuedSticky = true;
                }
            }

            if( queuedSticky ){ scheduleIdleWork() }
        }

        pushEvent({
            type      : T_SCROLL,
            timestamp : ts,
            scrollX   : sx,
            scrollY   : sy,
            ...( tid !== undefined ? { targetId : tid } : {})
        });
    };

    const flushPendingScrollEvents = ( maxTs = Infinity, drop = false ): void =>
    {
        const all = drop || !isFin( maxTs );

        if( all )
        {
            for( const t of scrollTimers.values()){ clearTimeout( t ) }

            scrollTimers.clear();
        }

        if( drop || !isRecording )
        {
            if( all ){ pendingScroll.clear() }

            return;
        }

        const wall = Date.now();

        for( const [ key, sample ] of fromIter( pendingScroll ))
        {
            if( sample[ 1 ] <= maxTs ){ commitPendingScroll( key, wall ) }
        }
    };

    const isIgnored = ( el: Element | null | undefined ): boolean =>
        isIgnoredNode( el, ignoreSelector );

    // Moves cannot encode "parent removed" (absent fields are skipped on fold), so a real DOM re-root, an evicted/unretained
    // parent, or a visibility:hidden parent (display !== 'none') needs a full upsert; display:none parents hide their subtree via hiddenIds.
    const leftOldParent = ( prev: VisualBox, next: VisualBox, el: Element | null | undefined ): boolean =>
    {
        if( prev.parentId === undefined || next.parentId !== undefined ){ return false }

        const oldParentEl = knownElements.get( prev.parentId );

        return (
            !oldParentEl
            || !el
            || !oldParentEl.contains( el )
            || ancHiddenIds.has( prev.parentId )
            || ( hiddenIds.has( prev.parentId ) && getComp( oldParentEl )?.display !== 'none' )
        );
    };

    const inRoot = ( el: Element | null | undefined ): el is Element =>
        Boolean( el && root && root.contains( el ) && !isIgnored( el ));

    const isConnectedInRoot = ( el: Element | null | undefined ): el is Element =>
        Boolean( el && el.isConnected && root && root.contains( el ));

    // A style is droppable only once a later change already covers the oldest timestamp a future frame can ask for
    const oldestRootStyleQuery = (): number =>
    {
        let oldest    = events[ 0 ]?.timestamp ?? Infinity;
        const pending = pendingChunk[ 0 ]?.timestamp;
        const unconf  = unconfirmed[ 0 ]?.[ 1 ][ 0 ]?.timestamp;

        if( pending !== undefined && pending < oldest ){ oldest = pending }

        if( unconf !== undefined && unconf < oldest ){ oldest = unconf }

        if( mode === MODE_RING )
        {
            const ringTs = ringBuffer.sessionOffsetMs;

            if( ringTs < oldest ){ oldest = ringTs }
        }

        return isFin( oldest ) ? oldest : 0;
    };

    const trimRootStyleHistory = (): void =>
    {
        const keepFrom = oldestRootStyleQuery();

        while( rootStyleHistory.length > 1 && rootStyleHistory[ 1 ]![ 0 ] <= keepFrom ){ rootStyleHistory.shift() }
    };

    // Frame headers describe the frame start, not the flush moment: keep when each root style took effect
    const noteRootStyle = ( ts: number ): void =>
    {
        if( !rootStyle ){ return }

        rootStyleHistory.push([ ts, rootStyle ]);
        trimRootStyleHistory();
    };

    const rootStyleAt = ( ts: number ): VisualStyleRecord | undefined =>
    {
        trimRootStyleHistory();
        let hit = rootStyleHistory[ 0 ]?.[ 1 ] ?? rootStyle;

        for( const [ t, style ] of rootStyleHistory )
        {
            if( t > ts ){ break }

            hit = style;
        }

        return hit;
    };

    const pushRootCarrier = ( ts: number ): void =>
    {
        pushEvent({ type : T_RESIZE, timestamp : ts, ...readViewportSize(), ...( rootStyle ? { rootStyle : { ...rootStyle } } : {}) });
    };

    const adoptRootStyle = ( style: VisualStyleRecord ): void =>
    {
        rootStyle = { ...style };
        rootProbe = extractRootInheritedStyle( root );
        noteRootStyle( now());
    };

    const refreshRootStyle = ( ts = now()): boolean =>
    {
        if( !rootStyle || !rootProbe ){ return false }

        const next   = extractRootInheritedStyle( root ) as Record<string, string | undefined>;
        const prev   = rootProbe as Record<string, string | undefined>;
        const merged = { ...rootStyle } as Record<string, string | undefined>;
        let changed  = false;

        for( const key of new Set([ ...objKeys( prev ), ...objKeys( next ) ]))
        {
            if( prev[ key ] === next[ key ]){ continue }

            changed = true;

            if( next[ key ] === undefined ){ delete merged[ key ] }
            else { merged[ key ] = next[ key ] }
        }

        rootProbe = next as VisualStyleRecord;

        if( !changed ){ return false }

        rootStyle         = merged as VisualStyleRecord;
        scanCtx.rootStyle = { ...rootStyle };
        noteRootStyle( ts );

        return true;
    };

    const refreshScanOptions = (): { viewportW : number, viewportH : number, scrollX : number, scrollY : number } =>
    {
        const geom = { ...readViewportSize(), ...readWindowScroll() };
        objAssign( scanOpts, { baselineRootStyle : rootStyle, nowMs : Date.now() }, geom );
        scanCtx.options = scanOpts;

        return geom;
    };

    const normalizeBoxGeometry = (
        box: VisualBox,
        el: Element,
        scrollX: number,
        scrollY: number,
        preRect?: DOMRect,
        parentPreRect?: DOMRect
    ): void =>
    {
        const bcr = preRect ?? el.getBoundingClientRect();

        if( bcr.width > 0 || bcr.height > 0 ){ return }

        if( normTf( resolveStyle( box.styleId )?.transform ) !== 'none' )
        {
            const rect = getElementRect( el, bcr );
            const pEl  = box.parentId !== undefined ? ( scanCtx.elementById.get( box.parentId ) ?? knownElements.get( box.parentId )) : undefined;
            const pRec = pEl ? getElementRect( pEl, parentPreRect ) : null;
            box.x      = pRec ? round( rect.left - pRec.left ) : rect.left;
            box.y      = pRec ? round( rect.top - pRec.top ) : rect.top;
            box.w      = rect.width || box.w;
            box.h      = rect.height || box.h;
        }
        else if( box.parentId === undefined && !box.fixed && ( scrollX || scrollY ))
        {
            box.x -= scrollX;
            box.y -= scrollY;
        }
    };

    const syncScanBox = ( box: VisualBox ): void =>
    {
        scanCtx.boxById.set( box.id, { ...box });
    };

    const setKnownElement = ( id: number, el: Element ): void =>
    {
        knownElements.set( id, el );

        if( resizeObserver && !resizeObserved.has( el ))
        {
            resizeObserved.add( el );
            resizeObserver.observe( el );
        }
    };

    const saveKnownBox = ( box: VisualBox, syncTs?: number, syncScan = true ): void =>
    {
        knownBoxes.set( box.id, { ...box });

        if( syncScan ){ syncScanBox( box ) }

        if( syncTs !== undefined ){ lastBoxSyncTs.set( box.id, syncTs ) }
    };

    const markBoxVisible = ( boxId: number ): void =>
    {
        visibleIds.add( boxId );
        deleteFromCols([ hiddenIds, ancHiddenIds, dormantIds ], boxId );
    };

    const evictKnownBox = ( boxId: number, removedOut?: number[]): void =>
    {
        const pseudoHost = scanCtx.pseudoHostById.get( boxId );

        if( pseudoHost !== undefined )
        {
            scanCtx.pseudoHostById.delete( boxId );

            for( const which of PSEUDO_KINDS )
            {
                const key = `${pseudoHost}:${which}`;

                if( scanCtx.pseudoIdByKey.get( key ) === boxId ){ scanCtx.pseudoIdByKey.delete( key ) }
            }
        }
        else
        {
            for( const which of PSEUDO_KINDS )
            {
                const key = `${boxId}:${which}`;
                const pid = scanCtx.pseudoIdByKey.get( key );

                if( pid !== undefined )
                {
                    scanCtx.pseudoIdByKey.delete( key );
                    scanCtx.pseudoHostById.delete( pid );

                    if( removedOut && knownBoxes.has( pid )){ removedOut.push( pid ) }

                    evictKnownBox( pid );
                }
            }
        }

        const el = knownElements.get( boxId );

        if( el )
        {
            resizeObserved.delete( el );
            resizeObserver?.unobserve( el );
            deleteFromCols([
                dirtyEls,
                dirtyStyleEls,
                mutationStyleEls,
                dirtySubtrees,
                microTargets,
                pendingHover,
                pendingHoverRec,
                pendingHoverChain,
                hoverTainted,
                activeAnims,
                styleMutations,
                pendingTransitions,
                pendingTransitionEnds,
                pendingAnimStarts,
                pendingAnimEnds,
                pendingLeadDormancy,
                nestedLeadProbe,
                nestedLeadHeld,
                stickyEls,
                hiddenMotionEls,
                scanCtx.hiddenSubtreeElements,
                scanCtx.pendingExpandElements
            ], el );
        }

        if( boxId !== 0 )
        {
            deleteFromCols([ lastScrollWallByTarget, lastScrollByTarget ], boxId );
        }

        deleteFromCols([
            ...boxStateCols,
            visibleIds,
            lastMotionEnd,
            inheritedCache,
            canvasLastCap,
            canvasDataUrl,
            scrollTaintedUntil,
            scrollHoverFirstIds,
            lastInputByTarget,
            leadWakeTs,
            scanCtx.boxById,
            scanCtx.elementById,
            scanCtx.inheritedByBoxId
        ], boxId );
    };

    const transitionBoxToDormant = ( boxId: number, removals: number[]): boolean =>
    {
        let needsReparent = false;
        deleteFromCols([ visibleIds, hiddenIds, ancHiddenIds ], boxId );

        if( !dormantIds.has( boxId ))
        {
            dormantIds.add( boxId );

            while( dormantIds.size > maxDormantBoxes )
            {
                const oldest = dormantIds.values().next();

                if( oldest.done ){ break }

                const id = oldest.value;
                const el = knownElements.get( id );

                if( el ){ deleteFromCols([ hydratedEls, scanCtx.visitedElements ], el ) }

                evictKnownBox( id, removals );
                removals.push( id );

                const evictQueue = [ id ];

                for( let qi = 0; qi < evictQueue.length; qi++ )
                {
                    const parentId = evictQueue[ qi ]!;

                    for( const [ cid, cbox ] of fromIter( knownBoxes ))
                    {
                        if( cbox.parentId !== parentId ){ continue }

                        if( scanCtx.pseudoHostById.has( cid ))
                        {
                            evictKnownBox( cid );
                            removals.push( cid );

                            continue;
                        }

                        const cel = knownElements.get( cid );

                        if( cel ){ deleteFromCols([ hydratedEls, scanCtx.visitedElements ], cel ) }

                        if( dormantIds.has( cid ))
                        {
                            evictKnownBox( cid, removals );
                            removals.push( cid );
                            evictQueue.push( cid );
                        }
                        else if( cel && isConnectedInRoot( cel ))
                        {
                            dirtyEls.add( cel );
                            needsReparent = true;
                        }
                    }
                }
            }
        }

        return needsReparent;
    };

    const reconcileUnscannedBox = (
        prevId: number,
        nowTs: number,
        hidCache: Map<Element, boolean>,
        removals: number[],
        hidOut?: number[],
        preRect?: DOMRect
    ): void =>
    {
        const isInc = hidOut !== undefined;
        const el    = knownElements.get( prevId );

        // Synthetic pseudo-element boxes have no DOM node of their own, once the scanner drops them they are gone
        if( scanCtx.pseudoHostById.has( prevId ))
        {
            evictKnownBox( prevId );
            removals.push( prevId );

            return;
        }

        if( !isConnectedInRoot( el ) || ( isInc && isIgnored( el )))
        {
            finalizeMotionBeforeRemoval( prevId, nowTs, el );
            evictKnownBox( prevId, removals );
            removals.push( prevId );

            return;
        }

        if( !isInc ){ visibleIds.delete( prevId ) }

        const prevBox        = knownBoxes.get( prevId );
        let state: 0 | 1 | 2 = 0;

        try
        {
            for( let cur: Element | null = el; cur && cur !== root && cur !== document.documentElement; cur = cur.parentElement )
            {
                let hid = hidCache.get( cur );

                if( hid === undefined )
                {
                    const c = getComp( cur );
                    hid     = Boolean( c && (
                        !isVisibleComputed( c )
                        || isZeroOpacity( c )
                        || ( isNonVisibleOverflow( c ) && (( r ) => r.width <= 0 || r.height <= 0 )( getElementRect( cur )))
                    ));
                    hidCache.set( cur, hid );
                }

                if( hid )
                {
                    const curId = cur !== el ? nodeToId.get( cur ) : undefined;

                    for( let pid = curId !== undefined && knownBoxes.has( curId ) ? prevBox?.parentId : undefined; pid !== undefined; pid = knownBoxes.get( pid )?.parentId )
                    {
                        if( pid === curId )
                        {
                            state = 2;

                            break;
                        }
                    }

                    if( state === 2 ){ break }

                    state = 1;
                }
            }
        }
        catch
        {
            if( isInc ){ return }

            state = 0;
        }

        if( state !== 0 )
        {
            if( inFlightMotion.has( prevId )){ finalizeMotionBeforeRemoval( prevId, nowTs, el ) }

            if( isInc && ( hiddenIds.has( prevId ) || ancHiddenIds.has( prevId ))){ return }

            visibleIds.delete( prevId );
            dormantIds.delete( prevId );

            if( state === 2 ){ ancHiddenIds.add( prevId ) }
            else
            {
                hiddenIds.add( prevId );

                if( isInc ){ hidOut.push( prevId ) }
                else
                {
                    const known = knownBoxes.get( prevId );

                    if( known ){ known.hidden = true }
                }
            }

            return;
        }

        if( inFlightMotion.has( prevId )){ return }

        if( isInc && preRect )
        {
            const vw     = typeof window !== 'undefined' ? window.innerWidth || 0 : 0;
            const vh     = typeof window !== 'undefined' ? window.innerHeight || 0 : 0;
            const zeroSz = preRect.width <= 0 || preRect.height <= 0;
            const inLead = !zeroSz && vw > 0 && vh > 0
                && preRect.bottom >= -viewportMarginPx && preRect.top <= vh + viewportMarginPx
                && preRect.right >= -viewportMarginXPx && preRect.left <= vw + viewportMarginXPx
                && ( !hasScrollableKnownAncestor( el ) || isInScrollableAncestorLead( el, preRect, vw, vh, viewportMarginXPx, viewportMarginPx ));

            if( zeroSz || inLead )
            {
                deleteFromCols([ hydratedEls, scanCtx.visitedElements ], el );
                evictKnownBox( prevId, removals );
                removals.push( prevId );

                return;
            }
        }

        transitionBoxToDormant( prevId, removals );
    };

    const ingestDiscoveredAnimatedAndHovered = (
        animEls: Iterable<Element>,
        hoverEls: Iterable<Element>,
        nowTs: number
    ): void =>
    {
        for( const el of animEls ){ enrollActiveAnimatedElement( el, nowTs ) }

        if( !suppressHover )
        {
            for( const el of hoverEls )
            {
                const id = nodeToId.get( el );

                if( id !== undefined && !scrollHoverFirstIds.has( id )){ hoverTainted.add( el ) }
            }
        }
    };

    const applyIncrementalScanResult = (
        slices: readonly ScanSliceLike[],
        nowTs: number,
        checkDisconnectedAll: boolean
    ): ReplayPatchEvent | null =>
    {
        const upsertsById = new Map<number, VisualBox>();
        const removedSet  = new Set<number>();
        const rectsById   = new Map<number, DOMRect>();
        let mountedNew    = false;

        expireHoverSuppress();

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
        const hadChild             = hadChildList;
        const sweepRemoved         = checkDisconnectedAll || hadChildRemoval;

        if( dirtyEls.size === 0 ){ hadChildList = false }

        if( sweepRemoved )
        {
            hadChildRemoval = false;

            for( const [ id, el ] of fromIter( knownElements ))
            {
                if( !isConnectedInRoot( el ))
                {
                    upsertsById.delete( id );

                    if( knownBoxes.has( id )){ removedSet.add( id ) }
                    else { evictKnownBox( id ) }

                    for( const pid of getPseudoBoxIds( scanCtx, id ))
                    {
                        upsertsById.delete( pid );

                        if( knownBoxes.has( pid )){ removedSet.add( pid ) }
                    }
                }
            }
        }

        for( const s of slices )
        {
            ingestDiscoveredAnimatedAndHovered( s.animatedElements, s.hoverTaintedElements, nowTs );
        }

        const prevBoxes                         = new Map<number, VisualBox>();
        const upserts: VisualBox[]              = [];
        const activeUp: VisualBox[]             = [];
        const moves: VisualGeometryUpdate[]     = [];
        const removals: number[]                = [];
        const hidOut: number[]                  = [];
        const shownIds: number[]                = [];
        const scrollResets: ReplayScrollEvent[] = [];

        const hidCache       = new Map<Element, boolean>();
        const shiftedParents = new Set<number | null>();

        for( const prevId of removedSet )
        {
            const prev = knownBoxes.get( prevId );

            if( prev )
            {
                const beforeCount = removals.length + hidOut.length;
                reconcileUnscannedBox( prevId, nowTs, hidCache, removals, hidOut, rectsById.get( prevId ));

                if( removals.length + hidOut.length > beforeCount && !prev.fixed && !prev.inline && ( prev.w > 0 || prev.h > 0 ))
                {
                    shiftedParents.add( prev.parentId ?? null );
                }
            }
        }

        for( const box of fromIter( upsertsById.values()).sort( byOrder ))
        {
            const el = scanCtx.elementById.get( box.id ) ?? knownElements.get( box.id );

            if( el )
            {
                setKnownElement( box.id, el );

                try
                {
                    normalizeBoxGeometry(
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
                    continue;
                }
            }

            if( inFlightMotion.has( box.id ))
            {
                syncScanBox( box );
                markBoxVisible( box.id );

                continue;
            }

            const motion = motionMutations.get( box.id );

            if( motion && nowTs - motion[ 4 ] > MOTION_SETTLE_MS )
            {
                motionMutations.delete( box.id );
            }

            const prev    = knownBoxes.get( box.id );
            const wasHid  = hiddenIds.has( box.id );
            const wasAnc  = ancHiddenIds.has( box.id );
            const realMut = Boolean( el && ( sheetInvalid || mutationStyleEls.has( el ) || hasDirtySubtreeAncestor( el )));

            if( el ){ mutationStyleEls.delete( el ) }

            if( prev && !hadChild ){ box.order = prev.order }

            const isFocusDiff = ( aId: number, bId: number ): boolean =>
            {
                const a = resolveStyle( aId );
                const b = resolveStyle( bId );

                return Boolean( a && b && isFocusRingOnlyStyleDiff( a, b ));
            };

            // Resting style changed under a known hover style: the hover style is stale, resample lazily instead of carrying it over
            if(
                el && prev?.hoverStyleId !== undefined &&
                box.styleId !== prev.styleId &&
                box.styleId !== prev.hoverStyleId &&
                !isFocusDiff( prev.styleId, box.styleId )
            )
            {
                if( realMut || ( !safeMatches( el, ':hover' ) && !hasRunTrans( el )))
                {
                    delete box.hoverStyleId;
                    hoverCleanEls.delete( el );
                    pendingHover.add( el );
                }
                else
                {
                    box.styleId      = prev.styleId;
                    box.hoverStyleId = prev.hoverStyleId;
                }
            }
            else
            {
                box.hoverStyleId ??= prev?.hoverStyleId;
            }

            if( prev && el && !realMut && !suppressHover && safeMatches( el, ':hover' ))
            {

                if(
                    prev.hoverStyleId !== undefined
                        ? ( box.styleId === prev.hoverStyleId || isFocusDiff( prev.hoverStyleId, box.styleId ))
                        : ( !hoverTainted.has( el ) && !hoverCleanEls.has( el ) && box.styleId !== prev.styleId && !isFocusDiff( prev.styleId, box.styleId ))
                )
                {
                    box.hoverStyleId = box.styleId;
                    box.styleId      = prev.styleId;
                    hoverTainted.add( el );
                }
            }

            syncScanBox( box );
            markBoxVisible( box.id );

            if( !prev )
            {
                mountedNew = true;

                if( suppressHover && el && safeMatches( el, ':hover' )){ scrollHoverFirstIds.add( box.id ) }

                if( !box.fixed && !box.inline && ( box.w > 0 || box.h > 0 ) && ( realMut || hadChild || Boolean( el && mutatedNodes.has( el ))))
                {
                    shiftedParents.add( box.parentId ?? null );
                }

                upserts.push( box );

                if( hadChild || ( el && mutatedNodes.has( el ))){ activeUp.push( box ) }

                saveKnownBox( box, nowTs, false );

                continue;
            }

            const lastScroll = lastScrollByTarget.get( box.id );
            const sx         = box.scrollLeft ?? 0;
            const sy         = box.scrollTop ?? 0;

            // Re-inserting a scroller (itself or via an ancestor move) resets its offset without firing a scroll event
            if( hadChild && lastScroll && ( lastScroll[ 0 ] !== sx || lastScroll[ 1 ] !== sy ))
            {
                lastScrollByTarget.set( box.id, [ sx, sy ]);
                prev.scrollLeft = sx;
                prev.scrollTop  = sy;
                scrollResets.push({ type : T_SCROLL, timestamp : nowTs, scrollX : sx, scrollY : sy, targetId : box.id });
            }

            if(
                scrollHoverFirstIds.has( box.id )
                && el
                && !safeMatches( el, ':hover' )
                && ( scrollTaintedUntil.get( box.id ) ?? 0 ) <= Date.now()
            )
            {
                scrollHoverFirstIds.delete( box.id );
            }

            const visChg  = hasVisualChange( prev, box ) || leftOldParent( prev, box, el );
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
                saveKnownBox( box, nowTs, false );
            }
            else
            {
                if( geomChg ){ moves.push( buildMove( box )) }

                if( wasHid || wasAnc || geomChg ){ saveKnownBox( box, nowTs, false ) }
            }
        }

        if( shiftedParents.size > 0 && !suppressReads )
        {
            const seen = new Set<number>();
            const remeasure = ( cid: number ): boolean =>
            {
                if( seen.has( cid ) || upsertsById.has( cid ) || removedSet.has( cid ) || !visibleIds.has( cid ) || inFlightMotion.has( cid )){ return false }

                seen.add( cid );
                const cel   = knownElements.get( cid );
                const cprev = knownBoxes.get( cid );
                const ccomp = cel && cprev && isConnectedInRoot( cel ) && !cprev.fixed && !cprev.inline ? getComp( cel ) : null;

                if( !cprev || !cel || !ccomp || !isVisibleComputed( ccomp )){ return false }

                let g: BoxRect;

                try
                {
                    g = measureUntransformedBoxGeometry( cel, ccomp, cprev, cprev );
                }
                catch
                {
                    return false;
                }

                if( g.x === cprev.x && g.y === cprev.y && g.w === cprev.w && g.h === cprev.h ){ return false }

                const moved = { ...cprev, ...g };
                saveKnownBox( moved, nowTs );
                moves.push( buildMove( moved ));

                return g.w !== cprev.w || g.h !== cprev.h;
            };

            for( const pk of fromIter( shiftedParents ))
            {
                for( let cur = pk; cur !== null && remeasure( cur ); )
                {
                    const nextKey = knownBoxes.get( cur )?.parentId ?? null;
                    shiftedParents.add( nextKey );
                    cur = nextKey;
                }
            }

            for( const pk of shiftedParents )
            {
                for( const cid of scanCtx.retainedChildIdsByParentId.get( pk ) ?? []){ remeasure( cid ) }
            }
        }

        for( const ev of scrollResets ){ pushEvent( ev ) }

        const patch: ReplayPatchEvent =
        {
            ...makePatch( nowTs, upserts, moves, removals ),
            ...( hidOut.length > 0 ? { hiddenIds : hidOut } : {}),
            ...( shownIds.length > 0 ? { shownIds : shownIds } : {})
        };

        if( isEmptyPatch( patch )){ return null }

        flawDetector.notifyPatch( patch, {
            previousBoxes : prevBoxes,
            resolveStyle  : resolveStyle
        });

        pushEvent( patch, activeUp.length === upserts.length ? undefined : { ...patch, upserts : activeUp });

        // A stationary pointer never fires mouseover for elements mounted underneath it
        if( mountedNew ){ reevalPointerHover() }

        return patch;
    };

    const hasNonLoopIdleWork = (): boolean =>
        Boolean(
            dirtyEls.size
            || needsSweep
            || hadChildRemoval
            || needsPostTruncKf
            || rootStyleDirty
            || pendingTransitions.size
            || pendingTransitionEnds.size
            || pendingAnimStarts.size
            || pendingAnimEnds.size
            || styleMutations.size
            || pendingHover.size
            || pendingHoverRec.size
            || pendingHoverChain.size
            || pendingLeadDormancy.size
            || nestedLeadProbe.size
        );

    const drainDeferredQueues = ( nowTs: number, sampleAnims: boolean ): void =>
    {
        if( expireHoverSuppress()){ reevalPointerHover() }

        const transEntries = takeAll( pendingTransitions );

        if( transEntries.length && compactor )
        {
            for( const [ target, [ startedAtTs, nonFocusSeen ] ] of transEntries )
            {
                if( !isConnectedInRoot( target )){ continue }

                const id       = nodeToId.get( target );
                const knownBox = id !== undefined ? knownBoxes.get( id ) : undefined;

                if( id === undefined || !knownBox )
                {
                    dirtyEls.add( target );

                    continue;
                }

                const comp = getComp( target );

                if( !comp ){ continue }

                if( isElOrAncHidden( target, comp ))
                {
                    dirtyEls.add( target );

                    continue;
                }

                const st         = ( target as HTMLElement ).style;
                const css        = ( c: 'transitionDuration' | 'transitionDelay' | 'transitionTimingFunction' | 'transition', k: string ): string =>
                    comp[ c ] || comp.getPropertyValue( k ) || st?.[ c ] || '';
                const tr         = st?.transition || css( 'transition', 'transition' );
                let durationMs   = 0;

                for( const src of [ css( 'transitionDuration', 'transition-duration' ), tr ])
                {
                    if( durationMs > 0 ){ break }

                    for( const clause of src.replace( /\([^)]*\)/g, '' ).split( ',' ))
                    {
                        const m = /(?:^|\s)(\d*\.?\d+)(ms|s)(?=\s|$)/i.exec( clause.trim());

                        if( m ){ durationMs = max( durationMs, parseFloat( m[ 1 ]! ) * ( m[ 2 ]!.length > 1 ? 1 : 1000 )) }
                    }
                }

                if( durationMs <= 0 ){ continue }

                // transition-delay holds the start state; fold it into the duration so no future-dated keyframe (or flash of end state) is emitted
                durationMs += readTransitionDelayMs( css( 'transitionDelay', 'transition-delay' ), tr );

                const tfSrc  = css( 'transitionTimingFunction', 'transition-timing-function' );
                const easing = /(cubic-bezier\([^)]+\)|steps\([^)]+\)|\b(?:ease(?:-in)?(?:-out)?|linear|step-(?:start|end))\b)/i
                    .exec( `${tfSrc} ${tr}` )?.[ 1 ] || 'ease';

                const writeAgo = startedAtTs - ( styleWriteTs.get( target ) ?? -Infinity );

                // A pointer resting over scrolling content restyles only via :hover; a fresh class/style write (a click during
                // momentum scroll) starts a real transition even after the micro checkpoint already cleared the dirty flag
                if( suppressHover && !isElementStyleDirty( target ) && !( writeAgo >= 0 && writeAgo <= TRANSIENT_STATE_MAX_MS ))
                {
                    scrollTaintedUntil.set( id, Date.now() + durationMs + 100 );
                    deleteFromCols([ dirtyEls, styleMutations ], target );

                    continue;
                }

                if( isParentHovered( knownBox ))
                {
                    addHoveredId( id );

                    if( knownBox.hoverStyleId === undefined ){ pendingHover.add( target ) }
                }
                else if( !suppressHover && safeMatches( target, ':hover' ) && knownBox.hoverStyleId === undefined )
                {
                    hoverCleanEls.delete( target );
                    pendingHover.add( target );
                }

                const [ baseFull, targFull, dirty ] = diffKnownMotion( target, knownBox );

                if( dirty.size === 0 ){ continue }

                ensureIdentityBaseline( dirty, baseFull, targFull.transform );
                ensureIdentityBaseline( dirty, targFull, baseFull.transform );

                const from  = pickDirtyProps( baseFull, dirty );
                const to    = pickDirtyProps( targFull, dirty );
                const toSig = JSON.stringify( to );
                const act   = activeTransitions.get( id );

                if( act && act[ 0 ] === toSig && abs( startedAtTs - act[ 1 ]) <= 40 ){ continue }

                activeTransitions.set( id, [ toSig, startedAtTs ]);
                motionMutations.delete( id );
                deleteFromCols([ styleMutations, dirtyEls ], target );
                inFlightMotion.add( id );

                if( nonFocusSeen ){ flawDetector.notifyAnimation( id ) }

                enqueueCompactor([
                    {
                        kind      : 'transition',
                        targetId  : id,
                        timestamp : startedAtTs,
                        duration  : durationMs,
                        easing    : easing,
                        from      : from,
                        to        : to
                    }
                ], nowTs );
            }
        }

        const transEndItems: CompactorInputItem[]                 = [];
        const transRestSync: Array<[ number, boolean, number ]>   = [];
        let maxTransSettleTs                                      = nowTs;

        for( const [ target, endTs ] of takeAll( pendingTransitionEnds ))
        {
            const id = nodeToId.get( target );

            if( id !== undefined ){ scrollTaintedUntil.delete( id ) }

            if( id !== undefined && knownBoxes.has( id ))
            {
                const wasActive = activeTransitions.delete( id );
                deleteFromCols([ dirtyEls, styleMutations ], target );

                if( wasActive )
                {
                    transEndItems.push({ kind : 'transition-end', targetId : id, timestamp : endTs });
                    maxTransSettleTs = max( maxTransSettleTs, endTs );
                }

                if( wasActive || inFlightMotion.has( id ))
                {
                    transRestSync.push([ id, wasActive, endTs ]);
                }
            }
            else if( isConnectedInRoot( target ))
            {
                markElementStyleDirty( target );

                if( target.firstElementChild ){ dirtySubtrees.add( target ) }
            }

            if( target.firstElementChild && isConnectedInRoot( target ))
            {
                dirtyEls.add( target );
                scanCtx.pendingExpandElements.add( target );
            }
        }

        if( transEndItems.length > 0 )
        {
            enqueueCompactor( transEndItems, maxTransSettleTs );
            settleCompactor( maxTransSettleTs, false );
        }

        for( const [ id, wasActive, endTs ] of transRestSync )
        {
            if( !wasActive || inFlightMotion.has( id ))
            {
                syncRestingBoxState( id, nowTs, ( wasActive ? lastMotionEnd.get( id )?.[ 0 ] : undefined ) ?? endTs );
            }
        }

        for( const [ el, startTs ] of takeAll( pendingAnimStarts )){ enrollActiveAnimatedElement( el, startTs ) }

        const ends = takeAll( pendingAnimEnds );

        if( ends.length )
        {
            const animEndItems: CompactorInputItem[]      = [];
            const animRestSync: Array<[ number, number ]> = [];
            let maxAnimSettleTs                           = nowTs;

            for( const [ el, endTs ] of ends )
            {
                const active = activeAnims.get( el );
                const id     = active?.[ 0 ] ?? nodeToId.get( el );
                activeAnims.delete( el );

                if( id !== undefined && compactor )
                {
                    if( active?.[ 3 ] === 0 && el.isConnected )
                    {
                        const spec = tryExtractWaapiLoopSpec( el, id, active[ 1 ]);

                        if( spec ){ animEndItems.push( spec ) }
                    }

                    animEndItems.push({ kind : 'transition-end', targetId : id, timestamp : endTs });
                    maxAnimSettleTs = max( maxAnimSettleTs, endTs );
                }

                if( id !== undefined && knownBoxes.has( id )){ animRestSync.push([ id, endTs ]) }
                else if( isConnectedInRoot( el )){ markElementStyleDirty( el ) }
            }

            if( animEndItems.length > 0 )
            {
                enqueueCompactor( animEndItems, maxAnimSettleTs );
                settleCompactor( maxAnimSettleTs, false );
            }

            for( const [ id, endTs ] of animRestSync )
            {
                if( knownBoxes.has( id )){ syncRestingBoxState( id, nowTs, endTs ) }
            }

            syncAnimTimer();
        }

        for( const [ el, entry ] of takeAll( styleMutations ))
        {
            const id = nodeToId.get( el );

            if( id !== undefined && knownBoxes.has( id ) && !activeTransitions.has( id ) && !activeAnims.has( el ))
            {
                recordStyleMutationSample( id, el, entry[ 1 ], entry[ 2 ], entry[ 0 ], nowTs );
            }
        }

        const chainEls = takeAll( pendingHoverChain );

        if( chainEls.length )
        {
            const chain = lastHoveredIds.slice();

            for( const el of chainEls )
            {
                const id  = isConnectedInRoot( el ) ? nodeToId.get( el ) : undefined;
                const box = id !== undefined ? knownBoxes.get( id ) : undefined;

                if( id === undefined || !box || box.hoverStyleId === undefined || box.parentId === undefined ){ continue }

                let hit: boolean;

                try
                {
                    hit = sampleElementHoverStyle( el, scanCtx ) !== box.styleId;
                }
                catch
                {
                    continue;
                }

                const at = chain.indexOf( id );

                if( hit && at < 0 && chain.includes( box.parentId )){ chain.push( id ) }
                else if( !hit && at > 0 && !safeMatches( el, ':hover' )){ chain.splice( at, 1 ) }
            }

            if( chain.length !== lastHoveredIds.length || !lastHoveredIds.every(( v, i ) => v === chain[ i ]))
            {
                lastHoveredIds = chain;
                lastHoverTs    = max( 0, watermarkTs, nowTs );
                pushEvent({
                    type       : T_HOVER,
                    timestamp  : lastHoverTs,
                    targetId   : chain[ 0 ] ?? null,
                    hoveredIds : chain
                });
            }
        }

        for( const [ queue, isRec ] of [ [ pendingHover, false ], [ pendingHoverRec, true ] ] as const )
        {
            const els = takeAll( queue );

            if( !els.length ){ continue }

            const upserts: VisualBox[] = [];

            for( const el of els )
            {
                if( !isConnectedInRoot( el ))
                {
                    if( isRec ){ hoverTainted.delete( el ) }

                    continue;
                }

                const id      = nodeToId.get( el );
                const prev    = id !== undefined ? knownBoxes.get( id ) : undefined;
                const pHover  = !isRec && isParentHovered( prev );
                const hovered = safeMatches( el, ':hover' ) || pHover;

                if( isRec ? hovered : !hovered ){ continue }

                if( isRec ){ hoverTainted.delete( el ) }

                if(
                    id === undefined ||
                    !prev ||
                    ( isRec ? inFlightMotion.has( id ) : ( prev.hoverStyleId !== undefined || ( scrollTaintedUntil.get( id ) ?? 0 ) > Date.now()))
                )
                {
                    continue;
                }

                let sampled: number;

                try
                {
                    sampled = sampleElementHoverStyle( el, scanCtx );
                }
                catch
                {
                    continue;
                }

                if( sampled === prev.styleId )
                {
                    if( !isRec && !pHover && !inFlightMotion.has( id ) && !activeTransitions.has( id ) && !hasRunTrans( el ))
                    {
                        hoverCleanEls.add( el );
                    }

                    continue;
                }

                const next = { ...prev };

                if( isRec )
                {
                    next.styleId        = sampled;
                    next.hoverStyleId ??= prev.styleId;
                    lastBoxSyncTs.set( id, nowTs );
                    dirtyStyleEls.delete( el );
                }
                else
                {
                    next.hoverStyleId = sampled;

                    if( pHover ){ addHoveredId( id ) }
                }

                saveKnownBox( next );
                upserts.push( next );
            }

            if( upserts.length > 0 )
            {
                pushEvent( makePatch( isRec || lastHoverTs < 0 ? nowTs : max( 0, watermarkTs, min( nowTs, lastHoverTs )), upserts ));
            }
        }

        if( sampleAnims && activeAnims.size > 0 && compactor && !isDocHidden())
        {
            const batch: CompactorInputItem[] = [];
            const pushSamp = ( targetId: number, timestamp: number, tf = 'none', opacity?: string ): void =>
            {
                batch.push({
                    kind      : 'sample',
                    targetId  : targetId,
                    timestamp : timestamp,
                    ...( tf !== 'none' ? { transform : tf } : {}),
                    ...( opacity ? { opacity : opacity } : {})
                });
            };

            for( const [ el, entry ] of fromIter( activeAnims ))
            {
                const id = entry[ 0 ];

                if( !isConnectedInRoot( el ))
                {
                    activeAnims.delete( el );
                    batch.push({ kind : 'remove', targetId : id, timestamp : nowTs });
                    inFlightMotion.delete( id );

                    continue;
                }

                if( entry[ 3 ] !== 0 && nowTs - entry[ 2 ] < 40 ){ continue }

                const knownBox = knownBoxes.get( id );

                if( !knownBox )
                {
                    dirtyEls.add( el );

                    continue;
                }

                let emitWaapi = true;

                if( entry[ 3 ] === 0 )
                {
                    const spec = tryExtractWaapiLoopSpec( el, id, entry[ 1 ]);
                    entry[ 3 ] = spec ? 1 : 2;

                    if( spec )
                    {
                        emitWaapi = nowTs > entry[ 1 ];
                        batch.push( spec );
                    }
                }

                if( entry[ 3 ] === 1 )
                {
                    let live = false;

                    try
                    {
                        const anims = ( el as Element & { getAnimations? : () => Animation[] }).getAnimations?.();
                        live        = Boolean( anims?.some(( a ) => a?.playState !== 'idle' && a?.playState !== 'finished' ));
                    }
                    catch
                    {
                        // Ignore throwing host getAnimations implementations
                    }

                    if( !live )
                    {
                        activeAnims.delete( el );
                        batch.push({ kind : 'transition-end', targetId : id, timestamp : nowTs });

                        if( nowTs - entry[ 1 ] < 80 )
                        {
                            inFlightMotion.delete( id );
                            dirtyEls.add( el );
                        }

                        continue;
                    }

                    entry[ 2 ] = nowTs;
                    inFlightMotion.add( id );
                    dirtyEls.delete( el );

                    if( emitWaapi ){ pushSamp( id, nowTs ) }

                    continue;
                }

                const comp = getComp( el );

                if( !comp ){ continue }

                if( !hasActiveAnimation( comp ))
                {
                    activeAnims.delete( el );
                    batch.push({ kind : 'transition-end', targetId : id, timestamp : nowTs });

                    continue;
                }

                const rest   = resolveStyle( knownBox.styleId );
                const curTf  = normTf( readCombinedTransform( comp ));
                const curOp  = comp.opacity || '1';
                const refTf  = entry[ 4 ] ?? normTf( rest?.transform );
                const refOp  = entry[ 5 ] ?? ( rest?.opacity ?? '1' );
                const idleTs = entry[ 6 ];

                entry[ 2 ] = nowTs;
                entry[ 4 ] = curTf;
                entry[ 5 ] = curOp;

                if( curTf === refTf && curOp === refOp && !inFlightMotion.has( id ))
                {
                    entry[ 6 ] = nowTs;

                    continue;
                }

                if( !inFlightMotion.has( id ) && idleTs !== undefined && idleTs < nowTs )
                {
                    pushSamp( id, idleTs, refTf, refOp );
                }

                entry[ 6 ] = undefined;
                inFlightMotion.add( id );
                dirtyEls.delete( el );
                pushSamp( id, nowTs, curTf, comp.opacity || undefined );
            }

            enqueueCompactor( batch, nowTs );
            syncAnimTimer();
        }
    };

    const scheduleIdleWork = (): void =>
    {
        if( !isRecording ){ return }

        if( cancelIdle ){ return }

        const runSlice = ( deadline?: IdleDeadline ): void =>
        {
            cancelIdle = null;

            if( isRecording )
            {
                runDirtyPass(
                    now(),
                    deadline ? max( 1, min( idleSliceBudgetMs, deadline.timeRemaining() || idleSliceBudgetMs )) : idleSliceBudgetMs
                );
            }
        };

        if( typeof window.requestIdleCallback === 'function' )
        {
            // Always bounded: a busy main thread must not starve short-lived DOM (menus, toasts) until after it unmounts
            const id   = window.requestIdleCallback( runSlice, { timeout : DEFAULT_IDLE_CALLBACK_TIMEOUT_MS });
            cancelIdle = () => window.cancelIdleCallback?.( id );
        }
        else
        {
            const t    = setTimeout(() => runSlice(), min( 50, options.mutationThrottleMs ?? 80 ));
            cancelIdle = () => clearTimeout( t );
        }
    };

    const tryHealPostTruncation = (): boolean =>
    {
        if( !needsPostTruncKf || healingPostTrunc || mode !== MODE_CONT ){ return false }

        healingPostTrunc = true;

        try
        {
            takeSnapshot();
        }
        finally
        {
            healingPostTrunc = false;
        }

        return true;
    };

    const runDirtyPass = (
        nowTs: number,
        budgetMs: number,
        maxNodes = Infinity,
        sampleAnims = true,
        forceSweep = false,
        healFirst = true
    ): ReplayPatchEvent | null =>
    {
        if( healFirst && tryHealPostTruncation())
        {
            if( !forceSweep && hasNonLoopIdleWork()){ scheduleIdleWork() }

            return null;
        }

        drainPendingObservers( true );
        drainLeadQueues( nowTs );

        if( rootStyleDirty || ( root && dirtyEls.has( root )) || dirtyEls.has( document.documentElement ) || ( document.body && dirtyEls.has( document.body )))
        {
            rootStyleDirty = false;

            if( refreshRootStyle( nowTs ))
            {
                markStylesheetInvalidated();

                // A frame with no other events is never dispatched: the resize carrier also places the change at its real time
                pushRootCarrier( nowTs );
            }
        }

        drainDeferredQueues( nowTs, sampleAnims );
        subtreeInvalidatedEls = new WeakSet();

        if( forceSweep || needsSweep )
        {
            needsSweep = false;

            if( root )
            {
                dirtyEls.add( root );
                scanCtx.pendingExpandElements.add( root );
            }

            for( const el of knownElements.values())
            {
                if( !inFlightMotion.has( nodeToId.get( el ) ?? -1 )){ dirtyEls.add( el ) }
            }
        }

        let patch: ReplayPatchEvent | null = null;

        if(( forceSweep || dirtyEls.size > 0 || hadChildRemoval ) && !tryHealPostTruncation())
        {
            refreshScanOptions();
            const startMs                 = performance.now();
            const slices: ScanSliceLike[] = [];
            let processed                 = 0;

            while( dirtyEls.size > 0 )
            {
                const elapsed = performance.now() - startMs;

                if( processed >= maxNodes || ( processed > 0 && elapsed >= budgetMs )){ break }

                const remBudget = isFin( budgetMs ) ? max( 0.25, budgetMs - elapsed ) : Infinity;
                const remNodes  = isFin( maxNodes ) ? max( 1, maxNodes - processed ) : Infinity;

                try
                {
                    let checks    = -1;
                    const partial = scanDirtySlice(
                        dirtyEls,
                        scanCtx,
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
                }
            }

            if( !rootStyle && scanCtx.rootStyleInitialized && hasStyleKeys( scanCtx.rootStyle ))
            {
                adoptRootStyle( scanCtx.rootStyle );
            }

            patch = applyIncrementalScanResult( slices, nowTs, forceSweep );
            clearStyleFlags( true );
        }

        if( !forceSweep && hasNonLoopIdleWork()){ scheduleIdleWork() }

        return patch;
    };

    const scheduleMicroCheckpoint = ( target: Element | null, focusOnly: boolean, keepStamp = false ): void =>
    {
        if( !isRecording ){ return }

        if( target )
        {
            microTargets.add( target );

            if( !focusOnly || !scanCtx.visitedElements.has( target )){ microFocusOnly = false }
        }
        else if( keepStamp )
        {
            microFocusOnly = focusOnly;
        }
        else
        {
            microFocusOnly = false;
        }

        if( cancelMicro ){ return }

        if( !keepStamp ){ microOriginTs = now() }

        const token = ++microToken;
        const fire = (): void =>
        {
            if( token !== microToken ){ return }

            microToken += 1;
            clearMicro( false );

            if( !isRecording ){ return }

            drainPendingObservers( false );

            const seeds = new Set<Element>( microTargets.size > 0 ? microTargets : ( root ? [ root ] : []));
            const fOnly = microFocusOnly;
            clearMicro();

            if( tryHealPostTruncation()){ return }

            drainDeferredQueues( microOriginTs, false );
            subtreeInvalidatedEls = new WeakSet();
            let spilled = false;

            if( !fOnly )
            {
                for( const el of dirtyEls )
                {
                    if( seeds.size >= DEFAULT_MICRO_CHECKPOINT_MAX_NODES )
                    {
                        microTargets.add( el );
                        spilled = true;

                        continue;
                    }

                    seeds.add( el );
                }
            }

            refreshScanOptions();

            try
            {
                const res = scanMicroCheckpoint(
                    seeds,
                    scanCtx,
                    fOnly ? min( DEFAULT_MICRO_CHECKPOINT_MAX_NODES, seeds.size ) : undefined
                );

                if( res.remainingNodes === 0 )
                {
                    for( const el of seeds ){ dirtyEls.delete( el ) }
                }

                for( const el of res.overflowElements )
                {
                    if( !isConnectedInRoot( el )){ continue }

                    microTargets.add( el );
                    spilled = true;
                }

                // The slice budget stays, but every slice of this insert keeps the mutation's timestamp
                applyIncrementalScanResult([ res ], microOriginTs, false );
                clearStyleFlags( true );

                if( spilled ){ scheduleMicroCheckpoint( null, fOnly, true ) }
                else if( hasNonLoopIdleWork()){ scheduleIdleWork() }
            }
            catch
            {
                if( hasNonLoopIdleWork() || activeAnims.size > 0 ){ scheduleIdleWork() }
            }
        };
        const fbId  = setTimeout( fire, keepStamp ? 16 : DEFAULT_MICRO_CHECKPOINT_DEADLINE_MS );
        // rAF runs before the next timer, so a node removed from setTimeout is still connected for this scan
        const rafId = keepStamp ? undefined : window.requestAnimationFrame?.(() =>
        {
            fire();
        });

        cancelMicro = () =>
        {
            if( microToken === token ){ microToken += 1 }

            clearTimeout( fbId );

            if( rafId !== undefined ){ window.cancelAnimationFrame?.( rafId ) }
        };
    };

    const syncAnimTimer = ( forceStop = false ): void =>
    {
        if( forceStop || !isRecording || activeAnims.size === 0 || isDocHidden())
        {
            clearTimeout( animSampleTimer ?? undefined );
            animSampleTimer = null;

            return;
        }

        if( animSampleTimer === null )
        {
            animSampleTimer = setTimeout(() =>
            {
                animSampleTimer = null;

                if( isRecording && activeAnims.size > 0 && !isDocHidden())
                {
                    scheduleIdleWork();
                    syncAnimTimer();
                }
            }, 80 );
        }
    };

    const setupIntersectionObserver = (): void =>
    {
        intersectionObserver = null;

        if( typeof IntersectionObserver === 'function' )
        {
            try
            {
                intersectionObserver = new IntersectionObserver(
                    handleIntersectionEntries,
                    { rootMargin : `${max( 0, viewportMarginPx )}px ${max( 0, viewportMarginXPx )}px`, threshold : 0 }
                );
            }
            catch
            {
                // Unsupported host IntersectionObserver options
            }
        }
    };

    let lastRootSize: [ number, number ] | null = null;

    const setupResizeObserver = (): void =>
    {
        resizeObserver = null;
        resizeObserved = new WeakSet();
        lastRootSize   = null;

        if( typeof ResizeObserver === 'function' )
        {
            try
            {
                resizeObserver = new ResizeObserver( handleResizeEntries );

                if( root )
                {
                    resizeObserved.add( root );
                    resizeObserver.observe( root );
                }
            }
            catch
            {
                // Unsupported host ResizeObserver
            }
        }
    };

    const handleResizeEntries = ( entries: ResizeObserverEntry[]): void =>
    {
        if( !isRecording ){ return }

        if( entries.length === 0 )
        {
            needsSweep = true;
            scheduleIdleWork();

            return;
        }

        let schedule = false;

        for( const entry of entries )
        {
            const el = entry.target;
            const id = nodeToId.get( el );
            const kb = id !== undefined ? knownBoxes.get( id ) : undefined;

            if( !isConnectedInRoot( el )){ continue }

            const size = entry.borderBoxSize?.[ 0 ];
            const w    = size ? size.inlineSize : entry.contentRect?.width;
            const h    = size ? size.blockSize : entry.contentRect?.height;

            if( !kb && el === root )
            {
                const prev = lastRootSize;
                w !== undefined && h !== undefined && ( lastRootSize = [ w, h ]);

                if( prev && w !== undefined && h !== undefined && ( abs( prev[ 0 ] - w ) > 1 || abs( prev[ 1 ] - h ) > 1 ))
                {
                    for( const sid of scanCtx.retainedChildIdsByParentId.get( null ) ?? [])
                    {
                        const sEl = visibleIds.has( sid ) ? knownElements.get( sid ) : undefined;

                        if( sEl ){ dirtyEls.add( sEl ) }
                    }

                    schedule = true;
                }

                continue;
            }

            if( kb && w !== undefined && h !== undefined && abs( kb.w - w ) <= 1 && abs( kb.h - h ) <= 1 ){ continue }

            markElementStyleDirty( el, false );

            if( el.firstElementChild ){ dirtySubtrees.add( el ) }

            schedule = true;

            if( !kb ){ continue }

            const pEl = kb.parentId !== undefined ? knownElements.get( kb.parentId ) : undefined;

            if( pEl ){ dirtyEls.add( pEl ) }

            for( const sid of scanCtx.retainedChildIdsByParentId.get( kb.parentId ?? null ) ?? [])
            {
                const sEl = sid !== id ? knownElements.get( sid ) : undefined;

                if( sEl ){ dirtyEls.add( sEl ) }
            }
        }

        if( schedule ){ scheduleIdleWork() }
    };

    // Map-only lookup (no layout): IO callbacks must stay read-free
    const hasScrollableKnownAncestor = ( el: Element ): boolean =>
    {
        for( let anc = el.parentElement; anc && anc !== root; anc = anc.parentElement )
        {
            const aid = nodeToId.get( anc );

            if( aid !== undefined && knownBoxes.get( aid )?.scrollable ){ return true }
        }

        return false;
    };

    // Idle-only: nested lead dormancy decisions and child probes of scrolled containers read layout here, never in callbacks
    const drainLeadQueues = ( nowTs: number ): void =>
    {
        if( suppressReads || ( pendingLeadDormancy.size === 0 && nestedLeadProbe.size === 0 )){ return }

        const scrollerRects: ScrollerRectCache = new Map();
        const vw                               = window.innerWidth || 0;
        const vh                               = window.innerHeight || 0;
        const evicted: number[]                = [];

        // The IO will not fire again for an already-outside element: re-check held boxes whenever their scroller moves
        for( const el of fromIter( nestedLeadHeld ))
        {
            if( !el.isConnected )
            {
                nestedLeadHeld.delete( el );

                continue;
            }

            for( const container of nestedLeadProbe )
            {
                if( container.contains( el ))
                {
                    pendingLeadDormancy.add( el );

                    break;
                }
            }
        }

        for( const el of pendingLeadDormancy )
        {
            const id = nodeToId.get( el );
            nestedLeadHeld.delete( el );

            if(
                id === undefined
                || !el.isConnected
                || !visibleIds.has( id )
                || hiddenIds.has( id )
                || ancHiddenIds.has( id )
                || dormantIds.has( id )
            )
            {
                continue;
            }

            // Raw rect may sit on screen while the scroller clips it (that is why the IO reported it outside): only the scroller lead counts
            if( isInScrollableAncestorLead( el, el.getBoundingClientRect(), vw, vh, viewportMarginXPx, viewportMarginPx, undefined, scrollerRects ))
            {
                nestedLeadHeld.add( el );

                continue;
            }

            visibleIds.delete( id );
            transitionBoxToDormant( id, evicted );
        }

        pendingLeadDormancy.clear();

        for( const container of nestedLeadProbe )
        {
            if( !container.isConnected ){ continue }

            const cr    = container.getBoundingClientRect();
            let count   = 0;
            const inLead = ( r: DOMRect ): boolean =>
                r.width > 0 && r.height > 0
                && r.bottom >= cr.top - viewportMarginPx && r.top <= cr.bottom + viewportMarginPx
                && r.right >= cr.left - viewportMarginXPx && r.left <= cr.right + viewportMarginXPx;
            const queueUnhydrated = ( el: Element ): void =>
            {
                if( hydratedEls.has( el ) || isIgnored( el )){ return }

                const r = el.getBoundingClientRect();

                if( !inLead( r )){ return }

                dirtyEls.add( el );
                scanCtx.pendingExpandElements.add( el );
            };

            // Hydrated nodes are wrappers the list already captured. Keep walking those, a few levels down,
            // until an unhydrated row that just entered this scroller's lead.
            const probeWrapped = ( el: Element, depth: number ): void =>
            {
                if( count >= NESTED_LEAD_PROBE_MAX_CHILDREN ){ return }

                count += 1;
                const wrapped = hydratedEls.has( el ) && !isIgnored( el );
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

        nestedLeadProbe.clear();

        if( evicted.length > 0 ){ pushEvent( makePatch( nowTs, [], [], evicted )) }
    };

    const handleIntersectionEntries = ( entries: IntersectionObserverEntry[]): void =>
    {
        if( !isRecording ){ return }

        let schedule = false;

        for( const entry of entries )
        {
            const target = entry.target;
            const id     = nodeToId.get( target );

            if( !entry.isIntersecting )
            {
                if(
                    id !== undefined
                    && visibleIds.has( id )
                    && !hiddenIds.has( id )
                    && !ancHiddenIds.has( id )
                    && !dormantIds.has( id )
                )
                {
                    // Document IO clips at nested scrollers with 0px margin: let the idle slice decide against the scroller's lead band
                    if( hasScrollableKnownAncestor( target ))
                    {
                        pendingLeadDormancy.add( target );
                        schedule = true;

                        continue;
                    }

                    visibleIds.delete( id );
                    const evicted: number[] = [];

                    if( transitionBoxToDormant( id, evicted )){ schedule = true }

                    if( evicted.length > 0 ){ pushEvent( makePatch( now(), [], [], evicted )) }
                }

                continue;
            }

            pendingLeadDormancy.delete( target );
            nestedLeadHeld.delete( target );

            if( !inRoot( target )){ continue }

            const wasDormant = id !== undefined && dormantIds.delete( id );

            if( hydratedEls.has( target ) && !isElementStyleDirty( target ))
            {
                if(
                    id !== undefined
                    && ( wasDormant || knownBoxes.has( id ))
                    && !hiddenIds.has( id )
                    && !ancHiddenIds.has( id )
                )
                {
                    visibleIds.add( id );

                    continue;
                }

                if( !wasDormant ){ continue }
            }

            if( id !== undefined ){ leadWakeTs.set( id, now()) }

            dirtyEls.add( target );
            scanCtx.pendingExpandElements.add( target );
            schedule = true;
        }

        if( leadWakeTs.size > 1024 )
        {
            const cutoff = now() - scrollThrottleMs - DEFAULT_IDLE_CALLBACK_TIMEOUT_MS;

            for( const [ wid, wts ] of leadWakeTs )
            {
                if( wts < cutoff ){ leadWakeTs.delete( wid ) }
            }
        }

        if( schedule ){ scheduleIdleWork() }
    };

    const markStylesheetInvalidated = (): void =>
    {
        sheetInvalid  = true;
        needsSweep    = true;
        hydratedEls   = new WeakSet();
        hoverCleanEls = new WeakSet();
        inheritedCache.clear();
    };

    // <svg> is a scan leaf (children are never boxes): a mutation inside it must re-serialize the outermost svg host
    const dirtySvgHost = ( el: Element ): void =>
    {
        let host: Element | null = null;

        for( let anc = el.parentElement; anc && anc !== root; anc = anc.parentElement )
        {
            if( anc.tagName.toLowerCase() === 'svg' ){ host = anc }
        }

        if( !host || isIgnored( host )){ return }

        dirtyStyleEls.add( host );
        dirtyEls.add( host );
        hydratedEls.delete( host );
    };

    const markElementStyleDirty = ( el: Element, fromMutation = true ): void =>
    {
        if( fromMutation )
        {
            mutationStyleEls.add( el );
            hoverCleanEls.delete( el );
        }

        mutatedNodes.add( el );
        dirtyStyleEls.add( el );
        dirtyEls.add( el );
        hydratedEls.delete( el );
        dirtySvgHost( el );
        walkToRoot( el, ( _c, id ) =>
        {
            if( id !== undefined ){ inheritedCache.delete( id ) }
        });
    };

    const drainPendingObservers = ( includeIo: boolean ): void =>
    {
        if( headMutationObserver && headMutationObserver.takeRecords().length > 0 )
        {
            markStylesheetInvalidated();
        }

        if( pageMutationObserver && pageMutationObserver.takeRecords().length > 0 )
        {
            rootStyleDirty = true;
            markStylesheetInvalidated();
        }

        if( mutationObserver )
        {
            const recs = mutationObserver.takeRecords();

            if( recs.length > 0 ){ handleRootMutations( recs ) }
        }

        if( includeIo && intersectionObserver )
        {
            const io = intersectionObserver.takeRecords();

            if( io.length > 0 ){ handleIntersectionEntries( io ) }
        }
    };

    const handleRootMutations = ( records: MutationRecord[]): void =>
    {
        if( !isRecording ){ return }

        const nowTs       = now();
        let dirty         = false;
        let microAdds     = 0;
        const sameTurn: Array<[ Element, Element ]> = [];
        const expandSub   = ( el: Element ): void =>
        {
            dirtySubtrees.add( el );
            scanCtx.pendingExpandElements.add( el );
        };
        const walkSubtree = ( startEl: Element, limit: number, visit: ( el: Element ) => boolean | void ): boolean =>
        {
            const stack = [ startEl ];

            for( let n = 0; stack.length > 0 && n < limit; n++ )
            {
                const cur = stack.pop()!;

                if( visit( cur )){ return true }

                for( let c = cur.firstElementChild; c; c = c.nextElementSibling ){ stack.push( c ) }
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
            const targetEl   = isTargetEl ? ( rec.target as Element ) : rec.target.parentElement;

            if(
                rec.type === 'attributes'
                && isTargetEl
                && targetEl
                && rec.attributeName?.toLowerCase() === 'type'
                && targetEl.tagName.toLowerCase() === 'input'
                && ( isPasswordType( rec.oldValue ) || isPasswordInput( targetEl ))
            )
            {
                scanOpts.everPasswordNodeIds?.add( getNodeId( targetEl ));
            }

            if( isIgnored( targetEl ))
            {
                if(
                    rec.type === 'attributes'
                    && isTargetEl
                    && targetEl
                    && root?.contains( targetEl )
                    && (
                        scanCtx.visitedElements.has( targetEl )
                        || ( nodeToId.get( targetEl ) !== undefined && knownBoxes.has( nodeToId.get( targetEl )! ))
                    )
                )
                {
                    scanCtx.visitedElements.delete( targetEl );
                    dirtyEls.add( targetEl );
                    dirty = true;
                }

                continue;
            }

            if(
                !sheetInvalid && (
                    rec.type === 'attributes'
                        ? /^(?:style|link)$/i.test( targetEl?.tagName ?? '' )
                        : ( isSheetNode( rec.target ) || listTouchesSheet( rec.addedNodes ) || listTouchesSheet( rec.removedNodes ))
                )
            )
            {
                markStylesheetInvalidated();
                dirty = true;
            }

            const targetInRoot = Boolean( targetEl && root?.contains( targetEl ));
            const dirtyTarget  = (): void =>
            {
                if( targetInRoot && targetEl )
                {
                    markElementStyleDirty( targetEl );
                    dirty = true;
                }
            };

            if( rec.type === 'childList' )
            {
                hadChildList = true;

                if( rec.removedNodes.length > 0 )
                {
                    hadChildRemoval = dirty = true;
                    dirtyTarget();
                }

                for( const added of rec.addedNodes )
                {
                    if( added.nodeType === 1 )
                    {
                        const el = added as Element;
                        markPasswordInputsInSubtree( el );

                        if( isIgnored( el )){ continue }

                        mutatedNodes.add( el );
                        hydratedEls.delete( el );
                        observeIntersection( el );
                        dirtyEls.add( el );
                        dirtySvgHost( el );
                        expandSub( el );
                        dirty = true;

                        // Short-lived DOM (menus, toasts, tooltips) may unmount before an idle slice runs: give the added root a fast scan.
                        // A node added and removed in the same turn is already disconnected here, so it never had a layout read.
                        if( el.isConnected && microAdds < MICRO_ADD_CAP && targetInRoot )
                        {
                            microAdds += 1;
                            scheduleMicroCheckpoint( el, false );
                        }
                        else if( !el.isConnected && targetInRoot && targetEl )
                        {
                            sameTurn.push([ el, targetEl ]);
                        }
                    }
                    else
                    {
                        mutatedNodes.add( added );
                        dirtyTarget();
                    }
                }
            }
            else if( rec.type === 'characterData' )
            {
                mutatedNodes.add( rec.target );
                dirtyTarget();
            }
            else if( rec.type === 'attributes' && isTargetEl && targetInRoot && targetEl )
            {
                markElementStyleDirty( targetEl );

                if( targetEl.firstElementChild )
                {
                    expandSub( targetEl );

                    if( !subtreeInvalidatedEls.has( targetEl ))
                    {
                        subtreeInvalidatedEls.add( targetEl );
                        walkSubtree( targetEl, 512, ( cur ) =>
                        {
                            hydratedEls.delete( cur );
                            const cid = nodeToId.get( cur );

                            if( cid !== undefined ){ inheritedCache.delete( cid ) }
                        });
                    }
                }

                if( rec.attributeName === 'style' || rec.attributeName === 'class' )
                {
                    const cnt = styleMutations.get( targetEl ) ?? [ 0, nowTs, nowTs ];
                    cnt[ 0 ] += 1;
                    cnt[ 2 ]  = nowTs;
                    styleMutations.set( targetEl, cnt );
                    styleWriteTs.set( targetEl, nowTs );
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
                const el        = pair[ 0 ];
                const parent    = pair[ 1 ];

                if( isIgnored( el ) || isIgnored( parent )){ continue }

                const pid       = nodeToId.get( parent );
                const parentBox = pid !== undefined ? knownBoxes.get( pid ) : undefined;

                if( !parentBox ){ continue }

                const id  = getNodeId( el );
                const raw = readEditableText( el ).slice( 0, 240 );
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

                if( raw ){ box.text = shouldMask( el ) || shouldMask( parent ) ? maskText( raw ) : raw }

                upserts.push( box );
                ids.push( id );
            }

            if( upserts.length > 0 )
            {
                pushEvent( makePatch( nowTs, upserts ));
                const doomed = ids.slice();
                const t      = setTimeout(() =>
                {
                    sameTurnTimers.delete( t );

                    if( !isRecording ){ return }

                    pushEvent( makePatch( now(), [], [], doomed ));
                }, 16 );
                sameTurnTimers.add( t );
            }
        }

        if( dirty ){ scheduleIdleWork() }
    };

    const armMotionSettleTimer = (): void =>
    {
        if( !isRecording ){ return }

        clearTimeout( motionSettleTimer ?? undefined );

        motionSettleTimer = setTimeout(() =>
        {
            motionSettleTimer = null;

            if( !isRecording || !compactor ){ return }

            const nowTs = now();
            settleCompactor( nowTs, false );

            let pending = false;

            for( const [ id, state ] of fromIter( motionMutations ))
            {
                if( nowTs - state[ 4 ] >= MOTION_SETTLE_MS )
                {
                    motionMutations.delete( id );

                    if( inFlightMotion.has( id ) && !activeTransitions.has( id ))
                    {
                        syncRestingBoxState( id, nowTs, lastMotionEnd.get( id )?.[ 0 ] ?? state[ 4 ]);
                    }
                }
                else
                {
                    pending = true;
                }
            }

            if( pending ){ armMotionSettleTimer() }
        }, MOTION_SETTLE_MS + 25 );
    };

    const ingestCompactedEvents = ( compacted: ReplayEvent[]): void =>
    {
        if( compacted.length === 0 ){ return }

        const nowTs            = now();
        const canSettleResting = ( id: number, cutoffTs: number ): boolean =>
        {
            const sample = motionMutations.get( id );

            return !activeTransitions.has( id ) && ( !sample || sample[ 4 ] <= cutoffTs );
        };

        for( const ev of compacted )
        {
            if( ev.type === T_ANIM )
            {
                const endTs  = ev.timestamp + max( 0, ev.duration );
                const lastKf = ev.keyframes.at( -1 );
                const prev   = lastMotionEnd.get( ev.targetId );
                lastMotionEnd.set( ev.targetId, [
                    endTs,
                    Boolean( ev.truncated ),
                    lastKf,
                    lastKf?.x ?? prev?.[ 3 ],
                    lastKf?.y ?? prev?.[ 4 ],
                    lastKf?.w ?? prev?.[ 5 ],
                    lastKf?.h ?? prev?.[ 6 ]
                ]);
                flawDetector.notifyAnimation( ev.targetId );
                pushEvent( ev );

                const el = knownElements.get( ev.targetId );

                if( !ev.truncated && !emittingKf && !( el && activeAnims.has( el )) && canSettleResting( ev.targetId, endTs ))
                {
                    syncRestingBoxState( ev.targetId, nowTs, endTs );
                }
            }
            else if( ev.type === T_PATCH )
            {
                const moveId = ev.moves.length === 1 ? ev.moves[ 0 ]?.id : undefined;

                if(
                    moveId !== undefined
                    && inFlightMotion.has( moveId )
                    && !ev.upserts.length
                    && !ev.removals.length
                    && canSettleResting( moveId, ev.timestamp )
                    && syncRestingBoxState( moveId, nowTs, ev.timestamp )
                )
                {
                    continue;
                }

                if( ev.upserts.length || ev.moves.length || ev.removals.length ){ pushEvent( ev ) }
            }
            else
            {
                pushEvent( ev );
            }
        }
    };

    const measureUntransformedBoxGeometry = (
        el: Element,
        comp: CSSStyleDeclaration,
        refBox: VisualBox,
        fallback: BoxRect
    ): BoxRect =>
        projectUntransformedBoxGeometry(
            el,
            comp,
            refBox,
            fallback,
            refBox.parentId !== undefined ? knownElements.get( refBox.parentId ) : null
        );

    const extractElementFullMotionProps = ( el: Element, refBox: VisualBox ): CompactorKeyframeProps =>
    {
        const comp   = getComp( el );
        const st     = ( el as HTMLElement ).style;
        const fb     = { x : refBox.x, y : refBox.y, w : refBox.w, h : refBox.h };
        const compTf = readCombinedTransform( comp );

        return makeFullMotionProps(
            comp?.opacity || st?.opacity || '1',
            normTf( compTf !== 'none' ? compTf : readCombinedTransform( st )),
            comp && el.isConnected ? measureUntransformedBoxGeometry( el, comp, refBox, fb ) : fb,
            comp?.backgroundColor || st?.backgroundColor,
            comp?.color || st?.color
        );
    };

    const isParentHovered = ( box?: VisualBox ): boolean =>
        box?.parentId !== undefined && lastHoveredIds.includes( box.parentId );

    const isElHovered = ( el: Element, box?: VisualBox ): boolean =>
        safeMatches( el, ':hover' ) || isParentHovered( box );

    const hasRunTrans = ( el: Element ): boolean =>
    {
        let hit = false;
        eachRunningTransitionKeyframes( el, () => { hit = true });

        return hit;
    };

    const addHoveredId = ( id: number ): void =>
    {
        if( !lastHoveredIds.includes( id )){ lastHoveredIds.push( id ) }
    };

    const diffKnownMotion = (
        el: Element,
        box: VisualBox
    ): [ CompactorKeyframeProps, CompactorKeyframeProps, Set<keyof CompactorKeyframeProps> ] =>
    {
        const useHover = box.hoverStyleId !== undefined && !isElHovered( el, box );
        const st       = resolveStyle( useHover ? box.hoverStyleId! : box.styleId );
        let color      = st?.color;

        for( let pid = box.parentId, seen = new Set([ box.id ]); !color && pid !== undefined && !seen.has( pid ); )
        {
            seen.add( pid );
            const pBox = knownBoxes.get( pid );
            color      = pBox ? resolveStyle( pBox.styleId )?.color : undefined;
            pid        = pBox?.parentId;
        }

        const cur  = extractElementFullMotionProps( el, box );
        const base = makeFullMotionProps(
            st?.opacity ?? '1',
            normTf( st?.transform ),
            box,
            st?.bg,
            ( !box.text && !st?.color ? cur.color : color ) ?? rootStyle?.color
        );
        eachRunningTransitionKeyframes( el, ( first, last ) =>
        {
            for( const [ rawK, mapped ] of [
                ...Object.entries( WAAPI_PROP_MAP ),
                [ 'width', 'w' ],
                [ 'height', 'h' ],
                [ 'left', 'x' ],
                [ 'top', 'y' ]
            ] as const )
            {
                if( first[ rawK ] === last[ rawK ]){ continue }

                for( const [ dst, raw ] of [ [ base, first[ rawK ] ], [ cur, last[ rawK ] ] ] as const )
                {
                    if( typeof raw !== 'string' || !raw ){ continue }

                    if( rawK in WAAPI_PROP_MAP )
                    {
                        ( dst as Record<string, unknown> )[ mapped ] = mapped === 'transform'
                            ? normTf( rawK === 'transform' ? raw : readCombinedTransform({ [ rawK ] : raw } as unknown as CSSStyleDeclaration ))
                            : raw;
                    }
                    else
                    {
                        const n    = parseFloat( raw );
                        const isH  = rawK === 'width' || rawK === 'left';
                        const pEl  = el.parentElement;
                        const pBox = box.parentId !== undefined ? knownBoxes.get( box.parentId ) : undefined;
                        const ref  = raw.endsWith( '%' )
                            ? (( isH ? pEl?.clientWidth : pEl?.clientHeight ) || ( isH ? pBox?.w : pBox?.h ) || 0 ) / 100
                            : ( raw.endsWith( 'px' ) || n === 0 ? 1 : 0 );

                        if( isFin( n ) && ref > 0 ){ ( dst as Record<string, unknown> )[ mapped ] = ceil( n * ref - 1e-4 ) || 0 }
                    }
                }
            }
        });

        return [ base, cur, collectDirtyKeys( base, cur ) ];
    };

    const recordStyleMutationSample = (
        nodeId: number,
        el: Element,
        firstTs: number,
        lastTs: number,
        count: number,
        nowTs: number
    ): void =>
    {
        const knownBox = knownBoxes.get( nodeId );

        if( !knownBox || !compactor ){ return }

        let existing = motionMutations.get( nodeId );

        if( existing && firstTs - existing[ 4 ] > MOTION_SETTLE_MS )
        {
            motionMutations.delete( nodeId );
            existing = undefined;
        }

        let baseFull: CompactorKeyframeProps;
        let curFull: CompactorKeyframeProps;
        let baseTs: number;
        let dirty: Set<keyof CompactorKeyframeProps>;

        if( !existing )
        {
            [ baseFull, curFull, dirty ] = diffKnownMotion( el, knownBox );
            baseTs                       = max( lastBoxSyncTs.get( nodeId ) ?? 0, firstTs - 16 );

            if( dirty.size === 0 ){ return }

            if( count < 2 )
            {
                motionMutations.set( nodeId, [ baseFull, baseTs, curFull, lastTs, lastTs, dirty, false ]);

                return;
            }

            ensureIdentityBaseline( dirty, baseFull, curFull.transform );
            motionMutations.set( nodeId, [ baseFull, baseTs, curFull, firstTs, max( lastTs, nowTs ), dirty, true ]);
        }
        else
        {
            curFull                           = extractElementFullMotionProps( el, knownBox );
            [ baseFull, baseTs, , , , dirty ] = existing;
            const firstFull                   = existing[ 2 ];
            collectDirtyKeys( baseFull, curFull, dirty );
            collectDirtyKeys( firstFull, curFull, dirty );
            existing[ 4 ] = max( lastTs, nowTs );

            if( dirty.size === 0 ){ return }

            ensureIdentityBaseline( dirty, baseFull, normTf( firstFull.transform ) !== 'none' ? firstFull.transform : curFull.transform );

            if( baseFull.transform !== 'none' && normTf( firstFull.transform ) === 'none' )
            {
                firstFull.transform = baseFull.transform;
            }
        }

        const samp = ( ts: number, full = curFull ): CompactorInputItem => ({
            kind      : 'sample',
            targetId  : nodeId,
            timestamp : ts,
            ...pickDirtyProps( full, dirty )
        });
        let batch: CompactorInputItem[];

        if( !existing )
        {
            const curTs = max( baseTs + 1, lastTs );
            batch       = [ samp( baseTs, baseFull ), samp( curTs ) ];

            if( nowTs > curTs ){ batch.push( samp( nowTs )) }
            else if( count >= 3 && firstTs > baseTs && firstTs < curTs ){ batch.splice( 1, 0, samp( firstTs )) }
        }
        else if( !existing[ 6 ])
        {
            existing[ 6 ] = true;
            const syncTs  = lastBoxSyncTs.get( nodeId ) ?? 0;

            if( syncTs > baseTs && ( dirty.has( 'transform' ) || dirty.has( 'opacity' )))
            {
                const tStart = max( syncTs, existing[ 3 ]);
                batch        = [ samp( tStart, existing[ 2 ]), samp( max( tStart + 1, lastTs )) ];
            }
            else
            {
                const t1 = max( baseTs + 1, existing[ 3 ]);
                batch    = [ samp( baseTs, baseFull ), samp( t1, existing[ 2 ]), samp( max( t1 + 1, lastTs )) ];
            }
        }
        else
        {
            batch = [ samp( lastTs ) ];
        }

        inFlightMotion.add( nodeId );
        dirtyEls.delete( el );
        enqueueCompactor( batch );
        armMotionSettleTimer();
    };

    const finalizeMotionBeforeRemoval = ( targetId: number, nowTs: number, el?: Element ): void =>
    {
        const resolvedEl = el ?? knownElements.get( targetId );

        if( resolvedEl )
        {
            const pending = styleMutations.get( resolvedEl );

            if( pending )
            {
                styleMutations.delete( resolvedEl );

                if( knownBoxes.has( targetId ) && !activeTransitions.has( targetId ))
                {
                    recordStyleMutationSample( targetId, resolvedEl, pending[ 1 ], pending[ 2 ], pending[ 0 ], nowTs );
                }
            }
        }

        if( !inFlightMotion.has( targetId )){ return }

        enqueueCompactor([ { kind : 'remove', targetId : targetId, timestamp : nowTs } ], nowTs );
        settleCompactor( nowTs, false );
        deleteFromCols([ inFlightMotion, activeTransitions, motionMutations ], targetId );

        if( resolvedEl ){ activeAnims.delete( resolvedEl ) }
    };

    const shouldMask = ( el: Element, nodeId = nodeToId.get( el )): boolean =>
        shouldMaskElement( el, { ...scanOpts, nodeId : nodeId });

    // Editing-host value with ignored subtrees dropped and masked descendants redacted (textContent would leak both)
    const readEditableText = ( host: Element ): string =>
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

                    if( IGNORED_TAGS.has( tagOfEl( el )) || isIgnored( el )){ return NodeFilter.FILTER_REJECT }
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
                m = shouldMask( p );
                maskedByParent.set( p, m );
            }

            parts.push( m ? maskText( n.nodeValue ?? '' ) : ( n.nodeValue ?? '' ));
        }

        return parts.join( '' ).replace( /\s+/g, ' ' ).trim();
    };

    const isElOrAncHidden = ( el: Element, comp: CSSStyleDeclaration ): boolean =>
    {
        if( !isVisibleComputed( comp )){ return true }

        for( let cur = el.parentElement; cur && cur !== root && cur !== document.documentElement; cur = cur.parentElement )
        {
            const c = getComp( cur );

            if( c && ( c.display === 'none' || ( isZeroOpacity( c ) && !knownBoxes.has( nodeToId.get( cur ) ?? -1 )))){ return true }
        }

        return false;
    };

    const syncRestingBoxState = ( targetId: number, nowTs: number, restingTs?: number ): boolean =>
    {
        deleteFromCols([ inFlightMotion, activeTransitions, motionMutations ], targetId );

        const el      = knownElements.get( targetId );
        const prevBox = knownBoxes.get( targetId );
        const motion  = lastMotionEnd.get( targetId );
        const patchTs = restingTs ?? motion?.[ 0 ] ?? nowTs;

        if( el ){ deleteFromCols([ dirtyEls, dirtyStyleEls, styleMutations ], el ) }

        if( !prevBox || !isConnectedInRoot( el )){ return false }

        if( suppressReads )
        {
            if( isRecording )
            {
                dirtyEls.add( el );
                dirtyStyleEls.add( el );
                scheduleIdleWork();
            }

            return false;
        }

        const comp = getComp( el );

        if( !comp ){ return false }

        // Inline style show/hide bursts settle here instead of the incremental scan: visibility must still be explicit
        const wasHid = hiddenIds.has( targetId );

        if( isElOrAncHidden( el, comp ))
        {
            if( !wasHid )
            {
                deleteFromCols([ visibleIds, dormantIds ], targetId );
                hiddenIds.add( targetId );
                pushEvent({ ...makePatch( patchTs ), hiddenIds : [ targetId ] });
            }

            return true;
        }

        if( wasHid ){ markBoxVisible( targetId ) }

        const geom = measureUntransformedBoxGeometry( el, comp, prevBox, {
            x : motion?.[ 3 ] ?? prevBox.x,
            y : motion?.[ 4 ] ?? prevBox.y,
            w : motion?.[ 5 ] ?? prevBox.w,
            h : motion?.[ 6 ] ?? prevBox.h
        });
        const base      = scanCtx.boxById.get( targetId ) ?? prevBox;
        scanCtx.options = scanOpts;
        const sampled   = sampleElementHoverStyle( el, scanCtx );
        const pHover    = isParentHovered( prevBox ) && sampled !== prevBox.styleId;
        const isHovered = !suppressHover && ( safeMatches( el, ':hover' ) || pHover );
        const keepRest  = isHovered && !scrollHoverFirstIds.has( targetId );

        if( pHover ){ addHoveredId( targetId ) }

        const hoverId   = keepRest ? ( sampled !== prevBox.styleId ? sampled : undefined ) : prevBox.hoverStyleId;
        const next      = objAssign({ ...base }, geom, {
            order   : prevBox.order,
            styleId : keepRest ? prevBox.styleId : sampled
        });

        if( hoverId !== undefined ){ next.hoverStyleId = hoverId }
        else { delete next.hoverStyleId }

        if( comp.cursor === 'pointer' || safeMatches( el, INTERACTIVE_SELECTOR )){ next.interactive = true }
        else { delete next.interactive }

        const lastKf  = motion && !motion[ 1 ] ? motion[ 2 ] : undefined;
        const needUp  = hasVisualChange( prevBox, next ) || leftOldParent( prevBox, next, el ) || Boolean( lastKf && KF_STR_KEYS.some(( k ) => lastKf[ k ] !== undefined ));
        const needMov = !needUp && ( hasGeomChange( prevBox, next, false ) || Boolean( lastKf && KF_NUM_KEYS.some(( k ) => lastKf[ k ] !== undefined )));

        saveKnownBox( next, nowTs );
        hydratedEls.add( el );

        if( needUp || needMov || wasHid )
        {
            const patch = makePatch( patchTs, needUp ? [ next ] : [], needMov ? [ buildMove( next ) ] : []);
            pushEvent( wasHid ? { ...patch, shownIds : [ targetId ] } : patch );
        }

        return true;
    };

    const liveEventEl = ( e: Event ): Element | null =>
        isRecording && e.target instanceof Element && inRoot( e.target ) ? e.target : null;

    const enrollActiveAnimatedElement = ( el: Element, startedAtTs: number ): void =>
    {
        if( !el.isConnected || !inRoot( el )){ return }

        const id = getNodeId( el );

        if( !activeAnims.has( el ))
        {
            activeAnims.set( el, [ id, startedAtTs, -Infinity, 0 ]);
        }

        syncAnimTimer();
        scheduleIdleWork();
    };

    const detachListeners = (): void =>
    {
        for( const [ target, type, fn, opts ] of listeners ){ target.removeEventListener( type, fn, opts ) }

        listeners = [];

        deactivateConErr?.();
        deactivateConErr = null;

        if( installedConErr )
        {
            if( console.error === installedConErr && prevConsoleErr ){ console.error = prevConsoleErr }

            installedConErr = prevConsoleErr = null;
        }

        deactivateHistory?.();
        deactivateHistory = null;
    };

    const findNearestRetained = ( startEl: Element | null ): [ id: number, el: Element ] | null =>
    {
        let hit: [ number, Element ] | null = null;
        walkToRoot( startEl, ( el, id ) => Boolean( id !== undefined && knownBoxes.has( id ) && ( hit = [ id, el ])));

        return hit;
    };

    const resolveEventSelector = ( el: Element, nodeId: number, rawTarget?: Element ): string | undefined =>
    {
        const base = resolveLazyEventSelector( el, { ...scanOpts, root : root, nodeId : nodeId });

        if( !base ){ return undefined }

        // A masked descendant that resolved to an unmasked interactive/retained ancestor must not leak the ancestor's id or classes either
        if( rawTarget && rawTarget !== el && shouldMask( rawTarget )){ return tagOfEl( el ) }

        if( !shouldMask( el, nodeId ))
        {
            const testId = el.getAttribute( 'data-testid' )?.trim();

            if( testId && !base.includes( testId )){ return `${base}[data-testid="${escapeCssString( testId )}"]` }
        }

        return base;
    };

    // CSS-only UI (`:hover > .menu { display }`, `:focus-within`, `:active`) changes without any DOM mutation:
    // force the nearest descendants (including display:none ones, which are not retained) through the next dirty scan
    const dirtyDescendants = ( start: Element, limit: number, maxDepth: number ): number =>
    {
        let used             = 0;
        let level: Element[] = [ start ];

        for( let d = 0; d < maxDepth && level.length > 0; d++ )
        {
            const next: Element[] = [];

            for( const parent of level )
            {
                for( const child of parent.children )
                {
                    if( used >= limit ){ return used }

                    if( isIgnored( child )){ continue }

                    used += 1;
                    markElementStyleDirty( child, false );
                    next.push( child );
                }
            }

            level = next;
        }

        return used;
    };

    const dirtyHoverDescendants = ( ids: readonly number[]): void =>
    {
        let budget = HOVER_DIRTY_CAP;

        for( const id of ids.slice( 0, HOVER_SELF_DEPTH ))
        {
            const el = knownElements.get( id );

            if( budget <= 0 ){ break }

            if( isConnectedInRoot( el )){ budget -= dirtyDescendants( el, min( CSS_UI_DIRTY_LIMIT, budget ), CSS_UI_DIRTY_DEPTH ) }
        }

        if( budget < HOVER_DIRTY_CAP ){ scheduleIdleWork() }
    };

    const updateHoverTarget = ( startEl: Element | null, enqHover = false ): void =>
    {
        if( !isRecording ){ return }

        const nextChain: number[] = [];

        if( inRoot( startEl ))
        {
            walkToRoot( startEl, ( _el, id ) =>
            {
                if( id !== undefined && knownBoxes.has( id )){ nextChain.push( id ) }
            });

            let budget = HOVER_SAMPLE_CAP;

            // Nearest ancestors sample themselves and their retained children (group-hover),
            // children already carrying a hover style are followed one level deeper, farther ancestors sample only themselves.
            for( const [ depth, id ] of nextChain.slice( 0, HOVER_SELF_DEPTH ).entries())
            {
                const queue = [ id ];

                for( let qi = 0; qi < queue.length && budget > 0; qi++ )
                {
                    const cid  = queue[ qi ]!;
                    const cBox = knownBoxes.get( cid );
                    const cEl  = knownElements.get( cid );

                    if( !cBox || !isConnectedInRoot( cEl )){ continue }

                    budget--;

                    if( enqHover && cBox.hoverStyleId === undefined && !hoverCleanEls.has( cEl ))
                    {
                        pendingHover.add( cEl );
                    }
                    else if( cid !== id && cBox.hoverStyleId !== undefined && !nextChain.includes( cid ))
                    {
                        pendingHoverChain.add( cEl );

                        if( lastHoveredIds.includes( cid )){ nextChain.push( cid ) }
                    }

                    const expand = cid === id ? depth < HOVER_FULL_DEPTH : ( cBox.hoverStyleId !== undefined && queue.length < 32 );

                    if( expand ){ queue.push( ...( scanCtx.retainedChildIdsByParentId.get( cid ) ?? [])) }
                }
            }

            if( pendingHover.size > 0 || pendingHoverChain.size > 0 ){ scheduleIdleWork() }
        }

        if( lastHoveredIds.length !== nextChain.length || !lastHoveredIds.every(( v, i ) => v === nextChain[ i ]))
        {
            const prevChain = lastHoveredIds;
            dirtyHoverDescendants([
                ...nextChain.filter(( id ) => !prevChain.includes( id )),
                ...prevChain.filter(( id ) => !nextChain.includes( id ))
            ]);
            lastHoveredIds = nextChain;
            lastHoverTs    = now();
            pushEvent({
                type       : T_HOVER,
                timestamp  : lastHoverTs,
                targetId   : nextChain[ 0 ] ?? null,
                hoveredIds : nextChain
            });
        }
    };

    const reevalPointerHover = (): void =>
    {
        if( !isRecording || suppressHover || isNaN( ptrX ) || isNaN( ptrY )){ return }

        let el: Element | null;

        try
        {
            el = document.elementFromPoint?.( ptrX, ptrY ) ?? null;
        }
        catch
        {
            return;
        }

        if( el && inRoot( el )){ updateHoverTarget( el, true ) }
    };

    const expireHoverSuppress = (): boolean =>
    {
        if( !suppressHover || Date.now() - lastScrollWall <= HOVER_SUPPRESS_MS ){ return false }

        suppressHover = false;

        return true;
    };

    const armHoverSuppressTimer = (): void =>
    {
        if( hoverSuppressTimer !== null ){ return }

        hoverSuppressTimer = setTimeout(() =>
        {
            hoverSuppressTimer = null;

            if( !isRecording || !suppressHover ){ return }

            if( expireHoverSuppress()){ reevalPointerHover() }
            else { armHoverSuppressTimer() }
        }, HOVER_SUPPRESS_MS + 20 );
    };

    const refreshViewportLeadMargin = (): void =>
    {
        if( explicitViewportMarginPx !== undefined ){ return }

        const next = resolveEffectiveViewportMarginPx( undefined, window.innerHeight || 0 );

        // Mobile URL-bar show/hide nudges innerHeight on scroll; only a real viewport change is worth re-creating the IO
        if( abs( next - viewportMarginPx ) <= viewportMarginPx * LEAD_MARGIN_REFRESH_RATIO ){ return }

        viewportMarginPx          = next;
        scanOpts.viewportMarginPx = next;

        if( intersectionObserver )
        {
            const prevObserved = observedEls;
            const prevRefs     = observedWeakRefs;
            intersectionObserver.disconnect();
            observedEls          = new WeakSet();
            observedWeakRefs     = [];
            nextWeakRefCompactAt = OBSERVED_WEAKREF_COMPACT_THRESHOLD;
            setupIntersectionObserver();

            // Re-watch everything the old IO watched without walking the live DOM via querySelectorAll
            for( const ref of prevRefs )
            {
                const el = ref.deref();

                if( el && el.isConnected && prevObserved.has( el )){ observeIntersection( el ) }
            }
        }
    };

    const handleResize = ( isUrlChange: boolean ): void =>
    {
        if( !isRecording ){ return }

        if( isUrlChange ){ flawDetector.notifyUrlChange() }

        const vp = readViewportSize();

        if( !isUrlChange || vp.viewportW !== scanOpts.viewportW || vp.viewportH !== scanOpts.viewportH )
        {
            scanOpts.viewportW = vp.viewportW;
            scanOpts.viewportH = vp.viewportH;
            pushEvent({ type : T_RESIZE, timestamp : now(), ...vp });
            refreshViewportLeadMargin();
        }

        if( isUrlChange && root ){ scheduleMicroCheckpoint( root, false ) }
        else
        {
            markStylesheetInvalidated();
            scheduleIdleWork();
        }
    };

    const handleFontsLoadingDone = (): void =>
    {
        if( !isRecording ){ return }

        const fonts = collectFontFaceCss({ baseHref : scanOpts.baseHref });

        if( !fonts || fonts === lastFontCss ){ return }

        lastFontCss = fonts;
        pushEvent(
        {
            type            : T_SNAP,
            timestamp       : now(),
            ...readViewportSize(),
            ...readWindowScroll(),
            background      : lastPageBg || settledBg || '#ffffff',
            boxes           : [],
            totalDomNodes   : totalDomNodes,
            skippedNodes    : skippedNodes,
            preserveDormant : true,
            fonts           : fonts
        });
    };

    const scheduleHighPrioRingClip = (): void =>
    {
        if( isRecording && mode === MODE_RING && transport.hasSink )
        {
            transport.scheduleHighPriorityClip( buildNextRingBufferWireClip );
        }
    };

    const captureAutoError = ( source: NormalizeReplayErrorInput[ 'source' ], extra: Partial<NormalizeReplayErrorInput> ): void =>
    {
        if( isRecording && !inCallback && !transport.isInSyncInternalOp )
        {
            captureNormalizedError({ source : source, timestamp : now(), ...extra } as NormalizeReplayErrorInput );
        }
    };

    const redactErrorText = ( text: string ): string =>
    {
        const m = ERROR_NAME_RE.exec( text );

        return m ? m[ 0 ] + maskText( text.slice( m[ 0 ].length )) : maskText( text );
    };

    const redactMetaValue = ( val: unknown, depth: number, seen: WeakSet<object> ): unknown =>
    {
        if( typeof val === 'string' ){ return maskText( val ) }

        if( depth <= 0 || !val || typeof val !== 'object' ){ return val }

        if( seen.has( val )){ return '[Circular]' }

        seen.add( val );

        if( Array.isArray( val )){ return val.map(( item ) => redactMetaValue( item, depth - 1, seen )) }

        const out: Record<string, unknown> = {};

        for( const k of objKeys( val as Record<string, unknown> ))
        {
            out[ k ] = redactMetaValue(( val as Record<string, unknown> )[ k ], depth - 1, seen );
        }

        return out;
    };

    // Keep the error class and the frames (functions + file:line:col) for debugging; redact everything the message could have interpolated
    const redactErrorEvent = ( evt: ReplayErrorEvent ): ReplayErrorEvent =>
    {
        const out: ReplayErrorEvent =
        {
            ...evt,
            message : GENERIC_ERROR_MESSAGES.has( evt.message ) ? evt.message : redactErrorText( evt.message )
        };

        if( evt.stack !== undefined )
        {
            const lines = evt.stack.split( '\n' );

            for( let i = 0; i < lines.length; i++ )
            {
                const line = lines[ i ]!;

                if( line && !STACK_FRAME_RE.test( line )){ lines[ i ] = redactErrorText( line ) }
            }

            out.stack = lines.join( '\n' );
        }

        if( evt.meta !== undefined )
        {
            out.meta = redactMetaValue( evt.meta, 4, new WeakSet()) as Record<string, unknown>;
        }

        return out;
    };

    const captureNormalizedError = ( input: NormalizeReplayErrorInput ): ReplayErrorEvent =>
    {
        const rawErr = flawDetector.normalizeError( input );
        const errEvt = maskErrorMessages ? redactErrorEvent( rawErr ) : rawErr;
        errorCount  += 1;
        pushEvent( errEvt );

        if( isRecording ){ scheduleMicroCheckpoint( root, false ) }

        if( onError && !inCallback )
        {
            const rec = runSuppressed(() =>
            {
                drainBoundedDirtyAndForceSettle( max( now(), errEvt.timestamp ), true );

                return exportRecording();
            });
            runUserCallback(() => onError( errEvt, rec ));
        }

        scheduleHighPrioRingClip();

        return errEvt;
    };

    const handleUnloadFlush = (): void =>
    {
        if( !isRecording || !transport.hasSink ){ return }

        runSuppressed(() =>
        {
            flushPendingScrollEvents();
            const nowTs = now();

            if( compactor ){ ingestCompactedEvents( compactor.drainPendingTail( nowTs )) }

            clearCols( inFlightMotionCols );
            settleLookaheadUpTo( nowTs, true );

            if( mode === MODE_RING )
            {
                if( transport.hasPendingHighPrioFlaw && ringBuffer.eventCount > 0 )
                {
                    const fn = nextFrame;

                    if( transport.flushOnUnload(() => buildDecodedRingBufferClip( fn )) !== null )
                    {
                        nextFrame = fn + 1;
                    }
                }

                return;
            }

            transport.abortInFlightChunks();

            const tryFlushBatch = ( batch: ReplayEvent[], fn: number, baseDict: SessionDictionaryState ): SessionDictionaryState | null =>
            {
                const d    = cloneSessionDictionaryState( baseDict );
                const sent = transport.flushOnUnload(() => buildDecodedContinuousChunk( batch, fn ), d );

                if( sent?.tu === 1 ){ needsPostTruncKf = true }

                return sent ? d : null;
            };

            // A frame number whose request may have reached the server is never reused for different content
            if( !unconfirmed.some(( u ) => u[ 3 ] || u[ 4 ]))
            {
                const combined = mergeUnconfirmed( true );
                const fn       = confirmedFrame + 1;
                unconfirmed    = [];

                if( combined.length > 0 )
                {
                    const unloadDict = tryFlushBatch( combined, fn, confirmedDict );

                    if( unloadDict )
                    {
                        pendingChunk   = [];
                        confirmedDict  = unloadDict;
                        confirmedFrame = fn;
                        dict           = cloneSessionDictionaryState( unloadDict );
                        nextFrame      = fn + 1;

                        return;
                    }

                    pendingChunk = combined;
                }

                dict      = cloneSessionDictionaryState( confirmedDict );
                nextFrame = fn;

                return;
            }

            let prevDict = confirmedDict;

            for( const u of unconfirmed )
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
                        encodeReplayFrame( buildDecodedContinuousChunk( u[ 1 ], u[ 0 ]), rebased );
                        u[ 2 ] = rebased;
                        u[ 5 ] = true;
                    }
                }

                prevDict = u[ 2 ];
            }

            shiftConfirmed();

            const lastUnc  = unconfirmed.at( -1 );
            const tailBase = lastUnc ? lastUnc[ 2 ] : confirmedDict;
            const tailFn   = ( lastUnc ? lastUnc[ 0 ] : confirmedFrame ) + 1;

            if( pendingChunk.length > 0 )
            {
                const tailBatch  = pendingChunk.map(( ev ) => cloneReplayEvent( ev, 0 ));
                const unloadDict = tryFlushBatch( tailBatch, tailFn, tailBase );

                if( unloadDict )
                {
                    pendingChunk = [];
                    dict         = cloneSessionDictionaryState( unloadDict );
                    nextFrame    = tailFn + 1;

                    if( unconfirmed.length === 0 ){ setConfirmed( unloadDict, tailFn ) }
                    else { unconfirmed.push([ tailFn, tailBatch, unloadDict, true, true, false ]) }

                    return;
                }
            }

            dict      = cloneSessionDictionaryState( tailBase );
            nextFrame = tailFn;
        });
    };

    const ringBaseOpts = (): {
        styles      : Record<number, VisualStyleRecord>
        sessionId   : string
        createdAt   : number
        rootStyle   : VisualStyleRecord | undefined
        rootStyleAt : ( ts: number ) => VisualStyleRecord | undefined
    } => ({
        styles      : getCachedStyles(),
        sessionId   : sessionId,
        createdAt   : startedAt || Date.now(),
        rootStyle   : rootStyle,
        rootStyleAt : rootStyleAt
    });

    const getStats = (): ReplayStats =>
    {
        if( mode === MODE_RING && ringBuffer.eventCount > 0 )
        {
            return {
                ...ringBuffer.getStats({ ...ringBaseOpts(), styleCacheVersion : styleRegistry.cacheVersion }),
                errorCount : errorCount
            };
        }

        const ver = styleRegistry.cacheVersion;

        if( cachedStylesBytesVer !== ver )
        {
            let sum = 0;

            for( const rec of objValues( getCachedStyles())){ sum += estimateCompactStyleBytes( rec ) }

            cachedStylesBytesVer = ver;
            cachedStylesBytes    = sum;
        }

        const rootBytes = hasStyleKeys( rootStyle ) ? 8 + estimateCompactStyleBytes( rootStyle ) : 0;
        const count     = events.length;

        return {
            totalDomNodes  : totalDomNodes,
            capturedBoxes  : visibleIds.size,
            skippedNodes   : skippedNodes,
            uniqueStyles   : styleRegistry.size,
            eventCount     : count,
            errorCount     : errorCount,
            estimatedBytes : 64 + rootBytes + cachedStylesBytes + eventsByteSum + ( count > 1 ? count - 1 : 0 )
        };
    };

    const buildContinuousFrame = (
        evs: ReplayEvent[],
        styles: Record<number, VisualStyleRecord>,
        offset: number,
        frameNumber?: number
    ): DecodedReplayFrame =>
    {
        const frameRoot = rootStyleAt( offset );

        return {
            version         : REPLAY_PROTOCOL_VERSION,
            createdAt       : startedAt || Date.now(),
            duration        : computeRecordingDuration( evs ),
            styles          : styles,
            events          : evs,
            stats           : getStats(),
            mode            : MODE_CONT,
            sessionId       : sessionId,
            sessionOffsetMs : offset,
            ...( frameNumber !== undefined ? { frameNumber : frameNumber } : {}),
            ...( hasStyleKeys( frameRoot ) ? { rootStyle : { ...frameRoot } } : {})
        };
    };

    const buildDecodedContinuousChunk = ( batch: ReplayEvent[], frameNumber: number ): DecodedReplayFrame =>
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

        return buildContinuousFrame( norm, pickReferencedStyles( getCachedStyles(), norm ), offset, frameNumber );
    };

    const buildDecodedRingBufferClip = ( frameNumber?: number ): DecodedReplayFrame =>
    {
        const decoded = ringBuffer.exportDecodedClip({ ...ringBaseOpts(), frameNumber : frameNumber });

        for( const ev of decoded.events )
        {
            if( ev.type === T_FLAW )
            {
                const cnt = flawContinuations.get( `${ev.kind}:${ev.timestamp + ( decoded.sessionOffsetMs ?? 0 )}` );

                if( cnt !== undefined && cnt > ( ev.clickCount ?? 1 )){ ev.clickCount = cnt }
            }
        }

        return decoded;
    };

    const buildNextRingBufferWireClip = ( alreadyDrained = false ): ReplayRecording | null =>
    {
        if( !alreadyDrained ){ drainBoundedDirtyAndForceSettle( now(), true ) }

        return ringBuffer.eventCount === 0 ? null : encodeReplayFrame( buildDecodedRingBufferClip( nextFrame++ ));
    };

    // A refused attempt was never stored, so it adds no evidence that this frame number reached the server
    const sendUnconfirmed = async ( frame: ReplayRecording, ent: UnconfirmedTuple, sid: string ): Promise<boolean> =>
    {
        const mayHaveArrived = ent[ 3 ];
        let refused          = false;
        const ok             = await transport.sendChunk( frame, {
            onDispatchInitiated : () =>
            {
                if( sessionId === sid ){ ent[ 3 ] = true }
            },
            onRefused : () =>
            {
                refused = true;
            }
        });

        if( refused && sessionId === sid && !ent[ 4 ]){ ent[ 3 ] = mayHaveArrived }

        return ok;
    };

    let resendingFrames = false;

    // Oldest first, one request at a time, stopping at the first failure so an outage costs one retry per tick
    const resendDueFrames = async (): Promise<void> =>
    {
        if( resendingFrames ){ return }

        resendingFrames = true;
        const sid       = sessionId;
        const nextDue   = (): UnconfirmedTuple | undefined => unconfirmed.find(( u ) => u[ 5 ] && !u[ 4 ]);

        try
        {
            for( let u = nextDue(); u && sessionId === sid; u = nextDue())
            {
                u[ 5 ]     = false;
                const i    = unconfirmed.indexOf( u );
                // Re-encoded from the predecessor's dictionary so the resent frame matches what the receiver may already hold
                const base = cloneSessionDictionaryState( i > 0 ? unconfirmed[ i - 1 ]![ 2 ] : confirmedDict );
                const ok   = await sendUnconfirmed( encodeReplayFrame( buildDecodedContinuousChunk( u[ 1 ], u[ 0 ]), base ), u, sid );

                if( sessionId !== sid || !unconfirmed.includes( u ) || u[ 4 ]){ continue }

                if( !ok )
                {
                    u[ 5 ] = true;

                    return;
                }

                u[ 2 ] = base;
                u[ 4 ] = true;
                shiftConfirmed();
            }
        }
        finally
        {
            resendingFrames = false;
        }
    };

    const takeAndDispatchPendingChunk = async (): Promise<ReplayRecording | null> =>
    {
        if( mode === MODE_CONT && transport.hasSink ){ void resendDueFrames() }

        if( mode !== MODE_CONT || pendingChunk.length === 0 ){ return null }

        let batch    = pendingChunk;
        pendingChunk = [];

        if( transport.hasSink && unconfirmed.length >= 64 )
        {
            transport.abortInFlightChunks();
            sessionId        = allocSessionId();
            dict             = createSessionDictionaryState();
            confirmedDict    = createSessionDictionaryState();
            confirmedFrame   = 0;
            nextFrame        = 1;
            unconfirmed      = [];
            needsPostTruncKf = true;
            const snap       = batch[ 0 ]?.type === T_SNAP ? null : getSettledSnapshot();

            if( snap )
            {
                batch = [
                    { ...( cloneReplayEvent( snap, 0 ) as ReplaySnapshotEvent ), timestamp : batch[ 0 ]?.timestamp ?? settledTs },
                    ...batch
                ];
            }
        }

        if( unconfirmed.length === 0 && confirmedDict.nextStringId > dict.nextStringId )
        {
            dict = cloneSessionDictionaryState( confirmedDict );
        }

        const fn     = nextFrame++;
        const sid    = sessionId;
        const chunk  = encodeReplayFrame( buildDecodedContinuousChunk( batch, fn ), dict );

        if( !transport.hasSink )
        {
            setConfirmed( dict, fn );

            return chunk;
        }
        const entry: UnconfirmedTuple = [
            fn,
            batch.map(( ev ) => cloneReplayEvent( ev, 0 )),
            cloneSessionDictionaryState( dict ),
            false,
            false,
            false
        ];
        unconfirmed.push( entry );

        let ok = await sendUnconfirmed( chunk, entry, sid );

        if( !ok && sessionId === sid && unconfirmed.includes( entry ) && unconfirmed.some(( u ) => u[ 4 ]))
        {
            ok = await sendUnconfirmed( chunk, entry, sid );
        }

        if( sessionId === sid && unconfirmed.includes( entry ))
        {
            if( ok || entry[ 4 ])
            {
                entry[ 4 ] = true;
                shiftConfirmed();
            }
            // A frame number whose request may have reached the server is never reused for different content
            else if( !unconfirmed.some(( u ) => u[ 3 ] || u[ 4 ]))
            {
                if( unconfirmed.length > 1 ){ transport.abortInFlightChunks() }

                pendingChunk = mergeUnconfirmed( false );
                unconfirmed  = [];
                dict         = cloneSessionDictionaryState( confirmedDict );
                nextFrame    = confirmedFrame + 1;

                if( isRecording && chunkIntervalMs > 0 && chunkTimer === null ){ armChunkTimer() }
            }
            else
            {
                entry[ 5 ] = true;
            }
        }

        return chunk;
    };

    const drainBoundedDirtyAndForceSettle = ( nowTs: number, flushScroll: boolean, finalSettle = false ): void =>
    {
        if( drainingDirty ){ return }

        drainingDirty = true;

        try
        {
            if( isRecording && !suppressReads )
            {
                drainPendingObservers( true );

                if( microTargets.size > 0 )
                {
                    for( const t of microTargets )
                    {
                        dirtyEls.add( t );

                        if( !microFocusOnly ){ scanCtx.pendingExpandElements.add( t ) }
                    }

                    clearMicro();
                }

                runDirtyPass( nowTs, 16, 256, true, false, false );
            }

            // Flush scroll after lead dirty so PATCH upserts can land at/before SCROLL timestamps
            if( flushScroll ){ flushPendingScrollEvents() }

            if( !suppressReads ){ settleCompactor( nowTs, finalSettle || !isRecording ) }

            settleLookaheadUpTo( nowTs, true );
        }
        finally
        {
            drainingDirty = false;
        }
    };

    // Latest staged/pending SCROLL a lead upsert at `ts` may move to: within one throttle+idle gap, no interaction barrier between
    const findLeadScrollTs = ( ts: number ): number | undefined =>
    {
        let best: number | undefined;

        for( const item of lookahead )
        {
            const cur = item[ 0 ];

            if( cur.timestamp > ts ){ break }

            if( cur.type === T_SCROLL ){ best = cur.timestamp }
        }

        for( const sample of pendingScroll.values())
        {
            if( sample[ 1 ] <= ts ){ best = best === undefined ? sample[ 1 ] : max( best, sample[ 1 ]) }
        }

        if( best === undefined || best >= ts || ts - best > scrollThrottleMs + DEFAULT_IDLE_CALLBACK_TIMEOUT_MS ){ return undefined }

        for( const item of lookahead )
        {
            const cur = item[ 0 ];

            if( cur.timestamp > ts ){ break }

            if( cur.timestamp > best && BARRIER_TYPES.has( cur.type )){ return undefined }
        }

        return best;
    };

    // Moves only first-mount upserts (never updates of already-mounted boxes) to the lead SCROLL timestamp
    const splitLeadUpserts = (
        ev: ReplayPatchEvent,
        kf: ReplayEvent | undefined
    ): [ ReplayPatchEvent, ReplayEvent | undefined, ReplayPatchEvent | null, ReplayEvent | undefined ] | null =>
    {
        const scrollTs = findLeadScrollTs( ev.timestamp );

        if( scrollTs === undefined ){ return null }

        const ids        = new Set( ev.upserts.map(( b ) => b.id ));
        const mountedAt  = new Map<number, boolean>();
        const touched    = new Set<number>();

        for( const b of ev.upserts )
        {
            mountedAt.set( b.id, settledBoxesById.has( b.id ));

            if( b.parentId !== undefined && !ids.has( b.parentId )){ mountedAt.set( b.parentId, settledBoxesById.has( b.parentId )) }
        }

        const parentMountedAtScroll = new Map<number, boolean>();

        for( const item of lookahead )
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

        const leadGapMs  = scrollThrottleMs + DEFAULT_IDLE_CALLBACK_TIMEOUT_MS;
        const scrollWoke = ( id: number ): boolean =>
        {
            const wts = leadWakeTs.get( id );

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
                    && !( parentMountedAtScroll.get( b.parentId ) ?? settledBoxesById.has( b.parentId ))
                )
                {
                    lead.delete( b.id );
                    changed = true;
                }
            }
        }

        if( lead.size === 0 ){ return null }

        const isLead     = ( b: VisualBox ): boolean => lead.has( b.id );
        const leadPatch  = makePatch( scrollTs, ev.upserts.filter( isLead ));
        const restPatch  = { ...ev, upserts : ev.upserts.filter(( b ) => !isLead( b )) };
        const kfPatch    = kf?.type === T_PATCH ? kf : undefined;
        const leadKf     = kfPatch ? makePatch( scrollTs, kfPatch.upserts.filter( isLead )) : undefined;
        const restKf     = kfPatch ? { ...kfPatch, upserts : kfPatch.upserts.filter(( b ) => !isLead( b )) } : kf;

        return [ leadPatch, leadKf, isEmptyPatch( restPatch ) ? null : restPatch, restKf ];
    };

    // Span folding re-stamps every delta at the span end. Style/geometry churn may fold; content that was on screen for
    // TRANSIENT_STATE_MAX_MS (a mount that stayed, a removal of a lasting box, a text/value/checked change) must not.
    const foldHidesVisibleContent = ( deltas: StagedTuple[], tEnd: number ): boolean =>
    {
        const state     = new Map<number, VisualBox | null>();
        const mountedAt = new Map<number, number>();
        const animated  = new Set<number>();

        for( const item of deltas )
        {
            const ev = item[ 0 ];

            if( ev.type === T_ANIM ){ animated.add( ev.targetId ) }
        }
        const lookup    = ( id: number ): VisualBox | null => ( state.has( id ) ? state.get( id )! : settledBoxesById.get( id ) ?? null );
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
                    && !lastMotionEnd.has( b.id )
                    && ( prev.styleId !== b.styleId || prev.hoverStyleId !== b.hoverStyleId )
                    && !followedSoon( b.id, i, d.timestamp )
                );

                if( seen && ( prev ? ( hasContentChange( prev, b ) || styleHeld ) : !goneSoon( b.id, i, d.timestamp ))){ return true }

                if( !prev ){ mountedAt.set( b.id, d.timestamp ) }

                state.set( b.id, b );
            }
        }

        return false;
    };

    const pushEvent = ( event: ReplayEvent, kfEvent?: ReplayEvent ): void =>
    {
        let ev: ReplayEvent | null = event;
        let kf                     = kfEvent;

        if( ev.type === T_PATCH && ev.upserts.length > 0 && lookahead.length > 0 )
        {
            const upsertById = new Map( ev.upserts.map(( b ) => [ b.id, b ]));
            let cleared      = false;
            const locMount   = new Map<number, boolean>();
            const isMounted  = ( id: number ): boolean => locMount.get( id ) ?? ( !cleared && settledBoxesById.has( id ));
            const earliest   = new Map<number, number>();

            for( let i = 0; i < lookahead.length; i++ )
            {
                const curEv = lookahead[ i ]![ 0 ];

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
                    lookahead.splice( idx, 0, [ makePatch( lookahead[ idx ]![ 0 ].timestamp, boxes.sort( byOrder )) ]);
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
            const split = splitLeadUpserts( ev, kf );

            for( const id of upIds ){ leadWakeTs.delete( id ) }

            if( split )
            {
                pushEvent( split[ 0 ], split[ 1 ]);
                ev = split[ 2 ];
                kf = split[ 3 ];
            }
        }

        const isStickyId = ( id: number ): boolean => stickyEls.has( knownElements.get( id )! );

        if( ev?.type === T_PATCH && ev.moves.length > 0 && stickyEls.size > 0 && lookahead.length > 0 )
        {
            const aligned  = new Set<number>();
            const inserts  = new Map<number, VisualGeometryUpdate[]>();
            const gapMs    = scrollThrottleMs + DEFAULT_IDLE_CALLBACK_TIMEOUT_MS * 2;
            const clampPos = ( p: number, n: number, ps: number, ns: number, cs: number ): number =>
                abs(( p - ps ) - ( n - ns )) <= 1
                    ? cs + n - ns
                    : ( n > p ? max( p, min( n, cs + n - ns )) : ( n < p ? min( p, max( n, cs + p - ps )) : n ));

            for( const m of ev.moves )
            {
                if( !isStickyId( m.id )){ continue }

                let scrollTid: number | undefined;

                for( let pid = m.parentId ?? knownBoxes.get( m.id )?.parentId, d = 0; pid !== undefined && d < 32; d++ )
                {
                    const pb = knownBoxes.get( pid );

                    if( pb?.scrollable ){ scrollTid = pid; break }

                    pid = pb?.parentId;
                }

                const sb = settledBoxesById.get( m.id );
                let px   = sb?.x;
                let py   = sb?.y;
                let csx  = scrollTid === undefined ? settledSx : ( settledBoxesById.get( scrollTid )?.scrollLeft ?? 0 );
                let csy  = scrollTid === undefined ? settledSy : ( settledBoxesById.get( scrollTid )?.scrollTop ?? 0 );
                let psx  = csx;
                let psy  = csy;
                let scs: Array<[ number, ReplayScrollEvent ]> = [];

                for( let i = 0; i < lookahead.length; i++ )
                {
                    const cur = lookahead[ i ]![ 0 ];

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
                    lookahead.splice( sIdx + 1, 0, [ makePatch( lookahead[ sIdx ]![ 0 ].timestamp, [], mvList ) ]);
                }

                const keepMove = ( m: VisualGeometryUpdate ): boolean => !aligned.has( m.id );
                const trimmed  = { ...ev, moves : ev.moves.filter( keepMove ) };
                ev             = isEmptyPatch( trimmed ) ? null : trimmed;

                if( ev && kf?.type === T_PATCH ){ kf = { ...kf, moves : kf.moves.filter( keepMove ) } }
            }
        }

        if( ev )
        {
            let idx = lookahead.length;

            while( idx > 0 && lookahead[ idx - 1 ]![ 0 ].timestamp > ev.timestamp ){ idx -= 1 }

            // Same-timestamp SCROLL must not precede its lead PATCH
            while(
                idx > 0
                && lookahead[ idx - 1 ]![ 0 ].timestamp === ev.timestamp
                && lookahead[ idx - 1 ]![ 0 ].type === T_SCROLL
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
                        const e = lookahead[ j ]![ 0 ];

                        if( e.type === T_PATCH || e.type === T_SNAP )
                        {
                            const hit = ( e.type === T_SNAP ? e.boxes : e.upserts ).find(( x ) => x.id === id );

                            if( hit ){ return hit }

                            if(( e.type === T_SNAP && !e.preserveDormant ) || e.removals?.includes( id )){ return null }
                        }
                    }

                    return settledBoxesById.get( id ) ?? null;
                };

                for( let i = idx - 1; i >= 0 && ( upIds.size > 0 || mvById.size > 0 ); i-- )
                {
                    const item = lookahead[ i ]!;
                    const prev = item[ 0 ];

                    if( BARRIER_TYPES.has( prev.type )){ break }

                    if( prev.type === T_SCROLL )
                    {
                        if( prev.targetId !== undefined ){ deleteFromCols([ upIds, mvById ], prev.targetId ) }

                        if( stickyEls.size > 0 )
                        {
                            for( const sid of fromIter( mvById.keys()))
                            {
                                if( isStickyId( sid )){ mvById.delete( sid ) }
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
                    const held = ev.timestamp - prev.timestamp >= TRANSIENT_STATE_MAX_MS;
                    const animBetween = ( id: number ): boolean =>
                    {
                        for( let j = i + 1; j < idx; j++ )
                        {
                            const mid = lookahead[ j ]![ 0 ];

                            if( mid.type === T_ANIM && mid.targetId === id ){ return true }
                        }

                        return false;
                    };

                    for( const b of prev.upserts )
                    {
                        const next = evUpById.get( b.id );
                        const styleStayed = held && !lastMotionEnd.has( b.id ) && !animBetween( b.id );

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
                        lookahead.splice( i, 1 );
                        idx -= 1;
                    }
                }
            }

            lookahead.splice( idx, 0, kf !== undefined ? [ ev, kf ] : [ ev ]);
        }

        if( !settlingLookahead && lookahead.length > 0 )
        {
            const nowTs = now();

            if( lookaheadWindowMs <= 0 ){ settleLookaheadUpTo( nowTs ) }
            else if( nowTs - lookahead[ 0 ]![ 0 ].timestamp >= 2 * lookaheadWindowMs )
            {
                settleLookaheadUpTo( nowTs - lookaheadWindowMs );
            }
        }
    };

    const applyAnimEndGeom = ( box: VisualBox | undefined, anim: ReplayAnimationEvent, ts: number ): void =>
    {
        if( !box ){ return }

        const kf = interpolateAnimationKeyframeAt( anim, ts );

        for( const k of KF_NUM_KEYS )
        {
            if( kf[ k ] !== undefined ){ box[ k ] = kf[ k ]! }
        }
    };

    const advanceSettledAnims = ( upToTs: number, sliceRemaining: boolean ): void =>
    {
        if( settledAnims.length === 0 ){ return }

        const done: Array<[ ReplayAnimationEvent, number ]> = [];
        const rem: ReplayAnimationEvent[]                   = [];

        for( const anim of settledAnims )
        {
            if( !settledBoxesById.has( anim.targetId )){ continue }

            const endTs = anim.timestamp + max( 0, anim.duration );

            if( endTs <= upToTs ){ done.push([ anim, endTs ]) }
            else { rem.push( anim ) }
        }

        if( done.length > 1 ){ done.sort(( a, b ) => a[ 1 ] - b[ 1 ]) }

        for( const [ anim, endTs ] of done )
        {
            applyAnimEndGeom( settledBoxesById.get( anim.targetId ), anim, endTs );
        }

        if( !sliceRemaining )
        {
            settledAnims = rem;

            return;
        }

        const next: ReplayAnimationEvent[] = [];

        for( const anim of rem )
        {
            const b = settledBoxesById.get( anim.targetId );

            if( b && upToTs < anim.timestamp + anim.duration )
            {
                applyAnimEndGeom( b, anim, upToTs );
                next.push( anim.timestamp < upToTs ? sliceAnimationAtCutoff( anim, upToTs ) : ( cloneReplayEvent( anim, 0 ) as ReplayAnimationEvent ));
            }
        }

        settledAnims = next;
    };

    const getSettledSnapshot = (): ReplaySnapshotEvent | null =>
    {
        if( !hasSettledStage ){ return null }

        if( !settledSnapCache )
        {
            settledSnapCache =
            {
                type          : T_SNAP,
                timestamp     : settledTs,
                viewportW     : settledVw,
                viewportH     : settledVh,
                scrollX       : settledSx,
                scrollY       : settledSy,
                background    : settledBg,
                boxes         : fromIter( settledBoxesById.values(), cloneVisualBox ).sort( byOrder ),
                totalDomNodes : totalDomNodes || settledDom,
                skippedNodes  : skippedNodes || settledSkip,
                ...( settledFonts ? { fonts : settledFonts } : {})
            };
        }

        return settledSnapCache;
    };

    const commitSettledItem = ( item: StagedTuple ): void =>
    {
        const event = item[ 0 ];

        if( STAGE_TYPES.has( event.type ))
        {
            const resetSnap = event.type === T_SNAP && ( !hasSettledStage || !event.preserveDormant );

            if( resetSnap || hasSettledStage )
            {
                const targetTs = resetSnap ? event.timestamp : max( settledTs, event.timestamp );

                if( !resetSnap ){ advanceSettledAnims( min( event.timestamp, targetTs ), false ) }

                if( event.type === T_SNAP )
                {
                    hasSettledStage = true;
                    settledVw       = event.viewportW;
                    settledVh       = event.viewportH;
                    settledSx       = event.scrollX;
                    settledSy       = event.scrollY;
                    settledBg       = event.background;
                    settledDom      = event.totalDomNodes;
                    settledSkip     = event.skippedNodes;

                    if( event.fonts ){ settledFonts = event.fonts }

                    if( resetSnap )
                    {
                        settledBoxesById.clear();
                        settledVisIds.clear();
                    }
                    else
                    {
                        for( const remId of event.removals ?? []){ settledVisIds.delete( remId ) }
                    }

                    applyBoxMutationEvent( event, settledBoxesById, settledAnims );

                    for( const b of event.boxes )
                    {
                        if( b.hidden ){ settledVisIds.delete( b.id ) }
                        else { settledVisIds.add( b.id ) }
                    }
                }
                else
                {
                    settledDom  = totalDomNodes || settledDom;
                    settledSkip = skippedNodes || settledSkip;

                    if( event.type === T_SCROLL && event.targetId == null )
                    {
                        settledSx = event.scrollX;
                        settledSy = event.scrollY;
                    }
                    else if( event.type === T_RESIZE )
                    {
                        settledVw = event.viewportW;
                        settledVh = event.viewportH;
                    }
                    else if( event.type === T_ANIM )
                    {
                        const tb = settledBoxesById.get( event.targetId );

                        if( tb )
                        {
                            if( event.duration > 0 ){ settledAnims.push( cloneReplayEvent( event, 0 ) as ReplayAnimationEvent ) }
                            else { applyAnimEndGeom( tb, event, event.timestamp ) }
                        }
                    }
                    else
                    {
                        applyBoxMutationEvent( event, settledBoxesById, settledAnims );

                        if( event.type === T_PATCH )
                        {
                            for( const id of [ ...event.removals, ...( event.hiddenIds ?? []) ]){ settledVisIds.delete( id ) }

                            for( const sid of event.shownIds ?? [])
                            {
                                if( settledBoxesById.has( sid )){ settledVisIds.add( sid ) }
                            }

                            for( const b of event.upserts )
                            {
                                if( b.hidden ){ settledVisIds.delete( b.id ) }
                                else { settledVisIds.add( b.id ) }
                            }
                        }
                    }
                }

                if( resetSnap ){ settledAnims = sliceActiveAnimationsAt( settledAnims, targetTs, settledBoxesById ) }
                else { advanceSettledAnims( targetTs, true ) }

                settledTs        = targetTs;
                settledSnapCache = null;
            }
        }

        if( mode === MODE_RING )
        {
            ringBuffer.push( event );
        }
        else
        {
            const head = events[ 0 ];

            // CSS loops settle at loop end stamped with their start: never let them (or any late event) precede a trimmed head snapshot
            if( head?.type === T_SNAP && event.timestamp < head.timestamp )
            {
                if( event.type !== T_ANIM )
                {
                    insertReplayEventSorted( events, { ...event, timestamp : head.timestamp } as ReplayEvent );
                }
                else if( event.timestamp + max( 0, event.duration ) > head.timestamp )
                {
                    insertReplayEventSorted( events, sliceAnimationAtCutoff( event, head.timestamp ));
                }
            }
            else
            {
                insertReplayEventSorted( events, event );
            }

            insertReplayEventSorted( pendingChunk, event );
            eventsByteSum += estimateCompactEventBytes( event );
            const endTs    = event.type === T_ANIM ? event.timestamp + max( 0, event.duration ) : event.timestamp;

            if( endTs > latestTs ){ latestTs = endTs }

            const autoRetain = maxDurationMs === 0 && transport.hasSink && events.length > 512
                ? max( DEFAULT_RING_BUFFER_MS, lookaheadWindowMs * 4 )
                : 0;
            const winMs      = maxDurationMs > 0 ? maxDurationMs : autoRetain;

            if( winMs > 0 && events.length >= 2 )
            {
                let cutoff      = latestTs - winMs;
                const leading   = events[ 0 ];
                const burstTrim = autoRetain > 0 && events.length > 2048;

                if( burstTrim )
                {
                    cutoff = max( cutoff, events[ events.length - 1024 ]!.timestamp );
                }

                if(
                    leading?.type === T_SNAP
                    && (
                        ( cutoff > 0 && leading.timestamp < cutoff && ( maxDurationMs > 0 || burstTrim || leading.timestamp + 5000 <= cutoff ))
                        || ( burstTrim && cutoff >= 0 && leading.timestamp <= cutoff )
                    )
                )
                {
                    const maxSplit = burstTrim && leading.timestamp === cutoff ? events.length - 1024 : events.length;
                    let split      = 1;
                    let domCnt     = leading.totalDomNodes;
                    let skipCnt    = leading.skippedNodes;

                    while( split < maxSplit && events[ split ]!.timestamp <= cutoff )
                    {
                        const ev = events[ split++ ]!;

                        if( ev.type === T_SNAP )
                        {
                            domCnt  = ev.totalDomNodes;
                            skipCnt = ev.skippedNodes;
                        }
                    }

                    const [ snap, anims ] = foldToSnapshot( leading, events.slice( 1, split ), cutoff, domCnt, skipCnt, false );
                    events                = [ snap, ...sliceActiveAnimationsAt( anims, cutoff ), ...events.slice( split ) ];
                    eventsByteSum         = events.reduce(( s, ev ) => s + estimateCompactEventBytes( ev ), 0 );

                    if( !transport.hasSink && pendingChunk.length > 0 && pendingChunk[ 0 ]!.timestamp <= cutoff )
                    {
                        pendingChunk = events.slice();
                    }
                }
            }
        }

        if( event.type === T_SNAP )
        {
            keyframer.markKeyframeEmitted( event.timestamp );
        }
        else if(
            isRecording
            && !emittingKf
            && hasSettledStage
            && keyframer.recordEvent( item[ 1 ] ?? event, settledVisIds.size )
        )
        {
            const snap = getSettledSnapshot();

            if( snap )
            {
                emittingKf = true;

                try
                {
                    if( transport.hasSink && !isRageBurstHeld()){ void takeAndDispatchPendingChunk() }

                    commitSettledItem([
                        { ...( cloneReplayEvent( snap, 0 ) as ReplaySnapshotEvent ), timestamp : event.timestamp }
                    ]);
                }
                finally
                {
                    emittingKf = false;
                }
            }
        }

        if( onEvent && !inCallback )
        {
            const stats = getStats();
            runUserCallback(() => onEvent( event, stats ));
        }
    };

    const settleLookaheadUpTo = ( targetTs: number, drainAll = false ): void =>
    {
        const top = drainAll ? max( targetTs, lookahead.at( -1 )?.[ 0 ].timestamp ?? targetTs ) : targetTs;

        if( top > watermarkTs ){ watermarkTs = top }

        if( settlingLookahead || watermarkTs < 0 || lookahead.length === 0 ){ return }

        settlingLookahead = true;

        try
        {
            const estBytes = ( evs: readonly ReplayEvent[], allStyles: Record<number, VisualStyleRecord> ): number =>
            {
                let bytes = 0;

                for( const ev of evs ){ bytes += estimateCompactEventBytes( ev ) + ( ev.type === T_SNAP ? 12 : 0 ) }

                const refs = pickReferencedStyles( allStyles, evs );

                for( const id of objKeys( refs ))
                {
                    if( !dict.emittedStyleIds.has( +id )){ bytes += estimateCompactStyleBytes( refs[ +id ]! ) }
                }

                return bytes;
            };

            while( lookahead.length > 0 && lookahead[ 0 ]![ 0 ].timestamp <= watermarkTs )
            {
                const cutoff = watermarkTs;
                let due      = 0;

                while( due < lookahead.length && lookahead[ due ]![ 0 ].timestamp <= cutoff ){ due += 1 }

                let span: StagedTuple[] = [];
                const flushSpan         = (): void =>
                {
                    if( span.length === 0 ){ return }

                    const cur = span;
                    span      = [];
                    const deltas = cur.filter(( x ) => x[ 0 ].type === T_PATCH || x[ 0 ].type === T_ANIM );

                    if( hasSettledStage && deltas.length >= 2 && !foldHidesVisibleContent( deltas, deltas.at( -1 )![ 0 ].timestamp ))
                    {
                        const baseSnap             = getSettledSnapshot()!;
                        const lastDelta            = deltas.at( -1 )!;
                        const tEnd                 = lastDelta[ 0 ].timestamp;
                        const stageEvents          = cur.map(( x ) => x[ 0 ]).filter(( ev ) => STAGE_TYPES.has( ev.type ) && ev.timestamp <= tEnd );
                        const [ candidate, anims ] = foldToSnapshot(
                            baseSnap,
                            [ ...settledAnims, ...stageEvents ],
                            tEnd,
                            totalDomNodes || baseSnap.totalDomNodes,
                            skippedNodes || baseSnap.skippedNodes
                        );
                        const allStyles = getCachedStyles();

                        if( anims.length === 0 && estBytes([ candidate ], allStyles ) < estBytes( deltas.map(( x ) => x[ 0 ]), allStyles ))
                        {
                            for( const item of cur )
                            {
                                if( item[ 0 ].type !== T_PATCH && item[ 0 ].type !== T_ANIM ){ commitSettledItem( item ) }
                                else if( item === lastDelta ){ commitSettledItem([ candidate ]) }
                            }

                            return;
                        }
                    }

                    for( const item of cur ){ commitSettledItem( item ) }
                };

                for( const item of lookahead.splice( 0, due ))
                {
                    if( BARRIER_TYPES.has( item[ 0 ].type ) || item[ 0 ].type === T_ANIM )
                    {
                        flushSpan();
                        commitSettledItem( item );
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
            settlingLookahead = false;
        }
    };

    const takeSnapshot = (): ReplaySnapshotEvent =>
    {
        const nowTs = now();

        flushPendingScrollEvents( Infinity, true );
        clearMicro();
        drainPendingObservers( false );

        if( !suppressReads ){ settleCompactor( nowTs, false ) }

        settleLookaheadUpTo( nowTs );

        if( needsPostTruncKf )
        {
            needsPostTruncKf = false;
            clearCols([ knownBoxes, dormantIds, hiddenIds, ancHiddenIds ]);
            hydratedEls = new WeakSet();
        }

        const preserveDormant = knownBoxes.size > 0;
        const prevInh         = preserveDormant ? new Map( scanCtx.inheritedByBoxId ) : null;
        rootStyleDirty        = false;
        const rootChanged     = Boolean( rootStyle ) && refreshRootStyle( nowTs );

        const geom            = refreshScanOptions();
        refreshRoot();

        if( root && scanCtx.root !== root ){ scanCtx.root = root }

        const scanned         = scanViewport( root, scanOpts, scanCtx );

        clearCols([ dirtyEls, dirtyStyleEls ]);
        clearStyleFlags();
        subtreeInvalidatedEls = new WeakSet();

        if( !rootStyle && hasStyleKeys( scanned.rootStyle )){ adoptRootStyle( scanned.rootStyle ) }

        const prevEls   = new Map( knownElements );
        const motionIds = new Set([ ...inFlightMotion, ...activeTransitions.keys(), ...motionMutations.keys() ]);
        const prevKf    = emittingKf;
        emittingKf      = true;

        try
        {
            for( const id of motionIds )
            {
                const el = scanned.elementById.get( id ) ?? prevEls.get( id );

                if( !el?.isConnected )
                {
                    finalizeMotionBeforeRemoval( id, nowTs, el );
                    deleteFromCols([ activeTransitions, motionMutations ], id );
                }
            }
        }
        finally
        {
            emittingKf = prevKf;
        }

        const removals: number[]       = [];
        const newlyHidden: VisualBox[] = [];

        if( preserveDormant )
        {
            const hidCache = new Map<Element, boolean>();

            for( const prevId of fromIter( knownBoxes.keys()))
            {
                if( !knownBoxes.has( prevId ) || scanned.elementById.has( prevId ) || scanned.pseudoIds.has( prevId )){ continue }

                const wasHidden = hiddenIds.has( prevId );
                reconcileUnscannedBox( prevId, nowTs, hidCache, removals );

                // A preserveDormant snapshot keeps prior boxes as they were: the hide must travel inside it
                const known = knownBoxes.get( prevId );

                if( !wasHidden && known?.hidden ){ newlyHidden.push( cloneVisualBox( known )) }
            }
        }
        else
        {
            clearCols( boxStateCols );
        }

        visibleIds.clear();
        lastMotionEnd.clear();
        hadChildList = hadChildRemoval = needsSweep = false;
        lastScrollByTarget.set( 0, [ geom.scrollX, geom.scrollY ]);

        for( const box of scanned.boxes )
        {
            const el = scanned.elementById.get( box.id );

            if( el )
            {
                normalizeBoxGeometry(
                    box,
                    el,
                    geom.scrollX,
                    geom.scrollY,
                    scanned.rectById.get( box.id ),
                    box.parentId !== undefined ? scanned.rectById.get( box.parentId ) : undefined
                );
                setKnownElement( box.id, el );
            }

            if( preserveDormant ){ box.hoverStyleId ??= knownBoxes.get( box.id )?.hoverStyleId }

            saveKnownBox( box, nowTs );
            markBoxVisible( box.id );

            if( box.scrollable ){ lastScrollByTarget.set( box.id, [ box.scrollLeft ?? 0, box.scrollTop ?? 0 ]) }
        }

        if( preserveDormant )
        {
            for( const [ id, box ] of knownBoxes )
            {
                if( visibleIds.has( id )){ continue }

                const el = knownElements.get( id );

                if( isConnectedInRoot( el ))
                {
                    scanCtx.elementById.set( id, el );
                    scanCtx.idByElement.set( el, id );
                    scanCtx.visitedElements.add( el );

                    const inh = prevInh?.get( id );

                    if( inh && !scanCtx.inheritedByBoxId.has( id )){ scanCtx.inheritedByBoxId.set( id, inh ) }

                    if( !hiddenIds.has( id ) && !ancHiddenIds.has( id )){ syncScanBox( box ) }
                }
            }
        }

        for( const id of motionIds )
        {
            const el = prevEls.get( id );

            if( !knownElements.has( id ) && el?.isConnected ){ setKnownElement( id, el ) }
        }

        ingestDiscoveredAnimatedAndHovered( scanned.animatedElements, scanned.hoverTaintedElements, nowTs );

        totalDomNodes = scanned.totalDomNodes;
        skippedNodes  = scanned.skippedNodes;
        const pageBg  = [ document.body, document.documentElement ]
            .map(( el ) => ( el ? getComp( el )?.backgroundColor ?? '' : '' ))
            .find(( c ) => !isTransparentColor( c )) ?? '#ffffff';
        lastPageBg    = pageBg;
        const fonts   = collectFontFaceCss({ baseHref : scanOpts.baseHref });

        const snapshot: ReplaySnapshotEvent =
        {
            type          : T_SNAP,
            timestamp     : nowTs,
            ...geom,
            background    : pageBg,
            boxes         : newlyHidden.length > 0 ? [ ...scanned.boxes, ...newlyHidden ] : scanned.boxes,
            totalDomNodes : totalDomNodes,
            skippedNodes  : skippedNodes,
            ...( preserveDormant ? { preserveDormant : true } : {}),
            ...( removals.length > 0 ? { removals : removals } : {}),
            ...( fonts && fonts !== lastFontCss ? { fonts : fonts } : {})
        };

        if( fonts ){ lastFontCss = fonts }

        pushEvent( snapshot );

        if( rootChanged ){ pushRootCarrier( nowTs ) }

        settleLookaheadUpTo( nowTs );

        return snapshot;
    };

    const exportRecording = (): ReplayRecording =>
    {
        drainBoundedDirtyAndForceSettle( now(), false );

        if( mode === MODE_RING ){ return encodeReplayFrame( buildDecodedRingBufferClip()) }

        const offset = events[ 0 ]?.timestamp ?? 0;

        return encodeReplayFrame(
            buildContinuousFrame( events.map(( ev ) => cloneReplayEvent( ev, offset )), getCachedStyles(), offset )
        );
    };

    const flushChunk = async (): Promise<ReplayRecording | null> =>
    {
        drainBoundedDirtyAndForceSettle( now(), true );

        return takeAndDispatchPendingChunk();
    };

    objAssign( self, {
        takeSnapshot    : takeSnapshot,
        getStats        : getStats,
        exportRecording : exportRecording,
        flushChunk      : flushChunk,
        start()
        {
            if( isRecording ){ return }

            // stop() disposes the transport for good (sink detached); a restart on the same instance needs a live one
            if( transportDisposed )
            {
                transport         = makeTransport();
                transportDisposed = false;
            }

            isRecording = true;
            refreshRoot();
            resetCaptureState();
            setCompactor( true );

            markPasswordInputsInSubtree( root );
            setupIntersectionObserver();
            setupResizeObserver();
            takeSnapshot();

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

                if( root )
                {
                    mutationObserver = new MutationObserver( handleRootMutations );
                    mutationObserver.observe( root, opts );
                }

                if( document.head && ( !root || !root.contains( document.head )))
                {
                    headMutationObserver = new MutationObserver(() =>
                    {
                        markStylesheetInvalidated();
                        scheduleIdleWork();
                    });
                    headMutationObserver.observe( document.head, opts );
                }

                const pageEls = [ document.documentElement, document.body ].filter(( el ) => el && ( !root || !root.contains( el )));

                if( pageEls.length > 0 )
                {
                    pageMutationObserver = new MutationObserver(() =>
                    {
                        rootStyleDirty = true;
                        markStylesheetInvalidated();
                        scheduleIdleWork();
                    });

                    for( const el of pageEls ){ pageMutationObserver.observe( el, { attributes : true }) }
                }
            }

            detachListeners();

            const readFormControl = ( ctrl: Element ): [ string, boolean | undefined ] =>
            {
                const ctag = tagOfEl( ctrl );

                if( ctag === 'select' )
                {
                    const sel = ctrl as HTMLSelectElement;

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

                if( force || lastInputByTarget.get( cid ) !== key )
                {
                    const sel = resolveEventSelector( ctrl, cid );
                    lastInputByTarget.set( cid, key );
                    pushEvent({
                        type      : T_INPUT,
                        timestamp : now(),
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
                    if( inRoot( rel )){ markElementStyleDirty( rel, false ) }
                }
            };

            const pas: AddEventListenerOptions = { passive : true };
            const cap: AddEventListenerOptions = { capture : true, passive : true };

            for( const [ types, fn, opts, target = window ] of [
                [
                    'mousemove',
                    ( e: MouseEvent ) =>
                    {
                        if( !isRecording ){ return }

                        if( e.clientX !== ptrX || e.clientY !== ptrY )
                        {
                            suppressHover  = false;
                            lastScrollWall = -Infinity;
                            scrollTaintedUntil.clear();
                            ptrX           = e.clientX;
                            ptrY           = e.clientY;
                        }

                        expireHoverSuppress();

                        const wall = Date.now();

                        if( wall - lastPtrWall >= pointerThrottleMs )
                        {
                            lastPtrWall = wall;
                            pushEvent({ type : T_PTR, timestamp : now(), x : round( e.clientX ), y : round( e.clientY ) });
                        }
                    },
                    pas
                ],
                [
                    'mouseover',
                    ( e: MouseEvent ) =>
                    {
                        if( !isRecording ){ return }

                        if( !isNaN( ptrX ) && ( e.clientX !== ptrX || e.clientY !== ptrY ))
                        {
                            suppressHover = false;
                            scrollTaintedUntil.clear();
                            ptrX          = e.clientX;
                            ptrY          = e.clientY;
                        }

                        expireHoverSuppress();

                        if( suppressHover || Date.now() - lastScrollWall < HOVER_SUPPRESS_MS ){ return }

                        updateHoverTarget( e.target instanceof Element ? e.target : null, true );
                    },
                    pas
                ],
                [
                    'mouseout',
                    ( e: MouseEvent ) =>
                    {
                        if( !isRecording ){ return }

                        const rel = e.relatedTarget instanceof Element ? e.relatedTarget : null;

                        if( hoverTainted.size > 0 )
                        {
                            walkToRoot( e.target instanceof Element ? e.target : null, ( el ) =>
                            {
                                if( hoverTainted.has( el ) && ( !rel || !el.contains( rel ))){ pendingHoverRec.add( el ) }
                            });

                            if( pendingHoverRec.size > 0 ){ scheduleIdleWork() }
                        }

                        expireHoverSuppress();

                        if( !suppressHover && Date.now() - lastScrollWall >= HOVER_SUPPRESS_MS ){ updateHoverTarget( rel, Boolean( rel )) }
                        else if( !rel ){ updateHoverTarget( null ) }
                    },
                    pas
                ],
                [
                    'pointerdown mousedown',
                    ( e: Event ) =>
                    {
                        const t = liveEventEl( e );

                        if( !t ){ return }

                        // Menus / popovers are routinely dismissed or opened by the press itself, ahead of any click
                        const host = findNearestRetained( t )?.[ 1 ] ?? t;
                        markElementStyleDirty( t, false );
                        dirtyDescendants( t, CSS_UI_DIRTY_LIMIT, CSS_UI_DIRTY_DEPTH );

                        if( inRoot( host.parentElement )){ dirtyDescendants( host.parentElement, CSS_UI_DIRTY_LIMIT, 1 ) }

                        scheduleMicroCheckpoint( t, false );
                    },
                    cap
                ],
                [
                    'keydown',
                    ( e: KeyboardEvent ) =>
                    {
                        if( !isRecording || !ACTION_KEYS.has( e.key )){ return }

                        const active = document.activeElement;
                        const el     = inRoot( active ) && active !== root ? active : null;

                        if( el )
                        {
                            markElementStyleDirty( el, false );
                            dirtyDescendants( el, CSS_UI_DIRTY_LIMIT, CSS_UI_DIRTY_DEPTH );

                            if( el.parentElement && inRoot( el.parentElement )){ dirtyDescendants( el.parentElement, CSS_UI_DIRTY_LIMIT, 1 ) }
                        }

                        scheduleMicroCheckpoint( el ?? root, false );
                    },
                    cap
                ],
                [ 'resize', () => handleResize( false ), pas ],
                [ 'popstate hashchange', () => handleResize( true ), pas ],
                [
                    'click',
                    ( e: MouseEvent ) =>
                    {
                        if( !isRecording ){ return }

                        const t = e.target instanceof Element ? e.target : null;

                        if( t && !inRoot( t )){ return }

                        const nowTs   = now();
                        const x       = round( e.clientX );
                        const y       = round( e.clientY );
                        const rawInt  = t ? safeClosest( t, INTERACTIVE_SELECTOR ) : null;
                        const intEl   = inRoot( rawInt ) ? rawInt : null;
                        const nearest = findNearestRetained( t );
                        let targetId: number | undefined;
                        let selEl: Element | null = null;

                        if( t )
                        {
                            if(
                                nearest && (
                                    nearest[ 1 ] === t
                                    || ( scanCtx.visitedElements.has( t ) && ( !intEl || intEl.contains( nearest[ 1 ])))
                                )
                            )
                            {
                                [ targetId, selEl ] = nearest;
                            }
                            else
                            {
                                selEl    = intEl ?? t;
                                targetId = getNodeId( selEl );
                            }
                        }

                        const selector = selEl && targetId !== undefined
                            ? resolveEventSelector( selEl, targetId, t ?? undefined )
                            : undefined;

                        pushEvent({
                            type      : T_CLICK,
                            timestamp : nowTs,
                            x         : x,
                            y         : y,
                            ...( targetId !== undefined ? { targetId : targetId } : {}),
                            ...( selector !== undefined ? { selector : selector } : {})
                        });
                        flawDetector.recordClick({
                            target              : t,
                            x                   : x,
                            y                   : y,
                            timestamp           : nowTs,
                            styleLookup         : resolveStyle,
                            targetId            : targetId,
                            interactiveTargetId : intEl ? ( findNearestRetained( intEl )?.[ 0 ] ?? targetId ) : undefined,
                            selector            : selector
                        });

                        if( t ){ markElementStyleDirty( t, false ) }

                        scheduleMicroCheckpoint( t, false );

                        if( flawDetector.hasPendingChecks ){ scheduleIdleWork() }
                    },
                    cap
                ],
                [
                    'scroll',
                    ( e: Event ) =>
                    {
                        if( !isRecording ){ return }

                        const wall     = Date.now();
                        lastScrollWall = wall;
                        suppressHover  = true;
                        armHoverSuppressTimer();
                        flawDetector.notifyScroll();

                        const t                    = e.target;
                        const isDoc                = t === document || t === window || t === document.documentElement || t === document.body;
                        let el: HTMLElement | null = null;
                        let key                    = 0;
                        let tid: number | undefined;

                        if( !isDoc && t instanceof HTMLElement )
                        {
                            if( !inRoot( t )){ return }

                            const id = nodeToId.get( t );

                            if( id === undefined || !knownBoxes.has( id ))
                            {
                                if( !intersectionObserver )
                                {
                                    needsSweep = true;
                                    scheduleIdleWork();
                                }

                                return;
                            }

                            el  = t;
                            key = tid = id;
                            nestedLeadProbe.add( t );
                            scheduleIdleWork();
                        }

                        if( !intersectionObserver )
                        {
                            needsSweep = true;
                            scheduleIdleWork();
                        }
                        else
                        {
                            // Targeted idle drain only — never global needsSweep while IO is installed
                            scheduleIdleWork();
                        }

                        const cur = el ? { scrollX : round( el.scrollLeft || 0 ), scrollY : round( el.scrollTop || 0 ) } : readWindowScroll();
                        pendingScroll.set( key, [ el, now(), tid, cur.scrollX, cur.scrollY ]);
                        const elapsed = wall - ( lastScrollWallByTarget.get( key ) ?? -Infinity );

                        if( elapsed >= scrollThrottleMs )
                        {
                            commitPendingScroll( key, wall, true );
                        }
                        else if( !scrollTimers.has( key ))
                        {
                            scrollTimers.set( key, setTimeout(() => commitPendingScroll( key ), max( 1, scrollThrottleMs - elapsed )));
                        }
                    },
                    cap
                ],
                [
                    'input change',
                    ( e: Event ) =>
                    {
                        const rawTarget = liveEventEl( e );

                        if( !rawTarget ){ return }

                        flawDetector.notifyInput();

                        const tag                    = rawTarget.tagName.toLowerCase();
                        let targetEl: Element | null = null;
                        let rawVal                   = '';
                        let checked: boolean | undefined;
                        const formControl            = /^(?:input|textarea|select)$/.test( tag );

                        if( formControl )
                        {
                            targetEl = rawTarget;
                            [ rawVal, checked ] = readFormControl( rawTarget );
                        }
                        else
                        {
                            const ce = safeClosest( rawTarget, '[contenteditable]:not([contenteditable="false"])' );

                            if( inRoot( ce ))
                            {
                                targetEl = ce;
                                rawVal   = readEditableText( ce );
                            }
                        }

                        if( !targetEl ){ return }

                        const id        = getNodeId( targetEl );
                        const masked    = shouldMask( targetEl, id );
                        const checkable = checked !== undefined;

                        if( masked && checkable ){ checked = undefined }

                        const val   = masked ? ( checkable ? MASKED_CHECKABLE_VALUE : maskValue( rawVal )) : rawVal;
                        const known = knownBoxes.get( id );

                        // Only form controls carry `value`; editing hosts get their text from child box upserts
                        if( known && formControl && !( masked && checkable ))
                        {
                            if( checked !== undefined ){ known.checked = checked }
                            else if( val ){ known.value = val }
                            else { delete known.value }

                            syncScanBox( known );
                        }

                        // `change` mostly repeats the preceding `input`; masked typing repeats identical values but each keystroke still counts
                        emitInputEvent( targetEl, id, val, checked, e.type === 'input' );
                        markElementStyleDirty( targetEl, false );

                        // :checked + sibling / adjacent label paints often have no DOM mutation — force a style rescan
                        if( checkable )
                        {
                            dirtyCheckableRelatives( targetEl );

                            if( tag === 'input' && ( targetEl as HTMLInputElement ).type.toLowerCase() === 'radio' )
                            {
                                const radio = targetEl as HTMLInputElement;
                                const scope = radio.form ?? root;

                                if( radio.name && scope )
                                {
                                    for( const peer of fromIter( scope.querySelectorAll( `input[type="radio"][name="${escapeCssString( radio.name )}"]` )))
                                    {
                                        if( peer === radio || !inRoot( peer ) || ( !radio.form && ( peer as HTMLInputElement ).form )){ continue }

                                        const peerId     = getNodeId( peer );
                                        const peerKnown  = knownBoxes.get( peerId );
                                        const peerChk    = Boolean(( peer as HTMLInputElement ).checked );

                                        if( !shouldMask( peer, peerId ) && peerKnown && peerKnown.checked !== peerChk )
                                        {
                                            peerKnown.checked = peerChk;
                                            syncScanBox( peerKnown );
                                            emitInputEvent( peer, peerId, peerChk ? 'checked' : 'unchecked', peerChk );
                                        }

                                        markElementStyleDirty( peer, false );
                                        dirtyCheckableRelatives( peer );
                                    }
                                }
                            }
                        }

                        scheduleMicroCheckpoint( targetEl, false );
                    },
                    cap
                ],
                [
                    'focusin focusout submit reset',
                    ( e: Event ) =>
                    {
                        const el = liveEventEl( e );

                        if( !isRecording || ( e.target instanceof Element && !el )){ return }

                        if( e.type === 'submit' )
                        {
                            flawDetector.notifyInput();
                            const target = el ?? root;

                            if( target ){ scheduleMicroCheckpoint( target, false ) }

                            return;
                        }

                        if( e.type === 'reset' )
                        {
                            flawDetector.notifyInput();
                            const formEl = el && tagOfEl( el ) === 'form' ? ( el as HTMLFormElement ) : null;

                            if( formEl )
                            {
                                queueMicrotask(() =>
                                {
                                    if( !isRecording || e.defaultPrevented || !inRoot( formEl )){ return }

                                    for( const ctrl of fromIter( formEl.elements ))
                                    {
                                        if( !( ctrl instanceof Element ) || !inRoot( ctrl ) || !/^(?:input|textarea|select)$/.test( tagOfEl( ctrl ))){ continue }

                                        const cid                 = getNodeId( ctrl );
                                        const masked              = shouldMask( ctrl, cid );
                                        const [ rawVal, rawChk ]  = readFormControl( ctrl );
                                        const isChk               = rawChk !== undefined;
                                        const chk                 = masked && isChk ? undefined : rawChk;
                                        const val                 = masked ? ( isChk ? MASKED_CHECKABLE_VALUE : maskValue( rawVal )) : rawVal;
                                        const known               = knownBoxes.get( cid );
                                        let changed               = false;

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

                                            if( changed ){ syncScanBox( known ) }
                                        }

                                        if( changed || lastInputByTarget.has( cid )){ emitInputEvent( ctrl, cid, val, chk ) }

                                        markElementStyleDirty( ctrl, false );
                                    }

                                    scheduleMicroCheckpoint( formEl, false );
                                });
                            }

                            return;
                        }

                        if( e.type === 'focusin' ){ flawDetector.notifyFocus( e.target ) }

                        if( el )
                        {
                            markElementStyleDirty( el, false );
                            scheduleMicroCheckpoint( el, true );
                        }
                    },
                    cap
                ],
                [
                    'transitionrun transitionstart',
                    ( e: Event ) =>
                    {
                        const t = liveEventEl( e );

                        if( !t ){ return }

                        const prop    = ( e as TransitionEvent ).propertyName;
                        const isFocus = Boolean( prop && isFocusRingTransitionProperty( prop ));
                        const cur     = pendingTransitions.get( t );

                        if( cur )
                        {
                            if( prop )
                            {
                                cur[ 2 ] = true;

                                if( !isFocus ){ cur[ 1 ] = true }
                            }
                            else if( !cur[ 2 ])
                            {
                                cur[ 1 ] = true;
                            }
                        }
                        else
                        {
                            const nowTs = now();
                            pendingTransitions.set(
                                t,
                                [ nowTs - lastHoverTs <= 40 ? lastHoverTs : nowTs, prop ? !isFocus : true, Boolean( prop ) ]
                            );
                        }

                        scheduleIdleWork();
                    },
                    cap
                ],
                [
                    'transitionend transitioncancel animationstart animationend animationcancel',
                    ( e: Event ) =>
                    {
                        const t = liveEventEl( e );

                        if( !t ){ return }

                        const nowTs = now();

                        if( e.type[ 0 ] === 't' )
                        {
                            pendingTransitionEnds.set( t, nowTs );
                        }
                        else if( e.type === 'animationstart' )
                        {
                            if( !pendingAnimStarts.has( t )){ pendingAnimStarts.set( t, nowTs ) }

                            pendingAnimEnds.delete( t );
                            flawDetector.notifyAnimation( nodeToId.get( t ));
                        }
                        else
                        {
                            pendingAnimEnds.set( t, nowTs );
                        }

                        scheduleIdleWork();
                    },
                    cap
                ],
                [ 'error', ( e: ErrorEvent ) => captureAutoError( 'onerror', { event : e }) ],
                [ 'unhandledrejection', ( e: PromiseRejectionEvent ) => captureAutoError( 'unhandledrejection', { event : e }) ],
                [ 'pagehide', handleUnloadFlush ],
                [
                    'visibilitychange',
                    () =>
                    {
                        if( !isRecording || typeof document === 'undefined' ){ return }

                        if( isDocHidden())
                        {
                            syncAnimTimer( true );

                            for( const id of [ ...inFlightMotion, ...activeTransitions.keys(), ...motionMutations.keys() ])
                            {
                                const el = knownElements.get( id );

                                if( el ){ hiddenMotionEls.add( el ) }
                            }

                            for( const el of [ ...pendingTransitions.keys(), ...styleMutations.keys() ])
                            {
                                hiddenMotionEls.add( el );
                            }

                            if( compactor && ( activeAnims.size > 0 || inFlightMotion.size > 0 || motionMutations.size > 0 ))
                            {
                                compactor.notifyVisibilityHidden( now());
                            }

                            if( transport.hasSink )
                            {
                                handleUnloadFlush();
                            }
                            else
                            {
                                runSuppressed(() =>
                                {
                                    const nowTs = now();

                                    if( compactor ){ ingestCompactedEvents( compactor.drainPendingTail( nowTs )) }

                                    clearCols( inFlightMotionCols );
                                    settleLookaheadUpTo( nowTs, true );
                                });
                            }
                        }
                        else if( document.visibilityState === 'visible' )
                        {
                            let motionDirty = false;

                            for( const el of takeAll( hiddenMotionEls ))
                            {
                                if( isConnectedInRoot( el ))
                                {
                                    dirtyEls.add( el );
                                    dirtyStyleEls.add( el );
                                    hydratedEls.delete( el );
                                    motionDirty = true;
                                }
                            }

                            for( const entry of activeAnims.values())
                            {
                                if( entry[ 3 ] === 1 ){ entry[ 3 ] = 0 }
                            }

                            syncAnimTimer();

                            if( needsPostTruncKf || motionDirty || activeAnims.size > 0 ){ scheduleIdleWork() }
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
                    listeners.push([ target, type, cb, opts ]);
                }
            }

            const fontSet = typeof document !== 'undefined' ? ( document.fonts as EventTarget | undefined ) : undefined;

            if( typeof fontSet?.addEventListener === 'function' )
            {
                try
                {
                    fontSet.addEventListener( 'loadingdone', handleFontsLoadingDone );

                    if( typeof fontSet.removeEventListener === 'function' )
                    {
                        listeners.push([ fontSet, 'loadingdone', handleFontsLoadingDone, undefined ]);
                    }
                }
                catch
                {
                    // FontFaceSet is optional and may throw in locked-down hosts
                }
            }

            if( options.captureConsoleError !== false && !installedConErr )
            {
                let conActive    = true;
                const prev       = console.error;
                prevConsoleErr   = prev;
                deactivateConErr = () => { conActive = false };
                installedConErr  = ( ...args: unknown[]): void =>
                {
                    if( conActive ){ captureAutoError( 'console.error', { args : args }) }

                    prev.apply( console, args );
                };
                console.error    = installedConErr;
            }

            if( typeof window !== 'undefined' && window.history && !deactivateHistory )
            {
                try
                {
                    const hist        = window.history;
                    const prevPush    = hist.pushState;
                    const prevReplace = hist.replaceState;
                    let histActive    = true;
                    const wrapHistory = <F extends ( ...a: never[]) => unknown>( orig: F ): F =>
                        function( this: History, ...args: Parameters<F> ): ReturnType<F>
                        {
                            const res = orig.apply( this, args ) as ReturnType<F>;

                            if( histActive && isRecording ){ handleResize( true ) }

                            return res;
                        } as F;
                    const instPush    = typeof prevPush === 'function' ? wrapHistory( prevPush ) : null;
                    const instReplace = typeof prevReplace === 'function' ? wrapHistory( prevReplace ) : null;

                    if( instPush ){ hist.pushState = instPush }

                    if( instReplace ){ hist.replaceState = instReplace }

                    deactivateHistory = (): void =>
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

            armChunkTimer();
            syncAnimTimer();
        },
        stop()
        {
            if( !isRecording ){ return exportRecording() }

            try
            {
                const stopTs = now();
                drainBoundedDirtyAndForceSettle( stopTs, true, true );

                for( const id of fromIter( inFlightMotion ))
                {
                    syncRestingBoxState( id, stopTs, lastMotionEnd.get( id )?.[ 0 ] ?? motionMutations.get( id )?.[ 4 ] ?? stopTs );
                }

                settleLookaheadUpTo( Infinity );
            }
            finally
            {
                isRecording = false;
                clearAllTimers();
                detachListeners();

                for( const obs of [ mutationObserver, headMutationObserver, pageMutationObserver, intersectionObserver, resizeObserver ]){ obs?.disconnect() }

                mutationObserver = headMutationObserver = pageMutationObserver = intersectionObserver = resizeObserver = null;
                resizeObserved   = new WeakSet();
                observedEls      = new WeakSet();
                hydratedEls          = new WeakSet();
                observedWeakRefs     = [];
                nextWeakRefCompactAt = OBSERVED_WEAKREF_COMPACT_THRESHOLD;

                setCompactor( false );
                flawDetector.dispose();
                transport.dispose();
                transportDisposed = true;
                clearCols([
                    ...runtimeQueueCols,
                    knownElements,
                    dirtyEls,
                    dirtyStyleEls,
                    mutationStyleEls,
                    dirtySubtrees,
                    microTargets,
                    pendingLeadDormancy,
                    nestedLeadProbe,
                    nestedLeadHeld,
                    stickyEls,
                    hiddenMotionEls,
                    lastInputByTarget,
                    scanCtx.elementById,
                    scanCtx.hiddenSubtreeElements,
                    scanCtx.pendingExpandElements
                ]);
            }

            return exportRecording();
        },
        clear()
        {
            clearAllTimers();

            if( intersectionObserver )
            {
                intersectionObserver.disconnect();
                intersectionObserver = null;

                if( isRecording ){ setupIntersectionObserver() }
            }

            if( resizeObserver )
            {
                resizeObserver.disconnect();
                resizeObserver = null;

                if( isRecording ){ setupResizeObserver() }
            }

            resetCaptureState();
            setCompactor( isRecording );

            if( isRecording )
            {
                markPasswordInputsInSubtree( root );
                takeSnapshot();
                armChunkTimer();
                syncAnimTimer();
            }
        },
        flushDiff()
        {
            if( !isRecording ){ return null }

            clearIdle();
            clearMicro();

            const nowTs = now();
            const patch = runDirtyPass( nowTs, Infinity, Infinity, false, true );
            settleCompactor( nowTs, false );
            settleLookaheadUpTo( nowTs );

            return patch;
        },
        recordError : ( error: unknown, meta?: Record<string, unknown> ) =>
            captureNormalizedError({
                source    : 'manual',
                timestamp : now(),
                error     : error,
                ...( meta !== undefined ? { meta : meta } : {})
            }),
        async flushClip()
        {
            if( mode === MODE_CONT ){ return flushChunk() }

            drainBoundedDirtyAndForceSettle( now(), true );

            if( ringBuffer.eventCount === 0 ){ return null }

            if( !transport.hasSink ){ return buildNextRingBufferWireClip( true ) }

            let built: ReplayRecording | null = null;
            await transport.flushNow(() => ( built = buildNextRingBufferWireClip( true )), { bypassCooldown : true });

            return built;
        }
    });

    return [ () => isRecording, () => mode, () => sessionId ];
}

export class ReplayRecorder
{
    #g                      : [ () => boolean, () => ReplayCaptureMode, () => string ];
    declare start           : () => void;
    declare stop            : () => ReplayRecording;
    declare clear           : () => void;
    declare takeSnapshot    : () => ReplaySnapshotEvent;
    declare flushDiff       : () => ReplayPatchEvent | null;
    declare recordError     : ( error: unknown, meta?: Record<string, unknown> ) => ReplayErrorEvent;
    declare getStats        : () => ReplayStats;
    declare exportRecording : () => ReplayRecording;
    declare flushChunk      : () => Promise<ReplayRecording | null>;
    declare flushClip       : () => Promise<ReplayRecording | null>;

    constructor( options?: ReplayRecorderOptions )
    {
        this.#g = initRecorder( this, options );
    }

    get isRecording(): boolean { return this.#g[ 0 ]() }

    get mode(): ReplayCaptureMode { return this.#g[ 1 ]() }

    get sessionId(): string { return this.#g[ 2 ]() }
}
