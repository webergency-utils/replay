import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import
{
    CompactorInputItem,
    CompactorWorkerClient,
    buildCompactorWorkerScript,
    createCompactorKernel
}
    from '../compactor';
import
{
    ReplayAnimationEvent,
    ReplayEvent,
    ReplayPatchEvent
}
    from '../types';
import { installMockWorker } from './mocks/browser-apis';

function createPatch(
    timestamp: number,
    options:
    {
        upsertIds? : number[]
        moveIds  ? : number[]
        removals ? : number[]
    } = {}
): ReplayPatchEvent
{
    return {
        type      : 'patch',
        timestamp : timestamp,
        upserts   : ( options.upsertIds ?? []).map(( id ) => ({
            id      : id,
            tag     : 'button',
            x       : 10,
            y       : 20,
            w       : 120,
            h       : 40,
            styleId : 1,
            order   : 0,
            text    : `Label ${timestamp}`
        })),
        moves : ( options.moveIds ?? []).map(( id ) => ({
            id    : id,
            x     : 10,
            y     : 20,
            w     : 120,
            h     : 40,
            order : 0
        })),
        removals : options.removals ?? []
    };
}

function interpolateKeyframeCoord(
    event: ReplayAnimationEvent,
    axis: 'x' | 'y',
    timestamp: number
): number
{
    const offset = event.duration > 0
        ? Math.min( 1, Math.max( 0, ( timestamp - event.timestamp ) / event.duration ))
        : 0;
    const frames = event.keyframes;

    for( let i = 0; i < frames.length - 1; i++ )
    {
        const left  = frames[ i ]!;
        const right = frames[ i + 1 ]!;

        if( offset >= left.offset && offset <= right.offset )
        {
            const span = right.offset - left.offset;
            const t    = span > 0 ? ( offset - left.offset ) / span : 0;
            const a    = left[ axis ] ?? 0;
            const b    = right[ axis ] ?? 0;

            return a + t * ( b - a );
        }
    }

    const last = frames[ frames.length - 1 ];

    return last?.[ axis ] ?? 0;
}

async function flushMicrotasks( turns = 4 ): Promise<void>
{
    for( let i = 0; i < turns; i++ )
    {
        await Promise.resolve();
    }
}

