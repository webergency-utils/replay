import
{
    DEFAULT_IDLE_SLICE_BUDGET_MS,
    DEFAULT_MICRO_CHECKPOINT_MAX_NODES,
    INTERACTIVE_SELECTOR
}
    from '../constants';
import { safeClosest, safeMatches } from '../styles';
import type { VisualBox, VisualStyleRecord } from '../types';
import
{
    assignBoxStyleAndInherited,
    ensureContextRootStyle,
    findNearestRetainedAncestor,
    getRetainedBox,
    makePopulatedBox,
    shouldRetainElement
}
    from './box-builder';
import
{
    MEDIA_LEAF_TAGS,
    SCAN_LEAF_TAGS,
    applyProjectedBoxCoords,
    buildParentContextFromMetrics,
    childElementsOf,
    establishesPositionedContainingBlock,
    fixedPositionSelectors,
    frameElementOf,
    fromIter,
    hasActiveAnimation,
    hasDirectNonWhitespaceText,
    hasDisplayNoneAncestor,
    invertTransformRect,
    isFixedPos,
    isInRootOrShadow,
    isNonNone,
    isNonVisibleOverflow,
    isStickyPos,
    isTopLayerElement,
    isTrueRootFixed,
    isVisibleComputed,
    isZeroOpacity,
    measureElement,
    memo,
    parentElementOrHost,
    readCombinedTransform,
    readComputed,
    tagOf,
    tryReadIframeBody
}
    from './geometry';
import type { RetainedParentTuple, ScanEnv } from './geometry';
import
{
    INLINE_PHRASING_TAGS,
    INLINE_PLACEHOLDER,
    PSEUDO_KINDS,
    PSEUDO_LIST_TAGS,
    allocPseudoBoxId,
    hasPseudoRules,
    isFoldedInlineChild,
    readBoxText,
    readPseudoBoxes,
    registerPseudoBoxStyle,
    resolveScanEnv,
    syncPseudoBoxes
}
    from './inline-and-pseudo';
import type { PseudoSpec } from './inline-and-pseudo';
import { isIgnoredNode, isNoAnimNode } from './privacy-mask';
import
{
    INH_KEYS,
    StyleRegistry,
    extractRootInheritedStyle,
    doesTagNeedTextStyles,
    isDefaultInheritable,
    readRawInheritedValues
}
    from './style-registry';
import type { InheritableStyleKey, ScanViewportOptions } from './style-registry';

const { round, max, floor } = Math;
const { keys : objKeys, assign : objAssign } = Object;

const ORDER_DOM_STEPS     = 1024;
const FIXED_RULE_READ_CAP = 32;

export type { ScanViewportOptions };

export type ScanViewportResult
    =
        {
            boxes                : VisualBox[]
            elementById          : Map<number, Element>
            rectById             : Map<number, DOMRect>
            totalDomNodes        : number
            skippedNodes         : number
            animatedElements     : Element[]
            hoverTaintedElements : Element[]
            pseudoIds            : Set<number>
            rootStyle          ? : VisualStyleRecord
        };

export type IncrementalScanContext
    =
        {
            root                       : HTMLElement
            options                    : ScanViewportOptions
            styleRegistry              : StyleRegistry
            rootStyle                  : VisualStyleRecord
            rootStyleInitialized       : boolean
            elementById                : Map<number, Element>
            boxById                    : Map<number, VisualBox>
            retainedChildIdsByParentId : Map<number | null, Set<number>>
            idByElement                : WeakMap<Element, number>
            retainedParentByElement    : WeakMap<Element, Element | null>
            inheritedByBoxId           : Map<number, Partial<Record<InheritableStyleKey, string>>>
            hiddenSubtreeElements      : Set<Element>
            pendingExpandElements      : Set<Element>
            visitedElements            : WeakSet<Element>
            pseudoIdByKey              : Map<string, number>
            pseudoHostById             : Map<number, number>
            nextOrder                  : number
            nextLocalId                : number
            getNodeId                  : ( node: Node ) => number
        };

export type IncrementalScanResult
    =
        {
            upserts              : VisualBox[]
            removedIds           : number[]
            animatedElements     : Element[]
            hoverTaintedElements : Element[]
            measuredRects        : Map<number, DOMRect>
            overflowElements     : Element[]
            processedNodes       : number
            remainingNodes       : number
        };

type SampleTuple
    = [ boolean, Partial<Record<InheritableStyleKey, string>> ];

export type SliceCaches
    = [ ScanEnv, Map<Element, DOMRect>, Map<Element, RetainedParentTuple>, Map<number, VisualBox>, Set<number>, Set<Element>, Set<Element> ];

type TrackedBoxMap     = Map<number, VisualBox> & { r : ( id: number, nextParentId: number | null ) => void };
type TrackedElementMap = Map<number, Element> & { u : Set<number> };

function trackDynamicStates(
    el: Element,
    computed: CSSStyleDeclaration,
    anim: Set<Element>,
    hovered: Set<Element>,
    noAnimSelector = ''
): void
{
    if( hasActiveAnimation( computed ) && !isNoAnimNode( el, noAnimSelector )){ anim.add( el ) }

    if( safeMatches( el, ':hover' )){ hovered.add( el ) }
}

function walkVisibleSubtree(
    rootEl: Element,
    limit: number,
    ignoreSelector: string | undefined,
    getStyle: ( el: Element ) => CSSStyleDeclaration | null,
    onNode: ( el: Element, st: CSSStyleDeclaration ) => boolean | 'skip'
): boolean
{
    let count   = 0;
    const visit = ( parent: Element ): boolean =>
    {
        for( const ch of childElementsOf( parent ))
        {
            if( count >= limit ){ break }

            if( isIgnoredNode( ch, ignoreSelector )){ continue }

            count++;
            const st = getStyle( ch );

            if( isVisibleComputed( st ))
            {
                const res = onNode( ch, st );

                if( res === true || ( res !== 'skip' && !SCAN_LEAF_TAGS.has( tagOf( ch )) && visit( ch ))){ return true }
            }
            else if(( st as CSSStyleDeclaration | null )?.display !== 'none' && st && !SCAN_LEAF_TAGS.has( tagOf( ch )) && visit( ch ))
            {
                // visibility:hidden|collapse hides only the element itself, descendants may re-enable visibility
                return true;
            }
        }

        return false;
    };

    return visit( rootEl );
}

// overflow does not clip viewport-fixed descendants, so they stay on screen while a clipping ancestor is offscreen or collapsed
function probeRootFixed(
    rootEl: Element,
    ignoreSelector: string | undefined,
    getStyle: ( el: Element ) => CSSStyleDeclaration | null,
    onFixed: ( el: Element ) => void,
    includeAbsolute = false
): void
{
    const seen        = new Set<Element>();
    let reads         = 0;
    const escapesClip = ( ch: Element, st: CSSStyleDeclaration ): boolean =>
    {
        if( isTrueRootFixed( ch, st, getStyle )){ return true }

        if( !includeAbsolute || st.position !== 'absolute' ){ return false }

        for( let anc = parentElementOrHost( ch ); anc && anc !== rootEl; anc = parentElementOrHost( anc ))
        {
            const ancStyle = getStyle( anc );

            if( ancStyle && establishesPositionedContainingBlock( ancStyle )){ return false }
        }

        return true;
    };
    const visit = ( parent: Element, depth: number ): void =>
    {
        if( depth >= 256 ){ return }

        let siblings = 0;

        for( const ch of childElementsOf( parent ))
        {
            if( isIgnoredNode( ch, ignoreSelector )){ continue }

            if( siblings >= 64 || ( reads >= 64 && siblings > 0 )){ break }

            siblings++;
            reads++;
            const st = getStyle( ch );

            if( !st || st.display === 'none' ){ continue }

            if( isVisibleComputed( st ) && escapesClip( ch, st ))
            {
                seen.add( ch );
                onFixed( ch );

                continue;
            }

            if( !SCAN_LEAF_TAGS.has( tagOf( ch ))){ visit( ch, depth + 1 ) }
        }
    };
    const selectors = fixedPositionSelectors( includeAbsolute );
    let hinted      = 0;
    const hint = ( parent: Element ): void =>
    {
        for( const ch of childElementsOf( parent ))
        {
            if( isIgnoredNode( ch, ignoreSelector )){ continue }

            const inlineStyle = ( ch as HTMLElement ).style;

            if( inlineStyle?.display === 'none' ){ continue }

            const inline      = inlineStyle?.position ?? '';
            const isInlineEsc = inline === 'fixed' || ( includeAbsolute && inline === 'absolute' );
            const byTopLayer  = !isInlineEsc && !seen.has( ch ) && isTopLayerElement( ch );
            const byRule      = !isInlineEsc && !byTopLayer && hinted < FIXED_RULE_READ_CAP && !seen.has( ch )
                && selectors.some(( sel ) => safeMatches( ch, sel ));

            if(( isInlineEsc || byTopLayer || byRule ) && !seen.has( ch ))
            {
                if( byRule ){ hinted++ }

                const st = getStyle( ch );

                if( isVisibleComputed( st ) && !hasDisplayNoneAncestor( ch, getStyle, rootEl ) && escapesClip( ch, st ))
                {
                    seen.add( ch );
                    onFixed( ch );
                }
            }

            if( !SCAN_LEAF_TAGS.has( tagOf( ch ))){ hint( ch ) }
        }
    };

    visit( rootEl, 0 );
    hint( rootEl );
}

