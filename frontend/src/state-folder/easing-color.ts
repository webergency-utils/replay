import { KF_NUM_KEYS } from '../codec';
import
{
    clamp01,
    interpolateCssTransform,
    roundClean
}
    from '../internal/transform-math';
import type { ReplayAnimationEvent, ReplayAnimationKeyframe } from '../types';

const { max, min, abs, floor, round : rnd } = Math;
const { isFinite : isFin }                  = Number;

type ParsedColorTuple
    = [ number, number, number, number ];

const EASING_PRESETS: Record<string, string> =
{
    'ease'        : '0.25,0.1,0.25,1',
    'ease-in'     : '0.42,0,1,1',
    'ease-out'    : '0,0,0.58,1',
    'ease-in-out' : '0.42,0,0.58,1'
};

const CSS_COLOR_LITERAL_RE = /^(?:#[0-9a-f]{3,8}$|transparent$|light-dark\([^;{}<>]*\)$|(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color(?:-mix)?)\([^;{}<>]*\)$)/i;

function solveCubicBezier( x1: number, y1: number, x2: number, y2: number, x: number ): number
{
    const cx = 3 * x1;
    const bx = 3 * ( x2 - x1 ) - cx;
    const ax = 1 - cx - bx;
    const cy = 3 * y1;
    const by = 3 * ( y2 - y1 ) - cy;
    const ay = 1 - cy - by;

    let lo = 0;
    let hi = 1;
    let u  = x;

    for( let i = 0; i < 14; i++ )
    {
        const err = (( ax * u + bx ) * u + cx ) * u - x;

        if( abs( err ) < 1e-6 ){ break }

        if( err < 0 ){ lo = u }
        else { hi = u }

        const deriv = ( 3 * ax * u + 2 * bx ) * u + cx;
        const nextU = abs( deriv ) > 1e-6 ? u - err / deriv : -1;
        u           = ( nextU > lo && nextU < hi ) ? nextU : ( lo + hi ) * 0.5;
    }

    return (( ay * u + by ) * u + cy ) * u;
}

export function evaluateCssEasing( easing: string, progress: number ): number
{
    const clamped = clamp01( progress );

    if( clamped >= 1 ){ return 1 }

    const norm = ( easing || 'linear' ).trim().toLowerCase();

    if( norm === 'step-start' ){ return 1 }

    if( norm === 'step-end' ){ return 0 }

    const stepMatch = /^steps\(\s*(\d+)(?:\s*,\s*(start|end|jump-start|jump-end|jump-none|jump-both))?\s*\)$/.exec( norm );

    if( stepMatch )
    {
        const steps = Number( stepMatch[ 1 ]);
        const jump  = stepMatch[ 2 ] ?? 'end';

        if( isFin( steps ) && steps >= 1 && ( jump !== 'jump-none' || steps >= 2 ))
        {
            const denom = jump === 'jump-none' ? steps - 1 : ( jump === 'jump-both' ? steps + 1 : steps );
            const bump  = jump === 'start' || jump === 'jump-start' || jump === 'jump-both' ? 1 : 0;

            return clamp01(( Math.floor( clamped * steps ) + bump ) / denom );
        }
    }

    if( clamped <= 0 ){ return 0 }

    if( norm === 'linear' ){ return clamped }

    const bez = EASING_PRESETS[ norm ] ?? /^cubic-bezier\(([^)]+)\)$/.exec( norm )?.[ 1 ];

    if( bez )
    {
        const pts = bez.split( ',' ).map(( s ) => ( s.trim() ? Number( s ) : NaN ));

        if( pts.length === 4 && pts.every( isFin ))
        {
            return solveCubicBezier( clamp01( pts[ 0 ]! ), pts[ 1 ]!, clamp01( pts[ 2 ]! ), pts[ 3 ]!, clamped );
        }
    }

    return clamped;
}

function parseCssChannel( raw: string, maxScale: number ): number
{
    const s = raw.trim();

    if( s.endsWith( '%' ))
    {
        const pct = Number( s.slice( 0, -1 ));

        return isFin( pct ) ? ( pct / 100 ) * maxScale : NaN;
    }

    return Number( s );
}

