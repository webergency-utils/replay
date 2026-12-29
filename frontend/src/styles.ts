import { DEFAULT_MAX_FONT_FACE_BYTES } from './constants';

const SAFE_RASTER_DATA_URL_RE = /^data:image\/(?:png|jpeg|gif|webp|avif);base64,[A-Za-z0-9+/=%]*$/i;
const SVG_DATA_URL_RE         = /^data:image\/svg\+xml((?:;[a-z0-9=._+-]+)*),([\s\S]*)$/i;
const SVG_DANGEROUS_TAG_RE    = /(?:^|:)(?:script|foreignobject|iframe|object|embed)$/i;
const SVG_URL_ATTR_RE         = /^(?:href|xlink:href|src|action|formaction)$/i;
const SVG_PAINT_ATTR_RE       = /^(?:fill|stroke|filter|clip-path|mask|marker-start|marker-mid|marker-end)$/i;
const UTF8_ENCODER            = /* @__PURE__ */ ( typeof TextEncoder !== 'undefined' ? new TextEncoder() : null );
const UTF8_DECODER            = /* @__PURE__ */ ( typeof TextDecoder !== 'undefined' ? new TextDecoder() : null );

function readCssIdentifier( input: string, i: number ): [ string, number ]
{
    let ident = '';

    while( i < input.length )
    {
        const ch = input[ i ]!;

        if( ch === '\\' && i + 1 < input.length )
        {
            const hex = /^\\([0-9A-Fa-f]{1,6})\s?/.exec( input.slice( i ));

            if( hex?.[ 1 ])
            {
                const cp = parseInt( hex[ 1 ], 16 );
                ident   += !cp || cp > 0x10FFFF || ( cp >= 0xD800 && cp <= 0xDFFF ) ? '\uFFFD' : String.fromCodePoint( cp );
                i       += hex[ 0 ].length;
            }
            else
            {
                ident += input[ i + 1 ]!;
                i     += 2;
            }
        }
        else if( /[\w-]/.test( ch ) || ch.charCodeAt( 0 ) >= 0x80 )
        {
            ident += ch;
            i++;
        }
        else
        {
            break;
        }
    }

    return [ ident, i ];
}

function scanCssOutsideQuotes(
    css: string,
    onToken: ( ch: string, index: number ) => [ string, number ] | null
): string
{
    let out   = '';
    let quote = '';

    for( let i = 0; i < css.length; )
    {
        const ch = css[ i ]!;

        if( quote )
        {
            out += ch;

            if( ch === '\\' && i + 1 < css.length ){ out += css[ ++i ]! }
            else if( ch === quote ){ quote = '' }

            i++;
        }
        else if( ch === '\\' && i + 1 < css.length && !/[\n\r\f]/.test( css[ i + 1 ]! ))
        {
            out += ch + css[ i + 1 ]!;
            i   += 2;
        }
        else if( ch === '"' || ch === '\'' )
        {
            quote = ch;
            out  += ch;
            i++;
        }
        else
        {
            const step = onToken( ch, i );

            if( step )
            {
                out += step[ 0 ];
                i    = step[ 1 ];
            }
            else
            {
                out += ch;
                i++;
            }
        }
    }

    return out;
}

function stripCssComments( css: string ): string
{
    if( !css.includes( '/*' )){ return css }

    return scanCssOutsideQuotes( css, ( ch, i ) =>
    {
        if( ch !== '/' || css[ i + 1 ] !== '*' ){ return null }

        const closeIdx = css.indexOf( '*/', i + 2 );

        return [ '', closeIdx < 0 ? css.length : closeIdx + 2 ];
    });
}

