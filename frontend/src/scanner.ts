import { forEachExt } from './codec';
import
{
    DEFAULT_CANVAS_THROTTLE_MS,
    DEFAULT_IDLE_SLICE_BUDGET_MS,
    DEFAULT_MAX_INLINE_ASSET_BYTES,
    DEFAULT_MICRO_CHECKPOINT_MAX_NODES,
    IGNORED_TAGS,
    INTERACTIVE_SELECTOR,
    INTERACTIVE_TAGS,
    SENSITIVE_AUTOCOMPLETE_TOKENS,
    TRANSPARENT_VALUES,
    VISUAL_TAGS,
    resolveEffectiveViewportMarginPx,
    resolveHorizontalViewportMarginPx
}
    from './constants';
import
{
    measureUtf8Bytes,
    resolveAssetUrl,
    rewriteCssUrls,
    safeClosest,
    safeMatches
}
    from './styles';
import type { VisualBox, VisualStyleRecord } from './types';

const { round, max, min, abs, ceil, floor, hypot, cos, sin, PI }                    = Math;
const { entries : objEntries, keys : objKeys, assign : objAssign, fromEntries }     = Object;
const fromIter                                                                      = Array.from;
const csvSet               = ( s: string ): Set<string> => new Set<string>( s.split( ',' ));
const SCROLLABLE_OVERFLOW  = /* @__PURE__ */ csvSet( 'scroll,auto,overlay' );
const NON_VISIBLE_OVERFLOW = /* @__PURE__ */ csvSet( 'hidden,clip,scroll,auto,overlay' );
const MEDIA_LEAF_TAGS      = /* @__PURE__ */ csvSet( 'svg,img,canvas,video,iframe' );
const SCAN_LEAF_TAGS       = /* @__PURE__ */ csvSet( 'svg,img,canvas,video,iframe,select' );
const FORM_VALUE_TAGS      = /* @__PURE__ */ csvSet( 'input,textarea,select' );
const ACTION_INPUT_TYPES   = /* @__PURE__ */ csvSet( 'submit,button,reset,image' );
const SVG_PAINT_SHAPES     = /* @__PURE__ */ csvSet( 'path,circle,ellipse,rect,line,polygon,polyline,text,tspan' );
const SVG_PAINT_PROPS      = [ 'fill', 'stroke' ] as const;
const SVG_STROKE_DETAIL    = [ [ 'stroke-width', '1px' ], [ 'stroke-linecap', 'butt' ], [ 'stroke-linejoin', 'miter' ]] as const;
const SAFE_INPUT_TYPES     = /* @__PURE__ */ csvSet(
    'text,password,email,number,tel,search,url,checkbox,radio,submit,button,reset,date,datetime-local,month,week,time,color,range,file,hidden,image'
);
const SVG_URL_ATTRS        = /* @__PURE__ */ csvSet( 'href,xlink:href,src,action,formaction' );
const SVG_PAINT_URL_ATTRS  = /* @__PURE__ */ csvSet( 'fill,stroke,filter,clip-path,mask,marker-start,marker-mid,marker-end' );
const MASKED_TEXT_ATTRS    = /* @__PURE__ */ csvSet( 'aria-label,title,alt,placeholder' );
const MASKED_URL_ATTRS     = /* @__PURE__ */ csvSet( 'src,srcset,poster,href,xlink:href' );
const INLINE_PHRASING_TAGS = /* @__PURE__ */ csvSet( 'strong,em,b,i,code,kbd,samp,var,mark,small,sub,sup,abbr,cite,s,u,time,q,dfn,del,ins,span,br' );
const DEFAULT_INLINE_TAGS  = /* @__PURE__ */ csvSet( 'a,label,button,img,input,select,textarea,svg' );
const INLINE_PLACEHOLDER   = '\uFFFC';
const BORDER_SIDE_NAMES    = [ 'Top', 'Right', 'Bottom', 'Left' ] as const;
const PSEUDO_KINDS         = [ 'before', 'marker', 'after' ] as const;
const PSEUDO_LIST_TAGS     = /* @__PURE__ */ csvSet( 'li,summary' );
const PSEUDO_BLOCK_DISPLAY = /* @__PURE__ */ csvSet( 'block,flex,grid,list-item,table,flow-root' );
const PSEUDO_STANDIN       = { tagName : 'SPAN' } as unknown as Element;
const CSS_STRING_RE        = /"((?:[^"\\]|\\[\s\S])*)"|'((?:[^'\\]|\\[\s\S])*)'/g;
const PSEUDO_SELECTOR_RE   = /::?(?:before|after|marker)\b/i;
const PSEUDO_RULE_CACHE    = /* @__PURE__ */ new WeakMap<CSSStyleSheet, [ number, boolean ]>();
const CSS_PAINT_FN_RE      = /(?:url|image-set|(?:repeating-)?(?:linear|radial|conic)-gradient)\(/i;
const ORIGIN_KW            : Record<string, number> = { left : 0, top : 0, center : 0.5, right : 1, bottom : 1 };

const SIMPLE_VISUAL_PROPS =
[
    [ 'bgImage', 'none', 'backgroundImage' ],
    [ 'radius', '0px', 'borderRadius' ],
    [ 'shadow', 'none', 'boxShadow' ],
    [ 'opacity', '1' ],
    [ 'overflow', 'visible' ],
    [ 'zIndex', 'auto' ],
    [ 'fontStyle', 'normal' ],
    [ 'textShadow', 'none' ],
    [ 'textOverflow', 'clip' ],
    [ 'filter', 'none' ],
    [ 'clipPath', 'none' ],
    [ 'mixBlendMode', 'normal' ]
] as const;

const FOLD_STYLE_KEYS = [ 'color', 'fontWeight', 'fontStyle', 'fontSize', 'fontFamily' ] as const;

const DEFAULT_CANVAS_DATA_CACHE = /* @__PURE__ */ new WeakMap<HTMLCanvasElement, string>();
const LAZY_EVENT_SELECTOR_CACHE = /* @__PURE__ */ new WeakMap<Element, string>();

type Matrix2D
    = [ number, number, number, number, number, number ];

type RawRect
    = { left : number, top : number, width : number, height : number };

export interface MaskCheckOptions
{
    maskAllInputs      ? : boolean | undefined
    maskSelector       ? : string | undefined
    nodeId             ? : number | undefined
    everPasswordNodeIds? : Set<number> | undefined
}

export interface FoldCheckOptions extends MaskCheckOptions
{
    ignoreSelector? : string | undefined
}

export interface LazyEventSelectorOptions extends MaskCheckOptions
{
    root          ? : Element | null | undefined
    ignoreSelector? : string | undefined
}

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

export type InheritableStyleKey
    =
    | 'color'
    | 'font'
    | 'fontSize'
    | 'fontWeight'
    | 'fontFamily'
    | 'lineHeight'
    | 'textAlign'
    | 'letterSpacing'
    | 'textTransform'
    | 'whiteSpace';

const INH_KEYS = 'color,font,fontSize,fontWeight,fontFamily,lineHeight,textAlign,letterSpacing,textTransform,whiteSpace'
    .split( ',' ) as readonly InheritableStyleKey[];

const INHERITABLE_DEFAULTS: Partial<Record<InheritableStyleKey, readonly string[]>> =
{
    fontWeight    : [ '400' ],
    lineHeight    : [ 'normal' ],
    textAlign     : [ 'left', 'start' ],
    letterSpacing : [ 'normal', '0px' ],
    textTransform : [ 'none' ],
    whiteSpace    : [ 'normal' ]
};

export type ScanViewportOptions
    =
        {
            styleRegistry              : StyleRegistry
            baselineRootStyle        ? : VisualStyleRecord | undefined
            viewportW                ? : number | undefined
            viewportH                ? : number | undefined
            scrollX                  ? : number | undefined
            scrollY                  ? : number | undefined
            viewportMarginPx         ? : number | undefined
            viewportMarginXPx        ? : number | undefined
            ignoreSelector           ? : string | undefined
            maskAllInputs            ? : boolean | undefined
            maskSelector             ? : string | undefined
            everPasswordNodeIds      ? : Set<number> | undefined
            baseHref                 ? : string | null | undefined
            inlineSmallAssets        ? : boolean | undefined
            captureCanvas            ? : boolean | undefined
            maxInlineAssetBytes      ? : number | undefined
            canvasThrottleMs         ? : number | undefined
            nowMs                    ? : number | undefined
            canvasLastCaptureByNodeId? : Map<number, number> | undefined
            canvasDataUrlByNodeId    ? : Map<number, string> | undefined
            inheritedCache           ? : Map<number, Partial<Record<InheritableStyleKey, string>>> | undefined
            preserveStyleForBoxId    ? : (( boxId: number, element: Element ) => number | undefined ) | undefined
            getNodeId                ? : (( node: Node ) => number ) | undefined
            allocPseudoId            ? : (( hostId: number, which: string ) => number ) | undefined
            onElementVisited         ? : (( element: Element ) => void ) | undefined
            onElementHydrated        ? : (( element: Element ) => void ) | undefined
            onStickyElement          ? : (( element: Element, sticky: boolean ) => void ) | undefined
        };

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

type RetainedParentTuple
    = [ number, Element, number, number, number, number, number, number ];

type SampleTuple
    = [ boolean, Partial<Record<InheritableStyleKey, string>> ];

type ScanEnv
    = [
        number, number, number, number, number, number, number, number,
        ( el: Element ) => CSSStyleDeclaration | null, boolean, number, ScrollerRectCache
    ];

type SliceCaches
    = [ ScanEnv, Map<Element, DOMRect>, Map<Element, RetainedParentTuple>, Map<number, VisualBox>, Set<number>, Set<Element>, Set<Element> ];

type NonExtStyleKey
    = Exclude<keyof VisualStyleRecord, 'ext'>;

function memo<K extends object, V>( map: Map<K, V> | WeakMap<K, V>, key: K, fn: () => V ): V
{
    if( map.has( key )){ return map.get( key ) as V }

    const val = fn();
    map.set( key, val );

    return val;
}

function tagOf( el: Element ): string
{
    return el.tagName.toLowerCase();
}

function readComputed( el: Element | null | undefined ): CSSStyleDeclaration | null
{
    return el ? ( window.getComputedStyle( el ) ?? null ) : null;
}

function isNonNone( val: string | undefined | null ): boolean
{
    return Boolean( val && val !== 'none' );
}

function isFixedPos( computed?: CSSStyleDeclaration | null ): boolean
{
    return computed?.position === 'fixed';
}

function isStickyPos( computed?: CSSStyleDeclaration | null ): boolean
{
    return computed?.position === 'sticky' || computed?.position === '-webkit-sticky';
}

function hasDisplayNoneAncestor(
    element: Element,
    getStyle: ( el: Element ) => CSSStyleDeclaration | null = readComputed,
    stopEl?: Element | null
): boolean
{
    for( let anc = element.parentElement; anc && anc !== stopEl; anc = anc.parentElement )
    {
        if( getStyle( anc )?.display === 'none' ){ return true }
    }

    return false;
}

function readInputType( el: Element, fallback = '' ): string
{
    return ( el.getAttribute( 'type' ) || ( el as HTMLInputElement ).type || fallback ).trim().toLowerCase();
}

function isEverPw( opts?: MaskCheckOptions ): boolean
{
    return opts?.nodeId !== undefined && Boolean( opts.everPasswordNodeIds?.has( opts.nodeId ));
}

function mkRect( left: number, top: number, width: number, height: number ): RawRect
{
    return {
        left   : round( left ),
        top    : round( top ),
        width  : max( 0, ceil( width - 1e-3 )),
        height : max( 0, ceil( height - 1e-3 ))
    };
}

export function resolveEffectiveStyleRecord(
    styleId: number,
    styles: Record<number, VisualStyleRecord>
): VisualStyleRecord
{
    const visited                = new Set<number>([ 0 ]);
    const out: VisualStyleRecord = {};
    const apply                  = ( id: number ): void =>
    {
        if( visited.has( id )){ return }

        visited.add( id );
        const rec = styles[ id ];

        if( !rec ){ return }

        forEachExt( rec.ext, apply );

        for( const [ k, v ] of objEntries( rec ))
        {
            if( k !== 'ext' && typeof v === 'string' && v ){ out[ k as NonExtStyleKey ] = v }
        }
    };

    apply( styleId );

    return out;
}

export class StyleRegistry
{
    #h = new Map<string, number>();
    #m = new Map<number, VisualStyleRecord>();
    #i = 1;
    #v = 0;

    register( style: VisualStyleRecord ): number
    {
        const entries = objEntries( style )
            .filter(([ k, v ]) => k !== 'ext' && typeof v === 'string' && v.length > 0 )
            .sort(([ a ], [ b ]) => ( a < b ? -1 : 1 ));

        if( !entries.length ){ return 0 }

        const canonical = fromEntries( entries ) as VisualStyleRecord;
        const key       = JSON.stringify( canonical );
        const existing  = this.#h.get( key );

        if( existing ){ return existing }

        const id = this.#i++;
        this.#h.set( key, id );
        this.#m.set( id, canonical );
        this.#v++;

        return id;
    }

    getStyle( id: number ): VisualStyleRecord | undefined
    {
        if( id === 0 ){ return {} }

        const found = this.#m.get( id );

        return found ? { ...found } : undefined;
    }

    exportStyles(): Record<number, VisualStyleRecord>
    {
        const out: Record<number, VisualStyleRecord> = {};

        for( const [ id, rec ] of this.#m ){ out[ id ] = { ...rec } }

        return out;
    }

    get size(): number
    {
        return this.#m.size;
    }

    get cacheVersion(): number
    {
        return this.#v;
    }

    clear(): void
    {
        this.#h.clear();
        this.#m.clear();
        this.#i = 1;
        this.#v++;
    }
}

function isNonDirectTextTag( tag: string ): boolean
{
    return FORM_VALUE_TAGS.has( tag ) || MEDIA_LEAF_TAGS.has( tag );
}

export function readViewportSize(): { viewportW : number, viewportH : number }
{
    return {
        viewportW : window.innerWidth || document.documentElement?.clientWidth || 1024,
        viewportH : window.innerHeight || document.documentElement?.clientHeight || 768
    };
}

export function readWindowScroll(): { scrollX : number, scrollY : number }
{
    return {
        scrollX : round( window.scrollX || window.pageXOffset || 0 ),
        scrollY : round( window.scrollY || window.pageYOffset || 0 )
    };
}

function createComputedStyleCache(): ( el: Element ) => CSSStyleDeclaration | null
{
    const cache = new Map<Element, CSSStyleDeclaration | null>();

    return ( el: Element ): CSSStyleDeclaration | null => memo( cache, el, () => readComputed( el ));
}

function resolveBaseHref( baseHref?: string | null ): string | null
{
    return baseHref ?? ( typeof document !== 'undefined' ? document.baseURI : null );
}

function ruleListHasPseudo( rules: CSSRuleList, depth = 0 ): boolean
{
    for( const rule of fromIter( rules ))
    {
        const sel = ( rule as CSSStyleRule ).selectorText;

        if( sel )
        {
            // Resets like `*, ::before, ::after { box-sizing }` match pseudo selectors but generate nothing without content
            if( PSEUDO_SELECTOR_RE.test( sel ) && parsePseudoContent(( rule as CSSStyleRule ).style?.content )[ 0 ]){ return true }
        }
        else if( depth < 8 )
        {
            const nested = ( rule as CSSGroupingRule ).cssRules ?? ( rule as CSSImportRule ).styleSheet?.cssRules;

            if( nested && ruleListHasPseudo( nested, depth + 1 )){ return true }
        }
    }

    return false;
}

function sheetHasPseudo( sheet: CSSStyleSheet ): boolean
{
    try
    {
        const rules  = sheet.cssRules;
        const cached = PSEUDO_RULE_CACHE.get( sheet );

        if( cached && cached[ 0 ] === rules.length ){ return cached[ 1 ] }

        const has = ruleListHasPseudo( rules );
        PSEUDO_RULE_CACHE.set( sheet, [ rules.length, has ]);

        return has;
    }
    catch
    {
        // Cross-origin stylesheets are opaque, assume they may generate pseudo-elements
        return true;
    }
}

// Pseudo-elements can only be generated by stylesheet rules, so pages without any need no per-element ::before/::after reads
function hasPseudoRules( root?: Element ): boolean
{
    if( typeof document === 'undefined' ){ return false }

    const rootNode = root?.getRootNode?.() as ( Document | ShadowRoot | undefined );
    const scopes   = rootNode && rootNode !== document ? [ document, rootNode ] : [ document ];

    for( const scope of scopes )
    {
        for( const sheet of [ ...fromIter( scope.styleSheets ?? []), ...( scope.adoptedStyleSheets ?? []) ])
        {
            if( sheetHasPseudo( sheet as CSSStyleSheet )){ return true }
        }
    }

    return false;
}

function resolveScanEnv( options: ScanViewportOptions, root?: Element ): ScanEnv
{
    const vp = readViewportSize();
    const sc = readWindowScroll();

    return [
        options.viewportW ?? vp.viewportW,
        options.viewportH ?? vp.viewportH,
        options.scrollX ?? sc.scrollX,
        options.scrollY ?? sc.scrollY,
        options.viewportMarginPx ?? resolveEffectiveViewportMarginPx( undefined, options.viewportH ?? vp.viewportH ),
        options.maxInlineAssetBytes ?? DEFAULT_MAX_INLINE_ASSET_BYTES,
        options.canvasThrottleMs ?? DEFAULT_CANVAS_THROTTLE_MS,
        options.nowMs ?? Date.now(),
        createComputedStyleCache(),
        hasPseudoRules( root ),
        options.viewportMarginXPx ?? resolveHorizontalViewportMarginPx( options.viewportMarginPx ),
        new Map()
    ];
}

function parseLengthOrPercent( raw: string | undefined, refSize = 0, fallback = 0 ): number
{
    const trimmed = raw?.trim() ?? '';
    const num     = parseFloat( trimmed );

    return !trimmed || Number.isNaN( num ) ? fallback : ( trimmed.endsWith( '%' ) ? ( num * refSize ) / 100 : num );
}

function getElementRect(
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
        const trimmed = val?.trim() ?? '';

        if( !trimmed || trimmed === '0' ){ return 0 }

        const m = /^([+-]?(?:\d+\.?\d*|\.\d+))px$/i.exec( trimmed );

        return m ? parseFloat( m[ 1 ]! ) : 0;
    };

    return mkRect( px( style?.left ), px( style?.top ), px( style?.width ), px( style?.height ));
}

function getRawViewportRect( element: Element, rect = element.getBoundingClientRect()): RawRect
{
    return rect.width > 0 || rect.height > 0 ? rect : getElementRect( element, rect );
}

function parseBorderPixels( width: string, side: string, all: string ): number
{
    return parseFloat( width ) || parseFloat( /(\d+(?:\.\d+)?)px/.exec( side || all )?.[ 1 ] ?? '' ) || 0;
}

function hasOverflowInSet( computed: CSSStyleDeclaration, set: Set<string> ): boolean
{
    return set.has( computed.overflow ) || set.has( computed.overflowX ) || set.has( computed.overflowY );
}

function isNonVisibleOverflow( computed: CSSStyleDeclaration ): boolean
{
    return hasOverflowInSet( computed, NON_VISIBLE_OVERFLOW );
}

function isVisibleComputed( computed: CSSStyleDeclaration | null | undefined ): computed is CSSStyleDeclaration
{
    return Boolean(
        computed &&
        computed.display !== 'none' &&
        computed.visibility !== 'hidden' &&
        computed.visibility !== 'collapse'
    );
}

function isInteractiveElement( element: Element, computed: CSSStyleDeclaration ): boolean
{
    return INTERACTIVE_TAGS.has( tagOf( element )) ||
        computed.cursor === 'pointer' ||
        safeMatches( element, INTERACTIVE_SELECTOR );
}

function hasActiveAnimation( computed: CSSStyleDeclaration ): boolean
{
    return isNonNone(( computed.animationName || computed.getPropertyValue?.( 'animation-name' ) || '' ).trim());
}

function trackDynamicStates( el: Element, computed: CSSStyleDeclaration, anim: Set<Element>, hovered: Set<Element> ): void
{
    if( hasActiveAnimation( computed )){ anim.add( el ) }

    if( safeMatches( el, ':hover' )){ hovered.add( el ) }
}

function readStyleProp( computed: CSSStyleDeclaration, camel: string, kebab: string ): string
{
    const raw = ( computed as unknown as Record<string, string | undefined> )[ camel ] || computed.getPropertyValue?.( kebab ) || '';

    return raw.trim();
}

function readCombinedTransform( computed: CSSStyleDeclaration | null | undefined ): string
{
    if( !computed ){ return 'none' }

    const tr  = readStyleProp( computed, 'translate', 'translate' );
    const rot = readStyleProp( computed, 'rotate', 'rotate' );
    const sc  = readStyleProp( computed, 'scale', 'scale' );
    const tf  = ( computed.transform || '' ).trim();

    if( !isNonNone( tr ) && !isNonNone( rot ) && !isNonNone( sc ))
    {
        return tf || 'none';
    }

    const parts: string[] = [];

    if( isNonNone( tr ))
    {
        const t = tr.split( /\s+/ );
        parts.push(
            t.length === 1
                ? `translateX(${t[ 0 ]})`
                : ( t.length === 2 ? `translate(${t[ 0 ]}, ${t[ 1 ]})` : `translate3d(${t[ 0 ]}, ${t[ 1 ]}, ${t[ 2 ]})` )
        );
    }

    if( isNonNone( rot ))
    {
        const r = rot.split( /\s+/ );
        parts.push(
            r.length === 1
                ? `rotate(${r[ 0 ]})`
                : ( r.length === 2 && /^[xyz]$/i.test( r[ 0 ]! )
                    ? `rotate${r[ 0 ]!.toUpperCase()}(${r[ 1 ]})`
                    : ( r.length >= 4 ? `rotate3d(${r[ 0 ]}, ${r[ 1 ]}, ${r[ 2 ]}, ${r[ 3 ]})` : `rotate(${rot})` ))
        );
    }

    if( isNonNone( sc ))
    {
        const s = sc.split( /\s+/ );
        parts.push(
            s.length === 1
                ? `scale(${s[ 0 ]})`
                : ( s.length === 2 ? `scale(${s[ 0 ]}, ${s[ 1 ]})` : `scale3d(${s[ 0 ]}, ${s[ 1 ]}, ${s[ 2 ]})` )
        );
    }

    if( isNonNone( tf )){ parts.push( tf ) }

    return parts.join( ' ' ) || 'none';
}

function createsFixedContainingBlock( ancStyle: CSSStyleDeclaration ): boolean
{
    if(
        isNonNone( readCombinedTransform( ancStyle )) ||
        isNonNone( readStyleProp( ancStyle, 'filter', 'filter' )) ||
        isNonNone( readStyleProp( ancStyle, 'backdropFilter', 'backdrop-filter' ) || ancStyle.getPropertyValue?.( '-webkit-backdrop-filter' )) ||
        isNonNone( readStyleProp( ancStyle, 'perspective', 'perspective' ))
    )
    {
        return true;
    }

    const contain = readStyleProp( ancStyle, 'contain', 'contain' );

    if( contain && /\b(?:paint|layout|strict|content)\b/i.test( contain )){ return true }

    const containerType = readStyleProp( ancStyle, 'containerType', 'container-type' );

    if( containerType && /\b(?:size|inline-size)\b/i.test( containerType )){ return true }

    const willChange = readStyleProp( ancStyle, 'willChange', 'will-change' );

    return Boolean( willChange && /\b(?:transform|translate|rotate|scale|filter|backdrop-filter|perspective)\b/i.test( willChange ));
}

function establishesPositionedContainingBlock( computed: CSSStyleDeclaration ): boolean
{
    const pos = computed.position;

    return ( Boolean( pos ) && pos !== 'static' ) || createsFixedContainingBlock( computed );
}

function isTrueRootFixed(
    element: Element,
    computed: CSSStyleDeclaration,
    getStyle: ( el: Element ) => CSSStyleDeclaration | null = readComputed
): boolean
{
    if( !isFixedPos( computed )){ return false }

    for( let anc = element.parentElement; anc && anc !== document.documentElement; anc = anc.parentElement )
    {
        const ancStyle = getStyle( anc );

        if( ancStyle && createsFixedContainingBlock( ancStyle ))
        {
            return false;
        }
    }

    return true;
}

function isIgnoredNode( element: Element | null | undefined, ignoreSelector = '' ): boolean
{
    return Boolean(
        element && (
            IGNORED_TAGS.has( tagOf( element )) ||
            safeClosest( element, '[data-replay-ignore]' ) ||
            safeClosest( element, ignoreSelector )
        )
    );
}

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

        const dataUrl = canvas.toDataURL( 'image/png' );

        if( dataUrl.startsWith( 'data:image/' ) && measureUtf8Bytes( dataUrl ) <= maxInlineAssetBytes )
        {
            return dataUrl;
        }
    }
    catch
    {
        return undefined;
    }

    return undefined;
}

