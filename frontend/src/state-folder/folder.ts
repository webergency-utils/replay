import
{
    KF_NUM_KEYS,
    OP_NAMES,
    cloneVisualStyleRecord
}
    from '../codec';
import { DEFAULT_BANNER_DURATION_MS } from '../constants';
import { clamp01, roundClean } from '../internal/transform-math';
import type
{
    FoldedViewportState,
    ReplayAnimationEvent,
    ReplayAnimationKeyframe,
    ReplayErrorEvent,
    ReplayEvent,
    ReplayFlawEvent,
    ReplayScrollEvent,
    ReplaySnapshotEvent,
    VisualBox
}
    from '../types';
import
{
    evaluateCssEasing,
    interpolateAnimationKeyframeAt,
    sortKeyframesIfNeeded
}
    from './easing-color';
import { eventEndTs } from './keyframer';

const [
    T_SNAP, T_PATCH, T_PTR, T_CLICK, T_SCROLL, T_RESIZE, T_INPUT, T_ERR, T_ANIM, T_FLAW, T_HOVER
] = OP_NAMES;

const { max, min, abs }     = Math;
const { isFinite : isFin }   = Number;
const BANNER_MS              = DEFAULT_BANNER_DURATION_MS;
const POINTER_GLIDE_MAX_MS   = 100;
const SCROLL_GLIDE_MAX_MS    = 160;
const MOVE_KEYS              = [ ...KF_NUM_KEYS, 'order', 'parentId', 'fixed' ] as const;

