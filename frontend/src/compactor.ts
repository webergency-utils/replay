import { compressReplayFrame } from './codec';
import
{
    DEFAULT_WORKER_HANDSHAKE_MS,
    DEFAULT_WORKER_IDLE_FALLBACK_MS
}
    from './constants';
import
{
    CompactorBatchItem,
    ReplayAnimationEvent,
    ReplayAnimationKeyframe,
    ReplayEvent,
    ReplayRecording,
    VisualGeometryUpdate
}
    from './types';

export type CompactorKeyframeProps
    =
        {
            opacity  ? : string
            transform? : string
            x        ? : number
            y        ? : number
            w        ? : number
            h        ? : number
            bg       ? : string
            color    ? : string
            filter   ? : string
            shadow   ? : string
        };

export type CompactorTransitionSpecItem
    =
        {
            kind      : 'transition'
            targetId  : number
            timestamp : number
            duration  : number
            easing  ? : string
            from      : CompactorKeyframeProps
            to        : CompactorKeyframeProps
        };

export type CompactorCssLoopSpecItem
    =
        {
            kind           : 'css-loop'
            targetId       : number
            timestamp      : number
            periodMs       : number
            duration     ? : number
            easing       ? : string
            alternate    ? : boolean
            phaseOffsetMs? : number
            keyframes      : ReplayAnimationKeyframe[]
        };

export type CompactorVisibilityGapItem
    =
        {
            kind      : 'visibility-gap'
            timestamp : number
        };

export type CompactorInputItem
    =
    | CompactorBatchItem
    | CompactorTransitionSpecItem
    | CompactorCssLoopSpecItem
    | CompactorVisibilityGapItem;

export type CompactorTransformMetrics
    = [ number, number, number, number, number, number, number ];

export type CompactorSamplePoint
    = CompactorKeyframeProps &
        {
            t : number
            n : number | null
            m : CompactorTransformMetrics
            a : number
        };

export type CompactorActiveTransitionTuple
    = [ number, number, number, number, number, string, CompactorKeyframeProps, CompactorKeyframeProps ];

export type CompactorActiveCssLoopTuple
    = [ number, number, number, number, number, boolean, number, string, boolean, number, ReplayAnimationKeyframe[]];

export type CompactorSampleTrajectoryTuple
    = [ number, number, CompactorSamplePoint[], number, number, number, string, boolean ];

export type CompactorKernelSnapshot
    = [
        CompactorActiveTransitionTuple[],
        CompactorActiveCssLoopTuple[],
        CompactorSampleTrajectoryTuple[],
        string[]
    ];

export type CompactorKernelResult
    =
        {
            events          : ReplayEvent[]
            minUnsettledSeq : number | null
        };

export type CompactorKernel
    =
        {
            ingest             : ( items: CompactorInputItem[], settleUpToMs?: number, seq?: number ) => CompactorKernelResult
            settleUpTo         : ( nowMs: number ) => CompactorKernelResult
            flushAll           : ( nowMs?: number ) => CompactorKernelResult
            truncateAll        : ( truncateAtMs: number ) => CompactorKernelResult
            getMinUnsettledSeq : () => number | null
            exportState        : () => CompactorKernelSnapshot | null
        };

export type CompactorWorkerMode
    = 'worker' | 'fallback';

export type CompactorEncodedChunk
    =
        {
            encoding  : 'gzip' | 'identity'
            rawBytes  : number
            wireBytes : number
            wireData  : Uint8Array | string
        };

export type CompactorEncodeChunkItem
    =
        {
            kind    : 'encodeChunk'
            payload : ReplayRecording | string | Uint8Array
        };

export type CompactorWorkerClientOptions
    =
        {
            onEvents          ? : ( events: ReplayEvent[]) => void
            handshakeTimeoutMs? : number
            idleFallbackMs    ? : number
        };

type PendingSeqTuple = [ number, CompactorInputItem[], number, boolean ];

type WorkerInboundMessage
    =
    | { type : 'ready' }
    | {
        type            : 'compacted'
        ackSeq          : number
        minUnsettledSeq : number | null
        events          : ReplayEvent[]
        state         ? : CompactorKernelSnapshot | null
    }
    | {
        type      : 'encoded'
        reqId     : number
        encoding  : 'gzip' | 'identity'
        rawBytes  : number
        wireBytes : number
        wireData  : Uint8Array | string
    };

const UTF8_ENC = /* @__PURE__ */ ( typeof TextEncoder !== 'undefined' ? new TextEncoder() : null );

async function encodeChunkOnMainThread( payload: ReplayRecording | string | Uint8Array ): Promise<CompactorEncodedChunk>
{
    const isBytes = payload instanceof Uint8Array;
    const str     = typeof payload === 'string' ? payload : ( isBytes ? '' : JSON.stringify( payload ));
    const bytes   = isBytes ? payload : ( UTF8_ENC ? UTF8_ENC.encode( str ) : new Uint8Array( 0 ));
    const rawLen  = bytes.byteLength || str.length;

    if( typeof globalThis.CompressionStream === 'function' && bytes.byteLength > 0 )
    {
        try
        {
            const gz = await compressReplayFrame( bytes );

            return { encoding : 'gzip', rawBytes : rawLen, wireBytes : gz.byteLength, wireData : gz };
        }
        catch
        {
            // Fall through to identity payload when stream compression fails
        }
    }

    const wireData = isBytes ? payload : str;

    return { encoding : 'identity', rawBytes : rawLen, wireBytes : isBytes ? bytes.byteLength : rawLen, wireData : wireData };
}

const sortReplayEvents = ( events: ReplayEvent[]): ReplayEvent[] =>
    events.sort(( a, b ) => a.timestamp - b.timestamp );

function runPendingEntry( kernel: CompactorKernel, entry: PendingSeqTuple, nowMs = entry[ 2 ]): CompactorKernelResult
{
    return entry[ 3 ]
        ? kernel.flushAll( nowMs )
        : kernel.ingest( entry[ 1 ], nowMs, entry[ 0 ]);
}

/**
 * Zero-closure motion compaction kernel factory.
 *
 * CRITICAL BUNDLER INVARIANT:
 * Do NOT reference any imported constant, module-scope helper, class `#private`
 * field, or construct that compiles to hoisted module helpers inside this
 * function body so `createCompactorKernel.toString()` executes standalone inside
 * an isolated inline `Blob` Worker global scope.
 */
