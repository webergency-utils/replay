import { REPLAY_EVENT_TYPE } from '../constants';
import type
{
    ReplayAnimationEvent,
    ReplayErrorSource,
    VisualBox,
    VisualStyleRecord
}
    from '../types';

export const STYLE_PROP_KEYS = /* @__PURE__ */ (
    'bg bgImage border borderColor borderTop borderRight borderBottom borderLeft radius shadow outline color '
    + 'font fontSize fontWeight fontFamily lineHeight textAlign letterSpacing textDecoration textTransform '
    + 'padding opacity overflow zIndex display alignItems justifyContent gap objectFit whiteSpace transform cursor '
    + 'fontStyle textShadow textOverflow filter backdropFilter clipPath mixBlendMode backgroundSize backgroundPosition backgroundRepeat transformOrigin bgClip textFillColor '
    + 'maskImage maskSize maskPosition maskRepeat maskComposite flexDirection flexWrap justifyItems alignContent alignSelf overflowX overflowY objectPosition '
    + 'wordBreak overflowWrap textIndent direction writingMode verticalAlign accentColor colorScheme placeholderColor'
).split( ' ' ) as ReadonlyArray<Exclude<keyof VisualStyleRecord, 'ext'>>;

export const BOX_BOOL_KEYS         = /* @__PURE__ */ 'interactive clip scrollable hidden disabled'.split( ' ' ) as ReadonlyArray<keyof VisualBox>;
export const BOX_FLAG_INLINE       = 1 << 20;
export const BOX_FLAG_RANGE_BOUNDS = 1 << 21;
export const BOX_FLAG_CLIP_X       = 1 << 22;
export const BOX_FLAG_CLIP_Y       = 1 << 23;
export const BOX_FLAG_MULTIPLE     = 1 << 24;
export const BOX_NUM_KEYS          = [ 'parentId', 'hoverStyleId', 'scrollLeft', 'scrollTop' ] as const;
export const BOX_STR_KEYS          = [ 'placeholderLabel', 'text', 'value', 'placeholder', 'inputType', 'src', 'svg' ] as const;
export const BOX_OPT_KEYS          = /* @__PURE__ */ [ ...BOX_NUM_KEYS, ...BOX_STR_KEYS ];
export const KF_STR_KEYS           = [ 'opacity', 'transform', 'bg', 'color', 'filter', 'shadow' ] as const;
export const KF_NUM_KEYS           = [ 'x', 'y', 'w', 'h' ] as const;
export const MOVE_NUM_KEYS         = /* @__PURE__ */ [ ...KF_NUM_KEYS, 'order', BOX_NUM_KEYS[ 0 ] ];
export const KF_KEYS               = /* @__PURE__ */ [ KF_STR_KEYS[ 0 ], KF_STR_KEYS[ 1 ], ...KF_NUM_KEYS, KF_STR_KEYS[ 2 ], KF_STR_KEYS[ 3 ], KF_STR_KEYS[ 4 ], KF_STR_KEYS[ 5 ] ];
// bit i of the keyframe presence mask: opacity, transform, x, y, w, h, bg, color, filter, shadow (string slots 0,1,6,7,8,9)
export const KF_STR_MASK           = 0b1111000011;
export const ERROR_SOURCES         = /* @__PURE__ */ (
    'onerror unhandledrejection console.error manual'
).split( ' ' ) as readonly ReplayErrorSource[];
export const ERROR_OPT_KEYS        = /* @__PURE__ */ 'stack filename lineno colno'.split( ' ' );
export const TARGET_SEL_KEYS       = [ 'targetId', 'selector' ] as const;
export const OP_MIN_LEN            = [ 10, 5, 4, 4, 4, 4, 4, 4, 6, 6, 4 ] as const;
export const OP_NAMES =
[
    REPLAY_EVENT_TYPE.SNAPSHOT,
    REPLAY_EVENT_TYPE.PATCH,
    REPLAY_EVENT_TYPE.POINTER,
    REPLAY_EVENT_TYPE.CLICK,
    REPLAY_EVENT_TYPE.SCROLL,
    REPLAY_EVENT_TYPE.RESIZE,
    REPLAY_EVENT_TYPE.INPUT,
    REPLAY_EVENT_TYPE.ERROR,
    REPLAY_EVENT_TYPE.ANIMATION,
    REPLAY_EVENT_TYPE.FLAW,
    REPLAY_EVENT_TYPE.HOVER
] as const;
export const STAT_KEYS = /* @__PURE__ */ (
    'totalDomNodes capturedBoxes skippedNodes uniqueStyles eventCount errorCount estimatedBytes'
).split( ' ' ) as ReadonlyArray<
    'totalDomNodes' | 'capturedBoxes' | 'skippedNodes' | 'uniqueStyles' | 'eventCount' | 'errorCount' | 'estimatedBytes'
>;

