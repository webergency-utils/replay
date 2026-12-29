import
{
    DEFAULT_CANVAS_THROTTLE_MS,
    DEFAULT_MAX_INLINE_ASSET_BYTES,
    IGNORED_TAGS,
    INTERACTIVE_SELECTOR,
    VISUAL_TAGS,
    resolveEffectiveViewportMarginPx,
    resolveHorizontalViewportMarginPx
}
    from '../constants';
import { parseLengthOrPercent } from '../internal/transform-math';
import { safeMatches } from '../styles';
import type { VisualBox, VisualStyleRecord } from '../types';
import
{
    BORDER_SIDE_NAMES,
    FORM_VALUE_TAGS,
    SCAN_LEAF_TAGS,
    childElementsOf,
    createComputedStyleCache,
    csvSet,
    fromIter,
    hasActiveAnimation,
    hasDirectNonWhitespaceText,
    isInteractiveElement,
    isNonDirectTextTag,
    isNonNone,
    isNonVisibleOverflow,
    isVisibleComputed,
    isZeroOpacity,
    low,
    parentElementOrHost,
    readBorderPx,
    readCombinedTransform,
    readComputed,
    readPseudoComputed,
    readViewportSize,
    readWindowScroll,
    tagOf,
    walkCssRules
}
    from './geometry';
import type { ScanEnv } from './geometry';
import { isIgnoredNode, maskText, shouldMaskElement } from './privacy-mask';
import type { FoldCheckOptions } from './privacy-mask';
import { hasVisualSurface, isTransparentColor, registerStyledElement } from './style-registry';
import type { ScanViewportOptions } from './style-registry';
import type { IncrementalScanContext, SliceCaches } from './incremental-scan';

const { max, floor, round } = Math;

export const INLINE_PHRASING_TAGS = /* @__PURE__ */ csvSet( 'strong,em,b,i,code,kbd,samp,var,mark,small,sub,sup,abbr,cite,s,u,time,q,dfn,del,ins,span,br' );
const DEFAULT_INLINE_TAGS         = /* @__PURE__ */ csvSet( 'a,label,button,img,input,select,textarea,svg' );
export const INLINE_PLACEHOLDER   = '\uFFFC';
export const PSEUDO_KINDS         = [ 'backdrop', 'before', 'marker', 'after' ] as const;
export const PSEUDO_LIST_TAGS     = /* @__PURE__ */ csvSet( 'li,summary' );
const PSEUDO_BLOCK_DISPLAY        = /* @__PURE__ */ csvSet( 'block,flex,grid,list-item,table,flow-root' );
const PSEUDO_STANDIN              = { tagName : 'SPAN' } as unknown as Element;
const CSS_STRING_RE               = /"((?:[^"\\]|\\[\s\S])*)"|'((?:[^'\\]|\\[\s\S])*)'/g;
const PSEUDO_SELECTOR_RE          = /::?(?:before|after|marker)\b/i;
const PSEUDO_RULE_CACHE           = /* @__PURE__ */ new WeakMap<CSSStyleSheet, [ number, boolean ]>();
const SHADOW_PSEUDO_CACHE         = /* @__PURE__ */ new WeakMap<ShadowRoot, [ boolean, CSSStyleSheet[], number[] ]>();
const CSS_PAINT_FN_RE             = /(?:url|image-set|(?:repeating-)?(?:linear|radial|conic)-gradient)\(/i;
const FOLD_STYLE_KEYS             = [ 'color', 'fontWeight', 'fontStyle', 'fontSize', 'fontFamily' ] as const;

export type PseudoSpec
    = [ string, VisualBox, CSSStyleDeclaration ];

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

    const childPos = child.position;

    if( childPos && childPos !== 'static' ){ return true }

    const childFloat = child.cssFloat || child.getPropertyValue?.( 'float' ) || '';

    if( childFloat && childFloat !== 'none' ){ return true }

    if( child.display && !child.display.startsWith( 'inline' )){ return true }

    if( child.opacity !== '' && parseFloat( child.opacity ) < 1 ){ return true }

    if( isNonNone( readCombinedTransform( child )) || hasActiveAnimation( child ) || child.cursor === 'pointer' ){ return true }

    if( hasVisualSurface( child )){ return true }

    return !isTransparentColor( child.backgroundColor ) && child.backgroundColor !== base.backgroundColor;
}