export type FoldEventsOptions
    =
        {
            startIndex? : number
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

function retainInPlace<T>( arr: T[], keep: ( item: T ) => boolean ): void
{
    let w = 0;

    for( let i = 0; i < arr.length; i++ )
    {
        if( keep( arr[ i ]! )){ arr[ w++ ] = arr[ i ]! }
    }

    arr.length = w;
}

function isBannerActiveAt( evTimestamp: number, targetTimeMs: number ): boolean
{
    return targetTimeMs >= evTimestamp && targetTimeMs <= evTimestamp + BANNER_MS;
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

export function applyKeyframeGeometryToBox(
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

function cancelAnimationsForTarget(
    inFlightAnimations: ReplayAnimationEvent[],
    targetId: number,
    keepLoops = false
): void
{
    if( inFlightAnimations.length > 0 )
    {
        retainInPlace( inFlightAnimations, ( anim ) => anim.targetId !== targetId || ( keepLoops && anim.periodMs != null ));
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
            if( boxes.has( upsert.id ))
            {
                cancelAnimationsForTarget( inFlightAnimations, upsert.id, true );
            }

            boxes.set( upsert.id, cloneVisualBox( upsert ));
            owned?.add( upsert.id );
        }

        for( const move of ev.moves )
        {
            cancelAnimationsForTarget( inFlightAnimations, move.id, true );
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

function applyActiveAnimationsToView( view: FoldedViewportState, targetTimeMs: number ): void
{
    if( view.activeAnimations.length === 0 ){ return }

    const owned = new Set<number>();

    for( const anim of view.activeAnimations )
    {
        applyKeyframeGeometryToBox(
            view.boxes.get( anim.targetId ),
            interpolateAnimationKeyframeAt( anim, targetTimeMs ),
            view.boxes,
            owned
        );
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
    retainInPlace( anims, ( anim ) => targetTimeMs < anim.timestamp + anim.duration );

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

// Smooth-scroll samples are emitted on scroll/scrollend; interpolate short gaps (<= 160ms) so seeks glide smoothly.
function glideScroll(
    state: FoldedViewportState,
    events: readonly ReplayEvent[],
    fromIdx: number,
    targetTimeMs: number,
    sorted: boolean
): void
{
    if( !isFin( targetTimeMs )){ return }

    let prevWinT     = -Infinity;
    let prevWinX     = state.scrollX;
    let prevWinY     = state.scrollY;
    let nextWinT     = Infinity;
    let nextWinX     = 0;
    let nextWinY     = 0;
    let nextSnapT    = Infinity;
    const prevByBox  = new Map<number, ReplayScrollEvent>();
    const nextByBox  = new Map<number, ReplayScrollEvent>();
    let prevSnapT    = -Infinity;
    const acceptNext = ( ev: ReplayScrollEvent ): void =>
    {
        if( ev.targetId == null )
        {
            if( ev.timestamp < nextWinT )
            {
                nextWinT = ev.timestamp;
                nextWinX = ev.scrollX;
                nextWinY = ev.scrollY;
            }
        }
        else
        {
            const cur = nextByBox.get( ev.targetId );

            if( !cur || ev.timestamp < cur.timestamp ){ nextByBox.set( ev.targetId, ev ) }
        }
    };

    if( sorted )
    {
        for( let i = fromIdx; i < events.length; i++ )
        {
            const ev = events[ i ]!;

            if( ev.timestamp - targetTimeMs > SCROLL_GLIDE_MAX_MS || ev.type === T_SNAP ){ break }

            if( ev.type === T_SCROLL && ev.timestamp > targetTimeMs ){ acceptNext( ev ) }
        }

        if( nextWinT < Infinity || nextByBox.size > 0 )
        {
            for( let i = fromIdx - 1; i >= 0; i-- )
            {
                const ev = events[ i ]!;

                if( targetTimeMs - ev.timestamp > SCROLL_GLIDE_MAX_MS ){ break }

                if( ev.type === T_SNAP )
                {
                    if( prevWinT === -Infinity )
                    {
                        prevWinT = ev.timestamp;
                        prevWinX = ev.scrollX;
                        prevWinY = ev.scrollY;
                    }

                    prevSnapT = ev.timestamp;

                    break;
                }

                if( ev.type === T_SCROLL )
                {
                    if( ev.targetId == null && prevWinT === -Infinity )
                    {
                        prevWinT = ev.timestamp;
                        prevWinX = ev.scrollX;
                        prevWinY = ev.scrollY;
                    }
                    else if( ev.targetId != null && !prevByBox.has( ev.targetId ))
                    {
                        prevByBox.set( ev.targetId, ev );
                    }
                }
            }
        }
    }
    else
    {
        for( const ev of events )
        {
            if( ev.type === T_SNAP )
            {
                if( ev.timestamp <= targetTimeMs && ev.timestamp >= prevSnapT ){ prevSnapT = ev.timestamp }

                if( ev.timestamp <= targetTimeMs && ev.timestamp >= prevWinT )
                {
                    prevWinT = ev.timestamp;
                    prevWinX = ev.scrollX;
                    prevWinY = ev.scrollY;
                }
                else if( ev.timestamp > targetTimeMs && ev.timestamp < nextSnapT )
                {
                    nextSnapT = ev.timestamp;
                }
            }
            else if( ev.type === T_SCROLL )
            {
                if( ev.timestamp <= targetTimeMs )
                {
                    if( ev.targetId == null && ev.timestamp >= prevWinT )
                    {
                        prevWinT = ev.timestamp;
                        prevWinX = ev.scrollX;
                        prevWinY = ev.scrollY;
                    }
                    else if( ev.targetId != null )
                    {
                        const cur = prevByBox.get( ev.targetId );

                        if( !cur || ev.timestamp >= cur.timestamp ){ prevByBox.set( ev.targetId, ev ) }
                    }
                }
                else if( ev.timestamp - targetTimeMs <= SCROLL_GLIDE_MAX_MS )
                {
                    acceptNext( ev );
                }
            }
        }
    }

    const winSpan = nextWinT - prevWinT;

    if( nextWinT < nextSnapT && prevWinT > -Infinity && winSpan > 0 && winSpan <= SCROLL_GLIDE_MAX_MS && targetTimeMs > prevWinT )
    {
        const u       = ( targetTimeMs - prevWinT ) / winSpan;
        state.scrollX = prevWinX + ( nextWinX - prevWinX ) * u;
        state.scrollY = prevWinY + ( nextWinY - prevWinY ) * u;
    }

    for( const [ targetId, nextEv ] of nextByBox )
    {
        if( nextEv.timestamp >= nextSnapT ){ continue }

        const box = state.boxes.get( targetId );

        if( !box ){ continue }

        const prevEv = prevByBox.get( targetId );
        const prevT  = ( prevEv && prevEv.timestamp >= prevSnapT ) ? prevEv.timestamp : prevSnapT;

        if( prevT === -Infinity ){ continue }

        const span = nextEv.timestamp - prevT;

        if( span <= 0 || span > SCROLL_GLIDE_MAX_MS || targetTimeMs <= prevT ){ continue }

        const u           = ( targetTimeMs - prevT ) / span;
        const cloned      = cloneVisualBox( box );
        cloned.scrollLeft = ( box.scrollLeft ?? 0 ) + ( nextEv.scrollX - ( box.scrollLeft ?? 0 )) * u;
        cloned.scrollTop  = ( box.scrollTop ?? 0 ) + ( nextEv.scrollY - ( box.scrollTop ?? 0 )) * u;
        state.boxes.set( targetId, cloned );
    }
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
    applyActiveAnimationsToView( view, targetTimeMs );
    glidePointer( view, events, nextIdx, targetTimeMs, false );
    glideScroll( view, events, nextIdx, targetTimeMs, false );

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

    const nearest                        = ( targetTimeMs: number ): number => findNearestKeyframeIndex( events, targetTimeMs, kfIndices );
    let curState: FoldedViewportState | null = null;
    let curKfIdx                         = -2;
    let curNextIdx                       = 0;
    let curTimeMs                        = -Infinity;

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
                applyActiveAnimationsToView( view, targetTimeMs );
                glidePointer( view, events, idx, targetTimeMs, streamSorted );
                glideScroll( view, events, idx, targetTimeMs, streamSorted );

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

    const easedProgress                        = evaluateCssEasing( animation.easing, rawProgress );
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
