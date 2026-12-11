import
{
    OP_NAMES,
    STYLE_PROP_KEYS,
    cloneVisualStyleRecord,
    createReplayDecodeContext,
    decompressReplayFrame,
    forEachExt,
    ingestContiguousReplayFrame,
    parseReplayRecordingInput,
    resetReplayDecodeContext
}
    from './codec';
import
{
    DEFAULT_FLAW_REEL_POST_ROLL_MS,
    DEFAULT_FLAW_REEL_PRE_ROLL_MS,
    DEFAULT_INPUT_PIN_COALESCE_MS,
    INTERACTIVE_TAGS,
    REPLAY_FLAW_KIND,
    REPLAY_FLAW_PRIORITY,
    SAFE_STAGE_TAGS
}
    from './constants';
import { resolveEffectiveStyleRecord } from './scanner';
import
{
    StateFolder,
    insertReplayEventSorted,
    interpolateAnimationKeyframeAt
}
    from './state-folder';
import
{
    resolveAssetUrl,
    rewriteCssUrls,
    sanitizeFontFaceCss
}
    from './styles';
import type { ResolveAssetUrlOptions } from './styles';
import type
{
    DecodedReplayFrame,
    FlawReelWindow,
    ReplayAnimationEvent,
    ReplayBinaryInput,
    ReplayDecodeContext,
    ReplayErrorEvent,
    ReplayEvent,
    ReplayFlawEvent,
    ReplayFrameInput,
    ReplayPlayerOptions,
    ReplayRecording,
    VisualBox,
    VisualStyleRecord
}
    from './types';

export type { FlawReelWindow };

type BoxRectTuple          = readonly [ number, number, number, number ];
type RenderedBoxCacheTuple = readonly [ HTMLElement, VisualBox, boolean, string, boolean, string ];
type ScrollWriteTuple      = readonly [ HTMLElement, number, number ];
type PendingScrollTuple    = readonly [ number, HTMLElement, number, number ];
type PlayerStateTuple      = readonly [ Promise<void>, boolean, boolean, 'fit' | 'actual', number, number, number, boolean ];

type PlayerCore = readonly [
    () => PlayerStateTuple,
    ( rec: ReplayFrameInput | ReadonlyArray<ReplayFrameInput>, autoPlay: boolean ) => void | Promise<void>,
    ( chunk: ReplayFrameInput | ReadonlyArray<ReplayFrameInput> ) => void | Promise<void>,
    () => void,
    () => void,
    ( rate: number ) => void,
    ( enabled: boolean ) => void,
    () => FlawReelWindow[],
    ( forward: boolean ) => ReplayErrorEvent | ReplayFlawEvent | null,
    ( mode: 'fit' | 'actual' ) => void,
    ( enabled: boolean ) => void,
    ( targetTimeMs: number ) => void,
    () => void,
    ShadowRoot
];

const isArr = Array.isArray;
const toArr = Array.from;
const isFin = Number.isFinite;
const { abs, max, min, round } = Math;
const clamp   = ( v: number, lo: number, hi: number ): number => max( lo, min( hi, v ));
const low     = ( s: string ): string => s.toLowerCase();
const nowMs   = (): number => performance.now();
const setAttr = ( el: Element, k: string, v: string ): void => el.setAttribute( k, v );
const getAttr = ( el: Element, k: string ): string | null => el.getAttribute( k );
const setTxt  = ( el: Node, v: string ): void => { el.textContent = v };
const setDisp = ( el: HTMLElement, on: boolean ): void => { el.style.display = on ? 'block' : 'none' };
const addEl   = ( p: Node, c: Node ): Node => p.appendChild( c );
const clrEl   = ( el: Element | ShadowRoot, ...nodes: Node[]): void => el.replaceChildren( ...nodes );
const onEv    = ( t: EventTarget, ev: string, fn: EventListener ): void => t.addEventListener( ev, fn );

const [
    T_SNAP, T_PATCH, , T_CLICK, , T_RESIZE, T_INPUT, T_ERR, T_ANIM, T_FLAW
] = OP_NAMES;

const SVG_NS             = 'http://www.w3.org/2000/svg';
const XLINK_NS           = 'http://www.w3.org/1999/xlink';
const RP_PFX             = 'data-replay-';
const ATTR_SENTINEL      = 'data-ss';
const ATTR_SVG           = `${RP_PFX}svg`;
const ATTR_TEXT          = `${RP_PFX}text`;
const ATTR_INLINE        = `${RP_PFX}inline`;
const ATTR_SIZED         = `${RP_PFX}s`;
const ATTR_PH            = `${RP_PFX}placeholder`;
const ATTR_IGNORE        = `${RP_PFX}ignore`;
const ATTR_HOVER         = `${RP_PFX}hover`;
const INLINE_PLACEHOLDER = '\uFFFC';
const SPEED_OPTIONS = [ -2, -1, -0.5, 0.5, 1, 2, 4, 8 ] as const;
const isPh             = ( el: Element ): boolean => getAttr( el, ATTR_PH ) === '1';
const isSizedInlineBox = ( box: VisualBox ): boolean => Boolean( box.svg || low( box.tag ) === 'img' );

const makeSet          = ( raw: string ): Set<string> => new Set( raw.split( ' ' ));
const makeCanonicalMap = ( raw: string ): Map<string, string> =>
    new Map( raw.split( ' ' ).map(( s ) => [ low( s ), s ]));

const SVG_TEXT_RAW            = 'text tspan title desc';
const SVG_URL_RAW             = 'fill stroke clip-path mask';
const VOID_STAGE_TAGS         = /* @__PURE__ */ makeSet( 'img input textarea select hr' );
const SVG_TEXT_CONTAINER_TAGS = /* @__PURE__ */ makeSet( SVG_TEXT_RAW );
const SVG_URL_REF_ATTRS       = /* @__PURE__ */ makeSet( SVG_URL_RAW );

const CANONICAL_SVG_TAGS = /* @__PURE__ */ makeCanonicalMap(
    `svg g path circle ellipse line polyline polygon rect defs linearGradient radialGradient stop clipPath mask pattern symbol use ${SVG_TEXT_RAW}`
);

const CANONICAL_SVG_ATTRS = /* @__PURE__ */ makeCanonicalMap(
    `id viewBox width height x y x1 y1 x2 y2 cx cy r rx ry d points fill-opacity fill-rule stroke-width stroke-linecap stroke-linejoin stroke-miterlimit stroke-dasharray stroke-dashoffset stroke-opacity opacity transform gradientUnits gradientTransform patternUnits patternTransform spreadMethod offset stop-color stop-opacity clipPathUnits clip-rule maskUnits maskContentUnits preserveAspectRatio text-anchor dominant-baseline font-size font-family font-weight letter-spacing dx dy role aria-label aria-hidden focusable vector-effect color ${SVG_URL_RAW}`
);

const STYLE_CSS_OVERRIDES: Record<string, string> =
{
    bg      : 'background-color',
    bgImage : 'background-image',
    bgClip  : 'background-clip',
    radius  : 'border-radius',
    shadow  : 'box-shadow'
};

const STYLE_CSS_PROPS = /* @__PURE__ */ STYLE_PROP_KEYS.map(
    ( k ) => STYLE_CSS_OVERRIDES[ k ] ?? k.replace( /[A-Z]/g, ( m ) => '-' + low( m ))
);

