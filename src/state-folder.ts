import
{
    KF_NUM_KEYS,
    OP_NAMES,
    cloneVisualStyleRecord,
    collectEventStyleRefs,
    encodeReplayFrame,
    estimateCompactEventBytes,
    estimateCompactStyleBytes,
    expandTransitiveStyleIds
}
    from './codec';
import
{
    DEFAULT_BANNER_DURATION_MS,
    DEFAULT_KEYFRAME_IDLE_GAP_MS,
    DEFAULT_KEYFRAME_MAX_ACTIVE_MS,
    DEFAULT_KEYFRAME_MAX_BOX_DELTAS,
    DEFAULT_KEYFRAME_MAX_TURNOVER_RATIO,
    DEFAULT_KEYFRAME_MIN_COOLDOWN_MS,
    DEFAULT_RING_BUFFER_MS,
    REPLAY_CAPTURE_MODE,
    REPLAY_PROTOCOL_VERSION
}
    from './constants';
import type
{
    DecodedReplayFrame,
    FoldedViewportState,
    KeyframeBudgetConfig,
    ReplayAnimationEvent,
    ReplayAnimationKeyframe,
    ReplayErrorEvent,
    ReplayEvent,
    ReplayFlawEvent,
    ReplayRecording,
    ReplaySnapshotEvent,
    ReplayStats,
    VisualBox,
    VisualStyleRecord
}
    from './types';

const [
    T_SNAP, T_PATCH, T_PTR, T_CLICK, T_SCROLL, T_RESIZE, T_INPUT, T_ERR, T_ANIM, T_FLAW, T_HOVER
] = OP_NAMES;

const { max, min, abs, hypot, cos, sin, atan2, floor, round : rnd, PI } = Math;
const { isFinite : isFin }                                              = Number;
const objKeys                                                           = Object.keys;
const BANNER_MS                                                         = DEFAULT_BANNER_DURATION_MS;
const POINTER_GLIDE_MAX_MS                                              = 100;
const DEG_PER_RAD                                                       = 180 / PI;

export type FoldEventsOptions
    =
        {
            startIndex? : number
        };

export type RingBufferExportContext
    =
        {
            styles       : Record<number, VisualStyleRecord>
            rootStyle  ? : VisualStyleRecord
            /** Root style in effect at a given time; the clip header must describe the clip start, not the export moment. */
            rootStyleAt? : ( timestampMs: number ) => VisualStyleRecord | undefined
            sessionId  ? : string
            frameNumber? : number
            createdAt  ? : number
        };

type CheckpointTuple
    = [
        number | null,
        number | null,
        readonly number[],
        readonly ReplayAnimationEvent[],
        readonly ReplayFlawEvent[],
        readonly ReplayErrorEvent[],
        readonly VisualBox[] | undefined
    ];

type ParsedColorTuple   = [ number, number, number, number ];
type ParsedTransformArg = [ number, string ];
type ParsedTransformFn  = [ string, ParsedTransformArg[]];
type PolarPoseTuple     = [ number, number, number, number, number ];
type CachedStyleTuple   = [ number | undefined, number, number, number, number ];

const TRANSFORM_ARG_RE = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)([a-zA-Z%]*)$/i;
const MOVE_KEYS        = [ ...KF_NUM_KEYS, 'order', 'parentId', 'fixed' ] as const;

const EASING_PRESETS: Record<string, string> =
{
    'ease'        : '0.25,0.1,0.25,1',
    'ease-in'     : '0.42,0,1,1',
    'ease-out'    : '0,0,0.58,1',
    'ease-in-out' : '0.42,0,0.58,1'
};

function clamp01( value: number ): number
{
    return max( 0, min( 1, value ));
}

function roundClean( value: number, factor = 1000 ): number
{
    return ( rnd( value * factor ) / factor ) || 0;
}

function retainInPlace<T>( arr: T[], keep: ( item: T ) => boolean ): void
{
    let w = 0;

    for( let i = 0; i < arr.length; i++ )
    {
        if( keep( arr[ i ]! )){ arr[ w++ ] = arr[ i ]! }
    }

    arr.length = w;
}

function eventEndTs( ev: ReplayEvent ): number
{
    return ev.type === T_ANIM ? ev.timestamp + max( 0, ev.duration ) : ev.timestamp;
}

function isBannerActiveAt( evTimestamp: number, targetTimeMs: number ): boolean
{
    return targetTimeMs >= evTimestamp && targetTimeMs <= evTimestamp + BANNER_MS;
}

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

    if( clamped <= 0 || clamped >= 1 ){ return clamped }

    const norm = ( easing || 'linear' ).trim().toLowerCase();

    if( norm === 'linear' ){ return clamped }

    if( norm === 'step-start' || norm === 'step-end' )
    {
        return norm === 'step-start' ? 1 : 0;
    }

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

    const m    = /^rgba?\(([^)]+)\)$/.exec( s );
    const nums = m ? m[ 1 ]!.replace( '/', ' ' ).trim().split( /[\s,]+/ ).map( Number ) : [];

    return ( nums.length >= 3 && nums.length <= 4 && nums.every( isFin ))
        ? [ nums[ 0 ]!, nums[ 1 ]!, nums[ 2 ]!, nums[ 3 ] ?? 1 ]
        : null;
}

function interpolateCssColor( fromColor: string, toColor: string, t: number ): string
{
    const ca = parseCssColor( fromColor );
    const cb = parseCssColor( toColor );

    if( !ca || !cb ){ return t < 0.5 ? fromColor : toColor }

    const ch    = ( idx: 0 | 1 | 2 ): number => max( 0, min( 255, rnd( ca[ idx ] + ( cb[ idx ] - ca[ idx ]) * t )));
    const alpha = roundClean( clamp01( ca[ 3 ] + ( cb[ 3 ] - ca[ 3 ]) * t ), 10000 );
    const rgb   = `${ ch( 0 ) }, ${ ch( 1 ) }, ${ ch( 2 ) }`;

    return alpha < 1 ? `rgba(${ rgb }, ${ alpha })` : `rgb(${ rgb })`;
}

function parseCssTransform( raw: string ): ParsedTransformFn[] | null
{
    let rest = raw.trim();

    if( !rest || rest === 'none' ){ return [] }

    const fns: ParsedTransformFn[] = [];

    while( rest )
    {
        const match = /^([a-zA-Z0-9]+)\(([^)]*)\)\s*/.exec( rest );
        const inner = match?.[ 2 ]?.trim();

        if( !match || !inner ){ return null }

        const parsedArgs: ParsedTransformArg[] = [];

        for( const token of inner.split( /\s*,\s*|\s+/ ))
        {
            const argMatch = TRANSFORM_ARG_RE.exec( token );
            const num      = argMatch ? Number( argMatch[ 1 ]) : NaN;

            if( !argMatch || !isFin( num )){ return null }

            parsedArgs.push([ num, argMatch[ 2 ]! ]);
        }

        fns.push([ match[ 1 ]!, parsedArgs ]);
        rest = rest.slice( match[ 0 ].length );
    }

    return fns;
}

