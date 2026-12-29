import { estimateCompactStyleBytes } from '../codec';
import
{
    DEFAULT_MAX_DORMANT_BOXES,
    escapeCssString,
    resolveEffectiveViewportMarginPx,
    resolveHorizontalViewportMarginPx
}
    from '../constants';
import
{
    StyleRegistry,
    childElementsOf,
    createIncrementalScanContext,
    createsFixedContainingBlock,
    extractRootInheritedStyle,
    frameElementOf,
    getElementRect,
    isIgnoredNode,
    isInRootOrShadow,
    isInScrollableAncestorLead,
    isNoAnimNode,
    isNonVisibleOverflow,
    isVisibleComputed,
    isZeroOpacity,
    parentElementOrHost,
    projectUntransformedBoxGeometry,
    readComputed,
    readViewportSize,
    readWindowScroll,
    resolveEffectiveStyleRecord,
    resolveLazyEventSelector,
    sampleElementHoverStyle,
    shouldMaskElement,
    tryReadIframeBody
}
    from '../scanner';
import type
{
    IncrementalScanContext,
    InheritableStyleKey,
    ScanViewportOptions
}
    from '../scanner';
import type
{
    ReplayRecorderOptions,
    VisualBox,
    VisualStyleRecord
}
    from '../types';
import
{
    LEAD_MARGIN_REFRESH_RATIO,
    PSEUDO_KINDS,
    abs,
    clearCols,
    deleteFromCols,
    fromIter,
    isPasswordInput,
    normTf,
    objAssign,
    objKeys,
    objValues,
    round,
    tagOfEl
}
    from './error-redactor';
import type { BoxRect } from './error-redactor';

export type BoxStoreHooks
=
{
    preserveStyleForBoxId       : ( boxId: number, el: Element ) => number | undefined
    onElementVisited            : ( el: Element ) => void
    onElementEvicted            : ( el: Element ) => void
    onBoxIdEvicted              : ( boxId: number ) => void
    onElementResizeObserve      : ( el: Element ) => void
    onElementResizeUnobserve    : ( el: Element ) => void
    finalizeMotionBeforeRemoval : ( targetId: number, nowTs: number, el?: Element ) => void
    isInFlightMotion            : ( boxId: number ) => boolean
    markDirtyEl                 : ( el: Element ) => void
    onViewportMarginChanged     : () => void
    noteRootStyle               : ( ts: number, rootStyle: VisualStyleRecord | undefined ) => void
    now                         : () => number
};

export class RecorderBoxStore
{
    #options                  : ReplayRecorderOptions;
    #hooks                    : BoxStoreHooks;
    #explicitViewportMarginPx : number | undefined;
    #viewportMarginPx         : number;
    #viewportMarginXPx        : number;
    #ignoreSelector           : string;
    #noAnimSelector           : string;
    #maxDormantBoxes          : number;
    #root                     : HTMLElement | null;

    #nodeToId            = new WeakMap<Node, number>();
    #nextNodeId          = 1;
    #knownBoxes          = new Map<number, VisualBox>();
    #knownElements       = new Map<number, Element>();
    #lastBoxSyncTs       = new Map<number, number>();
    #visibleIds          = new Set<number>();
    #hiddenIds           = new Set<number>();
    #ancHiddenIds        = new Set<number>();
    #dormantIds          = new Set<number>();
    #leadWakeTs          = new Map<number, number>();
    #stickyEls           = new Set<Element>();
    #canvasLastCap       = new Map<number, number>();
    #canvasDataUrl       = new Map<number, string>();
    #inheritedCache      = new Map<number, Partial<Record<InheritableStyleKey, string>>>();
    #everPasswordNodeIds = new Set<number>();
    #hydratedEls         = new WeakSet<Element>();
    #styleRegistry       = new StyleRegistry();

    #cachedStyles         : Record<number, VisualStyleRecord> | null = null;
    #cachedStylesVer      = -1;
    #cachedStylesBytes    = 0;
    #cachedStylesBytesVer = -1;
    #rootStyle            : VisualStyleRecord | undefined;
    #rootProbe            : VisualStyleRecord | undefined;
    #rootStyleDirty       = false;
    #scanOpts             : ScanViewportOptions;
    #scanCtx!             : IncrementalScanContext;

