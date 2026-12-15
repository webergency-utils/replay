import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as scannerModule from '../scanner';
import
{
    StyleRegistry,
    buildVisualBox,
    createIncrementalScanContext,
    eachRunningTransitionKeyframes,
    extractVisualStyle,
    getElementRect,
    getPseudoBoxIds,
    invertTransformRect,
    isIgnoredNode,
    isNoAnimNode,
    maskText,
    projectUntransformedBoxGeometry,
    readCombinedTransform,
    resolveEffectiveStyleRecord,
    resolveLazyEventSelector,
    sampleElementHoverStyle,
    scanDirtySlice,
    scanMicroCheckpoint,
    scanViewport,
    scanViewportSliced,
    seedIncrementalScanContextFromViewport,
    serializeSanitizedSvg,
    shouldMaskElement
}
    from '../scanner';
import { DEFAULT_MICRO_CHECKPOINT_MAX_NODES } from '../constants';
import type { VisualBox } from '../types';
import
{
    installMockIdleCallback,
    mockElementLayout
}
    from './mocks/browser-apis';

function findBoxForElement(
    boxes: ReadonlyArray<VisualBox>,
    elementById: ReadonlyMap<number, Element>,
    target: Element
): VisualBox | undefined
{
    return boxes.find(( box ) => elementById.get( box.id ) === target );
}

function assertZeroInspectMetadata( box: VisualBox ): void
{
    const record = box as unknown as Record<string, unknown>;
    expect( 'selector' in record ).toBe( false );
    expect( 'origId' in record ).toBe( false );
    expect( 'classNames' in record ).toBe( false );
    expect( 'ruleIds' in record ).toBe( false );
}