describe( 'Zero-Closure Motion Compactor Kernel & Inline Worker Bridge (U3)', () =>
{
    let restoreWorker: (() => void ) | null = null;
    let activeClient: CompactorWorkerClient | null = null;

    beforeEach(() =>
    {
        vi.useFakeTimers();
    });

    afterEach(() =>
    {
        activeClient?.destroy();
        activeClient = null;
        restoreWorker?.();
        restoreWorker = null;
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it( 'coalesces 300 60fps opacity samples over 5000ms into a single ReplayAnimationEvent (>99% reduction, AE3)', () =>
    {
        // Arrange
        const kernel       = createCompactorKernel();
        const totalSamples = 300;
        const durationMs   = 5000;
        const samples: CompactorInputItem[] = [];

        for( let i = 0; i < totalSamples; i++ )
        {
            const progress  = i / ( totalSamples - 1 );
            const timestamp = Number(( progress * durationMs ).toFixed( 3 ));
            const opacity   = String( Number(( 1 - progress ).toFixed( 6 )));

            samples.push({
                kind      : 'sample',
                targetId  : 42,
                timestamp : timestamp,
                opacity   : opacity
            });
        }

        // Act
        const duringFlight = kernel.ingest( samples, durationMs, 1 );
        const settled      = kernel.settleUpTo( durationMs + 150 );

        // Assert
        expect( duringFlight.events ).toHaveLength( 0 );
        expect( duringFlight.minUnsettledSeq ).toBe( 1 );
        expect( settled.events ).toHaveLength( 1 );
        expect( settled.minUnsettledSeq ).toBeNull();
        expect( settled.events.length / totalSamples ).toBeLessThan( 0.01 );

        const anim = settled.events[ 0 ] as ReplayAnimationEvent;
        expect( anim.type ).toBe( 'animation' );
        expect( anim.targetId ).toBe( 42 );
        expect( anim.timestamp ).toBe( 0 );
        expect( anim.duration ).toBe( 5000 );
        expect( anim.easing ).toBe( 'linear' );
        expect( anim.truncated ).toBeUndefined();
        expect( anim.keyframes ).toHaveLength( 2 );
        expect( anim.keyframes[ 0 ]).toEqual({ offset : 0, opacity : '1' });
        expect( anim.keyframes[ 1 ]).toEqual({ offset : 1, opacity : '0' });
    });

    it( 'simplifies a 120-segment non-linear 2D motion trajectory via RDP within 1.5px tolerance while preserving inflection corners', () =>
    {
        // Arrange
        const kernel  = createCompactorKernel();
        const samples: Array<{ timestamp : number, x : number, y : number }> = [];
        const inputs: CompactorInputItem[] = [];

        for( let i = 0; i <= 120; i++ )
        {
            const timestamp = Math.round(( i / 120 ) * 2000 );
            const jitter    = ( i > 0 && i < 120 && i !== 60 ) ? (( i % 2 === 0 ? 0.35 : -0.35 )) : 0;
            let x: number;
            let y: number;

            if( i <= 60 )
            {
                const p = i / 60;
                x = 200 * p;
                y = 150 * p + jitter;
            }
            else
            {
                const p = ( i - 60 ) / 60;
                x = 200 + 180 * p;
                y = 150 - 130 * p + jitter;
            }

            samples.push({ timestamp : timestamp, x : x, y : y });
            inputs.push({
                kind      : 'sample',
                targetId  : 7,
                timestamp : timestamp,
                x         : x,
                y         : y,
                transform : `translate3d(${x.toFixed( 2 )}px, ${y.toFixed( 2 )}px, 0px)`
            });
        }

        // Act
        kernel.ingest( inputs, 2000, 1 );
        const settled = kernel.settleUpTo( 2200 );

        // Assert
        expect( settled.events ).toHaveLength( 1 );

        const anim = settled.events[ 0 ] as ReplayAnimationEvent;
        expect( anim.type ).toBe( 'animation' );
        expect( anim.timestamp ).toBe( 0 );
        expect( anim.duration ).toBe( 2000 );
        expect( anim.keyframes.length ).toBeGreaterThanOrEqual( 3 );
        expect( anim.keyframes.length ).toBeLessThanOrEqual( 5 );
        expect( anim.keyframes[ 0 ]?.offset ).toBe( 0 );
        expect( anim.keyframes[ 0 ]?.x ).toBe( 0 );
        expect( anim.keyframes[ 0 ]?.y ).toBe( 0 );
        expect( anim.keyframes[ anim.keyframes.length - 1 ]?.offset ).toBe( 1 );
        expect( anim.keyframes[ anim.keyframes.length - 1 ]?.x ).toBe( 380 );
        expect( anim.keyframes[ anim.keyframes.length - 1 ]?.y ).toBe( 20 );

        for( const pt of samples )
        {
            const rx   = interpolateKeyframeCoord( anim, 'x', pt.timestamp );
            const ry   = interpolateKeyframeCoord( anim, 'y', pt.timestamp );
            const dist = Math.hypot( pt.x - rx, pt.y - ry );
            expect( dist ).toBeLessThanOrEqual( 1.5 );
        }
    });

    it( 'preserves discrete color inflection points and splits trajectories separated by >= 140ms idle gaps', () =>
    {
        // Arrange
        const kernel = createCompactorKernel();
        const firstBurst: CompactorInputItem[] =
        [
            { kind : 'sample', targetId : 9, timestamp : 0, opacity : '1', bg : 'rgb(255, 0, 0)' },
            { kind : 'sample', targetId : 9, timestamp : 50, opacity : '0.75', bg : 'rgb(255, 0, 0)' },
            { kind : 'sample', targetId : 9, timestamp : 100, opacity : '0.5', bg : 'rgb(0, 255, 0)' },
            { kind : 'sample', targetId : 9, timestamp : 150, opacity : '0.25', bg : 'rgb(0, 255, 0)' }
        ];
        const secondBurstAfterIdle: CompactorInputItem[] =
        [
            { kind : 'sample', targetId : 9, timestamp : 320, opacity : '0.25' },
            { kind : 'sample', targetId : 9, timestamp : 380, opacity : '0.6' },
            { kind : 'sample', targetId : 9, timestamp : 440, opacity : '1' }
        ];

        // Act
        const r1 = kernel.ingest( firstBurst, 150, 1 );
        const r2 = kernel.ingest( secondBurstAfterIdle, 440, 2 );
        const r3 = kernel.settleUpTo( 600 );

        // Assert
        expect( r1.events ).toHaveLength( 0 );
        expect( r2.events ).toHaveLength( 1 );
        expect( r3.events ).toHaveLength( 1 );

        const firstAnim = r2.events[ 0 ] as ReplayAnimationEvent;
        expect( firstAnim.timestamp ).toBe( 0 );
        expect( firstAnim.duration ).toBe( 150 );
        expect( firstAnim.keyframes.some(( kf ) => kf.bg === 'rgb(0, 255, 0)' && kf.offset > 0 && kf.offset < 1 )).toBe( true );

        const secondAnim = r3.events[ 0 ] as ReplayAnimationEvent;
        expect( secondAnim.timestamp ).toBe( 320 );
        expect( secondAnim.duration ).toBe( 120 );
    });

    it( 'emits normal ReplayPatchEvent updates for discrete single-frame toggles without synthesizing spurious animations', () =>
    {
        // Arrange
        const kernel      = createCompactorKernel();
        const buttonPatch = createPatch( 200, { upsertIds : [ 15 ] });

        // Act
        const passThrough = kernel.ingest([
            { kind : 'patch', patch : buttonPatch },
            { kind : 'sample', targetId : 15, timestamp : 200, bg : 'rgb(37, 99, 235)', color : 'rgb(255, 255, 255)' },
            { kind : 'sample', targetId : 16, timestamp : 220, x : 40, y : 80, w : 100, h : 32 }
        ], 220, 1 );
        const settled = kernel.settleUpTo( 400 );

        // Assert
        expect( passThrough.events ).toEqual([ buttonPatch ]);
        expect( settled.events ).toHaveLength( 1 );
        expect( settled.events[ 0 ]?.type ).toBe( 'patch' );

        const geomPatch = settled.events[ 0 ] as ReplayPatchEvent;
        expect( geomPatch.timestamp ).toBe( 220 );
        expect( geomPatch.moves ).toEqual([
            { id : 16, x : 40, y : 80, w : 100, h : 32 }
        ]);
        expect([ ...passThrough.events, ...settled.events ].some(( ev ) => ev.type === 'animation' )).toBe( false );
    });

    it( 'immediately finalizes active transitions and sample trajectories up to removal timestamp before the removal patch', () =>
    {
        // Arrange
        const kernel       = createCompactorKernel();
        const removalPatch = createPatch( 800, { removals : [ 21, 22 ] });

        kernel.ingest([
            {
                kind      : 'transition',
                targetId  : 21,
                timestamp : 0,
                duration  : 2000,
                easing    : 'ease-out',
                from      : { transform : 'translateX(0px)', opacity : '1' },
                to        : { transform : 'translateX(200px)', opacity : '0' }
            },
            { kind : 'sample', targetId : 22, timestamp : 560, x : 0, y : 0 },
            { kind : 'sample', targetId : 22, timestamp : 640, x : 25, y : 0 },
            { kind : 'sample', targetId : 22, timestamp : 720, x : 50, y : 0 },
            { kind : 'sample', targetId : 22, timestamp : 800, x : 75, y : 0 }
        ], 800, 1 );

        // Act
        const result = kernel.ingest([
            { kind : 'remove', targetId : 22, timestamp : 800 },
            { kind : 'patch', patch : removalPatch }
        ], 800, 2 );

        // Assert
        expect( result.events ).toHaveLength( 3 );
        expect( result.events[ 0 ]?.type ).toBe( 'animation' );
        expect( result.events[ 1 ]?.type ).toBe( 'animation' );
        expect( result.events[ 2 ]).toEqual( removalPatch );

        const transAnim = result.events[ 0 ] as ReplayAnimationEvent;
        expect( transAnim.targetId ).toBe( 21 );
        expect( transAnim.duration ).toBe( 800 );
        expect( transAnim.truncated ).toBe( true );
        expect( transAnim.keyframes[ 1 ]?.transform ).toBe( 'translateX(80px)' );
        expect( transAnim.keyframes[ 1 ]?.opacity ).toBe( '0.6' );

        const sampleAnim = result.events[ 1 ] as ReplayAnimationEvent;
        expect( sampleAnim.targetId ).toBe( 22 );
        expect( sampleAnim.timestamp ).toBe( 560 );
        expect( sampleAnim.duration ).toBe( 240 );
        expect( result.minUnsettledSeq ).toBeNull();
    });

    it( 'falls back cleanly on sync-security-error, revoking blob URL and compacting via requestIdleCallback with zero dropped events', () =>
    {
        // Arrange
        const workerEnv = installMockWorker( 'sync-security-error' );
        restoreWorker   = workerEnv.restore;

        const idleCallbacks: Array<() => void> = [];
        const originalRIC = globalThis.requestIdleCallback;
        Object.defineProperty( globalThis, 'requestIdleCallback', {
            value : ( cb: IdleRequestCallback ): number =>
            {
                idleCallbacks.push(() => cb({ didTimeout : false, timeRemaining : () => 12 }));

                return idleCallbacks.length;
            },
            configurable : true,
            writable     : true
        });

        try
        {
            const delivered: ReplayEvent[] = [];
            activeClient = new CompactorWorkerClient({
                onEvents : ( events ) =>
                {
                    delivered.push( ...events );
                }
            });

            // Act
            activeClient.enqueue([
                { kind : 'patch', patch : createPatch( 10, { upsertIds : [ 1 ] }) },
                { kind : 'sample', targetId : 1, timestamp : 20, opacity : '1' },
                { kind : 'sample', targetId : 1, timestamp : 80, opacity : '0.5' },
                { kind : 'sample', targetId : 1, timestamp : 140, opacity : '0' }
            ], 140 );
            activeClient.enqueue([], 300 );

            while( idleCallbacks.length > 0 )
            {
                const next = idleCallbacks.shift();
                next?.();
            }

            // Assert
            expect( activeClient.mode ).toBe( 'fallback' );
            expect( workerEnv.createdBlobUrls ).toHaveLength( 1 );
            expect( workerEnv.revokedBlobUrls ).toEqual( workerEnv.createdBlobUrls );
            expect( delivered ).toHaveLength( 2 );
            expect( delivered[ 0 ]?.type ).toBe( 'patch' );
            expect( delivered[ 1 ]?.type ).toBe( 'animation' );
        }
        finally
        {
            Object.defineProperty( globalThis, 'requestIdleCallback', {
                value        : originalRIC,
                configurable : true,
                writable     : true
            });
        }
    });

    it( 'falls back cleanly on async-error, revoking blob URL and delivering queued seq batches on main thread', async () =>
    {
        // Arrange
        const workerEnv = installMockWorker( 'async-error' );
        restoreWorker   = workerEnv.restore;

        const delivered: ReplayEvent[] = [];
        activeClient = new CompactorWorkerClient({
            idleFallbackMs : 50,
            onEvents       : ( events ) =>
            {
                delivered.push( ...events );
            }
        });

        // Act
        activeClient.enqueue([
            { kind : 'patch', patch : createPatch( 50, { upsertIds : [ 3 ] }) }
        ], 50 );
        activeClient.enqueue([
            {
                kind      : 'transition',
                targetId  : 3,
                timestamp : 100,
                duration  : 200,
                from      : { opacity : '0' },
                to        : { opacity : '1' }
            }
        ], 100 );
        activeClient.enqueue([
            { kind : 'transition-end', targetId : 3, timestamp : 300 }
        ], 300 );

        await flushMicrotasks();
        vi.advanceTimersByTime( 60 );

        // Assert
        expect( activeClient.mode ).toBe( 'fallback' );
        expect( workerEnv.instances[ 0 ]?.terminated ).toBe( true );
        expect( workerEnv.revokedBlobUrls ).toEqual( workerEnv.createdBlobUrls );
        expect( delivered ).toHaveLength( 2 );
        expect( delivered[ 0 ]?.type ).toBe( 'patch' );
        expect( delivered[ 1 ]?.type ).toBe( 'animation' );
    });

    it( 'falls back cleanly on silent-timeout past 150ms using 50ms setTimeout fallback with zero dropped events', () =>
    {
        // Arrange
        const workerEnv = installMockWorker( 'silent-timeout' );
        restoreWorker   = workerEnv.restore;

        const originalRIC = globalThis.requestIdleCallback;
        Object.defineProperty( globalThis, 'requestIdleCallback', {
            value        : undefined,
            configurable : true,
            writable     : true
        });

        try
        {
            const delivered: ReplayEvent[] = [];
            activeClient = new CompactorWorkerClient({
                handshakeTimeoutMs : 150,
                idleFallbackMs     : 50,
                onEvents           : ( events ) =>
                {
                    delivered.push( ...events );
                }
            });

            // Act
            activeClient.enqueue([
                { kind : 'patch', patch : createPatch( 25, { upsertIds : [ 8 ] }) }
            ], 25 );
            activeClient.enqueue([
                { kind : 'sample', targetId : 8, timestamp : 40, x : 0, y : 0 },
                { kind : 'sample', targetId : 8, timestamp : 100, x : 50, y : 0 },
                { kind : 'sample', targetId : 8, timestamp : 160, x : 100, y : 0 }
            ], 160 );
            activeClient.enqueue([], 320 );

            vi.advanceTimersByTime( 150 );
            expect( activeClient.mode ).toBe( 'fallback' );
            expect( workerEnv.instances[ 0 ]?.terminated ).toBe( true );
            expect( workerEnv.revokedBlobUrls ).toEqual( workerEnv.createdBlobUrls );

            vi.advanceTimersByTime( 50 );

            // Assert
            expect( delivered ).toHaveLength( 2 );
            expect( delivered[ 0 ]?.type ).toBe( 'patch' );
            expect( delivered[ 1 ]?.type ).toBe( 'animation' );
        }
        finally
        {
            Object.defineProperty( globalThis, 'requestIdleCallback', {
                value        : originalRIC,
                configurable : true,
                writable     : true
            });
        }
    });

    it( 'synchronously drains pending delta tail and truncates an earlier acked 4000ms slide transition + unacked continuation to 1500ms (150px, truncated: true, AE6)', async () =>
    {
        // Arrange
        const workerEnv = installMockWorker( 'instant' );
        restoreWorker   = workerEnv.restore;

        const asyncDelivered: ReplayEvent[] = [];
        activeClient = new CompactorWorkerClient({
            onEvents : ( events ) =>
            {
                asyncDelivered.push( ...events );
            }
        });
        await flushMicrotasks();

        const initialAckedPatch = createPatch( 0, { upsertIds : [ 50 ] });
        activeClient.enqueue([
            { kind : 'patch', patch : initialAckedPatch },
            {
                kind      : 'transition',
                targetId  : 50,
                timestamp : 0,
                duration  : 4000,
                easing    : 'linear',
                from      : { x : 0, transform : 'translateX(0px)' },
                to        : { x : 400, transform : 'translateX(400px)' }
            },
            { kind : 'sample', targetId : 51, timestamp : 1260, x : 0, y : 10 },
            { kind : 'sample', targetId : 51, timestamp : 1340, x : 40, y : 10 },
            { kind : 'sample', targetId : 51, timestamp : 1420, x : 80, y : 10 }
        ], 1420 );
        await flushMicrotasks();
        expect( asyncDelivered ).toEqual([ initialAckedPatch ]);

        workerEnv.setMode( 'delayed' );
        const workerInstance = workerEnv.instances[ 0 ]!;
        const latePatch      = createPatch( 1250, { upsertIds : [ 99 ] });

        // Queue unacked batches by posting while worker is delayed
        const delayedEnv = installMockWorker( 'delayed' );
        const delayedDelivered: ReplayEvent[] = [];
        const delayedClient = new CompactorWorkerClient({
            onEvents : ( events ) =>
            {
                delayedDelivered.push( ...events );
            }
        });
        await flushMicrotasks();

        delayedClient.enqueue([
            {
                kind      : 'transition',
                targetId  : 60,
                timestamp : 0,
                duration  : 4000,
                easing    : 'linear',
                from      : { x : 0, transform : 'translateX(0px)' },
                to        : { x : 400, transform : 'translateX(400px)' }
            },
            { kind : 'patch', patch : latePatch }
        ], 1250 );

        // Also enqueue continuation on the first client before its worker can reply
        const origPost = workerInstance.postMessage.bind( workerInstance );
        const heldMessages: unknown[] = [];
        workerInstance.postMessage = ( msg: unknown ): void =>
        {
            heldMessages.push( msg );
        };

        activeClient.enqueue([
            { kind : 'sample', targetId : 51, timestamp : 1500, x : 100, y : 10 },
            { kind : 'patch', patch : latePatch }
        ], 1500 );

        // Act
        const ackedPlusUnackedTail = activeClient.drainPendingTail( 1500 );
        const pureUnackedTail      = delayedClient.drainPendingTail( 1500 );

        // Flush delayed worker messages afterward to prove zero duplicate emissions
        workerInstance.postMessage = origPost;

        for( const held of heldMessages )
        {
            workerInstance.postMessage( held );
        }

        delayedEnv.instances[ 0 ]?.flushDelayedMessages();
        await flushMicrotasks();

        // Assert
        const slide50 = ackedPlusUnackedTail.find(
            ( ev ): ev is ReplayAnimationEvent => ev.type === 'animation' && ev.targetId === 50
        );
        const cont51 = ackedPlusUnackedTail.find(
            ( ev ): ev is ReplayAnimationEvent => ev.type === 'animation' && ev.targetId === 51
        );
        const tailPatches = ackedPlusUnackedTail.filter(( ev ) => ev.type === 'patch' );

        expect( slide50 ).toBeDefined();
        expect( slide50?.timestamp ).toBe( 0 );
        expect( slide50?.duration ).toBe( 1500 );
        expect( slide50?.truncated ).toBe( true );
        expect( slide50?.keyframes[ 0 ]).toEqual({ offset : 0, x : 0, transform : 'translateX(0px)' });
        expect( slide50?.keyframes[ 1 ]).toEqual({ offset : 1, x : 150, transform : 'translateX(150px)' });

        expect( cont51 ).toBeDefined();
        expect( cont51?.timestamp ).toBe( 1260 );
        expect( cont51?.duration ).toBe( 240 );
        expect( cont51?.truncated ).toBe( true );
        expect( tailPatches ).toEqual([ latePatch ]);
        expect( asyncDelivered ).toEqual([ initialAckedPatch ]);

        const slide60 = pureUnackedTail.find(
            ( ev ): ev is ReplayAnimationEvent => ev.type === 'animation' && ev.targetId === 60
        );
        expect( slide60?.duration ).toBe( 1500 );
        expect( slide60?.truncated ).toBe( true );
        expect( slide60?.keyframes[ 1 ]?.x ).toBe( 150 );
        expect( slide60?.keyframes[ 1 ]?.transform ).toBe( 'translateX(150px)' );
        expect( pureUnackedTail.filter(( ev ) => ev.type === 'patch' )).toEqual([ latePatch ]);
        expect( delayedDelivered ).toHaveLength( 0 );

        delayedClient.destroy();
        delayedEnv.restore();
    });

    it( 'evaluates buildCompactorWorkerScript() inside an isolated new Function("self", script) scope with zero module globals', () =>
    {
        // Arrange
        const script = buildCompactorWorkerScript();
        const outbound: Array<Record<string, unknown>> = [];
        const isolatedSelf:
        {
            onmessage   : (( evt: { data : unknown }) => void ) | null
            postMessage : ( payload: unknown ) => void
        } =
        {
            onmessage   : null,
            postMessage : ( payload: unknown ): void =>
            {
                outbound.push( payload as Record<string, unknown> );
            }
        };

        // Act
        const runner = new Function( 'self', script ) as ( scope: typeof isolatedSelf ) => void;
        runner( isolatedSelf );

        isolatedSelf.onmessage?.({
            data :
            {
                type         : 'compact',
                seq          : 1,
                settleUpToMs : 200,
                items :
                [
                    { kind : 'sample', targetId : 4, timestamp : 0, opacity : '1' },
                    { kind : 'sample', targetId : 4, timestamp : 100, opacity : '0.5' },
                    { kind : 'sample', targetId : 4, timestamp : 200, opacity : '0' }
                ]
            }
        });
        isolatedSelf.onmessage?.({
            data :
            {
                type         : 'flush-all',
                seq          : 2,
                settleUpToMs : 200
            }
        });

        // Assert
        expect( script ).not.toContain( '__privateGet' );
        expect( script ).not.toContain( '__defProp' );
        expect( script ).not.toContain( 'REPLAY_EVENT_TYPE' );
        expect( script ).not.toContain( 'DEFAULT_' );
        expect( outbound[ 0 ]).toEqual({ type : 'ready' });
        expect( outbound[ 1 ]).toMatchObject({
            type            : 'compacted',
            ackSeq          : 1,
            minUnsettledSeq : 1,
            events          : []
        });
        expect( outbound[ 2 ]).toMatchObject({
            type            : 'compacted',
            ackSeq          : 2,
            minUnsettledSeq : null
        });

        const flushedEvents = outbound[ 2 ]?.events as ReplayEvent[];
        expect( flushedEvents ).toHaveLength( 1 );
        expect( flushedEvents[ 0 ]?.type ).toBe( 'animation' );
    });

    it( 'supports synchronous settleNow() and async flush() across worker and fallback lifecycles', async () =>
    {
        // Arrange
        const workerEnv = installMockWorker( 'instant' );
        restoreWorker   = workerEnv.restore;

        const asyncEvents: ReplayEvent[] = [];
        activeClient = new CompactorWorkerClient({
            onEvents : ( events ) =>
            {
                asyncEvents.push( ...events );
            }
        });
        await flushMicrotasks();

        activeClient.enqueue([
            { kind : 'sample', targetId : 77, timestamp : 0, opacity : '1' },
            { kind : 'sample', targetId : 77, timestamp : 60, opacity : '0.5' },
            { kind : 'sample', targetId : 77, timestamp : 120, opacity : '0' }
        ], 120 );
        await flushMicrotasks();

        // Act
        const settledSync = activeClient.settleNow( 300 );
        await flushMicrotasks();

        activeClient.enqueue([
            { kind : 'sample', targetId : 78, timestamp : 400, opacity : '0' },
            { kind : 'sample', targetId : 78, timestamp : 460, opacity : '0.5' },
            { kind : 'sample', targetId : 78, timestamp : 520, opacity : '1' }
        ], 520 );
        const flushedAsync = await activeClient.flush( 520 );

        // Assert
        expect( settledSync ).toHaveLength( 1 );
        expect(( settledSync[ 0 ] as ReplayAnimationEvent ).targetId ).toBe( 77 );
        expect( flushedAsync ).toHaveLength( 1 );
        expect(( flushedAsync[ 0 ] as ReplayAnimationEvent ).targetId ).toBe( 78 );
        expect( asyncEvents ).toHaveLength( 0 );
    });

    it( 'interpolates identity/chained transforms, w/h resizing, and straddling sample cutoffs during truncation', () =>
    {
        // Arrange
        const kernel = createCompactorKernel();
        kernel.ingest([
            {
                kind      : 'transition',
                targetId  : 81,
                timestamp : 0,
                duration  : 1000,
                from      : { transform : 'none', w : 100, h : 50 },
                to        : { transform : 'translate(200px, 100px) scale(2, 1.5)', w : 300, h : 150 }
            },
            { kind : 'sample', targetId : 82, timestamp : 0, w : 100, h : 40, transform : 'translateY(0px) scaleX(1) scaleY(1)' },
            { kind : 'sample', targetId : 82, timestamp : 100, w : 200, h : 80, transform : 'translateY(50px) scaleX(1.5) scaleY(1.2)' },
            { kind : 'sample', targetId : 82, timestamp : 200, w : 100, h : 40, transform : 'translateY(100px) scaleX(2) scaleY(1.4)' }
        ], 100, 1 );

        // Act
        const truncated = kernel.truncateAll( 150 );

        // Assert
        expect( truncated.events ).toHaveLength( 2 );

        const trans81 = truncated.events.find(
            ( ev ): ev is ReplayAnimationEvent => ev.type === 'animation' && ev.targetId === 81
        );
        expect( trans81?.duration ).toBe( 150 );
        expect( trans81?.truncated ).toBe( true );
        expect( trans81?.keyframes[ 1 ]?.w ).toBe( 130 );
        expect( trans81?.keyframes[ 1 ]?.h ).toBe( 65 );
        expect( trans81?.keyframes[ 1 ]?.transform ).toBe( 'translate(30px, 15px) scale(1.15, 1.075)' );

        const sample82 = truncated.events.find(
            ( ev ): ev is ReplayAnimationEvent => ev.type === 'animation' && ev.targetId === 82
        );
        expect( sample82?.duration ).toBe( 150 );
        expect( sample82?.truncated ).toBe( true );
        expect( sample82?.keyframes[ sample82.keyframes.length - 1 ]?.w ).toBe( 150 );
        expect( sample82?.keyframes[ sample82.keyframes.length - 1 ]?.h ).toBe( 60 );
    });

    it( 'handles mid-flight transition retargeting and sub-80ms short transitions as discrete patches', () =>
    {
        // Arrange
        const kernel = createCompactorKernel();

        // Act
        const retargeted = kernel.ingest([
            {
                kind      : 'transition',
                targetId  : 91,
                timestamp : 0,
                duration  : 1000,
                from      : { x : 0, y : 0 },
                to        : { x : 100, y : 0 }
            },
            {
                kind      : 'transition',
                targetId  : 91,
                timestamp : 500,
                duration  : 40,
                from      : { x : 50, y : 0 },
                to        : { x : 80, y : 20 }
            }
        ], 600, 1 );

        // Assert
        expect( retargeted.events ).toHaveLength( 2 );
        expect( retargeted.events[ 0 ]?.type ).toBe( 'animation' );
        expect(( retargeted.events[ 0 ] as ReplayAnimationEvent ).duration ).toBe( 500 );
        expect(( retargeted.events[ 0 ] as ReplayAnimationEvent ).truncated ).toBe( true );
        expect( retargeted.events[ 1 ]?.type ).toBe( 'patch' );
        expect(( retargeted.events[ 1 ] as ReplayPatchEvent ).moves[ 0 ]?.x ).toBe( 80 );
    });

    it( 'operates cleanly in missing-Worker fallback environments across settleNow, flush, drainPendingTail, and destroy', async () =>
    {
        // Arrange
        const originalWorker = globalThis.Worker;
        Object.defineProperty( globalThis, 'Worker', {
            value        : undefined,
            configurable : true,
            writable     : true
        });

        try
        {
            activeClient = new CompactorWorkerClient();
            activeClient.enqueue([
                { kind : 'sample', targetId : 95, timestamp : 0, opacity : '1' },
                { kind : 'sample', targetId : 95, timestamp : 60, opacity : '0.5' },
                { kind : 'sample', targetId : 95, timestamp : 120, opacity : '0' }
            ], 120 );

            // Act
            const flushed = await activeClient.flush( 120 );
            activeClient.enqueue([
                {
                    kind      : 'transition',
                    targetId  : 96,
                    timestamp : 200,
                    duration  : 1000,
                    from      : { x : 0 },
                    to        : { x : 200 }
                }
            ], 200 );
            const drained = activeClient.drainPendingTail( 700 );
            activeClient.destroy();
            const postDestroySeq = activeClient.enqueue([], 800 );

            // Assert
            expect( activeClient.mode ).toBe( 'fallback' );
            expect( activeClient.isWorkerReady ).toBe( false );
            expect( activeClient.pendingCount ).toBe( 0 );
            expect( flushed ).toHaveLength( 1 );
            expect( drained ).toHaveLength( 1 );
            expect(( drained[ 0 ] as ReplayAnimationEvent ).keyframes[ 1 ]?.x ).toBe( 100 );
            expect( postDestroySeq ).toBe( 0 );
            expect( activeClient.settleNow( 900 )).toEqual([]);
            expect( activeClient.drainPendingTail( 900 )).toEqual([]);
        }
        finally
        {
            Object.defineProperty( globalThis, 'Worker', {
                value        : originalWorker,
                configurable : true,
                writable     : true
            });
        }
    });

    it( 'does not deadlock flush() or emit duplicate events when settleNow() runs before worker ready handshake (Finding #2)', async () =>
    {
        // Arrange
        const workerEnv = installMockWorker( 'delayed' );
        restoreWorker   = workerEnv.restore;

        const deliveredPrimary: ReplayEvent[]     = [];
        const deliveredInterleaved: ReplayEvent[] = [];
        activeClient = new CompactorWorkerClient({
            onEvents : ( events ) =>
            {
                deliveredPrimary.push( ...events );
            }
        });
        const interleavedClient = new CompactorWorkerClient({
            onEvents : ( events ) =>
            {
                deliveredInterleaved.push( ...events );
            }
        });

        try
        {
            const wasUnreadyBeforeHandshake = !activeClient.isWorkerReady && !interleavedClient.isWorkerReady;
            const patchA                    = createPatch( 10, { upsertIds : [ 101 ] });
            const patchB                    = createPatch( 20, { upsertIds : [ 102 ] });

            activeClient.enqueue([
                { kind : 'patch', patch : patchA },
                { kind : 'sample', targetId : 101, timestamp : 0, opacity : '1' },
                { kind : 'sample', targetId : 101, timestamp : 40, opacity : '0.5' },
                { kind : 'sample', targetId : 101, timestamp : 80, opacity : '0' }
            ], 45 );
            interleavedClient.enqueue([
                { kind : 'patch', patch : patchB }
            ], 20 );

            // Act
            const settledBeforeReady      = activeClient.settleNow( 50, false );
            const flushPromise            = activeClient.flush( 250 );
            const interleavedFlushPromise = interleavedClient.flush( 50 );
            const settledAfterFlush       = interleavedClient.settleNow( 50, false );

            await flushMicrotasks();
            workerEnv.instances[ 0 ]?.flushDelayedMessages();
            workerEnv.instances[ 1 ]?.flushDelayedMessages();

            const [ flushedEvents, interleavedFlushed ] = await Promise.all([
                flushPromise,
                interleavedFlushPromise
            ]);
            await flushMicrotasks();

            // Assert
            expect( wasUnreadyBeforeHandshake ).toBe( true );
            expect( activeClient.isWorkerReady ).toBe( true );
            expect( settledBeforeReady ).toEqual([ patchA ]);
            expect( flushedEvents ).toHaveLength( 1 );
            expect( flushedEvents[ 0 ]?.type ).toBe( 'animation' );
            expect(( flushedEvents[ 0 ] as ReplayAnimationEvent ).targetId ).toBe( 101 );
            expect( deliveredPrimary ).toHaveLength( 0 );
            expect( activeClient.pendingCount ).toBe( 0 );

            expect( settledAfterFlush ).toEqual([ patchB ]);
            expect( interleavedFlushed ).toEqual([]);
            expect( deliveredInterleaved ).toHaveLength( 0 );
            expect( interleavedClient.pendingCount ).toBe( 0 );
        }
        finally
        {
            interleavedClient.destroy();
        }
    });

    it( 'preserves omitted geometry axes on 2-sample (40ms) horizontal motion and sub-80ms (50ms) width-only CSS transitions (Finding #3)', () =>
    {
        // Arrange
        const kernel = createCompactorKernel();
        const inputs: CompactorInputItem[] =
        [
            { kind : 'sample', targetId : 111, timestamp : 0, x : 40 },
            { kind : 'sample', targetId : 111, timestamp : 40, x : 120 },
            {
                kind      : 'transition',
                targetId  : 112,
                timestamp : 10,
                duration  : 50,
                from      : { w : 180 },
                to        : { w : 260 }
            }
        ];

        // Act
        kernel.ingest( inputs, 50, 1 );
        const settled = kernel.settleUpTo( 220 );

        // Assert
        expect( settled.events ).toHaveLength( 2 );
        expect( settled.events.every(( ev ) => ev.type === 'patch' )).toBe( true );

        const patches = settled.events as ReplayPatchEvent[];
        const xMove   = patches.flatMap(( p ) => p.moves ).find(( m ) => m.id === 111 );
        const wMove   = patches.flatMap(( p ) => p.moves ).find(( m ) => m.id === 112 );

        expect( xMove ).toEqual({ id : 111, x : 120 });
        expect( xMove?.x ).toBe( 120 );
        expect( xMove?.y ).toBeUndefined();
        expect( xMove?.w ).toBeUndefined();
        expect( xMove?.h ).toBeUndefined();
        expect( xMove?.order ).toBeUndefined();

        expect( wMove ).toEqual({ id : 112, w : 260 });
        expect( wMove?.w ).toBe( 260 );
        expect( wMove?.x ).toBeUndefined();
        expect( wMove?.y ).toBeUndefined();
        expect( wMove?.h ).toBeUndefined();
        expect( wMove?.order ).toBeUndefined();
    });

    it( 'synthesizes 3s 750ms-period rotation loops from both rotate(...) and browser matrix(...) samples alongside a 25-point curved card drag RDP trajectory (AE1, U2)', () =>
    {
        // Arrange
        const kernel  = createCompactorKernel();
        const batches : Array<{ nowMs : number, items : CompactorInputItem[] }> = [];
        const spinnerTimestamps =
        [
            0, 180, 390, 570, 750, 960, 1140, 1380, 1560,
            1770, 1950, 2190, 2370, 2580, 2790, 3000
        ];

        for( const ts of spinnerTimestamps )
        {
            const angleDeg = ( ts / 750 ) * 360;
            const rad      = ( angleDeg * Math.PI ) / 180;
            const cos      = Number( Math.cos( rad ).toFixed( 6 ));
            const sin      = Number( Math.sin( rad ).toFixed( 6 ));
            const phaseDeg = 90 + angleDeg;
            const pRad     = ( phaseDeg * Math.PI ) / 180;
            const pCos     = Number( Math.cos( pRad ).toFixed( 6 ));
            const pSin     = Number( Math.sin( pRad ).toFixed( 6 ));

            batches.push({
                nowMs : ts,
                items :
                [
                    {
                        kind      : 'sample',
                        targetId  : 201,
                        timestamp : ts,
                        transform : `rotate(${Number(( angleDeg % 360 ).toFixed( 3 ))}deg)`
                    },
                    {
                        kind      : 'sample',
                        targetId  : 202,
                        timestamp : ts,
                        transform : `matrix(${cos}, ${sin}, ${-sin}, ${cos}, 0, 0)`
                    },
                    {
                        kind      : 'sample',
                        targetId  : 204,
                        timestamp : ts,
                        transform : `matrix(${pCos}, ${pSin}, ${-pSin}, ${pCos}, 12, -8)`
                    }
                ]
            });
        }

        const dragPath: Array<{ timestamp : number, x : number, y : number }> = [];

        for( let i = 0; i < 25; i++ )
        {
            const p         = i / 24;
            const timestamp = 300 + i * 90;
            const x         = Number(( 40 + 360 * p ).toFixed( 2 ));
            const y         = Number(( 80 + 120 * Math.sin( p * Math.PI ) + 60 * p ).toFixed( 2 ));

            dragPath.push({ timestamp : timestamp, x : x, y : y });
            batches.push({
                nowMs : timestamp,
                items :
                [
                    {
                        kind      : 'sample',
                        targetId  : 203,
                        timestamp : timestamp,
                        x         : x,
                        y         : y,
                        transform : `translate3d(${x}px, ${y}px, 0px)`
                    }
                ]
            });
        }

        batches.sort(( a, b ) => a.nowMs - b.nowMs );

        // Act
        const emitted: ReplayEvent[] = [];
        let seq = 1;

        for( const batch of batches )
        {
            const watermark = Math.max( 0, batch.nowMs - 2000 );
            const res       = kernel.ingest( batch.items, watermark, seq++ );
            emitted.push( ...res.events );
        }

        const settled = kernel.settleUpTo( 5500 );
        emitted.push( ...settled.events );

        // Assert
        const anim201 = emitted.filter(( ev ): ev is ReplayAnimationEvent => ev.type === 'animation' && ev.targetId === 201 );
        const anim202 = emitted.filter(( ev ): ev is ReplayAnimationEvent => ev.type === 'animation' && ev.targetId === 202 );
        const anim203 = emitted.filter(( ev ): ev is ReplayAnimationEvent => ev.type === 'animation' && ev.targetId === 203 );
        const anim204 = emitted.filter(( ev ): ev is ReplayAnimationEvent => ev.type === 'animation' && ev.targetId === 204 );

        expect( anim201 ).toHaveLength( 1 );
        expect( anim201[ 0 ]?.timestamp ).toBe( 0 );
        expect( anim201[ 0 ]?.duration ).toBe( 3000 );
        expect( anim201[ 0 ]?.periodMs ).toBeCloseTo( 750, 1 );
        expect( anim201[ 0 ]?.phaseOffsetMs ).toBeUndefined();
        expect( anim201[ 0 ]?.alternate ).toBeUndefined();
        expect( anim201[ 0 ]?.keyframes ).toEqual([
            { offset : 0, transform : 'rotate(0deg)' },
            { offset : 1, transform : 'rotate(360deg)' }
        ]);

        expect( anim202 ).toHaveLength( 1 );
        expect( anim202[ 0 ]?.timestamp ).toBe( 0 );
        expect( anim202[ 0 ]?.duration ).toBe( 3000 );
        expect( anim202[ 0 ]?.periodMs ).toBeCloseTo( 750, 1 );
        expect( anim202[ 0 ]?.phaseOffsetMs ).toBeUndefined();
        expect( anim202[ 0 ]?.keyframes ).toEqual([
            { offset : 0, transform : 'rotate(0deg)' },
            { offset : 1, transform : 'rotate(360deg)' }
        ]);

        expect( anim204 ).toHaveLength( 1 );
        expect( anim204[ 0 ]?.periodMs ).toBeCloseTo( 750, 1 );
        expect( anim204[ 0 ]?.phaseOffsetMs ).toBeCloseTo( 187.5, 1 );
        expect( anim204[ 0 ]?.keyframes[ 0 ]?.transform ).toContain( 'translate(12px, -8px)' );

        expect( anim203 ).toHaveLength( 1 );
        expect( anim203[ 0 ]?.periodMs ).toBeUndefined();
        expect( anim203[ 0 ]?.alternate ).toBeUndefined();
        expect( anim203[ 0 ]?.timestamp ).toBe( 300 );
        expect( anim203[ 0 ]?.duration ).toBe( 2160 );
        expect( anim203[ 0 ]?.keyframes.length ).toBeGreaterThanOrEqual( 4 );
        expect( anim203[ 0 ]?.keyframes.length ).toBeLessThan( 15 );
        expect( anim203[ 0 ]?.keyframes[ 0 ]?.x ).toBe( dragPath[ 0 ]?.x );
        expect( anim203[ 0 ]?.keyframes[ 0 ]?.y ).toBe( dragPath[ 0 ]?.y );
        expect( anim203[ 0 ]?.keyframes[ anim203[ 0 ]!.keyframes.length - 1 ]?.x ).toBe( dragPath[ 24 ]?.x );
        expect( anim203[ 0 ]?.keyframes[ anim203[ 0 ]!.keyframes.length - 1 ]?.y ).toBe( dragPath[ 24 ]?.y );
    });

    it( 'merges declarative css-loop observations across heartbeats, samples, and flush into finite-duration cyclic ReplayAnimationEvents (U2)', () =>
    {
        // Arrange
        const kernel    = createCompactorKernel();
        const spinKfs   =
        [
            { offset : 0, transform : 'rotate(0deg)' },
            { offset : 1, transform : 'rotate(360deg)' }
        ];
        const pulseKfs  =
        [
            { offset : 0, opacity : '1' },
            { offset : 1, opacity : '0.4' }
        ];

        // Act
        kernel.ingest([
            {
                kind      : 'css-loop',
                targetId  : 301,
                timestamp : 100,
                periodMs  : 800,
                keyframes : spinKfs
            },
            {
                kind          : 'css-loop',
                targetId      : 302,
                timestamp     : 200,
                periodMs      : 600,
                duration      : 1800,
                easing        : 'ease-in-out',
                alternate     : true,
                phaseOffsetMs : 150,
                keyframes     : pulseKfs
            }
        ], 0, 1 );

        kernel.ingest([
            {
                kind      : 'css-loop',
                targetId  : 301,
                timestamp : 900,
                periodMs  : 800,
                keyframes : spinKfs
            },
            {
                kind      : 'sample',
                targetId  : 301,
                timestamp : 1700,
                transform : 'matrix(1, 0, 0, 1, 0, 0)'
            },
            {
                kind      : 'css-loop',
                targetId  : 301,
                timestamp : 2500,
                periodMs  : 800,
                keyframes : spinKfs
            }
        ], 500, 2 );

        const flushed = kernel.flushAll( 2500 );

        // Assert
        expect( flushed.events ).toHaveLength( 2 );

        const loop301 = flushed.events.find(
            ( ev ): ev is ReplayAnimationEvent => ev.type === 'animation' && ev.targetId === 301
        );
        const loop302 = flushed.events.find(
            ( ev ): ev is ReplayAnimationEvent => ev.type === 'animation' && ev.targetId === 302
        );

        expect( loop301 ).toBeDefined();
        expect( loop301?.timestamp ).toBe( 100 );
        expect( loop301?.duration ).toBe( 2400 );
        expect( loop301?.periodMs ).toBe( 800 );
        expect( loop301?.phaseOffsetMs ).toBeUndefined();
        expect( loop301?.alternate ).toBeUndefined();
        expect( loop301?.keyframes ).toEqual( spinKfs );

        expect( loop302 ).toBeDefined();
        expect( loop302?.timestamp ).toBe( 200 );
        expect( loop302?.duration ).toBe( 1800 );
        expect( loop302?.periodMs ).toBe( 600 );
        expect( loop302?.easing ).toBe( 'ease-in-out' );
        expect( loop302?.alternate ).toBe( true );
        expect( loop302?.phaseOffsetMs ).toBe( 150 );
        expect( loop302?.keyframes ).toEqual( pulseKfs );
    });

    it( 'synthesizes alternating pulse loops (opacity 1 -> 0.4 -> 1 -> 0.4) while rejecting erratic pointer drag jitter that crosses back once without periodic cadence (U2)', () =>
    {
        // Arrange
        const kernel = createCompactorKernel();
        const pulseSamples: CompactorInputItem[] = [];

        for( let i = 0; i <= 15; i++ )
        {
            const ts    = i * 100;
            const cycle = ( ts / 500 ) % 2;
            const tri   = cycle <= 1 ? cycle : ( 2 - cycle );
            const op    = Number(( 1 - 0.6 * tri ).toFixed( 4 ));

            pulseSamples.push({
                kind      : 'sample',
                targetId  : 401,
                timestamp : ts,
                opacity   : String( op )
            });
        }

        const erraticCrossBackOnce: CompactorInputItem[] =
        [
            { kind : 'sample', targetId : 402, timestamp : 0, x : 0, y : 0 },
            { kind : 'sample', targetId : 402, timestamp : 60, x : 75, y : 6 },
            { kind : 'sample', targetId : 402, timestamp : 120, x : 140, y : 12 },
            { kind : 'sample', targetId : 402, timestamp : 280, x : 110, y : 14 },
            { kind : 'sample', targetId : 402, timestamp : 520, x : 45, y : 8 },
            { kind : 'sample', targetId : 402, timestamp : 820, x : 0, y : 0 }
        ];

        const erraticPartialJitterDrag: CompactorInputItem[] =
        [
            { kind : 'sample', targetId : 403, timestamp : 0, x : 20, y : 20 },
            { kind : 'sample', targetId : 403, timestamp : 100, x : 160, y : 45 },
            { kind : 'sample', targetId : 403, timestamp : 200, x : 95, y : 65 },
            { kind : 'sample', targetId : 403, timestamp : 300, x : 280, y : 130 }
        ];

        // Act
        kernel.ingest([
            ...pulseSamples,
            ...erraticCrossBackOnce,
            ...erraticPartialJitterDrag
        ], 0, 1 );
        const settled = kernel.flushAll();

        // Assert
        const pulseAnim = settled.events.find(
            ( ev ): ev is ReplayAnimationEvent => ev.type === 'animation' && ev.targetId === 401
        );
        const drag402 = settled.events.find(
            ( ev ): ev is ReplayAnimationEvent => ev.type === 'animation' && ev.targetId === 402
        );
        const drag403 = settled.events.find(
            ( ev ): ev is ReplayAnimationEvent => ev.type === 'animation' && ev.targetId === 403
        );

        expect( pulseAnim ).toBeDefined();
        expect( pulseAnim?.timestamp ).toBe( 0 );
        expect( pulseAnim?.duration ).toBe( 1500 );
        expect( pulseAnim?.periodMs ).toBeCloseTo( 500, 1 );
        expect( pulseAnim?.alternate ).toBe( true );
        expect( pulseAnim?.phaseOffsetMs ).toBeUndefined();
        expect( pulseAnim?.keyframes ).toEqual([
            { offset : 0, opacity : '1' },
            { offset : 1, opacity : '0.4' }
        ]);

        expect( drag402 ).toBeDefined();
        expect( drag402?.periodMs ).toBeUndefined();
        expect( drag402?.alternate ).toBeUndefined();
        expect( drag402?.keyframes.length ).toBeGreaterThanOrEqual( 3 );

        expect( drag403 ).toBeDefined();
        expect( drag403?.periodMs ).toBeUndefined();
        expect( drag403?.alternate ).toBeUndefined();
        expect( drag403?.keyframes.length ).toBeGreaterThanOrEqual( 3 );
    });

    it( 'splits motion across visibility-gap boundaries and CompactorWorkerClient.notifyVisibilityHidden into separate pre-hide and post-resume tracks (KTD4, U2)', async () =>
    {
        // Arrange
        const workerEnv = installMockWorker( 'instant' );
        restoreWorker   = workerEnv.restore;

        const delivered: ReplayEvent[] = [];
        activeClient = new CompactorWorkerClient({
            onEvents : ( events ) =>
            {
                delivered.push( ...events );
            }
        });
        await flushMicrotasks();

        // Act
        activeClient.enqueue([
            { kind : 'sample', targetId : 501, timestamp : 0, x : 0, y : 10 },
            { kind : 'sample', targetId : 501, timestamp : 100, x : 40, y : 10 },
            { kind : 'sample', targetId : 501, timestamp : 200, x : 80, y : 10 },
            {
                kind      : 'css-loop',
                targetId  : 502,
                timestamp : 0,
                periodMs  : 600,
                keyframes :
                [
                    { offset : 0, transform : 'rotate(0deg)' },
                    { offset : 1, transform : 'rotate(360deg)' }
                ]
            }
        ], 0 );
        activeClient.notifyVisibilityHidden( 250 );
        activeClient.enqueue([
            { kind : 'sample', targetId : 501, timestamp : 5000, x : 80, y : 10 },
            { kind : 'sample', targetId : 501, timestamp : 5100, x : 160, y : 10 },
            { kind : 'sample', targetId : 501, timestamp : 5200, x : 240, y : 10 },
            {
                kind      : 'css-loop',
                targetId  : 502,
                timestamp : 5000,
                periodMs  : 600,
                duration  : 1200,
                keyframes :
                [
                    { offset : 0, transform : 'rotate(0deg)' },
                    { offset : 1, transform : 'rotate(360deg)' }
                ]
            }
        ], 5000 );

        const tail = await activeClient.flush( 6200 );
        const all  = [ ...delivered, ...tail ];

        // Assert
        const tracks501 = all.filter(( ev ): ev is ReplayAnimationEvent => ev.type === 'animation' && ev.targetId === 501 );
        const tracks502 = all.filter(( ev ): ev is ReplayAnimationEvent => ev.type === 'animation' && ev.targetId === 502 );

        expect( tracks501 ).toHaveLength( 2 );
        expect( tracks501[ 0 ]?.timestamp ).toBe( 0 );
        expect( tracks501[ 0 ]?.duration ).toBe( 200 );
        expect( tracks501[ 1 ]?.timestamp ).toBe( 5000 );
        expect( tracks501[ 1 ]?.duration ).toBe( 200 );

        expect( tracks502 ).toHaveLength( 2 );
        expect( tracks502[ 0 ]?.timestamp ).toBe( 0 );
        expect( tracks502[ 0 ]?.duration ).toBe( 250 );
        expect( tracks502[ 0 ]?.periodMs ).toBe( 600 );
        expect( tracks502[ 1 ]?.timestamp ).toBe( 5000 );
        expect( tracks502[ 1 ]?.duration ).toBe( 1200 );
        expect( tracks502[ 1 ]?.periodMs ).toBe( 600 );
    });

    it( 'executes both matrix(...) loop synthesis and RDP trajectory compaction inside isolated new Function("self", buildCompactorWorkerScript()) scope without ReferenceError (KTD6, U2)', () =>
    {
        // Arrange
        const script = buildCompactorWorkerScript();
        const outbound: Array<Record<string, unknown>> = [];
        const isolatedSelf:
        {
            onmessage   : (( evt: { data : unknown }) => void ) | null
            postMessage : ( payload: unknown ) => void
        } =
        {
            onmessage   : null,
            postMessage : ( payload: unknown ): void =>
            {
                outbound.push( payload as Record<string, unknown> );
            }
        };

        const items: CompactorInputItem[] = [];

        for( let i = 0; i <= 12; i++ )
        {
            const ts  = i * 250;
            const rad = (( ts / 750 ) * 360 * Math.PI ) / 180;
            const c   = Number( Math.cos( rad ).toFixed( 6 ));
            const s   = Number( Math.sin( rad ).toFixed( 6 ));

            items.push({
                kind      : 'sample',
                targetId  : 601,
                timestamp : ts,
                transform : `matrix(${c}, ${s}, ${-s}, ${c}, 0, 0)`
            });
            items.push({
                kind      : 'sample',
                targetId  : 602,
                timestamp : ts,
                x         : i * 20,
                y         : Math.round( 40 * Math.sin(( i / 12 ) * Math.PI ))
            });
        }

        // Act
        const runner = new Function( 'self', script ) as ( scope: typeof isolatedSelf ) => void;
        runner( isolatedSelf );

        isolatedSelf.onmessage?.({
            data :
            {
                type         : 'compact',
                seq          : 1,
                settleUpToMs : 0,
                items        : items
            }
        });
        isolatedSelf.onmessage?.({
            data :
            {
                type         : 'flush-all',
                seq          : 2,
                settleUpToMs : 3000
            }
        });

        // Assert
        expect( script ).not.toContain( '__privateGet' );
        expect( script ).not.toContain( '__spreadValues' );
        expect( script ).not.toContain( '__spreadProps' );

        const flushedEvents = outbound[ 2 ]?.events as ReplayEvent[];
        const spinnerLoop   = flushedEvents.find(
            ( ev ): ev is ReplayAnimationEvent => ev.type === 'animation' && ev.targetId === 601
        );
        const dragTraj      = flushedEvents.find(
            ( ev ): ev is ReplayAnimationEvent => ev.type === 'animation' && ev.targetId === 602
        );

        expect( spinnerLoop?.periodMs ).toBeCloseTo( 750, 1 );
        expect( spinnerLoop?.duration ).toBe( 3000 );
        expect( dragTraj?.periodMs ).toBeUndefined();
        expect( dragTraj?.keyframes.length ).toBeGreaterThanOrEqual( 3 );
        expect( dragTraj?.keyframes.length ).toBeLessThan( 13 );
    });

    it( 'evicts acknowledged pendingBySeq batches while an infinite css-loop enrolled at seq = 1 stays active and preserves loop + unacked tail across settleNow() and drainPendingTail() (Review #1)', async () =>
    {
        // Arrange
        const workerEnv = installMockWorker( 'instant' );
        restoreWorker   = workerEnv.restore;

        const asyncDelivered: ReplayEvent[] = [];
        activeClient = new CompactorWorkerClient({
            onEvents : ( events ) =>
            {
                asyncDelivered.push( ...events );
            }
        });
        await flushMicrotasks();

        const infiniteLoopKeyframes =
        [
            { offset : 0, transform : 'rotate(0deg)' },
            { offset : 1, transform : 'rotate(360deg)' }
        ];

        // Enroll an infinite CSS animation (iterations: null -> duration omitted) at seq = 1
        const earlyPatch = createPatch( 0, { upsertIds : [ 700 ] });
        const firstSeq   = activeClient.enqueue([
            { kind : 'patch', patch : earlyPatch },
            { kind : 'sample', targetId : 700, timestamp : 0, bg : 'rgb(0, 0, 0)' },
            {
                kind      : 'css-loop',
                targetId  : 701,
                timestamp : 0,
                periodMs  : 800,
                keyframes : infiniteLoopKeyframes
            }
        ], 0 );
        await flushMicrotasks();
        const pendingAfterSeq1Ack = activeClient.pendingCount;

        // Acknowledge 48 subsequent motion batches while keeping the seq = 1 infinite CSS loop unsettled
        const pendingCountsAfterAck: number[] = [];

        for( let i = 1; i <= 48; i++ )
        {
            const ts          = i * 100;
            const groupIdx    = Math.floor(( i - 1 ) / 4 );
            const stepInGroup = ( i - 1 ) % 4;
            const transientId = 800 + groupIdx;
            const batch: CompactorInputItem[] =
            [
                {
                    kind      : 'css-loop',
                    targetId  : 701,
                    timestamp : ts,
                    periodMs  : 800,
                    keyframes : infiniteLoopKeyframes
                }
            ];

            if( stepInGroup < 3 )
            {
                batch.push({
                    kind      : 'sample',
                    targetId  : transientId,
                    timestamp : ts,
                    opacity   : String( Number(( 1 - stepInGroup * 0.4 ).toFixed( 2 )))
                });
            }

            activeClient.enqueue( batch, ts );
            await flushMicrotasks();

            if( i % 12 === 0 )
            {
                activeClient.settleNow( ts, false );
                await flushMicrotasks();
            }

            pendingCountsAfterAck.push( activeClient.pendingCount );
        }

        // Hold worker posts to create unacked tail batches after 49+ acked batches
        const workerInstance          = workerEnv.instances[ 0 ]!;
        const origPost                = workerInstance.postMessage.bind( workerInstance );
        const heldMessages: unknown[] = [];
        workerInstance.postMessage = ( msg: unknown ): void =>
        {
            heldMessages.push( msg );
        };

        activeClient.enqueue([
            {
                kind      : 'css-loop',
                targetId  : 701,
                timestamp : 4950,
                periodMs  : 800,
                keyframes : infiniteLoopKeyframes
            },
            { kind : 'sample', targetId : 901, timestamp : 4650, opacity : '1' },
            { kind : 'sample', targetId : 901, timestamp : 4710, opacity : '0.5' },
            { kind : 'sample', targetId : 901, timestamp : 4770, opacity : '0' },
            {
                kind      : 'transition',
                targetId  : 902,
                timestamp : 4900,
                duration  : 1000,
                easing    : 'linear',
                from      : { x : 0, transform : 'translateX(0px)' },
                to        : { x : 200, transform : 'translateX(200px)' }
            }
        ], 4950 );
        const pendingWithOneUnacked = activeClient.pendingCount;

        // Act
        const syncSettled = activeClient.settleNow( 4950, false );

        const unackedPatch = createPatch( 5000, { upsertIds : [ 904 ] });
        activeClient.enqueue([
            { kind : 'sample', targetId : 903, timestamp : 4900, x : 0, y : 20 },
            { kind : 'sample', targetId : 903, timestamp : 5000, x : 60, y : 20 },
            { kind : 'sample', targetId : 903, timestamp : 5100, x : 120, y : 20 },
            { kind : 'patch', patch : unackedPatch }
        ], 5000 );
        const pendingBeforeDrain = activeClient.pendingCount;
        const drainedTail        = activeClient.drainPendingTail( 5050 );

        workerInstance.postMessage = origPost;

        for( const held of heldMessages )
        {
            workerInstance.postMessage( held );
        }

        await flushMicrotasks();

        // Assert
        expect( firstSeq ).toBe( 1 );
        expect( pendingAfterSeq1Ack ).toBe( 0 );
        expect( pendingCountsAfterAck ).toHaveLength( 48 );
        expect( pendingCountsAfterAck.every(( count ) => count === 0 )).toBe( true );
        expect( pendingWithOneUnacked ).toBe( 1 );
        expect( pendingBeforeDrain ).toBe( 3 );
        expect( activeClient.pendingCount ).toBe( 0 );

        const deliveredAnimations = asyncDelivered.filter(
            ( ev ): ev is ReplayAnimationEvent => ev.type === 'animation'
        );
        expect( deliveredAnimations ).toHaveLength( 11 );
        expect( deliveredAnimations.some(( ev ) => ev.targetId === 701 )).toBe( false );

        const settled811 = syncSettled.find(
            ( ev ): ev is ReplayAnimationEvent => ev.type === 'animation' && ev.targetId === 811
        );
        const settled901 = syncSettled.find(
            ( ev ): ev is ReplayAnimationEvent => ev.type === 'animation' && ev.targetId === 901
        );
        expect( settled811 ).toBeDefined();
        expect( settled901 ).toBeDefined();
        expect( settled901?.timestamp ).toBe( 4650 );
        expect( settled901?.duration ).toBe( 120 );
        expect( syncSettled.some(( ev ) => ev.type === 'animation' && ev.targetId === 701 )).toBe( false );

        const drainedLoop701 = drainedTail.find(
            ( ev ): ev is ReplayAnimationEvent => ev.type === 'animation' && ev.targetId === 701
        );
        const drainedTrans902 = drainedTail.find(
            ( ev ): ev is ReplayAnimationEvent => ev.type === 'animation' && ev.targetId === 902
        );
        const drainedTraj903 = drainedTail.find(
            ( ev ): ev is ReplayAnimationEvent => ev.type === 'animation' && ev.targetId === 903
        );
        const drainedPatches = drainedTail.filter(( ev ) => ev.type === 'patch' );

        expect( drainedLoop701 ).toBeDefined();
        expect( drainedLoop701?.timestamp ).toBe( 0 );
        expect( drainedLoop701?.duration ).toBe( 5050 );
        expect( drainedLoop701?.periodMs ).toBe( 800 );
        expect( drainedLoop701?.truncated ).toBe( true );
        expect( drainedLoop701?.keyframes ).toEqual( infiniteLoopKeyframes );

        expect( drainedTrans902 ).toBeDefined();
        expect( drainedTrans902?.timestamp ).toBe( 4900 );
        expect( drainedTrans902?.duration ).toBe( 150 );
        expect( drainedTrans902?.truncated ).toBe( true );
        expect( drainedTrans902?.keyframes[ 1 ]).toEqual({
            offset    : 1,
            x         : 30,
            transform : 'translateX(30px)'
        });

        expect( drainedTraj903 ).toBeDefined();
        expect( drainedTraj903?.timestamp ).toBe( 4900 );
        expect( drainedTraj903?.duration ).toBe( 150 );
        expect( drainedTraj903?.truncated ).toBe( true );
        expect( drainedTraj903?.keyframes[ drainedTraj903.keyframes.length - 1 ]?.x ).toBe( 90 );
        expect( drainedTraj903?.keyframes[ drainedTraj903.keyframes.length - 1 ]?.y ).toBe( 20 );

        expect( drainedPatches ).toEqual([ unackedPatch ]);
        expect( drainedTail.some(( ev ) => ev.type === 'animation' && ev.targetId === 901 )).toBe( false );
        expect( asyncDelivered.filter(( ev ) => ev.type === 'animation' )).toHaveLength( 11 );

        // Verify direct kernel exportState() / createCompactorKernel( seed ) round-trip isolation
        const sourceKernel = createCompactorKernel();
        sourceKernel.ingest([
            { kind : 'patch', patch : createPatch( 10, { upsertIds : [ 990 ] }) },
            { kind : 'sample', targetId : 990, timestamp : 10, bg : 'rgb(255, 0, 0)' },
            {
                kind      : 'css-loop',
                targetId  : 991,
                timestamp : 10,
                periodMs  : 500,
                keyframes : infiniteLoopKeyframes
            }
        ], 10, 1 );
        const exportedActive = sourceKernel.exportState();
        const seededClone    = createCompactorKernel( exportedActive );
        sourceKernel.flushAll( 900 );

        expect( exportedActive ).not.toBeNull();
        expect( sourceKernel.exportState()).toBeNull();
        expect( seededClone.flushAll( 610 ).events ).toHaveLength( 1 );
    });

    it( 'compacts space-separated CSS transforms, preserves %/rem units in symbolic rotation pairs, guards periodMs <= 0, and drops empty geometry patches', () =>
    {
        // Arrange
        const kernel = createCompactorKernel();

        // Act
        kernel.ingest([
            { kind : 'sample', targetId : 1, timestamp : 0, transform : '0px 0px' },
            { kind : 'sample', targetId : 1, timestamp : 100, transform : '20px -10px' },
            { kind : 'sample', targetId : 1, timestamp : 200, transform : '40px -20px' },
            {
                kind      : 'transition',
                targetId  : 2,
                timestamp : 0,
                duration  : 300,
                easing    : 'ease-out',
                from      : { transform : 'translate(-50%, 0rem) rotate(0deg)' },
                to        : { transform : 'translate(-50%, 0rem) rotate(180deg)' }
            },
            {
                kind      : 'css-loop',
                targetId  : 3,
                timestamp : 0,
                periodMs  : 0,
                keyframes : [ { offset : 0, opacity : '0' }, { offset : 1, opacity : '1' } ]
            },
            {
                kind  : 'patch',
                patch : { type : 'patch', timestamp : 50, upserts : [], moves : [], removals : [] }
            }
        ], 0, 1 );
        const flushed = kernel.flushAll( 600 );
        const anim1   = flushed.events.find(( ev ): ev is ReplayAnimationEvent => ev.type === 'animation' && ev.targetId === 1 );
        const anim2   = flushed.events.find(( ev ): ev is ReplayAnimationEvent => ev.type === 'animation' && ev.targetId === 2 );
        const anim3   = flushed.events.find(( ev ): ev is ReplayAnimationEvent => ev.type === 'animation' && ev.targetId === 3 );
        const emptyPatches = flushed.events.filter(
            ( ev ) => ev.type === 'patch' && ev.upserts.length === 0 && ev.moves.length === 0 && ev.removals.length === 0
        );

        // Assert
        expect( anim1 ).toBeDefined();
        expect( anim2?.keyframes[ 0 ]?.transform ).toBe( 'translate(-50%, 0rem) rotate(0deg)' );
        expect( anim2?.keyframes[ 1 ]?.transform ).toBe( 'translate(-50%, 0rem) rotate(180deg)' );
        expect( anim3 ).toBeUndefined();
        expect( emptyPatches ).toHaveLength( 0 );
    });

    it( 'suppresses concurrent samples while an active transition is running so duplicate overlapping animations are not emitted', () =>
    {
        // Arrange
        const kernel = createCompactorKernel();

        // Act: start a transition [100..400] and feed concurrent samples during its active window
        kernel.ingest([
            {
                kind      : 'transition',
                targetId  : 42,
                timestamp : 100,
                duration  : 300,
                easing    : 'ease-out',
                from      : { x : 0, opacity : '0' },
                to        : { x : 120, opacity : '1' }
            },
            { kind : 'sample', targetId : 42, timestamp : 150, x : 20, opacity : '0.2' },
            { kind : 'sample', targetId : 42, timestamp : 200, x : 45, opacity : '0.4' },
            { kind : 'sample', targetId : 42, timestamp : 250, x : 70, opacity : '0.6' },
            { kind : 'sample', targetId : 42, timestamp : 300, x : 95, opacity : '0.8' },
            { kind : 'sample', targetId : 42, timestamp : 350, x : 110, opacity : '0.9' }
        ], 350, 1 );

        const settled = kernel.flushAll( 600 );
        const anims   = settled.events.filter(
            ( ev ): ev is ReplayAnimationEvent => ev.type === 'animation' && ev.targetId === 42
        );

        // Assert: only the single transition animation is emitted
        expect( anims ).toHaveLength( 1 );
        expect( anims[ 0 ]?.timestamp ).toBe( 100 );
        expect( anims[ 0 ]?.duration ).toBe( 300 );
        expect( anims[ 0 ]?.easing ).toBe( 'ease-out' );

        // Samples arriving at/after transition end finalize the transition and start a new trajectory
        const afterKernel = createCompactorKernel();
        const afterIngest = afterKernel.ingest([
            {
                kind      : 'transition',
                targetId  : 42,
                timestamp : 100,
                duration  : 200,
                easing    : 'linear',
                from      : { x : 0 },
                to        : { x : 100 }
            },
            { kind : 'sample', targetId : 42, timestamp : 300, x : 100 },
            { kind : 'sample', targetId : 42, timestamp : 360, x : 140 },
            { kind : 'sample', targetId : 42, timestamp : 420, x : 180 }
        ], 420, 1 );
        const afterEvents = [ ...afterIngest.events, ...afterKernel.flushAll( 700 ).events ].filter(
            ( ev ): ev is ReplayAnimationEvent => ev.type === 'animation' && ev.targetId === 42
        );

        expect( afterEvents ).toHaveLength( 2 );
        expect( afterEvents[ 0 ]?.timestamp ).toBe( 100 );
        expect( afterEvents[ 0 ]?.duration ).toBe( 200 );
        expect( afterEvents[ 1 ]?.timestamp ).toBe( 300 );
    });

    it( 'encodes chunks off-main-thread via encodeChunk and falls back cleanly when postMessage throws synchronously', async () =>
    {
        vi.useRealTimers();
        const workerMock = installMockWorker( 'instant' );
        restoreWorker    = workerMock.restore;
        activeClient     = new CompactorWorkerClient();
        await vi.waitFor(() => expect( activeClient?.isWorkerReady ).toBe( true ));

        const resNoCs = await activeClient.encodeChunk({
            kind    : 'encodeChunk',
            payload : { hello : 'world' } as never
        });
        expect( resNoCs.encoding ).toBe( 'identity' );
        expect( resNoCs.wireData ).toBe( '{"hello":"world"}' );

        const workerInst = workerMock.instances[ 0 ]!;
        vi.spyOn( workerInst, 'postMessage' ).mockImplementation(() =>
        {
            throw new Error( 'DataCloneError' );
        });

        const resFallback = await activeClient.encodeChunk( 'fallback-payload' );
        expect( activeClient.mode ).toBe( 'fallback' );
        expect([ 'gzip', 'identity' ]).toContain( resFallback.encoding );
        expect( resFallback.rawBytes ).toBe( 16 );
    });

    it( 'handles extreme scientific-notation rotation angles without hanging wrapAngleDelta', () =>
    {
        // Arrange
        const kernel = createCompactorKernel();

        // Act
        kernel.ingest([
            { kind : 'sample', targetId : 99, timestamp : 0, transform : 'rotate(0deg)' },
            { kind : 'sample', targetId : 99, timestamp : 100, transform : 'rotate(1e20deg)' },
            { kind : 'sample', targetId : 99, timestamp : 200, transform : 'rotate(-1e20deg)' }
        ], 200, 1 );
        const settled = kernel.settleUpTo( 400 );

        // Assert
        expect( settled.events.length ).toBeGreaterThanOrEqual( 1 );
    });
});
