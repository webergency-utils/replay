import
{
    INTERACTIVE_SELECTOR,
    INTERACTIVE_TAGS
}
    from '../constants';
import { parseLengthOrPercent, parseTransformMatrix } from '../internal/transform-math';
import { safeMatches } from '../styles';
import type { VisualBox } from '../types';

const { round, max, min, abs, ceil, hypot } = Math;

export const low            = ( s: string ): string => s.toLowerCase();
export const fromIter       = Array.from;
export const csvSet         = ( s: string ): Set<string> => new Set<string>( s.split( ',' ));

export const SCROLLABLE_OVERFLOW  = /* @__PURE__ */ csvSet( 'scroll,auto,overlay' );
export const NON_VISIBLE_OVERFLOW = /* @__PURE__ */ new Set([ 'hidden', 'clip', ...SCROLLABLE_OVERFLOW ]);
export const MEDIA_LEAF_TAGS      = /* @__PURE__ */ csvSet( 'svg,img,canvas,video,iframe' );
export const SCAN_LEAF_TAGS       = /* @__PURE__ */ new Set([ ...MEDIA_LEAF_TAGS, 'select', 'progress', 'meter', 'hr' ]);
export const FORM_VALUE_TAGS      = /* @__PURE__ */ csvSet( 'input,textarea,select' );
export const BORDER_SIDE_NAMES    = [ 'Top', 'Right', 'Bottom', 'Left' ] as const;
export const TOP_LAYER_SELECTOR   = ':modal, :popover-open';
export const TOP_LAYER_Z_BASE     = 2147483600;
export const ORIGIN_KW            : Record<string, number> = { left : 0, top : 0, center : 0.5, right : 1, bottom : 1 };

const FIXED_SELECTOR_CAP  = 24;
const FIXED_SEL_CACHE     = /* @__PURE__ */ new WeakMap<CSSStyleSheet, [ number, string[] ]>();
const ABS_FIXED_SEL_CACHE = /* @__PURE__ */ new WeakMap<CSSStyleSheet, [ number, string[] ]>();

export type RawRect
    =
        {
            left   : number
            top    : number
            width  : number
            height : number
        };

export type UntransformedBoxRect
    =
        {
            left   : number
            top    : number
            width  : number
            height : number
            scaleX : number
            scaleY : number
        };

export type ProjectedBoxGeometry
    =
        {
            x : number
            y : number
            w : number
            h : number
        };

/** Per-scan ancestor cache: [ rect when the ancestor is an overflowing scroll container, whether it is position:fixed ] */
export type ScrollerRectCache
    = Map<Element, [ DOMRect | null, boolean ]>;

export type RetainedParentTuple
    = [ number, Element, number, number, number, number, number, number ];

export type ScanEnv
    = [
        number, number, number, number, number, number, number, number,
        ( el: Element ) => CSSStyleDeclaration | null, boolean, number, ScrollerRectCache
    ];

export function memo<K, V>( map: { has( k: K ): boolean, get( k: K ): V | undefined, set( k: K, v: V ): unknown }, key: K, fn: () => V ): V
{
    if( map.has( key )){ return map.get( key ) as V }

    const val = fn();
    map.set( key, val );

    return val;
}

export function tagOf( el: Element ): string
{
    return low( el.tagName );
}

export function parentElementOrHost( el: Element ): Element | null
{
    if( el.assignedSlot ){ return el.assignedSlot }

    if( el.parentElement ){ return el.parentElement }

    const root = el.getRootNode?.();

    return root && ( root as ShadowRoot ).host instanceof Element ? ( root as ShadowRoot ).host : null;
}

export function frameElementOf( el: Element ): Element | null
{
    try
    {
        const doc = el.ownerDocument;

        if( !doc || ( typeof document !== 'undefined' && doc === document )){ return null }

        return ( doc.defaultView?.frameElement as Element | null ) ?? null;
    }
    catch
    {
        return null;
    }
}