export function createCompactorKernel( seed?: CompactorKernelSnapshot | null ): CompactorKernel
{
    const { abs, max, min, hypot, cos, sin, atan2, round : rnd, PI } = Math;
    const { isFinite : isFin } = Number;

    const DEG                  = 180 / PI;
    const RDP_SPATIAL_EPS      = 1.5;
    const RDP_OPACITY_EPS      = 0.02;
    const RDP_ANGLE_EPS        = 2.0;
    const MIN_SAMPLES          = 3;
    const MIN_DURATION_MS      = 80;
    const SETTLE_IDLE_MS       = 140;

    const GEOM_KEYS  = [ 'x', 'y', 'w', 'h' ] as const;
    const COLOR_KEYS = [ 'bg', 'color', 'filter', 'shadow' ] as const;
    const PROP_KEYS  = [ 'opacity', 'transform', 'x', 'y', 'w', 'h', 'bg', 'color', 'filter', 'shadow' ] as const;

    type TransformMetrics   = CompactorTransformMetrics;
    type ParsedTransformArg = [ number, string ];
    type ParsedTransformFn  = [ string, ParsedTransformArg[]];
    type LoopExtremum       = [ number, number, boolean ];
    type SamplePoint        = CompactorSamplePoint;
    type SampleTrajectory   = CompactorSampleTrajectoryTuple;
    type ActiveTransition   = CompactorActiveTransitionTuple;
    type ActiveCssLoop      = CompactorActiveCssLoopTuple;

    const sampleTrajectories      = new Map<number, SampleTrajectory>();
    const activeTransitions       = new Map<number, ActiveTransition>();
    const activeCssLoops          = new Map<number, ActiveCssLoop>();
    const patchedTargetTimestamps = new Set<string>();

    const round4 = ( val: number ): number => Number( val.toFixed( 4 )) || 0;
    const posMod = ( val: number, mod: number ): number => (( val % mod ) + mod ) % mod;

    function cloneSnap(
        tr: ActiveTransition[],
        lp: ActiveCssLoop[],
        st: SampleTrajectory[],
        pt: Iterable<string>
    ): CompactorKernelSnapshot
    {
        return [
            tr.map(( t ) => t.slice() as ActiveTransition ),
            lp.map(( l ) => l.slice() as ActiveCssLoop ),
            st.map(( s ) =>
            {
                const c = s.slice() as SampleTrajectory;
                c[ 2 ]  = s[ 2 ].slice();

                return c;
            }),
            Array.from( pt )
        ];
    }

    if( seed )
    {
        const c = cloneSnap( seed[ 0 ], seed[ 1 ], seed[ 2 ], seed[ 3 ]);

        for( const t of c[ 0 ]){ activeTransitions.set( t[ 1 ], t ) }

        for( const l of c[ 1 ]){ activeCssLoops.set( l[ 1 ], l ) }

        for( const s of c[ 2 ]){ sampleTrajectories.set( s[ 1 ], s ) }

        for( const k of c[ 3 ]){ patchedTargetTimestamps.add( k ) }
    }

    function assignDefined<T extends Record<string, unknown>, K extends keyof CompactorKeyframeProps>(
        dst: T,
        src: CompactorKeyframeProps,
        keys: readonly K[]
    ): T
    {
        for( const k of keys )
        {
            const v = src[ k ];

            if( v != null ){ ( dst as Record<string, unknown> )[ k ] = v }
        }

        return dst;
    }

    function updateMinSeq( holder: { 0 : number }, seq: number ): void
    {
        if( seq > 0 && ( holder[ 0 ] === 0 || seq < holder[ 0 ]))
        {
            holder[ 0 ] = seq;
        }
    }

    function parseNumericOpacity( raw?: string ): number | null
    {
        if( raw == null ){ return null }

        const n = parseFloat( raw );

        return isFin( n ) ? n : null;
    }

    function wrapAngleDelta( delta: number, inclusiveNeg180: boolean ): number
    {
        if( !isFin( delta )){ return 0 }

        const rem = delta % 360;

        if( rem > 180 ){ return rem - 360 }

        if( inclusiveNeg180 ? rem < -180 : rem <= -180 ){ return rem + 360 }

        return rem;
    }

    function scanTransformFns( raw: string | undefined, strict: boolean ): ParsedTransformFn[] | null
    {
        const trimmed = raw ? raw.trim() : '';

        if( !trimmed || trimmed === 'none' ){ return [] }

        const list: ParsedTransformFn[] = [];
        const fnRe  = /([a-zA-Z0-9_-]+)\(([^)]*)\)/g;
        const argRe = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)([a-zA-Z%]*)\s*$/i;
        let cursor  = 0;
        let match: RegExpExecArray | null;

        while(( match = fnRe.exec( trimmed )) != null )
        {
            if( strict && trimmed.slice( cursor, match.index ).trim() !== '' ){ return null }

            cursor      = match.index + match[ 0 ].length;
            const inner = match[ 2 ]!.trim();

            if( !inner )
            {
                if( strict ){ return null }

                continue;
            }

            const args: ParsedTransformArg[] = [];

            for( const part of inner.split( /\s*,\s*|\s+/ ))
            {
                const parsed = argRe.exec( part );

                if( !parsed )
                {
                    if( strict ){ return null }

                    args.push([ parseFloat( part ), '' ]);
                }
                else
                {
                    args.push([ parseFloat( parsed[ 1 ]! ), parsed[ 2 ]! ]);
                }
            }

            list.push([ match[ 1 ]!, args ]);
        }

        return strict && ( !list.length || trimmed.slice( cursor ).trim() !== '' ) ? null : list;
    }

    function parseTransformMetrics( raw?: string ): TransformMetrics
    {
        const tm: TransformMetrics = [ 0, 0, 0, 0, 1, 1, 0 ];

        const numAt = ( args: ParsedTransformArg[], idx: number, def = 0 ): number =>
        {
            const v = args[ idx ]?.[ 0 ];

            return v != null && isFin( v ) ? v : def;
        };

        for( const [ fn, args ] of scanTransformFns( raw, false )! )
        {
            tm[ 0 ] |= 1;

            if(( fn === 'matrix' && args.length >= 6 ) || ( fn === 'matrix3d' && args.length >= 16 ))
            {
                const a   = numAt( args, 0, 1 );
                const b   = numAt( args, 1 );
                const c   = fn === 'matrix3d' ? numAt( args, 4 ) : numAt( args, 2 );
                const d   = fn === 'matrix3d' ? numAt( args, 5, 1 ) : numAt( args, 3, 1 );
                const mtx = fn === 'matrix3d' ? numAt( args, 12 ) : numAt( args, 4 );
                const mty = fn === 'matrix3d' ? numAt( args, 13 ) : numAt( args, 5 );

                tm[ 0 ] |= 16;

                if( abs( mtx ) > 1e-6 || abs( mty ) > 1e-6 )
                {
                    tm[ 0 ] |= 2;
                    tm[ 1 ] += mtx;
                    tm[ 2 ] += mty;
                }

                const sx = hypot( a, b );
                const sy = ( a * d - b * c ) < 0 ? -hypot( c, d ) : hypot( c, d );

                if( abs( sx - 1 ) > 1e-4 || abs( sy - 1 ) > 1e-4 ){ tm[ 0 ] |= 4 }

                tm[ 4 ] *= sx;
                tm[ 5 ] *= sy;

                const deg = sx > 1e-8
                    ? atan2( abs( b ) < 1e-12 ? 0 : b, abs( a ) < 1e-12 ? 0 : a ) * DEG
                    : 0;
                tm[ 6 ] += deg;

                if( abs( deg ) > 1e-4 ){ tm[ 0 ] |= 8 }
            }
            else if( /^rotateZ?$/.test( fn ))
            {
                const u  = ( args[ 0 ]?.[ 1 ] ?? '' ).toLowerCase();
                let mult = 1;

                if( u === 'rad' ){ mult = DEG }
                else if( u === 'turn' ){ mult = 360 }
                else if( u === 'grad' ){ mult = 0.9 }

                tm[ 0 ] |= 8;
                tm[ 6 ] += numAt( args, 0 ) * mult;
            }
            else if( /^translate(?:3d|[XYZ])?$/.test( fn ))
            {
                tm[ 0 ] |= 2;
                const s  = fn[ 9 ];

                if( s === 'Y' ){ tm[ 2 ] += numAt( args, 0 ) }
                else if( s === 'Z' ){ tm[ 3 ] += numAt( args, 0 ) }
                else
                {
                    tm[ 1 ] += numAt( args, 0 );

                    if( s !== 'X' ){ tm[ 2 ] += numAt( args, 1 ) }

                    if( s === '3' ){ tm[ 3 ] += numAt( args, 2 ) }
                }
            }
            else if( /^scale(?:3d|[XY])?$/.test( fn ))
            {
                tm[ 0 ] |= 4;
                const s  = fn[ 5 ];
                const s0 = numAt( args, 0, 1 );

                if( s !== 'Y' ){ tm[ 4 ] *= s0 }

                if( s !== 'X' ){ tm[ 5 ] *= s === 'Y' ? s0 : numAt( args, 1, s0 ) }
            }
            else
            {
                tm[ 0 ] |= 32;
            }
        }

        return tm;
    }

    function unwrapNextAngle( prevPt: SamplePoint | undefined, tm: TransformMetrics, prevAngVel: number ): number
    {
        if( !prevPt || !( tm[ 0 ] & prevPt.m[ 0 ] & 1 )){ return tm[ 6 ] }

        const rawDiff = tm[ 6 ] - prevPt.m[ 6 ];

        if( !(( tm[ 0 ] | prevPt.m[ 0 ]) & 16 ) && abs( rawDiff ) <= 180 )
        {
            return prevPt.a + rawDiff;
        }

        let delta = wrapAngleDelta( rawDiff, true );

        if( abs( abs( delta ) - 180 ) < 1e-4 && prevAngVel !== 0 )
        {
            delta = prevAngVel > 0 ? 180 : -180;
        }

        return prevPt.a + delta;
    }

    const buildIdentityTransformLike = ( template: ParsedTransformFn[]): ParsedTransformFn[] =>
        template.map(([ fn, args ]): ParsedTransformFn => [
            fn,
            args.map(([ , unit ], j ): ParsedTransformArg => [
                fn === 'matrix' && args.length === 6 ? ( j === 0 || j === 3 ? 1 : 0 ) : ( fn.startsWith( 'scale' ) ? 1 : 0 ),
                unit
            ])
        ]);

    function interpolateTransformString(
        fromRaw: string | undefined,
        toRaw: string | undefined,
        t: number
    ): string | undefined
    {
        if( fromRaw == null && toRaw == null ){ return undefined }

        if( t <= 0 ){ return fromRaw ?? toRaw }

        if( t >= 1 ){ return toRaw ?? fromRaw }

        const tmA = parseTransformMetrics( fromRaw );
        const tmB = parseTransformMetrics( toRaw );

        if((( tmA[ 0 ] | tmB[ 0 ]) & 16 ) && tmA[ 3 ] === 0 && tmB[ 3 ] === 0 )
        {
            const angleRad = ( tmA[ 6 ] + wrapAngleDelta( tmB[ 6 ] - tmA[ 6 ], false ) * t ) / DEG;
            const sx       = tmA[ 4 ] + ( tmB[ 4 ] - tmA[ 4 ]) * t;
            const sy       = tmA[ 5 ] + ( tmB[ 5 ] - tmA[ 5 ]) * t;
            const c        = cos( angleRad );
            const s        = sin( angleRad );

            return `matrix(${[ sx * c, sx * s, -sy * s, sy * c, tmA[ 1 ] + ( tmB[ 1 ] - tmA[ 1 ]) * t, tmA[ 2 ] + ( tmB[ 2 ] - tmA[ 2 ]) * t ].map( round4 ).join( ', ' )})`;
        }

        let fromList = scanTransformFns( fromRaw, true );
        let toList   = scanTransformFns( toRaw, true );

        if( fromList != null && toList != null )
        {
            if( !fromList.length && toList.length ){ fromList = buildIdentityTransformLike( toList ) }
            else if( !toList.length && fromList.length ){ toList = buildIdentityTransformLike( fromList ) }

            if( fromList.length > 0 && fromList.length === toList.length )
            {
                const renderedFns: string[] = [];
                let compatible              = true;

                for( let i = 0; i < fromList.length; i++ )
                {
                    const [ fnA, argsA ] = fromList[ i ]!;
                    const [ fnB, argsB ] = toList[ i ]!;

                    if( fnA !== fnB || argsA.length !== argsB.length )
                    {
                        compatible = false;
                        break;
                    }

                    renderedFns.push( `${fnA}(${argsA.map(([ nA, uA ], j ) => `${round4( nA + t * ( argsB[ j ]![ 0 ] - nA ))}${uA || argsB[ j ]![ 1 ]}` ).join( ', ' )})` );
                }

                if( compatible ){ return renderedFns.join( ' ' ) }
            }
        }

        return t < 0.5 ? ( fromRaw ?? toRaw ) : ( toRaw ?? fromRaw );
    }

    const copyKeyframeProps = ( props: CompactorKeyframeProps, offset: number ): ReplayAnimationKeyframe =>
        assignDefined<ReplayAnimationKeyframe, ( typeof PROP_KEYS )[ number ]>({ offset : offset }, props, PROP_KEYS );

    const buildSamplePoint = ( ts: number, props: CompactorKeyframeProps, tm: TransformMetrics, uAng: number ): SamplePoint =>
        assignDefined<SamplePoint, ( typeof PROP_KEYS )[ number ]>(
            { t : ts, n : parseNumericOpacity( props.opacity ), m : tm, a : uAng },
            props,
            PROP_KEYS
        );

    function makeAnimEvent(
        targetId: number,
        timestamp: number,
        duration: number,
        easing: string,
        keyframes: ReplayAnimationKeyframe[],
        truncated?: boolean
    ): ReplayAnimationEvent
    {
        const anim: ReplayAnimationEvent =
        {
            type      : 'animation',
            targetId  : targetId,
            timestamp : timestamp,
            duration  : duration,
            easing    : easing || 'linear',
            keyframes : keyframes
        };

        if( truncated ){ anim.truncated = true }

        return anim;
    }

    function attachLoopTiming(
        anim: ReplayAnimationEvent,
        periodMs: number,
        alternate: boolean,
        rawPhase: number,
        tol: number
    ): ReplayAnimationEvent
    {
        const span    = alternate ? periodMs * 2 : periodMs;
        const phase   = round4( posMod( rawPhase, span ));
        anim.periodMs = round4( periodMs );

        if( alternate ){ anim.alternate = true }

        if( phase > tol && abs( span - phase ) > ( tol || 1e-4 ))
        {
            anim.phaseOffsetMs = phase;
        }

        return anim;
    }

    function emitGeometryPatch(
        targetId: number,
        timestamp: number,
        src: CompactorKeyframeProps,
        out: ReplayEvent[]
    ): void
    {
        const move = assignDefined<VisualGeometryUpdate, ( typeof GEOM_KEYS )[ number ]>({ id : targetId }, src, GEOM_KEYS );

        if(( move.x ?? move.y ?? move.w ?? move.h ) == null ){ return }

        out.push({
            type      : 'patch',
            timestamp : timestamp,
            upserts   : [],
            moves     : [ move ],
            removals  : []
        });
    }

    function interpolateProps(
        from: CompactorKeyframeProps,
        to: CompactorKeyframeProps,
        t: number
    ): CompactorKeyframeProps
    {
        const clamped = min( 1, max( 0, t ));
        const out: CompactorKeyframeProps = {};

        if(( from.opacity ?? to.opacity ) != null )
        {
            const a = parseNumericOpacity( from.opacity );
            const b = parseNumericOpacity( to.opacity );
            const v = a != null && b != null
                ? String( round4( min( 1, max( 0, a + clamped * ( b - a )))))
                : ( clamped < 0.5 ? ( from.opacity ?? to.opacity ) : ( to.opacity ?? from.opacity ));

            if( v != null ){ out.opacity = v }
        }

        if(( from.transform ?? to.transform ) != null )
        {
            const tr = interpolateTransformString( from.transform, to.transform, clamped );

            if( tr != null ){ out.transform = tr }
        }

        for( const k of GEOM_KEYS )
        {
            const a = from[ k ];
            const b = to[ k ];
            const v = a != null && b != null ? round4( a + clamped * ( b - a )) : ( a ?? b );

            if( v != null ){ out[ k ] = v }
        }

        for( const k of COLOR_KEYS )
        {
            const v = clamped < 1 ? ( from[ k ] ?? to[ k ]) : ( to[ k ] ?? from[ k ]);

            if( v != null ){ out[ k ] = v }
        }

        return out;
    }

    function computeDeviationRatio( a: SamplePoint, b: SamplePoint, cur: SamplePoint, alpha: number ): number
    {
        let maxRatio  = 0;
        const bump    = ( err: number, eps: number ): void =>
        {
            const r = err / eps;

            if( r > maxRatio ){ maxRatio = r }
        };
        const lerpErr = ( va: number, vb: number, vc: number ): number => vc - ( va + alpha * ( vb - va ));
        const axisErr = ( va?: number, vb?: number, vc?: number ): number =>
        {
            const a0 = va ?? vc ?? vb ?? 0;

            return lerpErr( a0, vb ?? vc ?? va ?? 0, vc ?? a0 );
        };

        if(( a.x ?? b.x ?? cur.x ?? a.y ?? b.y ?? cur.y ) != null )
        {
            bump( hypot( axisErr( a.x, b.x, cur.x ), axisErr( a.y, b.y, cur.y )), RDP_SPATIAL_EPS );
        }

        if(( a.w ?? b.w ?? cur.w ?? a.h ?? b.h ?? cur.h ) != null )
        {
            bump( hypot( axisErr( a.w, b.w, cur.w ), axisErr( a.h, b.h, cur.h )), RDP_SPATIAL_EPS );
        }

        if( a.n != null && b.n != null && cur.n != null )
        {
            bump( abs( lerpErr( a.n, b.n, cur.n )), RDP_OPACITY_EPS );
        }

        const mf = a.m[ 0 ] | b.m[ 0 ] | cur.m[ 0 ];

        if( mf & 2 )
        {
            bump( hypot( lerpErr( a.m[ 1 ], b.m[ 1 ], cur.m[ 1 ]), lerpErr( a.m[ 2 ], b.m[ 2 ], cur.m[ 2 ]), lerpErr( a.m[ 3 ], b.m[ 3 ], cur.m[ 3 ])), RDP_SPATIAL_EPS );
        }

        if( mf & 4 )
        {
            bump( hypot( lerpErr( a.m[ 4 ], b.m[ 4 ], cur.m[ 4 ]), lerpErr( a.m[ 5 ], b.m[ 5 ], cur.m[ 5 ])), RDP_OPACITY_EPS );
        }

        if( mf & 8 )
        {
            bump( abs( lerpErr( a.a, b.a, cur.a )), RDP_ANGLE_EPS );
        }

        return maxRatio;
    }

    function rdpSimplifySamples( pts: SamplePoint[]): SamplePoint[]
    {
        const n = pts.length;

        if( n <= 2 ){ return pts.slice() }

        const keep            = new Uint8Array( n );
        const stack: number[] = [];
        let prevPin           = 0;
        keep[ 0 ] = keep[ n - 1 ] = 1;

        for( let i = 1; i < n; i++ )
        {
            if( COLOR_KEYS.some(( k ) => pts[ i - 1 ]![ k ] !== pts[ i ]![ k ]))
            {
                keep[ i - 1 ] = keep[ i ] = 1;
            }
        }

        for( let i = 1; i < n; i++ )
        {
            if( keep[ i ])
            {
                stack.push( prevPin, i );
                prevPin = i;
            }
        }

        while( stack.length > 0 )
        {
            const endIdx   = stack.pop()!;
            const startIdx = stack.pop()!;

            if( endIdx - startIdx <= 1 ){ continue }

            const a    = pts[ startIdx ]!;
            const b    = pts[ endIdx ]!;
            const span = b.t - a.t;
            let maxR   = 0;
            let split  = -1;

            for( let i = startIdx + 1; i < endIdx; i++ )
            {
                const cur = pts[ i ]!;
                const r   = computeDeviationRatio( a, b, cur, span > 0 ? ( cur.t - a.t ) / span : 0 );

                if( r > maxR )
                {
                    maxR  = r;
                    split = i;
                }
            }

            if( maxR > 1 && split !== -1 )
            {
                keep[ split ] = 1;
                stack.push( startIdx, split, split, endIdx );
            }
        }

        return pts.filter(( _pt, idx ) => keep[ idx ] === 1 );
    }

    function formatSynthesizedRotationTransform( m: TransformMetrics, angleDeg: number ): string
    {
        const parts: string[] = [];
        const hasZ            = abs( m[ 3 ]) > 1e-3;

        if( hasZ || abs( m[ 1 ]) > 1e-3 || abs( m[ 2 ]) > 1e-3 )
        {
            parts.push( `translate${hasZ ? '3d' : ''}(${round4( m[ 1 ])}px, ${round4( m[ 2 ])}px${hasZ ? `, ${round4( m[ 3 ])}px` : ''})` );
        }

        parts.push( `rotate(${round4( angleDeg )}deg)` );

        if( abs( m[ 4 ] - 1 ) > 1e-3 || abs( m[ 5 ] - 1 ) > 1e-3 )
        {
            parts.push( `scale(${round4( m[ 4 ])}${abs( m[ 4 ] - m[ 5 ]) <= 1e-3 ? '' : `, ${round4( m[ 5 ])}`})` );
        }

        return parts.join( ' ' );
    }

    function tryFormatSymbolicRotationPair( pts: SamplePoint[], dir: number, spTol: number ): [ string, string ] | null
    {
        const baseFns = scanTransformFns( pts[ 0 ]!.transform, true );

        if( !baseFns ){ return null }

        let rotIdx = -1;

        for( let i = 0; i < baseFns.length; i++ )
        {
            if( /^rotateZ?$/i.test( baseFns[ i ]![ 0 ]))
            {
                if( rotIdx !== -1 || baseFns[ i ]![ 1 ].length !== 1 ){ return null }

                rotIdx = i;
            }
        }

        if( rotIdx === -1 ){ return null }

        for( let p = 1; p < pts.length; p++ )
        {
            const ptFns = scanTransformFns( pts[ p ]!.transform, true );

            if( !ptFns || ptFns.length !== baseFns.length ){ return null }

            for( let i = 0; i < baseFns.length; i++ )
            {
                const [ fnA, argsA ] = baseFns[ i ]!;
                const [ fnB, argsB ] = ptFns[ i ]!;

                if( fnA !== fnB || argsA.length !== argsB.length ){ return null }

                if( i !== rotIdx )
                {
                    for( let j = 0; j < argsA.length; j++ )
                    {
                        if( argsA[ j ]![ 1 ] !== argsB[ j ]![ 1 ] || abs( argsB[ j ]![ 0 ] - argsA[ j ]![ 0 ]) > spTol )
                        {
                            return null;
                        }
                    }
                }
            }
        }

        const renderAt = ( angleDeg: number ): string =>
            baseFns.map(([ fn, args ], i ) =>
                i === rotIdx
                    ? `${fn}(${round4( angleDeg )}deg)`
                    : `${fn}(${args.map(([ n, u ]) => `${round4( n )}${u}` ).join( ', ' )})`
            ).join( ' ' );

        return [ renderAt( 0 ), renderAt( dir * 360 ) ];
    }

    function trySynthesizeRotationLoop(
        targetId: number,
        pts: SamplePoint[],
        startTs: number,
        duration: number,
        truncated: boolean
    ): ReplayAnimationEvent | null
    {
        const firstPt = pts[ 0 ]!;
        const fm      = firstPt.m;
        const lastPt  = pts[ pts.length - 1 ]!;
        const spTol   = RDP_SPATIAL_EPS * 2;
        let anyRotate = false;
        let anyMatrix = false;

        for( const pt of pts )
        {
            const pm = pt.m;

            if( !( pm[ 0 ] & 1 ) || ( pm[ 0 ] & 32 )){ return null }

            if( pm[ 0 ] & 8 ){ anyRotate = true }

            if( pm[ 0 ] & 16 ){ anyMatrix = true }

            for( const k of GEOM_KEYS )
            {
                if( firstPt[ k ] != null && pt[ k ] != null && abs( pt[ k ]! - firstPt[ k ]! ) > spTol )
                {
                    return null;
                }
            }

            if(
                max( abs( pm[ 1 ] - fm[ 1 ]), abs( pm[ 2 ] - fm[ 2 ]), abs( pm[ 3 ] - fm[ 3 ])) > spTol ||
                max( abs( pm[ 4 ] - fm[ 4 ]), abs( pm[ 5 ] - fm[ 5 ])) > 0.05 ||
                ( firstPt.n != null && pt.n != null && abs( pt.n - firstPt.n ) > 0.05 )
            )
            {
                return null;
            }
        }

        const theta0        = firstPt.a;
        const totalDeltaDeg = lastPt.a - theta0;

        if( !anyRotate || abs( totalDeltaDeg ) < 359.5 ){ return null }

        const dir   = totalDeltaDeg >= 0 ? 1 : -1;
        const omega = totalDeltaDeg / duration;

        for( let i = 1; i < pts.length; i++ )
        {
            const curr = pts[ i ]!;

            if(( curr.a - pts[ i - 1 ]!.a ) * dir < -5 || abs( curr.a - ( theta0 + omega * ( curr.t - startTs ))) > 25 )
            {
                return null;
            }
        }

        const periodMs = round4( 360 / abs( omega ));

        if( !isFin( periodMs ) || periodMs <= 0 ){ return null }

        const kf0 = copyKeyframeProps( firstPt, 0 );
        const kf1 = copyKeyframeProps( firstPt, 1 );

        if( !anyMatrix )
        {
            const symPair = tryFormatSymbolicRotationPair( pts, dir, spTol );

            if( !symPair ){ return null }

            [ kf0.transform, kf1.transform ] = symPair;
        }
        else
        {
            if( pts.some(( pt ) => !( pt.m[ 0 ] & 16 ))){ return null }

            kf0.transform = formatSynthesizedRotationTransform( fm, 0 );
            kf1.transform = formatSynthesizedRotationTransform( fm, dir * 360 );
        }

        return attachLoopTiming(
            makeAnimEvent( targetId, startTs, duration, 'linear', [ kf0, kf1 ], truncated ),
            periodMs,
            false,
            ( posMod( dir * theta0, 360 ) / 360 ) * periodMs,
            0.5
        );
    }

    function readSampleChannel( pt: SamplePoint, ch: number ): number | null
    {
        if( ch < 4 ){ return pt[ GEOM_KEYS[ ch ]! ] ?? null }

        if( ch === 4 ){ return pt.n }

        if( ch < 7 ){ return ( pt.m[ 0 ] & 2 ) ? pt.m[ ch - 4 ]! : null }

        if( ch < 9 ){ return ( pt.m[ 0 ] & 4 ) ? pt.m[ ch - 3 ]! : null }

        return ( pt.m[ 0 ] & 8 ) ? pt.a : null;
    }

    function trySynthesizeAlternatingLoop(
        targetId: number,
        pts: SamplePoint[],
        startTs: number,
        duration: number,
        easing: string,
        truncated: boolean
    ): ReplayAnimationEvent | null
    {
        const lastPt     = pts[ pts.length - 1 ]!;
        let bestVals: number[] | null = null;
        let bestNormSpan = 0;
        let bestMinVal   = 0;
        let bestSpan     = 0;
        let poleMin      = pts[ 0 ]!;
        let poleMax      = pts[ 0 ]!;

        for( let ch = 0; ch < 10; ch++ )
        {
            const vals   = new Array<number>( pts.length );
            let minVal   = Infinity;
            let maxVal   = -Infinity;
            let minIdx   = 0;
            let maxIdx   = 0;
            let allValid = true;

            for( let i = 0; i < pts.length; i++ )
            {
                const v = readSampleChannel( pts[ i ]!, ch );

                if( v == null )
                {
                    allValid = false;
                    break;
                }

                vals[ i ] = v;

                if( v < minVal )
                {
                    minVal = v;
                    minIdx = i;
                }

                if( v > maxVal )
                {
                    maxVal = v;
                    maxIdx = i;
                }
            }

            const span = maxVal - minVal;

            if( !allValid || span <= 0 ){ continue }

            const eps      = ( ch === 4 || ch === 7 || ch === 8 ) ? RDP_OPACITY_EPS : ( ch === 9 ? RDP_ANGLE_EPS : RDP_SPATIAL_EPS );
            const normSpan = span / eps;

            if( normSpan > bestNormSpan )
            {
                bestNormSpan = normSpan;
                bestVals     = vals;
                bestMinVal   = minVal;
                bestSpan     = span;
                poleMin      = pts[ minIdx ]!;
                poleMax      = pts[ maxIdx ]!;
            }
        }

        if( !bestVals || bestNormSpan < 3.0 ){ return null }

        const uValues = new Array<number>( pts.length );

        for( let i = 0; i < pts.length; i++ )
        {
            const u = ( bestVals[ i ]! - bestMinVal ) / bestSpan;
            uValues[ i ] = u;

            if( computeDeviationRatio( poleMin, poleMax, pts[ i ]!, u ) > 2.5 ){ return null }
        }

        const HYST                   = 0.22;
        const extrema: LoopExtremum[] = [];
        const isPole = ( idx: number, peak: boolean ): boolean => peak ? uValues[ idx ]! >= 0.85 : uValues[ idx ]! <= 0.15;
        const pushEx = ( idx: number, peak: boolean ): void =>
        {
            extrema.push([ idx, pts[ idx ]!.t, peak ]);
        };

        let dir     = 0;
        let initMin = 0;
        let initMax = 0;
        let candIdx = 0;

        for( let i = 1; i < pts.length; i++ )
        {
            const ui = uValues[ i ]!;

            if( dir === 0 )
            {
                if( ui < uValues[ initMin ]! ){ initMin = i }

                if( ui > uValues[ initMax ]! ){ initMax = i }

                if( ui - uValues[ initMin ]! >= HYST )
                {
                    if( isPole( initMin, false )){ pushEx( initMin, false ) }

                    dir     = 1;
                    candIdx = i;
                }
                else if( uValues[ initMax ]! - ui >= HYST )
                {
                    if( isPole( initMax, true )){ pushEx( initMax, true ) }

                    dir     = -1;
                    candIdx = i;
                }
            }
            else if(( ui - uValues[ candIdx ]! ) * dir > 0 )
            {
                candIdx = i;
            }
            else if(( uValues[ candIdx ]! - ui ) * dir >= HYST )
            {
                pushEx( candIdx, dir > 0 );
                dir     = -dir;
                candIdx = i;
            }
        }

        if( dir !== 0 && isPole( candIdx, dir > 0 ))
        {
            pushEx( candIdx, dir > 0 );
        }

        if( extrema.length < 3 ){ return null }

        const halfPeriods: number[] = [];
        let halfPeriodSum           = 0;

        for( let i = 0; i < extrema.length; i++ )
        {
            const ex = extrema[ i ]!;

            if( !isPole( ex[ 0 ], ex[ 2 ])){ return null }

            if( i > 0 )
            {
                const prevEx = extrema[ i - 1 ]!;
                const hp     = ex[ 1 ] - prevEx[ 1 ];

                if( prevEx[ 2 ] === ex[ 2 ] || hp <= 0 ){ return null }

                halfPeriods.push( hp );
                halfPeriodSum += hp;
            }
        }

        const meanHalfPeriod = halfPeriodSum / halfPeriods.length;

        if( meanHalfPeriod < 60 ){ return null }

        const cadenceTol = halfPeriods.length === 2 ? 0.20 : 0.28;

        for( const hp of halfPeriods )
        {
            if( abs( hp - meanHalfPeriod ) / meanHalfPeriod > cadenceTol ){ return null }
        }

        for( let k = 0; k < extrema.length - 1; k++ )
        {
            const leftEx  = extrema[ k ]!;
            const rightEx = extrema[ k + 1 ]!;
            const segSpan = rightEx[ 1 ] - leftEx[ 1 ];

            for( let m = leftEx[ 0 ] + 1; m < rightEx[ 0 ]; m++ )
            {
                const segAlpha  = ( pts[ m ]!.t - leftEx[ 1 ]) / segSpan;
                const expectedU = leftEx[ 2 ] ? ( 1 - segAlpha ) : segAlpha;

                if( abs( uValues[ m ]! - expectedU ) > 0.35 ){ return null }
            }
        }

        const leadDt  = extrema[ 0 ]![ 1 ] - startTs;
        const trailDt = lastPt.t - extrema[ extrema.length - 1 ]![ 1 ];

        if( leadDt > meanHalfPeriod * 1.15 || trailDt > meanHalfPeriod * 1.15 ){ return null }

        const periodMs   = round4( meanHalfPeriod );
        const atZero     = leadDt <= 1e-3;
        const kf0FromMax = atZero ? extrema[ 0 ]![ 2 ] : !extrema[ 0 ]![ 2 ];

        return attachLoopTiming(
            makeAnimEvent(
                targetId,
                startTs,
                duration,
                easing,
                [
                    copyKeyframeProps( kf0FromMax ? poleMax : poleMin, 0 ),
                    copyKeyframeProps( kf0FromMax ? poleMin : poleMax, 1 )
                ],
                truncated
            ),
            periodMs,
            true,
            atZero ? 0 : periodMs - leadDt,
            0.5
        );
    }

    function getTrajectorySettleGapMs( traj: SampleTrajectory, isJoiningNewSample: boolean ): number
    {
        if( traj[ 2 ].length <= 1 )
        {
            return isJoiningNewSample ? 450 : SETTLE_IDLE_MS;
        }

        return max( isJoiningNewSample && traj[ 4 ] >= 100 ? 320 : SETTLE_IDLE_MS, min( 550, rnd( traj[ 4 ] * 1.85 )));
    }

    const getCssLoopIdleGapMs = ( loop: ActiveCssLoop ): number => max( 600, round4( loop[ 6 ] * 2 ));

    function buildAnimationFromSamples(
        targetId: number,
        pts: SamplePoint[],
        easing: string,
        truncated: boolean
    ): ReplayAnimationEvent
    {
        const firstPt  = pts[ 0 ]!;
        const startTs  = firstPt.t;
        const duration = max( 0, round4( pts[ pts.length - 1 ]!.t - startTs ));

        if( pts.length >= 4 && duration >= MIN_DURATION_MS && pts.every(( p ) => COLOR_KEYS.every(( k ) => p[ k ] === firstPt[ k ])))
        {
            const loopAnim = trySynthesizeRotationLoop( targetId, pts, startTs, duration, truncated )
                ?? trySynthesizeAlternatingLoop( targetId, pts, startTs, duration, easing, truncated );

            if( loopAnim != null ){ return loopAnim }
        }

        const retained  = rdpSimplifySamples( pts );
        const lastIndex = retained.length - 1;
        const keyframes = retained.map(( pt, i ) => copyKeyframeProps(
            pt,
            i === 0 ? 0 : ( i === lastIndex ? 1 : min( 1, max( 0, round4(( pt.t - startTs ) / duration ))))
        ));

        return makeAnimEvent( targetId, startTs, duration, easing, keyframes, truncated );
    }

    function finalizeSampleTrajectory(
        traj: SampleTrajectory,
        out: ReplayEvent[],
        cutoffTs: number | undefined,
        truncated: boolean,
        minCount: number
    ): void
    {
        let pts = traj[ 2 ];

        if( cutoffTs != null && pts.length > 0 )
        {
            const clamped: SamplePoint[] = [];

            for( const cur of pts )
            {
                if( cur.t <= cutoffTs )
                {
                    clamped.push( cur );
                }
                else
                {
                    const prev = clamped[ clamped.length - 1 ];

                    if( prev && prev.t < cutoffTs )
                    {
                        const span  = cur.t - prev.t;
                        const alpha = span > 0 ? ( cutoffTs - prev.t ) / span : 1;
                        const props = interpolateProps( prev, cur, alpha );
                        clamped.push(
                            buildSamplePoint(
                                cutoffTs,
                                props,
                                parseTransformMetrics( props.transform ),
                                prev.a + alpha * ( cur.a - prev.a )
                            )
                        );
                    }

                    break;
                }
            }

            pts = clamped;
        }

        if( !pts.length ){ return }

        const lastPt = pts[ pts.length - 1 ]!;

        if( pts.length >= ( traj[ 7 ] ? 2 : minCount ) && ( lastPt.t - pts[ 0 ]!.t ) >= MIN_DURATION_MS )
        {
            out.push( buildAnimationFromSamples( traj[ 1 ], pts, traj[ 6 ], truncated ));

            return;
        }

        if( pts.length === 1 && patchedTargetTimestamps.has( `${traj[ 1 ]}:${lastPt.t}` ))
        {
            return;
        }

        emitGeometryPatch( traj[ 1 ], lastPt.t, lastPt, out );
    }

    function finalizeActiveTransition(
        trans: ActiveTransition,
        out: ReplayEvent[],
        cutoffTs: number | undefined,
        forceCompleteAtCutoff: boolean
    ): void
    {
        const partial = cutoffTs != null && cutoffTs < trans[ 4 ];
        const trunc   = partial && !forceCompleteAtCutoff;

        if( trunc && cutoffTs <= trans[ 2 ]){ return }

        const dur = ( trunc || ( partial && cutoffTs > trans[ 2 ])) ? round4( cutoffTs - trans[ 2 ]) : trans[ 3 ];

        if( !trunc && dur < MIN_DURATION_MS )
        {
            emitGeometryPatch( trans[ 1 ], round4( trans[ 2 ] + dur ), trans[ 7 ], out );

            return;
        }

        const endKf = trunc
            ? interpolateProps( trans[ 6 ], trans[ 7 ], trans[ 3 ] > 0 ? ( cutoffTs - trans[ 2 ]) / trans[ 3 ] : 1 )
            : trans[ 7 ];

        out.push(
            makeAnimEvent(
                trans[ 1 ],
                trans[ 2 ],
                dur,
                trans[ 5 ],
                [ copyKeyframeProps( trans[ 6 ], 0 ), copyKeyframeProps( endKf, 1 ) ],
                trunc
            )
        );
    }

    function finalizeActiveCssLoop(
        loop: ActiveCssLoop,
        out: ReplayEvent[],
        cutoffTs: number | undefined,
        markTruncatedOnCut: boolean
    ): void
    {
        let resolvedEndTs = loop[ 4 ];
        let isTruncated   = false;

        if( cutoffTs != null )
        {
            if( cutoffTs <= loop[ 2 ]){ return }

            if( cutoffTs < loop[ 4 ])
            {
                resolvedEndTs = cutoffTs;
                isTruncated   = markTruncatedOnCut;
            }
            else if( !loop[ 5 ] && cutoffTs - loop[ 3 ] < getCssLoopIdleGapMs( loop ))
            {
                resolvedEndTs = max( loop[ 4 ], cutoffTs );
                isTruncated   = markTruncatedOnCut;
            }
        }

        const duration = round4( max( 0, resolvedEndTs - loop[ 2 ]));

        if( duration < MIN_DURATION_MS || !isFin( loop[ 6 ]) || round4( loop[ 6 ]) <= 0 ){ return }

        out.push(
            attachLoopTiming(
                makeAnimEvent(
                    loop[ 1 ],
                    loop[ 2 ],
                    duration,
                    loop[ 7 ],
                    loop[ 10 ].map(( kf ) => copyKeyframeProps( kf, kf.offset )),
                    isTruncated
                ),
                loop[ 6 ],
                loop[ 8 ],
                loop[ 9 ],
                0
            )
        );
    }

    function evictTargetTracks(
        targetId: number,
        cutoffTs: number,
        out: ReplayEvent[],
        reason: 'replace' | 'replace-keep-loop' | 'transition-end' | 'remove'
    ): void
    {
        const isRemove     = reason === 'remove';
        const isTransEnd   = reason === 'transition-end';
        const keepLoop     = reason === 'replace-keep-loop';
        const minCount     = ( isRemove || isTransEnd ) ? 2 : MIN_SAMPLES;
        const trans        = activeTransitions.get( targetId );

        if( trans != null )
        {
            activeTransitions.delete( targetId );
            finalizeActiveTransition( trans, out, cutoffTs, isTransEnd );
        }

        if( !keepLoop )
        {
            const cssLoop = activeCssLoops.get( targetId );

            if( cssLoop != null )
            {
                activeCssLoops.delete( targetId );
                finalizeActiveCssLoop( cssLoop, out, cutoffTs, isRemove );
            }
        }

        const traj = sampleTrajectories.get( targetId );

        if( traj != null )
        {
            sampleTrajectories.delete( targetId );
            finalizeSampleTrajectory( traj, out, cutoffTs, isRemove && cutoffTs < traj[ 3 ], minCount );
        }
    }

    function getMinUnsettledSeq(): number | null
    {
        let minSeq: number | null = null;

        for( const map of [ activeTransitions, activeCssLoops, sampleTrajectories ] as Array<Map<number, { 0 : number }>> )
        {
            for( const item of map.values())
            {
                if( item[ 0 ] > 0 && ( minSeq == null || item[ 0 ] < minSeq ))
                {
                    minSeq = item[ 0 ];
                }
            }
        }

        return minSeq;
    }

    function sweepTracks(
        nowMs: number | undefined,
        drain: boolean,
        out: ReplayEvent[],
        truncateMode: 0 | 1 | 2,
        minCount: number
    ): void
    {
        if( drain && nowMs != null )
        {
            sweepTracks( nowMs, false, out, 0, MIN_SAMPLES );
        }

        const cut = drain ? nowMs : undefined;

        for( const [ targetId, trans ] of activeTransitions )
        {
            if( drain || ( nowMs != null && nowMs >= trans[ 4 ]))
            {
                activeTransitions.delete( targetId );
                finalizeActiveTransition( trans, out, cut, false );
            }
        }

        for( const [ targetId, loop ] of activeCssLoops )
        {
            if( drain || ( nowMs != null && ( loop[ 5 ] ? nowMs >= loop[ 4 ] : nowMs - loop[ 3 ] >= getCssLoopIdleGapMs( loop ))))
            {
                activeCssLoops.delete( targetId );
                finalizeActiveCssLoop( loop, out, cut, drain && truncateMode === 2 );
            }
        }

        for( const [ targetId, traj ] of sampleTrajectories )
        {
            if( drain || ( nowMs != null && nowMs - traj[ 3 ] >= getTrajectorySettleGapMs( traj, false )))
            {
                sampleTrajectories.delete( targetId );
                finalizeSampleTrajectory(
                    traj,
                    out,
                    cut,
                    drain && ( truncateMode === 2 || ( truncateMode === 1 && cut != null && cut < traj[ 3 ])),
                    minCount
                );
            }
        }

        if( !drain && nowMs != null && patchedTargetTimestamps.size > 0 )
        {
            for( const key of patchedTargetTimestamps )
            {
                if( nowMs - Number( key.slice( key.indexOf( ':' ) + 1 )) >= 600 )
                {
                    patchedTargetTimestamps.delete( key );
                }
            }
        }
        else if( !drain && !activeTransitions.size && !activeCssLoops.size && !sampleTrajectories.size && patchedTargetTimestamps.size > 512 )
        {
            patchedTargetTimestamps.clear();
        }
    }

    function appendCssLoop(
        item: Extract<CompactorInputItem, { kind : 'css-loop' }>,
        batchSeq: number,
        out: ReplayEvent[]
    ): void
    {
        if( !isFin( item.periodMs ) || round4( item.periodMs ) <= 0 ){ return }

        evictTargetTracks( item.targetId, item.timestamp, out, 'replace-keep-loop' );

        const existingLoop = activeCssLoops.get( item.targetId );
        const hasExplicit  = item.duration != null;
        const itemEnd      = hasExplicit ? item.timestamp + max( 0, item.duration! ) : item.timestamp;

        if( existingLoop != null )
        {
            const idleGap    = getCssLoopIdleGapMs( existingLoop );
            const sameConfig = abs( existingLoop[ 6 ] - item.periodMs ) <= 1 && existingLoop[ 8 ] === Boolean( item.alternate );
            const withinSpan = existingLoop[ 5 ]
                ? item.timestamp <= existingLoop[ 4 ] + idleGap
                : item.timestamp - existingLoop[ 3 ] < idleGap;

            if( sameConfig && withinSpan && item.timestamp >= existingLoop[ 2 ])
            {
                existingLoop[ 3 ] = max( existingLoop[ 3 ], item.timestamp );
                existingLoop[ 4 ] = max( existingLoop[ 4 ], itemEnd );

                if( hasExplicit ){ existingLoop[ 5 ] = true }

                updateMinSeq( existingLoop, batchSeq );

                return;
            }

            activeCssLoops.delete( item.targetId );
            finalizeActiveCssLoop( existingLoop, out, item.timestamp, false );
        }

        activeCssLoops.set( item.targetId, [
            batchSeq,
            item.targetId,
            item.timestamp,
            item.timestamp,
            itemEnd,
            hasExplicit,
            item.periodMs,
            item.easing || 'linear',
            Boolean( item.alternate ),
            item.phaseOffsetMs ?? 0,
            item.keyframes.map(( kf ) => copyKeyframeProps( kf, kf.offset ))
        ]);
    }

    function appendSample(
        item: Extract<CompactorInputItem, { kind : 'sample' }>,
        batchSeq: number,
        out: ReplayEvent[]
    ): void
    {
        const existingTrans = activeTransitions.get( item.targetId );

        if( existingTrans != null )
        {
            if( item.timestamp < existingTrans[ 4 ])
            {
                if( item.timestamp >= existingTrans[ 2 ])
                {
                    updateMinSeq( existingTrans, batchSeq );
                }

                return;
            }

            activeTransitions.delete( item.targetId );
            finalizeActiveTransition( existingTrans, out, undefined, false );
        }

        const existingLoop = activeCssLoops.get( item.targetId );

        if( existingLoop != null )
        {
            const loopActive = existingLoop[ 5 ]
                ? item.timestamp <= existingLoop[ 4 ]
                : item.timestamp - existingLoop[ 3 ] < getCssLoopIdleGapMs( existingLoop );

            if( loopActive && item.timestamp >= existingLoop[ 2 ])
            {
                existingLoop[ 3 ] = max( existingLoop[ 3 ], item.timestamp );

                if( !existingLoop[ 5 ]){ existingLoop[ 4 ] = max( existingLoop[ 4 ], item.timestamp ) }

                updateMinSeq( existingLoop, batchSeq );

                return;
            }

            activeCssLoops.delete( item.targetId );
            finalizeActiveCssLoop( existingLoop, out, undefined, false );
        }

        let traj = sampleTrajectories.get( item.targetId );

        if( traj != null && item.timestamp - traj[ 3 ] >= getTrajectorySettleGapMs( traj, true ))
        {
            sampleTrajectories.delete( item.targetId );
            finalizeSampleTrajectory( traj, out, undefined, false, MIN_SAMPLES );
            traj = undefined;
        }

        const pts    = traj?.[ 2 ];
        const prevPt = pts?.[ pts.length - 1 ];
        const ts     = prevPt != null ? max( prevPt.t, item.timestamp ) : item.timestamp;
        const merged: CompactorKeyframeProps = {};

        if( prevPt != null ){ assignDefined( merged, prevPt, PROP_KEYS ) }

        assignDefined( merged, item, PROP_KEYS );

        const tm        = parseTransformMetrics( merged.transform );
        const unwrapped = unwrapNextAngle( prevPt, tm, traj != null ? traj[ 5 ] : 0 );
        const nextPoint = buildSamplePoint( ts, merged, tm, unwrapped );

        if( traj == null )
        {
            sampleTrajectories.set( item.targetId, [
                batchSeq,
                item.targetId,
                [ nextPoint ],
                ts,
                0,
                0,
                item.easing || 'linear',
                Boolean( item.isTransition )
            ]);

            return;
        }

        if( prevPt != null && prevPt.t === ts )
        {
            pts![ pts!.length - 1 ] = nextPoint;
        }
        else
        {
            const dt = ts - traj[ 3 ];

            if( dt > 0 )
            {
                traj[ 4 ] = traj[ 4 ] <= 0 ? dt : ( traj[ 4 ] * 0.65 + dt * 0.35 );

                if( prevPt != null ){ traj[ 5 ] = ( unwrapped - prevPt.a ) / dt }
            }

            pts!.push( nextPoint );
        }

        traj[ 3 ] = ts;

        if( item.easing ){ traj[ 6 ] = item.easing }

        if( item.isTransition ){ traj[ 7 ] = true }

        updateMinSeq( traj, batchSeq );
    }

    const makeResult = ( emitted: ReplayEvent[], minSeq: number | null = getMinUnsettledSeq()): CompactorKernelResult => ({
        events          : emitted.sort(( a, b ) => a.timestamp - b.timestamp ),
        minUnsettledSeq : minSeq
    });

    function ingest( items: CompactorInputItem[], settleUpToMs?: number, seq = 0 ): CompactorKernelResult
    {
        const emitted: ReplayEvent[] = [];

        for( const item of items )
        {
            if( item.kind === 'sample' )
            {
                appendSample( item, seq, emitted );
            }
            else if( item.kind === 'css-loop' )
            {
                appendCssLoop( item, seq, emitted );
            }
            else if( item.kind === 'visibility-gap' )
            {
                sweepTracks( item.timestamp, true, emitted, 1, MIN_SAMPLES );
            }
            else if( item.kind === 'transition' )
            {
                evictTargetTracks( item.targetId, item.timestamp, emitted, 'replace' );

                const dur = max( 0, item.duration );
                activeTransitions.set( item.targetId, [
                    seq,
                    item.targetId,
                    item.timestamp,
                    dur,
                    item.timestamp + dur,
                    item.easing || 'linear',
                    item.from,
                    item.to
                ]);
            }
            else if( item.kind === 'transition-end' || item.kind === 'remove' )
            {
                evictTargetTracks( item.targetId, item.timestamp, emitted, item.kind );
            }
            else if( item.kind === 'patch' )
            {
                const patch = item.patch;

                for( const id of patch.removals )
                {
                    evictTargetTracks( id, patch.timestamp, emitted, 'remove' );
                }

                for( const list of [ patch.upserts, patch.moves ])
                {
                    for( const u of list )
                    {
                        patchedTargetTimestamps.add( `${u.id}:${patch.timestamp}` );
                    }
                }

                emitted.push( patch );
            }
        }

        if( settleUpToMs != null )
        {
            sweepTracks( settleUpToMs, false, emitted, 0, MIN_SAMPLES );
        }

        return makeResult( emitted );
    }

    function runDrain( nowMs: number | undefined, drain: boolean, mode: 0 | 2, minCount: number ): CompactorKernelResult
    {
        const emitted: ReplayEvent[] = [];
        sweepTracks( nowMs, drain, emitted, mode, minCount );

        if( drain )
        {
            patchedTargetTimestamps.clear();

            return makeResult( emitted, null );
        }

        return makeResult( emitted );
    }

    const exportState = (): CompactorKernelSnapshot | null =>
        ( activeTransitions.size || activeCssLoops.size || sampleTrajectories.size || patchedTargetTimestamps.size )
            ? cloneSnap([ ...activeTransitions.values() ], [ ...activeCssLoops.values() ], [ ...sampleTrajectories.values() ], patchedTargetTimestamps )
            : null;

    return {
        ingest             : ingest,
        settleUpTo         : ( nowMs ) => runDrain( nowMs, false, 0, MIN_SAMPLES ),
        flushAll           : ( nowMs ) => runDrain( nowMs, true, 0, MIN_SAMPLES ),
        truncateAll        : ( truncateAtMs ) => runDrain( truncateAtMs, true, 2, 2 ),
        getMinUnsettledSeq : getMinUnsettledSeq,
        exportState        : exportState
    };
}