function isTransparentColor( value: string | undefined | null ): boolean
{
    return !value || TRANSPARENT_VALUES.has( value.trim().toLowerCase());
}

function formatStrokeTriplet( width?: string, style?: string, color?: string ): string
{
    return ( parseFloat( width || '' ) > 0 ) && Boolean( style ) && style !== 'none' && style !== 'hidden' && !isTransparentColor( color )
        ? `${width} ${style} ${color}`
        : '';
}

function readVisibleBorderSide( computed: CSSStyleDeclaration, side: string ): string
{
    const rec = computed as unknown as Record<string, string>;

    return formatStrokeTriplet( rec[ `border${side}Width` ], rec[ `border${side}Style` ], rec[ `border${side}Color` ]);
}

function extractVisibleOutline( computed: CSSStyleDeclaration ): string | undefined
{
    const triplet = formatStrokeTriplet( computed.outlineWidth, computed.outlineStyle, computed.outlineColor );

    if( triplet ){ return triplet }

    const trimmed = !computed.outlineStyle ? computed.outline?.trim() : '';

    return trimmed && !/\bnone\b|^0(?:px)?\b/i.test( trimmed ) ? trimmed : undefined;
}

export function hasVisualSurface( computed: CSSStyleDeclaration ): boolean
{
    return !isTransparentColor( computed.backgroundColor ) ||
        isNonNone( computed.backgroundImage ) ||
        isNonNone( computed.boxShadow ) ||
        isNonNone( computed.getPropertyValue( 'backdrop-filter' ) || computed.getPropertyValue( '-webkit-backdrop-filter' )) ||
        BORDER_SIDE_NAMES.some(( side ) => Boolean( readVisibleBorderSide( computed, side ))) ||
        extractVisibleOutline( computed ) !== undefined;
}

