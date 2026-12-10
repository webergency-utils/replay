import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import
{
    REPLAY_EVENT_TYPE,
    REPLAY_FLAW_KIND,
    REPLAY_FLAW_PRIORITY
}
    from '../constants';
import
{
    FlawDetector,
    isFocusRingTransitionProperty,
    normalizeReplayError
}
    from '../flaws';
import type { FlawEmitMeta } from '../flaws';
import type
{
    ReplayFlawEvent,
    ReplayPatchEvent,
    VisualBox,
    VisualStyleRecord
}
    from '../types';

function createBox( overrides: Partial<VisualBox> & { id : number }): VisualBox
{
    const { id, ...rest } = overrides;

    return {
        id      : id,
        tag     : rest.tag ?? 'button',
        x       : rest.x ?? 20,
        y       : rest.y ?? 40,
        w       : rest.w ?? 120,
        h       : rest.h ?? 40,
        styleId : rest.styleId ?? 1,
        order   : rest.order ?? id,
        ...rest
    };
}

function stubSelectionText( text: string ): void
{
    vi.spyOn( window, 'getSelection' ).mockReturnValue({
        toString : () => text
    } as unknown as Selection );
}

describe( 'flaws (U5)', () =>
{
    let activeDetector: FlawDetector | null = null;
    let initialHref = '';

    beforeEach(() =>
    {
        vi.clearAllMocks();
        document.body.innerHTML = '';
        initialHref = window.location.href;
    });

    afterEach(() =>
    {
        activeDetector?.dispose();
        activeDetector = null;

        if( window.location.href !== initialHref )
        {
            window.history.replaceState( null, '', initialHref );
        }

        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    describe( 'normalizeReplayError & FlawDetector.normalizeError', () =>
    {
        it( 'normalizes onerror ErrorEvent payloads with stack, filename, lineno, and colno', () =>
        {
            // Arrange
            const runtimeErr = new TypeError( 'Cannot read properties of undefined (reading "price")' );
            runtimeErr.stack = 'TypeError: Cannot read properties\n    at Checkout (app.js:42:17)';
            const errorEvt = new ErrorEvent( 'error', {
                message  : runtimeErr.message,
                error    : runtimeErr,
                filename : 'https://app.example.com/app.js',
                lineno   : 42,
                colno    : 17
            });

            // Act
            const normalized = normalizeReplayError({
                source    : 'onerror',
                timestamp : 1250,
                event     : errorEvt
            });

            // Assert
            expect( normalized ).toEqual({
                type      : REPLAY_EVENT_TYPE.ERROR,
                timestamp : 1250,
                source    : 'onerror',
                message   : 'TypeError: Cannot read properties of undefined (reading "price")',
                stack     : runtimeErr.stack,
                filename  : 'https://app.example.com/app.js',
                lineno    : 42,
                colno     : 17
            });
        });

        it( 'normalizes onerror plain payloads when error instance is absent or empty', () =>
        {
            // Arrange
            const detector = new FlawDetector();
            activeDetector = detector;

            const plainEvent =
            {
                message  : 'Script error.',
                filename : 'https://cdn.example.com/vendor.js',
                lineno   : 0,
                colno    : 0
            };

            // Act
            const fromMessage = detector.normalizeError({
                source    : 'onerror',
                timestamp : 300,
                event     : plainEvent
            });
            const fromEmpty = FlawDetector.normalizeError({
                source    : 'onerror',
                timestamp : 310,
                event     : {}
            });

            // Assert
            expect( fromMessage.message ).toBe( 'Script error.' );
            expect( fromMessage.filename ).toBe( 'https://cdn.example.com/vendor.js' );
            expect( fromMessage.lineno ).toBe( 0 );
            expect( fromMessage.colno ).toBe( 0 );
            expect( fromEmpty.message ).toBe( 'Unknown error' );
        });

        it( 'normalizes unhandledrejection across Error, string, structured object, circular object, and primitive reasons', () =>
        {
            // Arrange
            const rejectionErr = new RangeError( 'Invalid currency precision' );
            rejectionErr.stack = 'RangeError: Invalid currency precision\n    at formatPrice (money.ts:11:5)';
            const circular: Record<string, unknown> = { label : 'loop' };
            circular.self = circular;

            // Act
            const fromError = normalizeReplayError({
                source    : 'unhandledrejection',
                timestamp : 500,
                event     : { reason : rejectionErr }
            });
            const fromString = normalizeReplayError({
                source    : 'unhandledrejection',
                timestamp : 510,
                event     : { reason : 'Gateway timeout' }
            });
            const fromObject = normalizeReplayError({
                source    : 'unhandledrejection',
                timestamp : 520,
                event     : { reason : { status : 503, retryable : true } }
            });
            const fromCircular = normalizeReplayError({
                source    : 'unhandledrejection',
                timestamp : 530,
                event     : { reason : circular }
            });
            const fromUndefined = normalizeReplayError({
                source    : 'unhandledrejection',
                timestamp : 540,
                event     : { reason : undefined }
            });

            // Assert
            expect( fromError.source ).toBe( 'unhandledrejection' );
            expect( fromError.message ).toBe( 'RangeError: Invalid currency precision' );
            expect( fromError.stack ).toBe( rejectionErr.stack );
            expect( fromString.message ).toBe( 'Gateway timeout' );
            expect( fromObject.message ).toBe( '{"status":503,"retryable":true}' );
            expect( fromCircular.message ).toBe( '[object Object]' );
            expect( fromUndefined.message ).toBe( 'Unhandled promise rejection' );
        });

        it( 'normalizes console.error argument arrays and extracts stack from embedded Error instances', () =>
        {
            // Arrange
            const apiErr = new Error( 'Token expired' );
            apiErr.stack = 'Error: Token expired\n    at refreshAuth (auth.ts:88:9)';

            // Act
            const withError = normalizeReplayError({
                source    : 'console.error',
                timestamp : 800,
                args      : [ '[Auth]', 'Failed refreshing session', apiErr, { attempt : 3 }, 401 ]
            });
            const emptyArgs = normalizeReplayError({
                source    : 'console.error',
                timestamp : 810,
                args      : []
            });

            // Assert
            expect( withError.source ).toBe( 'console.error' );
            expect( withError.message ).toBe( '[Auth] Failed refreshing session Error: Token expired {"attempt":3} 401' );
            expect( withError.stack ).toBe( apiErr.stack );
            expect( emptyArgs.message ).toBe( 'console.error' );
            expect( emptyArgs.stack ).toBeUndefined();
        });

        it( 'normalizes manual errors with cloned metadata across Error and string inputs', () =>
        {
            // Arrange
            const meta = { component : 'PricingCard', planId : 'pro-annual' };
            const manualErr = new Error( 'Stripe SDK failed to mount' );
            manualErr.stack = 'Error: Stripe SDK failed to mount\n    at mountCard (billing.ts:19:3)';

            // Act
            const fromErr = normalizeReplayError({
                source    : 'manual',
                timestamp : 1900,
                error     : manualErr,
                meta      : meta
            });
            meta.planId = 'mutated-after-call';
            const fromStr = normalizeReplayError({
                source    : 'manual',
                timestamp : 1950,
                error     : 'Manual designer annotation'
            });

            // Assert
            expect( fromErr.source ).toBe( 'manual' );
            expect( fromErr.message ).toBe( 'Error: Stripe SDK failed to mount' );
            expect( fromErr.stack ).toBe( manualErr.stack );
            expect( fromErr.meta ).toEqual({ component : 'PricingCard', planId : 'pro-annual' });
            expect( fromStr.message ).toBe( 'Manual designer annotation' );
            expect( fromStr.meta ).toBeUndefined();
        });

        it( 'normalizes edge-case error values including empty Error messages, stack-bearing objects, null, and booleans', () =>
        {
            // Arrange
            const namelessErr = new Error( '' );
            const customStackObj = { code : 'E_TIMEOUT', stack : 'CustomTimeout at net.ts:12:4' };

            // Act
            const onerrorEmptyErr = normalizeReplayError({
                source    : 'onerror',
                timestamp : 10,
                event     : { message : 'Fallback message', error : namelessErr }
            });
            const onerrorObjectErr = normalizeReplayError({
                source    : 'onerror',
                timestamp : 20,
                event     : { error : customStackObj }
            });
            const manualNull = normalizeReplayError({
                source    : 'manual',
                timestamp : 30,
                error     : null
            });
            const consolePrimitives = normalizeReplayError({
                source    : 'console.error',
                timestamp : 40,
                args      : [ undefined, null, false ]
            });

            // Assert
            expect( onerrorEmptyErr.message ).toBe( 'Error: Fallback message' );
            expect( onerrorObjectErr.message ).toContain( 'E_TIMEOUT' );
            expect( onerrorObjectErr.stack ).toBe( 'CustomTimeout at net.ts:12:4' );
            expect( manualNull.message ).toBe( 'Unknown error' );
            expect( consolePrimitives.message ).toBe( 'undefined null false' );
        });
    });

    describe( 'R11 high-priority repeated-non-clickable detection', () =>
    {
        it( 'emits high-priority R11 on the 3rd click and updates clickCount to 4 in-place on the 4th burst click (Covers AE5)', () =>
        {
            // Arrange
            stubSelectionText( '' );
            document.body.innerHTML = '<div class="card"><span class="pricing-badge">Save 20%</span></div>';
            const badge = document.querySelector( 'span.pricing-badge' )!;
            const emissions: Array<{ event : ReplayFlawEvent, meta : FlawEmitMeta }> = [];
            const detector = new FlawDetector({
                onFlaw : ( event, meta ) =>
                {
                    emissions.push({ event : event, meta : meta });
                }
            });
            activeDetector = detector;

            // Act
            const first = detector.recordClick({
                target    : badge,
                targetId  : 42,
                selector  : 'span.pricing-badge',
                x         : 200,
                y         : 120,
                timestamp : 1000
            });
            const second = detector.recordClick({
                target    : badge,
                targetId  : 42,
                selector  : 'span.pricing-badge',
                x         : 205,
                y         : 124,
                timestamp : 1280
            });
            const third = detector.recordClick({
                target    : badge,
                targetId  : 42,
                selector  : 'span.pricing-badge',
                x         : 208,
                y         : 126,
                timestamp : 1560
            });
            const fourth = detector.recordClick({
                target    : badge,
                targetId  : 42,
                selector  : 'span.pricing-badge',
                x         : 206,
                y         : 128,
                timestamp : 1850
            });

            // Assert
            expect( first ).toBeNull();
            expect( second ).toBeNull();
            expect( third ).not.toBeNull();
            expect( fourth ).toBe( third );
            expect( third ).toEqual({
                type       : REPLAY_EVENT_TYPE.FLAW,
                priority   : REPLAY_FLAW_PRIORITY.HIGH,
                kind       : REPLAY_FLAW_KIND.REPEATED_NON_CLICKABLE,
                timestamp  : 1560,
                x          : 208,
                y          : 126,
                clickCount : 4,
                targetId   : 42,
                selector   : 'span.pricing-badge'
            });
            expect( emissions ).toHaveLength( 2 );
            expect( emissions[ 0 ]?.meta.isContinuation ).toBe( false );
            expect( emissions[ 1 ]?.meta.isContinuation ).toBe( true );
        });

        it( 'suppresses R11 when triple-clicking a paragraph produces non-empty text selection', () =>
        {
            // Arrange
            document.body.innerHTML = '<p id="copy-para"> Enterprise SLA terms apply to annual seats. </p>';
            const paragraph = document.getElementById( 'copy-para' )!;
            const onFlaw = vi.fn();
            const detector = new FlawDetector({ onFlaw : onFlaw });
            activeDetector = detector;

            // Act
            stubSelectionText( '' );
            detector.recordClick({ target : paragraph, targetId : 7, x : 80, y : 90, timestamp : 100 });
            stubSelectionText( 'Enterprise' );
            detector.recordClick({ target : paragraph, targetId : 7, x : 82, y : 90, timestamp : 250 });
            stubSelectionText( 'Enterprise SLA terms apply to annual seats.' );
            const third = detector.recordClick({ target : paragraph, targetId : 7, x : 83, y : 91, timestamp : 400 });

            // Assert
            expect( third ).toBeNull();
            expect( onFlaw ).not.toHaveBeenCalled();
        });

        it( 'enforces Euclidean 30px radius and 1200ms window while isolating stray distant clicks', () =>
        {
            // Arrange
            stubSelectionText( '' );
            document.body.innerHTML = '<div id="banner">Promo Banner</div>';
            const banner = document.getElementById( 'banner' )!;
            const onFlaw = vi.fn();
            const detector = new FlawDetector({ onFlaw : onFlaw });
            activeDetector = detector;

            // Act
            detector.recordClick({ target : banner, targetId : 9, x : 100, y : 100, timestamp : 100 });
            detector.recordClick({ target : banner, targetId : 9, x : 120, y : 100, timestamp : 300 });
            const driftedOut = detector.recordClick({ target : banner, targetId : 9, x : 145, y : 100, timestamp : 500 });

            detector.recordClick({ target : banner, targetId : 9, x : 400, y : 400, timestamp : 2000 });
            detector.recordClick({ target : banner, targetId : 9, x : 405, y : 405, timestamp : 2500 });
            const expiredWindow = detector.recordClick({ target : banner, targetId : 9, x : 406, y : 406, timestamp : 3300 });

            detector.recordClick({ target : banner, targetId : 9, x : 10, y : 10, timestamp : 5000 });
            detector.recordClick({ target : banner, targetId : 9, x : 500, y : 300, timestamp : 5100 });
            detector.recordClick({ target : banner, targetId : 9, x : 510, y : 305, timestamp : 5250 });
            const clusteredAfterStray = detector.recordClick({ target : banner, targetId : 9, x : 515, y : 310, timestamp : 5400 });

            // Assert
            expect( driftedOut ).toBeNull();
            expect( expiredWindow ).toBeNull();
            expect( clusteredAfterStray ).not.toBeNull();
            expect( clusteredAfterStray?.clickCount ).toBe( 3 );
            expect( onFlaw ).toHaveBeenCalledTimes( 1 );
        });

        it( 'clears pending R11 click clusters when UI response, interactive focus, or URL change occurs mid-burst', () =>
        {
            // Arrange
            stubSelectionText( '' );
            document.body.innerHTML = '<div id="card">Card</div><input id="search-input" type="text" />';
            const card = document.getElementById( 'card' )!;
            const searchInput = document.getElementById( 'search-input' )!;
            const onFlaw = vi.fn();
            const detector = new FlawDetector({ onFlaw : onFlaw });
            activeDetector = detector;

            // Act
            detector.recordClick({ target : card, targetId : 3, x : 50, y : 50, timestamp : 100 });
            detector.recordClick({ target : card, targetId : 3, x : 52, y : 51, timestamp : 250 });
            detector.notifyFocus( searchInput );
            const afterInteractiveFocus = detector.recordClick({ target : card, targetId : 3, x : 53, y : 52, timestamp : 400 });

            detector.recordClick({ target : card, targetId : 3, x : 53, y : 52, timestamp : 550 });
            window.history.pushState( null, '', '#step-2' );
            const afterUrlChange = detector.recordClick({ target : card, targetId : 3, x : 54, y : 52, timestamp : 700 });

            // Assert
            expect( afterInteractiveFocus ).toBeNull();
            expect( afterUrlChange ).toBeNull();
            expect( onFlaw ).not.toHaveBeenCalled();
        });
    });

    describe( 'R12 low-priority dead-control detection & false-positive filters', () =>
    {
        it( 'emits low-priority R12 dead-control after 600ms when an enabled button produces no UI response (Covers AE5)', () =>
        {
            // Arrange
            vi.useFakeTimers();
            stubSelectionText( '' );
            document.body.innerHTML = '<button id="apply-coupon"><span>Apply Coupon</span></button>';
            const innerSpan = document.querySelector( '#apply-coupon span' )!;
            const onFlaw = vi.fn();
            let currentNow = 2000;
            const detector = new FlawDetector({
                onFlaw : onFlaw,
                now    : () => currentNow
            });
            activeDetector = detector;

            // Act
            const immediate = detector.recordClick({
                target              : innerSpan,
                targetId            : 16,
                interactiveTargetId : 15,
                selector            : 'button#apply-coupon',
                x                   : 140,
                y                   : 220,
                timestamp           : 2000
            });
            currentNow = 2599;
            vi.advanceTimersByTime( 599 );
            const countBeforeSettle = onFlaw.mock.calls.length;

            currentNow = 2600;
            vi.advanceTimersByTime( 1 );

            // Assert
            expect( immediate ).toBeNull();
            expect( countBeforeSettle ).toBe( 0 );
            expect( onFlaw ).toHaveBeenCalledTimes( 1 );
            expect( onFlaw.mock.calls[ 0 ]?.[ 0 ]).toEqual({
                type       : REPLAY_EVENT_TYPE.FLAW,
                priority   : REPLAY_FLAW_PRIORITY.LOW,
                kind       : REPLAY_FLAW_KIND.DEAD_CONTROL,
                timestamp  : 2600,
                x          : 140,
                y          : 220,
                clickCount : 1,
                targetId   : 15,
                selector   : 'button#apply-coupon'
            });
        });

        it( 'ignores self-focus and outline/shadow-only focus-ring patches so an unresponsive button STILL emits R12', () =>
        {
            // Arrange
            vi.useFakeTimers();
            stubSelectionText( '' );
            document.body.innerHTML = '<button id="dead-cta"><span class="label">Start Trial</span></button>';
            const button = document.getElementById( 'dead-cta' )!;
            const childLabel = button.querySelector( '.label' )!;
            const styles: Record<number, VisualStyleRecord> =
            {
                1 :
                {
                    bg      : 'rgb(37, 99, 235)',
                    color   : 'rgb(255, 255, 255)',
                    outline : 'none',
                    shadow  : 'none'
                },
                2 :
                {
                    bg      : 'rgb(37, 99, 235)',
                    color   : 'rgb(255, 255, 255)',
                    outline : '2px solid rgb(96, 165, 250)',
                    shadow  : '0 0 0 3px rgba(59, 130, 246, 0.45)'
                }
            };
            const restingBox = createBox({
                id      : 11,
                tag     : 'button',
                styleId : 1,
                text    : 'Start Trial'
            });
            const focusedRingBox = createBox({
                id      : 11,
                tag     : 'button',
                styleId : 2,
                text    : 'Start Trial'
            });
            const previousBoxes = new Map<number, VisualBox>([ [ 11, restingBox ] ]);
            const focusRingPatch: ReplayPatchEvent =
            {
                type      : REPLAY_EVENT_TYPE.PATCH,
                timestamp : 1020,
                upserts   : [ focusedRingBox ],
                moves     : [],
                removals  : []
            };
            const onFlaw = vi.fn();
            const detector = new FlawDetector({ onFlaw : onFlaw });
            activeDetector = detector;

            // Act
            detector.recordClick({
                target      : button,
                targetId    : 11,
                selector    : 'button#dead-cta',
                x           : 60,
                y           : 50,
                timestamp   : 1000,
                styleLookup : ( id ) => styles[ id ]
            });
            detector.notifyFocus( button );
            detector.notifyFocus( childLabel );
            detector.notifyPatch( focusRingPatch, {
                previousBoxes : previousBoxes,
                resolveStyle  : ( id ) => styles[ id ]
            });
            vi.advanceTimersByTime( 600 );

            // Assert
            expect( onFlaw ).toHaveBeenCalledTimes( 1 );
            expect( onFlaw.mock.calls[ 0 ]?.[ 0 ]?.kind ).toBe( REPLAY_FLAW_KIND.DEAD_CONTROL );
            expect( onFlaw.mock.calls[ 0 ]?.[ 0 ]?.timestamp ).toBe( 1600 );
        });

        it( 'does not cancel R11 rage-click clusters or 600ms R12 dead-control checks on lazy hoverStyleId-only upserts and retires click-count getters', () =>
        {
            // Arrange
            vi.useFakeTimers();
            stubSelectionText( '' );
            document.body.innerHTML = `
                <span id="dead-badge">Promo Badge</span>
                <button id="dead-hover-btn"><span class="icon">+</span></button>
            `;
            const badge = document.getElementById( 'dead-badge' )!;
            const button = document.getElementById( 'dead-hover-btn' )!;
            const styles: Record<number, VisualStyleRecord> =
            {
                1 :
                {
                    bg      : 'rgb(37, 99, 235)',
                    color   : 'rgb(255, 255, 255)',
                    outline : 'none'
                },
                2 :
                {
                    bg      : 'rgb(37, 99, 235)',
                    color   : 'rgb(255, 255, 255)',
                    outline : '2px solid rgb(96, 165, 250)'
                }
            };
            const previousBoxes = new Map<number, VisualBox>([
                [ 31, createBox({ id : 31, tag : 'span', styleId : 1, text : 'Promo Badge' }) ],
                [ 32, createBox({ id : 32, tag : 'button', styleId : 1, text : '+' }) ],
                [ 33, createBox({ id : 33, tag : 'span', styleId : 1, text : '+' }) ]
            ]);
            const onFlaw = vi.fn();
            const detector = new FlawDetector({ onFlaw : onFlaw });
            activeDetector = detector;

            // Act
            const pendingBefore = detector.hasPendingChecks;
            detector.recordClick({ target : badge, targetId : 31, selector : 'span#dead-badge', x : 90, y : 60, timestamp : 100 });
            detector.recordClick({ target : badge, targetId : 31, selector : 'span#dead-badge', x : 92, y : 62, timestamp : 220 });
            detector.notifyPatch(
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 260,
                    upserts   : [ createBox({ id : 31, tag : 'span', styleId : 1, hoverStyleId : 0, text : 'Promo Badge' }) ],
                    moves     : [],
                    removals  : []
                },
                { previousBoxes : previousBoxes }
            );
            const r11Third = detector.recordClick({ target : badge, targetId : 31, selector : 'span#dead-badge', x : 94, y : 63, timestamp : 340 });

            detector.recordClick({
                target      : button,
                targetId    : 32,
                selector    : 'button#dead-hover-btn',
                x           : 140,
                y           : 180,
                timestamp   : 1000,
                styleLookup : ( id ) => styles[ id ]
            });
            const pendingDuringR12 = detector.hasPendingChecks;

            detector.notifyPatch(
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 1120,
                    upserts   : [
                        createBox({ id : 32, tag : 'button', styleId : 1, hoverStyleId : 5, text : '+' }),
                        createBox({ id : 33, tag : 'span', styleId : 1, hoverStyleId : 0, text : '+' })
                    ],
                    moves    : [],
                    removals : []
                },
                { previousBoxes : previousBoxes }
            );
            detector.notifyPatch(
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 1200,
                    upserts   : [
                        createBox({ id : 32, tag : 'button', styleId : 2, hoverStyleId : 5, text : '+' })
                    ],
                    moves    : [],
                    removals : []
                },
                {
                    previousBoxes : previousBoxes,
                    resolveStyle  : ( id ) => styles[ id ]
                }
            );
            vi.advanceTimersByTime( 600 );
            const pendingAfterSettle = detector.hasPendingChecks;

            // Assert
            expect( 'getClickCounts' in detector ).toBe( false );
            expect( 'exportClickCounts' in detector ).toBe( false );
            expect( pendingBefore ).toBe( false );
            expect( pendingDuringR12 ).toBe( true );
            expect( pendingAfterSettle ).toBe( false );
            expect( r11Third ).not.toBeNull();
            expect( r11Third?.kind ).toBe( REPLAY_FLAW_KIND.REPEATED_NON_CLICKABLE );
            expect( onFlaw ).toHaveBeenCalledTimes( 2 );
            expect( onFlaw.mock.calls[ 0 ]?.[ 0 ]?.kind ).toBe( REPLAY_FLAW_KIND.REPEATED_NON_CLICKABLE );
            expect( onFlaw.mock.calls[ 1 ]?.[ 0 ]?.kind ).toBe( REPLAY_FLAW_KIND.DEAD_CONTROL );
        });

        it( 'cancels pending R12 checks when text/bg mutates, a modal mounts, hiddenIds/shownIds toggle, focus moves elsewhere, scroll fires, or URL changes', () =>
        {
            // Arrange
            vi.useFakeTimers();
            stubSelectionText( '' );
            document.body.innerHTML = `
                <button id="btn-bg">Color Feedback</button>
                <button id="btn-modal">Open Modal</button>
                <button id="btn-hide">Hide Banner</button>
                <button id="btn-show">Show Tooltip</button>
                <button id="btn-focus">Focus Input</button>
                <button id="btn-scroll">Scroll Down</button>
                <button id="btn-route">Navigate</button>
                <input id="modal-input" type="text" />
            `;
            const styles: Record<number, VisualStyleRecord> =
            {
                1 : { bg : 'rgb(37, 99, 235)', color : 'rgb(255, 255, 255)' },
                2 : { bg : 'rgb(22, 163, 74)', color : 'rgb(255, 255, 255)' }
            };
            const prevBoxes = new Map<number, VisualBox>([
                [ 21, createBox({ id : 21, styleId : 1, text : 'Color Feedback' }) ]
            ]);
            const onFlaw = vi.fn();
            const detector = new FlawDetector({ onFlaw : onFlaw });
            activeDetector = detector;

            // Act
            detector.recordClick({
                target    : document.getElementById( 'btn-bg' ),
                targetId  : 21,
                x         : 30,
                y         : 30,
                timestamp : 100
            });
            detector.notifyPatch(
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 180,
                    upserts   : [ createBox({ id : 21, styleId : 2, text : 'Color Feedback' }) ],
                    moves     : [],
                    removals  : []
                },
                {
                    previousBoxes : prevBoxes,
                    resolveStyle  : ( id ) => styles[ id ]
                }
            );

            detector.recordClick({
                target    : document.getElementById( 'btn-modal' ),
                targetId  : 22,
                x         : 30,
                y         : 80,
                timestamp : 200
            });
            detector.notifyPatch({
                type      : REPLAY_EVENT_TYPE.PATCH,
                timestamp : 260,
                upserts   : [ createBox({ id : 99, tag : 'div' }) ],
                moves     : [],
                removals  : []
            });

            detector.recordClick({
                target    : document.getElementById( 'btn-hide' ),
                targetId  : 26,
                x         : 30,
                y         : 105,
                timestamp : 270
            });
            detector.notifyPatch({
                type      : REPLAY_EVENT_TYPE.PATCH,
                timestamp : 285,
                upserts   : [],
                moves     : [],
                removals  : [],
                hiddenIds : [ 50 ]
            });

            detector.recordClick({
                target    : document.getElementById( 'btn-show' ),
                targetId  : 27,
                x         : 30,
                y         : 115,
                timestamp : 290
            });
            detector.notifyPatch({
                type      : REPLAY_EVENT_TYPE.PATCH,
                timestamp : 298,
                upserts   : [],
                moves     : [],
                removals  : [],
                shownIds  : [ 51 ]
            });

            detector.recordClick({
                target    : document.getElementById( 'btn-focus' ),
                targetId  : 23,
                x         : 30,
                y         : 130,
                timestamp : 300
            });
            detector.notifyFocus( document.getElementById( 'modal-input' ));

            detector.recordClick({
                target    : document.getElementById( 'btn-scroll' ),
                targetId  : 24,
                x         : 30,
                y         : 180,
                timestamp : 400
            });
            detector.notifyScroll();

            detector.recordClick({
                target    : document.getElementById( 'btn-route' ),
                targetId  : 25,
                x         : 30,
                y         : 230,
                timestamp : 500
            });
            window.history.pushState( null, '', '/checkout' );

            vi.advanceTimersByTime( 1000 );

            // Assert
            expect( onFlaw ).not.toHaveBeenCalled();
        });

        it( 'skips R12 scheduling for disabled controls, external/download/protocol/hash links, select, and native OS picker inputs', () =>
        {
            // Arrange
            vi.useFakeTimers();
            stubSelectionText( '' );
            document.body.innerHTML = `
                <button id="disabled-btn" disabled>Disabled</button>
                <fieldset disabled><button id="fieldset-btn">Fieldset Disabled</button></fieldset>
                <div id="aria-btn" role="button" aria-disabled="true"><span>Aria Disabled</span></div>
                <a id="blank-link" href="/terms" target="_blank">Terms</a>
                <a id="ext-link" href="https://external.example.com/pricing">External</a>
                <a id="mailto-link" href="mailto:help@example.com">Email</a>
                <a id="tel-link" href="tel:+15550100">Call</a>
                <a id="dl-link" href="/report.pdf" download>Download</a>
                <a id="hash-link" href="#faq-section">FAQ</a>
                <section id="faq-section">FAQ Content</section>
                <select id="plan-select"><option value="pro">Pro</option></select>
                <input id="date-picker" type="date" />
                <input id="file-picker" type="file" />
                <input id="color-picker" type="color" />
            `;
            const ids =
            [
                'disabled-btn',
                'fieldset-btn',
                'aria-btn',
                'blank-link',
                'ext-link',
                'mailto-link',
                'tel-link',
                'dl-link',
                'hash-link',
                'plan-select',
                'date-picker',
                'file-picker',
                'color-picker'
            ];
            const onFlaw = vi.fn();
            const detector = new FlawDetector({ onFlaw : onFlaw });
            activeDetector = detector;

            // Act
            for( let i = 0; i < ids.length; i++ )
            {
                const el = document.getElementById( ids[ i ]! )!;
                detector.recordClick({
                    target    : el,
                    targetId  : 100 + i,
                    x         : 40,
                    y         : 40 + i * 10,
                    timestamp : 100 + i * 20
                });
            }

            vi.advanceTimersByTime( 2000 );

            // Assert
            expect( onFlaw ).not.toHaveBeenCalled();
            expect( detector.hasPendingChecks ).toBe( false );
        });

        it( 'cancels in-flight R12 timers cleanly on reset() and dispose()', () =>
        {
            // Arrange
            vi.useFakeTimers();
            stubSelectionText( '' );
            document.body.innerHTML = '<button id="temp-btn">Save</button>';
            const button = document.getElementById( 'temp-btn' )!;
            const onFlaw = vi.fn();
            const detector = new FlawDetector({ onFlaw : onFlaw });
            activeDetector = detector;

            // Act
            detector.recordClick({
                target    : button,
                targetId  : 77,
                x         : 25,
                y         : 25,
                timestamp : 100
            });
            const pendingBeforeReset = detector.hasPendingChecks;
            detector.reset();
            vi.advanceTimersByTime( 800 );

            // Assert
            expect( pendingBeforeReset ).toBe( true );
            expect( detector.hasPendingChecks ).toBe( false );
            expect( onFlaw ).not.toHaveBeenCalled();
        });

        it( 'handles notifyInput, notifyAnimation, notifyUiResponse, notifyUrlChange, duplicate control clicks, text-change patches, and javascript:/# links', () =>
        {
            // Arrange
            vi.useFakeTimers();
            stubSelectionText( '' );
            document.body.innerHTML = `
                <button id="btn-a">Submit</button>
                <a id="js-link" href="javascript:void(0)">Dead JS Link</a>
                <a id="empty-hash" href="#">Dead Hash</a>
                <a id="empty-href" href="">Empty Href</a>
            `;
            const btnA = document.getElementById( 'btn-a' )!;
            const jsLink = document.getElementById( 'js-link' )!;
            const emptyHash = document.getElementById( 'empty-hash' )!;
            const emptyHref = document.getElementById( 'empty-href' )!;
            const prevBoxes = new Map<number, VisualBox>([
                [ 1, createBox({ id : 1, styleId : 1, text : 'Submit' }) ]
            ]);
            const onFlaw = vi.fn();
            const detector = new FlawDetector({
                thresholds   : { deadControlSettleMs : 500 },
                resolveStyle : () => ({ bg : 'rgb(0, 0, 0)' }),
                onFlaw       : onFlaw
            });
            activeDetector = detector;

            // Act
            detector.notifyFocus( null );
            detector.notifyPatch({
                type      : REPLAY_EVENT_TYPE.PATCH,
                timestamp : 10,
                upserts   : [],
                moves     : [],
                removals  : []
            });

            detector.recordClick({ target : btnA, targetId : 1, x : 10, y : 10, timestamp : 50 });
            detector.recordClick({ target : btnA, targetId : 1, x : 12, y : 12, timestamp : 100 });
            detector.notifyPatch(
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 110,
                    upserts   : [ createBox({ id : 1, styleId : 1, text : 'Submit' }) ],
                    moves     : [],
                    removals  : []
                },
                { previousBoxes : prevBoxes }
            );
            detector.notifyPatch(
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 150,
                    upserts   : [ createBox({ id : 1, styleId : 1, text : 'Submitting...' }) ],
                    moves     : [],
                    removals  : []
                },
                { previousBoxes : prevBoxes }
            );

            detector.recordClick({ target : btnA, targetId : 1, x : 10, y : 10, timestamp : 200 });
            detector.notifyInput();

            detector.recordClick({ target : btnA, targetId : 1, x : 10, y : 10, timestamp : 250 });
            detector.notifyAnimation();

            detector.recordClick({ target : btnA, targetId : 1, x : 10, y : 10, timestamp : 300 });
            detector.notifyUiResponse();

            detector.recordClick({ target : btnA, targetId : 1, x : 10, y : 10, timestamp : 350 });
            detector.notifyUrlChange();

            detector.recordClick({ target : jsLink, targetId : 2, x : 20, y : 20, timestamp : 400 });
            detector.recordClick({ target : emptyHash, targetId : 3, x : 30, y : 30, timestamp : 410 });
            detector.recordClick({ target : emptyHref, targetId : 4, x : 40, y : 40, timestamp : 420 });
            vi.advanceTimersByTime( 600 );

            // Assert
            expect( detector.thresholds.deadControlSettleMs ).toBe( 500 );
            expect( onFlaw ).toHaveBeenCalledTimes( 3 );
        });

        it( 'classifies outline, outline-*, and box-shadow transition property names as focus-ring transitions while allowing real visual properties (KTD5)', () =>
        {
            // Arrange
            const focusProps  = [ 'outline', 'outline-color', 'outline-offset', 'outline-width', 'box-shadow', ' BOX-SHADOW ' ];
            const visualProps = [ undefined, '', 'transform', 'opacity', 'background-color', 'width' ];

            // Act
            const focusResults  = focusProps.map(( prop ) => isFocusRingTransitionProperty( prop ));
            const visualResults = visualProps.map(( prop ) => isFocusRingTransitionProperty( prop ));

            // Assert
            expect( focusResults.every(( flag ) => flag === true )).toBe( true );
            expect( visualResults.every(( flag ) => flag === false )).toBe( true );
        });

        it( 'treats self-patches matching hoverStyleId or adding only focus-ring outline/shadow on top of hoverStyleId as non-meaningful so R12 dead-control still fires', () =>
        {
            // Arrange
            vi.useFakeTimers();
            stubSelectionText( '' );
            document.body.innerHTML = '<button id="hover-dead-btn" type="button">Dead Hover CTA</button>';
            const button = document.getElementById( 'hover-dead-btn' )!;
            const styles: Record<number, VisualStyleRecord> =
            {
                1 : { bg : 'rgb(30, 41, 59)', color : 'rgb(255, 255, 255)' },
                2 : { bg : 'rgb(37, 99, 235)', color : 'rgb(255, 255, 255)' },
                3 : { bg : 'rgb(37, 99, 235)', color : 'rgb(255, 255, 255)', outline : '2px solid rgb(96, 165, 250)' }
            };
            const prevBoxes = new Map<number, VisualBox>([
                [ 11, createBox({ id : 11, tag : 'button', styleId : 1, hoverStyleId : 2, text : 'Dead Hover CTA' }) ]
            ]);
            const onFlaw   = vi.fn();
            const detector = new FlawDetector({
                resolveStyle : ( id ) => styles[ id ],
                onFlaw       : onFlaw
            });
            activeDetector = detector;

            // Act
            detector.recordClick({
                target    : button,
                targetId  : 11,
                x         : 40,
                y         : 24,
                timestamp : 100
            });
            detector.notifyPatch(
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 112,
                    upserts   : [ createBox({ id : 11, tag : 'button', styleId : 2, hoverStyleId : 2, text : 'Dead Hover CTA' }) ],
                    moves     : [],
                    removals  : []
                },
                { previousBoxes : prevBoxes }
            );
            detector.notifyPatch(
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 120,
                    upserts   : [ createBox({ id : 11, tag : 'button', styleId : 3, hoverStyleId : 3, text : 'Dead Hover CTA' }) ],
                    moves     : [],
                    removals  : []
                },
                { previousBoxes : prevBoxes }
            );
            vi.advanceTimersByTime( 650 );

            // Assert
            expect( onFlaw ).toHaveBeenCalledTimes( 1 );
            expect( onFlaw.mock.calls[ 0 ]?.[ 0 ]?.kind ).toBe( REPLAY_FLAW_KIND.DEAD_CONTROL );
        });
    });
    describe( 'R12 scoping under unrelated background activity', () =>
    {
        const setup = ( opts: ConstructorParameters<typeof FlawDetector>[ 0 ] = {}) =>
        {
            vi.useFakeTimers();
            stubSelectionText( '' );
            document.body.innerHTML = '<button id="cta">Dead CTA</button>';
            const onFlaw   = vi.fn();
            const detector = new FlawDetector({ onFlaw : onFlaw, ...opts });
            activeDetector = detector;
            detector.recordClick({
                target    : document.getElementById( 'cta' ),
                targetId  : 10,
                selector  : 'button#cta',
                x         : 40,
                y         : 40,
                timestamp : 1000
            });

            return { detector, onFlaw };
        };
        const patchOf = ( partial: Partial<ReplayPatchEvent> ): ReplayPatchEvent => (
            { type : REPLAY_EVENT_TYPE.PATCH, timestamp : 1400, upserts : [], moves : [], removals : [], ...partial }
        );

        it( 'keeps the dead-control timer when unrelated existing boxes restyle, move, or animate within the 300ms response window', () =>
        {
            // Arrange
            const { detector, onFlaw } = setup({ isRelatedBox : ( id ) => id === 5 });
            const previousBoxes        = new Map<number, VisualBox>([
                [ 10, createBox({ id : 10, tag : 'button', styleId : 1, text : 'Dead CTA' }) ],
                [ 77, createBox({ id : 77, tag : 'span', styleId : 1, text : '12:00:01' }) ],
                [ 88, createBox({ id : 88, tag : 'div', styleId : 1 }) ]
            ]);

            // Act: unrelated ticker text/restyle, unrelated move, and unrelated spinner animation all inside 300ms
            vi.advanceTimersByTime( 50 );
            detector.notifyPatch(
                patchOf({ timestamp : 1050, upserts : [ createBox({ id : 77, tag : 'span', styleId : 2, text : '12:00:02' }) ] }),
                { previousBoxes : previousBoxes }
            );
            vi.advanceTimersByTime( 50 );
            detector.notifyPatch(
                patchOf({ timestamp : 1100, moves : [ { id : 88, x : 10, y : 20, w : 30, h : 30 } as never ] }),
                { previousBoxes : previousBoxes }
            );
            vi.advanceTimersByTime( 50 );
            detector.notifyAnimation( 99 );
            const stillPendingAt150ms = detector.hasPendingChecks;

            vi.advanceTimersByTime( 500 );

            // Assert
            expect( stillPendingAt150ms ).toBe( true );
            expect( onFlaw ).toHaveBeenCalledTimes( 1 );
            expect( onFlaw.mock.calls[ 0 ]?.[ 0 ]?.kind ).toBe( REPLAY_FLAW_KIND.DEAD_CONTROL );
        });

        it( 'keeps the dead-control timer when unrelated existing boxes restyle or move after the immediate response window', () =>
        {
            // Arrange
            const { detector, onFlaw } = setup();
            const previousBoxes        = new Map<number, VisualBox>([ [ 77, createBox({ id : 77, tag : 'span', styleId : 1 }) ] ]);

            // Act
            vi.advanceTimersByTime( 350 );
            detector.notifyPatch( patchOf({ upserts : [ createBox({ id : 77, tag : 'span', styleId : 2 }) ] }), { previousBoxes : previousBoxes });
            detector.notifyPatch( patchOf({ moves : [ { id : 77, x : 5, y : 6, w : 10, h : 10 } as never ] }), { previousBoxes : new Map() });
            vi.advanceTimersByTime( 260 );

            // Assert
            expect( onFlaw ).toHaveBeenCalledTimes( 1 );
            expect( onFlaw.mock.calls[ 0 ]?.[ 0 ]?.kind ).toBe( REPLAY_FLAW_KIND.DEAD_CONTROL );
        });

        it( 'still cancels the timer for related restyles, newly mounted boxes, structural changes, and unscoped moves', () =>
        {
            // Arrange
            const cases: Array<[ ReplayPatchEvent, Map<number, VisualBox> | undefined ]> =
            [
                [ patchOf({ upserts : [ createBox({ id : 10, styleId : 2 }) ] }), new Map([ [ 10, createBox({ id : 10, styleId : 1 }) ] ]) ],
                [ patchOf({ upserts : [ createBox({ id : 90, tag : 'div' }) ] }), new Map() ],
                [ patchOf({ hiddenIds : [ 4 ] }), new Map() ],
                [ patchOf({ moves : [ { id : 77, x : 1, y : 1, w : 1, h : 1 } as never ] }), undefined ]
            ];

            for( const [ patch, previousBoxes ] of cases )
            {
                const { detector, onFlaw } = setup();

                // Act
                vi.advanceTimersByTime( 350 );
                detector.notifyPatch( patch, previousBoxes ? { previousBoxes : previousBoxes } : undefined );
                vi.advanceTimersByTime( 400 );

                // Assert
                expect( onFlaw ).not.toHaveBeenCalled();
                activeDetector?.dispose();
                vi.clearAllTimers();
            }
        });

        it( 'treats DOM-related ancestor boxes as affected through isRelatedBox but ignores unrelated ids', () =>
        {
            // Arrange
            const { detector, onFlaw } = setup({ isRelatedBox : ( id ) => id === 5 });
            const previousBoxes        = new Map<number, VisualBox>([
                [ 5, createBox({ id : 5, tag : 'div', styleId : 1 }) ],
                [ 77, createBox({ id : 77, tag : 'div', styleId : 1 }) ]
            ]);

            // Act
            vi.advanceTimersByTime( 350 );
            detector.notifyPatch( patchOf({ upserts : [ createBox({ id : 77, tag : 'div', styleId : 2 }) ] }), { previousBoxes : previousBoxes });
            const stillPending = detector.hasPendingChecks;
            detector.notifyPatch( patchOf({ upserts : [ createBox({ id : 5, tag : 'div', styleId : 2 }) ] }), { previousBoxes : previousBoxes });
            vi.advanceTimersByTime( 400 );

            // Assert
            expect( stillPending ).toBe( true );
            expect( detector.hasPendingChecks ).toBe( false );
            expect( onFlaw ).not.toHaveBeenCalled();
        });

        it( 'ignores unrelated animations and late scrolls but cancels on early scroll, target animation, and untargeted animation', () =>
        {
            // Arrange
            const late = setup();

            // Act
            vi.advanceTimersByTime( 350 );
            late.detector.notifyAnimation( 99 );
            late.detector.notifyScroll();
            const latePending = late.detector.hasPendingChecks;

            const early = setup();
            const targ  = setup();
            const anon  = setup();
            early.detector.notifyScroll();
            targ.detector.notifyAnimation( 10 );
            anon.detector.notifyAnimation();

            // Assert
            expect( latePending ).toBe( true );
            expect( early.detector.hasPendingChecks ).toBe( false );
            expect( targ.detector.hasPendingChecks ).toBe( false );
            expect( anon.detector.hasPendingChecks ).toBe( false );
            late.detector.dispose();
            early.detector.dispose();
            targ.detector.dispose();
            anon.detector.dispose();
        });

        it( 'excludes text/email inputs, textareas, labels targeting skipped controls, contenteditable elements, textbox roles, and quoted named-anchor links from R12 dead-control', () =>
        {
            // Arrange
            vi.useFakeTimers();
            stubSelectionText( '' );
            document.body.innerHTML = `
                <input id="txt-in" type="text" />
                <input id="eml-in" type="email" />
                <label id="lbl-in" for="txt-in">Email label</label>
                <textarea id="area-in"></textarea>
                <div id="ce-in" contenteditable="true">Editable</div>
                <div id="role-tb" role="textbox" tabindex="0">Custom box</div>
                <a name='sec"quote]\\anchor'>Anchor</a>
                <a id="hash-lnk" href='#sec"quote]\\anchor'>Jump</a>
            `;
            const onFlaw   = vi.fn();
            const detector = new FlawDetector({ onFlaw : onFlaw });
            activeDetector = detector;
            const ids = [ 'txt-in', 'eml-in', 'lbl-in', 'area-in', 'ce-in', 'role-tb', 'hash-lnk' ];

            // Act
            ids.forEach(( id, idx ) =>
            {
                detector.recordClick({
                    target    : document.getElementById( id ),
                    targetId  : idx + 1,
                    selector  : `#${ id }`,
                    x         : 20 + idx * 100,
                    y         : 20,
                    timestamp : 100 + idx * 10
                });
            });
            vi.advanceTimersByTime( 1000 );

            // Assert
            expect( detector.hasPendingChecks ).toBe( false );
            expect( onFlaw ).not.toHaveBeenCalled();
        });
    });
});