export function buildCompactorWorkerScript(): string
{
    return `(function(w){const ck=${createCompactorKernel.toString()};const enc=typeof TextEncoder==="function"?new TextEncoder():null;let k=ck();w.onmessage=e=>{const m=e?.data,t=m?.type;if(t==="reset")k=ck();else if(t==="compact"||t==="flush-all"){const s=m.seq||0,r=t==="flush-all"?k.flushAll(m.settleUpToMs):k.ingest(m.items||[],m.settleUpToMs,s);w.postMessage({type:"compacted",ackSeq:s,minUnsettledSeq:r.minUnsettledSeq,events:r.events,state:k.exportState()})}else if(t==="encodeChunk"||m?.kind==="encodeChunk"){const id=m.reqId,p=m.payload,send=(g,r,d,x)=>{const wb=typeof d==="string"?r:d.byteLength,msg={type:"encoded",reqId:id,encoding:g,rawBytes:r,wireBytes:wb,wireData:d};try{w.postMessage(msg,x||[])}catch{w.postMessage(msg)}};try{const ib=p instanceof Uint8Array,str=typeof p==="string"?p:(ib?"":JSON.stringify(p)),b=ib?p:(enc?enc.encode(str):new Uint8Array(0)),rl=b.byteLength||str.length;if(typeof w.CompressionStream==="function"&&typeof w.Blob==="function"&&typeof w.Response==="function"&&b.byteLength>0){new w.Response(new w.Blob([b]).stream().pipeThrough(new w.CompressionStream("gzip"))).arrayBuffer().then(buf=>{const u=new Uint8Array(buf);send("gzip",rl,u,[u.buffer])},()=>send("identity",rl,ib?p:str))}else send("identity",rl,ib?p:str)}catch{send("identity",0,typeof p==="string"?p:"")}}};w.postMessage({type:"ready"})})(self);`;
}

