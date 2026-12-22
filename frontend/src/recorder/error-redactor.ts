import { BOX_STR_KEYS, KF_NUM_KEYS, KF_STR_KEYS, OP_NAMES } from '../codec';
import type { CompactorKeyframeProps } from '../compactor';
import
{
    DEFAULT_IDLE_CALLBACK_TIMEOUT_MS,
    DEFAULT_MOTION_SETTLE_IDLE_MS,
    REPLAY_CAPTURE_MODE
}
    from '../constants';
import { isTransparentColor, maskText } from '../scanner';
import
{
    buildSnapshotFromFolded,
    cloneReplayEvent,
    foldEventsToState,
    sliceAnimationAtCutoff
}
    from '../state-folder';
import type
{
    ReplayAnimationEvent,
    ReplayAnimationKeyframe,
    ReplayCaptureMode,
    ReplayErrorEvent,
    ReplayEvent,
    ReplayPatchEvent,
    ReplaySnapshotEvent,
    SessionDictionaryState,
    VisualBox,
    VisualGeometryUpdate,
    VisualStyleRecord
}
    from '../types';

export const { max, min, round, abs, ceil } = Math;
export const { isFinite : isFin, isNaN }    = Number;
export const fromIter                       = Array.from;
export const { keys : objKeys, values : objValues, assign : objAssign } = Object;

export const [
    T_SNAP, T_PATCH, T_PTR, T_CLICK, T_SCROLL, T_RESIZE, T_INPUT, T_ERR, T_ANIM, T_FLAW, T_HOVER
] = OP_NAMES;

export const [ MODE_CONT, MODE_RING ]: [ ReplayCaptureMode, ReplayCaptureMode ] =
[
    REPLAY_CAPTURE_MODE.CONTINUOUS,
    REPLAY_CAPTURE_MODE.RING_BUFFER
];

export const MOTION_SETTLE_MS                   = DEFAULT_MOTION_SETTLE_IDLE_MS;
export const HOVER_SUPPRESS_MS                  = 200;
export const MASKED_CHECKABLE_VALUE             = '•••';
export const TRANSIENT_STATE_MAX_MS             = 100;
export const LEAD_MARGIN_REFRESH_RATIO          = 0.25;
export const NESTED_LEAD_PROBE_MAX_CHILDREN     = 2000;
export const RAGE_BURST_HOLD_MAX_MS             = 10000;
export const HOVER_FULL_DEPTH                   = 3;
export const HOVER_SELF_DEPTH                   = 8;
export const HOVER_SAMPLE_CAP                   = 96;
export const HOVER_DIRTY_CAP                    = 48;
export const CSS_UI_DIRTY_LIMIT                 = 64;
export const CSS_UI_DIRTY_DEPTH                 = 4;
export const MICRO_ADD_CAP                      = 8;
export const OBSERVED_WEAKREF_COMPACT_THRESHOLD = 4096;
export const PSEUDO_KINDS                       = [ 'before', 'marker', 'after', 'backdrop' ] as const;

export const ACTION_KEYS            = /* @__PURE__ */ new Set([ 'Escape', 'Enter', ' ', 'Spacebar' ]);
export const ANIMATABLE_KEYS        : ReadonlyArray<keyof CompactorKeyframeProps> = [ ...KF_STR_KEYS, ...KF_NUM_KEYS ];
export const GEOM_MERGE_KEYS        = [ ...KF_NUM_KEYS, 'order', 'parentId', 'fixed' ] as const;
export const WAAPI_META_KEYS        = /* @__PURE__ */ new Set([ 'offset', 'computedOffset', 'easing', 'composite' ]);
export const BARRIER_TYPES          = /* @__PURE__ */ new Set<ReplayEvent[ 'type' ]>([ T_SNAP, T_CLICK, T_INPUT, T_HOVER, T_ERR, T_FLAW ]);
export const STAGE_TYPES            = /* @__PURE__ */ new Set<ReplayEvent[ 'type' ]>([ T_SNAP, T_PATCH, T_INPUT, T_SCROLL, T_RESIZE, T_ANIM ]);