export function isInRootOrShadow( root: Element | null | undefined, node: Node | null | undefined ): boolean
{
    if( !root || !node ){ return false }

    let cur: Node | null = node;

    for( let depth = 0; cur && depth < 64; depth++ )
    {
        if( cur === root || root.contains( cur )){ return true }

        const r = cur.getRootNode?.();

        if( r && r !== cur && ( r as ShadowRoot ).host instanceof Element )
        {
            cur = ( r as ShadowRoot ).host;

            continue;
        }

        const fe: Element | null = cur.nodeType === 1
            ? frameElementOf( cur as Element )
            : ( cur.parentElement ? frameElementOf( cur.parentElement ) : null );

        if( fe )
        {
            cur = fe;

            continue;
        }

        break;
    }

    return false;
}

export function childElementsOf( parent: Element ): Element[]
{
    const sr = ( parent as Element & { shadowRoot? : ShadowRoot | null }).shadowRoot;

    if( sr ){ return fromIter( sr.children ) }

    if( tagOf( parent ) === 'slot' )
    {
        const assigned = ( parent as HTMLSlotElement ).assignedElements?.({ flatten : true });

        if( assigned && assigned.length > 0 ){ return assigned }
    }

    return fromIter( parent.children );
}

export function tryReadIframeBody( el: Element ): HTMLElement | null
{
    if( tagOf( el ) !== 'iframe' ){ return null }

    try
    {
        const frame = el as HTMLIFrameElement;
        const doc   = frame.contentDocument;

        if( !doc?.body ){ return null }

        const src = ( frame.getAttribute( 'src' ) ?? '' ).trim();

        if(
            src
            && !frame.hasAttribute( 'srcdoc' )
            && !/^(?:about:blank|javascript:|data:text\/html)/i.test( src )
            && doc.location?.href === 'about:blank'
            && doc.body.childElementCount === 0
            && !doc.body.textContent?.trim()
        )
        {
            return null;
        }

        return doc.body;
    }
    catch
    {
        return null;
    }
}

export function isTopLayerElement( element: Element ): boolean
{
    return safeMatches( element, TOP_LAYER_SELECTOR );
}

export function readComputed( el: Element | null | undefined ): CSSStyleDeclaration | null
{
    if( !el ){ return null }

    try
    {
        const doc  = el.ownerDocument;
        const view = doc && typeof document !== 'undefined' && doc !== document ? ( doc.defaultView ?? window ) : window;

        return view.getComputedStyle( el ) ?? null;
    }
    catch
    {
        return null;
    }
}

export function readPseudoComputed( element: Element, selector: string ): CSSStyleDeclaration | null
{
    try
    {
        const view = element.ownerDocument?.defaultView ?? window;

        return view.getComputedStyle( element, selector ) ?? null;
    }
    catch
    {
        return null;
    }
}

export function createComputedStyleCache(): ( el: Element ) => CSSStyleDeclaration | null
{
    const cache = new Map<Element, CSSStyleDeclaration | null>();

    return ( el: Element ): CSSStyleDeclaration | null => memo( cache, el, () => readComputed( el ));
}

export function resolveBaseHref( baseHref?: string | null ): string | null
{
    return baseHref ?? ( typeof document !== 'undefined' ? document.baseURI : null );
}

export function isNonNone( val: string | undefined | null ): boolean
{
    return Boolean( val && val !== 'none' );
}

export function isFixedPos( computed?: CSSStyleDeclaration | null ): boolean
{
    return computed?.position === 'fixed';
}

export function isStickyPos( computed?: CSSStyleDeclaration | null ): boolean
{
    return computed?.position === 'sticky' || computed?.position === '-webkit-sticky';
}

export function isZeroOpacity( computed: CSSStyleDeclaration | null | undefined ): boolean
{
    return Boolean( computed?.opacity && parseFloat( computed.opacity ) === 0 );
}