export function createIncrementalScanContext(
    root: HTMLElement,
    options: ScanViewportOptions
): IncrementalScanContext
{
    const retainedChildIdsByParentId = new Map<number | null, Set<number>>();
    const idByElement                = new WeakMap<Element, number>();
    const parentById                 = new Map<number, number | null>();
    const unboxed                    = new Set<number>();
    const boxById                    = new Map<number, VisualBox>() as TrackedBoxMap;
    const elementById                = new Map<number, Element>() as TrackedElementMap;
    const mp                         = Map.prototype;

    const unlinkParent = ( id: number, prevKey: number | null | undefined ): void =>
    {
        if( prevKey !== undefined )
        {
            const prevSet = retainedChildIdsByParentId.get( prevKey );

            if( prevSet )
            {
                prevSet.delete( id );

                if( prevSet.size === 0 ){ retainedChildIdsByParentId.delete( prevKey ) }
            }
        }
    };

    const relinkParent = ( id: number, nextParentId: number | null ): void =>
    {
        if( !boxById.has( id )){ return }

        const prevKey = parentById.get( id );

        if( prevKey === nextParentId ){ return }

        unlinkParent( id, prevKey );
        parentById.set( id, nextParentId );
        memo( retainedChildIdsByParentId, nextParentId, () => new Set<number>()).add( id );
    };

    objAssign( boxById, {
        r   : relinkParent,
        set : ( id: number, box: VisualBox ) =>
        {
            mp.set.call( boxById, id, box );
            unboxed.delete( id );
            relinkParent( id, box.parentId ?? null );

            return boxById;
        },
        delete : ( id: number ) =>
        {
            if( !boxById.has( id )){ return false }

            unlinkParent( id, parentById.get( id ));
            parentById.delete( id );
            mp.delete.call( boxById, id );

            if( elementById.has( id )){ unboxed.add( id ) }

            return true;
        },
        clear : () =>
        {
            retainedChildIdsByParentId.clear();
            parentById.clear();
            mp.clear.call( boxById );

            for( const id of elementById.keys()){ unboxed.add( id ) }
        }
    });

    objAssign( elementById, {
        u   : unboxed,
        set : ( id: number, el: Element ) =>
        {
            mp.set.call( elementById, id, el );
            idByElement.set( el, id );

            if( boxById.has( id )){ unboxed.delete( id ) }
            else { unboxed.add( id ) }

            return elementById;
        },
        delete : ( id: number ) =>
        {
            unboxed.delete( id );

            return mp.delete.call( elementById, id );
        },
        clear : () =>
        {
            unboxed.clear();
            mp.clear.call( elementById );
        }
    });

    const context: IncrementalScanContext =
    {
        root                       : root,
        options                    : options,
        styleRegistry              : options.styleRegistry,
        rootStyle                  : { ...options.baselineRootStyle },
        rootStyleInitialized       : options.baselineRootStyle !== undefined,
        elementById                : elementById,
        boxById                    : boxById,
        retainedChildIdsByParentId : retainedChildIdsByParentId,
        idByElement                : idByElement,
        retainedParentByElement    : new WeakMap<Element, Element | null>(),
        inheritedByBoxId           : new Map<number, Partial<Record<InheritableStyleKey, string>>>(),
        hiddenSubtreeElements      : new Set<Element>(),
        pendingExpandElements      : new Set<Element>(),
        visitedElements            : new WeakSet<Element>(),
        pseudoIdByKey              : new Map<string, number>(),
        pseudoHostById             : new Map<number, number>(),
        nextOrder                  : 0,
        nextLocalId                : 1,
        getNodeId                  : ( node: Node ): number =>
        {
            const el = node.nodeType === 1 ? ( node as Element ) : null;
            let id   = el ? idByElement.get( el ) : undefined;

            if( id === undefined )
            {
                const rawGetId = options.getNodeId;
                id             = rawGetId ? rawGetId( node ) : context.nextLocalId++;

                while( !rawGetId && ( elementById.has( id ) || boxById.has( id ))){ id = context.nextLocalId++ }

                if( el )
                {
                    idByElement.set( el, id );
                    context.nextLocalId = max( context.nextLocalId, id + 1 );
                }
            }

            return id;
        }
    };

    return context;
}

export function seedIncrementalScanContextFromViewport(
    context: IncrementalScanContext,
    scanResult: ScanViewportResult
): void
{
    const { elementById, boxById, idByElement, visitedElements, retainedParentByElement } = context;
    const prevBoxes              = new Map<number, VisualBox>( boxById );
    elementById.clear();
    boxById.clear();
    context.rootStyle            = { ...scanResult.rootStyle };
    context.rootStyleInitialized = true;
    context.nextOrder            = 0;

    for( const box of scanResult.boxes )
    {
        const el = scanResult.elementById.get( box.id );

        if( !el && scanResult.pseudoIds.has( box.id ))
        {
            boxById.set( box.id, { ...box });
            context.nextLocalId = max( context.nextLocalId, box.id + 1 );
        }

        if( !el ){ continue }

        box.hoverStyleId ??= prevBoxes.get( box.id )?.hoverStyleId;
        elementById.set( box.id, el );
        boxById.set( box.id, { ...box });
        idByElement.set( el, box.id );
        visitedElements.add( el );
        context.nextLocalId = max( context.nextLocalId, box.id + 1 );
        context.nextOrder   = max( context.nextOrder, floor( box.order ) + 1 );
        retainedParentByElement.set(
            el,
            ( box.parentId !== undefined ? scanResult.elementById.get( box.parentId ) : null ) ?? null
        );
    }
}

function isDisplayNoneSubtree( el: Element, context: IncrementalScanContext ): boolean
{
    if( !context.hiddenSubtreeElements.has( el )){ return false }

    const computed = readComputed( el );

    return !computed || computed.display === 'none';
}