describe( 'scanner module (v3 VisualBox, Incremental Dirty Slices, Micro-Checkpoints & Lazy Selectors)', () =>
{
    const originalToDataURL = HTMLCanvasElement.prototype.toDataURL;

    beforeEach(() =>
    {
        document.head.innerHTML = '';
        document.body.innerHTML = '';
        document.body.removeAttribute( 'style' );
        Object.defineProperty( window, 'innerWidth', { value : 1280, configurable : true });
        Object.defineProperty( window, 'innerHeight', { value : 800, configurable : true });
        Object.defineProperty( window, 'scrollX', { value : 0, configurable : true });
        Object.defineProperty( window, 'scrollY', { value : 0, configurable : true });
    });

    afterEach(() =>
    {
        document.head.innerHTML = '';
        document.body.innerHTML = '';
        document.body.removeAttribute( 'style' );
        HTMLCanvasElement.prototype.toDataURL = originalToDataURL;
        vi.restoreAllMocks();
    });

    it( 'retires passive buildShortSelector export and emits zero selector, origId, classNames, or ruleIds fields across scanViewport, scanDirtySlice, and buildVisualBox (R4, R9, AE3)', () =>
    {
        // Arrange
        document.body.innerHTML = `
            <div id="app-root">
                <button
                    id="checkout-cta"
                    class="pay-btn primary"
                    style="
                        background-color: rgb(37, 99, 235);
                        background-image: url(../img/sparkle.png);
                        border-top: 1px solid rgb(29, 78, 216);
                        border-right: 2px solid rgb(30, 64, 175);
                        border-bottom: 3px solid rgb(23, 37, 84);
                        border-left: 4px solid rgb(59, 130, 246);
                        border-radius: 10px;
                        box-shadow: 0 4px 12px rgba(0, 0, 0, 0.25);
                        outline: 2px solid rgb(147, 197, 253);
                        color: rgb(255, 255, 255);
                        font-size: 15px;
                        font-weight: 600;
                        font-family: Inter, sans-serif;
                        line-height: 22px;
                        text-align: center;
                        letter-spacing: 0.5px;
                        text-decoration: underline;
                        text-transform: uppercase;
                        padding: 10px 18px;
                        opacity: 0.95;
                        overflow: hidden;
                        z-index: 20;
                        display: flex;
                        align-items: center;
                        justify-content: space-between;
                        gap: 8px;
                        white-space: nowrap;
                        transform: translateX(4px);
                        cursor: pointer;
                    "
                >Pay Now</button>
                <img id="hero-thumb" class="thumb" src="../img/hero.webp" alt="Hero" style="object-fit: cover;" />
                <div id="uniform-card" class="card" style="border: 1px solid rgb(51, 65, 85); background-color: rgb(15, 23, 42);">Card</div>
            </div>
        `;

        const rootEl    = document.getElementById( 'app-root' )!;
        const btnEl     = document.getElementById( 'checkout-cta' )!;
        const imgEl     = document.getElementById( 'hero-thumb' )!;
        const uniformEl = document.getElementById( 'uniform-card' )!;

        mockElementLayout( rootEl, { left : 0, top : 0, width : 1000, height : 700 });
        mockElementLayout( btnEl, { left : 24, top : 30, width : 180, height : 44 });
        mockElementLayout( imgEl, { left : 24, top : 90, width : 240, height : 140 });
        mockElementLayout( uniformEl, { left : 24, top : 250, width : 300, height : 80 });

        const styleRegistry = new StyleRegistry();
        const scanOptions   =
        {
            styleRegistry : styleRegistry,
            baseHref      : 'https://shop.example.com/checkout/index.html'
        };
        const context = createIncrementalScanContext( rootEl, scanOptions );

        // Act
        const scanned   = scanViewport( rootEl, scanOptions, context );
        const dirtySet  = new Set<Element>([ btnEl, imgEl, uniformEl ]);
        const sliceRes  = scanDirtySlice( dirtySet, context );
        const compatBox = buildVisualBox( btnEl, 777, 0, 0, 0, styleRegistry, false );
        const styles    = styleRegistry.exportStyles();

        const btnBox     = findBoxForElement( scanned.boxes, scanned.elementById, btnEl )!;
        const imgBox     = findBoxForElement( scanned.boxes, scanned.elementById, imgEl )!;
        const uniformBox = findBoxForElement( scanned.boxes, scanned.elementById, uniformEl )!;
        const sliceBtn   = sliceRes.upserts.find(( b ) => b.id === btnBox.id )!;

        const btnStyle     = resolveEffectiveStyleRecord( btnBox.styleId, styles );
        const imgStyle     = resolveEffectiveStyleRecord( imgBox.styleId, styles );
        const uniformStyle = resolveEffectiveStyleRecord( uniformBox.styleId, styles );
        const allCapturedKeys = new Set<string>([
            ...Object.keys( btnStyle ),
            ...Object.keys( imgStyle ),
            ...Object.keys( uniformStyle )
        ]);

        // Assert
        expect( 'buildShortSelector' in scannerModule ).toBe( false );
        expect( 'styleSlice' in ( scanned as unknown as Record<string, unknown> )).toBe( false );

        for( const box of scanned.boxes )
        {
            assertZeroInspectMetadata( box );
        }

        for( const box of sliceRes.upserts )
        {
            assertZeroInspectMetadata( box );
        }

        expect( compatBox ).not.toBeNull();
        assertZeroInspectMetadata( compatBox! );

        expect( allCapturedKeys.size ).toBeGreaterThanOrEqual( 28 );
        expect( btnStyle.bg ).toBe( 'rgb(37, 99, 235)' );
        expect( btnStyle.bgImage ).toContain( 'https://shop.example.com/img/sparkle.png' );
        expect( btnStyle.borderTop ).toBe( '1px solid rgb(29, 78, 216)' );
        expect( btnStyle.borderRight ).toBe( '2px solid rgb(30, 64, 175)' );
        expect( btnStyle.borderBottom ).toBe( '3px solid rgb(23, 37, 84)' );
        expect( btnStyle.borderLeft ).toBe( '4px solid rgb(59, 130, 246)' );
        expect( btnStyle.radius ).toBe( '10px' );
        expect( btnStyle.shadow ).toContain( 'rgba(0, 0, 0, 0.25)' );
        expect( btnStyle.outline ).toBe( '2px solid rgb(147, 197, 253)' );
        expect( btnStyle.color ).toBe( 'rgb(255, 255, 255)' );
        expect( btnStyle.fontSize ).toBe( '15px' );
        expect( btnStyle.fontWeight ).toBe( '600' );
        expect( btnStyle.fontFamily ).toBe( 'Inter, sans-serif' );
        expect( btnStyle.lineHeight ).toBe( '22px' );
        expect( btnStyle.textAlign ).toBe( 'center' );
        expect( btnStyle.letterSpacing ).toBe( '0.5px' );
        expect( btnStyle.textDecoration ).toContain( 'underline' );
        expect( btnStyle.textTransform ).toBe( 'uppercase' );
        expect( btnStyle.padding ).toBe( '10px 18px' );
        expect( btnStyle.opacity ).toBe( '0.95' );
        expect( btnStyle.overflow ).toBe( 'hidden' );
        expect( btnStyle.zIndex ).toBe( '20' );
        expect( btnStyle.display ).toBe( 'flex' );
        expect( btnStyle.alignItems ).toBe( 'center' );
        expect( btnStyle.justifyContent ).toBe( 'space-between' );
        expect( btnStyle.gap ).toBe( '8px' );
        expect( btnStyle.whiteSpace ).toBe( 'nowrap' );
        expect( btnStyle.transform ).toBe( 'translateX(4px)' );
        expect( btnStyle.cursor ).toBe( 'pointer' );
        expect( imgStyle.objectFit ).toBe( 'cover' );
        expect( uniformStyle.border ).toBe( '1px solid rgb(51, 65, 85)' );
        expect( sliceBtn.styleId ).toBe( btnBox.styleId );
    });

    it( 'normalizes inline <svg> var(--*) tokens, short-circuits SVGs without var(, and strips <script>, onload/on*, javascript: URLs, and <foreignObject>', () =>
    {
        // Arrange
        const themeStyle = document.createElement( 'style' );
        themeStyle.textContent = ':root { --icon-color: #2563eb; }';
        document.head.appendChild( themeStyle );

        document.body.innerHTML = `
            <div id="svg-host" style="--stroke-brand: #10b981;">
                <svg id="plain-svg" viewBox="0 0 16 16">
                    <path d="M1 1L15 15" fill="#0f172a"></path>
                </svg>
                <svg id="var-svg" viewBox="0 0 24 24" onload="window.__xss=1">
                    <script>window.__xss=2</script>
                    <foreignObject><div>Embedded HTML</div></foreignObject>
                    <path
                        id="themed-path"
                        d="M2 2L22 22"
                        onclick="window.__xss=3"
                        fill="var(--icon-color)"
                        stroke="var(--stroke-brand, #111111)"
                        style="color: var(--missing-token, #f59e0b); background: url(javascript:alert(1));"
                    ></path>
                    <use href="#local-symbol"></use>
                    <a href="javascript:alert(1)"><text data-replay-mask="true">4219</text></a>
                    <g data-replay-ignore="true"><text>HiddenSecret</text></g>
                    <text>PublicLabel</text>
                </svg>
            </div>
        `;

        const hostEl   = document.getElementById( 'svg-host' )!;
        const plainSvg = document.getElementById( 'plain-svg' )!;
        const varSvg   = document.getElementById( 'var-svg' )!;

        mockElementLayout( hostEl, { left : 0, top : 0, width : 400, height : 200 });
        mockElementLayout( plainSvg, { left : 10, top : 10, width : 24, height : 24 });
        mockElementLayout( varSvg, { left : 50, top : 10, width : 48, height : 48 });

        const getStyleSpy   = vi.spyOn( window, 'getComputedStyle' );
        const styleRegistry = new StyleRegistry();

        // Act
        getStyleSpy.mockClear();
        const plainSerialized = serializeSanitizedSvg( plainSvg, {});
        const plainStyleCalls = getStyleSpy.mock.calls.length;

        const scanned = scanViewport( hostEl, { styleRegistry : styleRegistry });
        const varBox  = findBoxForElement( scanned.boxes, scanned.elementById, varSvg )!;
        const svgHtml = varBox.svg ?? '';

        // Assert
        expect( plainStyleCalls ).toBe( 0 );
        expect( plainSerialized ).toContain( 'fill="#0f172a"' );

        expect( svgHtml ).toContain( 'fill="#2563eb"' );
        expect( svgHtml ).toContain( 'stroke="#10b981"' );
        expect( svgHtml ).toContain( 'color: #f59e0b' );
        expect( svgHtml ).not.toContain( 'var(' );
        expect( svgHtml ).not.toContain( '<script' );
        expect( svgHtml ).not.toContain( 'onload=' );
        expect( svgHtml ).not.toContain( 'onclick=' );
        expect( svgHtml ).not.toContain( 'foreignObject' );
        expect( svgHtml ).not.toContain( 'foreignobject' );
        expect( svgHtml ).not.toContain( 'Embedded HTML' );
        expect( svgHtml ).not.toContain( 'javascript:' );
        expect( svgHtml ).toContain( 'href="#local-symbol"' );
        expect( svgHtml ).toContain( 'PublicLabel' );
        expect( svgHtml ).not.toContain( 'HiddenSecret' );
        expect( svgHtml ).not.toContain( '4219' );
        expect( svgHtml ).toContain( '••••' );
    });

    it( 'rescans the parent when a folded inline child later gets its own masked box, so the parent text no longer carries the child text', () =>
    {
        // Arrange
        document.body.innerHTML = '<div id="fold-root"><p id="fold-p" style="background-color: rgb(255, 255, 255);">Name: <span id="fold-s">John</span></p></div>';
        const rootEl = document.getElementById( 'fold-root' ) as HTMLElement;
        const pEl    = document.getElementById( 'fold-p' ) as HTMLElement;
        const sEl    = document.getElementById( 'fold-s' ) as HTMLElement;
        mockElementLayout( rootEl, { left : 0, top : 0, width : 600, height : 200 });
        mockElementLayout( pEl, { left : 0, top : 0, width : 400, height : 20 });
        mockElementLayout( sEl, { left : 50, top : 0, width : 40, height : 20 });
        const context = createIncrementalScanContext( rootEl, {
            styleRegistry : new StyleRegistry(),
            viewportW     : 1000,
            viewportH     : 800,
            maskSelector  : '.pii'
        });
        const first = scanDirtySlice( new Set<Element>([ rootEl ]), context, Infinity, () => 0 );
        const pBox  = first.upserts.find(( b ) => b.text?.includes( 'Name:' ))!;
        expect( pBox.text ).toContain( 'John' );

        // Act
        sEl.classList.add( 'pii' );
        const second = scanDirtySlice( new Set<Element>([ sEl ]), context, Infinity, () => 0 );

        // Assert
        const pAfter = second.upserts.find(( b ) => b.id === pBox.id );
        expect( pAfter?.text ).toBeDefined();
        expect( pAfter!.text ).not.toContain( 'John' );
        expect( second.upserts.some(( b ) => b.id !== pBox.id && b.text === '••••••••' )).toBe( true );
    });

    it( 'limits nested lead to real scroll containers below <body> (document overflow and clearfix wrappers do not capture the whole page)', () =>
    {
        // Arrange
        document.body.innerHTML = `
            <div id="clearfix" style="overflow: auto;"><div id="far-a">A</div></div>
            <div id="panel" style="overflow-y: auto;"><div id="near-row">Near</div><div id="far-row">Far</div></div>
        `;
        document.body.style.overflowY = 'auto';
        const byId     = ( id: string ): HTMLElement => document.getElementById( id ) as HTMLElement;
        const setSize  = ( el: Element, scrollH: number, clientH: number ): void =>
        {
            Object.defineProperty( el, 'scrollHeight', { value : scrollH, configurable : true });
            Object.defineProperty( el, 'clientHeight', { value : clientH, configurable : true });
            Object.defineProperty( el, 'scrollWidth', { value : 1000, configurable : true });
            Object.defineProperty( el, 'clientWidth', { value : 1000, configurable : true });
        };
        mockElementLayout( document.body, { left : 0, top : 0, width : 1000, height : 20000 });
        setSize( document.body, 20000, 20000 );
        mockElementLayout( byId( 'clearfix' ), { left : 0, top : 0, width : 1000, height : 10000 });
        setSize( byId( 'clearfix' ), 10000, 10000 );
        mockElementLayout( byId( 'panel' ), { left : 0, top : 100, width : 400, height : 300 });
        setSize( byId( 'panel' ), 5000, 300 );

        const lead = ( id: string, top: number ): boolean =>
            scannerModule.isInScrollableAncestorLead( byId( id ), { left : 0, top : top, width : 200, height : 40 }, 1000, 800, 100, 800 );

        try
        {
            // Act + Assert
            expect( lead( 'far-a', 6000 )).toBe( false );
            expect( lead( 'near-row', 900 )).toBe( true );
            expect( lead( 'far-row', 3000 )).toBe( false );
        }
        finally
        {
            document.body.style.overflowY = '';
        }
    });

    it( 'skips rows a nested scroll container clips beyond its lead band even when they fall inside the window lead band, while fixed boxes escape the clip', () =>
    {
        // Arrange
        document.body.innerHTML = `
            <div id="clip-panel" style="overflow-y: auto;">
                <div id="clip-near" style="background-color: rgb(30, 41, 59);">Near Row</div>
                <div id="clip-far" style="background-color: rgb(30, 41, 59);">Clipped Row</div>
                <div id="clip-fixed" style="position: fixed; background-color: rgb(30, 41, 59);">Fixed Toast</div>
            </div>
            <div id="page-row" style="background-color: rgb(30, 41, 59);">Page Row</div>
        `;
        const byId  = ( id: string ): HTMLElement => document.getElementById( id ) as HTMLElement;
        const panel = byId( 'clip-panel' );
        Object.defineProperty( panel, 'scrollHeight', { value : 3000, configurable : true });
        Object.defineProperty( panel, 'clientHeight', { value : 300, configurable : true });
        mockElementLayout( document.body, { left : 0, top : 0, width : 1000, height : 2000 });
        mockElementLayout( panel, { left : 0, top : 100, width : 400, height : 300 });
        mockElementLayout( byId( 'clip-near' ), { left : 0, top : 900, width : 400, height : 40 });
        mockElementLayout( byId( 'clip-far' ), { left : 0, top : 1300, width : 400, height : 40 });
        mockElementLayout( byId( 'clip-fixed' ), { left : 0, top : 1300, width : 400, height : 40 });
        mockElementLayout( byId( 'page-row' ), { left : 0, top : 1300, width : 400, height : 40 });

        // Act: panel lead band ends at 400 + 800 = 1200, window lead band at 800 + 800 = 1600
        const scanned  = scanViewport( document.body, {
            styleRegistry    : new StyleRegistry(),
            viewportW        : 1000,
            viewportH        : 800,
            viewportMarginPx : 800
        });
        const captured = ( id: string ): boolean => findBoxForElement( scanned.boxes, scanned.elementById, byId( id )) !== undefined;

        // Assert
        expect( captured( 'clip-near' )).toBe( true );
        expect( captured( 'clip-far' )).toBe( false );
        expect( captured( 'clip-fixed' )).toBe( true );
        expect( captured( 'page-row' )).toBe( true );
    });

    it( 'yields mid-queue after 4ms when scanDirtySlice processes 120 dirty elements and completes across subsequent slices without duplicating, dropping, or calling querySelectorAll', () =>
    {
        // Arrange
        const rootEl = document.createElement( 'div' );
        rootEl.id    = 'feed-root';
        document.body.appendChild( rootEl );
        mockElementLayout( rootEl, { left : 0, top : 0, width : 1000, height : 4000 });

        const itemElements: HTMLElement[] = [];

        for( let i = 0; i < 120; i++ )
        {
            const row = document.createElement( 'div' );
            row.style.backgroundColor = 'rgb(30, 41, 59)';
            row.style.color           = 'rgb(248, 250, 252)';
            row.textContent           = `Item ${i}`;
            rootEl.appendChild( row );
            mockElementLayout( row, { left : 16, top : ( i % 20 ) * 32, width : 360, height : 28 });
            itemElements.push( row );
        }

        const styleRegistry = new StyleRegistry();
        const context       = createIncrementalScanContext( rootEl, {
            styleRegistry : styleRegistry,
            viewportW     : 1000,
            viewportH     : 800
        });

        let fakeClockMs = 100;
        const nowFn     = (): number =>
        {
            const current = fakeClockMs;
            fakeClockMs  += 0.25;

            return current;
        };

        const elQsaSpy  = vi.spyOn( Element.prototype, 'querySelectorAll' );
        const docQsaSpy = vi.spyOn( Document.prototype, 'querySelectorAll' );
        const dirtySet  = new Set<Element>( itemElements );

        // Act
        const slices = [];

        while( dirtySet.size > 0 )
        {
            slices.push( scanDirtySlice( dirtySet, context, 4, nowFn ));
        }

        const allUpserts = slices.flatMap(( s ) => s.upserts );
        const uniqueIds  = new Set<number>( allUpserts.map(( b ) => b.id ));

        // Assert
        expect( slices.length ).toBeGreaterThanOrEqual( 4 );
        expect( slices[ 0 ]!.processedNodes ).toBeGreaterThan( 0 );
        expect( slices[ 0 ]!.processedNodes ).toBeLessThan( 120 );
        expect( slices[ 0 ]!.remainingNodes ).toBe( 120 - slices[ 0 ]!.processedNodes );
        expect( slices[ slices.length - 1 ]!.remainingNodes ).toBe( 0 );
        expect( dirtySet.size ).toBe( 0 );
        expect( allUpserts.length ).toBe( 120 );
        expect( uniqueIds.size ).toBe( 120 );
        expect( context.boxById.size ).toBe( 120 );
        expect( elQsaSpy ).not.toHaveBeenCalled();
        expect( docQsaSpy ).not.toHaveBeenCalled();
    });

    it( 'maintains parent-local (x, y) with per-slice parent rect caching, assigns fractional order on mid-DOM insertion, and re-parents children on wrapper retention flips', () =>
    {
        // Arrange
        document.body.innerHTML = `
            <div id="scene">
                <div id="container" style="background-color: rgb(30, 41, 59); border: 2px solid rgb(51, 65, 85); overflow: auto;">
                    <div id="wrap">
                        <div id="item-a" style="background-color: rgb(37, 99, 235);">Row A</div>
                        <div id="item-b" style="background-color: rgb(37, 99, 235);">Row B</div>
                    </div>
                </div>
            </div>
        `;

        const sceneEl     = document.getElementById( 'scene' )!;
        const containerEl = document.getElementById( 'container' )!;
        const wrapEl      = document.getElementById( 'wrap' )!;
        const itemAEl     = document.getElementById( 'item-a' )!;
        const itemBEl     = document.getElementById( 'item-b' )!;

        mockElementLayout( sceneEl, { left : 0, top : 0, width : 1000, height : 700 });
        mockElementLayout( containerEl, { left : 20, top : 30, width : 400, height : 300, scrollLeft : 10, scrollTop : 40 });
        mockElementLayout( wrapEl, { left : 32, top : 42, width : 360, height : 240 });
        mockElementLayout( itemAEl, { left : 50, top : 72, width : 200, height : 40 });
        mockElementLayout( itemBEl, { left : 50, top : 162, width : 200, height : 40 });

        const styleRegistry = new StyleRegistry();
        const options       = { styleRegistry : styleRegistry };
        const context       = createIncrementalScanContext( sceneEl, options );

        const initialScan  = scanViewport( sceneEl, options, context );
        const containerBox = findBoxForElement( initialScan.boxes, initialScan.elementById, containerEl )!;
        const initialBoxA  = findBoxForElement( initialScan.boxes, initialScan.elementById, itemAEl )!;
        const initialBoxB  = findBoxForElement( initialScan.boxes, initialScan.elementById, itemBEl )!;

        const itemMidEl = document.createElement( 'div' );
        itemMidEl.id    = 'item-mid';
        itemMidEl.style.backgroundColor = 'rgb(16, 185, 129)';
        itemMidEl.textContent           = 'Row Mid';
        wrapEl.insertBefore( itemMidEl, itemBEl );
        mockElementLayout( itemMidEl, { left : 50, top : 117, width : 200, height : 40 });

        const itemMid2El = document.createElement( 'div' );
        itemMid2El.id    = 'item-mid-2';
        itemMid2El.style.backgroundColor = 'rgb(16, 185, 129)';
        itemMid2El.textContent           = 'Row Mid 2';
        wrapEl.insertBefore( itemMid2El, itemBEl );
        mockElementLayout( itemMid2El, { left : 50, top : 140, width : 200, height : 40 });

        let parentRectReads = 0;
        const origContainerRect = containerEl.getBoundingClientRect.bind( containerEl );
        containerEl.getBoundingClientRect = (): DOMRect =>
        {
            parentRectReads++;

            return origContainerRect();
        };

        // Act
        const midInsertSlice = scanDirtySlice( new Set<Element>([ itemMidEl, itemMid2El ]), context );
        const midBox1        = midInsertSlice.upserts.find(( b ) => context.elementById.get( b.id ) === itemMidEl )!;
        const midBox2        = midInsertSlice.upserts.find(( b ) => context.elementById.get( b.id ) === itemMid2El )!;
        const readsForTwoSibs = parentRectReads;

        wrapEl.style.backgroundColor = 'rgb(15, 23, 42)';
        const wrapRetainSlice        = scanDirtySlice( new Set<Element>([ wrapEl ]), context );
        const wrapBox                = wrapRetainSlice.upserts.find(( b ) => context.elementById.get( b.id ) === wrapEl )!;
        const reparentedBoxA         = wrapRetainSlice.upserts.find(( b ) => b.id === initialBoxA.id )!;

        wrapEl.style.backgroundColor = 'transparent';
        const wrapUnretainSlice      = scanDirtySlice( new Set<Element>([ wrapEl ]), context );
        const restoredBoxA           = wrapUnretainSlice.upserts.find(( b ) => b.id === initialBoxA.id )!;

        // Assert
        expect( initialBoxA.parentId ).toBe( containerBox.id );
        expect( initialBoxA.x ).toBe( 38 );
        expect( initialBoxA.y ).toBe( 80 );
        expect( readsForTwoSibs ).toBe( 1 );

        expect( midBox1.parentId ).toBe( containerBox.id );
        expect( midBox1.x ).toBe( 38 );
        expect( midBox1.y ).toBe( 125 );
        expect( midBox1.order ).toBeGreaterThan( initialBoxA.order );
        expect( midBox1.order ).toBeLessThan( midBox2.order );
        expect( midBox2.order ).toBeLessThan( initialBoxB.order );

        expect( wrapBox ).toBeDefined();
        expect( wrapBox.parentId ).toBe( containerBox.id );
        expect( reparentedBoxA ).toBeDefined();
        expect( reparentedBoxA.parentId ).toBe( wrapBox.id );
        expect( reparentedBoxA.x ).toBe( 18 );
        expect( reparentedBoxA.y ).toBe( 30 );

        expect( wrapUnretainSlice.removedIds ).toContain( wrapBox.id );
        expect( restoredBoxA ).toBeDefined();
        expect( restoredBoxA.parentId ).toBe( containerBox.id );
        expect( restoredBoxA.x ).toBe( 38 );
        expect( restoredBoxA.y ).toBe( 80 );
    });

    it( 'sweeps display:none, visibility:hidden, and detached subtrees into removedIds and re-hydrates descendants iteratively when flipped back to visible', () =>
    {
        // Arrange
        document.body.innerHTML = `
            <div id="root">
                <div id="drawer" style="background-color: rgb(15, 23, 42);">
                    <div id="drawer-inner">
                        <button id="drawer-cta" style="background-color: rgb(37, 99, 235);">Apply</button>
                    </div>
                </div>
                <div id="popover" style="background-color: rgb(30, 41, 59);">
                    <span id="popover-label">Tooltip Details</span>
                </div>
            </div>
        `;

        const rootEl      = document.getElementById( 'root' )!;
        const drawerEl    = document.getElementById( 'drawer' )!;
        const drawerInner = document.getElementById( 'drawer-inner' )!;
        const drawerCta   = document.getElementById( 'drawer-cta' )!;
        const popoverEl   = document.getElementById( 'popover' )!;
        const popoverLbl  = document.getElementById( 'popover-label' )!;

        mockElementLayout( rootEl, { left : 0, top : 0, width : 900, height : 600 });
        mockElementLayout( drawerEl, { left : 20, top : 20, width : 300, height : 200 });
        mockElementLayout( drawerInner, { left : 30, top : 30, width : 280, height : 180 });
        mockElementLayout( drawerCta, { left : 40, top : 60, width : 120, height : 40 });
        mockElementLayout( popoverEl, { left : 360, top : 20, width : 200, height : 80 });
        mockElementLayout( popoverLbl, { left : 372, top : 36, width : 160, height : 24 });

        const styleRegistry = new StyleRegistry();
        const options       = { styleRegistry : styleRegistry };
        const context       = createIncrementalScanContext( rootEl, options );

        const initial     = scanViewport( rootEl, options, context );
        const drawerId    = findBoxForElement( initial.boxes, initial.elementById, drawerEl )!.id;
        const drawerCtaId = findBoxForElement( initial.boxes, initial.elementById, drawerCta )!.id;
        const popoverId   = findBoxForElement( initial.boxes, initial.elementById, popoverEl )!.id;
        const popoverLbId = findBoxForElement( initial.boxes, initial.elementById, popoverLbl )!.id;

        // Act
        drawerEl.style.display     = 'none';
        const hideDisplaySlice     = scanDirtySlice( new Set<Element>([ drawerEl ]), context );
        const drawerBoxWhileHidden = context.boxById.has( drawerId );
        const trackedHiddenAfter1  = context.hiddenSubtreeElements.has( drawerEl );

        drawerEl.style.display     = 'block';
        const showDisplaySlice     = scanDirtySlice( new Set<Element>([ drawerEl ]), context );

        popoverEl.style.visibility = 'hidden';
        const hideVisSlice         = scanDirtySlice( new Set<Element>([ popoverEl ]), context );

        popoverEl.style.visibility = 'visible';
        const showVisSlice         = scanDirtySlice( new Set<Element>([ popoverEl ]), context );

        popoverEl.remove();
        const detachSlice          = scanDirtySlice( new Set<Element>([ popoverEl ]), context );

        // Assert
        expect( hideDisplaySlice.removedIds ).toEqual( expect.arrayContaining([ drawerId, drawerCtaId ]));
        expect( drawerBoxWhileHidden ).toBe( false );
        expect( trackedHiddenAfter1 ).toBe( true );
        expect( showDisplaySlice.upserts.map(( b ) => b.id )).toEqual( expect.arrayContaining([ drawerId, drawerCtaId ]));
        expect( context.hiddenSubtreeElements.has( drawerEl )).toBe( false );

        expect( hideVisSlice.removedIds ).toEqual( expect.arrayContaining([ popoverId, popoverLbId ]));
        expect( showVisSlice.upserts.map(( b ) => b.id )).toEqual( expect.arrayContaining([ popoverId, popoverLbId ]));

        expect( detachSlice.removedIds ).toEqual( expect.arrayContaining([ popoverId, popoverLbId ]));
        expect( context.boxById.has( popoverId )).toBe( false );
        expect( context.elementById.has( popoverId )).toBe( false );
    });

    it( 'bakes class-driven computed fill/stroke onto unpainted SVG shapes but leaves explicitly painted shapes and descendants of painted groups untouched', () =>
    {
        // Arrange
        document.body.innerHTML = `
            <svg id="icon" viewBox="0 0 24 24">
                <path id="classed" class="brand" d="M1 1L5 5"></path>
                <path id="outline" class="line" d="M2 2L6 6"></path>
                <path id="explicit" d="M3 3L7 7" fill="#0f172a"></path>
                <g fill="#111111"><path id="inherited" d="M4 4L8 8"></path></g>
            </svg>
        `;
        const icon  = document.getElementById( 'icon' )!;
        const paint = new Map<string, Record<string, string>>([
            [ 'classed', { fill : 'rgb(220, 38, 38)', stroke : 'none' } ],
            [ 'outline', { fill : 'none', stroke : 'rgb(5, 150, 105)', 'stroke-width' : '2px' } ],
            [ 'explicit', { fill : 'rgb(1, 2, 3)', stroke : 'rgb(9, 9, 9)' } ],
            [ 'inherited', { fill : 'rgb(17, 17, 17)', stroke : 'rgb(8, 8, 8)' } ]
        ]);
        const realGetComputedStyle = window.getComputedStyle.bind( window );
        vi.spyOn( window, 'getComputedStyle' ).mockImplementation(( el: Element, pseudo?: string | null ) =>
        {
            const base = realGetComputedStyle( el, pseudo );
            const vals = paint.get( el.id );

            return vals
                ? new Proxy( base, {
                    get( target, prop, receiver )
                    {
                        if( prop === 'getPropertyValue' )
                        {
                            return ( name: string ) => vals[ name ] ?? target.getPropertyValue( name );
                        }

                        const val = Reflect.get( target, prop, receiver );

                        return typeof val === 'function' ? val.bind( target ) : val;
                    }
                })
                : base;
        });

        // Act
        const html = serializeSanitizedSvg( icon, {});
        const doc  = new DOMParser().parseFromString( `<div>${html}</div>`, 'text/html' );
        const attr = ( id: string, name: string ): string | null => doc.getElementById( id )!.getAttribute( name );

        // Assert
        expect( attr( 'classed', 'fill' )).toBe( 'rgb(220, 38, 38)' );
        expect( attr( 'classed', 'stroke' )).toBeNull();
        expect( attr( 'outline', 'fill' )).toBe( 'none' );
        expect( attr( 'outline', 'stroke' )).toBe( 'rgb(5, 150, 105)' );
        expect( attr( 'outline', 'stroke-width' )).toBe( '2px' );
        expect( attr( 'explicit', 'fill' )).toBe( '#0f172a' );
        expect( attr( 'explicit', 'stroke' )).toBeNull();
        expect( attr( 'inherited', 'fill' )).toBeNull();
        expect( attr( 'inherited', 'stroke' )).toBeNull();
    });

    it( 'keeps visibility:visible descendants of a visibility:hidden parent in the incremental scan like the full scan and restores the parent when visible again', () =>
    {
        // Arrange
        document.body.innerHTML = `
            <div id="root">
                <div id="panel" style="background-color: rgb(15, 23, 42); visibility: hidden;">
                    <span id="hidden-label">Secret Label</span>
                    <button id="live-btn" style="visibility: visible; background-color: rgb(37, 99, 235);">Still Here</button>
                </div>
            </div>
        `;
        const rootEl  = document.getElementById( 'root' )!;
        const panelEl = document.getElementById( 'panel' )!;
        const labelEl = document.getElementById( 'hidden-label' )!;
        const btnEl   = document.getElementById( 'live-btn' )!;

        mockElementLayout( rootEl, { left : 0, top : 0, width : 600, height : 400 });
        mockElementLayout( panelEl, { left : 10, top : 10, width : 300, height : 120 });
        mockElementLayout( labelEl, { left : 20, top : 20, width : 120, height : 24 });
        mockElementLayout( btnEl, { left : 20, top : 60, width : 120, height : 40 });

        const options = { styleRegistry : new StyleRegistry() };
        const context = createIncrementalScanContext( rootEl, options );
        const full    = scanViewport( rootEl, options, context );
        const fullBtn = findBoxForElement( full.boxes, full.elementById, btnEl );

        // Act
        panelEl.style.visibility = 'visible';
        scanDirtySlice( new Set<Element>([ panelEl ]), context );
        const panelId = [ ...context.elementById.entries() ].find(([ , el ]) => el === panelEl )?.[ 0 ];

        panelEl.style.visibility = 'hidden';
        const hideSlice = scanDirtySlice( new Set<Element>([ panelEl ]), context );
        const btnBoxId  = [ ...context.elementById.entries() ].find(([ , el ]) => el === btnEl )?.[ 0 ];
        const lblBoxId  = [ ...context.elementById.entries() ].find(([ , el ]) => el === labelEl )?.[ 0 ];

        // Assert
        expect( fullBtn ).toBeDefined();
        expect( panelId ).toBeDefined();
        expect( hideSlice.removedIds ).toContain( panelId );
        expect( hideSlice.removedIds ).not.toContain( btnBoxId );
        expect( btnBoxId ).toBeDefined();
        expect( context.boxById.has( btnBoxId! )).toBe( true );
        expect( lblBoxId ).toBeUndefined();
        expect( context.boxById.has( panelId! )).toBe( false );
    });

    it( 'leaves <button> text and input[type=submit|button|reset|image] values readable under maskAllInputs while still masking text, email, password, textarea, select, and option controls (D1)', () =>
    {
        // Arrange
        document.body.innerHTML = `
            <form id="action-form">
                <button id="act-btn" type="submit">Pay</button>
                <input id="act-submit" type="submit" value="Send" />
                <input id="act-button" type="button" value="Click" />
                <input id="act-reset" type="RESET" value="Clear" />
                <input id="act-image" type="image" alt="Go" />
                <input id="act-text" type="text" value="alice" />
                <input id="act-email" type="email" value="a@b.c" />
                <textarea id="act-notes">n</textarea>
                <select id="act-select"><option id="act-option">One</option></select>
                <div contenteditable="true" id="act-edit"><button id="act-edit-btn" type="button">Inside</button></div>
                <button id="act-pii" class="pii" type="button">Secret</button>
            </form>
        `;
        const el = ( id: string ): Element => document.getElementById( id )!;
        const opts = { maskAllInputs : true, maskSelector : '.pii' };

        // Act + Assert
        for( const id of [ 'act-btn', 'act-submit', 'act-button', 'act-reset', 'act-image', 'act-edit-btn' ])
        {
            expect( shouldMaskElement( el( id ), { maskAllInputs : true }), id ).toBe( false );
        }

        for( const id of [ 'act-text', 'act-email', 'act-notes', 'act-select', 'act-option', 'act-edit' ])
        {
            expect( shouldMaskElement( el( id ), { maskAllInputs : true }), id ).toBe( true );
        }

        expect( shouldMaskElement( el( 'act-pii' ), opts )).toBe( true );
        expect( shouldMaskElement( el( 'act-btn' ), { maskAllInputs : false })).toBe( false );
    });

    it( 'returns only the generic tag from resolveLazyEventSelector when the target or its interactive ancestor matches maskSelector or data-replay-mask, never leaking id or classes (D2)', () =>
    {
        // Arrange
        document.body.innerHTML = `
            <div id="d2-root">
                <button id="d2-acct-9" class="d2-vip d2-gold" type="button"><span class="pii-inner">Jane</span></button>
                <a id="d2-link-3" class="d2-link" href="/x" data-replay-mask>Profile</a>
                <button id="d2-plain" class="d2-plain-cls" type="button"><span class="d2-label">Open</span></button>
                <div class="pii-box"><button id="d2-nested-4" class="d2-nested" type="button">Nested</button></div>
            </div>
        `;
        const el = ( sel: string ): Element => document.querySelector( sel )!;
        const opts = { maskSelector : '.pii-inner, .pii-box' };

        // Act
        const viaMaskedChild  = resolveLazyEventSelector( el( '.pii-inner' ), opts );
        const viaDataMask     = resolveLazyEventSelector( el( '#d2-link-3' ));
        const viaMaskedAncest = resolveLazyEventSelector( el( '#d2-nested-4' ), opts );
        const plainChild      = resolveLazyEventSelector( el( '.d2-label' ), opts );
        const selfMasked      = resolveLazyEventSelector( el( '#d2-acct-9' ), { maskSelector : '.d2-vip' });

        // Assert
        expect( viaMaskedChild ).toBe( 'button' );
        expect( viaDataMask ).toBe( 'a' );
        expect( viaMaskedAncest ).toBe( 'button' );
        expect( plainChild ).toBe( 'button#d2-plain' );
        expect( selfMasked ).toBe( 'button' );
    });

    it( 'resolves lazy event selectors on inner SVG paths, reuses WeakMap cache on repeat calls, and redacts sensitive tokens on masked inputs', () =>
    {
        // Arrange
        document.body.innerHTML = `
            <div id="checkout-root">
                <button class="pay-btn primary extra-token">
                    <svg viewBox="0 0 16 16"><path id="pay-icon-path" d="M1 1L15 15"></path></svg>
                </button>
                <input id="secret-pw-id" class="secret-pw-cls" type="password" value="hunter2" />
                <input id="cc-input-id" class="cc-cls" type="text" autocomplete="cc-number" value="4111" />
                <textarea id="private-notes-id" class="notes-cls">Private</textarea>
                <div id="masked-card" data-replay-mask>
                    <button id="secret-acct-42" class="vip-token">Account 42</button>
                </div>
                <div class="ignored-zone">
                    <button id="ignored-btn">Skip</button>
                </div>
            </div>
        `;

        const rootEl      = document.getElementById( 'checkout-root' )!;
        const payBtn      = rootEl.querySelector( 'button.pay-btn' )!;
        const innerPath   = document.getElementById( 'pay-icon-path' )!;
        const pwInput     = document.getElementById( 'secret-pw-id' )!;
        const ccInput     = document.getElementById( 'cc-input-id' )!;
        const notesArea   = document.getElementById( 'private-notes-id' )!;
        const maskedBtn   = document.getElementById( 'secret-acct-42' )!;
        const ignoredBtn  = document.getElementById( 'ignored-btn' )!;

        // Act
        const firstPaySel = resolveLazyEventSelector( innerPath );
        payBtn.className  = 'mutated-after-cache';
        const cachedPaySel = resolveLazyEventSelector( innerPath );

        const pwSel       = resolveLazyEventSelector( pwInput );
        const ccSel       = resolveLazyEventSelector( ccInput );
        const notesMasked = resolveLazyEventSelector( notesArea, { maskAllInputs : true });
        const subMasked   = resolveLazyEventSelector( maskedBtn );
        const ignoredSel  = resolveLazyEventSelector( ignoredBtn, { ignoreSelector : '.ignored-zone' });
        const nullSel     = resolveLazyEventSelector( null );

        // Assert
        expect( firstPaySel ).toBe( 'button.pay-btn.primary' );
        expect( cachedPaySel ).toBe( 'button.pay-btn.primary' );
        expect( pwSel ).toBe( 'input[type="password"]' );
        expect( pwSel ).not.toContain( 'secret-pw' );
        expect( ccSel ).toBe( 'input[type="text"]' );
        expect( ccSel ).not.toContain( 'cc-input' );
        expect( notesMasked ).toBe( 'textarea' );
        expect( notesMasked ).not.toContain( 'private-notes' );
        expect( subMasked ).toBe( 'button' );
        expect( subMasked ).not.toContain( 'secret-acct' );
        expect( ignoredSel ).toBeUndefined();
        expect( nullSel ).toBeUndefined();
    });

    it( 'captures newly opened dropdown menu and options within 48-node scanMicroCheckpoint budget without walking unrelated sections and reports animated/hover-tainted elements', () =>
    {
        // Arrange
        document.body.innerHTML = `
            <div id="workspace">
                <div id="unrelated-grid"></div>
                <div id="dropdown-host">
                    <button id="menu-trigger" style="background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);">
                        <span id="trigger-text">Actions</span>
                    </button>
                </div>
            </div>
        `;

        const workspaceEl = document.getElementById( 'workspace' )!;
        const gridEl      = document.getElementById( 'unrelated-grid' )!;
        const hostEl      = document.getElementById( 'dropdown-host' )!;
        const triggerEl   = document.getElementById( 'menu-trigger' )!;
        const triggerTxt  = document.getElementById( 'trigger-text' )!;

        mockElementLayout( workspaceEl, { left : 0, top : 0, width : 1200, height : 800 });
        mockElementLayout( gridEl, { left : 0, top : 0, width : 800, height : 600 });
        mockElementLayout( hostEl, { left : 840, top : 20, width : 220, height : 300 });
        mockElementLayout( triggerEl, { left : 840, top : 20, width : 140, height : 40 });
        mockElementLayout( triggerTxt, { left : 856, top : 30, width : 80, height : 20 });

        const unrelatedCards: HTMLElement[] = [];

        for( let i = 0; i < 30; i++ )
        {
            const card = document.createElement( 'div' );
            card.style.backgroundColor = 'rgb(51, 65, 85)';
            card.textContent           = `Card ${i}`;
            gridEl.appendChild( card );
            mockElementLayout( card, { left : 20, top : ( i % 10 ) * 48, width : 240, height : 40 });
            unrelatedCards.push( card );
        }

        const visitedDuringMicro: Element[] = [];
        const styleRegistry = new StyleRegistry();
        const options       =
        {
            styleRegistry    : styleRegistry,
            onElementVisited : ( el: Element ) => visitedDuringMicro.push( el )
        };
        const context = createIncrementalScanContext( workspaceEl, options );

        scanViewport( workspaceEl, options, context );
        visitedDuringMicro.length = 0;

        const menuEl = document.createElement( 'div' );
        menuEl.id    = 'dropdown-menu';
        menuEl.style.backgroundColor = 'rgb(15, 23, 42)';
        menuEl.style.animationName   = 'dropdownPopIn';
        hostEl.appendChild( menuEl );
        mockElementLayout( menuEl, { left : 840, top : 64, width : 200, height : 140 });

        const optionElements: HTMLElement[] = [];

        for( let i = 0; i < 4; i++ )
        {
            const opt = document.createElement( 'div' );
            opt.setAttribute( 'role', 'menuitem' );
            opt.style.color  = 'rgb(248, 250, 252)';
            opt.textContent  = `Option ${i + 1}`;
            menuEl.appendChild( opt );
            mockElementLayout( opt, { left : 848, top : 72 + i * 30, width : 184, height : 26 });
            optionElements.push( opt );
        }

        const origMatches = triggerEl.matches.bind( triggerEl );
        vi.spyOn( triggerEl, 'matches' ).mockImplementation(( sel: string ) =>
        {
            if( sel === ':hover' ){ return true }

            return origMatches( sel );
        });

        const elQsaSpy = vi.spyOn( Element.prototype, 'querySelectorAll' );

        // Act
        const microRes   = scanMicroCheckpoint([ triggerTxt ], context );
        const hoverStyle = sampleElementHoverStyle( triggerEl, context );
        const plainSpan  = document.createElement( 'span' );
        workspaceEl.appendChild( plainSpan );
        const defaultHoverStyle = sampleElementHoverStyle( plainSpan, context );

        // Assert
        expect( microRes.processedNodes ).toBeLessThanOrEqual( DEFAULT_MICRO_CHECKPOINT_MAX_NODES );
        expect( microRes.animatedElements ).toContain( menuEl );
        expect( microRes.hoverTaintedElements ).toContain( triggerEl );

        const upsertedElements = microRes.upserts.map(( b ) => context.elementById.get( b.id ));
        expect( upsertedElements ).toContain( menuEl );

        for( const opt of optionElements )
        {
            expect( upsertedElements ).toContain( opt );
        }

        for( const unrelated of unrelatedCards )
        {
            expect( visitedDuringMicro ).not.toContain( unrelated );
        }

        expect( hoverStyle ).toBeGreaterThan( 0 );
        expect( defaultHoverStyle ).toBe( 0 );
        expect( elQsaSpy ).not.toHaveBeenCalled();
    });

    it( 'preserves pruned ancestor geometry, transform inversion, scrollable offsets, privacy masking, canvas throttling, and typography bubbling in v3 scanViewport', () =>
    {
        // Arrange
        document.body.style.fontFamily = 'Inter, sans-serif';
        document.body.style.fontSize   = '14px';

        document.body.innerHTML = `
            <div id="stage">
                <div id="box" style="background-color: rgb(30, 41, 59); border: 2px solid rgb(51, 65, 85); overflow: auto;">
                    <div id="wrap">
                        <div id="child" style="background-color: rgb(37, 99, 235); transform: translateX(40px) translateY(-6px);">Row</div>
                    </div>
                </div>
                <div id="scaled" style="background-color: rgb(245, 158, 11); transform: scale(2);">Scaled</div>
                <header id="fixed-nav" style="position: fixed;">
                    <button id="nav-btn" style="background-color: rgb(15, 23, 42); color: rgb(255, 255, 255);">Sign In</button>
                </header>
                <div id="empty-fixed" style="position: fixed;"></div>
                <input id="pw-field" type="password" value="hunter2" placeholder="Secret" />
                <div id="masked-avatar" data-replay-mask style='background-color: rgb(15, 23, 42); background-image: url("https://secret.example/a.png");'>Avatar</div>
                <canvas id="chart-cv"></canvas>
            </div>
        `;

        const stageEl  = document.getElementById( 'stage' )!;
        const boxEl    = document.getElementById( 'box' )!;
        const wrapEl   = document.getElementById( 'wrap' )!;
        const childEl  = document.getElementById( 'child' )!;
        const scaledEl = document.getElementById( 'scaled' )!;
        const navEl    = document.getElementById( 'fixed-nav' )!;
        const navBtn   = document.getElementById( 'nav-btn' )!;
        const emptyFix = document.getElementById( 'empty-fixed' )!;
        const pwField  = document.getElementById( 'pw-field' ) as HTMLInputElement;
        const avatarEl = document.getElementById( 'masked-avatar' )!;
        const canvasEl = document.getElementById( 'chart-cv' ) as HTMLCanvasElement;

        mockElementLayout( stageEl, { left : 0, top : 0, width : 1000, height : 700 });
        mockElementLayout( boxEl, { left : 20, top : 30, width : 400, height : 200, scrollLeft : 12, scrollTop : 40 });
        mockElementLayout( wrapEl, { left : 38, top : 48, width : 360, height : 160 });
        mockElementLayout( childEl, { left : 90, top : 66, width : 200, height : 48 });
        mockElementLayout( scaledEl, { left : 50, top : 275, width : 200, height : 100, offsetWidth : 100, offsetHeight : 50 });
        mockElementLayout( navEl, { left : 0, top : 0, width : 1280, height : 64 });
        mockElementLayout( navBtn, { left : 1120, top : 12, width : 120, height : 40 });
        mockElementLayout( emptyFix, { left : 0, top : 0, width : 1000, height : 700 });
        mockElementLayout( pwField, { left : 20, top : 420, width : 220, height : 36 });
        mockElementLayout( avatarEl, { left : 20, top : 470, width : 64, height : 64 });
        mockElementLayout( canvasEl, { left : 20, top : 550, width : 160, height : 90 });

        const smallPng     = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB';
        canvasEl.toDataURL = vi.fn(() => smallPng );

        const styleRegistry = new StyleRegistry();
        const throttleMap   = new Map<number, number>();

        // Act
        const inverted = invertTransformRect( scaledEl );
        const scanned  = scanViewport( document.body, {
            styleRegistry             : styleRegistry,
            captureCanvas             : true,
            canvasThrottleMs          : 1000,
            nowMs                     : 2000,
            canvasLastCaptureByNodeId : throttleMap
        });
        const exportedStyles = styleRegistry.exportStyles();

        const boxNode   = findBoxForElement( scanned.boxes, scanned.elementById, boxEl )!;
        const wrapNode  = findBoxForElement( scanned.boxes, scanned.elementById, wrapEl );
        const childNode = findBoxForElement( scanned.boxes, scanned.elementById, childEl )!;
        const scaledBox = findBoxForElement( scanned.boxes, scanned.elementById, scaledEl )!;
        const navBox    = findBoxForElement( scanned.boxes, scanned.elementById, navEl )!;
        const navBtnBox = findBoxForElement( scanned.boxes, scanned.elementById, navBtn )!;
        const emptyBox  = findBoxForElement( scanned.boxes, scanned.elementById, emptyFix );
        const pwBox     = findBoxForElement( scanned.boxes, scanned.elementById, pwField )!;
        const avatarBox = findBoxForElement( scanned.boxes, scanned.elementById, avatarEl )!;
        const canvasBox = findBoxForElement( scanned.boxes, scanned.elementById, canvasEl )!;

        // Assert
        expect( wrapNode ).toBeUndefined();
        expect( emptyBox ).toBeUndefined();
        expect( boxNode.scrollable ).toBe( true );
        expect( boxNode.scrollLeft ).toBe( 12 );
        expect( boxNode.scrollTop ).toBe( 40 );
        expect( childNode.parentId ).toBe( boxNode.id );
        expect( childNode.x ).toBe( 40 );
        expect( childNode.y ).toBe( 80 );
        expect( inverted.left ).toBe( 100 );
        expect( inverted.top ).toBe( 300 );
        expect( scaledBox.w ).toBe( 100 );
        expect( scaledBox.h ).toBe( 50 );
        expect( navBox.fixed ).toBe( true );
        expect( navBtnBox.parentId ).toBe( navBox.id );
        expect( navBtnBox.fixed ).toBeUndefined();
        expect( maskText( 'hunter2' )).toBe( '••••••••' );
        expect( maskText( 'John Smith' )).toBe( '••••••••' );
        expect( maskText( 'Ann\nLee' )).toBe( '••••••••\n••••••••' );
        expect( maskText( '' )).toBe( '' );
        expect( shouldMaskElement( pwField )).toBe( true );
        expect( pwBox.value ).toBe( '••••••••' );
        expect( pwBox.placeholder ).toBe( '••••••••' );
        expect( avatarBox.text ).toBe( '••••••••' );
        expect( JSON.stringify( exportedStyles )).not.toContain( 'secret.example' );
        expect( canvasBox.src ).toBe( smallPng );
        expect( scanned.rootStyle?.fontFamily ).toBe( 'Inter, sans-serif' );
        expect( scanned.rootStyle?.fontSize ).toBe( '14px' );

        const baseStyle = extractVisualStyle( boxEl, window.getComputedStyle( boxEl ), false );
        expect( baseStyle.bg ).toBe( 'rgb(30, 41, 59)' );
    });

    it( 'schedules, cancels, flushes chained callbacks, and restores globals deterministically via installMockIdleCallback', () =>
    {
        // Arrange
        const idleMock = installMockIdleCallback();
        const events   : string[] = [];

        try
        {
            // Act
            const h1 = window.requestIdleCallback(( deadline ) =>
            {
                events.push( `cb1:${deadline.timeRemaining()}:${String( deadline.didTimeout )}` );
                window.requestIdleCallback(( innerDeadline ) =>
                {
                    events.push( `cb3:${innerDeadline.timeRemaining()}:${String( innerDeadline.didTimeout )}` );
                }, { timeout : 240 });
            }, { timeout : 120 });

            const h2 = window.requestIdleCallback(() =>
            {
                events.push( 'cb2:should-not-run' );
            });

            window.cancelIdleCallback( h2 );

            const countAfterCancel = idleMock.pendingCount;
            const firstFlushed     = idleMock.flushNext({ timeRemainingMs : 4, didTimeout : false });
            const countAfterFirst  = idleMock.pendingCount;
            const remainingFlushed = idleMock.flushAll({ timeRemainingMs : 0, didTimeout : true });

            // Assert
            expect( h1 ).toBe( 1 );
            expect( h2 ).toBe( 2 );
            expect( idleMock.history[ 0 ]?.options ).toEqual({ timeout : 120 });
            expect( countAfterCancel ).toBe( 1 );
            expect( firstFlushed ).toBe( true );
            expect( countAfterFirst ).toBe( 1 );
            expect( remainingFlushed ).toBe( 1 );
            expect( idleMock.pendingCount ).toBe( 0 );
            expect( events ).toEqual([
                'cb1:4:false',
                'cb3:0:true'
            ]);
        }
        finally
        {
            idleMock.restore();
        }
    });

    it( 'enrols initial animated/hovered elements in scanViewport, expands collapsed zero-height drawers on micro-checkpoint, preserves hoverStyleId across upserts, and guards lazy selector boundaries', () =>
    {
        // Arrange
        document.body.innerHTML = `
            <div id="scoped-root">
                <div id="boot-spinner" style="background-color: rgb(59, 130, 246); animation-name: spin; animation-duration: 0.8s;"></div>
                <button id="drawer-toggle" class="drawer-btn" style="background-color: rgb(37, 99, 235); color: rgb(255, 255, 255);">Filters</button>
                <div id="collapsed-drawer" style="height: 0px; overflow: hidden; background-color: rgb(15, 23, 42);">
                    <div id="drawer-chip" style="color: rgb(226, 232, 240);">In Stock Only</div>
                </div>
                <input id="formerly-pw" type="text" value="revealed" />
                <button id="ignored-btn" class="debug-only">Debug</button>
            </div>
            <button id="outside-btn" class="ext-action">Outside</button>
        `;

        const scopedRoot = document.getElementById( 'scoped-root' )!;
        const spinnerEl  = document.getElementById( 'boot-spinner' )!;
        const toggleBtn  = document.getElementById( 'drawer-toggle' )!;
        const drawerEl   = document.getElementById( 'collapsed-drawer' )!;
        const chipEl     = document.getElementById( 'drawer-chip' )!;
        const formerPwEl = document.getElementById( 'formerly-pw' )!;
        const ignoredBtn = document.getElementById( 'ignored-btn' )!;
        const outsideBtn = document.getElementById( 'outside-btn' )!;

        mockElementLayout( scopedRoot, { left : 0, top : 0, width : 900, height : 600 });
        mockElementLayout( spinnerEl, { left : 12, top : 12, width : 24, height : 24 });
        mockElementLayout( toggleBtn, { left : 12, top : 48, width : 120, height : 36 });
        mockElementLayout( drawerEl, { left : 12, top : 90, width : 220, height : 0 });
        mockElementLayout( chipEl, { left : 20, top : 100, width : 180, height : 0 });
        mockElementLayout( formerPwEl, { left : 12, top : 260, width : 180, height : 32 });
        mockElementLayout( ignoredBtn, { left : 12, top : 310, width : 100, height : 32 });
        mockElementLayout( outsideBtn, { left : 12, top : 360, width : 100, height : 32 });

        const origMatches = toggleBtn.matches.bind( toggleBtn );
        vi.spyOn( toggleBtn, 'matches' ).mockImplementation(( sel: string ) =>
        {
            if( sel === ':hover' ){ return true }

            return origMatches( sel );
        });

        const styleRegistry = new StyleRegistry();
        const scanOptions   = { styleRegistry : styleRegistry };
        const context       = createIncrementalScanContext( scopedRoot, scanOptions );

        // Act
        const initialScan = scanViewport( scopedRoot, scanOptions );
        seedIncrementalScanContextFromViewport( context, initialScan );

        const toggleBoxBefore = findBoxForElement( initialScan.boxes, initialScan.elementById, toggleBtn )!;
        toggleBtn.style.backgroundColor = 'rgb(29, 78, 216)';
        const lazyHoverId = sampleElementHoverStyle( toggleBtn, context );
        const storedBox   = context.boxById.get( toggleBoxBefore.id )!;
        storedBox.hoverStyleId = lazyHoverId;

        drawerEl.style.height = '140px';
        mockElementLayout( drawerEl, { left : 12, top : 90, width : 220, height : 140 });
        mockElementLayout( chipEl, { left : 20, top : 100, width : 180, height : 28 });

        const zeroBudgetRes  = scanMicroCheckpoint([ toggleBtn ], context, 0 );
        const emptyDirtyRes  = scanDirtySlice( new Set<Element>(), context );
        const checkpointRes  = scanMicroCheckpoint([ toggleBtn ], context, 16 );
        const reseededScan   = scanViewport( scopedRoot, scanOptions, context );

        const nullSel      = resolveLazyEventSelector( null );
        const outsideSel   = resolveLazyEventSelector( outsideBtn, { root : scopedRoot });
        const ignoredSel   = resolveLazyEventSelector( ignoredBtn, { ignoreSelector : '.debug-only' });
        const formerPwSel  = resolveLazyEventSelector( formerPwEl, {
            nodeId              : 99,
            everPasswordNodeIds : new Set<number>([ 99 ])
        });

        const toggleAfterMicro  = checkpointRes.upserts.find(( b ) => b.id === toggleBoxBefore.id )!;
        const drawerBox         = findBoxForElement( checkpointRes.upserts, context.elementById, drawerEl );
        const chipBox           = findBoxForElement( checkpointRes.upserts, context.elementById, chipEl );
        const toggleAfterReseed = findBoxForElement( reseededScan.boxes, reseededScan.elementById, toggleBtn )!;

        // Assert
        expect( initialScan.animatedElements ).toContain( spinnerEl );
        expect( initialScan.hoverTaintedElements ).toContain( toggleBtn );
        expect( zeroBudgetRes.processedNodes ).toBe( 0 );
        expect( emptyDirtyRes.processedNodes ).toBe( 0 );
        expect( lazyHoverId ).toBeGreaterThan( 0 );
        expect( drawerBox ).toBeDefined();
        expect( chipBox ).toBeDefined();
        expect( chipBox?.parentId ).toBe( drawerBox?.id );
        expect( toggleAfterMicro.hoverStyleId ).toBe( lazyHoverId );
        expect( toggleAfterReseed.hoverStyleId ).toBe( lazyHoverId );
        expect( nullSel ).toBeUndefined();
        expect( outsideSel ).toBeUndefined();
        expect( ignoredSel ).toBeUndefined();
        expect( formerPwSel ).toBe( 'input[type="password"]' );
    });

    it( 'budgets reparenting via retained-children index without walking unretained DOM subtrees, sweeps hidden subtrees without O(K) contains scans, and exposes measuredRects and projectUntransformedBoxGeometry (#10)', () =>
    {
        // Arrange
        document.body.innerHTML = `
            <div id="perf-root">
                <div id="flip-wrap">
                    <div id="unretained-forest"></div>
                </div>
                <div id="unrelated-section"></div>
                <div id="hide-target" style="background-color: rgb(30, 41, 59);">
                    <span id="hide-child" style="color: rgb(226, 232, 240);">Hide Me</span>
                </div>
                <div
                    id="scaled-parent"
                    style="
                        background-color: rgb(15, 23, 42);
                        border-left: 4px solid rgb(51, 65, 85);
                        border-top: 2px solid rgb(51, 65, 85);
                        overflow: auto;
                        transform: scale(2);
                        transform-origin: 0px 0px;
                    "
                >
                    <div id="scaled-child" style="background-color: rgb(59, 130, 246);">Scaled</div>
                </div>
                <div id="fixed-banner" style="position: fixed; background-color: rgb(15, 23, 42);">Fixed</div>
            </div>
        `;

        const perfRoot         = document.getElementById( 'perf-root' )!;
        const flipWrap         = document.getElementById( 'flip-wrap' )!;
        const forestEl         = document.getElementById( 'unretained-forest' )!;
        const unrelatedSection = document.getElementById( 'unrelated-section' )!;
        const hideTarget       = document.getElementById( 'hide-target' )!;
        const hideChild        = document.getElementById( 'hide-child' )!;
        const scaledParent     = document.getElementById( 'scaled-parent' )!;
        const scaledChild      = document.getElementById( 'scaled-child' )!;
        const fixedBanner      = document.getElementById( 'fixed-banner' )!;

        mockElementLayout( perfRoot, { left : 0, top : 0, width : 1200, height : 800 });
        mockElementLayout( flipWrap, { left : 20, top : 30, width : 500, height : 300 });
        mockElementLayout( forestEl, { left : 20, top : 30, width : 500, height : 100 });
        mockElementLayout( unrelatedSection, { left : 600, top : 30, width : 500, height : 400 });
        mockElementLayout( hideTarget, { left : 20, top : 360, width : 200, height : 60 });
        mockElementLayout( hideChild, { left : 30, top : 372, width : 120, height : 24 });
        mockElementLayout( scaledParent, {
            left       : 100,
            top        : 500,
            width      : 400,
            height     : 200,
            scrollLeft : 10,
            scrollTop  : 20
        });
        mockElementLayout( scaledChild, { left : 148, top : 564, width : 160, height : 80 });
        mockElementLayout( fixedBanner, { left : 12, top : 8, width : 300, height : 36 });

        const badgeEls: HTMLElement[] = [];

        for( let i = 0; i < 12; i++ )
        {
            const badge = document.createElement( 'span' );
            badge.className = 'retained-badge';
            badge.style.backgroundColor = 'rgb(37, 99, 235)';
            badge.style.color = 'rgb(255, 255, 255)';
            badge.textContent = `Badge ${i}`;
            flipWrap.appendChild( badge );
            mockElementLayout( badge, { left : 30 + ( i * 32 ), top : 50, width : 28, height : 20 });
            badgeEls.push( badge );
        }

        const forestNodes: HTMLElement[] = [];
        let forestCursor: HTMLElement    = forestEl;

        for( let i = 0; i < 60; i++ )
        {
            const deco = document.createElement( 'div' );
            forestCursor.appendChild( deco );
            mockElementLayout( deco, { left : 20, top : 30, width : 100, height : 10 });
            forestNodes.push( deco );

            if( i % 6 === 5 ){ forestCursor = deco }
        }

        for( let k = 0; k < 25; k++ )
        {
            const card = document.createElement( 'div' );
            card.style.backgroundColor = 'rgb(51, 65, 85)';
            card.textContent = `Card ${k}`;
            unrelatedSection.appendChild( card );
            mockElementLayout( card, { left : 610, top : 40 + ( k * 14 ), width : 220, height : 12 });
        }

        const styleRegistry = new StyleRegistry();
        const scanOptions   = { styleRegistry : styleRegistry };
        const context       = createIncrementalScanContext( perfRoot, scanOptions );
        const initialScan   = scanViewport( perfRoot, scanOptions, context );

        let forestRectCalls = 0;

        for( const deco of forestNodes )
        {
            const origRect = deco.getBoundingClientRect.bind( deco );
            vi.spyOn( deco, 'getBoundingClientRect' ).mockImplementation(() =>
            {
                forestRectCalls++;

                return origRect();
            });
        }

        const badgeRectCalls = new Map<Element, number>();

        for( const badge of badgeEls )
        {
            const origRect = badge.getBoundingClientRect.bind( badge );
            vi.spyOn( badge, 'getBoundingClientRect' ).mockImplementation(() =>
            {
                badgeRectCalls.set( badge, ( badgeRectCalls.get( badge ) ?? 0 ) + 1 );

                return origRect();
            });
        }

        // Act
        flipWrap.style.backgroundColor = 'rgb(30, 41, 59)';
        const adoptQueue = new Set<Element>([ flipWrap ]);
        let adoptChecks  = 0;
        const adoptSlice1 = scanDirtySlice( adoptQueue, context, 4, () =>
        {
            adoptChecks++;

            return adoptChecks > 5 ? 10 : 0;
        });
        const badgeCallsAfterSlice1 = Array.from( badgeRectCalls.values()).reduce(( acc, v ) => acc + v, 0 );
        const remainingAfterSlice1  = adoptQueue.size;
        const adoptSlice2           = scanDirtySlice( adoptQueue, context, 1000 );

        const flipWrapId = context.idByElement.get( flipWrap )!;
        const wrapRectInSlice1 = adoptSlice1.measuredRects.get( flipWrapId );

        flipWrap.style.backgroundColor = 'transparent';
        const unretainQueue = new Set<Element>([ flipWrap ]);
        let unretainChecks  = 0;
        const unretainSlice1 = scanDirtySlice( unretainQueue, context, 4, () =>
        {
            unretainChecks++;

            return unretainChecks > 4 ? 10 : 0;
        });
        const unretainRemainingAfterSlice1 = unretainQueue.size;
        const unretainSlice2               = scanDirtySlice( unretainQueue, context, 1000 );

        const hideContainsSpy = vi.spyOn( hideTarget, 'contains' );
        const hideTargetId    = context.idByElement.get( hideTarget )!;
        const hideChildId     = context.idByElement.get( hideChild )!;
        hideTarget.style.display = 'none';
        const hideSlice = scanDirtySlice( new Set<Element>([ hideTarget ]), context, 50 );

        Object.defineProperty( window, 'scrollX', { value : 15, configurable : true });
        Object.defineProperty( window, 'scrollY', { value : 30, configurable : true });

        const rootProjected = projectUntransformedBoxGeometry(
            badgeEls[ 0 ]!,
            window.getComputedStyle( badgeEls[ 0 ]! ),
            {},
            { x : 0, y : 0, w : 0, h : 0 }
        );
        const fixedProjected = projectUntransformedBoxGeometry(
            fixedBanner,
            window.getComputedStyle( fixedBanner ),
            { fixed : true },
            { x : 0, y : 0, w : 0, h : 0 }
        );
        const scaledChildComputed  = window.getComputedStyle( scaledChild );
        const scaledParentId       = context.idByElement.get( scaledParent )!;
        const scaledChildProjected = projectUntransformedBoxGeometry(
            scaledChild,
            scaledChildComputed,
            { parentId : scaledParentId },
            { x : 0, y : 0, w : 0, h : 0 },
            scaledParent
        );
        const zeroEl = document.createElement( 'div' );
        perfRoot.appendChild( zeroEl );
        mockElementLayout( zeroEl, { left : 0, top : 0, width : 0, height : 0 });
        const fallbackProjected = projectUntransformedBoxGeometry(
            zeroEl,
            window.getComputedStyle( zeroEl ),
            {},
            { x : 9, y : 11, w : 13, h : 17 }
        );
        const scaledChildInitialBox = findBoxForElement( initialScan.boxes, initialScan.elementById, scaledChild )!;

        // Assert
        expect( findBoxForElement( initialScan.boxes, initialScan.elementById, flipWrap )).toBeUndefined();
        expect( forestRectCalls ).toBe( 0 );
        expect( adoptSlice1.processedNodes ).toBe( 5 );
        expect( badgeCallsAfterSlice1 ).toBe( 4 );
        expect( remainingAfterSlice1 ).toBe( 9 );
        expect( adoptSlice1.remainingNodes ).toBe( 9 );
        expect( adoptQueue.size ).toBe( 0 );
        expect( adoptSlice2.remainingNodes ).toBe( 0 );
        expect( wrapRectInSlice1 ).toBeDefined();
        expect( wrapRectInSlice1?.left ).toBe( 20 );
        expect( wrapRectInSlice1?.top ).toBe( 30 );

        for( let i = 0; i < badgeEls.length; i++ )
        {
            const badgeId  = context.idByElement.get( badgeEls[ i ]! )!;
            const badgeBox = context.boxById.get( badgeId )!;
            expect( badgeBox.parentId ).toBeUndefined();
            expect( badgeBox.x ).toBe( 30 + ( i * 32 ));
            expect( badgeBox.y ).toBe( 50 );
        }

        const adoptedSample = adoptSlice1.upserts.find(( b ) => b.id !== flipWrapId ) ?? adoptSlice2.upserts[ 0 ]!;
        expect( adoptedSample.parentId ).toBe( flipWrapId );
        expect( adoptedSample.y ).toBe( 20 );
        expect( unretainSlice1.processedNodes ).toBe( 4 );
        expect( unretainRemainingAfterSlice1 ).toBe( 9 );
        expect( unretainSlice2.remainingNodes ).toBe( 0 );

        expect( hideSlice.removedIds ).toContain( hideTargetId );
        expect( hideSlice.removedIds ).toContain( hideChildId );
        expect( context.boxById.has( hideTargetId )).toBe( false );
        expect( context.boxById.has( hideChildId )).toBe( false );
        expect( hideContainsSpy.mock.calls.map(( call ) => call[ 0 ])).toEqual([ fixedBanner ]);

        expect( rootProjected ).toEqual({
            x : 45,
            y : 80,
            w : 28,
            h : 20
        });
        expect( fixedProjected ).toEqual({
            x : 12,
            y : 8,
            w : 300,
            h : 36
        });
        expect( scaledChildProjected ).toEqual({
            x : scaledChildInitialBox.x,
            y : scaledChildInitialBox.y,
            w : scaledChildInitialBox.w,
            h : scaledChildInitialBox.h
        });
        expect( fallbackProjected ).toEqual({
            x : 9,
            y : 11,
            w : 13,
            h : 17
        });
    });

    it( 'surfaces unprocessed expanded-parent and root-portal overflowElements from scanMicroCheckpoint beyond maxNodes so follow-up dirty slices capture 100% of remaining nodes (#23)', () =>
    {
        // Arrange
        document.body.innerHTML = `
            <div id="micro-root">
                <div id="toolbar">
                    <button id="open-menu-btn" style="background-color: rgb(37, 99, 235); color: rgb(255, 255, 255);">Actions</button>
                </div>
            </div>
        `;

        const microRoot   = document.getElementById( 'micro-root' )!;
        const toolbarEl   = document.getElementById( 'toolbar' )!;
        const openMenuBtn = document.getElementById( 'open-menu-btn' )!;

        mockElementLayout( microRoot, { left : 0, top : 0, width : 1000, height : 700 });
        mockElementLayout( toolbarEl, { left : 16, top : 16, width : 300, height : 40 });
        mockElementLayout( openMenuBtn, { left : 16, top : 16, width : 110, height : 36 });

        const styleRegistry = new StyleRegistry();
        const scanOptions   = { styleRegistry : styleRegistry };
        const context       = createIncrementalScanContext( microRoot, scanOptions );
        scanViewport( microRoot, scanOptions, context );

        const megaMenu = document.createElement( 'div' );
        megaMenu.id = 'mega-menu';
        megaMenu.style.backgroundColor = 'rgb(15, 23, 42)';
        toolbarEl.appendChild( megaMenu );
        mockElementLayout( megaMenu, { left : 16, top : 56, width : 240, height : 560 });

        const menuItems: HTMLButtonElement[] = [];

        for( let i = 0; i < 20; i++ )
        {
            const item = document.createElement( 'button' );
            item.className = 'menu-option';
            item.style.color = 'rgb(226, 232, 240)';
            item.textContent = `Action ${i}`;
            megaMenu.appendChild( item );
            mockElementLayout( item, { left : 24, top : 62 + ( i * 24 ), width : 220, height : 22 });
            menuItems.push( item );
        }

        const portalToasts: HTMLDivElement[] = [];

        for( let k = 0; k < 6; k++ )
        {
            const toast = document.createElement( 'div' );
            toast.className = 'portal-toast';
            toast.style.backgroundColor = 'rgb(30, 41, 59)';
            toast.style.color = 'rgb(248, 250, 252)';
            toast.textContent = `Toast ${k}`;
            microRoot.appendChild( toast );
            mockElementLayout( toast, { left : 720, top : 20 + ( k * 44 ), width : 240, height : 36 });
            portalToasts.push( toast );
        }

        // Act
        const microRes   = scanMicroCheckpoint([ openMenuBtn ], context, 8 );
        const dirtyQueue = new Set<Element>( microRes.overflowElements );

        while( dirtyQueue.size > 0 )
        {
            scanDirtySlice( dirtyQueue, context, 50 );
        }

        // Assert
        expect( microRes.processedNodes ).toBe( 8 );
        expect( microRes.remainingNodes ).toBeGreaterThan( 0 );
        expect( microRes.overflowElements.length ).toBeGreaterThan( 0 );
        expect( microRes.overflowElements ).toContain( megaMenu );

        for( const toast of portalToasts )
        {
            const toastId = context.idByElement.get( toast );
            expect( toastId ).toBeDefined();
            expect( context.boxById.has( toastId! )).toBe( true );
        }

        for( const item of menuItems )
        {
            const itemId = context.idByElement.get( item );
            expect( itemId ).toBeDefined();
            expect( context.boxById.has( itemId! )).toBe( true );
        }
    });

    it( 'masks <select multiple>, <optgroup>, and <option> under maskAllInputs without emitting option boxes or leaking plaintext across scanViewport, scanDirtySlice, scanMicroCheckpoint, and resolveLazyEventSelector (#24, #25)', () =>
    {
        // Arrange
        document.body.innerHTML = `
            <div id="privacy-root">
                <select
                    id="secret-roles"
                    class="vip-listbox"
                    multiple
                    size="4"
                    style="background-color: rgb(15, 23, 42); border: 1px solid rgb(51, 65, 85); color: rgb(248, 250, 252);"
                >
                    <optgroup id="admin-group" label="PrivilegedTier">
                        <option id="opt-root" class="role-admin" value="SuperSecretAdmin" selected>SuperSecretAdmin</option>
                        <option id="opt-audit" class="role-audit" value="SalaryAuditor">SalaryAuditor</option>
                    </optgroup>
                </select>
                <div id="typo-list" style="background-color: rgb(30, 41, 59);"></div>
            </div>
        `;

        const privacyRoot = document.getElementById( 'privacy-root' )!;
        const selectEl    = document.getElementById( 'secret-roles' ) as HTMLSelectElement;
        const optgroupEl  = document.getElementById( 'admin-group' )!;
        const optRootEl   = document.getElementById( 'opt-root' ) as HTMLOptionElement;
        const optAuditEl  = document.getElementById( 'opt-audit' ) as HTMLOptionElement;
        const typoListEl  = document.getElementById( 'typo-list' )!;

        mockElementLayout( privacyRoot, { left : 0, top : 0, width : 900, height : 600 });
        mockElementLayout( selectEl, { left : 20, top : 24, width : 260, height : 110 });
        mockElementLayout( optgroupEl, { left : 22, top : 26, width : 256, height : 104 });
        mockElementLayout( optRootEl, { left : 24, top : 48, width : 252, height : 24 });
        mockElementLayout( optAuditEl, { left : 24, top : 74, width : 252, height : 24 });
        mockElementLayout( typoListEl, { left : 20, top : 160, width : 360, height : 280 });

        for( let i = 0; i < 10; i++ )
        {
            const row = document.createElement( 'p' );
            row.style.color = 'rgb(148, 163, 184)';
            row.style.fontSize = '13px';
            row.textContent = `Row ${i}`;
            typoListEl.appendChild( row );
            mockElementLayout( row, { left : 28, top : 168 + ( i * 24 ), width : 320, height : 20 });
        }

        const styleRegistry = new StyleRegistry();
        const scanOptions   =
        {
            styleRegistry     : styleRegistry,
            maskAllInputs     : true,
            baselineRootStyle : { fontSize : '16px', color : 'rgb(15, 23, 42)' }
        };
        const context = createIncrementalScanContext( privacyRoot, scanOptions );

        // Act
        const maskSelectTrue   = shouldMaskElement( selectEl, { maskAllInputs : true });
        const maskOptgroupTrue = shouldMaskElement( optgroupEl, { maskAllInputs : true });
        const maskOptionTrue   = shouldMaskElement( optRootEl, { maskAllInputs : true });
        const maskOptionFalse  = shouldMaskElement( optRootEl, { maskAllInputs : false });
        const optionSelector   = resolveLazyEventSelector( optRootEl, { root : privacyRoot, maskAllInputs : true });

        const viewportRes = scanViewport( privacyRoot, scanOptions, context );
        const dirtyRes    = scanDirtySlice( new Set<Element>([ selectEl, optgroupEl, optRootEl, optAuditEl ]), context );
        const microRes    = scanMicroCheckpoint([ optRootEl ], context, 16 );

        const selectViewportBox = findBoxForElement( viewportRes.boxes, viewportRes.elementById, selectEl )!;
        const selectMicroBox    = findBoxForElement( microRes.upserts, context.elementById, selectEl )!;
        const typoListBox       = findBoxForElement( viewportRes.boxes, viewportRes.elementById, typoListEl )!;
        const typoListStyle     = resolveEffectiveStyleRecord( typoListBox.styleId, styleRegistry.exportStyles());
        const serializedCapture = JSON.stringify({
            viewport : viewportRes.boxes,
            dirty    : dirtyRes.upserts,
            micro    : microRes.upserts,
            stored   : Array.from( context.boxById.values())
        });

        // Assert
        expect( maskSelectTrue ).toBe( true );
        expect( maskOptgroupTrue ).toBe( true );
        expect( maskOptionTrue ).toBe( true );
        expect( maskOptionFalse ).toBe( false );
        expect( optionSelector ).toBeDefined();
        expect( optionSelector ).not.toContain( 'opt-root' );
        expect( optionSelector ).not.toContain( 'role-admin' );
        expect( optionSelector ).not.toContain( 'secret-roles' );
        expect( optionSelector ).not.toContain( 'vip-listbox' );

        expect( viewportRes.boxes.some(( b ) => b.tag === 'option' || b.tag === 'optgroup' )).toBe( false );
        expect( dirtyRes.upserts.some(( b ) => b.tag === 'option' || b.tag === 'optgroup' )).toBe( false );
        expect( microRes.upserts.some(( b ) => b.tag === 'option' || b.tag === 'optgroup' )).toBe( false );
        expect( Array.from( context.boxById.values()).some(( b ) => b.tag === 'option' || b.tag === 'optgroup' )).toBe( false );

        expect( selectViewportBox.value ).toBe( '••••••••' );
        expect( selectViewportBox.text ).toBeUndefined();
        expect( selectMicroBox.value ).toBe( '••••••••' );
        expect( serializedCapture ).not.toContain( 'SuperSecretAdmin' );
        expect( serializedCapture ).not.toContain( 'SalaryAuditor' );
        expect( serializedCapture ).not.toContain( 'PrivilegedTier' );

        expect( typoListStyle.color ).toBe( 'rgb(148, 163, 184)' );
        expect( typoListStyle.fontSize ).toBe( '13px' );
    });

    it( 'retains pendingExpandElements across incremental scans of clipped zero-area containers so nested descendants hydrate when the container later expands (#37)', () =>
    {
        // Arrange
        document.body.innerHTML = `
            <div id="accordion-root">
                <div id="lazy-drawer" style="height: 0px; overflow: hidden; background-color: rgb(15, 23, 42);">
                    <div id="lazy-inner-wrap">
                        <span id="lazy-leaf" style="color: rgb(226, 232, 240);">Deferred Drawer Copy</span>
                    </div>
                </div>
                <div id="collapsible-panel" style="height: 120px; overflow: hidden; background-color: rgb(30, 41, 59);">
                    <div id="panel-inner-wrap">
                        <button id="panel-cta" style="background-color: rgb(37, 99, 235); color: rgb(255, 255, 255);">Confirm</button>
                    </div>
                </div>
            </div>
        `;

        const accordionRoot    = document.getElementById( 'accordion-root' )!;
        const lazyDrawer       = document.getElementById( 'lazy-drawer' )!;
        const lazyWrap         = document.getElementById( 'lazy-inner-wrap' )!;
        const lazyLeaf         = document.getElementById( 'lazy-leaf' )!;
        const collapsiblePanel = document.getElementById( 'collapsible-panel' )!;
        const panelWrap        = document.getElementById( 'panel-inner-wrap' )!;
        const panelCta         = document.getElementById( 'panel-cta' )!;

        mockElementLayout( accordionRoot, { left : 0, top : 0, width : 900, height : 600 });
        mockElementLayout( lazyDrawer, { left : 16, top : 20, width : 300, height : 0 });
        mockElementLayout( lazyWrap, { left : 20, top : 28, width : 280, height : 40 });
        mockElementLayout( lazyLeaf, { left : 24, top : 32, width : 200, height : 22 });
        mockElementLayout( collapsiblePanel, { left : 16, top : 180, width : 300, height : 120 });
        mockElementLayout( panelWrap, { left : 20, top : 192, width : 280, height : 60 });
        mockElementLayout( panelCta, { left : 24, top : 198, width : 120, height : 36 });

        const styleRegistry = new StyleRegistry();
        const scanOptions   = { styleRegistry : styleRegistry };
        const context       = createIncrementalScanContext( accordionRoot, scanOptions );
        scanViewport( accordionRoot, scanOptions, context );

        // Act
        collapsiblePanel.style.height = '0px';
        mockElementLayout( collapsiblePanel, { left : 16, top : 180, width : 300, height : 0 });
        const collapsedSlice = scanDirtySlice( new Set<Element>([ lazyDrawer, collapsiblePanel ]), context, 50 );

        const lazyPendingWhileZero  = context.pendingExpandElements.has( lazyDrawer );
        const panelPendingWhileZero = context.pendingExpandElements.has( collapsiblePanel );

        lazyDrawer.style.height       = '120px';
        collapsiblePanel.style.height = '120px';
        mockElementLayout( lazyDrawer, { left : 16, top : 20, width : 300, height : 120 });
        mockElementLayout( collapsiblePanel, { left : 16, top : 180, width : 300, height : 120 });

        const expandQueue = new Set<Element>([ lazyDrawer, collapsiblePanel ]);

        while( expandQueue.size > 0 )
        {
            scanDirtySlice( expandQueue, context, 50 );
        }

        const lazyDrawerBox = findBoxForElement( Array.from( context.boxById.values()), context.elementById, lazyDrawer );
        const lazyLeafBox   = findBoxForElement( Array.from( context.boxById.values()), context.elementById, lazyLeaf );
        const panelBox      = findBoxForElement( Array.from( context.boxById.values()), context.elementById, collapsiblePanel );
        const panelCtaBox   = findBoxForElement( Array.from( context.boxById.values()), context.elementById, panelCta );

        // Assert
        expect( collapsedSlice.removedIds.length ).toBeGreaterThanOrEqual( 2 );
        expect( lazyPendingWhileZero ).toBe( true );
        expect( panelPendingWhileZero ).toBe( true );
        expect( lazyDrawerBox ).toBeDefined();
        expect( lazyLeafBox ).toBeDefined();
        expect( lazyLeafBox?.parentId ).toBe( lazyDrawerBox?.id );
        expect( panelBox ).toBeDefined();
        expect( panelCtaBox ).toBeDefined();
        expect( panelCtaBox?.parentId ).toBe( panelBox?.id );
    });

    it( 'ceils subpixel DOMRect widths, folds non-interactive inline phrasing children into mixed-text parents, and overlays running CSSTransition targets in sampleElementHoverStyle', () =>
    {
        // Arrange
        document.body.innerHTML = `
            <div id="mix-root">
                <button id="subpixel-btn" style="background-color: rgb(37, 99, 235); color: rgb(255, 255, 255);">
                    Trigger Uncaught Error
                </button>
                <p id="mixed-copy" style="color: rgb(148, 163, 184);">
                    Click <span id="inline-a">Flush Ring-Buffer Now</span> or <span id="inline-b">Space</span> to play.
                </p>
            </div>
        `;

        const mixRoot    = document.getElementById( 'mix-root' )!;
        const subBtn     = document.getElementById( 'subpixel-btn' )!;
        const mixedCopy  = document.getElementById( 'mixed-copy' )!;
        const strongNode = mixedCopy.querySelector( '#inline-a' )!;
        const codeNode   = mixedCopy.querySelector( '#inline-b' )!;

        mockElementLayout( mixRoot, { left : 0, top : 0, width : 900, height : 600 });
        mockElementLayout( subBtn, {
            left         : 16,
            top          : 20,
            width        : 227.0625,
            height       : 38.125,
            offsetWidth  : 227,
            offsetHeight : 38
        });
        mockElementLayout( mixedCopy, { left : 16, top : 80, width : 520, height : 24 });
        mockElementLayout( strongNode, { left : 56, top : 82, width : 160, height : 18 });
        mockElementLayout( codeNode, { left : 240, top : 82, width : 48, height : 18 });

        ( subBtn as unknown as { getAnimations : () => unknown[] }).getAnimations = () => [
            {
                playState          : 'running',
                transitionProperty : 'background-color',
                effect :
                {
                    getKeyframes : () => [
                        { backgroundColor : 'rgb(37, 99, 235)' },
                        { backgroundColor : 'rgb(29, 78, 216)' }
                    ]
                }
            }
        ];

        const styleRegistry = new StyleRegistry();
        const scanOptions   = { styleRegistry : styleRegistry };
        const context       = createIncrementalScanContext( mixRoot, scanOptions );

        // Act
        const viewport      = scanViewport( mixRoot, scanOptions, context );
        const btnBox        = findBoxForElement( viewport.boxes, viewport.elementById, subBtn )!;
        const copyBox       = findBoxForElement( viewport.boxes, viewport.elementById, mixedCopy )!;
        const strongBox     = findBoxForElement( viewport.boxes, viewport.elementById, strongNode );
        const codeBox       = findBoxForElement( viewport.boxes, viewport.elementById, codeNode );
        strongNode.textContent = 'Flush Immediately';
        const dirtyInline   = scanDirtySlice( new Set<Element>([ strongNode, codeNode ]), context, 20 );
        const hoverStyleId  = sampleElementHoverStyle( subBtn, context );
        const exportedStyle = resolveEffectiveStyleRecord( hoverStyleId, styleRegistry.exportStyles());

        // Assert
        expect( btnBox.w ).toBe( 228 );
        expect( btnBox.h ).toBe( 39 );
        expect( copyBox.text ).toBe( 'Click Flush Ring-Buffer Now or Space to play.' );
        expect( strongBox ).toBeUndefined();
        expect( codeBox ).toBeUndefined();
        expect( dirtyInline.upserts ).toHaveLength( 1 );
        expect( dirtyInline.upserts[ 0 ]?.id ).toBe( copyBox.id );
        expect( dirtyInline.upserts[ 0 ]?.text ).toBe( 'Click Flush Immediately or Space to play.' );
        expect( hoverStyleId ).toBeGreaterThan( 0 );
        expect( exportedStyle?.bg ).toBe( 'rgb(29, 78, 216)' );
    });

    it( 'does not fold maskSelector or ignoreSelector inline children into parent text (masked content never leaks into parent.text)', () =>
    {
        // Arrange
        document.body.innerHTML = `
            <div id="fold-root">
                <p id="secret-copy" style="color: rgb(148, 163, 184);">
                    Card <span class="pii">4111 1111 1111 1111</span> on file <span class="skip-me">tracker</span> thanks
                </p>
            </div>
        `;

        const root   = document.getElementById( 'fold-root' )!;
        const copy   = document.getElementById( 'secret-copy' )!;
        const pii    = copy.querySelector( '.pii' )!;
        const skipEl = copy.querySelector( '.skip-me' )!;

        mockElementLayout( root, { left : 0, top : 0, width : 900, height : 600 });
        mockElementLayout( copy, { left : 16, top : 20, width : 500, height : 24 });
        mockElementLayout( pii, { left : 60, top : 22, width : 160, height : 18 });
        mockElementLayout( skipEl, { left : 300, top : 22, width : 60, height : 18 });

        const scanOptions =
        {
            styleRegistry  : new StyleRegistry(),
            maskSelector   : '.pii',
            ignoreSelector : '.skip-me'
        };

        // Act
        const viewport = scanViewport( root, scanOptions );
        const copyBox  = findBoxForElement( viewport.boxes, viewport.elementById, copy )!;
        const piiBox   = findBoxForElement( viewport.boxes, viewport.elementById, pii );
        const skipBox  = findBoxForElement( viewport.boxes, viewport.elementById, skipEl );
        const direct   = scannerModule.getDirectText( copy, scanOptions );

        // Assert
        expect( copyBox.text ).toBe( 'Card \uFFFC on file thanks' );
        expect( copyBox.text ).not.toContain( '4111' );
        expect( copyBox.text ).not.toContain( 'tracker' );
        expect( direct ).toBe( 'Card \uFFFC on file thanks' );
        expect( piiBox?.text ).toBe( maskText( '4111 1111 1111 1111' ));
        expect( piiBox?.inline ).toBe( true );
        expect( skipBox ).toBeUndefined();
    });

    it( 'maps br to a newline when folding inline phrasing children into parent text', () =>
    {
        // Arrange
        document.body.innerHTML = `
            <div id="br-root">
                <p id="br-copy" style="color: rgb(148, 163, 184);">Line one<br>Line two <span id="br-inline">tail</span></p>
            </div>
        `;

        const root = document.getElementById( 'br-root' )!;
        const copy = document.getElementById( 'br-copy' )!;
        const span = document.getElementById( 'br-inline' )!;

        mockElementLayout( root, { left : 0, top : 0, width : 900, height : 600 });
        mockElementLayout( copy, { left : 16, top : 20, width : 400, height : 48 });
        mockElementLayout( span, { left : 100, top : 44, width : 30, height : 18 });

        // Act
        const viewport = scanViewport( root, { styleRegistry : new StyleRegistry() });
        const copyBox  = findBoxForElement( viewport.boxes, viewport.elementById, copy )!;

        // Assert
        expect( copyBox.text ).toBe( 'Line one\nLine two tail' );
    });

    it( 'retains an inline span whose color differs from its parent as a separate box instead of folding it', () =>
    {
        // Arrange
        document.body.innerHTML = `
            <div id="style-root">
                <p id="style-copy" style="color: rgb(148, 163, 184);">Status: <span id="style-red" style="color: rgb(220, 38, 38);">failed</span> twice <span id="style-plain">ok</span></p>
            </div>
        `;

        const root  = document.getElementById( 'style-root' )!;
        const copy  = document.getElementById( 'style-copy' )!;
        const red   = document.getElementById( 'style-red' )!;
        const plain = document.getElementById( 'style-plain' )!;

        mockElementLayout( root, { left : 0, top : 0, width : 900, height : 600 });
        mockElementLayout( copy, { left : 16, top : 20, width : 400, height : 24 });
        mockElementLayout( red, { left : 70, top : 22, width : 40, height : 18 });
        mockElementLayout( plain, { left : 160, top : 22, width : 20, height : 18 });

        // Act
        const viewport = scanViewport( root, { styleRegistry : new StyleRegistry() });
        const copyBox  = findBoxForElement( viewport.boxes, viewport.elementById, copy )!;
        const redBox   = findBoxForElement( viewport.boxes, viewport.elementById, red );
        const plainBox = findBoxForElement( viewport.boxes, viewport.elementById, plain );

        // Assert
        expect( redBox ).toBeDefined();
        expect( redBox?.text ).toBe( 'failed' );
        expect( redBox?.parentId ).toBe( copyBox.id );
        expect( redBox?.inline ).toBe( true );
        expect( copyBox.text ).not.toContain( 'failed' );
        expect( copyBox.text ).toBe( 'Status: \uFFFC twice ok' );
        expect( plainBox ).toBeUndefined();
    });

    it( 'does not mark position: sticky elements as fixed and projects them in normal flow with scroll offsets', () =>
    {
        // Arrange
        Object.defineProperty( window, 'scrollY', { value : 100, configurable : true });
        document.body.innerHTML = `
            <div id="sticky-root">
                <div id="sticky-bar" style="position: sticky; top: 0px; background-color: rgb(15, 23, 42);">Sticky</div>
            </div>
        `;

        const root   = document.getElementById( 'sticky-root' )!;
        const sticky = document.getElementById( 'sticky-bar' )!;

        mockElementLayout( root, { left : 0, top : 0, width : 900, height : 600 });
        mockElementLayout( sticky, { left : 10, top : 5, width : 300, height : 40 });

        // Act
        const viewport  = scanViewport( root, { styleRegistry : new StyleRegistry(), scrollY : 100 });
        const stickyBox = findBoxForElement( viewport.boxes, viewport.elementById, sticky )!;
        const compat    = buildVisualBox( sticky, 901, 0, 0, 100, new StyleRegistry(), false )!;

        // Assert
        expect( stickyBox ).toBeDefined();
        expect( stickyBox.fixed ).toBeUndefined();
        expect( stickyBox.y ).toBe( 5 + 100 );
        expect( compat.fixed ).toBeUndefined();
    });

    it( 'keeps box.fixed and viewport coordinates for a position: fixed element nested inside a retained wrapper', () =>
    {
        // Arrange
        Object.defineProperty( window, 'scrollY', { value : 200, configurable : true });
        document.body.innerHTML = `
            <div id="fx-root">
                <div id="fx-wrap" style="background-color: rgb(30, 41, 59); position: relative;">
                    <div id="fx-banner" style="position: fixed; background-color: rgb(220, 38, 38);">Cookie banner</div>
                    <div id="fx-static" style="background-color: rgb(37, 99, 235);">Static</div>
                </div>
            </div>
        `;

        const root   = document.getElementById( 'fx-root' )!;
        const wrap   = document.getElementById( 'fx-wrap' )!;
        const banner = document.getElementById( 'fx-banner' )!;
        const stat   = document.getElementById( 'fx-static' )!;

        mockElementLayout( root, { left : 0, top : 0, width : 900, height : 600 });
        mockElementLayout( wrap, { left : 40, top : 60, width : 500, height : 300 });
        mockElementLayout( banner, { left : 0, top : 700, width : 1280, height : 80 });
        mockElementLayout( stat, { left : 50, top : 80, width : 100, height : 30 });

        // Act
        const viewport  = scanViewport( root, { styleRegistry : new StyleRegistry(), scrollY : 200 });
        const wrapBox   = findBoxForElement( viewport.boxes, viewport.elementById, wrap )!;
        const bannerBox = findBoxForElement( viewport.boxes, viewport.elementById, banner )!;
        const staticBox = findBoxForElement( viewport.boxes, viewport.elementById, stat )!;

        // Assert
        expect( wrapBox ).toBeDefined();
        expect( bannerBox.fixed ).toBe( true );
        expect( bannerBox.parentId ).toBeUndefined();
        expect( bannerBox.x ).toBe( 0 );
        expect( bannerBox.y ).toBe( 700 );
        expect( staticBox.fixed ).toBeUndefined();
        expect( staticBox.parentId ).toBe( wrapBox.id );
    });

    it( 'captures expanded visual style props (fontStyle, textShadow, filter, mixBlendMode, clipPath, background layers) in extractVisualStyle', () =>
    {
        // Arrange
        document.body.innerHTML = `
            <div id="vs-el" style="font-style: italic; text-shadow: 0 1px 2px rgb(0, 0, 0); filter: blur(2px); mix-blend-mode: multiply; clip-path: inset(0px); background-image: linear-gradient(red, blue); background-size: cover; background-repeat: no-repeat; background-position: center center;">Styled</div>
        `;

        const el = document.getElementById( 'vs-el' )!;

        // Act
        const record = extractVisualStyle( el, window.getComputedStyle( el ), true );

        // Assert
        expect( record.fontStyle ).toBe( 'italic' );
        expect( record.textShadow ).toContain( 'rgb(0, 0, 0)' );
        expect( record.filter ).toBe( 'blur(2px)' );
        expect( record.mixBlendMode ).toBe( 'multiply' );
        expect( record.clipPath ).toContain( 'inset' );
        expect( record.backgroundSize ).toBe( 'cover' );
        expect( record.backgroundRepeat ).toBe( 'no-repeat' );
    });

    it( 'preserves adopted typography on non-text containers during scanDirtySlice and sampleElementHoverStyle without overwriting child text fontWeight', () =>
    {
        // Arrange
        document.body.innerHTML = `
            <div id="tile-root" style="font-weight: 400; color: rgb(226, 232, 240);">
                <p id="lead-copy" style="font-weight: 400; color: rgb(148, 163, 184);">Hover across the cards below.</p>
                <p id="sub-copy" style="font-weight: 400; color: rgb(148, 163, 184);">Transitions and descendant badges stay crisp.</p>
                <div id="hover-tile" style="background-color: rgba(15, 23, 42, 0.72); border: 1px solid rgba(148, 163, 184, 0.2);">
                    <div id="tile-title" style="font-weight: 700; font-size: 13px; color: rgb(248, 250, 252);">Card 01 — Subtle Lift</div>
                    <div id="tile-copy" style="font-weight: 400; font-size: 12px; color: rgb(148, 163, 184);">Descendant copy row</div>
                    <div id="tile-badge" style="font-weight: 700; font-size: 10px; background-color: rgba(56, 189, 248, 0.14); color: rgb(125, 211, 252);">HOVER READY</div>
                </div>
            </div>
        `;

        const tileRoot  = document.getElementById( 'tile-root' )!;
        const leadCopy  = document.getElementById( 'lead-copy' )!;
        const subCopy   = document.getElementById( 'sub-copy' )!;
        const hoverTile = document.getElementById( 'hover-tile' )!;
        const tileTitle = document.getElementById( 'tile-title' )!;
        const tileCopy  = document.getElementById( 'tile-copy' )!;
        const tileBadge = document.getElementById( 'tile-badge' )!;

        mockElementLayout( tileRoot, { left : 0, top : 0, width : 500, height : 260 });
        mockElementLayout( leadCopy, { left : 12, top : 8, width : 400, height : 18 });
        mockElementLayout( subCopy, { left : 12, top : 30, width : 400, height : 18 });
        mockElementLayout( hoverTile, { left : 12, top : 60, width : 220, height : 120 });
        mockElementLayout( tileTitle, { left : 24, top : 72, width : 180, height : 18 });
        mockElementLayout( tileCopy, { left : 24, top : 96, width : 180, height : 18 });
        mockElementLayout( tileBadge, { left : 24, top : 124, width : 90, height : 20 });

        const styleRegistry = new StyleRegistry();
        const scanOptions   = { styleRegistry : styleRegistry };
        const context       = createIncrementalScanContext( tileRoot, scanOptions );

        // Act
        scanViewport( tileRoot, scanOptions, context );
        hoverTile.style.backgroundColor = 'rgba(30, 41, 59, 0.95)';
        const tileHoverStyleId = sampleElementHoverStyle( hoverTile, context );
        const dirtySlice       = scanDirtySlice( new Set<Element>([ hoverTile ]), context, 20 );
        const exportedStyles   = styleRegistry.exportStyles();
        const tileHoverStyle   = resolveEffectiveStyleRecord( tileHoverStyleId, exportedStyles );
        const tileDirtyStyle   = resolveEffectiveStyleRecord( dirtySlice.upserts[ 0 ]?.styleId, exportedStyles );

        // Assert
        expect( tileHoverStyle?.fontWeight ).toBe( '700' );
        expect( tileHoverStyle?.bg ).toBe( 'rgba(30, 41, 59, 0.95)' );
        expect( tileDirtyStyle?.fontWeight ).toBe( '700' );
    });

    it( 'preserves button typography across snapshot, hover sampling, and text mutations inside an adopted-font container', () =>
    {
        // Arrange
        document.body.innerHTML = `
            <div id="card" style="background-color: rgb(17, 24, 39); padding: 20px; font-size: 13px;">
                <p id="card-desc" style="font-size: 13px; color: rgb(148, 163, 184);">Card Description</p>
                <button id="toggle-btn" style="padding: 9px 14px; font-size: 13px; font-weight: 600; font-family: sans-serif; background-color: rgb(51, 68, 85); color: rgb(248, 250, 252);">▶ Start Motion Loop</button>
            </div>
        `;

        const card   = document.getElementById( 'card' )!;
        const desc   = document.getElementById( 'card-desc' )!;
        const button = document.getElementById( 'toggle-btn' )!;

        mockElementLayout( card, { left : 0, top : 0, width : 400, height : 200 });
        mockElementLayout( desc, { left : 20, top : 20, width : 360, height : 20 });
        mockElementLayout( button, { left : 20, top : 60, width : 160, height : 38 });

        const styleRegistry = new StyleRegistry();
        const scanOptions   = { styleRegistry : styleRegistry };
        const context       = createIncrementalScanContext( card, scanOptions );

        // Act
        const snapshotResult = scanViewport( card, scanOptions, context );
        const initialBox     = snapshotResult.boxes.find(( b ) => b.tag === 'button' )!;
        const initialStyle   = styleRegistry.getStyle( initialBox.styleId )!;

        button.style.backgroundColor = 'rgb(29, 78, 216)';
        const hoverStyleId           = sampleElementHoverStyle( button, context );
        const hoverStyle             = styleRegistry.getStyle( hoverStyleId )!;
        button.style.backgroundColor = 'rgb(51, 68, 85)';

        button.textContent           = '⏹ Stop Motion Loop';
        const dirtySlice             = scanDirtySlice( new Set<Element>([ button ]), context, 20 );
        const mutatedBox             = dirtySlice.upserts.find(( b ) => b.id === initialBox.id )!;
        const mutatedStyle           = styleRegistry.getStyle( mutatedBox.styleId )!;

        // Assert
        expect( initialStyle.fontSize ).toBe( '13px' );
        expect( initialStyle.fontWeight ).toBe( '600' );
        expect( initialStyle.fontFamily ).toBe( 'sans-serif' );

        expect( hoverStyle.fontSize ).toBe( '13px' );
        expect( hoverStyle.fontWeight ).toBe( '600' );
        expect( hoverStyle.fontFamily ).toBe( 'sans-serif' );
        expect( hoverStyle.bg ).toBe( 'rgb(29, 78, 216)' );

        expect( mutatedBox.styleId ).toBe( initialBox.styleId );
        expect( mutatedStyle.fontSize ).toBe( '13px' );
        expect( mutatedStyle.fontWeight ).toBe( '600' );
        expect( mutatedStyle.fontFamily ).toBe( 'sans-serif' );
    });

    describe( 'pseudo-element synthetic boxes (::before / ::after / ::marker)', () =>
    {
        const PSEUDO_BASE: Record<string, string> =
        {
            content         : 'none',
            display         : 'inline',
            visibility      : 'visible',
            opacity         : '1',
            position        : 'static',
            color           : 'rgb(10, 20, 30)',
            backgroundColor : 'rgba(0, 0, 0, 0)',
            fontSize        : '16px'
        };

        function pseudoStyle( props: Record<string, string> ): CSSStyleDeclaration
        {
            return { ...PSEUDO_BASE, ...props, getPropertyValue : () => '' } as unknown as CSSStyleDeclaration;
        }

        const realGetComputedStyle = window.getComputedStyle.bind( window );

        function mockPseudoStyles( table: Map<string, CSSStyleDeclaration> ): ReturnType<typeof vi.spyOn>
        {
            return vi.spyOn( window, 'getComputedStyle' ).mockImplementation(( el: Element, pseudo?: string | null ) =>
                ( pseudo ? ( table.get( `${el.id}${pseudo}` ) ?? pseudoStyle({})) : realGetComputedStyle( el )));
        }

        function mountHost( extraRule = '' ): [ HTMLElement, HTMLElement ]
        {
            document.head.innerHTML = `<style>#host::before{content:"x"}#host::after{content:"y"}${extraRule}</style>`;
            document.body.innerHTML = '<div id="root"><div id="host" style="background-color: rgb(15, 23, 42); padding: 6px 10px;">Host</div></div>';

            const rootEl = document.getElementById( 'root' )!;
            const hostEl = document.getElementById( 'host' )!;
            mockElementLayout( rootEl, { left : 0, top : 0, width : 400, height : 300 });
            mockElementLayout( hostEl, { left : 20, top : 30, width : 200, height : 60 });

            return [ rootEl, hostEl ];
        }

        it( 'emits ::before text and ::after paint boxes as span children of the host with stable ids and host-relative geometry', () =>
        {
            // Arrange
            const [ rootEl, hostEl ] = mountHost();
            mockPseudoStyles( new Map([
                [ 'host::before', pseudoStyle({ content : '"\\2605 "', width : '12px', height : '14px', marginRight : '4px', color : 'rgb(255, 0, 0)' }) ],
                [
                    'host::after',
                    pseudoStyle({ content : '""', position : 'absolute', right : '4px', top : '2px', width : '8px', height : '8px', backgroundColor : 'rgb(0, 128, 0)' })
                ]
            ]));
            const options = { styleRegistry : new StyleRegistry() };
            const context = createIncrementalScanContext( rootEl, options );

            // Act
            const first    = scanViewport( rootEl, options, context );
            const second   = scanViewport( rootEl, options, context );
            const hostBox  = findBoxForElement( first.boxes, first.elementById, hostEl )!;
            const before   = first.boxes.find(( b ) => b.parentId === hostBox.id && b.text !== undefined )!;
            const after    = first.boxes.find(( b ) => b.parentId === hostBox.id && b.text === undefined )!;
            const styles   = options.styleRegistry.exportStyles();
            const afterIds = second.boxes.filter(( b ) => b.parentId === hostBox.id ).map(( b ) => b.id );

            // Assert
            expect( first.boxes.map(( b ) => b.id )).toEqual([ hostBox.id, before.id, after.id ]);
            expect( first.pseudoIds ).toEqual( new Set([ before.id, after.id ]));
            expect( first.elementById.has( before.id )).toBe( false );
            expect( first.skippedNodes ).toBe( first.totalDomNodes - 1 );
            expect( before.tag ).toBe( 'span' );
            expect( before.placeholderLabel ).toBeUndefined();
            expect( before.text ).toBe( '\u2605' );
            expect([ before.x, before.y, before.w, before.h ]).toEqual([ 10, 6, 12, 14 ]);
            expect( resolveEffectiveStyleRecord( before.styleId, styles ).color ).toBe( 'rgb(255, 0, 0)' );
            expect( after.text ).toBeUndefined();
            expect([ after.x, after.y, after.w, after.h ]).toEqual([ 188, 2, 8, 8 ]);
            expect( resolveEffectiveStyleRecord( after.styleId, styles ).bg ).toBe( 'rgb(0, 128, 0)' );
            expect( first.boxes.map(( b ) => b.order )).toEqual([ 0, 1, 2 ]);
            expect( afterIds ).toEqual([ before.id, after.id ]);
            expect( context.boxById.get( before.id )?.parentId ).toBe( hostBox.id );
        });

        it( 'skips none/normal content, display:none, hidden, and unsized or unpainted pseudo boxes but keeps sized url() content without text', () =>
        {
            // Arrange
            const [ rootEl, hostEl ] = mountHost();
            mockPseudoStyles( new Map([
                [ 'host::before', pseudoStyle({ content : 'normal', width : '10px', height : '10px', backgroundColor : 'red' }) ],
                [ 'host::after', pseudoStyle({ content : '""', display : 'block', clear : 'both' }) ]
            ]));
            const options = { styleRegistry : new StyleRegistry() };
            const context = createIncrementalScanContext( rootEl, options );

            // Act
            const clearfix = scanViewport( rootEl, options, context );
            const hostId   = findBoxForElement( clearfix.boxes, clearfix.elementById, hostEl )!.id;

            mockPseudoStyles( new Map([
                [ 'host::before', pseudoStyle({ content : '"x"', display : 'none', width : '10px', height : '10px' }) ],
                [ 'host::after', pseudoStyle({ content : 'url(icon.svg)', width : '16px', height : '16px' }) ]
            ]));
            const iconScan = scanViewport( rootEl, options, context );
            const icon     = iconScan.boxes.find(( b ) => b.parentId === hostId )!;

            mockPseudoStyles( new Map([
                [ 'host::before', pseudoStyle({ content : '"x"', visibility : 'hidden' }) ],
                [ 'host::after', pseudoStyle({ content : '"y"', opacity : '0' }) ]
            ]));
            const hiddenScan = scanViewport( rootEl, options, context );

            // Assert
            expect( clearfix.boxes ).toHaveLength( 1 );
            expect( iconScan.boxes ).toHaveLength( 2 );
            expect( icon.text ).toBeUndefined();
            expect([ icon.w, icon.h ]).toEqual([ 16, 16 ]);
            expect( hiddenScan.boxes ).toHaveLength( 1 );
        });

        it( 'reads ::marker only for li and summary hosts, masks generated text, and never calls pseudo styles without pseudo rules', () =>
        {
            // Arrange
            document.head.innerHTML = '<style>li::marker{content:"#"}</style>';
            document.body.innerHTML = `
                <div id="root">
                    <ul id="list" style="background-color: rgb(1, 2, 3);">
                        <li id="item" style="background-color: rgb(4, 5, 6);">One</li>
                    </ul>
                </div>
            `;
            const rootEl = document.getElementById( 'root' )!;
            const listEl = document.getElementById( 'list' )!;
            const itemEl = document.getElementById( 'item' )!;
            mockElementLayout( rootEl, { left : 0, top : 0, width : 300, height : 200 });
            mockElementLayout( listEl, { left : 0, top : 0, width : 300, height : 100 });
            mockElementLayout( itemEl, { left : 20, top : 10, width : 260, height : 20 });
            const spy = mockPseudoStyles( new Map([
                [ 'item::marker', pseudoStyle({ content : '"7."', width : '14px', height : '16px' }) ],
                [ 'list::marker', pseudoStyle({ content : '"x"', width : '14px', height : '16px' }) ]
            ]));
            const options = { styleRegistry : new StyleRegistry(), maskSelector : '#item' };
            const context = createIncrementalScanContext( rootEl, options );

            // Act
            const scanned = scanViewport( rootEl, options, context );
            const markers = ( spy.mock.calls as unknown[][]).filter(( call ) => call[ 1 ] === '::marker' ).map(( call ) => ( call[ 0 ] as Element ).id );
            const itemBox = findBoxForElement( scanned.boxes, scanned.elementById, itemEl )!;
            const marker  = scanned.boxes.find(( b ) => b.parentId === itemBox.id )!;

            document.head.innerHTML = '<style>.nothing{color:red}</style>';
            spy.mockClear();
            const plain = scanViewport( rootEl, options, createIncrementalScanContext( rootEl, options ));

            // Assert
            expect( markers ).toEqual([ 'item' ]);
            expect( scanned.pseudoIds.size ).toBe( 1 );
            expect( marker.text ).toBe( '••••••••' );
            expect( marker.x ).toBe( -14 );
            expect(( spy.mock.calls as unknown[][]).filter(( call ) => call[ 1 ] !== undefined )).toHaveLength( 0 );
            expect( plain.pseudoIds.size ).toBe( 0 );
        });

        it( 'rebuilds, updates, and removes pseudo boxes when the host is rescanned, unretained, or hidden', () =>
        {
            // Arrange
            const [ rootEl, hostEl ] = mountHost();
            const table              = new Map<string, CSSStyleDeclaration>([
                [ 'host::before', pseudoStyle({ content : '"a"', width : '8px', height : '8px' }) ]
            ]);
            mockPseudoStyles( table );
            const options = { styleRegistry : new StyleRegistry() };
            const context = createIncrementalScanContext( rootEl, options );
            const full    = scanViewport( rootEl, options, context );
            const hostId  = findBoxForElement( full.boxes, full.elementById, hostEl )!.id;
            const pseudoId = full.boxes.find(( b ) => b.parentId === hostId )!.id;

            // Act
            table.set( 'host::before', pseudoStyle({ content : '"b"', width : '9px', height : '8px' }));
            table.set( 'host::after', pseudoStyle({ content : '"c"', width : '9px', height : '8px' }));
            const updated   = scanDirtySlice( new Set<Element>([ hostEl ]), context );
            const afterBox  = updated.upserts.find(( b ) => b.text === 'c' )!;
            const beforeBox = updated.upserts.find(( b ) => b.id === pseudoId )!;

            table.set( 'host::before', pseudoStyle({ content : 'none' }));
            const dropped    = scanDirtySlice( new Set<Element>([ hostEl ]), context );
            const droppedHas = context.boxById.has( pseudoId );

            hostEl.style.display = 'none';
            const hidden    = scanDirtySlice( new Set<Element>([ hostEl ]), context );
            const hiddenHas = context.boxById.has( afterBox.id ) || context.boxById.has( pseudoId );

            hostEl.style.display = 'block';
            table.set( 'host::before', pseudoStyle({ content : '"b"', width : '9px', height : '8px' }));
            const shown = scanDirtySlice( new Set<Element>([ hostEl ]), context );

            hostEl.style.backgroundColor = 'transparent';
            hostEl.style.padding         = '0';
            hostEl.textContent           = '';
            const unretained    = scanDirtySlice( new Set<Element>([ hostEl ]), context );
            const unretainedHas = context.boxById.has( afterBox.id ) || context.boxById.has( pseudoId ) || context.boxById.has( hostId );

            // Assert
            expect( beforeBox.text ).toBe( 'b' );
            expect( beforeBox.w ).toBe( 9 );
            expect( beforeBox.order ).toBeLessThan( afterBox.order );
            expect( afterBox.parentId ).toBe( hostId );
            expect( dropped.removedIds ).toEqual([ pseudoId ]);
            expect( droppedHas ).toBe( false );
            expect( hidden.removedIds ).toEqual( expect.arrayContaining([ hostId, afterBox.id ]));
            expect( hiddenHas ).toBe( false );
            expect( shown.upserts.map(( b ) => b.id )).toEqual( expect.arrayContaining([ hostId, pseudoId, afterBox.id ]));
            expect( unretained.removedIds ).toEqual( expect.arrayContaining([ hostId, pseudoId, afterBox.id ]));
            expect( unretainedHas ).toBe( false );
        });

        it( 'allocates pseudo ids through options.allocPseudoId and getNodeId fallback without colliding with element ids', () =>
        {
            // Arrange
            const [ rootEl, hostEl ] = mountHost();
            mockPseudoStyles( new Map([
                [ 'host::before', pseudoStyle({ content : '"a"' }) ],
                [ 'host::after', pseudoStyle({ content : '"b"' }) ]
            ]));
            let next      = 100;
            const alloc   = vi.fn(( _hostId: number, _which: string ) => next++ );
            const optsA   = { styleRegistry : new StyleRegistry(), allocPseudoId : alloc };
            let nodeId    = 500;
            const idOf    = new WeakMap<Node, number>();
            const optsB   = { styleRegistry : new StyleRegistry(), getNodeId : ( n: Node ) => idOf.get( n ) ?? ( idOf.set( n, ++nodeId ), nodeId ) };

            // Act
            const withAlloc = scanViewport( rootEl, optsA, createIncrementalScanContext( rootEl, optsA ));
            const withNode  = scanViewport( rootEl, optsB, createIncrementalScanContext( rootEl, optsB ));
            const ctxLocal  = createIncrementalScanContext( rootEl, { styleRegistry : new StyleRegistry() });
            const local     = scanViewport( rootEl, { styleRegistry : new StyleRegistry() }, ctxLocal );
            const hostLocal = findBoxForElement( local.boxes, local.elementById, hostEl )!;

            // Assert
            expect( alloc.mock.calls.map(( c ) => c[ 1 ])).toEqual([ 'before', 'after' ]);
            expect( withAlloc.boxes.map(( b ) => b.id ).slice( 1 )).toEqual([ 100, 101 ]);
            expect( withNode.boxes.slice( 1 ).every(( b ) => b.id > 500 )).toBe( true );
            expect( new Set( local.boxes.map(( b ) => b.id )).size ).toBe( 3 );
            expect( getPseudoBoxIds( ctxLocal, hostLocal.id )).toHaveLength( 2 );
        });

        it( 'does not enable per-element pseudo reads for pseudo selectors that never set content (box-sizing resets, content:none)', () =>
        {
            // Arrange
            document.head.innerHTML = '<style>*, ::before, ::after { box-sizing: border-box } .x::after { color: red; content: none }</style>';
            document.body.innerHTML = '<div id="root"><div id="host" style="background-color: rgb(15, 23, 42);">Host</div></div>';
            const rootEl = document.getElementById( 'root' )!;
            mockElementLayout( rootEl, { left : 0, top : 0, width : 400, height : 300 });
            mockElementLayout( document.getElementById( 'host' )!, { left : 20, top : 30, width : 200, height : 60 });
            const spy         = mockPseudoStyles( new Map([[ 'host::before', pseudoStyle({ content : '"a"', width : '8px', height : '8px' }) ]]));
            const options     = { styleRegistry : new StyleRegistry() };
            const pseudoReads = (): number => ( spy.mock.calls as unknown[][]).filter(( call ) => call[ 1 ] !== undefined ).length;

            // Act
            const reset      = scanViewport( rootEl, options );
            const resetReads = pseudoReads();
            document.head.insertAdjacentHTML( 'beforeend', '<style>.x::before { content: "a" }</style>' );
            const generated  = scanViewport( rootEl, options );

            // Assert
            expect( resetReads ).toBe( 0 );
            expect( reset.pseudoIds.size ).toBe( 0 );
            expect( pseudoReads()).toBeGreaterThan( 0 );
            expect( generated.pseudoIds.size ).toBe( 1 );
        });
    });

    describe( 'visibility:hidden ancestors keep visible descendants discoverable', () =>
    {
        it( 'retains a fixed unretained container whose only paint lives under a visibility:hidden child', () =>
        {
            // Arrange
            document.body.innerHTML = `
                <div id="root">
                    <div id="fixed-wrap" style="position: fixed; top: 0; left: 0;">
                        <div id="hidden-mid" style="visibility: hidden;">
                            <div id="visible-kid" style="visibility: visible; background-color: rgb(30, 41, 59);">Kid</div>
                        </div>
                    </div>
                </div>
            `;
            const rootEl = document.getElementById( 'root' )!;
            const wrapEl = document.getElementById( 'fixed-wrap' )!;
            const midEl  = document.getElementById( 'hidden-mid' )!;
            const kidEl  = document.getElementById( 'visible-kid' )!;
            mockElementLayout( rootEl, { left : 0, top : 0, width : 400, height : 300 });
            mockElementLayout( wrapEl, { left : 0, top : 0, width : 200, height : 80 });
            mockElementLayout( midEl, { left : 0, top : 0, width : 200, height : 80 });
            mockElementLayout( kidEl, { left : 10, top : 10, width : 100, height : 30 });
            const options = { styleRegistry : new StyleRegistry() };
            const context = createIncrementalScanContext( rootEl, options );

            // Act
            const slice = scanDirtySlice( new Set<Element>([ wrapEl ]), context, 1000 );
            const wrapId = context.idByElement.get( wrapEl )!;
            const kidId  = context.idByElement.get( kidEl )!;

            // Assert
            expect( slice.upserts.map(( b ) => b.id )).toEqual( expect.arrayContaining([ wrapId, kidId ]));
            expect( context.boxById.get( kidId )?.parentId ).toBe( wrapId );
        });

        it( 'adopts retained visible descendants through a visibility:hidden intermediate when an ancestor becomes retained', () =>
        {
            // Arrange
            document.body.innerHTML = `
                <div id="root">
                    <div id="wrap">
                        <div id="hidden-mid" style="visibility: hidden;">
                            <div id="visible-kid" style="visibility: visible; background-color: rgb(30, 41, 59);">Kid</div>
                        </div>
                    </div>
                </div>
            `;
            const rootEl = document.getElementById( 'root' )!;
            const wrapEl = document.getElementById( 'wrap' )!;
            const midEl  = document.getElementById( 'hidden-mid' )!;
            const kidEl  = document.getElementById( 'visible-kid' )!;
            mockElementLayout( rootEl, { left : 0, top : 0, width : 400, height : 300 });
            mockElementLayout( wrapEl, { left : 0, top : 0, width : 200, height : 80 });
            mockElementLayout( midEl, { left : 0, top : 0, width : 200, height : 80 });
            mockElementLayout( kidEl, { left : 10, top : 10, width : 100, height : 30 });
            const options = { styleRegistry : new StyleRegistry() };
            const context = createIncrementalScanContext( rootEl, options );
            const full    = scanViewport( rootEl, options, context );
            const kidId   = findBoxForElement( full.boxes, full.elementById, kidEl )!.id;

            // Act
            wrapEl.style.backgroundColor = 'rgb(15, 23, 42)';
            let checks = 0;
            const queue = new Set<Element>([ wrapEl ]);
            scanDirtySlice( queue, context, 4, () => ( ++checks > 1 ? 10 : 0 ));
            const wrapId = context.idByElement.get( wrapEl )!;

            // Assert
            expect( full.boxes.find(( b ) => b.id === kidId )?.parentId ).toBeUndefined();
            expect( context.retainedChildIdsByParentId.get( wrapId )?.has( kidId )).toBe( true );
        });

        it( 'orders a new element before a retained descendant that sits under a visibility:hidden ancestor', () =>
        {
            // Arrange
            document.body.innerHTML = `
                <div id="root">
                    <div id="first" style="background-color: rgb(1, 2, 3);">First</div>
                    <div id="wrap">
                        <div id="hidden-mid" style="visibility: hidden;">
                            <div id="visible-kid" style="visibility: visible; background-color: rgb(30, 41, 59);">Kid</div>
                        </div>
                    </div>
                </div>
            `;
            const rootEl  = document.getElementById( 'root' )!;
            const firstEl = document.getElementById( 'first' )!;
            const wrapEl  = document.getElementById( 'wrap' )!;
            const kidEl   = document.getElementById( 'visible-kid' )!;
            mockElementLayout( rootEl, { left : 0, top : 0, width : 400, height : 300 });
            mockElementLayout( firstEl, { left : 0, top : 0, width : 200, height : 20 });
            mockElementLayout( wrapEl, { left : 0, top : 20, width : 200, height : 80 });
            mockElementLayout( document.getElementById( 'hidden-mid' )!, { left : 0, top : 20, width : 200, height : 80 });
            mockElementLayout( kidEl, { left : 10, top : 30, width : 100, height : 30 });
            const options = { styleRegistry : new StyleRegistry() };
            const context = createIncrementalScanContext( rootEl, options );
            const full    = scanViewport( rootEl, options, context );
            const kidBox  = findBoxForElement( full.boxes, full.elementById, kidEl )!;

            const inserted = document.createElement( 'div' );
            inserted.style.backgroundColor = 'rgb(9, 9, 9)';
            rootEl.insertBefore( inserted, wrapEl );
            mockElementLayout( inserted, { left : 0, top : 20, width : 200, height : 10 });

            // Act
            const slice = scanDirtySlice( new Set<Element>([ inserted ]), context, 1000 );
            const box   = slice.upserts.find(( b ) => context.elementById.get( b.id ) === inserted )!;

            // Assert
            expect( box.order ).toBeGreaterThan( findBoxForElement( full.boxes, full.elementById, firstEl )!.order );
            expect( box.order ).toBeLessThan( kidBox.order );
        });
    });

    describe( 'root-level fixed descendants, scaled ancestors, offscreen clips, and style-read budgets', () =>
    {
        const byId = ( id: string ): HTMLElement => document.getElementById( id )!;
        const geo  = ( b?: VisualBox ): number[] | undefined => b && [ b.x, b.y, b.w, b.h ];

        it( 'removes a root-level fixed overlay together with its display:none, detached, or unretained-wrapper ancestor subtree', () =>
        {
            // Arrange
            document.body.innerHTML = `
                <div id="root">
                    <div id="dropdown" style="background-color: rgb(255, 255, 255);">Menu
                        <div id="overlay" style="position: fixed; inset: 0px; background-color: rgba(0, 0, 0, 0.4);"></div>
                    </div>
                    <div id="card" style="background-color: rgb(1, 2, 3);">
                        <div id="plain">
                            <div id="scrim" style="position: fixed; inset: 0px; background-color: rgba(0, 0, 0, 0.2);"></div>
                        </div>
                    </div>
                </div>
            `;
            const dropdown = byId( 'dropdown' );
            mockElementLayout( byId( 'root' ), { left : 0, top : 0, width : 1280, height : 800 });
            mockElementLayout( dropdown, { left : 100, top : 100, width : 200, height : 300 });
            mockElementLayout( byId( 'overlay' ), { left : 0, top : 0, width : 1280, height : 800 });
            mockElementLayout( byId( 'card' ), { left : 400, top : 100, width : 300, height : 200 });
            mockElementLayout( byId( 'plain' ), { left : 400, top : 100, width : 300, height : 200 });
            mockElementLayout( byId( 'scrim' ), { left : 0, top : 0, width : 1280, height : 800 });
            const options   = { styleRegistry : new StyleRegistry() };
            const context   = createIncrementalScanContext( byId( 'root' ), options );
            const full      = scanViewport( byId( 'root' ), options, context );
            const overlayId = findBoxForElement( full.boxes, full.elementById, byId( 'overlay' ))!.id;
            const scrimId   = findBoxForElement( full.boxes, full.elementById, byId( 'scrim' ))!.id;
            const slice     = ( el: Element ): ReturnType<typeof scanDirtySlice> => scanDirtySlice( new Set<Element>([ el ]), context, 1000 );

            // Act
            dropdown.style.display = 'none';
            const hidden = slice( dropdown );
            dropdown.style.display = 'block';
            const shown = slice( dropdown );
            dropdown.remove();
            const detached = slice( dropdown );
            byId( 'plain' ).style.display = 'none';
            const wrapperHidden = slice( byId( 'plain' ));

            // Assert
            expect( full.boxes.find(( b ) => b.id === overlayId )?.fixed ).toBe( true );
            expect( hidden.removedIds ).toContain( overlayId );
            expect( shown.upserts.map(( b ) => b.id )).toContain( overlayId );
            expect( detached.removedIds ).toContain( overlayId );
            expect( context.boxById.has( overlayId )).toBe( false );
            expect( wrapperHidden.removedIds ).toContain( scrimId );
            expect( context.boxById.has( scrimId )).toBe( false );
        });

        it( 'records descendants of a scaled ancestor in its unscaled local space across scanViewport, scanDirtySlice, and projectUntransformedBoxGeometry', () =>
        {
            // Arrange
            document.body.innerHTML = `
                <div id="root">
                    <div id="thumb" style="transform: scale(0.25); transform-origin: 0px 0px; background-color: rgb(255, 255, 255);">
                        <div id="slide" style="background-color: rgb(240, 240, 240);">
                            <h1 id="title" style="color: rgb(15, 23, 42);">Quarterly review</h1>
                        </div>
                    </div>
                </div>
            `;
            const [ root, thumb, slide, title ] = [ 'root', 'thumb', 'slide', 'title' ].map( byId ) as [ HTMLElement, HTMLElement, HTMLElement, HTMLElement ];
            mockElementLayout( root, { left : 0, top : 0, width : 1280, height : 800 });
            mockElementLayout( thumb, { left : 100, top : 50, width : 100, height : 50, offsetWidth : 400, offsetHeight : 200 });
            mockElementLayout( slide, { left : 105, top : 60, width : 50, height : 10, offsetWidth : 200, offsetHeight : 40 });
            mockElementLayout( title, { left : 107, top : 61, width : 40, height : 5, offsetWidth : 160, offsetHeight : 20 });
            const options = { styleRegistry : new StyleRegistry() };
            const context = createIncrementalScanContext( root, options );

            // Act
            const full      = scanViewport( root, options, context );
            const thumbBox  = findBoxForElement( full.boxes, full.elementById, thumb )!;
            const slideBox  = findBoxForElement( full.boxes, full.elementById, slide )!;
            const titleBox  = findBoxForElement( full.boxes, full.elementById, title )!;
            const dirty     = scanDirtySlice( new Set<Element>([ slide, title ]), context, 1000 );
            const projected = projectUntransformedBoxGeometry(
                title,
                window.getComputedStyle( title ),
                { parentId : slideBox.id },
                { x : 0, y : 0, w : 0, h : 0 },
                slide
            );
            const geoOf = ( b: VisualBox ): number[] | undefined => geo( context.boxById.get( b.id ));

            thumb.style.visibility = 'hidden';
            slide.style.visibility = 'visible';
            scanDirtySlice( new Set<Element>([ thumb ]), context, 1000 );
            const [ slideAtRoot, titleAtRoot ] = [ geoOf( slideBox ), geoOf( titleBox ) ];
            thumb.style.visibility = '';
            slide.style.visibility = '';
            scanDirtySlice( new Set<Element>([ thumb ]), context, 1000 );

            // Assert
            expect( slideAtRoot ).toEqual([ 105, 60, 50, 10 ]);
            expect( titleAtRoot ).toEqual([ 2, 1, 40, 5 ]);
            expect( geoOf( slideBox )).toEqual([ 20, 40, 200, 40 ]);
            expect( geoOf( titleBox )).toEqual([ 8, 4, 160, 20 ]);
            expect( geo( thumbBox )).toEqual([ 100, 50, 400, 200 ]);
            expect( slideBox.parentId ).toBe( thumbBox.id );
            expect( titleBox.parentId ).toBe( slideBox.id );
            expect( geo( slideBox )).toEqual([ 20, 40, 200, 40 ]);
            expect( geo( titleBox )).toEqual([ 8, 4, 160, 20 ]);
            expect( geo( dirty.upserts.find(( b ) => b.id === slideBox.id ))).toEqual([ 20, 40, 200, 40 ]);
            expect( geo( dirty.upserts.find(( b ) => b.id === titleBox.id ))).toEqual([ 8, 4, 160, 20 ]);
            expect( projected ).toEqual({ x : 8, y : 4, w : 160, h : 20 });
        });

        it( 'captures an on-screen fixed descendant of an offscreen overflow:hidden container in scanViewport and scanDirtySlice with a capped probe walk', () =>
        {
            // Arrange
            const filler = Array.from({ length : 200 }, ( _, i ) => `<div class="filler">Link ${i}</div>` ).join( '' );
            document.body.innerHTML = `
                <div id="root">
                    <main id="main" style="background-color: rgb(250, 250, 250);">Content</main>
                    <section id="gallery" style="overflow: hidden;">${filler}</section>
                    <footer id="footer" class="overflow-hidden" style="overflow: hidden; background-color: rgb(15, 23, 42);">
                        <p id="copy">Copyright</p>
                        <button id="chat" style="position: fixed; bottom: 16px; right: 16px; background-color: rgb(37, 99, 235);">Chat</button>
                    </footer>
                </div>
            `;
            const fillers = Array.from( document.querySelectorAll( '.filler' ));
            mockElementLayout( byId( 'root' ), { left : 0, top : 0, width : 1280, height : 30000 });
            mockElementLayout( byId( 'main' ), { left : 0, top : 0, width : 1280, height : 5000 });
            mockElementLayout( byId( 'gallery' ), { left : 0, top : 10000, width : 1280, height : 4000 });
            mockElementLayout( byId( 'footer' ), { left : 0, top : 20000, width : 1280, height : 400 });
            mockElementLayout( byId( 'copy' ), { left : 20, top : 20020, width : 300, height : 20 });
            mockElementLayout( byId( 'chat' ), { left : 1180, top : 744, width : 84, height : 40 });
            const spy     = vi.spyOn( window, 'getComputedStyle' );
            const options = { styleRegistry : new StyleRegistry() };

            // Act
            const full        = scanViewport( byId( 'root' ), options );
            const fillerReads = spy.mock.calls.filter(( call ) => fillers.includes( call[ 0 ])).length;
            const context     = createIncrementalScanContext( byId( 'root' ), options );
            const slice       = scanDirtySlice( new Set<Element>([ byId( 'root' ) ]), context, 1000 );
            const chatBox     = findBoxForElement( full.boxes, full.elementById, byId( 'chat' ));
            const chatId      = context.idByElement.get( byId( 'chat' ))!;

            mockElementLayout( byId( 'footer' ), { left : 0, top : 300, width : 1280, height : 400 });
            mockElementLayout( byId( 'copy' ), { left : 20, top : 320, width : 300, height : 20 });
            scanDirtySlice( new Set<Element>([ byId( 'footer' ) ]), context, 1000 );
            const footerId = context.idByElement.get( byId( 'footer' ))!;
            mockElementLayout( byId( 'footer' ), { left : 0, top : 20000, width : 1280, height : 400 });
            let tick = 0;
            const offscreen = scanDirtySlice( new Set<Element>([ byId( 'footer' ) ]), context, 4, () => tick++ * 10 );

            // Assert
            expect( chatBox?.fixed ).toBe( true );
            expect( geo( chatBox )).toEqual([ 1180, 744, 84, 40 ]);
            expect( findBoxForElement( full.boxes, full.elementById, byId( 'copy' ))).toBeUndefined();
            expect( slice.upserts.find(( b ) => b.id === chatId )?.fixed ).toBe( true );
            expect( fillerReads ).toBeLessThanOrEqual( 64 );
            expect( offscreen.removedIds ).toContain( footerId );
            expect( offscreen.removedIds ).not.toContain( chatId );
            expect( context.boxById.get( chatId )?.fixed ).toBe( true );
        });

        it( 'finds a fixed box nested past 64 nodes and an inline fixed sibling past the breadth cap without style-reading the whole offscreen gallery', () =>
        {
            // Arrange
            const root = document.createElement( 'div' );
            const clip = document.createElement( 'section' );
            root.id    = 'root';
            clip.id    = 'clip';
            clip.style.overflow = 'hidden';
            let nest: HTMLElement = clip;

            for( let i = 0; i < 70; i++ )
            {
                const wrap = document.createElement( 'div' );
                wrap.className = 'wrap';
                nest.append( wrap );
                nest = wrap;
            }

            const deep = document.createElement( 'button' );
            deep.id = 'deep-chat';
            deep.style.position = 'fixed';
            deep.textContent = 'Deep';
            nest.append( deep );

            for( let i = 0; i < 80; i++ )
            {
                const filler = document.createElement( 'div' );
                filler.className = 'filler';
                filler.textContent = 'f';
                clip.append( filler );
            }

            const late = document.createElement( 'button' );
            late.id = 'late-chat';
            late.style.position = 'fixed';
            late.textContent = 'Late';
            clip.append( late );
            root.append( clip );
            document.body.append( root );
            mockElementLayout( root, { left : 0, top : 0, width : 1280, height : 800 });
            mockElementLayout( clip, { left : 0, top : 20000, width : 400, height : 400 });
            mockElementLayout( deep, { left : 10, top : 10, width : 80, height : 32 });
            mockElementLayout( late, { left : 20, top : 20, width : 80, height : 32 });
            const fillers = Array.from( clip.querySelectorAll( '.filler' ));
            const spy     = vi.spyOn( window, 'getComputedStyle' );
            const options = { styleRegistry : new StyleRegistry() };

            // Act
            const full        = scanViewport( root, options );
            const fillerReads = spy.mock.calls.filter(( call ) => fillers.includes( call[ 0 ] as Element )).length;

            // Assert
            expect( findBoxForElement( full.boxes, full.elementById, deep )?.fixed ).toBe( true );
            expect( findBoxForElement( full.boxes, full.elementById, late )?.fixed ).toBe( true );
            expect( fillerReads ).toBeLessThanOrEqual( 64 );
        });

        it( 'finds a class-based fixed box past the sibling cap without style-reading the offscreen gallery', () =>
        {
            // Arrange
            const style = document.createElement( 'style' );
            style.textContent = '.late-chat { position: fixed; background-color: rgb(37, 99, 235); }';
            document.head.append( style );

            const root = document.createElement( 'div' );
            const clip = document.createElement( 'section' );
            root.id = 'class-fixed-root';
            clip.id = 'class-fixed-clip';
            clip.style.overflow = 'hidden';

            for( let i = 0; i < 80; i++ )
            {
                const filler = document.createElement( 'div' );
                filler.className = 'filler';
                filler.textContent = 'f';
                clip.append( filler );
            }

            const late = document.createElement( 'div' );
            late.className = 'late-chat';
            late.textContent = 'Late';
            clip.append( late );
            root.append( clip );
            document.body.append( root );
            mockElementLayout( root, { left : 0, top : 0, width : 1280, height : 800 });
            mockElementLayout( clip, { left : 0, top : 20000, width : 400, height : 400 });
            mockElementLayout( late, { left : 20, top : 20, width : 80, height : 32 });
            const fillers = Array.from( clip.querySelectorAll( '.filler' ));
            const spy     = vi.spyOn( window, 'getComputedStyle' );
            const options = { styleRegistry : new StyleRegistry() };

            // Act
            const full        = scanViewport( root, options );
            const fillerReads = spy.mock.calls.filter(( call ) => fillers.includes( call[ 0 ] as Element )).length;
            style.remove();

            // Assert
            expect( findBoxForElement( full.boxes, full.elementById, late )?.fixed ).toBe( true );
            expect( fillerReads ).toBeLessThanOrEqual( 64 );
        });

        it( 'assigns paint order from a retained neighbor more than 64 DOM steps away', () =>
        {
            // Arrange
            const root   = document.createElement( 'div' );
            const footer = document.createElement( 'div' );
            root.id = 'order-root';
            footer.id = 'order-footer';
            footer.textContent = 'Footer';
            footer.style.backgroundColor = 'rgb(15, 23, 42)';

            for( let i = 0; i < 80; i++ )
            {
                root.append( document.createElement( 'div' ));
            }

            root.append( footer );
            document.body.append( root );
            mockElementLayout( root, { left : 0, top : 0, width : 400, height : 200 });
            mockElementLayout( footer, { left : 0, top : 160, width : 400, height : 40 });
            const options = { styleRegistry : new StyleRegistry() };
            const context = createIncrementalScanContext( root, options );
            scanViewport( root, options, context );
            const footerId  = context.idByElement.get( footer )!;
            const footerBox = context.boxById.get( footerId )!;
            const card = document.createElement( 'div' );
            card.id = 'order-card';
            card.textContent = 'Card';
            card.style.backgroundColor = 'rgb(37, 99, 235)';
            root.insertBefore( card, root.firstElementChild );
            mockElementLayout( card, { left : 0, top : 0, width : 400, height : 40 });

            // Act
            scanDirtySlice( new Set<Element>([ card ]), context, 1000 );
            const cardBox = context.boxById.get( context.idByElement.get( card )! );

            // Assert
            expect( cardBox?.order ).toBeLessThan( footerBox.order );
        });

        it( 'reads getComputedStyle at most once per element per scan or slice while folding inline phrasing children into paragraph text', () =>
        {
            // Arrange
            const para = '<p class="para">Lead <span>one</span> and <span>two</span> with <span>three</span>, <span>four</span> and <span>five</span> tail</p>';
            document.body.innerHTML = `<div id="root">${para.repeat( 50 )}</div>`;
            const root  = byId( 'root' );
            const paras = Array.from( root.children );
            mockElementLayout( root, { left : 0, top : 0, width : 1280, height : 1000 });
            paras.forEach(( p, i ) =>
            {
                mockElementLayout( p, { left : 0, top : i * 20, width : 600, height : 18 });
                Array.from( p.children ).forEach(( ch, j ) => mockElementLayout( ch, { left : 40 + j * 60, top : i * 20, width : 40, height : 18 }));
            });
            const spy      = vi.spyOn( window, 'getComputedStyle' );
            const options  = { styleRegistry : new StyleRegistry() };
            const context  = createIncrementalScanContext( root, options );
            const maxReads = (): number =>
            {
                const counts = new Map<Element, number>();

                for( const [ el ] of spy.mock.calls ){ counts.set( el, ( counts.get( el ) ?? 0 ) + 1 ) }

                spy.mockClear();

                return Math.max( ...counts.values());
            };

            // Act
            const full     = scanViewport( root, options, context );
            const fullMax  = maxReads();
            const slice    = scanDirtySlice( new Set<Element>( paras ), context, 1000 );
            const sliceMax = maxReads();

            // Assert
            expect( full.boxes ).toHaveLength( 50 );
            expect( full.boxes[ 0 ]!.text ).toBe( 'Lead one and two with three, four and five tail' );
            expect( slice.upserts ).toHaveLength( 50 );
            expect( fullMax ).toBe( 1 );
            expect( sliceMax ).toBe( 1 );
        });

        it( 'masks [contenteditable] text under maskAllInputs and combines individual CSS translate/scale/rotate properties in extractVisualStyle', () =>
        {
            // Arrange
            document.body.innerHTML = '<div id="ce-note" contenteditable="true" style="background-color: rgb(30, 41, 59);">Secret Draft</div>';
            const ce = byId( 'ce-note' );
            ce.style.setProperty( 'translate', '12px 24px' );
            ce.style.setProperty( 'scale', '1.5' );
            ce.style.setProperty( 'rotate', '15deg' );
            mockElementLayout( ce, { left : 0, top : 0, width : 200, height : 40 });
            const registry = new StyleRegistry();

            // Act
            const shouldMask = shouldMaskElement( ce, { maskAllInputs : true });
            const box        = buildVisualBox( ce, 1, 1, 0, 0, registry, true );
            const styleRec   = extractVisualStyle( ce, window.getComputedStyle( ce ), true );

            // Assert
            expect( shouldMask ).toBe( true );
            expect( box?.text ).toBe( '••••••••' );
            expect( styleRec.transform ).toContain( 'translate(12px, 24px)' );
            expect( styleRec.transform ).toContain( 'rotate(15deg)' );
            expect( styleRec.transform ).toContain( 'scale(1.5)' );
        });

        it( 'emits U+FFFC placeholders and inline:true flags for mixed inline code/strong children while leaving non-mixed, block, and absolute children unchanged', () =>
        {
            // Arrange
            document.body.innerHTML = `
                <div id="inline-root">
                    <p id="subtitle" style="font-family: system-ui; font-weight: 400; color: rgb(148, 163, 184);">
                        <code id="c1" style="font-family: monospace;">div#wrap</code> is pruned while <code id="c2" style="font-family: monospace;">div#test</code> preserves <strong id="s1" style="font-weight: 700;">parent-relative</strong> <code id="c3" style="font-family: monospace;">left/top</code> inside <code id="c4" style="font-family: monospace;">div#box</code>.<span id="abs-badge" style="position: absolute; background-color: rgb(239, 68, 68); color: rgb(255, 255, 255);">NEW</span>
                    </p>
                    <div id="block-host" style="color: rgb(15, 23, 42);">
                        Leading text <div id="block-child" style="display: block; background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);">Block</div>
                    </div>
                    <p id="pure-inline-only" style="color: rgb(15, 23, 42);"><code id="only-code" style="font-family: monospace;">solo</code></p>
                </div>
            `;

            const root      = byId( 'inline-root' );
            const subtitle  = byId( 'subtitle' );
            const c1        = byId( 'c1' );
            const c2        = byId( 'c2' );
            const s1        = byId( 's1' );
            const c3        = byId( 'c3' );
            const c4        = byId( 'c4' );
            const absBadge  = byId( 'abs-badge' );
            const blockHost = byId( 'block-host' );
            const blockCh   = byId( 'block-child' );
            const pureOnly  = byId( 'pure-inline-only' );
            const onlyCode  = byId( 'only-code' );

            mockElementLayout( root, { left : 0, top : 0, width : 900, height : 600 });
            mockElementLayout( subtitle, { left : 16, top : 20, width : 680, height : 48 });
            mockElementLayout( c1, { left : 16, top : 20, width : 64, height : 18 });
            mockElementLayout( c2, { left : 140, top : 20, width : 64, height : 18 });
            mockElementLayout( s1, { left : 260, top : 20, width : 100, height : 18 });
            mockElementLayout( c3, { left : 370, top : 20, width : 60, height : 18 });
            mockElementLayout( c4, { left : 470, top : 20, width : 56, height : 18 });
            mockElementLayout( absBadge, { left : 640, top : 20, width : 40, height : 18 });
            mockElementLayout( blockHost, { left : 16, top : 100, width : 400, height : 60 });
            mockElementLayout( blockCh, { left : 16, top : 124, width : 400, height : 24 });
            mockElementLayout( pureOnly, { left : 16, top : 180, width : 200, height : 24 });
            mockElementLayout( onlyCode, { left : 16, top : 180, width : 40, height : 18 });

            // Act
            const viewport = scanViewport( root, { styleRegistry : new StyleRegistry() });
            const subBox   = findBoxForElement( viewport.boxes, viewport.elementById, subtitle )!;
            const c1Box    = findBoxForElement( viewport.boxes, viewport.elementById, c1 )!;
            const c2Box    = findBoxForElement( viewport.boxes, viewport.elementById, c2 )!;
            const s1Box    = findBoxForElement( viewport.boxes, viewport.elementById, s1 )!;
            const c3Box    = findBoxForElement( viewport.boxes, viewport.elementById, c3 )!;
            const c4Box    = findBoxForElement( viewport.boxes, viewport.elementById, c4 )!;
            const absBox   = findBoxForElement( viewport.boxes, viewport.elementById, absBadge )!;
            const hostBox  = findBoxForElement( viewport.boxes, viewport.elementById, blockHost )!;
            const blkBox   = findBoxForElement( viewport.boxes, viewport.elementById, blockCh )!;
            const soloBox  = findBoxForElement( viewport.boxes, viewport.elementById, onlyCode )!;

            // Assert
            expect( subBox.text ).toBe( '\uFFFC is pruned while \uFFFC preserves \uFFFC \uFFFC inside \uFFFC.' );
            expect([ c1Box, c2Box, s1Box, c3Box, c4Box ].every(( b ) => b.inline === true && b.parentId === subBox.id )).toBe( true );
            expect( c1Box.order ).toBeLessThan( c2Box.order );
            expect( c2Box.order ).toBeLessThan( s1Box.order );
            expect( s1Box.order ).toBeLessThan( c3Box.order );
            expect( c3Box.order ).toBeLessThan( c4Box.order );
            expect( absBox.inline ).toBeUndefined();
            expect( hostBox.text ).toBe( 'Leading text' );
            expect( blkBox.inline ).toBeUndefined();
            expect( soloBox.inline ).toBeUndefined();
        });

        it( 'does not emit ghost boxes for display:none descendants with inline dimensions and ignores non-pixel units in getElementRect', () =>
        {
            // Arrange
            document.body.innerHTML = `
                <div id="ghost-root">
                    <div id="hidden-anc" style="display: none;">
                        <div id="ghost-child" style="width: 200px; height: 100px; background-color: rgb(239, 68, 68);">Hidden</div>
                    </div>
                    <div id="offscreen-clip" style="overflow: hidden; position: relative;">
                        <div id="hidden-fixed-wrap" style="display: none;">
                            <div id="ghost-fixed" style="position: fixed; left: 10px; top: 10px; width: 120px; height: 40px; background-color: rgb(37, 99, 235);">Ghost Fixed</div>
                        </div>
                    </div>
                    <div id="pct-box" style="width: 50%; height: 100vh; left: 10vw; top: 0;">Pct</div>
                    <div id="px-box" style="width: 140px; height: 48px; left: 12px; top: 8px;">Px</div>
                </div>
            `;
            const root          = byId( 'ghost-root' );
            const ghostChild    = byId( 'ghost-child' );
            const offscreenClip = byId( 'offscreen-clip' );
            const ghostFixed    = byId( 'ghost-fixed' );
            const pctBox        = byId( 'pct-box' );
            const pxBox         = byId( 'px-box' );

            mockElementLayout( root, { left : 0, top : 0, width : 1024, height : 768 });
            mockElementLayout( offscreenClip, { left : 0, top : 20000, width : 400, height : 200 });

            // Act
            const ghostRect = getElementRect( ghostChild );
            const pctRect   = getElementRect( pctBox );
            const pxRect    = getElementRect( pxBox );
            const options   = { styleRegistry : new StyleRegistry() };
            const full      = scanViewport( root, options );
            const context   = createIncrementalScanContext( root, options );
            const slice     = scanDirtySlice( new Set<Element>([ ghostChild, offscreenClip ]), context, 100 );

            // Assert
            expect( ghostRect ).toEqual({ left : 0, top : 0, width : 0, height : 0 });
            expect( pctRect ).toEqual({ left : 0, top : 0, width : 0, height : 0 });
            expect( pxRect ).toEqual({ left : 12, top : 8, width : 140, height : 48 });
            expect( findBoxForElement( full.boxes, full.elementById, ghostChild )).toBeUndefined();
            expect( findBoxForElement( full.boxes, full.elementById, ghostFixed )).toBeUndefined();
            expect( slice.upserts ).toHaveLength( 0 );
            expect( context.boxById.size ).toBe( 0 );
        });

        it( 'retains transparent position:sticky wrappers in scanViewport and scanDirtySlice so sticky children move with their wrapper', () =>
        {
            // Arrange
            document.body.innerHTML = `
                <div id="sticky-root">
                    <div id="sticky-bar" style="position: sticky; top: 0px;">
                        <button id="sticky-btn" type="button" style="background-color: rgb(37, 99, 235); color: rgb(255, 255, 255);">Save</button>
                    </div>
                </div>
            `;
            const root      = byId( 'sticky-root' );
            const stickyBar = byId( 'sticky-bar' );
            const stickyBtn = byId( 'sticky-btn' );

            mockElementLayout( root, { left : 0, top : 0, width : 1024, height : 2400 });
            mockElementLayout( stickyBar, { left : 0, top : 100, width : 1024, height : 48 });
            mockElementLayout( stickyBtn, { left : 16, top : 108, width : 100, height : 32 });

            const options = { styleRegistry : new StyleRegistry() };
            const context = createIncrementalScanContext( root, options );
            const full    = scanViewport( root, options, context );
            const barBox  = findBoxForElement( full.boxes, full.elementById, stickyBar );
            const btnBox  = findBoxForElement( full.boxes, full.elementById, stickyBtn );

            // Act: simulate scroll by 400px where sticky wrapper stays pinned at viewport top=0
            mockElementLayout( stickyBar, { left : 0, top : 0, width : 1024, height : 48 });
            mockElementLayout( stickyBtn, { left : 16, top : 8, width : 100, height : 32 });
            context.options = { ...options, scrollY : 400 };
            const slice     = scanDirtySlice( new Set<Element>([ stickyBar ]), context, 100 );
            const movedBar  = slice.upserts.find(( b ) => b.id === barBox?.id );

            // Assert
            expect( barBox ).toBeDefined();
            expect( btnBox?.parentId ).toBe( barBox?.id );
            expect( btnBox?.y ).toBe( 8 );
            expect( movedBar?.y ).toBe( 400 );
        });

        it( 'captures escaping position:absolute descendants of offscreen position:static overflow:hidden containers while clipping position:relative overflow:hidden', () =>
        {
            // Arrange
            document.body.innerHTML = `
                <div id="esc-root">
                    <div id="static-clip" style="overflow: hidden; position: static;">
                        <div id="escaped-pop" style="position: absolute; background-color: rgb(37, 99, 235); color: rgb(255, 255, 255);">Escaped Popover</div>
                    </div>
                    <div id="rel-clip" style="overflow: hidden; position: relative;">
                        <div id="clipped-pop" style="position: absolute; background-color: rgb(239, 68, 68); color: rgb(255, 255, 255);">Clipped Popover</div>
                    </div>
                </div>
            `;
            const root       = byId( 'esc-root' );
            const staticClip = byId( 'static-clip' );
            const escapedPop = byId( 'escaped-pop' );
            const relClip    = byId( 'rel-clip' );
            const clippedPop = byId( 'clipped-pop' );

            mockElementLayout( root, { left : 0, top : 0, width : 1024, height : 20000 });
            mockElementLayout( staticClip, { left : 0, top : 15000, width : 300, height : 100 });
            mockElementLayout( escapedPop, { left : 40, top : 60, width : 180, height : 40 });
            mockElementLayout( relClip, { left : 0, top : 16000, width : 300, height : 100 });
            mockElementLayout( clippedPop, { left : 40, top : 120, width : 180, height : 40 });

            // Act
            const options = { styleRegistry : new StyleRegistry() };
            const full    = scanViewport( root, options );
            const context = createIncrementalScanContext( root, options );
            const slice   = scanDirtySlice( new Set<Element>([ staticClip, relClip ]), context, 100 );

            // Assert
            expect( findBoxForElement( full.boxes, full.elementById, escapedPop )).toBeDefined();
            expect( findBoxForElement( full.boxes, full.elementById, clippedPop )).toBeUndefined();
            expect( slice.upserts.some(( b ) => b.text === 'Escaped Popover' )).toBe( true );
            expect( slice.upserts.some(( b ) => b.text === 'Clipped Popover' )).toBe( false );
        });

        it( 'synthesizes CSS translate, rotate, and scale with transform via exported readCombinedTransform', () =>
        {
            // Act & Assert
            expect( readCombinedTransform({ translate : '100px 20px', rotate : '45deg', scale : '1.5', transform : 'skewX(5deg)' } as unknown as CSSStyleDeclaration ))
                .toBe( 'translate(100px, 20px) rotate(45deg) scale(1.5) skewX(5deg)' );
            expect( readCombinedTransform({ rotate : '360deg', transform : 'none' } as unknown as CSSStyleDeclaration ))
                .toBe( 'rotate(360deg)' );
            expect( readCombinedTransform( null )).toBe( 'none' );
        });

        it( 'captures bgClip: text with transparent color, inline flex <svg> icons without breaking ml-auto badges, <svg> currentColor, and fractional single-line text width safety', () =>
        {
            // Arrange
            document.body.innerHTML = `
                <div id="rf-root">
                    <span id="grad-text" style="background-image: linear-gradient(90deg, #2563eb, #9333ea); color: rgba(0, 0, 0, 0);">82%</span>
                    <a id="nav-item" style="display: flex; align-items: center; gap: 8px; color: rgb(15, 23, 42);">
                        <svg id="nav-icon" style="display: block;" viewBox="0 0 16 16"><path d="M1 1L15 15" stroke="currentColor"></path></svg>
                        Submissions
                        <span id="nav-badge" style="display: inline-flex; margin-left: auto; background-color: rgb(224, 231, 255); color: rgb(55, 48, 163);">New</span>
                    </a>
                    <div id="icon-tile" style="background-color: rgb(37, 99, 235); color: rgb(255, 255, 255);">
                        <svg id="white-icon" viewBox="0 0 24 24"><path d="M2 2L22 22" stroke="currentColor" fill="none"></path></svg>
                    </div>
                    <span id="just-now" style="font-size: 12px; line-height: 16px; color: rgb(100, 116, 139);">Just now</span>
                </div>
            `;

            const root      = byId( 'rf-root' );
            const gradText  = byId( 'grad-text' );
            const navItem   = byId( 'nav-item' );
            const navIcon   = byId( 'nav-icon' );
            const navBadge  = byId( 'nav-badge' );
            const iconTile  = byId( 'icon-tile' );
            const whiteIcon = byId( 'white-icon' );
            const justNow   = byId( 'just-now' );

            mockElementLayout( root, { left : 0, top : 0, width : 800, height : 400 });
            mockElementLayout( gradText, { left : 10, top : 10, width : 64, height : 36 });
            mockElementLayout( navItem, { left : 10, top : 60, width : 220, height : 32 });
            mockElementLayout( navIcon, { left : 18, top : 68, width : 16, height : 16 });
            mockElementLayout( navBadge, { left : 180, top : 66, width : 36, height : 20 });
            mockElementLayout( iconTile, { left : 10, top : 110, width : 40, height : 40 });
            mockElementLayout( whiteIcon, { left : 20, top : 120, width : 20, height : 20 });
            mockElementLayout( justNow, { left : 10, top : 170, width : 47.34, height : 16 });

            const origGetStyle = window.getComputedStyle;
            vi.spyOn( window, 'getComputedStyle' ).mockImplementation(( el, pseudo ) =>
            {
                const base = origGetStyle.call( window, el, pseudo );

                if( el === gradText )
                {
                    return new Proxy( base, {
                        get : ( t, p ) => p === 'webkitBackgroundClip' ? 'text' : Reflect.get( t, p )
                    });
                }

                return base;
            });

            // Act
            const styleRegistry = new StyleRegistry();
            const scanned       = scanViewport( root, { styleRegistry });
            const styles        = styleRegistry.exportStyles();
            const gradBox       = findBoxForElement( scanned.boxes, scanned.elementById, gradText )!;
            const navBox        = findBoxForElement( scanned.boxes, scanned.elementById, navItem )!;
            const navIconBox    = findBoxForElement( scanned.boxes, scanned.elementById, navIcon )!;
            const navBadgeBox   = findBoxForElement( scanned.boxes, scanned.elementById, navBadge )!;
            const whiteIconBox  = findBoxForElement( scanned.boxes, scanned.elementById, whiteIcon )!;
            const justNowBox    = findBoxForElement( scanned.boxes, scanned.elementById, justNow )!;

            const gradStyle      = resolveEffectiveStyleRecord( gradBox.styleId, styles );
            const whiteIconStyle = resolveEffectiveStyleRecord( whiteIconBox.styleId, styles );

            // Assert
            expect( gradStyle.bgClip ).toBe( 'text' );
            expect( gradStyle.color ).toBe( 'rgba(0, 0, 0, 0)' );

            expect( navIconBox.inline ).toBe( true );
            expect( navBox.text ).toBe( '\uFFFC Submissions' );
            expect( navBadgeBox.inline ).toBeUndefined();

            expect( whiteIconStyle.color ).toBe( 'rgb(255, 255, 255)' );

            expect( justNowBox.w ).toBeGreaterThanOrEqual( 48 );
        });

        it( 'skips punch-out mask-composite pseudo overlays, emits nowrap on single-line leaf pills, preserves 1px flex gap dividers, and retains opacity:1 animated elements', () =>
        {
            // Arrange
            document.head.innerHTML = `
                <style>
                    .r-glow-border::before {
                        content: "";
                        position: absolute;
                        inset: 0;
                        background-image: conic-gradient(#00f, #0ff);
                        mask-composite: exclude;
                        -webkit-mask-composite: xor;
                    }
                    .anim-row { animation-name: marquee-scroll; animation-duration: 10s; }
                </style>
            `;
            document.body.innerHTML = `
                <div id="art-root">
                    <div id="glow-hub" class="r-glow-border" style="position: relative; background-color: rgb(255, 255, 255);">RAMP.Global</div>
                    <p id="eyebrow-pill" style="display: inline-block; padding: 4px 12px; border: 1px solid rgb(200, 210, 220); background-color: rgb(240, 245, 255); font-size: 12px; line-height: 16px; white-space: normal;">Inside the platform</p>
                    <p id="multiline-p" style="font-size: 12px; line-height: 16px; white-space: normal;">A longer paragraph that wraps across two lines</p>
                    <div id="logo-bar" style="display: flex; gap: 1px; background-color: rgb(230, 235, 241);">
                        <button id="logo-1" style="background-color: rgb(255, 255, 255);">one</button>
                        <button id="logo-2" style="background-color: rgb(255, 255, 255);">Panasonic</button>
                        <button id="logo-3" style="background-color: rgb(255, 255, 255);">articulate</button>
                        <button id="logo-4" style="background-color: rgb(255, 255, 255);">SIEMENS</button>
                    </div>
                    <div id="anim-track" class="anim-row" style="opacity: 1;"></div>
                </div>
            `;

            const root      = document.getElementById( 'art-root' )!;
            const glowHub   = document.getElementById( 'glow-hub' )!;
            const pill      = document.getElementById( 'eyebrow-pill' )!;
            const multiP    = document.getElementById( 'multiline-p' )!;
            const logoBar   = document.getElementById( 'logo-bar' )!;
            const logos     = [ 1, 2, 3, 4 ].map(( i ) => document.getElementById( `logo-${i}` )!);
            const animTrack = document.getElementById( 'anim-track' )!;

            mockElementLayout( root, { left : 0, top : 0, width : 1200, height : 600 });
            mockElementLayout( glowHub, { left : 0, top : 0, width : 200, height : 80 });
            mockElementLayout( pill, { left : 0, top : 90, width : 192, height : 26 });
            mockElementLayout( multiP, { left : 0, top : 130, width : 150, height : 40 });
            mockElementLayout( logoBar, { left : 0, top : 180, width : 1120, height : 60 });
            mockElementLayout( logos[ 0 ]!, { left : 0, top : 180, width : 279.25, height : 60 });
            mockElementLayout( logos[ 1 ]!, { left : 280.25, top : 180, width : 279.25, height : 60 });
            mockElementLayout( logos[ 2 ]!, { left : 560.5, top : 180, width : 279.25, height : 60 });
            mockElementLayout( logos[ 3 ]!, { left : 840.75, top : 180, width : 279.25, height : 60 });
            mockElementLayout( animTrack, { left : 0, top : 260, width : 1000, height : 40 });

            const origGetStyle = window.getComputedStyle;
            vi.spyOn( window, 'getComputedStyle' ).mockImplementation(( el, pseudo ) =>
            {
                if( pseudo )
                {
                    if( el !== glowHub || pseudo !== '::before' ){ return null as unknown as CSSStyleDeclaration }

                    const base      = origGetStyle.call( window, el );
                    const overrides : Record<string, string> =
                    {
                        content             : '""',
                        position            : 'absolute',
                        backgroundImage     : 'conic-gradient(rgb(0, 0, 255), rgb(0, 255, 255))',
                        maskComposite       : 'exclude',
                        webkitMaskComposite : 'xor',
                        width               : '200px',
                        height              : '80px'
                    };

                    return new Proxy( base, {
                        get : ( t, p ) => ( typeof p === 'string' && p in overrides ? overrides[ p ] : Reflect.get( t, p ))
                    });
                }

                return origGetStyle.call( window, el );
            });

            // Act
            const styleRegistry = new StyleRegistry();
            const scanned       = scanViewport( root, { styleRegistry });
            const styles        = styleRegistry.exportStyles();
            const glowBox       = findBoxForElement( scanned.boxes, scanned.elementById, glowHub )!;
            const pillBox       = findBoxForElement( scanned.boxes, scanned.elementById, pill )!;
            const multiBox      = findBoxForElement( scanned.boxes, scanned.elementById, multiP )!;
            const logoBoxes     = logos.map(( el ) => findBoxForElement( scanned.boxes, scanned.elementById, el )!);
            const animBox       = findBoxForElement( scanned.boxes, scanned.elementById, animTrack );

            // Assert
            const glowPseudos = scanned.boxes.filter(( b ) => b.parentId === glowBox.id && scanned.pseudoIds.has( b.id ));
            expect( glowPseudos ).toHaveLength( 1 );
            expect( resolveEffectiveStyleRecord( glowPseudos[ 0 ]!.styleId, styles ).maskComposite ).toBe( 'exclude' );
            expect( resolveEffectiveStyleRecord( pillBox.styleId, styles ).whiteSpace ).toBe( 'nowrap' );
            expect( resolveEffectiveStyleRecord( multiBox.styleId, styles ).whiteSpace ).toBeUndefined();
            expect( logoBoxes[ 0 ]!.x + logoBoxes[ 0 ]!.w ).toBe( logoBoxes[ 1 ]!.x - 1 );
            expect( logoBoxes[ 1 ]!.x + logoBoxes[ 1 ]!.w ).toBe( logoBoxes[ 2 ]!.x - 1 );
            expect( logoBoxes[ 2 ]!.x + logoBoxes[ 2 ]!.w ).toBe( logoBoxes[ 3 ]!.x - 1 );
            expect( animBox ).toBeDefined();
        });

        it( 'evicts retained cookie-dialog descendants when an unretained wrapper is hidden via display:none, [hidden], visibility:hidden, opacity:0, or zero-height overflow:hidden', () =>
        {
            // Arrange
            document.body.innerHTML = `
                <div id="root">
                    <div id="cookie-wrap">
                        <div id="cookie-card" style="background-color: rgb(255, 255, 255);">
                            <button id="reject-btn" style="background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);">Reject</button>
                        </div>
                    </div>
                </div>
            `;

            const root = byId( 'root' );
            const wrap = byId( 'cookie-wrap' );
            const card = byId( 'cookie-card' );
            const btn  = byId( 'reject-btn' );

            mockElementLayout( root, { left : 0, top : 0, width : 1280, height : 800 });
            mockElementLayout( wrap, { left : 0, top : 600, width : 1280, height : 120 });
            mockElementLayout( card, { left : 20, top : 610, width : 400, height : 100 });
            mockElementLayout( btn, { left : 300, top : 640, width : 90, height : 36 });

            const options = { styleRegistry : new StyleRegistry() };
            const context = createIncrementalScanContext( root, options );
            const full    = scanViewport( root, options, context );
            const cardId  = findBoxForElement( full.boxes, full.elementById, card )!.id;
            const btnId   = findBoxForElement( full.boxes, full.elementById, btn )!.id;
            const slice   = ( el: Element ): ReturnType<typeof scanDirtySlice> => scanDirtySlice( new Set<Element>([ el ]), context, 1000 );

            // Sanity: wrapper itself is unretained while its descendants are retained
            expect( findBoxForElement( full.boxes, full.elementById, wrap )).toBeUndefined();
            expect( context.boxById.has( cardId )).toBe( true );
            expect( context.boxById.has( btnId )).toBe( true );

            // 1. display: none (e.g. Vue v-show)
            wrap.style.display = 'none';
            const rDisplay = slice( wrap );
            expect( rDisplay.removedIds ).toEqual( expect.arrayContaining([ cardId, btnId ]));
            expect( context.boxById.has( cardId )).toBe( false );
            expect( context.boxById.has( btnId )).toBe( false );

            wrap.style.display = '';
            slice( wrap );
            expect( context.boxById.has( cardId )).toBe( true );
            expect( context.boxById.has( btnId )).toBe( true );

            // 2. [hidden] attribute
            wrap.hidden = true;
            const rHidden = slice( wrap );
            expect( rHidden.removedIds ).toEqual( expect.arrayContaining([ cardId, btnId ]));
            expect( context.boxById.has( cardId )).toBe( false );

            wrap.hidden = false;
            slice( wrap );
            expect( context.boxById.has( cardId )).toBe( true );

            // 3. visibility: hidden
            wrap.style.visibility = 'hidden';
            const rVis = slice( wrap );
            expect( rVis.removedIds ).toEqual( expect.arrayContaining([ cardId, btnId ]));
            expect( context.boxById.has( cardId )).toBe( false );

            wrap.style.visibility = '';
            slice( wrap );
            expect( context.boxById.has( cardId )).toBe( true );

            // 4. opacity: 0 (no transition) on unretained wrapper
            wrap.style.opacity = '0';
            const rOpacity = slice( wrap );
            expect( rOpacity.removedIds ).toEqual( expect.arrayContaining([ cardId, btnId ]));
            expect( context.boxById.has( cardId )).toBe( false );
            expect( context.boxById.has( btnId )).toBe( false );

            // Full scan must also omit children of an unretained opacity: 0 wrapper
            const fullZeroOp = scanViewport( root, { styleRegistry : new StyleRegistry() });
            expect( findBoxForElement( fullZeroOp.boxes, fullZeroOp.elementById, card )).toBeUndefined();

            wrap.style.opacity = '1';
            slice( wrap );
            expect( context.boxById.has( cardId )).toBe( true );

            // 5. zero-height overflow: hidden collapse on unretained wrapper
            wrap.style.overflow = 'hidden';
            mockElementLayout( wrap, { left : 0, top : 600, width : 1280, height : 0 });
            const rClip = slice( wrap );
            expect( rClip.removedIds ).toEqual( expect.arrayContaining([ cardId, btnId ]));
            expect( context.boxById.has( cardId )).toBe( false );
        });

        it( 'evicts retained boxes when a native <dialog open> loses its open attribute', () =>
        {
            // Arrange
            document.body.innerHTML = `
                <div id="root">
                    <dialog id="cookie-dialog" open style="background-color: rgb(255, 255, 255);">
                        <button id="dlg-reject" style="background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);">Reject</button>
                    </dialog>
                </div>
            `;

            const root = byId( 'root' );
            const dlg  = byId( 'cookie-dialog' );
            const btn  = byId( 'dlg-reject' );

            mockElementLayout( root, { left : 0, top : 0, width : 1280, height : 800 });
            mockElementLayout( dlg, { left : 200, top : 200, width : 400, height : 180 });
            mockElementLayout( btn, { left : 480, top : 320, width : 90, height : 36 });

            const options = { styleRegistry : new StyleRegistry() };
            const context = createIncrementalScanContext( root, options );
            const full    = scanViewport( root, options, context );
            const dlgId   = findBoxForElement( full.boxes, full.elementById, dlg )!.id;
            const btnId   = findBoxForElement( full.boxes, full.elementById, btn )!.id;

            // Act
            dlg.removeAttribute( 'open' );
            const closed = scanDirtySlice( new Set<Element>([ dlg ]), context, 1000 );

            // Assert
            expect( closed.removedIds ).toEqual( expect.arrayContaining([ dlgId, btnId ]));
            expect( context.boxById.has( dlgId )).toBe( false );
            expect( context.boxById.has( btnId )).toBe( false );
        });

        it( 'supports boolean data-replay-ignore, .replay-ignore, .replay-mask, and data-replay-no-anim/.replay-no-anim/noAnimSelector markers', () =>
        {
            document.body.innerHTML = `
                <div id="root">
                    <div id="kept" data-replay-ignore="false" style="background-color: rgb(255, 255, 255);">Kept</div>
                    <div id="ignored-bool" data-replay-ignore="true" style="background-color: rgb(0, 0, 0);">Secret1</div>
                    <div id="ignored-cls" class="replay-ignore" style="background-color: rgb(0, 0, 0);">Secret2</div>
                    <div id="masked-cls" class="replay-mask" style="background-color: rgb(15, 23, 42);">MaskedText</div>
                    <div id="no-anim-attr" data-replay-no-anim style="background-color: rgb(30, 41, 59); animation-name: pulse;">StaticAttr</div>
                    <div id="no-anim-cls" class="replay-no-anim" style="background-color: rgb(30, 41, 59); animation-name: spin;">StaticCls</div>
                    <div id="no-anim-sel" class="lottie-box" style="background-color: rgb(30, 41, 59); animation-name: bounce;">StaticSel</div>
                    <div id="yes-anim" data-replay-no-anim="false" style="background-color: rgb(30, 41, 59); animation-name: fade;">RealAnim</div>
                </div>
            `;

            const root       = byId( 'root' );
            const kept       = byId( 'kept' );
            const igBool     = byId( 'ignored-bool' );
            const igCls      = byId( 'ignored-cls' );
            const maskCls    = byId( 'masked-cls' );
            const noAnimAttr = byId( 'no-anim-attr' );
            const noAnimCls  = byId( 'no-anim-cls' );
            const noAnimSel  = byId( 'no-anim-sel' );
            const yesAnim    = byId( 'yes-anim' );

            for( const [ i, el ] of [ root, kept, igBool, igCls, maskCls, noAnimAttr, noAnimCls, noAnimSel, yesAnim ].entries())
            {
                mockElementLayout( el, { left : 10, top : i * 40, width : 200, height : 30 });
            }

            ( noAnimAttr as unknown as { getAnimations : () => unknown[] }).getAnimations = () => [
                {
                    transitionProperty : 'opacity',
                    playState          : 'running',
                    effect             : { getKeyframes : () => [ { opacity : '0' }, { opacity : '1' } ] }
                }
            ];

            let transCalls = 0;
            eachRunningTransitionKeyframes( noAnimAttr, () => { transCalls++ });
            expect( transCalls ).toBe( 0 );

            const res = scanViewport( root, {
                styleRegistry  : new StyleRegistry(),
                noAnimSelector : '.lottie-box'
            });

            expect( isIgnoredNode( kept )).toBe( false );
            expect( isIgnoredNode( igBool )).toBe( true );
            expect( isIgnoredNode( igCls )).toBe( true );
            expect( shouldMaskElement( maskCls )).toBe( true );
            expect( isNoAnimNode( noAnimAttr )).toBe( true );
            expect( isNoAnimNode( noAnimCls )).toBe( true );
            expect( isNoAnimNode( noAnimSel, '.lottie-box' )).toBe( true );
            expect( isNoAnimNode( yesAnim )).toBe( false );

            expect( findBoxForElement( res.boxes, res.elementById, kept )?.text ).toBe( 'Kept' );
            expect( findBoxForElement( res.boxes, res.elementById, igBool )).toBeUndefined();
            expect( findBoxForElement( res.boxes, res.elementById, igCls )).toBeUndefined();
            expect( findBoxForElement( res.boxes, res.elementById, maskCls )?.text ).toBe( '••••••••' );
            expect( findBoxForElement( res.boxes, res.elementById, noAnimAttr )?.text ).toBe( 'StaticAttr' );
            expect( findBoxForElement( res.boxes, res.elementById, noAnimCls )?.text ).toBe( 'StaticCls' );
            expect( findBoxForElement( res.boxes, res.elementById, noAnimSel )?.text ).toBe( 'StaticSel' );
            expect( res.animatedElements ).toEqual([ yesAnim ]);
        });

        it( 'captures rangeBounds, bgClip text with border-box backgroundClip + webkitTextFillColor, canvas WebP/JPEG downscaling, and scanViewportSliced parity', async () =>
        {
            document.body.innerHTML = `
                <div id="root" style="background-color: rgb(255, 255, 255);">
                    <input id="slider" type="range" min="0" max="1000" step="25" value="500" />
                    <span id="grad-txt" style="background-image: linear-gradient(90deg, #0ea5e9, #6366f1);">Gradient</span>
                    <canvas id="big-canvas" width="400" height="300"></canvas>
                </div>
            `;

            const root      = byId( 'root' );
            const slider    = byId( 'slider' ) as HTMLInputElement;
            const gradTxt   = byId( 'grad-txt' );
            const bigCanvas = byId( 'big-canvas' ) as HTMLCanvasElement;

            mockElementLayout( root, { left : 0, top : 0, width : 1000, height : 600 });
            mockElementLayout( slider, { left : 20, top : 20, width : 200, height : 24 });
            mockElementLayout( gradTxt, { left : 20, top : 60, width : 160, height : 28 });
            mockElementLayout( bigCanvas, { left : 20, top : 100, width : 400, height : 300 });

            const origGetContext = HTMLCanvasElement.prototype.getContext;
            const origToDataUrl  = HTMLCanvasElement.prototype.toDataURL;
            vi.spyOn( HTMLCanvasElement.prototype, 'getContext' ).mockImplementation( function( this: HTMLCanvasElement, kind: string )
            {
                if( kind === '2d' ){ return { drawImage : () => undefined } as unknown as CanvasRenderingContext2D }

                return origGetContext.call( this, kind as '2d' );
            });
            vi.spyOn( HTMLCanvasElement.prototype, 'toDataURL' ).mockImplementation( function( this: HTMLCanvasElement, mime?: string )
            {
                if( mime === 'image/png' ){ return 'data:image/png;base64,' + 'A'.repeat( 5000 ) }

                if( mime === 'image/webp' && this.width <= 200 ){ return 'data:image/webp;base64,SMALL' }

                if( mime === 'image/webp' || mime === 'image/jpeg' ){ return 'data:image/webp;base64,' + 'B'.repeat( 4000 ) }

                return origToDataUrl.call( this, mime );
            });

            const origGetCS = window.getComputedStyle.bind( window );
            vi.spyOn( window, 'getComputedStyle' ).mockImplementation(( el: Element, pseudo?: string | null ) =>
            {
                const base = origGetCS( el, pseudo );

                if( el === gradTxt )
                {
                    return new Proxy( base, {
                        get( target, prop, receiver )
                        {
                            if( prop === 'backgroundClip' ){ return 'border-box' }

                            if( prop === 'webkitBackgroundClip' ){ return 'text' }

                            if( prop === 'webkitTextFillColor' ){ return 'rgba(0, 0, 0, 0)' }

                            const val = Reflect.get( target, prop, receiver );

                            return typeof val === 'function' ? val.bind( target ) : val;
                        }
                    });
                }

                return base;
            });

            const reg    = new StyleRegistry();
            const sync   = scanViewport( root, { styleRegistry : reg, captureCanvas : true, maxInlineAssetBytes : 1024 });
            const sliced = await scanViewportSliced( root, { styleRegistry : new StyleRegistry(), captureCanvas : true, maxInlineAssetBytes : 1024 }, undefined, 0 );

            const sliderBox = findBoxForElement( sync.boxes, sync.elementById, slider )!;
            const gradBox   = findBoxForElement( sync.boxes, sync.elementById, gradTxt )!;
            const canvasBox = findBoxForElement( sync.boxes, sync.elementById, bigCanvas )!;
            const gradStyle = reg.getStyle( gradBox.styleId );

            expect( sliderBox.rangeBounds ).toBe( '0|1000|25' );
            expect( sliderBox.value ).toBe( '500' );
            expect( gradStyle?.bgClip ).toBe( 'text' );
            expect( gradStyle?.textFillColor ).toBe( 'rgba(0, 0, 0, 0)' );
            expect( canvasBox.src ).toBe( 'data:image/webp;base64,SMALL' );
            expect( sliced.boxes.map(( b ) => b.tag )).toEqual( sync.boxes.map(( b ) => b.tag ));
        });

        it( 'captures Phase R2 masks, flexbox/grid, overflowX/Y clip flags, Color 4 transparency, SVG <use> sprites + ignore fix, <dialog>::backdrop, srcset & <picture> media', () =>
        {
            // Arrange
            document.head.innerHTML = `
                <style>
                    #modal-dlg::backdrop { background-color: rgba(15, 23, 42, 0.75); }
                </style>
            `;
            document.body.innerHTML = `
                <svg id="sprite-sheet" style="display: none;">
                    <symbol id="ext-badge" viewBox="0 0 24 24"><path d="M2 2 L22 22"/><g class="replay-ignore"><rect width="4" height="4"/></g></symbol>
                </svg>
                <div id="r2-root">
                    <div id="masked-icon"></div>
                    <div id="rev-flex"><span id="rev-child">First</span></div>
                    <div id="grid-box">GridText</div>
                    <div id="clip-x">ClipX</div>
                    <div id="oklch-clear"></div>
                    <svg id="icon-svg"><use href="#ext-badge"></use></svg>
                    <picture id="pic">
                        <source id="src-hi" media="(min-width: 1200px)" srcset="https://res.cloudinary.com/demo/image/upload/w_1200,f_auto,q_auto/hero.jpg 1200w">
                        <source id="src-lo" media="(max-width: 1199px)" srcset="https://res.cloudinary.com/demo/image/upload/w_600,f_auto,q_auto/hero-sm.jpg 1x, https://res.cloudinary.com/demo/image/upload/w_1200,f_auto/hero.jpg 2x">
                        <img id="pic-img" srcset="https://res.cloudinary.com/demo/image/upload/w_400,f_auto/fallback.jpg 1x" alt="Hero">
                    </picture>
                    <dialog id="modal-dlg" open>Modal Content</dialog>
                </div>
            `;
            const root       = document.getElementById( 'r2-root' )!;
            const masked     = document.getElementById( 'masked-icon' )!;
            const revFlex    = document.getElementById( 'rev-flex' )!;
            const revChild   = document.getElementById( 'rev-child' )!;
            const gridBox    = document.getElementById( 'grid-box' )!;
            const clipX      = document.getElementById( 'clip-x' )!;
            const oklchClear = document.getElementById( 'oklch-clear' )!;
            const iconSvg    = document.getElementById( 'icon-svg' )!;
            const picImg     = document.getElementById( 'pic-img' )!;
            const modalDlg   = document.getElementById( 'modal-dlg' )!;

            mockElementLayout( root, { left : 0, top : 0, width : 900, height : 700 });
            mockElementLayout( masked, { left : 10, top : 10, width : 24, height : 24 });
            mockElementLayout( revFlex, { left : 10, top : 40, width : 160, height : 30 });
            mockElementLayout( revChild, { left : 80, top : 40, width : 60, height : 30 });
            mockElementLayout( gridBox, { left : 10, top : 80, width : 160, height : 40 });
            mockElementLayout( clipX, { left : 10, top : 130, width : 160, height : 40 });
            mockElementLayout( oklchClear, { left : 10, top : 180, width : 50, height : 20 });
            mockElementLayout( iconSvg, { left : 10, top : 210, width : 24, height : 24 });
            mockElementLayout( picImg, { left : 10, top : 250, width : 300, height : 180 });
            mockElementLayout( modalDlg, { left : 200, top : 150, width : 400, height : 220 });

            vi.stubGlobal( 'matchMedia', vi.fn(( q: string ) => ({ matches : q.includes( 'max-width: 1199px' ) })) as unknown as typeof window.matchMedia );

            const origMatches = Element.prototype.matches;
            vi.spyOn( Element.prototype, 'matches' ).mockImplementation( function( this: Element, sel: string )
            {
                if( sel.includes( ':modal' ) && this === modalDlg ){ return true }

                try { return origMatches.call( this, sel ) }
                catch { return false }
            });

            const origGetStyle = window.getComputedStyle;
            vi.spyOn( window, 'getComputedStyle' ).mockImplementation(( el: Element, pseudo?: string | null ) =>
            {
                const base = origGetStyle.call( window, el, pseudo );

                if( el === modalDlg && pseudo === '::backdrop' )
                {
                    return new Proxy( base, {
                        get : ( t, p ) => p === 'backgroundColor' ? 'rgba(15, 23, 42, 0.75)' : Reflect.get( t, p )
                    });
                }

                const map = new Map<Element, Record<string, string>>([
                    [ masked, { webkitMaskImage : 'url("https://cdn.example.com/mask.svg")', webkitMaskSize : 'contain', maskComposite : 'exclude', backgroundColor : 'transparent' } ],
                    [ revFlex, { display : 'flex', flexDirection : 'row-reverse', flexWrap : 'wrap', backgroundColor : 'rgb(241, 245, 249)' } ],
                    [ gridBox, { display : 'grid', justifyItems : 'center', alignContent : 'space-between' } ],
                    [ clipX, { overflowX : 'clip', overflowY : 'visible', overflow : 'clip visible' } ],
                    [ oklchClear, { backgroundColor : 'oklch(0.7 0.2 240 / 0%)' } ],
                    [ picImg, { objectFit : 'cover', objectPosition : '25% 75%' } ]
                ]);
                const ov = !pseudo ? map.get( el ) : undefined;

                if( ov )
                {
                    return new Proxy( base, {
                        get : ( t, p ) => ( typeof p === 'string' && p in ov ? ov[ p ] : Reflect.get( t, p ))
                    });
                }

                return base;
            });

            // Act
            const reg     = new StyleRegistry();
            const scanned = scanViewport( root, { styleRegistry : reg });
            const styles  = reg.exportStyles();

            const maskedBox  = findBoxForElement( scanned.boxes, scanned.elementById, masked )!;
            const revFlexBox = findBoxForElement( scanned.boxes, scanned.elementById, revFlex )!;
            const revChildBx = findBoxForElement( scanned.boxes, scanned.elementById, revChild )!;
            const gridVisual = findBoxForElement( scanned.boxes, scanned.elementById, gridBox )!;
            const clipXBox   = findBoxForElement( scanned.boxes, scanned.elementById, clipX )!;
            const svgBox     = findBoxForElement( scanned.boxes, scanned.elementById, iconSvg )!;
            const imgBox     = findBoxForElement( scanned.boxes, scanned.elementById, picImg )!;
            const dlgBox     = findBoxForElement( scanned.boxes, scanned.elementById, modalDlg )!;
            const dlgIdx     = scanned.boxes.findIndex(( b ) => b.id === dlgBox.id );
            const backdropBx = scanned.boxes[ dlgIdx - 1 ];

            // Assert
            expect( maskedBox ).toBeDefined();
            expect( resolveEffectiveStyleRecord( maskedBox.styleId, styles ).maskImage ).toBe( 'url("https://cdn.example.com/mask.svg")' );
            expect( resolveEffectiveStyleRecord( maskedBox.styleId, styles ).maskComposite ).toBe( 'exclude' );
            expect( resolveEffectiveStyleRecord( revFlexBox.styleId, styles ).flexDirection ).toBe( 'row-reverse' );
            expect( revChildBx.inline ).toBeUndefined();
            expect( resolveEffectiveStyleRecord( gridVisual.styleId, styles ).display ).toBe( 'grid' );
            expect( resolveEffectiveStyleRecord( gridVisual.styleId, styles ).justifyItems ).toBe( 'center' );
            expect( clipXBox.clipX ).toBe( true );
            expect( clipXBox.clipY ).toBeUndefined();
            expect( clipXBox.clip ).toBeUndefined();
            expect( findBoxForElement( scanned.boxes, scanned.elementById, oklchClear )).toBeUndefined();
            expect( svgBox.svg ).toContain( 'id="ext-badge"' );
            expect( svgBox.svg ).toContain( '<path' );
            expect( svgBox.svg ).not.toContain( 'replay-ignore' );
            expect( imgBox.src ).toBe( 'https://res.cloudinary.com/demo/image/upload/w_600,f_auto,q_auto/hero-sm.jpg' );
            expect( resolveEffectiveStyleRecord( imgBox.styleId, styles ).objectPosition ).toBe( '25% 75%' );
            expect( dlgBox.fixed ).toBe( true );
            expect( Number( resolveEffectiveStyleRecord( dlgBox.styleId, styles ).zIndex )).toBeGreaterThanOrEqual( 2147483600 );
            expect( backdropBx?.parentId ).toBeUndefined();
            expect( backdropBx?.fixed ).toBe( true );
            expect( scanned.pseudoIds.has( backdropBx!.id )).toBe( true );
        });

        it( 'preserves pre-wrap newlines, captures R2 text/form CSS props, synthesizes ::marker, aligns table-cell, traverses open Shadow DOM & same-origin iframe with cross-origin fallback', () =>
        {
            // Arrange
            document.head.innerHTML = `<style>li::marker { color: red; } summary::marker { color: blue; }</style>`;
            document.body.innerHTML = `
                <div id="r2-dom">
                    <pre id="pre-txt">Line 1\n  Line 2</pre>
                    <input id="ph-input" placeholder="Search">
                    <ul id="ul-list"><li id="ul-li">BulletItem</li></ul>
                    <ol id="ol-list" reversed start="5"><li id="ol-li">OrdItem</li></ol>
                    <details id="det-closed"><summary id="sum-closed">Toggle</summary></details>
                    <table><tr><td id="td-mid">CellText</td></tr></table>
                    <progress id="prog" value="45" max="100"></progress>
                    <meter id="mtr" min="0" max="10" low="3" high="8" optimum="9" value="7"></meter>
                    <hr id="divider">
                    <div id="shadow-host"></div>
                    <iframe id="same-frame"></iframe>
                    <iframe id="xorig-frame"></iframe>
                </div>
            `;
            const root       = document.getElementById( 'r2-dom' )!;
            const preTxt     = document.getElementById( 'pre-txt' )!;
            const phInput    = document.getElementById( 'ph-input' )!;
            const ulLi       = document.getElementById( 'ul-li' )!;
            const olLi       = document.getElementById( 'ol-li' )!;
            const sumClosed  = document.getElementById( 'sum-closed' )!;
            const tdMid      = document.getElementById( 'td-mid' )!;
            const prog       = document.getElementById( 'prog' )!;
            const mtr        = document.getElementById( 'mtr' )!;
            const divider    = document.getElementById( 'divider' )!;
            const shadowHost = document.getElementById( 'shadow-host' )!;
            const shadowRoot = shadowHost.attachShadow({ mode : 'open' });
            shadowRoot.innerHTML = '<span id="sh-badge">InsideShadow</span>';
            const shBadge = shadowRoot.getElementById( 'sh-badge' )!;

            const sameFrame  = document.getElementById( 'same-frame' ) as HTMLIFrameElement;
            const xorigFrame = document.getElementById( 'xorig-frame' ) as HTMLIFrameElement;
            sameFrame.contentDocument!.body.innerHTML = '<div id="if-card">InsideFrame</div>';
            const ifCard = sameFrame.contentDocument!.getElementById( 'if-card' )!;
            Object.defineProperty( xorigFrame, 'contentDocument', {
                get : () => null
            });
            Object.defineProperty( xorigFrame, 'contentWindow', {
                value : {
                    get document(): Document { throw new DOMException( 'Blocked cross-origin frame', 'SecurityError' ) }
                }
            });

            mockElementLayout( root, { left : 0, top : 0, width : 900, height : 900 });
            mockElementLayout( preTxt, { left : 10, top : 10, width : 200, height : 40 });
            mockElementLayout( phInput, { left : 10, top : 60, width : 180, height : 32 });
            mockElementLayout( ulLi, { left : 30, top : 100, width : 120, height : 20 });
            mockElementLayout( olLi, { left : 30, top : 130, width : 120, height : 20 });
            mockElementLayout( sumClosed, { left : 20, top : 160, width : 120, height : 20 });
            mockElementLayout( tdMid, { left : 10, top : 190, width : 120, height : 60 });
            mockElementLayout( prog, { left : 10, top : 260, width : 160, height : 14 });
            mockElementLayout( mtr, { left : 10, top : 280, width : 160, height : 14 });
            mockElementLayout( divider, { left : 10, top : 300, width : 200, height : 2 });
            mockElementLayout( shadowHost, { left : 10, top : 310, width : 180, height : 40 });
            mockElementLayout( shBadge, { left : 12, top : 314, width : 100, height : 24 });
            mockElementLayout( sameFrame, { left : 10, top : 360, width : 240, height : 80 });
            mockElementLayout( ifCard, { left : 8, top : 8, width : 140, height : 30 });
            mockElementLayout( xorigFrame, { left : 10, top : 460, width : 240, height : 80 });

            const origGetStyle = window.getComputedStyle;
            vi.spyOn( window, 'getComputedStyle' ).mockImplementation(( el: Element, pseudo?: string | null ) =>
            {
                const base = origGetStyle.call( window, el, pseudo );

                if( pseudo === '::marker' && ( el === ulLi || el === olLi || el === sumClosed ))
                {
                    return new Proxy( base, {
                        get : ( t, p ) => p === 'content' ? 'normal' : ( p === 'color' ? 'rgb(51, 65, 85)' : Reflect.get( t, p ))
                    });
                }

                if( pseudo === '::placeholder' && el === phInput )
                {
                    return new Proxy( base, {
                        get : ( t, p ) => p === 'color' ? 'rgb(148, 163, 184)' : Reflect.get( t, p )
                    });
                }

                const map = new Map<Element, Record<string, string>>([
                    [ preTxt, { whiteSpace : 'pre-wrap', wordBreak : 'break-word', direction : 'rtl', writingMode : 'vertical-rl' } ],
                    [ phInput, { accentColor : 'rgb(14, 165, 233)', colorScheme : 'dark' } ],
                    [ ulLi, { listStyleType : 'disc' } ],
                    [ olLi, { listStyleType : 'decimal' } ],
                    [ tdMid, { display : 'table-cell', verticalAlign : 'middle' } ],
                    [ divider, { borderTop : '1px solid rgb(203, 213, 225)' } ]
                ]);
                const ov = !pseudo ? map.get( el ) : undefined;

                if( ov )
                {
                    return new Proxy( base, {
                        get : ( t, p ) => ( typeof p === 'string' && p in ov ? ov[ p ] : Reflect.get( t, p ))
                    });
                }

                return base;
            });

            // Act
            const reg     = new StyleRegistry();
            const scanned = scanViewport( root, { styleRegistry : reg });
            const styles  = reg.exportStyles();

            const preBox    = findBoxForElement( scanned.boxes, scanned.elementById, preTxt )!;
            const phBox     = findBoxForElement( scanned.boxes, scanned.elementById, phInput )!;
            const ulBox     = findBoxForElement( scanned.boxes, scanned.elementById, ulLi )!;
            const olBox     = findBoxForElement( scanned.boxes, scanned.elementById, olLi )!;
            const sumBox    = findBoxForElement( scanned.boxes, scanned.elementById, sumClosed )!;
            const tdBox     = findBoxForElement( scanned.boxes, scanned.elementById, tdMid )!;
            const progBox   = findBoxForElement( scanned.boxes, scanned.elementById, prog )!;
            const mtrBox    = findBoxForElement( scanned.boxes, scanned.elementById, mtr )!;
            const hrBox     = findBoxForElement( scanned.boxes, scanned.elementById, divider )!;
            const shBox     = findBoxForElement( scanned.boxes, scanned.elementById, shBadge )!;
            const sfBox     = findBoxForElement( scanned.boxes, scanned.elementById, sameFrame )!;
            const ifCardBox = findBoxForElement( scanned.boxes, scanned.elementById, ifCard )!;
            const xfBox     = findBoxForElement( scanned.boxes, scanned.elementById, xorigFrame )!;

            const markerOf = ( parentId: number ): string | undefined =>
                scanned.boxes.find(( b ) => b.parentId === parentId && scanned.pseudoIds.has( b.id ))?.text;

            // Assert
            expect( preBox.text ).toBe( 'Line 1\n  Line 2' );
            expect( resolveEffectiveStyleRecord( preBox.styleId, styles ).wordBreak ).toBe( 'break-word' );
            expect( resolveEffectiveStyleRecord( preBox.styleId, styles ).direction ).toBe( 'rtl' );
            expect( resolveEffectiveStyleRecord( preBox.styleId, styles ).writingMode ).toBe( 'vertical-rl' );
            expect( resolveEffectiveStyleRecord( phBox.styleId, styles ).placeholderColor ).toBe( 'rgb(148, 163, 184)' );
            expect( resolveEffectiveStyleRecord( phBox.styleId, styles ).accentColor ).toBe( 'rgb(14, 165, 233)' );
            expect( markerOf( ulBox.id )).toBe( '•' );
            expect( markerOf( olBox.id )).toBe( '5.' );
            expect( markerOf( sumBox.id )).toBe( '▶' );
            expect( resolveEffectiveStyleRecord( tdBox.styleId, styles ).display ).toBe( 'flex' );
            expect( resolveEffectiveStyleRecord( tdBox.styleId, styles ).alignItems ).toBe( 'center' );
            expect( progBox.value ).toBe( '45' );
            expect( progBox.rangeBounds ).toBe( '100' );
            expect( mtrBox.value ).toBe( '7' );
            expect( mtrBox.rangeBounds ).toBe( '0|10|3|8|9' );
            expect( hrBox.tag ).toBe( 'hr' );
            expect( shBox.text ).toBe( 'InsideShadow' );
            expect( sfBox.placeholderLabel ).toBeUndefined();
            expect( ifCardBox.parentId ).toBe( sfBox.id );
            expect( ifCardBox.x ).toBe( 8 );
            expect( xfBox.placeholderLabel ).toBe( 'IFRAME 240×80' );
        });
    });
});
