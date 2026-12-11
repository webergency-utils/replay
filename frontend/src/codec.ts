import { REPLAY_EVENT_TYPE, REPLAY_PROTOCOL_VERSION } from './constants';
import { measureUtf8Bytes } from './styles';
import type
{
    CompactBoxTuple,
    CompactEventTuple,
    CompactKeyframeTuple,
    CompactMoveTuple,
    CompactRootStyleTuple,
    CompactStatsTuple,
    CompactStyleTuple,
    DecodedReplayFrame,
    ReplayAnimationEvent,
    ReplayBinaryInput,
    ReplayDecodeContext,
    ReplayErrorSource,
    ReplayEvent,
    ReplayRecording,
    SessionDictionaryState,
    VisualBox,
    VisualStyleRecord
}
    from './types';

export const STYLE_PROP_KEYS = /* @__PURE__ */ (
    'bg bgImage border borderColor borderTop borderRight borderBottom borderLeft radius shadow outline color '
    + 'font fontSize fontWeight fontFamily lineHeight textAlign letterSpacing textDecoration textTransform '
    + 'padding opacity overflow zIndex display alignItems justifyContent gap objectFit whiteSpace transform cursor '
    + 'fontStyle textShadow textOverflow filter backdropFilter clipPath mixBlendMode backgroundSize backgroundPosition backgroundRepeat transformOrigin bgClip'
).split( ' ' ) as ReadonlyArray<Exclude<keyof VisualStyleRecord, 'ext'>>;

const BOX_BOOL_KEYS       = /* @__PURE__ */ 'interactive clip scrollable hidden disabled'.split( ' ' ) as ReadonlyArray<keyof VisualBox>;
const BOX_FLAG_INLINE     = 1 << 20;
const BOX_NUM_KEYS        = [ 'parentId', 'hoverStyleId', 'scrollLeft', 'scrollTop' ] as const;
export const BOX_STR_KEYS = [ 'placeholderLabel', 'text', 'value', 'placeholder', 'inputType', 'src', 'svg' ] as const;
const BOX_OPT_KEYS        = /* @__PURE__ */ [ ...BOX_NUM_KEYS, ...BOX_STR_KEYS ];
export const KF_STR_KEYS  = [ 'opacity', 'transform', 'bg', 'color', 'filter', 'shadow' ] as const;
export const KF_NUM_KEYS  = [ 'x', 'y', 'w', 'h' ] as const;
const MOVE_NUM_KEYS       = /* @__PURE__ */ [ ...KF_NUM_KEYS, 'order', BOX_NUM_KEYS[ 0 ] ];
const KF_KEYS             = /* @__PURE__ */ [ KF_STR_KEYS[ 0 ], KF_STR_KEYS[ 1 ], ...KF_NUM_KEYS, KF_STR_KEYS[ 2 ], KF_STR_KEYS[ 3 ], KF_STR_KEYS[ 4 ], KF_STR_KEYS[ 5 ] ];
// bit i of the keyframe presence mask: opacity, transform, x, y, w, h, bg, color, filter, shadow (string slots 0,1,6,7,8,9)
const KF_STR_MASK         = 0b1111000011;
const ERROR_SOURCES       = /* @__PURE__ */ (
    'onerror unhandledrejection console.error manual'
).split( ' ' ) as readonly ReplayErrorSource[];
const ERROR_OPT_KEYS      = /* @__PURE__ */ 'stack filename lineno colno'.split( ' ' );
const TARGET_SEL_KEYS     = [ 'targetId', 'selector' ] as const;
const OP_MIN_LEN     = [ 10, 5, 4, 4, 4, 4, 4, 4, 6, 6, 4 ] as const;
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
const [
    T_SNAP, T_PATCH, T_PTR, T_CLICK, T_SCROLL, T_RESIZE, T_INPUT, T_ERR, T_ANIM, T_FLAW, T_HOVER
] = OP_NAMES;
const STAT_KEYS           = /* @__PURE__ */ (
    'totalDomNodes capturedBoxes skippedNodes uniqueStyles eventCount errorCount estimatedBytes'
).split( ' ' ) as ReadonlyArray<keyof DecodedReplayFrame[ 'stats' ]>;

export const DEFAULT_MAX_DECOMPRESSED_BYTES = 32 * 1024 * 1024;

export type DecompressReplayFrameOptions
    =
        {
            maxDecompressedBytes? : number
        };

export const UTF8_ENCODER = /* @__PURE__ */ new TextEncoder();
const UTF8_DECODER        = /* @__PURE__ */ new TextDecoder();
const utf8                = measureUtf8Bytes;
const noop                = (): void => undefined;
const rnd                 = Math.round;
const isArr               = Array.isArray;
const isView              = ArrayBuffer.isView;
const { isFinite : isFin, isInteger : isInt } = Number;

type StringInterner = ( value: string ) => number;
type StringResolver = ( rawId: unknown ) => string;
type ByteTransform  = { readable : ReadableStream<Uint8Array>, writable : WritableStream<Uint8Array> };

function fail( msg: string ): never
{
    throw new Error( msg );
}

function failDict( detail: string ): never
{
    fail( `Missing ${detail} in ReplayDecodeContext dictionary` );
}

function failTrunc( kind = 'event' ): never
{
    fail( `Truncated ${kind} tuple` );
}

function objTag( v: unknown ): string
{
    return Object.prototype.toString.call( v );
}

function isUint8( v: unknown ): v is Uint8Array
{
    return v instanceof Uint8Array || ( isView( v ) && objTag( v ) === '[object Uint8Array]' );
}

function isArrBuf( v: unknown ): v is ArrayBuffer
{
    return v instanceof ArrayBuffer || objTag( v ) === '[object ArrayBuffer]';
}

function isPlainObj( v: unknown ): v is Record<string, unknown>
{
    return typeof v === 'object' && v !== null && !isArr( v );
}

function toUint8View( v: ArrayBufferView | ArrayBuffer ): Uint8Array
{
    return isView( v ) ? new Uint8Array( v.buffer, v.byteOffset, v.byteLength ) : new Uint8Array( v );
}

function asNum( v: unknown ): number
{
    return typeof v === 'number' && isFin( v ) ? v : fail( 'Expected finite number' );
}

function asInt( v: unknown, nonNeg = false ): number
{
    const n = asNum( v );

    return !isInt( n ) || ( nonNeg && n < 0 ) ? fail( 'Expected int' ) : n;
}

function asRangeInt( v: unknown, maxVal: number, label: string ): number
{
    const n = asInt( v );

    return n < 0 || n > maxVal ? fail( `Invalid ${label}: ${n}` ) : n;
}

function asArr( v: unknown ): unknown[]
{
    return isArr( v ) ? v : fail( 'Malformed' );
}

function asTuple( v: unknown, minLen: number, kind?: string ): unknown[]
{
    return isArr( v ) && v.length >= minLen ? v : failTrunc( kind );
}

function slotAt( t: readonly unknown[], idx: number, kind?: string ): unknown
{
    return idx < t.length ? t[ idx ] : failTrunc( kind );
}

function asNumArr( v: unknown ): number[]
{
    return asArr( v ).map( asNum );
}

function encTri( v: boolean | undefined ): number
{
    return v == null ? 0 : ( v ? 2 : 1 );
}

function setTri( dst: Record<string, unknown>, key: string, bits: number ): void
{
    const c = asRangeInt( bits & 3, 2, 'tri-state' );

    if( c > 0 ){ dst[ key ] = c === 2 }
}