export function computeIncrementalBoxOrder(
    element: Element,
    existingOrder: number | undefined,
    context: IncrementalScanContext,
    upserts?: Map<number, VisualBox>
): number
{
    const { options, hiddenSubtreeElements, root } = context;
    const isSkipped  = ( el: Element ): boolean => isIgnoredNode( el, options.ignoreSelector ) || hiddenSubtreeElements.has( el );
    const canDescend = ( el: Element ): boolean =>
        !isIgnoredNode( el, options.ignoreSelector ) && !isDisplayNoneSubtree( el, context ) && !SCAN_LEAF_TAGS.has( tagOf( el ));
    const stepDom    = ( back: boolean ): number | undefined =>
    {
        for( let curr: Element | null = element, step = 0; step < ORDER_DOM_STEPS && curr; step++ )
        {
            if( back )
            {
                if( curr === root ){ break }

                if( curr.previousElementSibling )
                {
                    curr = curr.previousElementSibling;

                    while( canDescend( curr ) && curr.lastElementChild && ++step < ORDER_DOM_STEPS ){ curr = curr.lastElementChild }
                }
                else
                {
                    curr = curr.parentElement;
                }
            }
            else if( canDescend( curr ) && curr.firstElementChild )
            {
                curr = curr.firstElementChild;
            }
            else
            {
                while( curr && curr !== root && !curr.nextElementSibling ){ curr = curr.parentElement }

                curr = curr && curr !== root ? curr.nextElementSibling : null;
            }

            const ord = curr && !isSkipped( curr ) ? getRetainedBox( curr, context )?.order : undefined;

            if( ord !== undefined ){ return ord }
        }

        return undefined;
    };

    const prevOrder = stepDom( true );
    const nextOrder = stepDom( false );

    if(
        existingOrder !== undefined &&
        ( prevOrder === undefined || existingOrder > prevOrder ) &&
        ( nextOrder === undefined || existingOrder < nextOrder )
    )
    {
        return existingOrder;
    }

    if( prevOrder !== undefined && nextOrder !== undefined )
    {
        if( prevOrder < nextOrder )
        {
            const mid = ( prevOrder + nextOrder ) / 2;

            if( mid > prevOrder && mid < nextOrder ){ return mid }

            for( const [ bid, b ] of context.boxById )
            {
                if( b.order >= nextOrder )
                {
                    b.order += 1;
                    const u  = upserts?.get( bid );

                    if( u ){ u.order = b.order }
                }
            }

            context.nextOrder += 1;

            return ( prevOrder + nextOrder + 1 ) / 2;
        }

        return prevOrder + 1e-4;
    }

    if( prevOrder === undefined && nextOrder !== undefined )
    {
        return nextOrder - 1;
    }

    if( prevOrder !== undefined && context.nextOrder <= prevOrder )
    {
        const bumped      = floor( prevOrder ) + 1;
        context.nextOrder = bumped + 1;

        return bumped;
    }

    return context.nextOrder++;
}

function removePseudoBoxes( hostId: number, context: IncrementalScanContext, caches: SliceCaches, purgeIds = false ): void
{
    for( const which of PSEUDO_KINDS )
    {
        const key = `${hostId}:${which}`;
        const pid = context.pseudoIdByKey.get( key );

        if( pid !== undefined )
        {
            if( context.boxById.delete( pid ))
            {
                caches[ 3 ].delete( pid );
                caches[ 4 ].add( pid );
            }

            if( purgeIds )
            {
                context.pseudoIdByKey.delete( key );
                context.pseudoHostById.delete( pid );
            }
        }
    }
}

function removeBoxFromContext( id: number, context: IncrementalScanContext, caches: SliceCaches ): void
{
    const el = context.elementById.get( id );
    removePseudoBoxes( id, context, caches, !el || !el.isConnected );
    context.elementById.delete( id );
    context.boxById.delete( id );
    context.inheritedByBoxId.delete( id );
    caches[ 3 ].delete( id );
    caches[ 4 ].add( id );
}

function collectDirectRetainedUnderUnretained(
    containerEl: Element,
    parentKey: number | null,
    excludeId: number | undefined,
    context: IncrementalScanContext
): number[]
{
    const initKids = childElementsOf( containerEl );

    if( initKids.length === 0 || SCAN_LEAF_TAGS.has( tagOf( containerEl ))){ return [] }

    const candidates = context.retainedChildIdsByParentId.get( parentKey );

    if( !candidates || candidates.size === 0 ){ return [] }

    const cap = candidates.size - ( excludeId !== undefined && candidates.has( excludeId ) ? 1 : 0 );

    if( cap <= 0 ){ return [] }

    const { idByElement, boxById, elementById, options } = context;
    const found: number[]                                = [];
    const queue: Element[]                               = [ containerEl ];
    let steps                                            = 0;

    for( let qIdx = 0; qIdx < queue.length; qIdx++ )
    {
        const curr = queue[ qIdx ]!;

        for( const ch of childElementsOf( curr ))
        {
            if( isIgnoredNode( ch, options.ignoreSelector ) || isDisplayNoneSubtree( ch, context )){ continue }

            if( ++steps > cap )
            {
                const matched: number[] = [];

                for( const cid of candidates )
                {
                    if( cid !== excludeId )
                    {
                        const candEl = elementById.get( cid );

                        if( candEl && isInRootOrShadow( containerEl, candEl )){ matched.push( cid ) }
                    }
                }

                return matched;
            }

            const cid = idByElement.get( ch );

            if( cid !== undefined && cid !== excludeId && boxById.has( cid ))
            {
                found.push( cid );
            }
            else if( childElementsOf( ch ).length > 0 && !SCAN_LEAF_TAGS.has( tagOf( ch )))
            {
                queue.push( ch );
            }
        }
    }

    return found;
}

export function sweepSubtreeBoxes( subtreeRoot: Element, context: IncrementalScanContext, caches: SliceCaches, keepFixed = false ): void
{
    const {
        root,
        elementById,
        boxById,
        idByElement,
        retainedChildIdsByParentId,
        hiddenSubtreeElements,
        pendingExpandElements
    } = context;

    hiddenSubtreeElements.delete( subtreeRoot );
    pendingExpandElements.delete( subtreeRoot );

    const removeSubtreeById = ( rootBoxId: number ): void =>
    {
        const stack = [ rootBoxId ];

        while( stack.length > 0 )
        {
            const curId = stack.pop()!;

            if( !boxById.has( curId ) && !elementById.has( curId )){ continue }

            const children = retainedChildIdsByParentId.get( curId );

            if( children )
            {
                for( const childId of children ){ stack.push( childId ) }
            }

            removeBoxFromContext( curId, context, caches );
        }
    };

    const selfId          = idByElement.get( subtreeRoot );
    const wasSelfRetained = selfId !== undefined && boxById.has( selfId );

    if( selfId !== undefined && ( wasSelfRetained || elementById.has( selfId )))
    {
        removeSubtreeById( selfId );
    }

    if( childElementsOf( subtreeRoot ).length === 0 && tagOf( subtreeRoot ) !== 'iframe' ){ return }

    // Root-level fixed boxes are indexed under the null parent, outside the retained-children chain walked above
    for( const fid of keepFixed ? [] : retainedChildIdsByParentId.get( null ) ?? [] )
    {
        const fEl = boxById.get( fid )?.fixed && elementById.get( fid );

        if( fEl && isInRootOrShadow( subtreeRoot, fEl )){ removeSubtreeById( fid ) }
    }

    for( const set of [ hiddenSubtreeElements, pendingExpandElements ])
    {
        for( const el of set ){ if( isInRootOrShadow( subtreeRoot, el )){ set.delete( el ) } }
    }

    const unboxed = ( elementById as TrackedElementMap ).u;

    if( unboxed && unboxed.size > 0 )
    {
        for( const uid of fromIter( unboxed ))
        {
            const uEl = elementById.get( uid );

            if( uEl && ( uEl === subtreeRoot || isInRootOrShadow( subtreeRoot, uEl )))
            {
                removeBoxFromContext( uid, context, caches );
            }
        }
    }

    if( wasSelfRetained || boxById.size === 0 ){ return }

    if( subtreeRoot.isConnected && isInRootOrShadow( root, subtreeRoot ))
    {
        const ancEl  = findNearestRetainedAncestor( subtreeRoot, context );
        const ancKey = ancEl ? ( idByElement.get( ancEl ) ?? null ) : null;

        for( const cid of collectDirectRetainedUnderUnretained( subtreeRoot, ancKey, selfId, context ))
        {
            removeSubtreeById( cid );
        }
    }
    else
    {
        for( const [ knownId, knownEl ] of fromIter( elementById ))
        {
            if( knownEl === subtreeRoot || isInRootOrShadow( subtreeRoot, knownEl )){ removeSubtreeById( knownId ) }
        }
    }
}

function createSliceCaches( context: IncrementalScanContext ): SliceCaches
{
    return [
        resolveScanEnv( context.options, context.root ),
        new Map<Element, DOMRect>(),
        new Map<Element, RetainedParentTuple>(),
        new Map<number, VisualBox>(),
        new Set<number>(),
        new Set<Element>(),
        new Set<Element>()
    ];
}