function hasDirectNonWhitespaceText( element: Element | null ): boolean
{
    if( !element ){ return false }

    for( let n = element.firstChild; n; n = n.nextSibling )
    {
        if( n.nodeType === 3 && /\S/.test( n.textContent ?? '' )){ return true }
    }

    return false;
}

function hasDivergentInlineStyle(
    element: Element,
    parent: Element | null,
    getStyle: ( el: Element ) => CSSStyleDeclaration | null = readComputed
): boolean
{
    const child = parent ? getStyle( element ) : null;
    const base  = child && parent ? getStyle( parent ) : null;

    if( !child || !base ){ return false }

    for( const key of FOLD_STYLE_KEYS )
    {
        if( child[ key ] !== base[ key ]){ return true }
    }

    const childDec = child.textDecorationLine || child.textDecoration || '';
    const baseDec  = base.textDecorationLine || base.textDecoration || '';

    if( isNonNone( childDec ) && childDec !== baseDec ){ return true }

    return !isTransparentColor( child.backgroundColor ) && child.backgroundColor !== base.backgroundColor;
}

function isFoldedInlineChild(
    element: Element,
    opts?: FoldCheckOptions,
    getStyle?: ( el: Element ) => CSSStyleDeclaration | null
): boolean
{
    const parent = element.parentElement;
    const tag    = tagOf( element );

    if(
        !INLINE_PHRASING_TAGS.has( tag ) ||
        ( element as HTMLElement ).hidden ||
        element.firstElementChild ||
        isIgnoredNode( element, opts?.ignoreSelector ) ||
        element.hasAttribute( 'data-replay-mask' ) ||
        safeMatches( element, INTERACTIVE_SELECTOR ) ||
        !hasDirectNonWhitespaceText( parent )
    )
    {
        return false;
    }

    const childStyle = ( getStyle ?? readComputed )( element );

    if( !isVisibleComputed( childStyle ) || ( childStyle.opacity !== '' && parseFloat( childStyle.opacity ) === 0 ))
    {
        return false;
    }

    if( shouldMaskElement( element, opts ) && !( parent && shouldMaskElement( parent, opts ))){ return false }

    return tag === 'br' || !hasDivergentInlineStyle( element, parent, getStyle );
}

function isInlineFlowChild(
    element: Element,
    opts?: FoldCheckOptions,
    getStyle?: ( el: Element ) => CSSStyleDeclaration | null
): boolean
{
    const parent = element.parentElement;
    const style  = parent && !isNonDirectTextTag( tagOf( parent )) && hasDirectNonWhitespaceText( parent )
        && !isIgnoredNode( element, opts?.ignoreSelector ) && !isFoldedInlineChild( element, opts, getStyle )
        ? ( getStyle ?? readComputed )( element )
        : null;

    if( !style ){ return false }

    const pos  = style.position;
    const flt  = style.cssFloat || style.getPropertyValue?.( 'float' ) || '';
    const disp = style.display;
    const tag  = tagOf( element );

    return !( pos && pos !== 'static' && pos !== 'relative' )
        && !( flt && flt !== 'none' )
        && ( disp ? disp.startsWith( 'inline' ) : ( INLINE_PHRASING_TAGS.has( tag ) || DEFAULT_INLINE_TAGS.has( tag )))
        && shouldRetainElement( element, style, opts, getStyle );
}

function getDirectText(
    element: Element,
    opts?: FoldCheckOptions,
    getStyle?: ( el: Element ) => CSSStyleDeclaration | null
): string
{
    let text     = '';
    const foldIn = hasDirectNonWhitespaceText( element );

    for( let n = element.firstChild; n; n = n.nextSibling )
    {
        if( n.nodeType === 3 && n.textContent )
        {
            text += n.textContent.replace( /\s+/g, ' ' );
        }
        else if( foldIn && n.nodeType === 1 )
        {
            const el = n as Element;

            if( isFoldedInlineChild( el, opts, getStyle ))
            {
                text += tagOf( el ) === 'br' ? '\n' : ( n.textContent ?? '' ).replace( /\s+/g, ' ' );
            }
            else if( isInlineFlowChild( el, opts, getStyle ))
            {
                text += INLINE_PLACEHOLDER;
            }
        }
    }

    return text.replace( / {2,}/g, ' ' ).replace( / ?\n ?/g, '\n' ).trim();
}

function readBoxText(
    element: Element,
    tag: string,
    opts?: FoldCheckOptions,
    getStyle?: ( el: Element ) => CSSStyleDeclaration | null
): string
{
    return isNonDirectTextTag( tag ) ? '' : getDirectText( element, opts, getStyle );
}

// Inline children only fold into text that already has a direct non-whitespace node, so emptiness needs no folding
function isVisuallyActive(
    element: Element,
    computed: CSSStyleDeclaration,
    precomputedDirectText?: string,
    _opts?: FoldCheckOptions
): boolean
{
    const tag = tagOf( element );

    return !IGNORED_TAGS.has( tag ) &&
        computed.display !== 'none' &&
        computed.visibility !== 'hidden' &&
        computed.opacity !== '0' &&
        (
            VISUAL_TAGS.has( tag ) ||
            ( precomputedDirectText === undefined ? hasDirectNonWhitespaceText( element ) : precomputedDirectText.length > 0 ) ||
            hasVisualSurface( computed )
        );
}

function isDefaultInheritable( key: InheritableStyleKey, value = '' ): boolean
{
    return !value || ( INHERITABLE_DEFAULTS[ key ]?.includes( value ) ?? false );
}

function readRawInheritedValues( computed: CSSStyleDeclaration ): Partial<Record<InheritableStyleKey, string>>
{
    const out: Partial<Record<InheritableStyleKey, string>> = {};

    for( const key of INH_KEYS )
    {
        if( key !== 'font' && computed[ key ]){ out[ key ] = computed[ key ] }
    }

    return out;
}

function mergeInheritedKeys( base: VisualStyleRecord, override?: VisualStyleRecord ): VisualStyleRecord
{
    const next: VisualStyleRecord = { ...base };

    if( override )
    {
        for( const key of INH_KEYS )
        {
            if( override[ key ]){ next[ key ] = override[ key ] }
        }
    }

    return next;
}

export function extractInheritedStyleFromComputed( computed: CSSStyleDeclaration ): VisualStyleRecord
{
    const record: VisualStyleRecord = {};

    for( const key of INH_KEYS )
    {
        const val = key !== 'font' ? computed[ key ] : '';

        if( val && !isDefaultInheritable( key, val )){ record[ key ] = val }
    }

    return record;
}

function extractRootInheritedStyle(
    root: Element | null | undefined,
    getStyle: ( el: Element ) => CSSStyleDeclaration | null = readComputed
): VisualStyleRecord
{
    if( !root ){ return {} }

    const doc                     = root.ownerDocument;
    const docEl                   = doc?.documentElement ?? null;
    const body                    = doc?.body && doc.body !== docEl ? doc.body : null;
    const tail: Element[]         = [];
    let record: VisualStyleRecord = {};

    for( let cur: Element | null = root.firstElementChild ? root : null; cur && cur !== body && cur !== docEl; cur = cur.parentElement )
    {
        tail.unshift( cur );
    }

    for( const el of [ docEl, body, ...tail ])
    {
        const computed = el ? getStyle( el ) : null;

        if( computed ){ record = mergeInheritedKeys( record, extractInheritedStyleFromComputed( computed )) }
    }

    return record;
}

function doesTagNeedTextStyles( tag: string, hasText: boolean ): boolean
{
    return hasText || FORM_VALUE_TAGS.has( tag ) || /^(?:button|a|label)$/.test( tag );
}

function areInheritableValuesEquivalent(
    key: InheritableStyleKey,
    childVal: string,
    inheritedVal: string | undefined
): boolean
{
    if( inheritedVal === undefined ){ return isDefaultInheritable( key, childVal ) }

    const defs = INHERITABLE_DEFAULTS[ key ];

    return childVal === inheritedVal || Boolean( defs && defs.includes( childVal ) && defs.includes( inheritedVal ));
}

function extractVisualStyle(
    element: Element,
    computed: CSSStyleDeclaration,
    hasText: boolean,
    inheritedContext?: VisualStyleRecord
): VisualStyleRecord
{
    const record: VisualStyleRecord = {};
    const setProp = ( key: NonExtStyleKey, val: string | undefined, def1: string, def2?: string ): void =>
    {
        if( val && val !== def1 && val !== def2 ){ record[ key ] = val }
    };

    if( !isTransparentColor( computed.backgroundColor )){ record.bg = computed.backgroundColor }

    const borders = BORDER_SIDE_NAMES.map(( side ) => readVisibleBorderSide( computed, side ));

    if( borders[ 0 ] && borders.every(( b ) => b === borders[ 0 ]))
    {
        record.border = borders[ 0 ];
    }
    else
    {
        BORDER_SIDE_NAMES.forEach(( side, i ) => setProp( `border${side}` as NonExtStyleKey, borders[ i ], '' ));
    }

    setProp( 'outline', extractVisibleOutline( computed ), '' );

    for( const [ recKey, defVal, cssKey ] of SIMPLE_VISUAL_PROPS )
    {
        setProp( recKey, computed[ ( cssKey ?? recKey ) as keyof CSSStyleDeclaration ] as string, defVal );
    }

    setProp( 'transform', readCombinedTransform( computed ), 'none' );

    if( computed.cursor === 'pointer' ){ record.cursor = 'pointer' }

    const tag = tagOf( element );

    if( doesTagNeedTextStyles( tag, hasText ))
    {
        const rawInherited = readRawInheritedValues( computed );
        const isCtrl       = tag === 'button' || FORM_VALUE_TAGS.has( tag );

        for( const key of INH_KEYS )
        {
            const inheritedVal = isCtrl && /font/i.test( key ) ? undefined : inheritedContext?.[ key ];
            const childVal     = rawInherited[ key ] ?? (
                inheritedVal !== undefined ? INHERITABLE_DEFAULTS[ key ]?.[ 0 ] : undefined
            );

            if( childVal && !areInheritableValuesEquivalent( key, childVal, inheritedVal ))
            {
                record[ key ] = childVal;
            }
        }

        const textDec = computed.textDecorationLine || computed.textDecoration || '';

        if( isNonNone( textDec ) && !textDec.startsWith( 'none ' )){ record.textDecoration = textDec }

        setProp( 'padding', computed.padding, '0px' );

        if( /flex$/.test( computed.display ))
        {
            record.display = computed.display;
            setProp( 'alignItems', computed.alignItems, 'normal' );
            setProp( 'justifyContent', computed.justifyContent, 'normal' );
            setProp( 'gap', computed.gap, 'normal', '0px' );
        }
    }

    if( tag === 'img' ){ setProp( 'objectFit', computed.objectFit, 'fill' ) }

    setProp(
        'backdropFilter',
        computed.backdropFilter || computed.getPropertyValue?.( 'backdrop-filter' ) || computed.getPropertyValue?.( '-webkit-backdrop-filter' ),
        'none'
    );

    if( record.bgImage )
    {
        setProp( 'backgroundSize', computed.backgroundSize, 'auto', 'auto auto' );
        setProp( 'backgroundPosition', computed.backgroundPosition, '0% 0%', '0px 0px' );
        setProp( 'backgroundRepeat', computed.backgroundRepeat, 'repeat', 'repeat repeat' );
    }

    if( record.transform ){ setProp( 'transformOrigin', computed.transformOrigin, '' ) }

    return record;
}