export function hasDisplayNoneAncestor(
    element: Element,
    getStyle: ( el: Element ) => CSSStyleDeclaration | null = readComputed,
    stopEl?: Element | null,
    hiddenSet?: ReadonlySet<Element>
): boolean
{
    for( let anc = parentElementOrHost( element ) ?? frameElementOf( element ); anc && anc !== stopEl; anc = parentElementOrHost( anc ) ?? frameElementOf( anc ))
    {
        const st = getStyle( anc );

        if( st?.display === 'none' || ( hiddenSet?.has( anc ) && isZeroOpacity( st ))){ return true }
    }

    return false;
}

export function mkRect( left: number, top: number, width: number, height: number ): RawRect
{
    return {
        left   : round( left ),
        top    : round( top ),
        width  : max( 0, ceil( width - 1e-3 )),
        height : max( 0, ceil( height - 1e-3 ))
    };
}

export function isNonDirectTextTag( tag: string ): boolean
{
    return FORM_VALUE_TAGS.has( tag ) || MEDIA_LEAF_TAGS.has( tag ) || tag === 'progress' || tag === 'meter' || tag === 'hr';
}

export function readViewportSize(): { viewportW : number, viewportH : number }
{
    const vv = typeof window !== 'undefined' ? window.visualViewport : null;

    return {
        viewportW : vv && vv.width > 0 ? round( vv.width ) : ( window.innerWidth || document.documentElement?.clientWidth || 1024 ),
        viewportH : vv && vv.height > 0 ? round( vv.height ) : ( window.innerHeight || document.documentElement?.clientHeight || 768 )
    };
}

export function readWindowScroll(): { scrollX : number, scrollY : number }
{
    const vv = typeof window !== 'undefined' ? window.visualViewport : null;

    return {
        scrollX : round(( window.scrollX || window.pageXOffset || 0 ) + ( vv?.offsetLeft || 0 )),
        scrollY : round(( window.scrollY || window.pageYOffset || 0 ) + ( vv?.offsetTop || 0 ))
    };
}

export function walkCssRules( rules: CSSRuleList, maxDepth: number, onRule: ( rule: CSSStyleRule ) => boolean, depth = 0 ): boolean
{
    for( const rule of fromIter( rules ))
    {
        if(( rule as CSSStyleRule ).selectorText )
        {
            if( onRule( rule as CSSStyleRule )){ return true }
        }

        if( depth < maxDepth )
        {
            let nested: CSSRuleList | undefined;

            try
            {
                nested = ( rule as CSSGroupingRule ).cssRules ?? ( rule as CSSImportRule ).styleSheet?.cssRules;
            }
            catch
            {
                // Cross-origin @import rules throw SecurityError on cssRules access
            }

            if( nested && nested.length > 0 && walkCssRules( nested, maxDepth, onRule, depth + 1 )){ return true }
        }
    }

    return false;
}

export function getElementRect(
    element: Element,
    rect = element.getBoundingClientRect(),
    getStyle: ( el: Element ) => CSSStyleDeclaration | null = readComputed
): RawRect
{
    if( rect.width > 0 || rect.height > 0 )
    {
        return mkRect( rect.left, rect.top, rect.width, rect.height );
    }

    if( getStyle( element )?.display === 'none' || hasDisplayNoneAncestor( element, getStyle ))
    {
        return mkRect( 0, 0, 0, 0 );
    }

    const style = ( element as HTMLElement ).style;
    const px    = ( val?: string ): number =>
    {
        const m = /^([+-]?(?:\d+\.?\d*|\.\d+))px$/i.exec( val?.trim() ?? '' );

        return m ? parseFloat( m[ 1 ]! ) : 0;
    };

    return mkRect( px( style?.left ), px( style?.top ), px( style?.width ), px( style?.height ));
}

export function getRawViewportRect( element: Element, rect = element.getBoundingClientRect()): RawRect
{
    return rect.width > 0 || rect.height > 0 ? rect : getElementRect( element, rect );
}