function finalizeSliceResult(
    context: IncrementalScanContext,
    caches?: SliceCaches,
    processedNodes = 0,
    remainingNodes = 0,
    overflowElements: Element[] = []
): IncrementalScanResult
{
    const measuredRects = new Map<number, DOMRect>();

    if( caches )
    {
        for( const [ el, rect ] of caches[ 1 ])
        {
            const id = context.idByElement.get( el );

            if( id !== undefined ){ measuredRects.set( id, rect ) }
        }
    }

    return {
        upserts              : caches ? fromIter( caches[ 3 ].values()).sort(( a, b ) => a.order - b.order ) : [],
        removedIds           : caches ? fromIter( caches[ 4 ]) : [],
        animatedElements     : caches ? fromIter( caches[ 5 ]) : [],
        hoverTaintedElements : caches ? fromIter( caches[ 6 ]) : [],
        measuredRects        : measuredRects,
        overflowElements     : overflowElements,
        processedNodes       : processedNodes,
        remainingNodes       : remainingNodes
    };
}

export function evaluateIncrementalElement(
    element: Element,
    context: IncrementalScanContext,
    caches: SliceCaches,
    onDiscoverChild: ( child: Element ) => void,
    tryConsumeReparentBudget: () => boolean = () => true,
    onDeferReparent: ( child: Element ) => void = onDiscoverChild
): void
{
    const [ env, rects, parents, upserts, removed, anim, hovered ] = caches;
    const getStyle                                                 = env[ 8 ];
    const {
        root,
        options,
        boxById,
        elementById,
        inheritedByBoxId,
        hiddenSubtreeElements,
        pendingExpandElements,
        visitedElements,
        retainedParentByElement,
        getNodeId
    } = context;

    if( !element.isConnected || !isInRootOrShadow( root, element ) || isIgnoredNode( element, options.ignoreSelector ))
    {
        sweepSubtreeBoxes( element, context, caches );

        return;
    }

    const parentEl        = parentElementOrHost( element );
    const enclosingSelect = parentEl ? safeClosest( parentEl, 'select' ) : null;

    if( enclosingSelect && isInRootOrShadow( root, enclosingSelect ))
    {
        sweepSubtreeBoxes( element, context, caches );

        if( !isIgnoredNode( enclosingSelect, options.ignoreSelector )){ onDiscoverChild( enclosingSelect ) }

        return;
    }

    options.onElementVisited?.( element );
    ensureContextRootStyle( context, getStyle );

    const getDomRect   = ( el: Element ): DOMRect => memo( rects, el, () => el.getBoundingClientRect());
    const getParentCtx = ( p: Element ): RetainedParentTuple => memo( parents, p, () =>
    {
        if( tagOf( p ) === 'iframe' && p.ownerDocument !== element.ownerDocument )
        {
            const ib  = tryReadIframeBody( p );
            const win = ib?.ownerDocument?.defaultView;

            return [ getNodeId( p ), ib ?? p, 0, 0, round( win?.scrollX || 0 ), round( win?.scrollY || 0 ), 1, 1 ];
        }

        const gp = findNearestRetainedAncestor( p, context );
        const gc = gp ? getParentCtx( gp ) : null;

        return buildParentContextFromMetrics( getNodeId( p ), p, getStyle( p ), getDomRect( p ), undefined, gc?.[ 6 ], gc?.[ 7 ]);
    });

    const commitUpsert = ( box: VisualBox, el: Element, parentNode: Element | null ): void =>
    {
        retainedParentByElement.set( el, parentNode );
        boxById.set( box.id, { ...box });
        elementById.set( box.id, el );
        removed.delete( box.id );
        upserts.set( box.id, { ...box });
    };

    const computed = getStyle( element );

    if( !computed || computed.display === 'none' || hasDisplayNoneAncestor( element, getStyle, root, hiddenSubtreeElements ))
    {
        options.onStickyElement?.( element, false );
        sweepSubtreeBoxes( element, context, caches );

        if( computed && computed.display === 'none' ){ hiddenSubtreeElements.add( element ) }

        return;
    }

    options.onStickyElement?.( element, isStickyPos( computed ));

    // visibility:hidden|collapse hides only the element itself, descendants may re-enable visibility (same as the full scan)
    const selfHidden = !isVisibleComputed( computed );

    if( !selfHidden ){ trackDynamicStates( element, computed, anim, hovered, options.noAnimSelector ) }

    const forceNestedExpand = hiddenSubtreeElements.delete( element ) || pendingExpandElements.delete( element );
    const wasNeverVisited   = !visitedElements.has( element );
    visitedElements.add( element );

    const tag         = tagOf( element );
    const iframeBody  = tag === 'iframe' ? tryReadIframeBody( element ) : null;
    const isMediaLeaf = MEDIA_LEAF_TAGS.has( tag );
    const isScanLeaf  = SCAN_LEAF_TAGS.has( tag );

    const expandChildrenIfNeeded = ( newlyRetained = false ): void =>
    {
        if( ( isScanLeaf && !iframeBody ) || ( !wasNeverVisited && !forceNestedExpand && !newlyRetained )){ return }

        const kids = iframeBody ? childElementsOf( iframeBody ) : childElementsOf( element );

        for( const child of kids )
        {
            if(
                !isIgnoredNode( child, options.ignoreSelector ) &&
                ( wasNeverVisited || forceNestedExpand || !getRetainedBox( child, context ))
            )
            {
                if( forceNestedExpand ){ pendingExpandElements.add( child ) }

                onDiscoverChild( child );
            }
        }
    };

    if( tag === 'html' || tag === 'body' )
    {
        options.onElementHydrated?.( element );
        expandChildrenIfNeeded();

        return;
    }

    const reparentRetainedChildIds = ( childIds: readonly number[], newParentEl: Element | null ): void =>
    {
        if( childIds.length === 0 ){ return }

        const newParentKey = newParentEl ? getNodeId( newParentEl ) : null;
        let newParentCtx   : RetainedParentTuple | null | undefined;

        for( const childId of childIds )
        {
            const curr            = elementById.get( childId );
            const existingDescBox = boxById.get( childId );

            if( !curr || !existingDescBox ){ continue }

            if( !curr.isConnected || !isInRootOrShadow( root, curr ))
            {
                sweepSubtreeBoxes( curr, context, caches );

                continue;
            }

            if( isIgnoredNode( curr, options.ignoreSelector ) || hiddenSubtreeElements.has( curr )){ continue }

            if( !tryConsumeReparentBudget())
            {
                ( boxById as TrackedBoxMap ).r?.( childId, newParentKey );
                retainedParentByElement.set( curr, newParentEl );
                onDeferReparent( curr );

                continue;
            }

            if( newParentCtx === undefined )
            {
                newParentCtx = newParentEl ? getParentCtx( newParentEl ) : null;
            }

            const descStyle             = getStyle( curr );
            const updatedBox: VisualBox = { ...existingDescBox };
            applyProjectedBoxCoords(
                updatedBox,
                curr,
                descStyle,
                invertTransformRect( curr, descStyle ?? undefined, getDomRect( curr )),
                newParentCtx,
                env
            );
            commitUpsert( updatedBox, curr, newParentEl );

            // Descendants are recorded in the cumulative ancestor scale, which changed only if the reparented box resized
            if( updatedBox.w !== existingDescBox.w || updatedBox.h !== existingDescBox.h )
            {
                parents.delete( curr );
                reparentRetainedChildIds( fromIter( context.retainedChildIdsByParentId.get( childId ) ?? [] ), curr );
            }
        }
    };

    const id               = getNodeId( element );
    const retainedParentEl = findNearestRetainedAncestor( element, context );
    const unretainCurrent  = (): void =>
    {
        const directChildIds = fromIter( context.retainedChildIdsByParentId.get( id ) ?? [] );
        removeBoxFromContext( id, context, caches );
        reparentRetainedChildIds( directChildIds, retainedParentEl );
    };

    if( selfHidden )
    {
        if( boxById.has( id ) || elementById.has( id )){ unretainCurrent() }

        retainedParentByElement.set( element, retainedParentEl );
        hiddenSubtreeElements.add( element );

        if( !isScanLeaf || iframeBody )
        {
            for( const child of ( iframeBody ? childElementsOf( iframeBody ) : childElementsOf( element )))
            {
                if( !isIgnoredNode( child, options.ignoreSelector )){ onDiscoverChild( child ) }
            }
        }

        return;
    }

    const domRect                          = getDomRect( element );
    const frameEl                          = frameElementOf( element );
    const effEnv                           = frameEl
        ? (( fr ) =>
        {
            const f = env.slice() as unknown as ScanEnv;
            f[ 0 ]  = fr.width || env[ 0 ];
            f[ 1 ]  = fr.height || env[ 1 ];

            return f;
        })( getDomRect( frameEl ))
        : env;
    const [ untransformed, inVp, hasArea ] = measureElement( element, computed, effEnv, domRect );

    if( !hasArea )
    {
        const clips                     = isNonVisibleOverflow( computed );
        const offscreenTransformWrapper = !clips
            && !isScanLeaf
            && !isZeroOpacity( computed )
            && untransformed.width > 0
            && untransformed.height > 0
            && isNonNone( readCombinedTransform( computed ));
        const keepTransformedParent     = offscreenTransformWrapper && (
            ( context.retainedChildIdsByParentId.get( id )?.size ?? 0 ) > 0
            || collectDirectRetainedUnderUnretained( element, retainedParentEl ? getNodeId( retainedParentEl ) : null, id, context ).length > 0
        );

        if( !keepTransformedParent )
        {
            if( inVp && !isMediaLeaf ){ options.onElementHydrated?.( element ) }

            if( clips ){ sweepSubtreeBoxes( element, context, caches, true ) }
            else if( boxById.has( id )){ unretainCurrent() }

            if( clips )
            {
                if( childElementsOf( element ).length > 0 && !isScanLeaf )
                {
                    pendingExpandElements.add( element );
                    probeRootFixed( element, options.ignoreSelector, getStyle, onDiscoverChild, !establishesPositionedContainingBlock( computed ));
                }
            }
            else
            {
                expandChildrenIfNeeded();
            }

            return;
        }
    }

    options.onElementHydrated?.( element );

    const existingBox = boxById.get( id );
    let retain        = shouldRetainElement( element, computed, options, getStyle )
        || Boolean( existingBox && existingBox.hoverStyleId !== undefined && safeMatches( element, ':hover' ));

    if( !retain && isZeroOpacity( computed ))
    {
        sweepSubtreeBoxes( element, context, caches );
        hiddenSubtreeElements.add( element );

        return;
    }

    const elemChildren = isScanLeaf ? [] : childElementsOf( element );

    if( !retain && (( !retainedParentEl && ( isFixedPos( computed ) || isTopLayerElement( element ))) || isStickyPos( computed )) && elemChildren.length > 0 )
    {
        const parentKey = retainedParentEl ? getNodeId( retainedParentEl ) : null;
        retain          = ( context.retainedChildIdsByParentId.get( id )?.size ?? 0 ) > 0 ||
            collectDirectRetainedUnderUnretained( element, parentKey, id, context ).length > 0 ||
            walkVisibleSubtree( element, 16, options.ignoreSelector, getStyle, ( ch, st ) => shouldRetainElement( ch, st, options, getStyle ));
    }

    if( !retain )
    {
        retainedParentByElement.set( element, retainedParentEl );

        if( boxById.has( id )){ unretainCurrent() }

        if(( existingBox?.inline || isFoldedInlineChild( element, options, getStyle )) && parentEl )
        {
            onDiscoverChild( parentEl );
        }

        expandChildrenIfNeeded();

        return;
    }

    const parentCtx       = retainedParentEl ? getParentCtx( retainedParentEl ) : null;
    const [ box, masked ] = makePopulatedBox(
        id,
        computeIncrementalBoxOrder( element, existingBox?.order, context, upserts ),
        element,
        computed,
        untransformed,
        parentCtx,
        options,
        getNodeId,
        effEnv,
        undefined,
        domRect
    );

    if( existingBox?.hoverStyleId !== undefined ){ box.hoverStyleId = existingBox.hoverStyleId }

    const hasRetainedKids    = Boolean( box.text?.includes( INLINE_PLACEHOLDER ))
        || ( context.retainedChildIdsByParentId.get( id )?.size ?? 0 ) > 0
        || ( elemChildren.length > 0 && walkVisibleSubtree( element, 16, options.ignoreSelector, getStyle, ( ch, st ) => shouldRetainElement( ch, st, options, getStyle )));
    const activeInherited    = ( parentCtx ? inheritedByBoxId.get( parentCtx[ 0 ]) : undefined ) ?? context.rootStyle;
    const prevAdopted        = options.inheritedCache?.get( id ) ?? inheritedByBoxId.get( id );
    const effectiveInherited = assignBoxStyleAndInherited( box, element, computed, masked, activeInherited, options, prevAdopted, hasRetainedKids );
    inheritedByBoxId.set( id, effectiveInherited );

    parents.set( element, buildParentContextFromMetrics( id, element, computed, domRect, untransformed, parentCtx?.[ 6 ], parentCtx?.[ 7 ]));
    commitUpsert( box, element, retainedParentEl );
    syncPseudoBoxes( element, box, computed, masked, effectiveInherited, context, caches );

    if( !existingBox )
    {
        const prevParentKey = retainedParentEl ? getNodeId( retainedParentEl ) : null;
        const adoptedIds    = collectDirectRetainedUnderUnretained( element, prevParentKey, id, context );
        reparentRetainedChildIds( adoptedIds, element );

        // A phrasing child that just got its own box was previously folded into the parent's text: re-read the parent
        if(( box.inline || INLINE_PHRASING_TAGS.has( tagOf( element ))) && parentEl && hasDirectNonWhitespaceText( parentEl ))
        {
            onDiscoverChild( parentEl );
        }
    }
    else if( Boolean( existingBox.inline ) !== Boolean( box.inline ) && parentEl )
    {
        onDiscoverChild( parentEl );
    }

    expandChildrenIfNeeded( !existingBox );
}

