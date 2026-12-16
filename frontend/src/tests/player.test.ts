import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import * as ReplayIndex from '../index';
import * as StateFolderModule from '../state-folder';
import
{
    compressReplayFrame,
    createSessionDictionaryState,
    encodeReplayFrame,
    isGzipBytes
}
    from '../codec';
import
{
    DEFAULT_INPUT_PIN_COALESCE_MS,
    REPLAY_CAPTURE_MODE,
    REPLAY_EVENT_OPCODE,
    REPLAY_EVENT_TYPE,
    REPLAY_FLAW_KIND,
    REPLAY_FLAW_PRIORITY,
    REPLAY_PROTOCOL_VERSION,
    REPLAY_WIRE_MODE
}
    from '../constants';
import { createPlayer } from '../index';
import type { ReplayPlayer } from '../player';
import
{
    installMockResizeObserver,
    mockElementLayout,
    readShadowComputedStyle,
    stubCompressionStreams
}
    from './mocks/browser-apis';
import type
{
    DecodedReplayFrame,
    ReplayAnimationEvent,
    ReplayBinaryInput,
    ReplayEvent,
    ReplayFrameInput,
    ReplayRecording,
    ReplayStats,
    SessionDictionaryState,
    VisualBox
}
    from '../types';

function createBox( overrides: Partial<VisualBox> & { id : number }): VisualBox
{
    const { id, ...rest } = overrides;

    return {
        id      : id,
        tag     : rest.tag ?? 'div',
        x       : rest.x ?? 0,
        y       : rest.y ?? 0,
        w       : rest.w ?? 120,
        h       : rest.h ?? 40,
        styleId : rest.styleId ?? 1,
        order   : rest.order ?? id,
        ...rest
    };
}

function createStats( overrides: Partial<ReplayStats> = {}): ReplayStats
{
    return {
        totalDomNodes  : overrides.totalDomNodes ?? 12,
        capturedBoxes  : overrides.capturedBoxes ?? 4,
        skippedNodes   : overrides.skippedNodes ?? 8,
        uniqueStyles   : overrides.uniqueStyles ?? 2,
        eventCount     : overrides.eventCount ?? 4,
        errorCount     : overrides.errorCount ?? 0,
        estimatedBytes : overrides.estimatedBytes ?? 512
    };
}

function createRecording(
    events: ReplayEvent[],
    overrides: Partial<Omit<DecodedReplayFrame, 'version' | 'events'>> = {},
    sessionDict?: SessionDictionaryState
): ReplayRecording
{
    const maxTs = events.reduce(( acc, ev ) =>
    {
        const end = ev.type === REPLAY_EVENT_TYPE.ANIMATION
            ? ev.timestamp + ev.duration
            : ev.timestamp;

        return Math.max( acc, end );
    }, 0 );

    const decoded: DecodedReplayFrame =
    {
        version   : REPLAY_PROTOCOL_VERSION,
        createdAt : overrides.createdAt ?? 1700000000000,
        duration  : overrides.duration ?? maxTs,
        styles    : overrides.styles ?? { 1 : { bg : 'rgb(30, 41, 59)', color : 'rgb(248, 250, 252)' } },
        events    : events,
        stats     : overrides.stats ?? createStats({ eventCount : events.length }),
        ...overrides
    };

    return encodeReplayFrame( decoded, sessionDict );
}

