import { OP_NAMES, STYLE_PROP_KEYS, parseReplayRecordingInput } from '../codec';
import { INTERACTIVE_TAGS } from '../constants';
import { resolveAssetUrl, rewriteCssUrls } from '../styles';
import type { ResolveAssetUrlOptions } from '../styles';
import type
{
    ReplayBinaryInput,
    ReplayEvent,
    ReplayFrameInput,
    ReplayRecording,
    VisualBox,
    VisualStyleRecord
}
    from '../types';

export type BoxRectTuple       = readonly [ number, number, number, number ];
export type ScrollWriteTuple   = readonly [ HTMLElement, number, number ];
export type PendingScrollTuple = readonly [ number, HTMLElement, number, number ];
export type AssetUrlResolver   = ( url: string ) => string;

export const isArr = Array.isArray;
export const toArr = Array.from;
export const isFin = Number.isFinite;
export const { abs, max, min, round } = Math;

export const clamp   = ( v: number, lo: number, hi: number ): number => max( lo, min( hi, v ));
export const low     = ( s: string ): string => s.toLowerCase();
export const nowMs   = (): number => performance.now();
export const setAttr = ( el: Element, k: string, v: string ): void => el.setAttribute( k, v );
export const getAttr = ( el: Element, k: string ): string | null => el.getAttribute( k );
export const setTxt  = ( el: Node, v: string ): void => { el.textContent = v };
export const setDisp = ( el: HTMLElement, on: boolean ): void => { el.style.display = on ? 'block' : 'none' };
export const addEl   = ( p: Node, c: Node ): Node => p.appendChild( c );
export const clrEl   = ( el: Element | ShadowRoot, ...nodes: Node[]): void => el.replaceChildren( ...nodes );
export const onEv    = ( t: EventTarget, ev: string, fn: EventListener ): void => t.addEventListener( ev, fn );

export const [
    T_SNAP, T_PATCH, , T_CLICK, , T_RESIZE, T_INPUT, T_ERR, T_ANIM, T_FLAW
] = OP_NAMES;

export const SVG_NS             = 'http://www.w3.org/2000/svg';
export const XLINK_NS           = 'http://www.w3.org/1999/xlink';
export const RP_PFX             = 'data-replay-';
export const ATTR_SENTINEL      = 'data-ss';
export const ATTR_SVG           = `${RP_PFX}svg`;
export const ATTR_TEXT          = `${RP_PFX}text`;
export const ATTR_INLINE        = `${RP_PFX}inline`;
export const ATTR_SIZED         = `${RP_PFX}s`;
export const ATTR_PH            = `${RP_PFX}placeholder`;
export const ATTR_IGNORE        = `${RP_PFX}ignore`;
export const ATTR_HOVER         = `${RP_PFX}hover`;
export const INLINE_PLACEHOLDER = '\uFFFC';
export const SPEED_OPTIONS      = [ -2, -1, -0.5, 0.5, 1, 2, 4, 8 ] as const;
export const isPh               = ( el: Element ): boolean => getAttr( el, ATTR_PH ) === '1';
export const isSizedInlineBox   = ( box: VisualBox ): boolean => Boolean( box.svg || low( box.tag ) === 'img' );

const makeSet          = ( raw: string ): Set<string> => new Set( raw.split( ' ' ));
const makeCanonicalMap = ( raw: string ): Map<string, string> =>
    new Map( raw.split( ' ' ).map(( s ) => [ low( s ), s ]));

const SVG_TEXT_RAW               = 'text tspan title desc';
const SVG_URL_RAW                = 'fill stroke clip-path mask';
export const VOID_STAGE_TAGS     = /* @__PURE__ */ makeSet( 'img input textarea select hr progress meter' );
const SVG_TEXT_CONTAINER_TAGS    = /* @__PURE__ */ makeSet( SVG_TEXT_RAW );
const SVG_URL_REF_ATTRS          = /* @__PURE__ */ makeSet( SVG_URL_RAW );

const CANONICAL_SVG_TAGS = /* @__PURE__ */ makeCanonicalMap(
    `svg g path circle ellipse line polyline polygon rect defs linearGradient radialGradient stop clipPath mask pattern symbol use ${SVG_TEXT_RAW}`
);

const CANONICAL_SVG_ATTRS = /* @__PURE__ */ makeCanonicalMap(
    `id viewBox width height x y x1 y1 x2 y2 cx cy r rx ry d points fill-opacity fill-rule stroke-width stroke-linecap stroke-linejoin stroke-miterlimit stroke-dasharray stroke-dashoffset stroke-opacity opacity transform gradientUnits gradientTransform patternUnits patternTransform spreadMethod offset stop-color stop-opacity clipPathUnits clip-rule maskUnits maskContentUnits preserveAspectRatio text-anchor dominant-baseline font-size font-family font-weight letter-spacing dx dy role aria-label aria-hidden focusable vector-effect color ${SVG_URL_RAW}`
);