export function scanMicroCheckpoint(
    targets: Iterable<Element>,
    context: IncrementalScanContext,
    maxNodes = DEFAULT_MICRO_CHECKPOINT_MAX_NODES,
    budgetMs = Infinity,
    nowFn: () => number = () => performance.now()
): IncrementalScanResult
{
    if( maxNodes <= 0 ){ return finalizeSliceResult( context ) }

    const startMs = nowFn();

    const { root, options, visitedElements, hiddenSubtreeElements, pendingExpandElements } = context;
    const caches            = createSliceCaches( context );
    const queued            = new Set<Element>();
    const needsVisit        = ( el: Element ): boolean => !visitedElements.has( el ) || hiddenSubtreeElements.has( el );
    const enqueueUnretained = ( el: Element | null ): void =>
    {
        if( el && ( needsVisit( el ) || !getRetainedBox( el, context ))){ queued.add( el ) }
    };

    const anchorList: Element[] = [];

    for( const rawTarget of targets )
    {
        if( !rawTarget ){ continue }

        if( !rawTarget.isConnected || !isInRootOrShadow( root, rawTarget ))
        {
            queued.add( rawTarget );

            continue;
        }

        const rawParent       = parentElementOrHost( rawTarget );
        const enclosingSelect = rawParent ? safeClosest( rawParent, 'select' ) : null;
        const target          = enclosingSelect && isInRootOrShadow( root, enclosingSelect ) ? enclosingSelect : rawTarget;
        const closest         = safeClosest( target, INTERACTIVE_SELECTOR );
        const anchor          = closest && isInRootOrShadow( root, closest ) ? closest : target;
        anchorList.push( anchor );

        const ancs: Element[] = [];

        for(
            let anc = parentElementOrHost( anchor );
            anc && anc !== root && isInRootOrShadow( root, anc ) && !getRetainedBox( anc, context );
            anc = parentElementOrHost( anc )
        )
        {
            if( needsVisit( anc )){ ancs.unshift( anc ) }
        }

        for( const anc of ancs ){ queued.add( anc ) }

        queued.add( anchor );
        queued.add( target );
    }

    for( const anchor of anchorList )
    {
        if( !SCAN_LEAF_TAGS.has( tagOf( anchor )))
        {
            for( const c of childElementsOf( anchor )){ enqueueUnretained( c ) }
        }
        else if( tagOf( anchor ) === 'iframe' )
        {
            const ib = tryReadIframeBody( anchor );

            if( ib ){ for( const c of childElementsOf( ib )){ enqueueUnretained( c ) } }
        }

        enqueueUnretained( anchor.nextElementSibling );

        const parentEl = parentElementOrHost( anchor );

        if( parentEl && parentEl !== root && isInRootOrShadow( root, parentEl ))
        {
            let n = 0;

            for( const sib of childElementsOf( parentEl ))
            {
                if( n++ >= 16 ){ break }

                if( sib !== anchor && needsVisit( sib )){ queued.add( sib ) }
            }
        }
    }

    for( let rc = root.lastElementChild, n = 0; rc && n < 32; rc = rc.previousElementSibling, n++ )
    {
        if( !visitedElements.has( rc ) && !isIgnoredNode( rc, options.ignoreSelector )){ queued.add( rc ) }
    }

    let processedNodes     = 0;
    let queuedProcessed    = 0;
    let deferredExtraCount = 0;
    let budgetExhausted    = false;
    const processedInCall  = new Set<Element>();
    const overflowSet      = new Set<Element>();
    const parentOfQueued   = new Map<Element, Element>();
    const withinBudget     = (): boolean =>
        !budgetExhausted && processedNodes < maxNodes && ( processedNodes === 0 || ( nowFn() - startMs ) < budgetMs || !( budgetExhausted = true ));

    for( const el of queued )
    {
        if( withinBudget())
        {
            processedNodes++;
            queuedProcessed++;
            processedInCall.add( el );
            evaluateIncrementalElement(
                el, context, caches,
                ( child ) =>
                {
                    if( !queued.has( child ))
                    {
                        parentOfQueued.set( child, el );
                        queued.add( child );
                    }
                },
                () => ( !budgetExhausted && processedNodes < maxNodes && ( nowFn() - startMs ) < budgetMs ) ? Boolean( ++processedNodes ) : !( budgetExhausted = true ),
                ( child ) =>
                {
                    overflowSet.add( child );

                    if( !queued.has( child ) || processedInCall.has( child )){ deferredExtraCount++ }
                    else { parentOfQueued.delete( child ) }
                }
            );
        }
        else
        {
            const parentEl = parentOfQueued.get( el );

            if( parentEl ){ pendingExpandElements.add( parentEl ) }

            overflowSet.add( parentEl ?? el );
        }
    }

    return finalizeSliceResult(
        context,
        caches,
        processedNodes,
        ( queued.size - queuedProcessed ) + deferredExtraCount,
        fromIter( overflowSet )
    );
}