export function parseBorderPixels( width: string, side: string, all: string ): number
{
    return parseFloat( width ) || parseFloat( /(\d+(?:\.\d+)?)px/.exec( side || all )?.[ 1 ] ?? '' ) || 0;
}

export function readBorderPx( cs: CSSStyleDeclaration | null, side: string ): number
{
    if( !cs ){ return 0 }

    const r = cs as unknown as Record<string, string>;

    return parseBorderPixels( r[ `border${side}Width` ]!, r[ `border${side}` ]!, cs.border );
}

export function hasOverflowInSet( computed: CSSStyleDeclaration, set: Set<string> ): boolean
{
    return set.has( computed.overflow ) || set.has( computed.overflowX ) || set.has( computed.overflowY );
}

export function isNonVisibleOverflow( computed: CSSStyleDeclaration ): boolean
{
    return hasOverflowInSet( computed, NON_VISIBLE_OVERFLOW );
}

export function isVisibleComputed( computed: CSSStyleDeclaration | null | undefined ): computed is CSSStyleDeclaration
{
    return Boolean(
        computed &&
        computed.display !== 'none' &&
        computed.visibility !== 'hidden' &&
        computed.visibility !== 'collapse'
    );
}

export function isInteractiveElement( element: Element, computed: CSSStyleDeclaration ): boolean
{
    return INTERACTIVE_TAGS.has( tagOf( element )) ||
        computed.cursor === 'pointer' ||
        safeMatches( element, INTERACTIVE_SELECTOR );
}

export function hasActiveAnimation( computed: CSSStyleDeclaration ): boolean
{
    return isNonNone(( computed.animationName || computed.getPropertyValue?.( 'animation-name' ) || '' ).trim());
}

export function hasDirectNonWhitespaceText( element: Element | null ): boolean
{
    if( !element ){ return false }

    for( let n = element.firstChild; n; n = n.nextSibling )
    {
        if( n.nodeType === 3 && /\S/.test( n.textContent ?? '' )){ return true }
    }

    return false;
}

export function readStyleProp( computed: CSSStyleDeclaration, camel: string, kebab: string ): string
{
    const raw = ( computed as unknown as Record<string, string | undefined> )[ camel ] || computed.getPropertyValue?.( kebab ) || '';

    return raw.trim();
}

export function readCombinedTransform( computed: CSSStyleDeclaration | null | undefined ): string
{
    if( !computed ){ return 'none' }

    const tr  = readStyleProp( computed, 'translate', 'translate' );
    const rot = readStyleProp( computed, 'rotate', 'rotate' );
    const sc  = readStyleProp( computed, 'scale', 'scale' );
    const tf  = ( computed.transform || '' ).trim();

    if( !isNonNone( tr ) && !isNonNone( rot ) && !isNonNone( sc )){ return tf || 'none' }

    const parts: string[] = [];
    const fn3 = ( raw: string, one: string, two: string, three: string ): void =>
    {
        if( !isNonNone( raw )){ return }

        const a = raw.split( /\s+/ );
        parts.push( a.length === 1 ? `${one}(${a[ 0 ]})` : a.length === 2 ? `${two}(${a[ 0 ]}, ${a[ 1 ]})` : `${three}(${a[ 0 ]}, ${a[ 1 ]}, ${a[ 2 ]})` );
    };

    fn3( tr, 'translateX', 'translate', 'translate3d' );

    if( isNonNone( rot ))
    {
        const r = rot.split( /\s+/ );
        parts.push(
            r.length === 1
                ? `rotate(${r[ 0 ]})`
                : r.length === 2 && /^[xyz]$/i.test( r[ 0 ]! )
                    ? `rotate${r[ 0 ]!.toUpperCase()}(${r[ 1 ]})`
                    : r.length >= 4 ? `rotate3d(${r.slice( 0, 4 ).join( ', ' )})` : `rotate(${rot})`
        );
    }

    fn3( sc, 'scale', 'scale', 'scale3d' );

    if( isNonNone( tf )){ parts.push( tf ) }

    return parts.join( ' ' ) || 'none';
}