function packMask(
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

function unpackMask(
    dst: Record<string, unknown>,
    keys: readonly string[],
    t: readonly unknown[],
    startIdx: number,
    mask: number,
    bitOffset = 0,
    strMask = 0,
    resolveStr?: StringResolver,
    kind?: string
): number
{
    let c = startIdx;

    for( let i = 0; i < keys.length; i++ )
    {
        if( mask & ( 1 << ( bitOffset + i )))
        {
            const rawVal      = slotAt( t, c++, kind );
            dst[ keys[ i ]! ] = ( strMask & ( 1 << i )) && resolveStr ? resolveStr( rawVal ) : asNum( rawVal );
        }
    }

    return c;
}

function getAnimFlags( ev: ReplayAnimationEvent ): number
{
    return ( ev.truncated ? 1 : 0 )
        | ( ev.periodMs != null ? 2 : 0 )
        | ( ev.alternate ? 4 : 0 )
        | ( ev.phaseOffsetMs != null && ev.phaseOffsetMs > 0 ? 8 : 0 );
}

function checkAnimTiming(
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

function packStyleExt( ext: VisualStyleRecord[ 'ext' ]): number | number[]
{
    if( ext == null ){ return 0 }

    if( isArr( ext )){ return ext.length > 0 ? [ ...ext ] : 0 }

    return ext;
}

function forEachStyleProp( rec: VisualStyleRecord, fn: ( p: number, v: string ) => void ): void
{
    for( let p = 0; p < STYLE_PROP_KEYS.length; p++ )
    {
        const val = rec[ STYLE_PROP_KEYS[ p ]! ];

        if( val != null ){ fn( p, val ) }
    }
}

function sanitizeJsonValue( value: unknown ): unknown
{
    if( isArr( value )){ return value.map( sanitizeJsonValue ) }

    if( isPlainObj( value ))
    {
        const clean: Record<string, unknown> = {};

        for( const [ k, v ] of Object.entries( value ))
        {
            if( k !== '__proto__' && k !== 'constructor' && k !== 'prototype' ){ clean[ k ] = sanitizeJsonValue( v ) }
        }

        return clean;
    }

    return value;
}

function unpackStyleProps(
    t: readonly unknown[],
    start: number,
    resolveStr: StringResolver,
    dst: VisualStyleRecord
): void
{
    if(( t.length - start ) % 2 !== 0 ){ failTrunc( 'style' ) }

    for( let i = start; i < t.length; i += 2 )
    {
        dst[ STYLE_PROP_KEYS[ asRangeInt( t[ i ], STYLE_PROP_KEYS.length - 1, 'property' ) ]! ] = resolveStr( t[ i + 1 ]);
    }
}

export function expandTransitiveStyleIds(
    styles: Record<number, VisualStyleRecord>,
    seedIds: Iterable<number>
): Set<number>
{
    const expanded = new Set<number>();
    const queue: number[] = [];
    const enqueue = ( id: number ): void =>
    {
        if( id > 0 && !expanded.has( id ) && styles[ id ] != null )
        {
            expanded.add( id );
            queue.push( id );
        }
    };

    for( const id of seedIds ){ enqueue( id ) }

    while( queue.length > 0 )
    {
        forEachExt( styles[ queue.pop()! ]?.ext, enqueue );
    }

    return expanded;
}

function makeDictState( s?: SessionDictionaryState ): SessionDictionaryState
{
    return {
        stringToId          : new Map( s?.stringToId ),
        nextStringId        : s?.nextStringId ?? 0,
        emittedStyleIds     : new Set( s?.emittedStyleIds ),
        emittedRootStyleKey : s?.emittedRootStyleKey ?? null
    };
}

export function createSessionDictionaryState(): SessionDictionaryState
{
    return makeDictState();
}

export function cloneSessionDictionaryState( state: SessionDictionaryState ): SessionDictionaryState
{
    return makeDictState( state );
}

export function commitSessionDictionaryState(
    target: SessionDictionaryState,
    source: SessionDictionaryState,
    excludedStyleIds?: ReadonlySet<number>
): void
{
    const { stringToId, emittedStyleIds } = target;

    if( target !== source )
    {
        stringToId.clear();
        source.stringToId.forEach(( v, k ) => stringToId.set( k, v ));
        target.nextStringId = source.nextStringId;
        emittedStyleIds.clear();
        source.emittedStyleIds.forEach(( id ) => emittedStyleIds.add( id ));
        target.emittedRootStyleKey = source.emittedRootStyleKey;
    }

    excludedStyleIds?.forEach(( id ) => emittedStyleIds.delete( id ));
}

function encodeBox( box: VisualBox, intern: StringInterner ): CompactBoxTuple
{
    let flags = ( encTri( box.fixed ) << 5 ) | ( encTri( box.checked ) << 7 );

    for( let i = 0; i < 5; i++ )
    {
        if( box[ BOX_BOOL_KEYS[ i ]! ]){ flags |= 1 << i }
    }

    if( box.inline ){ flags |= BOX_FLAG_INLINE }

    const tail: unknown[] = [];
    flags |= packMask( box as unknown as Record<string, unknown>, BOX_OPT_KEYS, tail, 9, 0x7f0, intern );

    return [ box.id, intern( box.tag ), box.x, box.y, box.w, box.h, box.styleId, box.order, flags, ...tail ];
}

function decodeBox( raw: unknown, resolveStr: StringResolver ): VisualBox
{
    const t = asTuple( raw, 9, 'box' );
    const [ id, tagId, x, y, w, h, styleId, order, rawFlags ] = t;
    const flags = asInt( rawFlags, true );
    const box: VisualBox =
    {
        id      : asNum( id ),
        tag     : resolveStr( tagId ),
        x       : asNum( x ),
        y       : asNum( y ),
        w       : asNum( w ),
        h       : asNum( h ),
        styleId : asInt( styleId, true ),
        order   : asNum( order )
    };
    const boxRec = box as unknown as Record<string, unknown>;

    for( let i = 0; i < 5; i++ )
    {
        if( flags & ( 1 << i )){ boxRec[ BOX_BOOL_KEYS[ i ]! ] = true }
    }

    if( flags & BOX_FLAG_INLINE ){ box.inline = true }

    setTri( boxRec, 'fixed', flags >> 5 );
    setTri( boxRec, 'checked', flags >> 7 );
    unpackMask( boxRec, BOX_OPT_KEYS, t, 9, flags, 9, 0x7f0, resolveStr, 'box' );

    return box;
}

function pushTargetSelTail(
    tuple: unknown[],
    ev: { targetId? : number, selector? : string },
    intern: StringInterner
): void
{
    const tail: unknown[] = [];
    const fl = packMask( ev as unknown as Record<string, unknown>, TARGET_SEL_KEYS, tail, 0, 2, intern );

    if( fl > 0 ){ tuple.push( fl, ...tail ) }
}

function readTargetSelTail(
    t: readonly unknown[],
    start: number,
    resolveStr: StringResolver,
    dst: { targetId? : number, selector? : string }
): void
{
    if( t.length > start )
    {
        unpackMask( dst as unknown as Record<string, unknown>, TARGET_SEL_KEYS, t, start + 1, asInt( t[ start ], true ), 0, 2, resolveStr );
    }
}

function seedScrollBoxes( boxes: readonly VisualBox[], scrollAcc: Map<number, [ number, number ]> ): void
{
    for( const b of boxes )
    {
        if( b.scrollLeft != null || b.scrollTop != null )
        {
            scrollAcc.set( b.id, [ rnd( b.scrollLeft ?? 0 ), rnd( b.scrollTop ?? 0 ) ]);
        }
    }
}

function stepScroll(
    acc: Map<number, [ number, number ]>,
    tid: number | undefined,
    x: number,
    y: number,
    decode: boolean
): [ number, number ]
{
    const key                  = tid ?? 0;
    const [ px, py ]           = acc.get( key ) ?? [ 0, 0 ];
    const next: [ number, number ] = decode ? [ px + x, py + y ] : [ rnd( x ), rnd( y ) ];
    acc.set( key, next );

    return decode ? next : [ next[ 0 ] - px, next[ 1 ] - py ];
}

export function collectEventStyleRefs( events: readonly ReplayEvent[]): Set<number>
{
    const refs = new Set<number>();

    for( const ev of events )
    {
        if( ev.type === T_SNAP || ev.type === T_PATCH )
        {
            for( const b of ( ev.type === T_SNAP ? ev.boxes : ev.upserts ))
            {
                if( b.styleId > 0 ){ refs.add( b.styleId ) }

                if( b.hoverStyleId != null && b.hoverStyleId > 0 ){ refs.add( b.hoverStyleId ) }
            }
        }
    }

    return refs;
}

function safeStringifyMeta( meta: Record<string, unknown> ): string
{
    try
    {
        const json = JSON.stringify( meta );

        return typeof json === 'string' ? json : '{}';
    }
    catch
    {
        return '{}';
    }
}

export function encodeReplayFrame(
    decoded: DecodedReplayFrame,
    sessionDict?: SessionDictionaryState
): ReplayRecording
{
    const dict                           = sessionDict ?? createSessionDictionaryState();
    const { stringToId, emittedStyleIds } = dict;
    const stringBase                     = dict.nextStringId;
    const addedStrings: string[]         = [];

    const intern: StringInterner = ( value: string ): number =>
    {
        const existing = stringToId.get( value );

        if( existing != null ){ return existing }

        const id = dict.nextStringId++;
        stringToId.set( value, id );
        addedStrings.push( value );

        return id;
    };

    const packStyle = ( rec: VisualStyleRecord ): number[] =>
    {
        const out: number[] = [];
        forEachStyleProp( rec, ( p, val ) => out.push( p, intern( val )));

        return out;
    };

    const styleIds = sessionDict
        ? expandTransitiveStyleIds( decoded.styles, collectEventStyleRefs( decoded.events ))
        : Object.keys( decoded.styles ).map( Number );

    const sy: CompactStyleTuple[] = [];

    for( const id of styleIds )
    {
        const rec = id <= 0 || emittedStyleIds.has( id ) ? undefined : decoded.styles[ id ];

        if( !rec ){ continue }

        sy.push([ id, packStyleExt( rec.ext ), ...packStyle( rec ) ]);
        emittedStyleIds.add( id );
    }

    let rs: CompactRootStyleTuple | undefined;
    const keyParts: string[] = [];

    if( decoded.rootStyle )
    {
        forEachStyleProp( decoded.rootStyle, ( p, v ) =>
        {
            keyParts.push( `${p}:${v}` );
        });
    }

    if( keyParts.length > 0 )
    {
        const rKey = keyParts.join( '\u0000' );

        if( !sessionDict || dict.emittedRootStyleKey !== rKey )
        {
            rs = packStyle( decoded.rootStyle! );
            dict.emittedRootStyleKey = rKey;
        }
    }
    else if( sessionDict && dict.emittedRootStyleKey !== null && dict.emittedRootStyleKey !== '' )
    {
        rs = [];
        dict.emittedRootStyleKey = '';
    }

    const e: CompactEventTuple[] = [];
    const scrollAcc = new Map<number, [ number, number ]>();
    let prevQTs  = 0;
    let prevPtrX = 0;
    let prevPtrY = 0;

    for( const ev of decoded.events )
    {
        const qTs = Math.max( prevQTs, rnd( ev.timestamp ));
        const t: unknown[] = [ OP_NAMES.indexOf( ev.type ), qTs - prevQTs ];
        prevQTs = qTs;

        switch ( ev.type )
        {
            case T_SNAP:
            {
                scrollAcc.set( 0, [ rnd( ev.scrollX ), rnd( ev.scrollY ) ]);
                seedScrollBoxes( ev.boxes, scrollAcc );
                const flags = ( ev.preserveDormant ? 1 : 0 ) | ( ev.removals ? 2 : 0 ) | ( ev.fonts ? 4 : 0 );
                t.push(
                    ev.viewportW, ev.viewportH, ev.scrollX, ev.scrollY,
                    intern( ev.background ), ev.boxes.map(( b ) => encodeBox( b, intern )),
                    ev.totalDomNodes, ev.skippedNodes
                );

                if( flags ){ t.push( flags, ...( ev.removals ? [[ ...ev.removals ]] : []), ...( ev.fonts ? [ intern( ev.fonts ) ] : [])) }

                break;
            }
            case T_PATCH:
            {
                seedScrollBoxes( ev.upserts, scrollAcc );
                const flags = ( ev.hiddenIds ? 1 : 0 ) | ( ev.shownIds ? 2 : 0 );
                t.push(
                    ev.upserts.map(( b ) => encodeBox( b, intern )),
                    ev.moves.map(( mv ): CompactMoveTuple =>
                    {
                        const tail: number[] = [];

                        return [ mv.id, ( encTri( mv.fixed ) << 6 ) | packMask( mv as unknown as Record<string, unknown>, MOVE_NUM_KEYS, tail ), ...tail ];
                    }),
                    [ ...ev.removals ]
                );

                if( flags )
                {
                    t.push( flags, ...( ev.hiddenIds ? [[ ...ev.hiddenIds ]] : []), ...( ev.shownIds ? [[ ...ev.shownIds ]] : []));
                }

                break;
            }
            case T_PTR:
            {
                const qx = rnd( ev.x );
                const qy = rnd( ev.y );
                t.push( qx - prevPtrX, qy - prevPtrY );
                prevPtrX = qx;
                prevPtrY = qy;
                break;
            }
            case T_CLICK:
            {
                t.push( ev.x, ev.y );
                pushTargetSelTail( t, ev, intern );
                break;
            }
            case T_SCROLL:
            {
                t.push( ...stepScroll( scrollAcc, ev.targetId, ev.scrollX, ev.scrollY, false ));

                if( ev.targetId != null ){ t.push( ev.targetId ) }

                break;
            }
            case T_RESIZE:
            {
                t.push( ev.viewportW, ev.viewportH );

                if( ev.rootStyle ){ t.push( packStyle( ev.rootStyle )) }

                break;
            }
            case T_INPUT:
            {
                const inputFlags = encTri( ev.checked ) | ( ev.selector != null ? 4 : 0 );
                t.push( ev.targetId, intern( ev.value ));

                if( inputFlags ){ t.push( inputFlags, ...( ev.selector != null ? [ intern( ev.selector ) ] : [])) }

                break;
            }
            case T_ERR:
            {
                const srcCode = ERROR_SOURCES.indexOf( ev.source );

                if( srcCode < 0 ){ fail( 'Invalid source' ) }

                const tail: unknown[] = [];
                let mask = packMask( ev as unknown as Record<string, unknown>, ERROR_OPT_KEYS, tail, 0, 3, intern );

                if( ev.meta !== undefined )
                {
                    mask |= 16;
                    tail.push( intern( safeStringifyMeta( ev.meta )));
                }

                t.push( srcCode, intern( ev.message ));

                if( mask > 0 ){ t.push( mask, ...tail ) }

                break;
            }
            case T_ANIM:
            {
                const animFlags = getAnimFlags( ev );
                checkAnimTiming( ev.periodMs, ev.phaseOffsetMs, Boolean( animFlags & 12 ));
                t.push(
                    ev.targetId,
                    ev.duration,
                    intern( ev.easing ),
                    ev.keyframes.map(( k ): CompactKeyframeTuple =>
                    {
                        const tail: number[] = [];

                        return [ k.offset, packMask( k as unknown as Record<string, unknown>, KF_KEYS, tail, 0, KF_STR_MASK, intern ), ...tail ];
                    })
                );

                if( animFlags )
                {
                    t.push( animFlags, ...(( animFlags & 2 ) ? [ ev.periodMs! ] : []), ...(( animFlags & 8 ) ? [ ev.phaseOffsetMs! ] : []));
                }

                break;
            }
            case T_FLAW:
            {
                t.push(( ev.priority === 'low' ? 1 : 0 ) | ( ev.kind === 'dead-control' ? 2 : 0 ), ev.x, ev.y, ev.clickCount );
                pushTargetSelTail( t, ev, intern );
                break;
            }
            case T_HOVER:
            {
                t.push( ev.targetId ?? 0, [ ...ev.hoveredIds ]);
                break;
            }
        }

        e.push( t as CompactEventTuple );
    }

    const { sessionId : sid, frameNumber : fn, mode, sessionOffsetMs, truncatedUnload } = decoded;
    const frame: ReplayRecording = {
        v  : REPLAY_PROTOCOL_VERSION,
        ts : rnd( decoded.createdAt ),
        d  : rnd( decoded.duration ),
        st : STAT_KEYS.map(( k, i ) => i < 6 ? decoded.stats[ k ] : 0 ) as unknown as CompactStatsTuple,
        e  : e
    };
    const so = sessionOffsetMs != null ? rnd( sessionOffsetMs ) : 0;

    if( sid != null ){ frame.sid = sid }

    if( fn != null ){ frame.fn = fn }

    if( mode != null ){ frame.m = mode === 'ring-buffer' ? 1 : 0 }

    if( so !== 0 ){ frame.so = so }

    if( truncatedUnload ){ frame.tu = 1 }

    if( addedStrings.length > 0 )
    {
        if( sessionDict && stringBase > 0 ){ frame.sb = stringBase }

        frame.s = addedStrings;
    }

    if( sy.length > 0 ){ frame.sy = sy }

    if( rs != null ){ frame.rs = rs }

    const baseLen = utf8( JSON.stringify( frame )) - 1;
    frame.st[ 6 ] = baseLen + String( baseLen + String( baseLen + 1 ).length ).length;

    return frame;
}

const retiredSessionsByCtx = /* @__PURE__ */ new WeakMap<ReplayDecodeContext, Set<string>>();
const stagedSessionsByCtx  = /* @__PURE__ */ new WeakMap<ReplayDecodeContext, Map<string, Map<number, ReplayRecording>>>();

function clearContextData( context: ReplayDecodeContext ): void
{
    context.sessionId               = undefined;
    context.strings.length          = 0;
    context.styles                  = {};
    context.rootStyle               = undefined;
    context.ingestedFrameNumbers.clear();
    context.nextExpectedFrameNumber = 1;
    context.pendingFrames.clear();
}

export function resetReplayDecodeContext( context: ReplayDecodeContext ): void
{
    clearContextData( context );
    retiredSessionsByCtx.delete( context );
    stagedSessionsByCtx.delete( context );
}

export function createReplayDecodeContext(): ReplayDecodeContext
{
    return {
        sessionId               : undefined,
        strings                 : [],
        styles                  : {},
        rootStyle               : undefined,
        ingestedFrameNumbers    : new Set<number>(),
        nextExpectedFrameNumber : 1,
        pendingFrames           : new Map<number, ReplayRecording>()
    };
}

export function parseReplayRecordingInput(
    input: ReplayRecording | string | Uint8Array
): ReplayRecording
{
    let parsed: unknown = input;

    if( isUint8( input ))
    {
        if( isGzipBytes( input )){ fail( 'Use decompressReplayFrame()' ) }

        parsed = JSON.parse( UTF8_DECODER.decode( input ));
    }
    else if( typeof input === 'string' )
    {
        parsed = JSON.parse( input );
    }

    if( !isPlainObj( parsed )){ fail( 'Invalid payload (expected object with v: 3)' ) }

    if( parsed.v !== REPLAY_PROTOCOL_VERSION ){ fail( 'Invalid version (expected v: 3)' ) }

    return parsed as unknown as ReplayRecording;
}

function validateFrameEnvelope( frame: ReplayRecording ): number | undefined
{
    if( !isArr( frame.st ) || frame.st.length !== 7 ){ fail( 'Invalid st' ) }

    asArr( frame.e );
    asNum( frame.ts );
    asNum( frame.d );
    frame.st.forEach(( v ) => asInt( v, true ));

    if( frame.m !== undefined ){ asRangeInt( frame.m, 1, 'm' ) }

    if( frame.sid !== undefined && typeof frame.sid !== 'string' ){ fail( 'Malformed' ) }

    const fn = frame.fn !== undefined ? ( asInt( frame.fn ) >= 1 ? frame.fn : fail( 'Invalid frameNumber' )) : undefined;

    if( frame.so !== undefined ){ asNum( frame.so ) }

    if( frame.tu !== undefined && frame.tu !== 1 ){ fail( 'Malformed' ) }

    return fn;
}

export function decodeReplayFrame(
    input: ReplayRecording | string | Uint8Array,
    decodeContext?: ReplayDecodeContext
): DecodedReplayFrame
{
    const frame           = parseReplayRecordingInput( input );
    const validatedFn     = validateFrameEnvelope( frame );
    const existingStrings = decodeContext ? decodeContext.strings : [];
    const isMidSessionDictReset = (
        Boolean( decodeContext )
        && existingStrings.length > 0
        && validatedFn != null
        && validatedFn > 1
        && frame.sb === undefined
        && frame.s !== undefined
        && frame.e.length > 0
        && isArr( frame.e[ 0 ])
        && frame.e[ 0 ][ 0 ] === 0
    );
    const baseStrings = isMidSessionDictReset ? [] : existingStrings;
    const baseStyles  = isMidSessionDictReset ? {} : ( decodeContext ? decodeContext.styles : {});
    const stringBase  = frame.sb !== undefined ? asInt( frame.sb, true ) : 0;

    if( stringBase > baseStrings.length ){ failDict( 'stringBase' ) }

    if( decodeContext && frame.s !== undefined && stringBase !== baseStrings.length ){ failDict( 'stringBase' ) }

    const stagedStrings = frame.s !== undefined
        ? asArr( frame.s ).map(( item ) => typeof item === 'string' ? item : fail( 'Malformed string' ))
        : undefined;

    const stagedEnd  = stagedStrings ? stringBase + stagedStrings.length : 0;
    const resolveStr = ( rawId: unknown ): string =>
    {
        const id  = asInt( rawId );
        const val = stagedStrings && id >= stringBase && id < stagedEnd
            ? stagedStrings[ id - stringBase ]
            : ( id >= 0 ? baseStrings[ id ] : undefined );

        return typeof val === 'string' ? val : fail( 'Out-of-bounds string ID' );
    };

    const isContDelta = frame.m !== 1 && validatedFn != null && validatedFn > 1;

    if(
        isContDelta
        && frame.m === 0
        && Math.max( baseStrings.length, stagedEnd ) === 0
        && Object.keys( baseStyles ).length === 0
        && frame.sy === undefined
    )
    {
        failDict( 'session' );
    }

    const stagedStyles  = new Map<number, VisualStyleRecord>();
    const addedStyleIds : number[] = [];
    const getStyle      = ( id: number ): VisualStyleRecord | undefined => stagedStyles.get( id ) ?? baseStyles[ id ];

    if( frame.sy !== undefined )
    {
        for( const rawStyle of asArr( frame.sy ))
        {
            const t       = asTuple( rawStyle, 2, 'style' );
            const styleId = asInt( t[ 0 ], true );

            if( styleId === 0 ){ fail( 'Invalid styleId' ) }

            const extRaw  = t[ 1 ];
            const rec: VisualStyleRecord = {};

            if( typeof extRaw === 'number' )
            {
                if( asInt( extRaw, true ) > 0 ){ rec.ext = extRaw }
            }
            else
            {
                const extArr = asArr( extRaw ).map(( v ) => asInt( v, true ) || fail( 'Malformed' ));

                if( extArr.length > 0 ){ rec.ext = extArr }
            }

            unpackStyleProps( t, 2, resolveStr, rec );
            stagedStyles.set( styleId, rec );
            addedStyleIds.push( styleId );
        }
    }

    if( addedStyleIds.length > 0 )
    {
        const state = new Map<number, 1 | 2>();
        const visit = ( id: number ): void =>
        {
            const st = state.get( id );

            if( st === 2 ){ return }

            if( st === 1 ){ fail( 'Cyclic ext' ) }

            state.set( id, 1 );
            forEachExt( getStyle( id )?.ext, ( b ) =>
            {
                if( b !== 0 ){ visit( b ) }
            });
            state.set( id, 2 );
        };

        for( const id of addedStyleIds ){ visit( id ) }

        if( isContDelta )
        {
            for( const id of addedStyleIds )
            {
                forEachExt( getStyle( id )?.ext, ( b ) =>
                {
                    if( b > 0 && !getStyle( b )){ failDict( 'style' ) }
                });
            }
        }
    }

    const unpackRootStyle = ( raw: unknown ): VisualStyleRecord =>
    {
        const rec: VisualStyleRecord = {};
        unpackStyleProps( asArr( raw ), 0, resolveStr, rec );

        return rec;
    };
    const stagedRootStyle = frame.rs !== undefined ? unpackRootStyle( frame.rs ) : undefined;

    const reqBoxStyles = isContDelta && ( frame.m === 0 || frame.sb !== undefined || frame.sy === undefined );
    const events: ReplayEvent[] = [];
    const scrollAcc = new Map<number, [ number, number ]>();
    const decodeBoxList = ( raw: unknown ): VisualBox[] =>
    {
        const boxes = asArr( raw ).map(( b ) => decodeBox( b, resolveStr ));

        if( reqBoxStyles )
        {
            for( const b of boxes )
            {
                if(
                    ( b.styleId > 0 && !getStyle( b.styleId ))
                    || ( b.hoverStyleId != null && b.hoverStyleId > 0 && !getStyle( b.hoverStyleId ))
                )
                {
                    failDict( 'style' );
                }
            }
        }

        seedScrollBoxes( boxes, scrollAcc );

        return boxes;
    };

    let ts   = 0;
    let ptrX = 0;
    let ptrY = 0;

    for( const rawEv of frame.e )
    {
        const t = asTuple( rawEv, 2 );
        const [ rawOp, rawDt, a2, a3, a4, a5, a6, a7, a8, a9, a10 ] = t;
        const op     = asInt( rawOp );
        const minLen = OP_MIN_LEN[ op ];
        ts          += asInt( rawDt, true );

        if( minLen == null ){ fail( 'Invalid opcode' ) }

        const kind = OP_NAMES[ op ]!;
        asTuple( t, minLen, kind );
        const ev: Record<string, unknown> = { type : kind, timestamp : ts };

        switch ( op )
        {
            case 0:
            {
                const sx = asNum( a4 );
                const sy = asNum( a5 );
                scrollAcc.set( 0, [ rnd( sx ), rnd( sy ) ]);
                Object.assign( ev, {
                    viewportW     : asNum( a2 ),
                    viewportH     : asNum( a3 ),
                    scrollX       : sx,
                    scrollY       : sy,
                    background    : resolveStr( a6 ),
                    boxes         : decodeBoxList( a7 ),
                    totalDomNodes : asInt( a8, true ),
                    skippedNodes  : asInt( a9, true )
                });

                if( t.length > 10 )
                {
                    const fl = asInt( a10, true );

                    if( fl & 1 ){ ev.preserveDormant = true }

                    if( fl & 2 ){ ev.removals = asNumArr( slotAt( t, 11, kind )) }

                    if( fl & 4 )
                    {
                        const fonts = slotAt( t, ( fl & 2 ) ? 12 : 11, kind );

                        ev.fonts = typeof fonts === 'string' ? fonts : resolveStr( fonts );
                    }
                }

                break;
            }
            case 1:
            {
                Object.assign( ev, {
                    upserts : decodeBoxList( a2 ),
                    moves   : asArr( a3 ).map(( raw ) =>
                    {
                        const mt                    = asTuple( raw, 2, 'move' );
                        const out: Record<string, unknown> = { id : asNum( mt[ 0 ]) };
                        const mask                  = asInt( mt[ 1 ], true );
                        unpackMask( out, MOVE_NUM_KEYS, mt, 2, mask, 0, 0, undefined, 'move' );
                        setTri( out, 'fixed', mask >> 6 );

                        return out;
                    }),
                    removals : asNumArr( a4 )
                });

                if( t.length > 5 )
                {
                    let c    = 5;
                    const fl = asInt( t[ c++ ], true );

                    if( fl & 1 ){ ev.hiddenIds = asNumArr( slotAt( t, c++, kind )) }

                    if( fl & 2 ){ ev.shownIds = asNumArr( slotAt( t, c, kind )) }
                }

                break;
            }
            case 2:
            {
                ev.x = ptrX += asNum( a2 );
                ev.y = ptrY += asNum( a3 );
                break;
            }
            case 3:
            {
                ev.x = asNum( a2 );
                ev.y = asNum( a3 );
                readTargetSelTail( t, 4, resolveStr, ev );
                break;
            }
            case 4:
            {
                const tid = t.length > 4 ? asNum( a4 ) : undefined;
                [ ev.scrollX, ev.scrollY ] = stepScroll( scrollAcc, tid, asNum( a2 ), asNum( a3 ), true );

                if( tid != null ){ ev.targetId = tid }

                break;
            }
            case 5:
            {
                ev.viewportW = asNum( a2 );
                ev.viewportH = asNum( a3 );

                if( t.length > 4 ){ ev.rootStyle = unpackRootStyle( a4 ) }

                break;
            }
            case 6:
            {
                ev.targetId = asNum( a2 );
                ev.value    = resolveStr( a3 );

                if( t.length > 4 )
                {
                    const inputFlags = asRangeInt( a4, 7, 'input flags' );
                    setTri( ev, 'checked', inputFlags );

                    if( inputFlags & 4 ){ ev.selector = resolveStr( slotAt( t, 5, kind )) }
                }

                break;
            }
            case 7:
            {
                ev.source  = ERROR_SOURCES[ asRangeInt( a2, 3, 'source' ) ]!;
                ev.message = resolveStr( a3 );

                if( t.length > 4 )
                {
                    const mask = asInt( a4, true );
                    const c    = unpackMask( ev, ERROR_OPT_KEYS, t, 5, mask, 0, 3, resolveStr );

                    if( mask & 16 )
                    {
                        const rawMeta: unknown = JSON.parse( resolveStr( slotAt( t, c )));

                        if( !isPlainObj( rawMeta )){ fail( 'Malformed' ) }

                        ev.meta = sanitizeJsonValue( rawMeta );
                    }
                }

                break;
            }
            case 8:
            {
                Object.assign( ev, {
                    targetId  : asNum( a2 ),
                    duration  : asNum( a3 ),
                    easing    : resolveStr( a4 ),
                    keyframes : asArr( a5 ).map(( raw ) =>
                    {
                        const kt                    = asTuple( raw, 2, 'keyframe' );
                        const out: Record<string, unknown> = { offset : asNum( kt[ 0 ]) };
                        unpackMask( out, KF_KEYS, kt, 2, asInt( kt[ 1 ], true ), 0, KF_STR_MASK, resolveStr, 'keyframe' );

                        return out;
                    })
                });

                if( t.length > 6 )
                {
                    let c          = 6;
                    const fl       = asRangeInt( t[ c++ ], 15, 'animation flags' );
                    const cyc      = Boolean( fl & 2 );
                    const periodMs = cyc ? asNum( slotAt( t, c++, kind )) : undefined;
                    const phaseMs  = cyc && ( fl & 8 ) ? asNum( slotAt( t, c, kind )) : undefined;
                    checkAnimTiming( periodMs, phaseMs, Boolean( fl & 12 ));

                    if( fl & 1 ){ ev.truncated = true }

                    if( periodMs != null ){ ev.periodMs = periodMs }

                    if( fl & 4 ){ ev.alternate = true }

                    if( phaseMs != null && phaseMs > 0 ){ ev.phaseOffsetMs = phaseMs }
                }

                break;
            }
            case 9:
            {
                const pk = asRangeInt( a2, 3, 'flaw' );
                Object.assign( ev, {
                    priority   : ( pk & 1 ) ? 'low' : 'high',
                    kind       : ( pk & 2 ) ? 'dead-control' : 'repeated-non-clickable',
                    x          : asNum( a3 ),
                    y          : asNum( a4 ),
                    clickCount : asInt( a5, true )
                });
                readTargetSelTail( t, 6, resolveStr, ev );
                break;
            }
            case 10:
            {
                ev.targetId   = asInt( a2, true ) || null;
                ev.hoveredIds = asNumArr( a3 );
                break;
            }
        }

        events.push( ev as unknown as ReplayEvent );
    }

    const deltaStyles = Object.fromEntries( stagedStyles ) as Record<number, VisualStyleRecord>;

    if( decodeContext )
    {
        if( isMidSessionDictReset )
        {
            decodeContext.strings.length = 0;
            decodeContext.styles         = {};
            decodeContext.rootStyle      = undefined;
        }

        stagedStrings?.forEach(( s, i ) =>
        {
            decodeContext.strings[ stringBase + i ] = s;
        });
        Object.assign( decodeContext.styles, deltaStyles );

        if( stagedRootStyle !== undefined )
        {
            decodeContext.rootStyle = Object.keys( stagedRootStyle ).length > 0 ? stagedRootStyle : undefined;
        }
    }

    const effectiveRootStyle          = decodeContext ? decodeContext.rootStyle : stagedRootStyle;
    const decoded: DecodedReplayFrame = {
        version   : REPLAY_PROTOCOL_VERSION,
        createdAt : frame.ts,
        duration  : frame.d,
        styles    : decodeContext ? { ...decodeContext.styles } : deltaStyles,
        events    : events,
        stats     : Object.fromEntries(
            STAT_KEYS.map(( k, i ) => [ k, frame.st[ i ] ])
        ) as DecodedReplayFrame[ 'stats' ]
    };

    if( effectiveRootStyle != null && Object.keys( effectiveRootStyle ).length > 0 )
    {
        decoded.rootStyle = decodeContext ? { ...effectiveRootStyle } : effectiveRootStyle;
    }

    if( frame.m !== undefined ){ decoded.mode = frame.m === 1 ? 'ring-buffer' : 'continuous' }

    if( frame.sid !== undefined ){ decoded.sessionId = frame.sid }

    if( validatedFn != null ){ decoded.frameNumber = validatedFn }

    if( frame.so !== undefined ){ decoded.sessionOffsetMs = frame.so }
    else if( frame.m !== undefined ){ decoded.sessionOffsetMs = 0 }

    if( frame.tu === 1 ){ decoded.truncatedUnload = true }

    if( isMidSessionDictReset ){ decoded.dictReset = true }

    return decoded;
}

export function ingestContiguousReplayFrame(
    frame: ReplayRecording | string | Uint8Array,
    decodeContext: ReplayDecodeContext,
    maxReorderFrames = 64
): DecodedReplayFrame[]
{
    const validated       = parseReplayRecordingInput( frame );
    const fn              = validateFrameEnvelope( validated );
    const retiredSessions = retiredSessionsByCtx.get( decodeContext );

    if( validated.sid !== undefined && retiredSessions?.has( validated.sid )){ return [] }

    const { ingestedFrameNumbers : ingested, pendingFrames : pending } = decodeContext;
    const isSessionChange = (
        validated.sid !== undefined
        && decodeContext.sessionId != null
        && validated.sid !== decodeContext.sessionId
    );

    if( fn == null || validated.m === 1 )
    {
        if( fn != null && !isSessionChange && ingested.has( fn )){ return [] }

        const decoded = decodeReplayFrame( validated );

        if( isSessionChange )
        {
            ingested.clear();
            decodeContext.sessionId = validated.sid;
        }
        else if( decodeContext.sessionId == null && validated.sid !== undefined )
        {
            decodeContext.sessionId = validated.sid;
        }

        if( fn != null )
        {
            ingested.add( fn );
            const maxEntries = Math.max( 1, maxReorderFrames * 2 );

            while( ingested.size > maxEntries )
            {
                const oldest = ingested.values().next().value;

                if( oldest == null ){ break }

                ingested.delete( oldest );
            }
        }

        return [ decoded ];
    }

    if( isSessionChange && fn > 1 )
    {
        const sid = validated.sid!;
        let map   = stagedSessionsByCtx.get( decodeContext );

        if( !map )
        {
            map = new Map();
            stagedSessionsByCtx.set( decodeContext, map );
        }

        let staged = map.get( sid );

        if( staged?.has( fn )){ return [] }

        if(( staged?.size ?? 0 ) >= maxReorderFrames ){ fail( 'Reorder limit' ) }

        if( !staged )
        {
            if( map.size >= 8 )
            {
                const oldestSid = map.keys().next().value;

                if( oldestSid !== undefined ){ map.delete( oldestSid ) }
            }

            staged = new Map();
            map.set( sid, staged );
        }

        staged.set( fn, validated );

        return [];
    }

    const expectedFn = isSessionChange ? 1 : decodeContext.nextExpectedFrameNumber;

    if( fn < expectedFn ){ return [] }

    if( fn > expectedFn )
    {
        if( pending.has( fn )){ return [] }

        if( pending.size >= maxReorderFrames ){ fail( 'Reorder limit' ) }

        if( validated.sid !== undefined ){ decodeContext.sessionId = validated.sid }

        pending.set( fn, validated );

        return [];
    }

    const workCtx: ReplayDecodeContext = isSessionChange
        ? createReplayDecodeContext()
        : {
            ...decodeContext,
            strings              : [ ...decodeContext.strings ],
            styles               : { ...decodeContext.styles },
            rootStyle            : decodeContext.rootStyle && { ...decodeContext.rootStyle },
            ingestedFrameNumbers : new Set(),
            pendingFrames        : new Map()
        };

    const stagedMap      = isSessionChange ? stagedSessionsByCtx.get( decodeContext ) : undefined;
    const stagedForId    = isSessionChange && validated.sid !== undefined ? stagedMap?.get( validated.sid ) : undefined;
    const bufferedSource = isSessionChange ? stagedForId : pending;
    const drained: DecodedReplayFrame[] = [ decodeReplayFrame( validated, workCtx ) ];
    let curFn = fn;

    for( ;; )
    {
        const nextFn   = curFn + 1;
        const buffered = bufferedSource?.get( nextFn );

        if( buffered == null ){ break }

        drained.push( decodeReplayFrame( buffered, workCtx ));
        curFn = nextFn;
    }

    if( isSessionChange )
    {
        const oldSid = decodeContext.sessionId!;
        let retired  = retiredSessions;

        if( !retired )
        {
            retired = new Set();
            retiredSessionsByCtx.set( decodeContext, retired );
        }

        if( retired.size >= 64 )
        {
            const oldestRetired = retired.values().next().value;

            if( oldestRetired !== undefined ){ retired.delete( oldestRetired ) }
        }

        retired.add( oldSid );

        if( validated.sid !== undefined ){ stagedMap?.delete( validated.sid ) }

        clearContextData( decodeContext );
        decodeContext.sessionId = validated.sid;
        stagedForId?.forEach(( rec, stagedFn ) =>
        {
            if( stagedFn > curFn ){ pending.set( stagedFn, rec ) }
        });
    }
    else
    {
        if( validated.sid !== undefined ){ decodeContext.sessionId = validated.sid }

        for( let k = fn; k <= curFn; k++ ){ pending.delete( k ) }
    }

    decodeContext.strings.length = 0;
    decodeContext.strings.push( ...workCtx.strings );

    decodeContext.styles                  = workCtx.styles;
    decodeContext.rootStyle               = workCtx.rootStyle;
    decodeContext.nextExpectedFrameNumber = curFn + 1;

    return drained;
}

export function isGzipBytes( bytes: Uint8Array ): boolean
{
    return bytes.byteLength >= 2 && bytes[ 0 ] === 0x1f && bytes[ 1 ] === 0x8b;
}

export async function readBinaryInputBytes( input: ReplayBinaryInput ): Promise<Uint8Array>
{
    if( isView( input ) || isArrBuf( input )){ return toUint8View( input ) }

    if( typeof input.arrayBuffer === 'function' ){ return new Uint8Array( await input.arrayBuffer()) }

    return await new Promise<Uint8Array>(( resolve, reject ) =>
    {
        if( typeof FileReader === 'undefined' ){ fail( 'No FileReader' ) }

        const reader   = new FileReader();
        const failRead = ( msg: string ): void => reject( reader.error ?? new Error( msg ));
        reader.onload  = (): void =>
            isArrBuf( reader.result ) ? resolve( new Uint8Array( reader.result )) : failRead( 'Read failed' );
        reader.onerror = (): void => failRead( 'Read failed' );
        reader.onabort = (): void => failRead( 'Failed to read binary replay Blob (aborted)' );
        reader.readAsArrayBuffer( input );
    });
}

function throwMaxDecompressedBytes( maxBytes: number ): never
{
    fail( `exceeds maxDecompressedBytes (${maxBytes})` );
}

function releaseLockSafe( lock: { releaseLock : () => void }): void
{
    try
    {
        lock.releaseLock();
    }
    catch
    {
    }
}

function openGzipStream( ctor: unknown, name: string ): ByteTransform
{
    if( typeof ctor !== 'function' ){ fail( `${name} unavailable` ) }

    return new ( ctor as new ( format: string ) => ByteTransform )( 'gzip' );
}

async function drainReader(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    checkTotal?: ( total: number ) => void
): Promise<Uint8Array>
{
    const chunks: Uint8Array[] = [];
    let total                  = 0;

    for( ;; )
    {
        const step = await reader.read();

        if( step.done ){ break }

        total += step.value.byteLength;
        checkTotal?.( total );
        chunks.push( toUint8View( step.value ));
    }

    if( chunks.length === 1 ){ return chunks[ 0 ]! }

    const merged = new Uint8Array( total );
    let offset   = 0;

    for( const c of chunks )
    {
        merged.set( c, offset );
        offset += c.byteLength;
    }

    return merged;
}

export async function compressReplayFrame(
    input: ReplayRecording | string | Uint8Array
): Promise<Uint8Array>
{
    const raw       = isUint8( input )
        ? input
        : UTF8_ENCODER.encode( typeof input === 'string' ? input : JSON.stringify( input ));
    const transform = openGzipStream( globalThis.CompressionStream, 'CompressionStream' );
    const writer    = transform.writable.getWriter();
    const reader    = transform.readable.getReader();

    const [ , out ] = await Promise.all([
        writer.write( raw ).then(() => writer.close()),
        drainReader( reader )
    ]);

    return out;
}

async function decompressGzipSource(
    source: Uint8Array | ReadableStream<Uint8Array>,
    maxBytes: number
): Promise<Uint8Array>
{
    const transform    = openGzipStream( globalThis.DecompressionStream, 'DecompressionStream' );
    const sourceReader = isUint8( source ) ? undefined : source.getReader();
    const writer       = transform.writable.getWriter();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

    try
    {
        reader = transform.readable.getReader();
    }
    catch( err )
    {
        sourceReader?.cancel( err ).catch( noop );

        if( sourceReader ){ releaseLockSafe( sourceReader ) }

        writer.abort( err ).catch( noop );
        releaseLockSafe( writer );

        throw err;
    }

    const activeReader = reader;
    let errBox : [ unknown ] | undefined;
    let out    : Uint8Array | undefined;

    const runLocked = async ( lock: { releaseLock : () => void }, fn: () => Promise<void> ): Promise<void> =>
    {
        try
        {
            await fn();
        }
        catch( err )
        {
            errBox ??= [ err ];
            sourceReader?.cancel( err ).catch( noop );

            if( sourceReader ){ releaseLockSafe( sourceReader ) }

            writer.abort( err ).catch( noop );
            activeReader.cancel( err ).catch( noop );
        }
        finally
        {
            releaseLockSafe( lock );
        }
    };

    await Promise.all([
        runLocked( writer, async () =>
        {
            if( !sourceReader )
            {
                const bytes = source as Uint8Array;
                const step  = 65536;

                for( let off = 0; off < bytes.byteLength && !errBox; off += step )
                {
                    await writer.write( bytes.subarray( off, Math.min( bytes.byteLength, off + step )));
                }

                if( !errBox ){ await writer.close() }

                return;
            }

            try
            {
                for( ;; )
                {
                    const step = await sourceReader.read();

                    if( step.done || errBox ){ break }

                    await writer.write( toUint8View( step.value ));
                }

                if( !errBox ){ await writer.close() }
            }
            finally
            {
                releaseLockSafe( sourceReader );
            }
        }),
        runLocked( activeReader, async () =>
        {
            out = await drainReader( activeReader, ( total ) =>
            {
                if( total > maxBytes ){ throwMaxDecompressedBytes( maxBytes ) }
            });
        })
    ]);

    if( errBox ){ throw errBox[ 0 ] }

    return out!;
}

/**
 * Decompresses (when gzipped) and parses a binary wire frame into a `ReplayRecording`.
 * Note: Returns the raw wire `ReplayRecording`; pass it to `decodeReplayFrame(recording, decodeContext)`
 * or `ingestContiguousReplayFrame(recording, decodeContext)` to resolve session dictionaries.
 */
export async function decompressReplayFrame(
    input: ReplayBinaryInput,
    options?: DecompressReplayFrameOptions
): Promise<ReplayRecording>;
/**
 * Decompresses (when gzipped) and parses a binary wire frame into a `ReplayRecording`.
 * Note: Returns the raw wire `ReplayRecording`; pass it to `decodeReplayFrame(recording, decodeContext)`
 * or `ingestContiguousReplayFrame(recording, decodeContext)` to resolve session dictionaries.
 */
export async function decompressReplayFrame(
    input: ReplayBinaryInput,
    decodeContext?: ReplayDecodeContext | DecompressReplayFrameOptions,
    options?: DecompressReplayFrameOptions
): Promise<ReplayRecording>;
/**
 * Decompresses (when gzipped) and parses a binary wire frame into a `ReplayRecording`.
 * Note: Returns the raw wire `ReplayRecording`; pass it to `decodeReplayFrame(recording, decodeContext)`
 * or `ingestContiguousReplayFrame(recording, decodeContext)` to resolve session dictionaries.
 */
export async function decompressReplayFrame(
    input: ReplayBinaryInput,
    decodeContextOrOptions?: ReplayDecodeContext | DecompressReplayFrameOptions,
    maybeOptions?: DecompressReplayFrameOptions
): Promise<ReplayRecording>
{
    const opts = maybeOptions ?? (
        decodeContextOrOptions != null && !( 'strings' in decodeContextOrOptions )
            ? decodeContextOrOptions
            : undefined
    );
    const maxBytes = opts?.maxDecompressedBytes ?? DEFAULT_MAX_DECOMPRESSED_BYTES;

    if( typeof maxBytes !== 'number' || !isFin( maxBytes ) || maxBytes < 0 ){ fail( 'Invalid maxDecompressedBytes' ) }

    if(
        !isView( input )
        && !isArrBuf( input )
        && typeof input.size === 'number'
        && input.size > maxBytes
        && typeof input.slice === 'function'
    )
    {
        const header = await readBinaryInputBytes( input.slice( 0, 2 ));

        if( !isGzipBytes( header )){ throwMaxDecompressedBytes( maxBytes ) }

        const size      = input.size;
        let offset      = 0;
        const stream    = typeof input.stream === 'function'
            ? input.stream()
            : new ReadableStream<Uint8Array>({
                async pull( controller ): Promise<void>
                {
                    const span  = Math.min( 65536, size - offset );
                    const chunk = await readBinaryInputBytes( input.slice( offset, offset + span ));
                    offset     += span;
                    controller.enqueue( chunk );

                    if( chunk.byteLength < span || offset >= size ){ controller.close() }
                }
            });
        const out = await decompressGzipSource( stream, maxBytes );

        return parseReplayRecordingInput( out );
    }

    const raw = await readBinaryInputBytes( input );
    const out = isGzipBytes( raw )
        ? await decompressGzipSource( raw, maxBytes )
        : ( raw.byteLength > maxBytes ? throwMaxDecompressedBytes( maxBytes ) : raw );

    return parseReplayRecordingInput( out );
}

function estKeyedBytes( rec: Record<string, unknown>, keys: readonly string[]): number
{
    let b = 0;

    for( const k of keys )
    {
        const v = rec[ k ];

        if( v != null ){ b += 5 + ( typeof v === 'string' ? utf8( v ) : 0 ) }
    }

    return b;
}

const estTargetSelBytes = ( base: number, ev: { targetId? : number, selector? : string }): number =>
    base + ( ev.targetId != null ? 6 : 0 ) + ( ev.selector != null ? 6 + utf8( ev.selector ) : 0 );

const estBoxesBytes = ( base: number, boxes: readonly VisualBox[]): number =>
    boxes.reduce(( b, box ) => b + estimateCompactBoxBytes( box ), base );

function estMetaBytes( value: unknown, depth = 0 ): number
{
    if( value == null || typeof value === 'boolean' ){ return 5 }

    if( typeof value === 'number' ){ return 8 }

    if( typeof value === 'string' ){ return 2 + utf8( value ) }

    if( depth > 4 || typeof value !== 'object' ){ return 8 }

    if( isArr( value ))
    {
        return value.reduce(( sum, item ) => sum + 1 + estMetaBytes( item, depth + 1 ), 2 );
    }

    let bytes = 2;

    for( const [ k, v ] of Object.entries( value as Record<string, unknown> ))
    {
        bytes += 4 + utf8( k ) + estMetaBytes( v, depth + 1 );
    }

    return bytes;
}

export function estimateCompactBoxBytes( box: VisualBox ): number
{
    return 26 + utf8( box.tag ) + estKeyedBytes( box as unknown as Record<string, unknown>, BOX_OPT_KEYS );
}

export function estimateCompactStyleBytes( style: VisualStyleRecord ): number
{
    let bytes = 10 + ( isArr( style.ext ) ? style.ext.length * 4 : 0 );
    forEachStyleProp( style, ( _p, v ) =>
    {
        bytes += 6 + utf8( v );
    });

    return bytes;
}

export function estimateCompactEventBytes( event: ReplayEvent ): number
{
    switch ( event.type )
    {
        case T_PTR: return 16;
        case T_SCROLL: return event.targetId != null ? 20 : 16;
        case T_RESIZE: return 18 + ( event.rootStyle ? estimateCompactStyleBytes( event.rootStyle ) : 0 );
        case T_HOVER: return 14 + event.hoveredIds.length * 4;
        case T_CLICK: return estTargetSelBytes( 20, event );
        case T_FLAW: return estTargetSelBytes( 24, event );
        case T_INPUT:
            return 15 + utf8( event.value ) + ( event.checked != null || event.selector != null ? 2 : 0 )
                + ( event.selector != null ? 5 + utf8( event.selector ) : 0 );
        case T_ERR:
            return 20 + utf8( event.message ) + ( event.stack ? utf8( event.stack ) : 0 ) + ( event.filename ? utf8( event.filename ) : 0 )
                + ( event.lineno != null ? 6 : 0 ) + ( event.colno != null ? 4 : 0 ) + ( event.meta !== undefined ? 6 + estMetaBytes( event.meta ) : 0 );
        case T_ANIM:
        {
            const fl = getAnimFlags( event );

            return event.keyframes.reduce(
                ( b, kf ) => b + 7 + estKeyedBytes( kf as unknown as Record<string, unknown>, KF_KEYS ),
                20 + utf8( event.easing ) + ( fl ? 3 : 0 ) + (( fl & 2 ) ? 5 : 0 ) + (( fl & 8 ) ? 5 : 0 )
            );
        }
        case T_PATCH:
            return estBoxesBytes(
                22 + event.moves.length * 22
                    + ( event.removals.length + ( event.hiddenIds?.length ?? 0 ) + ( event.shownIds?.length ?? 0 )) * 4,
                event.upserts
            );
        case T_SNAP:
            return estBoxesBytes(
                36 + utf8( event.background ) + ( event.removals?.length ?? 0 ) * 4 + ( event.fonts ? utf8( event.fonts ) : 0 ),
                event.boxes
            );
    }
}
