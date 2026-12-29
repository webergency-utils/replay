import
{
    IGNORED_TAGS,
    INTERACTIVE_SELECTOR,
    SENSITIVE_AUTOCOMPLETE_TOKENS
}
    from '../constants';
import { rewriteCssUrls, safeClosest } from '../styles';
import
{
    FORM_VALUE_TAGS,
    createComputedStyleCache,
    csvSet,
    fromIter,
    isInRootOrShadow,
    low,
    memo,
    parentElementOrHost,
    tagOf
}
    from './geometry';

const ACTION_INPUT_TYPES        = /* @__PURE__ */ csvSet( 'submit,button,reset,image' );
const SVG_PAINT_SHAPES          = /* @__PURE__ */ csvSet( 'path,circle,ellipse,rect,line,polygon,polyline,text,tspan' );
const SVG_PAINT_PROPS           = [ 'fill', 'stroke' ] as const;
const SVG_STROKE_DETAIL         = [ [ 'stroke-width', '1px' ], [ 'stroke-linecap', 'butt' ], [ 'stroke-linejoin', 'miter' ] ] as const;
const SAFE_INPUT_TYPES          = /* @__PURE__ */ csvSet(
    'text,password,email,number,tel,search,url,checkbox,radio,submit,button,reset,date,datetime-local,month,week,time,color,range,file,hidden,image'
);
const SVG_URL_ATTRS             = /* @__PURE__ */ csvSet( 'href,xlink:href,src,action,formaction' );
const SVG_PAINT_URL_ATTRS       = /* @__PURE__ */ csvSet( 'fill,stroke,filter,clip-path,mask,marker-start,marker-mid,marker-end' );
const MASKED_TEXT_ATTRS         = /* @__PURE__ */ csvSet( 'aria-label,title,alt,placeholder' );
const MASKED_URL_ATTRS          = /* @__PURE__ */ csvSet( 'src,srcset,poster,href,xlink:href' );
const SVG_NS                    = 'http://www.w3.org/2000/svg';
const MASKED_VALUE              = '••••••••';
const LAZY_EVENT_SELECTOR_CACHE = /* @__PURE__ */ new WeakMap<Element, string>();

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

export function readInputType( el: Element, fallback = '' ): string
{
    return ( el.getAttribute( 'type' ) || ( el as HTMLInputElement ).type || fallback ).trim().toLowerCase();
}

function isEverPw( opts?: MaskCheckOptions ): boolean
{
    return opts?.nodeId !== undefined && Boolean( opts.everPasswordNodeIds?.has( opts.nodeId ));
}

export function isIgnoredNode( element: Element | null | undefined, ignoreSelector = '' ): boolean
{
    return Boolean(
        element && (
            IGNORED_TAGS.has( tagOf( element )) ||
            safeClosest( element, '.replay-ignore, [data-replay-ignore]:not([data-replay-ignore="false"])' ) ||
            safeClosest( element, ignoreSelector )
        )
    );
}

export function isNoAnimNode( element: Element | null | undefined, noAnimSelector = '' ): boolean
{
    return Boolean(
        element && (
            safeClosest( element, '.replay-no-anim, [data-replay-no-anim]:not([data-replay-no-anim="false"])' ) ||
            safeClosest( element, noAnimSelector )
        )
    );
}

