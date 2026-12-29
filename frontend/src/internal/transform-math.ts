export type Matrix2D
    = [ number, number, number, number, number, number ];

export type ParsedTransformArg
    = [ number, string ];

export type ParsedTransformFn
    = [ string, ParsedTransformArg[] ];

export type PolarPoseTuple
    = [ number, number, number, number, number ];

const { max, min, abs, hypot, cos, sin, atan2, round : rnd, PI } = Math;
const { isFinite : isFin }                                       = Number;

export const DEG_PER_RAD = 180 / PI;

const TRANSFORM_ARG_RE = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)([a-zA-Z%]*)$/i;
const TRANSLATE_ARG_RE = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(px|%)?$/i;
const ANGLE_UNITS_DEG  : Record<string, number> =
{
    deg  : 1,
    rad  : DEG_PER_RAD,
    turn : 360,
    grad : 0.9
};

export function clamp01( value: number ): number
{
    return max( 0, min( 1, value ));
}

export function roundClean( value: number, factor = 1000 ): number
{
    return ( rnd( value * factor ) / factor ) || 0;
}

export function parseLengthOrPercent( raw: string | undefined, refSize = 0, fallback = 0 ): number
{
    const trimmed = raw?.trim() ?? '';
    const num     = parseFloat( trimmed );

    return !trimmed || Number.isNaN( num ) ? fallback : ( trimmed.endsWith( '%' ) ? ( num * refSize ) / 100 : num );
}

export function multiplyMatrix2D( m: Matrix2D, n: Matrix2D ): Matrix2D
{
    return [
        m[ 0 ] * n[ 0 ] + m[ 2 ] * n[ 1 ],
        m[ 1 ] * n[ 0 ] + m[ 3 ] * n[ 1 ],
        m[ 0 ] * n[ 2 ] + m[ 2 ] * n[ 3 ],
        m[ 1 ] * n[ 2 ] + m[ 3 ] * n[ 3 ],
        m[ 0 ] * n[ 4 ] + m[ 2 ] * n[ 5 ] + m[ 4 ],
        m[ 1 ] * n[ 4 ] + m[ 3 ] * n[ 5 ] + m[ 5 ]
    ];
}

function parseAngleRad( raw: string | undefined ): number
{
    const s  = ( raw ?? '' ).trim().toLowerCase();
    let unit = PI / 180;

    if( s.endsWith( 'rad' )){ unit = 1 }
    else if( s.endsWith( 'turn' )){ unit = PI * 2 }
    else if( s.endsWith( 'grad' )){ unit = PI / 200 }

    return ( parseFloat( s ) || 0 ) * unit;
}

export function parseTransformMatrix( tf: string, refW: number, refH: number ): Matrix2D
{
    let m: Matrix2D = [ 1, 0, 0, 1, 0, 0 ];

    for( const [ , rawFn = '', rawArgs = '' ] of tf.matchAll( /([a-z0-9]+)\(([^)]*)\)/gi ))
    {
        const fn           = rawFn.toLowerCase();
        const isX          = fn.endsWith( 'x' );
        const isY          = fn.endsWith( 'y' );
        const args         = rawArgs.trim() ? rawArgs.trim().split( /\s*,\s*|\s+/ ) : [];
        const num          = ( idx: number, ref = 0, fb = 0 ): number => parseLengthOrPercent( args[ idx ], ref, fb );
        let step: Matrix2D = [ 1, 0, 0, 1, 0, 0 ];

        if(( fn === 'matrix' && args.length >= 6 ) || ( fn === 'matrix3d' && args.length >= 16 ))
        {
            step = ( fn === 'matrix3d' ? [ 0, 1, 4, 5, 12, 13 ] : [ 0, 1, 2, 3, 4, 5 ]).map(( i ) => num( i )) as Matrix2D;
        }
        else if( /^translate(?:3d|[xy])?$/.test( fn ))
        {
            step[ 4 ] = isY ? 0 : num( 0, refW );
            step[ 5 ] = isX ? 0 : num( isY ? 0 : 1, refH );
        }
        else if( /^scale(?:3d|[xy])?$/.test( fn ))
        {
            const a   = isY ? 1 : num( 0, 1, 1 );
            step[ 0 ] = a;
            step[ 3 ] = isX ? 1 : num( isY ? 0 : 1, 1, a );
        }
        else if( fn === 'rotate' || fn === 'rotatez' )
        {
            const rad = parseAngleRad( args[ 0 ]);
            const cs  = cos( rad );
            const sn  = sin( rad );
            step      = [ cs, sn, -sn, cs, 0, 0 ];
        }

        m = multiplyMatrix2D( m, step );
    }

    return m;
}

export function parseCssTransform( raw: string ): ParsedTransformFn[] | null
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

