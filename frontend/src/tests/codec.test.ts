import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import
{
    BOX_STR_KEYS,
    DEFAULT_MAX_DECOMPRESSED_BYTES,
    KF_STR_KEYS,
    OP_NAMES,
    STYLE_PROP_KEYS,
    cloneSessionDictionaryState,
    commitSessionDictionaryState,
    compressReplayFrame,
    createReplayDecodeContext,
    createSessionDictionaryState,
    decodeReplayFrame,
    decompressReplayFrame,
    encodeReplayFrame,
    estimateCompactBoxBytes,
    estimateCompactEventBytes,
    estimateCompactStyleBytes,
    expandTransitiveStyleIds,
    ingestContiguousReplayFrame,
    isGzipBytes,
    parseReplayRecordingInput,
    readBinaryInputBytes,
    resetReplayDecodeContext
}
    from '../codec';
import type { DecompressReplayFrameOptions } from '../codec';
import
{
    DEFAULT_IDLE_SLICE_BUDGET_MS,
    DEFAULT_INPUT_PIN_COALESCE_MS,
    DEFAULT_LOOKAHEAD_WINDOW_MS,
    DEFAULT_MICRO_CHECKPOINT_DEADLINE_MS,
    DEFAULT_MICRO_CHECKPOINT_MAX_NODES,
    DEFAULT_PENDING_FLAW_SLICE_CAP_MS,
    REPLAY_CAPTURE_MODE,
    REPLAY_EVENT_OPCODE,
    REPLAY_EVENT_TYPE,
    REPLAY_FLAW_KIND,
    REPLAY_FLAW_PRIORITY,
    REPLAY_PROTOCOL_VERSION,
    REPLAY_WIRE_MODE
}
    from '../constants';
import { measureUtf8Bytes } from '../styles';
import type
{
    DecodedReplayFrame,
    ReplayAnimationEvent,
    ReplayErrorEvent,
    ReplayEvent,
    ReplayInputEvent,
    ReplayPatchEvent,
    ReplayPointerEvent,
    ReplayRecording,
    ReplayScrollEvent,
    ReplaySnapshotEvent,
    VisualBox,
    VisualStyleRecord
}
    from '../types';
import
{
    createTransportSpies,
    stubCompressionStreams
}
    from './mocks/browser-apis';

function createBaseBox( overrides: Partial<VisualBox> = {}): VisualBox
{
    return {
        id      : 1,
        tag     : 'div',
        x       : 10,
        y       : 20,
        w       : 320,
        h       : 180,
        styleId : 1,
        order   : 0,
        ...overrides
    };
}

function createFullPropStyle(): VisualStyleRecord
{
    return {
        bg                 : 'rgb(15, 23, 42)',
        bgImage            : 'linear-gradient(90deg, #0ea5e9, #6366f1)',
        border             : '1px solid rgb(51, 65, 85)',
        borderColor        : 'rgb(51, 65, 85)',
        borderTop          : '1px solid rgb(51, 65, 85)',
        borderRight        : '2px solid rgb(51, 65, 85)',
        borderBottom       : '3px solid rgb(51, 65, 85)',
        borderLeft         : '4px solid rgb(51, 65, 85)',
        radius             : '12px',
        shadow             : '0 10px 25px rgba(0, 0, 0, 0.25)',
        outline            : '2px solid transparent',
        color              : 'rgb(248, 250, 252)',
        font               : '500 14px/20px Inter, sans-serif',
        fontSize           : '14px',
        fontWeight         : '500',
        fontFamily         : 'Inter, sans-serif',
        lineHeight         : '20px',
        textAlign          : 'left',
        letterSpacing      : '0.02em',
        textDecoration     : 'underline',
        textTransform      : 'uppercase',
        padding            : '12px 16px',
        opacity            : '0.95',
        overflow           : 'hidden',
        zIndex             : '10',
        display            : 'flex',
        alignItems         : 'center',
        justifyContent     : 'space-between',
        gap                : '8px',
        objectFit          : 'cover',
        whiteSpace         : 'nowrap',
        transform          : 'translate3d(0px, 0px, 0px)',
        cursor             : 'pointer',
        fontStyle          : 'italic',
        textShadow         : '0 1px 2px rgba(0, 0, 0, 0.5)',
        textOverflow       : 'ellipsis',
        filter             : 'blur(2px)',
        backdropFilter     : 'blur(8px)',
        clipPath           : 'inset(0px round 8px)',
        mixBlendMode       : 'multiply',
        backgroundSize     : 'cover',
        backgroundPosition : 'center center',
        backgroundRepeat   : 'no-repeat',
        transformOrigin    : '0px 0px',
        bgClip             : 'text',
        textFillColor      : 'transparent',
        maskImage          : 'linear-gradient(#000, transparent)',
        maskSize           : '100% 100%',
        maskPosition       : '0% 0%',
        maskRepeat         : 'no-repeat',
        maskComposite      : 'exclude',
        flexDirection      : 'column',
        flexWrap           : 'wrap',
        justifyItems       : 'center',
        alignContent       : 'stretch',
        alignSelf          : 'flex-end',
        overflowX          : 'clip',
        overflowY          : 'visible',
        objectPosition     : '50% 25%',
        wordBreak          : 'break-word',
        overflowWrap       : 'anywhere',
        textIndent         : '12px',
        direction          : 'rtl',
        writingMode        : 'vertical-rl',
        verticalAlign      : 'middle',
        accentColor        : 'rgb(14, 165, 233)',
        colorScheme        : 'dark',
        placeholderColor   : 'rgb(148, 163, 184)'
    };
}

function createSampleDecodedFrame( overrides: Partial<DecodedReplayFrame> = {}): DecodedReplayFrame
{
    const events: ReplayEvent[] = overrides.events ?? [
        {
            type          : REPLAY_EVENT_TYPE.SNAPSHOT,
            timestamp     : 0,
            viewportW     : 1280,
            viewportH     : 720,
            scrollX       : 0,
            scrollY       : 0,
            background    : 'rgb(255, 255, 255)',
            boxes         : [ createBaseBox() ],
            totalDomNodes : 12,
            skippedNodes  : 2
        }
    ];

    return {
        version   : 3,
        createdAt : 1730000000000,
        duration  : 1500,
        styles    : {
            1 : { bg : 'rgb(15, 23, 42)', color : 'rgb(255, 255, 255)' }
        },
        events : events,
        stats  : {
            totalDomNodes  : 12,
            capturedBoxes  : 1,
            skippedNodes   : 2,
            uniqueStyles   : 1,
            eventCount     : events.length,
            errorCount     : 0,
            estimatedBytes : 0
        },
        ...overrides
    };
}

