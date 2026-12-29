import { REPLAY_FLAW_KIND, REPLAY_FLAW_PRIORITY, SAFE_STAGE_TAGS } from '../constants';
import { isWarpingTransform, parseTransformTranslateOffsets } from '../internal/transform-math';
import { interpolateAnimationKeyframeAt } from '../state-folder';
import { sortKeyframesIfNeeded } from '../state-folder/easing-color';
import type { ResolveAssetUrlOptions } from '../styles';
import type
{
    FoldedViewportState,
    ReplayAnimationEvent,
    VisualBox,
    VisualStyleRecord
}
    from '../types';
import
{
    ANIM_CSS_KEYS,
    ANIM_SRC_KEYS,
    ATTR_HOVER,
    ATTR_INLINE,
    ATTR_PH,
    ATTR_SENTINEL,
    ATTR_SIZED,
    ATTR_SVG,
    ATTR_TEXT,
    INLINE_PLACEHOLDER,
    VOID_STAGE_TAGS,
    abs,
    addEl,
    clamp,
    clrEl,
    findDirectChildByDataAttr,
    findDirectChildrenByDataAttr,
    findNeighborOrder,
    getAttr,
    hasBoxClip,
    hasBoxClipX,
    hasBoxClipY,
    hasBoxScroll,
    isFin,
    isPh,
    isSizedInlineBox,
    low,
    max,
    min,
    mkDataDiv,
    mkEl,
    onEv,
    resolvePlayerAssetUrl,
    round,
    sanitizeStyleValue,
    sanitizeSvgElement,
    setAnimStyles,
    setAttr,
    setBoxPos,
    setDisp,
    setTxt,
    syncChildSpan,
    toArr,
    toggleAttr
}
    from './sanitize';
import type { AssetUrlResolver, BoxRectTuple, PendingScrollTuple, ScrollWriteTuple } from './sanitize';
import type { StageStylesheetManager } from './stylesheet-manager';

type RenderedBoxCacheTuple = readonly [ HTMLElement, VisualBox, boolean, string, boolean, string ];

export type StageReconcilerEnv
=
{
    isDestroyed           : () => boolean
    getIngestEpoch        : () => number
    onImageErrorReconcile : () => void
};

export type StageElements
=
{
    viewportEl       : HTMLElement
    docCanvasEl      : HTMLElement
    fixedCanvasEl    : HTMLElement
    flawRingsLayerEl : HTMLElement
    cursorEl         : HTMLElement
    errorBannerEl    : HTMLElement
};

export class StageReconciler
{
    #boxElements           = new Map<number, HTMLElement>();
    #renderedBoxCache      = new Map<number, RenderedBoxCacheTuple>();
    #boxCoordOffsets       = new Map<number, readonly [ number, number ]>();
    #boxScrollCache        = new Map<number, ScrollWriteTuple>();
    #boxSvgCache           = new Map<number, string>();
    #waapiHandles          = new Map<number, Map<string, Animation>>();
    #brokenImageKeys       = new Set<string>();
    #animatedBoxIds        = new Set<number>();
    #activeRipples         = new Set<() => void>();
    #lastFlawRingSignature = '';
    #hasState              = false;
    #viewportW             = 1024;
    #viewportH             = 768;

    #stageUid         : string;
    #stageLeadPx      : number;
    #showSkipped      : boolean;
    #assetBaseUrl     : string | undefined;
    #assetUrlResolver : AssetUrlResolver | undefined;
    #imgUrlOpts       : ResolveAssetUrlOptions;
    #viewportEl       : HTMLElement;
    #docCanvasEl      : HTMLElement;
    #fixedCanvasEl    : HTMLElement;
    #flawRingsLayerEl : HTMLElement;
    #cursorEl         : HTMLElement;
    #errorBannerEl    : HTMLElement;
    #stylesheets      : StageStylesheetManager;
    #env              : StageReconcilerEnv;

    constructor(
        stageUid: string,
        elements: StageElements,
        stylesheets: StageStylesheetManager,
        env: StageReconcilerEnv,
        options: { stageLeadPx : number, showSkipped : boolean, assetBaseUrl? : string, assetUrlResolver? : AssetUrlResolver }
    )
    {
        this.#stageUid         = stageUid;
        this.#viewportEl       = elements.viewportEl;
        this.#docCanvasEl      = elements.docCanvasEl;
        this.#fixedCanvasEl    = elements.fixedCanvasEl;
        this.#flawRingsLayerEl = elements.flawRingsLayerEl;
        this.#cursorEl         = elements.cursorEl;
        this.#errorBannerEl    = elements.errorBannerEl;
        this.#stylesheets      = stylesheets;
        this.#env              = env;
        this.#stageLeadPx      = options.stageLeadPx;
        this.#showSkipped      = options.showSkipped;
        this.#assetBaseUrl     = options.assetBaseUrl;
        this.#assetUrlResolver = options.assetUrlResolver;
        this.#imgUrlOpts       = { allowRelative : !!options.assetBaseUrl, allowBlobAndFile : false, allowFragment : false };
    }