type WorkerClientCore
    = [
        getMode     : () => CompactorWorkerMode,
        isReady     : () => boolean,
        getPending  : () => number,
        enqueue     : ( items: CompactorInputItem[], nowMs: number ) => number,
        settleNow   : ( nowMs: number, forceAll?: boolean ) => ReplayEvent[],
        flush       : ( nowMs: number ) => Promise<ReplayEvent[]>,
        drainTail   : ( truncateAtMs: number ) => ReplayEvent[],
        destroy     : () => void,
        encodeChunk : ( input: ReplayRecording | string | Uint8Array | CompactorEncodeChunkItem ) => Promise<CompactorEncodedChunk>
    ];

function createWorkerClientCore( options: CompactorWorkerClientOptions ): WorkerClientCore
{
    const { max, min }       = Math;
    const onEvents           = options.onEvents;
    const handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_WORKER_HANDSHAKE_MS;
    const idleFallbackMs     = options.idleFallbackMs ?? DEFAULT_WORKER_IDLE_FALLBACK_MS;
    const pendingBySeq       = new Map<number, PendingSeqTuple>();
    const flushResolvers     = new Map<number, ( events: ReplayEvent[]) => void>();
    const encodeResolvers    = new Map<number, [ ReplayRecording | string | Uint8Array, ( res: CompactorEncodedChunk ) => void ]>();
    let nextEncodeReqId      = 1;

    let mode: CompactorWorkerMode                       = 'worker';
    let worker: Worker | null                           = null;
    let blobUrl: string | null                          = null;
    let handshakeTimer: ReturnType<typeof setTimeout> | null = null;
    let cancelFallback: (() => void ) | null            = null;
    let fallbackKernel: CompactorKernel | null          = null;
    let ackedSnapshot: CompactorKernelSnapshot | null   = null;
    let workerReady                                     = false;
    let destroyed                                       = false;
    let nextSeq                                         = 1;
    let lastPostedSeq                                   = 0;
    let lastAckedSeq                                    = 0;
    let syncConsumedSeq                                 = 0;
    let lastFallbackSeq                                 = 0;

    function clearHandshake(): void
    {
        if( handshakeTimer != null )
        {
            clearTimeout( handshakeTimer );
            handshakeTimer = null;
        }
    }

    function stopFallback(): void
    {
        cancelFallback?.();
        cancelFallback = null;
    }

    function revokeBlob(): void
    {
        if( blobUrl != null )
        {
            try
            {
                URL.revokeObjectURL( blobUrl );
            }
            catch
            {
                // Ignore revocation error
            }

            blobUrl = null;
        }
    }

    function teardownWorker(): void
    {
        clearHandshake();

        if( worker != null )
        {
            try
            {
                worker.onmessage = worker.onerror = null;
                worker.terminate();
            }
            catch
            {
                // Ignore termination error
            }

            worker = null;
        }

        revokeBlob();
    }

    function resolveAllFlushesEmpty(): void
    {
        for( const resolve of flushResolvers.values()){ resolve([]) }

        flushResolvers.clear();
    }

    function resolvePendingEncodesOnMainThread(): void
    {
        for( const [ reqId, [ payload, resolve ] ] of encodeResolvers )
        {
            encodeResolvers.delete( reqId );
            void encodeChunkOnMainThread( payload ).then( resolve );
        }
    }

    function prunePending( ackSeq: number ): void
    {
        for( const seq of pendingBySeq.keys())
        {
            if( seq <= ackSeq ){ pendingBySeq.delete( seq ) }
        }
    }

    function deliverSeq( seq: number, events: ReplayEvent[], collector?: ReplayEvent[]): void
    {
        const resolve    = flushResolvers.get( seq );
        const unconsumed = seq > syncConsumedSeq;

        if( resolve )
        {
            flushResolvers.delete( seq );
            resolve( unconsumed ? events : []);
        }
        else if( unconsumed )
        {
            if( collector ){ collector.push( ...events ) }
            else if( events.length > 0 ){ onEvents?.( events ) }
        }
    }

    function postPending(): void
    {
        if( !worker || !workerReady ){ return }

        for( const [ seq, items, nowMs, flushAll ] of pendingBySeq.values())
        {
            if( seq > lastPostedSeq )
            {
                lastPostedSeq = seq;

                try
                {
                    worker.postMessage(
                        flushAll
                            ? { type : 'flush-all', seq : seq, settleUpToMs : nowMs }
                            : { type : 'compact', seq : seq, items : items, settleUpToMs : nowMs }
                    );
                }
                catch
                {
                    switchToFallback();

                    break;
                }
            }
        }
    }

    function pushPending( items: CompactorInputItem[], nowMs: number, flushAll: boolean ): number
    {
        const seq = nextSeq++;
        pendingBySeq.set( seq, [ seq, items, nowMs, flushAll ]);

        if( mode === 'worker' ){ postPending() }

        return seq;
    }

    function ingestFallback( kernel: CompactorKernel, maxNowMs?: number, maxSeq = Infinity ): ReplayEvent[]
    {
        const collected: ReplayEvent[] = [];

        for( const entry of pendingBySeq.values())
        {
            const seq = entry[ 0 ];

            if( seq > lastFallbackSeq && seq <= maxSeq )
            {
                lastFallbackSeq = seq;
                deliverSeq(
                    seq,
                    runPendingEntry( kernel, entry, maxNowMs != null ? min( entry[ 2 ], maxNowMs ) : entry[ 2 ]).events,
                    collected
                );
            }
        }

        return collected;
    }

    function scheduleFallback(): void
    {
        if( destroyed || cancelFallback != null ){ return }

        const run = (): void =>
        {
            cancelFallback = null;

            if( destroyed ){ return }

            const collected = ingestFallback( fallbackKernel ??= createCompactorKernel());
            prunePending( lastFallbackSeq );

            if( collected.length > 0 ){ onEvents?.( sortReplayEvents( collected )) }
        };

        if( typeof globalThis.requestIdleCallback === 'function' )
        {
            const handle   = globalThis.requestIdleCallback( run, { timeout : idleFallbackMs });
            cancelFallback = (): void => globalThis.cancelIdleCallback?.( handle );
        }
        else
        {
            const timer    = setTimeout( run, idleFallbackMs );
            cancelFallback = (): void => clearTimeout( timer );
        }
    }

    function switchToFallback(): void
    {
        if( destroyed || mode === 'fallback' )
        {
            revokeBlob();

            return;
        }

        mode            = 'fallback';
        workerReady     = false;
        teardownWorker();
        fallbackKernel  = createCompactorKernel( ackedSnapshot );
        ackedSnapshot   = null;
        lastFallbackSeq = lastAckedSeq;
        syncConsumedSeq = max( lastAckedSeq, syncConsumedSeq );
        const collected = ingestFallback( fallbackKernel, undefined, flushResolvers.size > 0 ? Infinity : syncConsumedSeq );
        prunePending( lastFallbackSeq );

        if( collected.length > 0 ){ onEvents?.( sortReplayEvents( collected )) }

        resolvePendingEncodesOnMainThread();

        if( pendingBySeq.size > 0 ){ scheduleFallback() }
    }

    function prepareSyncKernel( clampMs?: number ): [ CompactorKernel, ReplayEvent[]]
    {
        if( mode === 'fallback' )
        {
            stopFallback();
            const kernel = fallbackKernel ??= createCompactorKernel();

            return [ kernel, ingestFallback( kernel, clampMs ) ];
        }

        const consumed  = max( lastAckedSeq, syncConsumedSeq );
        const kernel    = createCompactorKernel( ackedSnapshot );
        const collected = [] as ReplayEvent[];

        for( const entry of pendingBySeq.values())
        {
            if( entry[ 0 ] > lastAckedSeq )
            {
                const unconsumed = entry[ 0 ] > consumed;
                const res        = runPendingEntry(
                    kernel,
                    entry,
                    unconsumed && clampMs != null ? min( entry[ 2 ], clampMs ) : entry[ 2 ]
                );

                if( unconsumed ){ collected.push( ...res.events ) }
            }
        }

        return [ kernel, collected ];
    }

    function settleNow( nowMs: number, forceAll = false ): ReplayEvent[]
    {
        if( destroyed ){ return [] }

        const [ kernel, out ] = prepareSyncKernel();
        out.push( ...( forceAll ? kernel.flushAll( nowMs ) : kernel.settleUpTo( nowMs )).events );

        if( mode !== 'fallback' )
        {
            syncConsumedSeq = pushPending([], nowMs, forceAll );
        }

        prunePending( mode === 'fallback' ? lastFallbackSeq : lastAckedSeq );

        return sortReplayEvents( out );
    }

    try
    {
        if( typeof Worker !== 'function' ){ throw new Error() }

        blobUrl = URL.createObjectURL(
            new Blob([ buildCompactorWorkerScript() ], { type : 'application/javascript' })
        );
        worker           = new Worker( blobUrl );
        worker.onmessage = ( event: MessageEvent ): void =>
        {
            const msg = event.data as WorkerInboundMessage | null | undefined;

            if( destroyed || mode !== 'worker' || !msg ){ return }

            if( msg.type === 'ready' )
            {
                workerReady = true;
                clearHandshake();
                revokeBlob();
                postPending();
            }
            else if( msg.type === 'compacted' )
            {
                if( msg.ackSeq > lastAckedSeq )
                {
                    lastAckedSeq  = msg.ackSeq;
                    ackedSnapshot = msg.state ?? null;
                    prunePending( lastAckedSeq );
                }

                deliverSeq( msg.ackSeq, msg.events );
            }
            else if( msg.type === 'encoded' )
            {
                const entry = encodeResolvers.get( msg.reqId );

                if( entry )
                {
                    encodeResolvers.delete( msg.reqId );
                    entry[ 1 ]({
                        encoding  : msg.encoding,
                        rawBytes  : msg.rawBytes,
                        wireBytes : msg.wireBytes,
                        wireData  : msg.wireData
                    });
                }
            }
        };
        worker.onerror = (): void => switchToFallback();
        handshakeTimer = setTimeout(() =>
        {
            handshakeTimer = null;

            if( !workerReady && mode === 'worker' )
            {
                switchToFallback();
            }
        }, handshakeTimeoutMs );
    }
    catch
    {
        switchToFallback();
    }

    return [
        (): CompactorWorkerMode => mode,
        (): boolean => workerReady,
        (): number => pendingBySeq.size,
        ( items, nowMs ): number =>
        {
            if( destroyed ){ return 0 }

            const seq = pushPending( items, nowMs, false );

            if( mode === 'fallback' )
            {
                scheduleFallback();
            }

            return seq;
        },
        settleNow,
        ( nowMs ): Promise<ReplayEvent[]> =>
        {
            if( destroyed ){ return Promise.resolve([]) }

            if( mode === 'fallback' )
            {
                return Promise.resolve( settleNow( nowMs, true ));
            }

            return new Promise<ReplayEvent[]>(( resolve ) =>
            {
                const seq = nextSeq;
                flushResolvers.set( seq, resolve );
                pushPending([], nowMs, true );

                if( mode === 'fallback' && flushResolvers.delete( seq ))
                {
                    resolve( settleNow( nowMs, true ));
                }
            });
        },
        ( truncateAtMs ): ReplayEvent[] =>
        {
            if( destroyed ){ return [] }

            const [ kernel, out ] = prepareSyncKernel( truncateAtMs );
            out.push( ...kernel.truncateAll( truncateAtMs ).events );
            pendingBySeq.clear();
            ackedSnapshot = null;

            if( mode !== 'fallback' )
            {
                syncConsumedSeq = lastAckedSeq = lastPostedSeq = nextSeq - 1;

                if( worker && workerReady )
                {
                    try
                    {
                        worker.postMessage({ type : 'reset' });
                    }
                    catch
                    {
                        // Ignore unload teardown error
                    }
                }

                resolveAllFlushesEmpty();
            }

            return sortReplayEvents( out );
        },
        (): void =>
        {
            if( destroyed ){ return }

            destroyed = true;
            stopFallback();
            teardownWorker();
            pendingBySeq.clear();
            ackedSnapshot  = null;
            fallbackKernel = null;
            resolveAllFlushesEmpty();
            resolvePendingEncodesOnMainThread();
        },
        ( input ): Promise<CompactorEncodedChunk> =>
        {
            const isItem  = typeof input === 'object' && input !== null && !( input instanceof Uint8Array ) && 'kind' in input && input.kind === 'encodeChunk';
            const payload = isItem ? ( input as CompactorEncodeChunkItem ).payload : ( input as ReplayRecording | string | Uint8Array );

            if( destroyed || mode === 'fallback' || !worker || !workerReady )
            {
                return encodeChunkOnMainThread( payload );
            }

            const reqId = nextEncodeReqId++;

            return new Promise<CompactorEncodedChunk>(( resolve ) =>
            {
                encodeResolvers.set( reqId, [ payload, resolve ]);

                try
                {
                    worker!.postMessage({ type : 'encodeChunk', reqId : reqId, payload : payload });
                }
                catch
                {
                    switchToFallback();
                }
            });
        }
    ];
}