export function createsFixedContainingBlock( ancStyle: CSSStyleDeclaration ): boolean
{
    const prop = ( c: string, k = c ): string => readStyleProp( ancStyle, c, k );

    return isNonNone( readCombinedTransform( ancStyle ))
        || isNonNone( prop( 'filter' ))
        || isNonNone( prop( 'backdropFilter', 'backdrop-filter' ) || ancStyle.getPropertyValue?.( '-webkit-backdrop-filter' ))
        || isNonNone( prop( 'perspective' ))
        || /\b(?:paint|layout|strict|content)\b/i.test( prop( 'contain' ))
        || /\b(?:size|inline-size)\b/i.test( prop( 'containerType', 'container-type' ))
        || /\b(?:transform|translate|rotate|scale|filter|backdrop-filter|perspective)\b/i.test( prop( 'willChange', 'will-change' ));
}

export function establishesPositionedContainingBlock( computed: CSSStyleDeclaration ): boolean
{
    const pos = computed.position;

    return ( Boolean( pos ) && pos !== 'static' ) || createsFixedContainingBlock( computed );
}

export function isTrueRootFixed(
    element: Element,
    computed: CSSStyleDeclaration,
    getStyle: ( el: Element ) => CSSStyleDeclaration | null = readComputed
): boolean
{
    if( isTopLayerElement( element )){ return true }

    if( !isFixedPos( computed ) || frameElementOf( element ) !== null ){ return false }

    const docEl = element.ownerDocument?.documentElement ?? null;

    for( let anc = parentElementOrHost( element ); anc && anc !== docEl; anc = parentElementOrHost( anc ))
    {
        const ancStyle = getStyle( anc );

        if( ancStyle && createsFixedContainingBlock( ancStyle ))
        {
            return false;
        }
    }

    return true;
}

export function invertTransformRect(
    element: Element,
    computed?: CSSStyleDeclaration,
    precomputedViewportRect?: DOMRect
): UntransformedBoxRect
{
    const style  = computed ?? readComputed( element );
    const raw    = getRawViewportRect( element, precomputedViewportRect );
    const htmlEl = element as HTMLElement;
    const tf     = readCombinedTransform( style );

    if( !style || !isNonNone( tf ))
    {
        const w = raw.width || ( htmlEl.offsetWidth || 0 );
        const h = raw.height || ( htmlEl.offsetHeight || 0 );

        return { ...mkRect( raw.left, raw.top, w, h ), scaleX : 1, scaleY : 1 };
    }

    const offW = htmlEl.offsetWidth || 0;
    const offH = htmlEl.offsetHeight || 0;

    const [ a, b, c, d ]     = parseTransformMatrix( tf, 0, 0 );
    const [ aa, ab, ac, ad ] = [ a, b, c, d ].map( abs ) as [ number, number, number, number ];
    const scaleX             = hypot( a, b ) || 1;
    const scaleY             = hypot( c, d ) || 1;
    const det                = aa * ad - ab * ac;
    const inv                = abs( det ) > 1e-4;
    const useOff             = offW > 0 && offH > 0 &&
        hypot( a - 1, b, c, d - 1 ) >= 2e-4 &&
        abs( aa * offW + ac * offH - raw.width ) <= 2 &&
        abs( ab * offW + ad * offH - raw.height ) <= 2;
    const w0                 = useOff ? offW : ( inv ? ( ad * raw.width - ac * raw.height ) / det : raw.width / scaleX );
    const h0                 = useOff ? offH : ( inv ? ( aa * raw.height - ab * raw.width ) / det : raw.height / scaleY );
    const [ , , , , tx, ty ] = parseTransformMatrix( tf, w0, h0 );
    const parts              = ( style.transformOrigin || '' ).trim().toLowerCase().split( /\s+/ );
    const axis               = ( tok: string | undefined, sz: number ): number =>
    {
        const kw = ORIGIN_KW[ tok || 'center' ];

        return kw !== undefined ? kw * sz : parseLengthOrPercent( tok, sz );
    };

    const ox = axis( parts[ 0 ], w0 );
    const oy = axis( parts[ 1 ], h0 );

    return {
        ...mkRect(
            raw.left - ( ox + tx - a * ox - c * oy + min( 0, a * w0 ) + min( 0, c * h0 )),
            raw.top - ( oy + ty - b * ox - d * oy + min( 0, b * w0 ) + min( 0, d * h0 )),
            w0,
            h0
        ),
        scaleX : scaleX,
        scaleY : scaleY
    };
}