    get viewportWidth(): number { return this.#viewportW }

    get viewportHeight(): number { return this.#viewportH }

    get hasState(): boolean { return this.#hasState }

    clearBrokenImages(): void
    {
        this.#brokenImageKeys.clear();
    }

    cancelAllWaapiHandles(): void
    {
        for( const id of toArr( this.#waapiHandles.keys())){ this.#cancelWaapiForBox( id ) }
    }

    clearClickRipples(): void
    {
        for( const cleanup of toArr( this.#activeRipples )){ cleanup() }
    }

    clearStageBoxes(): void
    {
        this.cancelAllWaapiHandles();
        this.clearClickRipples();
        clrEl( this.#docCanvasEl );
        clrEl( this.#fixedCanvasEl );
        clrEl( this.#flawRingsLayerEl );
        this.#lastFlawRingSignature = '';
        this.#boxElements.clear();
        this.#boxSvgCache.clear();
        this.#boxCoordOffsets.clear();
        this.#renderedBoxCache.clear();
        this.#boxScrollCache.clear();
        this.#animatedBoxIds.clear();
        this.#hasState = false;
        setDisp( this.#errorBannerEl, false );
        setTxt( this.#errorBannerEl, '' );
    }

    spawnClickRipple( x: number, y: number ): void
    {
        const ripple = mkDataDiv( 'click-ripple' );
        setBoxPos( ripple, x, y );
        addEl( this.#viewportEl, ripple );

        const raf = requestAnimationFrame(() =>
        {
            if( !this.#env.isDestroyed() && this.#activeRipples.has( cleanup ))
            {
                setAnimStyles( ripple, [ '0', 'scale(1.6)' ]);
            }
        });
        const timer   = setTimeout(() => cleanup(), 400 );
        const cleanup = (): void =>
        {
            cancelAnimationFrame( raf );
            clearTimeout( timer );
            this.#activeRipples.delete( cleanup );
            ripple.remove();
        };
        this.#activeRipples.add( cleanup );
    }

    reconcileAtTime(
        targetTimeMs: number,
        state: FoldedViewportState,
        playing: boolean,
        speed: number
    ): void
    {
        if( this.#env.isDestroyed()){ return }

        this.#hasState = true;

        if( state.viewportW > 0 && state.viewportH > 0 )
        {
            this.#viewportW = state.viewportW;
            this.#viewportH = state.viewportH;
        }

        this.#viewportEl.style.width           = `${this.#viewportW}px`;
        this.#viewportEl.style.height          = `${this.#viewportH}px`;
        this.#viewportEl.style.backgroundColor = sanitizeStyleValue( state.background, false ) || '#ffffff';
        this.#docCanvasEl.style.transform      = `translate3d(${-state.scrollX}px, ${-state.scrollY}px, 0)`;
        this.#stylesheets.syncRootStyleRule( targetTimeMs );

        const hoveredSet     = new Set<number>( state.hoveredIds );
        const rectMemo       = new Map<number, BoxRectTuple>();
        const localGeoMemo   = new Map<number, BoxRectTuple>();
        const selfHiddenMemo = new Map<number, boolean>();
        const warpedIds      = new Set<number>();
        const underWarpIds   = new Set<number>();
        const animsByTarget  = new Map<number, ReplayAnimationEvent[]>();
        const animKfMemo     = new Map<ReplayAnimationEvent, ReturnType<typeof interpolateAnimationKeyframeAt>>();

        const memo = <K, V>( m: Map<K, V>, k: K, fn: () => V ): V =>
        {
            let v = m.get( k );

            if( v === undefined )
            {
                v = fn();
                m.set( k, v );
            }

            return v;
        };

        const getAnimKf = ( anim: ReplayAnimationEvent ): ReturnType<typeof interpolateAnimationKeyframeAt> =>
            memo( animKfMemo, anim, () => interpolateAnimationKeyframeAt( anim, targetTimeMs ));

        for( const anim of state.activeAnimations ){ memo( animsByTarget, anim.targetId, () => []).push( anim ) }

        const walkAnc = ( startBox: VisualBox, stop: ( anc: VisualBox ) => boolean, maxDepth = Infinity ): boolean =>
        {
            const visited = new Set<number>([ startBox.id ]);
            let pid       = startBox.parentId;
            let d         = 0;

            while( pid !== undefined && !visited.has( pid ) && d++ < maxDepth )
            {
                visited.add( pid );
                const anc = state.boxes.get( pid );

                if( !anc ){ break }

                if( stop( anc )){ return true }

                pid = anc.parentId;
            }

            return false;
        };

        const resolveActiveStyle = ( box: VisualBox ): VisualStyleRecord =>
            ( hoveredSet.has( box.id ) && box.hoverStyleId !== undefined )
                ? this.#stylesheets.getEffectiveStyle( box.hoverStyleId )
                : this.#stylesheets.getEffectiveStyle( box.styleId );

        const resolveLocalGeo = ( targetBox: VisualBox ): BoxRectTuple =>
            memo( localGeoMemo, targetBox.id, () =>
            {
                let bx = targetBox.x;
                let by = targetBox.y;
                let bw = targetBox.w;
                let bh = targetBox.h;
                let tf : string | undefined;

                for( const anim of animsByTarget.get( targetBox.id ) ?? [])
                {
                    const kf = getAnimKf( anim );
                    bx       = kf.x ?? bx;
                    by       = kf.y ?? by;
                    bw       = kf.w ?? bw;
                    bh       = kf.h ?? bh;
                    tf       = kf.transform ?? tf;
                }

                const effTf = tf ?? resolveActiveStyle( targetBox ).transform;

                if( effTf && isWarpingTransform( effTf )){ warpedIds.add( targetBox.id ) }

                if( effTf )
                {
                    const [ tx, ty ] = parseTransformTranslateOffsets( effTf, bw, bh );
                    bx              += tx;
                    by              += ty;
                }

                return [ bx, by, bw, bh ];
            });

        const computeStageRect = ( box: VisualBox ): BoxRectTuple =>
            memo( rectMemo, box.id, () =>
            {
                const [ lx, ly, lw, lh ] = resolveLocalGeo( box );
                let sx        = lx;
                let sy        = ly;
                let rootFixed = !!box.fixed;

                walkAnc( box, ( anc ) =>
                {
                    const ancGeo = resolveLocalGeo( anc );
                    sx          += ancGeo[ 0 ] - ( anc.scrollLeft ?? 0 );
                    sy          += ancGeo[ 1 ] - ( anc.scrollTop ?? 0 );
                    rootFixed    = rootFixed || !!anc.fixed;

                    if( warpedIds.has( anc.id )){ underWarpIds.add( box.id ) }

                    return false;
                }, 64 );

                if( !rootFixed )
                {
                    sx -= state.scrollX;
                    sy -= state.scrollY;
                }

                return [ sx, sy, lw, lh ];
            });

        const computeSelfHidden = ( box: VisualBox ): boolean =>
        {
            if( box.hidden ){ return true }

            const activeStyle = resolveActiveStyle( box );

            if( low(( activeStyle.display ?? '' ).trim()) === 'none' ){ return true }

            const isZeroOp = ( v: string | undefined ): boolean => v !== undefined && parseFloat( v ) <= 0;
            const effOp    = activeStyle.opacity;
            let hasOpAnim  = false;
            let anyNonZero = false;
            let latestOp   : string | undefined;

            for( const anim of animsByTarget.get( box.id ) ?? [])
            {
                for( const kf of anim.keyframes )
                {
                    if( kf.opacity !== undefined )
                    {
                        hasOpAnim  = true;
                        anyNonZero = anyNonZero || !isZeroOp( kf.opacity );
                    }
                }

                latestOp = getAnimKf( anim ).opacity ?? latestOp;
            }

            if( hasOpAnim )
            {
                if( playing ){ return !( anyNonZero || !isZeroOp( effOp )) }

                if( latestOp !== undefined ){ return isZeroOp( latestOp ) }
            }

            return isZeroOp( effOp );
        };

        const isSelfHidden = ( box: VisualBox ): boolean =>
            memo( selfHiddenMemo, box.id, () => computeSelfHidden( box ));

        const isVisible = ( box: VisualBox ): boolean =>
        {
            if( isSelfHidden( box )){ return false }

            const [ rx, ry, rw, rh ] = computeStageRect( box );

            if( rw <= 0 || rh <= 0 ){ return false }

            // Local coordinates on or under a scale/rotate transform are not raw stage AABB coordinates
            if( warpedIds.has( box.id ) || underWarpIds.has( box.id )){ return !walkAnc( box, isSelfHidden ) }

            // Pre-mount lead only widens culling; the stage and scroller elements still clip what is painted
            let [ cL, cR ]  = state.viewportW > 0 ? [ -this.#stageLeadPx, state.viewportW + this.#stageLeadPx ] : [ -Infinity, Infinity ];
            let [ cT, cB ]  = state.viewportH > 0 ? [ -this.#stageLeadPx, state.viewportH + this.#stageLeadPx ] : [ -Infinity, Infinity ];
            const outOfClip = (): boolean => rx + rw <= cL || rx >= cR || ry + rh <= cT || ry >= cB;

            if( outOfClip()){ return false }

            return !walkAnc( box, ( anc ) =>
            {
                if( isSelfHidden( anc )){ return true }

                const st    = resolveActiveStyle( anc );
                const ov    = low(( st.overflow ?? '' ).trim());
                const ovX   = low(( st.overflowX ?? '' ).trim());
                const ovY   = low(( st.overflowY ?? '' ).trim());
                const clipX = hasBoxClipX( anc ) || ( ovX ? ovX !== 'visible' : ( ov.length > 0 && ov !== 'visible' ));
                const clipY = hasBoxClipY( anc ) || ( ovY ? ovY !== 'visible' : ( ov.length > 0 && ov !== 'visible' ));

                if( clipX || clipY )
                {
                    const [ ax, ay, aw, ah ] = computeStageRect( anc );
                    const m                  = hasBoxScroll( anc ) ? this.#stageLeadPx : 0;

                    if( clipX )
                    {
                        cL = max( cL, ax - m );
                        cR = min( cR, ax + aw + m );
                    }

                    if( clipY )
                    {
                        cT = max( cT, ay - m );
                        cB = min( cB, ay + ah + m );
                    }

                    return ( clipX && ( aw <= 0 || cR <= cL )) || ( clipY && ( ah <= 0 || cB <= cT )) || outOfClip();
                }

                return false;
            });
        };

        const visibleIds = new Set<number>();

        for( const [ id, box ] of state.boxes )
        {
            if( isVisible( box )){ visibleIds.add( id ) }
        }

        const mustKeepAnc = ( anc: VisualBox ): boolean =>
        {
            if( animsByTarget.has( anc.id )){ return true }

            const st = resolveActiveStyle( anc );

            return Boolean(
                ( st.transform && st.transform !== 'none' )
                || ( st.opacity !== undefined && parseFloat( st.opacity ) < 1 )
                || ( st.filter && st.filter !== 'none' )
                || ( st.clipPath && st.clipPath !== 'none' )
                || ( st.mixBlendMode && st.mixBlendMode !== 'normal' )
            );
        };

        for( const id of toArr( visibleIds ))
        {
            const box = state.boxes.get( id );

            if( !box ){ continue }

            walkAnc( box, ( anc ) =>
            {
                if( isSelfHidden( anc )){ return true }

                if( !visibleIds.has( anc.id ) && mustKeepAnc( anc )){ visibleIds.add( anc.id ) }

                return false;
            });
        }

        const detachVisibleKids = ( host: HTMLElement ): void =>
        {
            for( const c of toArr( host.children ))
            {
                if( c instanceof HTMLElement && c.dataset.boxId !== undefined && visibleIds.has( Number( c.dataset.boxId )))
                {
                    c.remove();
                }
            }
        };

        for( const [ existingId, existingEl ] of toArr( this.#boxElements ))
        {
            if( !visibleIds.has( existingId ))
            {
                this.#cancelWaapiForBox( existingId );
                detachVisibleKids( existingEl );
                existingEl.remove();
                this.#boxElements.delete( existingId );
                this.#dropBoxCaches( existingId );
                this.#animatedBoxIds.delete( existingId );
            }
        }

        const appliedIds = new Set<number>();

        for( const id of visibleIds )
        {
            const box = state.boxes.get( id );

            if( !box ){ continue }

            const [ placeholder, resolvedImgSrc ] = this.#shouldRenderAsPlaceholder( box );
            const expectedTag                     = this.#expectedDomTagForBox( box, placeholder );
            let el                                = this.#boxElements.get( id );

            if( !el || low( el.tagName ) !== expectedTag || isPh( el ) !== placeholder )
            {
                const replacement = this.#createElementForBox( box, placeholder, resolvedImgSrc );

                if( el && el.parentNode )
                {
                    detachVisibleKids( el );
                    el.parentNode.replaceChild( replacement, el );
                }

                this.#cancelWaapiForBox( id );
                this.#dropBoxCaches( id );
                el = replacement;
                this.#boxElements.set( id, el );
            }

            const isHovered    = hoveredSet.has( id );
            const desiredClass = this.#stylesheets.getSharedClass( box.styleId );
            const prevRendered = this.#renderedBoxCache.get( id );

            const nextRendered: RenderedBoxCacheTuple = [ el, box, placeholder, resolvedImgSrc, isHovered, desiredClass ];

            if( !prevRendered || nextRendered.some(( v, i ) => prevRendered[ i ] !== v ) || ( this.#animatedBoxIds.has( id ) && !animsByTarget.has( id )))
            {
                this.#applyBoxStateToElement( el, box, placeholder, resolvedImgSrc, hoveredSet );
                this.#renderedBoxCache.set( id, nextRendered );
                appliedIds.add( id );
            }
        }

        const pendingScrollWrites: PendingScrollTuple[] = [];
        const movedEls                                  = new Set<Element>();
        const inlineParents                             = new Map<number, Array<readonly [ number, HTMLElement ]>>();
        const isLeaf                                    = ( e: HTMLElement ): boolean => isPh( e ) || VOID_STAGE_TAGS.has( low( e.tagName ));

        for( const id of visibleIds )
        {
            const box = state.boxes.get( id );
            const el  = this.#boxElements.get( id );

            if( !box || !el ){ continue }

            if( !isLeaf( el ) && box.text?.includes( INLINE_PLACEHOLDER ) && !inlineParents.has( id ))
            {
                inlineParents.set( id, []);
            }

            let localX                            = box.x;
            let localY                            = box.y;
            let effectiveFixed                    = Boolean( box.fixed );
            let desiredParent: HTMLElement | null = null;

            walkAnc( box, ( anc ) =>
            {
                const cand = visibleIds.has( anc.id ) ? this.#boxElements.get( anc.id ) : undefined;

                if(
                    cand &&
                    cand !== el &&
                    !isLeaf( cand ) &&
                    ( el.parentNode === cand || !el.contains( cand ))
                )
                {
                    desiredParent = cand;

                    return true;
                }

                const ancGeo   = resolveLocalGeo( anc );
                localX        += ancGeo[ 0 ] - ( anc.scrollLeft ?? 0 );
                localY        += ancGeo[ 1 ] - ( anc.scrollTop ?? 0 );
                effectiveFixed = effectiveFixed || Boolean( anc.fixed );

                return false;
            });

            const parentEl         = desiredParent ?? ( effectiveFixed ? this.#fixedCanvasEl : this.#docCanvasEl );
            const isInlineInParent = Boolean( box.inline && !isPh( el ) && box.parentId !== undefined && desiredParent && desiredParent === this.#boxElements.get( box.parentId ));
            const wasInline        = getAttr( el, ATTR_INLINE ) === '1';
            const dx               = localX - box.x;
            const dy               = localY - box.y;
            const prevOffset       = this.#boxCoordOffsets.get( id );
            const offsetChanged    = !prevOffset || prevOffset[ 0 ] !== dx || prevOffset[ 1 ] !== dy;
            const didApplyBox      = appliedIds.has( id );
            const isSizedInline    = isInlineInParent && isSizedInlineBox( box );

            if( wasInline !== isInlineInParent ){ toggleAttr( el, ATTR_INLINE, isInlineInParent ) }

            toggleAttr( el, ATTR_SIZED, isSizedInline );

            if( offsetChanged ){ this.#boxCoordOffsets.set( id, [ dx, dy ]) }

            if( isInlineInParent )
            {
                if( didApplyBox || wasInline !== isInlineInParent )
                {
                    el.style.left = el.style.top = '';

                    if( isSizedInline ){ setBoxPos( el, undefined, undefined, box.w, box.h ) }
                    else { el.style.width = el.style.height = '' }
                }

                memo( inlineParents, box.parentId!, () => []).push([ box.order, el ]);

                if( el.parentNode !== parentEl )
                {
                    parentEl.insertBefore( el, findDirectChildByDataAttr( parentEl, ATTR_SENTINEL ));
                    this.#boxScrollCache.delete( id );
                    movedEls.add( el );
                }
            }
            else
            {
                if(( dx || dy ) ? ( didApplyBox || offsetChanged || wasInline ) : ( !didApplyBox && ( offsetChanged || wasInline )))
                {
                    setBoxPos( el, localX, localY, box.w, box.h, this.#canExpandPill( box, isPh( el )));
                }

                if(
                    el.parentNode !== parentEl ||
                    findNeighborOrder( el.previousElementSibling, true, -Infinity ) > box.order ||
                    box.order > findNeighborOrder( el.nextElementSibling, false, Infinity )
                )
                {
                    let insertBeforeNode: Element | null = null;
                    let cursor: Element | null           = parentEl.lastElementChild;

                    while( cursor )
                    {
                        if( cursor !== el && cursor instanceof HTMLElement )
                        {
                            if( getAttr( cursor, ATTR_INLINE ) === '1' ){ break }

                            const rawOrder = cursor.dataset.boxOrder;

                            if( rawOrder === undefined ? getAttr( cursor, ATTR_SENTINEL ) === '1' : Number( rawOrder ) > box.order )
                            {
                                insertBeforeNode = cursor;
                            }
                            else if( rawOrder !== undefined ){ break }
                        }

                        cursor = cursor.previousElementSibling;
                    }

                    parentEl.insertBefore( el, insertBeforeNode );
                    this.#boxScrollCache.delete( id );
                    movedEls.add( el );
                }
            }

            if( !isPh( el ))
            {
                const sLeft     = box.scrollLeft ?? 0;
                const sTop      = box.scrollTop ?? 0;
                const hasScroll = hasBoxScroll( box );

                if( didApplyBox && !isLeaf( el ))
                {
                    const sentinel = syncChildSpan( el, ATTR_SENTINEL, hasScroll, false );

                    if( sentinel ){ setBoxPos( sentinel, sLeft + box.w, sTop + box.h ) }
                }

                const prevScroll = this.#boxScrollCache.get( id );

                if( hasScroll )
                {
                    if( !prevScroll || prevScroll[ 0 ] !== el || prevScroll[ 1 ] !== sLeft || prevScroll[ 2 ] !== sTop )
                    {
                        pendingScrollWrites.push([ id, el, sLeft, sTop ]);
                    }
                }
                else if( prevScroll && ( prevScroll[ 1 ] !== 0 || prevScroll[ 2 ] !== 0 ))
                {
                    pendingScrollWrites.push([ id, el, 0, 0 ]);
                }
            }
        }

        if( inlineParents.size > 0 )
        {
            const allInlineByParent = new Map<number, VisualBox[]>();

            for( const box of state.boxes.values())
            {
                if( box.inline && box.parentId !== undefined && inlineParents.has( box.parentId ))
                {
                    memo( allInlineByParent, box.parentId, () => []).push( box );
                }
            }

            for( const [ parentId, inlineEntries ] of inlineParents )
            {
                const parentBox = state.boxes.get( parentId );
                const parentEl  = this.#boxElements.get( parentId );

                if( !parentBox || !parentEl || isLeaf( parentEl )){ continue }

                const allInline = allInlineByParent.get( parentId ) ?? [];
                allInline.sort(( a, b ) => a.order - b.order );
                const slotEls = new Map<number, HTMLElement>();

                for( const [ , childEl ] of inlineEntries )
                {
                    const cid = Number( childEl.dataset.boxId );

                    if( isFin( cid )){ slotEls.set( cid, childEl ) }
                }

                const parts              = ( parentBox.text ?? '' ).split( INLINE_PLACEHOLDER );
                const oldSpans           = findDirectChildrenByDataAttr( parentEl, ATTR_TEXT );
                const seq: HTMLElement[] = [];
                let ti                   = 0;

                for( let i = 0; i < max( parts.length, allInline.length + 1 ); i++ )
                {
                    const chunk = parts[ i ];

                    if( chunk )
                    {
                        const span = oldSpans[ ti++ ] ?? mkEl( 'span', { [ ATTR_TEXT ] : '1' });

                        if( span.textContent !== chunk ){ span.textContent = chunk }

                        seq.push( span );
                    }

                    const slotBox = allInline[ i ];

                    if( slotBox )
                    {
                        const slotEl = slotEls.get( slotBox.id );

                        if( slotEl ){ seq.push( slotEl ) }
                    }
                }

                while( ti < oldSpans.length ){ oldSpans[ ti++ ]!.remove() }

                const svgChild               = findDirectChildByDataAttr( parentEl, ATTR_SVG );
                let cursor: ChildNode | null = svgChild ? svgChild.nextSibling : parentEl.firstChild;

                for( const node of seq )
                {
                    if( cursor === node )
                    {
                        cursor = cursor.nextSibling;
                    }
                    else
                    {
                        parentEl.insertBefore( node, cursor );

                        if( node.dataset.boxId !== undefined ){ movedEls.add( node ) }
                    }
                }
            }
        }

        // Browsers reset scroll offsets across a re-inserted subtree, including boxes whose cache hit was taken before the move
        for( const [ cachedId, [ cachedEl ]] of movedEls.size > 0 ? toArr( this.#boxScrollCache ) : [])
        {
            let node: Element | null = cachedEl;

            while( node && !movedEls.has( node )){ node = node.parentElement }

            if( !node ){ continue }

            this.#boxScrollCache.delete( cachedId );
            const cachedBox = state.boxes.get( cachedId );

            if( cachedBox && hasBoxScroll( cachedBox ) && this.#boxElements.get( cachedId ) === cachedEl )
            {
                pendingScrollWrites.push([ cachedId, cachedEl, cachedBox.scrollLeft ?? 0, cachedBox.scrollTop ?? 0 ]);
            }
        }

        const nextAnimatedIds = new Set<number>();

        for( const [ targetId, anims ] of animsByTarget )
        {
            const el = this.#boxElements.get( targetId );

            if( !el ){ continue }

            nextAnimatedIds.add( targetId );

            let kx : number | undefined;
            let ky : number | undefined;
            let kw : number | undefined;
            let kh : number | undefined;
            const styleVals = [ '', '', '', '', '', '' ];

            for( const anim of anims )
            {
                const kf = getAnimKf( anim );
                kx       = kf.x ?? kx;
                ky       = kf.y ?? ky;
                kw       = kf.w ?? kw;
                kh       = kf.h ?? kh;

                for( let i = 0; i < 6; i++ )
                {
                    const raw = kf[ ANIM_SRC_KEYS[ i ]! ];

                    if( raw !== undefined ){ styleVals[ i ] = sanitizeStyleValue( raw ) }
                }
            }

            const coordOffset = this.#boxCoordOffsets.get( targetId );
            const ox          = coordOffset?.[ 0 ] ?? 0;
            const oy          = coordOffset?.[ 1 ] ?? 0;
            const box         = state.boxes.get( targetId );
            const isInline    = getAttr( el, ATTR_INLINE ) === '1';
            const isSized     = getAttr( el, ATTR_SIZED ) === '1';

            if( !isInline && box )
            {
                setBoxPos( el, ( kx ?? box.x ) + ox, ( ky ?? box.y ) + oy, kw ?? box.w, kh ?? box.h );
            }
            else if( isInline && box )
            {
                if( kx === undefined ){ el.style.left = '' }

                if( ky === undefined ){ el.style.top = '' }

                setBoxPos(
                    el,
                    kx !== undefined ? kx + ox : undefined,
                    ky !== undefined ? ky + oy : undefined,
                    kw ?? ( isSized ? box.w : undefined ),
                    kh ?? ( isSized ? box.h : undefined )
                );

                if( !isSized && kw === undefined ){ el.style.width = '' }

                if( !isSized && kh === undefined ){ el.style.height = '' }
            }
            else
            {
                setBoxPos(
                    el,
                    kx !== undefined ? kx + ox : undefined,
                    ky !== undefined ? ky + oy : undefined,
                    kw,
                    kh
                );
            }
            setAnimStyles( el, styleVals );

            if( playing && typeof el.animate === 'function' )
            {
                const activeKeys = new Set<string>();
                const keyCounts  = new Map<string, number>();

                for( const anim of anims )
                {
                    const baseKey = `${anim.timestamp}:${anim.duration}:${anim.easing}:${anim.periodMs ?? 0}:${anim.phaseOffsetMs ?? 0}:${+!!anim.alternate}:${anim.keyframes.map(( k ) => [ k.offset, ...ANIM_SRC_KEYS.map(( p ) => k[ p ] ?? '' ) ].join( ',' )).join( ';' )}`;
                    const dup     = keyCounts.get( baseKey ) ?? 0;
                    keyCounts.set( baseKey, dup + 1 );
                    const animKey = `${baseKey}#${dup}`;
                    activeKeys.add( animKey );
                    this.#syncWaapiAnimation( el, anim, animKey, targetTimeMs, speed );
                }

                const handles = this.#waapiHandles.get( targetId );

                if( handles )
                {
                    for( const [ key, handle ] of toArr( handles ))
                    {
                        if( !activeKeys.has( key ))
                        {
                            this.#cancelWaapiHandle( handle );
                            handles.delete( key );
                        }
                    }

                    if( handles.size === 0 ){ this.#waapiHandles.delete( targetId ) }
                }
            }
            else
            {
                this.#cancelWaapiForBox( targetId );
            }
        }

        for( const prevId of this.#animatedBoxIds )
        {
            if( !nextAnimatedIds.has( prevId ))
            {
                this.#cancelWaapiForBox( prevId );
                const el = this.#boxElements.get( prevId );

                if( el ){ setAnimStyles( el ) }
            }
        }

        this.#animatedBoxIds           = nextAnimatedIds;
        this.#cursorEl.style.transform = state.pointerX !== null && state.pointerY !== null
            ? `translate3d(${state.pointerX}px, ${state.pointerY}px, 0)`
            : 'translate3d(-100px, -100px, 0)';

        const nextRingSignature = state.activeFlaws.map(( f ) => `${f.priority}:${f.x},${f.y}` ).join( '|' );

        if( nextRingSignature !== this.#lastFlawRingSignature )
        {
            this.#lastFlawRingSignature = nextRingSignature;
            clrEl( this.#flawRingsLayerEl );

            for( const flaw of state.activeFlaws )
            {
                const ring = mkDataDiv( 'flaw-ring', flaw.priority );
                setBoxPos( ring, flaw.x, flaw.y );
                addEl( this.#flawRingsLayerEl, ring );
            }
        }

        const latestErr  = state.activeErrors[ state.activeErrors.length - 1 ];
        const latestFlaw = state.activeFlaws[ state.activeFlaws.length - 1 ];

        if( !latestErr && !latestFlaw )
        {
            setDisp( this.#errorBannerEl, false );
            setTxt( this.#errorBannerEl, '' );
        }
        else
        {
            setDisp( this.#errorBannerEl, true );

            if( latestErr && ( !latestFlaw || latestErr.timestamp >= latestFlaw.timestamp ))
            {
                this.#errorBannerEl.className = '';
                setTxt( this.#errorBannerEl, `⚠ [${latestErr.source}] ${latestErr.message}` );
            }
            else if( latestFlaw )
            {
                this.#errorBannerEl.className = latestFlaw.priority === REPLAY_FLAW_PRIORITY.HIGH ? 't1' : 't2';
                setTxt( this.#errorBannerEl, `⚡ ${latestFlaw.kind === REPLAY_FLAW_KIND.REPEATED_NON_CLICKABLE ? `${latestFlaw.clickCount}× click on ${latestFlaw.selector ?? 'element'}` : `Dead ${latestFlaw.selector ?? 'control'}`}` );
            }
        }

        for( const [ id, el, sLeft, sTop ] of pendingScrollWrites )
        {
            el.scrollLeft = sLeft;
            el.scrollTop  = sTop;
            this.#boxScrollCache.set( id, [ el, sLeft, sTop ]);
        }
    }

    #dropBoxCaches( id: number ): void
    {
        this.#boxSvgCache.delete( id );
        this.#boxCoordOffsets.delete( id );
        this.#renderedBoxCache.delete( id );
        this.#boxScrollCache.delete( id );
    }

    #cancelWaapiHandle( handle: Animation ): void
    {
        try
        {
            handle.cancel();
        }
        catch
        {
        }
    }

    #cancelWaapiForBox( boxId: number ): void
    {
        const handles = this.#waapiHandles.get( boxId );

        if( !handles ){ return }

        for( const handle of handles.values()){ this.#cancelWaapiHandle( handle ) }

        this.#waapiHandles.delete( boxId );
    }

    #shouldRenderAsPlaceholder( box: VisualBox ): readonly [ boolean, string ]
    {
        if( box.placeholderLabel && !box.src ){ return [ true, '' ] }

        if( low( box.tag ) === 'img' || ( Boolean( box.src ) && !box.svg ))
        {
            const resolved = box.src ? resolvePlayerAssetUrl( box.src, this.#assetBaseUrl, this.#imgUrlOpts, this.#assetUrlResolver ) : '';

            return ( !resolved || this.#brokenImageKeys.has( `${box.id}::${resolved}` )) ? [ true, '' ] : [ false, resolved ];
        }

        return [ false, '' ];
    }

    #expectedDomTagForBox( box: VisualBox, asPlaceholder: boolean ): string
    {
        if( asPlaceholder ){ return 'div' }

        const rawTag = low( box.tag );

        if( rawTag === 'img' || ( Boolean( box.src ) && !box.svg )){ return 'img' }

        return SAFE_STAGE_TAGS.has( rawTag ) ? rawTag : 'div';
    }

    #canExpandPill( box: VisualBox, asPlaceholder: boolean ): boolean
    {
        if( asPlaceholder || box.inline || hasBoxClip( box ) || !box.text || box.text.includes( INLINE_PLACEHOLDER )){ return false }

        const style = this.#stylesheets.getEffectiveStyle( box.styleId );

        return Boolean(
            style?.whiteSpace === 'nowrap' &&
            ( !style.textOverflow || style.textOverflow === 'clip' ) &&
            ( style.bg || style.bgImage || style.border || style.borderLeft || style.borderRight )
        );
    }

    #applyBoxStateToElement(
        el: HTMLElement,
        box: VisualBox,
        asPlaceholder: boolean,
        resolvedImgSrc: string,
        hoveredSet: Set<number>
    ): void
    {
        el.dataset.boxId    = String( box.id );
        el.dataset.boxOrder = String( box.order );
        el.dataset.styleId  = String( box.styleId );
        toggleAttr( el, 'data-hover-style-id', box.hoverStyleId !== undefined, String( box.hoverStyleId ));

        const desiredClass = this.#stylesheets.getSharedClass( box.styleId );

        if( el.className !== desiredClass ){ el.className = desiredClass }

        toggleAttr( el, ATTR_HOVER, hoveredSet.has( box.id ), 'true' );

        if( !box.inline || asPlaceholder ){ setBoxPos( el, box.x, box.y, box.w, box.h, this.#canExpandPill( box, asPlaceholder )) }
        else if( isSizedInlineBox( box )){ setBoxPos( el, undefined, undefined, box.w, box.h ) }
        else { el.style.minWidth = '' }

        if( asPlaceholder )
        {
            const labelText = this.#showSkipped
                ? ( box.placeholderLabel || `${box.tag.toUpperCase()} ${round( box.w )}×${round( box.h )}` )
                : '';

            if( el.textContent !== labelText ){ setTxt( el, labelText ) }

            return;
        }

        const clipX = hasBoxClipX( box );
        const clipY = hasBoxClipY( box );

        if( clipX && clipY )
        {
            el.style.overflow  = 'hidden';
            el.style.overflowX = '';
            el.style.overflowY = '';
        }
        else if( clipX || clipY )
        {
            const effId        = ( box.hoverStyleId !== undefined && hoveredSet.has( box.id )) ? box.hoverStyleId : box.styleId;
            const st           = this.#stylesheets.getEffectiveStyle( effId );
            el.style.overflow  = '';
            el.style.overflowX = clipX ? (( st?.overflowX === 'clip' || st?.overflowX === 'hidden' ) ? st.overflowX : 'hidden' ) : 'visible';
            el.style.overflowY = clipY ? (( st?.overflowY === 'clip' || st?.overflowY === 'hidden' ) ? st.overflowY : 'hidden' ) : 'visible';
        }
        else
        {
            el.style.overflow  = '';
            el.style.overflowX = '';
            el.style.overflowY = '';
        }

        const domTag = low( el.tagName );

        if( domTag === 'input' || domTag === 'textarea' )
        {
            const inputEl = el as HTMLInputElement;
            const val     = box.value ?? '';

            if( domTag === 'input' )
            {
                const rawType  = low( box.inputType || 'text' );
                const isCheck  = rawType === 'checkbox' || rawType === 'radio';
                const safeType = /^(?:password|file|submit|image|reset|button|hidden)$/.test( rawType ) || ( !isCheck && val.includes( '•' ))
                    ? 'text'
                    : rawType;

                if( inputEl.type !== safeType )
                {
                    try { inputEl.type = safeType }
                    catch { inputEl.type = 'text' }
                }

                if( safeType === 'range' )
                {
                    if( box.rangeBounds !== undefined )
                    {
                        const [ rMin = '', rMax = '', rStep = '' ] = box.rangeBounds.split( '|' );

                        if( rMin ){ inputEl.min = rMin }
                        else { inputEl.removeAttribute( 'min' ) }

                        if( rMax ){ inputEl.max = rMax }
                        else { inputEl.removeAttribute( 'max' ) }

                        if( rStep ){ inputEl.step = rStep }
                        else { inputEl.removeAttribute( 'step' ) }
                    }
                    else
                    {
                        inputEl.removeAttribute( 'min' );
                        inputEl.removeAttribute( 'max' );
                        inputEl.removeAttribute( 'step' );
                    }
                }

                inputEl.checked = !!box.checked;
                inputEl.value   = val;

                if( val && !isCheck && inputEl.value !== val )
                {
                    inputEl.type  = 'text';
                    inputEl.value = val;
                }
            }
            else { inputEl.value = val }

            inputEl.placeholder = box.placeholder ?? '';
            inputEl.disabled    = !!box.disabled;

            return;
        }

        if( domTag === 'select' )
        {
            const selectEl    = el as HTMLSelectElement;
            selectEl.disabled = true;
            selectEl.multiple = Boolean( box.multiple );
            const sizeNum     = box.rangeBounds ? parseInt( box.rangeBounds, 10 ) : 0;

            if( sizeNum > 1 ){ selectEl.size = sizeNum }
            else { selectEl.removeAttribute( 'size' ) }

            if( box.text !== undefined )
            {
                const opts = box.text.split( '\n' ).map(( line ) =>
                {
                    const sel    = line.startsWith( '\u0001' );
                    const opt    = mkEl( 'option' );
                    opt.selected = sel;
                    setTxt( opt, sel ? line.slice( 1 ) : line );

                    return opt;
                });
                clrEl( selectEl, ...opts );

                return;
            }

            const label = box.value ?? '';
            let opt     = selectEl.options.length === 1 ? selectEl.options[ 0 ] : undefined;

            if( !opt )
            {
                opt          = mkEl( 'option' );
                opt.selected = true;
                clrEl( selectEl, opt );
            }
            else
            {
                opt.selected = true;
            }

            if( opt.textContent !== label ){ setTxt( opt, label ) }

            return;
        }

        if( domTag === 'progress' )
        {
            if( box.rangeBounds ){ setAttr( el, 'max', box.rangeBounds ) }
            else { el.removeAttribute( 'max' ) }

            if( box.value !== undefined ){ setAttr( el, 'value', box.value ) }
            else { el.removeAttribute( 'value' ) }

            return;
        }

        if( domTag === 'meter' )
        {
            const [ mMin = '', mMax = '', mLow = '', mHigh = '', mOpt = '' ] = ( box.rangeBounds ?? '' ).split( '|' );
            const pairs: ReadonlyArray<readonly [ string, string ]> =
            [
                [ 'min', mMin ],
                [ 'max', mMax ],
                [ 'low', mLow ],
                [ 'high', mHigh ],
                [ 'optimum', mOpt ],
                [ 'value', box.value ?? '0' ]
            ];

            for( const [ attr, val ] of pairs )
            {
                if( val ){ setAttr( el, attr, val ) }
                else { el.removeAttribute( attr ) }
            }

            return;
        }

        if( domTag === 'img' )
        {
            if( resolvedImgSrc && getAttr( el, 'src' ) !== resolvedImgSrc )
            {
                setAttr( el, 'src', resolvedImgSrc );
            }

            return;
        }

        if( box.svg )
        {
            if( this.#boxSvgCache.get( box.id ) !== box.svg || !findDirectChildByDataAttr( el, ATTR_SVG ))
            {
                this.#boxSvgCache.set( box.id, box.svg );
                const cleanSvg = sanitizeSvgElement( box.svg, `replay-svg-${this.#stageUid}-${box.id}-` );
                syncChildSpan( el, ATTR_SVG, !!cleanSvg )?.replaceChildren( cleanSvg! );
            }
        }
        else
        {
            syncChildSpan( el, ATTR_SVG, false );
            this.#boxSvgCache.delete( box.id );
        }

        if( !box.text?.includes( INLINE_PLACEHOLDER ))
        {
            const spans = findDirectChildrenByDataAttr( el, ATTR_TEXT );

            while( spans.length > ( box.text ? 1 : 0 )){ spans.pop()!.remove() }

            const textSpan = spans[ 0 ] ?? ( box.text ? syncChildSpan( el, ATTR_TEXT, true ) : null );

            if( textSpan && textSpan.textContent !== box.text ){ setTxt( textSpan, box.text! ) }
        }
    }

    #createElementForBox( box: VisualBox, asPlaceholder: boolean, resolvedImgSrc: string ): HTMLElement
    {
        const domTag = this.#expectedDomTagForBox( box, asPlaceholder );
        const el     = document.createElement( domTag );

        if( asPlaceholder )
        {
            setAttr( el, ATTR_PH, '1' );

            return el;
        }

        if( domTag === 'a' || domTag === 'button' || domTag === 'input' || domTag === 'textarea' || domTag === 'select' )
        {
            el.tabIndex = -1;

            if( domTag === 'button' ){ ( el as HTMLButtonElement ).type = 'button' }
            else if( domTag === 'select' ){ ( el as HTMLSelectElement ).disabled = true }
            else if( domTag !== 'a' ){ ( el as HTMLInputElement ).readOnly = true }
        }
        else if( domTag === 'img' && resolvedImgSrc )
        {
            const loadEpoch = this.#env.getIngestEpoch();
            onEv( el, 'error', () =>
            {
                if( this.#env.isDestroyed() || loadEpoch !== this.#env.getIngestEpoch() || this.#boxElements.get( box.id ) !== el ){ return }

                this.#brokenImageKeys.add( `${box.id}::${getAttr( el, 'src' ) || resolvedImgSrc}` );

                if( this.#hasState ){ this.#env.onImageErrorReconcile() }
            });
        }

        return el;
    }

    #syncWaapiAnimation(
        el: HTMLElement,
        anim: ReplayAnimationEvent,
        animKey: string,
        targetTimeMs: number,
        speed: number
    ): void
    {
        const isCyclic = anim.periodMs !== undefined && anim.periodMs > 0;
        const localMs  = clamp( targetTimeMs - anim.timestamp, 0, anim.duration );
        let handles    = this.#waapiHandles.get( anim.targetId );
        let handle     = handles?.get( animKey );
        const isNew    = !handle;

        try
        {
            if( isNew )
            {
                const waapiFrames: Keyframe[] = sortKeyframesIfNeeded( anim.keyframes ).map(( kf ) =>
                {
                    const frame: Keyframe = { offset : kf.offset };

                    for( let i = 0; i < 6; i++ )
                    {
                        const val = sanitizeStyleValue( kf[ ANIM_SRC_KEYS[ i ]! ]);

                        if( val ){ frame[ ANIM_CSS_KEYS[ i ]! ] = val }
                    }

                    return frame;
                });

                const safeEasing                           = sanitizeStyleValue( anim.easing ) || 'linear';
                const baseTiming: KeyframeAnimationOptions = { easing : safeEasing, fill : 'both' };
                const timing: KeyframeAnimationOptions     = isCyclic
                    ? {
                        ...baseTiming,
                        duration       : anim.periodMs!,
                        iterations     : max( 0, anim.duration / anim.periodMs! ),
                        iterationStart : ( anim.phaseOffsetMs ?? 0 ) / anim.periodMs!,
                        direction      : anim.alternate ? 'alternate' : 'normal'
                    }
                    : { ...baseTiming, duration : anim.duration };

                handle = el.animate( waapiFrames, timing );

                if( !handles )
                {
                    handles = new Map<string, Animation>();
                    this.#waapiHandles.set( anim.targetId, handles );
                }

                handles.set( animKey, handle );
            }

            if( handle!.playbackRate !== speed ){ handle!.playbackRate = speed }

            const cur = handle!.currentTime;

            if( isNew || typeof cur !== 'number' || abs( cur - localMs ) > 50 )
            {
                handle!.currentTime = localMs;
            }
        }
        catch
        {
            handles?.delete( animKey );

            if( handles && handles.size === 0 ){ this.#waapiHandles.delete( anim.targetId ) }
        }
    }
}
