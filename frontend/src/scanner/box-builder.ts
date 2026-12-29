import { measureUtf8Bytes, resolveAssetUrl } from '../styles';
import type { VisualBox, VisualStyleRecord } from '../types';
import
{
    BORDER_SIDE_NAMES,
    FORM_VALUE_TAGS,
    MEDIA_LEAF_TAGS,
    NON_VISIBLE_OVERFLOW,
    SCROLLABLE_OVERFLOW,
    applyProjectedBoxCoords,
    frameElementOf,
    fromIter,
    getElementRect,
    hasOverflowInSet,
    isFixedPos,
    isInRootOrShadow,
    isInteractiveElement,
    isNonNone,
    isTopLayerElement,
    parentElementOrHost,
    readCombinedTransform,
    readComputed,
    resolveBaseHref,
    tagOf,
    tryReadIframeBody
}
    from './geometry';
import type { RawRect, RetainedParentTuple, ScanEnv } from './geometry';
import
{
    isInlineFlowChild,
    isVisuallyActive,
    readBoxText,
    resolveScanEnv,
    shouldRetainElement
}
    from './inline-and-pseudo';
import
{
    isNoAnimNode,
    maskText,
    maskValue,
    readInputType,
    serializeSanitizedSvg,
    shouldMaskElement
}
    from './privacy-mask';
import
{
    countTopLayerAncestors,
    extractRootInheritedStyle,
    isSingleLineLeafText,
    mergeInheritedKeys,
    registerStyledElement
}
    from './style-registry';
import type { ScanViewportOptions } from './style-registry';
import type { IncrementalScanContext } from './incremental-scan';

const { round, max, floor } = Math;
const { assign : objAssign } = Object;

const DEFAULT_CANVAS_DATA_CACHE = /* @__PURE__ */ new WeakMap<HTMLCanvasElement, string>();

const HOVER_SHORTHANDS: ReadonlyArray<readonly [ string, readonly string[], string ]> =
[
    [ 'borderRadius', [ 'TopLeft', 'TopRight', 'BottomRight', 'BottomLeft' ].map(( s ) => `border${s}Radius` ), '0px' ],
    [ 'padding', BORDER_SIDE_NAMES.map(( s ) => `padding${s}` ), '0px' ],
    [ 'backgroundPosition', [ 'backgroundPositionX', 'backgroundPositionY' ], '0%' ]
];

export { isVisuallyActive, shouldRetainElement };

function tryCanvasEncode( canvas: HTMLCanvasElement, maxInlineAssetBytes: number, mime: string, quality?: number ): string | undefined
{
    try
    {
        const url = quality === undefined ? canvas.toDataURL( mime ) : canvas.toDataURL( mime, quality );

        return url.startsWith( 'data:image/' ) && measureUtf8Bytes( url ) <= maxInlineAssetBytes ? url : undefined;
    }
    catch
    {
        return undefined;
    }
}

const INLINE_IMG_CACHE = /* @__PURE__ */ new WeakMap<HTMLImageElement, [ string, number, number, number, string | undefined ]>();

function captureCanvasPngDataUrl(
    canvas: HTMLCanvasElement,
    maxInlineAssetBytes: number,
    drawImg?: HTMLImageElement
): string | undefined
{
    try
    {
        if( drawImg )
        {
            const ctx = canvas.getContext( '2d' );

            if( !ctx ){ return undefined }

            ctx.drawImage( drawImg, 0, 0 );
        }

        const directPng = tryCanvasEncode( canvas, maxInlineAssetBytes, 'image/png' );

        if( directPng ){ return directPng }

        for( const mime of [ 'image/webp', 'image/jpeg' ])
        {
            const hit = tryCanvasEncode( canvas, maxInlineAssetBytes, mime, 0.72 );

            if( hit ){ return hit }
        }

        const srcW = drawImg ? drawImg.naturalWidth : canvas.width;
        const srcH = drawImg ? drawImg.naturalHeight : canvas.height;

        if( srcW > 0 && srcH > 0 && typeof document !== 'undefined' )
        {
            const off = document.createElement( 'canvas' );
            const ctx = off.getContext( '2d' );

            if( ctx )
            {
                for( const scale of [ 0.5, 0.25, 0.125 ])
                {
                    const w = max( 1, floor( srcW * scale ));
                    const h = max( 1, floor( srcH * scale ));

                    if( w < 16 && h < 16 ){ break }

                    off.width  = w;
                    off.height = h;
                    ctx.drawImage( drawImg ?? canvas, 0, 0, w, h );

                    for( const mime of [ 'image/webp', 'image/jpeg' ])
                    {
                        const hit = tryCanvasEncode( off, maxInlineAssetBytes, mime, 0.72 );

                        if( hit ){ return hit }
                    }
                }
            }
        }
    }
    catch
    {
        return undefined;
    }

    return undefined;
}