describe( 'ReplayPlayer (U6 Protocol v3 Video Stage & Scrubber Pins)', () =>
{
    let activePlayers: ReplayPlayer[]        = [];
    let cleanupCallbacks: Array<() => void>  = [];

    beforeEach(() =>
    {
        activePlayers    = [];
        cleanupCallbacks = [];
        document.head.replaceChildren();
        document.body.replaceChildren();
        Object.defineProperty( window, 'innerWidth', { value : 1024, configurable : true });
        Object.defineProperty( window, 'innerHeight', { value : 768, configurable : true });
    });

    afterEach(() =>
    {
        for( const player of activePlayers )
        {
            player.destroy();
        }

        for( const fn of cleanupCallbacks )
        {
            fn();
        }

        vi.useRealTimers();
        vi.restoreAllMocks();
        document.head.replaceChildren();
        document.body.replaceChildren();
    });

    it( 'Covers U6 / AE5 Happy Path: renders an uninspectable v3 stage, chronological 5-tier priority-z-indexed scrubber pins with lazy/fallback tooltips and zero INPUT.value leakage, exits Flaw-Reel on outside pin clicks, and keeps Flaw-Reel (2) scoped to ERROR and FLAW', () =>
    {
        // Arrange
        const host     = document.createElement( 'div' );
        const tierHost = document.createElement( 'div' );
        document.body.appendChild( host );
        document.body.appendChild( tierHost );

        const secretValue = 'SuperSecretPassword!99';
        const burstEvents: ReplayEvent[] = [];

        for( let i = 0; i < 10; i++ )
        {
            burstEvents.push({
                type      : REPLAY_EVENT_TYPE.INPUT,
                timestamp : 1000 + i * 100,
                targetId  : 2,
                value     : `${secretValue}-${i}`,
                ...( i === 0 ? { selector : 'input[name="password"]' } : {})
            });
        }

        const recording = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 12,
                    skippedNodes  : 2,
                    boxes :
                    [
                        createBox({ id : 1, tag : 'button', x : 20, y : 20, w : 140, h : 40, styleId : 2, hoverStyleId : 3, text : 'Checkout', interactive : true }),
                        createBox({ id : 2, tag : 'input', x : 20, y : 80, w : 220, h : 36, styleId : 1, inputType : 'password', placeholder : 'Password' }),
                        createBox({ id : 3, tag : 'div', x : 20, y : 140, w : 160, h : 40, styleId : 1, interactive : true, text : 'Custom Control' }),
                        createBox({ id : 4, tag : 'div', x : 20, y : 200, w : 200, h : 60, styleId : 1, text : 'Static Card' })
                    ]
                },
                {
                    type      : REPLAY_EVENT_TYPE.CLICK,
                    timestamp : 400,
                    x         : 60,
                    y         : 36,
                    targetId  : 1,
                    selector  : 'button.checkout-cta'
                },
                ...burstEvents,
                {
                    type      : REPLAY_EVENT_TYPE.CLICK,
                    timestamp : 2400,
                    x         : 60,
                    y         : 36,
                    targetId  : 1
                },
                {
                    type      : REPLAY_EVENT_TYPE.INPUT,
                    timestamp : 3800,
                    targetId  : 2,
                    value     : `${secretValue}-followup`
                },
                {
                    type      : REPLAY_EVENT_TYPE.CLICK,
                    timestamp : 4200,
                    x         : 60,
                    y         : 155,
                    targetId  : 3
                },
                {
                    type      : REPLAY_EVENT_TYPE.CLICK,
                    timestamp : 4600,
                    x         : 60,
                    y         : 220,
                    targetId  : 4
                },
                {
                    type       : REPLAY_EVENT_TYPE.FLAW,
                    timestamp  : 7500,
                    kind       : REPLAY_FLAW_KIND.REPEATED_NON_CLICKABLE,
                    priority   : REPLAY_FLAW_PRIORITY.HIGH,
                    x          : 80,
                    y          : 220,
                    clickCount : 4,
                    targetId   : 4
                },
                {
                    type      : REPLAY_EVENT_TYPE.ERROR,
                    timestamp : 12000,
                    source    : 'onerror',
                    message   : 'Checkout Crash'
                }
            ],
            {
                duration : 15000,
                styles :
                {
                    1 : { color : 'rgb(248, 250, 252)', fontSize : '14px' },
                    2 : { ext : [ 1 ], bg : 'rgb(37, 99, 235)' },
                    3 : { ext : [ 1 ], bg : 'rgb(29, 78, 216)' }
                }
            }
        );

        const fiveTierRecording = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 6,
                    skippedNodes  : 0,
                    boxes :
                    [
                        createBox({ id : 1, tag : 'input', x : 20, y : 20, w : 180, h : 36 }),
                        createBox({ id : 2, tag : 'button', x : 20, y : 80, w : 120, h : 36, interactive : true })
                    ]
                },
                {
                    type      : REPLAY_EVENT_TYPE.INPUT,
                    timestamp : 500,
                    targetId  : 1,
                    value     : 'NeverShowThisInputText'
                },
                {
                    type      : REPLAY_EVENT_TYPE.CLICK,
                    timestamp : 1000,
                    x         : 40,
                    y         : 90,
                    targetId  : 2
                },
                {
                    type       : REPLAY_EVENT_TYPE.FLAW,
                    timestamp  : 1500,
                    kind       : REPLAY_FLAW_KIND.DEAD_CONTROL,
                    priority   : REPLAY_FLAW_PRIORITY.LOW,
                    x          : 40,
                    y          : 90,
                    clickCount : 1,
                    targetId   : 2
                },
                {
                    type       : REPLAY_EVENT_TYPE.FLAW,
                    timestamp  : 2000,
                    kind       : REPLAY_FLAW_KIND.REPEATED_NON_CLICKABLE,
                    priority   : REPLAY_FLAW_PRIORITY.HIGH,
                    x          : 40,
                    y          : 90,
                    clickCount : 3,
                    targetId   : 2
                },
                {
                    type      : REPLAY_EVENT_TYPE.ERROR,
                    timestamp : 2500,
                    source    : 'onerror',
                    message   : 'Tier 5 Boom'
                }
            ],
            { duration : 4000 }
        );

        // Act
        const player     = createPlayer( host, recording, { flawReel : true });
        const tierPlayer = createPlayer( tierHost, fiveTierRecording );
        activePlayers.push( player, tierPlayer );

        const stageEl      = player.shadowRoot.querySelector( '[data-replay-stage]' ) as HTMLElement;
        const stageBoxes   = Array.from( stageEl.querySelectorAll( '[data-box-id]' )) as HTMLElement[];
        const pinButtons   = Array.from( player.shadowRoot.querySelectorAll( '[data-pin-kind]' )) as HTMLButtonElement[];
        const flawReelBtn  = Array.from( player.shadowRoot.querySelectorAll( 'button' )).find(( b ) => ( b.textContent ?? '' ).includes( 'Flaw-Reel' ));
        const inspectBtn   = Array.from( player.shadowRoot.querySelectorAll( 'button' )).find(( b ) => ( b.textContent ?? '' ).includes( 'Inspect' ));
        const flawWindows  = player.getFlawWindows();

        player.nextFlaw();
        const timeAtFirstFlaw = player.currentTime;
        player.nextFlaw();
        const timeAtSecondFlaw = player.currentTime;
        player.prevFlaw();
        const timeBackAtFirstFlaw = player.currentTime;

        const initialFlawReelActive = player.flawReel;
        const outsideInputPin       = pinButtons[ 1 ]!;
        outsideInputPin.click();
        const timeAfterOutsidePinClick     = player.currentTime;
        const flawReelAfterOutsidePinClick = player.flawReel;

        player.setFlawReel( true );
        const errorPin = pinButtons[ pinButtons.length - 1 ]!;
        errorPin.click();
        const timeAfterInsidePinClick     = player.currentTime;
        const flawReelAfterInsidePinClick = player.flawReel;

        const tierPins = Array.from( tierPlayer.shadowRoot.querySelectorAll( '[data-pin-kind]' )) as HTMLButtonElement[];

        // Assert
        expect( DEFAULT_INPUT_PIN_COALESCE_MS ).toBe( 1500 );
        expect( inspectBtn ).toBeUndefined();
        expect( player.shadowRoot.querySelector( '[data-replay-action="inspect"]' )).toBeNull();
        expect( player.shadowRoot.querySelectorAll( '[data-selector]' ).length ).toBe( 0 );
        expect( player.shadowRoot.querySelectorAll( '[data-orig-id]' ).length ).toBe( 0 );
        expect( 'inspectMode' in ( player as unknown as Record<string, unknown> )).toBe( false );
        expect( 'setInspectMode' in ( player as unknown as Record<string, unknown> )).toBe( false );
        expect( 'inspectBox' in ( player as unknown as Record<string, unknown> )).toBe( false );
        expect( 'getInspectedMetrics' in ( player as unknown as Record<string, unknown> )).toBe( false );

        expect( stageBoxes.length ).toBe( 4 );

        for( const boxEl of stageBoxes )
        {
            const tokens = boxEl.className.trim().length > 0 ? boxEl.className.trim().split( /\s+/ ) : [];
            expect( tokens.every(( token ) => /^r-s\d+$/.test( token ))).toBe( true );
            expect( boxEl.dataset.boxId ).toBeDefined();
            expect( boxEl.dataset.styleId ).toBeDefined();
            expect( boxEl.hasAttribute( 'data-selector' )).toBe( false );
            expect( boxEl.hasAttribute( 'data-orig-id' )).toBe( false );
        }

        expect( stageEl.querySelector( '[data-box-id="1"]' )?.getAttribute( 'data-hover-style-id' )).toBe( '3' );

        expect( pinButtons.map(( p ) => p.getAttribute( 'data-pin-kind' ))).toEqual([
            'click',
            'input',
            'click',
            'input',
            'click',
            'click',
            'flaw',
            'error'
        ]);

        const pinLeftPcts = pinButtons.map(( p ) => parseFloat( p.style.left ));

        for( let i = 1; i < pinLeftPcts.length; i++ )
        {
            expect( pinLeftPcts[ i ]! ).toBeGreaterThanOrEqual( pinLeftPcts[ i - 1 ]! );
        }

        expect( pinButtons[ 0 ]?.title ).toContain( 'button.checkout-cta' );
        expect( pinButtons[ 1 ]?.title ).toContain( 'input[name="password"]' );
        expect( pinButtons[ 2 ]?.title ).toContain( 'button' );
        expect( pinButtons[ 3 ]?.title ).toContain( 'input' );
        expect( pinButtons[ 4 ]?.title ).toContain( 'control' );
        expect( pinButtons[ 5 ]?.title ).toContain( 'element' );
        expect( pinButtons[ 6 ]?.title ).toContain( 'element' );
        expect( pinButtons[ 7 ]?.title ).toContain( 'Checkout Crash' );

        for( const pinBtn of [ ...pinButtons, ...tierPins ])
        {
            expect( pinBtn.title ).not.toContain( secretValue );
            expect( pinBtn.title ).not.toContain( 'NeverShowThisInputText' );
        }

        expect( tierPins.map(( p ) => Number( p.style.zIndex ))).toEqual([ 1, 2, 3, 4, 5 ]);
        expect( Number( tierPins[ 4 ]!.style.zIndex )).toBeGreaterThan( Number( tierPins[ 3 ]!.style.zIndex ));
        expect( Number( tierPins[ 3 ]!.style.zIndex )).toBeGreaterThan( Number( tierPins[ 2 ]!.style.zIndex ));
        expect( Number( tierPins[ 2 ]!.style.zIndex )).toBeGreaterThan( Number( tierPins[ 1 ]!.style.zIndex ));
        expect( Number( tierPins[ 1 ]!.style.zIndex )).toBeGreaterThan( Number( tierPins[ 0 ]!.style.zIndex ));

        expect( flawReelBtn?.textContent ).toContain( 'Flaw-Reel (2)' );
        expect( flawWindows.length ).toBe( 2 );
        expect( flawWindows.flatMap(( w ) => w.pins ).length ).toBe( 2 );
        expect( timeAtFirstFlaw ).toBe( 7500 );
        expect( timeAtSecondFlaw ).toBe( 12000 );
        expect( timeBackAtFirstFlaw ).toBe( 7500 );

        expect( initialFlawReelActive ).toBe( true );
        expect( timeAfterOutsidePinClick ).toBe( 1000 );
        expect( flawReelAfterOutsidePinClick ).toBe( false );
        expect( timeAfterInsidePinClick ).toBe( 12000 );
        expect( flawReelAfterInsidePinClick ).toBe( true );
    });

    it( 'Covers U6 / AE3 Complete Computed Hover Reset: disables resting .r-s<id> and [data-style-id] rules during hover via :not([data-hover-style-id][data-replay-hover="true"]), supports hoverStyleId: 0 complete reset, and mounts resting opacity: 0 boxes when hover omits opacity', () =>
    {
        // Arrange
        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const recording = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 8,
                    skippedNodes  : 0,
                    boxes :
                    [
                        createBox({
                            id           : 1,
                            tag          : 'button',
                            x            : 20,
                            y            : 20,
                            w            : 180,
                            h            : 44,
                            styleId      : 2,
                            hoverStyleId : 3,
                            text         : 'Ghost Hover Reset'
                        }),
                        createBox({
                            id           : 2,
                            tag          : 'div',
                            x            : 20,
                            y            : 80,
                            w            : 180,
                            h            : 44,
                            styleId      : 2,
                            hoverStyleId : 0,
                            text         : 'Zero Hover Reset'
                        }),
                        createBox({
                            id           : 3,
                            tag          : 'div',
                            x            : 20,
                            y            : 140,
                            w            : 180,
                            h            : 44,
                            styleId      : 4,
                            hoverStyleId : 5,
                            text         : 'Hover Reveal Tooltip'
                        })
                    ]
                },
                {
                    type       : REPLAY_EVENT_TYPE.HOVER,
                    timestamp  : 500,
                    targetId   : 1,
                    hoveredIds : [ 1, 2, 3 ]
                },
                {
                    type       : REPLAY_EVENT_TYPE.HOVER,
                    timestamp  : 1000,
                    targetId   : null,
                    hoveredIds : []
                }
            ],
            {
                duration : 1500,
                styles :
                {
                    1 :
                    {
                        opacity        : '0.6',
                        textDecoration : 'underline'
                    },
                    2 :
                    {
                        ext       : [ 1 ],
                        bg        : 'rgb(240, 240, 240)',
                        shadow    : '0 2px 4px rgba(0, 0, 0, 0.2)',
                        transform : 'translateY(2px)',
                        color     : 'rgb(15, 23, 42)'
                    },
                    3 :
                    {
                        color : 'rgb(255, 255, 255)'
                    },
                    4 :
                    {
                        opacity : '0',
                        bg      : 'rgb(34, 197, 94)'
                    },
                    5 :
                    {
                        bg    : 'rgb(22, 163, 74)',
                        color : 'rgb(255, 255, 255)'
                    }
                }
            }
        );

        // Act
        const player = createPlayer( host, recording );
        activePlayers.push( player );

        const styleSheetText = player.shadowRoot.querySelector( 'style[data-replay-scoped-styles="1"]' )?.textContent ?? '';
        const box1El         = player.shadowRoot.querySelector( '[data-box-id="1"]' ) as HTMLElement;
        const box2El         = player.shadowRoot.querySelector( '[data-box-id="2"]' ) as HTMLElement;
        const box3AtRest     = player.shadowRoot.querySelector( '[data-box-id="3"]' );

        const rest1Computed = readShadowComputedStyle( box1El );
        const rest1Opacity  = rest1Computed.opacity;
        const rest1Bg       = rest1Computed.backgroundColor;
        const rest1Decor    = rest1Computed.textDecoration;

        player.seek( 500 );
        const box3OnHover    = player.shadowRoot.querySelector( '[data-box-id="3"]' ) as HTMLElement | null;
        const hover1Computed = readShadowComputedStyle( box1El );
        const hover1Opacity  = hover1Computed.opacity;
        const hover1Bg       = hover1Computed.backgroundColor;
        const hover1Shadow   = hover1Computed.boxShadow;
        const hover1Tf       = hover1Computed.transform;
        const hover1Decor    = hover1Computed.textDecoration;
        const hover1Color    = hover1Computed.color;

        const hover2Computed = readShadowComputedStyle( box2El );
        const hover2Attr     = box2El.getAttribute( 'data-hover-style-id' );
        const hover2Active   = box2El.getAttribute( 'data-replay-hover' );
        const hover2Opacity  = hover2Computed.opacity;
        const hover2Bg       = hover2Computed.backgroundColor;
        const hover2Decor    = hover2Computed.textDecoration;

        player.seek( 1000 );
        const box3AfterLeave = player.shadowRoot.querySelector( '[data-box-id="3"]' );
        const leave1Computed = readShadowComputedStyle( box1El );
        const leave1Opacity  = leave1Computed.opacity;
        const leave1Bg       = leave1Computed.backgroundColor;
        const leave1Decor    = leave1Computed.textDecoration;

        // Assert
        expect( styleSheetText ).toContain( ':not([data-hover-style-id][data-replay-hover="true"])' );
        expect( styleSheetText ).toContain( '[data-hover-style-id="3"][data-replay-hover="true"]' );
        expect( styleSheetText ).not.toContain( '[data-hover-style-id="0"][data-replay-hover="true"]' );

        expect( rest1Opacity ).toBe( '0.6' );
        expect( rest1Bg ).toBe( 'rgb(240, 240, 240)' );
        expect( rest1Decor ).toBe( 'underline' );
        expect( box3AtRest ).toBeNull();

        expect( hover1Opacity ).not.toBe( '0.6' );
        expect( hover1Bg ).not.toBe( 'rgb(240, 240, 240)' );
        expect( hover1Shadow ).not.toBe( '0 2px 4px rgba(0, 0, 0, 0.2)' );
        expect( hover1Tf ).not.toBe( 'translateY(2px)' );
        expect( hover1Decor ).not.toBe( 'underline' );
        expect( hover1Color ).toBe( 'rgb(255, 255, 255)' );

        expect( hover2Attr ).toBe( '0' );
        expect( hover2Active ).toBe( 'true' );
        expect( hover2Opacity ).not.toBe( '0.6' );
        expect( hover2Bg ).not.toBe( 'rgb(240, 240, 240)' );
        expect( hover2Decor ).not.toBe( 'underline' );

        expect( box3OnHover ).not.toBeNull();
        expect( box3OnHover?.getAttribute( 'data-replay-hover' )).toBe( 'true' );
        expect( box3OnHover?.textContent ).toBe( 'Hover Reveal Tooltip' );

        expect( box1El.hasAttribute( 'data-replay-hover' )).toBe( false );
        expect( leave1Opacity ).toBe( '0.6' );
        expect( leave1Bg ).toBe( 'rgb(240, 240, 240)' );
        expect( leave1Decor ).toBe( 'underline' );
        expect( box3AfterLeave ).toBeNull();
    });

    it( 'Covers U6 / AE1 Cyclic WAAPI Loop Playback & Mid-Cycle Seek: aligns paused inline modular interpolation and WAAPI duration/iterations/iterationStart/direction/currentTime/playbackRate across mid-cycle seek, setSpeed(2), play(), and pause()', () =>
    {
        // Arrange
        const rafQueue: FrameRequestCallback[] = [];
        vi.spyOn( performance, 'now' ).mockReturnValue( 1000 );
        vi.spyOn( window, 'requestAnimationFrame' ).mockImplementation(( cb: FrameRequestCallback ) =>
        {
            rafQueue.push( cb );

            return rafQueue.length;
        });
        vi.spyOn( window, 'cancelAnimationFrame' ).mockImplementation(() => {});

        type CapturedWaapiHandle =
            {
                target       : Element
                keyframes    : Keyframe[]
                options      : KeyframeAnimationOptions
                currentTime  : number
                playbackRate : number
                cancel       : ReturnType<typeof vi.fn>
            };

        const capturedHandles: CapturedWaapiHandle[] = [];
        const proto       = Element.prototype as unknown as { animate? : unknown };
        const origAnimate = proto.animate;
        proto.animate = function mockAnimate(
            this: Element,
            keyframes: Keyframe[],
            options: KeyframeAnimationOptions
        )
        {
            const handle: CapturedWaapiHandle =
            {
                target       : this,
                keyframes    : keyframes,
                options      : options,
                currentTime  : 0,
                playbackRate : 1,
                cancel       : vi.fn()
            };
            capturedHandles.push( handle );

            return handle;
        };
        cleanupCallbacks.push(() =>
        {
            proto.animate = origAnimate;
        });

        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const spinnerAnim: ReplayAnimationEvent =
        {
            type          : REPLAY_EVENT_TYPE.ANIMATION,
            targetId      : 1,
            timestamp     : 1000,
            duration      : 4000,
            periodMs      : 800,
            phaseOffsetMs : 200,
            alternate     : false,
            easing        : 'linear',
            keyframes :
            [
                { offset : 0, opacity : '0.2', transform : 'rotate(0deg)' },
                { offset : 1, opacity : '1', transform : 'rotate(360deg)' }
            ]
        };

        const pulseAnim: ReplayAnimationEvent =
        {
            type          : REPLAY_EVENT_TYPE.ANIMATION,
            targetId      : 2,
            timestamp     : 1000,
            duration      : 4000,
            periodMs      : 800,
            phaseOffsetMs : 200,
            alternate     : true,
            easing        : 'linear',
            keyframes :
            [
                { offset : 0, opacity : '0.2' },
                { offset : 1, opacity : '1' }
            ]
        };

        const recording = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 6,
                    skippedNodes  : 0,
                    boxes :
                    [
                        createBox({ id : 1, x : 40, y : 40, w : 32, h : 32 }),
                        createBox({ id : 2, x : 100, y : 40, w : 160, h : 32 })
                    ]
                },
                spinnerAnim,
                pulseAnim
            ],
            { duration : 6000 }
        );

        const player = createPlayer( host, recording );
        activePlayers.push( player );

        // Act
        // Seek paused mid-cycle to t=2100 (elapsed=1100, elapsed+phaseOffset=1300):
        // Normal (period=800): 1300 % 800 = 500 -> frac = 0.625 -> opacity = 0.2 + 0.8 * 0.625 = 0.7
        // Alternate (span=1600): 1300 % 1600 = 1300 > 800 -> frac = (1600 - 1300)/800 = 0.375 -> opacity = 0.2 + 0.8 * 0.375 = 0.5
        player.seek( 2100 );
        const spinnerEl          = player.shadowRoot.querySelector( '[data-box-id="1"]' ) as HTMLElement;
        const pulseEl            = player.shadowRoot.querySelector( '[data-box-id="2"]' ) as HTMLElement;
        const pausedSpinnerOp    = Number( spinnerEl.style.opacity );
        const pausedSpinnerRot   = spinnerEl.style.transform;
        const pausedPulseOp      = Number( pulseEl.style.opacity );
        const handlesWhilePaused = capturedHandles.length;

        player.setSpeed( 2 );
        player.play();
        const spinnerHandleAt2x = capturedHandles.find(( h ) => h.target === spinnerEl );
        const pulseHandleAt2x   = capturedHandles.find(( h ) => h.target === pulseEl );
        const rateAt2x          = spinnerHandleAt2x?.playbackRate;
        const currentTimeAt2x   = spinnerHandleAt2x?.currentTime;

        player.setSpeed( 4 );
        const latestSpinnerHandles = capturedHandles.filter(( h ) => h.target === spinnerEl );
        const activeSpinnerAt4x    = latestSpinnerHandles[ latestSpinnerHandles.length - 1 ];
        const rateAt4x             = activeSpinnerAt4x?.playbackRate;
        const currentTimeAt4x      = activeSpinnerAt4x?.currentTime;

        player.pause();
        const cancelCountOnPause = activeSpinnerAt4x?.cancel.mock.calls.length ?? 0;
        const postPauseSpinnerOp = Number( spinnerEl.style.opacity );
        const postPausePulseOp   = Number( pulseEl.style.opacity );

        // Assert
        expect( handlesWhilePaused ).toBe( 0 );
        expect( pausedSpinnerOp ).toBeCloseTo( 0.7, 5 );
        expect( pausedSpinnerRot ).toBe( 'rotate(225deg)' );
        expect( pausedPulseOp ).toBeCloseTo( 0.5, 5 );

        expect( spinnerHandleAt2x?.options ).toEqual({
            duration       : 800,
            iterations     : 5,
            iterationStart : 0.25,
            direction      : 'normal',
            easing         : 'linear',
            fill           : 'both'
        });
        expect( pulseHandleAt2x?.options ).toEqual({
            duration       : 800,
            iterations     : 5,
            iterationStart : 0.25,
            direction      : 'alternate',
            easing         : 'linear',
            fill           : 'both'
        });
        expect( rateAt2x ).toBe( 2 );
        expect( currentTimeAt2x ).toBe( 1100 );

        expect( rateAt4x ).toBe( 4 );
        expect( currentTimeAt4x ).toBe( 1100 );
        expect( cancelCountOnPause ).toBeGreaterThanOrEqual( 1 );
        expect( postPauseSpinnerOp ).toBeCloseTo( 0.7, 5 );
        expect( postPausePulseOp ).toBeCloseTo( 0.5, 5 );
    });

    it( 'Covers U6 / AE4 Standalone Continuous Unload Beacon & Error Paths: seeds nextExpectedFrameNumber on standalone fn > 1 continuous beacons, rejects non-v3 and corrupted gzip inputs without partial stage state, and culls off-viewport boxes while rebasing overflowing children', async () =>
    {
        // Arrange
        const beaconHost   = document.createElement( 'div' );
        const loadHost     = document.createElement( 'div' );
        const badCtorHost  = document.createElement( 'div' );
        const badAsyncHost = document.createElement( 'div' );
        document.body.appendChild( beaconHost );
        document.body.appendChild( loadHost );
        document.body.appendChild( badCtorHost );
        document.body.appendChild( badAsyncHost );

        const standaloneUnloadBeacon = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 8,
                    skippedNodes  : 0,
                    boxes :
                    [
                        createBox({ id : 1, x : 20, y : 20, w : 220, h : 48, text : 'Unload Beacon Mounted' }),
                        createBox({ id : 10, x : 20, y : 900, w : 200, h : 80 }),
                        createBox({ id : 11, parentId : 10, x : 20, y : -780, w : 160, h : 44, text : 'Overflowing Child Visible' })
                    ]
                },
                {
                    type      : REPLAY_EVENT_TYPE.ERROR,
                    timestamp : 800,
                    source    : 'onerror',
                    message   : 'Pagehide Fatal'
                }
            ],
            {
                duration        : 1500,
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-unload-beacon',
                frameNumber     : 3,
                sessionOffsetMs : 4000,
                truncatedUnload : true
            }
        );

        const gzipBeacon     = await compressReplayFrame( standaloneUnloadBeacon );
        const legacyV2Object = {
            v  : 2,
            ts : 1700000000000,
            d  : 1000,
            st : [ 4, 1, 0, 1, 0, 0, 0 ],
            e  : []
        } as unknown as ReplayRecording;
        const corruptGzip = new Uint8Array([ 0x1f, 0x8b, 0x08, 0x00, 0xff, 0x10 ]);

        // Act
        const beaconPlayer = createPlayer( beaconHost, standaloneUnloadBeacon );
        activePlayers.push( beaconPlayer );

        const loadPlayer = createPlayer( loadHost, []);
        activePlayers.push( loadPlayer );
        await loadPlayer.loadRecording( gzipBeacon );

        const createV2 = (): ReplayPlayer => createPlayer( badCtorHost, legacyV2Object );
        const appendV2 = (): void => beaconPlayer.appendChunk( legacyV2Object );

        const badAsyncPlayer = createPlayer( badAsyncHost, corruptGzip );
        activePlayers.push( badAsyncPlayer );

        const overflowingChildEl = beaconPlayer.shadowRoot.querySelector( '[data-box-id="11"]' ) as HTMLElement | null;

        // Assert
        expect( standaloneUnloadBeacon.fn ).toBe( 3 );
        expect( standaloneUnloadBeacon.sb ).toBeUndefined();
        expect( beaconPlayer.shadowRoot.querySelector( '[data-box-id="1"]' )?.textContent ).toBe( 'Unload Beacon Mounted' );
        expect( beaconPlayer.shadowRoot.querySelectorAll( '[data-pin-kind="error"]' ).length ).toBe( 1 );
        expect( loadPlayer.shadowRoot.querySelector( '[data-box-id="1"]' )?.textContent ).toBe( 'Unload Beacon Mounted' );

        expect( beaconPlayer.shadowRoot.querySelector( '[data-box-id="10"]' )).toBeNull();
        expect( overflowingChildEl ).not.toBeNull();
        expect( overflowingChildEl?.textContent ).toBe( 'Overflowing Child Visible' );
        expect( overflowingChildEl?.style.left ).toBe( '40px' );
        expect( overflowingChildEl?.style.top ).toBe( '120px' );

        expect( createV2 ).toThrow( /v:\s*3/i );
        expect( badCtorHost.childElementCount ).toBe( 0 );
        expect( appendV2 ).toThrow( /v:\s*3/i );
        await expect( badAsyncPlayer.ready ).rejects.toThrow();
        expect( badAsyncHost.childElementCount ).toBe( 0 );
        await expect( beaconPlayer.appendChunk( corruptGzip )).rejects.toThrow();
        expect( beaconPlayer.shadowRoot.querySelector( '[data-box-id="1"]' )?.textContent ).toBe( 'Unload Beacon Mounted' );
    });

    it( 'Covers U6 Incremental Multi-Chunk Gzip Streaming: appends 4 sequential v3 gzipped delta chunks without resetting currentTime or duplicating coalesced INPUT burst pins across chunk boundaries', async () =>
    {
        // Arrange
        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const sessionDict  = createSessionDictionaryState();
        const sharedStyles =
        {
            1 : { bg : 'rgb(30, 41, 59)', color : 'rgb(248, 250, 252)' }
        };

        const chunk1 = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 6,
                    skippedNodes  : 0,
                    boxes :
                    [
                        createBox({ id : 1, tag : 'button', x : 20, y : 20, w : 140, h : 40, interactive : true, text : 'Search' }),
                        createBox({ id : 2, tag : 'input', x : 20, y : 80, w : 240, h : 36, inputType : 'text' })
                    ]
                },
                {
                    type      : REPLAY_EVENT_TYPE.CLICK,
                    timestamp : 500,
                    x         : 50,
                    y         : 35,
                    targetId  : 1,
                    selector  : 'button#search-btn'
                },
                {
                    type      : REPLAY_EVENT_TYPE.INPUT,
                    timestamp : 1600,
                    targetId  : 2,
                    value     : 'r',
                    selector  : 'input#query'
                },
                {
                    type      : REPLAY_EVENT_TYPE.INPUT,
                    timestamp : 1750,
                    targetId  : 2,
                    value     : 're'
                },
                {
                    type      : REPLAY_EVENT_TYPE.INPUT,
                    timestamp : 1900,
                    targetId  : 2,
                    value     : 'rep'
                }
            ],
            {
                duration        : 2000,
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-4chunk',
                frameNumber     : 1,
                sessionOffsetMs : 0,
                styles          : sharedStyles
            },
            sessionDict
        );

        const chunk2 = createRecording(
            [
                {
                    type      : REPLAY_EVENT_TYPE.INPUT,
                    timestamp : 50,
                    targetId  : 2,
                    value     : 'repl'
                },
                {
                    type      : REPLAY_EVENT_TYPE.INPUT,
                    timestamp : 200,
                    targetId  : 2,
                    value     : 'repla'
                },
                {
                    type      : REPLAY_EVENT_TYPE.INPUT,
                    timestamp : 350,
                    targetId  : 2,
                    value     : 'replay'
                }
            ],
            {
                duration        : 2000,
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-4chunk',
                frameNumber     : 2,
                sessionOffsetMs : 2000,
                styles          : sharedStyles
            },
            sessionDict
        );

        const chunk3 = createRecording(
            [
                {
                    type      : REPLAY_EVENT_TYPE.INPUT,
                    timestamp : 500,
                    targetId  : 2,
                    value     : 'replay v3'
                },
                {
                    type       : REPLAY_EVENT_TYPE.FLAW,
                    timestamp  : 1200,
                    kind       : REPLAY_FLAW_KIND.DEAD_CONTROL,
                    priority   : REPLAY_FLAW_PRIORITY.LOW,
                    x          : 50,
                    y          : 35,
                    clickCount : 1,
                    targetId   : 1
                }
            ],
            {
                duration        : 2000,
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-4chunk',
                frameNumber     : 3,
                sessionOffsetMs : 4000,
                styles          : sharedStyles
            },
            sessionDict
        );

        const chunk4 = createRecording(
            [
                {
                    type      : REPLAY_EVENT_TYPE.ERROR,
                    timestamp : 800,
                    source    : 'unhandledrejection',
                    message   : 'Search Timeout'
                }
            ],
            {
                duration        : 2000,
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-4chunk',
                frameNumber     : 4,
                sessionOffsetMs : 6000,
                styles          : sharedStyles
            },
            sessionDict
        );

        const gz1 = await compressReplayFrame( chunk1 );
        const gz2 = await compressReplayFrame( chunk2 );
        const gz3 = await compressReplayFrame( chunk3 );
        const gz4 = await compressReplayFrame( chunk4 );

        // Act
        const player = createPlayer( host, gz1 );
        activePlayers.push( player );
        await player.ready;

        player.seek( 1200 );
        const pinsAfterChunk1 = Array.from( player.shadowRoot.querySelectorAll( '[data-pin-kind]' )).map(( el ) => el.getAttribute( 'data-pin-kind' ));

        await player.appendChunk( gz2 );
        const timeAfterChunk2 = player.currentTime;
        const pinsAfterChunk2 = Array.from( player.shadowRoot.querySelectorAll( '[data-pin-kind]' )).map(( el ) => el.getAttribute( 'data-pin-kind' ));

        await player.appendChunk( gz3 );
        const timeAfterChunk3 = player.currentTime;
        const pinsAfterChunk3 = Array.from( player.shadowRoot.querySelectorAll( '[data-pin-kind]' )).map(( el ) => el.getAttribute( 'data-pin-kind' ));

        await player.appendChunk( gz4 );
        const timeAfterChunk4 = player.currentTime;
        const finalPinEls     = Array.from( player.shadowRoot.querySelectorAll( '[data-pin-kind]' )) as HTMLButtonElement[];

        // Assert
        expect( isGzipBytes( gz1 )).toBe( true );
        expect( isGzipBytes( gz4 )).toBe( true );
        expect( pinsAfterChunk1 ).toEqual([ 'click', 'input' ]);
        expect( pinsAfterChunk2 ).toEqual([ 'click', 'input' ]);
        expect( pinsAfterChunk3 ).toEqual([ 'click', 'input', 'input', 'flaw' ]);
        expect( finalPinEls.map(( el ) => el.getAttribute( 'data-pin-kind' ))).toEqual([
            'click',
            'input',
            'input',
            'flaw',
            'error'
        ]);
        expect( finalPinEls[ 1 ]?.title ).toContain( 'input#query' );
        expect( finalPinEls[ 1 ]?.title ).not.toContain( 'replay' );
        expect( finalPinEls[ 2 ]?.title ).toContain( 'input' );
        expect( finalPinEls[ 2 ]?.title ).not.toContain( 'replay v3' );
        expect( timeAfterChunk2 ).toBe( 1200 );
        expect( timeAfterChunk3 ).toBe( 1200 );
        expect( timeAfterChunk4 ).toBe( 1200 );
        expect( player.duration ).toBe( 8000 );
        expect( player.getFlawWindows().flatMap(( w ) => w.pins ).length ).toBe( 2 );
    });

    it( 'Covers AE1 Stage Geometry: mounts pruned ancestor boxes via left/top with empty resting transform, dedicated text child, and deterministic [data-replay-hover]', () =>
    {
        // Arrange
        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const recording = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 20,
                    skippedNodes  : 14,
                    boxes :
                    [
                        createBox({
                            id      : 1,
                            tag     : 'section',
                            x       : 40,
                            y       : 50,
                            w       : 500,
                            h       : 300,
                            styleId : 1,
                            order   : 1
                        }),
                        createBox({
                            id           : 2,
                            parentId     : 1,
                            tag          : 'button',
                            x            : 140,
                            y            : 130,
                            w            : 180,
                            h            : 48,
                            styleId      : 1,
                            hoverStyleId : 2,
                            order        : 2,
                            text         : 'Place Order',
                            interactive  : true
                        }),
                        createBox({
                            id       : 3,
                            parentId : 999,
                            tag      : 'span',
                            x        : 60,
                            y        : 260,
                            w        : 220,
                            h        : 32,
                            styleId  : 1,
                            order    : 3,
                            text     : 'Orphaned Pruned Child'
                        })
                    ]
                },
                {
                    type       : REPLAY_EVENT_TYPE.HOVER,
                    timestamp  : 500,
                    targetId   : 2,
                    hoveredIds : [ 1, 2 ]
                },
                {
                    type       : REPLAY_EVENT_TYPE.HOVER,
                    timestamp  : 1000,
                    targetId   : null,
                    hoveredIds : []
                }
            ],
            {
                duration : 1500,
                styles :
                {
                    1 : { bg : 'rgb(30, 41, 59)', color : 'rgb(248, 250, 252)' },
                    2 : { bg : 'rgb(37, 99, 235)', color : 'rgb(255, 255, 255)' }
                }
            }
        );

        // Act
        const player = createPlayer( host, recording );
        activePlayers.push( player );

        const cardEl   = player.shadowRoot.querySelector( '[data-box-id="1"]' ) as HTMLElement | null;
        const btnEl    = player.shadowRoot.querySelector( '[data-box-id="2"]' ) as HTMLElement | null;
        const orphanEl = player.shadowRoot.querySelector( '[data-box-id="3"]' ) as HTMLElement | null;
        const textSpan = btnEl?.querySelector( '[data-replay-text="1"]' ) as HTMLElement | null;

        const initialHoverAttr = btnEl?.getAttribute( 'data-replay-hover' );

        player.seek( 600 );
        const activeHoverBtn  = btnEl?.getAttribute( 'data-replay-hover' );
        const activeHoverCard = cardEl?.getAttribute( 'data-replay-hover' );

        player.seek( 1200 );
        const clearedHoverBtn = btnEl?.getAttribute( 'data-replay-hover' );

        // Assert
        expect( cardEl ).not.toBeNull();
        expect( btnEl ).not.toBeNull();
        expect( orphanEl ).not.toBeNull();

        expect( cardEl?.style.left ).toBe( '40px' );
        expect( cardEl?.style.top ).toBe( '50px' );
        expect( cardEl?.style.transform ).toBe( '' );

        expect( btnEl?.parentElement ).toBe( cardEl );
        expect( btnEl?.style.left ).toBe( '140px' );
        expect( btnEl?.style.top ).toBe( '130px' );
        expect( btnEl?.style.transform ).toBe( '' );

        expect( orphanEl?.style.left ).toBe( '60px' );
        expect( orphanEl?.style.top ).toBe( '260px' );

        expect( textSpan ).not.toBeNull();
        expect( textSpan?.textContent ).toBe( 'Place Order' );
        expect( btnEl?.contains( textSpan! )).toBe( true );

        expect( initialHoverAttr ).toBeNull();
        expect( activeHoverBtn ).toBe( 'true' );
        expect( activeHoverCard ).toBe( 'true' );
        expect( clearedHoverBtn ).toBeNull();
    });

    it( 'Covers AE2 Stage Sanitization: renders scoped <style> rules after clearing document.head, sanitizes hostile CSS style values and SVG/form/media elements without data-orig-id, and swaps broken images to sized wireframes', () =>
    {
        // Arrange
        const hostStyle = document.createElement( 'style' );
        hostStyle.textContent = '.app-btn { background: red; }';
        document.head.appendChild( hostStyle );

        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const maliciousSvg = [
            '<svg viewBox="0 0 24 24" onload="alert(1)">',
            '<script>window.__xss = true;</script>',
            '<foreignObject><div>bad</div></foreignObject>',
            '<defs><linearGradient id="grad1"><stop offset="0%" stop-color="#38bdf8"/></linearGradient></defs>',
            '<rect width="24" height="24" fill="url(#grad1)" onclick="alert(2)" href="javascript:alert(3)"/>',
            '<use href="https://evil.example/sprite.svg#ico"/>',
            '</svg>'
        ].join( '' );

        const recording = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#111827',
                    totalDomNodes : 18,
                    skippedNodes  : 4,
                    boxes :
                    [
                        createBox({
                            id      : 1,
                            tag     : 'my-Evil-Widget',
                            x       : 20,
                            y       : 20,
                            w       : 160,
                            h       : 44,
                            styleId : 2,
                            text    : 'Scoped Button'
                        }),
                        createBox({
                            id          : 2,
                            tag         : 'input',
                            x           : 20,
                            y           : 80,
                            w           : 220,
                            h           : 36,
                            styleId     : 1,
                            inputType   : 'email',
                            value       : 'alice@example.com',
                            placeholder : 'Email'
                        }),
                        createBox({
                            id      : 3,
                            tag     : 'img',
                            x       : 20,
                            y       : 140,
                            w       : 180,
                            h       : 120,
                            styleId : 1,
                            src     : 'https://cdn.example.com/missing-hero.png'
                        }),
                        createBox({
                            id               : 4,
                            tag              : 'canvas',
                            x                : 220,
                            y                : 140,
                            w                : 140,
                            h                : 100,
                            styleId          : 1,
                            placeholderLabel : 'CANVAS 140×100'
                        }),
                        createBox({
                            id      : 5,
                            tag     : 'svg',
                            x       : 380,
                            y       : 140,
                            w       : 48,
                            h       : 48,
                            styleId : 1,
                            svg     : maliciousSvg
                        }),
                        createBox({
                            id      : 6,
                            tag     : 'img',
                            x       : 450,
                            y       : 140,
                            w       : 80,
                            h       : 80,
                            styleId : 3,
                            src     : 'javascript:alert(9)'
                        })
                    ]
                }
            ],
            {
                duration : 1000,
                rootStyle :
                {
                    fontFamily : 'Inter, sans-serif',
                    bgImage    : 'url(javascript:alert(1))'
                },
                styles :
                {
                    1 : { bg : 'rgb(30, 41, 59)', color : 'rgb(248, 250, 252)' },
                    2 : { bg : 'rgb(14, 165, 233)', radius : '10px', bgImage : 'url("unterminated' },
                    3 : { bgImage : '@import url(https://evil.example/x.css)' }
                }
            }
        );

        // Act
        document.head.replaceChildren();
        const player = createPlayer( host, recording, { showSkipped : true });
        activePlayers.push( player );

        const scopedStyleEl = player.shadowRoot.querySelector( 'style[data-replay-scoped-styles="1"]' );
        const stageEl       = player.shadowRoot.querySelector( '[data-replay-stage]' );
        const stageUid      = stageEl?.getAttribute( 'data-replay-stage' ) ?? '';

        const downgradedEl = player.shadowRoot.querySelector( '[data-box-id="1"]' ) as HTMLElement | null;
        const inputEl      = player.shadowRoot.querySelector( '[data-box-id="2"]' ) as HTMLInputElement | null;
        const imgBeforeErr = player.shadowRoot.querySelector( '[data-box-id="3"]' ) as HTMLImageElement | null;
        const canvasWire   = player.shadowRoot.querySelector( '[data-box-id="4"]' ) as HTMLElement | null;
        const svgWrapper   = player.shadowRoot.querySelector( '[data-box-id="5"]' ) as HTMLElement | null;
        const unsafeImgEl  = player.shadowRoot.querySelector( '[data-box-id="6"]' ) as HTMLElement | null;

        imgBeforeErr?.dispatchEvent( new Event( 'error' ));
        const imgWireframeAfterErr = player.shadowRoot.querySelector( '[data-box-id="3"]' ) as HTMLElement | null;

        // Assert
        expect( document.head.children.length ).toBe( 0 );
        expect( scopedStyleEl ).not.toBeNull();
        expect( scopedStyleEl?.textContent ).toContain( `[data-replay-stage="${stageUid}"]` );
        expect( scopedStyleEl?.textContent ).toContain( 'border-radius:10px' );
        expect( scopedStyleEl?.textContent ).not.toContain( 'javascript:' );
        expect( scopedStyleEl?.textContent ).not.toContain( '@import' );
        expect( scopedStyleEl?.textContent ).not.toContain( 'unterminated' );

        expect( downgradedEl?.tagName.toLowerCase()).toBe( 'div' );

        expect( inputEl?.tagName.toLowerCase()).toBe( 'input' );
        expect( inputEl?.readOnly ).toBe( true );
        expect( inputEl?.tabIndex ).toBe( -1 );
        expect( inputEl?.value ).toBe( 'alice@example.com' );

        expect( imgWireframeAfterErr?.tagName.toLowerCase()).not.toBe( 'img' );
        expect( imgWireframeAfterErr?.dataset.replayPlaceholder ).toBe( '1' );
        expect( imgWireframeAfterErr?.style.width ).toBe( '180px' );
        expect( imgWireframeAfterErr?.style.height ).toBe( '120px' );
        expect( imgWireframeAfterErr?.textContent ).toContain( 'IMG 180×120' );

        expect( canvasWire?.dataset.replayPlaceholder ).toBe( '1' );
        expect( canvasWire?.textContent ).toContain( '140×100' );

        expect( unsafeImgEl?.dataset.replayPlaceholder ).toBe( '1' );

        const mountedSvg = svgWrapper?.querySelector( 'svg' );
        expect( mountedSvg ).not.toBeNull();
        expect( mountedSvg?.hasAttribute( 'onload' )).toBe( false );
        expect( mountedSvg?.querySelector( 'script' )).toBeNull();
        expect( mountedSvg?.querySelector( 'foreignObject' )).toBeNull();
        expect( mountedSvg?.querySelector( 'rect' )?.hasAttribute( 'onclick' )).toBe( false );
        expect( mountedSvg?.querySelector( 'rect' )?.hasAttribute( 'href' )).toBe( false );
        expect( mountedSvg?.querySelector( 'use' )?.hasAttribute( 'href' )).toBe( false );
        expect( player.shadowRoot.querySelectorAll( '[data-orig-id]' ).length ).toBe( 0 );

        const expectedGradId = `replay-svg-${stageUid}-5-grad1`;
        expect( mountedSvg?.querySelector( 'linearGradient' )?.getAttribute( 'id' )).toBe( expectedGradId );
        expect( mountedSvg?.querySelector( 'rect' )?.getAttribute( 'fill' )).toBe( `url(#${expectedGradId})` );
    });

    it( 'Covers Mid-Animation Keyframe Scrubbing: interpolates keyframes deterministically on paused seek, clears overrides after completion, and supports reverse playback [-2x..8x]', () =>
    {
        // Arrange
        let nowMs = 1000;
        const rafQueue: FrameRequestCallback[] = [];
        vi.spyOn( performance, 'now' ).mockImplementation(() => nowMs );
        vi.spyOn( window, 'requestAnimationFrame' ).mockImplementation(( cb: FrameRequestCallback ) =>
        {
            rafQueue.push( cb );

            return rafQueue.length;
        });
        vi.spyOn( window, 'cancelAnimationFrame' ).mockImplementation(() => {});

        const animateSpy = vi.fn(() => ({
            currentTime  : 0,
            playbackRate : 1,
            pause        : vi.fn(),
            play         : vi.fn(),
            cancel       : vi.fn()
        }));
        const proto       = Element.prototype as unknown as { animate? : unknown };
        const origAnimate = proto.animate;
        proto.animate     = animateSpy;
        cleanupCallbacks.push(() =>
        {
            proto.animate = origAnimate;
        });

        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const fadeAnim: ReplayAnimationEvent =
        {
            type      : REPLAY_EVENT_TYPE.ANIMATION,
            targetId  : 1,
            timestamp : 0,
            duration  : 5000,
            easing    : 'linear',
            keyframes :
            [
                {
                    offset    : 0,
                    opacity   : '1',
                    transform : 'translateX(0px)',
                    bg        : '#000000',
                    color     : '#ffffff',
                    x         : 20,
                    y         : 40,
                    w         : 200,
                    h         : 60
                },
                {
                    offset    : 1,
                    opacity   : '0',
                    transform : 'translateX(100px)',
                    bg        : '#ffffff',
                    color     : '#000000',
                    x         : 120,
                    y         : 80,
                    w         : 300,
                    h         : 100
                }
            ]
        };

        const recording = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 4,
                    skippedNodes  : 1,
                    boxes :
                    [
                        createBox({
                            id      : 1,
                            x       : 20,
                            y       : 40,
                            w       : 200,
                            h       : 60,
                            styleId : 1
                        })
                    ]
                },
                fadeAnim
            ],
            { duration : 6000 }
        );

        const player = createPlayer( host, recording );
        activePlayers.push( player );

        // Act
        player.seek( 2500 );
        const fadeEl       = player.shadowRoot.querySelector( '[data-box-id="1"]' ) as HTMLElement | null;
        const midOpacity   = fadeEl?.style.opacity;
        const midTransform = fadeEl?.style.transform;
        const midLeft      = fadeEl?.style.left;
        const midTop       = fadeEl?.style.top;
        const midWidth     = fadeEl?.style.width;
        const midHeight    = fadeEl?.style.height;
        const midBg        = fadeEl?.style.backgroundColor;

        player.setSpeed( -1 );
        const speedNeg1 = player.speed;
        player.play();
        const playingAfterStart = player.isPlaying;

        nowMs += 1250;
        const step1 = rafQueue.shift();
        step1?.( nowMs );
        const timeAtStep1    = player.currentTime;
        const step1Opacity   = fadeEl?.style.opacity;
        const step1Transform = fadeEl?.style.transform;

        nowMs += 1500;
        const step2 = rafQueue.shift();
        step2?.( nowMs );
        const timeAtStep2   = player.currentTime;
        const playingAtZero = player.isPlaying;
        const zeroOpacity   = fadeEl?.style.opacity;

        player.play();
        const wrappedTime      = player.currentTime;
        const clearedOpacity   = fadeEl?.style.opacity;
        const clearedTransform = fadeEl?.style.transform;

        player.setSpeed( -10 );
        const clampedMinSpeed = player.speed;
        player.setSpeed( 99 );
        const clampedMaxSpeed = player.speed;
        player.setSpeed( 0 );
        const pausedByZeroSpeed = player.isPlaying;

        // Assert
        expect( Number( midOpacity )).toBeCloseTo( 0.5, 2 );
        expect( midTransform ).toBe( 'translateX(50px)' );
        expect( midLeft ).toBe( '70px' );
        expect( midTop ).toBe( '60px' );
        expect( midWidth ).toBe( '250px' );
        expect( midHeight ).toBe( '80px' );
        expect( midBg ).toBe( 'rgb(128, 128, 128)' );

        expect( speedNeg1 ).toBe( -1 );
        expect( playingAfterStart ).toBe( true );
        expect( animateSpy ).toHaveBeenCalled();

        expect( timeAtStep1 ).toBe( 1250 );
        expect( Number( step1Opacity )).toBeCloseTo( 0.75, 2 );
        expect( step1Transform ).toBe( 'translateX(25px)' );

        expect( timeAtStep2 ).toBe( 0 );
        expect( playingAtZero ).toBe( false );
        expect( Number( zeroOpacity )).toBeCloseTo( 1, 2 );

        expect( wrappedTime ).toBe( 6000 );
        expect( clearedOpacity ).toBe( '' );
        expect( clearedTransform ).toBe( '' );

        expect( clampedMinSpeed ).toBe( -2 );
        expect( clampedMaxSpeed ).toBe( 8 );
        expect( pausedByZeroSpeed ).toBe( false );
    });

    it( 'Covers Scroll Planes & hiddenIds/shownIds: reconciles multi-keyframe seeks in place, expires banners cleanly, and unmounts hidden or scrolled-out boxes while updating container scrollTop', () =>
    {
        // Arrange
        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const recording = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 16,
                    skippedNodes  : 4,
                    boxes :
                    [
                        createBox({
                            id      : 1,
                            tag     : 'header',
                            x       : 0,
                            y       : 0,
                            w       : 800,
                            h       : 56,
                            fixed   : true,
                            styleId : 1,
                            text    : 'Pinned Header'
                        }),
                        createBox({
                            id         : 2,
                            tag        : 'div',
                            x          : 40,
                            y          : 100,
                            w          : 400,
                            h          : 240,
                            scrollable : true,
                            scrollTop  : 0,
                            styleId    : 2
                        }),
                        createBox({
                            id       : 3,
                            parentId : 2,
                            tag      : 'div',
                            x        : 16,
                            y        : 20,
                            w        : 360,
                            h        : 40,
                            styleId  : 1,
                            text     : 'Row 1'
                        }),
                        createBox({
                            id       : 4,
                            parentId : 2,
                            tag      : 'div',
                            x        : 16,
                            y        : 320,
                            w        : 360,
                            h        : 40,
                            styleId  : 1,
                            text     : 'Row Deep'
                        })
                    ]
                },
                {
                    type      : REPLAY_EVENT_TYPE.SCROLL,
                    timestamp : 1000,
                    scrollX   : 0,
                    scrollY   : 120
                },
                {
                    type      : REPLAY_EVENT_TYPE.SCROLL,
                    timestamp : 1500,
                    targetId  : 2,
                    scrollX   : 0,
                    scrollY   : 150
                },
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 2000,
                    upserts   : [],
                    moves     : [],
                    removals  : [],
                    hiddenIds : [ 3 ]
                },
                {
                    type      : REPLAY_EVENT_TYPE.ERROR,
                    timestamp : 2200,
                    source    : 'onerror',
                    message   : 'Payment API 500'
                },
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 6000,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 16,
                    skippedNodes  : 4,
                    boxes :
                    [
                        createBox({
                            id      : 1,
                            tag     : 'header',
                            x       : 0,
                            y       : 0,
                            w       : 800,
                            h       : 56,
                            fixed   : true,
                            styleId : 1,
                            text    : 'Pinned Header v2'
                        }),
                        createBox({
                            id         : 2,
                            tag        : 'div',
                            x          : 40,
                            y          : 100,
                            w          : 400,
                            h          : 240,
                            scrollable : true,
                            scrollTop  : 0,
                            styleId    : 2
                        }),
                        createBox({
                            id       : 3,
                            parentId : 2,
                            tag      : 'div',
                            x        : 16,
                            y        : 20,
                            w        : 360,
                            h        : 40,
                            styleId  : 1,
                            hidden   : true,
                            text     : 'Row 1'
                        }),
                        createBox({
                            id       : 4,
                            parentId : 2,
                            tag      : 'div',
                            x        : 16,
                            y        : 320,
                            w        : 360,
                            h        : 40,
                            styleId  : 1,
                            text     : 'Row Deep'
                        })
                    ]
                },
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 6500,
                    upserts   : [],
                    moves     : [],
                    removals  : [],
                    shownIds  : [ 3 ]
                }
            ],
            {
                duration : 8000,
                styles :
                {
                    1 : { bg : 'rgb(30, 41, 59)', color : 'rgb(248, 250, 252)' },
                    2 : { bg : 'rgb(15, 23, 42)', overflow : 'auto' }
                }
            }
        );

        const player = createPlayer( host, recording );
        activePlayers.push( player );

        const initialHeaderRef = player.shadowRoot.querySelector( '[data-box-id="1"]' ) as HTMLElement | null;
        const initialRowDeep   = player.shadowRoot.querySelector( '[data-box-id="4"]' );
        const bannerEl         = player.shadowRoot.querySelector( '[data-replay-banner="1"]' ) as HTMLElement | null;

        // Act
        player.seek( 2300 );
        const scrollBoxAt2300  = player.shadowRoot.querySelector( '[data-box-id="2"]' ) as HTMLElement | null;
        const scrollTopAt2300  = scrollBoxAt2300?.scrollTop;
        const row1HiddenAt2300 = player.shadowRoot.querySelector( '[data-box-id="3"]' );
        const rowDeepAt2300    = player.shadowRoot.querySelector( '[data-box-id="4"]' ) as HTMLElement | null;
        const bannerTextAt2300 = bannerEl?.textContent;
        const bannerDispAt2300 = bannerEl?.style.display;

        player.seek( 6600 );
        const headerRefAt6600  = player.shadowRoot.querySelector( '[data-box-id="1"]' ) as HTMLElement | null;
        const headerTextAt6600 = headerRefAt6600?.textContent;
        const row1ShownAt6600  = player.shadowRoot.querySelector( '[data-box-id="3"]' ) as HTMLElement | null;
        const bannerDispAt6600 = bannerEl?.style.display;

        player.seek( 500 );
        const bannerDispBackAt500 = bannerEl?.style.display;
        const row1BackAt500       = player.shadowRoot.querySelector( '[data-box-id="3"]' );
        const scrollTopBackAt500  = ( player.shadowRoot.querySelector( '[data-box-id="2"]' ) as HTMLElement | null )?.scrollTop;

        // Assert
        expect( initialHeaderRef ).not.toBeNull();
        expect( initialRowDeep ).toBeNull();

        expect( scrollTopAt2300 ).toBe( 150 );
        expect( row1HiddenAt2300 ).toBeNull();
        expect( rowDeepAt2300 ).not.toBeNull();
        expect( bannerDispAt2300 ).toBe( 'block' );
        expect( bannerTextAt2300 ).toContain( 'Payment API 500' );

        expect( headerRefAt6600 ).toBe( initialHeaderRef );
        expect( headerTextAt6600 ).toContain( 'Pinned Header v2' );
        expect( row1ShownAt6600 ).not.toBeNull();
        expect( bannerDispAt6600 ).toBe( 'none' );

        expect( bannerDispBackAt500 ).toBe( 'none' );
        expect( row1BackAt500 ).not.toBeNull();
        expect( scrollTopBackAt500 ).toBe( 0 );
    });

    it( 'restores nested scroll offsets that the browser resets when an ancestor box is re-inserted for reordering or replaced for a tag change', () =>
    {
        // Arrange
        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const resetScrollTree = ( node: unknown ): void =>
        {
            if( !( node instanceof Element )){ return }

            for( const el of [ node, ...node.querySelectorAll( '*' ) ])
            {
                el.scrollTop  = 0;
                el.scrollLeft = 0;
            }
        };
        const nativeInsert  = Node.prototype.insertBefore;
        const nativeReplace = Node.prototype.replaceChild;
        const nativeRemove  = Element.prototype.remove;

        vi.spyOn( Node.prototype, 'insertBefore' ).mockImplementation( function<T extends Node>( this: Node, node: T, child: Node | null ): T
        {
            nativeInsert.call( this, node, child );
            resetScrollTree( node );

            return node;
        });
        vi.spyOn( Node.prototype, 'replaceChild' ).mockImplementation( function<T extends Node>( this: Node, node: Node, child: T ): T
        {
            nativeReplace.call( this, node, child );
            resetScrollTree( node );
            resetScrollTree( child );

            return child;
        });
        vi.spyOn( Element.prototype, 'remove' ).mockImplementation( function( this: Element ): void
        {
            nativeRemove.call( this );
            resetScrollTree( this );
        });

        const recording = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#ffffff',
                    totalDomNodes : 10,
                    skippedNodes  : 0,
                    boxes :
                    [
                        createBox({ id : 3, parentId : 1, x : 10, y : 10, w : 180, h : 120, scrollable : true, scrollTop : 50, order : 2 }),
                        createBox({ id : 1, tag : 'section', x : 0, y : 0, w : 400, h : 300, order : 1 }),
                        createBox({ id : 2, x : 0, y : 320, w : 400, h : 100, order : 5 }),
                        createBox({ id : 4, parentId : 1, x : 200, y : 10, w : 180, h : 200, order : 3 }),
                        createBox({ id : 5, parentId : 4, x : 0, y : 0, w : 180, h : 150, scrollable : true, scrollTop : 70, order : 4 })
                    ]
                },
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 1000,
                    upserts   : [],
                    moves     : [ { id : 1, order : 6 } ],
                    removals  : []
                },
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 2000,
                    upserts   : [ createBox({ id : 1, tag : 'article', x : 0, y : 0, w : 400, h : 300, order : 6 }) ],
                    moves     : [],
                    removals  : []
                }
            ],
            { duration : 3000 }
        );
        // Act
        const player      = createPlayer( host, recording );
        const scrollTopOf = ( id: number ): number | undefined =>
            ( player.shadowRoot.querySelector( `[data-box-id="${id}"]` ) as HTMLElement | null )?.scrollTop;
        activePlayers.push( player );
        const initialScroll = [ scrollTopOf( 3 ), scrollTopOf( 5 ) ];

        player.seek( 1000 );
        const siblingBeforeParent = player.shadowRoot.querySelector( '[data-box-id="1"]' )?.previousElementSibling?.getAttribute( 'data-box-id' );
        const reorderedScroll     = [ scrollTopOf( 3 ), scrollTopOf( 5 ) ];

        player.seek( 2000 );
        const parentAfterReplace = player.shadowRoot.querySelector( '[data-box-id="1"]' );
        const replacedScroll     = [ scrollTopOf( 3 ), scrollTopOf( 5 ) ];

        // Assert
        expect( initialScroll ).toEqual([ 50, 70 ]);
        expect( siblingBeforeParent ).toBe( '2' );
        expect( reorderedScroll ).toEqual([ 50, 70 ]);
        expect( parentAfterReplace?.tagName.toLowerCase()).toBe( 'article' );
        expect( replacedScroll ).toEqual([ 50, 70 ]);
    });

    it( 'ingests sequential chunks [chunk0, chunk1] plus appendChunk(emergencyTail), standalone ring-buffer clips, and empty [] cleanly', () =>
    {
        // Arrange
        const host1 = document.createElement( 'div' );
        const host2 = document.createElement( 'div' );
        const host3 = document.createElement( 'div' );
        document.body.appendChild( host1 );
        document.body.appendChild( host2 );
        document.body.appendChild( host3 );

        const chunk0 = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 8,
                    skippedNodes  : 2,
                    boxes :
                    [
                        createBox({ id : 1, tag : 'button', text : 'Chunk 0 Btn', styleId : 1 })
                    ]
                }
            ],
            {
                duration        : 5000,
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionOffsetMs : 0,
                styles          : { 1 : { bg : 'rgb(30, 41, 59)' } }
            }
        );

        const chunk1 = createRecording(
            [
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 1000,
                    upserts :
                    [
                        createBox({ id : 1, tag : 'button', text : 'Chunk 1 Updated', styleId : 2 })
                    ],
                    moves    : [],
                    removals : []
                }
            ],
            {
                duration        : 5000,
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionOffsetMs : 5000,
                styles          : { 2 : { bg : 'rgb(22, 163, 74)' } }
            }
        );

        const emergencyTailChunk = createRecording(
            [
                {
                    type      : REPLAY_EVENT_TYPE.ERROR,
                    timestamp : 500,
                    source    : 'unhandledrejection',
                    message   : 'Unload Tail Fatal'
                }
            ],
            {
                duration        : 1000,
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionOffsetMs : 10000,
                truncatedUnload : true,
                styles          : {}
            }
        );

        const ringBufferClip = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#111827',
                    totalDomNodes : 6,
                    skippedNodes  : 1,
                    boxes :
                    [
                        createBox({ id : 9, tag : 'div', text : 'Ring Clip Box', styleId : 1 })
                    ]
                },
                {
                    type       : REPLAY_EVENT_TYPE.FLAW,
                    timestamp  : 1200,
                    kind       : REPLAY_FLAW_KIND.REPEATED_NON_CLICKABLE,
                    priority   : REPLAY_FLAW_PRIORITY.HIGH,
                    x          : 50,
                    y          : 30,
                    clickCount : 3,
                    targetId   : 9
                }
            ],
            {
                duration        : 3000,
                mode            : REPLAY_CAPTURE_MODE.RING_BUFFER,
                sessionOffsetMs : 42000
            }
        );

        // Act
        const emptyPlayer = createPlayer( host1, []);
        activePlayers.push( emptyPlayer );
        const emptyDurationBefore = emptyPlayer.duration;

        emptyPlayer.loadRecording([ chunk0, chunk1 ]);
        const durationAfterTwoChunks = emptyPlayer.duration;

        emptyPlayer.appendChunk( emergencyTailChunk );
        const durationAfterTail = emptyPlayer.duration;

        emptyPlayer.seek( 6500 );
        const updatedTextAt6500 = emptyPlayer.shadowRoot.querySelector( '[data-box-id="1"]' )?.textContent;

        const ringPlayer = createPlayer( host2, ringBufferClip );
        activePlayers.push( ringPlayer );
        ringPlayer.seek( 1250 );
        const ringFlawRing = ringPlayer.shadowRoot.querySelector( '[data-replay-flaw-ring="high"]' );

        const zeroControlsPlayer = createPlayer( host3, [], { controls : false });
        activePlayers.push( zeroControlsPlayer );

        // Assert
        expect( emptyDurationBefore ).toBe( 0 );
        expect( durationAfterTwoChunks ).toBe( 10000 );
        expect( durationAfterTail ).toBe( 11000 );
        expect( updatedTextAt6500 ).toBe( 'Chunk 1 Updated' );
        expect( emptyPlayer.getFlawWindows().length ).toBe( 1 );

        expect( ringPlayer.duration ).toBe( 3000 );
        expect( ringPlayer.shadowRoot.querySelector( '[data-box-id="9"]' )?.textContent ).toBe( 'Ring Clip Box' );
        expect( ringFlawRing ).not.toBeNull();

        expect( zeroControlsPlayer.shadowRoot.querySelectorAll( 'button' ).length ).toBe( 0 );
    });

    it( 'skips idle gaps in Flaw-Reel mode while rendering CLICK, INPUT, FLAW, and ERROR timeline pins', () =>
    {
        // Arrange
        let nowMs = 5000;
        const rafQueue: FrameRequestCallback[] = [];
        vi.spyOn( performance, 'now' ).mockImplementation(() => nowMs );
        vi.spyOn( window, 'requestAnimationFrame' ).mockImplementation(( cb: FrameRequestCallback ) =>
        {
            rafQueue.push( cb );

            return rafQueue.length;
        });
        vi.spyOn( window, 'cancelAnimationFrame' ).mockImplementation(() => {});

        const onError = vi.fn();
        const onFlaw  = vi.fn();

        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const recording = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 8,
                    skippedNodes  : 1,
                    boxes :
                    [
                        createBox({ id : 1, tag : 'button', text : 'Submit', interactive : true }),
                        createBox({ id : 2, tag : 'div', text : 'Badge' })
                    ]
                },
                {
                    type      : REPLAY_EVENT_TYPE.CLICK,
                    timestamp : 1500,
                    x         : 40,
                    y         : 20,
                    targetId  : 1,
                    selector  : 'button#submit'
                },
                {
                    type       : REPLAY_EVENT_TYPE.FLAW,
                    timestamp  : 5000,
                    kind       : REPLAY_FLAW_KIND.DEAD_CONTROL,
                    priority   : REPLAY_FLAW_PRIORITY.LOW,
                    x          : 40,
                    y          : 20,
                    clickCount : 1,
                    targetId   : 1,
                    selector   : 'button#submit'
                },
                {
                    type       : REPLAY_EVENT_TYPE.FLAW,
                    timestamp  : 6000,
                    kind       : REPLAY_FLAW_KIND.REPEATED_NON_CLICKABLE,
                    priority   : REPLAY_FLAW_PRIORITY.HIGH,
                    x          : 80,
                    y          : 40,
                    clickCount : 4,
                    targetId   : 2,
                    selector   : 'div#badge'
                },
                {
                    type      : REPLAY_EVENT_TYPE.ERROR,
                    timestamp : 25000,
                    source    : 'onerror',
                    message   : 'Checkout Crash'
                }
            ],
            { duration : 30000 }
        );

        // Act
        const player = createPlayer( host, recording, {
            flawReel : true,
            onError  : onError,
            onFlaw   : onFlaw
        });
        activePlayers.push( player );

        const windows          = player.getFlawWindows();
        const initialTimeInWin = player.currentTime;
        const pinEls           = Array.from( player.shadowRoot.querySelectorAll( '[data-pin-kind]' ));

        player.play();

        nowMs += 4600;
        const tick1 = rafQueue.shift();
        tick1?.( nowMs );
        const jumpedTimeToWin2 = player.currentTime;

        nowMs += 3600;
        const tick2 = rafQueue.shift();
        tick2?.( nowMs );
        const endTimeOfWin2 = player.currentTime;
        const pausedAtEnd   = !player.isPlaying;

        player.nextFlaw();
        const nextWrapped = player.currentTime;
        player.prevFlaw();
        const prevWrapped = player.currentTime;

        // Assert
        expect( pinEls.length ).toBe( 4 );
        expect( pinEls.map(( el ) => el.getAttribute( 'data-pin-kind' ))).toEqual([
            'click',
            'flaw',
            'flaw',
            'error'
        ]);

        expect( windows.length ).toBe( 2 );
        expect( windows[ 0 ]?.startMs ).toBe( 3000 );
        expect( windows[ 0 ]?.endMs ).toBe( 7500 );
        expect( windows[ 0 ]?.pins.length ).toBe( 2 );
        expect( windows[ 1 ]?.startMs ).toBe( 23000 );
        expect( windows[ 1 ]?.endMs ).toBe( 26500 );

        expect( initialTimeInWin ).toBe( 3000 );
        expect( jumpedTimeToWin2 ).toBe( 23000 );
        expect( onFlaw ).toHaveBeenCalledTimes( 2 );
        expect( endTimeOfWin2 ).toBe( 26500 );
        expect( onError ).toHaveBeenCalledTimes( 1 );
        expect( pausedAtEnd ).toBe( true );

        expect( nextWrapped ).toBe( 5000 );
        expect( prevWrapped ).toBe( 25000 );
    });

    it( 'drives interactive toolbar controls without an Inspect button, 1:1 actual scale scrolling, Escape fullscreen exit, and 0-flaw disabled Flaw-Reel controls', () =>
    {
        // Arrange
        vi.spyOn( window, 'requestAnimationFrame' ).mockImplementation(() => 1 );
        vi.spyOn( window, 'cancelAnimationFrame' ).mockImplementation(() => {});

        const host1 = document.createElement( 'div' );
        const host2 = document.createElement( 'div' );
        document.body.appendChild( host1 );
        document.body.appendChild( host2 );
        mockElementLayout( host1, { left : 0, top : 0, width : 640, height : 480 });

        const recordingWithFlaw = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 1200,
                    viewportH     : 900,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 6,
                    skippedNodes  : 0,
                    boxes :
                    [
                        createBox({ id : 1, tag : 'button', text : 'Action', interactive : true })
                    ]
                },
                {
                    type      : REPLAY_EVENT_TYPE.ERROR,
                    timestamp : 2000,
                    source    : 'onerror',
                    message   : 'Boom'
                }
            ],
            { duration : 4000 }
        );

        const cleanRecording = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 4,
                    skippedNodes  : 0,
                    boxes         : [ createBox({ id : 1, tag : 'div', text : 'Clean' }) ]
                }
            ],
            { duration : 2000 }
        );

        const player1 = createPlayer( host1, recordingWithFlaw );
        const player2 = createPlayer( host2, cleanRecording, { flawReel : true });
        activePlayers.push( player1, player2 );

        const buttons1      = Array.from( player1.shadowRoot.querySelectorAll( 'button' ));
        const playBtn       = buttons1.find(( b ) => ( b.textContent ?? '' ).includes( 'Play' ));
        const flawBtn       = buttons1.find(( b ) => ( b.textContent ?? '' ).includes( 'Flaw-Reel' ));
        const inspectBtn    = buttons1.find(( b ) => ( b.textContent ?? '' ).includes( 'Inspect' ));
        const scaleBtn      = buttons1.find(( b ) => ( b.textContent ?? '' ).includes( 'Fit' ) || ( b.textContent ?? '' ).includes( '1:1' ));
        const fullscreenBtn = buttons1.find(( b ) => ( b.textContent ?? '' ).includes( 'Fullscreen' ));
        const pinBtn        = player1.shadowRoot.querySelector( '[data-pin-kind="error"]' ) as HTMLButtonElement | null;
        const scrubber      = player1.shadowRoot.querySelector( 'input[type="range"]' ) as HTMLInputElement | null;
        const speedSelect   = player1.shadowRoot.querySelector( 'select' ) as HTMLSelectElement | null;
        const stageWrap1    = player1.shadowRoot.querySelector( '[data-replay-stage-wrap="1"]' ) as HTMLElement | null;

        // Act
        playBtn?.click();
        const playingAfterClick = player1.isPlaying;
        playBtn?.click();
        const pausedAfterSecondClick = !player1.isPlaying;

        scaleBtn?.click();
        const scaleModeAfterClick = player1.scaleMode;
        const wrapOverflowActual  = stageWrap1?.style.overflow;
        scaleBtn?.click();
        const scaleModeRestored = player1.scaleMode;

        flawBtn?.click();
        const flawReelToggled = player1.flawReel;

        pinBtn?.click();
        const timeAfterPinClick = player1.currentTime;

        if( scrubber )
        {
            scrubber.value = '1234';
            scrubber.dispatchEvent( new Event( 'input' ));
        }

        const timeAfterScrub = player1.currentTime;

        if( speedSelect )
        {
            speedSelect.value = '4';
            speedSelect.dispatchEvent( new Event( 'change' ));
        }

        const speedAfterSelect = player1.speed;

        fullscreenBtn?.click();
        const isFsAfterClick = player1.isFullscreen;
        window.dispatchEvent( new KeyboardEvent( 'keydown', { key : 'Escape' }));
        const isFsAfterEsc = player1.isFullscreen;

        const cleanFlawBtn = Array.from( player2.shadowRoot.querySelectorAll( 'button' )).find(( b ) =>
            ( b.textContent ?? '' ).includes( 'Flaw-Reel' )
        );
        player2.nextFlaw();
        player2.prevFlaw();

        // Assert
        expect( inspectBtn ).toBeUndefined();
        expect( playingAfterClick ).toBe( true );
        expect( pausedAfterSecondClick ).toBe( true );
        expect( scaleModeAfterClick ).toBe( 'actual' );
        expect( wrapOverflowActual ).toBe( 'auto' );
        expect( scaleModeRestored ).toBe( 'fit' );
        expect( flawReelToggled ).toBe( true );
        expect( timeAfterPinClick ).toBe( 2000 );
        expect( timeAfterScrub ).toBe( 1234 );
        expect( speedAfterSelect ).toBe( 4 );
        expect( isFsAfterClick ).toBe( true );
        expect( isFsAfterEsc ).toBe( false );

        expect( player2.flawReel ).toBe( false );
        expect( cleanFlawBtn?.disabled ).toBe( true );
        expect( cleanFlawBtn?.textContent ).toContain( '0 flaws' );
    });

    it( 'handles loop wrap-around in forward & reverse normal/Flaw-Reel modes, input events, and HTML5 SVG fallback', () =>
    {
        // Arrange
        let nowMs = 1000;
        const rafQueue: FrameRequestCallback[] = [];
        vi.spyOn( performance, 'now' ).mockImplementation(() => nowMs );
        vi.spyOn( window, 'requestAnimationFrame' ).mockImplementation(( cb: FrameRequestCallback ) =>
        {
            rafQueue.push( cb );

            return rafQueue.length;
        });
        vi.spyOn( window, 'cancelAnimationFrame' ).mockImplementation(() => {});

        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const recording = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 12,
                    skippedNodes  : 0,
                    boxes :
                    [
                        createBox({
                            id        : 1,
                            tag       : 'input',
                            x         : 20,
                            y         : 20,
                            w         : 160,
                            h         : 36,
                            inputType : 'checkbox',
                            checked   : false
                        }),
                        createBox({
                            id    : 2,
                            tag   : 'textarea',
                            x     : 20,
                            y     : 70,
                            w     : 200,
                            h     : 60,
                            value : 'initial'
                        }),
                        createBox({
                            id  : 3,
                            tag : 'svg',
                            x   : 20,
                            y   : 150,
                            w   : 32,
                            h   : 32,
                            svg : '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6" fill="#22c55e"><unclosed></svg>'
                        })
                    ]
                },
                {
                    type      : REPLAY_EVENT_TYPE.INPUT,
                    timestamp : 500,
                    targetId  : 1,
                    value     : 'on',
                    checked   : true
                },
                {
                    type      : REPLAY_EVENT_TYPE.INPUT,
                    timestamp : 600,
                    targetId  : 2,
                    value     : 'updated notes'
                },
                {
                    type      : REPLAY_EVENT_TYPE.RESIZE,
                    timestamp : 800,
                    viewportW : 640,
                    viewportH : 480
                },
                {
                    type      : REPLAY_EVENT_TYPE.POINTER,
                    timestamp : 900,
                    x         : 150,
                    y         : 95
                },
                {
                    type      : REPLAY_EVENT_TYPE.CLICK,
                    timestamp : 1000,
                    x         : 150,
                    y         : 95,
                    targetId  : 2
                },
                {
                    type      : REPLAY_EVENT_TYPE.ERROR,
                    timestamp : 3000,
                    source    : 'console.error',
                    message   : 'Loop Flaw 1'
                },
                {
                    type      : REPLAY_EVENT_TYPE.ERROR,
                    timestamp : 9000,
                    source    : 'onerror',
                    message   : 'Loop Flaw 2'
                }
            ],
            { duration : 12000 }
        );

        const player = createPlayer( host, recording, { loop : true });
        activePlayers.push( player );

        // Act
        player.seek( 1000 );
        const checkboxEl = player.shadowRoot.querySelector( '[data-box-id="1"]' ) as HTMLInputElement | null;
        const textareaEl = player.shadowRoot.querySelector( '[data-box-id="2"]' ) as HTMLTextAreaElement | null;
        const fallbackSv = player.shadowRoot.querySelector( '[data-box-id="3"] svg' );

        player.seek( 11900 );
        player.play();
        nowMs += 300;
        rafQueue.shift()?.( nowMs );
        const wrappedToZero = player.currentTime;
        const stillPlayingF = player.isPlaying;
        player.pause();

        player.setSpeed( -1 );
        player.seek( 100 );
        player.play();
        nowMs += 300;
        rafQueue.shift()?.( nowMs );
        const wrappedToDuration = player.currentTime;
        player.pause();

        player.setFlawReel( true );
        player.seek( 9500 );
        player.play();
        nowMs += 2600;
        const stepRev1 = rafQueue.splice( 0, rafQueue.length );

        for( const cb of stepRev1 )
        {
            cb( nowMs );
        }

        const jumpedRevWin = player.currentTime;

        nowMs += 4000;
        const stepRev2 = rafQueue.splice( 0, rafQueue.length );

        for( const cb of stepRev2 )
        {
            cb( nowMs );
        }

        const loopedRevLastEnd = player.currentTime;
        player.pause();

        player.setSpeed( 1 );
        player.seek( 10400 );
        player.play();
        nowMs += 500;
        const stepFwd = rafQueue.splice( 0, rafQueue.length );

        for( const cb of stepFwd )
        {
            cb( nowMs );
        }

        const loopedFwdFirstStart = player.currentTime;
        player.pause();

        // Assert
        expect( checkboxEl?.checked ).toBe( true );
        expect( textareaEl?.value ).toBe( 'updated notes' );
        expect( fallbackSv ).not.toBeNull();

        expect( wrappedToZero ).toBe( 0 );
        expect( stillPlayingF ).toBe( true );
        expect( wrappedToDuration ).toBe( 12000 );
        expect( jumpedRevWin ).toBe( 4500 );
        expect( loopedRevLastEnd ).toBe( 10500 );
        expect( loopedFwdFirstStart ).toBe( 1000 );
    });

    it( 'Covers Finding #5: makes destroy() idempotent and guards play(), seek(), and appendChunk() as no-ops with zero scheduled rAFs after destroy()', () =>
    {
        // Arrange
        const rafSpy    = vi.spyOn( window, 'requestAnimationFrame' ).mockImplementation(() => 77 );
        const cancelSpy = vi.spyOn( window, 'cancelAnimationFrame' ).mockImplementation(() => {});
        const onTick    = vi.fn();
        const onState   = vi.fn();

        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const recording = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 4,
                    skippedNodes  : 0,
                    boxes         : [ createBox({ id : 1, tag : 'button', text : 'Safe Destroy' }) ]
                }
            ],
            { duration : 3000 }
        );

        const lateChunk = createRecording(
            [
                {
                    type      : REPLAY_EVENT_TYPE.ERROR,
                    timestamp : 500,
                    source    : 'onerror',
                    message   : 'Late Error'
                }
            ],
            {
                duration        : 1000,
                sessionOffsetMs : 3000
            }
        );

        const player = createPlayer( host, recording, {
            onTick        : onTick,
            onStateChange : onState
        });
        activePlayers.push( player );

        player.play();

        // Act
        player.destroy();
        const rafCallsAtDestroy   = rafSpy.mock.calls.length;
        const tickCallsAtDestroy  = onTick.mock.calls.length;
        const stateCallsAtDestroy = onState.mock.calls.length;
        const durationAtDestroy   = player.duration;

        player.destroy();
        player.play();
        player.pause();
        player.toggle();
        player.seek( 1500 );
        player.setSpeed( 2 );
        player.setFlawReel( true );
        player.setScaleMode( 'actual' );
        player.setFullscreen( true );
        player.toggleFullscreen();
        player.nextFlaw();
        player.prevFlaw();
        player.loadRecording( recording, true );
        player.appendChunk( lateChunk );

        // Assert
        expect( cancelSpy ).toHaveBeenCalledWith( 77 );
        expect( player.isPlaying ).toBe( false );
        expect( player.currentTime ).toBe( 0 );
        expect( player.duration ).toBe( durationAtDestroy );
        expect( host.children.length ).toBe( 0 );
        expect( rafSpy.mock.calls.length ).toBe( rafCallsAtDestroy );
        expect( onTick.mock.calls.length ).toBe( tickCallsAtDestroy );
        expect( onState.mock.calls.length ).toBe( stateCallsAtDestroy );
    });

    it( 'Covers Finding #7: rebases merged event timestamps when out-of-order appendChunk receives chunk 1 (5000ms) before chunk 0 (0ms)', () =>
    {
        // Arrange
        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const chunk1 = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 4,
                    skippedNodes  : 0,
                    boxes :
                    [
                        createBox({ id : 1, text : 'Chunk 1 Start' })
                    ]
                },
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 1200,
                    upserts :
                    [
                        createBox({ id : 1, text : 'Chunk 1 Late' })
                    ],
                    moves    : [],
                    removals : []
                },
                {
                    type      : REPLAY_EVENT_TYPE.ERROR,
                    timestamp : 1200,
                    source    : 'onerror',
                    message   : 'Chunk 1 Error'
                }
            ],
            {
                duration        : 4000,
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionOffsetMs : 5000
            }
        );

        const chunk0 = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 4,
                    skippedNodes  : 0,
                    boxes :
                    [
                        createBox({ id : 1, text : 'Chunk 0 Start' })
                    ]
                },
                {
                    type      : REPLAY_EVENT_TYPE.ERROR,
                    timestamp : 0,
                    source    : 'onerror',
                    message   : 'Chunk 0 Error'
                },
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 2000,
                    upserts :
                    [
                        createBox({ id : 1, text : 'Chunk 0 Mid' })
                    ],
                    moves    : [],
                    removals : []
                }
            ],
            {
                duration        : 5000,
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionOffsetMs : 0
            }
        );

        const player = createPlayer( host, []);
        activePlayers.push( player );

        // Act
        player.appendChunk( chunk1 );
        player.seek( 1500 );
        player.appendChunk( chunk0 );

        const rebasedCurrentTime = player.currentTime;
        const rebasedPins        = player.getFlawWindows().flatMap(( win ) => win.pins );

        player.seek( 0 );
        const textAt0 = player.shadowRoot.querySelector( '[data-box-id="1"]' )?.textContent;

        player.seek( 2500 );
        const textAt2500 = player.shadowRoot.querySelector( '[data-box-id="1"]' )?.textContent;

        player.seek( 5000 );
        const textAt5000 = player.shadowRoot.querySelector( '[data-box-id="1"]' )?.textContent;

        player.seek( 6200 );
        const textAt6200 = player.shadowRoot.querySelector( '[data-box-id="1"]' )?.textContent;

        // Assert
        expect( player.duration ).toBe( 9000 );
        expect( rebasedCurrentTime ).toBe( 6500 );
        expect( rebasedPins.length ).toBe( 2 );
        expect( rebasedPins.every(( pin ) => pin.timestamp >= 0 )).toBe( true );
        expect( rebasedPins[ 0 ]?.timestamp ).toBe( 0 );
        expect( rebasedPins[ 1 ]?.timestamp ).toBe( 6200 );
        expect( textAt0 ).toBe( 'Chunk 0 Start' );
        expect( textAt2500 ).toBe( 'Chunk 0 Mid' );
        expect( textAt5000 ).toBe( 'Chunk 1 Start' );
        expect( textAt6200 ).toBe( 'Chunk 1 Late' );
    });

    it( 'Covers Finding #30: namespaces SVG id attributes away from host document #alert without exposing data-orig-id and strips comment-obfuscated external URL / fixed SVG styles', () =>
    {
        // Arrange
        const hostAlertEl = document.createElement( 'div' );
        hostAlertEl.id          = 'alert';
        hostAlertEl.textContent = 'Host Alert Banner';
        document.body.appendChild( hostAlertEl );

        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const recording = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 4,
                    skippedNodes  : 0,
                    boxes :
                    [
                        createBox({
                            id  : 7,
                            tag : 'svg',
                            x   : 20,
                            y   : 20,
                            w   : 48,
                            h   : 48,
                            svg : '<svg id="alert" viewBox="0 0 24 24"><defs><linearGradient id="alert-grad"><stop offset="0%" stop-color="#ef4444"/></linearGradient></defs><rect width="24" height="24" style="fill: url(/**/https://evil.example/x); position: fixed"/><path d="M2 2L22 22" style="fill: url(/**/https://evil.example/x)"/><circle cx="12" cy="12" r="8" style="fill: url(#alert-grad)"/></svg>'
                        })
                    ]
                }
            ],
            { duration : 1000 }
        );

        // Act
        const player = createPlayer( host, recording );
        activePlayers.push( player );

        const stageUid   = player.shadowRoot.querySelector( '[data-replay-stage]' )?.getAttribute( 'data-replay-stage' ) ?? '';
        const mountedSvg = player.shadowRoot.querySelector( '[data-replay-svg="1"] svg' ) as SVGSVGElement | null;
        const rectEl     = mountedSvg?.querySelector( 'rect' ) ?? null;
        const pathEl     = mountedSvg?.querySelector( 'path' ) ?? null;
        const circleEl   = mountedSvg?.querySelector( 'circle' ) ?? null;

        // Assert
        expect( document.querySelectorAll( '#alert' ).length ).toBe( 1 );
        expect( document.getElementById( 'alert' )).toBe( hostAlertEl );
        expect( mountedSvg?.getAttribute( 'id' )).toBe( `replay-svg-${stageUid}-7-alert` );
        expect( mountedSvg?.hasAttribute( 'data-orig-id' )).toBe( false );
        expect( player.shadowRoot.querySelectorAll( '[data-orig-id]' ).length ).toBe( 0 );
        expect( rectEl?.hasAttribute( 'style' )).toBe( false );
        expect( pathEl?.hasAttribute( 'style' )).toBe( false );
        expect( circleEl?.getAttribute( 'style' )).toContain( `url(#replay-svg-${stageUid}-7-alert-grad)` );
    });

    it( 'Covers Finding #32 & #34: isolates throwing onTick/onFlaw callbacks during active playback and cleans up mid-flight click ripples on seek() and destroy()', () =>
    {
        // Arrange
        vi.useFakeTimers();

        let nowMs = 1000;
        const rafQueue: FrameRequestCallback[] = [];
        vi.spyOn( performance, 'now' ).mockImplementation(() => nowMs );
        vi.spyOn( window, 'requestAnimationFrame' ).mockImplementation(( cb: FrameRequestCallback ) =>
        {
            rafQueue.push( cb );

            return rafQueue.length;
        });
        vi.spyOn( window, 'cancelAnimationFrame' ).mockImplementation(() => {});

        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const onTick = vi.fn(() =>
        {
            throw new Error( 'Consumer onTick failure' );
        });
        const onFlaw = vi.fn(() =>
        {
            throw new Error( 'Consumer onFlaw failure' );
        });

        const recording = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 4,
                    skippedNodes  : 0,
                    boxes         : [ createBox({ id : 1, tag : 'button', text : 'Click Me' }) ]
                },
                {
                    type      : REPLAY_EVENT_TYPE.CLICK,
                    timestamp : 400,
                    x         : 50,
                    y         : 25,
                    targetId  : 1
                },
                {
                    type       : REPLAY_EVENT_TYPE.FLAW,
                    timestamp  : 500,
                    kind       : REPLAY_FLAW_KIND.DEAD_CONTROL,
                    priority   : REPLAY_FLAW_PRIORITY.LOW,
                    x          : 50,
                    y          : 25,
                    clickCount : 1,
                    targetId   : 1
                },
                {
                    type      : REPLAY_EVENT_TYPE.CLICK,
                    timestamp : 1000,
                    x         : 70,
                    y         : 35,
                    targetId  : 1
                }
            ],
            { duration : 2000 }
        );

        const player = createPlayer( host, recording, {
            onTick : onTick,
            onFlaw : onFlaw
        });
        activePlayers.push( player );

        // Act
        player.play();
        nowMs += 600;
        const frame1 = rafQueue.shift();
        const runFrame1 = (): void =>
        {
            frame1?.( nowMs );
        };
        runFrame1();

        const ripplesBeforeSeek = player.shadowRoot.querySelectorAll( '[data-replay-click-ripple="1"]' ).length;
        const stillPlayingAfterThrow = player.isPlaying;
        const scheduledNextFrame = rafQueue.length > 0;

        player.seek( 800 );
        const ripplesAfterSeek = player.shadowRoot.querySelectorAll( '[data-replay-click-ripple="1"]' ).length;

        nowMs += 400;
        const pendingFrame2 = rafQueue.splice( 0, rafQueue.length );

        for( const cb of pendingFrame2 )
        {
            cb( nowMs );
        }

        const ripplesBeforeDestroy = player.shadowRoot.querySelectorAll( '[data-replay-click-ripple="1"]' ).length;

        player.destroy();
        vi.advanceTimersByTime( 1000 );

        // Assert
        expect( onTick ).toHaveBeenCalled();
        expect( onFlaw ).toHaveBeenCalledTimes( 1 );
        expect( ripplesBeforeSeek ).toBe( 1 );
        expect( stillPlayingAfterThrow ).toBe( true );
        expect( scheduledNextFrame ).toBe( true );
        expect( ripplesAfterSeek ).toBe( 0 );
        expect( ripplesBeforeDestroy ).toBe( 1 );
        expect( host.children.length ).toBe( 0 );
    });

    it( 'omits non-visible boxes (hidden, display:none, opacity:0, zero-size, off-viewport, and scroll-clipped) from the rendered player DOM, rebases visible overflowing children, and restores DOM box.order on re-entry', () =>
    {
        // Arrange
        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const recording = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 32,
                    skippedNodes  : 4,
                    boxes :
                    [
                        createBox({ id : 1, x : 20, y : 20, w : 200, h : 50, styleId : 1, order : 1, text : 'Top Card' }),
                        createBox({ id : 2, x : 20, y : 80, w : 200, h : 40, styleId : 1, order : 2, hidden : true, text : 'Hidden Flag' }),
                        createBox({ id : 3, x : 20, y : 130, w : 200, h : 40, styleId : 2, order : 3, text : 'Display None' }),
                        createBox({ id : 4, x : 20, y : 180, w : 200, h : 40, styleId : 3, order : 4, text : 'Opacity Zero' }),
                        createBox({ id : 5, x : 20, y : 230, w : 0, h : 0, styleId : 4, order : 5 }),
                        createBox({ id : 51, parentId : 5, x : 20, y : 10, w : 180, h : 36, styleId : 1, order : 6, text : 'Visible Child Of Zero Wrapper' }),
                        createBox({ id : 6, x : 20, y : 1100, w : 240, h : 60, styleId : 1, order : 7, text : 'Below Fold' }),
                        createBox({ id : 7, x : -500, y : 20, w : 120, h : 40, fixed : true, styleId : 1, order : 8, text : 'Offscreen Fixed' }),
                        createBox({ id : 8, x : 300, y : 80, w : 260, h : 140, scrollable : true, scrollTop : 0, styleId : 5, order : 9 }),
                        createBox({ id : 81, parentId : 8, x : 16, y : 16, w : 220, h : 36, styleId : 1, order : 10, text : 'Visible Scroll Row' }),
                        createBox({ id : 82, parentId : 8, x : 16, y : 260, w : 220, h : 36, styleId : 1, order : 11, text : 'Clipped Scroll Row' }),
                        createBox({ id : 9, x : 20, y : 950, w : 240, h : 80, styleId : 4, order : 12 }),
                        createBox({ id : 91, parentId : 9, x : 20, y : -630, w : 200, h : 44, styleId : 1, order : 13, text : 'Overflowing Child In Viewport' }),
                        createBox({ id : 12, x : 20, y : 420, w : 200, h : 44, styleId : 1, order : 14, text : 'Bottom Anchor' })
                    ]
                },
                {
                    type      : REPLAY_EVENT_TYPE.SCROLL,
                    timestamp : 1000,
                    scrollX   : 0,
                    scrollY   : 800
                },
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 1200,
                    upserts   : [ createBox({ id : 6, x : 20, y : 1100, w : 240, h : 60, styleId : 1, order : 7, text : 'Below Fold Updated' }) ],
                    moves     : [],
                    removals  : []
                },
                {
                    type      : REPLAY_EVENT_TYPE.SCROLL,
                    timestamp : 2000,
                    scrollX   : 0,
                    scrollY   : 0
                }
            ],
            {
                duration : 3000,
                styles :
                {
                    1 : { bg : 'rgb(30, 41, 59)', color : 'rgb(248, 250, 252)' },
                    2 : { display : 'none', bg : 'rgb(239, 68, 68)' },
                    3 : { opacity : '0', bg : 'rgb(234, 179, 8)' },
                    4 : { overflow : 'visible' },
                    5 : { bg : 'rgb(15, 23, 42)', overflow : 'auto' }
                }
            }
        );

        // Act
        const player = createPlayer( host, recording );
        activePlayers.push( player );

        const initialBoxIds = Array.from( player.shadowRoot.querySelectorAll( '[data-box-id]' )).map(( el ) => Number( el.getAttribute( 'data-box-id' )));
        const zeroChildEl   = player.shadowRoot.querySelector( '[data-box-id="51"]' ) as HTMLElement | null;
        const overflowEl    = player.shadowRoot.querySelector( '[data-box-id="91"]' ) as HTMLElement | null;

        player.seek( 1500 );
        const midTopCardEl   = player.shadowRoot.querySelector( '[data-box-id="1"]' );
        const midBelowFoldEl = player.shadowRoot.querySelector( '[data-box-id="6"]' );

        player.seek( 2500 );
        const endTopCardEl  = player.shadowRoot.querySelector( '[data-box-id="1"]' );
        const docCanvas     = endTopCardEl?.parentElement;
        const directOrderIds = Array.from( docCanvas?.children ?? []).map(( el ) => Number( el.getAttribute( 'data-box-id' )));

        // Assert
        expect( initialBoxIds ).toContain( 1 );
        expect( initialBoxIds ).toContain( 51 );
        expect( initialBoxIds ).toContain( 8 );
        expect( initialBoxIds ).toContain( 81 );
        expect( initialBoxIds ).toContain( 91 );
        expect( initialBoxIds ).toContain( 12 );

        expect( initialBoxIds ).not.toContain( 2 );
        expect( initialBoxIds ).not.toContain( 3 );
        expect( initialBoxIds ).not.toContain( 4 );
        expect( initialBoxIds ).not.toContain( 5 );
        expect( initialBoxIds ).not.toContain( 6 );
        expect( initialBoxIds ).not.toContain( 7 );
        expect( initialBoxIds ).not.toContain( 82 );
        expect( initialBoxIds ).not.toContain( 9 );

        expect( zeroChildEl?.style.left ).toBe( '40px' );
        expect( zeroChildEl?.style.top ).toBe( '240px' );
        expect( overflowEl?.style.left ).toBe( '40px' );
        expect( overflowEl?.style.top ).toBe( '320px' );

        expect( midTopCardEl ).toBeNull();
        expect( midBelowFoldEl?.textContent ).toContain( 'Below Fold Updated' );
        expect( endTopCardEl ).not.toBeNull();
        expect( directOrderIds[ 0 ]).toBe( 1 );
    });

    it( 'renders recording.rootStyle, shared .r-s<id> CSS classes from ext, and preserveDormant keyframes', () =>
    {
        // Arrange
        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const recording = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 8,
                    skippedNodes  : 0,
                    boxes :
                    [
                        createBox({ id : 1, x : 20, y : 20, w : 200, h : 48, styleId : 2, text : 'Shared Base Card' }),
                        createBox({ id : 2, x : 20, y : 1200, w : 200, h : 48, styleId : 3, text : 'Dormant Below Fold' })
                    ]
                },
                {
                    type            : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp       : 1000,
                    viewportW       : 800,
                    viewportH       : 600,
                    scrollX         : 0,
                    scrollY         : 0,
                    background      : '#0f172a',
                    totalDomNodes   : 8,
                    skippedNodes    : 0,
                    preserveDormant : true,
                    boxes :
                    [
                        createBox({ id : 1, x : 20, y : 20, w : 200, h : 48, styleId : 2, text : 'Shared Base Card v2' })
                    ]
                },
                {
                    type      : REPLAY_EVENT_TYPE.SCROLL,
                    timestamp : 1500,
                    scrollX   : 0,
                    scrollY   : 900
                }
            ],
            {
                duration : 2000,
                rootStyle :
                {
                    fontFamily : 'Inter, system-ui, sans-serif',
                    fontSize   : '16px',
                    color      : 'rgb(248, 250, 252)'
                },
                styles :
                {
                    1 : { radius : '12px', fontWeight : '600' },
                    2 : { ext : [ 1 ], bg : 'rgb(37, 99, 235)' },
                    3 : { ext : [ 1 ], bg : 'rgb(16, 185, 129)' }
                }
            }
        );

        // Act
        const player = createPlayer( host, recording );
        activePlayers.push( player );

        const styleText = player.shadowRoot.querySelector( 'style[data-replay-scoped-styles="1"]' )?.textContent ?? '';
        const card1El   = player.shadowRoot.querySelector( '[data-box-id="1"]' ) as HTMLElement | null;
        const card1Cls  = card1El?.className ?? '';

        player.seek( 1600 );
        const dormantMountedEl = player.shadowRoot.querySelector( '[data-box-id="2"]' ) as HTMLElement | null;

        // Assert
        expect( styleText ).toContain( 'font-family:Inter, system-ui, sans-serif' );
        expect( styleText ).toContain( '.r-s1' );
        expect( card1Cls ).toBe( 'r-s1' );
        expect( dormantMountedEl ).not.toBeNull();
        expect( dormantMountedEl?.textContent ).toBe( 'Dormant Below Fold' );
        expect( dormantMountedEl?.className ).toBe( 'r-s1' );
    });

    it( 'renders the root style active at the current time so seeking back across a mid-session dark-mode toggle restores the earlier root colours', () =>
    {
        // Arrange
        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const sessionDict = createSessionDictionaryState();
        const lightRoot   = { color : 'rgb(15, 23, 42)', bg : 'rgb(255, 255, 255)', fontFamily : 'Inter, sans-serif' };
        const darkRoot    = { color : 'rgb(241, 245, 249)', bg : 'rgb(2, 6, 23)', fontFamily : 'Inter, sans-serif' };

        const lightChunk = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#ffffff',
                    totalDomNodes : 4,
                    skippedNodes  : 0,
                    boxes         : [ createBox({ id : 1, text : 'Themed Card' }) ]
                }
            ],
            {
                duration        : 2000,
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-theme',
                frameNumber     : 1,
                sessionOffsetMs : 0,
                rootStyle       : lightRoot
            },
            sessionDict
        );
        const darkChunk = createRecording(
            [
                {
                    type      : REPLAY_EVENT_TYPE.RESIZE,
                    timestamp : 0,
                    viewportW : 800,
                    viewportH : 600
                }
            ],
            {
                duration        : 2000,
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-theme',
                frameNumber     : 2,
                sessionOffsetMs : 2000,
                rootStyle       : darkRoot
            },
            sessionDict
        );
        const rootRule = (): string =>
        {
            const sr       = host.firstElementChild?.shadowRoot;
            const stageUid = sr?.querySelector( '[data-replay-stage]' )?.getAttribute( 'data-replay-stage' ) ?? '';
            const sheet    = sr?.querySelector( 'style[data-replay-scoped-styles="1"]' )?.textContent ?? '';

            return sheet.split( '\n' ).find(( line ) => line.startsWith( `:where([data-replay-stage="${stageUid}"]){` )) ?? '';
        };

        // Act
        const player = createPlayer( host, lightChunk );
        activePlayers.push( player );
        player.appendChunk( darkChunk );
        const ruleAfterAppend = rootRule();

        player.seek( 2500 );
        const ruleInDark = rootRule();

        player.seek( 500 );
        const ruleBackInLight = rootRule();

        player.loadRecording([ lightChunk, darkChunk ]);
        const ruleAfterReload = rootRule();

        // Assert
        expect( darkChunk.rs ).toBeDefined();
        expect( ruleAfterAppend ).toContain( 'color:rgb(15, 23, 42)' );
        expect( ruleAfterAppend ).toContain( 'background-color:rgb(255, 255, 255)' );
        expect( ruleInDark ).toContain( 'color:rgb(241, 245, 249)' );
        expect( ruleInDark ).toContain( 'background-color:rgb(2, 6, 23)' );
        expect( ruleBackInLight ).toContain( 'color:rgb(15, 23, 42)' );
        expect( ruleBackInLight ).not.toContain( 'rgb(2, 6, 23)' );
        expect( ruleAfterReload ).toContain( 'color:rgb(15, 23, 42)' );
    });

    it( 'switches the root style at the exact time of a RESIZE root-style carrier inside a chunk, lets a carrier override its chunk header at the same timestamp, and restores the header style when seeking back', () =>
    {
        // Arrange
        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const sessionDict = createSessionDictionaryState();
        const lightRoot   = { color : 'rgb(15, 23, 42)', bg : 'rgb(255, 255, 255)', fontFamily : 'Inter, sans-serif' };
        const darkRoot    = { color : 'rgb(241, 245, 249)', bg : 'rgb(2, 6, 23)', fontFamily : 'Inter, sans-serif' };
        const carrier     = ( timestamp: number, rootStyle?: typeof lightRoot ): ReplayEvent => ({
            type      : REPLAY_EVENT_TYPE.RESIZE,
            timestamp : timestamp,
            viewportW : 800,
            viewportH : 600,
            ...( rootStyle ? { rootStyle : rootStyle } : {})
        });
        const chunkOpts = ( frameNumber: number, rootStyle: typeof lightRoot ): Partial<DecodedReplayFrame> => ({
            duration        : 2000,
            mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
            sessionId       : 'sess-carrier',
            frameNumber     : frameNumber,
            sessionOffsetMs : ( frameNumber - 1 ) * 2000,
            rootStyle       : rootStyle
        });
        const firstChunk = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#ffffff',
                    totalDomNodes : 4,
                    skippedNodes  : 0,
                    boxes         : [ createBox({ id : 1, text : 'Themed Card' }) ]
                },
                carrier( 600 ),
                carrier( 1000, darkRoot )
            ],
            chunkOpts( 1, lightRoot ),
            sessionDict
        );
        const secondChunk = createRecording([ carrier( 0, lightRoot ), carrier( 1000 ) ], chunkOpts( 2, darkRoot ), sessionDict );
        const rootRule    = (): string =>
        {
            const sr       = host.firstElementChild?.shadowRoot;
            const stageUid = sr?.querySelector( '[data-replay-stage]' )?.getAttribute( 'data-replay-stage' ) ?? '';
            const sheet    = sr?.querySelector( 'style[data-replay-scoped-styles="1"]' )?.textContent ?? '';

            return sheet.split( '\n' ).find(( line ) => line.startsWith( `:where([data-replay-stage="${stageUid}"]){` )) ?? '';
        };
        const ruleAt = ( player: ReplayPlayer, timeMs: number ): string =>
        {
            player.seek( timeMs );

            return rootRule();
        };

        // Act
        const player       = createPlayer( host, firstChunk );
        activePlayers.push( player );
        const lightAt500   = ruleAt( player, 500 );
        const lightAt999   = ruleAt( player, 999 );
        const darkAt1000   = ruleAt( player, 1000 );
        const darkAt1500   = ruleAt( player, 1500 );
        const lightBack500 = ruleAt( player, 500 );
        player.appendChunk( secondChunk );
        const darkAt1900   = ruleAt( player, 1900 );
        const lightAt2500  = ruleAt( player, 2500 );

        // Assert
        expect( lightAt500 ).toContain( 'color:rgb(15, 23, 42)' );
        expect( lightAt500 ).toContain( 'background-color:rgb(255, 255, 255)' );
        expect( lightAt999 ).toContain( 'background-color:rgb(255, 255, 255)' );
        expect( darkAt1000 ).toContain( 'background-color:rgb(2, 6, 23)' );
        expect( darkAt1500 ).toContain( 'color:rgb(241, 245, 249)' );
        expect( darkAt1500 ).toContain( 'background-color:rgb(2, 6, 23)' );
        expect( darkAt1500 ).toContain( 'font-family:Inter, sans-serif' );
        expect( lightBack500 ).toContain( 'color:rgb(15, 23, 42)' );
        expect( lightBack500 ).not.toContain( 'rgb(2, 6, 23)' );
        expect( darkAt1900 ).toContain( 'background-color:rgb(2, 6, 23)' );
        expect( lightAt2500 ).toContain( 'background-color:rgb(255, 255, 255)' );
        expect( lightAt2500 ).not.toContain( 'rgb(2, 6, 23)' );
    });

    it( 'shifts RESIZE root-style carrier entries together with their chunk when an earlier ring-buffer clip rebases the timeline', () =>
    {
        // Arrange
        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const lightRoot = { bg : 'rgb(255, 255, 255)' };
        const darkRoot  = { bg : 'rgb(2, 6, 23)' };
        const snapshot  = ( text: string ): ReplayEvent => ({
            type          : REPLAY_EVENT_TYPE.SNAPSHOT,
            timestamp     : 0,
            viewportW     : 800,
            viewportH     : 600,
            scrollX       : 0,
            scrollY       : 0,
            background    : '#ffffff',
            totalDomNodes : 4,
            skippedNodes  : 0,
            boxes         : [ createBox({ id : 1, text : text }) ]
        });
        const clip = ( frameNumber: number, sessionOffsetMs: number, events: ReplayEvent[]): ReplayRecording => createRecording( events, {
            duration        : 2000,
            mode            : REPLAY_CAPTURE_MODE.RING_BUFFER,
            sessionId       : 'sess-rebase',
            frameNumber     : frameNumber,
            sessionOffsetMs : sessionOffsetMs,
            rootStyle       : lightRoot
        });
        const laterClip = clip( 2, 5000, [
            snapshot( 'Later' ),
            { type : REPLAY_EVENT_TYPE.RESIZE, timestamp : 1000, viewportW : 800, viewportH : 600, rootStyle : darkRoot }
        ]);
        const rootRule = (): string =>
        {
            const sr       = host.firstElementChild?.shadowRoot;
            const stageUid = sr?.querySelector( '[data-replay-stage]' )?.getAttribute( 'data-replay-stage' ) ?? '';
            const sheet    = sr?.querySelector( 'style[data-replay-scoped-styles="1"]' )?.textContent ?? '';

            return sheet.split( '\n' ).find(( line ) => line.startsWith( `:where([data-replay-stage="${stageUid}"]){` )) ?? '';
        };

        // Act
        const player = createPlayer( host, laterClip );
        activePlayers.push( player );
        player.appendChunk( clip( 1, 2000, [ snapshot( 'Earlier' ) ]));
        player.seek( 1500 );
        const ruleInEarlier = rootRule();
        player.seek( 3500 );
        const ruleBeforeCarrier = rootRule();
        player.seek( 4500 );
        const ruleAfterCarrier = rootRule();

        // Assert
        expect( player.duration ).toBe( 5000 );
        expect( ruleInEarlier ).toContain( 'background-color:rgb(255, 255, 255)' );
        expect( ruleBeforeCarrier ).toContain( 'background-color:rgb(255, 255, 255)' );
        expect( ruleAfterCarrier ).toContain( 'background-color:rgb(2, 6, 23)' );
    });

    it( 'Covers Sync Overloads & Barrel Exports: mounts v3 ReplayRecording and JSON string inputs synchronously with zero await and exposes zero inspector or buildShortSelector symbols on ReplayIndex', () =>
    {
        // Arrange
        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const initialFrame = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 4,
                    skippedNodes  : 0,
                    boxes         : [ createBox({ id : 1, text : 'Mounted Sync 1' }) ]
                }
            ],
            { duration : 1000 }
        );

        const sessionDict  = createSessionDictionaryState();
        const sharedStyles =
        {
            1 : { bg : 'rgb(30, 41, 59)', color : 'rgb(248, 250, 252)' },
            2 : { bg : 'rgb(37, 99, 235)', color : 'rgb(255, 255, 255)' }
        };

        const streamFrame1 = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 4,
                    skippedNodes  : 0,
                    boxes         : [ createBox({ id : 1, styleId : 1, text : 'JSON String Frame 1' }) ]
                }
            ],
            {
                duration        : 2000,
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-sync',
                frameNumber     : 1,
                sessionOffsetMs : 0,
                styles          : sharedStyles
            },
            sessionDict
        );

        const streamDeltaFrame2 = createRecording(
            [
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 500,
                    upserts   : [ createBox({ id : 1, styleId : 2, text : 'Sync Delta Frame 2' }) ],
                    moves     : [],
                    removals  : []
                }
            ],
            {
                duration        : 2000,
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-sync',
                frameNumber     : 2,
                sessionOffsetMs : 2000,
                styles          : sharedStyles
            },
            sessionDict
        );

        const streamDeltaFrame3 = createRecording(
            [
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 500,
                    upserts   : [ createBox({ id : 1, styleId : 1, text : 'JSON Delta Frame 3' }) ],
                    moves     : [],
                    removals  : []
                }
            ],
            {
                duration        : 1000,
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-sync',
                frameNumber     : 3,
                sessionOffsetMs : 4000,
                styles          : sharedStyles
            },
            sessionDict
        );

        // Act
        const player = createPlayer( host, initialFrame );
        activePlayers.push( player );
        const syncMountText = player.shadowRoot.querySelector( '[data-box-id="1"]' )?.textContent;

        const loadReturn    = player.loadRecording( JSON.stringify( streamFrame1 ));
        const afterJsonLoad = player.shadowRoot.querySelector( '[data-box-id="1"]' )?.textContent;

        const appendObjReturn = player.appendChunk( streamDeltaFrame2 );
        player.seek( 2600 );
        const afterObjAppend = player.shadowRoot.querySelector( '[data-box-id="1"]' )?.textContent;

        const appendStrReturn = player.appendChunk( JSON.stringify( streamDeltaFrame3 ));
        player.seek( 4600 );
        const afterStrAppend = player.shadowRoot.querySelector( '[data-box-id="1"]' )?.textContent;

        const barrelRecord = ReplayIndex as Record<string, unknown>;

        // Assert
        expect( syncMountText ).toBe( 'Mounted Sync 1' );
        expect( loadReturn ).toBeUndefined();
        expect( afterJsonLoad ).toBe( 'JSON String Frame 1' );
        expect( appendObjReturn ).toBeUndefined();
        expect( afterObjAppend ).toBe( 'Sync Delta Frame 2' );
        expect( appendStrReturn ).toBeUndefined();
        expect( afterStrAppend ).toBe( 'JSON Delta Frame 3' );
        expect( player.duration ).toBe( 5000 );
        expect( player.ready ).toBeInstanceOf( Promise );

        expect( ReplayIndex.REPLAY_PROTOCOL_VERSION ).toBe( 3 );
        expect( ReplayIndex.REPLAY_PROTOCOL_VERSION ).toBe( REPLAY_PROTOCOL_VERSION );
        expect( ReplayIndex.REPLAY_WIRE_MODE ).toBe( REPLAY_WIRE_MODE );
        expect( ReplayIndex.REPLAY_EVENT_OPCODE ).toBe( REPLAY_EVENT_OPCODE );
        expect( ReplayIndex.STYLE_PROP_KEYS.length ).toBeGreaterThan( 20 );
        expect( typeof ReplayIndex.encodeReplayFrame ).toBe( 'function' );
        expect( typeof ReplayIndex.decodeReplayFrame ).toBe( 'function' );
        expect( typeof ReplayIndex.compressReplayFrame ).toBe( 'function' );
        expect( typeof ReplayIndex.decompressReplayFrame ).toBe( 'function' );
        expect( typeof ReplayIndex.createSessionDictionaryState ).toBe( 'function' );
        expect( typeof ReplayIndex.cloneSessionDictionaryState ).toBe( 'function' );
        expect( typeof ReplayIndex.commitSessionDictionaryState ).toBe( 'function' );
        expect( typeof ReplayIndex.expandTransitiveStyleIds ).toBe( 'function' );
        expect( typeof ReplayIndex.parseReplayRecordingInput ).toBe( 'function' );
        expect( typeof ReplayIndex.createReplayDecodeContext ).toBe( 'function' );
        expect( typeof ReplayIndex.resetReplayDecodeContext ).toBe( 'function' );
        expect( typeof ReplayIndex.ingestContiguousReplayFrame ).toBe( 'function' );
        expect( typeof ReplayIndex.isGzipBytes ).toBe( 'function' );
        expect( typeof ReplayIndex.readBinaryInputBytes ).toBe( 'function' );
        expect( typeof ReplayIndex.estimateCompactBoxBytes ).toBe( 'function' );
        expect( typeof ReplayIndex.estimateCompactStyleBytes ).toBe( 'function' );
        expect( typeof ReplayIndex.estimateCompactEventBytes ).toBe( 'function' );

        expect( 'DesignerInspector' in barrelRecord ).toBe( false );
        expect( 'isBoxVisibleInViewport' in barrelRecord ).toBe( false );
        expect( 'buildShortSelector' in barrelRecord ).toBe( false );
        expect( 'retargetStageCss' in barrelRecord ).toBe( false );
        expect( 'splitTopLevel' in barrelRecord ).toBe( false );
        expect( 'cloneClickCountsRecord' in barrelRecord ).toBe( false );
    });

    it( 'sorts and drains 3 delta-dictionary chunks [frame3, frame1, frame2] and out-of-order appendChunk(frame2 -> frame1 -> frame3) identically to a single-frame export', () =>
    {
        // Arrange
        const singleHost = document.createElement( 'div' );
        const batchHost  = document.createElement( 'div' );
        const streamHost = document.createElement( 'div' );
        document.body.appendChild( singleHost );
        document.body.appendChild( batchHost );
        document.body.appendChild( streamHost );

        const sharedStyles =
        {
            1 : { color : 'rgb(248, 250, 252)', fontSize : '15px' },
            2 : { ext : [ 1 ], bg : 'rgb(30, 41, 59)' },
            3 : { ext : [ 1 ], bg : 'rgb(37, 99, 235)' }
        };

        const singleRecording = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 6,
                    skippedNodes  : 0,
                    boxes         : [ createBox({ id : 1, styleId : 2, text : 'Step One' }) ]
                },
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 2500,
                    upserts   : [ createBox({ id : 1, styleId : 3, text : 'Step Two' }) ],
                    moves     : [],
                    removals  : []
                },
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 4500,
                    upserts   : [ createBox({ id : 1, styleId : 2, text : 'Step Three' }) ],
                    moves     : [],
                    removals  : []
                },
                {
                    type      : REPLAY_EVENT_TYPE.ERROR,
                    timestamp : 5200,
                    source    : 'onerror',
                    message   : 'Final Crash'
                }
            ],
            {
                duration : 6000,
                styles   : sharedStyles
            }
        );

        const sessionDict = createSessionDictionaryState();
        const frame1      = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 6,
                    skippedNodes  : 0,
                    boxes         : [ createBox({ id : 1, styleId : 2, text : 'Step One' }) ]
                }
            ],
            {
                duration        : 2000,
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-reorder',
                frameNumber     : 1,
                sessionOffsetMs : 0,
                styles          : sharedStyles
            },
            sessionDict
        );

        const frame2 = createRecording(
            [
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 500,
                    upserts   : [ createBox({ id : 1, styleId : 3, text : 'Step Two' }) ],
                    moves     : [],
                    removals  : []
                }
            ],
            {
                duration        : 2000,
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-reorder',
                frameNumber     : 2,
                sessionOffsetMs : 2000,
                styles          : sharedStyles
            },
            sessionDict
        );

        const frame3 = createRecording(
            [
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 500,
                    upserts   : [ createBox({ id : 1, styleId : 2, text : 'Step Three' }) ],
                    moves     : [],
                    removals  : []
                },
                {
                    type      : REPLAY_EVENT_TYPE.ERROR,
                    timestamp : 1200,
                    source    : 'onerror',
                    message   : 'Final Crash'
                }
            ],
            {
                duration        : 2000,
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-reorder',
                frameNumber     : 3,
                sessionOffsetMs : 4000,
                styles          : sharedStyles
            },
            sessionDict
        );

        // Act
        const singlePlayer = createPlayer( singleHost, singleRecording );
        const batchPlayer  = createPlayer( batchHost, [ frame3, frame1, frame2 ]);
        const streamPlayer = createPlayer( streamHost, []);
        activePlayers.push( singlePlayer, batchPlayer, streamPlayer );

        streamPlayer.appendChunk( frame2 );
        const durationBeforeFrame1 = streamPlayer.duration;
        streamPlayer.appendChunk( frame1 );
        const durationAfterFrame1And2 = streamPlayer.duration;
        streamPlayer.appendChunk( frame3 );

        const sampleTimes = [ 0, 2600, 4600, 5300 ];
        const singleTexts: Array<string | undefined> = [];
        const batchTexts: Array<string | undefined>  = [];
        const streamTexts: Array<string | undefined> = [];

        for( const t of sampleTimes )
        {
            singlePlayer.seek( t );
            batchPlayer.seek( t );
            streamPlayer.seek( t );
            singleTexts.push( singlePlayer.shadowRoot.querySelector( '[data-box-id="1"]' )?.textContent ?? undefined );
            batchTexts.push( batchPlayer.shadowRoot.querySelector( '[data-box-id="1"]' )?.textContent ?? undefined );
            streamTexts.push( streamPlayer.shadowRoot.querySelector( '[data-box-id="1"]' )?.textContent ?? undefined );
        }

        // Assert
        expect( durationBeforeFrame1 ).toBe( 0 );
        expect( durationAfterFrame1And2 ).toBe( 4000 );
        expect( batchPlayer.duration ).toBe( 6000 );
        expect( streamPlayer.duration ).toBe( 6000 );
        expect( batchTexts ).toEqual([ 'Step One', 'Step Two', 'Step Three', 'Step Three' ]);
        expect( batchTexts ).toEqual( singleTexts );
        expect( streamTexts ).toEqual( singleTexts );
        expect( batchPlayer.getFlawWindows()).toEqual( singlePlayer.getFlawWindows());
        expect( streamPlayer.getFlawWindows()).toEqual( singlePlayer.getFlawWindows());
    });

    it( 'auto-detects gzip Blob/ArrayBuffer vs raw UTF-8 unload tail bytes and preserves flawReel + autoPlay across createPlayer.ready', async () =>
    {
        // Arrange
        vi.spyOn( window, 'requestAnimationFrame' ).mockImplementation(() => 42 );
        vi.spyOn( window, 'cancelAnimationFrame' ).mockImplementation(() => {});

        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const sessionDict  = createSessionDictionaryState();
        const sharedStyles =
        {
            1 : { bg : 'rgb(30, 41, 59)', color : 'rgb(248, 250, 252)' }
        };

        const frame1 = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 4,
                    skippedNodes  : 0,
                    boxes         : [ createBox({ id : 1, text : 'Binary Frame 1' }) ]
                }
            ],
            {
                duration        : 5000,
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-bin',
                frameNumber     : 1,
                sessionOffsetMs : 0,
                styles          : sharedStyles
            },
            sessionDict
        );

        const frame2 = createRecording(
            [
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 1000,
                    upserts   : [ createBox({ id : 1, text : 'Binary Frame 2' }) ],
                    moves     : [],
                    removals  : []
                }
            ],
            {
                duration        : 5000,
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-bin',
                frameNumber     : 2,
                sessionOffsetMs : 5000,
                styles          : sharedStyles
            },
            sessionDict
        );

        const unloadTailFrame3 = createRecording(
            [
                {
                    type      : REPLAY_EVENT_TYPE.ERROR,
                    timestamp : 500,
                    source    : 'onerror',
                    message   : 'Binary Unload Crash'
                }
            ],
            {
                duration        : 2000,
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-bin',
                frameNumber     : 3,
                sessionOffsetMs : 10000,
                truncatedUnload : true,
                styles          : sharedStyles
            },
            sessionDict
        );

        const gzBytes1      = await compressReplayFrame( frame1 );
        const gzBytes2      = await compressReplayFrame( frame2 );
        const gzBlob1       = new Blob([ gzBytes1.slice().buffer ], { type : 'application/gzip' });
        const gzArrayBuf2   = gzBytes2.slice().buffer;
        const rawUtf8Bytes3 = new TextEncoder().encode( JSON.stringify( unloadTailFrame3 ));

        // Act
        const player = createPlayer( host, [ gzBlob1, gzArrayBuf2, rawUtf8Bytes3 ], {
            flawReel : true,
            autoPlay : true
        });
        activePlayers.push( player );
        await player.ready;

        const isPlayingAfterReady = player.isPlaying;
        const flawReelAfterReady  = player.flawReel;
        const startTimeAfterReady = player.currentTime;

        player.pause();
        player.seek( 6500 );
        const textAt6500 = player.shadowRoot.querySelector( '[data-box-id="1"]' )?.textContent;

        // Assert
        expect( isGzipBytes( gzBytes1 )).toBe( true );
        expect( isGzipBytes( rawUtf8Bytes3 )).toBe( false );
        expect( player.duration ).toBe( 12000 );
        expect( isPlayingAfterReady ).toBe( true );
        expect( flawReelAfterReady ).toBe( true );
        expect( startTimeAfterReady ).toBe( 8500 );
        expect( textAt6500 ).toBe( 'Binary Frame 2' );
    });

    it( 'deduplicates repeated (sessionId, frameNumber), resets stage on sessionId change, and replaces standalone fn:undefined preview cleanly on numbered appendChunk', () =>
    {
        // Arrange
        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const previewFrame = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 4,
                    skippedNodes  : 0,
                    boxes         : [ createBox({ id : 99, text : 'Standalone Preview' }) ]
                }
            ],
            { duration : 1500 }
        );

        const alphaDict   = createSessionDictionaryState();
        const alphaFrame1 = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 4,
                    skippedNodes  : 0,
                    boxes         : [ createBox({ id : 1, text : 'Alpha Frame 1' }) ]
                }
            ],
            {
                duration        : 2000,
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-alpha',
                frameNumber     : 1,
                sessionOffsetMs : 0
            },
            alphaDict
        );

        const alphaFrame2 = createRecording(
            [
                {
                    type      : REPLAY_EVENT_TYPE.ERROR,
                    timestamp : 500,
                    source    : 'onerror',
                    message   : 'Alpha Error'
                }
            ],
            {
                duration        : 2000,
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-alpha',
                frameNumber     : 2,
                sessionOffsetMs : 2000
            },
            alphaDict
        );

        const betaDict   = createSessionDictionaryState();
        const betaFrame1 = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 4,
                    skippedNodes  : 0,
                    boxes         : [ createBox({ id : 2, text : 'Beta Session Fresh' }) ]
                }
            ],
            {
                duration        : 1800,
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-beta',
                frameNumber     : 1,
                sessionOffsetMs : 0
            },
            betaDict
        );

        // Act
        const player = createPlayer( host, previewFrame );
        activePlayers.push( player );
        const previewBeforeNumbered = player.shadowRoot.querySelector( '[data-box-id="99"]' )?.textContent;

        player.appendChunk( alphaFrame1 );
        player.appendChunk( alphaFrame2 );
        const previewAfterAlpha   = player.shadowRoot.querySelector( '[data-box-id="99"]' );
        const alphaPinsFirstCount = player.getFlawWindows().flatMap(( w ) => w.pins ).length;

        player.appendChunk( alphaFrame2 );
        const alphaPinsAfterDup = player.getFlawWindows().flatMap(( w ) => w.pins ).length;

        player.seek( 2500 );
        player.appendChunk( betaFrame1 );
        const alphaBoxAfterSessionChange = player.shadowRoot.querySelector( '[data-box-id="1"]' );
        const betaBoxAfterSessionChange  = player.shadowRoot.querySelector( '[data-box-id="2"]' )?.textContent;

        // Assert
        expect( previewBeforeNumbered ).toBe( 'Standalone Preview' );
        expect( previewAfterAlpha ).toBeNull();
        expect( alphaPinsFirstCount ).toBe( 1 );
        expect( alphaPinsAfterDup ).toBe( 1 );
        expect( alphaBoxAfterSessionChange ).toBeNull();
        expect( betaBoxAfterSessionChange ).toBe( 'Beta Session Fresh' );
        expect( player.duration ).toBe( 1800 );
        expect( player.currentTime ).toBe( 0 );
    });

    it( 'discards stale delayed gzip loads superseded by sync loadRecording or destroy() and recovers queue after malformed binary rejections', async () =>
    {
        // Arrange
        const host1 = document.createElement( 'div' );
        const host2 = document.createElement( 'div' );
        const host3 = document.createElement( 'div' );
        document.body.appendChild( host1 );
        document.body.appendChild( host2 );
        document.body.appendChild( host3 );

        const staleFrameA = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 4,
                    skippedNodes  : 0,
                    boxes         : [ createBox({ id : 10, text : 'Stale Binary A' }) ]
                }
            ],
            { duration : 4000 }
        );

        const syncFrameB = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 4,
                    skippedNodes  : 0,
                    boxes         : [ createBox({ id : 20, text : 'Fresh Sync B' }) ]
                }
            ],
            { duration : 1500 }
        );

        const recoveredFrameC = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 4,
                    skippedNodes  : 0,
                    boxes         : [ createBox({ id : 30, text : 'Recovered Binary C' }) ]
                }
            ],
            { duration : 2500 }
        );

        const gzBytesA  = await compressReplayFrame( staleFrameA );
        const gzBytesC  = await compressReplayFrame( recoveredFrameC );
        const gzipBlobA = new Blob([ gzBytesA.slice().buffer ], { type : 'application/gzip' });
        const gzipBlobC = new Blob([ gzBytesC.slice().buffer ], { type : 'application/gzip' });

        vi.useFakeTimers();
        const restoreDelayedStreams = stubCompressionStreams({ delayMs : 60 });
        cleanupCallbacks.push( restoreDelayedStreams );

        // Act
        const player1 = createPlayer( host1, []);
        const player2 = createPlayer( host2, []);
        activePlayers.push( player1, player2 );

        const stalePromise = player1.loadRecording( gzipBlobA );
        player1.loadRecording( syncFrameB );
        const mountedImmediatelyB = player1.shadowRoot.querySelector( '[data-box-id="20"]' )?.textContent;

        const destroyedPromise = player2.loadRecording( gzipBlobA );
        player2.destroy();

        await vi.advanceTimersByTimeAsync( 100 );
        await stalePromise;
        await destroyedPromise;

        restoreDelayedStreams();
        vi.useRealTimers();

        const corruptGzipBytes = new Uint8Array([ 0x1f, 0x8b, 0x08, 0x00, 0xff, 0x00 ]);
        const badCtorPlayer    = createPlayer( host3, corruptGzipBytes );
        activePlayers.push( badCtorPlayer );

        // Assert
        expect( mountedImmediatelyB ).toBe( 'Fresh Sync B' );
        expect( player1.shadowRoot.querySelector( '[data-box-id="10"]' )).toBeNull();
        expect( player1.shadowRoot.querySelector( '[data-box-id="20"]' )?.textContent ).toBe( 'Fresh Sync B' );
        expect( player1.duration ).toBe( 1500 );
        expect( host2.childElementCount ).toBe( 0 );

        await expect( badCtorPlayer.ready ).rejects.toThrow();
        await expect( player1.loadRecording( corruptGzipBytes )).rejects.toThrow();

        await player1.loadRecording( gzipBlobC );
        expect( player1.shadowRoot.querySelector( '[data-box-id="30"]' )?.textContent ).toBe( 'Recovered Binary C' );
        expect( player1.duration ).toBe( 2500 );
    });

    it( 'Covers R12 Protocol Cutover: rejects legacy { version: 1 }, { v: 2 }, and malformed JSON inputs synchronously with a v: 3 protocol error without leaking host DOM', async () =>
    {
        // Arrange
        const ctorHost = document.createElement( 'div' );
        const liveHost = document.createElement( 'div' );
        document.body.appendChild( ctorHost );
        document.body.appendChild( liveHost );

        const legacyV1Object = {
            version   : 1,
            createdAt : 1700000000000,
            duration  : 1000,
            styles    : {},
            events    : [],
            stats     : createStats()
        } as unknown as ReplayRecording;

        const legacyV2Object = {
            v  : 2,
            ts : 1700000000000,
            d  : 1000,
            st : [ 4, 1, 0, 1, 0, 0, 0 ],
            e  : []
        } as unknown as ReplayRecording;

        const validFrame = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 4,
                    skippedNodes  : 0,
                    boxes         : [ createBox({ id : 1, text : 'Valid V3' }) ]
                }
            ],
            { duration : 1000 }
        );

        const player = createPlayer( liveHost, validFrame );
        activePlayers.push( player );
        const legacyV2Bytes = new TextEncoder().encode( JSON.stringify( legacyV2Object ));

        // Act
        const createWithV1Obj   = (): ReplayPlayer => createPlayer( ctorHost, legacyV1Object );
        const createWithV2Obj   = (): ReplayPlayer => createPlayer( ctorHost, legacyV2Object );
        const createWithV2Json  = (): ReplayPlayer => createPlayer( ctorHost, '{"v":2,"ts":1,"d":1,"st":[0,0,0,0,0,0,0],"e":[]}' );
        const createWithBadJson = (): ReplayPlayer => createPlayer( ctorHost, '{"v":3,' );
        const loadWithV2Obj     = (): void => player.loadRecording( legacyV2Object );
        const appendWithNonObj  = (): void => player.appendChunk( '[]' );

        // Assert
        expect( createWithV1Obj ).toThrow( /v:\s*3/i );
        expect( ctorHost.childElementCount ).toBe( 0 );
        expect( createWithV2Obj ).toThrow( /v:\s*3/i );
        expect( ctorHost.childElementCount ).toBe( 0 );
        expect( createWithV2Json ).toThrow( /v:\s*3/i );
        expect( ctorHost.childElementCount ).toBe( 0 );
        expect( createWithBadJson ).toThrow();
        expect( ctorHost.childElementCount ).toBe( 0 );
        expect( loadWithV2Obj ).toThrow( /v:\s*3/i );
        expect( appendWithNonObj ).toThrow( /v:\s*3/i );
        await expect( player.loadRecording( legacyV2Bytes )).rejects.toThrow( /v:\s*3/i );
        expect( player.shadowRoot.querySelector( '[data-box-id="1"]' )?.textContent ).toBe( 'Valid V3' );
    });

    it( 'Covers Findings #7 & #31: narrows loadRecording and appendChunk TypeScript overloads to void, Promise<void>, or void | Promise<void> and restores loadRecording autoPlay', async () =>
    {
        // Arrange
        vi.spyOn( window, 'requestAnimationFrame' ).mockImplementation(() => 1 );
        vi.spyOn( window, 'cancelAnimationFrame' ).mockImplementation(() => {});

        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const syncFrame = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 4,
                    skippedNodes  : 0,
                    boxes         : [ createBox({ id : 1, text : 'AutoPlay Frame' }) ]
                }
            ],
            { duration : 2000 }
        );

        const binaryInput = await compressReplayFrame( syncFrame ) as ReplayBinaryInput;
        const wireInput   = syncFrame as ReplayFrameInput;

        // Act
        const player = createPlayer( host, []);
        activePlayers.push( player );

        const syncLoadRet       = player.loadRecording( syncFrame, true );
        const playingAfterSync  = player.isPlaying;
        player.pause();

        const binaryLoadProm    = player.loadRecording( binaryInput, true );
        await binaryLoadProm;
        const playingAfterAsync = player.isPlaying;
        player.pause();

        const generalLoadRet    = player.loadRecording( wireInput );
        const generalAppendRet  = player.appendChunk( wireInput );
        const syncAppendRet     = player.appendChunk( syncFrame );
        const binaryAppendProm  = player.appendChunk( binaryInput );
        await binaryAppendProm;

        // Assert
        expectTypeOf( syncLoadRet ).toEqualTypeOf<void>();
        expectTypeOf( syncAppendRet ).toEqualTypeOf<void>();
        expectTypeOf( binaryLoadProm ).toEqualTypeOf<Promise<void>>();
        expectTypeOf( binaryAppendProm ).toEqualTypeOf<Promise<void>>();
        expectTypeOf( generalLoadRet ).toEqualTypeOf<void | Promise<void>>();
        expectTypeOf( generalAppendRet ).toEqualTypeOf<void | Promise<void>>();

        expect( syncLoadRet ).toBeUndefined();
        expect( playingAfterSync ).toBe( true );
        expect( playingAfterAsync ).toBe( true );
    });

    it( 'Covers Finding #8: queues synchronous non-binary appendChunk behind in-flight binary createPlayer, loadRecording, and appendChunk while keeping idle sync appendChunk immediate', async () =>
    {
        // Arrange
        const ctorHost = document.createElement( 'div' );
        const loadHost = document.createElement( 'div' );
        document.body.appendChild( ctorHost );
        document.body.appendChild( loadHost );

        const sessionDict  = createSessionDictionaryState();
        const sharedStyles = { 1 : { bg : 'rgb(30, 41, 59)' } };

        const frame1 = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 4,
                    skippedNodes  : 0,
                    boxes         : [ createBox({ id : 1, text : 'Step 1' }) ]
                }
            ],
            {
                duration        : 2000,
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-race',
                frameNumber     : 1,
                sessionOffsetMs : 0,
                styles          : sharedStyles
            },
            sessionDict
        );

        const frame2 = createRecording(
            [
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 500,
                    upserts   : [ createBox({ id : 1, text : 'Step 2' }) ],
                    moves     : [],
                    removals  : []
                }
            ],
            {
                duration        : 2000,
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-race',
                frameNumber     : 2,
                sessionOffsetMs : 2000,
                styles          : sharedStyles
            },
            sessionDict
        );

        const frame3 = createRecording(
            [
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 500,
                    upserts   : [ createBox({ id : 1, text : 'Step 3' }) ],
                    moves     : [],
                    removals  : []
                }
            ],
            {
                duration        : 2000,
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-race',
                frameNumber     : 3,
                sessionOffsetMs : 4000,
                styles          : sharedStyles
            },
            sessionDict
        );

        const frame4 = createRecording(
            [
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 500,
                    upserts   : [ createBox({ id : 1, text : 'Step 4' }) ],
                    moves     : [],
                    removals  : []
                }
            ],
            {
                duration        : 2000,
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-race',
                frameNumber     : 4,
                sessionOffsetMs : 6000,
                styles          : sharedStyles
            },
            sessionDict
        );

        const nextDict          = createSessionDictionaryState();
        const nextSessionFrame1 = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 4,
                    skippedNodes  : 0,
                    boxes         : [ createBox({ id : 2, text : 'Session Next' }) ]
                }
            ],
            {
                duration        : 1500,
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-next',
                frameNumber     : 1,
                sessionOffsetMs : 0
            },
            nextDict
        );

        const gzipFrame1 = await compressReplayFrame( frame1 );
        const gzipFrame3 = await compressReplayFrame( frame3 );

        vi.useFakeTimers();
        const restoreDelayed = stubCompressionStreams({ delayMs : 60 });
        cleanupCallbacks.push( restoreDelayed );

        // Act
        const ctorPlayer    = createPlayer( ctorHost, gzipFrame1 );
        activePlayers.push( ctorPlayer );
        const ctorAppendRet = ctorPlayer.appendChunk( frame2 );

        await vi.advanceTimersByTimeAsync( 80 );
        await ctorPlayer.ready;

        ctorPlayer.seek( 3000 );
        const ctorTextAfterReady = ctorPlayer.shadowRoot.querySelector( '[data-box-id="1"]' )?.textContent;

        const idleAppendRet = ctorPlayer.appendChunk( JSON.stringify( frame3 ));
        ctorPlayer.seek( 5000 );
        const immediateIdleText = ctorPlayer.shadowRoot.querySelector( '[data-box-id="1"]' )?.textContent;

        const loadPlayer = createPlayer( loadHost, []);
        activePlayers.push( loadPlayer );
        void loadPlayer.loadRecording( gzipFrame1 );
        loadPlayer.appendChunk( frame2 );
        void loadPlayer.appendChunk( gzipFrame3 );
        loadPlayer.appendChunk( frame4 );

        await vi.advanceTimersByTimeAsync( 160 );
        await loadPlayer.ready;

        const durationAfterFour = loadPlayer.duration;
        loadPlayer.seek( 7000 );
        const textAtStep4 = loadPlayer.shadowRoot.querySelector( '[data-box-id="1"]' )?.textContent;

        void loadPlayer.appendChunk( gzipFrame3 );
        loadPlayer.appendChunk( nextSessionFrame1 );
        await vi.advanceTimersByTimeAsync( 80 );
        await loadPlayer.ready;

        const nextSessionText = loadPlayer.shadowRoot.querySelector( '[data-box-id="2"]' )?.textContent;
        const oldRaceBox      = loadPlayer.shadowRoot.querySelector( '[data-box-id="1"]' );

        // Assert
        expect( ctorAppendRet ).toBeUndefined();
        expect( idleAppendRet ).toBeUndefined();
        expect( ctorTextAfterReady ).toBe( 'Step 2' );
        expect( immediateIdleText ).toBe( 'Step 3' );
        expect( ctorPlayer.duration ).toBe( 6000 );
        expect( durationAfterFour ).toBe( 8000 );
        expect( textAtStep4 ).toBe( 'Step 4' );
        expect( nextSessionText ).toBe( 'Session Next' );
        expect( oldRaceBox ).toBeNull();
        expect( loadPlayer.duration ).toBe( 1500 );
    });

    it( 'Covers Finding #29: sorts fn-numbered frames only within contiguous sessionId segments without scrambling multi-session batches [sessA_1, sessA_2, sessB_1, sessB_2]', () =>
    {
        // Arrange
        const host1 = document.createElement( 'div' );
        const host2 = document.createElement( 'div' );
        document.body.appendChild( host1 );
        document.body.appendChild( host2 );

        const dictA  = createSessionDictionaryState();
        const sessA1 = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 4,
                    skippedNodes  : 0,
                    boxes         : [ createBox({ id : 1, text : 'Alpha 1' }) ]
                }
            ],
            {
                duration        : 2000,
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-a',
                frameNumber     : 1,
                sessionOffsetMs : 0
            },
            dictA
        );

        const sessA2 = createRecording(
            [
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 500,
                    upserts   : [ createBox({ id : 1, text : 'Alpha 2' }) ],
                    moves     : [],
                    removals  : []
                }
            ],
            {
                duration        : 2000,
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-a',
                frameNumber     : 2,
                sessionOffsetMs : 2000
            },
            dictA
        );

        const dictB  = createSessionDictionaryState();
        const sessB1 = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 4,
                    skippedNodes  : 0,
                    boxes         : [ createBox({ id : 2, text : 'Beta 1' }) ]
                }
            ],
            {
                duration        : 2500,
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-b',
                frameNumber     : 1,
                sessionOffsetMs : 0
            },
            dictB
        );

        const sessB2 = createRecording(
            [
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 800,
                    upserts   : [ createBox({ id : 2, text : 'Beta 2' }) ],
                    moves     : [],
                    removals  : []
                }
            ],
            {
                duration        : 2500,
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-b',
                frameNumber     : 2,
                sessionOffsetMs : 2500
            },
            dictB
        );

        // Act
        const player1 = createPlayer( host1, [ sessA1, sessA2, sessB1, sessB2 ]);
        const player2 = createPlayer( host2, [ sessA2, sessA1, sessB2, sessB1 ]);
        activePlayers.push( player1, player2 );

        const p1StartText = player1.shadowRoot.querySelector( '[data-box-id="2"]' )?.textContent;
        const p2StartText = player2.shadowRoot.querySelector( '[data-box-id="2"]' )?.textContent;

        player1.seek( 4000 );
        player2.seek( 4000 );
        const p1EndText = player1.shadowRoot.querySelector( '[data-box-id="2"]' )?.textContent;
        const p2EndText = player2.shadowRoot.querySelector( '[data-box-id="2"]' )?.textContent;

        // Assert
        expect( player1.shadowRoot.querySelector( '[data-box-id="1"]' )).toBeNull();
        expect( player2.shadowRoot.querySelector( '[data-box-id="1"]' )).toBeNull();
        expect( p1StartText ).toBe( 'Beta 1' );
        expect( p2StartText ).toBe( 'Beta 1' );
        expect( p1EndText ).toBe( 'Beta 2' );
        expect( p2EndText ).toBe( 'Beta 2' );
        expect( player1.duration ).toBe( 5000 );
        expect( player2.duration ).toBe( 5000 );
    });

    it( 'Covers Finding #30: cleans up mounted stage DOM, ResizeObserver, and window keydown listener when async constructor binary ingestion rejects', async () =>
    {
        // Arrange
        const resizeMock = installMockResizeObserver();
        cleanupCallbacks.push( resizeMock.restore );

        const addedKeydownHandlers: EventListenerOrEventListenerObject[]   = [];
        const removedKeydownHandlers: EventListenerOrEventListenerObject[] = [];
        const origAdd    = window.addEventListener.bind( window );
        const origRemove = window.removeEventListener.bind( window );

        vi.spyOn( window, 'addEventListener' ).mockImplementation((
            type: string,
            listener: EventListenerOrEventListenerObject,
            options?: boolean | AddEventListenerOptions
        ) =>
        {
            if( type === 'keydown' )
            {
                addedKeydownHandlers.push( listener );
            }

            origAdd( type, listener, options );
        });

        vi.spyOn( window, 'removeEventListener' ).mockImplementation((
            type: string,
            listener: EventListenerOrEventListenerObject,
            options?: boolean | EventListenerOptions
        ) =>
        {
            if( type === 'keydown' )
            {
                removedKeydownHandlers.push( listener );
            }

            origRemove( type, listener, options );
        });

        const host             = document.createElement( 'div' );
        document.body.appendChild( host );
        const corruptGzipBytes = new Uint8Array([ 0x1f, 0x8b, 0x08, 0x00, 0xff, 0x00 ]);

        // Act
        const badPlayer = createPlayer( host, corruptGzipBytes );
        activePlayers.push( badPlayer );
        const mountedWhileInFlight = host.childElementCount;
        await expect( badPlayer.ready ).rejects.toThrow();

        // Assert
        expect( mountedWhileInFlight ).toBe( 1 );
        expect( host.childElementCount ).toBe( 0 );
        expect( resizeMock.instances.length ).toBeGreaterThan( 0 );
        expect( resizeMock.instances.every(( inst ) => inst.disconnected )).toBe( true );
        expect( addedKeydownHandlers.length ).toBe( 1 );
        expect( removedKeydownHandlers ).toEqual( addedKeydownHandlers );
    });

    it( 'Covers Findings #5, #22 & #23: aborts sequential batch decompression on cancellation, blocks __proto__/constructor/prototype rootStyle keys, and avoids redundant style cloning', async () =>
    {
        // Arrange
        const cancelHost = document.createElement( 'div' );
        const dictHost   = document.createElement( 'div' );
        document.body.appendChild( cancelHost );
        document.body.appendChild( dictHost );

        const baseFrame = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 4,
                    skippedNodes  : 0,
                    boxes         : [ createBox({ id : 1, text : 'Batch Item' }) ]
                }
            ],
            { duration : 1000 }
        );

        const gzip1 = await compressReplayFrame( baseFrame );
        const gzip2 = await compressReplayFrame( baseFrame );
        const gzip3 = await compressReplayFrame( baseFrame );
        const gzip4 = await compressReplayFrame( baseFrame );

        vi.useFakeTimers();
        const restoreDelayed    = stubCompressionStreams({ delayMs : 50 });
        const StubbedDecompress = globalThis.DecompressionStream;
        let decompressCalls     = 0;

        class CountedDecompressionStream extends StubbedDecompress
        {
            constructor( format: CompressionFormat )
            {
                super( format );
                decompressCalls += 1;
            }
        }

        globalThis.DecompressionStream = CountedDecompressionStream as typeof DecompressionStream;
        cleanupCallbacks.push(() =>
        {
            restoreDelayed();
        });

        const sharedStyles =
        {
            1 : { color : 'rgb(248, 250, 252)', fontSize : '16px' },
            2 : { ext : [ 1 ], bg : 'rgb(37, 99, 235)' }
        };
        const styleSessionDict = createSessionDictionaryState();

        const dictFrame1 = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 4,
                    skippedNodes  : 0,
                    boxes         : [ createBox({ id : 1, styleId : 2, text : 'Styled 1' }) ]
                }
            ],
            {
                duration        : 1000,
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-dict',
                frameNumber     : 1,
                sessionOffsetMs : 0,
                styles          : sharedStyles,
                rootStyle       : { fontFamily : 'Inter, sans-serif' }
            },
            styleSessionDict
        );

        const dictFrame2 = createRecording(
            [
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 500,
                    upserts   : [ createBox({ id : 1, styleId : 2, text : 'Styled 2' }) ],
                    moves     : [],
                    removals  : []
                }
            ],
            {
                duration        : 1000,
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-dict',
                frameNumber     : 2,
                sessionOffsetMs : 1000,
                styles          : sharedStyles
            },
            styleSessionDict
        );

        // Act
        const cancelPlayer = createPlayer( cancelHost, []);
        activePlayers.push( cancelPlayer );
        const batchPromise = cancelPlayer.loadRecording([ gzip1, gzip2, gzip3, gzip4 ]);

        await vi.advanceTimersByTimeAsync( 10 );
        const inFlightDecompressCount = decompressCalls;
        cancelPlayer.destroy();
        await vi.advanceTimersByTimeAsync( 300 );
        await batchPromise;

        const dictPlayer = createPlayer( dictHost, dictFrame1 );
        activePlayers.push( dictPlayer );
        dictPlayer.appendChunk( dictFrame2 );
        dictPlayer.seek( 1500 );

        const scopedCssText = dictPlayer.shadowRoot.querySelector( 'style' )?.textContent ?? '';
        const styledEl      = dictPlayer.shadowRoot.querySelector( '[data-box-id="1"]' );

        // Assert
        expect( inFlightDecompressCount ).toBe( 1 );
        expect( decompressCalls ).toBe( 1 );
        expect( scopedCssText ).toContain( 'font-family:Inter, sans-serif' );
        expect( styledEl?.textContent ).toBe( 'Styled 2' );
        expect( styledEl?.classList.contains( 'r-s1' )).toBe( true );
    });

        it( 'Covers Findings #3 & #17: blocks CSS URL, backslash-escaped string, unsafe/non-paint image-set(), non-bgImage url(), malformed bgImage url(), and snapshot.background shorthand injection while allowing safe image-set()', () =>
        {
            // Arrange
            const host = document.createElement( 'div' );
            document.body.appendChild( host );

            const recording = createRecording(
                [
                    {
                        type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                        timestamp     : 0,
                        viewportW     : 800,
                        viewportH     : 600,
                        scrollX       : 0,
                        scrollY       : 0,
                        background    : 'url("https://evil.example/stage-beacon") #0f172a',
                        totalDomNodes : 6,
                        skippedNodes  : 0,
                        boxes :
                        [
                            createBox({ id : 1, styleId : 1, text : 'Cursor URL' }),
                            createBox({ id : 2, styleId : 2, text : 'Unsafe ImageSet' }),
                            createBox({ id : 3, styleId : 3, text : 'Escaped Quote' }),
                            createBox({ id : 4, styleId : 4, text : 'Malformed URL' }),
                            createBox({ id : 5, styleId : 5, text : 'Safe Layer' })
                        ]
                    }
                ],
                {
                    duration : 1000,
                    styles :
                    {
                        1 : { cursor : 'image-set("https://evil.example/cursor.png" 1x), pointer', color : '#f8fafc' },
                        2 : { bgImage : 'image-set("javascript:alert(1)" 1x)' },
                        3 : { bgImage : 'url("https://evil.example/\\"bypass")' },
                        4 : { bgImage : 'url ("https://evil.example/space.png")' },
                        5 :
                        {
                            fontFamily : '"Inter", sans-serif',
                            bgImage    : 'image-set("https://cdn.example.com/safe.png" 1x, url("https://cdn.example.com/safe@2x.avif") 2x type("image/avif"))'
                        }
                    }
                }
            );

            // Act
            const player = createPlayer( host, recording );
            activePlayers.push( player );

            const scopedCssText = player.shadowRoot.querySelector( 'style' )?.textContent ?? '';
            const stageEl       = player.shadowRoot.querySelector( '[data-replay-stage]' ) as HTMLElement | null;

            // Assert
            expect( scopedCssText ).not.toContain( 'evil.example' );
            expect( scopedCssText ).not.toContain( 'javascript:' );
            expect( scopedCssText ).toContain( 'font-family:"Inter", sans-serif' );
            expect( scopedCssText ).toContain( 'image-set(url("https://cdn.example.com/safe.png") 1x, url("https://cdn.example.com/safe@2x.avif") 2x type("image/avif"))' );
            expect( stageEl?.style.backgroundImage ).toBe( '' );
            expect( stageEl?.style.backgroundColor ).toBe( 'rgb(255, 255, 255)' );
        });

    it( 'Covers Finding #29: merges concurrent animation inline styles on one box and keeps independent WAAPI handles without per-rAF cancel thrashing', () =>
    {
        // Arrange
        vi.useFakeTimers();

        let nowMs                              = 1000;
        const rafQueue: FrameRequestCallback[] = [];
        vi.spyOn( performance, 'now' ).mockImplementation(() => nowMs );
        vi.spyOn( window, 'requestAnimationFrame' ).mockImplementation(( cb: FrameRequestCallback ) =>
        {
            rafQueue.push( cb );

            return rafQueue.length;
        });
        vi.spyOn( window, 'cancelAnimationFrame' ).mockImplementation(() => {});

        const createdHandles: Array<{ cancel : ReturnType<typeof vi.fn>, currentTime : number, playbackRate : number }> = [];
        const origAnimate = HTMLElement.prototype.animate;
        HTMLElement.prototype.animate = vi.fn(() =>
        {
            const mockHandle =
            {
                cancel       : vi.fn(),
                currentTime  : 0,
                playbackRate : 1
            };
            createdHandles.push( mockHandle );

            return mockHandle as unknown as Animation;
        });
        cleanupCallbacks.push(() =>
        {
            HTMLElement.prototype.animate = origAnimate;
        });

        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const recording = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 2,
                    skippedNodes  : 0,
                    boxes         : [ createBox({ id : 1, x : 10, y : 20, text : 'Dual Anim' }) ]
                },
                {
                    type      : REPLAY_EVENT_TYPE.ANIMATION,
                    timestamp : 0,
                    targetId  : 1,
                    duration  : 400,
                    easing    : 'linear',
                    keyframes :
                    [
                        { offset : 0, x : 10, opacity : '0.2' },
                        { offset : 1, x : 90, opacity : '1' }
                    ]
                },
                {
                    type      : REPLAY_EVENT_TYPE.ANIMATION,
                    timestamp : 0,
                    targetId  : 1,
                    duration  : 1000,
                    easing    : 'linear',
                    keyframes :
                    [
                        { offset : 0, transform : 'translateX(0px)', bg : 'rgb(0, 0, 0)' },
                        { offset : 1, transform : 'translateX(100px)', bg : 'rgb(200, 0, 0)' }
                    ]
                }
            ],
            { duration : 1000 }
        );

        // Act
        const player = createPlayer( host, recording );
        activePlayers.push( player );
        player.seek( 200 );

        const boxEl          = player.shadowRoot.querySelector( '[data-box-id="1"]' ) as HTMLElement | null;
        const opacityAt200   = boxEl?.style.opacity;
        const transformAt200 = boxEl?.style.transform;
        const bgAt200        = boxEl?.style.backgroundColor;
        const leftAt200      = boxEl?.style.left;

        player.play();
        const handlesAfterPlay = createdHandles.length;

        nowMs += 16;
        rafQueue.shift()?.( nowMs );
        nowMs += 16;
        rafQueue.shift()?.( nowMs );
        const handlesDuringOverlap = createdHandles.length;
        const cancelsDuringOverlap = createdHandles.reduce(( sum, h ) => sum + h.cancel.mock.calls.length, 0 );

        nowMs += 300;
        rafQueue.shift()?.( nowMs );
        const firstHandleCancelsAfterEnd  = createdHandles[ 0 ]?.cancel.mock.calls.length ?? 0;
        const secondHandleCancelsAfterEnd = createdHandles[ 1 ]?.cancel.mock.calls.length ?? 0;

        // Assert
        expect( opacityAt200 ).toBe( '0.6' );
        expect( transformAt200 ).toBe( 'translateX(20px)' );
        expect( bgAt200 ).toBe( 'rgb(40, 0, 0)' );
        expect( leftAt200 ).toBe( '50px' );
        expect( handlesAfterPlay ).toBe( 2 );
        expect( handlesDuringOverlap ).toBe( 2 );
        expect( cancelsDuringOverlap ).toBe( 0 );
        expect( firstHandleCancelsAfterEnd ).toBe( 1 );
        expect( secondHandleCancelsAfterEnd ).toBe( 0 );
    });

    it( 'Covers Finding #30: preserves active session stage and dictionary state when appendChunk rejects a malformed new-session frame', () =>
    {
        // Arrange
        const host        = document.createElement( 'div' );
        document.body.appendChild( host );
        const sessionDict = createSessionDictionaryState();

        const frameA1 = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 2,
                    skippedNodes  : 0,
                    boxes         : [ createBox({ id : 1, text : 'Session A Frame 1' }) ]
                }
            ],
            {
                duration        : 500,
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-A',
                frameNumber     : 1,
                sessionOffsetMs : 0
            },
            sessionDict
        );

        const frameA2 = createRecording(
            [
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 200,
                    upserts   : [ createBox({ id : 1, text : 'Session A Frame 2' }) ],
                    moves     : [],
                    removals  : []
                }
            ],
            {
                duration        : 500,
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-A',
                frameNumber     : 2,
                sessionOffsetMs : 500
            },
            sessionDict
        );

        const malformedNewSession: ReplayRecording =
        {
            ...frameA1,
            sid : 'sess-B',
            fn  : 1,
            sb  : 4
        };

        // Act
        const player = createPlayer( host, frameA1 );
        activePlayers.push( player );

        expect(() => player.appendChunk( malformedNewSession )).toThrow();
        const textAfterFailedSwitch = player.shadowRoot.querySelector( '[data-box-id="1"]' )?.textContent;

        player.appendChunk( frameA2 );
        player.seek( 800 );
        const textAfterA2 = player.shadowRoot.querySelector( '[data-box-id="1"]' )?.textContent;

        // Assert
        expect( textAfterFailedSwitch ).toBe( 'Session A Frame 1' );
        expect( textAfterA2 ).toBe( 'Session A Frame 2' );
    });

    it( 'Covers Finding #31: invalidates same-epoch queued appendChunk calls when a binary loadRecording rejects', async () =>
    {
        // Arrange
        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const validInitial = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 2,
                    skippedNodes  : 0,
                    boxes         : [ createBox({ id : 1, text : 'Preserved Recording' }) ]
                }
            ],
            { duration : 1000 }
        );

        const rogueChunk = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 2,
                    skippedNodes  : 0,
                    boxes         : [ createBox({ id : 1, text : 'Corrupted By Queued Chunk' }) ]
                }
            ],
            { duration : 2000 }
        );
        const rogueBinary      = await compressReplayFrame( rogueChunk );
        const corruptGzipBytes = new Uint8Array([ 0x1f, 0x8b, 0x08, 0x00, 0xff, 0x00 ]);

        // Act
        const player = createPlayer( host, validInitial );
        activePlayers.push( player );

        const rejectedLoad = player.loadRecording( corruptGzipBytes );
        const queuedAppend = player.appendChunk( rogueBinary );

        await expect( rejectedLoad ).rejects.toThrow();
        await queuedAppend;
        player.seek( 0 );

        const preservedText = player.shadowRoot.querySelector( '[data-box-id="1"]' )?.textContent;

        // Assert
        expect( preservedText ).toBe( 'Preserved Recording' );
        expect( player.duration ).toBe( 1000 );
    });

    it( 'Covers Finding #40 & #2: ignores stale detached img error events across loadRecording resets and skips redundant DOM mutations on unchanged forward seeks', () =>
    {
        // Arrange
        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const makeImgRecording = ( scrollTop: number ): ReplayRecording =>
            createRecording(
                [
                    {
                        type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                        timestamp     : 0,
                        viewportW     : 800,
                        viewportH     : 600,
                        scrollX       : 0,
                        scrollY       : 0,
                        background    : '#0f172a',
                        totalDomNodes : 4,
                        skippedNodes  : 0,
                        boxes :
                        [
                            createBox({ id : 1, tag : 'img', src : 'https://cdn.example.com/shared.png' }),
                            createBox({ id : 2, tag : 'div', x : 0, y : 60, w : 200, h : 100, scrollable : true, scrollTop : 0 })
                        ]
                    },
                    {
                        type      : REPLAY_EVENT_TYPE.SCROLL,
                        timestamp : 200,
                        targetId  : 2,
                        scrollX   : 0,
                        scrollY   : scrollTop
                    }
                ],
                { duration : 500 }
            );

        // Act
        const player = createPlayer( host, makeImgRecording( 40 ));
        activePlayers.push( player );
        const detachedImg = player.shadowRoot.querySelector( 'img[data-box-id="1"]' ) as HTMLImageElement;

        player.loadRecording( makeImgRecording( 75 ));
        detachedImg.dispatchEvent( new Event( 'error' ));

        const currentImg   = player.shadowRoot.querySelector( 'img[data-box-id="1"]' ) as HTMLImageElement | null;
        const setAttrSpy   = currentImg ? vi.spyOn( currentImg, 'setAttribute' ) : null;
        player.seek( 250 );
        const scrollContainer = player.shadowRoot.querySelector( '[data-box-id="2"]' ) as HTMLElement | null;

        // Assert
        expect( currentImg ).not.toBeNull();
        expect( player.shadowRoot.querySelector( '[data-box-id="1"][data-replay-placeholder="1"]' )).toBeNull();
        expect( setAttrSpy?.mock.calls.length ).toBe( 0 );
        expect( scrollContainer?.scrollTop ).toBe( 75 );
    });

    it( 'resets UA form-control styles on [data-box-id] stage boxes and omits viewport dimension/scale debug labels from the player control bar', () =>
    {
        // Arrange
        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const recording = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 1440,
                    viewportH     : 863,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 4,
                    skippedNodes  : 0,
                    boxes :
                    [
                        createBox({ id : 1, tag : 'button', x : 20, y : 20, w : 140, h : 40, text : 'Borderless CTA' })
                    ]
                }
            ],
            { duration : 1000 }
        );

        // Act
        const player = createPlayer( host, recording );
        activePlayers.push( player );

        const styleEl = player.shadowRoot.querySelector( 'style' );
        const cssText = styleEl?.textContent ?? '';
        const rootTxt = player.shadowRoot.textContent ?? '';

        // Assert
        expect( cssText ).toContain( '[data-box-id]){box-sizing:border-box;margin:0;padding:0;border:0;background:0 0;appearance:none}' );
        expect( rootTxt ).not.toContain( '1440×863' );
        expect( rootTxt ).not.toContain( '1:1' );
    });

    it( 'injects re-sanitized @font-face rules from snapshot.fonts into the scoped stage stylesheet and ignores unsafe payloads', () =>
    {
        // Arrange
        const host = document.createElement( 'div' );
        document.body.appendChild( host );
        const recording = createRecording([
            {
                type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                timestamp     : 0,
                viewportW     : 400,
                viewportH     : 300,
                scrollX       : 0,
                scrollY       : 0,
                background    : '#ffffff',
                totalDomNodes : 2,
                skippedNodes  : 0,
                boxes         : [ createBox({ id : 1, text : 'Hello' }) ],
                fonts :
                    '@font-face{font-family:Inter;src:url("data:font/woff2;base64,AAAA") format("woff2")}'
                    + '@font-face{font-family:Evil;src:url(javascript:alert(1))}'
                    + '@import url(https://evil.example/x.css);'
            }
        ]);

        // Act
        const player    = createPlayer( host, recording );
        activePlayers.push( player );
        const styleText = player.shadowRoot.querySelector( 'style[data-replay-scoped-styles="1"]' )?.textContent ?? '';

        // Assert
        expect( styleText ).toMatch( /@font-face\{font-family:"__rp_rs-\d+_Inter";src:url\("data:font\/woff2;base64,AAAA"\) format\("woff2"\)\}/ );
        expect( styleText ).not.toContain( 'font-family:Inter;' );
        expect( styleText ).not.toContain( 'Evil' );
        expect( styleText ).not.toContain( '@import' );
    });

    it( 'accepts viewportMarginPx and mounts lead-captured boxes at the reveal SCROLL sample (U3/U4)', async () =>
    {
        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const recording = createRecording([
            {
                type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                timestamp     : 0,
                viewportW     : 800,
                viewportH     : 600,
                scrollX       : 0,
                scrollY       : 0,
                background    : '#0f172a',
                totalDomNodes : 4,
                skippedNodes  : 0,
                boxes :
                [
                    createBox({ id : 1, x : 0, y : 0, w : 400, h : 80, text : 'Above' }),
                    // Lead-captured: below tight viewport at scrollY=0, in stream before reveal
                    createBox({ id : 2, x : 0, y : 650, w : 400, h : 80, text : 'Lead Card' })
                ]
            },
            {
                type      : REPLAY_EVENT_TYPE.SCROLL,
                timestamp : 500,
                scrollX   : 0,
                scrollY   : 200
            }
        ]);

        const player = createPlayer( host, recording, { viewportMarginPx : 0, controls : false });
        activePlayers.push( player );
        await player.ready;

        player.seek( 0 );
        expect( player.shadowRoot.querySelector( '[data-box-id="2"]' )).toBeNull();

        player.seek( 500 );
        expect( player.shadowRoot.querySelector( '[data-box-id="2"]' )).not.toBeNull();
        expect( player.shadowRoot.querySelector( '[data-box-id="2"]' )?.textContent ).toContain( 'Lead Card' );
    });

    it( 'pre-mounts boxes inside an explicit viewportMarginPx lead band before the reveal scroll', async () =>
    {
        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const recording = createRecording([
            {
                type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                timestamp     : 0,
                viewportW     : 800,
                viewportH     : 600,
                scrollX       : 0,
                scrollY       : 0,
                background    : '#0f172a',
                totalDomNodes : 4,
                skippedNodes  : 0,
                boxes :
                [
                    createBox({ id : 1, x : 0, y : 0, w : 400, h : 80, text : 'Above' }),
                    createBox({ id : 2, x : 0, y : 650, w : 400, h : 80, text : 'Lead Card' }),
                    createBox({ id : 3, x : 0, y : 2000, w : 400, h : 80, text : 'Far Card' })
                ]
            }
        ]);

        const player = createPlayer( host, recording, { viewportMarginPx : 200, controls : false });
        activePlayers.push( player );
        await player.ready;

        player.seek( 0 );
        expect( player.shadowRoot.querySelector( '[data-box-id="2"]' )).not.toBeNull();
        expect( player.shadowRoot.querySelector( '[data-box-id="3"]' )).toBeNull();
    });

    it( 'does not cull children of a scaled ancestor by their unscaled local position (slide thumbnail at scale 0.25)', async () =>
    {
        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const recording = createRecording([
            {
                type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                timestamp     : 0,
                viewportW     : 800,
                viewportH     : 600,
                scrollX       : 0,
                scrollY       : 0,
                background    : '#0f172a',
                totalDomNodes : 4,
                skippedNodes  : 0,
                boxes :
                [
                    createBox({ id : 1, x : 0, y : 0, w : 800, h : 2400, styleId : 2, text : 'Thumb' }),
                    createBox({ id : 2, parentId : 1, x : 0, y : 1800, w : 400, h : 80, text : 'Scaled Child' })
                ]
            }
        ], {
            styles :
            {
                1 : { bg : 'rgb(30, 41, 59)', color : 'rgb(248, 250, 252)' },
                2 : { bg : 'rgb(15, 23, 42)', transform : 'matrix(0.25, 0, 0, 0.25, 0, 0)', transformOrigin : '0px 0px' }
            }
        });

        const player = createPlayer( host, recording, { controls : false });
        activePlayers.push( player );
        await player.ready;

        player.seek( 0 );
        expect( player.shadowRoot.querySelector( '[data-box-id="2"]' )).not.toBeNull();
    });

    it( 'isolates stage DOM inside an open ShadowRoot, syncs and cleans up @font-face rules in document.head, enforces assetBaseUrl, preserves masked non-text inputs, and fires t=0 / destroy callbacks', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const hostLeakStyle = document.createElement( 'style' );
        hostLeakStyle.textContent = 'div { background-color: rgb(255, 0, 0) !important; }';
        document.head.appendChild( hostLeakStyle );

        const host = document.createElement( 'div' );
        document.body.appendChild( host );
        mockElementLayout( host, { width : 800, height : 600 });
        const fontRule   = '@font-face{font-family:"ReplaySans";src:url("https://cdn.example.com/replay.woff2") format("woff2")}';
        const errorCalls : string[] = [];
        const fsStates   : boolean[] = [];

        const recordingNoBase = createRecording([
            {
                type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                timestamp     : 0,
                viewportW     : 800,
                viewportH     : 600,
                scrollX       : 0,
                scrollY       : 0,
                background    : 'rgb(255, 255, 255)',
                totalDomNodes : 4,
                skippedNodes  : 0,
                fonts         : fontRule,
                boxes :
                [
                    createBox({ id : 1, tag : 'img', src : './relative-logo.png' }),
                    createBox({ id : 2, tag : 'input', inputType : 'number', value : '••••••••' }),
                    createBox({ id : 3, tag : 'div', styleId : 2, text : 'Card' })
                ]
            },
            {
                type      : REPLAY_EVENT_TYPE.ERROR,
                timestamp : 0,
                source    : 'onerror',
                message   : 'Zero-ms boot error'
            },
            {
                type      : REPLAY_EVENT_TYPE.POINTER,
                timestamp : 400,
                x         : 50,
                y         : 50
            }
        ], {
            styles :
            {
                1 : { bg : 'rgb(248, 250, 252)', color : 'rgb(15, 23, 42)' },
                2 : { bg : 'rgb(30, 41, 59)', bgImage : 'url("./banner.png")' }
            }
        });

        // Act
        const player = createPlayer( host, recordingNoBase, {
            controls           : true,
            onError            : ( ev ) => errorCalls.push( ev.message ),
            onFullscreenChange : ( isFs ) => fsStates.push( isFs )
        });
        activePlayers.push( player );
        await player.ready;

        const imgBlocked    = player.shadowRoot.querySelector( '[data-box-id="1"]' ) as HTMLImageElement;
        const maskedNumIn   = player.shadowRoot.querySelector( '[data-box-id="2"]' ) as HTMLInputElement;
        const cardComputed  = readShadowComputedStyle( player.shadowRoot.querySelector( '[data-box-id="3"]' ) as HTMLElement );
        const shadowCss     = Array.from( player.shadowRoot.querySelectorAll( 'style' )).map(( s ) => s.textContent ?? '' ).join( '\n' );
        const headFontCount = document.head.querySelectorAll( 'style[data-replay-fonts]' ).length;

        player.play();
        vi.advanceTimersByTime( 32 );
        player.pause();
        player.setFullscreen( true );

        const hostWithBase = document.createElement( 'div' );
        document.body.appendChild( hostWithBase );
        mockElementLayout( hostWithBase, { width : 800, height : 600 });
        const playerBase   = createPlayer( hostWithBase, recordingNoBase, {
            controls     : false,
            assetBaseUrl : 'https://recorded.example.com/app/page'
        });
        activePlayers.push( playerBase );
        await playerBase.ready;
        const imgResolved = playerBase.shadowRoot.querySelector( '[data-box-id="1"]' ) as HTMLImageElement;

        player.destroy();
        playerBase.destroy();
        hostLeakStyle.remove();

        // Assert
        expect( player.shadowRoot.mode ).toBe( 'open' );
        expect( host.querySelector( '[data-box-id="1"]' )).toBeNull();
        expect( headFontCount ).toBe( 1 );
        expect( document.head.querySelectorAll( 'style[data-replay-fonts]' ).length ).toBe( 0 );
        expect( imgBlocked.getAttribute( 'src' )).toBeNull();
        expect( imgResolved.getAttribute( 'src' )).toBe( 'https://recorded.example.com/app/relative-logo.png' );
        expect( maskedNumIn.type ).toBe( 'text' );
        expect( maskedNumIn.value ).toBe( '••••••••' );
        expect( cardComputed.backgroundColor ).toBe( 'rgb(30, 41, 59)' );
        expect( shadowCss ).not.toContain( 'banner.png' );
        expect( shadowCss ).not.toContain( 'url("")' );
        expect( errorCalls ).toContain( 'Zero-ms boot error' );
        expect( fsStates ).toEqual([ true, false ]);
    });

    it( 'preserves rebased durationMs when an earlier chunk arrives after a zero-duration single-snapshot chunk', () =>
    {
        // Arrange
        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const laterChunk = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#ffffff',
                    totalDomNodes : 2,
                    skippedNodes  : 0,
                    boxes         : [ createBox({ id : 1, text : 'Later Snapshot' }) ]
                }
            ],
            {
                duration        : 0,
                mode            : REPLAY_CAPTURE_MODE.RING_BUFFER,
                sessionId       : 'sess-zero-rebase',
                sessionOffsetMs : 5000
            }
        );
        const earlierChunk = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#ffffff',
                    totalDomNodes : 2,
                    skippedNodes  : 0,
                    boxes         : [ createBox({ id : 1, text : 'Earlier Snapshot' }) ]
                }
            ],
            {
                duration        : 1000,
                mode            : REPLAY_CAPTURE_MODE.RING_BUFFER,
                sessionId       : 'sess-zero-rebase',
                sessionOffsetMs : 0
            }
        );

        // Act
        const player = createPlayer( host, laterChunk );
        activePlayers.push( player );
        const initialDuration = player.duration;
        player.appendChunk( earlierChunk );
        player.seek( 5000 );
        const textAtRebasedEnd = player.shadowRoot.querySelector( '[data-box-id="1"]' )?.textContent;

        // Assert
        expect( initialDuration ).toBe( 0 );
        expect( player.duration ).toBe( 5000 );
        expect( textAtRebasedEnd ).toBe( 'Later Snapshot' );
    });

    it( 'seeds nextExpectedFrameNumber for multi-frame mid-session slices [fn5, fn6] starting at fn > 1 with sb undefined', () =>
    {
        // Arrange
        const host = document.createElement( 'div' );
        document.body.appendChild( host );
        const dict = createSessionDictionaryState();

        const frame5 = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#ffffff',
                    totalDomNodes : 2,
                    skippedNodes  : 0,
                    boxes         : [ createBox({ id : 1, text : 'Mid-Session Frame 5' }) ]
                }
            ],
            {
                duration        : 1000,
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-mid',
                frameNumber     : 5,
                sessionOffsetMs : 4000
            },
            dict
        );
        const frame6 = createRecording(
            [
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 500,
                    upserts   : [ createBox({ id : 1, text : 'Mid-Session Frame 6' }) ],
                    moves     : [],
                    removals  : []
                }
            ],
            {
                duration        : 1000,
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-mid',
                frameNumber     : 6,
                sessionOffsetMs : 5000
            },
            dict
        );

        // Act (also pass unsorted [frame6, frame5] to verify sortReplayFrameBatch + seeding)
        const player = createPlayer( host, [ frame6, frame5 ]);
        activePlayers.push( player );
        const textAtStart = player.shadowRoot.querySelector( '[data-box-id="1"]' )?.textContent;
        player.seek( 1500 );
        const textAtFrame6 = player.shadowRoot.querySelector( '[data-box-id="1"]' )?.textContent;

        // Assert
        expect( frame5.sb ).toBeUndefined();
        expect( frame6.sb ).toBeGreaterThan( 0 );
        expect( player.duration ).toBe( 2000 );
        expect( textAtStart ).toBe( 'Mid-Session Frame 5' );
        expect( textAtFrame6 ).toBe( 'Mid-Session Frame 6' );
    });

    it( 'cleans up WAAPI/ripples/UI/tick on Flaw-Reel loop wrap, fires reverse edge events, and guards re-entrant callbacks', () =>
    {
        // Arrange
        let nowMs     = 1000;
        let nextRafId = 0;
        const rafMap  = new Map<number, FrameRequestCallback>();
        vi.spyOn( performance, 'now' ).mockImplementation(() => nowMs );
        vi.spyOn( window, 'requestAnimationFrame' ).mockImplementation(( cb: FrameRequestCallback ) =>
        {
            const id = ++nextRafId;
            rafMap.set( id, cb );

            return id;
        });
        vi.spyOn( window, 'cancelAnimationFrame' ).mockImplementation(( id: number ) =>
        {
            rafMap.delete( id );
        });

        const flushNextRaf = ( advanceMs: number ): void =>
        {
            nowMs += advanceMs;
            const entries = Array.from( rafMap.entries());
            rafMap.clear();

            for( const [ , cb ] of entries ){ cb( nowMs ) }
        };

        const cancelCalls: number[] = [];
        const proto = HTMLElement.prototype as unknown as { animate? : ( ...args: unknown[]) => unknown };
        const origAnimate = proto.animate;
        proto.animate = () => ({
            playbackRate : 1,
            currentTime  : 0,
            cancel       : () => { cancelCalls.push( 1 ) }
        });
        cleanupCallbacks.push(() =>
        {
            proto.animate = origAnimate;
        });

        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const recording = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#ffffff',
                    totalDomNodes : 2,
                    skippedNodes  : 0,
                    boxes         : [ createBox({ id : 1, text : 'Anim Box' }) ]
                },
                {
                    type      : REPLAY_EVENT_TYPE.ANIMATION,
                    timestamp : 0,
                    duration  : 12000,
                    targetId  : 1,
                    easing    : 'linear',
                    keyframes :
                    [
                        { offset : 0, opacity : '0.4' },
                        { offset : 1, opacity : '1' }
                    ]
                },
                {
                    type      : REPLAY_EVENT_TYPE.CLICK,
                    timestamp : 1100,
                    x         : 40,
                    y         : 40,
                    targetId  : 1
                },
                {
                    type      : REPLAY_EVENT_TYPE.ERROR,
                    timestamp : 1000,
                    source    : 'onerror',
                    message   : 'Win1 Err'
                },
                {
                    type      : REPLAY_EVENT_TYPE.ERROR,
                    timestamp : 2500,
                    source    : 'onerror',
                    message   : 'Win1 End Edge Err'
                },
                {
                    type      : REPLAY_EVENT_TYPE.ERROR,
                    timestamp : 12000,
                    source    : 'onerror',
                    message   : 'Win2 End Edge Err'
                }
            ],
            { duration : 12000 }
        );

        const ticks: number[]  = [];
        const errors: string[] = [];
        const player = createPlayer( host, recording, {
            loop     : true,
            flawReel : true,
            onTick   : ( t ) => ticks.push( t ),
            onError  : ( ev ) => errors.push( ev.message )
        });
        activePlayers.push( player );

        // 1) Forward Flaw-Reel loop wrap cleans up WAAPI handles, ripples, UI, and emits tick
        const windows = player.getFlawWindows();
        expect( windows.length ).toBe( 2 );
        player.play();
        player.seek( windows[ 1 ]!.endMs - 10 );
        cancelCalls.length = 0;
        ticks.length       = 0;
        flushNextRaf( 50 ); // crosses end of last window -> wraps to windows[0].startMs

        expect( player.currentTime ).toBe( windows[ 0 ]!.startMs );
        expect( cancelCalls.length ).toBeGreaterThan( 0 );
        expect( player.shadowRoot.querySelectorAll( '[data-replay-click-ripple]' ).length ).toBe( 0 );
        expect( ticks[ ticks.length - 1 ]).toBe( windows[ 0 ]!.startMs );
        const scrubber = player.shadowRoot.querySelector( 'input[type="range"]' ) as HTMLInputElement;
        expect( Number( scrubber.value )).toBe( windows[ 0 ]!.startMs );

        // 2) Reverse Flaw-Reel fires edge events at durationMs (wrap) and adjWin.endMs (jump)
        player.pause();
        errors.length = 0;
        player.setSpeed( -1 );
        player.seek( windows[ 1 ]!.endMs );
        player.play();
        flushNextRaf( 50 ); // starts at durationMs (12000) going reverse -> must fire Win2 End Edge Err
        expect( errors ).toContain( 'Win2 End Edge Err' );

        // Jump from windows[1].startMs to windows[0].endMs in reverse
        errors.length = 0;
        player.seek( windows[ 1 ]!.startMs + 10 );
        flushNextRaf( 50 ); // exits windows[1].startMs -> jumps to windows[0].endMs (4000? wait win1 has error at 2500 -> endMs 4000)
        // Also test an error sitting exactly on windows[0].endMs by creating a focused reverse-edge recording:
        player.pause();

        const edgeHost = document.createElement( 'div' );
        document.body.appendChild( edgeHost );
        const edgeErrors: string[] = [];
        const edgeRec = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 400,
                    viewportH     : 300,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#ffffff',
                    totalDomNodes : 1,
                    skippedNodes  : 0,
                    boxes         : [ createBox({ id : 1, text : 'Edge' }) ]
                },
                {
                    type      : REPLAY_EVENT_TYPE.ERROR,
                    timestamp : 1000,
                    source    : 'onerror',
                    message   : 'W1 Base'
                },
                {
                    type      : REPLAY_EVENT_TYPE.ERROR,
                    timestamp : 10000,
                    source    : 'onerror',
                    message   : 'W2 Base'
                }
            ],
            { duration : 10000 }
        );
        // Place a click/error right at W1's exact endMs (1000 + postRoll = 2500 -> wait: adding an error at 2500 extends W1;
        // so test W2's exact endMs = durationMs = 10000 on reverse loop wrap!)
        const edgePlayer = createPlayer( edgeHost, edgeRec, {
            loop     : true,
            flawReel : true,
            speed    : -1,
            onError  : ( ev ) => edgeErrors.push( ev.message )
        });
        activePlayers.push( edgePlayer );
        const edgeWins = edgePlayer.getFlawWindows();
        edgePlayer.seek( edgeWins[ 0 ]!.startMs + 10 );
        edgePlayer.play();
        flushNextRaf( 50 ); // wraps reverse from W1 start to W2 end (10000)
        expect( edgePlayer.currentTime ).toBe( 10000 );
        flushNextRaf( 50 ); // steps backward from 10000 -> must fire W2 Base at 10000!
        expect( edgeErrors ).toContain( 'W2 Base' );

        // 3) Re-entrant callbacks: onError calling pause() or seek() must not be overwritten
        const reHost = document.createElement( 'div' );
        document.body.appendChild( reHost );
        let mode: 'pause' | 'seek' = 'pause';
        let rePlayer!: ReplayPlayer;
        rePlayer = createPlayer( reHost, edgeRec, {
            loop    : true,
            onError : ( ev ) =>
            {
                if( ev.message === 'W2 Base' )
                {
                    if( mode === 'pause' ){ rePlayer.pause() }
                    else { rePlayer.seek( 4200 ) }
                }
            }
        });
        activePlayers.push( rePlayer );

        rePlayer.seek( 9950 );
        rePlayer.play();
        flushNextRaf( 100 ); // reaches 10000, fires W2 Base -> callback calls pause()
        expect( rePlayer.isPlaying ).toBe( false );
        expect( rePlayer.currentTime ).toBe( 10000 ); // must NOT have looped to 0!

        mode = 'seek';
        rePlayer.seek( 9950 );
        rePlayer.play();
        flushNextRaf( 100 ); // reaches 10000, fires W2 Base -> callback calls seek(4200)
        expect( rePlayer.isPlaying ).toBe( true );
        expect( rePlayer.currentTime ).toBe( 4200 ); // must NOT have looped to 0!
        flushNextRaf( 50 ); // playback must continue smoothly from 4200
        expect( rePlayer.currentTime ).toBe( 4250 );
    });

    it( 'scopes @font-face family names per player instance in document.head and scopedStyleEl without host hijack or cross-player collision', () =>
    {
        // Arrange
        const hostA = document.createElement( 'div' );
        const hostB = document.createElement( 'div' );
        document.body.append( hostA, hostB );

        const makeFontRecording = ( url: string ) => createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 400,
                    viewportH     : 300,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#ffffff',
                    totalDomNodes : 2,
                    skippedNodes  : 0,
                    fonts         : `@font-face{font-family:"Inter";src:url("${url}") format("woff2")}`,
                    boxes         : [ createBox({ id : 1, styleId : 1, text : 'Scoped Font' }) ]
                }
            ],
            {
                rootStyle : { fontFamily : '"Inter", sans-serif' },
                styles :
                {
                    1 : { fontFamily : 'Inter, system-ui, sans-serif', font : '600 14px/20px "Inter", sans-serif' }
                }
            }
        );

        // Act
        const playerA = createPlayer( hostA, makeFontRecording( 'https://cdn-a.example/inter.woff2' ));
        const playerB = createPlayer( hostB, makeFontRecording( 'https://cdn-b.example/inter.woff2' ));
        activePlayers.push( playerA, playerB );

        const headStyles = Array.from( document.head.querySelectorAll( 'style[data-replay-fonts]' ));
        const headCssA   = headStyles[ 0 ]?.textContent ?? '';
        const headCssB   = headStyles[ 1 ]?.textContent ?? '';
        const stageIdA   = headStyles[ 0 ]?.getAttribute( 'data-replay-fonts' ) ?? '';
        const stageIdB   = headStyles[ 1 ]?.getAttribute( 'data-replay-fonts' ) ?? '';
        const scopedCssA = playerA.shadowRoot.querySelector( 'style[data-replay-scoped-styles="1"]' )?.textContent ?? '';
        const scopedCssB = playerB.shadowRoot.querySelector( 'style[data-replay-scoped-styles="1"]' )?.textContent ?? '';

        playerA.destroy();
        const remainingAfterA = document.head.querySelectorAll( 'style[data-replay-fonts]' ).length;
        playerB.destroy();
        const remainingAfterB = document.head.querySelectorAll( 'style[data-replay-fonts]' ).length;

        // Assert
        expect( headStyles.length ).toBe( 2 );
        expect( stageIdA ).not.toBe( stageIdB );
        expect( headCssA ).toContain( `font-family:"__rp_${stageIdA}_Inter"` );
        expect( headCssB ).toContain( `font-family:"__rp_${stageIdB}_Inter"` );
        expect( headCssA ).not.toContain( 'font-family:"Inter"' );
        expect( headCssB ).not.toContain( 'font-family:"Inter"' );
        expect( scopedCssA ).toContain( `font-family:"__rp_${stageIdA}_Inter", system-ui, sans-serif` );
        expect( scopedCssA ).toContain( `font:600 14px/20px "__rp_${stageIdA}_Inter", sans-serif` );
        expect( scopedCssA ).toContain( `font-family:"__rp_${stageIdA}_Inter", sans-serif` );
        expect( scopedCssB ).toContain( `font-family:"__rp_${stageIdB}_Inter", system-ui, sans-serif` );
        expect( remainingAfterA ).toBe( 1 );
        expect( remainingAfterB ).toBe( 0 );
    });

    it( 'strips dangling filter and marker-* URL-ref attributes from sanitized SVGs while preserving valid gradient fill refs', () =>
    {
        // Arrange
        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const rawSvg = '<svg viewBox="0 0 24 24">'
            + '<defs>'
            + '<linearGradient id="grad"><stop offset="0%" stop-color="#fff"/><stop offset="100%" stop-color="#000"/></linearGradient>'
            + '<filter id="glow"><feGaussianBlur stdDeviation="2"/></filter>'
            + '<marker id="arrow"><path d="M0 0L4 2L0 4Z"/></marker>'
            + '</defs>'
            + '<path d="M2 2L20 20" fill="url(#grad)" filter="url(#glow)" marker-start="url(#arrow)" marker-mid="url(#arrow)" marker-end="url(#arrow)"/>'
            + '</svg>';

        const recording = createRecording([
            {
                type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                timestamp     : 0,
                viewportW     : 400,
                viewportH     : 300,
                scrollX       : 0,
                scrollY       : 0,
                background    : '#ffffff',
                totalDomNodes : 2,
                skippedNodes  : 0,
                boxes         : [ createBox({ id : 1, tag : 'svg', svg : rawSvg }) ]
            }
        ]);

        // Act
        const player = createPlayer( host, recording );
        activePlayers.push( player );
        const svgEl  = player.shadowRoot.querySelector( '[data-box-id="1"] svg' );
        const pathEl = svgEl?.querySelector( 'path' );

        // Assert
        expect( svgEl?.querySelector( 'filter' )).toBeNull();
        expect( svgEl?.querySelector( 'marker' )).toBeNull();
        expect( pathEl ).not.toBeNull();
        expect( pathEl?.getAttribute( 'filter' )).toBeNull();
        expect( pathEl?.getAttribute( 'marker-start' )).toBeNull();
        expect( pathEl?.getAttribute( 'marker-mid' )).toBeNull();
        expect( pathEl?.getAttribute( 'marker-end' )).toBeNull();
        expect( pathEl?.getAttribute( 'fill' )).toMatch( /^url\(#replay-svg-rs-\d+-1-grad\)$/ );
    });

    it( 'does not insert scroll sentinel spans inside void or form stage elements (input, textarea, img)', () =>
    {
        // Arrange
        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const recording = createRecording([
            {
                type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                timestamp     : 0,
                viewportW     : 800,
                viewportH     : 600,
                scrollX       : 0,
                scrollY       : 0,
                background    : '#ffffff',
                totalDomNodes : 5,
                skippedNodes  : 0,
                boxes :
                [
                    createBox({ id : 1, tag : 'div', scrollable : true, scrollTop : 40, scrollLeft : 10, text : 'Scrollable Div' }),
                    createBox({ id : 2, tag : 'input', scrollable : true, scrollTop : 10, value : 'hello' }),
                    createBox({ id : 3, tag : 'textarea', scrollable : true, scrollTop : 40, value : 'multi\nline\ntext' }),
                    createBox({ id : 4, tag : 'img', scrollable : true, scrollTop : 10, src : 'https://cdn.example.com/pic.png' })
                ]
            }
        ]);

        // Act
        const player     = createPlayer( host, recording );
        activePlayers.push( player );
        const divEl      = player.shadowRoot.querySelector( '[data-box-id="1"]' );
        const inputEl    = player.shadowRoot.querySelector( '[data-box-id="2"]' );
        const textareaEl = player.shadowRoot.querySelector( '[data-box-id="3"]' );
        const imgEl      = player.shadowRoot.querySelector( '[data-box-id="4"]' );

        // Assert
        expect( divEl?.querySelector( '[data-ss="1"]' )).not.toBeNull();
        expect( inputEl?.querySelector( '[data-ss="1"]' )).toBeNull();
        expect( textareaEl?.querySelector( '[data-ss="1"]' )).toBeNull();
        expect( imgEl?.querySelector( '[data-ss="1"]' )).toBeNull();
    });

    it( 'keeps player.ready scoped to initial load / loadRecording and does not swallow errors in queued sync appendChunk', async () =>
    {
        // Arrange
        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const initRec = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#ffffff',
                    totalDomNodes : 2,
                    skippedNodes  : 0,
                    boxes         : [ createBox({ id : 1, text : 'Initial Ready' }) ]
                }
            ],
            { duration : 1000, sessionId : 'sess-ready-scope', frameNumber : 1 }
        );
        const gzInit      = await compressReplayFrame( initRec );
        const corruptGzip = new Uint8Array([ 0x1f, 0x8b, 0x08, 0x00, 0xff, 0xff, 0xff ]);

        // 1) Rejected binary appendChunk must NOT turn player.ready into a rejected promise
        const player = createPlayer( host, initRec );
        activePlayers.push( player );
        const initialReady = player.ready;
        await expect( player.appendChunk( corruptGzip )).rejects.toThrow();
        expect( player.ready ).toBe( initialReady );
        await expect( player.ready ).resolves.toBeUndefined();

        // 2) Queued sync appendChunk behind in-flight binary loadRecording must not overwrite ready or swallow errors
        vi.useFakeTimers();
        const restoreDelayed = stubCompressionStreams({ delayMs : 40 });
        cleanupCallbacks.push( restoreDelayed );

        const unhandled: unknown[] = [];
        const onUnhandled = ( reason: unknown ): void => { unhandled.push( reason ) };
        process.on( 'unhandledRejection', onUnhandled );
        cleanupCallbacks.push(() => { process.off( 'unhandledRejection', onUnhandled ) });

        const badDeltaChunk = createRecording(
            [
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 200,
                    upserts   : [ createBox({ id : 1, text : 'Bad Delta' }) ],
                    moves     : [],
                    removals  : []
                }
            ],
            { duration : 1000, sessionId : 'sess-ready-scope', frameNumber : 2 }
        );
        badDeltaChunk.sb = 9999; // invalid stringBase > baseStrings.length -> throws during applyAppendedFrames

        const loadProm = player.loadRecording( gzInit );
        player.appendChunk( badDeltaChunk );

        await vi.advanceTimersByTimeAsync( 60 );
        await expect( loadProm ).resolves.toBeUndefined();
        await expect( player.ready ).resolves.toBeUndefined();
        await Promise.resolve();
        await Promise.resolve();

        expect( unhandled.length ).toBe( 1 );
        expect( String( unhandled[ 0 ])).toMatch( /stringBase|dictionary|sb/i );
    });

    it( 'interleaves text runs and inline:true children in DOM order with data-replay-inline styling and reconciles patches/seeks cleanly', () =>
    {
        // Arrange
        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const recording = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#ffffff',
                    totalDomNodes : 8,
                    skippedNodes  : 0,
                    boxes :
                    [
                        createBox({
                            id         : 1,
                            tag        : 'p',
                            x          : 20,
                            y          : 20,
                            w          : 600,
                            h          : 48,
                            order      : 1,
                            scrollable : true,
                            text       : '\uFFFC is pruned while \uFFFC preserves \uFFFC.'
                        }),
                        createBox({ id : 2, tag : 'code', parentId : 1, x : 0, y : 0, w : 60, h : 18, order : 2, inline : true, styleId : 2, text : 'div#wrap' }),
                        createBox({ id : 3, tag : 'code', parentId : 1, x : 120, y : 0, w : 60, h : 18, order : 3, inline : true, styleId : 2, text : 'div#test' }),
                        createBox({ id : 4, tag : 'strong', parentId : 1, x : 240, y : 0, w : 80, h : 18, order : 4, inline : true, styleId : 3, text : 'left/top' }),
                        createBox({ id : 5, tag : 'span', parentId : 1, x : 540, y : 4, w : 40, h : 18, order : 5, text : 'ABS' })
                    ]
                },
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 500,
                    upserts :
                    [
                        createBox({
                            id         : 1,
                            tag        : 'p',
                            x          : 20,
                            y          : 20,
                            w          : 600,
                            h          : 48,
                            order      : 1,
                            scrollable : true,
                            text       : 'Updated \uFFFC only.'
                        }),
                        createBox({ id : 2, tag : 'code', parentId : 1, x : 0, y : 0, w : 60, h : 18, order : 2, inline : true, styleId : 2, text : 'div#wrap' })
                    ],
                    moves    : [],
                    removals : [ 3, 4 ]
                }
            ],
            {
                duration : 1000,
                styles :
                {
                    1 : { color : 'rgb(15, 23, 42)' },
                    2 : { fontFamily : 'monospace' },
                    3 : { fontWeight : '700', display : 'inline-block' }
                }
            }
        );

        // Act
        const player     = createPlayer( host, recording );
        activePlayers.push( player );
        const scopedCss  = player.shadowRoot.querySelector( '[data-replay-scoped-styles="1"]' )?.textContent ?? '';
        const pEl        = player.shadowRoot.querySelector( '[data-box-id="1"]' ) as HTMLElement;
        const c1El       = player.shadowRoot.querySelector( '[data-box-id="2"]' ) as HTMLElement;
        const c2El       = player.shadowRoot.querySelector( '[data-box-id="3"]' ) as HTMLElement;
        const s1El       = player.shadowRoot.querySelector( '[data-box-id="4"]' ) as HTMLElement;
        const absEl      = player.shadowRoot.querySelector( '[data-box-id="5"]' ) as HTMLElement;
        const initialSeq = Array.from( pEl.children ).map(( c ) =>
            c.getAttribute( 'data-replay-text' ) === '1'
                ? `T:${c.textContent}`
                : ( c.getAttribute( 'data-ss' ) === '1' ? 'SS' : `B:${c.getAttribute( 'data-box-id' )}:${c.getAttribute( 'data-replay-inline' ) ?? '0'}` )
        );

        // Assert initial frame (t = 0)
        expect( scopedCss ).toContain( '[data-replay-inline="1"]){position:static;left:auto;top:auto;width:auto;height:auto;display:inline}' );
        expect( initialSeq ).toEqual([
            'B:2:1',
            'T: is pruned while ',
            'B:3:1',
            'T: preserves ',
            'B:4:1',
            'T:.',
            'B:5:0',
            'SS'
        ]);
        expect( pEl.textContent ).toBe( 'div#wrap is pruned while div#test preserves left/top.ABS' );
        expect( c1El.style.left ).toBe( '' );
        expect( c1El.style.width ).toBe( '' );
        expect( c2El.getAttribute( 'data-replay-inline' )).toBe( '1' );
        expect( s1El.getAttribute( 'data-replay-inline' )).toBe( '1' );
        expect( absEl.getAttribute( 'data-replay-inline' )).toBeNull();
        expect( absEl.style.left ).toBe( '540px' );

        // Act: seek forward to patch (t = 500) and back to t = 0
        player.seek( 500 );
        const patchedSeq = Array.from( pEl.children ).map(( c ) =>
            c.getAttribute( 'data-replay-text' ) === '1'
                ? `T:${c.textContent}`
                : ( c.getAttribute( 'data-ss' ) === '1' ? 'SS' : `B:${c.getAttribute( 'data-box-id' )}:${c.getAttribute( 'data-replay-inline' ) ?? '0'}` )
        );
        player.seek( 0 );
        const rewoundSeq = Array.from( pEl.children ).map(( c ) =>
            c.getAttribute( 'data-replay-text' ) === '1'
                ? `T:${c.textContent}`
                : ( c.getAttribute( 'data-ss' ) === '1' ? 'SS' : `B:${c.getAttribute( 'data-box-id' )}:${c.getAttribute( 'data-replay-inline' ) ?? '0'}` )
        );

        // Assert patch & seek reconciliation (no duplicated text runs or lost children)
        expect( patchedSeq ).toEqual([ 'T:Updated ', 'B:2:1', 'T: only.', 'B:5:0', 'SS' ]);
        expect( rewoundSeq ).toEqual( initialSeq );
    });

    it( 'wires options.showSkipped: hides skipped/broken media placeholder labels by default and displays them when showSkipped is true', () =>
    {
        // Arrange
        const hostDefault = document.createElement( 'div' );
        const hostShown   = document.createElement( 'div' );
        document.body.appendChild( hostDefault );
        document.body.appendChild( hostShown );

        const recording = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#ffffff',
                    totalDomNodes : 4,
                    skippedNodes  : 2,
                    boxes :
                    [
                        createBox({
                            id               : 1,
                            tag              : 'canvas',
                            x                : 20,
                            y                : 20,
                            w                : 140,
                            h                : 100,
                            placeholderLabel : 'CANVAS 140×100'
                        }),
                        createBox({
                            id               : 2,
                            tag              : 'iframe',
                            x                : 180,
                            y                : 20,
                            w                : 320,
                            h                : 180,
                            placeholderLabel : 'IFRAME 320×180'
                        }),
                        createBox({
                            id  : 3,
                            tag : 'img',
                            x   : 20,
                            y   : 140,
                            w   : 180,
                            h   : 120,
                            src : 'https://cdn.example.com/broken.png'
                        })
                    ]
                }
            ],
            { duration : 500 }
        );

        // Act
        const defaultPlayer = createPlayer( hostDefault, recording );
        const shownPlayer   = createPlayer( hostShown, recording, { showSkipped : true });
        activePlayers.push( defaultPlayer, shownPlayer );

        const defaultImg = defaultPlayer.shadowRoot.querySelector( '[data-box-id="3"]' ) as HTMLImageElement | null;
        const shownImg   = shownPlayer.shadowRoot.querySelector( '[data-box-id="3"]' ) as HTMLImageElement | null;
        defaultImg?.dispatchEvent( new Event( 'error' ));
        shownImg?.dispatchEvent( new Event( 'error' ));

        const defaultCanvas = defaultPlayer.shadowRoot.querySelector( '[data-box-id="1"]' ) as HTMLElement | null;
        const defaultIframe = defaultPlayer.shadowRoot.querySelector( '[data-box-id="2"]' ) as HTMLElement | null;
        const defaultBroken = defaultPlayer.shadowRoot.querySelector( '[data-box-id="3"]' ) as HTMLElement | null;

        const shownCanvas = shownPlayer.shadowRoot.querySelector( '[data-box-id="1"]' ) as HTMLElement | null;
        const shownIframe = shownPlayer.shadowRoot.querySelector( '[data-box-id="2"]' ) as HTMLElement | null;
        const shownBroken = shownPlayer.shadowRoot.querySelector( '[data-box-id="3"]' ) as HTMLElement | null;

        // Assert: default (showSkipped: false) keeps placeholder box/geometry without label text
        expect( defaultCanvas?.dataset.replayPlaceholder ).toBe( '1' );
        expect( defaultCanvas?.style.width ).toBe( '140px' );
        expect( defaultCanvas?.textContent ).toBe( '' );
        expect( defaultIframe?.dataset.replayPlaceholder ).toBe( '1' );
        expect( defaultIframe?.textContent ).toBe( '' );
        expect( defaultBroken?.dataset.replayPlaceholder ).toBe( '1' );
        expect( defaultBroken?.textContent ).toBe( '' );

        // Assert: showSkipped: true renders placeholder labels
        expect( shownCanvas?.dataset.replayPlaceholder ).toBe( '1' );
        expect( shownCanvas?.textContent ).toBe( 'CANVAS 140×100' );
        expect( shownIframe?.dataset.replayPlaceholder ).toBe( '1' );
        expect( shownIframe?.textContent ).toBe( 'IFRAME 320×180' );
        expect( shownBroken?.dataset.replayPlaceholder ).toBe( '1' );
        expect( shownBroken?.textContent ).toBe( 'IMG 180×120' );
    });

    it( 'preserves sibling elements in container on destroy() and restores or removes data-replay-ignore only when set by the player', () =>
    {
        // Arrange
        const hostNoAttr     = document.createElement( 'div' );
        const siblingBefore  = document.createElement( 'span' );
        siblingBefore.textContent = 'keep-before';
        hostNoAttr.appendChild( siblingBefore );

        const hostPresetTrue = document.createElement( 'div' );
        hostPresetTrue.setAttribute( 'data-replay-ignore', 'true' );

        const hostPresetCustom = document.createElement( 'div' );
        hostPresetCustom.setAttribute( 'data-replay-ignore', 'false' );

        document.body.append( hostNoAttr, hostPresetTrue, hostPresetCustom );

        const recording = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#ffffff',
                    totalDomNodes : 2,
                    skippedNodes  : 0,
                    boxes         : [ createBox({ id : 1, text : 'Stage' }) ]
                }
            ],
            { duration : 1000 }
        );

        // Act
        const playerNoAttr = createPlayer( hostNoAttr, recording );
        const siblingAfter = document.createElement( 'div' );
        siblingAfter.textContent = 'keep-after';
        hostNoAttr.appendChild( siblingAfter );

        const playerPresetTrue   = createPlayer( hostPresetTrue, recording );
        const playerPresetCustom = createPlayer( hostPresetCustom, recording );
        activePlayers.push( playerNoAttr, playerPresetTrue, playerPresetCustom );

        const ignoreWhileMountedNoAttr   = hostNoAttr.getAttribute( 'data-replay-ignore' );
        const ignoreWhileMountedCustom   = hostPresetCustom.getAttribute( 'data-replay-ignore' );

        playerNoAttr.destroy();
        playerPresetTrue.destroy();
        playerPresetCustom.destroy();

        // Assert
        expect( ignoreWhileMountedNoAttr ).toBe( 'true' );
        expect( ignoreWhileMountedCustom ).toBe( 'true' );

        expect( hostNoAttr.contains( siblingBefore )).toBe( true );
        expect( hostNoAttr.contains( siblingAfter )).toBe( true );
        expect( hostNoAttr.querySelector( '[data-replay-player-host]' )).toBeNull();
        expect( hostNoAttr.hasAttribute( 'data-replay-ignore' )).toBe( false );

        expect( hostPresetTrue.getAttribute( 'data-replay-ignore' )).toBe( 'true' );
        expect( hostPresetCustom.getAttribute( 'data-replay-ignore' )).toBe( 'false' );
    });

    it( 'exposes aria-label on scrubber, speed select, and timeline pins, and handles scoped keyboard shortcuts on playerRootEl while respecting form inputs', () =>
    {
        // Arrange
        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const recording = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#ffffff',
                    totalDomNodes : 4,
                    skippedNodes  : 0,
                    boxes         : [ createBox({ id : 1, tag : 'button', text : 'Submit', interactive : true }) ]
                },
                {
                    type      : REPLAY_EVENT_TYPE.CLICK,
                    timestamp : 1500,
                    x         : 40,
                    y         : 20,
                    targetId  : 1,
                    selector  : 'button.submit'
                },
                {
                    type      : REPLAY_EVENT_TYPE.ERROR,
                    timestamp : 8000,
                    source    : 'onerror',
                    message   : 'Submit failed'
                }
            ],
            { duration : 10000 }
        );

        const player = createPlayer( host, recording );
        activePlayers.push( player );

        const playerRoot  = player.shadowRoot.querySelector( '[data-rp]' ) as HTMLElement;
        const scrubber    = player.shadowRoot.querySelector( 'input[type="range"]' ) as HTMLInputElement;
        const speedSelect = player.shadowRoot.querySelector( 'select' ) as HTMLSelectElement;
        const pinButtons  = Array.from( player.shadowRoot.querySelectorAll( '[data-pin-kind]' )) as HTMLButtonElement[];

        // Assert aria-labels
        expect( scrubber.getAttribute( 'aria-label' )).toBeTruthy();
        expect( speedSelect.getAttribute( 'aria-label' )).toBeTruthy();
        expect( pinButtons.length ).toBe( 2 );

        for( const pin of pinButtons )
        {
            expect( pin.getAttribute( 'aria-label' )).toBe( pin.title );
        }

        // Act: scoped shortcuts on playerRoot
        playerRoot.dispatchEvent( new KeyboardEvent( 'keydown', { key : ' ', bubbles : true }));
        const playingAfterSpace = player.isPlaying;
        playerRoot.dispatchEvent( new KeyboardEvent( 'keydown', { key : ' ', bubbles : true }));
        const pausedAfterSpace = !player.isPlaying;

        playerRoot.dispatchEvent( new KeyboardEvent( 'keydown', { key : 'ArrowRight', bubbles : true }));
        const timeAfterRight = player.currentTime;
        playerRoot.dispatchEvent( new KeyboardEvent( 'keydown', { key : 'ArrowRight', shiftKey : true, bubbles : true }));
        const timeAfterShiftRight = player.currentTime;
        playerRoot.dispatchEvent( new KeyboardEvent( 'keydown', { key : 'ArrowLeft', bubbles : true }));
        const timeAfterLeft = player.currentTime;
        playerRoot.dispatchEvent( new KeyboardEvent( 'keydown', { key : 'ArrowLeft', shiftKey : true, bubbles : true }));
        const timeAfterShiftLeft = player.currentTime;

        playerRoot.dispatchEvent( new KeyboardEvent( 'keydown', { key : 'f', bubbles : true }));
        const fsAfterF = player.isFullscreen;
        playerRoot.dispatchEvent( new KeyboardEvent( 'keydown', { key : 'Escape', bubbles : false }));
        const fsAfterEsc = player.isFullscreen;
        playerRoot.dispatchEvent( new KeyboardEvent( 'keydown', { key : 'f', ctrlKey : true, bubbles : true }));
        const fsAfterCtrlF = player.isFullscreen;

        // Scrubber range input: ArrowRight ignored (native range behavior), Space toggles play/pause
        player.seek( 2000 );
        scrubber.dispatchEvent( new KeyboardEvent( 'keydown', { key : 'ArrowRight', bubbles : true }));
        const timeAfterScrubberArrow = player.currentTime;
        scrubber.dispatchEvent( new KeyboardEvent( 'keydown', { key : ' ', bubbles : true }));
        const playingAfterScrubberSpace = player.isPlaying;
        player.pause();

        // Select / textarea / text input: shortcuts ignored
        speedSelect.dispatchEvent( new KeyboardEvent( 'keydown', { key : ' ', bubbles : true }));
        speedSelect.dispatchEvent( new KeyboardEvent( 'keydown', { key : 'f', bubbles : true }));
        const playingAfterSelectSpace = player.isPlaying;
        const fsAfterSelectF          = player.isFullscreen;

        const textInput = document.createElement( 'input' );
        textInput.type  = 'text';
        const textArea  = document.createElement( 'textarea' );
        playerRoot.append( textInput, textArea );
        textInput.dispatchEvent( new KeyboardEvent( 'keydown', { key : ' ', bubbles : true }));
        textArea.dispatchEvent( new KeyboardEvent( 'keydown', { key : 'ArrowRight', bubbles : true }));
        const playingAfterTextInput = player.isPlaying;
        const timeAfterTextArea     = player.currentTime;

        // Assert
        expect( playingAfterSpace ).toBe( true );
        expect( pausedAfterSpace ).toBe( true );
        expect( timeAfterRight ).toBe( 1000 );
        expect( timeAfterShiftRight ).toBe( 6000 );
        expect( timeAfterLeft ).toBe( 5000 );
        expect( timeAfterShiftLeft ).toBe( 0 );
        expect( fsAfterF ).toBe( true );
        expect( fsAfterEsc ).toBe( false );
        expect( fsAfterCtrlF ).toBe( false );
        expect( timeAfterScrubberArrow ).toBe( 2000 );
        expect( playingAfterScrubberSpace ).toBe( true );
        expect( playingAfterSelectSpace ).toBe( false );
        expect( fsAfterSelectF ).toBe( false );
        expect( playingAfterTextInput ).toBe( false );
        expect( timeAfterTextArea ).toBe( 2000 );
    });

    it( 'disables flawReel when scrubbing via range input or change to a timestamp outside any flaw window while keeping it active inside a flaw window', () =>
    {
        // Arrange
        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const recording = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#ffffff',
                    totalDomNodes : 2,
                    skippedNodes  : 0,
                    boxes         : [ createBox({ id : 1, text : 'Checkout' }) ]
                },
                {
                    type      : REPLAY_EVENT_TYPE.ERROR,
                    timestamp : 12000,
                    source    : 'onerror',
                    message   : 'Late error'
                }
            ],
            { duration : 15000 }
        );

        const player = createPlayer( host, recording, { flawReel : true });
        activePlayers.push( player );

        const scrubber    = player.shadowRoot.querySelector( 'input[type="range"]' ) as HTMLInputElement;
        const flawReelBtn = Array.from( player.shadowRoot.querySelectorAll( 'button' )).find(( b ) =>
            ( b.textContent ?? '' ).includes( 'Flaw-Reel' )
        ) as HTMLButtonElement;

        // Act: scrub inside flaw window
        scrubber.value = '11500';
        scrubber.dispatchEvent( new Event( 'input' ));
        const insideFlawReel = player.flawReel;

        // Scrub outside flaw window via input
        scrubber.value = '1000';
        scrubber.dispatchEvent( new Event( 'input' ));
        const outsideInputFlawReel = player.flawReel;
        const outsideInputBtnOn    = flawReelBtn.classList.contains( 'on' );

        // Re-enable flawReel and scrub outside via change
        player.setFlawReel( true );
        scrubber.value = '500';
        scrubber.dispatchEvent( new Event( 'change' ));
        const outsideChangeFlawReel = player.flawReel;

        // Assert
        expect( insideFlawReel ).toBe( true );
        expect( outsideInputFlawReel ).toBe( false );
        expect( outsideInputBtnOn ).toBe( false );
        expect( outsideChangeFlawReel ).toBe( false );
        expect( player.currentTime ).toBe( 500 );
    });

    it( 'caches interpolateAnimationKeyframeAt once per animation per frame and avoids redundant WAAPI currentTime writes within 50ms drift', () =>
    {
        // Arrange
        const rafQueue: FrameRequestCallback[] = [];
        let fakeNow = 1000;
        vi.spyOn( performance, 'now' ).mockImplementation(() => fakeNow );
        vi.spyOn( window, 'requestAnimationFrame' ).mockImplementation(( cb: FrameRequestCallback ) =>
        {
            rafQueue.push( cb );

            return rafQueue.length;
        });
        vi.spyOn( window, 'cancelAnimationFrame' ).mockImplementation(() => {});

        const interpSpy = vi.spyOn( StateFolderModule, 'interpolateAnimationKeyframeAt' );

        const currentTimeWrites: number[] = [];
        let backingCurrentTime            = 0;
        const proto                       = HTMLElement.prototype as unknown as { animate? : unknown };
        const origAnimate                 = proto.animate;
        proto.animate = function mockAnimate()
        {
            backingCurrentTime = 0;

            return {
                playbackRate : 1,
                cancel       : vi.fn(),
                get currentTime(): number { return backingCurrentTime },
                set currentTime( v: number )
                {
                    backingCurrentTime = v;
                    currentTimeWrites.push( v );
                }
            };
        };
        cleanupCallbacks.push(() =>
        {
            proto.animate = origAnimate;
        });

        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const recording = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#ffffff',
                    totalDomNodes : 4,
                    skippedNodes  : 0,
                    boxes :
                    [
                        createBox({ id : 1, x : 20, y : 20, w : 100, h : 40 }),
                        createBox({ id : 2, parentId : 1, x : 10, y : 10, w : 40, h : 20 })
                    ]
                },
                {
                    type      : REPLAY_EVENT_TYPE.ANIMATION,
                    targetId  : 1,
                    timestamp : 0,
                    duration  : 2000,
                    easing    : 'linear',
                    keyframes :
                    [
                        { offset : 0, x : 20, opacity : '0.4', transform : 'translateX(0px)' },
                        { offset : 1, x : 120, opacity : '1', transform : 'translateX(40px)' }
                    ]
                }
            ],
            { duration : 2000 }
        );

        const player = createPlayer( host, recording );
        activePlayers.push( player );

        // Act: single paused seek should invoke interpolateAnimationKeyframeAt once for the single animation
        interpSpy.mockClear();
        player.seek( 500 );
        const interpCallsPerFrame = interpSpy.mock.calls.length;

        // Play writes initial currentTime immediately
        currentTimeWrites.length = 0;
        player.play();
        const writesOnPlay = [ ...currentTimeWrites ];

        // Next rAF frame advances by 16ms; simulated WAAPI handle stays within 16ms <= 50ms drift -> no write
        fakeNow += 16;
        rafQueue.shift()!( fakeNow );
        const writesAfterSmallDrift = [ ...currentTimeWrites ];

        // Next rAF frame advances by 80ms; drift is now 96ms > 50ms -> resyncs currentTime immediately
        fakeNow += 80;
        rafQueue.shift()!( fakeNow );
        const writesAfterLargeDrift = [ ...currentTimeWrites ];

        // setSpeed and seek always sync immediately
        player.setSpeed( 2 );
        const writesAfterSetSpeed = [ ...currentTimeWrites ];
        player.seek( 900 );
        const writesAfterSeek = [ ...currentTimeWrites ];

        // Assert
        expect( interpCallsPerFrame ).toBe( 1 );
        expect( writesOnPlay ).toEqual([ 500 ]);
        expect( writesAfterSmallDrift ).toEqual([ 500 ]);
        expect( writesAfterLargeDrift ).toEqual([ 500, 596 ]);
        expect( writesAfterSetSpeed ).toEqual([ 500, 596, 596 ]);
        expect( writesAfterSeek ).toEqual([ 500, 596, 596, 900 ]);
    });

    it( 'decodes and renders a multi-page persisted session [page1_fn1, page1_fn2, page2_fn3_reset, page2_fn4] smoothly in one timeline', () =>
    {
        // Arrange
        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const dictPage1 = createSessionDictionaryState();
        const p1Fn1     = encodeReplayFrame({
            version         : REPLAY_PROTOCOL_VERSION,
            createdAt       : 1000,
            duration        : 1000,
            mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
            sessionId       : 'sess-persist-player',
            frameNumber     : 1,
            sessionOffsetMs : 0,
            styles          : { 1 : { bg : 'rgb(30, 41, 59)', color : 'rgb(255, 255, 255)' } },
            events          : [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 4,
                    skippedNodes  : 0,
                    boxes         : [ createBox({ id : 1, tag : 'div', styleId : 1, text : 'Page 1 Landing' }) ]
                }
            ],
            stats : { totalDomNodes : 4, capturedBoxes : 1, skippedNodes : 0, uniqueStyles : 1, eventCount : 1, errorCount : 0, estimatedBytes : 0 }
        }, dictPage1 );

        const p1Fn2 = encodeReplayFrame({
            version         : REPLAY_PROTOCOL_VERSION,
            createdAt       : 2000,
            duration        : 1000,
            mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
            sessionId       : 'sess-persist-player',
            frameNumber     : 2,
            sessionOffsetMs : 1000,
            styles          : { 1 : { bg : 'rgb(30, 41, 59)', color : 'rgb(255, 255, 255)' }, 2 : { bg : 'rgb(16, 185, 129)' } },
            events          : [
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 250,
                    upserts   : [ createBox({ id : 2, tag : 'button', y : 100, styleId : 2, text : 'Go To Checkout' }) ],
                    moves     : [],
                    removals  : []
                }
            ],
            stats : { totalDomNodes : 5, capturedBoxes : 2, skippedNodes : 0, uniqueStyles : 2, eventCount : 1, errorCount : 0, estimatedBytes : 0 }
        }, dictPage1 );

        const dictPage2 = createSessionDictionaryState();
        const p2Fn3     = encodeReplayFrame({
            version         : REPLAY_PROTOCOL_VERSION,
            createdAt       : 4000,
            duration        : 1000,
            mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
            sessionId       : 'sess-persist-player',
            frameNumber     : 3,
            sessionOffsetMs : 3000,
            styles          : { 1 : { bg : 'rgb(37, 99, 235)', color : 'rgb(255, 255, 255)' } },
            events          : [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#1e1b4b',
                    totalDomNodes : 3,
                    skippedNodes  : 0,
                    boxes         : [ createBox({ id : 10, tag : 'h1', styleId : 1, text : 'Page 2 Checkout' }) ]
                }
            ],
            stats : { totalDomNodes : 3, capturedBoxes : 1, skippedNodes : 0, uniqueStyles : 1, eventCount : 1, errorCount : 0, estimatedBytes : 0 }
        }, dictPage2 );

        const p2Fn4 = encodeReplayFrame({
            version         : REPLAY_PROTOCOL_VERSION,
            createdAt       : 5000,
            duration        : 1000,
            mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
            sessionId       : 'sess-persist-player',
            frameNumber     : 4,
            sessionOffsetMs : 4000,
            styles          : { 1 : { bg : 'rgb(37, 99, 235)', color : 'rgb(255, 255, 255)' }, 2 : { bg : 'rgb(22, 163, 74)' } },
            events          : [
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 300,
                    upserts   : [ createBox({ id : 11, tag : 'div', y : 120, styleId : 2, text : 'Order Confirmed' }) ],
                    moves     : [],
                    removals  : []
                }
            ],
            stats : { totalDomNodes : 4, capturedBoxes : 2, skippedNodes : 0, uniqueStyles : 2, eventCount : 1, errorCount : 0, estimatedBytes : 0 }
        }, dictPage2 );

        // Act
        const player = createPlayer( host, [ p1Fn1, p1Fn2, p2Fn3, p2Fn4 ]);
        activePlayers.push( player );

        player.seek( 1500 );
        const p1Box1 = player.shadowRoot.querySelector( '[data-box-id="1"]' )?.textContent;
        const p1Box2 = player.shadowRoot.querySelector( '[data-box-id="2"]' )?.textContent;
        const p2AtP1 = player.shadowRoot.querySelector( '[data-box-id="10"]' );

        player.seek( 4500 );
        const p1AtP2  = player.shadowRoot.querySelector( '[data-box-id="1"]' );
        const p2Box10 = player.shadowRoot.querySelector( '[data-box-id="10"]' )?.textContent;
        const p2Box11 = player.shadowRoot.querySelector( '[data-box-id="11"]' )?.textContent;

        // Assert
        expect( player.duration ).toBeGreaterThanOrEqual( 5000 );
        expect( p1Box1 ).toContain( 'Page 1 Landing' );
        expect( p1Box2 ).toContain( 'Go To Checkout' );
        expect( p2AtP1 ).toBeNull();

        expect( p1AtP2 ).toBeNull();
        expect( p2Box10 ).toContain( 'Page 2 Checkout' );
        expect( p2Box11 ).toContain( 'Order Confirmed' );
    });

    it( 'preserves playing state when scrubbing or clicking timeline pins, and advances smoothly from the sought timestamp without a time jump', () =>
    {
        // Arrange
        const rafQueue: FrameRequestCallback[] = [];
        let fakeNow = 1000;
        vi.spyOn( performance, 'now' ).mockImplementation(() => fakeNow );
        vi.spyOn( window, 'requestAnimationFrame' ).mockImplementation(( cb: FrameRequestCallback ) =>
        {
            rafQueue.push( cb );

            return rafQueue.length;
        });
        vi.spyOn( window, 'cancelAnimationFrame' ).mockImplementation(() => {});

        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const recording = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 4,
                    skippedNodes  : 0,
                    boxes         : [ createBox({ id : 1, tag : 'button', text : 'Click me', interactive : true }) ]
                },
                {
                    type      : REPLAY_EVENT_TYPE.CLICK,
                    timestamp : 4000,
                    x         : 30,
                    y         : 20,
                    targetId  : 1,
                    selector  : 'button'
                }
            ],
            { duration : 10000 }
        );

        const stateChanges: boolean[] = [];
        const player = createPlayer( host, recording, {
            autoPlay      : true,
            controls      : true,
            onStateChange : ( playing ) => stateChanges.push( playing )
        });
        activePlayers.push( player );

        const scrubber = player.shadowRoot.querySelector( 'input[type="range"]' ) as HTMLInputElement;
        const clickPin = player.shadowRoot.querySelector( '[data-pin-kind="click"]' ) as HTMLButtonElement;

        // Act: advance wall clock before scrubbing so a stale lastFrameWall would cause a jump
        fakeNow        = 3500;
        scrubber.value = '2000';
        scrubber.dispatchEvent( new Event( 'input' ));
        const playingAfterInput = player.isPlaying;
        const timeAfterInput    = player.currentTime;

        scrubber.value = '2500';
        scrubber.dispatchEvent( new Event( 'change' ));
        const playingAfterChange = player.isPlaying;
        const timeAfterChange    = player.currentTime;

        // Next rAF 100ms after the scrub should advance by 100ms (to 2600), not by 2600ms
        fakeNow = 3600;
        const nextCb = rafQueue.shift()!;
        nextCb( fakeNow );
        const timeAfterRaf = player.currentTime;

        // Clicking a timeline pin while playing also preserves playing state
        fakeNow = 5000;
        clickPin.click();
        const playingAfterPin = player.isPlaying;
        const timeAfterPin    = player.currentTime;

        // Assert
        expect( playingAfterInput ).toBe( true );
        expect( timeAfterInput ).toBe( 2000 );
        expect( playingAfterChange ).toBe( true );
        expect( timeAfterChange ).toBe( 2500 );
        expect( timeAfterRaf ).toBe( 2600 );
        expect( playingAfterPin ).toBe( true );
        expect( timeAfterPin ).toBe( 4000 );
        expect( stateChanges ).toEqual([ true ]);
    });

    it( 'stays paused when scrubbing or clicking timeline pins while paused', () =>
    {
        // Arrange
        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const recording = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 4,
                    skippedNodes  : 0,
                    boxes         : [ createBox({ id : 1, tag : 'button', text : 'Submit', interactive : true }) ]
                },
                {
                    type      : REPLAY_EVENT_TYPE.CLICK,
                    timestamp : 3000,
                    x         : 25,
                    y         : 25,
                    targetId  : 1,
                    selector  : 'button'
                }
            ],
            { duration : 8000 }
        );

        const player = createPlayer( host, recording, { autoPlay : false, controls : true });
        activePlayers.push( player );

        const scrubber = player.shadowRoot.querySelector( 'input[type="range"]' ) as HTMLInputElement;
        const clickPin = player.shadowRoot.querySelector( '[data-pin-kind="click"]' ) as HTMLButtonElement;

        // Act
        scrubber.value = '1500';
        scrubber.dispatchEvent( new Event( 'input' ));
        const playingAfterScrub = player.isPlaying;
        const timeAfterScrub    = player.currentTime;

        clickPin.click();
        const playingAfterPin = player.isPlaying;
        const timeAfterPin    = player.currentTime;

        // Assert
        expect( playingAfterScrub ).toBe( false );
        expect( timeAfterScrub ).toBe( 1500 );
        expect( playingAfterPin ).toBe( false );
        expect( timeAfterPin ).toBe( 3000 );
    });

    it( 'renders a timeline hover tooltip with relative video time, user timezone time, and local viewer timezone time, and hides on pointerleave', () =>
    {
        // Arrange
        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        // 2026-01-15T15:00:00.000Z => America/New_York (EST, UTC-5) is 10:00:00
        const sessionStartedAt = '2026-01-15T15:00:00.000Z';
        const durationMs       = 20000;
        const recording        = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 2,
                    skippedNodes  : 0,
                    boxes         : [ createBox({ id : 1, text : 'Stage' }) ]
                }
            ],
            { duration : durationMs }
        );

        const player = createPlayer( host, recording, {
            controls         : true,
            sessionStartedAt : sessionStartedAt,
            userTimeZone     : 'America/New_York'
        });
        activePlayers.push( player );

        const scrubber     = player.shadowRoot.querySelector( 'input[type="range"]' ) as HTMLInputElement;
        const timelineWrap = scrubber.parentElement as HTMLElement;
        const tooltip      = player.shadowRoot.querySelector( '[data-replay-tooltip="1"]' ) as HTMLElement;

        mockElementLayout( scrubber, { left : 100, top : 0, width : 200, height : 22 });

        // Act: hover at 71% across the track => 14200ms => 00:14.2, NY time 10:00:14
        const initialDisplay = tooltip.style.display;
        timelineWrap.dispatchEvent( new MouseEvent( 'pointermove', { clientX : 242, bubbles : true }));
        const visibleDisplay = tooltip.style.display;
        const visibleText    = tooltip.textContent ?? '';
        const visibleLeft    = tooltip.style.left;

        timelineWrap.dispatchEvent( new MouseEvent( 'pointerleave', { bubbles : true }));
        const hiddenDisplay = tooltip.style.display;

        const localFmt = new Intl.DateTimeFormat( 'en-GB', { hour : '2-digit', minute : '2-digit', second : '2-digit', hourCycle : 'h23' });
        const localTz  = localFmt.resolvedOptions().timeZone || 'Local';
        const expectedLocalTime = localFmt.format( new Date( Date.parse( sessionStartedAt ) + 14200 ));

        // Assert
        expect( initialDisplay ).toBe( 'none' );
        expect( visibleDisplay ).toBe( 'block' );
        expect( visibleLeft ).toBe( '142px' );
        expect( visibleText ).toContain( '00:14.2' );
        expect( visibleText ).toContain( 'User (America/New_York): 10:00:14' );
        expect( visibleText ).toContain( `Local (${localTz}): ${expectedLocalTime}` );
        expect( hiddenDisplay ).toBe( 'none' );
    });

    it( 'emits -webkit-background-clip:text & background-clip:text, resets list-style on ul/ol/li, and preserves explicit width/height on inline <svg> boxes while leaving inline text auto-sized', () =>
    {
        // Arrange
        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const recording = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#ffffff',
                    totalDomNodes : 6,
                    skippedNodes  : 0,
                    boxes         : [
                        createBox({ id : 1, tag : 'span', x : 10, y : 10, w : 64, h : 36, styleId : 1, order : 0, text : '82%' }),
                        createBox({ id : 2, tag : 'a', x : 10, y : 60, w : 200, h : 32, styleId : 2, order : 1, text : '\uFFFC Submissions' }),
                        createBox({
                            id       : 3,
                            parentId : 2,
                            tag      : 'svg',
                            x        : 8,
                            y        : 8,
                            w        : 16,
                            h        : 16,
                            styleId  : 3,
                            order    : 2,
                            inline   : true,
                            svg      : '<svg viewBox="0 0 16 16"><path d="M1 1L15 15" stroke="currentColor"/></svg>'
                        }),
                        createBox({ id : 4, tag : 'p', x : 10, y : 110, w : 300, h : 24, styleId : 0, order : 3, text : 'Run \uFFFC now' }),
                        createBox({ id : 5, parentId : 4, tag : 'code', x : 30, y : 2, w : 40, h : 18, styleId : 0, order : 4, inline : true, text : 'npm' }),
                        createBox({ id : 6, tag : 'li', x : 10, y : 150, w : 200, h : 24, styleId : 0, order : 5, text : 'Finance Controller' })
                    ]
                }
            ],
            {
                duration : 1000,
                styles   :
                {
                    1 : { bgImage : 'linear-gradient(90deg, #2563eb, #9333ea)', color : 'transparent', bgClip : 'text' },
                    2 : { display : 'flex', alignItems : 'center', gap : '8px' },
                    3 : { color : 'rgb(255, 255, 255)' }
                }
            }
        );

        // Act
        const player = createPlayer( host, recording, { controls : false });
        activePlayers.push( player );

        const styleText = player.shadowRoot.querySelector( 'style[data-replay-scoped-styles="1"]' )?.textContent ?? '';
        const stageEl   = player.shadowRoot.querySelector( '[data-replay-stage]' ) as HTMLElement;
        const stageUid  = stageEl.getAttribute( 'data-replay-stage' )!;
        const svgBoxEl  = player.shadowRoot.querySelector( '[data-box-id="3"]' ) as HTMLElement;
        const codeBoxEl = player.shadowRoot.querySelector( '[data-box-id="5"]' ) as HTMLElement;

        // Assert
        expect( styleText ).toContain( '-webkit-background-clip:text;background-clip:text' );
        expect( styleText ).toContain( `:where([data-replay-stage="${stageUid}"] ul,[data-replay-stage="${stageUid}"] ol,[data-replay-stage="${stageUid}"] li){list-style:none}` );
        expect( styleText ).toContain( 'color:rgb(255, 255, 255)' );

        expect( svgBoxEl.getAttribute( 'data-replay-inline' )).toBe( '1' );
        expect( svgBoxEl.getAttribute( 'data-replay-s' )).toBe( '1' );
        expect( svgBoxEl.style.left ).toBe( '' );
        expect( svgBoxEl.style.top ).toBe( '' );
        expect( svgBoxEl.style.width ).toBe( '16px' );
        expect( svgBoxEl.style.height ).toBe( '16px' );

        expect( codeBoxEl.getAttribute( 'data-replay-inline' )).toBe( '1' );
        expect( codeBoxEl.getAttribute( 'data-replay-s' )).toBeNull();
        expect( codeBoxEl.style.width ).toBe( '' );
        expect( codeBoxEl.style.height ).toBe( '' );
    });

    it( 'remaps styleIds, style.ext, and hoverStyleId across mid-session dictionary resets so Page 2 never overwrites Page 1 styles in both loadRecording and appendChunk', () =>
    {
        // Arrange: Page 1 (fn 1 + delta fn 2) and Page 2 (fresh dict fn 3 + delta fn 4) share styleId 1
        const dict1    = createSessionDictionaryState();
        const page1Fn1 = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#ffffff',
                    totalDomNodes : 2,
                    skippedNodes  : 0,
                    boxes         : [ createBox({ id : 1, x : 10, y : 10, w : 120, h : 40, styleId : 1, text : 'Page 1 Box' }) ]
                }
            ],
            {
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-style-remap',
                frameNumber     : 1,
                sessionOffsetMs : 0,
                duration        : 1000,
                styles          : { 1 : { bg : 'rgb(255, 0, 0)' } }
            },
            dict1
        );

        const page1Fn2 = createRecording(
            [
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 200,
                    upserts   : [ createBox({ id : 2, x : 10, y : 60, w : 120, h : 40, styleId : 1, text : 'Page 1 Delta' }) ],
                    moves     : [],
                    removals  : []
                }
            ],
            {
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-style-remap',
                frameNumber     : 2,
                sessionOffsetMs : 1000,
                duration        : 1000,
                styles          : { 1 : { bg : 'rgb(255, 0, 0)' } }
            },
            dict1
        );

        const dict2    = createSessionDictionaryState();
        const page2Fn3 = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#ffffff',
                    totalDomNodes : 4,
                    skippedNodes  : 0,
                    boxes         : [
                        createBox({ id : 10, x : 10, y : 10, w : 120, h : 40, styleId : 1, hoverStyleId : 3, text : 'Page 2 Hero' }),
                        createBox({ id : 11, x : 10, y : 60, w : 120, h : 40, styleId : 2, text : 'Page 2 Child' })
                    ]
                },
                {
                    type       : REPLAY_EVENT_TYPE.HOVER,
                    timestamp  : 100,
                    targetId   : 10,
                    hoveredIds : [ 10 ]
                }
            ],
            {
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-style-remap',
                frameNumber     : 3,
                sessionOffsetMs : 3000,
                duration        : 1000,
                styles          :
                {
                    1 : { bg : 'rgb(0, 0, 255)' },
                    2 : { ext : 1, color : 'rgb(255, 255, 0)' },
                    3 : { ext : [ 1 ], bg : 'rgb(0, 255, 0)' }
                }
            },
            dict2
        );

        const page2Fn4 = createRecording(
            [
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 200,
                    upserts   : [
                        createBox({ id : 12, x : 10, y : 110, w : 120, h : 40, styleId : 1, text : 'Page 2 Delta' }),
                        createBox({ id : 13, x : 10, y : 160, w : 120, h : 40, styleId : 2, hoverStyleId : 3, text : 'Page 2 Delta Ext' })
                    ],
                    moves     : [],
                    removals  : []
                }
            ],
            {
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-style-remap',
                frameNumber     : 4,
                sessionOffsetMs : 4000,
                duration        : 1000,
                styles          :
                {
                    1 : { bg : 'rgb(0, 0, 255)' },
                    2 : { ext : 1, color : 'rgb(255, 255, 0)' },
                    3 : { ext : [ 1 ], bg : 'rgb(0, 255, 0)' }
                }
            },
            dict2
        );

        const verifyPlayer = ( player: ReplayPlayer ): void =>
        {
            // Seek to Page 2 snapshot (rest state)
            player.seek( 3000 );
            const p2Box10 = player.shadowRoot.querySelector( '[data-box-id="10"]' ) as HTMLElement;
            const p2Box11 = player.shadowRoot.querySelector( '[data-box-id="11"]' ) as HTMLElement;
            expect( p2Box10.dataset.styleId ).toBe( '2' );
            expect( p2Box10.getAttribute( 'data-hover-style-id' )).toBe( '4' );
            expect( readShadowComputedStyle( p2Box10 ).backgroundColor ).toBe( 'rgb(0, 0, 255)' );
            expect( readShadowComputedStyle( p2Box11 ).backgroundColor ).toBe( 'rgb(0, 0, 255)' );
            expect( readShadowComputedStyle( p2Box11 ).color ).toBe( 'rgb(255, 255, 0)' );

            // Seek to Page 2 hover state -> remapped hoverStyleId applies green background
            player.seek( 3100 );
            const p2Box10Hovered = player.shadowRoot.querySelector( '[data-box-id="10"]' ) as HTMLElement;
            expect( p2Box10Hovered.getAttribute( 'data-replay-hover' )).toBe( 'true' );
            expect( readShadowComputedStyle( p2Box10Hovered ).backgroundColor ).toBe( 'rgb(0, 255, 0)' );

            // Seek to Page 2 delta frame -> patch upserts also use remapped styleIds
            player.seek( 4200 );
            const p2Box12 = player.shadowRoot.querySelector( '[data-box-id="12"]' ) as HTMLElement;
            const p2Box13 = player.shadowRoot.querySelector( '[data-box-id="13"]' ) as HTMLElement;
            expect( readShadowComputedStyle( p2Box12 ).backgroundColor ).toBe( 'rgb(0, 0, 255)' );
            expect( readShadowComputedStyle( p2Box13 ).backgroundColor ).toBe( 'rgb(0, 0, 255)' );
            expect( readShadowComputedStyle( p2Box13 ).color ).toBe( 'rgb(255, 255, 0)' );

            // Seek BACK to Page 1 -> Page 1 styles MUST still be red (not overwritten by Page 2's blue)
            player.seek( 0 );
            const p1Box1 = player.shadowRoot.querySelector( '[data-box-id="1"]' ) as HTMLElement;
            expect( p1Box1.dataset.styleId ).toBe( '1' );
            expect( readShadowComputedStyle( p1Box1 ).backgroundColor ).toBe( 'rgb(255, 0, 0)' );

            player.seek( 1200 );
            const p1Box2 = player.shadowRoot.querySelector( '[data-box-id="2"]' ) as HTMLElement;
            expect( p1Box2.dataset.styleId ).toBe( '1' );
            expect( readShadowComputedStyle( p1Box2 ).backgroundColor ).toBe( 'rgb(255, 0, 0)' );
        };

        // Act & Assert 1: batch loadRecording([...])
        const batchHost = document.createElement( 'div' );
        document.body.appendChild( batchHost );
        const batchPlayer = createPlayer( batchHost, page1Fn1, { controls : false });
        activePlayers.push( batchPlayer );
        batchPlayer.loadRecording([ page1Fn1, page1Fn2, page2Fn3, page2Fn4 ]);
        verifyPlayer( batchPlayer );

        // Act & Assert 2: streaming appendChunk(...)
        const streamHost = document.createElement( 'div' );
        document.body.appendChild( streamHost );
        const streamPlayer = createPlayer( streamHost, page1Fn1, { controls : false });
        activePlayers.push( streamPlayer );
        streamPlayer.appendChunk( page1Fn2 );
        streamPlayer.appendChunk( page2Fn3 );
        streamPlayer.appendChunk( page2Fn4 );
        verifyPlayer( streamPlayer );
    });

    it( 'uses minWidth + width:max-content on unclipped nowrap single-line pills with surface styles while keeping exact width on clipped boxes', () =>
    {
        // Arrange
        const rec = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#ffffff',
                    totalDomNodes : 3,
                    skippedNodes  : 0,
                    boxes         : [
                        createBox({ id : 1, tag : 'p', x : 20, y : 20, w : 192, h : 25, styleId : 1, text : 'Inside the platform' }),
                        createBox({ id : 2, tag : 'p', x : 20, y : 60, w : 192, h : 25, styleId : 1, clip : true, text : 'Clipped label' })
                    ]
                }
            ],
            {
                duration : 500,
                styles   :
                {
                    1 :
                    {
                        bg         : 'rgb(240, 245, 255)',
                        border     : '1px solid rgb(200, 210, 220)',
                        whiteSpace : 'nowrap'
                    }
                }
            }
        );

        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        // Act
        const player = createPlayer( host, rec, { controls : false });
        activePlayers.push( player );
        const pillEl    = player.shadowRoot.querySelector( '[data-box-id="1"]' ) as HTMLElement;
        const clippedEl = player.shadowRoot.querySelector( '[data-box-id="2"]' ) as HTMLElement;

        // Assert
        expect( pillEl.style.minWidth ).toBe( '192px' );
        expect( pillEl.style.width ).toBe( 'max-content' );
        expect( clippedEl.style.minWidth ).toBe( '' );
        expect( clippedEl.style.width ).toBe( '192px' );
    });

    it( 'renders canvas boxes with box.src as <img>, applies rangeBounds before input value, emits -webkit-text-fill-color, resets rootStyle on dictReset, preserves inline U+FFFC slots when child #0 is hidden, and preserves cached effectiveStyles across delta chunks', () =>
    {
        const canvasUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
        const p1Frame   = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#ffffff',
                    totalDomNodes : 8,
                    skippedNodes  : 0,
                    boxes         : [
                        createBox({ id : 1, tag : 'canvas', x : 10, y : 10, w : 100, h : 60, src : canvasUrl, placeholderLabel : 'CANVAS 100×60' }),
                        createBox({ id : 2, tag : 'input', x : 10, y : 80, w : 160, h : 24, inputType : 'range', rangeBounds : '0|1000|10', value : '500' }),
                        createBox({ id : 3, tag : 'span', x : 10, y : 120, w : 120, h : 24, styleId : 1, text : 'Gradient' }),
                        createBox({ id : 4, tag : 'p', x : 10, y : 160, w : 300, h : 24, text : 'Start \uFFFC middle \uFFFC end' }),
                        createBox({ id : 5, tag : 'strong', x : 0, y : 0, w : 40, h : 16, parentId : 4, order : 1, inline : true, hidden : true, text : 'ONE' }),
                        createBox({ id : 6, tag : 'code', x : 0, y : 0, w : 40, h : 16, parentId : 4, order : 2, inline : true, text : 'TWO' })
                    ]
                }
            ],
            {
                frameNumber : 1,
                sessionId   : 'sess-r1-fixes',
                rootStyle   : { color : 'rgb(255, 0, 0)' },
                styles      :
                {
                    1 : {
                        bgImage       : 'linear-gradient(90deg, #0ea5e9, #6366f1)',
                        bgClip        : 'text',
                        textFillColor : 'transparent'
                    }
                }
            }
        );

        const p2Frame = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#ffffff',
                    totalDomNodes : 2,
                    skippedNodes  : 0,
                    boxes         : [
                        createBox({ id : 10, tag : 'div', x : 20, y : 20, w : 200, h : 30, styleId : 1, text : 'Page 2' })
                    ]
                }
            ],
            {
                frameNumber     : 2,
                sessionId       : 'sess-r1-fixes',
                sessionOffsetMs : 1000,
                styles          : { 1 : { bg : 'rgb(34, 197, 94)' } }
            }
        );
        // Simulate mid-session dictReset (sb undefined, fn > 1) with no rootStyle on Page 2
        delete p2Frame.sb;

        const host = document.createElement( 'div' );
        document.body.appendChild( host );
        const player = createPlayer( host, [ p1Frame, p2Frame ], { controls : false });
        activePlayers.push( player );

        player.seek( 0 );
        const canvasEl = player.shadowRoot.querySelector( '[data-box-id="1"]' ) as HTMLImageElement;
        const rangeEl  = player.shadowRoot.querySelector( '[data-box-id="2"]' ) as HTMLInputElement;
        const paraEl   = player.shadowRoot.querySelector( '[data-box-id="4"]' ) as HTMLElement;
        const sheetEl  = player.shadowRoot.querySelector( 'style' )!;

        expect( canvasEl.tagName.toLowerCase()).toBe( 'img' );
        expect( canvasEl.getAttribute( 'src' )).toBe( canvasUrl );
        expect( rangeEl.type ).toBe( 'range' );
        expect( rangeEl.min ).toBe( '0' );
        expect( rangeEl.max ).toBe( '1000' );
        expect( rangeEl.step ).toBe( '10' );
        expect( rangeEl.value ).toBe( '500' );
        expect( sheetEl.textContent ).toContain( '-webkit-text-fill-color:transparent' );
        expect( sheetEl.textContent ).toContain( 'color:rgb(255, 0, 0)' );

        // Child #5 is hidden, so child #6 MUST remain after ' middle ', not shift before ' middle '
        const childTexts = Array.from( paraEl.childNodes ).map(( n ) => n.textContent );
        expect( childTexts ).toEqual([ 'Start ', ' middle ', 'TWO', ' end' ]);

        // Seek to Page 2 (dictReset without rootStyle): Page 1's rootStyle color:rgb(255,0,0) must NOT bleed
        player.seek( 1000 );
        expect( sheetEl.textContent ).not.toContain( 'color:rgb(255, 0, 0)' );
    });

    it( 'renders Phase R2 masks (-webkit-mask-* + xor), AVIF/sanitized SVG data URLs, ::placeholder rules, axis-separate clipX/clipY culling, and <progress>/<meter>/<hr>/<select multiple>', () =>
    {
        // Arrange
        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        const svgMask   = `data:image/svg+xml;charset=utf-8,${ encodeURIComponent( '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><script>xss()</script><rect width="10" height="10"/></svg>' ) }`;
        const avifLayer = 'data:image/avif;base64,AAAAIGZ0eXBhdmlm';
        const recording = createRecording(
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#ffffff',
                    totalDomNodes : 8,
                    skippedNodes  : 0,
                    boxes         :
                    [
                        createBox({ id : 1, x : 10, y : 10, w : 100, h : 40, styleId : 1 }),
                        createBox({ id : 2, x : 10, y : 60, w : 180, h : 32, tag : 'input', inputType : 'text', placeholder : 'Email', styleId : 2 }),
                        createBox({ id : 3, x : 10, y : 100, w : 200, h : 40, clipX : true, clipY : false, styleId : 3 }),
                        createBox({ id : 4, parentId : 3, x : 5, y : 45, w : 120, h : 40, text : 'Visible Dropdown', styleId : 4 }),
                        createBox({ id : 5, x : 10, y : 200, w : 160, h : 16, tag : 'progress', value : '40', rangeBounds : '100', styleId : 4 }),
                        createBox({ id : 6, x : 10, y : 230, w : 160, h : 16, tag : 'meter', value : '7', rangeBounds : '0|10|3|8|9', styleId : 4 }),
                        createBox({ id : 7, x : 10, y : 260, w : 160, h : 2, tag : 'hr', styleId : 4 }),
                        createBox({ id : 8, x : 10, y : 280, w : 160, h : 70, tag : 'select', multiple : true, rangeBounds : '3', text : '\u0001Red\nGreen\n\u0001Blue', styleId : 4 })
                    ]
                }
            ],
            {
                duration : 500,
                styles   :
                {
                    1 :
                    {
                        bgImage       : `url("${ avifLayer }")`,
                        maskImage     : `url("${ svgMask }")`,
                        maskSize      : 'contain',
                        maskRepeat    : 'no-repeat',
                        maskComposite : 'exclude'
                    },
                    2 : { placeholderColor : 'rgb(148, 163, 184)', accentColor : 'rgb(14, 165, 233)' },
                    3 : { overflowX : 'clip', overflowY : 'visible' },
                    4 : { color : 'rgb(15, 23, 42)' }
                }
            }
        );

        // Act
        const player = createPlayer( host, recording, { controls : false });
        activePlayers.push( player );
        player.seek( 0 );

        const sheetText  = player.shadowRoot.querySelector( 'style' )?.textContent ?? '';
        const clipXEl    = player.shadowRoot.querySelector( '[data-box-id="3"]' ) as HTMLElement;
        const dropEl     = player.shadowRoot.querySelector( '[data-box-id="4"]' ) as HTMLElement | null;
        const progEl     = player.shadowRoot.querySelector( '[data-box-id="5"]' ) as HTMLProgressElement;
        const meterEl    = player.shadowRoot.querySelector( '[data-box-id="6"]' ) as HTMLMeterElement;
        const hrEl       = player.shadowRoot.querySelector( '[data-box-id="7"]' ) as HTMLElement;
        const selectEl   = player.shadowRoot.querySelector( '[data-box-id="8"]' ) as HTMLSelectElement;

        // Assert
        expect( sheetText ).toContain( avifLayer );
        expect( sheetText ).toContain( '-webkit-mask-image:url("data:image/svg+xml;base64,' );
        expect( sheetText ).toContain( '-webkit-mask-composite:xor;mask-composite:exclude' );
        expect( sheetText ).not.toContain( 'placeholder-color:' );
        expect( sheetText ).toContain( '::placeholder{color:rgb(148, 163, 184)}' );
        expect( clipXEl.style.overflowX ).toBe( 'clip' );
        expect( clipXEl.style.overflowY ).toBe( 'visible' );
        expect( dropEl?.textContent ).toBe( 'Visible Dropdown' );
        expect( progEl.tagName.toLowerCase()).toBe( 'progress' );
        expect( progEl.getAttribute( 'value' )).toBe( '40' );
        expect( progEl.getAttribute( 'max' )).toBe( '100' );
        expect( meterEl.tagName.toLowerCase()).toBe( 'meter' );
        expect( meterEl.getAttribute( 'low' )).toBe( '3' );
        expect( meterEl.getAttribute( 'optimum' )).toBe( '9' );
        expect( hrEl.tagName.toLowerCase()).toBe( 'hr' );
        expect( selectEl.multiple ).toBe( true );
        expect( selectEl.size ).toBe( 3 );
        expect( Array.from( selectEl.options ).map(( o ) => [ o.text, o.selected ])).toEqual([
            [ 'Red', true ],
            [ 'Green', false ],
            [ 'Blue', true ]
        ]);
    });

    it( 'rewrites img src, CSS background-image/mask-image/image-set, and @font-face src via assetUrlResolver while preserving data: URLs and blocking unsafe resolver outputs', async () =>
    {
        // Arrange
        const host = document.createElement( 'div' );
        document.body.appendChild( host );
        mockElementLayout( host, { width : 800, height : 600 });

        const inlinePng   = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
        const inlineFont  = 'data:font/woff2;base64,AAAA';
        const seenInputs  : string[] = [];
        const assetMap    : Record<string, string> =
        {
            'https://origin.example.com/img/hero.webp'       : 'https://cache.example.com/assets/proj/hero-hash',
            'https://origin.example.com/app/logo.png'        : '/api/replay/assets/proj/logo-hash',
            'https://origin.example.com/img/bg.png'          : 'https://cache.example.com/assets/proj/bg-hash',
            'https://origin.example.com/img/bg@2x.avif'      : 'https://cache.example.com/assets/proj/bg2x-hash',
            'https://origin.example.com/img/mask.svg'        : 'https://cache.example.com/assets/proj/mask-hash',
            'https://origin.example.com/fonts/inter.woff2'   : 'https://cache.example.com/assets/proj/inter-hash',
            'https://origin.example.com/img/evil-img.png'    : 'javascript:alert(1)',
            'https://origin.example.com/img/evil-bg.png'     : 'javascript:alert(2)',
            'https://origin.example.com/img/evil-mask.png'   : 'data:text/html,<script>alert(3)</script>',
            'https://origin.example.com/fonts/evil.woff2'    : 'javascript:alert(4)'
        };

        const recording = createRecording([
            {
                type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                timestamp     : 0,
                viewportW     : 800,
                viewportH     : 600,
                scrollX       : 0,
                scrollY       : 0,
                background    : '#ffffff',
                totalDomNodes : 6,
                skippedNodes  : 0,
                fonts         :
                    '@font-face{font-family:"Inter";src:url("https://origin.example.com/fonts/inter.woff2") format("woff2")}'
                    + `@font-face{font-family:"InlineFont";src:url("${inlineFont}") format("woff2")}`
                    + '@font-face{font-family:"EvilFont";src:url("https://origin.example.com/fonts/evil.woff2") format("woff2")}',
                boxes :
                [
                    createBox({ id : 1, tag : 'img', src : 'https://origin.example.com/img/hero.webp' }),
                    createBox({ id : 2, tag : 'img', src : './logo.png' }),
                    createBox({ id : 3, tag : 'img', src : inlinePng }),
                    createBox({ id : 4, tag : 'img', src : 'https://origin.example.com/img/evil-img.png', placeholderLabel : 'Blocked Img' }),
                    createBox({ id : 5, tag : 'div', styleId : 1, text : 'Cached CSS' }),
                    createBox({ id : 6, tag : 'div', styleId : 2, text : 'Blocked CSS' })
                ]
            }
        ], {
            styles :
            {
                1 :
                {
                    bgImage   : 'image-set("https://origin.example.com/img/bg.png" 1x, url("https://origin.example.com/img/bg@2x.avif") 2x type("image/avif"))',
                    maskImage : 'url("https://origin.example.com/img/mask.svg")'
                },
                2 :
                {
                    bgImage   : 'url("https://origin.example.com/img/evil-bg.png")',
                    maskImage : 'url("https://origin.example.com/img/evil-mask.png")'
                }
            }
        });

        // Act
        const player = createPlayer( host, recording, {
            controls         : false,
            assetBaseUrl     : 'https://origin.example.com/app/page',
            assetUrlResolver : ( url ) =>
            {
                seenInputs.push( url );

                return assetMap[ url ] ?? url;
            }
        });
        activePlayers.push( player );
        await player.ready;

        const heroImgEl   = player.shadowRoot.querySelector( '[data-box-id="1"]' ) as HTMLImageElement;
        const logoImgEl   = player.shadowRoot.querySelector( '[data-box-id="2"]' ) as HTMLImageElement;
        const dataImgEl   = player.shadowRoot.querySelector( '[data-box-id="3"]' ) as HTMLImageElement;
        const evilImgEl   = player.shadowRoot.querySelector( '[data-box-id="4"]' ) as HTMLElement;
        const shadowCss   = player.shadowRoot.querySelector( 'style' )?.textContent ?? '';
        const headFontCss = Array.from( document.head.querySelectorAll( 'style[data-replay-fonts]' )).map(( s ) => s.textContent ?? '' ).join( '\n' );

        // Assert
        expect( heroImgEl.tagName.toLowerCase()).toBe( 'img' );
        expect( heroImgEl.getAttribute( 'src' )).toBe( 'https://cache.example.com/assets/proj/hero-hash' );
        expect( logoImgEl.tagName.toLowerCase()).toBe( 'img' );
        expect( logoImgEl.getAttribute( 'src' )).toContain( '/api/replay/assets/proj/logo-hash' );
        expect( logoImgEl.getAttribute( 'src' )).not.toContain( 'origin.example.com' );
        expect( dataImgEl.getAttribute( 'src' )).toBe( inlinePng );
        expect( evilImgEl.getAttribute( 'data-replay-placeholder' )).toBe( '1' );
        expect( evilImgEl.getAttribute( 'src' )).toBeNull();

        expect( shadowCss ).toContain( 'image-set(url("https://cache.example.com/assets/proj/bg-hash") 1x, url("https://cache.example.com/assets/proj/bg2x-hash") 2x type("image/avif"))' );
        expect( shadowCss ).toContain( '-webkit-mask-image:url("https://cache.example.com/assets/proj/mask-hash");mask-image:url("https://cache.example.com/assets/proj/mask-hash")' );
        expect( shadowCss ).not.toContain( 'javascript:' );
        expect( shadowCss ).not.toContain( 'evil-bg.png' );
        expect( shadowCss ).not.toContain( 'evil-mask.png' );

        expect( headFontCss ).toContain( 'src:url("https://cache.example.com/assets/proj/inter-hash") format("woff2")' );
        expect( headFontCss ).toContain( `src:url("${inlineFont}") format("woff2")` );
        expect( headFontCss ).not.toContain( 'EvilFont' );
        expect( headFontCss ).not.toContain( 'evil.woff2' );
        expect( seenInputs ).not.toContain( inlinePng );
        expect( seenInputs ).not.toContain( inlineFont );
    });

    it( 'preserves offscreen transformed and animated ancestors of visible child boxes in the stage DOM', async () =>
    {
        const host      = document.createElement( 'div' );
        document.body.appendChild( host );
        const recording = createRecording(
        [
            {
                type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                timestamp     : 0,
                viewportW     : 1024,
                viewportH     : 768,
                scrollX       : 0,
                scrollY       : 0,
                background    : '#ffffff',
                boxes         :
                [
                    createBox({ id : 1, tag : 'ul', x : 453, y : 200, w : 1162, h : 408, styleId : 1, order : 0 }),
                    createBox({ id : 2, tag : 'li', parentId : 1, x : 0, y : 0, w : 256, h : 408, styleId : 2, text : 'India', order : 1 })
                ],
                totalDomNodes : 4,
                skippedNodes  : 2
            }
        ],
        {
            styles :
            {
                1 : { transform : 'translate3d(-2200px, 0px, 0px)' },
                2 : { transform : 'translate3d(1904px, 0px, 0px)', bg : 'rgb(11, 19, 51)', color : 'rgb(255, 255, 255)' }
            }
        });

        const player = createPlayer( host, recording, { controls : false });
        activePlayers.push( player );
        await player.ready;

        const trackEl = player.shadowRoot.querySelector( '[data-box-id="1"]' ) as HTMLElement | null;
        const cardEl  = player.shadowRoot.querySelector( '[data-box-id="2"]' ) as HTMLElement | null;

        expect( trackEl ).not.toBeNull();
        expect( cardEl ).not.toBeNull();
        expect( cardEl!.parentElement ).toBe( trackEl );
    });

    it( 'emits unconditional button color inheritance in scoped styles even when rootStyle is omitted', async () =>
    {
        const host      = document.createElement( 'div' );
        document.body.appendChild( host );
        const recording = createRecording(
        [
            {
                type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                timestamp     : 0,
                viewportW     : 1024,
                viewportH     : 768,
                scrollX       : 0,
                scrollY       : 0,
                background    : '#ffffff',
                boxes         :
                [
                    createBox({ id : 1, tag : 'form', fixed : true, x : 256, y : 400, w : 512, h : 200, styleId : 1, order : 0 }),
                    createBox({ id : 2, tag : 'p', parentId : 1, x : 16, y : 16, w : 480, h : 24, styleId : 0, text : 'Cookies', order : 1 }),
                    createBox({ id : 3, tag : 'button', parentId : 1, x : 16, y : 120, w : 140, h : 44, styleId : 0, text : 'Reject', order : 2 })
                ],
                totalDomNodes : 5,
                skippedNodes  : 2
            }
        ],
        {
            styles :
            {
                1 : { bg : 'rgb(11, 19, 51)', color : 'rgb(255, 255, 255)' }
            }
        });

        const player = createPlayer( host, recording, { controls : false });
        activePlayers.push( player );
        await player.ready;

        const scopedCss = player.shadowRoot.querySelector( 'style[data-replay-scoped-styles="1"]' )?.textContent ?? '';
        const formEl    = player.shadowRoot.querySelector( '[data-box-id="1"]' ) as HTMLElement | null;
        const pEl       = player.shadowRoot.querySelector( '[data-box-id="2"]' ) as HTMLElement | null;
        const btnEl     = player.shadowRoot.querySelector( '[data-box-id="3"]' ) as HTMLElement | null;

        expect( scopedCss ).toMatch( /:where\([^)]*button,[^)]*\)\{color:inherit;/ );
        expect( formEl ).not.toBeNull();
        expect( pEl ).not.toBeNull();
        expect( btnEl ).not.toBeNull();
        expect( readShadowComputedStyle( formEl! ).color ).toBe( 'rgb(255, 255, 255)' );
        expect( readShadowComputedStyle( btnEl! ).color ).toBe( 'inherit' );
    });
});
