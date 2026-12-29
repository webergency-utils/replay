import { REPLAY_PROTOCOL_VERSION } from '../constants';
import type
{
    DecodedReplayFrame,
    ReplayDecodeContext,
    ReplayEvent,
    ReplayRecording,
    VisualBox,
    VisualStyleRecord
}
    from '../types';
import
{
    BOX_BOOL_KEYS,
    BOX_FLAG_CLIP_X,
    BOX_FLAG_CLIP_Y,
    BOX_FLAG_INLINE,
    BOX_FLAG_MULTIPLE,
    BOX_FLAG_RANGE_BOUNDS,
    BOX_OPT_KEYS,
    ERROR_OPT_KEYS,
    ERROR_SOURCES,
    KF_KEYS,
    KF_STR_MASK,
    MOVE_NUM_KEYS,
    OP_MIN_LEN,
    OP_NAMES,
    STAT_KEYS,
    STYLE_PROP_KEYS,
    TARGET_SEL_KEYS,
    checkAnimTiming,
    fail,
    forEachExt,
    isArr,
    isFin,
    isGzipBytes,
    isInt,
    isPlainObj,
    isUint8,
    rnd,
    seedScrollBoxes,
    stepScroll
}
    from './constants';
import type { StringResolver } from './constants';

const UTF8_DECODER         = /* @__PURE__ */ new TextDecoder();
const retiredSessionsByCtx = /* @__PURE__ */ new WeakMap<ReplayDecodeContext, Set<string>>();
const stagedSessionsByCtx  = /* @__PURE__ */ new WeakMap<ReplayDecodeContext, Map<string, Map<number, ReplayRecording>>>();
const standaloneSeenByCtx  = /* @__PURE__ */ new WeakSet<ReplayDecodeContext>();

function failDict( detail: string ): never
{
    fail( `Missing ${detail} in ReplayDecodeContext dictionary` );
}

function failTrunc( kind = 'event' ): never
{
    fail( `Truncated ${kind} tuple` );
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

function setTri( dst: Record<string, unknown>, key: string, bits: number ): void
{
    const c = asRangeInt( bits & 3, 2, 'tri-state' );

    if( c > 0 ){ dst[ key ] = c === 2 }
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

function decodeBox( raw: unknown, resolveStr: StringResolver ): VisualBox
{
    const t                                                   = asTuple( raw, 9, 'box' );
    const [ id, tagId, x, y, w, h, styleId, order, rawFlags ] = t;
    const flags                                               = asInt( rawFlags, true );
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

    if( flags & BOX_FLAG_CLIP_X ){ box.clipX = true }

    if( flags & BOX_FLAG_CLIP_Y ){ box.clipY = true }

    if( flags & BOX_FLAG_MULTIPLE ){ box.multiple = true }

    setTri( boxRec, 'fixed', flags >> 5 );
    setTri( boxRec, 'checked', flags >> 7 );
    const nextIdx = unpackMask( boxRec, BOX_OPT_KEYS, t, 9, flags, 9, 0x7f0, resolveStr, 'box' );

    if( flags & BOX_FLAG_RANGE_BOUNDS ){ box.rangeBounds = resolveStr( slotAt( t, nextIdx, 'box' )) }

    return box;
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
    standaloneSeenByCtx.delete( context );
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
    const frame                 = parseReplayRecordingInput( input );
    const validatedFn           = validateFrameEnvelope( frame );
    const existingStrings       = decodeContext ? decodeContext.strings : [];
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

    const stagedStyles            = new Map<number, VisualStyleRecord>();
    const addedStyleIds: number[] = [];
    const getStyle                = ( id: number ): VisualStyleRecord | undefined => stagedStyles.get( id ) ?? baseStyles[ id ];

    if( frame.sy !== undefined )
    {
        for( const rawStyle of asArr( frame.sy ))
        {
            const t       = asTuple( rawStyle, 2, 'style' );
            const styleId = asInt( t[ 0 ], true );

            if( styleId === 0 ){ fail( 'Invalid styleId' ) }

            const extRaw                 = t[ 1 ];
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

    const reqBoxStyles          = isContDelta;
    const events: ReplayEvent[] = [];
    const scrollAcc             = new Map<number, [ number, number ]>();
    const decodeBoxList         = ( raw: unknown ): VisualBox[] =>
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
        const t                                                      = asTuple( rawEv, 2 );
        const [ rawOp, rawDt, a2, a3, a4, a5, a6, a7, a8, a9, a10 ] = t;
        const op                                                     = asInt( rawOp );
        const minLen                                                 = OP_MIN_LEN[ op ];
        ts                                                          += asInt( rawDt, true );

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
                        const mt                          = asTuple( raw, 2, 'move' );
                        const out: Record<string, unknown> = { id : asNum( mt[ 0 ]) };
                        const mask                        = asInt( mt[ 1 ], true );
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
                        const kt                          = asTuple( raw, 2, 'keyframe' );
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
    const decoded: DecodedReplayFrame =
    {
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

function retireAndResetSession(
    context: ReplayDecodeContext,
    retired: Set<string> | undefined,
    nextSid: string | undefined
): void
{
    const oldSid = context.sessionId!;

    if( !retired )
    {
        retired = new Set();
        retiredSessionsByCtx.set( context, retired );
    }

    if( retired.size >= 64 )
    {
        const oldest = retired.values().next().value;

        if( oldest !== undefined ){ retired.delete( oldest ) }
    }

    retired.add( oldSid );

    if( nextSid !== undefined ){ stagedSessionsByCtx.get( context )?.delete( nextSid ) }

    clearContextData( context );
    standaloneSeenByCtx.delete( context );
    context.sessionId = nextSid;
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

        const hadPrior = !isSessionChange && (
            standaloneSeenByCtx.has( decodeContext )
            || decodeContext.strings.length > 0
            || Object.keys( decodeContext.styles ).length > 0
            || decodeContext.nextExpectedFrameNumber > 1
        );
        const decoded = decodeReplayFrame( validated );

        if( hadPrior ){ decoded.dictReset = true }

        if( isSessionChange ){ retireAndResetSession( decodeContext, retiredSessions, validated.sid ) }
        else if( decodeContext.sessionId == null && validated.sid !== undefined )
        {
            decodeContext.sessionId = validated.sid;
        }

        standaloneSeenByCtx.add( decodeContext );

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

    const stagedMap                     = isSessionChange ? stagedSessionsByCtx.get( decodeContext ) : undefined;
    const stagedForId                   = isSessionChange && validated.sid !== undefined ? stagedMap?.get( validated.sid ) : undefined;
    const bufferedSource                = isSessionChange ? stagedForId : pending;
    const drained: DecodedReplayFrame[] = [ decodeReplayFrame( validated, workCtx ) ];
    let curFn                           = fn;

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
        retireAndResetSession( decodeContext, retiredSessions, validated.sid );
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