function parseSrcsetFirstUrl( srcset: string ): string
{
    const s = srcset.trim();

    if( !s ){ return '' }

    let i = 0;

    while( i < s.length && ( s[ i ] === ',' || /\s/.test( s[ i ]! ))){ i++ }

    if( i >= s.length ){ return '' }

    let end = i;

    while( end < s.length && !/\s/.test( s[ end ]! )){ end++ }

    return s.slice( i, end ).replace( /,+$/, '' );
}

export function makePopulatedBox(
    id: number,
    order: number,
    element: Element,
    computed: CSSStyleDeclaration,
    rect: RawRect,
    parentCtx: RetainedParentTuple | null,
    options: ScanViewportOptions,
    getNodeId: (( node: Node ) => number ) | undefined,
    env: ScanEnv,
    fixedOverride?: boolean,
    domRect?: DOMRect
): [ VisualBox, boolean ]
{
    const tag            = tagOf( element );
    const masked         = shouldMaskElement( element, { ...options, nodeId : id });
    const box: VisualBox =
    {
        id      : id,
        tag     : tag,
        x       : 0,
        y       : 0,
        w       : rect.width,
        h       : rect.height,
        styleId : 0,
        order   : order
    };

    applyProjectedBoxCoords( box, element, computed, rect, parentCtx, env, fixedOverride );

    const parentEl    = parentElementOrHost( element );
    const parentStyle = domRect && !isNonNone( readCombinedTransform( computed )) && parentEl ? env[ 8 ]( parentEl ) : null;

    if( parentStyle && /(?:flex|grid)$/.test( parentStyle.display ))
    {
        const snap = ( origin: number, size: number, scale: number ): number => max( 1, round( origin + size ) - round( origin )) / ( scale || 1 );

        if( parseFloat( parentStyle.columnGap || parentStyle.gap ) > 0 ){ box.w = snap( domRect!.left, domRect!.width, parentCtx?.[ 6 ] ?? 1 ) }

        if( parseFloat( parentStyle.rowGap || parentStyle.gap ) > 0 ){ box.h = snap( domRect!.top, domRect!.height, parentCtx?.[ 7 ] ?? 1 ) }
    }

    if( box.parentId !== undefined && parentCtx !== null && parentCtx[ 1 ] === parentEl && isInlineFlowChild( element, options, env[ 8 ]))
    {
        box.inline = true;
    }

    const htmlEl     = element as HTMLElement;
    const maybeMask  = ( text: string ): string => ( masked ? maskText( text ) : text );
    const elScrollL  = round( htmlEl.scrollLeft || 0 );
    const elScrollT  = round( htmlEl.scrollTop || 0 );
    const ovX        = ( computed.overflowX || computed.overflow || 'visible' ).trim();
    const ovY        = ( computed.overflowY || computed.overflow || 'visible' ).trim();
    const clipX      = NON_VISIBLE_OVERFLOW.has( ovX );
    const clipY      = NON_VISIBLE_OVERFLOW.has( ovY );
    const clip       = clipX || clipY;
    const directText = readBoxText( element, tag, options, env[ 8 ]);

    if( isInteractiveElement( element, computed )){ box.interactive = true }

    if( clipX && clipY ){ box.clip = true }
    else if( clipX !== clipY )
    {
        if( clipX ){ box.clipX = true }

        if( clipY ){ box.clipY = true }
    }

    if( hasOverflowInSet( computed, SCROLLABLE_OVERFLOW ) || ( clip && Boolean( elScrollL || elScrollT )))
    {
        box.scrollable = true;
    }

    if( elScrollL ){ box.scrollLeft = elScrollL }

    if( elScrollT ){ box.scrollTop = elScrollT }

    if( directText ){ box.text = maybeMask( directText ) }

    if( FORM_VALUE_TAGS.has( tag ))
    {
        const ctrl    = element as HTMLInputElement & HTMLSelectElement;
        const type    = tag === 'input' ? readInputType( element, 'text' ) : tag;
        box.inputType = type;

        if( ctrl.disabled ){ box.disabled = true }

        if( tag !== 'select' && ctrl.placeholder ){ box.placeholder = maybeMask( ctrl.placeholder ) }

        const rawVal = tag === 'select'
            ? (
                ctrl.multiple
                    ? fromIter( ctrl.selectedOptions ?? [] ).map(( o ) => o.text ).filter( Boolean ).join( ', ' )
                    : ( ctrl.selectedOptions?.[ 0 ]?.text ?? ctrl.options?.[ ctrl.selectedIndex ]?.text ?? ctrl.value ?? '' )
            )
            : ( ctrl.value ?? ( tag === 'textarea' ? ( element.textContent ?? '' ) : '' ));

        if( rawVal ){ box.value = masked ? maskValue( rawVal ) : rawVal }

        if( tag === 'select' )
        {
            const rawSize = parseInt( ctrl.getAttribute( 'size' ) ?? '', 10 );
            const sizeVal = !Number.isNaN( rawSize ) ? rawSize : ( ctrl.size || 0 );

            if( ctrl.multiple ){ box.multiple = true }

            if( !masked && ( ctrl.multiple || sizeVal > 1 ))
            {
                if( sizeVal > 1 ){ box.rangeBounds = String( sizeVal ) }

                const optLines = fromIter( ctrl.options ?? [] ).map(( opt ) =>
                {
                    const txt = ( opt.text ?? opt.label ?? '' ).replace( /[\r\n]+/g, ' ' );

                    return `${opt.selected ? '\u0001' : ''}${txt}`;
                });

                if( optLines.length > 0 ){ box.text = optLines.join( '\n' ) }
            }
        }

        if(( type === 'checkbox' || type === 'radio' ) && !masked ){ box.checked = Boolean( ctrl.checked ) }

        if( type === 'range' )
        {
            const rMin  = ctrl.getAttribute( 'min' ) ?? ctrl.min ?? '';
            const rMax  = ctrl.getAttribute( 'max' ) ?? ctrl.max ?? '';
            const rStep = ctrl.getAttribute( 'step' ) ?? ctrl.step ?? '';

            if( rMin !== '' || rMax !== '' || rStep !== '' ){ box.rangeBounds = `${rMin}|${rMax}|${rStep}` }
        }
    }
    else if( tag === 'progress' || tag === 'meter' )
    {
        if( tag === 'progress' )
        {
            const pMax = element.getAttribute( 'max' ) ?? '';

            if( pMax !== '' ){ box.rangeBounds = pMax }

            if( element.hasAttribute( 'value' ))
            {
                const pVal = element.getAttribute( 'value' ) ?? String(( element as HTMLProgressElement ).value ?? 0 );
                box.value  = masked ? maskValue( pVal ) : pVal;
            }
        }
        else
        {
            const mEl  = element as HTMLMeterElement;
            const mVal = element.getAttribute( 'value' ) ?? String( mEl.value ?? 0 );
            box.value  = masked ? maskValue( mVal ) : mVal;
            const bds  = [ 'min', 'max', 'low', 'high', 'optimum' ].map(( k ) => element.getAttribute( k ) ?? '' );

            if( bds.some( Boolean )){ box.rangeBounds = bds.join( '|' ) }
        }
    }
    else if( MEDIA_LEAF_TAGS.has( tag ))
    {
        if( masked )
        {
            box.placeholderLabel = 'Masked media';
        }
        else if( tag === 'svg' )
        {
            box.svg = serializeSanitizedSvg( element, { ...options, nodeId : id }, options.ignoreSelector, getNodeId );
        }
        else
        {
            const iframeBody = tag === 'iframe' ? tryReadIframeBody( element ) : null;

            if( iframeBody )
            {
                box.clip = true;
                delete box.clipX;
                delete box.clipY;
                const fWin = iframeBody.ownerDocument?.defaultView;
                const fx   = round( fWin?.scrollX || 0 );
                const fy   = round( fWin?.scrollY || 0 );

                if( fx || fy )
                {
                    box.scrollable = true;

                    if( fx ){ box.scrollLeft = fx }

                    if( fy ){ box.scrollTop = fy }
                }
            }
            else
            {
                box.placeholderLabel = ( tag === 'img' && ( element as HTMLImageElement ).alt?.trim()) ||
                    `${tag.toUpperCase()} ${box.w}×${box.h}`;
            }

            if( tag === 'img' )
            {
                const imgEl   = element as HTMLImageElement;
                let inlined: string | undefined;

                if( options.inlineSmallAssets && imgEl.complete && imgEl.naturalWidth > 0 && imgEl.naturalHeight > 0 )
                {
                    const imgKey = imgEl.currentSrc || imgEl.getAttribute( 'src' ) || imgEl.src || '';
                    const cached = INLINE_IMG_CACHE.get( imgEl );

                    if( cached && cached[ 0 ] === imgKey && cached[ 1 ] === env[ 5 ] && cached[ 2 ] === imgEl.naturalWidth && cached[ 3 ] === imgEl.naturalHeight )
                    {
                        inlined = cached[ 4 ];
                    }
                    else
                    {
                        inlined = captureCanvasPngDataUrl( objAssign( document.createElement( 'canvas' ), { width : imgEl.naturalWidth, height : imgEl.naturalHeight }), env[ 5 ], imgEl );
                        INLINE_IMG_CACHE.set( imgEl, [ imgKey, env[ 5 ], imgEl.naturalWidth, imgEl.naturalHeight, inlined ]);
                    }
                }
                const pic     = imgEl.parentElement;
                const srcEl   = pic && tagOf( pic ) === 'picture'
                    ? fromIter( pic.children ).find(( c ) =>
                    {
                        if( tagOf( c ) !== 'source' || !c.hasAttribute( 'srcset' )){ return false }

                        const media = (( c as HTMLSourceElement ).media || c.getAttribute( 'media' ) || '' ).trim();

                        if( !media ){ return true }

                        try
                        {
                            return typeof window.matchMedia === 'function' ? window.matchMedia( media ).matches : true;
                        }
                        catch
                        {
                            return true;
                        }
                    })
                    : undefined;
                const srcsetRaw = srcEl?.getAttribute( 'srcset' ) || imgEl.getAttribute( 'srcset' ) || '';
                const raw       = imgEl.currentSrc || imgEl.getAttribute( 'src' ) || imgEl.src || parseSrcsetFirstUrl( srcsetRaw );
                const final     = inlined ?? ( raw ? resolveAssetUrl( raw, resolveBaseHref( options.baseHref )) : '' );

                if( final ){ box.src = final }
            }
            else if( tag === 'canvas' && options.captureCanvas )
            {
                const cEl    = element as HTMLCanvasElement;
                const byId   = options.canvasDataUrlByNodeId;
                const lastAt = options.canvasLastCaptureByNodeId?.get( id );
                let url      : string | undefined;

                if( lastAt !== undefined && env[ 7 ] - lastAt < env[ 6 ])
                {
                    url = byId?.get( id ) ?? DEFAULT_CANVAS_DATA_CACHE.get( cEl );
                }
                else
                {
                    options.canvasLastCaptureByNodeId?.set( id, env[ 7 ]);
                    url = captureCanvasPngDataUrl( cEl, env[ 5 ]);

                    if( url ){ byId?.set( id, url ); DEFAULT_CANVAS_DATA_CACHE.set( cEl, url ) }
                    else { byId?.delete( id ); DEFAULT_CANVAS_DATA_CACHE.delete( cEl ) }
                }

                if( url ){ box.src = url }
            }
        }
    }

    return [ box, masked ];
}