export const UTF8_ENCODER = /* @__PURE__ */ new TextEncoder();
export const noop         = (): void => undefined;
export const rnd          = Math.round;
export const isArr        = Array.isArray;
export const isView       = ArrayBuffer.isView;
export const { isFinite : isFin, isInteger : isInt } = Number;

export type StringInterner = ( value: string ) => number;
export type StringResolver = ( rawId: unknown ) => string;

export function fail( msg: string ): never
{
    throw new Error( msg );
}

export function objTag( v: unknown ): string
{
    return Object.prototype.toString.call( v );
}

export function isUint8( v: unknown ): v is Uint8Array
{
    return v instanceof Uint8Array || ( isView( v ) && objTag( v ) === '[object Uint8Array]' );
}

export function isArrBuf( v: unknown ): v is ArrayBuffer
{
    return v instanceof ArrayBuffer || objTag( v ) === '[object ArrayBuffer]';
}

export function isPlainObj( v: unknown ): v is Record<string, unknown>
{
    return typeof v === 'object' && v !== null && !isArr( v );
}

export function toUint8View( v: ArrayBufferView | ArrayBuffer ): Uint8Array
{
    return isView( v ) ? new Uint8Array( v.buffer, v.byteOffset, v.byteLength ) : new Uint8Array( v );
}

export function isGzipBytes( bytes: Uint8Array ): boolean
{
    return bytes.byteLength >= 2 && bytes[ 0 ] === 0x1f && bytes[ 1 ] === 0x8b;
}

export function encTri( v: boolean | undefined ): number
{
    return v == null ? 0 : ( v ? 2 : 1 );
}

export function packMask(
    src: Record<string, unknown>,
    keys: readonly string[],
    tail: unknown[],
    bitOffset = 0,
    strMask = 0,
    intern?: StringInterner
): number
{
    let mask = 0;

    for( let i = 0; i < keys.length; i++ )
    {
        const v = src[ keys[ i ]! ];

        if( v != null )
        {
            mask |= 1 << ( bitOffset + i );
            tail.push(( strMask & ( 1 << i )) && intern ? intern( v as string ) : v );
        }
    }

    return mask;
}

export function getAnimFlags( ev: ReplayAnimationEvent ): number
{
    return ( ev.truncated ? 1 : 0 )
        | ( ev.periodMs != null ? 2 : 0 )
        | ( ev.alternate ? 4 : 0 )
        | ( ev.phaseOffsetMs != null && ev.phaseOffsetMs > 0 ? 8 : 0 );
}

export function checkAnimTiming(
    periodMs: number | undefined,
    phaseOffsetMs: number | undefined,
    requireCyclic: boolean
): void
{
    if( periodMs != null && ( !isFin( periodMs ) || periodMs <= 0 )){ fail( 'Invalid periodMs' ) }

    if( phaseOffsetMs != null && ( !isFin( phaseOffsetMs ) || phaseOffsetMs < 0 )){ fail( 'Invalid phaseOffsetMs' ) }

    if( periodMs == null && requireCyclic ){ fail( 'Requires cyclic periodMs' ) }
}

export function forEachExt( ext: VisualStyleRecord[ 'ext' ], fn: ( id: number ) => void ): void
{
    if( typeof ext === 'number' ){ fn( ext ) }
    else if( isArr( ext ))
    {
        for( const b of ext ){ fn( b ) }
    }
}

export function cloneVisualStyleRecord( record: VisualStyleRecord ): VisualStyleRecord
{
    return isArr( record.ext ) ? { ...record, ext : [ ...record.ext ] } : { ...record };
}

export function forEachStyleProp( rec: VisualStyleRecord, fn: ( p: number, v: string ) => void ): void
{
    for( let p = 0; p < STYLE_PROP_KEYS.length; p++ )
    {
        const val = rec[ STYLE_PROP_KEYS[ p ]! ];

        if( val != null ){ fn( p, val ) }
    }
}

export function seedScrollBoxes( boxes: readonly VisualBox[], scrollAcc: Map<number, [ number, number ]> ): void
{
    for( const b of boxes )
    {
        if( b.scrollLeft != null || b.scrollTop != null )
        {
            scrollAcc.set( b.id, [ rnd( b.scrollLeft ?? 0 ), rnd( b.scrollTop ?? 0 ) ]);
        }
    }
}

export function stepScroll(
    acc: Map<number, [ number, number ]>,
    tid: number | undefined,
    x: number,
    y: number,
    decode: boolean
): [ number, number ]
{
    const key                      = tid ?? 0;
    const [ px, py ]               = acc.get( key ) ?? [ 0, 0 ];
    const next: [ number, number ] = decode ? [ px + x, py + y ] : [ rnd( x ), rnd( y ) ];
    acc.set( key, next );

    return decode ? next : [ next[ 0 ] - px, next[ 1 ] - py ];
}