export function resolveLazyEventSelector(
    target: Element | null,
    options?: LazyEventSelectorOptions
): string | undefined
{
    const ok = ( e: Element | null ): e is Element =>
        Boolean( e && ( !options?.root || options.root.contains( e )) && !isIgnoredNode( e, options?.ignoreSelector ));

    if( !ok( target )){ return undefined }

    const closest = safeClosest( target, INTERACTIVE_SELECTOR );
    const el      = ok( closest ) ? closest : target;
    const tag     = tagOf( el );

    if( shouldMaskElement( el, options ) || ( el !== target && shouldMaskElement( target, options )))
    {
        if( tag !== 'input' ){ return tag }

        if( isEverPw( options )){ return 'input[type="password"]' }

        const rawType = readInputType( el );

        return rawType && SAFE_INPUT_TYPES.has( rawType ) ? `input[type="${rawType}"]` : 'input';
    }

    return memo( LAZY_EVENT_SELECTOR_CACHE, el, () =>
    {
        const cls = ( typeof el.className === 'string' ? el.className : ( el.getAttribute( 'class' ) ?? '' )).trim();

        return el.id ? `${tag}#${el.id}` : ( cls ? `${tag}.${cls.split( /\s+/ ).slice( 0, 2 ).join( '.' )}` : tag );
    });
}

const MASKED_VALUE = '••••••••';

// A text run keeps a fixed mask, the same way a form value does, so the recorded string does not reveal the original length
function maskText( value: string ): string
{
    return value.replace( /[^\n\uFFFC]+/g, () => MASKED_VALUE );
}

// A form control keeps its size whatever it holds, so the mask must not reveal the value length
function maskValue( value: string ): string
{
    return value ? MASKED_VALUE : '';
}

// <button> and input[type=submit|button|reset|image] carry labels, not user-entered values, so maskAllInputs leaves them readable
function isActionControl( element: Element, tag: string ): boolean
{
    if( tag === 'button' ){ return true }

    return tag === 'input' && ACTION_INPUT_TYPES.has( readInputType( element, 'text' ));
}

function shouldMaskElement( element: Element, options?: MaskCheckOptions ): boolean
{
    if( isEverPw( options )){ return true }

    const tag = tagOf( element );

    if( tag === 'input' && ( readInputType( element ) === 'password' || ( element as HTMLInputElement ).type === 'password' ))
    {
        if( options?.nodeId !== undefined ){ options.everPasswordNodeIds?.add( options.nodeId ) }

        return true;
    }

    const ac = element.getAttribute( 'autocomplete' ) || ( element as HTMLInputElement ).autocomplete;

    if( ac && ac.trim().toLowerCase().split( /\s+/ ).some(( tok ) => SENSITIVE_AUTOCOMPLETE_TOKENS.has( tok )))
    {
        if( options?.nodeId !== undefined ){ options.everPasswordNodeIds?.add( options.nodeId ) }

        return true;
    }

    if(
        options?.maskAllInputs && !isActionControl( element, tag ) && (
            FORM_VALUE_TAGS.has( tag ) ||
            tag === 'option' ||
            tag === 'optgroup' ||
            ( element as HTMLElement ).isContentEditable === true ||
            element.ownerDocument?.designMode === 'on' ||
            safeClosest( element, 'select' ) !== null ||
            safeClosest( element, '[contenteditable]:not([contenteditable="false"])' ) !== null
        )
    )
    {
        return true;
    }

    return Boolean(
        safeClosest( element, '[data-replay-mask]' ) ||
        safeClosest( element, options?.maskSelector ?? '' )
    );
}

function skipQuoted( input: string, idx: number ): number
{
    for( const q = input[ idx++ ]; idx < input.length && input[ idx ] !== q; idx += input[ idx ] === '\\' ? 2 : 1 ){}

    return idx + 1;
}