export function scanDirtySlice(
    dirtyQueue: Set<Element>,
    context: IncrementalScanContext,
    budgetMs = DEFAULT_IDLE_SLICE_BUDGET_MS,
    nowFn: () => number = () => performance.now()
): IncrementalScanResult
{
    if( dirtyQueue.size === 0 ){ return finalizeSliceResult( context ) }

    const startMs                     = nowFn();
    const caches                      = createSliceCaches( context );
    const processedInCall             = new Set<Element>();
    const deferredReparent: Element[] = [];
    let processedNodes                = 0;
    let budgetExhausted               = false;

    for( const el of dirtyQueue )
    {
        if( budgetExhausted || ( processedNodes > 0 && ( nowFn() - startMs ) >= budgetMs )){ break }

        dirtyQueue.delete( el );
        processedInCall.add( el );
        processedNodes++;
        evaluateIncrementalElement(
            el, context, caches,
            ( child ) => { if( !processedInCall.has( child )){ dirtyQueue.add( child ) } },
            () => ( budgetExhausted || ( nowFn() - startMs ) >= budgetMs ) ? !( budgetExhausted = true ) : Boolean( ++processedNodes ),
            ( child ) => { deferredReparent.push( child ) }
        );
    }

    for( const deferred of deferredReparent ){ dirtyQueue.add( deferred ) }

    return finalizeSliceResult( context, caches, processedNodes, dirtyQueue.size );
}

function pickMajority( vals: Iterable<string | undefined>, total: number ): string | undefined
{
    if( total < 2 ){ return undefined }

    const counts = new Map<string, number>();
    let bestVal  = '';
    let bestCnt  = 0;

    for( const v of vals )
    {
        if( v )
        {
            const cnt = ( counts.get( v ) ?? 0 ) + 1;
            counts.set( v, cnt );

            if( cnt > bestCnt )
            {
                bestCnt = cnt;
                bestVal = v;
            }
        }
    }

    return bestCnt >= 2 && bestCnt * 2 > total ? bestVal : undefined;
}

function yieldMainThread(): Promise<void>
{
    const g = globalThis as unknown as { scheduler? : { yield? : () => Promise<void> } };

    if( typeof g.scheduler?.yield === 'function' ){ return g.scheduler.yield() }

    if( typeof MessageChannel === 'function' )
    {
        return new Promise(( resolve ) =>
        {
            const ch           = new MessageChannel();
            ch.port1.onmessage = () =>
            {
                ch.port1.onmessage = null;
                ch.port1.close();
                ch.port2.close();
                resolve();
            };
            ch.port2.postMessage( null );
        });
    }

    return new Promise(( resolve ) => setTimeout( resolve, 0 ));
}

function shouldYieldSlice( sliceStartMs: number, budgetMs: number ): boolean
{
    const nav = ( typeof navigator !== 'undefined' ? navigator : undefined ) as
        ( Navigator & { scheduling? : { isInputPending? : () => boolean } }) | undefined;

    return Boolean( nav?.scheduling?.isInputPending?.()) || ( performance.now() - sliceStartMs ) >= budgetMs;
}

function emptyScanResult(): ScanViewportResult
{
    return {
        boxes                : [],
        elementById          : new Map(),
        rectById             : new Map(),
        totalDomNodes        : 0,
        skippedNodes         : 0,
        animatedElements     : [],
        hoverTaintedElements : [],
        pseudoIds            : new Set()
    };
}

function prepareFullScan(
    root: HTMLElement,
    options: ScanViewportOptions,
    incrementalContext?: IncrementalScanContext
)
{
    const env      = resolveScanEnv( options, root );
    const getStyle = env[ 8 ];

    if( incrementalContext )
    {
        objAssign( incrementalContext, {
            root                    : root,
            options                 : options,
            styleRegistry           : options.styleRegistry,
            retainedParentByElement : new WeakMap<Element, Element | null>(),
            visitedElements         : new WeakSet<Element>()
        });
        incrementalContext.inheritedByBoxId.clear();
        incrementalContext.hiddenSubtreeElements.clear();
        incrementalContext.pendingExpandElements.clear();
    }

    const ctx = incrementalContext ?? createIncrementalScanContext( root, options );

    return {
        env         : env,
        getStyle    : getStyle,
        ctx         : ctx,
        boxes       : [] as VisualBox[],
        elementById : new Map<number, Element>(),
        rectById    : new Map<number, DOMRect>(),
        maskedIds   : new Set<number>(),
        pseudoMeta  : new Map<number, [ number, CSSStyleDeclaration, boolean ]>(),
        anim        : new Set<Element>(),
        hovered     : new Set<Element>()
    };
}

