import { REPLAY_PROTOCOL_VERSION } from '../constants';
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
    ReplayEvent,
    ReplayRecording,
    SessionDictionaryState,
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
    OP_NAMES,
    STAT_KEYS,
    TARGET_SEL_KEYS,
    checkAnimTiming,
    encTri,
    fail,
    forEachExt,
    forEachStyleProp,
    getAnimFlags,
    isArr,
    packMask,
    rnd,
    seedScrollBoxes,
    stepScroll
}
    from './constants';
import type { StringInterner } from './constants';
import { measureJsonValBytes } from './size';

const [
    T_SNAP, T_PATCH, T_PTR, T_CLICK, T_SCROLL, T_RESIZE, T_INPUT, T_ERR, T_ANIM, T_FLAW, T_HOVER
] = OP_NAMES;

function packStyleExt( ext: VisualStyleRecord[ 'ext' ]): number | number[]
{
    if( ext == null ){ return 0 }

    if( isArr( ext )){ return ext.length > 0 ? [ ...ext ] : 0 }

    return ext;
}

export function expandTransitiveStyleIds(
    styles: Record<number, VisualStyleRecord>,
    seedIds: Iterable<number>
): Set<number>
{
    const expanded        = new Set<number>();
    const queue: number[] = [];
    const enqueue         = ( id: number ): void =>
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

    if( box.clipX ){ flags |= BOX_FLAG_CLIP_X }

    if( box.clipY ){ flags |= BOX_FLAG_CLIP_Y }

    if( box.multiple ){ flags |= BOX_FLAG_MULTIPLE }

    const tail: unknown[] = [];
    flags |= packMask( box as unknown as Record<string, unknown>, BOX_OPT_KEYS, tail, 9, 0x7f0, intern );

    if( box.rangeBounds != null )
    {
        flags |= BOX_FLAG_RANGE_BOUNDS;
        tail.push( intern( box.rangeBounds ));
    }

    return [ box.id, intern( box.tag ), box.x, box.y, box.w, box.h, box.styleId, box.order, flags, ...tail ];
}

function pushTargetSelTail(
    tuple: unknown[],
    ev: { targetId? : number, selector? : string },
    intern: StringInterner
): void
{
    const tail: unknown[] = [];
    const fl              = packMask( ev as unknown as Record<string, unknown>, TARGET_SEL_KEYS, tail, 0, 2, intern );

    if( fl > 0 ){ tuple.push( fl, ...tail ) }
}

function safeStringifyMeta( meta: Record<string, unknown> ): string
{
    try
    {
        const json = JSON.stringify( meta );

        return typeof json === 'string' && json[ 0 ] === '{' ? json : '{}';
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
    const dict                            = sessionDict ?? createSessionDictionaryState();
    const { stringToId, emittedStyleIds } = dict;
    const stringBase                      = dict.nextStringId;
    const stagedStrings                   = new Map<string, number>();
    const stagedStyleIds                  = new Set<number>();
    let stagedNextStringId                = stringBase;
    let nextRootStyleKey                  = dict.emittedRootStyleKey;
    const addedStrings: string[]          = [];

    const intern: StringInterner = ( value: string ): number =>
    {
        const existing = stringToId.get( value ) ?? stagedStrings.get( value );

        if( existing != null ){ return existing }

        const id = stagedNextStringId++;
        stagedStrings.set( value, id );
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
        const rec = id <= 0 || emittedStyleIds.has( id ) || stagedStyleIds.has( id ) ? undefined : decoded.styles[ id ];

        if( !rec ){ continue }

        sy.push([ id, packStyleExt( rec.ext ), ...packStyle( rec ) ]);
        stagedStyleIds.add( id );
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

        if( !sessionDict || nextRootStyleKey !== rKey )
        {
            rs               = packStyle( decoded.rootStyle! );
            nextRootStyleKey = rKey;
        }
    }
    else if( sessionDict && nextRootStyleKey !== null && nextRootStyleKey !== '' )
    {
        rs               = [];
        nextRootStyleKey = '';
    }

    const e: CompactEventTuple[] = [];
    const scrollAcc              = new Map<number, [ number, number ]>();
    let prevQTs                  = 0;
    let prevPtrX                 = 0;
    let prevPtrY                 = 0;

    for( const ev of decoded.events )
    {
        const qTs          = Math.max( prevQTs, rnd( ev.timestamp ));
        const t: unknown[] = [ OP_NAMES.indexOf( ev.type ), qTs - prevQTs ];
        prevQTs            = qTs;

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
                let mask              = packMask( ev as unknown as Record<string, unknown>, ERROR_OPT_KEYS, tail, 0, 3, intern );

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
    const frame: ReplayRecording =
    {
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

    const baseLen = measureJsonValBytes( frame ) - 1;
    frame.st[ 6 ] = baseLen + String( baseLen + String( baseLen + 1 ).length ).length;

    if( sessionDict )
    {
        for( const [ value, id ] of stagedStrings ){ stringToId.set( value, id ) }

        dict.nextStringId = stagedNextStringId;

        for( const id of stagedStyleIds ){ emittedStyleIds.add( id ) }

        dict.emittedRootStyleKey = nextRootStyleKey;
    }

    return frame;
}