function parseCssColor( raw: string ): ParsedColorTuple | null
{
    const s = raw.trim().toLowerCase();

    if( s === 'transparent' ){ return [ 0, 0, 0, 0 ] }

    if( s[ 0 ] === '#' )
    {
        const hex  = s.slice( 1 );
        const len  = hex.length;
        const step = ( len === 3 || len === 4 ) ? 1 : (( len === 6 || len === 8 ) ? 2 : 0 );

        if( !step || !/^[0-9a-f]+$/.test( hex )){ return null }

        const ch = ( idx: number ): number => parseInt( hex.slice( idx * step, ( idx + 1 ) * step ), 16 ) * ( step === 1 ? 17 : 1 );

        return [ ch( 0 ), ch( 1 ), ch( 2 ), len > step * 3 ? ch( 3 ) / 255 : 1 ];
    }

    const m = /^rgba?\(([^)]+)\)$/.exec( s );

    if( !m ){ return null }

    const parts = m[ 1 ]!.replace( '/', ' ' ).trim().split( /[\s,]+/ ).filter( Boolean );

    if( parts.length < 3 || parts.length > 4 ){ return null }

    const r = parseCssChannel( parts[ 0 ]!, 255 );
    const g = parseCssChannel( parts[ 1 ]!, 255 );
    const b = parseCssChannel( parts[ 2 ]!, 255 );
    const a = parts.length === 4 ? parseCssChannel( parts[ 3 ]!, 1 ) : 1;

    return ( isFin( r ) && isFin( g ) && isFin( b ) && isFin( a )) ? [ r, g, b, clamp01( a ) ] : null;
}

export function interpolateCssColor( fromColor: string, toColor: string, t: number ): string
{
    const ca = parseCssColor( fromColor );
    const cb = parseCssColor( toColor );

    if( !ca || !cb )
    {
        if( t <= 0 ){ return fromColor }

        if( t >= 1 ){ return toColor }

        if( fromColor === toColor ){ return fromColor }

        const a = fromColor.trim();
        const b = toColor.trim();

        if( CSS_COLOR_LITERAL_RE.test( a ) && CSS_COLOR_LITERAL_RE.test( b ))
        {
            const pctA = roundClean( clamp01( 1 - t ) * 100, 100 );

            return `color-mix(in oklab, ${ a } ${ pctA }%, ${ b })`;
        }

        return t < 0.5 ? fromColor : toColor;
    }

    const ch    = ( idx: 0 | 1 | 2 ): number => max( 0, min( 255, rnd( ca[ idx ] + ( cb[ idx ] - ca[ idx ]) * t )));
    const alpha = roundClean( clamp01( ca[ 3 ] + ( cb[ 3 ] - ca[ 3 ]) * t ), 10000 );
    const rgb   = `${ ch( 0 ) }, ${ ch( 1 ) }, ${ ch( 2 ) }`;

    return alpha < 1 ? `rgba(${ rgb }, ${ alpha })` : `rgb(${ rgb })`;
}

function interpolateOpacity( fromOpacity: string, toOpacity: string, t: number ): string
{
    const na = Number( fromOpacity );
    const nb = Number( toOpacity );

    return ( isFin( na ) && isFin( nb ))
        ? String( roundClean( clamp01( na + ( nb - na ) * t ), 10000 ))
        : ( t < 0.5 ? fromOpacity : toOpacity );
}

const interpolateDiscrete = ( a: string, b: string, t: number ): string => ( t < 0.5 ? a : b );

const STR_INTERPOLATORS: ReadonlyArray<readonly [ 'opacity' | 'transform' | 'bg' | 'color' | 'filter' | 'shadow', ( a: string, b: string, t: number ) => string ]> =
[
    [ 'opacity', interpolateOpacity ],
    [ 'transform', interpolateCssTransform ],
    [ 'bg', interpolateCssColor ],
    [ 'color', interpolateCssColor ],
    [ 'filter', interpolateDiscrete ],
    [ 'shadow', interpolateDiscrete ]
];

export function sortKeyframesIfNeeded( keyframes: readonly ReplayAnimationKeyframe[]): readonly ReplayAnimationKeyframe[]
{
    for( let i = 1; i < keyframes.length; i++ )
    {
        if( keyframes[ i ]!.offset < keyframes[ i - 1 ]!.offset )
        {
            return [ ...keyframes ].sort(( a, b ) => a.offset - b.offset );
        }
    }

    return keyframes;
}