function finalizeFullScan(
    root: HTMLElement,
    options: ScanViewportOptions,
    incrementalContext: IncrementalScanContext | undefined,
    state: ReturnType<typeof prepareFullScan>,
    totalDomNodes: number
): ScanViewportResult
{
    const { env, getStyle, ctx, boxes, elementById, rectById, maskedIds, pseudoMeta, anim, hovered } = state;

    if( incrementalContext )
    {
        for( const [ key, pid ] of fromIter( incrementalContext.pseudoIdByKey ))
        {
            const hostId = incrementalContext.pseudoHostById.get( pid );

            if( !pseudoMeta.has( pid ) && ( hostId === undefined || !elementById.has( hostId )))
            {
                incrementalContext.pseudoIdByKey.delete( key );
                incrementalContext.pseudoHostById.delete( pid );
            }
        }
    }

    const rootStyle          = options.baselineRootStyle ? { ...options.baselineRootStyle } : extractRootInheritedStyle( root, getStyle );
    const adoptedById        = new Map<number, VisualStyleRecord>();
    const textSamples        : Array<Partial<Record<InheritableStyleKey, string>>> = [];
    const childrenByParentId = new Map<number, SampleTuple[]>();
    const hasInheritedCache  = Boolean( options.inheritedCache ?? incrementalContext );

    for( let i = boxes.length - 1; i >= 0; i-- )
    {
        const box = boxes[ i ]!;

        if( pseudoMeta.has( box.id )){ continue }

        const isText  = doesTagNeedTextStyles( box.tag, Boolean( box.text ));
        let adopted   = isText ? undefined : options.inheritedCache?.get( box.id );
        const desired = isText
            ? readRawInheritedValues( getStyle( elementById.get( box.id )! )! )
            : { ...adopted };

        if( isText )
        {
            textSamples.push( desired );
        }
        else
        {
            const kids = childrenByParentId.get( box.id );

            if( !adopted )
            {
                const domRect = rectById.get( box.id );
                let samples   = kids;

                if(
                    hasInheritedCache &&
                    domRect &&
                    ( round( domRect.top ) < -env[ 4 ] || round( domRect.bottom ) > env[ 1 ] + env[ 4 ])
                )
                {
                    samples = [];
                    walkVisibleSubtree( elementById.get( box.id )!, 32, options.ignoreSelector, getStyle, ( ch, st ) =>
                    {
                        const chTag = tagOf( ch );

                        if( doesTagNeedTextStyles( chTag, readBoxText( ch, chTag, options, getStyle ).length > 0 ))
                        {
                            samples!.push([ true, readRawInheritedValues( st ) ]);

                            return 'skip';
                        }

                        return shouldRetainElement( ch, st, options, getStyle ) ? 'skip' : false;
                    });
                }

                if( samples?.length )
                {
                    adopted = {};

                    for( const key of INH_KEYS )
                    {
                        let totalWith = 0;
                        const win     = pickMajority(
                            samples.map(( s ) =>
                            {
                                if( s[ 1 ][ key ] || s[ 0 ]){ totalWith++ }

                                return s[ 1 ][ key ];
                            }),
                            totalWith
                        );

                        if( win )
                        {
                            desired[ key ] = adopted[ key ] = win;
                        }
                        else if( totalWith === 1 && samples.length === 1 && samples[ 0 ]![ 1 ][ key ])
                        {
                            desired[ key ] = samples[ 0 ]![ 1 ][ key ];
                        }
                    }

                    options.inheritedCache?.set( box.id, adopted );
                }
            }
            else if( kids?.length === 1 )
            {
                for( const key of INH_KEYS ){ desired[ key ] ??= kids[ 0 ]![ 1 ][ key ] }
            }

            if( adopted ){ adoptedById.set( box.id, adopted ) }
        }

        if( box.parentId !== undefined )
        {
            memo( childrenByParentId, box.parentId, () => [] ).push([ isText, desired ]);
        }
    }

    if( !options.baselineRootStyle && textSamples.length >= 2 )
    {
        for( const key of INH_KEYS )
        {
            if( rootStyle[ key ] === undefined )
            {
                const win = pickMajority(
                    textSamples.map(( s ) => ( isDefaultInheritable( key, s[ key ]) ? undefined : s[ key ])),
                    textSamples.length
                );

                if( win ){ rootStyle[ key ] = win }
            }
        }
    }

    const effInh = ctx.inheritedByBoxId;

    for( let i = 0; i < boxes.length; i++ )
    {
        const box = boxes[ i ]!;
        const pm  = pseudoMeta.get( box.id );
        box.order = i;

        if( pm )
        {
            registerPseudoBoxStyle( box, pm[ 1 ], pm[ 2 ], effInh.get( pm[ 0 ]) ?? rootStyle, options, pm[ 0 ] === -1 || ( box.tag === 'div' && box.fixed && box.parentId === undefined ));

            continue;
        }

        const el = elementById.get( box.id )!;

        effInh.set(
            box.id,
            assignBoxStyleAndInherited(
                box,
                el,
                getStyle( el )!,
                maskedIds.has( box.id ),
                ( box.parentId !== undefined ? effInh.get( box.parentId ) : undefined ) ?? rootStyle,
                options,
                adoptedById.get( box.id ),
                childrenByParentId.has( box.id )
            )
        );
    }

    const result: ScanViewportResult =
    {
        boxes                : boxes,
        elementById          : elementById,
        rectById             : rectById,
        totalDomNodes        : totalDomNodes,
        skippedNodes         : totalDomNodes - ( boxes.length - pseudoMeta.size ),
        animatedElements     : fromIter( anim ),
        hoverTaintedElements : fromIter( hovered ),
        pseudoIds            : new Set<number>( pseudoMeta.keys()),
        ...( objKeys( rootStyle ).length > 0 ? { rootStyle : rootStyle } : {})
    };

    if( incrementalContext ){ seedIncrementalScanContextFromViewport( incrementalContext, result ) }

    return result;
}