function stripCssImports( css: string ): string
{
    if( !css.includes( '@' )){ return css }

    return scanCssOutsideQuotes( css, ( ch, i ) =>
    {
        if( ch !== '@' ){ return null }

        const [ ident, nextIdx ] = readCssIdentifier( css, i + 1 );

        if( !ident.toLowerCase().startsWith( 'import' )){ return null }

        let j     = nextIdx;
        let quote = '';
        let depth = 0;

        for( ; j < css.length; j++ )
        {
            const jc = css[ j ]!;

            if( quote )
            {
                if( jc === '\\' ){ j++ }
                else if( jc === quote ){ quote = '' }
            }
            else if( jc === '"' || jc === '\'' ){ quote = jc }
            else if( jc === '(' ){ depth++ }
            else if( jc === ')' && depth > 0 ){ depth-- }
            else if( !depth && ( jc === ';' || jc === '{' || jc === '}' ))
            {
                if( jc === ';' ){ j++ }

                break;
            }
        }

        return [ '', j ];
    });
}

export function measureUtf8Bytes( text: string ): number
{
    return UTF8_ENCODER
        ? UTF8_ENCODER.encode( text ).byteLength
        : unescape( encodeURIComponent( text )).length;
}

export function safeMatches( el: Element, selector: string ): boolean
{
    if( !selector ){ return false }

    try
    {
        return el.matches( selector );
    }
    catch
    {
        return false;
    }
}

export type ResolveAssetUrlOptions
    =
        {
            allowRelative   ? : boolean | undefined
            allowBlobAndFile? : boolean | undefined
            allowFragment   ? : boolean | undefined
        };

export function safeClosest( el: Element, selector: string ): Element | null
{
    if( !selector ){ return null }

    try
    {
        let cur: Element | null = el;

        while( cur )
        {
            const hit = cur.closest( selector );

            if( hit ){ return hit }

            if( cur.assignedSlot )
            {
                cur = cur.assignedSlot;
                continue;
            }

            const root = cur.getRootNode?.();
            cur        = root && ( root as ShadowRoot ).host instanceof Element ? ( root as ShadowRoot ).host : null;
        }

        return null;
    }
    catch
    {
        return null;
    }
}

function decodeBase64Utf8( b64: string ): string
{
    const bin = atob( b64.replace( /\s+/g, '' ));

    if( UTF8_DECODER )
    {
        const bytes = new Uint8Array( bin.length );

        for( let i = 0; i < bin.length; i++ ){ bytes[ i ] = bin.charCodeAt( i ) }

        return UTF8_DECODER.decode( bytes );
    }

    return decodeURIComponent( escape( bin ));
}

function encodeBase64Utf8( text: string ): string
{
    if( UTF8_ENCODER )
    {
        const bytes = UTF8_ENCODER.encode( text );
        let bin     = '';

        for( let i = 0; i < bytes.length; i++ ){ bin += String.fromCharCode( bytes[ i ]! ) }

        return btoa( bin );
    }

    return btoa( unescape( encodeURIComponent( text )));
}

function stripSvgCssExternalUrls( cssText: string ): string
{
    return stripCssImports( stripCssComments( cssText ))
        .replace( /expression\s*\(/gi, '' )
        .replace(
            /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"']*))\s*\)/gi,
            ( full: string, dq?: string, sq?: string, uq?: string ): string =>
            {
                const raw     = ( dq ?? sq ?? uq ?? '' ).trim();
                const compact = raw.replace( /[\u0000-\u0020]+/g, '' );

                return compact.startsWith( '#' ) || SAFE_RASTER_DATA_URL_RE.test( compact ) ? full : 'none';
            }
        )
        .replace(
            /(?:-webkit-)?image-set\s*\(([^)]*)\)/gi,
            ( full: string, inner: string ): string =>
            {
                const safe = inner.replace( /"([^"]*)"|'([^']*)'/g, ( q: string, dq?: string, sq?: string ): string =>
                {
                    const raw     = ( dq ?? sq ?? '' ).trim();
                    const compact = raw.replace( /[\u0000-\u0020]+/g, '' );

                    return compact.startsWith( '#' ) || SAFE_RASTER_DATA_URL_RE.test( compact ) ? q : '""';
                });

                return /""/.test( safe ) ? 'none' : full;
            }
        );
}