export function resolveLazyEventSelector(
    target: Element | null,
    options?: LazyEventSelectorOptions
): string | undefined
{
    const ok = ( e: Element | null ): e is Element =>
        Boolean( e && ( !options?.root || isInRootOrShadow( options.root, e )) && !isIgnoredNode( e, options?.ignoreSelector ));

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

// A text run keeps a fixed mask, the same way a form value does, so the recorded string does not reveal the original length
export function maskText( value: string ): string
{
    return value.replace( /[^\n\uFFFC]+/g, () => MASKED_VALUE );
}

// A form control keeps its size whatever it holds, so the mask must not reveal the value length
export function maskValue( value: string ): string
{
    return value ? MASKED_VALUE : '';
}

// <button> and input[type=submit|button|reset|image] carry labels, not user-entered values, so maskAllInputs leaves them readable
function isActionControl( element: Element, tag: string ): boolean
{
    if( tag === 'button' ){ return true }

    return tag === 'input' && ACTION_INPUT_TYPES.has( readInputType( element, 'text' ));
}

export function shouldMaskElement( element: Element, options?: MaskCheckOptions ): boolean
{
    if( isEverPw( options )){ return true }

    const tag = tagOf( element );
    const ac  = element.getAttribute( 'autocomplete' ) || ( element as HTMLInputElement ).autocomplete;

    if(
        ( tag === 'input' && ( readInputType( element ) === 'password' || ( element as HTMLInputElement ).type === 'password' )) ||
        ( ac && low( ac.trim()).split( /\s+/ ).some(( tok ) => SENSITIVE_AUTOCOMPLETE_TOKENS.has( tok )))
    )
    {
        if( options?.nodeId !== undefined ){ options.everPasswordNodeIds?.add( options.nodeId ) }

        return true;
    }

    if(
        options?.maskAllInputs && !isActionControl( element, tag ) && (
            FORM_VALUE_TAGS.has( tag ) || tag === 'option' || tag === 'optgroup' ||
            ( element as HTMLElement ).isContentEditable === true ||
            element.ownerDocument?.designMode === 'on' ||
            safeClosest( element, 'select,[contenteditable]:not([contenteditable="false"])' ) !== null
        )
    )
    {
        return true;
    }

    return Boolean( safeClosest( element, '[data-replay-mask], .replay-mask' ) || safeClosest( element, options?.maskSelector ?? '' ));
}

function skipQuoted( input: string, idx: number ): number
{
    for( const q = input[ idx++ ]; idx < input.length && input[ idx ] !== q; idx += input[ idx ] === '\\' ? 2 : 1 ){}

    return idx + 1;
}

function replaceCssFnCalls(
    input: string,
    re: RegExp,
    replace: ( raw: string, inner: string, comma: number, closed: boolean ) => string
): string
{
    let out = '';

    for( let i = 0; i < input.length; )
    {
        const ch = input[ i ]!;

        if( ch === '"' || ch === '\'' )
        {
            const end = skipQuoted( input, i );
            out += input.slice( i, end );
            i    = end;

            continue;
        }

        const m = !( i && /[\w-]/.test( input[ i - 1 ]! )) ? re.exec( input.slice( i )) : null;

        if( !m )
        {
            out += ch;
            i++;

            continue;
        }

        let j        = i + m[ 0 ].length;
        const open   = j;
        let depth    = 1;
        let commaIdx = -1;

        for( ; j < input.length && depth; j++ )
        {
            const c = input[ j ]!;

            if( c === '"' || c === '\'' ){ j = skipQuoted( input, j ) - 1 }
            else if( c === '(' ){ depth++ }
            else if( c === ')' ){ depth-- }
            else if( c === ',' && depth === 1 && commaIdx < 0 ){ commaIdx = j }
        }

        out += replace( input.slice( i, j ), input.slice( open, j - 1 ), commaIdx < 0 ? -1 : commaIdx - open, !depth );
        i    = j;
    }

    return out;
}

function resolveCssVarTokens(
    input: string,
    lookupVar: ( propName: string ) => string,
    depth = 0
): string
{
    if( depth > 8 || !/var\s*\(/i.test( input )){ return input }

    return replaceCssFnCalls( input, /^var\s*\(/i, ( raw, inner, comma, closed ) =>
    {
        const prop   = closed ? ( comma < 0 ? inner : inner.slice( 0, comma )).trim() : '';
        const target = prop.startsWith( '--' )
            ? ( lookupVar( prop ) || ( comma < 0 ? undefined : inner.slice( comma + 1 ).trim()))
            : undefined;

        return target !== undefined ? resolveCssVarTokens( target, lookupVar, depth + 1 ) : raw;
    });
}

function stripCssUrlTokens( cssText: string ): string
{
    return replaceCssFnCalls( cssText, /^(?:url|(?:-webkit-)?image-set)\s*\(/i, () => 'none' );
}

export function serializeSanitizedSvg(
    svgEl: Element,
    maskOpts: MaskCheckOptions,
    ignoreSelector?: string,
    getNodeId?: ( node: Node ) => number
): string
{
    const clone       = svgEl.cloneNode( true ) as Element;
    const getStyle    = createComputedStyleCache();
    const localIds    = new Set<string>();
    const pendingRefs : string[] = [];
    const rootNode    = svgEl.getRootNode?.() as ( Document | ShadowRoot | undefined );
    const ownerDoc    = svgEl.ownerDocument ?? null;

    const enqueueHashRefs = ( raw: string ): void =>
    {
        for( const m of raw.matchAll( /url\(\s*['"]?#([^\s"')]+)['"]?\s*\)/gi ))
        {
            if( m[ 1 ]){ pendingRefs.push( m[ 1 ]) }
        }
    };

    const lookupById = ( id: string ): Element | null =>
    {
        try
        {
            if( rootNode && typeof ( rootNode as Document ).getElementById === 'function' )
            {
                const hit = ( rootNode as Document ).getElementById( id );

                if( hit ){ return hit }
            }

            if( ownerDoc && ownerDoc !== rootNode )
            {
                return ownerDoc.getElementById( id );
            }
        }
        catch
        {
        }

        return null;
    };

    const lookupVar = ( liveEl: Element, propName: string ): string =>
    {
        const docRoot = liveEl.ownerDocument?.documentElement ?? null;

        for( let curr: Element | null = liveEl; curr; curr = curr === docRoot ? null : ( parentElementOrHost( curr ) ?? docRoot ))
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
    const bakePaint = ( liveEl: Element, cloneEl: Element, elMasked: boolean, skipMask: number ): void =>
    {
        const inlineStyle = cloneEl.getAttribute( 'style' ) ?? '';

        for( const prop of SVG_PAINT_PROPS )
        {
            const bit = prop === 'fill' ? 1 : 2;

            if(( skipMask & bit ) !== 0 || cloneEl.hasAttribute( prop ) || new RegExp( `(?:^|[;\\s])${prop}\\s*:`, 'i' ).test( inlineStyle )){ continue }

            const val = readPaint( liveEl, prop );

            if( !val || ( prop === 'fill' && /^(?:rgb\(0,\s*0,\s*0\)|#000(?:000)?|black)$/i.test( val )) || ( prop === 'stroke' && val === 'none' )){ continue }

            if( /url\(/i.test( val ))
            {
                if( elMasked || !/^url\(\s*['"]?#/i.test( val )){ continue }

                enqueueHashRefs( val );
            }

            cloneEl.setAttribute( prop, val );

            if( prop === 'stroke' )
            {
                for( const [ detail, def ] of SVG_STROKE_DETAIL )
                {
                    const dval = readPaint( liveEl, detail );

                    if( dval && dval !== def && !cloneEl.hasAttribute( detail )){ cloneEl.setAttribute( detail, dval ) }
                }
            }
        }
    };

    const sanitizeNode = ( liveEl: Element, cloneEl: Element, elMasked: boolean, paintMask = 0 ): void =>
    {
        const inlineStyle = cloneEl.getAttribute( 'style' ) ?? '';
        const fillMatch   = cloneEl.getAttribute( 'fill' )?.trim().toLowerCase() ?? ( /(?:^|[;\s])fill\s*:\s*([^;]+)/i.exec( inlineStyle )?.[ 1 ]?.trim().toLowerCase() ?? '' );
        const strokeMatch = cloneEl.getAttribute( 'stroke' )?.trim().toLowerCase() ?? ( /(?:^|[;\s])stroke\s*:\s*([^;]+)/i.exec( inlineStyle )?.[ 1 ]?.trim().toLowerCase() ?? '' );
        const isPainted   = Boolean(( fillMatch && fillMatch !== 'none' ) || ( strokeMatch && strokeMatch !== 'none' ));
        const nextMask    = isPainted
            ? 3
            : ( paintMask | ( fillMatch === 'none' ? 1 : 0 ) | ( strokeMatch === 'none' ? 2 : 0 ));

        if( nextMask !== 3 && SVG_PAINT_SHAPES.has( tagOf( cloneEl ))){ bakePaint( liveEl, cloneEl, elMasked, nextMask ) }

        const animAttrTarget = /^(?:animate|set|animatemotion|animatetransform)$/i.test( tagOf( cloneEl ))
            ? low(( cloneEl.getAttribute( 'attributeName' ) ?? '' ).trim())
            : '';

        if( animAttrTarget && ( animAttrTarget.startsWith( 'on' ) || SVG_URL_ATTRS.has( animAttrTarget )))
        {
            cloneEl.remove();

            return;
        }

        for( const { name, value } of fromIter( cloneEl.attributes ))
        {
            const lc         = low( name );
            let val          = /var\s*\(/i.test( value ) ? resolveCssVarTokens( value, ( prop ) => lookupVar( liveEl, prop )) : value;
            const compactVal = val.replace( /[\u0000-\u0020\s]+/g, '' );

            if(
                lc.startsWith( 'on' ) ||
                ( elMasked && ( lc === 'id' || lc === 'class' || lc.startsWith( 'data-' ) || MASKED_URL_ATTRS.has( lc ))) ||
                ( SVG_URL_ATTRS.has( lc ) && /^(?:javascript:|vbscript:|data:(?!image\/(?:png|jpeg|gif|webp|avif);base64,))/i.test( compactVal )) ||
                ( SVG_PAINT_URL_ATTRS.has( lc ) && /url\(/i.test( compactVal ) && ( elMasked || Array.from( compactVal.matchAll( /url\(([^)]*)\)/gi )).some(( m ) => !/^['"]?#/.test( m[ 1 ] ?? '' ))))
            )
            {
                cloneEl.removeAttribute( name );
            }
            else
            {
                if( elMasked && MASKED_TEXT_ATTRS.has( lc )){ val = maskText( val ) }
                else if( lc === 'style' )
                {
                    val = elMasked ? stripCssUrlTokens( val ) : rewriteCssUrls( val );

                    if( !elMasked ){ enqueueHashRefs( val ) }
                }
                else if( !elMasked )
                {
                    if( lc === 'id' && val.trim()){ localIds.add( val.trim()) }
                    else if(( lc === 'href' || lc === 'xlink:href' ) && val.trim().startsWith( '#' ))
                    {
                        pendingRefs.push( val.trim().slice( 1 ));
                    }
                    else if( SVG_PAINT_URL_ATTRS.has( lc )){ enqueueHashRefs( val ) }
                }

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

                if( /(?:^|:)(?:script|foreignobject)$/i.test( cEl.tagName ) || isIgnoredNode( lEl, ignoreSelector ))
                {
                    cEl.remove();
                }
                else
                {
                    sanitizeNode(
                        lEl,
                        cEl,
                        elMasked || shouldMaskElement( lEl, { ...maskOpts, nodeId : getNodeId?.( lEl ) }),
                        nextMask
                    );
                }
            }
        }
    };

    const rootMasked = shouldMaskElement( svgEl, maskOpts );
    sanitizeNode( svgEl, clone, rootMasked );

    if( !rootMasked && pendingRefs.length > 0 )
    {
        const seenIds            = new Set<string>();
        let defsEl: Element | null = null;
        let inlinedCount         = 0;

        for( const child of fromIter( clone.children ))
        {
            if( tagOf( child ) === 'defs' ){ defsEl = child; break }
        }

        while( pendingRefs.length > 0 && inlinedCount < 64 )
        {
            const refId = pendingRefs.shift()!;

            if( !refId || localIds.has( refId ) || seenIds.has( refId )){ continue }

            seenIds.add( refId );
            const liveRef = lookupById( refId );

            if(
                !liveRef
                || svgEl.contains( liveRef )
                || /(?:^|:)(?:script|foreignobject)$/i.test( liveRef.tagName )
                || isIgnoredNode( liveRef, ignoreSelector )
            )
            {
                continue;
            }

            const refClone  = liveRef.cloneNode( true ) as Element;
            const refMasked = shouldMaskElement( liveRef, { ...maskOpts, nodeId : getNodeId?.( liveRef ) });
            sanitizeNode( liveRef, refClone, refMasked );

            if( !refMasked )
            {
                if( !defsEl )
                {
                    defsEl = ( clone.ownerDocument ?? document ).createElementNS( SVG_NS, 'defs' );
                    clone.prepend( defsEl );
                }

                defsEl.appendChild( refClone );
                inlinedCount++;
            }
        }
    }

    return clone.outerHTML.replace( /<(script|foreignobject)[\s\S]*?(?:<\/\1>|\/>)/gi, '' );
}