export function assignBoxStyleAndInherited(
    box: VisualBox,
    element: Element,
    computed: CSSStyleDeclaration,
    masked: boolean,
    activeInherited: VisualStyleRecord,
    options: ScanViewportOptions,
    adoptedStyle?: VisualStyleRecord,
    hasRetainedChildren = false
): VisualStyleRecord
{
    const preservedId = options.preserveStyleForBoxId?.( box.id, element );

    if( preservedId !== undefined )
    {
        box.styleId = preservedId;

        return mergeInheritedKeys(
            activeInherited,
            preservedId === 0 ? undefined : options.styleRegistry.getStyle( preservedId )
        );
    }

    const topLayerDepth            = isTopLayerElement( element ) ? countTopLayerAncestors( element ) : -1;
    const [ styleId, styleRecord ] = registerStyledElement(
        element,
        computed,
        Boolean( box.text ),
        masked,
        activeInherited,
        options,
        adoptedStyle,
        !box.inline && isSingleLineLeafText( element, computed, box.text, box.h ),
        hasRetainedChildren,
        topLayerDepth
    );
    box.styleId = styleId;

    return mergeInheritedKeys( activeInherited, styleRecord );
}

export function getRetainedBox( element: Element, context: IncrementalScanContext ): VisualBox | undefined
{
    const id = context.idByElement.get( element );

    return id !== undefined ? context.boxById.get( id ) : undefined;
}