export function decompose2DTransformPose( parsed: ParsedTransformFn[]): PolarPoseTuple | null
{
    let m: Matrix2D = [ 1, 0, 0, 1, 0, 0 ];

    for( const [ fnName, args ] of parsed )
    {
        const lower  = fnName.toLowerCase();
        const n      = args.length;
        const noUnit = args.every(( g ) => g[ 1 ] === '' );
        const v0     = args[ 0 ]![ 0 ];
        const v1     = args[ 1 ]?.[ 0 ];

        if( lower === 'matrix' && n === 6 && noUnit )
        {
            m = multiplyMatrix2D( m, [ v0, v1!, args[ 2 ]![ 0 ], args[ 3 ]![ 0 ], args[ 4 ]![ 0 ], args[ 5 ]![ 0 ] ]);
        }
        else if( lower.startsWith( 'translate' ) && args.every(( g ) => /^(px)?$/i.test( g[ 1 ])))
        {
            const s = lower.slice( 9 );

            if(( !s && n <= 2 ) || (( s === 'x' || s === 'y' ) && n === 1 ) || ( s === '3d' && n === 3 && abs( args[ 2 ]![ 0 ]) <= 1e-6 ))
            {
                m = multiplyMatrix2D( m, [ 1, 0, 0, 1, s === 'y' ? 0 : v0, s === 'x' ? 0 : ( s === 'y' ? v0 : ( v1 ?? 0 )) ]);
            }
            else { return null }
        }
        else if( lower.startsWith( 'scale' ) && noUnit )
        {
            const s = lower.slice( 5 );

            if(( !s && ( n === 1 || n === 2 )) || (( s === 'x' || s === 'y' ) && n === 1 ))
            {
                m = multiplyMatrix2D( m, [ s === 'y' ? 1 : v0, 0, 0, s === 'x' ? 1 : ( v1 ?? v0 ), 0, 0 ]);
            }
            else { return null }
        }
        else if(( lower === 'rotate' || lower === 'rotatez' ) && n === 1 )
        {
            const u = args[ 0 ]![ 1 ].toLowerCase();
            const k = ANGLE_UNITS_DEG[ u ] ?? 0;

            if( !k && ( u !== '' || v0 !== 0 )){ return null }

            const rad = ( v0 * k ) / DEG_PER_RAD;
            const cs  = cos( rad );
            const sn  = sin( rad );
            m         = multiplyMatrix2D( m, [ cs, sn, -sn, cs, 0, 0 ]);
        }
        else { return null }
    }

    const [ a, b, c, d, tx, ty ] = m;
    const sx                     = hypot( a, b );
    const sy                     = ( a * d - b * c ) < 0 ? -hypot( c, d ) : hypot( c, d );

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
                    : ( isMat3d ? ( j === 0 || j === 5 || j === 10 || j === 15 ? 1 : 0 ) : ( isScale ? ( unit === '%' ? 100 : 1 ) : 0 )),
                unit
            ])
        ];
    });
}

export function interpolateCssTransform( fromTransform: string, toTransform: string, t: number ): string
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

function parseTranslateArg( token: string | undefined, refSize: number ): number
{
    const match = token ? TRANSLATE_ARG_RE.exec( token.trim()) : null;
    const num   = match ? Number( match[ 1 ]) : NaN;

    return isFin( num ) ? ( match![ 2 ] === '%' ? ( num / 100 ) * refSize : num ) : 0;
}

export function parseTransformTranslateOffsets(
    rawTransform: string | undefined,
    boxW: number,
    boxH: number
): readonly [ number, number ]
{
    let tx = 0;
    let ty = 0;

    if( rawTransform && rawTransform !== 'none' )
    {
        for( const m of rawTransform.matchAll( /([a-z0-9]+)\(([^)]*)\)/gi ))
        {
            const fn   = m[ 1 ]!.toLowerCase();
            const args = m[ 2 ]!.trim().split( /[\s,]+/ );

            if( fn === 'translatey' )
            {
                ty += parseTranslateArg( args[ 0 ], boxH );
            }
            else if( fn === 'translatex' || fn === 'translate' || fn === 'translate3d' )
            {
                tx += parseTranslateArg( args[ 0 ], boxW );

                if( fn !== 'translatex' ){ ty += parseTranslateArg( args[ 1 ], boxH ) }
            }
            else if(( fn === 'matrix' && args.length >= 6 ) || ( fn === 'matrix3d' && args.length >= 16 ))
            {
                const idx = fn === 'matrix' ? 4 : 12;
                const mx  = Number( args[ idx ]);
                const my  = Number( args[ idx + 1 ]);

                if( isFin( mx )){ tx += mx }

                if( isFin( my )){ ty += my }
            }
        }
    }

    return [ tx, ty ];
}

export function isWarpingTransform( tf: string ): boolean
{
    const m = /^matrix\(([^,]+),([^,]+),([^,]+),([^,]+),[^,)]+,[^,)]+\)$/.exec( tf.replace( /\s+/g, '' ));

    return m
        ? +m[ 1 ]! !== 1 || +m[ 2 ]! !== 0 || +m[ 3 ]! !== 0 || +m[ 4 ]! !== 1
        : tf !== 'none' && !/^\s*(translate[XYZ3d]*\([^)]*\)\s*)+$/i.test( tf );
}