const ERROR_NAME_RE          = /^([A-Za-z_$][\w$]*(?:Error|Exception)|Error):\s+/;
const STACK_FRAME_RE         = /^\s*at\s+(?:.+?\s+\([^)]*\)|(?:async\s+)?(?:\S+:\/\/|\/|\S+:\d+)|\S+\s*\[as\s)|^\S*@\S*:\d+(?::\d+)?\s*$/;
const GENERIC_ERROR_MESSAGES = /* @__PURE__ */ new Set([ 'Unknown error', 'Unhandled promise rejection', 'console.error' ]);

export const WAAPI_PROP_MAP: Record<string, keyof CompactorKeyframeProps> =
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

export const WAAPI_PX_PROP_MAP: Record<string, 'w' | 'h'> =
{
    width  : 'w',
    height : 'h'
};

export type StagedTuple        = [ event: ReplayEvent, keyframerEvent?: ReplayEvent ];
export type UnconfirmedTuple   = [ fn: number, rawEvents: ReplayEvent[], stagedDictAfter: SessionDictionaryState, dispatched: boolean, resolvedOk: boolean, resendDue: boolean ];
export type MotionMutTuple     = [ baselineFull: CompactorKeyframeProps, baselineTs: number, firstFull: CompactorKeyframeProps, firstTs: number, lastTs: number, dirtyProps: Set<keyof CompactorKeyframeProps>, promoted: boolean ];
export type StyleMutCountTuple = [ count: number, firstTs: number, lastTs: number ];
export type PendingTransTuple  = [ startedAtTs: number, nonFocusSeen: boolean, sawAnyProp: boolean ];
export type ActiveTransTuple   = [ toSignature: string, startTs: number ];
export type ActiveAnimTuple    = [ targetId: number, startedAtTs: number, lastSampleTs: number, mode: 0 | 1 | 2, lastTransform?: string, lastOpacity?: string, prevIdleTs?: number, missCount?: number ];
export type PendingScrollTuple = [ targetEl: HTMLElement | null, timestamp: number, targetId: number | undefined, scrollX: number, scrollY: number ];
export type ScrollPairTuple    = [ scrollX: number, scrollY: number ];
export type LastMotionTuple    = [ endTs: number, truncated: boolean, lastKeyframe: ReplayAnimationKeyframe | undefined, x?: number, y?: number, w?: number, h?: number ];
export type BoxRect            = { x : number, y : number, w : number, h : number };
export type ListenerReg        = [ EventTarget, string, EventListener, AddEventListenerOptions | undefined ];

export type ScanSliceLike
=
{
    upserts              : VisualBox[]
    removedIds           : Iterable<number>
    animatedElements     : Iterable<Element>
    hoverTaintedElements : Iterable<Element>
    measuredRects      ? : ReadonlyMap<number, DOMRect>
};

export type RingBaseOpts
=
{
    styles      : Record<number, VisualStyleRecord>
    sessionId   : string
    createdAt   : number
    rootStyle   : VisualStyleRecord | undefined
    rootStyleAt : ( ts: number ) => VisualStyleRecord | undefined
};

export const tagOfEl      = ( el: Element ): string => el.tagName.toLowerCase();
export const isDocHidden  = (): boolean => typeof document !== 'undefined' && document.visibilityState === 'hidden';
export const normTf       = ( v: string | undefined ): string => ( v && v !== 'none' ? v : 'none' );
export const hasStyleKeys = ( st: VisualStyleRecord | undefined ): st is VisualStyleRecord => Boolean( st && objKeys( st ).length > 0 );
export const byOrder      = ( a: VisualBox, b: VisualBox ): number => a.order - b.order;
export const isPasswordType = ( v: string | null | undefined ): boolean => v?.trim().toLowerCase() === 'password';