function resolveSegmentForProperty<K extends keyof ReplayAnimationKeyframe>(
    keyframes: readonly ReplayAnimationKeyframe[],
    prop: K,
    easedProgress: number
): [ NonNullable<ReplayAnimationKeyframe[ K ]>, NonNullable<ReplayAnimationKeyframe[ K ]>, number ] | null
{
    const defs = keyframes.filter(( kf ) => kf[ prop ] != null );
    const len  = defs.length;

    if( len === 0 ){ return null }

    if( len === 1 )
    {
        const val = defs[ 0 ]![ prop ] as NonNullable<ReplayAnimationKeyframe[ K ]>;

        return [ val, val, 0 ];
    }

    if( defs[ 0 ]!.offset > 0 && easedProgress <= defs[ 0 ]!.offset )
    {
        const val = defs[ 0 ]![ prop ] as NonNullable<ReplayAnimationKeyframe[ K ]>;

        return [ val, val, 0 ];
    }

    if( defs[ len - 1 ]!.offset < 1 && easedProgress >= defs[ len - 1 ]!.offset )
    {
        const val = defs[ len - 1 ]![ prop ] as NonNullable<ReplayAnimationKeyframe[ K ]>;

        return [ val, val, 1 ];
    }

    let idx = 1;

    if( easedProgress >= defs[ len - 1 ]!.offset && easedProgress > defs[ 0 ]!.offset )
    {
        idx = len - 1;
    }
    else
    {
        while( idx < len - 1 && easedProgress > defs[ idx ]!.offset ){ idx += 1 }
    }

    const prevKf = defs[ idx - 1 ]!;
    const nextKf = defs[ idx ]!;
    const span   = nextKf.offset - prevKf.offset;

    return [
        prevKf[ prop ] as NonNullable<ReplayAnimationKeyframe[ K ]>,
        nextKf[ prop ] as NonNullable<ReplayAnimationKeyframe[ K ]>,
        span <= 0 ? ( easedProgress < prevKf.offset ? 0 : 1 ) : ( easedProgress - prevKf.offset ) / span
    ];
}

export function interpolateAnimationKeyframeAt(
    animation: ReplayAnimationEvent,
    targetTimeMs: number
): ReplayAnimationKeyframe
{
    let localProgress: number;

    if( animation.periodMs != null && animation.periodMs > 0 )
    {
        const maxDur     = max( 0, animation.duration );
        const elapsedMs  = max( 0, min( maxDur, targetTimeMs - animation.timestamp ));
        let rawCycles    = ( elapsedMs + ( animation.phaseOffsetMs ?? 0 )) / animation.periodMs;
        const nearestInt = rnd( rawCycles );

        if( abs( rawCycles - nearestInt ) < 1e-9 ){ rawCycles = nearestInt }

        const cycleIdx = floor( rawCycles );
        const frac     = rawCycles - cycleIdx;

        localProgress = animation.alternate
            ? (( cycleIdx % 2 === 1 ) ? ( 1 - frac ) : frac )
            : (( elapsedMs >= maxDur && maxDur > 0 && frac === 0 ) ? 1 : frac );
    }
    else
    {
        localProgress = animation.duration <= 0
            ? 1
            : clamp01(( targetTimeMs - animation.timestamp ) / animation.duration );
    }

    const sorted                          = sortKeyframesIfNeeded( animation.keyframes );
    const result: ReplayAnimationKeyframe = { offset : roundClean( localProgress, 10000 ) };

    if( sorted.length === 0 ){ return result }

    const easedProgress = evaluateCssEasing( animation.easing, localProgress );

    for( const key of KF_NUM_KEYS )
    {
        const seg = resolveSegmentForProperty( sorted, key, easedProgress );

        if( seg ){ result[ key ] = roundClean( seg[ 0 ] + ( seg[ 1 ] - seg[ 0 ]) * seg[ 2 ]) }
    }

    for( const [ key, interp ] of STR_INTERPOLATORS )
    {
        const seg = resolveSegmentForProperty( sorted, key, easedProgress );

        if( seg )
        {
            result[ key ] = seg[ 0 ] === seg[ 1 ] ? seg[ 0 ] : interp( seg[ 0 ], seg[ 1 ], seg[ 2 ]);
        }
    }

    return result;
}
