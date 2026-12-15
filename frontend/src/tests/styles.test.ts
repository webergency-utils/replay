import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_MAX_FONT_FACE_BYTES } from '../constants';
import * as stylesModule from '../styles';
import
{
    collectFontFaceCss,
    measureUtf8Bytes,
    resolveAssetUrl,
    rewriteCssUrls,
    safeClosest,
    safeMatches,
    sanitizeFontFaceCss
}
    from '../styles';

describe( 'styles module (URL sanitization, selector helpers & StyleSheetSlicer retirement)', () =>
{
    beforeEach(() =>
    {
        document.head.innerHTML = '';
        document.body.innerHTML = '';
    });

    afterEach(() =>
    {
        document.head.innerHTML = '';
        document.body.innerHTML = '';
        vi.restoreAllMocks();
    });

    describe( 'module surface & StyleSheetSlicer retirement', () =>
    {
        it( 'retires StyleSheetSlicer, retargetStageCss, and CSSOM AST helpers while exporting only the 5 pure helpers plus the 2 @font-face helpers', () =>
        {
            // Arrange
            const expectedExports =
            [
                'collectFontFaceCss',
                'measureUtf8Bytes',
                'resolveAssetUrl',
                'rewriteCssUrls',
                'safeClosest',
                'safeMatches',
                'sanitizeFontFaceCss'
            ];

            // Act
            const actualExports = Object.keys( stylesModule ).sort();

            // Assert
            expect( actualExports ).toEqual( expectedExports );
            expect( 'StyleSheetSlicer' in stylesModule ).toBe( false );
            expect( 'retargetStageCss' in stylesModule ).toBe( false );
            expect( 'escapeCssIdent' in stylesModule ).toBe( false );
            expect( 'splitTopLevel' in stylesModule ).toBe( false );
            expect( 'stripCssComments' in stylesModule ).toBe( false );
        });
    });

    describe( 'measureUtf8Bytes', () =>
    {
        it( 'computes exact UTF-8 byte lengths for empty, ASCII, multi-byte BMP, and astral plane strings', () =>
        {
            // Arrange
            const emptyText  = '';
            const asciiText  = 'button.pay-btn';
            const bulletText = '••••';
            const emojiText  = '🎨replay';

            // Act
            const emptyBytes  = measureUtf8Bytes( emptyText );
            const asciiBytes  = measureUtf8Bytes( asciiText );
            const bulletBytes = measureUtf8Bytes( bulletText );
            const emojiBytes  = measureUtf8Bytes( emojiText );

            // Assert
            expect( emptyBytes ).toBe( 0 );
            expect( asciiBytes ).toBe( 14 );
            expect( bulletBytes ).toBe( 12 );
            expect( emojiBytes ).toBe( 10 );
        });
    });

    describe( 'resolveAssetUrl', () =>
    {
        it( 'resolves relative URLs, preserves fragments and safe raster data URLs, and blocks unsafe schemes', () =>
        {
            // Arrange
            const baseHref = 'https://design.example.com/assets/css/main.css';
            const safePng  = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAUA';
            const safeJpeg = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/';
            const safeGif  = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
            const safeWebp = 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAv';

            // Act
            const emptyUrl      = resolveAssetUrl( '   ', baseHref );
            const fontUrl       = resolveAssetUrl( '../fonts/inter.woff2', baseHref );
            const rootImgUrl    = resolveAssetUrl( '/images/hero.png', baseHref );
            const fallbackBase  = resolveAssetUrl( 'logo.png', 'about:blank' );
            const fragmentUrl   = resolveAssetUrl( '#svg-clip-mask', baseHref );
            const pngResult     = resolveAssetUrl( safePng, baseHref );
            const jpegResult    = resolveAssetUrl( safeJpeg, baseHref );
            const gifResult     = resolveAssetUrl( safeGif, baseHref );
            const webpResult    = resolveAssetUrl( safeWebp, baseHref );
            const safeAvif      = 'data:image/avif;base64,AAAAIGZ0eXBhdmlm';
            const avifResult    = resolveAssetUrl( safeAvif, baseHref );
            const jsScheme      = resolveAssetUrl( 'javascript:alert(1)', baseHref );
            const obfJsScheme   = resolveAssetUrl( 'java\n\tscript:alert(1)', baseHref );
            const vbScheme      = resolveAssetUrl( 'vbscript:msgbox(1)', baseHref );
            const htmlData      = resolveAssetUrl( 'data:text/html,<script>alert(1)</script>', baseHref );
            const svgData       = resolveAssetUrl( 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=', baseHref );
            const mailtoScheme  = resolveAssetUrl( 'mailto:sec@example.com', baseHref );

            // Assert
            expect( emptyUrl ).toBe( '' );
            expect( fontUrl ).toBe( 'https://design.example.com/assets/fonts/inter.woff2' );
            expect( rootImgUrl ).toBe( 'https://design.example.com/images/hero.png' );
            expect( fallbackBase ).toContain( '/logo.png' );
            expect( fragmentUrl ).toBe( '#svg-clip-mask' );
            expect( pngResult ).toBe( safePng );
            expect( jpegResult ).toBe( safeJpeg );
            expect( gifResult ).toBe( safeGif );
            expect( webpResult ).toBe( safeWebp );
            expect( avifResult ).toBe( safeAvif );
            expect( jsScheme ).toBe( '' );
            expect( obfJsScheme ).toBe( '' );
            expect( vbScheme ).toBe( '' );
            expect( htmlData ).toBe( '' );
            expect( svgData ).toMatch( /^data:image\/svg\+xml;base64,/ );
            expect( mailtoScheme ).toBe( '' );
        });
    });

    describe( 'rewriteCssUrls', () =>
    {
        it( 'rewrites url(...) tokens, preserves #fragment and safe raster/sanitized SVG data URLs, and blocks javascript:, vbscript:, and @import', () =>
        {
            // Arrange
            const baseHref = 'https://design.example.com/static/css/theme.css';
            const safePng  = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAUA';
            const rawCss   = [
                '@import url("./legacy.css");',
                '.icon { background-image: url(../img/icon.png); mask-image: url("#badge-clip"); }',
                `.raster { background-image: url("${safePng}"); }`,
                '.evil-js { background-image: url("javascript:alert(1)"); }',
                ".evil-vb { background-image: url('vbscript:msgbox(1)'); }",
                '.evil-svg { background-image: url("data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9ImFsZXJ0KDEpIj48L3N2Zz4="); }'
            ].join( ' ' );

            // Act
            const emptyRewritten = rewriteCssUrls( '', baseHref );
            const rewritten      = rewriteCssUrls( rawCss, baseHref );

            // Assert
            expect( emptyRewritten ).toBe( '' );
            expect( rewritten ).not.toContain( '@import' );
            expect( rewritten ).not.toContain( 'legacy.css' );
            expect( rewritten ).toContain( 'url("https://design.example.com/static/img/icon.png")' );
            expect( rewritten ).toContain( 'url("#badge-clip")' );
            expect( rewritten ).toContain( `url("${safePng}")` );
            expect( rewritten ).not.toContain( 'javascript:' );
            expect( rewritten ).not.toContain( 'vbscript:' );
            expect( rewritten ).toContain( '.evil-js { background-image: url(""); }' );
            expect( rewritten ).toContain( '.evil-vb { background-image: url(""); }' );
            expect( rewritten ).toContain( '.evil-svg { background-image: url("data:image/svg+xml;base64,' );
            const svgB64Match = /\.evil-svg \{ background-image: url\("data:image\/svg\+xml;base64,([^"]+)"\)/.exec( rewritten );
            expect( svgB64Match ).not.toBeNull();
            expect( atob( svgB64Match![ 1 ]! )).not.toContain( 'onload' );
        });

        it( 'strips comment-obfuscated and backslash-escaped @import rules while preserving /*...*/ inside quoted content strings', () =>
        {
            // Arrange
            const baseHref          = 'https://design.example.com/static/css/theme.css';
            const commentObfuscated = '/* lead */ @/**/import "https://evil.example/steal.css"; .btn { color: red; content: "a/*b*/c"; }';
            const escapeObfuscated  = '@\\69mport url("https://evil.example/steal.css") screen; .pill { content: \'a/*b*/c\'; background: url(../img/ok.png); }';

            // Act
            const rewrittenComments = rewriteCssUrls( commentObfuscated, baseHref );
            const rewrittenEscaped  = rewriteCssUrls( escapeObfuscated, baseHref );

            // Assert
            expect( rewrittenComments ).not.toContain( '/* lead */' );
            expect( rewrittenComments ).not.toContain( 'evil.example' );
            expect( rewrittenComments ).not.toContain( 'import' );
            expect( rewrittenComments ).toContain( '.btn { color: red; content: "a/*b*/c"; }' );
            expect( rewrittenEscaped ).not.toContain( 'evil.example' );
            expect( rewrittenEscaped ).not.toContain( 'import' );
            expect( rewrittenEscaped ).toContain( "content: 'a/*b*/c'" );
            expect( rewrittenEscaped ).toContain( 'https://design.example.com/static/img/ok.png' );
        });

        it( 'scopes image-set() rewriting to balanced parentheses without corrupting subsequent comma-separated background layers or nested type() calls', () =>
        {
            // Arrange
            const baseHref = 'https://cdn.example.com/assets/css/theme.css';
            const layered  = 'background-image: image-set("./hero.webp" 1x type("image/webp"), "./hero(2).png" 2x), custom-layer("keep-a", "keep-b"), -webkit-image-set(\'../alt.webp\' 1x);';

            // Act
            const rewritten = rewriteCssUrls( layered, baseHref );

            // Assert
            expect( rewritten ).toContain( 'image-set(url("https://cdn.example.com/assets/css/hero.webp") 1x type("image/webp"), url("https://cdn.example.com/assets/css/hero(2).png") 2x)' );
            expect( rewritten ).toContain( 'custom-layer("keep-a", "keep-b")' );
            expect( rewritten ).toContain( '-webkit-image-set(url("https://cdn.example.com/assets/alt.webp") 1x)' );
        });
    });

    describe( 'safeMatches & safeClosest', () =>
    {
        it( 'evaluates valid selectors and returns false/null safely on empty or malformed selectors', () =>
        {
            // Arrange
            document.body.innerHTML = `
                <button class="pay-btn primary">
                    <span class="btn-label">Checkout</span>
                </button>
            `;
            const buttonEl = document.querySelector( 'button' )!;
            const labelEl  = document.querySelector( '.btn-label' )!;

            // Act
            const validMatch     = safeMatches( buttonEl, 'button.pay-btn' );
            const emptyMatch     = safeMatches( buttonEl, '' );
            const malformedMatch = safeMatches( buttonEl, 'button[unclosed' );
            const validClosest   = safeClosest( labelEl, 'button.pay-btn' );
            const emptyClosest   = safeClosest( labelEl, '' );
            const badClosest     = safeClosest( labelEl, '::invalid([' );

            // Assert
            expect( validMatch ).toBe( true );
            expect( emptyMatch ).toBe( false );
            expect( malformedMatch ).toBe( false );
            expect( validClosest ).toBe( buttonEl );
            expect( emptyClosest ).toBeNull();
            expect( badClosest ).toBeNull();
        });
    });

    describe( '@font-face sanitization and collection', () =>
    {
        it( 'keeps data:font and same-origin urls, strips cross-origin, script, and non-whitelisted declarations, and drops rules without a usable src', () =>
        {
            // Arrange
            const css = `
                /* comment */
                @font-face { font-family: "Inter"; src: url(data:font/woff2;base64,AAAA) format("woff2"), url(https://cdn.example.net/a.woff2); font-weight: 400 700; behavior: url(x.htc); }
                @font-face { font-family: Local; src: url("/f/local.woff2") format("woff2"), local("Local Sans"); }
                @font-face { font-family: Evil; src: url(javascript:alert(1)); }
                @font-face { font-family: Img; src: url(data:image/png;base64,AAAA); }
                @font-face { font-family: Bad; src: url(/x.woff2) format("woff2") expression(1); }
                @font-face { src: url(/nofamily.woff2); }
            `;

            // Act
            const sameOrigin = sanitizeFontFaceCss( css, { sameOriginOnly : true });
            const anyOrigin  = sanitizeFontFaceCss( css );

            // Assert
            expect( sameOrigin ).toBe(
                '@font-face{font-family:"Inter";src:url("data:font/woff2;base64,AAAA") format("woff2");font-weight:400 700}'
                + '@font-face{font-family:Local;src:url("http://localhost:3000/f/local.woff2") format("woff2"),local("Local Sans")}'
            );
            expect( anyOrigin ).toContain( 'https://cdn.example.net/a.woff2' );
            expect( anyOrigin ).not.toContain( 'javascript' );
            expect( anyOrigin ).not.toContain( 'behavior' );
            expect( anyOrigin ).not.toContain( 'Evil' );
            expect( anyOrigin ).not.toContain( 'Img' );
            expect( anyOrigin ).not.toContain( 'Bad' );
            expect( sanitizeFontFaceCss( '' )).toBe( '' );
            expect( sanitizeFontFaceCss( 'body{color:red}' )).toBe( '' );
        });

        it( 'caps total output bytes, skipping rules that would overflow', () =>
        {
            // Arrange
            const big   = `@font-face{font-family:Big;src:url(data:font/woff2;base64,${'A'.repeat( 400 )})}`;
            const small = '@font-face{font-family:Small;src:url(data:font/woff2;base64,AAAA)}';

            // Act
            const out = sanitizeFontFaceCss( big + small, { maxBytes : 200 });

            // Assert
            expect( out ).toContain( 'font-family:Small' );
            expect( out ).not.toContain( 'Big' );
            expect( measureUtf8Bytes( out )).toBeLessThanOrEqual( 200 );
        });

        it( 'collects from document stylesheets (including nested @media), tolerates unreadable sheets, and filters by loaded document.fonts when available', () =>
        {
            // Arrange
            document.head.innerHTML = `<style>
                @font-face { font-family: Used; src: url(data:font/woff2;base64,AAAA); }
                @font-face { font-family: Unused; src: url(data:font/woff2;base64,BBBB); }
                @media screen { @font-face { font-family: Used; src: url(data:font/woff2;base64,CCCC); } }
            </style>`;
            const noFonts = collectFontFaceCss();
            const sheets  = Array.from( document.styleSheets );
            const throwing = { disabled : false, href : null, get cssRules(): never { throw new DOMException( 'blocked', 'SecurityError' ) } };
            vi.spyOn( document, 'styleSheets', 'get' ).mockReturnValue([ throwing, ...sheets ] as unknown as StyleSheetList );

            // Act
            const unfiltered = collectFontFaceCss();
            Object.defineProperty( document, 'fonts', {
                value        : { forEach : ( cb: ( f: { family : string, status : string }) => void ) => { cb({ family : '"Used"', status : 'loaded' }); cb({ family : 'Unused', status : 'unloaded' }) } },
                configurable : true
            });
            const filtered = collectFontFaceCss();
            Reflect.deleteProperty( document, 'fonts' );

            // Assert
            expect( noFonts ).toContain( 'Used' );
            expect( unfiltered ).toContain( 'Unused' );
            expect( unfiltered ).toContain( 'CCCC' );
            expect( filtered ).toContain( 'font-family:Used' );
            expect( filtered ).not.toContain( 'Unused' );
        });

        it( 'collects @font-face rules from document.adoptedStyleSheets alongside document.styleSheets, deduplicating repeats and skipping disabled/unreadable sheets', () =>
        {
            // Arrange
            document.head.innerHTML = '<style>@font-face { font-family: DocFont; src: url(data:font/woff2;base64,AAAA); }</style>';
            const adoptedSheet = {
                disabled : false,
                href     : null,
                cssRules : [
                    { type : 5, cssText : '@font-face { font-family: AdoptedFont; src: url(data:font/woff2;base64,BBBB); }' },
                    { type : 5, cssText : '@font-face { font-family: DocFont; src: url(data:font/woff2;base64,AAAA); }' }
                ]
            };
            const disabledAdopted = {
                disabled : true,
                href     : null,
                cssRules : [
                    { type : 5, cssText : '@font-face { font-family: DisabledFont; src: url(data:font/woff2;base64,CCCC); }' }
                ]
            };
            const throwingAdopted = {
                disabled : false,
                href     : null,
                get cssRules(): never { throw new DOMException( 'blocked', 'SecurityError' ) }
            };
            Object.defineProperty( document, 'adoptedStyleSheets', {
                value        : [ adoptedSheet, disabledAdopted, throwingAdopted ],
                configurable : true
            });

            // Act
            const collected = collectFontFaceCss();
            Reflect.deleteProperty( document, 'adoptedStyleSheets' );

            // Assert
            expect( collected ).toContain( 'font-family:DocFont' );
            expect( collected ).toContain( 'font-family:AdoptedFont' );
            expect( collected ).not.toContain( 'DisabledFont' );
            expect( collected.match( /font-family:DocFont/g )).toHaveLength( 1 );
        });

        it( 'walks across ShadowRoot host boundaries in safeClosest, rewrites bare-string image-set() URLs, and enforces strict untrusted URL/font options', () =>
        {
            // Arrange
            const outer = document.createElement( 'div' );
            outer.setAttribute( 'data-replay-ignore', 'true' );
            const shadowHost = document.createElement( 'div' );
            outer.appendChild( shadowHost );
            document.body.appendChild( outer );
            const shadow = shadowHost.attachShadow({ mode : 'open' });
            const inner  = document.createElement( 'button' );
            shadow.appendChild( inner );

            const cssImgSet = 'image-set("./hero.webp" 1x, "./hero@2x.webp" 2x)';
            const unbalancedFont = '@font-face{font-family:Bad(;src:url(https://cdn.example.com/a.woff2)}';
            const relFont        = '@font-face{font-family:Rel;src:url(/fonts/rel.woff2)}';

            // Act
            const foundAcrossShadow = safeClosest( inner, '[data-replay-ignore]' );
            const blockedRel        = resolveAssetUrl( './hero.png', 'https://app.example.com/', { allowRelative : false });
            const allowedRel        = resolveAssetUrl( './hero.png', 'https://app.example.com/dir/', { allowRelative : true });
            const blockedBlob       = resolveAssetUrl( 'blob:https://app.example.com/123', 'https://app.example.com/', { allowBlobAndFile : false });
            const blockedFrag       = resolveAssetUrl( '#clip-mask', 'https://app.example.com/', { allowFragment : false });
            const rewrittenImgSet   = rewriteCssUrls( cssImgSet, 'https://cdn.example.com/assets/', { allowRelative : true });
            const sanitizedUnbal    = sanitizeFontFaceCss( unbalancedFont );
            const sanitizedNoRel    = sanitizeFontFaceCss( relFont, { baseHref : 'https://app.example.com/', allowRelative : false });

            // Assert
            expect( foundAcrossShadow ).toBe( outer );
            expect( blockedRel ).toBe( '' );
            expect( allowedRel ).toBe( 'https://app.example.com/dir/hero.png' );
            expect( blockedBlob ).toBe( '' );
            expect( blockedFrag ).toBe( '' );
            expect( rewrittenImgSet ).toContain( 'https://cdn.example.com/assets/hero.webp' );
            expect( rewrittenImgSet ).toContain( 'https://cdn.example.com/assets/hero@2x.webp' );
            expect( sanitizedUnbal ).toBe( '' );
            expect( sanitizedNoRel ).toBe( '' );
        });

        it( 'accepts AVIF data URLs, sanitizes dangerous SVG data URL payloads, and enables CDN @font-face by default', () =>
        {
            // Arrange
            const rawSvg = [
                '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)" viewBox="0 0 10 10">',
                '<defs><linearGradient id="g"><stop offset="0" stop-color="red"/></linearGradient></defs>',
                '<script>alert(2)</script>',
                '<foreignObject><div>xss</div></foreignObject>',
                '<a href="https://evil.example/phish"><rect width="10" height="10" fill="url(#g)" onclick="evil()"/></a>',
                '</svg>'
            ].join( '' );
            const svgUrl = `data:image/svg+xml;charset=utf-8,${ encodeURIComponent( rawSvg ) }`;

            const styleEl = document.createElement( 'style' );
            styleEl.textContent = '@font-face { font-family: "CdnFont"; src: url("https://fonts.cdn.example.com/font.woff2") format("woff2"); }';
            document.head.appendChild( styleEl );

            // Act
            const sanitizedSvg = resolveAssetUrl( svgUrl, 'https://app.example.com/' );
            const avifOk       = resolveAssetUrl( 'data:image/avif;base64,AAAAIGZ0eXBhdmlm', 'https://app.example.com/' );
            const fontCss      = collectFontFaceCss();
            styleEl.remove();

            // Assert
            expect( avifOk ).toBe( 'data:image/avif;base64,AAAAIGZ0eXBhdmlm' );
            expect( sanitizedSvg ).toMatch( /^data:image\/svg\+xml;base64,/ );
            const decodedSvg = atob( sanitizedSvg.slice( 'data:image/svg+xml;base64,'.length ));
            expect( decodedSvg ).not.toContain( '<script' );
            expect( decodedSvg ).not.toContain( '<foreignObject' );
            expect( decodedSvg ).not.toContain( 'onload' );
            expect( decodedSvg ).not.toContain( 'onclick' );
            expect( decodedSvg ).not.toContain( 'evil.example' );
            expect( decodedSvg ).toContain( 'url(#g)' );
            expect( DEFAULT_MAX_FONT_FACE_BYTES ).toBe( 128 * 1024 );
            expect( fontCss ).toContain( 'https://fonts.cdn.example.com/font.woff2' );
        });
    });
});