describe( 'codec module (v3 9-slot box tuple codec, loop/input tail metadata, session delta dictionary, and Web Streams gzip)', () =>
{
    let activeRestores: Array<() => void> = [];

    beforeEach(() =>
    {
        activeRestores = [];
    });

    afterEach(() =>
    {
        for( const restore of activeRestores )
        {
            restore();
        }

        activeRestores = [];
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    describe( 'protocol v3 constants, lookahead budget defaults, 7 box string keys, and 46-property style table', () =>
    {
        it( 'appends filter and shadow keyframe keys (append-only) and round-trips them through the animation wire tuple without shifting legacy mask bits', () =>
        {
            // Arrange
            const frame = createSampleDecodedFrame({
                events : [
                    {
                        type      : REPLAY_EVENT_TYPE.ANIMATION,
                        timestamp : 10,
                        targetId  : 1,
                        duration  : 400,
                        easing    : 'ease',
                        keyframes : [
                            { offset : 0, opacity : '1', color : 'rgb(0, 0, 0)', filter : 'blur(0px)', shadow : 'none' },
                            { offset : 1, opacity : '0.5', filter : 'blur(4px)', shadow : '0px 4px 8px rgba(0, 0, 0, 0.4)' }
                        ]
                    }
                ]
            });

            // Act
            const wire    = encodeReplayFrame( frame );
            const decoded = decodeReplayFrame( wire );
            const anim    = decoded.events[ 0 ] as ReplayAnimationEvent;
            const rawKfs  = wire.e[ 0 ]?.[ 5 ] as number[][];

            // Assert
            expect([ ...KF_STR_KEYS ]).toEqual([ 'opacity', 'transform', 'bg', 'color', 'filter', 'shadow' ]);
            // opacity = bit 0, color = bit 7 (unchanged), filter = bit 8, shadow = bit 9 (appended)
            expect( rawKfs[ 0 ]![ 1 ]).toBe( 1 | ( 1 << 7 ) | ( 1 << 8 ) | ( 1 << 9 ));
            expect( rawKfs[ 1 ]![ 1 ]).toBe( 1 | ( 1 << 8 ) | ( 1 << 9 ));
            expect( anim.keyframes ).toEqual(( frame.events[ 0 ] as ReplayAnimationEvent ).keyframes );
            expect( anim.keyframes[ 1 ]!.shadow ).toBe( '0px 4px 8px rgba(0, 0, 0, 0.4)' );
            expect( anim.keyframes[ 0 ]!.filter ).toBe( 'blur(0px)' );
        });

        it( 'exposes v3 protocol constants, budget defaults, 7 BOX_STR_KEYS, and all 68 VisualStyleRecord property keys', () =>
        {
            // Arrange
            const fullStyle    = createFullPropStyle();
            const expectedKeys = Object.keys( fullStyle );

            // Act
            const actualStyleKeys = [ ...STYLE_PROP_KEYS ];
            const actualBoxStrs   = [ ...BOX_STR_KEYS ];

            // Assert
            expect( REPLAY_PROTOCOL_VERSION ).toBe( 3 );
            expect( DEFAULT_LOOKAHEAD_WINDOW_MS ).toBe( 2000 );
            expect( DEFAULT_IDLE_SLICE_BUDGET_MS ).toBe( 4 );
            expect( DEFAULT_MICRO_CHECKPOINT_MAX_NODES ).toBe( 48 );
            expect( DEFAULT_MICRO_CHECKPOINT_DEADLINE_MS ).toBe( 48 );
            expect( DEFAULT_PENDING_FLAW_SLICE_CAP_MS ).toBe( 120 );
            expect( DEFAULT_INPUT_PIN_COALESCE_MS ).toBe( 1500 );
            expect( REPLAY_WIRE_MODE.CONTINUOUS ).toBe( 0 );
            expect( REPLAY_WIRE_MODE.RING_BUFFER ).toBe( 1 );
            expect( REPLAY_EVENT_OPCODE.SNAPSHOT ).toBe( 0 );
            expect( REPLAY_EVENT_OPCODE.HOVER ).toBe( 10 );
            expect( actualBoxStrs ).toEqual([
                'placeholderLabel',
                'text',
                'value',
                'placeholder',
                'inputType',
                'src',
                'svg'
            ]);
            expect( actualStyleKeys ).toHaveLength( 68 );
            expect( actualStyleKeys ).toEqual( expectedKeys );
            expect( actualStyleKeys[ 44 ]).toBe( 'bgClip' );
            expect( actualStyleKeys[ 45 ]).toBe( 'textFillColor' );
            expect( actualStyleKeys[ 46 ]).toBe( 'maskImage' );
            expect( actualStyleKeys[ 67 ]).toBe( 'placeholderColor' );
        });

        it( 'round-trips bgClip: text and transparent color at append-only style index 44 without shifting existing indices', () =>
        {
            // Arrange
            const frame = createSampleDecodedFrame({
                styles :
                {
                    1 : {
                        bgImage : 'linear-gradient(90deg, #0ea5e9, #6366f1)',
                        color   : 'transparent',
                        bgClip  : 'text'
                    }
                }
            });

            // Act
            const wire    = encodeReplayFrame( frame );
            const decoded = decodeReplayFrame( wire );
            const rawSy   = wire.sy?.[ 0 ];

            // Assert
            expect( rawSy ).toBeDefined();
            expect( rawSy ).toContain( 44 );
            expect( decoded.styles[ 1 ]).toEqual({
                bgImage : 'linear-gradient(90deg, #0ea5e9, #6366f1)',
                color   : 'transparent',
                bgClip  : 'text'
            });
        });
    });

    describe( 'lossless v3 round-trip across all 11 ReplayEvent variants, 9-slot boxes, INPUT.selector, and cyclic ANIMATION loops', () =>
    {
        it( 'round-trips all 11 event opcodes, 9-slot boxes, hoverStyleId: 0, INPUT.selector, and cyclic ANIMATION metadata across sync and gzip codecs', async () =>
        {
            // Arrange
            const richBox = createBaseBox({
                id               : 2,
                tag              : 'input',
                x                : 48.5,
                y                : 96.25,
                w                : 280,
                h                : 42,
                styleId          : 3,
                order            : 1,
                parentId         : 1,
                interactive      : true,
                clip             : true,
                scrollable       : true,
                hidden           : true,
                placeholderLabel : 'Email Field',
                hoverStyleId     : 2,
                scrollLeft       : 12,
                scrollTop        : 34,
                fixed            : true,
                text             : 'user@example.com',
                value            : '•••',
                placeholder      : 'Enter email',
                inputType        : 'email',
                checked          : true,
                disabled         : true,
                src              : 'data:image/png;base64,AAAA',
                svg              : '<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>'
            });
            const probedNoHoverBox = createBaseBox({
                id           : 4,
                tag          : 'button',
                styleId      : 2,
                order        : 2,
                hoverStyleId : 0,
                text         : 'Static CTA'
            });

            const events: ReplayEvent[] =
            [
                {
                    type            : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp       : 0,
                    viewportW       : 1440,
                    viewportH       : 900,
                    scrollX         : 0,
                    scrollY         : 100,
                    background      : 'rgb(248, 250, 252)',
                    boxes           : [ createBaseBox(), richBox, probedNoHoverBox ],
                    totalDomNodes   : 45,
                    skippedNodes    : 4,
                    preserveDormant : true,
                    removals        : [ 99, 100 ]
                },
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 25,
                    upserts   : [ createBaseBox({ id : 3, tag : 'span', styleId : 2, text : 'New' }) ],
                    moves     : [ { id : 1, x : 14, y : 22, w : 330, h : 185, order : 2, parentId : 2, fixed : false } ],
                    removals  : [ 8 ],
                    hiddenIds : [ 4 ],
                    shownIds  : [ 3 ]
                },
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 40,
                    upserts   : [],
                    moves     : [],
                    removals  : [],
                    shownIds  : [ 2 ]
                },
                {
                    type      : REPLAY_EVENT_TYPE.POINTER,
                    timestamp : 55,
                    x         : 160,
                    y         : 240
                },
                {
                    type      : REPLAY_EVENT_TYPE.CLICK,
                    timestamp : 80,
                    x         : 160,
                    y         : 240,
                    targetId  : 2,
                    selector  : 'input#email.primary'
                },
                {
                    type      : REPLAY_EVENT_TYPE.CLICK,
                    timestamp : 95,
                    x         : 12,
                    y         : 18
                },
                {
                    type      : REPLAY_EVENT_TYPE.SCROLL,
                    timestamp : 120,
                    scrollX   : 0,
                    scrollY   : 180
                },
                {
                    type      : REPLAY_EVENT_TYPE.SCROLL,
                    timestamp : 140,
                    scrollX   : 12,
                    scrollY   : 64,
                    targetId  : 2
                },
                {
                    type      : REPLAY_EVENT_TYPE.RESIZE,
                    timestamp : 200,
                    viewportW : 1024,
                    viewportH : 768
                },
                {
                    type      : REPLAY_EVENT_TYPE.INPUT,
                    timestamp : 260,
                    targetId  : 2,
                    value     : 'masked-value',
                    checked   : true,
                    selector  : 'input#email.primary'
                },
                {
                    type      : REPLAY_EVENT_TYPE.ERROR,
                    timestamp : 310,
                    source    : 'onerror',
                    message   : 'Uncaught TypeError: Cannot read properties of null',
                    stack     : 'TypeError: Cannot read properties of null\n    at app.js:42:13',
                    filename  : 'https://example.test/app.js',
                    lineno    : 42,
                    colno     : 13,
                    meta      : { component : 'CheckoutForm', retryable : false, attempt : 2 }
                },
                {
                    type      : REPLAY_EVENT_TYPE.ERROR,
                    timestamp : 320,
                    source    : 'manual',
                    message   : 'Manual telemetry warning'
                },
                {
                    type          : REPLAY_EVENT_TYPE.ANIMATION,
                    timestamp     : 360,
                    targetId      : 3,
                    duration      : 2400,
                    easing        : 'cubic-bezier(0.4, 0, 0.2, 1)',
                    truncated     : true,
                    periodMs      : 800,
                    alternate     : true,
                    phaseOffsetMs : 125,
                    keyframes     : [
                        {
                            offset    : 0,
                            opacity   : '0.4',
                            transform : 'translateY(8px)',
                            x         : 10,
                            y         : 28,
                            w         : 80,
                            h         : 24,
                            bg        : 'rgb(14, 165, 233)',
                            color     : 'rgb(255, 255, 255)'
                        },
                        {
                            offset    : 1,
                            opacity   : '1',
                            transform : 'translateY(0px)'
                        }
                    ]
                },
                {
                    type       : REPLAY_EVENT_TYPE.FLAW,
                    priority   : REPLAY_FLAW_PRIORITY.HIGH,
                    kind       : REPLAY_FLAW_KIND.REPEATED_NON_CLICKABLE,
                    timestamp  : 420,
                    x          : 300,
                    y          : 410,
                    clickCount : 4,
                    targetId   : 1,
                    selector   : 'div#app'
                },
                {
                    type       : REPLAY_EVENT_TYPE.FLAW,
                    priority   : REPLAY_FLAW_PRIORITY.LOW,
                    kind       : REPLAY_FLAW_KIND.DEAD_CONTROL,
                    timestamp  : 450,
                    x          : 160,
                    y          : 240,
                    clickCount : 1
                },
                {
                    type       : REPLAY_EVENT_TYPE.HOVER,
                    timestamp  : 500,
                    targetId   : 2,
                    hoveredIds : [ 1, 2 ]
                },
                {
                    type       : REPLAY_EVENT_TYPE.HOVER,
                    timestamp  : 540,
                    targetId   : null,
                    hoveredIds : []
                }
            ];

            const original = createSampleDecodedFrame({
                createdAt : 1730000123456,
                duration  : 2760,
                styles    : {
                    1 : createFullPropStyle(),
                    2 : { ext : 1, bg : 'rgb(30, 41, 59)', cursor : 'default' },
                    3 : { ext : [ 1, 2 ], borderColor : 'rgb(56, 189, 248)', shadow : '0 0 0 3px rgba(56,189,248,0.4)' }
                },
                rootStyle       : { fontSize : '16px', fontFamily : 'Inter, sans-serif', color : 'rgb(15, 23, 42)' },
                mode            : REPLAY_CAPTURE_MODE.RING_BUFFER,
                sessionId       : 'sess-roundtrip-v3',
                frameNumber     : 4,
                sessionOffsetMs : 1250,
                truncatedUnload : true,
                events          : events,
                stats           : {
                    totalDomNodes  : 45,
                    capturedBoxes  : 4,
                    skippedNodes   : 4,
                    uniqueStyles   : 3,
                    eventCount     : events.length,
                    errorCount     : 2,
                    estimatedBytes : 0
                }
            });

            // Act
            const wire            = encodeReplayFrame( original );
            const wireJson        = JSON.stringify( wire );
            const wireUtf8        = new TextEncoder().encode( wireJson );
            const gzBytes         = await compressReplayFrame( wire ) as Uint8Array<ArrayBuffer>;
            const decompressed    = await decompressReplayFrame( gzBytes );
            const decodedFromObj  = decodeReplayFrame( wire );
            const decodedFromJson = decodeReplayFrame( wireJson );
            const decodedFromUtf8 = decodeReplayFrame( wireUtf8 );
            const decodedFromGzip = decodeReplayFrame( decompressed );

            // Assert
            const expected: DecodedReplayFrame =
            {
                ...original,
                stats : {
                    ...original.stats,
                    estimatedBytes : measureUtf8Bytes( wireJson )
                }
            };

            const rawSnapBoxes = wire.e[ 0 ]?.[ 7 ] as unknown[][];
            expect( rawSnapBoxes[ 0 ]).toHaveLength( 9 );
            expect( wire.v ).toBe( 3 );
            expect( 'cr' in wire ).toBe( false );
            expect( 'kf' in wire ).toBe( false );
            expect( 'rv' in wire ).toBe( false );
            expect( 'bc' in wire ).toBe( false );
            expect( wire.m ).toBe( REPLAY_WIRE_MODE.RING_BUFFER );
            expect( wire.fn ).toBe( 4 );
            expect( wire.tu ).toBe( 1 );
            expect( wire.sb ).toBeUndefined();
            expect( wire.st[ 6 ]).toBe( measureUtf8Bytes( wireJson ));
            expect( decodedFromObj ).toEqual( expected );
            expect( decodedFromJson ).toEqual( expected );
            expect( decodedFromUtf8 ).toEqual( expected );
            expect( decodedFromGzip ).toEqual( expected );
        });
    });

    describe( 'tri-state booleans, hoverStyleId: 0, INPUT selector flags, and ANIMATION phaseOffsetMs: 0 omission', () =>
    {
        it( 'preserves tri-states, hoverStyleId: 0, INPUT flag combinations, and omits phaseOffsetMs: 0 while preserving non-zero phaseOffsetMs', () =>
        {
            // Arrange
            const boxUndefined = createBaseBox({ id : 1 });
            const boxFalse     = createBaseBox({ id : 2, fixed : false, checked : false, hoverStyleId : 0 });
            const boxTrue      = createBaseBox({ id : 3, fixed : true, checked : true });

            const frame = createSampleDecodedFrame({
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionOffsetMs : 0,
                events          : [
                    {
                        type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                        timestamp     : 0,
                        viewportW     : 800,
                        viewportH     : 600,
                        scrollX       : 0,
                        scrollY       : 0,
                        background    : '#fff',
                        boxes         : [ boxUndefined, boxFalse, boxTrue ],
                        totalDomNodes : 5,
                        skippedNodes  : 0
                    },
                    {
                        type      : REPLAY_EVENT_TYPE.PATCH,
                        timestamp : 10,
                        upserts   : [],
                        moves     : [
                            { id : 1, x : -1, y : -240 },
                            { id : 2, fixed : false },
                            { id : 3, order : 0, fixed : true }
                        ],
                        removals : []
                    },
                    {
                        type      : REPLAY_EVENT_TYPE.INPUT,
                        timestamp : 20,
                        targetId  : 1,
                        value     : 'plain'
                    },
                    {
                        type      : REPLAY_EVENT_TYPE.INPUT,
                        timestamp : 30,
                        targetId  : 2,
                        value     : 'off',
                        checked   : false
                    },
                    {
                        type      : REPLAY_EVENT_TYPE.INPUT,
                        timestamp : 40,
                        targetId  : 3,
                        value     : 'on',
                        checked   : true
                    },
                    {
                        type      : REPLAY_EVENT_TYPE.INPUT,
                        timestamp : 45,
                        targetId  : 1,
                        value     : 'user@example.com',
                        selector  : 'input#email'
                    },
                    {
                        type      : REPLAY_EVENT_TYPE.INPUT,
                        timestamp : 48,
                        targetId  : 3,
                        value     : 'accepted',
                        checked   : true,
                        selector  : 'input#terms'
                    },
                    {
                        type      : REPLAY_EVENT_TYPE.ANIMATION,
                        timestamp : 50,
                        targetId  : 1,
                        duration  : 120,
                        easing    : 'ease',
                        keyframes : [
                            { offset : 0, x : -1, y : 0 },
                            { offset : 1, opacity : '0' }
                        ]
                    },
                    {
                        type          : REPLAY_EVENT_TYPE.ANIMATION,
                        timestamp     : 60,
                        targetId      : 2,
                        duration      : 2000,
                        easing        : 'linear',
                        periodMs      : 650,
                        phaseOffsetMs : 0,
                        keyframes     : [
                            { offset : 0, transform : 'rotate(0deg)' },
                            { offset : 1, transform : 'rotate(360deg)' }
                        ]
                    },
                    {
                        type          : REPLAY_EVENT_TYPE.ANIMATION,
                        timestamp     : 70,
                        targetId      : 3,
                        duration      : 1800,
                        easing        : 'ease-in-out',
                        periodMs      : 900,
                        alternate     : true,
                        phaseOffsetMs : 225,
                        keyframes     : [
                            { offset : 0, opacity : '0.3' },
                            { offset : 1, opacity : '1' }
                        ]
                    }
                ]
            });

            // Act
            const wire    = encodeReplayFrame( frame );
            const decoded = decodeReplayFrame( wire );

            // Assert
            expect( 'so' in wire ).toBe( false );
            expect( JSON.stringify( wire.e )).not.toContain( 'null' );
            expect( decoded.sessionOffsetMs ).toBe( 0 );

            expect( wire.e[ 2 ]).toHaveLength( 4 );
            expect( wire.e[ 3 ]).toHaveLength( 5 );
            expect( wire.e[ 3 ]?.[ 4 ]).toBe( 1 );
            expect( wire.e[ 4 ]).toHaveLength( 5 );
            expect( wire.e[ 4 ]?.[ 4 ]).toBe( 2 );
            expect( wire.e[ 5 ]).toHaveLength( 6 );
            expect( wire.e[ 5 ]?.[ 4 ]).toBe( 4 );
            expect( wire.e[ 6 ]).toHaveLength( 6 );
            expect( wire.e[ 6 ]?.[ 4 ]).toBe( 6 );

            expect( wire.e[ 7 ]).toHaveLength( 6 );
            expect( wire.e[ 8 ]).toHaveLength( 8 );
            expect( wire.e[ 8 ]?.[ 6 ]).toBe( 2 );
            expect( wire.e[ 8 ]?.[ 7 ]).toBe( 650 );
            expect( wire.e[ 9 ]).toHaveLength( 9 );
            expect( wire.e[ 9 ]?.[ 6 ]).toBe( 14 );
            expect( wire.e[ 9 ]?.[ 7 ]).toBe( 900 );
            expect( wire.e[ 9 ]?.[ 8 ]).toBe( 225 );

            const snap = decoded.events[ 0 ] as ReplaySnapshotEvent;
            expect( snap.boxes[ 0 ]!.fixed ).toBeUndefined();
            expect( snap.boxes[ 0 ]!.checked ).toBeUndefined();
            expect( 'fixed' in snap.boxes[ 0 ]! ).toBe( false );
            expect( 'checked' in snap.boxes[ 0 ]! ).toBe( false );
            expect( 'hoverStyleId' in snap.boxes[ 0 ]! ).toBe( false );
            expect( snap.boxes[ 1 ]!.fixed ).toBe( false );
            expect( snap.boxes[ 1 ]!.checked ).toBe( false );
            expect( snap.boxes[ 1 ]!.hoverStyleId ).toBe( 0 );
            expect( snap.boxes[ 2 ]!.fixed ).toBe( true );
            expect( snap.boxes[ 2 ]!.checked ).toBe( true );

            const patch = decoded.events[ 1 ] as ReplayPatchEvent;
            expect( patch.moves[ 0 ]).toEqual({ id : 1, x : -1, y : -240 });
            expect( patch.moves[ 1 ]).toEqual({ id : 2, fixed : false });
            expect( patch.moves[ 2 ]).toEqual({ id : 3, order : 0, fixed : true });

            expect( decoded.events[ 2 ]).toEqual({ type : 'input', timestamp : 20, targetId : 1, value : 'plain' });
            expect( decoded.events[ 3 ]).toEqual({ type : 'input', timestamp : 30, targetId : 2, value : 'off', checked : false });
            expect( decoded.events[ 4 ]).toEqual({ type : 'input', timestamp : 40, targetId : 3, value : 'on', checked : true });
            expect( decoded.events[ 5 ]).toEqual({
                type      : 'input',
                timestamp : 45,
                targetId  : 1,
                value     : 'user@example.com',
                selector  : 'input#email'
            });
            expect( decoded.events[ 6 ]).toEqual({
                type      : 'input',
                timestamp : 48,
                targetId  : 3,
                value     : 'accepted',
                checked   : true,
                selector  : 'input#terms'
            });

            expect( decoded.events[ 7 ]).toEqual({
                type      : 'animation',
                timestamp : 50,
                targetId  : 1,
                duration  : 120,
                easing    : 'ease',
                keyframes : [
                    { offset : 0, x : -1, y : 0 },
                    { offset : 1, opacity : '0' }
                ]
            });

            const cyclicZeroOffset = decoded.events[ 8 ] as ReplayAnimationEvent;
            expect( cyclicZeroOffset.periodMs ).toBe( 650 );
            expect( 'phaseOffsetMs' in cyclicZeroOffset ).toBe( false );
            expect( 'alternate' in cyclicZeroOffset ).toBe( false );

            const cyclicNonZeroOffset = decoded.events[ 9 ] as ReplayAnimationEvent;
            expect( cyclicNonZeroOffset.periodMs ).toBe( 900 );
            expect( cyclicNonZeroOffset.alternate ).toBe( true );
            expect( cyclicNonZeroOffset.phaseOffsetMs ).toBe( 225 );
        });
    });

    describe( '500-event fractional timestamp and interleaved multi-target scroll quantization', () =>
    {
        it( 'maintains non-negative dt and < 1ms / < 1px bounded quantization with zero cumulative drift across 500 events', () =>
        {
            // Arrange
            const events: ReplayEvent[] =
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0.333,
                    viewportW     : 1280,
                    viewportH     : 720,
                    scrollX       : 10,
                    scrollY       : 1400,
                    background    : '#fff',
                    boxes         : [ createBaseBox({ id : 7, scrollable : true, scrollLeft : 4, scrollTop : 32 }) ],
                    totalDomNodes : 10,
                    skippedNodes  : 0
                }
            ];

            for( let i = 1; i <= 500; i++ )
            {
                const ts  = i * 16.6667 + 0.333;
                const mod = i % 3;

                if( mod === 1 )
                {
                    events.push({
                        type      : REPLAY_EVENT_TYPE.POINTER,
                        timestamp : ts,
                        x         : 100 + i * 0.73,
                        y         : 200 + i * 0.41
                    });
                }
                else if( mod === 2 )
                {
                    events.push({
                        type      : REPLAY_EVENT_TYPE.SCROLL,
                        timestamp : ts,
                        scrollX   : 10 + i * 0.15,
                        scrollY   : 1400 + i * 1.37
                    });
                }
                else
                {
                    events.push({
                        type      : REPLAY_EVENT_TYPE.SCROLL,
                        timestamp : ts,
                        scrollX   : 4 + i * 0.25,
                        scrollY   : 32 + i * 0.62,
                        targetId  : 7
                    });
                }
            }

            const frame = createSampleDecodedFrame({
                duration : 8400,
                events   : events
            });

            // Act
            const wire    = encodeReplayFrame( frame );
            const decoded = decodeReplayFrame( wire );

            // Assert
            expect( wire.e ).toHaveLength( 501 );

            const firstWindowScrollTuple    = wire.e[ 2 ]!;
            const firstContainerScrollTuple = wire.e[ 3 ]!;
            expect( Math.abs( firstWindowScrollTuple[ 3 ] as number )).toBeLessThan( 10 );
            expect( Math.abs( firstContainerScrollTuple[ 3 ] as number )).toBeLessThan( 10 );

            for( let i = 0; i < wire.e.length; i++ )
            {
                const dt = wire.e[ i ]![ 1 ] as number;
                expect( Number.isInteger( dt )).toBe( true );
                expect( dt ).toBeGreaterThanOrEqual( 0 );

                const origEv = events[ i ]!;
                const decEv  = decoded.events[ i ]!;
                expect( Math.abs( decEv.timestamp - origEv.timestamp )).toBeLessThan( 1 );

                if( origEv.type === 'pointer' && decEv.type === 'pointer' )
                {
                    expect( Math.abs(( decEv as ReplayPointerEvent ).x - origEv.x )).toBeLessThan( 1 );
                    expect( Math.abs(( decEv as ReplayPointerEvent ).y - origEv.y )).toBeLessThan( 1 );
                }
                else if( origEv.type === 'scroll' && decEv.type === 'scroll' )
                {
                    expect( Math.abs(( decEv as ReplayScrollEvent ).scrollX - origEv.scrollX )).toBeLessThan( 1 );
                    expect( Math.abs(( decEv as ReplayScrollEvent ).scrollY - origEv.scrollY )).toBeLessThan( 1 );
                    expect(( decEv as ReplayScrollEvent ).targetId ).toBe( origEv.targetId );
                }
            }
        });
    });

    describe( 'append-only SessionDictionaryState, ReplayDecodeContext, multi-frame INPUT.selector reuse, and out-of-order ingestion', () =>
    {
        it( 'reuses interned INPUT.selector strings across frames without duplicates and emits delta-only sb entries on Frame 3', () =>
        {
            // Arrange
            const sharedStyles: Record<number, VisualStyleRecord> =
            {
                1 : { fontFamily : 'Inter, sans-serif', color : 'rgb(15, 23, 42)' },
                2 : { ext : 1, bg : 'rgb(255, 255, 255)', padding : '16px' }
            };
            const sharedRootStyle: VisualStyleRecord = { fontSize : '16px' };

            const decoded1 = createSampleDecodedFrame({
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-v3-delta',
                frameNumber     : 1,
                sessionOffsetMs : 0,
                styles          : sharedStyles,
                rootStyle       : sharedRootStyle,
                events          : [
                    {
                        type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                        timestamp     : 0,
                        viewportW     : 1280,
                        viewportH     : 720,
                        scrollX       : 0,
                        scrollY       : 0,
                        background    : 'rgb(248, 250, 252)',
                        boxes         : [ createBaseBox({ id : 1, styleId : 2, text : 'Welcome' }) ],
                        totalDomNodes : 8,
                        skippedNodes  : 0
                    },
                    {
                        type      : REPLAY_EVENT_TYPE.INPUT,
                        timestamp : 80,
                        targetId  : 1,
                        value     : '•••',
                        selector  : 'input#checkout-email'
                    }
                ]
            });

            const decoded2 = createSampleDecodedFrame({
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-v3-delta',
                frameNumber     : 2,
                sessionOffsetMs : 1000,
                styles          : sharedStyles,
                rootStyle       : sharedRootStyle,
                events          : [
                    { type : REPLAY_EVENT_TYPE.POINTER, timestamp : 120, x : 200, y : 150 },
                    {
                        type      : REPLAY_EVENT_TYPE.INPUT,
                        timestamp : 240,
                        targetId  : 1,
                        value     : '•••',
                        selector  : 'input#checkout-email'
                    }
                ]
            });

            const expandedStyles: Record<number, VisualStyleRecord> =
            {
                ...sharedStyles,
                3 : { ext : 2, bg : 'rgb(14, 165, 233)', color : 'rgb(255, 255, 255)' }
            };
            const decoded3 = createSampleDecodedFrame({
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-v3-delta',
                frameNumber     : 3,
                sessionOffsetMs : 2000,
                styles          : expandedStyles,
                rootStyle       : { fontSize : '18px' },
                events          : [
                    {
                        type      : REPLAY_EVENT_TYPE.PATCH,
                        timestamp : 50,
                        upserts   : [ createBaseBox({ id : 2, tag : 'button', styleId : 3, hoverStyleId : 0, text : 'Upgrade' }) ],
                        moves     : [],
                        removals  : []
                    },
                    {
                        type      : REPLAY_EVENT_TYPE.INPUT,
                        timestamp : 90,
                        targetId  : 2,
                        value     : 'SAVE20',
                        selector  : 'input#coupon-code'
                    }
                ]
            });

            const sessionDict = createSessionDictionaryState();
            const decodeCtx   = createReplayDecodeContext();

            // Act
            const wire1             = encodeReplayFrame( decoded1, sessionDict );
            const frame1StringCount = sessionDict.nextStringId;
            const wire2             = encodeReplayFrame( decoded2, sessionDict );
            const wire3             = encodeReplayFrame( decoded3, sessionDict );

            const out1 = decodeReplayFrame( wire1, decodeCtx );
            const out2 = decodeReplayFrame( wire2, decodeCtx );
            const out3 = decodeReplayFrame( wire3, decodeCtx );

            // Assert
            expect( 'emittedCssRuleIds' in sessionDict ).toBe( false );
            expect( 'emittedKeyframeNames' in sessionDict ).toBe( false );
            expect( 'emittedRootVars' in sessionDict ).toBe( false );
            expect( 'cssRules' in decodeCtx ).toBe( false );
            expect( 'keyframesCss' in decodeCtx ).toBe( false );
            expect( 'rootVars' in decodeCtx ).toBe( false );

            expect( wire1.sb ).toBeUndefined();
            expect( wire1.s?.length ).toBe( frame1StringCount );
            expect( wire1.sy?.map(( s ) => s[ 0 ]).sort()).toEqual([ 1, 2 ]);

            expect( wire2.s ).toBeUndefined();
            expect( wire2.sb ).toBeUndefined();
            expect( wire2.sy ).toBeUndefined();
            expect( wire2.rs ).toBeUndefined();

            expect( wire3.sb ).toBe( frame1StringCount );
            expect( wire3.s ).toContain( 'input#coupon-code' );
            expect( wire3.s ).not.toContain( 'input#checkout-email' );
            expect( wire3.sy ).toHaveLength( 1 );
            expect( wire3.sy?.[ 0 ]?.[ 0 ]).toBe( 3 );
            expect( wire3.rs ).toBeDefined();

            expect( out1.styles ).toEqual( sharedStyles );
            expect(( out2.events[ 1 ] as ReplayInputEvent ).selector ).toBe( 'input#checkout-email' );
            expect( out2.events ).toEqual( decoded2.events );
            expect( out2.styles ).toEqual( sharedStyles );
            expect( out3.styles ).toEqual( expandedStyles );
            expect( out3.rootStyle ).toEqual( decoded3.rootStyle );
            expect( out3.events ).toEqual( decoded3.events );
        });

        it( 'supports trial cloning and commitSessionDictionaryState with excludedStyleIds for stripped unload styles', () =>
        {
            // Arrange
            const liveDict = createSessionDictionaryState();
            const styles: Record<number, VisualStyleRecord> =
            {
                1 : { bg : '#fff' },
                2 : { bg : '#eee', cursor : 'pointer' }
            };
            const frame1 = createSampleDecodedFrame({
                mode        : REPLAY_CAPTURE_MODE.CONTINUOUS,
                frameNumber : 1,
                styles      : styles,
                events      : [
                    {
                        type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                        timestamp     : 0,
                        viewportW     : 800,
                        viewportH     : 600,
                        scrollX       : 0,
                        scrollY       : 0,
                        background    : '#fff',
                        boxes         : [ createBaseBox({ id : 1, styleId : 1, hoverStyleId : 2 }) ],
                        totalDomNodes : 3,
                        skippedNodes  : 0
                    }
                ]
            });

            const trialDict = cloneSessionDictionaryState( liveDict );
            encodeReplayFrame( frame1, trialDict );

            // Act
            expect( liveDict.nextStringId ).toBe( 0 );
            commitSessionDictionaryState( liveDict, trialDict, new Set([ 2 ]));

            const frame2 = createSampleDecodedFrame({
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                frameNumber     : 2,
                sessionOffsetMs : 500,
                styles          : styles,
                events          : [
                    {
                        type      : REPLAY_EVENT_TYPE.PATCH,
                        timestamp : 10,
                        upserts   : [ createBaseBox({ id : 1, styleId : 1, hoverStyleId : 2 }) ],
                        moves     : [],
                        removals  : []
                    }
                ]
            });
            const wire2 = encodeReplayFrame( frame2, liveDict );

            // Assert
            expect( liveDict.emittedStyleIds.has( 1 )).toBe( true );
            expect( wire2.sy ).toHaveLength( 1 );
            expect( wire2.sy?.[ 0 ]?.[ 0 ]).toBe( 2 );
        });

        it( 'reorders out-of-order frames, deduplicates retries, handles session resets, and bounds pending buffer in ingestContiguousReplayFrame', () =>
        {
            // Arrange
            const dict = createSessionDictionaryState();
            const f1 = encodeReplayFrame( createSampleDecodedFrame({
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-order-1',
                frameNumber     : 1,
                sessionOffsetMs : 0
            }), dict );
            const f2 = encodeReplayFrame( createSampleDecodedFrame({
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-order-1',
                frameNumber     : 2,
                sessionOffsetMs : 1000,
                events          : [ { type : REPLAY_EVENT_TYPE.POINTER, timestamp : 50, x : 40, y : 60 } ]
            }), dict );
            const f3 = encodeReplayFrame( createSampleDecodedFrame({
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-order-1',
                frameNumber     : 3,
                sessionOffsetMs : 2000,
                styles          : { 1 : { bg : 'rgb(15, 23, 42)', color : 'rgb(255, 255, 255)' }, 2 : { bg : 'rgb(220, 38, 38)' } },
                events          : [
                    {
                        type      : REPLAY_EVENT_TYPE.PATCH,
                        timestamp : 80,
                        upserts   : [ createBaseBox({ id : 9, styleId : 2, text : 'Frame3' }) ],
                        moves     : [],
                        removals  : []
                    }
                ]
            }), dict );

            const standaloneClip = encodeReplayFrame( createSampleDecodedFrame({
                mode            : REPLAY_CAPTURE_MODE.RING_BUFFER,
                sessionId       : 'sess-order-1',
                frameNumber     : 4,
                sessionOffsetMs : 2500
            }));
            const unnumberedFrame = encodeReplayFrame( createSampleDecodedFrame());
            const nextSessionF1   = encodeReplayFrame( createSampleDecodedFrame({
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-order-2',
                frameNumber     : 1,
                sessionOffsetMs : 0
            }));

            const ctx = createReplayDecodeContext();

            // Act
            const resEarly2   = ingestContiguousReplayFrame( f2, ctx );
            const resEarly3   = ingestContiguousReplayFrame( f3, ctx );
            const resDupPend2 = ingestContiguousReplayFrame( f2, ctx );
            const resDrain123 = ingestContiguousReplayFrame( f1, ctx );
            const resLateDup1 = ingestContiguousReplayFrame( f1, ctx );
            const resClip4    = ingestContiguousReplayFrame( standaloneClip, ctx );
            const resNoFn     = ingestContiguousReplayFrame( unnumberedFrame, ctx );
            const resNewSess  = ingestContiguousReplayFrame( nextSessionF1, ctx );

            // Assert
            expect( resEarly2 ).toEqual([]);
            expect( resEarly3 ).toEqual([]);
            expect( resDupPend2 ).toEqual([]);
            expect( resDrain123.map(( d ) => d.frameNumber )).toEqual([ 1, 2, 3 ]);
            expect( resLateDup1 ).toEqual([]);
            expect( resClip4 ).toHaveLength( 1 );
            expect( resClip4[ 0 ]?.frameNumber ).toBe( 4 );
            expect( resNoFn ).toHaveLength( 1 );
            expect( resNewSess ).toHaveLength( 1 );
            expect( ctx.sessionId ).toBe( 'sess-order-2' );
            expect( ctx.nextExpectedFrameNumber ).toBe( 2 );

            resetReplayDecodeContext( ctx );
            ingestContiguousReplayFrame({ ...f2, sid : 'sess-cap', fn : 2 }, ctx, 1 );
            expect(() => ingestContiguousReplayFrame({ ...f3, sid : 'sess-cap', fn : 3 }, ctx, 1 )).toThrow( /reorder/i );
        });
    });

    describe( 'legacy v1/v2, 8-slot box, invalid INPUT/ANIMATION flags, and malformed payload rejection', () =>
    {
        it( 'throws descriptive expected v: 3 errors for v1/v2 payloads and rejects 8-slot boxes, bad INPUT/ANIMATION flags, cyclic ext, and missing ReplayDecodeContext', async () =>
        {
            // Arrange
            const legacyV1Obj  = JSON.stringify({ version : 1, createdAt : 1, duration : 1, styles : {}, events : [], stats : {} });
            const legacyV1Wire = JSON.stringify({ v : 1, ts : 1, d : 1, st : [ 0, 0, 0, 0, 0, 0, 0 ], e : [] });
            const legacyV2Wire = JSON.stringify({ v : 2, ts : 1, d : 1, st : [ 0, 0, 0, 0, 0, 0, 0 ], e : [] });
            const legacyV2Gzip = await compressReplayFrame( legacyV2Wire );

            const validBase = encodeReplayFrame( createSampleDecodedFrame());

            const badPropIdFrame: ReplayRecording =
            {
                ...validBase,
                s  : [ 'red' ],
                sy : [ [ 1, 0, 99, 0 ] ],
                e  : []
            };

            const outOfBoundsStrFrame: ReplayRecording =
            {
                ...validBase,
                s  : [ 'only-one' ],
                sy : [ [ 1, 0, 0, 5 ] ],
                e  : []
            };

            const cyclicTwoNodeFrame: ReplayRecording =
            {
                ...validBase,
                sy : [ [ 1, 2 ], [ 2, 1 ] ],
                e  : []
            };

            const cyclicMultiBaseFrame: ReplayRecording =
            {
                ...validBase,
                sy : [ [ 1, [ 2, 3 ] ], [ 2, 0 ], [ 3, 1 ] ],
                e  : []
            };

            const unknownOpcodeFrame: ReplayRecording =
            {
                ...validBase,
                e : [ [ 99, 0 ] ]
            };

            const truncated8SlotBoxFrame: ReplayRecording =
            {
                ...validBase,
                s  : [ 'div', '#fff' ],
                sy : [],
                e  : [ [ 0, 0, 800, 600, 0, 0, 1, [ [ 1, 0, 10, 20, 320, 180, 1, 0 ] ], 1, 0 ] ]
            };

            const badInputUnknownBitFrame: ReplayRecording =
            {
                ...validBase,
                s  : [ 'val' ],
                sy : [],
                e  : [ [ REPLAY_EVENT_OPCODE.INPUT, 10, 1, 0, 8 ] ]
            };

            const badInputTriState3Frame: ReplayRecording =
            {
                ...validBase,
                s  : [ 'val' ],
                sy : [],
                e  : [ [ REPLAY_EVENT_OPCODE.INPUT, 10, 1, 0, 3 ] ]
            };

            const truncatedInputSelectorFrame: ReplayRecording =
            {
                ...validBase,
                s  : [ 'val' ],
                sy : [],
                e  : [ [ REPLAY_EVENT_OPCODE.INPUT, 10, 1, 0, 4 ] ]
            };

            const badAnimZeroPeriodFrame: ReplayRecording =
            {
                ...validBase,
                s  : [ 'linear' ],
                sy : [],
                e  : [ [ REPLAY_EVENT_OPCODE.ANIMATION, 10, 1, 1000, 0, [ [ 0, 0 ], [ 1, 0 ] ], 2, 0 ] ]
            };

            const badAnimNegPeriodFrame: ReplayRecording =
            {
                ...validBase,
                s  : [ 'linear' ],
                sy : [],
                e  : [ [ REPLAY_EVENT_OPCODE.ANIMATION, 10, 1, 1000, 0, [ [ 0, 0 ], [ 1, 0 ] ], 2, -250 ] ]
            };

            const badAnimNaNPeriodFrame: ReplayRecording =
            {
                ...validBase,
                s  : [ 'linear' ],
                sy : [],
                e  : [ [ REPLAY_EVENT_OPCODE.ANIMATION, 10, 1, 1000, 0, [ [ 0, 0 ], [ 1, 0 ] ], 2, Number.NaN ] ]
            };

            const badAnimInfPeriodFrame: ReplayRecording =
            {
                ...validBase,
                s  : [ 'linear' ],
                sy : [],
                e  : [ [ REPLAY_EVENT_OPCODE.ANIMATION, 10, 1, 1000, 0, [ [ 0, 0 ], [ 1, 0 ] ], 2, Number.POSITIVE_INFINITY ] ]
            };

            const badAnimNegPhaseFrame: ReplayRecording =
            {
                ...validBase,
                s  : [ 'linear' ],
                sy : [],
                e  : [ [ REPLAY_EVENT_OPCODE.ANIMATION, 10, 1, 1000, 0, [ [ 0, 0 ], [ 1, 0 ] ], 10, 500, -10 ] ]
            };

            const badAnimAltWithoutCyclicFrame: ReplayRecording =
            {
                ...validBase,
                s  : [ 'linear' ],
                sy : [],
                e  : [ [ REPLAY_EVENT_OPCODE.ANIMATION, 10, 1, 1000, 0, [ [ 0, 0 ], [ 1, 0 ] ], 4 ] ]
            };

            const badAnimPhaseWithoutCyclicFrame: ReplayRecording =
            {
                ...validBase,
                s  : [ 'linear' ],
                sy : [],
                e  : [ [ REPLAY_EVENT_OPCODE.ANIMATION, 10, 1, 1000, 0, [ [ 0, 0 ], [ 1, 0 ] ], 8, 120 ] ]
            };

            const badAnimUnknownFlagsFrame: ReplayRecording =
            {
                ...validBase,
                s  : [ 'linear' ],
                sy : [],
                e  : [ [ REPLAY_EVENT_OPCODE.ANIMATION, 10, 1, 1000, 0, [ [ 0, 0 ], [ 1, 0 ] ], 16 ] ]
            };

            const sessionDict = createSessionDictionaryState();
            encodeReplayFrame( createSampleDecodedFrame({
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                frameNumber     : 1,
                sessionOffsetMs : 0
            }), sessionDict );
            const deltaWithSb = encodeReplayFrame( createSampleDecodedFrame({
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                frameNumber     : 2,
                sessionOffsetMs : 500,
                events          : [
                    {
                        type      : REPLAY_EVENT_TYPE.PATCH,
                        timestamp : 20,
                        upserts   : [ createBaseBox({ id : 2, styleId : 1, text : 'fresh-str' }) ],
                        moves     : [],
                        removals  : []
                    }
                ]
            }), sessionDict );

            const deltaMissingStyleOnly: ReplayRecording =
            {
                v  : 3,
                ts : 1730000000000,
                d  : 100,
                fn : 2,
                m  : 0,
                st : [ 1, 1, 0, 1, 1, 0, 120 ],
                s  : [ 'div' ],
                e  : [ [ 1, 0, [ [ 1, 0, 0, 0, 10, 10, 1, 0, 0 ] ], [], [] ] ]
            };

            const deltaPureMotion: ReplayRecording =
            {
                v  : 3,
                ts : 1730000000000,
                d  : 100,
                fn : 2,
                m  : 0,
                st : [ 1, 1, 0, 1, 1, 0, 60 ],
                e  : [ [ 2, 16, 5, 5 ] ]
            };

            // Act & Assert
            expect( expandTransitiveStyleIds({ 1 : { ext : 2 }, 2 : { ext : 1 } }, [ 1 ])).toEqual( new Set([ 1, 2 ]));
            expect(() => parseReplayRecordingInput( '[]' )).toThrow( /expected object with v: 3/ );
            expect(() => parseReplayRecordingInput( legacyV1Obj )).toThrow( /expected v: 3/ );
            expect(() => parseReplayRecordingInput( legacyV1Wire )).toThrow( /expected v: 3/ );
            expect(() => decodeReplayFrame( legacyV2Wire )).toThrow( /expected v: 3/ );
            await expect( decompressReplayFrame( legacyV2Gzip )).rejects.toThrow( /expected v: 3/ );

            expect(() => decodeReplayFrame({ ...validBase, st : [ 1, 2, 3 ] as unknown as ReplayRecording['st'] })).toThrow( /stats|st/i );
            expect(() => decodeReplayFrame( badPropIdFrame )).toThrow( /99|property/i );
            expect(() => decodeReplayFrame( outOfBoundsStrFrame )).toThrow( /string/i );
            expect(() => decodeReplayFrame( cyclicTwoNodeFrame )).toThrow( /cycl/i );
            expect(() => decodeReplayFrame( cyclicMultiBaseFrame )).toThrow( /cycl/i );
            expect(() => decodeReplayFrame( unknownOpcodeFrame )).toThrow( /opcode/i );
            expect(() => decodeReplayFrame( truncated8SlotBoxFrame )).toThrow( /Truncated box tuple/ );

            expect(() => decodeReplayFrame( badInputUnknownBitFrame )).toThrow( /input flags/i );
            expect(() => decodeReplayFrame( badInputTriState3Frame )).toThrow( /tri-state/i );
            expect(() => decodeReplayFrame( truncatedInputSelectorFrame )).toThrow( /Truncated input tuple/ );

            expect(() => decodeReplayFrame( badAnimZeroPeriodFrame )).toThrow( /periodMs/i );
            expect(() => decodeReplayFrame( badAnimNegPeriodFrame )).toThrow( /periodMs/i );
            expect(() => decodeReplayFrame( badAnimNaNPeriodFrame )).toThrow( /finite/i );
            expect(() => decodeReplayFrame( badAnimInfPeriodFrame )).toThrow( /finite/i );
            expect(() => decodeReplayFrame( badAnimNegPhaseFrame )).toThrow( /phaseOffsetMs/i );
            expect(() => decodeReplayFrame( badAnimAltWithoutCyclicFrame )).toThrow( /cyclic|periodMs/i );
            expect(() => decodeReplayFrame( badAnimPhaseWithoutCyclicFrame )).toThrow( /cyclic|periodMs/i );
            expect(() => decodeReplayFrame( badAnimUnknownFlagsFrame )).toThrow( /animation flags/i );

            expect(() => encodeReplayFrame( createSampleDecodedFrame({
                events : [
                    {
                        type      : REPLAY_EVENT_TYPE.ANIMATION,
                        timestamp : 0,
                        targetId  : 1,
                        duration  : 1000,
                        easing    : 'linear',
                        periodMs  : 0,
                        keyframes : [ { offset : 0 }, { offset : 1 } ]
                    }
                ]
            }))).toThrow( /periodMs/i );

            expect(() => decodeReplayFrame( deltaWithSb )).toThrow( /dictionary|stringBase|ReplayDecodeContext/i );
            expect(() => decodeReplayFrame( deltaMissingStyleOnly )).toThrow( /style|dictionary|ReplayDecodeContext/i );
            expect(() => decodeReplayFrame( deltaPureMotion )).toThrow( /dictionary|ReplayDecodeContext/i );
        });
    });

    describe( 'Web Streams gzip compression, decompression, binary transport spies, and fallbacks (AE4)', () =>
    {
        it( 'compresses to gzip magic bytes (0x1f 0x8b) and decompresses Uint8Array, ArrayBuffer, jsdom Blob, and raw UTF-8 inputs', async () =>
        {
            // Arrange
            const decoded = createSampleDecodedFrame({
                styles : { 1 : createFullPropStyle() }
            });
            const wire     = encodeReplayFrame( decoded );
            const wireJson = JSON.stringify( wire );
            const rawUtf8  = new TextEncoder().encode( wireJson );

            // Act
            const gzBytes         = await compressReplayFrame( wire ) as Uint8Array<ArrayBuffer>;
            const gzCopyBuffer    = gzBytes.slice().buffer;
            const nativeJsdomBlob = new Blob([ gzBytes ], { type : 'application/gzip' });
            const fromNativeBlob  = await decompressReplayFrame( nativeJsdomBlob );
            const spies           = createTransportSpies();
            activeRestores.push( spies.restore );
            const gzBlob          = new Blob([ gzBytes ], { type : 'application/gzip' });
            const rawJsonBlob     = new Blob([ wireJson ], { type : 'application/json' });

            await fetch( 'https://ingest.example/replay', {
                method  : 'POST',
                headers : { 'Content-Type' : 'application/gzip' },
                body    : gzBytes
            });
            navigator.sendBeacon( 'https://ingest.example/beacon', gzBlob );

            const fromUint8       = await decompressReplayFrame( gzBytes );
            const fromArrayBuffer = await decompressReplayFrame( gzCopyBuffer );
            const fromGzipBlob    = await decompressReplayFrame( gzBlob );
            const fromRawUint8    = await decompressReplayFrame( rawUtf8 );
            const fromRawBlob     = await decompressReplayFrame( rawJsonBlob );
            const readBlobBytes   = await readBinaryInputBytes( gzBlob );

            // Assert
            expect( isGzipBytes( gzBytes )).toBe( true );
            expect( gzBytes[ 0 ]).toBe( 0x1f );
            expect( gzBytes[ 1 ]).toBe( 0x8b );
            expect( isGzipBytes( rawUtf8 )).toBe( false );
            expect( readBlobBytes ).toEqual( gzBytes );

            expect( fromNativeBlob ).toEqual( wire );
            expect( fromUint8 ).toEqual( wire );
            expect( fromArrayBuffer ).toEqual( wire );
            expect( fromGzipBlob ).toEqual( wire );
            expect( fromRawUint8 ).toEqual( wire );
            expect( fromRawBlob ).toEqual( wire );

            expect( spies.fetchCalls ).toHaveLength( 1 );
            expect( spies.fetchCalls[ 0 ]!.bodyBytes ).toEqual( gzBytes );
            expect( spies.beaconCalls ).toHaveLength( 1 );
            expect( spies.beaconCalls[ 0 ]!.bodyBytes ).toEqual( gzBytes );
            expect( spies.beaconCalls[ 0 ]!.byteLength ).toBe( gzBytes.byteLength );
        });

        it( 'throws descriptive errors when CompressionStream or DecompressionStream is unavailable and supports delayed stream stubs', async () =>
        {
            // Arrange
            vi.useFakeTimers();
            const wire    = encodeReplayFrame( createSampleDecodedFrame());
            const rawUtf8 = new TextEncoder().encode( JSON.stringify( wire ));

            const restoreDelay = stubCompressionStreams({ delayMs : 40 });
            activeRestores.push( restoreDelay );

            // Act
            const delayedPromise = compressReplayFrame( wire );
            await vi.advanceTimersByTimeAsync( 40 );
            const gzBytes = await delayedPromise;
            restoreDelay();

            const restoreUnavailable = stubCompressionStreams({
                compressUnavailable   : true,
                decompressUnavailable : true
            });
            activeRestores.push( restoreUnavailable );

            // Assert
            await expect( compressReplayFrame( wire )).rejects.toThrow( /CompressionStream/i );
            await expect( decompressReplayFrame( gzBytes )).rejects.toThrow( /DecompressionStream/i );
            await expect( decompressReplayFrame( rawUtf8 )).resolves.toEqual( wire );
        });
    });

    describe( 'exact fixed-point st[6] byte length and O(1) incremental byte estimators', () =>
    {
        it( 'computes st[6] === measureUtf8Bytes(JSON.stringify(frame)) identically across digit-length boundaries', () =>
        {
            // Arrange
            const frames: ReplayRecording[] = [];

            // Act
            for( let len = 1; len <= 40; len++ )
            {
                const paddedText = 'x'.repeat( len );
                const decoded = createSampleDecodedFrame({
                    styles : {},
                    events : [
                        {
                            type      : REPLAY_EVENT_TYPE.ERROR,
                            timestamp : 0,
                            source    : 'manual',
                            message   : paddedText
                        }
                    ]
                });
                frames.push( encodeReplayFrame( decoded ));
            }

            // Assert
            for( const frame of frames )
            {
                expect( frame.st[ 6 ]).toBe( measureUtf8Bytes( JSON.stringify( frame )));
            }
        });

        it( 'estimates 9-slot box, style, INPUT.selector, and cyclic ANIMATION bytes within tight tolerance without calling JSON.stringify', () =>
        {
            // Arrange
            const minimalBox = createBaseBox();
            const richBox    = createBaseBox({
                id           : 2,
                tag          : 'button',
                parentId     : 1,
                hoverStyleId : 0,
                text         : 'Submit Order',
                src          : 'https://cdn.example/logo.png'
            });
            const style = createFullPropStyle();
            const inputPlain: ReplayInputEvent =
            {
                type      : 'input',
                timestamp : 50,
                targetId  : 1,
                value     : 'abc'
            };
            const inputWithSelector: ReplayInputEvent =
            {
                type      : 'input',
                timestamp : 50,
                targetId  : 1,
                value     : '•••',
                checked   : true,
                selector  : 'input#checkout-email.primary'
            };
            const animCyclicNoOffset: ReplayAnimationEvent =
            {
                type      : 'animation',
                timestamp : 90,
                targetId  : 1,
                duration  : 2400,
                easing    : 'linear',
                periodMs  : 800,
                keyframes : [
                    { offset : 0, transform : 'rotate(0deg)' },
                    { offset : 1, transform : 'rotate(360deg)' }
                ]
            };
            const animCyclicZeroOffset: ReplayAnimationEvent =
            {
                ...animCyclicNoOffset,
                phaseOffsetMs : 0
            };
            const animCyclicWithOffset: ReplayAnimationEvent =
            {
                ...animCyclicZeroOffset,
                alternate     : true,
                phaseOffsetMs : 150,
                truncated     : true
            };

            const baseEmptyBytes = encodeReplayFrame( createSampleDecodedFrame({ styles : {}, events : [] })).st[ 6 ];
            const actualInputPlainDelta = encodeReplayFrame(
                createSampleDecodedFrame({ styles : {}, events : [ inputPlain ] })
            ).st[ 6 ] - baseEmptyBytes;
            const actualInputSelDelta = encodeReplayFrame(
                createSampleDecodedFrame({ styles : {}, events : [ inputWithSelector ] })
            ).st[ 6 ] - baseEmptyBytes;
            const actualAnimZeroDelta = encodeReplayFrame(
                createSampleDecodedFrame({ styles : {}, events : [ animCyclicZeroOffset ] })
            ).st[ 6 ] - baseEmptyBytes;
            const actualAnimFullDelta = encodeReplayFrame(
                createSampleDecodedFrame({ styles : {}, events : [ animCyclicWithOffset ] })
            ).st[ 6 ] - baseEmptyBytes;

            const baseSnapEmptyBoxesBytes = encodeReplayFrame( createSampleDecodedFrame({
                styles : {},
                events : [
                    {
                        type          : 'snapshot',
                        timestamp     : 0,
                        viewportW     : 800,
                        viewportH     : 600,
                        scrollX       : 0,
                        scrollY       : 0,
                        background    : '#fff',
                        boxes         : [],
                        totalDomNodes : 1,
                        skippedNodes  : 0
                    }
                ]
            })).st[ 6 ];
            const actualMinBoxDelta = encodeReplayFrame( createSampleDecodedFrame({
                styles : {},
                events : [
                    {
                        type          : 'snapshot',
                        timestamp     : 0,
                        viewportW     : 800,
                        viewportH     : 600,
                        scrollX       : 0,
                        scrollY       : 0,
                        background    : '#fff',
                        boxes         : [ minimalBox ],
                        totalDomNodes : 1,
                        skippedNodes  : 0
                    }
                ]
            })).st[ 6 ] - baseSnapEmptyBoxesBytes;
            const actualRichBoxDelta = encodeReplayFrame( createSampleDecodedFrame({
                styles : {},
                events : [
                    {
                        type          : 'snapshot',
                        timestamp     : 0,
                        viewportW     : 800,
                        viewportH     : 600,
                        scrollX       : 0,
                        scrollY       : 0,
                        background    : '#fff',
                        boxes         : [ richBox ],
                        totalDomNodes : 1,
                        skippedNodes  : 0
                    }
                ]
            })).st[ 6 ] - baseSnapEmptyBoxesBytes;

            const stringifySpy = vi.spyOn( JSON, 'stringify' );

            // Act
            const minBoxEst    = estimateCompactBoxBytes( minimalBox );
            const richBoxEst   = estimateCompactBoxBytes( richBox );
            const styleBytes   = estimateCompactStyleBytes( style );
            const inputPlainEs = estimateCompactEventBytes( inputPlain );
            const inputSelEs   = estimateCompactEventBytes( inputWithSelector );
            const animZeroEs   = estimateCompactEventBytes( animCyclicZeroOffset );
            const animNoPhaseE = estimateCompactEventBytes( animCyclicNoOffset );
            const animFullEs   = estimateCompactEventBytes( animCyclicWithOffset );

            // Assert
            expect( stringifySpy ).not.toHaveBeenCalled();
            expect( styleBytes ).toBeGreaterThan( 200 );
            expect( animZeroEs ).toBe( animNoPhaseE );
            expect( animFullEs ).toBeGreaterThan( animZeroEs );
            expect( inputSelEs ).toBeGreaterThan( inputPlainEs + 25 );

            expect( Math.abs( minBoxEst - actualMinBoxDelta )).toBeLessThanOrEqual( 12 );
            expect( Math.abs( richBoxEst - actualRichBoxDelta )).toBeLessThanOrEqual( 16 );
            expect( Math.abs( inputPlainEs - actualInputPlainDelta )).toBeLessThanOrEqual( 12 );
            expect( Math.abs( inputSelEs - actualInputSelDelta )).toBeLessThanOrEqual( 12 );
            expect( Math.abs( animZeroEs - actualAnimZeroDelta )).toBeLessThanOrEqual( 16 );
            expect( Math.abs( animFullEs - actualAnimFullDelta )).toBeLessThanOrEqual( 16 );
        });
    });

    describe( 'security, atomicity, stream-lock safety, and delta performance hardening', () =>
    {
        it( 'aborts backpressured writer, cancels reader, and releases stream locks on failure (#4)', async () =>
        {
            // Arrange
            const originalDecompression = globalThis.DecompressionStream;
            const globalRecord          = globalThis as unknown as Record<string, unknown>;
            const abortSpy              = vi.fn();
            const cancelSpy             = vi.fn();
            let failMode: 'corrupt' | 'bomb' = 'corrupt';
            let capturedReadable: ReadableStream<Uint8Array> | null = null;
            let capturedWritable: WritableStream<Uint8Array> | null = null;

            class BackpressuredFailingDecompressionStream
            {
                readonly readable : ReadableStream<Uint8Array>;
                readonly writable : WritableStream<Uint8Array>;

                constructor()
                {
                    let pulledOnce = false;

                    this.readable = new ReadableStream<Uint8Array>({
                        pull( controller ): void
                        {
                            if( failMode === 'bomb' )
                            {
                                controller.enqueue( new Uint8Array( 2048 ));

                                return;
                            }

                            if( !pulledOnce )
                            {
                                pulledOnce = true;
                                controller.enqueue( new Uint8Array([ 123 ]));

                                return;
                            }

                            controller.error( new Error( 'Corrupt gzip deflate block' ));
                        },
                        cancel( reason ): void
                        {
                            cancelSpy( reason );
                        }
                    });

                    this.writable = new WritableStream<Uint8Array>(
                        {
                            write( _chunk, controller ): Promise<void>
                            {
                                return new Promise<void>(( _resolve, reject ) =>
                                {
                                    if( controller.signal.aborted )
                                    {
                                        reject( controller.signal.reason );

                                        return;
                                    }

                                    controller.signal.addEventListener( 'abort', () =>
                                    {
                                        reject( controller.signal.reason );
                                    }, { once : true });
                                });
                            },
                            abort( reason ): void
                            {
                                abortSpy( reason );
                            }
                        },
                        { highWaterMark : 0 }
                    );

                    capturedReadable = this.readable;
                    capturedWritable = this.writable;
                }
            }

            globalRecord.DecompressionStream = BackpressuredFailingDecompressionStream;
            activeRestores.push(() =>
            {
                globalRecord.DecompressionStream = originalDecompression;
            });

            const fakeGzipInput = new Uint8Array( 65536 );
            fakeGzipInput[ 0 ]  = 0x1f;
            fakeGzipInput[ 1 ]  = 0x8b;

            // Act & Assert
            await expect( decompressReplayFrame( fakeGzipInput )).rejects.toThrow( 'Corrupt gzip deflate block' );
            expect( abortSpy ).toHaveBeenCalledTimes( 1 );
            expect( capturedReadable ).not.toBeNull();
            expect( capturedWritable ).not.toBeNull();
            expect( capturedReadable!.locked ).toBe( false );
            expect( capturedWritable!.locked ).toBe( false );

            failMode = 'bomb';
            await expect( decompressReplayFrame( fakeGzipInput, { maxDecompressedBytes : 512 })).rejects.toThrow(
                /exceeds maxDecompressedBytes \(512\)/
            );
            expect( abortSpy ).toHaveBeenCalledTimes( 2 );
            expect( cancelSpy ).toHaveBeenCalledTimes( 1 );
            expect( capturedReadable!.locked ).toBe( false );
            expect( capturedWritable!.locked ).toBe( false );

            globalRecord.DecompressionStream = originalDecompression;
            await expect( decompressReplayFrame( fakeGzipInput )).rejects.toThrow();
        });

        it( 'enforces maxDecompressedBytes ceiling across gzipped and raw binary inputs (#5)', async () =>
        {
            // Arrange
            const largeFrame = encodeReplayFrame( createSampleDecodedFrame({
                events : [
                    {
                        type      : REPLAY_EVENT_TYPE.ERROR,
                        timestamp : 0,
                        source    : 'manual',
                        message   : 'A'.repeat( 16384 )
                    }
                ]
            }));
            const rawJsonBytes = new TextEncoder().encode( JSON.stringify( largeFrame ));
            const rawJsonBlob  = new Blob([ rawJsonBytes ], { type : 'application/json' });
            const gzBytes      = await compressReplayFrame( largeFrame );
            const tightOpts: DecompressReplayFrameOptions = { maxDecompressedBytes : 1024 };
            const exactOpts: DecompressReplayFrameOptions = { maxDecompressedBytes : rawJsonBytes.byteLength };
            const ctx = createReplayDecodeContext();

            // Act
            const exactViaOptions = await decompressReplayFrame( gzBytes, exactOpts );
            const exactViaCtxSig  = await decompressReplayFrame( gzBytes, ctx, exactOpts );

            // Assert
            expect( DEFAULT_MAX_DECOMPRESSED_BYTES ).toBe( 32 * 1024 * 1024 );
            expect( gzBytes.byteLength ).toBeLessThan( 1024 );
            expect( exactViaOptions ).toEqual( largeFrame );
            expect( exactViaCtxSig ).toEqual( largeFrame );
            await expect( decompressReplayFrame( gzBytes, tightOpts )).rejects.toThrow(
                /exceeds maxDecompressedBytes \(1024\)/
            );
            await expect( decompressReplayFrame( gzBytes, ctx, tightOpts )).rejects.toThrow(
                /exceeds maxDecompressedBytes \(1024\)/
            );
            await expect( decompressReplayFrame( rawJsonBytes, tightOpts )).rejects.toThrow(
                /exceeds maxDecompressedBytes \(1024\)/
            );
            await expect( decompressReplayFrame( rawJsonBlob, tightOpts )).rejects.toThrow(
                /exceeds maxDecompressedBytes \(1024\)/
            );
        });

        it( 'stages ReplayDecodeContext atomically so invalid ANIMATION/INPUT flags or periodMs never poison state (#6)', () =>
        {
            // Arrange
            const dict = createSessionDictionaryState();
            const f1 = encodeReplayFrame( createSampleDecodedFrame({
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-atomic-1',
                frameNumber     : 1,
                sessionOffsetMs : 0,
                styles          : { 1 : { bg : 'rgb(15, 23, 42)', color : 'rgb(255, 255, 255)' } },
                rootStyle       : { fontSize : '16px' }
            }), dict );

            const f2Valid = encodeReplayFrame( createSampleDecodedFrame({
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-atomic-1',
                frameNumber     : 2,
                sessionOffsetMs : 500,
                styles          : {
                    1 : { bg : 'rgb(15, 23, 42)', color : 'rgb(255, 255, 255)' },
                    2 : { ext : 1, bg : 'rgb(30, 41, 59)' }
                },
                events : [
                    {
                        type      : REPLAY_EVENT_TYPE.PATCH,
                        timestamp : 25,
                        upserts   : [ createBaseBox({ id : 2, styleId : 2, text : 'Two' }) ],
                        moves     : [],
                        removals  : []
                    }
                ]
            }), dict );

            const f3Valid = encodeReplayFrame( createSampleDecodedFrame({
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-atomic-1',
                frameNumber     : 3,
                sessionOffsetMs : 1000,
                styles          : {
                    1 : { bg : 'rgb(15, 23, 42)', color : 'rgb(255, 255, 255)' },
                    2 : { ext : 1, bg : 'rgb(30, 41, 59)' }
                },
                events : [
                    { type : REPLAY_EVENT_TYPE.POINTER, timestamp : 30, x : 88, y : 99 }
                ]
            }), dict );

            const ctx = createReplayDecodeContext();
            decodeReplayFrame( f1, ctx );
            const snapStringsLen = ctx.strings.length;
            const snapStyles     = { ...ctx.styles };
            const snapRootStyle  = { ...ctx.rootStyle };

            const poisonedCyclicStyleFrame: ReplayRecording =
            {
                ...f2Valid,
                s  : [ 'poison-str-1', 'poison-str-2' ],
                sy : [ [ 99, 99, 0, snapStringsLen ] ],
                e  : []
            };

            const poisonedAnimPeriodFrame: ReplayRecording =
            {
                ...f2Valid,
                sb : snapStringsLen,
                s  : [ '20px', 'linear' ],
                sy : [ [ 88, 1, 0, snapStringsLen ] ],
                rs : [ 13, snapStringsLen ],
                e  : [ [ REPLAY_EVENT_OPCODE.ANIMATION, 10, 1, 1000, snapStringsLen + 1, [ [ 0, 0 ], [ 1, 0 ] ], 2, 0 ] ]
            };

            const poisonedAnimFlagsFrame: ReplayRecording =
            {
                ...f2Valid,
                sb : snapStringsLen,
                s  : [ '20px', 'linear' ],
                sy : [ [ 87, 1, 0, snapStringsLen ] ],
                rs : [ 13, snapStringsLen ],
                e  : [ [ REPLAY_EVENT_OPCODE.ANIMATION, 10, 1, 1000, snapStringsLen + 1, [ [ 0, 0 ], [ 1, 0 ] ], 4 ] ]
            };

            const poisonedInputFlagsFrame: ReplayRecording =
            {
                ...f2Valid,
                sb : snapStringsLen,
                s  : [ '20px', 'bad-val' ],
                sy : [ [ 86, 1, 0, snapStringsLen ] ],
                rs : [ 13, snapStringsLen ],
                e  : [ [ REPLAY_EVENT_OPCODE.INPUT, 10, 1, snapStringsLen + 1, 8 ] ]
            };

            // Act & Assert
            expect(() => decodeReplayFrame( poisonedCyclicStyleFrame, ctx )).toThrow( /cycl/i );
            expect(() => decodeReplayFrame( poisonedAnimPeriodFrame, ctx )).toThrow( /periodMs/i );
            expect(() => decodeReplayFrame( poisonedAnimFlagsFrame, ctx )).toThrow( /cyclic|periodMs/i );
            expect(() => decodeReplayFrame( poisonedInputFlagsFrame, ctx )).toThrow( /input flags/i );

            expect( ctx.strings ).toHaveLength( snapStringsLen );
            expect( ctx.styles ).toEqual( snapStyles );
            expect( ctx.styles[ 99 ]).toBeUndefined();
            expect( ctx.styles[ 88 ]).toBeUndefined();
            expect( ctx.styles[ 87 ]).toBeUndefined();
            expect( ctx.styles[ 86 ]).toBeUndefined();
            expect( ctx.rootStyle ).toEqual( snapRootStyle );

            const recovered2 = decodeReplayFrame( f2Valid, ctx );
            const recovered3 = decodeReplayFrame( f3Valid, ctx );
            expect( recovered2.styles[ 2 ]).toEqual({ ext : 1, bg : 'rgb(30, 41, 59)' });
            expect( recovered3.events ).toEqual([ { type : 'pointer', timestamp : 30, x : 88, y : 99 } ]);

            const ingestCtx = createReplayDecodeContext();
            ingestContiguousReplayFrame( poisonedAnimPeriodFrame, ingestCtx );
            ingestContiguousReplayFrame( f3Valid, ingestCtx );
            expect(() => ingestContiguousReplayFrame( f1, ingestCtx )).toThrow( /periodMs/i );

            expect( ingestCtx.sessionId ).toBe( 'sess-atomic-1' );
            expect( ingestCtx.strings ).toHaveLength( 0 );
            expect( ingestCtx.styles[ 88 ]).toBeUndefined();
            expect( ingestCtx.nextExpectedFrameNumber ).toBe( 1 );
            expect( ingestCtx.pendingFrames.has( 2 )).toBe( true );
            expect( ingestCtx.pendingFrames.has( 3 )).toBe( true );

            const badNewSessionFrame: ReplayRecording =
            {
                ...f1,
                sid : 'sess-atomic-2',
                fn  : 1,
                sy  : [ [ 55, 55 ] ]
            };
            const badFnSessionFrame: ReplayRecording =
            {
                ...f1,
                sid : 'sess-atomic-2',
                fn  : 0
            };
            expect(() => ingestContiguousReplayFrame( badFnSessionFrame, ingestCtx )).toThrow( /frameNumber/i );
            expect(() => ingestContiguousReplayFrame( badNewSessionFrame, ingestCtx )).toThrow( /cycl/i );
            expect( ingestCtx.sessionId ).toBe( 'sess-atomic-1' );
            expect( ingestCtx.nextExpectedFrameNumber ).toBe( 1 );
            expect( ingestCtx.pendingFrames.has( 3 )).toBe( true );

            ingestCtx.pendingFrames.delete( 2 );
            ingestContiguousReplayFrame( f2Valid, ingestCtx );
            const drainedAfterFix = ingestContiguousReplayFrame( f1, ingestCtx );
            expect( drainedAfterFix.map(( d ) => d.frameNumber )).toEqual([ 1, 2, 3 ]);
            expect( ingestCtx.pendingFrames.size ).toBe( 0 );
            expect( ingestCtx.nextExpectedFrameNumber ).toBe( 4 );
        });

        it( 'validates added style chains in O(delta) and reuses clean style snapshots (#21, #23)', () =>
        {
            // Arrange
            const dict = createSessionDictionaryState();
            const historicalStyles: Record<number, VisualStyleRecord> = {};
            const initialBoxes: VisualBox[] = [];

            for( let id = 1; id <= 120; id++ )
            {
                historicalStyles[ id ] = id === 120
                    ? { ext : [ 119 ], bg : `rgb(0, 0, ${id})` }
                    : { bg : `rgb(0, 0, ${id})` };
                initialBoxes.push( createBaseBox({ id : id, styleId : id }));
            }

            const f1 = encodeReplayFrame( createSampleDecodedFrame({
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-perf',
                frameNumber     : 1,
                sessionOffsetMs : 0,
                styles          : historicalStyles,
                events          : [
                    {
                        type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                        timestamp     : 0,
                        viewportW     : 1280,
                        viewportH     : 720,
                        scrollX       : 0,
                        scrollY       : 0,
                        background    : '#fff',
                        boxes         : initialBoxes,
                        totalDomNodes : 125,
                        skippedNodes  : 0
                    }
                ]
            }), dict );

            const stylesWith121: Record<number, VisualStyleRecord> =
            {
                ...historicalStyles,
                121 : { ext : 120, color : 'rgb(255, 255, 255)' }
            };
            const f2 = encodeReplayFrame( createSampleDecodedFrame({
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-perf',
                frameNumber     : 2,
                sessionOffsetMs : 500,
                styles          : stylesWith121,
                events          : [
                    {
                        type      : REPLAY_EVENT_TYPE.PATCH,
                        timestamp : 20,
                        upserts   : [ createBaseBox({ id : 121, styleId : 121, text : 'Delta' }) ],
                        moves     : [],
                        removals  : []
                    }
                ]
            }), dict );

            const ctx  = createReplayDecodeContext();
            const out1 = decodeReplayFrame( f1, ctx );

            let unrelatedExtReads = 0;

            for( let id = 1; id <= 118; id++ )
            {
                const rec        = ctx.styles[ id ]!;
                const currentExt = rec.ext;
                Object.defineProperty( rec, 'ext', {
                    configurable : true,
                    enumerable   : currentExt !== undefined,
                    get          : (): number | number[] | undefined =>
                    {
                        unrelatedExtReads++;

                        return currentExt;
                    }
                });
            }

            // Act
            const out2 = decodeReplayFrame( f2, ctx );

            // Assert
            expect( unrelatedExtReads ).toBe( 0 );
            expect( out2.styles ).not.toBe( out1.styles );
            expect( out2.styles[ 1 ]).toBe( out1.styles[ 1 ]);
            expect( out2.styles[ 120 ]).toBe( out1.styles[ 120 ]);
            expect( out2.styles[ 120 ]?.ext ).toBe( out1.styles[ 120 ]?.ext );
            expect( out2.styles[ 121 ]).toEqual({ ext : 120, color : 'rgb(255, 255, 255)' });
        });

        it( 'strips __proto__, constructor, and prototype keys from nested error.meta JSON (#22)', () =>
        {
            // Arrange
            const base = encodeReplayFrame( createSampleDecodedFrame());
            const maliciousMetaJson = [
                '{',
                '"__proto__":{"pollutedGlobal":true},',
                '"constructor":{"prototype":{"pollutedCtor":true}},',
                '"prototype":"bad-proto",',
                '"component":"Checkout",',
                '"nested":[{"__proto__":{"inner":1},"constructor":"bad","prototype":2,"ok":true}]',
                '}'
            ].join( '' );

            const craftedFrame: ReplayRecording =
            {
                ...base,
                s : [
                    'Boom',
                    maliciousMetaJson
                ],
                e : [ [ REPLAY_EVENT_OPCODE.ERROR, 10, 0, 0, 16, 1 ] ]
            };
            const ctx = createReplayDecodeContext();

            // Act
            const decoded = decodeReplayFrame( craftedFrame, ctx );
            const errEv   = decoded.events[ 0 ] as ReplayErrorEvent;
            const merged  = Object.assign({}, errEv.meta );

            // Assert
            expect(({} as Record<string, unknown> ).pollutedGlobal ).toBeUndefined();
            expect(({} as Record<string, unknown> ).pollutedCtor ).toBeUndefined();
            expect( Object.getPrototypeOf( merged )).toBe( Object.prototype );
            expect( Object.getPrototypeOf( errEv.meta )).toBe( Object.prototype );

            expect( Object.prototype.hasOwnProperty.call( errEv.meta, '__proto__' )).toBe( false );
            expect( Object.prototype.hasOwnProperty.call( errEv.meta, 'constructor' )).toBe( false );
            expect( Object.prototype.hasOwnProperty.call( errEv.meta, 'prototype' )).toBe( false );
            expect( errEv.meta ).toEqual({
                component : 'Checkout',
                nested    : [ { ok : true } ]
            });
        });

        it( 'accepts ReplayRecording, JSON string, and UTF-8 Uint8Array inputs in ingestContiguousReplayFrame (#24)', () =>
        {
            // Arrange
            const dict = createSessionDictionaryState();
            const f1Obj = encodeReplayFrame( createSampleDecodedFrame({
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-widen',
                frameNumber     : 1,
                sessionOffsetMs : 0
            }), dict );
            const f2Obj = encodeReplayFrame( createSampleDecodedFrame({
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-widen',
                frameNumber     : 2,
                sessionOffsetMs : 400,
                events          : [ { type : REPLAY_EVENT_TYPE.POINTER, timestamp : 10, x : 12, y : 24 } ]
            }), dict );
            const f3Obj = encodeReplayFrame( createSampleDecodedFrame({
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-widen',
                frameNumber     : 3,
                sessionOffsetMs : 800,
                events          : [ { type : REPLAY_EVENT_TYPE.POINTER, timestamp : 20, x : 36, y : 48 } ]
            }), dict );

            const f1Json  = JSON.stringify( f1Obj );
            const f2Bytes = new TextEncoder().encode( JSON.stringify( f2Obj ));
            const ctx     = createReplayDecodeContext();

            // Act
            const out2  = ingestContiguousReplayFrame( f2Bytes, ctx );
            const out12 = ingestContiguousReplayFrame( f1Json, ctx );
            const out3  = ingestContiguousReplayFrame( f3Obj, ctx );

            // Assert
            expect( out2 ).toEqual([]);
            expect( out12.map(( d ) => d.frameNumber )).toEqual([ 1, 2 ]);
            expect( out3.map(( d ) => d.frameNumber )).toEqual([ 3 ]);
        });

        it( 'isolates RING_BUFFER frame numbers from continuous sequence and bounds Set size (#25)', () =>
        {
            // Arrange
            const dict = createSessionDictionaryState();
            const cont1 = encodeReplayFrame( createSampleDecodedFrame({
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-seq',
                frameNumber     : 1,
                sessionOffsetMs : 0
            }), dict );
            const cont2 = encodeReplayFrame( createSampleDecodedFrame({
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-seq',
                frameNumber     : 2,
                sessionOffsetMs : 500,
                events          : [ { type : REPLAY_EVENT_TYPE.POINTER, timestamp : 10, x : 10, y : 20 } ]
            }), dict );
            const cont3 = encodeReplayFrame( createSampleDecodedFrame({
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-seq',
                frameNumber     : 3,
                sessionOffsetMs : 1000,
                events          : [ { type : REPLAY_EVENT_TYPE.POINTER, timestamp : 20, x : 30, y : 40 } ]
            }), dict );

            const makeClip = ( fn: number ): ReplayRecording =>
                encodeReplayFrame( createSampleDecodedFrame({
                    mode            : REPLAY_CAPTURE_MODE.RING_BUFFER,
                    sessionId       : 'sess-seq',
                    frameNumber     : fn,
                    sessionOffsetMs : fn * 100
                }));

            const ctx = createReplayDecodeContext();

            // Act
            const outCont1    = ingestContiguousReplayFrame( cont1, ctx, 4 );
            const outEarly3   = ingestContiguousReplayFrame( cont3, ctx, 4 );
            const outClip50   = ingestContiguousReplayFrame( makeClip( 50 ), ctx, 4 );
            const outClip50Du = ingestContiguousReplayFrame( makeClip( 50 ), ctx, 4 );
            const outClip10   = ingestContiguousReplayFrame( makeClip( 10 ), ctx, 4 );
            const outClip2    = ingestContiguousReplayFrame( makeClip( 2 ), ctx, 4 );
            const outCont23   = ingestContiguousReplayFrame( cont2, ctx, 4 );

            // Assert
            expect( outCont1 ).toHaveLength( 1 );
            expect( outEarly3 ).toEqual([]);
            expect( outClip50 ).toHaveLength( 1 );
            expect( outClip50Du ).toEqual([]);
            expect( outClip10 ).toHaveLength( 1 );
            expect( outClip10[ 0 ]?.frameNumber ).toBe( 10 );
            expect( outClip2 ).toHaveLength( 1 );
            expect( outCont23.map(( d ) => d.frameNumber )).toEqual([ 2, 3 ]);
            expect( ctx.nextExpectedFrameNumber ).toBe( 4 );

            for( let fn = 100; fn < 120; fn++ )
            {
                ingestContiguousReplayFrame( makeClip( fn ), ctx, 4 );
            }

            expect( ctx.ingestedFrameNumbers.size ).toBeLessThanOrEqual( 8 );
            expect( ingestContiguousReplayFrame( makeClip( 119 ), ctx, 4 )).toEqual([]);

            const contOnlyCtx  = createReplayDecodeContext();
            const contOnlyDict = createSessionDictionaryState();

            for( let fn = 1; fn <= 15; fn++ )
            {
                const sample = fn === 1
                    ? createSampleDecodedFrame({
                        mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                        sessionId       : 'sess-cont-bound',
                        frameNumber     : 1,
                        sessionOffsetMs : 0
                    })
                    : createSampleDecodedFrame({
                        mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                        sessionId       : 'sess-cont-bound',
                        frameNumber     : fn,
                        sessionOffsetMs : ( fn - 1 ) * 200,
                        events          : [ { type : REPLAY_EVENT_TYPE.POINTER, timestamp : 10, x : fn, y : fn } ]
                    });
                const frame = encodeReplayFrame( sample, contOnlyDict );
                ingestContiguousReplayFrame( frame, contOnlyCtx, 4 );
            }

            expect( contOnlyCtx.ingestedFrameNumbers.size ).toBe( 0 );
            expect( contOnlyCtx.nextExpectedFrameNumber ).toBe( 16 );
        });

        it( 'rejects readBinaryInputBytes immediately when FileReader fallback fires onabort (#27)', async () =>
        {
            // Arrange
            const originalFileReader = globalThis.FileReader;
            const globalRecord       = globalThis as unknown as Record<string, unknown>;
            let customReaderError: DOMException | null = null;

            class MockAbortingFileReader
            {
                result  : ArrayBuffer | string | null = null;
                error   : DOMException | null         = null;
                onload  : (( ev: ProgressEvent<FileReader> ) => void ) | null = null;
                onerror : (( ev: ProgressEvent<FileReader> ) => void ) | null = null;
                onabort : (( ev: ProgressEvent<FileReader> ) => void ) | null = null;

                readAsArrayBuffer(): void
                {
                    this.error = customReaderError;
                    queueMicrotask(() =>
                    {
                        this.onabort?.( new ProgressEvent( 'abort' ) as ProgressEvent<FileReader> );
                    });
                }
            }

            globalRecord.FileReader = MockAbortingFileReader;
            activeRestores.push(() =>
            {
                globalRecord.FileReader = originalFileReader;
            });

            const legacyBlob = new Blob([ 'test' ], { type : 'application/octet-stream' });
            Object.defineProperty( legacyBlob, 'arrayBuffer', {
                value        : undefined,
                configurable : true
            });

            // Act & Assert
            await expect( readBinaryInputBytes( legacyBlob )).rejects.toThrow(
                'Failed to read binary replay Blob (aborted)'
            );

            customReaderError = new DOMException( 'Custom reader abort', 'AbortError' );
            await expect( readBinaryInputBytes( legacyBlob )).rejects.toThrow( 'Custom reader abort' );
        });

        it( 'throws an actionable decompressReplayFrame error when gzipped Uint8Array bytes are decoded synchronously (#28)', async () =>
        {
            // Arrange
            const wire    = encodeReplayFrame( createSampleDecodedFrame());
            const gzBytes = await compressReplayFrame( wire );
            const ctx     = createReplayDecodeContext();

            // Act
            const parseSync  = (): ReplayRecording => parseReplayRecordingInput( gzBytes );
            const decodeSync = (): DecodedReplayFrame => decodeReplayFrame( gzBytes );
            const ingestSync = (): DecodedReplayFrame[] => ingestContiguousReplayFrame( gzBytes, ctx );

            // Assert
            expect( parseSync ).toThrow( /decompressReplayFrame/ );
            expect( decodeSync ).toThrow( /decompressReplayFrame/ );
            expect( ingestSync ).toThrow( /decompressReplayFrame/ );
        });

        it( 'rejects oversized non-gzip Blobs before calling arrayBuffer() (#13)', async () =>
        {
            // Arrange
            const arrayBufferSpy = vi.fn((): Promise<ArrayBuffer> =>
            {
                throw new Error( 'arrayBuffer() must not be called on oversized non-gzip Blob' );
            });
            const headerBytes = new Uint8Array([ 0x7b, 0x22 ]);
            const sliceSpy    = vi.fn(( start?: number, end?: number ): Blob =>
            {
                const sliceBytes = headerBytes.subarray( start ?? 0, end ?? headerBytes.byteLength );

                return {
                    size        : sliceBytes.byteLength,
                    arrayBuffer : (): Promise<ArrayBuffer> => Promise.resolve( sliceBytes.slice().buffer )
                } as unknown as Blob;
            });
            const oversizedNonGzipBlob = {
                size        : 4096,
                type        : 'application/json',
                slice       : sliceSpy,
                arrayBuffer : arrayBufferSpy
            } as unknown as Blob;

            // Act
            const decompressPromise = decompressReplayFrame( oversizedNonGzipBlob, { maxDecompressedBytes : 1024 });

            // Assert
            await expect( decompressPromise ).rejects.toThrow( /exceeds maxDecompressedBytes \(1024\)/ );
            expect( sliceSpy ).toHaveBeenCalledTimes( 1 );
            expect( sliceSpy ).toHaveBeenCalledWith( 0, 2 );
            expect( arrayBufferSpy ).not.toHaveBeenCalled();
        });

        it( 'streams oversized gzipped Blobs through DecompressionStream without calling arrayBuffer() and enforces maxDecompressedBytes (#13)', async () =>
        {
            // Arrange
            const smallWire = encodeReplayFrame( createSampleDecodedFrame());
            const smallGz   = await compressReplayFrame( smallWire );
            const bombWire  = encodeReplayFrame( createSampleDecodedFrame({
                events : [
                    {
                        type      : REPLAY_EVENT_TYPE.ERROR,
                        timestamp : 0,
                        source    : 'manual',
                        message   : 'B'.repeat( 16384 )
                    }
                ]
            }));
            const bombGz          = await compressReplayFrame( bombWire );
            const arrayBufferSpy  = vi.fn((): Promise<ArrayBuffer> =>
            {
                throw new Error( 'arrayBuffer() must not be called on streamed gzip Blob' );
            });
            const streamCancelSpy = vi.fn();
            let capturedValidStream: ReadableStream<Uint8Array> | null = null;
            let capturedBombStream: ReadableStream<Uint8Array> | null  = null;

            const makeHeaderSlice = ( bytes: Uint8Array ) => ( start?: number, end?: number ): Blob =>
            {
                const sub = bytes.subarray( start ?? 0, end ?? bytes.byteLength );

                return {
                    size        : sub.byteLength,
                    arrayBuffer : (): Promise<ArrayBuffer> => Promise.resolve( sub.slice().buffer )
                } as unknown as Blob;
            };

            const validStreamBlob = {
                size        : 8192,
                type        : 'application/gzip',
                slice       : makeHeaderSlice( smallGz ),
                arrayBuffer : arrayBufferSpy,
                stream      : (): ReadableStream<Uint8Array> =>
                {
                    const mid    = Math.max( 1, Math.floor( smallGz.byteLength / 2 ));
                    const chunks = [ smallGz.subarray( 0, mid ), smallGz.subarray( mid ) ];
                    let idx      = 0;
                    capturedValidStream = new ReadableStream<Uint8Array>({
                        pull( controller ): void
                        {
                            if( idx < chunks.length )
                            {
                                controller.enqueue( chunks[ idx++ ]! );
                            }
                            else
                            {
                                controller.close();
                            }
                        }
                    });

                    return capturedValidStream;
                }
            } as unknown as Blob;

            const bombStreamBlob = {
                size        : 65536,
                type        : 'application/gzip',
                slice       : makeHeaderSlice( bombGz ),
                arrayBuffer : arrayBufferSpy,
                stream      : (): ReadableStream<Uint8Array> =>
                {
                    let emitted = false;
                    capturedBombStream = new ReadableStream<Uint8Array>({
                        pull( controller ): void
                        {
                            if( !emitted )
                            {
                                emitted = true;
                                controller.enqueue( bombGz );
                            }
                        },
                        cancel( reason ): void
                        {
                            streamCancelSpy( reason );
                        }
                    });

                    return capturedBombStream;
                }
            } as unknown as Blob;

            const sliceOnlyBombBlob = new Blob([ bombGz as Uint8Array<ArrayBuffer> ], { type : 'application/gzip' });
            Object.defineProperty( sliceOnlyBombBlob, 'arrayBuffer', {
                value        : arrayBufferSpy,
                configurable : true
            });
            Object.defineProperty( sliceOnlyBombBlob, 'stream', {
                value        : undefined,
                configurable : true
            });

            // Act
            const validOut        = await decompressReplayFrame( validStreamBlob, { maxDecompressedBytes : 4096 });
            const bombStreamError = decompressReplayFrame( bombStreamBlob, { maxDecompressedBytes : 256 });
            const sliceFallback   = decompressReplayFrame( sliceOnlyBombBlob, { maxDecompressedBytes : 64 });

            // Assert
            expect( validOut ).toEqual( smallWire );
            await expect( bombStreamError ).rejects.toThrow( /exceeds maxDecompressedBytes \(256\)/ );
            await expect( sliceFallback ).rejects.toThrow( /exceeds maxDecompressedBytes \(64\)/ );
            expect( arrayBufferSpy ).not.toHaveBeenCalled();
            expect( streamCancelSpy ).toHaveBeenCalledTimes( 1 );
            expect( capturedValidStream ).not.toBeNull();
            expect( capturedBombStream ).not.toBeNull();
            expect( capturedValidStream!.locked ).toBe( false );
            expect( capturedBombStream!.locked ).toBe( false );
        });

        it( 'exposes OP_NAMES as a readonly 11-element literal tuple and initializes all ReplayDecodeContext fields directly (#14, #15)', () =>
        {
            // Arrange
            const expectedOpTuple: readonly [
                'snapshot',
                'patch',
                'pointer',
                'click',
                'scroll',
                'resize',
                'input',
                'error',
                'animation',
                'flaw',
                'hover'
            ] = OP_NAMES;

            // Act
            const ctx = createReplayDecodeContext();

            // Assert
            expect( expectedOpTuple ).toEqual([
                REPLAY_EVENT_TYPE.SNAPSHOT,
                REPLAY_EVENT_TYPE.PATCH,
                REPLAY_EVENT_TYPE.POINTER,
                REPLAY_EVENT_TYPE.CLICK,
                REPLAY_EVENT_TYPE.SCROLL,
                REPLAY_EVENT_TYPE.RESIZE,
                REPLAY_EVENT_TYPE.INPUT,
                REPLAY_EVENT_TYPE.ERROR,
                REPLAY_EVENT_TYPE.ANIMATION,
                REPLAY_EVENT_TYPE.FLAW,
                REPLAY_EVENT_TYPE.HOVER
            ]);
            expect( Object.keys( ctx ).sort()).toEqual([
                'ingestedFrameNumbers',
                'nextExpectedFrameNumber',
                'pendingFrames',
                'rootStyle',
                'sessionId',
                'strings',
                'styles'
            ]);
            expect( ctx.sessionId ).toBeUndefined();
            expect( ctx.strings ).toEqual([]);
            expect( ctx.styles ).toEqual({});
            expect( ctx.rootStyle ).toBeUndefined();
            expect( ctx.ingestedFrameNumbers.size ).toBe( 0 );
            expect( ctx.nextExpectedFrameNumber ).toBe( 1 );
            expect( ctx.pendingFrames.size ).toBe( 0 );
        });
    });

    describe( 'snapshot @font-face payload (flag bit 4)', () =>
    {
        it( 'round-trips snapshot.fonts with and without removals / preserveDormant, omits the slot when absent, and counts it in byte estimates', () =>
        {
            // Arrange
            const fonts = '@font-face{font-family:Inter;src:url("data:font/woff2;base64,AAAA")}';
            const snap  = ( extra: Partial<ReplaySnapshotEvent> ): ReplaySnapshotEvent => ({
                type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                timestamp     : 0,
                viewportW     : 800,
                viewportH     : 600,
                scrollX       : 0,
                scrollY       : 0,
                background    : '#fff',
                boxes         : [ createBaseBox() ],
                totalDomNodes : 4,
                skippedNodes  : 1,
                ...extra
            });
            const roundTrip = ( ev: ReplaySnapshotEvent ): [ ReplaySnapshotEvent, unknown[] ] =>
            {
                const wire = encodeReplayFrame( createSampleDecodedFrame({ events : [ ev ] }));

                return [ decodeReplayFrame( wire ).events[ 0 ] as ReplaySnapshotEvent, wire.e[ 0 ]! ];
            };

            // Act
            const [ plain, plainTuple ]       = roundTrip( snap({}));
            const [ onlyFonts, fontsTuple ]   = roundTrip( snap({ fonts : fonts }));
            const [ withRemovals, remTuple ]  = roundTrip( snap({ fonts : fonts, removals : [ 5, 6 ], preserveDormant : true }));

            // Assert
            expect( plain.fonts ).toBeUndefined();
            expect( plainTuple ).toHaveLength( 10 );
            expect( onlyFonts.fonts ).toBe( fonts );
            expect( fontsTuple ).toHaveLength( 12 );
            expect( fontsTuple[ 10 ]).toBe( 4 );
            expect( typeof fontsTuple[ 11 ]).toBe( 'number' );
            expect( withRemovals.fonts ).toBe( fonts );
            expect( withRemovals.removals ).toEqual([ 5, 6 ]);
            expect( withRemovals.preserveDormant ).toBe( true );
            expect( remTuple[ 10 ]).toBe( 7 );
            expect( typeof remTuple[ 12 ]).toBe( 'number' );
            expect( estimateCompactEventBytes( snap({ fonts : fonts }))).toBe( estimateCompactEventBytes( snap({})) + fonts.length );
        });

        it( 'interns T_SNAP.fonts in s[] across snapshots and session chunks, and remains backward-compatible with legacy raw-string fonts slots', () =>
        {
            // Arrange
            const fonts = '@font-face{font-family:Inter;src:url("data:font/woff2;base64,AAAA")}';
            const makeSnap = ( timestamp: number, extra: Partial<ReplaySnapshotEvent> = {}): ReplaySnapshotEvent => ({
                type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                timestamp     : timestamp,
                viewportW     : 800,
                viewportH     : 600,
                scrollX       : 0,
                scrollY       : 0,
                background    : '#fff',
                boxes         : [ createBaseBox() ],
                totalDomNodes : 4,
                skippedNodes  : 1,
                fonts         : fonts,
                ...extra
            });
            const sessionDict = createSessionDictionaryState();
            const decodeCtx   = createReplayDecodeContext();

            // Act
            const wire1 = encodeReplayFrame(
                createSampleDecodedFrame({
                    sessionId   : 'sess-fonts',
                    frameNumber : 1,
                    mode        : REPLAY_CAPTURE_MODE.CONTINUOUS,
                    events      : [ makeSnap( 0 ), makeSnap( 100 ) ]
                }),
                sessionDict
            );
            const wire2 = encodeReplayFrame(
                createSampleDecodedFrame({
                    sessionId   : 'sess-fonts',
                    frameNumber : 2,
                    mode        : REPLAY_CAPTURE_MODE.CONTINUOUS,
                    events      : [ makeSnap( 200, { removals : [ 9 ] }) ]
                }),
                sessionDict
            );
            const decoded1 = decodeReplayFrame( wire1, decodeCtx );
            const decoded2 = decodeReplayFrame( wire2, decodeCtx );

            // Legacy raw-string wire format (pre-interning)
            const legacyWire = encodeReplayFrame( createSampleDecodedFrame({ events : [ makeSnap( 0 ) ] }));
            legacyWire.e[ 0 ]![ 11 ] = fonts;
            const decodedLegacy = decodeReplayFrame( legacyWire );

            const legacyWithRemovals = encodeReplayFrame( createSampleDecodedFrame({ events : [ makeSnap( 0, { removals : [ 3 ] }) ] }));
            legacyWithRemovals.e[ 0 ]![ 12 ] = fonts;
            const decodedLegacyRem = decodeReplayFrame( legacyWithRemovals );

            // Assert
            expect( wire1.s ).toContain( fonts );
            expect( wire1.e[ 0 ]![ 11 ]).toBe( wire1.e[ 1 ]![ 11 ]);
            expect( typeof wire1.e[ 0 ]![ 11 ]).toBe( 'number' );
            expect( wire2.s ?? [] ).not.toContain( fonts );
            expect( wire2.e[ 0 ]![ 12 ]).toBe( wire1.e[ 0 ]![ 11 ]);
            expect(( decoded1.events[ 0 ] as ReplaySnapshotEvent ).fonts ).toBe( fonts );
            expect(( decoded1.events[ 1 ] as ReplaySnapshotEvent ).fonts ).toBe( fonts );
            expect(( decoded2.events[ 0 ] as ReplaySnapshotEvent ).fonts ).toBe( fonts );
            expect(( decodedLegacy.events[ 0 ] as ReplaySnapshotEvent ).fonts ).toBe( fonts );
            expect(( decodedLegacyRem.events[ 0 ] as ReplaySnapshotEvent ).fonts ).toBe( fonts );
        });

        it( 'rejects an invalid fonts slot (out-of-bounds string ID or non-string/non-integer value)', () =>
        {
            // Arrange
            const makeWire = (): ReplayRecording => encodeReplayFrame( createSampleDecodedFrame({
                events : [{
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#fff',
                    boxes         : [ createBaseBox() ],
                    totalDomNodes : 4,
                    skippedNodes  : 1,
                    fonts         : '@font-face{font-family:A;src:local(A)}'
                }]
            }));
            const wireOob = makeWire();
            wireOob.e[ 0 ]![ 11 ] = 42;
            const wireObj = makeWire();
            wireObj.e[ 0 ]![ 11 ] = { bad : true };

            // Act / Assert
            expect(() => decodeReplayFrame( wireOob )).toThrow();
            expect(() => decodeReplayFrame( wireObj )).toThrow();
        });
    });

    describe( 'RESIZE root-style carrier (trailing packed style slot)', () =>
    {
        it( 'round-trips RESIZE.rootStyle across two session-dictionary chunks, reuses interned strings, keeps plain RESIZE tuples at 4 slots, and counts the style in byte estimates', () =>
        {
            // Arrange
            const lightRoot: VisualStyleRecord = { color : 'rgb(15, 23, 42)', bg : 'rgb(255, 255, 255)', fontFamily : 'Inter, sans-serif' };
            const darkRoot: VisualStyleRecord  = { color : 'rgb(241, 245, 249)', bg : 'rgb(2, 6, 23)', fontFamily : 'Inter, sans-serif' };
            const resize = ( timestamp: number, rootStyle?: VisualStyleRecord ): ReplayEvent => ({
                type      : REPLAY_EVENT_TYPE.RESIZE,
                timestamp : timestamp,
                viewportW : 800,
                viewportH : 600,
                ...( rootStyle ? { rootStyle : rootStyle } : {})
            });
            const chunk = ( frameNumber: number, events: ReplayEvent[]): DecodedReplayFrame => createSampleDecodedFrame({
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-root-carrier',
                frameNumber     : frameNumber,
                sessionOffsetMs : ( frameNumber - 1 ) * 2000,
                rootStyle       : lightRoot,
                events          : events
            });
            const sessionDict = createSessionDictionaryState();
            const decodeCtx   = createReplayDecodeContext();
            const snapshot    = createSampleDecodedFrame().events[ 0 ]!;

            // Act
            const wire1 = encodeReplayFrame( chunk( 1, [ snapshot, resize( 1000, darkRoot ) ]), sessionDict );
            const wire2 = encodeReplayFrame( chunk( 2, [ resize( 100 ), resize( 500, lightRoot ), resize( 900, {}) ]), sessionDict );
            const out1  = decodeReplayFrame( wire1, decodeCtx );
            const out2  = decodeReplayFrame( wire2, decodeCtx );
            const plainBytes = encodeReplayFrame( createSampleDecodedFrame({ styles : {}, events : [ resize( 0 ) ] })).st[ 6 ];
            const darkBytes  = encodeReplayFrame( createSampleDecodedFrame({ styles : {}, events : [ resize( 0, darkRoot ) ] })).st[ 6 ];
            const malformed  = structuredClone( wire1 );
            malformed.e[ 1 ]![ 4 ] = 42;

            // Assert
            expect( wire1.e[ 1 ]).toHaveLength( 5 );
            expect( wire2.e[ 0 ]).toHaveLength( 4 );
            expect( wire2.s ).toBeUndefined();
            expect( wire2.rs ).toBeUndefined();
            expect( out1.rootStyle ).toEqual( lightRoot );
            expect( out1.events[ 1 ]).toEqual( resize( 1000, darkRoot ));
            expect( out2.events ).toEqual([ resize( 100 ), resize( 500, lightRoot ), resize( 900, {}) ]);
            expect( 'rootStyle' in out2.events[ 0 ]! ).toBe( false );
            expect( out2.rootStyle ).toEqual( lightRoot );
            expect(() => decodeReplayFrame( malformed )).toThrow();
            expect( estimateCompactEventBytes( resize( 0 ))).toBe( 18 );
            expect( Math.abs( estimateCompactEventBytes( resize( 0, darkRoot )) - 18 - ( darkBytes - plainBytes ))).toBeLessThanOrEqual( 12 );
        });

        it( 'clears decodeContext.rootStyle via rs: [] on rootStyle removal, safely encodes circular error meta, rejects styleId 0, and isolates retired sessionIds', () =>
        {
            // Arrange
            const dict      = createSessionDictionaryState();
            const decodeCtx = createReplayDecodeContext();
            const circularMeta: Record<string, unknown> = { tag : 'loop' };
            circularMeta.self = circularMeta;

            const fn1 = createSampleDecodedFrame({
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-alpha',
                frameNumber     : 1,
                sessionOffsetMs : 0,
                rootStyle       : { color : 'rgb(15, 23, 42)', fontSize : '16px' },
                events :
                [
                    createSampleDecodedFrame().events[ 0 ]!,
                    {
                        type      : REPLAY_EVENT_TYPE.ERROR,
                        timestamp : 20,
                        source    : 'manual',
                        message   : 'Circular meta test',
                        meta      : circularMeta
                    }
                ]
            });
            const fn2 = createSampleDecodedFrame({
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-alpha',
                frameNumber     : 2,
                sessionOffsetMs : 500,
                rootStyle       : undefined,
                events          : [ { type : REPLAY_EVENT_TYPE.POINTER, timestamp : 520, x : 10, y : 20 } ]
            });
            const nextSessionFn1 = createSampleDecodedFrame({
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-beta',
                frameNumber     : 1,
                sessionOffsetMs : 0
            });

            // Act
            const wire1      = encodeReplayFrame( fn1, dict );
            const wire2      = encodeReplayFrame( fn2, dict );
            const wireBeta1  = encodeReplayFrame( nextSessionFn1, createSessionDictionaryState());
            const ingested1  = ingestContiguousReplayFrame( wire1, decodeCtx );
            const rootAfter1 = decodeCtx.rootStyle;
            const ingested2  = ingestContiguousReplayFrame( wire2, decodeCtx );
            const rootAfter2 = decodeCtx.rootStyle;
            const ingestedB1 = ingestContiguousReplayFrame( wireBeta1, decodeCtx );
            const staleAlpha = ingestContiguousReplayFrame({ ...wire2, fn : 3 }, decodeCtx );
            const zeroStyle  = structuredClone( wire1 );
            zeroStyle.sy     = [ [ 0, 0 ] ];

            // Assert
            expect( wire2.rs ).toEqual([]);
            expect( ingested1 ).toHaveLength( 1 );
            expect( rootAfter1 ).toEqual({ color : 'rgb(15, 23, 42)', fontSize : '16px' });
            expect( ingested2 ).toHaveLength( 1 );
            expect( rootAfter2 ).toBeUndefined();
            expect( ingestedB1 ).toHaveLength( 1 );
            expect( staleAlpha ).toEqual([]);
            expect( decodeCtx.sessionId ).toBe( 'sess-beta' );
            expect(() => decodeReplayFrame( zeroStyle )).toThrow( /styleId/i );
        });

        it( 'enforces strict stringBase === baseStrings.length when frame.s is present against a populated decodeContext', () =>
        {
            // Arrange
            const dict = createSessionDictionaryState();
            const ctx  = createReplayDecodeContext();
            const f1   = encodeReplayFrame( createSampleDecodedFrame({
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-sb-strict',
                frameNumber     : 1,
                sessionOffsetMs : 0
            }), dict );
            const f2NoStrings = encodeReplayFrame( createSampleDecodedFrame({
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-sb-strict',
                frameNumber     : 2,
                sessionOffsetMs : 500,
                events          : [ { type : REPLAY_EVENT_TYPE.POINTER, timestamp : 10, x : 5, y : 6 } ]
            }), dict );

            // Act
            decodeReplayFrame( f1, ctx );
            const originalStrings = [ ...ctx.strings ];

            const missingSbOverwrite: ReplayRecording =
            {
                ...f2NoStrings,
                fn : 2,
                s  : [ 'corrupted-slot-0' ]
            };
            delete missingSbOverwrite.sb;

            const lowerSbOverwrite: ReplayRecording =
            {
                ...f2NoStrings,
                fn : 2,
                sb : Math.max( 0, originalStrings.length - 1 ),
                s  : [ 'corrupted-earlier-slot' ]
            };

            // Assert
            expect( originalStrings.length ).toBeGreaterThan( 1 );
            expect(() => decodeReplayFrame( missingSbOverwrite, ctx )).toThrow( /stringBase/i );
            expect(() => decodeReplayFrame( lowerSbOverwrite, ctx )).toThrow( /stringBase/i );
            expect( ctx.strings ).toEqual( originalStrings );

            const decodedNoStrings = decodeReplayFrame( f2NoStrings, ctx );
            expect( decodedNoStrings.events ).toHaveLength( 1 );
            expect( ctx.strings ).toEqual( originalStrings );
        });

        it( 'keeps ingestContiguousReplayFrame atomic when a later buffered frame throws during drain (including across session switch)', () =>
        {
            // Arrange
            const dict = createSessionDictionaryState();
            const f1   = encodeReplayFrame( createSampleDecodedFrame({
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-drain-atomic',
                frameNumber     : 1,
                sessionOffsetMs : 0
            }), dict );
            const f2 = encodeReplayFrame( createSampleDecodedFrame({
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-drain-atomic',
                frameNumber     : 2,
                sessionOffsetMs : 500,
                styles          : { 1 : { bg : 'rgb(15, 23, 42)', color : 'rgb(255, 255, 255)' }, 2 : { bg : 'rgb(34, 197, 94)' } },
                events          : [
                    {
                        type      : REPLAY_EVENT_TYPE.PATCH,
                        timestamp : 20,
                        upserts   : [ createBaseBox({ id : 2, styleId : 2, text : 'ValidFrame2' }) ],
                        moves     : [],
                        removals  : []
                    }
                ]
            }), dict );
            const f3Valid = encodeReplayFrame( createSampleDecodedFrame({
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-drain-atomic',
                frameNumber     : 3,
                sessionOffsetMs : 1000,
                events          : [ { type : REPLAY_EVENT_TYPE.POINTER, timestamp : 30, x : 44, y : 55 } ]
            }), dict );
            const f3Corrupt: ReplayRecording =
            {
                ...f3Valid,
                sy : [ [ 99, 99 ] ]
            };

            const ctx = createReplayDecodeContext();
            ingestContiguousReplayFrame( f2, ctx );
            ingestContiguousReplayFrame( f3Corrupt, ctx );

            // Act & Assert: draining fn=1 fails on buffered fn=3 without mutating ctx or losing fn=1/fn=2
            expect(() => ingestContiguousReplayFrame( f1, ctx )).toThrow( /cycl/i );
            expect( ctx.nextExpectedFrameNumber ).toBe( 1 );
            expect( ctx.strings ).toEqual([]);
            expect( ctx.styles ).toEqual({});
            expect( ctx.pendingFrames.has( 2 )).toBe( true );
            expect( ctx.pendingFrames.has( 3 )).toBe( true );

            // Replacing bad fn=3 and retrying fn=1 drains all of [1, 2, 3]
            ctx.pendingFrames.delete( 3 );
            ingestContiguousReplayFrame( f3Valid, ctx );
            const drained = ingestContiguousReplayFrame( f1, ctx );
            expect( drained.map(( d ) => d.frameNumber )).toEqual([ 1, 2, 3 ]);
            expect( ctx.nextExpectedFrameNumber ).toBe( 4 );
            expect( ctx.pendingFrames.size ).toBe( 0 );

            // Session switch with a corrupt staged fn=2 does not retire the current session
            const nextDict = createSessionDictionaryState();
            const nextF1   = encodeReplayFrame( createSampleDecodedFrame({
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-drain-atomic-2',
                frameNumber     : 1,
                sessionOffsetMs : 0
            }), nextDict );
            const nextF2Corrupt: ReplayRecording =
            {
                ...f3Corrupt,
                sid : 'sess-drain-atomic-2',
                fn  : 2
            };

            ingestContiguousReplayFrame( nextF2Corrupt, ctx );
            expect(() => ingestContiguousReplayFrame( nextF1, ctx )).toThrow( /cycl/i );
            expect( ctx.sessionId ).toBe( 'sess-drain-atomic' );
            expect( ctx.nextExpectedFrameNumber ).toBe( 4 );
        });

        it( 'updates sessionId and resets deduplication on ring-buffer (m === 1) session switches', () =>
        {
            // Arrange
            const ctx      = createReplayDecodeContext();
            const makeRing = ( sid: string, fn: number ): ReplayRecording =>
                encodeReplayFrame( createSampleDecodedFrame({
                    mode            : REPLAY_CAPTURE_MODE.RING_BUFFER,
                    sessionId       : sid,
                    frameNumber     : fn,
                    sessionOffsetMs : fn * 100
                }));

            // Act
            const a1    = ingestContiguousReplayFrame( makeRing( 'ring-sess-A', 1 ), ctx );
            const a1Dup = ingestContiguousReplayFrame( makeRing( 'ring-sess-A', 1 ), ctx );
            const b1    = ingestContiguousReplayFrame( makeRing( 'ring-sess-B', 1 ), ctx );
            const b1Dup = ingestContiguousReplayFrame( makeRing( 'ring-sess-B', 1 ), ctx );
            const b2    = ingestContiguousReplayFrame( makeRing( 'ring-sess-B', 2 ), ctx );
            const b2Dup = ingestContiguousReplayFrame( makeRing( 'ring-sess-B', 2 ), ctx );

            // Assert
            expect( a1 ).toHaveLength( 1 );
            expect( a1Dup ).toEqual([]);
            expect( b1 ).toHaveLength( 1 );
            expect( b1[ 0 ]?.sessionId ).toBe( 'ring-sess-B' );
            expect( ctx.sessionId ).toBe( 'ring-sess-B' );
            expect( b1Dup ).toEqual([]);
            expect( b2 ).toHaveLength( 1 );
            expect( b2[ 0 ]?.frameNumber ).toBe( 2 );
            expect( b2Dup ).toEqual([]);
        });

        it( 'round-trips VisualBox.inline via bit 20 while keeping legacy v3 boxes without bit 20 backward-compatible', () =>
        {
            // Arrange
            const inlineBox = createBaseBox({
                id          : 12,
                tag         : 'code',
                parentId    : 10,
                interactive : true,
                inline      : true,
                text        : 'div#wrap'
            });
            const plainBox = createBaseBox({
                id   : 10,
                tag  : 'p',
                text : '\uFFFC is pruned'
            });
            const frame = createSampleDecodedFrame({
                events : [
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
                        boxes         : [ plainBox, inlineBox ]
                    }
                ]
            });

            // Act
            const wire    = encodeReplayFrame( frame );
            const decoded = decodeReplayFrame( wire );
            const snap    = decoded.events[ 0 ] as ReplaySnapshotEvent;
            const rawSnap = wire.e[ 0 ] as unknown[];
            const rawList = rawSnap[ 7 ] as unknown[][];
            const plainFlags  = rawList[ 0 ]![ 8 ] as number;
            const inlineFlags = rawList[ 1 ]![ 8 ] as number;

            // Assert
            expect( plainFlags & ( 1 << 20 )).toBe( 0 );
            expect( inlineFlags & ( 1 << 20 )).toBe( 1 << 20 );
            expect( snap.boxes[ 0 ]?.inline ).toBeUndefined();
            expect( snap.boxes[ 0 ]?.text ).toBe( '\uFFFC is pruned' );
            expect( snap.boxes[ 1 ]?.inline ).toBe( true );
            expect( snap.boxes[ 1 ]?.interactive ).toBe( true );
            expect( snap.boxes[ 1 ]?.parentId ).toBe( 10 );
            expect( snap.boxes[ 1 ]?.text ).toBe( 'div#wrap' );
        });

        it( 'resets decodeContext dictionary cleanly on mid-session full-page-reload keyframe (fn > 1, sb === undefined, snapshot) while preserving explicit sb mismatch protection', () =>
        {
            // Arrange: Page 1 emits fn 1 + fn 2 using dict1
            const dict1 = createSessionDictionaryState();
            const p1Fn1 = encodeReplayFrame( createSampleDecodedFrame({
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-multipage',
                frameNumber     : 1,
                sessionOffsetMs : 0,
                rootStyle       : { color : 'rgb(10, 20, 30)' },
                styles          : { 1 : { bg : 'rgb(15, 23, 42)', color : 'rgb(255, 255, 255)' } },
                events          : [
                    {
                        type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                        timestamp     : 0,
                        viewportW     : 800,
                        viewportH     : 600,
                        scrollX       : 0,
                        scrollY       : 0,
                        background    : '#111111',
                        totalDomNodes : 4,
                        skippedNodes  : 0,
                        boxes         : [ createBaseBox({ id : 1, styleId : 1, text : 'Page 1 Hero' }) ]
                    }
                ]
            }), dict1 );

            const p1Fn2 = encodeReplayFrame( createSampleDecodedFrame({
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-multipage',
                frameNumber     : 2,
                sessionOffsetMs : 1000,
                styles          : { 1 : { bg : 'rgb(15, 23, 42)', color : 'rgb(255, 255, 255)' }, 2 : { bg : 'rgb(34, 197, 94)' } },
                events          : [
                    {
                        type      : REPLAY_EVENT_TYPE.PATCH,
                        timestamp : 200,
                        upserts   : [ createBaseBox({ id : 2, styleId : 2, text : 'Page 1 Updated' }) ],
                        moves     : [],
                        removals  : []
                    }
                ]
            }), dict1 );

            // Page 2 starts a fresh ReplayRecorder with a brand-new dictionary (dict2) but continuous fn 3 + fn 4
            const dict2 = createSessionDictionaryState();
            const p2Fn3 = encodeReplayFrame( createSampleDecodedFrame({
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-multipage',
                frameNumber     : 3,
                sessionOffsetMs : 3000,
                rootStyle       : { color : 'rgb(240, 240, 240)' },
                styles          : { 1 : { bg : 'rgb(59, 130, 246)', color : 'rgb(255, 255, 255)' } },
                events          : [
                    {
                        type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                        timestamp     : 0,
                        viewportW     : 800,
                        viewportH     : 600,
                        scrollX       : 0,
                        scrollY       : 0,
                        background    : '#222222',
                        totalDomNodes : 2,
                        skippedNodes  : 0,
                        boxes         : [ createBaseBox({ id : 10, styleId : 1, text : 'Page 2 Checkout' }) ]
                    }
                ]
            }), dict2 );

            const p2Fn4 = encodeReplayFrame( createSampleDecodedFrame({
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId       : 'sess-multipage',
                frameNumber     : 4,
                sessionOffsetMs : 4000,
                styles          : { 1 : { bg : 'rgb(59, 130, 246)', color : 'rgb(255, 255, 255)' }, 2 : { bg : 'rgb(239, 68, 68)' } },
                events          : [
                    {
                        type      : REPLAY_EVENT_TYPE.PATCH,
                        timestamp : 150,
                        upserts   : [ createBaseBox({ id : 11, styleId : 2, text : 'Page 2 Receipt' }) ],
                        moves     : [],
                        removals  : []
                    }
                ]
            }), dict2 );

            // Act: ingest all 4 frames through ingestContiguousReplayFrame on one shared decodeContext
            const ctx = createReplayDecodeContext();
            const d1  = ingestContiguousReplayFrame( p1Fn1, ctx );
            const d2  = ingestContiguousReplayFrame( p1Fn2, ctx );
            const d3  = ingestContiguousReplayFrame( p2Fn3, ctx );
            const d4  = ingestContiguousReplayFrame( p2Fn4, ctx );

            // Explicit sb: 0 corruption on a snapshot frame MUST still throw
            const explicitZeroSb: ReplayRecording = { ...p2Fn3, fn : 5, sb : 0 };

            // Assert
            expect( p2Fn3.sb ).toBeUndefined();
            expect( p2Fn4.sb ).toBeGreaterThan( 0 );
            expect( d1 ).toHaveLength( 1 );
            expect( d2 ).toHaveLength( 1 );
            expect( d3 ).toHaveLength( 1 );
            expect( d4 ).toHaveLength( 1 );
            expect( d1[ 0 ]!.dictReset ).toBeUndefined();
            expect( d2[ 0 ]!.dictReset ).toBeUndefined();
            expect( d3[ 0 ]!.dictReset ).toBe( true );
            expect( d4[ 0 ]!.dictReset ).toBeUndefined();

            const snap1  = d1[ 0 ]!.events[ 0 ] as ReplaySnapshotEvent;
            const snap2  = d3[ 0 ]!.events[ 0 ] as ReplaySnapshotEvent;
            const patch2 = d4[ 0 ]!.events[ 0 ] as ReplayPatchEvent;

            expect( snap1.boxes[ 0 ]?.text ).toBe( 'Page 1 Hero' );
            expect( snap2.background ).toBe( '#222222' );
            expect( snap2.boxes[ 0 ]?.text ).toBe( 'Page 2 Checkout' );
            expect( d3[ 0 ]!.styles[ 1 ]?.bg ).toBe( 'rgb(59, 130, 246)' );
            expect( d3[ 0 ]!.rootStyle?.color ).toBe( 'rgb(240, 240, 240)' );
            expect( patch2.upserts[ 0 ]?.text ).toBe( 'Page 2 Receipt' );
            expect( d4[ 0 ]!.styles[ 2 ]?.bg ).toBe( 'rgb(239, 68, 68)' );
            expect(() => decodeReplayFrame( explicitZeroSb, ctx )).toThrow( /stringBase/i );
        });

        it( 'round-trips VisualBox.rangeBounds via bit 21 and textFillColor at append-only style index 45', () =>
        {
            const frame = createSampleDecodedFrame({
                styles :
                {
                    1 : {
                        bgImage       : 'linear-gradient(90deg, #0ea5e9, #6366f1)',
                        bgClip        : 'text',
                        textFillColor : 'transparent'
                    }
                },
                events : [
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
                            createBaseBox({
                                id          : 1,
                                tag         : 'input',
                                inputType   : 'range',
                                value       : '500',
                                rangeBounds : '0|1000|10',
                                styleId     : 1
                            })
                        ]
                    }
                ]
            });

            const wire    = encodeReplayFrame( frame );
            const decoded = decodeReplayFrame( wire );
            const snap    = decoded.events[ 0 ] as ReplaySnapshotEvent;

            expect( decoded.styles[ 1 ]?.textFillColor ).toBe( 'transparent' );
            expect( snap.boxes[ 0 ]?.rangeBounds ).toBe( '0|1000|10' );
        });

        it( 'round-trips Phase R2 box flags (clipX/clipY bits 22..23, multiple bit 24) and all 22 appended style keys with full v3 backwards compatibility', () =>
        {
            // Arrange
            const fullStyle = createFullPropStyle();
            const frame     = createSampleDecodedFrame({
                styles : { 1 : fullStyle },
                events : [
                    {
                        type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                        timestamp     : 0,
                        viewportW     : 1024,
                        viewportH     : 768,
                        scrollX       : 0,
                        scrollY       : 0,
                        background    : '#ffffff',
                        totalDomNodes : 3,
                        skippedNodes  : 0,
                        boxes         : [
                            createBaseBox({
                                id    : 1,
                                tag   : 'div',
                                clipX : true,
                                clipY : false
                            }),
                            createBaseBox({
                                id          : 2,
                                tag         : 'select',
                                multiple    : true,
                                rangeBounds : '4',
                                text        : '\u0001Alpha\nBeta'
                            })
                        ]
                    }
                ]
            });

            // Act
            const wire    = encodeReplayFrame( frame );
            const decoded = decodeReplayFrame( wire );
            const snap    = decoded.events[ 0 ] as ReplaySnapshotEvent;

            // Legacy v3 frame simulation: drop style keys >= 46 from the encoded wire style tuple [styleId, ext, p0, v0, ...]
            const legacyWire = structuredClone( wire );
            const firstTuple = legacyWire.sy?.[ 0 ];

            if( firstTuple )
            {
                const trimmed: number[] = [ firstTuple[ 0 ], firstTuple[ 1 ] ] as number[];

                for( let i = 2; i + 1 < firstTuple.length; i += 2 )
                {
                    if( Number( firstTuple[ i ]) < 46 )
                    {
                        trimmed.push( Number( firstTuple[ i ]), Number( firstTuple[ i + 1 ]));
                    }
                }

                legacyWire.sy![ 0 ] = trimmed as typeof firstTuple;
            }

            const legacyDecoded = decodeReplayFrame( legacyWire );

            // Assert
            expect( decoded.styles[ 1 ]).toEqual( fullStyle );
            expect( snap.boxes[ 0 ]?.clipX ).toBe( true );
            expect( snap.boxes[ 0 ]?.clipY ).toBeUndefined();
            expect( snap.boxes[ 0 ]?.clip ).toBeUndefined();
            expect( snap.boxes[ 1 ]?.multiple ).toBe( true );
            expect( snap.boxes[ 1 ]?.rangeBounds ).toBe( '4' );
            expect( legacyDecoded.styles[ 1 ]?.textFillColor ).toBe( 'transparent' );
            expect( legacyDecoded.styles[ 1 ]?.maskImage ).toBeUndefined();
            expect( legacyDecoded.styles[ 1 ]?.placeholderColor ).toBeUndefined();
        });

        it( 'clears stale continuous dictionary/pending state and retires old session when switching to a ring-buffer frame', () =>
        {
            // Arrange
            const ctx  = createReplayDecodeContext();
            const dict = createSessionDictionaryState();
            const f1   = encodeReplayFrame( createSampleDecodedFrame({
                sessionId   : 'sess-cont-old',
                mode        : REPLAY_CAPTURE_MODE.CONTINUOUS,
                frameNumber : 1,
                rootStyle   : { color : 'rgb(10, 20, 30)' }
            }), dict );
            const f3 = encodeReplayFrame( createSampleDecodedFrame({
                sessionId   : 'sess-cont-old',
                mode        : REPLAY_CAPTURE_MODE.CONTINUOUS,
                frameNumber : 3
            }), dict );
            const ringFrame = encodeReplayFrame( createSampleDecodedFrame({
                sessionId   : 'sess-ring-new',
                mode        : REPLAY_CAPTURE_MODE.RING_BUFFER,
                frameNumber : 1
            }) );

            // Act
            const first = ingestContiguousReplayFrame( f1, ctx );
            const parked = ingestContiguousReplayFrame( f3, ctx );
            const switched = ingestContiguousReplayFrame( ringFrame, ctx );
            const staleAfterSwitch = ingestContiguousReplayFrame( f3, ctx );

            // Assert
            expect( first ).toHaveLength( 1 );
            expect( parked ).toHaveLength( 0 );
            expect( ctx.pendingFrames.size ).toBe( 0 );
            expect( ctx.strings ).toEqual([]);
            expect( ctx.styles ).toEqual({});
            expect( ctx.rootStyle ).toBeUndefined();
            expect( ctx.nextExpectedFrameNumber ).toBe( 1 );
            expect( ctx.sessionId ).toBe( 'sess-ring-new' );
            expect( switched ).toHaveLength( 1 );
            expect( staleAfterSwitch ).toHaveLength( 0 );
        });
    });
});