export class CompactorWorkerClient
{
    #c : WorkerClientCore;

    constructor( options: CompactorWorkerClientOptions = {})
    {
        this.#c = createWorkerClientCore( options );
    }

    get mode(): CompactorWorkerMode
    {
        return this.#c[ 0 ]();
    }

    get isWorkerReady(): boolean
    {
        return this.#c[ 1 ]();
    }

    get pendingCount(): number
    {
        return this.#c[ 2 ]();
    }

    enqueue( items: CompactorInputItem[], nowMs: number ): number
    {
        return this.#c[ 3 ]( items, nowMs );
    }

    notifyVisibilityHidden( timestamp: number ): void
    {
        this.#c[ 3 ]([ { kind : 'visibility-gap', timestamp : timestamp } ], timestamp );
    }

    settleNow( nowMs: number, forceAll = false ): ReplayEvent[]
    {
        return this.#c[ 4 ]( nowMs, forceAll );
    }

    flush( nowMs: number ): Promise<ReplayEvent[]>
    {
        return this.#c[ 5 ]( nowMs );
    }

    drainPendingTail( truncateAtMs: number ): ReplayEvent[]
    {
        return this.#c[ 6 ]( truncateAtMs );
    }

    destroy(): void
    {
        this.#c[ 7 ]();
    }

    encodeChunk( input: ReplayRecording | string | Uint8Array | CompactorEncodeChunkItem ): Promise<CompactorEncodedChunk>
    {
        return this.#c[ 8 ]( input );
    }
}