const DISALLOWED_AT_RULE_RE = /@(?:import|charset|namespace)\b|@[A-Za-z0-9_-]*\\|@\s*\\/i;
const UNSAFE_CSS_VALUE_RE   = /[{};]|expression\s*\(|url\s*\(\s*['"]?\s*(?:javascript|vbscript|data:(?!image\/(?:png|jpeg|gif|webp);base64,))/i;
const IMAGE_SET_RE          = /(?:-webkit-)?image-set\s*\(/i;
const UNSAFE_SVG_STYLE_RE   = /[{}]|expression\s*\(|\bposition\s*:\s*(?:fixed|sticky|absolute)\b|\bz-index\s*:/i;
const TRANSLATE_ARG_RE      = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(px|%)?$/i;
const SVG_URL_TOKEN_RE      = /("[^"]*"|'[^']*')|(?<![A-Za-z0-9_-])url\s*\(\s*(?:"([^"]*)"|'([^']*)'|([^"')]*))\s*\)|(?<![A-Za-z0-9_-])url\s*\(/gi;

const CHROME_CSS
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
    + ':where(? ul,? ol,? li){list-style:none}'
    + ':where(? [~inline="1"]){position:static;left:auto;top:auto;width:auto;height:auto;display:inline}'
    + ':where(? [~inline="1"][~s="1"]){display:inline-block;flex-shrink:0}'
    + ':where(? input[type="checkbox"],? input[type="radio"],? input[type="range"]){appearance:auto}'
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

let nextStageInstanceCounter = 0;

function toggleAttr( el: Element | null, name: string, on: boolean, val = '1' ): void
{
    if( el )
    {
        if( on ){ setAttr( el, name, val ) }
        else { el.removeAttribute( name ) }
    }
}

const toggleCls = ( el: Element | null, cls: string, on: boolean ): void =>
{
    el?.classList.toggle( cls, on );
};

function setBoxPos( el: HTMLElement, x?: number, y?: number, w?: number, h?: number, expandWidth?: boolean ): void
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

const ANIM_SRC_KEYS = 'opacity transform bg color filter shadow'.split( ' ' ) as ReadonlyArray<'opacity' | 'transform' | 'bg' | 'color' | 'filter' | 'shadow'>;
const ANIM_CSS_KEYS = 'opacity transform backgroundColor color filter boxShadow'.split( ' ' ) as ReadonlyArray<'opacity' | 'transform' | 'backgroundColor' | 'color' | 'filter' | 'boxShadow'>;

function setAnimStyles( el: HTMLElement, vals: readonly string[] = []): void
{
    for( let i = 0; i < 6; i++ ){ el.style[ ANIM_CSS_KEYS[ i ]! ] = vals[ i ] ?? '' }
}

function mkEl<K extends keyof HTMLElementTagNameMap>(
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

const mkDiv     = ( cls?: string ): HTMLDivElement => mkEl( 'div', cls ? { class : cls } : undefined );
const mkDataDiv = ( attr: string, val = '1' ): HTMLDivElement => mkEl( 'div', { [ `${RP_PFX}${attr}` ] : val });

function mkBtn(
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

function clampPlaybackSpeed( rate: number ): number
{
    if( !isFin( rate ) || rate === 0 ){ return 1 }

    return rate < 0 ? clamp( rate, -2, -0.25 ) : clamp( rate, 0.25, 8 );
}

const URL_CALL_RE     = /url\s*\(/i;
const BALANCED_URL_RE = /url\(\s*(?:"[^"]*"|'[^']*'|[^)"']*)\s*\)/gi;
const isBadCssVal     = ( v: string ): boolean =>
    !v || DISALLOWED_AT_RULE_RE.test( v ) || UNSAFE_CSS_VALUE_RE.test( v ) || IMAGE_SET_RE.test( v );

function sanitizeStyleValue(
    rawValue: string | undefined,
    allowSafeUrls = false,
    baseHref?: string,
    urlOptions?: ResolveAssetUrlOptions
): string
{
    const s = rawValue ? cleanCss( rawValue ) : '';

    if( isBadCssVal( s )){ return '' }

    if( !allowSafeUrls ){ return URL_CALL_RE.test( s ) ? '' : s }

    if( /["']|url\s*\(/i.test( s.replace( BALANCED_URL_RE, '' ))){ return '' }

    const n = rewriteCssUrls( s, baseHref, urlOptions ).trim();

    if( isBadCssVal( n ) || n === 'url("")' ){ return '' }

    return n.replace( /url\(""\)/g, 'none' );
}

const FONT_SHORTHAND_SIZE_RE = /^([\s\S]*?(?:^|\s)(?:\d+(?:\.\d+)?(?:%|p[xtc]|r?em|in|[cm]m|ex|ch|v[wh]|vmin|vmax)|(?:x{1,3}-)?(?:small|large)|medium|smaller|larger)(?:\s*\/\s*\S+)?\s+)([\s\S]+)$/i;

const unquoteFontFamily = ( raw: string ): string =>
    raw.trim().replace( /^(['"])([\s\S]*)\1$/, '$2' ).trim();

const quoteFontFamily = ( name: string ): string => JSON.stringify( name );

const rewriteFontFamilyList = ( val: string, map: ReadonlyMap<string, string> ): string =>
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

function styleRecordToDeclarations(
    record: VisualStyleRecord,
    baseHref?: string,
    urlOptions?: ResolveAssetUrlOptions,
    scopedFontFamilies?: ReadonlyMap<string, string>
): string
{
    const parts: string[] = [];

    for( let i = 0; i < STYLE_PROP_KEYS.length; i++ )
    {
        const key = STYLE_PROP_KEYS[ i ]!;
        let clean = sanitizeStyleValue( record[ key ], key === 'bgImage', baseHref, urlOptions );

        if( clean )
        {
            if( scopedFontFamilies && scopedFontFamilies.size > 0 )
            {
                if( key === 'fontFamily' ){ clean = rewriteFontFamilyList( clean, scopedFontFamilies ) }
                else if( key === 'font' ){ clean = rewriteFontShorthand( clean, scopedFontFamilies ) }
            }

            if( key === 'bgClip' && clean === 'text' ){ parts.push( '-webkit-background-clip:text' ) }

            parts.push( `${STYLE_CSS_PROPS[ i ]}:${clean}` );
        }
    }

    return parts.join( ';' );
}

function parseTranslateArg( token: string | undefined, refSize: number ): number
{
    const match = token ? TRANSLATE_ARG_RE.exec( token.trim()) : null;
    const num   = match ? Number( match[ 1 ]) : NaN;

    return isFin( num ) ? ( match![ 2 ] === '%' ? ( num / 100 ) * refSize : num ) : 0;
}

function parseTransformTranslateOffsets(
    rawTransform: string | undefined,
    boxW: number,
    boxH: number
): readonly [ number, number ]
{
    let tx = 0;
    let ty = 0;

    if( rawTransform && rawTransform !== 'none' )
    {
        for( const m of rawTransform.matchAll( /([a-z0-9]+)\(([^)]*)\)/gi ))
        {
            const fn   = low( m[ 1 ]! );
            const args = m[ 2 ]!.trim().split( /[\s,]+/ );

            if( fn === 'translatey' )
            {
                ty += parseTranslateArg( args[ 0 ], boxH );
            }
            else if( fn === 'translatex' || fn === 'translate' || fn === 'translate3d' )
            {
                tx += parseTranslateArg( args[ 0 ], boxW );

                if( fn !== 'translatex' ){ ty += parseTranslateArg( args[ 1 ], boxH ) }
            }
            else if(( fn === 'matrix' && args.length >= 6 ) || ( fn === 'matrix3d' && args.length >= 16 ))
            {
                const idx = fn === 'matrix' ? 4 : 12;
                const mx  = Number( args[ idx ]);
                const my  = Number( args[ idx + 1 ]);

                if( isFin( mx )){ tx += mx }

                if( isFin( my )){ ty += my }
            }
        }
    }

    return [ tx, ty ];
}

const isWarpingTransform = ( tf: string ): boolean =>
{
    const m = /^matrix\(([^,]+),([^,]+),([^,]+),([^,]+),/.exec( tf.replace( /\s+/g, '' ));

    return m
        ? +m[ 1 ]! !== 1 || +m[ 2 ]! !== 0 || +m[ 3 ]! !== 0 || +m[ 4 ]! !== 1
        : tf !== 'none' && !/^\s*(translate[XYZ3d]*\([^)]*\)\s*)+$/i.test( tf );
};

const hasBoxScroll = ( box: VisualBox ): boolean =>
    Boolean( box.scrollable || ( box.scrollLeft ?? 0 ) !== 0 || ( box.scrollTop ?? 0 ) !== 0 );

const hasBoxClip = ( box: VisualBox ): boolean => Boolean( box.clip ) || hasBoxScroll( box );

function resolveTimelinePinLabel(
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

function sanitizeSvgElement( rawSvg: string, svgIdPrefix = '' ): SVGSVGElement | null
{
    if( !rawSvg || typeof DOMParser === 'undefined' ){ return null }

    const parser             = new DOMParser();
    let root: Element | null = null;

    try
    {
        const xmlSvg = rawSvg.replace( /^(\s*<svg\b)([^>]*)/i, ( _f, open: string, attrs: string ) =>
            `${open}${attrs}${/\bxmlns\s*=/i.test( attrs ) ? '' : ` xmlns="${SVG_NS}"`}${/\bxlink:/i.test( rawSvg ) && !/\bxmlns:xlink\s*=/i.test( attrs ) ? ` xmlns:xlink="${XLINK_NS}"` : ''}`
        );
        const xmlDoc  = parser.parseFromString( xmlSvg, 'image/svg+xml' );
        const xmlRoot = !xmlDoc.querySelector( 'parsererror' ) && xmlDoc.documentElement;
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

const findDirectChildrenByDataAttr = ( parent: HTMLElement, attrName: string ): HTMLElement[] =>
    toArr( parent.children ).filter(( child ) => getAttr( child, attrName ) === '1' ) as HTMLElement[];

const findDirectChildByDataAttr = ( parent: HTMLElement, attrName: string ): HTMLElement | null =>
    findDirectChildrenByDataAttr( parent, attrName )[ 0 ] ?? null;

function syncChildSpan( parent: HTMLElement, attr: string, keep: boolean, prepend = true ): HTMLElement | null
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

const shiftReplayEvent = ( ev: ReplayEvent, deltaMs: number ): ReplayEvent =>
    deltaMs === 0 ? ev : { ...ev, timestamp : max( 0, ev.timestamp + deltaMs ) };

function isBinaryReplayInput( item: unknown ): item is ReplayBinaryInput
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

const prepareFrameInputs = (
    input: ReplayFrameInput | ReadonlyArray<ReplayFrameInput>
): readonly [ ReplayFrameInput[], boolean ] =>
{
    const items = isArr( input ) ? [ ...( input as ReadonlyArray<ReplayFrameInput> ) ] : [ input as ReplayFrameInput ];

    return [ items, items.some( isBinaryReplayInput ) ];
};

const parseSyncFrames = ( items: readonly ReplayFrameInput[]): ReplayRecording[] =>
    items.map(( item ) => parseReplayRecordingInput( item as ReplayRecording | string ));

function sortReplayFrameBatch( frames: readonly ReplayRecording[]): ReplayRecording[]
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

function findNeighborOrder( start: Element | null, prev: boolean, fallback: number ): number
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

const fmtPinSec = ( ms: number ): string => `${( ms / 1000 ).toFixed( 2 )}s`;

const mkTzFmt = ( timeZone?: string ): Intl.DateTimeFormat | null =>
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

function callCb<A extends unknown[]>( cb: (( ...args: A ) => void ) | undefined, ...args: A ): void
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

function createPlayerCore(
    container: HTMLElement,
    recording: ReplayFrameInput | ReadonlyArray<ReplayFrameInput>,
    options: ReplayPlayerOptions
): PlayerCore
{
    const stageUid           = `rs-${++nextStageInstanceCounter}`;
    const stageSel           = `[${RP_PFX}stage="${stageUid}"]`;
    const chromeCss          = CHROME_CSS.replace( /@/g, `[data-rp="${stageUid}"]` ).replace( /\?/g, stageSel ).replace( /~/g, RP_PFX ).replace( /`/g, 'background:' ).replace( /\^/g, 'border-' );
    const
    {
        speed : optSpeed, loop : optLoop, controls, showSkipped : optSkipped, scaleMode : optScale,
        viewportMarginPx, assetBaseUrl : optBase, flawReel : optFlaw, autoPlay : optAutoPlay,
        sessionStartedAt : rawEpoch, userTimeZone,
        onTick, onError, onFlaw, onStateChange, onFullscreenChange
    } = options;
    let speed                = optSpeed ? clampPlaybackSpeed( optSpeed ) : 1;
    const loop               = !!optLoop;
    const showControls       = controls !== false;
    const showSkipped        = !!optSkipped;
    let scaleMode            = optScale || 'fit';
    const stageLeadPx        = max( 0, viewportMarginPx ?? 0 );
    const assetBaseUrl       = optBase?.trim() || undefined;
    const allowRelUrl        = !!assetBaseUrl;
    const cssUrlOpts: ResolveAssetUrlOptions = { allowRelative : allowRelUrl, allowBlobAndFile : false };
    const imgUrlOpts: ResolveAssetUrlOptions = { ...cssUrlOpts, allowFragment : false };
    const requestedFlawReel  = !!optFlaw;
    let flawReel             = requestedFlawReel;
    const parsedEpoch = rawEpoch instanceof Date ? rawEpoch.getTime() : typeof rawEpoch === 'number' ? rawEpoch : rawEpoch !== undefined ? Date.parse( rawEpoch ) : NaN;
    const baseEpochMs = isFin( parsedEpoch ) ? parsedEpoch : null;
    const tzList: Array<readonly [ string, Intl.DateTimeFormat ]> = [];

    if( baseEpochMs !== null && showControls )
    {
        const u  = userTimeZone?.trim();
        const uf = u ? mkTzFmt( u ) : null;

        if( uf ){ tzList.push([ `User (${u}): `, uf ]) }

        const lf = mkTzFmt();

        if( lf ){ tzList.push([ `Local (${lf.resolvedOptions().timeZone || 'Local'}): `, lf ]) }
    }

    let destroyed            = false;
    let playing              = false;
    let isFullscreen         = false;
    let includeStartEdge     = false;
    let currentTimeMs        = 0;
    let durationMs           = 0;
    let lastFrameWall        = 0;
    let rafId: number | null = null;
    let viewportW            = 1024;
    let viewportH            = 768;
    let cachedFrameW         = 0;
    let cachedFrameH         = 0;

    const decodeContext: ReplayDecodeContext = createReplayDecodeContext();
    let hasStandalonePreview   = false;
    let flawReelTouched        = false;
    let ingestEpoch            = 0;
    let playbackGen            = 0;
    let pendingAsyncOps        = 0;
    let constructorError: unknown = null;
    let ingestChain: Promise<void>  = Promise.resolve();
    let readyPromise: Promise<void> = Promise.resolve();

    let baseSessionOffsetMs: number | null = null;
    const styleSharedClasses = new Map<number, string>();
    const effectiveStyles    = new Map<number, VisualStyleRecord>();

    const getEffectiveStyle = ( styleId: number ): VisualStyleRecord =>
    {
        if( styleId <= 0 ){ return {} }

        let resolved = effectiveStyles.get( styleId );

        if( resolved === undefined )
        {
            resolved = resolveEffectiveStyleRecord( styleId, mergedStyles );
            effectiveStyles.set( styleId, resolved );
        }

        return resolved;
    };

    let mergedEvents: ReplayEvent[]                               = [];
    let mergedStyles: Record<number, VisualStyleRecord>           = {};
    let activeStyleIdOffset                                       = 0;
    let maxMergedStyleId                                          = 0;
    let rootStyleTimeline: Array<[ number, VisualStyleRecord, string ]> = [];
    let renderedRootDecls: string | null                          = null;
    let scopedSheetHead                                           = '';
    let scopedSheetTail                                           = '';
    let stylesDirty                                               = true;
    const fontPrefix                                              = `__rp_${stageUid}_`;
    const mergedFontRules                                         = new Set<string>();
    const scopedFontFamilies                                      = new Map<string, string>();
    let headFontStyleEl: HTMLStyleElement | null                  = null;
    let renderedHeadFontCss                                       = '';

    let stateFolder = new StateFolder([]);
    let hasState    = false;
    let flawPins: Array<ReplayErrorEvent | ReplayFlawEvent> = [];
    let flawWindows: FlawReelWindow[] = [];

    const boxElements      = new Map<number, HTMLElement>();
    const boxSvgCache      = new Map<number, string>();
    const boxCoordOffsets  = new Map<number, readonly [ number, number ]>();
    const renderedBoxCache = new Map<number, RenderedBoxCacheTuple>();
    const boxScrollCache   = new Map<number, ScrollWriteTuple>();
    const brokenImageKeys  = new Set<string>();
    let animatedBoxIds     = new Set<number>();
    const waapiHandles     = new Map<number, Map<string, Animation>>();
    const activeRipples    = new Set<() => void>();
    let lastFlawRingSignature = '';

    const prevIgnoreAttr   = getAttr( container, ATTR_IGNORE );
    const didSetIgnore     = prevIgnoreAttr !== 'true';
    const hostEl           = mkEl( 'div', { [ `${RP_PFX}player-host` ] : '1', [ ATTR_IGNORE ] : 'true' });
    const shadowRoot       = hostEl.attachShadow({ mode : 'open', delegatesFocus : true });
    const playerRootEl     = mkEl( 'div', { 'data-rp' : stageUid, class : 'pa', tabindex : '0' });
    const scopedStyleEl    = mkEl( 'style', { [ `${RP_PFX}scoped-styles` ] : '1' });
    const stageFrameEl     = mkDiv( 'c0' );
    const stageWrapEl      = mkDataDiv( 'stage-wrap' );
    const viewportEl       = mkDataDiv( 'stage', stageUid );
    const docCanvasEl      = mkDiv( 'c1' );
    const fixedCanvasEl    = mkDiv( 'c1' );
    const flawRingsLayerEl = mkDiv( 'c1 c2' );
    const cursorEl         = mkDiv( 'c3' );
    const errorBannerEl    = mkDataDiv( 'banner' );

    hostEl.style.cssText = 'display:block;width:100%;height:100%';
    setTxt( scopedStyleEl, chromeCss );
    setDisp( errorBannerEl, false );

    let timelinePinsHostEl : HTMLElement | null = null;
    let playBtnEl          : HTMLButtonElement | null = null;
    let prevFlawBtnEl      : HTMLButtonElement | null = null;
    let flawReelBtnEl      : HTMLButtonElement | null = null;
    let nextFlawBtnEl      : HTMLButtonElement | null = null;
    let scaleBtnEl         : HTMLButtonElement | null = null;
    let speedSelectEl      : HTMLSelectElement | null = null;
    let fullscreenBtnEl    : HTMLButtonElement | null = null;
    let scrubberEl         : HTMLInputElement | null = null;
    let timeLabelEl        : HTMLElement | null = null;
    let resizeObserver     : ResizeObserver | null = null;

    const stopRaf = (): void =>
    {
        if( rafId !== null )
        {
            cancelAnimationFrame( rafId );
            rafId = null;
        }
    };

    const emitTick = (): void => callCb( onTick, currentTimeMs, durationMs );

    const cancelWaapiHandle = ( handle: Animation ): void =>
    {
        try
        {
            handle.cancel();
        }
        catch
        {
        }
    };

    const cancelWaapiForBox = ( boxId: number ): void =>
    {
        const handles = waapiHandles.get( boxId );

        if( !handles ){ return }

        for( const handle of handles.values()){ cancelWaapiHandle( handle ) }

        waapiHandles.delete( boxId );
    };

    const cancelAllWaapiHandles = (): void =>
    {
        for( const id of toArr( waapiHandles.keys())){ cancelWaapiForBox( id ) }
    };

    const boxCaches        = [ boxSvgCache, boxCoordOffsets, renderedBoxCache, boxScrollCache ] as const;
    const dropBoxCaches    = ( id: number ): void => { for( const m of boxCaches ){ m.delete( id ) } };

    const clearClickRipples = (): void =>
    {
        for( const cleanup of toArr( activeRipples )){ cleanup() }
    };

    const clearStageBoxes = (): void =>
    {
        cancelAllWaapiHandles();
        clearClickRipples();
        clrEl( docCanvasEl );
        clrEl( fixedCanvasEl );
        clrEl( flawRingsLayerEl );
        lastFlawRingSignature = '';
        boxElements.clear();

        for( const m of boxCaches ){ m.clear() }

        animatedBoxIds.clear();
        hasState = false;
        setDisp( errorBannerEl, false );
        setTxt( errorBannerEl, '' );
    };

    const syncHeadFonts = (): void =>
    {
        const css = !destroyed && mergedFontRules.size ? [ ...mergedFontRules ].join( '\n' ) : '';

        if( !css )
        {
            headFontStyleEl?.remove();
            headFontStyleEl     = null;
            renderedHeadFontCss = '';
        }
        else if( css !== renderedHeadFontCss || !headFontStyleEl?.isConnected )
        {
            headFontStyleEl ??= mkEl( 'style', { [ `${RP_PFX}fonts` ] : stageUid, [ ATTR_IGNORE ] : 'true' });
            setTxt( headFontStyleEl, renderedHeadFontCss = css );

            if( !headFontStyleEl.isConnected && document.head ){ addEl( document.head, headFontStyleEl ) }
        }
    };

    const scopeFontFaceRule = ( rule: string ): string =>
    {
        const m = /^@font-face\{font-family:([^;}]+);/.exec( rule );
        const r = m ? unquoteFontFamily( m[ 1 ]! ) : '';

        if( !r ){ return '' }

        const k = low( r );
        const s = scopedFontFamilies.get( k ) ?? `${fontPrefix}${r}`;
        scopedFontFamilies.set( k, s );

        return `@font-face{font-family:${quoteFontFamily( s )};${rule.slice( m![ 0 ].length )}`;
    };

    const resetStageAndTimeline = ( clearBroken: boolean ): void =>
    {
        mergedEvents         = [];
        mergedStyles         = {};
        activeStyleIdOffset  = 0;
        maxMergedStyleId     = 0;
        rootStyleTimeline    = [];
        stylesDirty          = true;
        mergedFontRules.clear();
        scopedFontFamilies.clear();
        syncHeadFonts();
        styleSharedClasses.clear();
        effectiveStyles.clear();
        baseSessionOffsetMs  = null;
        durationMs           = 0;
        hasStandalonePreview = false;
        clearStageBoxes();

        if( clearBroken )
        {
            brokenImageKeys.clear();
            currentTimeMs = 0;
        }
    };

    const syncPauseAttr = (): void => toggleCls( playerRootEl, 'pa', !playing );

    const edgeFlawMs = ( first: boolean ): number =>
        first ? flawWindows[ 0 ]!.startMs : flawWindows[ flawWindows.length - 1 ]!.endMs;

    const findContainingFlawWindow = ( timeMs: number ): FlawReelWindow | undefined =>
        flawWindows.find(( win ) => timeMs >= win.startMs && timeMs <= win.endMs );

    const resolveInitialFlawReelTime = ( fromMs: number ): number =>
    {
        if( !flawWindows.length ){ return fromMs }

        const fwd  = speed >= 0;
        const pred = ( w: FlawReelWindow ): boolean => fwd ? w.startMs >= fromMs : w.endMs <= fromMs;
        const hit  = fwd ? flawWindows.find( pred ) : flawWindows.findLast( pred );

        return hit ? ( fwd ? hit.startMs : hit.endMs ) : edgeFlawMs( fwd );
    };

    const updateScale = (): void =>
    {
        const actual = scaleMode === 'actual';

        stageWrapEl.style.overflow = actual ? 'auto' : 'hidden';
        toggleCls( viewportEl, 'ac', actual );
        viewportEl.style.width  = `${viewportW}px`;
        viewportEl.style.height = `${viewportH}px`;

        if( actual )
        {
            viewportEl.style.transform = 'none';

            return;
        }

        let fw = cachedFrameW;
        let fh = cachedFrameH;

        if( fw <= 0 || fh <= 0 )
        {
            const r = stageFrameEl.getBoundingClientRect();
            fw      = r.width;
            fh      = r.height;

            if( resizeObserver && fw > 0 && fh > 0 ){ cachedFrameW = fw; cachedFrameH = fh }
        }

        viewportEl.style.transform = `translate(-50%, -50%) scale(${fw > 0 && fh > 0
            ? min( 1, max( 80, fw - 20 ) / max( 1, viewportW ), max( 80, fh - 20 ) / max( 1, viewportH )).toFixed( 4 )
            : 1})`;
    };

    const updateControlsUI = (): void =>
    {
        if( !scrubberEl ){ return }

        setTxt( playBtnEl!, playing ? '⏸ Pause' : '▶ Play' );

        const pinCount = flawPins.length;
        const noPins   = pinCount === 0;

        flawReelBtnEl!.disabled = noPins;
        setTxt( flawReelBtnEl!, noPins ? 'Flaw-Reel (0 flaws)' : `⚡ Flaw-Reel (${pinCount})` );
        toggleCls( flawReelBtnEl, 'on', !noPins && flawReel );

        prevFlawBtnEl!.disabled = noPins;
        nextFlawBtnEl!.disabled = noPins;

        setTxt( scaleBtnEl!, scaleMode === 'fit' ? 'Fit' : '1:1 Actual' );
        toggleCls( scaleBtnEl, 'on', scaleMode === 'actual' );

        const speedStr = String( speed );

        if( speedSelectEl!.value !== speedStr ){ speedSelectEl!.value = speedStr }

        setTxt( fullscreenBtnEl!, isFullscreen ? '✕ Exit Fullscreen' : '⛶ Fullscreen' );

        scrubberEl.max   = String( max( 1, durationMs ));
        scrubberEl.value = String( round( currentTimeMs ));
        setTxt( timeLabelEl!, `${( currentTimeMs / 1000 ).toFixed( 1 )}s / ${( durationMs / 1000 ).toFixed( 1 )}s` );
    };

    const shouldRenderAsPlaceholder = ( box: VisualBox ): readonly [ boolean, string ] =>
    {
        if( box.placeholderLabel && !box.src ){ return [ true, '' ] }

        if( low( box.tag ) === 'img' )
        {
            const resolved = box.src ? resolveAssetUrl( box.src, assetBaseUrl, imgUrlOpts ) : '';

            return ( !resolved || brokenImageKeys.has( `${box.id}::${resolved}` )) ? [ true, '' ] : [ false, resolved ];
        }

        return [ false, '' ];
    };

    const expectedDomTagForBox = ( box: VisualBox, asPlaceholder: boolean ): string =>
    {
        if( asPlaceholder ){ return 'div' }

        const rawTag = low( box.tag );

        return SAFE_STAGE_TAGS.has( rawTag ) ? rawTag : 'div';
    };

    const canExpandPill = ( box: VisualBox, asPlaceholder: boolean ): boolean =>
    {
        if( asPlaceholder || box.inline || hasBoxClip( box ) || !box.text || box.text.includes( INLINE_PLACEHOLDER )){ return false }

        const style = getEffectiveStyle( box.styleId );

        return Boolean(
            style?.whiteSpace === 'nowrap' &&
            ( !style.textOverflow || style.textOverflow === 'clip' ) &&
            ( style.bg || style.bgImage || style.border || style.borderLeft || style.borderRight )
        );
    };

    const applyBoxStateToElement = (
        el: HTMLElement,
        box: VisualBox,
        asPlaceholder: boolean,
        resolvedImgSrc: string,
        hoveredSet: Set<number>
    ): void =>
    {
        el.dataset.boxId    = String( box.id );
        el.dataset.boxOrder = String( box.order );
        el.dataset.styleId  = String( box.styleId );
        toggleAttr( el, 'data-hover-style-id', box.hoverStyleId !== undefined, String( box.hoverStyleId ));

        const desiredClass = styleSharedClasses.get( box.styleId ) ?? '';

        if( el.className !== desiredClass ){ el.className = desiredClass }

        toggleAttr( el, ATTR_HOVER, hoveredSet.has( box.id ), 'true' );

        if( !box.inline || asPlaceholder ){ setBoxPos( el, box.x, box.y, box.w, box.h, canExpandPill( box, asPlaceholder )) }
        else if( isSizedInlineBox( box )){ setBoxPos( el, undefined, undefined, box.w, box.h ) }
        else { el.style.minWidth = '' }

        if( asPlaceholder )
        {
            const labelText = showSkipped
                ? ( box.placeholderLabel || `${box.tag.toUpperCase()} ${round( box.w )}×${round( box.h )}` )
                : '';

            if( el.textContent !== labelText ){ setTxt( el, labelText ) }

            return;
        }

        el.style.overflow = hasBoxClip( box ) ? 'hidden' : '';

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
            const label       = box.value ?? '';
            let opt           = selectEl.options[ 0 ];

            if( !opt )
            {
                opt          = mkEl( 'option' );
                opt.selected = true;
                clrEl( selectEl, opt );
            }

            if( opt.textContent !== label ){ setTxt( opt, label ) }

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
            if( boxSvgCache.get( box.id ) !== box.svg || !findDirectChildByDataAttr( el, ATTR_SVG ))
            {
                boxSvgCache.set( box.id, box.svg );
                const cleanSvg = sanitizeSvgElement( box.svg, `replay-svg-${stageUid}-${box.id}-` );
                syncChildSpan( el, ATTR_SVG, !!cleanSvg )?.replaceChildren( cleanSvg! );
            }
        }
        else
        {
            syncChildSpan( el, ATTR_SVG, false );
            boxSvgCache.delete( box.id );
        }

        if( !box.text?.includes( INLINE_PLACEHOLDER ))
        {
            const spans = findDirectChildrenByDataAttr( el, ATTR_TEXT );

            while( spans.length > ( box.text ? 1 : 0 )){ spans.pop()!.remove() }

            const textSpan = spans[ 0 ] ?? ( box.text ? syncChildSpan( el, ATTR_TEXT, true ) : null );

            if( textSpan && textSpan.textContent !== box.text ){ setTxt( textSpan, box.text! ) }
        }
    };

    const createElementForBox = ( box: VisualBox, asPlaceholder: boolean, resolvedImgSrc: string ): HTMLElement =>
    {
        const domTag = expectedDomTagForBox( box, asPlaceholder );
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
            const loadEpoch = ingestEpoch;
            onEv( el, 'error', () =>
            {
                if( destroyed || loadEpoch !== ingestEpoch || boxElements.get( box.id ) !== el ){ return }

                brokenImageKeys.add( `${box.id}::${getAttr( el, 'src' ) || resolvedImgSrc}` );

                if( hasState ){ reconcileAtTime( currentTimeMs ) }
            });
        }

        return el;
    };

    const syncWaapiAnimation = (
        el: HTMLElement,
        anim: ReplayAnimationEvent,
        animKey: string,
        targetTimeMs: number
    ): void =>
    {
        const isCyclic = anim.periodMs !== undefined && anim.periodMs > 0;
        const localMs  = clamp( targetTimeMs - anim.timestamp, 0, anim.duration );
        let handles    = waapiHandles.get( anim.targetId );
        let handle     = handles?.get( animKey );
        const isNew    = !handle;

        try
        {
            if( isNew )
            {
                const waapiFrames: Keyframe[] = anim.keyframes.map(( kf ) =>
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
                    waapiHandles.set( anim.targetId, handles );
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

            if( handles && handles.size === 0 ){ waapiHandles.delete( anim.targetId ) }
        }
    };

    const reconcileAtTime = ( targetTimeMs: number ): void =>
    {
        if( destroyed ){ return }

        const state = stateFolder.seek( targetTimeMs );
        hasState    = true;

        if( state.viewportW > 0 && state.viewportH > 0 )
        {
            viewportW = state.viewportW;
            viewportH = state.viewportH;
        }

        viewportEl.style.width           = `${viewportW}px`;
        viewportEl.style.height          = `${viewportH}px`;
        viewportEl.style.backgroundColor = sanitizeStyleValue( state.background, false ) || '#ffffff';
        docCanvasEl.style.transform      = `translate3d(${-state.scrollX}px, ${-state.scrollY}px, 0)`;
        syncRootStyleRule( targetTimeMs );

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
                ? getEffectiveStyle( box.hoverStyleId )
                : getEffectiveStyle( box.styleId );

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
            let [ cL, cR ]  = state.viewportW > 0 ? [ -stageLeadPx, state.viewportW + stageLeadPx ] : [ -Infinity, Infinity ];
            let [ cT, cB ]  = state.viewportH > 0 ? [ -stageLeadPx, state.viewportH + stageLeadPx ] : [ -Infinity, Infinity ];
            const outOfClip = (): boolean => rx + rw <= cL || rx >= cR || ry + rh <= cT || ry >= cB;

            if( outOfClip()){ return false }

            return !walkAnc( box, ( anc ) =>
            {
                if( isSelfHidden( anc )){ return true }

                const ov = hasBoxClip( anc ) ? 'hidden' : low(( resolveActiveStyle( anc ).overflow ?? '' ).trim());

                if( ov.length > 0 && ov !== 'visible' )
                {
                    const [ ax, ay, aw, ah ] = computeStageRect( anc );
                    const m                  = hasBoxScroll( anc ) ? stageLeadPx : 0;
                    cL = max( cL, ax - m );
                    cT = max( cT, ay - m );
                    cR = min( cR, ax + aw + m );
                    cB = min( cB, ay + ah + m );

                    return aw <= 0 || ah <= 0 || cR <= cL || cB <= cT || outOfClip();
                }

                return false;
            });
        };

        const visibleIds = new Set<number>();

        for( const [ id, box ] of state.boxes )
        {
            if( isVisible( box )){ visibleIds.add( id ) }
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

        for( const [ existingId, existingEl ] of toArr( boxElements ))
        {
            if( !visibleIds.has( existingId ))
            {
                cancelWaapiForBox( existingId );
                detachVisibleKids( existingEl );
                existingEl.remove();
                boxElements.delete( existingId );
                dropBoxCaches( existingId );
                animatedBoxIds.delete( existingId );
            }
        }

        const appliedIds = new Set<number>();

        for( const id of visibleIds )
        {
            const box = state.boxes.get( id );

            if( !box ){ continue }

            const [ placeholder, resolvedImgSrc ] = shouldRenderAsPlaceholder( box );
            const expectedTag                     = expectedDomTagForBox( box, placeholder );
            let el                                = boxElements.get( id );

            if( !el || low( el.tagName ) !== expectedTag || isPh( el ) !== placeholder )
            {
                const replacement = createElementForBox( box, placeholder, resolvedImgSrc );

                if( el && el.parentNode )
                {
                    detachVisibleKids( el );
                    el.parentNode.replaceChild( replacement, el );
                }

                cancelWaapiForBox( id );
                dropBoxCaches( id );
                el = replacement;
                boxElements.set( id, el );
            }

            const isHovered    = hoveredSet.has( id );
            const desiredClass = styleSharedClasses.get( box.styleId ) ?? '';
            const prevRendered = renderedBoxCache.get( id );

            const nextRendered: RenderedBoxCacheTuple = [ el, box, placeholder, resolvedImgSrc, isHovered, desiredClass ];

            if( !prevRendered || nextRendered.some(( v, i ) => prevRendered[ i ] !== v ) || ( animatedBoxIds.has( id ) && !animsByTarget.has( id )))
            {
                applyBoxStateToElement( el, box, placeholder, resolvedImgSrc, hoveredSet );
                renderedBoxCache.set( id, nextRendered );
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
            const el  = boxElements.get( id );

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
                const cand = visibleIds.has( anc.id ) ? boxElements.get( anc.id ) : undefined;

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

                localX        += anc.x - ( anc.scrollLeft ?? 0 );
                localY        += anc.y - ( anc.scrollTop ?? 0 );
                effectiveFixed = effectiveFixed || Boolean( anc.fixed );

                return false;
            });

            const parentEl         = desiredParent ?? ( effectiveFixed ? fixedCanvasEl : docCanvasEl );
            const isInlineInParent = Boolean( box.inline && !isPh( el ) && box.parentId !== undefined && desiredParent && desiredParent === boxElements.get( box.parentId ));
            const wasInline        = getAttr( el, ATTR_INLINE ) === '1';
            const dx               = localX - box.x;
            const dy               = localY - box.y;
            const prevOffset       = boxCoordOffsets.get( id );
            const offsetChanged    = !prevOffset || prevOffset[ 0 ] !== dx || prevOffset[ 1 ] !== dy;
            const didApplyBox      = appliedIds.has( id );

            const isSizedInline    = isInlineInParent && isSizedInlineBox( box );

            if( wasInline !== isInlineInParent ){ toggleAttr( el, ATTR_INLINE, isInlineInParent ) }

            toggleAttr( el, ATTR_SIZED, isSizedInline );

            if( offsetChanged ){ boxCoordOffsets.set( id, [ dx, dy ]) }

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
                    boxScrollCache.delete( id );
                    movedEls.add( el );
                }
            }
            else
            {
                if(( dx || dy ) ? ( didApplyBox || offsetChanged || wasInline ) : ( !didApplyBox && ( offsetChanged || wasInline )))
                {
                    setBoxPos( el, localX, localY, box.w, box.h, canExpandPill( box, isPh( el )));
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
                    boxScrollCache.delete( id );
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

                const prevScroll = boxScrollCache.get( id );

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

        for( const [ parentId, inlineEntries ] of inlineParents )
        {
            const parentBox = state.boxes.get( parentId );
            const parentEl  = boxElements.get( parentId );

            if( !parentBox || !parentEl || isLeaf( parentEl )){ continue }

            inlineEntries.sort(( a, b ) => a[ 0 ] - b[ 0 ]);
            const parts              = ( parentBox.text ?? '' ).split( INLINE_PLACEHOLDER );
            const oldSpans           = findDirectChildrenByDataAttr( parentEl, ATTR_TEXT );
            const seq: HTMLElement[] = [];
            let ti                   = 0;

            for( let i = 0; i < max( parts.length, inlineEntries.length + 1 ); i++ )
            {
                const chunk = parts[ i ];

                if( chunk )
                {
                    const span = oldSpans[ ti++ ] ?? mkEl( 'span', { [ ATTR_TEXT ] : '1' });

                    if( span.textContent !== chunk ){ span.textContent = chunk }

                    seq.push( span );
                }

                if( i < inlineEntries.length ){ seq.push( inlineEntries[ i ]![ 1 ]) }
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

        // Browsers reset scroll offsets across a re-inserted subtree, including boxes whose cache hit was taken before the move
        for( const [ cachedId, [ cachedEl ]] of movedEls.size > 0 ? toArr( boxScrollCache ) : [])
        {
            let node: Element | null = cachedEl;

            while( node && !movedEls.has( node )){ node = node.parentElement }

            if( !node ){ continue }

            boxScrollCache.delete( cachedId );
            const cachedBox = state.boxes.get( cachedId );

            if( cachedBox && hasBoxScroll( cachedBox ) && boxElements.get( cachedId ) === cachedEl )
            {
                pendingScrollWrites.push([ cachedId, cachedEl, cachedBox.scrollLeft ?? 0, cachedBox.scrollTop ?? 0 ]);
            }
        }

        const nextAnimatedIds = new Set<number>();

        for( const [ targetId, anims ] of animsByTarget )
        {
            const el = boxElements.get( targetId );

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

            const coordOffset = boxCoordOffsets.get( targetId );
            setBoxPos(
                el,
                kx !== undefined ? kx + ( coordOffset?.[ 0 ] ?? 0 ) : undefined,
                ky !== undefined ? ky + ( coordOffset?.[ 1 ] ?? 0 ) : undefined,
                kw,
                kh
            );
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
                    syncWaapiAnimation( el, anim, animKey, targetTimeMs );
                }

                const handles = waapiHandles.get( targetId );

                if( handles )
                {
                    for( const [ key, handle ] of toArr( handles ))
                    {
                        if( !activeKeys.has( key ))
                        {
                            cancelWaapiHandle( handle );
                            handles.delete( key );
                        }
                    }

                    if( handles.size === 0 ){ waapiHandles.delete( targetId ) }
                }
            }
            else
            {
                cancelWaapiForBox( targetId );
            }
        }

        for( const prevId of animatedBoxIds )
        {
            if( !nextAnimatedIds.has( prevId ))
            {
                cancelWaapiForBox( prevId );
                const el = boxElements.get( prevId );

                if( el ){ setAnimStyles( el ) }
            }
        }

        animatedBoxIds           = nextAnimatedIds;
        cursorEl.style.transform = state.pointerX !== null && state.pointerY !== null
            ? `translate3d(${state.pointerX}px, ${state.pointerY}px, 0)`
            : 'translate3d(-100px, -100px, 0)';

        const nextRingSignature = state.activeFlaws.map(( f ) => `${f.priority}:${f.x},${f.y}` ).join( '|' );

        if( nextRingSignature !== lastFlawRingSignature )
        {
            lastFlawRingSignature = nextRingSignature;
            clrEl( flawRingsLayerEl );

            for( const flaw of state.activeFlaws )
            {
                const ring = mkDataDiv( 'flaw-ring', flaw.priority );
                setBoxPos( ring, flaw.x, flaw.y );
                addEl( flawRingsLayerEl, ring );
            }
        }

        const latestErr  = state.activeErrors[ state.activeErrors.length - 1 ];
        const latestFlaw = state.activeFlaws[ state.activeFlaws.length - 1 ];

        if( !latestErr && !latestFlaw )
        {
            setDisp( errorBannerEl, false );
            setTxt( errorBannerEl, '' );
        }
        else
        {
            setDisp( errorBannerEl, true );

            if( latestErr && ( !latestFlaw || latestErr.timestamp >= latestFlaw.timestamp ))
            {
                errorBannerEl.className = '';
                setTxt( errorBannerEl, `⚠ [${latestErr.source}] ${latestErr.message}` );
            }
            else if( latestFlaw )
            {
                errorBannerEl.className = latestFlaw.priority === REPLAY_FLAW_PRIORITY.HIGH ? 't1' : 't2';
                setTxt( errorBannerEl, `⚡ ${latestFlaw.kind === REPLAY_FLAW_KIND.REPEATED_NON_CLICKABLE ? `${latestFlaw.clickCount}× click on ${latestFlaw.selector ?? 'element'}` : `Dead ${latestFlaw.selector ?? 'control'}`}` );
            }
        }

        for( const [ id, el, sLeft, sTop ] of pendingScrollWrites )
        {
            el.scrollLeft = sLeft;
            el.scrollTop  = sTop;
            boxScrollCache.set( id, [ el, sLeft, sTop ]);
        }
    };

    const fireCrossedEvents = ( fromMs: number, toMs: number, forward: boolean ): void =>
    {
        const dir = forward ? 1 : -1;

        if(( toMs - fromMs ) * dir <= 0 ){ return }

        const startGen = playbackGen;
        const len      = mergedEvents.length;
        let lo         = 0;
        let hi         = len;

        while( lo < hi )
        {
            const mid = ( lo + hi ) >>> 1;
            const ts  = mergedEvents[ mid ]!.timestamp;

            if( forward ? ts <= fromMs : ts < fromMs ){ lo = mid + 1 }
            else { hi = mid }
        }

        for(
            let idx = forward ? lo : lo - 1;
            ( forward ? idx < len : idx >= 0 ) && !destroyed && playbackGen === startGen;
            idx += dir
        )
        {
            const ev = mergedEvents[ idx ]!;

            if(( ev.timestamp - toMs ) * dir > 0 ){ break }

            if( ev.type === T_ERR ){ callCb( onError, ev ) }
            else if( ev.type === T_FLAW ){ callCb( onFlaw, ev ) }
            else if( forward && ev.type === T_CLICK )
            {
                const ripple = mkDataDiv( 'click-ripple' );
                setBoxPos( ripple, ev.x, ev.y );
                addEl( viewportEl, ripple );

                const raf = requestAnimationFrame(() =>
                {
                    if( !destroyed && activeRipples.has( cleanup ))
                    {
                        setAnimStyles( ripple, [ '0', 'scale(1.6)' ]);
                    }
                });
                const timer   = setTimeout(() => cleanup(), 400 );
                const cleanup = (): void =>
                {
                    cancelAnimationFrame( raf );
                    clearTimeout( timer );
                    activeRipples.delete( cleanup );
                    ripple.remove();
                };
                activeRipples.add( cleanup );
            }
        }
    };

    const refreshView = (): void =>
    {
        reconcileAtTime( currentTimeMs );
        updateScale();
        updateControlsUI();
    };

    const commitPlaybackTime = ( timeMs: number, fireFromMs?: number, forward = true ): void =>
    {
        const startGen = playbackGen;
        currentTimeMs  = timeMs;
        reconcileAtTime( timeMs );

        if( fireFromMs !== undefined ){ fireCrossedEvents( fireFromMs, timeMs, forward ) }

        if( destroyed || playbackGen !== startGen ){ return }

        updateControlsUI();
        emitTick();
    };

    const seek = ( targetTimeMs: number ): void =>
    {
        if( destroyed ){ return }

        ++playbackGen;
        currentTimeMs = clamp( targetTimeMs, 0, durationMs );
        cancelAllWaapiHandles();
        clearClickRipples();

        if( playing )
        {
            lastFrameWall = nowMs();
            scheduleFrame();
        }

        refreshView();
        emitTick();
    };

    const pause = (): void =>
    {
        if( destroyed || !playing ){ return }

        ++playbackGen;
        playing = false;
        stopRaf();
        cancelAllWaapiHandles();
        syncPauseAttr();

        if( hasState ){ reconcileAtTime( currentTimeMs ) }

        updateControlsUI();
        callCb( onStateChange, false );
    };

    const scheduleFrame = (): void =>
    {
        if( destroyed || !playing || rafId !== null ){ return }

        rafId = requestAnimationFrame(( now ) =>
        {
            rafId = null;

            if( destroyed || !playing ){ return }

            const frameGen = playbackGen;
            const stale    = ( g = frameGen ): boolean => destroyed || !playing || playbackGen !== g;
            const prevTime = currentTimeMs;
            const delta    = ( now - lastFrameWall ) * speed;
            lastFrameWall  = now;
            const fwd      = speed >= 0;
            const fireFrom = includeStartEdge
                ? ( fwd ? prevTime - 1 : prevTime + 1 )
                : prevTime;
            includeStartEdge = false;

            const wrapOrPause = ( canLoop: boolean, targetMs: number, exact = false ): boolean =>
            {
                if( !canLoop ){ pause(); return true }

                const preWrapGen = playbackGen;
                seek( targetMs );

                if( stale( preWrapGen + 1 )){ scheduleFrame(); return true }

                includeStartEdge = !exact || currentTimeMs === targetMs;
                lastFrameWall    = nowMs();

                return false;
            };

            if( flawReel && flawWindows.length > 0 )
            {
                const rawNext = prevTime + delta;
                const currWin = findContainingFlawWindow( prevTime );

                if( !currWin )
                {
                    commitPlaybackTime( resolveInitialFlawReelTime( prevTime ));

                    if( stale()){ return scheduleFrame() }

                    includeStartEdge = true;
                }
                else
                {
                    const boundMs = fwd ? currWin.endMs : currWin.startMs;

                    if( fwd ? rawNext <= boundMs : rawNext >= boundMs )
                    {
                        commitPlaybackTime( rawNext, fireFrom, fwd );

                        if( stale()){ return scheduleFrame() }
                    }
                    else
                    {
                        fireCrossedEvents( fireFrom, boundMs, fwd );

                        if( stale()){ return scheduleFrame() }

                        const adjPred = ( cand: FlawReelWindow ): boolean => fwd ? cand.startMs > boundMs : cand.endMs < boundMs;
                        const adjWin  = fwd ? flawWindows.find( adjPred ) : flawWindows.findLast( adjPred );

                        if( adjWin )
                        {
                            commitPlaybackTime( fwd ? adjWin.startMs : adjWin.endMs );

                            if( stale()){ return scheduleFrame() }

                            includeStartEdge = true;
                        }
                        else
                        {
                            commitPlaybackTime( boundMs );

                            if( stale()){ return scheduleFrame() }

                            if( wrapOrPause( loop && edgeFlawMs( false ) > edgeFlawMs( true ), edgeFlawMs( fwd ))){ return }
                        }
                    }
                }
            }
            else
            {
                const clampedNext = clamp( prevTime + delta, 0, durationMs );
                commitPlaybackTime( clampedNext, fireFrom, fwd );

                if( stale()){ return scheduleFrame() }

                if(( fwd ? clampedNext >= durationMs : clampedNext <= 0 ) && wrapOrPause( loop && durationMs > 0, fwd ? 0 : durationMs, true ))
                {
                    return;
                }
            }

            scheduleFrame();
        });
    };

    const play = (): void =>
    {
        if( destroyed || playing ){ return }

        let jumpedToFlawEdge = false;

        if( flawReel && flawWindows.length > 0 )
        {
            if( !findContainingFlawWindow( currentTimeMs ))
            {
                seek( resolveInitialFlawReelTime( currentTimeMs ));
                jumpedToFlawEdge = true;
            }
            else if( speed > 0 ? currentTimeMs >= edgeFlawMs( false ) : currentTimeMs <= edgeFlawMs( true ))
            {
                seek( edgeFlawMs( speed > 0 ));
                jumpedToFlawEdge = true;
            }
        }
        else if( speed > 0 ? currentTimeMs >= durationMs : currentTimeMs <= 0 )
        {
            seek( speed > 0 ? 0 : durationMs );
        }

        if( destroyed ){ return }

        ++playbackGen;
        playing          = true;
        includeStartEdge = jumpedToFlawEdge
            || ( speed >= 0 ? currentTimeMs === 0 : ( durationMs > 0 && currentTimeMs === durationMs ));
        lastFrameWall    = nowMs();
        syncPauseAttr();

        if( hasState ){ reconcileAtTime( currentTimeMs ) }

        updateControlsUI();
        callCb( onStateChange, true );
        scheduleFrame();
    };

    const setSpeed = ( rate: number ): void =>
    {
        if( destroyed ){ return }

        if( rate === 0 )
        {
            pause();

            return;
        }

        ++playbackGen;
        speed = clampPlaybackSpeed( rate );
        cancelAllWaapiHandles();

        if( playing && hasState )
        {
            lastFrameWall = nowMs();
            reconcileAtTime( currentTimeMs );
        }

        updateControlsUI();
    };

    const setFlawReel = ( enabled: boolean ): void =>
    {
        if( destroyed ){ return }

        ++playbackGen;
        flawReelTouched = true;
        flawReel        = !!enabled;

        if( flawReel && flawWindows.length > 0 && !findContainingFlawWindow( currentTimeMs ))
        {
            seek( resolveInitialFlawReelTime( currentTimeMs ));
        }

        updateControlsUI();
    };

    const stepFlaw = ( forward: boolean ): ReplayErrorEvent | ReplayFlawEvent | null =>
    {
        if( destroyed || !flawPins.length ){ return null }

        const pred   = ( pin: ReplayErrorEvent | ReplayFlawEvent ): boolean =>
            forward ? pin.timestamp > currentTimeMs + 0.5 : pin.timestamp < currentTimeMs - 0.5;
        const target = ( forward ? flawPins.find( pred ) : flawPins.findLast( pred ))
            ?? flawPins[ forward ? 0 : flawPins.length - 1 ]!;
        seek( target.timestamp );

        return target;
    };

    const setScaleMode = ( mode: 'fit' | 'actual' ): void =>
    {
        if( destroyed ){ return }

        scaleMode = mode;
        updateScale();
        updateControlsUI();
    };

    const setFullscreen = ( enabled: boolean ): void =>
    {
        if( destroyed ){ return }

        isFullscreen = enabled;
        cachedFrameW = 0;
        cachedFrameH = 0;
        toggleCls( playerRootEl, 'fs', enabled );
        updateScale();
        updateControlsUI();
        callCb( onFullscreenChange, enabled );
    };

    const seekFromUserControl = ( ts: number ): void =>
    {
        if( flawReel && !findContainingFlawWindow( ts ))
        {
            flawReel        = false;
            flawReelTouched = true;
        }

        seek( ts );
    };

    const rebuildStateFolderAndPins = (): void =>
    {
        stateFolder     = new StateFolder( mergedEvents );
        const boxesById = new Map<number, VisualBox>();

        for( const ev of mergedEvents )
        {
            if( ev.type === T_SNAP || ev.type === T_PATCH )
            {
                for( const box of ( ev.type === T_SNAP ? ev.boxes : ev.upserts ))
                {
                    boxesById.set( box.id, box );
                }
            }
        }

        const nextFlawPins: Array<ReplayErrorEvent | ReplayFlawEvent> = [];
        const pins: Array<[ string, number, number, string ]> = [];

        let burstTarget = -1;
        let burstLastTs = 0;
        let burstPin: [ string, number, number, string ] | null = null;
        let burstHasSel = false;

        for( const ev of mergedEvents )
        {
            const tsText = fmtPinSec( ev.timestamp );

            if( ev.type === T_ERR )
            {
                nextFlawPins.push( ev );
                pins.push([ 'error', 5, ev.timestamp, `Error at ${tsText}: ${ev.message}` ]);
            }
            else if( ev.type === T_FLAW )
            {
                nextFlawPins.push( ev );
                const isHigh = ev.priority === REPLAY_FLAW_PRIORITY.HIGH;
                const label  = resolveTimelinePinLabel( ev.selector, ev.targetId, isHigh ? 'element' : 'control', boxesById );
                pins.push(
                    isHigh
                        ? [ 'flaw', 4, ev.timestamp, `High-priority flaw (${ev.clickCount} clicks on ${label}) at ${tsText}` ]
                        : [ 'flaw', 3, ev.timestamp, `Low-priority dead control (${label}) at ${tsText}` ]
                );
            }
            else if( ev.type === T_CLICK )
            {
                burstPin    = null;
                const label = resolveTimelinePinLabel( ev.selector, ev.targetId, 'element', boxesById );
                pins.push([ 'click', 2, ev.timestamp, `Click on ${label} at ${tsText}` ]);
            }
            else if( ev.type === T_INPUT )
            {
                const explicitSel = ev.selector?.trim() || undefined;

                if( burstPin !== null && burstTarget === ev.targetId && ( ev.timestamp - burstLastTs ) <= DEFAULT_INPUT_PIN_COALESCE_MS )
                {
                    burstLastTs = ev.timestamp;

                    if( !burstHasSel && explicitSel !== undefined )
                    {
                        burstHasSel   = true;
                        burstPin[ 3 ] = `Input on ${explicitSel} at ${fmtPinSec( burstPin[ 2 ])}`;
                    }
                }
                else
                {
                    const label = resolveTimelinePinLabel( ev.selector, ev.targetId, 'input', boxesById );
                    burstPin    = [ 'input', 1, ev.timestamp, `Input on ${label} at ${tsText}` ];
                    pins.push( burstPin );
                    burstTarget = ev.targetId;
                    burstLastTs = ev.timestamp;
                    burstHasSel = explicitSel !== undefined;
                }
            }
        }

        flawPins = nextFlawPins;

        const windows: FlawReelWindow[] = [];

        for( const pin of nextFlawPins )
        {
            const startMs = max( 0, pin.timestamp - DEFAULT_FLAW_REEL_PRE_ROLL_MS );
            const endMs   = min( durationMs, pin.timestamp + DEFAULT_FLAW_REEL_POST_ROLL_MS );
            const lastWin = windows[ windows.length - 1 ];

            if( lastWin && startMs <= lastWin.endMs )
            {
                lastWin.endMs = max( lastWin.endMs, endMs );
                lastWin.pins.push( pin );
            }
            else
            {
                windows.push({ startMs : startMs, endMs : endMs, pins : [ pin ] });
            }
        }

        flawWindows = windows;

        if( windows.length === 0 ){ flawReel = false }
        else if( requestedFlawReel && !flawReelTouched ){ flawReel = true }

        if( timelinePinsHostEl )
        {
            clrEl( timelinePinsHostEl );
            const denom = max( 1, durationMs );

            for( const [ kind, tier, timestamp, title ] of pins )
            {
                const marker = mkBtn( '', ( e ) =>
                {
                    e.stopPropagation();
                    seekFromUserControl( timestamp );
                }, `p0 p${tier}` );
                marker.title        = title;
                setAttr( marker, 'aria-label', title );
                marker.style.left   = `${clamp(( timestamp / denom ) * 100, 0, 100 )}%`;
                marker.style.zIndex = String( tier );
                setAttr( marker, 'data-pin-kind', kind );
                addEl( timelinePinsHostEl, marker );
            }
        }
    };

    const rootDeclsAt = ( timeMs: number ): string =>
    {
        let lo = 1;
        let hi = rootStyleTimeline.length;

        while( lo < hi )
        {
            const mid = ( lo + hi ) >>> 1;

            if( rootStyleTimeline[ mid ]![ 0 ] <= timeMs ){ lo = mid + 1 }
            else { hi = mid }
        }

        return rootStyleTimeline[ lo - 1 ]?.[ 2 ] ?? '';
    };

    const syncRootStyleRule = ( timeMs: number ): void =>
    {
        const rootDecls = rootDeclsAt( timeMs );

        if( rootDecls === renderedRootDecls ){ return }

        renderedRootDecls = rootDecls;
        const lines       = [ scopedSheetHead ];

        if( rootDecls )
        {
            lines.push(
                `:where(${stageSel}){${rootDecls}}`,
                `:where(${'button,input,textarea,select'.replace( /[a-z]+/g, `${stageSel} $&` )}){${'color font line-height letter-spacing text-transform text-align'.replace( /\S+/g, '$&:inherit;' )}}`
            );
        }

        if( scopedSheetTail ){ lines.push( scopedSheetTail ) }

        setTxt( scopedStyleEl, lines.join( '\n' ));
    };

    const rebuildScopedStyleSheet = (): void =>
    {
        const lines: string[] = [];
        const hovAttr         = `[${ATTR_HOVER}="true"]`;
        const restRule        = ( sel: string ): string =>
            `:where(${stageSel} ${sel}:not([data-hover-style-id]${hovAttr}))`;
        const pushRule        = ( sel: string, rec: VisualStyleRecord | undefined ): void =>
        {
            const decls = rec ? styleRecordToDeclarations( rec, assetBaseUrl, cssUrlOpts, scopedFontFamilies ) : '';

            if( decls ){ lines.push( `${sel}{${decls}}` ) }
        };

        styleSharedClasses.clear();
        effectiveStyles.clear();
        const sharedBaseIds = new Set<number>();
        const entries: Array<readonly [ number, VisualStyleRecord ]> = [];

        for( const [ idStr, record ] of Object.entries( mergedStyles ))
        {
            const numId = Number( idStr );

            if( !isFin( numId ) || numId <= 0 ){ continue }

            entries.push([ numId, record ]);
            const baseIds: number[] = [];
            const visited           = new Set<number>([ numId ]);
            const walk              = ( id: number ): void =>
            {
                forEachExt( mergedStyles[ id ]?.ext, ( baseId ) =>
                {
                    if( isFin( baseId ) && baseId > 0 && !visited.has( baseId ))
                    {
                        visited.add( baseId );
                        walk( baseId );
                        baseIds.push( baseId );
                        sharedBaseIds.add( baseId );
                    }
                });
            };
            walk( numId );

            if( baseIds.length > 0 )
            {
                styleSharedClasses.set( numId, baseIds.map(( id ) => `r-s${id}` ).join( ' ' ));
            }
        }

        for( const baseId of sharedBaseIds )
        {
            pushRule( `${restRule( `.r-s${baseId}` )},${restRule( `[data-style-id="${baseId}"]` )}`, mergedStyles[ baseId ]);
        }

        for( const [ numId, record ] of entries )
        {
            if( !sharedBaseIds.has( numId )){ pushRule( restRule( `[data-style-id="${numId}"]` ), record ) }

            pushRule( `${stageSel} [data-hover-style-id="${numId}"]${hovAttr}`, getEffectiveStyle( numId ));
        }

        for( const entry of rootStyleTimeline )
        {
            entry[ 2 ] = styleRecordToDeclarations( entry[ 1 ], assetBaseUrl, cssUrlOpts, scopedFontFamilies );
        }

        scopedSheetHead   = [ chromeCss, ...mergedFontRules ].join( '\n' );
        scopedSheetTail   = lines.join( '\n' );
        renderedRootDecls = null;
        stylesDirty       = false;
        syncHeadFonts();
        syncRootStyleRule( currentTimeMs );
    };

    const setRootStyleAt = ( timeMs: number, record: VisualStyleRecord ): void =>
    {
        // Headers and RESIZE carriers hold the full effective root style (a dropped key means html/body no longer sets it);
        // each entry applies until the next, and a later-merged entry at the same time replaces the earlier one
        const rootStyle: VisualStyleRecord = {};

        for( const key of STYLE_PROP_KEYS )
        {
            const val = Object.hasOwn( record, key ) ? record[ key ] : undefined;

            if( typeof val === 'string' && val.length > 0 ){ rootStyle[ key ] = val }
        }

        const rootDecls = styleRecordToDeclarations( rootStyle, assetBaseUrl, cssUrlOpts, scopedFontFamilies );
        let at          = rootStyleTimeline.length;

        while( at > 0 && rootStyleTimeline[ at - 1 ]![ 0 ] > timeMs ){ at-- }

        if( rootStyleTimeline[ at - 1 ]?.[ 0 ] === timeMs )
        {
            rootStyleTimeline[ at - 1 ]![ 1 ] = rootStyle;
            rootStyleTimeline[ at - 1 ]![ 2 ] = rootDecls;
        }
        else
        {
            rootStyleTimeline.splice( at, 0, [ timeMs, rootStyle, rootDecls ]);
        }
    };

    const mergeDecodedFrame = ( chunk: DecodedReplayFrame ): void =>
    {
        const rawOffset = chunk.sessionOffsetMs ?? 0;

        if( baseSessionOffsetMs === null )
        {
            baseSessionOffsetMs = rawOffset;
        }
        else if( rawOffset < baseSessionOffsetMs )
        {
            const rebaseShift = baseSessionOffsetMs - rawOffset;
            mergedEvents      = mergedEvents.map(( ev ) => shiftReplayEvent( ev, rebaseShift ));

            if( durationMs > 0 || mergedEvents.length > 0 ){ durationMs += rebaseShift }

            if( currentTimeMs > 0 ){ currentTimeMs += rebaseShift }

            for( const entry of rootStyleTimeline ){ entry[ 0 ] += rebaseShift }

            baseSessionOffsetMs = rawOffset;
            cancelAllWaapiHandles();
        }

        const offsetDelta   = rawOffset - baseSessionOffsetMs;
        const styleIdOffset = chunk.dictReset && maxMergedStyleId > 0
            ? ( activeStyleIdOffset = maxMergedStyleId )
            : activeStyleIdOffset;

        for( const [ idStr, record ] of Object.entries( chunk.styles ))
        {
            const numId = Number( idStr );

            if( isFin( numId ) && numId > 0 )
            {
                const remappedId = numId + styleIdOffset;
                const cloned     = cloneVisualStyleRecord( record );

                if( styleIdOffset > 0 && cloned.ext !== undefined )
                {
                    cloned.ext = isArr( cloned.ext )
                        ? cloned.ext.map(( baseId ) => baseId > 0 ? baseId + styleIdOffset : baseId )
                        : cloned.ext + styleIdOffset;
                }

                mergedStyles[ remappedId ] = cloned;
                maxMergedStyleId           = max( maxMergedStyleId, remappedId );
                effectiveStyles.clear();
                stylesDirty = true;
            }
        }

        if( chunk.rootStyle ){ setRootStyleAt( offsetDelta, chunk.rootStyle ) }

        let chunkEventsMaxEndMs = 0;

        for( const ev of chunk.events )
        {
            if( styleIdOffset > 0 && ( ev.type === T_SNAP || ev.type === T_PATCH ))
            {
                for( const box of ( ev.type === T_SNAP ? ev.boxes : ev.upserts ))
                {
                    if( box.styleId > 0 ){ box.styleId += styleIdOffset }

                    if( box.hoverStyleId !== undefined && box.hoverStyleId > 0 ){ box.hoverStyleId += styleIdOffset }
                }
            }

            const shifted = shiftReplayEvent( ev, offsetDelta );

            if( ev.type === T_RESIZE && ev.rootStyle ){ setRootStyleAt( shifted.timestamp, ev.rootStyle ) }

            if( ev.type === T_SNAP && ev.fonts )
            {
                // Recordings are untrusted input: re-sanitize and keep only well-formed @font-face rules (page fonts are session-global)
                const beforeFonts = mergedFontRules.size;
                const cleanFonts  = sanitizeFontFaceCss( ev.fonts, { baseHref : assetBaseUrl, allowRelative : allowRelUrl });

                for( const rule of cleanFonts.split( /(?=@font-face\{)/ ))
                {
                    const scoped = rule ? scopeFontFaceRule( rule ) : '';

                    if( scoped ){ mergedFontRules.add( scoped ) }
                }

                if( mergedFontRules.size !== beforeFonts ){ stylesDirty = true }
            }

            insertReplayEventSorted( mergedEvents, shifted );
            const evEnd   = shifted.type === T_ANIM ? shifted.timestamp + shifted.duration : shifted.timestamp;

            if( evEnd > chunkEventsMaxEndMs ){ chunkEventsMaxEndMs = evEnd }
        }

        durationMs = max( durationMs, max( 0, offsetDelta + ( chunk.duration || 0 )), chunkEventsMaxEndMs );
    };

    const ingestFrameEnvelope = ( frame: ReplayRecording ): boolean =>
    {
        const prevSessionId    = decodeContext.sessionId;
        const isSessionChange  = frame.sid !== undefined && prevSessionId !== undefined && frame.sid !== prevSessionId;
        const drained          = ingestContiguousReplayFrame( frame, decodeContext );
        const didSwitchSession = isSessionChange && decodeContext.sessionId === frame.sid;

        if( didSwitchSession ){ resetStageAndTimeline( true ) }

        if( drained.length === 0 ){ return didSwitchSession }

        if( hasStandalonePreview && frame.fn !== undefined ){ resetStageAndTimeline( false ) }

        if( frame.fn === undefined ){ hasStandalonePreview = true }

        for( const decoded of drained ){ mergeDecodedFrame( decoded ) }

        return true;
    };

    const applyResetFrames = (
        frames: readonly ReplayRecording[],
        autoPlay: boolean,
        initLoad: boolean
    ): void =>
    {
        if( destroyed ){ return }

        const wasFullscreen = !initLoad && isFullscreen;
        ++playbackGen;
        pause();
        resetReplayDecodeContext( decodeContext );
        resetStageAndTimeline( true );

        const sorted     = sortReplayFrameBatch( frames );
        const firstFrame = sorted[ 0 ];

        if( firstFrame && firstFrame.fn !== undefined && firstFrame.fn > 1 && firstFrame.sb === undefined )
        {
            decodeContext.nextExpectedFrameNumber = firstFrame.fn;
        }

        for( const frame of sorted ){ ingestFrameEnvelope( frame ) }

        if( initLoad && requestedFlawReel && !flawReelTouched ){ flawReel = true }

        rebuildStateFolderAndPins();
        rebuildScopedStyleSheet();

        if( wasFullscreen ){ setFullscreen( true ) }

        seek( flawReel && flawWindows.length > 0 ? resolveInitialFlawReelTime( 0 ) : 0 );

        if( autoPlay ){ play() }
    };

    const applyAppendedFrames = ( frames: readonly ReplayRecording[]): void =>
    {
        if( destroyed || frames.length === 0 ){ return }

        let didMutate = false;

        for( const frame of sortReplayFrameBatch( frames ))
        {
            if( ingestFrameEnvelope( frame )){ didMutate = true }
        }

        if( !didMutate ){ return }

        currentTimeMs = clamp( currentTimeMs, 0, durationMs );
        rebuildStateFolderAndPins();

        if( stylesDirty ){ rebuildScopedStyleSheet() }

        refreshView();
    };

    const onKeyDown = ( e: KeyboardEvent ): void =>
    {
        if( !destroyed && e.key === 'Escape' && isFullscreen ){ setFullscreen( false ) }
    };

    const onPlayerKeyDown = ( e: KeyboardEvent ): void =>
    {
        if( destroyed || e.ctrlKey || e.metaKey || e.altKey ){ return }

        const target  = e.target as HTMLElement | null;
        const tag     = target ? low( target.tagName ) : '';
        const isSpace = e.key === ' ' || e.code === 'Space';
        const isRange = tag === 'input' && ( target as HTMLInputElement ).type === 'range';

        if(( tag === 'input' || tag === 'select' || tag === 'textarea' ) && !( isRange && isSpace )){ return }

        const k = e.key;

        if( isSpace && tag !== 'button' ){ playing ? pause() : play() }
        else if( k === 'ArrowLeft' || k === 'ArrowRight' ){ seek( currentTimeMs + ( e.shiftKey ? 5000 : 1000 ) * ( k === 'ArrowRight' ? 1 : -1 )) }
        else if( low( k ) === 'f' ){ setFullscreen( !isFullscreen ) }
        else if( k === 'Escape' && isFullscreen ){ setFullscreen( false ) }
        else { return }

        e.preventDefault();
    };

    const destroy = (): void =>
    {
        if( destroyed ){ return }

        const wasPlaying = playing;
        const wasFs      = isFullscreen;
        destroyed        = true;
        playing          = false;
        isFullscreen     = false;
        pendingAsyncOps  = 0;
        ++ingestEpoch;
        ++playbackGen;

        stopRaf();
        mergedFontRules.clear();
        scopedFontFamilies.clear();
        syncHeadFonts();
        clearStageBoxes();

        if( wasPlaying ){ callCb( onStateChange, false ) }

        if( wasFs ){ callCb( onFullscreenChange, false ) }

        window.removeEventListener( 'keydown', onKeyDown );
        playerRootEl.removeEventListener( 'keydown', onPlayerKeyDown );
        resizeObserver?.disconnect();
        resizeObserver = null;

        clrEl( shadowRoot );
        hostEl.remove();

        if( didSetIgnore )
        {
            if( prevIgnoreAttr === null ){ container.removeAttribute( ATTR_IGNORE ) }
            else { setAttr( container, ATTR_IGNORE, prevIgnoreAttr ) }
        }
    };

    const enqueueBinaryOperation = (
        items: readonly ReplayFrameInput[],
        epoch: number,
        isReset: boolean,
        autoPlayAfterLoad: boolean,
        initLoad: boolean
    ): Promise<void> =>
    {
        pendingAsyncOps += 1;
        const opPromise  = ingestChain.then( async () =>
        {
            try
            {
                if( !isReset && constructorError !== null ){ throw constructorError }

                const frames: ReplayRecording[] = [];

                for( const item of items )
                {
                    if( destroyed || epoch !== ingestEpoch ){ return }

                    frames.push(
                        isBinaryReplayInput( item )
                            ? await decompressReplayFrame( item )
                            : parseReplayRecordingInput( item )
                    );
                }

                if( destroyed || epoch !== ingestEpoch ){ return }

                if( isReset ){ applyResetFrames( frames, autoPlayAfterLoad, initLoad ) }
                else { applyAppendedFrames( frames ) }
            }
            catch( err )
            {
                if( err !== constructorError && ( destroyed || epoch !== ingestEpoch )){ return }

                if( initLoad )
                {
                    constructorError = err;
                    destroy();
                }
                else if( isReset && epoch === ingestEpoch )
                {
                    ++ingestEpoch;
                    pendingAsyncOps = 0;
                }

                throw err;
            }
            finally
            {
                if( epoch === ingestEpoch && pendingAsyncOps > 0 ){ pendingAsyncOps -= 1 }
            }
        });

        ingestChain = opPromise.catch(() => undefined );

        if( isReset ){ readyPromise = opPromise }

        return opPromise;
    };

    const runResetLoad = (
        rec: ReplayFrameInput | ReadonlyArray<ReplayFrameInput>,
        autoPlay: boolean,
        initLoad: boolean
    ): void | Promise<void> =>
    {
        const [ items, hasBinary ] = prepareFrameInputs( rec );

        if( destroyed ){ return hasBinary ? Promise.resolve() : undefined }

        const epoch     = ++ingestEpoch;
        pendingAsyncOps = 0;

        if( !hasBinary )
        {
            try
            {
                applyResetFrames( parseSyncFrames( items ), !!autoPlay, initLoad );
                readyPromise = Promise.resolve();
            }
            catch( err )
            {
                if( initLoad ){ destroy() }

                throw err;
            }

            return;
        }

        if( initLoad )
        {
            updateScale();
            updateControlsUI();
        }
        else
        {
            pause();
        }

        const p = enqueueBinaryOperation( items, epoch, true, !!autoPlay, initLoad );

        if( !initLoad ){ return p }
    };

    const loadRecording = (
        rec: ReplayFrameInput | ReadonlyArray<ReplayFrameInput>,
        autoPlay: boolean
    ): void | Promise<void> => runResetLoad( rec, autoPlay, false );

    const appendChunk = (
        chunk: ReplayFrameInput | ReadonlyArray<ReplayFrameInput>
    ): void | Promise<void> =>
    {
        const [ items, hasBinary ] = prepareFrameInputs( chunk );

        if( destroyed ){ return hasBinary ? Promise.resolve() : undefined }

        if( !hasBinary )
        {
            if( items.length === 0 ){ return }

            const parsedFrames = parseSyncFrames( items );

            if( pendingAsyncOps === 0 ){ applyAppendedFrames( parsedFrames ) }
            else
            {
                void enqueueBinaryOperation( parsedFrames, ingestEpoch, false, false, false ).catch(( err ) =>
                {
                    if( err !== constructorError ){ throw err }
                });
            }

            return;
        }

        return enqueueBinaryOperation( items, ingestEpoch, false, false, false );
    };

    if( didSetIgnore ){ setAttr( container, ATTR_IGNORE, 'true' ) }

    const cursorSvg  = document.createElementNS( SVG_NS, 'svg' );
    const cursorPath = document.createElementNS( SVG_NS, 'path' );
    setAttr( cursorSvg, 'viewBox', '0 0 24 24' );
    setAttr( cursorPath, 'd', 'M4 2l16 9-7 2 3 8-3 1-3-8-6 5z' );
    setAttr( cursorPath, 'fill', '#ef4444' );
    setAttr( cursorPath, 'stroke', '#fff' );
    setAttr( cursorPath, 'stroke-width', '2' );
    addEl( cursorSvg, cursorPath );
    addEl( cursorEl, cursorSvg );

    viewportEl.append( docCanvasEl, fixedCanvasEl, flawRingsLayerEl, cursorEl );
    addEl( stageWrapEl, viewportEl );
    stageFrameEl.append( stageWrapEl, errorBannerEl );
    playerRootEl.append( scopedStyleEl, stageFrameEl );

    if( showControls )
    {
        const bar          = mkEl( 'footer' );
        const timelineWrap = mkDiv( 'c5' );
        scrubberEl         = mkEl( 'input', { type : 'range', min : '0', max : '1', value : '0', 'aria-label' : 'Seek timeline' });
        onEv( scrubberEl, 'input', () => seekFromUserControl( Number( scrubberEl!.value )));
        onEv( scrubberEl, 'change', () =>
        {
            const ts = Number( scrubberEl!.value );

            if( ts !== round( currentTimeMs ) || ( flawReel && !findContainingFlawWindow( ts ))){ seekFromUserControl( ts ) }
        });

        timelinePinsHostEl = mkDiv( 'c1' );
        const tooltipEl    = mkDataDiv( 'tooltip' );
        const tipTimeEl    = mkEl( 'b' );
        const tipTzEl      = tzList.length > 0 ? mkEl( 'span' ) : null;
        setDisp( tooltipEl, false );
        tooltipEl.append( tipTimeEl, ...( tipTzEl ? [ tipTzEl ] : [] ));

        const updateTimelineTooltip = ( e: Event ): void =>
        {
            if( destroyed || !scrubberEl ){ return }

            const rect    = scrubberEl.getBoundingClientRect();
            const rw      = rect.width;
            const ratio   = rw > 0 ? clamp((( e as MouseEvent ).clientX - rect.left ) / rw, 0, 1 ) : 0;
            const hoverMs = ratio * durationMs;
            const t       = round( hoverMs / 100 );
            const s       = t / 10 | 0;
            const m       = s / 60 | 0;
            const h       = m / 60 | 0;
            const p       = ( n: number ): string => `${n < 10 ? '0' : ''}${n}`;

            setTxt( tipTimeEl, `${h ? `${p( h )}:` : ''}${p( m % 60 )}:${p( s % 60 )}.${t % 10}` );

            if( tipTzEl && baseEpochMs !== null )
            {
                const d = new Date( baseEpochMs + hoverMs );
                setTxt( tipTzEl, tzList.map(([ lbl, fmt ]) => lbl + fmt.format( d )).join( '\n' ));
            }

            setDisp( tooltipEl, true );

            if( rw > 0 )
            {
                const hw = tooltipEl.offsetWidth / 2;
                tooltipEl.style.left = `${hw > 0 ? clamp( ratio * rw, min( hw, rw / 2 ), max( hw, rw - hw )) : ratio * rw}px`;
            }
        };

        const hideTimelineTooltip = (): void => setDisp( tooltipEl, false );

        for( const p of [ 'pointer', 'mouse' ])
        {
            onEv( timelineWrap, `${p}move`, updateTimelineTooltip );
            onEv( timelineWrap, `${p}leave`, hideTimelineTooltip );
        }

        timelineWrap.append( scrubberEl, timelinePinsHostEl, tooltipEl );

        const bottomRow = mkDiv( 'c6 c7' );
        const leftGroup = mkDiv( 'c6' );
        const mkFlawBtn = ( label: string, fwd: boolean ): HTMLButtonElement => mkBtn( label, () =>
        {
            pause();
            stepFlaw( fwd );
        });
        playBtnEl     = mkBtn( '', () => ( playing ? pause() : play()), 'b1' );
        timeLabelEl   = mkEl( 'span', { class : 'c8' });
        prevFlawBtnEl = mkFlawBtn( '⏮ Prev', false );
        flawReelBtnEl = mkBtn( '', () => setFlawReel( !flawReel ), 'b2' );
        nextFlawBtnEl = mkFlawBtn( 'Next ⏭', true );
        leftGroup.append( playBtnEl, timeLabelEl, prevFlawBtnEl, flawReelBtnEl, nextFlawBtnEl );

        const rightGroup = mkDiv( 'c6' );
        scaleBtnEl       = mkBtn( '', () => setScaleMode( scaleMode === 'fit' ? 'actual' : 'fit' ));
        speedSelectEl    = mkEl( 'select', { 'aria-label' : 'Playback speed' });

        for( const rate of SPEED_OPTIONS )
        {
            const opt = mkEl( 'option', { value : String( rate ) });
            setTxt( opt, `${rate}x` );

            if( rate === speed ){ opt.selected = true }

            addEl( speedSelectEl, opt );
        }

        onEv( speedSelectEl, 'change', () => setSpeed( Number( speedSelectEl!.value )));
        fullscreenBtnEl = mkBtn( '', () => setFullscreen( !isFullscreen ), 'b3' );

        rightGroup.append( scaleBtnEl, speedSelectEl, fullscreenBtnEl );
        bottomRow.append( leftGroup, rightGroup );
        bar.append( timelineWrap, bottomRow );
        addEl( playerRootEl, bar );
    }

    addEl( shadowRoot, playerRootEl );
    addEl( container, hostEl );

    if( typeof ResizeObserver !== 'undefined' )
    {
        resizeObserver = new ResizeObserver(( entries ) =>
        {
            if( destroyed ){ return }

            const cr     = entries[ 0 ]?.contentRect;
            cachedFrameW = cr && cr.width > 0 && cr.height > 0 ? cr.width : 0;
            cachedFrameH = cachedFrameW ? cr!.height : 0;

            updateScale();
        });
        resizeObserver.observe( stageFrameEl );
    }

    onEv( playerRootEl, 'keydown', onPlayerKeyDown as EventListener );
    onEv( window, 'keydown', onKeyDown as EventListener );
    void runResetLoad( recording, !!optAutoPlay, true );

    return [
        () => [ readyPromise, playing, isFullscreen, scaleMode, currentTimeMs, durationMs, speed, flawReel ],
        loadRecording,
        appendChunk,
        play,
        pause,
        setSpeed,
        setFlawReel,
        () => flawWindows.map(( w ) => ({ startMs : w.startMs, endMs : w.endMs, pins : [ ...w.pins ] })),
        stepFlaw,
        setScaleMode,
        setFullscreen,
        seek,
        destroy,
        shadowRoot
    ];
}

export class ReplayPlayer
{
    #c : PlayerCore;

    constructor(
        container: HTMLElement,
        recording: ReplayFrameInput | ReadonlyArray<ReplayFrameInput>,
        options: ReplayPlayerOptions = {}
    )
    {
        this.#c = createPlayerCore( container, recording, options );
    }

    get #s(): PlayerStateTuple { return this.#c[ 0 ]() }

    get shadowRoot(): ShadowRoot { return this.#c[ 13 ] }

    get ready(): Promise<void> { return this.#s[ 0 ] }

    get isPlaying(): boolean { return this.#s[ 1 ] }

    get isFullscreen(): boolean { return this.#s[ 2 ] }

    get scaleMode(): 'fit' | 'actual' { return this.#s[ 3 ] }

    get currentTime(): number { return this.#s[ 4 ] }

    get duration(): number { return this.#s[ 5 ] }

    get speed(): number { return this.#s[ 6 ] }

    get flawReel(): boolean { return this.#s[ 7 ] }

    loadRecording(
        recording: ReplayRecording | string | ReadonlyArray<ReplayRecording | string>,
        autoPlay?: boolean
    ): void;
    loadRecording(
        recording: ReplayBinaryInput | ReadonlyArray<ReplayBinaryInput>,
        autoPlay?: boolean
    ): Promise<void>;
    loadRecording(
        recording: ReplayFrameInput | ReadonlyArray<ReplayFrameInput>,
        autoPlay?: boolean
    ): void | Promise<void>;
    loadRecording(
        recording: ReplayFrameInput | ReadonlyArray<ReplayFrameInput>,
        autoPlay = false
    ): void | Promise<void>
    {
        return this.#c[ 1 ]( recording, autoPlay );
    }

    appendChunk( chunk: ReplayRecording | string | ReadonlyArray<ReplayRecording | string> ): void;
    appendChunk( chunk: ReplayBinaryInput | ReadonlyArray<ReplayBinaryInput> ): Promise<void>;
    appendChunk( chunk: ReplayFrameInput | ReadonlyArray<ReplayFrameInput> ): void | Promise<void>;
    appendChunk( chunk: ReplayFrameInput | ReadonlyArray<ReplayFrameInput> ): void | Promise<void>
    {
        return this.#c[ 2 ]( chunk );
    }

    play(): void { this.#c[ 3 ]() }

    pause(): void { this.#c[ 4 ]() }

    toggle(): void
    {
        if( this.isPlaying ){ this.pause() }
        else { this.play() }
    }

    setSpeed( rate: number ): void { this.#c[ 5 ]( rate ) }

    setFlawReel( enabled: boolean ): void { this.#c[ 6 ]( enabled ) }

    getFlawWindows(): FlawReelWindow[] { return this.#c[ 7 ]() }

    nextFlaw(): ReplayErrorEvent | ReplayFlawEvent | null { return this.#c[ 8 ]( true ) }

    prevFlaw(): ReplayErrorEvent | ReplayFlawEvent | null { return this.#c[ 8 ]( false ) }

    setScaleMode( mode: 'fit' | 'actual' ): void { this.#c[ 9 ]( mode ) }

    toggleScaleMode(): void { this.setScaleMode( this.scaleMode === 'fit' ? 'actual' : 'fit' ) }

    setFullscreen( enabled: boolean ): void { this.#c[ 10 ]( enabled ) }

    toggleFullscreen(): void { this.setFullscreen( !this.isFullscreen ) }

    seek( targetTimeMs: number ): void { this.#c[ 11 ]( targetTimeMs ) }

    destroy(): void { this.#c[ 12 ]() }
}
