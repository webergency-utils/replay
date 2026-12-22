import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeReplayFrame, estimateCompactStyleBytes } from '../codec';
import
{
    DEFAULT_BANNER_DURATION_MS,
    REPLAY_CAPTURE_MODE,
    REPLAY_EVENT_TYPE,
    REPLAY_FLAW_KIND,
    REPLAY_FLAW_PRIORITY,
    REPLAY_PROTOCOL_VERSION,
    REPLAY_WIRE_MODE
}
    from '../constants';
import
{
    AdaptiveKeyframer,
    RollingRingBuffer,
    StateFolder,
    buildKeyframeIndex,
    computeRecordingDuration,
    evaluateCssEasing,
    findNearestKeyframeIndex,
    buildSnapshotFromFolded,
    foldEventsToState,
    interpolateAnimationKeyframeAt,
    pickReferencedStyles,
    sliceAnimationAtCutoff
}
    from '../state-folder';
import { measureUtf8Bytes } from '../styles';
import type
{
    ReplayAnimationEvent,
    ReplayClickEvent,
    ReplayErrorEvent,
    ReplayEvent,
    ReplayFlawEvent,
    ReplayHoverEvent,
    ReplayInputEvent,
    ReplayPatchEvent,
    ReplayPointerEvent,
    ReplayResizeEvent,
    ReplayScrollEvent,
    ReplaySnapshotEvent,
    VisualBox,
    VisualStyleRecord
}
    from '../types';

function createBox( overrides: Partial<VisualBox> & { id : number }): VisualBox
{
    const { id, ...rest } = overrides;

    return {
        id      : id,
        tag     : rest.tag ?? 'div',
        x       : rest.x ?? 10,
        y       : rest.y ?? 20,
        w       : rest.w ?? 100,
        h       : rest.h ?? 40,
        styleId : rest.styleId ?? 1,
        order   : rest.order ?? id,
        ...rest
    };
}

function createSnapshot( timestamp: number, boxes: VisualBox[], overrides: Partial<ReplaySnapshotEvent> = {}): ReplaySnapshotEvent
{
    return {
        type          : REPLAY_EVENT_TYPE.SNAPSHOT,
        timestamp     : timestamp,
        viewportW     : overrides.viewportW ?? 1280,
        viewportH     : overrides.viewportH ?? 800,
        scrollX       : overrides.scrollX ?? 0,
        scrollY       : overrides.scrollY ?? 0,
        background    : overrides.background ?? 'rgb(255, 255, 255)',
        boxes         : boxes,
        totalDomNodes : overrides.totalDomNodes ?? Math.max( 10, boxes.length * 2 ),
        skippedNodes  : overrides.skippedNodes ?? 3
    };
}

