import { isFocusRingOnlyStyleDiff } from '../flaws';
import { childElementsOf, isInRootOrShadow } from '../scanner';
import { safeMatches } from '../styles';
import type { ReplayEvent, VisualBox, VisualStyleRecord } from '../types';
import
{
    CSS_UI_DIRTY_DEPTH,
    CSS_UI_DIRTY_LIMIT,
    HOVER_DIRTY_CAP,
    HOVER_FULL_DEPTH,
    HOVER_SAMPLE_CAP,
    HOVER_SELF_DEPTH,
    HOVER_SUPPRESS_MS,
    T_HOVER,
    T_PTR,
    clearCols,
    deleteFromCols,
    fromIter,
    isNaN,
    makePatch,
    max,
    min,
    round,
    takeAll
}
    from './error-redactor';

export type HoverControllerHooks
=
{
    isRecording           : () => boolean
    now                   : () => number
    getWatermarkTs        : () => number
    getPointerThrottleMs  : () => number
    inRoot                : ( el: Element | null | undefined ) => el is Element
    isConnectedInRoot     : ( el: Element | null | undefined ) => el is Element
    isIgnored             : ( el: Element | null | undefined ) => boolean
    isBoxHidden           : ( id: number ) => boolean
    isElOrAncHidden       : ( el: Element ) => boolean
    peekNodeId            : ( el: Element ) => number | undefined
    getKnownBox           : ( id: number ) => VisualBox | undefined
    getKnownElement       : ( id: number ) => Element | undefined
    getRetainedChildIds   : ( parentId: number | null ) => Iterable<number> | undefined
    walkToRoot            : ( start: Element | null, visit: ( el: Element, id: number | undefined ) => boolean | void ) => void
    saveKnownBox          : ( box: VisualBox, syncTs?: number, syncScan?: boolean ) => void
    setLastBoxSyncTs      : ( id: number, ts: number ) => void
    sampleHoverStyle      : ( el: Element ) => number
    resolveStyle          : ( styleId: number ) => VisualStyleRecord | undefined
    isInFlightMotion      : ( id: number ) => boolean
    hasActiveTransition   : ( id: number ) => boolean
    hasRunningTransition  : ( el: Element ) => boolean
    markElementStyleDirty : ( el: Element, fromMutation?: boolean ) => void
    clearDirtyStyleEl     : ( el: Element ) => void
    scheduleIdleWork      : () => void
    pushEvent             : ( ev: ReplayEvent ) => void
};

export class HoverController
{
    #hooks              : HoverControllerHooks;
    #lastHoveredIds     : number[] = [];
    #lastHoverTs        = -Infinity;
    #pendingHover       = new Set<Element>();
    #pendingHoverRec    = new Set<Element>();
    #pendingHoverChain  = new Set<Element>();
    #hoverTainted       = new Set<Element>();
    #hoverCleanEls      = new WeakSet<Element>();
    #suppressHover      = false;
    #hoverSuppressTimer : ReturnType<typeof setTimeout> | null = null;
    #scrollTaintedUntil = new Map<number, number>();
    #scrollHoverFirstIds = new Set<number>();
    #lastScrollWall     = -Infinity;
    #lastPtrWall        = -Infinity;
    #ptrX               = NaN;
    #ptrY               = NaN;

    constructor( hooks: HoverControllerHooks )
    {
        this.#hooks = hooks;
    }