export function findNearestRetainedAncestor( element: Element, context: IncrementalScanContext ): Element | null
{
    const stepUp = ( el: Element ): Element | null =>
        parentElementOrHost( el ) ?? ( el === el.ownerDocument?.body || el === el.ownerDocument?.documentElement ? frameElementOf( el ) : null );

    for( let anc = stepUp( element ); anc && isInRootOrShadow( context.root, anc ); anc = stepUp( anc ))
    {
        if( getRetainedBox( anc, context )){ return anc }

        if( anc === context.root ){ break }
    }

    return null;
}

export function ensureContextRootStyle(
    context: IncrementalScanContext,
    getStyle?: ( el: Element ) => CSSStyleDeclaration | null
): void
{
    if( !context.rootStyleInitialized )
    {
        const base                   = context.options.baselineRootStyle;
        context.rootStyle            = base ? { ...base } : extractRootInheritedStyle( context.root, getStyle );
        context.rootStyleInitialized = true;
    }
}

export function eachRunningTransitionKeyframes(
    el: Element,
    cb: ( first: Record<string, unknown>, last: Record<string, unknown> ) => void,
    noAnimSelector = ''
): void
{
    if( isNoAnimNode( el, noAnimSelector )){ return }

    try
    {
        for( const anim of ( el as Element & { getAnimations? : () => Animation[] }).getAnimations?.() ?? [] )
        {
            const kfs = anim && 'transitionProperty' in anim && anim.playState === 'running'
                ? ( anim.effect as KeyframeEffect | null )?.getKeyframes?.() as Array<Record<string, unknown>> | undefined
                : undefined;

            if( kfs && kfs.length >= 2 ){ cb( kfs[ 0 ]!, kfs[ kfs.length - 1 ]! ) }
        }
    }
    catch
    {
    }
}