    constructor( options: ReplayRecorderOptions, hooks: BoxStoreHooks )
    {
        this.#options                  = options;
        this.#hooks                    = hooks;
        this.#explicitViewportMarginPx = options.viewportMarginPx;
        this.#viewportMarginPx         = resolveEffectiveViewportMarginPx(
            this.#explicitViewportMarginPx,
            typeof window !== 'undefined' ? window.innerHeight || 0 : 0
        );
        this.#viewportMarginXPx        = resolveHorizontalViewportMarginPx( this.#explicitViewportMarginPx );
        this.#ignoreSelector           = options.ignoreSelector ?? '';
        this.#noAnimSelector           = options.noAnimSelector ?? '';
        this.#maxDormantBoxes          = options.maxDormantBoxes ?? DEFAULT_MAX_DORMANT_BOXES;
        this.#root                     = options.root || ( typeof document !== 'undefined' ? ( document.body || document.documentElement || null ) : null );

        this.#scanOpts =
        {
            ...options,
            viewportMarginPx          : this.#viewportMarginPx,
            viewportMarginXPx         : this.#viewportMarginXPx,
            styleRegistry             : this.#styleRegistry,
            ignoreSelector            : this.#ignoreSelector,
            noAnimSelector            : this.#noAnimSelector,
            everPasswordNodeIds       : this.#everPasswordNodeIds,
            canvasLastCaptureByNodeId : this.#canvasLastCap,
            canvasDataUrlByNodeId     : this.#canvasDataUrl,
            inheritedCache            : this.#inheritedCache,
            preserveStyleForBoxId     : ( boxId, el ) => this.#hooks.preserveStyleForBoxId( boxId, el ),
            getNodeId                 : ( node ) => this.getNodeId( node ),
            allocPseudoId             : () => this.allocPseudoId(),
            onElementVisited          : ( el ) => this.#hooks.onElementVisited( el ),
            onElementHydrated         : ( el ) => { this.#hydratedEls.add( el ) },
            onStickyElement           : ( el, sticky ) =>
            {
                if( sticky ){ this.#stickyEls.add( el ) }
                else { this.#stickyEls.delete( el ) }
            }
        };

        this.reset( Date.now());
    }

    get root(): HTMLElement | null { return this.#root }

    get scanOpts(): ScanViewportOptions { return this.#scanOpts }

    get scanCtx(): IncrementalScanContext { return this.#scanCtx }

    get styleRegistry(): StyleRegistry { return this.#styleRegistry }

    get knownBoxes(): Map<number, VisualBox> { return this.#knownBoxes }

    get knownElements(): Map<number, Element> { return this.#knownElements }

    get lastBoxSyncTs(): Map<number, number> { return this.#lastBoxSyncTs }

    get visibleIds(): Set<number> { return this.#visibleIds }

    get hiddenIds(): Set<number> { return this.#hiddenIds }

    get ancHiddenIds(): Set<number> { return this.#ancHiddenIds }

    get dormantIds(): Set<number> { return this.#dormantIds }

    get leadWakeTs(): Map<number, number> { return this.#leadWakeTs }

    get stickyEls(): Set<Element> { return this.#stickyEls }

    get inheritedCache(): Map<number, Partial<Record<InheritableStyleKey, string>>> { return this.#inheritedCache }

    get rootStyle(): VisualStyleRecord | undefined { return this.#rootStyle }

    get rootStyleDirty(): boolean { return this.#rootStyleDirty }

    set rootStyleDirty( v: boolean ) { this.#rootStyleDirty = v }

    get viewportMarginPx(): number { return this.#viewportMarginPx }

    get viewportMarginXPx(): number { return this.#viewportMarginXPx }

    get noAnimSelector(): string { return this.#noAnimSelector }

    reset( startedAt: number ): void
    {
        this.#cachedStyles         = null;
        this.#rootStyle            = undefined;
        this.#rootProbe            = undefined;
        this.#cachedStylesBytes    = 0;
        this.#cachedStylesVer      = -1;
        this.#cachedStylesBytesVer = -1;
        this.#rootStyleDirty       = false;
        this.#hydratedEls          = new WeakSet();

        clearCols([
            this.#knownBoxes,
            this.#knownElements,
            this.#lastBoxSyncTs,
            this.#hiddenIds,
            this.#ancHiddenIds,
            this.#dormantIds,
            this.#inheritedCache,
            this.#leadWakeTs,
            this.#stickyEls,
            this.#visibleIds,
            this.#canvasLastCap,
            this.#canvasDataUrl,
            this.#styleRegistry
        ]);
        this.#everPasswordNodeIds.clear();

        this.#scanOpts.nowMs             = startedAt;
        this.#scanOpts.baselineRootStyle = undefined;
        this.#scanCtx                    = createIncrementalScanContext( this.#root as HTMLElement, this.#scanOpts );
    }

    clearOnStop(): void
    {
        this.#hydratedEls = new WeakSet();
        this.#everPasswordNodeIds.clear();
        clearCols([
            this.#knownElements,
            this.#stickyEls,
            this.#scanCtx.elementById,
            this.#scanCtx.hiddenSubtreeElements,
            this.#scanCtx.pendingExpandElements
        ]);
    }

    clearSnapshotState(): void
    {
        clearCols([
            this.#knownBoxes,
            this.#knownElements,
            this.#lastBoxSyncTs,
            this.#hiddenIds,
            this.#ancHiddenIds,
            this.#dormantIds
        ]);
    }

    clearForPostTruncation(): void
    {
        clearCols([ this.#knownBoxes, this.#dormantIds, this.#hiddenIds, this.#ancHiddenIds ]);
        this.#hydratedEls = new WeakSet();
    }

    clearHydrated(): void
    {
        this.#hydratedEls = new WeakSet();
    }

    clearInheritedCache(): void
    {
        this.#inheritedCache.clear();
    }

    isHydrated( el: Element ): boolean { return this.#hydratedEls.has( el ) }

    markElementHydrated( el: Element ): void { this.#hydratedEls.add( el ) }

    unhydrateElement( el: Element ): void { this.#hydratedEls.delete( el ) }

    refreshRoot(): void
    {
        if( !this.#options.root && typeof document !== 'undefined' && document.body && this.#root !== document.body )
        {
            this.#root = document.body;
        }
        else if( !this.#root )
        {
            this.#root = this.#options.root || ( typeof document !== 'undefined' ? ( document.body || document.documentElement || null ) : null );
        }
    }

    syncScanRoot(): void
    {
        if( this.#root && this.#scanCtx.root !== this.#root ){ this.#scanCtx.root = this.#root }
    }

    isIgnored = ( el: Element | null | undefined ): boolean =>
        isIgnoredNode( el, this.#ignoreSelector );

    isNoAnim = ( el: Element | null | undefined ): boolean =>
        isNoAnimNode( el, this.#noAnimSelector );

    inRoot = ( el: Element | null | undefined ): el is Element =>
        Boolean( el && this.#root && isInRootOrShadow( this.#root, el ) && !this.isIgnored( el ));

    isConnectedInRoot = ( el: Element | null | undefined ): el is Element =>
        Boolean( el && el.isConnected && this.#root && isInRootOrShadow( this.#root, el ));

    shouldMask = ( el: Element, nodeId = this.#nodeToId.get( el )): boolean =>
        shouldMaskElement( el, { ...this.#scanOpts, nodeId : nodeId });

    walkToRoot( start: Element | null, visit: ( el: Element, id: number | undefined ) => boolean | void ): void
    {
        for( let cur = start; cur; cur = cur === this.#root ? null : ( parentElementOrHost( cur ) ?? frameElementOf( cur )))
        {
            if( visit( cur, this.#nodeToId.get( cur ))){ return }
        }
    }

    peekNodeId( node: Node ): number | undefined
    {
        return this.#nodeToId.get( node );
    }

    hasNodeId( node: Node ): boolean
    {
        return this.#nodeToId.has( node );
    }

    getNodeId( node: Node ): number
    {
        let id = this.#nodeToId.get( node );

        if( id === undefined )
        {
            id = this.#nextNodeId++;
            this.#nodeToId.set( node, id );
        }

        if( node.nodeType === 1 && this.#scanCtx )
        {
            this.#scanCtx.idByElement.set( node as Element, id );

            if( id >= this.#scanCtx.nextLocalId ){ this.#scanCtx.nextLocalId = id + 1 }
        }

        return id;
    }

    allocPseudoId(): number
    {
        const id = this.#nextNodeId++;

        if( this.#scanCtx && id >= this.#scanCtx.nextLocalId ){ this.#scanCtx.nextLocalId = id + 1 }

        return id;
    }

    addEverPasswordNodeId( id: number ): void
    {
        this.#everPasswordNodeIds.add( id );
    }

    markPasswordInputsInSubtree( el: Element | null ): void
    {
        if( !el ){ return }

        const stack: Element[] = [ el ];
        const visited          = new Set<Element>();

        while( stack.length > 0 && visited.size < 2048 )
        {
            const cur = stack.pop()!;

            if( visited.has( cur )){ continue }

            visited.add( cur );

            if( isPasswordInput( cur )){ this.#everPasswordNodeIds.add( this.getNodeId( cur )) }

            if( cur.shadowRoot && cur.shadowRoot.mode === 'open' )
            {
                for( const c of childElementsOf( cur )){ stack.push( c ) }
            }
            else if( tagOfEl( cur ) === 'iframe' )
            {
                const iframeBody = tryReadIframeBody( cur );

                if( iframeBody ){ stack.push( iframeBody ) }
            }
            else if( cur.firstElementChild || tagOfEl( cur ) === 'slot' )
            {
                for( const c of childElementsOf( cur ))
                {
                    if( c.shadowRoot || tagOfEl( c ) === 'iframe' || tagOfEl( c ) === 'slot' || c.firstElementChild ){ stack.push( c ) }
                    else if( isPasswordInput( c )){ this.#everPasswordNodeIds.add( this.getNodeId( c )) }
                }
            }
        }
    }

    getCachedStyles(): Record<number, VisualStyleRecord>
    {
        const ver = this.#styleRegistry.cacheVersion;

        if( !this.#cachedStyles || this.#cachedStylesVer !== ver )
        {
            this.#cachedStyles    = this.#styleRegistry.exportStyles();
            this.#cachedStylesVer = ver;
        }

        return this.#cachedStyles;
    }

    getCachedStylesBytes(): number
    {
        const ver = this.#styleRegistry.cacheVersion;

        if( this.#cachedStylesBytesVer !== ver )
        {
            let sum = 0;

            for( const rec of objValues( this.getCachedStyles())){ sum += estimateCompactStyleBytes( rec ) }

            this.#cachedStylesBytesVer = ver;
            this.#cachedStylesBytes    = sum;
        }

        return this.#cachedStylesBytes;
    }

    resolveStyle = ( styleId: number ): VisualStyleRecord | undefined =>
        styleId === 0 ? {} : ( this.#styleRegistry.getStyle( styleId ) ?? resolveEffectiveStyleRecord( styleId, this.getCachedStyles()));

    sampleHoverStyle( el: Element, syncOpts = false ): number
    {
        if( syncOpts ){ this.#scanCtx.options = this.#scanOpts }

        return sampleElementHoverStyle( el, this.#scanCtx );
    }

    adoptRootStyle( style: VisualStyleRecord ): void
    {
        this.#rootStyle = { ...style };
        this.#rootProbe = extractRootInheritedStyle( this.#root );
        this.#hooks.noteRootStyle( this.#hooks.now(), this.#rootStyle );
    }

    refreshRootStyle( ts = this.#hooks.now()): boolean
    {
        if( !this.#rootStyle || !this.#rootProbe ){ return false }

        const next   = extractRootInheritedStyle( this.#root ) as Record<string, string | undefined>;
        const prev   = this.#rootProbe as Record<string, string | undefined>;
        const merged = { ...this.#rootStyle } as Record<string, string | undefined>;
        let changed  = false;

        for( const key of new Set([ ...objKeys( prev ), ...objKeys( next ) ]))
        {
            if( prev[ key ] === next[ key ]){ continue }

            changed = true;

            if( next[ key ] === undefined ){ delete merged[ key ] }
            else { merged[ key ] = next[ key ] }
        }

        this.#rootProbe = next as VisualStyleRecord;

        if( !changed ){ return false }

        this.#rootStyle         = merged as VisualStyleRecord;
        this.#scanCtx.rootStyle = { ...this.#rootStyle };
        this.#hooks.noteRootStyle( ts, this.#rootStyle );

        return true;
    }

    refreshViewportLeadMargin(): void
    {
        if( this.#explicitViewportMarginPx !== undefined ){ return }

        const next = resolveEffectiveViewportMarginPx( undefined, window.innerHeight || 0 );

        // Mobile URL-bar show/hide nudges innerHeight on scroll; only a real viewport change is worth re-creating the IO
        if( abs( next - this.#viewportMarginPx ) <= this.#viewportMarginPx * LEAD_MARGIN_REFRESH_RATIO ){ return }

        this.#viewportMarginPx          = next;
        this.#scanOpts.viewportMarginPx = next;
        this.#hooks.onViewportMarginChanged();
    }

    refreshScanOptions(): { viewportW : number, viewportH : number, scrollX : number, scrollY : number }
    {
        const geom = { ...readViewportSize(), ...readWindowScroll() };
        objAssign( this.#scanOpts, { baselineRootStyle : this.#rootStyle, nowMs : Date.now() }, geom );
        this.#scanCtx.options = this.#scanOpts;

        return geom;
    }

    updateViewportSize( viewportW: number, viewportH: number ): void
    {
        this.#scanOpts.viewportW = viewportW;
        this.#scanOpts.viewportH = viewportH;
    }

    syncScanBox( box: VisualBox ): void
    {
        this.#scanCtx.boxById.set( box.id, { ...box });
    }

    setKnownElement( id: number, el: Element ): void
    {
        this.#knownElements.set( id, el );
        this.#hooks.onElementResizeObserve( el );
    }

    saveKnownBox( box: VisualBox, syncTs?: number, syncScan = true ): void
    {
        this.#knownBoxes.set( box.id, { ...box });

        if( syncScan ){ this.syncScanBox( box ) }

        if( syncTs !== undefined ){ this.#lastBoxSyncTs.set( box.id, syncTs ) }
    }

    markBoxVisible( boxId: number ): void
    {
        this.#visibleIds.add( boxId );
        deleteFromCols([ this.#hiddenIds, this.#ancHiddenIds, this.#dormantIds ], boxId );
    }

    markBoxHiddenFromMotion( boxId: number ): boolean
    {
        if( this.#hiddenIds.has( boxId )){ return false }

        deleteFromCols([ this.#visibleIds, this.#dormantIds ], boxId );
        this.#hiddenIds.add( boxId );

        return true;
    }

    measureUntransformedBoxGeometry(
        el: Element,
        comp: CSSStyleDeclaration,
        refBox: VisualBox,
        fallback: BoxRect
    ): BoxRect
    {
        return projectUntransformedBoxGeometry(
            el,
            comp,
            refBox,
            fallback,
            refBox.parentId !== undefined ? this.#knownElements.get( refBox.parentId ) : null
        );
    }

    normalizeBoxGeometry(
        box: VisualBox,
        el: Element,
        scrollX: number,
        scrollY: number,
        preRect?: DOMRect,
        parentPreRect?: DOMRect
    ): void
    {
        const bcr = preRect ?? el.getBoundingClientRect();

        if( bcr.width > 0 || bcr.height > 0 ){ return }

        if( normTf( this.resolveStyle( box.styleId )?.transform ) !== 'none' )
        {
            const rect = getElementRect( el, bcr );
            const pEl  = box.parentId !== undefined ? ( this.#scanCtx.elementById.get( box.parentId ) ?? this.#knownElements.get( box.parentId )) : undefined;
            const pRec = pEl ? getElementRect( pEl, parentPreRect ) : null;
            box.x      = pRec ? round( rect.left - pRec.left ) : rect.left;
            box.y      = pRec ? round( rect.top - pRec.top ) : rect.top;
            box.w      = rect.width || box.w;
            box.h      = rect.height || box.h;
        }
        else if( box.parentId === undefined && !box.fixed && ( scrollX || scrollY ))
        {
            box.x -= scrollX;
            box.y -= scrollY;
        }
    }

    evictKnownBox( boxId: number, removedOut?: number[]): void
    {
        const pseudoHost = this.#scanCtx.pseudoHostById.get( boxId );

        if( pseudoHost !== undefined )
        {
            this.#scanCtx.pseudoHostById.delete( boxId );

            for( const which of PSEUDO_KINDS )
            {
                const key = `${pseudoHost}:${which}`;

                if( this.#scanCtx.pseudoIdByKey.get( key ) === boxId ){ this.#scanCtx.pseudoIdByKey.delete( key ) }
            }
        }
        else
        {
            for( const which of PSEUDO_KINDS )
            {
                const key = `${boxId}:${which}`;
                const pid = this.#scanCtx.pseudoIdByKey.get( key );

                if( pid !== undefined )
                {
                    this.#scanCtx.pseudoIdByKey.delete( key );
                    this.#scanCtx.pseudoHostById.delete( pid );

                    if( removedOut && this.#knownBoxes.has( pid )){ removedOut.push( pid ) }

                    this.evictKnownBox( pid );
                }
            }
        }

        const el = this.#knownElements.get( boxId );

        if( el )
        {
            this.#hooks.onElementResizeUnobserve( el );
            this.#hooks.onElementEvicted( el );
            deleteFromCols([
                this.#stickyEls,
                this.#scanCtx.hiddenSubtreeElements,
                this.#scanCtx.pendingExpandElements
            ], el );
        }

        this.#hooks.onBoxIdEvicted( boxId );

        if( !this.isConnectedInRoot( el )){ this.#everPasswordNodeIds.delete( boxId ) }

        deleteFromCols([
            this.#knownBoxes,
            this.#knownElements,
            this.#lastBoxSyncTs,
            this.#hiddenIds,
            this.#ancHiddenIds,
            this.#dormantIds,
            this.#visibleIds,
            this.#inheritedCache,
            this.#canvasLastCap,
            this.#canvasDataUrl,
            this.#leadWakeTs,
            this.#scanCtx.boxById,
            this.#scanCtx.elementById,
            this.#scanCtx.inheritedByBoxId
        ], boxId );
    }

    transitionBoxToDormant( boxId: number, removals: number[]): boolean
    {
        let needsReparent = false;
        deleteFromCols([ this.#visibleIds, this.#hiddenIds, this.#ancHiddenIds ], boxId );

        if( !this.#dormantIds.has( boxId ))
        {
            this.#dormantIds.add( boxId );

            while( this.#dormantIds.size > this.#maxDormantBoxes )
            {
                const oldest = this.#dormantIds.values().next();

                if( oldest.done ){ break }

                const id = oldest.value;
                const el = this.#knownElements.get( id );

                if( el ){ deleteFromCols([ this.#hydratedEls, this.#scanCtx.visitedElements ], el ) }

                this.evictKnownBox( id, removals );
                removals.push( id );

                const evictQueue = [ id ];

                for( let qi = 0; qi < evictQueue.length; qi++ )
                {
                    const parentId = evictQueue[ qi ]!;

                    for( const [ cid, cbox ] of fromIter( this.#knownBoxes ))
                    {
                        if( cbox.parentId !== parentId ){ continue }

                        if( this.#scanCtx.pseudoHostById.has( cid ))
                        {
                            this.evictKnownBox( cid );
                            removals.push( cid );

                            continue;
                        }

                        const cel = this.#knownElements.get( cid );

                        if( cel ){ deleteFromCols([ this.#hydratedEls, this.#scanCtx.visitedElements ], cel ) }

                        if( this.#dormantIds.has( cid ))
                        {
                            this.evictKnownBox( cid, removals );
                            removals.push( cid );
                            evictQueue.push( cid );
                        }
                        else if( cel && this.isConnectedInRoot( cel ))
                        {
                            this.#hooks.markDirtyEl( cel );
                            needsReparent = true;
                        }
                    }
                }
            }
        }

        return needsReparent;
    }

    // Map-only lookup (no layout): IO callbacks must stay read-free
    hasScrollableKnownAncestor( el: Element ): boolean
    {
        for( let anc = parentElementOrHost( el ) ?? frameElementOf( el ); anc && anc !== this.#root; anc = parentElementOrHost( anc ) ?? frameElementOf( anc ))
        {
            const aid = this.#nodeToId.get( anc );

            if( aid !== undefined && this.#knownBoxes.get( aid )?.scrollable ){ return true }
        }

        return false;
    }

    reconcileUnscannedBox(
        prevId: number,
        nowTs: number,
        hidCache: Map<Element, number>,
        removals: number[],
        hidOut?: number[],
        preRect?: DOMRect
    ): boolean
    {
        const isInc = hidOut !== undefined;
        const el    = this.#knownElements.get( prevId );

        // Synthetic pseudo-element boxes have no DOM node of their own, once the scanner drops them they are gone
        if( this.#scanCtx.pseudoHostById.has( prevId ))
        {
            this.evictKnownBox( prevId );
            removals.push( prevId );

            return false;
        }

        if( !this.isConnectedInRoot( el ) || ( isInc && this.isIgnored( el )))
        {
            this.#hooks.finalizeMotionBeforeRemoval( prevId, nowTs, el );
            this.evictKnownBox( prevId, removals );
            removals.push( prevId );

            return false;
        }

        if( !isInc ){ this.#visibleIds.delete( prevId ) }

        const prevBox        = this.#knownBoxes.get( prevId );
        let state: 0 | 1 | 2 = 0;

        try
        {
            let isFixedEscaped = Boolean( prevBox?.fixed );

            for( let cur: Element | null = el; cur && cur !== this.#root && cur !== document.documentElement; cur = parentElementOrHost( cur ) ?? frameElementOf( cur ))
            {
                let flags = hidCache.get( cur );

                if( flags === undefined )
                {
                    const c = readComputed( cur );
                    flags   = 0;

                    if( c )
                    {
                        if( c.display === 'none' || isZeroOpacity( c )){ flags |= 1 }

                        if( c.visibility === 'hidden' || c.visibility === 'collapse' ){ flags |= 2 }

                        if( isNonVisibleOverflow( c ) && (( r ) => r.width <= 0 || r.height <= 0 )( getElementRect( cur ))){ flags |= 4 }

                        if( createsFixedContainingBlock( c )){ flags |= 8 }
                    }

                    hidCache.set( cur, flags );
                }

                if( isFixedEscaped && cur !== el && ( flags & 8 ) !== 0 )
                {
                    isFixedEscaped = false;
                }

                const hid = ( flags & 1 ) !== 0
                    || ( cur === el && ( flags & 2 ) !== 0 )
                    || (( flags & 4 ) !== 0 && !isFixedEscaped );

                if( hid )
                {
                    const curId = cur !== el ? this.#nodeToId.get( cur ) : undefined;

                    for( let pid = curId !== undefined && this.#knownBoxes.has( curId ) ? prevBox?.parentId : undefined; pid !== undefined; pid = this.#knownBoxes.get( pid )?.parentId )
                    {
                        if( pid === curId )
                        {
                            state = 2;

                            break;
                        }
                    }

                    if( state === 2 ){ break }

                    state = 1;
                }
            }
        }
        catch
        {
            if( isInc ){ return false }

            state = 0;
        }

        if( state !== 0 )
        {
            if( this.#hooks.isInFlightMotion( prevId )){ this.#hooks.finalizeMotionBeforeRemoval( prevId, nowTs, el ) }

            if( isInc && ( this.#hiddenIds.has( prevId ) || this.#ancHiddenIds.has( prevId ))){ return false }

            this.#visibleIds.delete( prevId );
            this.#dormantIds.delete( prevId );

            if( state === 2 ){ this.#ancHiddenIds.add( prevId ) }
            else
            {
                this.#hiddenIds.add( prevId );

                if( isInc ){ hidOut.push( prevId ) }
                else
                {
                    const known = this.#knownBoxes.get( prevId );

                    if( known ){ known.hidden = true }
                }
            }

            return false;
        }

        if( this.#hooks.isInFlightMotion( prevId )){ return false }

        if( isInc && preRect )
        {
            const vw     = typeof window !== 'undefined' ? window.innerWidth || 0 : 0;
            const vh     = typeof window !== 'undefined' ? window.innerHeight || 0 : 0;
            const zeroSz = preRect.width <= 0 || preRect.height <= 0;
            const inLead = !zeroSz && vw > 0 && vh > 0
                && preRect.bottom >= -this.#viewportMarginPx && preRect.top <= vh + this.#viewportMarginPx
                && preRect.right >= -this.#viewportMarginXPx && preRect.left <= vw + this.#viewportMarginXPx
                && ( !this.hasScrollableKnownAncestor( el ) || isInScrollableAncestorLead( el, preRect, vw, vh, this.#viewportMarginXPx, this.#viewportMarginPx ));

            if( zeroSz || inLead )
            {
                deleteFromCols([ this.#hydratedEls, this.#scanCtx.visitedElements ], el );
                this.evictKnownBox( prevId, removals );
                removals.push( prevId );

                return false;
            }
        }

        return this.transitionBoxToDormant( prevId, removals );
    }

    // Moves cannot encode "parent removed" (absent fields are skipped on fold), so a real DOM re-root, an evicted/unretained
    // parent, or a visibility:hidden parent (display !== 'none') needs a full upsert; display:none parents hide their subtree via hiddenIds.
    leftOldParent( prev: VisualBox, next: VisualBox, el: Element | null | undefined ): boolean
    {
        if( prev.parentId === undefined || next.parentId !== undefined ){ return false }

        const oldParentEl = this.#knownElements.get( prev.parentId );

        return (
            !oldParentEl
            || !el
            || !isInRootOrShadow( oldParentEl, el )
            || this.#ancHiddenIds.has( prev.parentId )
            || ( this.#hiddenIds.has( prev.parentId ) && readComputed( oldParentEl )?.display !== 'none' )
        );
    }

    isElOrAncHidden( el: Element, comp: CSSStyleDeclaration ): boolean
    {
        if( !isVisibleComputed( comp )){ return true }

        for( let cur = parentElementOrHost( el ) ?? frameElementOf( el ); cur && cur !== this.#root && cur !== document.documentElement; cur = parentElementOrHost( cur ) ?? frameElementOf( cur ))
        {
            const c = readComputed( cur );

            if( c && ( c.display === 'none' || ( isZeroOpacity( c ) && !this.#knownBoxes.has( this.#nodeToId.get( cur ) ?? -1 )))){ return true }
        }

        return false;
    }

    findNearestRetained( startEl: Element | null ): [ id: number, el: Element ] | null
    {
        let hit: [ number, Element ] | null = null;
        this.walkToRoot( startEl, ( el, id ) => Boolean( id !== undefined && this.#knownBoxes.has( id ) && ( hit = [ id, el ])));

        return hit;
    }

    resolveEventSelector( el: Element, nodeId: number, rawTarget?: Element ): string | undefined
    {
        const base = resolveLazyEventSelector( el, { ...this.#scanOpts, root : this.#root, nodeId : nodeId });

        if( !base ){ return undefined }

        // A masked descendant that resolved to an unmasked interactive/retained ancestor must not leak the ancestor's id or classes either
        if( rawTarget && rawTarget !== el && this.shouldMask( rawTarget )){ return tagOfEl( el ) }

        if( !this.shouldMask( el, nodeId ))
        {
            const testId = el.getAttribute( 'data-testid' )?.trim();

            if( testId && !base.includes( testId )){ return `${base}[data-testid="${escapeCssString( testId )}"]` }
        }

        return base;
    }
}