    get lastHoveredIds(): number[] { return this.#lastHoveredIds }

    get lastHoverTs(): number { return this.#lastHoverTs }

    get suppressHover(): boolean { return this.#suppressHover }

    get ptrX(): number { return this.#ptrX }

    get ptrY(): number { return this.#ptrY }

    hasPendingWork(): boolean
    {
        return Boolean( this.#pendingHover.size || this.#pendingHoverRec.size || this.#pendingHoverChain.size );
    }

    reset(): void
    {
        this.#lastHoveredIds = [];
        this.#hoverCleanEls  = new WeakSet();
        this.#lastPtrWall    = this.#lastScrollWall = this.#lastHoverTs = -Infinity;
        this.#ptrX           = this.#ptrY = NaN;
        this.#suppressHover  = false;
        clearCols([
            this.#pendingHover,
            this.#pendingHoverRec,
            this.#pendingHoverChain,
            this.#hoverTainted,
            this.#scrollTaintedUntil,
            this.#scrollHoverFirstIds
        ]);
    }

    clearQueuesOnStop(): void
    {
        clearCols([
            this.#pendingHover,
            this.#pendingHoverRec,
            this.#pendingHoverChain,
            this.#hoverTainted,
            this.#scrollTaintedUntil,
            this.#scrollHoverFirstIds
        ]);
    }

    clearHoverClean(): void
    {
        this.#hoverCleanEls = new WeakSet();
    }

    clearHoverCleanEl( el: Element ): void
    {
        this.#hoverCleanEls.delete( el );
    }

    clearSuppressTimer(): void
    {
        clearTimeout( this.#hoverSuppressTimer ?? undefined );
        this.#hoverSuppressTimer = null;
    }

    onElementEvicted( el: Element ): void
    {
        deleteFromCols([ this.#pendingHover, this.#pendingHoverRec, this.#pendingHoverChain, this.#hoverTainted ], el );
    }

    onBoxIdEvicted( boxId: number ): void
    {
        deleteFromCols([ this.#scrollTaintedUntil, this.#scrollHoverFirstIds ], boxId );
    }

    isParentHovered( box?: VisualBox ): boolean
    {
        return box?.parentId !== undefined && this.#lastHoveredIds.includes( box.parentId );
    }

    isElHovered( el: Element, box?: VisualBox ): boolean
    {
        return safeMatches( el, ':hover' ) || this.isParentHovered( box );
    }

    addHoveredId( id: number ): void
    {
        if( !this.#lastHoveredIds.includes( id ))
        {
            const next           = [ ...this.#lastHoveredIds, id ];
            const nowTs          = this.#hooks.now();
            const ts             = this.#lastHoverTs >= 0 ? max( 0, this.#hooks.getWatermarkTs(), min( nowTs, this.#lastHoverTs )) : nowTs;
            this.#lastHoveredIds = next;
            this.#lastHoverTs    = ts;
            this.#hooks.pushEvent({
                type       : T_HOVER,
                timestamp  : ts,
                targetId   : next[ 0 ] ?? null,
                hoveredIds : next
            });
        }
    }

    setScrollTainted( id: number, untilWall: number ): void
    {
        this.#scrollTaintedUntil.set( id, untilWall );
    }

    clearScrollTainted( id: number ): void
    {
        this.#scrollTaintedUntil.delete( id );
    }

    hasScrollHoverFirst( id: number ): boolean
    {
        return this.#scrollHoverFirstIds.has( id );
    }

    addScrollHoverFirst( id: number ): void
    {
        this.#scrollHoverFirstIds.add( id );
    }

    pruneScrollHoverFirst( el: Element | undefined, boxId: number ): void
    {
        if(
            this.#scrollHoverFirstIds.has( boxId )
            && el
            && !safeMatches( el, ':hover' )
            && ( this.#scrollTaintedUntil.get( boxId ) ?? 0 ) <= Date.now()
        )
        {
            this.#scrollHoverFirstIds.delete( boxId );
        }
    }

    addHoverTainted( el: Element ): void
    {
        this.#hoverTainted.add( el );
    }

    enqueuePendingHoverIfNeeded( el: Element, clearClean: boolean ): void
    {
        if( clearClean ){ this.#hoverCleanEls.delete( el ) }

        this.#pendingHover.add( el );
    }

    pruneDisconnectedTainted(): void
    {
        for( const hEl of fromIter( this.#hoverTainted ))
        {
            if( !this.#hooks.isConnectedInRoot( hEl ) || this.#hooks.isIgnored( hEl )){ this.#hoverTainted.delete( hEl ) }
        }
    }

    shouldPreserveHoverStyle( boxId: number, el: Element, prev: VisualBox, nowMs: number, hasInherited: boolean ): boolean
    {
        if( this.#scrollHoverFirstIds.has( boxId )){ return false }

        const until   = this.#scrollTaintedUntil.get( boxId );
        const tainted = until !== undefined && nowMs < until;

        if( until !== undefined && !tainted ){ this.#scrollTaintedUntil.delete( boxId ) }

        return (
            this.#suppressHover
            || tainted
            || hasInherited
            || this.#lastHoveredIds.includes( boxId )
            || this.isElHovered( el, prev )
        );
    }

    ingestDiscoveredHovered( hoverEls: Iterable<Element> ): void
    {
        if( this.#suppressHover ){ return }

        for( const el of hoverEls )
        {
            const id = this.#hooks.peekNodeId( el );

            if( id !== undefined && !this.#scrollHoverFirstIds.has( id )){ this.#hoverTainted.add( el ) }
        }
    }

    reconcileBoxHoverOnScan( box: VisualBox, prev: VisualBox | undefined, el: Element | undefined, realMut: boolean ): void
    {
        const isFocusDiff = ( aId: number, bId: number ): boolean =>
        {
            const a = this.#hooks.resolveStyle( aId );
            const b = this.#hooks.resolveStyle( bId );

            return Boolean( a && b && isFocusRingOnlyStyleDiff( a, b ));
        };

        // Resting style changed under a known hover style: the hover style is stale, resample lazily instead of carrying it over
        if(
            el && prev?.hoverStyleId !== undefined &&
            box.styleId !== prev.styleId &&
            box.styleId !== prev.hoverStyleId &&
            !isFocusDiff( prev.styleId, box.styleId )
        )
        {
            if( realMut || ( !safeMatches( el, ':hover' ) && !this.#hooks.hasRunningTransition( el )))
            {
                delete box.hoverStyleId;
                this.#hoverCleanEls.delete( el );
                this.#pendingHover.add( el );
            }
            else
            {
                box.styleId      = prev.styleId;
                box.hoverStyleId = prev.hoverStyleId;
            }
        }
        else
        {
            box.hoverStyleId ??= prev?.hoverStyleId;
        }

        if( prev && el && !realMut && !this.#suppressHover && safeMatches( el, ':hover' ))
        {
            if(
                prev.hoverStyleId !== undefined
                    ? ( box.styleId === prev.hoverStyleId || isFocusDiff( prev.hoverStyleId, box.styleId ))
                    : ( !this.#hoverTainted.has( el ) && !this.#hoverCleanEls.has( el ) && box.styleId !== prev.styleId && !isFocusDiff( prev.styleId, box.styleId ))
            )
            {
                box.hoverStyleId = box.styleId;
                box.styleId      = prev.styleId;
                this.#hoverTainted.add( el );
            }
        }
    }

    resolveRestingHoverState(
        el: Element,
        targetId: number,
        prevBox: VisualBox,
        sampled: number
    ): { keepRest : boolean, hoverId : number | undefined }
    {
        const pHover    = this.isParentHovered( prevBox ) && sampled !== prevBox.styleId;
        const isHovered = !this.#suppressHover && ( safeMatches( el, ':hover' ) || pHover );
        const keepRest  = isHovered && !this.#scrollHoverFirstIds.has( targetId );

        if( pHover ){ this.addHoveredId( targetId ) }

        const hoverId = keepRest ? ( sampled !== prevBox.styleId ? sampled : undefined ) : prevBox.hoverStyleId;

        return { keepRest : keepRest, hoverId : hoverId };
    }

    // CSS-only UI (`:hover > .menu { display }`, `:focus-within`, `:active`) changes without any DOM mutation:
    // force the nearest descendants (including display:none ones, which are not retained) through the next dirty scan
    dirtyDescendants( start: Element, limit: number, maxDepth: number ): number
    {
        let used             = 0;
        let level: Element[] = [ start ];

        for( let d = 0; d < maxDepth && level.length > 0; d++ )
        {
            const next: Element[] = [];

            for( const parent of level )
            {
                for( const child of childElementsOf( parent ))
                {
                    if( used >= limit ){ return used }

                    if( this.#hooks.isIgnored( child )){ continue }

                    used += 1;
                    this.#hooks.markElementStyleDirty( child, false );
                    next.push( child );
                }
            }

            level = next;
        }

        return used;
    }

    dirtyHoverDescendants( ids: readonly number[]): void
    {
        let budget = HOVER_DIRTY_CAP;

        for( const id of ids.slice( 0, HOVER_SELF_DEPTH ))
        {
            const el = this.#hooks.getKnownElement( id );

            if( budget <= 0 ){ break }

            if( this.#hooks.isConnectedInRoot( el )){ budget -= this.dirtyDescendants( el, min( CSS_UI_DIRTY_LIMIT, budget ), CSS_UI_DIRTY_DEPTH ) }
        }

        if( budget < HOVER_DIRTY_CAP ){ this.#hooks.scheduleIdleWork() }
    }

    updateHoverTarget( startEl: Element | null, enqHover = false ): void
    {
        if( !this.#hooks.isRecording()){ return }

        const nextChain: number[] = [];

        if( this.#hooks.inRoot( startEl ))
        {
            this.#hooks.walkToRoot( startEl, ( _el, id ) =>
            {
                if( id !== undefined && this.#hooks.getKnownBox( id ) && !this.#hooks.isBoxHidden( id )){ nextChain.push( id ) }
            });

            let budget = HOVER_SAMPLE_CAP;

            // Nearest ancestors sample themselves and their retained children (group-hover),
            // children already carrying a hover style are followed one level deeper, farther ancestors sample only themselves.
            for( const [ depth, id ] of nextChain.slice( 0, HOVER_SELF_DEPTH ).entries())
            {
                const queue = [ id ];

                for( let qi = 0; qi < queue.length && budget > 0; qi++ )
                {
                    const cid  = queue[ qi ]!;
                    const cBox = this.#hooks.getKnownBox( cid );
                    const cEl  = this.#hooks.getKnownElement( cid );

                    if( !cBox || !this.#hooks.isConnectedInRoot( cEl ) || this.#hooks.isBoxHidden( cid )){ continue }

                    budget--;

                    if( enqHover && cBox.hoverStyleId === undefined && !this.#hoverCleanEls.has( cEl ))
                    {
                        this.#pendingHover.add( cEl );
                    }
                    else if( cid !== id && cBox.hoverStyleId !== undefined && !nextChain.includes( cid ))
                    {
                        this.#pendingHoverChain.add( cEl );

                        if( this.#lastHoveredIds.includes( cid )){ nextChain.push( cid ) }
                    }

                    const expand = cid === id ? depth < HOVER_FULL_DEPTH : ( cBox.hoverStyleId !== undefined && queue.length < 32 );

                    if( expand ){ queue.push( ...( this.#hooks.getRetainedChildIds( cid ) ?? [])) }
                }
            }

            if( this.#pendingHover.size > 0 || this.#pendingHoverChain.size > 0 ){ this.#hooks.scheduleIdleWork() }
        }

        if( this.#lastHoveredIds.length !== nextChain.length || !this.#lastHoveredIds.every(( v, i ) => v === nextChain[ i ]))
        {
            const prevChain = this.#lastHoveredIds;
            this.dirtyHoverDescendants([
                ...nextChain.filter(( id ) => !prevChain.includes( id )),
                ...prevChain.filter(( id ) => !nextChain.includes( id ))
            ]);
            this.#lastHoveredIds = nextChain;
            this.#lastHoverTs    = this.#hooks.now();
            this.#hooks.pushEvent({
                type       : T_HOVER,
                timestamp  : this.#lastHoverTs,
                targetId   : nextChain[ 0 ] ?? null,
                hoveredIds : nextChain
            });
        }
    }

    reevalPointerHover(): void
    {
        if( !this.#hooks.isRecording() || this.#suppressHover || isNaN( this.#ptrX ) || isNaN( this.#ptrY ) || typeof document.elementFromPoint !== 'function' ){ return }

        let el: Element | null;

        try
        {
            el = document.elementFromPoint( this.#ptrX, this.#ptrY ) ?? null;
        }
        catch
        {
            return;
        }

        const hit = el && this.#hooks.inRoot( el ) ? el : null;
        this.updateHoverTarget( hit, Boolean( hit ));
    }

    expireHoverSuppress(): boolean
    {
        if( !this.#suppressHover || Date.now() - this.#lastScrollWall <= HOVER_SUPPRESS_MS ){ return false }

        this.#suppressHover = false;

        return true;
    }

    armHoverSuppressTimer(): void
    {
        if( this.#hoverSuppressTimer !== null ){ return }

        this.#hoverSuppressTimer = setTimeout(() =>
        {
            this.#hoverSuppressTimer = null;

            if( !this.#hooks.isRecording() || !this.#suppressHover ){ return }

            if( this.expireHoverSuppress()){ this.reevalPointerHover() }
            else { this.armHoverSuppressTimer() }
        }, HOVER_SUPPRESS_MS + 20 );
    }

    onScroll( wall: number ): void
    {
        this.#lastScrollWall = wall;
        this.#suppressHover  = true;
        this.armHoverSuppressTimer();
    }

    onPointerMove( clientX: number, clientY: number ): void
    {
        if( clientX !== this.#ptrX || clientY !== this.#ptrY )
        {
            this.#suppressHover  = false;
            this.#lastScrollWall = -Infinity;
            this.#scrollTaintedUntil.clear();
            this.#ptrX           = clientX;
            this.#ptrY           = clientY;
        }

        this.expireHoverSuppress();

        const wall = Date.now();

        if( wall - this.#lastPtrWall >= this.#hooks.getPointerThrottleMs())
        {
            this.#lastPtrWall = wall;
            this.#hooks.pushEvent({ type : T_PTR, timestamp : this.#hooks.now(), x : round( clientX ), y : round( clientY ) });
        }
    }

    onMouseOver( clientX: number, clientY: number, targetEl: Element | null ): void
    {
        if( !isNaN( this.#ptrX ) && ( clientX !== this.#ptrX || clientY !== this.#ptrY ))
        {
            this.#suppressHover = false;
            this.#scrollTaintedUntil.clear();
            this.#ptrX          = clientX;
            this.#ptrY          = clientY;
        }

        this.expireHoverSuppress();

        if( this.#suppressHover || Date.now() - this.#lastScrollWall < HOVER_SUPPRESS_MS ){ return }

        this.updateHoverTarget( targetEl, true );
    }

    onMouseOut( targetEl: Element | null, rel: Element | null ): void
    {
        if( this.#hoverTainted.size > 0 )
        {
            this.#hooks.walkToRoot( targetEl, ( el ) =>
            {
                if( this.#hoverTainted.has( el ) && ( !rel || !isInRootOrShadow( el, rel ))){ this.#pendingHoverRec.add( el ) }
            });

            if( this.#pendingHoverRec.size > 0 ){ this.#hooks.scheduleIdleWork() }
        }

        this.expireHoverSuppress();

        if( !this.#suppressHover && Date.now() - this.#lastScrollWall >= HOVER_SUPPRESS_MS ){ this.updateHoverTarget( rel, Boolean( rel )) }
        else if( !rel ){ this.updateHoverTarget( null ) }
    }

    onTouchPointerSample( clientX: number, clientY: number, isTouchStart: boolean ): void
    {
        if( clientX !== this.#ptrX || clientY !== this.#ptrY )
        {
            this.#suppressHover  = false;
            this.#lastScrollWall = -Infinity;
            this.#scrollTaintedUntil.clear();
            this.#ptrX           = clientX;
            this.#ptrY           = clientY;
        }

        const wall = Date.now();

        if( isTouchStart || wall - this.#lastPtrWall >= this.#hooks.getPointerThrottleMs())
        {
            this.#lastPtrWall = wall;
            this.#hooks.pushEvent({ type : T_PTR, timestamp : this.#hooks.now(), x : round( clientX ), y : round( clientY ) });
        }
    }

    drainHoverQueues( nowTs: number, backpressured: boolean ): void
    {
        const chainEls = backpressured ? [] : takeAll( this.#pendingHoverChain );

        if( chainEls.length )
        {
            const chain = this.#lastHoveredIds.slice();

            for( const el of chainEls )
            {
                const id  = this.#hooks.isConnectedInRoot( el ) ? this.#hooks.peekNodeId( el ) : undefined;
                const box = id !== undefined ? this.#hooks.getKnownBox( id ) : undefined;

                if( id === undefined || !box || box.hoverStyleId === undefined || box.parentId === undefined ){ continue }

                if( this.#hooks.isBoxHidden( id ) || this.#hooks.isElOrAncHidden( el ))
                {
                    const at = chain.indexOf( id );

                    if( at >= 0 ){ chain.splice( at, 1 ) }

                    continue;
                }

                let hit: boolean;

                try
                {
                    hit = this.#hooks.sampleHoverStyle( el ) !== box.styleId;
                }
                catch
                {
                    continue;
                }

                const at = chain.indexOf( id );

                if( hit && at < 0 && chain.includes( box.parentId )){ chain.push( id ) }
                else if( !hit && at > 0 && !safeMatches( el, ':hover' )){ chain.splice( at, 1 ) }
            }

            if( chain.length !== this.#lastHoveredIds.length || !this.#lastHoveredIds.every(( v, i ) => v === chain[ i ]))
            {
                this.#lastHoveredIds = chain;
                this.#lastHoverTs    = max( 0, this.#hooks.getWatermarkTs(), nowTs );
                this.#hooks.pushEvent({
                    type       : T_HOVER,
                    timestamp  : this.#lastHoverTs,
                    targetId   : chain[ 0 ] ?? null,
                    hoveredIds : chain
                });
            }
        }

        for( const [ queue, isRec ] of backpressured ? [] : [ [ this.#pendingHover, false ], [ this.#pendingHoverRec, true ] ] as const )
        {
            const els = takeAll( queue );

            if( !els.length ){ continue }

            const upserts: VisualBox[] = [];

            for( const el of els )
            {
                if( !this.#hooks.isConnectedInRoot( el ))
                {
                    if( isRec ){ this.#hoverTainted.delete( el ) }

                    continue;
                }

                const id   = this.#hooks.peekNodeId( el );
                const prev = id !== undefined ? this.#hooks.getKnownBox( id ) : undefined;

                if( id !== undefined && ( this.#hooks.isBoxHidden( id ) || this.#hooks.isElOrAncHidden( el )))
                {
                    if( isRec ){ this.#hoverTainted.delete( el ) }

                    continue;
                }

                const pHover  = !isRec && this.isParentHovered( prev );
                const hovered = safeMatches( el, ':hover' ) || pHover;

                if( isRec ? hovered : !hovered ){ continue }

                if( isRec ){ this.#hoverTainted.delete( el ) }

                if(
                    id === undefined ||
                    !prev ||
                    ( isRec ? this.#hooks.isInFlightMotion( id ) : ( prev.hoverStyleId !== undefined || ( this.#scrollTaintedUntil.get( id ) ?? 0 ) > Date.now()))
                )
                {
                    continue;
                }

                let sampled: number;

                try
                {
                    sampled = this.#hooks.sampleHoverStyle( el );
                }
                catch
                {
                    continue;
                }

                if( sampled === prev.styleId )
                {
                    if( !isRec && !pHover && !this.#hooks.isInFlightMotion( id ) && !this.#hooks.hasActiveTransition( id ) && !this.#hooks.hasRunningTransition( el ))
                    {
                        this.#hoverCleanEls.add( el );
                    }

                    continue;
                }

                const next = { ...prev };

                if( isRec )
                {
                    next.styleId        = sampled;
                    next.hoverStyleId ??= prev.styleId;
                    this.#hooks.setLastBoxSyncTs( id, nowTs );
                    this.#hooks.clearDirtyStyleEl( el );
                }
                else
                {
                    next.hoverStyleId = sampled;

                    if( pHover ){ this.addHoveredId( id ) }
                }

                this.#hooks.saveKnownBox( next );
                upserts.push( next );
            }

            if( upserts.length > 0 )
            {
                this.#hooks.pushEvent( makePatch( isRec || this.#lastHoverTs < 0 ? nowTs : max( 0, this.#hooks.getWatermarkTs(), min( nowTs, this.#lastHoverTs )), upserts ));
            }
        }
    }
}