export function isFoldedInlineChild(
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
        element.classList?.contains( 'replay-mask' ) ||
        safeMatches( element, INTERACTIVE_SELECTOR ) ||
        !hasDirectNonWhitespaceText( parent )
    )
    {
        return false;
    }

    const childStyle = ( getStyle ?? readComputed )( element );

    if( !isVisibleComputed( childStyle ) || isZeroOpacity( childStyle ))
    {
        return false;
    }

    if( shouldMaskElement( element, opts ) && !( parent && shouldMaskElement( parent, opts ))){ return false }

    return tag === 'br' || !hasDivergentInlineStyle( element, parent, getStyle );
}

// Inline children only fold into text that already has a direct non-whitespace node, so emptiness needs no folding
export function isVisuallyActive(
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

export function shouldRetainElement(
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
        hasActiveAnimation( computed ) ||
        isNonVisibleOverflow( computed ) ||
        ( op > 0 && op < 1 ) ||
        isNonNone( readCombinedTransform( computed ));
}

export function isInlineFlowChild(
    element: Element,
    opts?: FoldCheckOptions,
    getStyle?: ( el: Element ) => CSSStyleDeclaration | null
): boolean
{
    const read   = getStyle ?? readComputed;
    const parent = element.parentElement;
    const style  = parent && !isNonDirectTextTag( tagOf( parent )) && hasDirectNonWhitespaceText( parent )
        && !isIgnoredNode( element, opts?.ignoreSelector ) && !isFoldedInlineChild( element, opts, getStyle )
        ? read( element )
        : null;

    if( !style ){ return false }

    const pos  = style.position;
    const flt  = style.cssFloat || style.getPropertyValue?.( 'float' ) || '';
    const disp = style.display;
    const tag  = tagOf( element );

    if(( pos && pos !== 'static' && pos !== 'relative' ) || ( flt && flt !== 'none' )){ return false }

    const pStyle = read( parent! );
    const isFlex = /flex$/.test( pStyle?.display ?? '' );
    const pDir   = ( pStyle?.flexDirection ?? '' ).trim().toLowerCase();
    const bigM   = ( m: string ): boolean => m === 'auto' || parseFloat( m ) > 16;

    if( isFlex && ( pDir.startsWith( 'column' ) || pDir === 'row-reverse' || bigM( style.marginLeft ) || bigM( style.marginRight ))){ return false }

    const inlineTag = INLINE_PHRASING_TAGS.has( tag ) || DEFAULT_INLINE_TAGS.has( tag );

    return ( disp ? ( disp.startsWith( 'inline' ) || ( isFlex && inlineTag )) : inlineTag )
        && shouldRetainElement( element, style, opts, getStyle );
}

export function getDirectText(
    element: Element,
    opts?: FoldCheckOptions,
    getStyle?: ( el: Element ) => CSSStyleDeclaration | null
): string
{
    const ws       = (( getStyle ?? readComputed )( element )?.whiteSpace ?? '' ).trim().toLowerCase();
    const keepWs   = ws === 'pre' || ws === 'pre-wrap' || ws === 'break-spaces';
    const keepLine = ws === 'pre-line';
    const normTxt  = ( raw: string ): string =>
    {
        const lf = raw.replace( /\r\n?/g, '\n' );

        if( keepWs ){ return lf }

        return keepLine ? lf.replace( /[^\S\n]+/g, ' ' ) : lf.replace( /\s+/g, ' ' );
    };
    let text     = '';
    const foldIn = hasDirectNonWhitespaceText( element );

    for( let n = element.firstChild; n; n = n.nextSibling )
    {
        if( n.nodeType === 3 && n.textContent )
        {
            text += normTxt( n.textContent );
        }
        else if( foldIn && n.nodeType === 1 )
        {
            const el = n as Element;

            if( isFoldedInlineChild( el, opts, getStyle ))
            {
                text += tagOf( el ) === 'br' ? '\n' : normTxt( n.textContent ?? '' );
            }
            else if( isInlineFlowChild( el, opts, getStyle ))
            {
                text += INLINE_PLACEHOLDER;
            }
        }
    }

    if( keepWs ){ return /\S/.test( text ) || text.includes( INLINE_PLACEHOLDER ) ? text : '' }

    return text.replace( / {2,}/g, ' ' ).replace( / ?\n ?/g, '\n' ).trim();
}

export function readBoxText(
    element: Element,
    tag: string,
    opts?: FoldCheckOptions,
    getStyle?: ( el: Element ) => CSSStyleDeclaration | null
): string
{
    return isNonDirectTextTag( tag ) ? '' : getDirectText( element, opts, getStyle );
}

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

export function sheetHasPseudo( sheet: CSSStyleSheet ): boolean
{
    const cached = PSEUDO_RULE_CACHE.get( sheet );

    if( cached && cached[ 0 ] === -1 ){ return cached[ 1 ] }

    try
    {
        const rules = sheet.cssRules;

        if( cached && cached[ 0 ] === rules.length ){ return cached[ 1 ] }

        // Resets like `*, ::before, ::after { box-sizing }` match pseudo selectors but generate nothing without content
        const has = walkCssRules( rules, 8, ( r ) => PSEUDO_SELECTOR_RE.test( r.selectorText ) && parsePseudoContent( r.style?.content )[ 0 ]);
        PSEUDO_RULE_CACHE.set( sheet, [ rules.length, has ]);

        return has;
    }
    catch
    {
        PSEUDO_RULE_CACHE.set( sheet, [ -1, true ]);

        return true;
    }
}

function safeSheetRuleCount( sheet: CSSStyleSheet ): number
{
    try
    {
        return sheet.cssRules.length;
    }
    catch
    {
        return -1;
    }
}

// Pseudo-elements can only be generated by stylesheet rules, so pages without any need no per-element ::before/::after reads
export function hasPseudoRules( root?: Element ): boolean
{
    if( typeof document === 'undefined' ){ return false }

    const rootNode = root?.getRootNode?.() as ( Document | ShadowRoot | undefined );

    if( rootNode && rootNode !== document && ( rootNode as ShadowRoot ).host instanceof Element )
    {
        const sr       = rootNode as ShadowRoot;
        const srSheets = [ ...fromIter( sr.styleSheets ?? []), ...( sr.adoptedStyleSheets ?? []) ] as CSSStyleSheet[];
        const cached   = SHADOW_PSEUDO_CACHE.get( sr );

        if(
            cached
            && cached[ 1 ].length === srSheets.length
            && srSheets.every(( s, i ) => s === cached[ 1 ][ i ] && safeSheetRuleCount( s ) === cached[ 2 ][ i ])
        )
        {
            return cached[ 0 ] || hasPseudoRules( undefined );
        }

        let srHit   = false;
        const lens  = new Array<number>( srSheets.length );

        for( let i = 0; i < srSheets.length; i++ )
        {
            const sheet = srSheets[ i ]!;
            lens[ i ]   = safeSheetRuleCount( sheet );

            if( !srHit && sheetHasPseudo( sheet )){ srHit = true }
        }

        SHADOW_PSEUDO_CACHE.set( sr, [ srHit, srSheets, lens ]);

        return srHit || hasPseudoRules( undefined );
    }

    const scopes = rootNode && rootNode !== document ? [ document, rootNode ] : [ document ];

    for( const scope of scopes )
    {
        for( const sheet of [ ...fromIter( scope.styleSheets ?? []), ...( scope.adoptedStyleSheets ?? []) ])
        {
            if( sheetHasPseudo( sheet as CSSStyleSheet )){ return true }
        }
    }

    return false;
}

export function resolveScanEnv( options: ScanViewportOptions, root?: Element ): ScanEnv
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

function toRoman( n: number, upper: boolean ): string
{
    if( n <= 0 || n >= 4000 ){ return String( n ) }

    const vals = [ 1000, 900, 500, 400, 100, 90, 50, 40, 10, 9, 5, 4, 1 ];
    const syms = [ 'm', 'cm', 'd', 'cd', 'c', 'xc', 'l', 'xl', 'x', 'ix', 'v', 'iv', 'i' ];
    let res    = '';
    let rem    = n;

    for( let i = 0; i < vals.length; i++ )
    {
        while( rem >= vals[ i ]! )
        {
            res += syms[ i ];
            rem -= vals[ i ]!;
        }
    }

    return upper ? res.toUpperCase() : res;
}

function toAlpha( n: number, upper: boolean ): string
{
    if( n <= 0 ){ return String( n ) }

    let res = '';
    let rem = n;

    while( rem > 0 )
    {
        rem--;
        res = String.fromCharCode(( upper ? 65 : 97 ) + ( rem % 26 )) + res;
        rem = floor( rem / 26 );
    }

    return res;
}

function resolveListItemOrdinal( liEl: Element ): number
{
    const listEl   = parentElementOrHost( liEl );
    const reversed = Boolean( listEl && tagOf( listEl ) === 'ol' && listEl.hasAttribute( 'reversed' ));
    const items    = listEl ? childElementsOf( listEl ).filter(( c ) => tagOf( c ) === 'li' ) : [ liEl ];
    const rawStart = listEl?.getAttribute( 'start' );
    let cur        = rawStart != null && !Number.isNaN( parseInt( rawStart, 10 ))
        ? parseInt( rawStart, 10 )
        : ( reversed ? items.length : 1 );

    for( const item of items )
    {
        const vAttr = item.getAttribute( 'value' );

        if( vAttr !== null && !Number.isNaN( parseInt( vAttr, 10 ))){ cur = parseInt( vAttr, 10 ) }

        if( item === liEl ){ return cur }

        cur += reversed ? -1 : 1;
    }

    return 1;
}

function synthesizeNativeMarkerText( element: Element, hostComputed: CSSStyleDeclaration, pc: CSSStyleDeclaration | null ): string
{
    const tag = tagOf( element );

    if( tag === 'summary' )
    {
        const details = parentElementOrHost( element );

        if( !details || tagOf( details ) !== 'details' ){ return '' }

        if( hostComputed.listStyleType === 'none' || pc?.listStyleType === 'none' ){ return '' }

        return ( details as HTMLDetailsElement ).open || details.hasAttribute( 'open' ) ? '▼' : '▶';
    }

    if( tag === 'li' )
    {
        const lst = ( pc?.listStyleType || hostComputed.listStyleType || '' ).trim().toLowerCase();

        if( !lst || lst === 'none' ){ return '' }

        if( lst === 'disc' ){ return '•' }

        if( lst === 'circle' ){ return '◦' }

        if( lst === 'square' ){ return '▪' }

        if( lst === 'disclosure-open' ){ return '▼' }

        if( lst === 'disclosure-closed' ){ return '▶' }

        const idx = resolveListItemOrdinal( element );

        if( lst === 'decimal-leading-zero' ){ return `${idx >= 0 && idx < 10 ? '0' : ''}${idx}.` }

        if( lst === 'lower-alpha' || lst === 'lower-latin' ){ return `${toAlpha( idx, false )}.` }

        if( lst === 'upper-alpha' || lst === 'upper-latin' ){ return `${toAlpha( idx, true )}.` }

        if( lst === 'lower-roman' ){ return `${toRoman( idx, false )}.` }

        if( lst === 'upper-roman' ){ return `${toRoman( idx, true )}.` }

        if( lst === 'decimal' ){ return `${idx}.` }

        const listParent = parentElementOrHost( element );

        return listParent && tagOf( listParent ) === 'ol' ? `${idx}.` : '•';
    }

    return '';
}

function makeNativeMarkerStyleStandin( hostComputed: CSSStyleDeclaration ): CSSStyleDeclaration
{
    return {
        color            : hostComputed.color,
        fontSize         : hostComputed.fontSize,
        fontFamily       : hostComputed.fontFamily,
        fontWeight       : hostComputed.fontWeight,
        fontStyle        : hostComputed.fontStyle,
        lineHeight       : hostComputed.lineHeight,
        backgroundColor  : 'transparent',
        backgroundImage  : 'none',
        boxShadow        : 'none',
        opacity          : '1',
        overflow         : 'visible',
        zIndex           : 'auto',
        textShadow       : 'none',
        textOverflow     : 'clip',
        filter           : 'none',
        clipPath         : 'none',
        mixBlendMode     : 'normal',
        borderRadius     : '0px',
        padding          : '0px',
        getPropertyValue : () => ''
    } as unknown as CSSStyleDeclaration;
}

export function readPseudoBoxes(
    element: Element,
    hostBox: VisualBox,
    hostComputed: CSSStyleDeclaration,
    masked: boolean,
    alloc: ( which: string ) => number,
    hasSheetPseudos = true,
    viewportW = 1024,
    viewportH = 768
): PseudoSpec[]
{
    const tag               = tagOf( element );
    const out: PseudoSpec[] = [];

    if( SCAN_LEAF_TAGS.has( tag ) || FORM_VALUE_TAGS.has( tag ) || tag === 'br' ){ return out }

    const isNan = Number.isNaN;
    const len   = ( v: string | undefined ): number => parseLengthOrPercent( v, 0, 0 );
    const sides = ( cs: CSSStyleDeclaration, p: string ): [ number, number, number, number ] =>
        BORDER_SIDE_NAMES.map(( s ) => len(( cs as unknown as Record<string, string> )[ p + s ])) as [ number, number, number, number ];
    const [ hostPT, hostPR, hostPB, hostPL ] = sides( hostComputed, 'padding' );
    const areaW                              = max( 0, hostBox.w - readBorderPx( hostComputed, 'Left' ) - readBorderPx( hostComputed, 'Right' ));
    const areaH                              = max( 0, hostBox.h - readBorderPx( hostComputed, 'Top' ) - readBorderPx( hostComputed, 'Bottom' ));
    const modal                              = safeMatches( element, ':modal' );

    for( const which of PSEUDO_KINDS )
    {
        if( which === 'backdrop' )
        {
            if( !modal || viewportW <= 0 || viewportH <= 0 ){ continue }

            const bc = readPseudoComputed( element, '::backdrop' );

            if( !bc || !isVisibleComputed( bc ) || isZeroOpacity( bc )){ continue }

            const hasFill = !isTransparentColor( bc.backgroundColor ) || isNonNone( bc.backgroundImage );
            const hasBlur = isNonNone( bc.backdropFilter || bc.getPropertyValue?.( 'backdrop-filter' ) || bc.getPropertyValue?.( '-webkit-backdrop-filter' ));

            if( !hasFill && !hasBlur ){ continue }

            out.push([
                'backdrop',
                {
                    id      : alloc( 'backdrop' ),
                    tag     : 'div',
                    x       : 0,
                    y       : 0,
                    w       : viewportW,
                    h       : viewportH,
                    styleId : 0,
                    order   : 0,
                    fixed   : true
                },
                bc
            ]);

            continue;
        }

        if( which === 'marker' && !PSEUDO_LIST_TAGS.has( tag )){ continue }

        if(( which === 'before' || which === 'after' ) && !hasSheetPseudos ){ continue }

        let pc: CSSStyleDeclaration | null;
        let generated = false;
        let rawText   = '';
        let hasUrl    = false;

        if( which === 'marker' && !hasSheetPseudos )
        {
            rawText   = synthesizeNativeMarkerText( element, hostComputed, null );
            generated = rawText.length > 0;

            if( !generated ){ continue }

            pc = makeNativeMarkerStyleStandin( hostComputed );
        }
        else
        {
            pc = readPseudoComputed( element, `::${which}` );

            if( !pc ){ continue }

            [ generated, rawText, hasUrl ] = parsePseudoContent( pc.content );

            if( which === 'marker' && !generated && ( !pc.content || pc.content.trim() === 'normal' ))
            {
                rawText   = synthesizeNativeMarkerText( element, hostComputed, pc );
                generated = rawText.length > 0;
            }

            if( !generated || !isVisibleComputed( pc ) || pc.opacity === '0' ){ continue }
        }

        const pcFill  = (( pc as unknown as Record<string, string> ).webkitTextFillColor || pc.getPropertyValue?.( '-webkit-text-fill-color' ) || '' ).trim();
        const hasText = /\S/.test( rawText ) && !isTransparentColor( pc.color ) && ( !pcFill || !isTransparentColor( pcFill ));

        const text                 = masked ? maskText( rawText ) : rawText;
        const borderBox            = pc.boxSizing === 'border-box';
        const fontSize             = parseFloat( pc.fontSize ) || 16;
        const lineH                = parseFloat( pc.lineHeight ) || fontSize * 1.2;
        const lines                = text.split( '\n' );
        const [ pT, pR, pB, pL ]   = sides( pc, 'padding' );
        const [ mT, mR, mB, mL ]   = sides( pc, 'margin' );
        const extraW               = pL + pR + readBorderPx( pc, 'Left' ) + readBorderPx( pc, 'Right' );
        const extraH               = pT + pB + readBorderPx( pc, 'Top' ) + readBorderPx( pc, 'Bottom' );
        const abs                  = pc.position === 'absolute' || pc.position === 'fixed';
        const block                = abs || PSEUDO_BLOCK_DISPLAY.has( pc.display );
        let w                      = parseLengthOrPercent( pc.width, areaW, NaN );
        let h                      = parseLengthOrPercent( pc.height, areaH, NaN );

        w = max( 0, isNan( w ) ? ( hasText ? max( ...lines.map(( l ) => l.length )) * fontSize * 0.55 + extraW : ( block && !abs ? max( 0, areaW - mL - mR ) : extraW )) : ( borderBox ? w : w + extraW ));
        h = max( 0, isNan( h ) ? ( hasText ? lines.length * lineH + extraH : extraH ) : ( borderBox ? h : h + extraH ));

        if( !( w > 0 && h > 0 ) || !( hasText || hasVisualSurface( pc ) || hasUrl )){ continue }

        const [ top, right, bottom, left ] = BORDER_SIDE_NAMES.map(( s, i ) =>
            parseLengthOrPercent(( pc as unknown as Record<string, string> )[ low( s ) ], i & 1 ? areaW : areaH, NaN )
        ) as [ number, number, number, number ];
        const x = which === 'marker'
            ? ( tag === 'summary' && hostPL >= w ? 0 : -w )
            : abs
                ? ( !isNan( left ) ? left + mL : !isNan( right ) ? areaW - right - mR - w : hostPL + mL )
                : ( which === 'after' && !block ? max( hostPL + mL, areaW - hostPR - w - mR ) : hostPL + mL );
        const y = which === 'marker'
            ? hostPT + mT
            : abs
                ? ( !isNan( top ) ? top + mT : !isNan( bottom ) ? areaH - bottom - mB - h : hostPT + mT )
                : ( which === 'after' && block ? max( hostPT, areaH - hostPB - h - mB ) : hostPT + mT );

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

export function registerPseudoBoxStyle(
    box: VisualBox,
    pseudoComputed: CSSStyleDeclaration,
    masked: boolean,
    activeInherited: VisualStyleRecord,
    options: ScanViewportOptions,
    isBackdrop = false
): void
{
    box.styleId = registerStyledElement( PSEUDO_STANDIN, pseudoComputed, Boolean( box.text ), masked, activeInherited, options, undefined, false, false, isBackdrop ? -2 : -1 )[ 0 ];
}

export function allocPseudoBoxId( context: IncrementalScanContext, hostId: number, which: string ): number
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

export function syncPseudoBoxes(
    element: Element,
    hostBox: VisualBox,
    hostComputed: CSSStyleDeclaration,
    masked: boolean,
    activeInherited: VisualStyleRecord,
    context: IncrementalScanContext,
    caches: SliceCaches
): void
{
    const [ env, , , upserts, removed ]                          = caches;
    const { boxById, retainedChildIdsByParentId, pseudoHostById } = context;
    const hasSheetPseudos = env[ 9 ] || ( element.getRootNode?.() !== document && hasPseudoRules( element ));
    const specs           = ( hasSheetPseudos || PSEUDO_LIST_TAGS.has( tagOf( element )) || safeMatches( element, ':modal' ))
        ? readPseudoBoxes(
            element,
            hostBox,
            hostComputed,
            masked,
            ( which ) => allocPseudoBoxId( context, hostBox.id, which ),
            hasSheetPseudos,
            env[ 0 ],
            env[ 1 ]
        )
        : [];
    const kept            = new Set<number>();
    let deepest           = hostBox.order;

    if( specs.some(( spec ) => spec[ 0 ] === 'after' ))
    {
        const stack = fromIter( retainedChildIdsByParentId.get( hostBox.id ) ?? [] );

        for( let n = 0; stack.length > 0 && n < 256; n++ )
        {
            const cid = stack.pop()!;

            if( pseudoHostById.has( cid )){ continue }

            deepest = max( deepest, boxById.get( cid )?.order ?? deepest );

            for( const gid of retainedChildIdsByParentId.get( cid ) ?? [] ){ stack.push( gid ) }
        }
    }

    for( const [ which, box, pc ] of specs )
    {
        box.order = which === 'backdrop' ? hostBox.order - 1e-7 : ( which === 'after' ? deepest + 1e-6 : hostBox.order + 1e-7 );
        registerPseudoBoxStyle( box, pc, masked, activeInherited, context.options, which === 'backdrop' );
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