describe( 'state-folder (U4)', () =>
{
    beforeEach(() =>
    {
        vi.clearAllMocks();
    });

    afterEach(() =>
    {
        vi.restoreAllMocks();
    });

    describe( 'computeRecordingDuration', () =>
    {
        it( 'returns 0 for an empty event stream', () =>
        {
            // Arrange
            const events: ReplayEvent[] = [];

            // Act
            const duration = computeRecordingDuration( events );

            // Assert
            expect( duration ).toBe( 0 );
        });

        it( 'accounts for animation timestamp plus duration so a 0..5000ms animation yields 5000ms', () =>
        {
            // Arrange
            const snapshot = createSnapshot( 0, [ createBox({ id : 1 }) ]);
            const animation: ReplayAnimationEvent =
            {
                type      : REPLAY_EVENT_TYPE.ANIMATION,
                targetId  : 1,
                timestamp : 0,
                duration  : 5000,
                easing    : 'linear',
                keyframes :
                [
                    { offset : 0, opacity : '1', x : 0 },
                    { offset : 1, opacity : '0', x : 300 }
                ]
            };

            // Act
            const singleAnimDuration = computeRecordingDuration([ snapshot, animation ]);
            const trailingPointerDuration = computeRecordingDuration([
                snapshot,
                animation,
                { type : REPLAY_EVENT_TYPE.POINTER, timestamp : 6400, x : 50, y : 60 }
            ]);

            // Assert
            expect( singleAnimDuration ).toBe( 5000 );
            expect( trailingPointerDuration ).toBe( 6400 );
        });
    });

    describe( 'interpolateAnimationKeyframeAt', () =>
    {
        it( 'linearly interpolates geometry, opacity, hex/rgb/rgba colors, and matching transform functions', () =>
        {
            // Arrange
            const animation: ReplayAnimationEvent =
            {
                type      : REPLAY_EVENT_TYPE.ANIMATION,
                targetId  : 1,
                timestamp : 1000,
                duration  : 2000,
                easing    : 'linear',
                keyframes :
                [
                    {
                        offset    : 0,
                        opacity   : '1',
                        x         : 0,
                        y         : 20,
                        w         : 100,
                        h         : 50,
                        bg        : '#000000',
                        color     : 'rgba(255, 0, 0, 0.2)',
                        transform : 'translate3d(0px, 20px, 0px) scale(1)'
                    },
                    {
                        offset    : 1,
                        opacity   : '0',
                        x         : 200,
                        y         : 60,
                        w         : 300,
                        h         : 90,
                        bg        : '#ffffff',
                        color     : 'rgba(0, 200, 100, 0.8)',
                        transform : 'translate3d(100px, 60px, 0px) scale(2)'
                    }
                ]
            };

            // Act
            const midpoint = interpolateAnimationKeyframeAt( animation, 2000 );

            // Assert
            expect( midpoint.offset ).toBe( 0.5 );
            expect( midpoint.opacity ).toBe( '0.5' );
            expect( midpoint.x ).toBe( 100 );
            expect( midpoint.y ).toBe( 40 );
            expect( midpoint.w ).toBe( 200 );
            expect( midpoint.h ).toBe( 70 );
            expect( midpoint.bg ).toBe( 'rgb(128, 128, 128)' );
            expect( midpoint.color ).toBe( 'rgba(128, 100, 50, 0.5)' );
            expect( midpoint.transform ).toBe( 'translate3d(50px, 40px, 0px) scale(1.5)' );
        });

        it( 'snaps filter and box-shadow keyframes discretely at the midpoint instead of blending incompatible strings', () =>
        {
            // Arrange
            const animation: ReplayAnimationEvent =
            {
                type      : REPLAY_EVENT_TYPE.ANIMATION,
                targetId  : 1,
                timestamp : 0,
                duration  : 1000,
                easing    : 'linear',
                keyframes :
                [
                    { offset : 0, filter : 'blur(0px)', shadow : 'none' },
                    { offset : 1, filter : 'blur(8px)', shadow : '0px 4px 8px rgba(0, 0, 0, 0.5)' }
                ]
            };

            // Act
            const early = interpolateAnimationKeyframeAt( animation, 400 );
            const late  = interpolateAnimationKeyframeAt( animation, 600 );

            // Assert
            expect( early.filter ).toBe( 'blur(0px)' );
            expect( early.shadow ).toBe( 'none' );
            expect( late.filter ).toBe( 'blur(8px)' );
            expect( late.shadow ).toBe( '0px 4px 8px rgba(0, 0, 0, 0.5)' );
        });

        it( 'solves CSS named easings and custom cubic-bezier curves and snaps non-interpolable discrete strings', () =>
        {
            // Arrange
            const easeInAnim: ReplayAnimationEvent =
            {
                type      : REPLAY_EVENT_TYPE.ANIMATION,
                targetId  : 1,
                timestamp : 0,
                duration  : 1000,
                easing    : 'ease-in',
                keyframes :
                [
                    { offset : 0, x : 0, transform : 'translateX(0px)', bg : 'var(--surface-a)' },
                    { offset : 1, x : 100, transform : 'rotate(90deg)', bg : 'var(--surface-b)' }
                ]
            };
            const easeOutAnim: ReplayAnimationEvent =
            {
                ...easeInAnim,
                easing : 'ease-out'
            };
            const bezierAnim: ReplayAnimationEvent =
            {
                ...easeInAnim,
                easing : 'cubic-bezier(0.2, 0.8, 0.2, 1)'
            };

            // Act
            const midEaseIn = interpolateAnimationKeyframeAt( easeInAnim, 500 );
            const lateEaseIn = interpolateAnimationKeyframeAt( easeInAnim, 900 );
            const midEaseOut = interpolateAnimationKeyframeAt( easeOutAnim, 500 );
            const midBezier = interpolateAnimationKeyframeAt( bezierAnim, 500 );

            // Assert
            expect( midEaseIn.x! ).toBeLessThan( 40 );
            expect( midEaseOut.x! ).toBeGreaterThan( 60 );
            expect( midBezier.x! ).toBeGreaterThan( 75 );
            expect( midEaseIn.transform ).toBe( 'translateX(0px)' );
            expect( midEaseIn.bg ).toBe( 'var(--surface-a)' );
            expect( lateEaseIn.transform ).toBe( 'rotate(90deg)' );
            expect( lateEaseIn.bg ).toBe( 'var(--surface-b)' );
        });

        it( 'handles multi-stop keyframes and clamped out-of-range or zero-duration timestamps', () =>
        {
            // Arrange
            const multiStop: ReplayAnimationEvent =
            {
                type      : REPLAY_EVENT_TYPE.ANIMATION,
                targetId  : 2,
                timestamp : 100,
                duration  : 400,
                easing    : 'ease-in-out',
                keyframes :
                [
                    { offset : 0, x : 0, color : '#f00' },
                    { offset : 0.5, x : 50, color : '#0f0' },
                    { offset : 1, x : 250, color : '#00f' }
                ]
            };
            const zeroDur: ReplayAnimationEvent =
            {
                ...multiStop,
                duration : 0
            };

            // Act
            const beforeStart = interpolateAnimationKeyframeAt( multiStop, 0 );
            const exactMid = interpolateAnimationKeyframeAt( multiStop, 300 );
            const afterEnd = interpolateAnimationKeyframeAt( multiStop, 900 );
            const instant = interpolateAnimationKeyframeAt( zeroDur, 100 );

            // Assert
            expect( beforeStart.x ).toBe( 0 );
            expect( exactMid.x ).toBeCloseTo( 50, 1 );
            expect( exactMid.color ).toBe( 'rgb(0, 255, 0)' );
            expect( afterEnd.x ).toBe( 250 );
            expect( instant.x ).toBe( 250 );
        });

        it( 'covers transparent/4-hex/8-hex/slash-rgb colors, zero-unit and mismatched-unit transforms, step/ease easings, and unsorted/empty keyframes', () =>
        {
            // Arrange
            const richAnim: ReplayAnimationEvent =
            {
                type      : REPLAY_EVENT_TYPE.ANIMATION,
                targetId  : 3,
                timestamp : 0,
                duration  : 1000,
                easing    : 'ease',
                keyframes :
                [
                    {
                        offset    : 1,
                        bg        : '#00ff0080',
                        color     : 'rgb(0 100 200 / 0.6)',
                        transform : 'translate(100px, 50px)',
                        opacity   : 'auto'
                    },
                    {
                        offset    : 0,
                        bg        : 'transparent',
                        color     : '#f008',
                        transform : 'translate(0, 0)',
                        opacity   : 'inherit'
                    }
                ]
            };
            const unitMismatchAnim: ReplayAnimationEvent =
            {
                type      : REPLAY_EVENT_TYPE.ANIMATION,
                targetId  : 3,
                timestamp : 0,
                duration  : 1000,
                easing    : 'cubic-bezier(1, 0, 1, 1)',
                keyframes :
                [
                    { offset : 0, transform : 'translateX(10px)' },
                    { offset : 1, transform : 'translateX(50%)' }
                ]
            };
            const emptyKfAnim: ReplayAnimationEvent =
            {
                type      : REPLAY_EVENT_TYPE.ANIMATION,
                targetId  : 3,
                timestamp : 0,
                duration  : 1000,
                easing    : 'unknown-easing',
                keyframes : []
            };
            const singleKfAnim: ReplayAnimationEvent =
            {
                type      : REPLAY_EVENT_TYPE.ANIMATION,
                targetId  : 3,
                timestamp : 0,
                duration  : 1000,
                easing    : 'linear',
                keyframes : [ { offset : 0.5, x : 42, transform : 'none' } ]
            };

            // Act
            const midRich = interpolateAnimationKeyframeAt( richAnim, 500 );
            const midMismatch = interpolateAnimationKeyframeAt( unitMismatchAnim, 200 );
            const emptyResult = interpolateAnimationKeyframeAt( emptyKfAnim, 250 );
            const singleResult = interpolateAnimationKeyframeAt( singleKfAnim, 750 );
            const stepStartVal = evaluateCssEasing( 'step-start', 0.3 );
            const stepEndVal = evaluateCssEasing( 'step-end', 0.7 );

            // Assert
            expect( midRich.bg ).toContain( 'rgba(' );
            expect( midRich.color ).toContain( 'rgba(' );
            expect( midRich.transform ).toContain( 'px' );
            expect( midRich.opacity ).toBe( 'auto' );
            expect( midMismatch.transform ).toBe( 'translateX(10px)' );
            expect( emptyResult ).toEqual({ offset : 0.25 });
            expect( singleResult.x ).toBe( 42 );
            expect( stepStartVal ).toBe( 1 );
            expect( stepEndVal ).toBe( 0 );
        });

        it( 'interpolates 2D matrix(...) transforms via polar decomposition so 0deg to 180deg midpoint rotates smoothly through 90deg at unit scale (U2)', () =>
        {
            // Arrange
            const halfTurnMatrixAnim: ReplayAnimationEvent =
            {
                type      : REPLAY_EVENT_TYPE.ANIMATION,
                targetId  : 11,
                timestamp : 0,
                duration  : 1000,
                easing    : 'linear',
                keyframes :
                [
                    { offset : 0, transform : 'matrix(1, 0, 0, 1, 0, 0)' },
                    { offset : 1, transform : 'matrix(-1, 0, 0, -1, 0, 0)' }
                ]
            };
            const mixedMatrixRotateAnim: ReplayAnimationEvent =
            {
                type      : REPLAY_EVENT_TYPE.ANIMATION,
                targetId  : 12,
                timestamp : 0,
                duration  : 1000,
                easing    : 'linear',
                keyframes :
                [
                    { offset : 0, transform : 'matrix(2, 0, 0, 2, 10, 20)' },
                    { offset : 1, transform : 'translate(30px, 60px) rotate(90deg) scale(2)' }
                ]
            };

            // Act
            const midHalfTurn = interpolateAnimationKeyframeAt( halfTurnMatrixAnim, 500 );
            const midMixed    = interpolateAnimationKeyframeAt( mixedMatrixRotateAnim, 500 );

            // Assert
            expect( midHalfTurn.transform ).toBeDefined();
            expect( midHalfTurn.transform ).not.toBe( 'matrix(0, 0, 0, 0, 0, 0)' );

            const matrixMatch = /^matrix\(([^)]+)\)$/.exec( midHalfTurn.transform ?? '' );
            expect( matrixMatch ).not.toBeNull();

            const nums   = ( matrixMatch?.[ 1 ] ?? '' ).split( ',' ).map(( s ) => Number( s.trim()));
            const scaleX = Math.hypot( nums[ 0 ] ?? 0, nums[ 1 ] ?? 0 );
            const scaleY = Math.hypot( nums[ 2 ] ?? 0, nums[ 3 ] ?? 0 );
            const angle  = Math.abs( Math.atan2( nums[ 1 ] ?? 0, nums[ 0 ] ?? 0 ) * ( 180 / Math.PI ));

            expect( scaleX ).toBeCloseTo( 1, 3 );
            expect( scaleY ).toBeCloseTo( 1, 3 );
            expect( angle ).toBeCloseTo( 90, 2 );

            const mixedMatch = /^matrix\(([^)]+)\)$/.exec( midMixed.transform ?? '' );
            expect( mixedMatch ).not.toBeNull();

            const mixedNums = ( mixedMatch?.[ 1 ] ?? '' ).split( ',' ).map(( s ) => Number( s.trim()));
            expect( Math.hypot( mixedNums[ 0 ] ?? 0, mixedNums[ 1 ] ?? 0 )).toBeCloseTo( 2, 3 );
            expect( mixedNums[ 4 ]).toBeCloseTo( 20, 2 );
            expect( mixedNums[ 5 ]).toBeCloseTo( 40, 2 );
        });

        it( 'evaluates cyclic periodMs loops and alternating pulse waveforms (opacity 1 -> 0.4 -> 1 -> 0.4) at quarter, half, three-quarter, and resting timestamps (KTD6, U2)', () =>
        {
            // Arrange
            const pulseLoop: ReplayAnimationEvent =
            {
                type      : REPLAY_EVENT_TYPE.ANIMATION,
                targetId  : 14,
                timestamp : 0,
                duration  : 1500,
                periodMs  : 500,
                alternate : true,
                easing    : 'linear',
                keyframes :
                [
                    { offset : 0, opacity : '1', x : 0 },
                    { offset : 1, opacity : '0.4', x : 60 }
                ]
            };

            // Act
            const atStart        = interpolateAnimationKeyframeAt( pulseLoop, 0 );
            const atQuarterCycle = interpolateAnimationKeyframeAt( pulseLoop, 250 );
            const atHalfCycle    = interpolateAnimationKeyframeAt( pulseLoop, 500 );
            const atThreeQuarter = interpolateAnimationKeyframeAt( pulseLoop, 750 );
            const atFullCycle    = interpolateAnimationKeyframeAt( pulseLoop, 1000 );
            const atRestingEnd   = interpolateAnimationKeyframeAt( pulseLoop, 1500 );

            // Assert
            expect( atStart.opacity ).toBe( '1' );
            expect( atStart.x ).toBe( 0 );
            expect( atQuarterCycle.opacity ).toBe( '0.7' );
            expect( atQuarterCycle.x ).toBe( 30 );
            expect( atHalfCycle.opacity ).toBe( '0.4' );
            expect( atHalfCycle.x ).toBe( 60 );
            expect( atThreeQuarter.opacity ).toBe( '0.7' );
            expect( atThreeQuarter.x ).toBe( 30 );
            expect( atFullCycle.opacity ).toBe( '1' );
            expect( atFullCycle.x ).toBe( 0 );
            expect( atRestingEnd.opacity ).toBe( '0.4' );
            expect( atRestingEnd.x ).toBe( 60 );
        });
    });

    describe( 'AdaptiveKeyframer', () =>
    {
        it( 'requests zero keyframes over 90s of cursor/scroll activity, then requests one keyframe when a drawer mutates 250 boxes (Covers AE4)', () =>
        {
            // Arrange
            const keyframer = new AdaptiveKeyframer();
            const initialBoxes = Array.from({ length : 30 }, ( _, idx ) => createBox({ id : idx + 1 }));
            const initialSnapshot = createSnapshot( 0, initialBoxes );
            let requestedKeyframes = 0;

            // Act
            const snapTriggered = keyframer.recordEvent( initialSnapshot, initialBoxes.length );

            for( let t = 50; t <= 90000; t += 50 )
            {
                const pointerEv: ReplayPointerEvent =
                {
                    type      : REPLAY_EVENT_TYPE.POINTER,
                    timestamp : t,
                    x         : ( t / 50 ) % 800,
                    y         : 200
                };

                if( keyframer.recordEvent( pointerEv, initialBoxes.length ))
                {
                    requestedKeyframes += 1;
                }

                if( t % 250 === 0 )
                {
                    const scrollEv: ReplayScrollEvent =
                    {
                        type      : REPLAY_EVENT_TYPE.SCROLL,
                        timestamp : t,
                        scrollX   : 0,
                        scrollY   : t % 1200
                    };

                    if( keyframer.recordEvent( scrollEv, initialBoxes.length ))
                    {
                        requestedKeyframes += 1;
                    }
                }

                if( t % 1000 === 0 )
                {
                    const hoverEv: ReplayHoverEvent =
                    {
                        type       : REPLAY_EVENT_TYPE.HOVER,
                        timestamp  : t,
                        targetId   : 1,
                        hoveredIds : [ 1 ]
                    };

                    if( keyframer.recordEvent( hoverEv, initialBoxes.length ))
                    {
                        requestedKeyframes += 1;
                    }
                }
            }

            const calmPhaseKeyframes = requestedKeyframes;
            const drawerBoxes = Array.from({ length : 250 }, ( _, idx ) => createBox({ id : 100 + idx }));
            const drawerPatch: ReplayPatchEvent =
            {
                type      : REPLAY_EVENT_TYPE.PATCH,
                timestamp : 90100,
                upserts   : drawerBoxes,
                moves     : [],
                removals  : []
            };

            if( keyframer.recordEvent( drawerPatch, initialBoxes.length + drawerBoxes.length ))
            {
                requestedKeyframes += 1;
                keyframer.markKeyframeEmitted( 90100 );
            }

            const minorFollowupPatch: ReplayPatchEvent =
            {
                type      : REPLAY_EVENT_TYPE.PATCH,
                timestamp : 96000,
                upserts   : [],
                moves     : [ { id : 101, x : 12, y : 24, w : 100, h : 40, order : 101 } ],
                removals  : []
            };

            if( keyframer.recordEvent( minorFollowupPatch, initialBoxes.length + drawerBoxes.length ))
            {
                requestedKeyframes += 1;
            }

            // Assert
            expect( snapTriggered ).toBe( false );
            expect( calmPhaseKeyframes ).toBe( 0 );
            expect( requestedKeyframes ).toBe( 1 );
        });

        it( 'suppresses back-to-back keyframes within minCooldownMs (5000ms) and fires once cooldown elapses', () =>
        {
            // Arrange
            const keyframer = new AdaptiveKeyframer();
            keyframer.markKeyframeEmitted( 10000 );

            const heavyBurstAt12s: ReplayPatchEvent =
            {
                type      : REPLAY_EVENT_TYPE.PATCH,
                timestamp : 12000,
                upserts   : Array.from({ length : 260 }, ( _, idx ) => createBox({ id : idx + 1 })),
                moves     : [],
                removals  : []
            };
            const heavyBurstAt14s: ReplayPatchEvent =
            {
                type      : REPLAY_EVENT_TYPE.PATCH,
                timestamp : 14999,
                upserts   : [],
                moves     : [ { id : 1, x : 50, y : 50, w : 100, h : 40, order : 1 } ],
                removals  : []
            };
            const postCooldownMutationAt15s: ReplayPatchEvent =
            {
                type      : REPLAY_EVENT_TYPE.PATCH,
                timestamp : 15000,
                upserts   : [],
                moves     : [ { id : 2, x : 60, y : 60, w : 100, h : 40, order : 2 } ],
                removals  : []
            };

            // Act
            const triggerAt12s = keyframer.recordEvent( heavyBurstAt12s, 260 );
            const triggerAt14s = keyframer.recordEvent( heavyBurstAt14s, 260 );
            const triggerAt15s = keyframer.recordEvent( postCooldownMutationAt15s, 260 );

            // Assert
            expect( triggerAt12s ).toBe( false );
            expect( triggerAt14s ).toBe( false );
            expect( triggerAt15s ).toBe( true );
        });

        it( 'triggers on >=70% viewport turnover for pages with >=4 boxes while ignoring tiny 1-box pages and idle gaps >1000ms', () =>
        {
            // Arrange
            const keyframer = new AdaptiveKeyframer();
            keyframer.markKeyframeEmitted( 0 );

            // Act
            const singleBoxToggle = keyframer.recordEvent(
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 6000,
                    upserts   : [ createBox({ id : 1 }) ],
                    moves     : [],
                    removals  : []
                },
                1
            );

            keyframer.reset();

            const twentyBoxTurnover = keyframer.recordEvent(
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 6000,
                    upserts   : [],
                    moves     : Array.from({ length : 14 }, ( _, idx ) => ({
                        id    : idx + 1,
                        x     : 10,
                        y     : 10,
                        w     : 80,
                        h     : 30,
                        order : idx + 1
                    })),
                    removals : []
                },
                20
            );

            const activeCeilingKeyframer = new AdaptiveKeyframer({
                maxBoxDeltas             : 10000,
                maxViewportTurnoverRatio : 1,
                maxActiveMs              : 2000,
                minCooldownMs            : 1000,
                idleGapMs                : 1000
            });
            activeCeilingKeyframer.markKeyframeEmitted( 0 );

            const step1 = activeCeilingKeyframer.recordEvent(
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 1000,
                    upserts   : [],
                    moves     : [ { id : 1, x : 1, y : 1, w : 10, h : 10, order : 1 } ],
                    removals  : []
                },
                50
            );
            const step2AfterIdleGap = activeCeilingKeyframer.recordEvent(
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 5000,
                    upserts   : [],
                    moves     : [ { id : 1, x : 2, y : 2, w : 10, h : 10, order : 1 } ],
                    removals  : []
                },
                50
            );
            const step3ActiveAnim = activeCeilingKeyframer.recordEvent(
                {
                    type      : REPLAY_EVENT_TYPE.ANIMATION,
                    targetId  : 1,
                    timestamp : 5500,
                    duration  : 1600,
                    easing    : 'linear',
                    keyframes : [ { offset : 0, x : 2 }, { offset : 1, x : 40 } ]
                },
                50
            );

            // Assert
            expect( singleBoxToggle ).toBe( false );
            expect( twentyBoxTurnover ).toBe( true );
            expect( step1 ).toBe( false );
            expect( step2AfterIdleGap ).toBe( false );
            expect( step3ActiveAnim ).toBe( true );
        });
    });

    describe( 'RollingRingBuffer', () =>
    {
        it( 'folds 0..60000ms mutations, inputs, clicks, and scrolls into rolling anchor at t=90000ms, rebases to 30000ms, and prunes evicted styles', () =>
        {
            // Arrange
            const ring = new RollingRingBuffer( 30000 );
            const styles: Record<number, VisualStyleRecord> =
            {
                1 : { bg : 'rgb(15, 23, 42)', color : 'rgb(255, 255, 255)' },
                2 : { bg : 'rgb(239, 68, 68)' },
                3 : { bg : 'rgb(34, 197, 94)' },
                4 : { bg : 'rgb(59, 130, 246)' },
                5 : { bg : 'rgb(168, 85, 247)' }
            };

            const persistentBox = createBox({
                id           : 1,
                tag          : 'input',
                styleId      : 1,
                hoverStyleId : 4,
                value        : 'init',
                checked      : false
            });
            const scrollContainer = createBox({
                id         : 2,
                styleId    : 3,
                scrollLeft : 0,
                scrollTop  : 0
            });
            const ephemeralToast = createBox({
                id      : 3,
                styleId : 2
            });

            // Act
            ring.push( createSnapshot( 0, [ persistentBox, scrollContainer, ephemeralToast ]));
            ring.push({
                type      : REPLAY_EVENT_TYPE.INPUT,
                timestamp : 12000,
                targetId  : 1,
                value     : 'checkout flaw',
                checked   : true
            });
            ring.push({
                type      : REPLAY_EVENT_TYPE.CLICK,
                timestamp : 18000,
                x         : 40,
                y         : 30,
                targetId  : 1
            });
            ring.push({
                type       : REPLAY_EVENT_TYPE.FLAW,
                priority   : REPLAY_FLAW_PRIORITY.HIGH,
                kind       : REPLAY_FLAW_KIND.REPEATED_NON_CLICKABLE,
                timestamp  : 19000,
                x          : 40,
                y          : 30,
                clickCount : 3,
                targetId   : 1
            });
            ring.push({
                type      : REPLAY_EVENT_TYPE.SCROLL,
                timestamp : 25000,
                scrollX   : 15,
                scrollY   : 320
            });
            ring.push({
                type      : REPLAY_EVENT_TYPE.SCROLL,
                timestamp : 28000,
                scrollX   : 10,
                scrollY   : 180,
                targetId  : 2
            });
            ring.push({
                type      : REPLAY_EVENT_TYPE.PATCH,
                timestamp : 40000,
                upserts   : [],
                moves     : [ { id : 1, x : 88, y : 99, w : 240, h : 44, order : 1 } ],
                removals  : [ 3 ]
            });
            ring.push({
                type      : REPLAY_EVENT_TYPE.PATCH,
                timestamp : 75000,
                upserts   : [ createBox({ id : 4, styleId : 5 }) ],
                moves     : [],
                removals  : []
            });
            ring.push({
                type      : REPLAY_EVENT_TYPE.POINTER,
                timestamp : 90000,
                x         : 500,
                y         : 400
            });

            const clip = ring.exportClip({
                styles      : styles,
                sessionId   : 'sess-ring-1',
                frameNumber : 2,
                createdAt   : 1700000000000
            });
            const decoded = decodeReplayFrame( clip );

            // Assert
            expect( clip.v ).toBe( REPLAY_PROTOCOL_VERSION );
            expect( clip.sid ).toBe( 'sess-ring-1' );
            expect( clip.fn ).toBe( 2 );
            expect( clip.m ).toBe( REPLAY_WIRE_MODE.RING_BUFFER );
            expect( clip.so ).toBe( 60000 );
            expect( clip.d ).toBe( 30000 );
            expect( clip.st[ 6 ]).toBe( measureUtf8Bytes( JSON.stringify( clip )));

            expect( decoded.version ).toBe( REPLAY_PROTOCOL_VERSION );
            expect( decoded.sessionId ).toBe( 'sess-ring-1' );
            expect( decoded.frameNumber ).toBe( 2 );
            expect( decoded.mode ).toBe( REPLAY_CAPTURE_MODE.RING_BUFFER );
            expect( decoded.sessionOffsetMs ).toBe( 60000 );
            expect( decoded.duration ).toBe( 30000 );
            expect( decoded.stats.estimatedBytes ).toBe( measureUtf8Bytes( JSON.stringify( clip )));
            expect( decoded.events[ 0 ]?.type ).toBe( REPLAY_EVENT_TYPE.SNAPSHOT );
            expect( decoded.events[ 0 ]?.timestamp ).toBe( 0 );
            expect( decoded.events[ 1 ]).toEqual({ type : REPLAY_EVENT_TYPE.POINTER, timestamp : 0, x : 40, y : 30 });
            expect( decoded.events[ 2 ]?.timestamp ).toBe( 15000 );
            expect( decoded.events[ 3 ]?.timestamp ).toBe( 30000 );

            const anchor = decoded.events[ 0 ] as ReplaySnapshotEvent;
            expect( anchor.scrollX ).toBe( 15 );
            expect( anchor.scrollY ).toBe( 320 );
            expect( anchor.boxes.map(( b ) => b.id )).toEqual([ 1, 2 ]);

            const foldedInput = anchor.boxes.find(( b ) => b.id === 1 )!;
            expect( foldedInput.value ).toBe( 'checkout flaw' );
            expect( foldedInput.checked ).toBe( true );
            expect( foldedInput.x ).toBe( 88 );
            expect( foldedInput.y ).toBe( 99 );

            const foldedContainer = anchor.boxes.find(( b ) => b.id === 2 )!;
            expect( foldedContainer.scrollLeft ).toBe( 10 );
            expect( foldedContainer.scrollTop ).toBe( 180 );

            expect( Object.keys( decoded.styles ).map( Number ).sort(( a, b ) => a - b )).toEqual([ 1, 3, 4, 5 ]);
            expect( decoded.styles[ 2 ]).toBeUndefined();
        });

        it( 'slices an R7 animation spanning 58000ms..62000ms across a 60000ms cutoff to start at timestamp 0 with duration 2000 from its midpoint', () =>
        {
            // Arrange
            const ring = new RollingRingBuffer( 30000 );
            const box = createBox({ id : 7, x : 0, y : 50, styleId : 1 });
            const crossCutoffAnimation: ReplayAnimationEvent =
            {
                type      : REPLAY_EVENT_TYPE.ANIMATION,
                targetId  : 7,
                timestamp : 58000,
                duration  : 4000,
                easing    : 'linear',
                keyframes :
                [
                    { offset : 0, opacity : '1', x : 0 },
                    { offset : 1, opacity : '0', x : 200 }
                ]
            };

            // Act
            ring.push( createSnapshot( 0, [ box ]));
            ring.pushMany([
                { type : REPLAY_EVENT_TYPE.POINTER, timestamp : 90000, x : 300, y : 250 },
                crossCutoffAnimation
            ]);

            const clip = ring.exportClip({
                styles : { 1 : { bg : 'rgb(0, 0, 0)' } }
            });
            const decoded = decodeReplayFrame( clip );

            // Assert
            expect( clip.v ).toBe( REPLAY_PROTOCOL_VERSION );
            expect( 'fn' in clip ).toBe( false );
            expect( decoded.sessionOffsetMs ).toBe( 60000 );
            expect( decoded.duration ).toBe( 30000 );

            const anchor = decoded.events[ 0 ] as ReplaySnapshotEvent;
            expect( anchor.timestamp ).toBe( 0 );
            expect( anchor.boxes[ 0 ]?.x ).toBe( 100 );

            const slicedAnim = decoded.events.find(( ev ) => ev.type === REPLAY_EVENT_TYPE.ANIMATION ) as ReplayAnimationEvent;
            expect( slicedAnim ).toBeDefined();
            expect( slicedAnim.timestamp ).toBe( 0 );
            expect( slicedAnim.duration ).toBe( 2000 );
            expect( slicedAnim.keyframes ).toEqual([
                { offset : 0, opacity : '0.5', x : 100 },
                { offset : 1, opacity : '0', x : 200 }
            ]);
        });

        it( 'handles late out-of-order worker deliveries at or before anchor cutoff and clear()', () =>
        {
            // Arrange
            const ring = new RollingRingBuffer( 10000 );
            const box = createBox({ id : 1, x : 0, styleId : 1 });

            // Act
            ring.push( createSnapshot( 0, [ box ]));
            ring.push({ type : REPLAY_EVENT_TYPE.POINTER, timestamp : 20000, x : 50, y : 50 });
            ring.push({
                type      : REPLAY_EVENT_TYPE.CLICK,
                timestamp : 9000,
                x         : 20,
                y         : 20,
                targetId  : 1
            });
            ring.push({
                type      : REPLAY_EVENT_TYPE.ANIMATION,
                targetId  : 1,
                timestamp : 8000,
                duration  : 4000,
                easing    : 'linear',
                keyframes : [ { offset : 0, x : 0 }, { offset : 1, x : 80 } ]
            });
            ring.push({
                type      : REPLAY_EVENT_TYPE.ERROR,
                timestamp : 15000,
                source    : 'manual',
                message   : 'Clip error',
                meta      : { code : 500 }
            });
            ring.pushMany([]);

            const clip = ring.exportClip({
                styles : { 1 : { bg : 'rgb(0, 0, 0)' } }
            });
            const decoded = decodeReplayFrame( clip );

            const countBeforeClear = ring.eventCount;
            const ringWindow = ring.ringBufferMs;
            ring.clear();
            const countAfterClear = ring.eventCount;

            // Assert
            expect( ringWindow ).toBe( 10000 );
            expect( countBeforeClear ).toBe( 5 );
            expect( countAfterClear ).toBe( 0 );
            expect( clip.v ).toBe( REPLAY_PROTOCOL_VERSION );
            expect( decoded.sessionOffsetMs ).toBe( 10000 );
            expect( decoded.stats.errorCount ).toBe( 1 );
            expect( decoded.events[ 1 ]).toEqual({ type : REPLAY_EVENT_TYPE.POINTER, timestamp : 0, x : 20, y : 20 });
            expect( decoded.events.some(( ev ) => ev.type === REPLAY_EVENT_TYPE.CLICK )).toBe( false );

            const anchor = decoded.events[ 0 ] as ReplaySnapshotEvent;
            expect( anchor.boxes[ 0 ]?.x ).toBe( 40 );

            const lateSlicedAnim = decoded.events.find(( ev ) => ev.type === REPLAY_EVENT_TYPE.ANIMATION ) as ReplayAnimationEvent;
            expect( lateSlicedAnim.timestamp ).toBe( 0 );
            expect( lateSlicedAnim.duration ).toBe( 2000 );

            const decodedError = decoded.events.find(( ev ) => ev.type === REPLAY_EVENT_TYPE.ERROR ) as ReplayErrorEvent;
            expect( decodedError.meta ).toEqual({ code : 500 });
        });

        it( 'maintains accurate O(1) getStats() counts and preserves anchor boxes across sliding pointer evictions past 1000ms (Findings #11 & #17)', () =>
        {
            // Arrange
            const ring = new RollingRingBuffer( 1000 );
            const styles: Record<number, VisualStyleRecord> =
            {
                1 : { bg : 'rgb(15, 23, 42)' },
                2 : { color : 'rgb(255, 255, 255)' }
            };
            const headerBox = createBox({
                id           : 1,
                tag          : 'header',
                x            : 0,
                y            : 0,
                w            : 1280,
                h            : 64,
                styleId      : 1,
                hoverStyleId : 2,
                order        : 1
            });
            const cardBox = createBox({
                id      : 2,
                tag     : 'section',
                x       : 40,
                y       : 96,
                w       : 600,
                h       : 240,
                styleId : 1,
                order   : 2
            });
            const anchorSnapshot = createSnapshot( 0, [ headerBox, cardBox ], {
                totalDomNodes : 24,
                skippedNodes  : 4
            });
            const statsContext =
            {
                styles            : styles,
                styleCacheVersion : 1
            };

            // Act
            ring.push( anchorSnapshot );
            const statsAtAnchor = ring.getStats( statsContext );

            ring.push({ type : REPLAY_EVENT_TYPE.POINTER, timestamp : 300, x : 100, y : 120 });
            ring.push({ type : REPLAY_EVENT_TYPE.POINTER, timestamp : 700, x : 200, y : 220 });
            const statsWithinWindow = ring.getStats( statsContext );

            ring.push({ type : REPLAY_EVENT_TYPE.POINTER, timestamp : 1400, x : 300, y : 320 });
            const statsAfterFirstSlide = ring.getStats( statsContext );

            ring.push({ type : REPLAY_EVENT_TYPE.POINTER, timestamp : 1900, x : 400, y : 420 });
            const statsAfterSecondSlide = ring.getStats( statsContext );

            ring.push({ type : REPLAY_EVENT_TYPE.POINTER, timestamp : 3200, x : 500, y : 520 });
            const statsAfterBulkSlide = ring.getStats( statsContext );

            const clip = ring.exportClip({
                styles    : styles,
                createdAt : 1700000000000
            });
            const decoded = decodeReplayFrame( clip );

            // Assert
            expect( statsAtAnchor.eventCount ).toBe( 1 );
            expect( statsAtAnchor.capturedBoxes ).toBe( 2 );
            expect( statsAtAnchor.uniqueStyles ).toBe( 2 );
            expect( statsAtAnchor.estimatedBytes ).toBeGreaterThan( 0 );

            expect( statsWithinWindow.eventCount ).toBe( 3 );
            expect( statsWithinWindow.capturedBoxes ).toBe( 2 );
            expect( statsWithinWindow.estimatedBytes ).toBeGreaterThan( statsAtAnchor.estimatedBytes );

            expect( statsAfterFirstSlide.eventCount ).toBe( 4 );
            expect( statsAfterFirstSlide.capturedBoxes ).toBe( 2 );
            expect( statsAfterFirstSlide.estimatedBytes ).toBeGreaterThan( 0 );

            expect( statsAfterSecondSlide.eventCount ).toBe( 4 );
            expect( statsAfterSecondSlide.capturedBoxes ).toBe( 2 );
            expect( statsAfterSecondSlide.estimatedBytes ).toBeGreaterThan( 0 );

            expect( statsAfterBulkSlide.eventCount ).toBe( 3 );
            expect( statsAfterBulkSlide.capturedBoxes ).toBe( 2 );
            expect( statsAfterBulkSlide.totalDomNodes ).toBe( 24 );
            expect( statsAfterBulkSlide.skippedNodes ).toBe( 4 );
            expect( statsAfterBulkSlide.estimatedBytes ).toBeGreaterThan( 0 );
            expect( statsAfterBulkSlide.estimatedBytes ).toBeLessThan( statsAfterSecondSlide.estimatedBytes );

            expect( clip.v ).toBe( REPLAY_PROTOCOL_VERSION );
            expect( decoded.sessionOffsetMs ).toBe( 2200 );
            expect( decoded.duration ).toBe( 1000 );
            expect( decoded.events ).toHaveLength( 3 );
            expect( decoded.stats.eventCount ).toBe( 3 );
            expect( decoded.stats.capturedBoxes ).toBe( 2 );
            expect( decoded.stats.estimatedBytes ).toBe( measureUtf8Bytes( JSON.stringify( clip )));

            const exportedAnchor = decoded.events[ 0 ] as ReplaySnapshotEvent;
            expect( exportedAnchor.timestamp ).toBe( 0 );
            expect( exportedAnchor.boxes ).toEqual([ headerBox, cardBox ]);
            expect( decoded.events.slice( 1 )).toEqual([
                { type : REPLAY_EVENT_TYPE.POINTER, timestamp : 0, x : 400, y : 420 },
                { type : REPLAY_EVENT_TYPE.POINTER, timestamp : 1000, x : 500, y : 520 }
            ]);
        });

        it( 'restores the folded hover chain and pointer position at the clip start after mutation-fold and pointer-only trims without accumulating synthetic events', () =>
        {
            // Arrange
            const foldRing    = new RollingRingBuffer( 10000 );
            const pointerRing = new RollingRingBuffer( 10000 );
            const styles: Record<number, VisualStyleRecord> = { 1 : { bg : 'rgb(0, 0, 0)' } };
            const menuBox     = createBox({ id : 1, x : 0, y : 0, w : 400, h : 300, order : 1 });
            const itemBox     = createBox({ id : 2, parentId : 1, x : 10, y : 10, w : 200, h : 40, order : 2 });
            const hoverEvent: ReplayHoverEvent =
            {
                type       : REPLAY_EVENT_TYPE.HOVER,
                timestamp  : 1000,
                targetId   : 1,
                hoveredIds : [ 1, 2 ]
            };

            // Act
            foldRing.push( createSnapshot( 0, [ menuBox, itemBox ]));
            foldRing.push( hoverEvent );
            foldRing.push({ type : REPLAY_EVENT_TYPE.POINTER, timestamp : 2000, x : 40, y : 50 });
            foldRing.push({
                type      : REPLAY_EVENT_TYPE.PATCH,
                timestamp : 3000,
                upserts   : [],
                moves     : [ { id : 2, x : 30 } ],
                removals  : []
            });
            foldRing.push({ type : REPLAY_EVENT_TYPE.POINTER, timestamp : 20000, x : 300, y : 200 });
            const foldClip    = decodeReplayFrame( foldRing.exportClip({ styles : styles }));
            const foldAtStart = new StateFolder( foldClip.events ).seek( 0 );

            pointerRing.push( createSnapshot( 0, [ menuBox ]));
            pointerRing.push({ ...hoverEvent, timestamp : 500, hoveredIds : [ 1 ] });
            pointerRing.push({ type : REPLAY_EVENT_TYPE.POINTER, timestamp : 600, x : 10, y : 20 });
            pointerRing.push({ type : REPLAY_EVENT_TYPE.CLICK, timestamp : 800, x : 30, y : 40, targetId : 1 });
            pointerRing.push({ type : REPLAY_EVENT_TYPE.POINTER, timestamp : 15000, x : 90, y : 90 });
            pointerRing.push({ type : REPLAY_EVENT_TYPE.POINTER, timestamp : 16000, x : 95, y : 95 });
            const pointerStats   = pointerRing.getStats({ styles : styles });
            const pointerClipRaw = pointerRing.exportClip({ styles : styles });
            const pointerClip    = decodeReplayFrame( pointerClipRaw );
            const pointerAtStart = new StateFolder( pointerClip.events ).seek( 0 );

            // Assert
            expect( foldClip.sessionOffsetMs ).toBe( 10000 );
            expect(( foldClip.events[ 0 ] as ReplaySnapshotEvent ).boxes.find(( b ) => b.id === 2 )?.x ).toBe( 30 );
            expect( foldClip.events.slice( 1 )).toEqual([
                { type : REPLAY_EVENT_TYPE.HOVER, timestamp : 0, targetId : 1, hoveredIds : [ 1, 2 ] },
                { type : REPLAY_EVENT_TYPE.POINTER, timestamp : 0, x : 40, y : 50 },
                { type : REPLAY_EVENT_TYPE.POINTER, timestamp : 10000, x : 300, y : 200 }
            ]);
            expect( foldAtStart.hoveredIds ).toEqual([ 1, 2 ]);
            expect( foldAtStart.pointerX ).toBe( 40 );
            expect( foldAtStart.pointerY ).toBe( 50 );

            expect( pointerClip.sessionOffsetMs ).toBe( 6000 );
            expect(( pointerClip.events[ 0 ] as ReplaySnapshotEvent ).boxes ).toEqual([ menuBox ]);
            expect( pointerClip.events.slice( 1 )).toEqual([
                { type : REPLAY_EVENT_TYPE.HOVER, timestamp : 0, targetId : 1, hoveredIds : [ 1 ] },
                { type : REPLAY_EVENT_TYPE.POINTER, timestamp : 0, x : 30, y : 40 },
                { type : REPLAY_EVENT_TYPE.POINTER, timestamp : 9000, x : 90, y : 90 },
                { type : REPLAY_EVENT_TYPE.POINTER, timestamp : 10000, x : 95, y : 95 }
            ]);
            expect( pointerStats.eventCount ).toBe( 5 );
            expect( pointerClip.stats.estimatedBytes ).toBe( measureUtf8Bytes( JSON.stringify( pointerClipRaw )));
            expect( pointerAtStart.hoveredIds ).toEqual([ 1 ]);
            expect( pointerAtStart.pointerX ).toBe( 30 );
            expect( pointerAtStart.pointerY ).toBe( 40 );
        });

        it( 'updates the carried clip-start POINTER and HOVER from late stragglers at or before the anchor only when newer than the carried source, across trims, without accumulating synthetic events', () =>
        {
            // Arrange
            const ring        = new RollingRingBuffer( 10000 );
            const freshRing   = new RollingRingBuffer( 10000 );
            const clearedRing = new RollingRingBuffer( 10000 );
            const styles      = { 1 : { bg : 'rgb(0, 0, 0)' } };
            const boxes       = [ createBox({ id : 1 }), createBox({ id : 2 }) ];
            const ptr         = ( timestamp: number, xy: number ): ReplayPointerEvent => ({ type : REPLAY_EVENT_TYPE.POINTER, timestamp : timestamp, x : xy, y : xy });
            const hover       = ( timestamp: number, hoveredIds: number[]): ReplayHoverEvent => ({
                type       : REPLAY_EVENT_TYPE.HOVER,
                timestamp  : timestamp,
                targetId   : hoveredIds[ 0 ] ?? null,
                hoveredIds : hoveredIds
            });

            // Act
            ring.push( createSnapshot( 0, boxes ));
            ring.pushMany([ hover( 4000, [ 1 ]), ptr( 5000, 10 ), ptr( 20000, 300 ) ]);
            const statsBefore = ring.getStats({ styles : styles });
            ring.pushMany([ ptr( 7000, 70 ), ptr( 6000, 60 ), hover( 8000, [ 2, 1 ]), hover( 3000, []) ]);
            const statsAfter = ring.getStats({ styles : styles });
            const direct     = ring.exportDecodedClip({ styles : styles });
            const clip       = decodeReplayFrame( ring.exportClip({ styles : styles }));
            const atStart    = new StateFolder( clip.events ).seek( 0 );

            ring.push( ptr( 30000, 400 ));
            ring.pushMany([ ptr( 19000, 190 ), hover( 9000, [ 2 ]) ]);
            const trimmedStats = ring.getStats({ styles : styles });
            const trimmed      = decodeReplayFrame( ring.exportClip({ styles : styles }));

            freshRing.push( createSnapshot( 1000, boxes ));
            freshRing.pushMany([ ptr( 900, 9 ), ptr( 800, 8 ), hover( 1000, [ 1 ]) ]);
            const fresh = decodeReplayFrame( freshRing.exportClip({ styles : styles }));

            clearedRing.push( createSnapshot( 0, boxes ));
            clearedRing.pushMany([ hover( 2000, [ 1 ]), hover( 4000, []), ptr( 20000, 200 ) ]);
            clearedRing.push( hover( 3000, [ 1 ]));
            const cleared = decodeReplayFrame( clearedRing.exportClip({ styles : styles }));

            // Assert
            expect( clip.sessionOffsetMs ).toBe( 10000 );
            expect( clip.events.slice( 1 )).toEqual([ ptr( 0, 70 ), hover( 0, [ 2, 1 ]), ptr( 10000, 300 ) ]);
            expect( atStart.pointerX ).toBe( 70 );
            expect( atStart.hoveredIds ).toEqual([ 2, 1 ]);
            expect( statsAfter.eventCount ).toBe( statsBefore.eventCount );
            expect( statsAfter.estimatedBytes - statsBefore.estimatedBytes ).toBe( 4 );
            expect( direct.stats.estimatedBytes ).toBe( statsAfter.estimatedBytes );

            expect( trimmed.sessionOffsetMs ).toBe( 20000 );
            expect( trimmed.events.slice( 1 )).toEqual([ ptr( 0, 300 ), hover( 0, [ 2 ]), ptr( 10000, 400 ) ]);
            expect( trimmedStats.eventCount ).toBe( 4 );

            expect( fresh.sessionOffsetMs ).toBe( 1000 );
            expect( fresh.events.slice( 1 )).toEqual([ ptr( 0, 9 ), hover( 0, [ 1 ]) ]);
            expect( freshRing.eventCount ).toBe( 3 );

            expect( cleared.events.slice( 1 )).toEqual([ ptr( 10000, 200 ) ]);
        });

        it( 'moves the single synthetic clip-start POINTER to a late CLICK at or before the anchor only when newer than the carried pointer source, and still drops the click itself', () =>
        {
            // Arrange
            const ring      = new RollingRingBuffer( 10000 );
            const freshRing = new RollingRingBuffer( 10000 );
            const styles    = { 1 : { bg : 'rgb(0, 0, 0)' } };
            const boxes     = [ createBox({ id : 1 }) ];
            const ptr       = ( timestamp: number, xy: number ): ReplayPointerEvent => ({ type : REPLAY_EVENT_TYPE.POINTER, timestamp : timestamp, x : xy, y : xy });
            const click     = ( timestamp: number, xy: number ): ReplayClickEvent => ({
                type      : REPLAY_EVENT_TYPE.CLICK,
                timestamp : timestamp,
                x         : xy,
                y         : xy,
                targetId  : 1,
                selector  : 'button#pay'
            });

            // Act
            ring.push( createSnapshot( 0, boxes ));
            ring.pushMany([ ptr( 5000, 10 ), ptr( 20000, 300 ) ]);
            const statsBefore = ring.getStats({ styles : styles });
            ring.pushMany([ click( 7000, 70 ), click( 6000, 60 ), ptr( 6500, 65 ) ]);
            const statsAfter = ring.getStats({ styles : styles });
            const direct     = ring.exportDecodedClip({ styles : styles });
            const clip       = decodeReplayFrame( ring.exportClip({ styles : styles }));

            freshRing.push( createSnapshot( 1000, boxes ));
            freshRing.pushMany([ click( 900, 9 ), click( 800, 8 ) ]);
            const fresh = freshRing.exportDecodedClip({ styles : styles });

            // Assert
            expect( clip.sessionOffsetMs ).toBe( 10000 );
            expect( clip.events.slice( 1 )).toEqual([ ptr( 0, 70 ), ptr( 10000, 300 ) ]);
            expect( new StateFolder( clip.events ).seek( 0 ).pointerX ).toBe( 70 );
            expect( statsAfter.eventCount ).toBe( statsBefore.eventCount );
            expect( statsAfter.estimatedBytes ).toBe( statsBefore.estimatedBytes );
            expect( direct.stats.estimatedBytes ).toBe( statsAfter.estimatedBytes );

            expect( fresh.events.slice( 1 )).toEqual([ ptr( 0, 9 ) ]);
            expect( freshRing.eventCount ).toBe( 2 );
        });

        it( 'describes the clip start in the header via rootStyleAt(anchor timestamp), keeps retained RESIZE root-style carriers isolated, and sizes stats from the resolved header style', () =>
        {
            // Arrange
            const ring      = new RollingRingBuffer( 10000 );
            const styles    = { 1 : { bg : 'rgb(0, 0, 0)' } };
            const lightRoot = { color : 'rgb(15, 23, 42)', bg : 'rgb(255, 255, 255)' };
            const darkRoot  = { color : 'rgb(241, 245, 249)', bg : 'rgb(2, 6, 23)' };
            const dimRoot   = { color : 'rgb(148, 163, 184)', bg : 'rgb(30, 41, 59)', fontFamily : 'Inter, sans-serif' };
            const carrier   = ( timestamp: number, rootStyle: VisualStyleRecord ): ReplayResizeEvent => ({
                type      : REPLAY_EVENT_TYPE.RESIZE,
                timestamp : timestamp,
                viewportW : 1280,
                viewportH : 800,
                rootStyle : { ...rootStyle }
            });
            const rootStyleAt = vi.fn(( timestampMs: number ): VisualStyleRecord | undefined =>
                timestampMs < 5000 ? lightRoot : ( timestampMs < 15000 ? darkRoot : dimRoot ));
            const context = { styles : styles, rootStyle : dimRoot, rootStyleAt : rootStyleAt };

            // Act
            ring.push( createSnapshot( 0, [ createBox({ id : 1 }) ]));
            ring.push( carrier( 5000, darkRoot ));
            ring.push( carrier( 15000, dimRoot ));
            ring.push({ type : REPLAY_EVENT_TYPE.POINTER, timestamp : 20000, x : 5, y : 5 });
            const direct = ring.exportDecodedClip( context );
            ( direct.events.find(( ev ) => ev.type === REPLAY_EVENT_TYPE.RESIZE ) as ReplayResizeEvent ).rootStyle!.bg = 'red';
            const wire    = ring.exportClip( context );
            const decoded = decodeReplayFrame( wire );
            const queried = rootStyleAt.mock.calls.map(( call ) => call[ 0 ]);
            const statsNo = ring.getStats({ styles : styles });
            const statsAt = ring.getStats( context );
            const legacy  = ring.exportDecodedClip({ styles : styles, rootStyle : dimRoot });

            // Assert
            expect( decoded.sessionOffsetMs ).toBe( 10000 );
            expect( queried.length ).toBeGreaterThan( 0 );
            expect( queried.every(( ts ) => ts === 10000 )).toBe( true );
            expect( direct.rootStyle ).toEqual( darkRoot );
            expect( decoded.rootStyle ).toEqual( darkRoot );
            expect( decoded.events.slice( 1 )).toEqual([ carrier( 5000, dimRoot ), { type : REPLAY_EVENT_TYPE.POINTER, timestamp : 10000, x : 5, y : 5 } ]);
            expect( decoded.stats.estimatedBytes ).toBe( measureUtf8Bytes( JSON.stringify( wire )));
            expect( statsAt.estimatedBytes - statsNo.estimatedBytes ).toBe( 3 + estimateCompactStyleBytes( darkRoot ));
            expect( direct.stats.estimatedBytes ).toBe( statsAt.estimatedBytes );
            expect( legacy.rootStyle ).toEqual( dimRoot );
        });

        it( 'exports standalone v3 compact clips with or without frameNumber, preserving transitive ext base styles, error.meta, exact st[6] bytes, and isolated exportDecodedClip (U2)', () =>
        {
            // Arrange
            const ring = new RollingRingBuffer( 20000 );
            const styles: Record<number, VisualStyleRecord> =
            {
                1 : { fontFamily : 'Inter, sans-serif', fontSize : '14px' },
                2 : { ext : 1, color : 'rgb(248, 250, 252)', padding : '8px 12px' },
                3 : { radius : '8px', shadow : '0 2px 6px rgba(0, 0, 0, 0.25)' },
                4 : { ext : [ 2, 3 ], bg : 'rgb(37, 99, 235)' },
                5 : { ext : 6, bg : 'rgb(239, 68, 68)' },
                6 : { color : 'rgb(255, 255, 255)' }
            };
            const rootStyle: VisualStyleRecord =
            {
                fontSize : '16px',
                color    : 'rgb(15, 23, 42)'
            };

            const ctaBox = createBox({
                id      : 1,
                tag     : 'button',
                styleId : 4,
                text    : 'Pay Now'
            });
            const evictedBox = createBox({
                id      : 2,
                tag     : 'div',
                styleId : 5,
                text    : 'Temporary alert'
            });

            // Act
            ring.push( createSnapshot( 0, [ ctaBox, evictedBox ]));
            ring.push({
                type      : REPLAY_EVENT_TYPE.PATCH,
                timestamp : 10000,
                upserts   : [],
                moves     : [ { id : 1, x : 120, y : 240 } ],
                removals  : [ 2 ]
            });
            ring.push({
                type       : REPLAY_EVENT_TYPE.FLAW,
                priority   : REPLAY_FLAW_PRIORITY.HIGH,
                kind       : REPLAY_FLAW_KIND.DEAD_CONTROL,
                timestamp  : 35000,
                x          : 130,
                y          : 250,
                clickCount : 3,
                targetId   : 1
            });
            ring.push({
                type      : REPLAY_EVENT_TYPE.ERROR,
                timestamp : 45000,
                source    : 'onerror',
                message   : 'Payment gateway timeout',
                meta      : { gateway : 'stripe', retryCount : 2, fatal : true }
            });

            const numberedClip = ring.exportClip({
                styles      : styles,
                rootStyle   : rootStyle,
                sessionId   : 's1',
                frameNumber : 2,
                createdAt   : 1730000000000
            });
            const decodedFromNumbered = decodeReplayFrame( numberedClip );

            const unnumberedClip = ring.exportClip({
                styles    : styles,
                rootStyle : rootStyle,
                sessionId : 's1',
                createdAt : 1730000000000
            });
            const decodedFromUnnumbered = decodeReplayFrame( unnumberedClip );

            const directDecodedNumbered = ring.exportDecodedClip({
                styles      : styles,
                rootStyle   : rootStyle,
                sessionId   : 's1',
                frameNumber : 2,
                createdAt   : 1730000000000
            });
            const directFlaw = directDecodedNumbered.events.find(( ev ) => ev.type === REPLAY_EVENT_TYPE.FLAW ) as ReplayFlawEvent;
            directFlaw.clickCount = 99;

            const directDecodedUnnumbered = ring.exportDecodedClip({
                styles    : styles,
                createdAt : 1730000000000
            });

            // Assert
            const numberedSerializedBytes = measureUtf8Bytes( JSON.stringify( numberedClip ));
            expect( numberedClip.v ).toBe( REPLAY_PROTOCOL_VERSION );
            expect( numberedClip.sid ).toBe( 's1' );
            expect( numberedClip.fn ).toBe( 2 );
            expect( numberedClip.m ).toBe( REPLAY_WIRE_MODE.RING_BUFFER );
            expect( numberedClip.so ).toBe( 25000 );
            expect( numberedClip.sb ).toBeUndefined();
            expect( numberedClip.st[ 6 ]).toBe( numberedSerializedBytes );

            expect( decodedFromNumbered.version ).toBe( REPLAY_PROTOCOL_VERSION );
            expect( decodedFromNumbered.sessionId ).toBe( 's1' );
            expect( decodedFromNumbered.frameNumber ).toBe( 2 );
            expect( decodedFromNumbered.sessionOffsetMs ).toBe( 25000 );
            expect( decodedFromNumbered.duration ).toBe( 20000 );
            expect( decodedFromNumbered.stats.estimatedBytes ).toBe( numberedSerializedBytes );
            expect( decodedFromNumbered.rootStyle ).toEqual( rootStyle );

            const anchor = decodedFromNumbered.events[ 0 ] as ReplaySnapshotEvent;
            expect( anchor.type ).toBe( REPLAY_EVENT_TYPE.SNAPSHOT );
            expect( anchor.timestamp ).toBe( 0 );
            expect( anchor.boxes.map(( b ) => b.id )).toEqual([ 1 ]);
            expect( anchor.boxes[ 0 ]?.x ).toBe( 120 );
            expect( anchor.boxes[ 0 ]?.y ).toBe( 240 );

            expect( Object.keys( decodedFromNumbered.styles ).map( Number ).sort(( a, b ) => a - b )).toEqual([ 1, 2, 3, 4 ]);
            expect( decodedFromNumbered.styles[ 1 ]).toEqual( styles[ 1 ]);
            expect( decodedFromNumbered.styles[ 2 ]).toEqual( styles[ 2 ]);
            expect( decodedFromNumbered.styles[ 3 ]).toEqual( styles[ 3 ]);
            expect( decodedFromNumbered.styles[ 4 ]).toEqual( styles[ 4 ]);
            expect( decodedFromNumbered.styles[ 5 ]).toBeUndefined();
            expect( decodedFromNumbered.styles[ 6 ]).toBeUndefined();

            const decodedError = decodedFromNumbered.events.find(( ev ) => ev.type === REPLAY_EVENT_TYPE.ERROR ) as ReplayErrorEvent;
            expect( decodedError.timestamp ).toBe( 20000 );
            expect( decodedError.meta ).toEqual({ gateway : 'stripe', retryCount : 2, fatal : true });

            expect( unnumberedClip.v ).toBe( REPLAY_PROTOCOL_VERSION );
            expect( 'fn' in unnumberedClip ).toBe( false );
            expect( unnumberedClip.fn ).toBeUndefined();
            expect( 'frameNumber' in decodedFromUnnumbered ).toBe( false );
            expect( decodedFromUnnumbered.frameNumber ).toBeUndefined();
            expect( decodedFromUnnumbered.stats.estimatedBytes ).toBe( measureUtf8Bytes( JSON.stringify( unnumberedClip )));

            expect( directDecodedNumbered.version ).toBe( REPLAY_PROTOCOL_VERSION );
            expect( directDecodedNumbered.frameNumber ).toBe( 2 );
            expect( directDecodedNumbered.stats.estimatedBytes ).toBeGreaterThan( 0 );
            expect( 'frameNumber' in directDecodedUnnumbered ).toBe( false );

            const unmodifiedFlaw = directDecodedUnnumbered.events.find(( ev ) => ev.type === REPLAY_EVENT_TYPE.FLAW ) as ReplayFlawEvent;
            expect( unmodifiedFlaw.clickCount ).toBe( 3 );
        });

        it( 'updates getStats().estimatedBytes incrementally in O(1) without calling JSON.stringify during push or checkpoint pruning and tracks compact byte size (U2)', () =>
        {
            // Arrange
            const ring = new RollingRingBuffer( 2000 );
            const styles: Record<number, VisualStyleRecord> =
            {
                1 : { fontFamily : 'Inter, sans-serif', fontSize : '14px', lineHeight : '20px' },
                2 : { ext : 1, bg : 'rgb(15, 23, 42)', color : 'rgb(248, 250, 252)', padding : '10px 16px', radius : '8px' },
                3 : { bg : 'rgb(239, 68, 68)', color : 'rgb(255, 255, 255)', shadow : '0 8px 24px rgba(0, 0, 0, 0.3)' }
            };
            const boxes = Array.from({ length : 8 }, ( _, idx ) => createBox({
                id      : idx + 1,
                tag     : 'div',
                styleId : idx === 7 ? 3 : 2,
                text    : `Card item label ${ idx + 1 }`
            }));
            const statsContext =
            {
                styles            : styles,
                rootStyle         : { fontSize : '16px', fontFamily : 'Inter, sans-serif' },
                sessionId         : 'sess-compact-est',
                styleCacheVersion : 1
            };
            const stringifySpy = vi.spyOn( JSON, 'stringify' );

            // Act
            ring.push( createSnapshot( 0, boxes ));
            const statsInitial = ring.getStats( statsContext );

            for( let i = 1; i <= 30; i++ )
            {
                ring.push({
                    type      : REPLAY_EVENT_TYPE.POINTER,
                    timestamp : i * 50,
                    x         : 100 + i * 3,
                    y         : 200 + i * 2
                });
            }

            const statsAfter30Pointers = ring.getStats( statsContext );

            ring.push({
                type      : REPLAY_EVENT_TYPE.PATCH,
                timestamp : 1600,
                upserts   : [],
                moves     : [ { id : 1, x : 40, y : 60 } ],
                removals  : [ 8 ]
            });
            const statsWithPatch = ring.getStats( statsContext );

            ring.pushMany([
                { type : REPLAY_EVENT_TYPE.POINTER, timestamp : 3800, x : 420, y : 310 },
                { type : REPLAY_EVENT_TYPE.SCROLL, timestamp : 4000, scrollX : 0, scrollY : 240 }
            ]);
            const statsAfterPruning = ring.getStats( statsContext );
            const decodedCandidate  = ring.exportDecodedClip( statsContext );
            const stringifyCallsDuringLiveOps = stringifySpy.mock.calls.length;

            stringifySpy.mockRestore();

            const compactClip       = ring.exportClip( statsContext );
            const actualCompactSize = measureUtf8Bytes( JSON.stringify( compactClip ));
            const verboseV1LikeJson = JSON.stringify({
                version   : 1,
                createdAt : 1730000000000,
                duration  : decodedCandidate.duration,
                styles    : decodedCandidate.styles,
                rootStyle : decodedCandidate.rootStyle,
                events    : decodedCandidate.events,
                stats     : decodedCandidate.stats
            });
            const verboseV1Bytes = measureUtf8Bytes( verboseV1LikeJson );

            // Assert
            expect( stringifyCallsDuringLiveOps ).toBe( 0 );
            expect( statsInitial.uniqueStyles ).toBe( 3 );
            expect( statsAfter30Pointers.estimatedBytes ).toBeGreaterThan( statsInitial.estimatedBytes );

            const perPointerIncrement = ( statsAfter30Pointers.estimatedBytes - statsInitial.estimatedBytes ) / 30;
            expect( perPointerIncrement ).toBeGreaterThanOrEqual( 16 );
            expect( perPointerIncrement ).toBeLessThanOrEqual( 20 );

            expect( statsWithPatch.estimatedBytes ).toBeGreaterThan( statsAfter30Pointers.estimatedBytes );
            expect( statsAfterPruning.uniqueStyles ).toBe( 2 );
            expect( statsAfterPruning.estimatedBytes ).toBeLessThan( statsAfter30Pointers.estimatedBytes );
            expect( statsAfterPruning.estimatedBytes ).toBeLessThan( verboseV1Bytes * 0.75 );
            expect( statsAfterPruning.estimatedBytes ).toBeGreaterThan( actualCompactSize * 0.65 );
            expect( statsAfterPruning.estimatedBytes ).toBeLessThan( actualCompactSize * 1.45 );
            expect( decodedCandidate.stats.estimatedBytes ).toBeLessThan( verboseV1Bytes * 0.75 );
        });

        it( 'evicts first 1300ms of a 3000ms spinner loop (periodMs: 800) via sliceAnimationAtCutoff preserving [0..1] 1-cycle waveform with phaseOffsetMs: 500 and identical t=1500ms folded state (KTD6, U2)', () =>
        {
            // Arrange
            const ring          = new RollingRingBuffer( 1700 );
            const spinnerBox    = createBox({ id : 7, x : 0, y : 40, styleId : 1 });
            const initialSnap   = createSnapshot( 0, [ spinnerBox ]);
            const spinnerLoop: ReplayAnimationEvent =
            {
                type      : REPLAY_EVENT_TYPE.ANIMATION,
                targetId  : 7,
                timestamp : 0,
                duration  : 3000,
                periodMs  : 800,
                easing    : 'linear',
                keyframes :
                [
                    { offset : 0, transform : 'rotate(0deg)', x : 0 },
                    { offset : 1, transform : 'rotate(360deg)', x : 80 }
                ]
            };
            const preEvictionEvents: ReplayEvent[] = [ initialSnap, spinnerLoop ];
            const preEvictionStateAt1500 = foldEventsToState( null, preEvictionEvents, 1500 );
            const preEvictionKfAt1500    = interpolateAnimationKeyframeAt( spinnerLoop, 1500 );

            // Act
            ring.push( initialSnap );
            ring.push( spinnerLoop );
            ring.push({
                type      : REPLAY_EVENT_TYPE.POINTER,
                timestamp : 3000,
                x         : 120,
                y         : 80
            });

            const decodedAfterEviction = decodeReplayFrame( ring.exportClip({
                styles : { 1 : { bg : 'rgb(15, 23, 42)' } }
            }));
            const rebasedTargetMs      = 1500 - ( decodedAfterEviction.sessionOffsetMs ?? 0 );
            const postEvictionState    = foldEventsToState( null, decodedAfterEviction.events, rebasedTargetMs );
            const slicedLoop           = decodedAfterEviction.events.find(
                ( ev ): ev is ReplayAnimationEvent => ev.type === REPLAY_EVENT_TYPE.ANIMATION
            );
            const postEvictionKfAt1500 = interpolateAnimationKeyframeAt( slicedLoop!, rebasedTargetMs );

            // Assert
            expect( decodedAfterEviction.sessionOffsetMs ).toBe( 1300 );
            expect( rebasedTargetMs ).toBe( 200 );

            const anchorBox = ( decodedAfterEviction.events[ 0 ] as ReplaySnapshotEvent ).boxes[ 0 ];
            expect( anchorBox?.x ).toBe( 50 );

            expect( slicedLoop ).toBeDefined();
            expect( slicedLoop?.timestamp ).toBe( 0 );
            expect( slicedLoop?.duration ).toBe( 1700 );
            expect( slicedLoop?.periodMs ).toBe( 800 );
            expect( slicedLoop?.phaseOffsetMs ).toBe( 500 );
            expect( slicedLoop?.keyframes ).toEqual([
                { offset : 0, transform : 'rotate(0deg)', x : 0 },
                { offset : 1, transform : 'rotate(360deg)', x : 80 }
            ]);

            expect( postEvictionState.boxes.get( 7 )?.x ).toBe( preEvictionStateAt1500.boxes.get( 7 )?.x );
            expect( postEvictionKfAt1500.transform ).toBe( preEvictionKfAt1500.transform );
            expect( postEvictionKfAt1500.transform ).toBe( 'rotate(315deg)' );
            expect( postEvictionKfAt1500.x ).toBe( 70 );
        });

        it( 'preserves forward/reverse pass parity when slicing alternating loops across mid-cycle cutoffs and omits zero phaseOffsetMs on exact cycle multiples (KTD6, U2)', () =>
        {
            // Arrange
            const pulseLoop: ReplayAnimationEvent =
            {
                type      : REPLAY_EVENT_TYPE.ANIMATION,
                targetId  : 9,
                timestamp : 0,
                duration  : 2400,
                periodMs  : 500,
                alternate : true,
                easing    : 'linear',
                keyframes :
                [
                    { offset : 0, opacity : '1' },
                    { offset : 1, opacity : '0.4' }
                ]
            };

            // Act
            const slicedReversePass = sliceAnimationAtCutoff( pulseLoop, 600 );
            const slicedExactCycle  = sliceAnimationAtCutoff( pulseLoop, 1000 );

            // Assert
            expect( slicedReversePass.timestamp ).toBe( 600 );
            expect( slicedReversePass.duration ).toBe( 1800 );
            expect( slicedReversePass.periodMs ).toBe( 500 );
            expect( slicedReversePass.alternate ).toBe( true );
            expect( slicedReversePass.phaseOffsetMs ).toBe( 600 );
            expect( slicedReversePass.keyframes ).toEqual( pulseLoop.keyframes );

            for( const sampleTs of [ 600, 750, 1000, 1250, 1500, 2000 ])
            {
                const beforeKf = interpolateAnimationKeyframeAt( pulseLoop, sampleTs );
                const afterKf  = interpolateAnimationKeyframeAt( slicedReversePass, sampleTs );
                expect( afterKf.opacity ).toBe( beforeKf.opacity );
            }

            expect( slicedExactCycle.phaseOffsetMs ).toBeUndefined();
            expect( interpolateAnimationKeyframeAt( slicedExactCycle, 1000 ).opacity ).toBe( '1' );
        });
    });

    describe( 'buildKeyframeIndex, findNearestKeyframeIndex, and foldEventsToState', () =>
    {
        it( 'reconstructs identical state when seeking forward to 45000ms and backward to 12000ms across multiple keyframes', () =>
        {
            // Arrange
            const box1At0 = createBox({ id : 1, tag : 'input', value : '', checked : false, x : 10, y : 10 });
            const box2At0 = createBox({ id : 2, tag : 'div', scrollLeft : 0, scrollTop : 0, x : 20, y : 80 });
            const snap0 = createSnapshot( 0, [ box1At0, box2At0 ]);

            const inputAt5s: ReplayInputEvent =
            {
                type      : REPLAY_EVENT_TYPE.INPUT,
                timestamp : 5000,
                targetId  : 1,
                value     : 'draft-1',
                checked   : true
            };
            const containerScrollAt8s: ReplayScrollEvent =
            {
                type      : REPLAY_EVENT_TYPE.SCROLL,
                timestamp : 8000,
                scrollX   : 25,
                scrollY   : 140,
                targetId  : 2
            };
            const windowScrollAt9s: ReplayScrollEvent =
            {
                type      : REPLAY_EVENT_TYPE.SCROLL,
                timestamp : 9000,
                scrollX   : 0,
                scrollY   : 400
            };
            const hoverAt10s: ReplayHoverEvent =
            {
                type       : REPLAY_EVENT_TYPE.HOVER,
                timestamp  : 10000,
                targetId   : 2,
                hoveredIds : [ 1, 2 ]
            };
            const errorAt10s: ReplayErrorEvent =
            {
                type      : REPLAY_EVENT_TYPE.ERROR,
                timestamp : 10000,
                source    : 'onerror',
                message   : 'Early warning at 10s'
            };
            const animAcross12s: ReplayAnimationEvent =
            {
                type      : REPLAY_EVENT_TYPE.ANIMATION,
                targetId  : 2,
                timestamp : 10000,
                duration  : 4000,
                easing    : 'linear',
                keyframes :
                [
                    { offset : 0, x : 20, opacity : '1' },
                    { offset : 1, x : 120, opacity : '0.4' }
                ]
            };
            const clickAt11s: ReplayClickEvent =
            {
                type      : REPLAY_EVENT_TYPE.CLICK,
                timestamp : 11000,
                x         : 55,
                y         : 66,
                targetId  : 1
            };

            const foldedAt20s = foldEventsToState(
                null,
                [ snap0, inputAt5s, containerScrollAt8s, windowScrollAt9s, hoverAt10s, errorAt10s, animAcross12s, clickAt11s ],
                20000
            );
            const snap20s = createSnapshot( 20000, Array.from( foldedAt20s.boxes.values()), {
                viewportW  : foldedAt20s.viewportW,
                viewportH  : foldedAt20s.viewportH,
                scrollX    : foldedAt20s.scrollX,
                scrollY    : foldedAt20s.scrollY,
                background : foldedAt20s.background
            });

            const resizeAt25s: ReplayResizeEvent =
            {
                type      : REPLAY_EVENT_TYPE.RESIZE,
                timestamp : 25000,
                viewportW : 1440,
                viewportH : 900
            };
            const patchAt30s: ReplayPatchEvent =
            {
                type      : REPLAY_EVENT_TYPE.PATCH,
                timestamp : 30000,
                upserts   : [ createBox({ id : 3, x : 1000, y : 0, w : 440, h : 900 }) ],
                moves     : [ { id : 1, x : 30, y : 30, w : 120, h : 40, order : 1, parentId : 3 } ],
                removals  : []
            };

            const pre40Events: ReplayEvent[] =
            [
                snap0,
                inputAt5s,
                containerScrollAt8s,
                windowScrollAt9s,
                hoverAt10s,
                errorAt10s,
                animAcross12s,
                clickAt11s,
                snap20s,
                resizeAt25s,
                patchAt30s
            ];
            const foldedAt40s = foldEventsToState( null, pre40Events, 40000 );
            const snap40s = createSnapshot( 40000, Array.from( foldedAt40s.boxes.values()), {
                viewportW  : foldedAt40s.viewportW,
                viewportH  : foldedAt40s.viewportH,
                scrollX    : foldedAt40s.scrollX,
                scrollY    : foldedAt40s.scrollY,
                background : foldedAt40s.background
            });

            const flawAt42s: ReplayFlawEvent =
            {
                type       : REPLAY_EVENT_TYPE.FLAW,
                priority   : REPLAY_FLAW_PRIORITY.LOW,
                kind       : REPLAY_FLAW_KIND.DEAD_CONTROL,
                timestamp  : 42000,
                x          : 1050,
                y          : 120,
                clickCount : 1,
                targetId   : 3
            };
            const errorAt43s: ReplayErrorEvent =
            {
                type      : REPLAY_EVENT_TYPE.ERROR,
                timestamp : 43000,
                source    : 'console.error',
                message   : 'Drawer validation failed'
            };
            const hoverAt44s: ReplayHoverEvent =
            {
                type       : REPLAY_EVENT_TYPE.HOVER,
                timestamp  : 44000,
                targetId   : 3,
                hoveredIds : [ 3 ]
            };
            const animAcross45s: ReplayAnimationEvent =
            {
                type      : REPLAY_EVENT_TYPE.ANIMATION,
                targetId  : 3,
                timestamp : 43000,
                duration  : 4000,
                easing    : 'linear',
                keyframes :
                [
                    { offset : 0, x : 1000 },
                    { offset : 1, x : 800 }
                ]
            };

            const events: ReplayEvent[] =
            [
                ...pre40Events,
                snap40s,
                flawAt42s,
                errorAt43s,
                hoverAt44s,
                animAcross45s
            ];

            // Act
            const kfIndices = buildKeyframeIndex( events );
            const kfAt45s = findNearestKeyframeIndex( events, 45000, kfIndices );
            const seekForward45s = foldEventsToState(
                events[ kfAt45s ] as ReplaySnapshotEvent,
                events,
                45000,
                { startIndex : kfAt45s + 1 }
            );
            const fullFold45s = foldEventsToState( null, events, 45000 );

            const kfAt12s = findNearestKeyframeIndex( events, 12000, kfIndices );
            const seekBackward12s = foldEventsToState(
                events[ kfAt12s ] as ReplaySnapshotEvent,
                events,
                12000,
                { startIndex : kfAt12s + 1 }
            );
            const fullFold12s = foldEventsToState( null, events, 12000 );

            const folder = new StateFolder( events );
            const classSeek45s = folder.seek( 45000 );
            const classSeek12s = folder.seek( 12000 );

            // Assert
            expect( kfIndices ).toEqual([ 0, 8, 11 ]);
            expect( kfAt45s ).toBe( 11 );
            expect( kfAt12s ).toBe( 0 );

            expect( seekForward45s ).toEqual( fullFold45s );
            expect( classSeek45s ).toEqual( fullFold45s );
            expect( seekForward45s.viewportW ).toBe( 1440 );
            expect( seekForward45s.boxes.get( 3 )?.x ).toBe( 900 );
            expect( seekForward45s.boxes.get( 1 )?.parentId ).toBe( 3 );
            expect( seekForward45s.hoveredIds ).toEqual([ 3 ]);
            expect( seekForward45s.activeFlaws ).toEqual([ flawAt42s ]);
            expect( seekForward45s.activeErrors ).toEqual([ errorAt43s ]);
            expect( seekForward45s.activeAnimations ).toEqual([ animAcross45s ]);

            expect( seekBackward12s ).toEqual( fullFold12s );
            expect( classSeek12s ).toEqual( fullFold12s );
            expect( seekBackward12s.scrollY ).toBe( 400 );
            expect( seekBackward12s.boxes.get( 1 )?.value ).toBe( 'draft-1' );
            expect( seekBackward12s.boxes.get( 1 )?.checked ).toBe( true );
            expect( seekBackward12s.boxes.get( 2 )?.scrollLeft ).toBe( 25 );
            expect( seekBackward12s.boxes.get( 2 )?.scrollTop ).toBe( 140 );
            expect( seekBackward12s.boxes.get( 2 )?.x ).toBe( 70 );
            expect( seekBackward12s.hoveredIds ).toEqual([ 1, 2 ]);
            expect( seekBackward12s.pointerX ).toBe( 55 );
            expect( seekBackward12s.pointerY ).toBe( 66 );
            expect( seekBackward12s.activeErrors ).toEqual([ errorAt10s ]);
            expect( seekBackward12s.activeAnimations ).toEqual([ animAcross12s ]);
        });

        it( 'handles snapshot-less streams, pre-snapshot timestamps, banner expiration after 4000ms, and patch cancellation of animations', () =>
        {
            // Arrange
            const lateSnap = createSnapshot( 500, [ createBox({ id : 1, x : 10 }), createBox({ id : 2, x : 20 }) ]);
            const animRemovedMidFlight: ReplayAnimationEvent =
            {
                type      : REPLAY_EVENT_TYPE.ANIMATION,
                targetId  : 1,
                timestamp : 600,
                duration  : 2000,
                easing    : 'linear',
                keyframes : [ { offset : 0, x : 10 }, { offset : 1, x : 210 } ]
            };
            const animCompletedThenMoved: ReplayAnimationEvent =
            {
                type      : REPLAY_EVENT_TYPE.ANIMATION,
                targetId  : 2,
                timestamp : 600,
                duration  : 400,
                easing    : 'linear',
                keyframes : [ { offset : 0, x : 20 }, { offset : 1, x : 120 } ]
            };
            const errorAt600: ReplayErrorEvent =
            {
                type      : REPLAY_EVENT_TYPE.ERROR,
                timestamp : 600,
                source    : 'manual',
                message   : 'Expiring error'
            };
            const patchRemove1At900: ReplayPatchEvent =
            {
                type      : REPLAY_EVENT_TYPE.PATCH,
                timestamp : 900,
                upserts   : [],
                moves     : [],
                removals  : [ 1 ]
            };
            const patchMove2At1500: ReplayPatchEvent =
            {
                type      : REPLAY_EVENT_TYPE.PATCH,
                timestamp : 1500,
                upserts   : [],
                moves     : [ { id : 2, x : 400, y : 20, w : 100, h : 40, order : 2 } ],
                removals  : []
            };
            const stream: ReplayEvent[] =
            [
                lateSnap,
                animRemovedMidFlight,
                animCompletedThenMoved,
                errorAt600,
                patchRemove1At900,
                patchMove2At1500
            ];

            // Act
            const emptyIdx = findNearestKeyframeIndex([], 100 );
            const noSnapIdx = findNearestKeyframeIndex([ { type : REPLAY_EVENT_TYPE.POINTER, timestamp : 50, x : 1, y : 2 } ], 100 );
            const preFirstSnapIdx = findNearestKeyframeIndex( stream, 100 );

            const stateAt1100 = foldEventsToState( null, stream, 1100 );
            const stateAfterBannerExpiry = foldEventsToState( null, stream, 600 + DEFAULT_BANNER_DURATION_MS + 1 );

            // Assert
            expect( emptyIdx ).toBe( -1 );
            expect( noSnapIdx ).toBe( -1 );
            expect( preFirstSnapIdx ).toBe( 0 );

            expect( stateAt1100.boxes.has( 1 )).toBe( false );
            expect( stateAt1100.activeAnimations ).toEqual([]);
            expect( stateAt1100.boxes.get( 2 )?.x ).toBe( 120 );
            expect( stateAt1100.activeErrors ).toEqual([ errorAt600 ]);

            expect( stateAfterBannerExpiry.boxes.get( 2 )?.x ).toBe( 400 );
            expect( stateAfterBannerExpiry.activeErrors ).toEqual([]);
        });

        it( 'folds hiddenIds and shownIds visibility toggles across state folding and rolling ring-buffer eviction without deleting boxes', () =>
        {
            // Arrange
            const modalBox = createBox({
                id      : 10,
                tag     : 'div',
                x       : 200,
                y       : 120,
                w       : 480,
                h       : 320,
                styleId : 7
            });
            const initialSnap = createSnapshot( 0, [ modalBox ]);
            const hidePatch: ReplayPatchEvent =
            {
                type      : REPLAY_EVENT_TYPE.PATCH,
                timestamp : 10000,
                upserts   : [],
                moves     : [],
                removals  : [],
                hiddenIds : [ 10 ]
            };
            const showAndResizePatch: ReplayPatchEvent =
            {
                type      : REPLAY_EVENT_TYPE.PATCH,
                timestamp : 45000,
                upserts   : [],
                moves     : [ { id : 10, x : 200, y : 140, w : 500, h : 340, order : 0 } ],
                removals  : [],
                shownIds  : [ 10 ]
            };

            const keyframer  = new AdaptiveKeyframer({ minCooldownMs : 0, maxBoxDeltas : 1 });
            const ringBuffer = new RollingRingBuffer( 30000 );
            const styles: Record<number, VisualStyleRecord> =
            {
                7 : { bg : 'rgb(15, 23, 42)' }
            };

            // Act
            keyframer.recordEvent( initialSnap, 1 );
            const hideTriggeredKeyframe = keyframer.recordEvent( hidePatch, 1 );

            ringBuffer.push( initialSnap );
            ringBuffer.push( hidePatch );
            ringBuffer.push({ type : REPLAY_EVENT_TYPE.POINTER, timestamp : 42000, x : 50, y : 60 });

            const clipWhileHidden    = ringBuffer.exportClip({ styles : styles, createdAt : 1000 });
            const decodedWhileHidden = decodeReplayFrame( clipWhileHidden );
            const anchorBoxHidden    = ( decodedWhileHidden.events[ 0 ] as ReplaySnapshotEvent ).boxes[ 0 ];

            ringBuffer.push( showAndResizePatch );
            const clipAfterShown    = ringBuffer.exportClip({ styles : styles, createdAt : 1000 });
            const decodedAfterShown = decodeReplayFrame( clipAfterShown );
            const stateAtClipEnd    = foldEventsToState( null, decodedAfterShown.events, decodedAfterShown.duration );

            // Assert
            expect( hideTriggeredKeyframe ).toBe( false );
            expect( clipWhileHidden.v ).toBe( REPLAY_PROTOCOL_VERSION );
            expect( anchorBoxHidden?.id ).toBe( 10 );
            expect( anchorBoxHidden?.hidden ).toBe( true );
            expect( decodedWhileHidden.styles[ 7 ]).toEqual({ bg : 'rgb(15, 23, 42)' });
            expect( stateAtClipEnd.boxes.get( 10 )?.hidden ).toBeUndefined();
            expect( stateAtClipEnd.boxes.get( 10 )?.y ).toBe( 140 );
            expect( stateAtClipEnd.boxes.get( 10 )?.w ).toBe( 500 );
        });

        it( 'applies partial VisualGeometryUpdate moves onto an existing box without overwriting omitted y, w, h, or order fields (Finding #3)', () =>
        {
            // Arrange
            const initialBox = createBox({
                id    : 1,
                x     : 20,
                y     : 50,
                w     : 300,
                h     : 120,
                order : 4
            });
            const initialSnap = createSnapshot( 0, [ initialBox ]);
            const partialMovePatch: ReplayPatchEvent =
            {
                type      : REPLAY_EVENT_TYPE.PATCH,
                timestamp : 120,
                upserts   : [],
                moves     : [ { id : 1, x : 180 } ],
                removals  : []
            };

            // Act
            const folded       = foldEventsToState( null, [ initialSnap, partialMovePatch ], 120 );
            const boxAfterMove = folded.boxes.get( 1 );

            // Assert
            expect( boxAfterMove ).toBeDefined();
            expect( boxAfterMove?.x ).toBe( 180 );
            expect( boxAfterMove?.y ).toBe( 50 );
            expect( boxAfterMove?.w ).toBe( 300 );
            expect( boxAfterMove?.h ).toBe( 120 );
            expect( boxAfterMove?.order ).toBe( 4 );
        });

        it( 'folds ReplayInputEvent values into box.value for form controls only and leaves contenteditable host text to patches while still applying checked (Finding #46)', () =>
        {
            // Arrange
            const editableHeadline = createBox({
                id   : 1,
                tag  : 'div',
                text : 'Original headline'
            });
            const titleInput = createBox({
                id    : 2,
                tag   : 'input',
                value : 'Original headline'
            });
            const notesArea = createBox({
                id    : 3,
                tag   : 'textarea',
                value : ''
            });
            const ariaSwitch = createBox({
                id      : 4,
                tag     : 'div',
                checked : false
            });
            const initialSnap = createSnapshot( 0, [ editableHeadline, titleInput, notesArea, ariaSwitch ]);
            const contentEditableInput: ReplayInputEvent =
            {
                type      : REPLAY_EVENT_TYPE.INPUT,
                timestamp : 150,
                targetId  : 1,
                value     : 'Edited headline\nSecond paragraph of the whole editor document'
            };
            const formControlInput: ReplayInputEvent =
            {
                type      : REPLAY_EVENT_TYPE.INPUT,
                timestamp : 180,
                targetId  : 2,
                value     : 'Edited headline'
            };
            const textareaInput: ReplayInputEvent =
            {
                type      : REPLAY_EVENT_TYPE.INPUT,
                timestamp : 185,
                targetId  : 3,
                value     : 'Multi\nline'
            };
            const switchInput: ReplayInputEvent =
            {
                type      : REPLAY_EVENT_TYPE.INPUT,
                timestamp : 190,
                targetId  : 4,
                value     : 'on',
                checked   : true
            };

            // Act
            const events   = [ initialSnap, contentEditableInput, formControlInput, textareaInput, switchInput ];
            const folded   = foldEventsToState( null, events, 200 );
            const seeked   = new StateFolder( events ).seek( 200 );
            const divBox   = folded.boxes.get( 1 );
            const inputBox = folded.boxes.get( 2 );
            const areaBox  = folded.boxes.get( 3 );
            const swBox    = folded.boxes.get( 4 );

            // Assert
            expect( divBox?.text ).toBe( 'Original headline' );
            expect( divBox?.value ).toBeUndefined();
            expect( inputBox?.value ).toBe( 'Edited headline' );
            expect( inputBox?.text ).toBeUndefined();
            expect( areaBox?.value ).toBe( 'Multi\nline' );
            expect( swBox?.checked ).toBe( true );
            expect( swBox?.text ).toBeUndefined();
            expect( swBox?.value ).toBeUndefined();
            expect( seeked.boxes.get( 1 )?.text ).toBe( 'Original headline' );
        });

        it( 'advances StateFolder.seek incrementally on forward playback with copy-on-write box isolation and exact backward/keyframe parity (Finding #2)', () =>
        {
            // Arrange
            const events: ReplayEvent[] =
            [
                createSnapshot( 0, [
                    createBox({ id : 1, tag : 'div', x : 10, y : 10, text : 'Static' }),
                    createBox({ id : 2, tag : 'input', x : 20, y : 40, value : 'a' }),
                    createBox({ id : 3, tag : 'div', x : 0, y : 80 })
                ]),
                {
                    type      : REPLAY_EVENT_TYPE.ANIMATION,
                    timestamp : 0,
                    targetId  : 3,
                    duration  : 500,
                    easing    : 'linear',
                    keyframes :
                    [
                        { offset : 0, x : 0 },
                        { offset : 1, x : 200 }
                    ]
                },
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 100,
                    upserts   : [],
                    moves     : [ { id : 2, x : 60 } ],
                    removals  : [],
                    hiddenIds : [ 2 ]
                },
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 200,
                    upserts   : [],
                    moves     : [],
                    removals  : [],
                    shownIds  : [ 2 ]
                },
                {
                    type      : REPLAY_EVENT_TYPE.INPUT,
                    timestamp : 300,
                    targetId  : 2,
                    value     : 'updated'
                },
                {
                    type      : REPLAY_EVENT_TYPE.SCROLL,
                    timestamp : 400,
                    targetId  : 2,
                    scrollX   : 12,
                    scrollY   : 34
                },
                createSnapshot( 1000, [
                    createBox({ id : 1, tag : 'div', x : 10, y : 10, text : 'Static KF2' }),
                    createBox({ id : 4, tag : 'div', x : 50, y : 50, text : 'Mounted KF2' })
                ]),
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 1100,
                    upserts   : [],
                    moves     : [ { id : 4, y : 90 } ],
                    removals  : []
                }
            ];
            const folder = new StateFolder( events );

            // Act
            const s0    = folder.seek( 0 );
            const s100  = folder.seek( 100 );
            const s250  = folder.seek( 250 );
            const s450  = folder.seek( 450 );
            const s600  = folder.seek( 600 );
            const s1050 = folder.seek( 1050 );
            const s1150 = folder.seek( 1150 );
            const back  = folder.seek( 250 );
            const fwd   = folder.seek( 450 );

            // Assert
            expect( s100.boxes.get( 1 )).toBe( s0.boxes.get( 1 ));
            expect( s450.boxes.get( 1 )).toBe( s0.boxes.get( 1 ));
            expect( s0.boxes.get( 2 )?.x ).toBe( 20 );
            expect( s0.boxes.get( 2 )?.hidden ).toBeUndefined();
            expect( s0.boxes.get( 3 )?.x ).toBe( 0 );
            expect( s100.boxes.get( 2 )?.x ).toBe( 60 );
            expect( s100.boxes.get( 2 )?.hidden ).toBe( true );
            expect( s250.boxes.get( 2 )?.hidden ).toBeUndefined();
            expect( s250.boxes.get( 3 )?.x ).toBe( 100 );
            expect( s450.boxes.get( 2 )?.value ).toBe( 'updated' );
            expect( s450.boxes.get( 2 )?.scrollTop ).toBe( 34 );
            expect( s600.boxes.get( 3 )?.x ).toBe( 200 );
            expect( s600 ).toEqual( new StateFolder( events ).seek( 600 ));
            expect( s1050 ).toEqual( new StateFolder( events ).seek( 1050 ));
            expect( s1150 ).toEqual( new StateFolder( events ).seek( 1150 ));
            expect( back ).toEqual( new StateFolder( events ).seek( 250 ));
            expect( fwd ).toEqual( new StateFolder( events ).seek( 450 ));
        });

        it( 'keeps an animation whose target box mounts after the animation starts and applies it once mounted, identically on incremental, fresh, and checkpoint seeks', () =>
        {
            // Arrange
            const slideIn: ReplayAnimationEvent =
            {
                type      : REPLAY_EVENT_TYPE.ANIMATION,
                timestamp : 1000,
                targetId  : 7,
                duration  : 2000,
                easing    : 'linear',
                keyframes :
                [
                    { offset : 0, x : 0 },
                    { offset : 1, x : 200 }
                ]
            };
            const mountPatch: ReplayPatchEvent =
            {
                type      : REPLAY_EVENT_TYPE.PATCH,
                timestamp : 1050,
                upserts   : [ createBox({ id : 7, x : 0, y : 300 }) ],
                moves     : [],
                removals  : []
            };
            const events: ReplayEvent[] =
            [
                createSnapshot( 0, [ createBox({ id : 1, x : 10, y : 10 }) ]),
                slideIn,
                mountPatch
            ];
            const checkpointEvents: ReplayEvent[] =
            [
                ...events,
                createSnapshot( 1200, [
                    createBox({ id : 1, x : 10, y : 10 }),
                    createBox({ id : 7, x : 20, y : 300 })
                ])
            ];
            const folder = new StateFolder( events );

            // Act
            const beforeMount   = folder.seek( 1020 );
            const incremental   = folder.seek( 1400 );
            const fresh         = new StateFolder( events ).seek( 1400 );
            const folded        = foldEventsToState( null, events, 1400 );
            const viaCheckpoint = new StateFolder( checkpointEvents ).seek( 1400 );
            const afterEnd      = new StateFolder( events ).seek( 3500 );

            // Assert
            expect( beforeMount.boxes.has( 7 )).toBe( false );
            expect( beforeMount.activeAnimations ).toEqual([ slideIn ]);
            expect( viaCheckpoint.boxes.get( 7 )?.x ).toBe( 40 );
            expect( viaCheckpoint.activeAnimations ).toEqual([ slideIn ]);
            expect( incremental.boxes.get( 7 )?.x ).toBe( 40 );
            expect( incremental.activeAnimations ).toEqual([ slideIn ]);
            expect( fresh.boxes.get( 7 )?.x ).toBe( 40 );
            expect( fresh.activeAnimations ).toEqual([ slideIn ]);
            expect( folded.boxes.get( 7 )?.x ).toBe( 40 );
            expect( incremental ).toEqual( fresh );
            expect( afterEnd.boxes.get( 7 )?.x ).toBe( 200 );
            expect( afterEnd.activeAnimations ).toEqual([]);
        });

        it( 'preserves non-linear curve progression and velocity when sliceAnimationAtCutoff slices mid-flight cubic-bezier animations (Finding #39)', () =>
        {
            // Arrange
            const easeInAnim: ReplayAnimationEvent =
            {
                type      : REPLAY_EVENT_TYPE.ANIMATION,
                timestamp : 0,
                targetId  : 1,
                duration  : 1000,
                easing    : 'ease-in',
                keyframes :
                [
                    { offset : 0, x : 0, opacity : '0' },
                    { offset : 1, x : 200, opacity : '1' }
                ]
            };

            // Act
            const sliced       = sliceAnimationAtCutoff( easeInAnim, 500 );
            const origAt625    = interpolateAnimationKeyframeAt( easeInAnim, 625 );
            const slicedAt625  = interpolateAnimationKeyframeAt( sliced, 625 );
            const origAt750    = interpolateAnimationKeyframeAt( easeInAnim, 750 );
            const slicedAt750  = interpolateAnimationKeyframeAt( sliced, 750 );
            const origAt900    = interpolateAnimationKeyframeAt( easeInAnim, 900 );
            const slicedAt900  = interpolateAnimationKeyframeAt( sliced, 900 );

            // Assert
            expect( sliced.timestamp ).toBe( 500 );
            expect( sliced.duration ).toBe( 500 );
            expect( sliced.easing ).toBe( 'linear' );
            expect( slicedAt625.x ).toBeCloseTo( origAt625.x ?? 0, 1 );
            expect( slicedAt750.x ).toBeCloseTo( origAt750.x ?? 0, 2 );
            expect( slicedAt900.x ).toBeCloseTo( origAt900.x ?? 0, 0 );
            expect( Number( slicedAt750.opacity )).toBeCloseTo( Number( origAt750.opacity ), 2 );
        });

        it( 'prunes unreferenced styles while retaining transitive ext chains and hoverStyleId references via pickReferencedStyles', () =>
        {
            // Arrange
            const styles: Record<number, VisualStyleRecord> =
            {
                1  : { fontFamily : 'Inter, sans-serif' },
                2  : { ext : [ 1 ], color : '#ffffff' },
                3  : { ext : [ 2 ], bg : '#0f172a' },
                4  : { ext : [ 1 ], bg : '#2563eb' },
                99 : { bg : '#ef4444' }
            };
            const events: ReplayEvent[] =
            [
                createSnapshot( 0, [ createBox({ id : 1, styleId : 3, hoverStyleId : 4 }) ])
            ];

            // Act
            const picked = pickReferencedStyles( styles, events );

            // Assert
            expect( Object.keys( picked ).map( Number ).sort(( a, b ) => a - b )).toEqual([ 1, 2, 3, 4 ]);
            expect( picked[ 3 ]).not.toBe( styles[ 3 ]);
            expect( picked[ 99 ]).toBeUndefined();
        });
    });

    describe( 'snapshot fonts propagation', () =>
    {
        it( 'carries the latest non-empty snapshot fonts through foldEventsToState and buildSnapshotFromFolded', () =>
        {
            // Arrange
            const fonts  = '@font-face{font-family:A;src:local(A)}';
            const events = [
                createSnapshot( 0, [ createBox({ id : 1 }) ], {}),
                createSnapshot( 100, [ createBox({ id : 1 }) ], {})
            ];
            events[ 0 ] = { ...events[ 0 ]!, fonts : fonts } as ReplaySnapshotEvent;

            // Act
            const folded = foldEventsToState( events[ 0 ] as ReplaySnapshotEvent, events.slice( 1 ), 200 );
            const rebuilt = buildSnapshotFromFolded( folded, 200, 4, 1 );
            const noFonts = foldEventsToState( createSnapshot( 0, [ createBox({ id : 1 }) ]), [], 10 );

            // Assert
            expect( folded.fonts ).toBe( fonts );
            expect( rebuilt.fonts ).toBe( fonts );
            expect( 'fonts' in buildSnapshotFromFolded( noFonts, 10, 4, 1 )).toBe( false );
        });
    });

    it( 'glides the pointer between samples 40ms apart and holds it across a rest longer than 100ms', () =>
    {
        // Arrange
        const events: ReplayEvent[] =
        [
            createSnapshot( 0, []),
            { type : REPLAY_EVENT_TYPE.POINTER, timestamp : 0, x : 0, y : 10 },
            { type : REPLAY_EVENT_TYPE.POINTER, timestamp : 40, x : 40, y : 10 },
            { type : REPLAY_EVENT_TYPE.POINTER, timestamp : 1000, x : 200, y : 10 }
        ];
        const folder = new StateFolder( events );

        // Act
        const mid  = folder.seek( 20 );
        const rest = folder.seek( 200 );
        const at   = folder.seek( 40 );

        // Assert
        expect( mid.pointerX ).toBeCloseTo( 20 );
        expect( mid.pointerY ).toBeCloseTo( 10 );
        expect( rest.pointerX ).toBe( 40 );
        expect( rest.pointerY ).toBe( 10 );
        expect( at.pointerX ).toBe( 40 );
    });

    it( 'interpolates none <-> translate() keyframes smoothly, rebases future animations at cutoffMs < timestamp, and clones boxes in buildSnapshotFromFolded', () =>
    {
        // Arrange
        const anim: ReplayAnimationEvent =
        {
            type      : REPLAY_EVENT_TYPE.ANIMATION,
            targetId  : 1,
            timestamp : 100,
            duration  : 100,
            easing    : 'linear',
            keyframes :
            [
                { offset : 0, transform : 'none' },
                { offset : 1, transform : 'translate(40px, 20px)' }
            ]
        };
        const folded = foldEventsToState( createSnapshot( 0, [ createBox({ id : 1, text : 'Orig' }) ]), [], 0 );

        // Act
        const midKf   = interpolateAnimationKeyframeAt( anim, 150 );
        const rebased = sliceAnimationAtCutoff( anim, 40 );
        const snap    = buildSnapshotFromFolded( folded, 0, 2, 0 );
        snap.boxes[ 0 ]!.text = 'Mutated';

        // Assert
        expect( midKf.transform ).toBe( 'translate(20px, 10px)' );
        expect( rebased?.timestamp ).toBe( 100 );
        expect( rebased?.duration ).toBe( 100 );
        expect( folded.boxes.get( 1 )?.text ).toBe( 'Orig' );
    });

    it( 'ignores stale out-of-order events at or before anchor.timestamp in RollingRingBuffer so newer anchor state is never clobbered', () =>
    {
        // Arrange
        const ring   = new RollingRingBuffer( 10000 );
        const styles = { 1 : { bg : 'rgb(15, 23, 42)' } };

        ring.push( createSnapshot( 0, [
            createBox({ id : 1, x : 10, y : 20, w : 100, h : 40 }),
            createBox({ id : 2, x : 50, y : 60, w : 120, h : 50 })
        ]));
        ring.push({
            type      : REPLAY_EVENT_TYPE.PATCH,
            timestamp : 2000,
            upserts   : [],
            moves     : [ { id : 1, x : 200, y : 250 } ],
            removals  : []
        });
        // Advance window so anchor moves to t=10000 with box 1 at (200, 250)
        ring.push({ type : REPLAY_EVENT_TYPE.POINTER, timestamp : 20000, x : 300, y : 400 });

        // Act: deliver stale out-of-order events with timestamp <= 10000
        ring.pushMany([
            {
                type      : REPLAY_EVENT_TYPE.PATCH,
                timestamp : 5000,
                upserts   : [ createBox({ id : 1, x : 5, y : 5, text : 'stale' }) ],
                moves     : [],
                removals  : [ 2 ]
            },
            createSnapshot( 4000, [ createBox({ id : 99, x : 0, y : 0 }) ]),
            { type : REPLAY_EVENT_TYPE.RESIZE, timestamp : 3000, viewportW : 320, viewportH : 240 },
            { type : REPLAY_EVENT_TYPE.SCROLL, timestamp : 2000, scrollX : 88, scrollY : 999 },
            {
                type      : REPLAY_EVENT_TYPE.ANIMATION,
                targetId  : 1,
                timestamp : 1000,
                duration  : 500,
                easing    : 'linear',
                keyframes : [ { offset : 0, x : 0 }, { offset : 1, x : 1 } ]
            }
        ]);

        const clip   = decodeReplayFrame( ring.exportClip({ styles : styles }));
        const anchor = clip.events[ 0 ] as ReplaySnapshotEvent;

        // Assert: anchor snapshot retains the newer state at t=10000
        expect( clip.sessionOffsetMs ).toBe( 10000 );
        expect( anchor.viewportW ).toBe( 1280 );
        expect( anchor.viewportH ).toBe( 800 );
        expect( anchor.scrollX ).toBe( 0 );
        expect( anchor.scrollY ).toBe( 0 );
        expect( anchor.boxes.map(( b ) => b.id )).toEqual([ 1, 2 ]);
        expect( anchor.boxes.find(( b ) => b.id === 1 )?.x ).toBe( 200 );
        expect( anchor.boxes.find(( b ) => b.id === 1 )?.y ).toBe( 250 );
    });

    it( 'cancels in-flight animations on T_PATCH moves and existing-box upserts so stale animations do not overwrite patched geometry', () =>
    {
        // Arrange
        const baseSnap = createSnapshot( 0, [ createBox({ id : 1, x : 0, y : 10, w : 100, h : 40 }) ]);
        const anim: ReplayAnimationEvent =
        {
            type      : REPLAY_EVENT_TYPE.ANIMATION,
            targetId  : 1,
            timestamp : 100,
            duration  : 1000,
            easing    : 'linear',
            keyframes : [ { offset : 0, x : 0 }, { offset : 1, x : 200 } ]
        };
        const moveEvents: ReplayEvent[] =
        [
            baseSnap,
            anim,
            {
                type      : REPLAY_EVENT_TYPE.PATCH,
                timestamp : 400,
                upserts   : [],
                moves     : [ { id : 1, x : 500 } ],
                removals  : []
            }
        ];
        const upsertEvents: ReplayEvent[] =
        [
            baseSnap,
            anim,
            {
                type      : REPLAY_EVENT_TYPE.PATCH,
                timestamp : 400,
                upserts   : [ createBox({ id : 1, x : 750, y : 10, w : 100, h : 40 }) ],
                moves     : [],
                removals  : []
            }
        ];

        // Act
        const moveMid   = new StateFolder( moveEvents ).seek( 600 );
        const moveEnd   = new StateFolder( moveEvents ).seek( 1200 );
        const upsertMid = new StateFolder( upsertEvents ).seek( 600 );
        const upsertEnd = new StateFolder( upsertEvents ).seek( 1200 );

        // Assert
        expect( moveMid.boxes.get( 1 )?.x ).toBe( 500 );
        expect( moveMid.activeAnimations ).toEqual([]);
        expect( moveEnd.boxes.get( 1 )?.x ).toBe( 500 );

        expect( upsertMid.boxes.get( 1 )?.x ).toBe( 750 );
        expect( upsertMid.activeAnimations ).toEqual([]);
        expect( upsertEnd.boxes.get( 1 )?.x ).toBe( 750 );
    });

    it( 'supports CSS Color 4 color-mix() interpolation, percentage alpha in rgb(), and ~160ms smooth-scroll glide across window & container scroll events', () =>
    {
        // Arrange
        const anim: ReplayAnimationEvent =
        {
            type      : REPLAY_EVENT_TYPE.ANIMATION,
            targetId  : 1,
            timestamp : 0,
            duration  : 1000,
            easing    : 'linear',
            keyframes :
            [
                { offset : 0, bg : 'oklch(0.6 0.2 250 / 50%)', color : 'rgb(100% 0% 0% / 50%)' },
                { offset : 1, bg : 'oklch(0.8 0.1 140)', color : 'rgb(0% 100% 0% / 100%)' }
            ]
        };
        const snap0 = createSnapshot( 0, [ createBox({ id : 1, scrollable : true, scrollLeft : 0, scrollTop : 0 }) ]);
        const events: ReplayEvent[] =
        [
            snap0,
            { type : REPLAY_EVENT_TYPE.SCROLL, timestamp : 100, scrollX : 0, scrollY : 0 },
            { type : REPLAY_EVENT_TYPE.SCROLL, timestamp : 200, scrollX : 40, scrollY : 100 },
            { type : REPLAY_EVENT_TYPE.SCROLL, timestamp : 100, targetId : 1, scrollX : 0, scrollY : 0 },
            { type : REPLAY_EVENT_TYPE.SCROLL, timestamp : 200, targetId : 1, scrollX : 20, scrollY : 80 },
            // Idle gap > 160ms must NOT glide prematurely
            { type : REPLAY_EVENT_TYPE.SCROLL, timestamp : 600, scrollX : 40, scrollY : 300 }
        ];

        // Act
        const midKf        = interpolateAnimationKeyframeAt( anim, 250 );
        const midGlideFold = foldEventsToState( null, events, 150 );
        const idleFold     = foldEventsToState( null, events, 400 );
        const seeked       = new StateFolder( events ).seek( 150 );

        // Assert
        expect( midKf.bg ).toBe( 'color-mix(in oklab, oklch(0.6 0.2 250 / 50%) 75%, oklch(0.8 0.1 140))' );
        expect( midKf.color ).toBe( 'rgba(191, 64, 0, 0.625)' );

        expect( midGlideFold.scrollX ).toBeCloseTo( 20, 4 );
        expect( midGlideFold.scrollY ).toBeCloseTo( 50, 4 );
        expect( midGlideFold.boxes.get( 1 )?.scrollLeft ).toBeCloseTo( 10, 4 );
        expect( midGlideFold.boxes.get( 1 )?.scrollTop ).toBeCloseTo( 40, 4 );
        expect( seeked.scrollY ).toBeCloseTo( 50, 4 );
        expect( seeked.boxes.get( 1 )?.scrollTop ).toBeCloseTo( 40, 4 );

        // Gap 200 -> 600 is 400ms (> 160ms): holds at 200ms position
        expect( idleFold.scrollY ).toBe( 100 );
    });

    it( 'adopts the first snapshot as anchor and evicts expired events even when a non-snapshot event arrives earlier', () =>
    {
        // Arrange
        const ring = new RollingRingBuffer( 1000 );

        // Act
        ring.push({ type : REPLAY_EVENT_TYPE.POINTER, timestamp : 10, x : 5, y : 5 });
        ring.push( createSnapshot( 100, [ createBox({ id : 1 }) ]) );
        ring.push({ type : REPLAY_EVENT_TYPE.POINTER, timestamp : 200, x : 10, y : 10 });
        ring.push({ type : REPLAY_EVENT_TYPE.POINTER, timestamp : 2500, x : 20, y : 20 });

        // Assert
        expect( ring.sessionOffsetMs ).toBeGreaterThanOrEqual( 1500 );
        expect( ring.eventCount ).toBeLessThan( 4 );
    });
});