export function isPasswordInput( el: Element ): boolean
{
    return el.tagName.toLowerCase() === 'input'
        && ( isPasswordType( el.getAttribute( 'type' )) || isPasswordType(( el as HTMLInputElement ).type ));
}

export function takeAll<T>( col: Iterable<T> & { size : number, clear : () => void }): T[]
{
    if( !col.size ){ return [] }

    const out = fromIter( col );
    col.clear();

    return out;
}

export function clearCols( cols: ReadonlyArray<{ clear : () => void }> ): void
{
    for( const c of cols ){ c.clear() }
}

export function deleteFromCols<K>( cols: ReadonlyArray<{ delete : ( key: K ) => unknown }>, key: K ): void
{
    for( const c of cols ){ c.delete( key ) }
}

export function findLast<T, S extends T>( list: readonly T[], pred: ( item: T ) => item is S ): S | undefined
{
    for( let i = list.length - 1; i >= 0; i-- )
    {
        const item = list[ i ]!;

        if( pred( item )){ return item }
    }

    return undefined;
}

export function makePatch(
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

export function isEmptyPatch( p: ReplayPatchEvent ): boolean
{
    return !( p.upserts.length || p.moves.length || p.removals.length || p.hiddenIds?.length || p.shownIds?.length );
}

export function hasVisualChange( prev: VisualBox, next: VisualBox ): boolean
{
    for( const k of [
        ...BOX_STR_KEYS,
        ...( 'styleId hoverStyleId checked disabled fixed inline clip clipX clipY scrollable interactive rangeBounds multiple'.split( ' ' ))
    ] as ReadonlyArray<keyof VisualBox> )
    {
        if( prev[ k ] !== next[ k ]){ return true }
    }

    return false;
}

export function hasContentChange( prev: VisualBox, next: VisualBox ): boolean
{
    return prev.text !== next.text || prev.value !== next.value || prev.checked !== next.checked;
}

export function hasGeomChange( prev: VisualBox, next: VisualBox, hadChildList: boolean ): boolean
{
    return prev.x !== next.x || prev.y !== next.y || prev.w !== next.w || prev.h !== next.h
        || prev.parentId !== next.parentId || ( hadChildList && prev.order !== next.order );
}

export function buildMove( box: VisualBox ): VisualGeometryUpdate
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

export function collectDirtyKeys(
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

export function ensureIdentityBaseline(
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

export function pickDirtyProps(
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

export function makeFullMotionProps(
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

export function foldToSnapshot(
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

export function sliceActiveAnimationsAt(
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

export function redactErrorText( text: string ): string
{
    const m = ERROR_NAME_RE.exec( text );

    return m ? m[ 0 ] + maskText( text.slice( m[ 0 ].length )) : maskText( text );
}

export function redactMetaValue( val: unknown, depth: number, seen: WeakSet<object> ): unknown
{
    if( typeof val === 'string' ){ return maskText( val ) }

    if( !val || typeof val !== 'object' ){ return val }

    if( depth <= 0 ){ return '[Truncated]' }

    if( seen.has( val )){ return '[Circular]' }

    seen.add( val );

    try
    {
        if( Array.isArray( val )){ return val.map(( item ) => redactMetaValue( item, depth - 1, seen )) }

        const out: Record<string, unknown> = {};

        for( const k of objKeys( val as Record<string, unknown> ))
        {
            out[ k ] = redactMetaValue(( val as Record<string, unknown> )[ k ], depth - 1, seen );
        }

        return out;
    }
    finally
    {
        seen.delete( val );
    }
}

// Keep the error class and the frames (functions + file:line:col) for debugging; redact everything the message could have interpolated
export function redactErrorEvent( evt: ReplayErrorEvent ): ReplayErrorEvent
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
}

export { DEFAULT_IDLE_CALLBACK_TIMEOUT_MS };