function decompose2DTransformPose( parsed: ParsedTransformFn[]): PolarPoseTuple | null
{
    let [ a, b, c, d, tx, ty ] = [ 1, 0, 0, 1, 0, 0 ];

    const mul = ( m0: number, m1: number, m2: number, m3: number, m4 = 0, m5 = 0 ): void =>
    {
        [ a, b, c, d, tx, ty ] = [
            a * m0 + c * m1,
            b * m0 + d * m1,
            a * m2 + c * m3,
            b * m2 + d * m3,
            tx + a * m4 + c * m5,
            ty + b * m4 + d * m5
        ];
    };

    for( const [ fnName, args ] of parsed )
    {
        const lower  = fnName.toLowerCase();
        const n      = args.length;
        const noUnit = args.every(( g ) => g[ 1 ] === '' );
        const v0     = args[ 0 ]![ 0 ];
        const v1     = args[ 1 ]?.[ 0 ];

        if( lower === 'matrix' && n === 6 && noUnit )
        {
            mul( v0, v1!, args[ 2 ]![ 0 ], args[ 3 ]![ 0 ], args[ 4 ]![ 0 ], args[ 5 ]![ 0 ]);
        }
        else if( lower.startsWith( 'translate' ) && args.every(( g ) => /^(px)?$/i.test( g[ 1 ])))
        {
            const s = lower.slice( 9 );

            if(( !s && n <= 2 ) || (( s === 'x' || s === 'y' ) && n === 1 ) || ( s === '3d' && n === 3 && abs( args[ 2 ]![ 0 ]) <= 1e-6 ))
            {
                mul( 1, 0, 0, 1, s === 'y' ? 0 : v0, s === 'x' ? 0 : ( s === 'y' ? v0 : ( v1 ?? 0 )));
            }
            else { return null }
        }
        else if( lower.startsWith( 'scale' ) && noUnit )
        {
            const s = lower.slice( 5 );

            if(( !s && ( n === 1 || n === 2 )) || (( s === 'x' || s === 'y' ) && n === 1 ))
            {
                mul( s === 'y' ? 1 : v0, 0, 0, s === 'x' ? 1 : ( v1 ?? v0 ));
            }
            else { return null }
        }
        else if(( lower === 'rotate' || lower === 'rotatez' ) && n === 1 )
        {
            const u = args[ 0 ]![ 1 ].toLowerCase();
            const k = (
                { deg : 1, rad : DEG_PER_RAD, turn : 360, grad : 0.9 } as Record<string, number>
            )[ u ] ?? 0;

            if( !k && ( u !== '' || v0 !== 0 )){ return null }

            const rad = ( v0 * k ) / DEG_PER_RAD;
            const cs  = cos( rad );
            const sn  = sin( rad );
            mul( cs, sn, -sn, cs );
        }
        else { return null }
    }

    const sx = hypot( a, b );
    const sy = ( a * d - b * c ) < 0 ? -hypot( c, d ) : hypot( c, d );

    if( sx > 1e-6 && abs( sy ) > 1e-6 && abs( a * c + b * d ) / ( sx * abs( sy )) > 1e-2 )
    {
        return null;
    }

    return [
        tx,
        ty,
        sx,
        sy,
        sx > 1e-8 ? atan2( abs( b ) < 1e-12 ? 0 : b, abs( a ) < 1e-12 ? 0 : a ) * DEG_PER_RAD : 0
    ];
}

function buildIdentityTransformFns( template: ParsedTransformFn[]): ParsedTransformFn[]
{
    return template.map(([ fn, args ]): ParsedTransformFn =>
    {
        const lower   = fn.toLowerCase();
        const isScale = lower.startsWith( 'scale' );
        const isMat   = lower === 'matrix' && args.length === 6;
        const isMat3d = lower === 'matrix3d' && args.length === 16;

        return [
            fn,
            args.map(([ , unit ], j ): [ number, string ] => [
                isMat
                    ? ( j === 0 || j === 3 ? 1 : 0 )
                    : ( isMat3d ? ( j === 0 || j === 5 || j === 10 || j === 15 ? 1 : 0 ) : ( isScale ? 1 : 0 )),
                unit
            ])
        ];
    });
}