function sanitizeSvgDataUrl( rawUrl: string ): string
{
    const commaIdx = rawUrl.indexOf( ',' );

    if( commaIdx < 0 ){ return '' }

    const header  = rawUrl.slice( 0, commaIdx ).replace( /[\u0000-\u0020]+/g, '' );
    const payload = rawUrl.slice( commaIdx + 1 );
    const match   = SVG_DATA_URL_RE.exec( `${header},${payload}` );

    if( !match ){ return '' }

    const isBase64 = /;base64(?:$|;)/i.test( match[ 1 ] ?? '' );
    let svgText    = '';

    try
    {
        if( isBase64 )
        {
            svgText = decodeBase64Utf8( match[ 2 ] ?? '' );
        }
        else
        {
            try
            {
                svgText = decodeURIComponent( match[ 2 ] ?? '' );
            }
            catch
            {
                svgText = match[ 2 ] ?? '';
            }
        }
    }
    catch
    {
        return '';
    }

    if( !svgText.trim() || typeof DOMParser === 'undefined' ){ return '' }

    const parser         = new DOMParser();
    let root: Element | null = null;

    try
    {
        const xmlDoc  = parser.parseFromString( svgText, 'image/svg+xml' );
        const xmlRoot = !xmlDoc.querySelector( 'parsererror' ) && xmlDoc.documentElement;
        let cand: Element | null = xmlRoot && xmlRoot.tagName.toLowerCase() === 'svg' ? xmlRoot : null;

        if( !cand )
        {
            const htmlDoc = parser.parseFromString( svgText, 'text/html' );
            cand          = htmlDoc.body?.firstElementChild ?? null;
        }

        if( cand && cand.tagName.toLowerCase() === 'svg' ){ root = cand }
    }
    catch
    {
        return '';
    }

    if( !root ){ return '' }

    const walk = ( el: Element ): void =>
    {
        const animTarget = /^(?:animate|set|animatemotion|animatetransform)$/i.test( el.tagName )
            ? ( el.getAttribute( 'attributeName' ) ?? '' ).trim().toLowerCase()
            : '';

        if( animTarget && ( animTarget.startsWith( 'on' ) || animTarget === 'style' || animTarget === 'formaction' || animTarget.startsWith( 'xlink:' ) || SVG_URL_ATTR_RE.test( animTarget )))
        {
            el.remove();

            return;
        }

        for( const attr of Array.from( el.attributes ))
        {
            const lc         = attr.name.toLowerCase();
            const compactVal = attr.value.replace( /[\u0000-\u0020]+/g, '' );

            if(
                lc.startsWith( 'on' ) ||
                ( SVG_URL_ATTR_RE.test( lc ) && !compactVal.startsWith( '#' ) && !SAFE_RASTER_DATA_URL_RE.test( compactVal )) ||
                ( SVG_PAINT_ATTR_RE.test( lc ) && /url\s*\(/i.test( compactVal ) && Array.from( compactVal.matchAll( /url\s*\(([^)]*)\)/gi )).some(( m ) => !/^['"]?#/.test( m[ 1 ] ?? '' )))
            )
            {
                el.removeAttribute( attr.name );
            }
            else if( lc === 'style' )
            {
                const clean = stripSvgCssExternalUrls( attr.value );

                if( clean !== attr.value ){ el.setAttribute( attr.name, clean ) }
            }
        }

        if( el.tagName.toLowerCase() === 'style' && el.textContent )
        {
            el.textContent = stripSvgCssExternalUrls( el.textContent );
        }

        for( const child of Array.from( el.children ))
        {
            if( SVG_DANGEROUS_TAG_RE.test( child.tagName )){ child.remove() }
            else { walk( child ) }
        }
    };

    walk( root );
    const serialized = typeof XMLSerializer !== 'undefined'
        ? new XMLSerializer().serializeToString( root )
        : root.outerHTML;
    const cleanSvg = serialized.replace( /<(script|foreignobject|iframe|object|embed)\b[\s\S]*?(?:<\/\1>|\/>)/gi, '' );

    if( !cleanSvg ){ return '' }

    return `data:image/svg+xml;base64,${encodeBase64Utf8( cleanSvg )}`;
}

export function resolveAssetUrl(
    rawUrl: string,
    baseHref?: string | null,
    options?: ResolveAssetUrlOptions
): string
{
    const trimmed = rawUrl.trim();

    if( !trimmed ){ return '' }

    if( trimmed.startsWith( '#' )){ return ( options?.allowFragment ?? true ) ? trimmed : '' }

    const compact = trimmed.replace( /[\u0000-\u0020]+/g, '' );
    const lower   = compact.toLowerCase();

    if( lower.startsWith( 'javascript:' ) || lower.startsWith( 'vbscript:' )){ return '' }

    if( lower.startsWith( 'data:' ))
    {
        if( SAFE_RASTER_DATA_URL_RE.test( compact )){ return compact }

        if( lower.startsWith( 'data:image/svg+xml' )){ return sanitizeSvgDataUrl( trimmed ) }

        return '';
    }

    const allowRelative    = options?.allowRelative ?? true;
    const allowBlobAndFile = options?.allowBlobAndFile ?? true;

    if(
        !allowRelative
        && !/^https?:\/\//i.test( compact )
        && !( allowBlobAndFile && /^(?:blob|file):/i.test( compact ))
    )
    {
        return '';
    }

    const docBase = typeof document !== 'undefined' && document.baseURI && !document.baseURI.startsWith( 'about:' )
        ? document.baseURI
        : 'http://localhost/';
    const tb      = baseHref?.trim() ?? '';

    try
    {
        const resolved = new URL( trimmed, tb && !tb.startsWith( 'about:' ) ? tb : docBase );
        const protoOk  = allowBlobAndFile
            ? /^(?:https?|blob|file):$/i.test( resolved.protocol )
            : /^https?:$/i.test( resolved.protocol );

        return protoOk ? resolved.toString() : '';
    }
    catch
    {
        return '';
    }
}

function rewriteImageSetUrls(
    cssValue: string,
    baseHref?: string | null,
    options?: ResolveAssetUrlOptions
): string
{
    if( !/image-set\s*\(/i.test( cssValue )){ return cssValue }

    return scanCssOutsideQuotes( cssValue, ( ch, i ) =>
    {
        if(( ch !== 'i' && ch !== 'I' && ch !== '-' ) || ( i > 0 && /[\w-]/.test( cssValue[ i - 1 ]! ))){ return null }

        const match = /^(?:-\w+-)?image-set\s*\(/i.exec( cssValue.slice( i ));

        if( !match ){ return null }

        const prefix    = match[ 0 ];
        const bodyStart = i + prefix.length;
        let j           = bodyStart;
        let depth       = 1;
        let quote       = '';

        for( ; j < cssValue.length && depth > 0; j++ )
        {
            const jc = cssValue[ j ]!;

            if( quote )
            {
                if( jc === '\\' && j + 1 < cssValue.length ){ j++ }
                else if( jc === quote ){ quote = '' }
            }
            else if( jc === '"' || jc === '\'' ){ quote = jc }
            else if( jc === '(' ){ depth++ }
            else if( jc === ')' ){ depth-- }
            else if( depth === 1 && ( jc === ';' || jc === '{' || jc === '}' )){ break }
        }

        const hasClose = depth === 0;
        const body     = cssValue.slice( bodyStart, hasClose ? j - 1 : j );
        const safeBody = splitTopLevel( body, ',' ).map(( part ) =>
            part.replace(
                /^(\s*)(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)')/,
                ( _tok: string, lead: string, dq?: string, sq?: string ): string =>
                {
                    const raw      = ( dq ?? sq ?? '' ).trim();
                    const resolved = resolveAssetUrl( raw, baseHref, options );

                    return `${lead}${resolved ? `url("${resolved.replace( /\\/g, '\\\\' ).replace( /"/g, '\\"' )}")` : 'url("")'}`;
                }
            )
        ).join( ',' );

        return [ `${prefix}${safeBody}${hasClose ? ')' : ''}`, j ];
    });
}

export function rewriteCssUrls(
    cssValue: string,
    baseHref?: string | null,
    options?: ResolveAssetUrlOptions
): string
{
    if( !cssValue ){ return '' }

    const rewrittenUrls = stripCssImports( stripCssComments( cssValue )).replace(
        /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"']*))\s*\)/gi,
        ( full: string, dq?: string, sq?: string, uq?: string ): string =>
        {
            const raw = ( dq ?? sq ?? uq ?? '' ).trim();

            if( raw.startsWith( '#' ) && ( options?.allowFragment ?? true )){ return full }

            const resolved = resolveAssetUrl( raw, baseHref, options );

            return resolved ? `url("${resolved.replace( /\\/g, '\\\\' ).replace( /"/g, '\\"' )}")` : 'url("")';
        }
    );

    return rewriteImageSetUrls( rewrittenUrls, baseHref, options );
}

const FONT_FACE_PROPS         = /* @__PURE__ */ new Set<string>(
    (
        'font-family,src,font-weight,font-style,font-stretch,font-display,unicode-range,font-variation-settings,'
        + 'font-feature-settings,ascent-override,descent-override,line-gap-override,size-adjust'
    ).split( ',' )
);
const SAFE_FONT_DATA_URL_RE   = /^data:(?:font\/[\w.+-]+|application\/(?:x-)?font(?:-[\w.+-]+)?|application\/vnd\.ms-fontobject|application\/octet-stream)(?:;[\w=.+-]+)*,[A-Za-z0-9+/=%._~-]*$/i;
const FONT_FACE_BLOCK_RE      = /@font-face\s*\{([^{}]*)\}/gi;
const FONT_URL_FN_RE          = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"']*))\s*\)/i;
const LOCAL_FONT_FN_RE        = /^local\(\s*(?:"[^"\\{};\n\r()]*"|'[^'\\{};\n\r()]*'|[A-Za-z0-9 _.-]+)\s*\)$/i;
const FONT_SRC_TAIL_RE        = /^(?:(?:format|tech)\([^()]*\)\s*)+$/i;
const UNSAFE_FONT_VALUE_RE    = /[{}<>\\]|expression\s*\(|javascript:|@import|url\(/i;

export type FontFaceSanitizeOptions
    =
        {
            baseHref?       : string | null | undefined
            sameOriginOnly? : boolean | undefined
            allowRelative?  : boolean | undefined
            maxBytes?       : number | undefined
        };

function hasBalancedCssDelims( value: string ): boolean
{
    let quote = '';
    let depth = 0;

    for( let i = 0; i < value.length; i++ )
    {
        const ch = value[ i ]!;

        if( ch === '\n' || ch === '\r' || ch === '\f' ){ return false }

        if( quote )
        {
            if( ch === '\\' )
            {
                if( i + 1 >= value.length ){ return false }

                i++;
            }
            else if( ch === quote )
            {
                quote = '';
            }
        }
        else if( ch === '\\' )
        {
            if( i + 1 >= value.length ){ return false }

            i++;
        }
        else if( ch === '"' || ch === '\'' )
        {
            quote = ch;
        }
        else if( ch === '(' )
        {
            depth++;
        }
        else if( ch === ')' )
        {
            if( --depth < 0 ){ return false }
        }
    }

    return quote === '' && depth === 0;
}

function splitTopLevel( input: string, sep: string ): string[]
{
    const out: string[] = [];
    let depth           = 0;
    let quote           = '';
    let start           = 0;

    for( let i = 0; i < input.length; i++ )
    {
        const ch = input[ i ]!;

        if( quote )
        {
            if( ch === '\\' ){ i++ }
            else if( ch === quote ){ quote = '' }
        }
        else if( ch === '"' || ch === '\'' ){ quote = ch }
        else if( ch === '(' ){ depth++ }
        else if( ch === ')' && depth > 0 ){ depth-- }
        else if( ch === sep && depth === 0 )
        {
            out.push( input.slice( start, i ));
            start = i + 1;
        }
    }

    out.push( input.slice( start ));

    return out;
}

function resolveFontUrl( raw: string, opts: FontFaceSanitizeOptions ): string
{
    const compact = raw.replace( /[\u0000-\u0020]+/g, '' );

    if( opts.allowRelative === false && !/^https?:\/\//i.test( compact )){ return '' }

    const tb   = opts.baseHref?.trim() ?? '';
    const base = tb && !tb.startsWith( 'about:' )
        ? tb
        : ( typeof document !== 'undefined' && document.baseURI && !document.baseURI.startsWith( 'about:' ) ? document.baseURI : 'http://localhost/' );

    try
    {
        const url = new URL( raw, base );

        if( !/^https?:$/i.test( url.protocol )){ return '' }

        if( opts.sameOriginOnly && typeof location !== 'undefined' && url.origin !== location.origin ){ return '' }

        return url.toString();
    }
    catch
    {
        return '';
    }
}

function sanitizeFontSource( source: string, opts: FontFaceSanitizeOptions ): string
{
    const src = source.trim();

    if( !src || !hasBalancedCssDelims( src )){ return '' }

    const match = FONT_URL_FN_RE.exec( src );

    if( !match ){ return LOCAL_FONT_FN_RE.test( src ) ? src : '' }

    const raw     = ( match[ 1 ] ?? match[ 2 ] ?? match[ 3 ] ?? '' ).trim();
    const compact = raw.replace( /[\u0000-\u0020]+/g, '' );
    const url     = /^data:/i.test( compact )
        ? ( SAFE_FONT_DATA_URL_RE.test( compact ) ? compact : '' )
        : resolveFontUrl( raw, opts );
    const tail    = src.slice( match.index + match[ 0 ].length ).trim();

    if( !url || match.index > 0 || ( tail && !FONT_SRC_TAIL_RE.test( tail ))){ return '' }

    return `url("${url.replace( /\\/g, '\\\\' ).replace( /"/g, '\\"' )}")${tail ? ` ${tail}` : ''}`;
}

export function sanitizeFontFaceCss( css: string, opts: FontFaceSanitizeOptions = {}): string
{
    if( !css || !/@font-face/i.test( css )){ return '' }

    const maxBytes = opts.maxBytes ?? DEFAULT_MAX_FONT_FACE_BYTES;
    let out        = '';
    let bytes      = 0;

    for( const block of stripCssComments( css ).matchAll( FONT_FACE_BLOCK_RE ))
    {
        const decls: string[] = [];
        let family            = '';
        let src               = '';

        for( const decl of splitTopLevel( block[ 1 ] ?? '', ';' ))
        {
            const idx  = decl.indexOf( ':' );
            const prop = idx > 0 ? decl.slice( 0, idx ).trim().toLowerCase() : '';
            const val  = idx > 0 ? decl.slice( idx + 1 ).replace( /\s*!important\s*$/i, '' ).trim() : '';

            if( !val || !FONT_FACE_PROPS.has( prop )){ continue }

            if( prop === 'src' )
            {
                src = splitTopLevel( val, ',' ).map(( part ) => sanitizeFontSource( part, opts )).filter( Boolean ).join( ',' );
            }
            else if( !UNSAFE_FONT_VALUE_RE.test( val ) && hasBalancedCssDelims( val ))
            {
                if( prop === 'font-family' ){ family = val }
                else { decls.push( `${prop}:${val}` ) }
            }
        }

        if( !family || !src ){ continue }

        const rule     = `@font-face{font-family:${family};src:${src}${decls.length ? `;${decls.join( ';' )}` : ''}}`;
        const ruleSize = measureUtf8Bytes( rule );

        if( bytes + ruleSize > maxBytes ){ continue }

        out   += rule;
        bytes += ruleSize;
    }

    return out;
}

function normalizeFontFamily( family: string ): string
{
    return family.trim().replace( /^["']|["']$/g, '' ).trim().toLowerCase();
}

function readActiveFontFamilies(): Set<string>
{
    const families = new Set<string>();

    try
    {
        ( document.fonts as FontFaceSet | undefined )?.forEach?.(( face: FontFace ) =>
        {
            if( face.status === 'loaded' || face.status === 'loading' ){ families.add( normalizeFontFamily( face.family )) }
        });
    }
    catch
    {
        // FontFaceSet is optional and may throw in locked-down hosts
    }

    return families;
}

export function collectFontFaceCss( opts: FontFaceSanitizeOptions = {}): string
{
    if( typeof document === 'undefined' ){ return '' }

    const sheets: CSSStyleSheet[] = [];

    if( document.styleSheets ){ sheets.push( ...Array.from( document.styleSheets )) }

    try
    {
        if( document.adoptedStyleSheets ){ sheets.push( ...Array.from( document.adoptedStyleSheets )) }
    }
    catch
    {
        // adoptedStyleSheets may be unavailable or throw in locked-down hosts
    }

    if( sheets.length === 0 ){ return '' }

    const maxBytes = opts.maxBytes ?? DEFAULT_MAX_FONT_FACE_BYTES;
    const active   = readActiveFontFamilies();
    const seen     = new Set<string>();
    let out        = '';
    let bytes      = 0;

    const visit = ( rules: CSSRuleList, baseHref: string | null, depth: number ): void =>
    {
        for( const rule of Array.from( rules ))
        {
            if( rule.type === 5 )
            {
                const css    = sanitizeFontFaceCss( rule.cssText, {
                    baseHref       : baseHref,
                    sameOriginOnly : opts.sameOriginOnly ?? false,
                    allowRelative  : opts.allowRelative,
                    maxBytes       : maxBytes - bytes
                });
                const family = /font-family:([^;}]+)/.exec( css )?.[ 1 ];

                if( !css || seen.has( css ) || ( active.size > 0 && family && !active.has( normalizeFontFamily( family )))){ continue }

                seen.add( css );
                out   += css;
                bytes += measureUtf8Bytes( css );
            }
            else if( depth < 8 )
            {
                const nested = ( rule as CSSImportRule ).styleSheet;
                const media  = rule.type === 4 ? ( rule as CSSMediaRule ).media?.mediaText : '';

                if( media && typeof window !== 'undefined' && typeof window.matchMedia === 'function' && !window.matchMedia( media ).matches ){ continue }

                try
                {
                    if( nested?.cssRules ){ visit( nested.cssRules, nested.href ?? baseHref, depth + 1 ) }
                    else if(( rule as CSSGroupingRule ).cssRules ){ visit(( rule as CSSGroupingRule ).cssRules, baseHref, depth + 1 ) }
                }
                catch
                {
                    // Cross-origin @import rules throw SecurityError on cssRules access
                }
            }
        }
    };

    for( const sheet of sheets )
    {
        try
        {
            if( !sheet.disabled && sheet.cssRules ){ visit( sheet.cssRules, sheet.href ?? document.baseURI, 0 ) }
        }
        catch
        {
            // Cross-origin stylesheets throw SecurityError on cssRules access
        }
    }

    return out;
}