function stepViewportElement(
    element: Element,
    retainedParent: RetainedParentTuple | null,
    options: ScanViewportOptions,
    state: ReturnType<typeof prepareFullScan>,
    onChild: ( ch: Element, rp: RetainedParentTuple | null, frameEnv?: ScanEnv, frameDepth?: number ) => void,
    onDone: ( info: { box : VisualBox, insertIdx : number, directRetain : boolean, probeWrapper : boolean, masked : boolean, domRect : DOMRect, id : number, pseudos : PseudoSpec[] } | null ) => void,
    envOverride?: ScanEnv,
    frameDepth = 0
): boolean
{
    if( isIgnoredNode( element, options.ignoreSelector )){ return false }

    const { getStyle, ctx, boxes, pseudoMeta, anim, hovered } = state;
    const env                                                  = envOverride ?? state.env;
    const { getNodeId }                                        = ctx;

    options.onElementVisited?.( element );

    const tag      = tagOf( element );
    const computed = getStyle( element );

    if( !computed || computed.display === 'none' )
    {
        options.onStickyElement?.( element, false );

        if( computed ){ ctx.hiddenSubtreeElements.add( element ) }

        return true;
    }

    options.onStickyElement?.( element, isStickyPos( computed ));

    const isMediaLeaf = MEDIA_LEAF_TAGS.has( tag );
    const isScanLeaf  = SCAN_LEAF_TAGS.has( tag );
    const pushKids    = ( rp: RetainedParentTuple | null ): void =>
    {
        if( !isScanLeaf )
        {
            for( const ch of childElementsOf( element )){ onChild( ch, rp, envOverride, frameDepth ) }
        }
    };

    if( tag === 'html' || tag === 'body' )
    {
        options.onElementHydrated?.( element );
        ctx.visitedElements.add( element );
        pushKids( retainedParent );

        return true;
    }

    const domRect                          = element.getBoundingClientRect();
    const [ untransformed, inVp, hasArea ] = measureElement( element, computed, env, domRect );
    const visible                          = isVisibleComputed( computed );

    if( !visible ){ ctx.hiddenSubtreeElements.add( element ) }
    else
    {
        trackDynamicStates( element, computed, anim, hovered, options.noAnimSelector );
        ctx.visitedElements.add( element );
        ctx.retainedParentByElement.set( element, retainedParent?.[ 1 ] ?? null );

        if( hasArea || ( inVp && !isMediaLeaf )){ options.onElementHydrated?.( element ) }
    }

    const offscreenTransformWrapper = visible
        && !hasArea
        && !isScanLeaf
        && !isZeroOpacity( computed )
        && !isNonVisibleOverflow( computed )
        && untransformed.width > 0
        && untransformed.height > 0
        && isNonNone( readCombinedTransform( computed ))
        && childElementsOf( element ).length > 0;

    if( !visible || ( !hasArea && !offscreenTransformWrapper ))
    {
        if( !hasArea && isNonVisibleOverflow( computed ))
        {
            if( childElementsOf( element ).length > 0 && !isScanLeaf )
            {
                ctx.pendingExpandElements.add( element );
                probeRootFixed(
                    element,
                    options.ignoreSelector,
                    getStyle,
                    ( fx ) => onChild( fx, retainedParent, envOverride, frameDepth ),
                    !establishesPositionedContainingBlock( computed )
                );
            }
        }
        else
        {
            pushKids( retainedParent );
        }

        return true;
    }

    const directRetain = !offscreenTransformWrapper && shouldRetainElement( element, computed, options, getStyle );

    if( !directRetain && isZeroOpacity( computed ))
    {
        ctx.hiddenSubtreeElements.add( element );

        return true;
    }

    const probeWrapper = !directRetain && childElementsOf( element ).length > 0
        && ( offscreenTransformWrapper || ( !retainedParent && ( isFixedPos( computed ) || isTopLayerElement( element ))) || isStickyPos( computed ));

    if( !directRetain && !probeWrapper )
    {
        pushKids( retainedParent );

        return true;
    }

    const id              = getNodeId( element );
    const [ box, masked ] = makePopulatedBox( id, 0, element, computed, untransformed, retainedParent, options, getNodeId, env, undefined, domRect );
    const insertIdx       = boxes.length;
    const hasSheetPseudos = env[ 9 ] || ( element.getRootNode?.() !== document && hasPseudoRules( element ));
    const pseudos         = directRetain && ( hasSheetPseudos || PSEUDO_LIST_TAGS.has( tag ) || safeMatches( element, ':modal' ))
        ? readPseudoBoxes(
            element,
            box,
            computed,
            masked,
            ( which ) => allocPseudoBoxId( ctx, id, which ),
            hasSheetPseudos,
            env[ 0 ],
            env[ 1 ]
        )
        : [];

    if( directRetain )
    {
        for( const [ which, pbox, pcomputed ] of pseudos )
        {
            if( which === 'backdrop' )
            {
                boxes.push( pbox );
                pseudoMeta.set( pbox.id, [ id, pcomputed, masked ]);
            }
        }

        boxes.push( box );

        for( const [ which, pbox, pcomputed ] of pseudos )
        {
            if( which !== 'after' && which !== 'backdrop' )
            {
                boxes.push( pbox );
                pseudoMeta.set( pbox.id, [ id, pcomputed, masked ]);
            }
        }
    }

    onDone({ box, insertIdx, directRetain, probeWrapper, masked, domRect, id, pseudos });

    if( tag === 'iframe' && !masked )
    {
        const iframeBody = tryReadIframeBody( element );

        if( iframeBody && frameDepth < 4 )
        {
            const fWin     = iframeBody.ownerDocument?.defaultView;
            const sx       = round( fWin?.scrollX || 0 );
            const sy       = round( fWin?.scrollY || 0 );
            const frameEnv : ScanEnv =
            [
                domRect.width || box.w,
                domRect.height || box.h,
                sx,
                sy,
                env[ 4 ],
                env[ 5 ],
                env[ 6 ],
                env[ 7 ],
                env[ 8 ],
                hasPseudoRules( iframeBody ),
                env[ 10 ],
                env[ 11 ]
            ];
            const frameRp: RetainedParentTuple = [ id, iframeBody, 0, 0, sx, sy, 1, 1 ];

            for( const ch of childElementsOf( iframeBody )){ onChild( ch, frameRp, frameEnv, frameDepth + 1 ) }

            return true;
        }
    }

    pushKids( buildParentContextFromMetrics( id, element, computed, domRect, untransformed, retainedParent?.[ 6 ], retainedParent?.[ 7 ]));

    return true;
}

function finishViewportElement(
    element: Element,
    info: { box : VisualBox, insertIdx : number, directRetain : boolean, probeWrapper : boolean, masked : boolean, domRect : DOMRect, id : number, pseudos : PseudoSpec[] },
    state: ReturnType<typeof prepareFullScan>
): void
{
    const { boxes, pseudoMeta, maskedIds, elementById, rectById } = state;

    for( const [ which, pbox, pcomputed ] of info.pseudos )
    {
        if( which === 'after' )
        {
            boxes.push( pbox );
            pseudoMeta.set( pbox.id, [ info.id, pcomputed, info.masked ]);
        }
    }

    if( info.probeWrapper && boxes.length > info.insertIdx ){ boxes.splice( info.insertIdx, 0, info.box ) }

    if( info.directRetain || boxes.length > info.insertIdx )
    {
        if( info.masked ){ maskedIds.add( info.id ) }

        elementById.set( info.id, element );
        rectById.set( info.id, info.domRect );
    }
}

export function scanViewport(
    root: HTMLElement | null | undefined,
    options: ScanViewportOptions,
    incrementalContext?: IncrementalScanContext
): ScanViewportResult
{
    if( !root ){ return emptyScanResult() }

    const state       = prepareFullScan( root, options, incrementalContext );
    let totalDomNodes = 0;

    const walk = ( element: Element, retainedParent: RetainedParentTuple | null, frameEnv?: ScanEnv, frameDepth = 0 ): void =>
    {
        let pendingInfo: Parameters<typeof finishViewportElement>[ 1 ] | null               = null;
        const children: Array<[ Element, RetainedParentTuple | null, ScanEnv?, number? ]> = [];

        const counted = stepViewportElement(
            element,
            retainedParent,
            options,
            state,
            ( ch, rp, fEnv, fDepth ) => children.push([ ch, rp, fEnv, fDepth ]),
            ( info ) => { pendingInfo = info },
            frameEnv,
            frameDepth
        );

        if( !counted ){ return }

        totalDomNodes++;

        for( const [ ch, rp, fEnv, fDepth ] of children ){ walk( ch, rp, fEnv, fDepth ) }

        if( pendingInfo ){ finishViewportElement( element, pendingInfo, state ) }
    };

    walk( root, null );

    return finalizeFullScan( root, options, incrementalContext, state, totalDomNodes );
}

export async function scanViewportSliced(
    root: HTMLElement | null | undefined,
    options: ScanViewportOptions,
    incrementalContext?: IncrementalScanContext,
    sliceBudgetMs = 6,
    shouldAbort?: () => boolean
): Promise<ScanViewportResult>
{
    if( !root || shouldAbort?.()){ return emptyScanResult() }

    const state       = prepareFullScan( root, options, incrementalContext );
    let totalDomNodes = 0;
    let sliceStartMs  = performance.now();

    type WorkItem
        =
        | { kind : 'enter', el : Element, rp : RetainedParentTuple | null, frameEnv? : ScanEnv, frameDepth? : number }
        | { kind : 'exit', el : Element, info : Parameters<typeof finishViewportElement>[ 1 ] };

    const stack: WorkItem[] = [ { kind : 'enter', el : root, rp : null } ];
    let ops                 = 0;

    while( stack.length > 0 )
    {
        if( shouldAbort?.()){ return emptyScanResult() }

        if( ops > 0 && ( ops & 15 ) === 0 && shouldYieldSlice( sliceStartMs, sliceBudgetMs ))
        {
            await yieldMainThread();

            if( shouldAbort?.()){ return emptyScanResult() }

            sliceStartMs = performance.now();
        }

        ops++;
        const item = stack.pop()!;

        if( item.kind === 'exit' )
        {
            if( item.el.isConnected ){ finishViewportElement( item.el, item.info, state ) }

            continue;
        }

        if( !item.el.isConnected ){ continue }

        const children: Array<[ Element, RetainedParentTuple | null, ScanEnv?, number? ]> = [];
        let pendingInfo: Parameters<typeof finishViewportElement>[ 1 ] | null            = null;

        const counted = stepViewportElement(
            item.el,
            item.rp,
            options,
            state,
            ( ch, rp, fEnv, fDepth ) => children.push([ ch, rp, fEnv, fDepth ]),
            ( info ) => { pendingInfo = info },
            item.frameEnv,
            item.frameDepth ?? 0
        );

        if( !counted ){ continue }

        totalDomNodes++;

        if( pendingInfo ){ stack.push({ kind : 'exit', el : item.el, info : pendingInfo }) }

        for( let i = children.length - 1; i >= 0; i-- )
        {
            const [ ch, rp, fEnv, fDepth ] = children[ i ]!;
            stack.push({ kind : 'enter', el : ch, rp : rp, frameEnv : fEnv, frameDepth : fDepth });
        }
    }

    return finalizeFullScan( root, options, incrementalContext, state, totalDomNodes );
}