function synthesizeHoverShorthands( computed: CSSStyleDeclaration, overrides: Record<string, unknown> ): void
{
    const base = computed as unknown as Record<string, string | undefined>;
    const str  = ( v: unknown ): string => ( typeof v === 'string' && v ? v : '' );

    for( const [ shorthand, keys, def ] of HOVER_SHORTHANDS )
    {
        if( typeof overrides[ shorthand ] !== 'string' && keys.some(( k ) => typeof overrides[ k ] === 'string' && ( keys.length === 2 || Boolean( overrides[ k ] ))))
        {
            const vals             = keys.map(( k ) => str( overrides[ k ]) || base[ k ] || def );
            overrides[ shorthand ] = keys.length > 2 && vals.every(( v ) => v === vals[ 0 ]) ? vals[ 0 ]! : vals.join( ' ' );
        }
    }
}

export function sampleElementHoverStyle( element: Element, context: IncrementalScanContext ): number
{
    if( !element.isConnected || !isInRootOrShadow( context.root, element )){ return 0 }

    const computed = readComputed( element );

    if( !computed ){ return 0 }

    void computed.backgroundColor;

    const overrides: Record<string, unknown> = {};

    eachRunningTransitionKeyframes( element, ( _f, last ) => objAssign( overrides, last ), context.options.noAnimSelector );
    synthesizeHoverShorthands( computed, overrides );

    const effectiveComputed = new Proxy( computed, {
        get : ( t, p ) =>
        {
            if( p === 'getPropertyValue' )
            {
                return ( name: string ): string =>
                {
                    const camel = name.replace( /^-/, '' ).replace( /-([a-z])/g, ( _m, c: string ) => c.toUpperCase());
                    const ov    = overrides[ camel ] ?? overrides[ name ];

                    return typeof ov === 'string' && ov ? ov : t.getPropertyValue( name );
                };
            }

            if( typeof p === 'string' && typeof overrides[ p ] === 'string' && overrides[ p ])
            {
                return overrides[ p ];
            }

            const val = t[ p as keyof CSSStyleDeclaration ];

            return typeof val === 'function' ? ( val as ( ...args: unknown[] ) => unknown ).bind( t ) : val;
        }
    });

    ensureContextRootStyle( context );

    const id              = context.getNodeId( element );
    const retainedParent  = context.retainedParentByElement.get( element ) ?? findNearestRetainedAncestor( element, context );
    const parentId        = retainedParent ? context.idByElement.get( retainedParent ) : undefined;
    const activeInherited = ( parentId !== undefined ? context.inheritedByBoxId.get( parentId ) : undefined ) ?? context.rootStyle;

    const knownBox            = context.boxById.get( id );
    const text                = readBoxText( element, tagOf( element ), context.options );
    let hasRetainedChildren   = false;

    for( const otherBox of context.boxById.values())
    {
        if( otherBox.parentId === id ){ hasRetainedChildren = true; break }
    }

    let topLayerDepth = -1;

    if( isTopLayerElement( element ))
    {
        topLayerDepth = 0;

        for( let anc = parentElementOrHost( element ) ?? frameElementOf( element ); anc && anc !== context.root; anc = parentElementOrHost( anc ) ?? frameElementOf( anc ))
        {
            if( isTopLayerElement( anc )){ topLayerDepth += 1 }
        }
    }

    const rawAdopted = context.options.inheritedCache?.get( id ) ?? context.inheritedByBoxId.get( id );
    const adopted    = rawAdopted && hasRetainedChildren && effectiveComputed.color && rawAdopted.color && rawAdopted.color !== effectiveComputed.color
        ? { ...rawAdopted, color : undefined }
        : rawAdopted;

    return registerStyledElement(
        element,
        effectiveComputed,
        text.length > 0,
        shouldMaskElement( element, { ...context.options, nodeId : id }),
        activeInherited,
        context.options,
        adopted,
        Boolean( knownBox && !knownBox.inline && isSingleLineLeafText( element, effectiveComputed, text, knownBox.h )),
        hasRetainedChildren,
        topLayerDepth
    )[ 0 ];
}

export function buildVisualBox(
    element: Element,
    id: number,
    order: number,
    scrollX: number,
    scrollY: number,
    styleRegistry: ScanViewportOptions[ 'styleRegistry' ],
    maskAllInputs: boolean,
    maskSelector?: string,
    baseHref?: string | null,
    ignoreSelector?: string
): VisualBox | null
{
    const computed                  = readComputed( element );
    const opts: ScanViewportOptions = { styleRegistry, scrollX, scrollY, maskAllInputs, maskSelector, baseHref, ignoreSelector };

    if( !computed || !isVisuallyActive( element, computed )){ return null }

    const domRect = element.getBoundingClientRect();
    const rect    = getElementRect( element, domRect );

    if( rect.width <= 0 || rect.height <= 0 ){ return null }

    let fixed = false;

    for( let curr: Element | null = element; curr && curr !== document.body && curr !== document.documentElement; curr = curr.parentElement )
    {
        if( isFixedPos( readComputed( curr ))){ fixed = true; break }
    }

    const [ box, masked ] = makePopulatedBox( id, order, element, computed, rect, null, opts, undefined, resolveScanEnv( opts ), fixed, domRect );

    assignBoxStyleAndInherited( box, element, computed, masked, {}, opts );

    return box;
}