function resolveCssVarTokens(
    input: string,
    lookupVar: ( propName: string ) => string,
    depth = 0
): string
{
    if( depth > 8 || !/var\s*\(/i.test( input )){ return input }

    let out = '';

    for( let i = 0; i < input.length; )
    {
        const ch = input[ i ]!;

        if( ch === '"' || ch === '\'' )
        {
            const endIdx = skipQuoted( input, i );
            out += input.slice( i, endIdx );
            i    = endIdx;
        }
        else
        {
            const varMatch = i && /[\w-]/.test( input[ i - 1 ]! ) ? null : /^var\s*\(/i.exec( input.slice( i ));

            if( !varMatch )
            {
                out += ch;
                i++;
            }
            else
            {
                let j        = i + varMatch[ 0 ].length;
                const open   = j;
                let depthCnt = 1;
                let commaIdx = -1;

                for( ; j < input.length && depthCnt; j++ )
                {
                    const jc = input[ j ]!;

                    if( jc === '"' || jc === '\'' ){ j = skipQuoted( input, j ) - 1 }
                    else if( jc === '(' ){ depthCnt++ }
                    else if( jc === ')' ){ depthCnt-- }
                    else if( jc === ',' && depthCnt === 1 && commaIdx < 0 ){ commaIdx = j }
                }

                const prop   = !depthCnt ? input.slice( open, commaIdx < 0 ? j - 1 : commaIdx ).trim() : '';
                const target = prop.startsWith( '--' )
                    ? ( lookupVar( prop ) || ( commaIdx < 0 ? undefined : input.slice( commaIdx + 1, j - 1 ).trim()))
                    : undefined;
                out += target !== undefined ? resolveCssVarTokens( target, lookupVar, depth + 1 ) : input.slice( i, j );
                i    = j;
            }
        }
    }

    return out;
}

function stripCssUrlTokens( cssText: string ): string
{
    let out = '';

    for( let i = 0; i < cssText.length; )
    {
        const ch = cssText[ i ]!;

        if( ch === '"' || ch === '\'' )
        {
            const endIdx = skipQuoted( cssText, i );
            out += cssText.slice( i, endIdx );
            i    = endIdx;

            continue;
        }

        const fnMatch = !( i && /[\w-]/.test( cssText[ i - 1 ]! ))
            ? /^(?:url|(?:-webkit-)?image-set)\s*\(/i.exec( cssText.slice( i ))
            : null;

        if( !fnMatch )
        {
            out += ch;
            i++;

            continue;
        }

        let j     = i + fnMatch[ 0 ].length;
        let depth = 1;

        while( j < cssText.length && depth > 0 )
        {
            const c = cssText[ j ]!;

            if( c === '"' || c === '\'' ){ j = skipQuoted( cssText, j ) }
            else
            {
                if( c === '(' ){ depth++ }
                else if( c === ')' ){ depth-- }

                j++;
            }
        }

        out += 'none';
        i    = j;
    }

    return out;
}

export function serializeSanitizedSvg(
    svgEl: Element,
    maskOpts: MaskCheckOptions,
    ignoreSelector?: string,
    getNodeId?: ( node: Node ) => number
): string
{
    const clone    = svgEl.cloneNode( true ) as Element;
    const getStyle = createComputedStyleCache();

    const lookupVar = ( liveEl: Element, propName: string ): string =>
    {
        const docRoot = liveEl.ownerDocument?.documentElement ?? null;

        for( let curr: Element | null = liveEl; curr; curr = curr === docRoot ? null : ( curr.parentElement ?? docRoot ))
        {
            const val = getStyle( curr )?.getPropertyValue?.( propName )?.trim();

            if( val ){ return val }
        }

        return '';
    };

    const readPaint = ( liveEl: Element, prop: string ): string =>
    {
        const computed = getStyle( liveEl );

        return ( computed?.getPropertyValue?.( prop ) || ( computed as unknown as Record<string, string> | null )?.[ prop ] || '' ).trim();
    };

    // Class / stylesheet driven fill & stroke are lost once the clone leaves the page, so bake computed paint onto unpainted leaf shapes
    const bakePaint = ( liveEl: Element, cloneEl: Element, elMasked: boolean ): void =>
    {
        const inlineStyle = cloneEl.getAttribute( 'style' ) ?? '';

        for( const prop of SVG_PAINT_PROPS )
        {
            if( cloneEl.hasAttribute( prop ) || new RegExp( `(?:^|[;\\s])${prop}\\s*:`, 'i' ).test( inlineStyle )){ continue }

            const val = readPaint( liveEl, prop );

            if( !val || ( prop === 'fill' && /^(?:rgb\(0,\s*0,\s*0\)|#000(?:000)?|black)$/i.test( val ))){ continue }

            if( prop === 'stroke' && val === 'none' ){ continue }

            if( /url\(/i.test( val ) && ( elMasked || !/^url\(\s*['"]?#/i.test( val ))){ continue }

            cloneEl.setAttribute( prop, val );

            if( prop !== 'stroke' ){ continue }

            for( const [ detail, def ] of SVG_STROKE_DETAIL )
            {
                const dval = readPaint( liveEl, detail );

                if( dval && dval !== def && !cloneEl.hasAttribute( detail )){ cloneEl.setAttribute( detail, dval ) }
            }
        }
    };

    const sanitizeNode = ( liveEl: Element, cloneEl: Element, elMasked: boolean, painted = false ): void =>
    {
        const selfPainted = painted ||
            cloneEl.hasAttribute( 'fill' ) ||
            cloneEl.hasAttribute( 'stroke' ) ||
            /(?:^|[;\s])(?:fill|stroke)\s*:/i.test( cloneEl.getAttribute( 'style' ) ?? '' );

        if( !selfPainted && SVG_PAINT_SHAPES.has( tagOf( cloneEl ))){ bakePaint( liveEl, cloneEl, elMasked ) }

        const animAttrTarget = /^(?:animate|set|animatemotion|animatetransform)$/i.test( tagOf( cloneEl ))
            ? ( cloneEl.getAttribute( 'attributeName' ) ?? '' ).trim().toLowerCase()
            : '';

        if( animAttrTarget && ( animAttrTarget.startsWith( 'on' ) || SVG_URL_ATTRS.has( animAttrTarget )))
        {
            cloneEl.remove();

            return;
        }

        for( const { name, value } of fromIter( cloneEl.attributes ))
        {
            const low = name.toLowerCase();
            let val   = /var\s*\(/i.test( value )
                ? resolveCssVarTokens( value, ( prop ) => lookupVar( liveEl, prop ))
                : value;

            const compactVal = val.replace( /[\u0000-\u0020\s]+/g, '' );

            if(
                low.startsWith( 'on' ) ||
                ( elMasked && ( low === 'id' || low === 'class' || low.startsWith( 'data-' ) || MASKED_URL_ATTRS.has( low ))) ||
                (
                    SVG_URL_ATTRS.has( low ) &&
                    /^(?:javascript:|vbscript:|data:(?!image\/(?:png|jpeg|gif|webp);base64,))/i.test( compactVal )
                ) ||
                (
                    SVG_PAINT_URL_ATTRS.has( low ) &&
                    /url\(/i.test( compactVal ) &&
                    ( elMasked || !/^url\(['"]?#/i.test( compactVal ))
                )
            )
            {
                cloneEl.removeAttribute( name );
            }
            else
            {
                if( elMasked && MASKED_TEXT_ATTRS.has( low )){ val = maskText( val ) }
                else if( low === 'style' ){ val = elMasked ? stripCssUrlTokens( val ) : rewriteCssUrls( val ) }

                if( val !== value ){ cloneEl.setAttribute( name, val ) }
            }
        }

        const liveNodes  = liveEl.childNodes;
        const cloneNodes = fromIter( cloneEl.childNodes );

        for( let i = 0; i < cloneNodes.length; i++ )
        {
            const cloneChild = cloneNodes[ i ]!;
            const liveChild  = liveNodes[ i ];
            const nt         = cloneChild.nodeType;

            if( elMasked && nt === 8 ){ cloneChild.remove() }
            else if( elMasked && ( nt === 3 || nt === 4 ) && cloneChild.textContent )
            {
                cloneChild.textContent = maskText( cloneChild.textContent );
            }
            else if( nt === 1 && liveChild )
            {
                const cEl = cloneChild as Element;
                const lEl = liveChild as Element;

                if(
                    /(?:^|:)(?:script|foreignobject)$/i.test( cEl.tagName ) ||
                    lEl.hasAttribute( 'data-replay-ignore' ) ||
                    safeMatches( lEl, ignoreSelector ?? '' )
                )
                {
                    cEl.remove();
                }
                else
                {
                    sanitizeNode(
                        lEl,
                        cEl,
                        elMasked || shouldMaskElement( lEl, { ...maskOpts, nodeId : getNodeId?.( lEl ) }),
                        selfPainted
                    );
                }
            }
        }
    };

    sanitizeNode( svgEl, clone, shouldMaskElement( svgEl, maskOpts ));

    return clone.outerHTML.replace( /<(script|foreignobject)[\s\S]*?(?:<\/\1>|\/>)/gi, '' );
}

function parseTransformMatrix( tf: string, refW: number, refH: number ): Matrix2D
{
    let m: Matrix2D = [ 1, 0, 0, 1, 0, 0 ];

    for( const [ , rawFn = '', rawArgs = '' ] of tf.matchAll( /([a-z0-9]+)\(([^)]*)\)/gi ))
    {
        const fn                   = rawFn.toLowerCase();
        const isX                  = fn.endsWith( 'x' );
        const isY                  = fn.endsWith( 'y' );
        const args                 = rawArgs.trim() ? rawArgs.trim().split( /\s*,\s*|\s+/ ) : [];
        const num                  = ( idx: number, ref = 0, fb = 0 ): number => parseLengthOrPercent( args[ idx ], ref, fb );
        let [ a, b, c, d, tx, ty ] = [ 1, 0, 0, 1, 0, 0 ] as Matrix2D;

        if(( fn === 'matrix' && args.length >= 6 ) || ( fn === 'matrix3d' && args.length >= 16 ))
        {
            [ a, b, c, d, tx, ty ] = ( fn === 'matrix3d' ? [ 0, 1, 4, 5, 12, 13 ] : [ 0, 1, 2, 3, 4, 5 ]).map(( i ) => num( i )) as Matrix2D;
        }
        else if( /^translate(?:3d|[xy])?$/.test( fn ))
        {
            tx = isY ? 0 : num( 0, refW );
            ty = isX ? 0 : num( isY ? 0 : 1, refH );
        }
        else if( /^scale(?:3d|[xy])?$/.test( fn ))
        {
            a = isY ? 1 : num( 0, 0, 1 );
            d = isX ? 1 : num( isY ? 0 : 1, 0, a );
        }
        else if( fn === 'rotate' || fn === 'rotatez' )
        {
            const s  = ( args[ 0 ] ?? '' ).trim().toLowerCase();
            let unit = PI / 180;

            if( s.endsWith( 'rad' )){ unit = 1 }
            else if( s.endsWith( 'turn' )){ unit = PI * 2 }
            else if( s.endsWith( 'grad' )){ unit = PI / 200 }

            const rad = ( parseFloat( s ) || 0 ) * unit;
            a = d = cos( rad );
            b = sin( rad );
            c = -b;
        }

        m = [
            m[ 0 ] * a + m[ 2 ] * b,
            m[ 1 ] * a + m[ 3 ] * b,
            m[ 0 ] * c + m[ 2 ] * d,
            m[ 1 ] * c + m[ 3 ] * d,
            m[ 0 ] * tx + m[ 2 ] * ty + m[ 4 ],
            m[ 1 ] * tx + m[ 3 ] * ty + m[ 5 ]
        ];
    }

    return m;
}

function invertTransformRect(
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

function intersectsLeadBand(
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

/** Per-scan ancestor cache: [ rect when the ancestor is an overflowing scroll container, whether it is position:fixed ] */
export type ScrollerRectCache = Map<Element, [ DOMRect | null, boolean ]>;

/**
 * Lead-band verdict of the nested scroll containers clipping `rect`, or null when none clips it.
 * True when `rect` sits inside the lead band of one that is itself near the window.
 * Stops below <body>: document-level overflow (e.g. body{overflow-x:hidden}) spans the whole page and is covered
 * by the window lead check. Only ancestors that actually overflow count, so clearfix `overflow:auto` wrappers do not.
 */
function nestedScrollerLead(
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

    for( let anc = element.parentElement; anc && anc !== doc.body && anc !== doc.documentElement; anc = anc.parentElement )
    {
        let hit = scrollerRects?.get( anc );

        if( !hit )
        {
            const st = getStyle( anc );
            hit      = [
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

function measureElement(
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

function shouldRetainElement(
    element: Element,
    computed: CSSStyleDeclaration | null,
    opts?: FoldCheckOptions,
    getStyle?: ( el: Element ) => CSSStyleDeclaration | null
): boolean
{
    const tag = tagOf( element );

    if(
        tag === 'html' ||
        tag === 'body' ||
        IGNORED_TAGS.has( tag ) ||
        !isVisibleComputed( computed ) ||
        isFoldedInlineChild( element, opts, getStyle )
    )
    {
        return false;
    }

    const isInter = isInteractiveElement( element, computed );
    const op      = computed.opacity === '' ? 1 : parseFloat( computed.opacity );

    if( op === 0 )
    {
        const transDur = computed.transitionDuration || computed.getPropertyValue?.( 'transition-duration' ) || '';

        return isInter || hasActiveAnimation( computed ) || ( parseFloat( transDur ) > 0 );
    }

    return isVisuallyActive( element, computed ) ||
        isInter ||
        isNonVisibleOverflow( computed ) ||
        ( op > 0 && op < 1 ) ||
        isNonNone( readCombinedTransform( computed ));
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
        for( const ch of parent.children )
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

const ORDER_DOM_STEPS     = 1024;
const FIXED_SELECTOR_CAP  = 24;
const FIXED_RULE_READ_CAP = 32;

// Class and id rules that set position:fixed (or position:absolute when probing static clips). Bare tags are skipped so a gallery of plain divs is not style-read.
function fixedPositionSelectors( includeAbsolute = false ): string[]
{
    if( typeof document === 'undefined' ){ return [] }

    const out: string[] = [];
    const visit = ( rules: CSSRuleList, depth: number ): void =>
    {
        if( depth > 6 || out.length >= FIXED_SELECTOR_CAP ){ return }

        for( const rule of fromIter( rules ))
        {
            if( out.length >= FIXED_SELECTOR_CAP ){ return }

            const style = ( rule as CSSStyleRule ).style;
            const sel   = ( rule as CSSStyleRule ).selectorText;
            const pos   = style ? ( style.position || style.getPropertyValue?.( 'position' )) : '';

            if( sel && ( pos === 'fixed' || ( includeAbsolute && pos === 'absolute' )) && /[.#[]/.test( sel ))
            {
                out.push( sel );
            }
            else if( !sel && depth < 6 )
            {
                const nested = ( rule as CSSGroupingRule ).cssRules ?? ( rule as CSSImportRule ).styleSheet?.cssRules;

                if( nested ){ visit( nested, depth + 1 ) }
            }
        }
    };

    let sheets: StyleSheetList;

    try
    {
        sheets = document.styleSheets;
    }
    catch
    {
        return out;
    }

    for( const sheet of fromIter( sheets ))
    {
        if( out.length >= FIXED_SELECTOR_CAP ){ break }

        try
        {
            const rules = ( sheet as CSSStyleSheet ).cssRules;

            if( rules ){ visit( rules, 0 ) }
        }
        catch
        {
            // Cross-origin stylesheets throw on cssRules
        }
    }

    return out;
}

// overflow does not clip viewport-fixed descendants, so they stay on screen while a clipping ancestor is offscreen or collapsed
// Breadth stays at 64 so an offscreen gallery is not style-read in full. The first-child chain still
// descends, an inline position:fixed is visited wherever it sits, and a class or id rule is matched without reading the gallery.
function probeRootFixed(
    rootEl: Element,
    ignoreSelector: string | undefined,
    getStyle: ( el: Element ) => CSSStyleDeclaration | null,
    onFixed: ( el: Element ) => void,
    includeAbsolute = false
): void
{
    const seen       = new Set<Element>();
    let reads        = 0;
    const escapesClip = ( ch: Element, st: CSSStyleDeclaration ): boolean =>
    {
        if( isTrueRootFixed( ch, st, getStyle )){ return true }

        if( !includeAbsolute || st.position !== 'absolute' ){ return false }

        for( let anc = ch.parentElement; anc && anc !== rootEl; anc = anc.parentElement )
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

        for( const ch of parent.children )
        {
            if( isIgnoredNode( ch, ignoreSelector )){ continue }

            if( siblings >= 64 || ( reads >= 64 && siblings > 0 )){ break }

            siblings += 1;
            reads    += 1;
            const st  = getStyle( ch );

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
        for( const ch of parent.children )
        {
            if( isIgnoredNode( ch, ignoreSelector )){ continue }

            const inlineStyle = 'style' in ch ? ( ch as HTMLElement ).style : null;

            if( inlineStyle?.display === 'none' ){ continue }

            const inline      = inlineStyle?.position ?? '';
            const isInlineEsc = inline === 'fixed' || ( includeAbsolute && inline === 'absolute' );
            let byRule        = false;

            if( !isInlineEsc && hinted < FIXED_RULE_READ_CAP && !seen.has( ch ) && selectors.length > 0 )
            {
                for( const sel of selectors )
                {
                    if( safeMatches( ch, sel ))
                    {
                        byRule = true;

                        break;
                    }
                }
            }

            if(( isInlineEsc || byRule ) && !seen.has( ch ))
            {
                if( byRule ){ hinted += 1 }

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

function applyProjectedBoxCoords(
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

function makePopulatedBox(
    id: number,
    order: number,
    element: Element,
    computed: CSSStyleDeclaration,
    rect: RawRect,
    parentCtx: RetainedParentTuple | null,
    options: ScanViewportOptions,
    getNodeId: (( node: Node ) => number ) | undefined,
    env: ScanEnv,
    fixedOverride?: boolean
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

    if( box.parentId !== undefined && parentCtx !== null && parentCtx[ 1 ] === element.parentElement && isInlineFlowChild( element, options, env[ 8 ]))
    {
        box.inline = true;
    }

    const htmlEl     = element as HTMLElement;
    const maybeMask  = ( text: string ): string => ( masked ? maskText( text ) : text );
    const elScrollL  = round( htmlEl.scrollLeft || 0 );
    const elScrollT  = round( htmlEl.scrollTop || 0 );
    const clip       = isNonVisibleOverflow( computed );
    const directText = readBoxText( element, tag, options, env[ 8 ]);

    if( isInteractiveElement( element, computed )){ box.interactive = true }

    if( clip ){ box.clip = true }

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
            ? ( ctrl.selectedOptions?.[ 0 ]?.text ?? ctrl.options?.[ ctrl.selectedIndex ]?.text ?? ctrl.value ?? '' )
            : ( ctrl.value || ( tag === 'textarea' ? ( element.textContent ?? '' ) : '' ));

        if( rawVal ){ box.value = masked ? maskValue( rawVal ) : rawVal }

        if(( type === 'checkbox' || type === 'radio' ) && !masked ){ box.checked = Boolean( ctrl.checked ) }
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
            box.placeholderLabel = ( tag === 'img' && ( element as HTMLImageElement ).alt?.trim()) ||
                `${tag.toUpperCase()} ${box.w}×${box.h}`;

            if( tag === 'img' )
            {
                const imgEl   = element as HTMLImageElement;
                const inlined = options.inlineSmallAssets && imgEl.complete && imgEl.naturalWidth > 0 && imgEl.naturalHeight > 0
                    ? captureCanvasPngDataUrl(
                        objAssign( document.createElement( 'canvas' ), {
                            width  : imgEl.naturalWidth,
                            height : imgEl.naturalHeight
                        }),
                        env[ 5 ],
                        imgEl
                    )
                    : undefined;

                const pic   = imgEl.parentElement;
                const srcEl = pic && tagOf( pic ) === 'picture'
                    ? fromIter( pic.children ).find(( c ) => tagOf( c ) === 'source' && c.hasAttribute( 'srcset' ))
                    : undefined;
                const srcset = srcEl?.getAttribute( 'srcset' ) || imgEl.getAttribute( 'srcset' );
                const raw    = imgEl.currentSrc ||
                    imgEl.getAttribute( 'src' ) ||
                    imgEl.src ||
                    ( srcset?.split( ',' )[ 0 ]?.trim().split( /\s+/ )[ 0 ] ?? '' );
                const finalSrc = inlined ?? ( raw ? resolveAssetUrl( raw, resolveBaseHref( options.baseHref )) : '' );

                if( finalSrc ){ box.src = finalSrc }
            }
            else if( tag === 'canvas' && options.captureCanvas )
            {
                const canvasEl = element as HTMLCanvasElement;
                const byId     = options.canvasDataUrlByNodeId;
                const lastAt   = options.canvasLastCaptureByNodeId?.get( id );
                let url        : string | undefined;

                if( lastAt !== undefined && env[ 7 ] - lastAt < env[ 6 ])
                {
                    url = byId?.get( id ) ?? DEFAULT_CANVAS_DATA_CACHE.get( canvasEl );
                }
                else
                {
                    options.canvasLastCaptureByNodeId?.set( id, env[ 7 ]);
                    url = captureCanvasPngDataUrl( canvasEl, env[ 5 ]);

                    if( url )
                    {
                        byId?.set( id, url );
                        DEFAULT_CANVAS_DATA_CACHE.set( canvasEl, url );
                    }
                    else
                    {
                        byId?.delete( id );
                        DEFAULT_CANVAS_DATA_CACHE.delete( canvasEl );
                    }
                }

                if( url ){ box.src = url }
            }
        }
    }

    return [ box, masked ];
}

type PseudoSpec
    = [ string, VisualBox, CSSStyleDeclaration ];

function unescapeCssString( raw: string ): string
{
    return raw.replace( /\\([0-9a-fA-F]{1,6})\s?|\\(\r\n|[\n\r\f])|\\([\s\S])/g, ( _m, hex?: string, nl?: string, ch?: string ): string =>
    {
        if( nl ){ return '' }

        const cp = hex ? parseInt( hex, 16 ) : 0;

        return hex ? ( !cp || cp > 0x10FFFF || ( cp >= 0xD800 && cp <= 0xDFFF ) ? '\uFFFD' : String.fromCodePoint( cp )) : ( ch ?? '' );
    });
}

function parsePseudoContent( raw: string | undefined ): [ boolean, string, boolean ]
{
    const content = raw?.trim() ?? '';

    if( !content || content === 'none' || content === 'normal' ){ return [ false, '', false ] }

    let text = '';

    for( const m of content.matchAll( CSS_STRING_RE )){ text += unescapeCssString( m[ 1 ] ?? m[ 2 ] ?? '' ) }

    return [ true, text, CSS_PAINT_FN_RE.test( content.replace( CSS_STRING_RE, '' )) ];
}

function readPseudoComputed( element: Element, selector: string ): CSSStyleDeclaration | null
{
    try
    {
        return window.getComputedStyle( element, selector ) ?? null;
    }
    catch
    {
        return null;
    }
}

function readPseudoBoxes(
    element: Element,
    hostBox: VisualBox,
    hostComputed: CSSStyleDeclaration,
    masked: boolean,
    alloc: ( which: string ) => number
): PseudoSpec[]
{
    const tag = tagOf( element );
    const out: PseudoSpec[] = [];

    if( SCAN_LEAF_TAGS.has( tag ) || FORM_VALUE_TAGS.has( tag ) || tag === 'br' ){ return out }

    const len     = ( v: string | undefined ): number => parseLengthOrPercent( v, 0, 0 );
    const hostBL  = parseBorderPixels( hostComputed.borderLeftWidth, hostComputed.borderLeft, hostComputed.border );
    const hostBR  = parseBorderPixels( hostComputed.borderRightWidth, hostComputed.borderRight, hostComputed.border );
    const hostBT  = parseBorderPixels( hostComputed.borderTopWidth, hostComputed.borderTop, hostComputed.border );
    const hostBB  = parseBorderPixels( hostComputed.borderBottomWidth, hostComputed.borderBottom, hostComputed.border );
    const hostPL  = len( hostComputed.paddingLeft );
    const hostPR  = len( hostComputed.paddingRight );
    const hostPT  = len( hostComputed.paddingTop );
    const hostPB  = len( hostComputed.paddingBottom );
    const areaW   = max( 0, hostBox.w - hostBL - hostBR );
    const areaH   = max( 0, hostBox.h - hostBT - hostBB );

    for( const which of PSEUDO_KINDS )
    {
        if( which === 'marker' && !PSEUDO_LIST_TAGS.has( tag )){ continue }

        const pc = readPseudoComputed( element, `::${which}` );

        if( !pc ){ continue }

        const [ generated, rawText, hasUrl ] = parsePseudoContent( pc.content );

        if( !generated || !isVisibleComputed( pc ) || pc.opacity === '0' ){ continue }

        const hasText   = /\S/.test( rawText ) && !isTransparentColor( pc.color );
        const text      = masked ? maskText( rawText ) : rawText;
        const borderBox = pc.boxSizing === 'border-box';
        const fontSize  = parseFloat( pc.fontSize ) || 16;
        const lineH     = parseFloat( pc.lineHeight ) || fontSize * 1.2;
        const lines     = text.split( '\n' );
        const padL      = len( pc.paddingLeft );
        const padR      = len( pc.paddingRight );
        const padT      = len( pc.paddingTop );
        const padB      = len( pc.paddingBottom );
        const extraW    = padL + padR + parseBorderPixels( pc.borderLeftWidth, pc.borderLeft, pc.border )
            + parseBorderPixels( pc.borderRightWidth, pc.borderRight, pc.border );
        const extraH    = padT + padB + parseBorderPixels( pc.borderTopWidth, pc.borderTop, pc.border )
            + parseBorderPixels( pc.borderBottomWidth, pc.borderBottom, pc.border );
        const mL        = len( pc.marginLeft );
        const mR        = len( pc.marginRight );
        const mT        = len( pc.marginTop );
        const mB        = len( pc.marginBottom );
        const abs       = pc.position === 'absolute' || pc.position === 'fixed';
        const block     = abs || PSEUDO_BLOCK_DISPLAY.has( pc.display );
        const rawW      = parseLengthOrPercent( pc.width, areaW, NaN );
        const rawH      = parseLengthOrPercent( pc.height, areaH, NaN );
        let w           = rawW;
        let h           = rawH;

        if( Number.isNaN( w ))
        {
            w = hasText ? max( ...lines.map(( l ) => l.length )) * fontSize * 0.55 + extraW : ( block && !abs ? max( 0, areaW - mL - mR ) : extraW );
        }
        else if( !borderBox ){ w += extraW }

        if( Number.isNaN( h ))
        {
            h = hasText ? lines.length * lineH + extraH : extraH;
        }
        else if( !borderBox ){ h += extraH }

        w = max( 0, w );
        h = max( 0, h );

        if( !( w > 0 && h > 0 ) || !( hasText || hasVisualSurface( pc ) || hasUrl )){ continue }

        const left   = parseLengthOrPercent( pc.left, areaW, NaN );
        const right  = parseLengthOrPercent( pc.right, areaW, NaN );
        const top    = parseLengthOrPercent( pc.top, areaH, NaN );
        const bottom = parseLengthOrPercent( pc.bottom, areaH, NaN );
        let x        : number;
        let y        : number;

        if( which === 'marker' )
        {
            x = -w;
            y = hostPT + mT;
        }
        else if( abs )
        {
            x = !Number.isNaN( left ) ? left + mL : ( !Number.isNaN( right ) ? areaW - right - mR - w : hostPL + mL );
            y = !Number.isNaN( top ) ? top + mT : ( !Number.isNaN( bottom ) ? areaH - bottom - mB - h : hostPT + mT );
        }
        else if( which === 'after' && block )
        {
            x = hostPL + mL;
            y = max( hostPT, areaH - hostPB - h - mB );
        }
        else if( which === 'after' )
        {
            x = max( hostPL + mL, areaW - hostPR - w - mR );
            y = hostPT + mT;
        }
        else
        {
            x = hostPL + mL;
            y = hostPT + mT;
        }

        const box: VisualBox =
        {
            id       : alloc( which ),
            tag      : 'span',
            x        : round( x ),
            y        : round( y ),
            w        : round( w ),
            h        : round( h ),
            styleId  : 0,
            order    : 0,
            parentId : hostBox.id
        };

        if( hasText ){ box.text = text }

        if( isNonVisibleOverflow( pc )){ box.clip = true }

        out.push([ which, box, pc ]);
    }

    return out;
}

function registerPseudoBoxStyle(
    box: VisualBox,
    pseudoComputed: CSSStyleDeclaration,
    masked: boolean,
    activeInherited: VisualStyleRecord,
    options: ScanViewportOptions
): void
{
    box.styleId = registerStyledElement( PSEUDO_STANDIN, pseudoComputed, Boolean( box.text ), masked, activeInherited, options )[ 0 ];
}

function allocPseudoBoxId( context: IncrementalScanContext, hostId: number, which: string ): number
{
    const key = `${hostId}:${which}`;
    let id    = context.pseudoIdByKey.get( key );

    if( id === undefined )
    {
        const { options } = context;

        if( options.allocPseudoId ){ id = options.allocPseudoId( hostId, which ) }
        else if( options.getNodeId ){ id = options.getNodeId( document.createTextNode( '' )) }
        else
        {
            id = context.nextLocalId++;

            while( context.elementById.has( id ) || context.boxById.has( id )){ id = context.nextLocalId++ }
        }

        context.nextLocalId = max( context.nextLocalId, id + 1 );
        context.pseudoIdByKey.set( key, id );
        context.pseudoHostById.set( id, hostId );
    }

    return id;
}

export function getPseudoBoxIds( context: IncrementalScanContext, hostId: number ): number[]
{
    const ids: number[] = [];

    for( const which of PSEUDO_KINDS )
    {
        const id = context.pseudoIdByKey.get( `${hostId}:${which}` );

        if( id !== undefined ){ ids.push( id ) }
    }

    return ids;
}

// Scales accumulate along the retained parent chain because the player nests child boxes inside every scaled ancestor box
function buildParentContextFromMetrics(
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
    const border = ( k: 'Left' | 'Top' ): number =>
        computed ? parseBorderPixels( computed[ `border${k}Width` ], computed[ `border${k}` ], computed.border ) : 0;
    const base   = isNonNone( readCombinedTransform( computed )) ? getRawViewportRect( element, domRect ) : untf;

    return [
        boxId,
        element,
        base.left + border( 'Left' ) * sx,
        base.top + border( 'Top' ) * sy,
        round( htmlEl.scrollLeft || 0 ),
        round( htmlEl.scrollTop || 0 ),
        sx,
        sy
    ];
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

    if( refBox.parentId !== undefined )
    {
        if( parentElement )
        {
            let ancSx = 1;
            let ancSy = 1;

            for( let anc = parentElement.parentElement; anc && anc !== parentElement.ownerDocument.body; anc = anc.parentElement )
            {
                const [ a, b, c, d ] = parseTransformMatrix( readCombinedTransform( getStyle( anc )), 0, 0 );
                ancSx               *= hypot( a, b ) || 1;
                ancSy               *= hypot( c, d ) || 1;
            }

            const pComp     = getStyle( parentElement );
            const pDomRect  = parentElement.getBoundingClientRect();
            const parentCtx = buildParentContextFromMetrics(
                refBox.parentId,
                parentElement,
                pComp,
                pDomRect,
                toUntf( parentElement, pComp, pDomRect ),
                ancSx,
                ancSy
            );
            applyProjectedBoxCoords( projected, element, computed, untf, parentCtx, [ 0, 0, 0, 0, 0, 0, 0, 0, getStyle, false, 0, new Map() ]);
        }
    }
    else
    {
        const sc = !refBox.fixed && hasBcr ? readWindowScroll() : { scrollX : 0, scrollY : 0 };
        applyProjectedBoxCoords(
            projected,
            element,
            computed,
            untf,
            null,
            [ 0, 0, sc.scrollX, sc.scrollY, 0, 0, 0, 0, getStyle, false, 0, new Map() ],
            Boolean( refBox.fixed )
        );
    }

    return { x : projected.x, y : projected.y, w : projected.w, h : projected.h };
}

function registerStyledElement(
    element: Element,
    computed: CSSStyleDeclaration,
    hasText: boolean,
    masked: boolean,
    activeInherited: VisualStyleRecord,
    options: ScanViewportOptions,
    adoptedStyle?: VisualStyleRecord
): [ number, VisualStyleRecord ]
{
    const styleRecord = extractVisualStyle( element, computed, hasText, activeInherited );

    if( adoptedStyle && !doesTagNeedTextStyles( tagOf( element ), hasText ))
    {
        for( const key of INH_KEYS )
        {
            const val = adoptedStyle[ key ];

            if( val && !areInheritableValuesEquivalent( key, val, activeInherited[ key ]))
            {
                styleRecord[ key ] = val;
            }
        }
    }

    if( styleRecord.bgImage )
    {
        if( masked ){ delete styleRecord.bgImage }
        else { styleRecord.bgImage = rewriteCssUrls( styleRecord.bgImage, resolveBaseHref( options.baseHref )) }
    }

    return [ options.styleRegistry.register( styleRecord ), styleRecord ];
}

function assignBoxStyleAndInherited(
    box: VisualBox,
    element: Element,
    computed: CSSStyleDeclaration,
    masked: boolean,
    activeInherited: VisualStyleRecord,
    options: ScanViewportOptions,
    adoptedStyle?: VisualStyleRecord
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

    const [ styleId, styleRecord ] = registerStyledElement(
        element,
        computed,
        Boolean( box.text ),
        masked,
        activeInherited,
        options,
        adoptedStyle
    );
    box.styleId = styleId;

    return mergeInheritedKeys( activeInherited, styleRecord );
}

type TrackedBoxMap     = Map<number, VisualBox> & { r : ( id: number, nextParentId: number | null ) => void };
type TrackedElementMap = Map<number, Element> & { u : Set<number> };

export function createIncrementalScanContext(
    root: HTMLElement,
    options: ScanViewportOptions
): IncrementalScanContext
{
    const retainedChildIdsByParentId = new Map<number | null, Set<number>>();
    const idByElement                = new WeakMap<Element, number>();
    const parentById                 = new Map<number, number | null>();
    const unboxed                    = new Set<number>();
    const boxById     = new Map<number, VisualBox>() as TrackedBoxMap;
    const elementById = new Map<number, Element>() as TrackedElementMap;
    const mp          = Map.prototype;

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
        let nextSet = retainedChildIdsByParentId.get( nextParentId );

        if( !nextSet )
        {
            nextSet = new Set<number>();
            retainedChildIdsByParentId.set( nextParentId, nextSet );
        }

        nextSet.add( id );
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
            let id   = el ? context.idByElement.get( el ) : undefined;

            if( id === undefined )
            {
                const rawGetId = context.options.getNodeId;
                id             = rawGetId ? rawGetId( node ) : context.nextLocalId++;

                while( !rawGetId && ( context.elementById.has( id ) || context.boxById.has( id )))
                {
                    id = context.nextLocalId++;
                }

                if( el )
                {
                    context.idByElement.set( el, id );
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

function getRetainedBox( element: Element, context: IncrementalScanContext ): VisualBox | undefined
{
    const id = context.idByElement.get( element );

    return id !== undefined ? context.boxById.get( id ) : undefined;
}

function findNearestRetainedAncestor( element: Element, context: IncrementalScanContext ): Element | null
{
    for( let anc = element.parentElement; anc && context.root.contains( anc ); anc = anc.parentElement )
    {
        if( getRetainedBox( anc, context )){ return anc }

        if( anc === context.root ){ break }
    }

    return null;
}

function isDisplayNoneSubtree( el: Element, context: IncrementalScanContext ): boolean
{
    if( !context.hiddenSubtreeElements.has( el )){ return false }

    const computed = readComputed( el );

    return !computed || computed.display === 'none';
}

function computeIncrementalBoxOrder(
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
    if( !containerEl.firstElementChild || SCAN_LEAF_TAGS.has( tagOf( containerEl ))){ return [] }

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

        for( const ch of curr.children )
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

                        if( candEl && containerEl.contains( candEl )){ matched.push( cid ) }
                    }
                }

                return matched;
            }

            const cid = idByElement.get( ch );

            if( cid !== undefined && cid !== excludeId && boxById.has( cid ))
            {
                found.push( cid );
            }
            else if( ch.firstElementChild && !SCAN_LEAF_TAGS.has( tagOf( ch )))
            {
                queue.push( ch );
            }
        }
    }

    return found;
}

function sweepSubtreeBoxes( subtreeRoot: Element, context: IncrementalScanContext, caches: SliceCaches, keepFixed = false ): void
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

    if( !subtreeRoot.firstElementChild ){ return }

    // Root-level fixed boxes are indexed under the null parent, outside the retained-children chain walked above
    for( const fid of keepFixed ? [] : retainedChildIdsByParentId.get( null ) ?? [])
    {
        const fEl = boxById.get( fid )?.fixed && elementById.get( fid );

        if( fEl && subtreeRoot.contains( fEl )){ removeSubtreeById( fid ) }
    }

    for( const el of hiddenSubtreeElements )
    {
        if( subtreeRoot.contains( el )){ hiddenSubtreeElements.delete( el ) }
    }

    for( const el of pendingExpandElements )
    {
        if( subtreeRoot.contains( el )){ pendingExpandElements.delete( el ) }
    }

    const unboxed = ( elementById as TrackedElementMap ).u;

    if( unboxed && unboxed.size > 0 )
    {
        for( const uid of fromIter( unboxed ))
        {
            const uEl = elementById.get( uid );

            if( uEl && ( uEl === subtreeRoot || subtreeRoot.contains( uEl )))
            {
                removeBoxFromContext( uid, context, caches );
            }
        }
    }

    if( wasSelfRetained || boxById.size === 0 ){ return }

    if( subtreeRoot.isConnected && root.contains( subtreeRoot ))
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
            if( knownEl === subtreeRoot || subtreeRoot.contains( knownEl )){ removeSubtreeById( knownId ) }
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

function ensureContextRootStyle(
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

function syncPseudoBoxes(
    element: Element,
    hostBox: VisualBox,
    hostComputed: CSSStyleDeclaration,
    masked: boolean,
    activeInherited: VisualStyleRecord,
    context: IncrementalScanContext,
    caches: SliceCaches
): void
{
    const [ , , , upserts, removed ] = caches;
    const { boxById, retainedChildIdsByParentId, pseudoHostById } = context;
    const specs = caches[ 0 ][ 9 ]
        ? readPseudoBoxes( element, hostBox, hostComputed, masked, ( which ) => allocPseudoBoxId( context, hostBox.id, which ))
        : [];
    const kept  = new Set<number>();
    let deepest = hostBox.order;

    if( specs.some(( spec ) => spec[ 0 ] === 'after' ))
    {
        const stack = fromIter( retainedChildIdsByParentId.get( hostBox.id ) ?? []);

        for( let n = 0; stack.length > 0 && n < 256; n++ )
        {
            const cid = stack.pop()!;

            if( pseudoHostById.has( cid )){ continue }

            deepest = max( deepest, boxById.get( cid )?.order ?? deepest );

            for( const gid of retainedChildIdsByParentId.get( cid ) ?? []){ stack.push( gid ) }
        }
    }

    for( const [ which, box, pc ] of specs )
    {
        box.order = which === 'after' ? deepest + 1e-6 : hostBox.order + 1e-7;
        registerPseudoBoxStyle( box, pc, masked, activeInherited, context.options );
        kept.add( box.id );
        boxById.set( box.id, { ...box });
        removed.delete( box.id );
        upserts.set( box.id, { ...box });
    }

    for( const pid of getPseudoBoxIds( context, hostBox.id ))
    {
        if( !kept.has( pid ) && boxById.delete( pid ))
        {
            upserts.delete( pid );
            removed.add( pid );
        }
    }
}

function evaluateIncrementalElement(
    element: Element,
    context: IncrementalScanContext,
    caches: SliceCaches,
    onDiscoverChild: ( child: Element ) => void,
    tryConsumeReparentBudget: () => boolean = () => true,
    onDeferReparent: ( child: Element ) => void = onDiscoverChild
): void
{
    const [ env, rects, parents, upserts, removed, anim, hovered ] = caches;
    const getStyle = env[ 8 ];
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

    if( !element.isConnected || !root.contains( element ) || isIgnoredNode( element, options.ignoreSelector ))
    {
        sweepSubtreeBoxes( element, context, caches );

        return;
    }

    const enclosingSelect = element.parentElement ? safeClosest( element.parentElement, 'select' ) : null;

    if( enclosingSelect && root.contains( enclosingSelect ))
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
        const gp = findNearestRetainedAncestor( p, context );
        const gc = gp ? getParentCtx( gp ) : null;

        return buildParentContextFromMetrics( getNodeId( p ), p, getStyle( p ), getDomRect( p ), undefined, gc?.[ 6 ], gc?.[ 7 ]);
    });

    const commitUpsert = ( box: VisualBox, el: Element, parentEl: Element | null ): void =>
    {
        retainedParentByElement.set( el, parentEl );
        boxById.set( box.id, { ...box });
        elementById.set( box.id, el );
        removed.delete( box.id );
        upserts.set( box.id, { ...box });
    };

    const computed = getStyle( element );

    if( !computed || computed.display === 'none' || hasDisplayNoneAncestor( element, getStyle ))
    {
        options.onStickyElement?.( element, false );
        sweepSubtreeBoxes( element, context, caches );

        if( computed && computed.display === 'none' ){ hiddenSubtreeElements.add( element ) }

        return;
    }

    options.onStickyElement?.( element, isStickyPos( computed ));

    // visibility:hidden|collapse hides only the element itself, descendants may re-enable visibility (same as the full scan)
    const selfHidden = !isVisibleComputed( computed );

    if( !selfHidden ){ trackDynamicStates( element, computed, anim, hovered ) }

    const forceNestedExpand = hiddenSubtreeElements.delete( element ) || pendingExpandElements.delete( element );
    const wasNeverVisited   = !visitedElements.has( element );
    visitedElements.add( element );

    const tag         = tagOf( element );
    const isMediaLeaf = MEDIA_LEAF_TAGS.has( tag );
    const isScanLeaf  = SCAN_LEAF_TAGS.has( tag );

    const expandChildrenIfNeeded = ( newlyRetained = false ): void =>
    {
        if( isScanLeaf || ( !wasNeverVisited && !forceNestedExpand && !newlyRetained )){ return }

        for( const child of element.children )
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

            if( !curr.isConnected || !root.contains( curr ))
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
                reparentRetainedChildIds( fromIter( context.retainedChildIdsByParentId.get( childId ) ?? []), curr );
            }
        }
    };

    const id               = getNodeId( element );
    const retainedParentEl = findNearestRetainedAncestor( element, context );
    const unretainCurrent  = (): void =>
    {
        const directChildIds = fromIter( context.retainedChildIdsByParentId.get( id ) ?? []);
        removeBoxFromContext( id, context, caches );
        reparentRetainedChildIds( directChildIds, retainedParentEl );
    };

    if( selfHidden )
    {
        if( boxById.has( id ) || elementById.has( id )){ unretainCurrent() }

        retainedParentByElement.set( element, retainedParentEl );
        hiddenSubtreeElements.add( element );

        if( !isScanLeaf )
        {
            for( const child of element.children )
            {
                if( !isIgnoredNode( child, options.ignoreSelector )){ onDiscoverChild( child ) }
            }
        }

        return;
    }

    const domRect                          = getDomRect( element );
    const [ untransformed, inVp, hasArea ] = measureElement( element, computed, env, domRect );

    if( !hasArea )
    {
        if( inVp && !isMediaLeaf ){ options.onElementHydrated?.( element ) }

        const clips = isNonVisibleOverflow( computed );

        if( boxById.has( id ))
        {
            if( clips ){ sweepSubtreeBoxes( element, context, caches, true ) }
            else { unretainCurrent() }
        }

        if( clips )
        {
            if( element.firstElementChild && !isScanLeaf )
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

    options.onElementHydrated?.( element );

    const existingBox = boxById.get( id );
    let retain        = shouldRetainElement( element, computed, options, getStyle )
        || Boolean( existingBox && existingBox.hoverStyleId !== undefined && safeMatches( element, ':hover' ));

    if( !retain && (( !retainedParentEl && isFixedPos( computed )) || isStickyPos( computed )) && element.firstElementChild )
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

        if(( existingBox?.inline || isFoldedInlineChild( element, options, getStyle )) && element.parentElement )
        {
            onDiscoverChild( element.parentElement );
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
        env
    );

    if( existingBox?.hoverStyleId !== undefined ){ box.hoverStyleId = existingBox.hoverStyleId }

    const activeInherited = ( parentCtx ? inheritedByBoxId.get( parentCtx[ 0 ]) : undefined ) ?? context.rootStyle;
    const prevAdopted     = options.inheritedCache?.get( id ) ?? inheritedByBoxId.get( id );
    const effectiveInherited = assignBoxStyleAndInherited( box, element, computed, masked, activeInherited, options, prevAdopted );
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
        if(( box.inline || INLINE_PHRASING_TAGS.has( tagOf( element ))) && element.parentElement && hasDirectNonWhitespaceText( element.parentElement ))
        {
            onDiscoverChild( element.parentElement );
        }
    }
    else if( Boolean( existingBox.inline ) !== Boolean( box.inline ) && element.parentElement )
    {
        onDiscoverChild( element.parentElement );
    }

    expandChildrenIfNeeded( !existingBox );
}

export function eachRunningTransitionKeyframes(
    el: Element,
    cb: ( first: Record<string, unknown>, last: Record<string, unknown> ) => void
): void
{
    try
    {
        for( const anim of ( el as Element & { getAnimations? : () => Animation[] }).getAnimations?.() ?? [])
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

const HOVER_BOX_FOUR_GROUPS: ReadonlyArray<readonly [ string, readonly [ string, string, string, string ] ]> =
[
    [ 'borderRadius', [ 'borderTopLeftRadius', 'borderTopRightRadius', 'borderBottomRightRadius', 'borderBottomLeftRadius' ] ],
    [ 'padding', [ 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft' ] ]
];

function synthesizeHoverShorthands( computed: CSSStyleDeclaration, overrides: Record<string, unknown> ): void
{
    const base = computed as unknown as Record<string, string | undefined>;
    const pick = ( k: string ): string =>
    {
        const ov = overrides[ k ];

        return typeof ov === 'string' && ov ? ov : ( base[ k ] ?? '0px' );
    };

    for( const [ shorthand, keys ] of HOVER_BOX_FOUR_GROUPS )
    {
        if( typeof overrides[ shorthand ] !== 'string' && keys.some(( k ) => typeof overrides[ k ] === 'string' && Boolean( overrides[ k ])))
        {
            const vals            = keys.map( pick );
            overrides[ shorthand ] = vals.every(( v ) => v === vals[ 0 ]) ? vals[ 0 ]! : vals.join( ' ' );
        }
    }

    if(
        typeof overrides.backgroundPosition !== 'string' &&
        ( typeof overrides.backgroundPositionX === 'string' || typeof overrides.backgroundPositionY === 'string' )
    )
    {
        const px = typeof overrides.backgroundPositionX === 'string' && overrides.backgroundPositionX
            ? overrides.backgroundPositionX
            : ( base.backgroundPositionX || '0%' );
        const py = typeof overrides.backgroundPositionY === 'string' && overrides.backgroundPositionY
            ? overrides.backgroundPositionY
            : ( base.backgroundPositionY || '0%' );
        overrides.backgroundPosition = `${px} ${py}`;
    }
}

export function sampleElementHoverStyle( element: Element, context: IncrementalScanContext ): number
{
    if( !element.isConnected || !context.root.contains( element )){ return 0 }

    const computed = readComputed( element );

    if( !computed ){ return 0 }

    void computed.backgroundColor;

    const overrides: Record<string, unknown> = {};

    eachRunningTransitionKeyframes( element, ( _f, last ) => objAssign( overrides, last ));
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

            return typeof val === 'function' ? ( val as ( ...args: unknown[]) => unknown ).bind( t ) : val;
        }
    });

    ensureContextRootStyle( context );

    const id              = context.getNodeId( element );
    const retainedParent  = context.retainedParentByElement.get( element ) ?? findNearestRetainedAncestor( element, context );
    const parentId        = retainedParent ? context.idByElement.get( retainedParent ) : undefined;
    const activeInherited = ( parentId !== undefined ? context.inheritedByBoxId.get( parentId ) : undefined ) ?? context.rootStyle;

    return registerStyledElement(
        element,
        effectiveComputed,
        readBoxText( element, tagOf( element ), context.options ).length > 0,
        shouldMaskElement( element, { ...context.options, nodeId : id }),
        activeInherited,
        context.options,
        context.options.inheritedCache?.get( id ) ?? context.inheritedByBoxId.get( id )
    )[ 0 ];
}

export function scanMicroCheckpoint(
    targets: Iterable<Element>,
    context: IncrementalScanContext,
    maxNodes = DEFAULT_MICRO_CHECKPOINT_MAX_NODES
): IncrementalScanResult
{
    if( maxNodes <= 0 ){ return finalizeSliceResult( context ) }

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

        if( !rawTarget.isConnected || !root.contains( rawTarget ))
        {
            queued.add( rawTarget );

            continue;
        }

        const enclosingSelect = rawTarget.parentElement ? safeClosest( rawTarget.parentElement, 'select' ) : null;
        const target          = enclosingSelect && root.contains( enclosingSelect ) ? enclosingSelect : rawTarget;
        const closest         = safeClosest( target, INTERACTIVE_SELECTOR );
        const anchor          = closest && root.contains( closest ) ? closest : target;
        anchorList.push( anchor );

        const ancs: Element[] = [];

        for(
            let anc = anchor.parentElement;
            anc && anc !== root && root.contains( anc ) && !getRetainedBox( anc, context );
            anc = anc.parentElement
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
            for( const c of anchor.children ){ enqueueUnretained( c ) }
        }

        enqueueUnretained( anchor.nextElementSibling );

        const parentEl = anchor.parentElement;

        if( parentEl && parentEl !== root && root.contains( parentEl ))
        {
            let n = 0;

            for( const sib of parentEl.children )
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
    const processedInCall  = new Set<Element>();
    const overflowSet      = new Set<Element>();
    const parentOfQueued   = new Map<Element, Element>();

    for( const el of queued )
    {
        if( processedNodes < maxNodes )
        {
            processedNodes++;
            queuedProcessed++;
            processedInCall.add( el );
            evaluateIncrementalElement(
                el,
                context,
                caches,
                ( child ) =>
                {
                    if( !queued.has( child ))
                    {
                        parentOfQueued.set( child, el );
                        queued.add( child );
                    }
                },
                () =>
                {
                    if( processedNodes >= maxNodes ){ return false }

                    processedNodes++;

                    return true;
                },
                ( child ) =>
                {
                    overflowSet.add( child );

                    if( !queued.has( child ) || processedInCall.has( child ))
                    {
                        deferredExtraCount++;
                    }
                    else
                    {
                        parentOfQueued.delete( child );
                    }
                }
            );
        }
        else
        {
            const parentEl = parentOfQueued.get( el );

            if( parentEl )
            {
                pendingExpandElements.add( parentEl );
                overflowSet.add( parentEl );
            }
            else
            {
                overflowSet.add( el );
            }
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

    const startMs                    = nowFn();
    const caches                     = createSliceCaches( context );
    const processedInCall            = new Set<Element>();
    const deferredReparent: Element[] = [];
    let processedNodes               = 0;
    let budgetExhausted              = false;

    for( const el of dirtyQueue )
    {
        if( budgetExhausted || ( processedNodes > 0 && ( nowFn() - startMs ) >= budgetMs )){ break }

        dirtyQueue.delete( el );
        processedInCall.add( el );
        processedNodes++;
        evaluateIncrementalElement(
            el,
            context,
            caches,
            ( child ) =>
            {
                if( !processedInCall.has( child )){ dirtyQueue.add( child ) }
            },
            () =>
            {
                if( budgetExhausted ){ return false }

                if(( nowFn() - startMs ) >= budgetMs )
                {
                    budgetExhausted = true;

                    return false;
                }

                processedNodes++;

                return true;
            },
            ( child ) =>
            {
                deferredReparent.push( child );
            }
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

export function scanViewport(
    root: HTMLElement | null | undefined,
    options: ScanViewportOptions,
    incrementalContext?: IncrementalScanContext
): ScanViewportResult
{
    if( !root )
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

    const ctx                = incrementalContext ?? createIncrementalScanContext( root, options );
    const { getNodeId }      = ctx;
    const boxes: VisualBox[] = [];
    const elementById        = new Map<number, Element>();
    const rectById           = new Map<number, DOMRect>();
    const maskedIds          = new Set<number>();
    const pseudoMeta         = new Map<number, [ number, CSSStyleDeclaration, boolean ]>();
    const anim               = new Set<Element>();
    const hovered            = new Set<Element>();
    let totalDomNodes        = 0;

    const walk = ( element: Element, retainedParent: RetainedParentTuple | null ): void =>
    {
        if( isIgnoredNode( element, options.ignoreSelector )){ return }

        totalDomNodes++;
        options.onElementVisited?.( element );

        const tag      = tagOf( element );
        const computed = getStyle( element );

        if( !computed || computed.display === 'none' )
        {
            options.onStickyElement?.( element, false );

            if( computed ){ ctx.hiddenSubtreeElements.add( element ) }

            return;
        }

        options.onStickyElement?.( element, isStickyPos( computed ));

        const isMediaLeaf = MEDIA_LEAF_TAGS.has( tag );
        const isScanLeaf  = SCAN_LEAF_TAGS.has( tag );
        const walkKids    = ( parentTuple: RetainedParentTuple | null ): void =>
        {
            if( !isScanLeaf )
            {
                for( const ch of element.children ){ walk( ch, parentTuple ) }
            }
        };

        if( tag === 'html' || tag === 'body' )
        {
            options.onElementHydrated?.( element );
            ctx.visitedElements.add( element );
            walkKids( retainedParent );

            return;
        }

        const domRect                          = element.getBoundingClientRect();
        const [ untransformed, inVp, hasArea ] = measureElement( element, computed, env, domRect );
        const visible                          = isVisibleComputed( computed );

        if( !visible ){ ctx.hiddenSubtreeElements.add( element ) }
        else
        {
            trackDynamicStates( element, computed, anim, hovered );
            ctx.visitedElements.add( element );
            ctx.retainedParentByElement.set( element, retainedParent?.[ 1 ] ?? null );

            if( hasArea || ( inVp && !isMediaLeaf )){ options.onElementHydrated?.( element ) }
        }

        if( !visible || !hasArea )
        {
            if( !hasArea && isNonVisibleOverflow( computed ))
            {
                if( element.firstElementChild && !isScanLeaf )
                {
                    ctx.pendingExpandElements.add( element );
                    probeRootFixed(
                        element,
                        options.ignoreSelector,
                        getStyle,
                        ( fx ) => walk( fx, retainedParent ),
                        !establishesPositionedContainingBlock( computed )
                    );
                }
            }
            else
            {
                walkKids( retainedParent );
            }

            return;
        }

        const directRetain = shouldRetainElement( element, computed, options, getStyle );
        const probeWrapper = !directRetain && Boolean( element.firstElementChild )
            && (( !retainedParent && isFixedPos( computed )) || isStickyPos( computed ));

        if( !directRetain && !probeWrapper )
        {
            walkKids( retainedParent );

            return;
        }

        const id              = getNodeId( element );
        const [ box, masked ] = makePopulatedBox( id, 0, element, computed, untransformed, retainedParent, options, getNodeId, env );
        const insertIdx       = boxes.length;
        const pseudos         = directRetain && env[ 9 ]
            ? readPseudoBoxes( element, box, computed, masked, ( which ) => allocPseudoBoxId( ctx, id, which ))
            : [];
        const pushPseudos     = ( trailing: boolean ): void =>
        {
            for( const [ which, pbox, pcomputed ] of pseudos )
            {
                if(( which === 'after' ) === trailing )
                {
                    boxes.push( pbox );
                    pseudoMeta.set( pbox.id, [ id, pcomputed, masked ]);
                }
            }
        };

        if( directRetain )
        {
            boxes.push( box );
            pushPseudos( false );
        }

        walkKids( buildParentContextFromMetrics( id, element, computed, domRect, untransformed, retainedParent?.[ 6 ], retainedParent?.[ 7 ]));
        pushPseudos( true );

        if( probeWrapper && boxes.length > insertIdx ){ boxes.splice( insertIdx, 0, box ) }

        if( directRetain || boxes.length > insertIdx )
        {
            if( masked ){ maskedIds.add( id ) }

            elementById.set( id, element );
            rectById.set( id, domRect );
        }
    };

    walk( root, null );

    const rootStyle          = options.baselineRootStyle ? { ...options.baselineRootStyle } : extractRootInheritedStyle( root, getStyle );
    const adoptedById        = new Map<number, VisualStyleRecord>();
    const textSamples        : Array<Partial<Record<InheritableStyleKey, string>>> = [];
    const childrenByParentId = new Map<number, SampleTuple[]>();
    const hasInheritedCache  = Boolean( options.inheritedCache ?? incrementalContext );

    for( let i = boxes.length - 1; i >= 0; i-- )
    {
        const box     = boxes[ i ]!;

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
            let siblings = childrenByParentId.get( box.parentId );

            if( !siblings )
            {
                siblings = [];
                childrenByParentId.set( box.parentId, siblings );
            }

            siblings.push([ isText, desired ]);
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
            registerPseudoBoxStyle( box, pm[ 1 ], pm[ 2 ], effInh.get( pm[ 0 ]) ?? rootStyle, options );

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
                adoptedById.get( box.id )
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

export function buildVisualBox(
    element: Element,
    id: number,
    order: number,
    scrollX: number,
    scrollY: number,
    styleRegistry: StyleRegistry,
    maskAllInputs: boolean,
    maskSelector?: string,
    baseHref?: string | null,
    ignoreSelector?: string
): VisualBox | null
{
    const computed                  = readComputed( element );
    const opts: ScanViewportOptions = { styleRegistry, scrollX, scrollY, maskAllInputs, maskSelector, baseHref, ignoreSelector };

    if( !computed || !isVisuallyActive( element, computed )){ return null }

    const rect = getElementRect( element );

    if( rect.width <= 0 || rect.height <= 0 ){ return null }

    let fixed = false;

    for(
        let curr: Element | null = element;
        curr && curr !== document.body && curr !== document.documentElement;
        curr = curr.parentElement
    )
    {
        if( isFixedPos( readComputed( curr )))
        {
            fixed = true;

            break;
        }
    }

    const [ box, masked ] = makePopulatedBox( id, order, element, computed, rect, null, opts, undefined, resolveScanEnv( opts ), fixed );

    assignBoxStyleAndInherited( box, element, computed, masked, {}, opts );

    return box;
}

export
{
    INH_KEYS as INHERITABLE_STYLE_KEYS,
    extractRootInheritedStyle,
    extractVisualStyle,
    getDirectText,
    getElementRect,
    hasActiveAnimation,
    invertTransformRect,
    isIgnoredNode,
    isTransparentColor,
    isVisibleComputed,
    isVisuallyActive,
    maskText,
    maskValue,
    readCombinedTransform,
    readComputed,
    shouldMaskElement
};