const STYLE_CSS_OVERRIDES: Record<string, string> =
{
    bg            : 'background-color',
    bgImage       : 'background-image',
    bgClip        : 'background-clip',
    textFillColor : '-webkit-text-fill-color',
    radius        : 'border-radius',
    shadow        : 'box-shadow'
};

const STYLE_CSS_PROPS = /* @__PURE__ */ STYLE_PROP_KEYS.map(
    ( k ) => STYLE_CSS_OVERRIDES[ k ] ?? k.replace( /[A-Z]/g, ( m ) => '-' + low( m ))
);

const DISALLOWED_AT_RULE_RE  = /@(?:import|charset|namespace)\b|@[A-Za-z0-9_-]*\\|@\s*\\/i;
const UNSAFE_CSS_VALUE_RE    = /[{}]|expression\s*\(|url\s*\(\s*['"]?\s*(?:javascript|vbscript|data:(?!image\/(?:png|jpeg|gif|webp|avif);base64,|image\/svg\+xml))/i;
const SAFE_DATA_IMAGE_URL_RE = /url\(\s*(?:"data:image\/[^"]*"|'data:image\/[^']*'|data:image\/[^)"'\s]*)\s*\)/gi;
const SAFE_DATA_IMAGE_STR_RE = /(?:"data:image\/[^"]*"|'data:image\/[^']*')/gi;
const IMAGE_SET_RE           = /(?:-webkit-)?image-set\s*\(/i;
const IMAGE_SET_SPACE_RE     = /(?:-webkit-)?image-set\s+\(/i;
const SAFE_IMAGE_TYPE_RE     = /\btype\(\s*(?:"image\/[a-z0-9.+-]+"|'image\/[a-z0-9.+-]+')\s*\)/gi;
const UNSAFE_SVG_STYLE_RE    = /[{}]|expression\s*\(|\bposition\s*:\s*(?:fixed|sticky|absolute)\b|\bz-index\s*:/i;
const SVG_URL_TOKEN_RE       = /("[^"]*"|'[^']*')|(?<![A-Za-z0-9_-])url\s*\(\s*(?:"([^"]*)"|'([^']*)'|([^"')]*))\s*\)|(?<![A-Za-z0-9_-])url\s*\(/gi;
const URL_CALL_RE            = /url\s*\(/i;
const BALANCED_URL_RE        = /url\(\s*(?:"[^"]*"|'[^']*'|[^)"']*)\s*\)/gi;
const RESOLVED_CSS_URL_RE    = /url\(\s*"((?:\\.|[^"\\])*)"\s*\)/g;
const SAFE_FONT_DATA_URL_RE  = /^data:(?:font\/[\w.+-]+|application\/(?:x-)?font(?:-[\w.+-]+)?|application\/vnd\.ms-fontobject|application\/octet-stream)(?:;[\w=.+-]+)*,[A-Za-z0-9+/=%._~-]*$/i;
const FONT_SHORTHAND_SIZE_RE = /^([\s\S]*?(?:^|\s)(?:\d+(?:\.\d+)?(?:%|p[xtc]|r?em|in|[cm]m|ex|ch|v[wh]|vmin|vmax)|(?:x{1,3}-)?(?:small|large)|medium|smaller|larger)(?:\s*\/\s*\S+)?\s+)([\s\S]+)$/i;

const MASK_COMPOSITE_WEBKIT: Record<string, string> =
{
    add       : 'source-over',
    subtract  : 'source-out',
    intersect : 'source-in',
    exclude   : 'xor'
};

export const CHROME_CSS
    = '@,@>footer,@ .c5,@ .c6{display:flex}'
    + '@,@>footer{flex-direction:column}'
    + '@ .c5,@ .c6,? [~placeholder]{align-items:center}'
    + ':where(? [data-box-id]),@ [~stage-wrap],@ .c1,?>.c3,? [data-ss],? [~flaw-ring],? [~click-ripple],@ [~banner],@ [~tooltip],@ .p0,?{position:absolute}'
    + '? [~flaw-ring],? [~click-ripple],@ .p0{^radius:50%}'
    + '@,@>.c0,@ [~stage-wrap],?{overflow:hidden}'
    + '@,@>.c0,?.ac,@ .c5{position:relative}'
    + '@,@>.c0,@>footer{`#0f172a}'
    + '@,@ [~banner],@>footer button,@>footer select,@ [~tooltip]>b{color:#fff}'
    + '@ .p0,@ [~tooltip]{transform:translateX(-50%)}'
    + '@{width:100%;height:100%;font:12px system-ui,sans-serif;^radius:12px;border:1px solid #1e293b;user-select:none}'
    + '@.fs{position:fixed;inset:0;width:100vw;height:100vh;z-index:2147483646;^radius:0}'
    + '@.pa ?,@.pa ? *{animation-play-state:paused!important}'
    + '@>.c0{flex:1;min-height:240px}'
    + '@ [~stage-wrap],@ .c1{inset:0}'
    + '?{left:50%;top:50%;flex-shrink:0;`#fff;^radius:6px;container-type:size;container-name:replay-stage}'
    + ':where(?){color:#000;font:16px serif;line-height:normal;text-align:initial;letter-spacing:normal;text-transform:none;white-space:normal}'
    + '?.ac{left:auto;top:auto;margin:16px auto}'
    + '?>.c2{z-index:2147483638}'
    + '?>.c3{left:0;top:0;width:22px;height:22px;z-index:2147483640;transform:translate3d(-100px,-100px,0)}'
    + ':where(?,? *),@ [~banner],@ [~tooltip],@ .c1{pointer-events:none}'
    + ':where(? [data-box-id]){box-sizing:border-box;margin:0;padding:0;border:0;`0 0;appearance:none}'
    + ':where(? button,? input,? textarea,? select){color:inherit;font:inherit;line-height:inherit;letter-spacing:inherit;text-transform:inherit;text-align:inherit}'
    + ':where(? ul,? ol,? li){list-style:none}'
    + ':where(? [~inline="1"]){position:static;left:auto;top:auto;width:auto;height:auto;display:inline}'
    + ':where(? [~inline="1"][~s="1"]){display:inline-block;flex-shrink:0}'
    + ':where(? input[type="checkbox"],? input[type="radio"],? input[type="range"],? progress,? meter){appearance:auto}'
    + '? [~placeholder]{display:flex!important;justify-content:center;padding:4px;`#1e293b59!important;border:1px dashed #94a3b8!important;color:#94a3b8!important;font:11px monospace!important;overflow:hidden!important;white-space:nowrap;text-overflow:ellipsis}'
    + '? [~svg],? [~svg]>svg,@ [~tooltip]>b{display:block}'
    + '? [~svg],? [~svg]>svg{width:100%;height:100%}'
    + '? [data-ss]{width:1px;height:1px;visibility:hidden}'
    + '? [~flaw-ring]{width:36px;height:36px;margin:-18px 0 0 -18px;border:2px solid #06b6d4;`#06b6d433}'
    + '? [~flaw-ring="high"]{^color:#f59e0b;`#f59e0b33}'
    + '? [~click-ripple]{width:28px;height:28px;margin:-14px 0 0 -14px;border:2px solid #ef4444;`#ef444447;z-index:2147483639;transition:.38s ease-out;transform:scale(.3)}'
    + '@ [~banner],@ [~tooltip]{z-index:2147483645;`#1e293bf2}'
    + '@ [~banner]{left:12px;right:12px;bottom:12px;border:1px solid #ef4444;padding:10px 14px;^radius:8px;font:12px monospace}'
    + '@ [~banner].t1{^color:#f59e0b}'
    + '@ [~banner].t2{^color:#06b6d4}'
    + '@>footer{gap:8px;padding:10px 14px;^top:1px solid #1e293b}'
    + '@ .c5{height:22px}'
    + '@ .c5>input{width:100%;cursor:pointer;accent-color:#3b82f6;margin:0}'
    + '@ .c6{gap:6px;flex-wrap:wrap}'
    + '@ .c7{justify-content:space-between}'
    + '@>footer button,@>footer select{`#1e293b;border:1px solid #334155;^radius:5px;padding:4px 8px;font:600 11px system-ui,sans-serif;cursor:pointer}'
    + '@>footer button:disabled{opacity:.5}'
    + '@ .b1{`#3b82f6;border:0;padding:5px 11px;font-size:12px}'
    + '@ .on{^color:#3b82f6}'
    + '@ .b2{color:#f59e0b}'
    + '@ .b2.on{^color:#f59e0b}'
    + '@ .b3{`#334155}'
    + '@.fs .b3{`#ef4444}'
    + '@ .c8,@ [~tooltip]{font:11px monospace;color:#94a3b8}'
    + '@ .p0{top:5px;width:7px;height:7px;padding:0;pointer-events:auto}'
    + '@ .p5,@ .p4{width:9px;height:9px;^color:#fff}'
    + '@ .p1,@ .p4{^radius:2px}'
    + '@ .p5{top:2px;`#ef4444}'
    + '@ .p4{top:3px;`#f59e0b;transform:translateX(-50%) rotate(45deg)}'
    + '@ .p3{^color:#06b6d4;`#06b6d4}'
    + '@ .p2{top:6px;width:6px;height:6px;^color:#3b82f6;`#3b82f6}'
    + '@ .p1{width:5px;height:8px;^color:#a855f7;`#a855f7}'
    + '@ [~tooltip]{bottom:28px;left:0;border:1px solid #334155;^radius:6px;padding:4px 8px;white-space:pre}';

export const ANIM_SRC_KEYS = 'opacity transform bg color filter shadow'.split( ' ' ) as ReadonlyArray<'opacity' | 'transform' | 'bg' | 'color' | 'filter' | 'shadow'>;
export const ANIM_CSS_KEYS = 'opacity transform backgroundColor color filter boxShadow'.split( ' ' ) as ReadonlyArray<'opacity' | 'transform' | 'backgroundColor' | 'color' | 'filter' | 'boxShadow'>;

export function toggleAttr( el: Element | null, name: string, on: boolean, val = '1' ): void
{
    if( el )
    {
        if( on ){ setAttr( el, name, val ) }
        else { el.removeAttribute( name ) }
    }
}

export const toggleCls = ( el: Element | null, cls: string, on: boolean ): void =>
{
    el?.classList.toggle( cls, on );
};

export function setBoxPos( el: HTMLElement, x?: number, y?: number, w?: number, h?: number, expandWidth?: boolean ): void
{
    const s = el.style;

    if( x !== undefined ){ s.left = `${x}px` }

    if( y !== undefined ){ s.top = `${y}px` }

    if( w !== undefined )
    {
        s.width    = expandWidth ? 'max-content' : `${w}px`;
        s.minWidth = expandWidth ? `${w}px` : '';
    }

    if( h !== undefined ){ s.height = `${h}px` }
}

export function setAnimStyles( el: HTMLElement, vals: readonly string[] = []): void
{
    for( let i = 0; i < 6; i++ ){ el.style[ ANIM_CSS_KEYS[ i ]! ] = vals[ i ] ?? '' }
}

export function mkEl<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    attrs?: Record<string, string>
): HTMLElementTagNameMap[ K ]
{
    const el = document.createElement( tag );

    if( attrs )
    {
        for( const [ k, v ] of Object.entries( attrs )){ setAttr( el, k, v ) }
    }

    return el;
}

export const mkDiv     = ( cls?: string ): HTMLDivElement => mkEl( 'div', cls ? { class : cls } : undefined );
export const mkDataDiv = ( attr: string, val = '1' ): HTMLDivElement => mkEl( 'div', { [ `${RP_PFX}${attr}` ] : val });

export function mkBtn(
    text: string,
    onClick: ( e: MouseEvent ) => void,
    cls?: string
): HTMLButtonElement
{
    const btn = mkEl( 'button', cls ? { class : cls } : undefined );
    btn.type  = 'button';
    setTxt( btn, text );
    onEv( btn, 'click', onClick as EventListener );

    return btn;
}

export function clampPlaybackSpeed( rate: number ): number
{
    if( !isFin( rate ) || rate === 0 ){ return 1 }

    return rate < 0 ? clamp( rate, -2, -0.25 ) : clamp( rate, 0.25, 8 );
}

function cleanCss( raw: string, svgMode = false ): string
{
    let bad   = false;
    const out = raw.replace(
        /\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|["'\\@]/g,
        ( m ) =>
        {
            if( m[ 0 ] === '/' ){ return '' }

            if( m.length > 1 )
            {
                if( m.includes( '\\' )){ bad = true }

                return m;
            }

            if( m !== '@' || svgMode ){ bad = true }

            return m;
        }
    );

    return bad ? '' : out.trim();
}

const isBadCssVal = ( v: string ): boolean =>
    !v || DISALLOWED_AT_RULE_RE.test( v ) || UNSAFE_CSS_VALUE_RE.test( v ) || /;/.test( v.replace( SAFE_DATA_IMAGE_URL_RE, '' ).replace( SAFE_DATA_IMAGE_STR_RE, '' ));

function hasValidImageSets( value: string ): boolean
{
    if( !IMAGE_SET_RE.test( value )){ return true }

    if( IMAGE_SET_SPACE_RE.test( value )){ return false }

    let idx = 0;

    while( idx < value.length )
    {
        const rest  = value.slice( idx );
        const match = /(?:-webkit-)?image-set\(/i.exec( rest );

        if( !match ){ break }

        const start = idx + match.index + match[ 0 ].length;
        let depth   = 1;
        let quote   = '';
        let j       = start;

        for( ; j < value.length && depth > 0; j++ )
        {
            const ch = value[ j ]!;

            if( quote )
            {
                if( ch === '\\' && j + 1 < value.length ){ j++ }
                else if( ch === quote ){ quote = '' }
            }
            else if( ch === '"' || ch === '\'' ){ quote = ch }
            else if( ch === '(' ){ depth++ }
            else if( ch === ')' ){ depth-- }
        }

        if( depth !== 0 ){ return false }

        const body = value.slice( start, j - 1 ).trim();

        if( !body || /\\/.test( body ) || !URL_CALL_RE.test( body ) || /url\(\s*""\s*\)/i.test( body )){ return false }

        idx = j;
    }

    return true;
}

const unescapeCssQuoted = ( raw: string ): string => raw.replace( /\\([\s\S])/g, '$1' );
const escapeCssQuoted   = ( url: string ): string => url.replace( /\\/g, '\\\\' ).replace( /"/g, '\\"' );

function splitCssTopLevel( input: string, sep: string ): string[]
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

function invokeAssetUrlResolver( url: string, assetUrlResolver: AssetUrlResolver ): string
{
    try
    {
        const mapped = assetUrlResolver( url );

        return typeof mapped === 'string' ? mapped.trim() : '';
    }
    catch
    {
        return '';
    }
}

function remapAndRevalidateHttpUrl(
    url: string,
    assetUrlResolver: AssetUrlResolver,
    allowFragment: boolean
): string
{
    const mapped = invokeAssetUrlResolver( url, assetUrlResolver );

    if( !mapped ){ return '' }

    return resolveAssetUrl( mapped, undefined, {
        allowRelative    : true,
        allowBlobAndFile : false,
        allowFragment    : allowFragment
    });
}

export function resolvePlayerAssetUrl(
    rawUrl: string,
    baseHref?: string | null,
    urlOptions?: ResolveAssetUrlOptions,
    assetUrlResolver?: AssetUrlResolver
): string
{
    const validated = resolveAssetUrl( rawUrl, baseHref, urlOptions );

    if( !validated || !assetUrlResolver || !/^https?:\/\//i.test( validated )){ return validated }

    return remapAndRevalidateHttpUrl( validated, assetUrlResolver, urlOptions?.allowFragment ?? false );
}

function rewriteResolvedCssUrls(
    cssValue: string,
    assetUrlResolver: AssetUrlResolver,
    allowFragment: boolean
): string
{
    return cssValue.replace( RESOLVED_CSS_URL_RE, ( full, quotedUrl: string ) =>
    {
        const currentUrl = unescapeCssQuoted( quotedUrl );

        if( !/^https?:\/\//i.test( currentUrl )){ return full }

        const revalidated = remapAndRevalidateHttpUrl( currentUrl, assetUrlResolver, allowFragment );

        return revalidated ? `url("${escapeCssQuoted( revalidated )}")` : 'url("")';
    });
}

function resolveCssAssetUrls(
    cssValue: string,
    baseHref?: string,
    urlOptions?: ResolveAssetUrlOptions,
    assetUrlResolver?: AssetUrlResolver
): string
{
    const rewritten = rewriteCssUrls( cssValue, baseHref, urlOptions ).trim();

    return assetUrlResolver && rewritten
        ? rewriteResolvedCssUrls( rewritten, assetUrlResolver, urlOptions?.allowFragment ?? true )
        : rewritten;
}

function resolveFontAssetUrl( rawUrl: string, assetUrlResolver: AssetUrlResolver ): string
{
    const mapped = invokeAssetUrlResolver( rawUrl, assetUrlResolver );

    if( !mapped ){ return '' }

    const compact = mapped.replace( /[\u0000-\u0020]+/g, '' );

    if( /^data:/i.test( compact )){ return SAFE_FONT_DATA_URL_RE.test( compact ) ? compact : '' }

    return resolveAssetUrl( mapped, undefined, {
        allowRelative    : true,
        allowBlobAndFile : false,
        allowFragment    : false
    });
}

export function sanitizeStyleValue(
    rawValue: string | undefined,
    allowSafeUrls = false,
    baseHref?: string,
    urlOptions?: ResolveAssetUrlOptions,
    assetUrlResolver?: AssetUrlResolver
): string
{
    const s = rawValue ? cleanCss( rawValue ) : '';

    if( isBadCssVal( s )){ return '' }

    if( !allowSafeUrls ){ return ( URL_CALL_RE.test( s ) || IMAGE_SET_RE.test( s )) ? '' : s }

    if( !IMAGE_SET_RE.test( s ))
    {
        if( /["']|url\s*\(/i.test( s.replace( BALANCED_URL_RE, '' ))){ return '' }

        const n = resolveCssAssetUrls( s, baseHref, urlOptions, assetUrlResolver );

        if( isBadCssVal( n ) || n === 'url("")' ){ return '' }

        return n.replace( /url\(""\)/g, 'none' );
    }

    if( IMAGE_SET_SPACE_RE.test( s ) || /\\/.test( s )){ return '' }

    const n = resolveCssAssetUrls( s, baseHref, urlOptions, assetUrlResolver );

    if( isBadCssVal( n ) || !hasValidImageSets( n )){ return '' }

    const stripped = n.replace( BALANCED_URL_RE, '' ).replace( SAFE_IMAGE_TYPE_RE, '' );

    if( /["']|url\s*\(/i.test( stripped )){ return '' }

    return n;
}

export const unquoteFontFamily = ( raw: string ): string =>
    raw.trim().replace( /^(['"])([\s\S]*)\1$/, '$2' ).trim();

export const quoteFontFamily = ( name: string ): string => JSON.stringify( name );

export const rewriteFontFamilyList = ( val: string, map: ReadonlyMap<string, string> ): string =>
    map.size === 0
        ? val
        : ( val.match( /(?:[^,"']|"[^"]*"|'[^']*')+/g ) ?? []).map(( seg ) =>
        {
            const t = seg.trim();
            const s = t && map.get( low( unquoteFontFamily( t )));

            return s ? quoteFontFamily( s ) : t;
        }).filter( Boolean ).join( ', ' );

const rewriteFontShorthand = ( val: string, map: ReadonlyMap<string, string> ): string =>
{
    const m = map.size > 0 ? FONT_SHORTHAND_SIZE_RE.exec( val ) : null;

    return m ? `${m[ 1 ]!}${rewriteFontFamilyList( m[ 2 ]!, map )}` : val;
};

export function scopeFontFaceRule(
    rule: string,
    fontPrefix: string,
    scopedFontFamilies: Map<string, string>,
    assetUrlResolver?: AssetUrlResolver
): string
{
    const m = /^@font-face\{font-family:([^;}]+);/.exec( rule );
    const r = m ? unquoteFontFamily( m[ 1 ]! ) : '';

    if( !r || !rule.endsWith( '}' )){ return '' }

    let body = rule.slice( m![ 0 ].length, -1 );

    if( assetUrlResolver )
    {
        const decls     = splitCssTopLevel( body, ';' );
        const nextDecls : string[] = [];
        let hasValidSrc = false;

        for( const decl of decls )
        {
            if( decl.startsWith( 'src:' ))
            {
                const keptParts: string[] = [];

                for( const part of splitCssTopLevel( decl.slice( 4 ), ',' ))
                {
                    const srcMatch = /^url\(\s*"((?:\\.|[^"\\])*)"\s*\)(.*)$/.exec( part );

                    if( !srcMatch )
                    {
                        if( part ){ keptParts.push( part ) }

                        continue;
                    }

                    const rawUrl = unescapeCssQuoted( srcMatch[ 1 ]! );
                    const tail   = srcMatch[ 2 ] ?? '';

                    if( !/^https?:\/\//i.test( rawUrl ))
                    {
                        keptParts.push( part );
                        continue;
                    }

                    const resolved = resolveFontAssetUrl( rawUrl, assetUrlResolver );

                    if( resolved ){ keptParts.push( `url("${escapeCssQuoted( resolved )}")${tail}` ) }
                }

                if( keptParts.length === 0 ){ return '' }

                hasValidSrc = true;
                nextDecls.push( `src:${keptParts.join( ',' )}` );
            }
            else if( decl )
            {
                nextDecls.push( decl );
            }
        }

        if( !hasValidSrc ){ return '' }

        body = nextDecls.join( ';' );
    }

    const k = low( r );
    const s = scopedFontFamilies.get( k ) ?? `${fontPrefix}${r}`;
    scopedFontFamilies.set( k, s );

    return `@font-face{font-family:${quoteFontFamily( s )};${body}}`;
}

export function styleRecordToDeclarations(
    record: VisualStyleRecord,
    baseHref?: string,
    urlOptions?: ResolveAssetUrlOptions,
    scopedFontFamilies?: ReadonlyMap<string, string>,
    assetUrlResolver?: AssetUrlResolver
): string
{
    const parts: string[] = [];

    for( let i = 0; i < STYLE_PROP_KEYS.length; i++ )
    {
        const key = STYLE_PROP_KEYS[ i ]!;

        if( key === 'placeholderColor' ){ continue }

        let clean = sanitizeStyleValue( record[ key ], key === 'bgImage' || key === 'maskImage', baseHref, urlOptions, assetUrlResolver );

        if( clean )
        {
            if( scopedFontFamilies && scopedFontFamilies.size > 0 )
            {
                if( key === 'fontFamily' ){ clean = rewriteFontFamilyList( clean, scopedFontFamilies ) }
                else if( key === 'font' ){ clean = rewriteFontShorthand( clean, scopedFontFamilies ) }
            }

            if( key === 'bgClip' && clean === 'text' ){ parts.push( '-webkit-background-clip:text' ) }

            if( key === 'maskComposite' )
            {
                const wk = clean.split( ',' ).map(( tok ) => MASK_COMPOSITE_WEBKIT[ low( tok.trim())] ?? tok.trim()).join( ', ' );
                parts.push( `-webkit-mask-composite:${wk}` );
            }
            else if( key === 'maskImage' || key === 'maskSize' || key === 'maskPosition' || key === 'maskRepeat' )
            {
                parts.push( `-webkit-${STYLE_CSS_PROPS[ i ]}:${clean}` );
            }

            parts.push( `${STYLE_CSS_PROPS[ i ]}:${clean}` );
        }
    }

    return parts.join( ';' );
}

export const hasBoxScroll = ( box: VisualBox ): boolean =>
    Boolean( box.scrollable || ( box.scrollLeft ?? 0 ) !== 0 || ( box.scrollTop ?? 0 ) !== 0 );

export const hasBoxClipX = ( box: VisualBox ): boolean => Boolean( box.clipX ?? box.clip ) || hasBoxScroll( box );
export const hasBoxClipY = ( box: VisualBox ): boolean => Boolean( box.clipY ?? box.clip ) || hasBoxScroll( box );
export const hasBoxClip  = ( box: VisualBox ): boolean => hasBoxClipX( box ) || hasBoxClipY( box );

export function resolveTimelinePinLabel(
    selector: string | undefined,
    targetId: number | undefined,
    defaultFallback: 'input' | 'control' | 'element',
    boxesById: ReadonlyMap<number, VisualBox>
): string
{
    const trimmed = selector?.trim();

    if( trimmed ){ return trimmed }

    const box = targetId !== undefined ? boxesById.get( targetId ) : undefined;

    if( !box ){ return defaultFallback }

    const tag = low( box.tag );

    if( tag === 'button' ){ return 'button' }

    if( tag === 'input' || tag === 'textarea' ){ return 'input' }

    return ( box.interactive || INTERACTIVE_TAGS.has( tag )) ? 'control' : 'element';
}

const isValidSvgId = ( id: string ): boolean => id.length > 0 && !/[\s"'()\\]/.test( id );

const parseSvgHashId = ( raw: string ): string =>
{
    const s  = raw.trim();
    const id = s[ 0 ] === '#' ? s.slice( 1 ).trim() : '';

    return isValidSvgId( id ) ? id : '';
};

function rewriteSvgUrls( input: string, svgIdPrefix: string ): string | null
{
    if( !/url\s*\(/i.test( input )){ return input }

    let bad   = false;
    const out = input.replace(
        SVG_URL_TOKEN_RE,
        ( _full, topQ?: string, q1?: string, q2?: string, unq?: string ) =>
        {
            if( topQ ){ return topQ }

            const id = parseSvgHashId( q1 ?? q2 ?? unq ?? '' );

            if( !id )
            {
                bad = true;

                return '';
            }

            return `url(#${svgIdPrefix}${id})`;
        }
    );

    return bad ? null : out;
}

function sanitizeSvgCss( raw: string, svgIdPrefix: string, isStyle: boolean ): string | null
{
    const s = cleanCss( raw, true );

    if( !s || IMAGE_SET_RE.test( s ) || ( isStyle && ( DISALLOWED_AT_RULE_RE.test( s ) || UNSAFE_SVG_STYLE_RE.test( s ))))
    {
        return null;
    }

    return rewriteSvgUrls( s, svgIdPrefix );
}

export function sanitizeSvgElement( rawSvg: string, svgIdPrefix = '' ): SVGSVGElement | null
{
    if( !rawSvg || typeof DOMParser === 'undefined' ){ return null }

    const parser             = new DOMParser();
    let root: Element | null = null;

    try
    {
        const xmlSvg = rawSvg.replace( /^(\s*<svg\b)([^>]*?)(\/?)>/i, ( _f, open: string, attrs: string, slash: string ) =>
            `${open}${attrs}${/\bxmlns\s*=/i.test( attrs ) ? '' : ` xmlns="${SVG_NS}"`}${/\bxlink:/i.test( rawSvg ) && !/\bxmlns:xlink\s*=/i.test( attrs ) ? ` xmlns:xlink="${XLINK_NS}"` : ''}${slash}>`
        );
        const xmlDoc             = parser.parseFromString( xmlSvg, 'image/svg+xml' );
        const xmlRoot            = !xmlDoc.querySelector( 'parsererror' ) && xmlDoc.documentElement;
        let cand: Element | null = xmlRoot && low( xmlRoot.tagName ) === 'svg' ? xmlRoot : null;

        if( !cand )
        {
            try
            {
                cand = parser.parseFromString( rawSvg, 'text/html' ).body?.firstElementChild ?? null;
            }
            catch
            {
                cand = null;
            }
        }

        if( cand && low( cand.tagName ) === 'svg' ){ root = cand }
    }
    catch
    {
        return null;
    }

    if( !root ){ return null }

    const cloneAllowedNode = ( srcEl: Element ): SVGElement | null =>
    {
        const lowerTag     = low( srcEl.tagName );
        const canonicalTag = CANONICAL_SVG_TAGS.get( lowerTag );

        if( !canonicalTag ){ return null }

        const cleanEl = document.createElementNS( SVG_NS, canonicalTag );

        for( const attr of srcEl.attributes )
        {
            const lowerName = low( attr.name );
            const val       = attr.value;

            if( /^(?:on|xmlns(?::|$))/.test( lowerName )){ continue }

            if( lowerName === 'id' )
            {
                const origId = val.trim();

                if( isValidSvgId( origId )){ setAttr( cleanEl, 'id', `${svgIdPrefix}${origId}` ) }
            }
            else if( lowerName === 'href' || lowerName === 'xlink:href' )
            {
                const origId = parseSvgHashId( val );

                if( origId )
                {
                    const rewritten = `#${svgIdPrefix}${origId}`;

                    if( lowerName[ 0 ] === 'x' ){ cleanEl.setAttributeNS( XLINK_NS, lowerName, rewritten ) }
                    else { setAttr( cleanEl, lowerName, rewritten ) }
                }
            }
            else if( lowerName === 'style' )
            {
                const safeStyle = sanitizeSvgCss( val, svgIdPrefix, true );

                if( safeStyle ){ setAttr( cleanEl, 'style', safeStyle ) }
            }
            else
            {
                const canonicalAttr = CANONICAL_SVG_ATTRS.get( lowerName );

                if( canonicalAttr )
                {
                    const safeVal = SVG_URL_REF_ATTRS.has( lowerName ) ? sanitizeSvgCss( val, svgIdPrefix, false ) : val;

                    if( safeVal !== null ){ setAttr( cleanEl, canonicalAttr, safeVal ) }
                }
            }
        }

        const allowText = SVG_TEXT_CONTAINER_TAGS.has( lowerTag );

        for( const child of srcEl.childNodes )
        {
            if( child.nodeType === 1 )
            {
                const clonedChild = cloneAllowedNode( child as Element );

                if( clonedChild ){ addEl( cleanEl, clonedChild ) }
            }
            else if( allowText && child.nodeType === 3 && child.textContent )
            {
                addEl( cleanEl, document.createTextNode( child.textContent ));
            }
        }

        return cleanEl;
    };

    return cloneAllowedNode( root ) as SVGSVGElement | null;
}

export const findDirectChildrenByDataAttr = ( parent: HTMLElement, attrName: string ): HTMLElement[] =>
    toArr( parent.children ).filter(( child ) => getAttr( child, attrName ) === '1' ) as HTMLElement[];

export const findDirectChildByDataAttr = ( parent: HTMLElement, attrName: string ): HTMLElement | null =>
    findDirectChildrenByDataAttr( parent, attrName )[ 0 ] ?? null;

export function syncChildSpan( parent: HTMLElement, attr: string, keep: boolean, prepend = true ): HTMLElement | null
{
    let child = findDirectChildByDataAttr( parent, attr );

    if( !keep )
    {
        child?.remove();

        return null;
    }

    if( !child )
    {
        child = mkEl( 'span', { [ attr ] : '1' });

        if( prepend ){ parent.prepend( child ) }
        else { parent.append( child ) }
    }

    return child;
}

export function findNeighborOrder( start: Element | null, prev: boolean, fallback: number ): number
{
    for( let cur = start; cur; cur = prev ? cur.previousElementSibling : cur.nextElementSibling )
    {
        if( cur instanceof HTMLElement && cur.dataset.boxOrder !== undefined && getAttr( cur, ATTR_INLINE ) !== '1' )
        {
            return Number( cur.dataset.boxOrder );
        }
    }

    return fallback;
}

export const shiftReplayEvent = ( ev: ReplayEvent, deltaMs: number ): ReplayEvent =>
    deltaMs === 0 ? ev : { ...ev, timestamp : max( 0, ev.timestamp + deltaMs ) };

export function isBinaryReplayInput( item: unknown ): item is ReplayBinaryInput
{
    const c = item as { size? : unknown, type? : unknown, slice? : unknown } | null;

    return Boolean(
        c && typeof c === 'object' && (
            ArrayBuffer.isView( c )
            || /^\[object (?:ArrayBuffer|Blob|File)\]$/.test( Object.prototype.toString.call( c ))
            || ( typeof c.size === 'number' && typeof c.type === 'string' && typeof c.slice === 'function' )
        )
    );
}

export const prepareFrameInputs = (
    input: ReplayFrameInput | ReadonlyArray<ReplayFrameInput>
): readonly [ ReplayFrameInput[], boolean ] =>
{
    const items = isArr( input ) ? [ ...( input as ReadonlyArray<ReplayFrameInput> ) ] : [ input as ReplayFrameInput ];

    return [ items, items.some( isBinaryReplayInput ) ];
};

export const parseSyncFrames = ( items: readonly ReplayFrameInput[]): ReplayRecording[] =>
    items.map(( item ) => parseReplayRecordingInput( item as ReplayRecording | string ));

export function sortReplayFrameBatch( frames: readonly ReplayRecording[]): ReplayRecording[]
{
    const out = [ ...frames ];

    for( let s = 0; s < out.length; )
    {
        let e = s + 1;

        while( e < out.length && out[ e ]!.sid === out[ s ]!.sid ){ e++ }

        const idx: number[] = [];

        for( let i = s; i < e; i++ )
        {
            if( out[ i ]!.fn !== undefined ){ idx.push( i ) }
        }

        if( idx.length > 1 )
        {
            const sorted = idx.map(( i ) => out[ i ]! ).sort(( a, b ) => ( a.fn! - b.fn! ) || (( a.so ?? 0 ) - ( b.so ?? 0 )));
            idx.forEach(( pos, k ) =>
            {
                out[ pos ] = sorted[ k ]!;
            });
        }

        s = e;
    }

    return out;
}

export const fmtPinSec = ( ms: number ): string => `${( ms / 1000 ).toFixed( 2 )}s`;

export const mkTzFmt = ( timeZone?: string ): Intl.DateTimeFormat | null =>
{
    try
    {
        return new Intl.DateTimeFormat( 'en-GB', { timeZone, timeStyle : 'medium' });
    }
    catch
    {
        return null;
    }
};

export function callCb<A extends unknown[]>( cb: (( ...args: A ) => void ) | undefined, ...args: A ): void
{
    if( !cb ){ return }

    try
    {
        cb( ...args );
    }
    catch
    {
    }
}
