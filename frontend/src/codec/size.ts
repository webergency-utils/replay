import { measureUtf8Bytes } from '../styles';
import type { ReplayEvent, VisualBox, VisualStyleRecord } from '../types';
import
{
    BOX_OPT_KEYS,
    KF_KEYS,
    OP_NAMES,
    forEachStyleProp,
    getAnimFlags,
    isArr,
    isFin
}
    from './constants';

const [
    T_SNAP, T_PATCH, T_PTR, T_CLICK, T_SCROLL, T_RESIZE, T_INPUT, T_ERR, T_ANIM, T_FLAW, T_HOVER
] = OP_NAMES;

const utf8 = measureUtf8Bytes;

function measureJsonStrBytes( s: string ): number
{
    let ascii = true;

    for( let i = 0; i < s.length; i++ )
    {
        const c = s.charCodeAt( i );

        if( c < 32 || c > 126 || c === 34 || c === 92 )
        {
            ascii = false;

            break;
        }
    }

    return ascii ? s.length + 2 : utf8( JSON.stringify( s ));
}

export function measureJsonValBytes( v: unknown ): number
{
    if( typeof v === 'number' ){ return isFin( v ) ? String( v === 0 ? 0 : v ).length : 4 }

    if( typeof v === 'string' ){ return measureJsonStrBytes( v ) }

    if( typeof v === 'boolean' ){ return v ? 4 : 5 }

    if( v === null ){ return 4 }

    if( isArr( v ))
    {
        let sum = 2 + ( v.length > 1 ? v.length - 1 : 0 );

        for( let i = 0; i < v.length; i++ )
        {
            sum += v[ i ] === undefined ? 4 : measureJsonValBytes( v[ i ]);
        }

        return sum;
    }

    if( typeof v === 'object' )
    {
        let sum   = 2;
        let count = 0;

        for( const [ k, val ] of Object.entries( v ))
        {
            if( val === undefined ){ continue }

            sum += measureJsonStrBytes( k ) + 1 + measureJsonValBytes( val );
            count++;
        }

        return sum + ( count > 1 ? count - 1 : 0 );
    }

    return 4;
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
        let sum = 2;

        for( let i = 0; i < value.length; i++ )
        {
            try
            {
                sum += 1 + estMetaBytes( value[ i ], depth + 1 );
            }
            catch
            {
                sum += 8;
            }
        }

        return sum;
    }

    let bytes = 2;

    try
    {
        for( const [ k, v ] of Object.entries( value as Record<string, unknown> ))
        {
            bytes += 4 + utf8( k ) + estMetaBytes( v, depth + 1 );
        }
    }
    catch
    {
        return bytes + 8;
    }

    return bytes;
}

export function estimateCompactBoxBytes( box: VisualBox ): number
{
    return 26 + utf8( box.tag ) + estKeyedBytes( box as unknown as Record<string, unknown>, BOX_OPT_KEYS )
        + ( box.rangeBounds != null ? 6 + utf8( box.rangeBounds ) : 0 );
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