function interpolateCssTransform( fromTransform: string, toTransform: string, t: number ): string
{
    const snap  = (): string => ( t < 0.5 ? fromTransform : toTransform );
    let parsedA = parseCssTransform( fromTransform );
    let parsedB = parseCssTransform( toTransform );

    if( !parsedA || !parsedB ){ return snap() }

    if( /\bmatrix\(/i.test( fromTransform ) || /\bmatrix\(/i.test( toTransform ))
    {
        const pA = decompose2DTransformPose( parsedA );
        const pB = decompose2DTransformPose( parsedB );

        if( pA && pB )
        {
            const baseDeg = pA[ 2 ] <= 1e-8 ? pB[ 4 ] : pA[ 4 ];
            let deltaDeg  = ( pA[ 2 ] <= 1e-8 || pB[ 2 ] <= 1e-8 ) ? 0 : ( pB[ 4 ] - pA[ 4 ]);

            while( deltaDeg > 180 ){ deltaDeg -= 360 }

            while( deltaDeg <= -180 ){ deltaDeg += 360 }

            const rad = ( baseDeg + deltaDeg * t ) / DEG_PER_RAD;
            const sx  = pA[ 2 ] + ( pB[ 2 ] - pA[ 2 ]) * t;
            const sy  = pA[ 3 ] + ( pB[ 3 ] - pA[ 3 ]) * t;
            const cs  = cos( rad );
            const sn  = sin( rad );
            const r4  = ( v: number ): number => roundClean( v, 10000 );

            return `matrix(${ [
                r4( sx * cs ),
                r4( sx * sn ),
                r4( -sy * sn ),
                r4( sy * cs ),
                roundClean( pA[ 0 ] + ( pB[ 0 ] - pA[ 0 ]) * t ),
                roundClean( pA[ 1 ] + ( pB[ 1 ] - pA[ 1 ]) * t )
            ].join( ', ' ) })`;
        }
    }

    if( !parsedA.length && parsedB.length ){ parsedA = buildIdentityTransformFns( parsedB ) }
    else if( !parsedB.length && parsedA.length ){ parsedB = buildIdentityTransformFns( parsedA ) }

    if( !parsedA.length || parsedA.length !== parsedB.length ){ return snap() }

    const formattedFns: string[] = [];

    for( let i = 0; i < parsedA.length; i++ )
    {
        const [ nameA, argsA ] = parsedA[ i ]!;
        const [ nameB, argsB ] = parsedB[ i ]!;

        if( nameA.toLowerCase() !== nameB.toLowerCase() || argsA.length !== argsB.length ){ return snap() }

        const formattedArgs: string[] = [];

        for( let j = 0; j < argsA.length; j++ )
        {
            const [ numA, unitA ] = argsA[ j ]!;
            const [ numB, unitB ] = argsB[ j ]!;

            if( unitA !== unitB && !( numA === 0 && unitA === '' ) && !( numB === 0 && unitB === '' ))
            {
                return snap();
            }

            formattedArgs.push( `${ roundClean( numA + ( numB - numA ) * t ) }${ unitA || unitB }` );
        }

        formattedFns.push( `${ nameA }(${ formattedArgs.join( ', ' ) })` );
    }

    return formattedFns.join( ' ' );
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

function sortKeyframesIfNeeded( keyframes: readonly ReplayAnimationKeyframe[]): readonly ReplayAnimationKeyframe[]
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
        span <= 0 ? 1 : ( easedProgress - prevKf.offset ) / span
    ];
}

export function computeRecordingDuration( events: readonly ReplayEvent[]): number
{
    let maxDuration = 0;

    for( const ev of events )
    {
        const endTs = eventEndTs( ev );

        if( endTs > maxDuration ){ maxDuration = endTs }
    }

    return maxDuration;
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

    const sorted = sortKeyframesIfNeeded( animation.keyframes );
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

function createKeyframerCore( config?: Partial<KeyframeBudgetConfig> )
{
    const cfg: KeyframeBudgetConfig =
    {
        maxBoxDeltas             : config?.maxBoxDeltas ?? DEFAULT_KEYFRAME_MAX_BOX_DELTAS,
        maxViewportTurnoverRatio : config?.maxViewportTurnoverRatio ?? DEFAULT_KEYFRAME_MAX_TURNOVER_RATIO,
        maxActiveMs              : config?.maxActiveMs ?? DEFAULT_KEYFRAME_MAX_ACTIVE_MS,
        minCooldownMs            : config?.minCooldownMs ?? DEFAULT_KEYFRAME_MIN_COOLDOWN_MS,
        idleGapMs                : config?.idleGapMs ?? DEFAULT_KEYFRAME_IDLE_GAP_MS
    };

    let lastMutationTs!: number | null;
    let boxDeltas!: number;
    let activeMs!: number;
    let lastKeyframeTs!: number;
    const churnedIds = new Set<number>();

    const markEmitted = ( timestampMs: number ): void =>
    {
        boxDeltas      = 0;
        activeMs       = 0;
        lastMutationTs = null;
        lastKeyframeTs = timestampMs;
        churnedIds.clear();
    };
    markEmitted( 0 );

    const addGap = ( startTs: number ): void =>
    {
        if( lastMutationTs !== null )
        {
            const gap = startTs - lastMutationTs;

            if( gap > 0 && gap <= cfg.idleGapMs ){ activeMs += gap }
        }
    };

    return [
        cfg,
        ( event: ReplayEvent, activeBoxCount: number ): boolean =>
        {
            if( event.type === T_SNAP )
            {
                markEmitted( event.timestamp );

                return false;
            }

            if( event.type === T_PATCH )
            {
                const deltaCount = event.upserts.length + event.moves.length + event.removals.length;

                if( deltaCount === 0 ){ return false }

                boxDeltas += deltaCount;

                for( const item of event.upserts ){ churnedIds.add( item.id ) }

                for( const item of event.moves ){ churnedIds.add( item.id ) }

                for( const remId of event.removals ){ churnedIds.add( remId ) }

                addGap( event.timestamp );
                lastMutationTs = max( lastMutationTs ?? -Infinity, event.timestamp );
            }
            else if( event.type === T_ANIM )
            {
                boxDeltas += 1;
                churnedIds.add( event.targetId );

                const start = event.timestamp;
                const end   = eventEndTs( event );
                addGap( start );

                const effStart = lastMutationTs !== null ? max( start, lastMutationTs ) : start;

                if( end > effStart ){ activeMs += ( end - effStart ) }

                lastMutationTs = max( lastMutationTs ?? -Infinity, end );
            }
            else
            {
                return false;
            }

            return ( event.timestamp - lastKeyframeTs ) >= cfg.minCooldownMs
                && ( boxDeltas >= cfg.maxBoxDeltas
                    || ( activeBoxCount >= 4 && ( churnedIds.size / activeBoxCount ) >= cfg.maxViewportTurnoverRatio )
                    || activeMs >= cfg.maxActiveMs );
        },
        markEmitted
    ] as const;
}

export class AdaptiveKeyframer
{
    #c : ReturnType<typeof createKeyframerCore>;

    constructor( config?: Partial<KeyframeBudgetConfig> )
    {
        this.#c = createKeyframerCore( config );
    }

    get config(): Readonly<KeyframeBudgetConfig>
    {
        return this.#c[ 0 ];
    }

    recordEvent( event: ReplayEvent, activeBoxCount: number ): boolean
    {
        return this.#c[ 1 ]( event, activeBoxCount );
    }

    markKeyframeEmitted( timestampMs: number ): void
    {
        this.#c[ 2 ]( timestampMs );
    }

    reset(): void
    {
        this.#c[ 2 ]( 0 );
    }
}

export function buildKeyframeIndex( events: readonly ReplayEvent[]): number[]
{
    const indices: number[] = [];

    for( let i = 0; i < events.length; i++ )
    {
        if( events[ i ]?.type === T_SNAP ){ indices.push( i ) }
    }

    return indices;
}

export function findNearestKeyframeIndex(
    events: readonly ReplayEvent[],
    targetTimeMs: number,
    keyframeIndices?: readonly number[]
): number
{
    const indices  = keyframeIndices ?? buildKeyframeIndex( events );
    const firstIdx = indices[ 0 ];
    const firstEv  = firstIdx != null ? events[ firstIdx ] : undefined;

    if( firstIdx == null || !firstEv ){ return -1 }

    if( targetTimeMs < firstEv.timestamp ){ return firstIdx }

    let lo   = 0;
    let hi   = indices.length - 1;
    let best = firstIdx;

    while( lo <= hi )
    {
        const mid   = ( lo + hi ) >>> 1;
        const evIdx = indices[ mid ]!;
        const ev    = events[ evIdx ];

        if( ev && ev.timestamp <= targetTimeMs )
        {
            best = evIdx;
            lo   = mid + 1;
        }
        else
        {
            hi = mid - 1;
        }
    }

    return best;
}

export function cloneVisualBox( box: VisualBox ): VisualBox
{
    return { ...box };
}

export function cloneReplayEvent( ev: ReplayEvent, timestampOffset = 0 ): ReplayEvent
{
    const base = { ...ev, timestamp : max( 0, ev.timestamp - timestampOffset ) };

    if( base.type === T_SNAP )
    {
        base.boxes = base.boxes.map( cloneVisualBox );

        if( base.removals != null ){ base.removals = [ ...base.removals ] }
    }
    else if( base.type === T_PATCH )
    {
        base.upserts  = base.upserts.map( cloneVisualBox );
        base.moves    = base.moves.map(( move ) => ({ ...move }));
        base.removals = [ ...base.removals ];

        if( base.hiddenIds != null ){ base.hiddenIds = [ ...base.hiddenIds ] }

        if( base.shownIds != null ){ base.shownIds = [ ...base.shownIds ] }
    }
    else if( base.type === T_ANIM )
    {
        base.keyframes = base.keyframes.map(( kf ) => ({ ...kf }));
    }
    else if( base.type === T_HOVER )
    {
        base.hoveredIds = [ ...base.hoveredIds ];
    }
    else if( base.type === T_RESIZE && base.rootStyle != null )
    {
        base.rootStyle = cloneVisualStyleRecord( base.rootStyle );
    }
    else if( base.type === T_ERR && base.meta !== undefined )
    {
        base.meta = { ...base.meta };
    }

    return base;
}

export function insertReplayEventSorted( list: ReplayEvent[], event: ReplayEvent ): void
{
    const len = list.length;

    if( len === 0 || list[ len - 1 ]!.timestamp <= event.timestamp )
    {
        list.push( event );

        return;
    }

    let lo = 0;
    let hi = len;

    while( lo < hi )
    {
        const mid = ( lo + hi ) >>> 1;

        if( list[ mid ]!.timestamp <= event.timestamp ){ lo = mid + 1 }
        else { hi = mid }
    }

    list.splice( lo, 0, event );
}

function writableBox(
    boxes: Map<number, VisualBox>,
    id: number,
    box: VisualBox,
    owned?: Set<number>
): VisualBox
{
    if( !owned || owned.has( id )){ return box }

    const copy = cloneVisualBox( box );
    boxes.set( id, copy );
    owned.add( id );

    return copy;
}

function applyKeyframeGeometryToBox(
    box: VisualBox | undefined,
    kf: ReplayAnimationKeyframe,
    boxes?: Map<number, VisualBox>,
    owned?: Set<number>
): void
{
    if( !box ){ return }

    let target = box;

    for( const key of KF_NUM_KEYS )
    {
        const val = kf[ key ];

        if( val != null && !Object.is( target[ key ], val ))
        {
            if( boxes ){ target = writableBox( boxes, target.id, target, owned ) }

            target[ key ] = val;
        }
    }
}

function flushCompletedAnimationsUpTo(
    inFlightAnimations: ReplayAnimationEvent[],
    boxes: Map<number, VisualBox>,
    timestampMs: number,
    owned?: Set<number>
): void
{
    if( inFlightAnimations.length === 0 ){ return }

    const completed: Array<[ ReplayAnimationEvent, number ]> = [];

    retainInPlace( inFlightAnimations, ( anim ) =>
    {
        const endTs = eventEndTs( anim );

        if( endTs <= timestampMs )
        {
            completed.push([ anim, endTs ]);

            return false;
        }

        return true;
    });

    if( completed.length > 1 ){ completed.sort(( a, b ) => a[ 1 ] - b[ 1 ]) }

    for( const [ anim, endTs ] of completed )
    {
        applyKeyframeGeometryToBox( boxes.get( anim.targetId ), interpolateAnimationKeyframeAt( anim, endTs ), boxes, owned );
    }
}

function cancelAnimationsForTarget( inFlightAnimations: ReplayAnimationEvent[], targetId: number ): void
{
    if( inFlightAnimations.length > 0 )
    {
        retainInPlace( inFlightAnimations, ( anim ) => anim.targetId !== targetId );
    }
}

export function applyBoxMutationEvent(
    ev: ReplayEvent,
    boxes: Map<number, VisualBox>,
    inFlightAnimations: ReplayAnimationEvent[],
    owned?: Set<number>
): void
{
    if( ev.type === T_SNAP )
    {
        if( ev.preserveDormant )
        {
            for( const remId of ev.removals ?? [])
            {
                boxes.delete( remId );
                owned?.delete( remId );
                cancelAnimationsForTarget( inFlightAnimations, remId );
            }
        }
        else
        {
            boxes.clear();
            owned?.clear();
        }

        for( const box of ev.boxes )
        {
            boxes.set( box.id, cloneVisualBox( box ));
            owned?.add( box.id );
        }
    }
    else if( ev.type === T_PATCH )
    {
        for( const remId of ev.removals )
        {
            boxes.delete( remId );
            owned?.delete( remId );
            cancelAnimationsForTarget( inFlightAnimations, remId );
        }

        for( const hid of ev.hiddenIds ?? [])
        {
            const b = boxes.get( hid );

            if( b && b.hidden !== true ){ writableBox( boxes, hid, b, owned ).hidden = true }
        }

        for( const sid of ev.shownIds ?? [])
        {
            const b = boxes.get( sid );

            if( b && 'hidden' in b ){ delete writableBox( boxes, sid, b, owned ).hidden }
        }

        for( const upsert of ev.upserts )
        {
            boxes.set( upsert.id, cloneVisualBox( upsert ));
            owned?.add( upsert.id );
        }

        for( const move of ev.moves )
        {
            let existing = boxes.get( move.id );

            if( existing )
            {
                const src = move as unknown as Record<string, unknown>;

                for( const key of MOVE_KEYS )
                {
                    const nextVal = src[ key ];

                    if( nextVal != null && !Object.is(( existing as unknown as Record<string, unknown> )[ key ], nextVal ))
                    {
                        existing = writableBox( boxes, move.id, existing, owned );
                        ( existing as unknown as Record<string, unknown> )[ key ] = nextVal;
                    }
                }
            }
        }
    }
    else if( ev.type === T_INPUT )
    {
        let existing = boxes.get( ev.targetId );

        if( existing )
        {
            const tag = existing.tag.toLowerCase();

            // A contenteditable host reports its whole document as value; its rendered text arrives through patches
            if( ev.value != null && ( tag === 'input' || tag === 'textarea' || tag === 'select' ) && existing.value !== ev.value )
            {
                existing       = writableBox( boxes, ev.targetId, existing, owned );
                existing.value = ev.value;
            }

            if( ev.checked != null && existing.checked !== ev.checked )
            {
                existing         = writableBox( boxes, ev.targetId, existing, owned );
                existing.checked = ev.checked;
            }
        }
    }
    else if( ev.type === T_SCROLL && ev.targetId != null )
    {
        let existing = boxes.get( ev.targetId );

        if( existing && ( existing.scrollLeft !== ev.scrollX || existing.scrollTop !== ev.scrollY ))
        {
            existing            = writableBox( boxes, ev.targetId, existing, owned );
            existing.scrollLeft = ev.scrollX;
            existing.scrollTop  = ev.scrollY;
        }
    }
}

function makeStageState( snap?: ReplaySnapshotEvent | null ): FoldedViewportState
{
    return {
        viewportW        : snap?.viewportW ?? 0,
        viewportH        : snap?.viewportH ?? 0,
        scrollX          : snap?.scrollX ?? 0,
        scrollY          : snap?.scrollY ?? 0,
        background       : snap?.background ?? '',
        ...( snap?.fonts ? { fonts : snap.fonts } : {}),
        boxes            : new Map<number, VisualBox>(),
        hoveredIds       : [],
        pointerX         : null,
        pointerY         : null,
        activeAnimations : [],
        activeErrors     : [],
        activeFlaws      : []
    };
}

function cloneFoldedStateView( state: FoldedViewportState ): FoldedViewportState
{
    return {
        ...state,
        boxes            : new Map( state.boxes ),
        hoveredIds       : [ ...state.hoveredIds ],
        activeAnimations : [ ...state.activeAnimations ],
        activeErrors     : [ ...state.activeErrors ],
        activeFlaws      : [ ...state.activeFlaws ]
    };
}

function stepStageEvent(
    state: FoldedViewportState,
    ev: ReplayEvent,
    bannerTargetMs: number | null,
    requireAnimTarget: boolean,
    owned?: Set<number>
): void
{
    const anims = state.activeAnimations;

    if( ev.type === T_SNAP )
    {
        state.viewportW  = ev.viewportW;
        state.viewportH  = ev.viewportH;
        state.scrollX    = ev.scrollX;
        state.scrollY    = ev.scrollY;
        state.background = ev.background;

        if( ev.fonts ){ state.fonts = ev.fonts }

        applyBoxMutationEvent( ev, state.boxes, anims, owned );

        if( requireAnimTarget )
        {
            retainInPlace( anims, ( anim ) => state.boxes.has( anim.targetId ));

            if( state.hoveredIds.length > 0 )
            {
                state.hoveredIds = state.hoveredIds.filter(( id ) => state.boxes.has( id ));
            }
        }
    }
    else if( ev.type === T_SCROLL && ev.targetId == null )
    {
        state.scrollX = ev.scrollX;
        state.scrollY = ev.scrollY;
    }
    else if( ev.type === T_RESIZE )
    {
        state.viewportW = ev.viewportW;
        state.viewportH = ev.viewportH;
    }
    else if( ev.type === T_ANIM )
    {
        if( ev.duration > 0 ){ anims.push( ev ) }
        else { applyKeyframeGeometryToBox( state.boxes.get( ev.targetId ), interpolateAnimationKeyframeAt( ev, ev.timestamp ), state.boxes, owned ) }
    }
    else if( ev.type === T_PTR || ev.type === T_CLICK )
    {
        state.pointerX = ev.x;
        state.pointerY = ev.y;
    }
    else if( ev.type === T_HOVER )
    {
        state.hoveredIds = [ ...ev.hoveredIds ];
    }
    else if( ev.type === T_FLAW || ev.type === T_ERR )
    {
        if( bannerTargetMs === null || isBannerActiveAt( ev.timestamp, bannerTargetMs ))
        {
            ( ev.type === T_FLAW ? state.activeFlaws : state.activeErrors ).push( ev as never );
        }
    }
    else
    {
        applyBoxMutationEvent( ev, state.boxes, anims, owned );

        if( ev.type === T_PATCH && ev.removals.length > 0 && state.hoveredIds.length > 0 )
        {
            const remSet     = new Set( ev.removals );
            state.hoveredIds = state.hoveredIds.filter(( id ) => !remSet.has( id ));
        }
    }
}

function advanceFoldedState(
    state: FoldedViewportState,
    events: readonly ReplayEvent[],
    startIdx: number,
    targetTimeMs: number,
    owned?: Set<number>
): number
{
    const anims = state.activeAnimations;
    let idx     = startIdx;

    retainInPlace( state.activeFlaws, ( ev ) => isBannerActiveAt( ev.timestamp, targetTimeMs ));
    retainInPlace( state.activeErrors, ( ev ) => isBannerActiveAt( ev.timestamp, targetTimeMs ));

    while( idx < events.length )
    {
        const ev = events[ idx ]!;

        if( ev.timestamp > targetTimeMs ){ break }

        flushCompletedAnimationsUpTo( anims, state.boxes, ev.timestamp, owned );
        stepStageEvent( state, ev, targetTimeMs, true, owned );
        idx += 1;
    }

    flushCompletedAnimationsUpTo( anims, state.boxes, targetTimeMs, owned );

    retainInPlace( anims, ( anim ) =>
    {
        if( targetTimeMs >= anim.timestamp + anim.duration ){ return false }

        applyKeyframeGeometryToBox(
            state.boxes.get( anim.targetId ),
            interpolateAnimationKeyframeAt( anim, targetTimeMs ),
            state.boxes,
            owned
        );

        return true;
    });

    return idx;
}

function seedFoldedState(
    anchorSnapshot: ReplaySnapshotEvent | null,
    events: readonly ReplayEvent[],
    targetTimeMs: number,
    rawStartIndex?: number,
    cp?: CheckpointTuple
): [ FoldedViewportState, number ]
{
    const state = makeStageState( anchorSnapshot );
    const anims = state.activeAnimations;
    let start   = rawStartIndex ?? 0;

    if( rawStartIndex == null && anchorSnapshot !== null )
    {
        const foundIdx = events.indexOf( anchorSnapshot );

        if( foundIdx >= 0 ){ start = foundIdx + 1 }
    }

    start = max( 0, start );

    const stepAt = ( ev: ReplayEvent, bannerMs: number | null, reqTarget: boolean ): void =>
    {
        flushCompletedAnimationsUpTo( anims, state.boxes, ev.timestamp );
        stepStageEvent( state, ev, bannerMs, reqTarget );
    };

    if( cp != null )
    {
        for( const carried of cp[ 6 ] ?? []){ state.boxes.set( carried.id, cloneVisualBox( carried )) }

        if( anchorSnapshot ){ applyBoxMutationEvent( anchorSnapshot, state.boxes, anims ) }

        state.pointerX     = cp[ 0 ];
        state.pointerY     = cp[ 1 ];
        state.hoveredIds   = [ ...cp[ 2 ] ];
        state.activeFlaws  = cp[ 4 ].filter(( ev ) => isBannerActiveAt( ev.timestamp, targetTimeMs ));
        state.activeErrors = cp[ 5 ].filter(( ev ) => isBannerActiveAt( ev.timestamp, targetTimeMs ));
        anims.push( ...cp[ 3 ]);
    }
    else
    {
        const limit = min( start, events.length );

        for( let i = 0; i < limit; i++ )
        {
            const ev = events[ i ]!;

            if( ev.timestamp > targetTimeMs ){ break }

            if( ev !== anchorSnapshot ){ stepAt( ev, targetTimeMs, false ) }
        }

        if( anchorSnapshot ){ stepAt( anchorSnapshot, null, true ) }
    }

    const nextIdx = advanceFoldedState( state, events, start, targetTimeMs );

    return [ state, nextIdx ];
}

// Pointer samples are throttled. A short gap is one move; a longer gap is the pointer resting, so it must not drift.
function glidePointer(
    state: FoldedViewportState,
    events: readonly ReplayEvent[],
    fromIdx: number,
    targetTimeMs: number,
    sorted: boolean
): void
{
    if( !isFin( targetTimeMs ) || state.pointerX === null || state.pointerY === null ){ return }

    let prevT      = -Infinity;
    let prevX      = state.pointerX;
    let prevY      = state.pointerY;
    let nextT      = Infinity;
    let nextX      = 0;
    let nextY      = 0;
    let foundNext  = false;
    const takePrev = ( ev: ReplayEvent ): void =>
    {
        if(( ev.type === T_PTR || ev.type === T_CLICK ) && ev.timestamp >= prevT && ev.timestamp <= targetTimeMs )
        {
            prevT = ev.timestamp;
            prevX = ev.x;
            prevY = ev.y;
        }
    };
    const takeNext = ( ev: ReplayEvent ): boolean =>
    {
        if(( ev.type !== T_PTR && ev.type !== T_CLICK ) || ev.timestamp <= targetTimeMs || ev.timestamp >= nextT ){ return false }

        nextT     = ev.timestamp;
        nextX     = ev.x;
        nextY     = ev.y;
        foundNext = true;

        return true;
    };

    if( sorted )
    {
        for( let i = fromIdx - 1; i >= 0; i-- )
        {
            const ev = events[ i ]!;

            if( ev.type === T_PTR || ev.type === T_CLICK )
            {
                takePrev( ev );

                break;
            }
        }

        for( let i = fromIdx; i < events.length; i++ )
        {
            const ev = events[ i ]!;

            if( ev.timestamp - targetTimeMs > POINTER_GLIDE_MAX_MS ){ break }

            if( takeNext( ev )){ break }
        }
    }
    else
    {
        for( const ev of events )
        {
            takePrev( ev );
            takeNext( ev );
        }
    }

    const span = nextT - prevT;

    if( !foundNext || prevT === -Infinity || span <= 0 || span > POINTER_GLIDE_MAX_MS || targetTimeMs <= prevT ){ return }

    const u        = ( targetTimeMs - prevT ) / span;
    state.pointerX = prevX + ( nextX - prevX ) * u;
    state.pointerY = prevY + ( nextY - prevY ) * u;
}

function foldEventsCore(
    anchorSnapshot: ReplaySnapshotEvent | null,
    events: readonly ReplayEvent[],
    targetTimeMs: number,
    rawStartIndex?: number,
    cp?: CheckpointTuple
): FoldedViewportState
{
    const [ state, nextIdx ] = seedFoldedState( anchorSnapshot, events, targetTimeMs, rawStartIndex, cp );
    const view               = cloneFoldedStateView( state );
    glidePointer( view, events, nextIdx, targetTimeMs, false );

    return view;
}

export function foldEventsToState(
    anchorSnapshot: ReplaySnapshotEvent | null,
    events: readonly ReplayEvent[],
    targetTimeMs: number,
    options?: FoldEventsOptions
): FoldedViewportState
{
    return foldEventsCore( anchorSnapshot, events, targetTimeMs, options?.startIndex );
}

function createStateFolderCore( events: readonly ReplayEvent[])
{
    const kfIndices   = buildKeyframeIndex( events );
    const checkpoints = new Map<number, CheckpointTuple>();
    let streamSorted  = true;

    for( let i = 1; i < events.length; i++ )
    {
        if( events[ i ]!.timestamp < events[ i - 1 ]!.timestamp )
        {
            streamSorted = false;
            break;
        }
    }

    if( kfIndices.length > 0 )
    {
        const lastKfIdx = kfIndices[ kfIndices.length - 1 ]!;
        const state     = makeStageState();
        const anims     = state.activeAnimations;
        let kfCursor    = 0;
        let maxSeenTs   = -Infinity;
        let isMonotonic = true;

        for( let i = 0; i <= lastKfIdx; i++ )
        {
            const ev = events[ i ]!;

            if( ev.timestamp < maxSeenTs ){ isMonotonic = false }
            else { maxSeenTs = ev.timestamp }

            if( isMonotonic ){ flushCompletedAnimationsUpTo( anims, state.boxes, ev.timestamp ) }

            stepStageEvent( state, ev, null, false );

            if( i === kfIndices[ kfCursor ])
            {
                const anchor   = ev as ReplaySnapshotEvent;
                const anchorTs = anchor.timestamp;

                if( isMonotonic )
                {
                    retainInPlace( anims, ( anim ) => eventEndTs( anim ) > anchorTs && state.boxes.has( anim.targetId ));
                    retainInPlace( state.activeFlaws, ( flaw ) => flaw.timestamp + BANNER_MS >= anchorTs );
                    retainInPlace( state.activeErrors, ( err ) => err.timestamp + BANNER_MS >= anchorTs );

                    if( state.hoveredIds.length > 0 )
                    {
                        state.hoveredIds = state.hoveredIds.filter(( id ) => state.boxes.has( id ));
                    }

                    let carried: VisualBox[] | undefined;

                    if( anchor.preserveDormant )
                    {
                        const anchorIds = new Set<number>( anchor.boxes.map(( box ) => box.id ));
                        const dormant   = [] as VisualBox[];

                        for( const [ id, box ] of state.boxes )
                        {
                            if( !anchorIds.has( id )){ dormant.push( cloneVisualBox( box )) }
                        }

                        if( dormant.length > 0 ){ carried = dormant }
                    }

                    checkpoints.set( i, [
                        state.pointerX,
                        state.pointerY,
                        [ ...state.hoveredIds ],
                        [ ...anims ],
                        [ ...state.activeFlaws ],
                        [ ...state.activeErrors ],
                        carried
                    ]);
                }

                kfCursor += 1;
            }
        }
    }

    const nearest  = ( targetTimeMs: number ): number => findNearestKeyframeIndex( events, targetTimeMs, kfIndices );
    let curState   : FoldedViewportState | null = null;
    let curKfIdx   = -2;
    let curNextIdx = 0;
    let curTimeMs  = -Infinity;

    return [
        kfIndices,
        nearest,
        ( targetTimeMs: number ): FoldedViewportState =>
        {
            const kfIdx  = nearest( targetTimeMs );
            const anchor = kfIdx >= 0 ? ( events[ kfIdx ] as ReplaySnapshotEvent ) : null;
            const cp     = kfIdx >= 0 && ( kfIdx === 0 || ( anchor !== null && targetTimeMs >= anchor.timestamp ))
                ? checkpoints.get( kfIdx )
                : undefined;

            if( !streamSorted || !isFin( targetTimeMs ) || ( kfIdx >= 0 && cp === undefined ))
            {
                return foldEventsCore( anchor, events, targetTimeMs, kfIdx >= 0 ? kfIdx + 1 : 0, cp );
            }

            const viewAt = ( idx: number ): FoldedViewportState =>
            {
                const view = cloneFoldedStateView( curState! );
                glidePointer( view, events, idx, targetTimeMs, streamSorted );

                return view;
            };

            if( curState !== null && kfIdx === curKfIdx && targetTimeMs >= curTimeMs )
            {
                curNextIdx = advanceFoldedState( curState, events, curNextIdx, targetTimeMs, new Set<number>());
                curTimeMs  = targetTimeMs;

                return viewAt( curNextIdx );
            }

            [ curState, curNextIdx ] = seedFoldedState( anchor, events, targetTimeMs, kfIdx >= 0 ? kfIdx + 1 : 0, cp );
            curKfIdx                 = kfIdx;
            curTimeMs                = targetTimeMs;

            return viewAt( curNextIdx );
        }
    ] as const;
}

export class StateFolder
{
    #c : ReturnType<typeof createStateFolderCore>;

    constructor( events: readonly ReplayEvent[])
    {
        this.#c = createStateFolderCore( events );
    }

    get keyframeIndices(): readonly number[]
    {
        return this.#c[ 0 ];
    }

    findNearestKeyframeIndex( targetTimeMs: number ): number
    {
        return this.#c[ 1 ]( targetTimeMs );
    }

    seek( targetTimeMs: number ): FoldedViewportState
    {
        return this.#c[ 2 ]( targetTimeMs );
    }
}

export function sliceAnimationAtCutoff( animation: ReplayAnimationEvent, cutoffMs: number ): ReplayAnimationEvent
{
    if( cutoffMs <= animation.timestamp )
    {
        return cloneReplayEvent( animation, 0 ) as ReplayAnimationEvent;
    }

    const endTs             = eventEndTs( animation );
    const remainingDuration = max( 0, endTs - cutoffMs );

    if( animation.periodMs != null && animation.periodMs > 0 )
    {
        const cloned     = cloneReplayEvent( animation, 0 ) as ReplayAnimationEvent;
        const cycleSpan  = animation.alternate ? animation.periodMs * 2 : animation.periodMs;
        const rawPhase   = (( animation.phaseOffsetMs ?? 0 ) + ( min( endTs, cutoffMs ) - animation.timestamp )) % cycleSpan;
        const nextPhase  = roundClean( rawPhase < 0 ? rawPhase + cycleSpan : rawPhase );
        cloned.timestamp = cutoffMs;
        cloned.duration  = remainingDuration;

        if( nextPhase > 0 && abs( nextPhase - cycleSpan ) >= 1e-6 ){ cloned.phaseOffsetMs = nextPhase }
        else { delete cloned.phaseOffsetMs }

        return cloned;
    }

    const rawProgress = animation.duration <= 0 ? 1 : clamp01(( cutoffMs - animation.timestamp ) / animation.duration );
    const normEasing  = ( animation.easing || 'linear' ).trim().toLowerCase();
    const sorted      = sortKeyframesIfNeeded( animation.keyframes );

    if( normEasing !== 'linear' && normEasing !== 'step-end' && rawProgress > 0 )
    {
        if( rawProgress < 1 && remainingDuration > 0 && sorted.length > 0 )
        {
            const sampledKfs: ReplayAnimationKeyframe[] = [];

            for( let i = 0; i <= 8; i++ )
            {
                const s = i / 8;
                sampledKfs.push({
                    ...interpolateAnimationKeyframeAt( animation, cutoffMs + remainingDuration * s ),
                    offset : s
                });
            }

            return {
                ...animation,
                timestamp : cutoffMs,
                duration  : remainingDuration,
                easing    : 'linear',
                keyframes : sampledKfs
            };
        }
    }

    const easedProgress = evaluateCssEasing( animation.easing, rawProgress );
    const slicedKfs: ReplayAnimationKeyframe[] =
    [
        { ...interpolateAnimationKeyframeAt( animation, cutoffMs ), offset : 0 }
    ];

    if( easedProgress < 1 )
    {
        const denom = 1 - easedProgress;

        for( const kf of sorted )
        {
            if( kf.offset > easedProgress )
            {
                slicedKfs.push({
                    ...kf,
                    offset : roundClean( min( 1, ( kf.offset - easedProgress ) / denom ), 10000 )
                });
            }
        }
    }

    if( slicedKfs.length === 1 && sorted.length > 0 )
    {
        slicedKfs.push({ ...sorted[ sorted.length - 1 ]!, offset : 1 });
    }

    return {
        ...animation,
        timestamp : cutoffMs,
        duration  : remainingDuration,
        easing    : ( rawProgress >= 1 && normEasing !== 'linear' ) ? 'linear' : animation.easing,
        keyframes : slicedKfs
    };
}

function measureTransitiveStyles(
    styles: Record<number, VisualStyleRecord>,
    seedIds: Iterable<number>,
    prunedOut?: Record<number, VisualStyleRecord>
): [ number, number ]
{
    const expanded = expandTransitiveStyleIds( styles, seedIds );
    let bytes      = 0;

    for( const id of expanded )
    {
        const record = styles[ id ];

        if( record != null )
        {
            const target = prunedOut
                ? ( prunedOut[ id ] = cloneVisualStyleRecord( record ))
                : record;
            bytes += estimateCompactStyleBytes( target );
        }
    }

    return [ expanded.size, bytes ];
}

export function pickReferencedStyles(
    styles: Record<number, VisualStyleRecord>,
    events: readonly ReplayEvent[]
): Record<number, VisualStyleRecord>
{
    const pruned: Record<number, VisualStyleRecord> = {};
    measureTransitiveStyles( styles, collectEventStyleRefs( events ), pruned );

    return pruned;
}

function buildReplayStats(
    context: RingBufferExportContext,
    offsetMs: number,
    rootStyle: VisualStyleRecord | undefined,
    totalDomNodes: number,
    capturedBoxes: number,
    skippedNodes: number,
    uniqueStyles: number,
    styleBytes: number,
    eventCount: number,
    errorCount: number,
    eventsBytes: number
): ReplayStats
{
    const rootBytes     = rootStyle != null ? estimateCompactStyleBytes( rootStyle ) : 0;
    const envelopeBytes = 68
        + ( context.sessionId != null ? 9 + context.sessionId.length : 0 )
        + ( context.frameNumber != null ? 7 : 0 )
        + ( offsetMs > 0 ? 11 : 0 )
        + ( uniqueStyles > 0 ? 13 : 0 )
        + ( eventCount > 1 ? eventCount - 1 : 0 )
        + ( rootBytes > 10 ? 3 + rootBytes : 0 );

    return {
        totalDomNodes  : totalDomNodes,
        capturedBoxes  : capturedBoxes,
        skippedNodes   : skippedNodes,
        uniqueStyles   : uniqueStyles,
        eventCount     : eventCount,
        errorCount     : errorCount,
        estimatedBytes : envelopeBytes + styleBytes + eventsBytes
    };
}

function adjustRefCount( map: Map<number, number>, id: number, delta: 1 | -1 ): boolean
{
    const prev = map.get( id ) ?? 0;
    const next = prev + delta;

    if( next > 0 )
    {
        map.set( id, next );

        return prev === 0;
    }

    return prev > 0 && map.delete( id );
}

export function buildSnapshotFromFolded(
    folded: FoldedViewportState,
    timestamp: number,
    totalDomNodes: number,
    skippedNodes: number,
    base?: ReplaySnapshotEvent
): ReplaySnapshotEvent
{
    const fonts = folded.fonts ?? base?.fonts;

    return {
        type          : T_SNAP,
        timestamp     : timestamp,
        viewportW     : folded.viewportW,
        viewportH     : folded.viewportH,
        scrollX       : folded.scrollX,
        scrollY       : folded.scrollY,
        background    : folded.background,
        boxes         : Array.from( folded.boxes.values(), cloneVisualBox ),
        totalDomNodes : totalDomNodes,
        skippedNodes  : skippedNodes,
        ...( fonts ? { fonts : fonts } : {})
    };
}

function createRingBufferCore( rawWindowMs: number )
{
    const windowMs      = max( 1, rawWindowMs );
    const eventBytes    = new WeakMap<ReplayEvent, number>();
    const boxRefs       = new Map<number, number>();
    const styleRefs     = new Map<number, number>();

    let anchor!: ReplaySnapshotEvent | null;
    let events!: ReplayEvent[];
    let cachedStyles!: CachedStyleTuple | null;
    let anchorBytes!: number;
    let eventsByteSum!: number;
    let errorCount!: number;
    let latestDomNodes!: number;
    let latestSkipped!: number;
    let latestSnapTs!: number;
    let styleRefsVer!: number;
    let latestTs!: number;
    // Source timestamps of the clip-start pointer [0] and hover [1] state; its synthetic events sit at the anchor time
    let carriedSrc!: [ number, number ];

    const getCount  = (): number => ( anchor !== null ? 1 : 0 ) + events.length;
    const getOffset = (): number => anchor !== null ? anchor.timestamp : ( events[ 0 ]?.timestamp ?? 0 );

    const clear = (): void =>
    {
        anchor         = null;
        anchorBytes    = 0;
        events         = [];
        eventsByteSum  = 0;
        errorCount     = 0;
        latestDomNodes = 0;
        latestSkipped  = 0;
        latestSnapTs   = -Infinity;
        boxRefs.clear();
        styleRefs.clear();
        styleRefsVer   = 0;
        latestTs       = 0;
        cachedStyles   = null;
        carriedSrc     = [ -Infinity, -Infinity ];
    };
    clear();

    const adjustBoxRef = ( box: VisualBox, delta: 1 | -1 ): void =>
    {
        adjustRefCount( boxRefs, box.id, delta );

        if( adjustRefCount( styleRefs, box.styleId, delta )){ styleRefsVer += 1 }

        if( box.hoverStyleId != null && adjustRefCount( styleRefs, box.hoverStyleId, delta )){ styleRefsVer += 1 }
    };

    const setAnchor = ( nextAnchor: ReplaySnapshotEvent | null ): void =>
    {
        for( const box of anchor?.boxes ?? []){ adjustBoxRef( box, -1 ) }

        anchor      = nextAnchor;
        anchorBytes = nextAnchor !== null ? estimateCompactEventBytes( nextAnchor ) : 0;

        for( const box of nextAnchor?.boxes ?? []){ adjustBoxRef( box, 1 ) }
    };

    const adjustQueued = ( ev: ReplayEvent, delta: 1 | -1 ): void =>
    {
        let sz = eventBytes.get( ev );

        if( sz == null )
        {
            sz = estimateCompactEventBytes( ev );
            eventBytes.set( ev, sz );
        }

        eventsByteSum = max( 0, eventsByteSum + delta * sz );

        if( ev.type === T_ERR )
        {
            errorCount = max( 0, errorCount + delta );
        }
        else if( ev.type === T_SNAP || ev.type === T_PATCH )
        {
            for( const box of ( ev.type === T_SNAP ? ev.boxes : ev.upserts )){ adjustBoxRef( box, delta ) }
        }
    };

    const insertOne = ( rawEvent: ReplayEvent ): void =>
    {
        let cloned  = cloneReplayEvent( rawEvent, 0 );
        const endTs = eventEndTs( cloned );

        if( endTs > latestTs ){ latestTs = endTs }

        if( cloned.type === T_SNAP && cloned.timestamp >= latestSnapTs && ( anchor === null || cloned.timestamp > anchor.timestamp ))
        {
            latestSnapTs   = cloned.timestamp;
            latestDomNodes = cloned.totalDomNodes;
            latestSkipped  = cloned.skippedNodes;
        }

        if( anchor === null && cloned.type === T_SNAP && cloned.timestamp <= ( events[ 0 ]?.timestamp ?? Infinity ))
        {
            setAnchor( cloned );

            return;
        }

        if( anchor !== null && cloned.timestamp <= anchor.timestamp )
        {
            if( cloned.type === T_ANIM && endTs > anchor.timestamp )
            {
                const sliced = sliceAnimationAtCutoff( cloned, anchor.timestamp );
                applyKeyframeGeometryToBox(
                    anchor.boxes.find(( b ) => b.id === sliced.targetId ),
                    interpolateAnimationKeyframeAt( cloned, anchor.timestamp )
                );
                insertReplayEventSorted( events, sliced );
                adjustQueued( sliced, 1 );

                return;
            }

            if( cloned.type === T_ERR || cloned.type === T_FLAW )
            {
                if( cloned.timestamp < latestTs - windowMs ){ return }

                cloned.timestamp = anchor.timestamp;
                insertReplayEventSorted( events, cloned );
                adjustQueued( cloned, 1 );

                return;
            }

            if( cloned.type === T_CLICK ){ cloned = { type : T_PTR, timestamp : cloned.timestamp, x : cloned.x, y : cloned.y } }

            const slot = cloned.type === T_PTR ? 0 : ( cloned.type === T_HOVER ? 1 : -1 );

            if( slot === -1 )
            {
                setAnchor( buildSnapshotFromFolded(
                    foldEventsToState( anchor, [ cloned ], anchor.timestamp ),
                    anchor.timestamp,
                    anchor.totalDomNodes,
                    anchor.skippedNodes,
                    anchor
                ));

                return;
            }

            if( cloned.timestamp < carriedSrc[ slot ]){ return }

            carriedSrc[ slot ] = cloned.timestamp;
            cloned.timestamp   = anchor.timestamp;
            const at           = events.findIndex(( ev ) => ev.type === cloned.type && ev.timestamp <= cloned.timestamp );

            if( at >= 0 ){ adjustQueued( events.splice( at, 1 )[ 0 ]!, -1 ) }
        }

        insertReplayEventSorted( events, cloned );
        adjustQueued( cloned, 1 );
    };

    const carryInteraction = (
        cutoffMs: number,
        hoveredIds: readonly number[],
        pointerX: number | null,
        pointerY: number | null
    ): ReplayEvent[] =>
    {
        const carried: ReplayEvent[] = [];

        if( hoveredIds.length > 0 )
        {
            carried.push({ type : T_HOVER, timestamp : cutoffMs, targetId : hoveredIds[ 0 ] ?? null, hoveredIds : [ ...hoveredIds ] });
        }

        if( pointerX !== null && pointerY !== null )
        {
            carried.push({ type : T_PTR, timestamp : cutoffMs, x : pointerX, y : pointerY });
        }

        for( const ev of carried ){ adjustQueued( ev, 1 ) }

        return carried;
    };

    const pushMany = ( incoming: readonly ReplayEvent[]): void =>
    {
        if( incoming.length === 0 ){ return }

        for( const ev of incoming ){ insertOne( ev ) }

        const cutoffMs = latestTs - windowMs;

        if( anchor === null || cutoffMs <= anchor.timestamp ){ return }

        let splitIdx      = 0;
        let hasMutation   = false;
        let domNodes      = anchor.totalDomNodes;
        let skipped       = anchor.skippedNodes;
        let ptrX          = null as number | null;
        let ptrY          = null as number | null;
        let hoverIds      = [] as readonly number[];

        while( splitIdx < events.length && events[ splitIdx ]!.timestamp <= cutoffMs )
        {
            const ev   = events[ splitIdx ]!;
            const real = ev.timestamp > anchor.timestamp;

            if( ev.type === T_PTR || ev.type === T_CLICK )
            {
                ptrX = ev.x;
                ptrY = ev.y;

                if( real ){ carriedSrc[ 0 ] = ev.timestamp }
            }
            else if( ev.type === T_HOVER )
            {
                hoverIds = ev.hoveredIds;

                if( real ){ carriedSrc[ 1 ] = ev.timestamp }
            }
            else if( ev.type !== T_FLAW && ev.type !== T_ERR ){ hasMutation = true }

            if( ev.type === T_SNAP )
            {
                domNodes = ev.totalDomNodes;
                skipped  = ev.skippedNodes;
            }

            adjustQueued( ev, -1 );
            splitIdx += 1;
        }

        if( !hasMutation )
        {
            if( splitIdx > 0 ){ events.splice( 0, splitIdx, ...carryInteraction( cutoffMs, hoverIds, ptrX, ptrY )) }

            anchor.timestamp = cutoffMs;
        }
        else
        {
            const folded    = foldEventsToState( anchor, events.slice( 0, splitIdx ), cutoffMs );
            const preserved = carryInteraction( cutoffMs, folded.hoveredIds, folded.pointerX, folded.pointerY );

            for( const activeAnim of folded.activeAnimations )
            {
                const next = activeAnim.timestamp < cutoffMs
                    ? sliceAnimationAtCutoff( activeAnim, cutoffMs )
                    : ( cloneReplayEvent( activeAnim, 0 ) as ReplayAnimationEvent );

                adjustQueued( next, 1 );
                preserved.push( next );
            }

            setAnchor( buildSnapshotFromFolded( folded, cutoffMs, domNodes, skipped ));
            events = preserved.length > 0 ? [ ...preserved, ...events.slice( splitIdx ) ] : events.slice( splitIdx );
        }

        if( events.length === 0 )
        {
            eventsByteSum = 0;
            errorCount    = 0;
        }
    };

    const clipRootStyle = ( context: RingBufferExportContext, offset: number ): VisualStyleRecord | undefined =>
        context.rootStyleAt?.( offset ) ?? context.rootStyle;

    const exportDecoded = ( context: RingBufferExportContext ): DecodedReplayFrame =>
    {
        const offset        = getOffset();
        const rootStyle     = clipRootStyle( context, offset );
        const rawEvents     = anchor !== null ? [ anchor, ...events ] : events;
        const rebasedEvents = rawEvents.map(( ev ) => cloneReplayEvent( ev, offset ));

        const retainedBoxIds = new Set<number>();
        let errCnt           = 0;
        let domNodes         = 0;
        let skipped          = 0;
        let evBytes          = 0;

        for( const ev of rebasedEvents )
        {
            evBytes += estimateCompactEventBytes( ev );

            if( ev.type === T_SNAP || ev.type === T_PATCH )
            {
                if( ev.type === T_SNAP )
                {
                    domNodes = ev.totalDomNodes;
                    skipped  = ev.skippedNodes;
                }

                for( const box of ( ev.type === T_SNAP ? ev.boxes : ev.upserts )){ retainedBoxIds.add( box.id ) }
            }
            else if( ev.type === T_ERR )
            {
                errCnt += 1;
            }
        }

        const prunedStyles: Record<number, VisualStyleRecord> = {};
        const [ uniqueStyles, stylesBytes ] = measureTransitiveStyles(
            context.styles,
            collectEventStyleRefs( rebasedEvents ),
            prunedStyles
        );

        const decoded: DecodedReplayFrame =
        {
            version   : REPLAY_PROTOCOL_VERSION,
            createdAt : context.createdAt ?? Date.now(),
            duration  : computeRecordingDuration( rebasedEvents ),
            styles    : prunedStyles,
            events    : rebasedEvents,
            stats     : buildReplayStats(
                context,
                offset,
                rootStyle,
                domNodes,
                retainedBoxIds.size,
                skipped,
                uniqueStyles,
                stylesBytes,
                rebasedEvents.length,
                errCnt,
                evBytes
            ),
            mode            : REPLAY_CAPTURE_MODE.RING_BUFFER,
            sessionOffsetMs : offset,
            ...( rootStyle && objKeys( rootStyle ).length > 0 ? { rootStyle : { ...rootStyle } } : {}),
            ...( context.sessionId != null ? { sessionId : context.sessionId } : {}),
            ...( context.frameNumber != null ? { frameNumber : context.frameNumber } : {})
        };

        return decoded;
    };

    return [
        windowMs,
        getCount,
        getOffset,
        clear,
        pushMany,
        ( context: RingBufferExportContext & { styleCacheVersion? : number }): ReplayStats =>
        {
            const styleVer   = context.styleCacheVersion;
            const styleCount = styleVer != null ? -1 : objKeys( context.styles ).length;

            if(
                cachedStyles === null ||
                cachedStyles[ 0 ] !== styleVer ||
                cachedStyles[ 1 ] !== styleCount ||
                cachedStyles[ 2 ] !== styleRefsVer
            )
            {
                const [ unique, bytes ] = measureTransitiveStyles( context.styles, styleRefs.keys());
                cachedStyles            = [ styleVer, styleCount, styleRefsVer, unique, bytes ];
            }

            const offset = getOffset();

            return buildReplayStats(
                context,
                offset,
                clipRootStyle( context, offset ),
                latestDomNodes,
                boxRefs.size,
                latestSkipped,
                cachedStyles[ 3 ],
                cachedStyles[ 4 ],
                getCount(),
                errorCount,
                anchorBytes + eventsByteSum
            );
        },
        exportDecoded
    ] as const;
}

export class RollingRingBuffer
{
    #c : ReturnType<typeof createRingBufferCore>;

    constructor( ringBufferMs = DEFAULT_RING_BUFFER_MS )
    {
        this.#c = createRingBufferCore( ringBufferMs );
    }

    get ringBufferMs(): number
    {
        return this.#c[ 0 ];
    }

    get eventCount(): number
    {
        return this.#c[ 1 ]();
    }

    get sessionOffsetMs(): number
    {
        return this.#c[ 2 ]();
    }

    clear(): void
    {
        this.#c[ 3 ]();
    }

    push( event: ReplayEvent ): void
    {
        this.#c[ 4 ]([ event ]);
    }

    pushMany( events: readonly ReplayEvent[]): void
    {
        this.#c[ 4 ]( events );
    }

    getStats( context: RingBufferExportContext & { styleCacheVersion? : number }): ReplayStats
    {
        return this.#c[ 5 ]( context );
    }

    exportDecodedClip( context: RingBufferExportContext ): DecodedReplayFrame
    {
        return this.#c[ 6 ]( context );
    }

    exportClip( context: RingBufferExportContext ): ReplayRecording
    {
        return encodeReplayFrame( this.#c[ 6 ]( context ));
    }
}