export function intersectsLeadBand(
    l: number,
    t: number,
    w: number,
    h: number,
    clipL: number,
    clipT: number,
    clipR: number,
    clipB: number,
    mx: number,
    my: number
): boolean
{
    return w > 0 && h > 0 && l + w >= clipL - mx && t + h >= clipT - my && l <= clipR + mx && t <= clipB + my;
}

/**
 * Lead-band verdict of the nested scroll containers clipping `rect`, or null when none clips it.
 * True when `rect` sits inside the lead band of one that is itself near the window.
 * Stops below <body>: document-level overflow (e.g. body{overflow-x:hidden}) spans the whole page and is covered
 * by the window lead check. Only ancestors that actually overflow count, so clearfix `overflow:auto` wrappers do not.
 */
export function nestedScrollerLead(
    element: Element,
    rect: { left : number, top : number, width : number, height : number },
    viewportW: number,
    viewportH: number,
    marginX: number,
    marginY: number,
    getStyle: ( el: Element ) => CSSStyleDeclaration | null = readComputed,
    scrollerRects?: ScrollerRectCache
): boolean | null
{
    const doc                   = element.ownerDocument;
    let verdict: boolean | null = null;

    for( let anc = parentElementOrHost( element ); anc && anc !== doc.body && anc !== doc.documentElement; anc = parentElementOrHost( anc ))
    {
        let hit = scrollerRects?.get( anc );

        if( !hit )
        {
            const st = getStyle( anc );
            hit      =
            [
                st
                && hasOverflowInSet( st, SCROLLABLE_OVERFLOW )
                && ( anc.scrollHeight > anc.clientHeight + 1 || anc.scrollWidth > anc.clientWidth + 1 )
                    ? anc.getBoundingClientRect()
                    : null,
                Boolean( st && isTrueRootFixed( anc, st, getStyle ))
            ];
            scrollerRects?.set( anc, hit );
        }

        const ar = hit[ 0 ];

        if( ar )
        {
            if(
                !intersectsLeadBand( ar.left, ar.top, ar.width, ar.height, 0, 0, viewportW, viewportH, marginX, marginY )
                || !intersectsLeadBand( rect.left, rect.top, rect.width, rect.height, ar.left, ar.top, ar.right, ar.bottom, marginX, marginY )
            )
            {
                return false;
            }

            verdict = true;
        }

        // A true root-fixed box escapes the clipping of every scroll container above it
        if( hit[ 1 ]){ break }
    }

    return verdict;
}

export function isInScrollableAncestorLead(
    element: Element,
    rect: { left : number, top : number, width : number, height : number },
    viewportW: number,
    viewportH: number,
    marginX: number,
    marginY: number,
    getStyle: ( el: Element ) => CSSStyleDeclaration | null = readComputed,
    scrollerRects?: ScrollerRectCache
): boolean
{
    return nestedScrollerLead( element, rect, viewportW, viewportH, marginX, marginY, getStyle, scrollerRects ) === true;
}

export function measureElement(
    element: Element,
    computed: CSSStyleDeclaration,
    env: ScanEnv,
    domRect: DOMRect
): [ UntransformedBoxRect, boolean, boolean ]
{
    const rect = getElementRect( element, domRect, env[ 8 ]);
    const untf = invertTransformRect( element, computed, domRect );
    // A scroll container hides the rows it clips (the IO sees the same), so the window band alone must not admit them
    const inVp = intersectsLeadBand( rect.left, rect.top, rect.width, rect.height, 0, 0, env[ 0 ], env[ 1 ], env[ 10 ], env[ 4 ])
        && ( isTrueRootFixed( element, computed, env[ 8 ]) || nestedScrollerLead( element, rect, env[ 0 ], env[ 1 ], env[ 10 ], env[ 4 ], env[ 8 ], env[ 11 ]) !== false );

    return [ untf, inVp, inVp && untf.width > 0 && untf.height > 0 ];
}

// Class and id rules that set position:fixed (or position:absolute when probing static clips). Bare tags are skipped so a gallery of plain divs is not style-read.
export function fixedPositionSelectors( includeAbsolute = false ): string[]
{
    const out: string[] = [];
    const cache         = includeAbsolute ? ABS_FIXED_SEL_CACHE : FIXED_SEL_CACHE;

    try
    {
        for( const sheet of fromIter( document.styleSheets ))
        {
            if( out.length >= FIXED_SELECTOR_CAP ){ break }

            const cssSheet = sheet as CSSStyleSheet;
            const cached   = cache.get( cssSheet );

            if( cached && cached[ 0 ] === -1 ){ continue }

            try
            {
                const rules = cssSheet.cssRules;

                if( rules )
                {
                    let sheetSels: string[];

                    if( cached && cached[ 0 ] === rules.length )
                    {
                        sheetSels = cached[ 1 ];
                    }
                    else
                    {
                        sheetSels = [];
                        walkCssRules( rules, 6, ({ style, selectorText : sel }) =>
                        {
                            const pos = style ? ( style.position || style.getPropertyValue?.( 'position' )) : '';

                            if(( pos === 'fixed' || ( includeAbsolute && pos === 'absolute' )) && !sel.includes( '&' ) && /[.#[]/.test( sel ))
                            {
                                sheetSels.push( sel );
                            }

                            return sheetSels.length >= FIXED_SELECTOR_CAP;
                        });
                        cache.set( cssSheet, [ rules.length, sheetSels ]);
                    }

                    for( const sel of sheetSels )
                    {
                        out.push( sel );

                        if( out.length >= FIXED_SELECTOR_CAP ){ break }
                    }
                }
            }
            catch
            {
                cache.set( cssSheet, [ -1, [] ]);
            }
        }
    }
    catch
    {
    }

    return out;
}

// Scales accumulate along the retained parent chain because the player nests child boxes inside every scaled ancestor box
export function buildParentContextFromMetrics(
    boxId: number,
    element: Element,
    computed: CSSStyleDeclaration | null,
    domRect: DOMRect,
    untf = invertTransformRect( element, computed ?? undefined, domRect ),
    ancScaleX = 1,
    ancScaleY = 1
): RetainedParentTuple
{
    const htmlEl = element as HTMLElement;
    const sx     = untf.scaleX * ancScaleX;
    const sy     = untf.scaleY * ancScaleY;
    const base   = isNonNone( readCombinedTransform( computed )) ? getRawViewportRect( element, domRect ) : untf;

    return [
        boxId,
        element,
        base.left + readBorderPx( computed, 'Left' ) * sx,
        base.top + readBorderPx( computed, 'Top' ) * sy,
        round( htmlEl.scrollLeft || 0 ),
        round( htmlEl.scrollTop || 0 ),
        sx,
        sy
    ];
}

export function applyProjectedBoxCoords(
    box: VisualBox,
    element: Element,
    computed: CSSStyleDeclaration | null,
    rect: RawRect,
    parentCtx: RetainedParentTuple | null,
    env: ScanEnv,
    fixedOverride?: boolean
): void
{
    delete box.parentId;
    delete box.fixed;

    const isFixed = fixedOverride ?? Boolean( computed && isTrueRootFixed( element, computed, env[ 8 ]));
    const ctx     = isFixed ? null : parentCtx;
    const sx      = ctx?.[ 6 ] || 1;
    const sy      = ctx?.[ 7 ] || 1;
    box.w         = rect.width / sx;
    box.h         = rect.height / sy;

    if( ctx )
    {
        box.x        = round((( rect.left - ctx[ 2 ]) / sx ) + ctx[ 4 ]);
        box.y        = round((( rect.top - ctx[ 3 ]) / sy ) + ctx[ 5 ]);
        box.parentId = ctx[ 0 ];
    }
    else
    {
        box.x = rect.left + ( isFixed ? 0 : env[ 2 ]);
        box.y = rect.top + ( isFixed ? 0 : env[ 3 ]);

        if( isFixed ){ box.fixed = true }
    }
}

export function projectUntransformedBoxGeometry(
    element: Element,
    computed: CSSStyleDeclaration | null,
    refBox: Pick<VisualBox, 'parentId' | 'fixed'>,
    fallback: ProjectedBoxGeometry,
    parentElement?: Element | null,
    getStyle: ( el: Element ) => CSSStyleDeclaration | null = readComputed,
    precomputedDomRect?: DOMRect
): ProjectedBoxGeometry
{
    const toUntf  = ( el: Element, comp: CSSStyleDeclaration | null, dr = el.getBoundingClientRect()): UntransformedBoxRect =>
        comp && ( dr.width > 0 || dr.height > 0 )
            ? invertTransformRect( el, comp, dr )
            : { ...getElementRect( el, dr ), scaleX : 1, scaleY : 1 };
    const domRect = precomputedDomRect ?? element.getBoundingClientRect();
    const hasBcr  = domRect.width > 0 || domRect.height > 0;
    const untf    = toUntf( element, computed, domRect );

    if( untf.width <= 0 && untf.height <= 0 ){ return { ...fallback } }

    const projected: VisualBox = { ...fallback, id : 0, tag : '', w : untf.width, h : untf.height, styleId : 0, order : 0 };

    let parentCtx: RetainedParentTuple | null = null;

    if( refBox.parentId !== undefined && parentElement )
    {
        if( tagOf( parentElement ) === 'iframe' && parentElement.ownerDocument !== element.ownerDocument )
        {
            const ib  = tryReadIframeBody( parentElement );
            const win = ib?.ownerDocument?.defaultView;
            parentCtx = [ refBox.parentId, ib ?? parentElement, 0, 0, round( win?.scrollX || 0 ), round( win?.scrollY || 0 ), 1, 1 ];
        }
        else
        {
            let ancSx = 1;
            let ancSy = 1;

            for( let anc = parentElementOrHost( parentElement ); anc && anc !== parentElement.ownerDocument.body; anc = parentElementOrHost( anc ))
            {
                const [ a, b, c, d ] = parseTransformMatrix( readCombinedTransform( getStyle( anc )), 0, 0 );
                ancSx               *= hypot( a, b ) || 1;
                ancSy               *= hypot( c, d ) || 1;
            }

            const pComp    = getStyle( parentElement );
            const pDomRect = parentElement.getBoundingClientRect();
            parentCtx      = buildParentContextFromMetrics( refBox.parentId, parentElement, pComp, pDomRect, toUntf( parentElement, pComp, pDomRect ), ancSx, ancSy );
        }
    }

    if( refBox.parentId === undefined || parentCtx )
    {
        const sc = refBox.parentId === undefined && !refBox.fixed && hasBcr ? readWindowScroll() : { scrollX : 0, scrollY : 0 };
        applyProjectedBoxCoords( projected, element, computed, untf, parentCtx, [ 0, 0, sc.scrollX, sc.scrollY, 0, 0, 0, 0, getStyle, false, 0, new Map() ], refBox.parentId === undefined ? Boolean( refBox.fixed ) : undefined );
    }

    return { x : projected.x, y : projected.y, w : projected.w, h : projected.h };
}
