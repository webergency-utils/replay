import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import
{
    STYLE_PROP_KEYS,
    createReplayDecodeContext,
    decodeReplayFrame,
    decompressReplayFrame,
    ingestContiguousReplayFrame
}
    from '../codec';
import { CompactorWorkerClient } from '../compactor';
import
{
    DEFAULT_IDLE_CALLBACK_TIMEOUT_MS,
    DEFAULT_MICRO_CHECKPOINT_DEADLINE_MS,
    DEFAULT_UNLOAD_BEACON_CAP_BYTES,
    DEFAULT_VIEWPORT_MARGIN_PX,
    REPLAY_CAPTURE_MODE,
    REPLAY_EVENT_TYPE,
    REPLAY_FLAW_KIND,
    REPLAY_FLAW_PRIORITY,
    REPLAY_PROTOCOL_VERSION,
    REPLAY_WIRE_MODE,
    resolveEffectiveViewportMarginPx
}
    from '../constants';
import { ReplayRecorder, readTransitionDelayMs } from '../recorder';
import { resolveEffectiveStyleRecord } from '../scanner';
import { redactMetaValue } from '../recorder/error-redactor';
import { cloneReplayEvent, foldEventsToState } from '../state-folder';
import { measureUtf8Bytes } from '../transport';
import type
{
    ReplayAnimationEvent,
    ReplayClickEvent,
    ReplayErrorEvent,
    ReplayEvent,
    ReplayFlawEvent,
    ReplayFlushMeta,
    ReplayHoverEvent,
    ReplayInputEvent,
    ReplayPatchEvent,
    ReplayRecording,
    ReplayResizeEvent,
    ReplayScrollEvent,
    ReplaySnapshotEvent
}
    from '../types';
import
{
    createTransportSpies,
    flushMicrotasks,
    installMicrotaskCompressionStreams,
    installMockIdleCallback,
    installMockIntersectionObserver,
    installMockResizeObserver,
    installMockWorker,
    mockElementLayout,
    stubCompressionStreams
}
    from './mocks/browser-apis';

function setDocumentVisibility( state: DocumentVisibilityState ): void
{
    Object.defineProperty( document, 'visibilityState', {
        value        : state,
        configurable : true
    });
    Object.defineProperty( document, 'hidden', {
        value        : state === 'hidden',
        configurable : true
    });
}

describe( 'ReplayRecorder orchestration (U6)', () =>
{
    let activeRecorder: ReplayRecorder | null = null;
    const cleanups: Array<() => void>         = [];

    beforeEach(() =>
    {
        vi.clearAllMocks();
        cleanups.push( installMicrotaskCompressionStreams());
        document.head.innerHTML = '';
        document.body.innerHTML = '';
        Reflect.deleteProperty( document, 'adoptedStyleSheets' );
        setDocumentVisibility( 'visible' );
        Object.defineProperty( window, 'innerWidth', { value : 1280, configurable : true });
        Object.defineProperty( window, 'innerHeight', { value : 800, configurable : true });
        Object.defineProperty( window, 'scrollX', { value : 0, configurable : true, writable : true });
        Object.defineProperty( window, 'scrollY', { value : 0, configurable : true, writable : true });
    });

    afterEach(() =>
    {
        activeRecorder?.stop();
        activeRecorder = null;

        while( cleanups.length > 0 )
        {
            const restoreFn = cleanups.pop();
            restoreFn?.();
        }

        Reflect.deleteProperty( document, 'adoptedStyleSheets' );
        setDocumentVisibility( 'visible' );
        document.head.innerHTML = '';
        document.body.innerHTML = '';
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it( 'resolves default capture modes, assigns unique sessionId, and manually dispatches clips via flushClip', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const transportSpies = createTransportSpies();
        cleanups.push(() => transportSpies.restore());

        document.body.innerHTML = `
            <div id="hero-card" style="left: 20px; top: 20px; width: 320px; height: 120px; background-color: rgb(15, 23, 42); color: rgb(255, 255, 255);">
                Hero Preview
            </div>
        `;

        const continuousDefault = new ReplayRecorder({
            root     : document.body,
            endpoint : 'https://replay.example.com/ingest'
        });
        const ringWithTransport = new ReplayRecorder({
            root         : document.body,
            endpoint     : 'https://replay.example.com/clips',
            ringBufferMs : 30000
        });
        const inMemoryDefault = new ReplayRecorder({
            root : document.body
        });
        const inMemoryRing = new ReplayRecorder({
            root         : document.body,
            ringBufferMs : 15000
        });
        activeRecorder = ringWithTransport;

        // Act
        ringWithTransport.start();
        await flushMicrotasks();
        const firstSessionId = ringWithTransport.sessionId;
        const manualClip     = await ringWithTransport.flushClip();
        ringWithTransport.stop();

        ringWithTransport.start();
        await flushMicrotasks();
        const secondSessionId = ringWithTransport.sessionId;

        // Assert
        expect( continuousDefault.mode ).toBe( REPLAY_CAPTURE_MODE.CONTINUOUS );
        expect( ringWithTransport.mode ).toBe( REPLAY_CAPTURE_MODE.RING_BUFFER );
        expect( inMemoryDefault.mode ).toBe( REPLAY_CAPTURE_MODE.CONTINUOUS );
        expect( inMemoryRing.mode ).toBe( REPLAY_CAPTURE_MODE.RING_BUFFER );
        expect( firstSessionId.length ).toBeGreaterThan( 4 );
        expect( secondSessionId ).not.toBe( firstSessionId );
        expect( manualClip ).not.toBeNull();
        expect( manualClip?.v ).toBe( REPLAY_PROTOCOL_VERSION );
        expect( manualClip?.fn ).toBe( 1 );

        const decodedManualClip = decodeReplayFrame( manualClip! );
        expect( decodedManualClip.mode ).toBe( REPLAY_CAPTURE_MODE.RING_BUFFER );
        expect( decodedManualClip.sessionId ).toBe( firstSessionId );
        expect( decodedManualClip.frameNumber ).toBe( 1 );
        expect( transportSpies.fetchCalls ).toHaveLength( 1 );
        expect( transportSpies.fetchCalls[ 0 ]?.url ).toBe( 'https://replay.example.com/clips' );

        // Restart on the same instance keeps a live sink
        const clipAfterRestart = await ringWithTransport.flushClip();
        expect( clipAfterRestart ).not.toBeNull();
        expect( decodeReplayFrame( clipAfterRestart! ).sessionId ).toBe( secondSessionId );
        expect( transportSpies.fetchCalls ).toHaveLength( 2 );
    });

    it( 'resolves shared lead-band margin: omit expands to viewportH, explicit tiny values win, negatives clamp to 0 (U1)', async () =>
    {
        expect( resolveEffectiveViewportMarginPx( undefined, 768 )).toBe( Math.max( DEFAULT_VIEWPORT_MARGIN_PX, 768 ));
        expect( resolveEffectiveViewportMarginPx( 20, 768 )).toBe( 20 );
        expect( resolveEffectiveViewportMarginPx( 10, 1080 )).toBe( 10 );
        expect( resolveEffectiveViewportMarginPx( -5, 768 )).toBe( 0 );

        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const ioMock = installMockIntersectionObserver();
        cleanups.push(() => ioMock.restore());

        Object.defineProperty( window, 'innerWidth', { value : 1024, configurable : true });
        Object.defineProperty( window, 'innerHeight', { value : 768, configurable : true });

        document.body.innerHTML = '<div id="lead-card" style="background-color: rgb(30, 41, 59);">Lead</div>';
        mockElementLayout( document.getElementById( 'lead-card' ) as HTMLElement, {
            left : 0, top : 0, width : 100, height : 40
        });

        const defaultRec = new ReplayRecorder({ root : document.body });
        activeRecorder   = defaultRec;
        defaultRec.start();
        await flushMicrotasks();
        expect( ioMock.instances[ 0 ]?.rootMargin ).toBe( `${Math.max( DEFAULT_VIEWPORT_MARGIN_PX, 768 )}px ${DEFAULT_VIEWPORT_MARGIN_PX}px` );
        defaultRec.stop();
        activeRecorder = null;

        const thinRec = new ReplayRecorder({ root : document.body, viewportMarginPx : 20 });
        activeRecorder = thinRec;
        thinRec.start();
        await flushMicrotasks();
        expect( ioMock.instances[ ioMock.instances.length - 1 ]?.rootMargin ).toBe( '20px 20px' );
        thinRec.stop();
        activeRecorder = null;
    });

    it( 'defers nested-scroller dormancy to the idle slice: keeps boxes in the scroller lead awake, then sleeps them once the scroller moves them far away', async () =>
    {
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const ioMock = installMockIntersectionObserver();
        cleanups.push(() => ioMock.restore());
        const idleMock = installMockIdleCallback();
        cleanups.push(() => idleMock.restore());

        Object.defineProperty( window, 'innerWidth', { value : 1024, configurable : true });
        Object.defineProperty( window, 'innerHeight', { value : 768, configurable : true });

        document.body.innerHTML = `
            <div id="nest-scroller" style="overflow-y: auto; background-color: rgb(248, 250, 252);">
                <div id="nest-row" style="background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);">Row</div>
            </div>
        `;
        const scroller = document.getElementById( 'nest-scroller' ) as HTMLElement;
        const row      = document.getElementById( 'nest-row' ) as HTMLElement;
        mockElementLayout( scroller, { left : 0, top : 0, width : 400, height : 300 });
        Object.defineProperty( scroller, 'scrollHeight', { value : 5000, configurable : true });
        Object.defineProperty( scroller, 'clientHeight', { value : 300, configurable : true });
        mockElementLayout( row, { left : 0, top : 350, width : 400, height : 40 });

        const rec      = new ReplayRecorder({ root : document.body, viewportMarginPx : 400, maxDormantBoxes : 0 });
        activeRecorder = rec;
        rec.start();
        await flushMicrotasks();
        const io     = ioMock.instances[ 0 ]!;
        const snap   = decodeReplayFrame( rec.exportRecording()).events[ 0 ] as ReplaySnapshotEvent;
        const rowBox = snap.boxes.find(( b ) => b.text === 'Row' )!;
        io.trigger( row, true );
        idleMock.flushAll();

        const removedRow = (): boolean => decodeReplayFrame( rec.exportRecording()).events.some(
            ( ev ) => ev.type === REPLAY_EVENT_TYPE.PATCH && ev.removals.includes( rowBox.id )
        );

        io.trigger( row, false );
        idleMock.flushAll();
        vi.advanceTimersByTime( 50 );
        expect( removedRow()).toBe( false );

        mockElementLayout( row, { left : 0, top : 3000, width : 400, height : 40 });
        scroller.dispatchEvent( new Event( 'scroll' ));
        vi.advanceTimersByTime( 200 );
        idleMock.flushAll();
        vi.advanceTimersByTime( 50 );
        expect( removedRow()).toBe( true );

        rec.stop();
        activeRecorder = null;
    });

    it( 'discovers a row wrapped one level inside a nested scroller once that row enters the scroller lead', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const idleMock = installMockIdleCallback();
        cleanups.push(() => idleMock.restore());

        Object.defineProperty( window, 'innerWidth', { value : 1024, configurable : true });
        Object.defineProperty( window, 'innerHeight', { value : 768, configurable : true });

        document.body.innerHTML = `
            <div id="wrap-scroller" style="overflow-y: auto; background-color: rgb(248, 250, 252);">
                <div id="wrap-inner">
                    <div id="wrap-row" style="background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);">Wrapped Row</div>
                </div>
            </div>
        `;
        const scroller = document.getElementById( 'wrap-scroller' ) as HTMLElement;
        const inner    = document.getElementById( 'wrap-inner' ) as HTMLElement;
        const row      = document.getElementById( 'wrap-row' ) as HTMLElement;
        mockElementLayout( scroller, { left : 0, top : 0, width : 400, height : 200 });
        mockElementLayout( inner, { left : 0, top : 0, width : 400, height : 800 });
        mockElementLayout( row, { left : 0, top : 500, width : 400, height : 40 });
        Object.defineProperty( scroller, 'scrollHeight', { value : 800, configurable : true });
        Object.defineProperty( scroller, 'clientHeight', { value : 200, configurable : true });

        const recorder = new ReplayRecorder({
            root             : document.body,
            viewportMarginPx : 0
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();
        idleMock.flushAll();

        const hasRow = (): boolean => decodeReplayFrame( recorder.exportRecording()).events.some(
            ( ev ) =>
                ( ev.type === REPLAY_EVENT_TYPE.SNAPSHOT && ev.boxes.some(( b ) => b.text === 'Wrapped Row' ))
                || ( ev.type === REPLAY_EVENT_TYPE.PATCH && ev.upserts.some(( b ) => b.text === 'Wrapped Row' ))
        );

        expect( hasRow()).toBe( false );

        // Act
        mockElementLayout( row, { left : 0, top : 40, width : 400, height : 40 });
        scroller.dispatchEvent( new Event( 'scroll' ));
        vi.advanceTimersByTime( 200 );
        idleMock.flushAll();
        await flushMicrotasks();

        // Assert
        expect( hasRow()).toBe( true );

        recorder.stop();
        activeRecorder = null;
    });

    it( 'discovers a row wrapped two levels inside a nested scroller once that row enters the scroller lead', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const idleMock = installMockIdleCallback();
        cleanups.push(() => idleMock.restore());

        Object.defineProperty( window, 'innerWidth', { value : 1024, configurable : true });
        Object.defineProperty( window, 'innerHeight', { value : 768, configurable : true });

        document.body.innerHTML = `
            <div id="deep-scroller" style="overflow-y: auto; background-color: rgb(248, 250, 252);">
                <div id="deep-wrap-1" style="background-color: rgb(241, 245, 249);">
                    <div id="deep-wrap-2" style="background-color: rgb(226, 232, 240);">
                        <div id="deep-row" style="background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);">Deep Row</div>
                    </div>
                </div>
            </div>
        `;
        const scroller = document.getElementById( 'deep-scroller' ) as HTMLElement;
        const wrap1    = document.getElementById( 'deep-wrap-1' ) as HTMLElement;
        const wrap2    = document.getElementById( 'deep-wrap-2' ) as HTMLElement;
        const row      = document.getElementById( 'deep-row' ) as HTMLElement;
        mockElementLayout( scroller, { left : 0, top : 0, width : 400, height : 200 });
        mockElementLayout( wrap1, { left : 0, top : 0, width : 400, height : 800 });
        mockElementLayout( wrap2, { left : 0, top : 0, width : 400, height : 800 });
        mockElementLayout( row, { left : 0, top : 500, width : 400, height : 40 });
        Object.defineProperty( scroller, 'scrollHeight', { value : 800, configurable : true });
        Object.defineProperty( scroller, 'clientHeight', { value : 200, configurable : true });

        const recorder = new ReplayRecorder({
            root             : document.body,
            viewportMarginPx : 0
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();
        idleMock.flushAll();

        const hasRow = (): boolean => decodeReplayFrame( recorder.exportRecording()).events.some(
            ( ev ) =>
                ( ev.type === REPLAY_EVENT_TYPE.SNAPSHOT && ev.boxes.some(( b ) => b.text === 'Deep Row' ))
                || ( ev.type === REPLAY_EVENT_TYPE.PATCH && ev.upserts.some(( b ) => b.text === 'Deep Row' ))
        );

        expect( hasRow()).toBe( false );

        // Act
        mockElementLayout( row, { left : 0, top : 40, width : 400, height : 40 });
        scroller.dispatchEvent( new Event( 'scroll' ));
        vi.advanceTimersByTime( 200 );
        idleMock.flushAll();
        await flushMicrotasks();

        // Assert
        expect( hasRow()).toBe( true );

        recorder.stop();
        activeRecorder = null;
    });

    it( 'keeps watching unretained offscreen lead candidates when a viewport resize re-creates the IO, and ignores small height nudges', async () =>
    {
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const ioMock = installMockIntersectionObserver();
        cleanups.push(() => ioMock.restore());

        Object.defineProperty( window, 'innerWidth', { value : 1024, configurable : true });
        Object.defineProperty( window, 'innerHeight', { value : 768, configurable : true });

        document.body.innerHTML = `
            <div id="top-card" style="background-color: rgb(30, 41, 59);">Top</div>
            <div id="far-card" style="background-color: rgb(30, 41, 59);">Far</div>
        `;
        mockElementLayout( document.getElementById( 'top-card' ) as HTMLElement, { left : 0, top : 0, width : 100, height : 40 });
        const farCard = document.getElementById( 'far-card' ) as HTMLElement;
        mockElementLayout( farCard, { left : 0, top : 6000, width : 100, height : 40 });

        const rec      = new ReplayRecorder({ root : document.body });
        activeRecorder = rec;
        rec.start();
        await flushMicrotasks();
        expect( ioMock.instances.at( -1 )?.observed.has( farCard )).toBe( true );
        const initialCount = ioMock.instances.length;

        Object.defineProperty( window, 'innerHeight', { value : 700, configurable : true });
        window.dispatchEvent( new Event( 'resize' ));
        await vi.advanceTimersByTimeAsync( 400 );
        expect( ioMock.instances.length ).toBe( initialCount );

        Object.defineProperty( window, 'innerHeight', { value : 1400, configurable : true });
        window.dispatchEvent( new Event( 'resize' ));
        await vi.advanceTimersByTimeAsync( 400 );
        expect( ioMock.instances.length ).toBe( initialCount + 1 );
        expect( ioMock.instances.at( -1 )?.rootMargin ).toBe( `1400px ${DEFAULT_VIEWPORT_MARGIN_PX}px` );
        expect( ioMock.instances.at( -1 )?.observed.has( farCard )).toBe( true );

        rec.stop();
        activeRecorder = null;
    });

    it( 'emits lead-band boxes with PATCH timestamp at or before the revealing SCROLL (U2/AE1)', async () =>
    {
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const ioMock = installMockIntersectionObserver();
        cleanups.push(() => ioMock.restore());
        const idleMock = installMockIdleCallback();
        cleanups.push(() => idleMock.restore());

        Object.defineProperty( window, 'innerWidth', { value : 800, configurable : true });
        Object.defineProperty( window, 'innerHeight', { value : 600, configurable : true });
        Object.defineProperty( window, 'scrollX', { value : 0, configurable : true, writable : true });
        Object.defineProperty( window, 'scrollY', { value : 0, configurable : true, writable : true });

        document.body.innerHTML = `
            <div id="above" style="background-color: rgb(30, 41, 59);">Above</div>
            <div id="lead" style="background-color: rgb(37, 99, 235);">Lead Card</div>
        `;
        const above = document.getElementById( 'above' ) as HTMLElement;
        const lead  = document.getElementById( 'lead' ) as HTMLElement;
        mockElementLayout( above, { left : 0, top : 0, width : 400, height : 80 });
        // Outside default lead at scrollY=0 (margin = viewportH = 600 → band ends ~1200)
        mockElementLayout( lead, { left : 0, top : 1800, width : 400, height : 80 });

        const recorder = new ReplayRecorder({ root : document.body });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        const io = ioMock.instances[ 0 ]!;
        io.trigger( above, true );
        io.trigger( lead, false );
        idleMock.flushAll();
        vi.advanceTimersByTime( 50 );

        const snap = decodeReplayFrame( recorder.exportRecording()).events[ 0 ] as ReplaySnapshotEvent;
        expect( snap.boxes.some(( b ) => b.text === 'Lead Card' )).toBe( false );

        // Scroll so lead enters the lead band (still below tight viewport top edge)
        Object.defineProperty( window, 'scrollY', { value : 900, configurable : true, writable : true });
        mockElementLayout( above, { left : 0, top : -900, width : 400, height : 80 });
        mockElementLayout( lead, { left : 0, top : 900, width : 400, height : 80 });
        window.dispatchEvent( new Event( 'scroll' ));
        io.trigger( lead, true );
        idleMock.flushAll();
        vi.advanceTimersByTime( 200 );

        const events = decodeReplayFrame( recorder.exportRecording()).events;
        const scrollEvt = events.find(
            ( ev ): ev is ReplayScrollEvent => ev.type === REPLAY_EVENT_TYPE.SCROLL && ev.targetId == null
        );
        const leadUpsertPatches = events.filter(
            ( ev ): ev is ReplayPatchEvent =>
                ev.type === REPLAY_EVENT_TYPE.PATCH
                && ev.upserts.some(( b ) => b.text === 'Lead Card' )
        );

        expect( scrollEvt ).toBeDefined();
        expect( leadUpsertPatches.length ).toBeGreaterThan( 0 );

        for( const patch of leadUpsertPatches )
        {
            expect( patch.timestamp ).toBeLessThanOrEqual( scrollEvt!.timestamp );
        }

        recorder.stop();
        activeRecorder = null;
    });

    it( 'keeps visible intermediate states without a click barrier (held stepper / keyboard counter) while still collapsing sub-frame churn', async () =>
    {
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const ioMock = installMockIntersectionObserver();
        cleanups.push(() => ioMock.restore());
        const idleMock = installMockIdleCallback();
        cleanups.push(() => idleMock.restore());

        document.body.innerHTML = `
            <div id="held-qty" style="background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);">1</div>
            <div id="churn" style="background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);">c0</div>
        `;
        const qty   = document.getElementById( 'held-qty' ) as HTMLElement;
        const churn = document.getElementById( 'churn' ) as HTMLElement;
        mockElementLayout( qty, { left : 20, top : 20, width : 60, height : 40 });
        mockElementLayout( churn, { left : 20, top : 80, width : 60, height : 40 });

        const recorder = new ReplayRecorder({ root : document.body });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();
        ioMock.instances[ 0 ]!.trigger( qty, true );
        ioMock.instances[ 0 ]!.trigger( churn, true );
        idleMock.flushAll();

        for( let n = 2; n <= 5; n++ )
        {
            vi.advanceTimersByTime( 150 );
            qty.textContent = String( n );
            await flushMicrotasks();
            idleMock.flushAll();
        }

        for( let n = 1; n <= 5; n++ )
        {
            vi.advanceTimersByTime( 16 );
            churn.textContent = `c${n}`;
            await flushMicrotasks();
            idleMock.flushAll();
        }

        const texts = decodeReplayFrame( recorder.exportRecording()).events
            .flatMap(( ev ) => ( ev.type === REPLAY_EVENT_TYPE.PATCH ? ev.upserts.map(( b ) => b.text ) : []));

        expect( texts ).toEqual( expect.arrayContaining([ '2', '3', '4', '5', 'c5' ]));
        expect( texts.filter(( t ) => t?.startsWith( 'c' ) && t !== 'c5' ).length ).toBeLessThan( 4 );

        recorder.stop();
        activeRecorder = null;
    });

    it( 'keeps a restyle that stayed on screen at least 100ms and still collapses a faster restyle', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const ioMock = installMockIntersectionObserver();
        cleanups.push(() => ioMock.restore());
        const idleMock = installMockIdleCallback();
        cleanups.push(() => idleMock.restore());

        document.body.innerHTML = `
            <div id="held-swatch" style="background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);">Held</div>
            <div id="fast-swatch" style="background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);">Fast</div>
        `;
        const held = document.getElementById( 'held-swatch' ) as HTMLElement;
        const fast = document.getElementById( 'fast-swatch' ) as HTMLElement;
        mockElementLayout( held, { left : 20, top : 20, width : 80, height : 40 });
        mockElementLayout( fast, { left : 20, top : 80, width : 80, height : 40 });

        const recorder = new ReplayRecorder({ root : document.body });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();
        ioMock.instances[ 0 ]!.trigger( held, true );
        ioMock.instances[ 0 ]!.trigger( fast, true );
        idleMock.flushAll();

        const snap = decodeReplayFrame( recorder.exportRecording()).events[ 0 ] as ReplaySnapshotEvent;
        const heldId = snap.boxes.find(( b ) => b.text === 'Held' )!.id;
        const fastId = snap.boxes.find(( b ) => b.text === 'Fast' )!.id;

        const paint = async ( el: HTMLElement, ms: number, color: string ): Promise<void> =>
        {
            vi.advanceTimersByTime( ms );
            el.style.backgroundColor = color;
            await flushMicrotasks();
            idleMock.flushAll();
        };

        // Act
        await paint( held, 150, 'rgb(37, 99, 235)' );
        await paint( held, 150, 'rgb(22, 163, 74)' );
        await paint( fast, 16, 'rgb(220, 38, 38)' );
        await paint( fast, 16, 'rgb(234, 88, 12)' );
        vi.advanceTimersByTime( 200 );
        await flushMicrotasks();
        idleMock.flushAll();

        const decoded = decodeReplayFrame( recorder.exportRecording());
        const bgsOf = ( id: number ): string[] => decoded.events
            .filter(( ev ): ev is ReplayPatchEvent => ev.type === REPLAY_EVENT_TYPE.PATCH )
            .flatMap(( ev ) => ev.upserts.filter(( b ) => b.id === id ))
            .map(( b ) => resolveEffectiveStyleRecord( b.styleId, decoded.styles )?.bg ?? '' );

        // Assert
        expect( bgsOf( heldId )).toEqual( expect.arrayContaining([ 'rgb(37, 99, 235)', 'rgb(22, 163, 74)' ]));
        expect( bgsOf( fastId )).not.toContain( 'rgb(220, 38, 38)' );
        expect( bgsOf( fastId )).toContain( 'rgb(234, 88, 12)' );

        recorder.stop();
        activeRecorder = null;
    });

    it.each([
        [ 'one cssText write (incremental scan)', ( el: HTMLElement ) => { el.style.cssText = 'background-color: rgb(37, 99, 235); color: rgb(255, 255, 255);' } ],
        [ 'an inline style burst (motion settle)', ( el: HTMLElement ) => { el.style.display = ''; el.style.backgroundColor = 'rgb(37, 99, 235)' } ]
    ])( 'keeps a hidden box visible from the moment it is re-shown with a style change via %s, even when a later restyle in the same barrier-free span supersedes that upsert', async ( _label, reveal ) =>
    {
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const ioMock = installMockIntersectionObserver();
        cleanups.push(() => ioMock.restore());
        const idleMock = installMockIdleCallback();
        cleanups.push(() => idleMock.restore());

        document.body.innerHTML = `
            <div id="sh-panel" style="background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);">Panel</div>
            <div id="sh-other" style="background-color: rgb(15, 23, 42); color: rgb(255, 255, 255);">Other</div>
        `;
        const panel = document.getElementById( 'sh-panel' ) as HTMLElement;
        mockElementLayout( panel, { left : 20, top : 20, width : 300, height : 200 });
        mockElementLayout( document.getElementById( 'sh-other' ) as HTMLElement, { left : 20, top : 240, width : 300, height : 40 });

        const recorder = new ReplayRecorder({ root : document.body });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();
        ioMock.instances[ 0 ]!.trigger( panel, true );
        idleMock.flushAll();
        const panelId = ( decodeReplayFrame( recorder.exportRecording()).events[ 0 ] as ReplaySnapshotEvent ).boxes.find(( b ) => b.text === 'Panel' )!.id;

        const step = async ( ms: number, mutate: () => void ): Promise<void> =>
        {
            vi.advanceTimersByTime( ms );
            mutate();
            await flushMicrotasks();
            idleMock.flushAll();
        };

        await step( 100, () => { panel.style.display = 'none'; ioMock.instances[ 0 ]!.trigger( panel, false ) });
        await step( 300, () => { reveal( panel ); ioMock.instances[ 0 ]!.trigger( panel, true ) });
        await step( 600, () => { panel.style.backgroundColor = 'rgb(22, 163, 74)' });

        const events = decodeReplayFrame( recorder.exportRecording()).events;
        let lastIdx  = -1;

        events.forEach(( ev, i ) =>
        {
            if( ev.type === REPLAY_EVENT_TYPE.PATCH && ev.upserts.some(( b ) => b.id === panelId )){ lastIdx = i }
        });

        expect( lastIdx ).toBeGreaterThan( 0 );
        expect( foldEventsToState( null, events.slice( 0, lastIdx ), Number.POSITIVE_INFINITY ).boxes.get( panelId )?.hidden ).not.toBe( true );

        recorder.stop();
        activeRecorder = null;
    });

    it( 'keeps a parent upsert whose patch also mounts a child, so the child never renders under the parent\'s stale state', async () =>
    {
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const ioMock = installMockIntersectionObserver();
        cleanups.push(() => ioMock.restore());
        const idleMock = installMockIdleCallback();
        cleanups.push(() => idleMock.restore());

        document.body.innerHTML = `
            <div id="cr-card" style="background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);">Card</div>
        `;
        const card = document.getElementById( 'cr-card' ) as HTMLElement;
        mockElementLayout( card, { left : 20, top : 20, width : 300, height : 200 });

        const recorder = new ReplayRecorder({ root : document.body });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();
        ioMock.instances[ 0 ]!.trigger( card, true );
        idleMock.flushAll();
        const cardId = ( decodeReplayFrame( recorder.exportRecording()).events[ 0 ] as ReplaySnapshotEvent ).boxes.find(( b ) => b.text === 'Card' )!.id;

        vi.advanceTimersByTime( 300 );
        card.style.cssText = 'background-color: rgb(37, 99, 235); color: rgb(255, 255, 255);';
        const badge = document.createElement( 'span' );
        badge.style.cssText = 'display: block; background-color: rgb(220, 38, 38); color: rgb(255, 255, 255);';
        badge.textContent = 'New';
        mockElementLayout( badge, { left : 260, top : 30, width : 40, height : 20 });
        card.appendChild( badge );
        await flushMicrotasks();
        idleMock.flushAll();

        vi.advanceTimersByTime( 600 );
        card.style.cssText = 'background-color: rgb(22, 163, 74); color: rgb(255, 255, 255);';
        await flushMicrotasks();
        idleMock.flushAll();

        const events  = decodeReplayFrame( recorder.exportRecording()).events;
        const mountAt = events.findIndex(( ev ) => ev.type === REPLAY_EVENT_TYPE.PATCH && ev.upserts.some(( b ) => b.text === 'New' ));
        expect( mountAt ).toBeGreaterThan( 0 );

        const atMount = foldEventsToState( null, events.slice( 0, mountAt + 1 ), Number.POSITIVE_INFINITY ).boxes.get( cardId );
        const initial = ( events[ 0 ] as ReplaySnapshotEvent ).boxes.find(( b ) => b.id === cardId )!;
        expect( atMount?.styleId ).not.toBe( initial.styleId );

        recorder.stop();
        activeRecorder = null;
    });

    it( 'drops a change event that repeats the value its input event just recorded, but keeps every masked keystroke and a change carrying a new value', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());

        document.body.innerHTML = `
            <form style="background-color: rgb(248, 250, 252);">
                <input id="dup-check" type="checkbox" />
                <select id="dup-select"><option selected>Monthly</option><option>Annual</option></select>
                <input id="dup-secret" type="password" />
                <input id="dup-text" type="text" />
            </form>
        `;
        const check  = document.getElementById( 'dup-check' ) as HTMLInputElement;
        const select = document.getElementById( 'dup-select' ) as HTMLSelectElement;
        const secret = document.getElementById( 'dup-secret' ) as HTMLInputElement;
        const text   = document.getElementById( 'dup-text' ) as HTMLInputElement;
        const fire   = ( el: Element, ...types: string[]): void =>
        {
            for( const type of types ){ el.dispatchEvent( new Event( type, { bubbles : true })) }
        };

        const recorder = new ReplayRecorder({ root : document.body });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        // Act
        check.checked = true;
        fire( check, 'input', 'change' );
        select.selectedIndex = 1;
        fire( select, 'input', 'change' );

        for( const typed of [ 'a', 'ab', 'abc' ])
        {
            secret.value = typed;
            fire( secret, 'input' );
        }

        fire( secret, 'change' );
        text.value = 'draft';
        fire( text, 'input' );
        text.value = 'final';
        fire( text, 'change' );

        const inputs = decodeReplayFrame( recorder.exportRecording()).events.filter(
            ( ev ): ev is ReplayInputEvent => ev.type === REPLAY_EVENT_TYPE.INPUT
        );

        // Assert
        expect( inputs.map(( ev ) => [ ev.value, ev.checked ])).toEqual([
            [ 'checked', true ],
            [ 'Annual', undefined ],
            [ '••••••••', undefined ],
            [ '••••••••', undefined ],
            [ '••••••••', undefined ],
            [ 'draft', undefined ],
            [ 'final', undefined ]
        ]);
    });

    it( 'records the scroll reset when moving an ancestor re-inserts a scrolled pane (browsers reset it without a scroll event)', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const ioMock = installMockIntersectionObserver();
        cleanups.push(() => ioMock.restore());
        const idleMock = installMockIdleCallback();
        cleanups.push(() => idleMock.restore());

        document.body.innerHTML = `
            <div id="sr-first" style="background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);">First</div>
            <div id="sr-card" style="background-color: rgb(15, 23, 42); color: rgb(255, 255, 255);">
                <div id="sr-pane" style="overflow: auto; background-color: rgb(51, 65, 85);">
                    <div id="sr-row" style="background-color: rgb(71, 85, 105);">Pane Row</div>
                </div>
            </div>
        `;
        const first = document.getElementById( 'sr-first' ) as HTMLElement;
        const card  = document.getElementById( 'sr-card' ) as HTMLElement;
        const pane  = document.getElementById( 'sr-pane' ) as HTMLElement;
        const row   = document.getElementById( 'sr-row' ) as HTMLElement;
        mockElementLayout( first, { left : 0, top : 0, width : 300, height : 100 });
        mockElementLayout( card, { left : 0, top : 100, width : 300, height : 200 });
        mockElementLayout( pane, { left : 0, top : 120, width : 300, height : 150 });
        mockElementLayout( row, { left : 0, top : 120, width : 300, height : 600 });

        let paneScrollTop = 0;
        Object.defineProperty( pane, 'scrollTop', { configurable : true, get : () => paneScrollTop });
        Object.defineProperty( pane, 'scrollLeft', { configurable : true, get : () => 0 });

        const recorder = new ReplayRecorder({ root : document.body, lookaheadWindowMs : 0 });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        for( const el of [ first, card, pane, row ]){ ioMock.instances[ 0 ]!.trigger( el, true ) }

        idleMock.flushAll();

        vi.advanceTimersByTime( 200 );
        paneScrollTop = 480;
        pane.dispatchEvent( new Event( 'scroll', { bubbles : true }));
        vi.advanceTimersByTime( 300 );
        idleMock.flushAll();

        // Act: the move detaches the pane; the browser drops its offset and fires no scroll event
        vi.advanceTimersByTime( 500 );
        document.body.insertBefore( card, first );
        paneScrollTop = 0;
        mockElementLayout( card, { left : 0, top : 0, width : 300, height : 200 });
        mockElementLayout( pane, { left : 0, top : 20, width : 300, height : 150 });
        mockElementLayout( row, { left : 0, top : 20, width : 300, height : 600 });
        mockElementLayout( first, { left : 0, top : 200, width : 300, height : 100 });
        await flushMicrotasks();
        idleMock.flushAll();
        vi.advanceTimersByTime( 300 );
        idleMock.flushAll();

        const events = decodeReplayFrame( recorder.stop()).events;
        activeRecorder = null;

        // Assert
        const paneScrolls = events.filter(( ev ): ev is ReplayScrollEvent => ev.type === REPLAY_EVENT_TYPE.SCROLL && ev.targetId !== undefined );
        expect( paneScrolls.map(( ev ) => ev.scrollY )).toEqual([ 480, 0 ]);

        const folded = foldEventsToState( null, events, Number.POSITIVE_INFINITY );
        expect( folded.boxes.get( paneScrolls[ 0 ]!.targetId! )?.scrollTop ?? 0 ).toBe( 0 );
    });

    it( 'never back-dates click-driven updates of existing boxes to an earlier SCROLL (counter stays causal after scroll)', async () =>
    {
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const ioMock = installMockIntersectionObserver();
        cleanups.push(() => ioMock.restore());
        const idleMock = installMockIdleCallback();
        cleanups.push(() => idleMock.restore());

        Object.defineProperty( window, 'innerWidth', { value : 800, configurable : true });
        Object.defineProperty( window, 'innerHeight', { value : 600, configurable : true });
        Object.defineProperty( window, 'scrollX', { value : 0, configurable : true, writable : true });
        Object.defineProperty( window, 'scrollY', { value : 0, configurable : true, writable : true });

        document.body.innerHTML = `
            <div id="qty" style="background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);">1</div>
            <button id="plus" style="background-color: rgb(37, 99, 235); color: rgb(255, 255, 255);">+</button>
        `;
        const qty  = document.getElementById( 'qty' ) as HTMLElement;
        const plus = document.getElementById( 'plus' ) as HTMLButtonElement;
        mockElementLayout( qty, { left : 20, top : 100, width : 60, height : 40 });
        mockElementLayout( plus, { left : 100, top : 100, width : 40, height : 40 });

        const recorder = new ReplayRecorder({ root : document.body });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        const io = ioMock.instances[ 0 ]!;
        io.trigger( qty, true );
        io.trigger( plus, true );
        idleMock.flushAll();

        Object.defineProperty( window, 'scrollY', { value : 40, configurable : true, writable : true });
        mockElementLayout( qty, { left : 20, top : 60, width : 60, height : 40 });
        mockElementLayout( plus, { left : 100, top : 60, width : 40, height : 40 });
        window.dispatchEvent( new Event( 'scroll' ));
        idleMock.flushAll();
        vi.advanceTimersByTime( 400 );

        for( let n = 2; n <= 6; n++ )
        {
            plus.dispatchEvent( new MouseEvent( 'click', { bubbles : true, clientX : 120, clientY : 80 }));
            qty.textContent = String( n );
            await flushMicrotasks();
            idleMock.flushAll();
            vi.advanceTimersByTime( 300 );
        }

        const events  = decodeReplayFrame( recorder.exportRecording()).events;
        const scroll  = events.find(( ev ): ev is ReplayScrollEvent => ev.type === REPLAY_EVENT_TYPE.SCROLL && ev.targetId == null );
        const clicks  = events.filter(( ev ): ev is ReplayClickEvent => ev.type === REPLAY_EVENT_TYPE.CLICK );
        const qtyText = ( n: number ): ReplayPatchEvent | undefined => events.find(
            ( ev ): ev is ReplayPatchEvent =>
                ev.type === REPLAY_EVENT_TYPE.PATCH && ev.upserts.some(( b ) => b.text === String( n ))
        );

        expect( scroll ).toBeDefined();
        expect( clicks ).toHaveLength( 5 );

        for( let n = 2; n <= 6; n++ )
        {
            const patch = qtyText( n );
            expect( patch ).toBeDefined();
            expect( patch!.timestamp ).toBeGreaterThan( scroll!.timestamp );
            expect( patch!.timestamp ).toBeGreaterThanOrEqual( clicks[ n - 2 ]!.timestamp );
        }

        recorder.stop();
        activeRecorder = null;
    });

    it( 'keeps a click-driven text change at the click when a later style-only restyle of the same box lands in the same barrier-free span', async () =>
    {
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const ioMock = installMockIntersectionObserver();
        cleanups.push(() => ioMock.restore());
        const idleMock = installMockIdleCallback();
        cleanups.push(() => idleMock.restore());

        document.body.innerHTML = `
            <div id="rs-qty" style="background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);">1</div>
            <button id="rs-plus" style="background-color: rgb(37, 99, 235); color: rgb(255, 255, 255);">+</button>
        `;
        const qty  = document.getElementById( 'rs-qty' ) as HTMLElement;
        const plus = document.getElementById( 'rs-plus' ) as HTMLButtonElement;
        mockElementLayout( qty, { left : 20, top : 100, width : 60, height : 40 });
        mockElementLayout( plus, { left : 100, top : 100, width : 40, height : 40 });

        const recorder = new ReplayRecorder({ root : document.body, lookaheadWindowMs : 2000 });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();
        ioMock.instances[ 0 ]!.trigger( qty, true );
        ioMock.instances[ 0 ]!.trigger( plus, true );
        idleMock.flushAll();
        vi.advanceTimersByTime( 400 );

        // Act: the click updates the count; 350ms later the same box only restyles (a pulse end / hover change with no ANIM)
        plus.dispatchEvent( new MouseEvent( 'click', { bubbles : true, clientX : 120, clientY : 120 }));
        qty.textContent = '2';
        await flushMicrotasks();
        idleMock.flushAll();

        vi.advanceTimersByTime( 350 );
        qty.style.backgroundColor = 'rgb(124, 58, 237)';
        await flushMicrotasks();
        idleMock.flushAll();

        const events    = decodeReplayFrame( recorder.exportRecording()).events;
        const click     = events.find(( ev ): ev is ReplayClickEvent => ev.type === REPLAY_EVENT_TYPE.CLICK )!;
        const firstShow = events.find(
            ( ev ): ev is ReplayPatchEvent => ev.type === REPLAY_EVENT_TYPE.PATCH && ev.upserts.some(( b ) => b.text === '2' )
        );

        // Assert
        expect( click ).toBeDefined();
        expect( firstShow ).toBeDefined();
        expect( firstShow!.timestamp - click.timestamp ).toBeLessThan( 50 );

        recorder.stop();
        activeRecorder = null;
    });

    it( 'orders lead PATCH at or before SCROLL when the reveal sample is still pending under scrollThrottleMs (U2/KTD5)', async () =>
    {
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const ioMock = installMockIntersectionObserver();
        cleanups.push(() => ioMock.restore());
        const idleMock = installMockIdleCallback();
        cleanups.push(() => idleMock.restore());

        Object.defineProperty( window, 'innerWidth', { value : 800, configurable : true });
        Object.defineProperty( window, 'innerHeight', { value : 600, configurable : true });
        Object.defineProperty( window, 'scrollX', { value : 0, configurable : true, writable : true });
        Object.defineProperty( window, 'scrollY', { value : 0, configurable : true, writable : true });

        document.body.innerHTML = `
            <div id="above" style="background-color: rgb(30, 41, 59);">Above</div>
            <div id="lead" style="background-color: rgb(37, 99, 235);">Lead Card</div>
        `;
        const above = document.getElementById( 'above' ) as HTMLElement;
        const lead  = document.getElementById( 'lead' ) as HTMLElement;
        mockElementLayout( above, { left : 0, top : 0, width : 400, height : 80 });
        mockElementLayout( lead, { left : 0, top : 1800, width : 400, height : 80 });

        const recorder = new ReplayRecorder({ root : document.body, scrollThrottleMs : 120 });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        const io = ioMock.instances[ 0 ]!;
        io.trigger( above, true );
        io.trigger( lead, false );
        idleMock.flushAll();

        // First scroll commits immediately (opens throttle window)
        Object.defineProperty( window, 'scrollY', { value : 100, configurable : true, writable : true });
        window.dispatchEvent( new Event( 'scroll' ));

        // Second scroll inside throttle stays pending while idle hydrates lead
        vi.advanceTimersByTime( 40 );
        Object.defineProperty( window, 'scrollY', { value : 900, configurable : true, writable : true });
        mockElementLayout( above, { left : 0, top : -900, width : 400, height : 80 });
        mockElementLayout( lead, { left : 0, top : 900, width : 400, height : 80 });
        window.dispatchEvent( new Event( 'scroll' ));
        io.trigger( lead, true );
        idleMock.flushAll();

        // Throttle timer commits the pending reveal SCROLL after the lead PATCH
        vi.advanceTimersByTime( 120 );

        const events = decodeReplayFrame( recorder.exportRecording()).events;
        const leadPatchIdx = events.findIndex(
            ( ev ) =>
                ev.type === REPLAY_EVENT_TYPE.PATCH
                && ev.upserts.some(( b ) => b.text === 'Lead Card' )
        );
        const revealScrollIdx = events.findIndex(
            ( ev, i ) =>
                i > 0
                && ev.type === REPLAY_EVENT_TYPE.SCROLL
                && ev.targetId == null
                && ev.scrollY === 900
        );

        expect( leadPatchIdx ).toBeGreaterThanOrEqual( 0 );
        expect( revealScrollIdx ).toBeGreaterThanOrEqual( 0 );
        expect( leadPatchIdx ).toBeLessThan( revealScrollIdx );
        expect( events[ leadPatchIdx ]!.timestamp ).toBeLessThanOrEqual( events[ revealScrollIdx ]!.timestamp );

        recorder.stop();
        activeRecorder = null;
    });

    it( 'captures pruned v3 snapshot without CSS tables or box selectors, masks ancestor form inputs with a fixed-length mask, streams zero keyframes across 90s calm browsing, emits keyframe-anchored chunk on heavy churn, and captures dynamic <head> computed styles', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const ioMock = installMockIntersectionObserver();
        cleanups.push(() => ioMock.restore());
        const transportSpies = createTransportSpies();
        cleanups.push(() => transportSpies.restore());

        const baseStyle = document.createElement( 'style' );
        baseStyle.textContent = `
            #card-hit:hover .card-label { color: rgb(37, 99, 235); }
            .hero-surface { border-radius: 12px; }
        `;
        document.head.appendChild( baseStyle );

        document.body.innerHTML = `
            <div id="box" class="hero-surface" style="left: 20px; top: 20px; width: 500px; height: 260px; background-color: rgb(30, 41, 59);">
                <div id="wrap" style="left: 20px; top: 20px; width: 460px; height: 220px;">
                    <div id="test" style="left: 40px; top: 50px; width: 220px; height: 48px; background-color: rgb(37, 99, 235); color: rgb(255, 255, 255);">
                        Checkout CTA
                    </div>
                </div>
            </div>
            <a id="card-hit" href="#plan" style="left: 20px; top: 300px; width: 260px; height: 80px;">
                <span id="card-label" class="card-label" style="left: 32px; top: 320px; width: 180px; height: 24px; color: rgb(15, 23, 42);">
                    Pro Designer Plan
                </span>
            </a>
            <form id="billing-form" data-replay-mask style="left: 20px; top: 400px; width: 400px; height: 180px; background-color: rgb(248, 250, 252);">
                <input id="cc-field" type="text" value="" style="left: 32px; top: 420px; width: 280px; height: 36px;" />
                <select id="plan-select" style="left: 32px; top: 470px; width: 200px; height: 36px;">
                    <option value="pro" selected>Enterprise Annual</option>
                    <option value="team">Team Monthly</option>
                </select>
                <div id="notes-editable" contenteditable="true" style="left: 32px; top: 520px; width: 280px; height: 40px;"></div>
            </form>
            <div id="drawer-host" style="left: 560px; top: 20px; width: 640px; height: 700px; background-color: rgb(241, 245, 249);"></div>
        `;

        const flushedChunks: ReplayRecording[] = [];
        const recorder = new ReplayRecorder({
            root           : document.body,
            endpoint       : 'https://replay.example.com/chunks',
            onFlush        : ( chunk ) => { flushedChunks.push( chunk ) },
            keyframeBudget : {
                maxBoxDeltas  : 12,
                minCooldownMs : 5000
            }
        });
        activeRecorder = recorder;

        // Act
        recorder.start();
        await flushMicrotasks();

        const ccField       = document.getElementById( 'cc-field' ) as HTMLInputElement;
        const planSelect    = document.getElementById( 'plan-select' ) as HTMLSelectElement;
        const notesEditable = document.getElementById( 'notes-editable' ) as HTMLElement;
        const cardLabel     = document.getElementById( 'card-label' ) as HTMLElement;
        const drawerHost    = document.getElementById( 'drawer-host' ) as HTMLElement;

        vi.advanceTimersByTime( 500 );
        ccField.value = '4532 0151 1283 0366 999';
        ccField.dispatchEvent( new Event( 'input', { bubbles : true }));

        planSelect.selectedIndex = 1;
        planSelect.dispatchEvent( new Event( 'change', { bubbles : true }));

        notesEditable.textContent = 'Secret billing note 2026';
        notesEditable.dispatchEvent( new Event( 'input', { bubbles : true }));

        cardLabel.dispatchEvent( new MouseEvent( 'mouseover', { bubbles : true, clientX : 60, clientY : 326 }));
        cardLabel.dispatchEvent( new MouseEvent( 'mouseover', { bubbles : true, clientX : 62, clientY : 328 }));

        for( let step = 1; step <= 90; step++ )
        {
            vi.advanceTimersByTime( 1000 );
            window.dispatchEvent( new MouseEvent( 'mousemove', {
                bubbles : true,
                clientX : 100 + ( step * 3 ),
                clientY : 120 + ( step % 40 )
            }));

            if( step % 15 === 0 )
            {
                Object.defineProperty( window, 'scrollY', { value : step * 2, configurable : true, writable : true });
                window.dispatchEvent( new Event( 'scroll' ));
            }
        }

        const snapshotsDuringCalm = decodeReplayFrame( recorder.exportRecording()).events.filter(
            ( ev ) => ev.type === REPLAY_EVENT_TYPE.SNAPSHOT
        );

        vi.advanceTimersByTime( 1000 );

        for( let idx = 0; idx < 16; idx++ )
        {
            const row = document.createElement( 'div' );
            row.id    = `drawer-row-${idx}`;
            row.setAttribute(
                'style',
                `left: 580px; top: ${30 + ( idx * 32 )}px; width: 300px; height: 26px; background-color: rgb(255, 255, 255); color: rgb(15, 23, 42);`
            );
            row.textContent = `Drawer Item ${idx}`;
            drawerHost.appendChild( row );
        }

        await flushMicrotasks();
        vi.advanceTimersByTime( 120 );
        await flushMicrotasks();

        vi.advanceTimersByTime( 500 );
        const lazyHeadStyle = document.createElement( 'style' );
        lazyHeadStyle.textContent = '.lazy-modal { border: 2px solid rgb(220, 38, 38); }';
        document.head.appendChild( lazyHeadStyle );

        const lazyModal = document.createElement( 'div' );
        lazyModal.id        = 'lazy-modal';
        lazyModal.className = 'lazy-modal';
        lazyModal.setAttribute(
            'style',
            'left: 200px; top: 180px; width: 380px; height: 200px; background-color: rgb(255, 255, 255); border: 2px solid rgb(220, 38, 38);'
        );
        lazyModal.innerHTML = `
            <span id="lazy-badge" class="lazy-modal-badge" style="left: 220px; top: 200px; width: 140px; height: 28px; background-color: rgb(254, 226, 226); color: rgb(153, 27, 27);">
                New Policy
            </span>
        `;
        document.body.appendChild( lazyModal );

        await flushMicrotasks();
        vi.advanceTimersByTime( 120 );
        await flushMicrotasks();

        const secondChunk = await recorder.flushChunk();

        // Assert
        expect( snapshotsDuringCalm ).toHaveLength( 1 );
        expect( flushedChunks.length ).toBeGreaterThanOrEqual( 2 );
        expect( secondChunk ).not.toBeNull();

        const decodeCtx     = createReplayDecodeContext();
        const decodedChunks = flushedChunks.map(( c ) => decodeReplayFrame( c, decodeCtx ));
        const rawChunk0     = flushedChunks[ 0 ]!;
        const chunk0        = decodedChunks[ 0 ]!;
        const chunk0Snap    = chunk0.events[ 0 ] as ReplaySnapshotEvent;
        expect( rawChunk0.v ).toBe( REPLAY_PROTOCOL_VERSION );
        expect( rawChunk0.fn ).toBe( 1 );
        expect( 'cr' in rawChunk0 ).toBe( false );
        expect( 'kf' in rawChunk0 ).toBe( false );
        expect( 'rv' in rawChunk0 ).toBe( false );
        expect( 'bc' in rawChunk0 ).toBe( false );
        expect( chunk0.mode ).toBe( REPLAY_CAPTURE_MODE.CONTINUOUS );
        expect( chunk0.frameNumber ).toBe( 1 );
        expect( chunk0.sessionOffsetMs ).toBe( 0 );
        expect( chunk0Snap.type ).toBe( REPLAY_EVENT_TYPE.SNAPSHOT );

        for( const box of chunk0Snap.boxes )
        {
            expect( 'selector' in box ).toBe( false );
            expect( 'origId' in box ).toBe( false );
            expect( 'classNames' in box ).toBe( false );
            expect( 'ruleIds' in box ).toBe( false );
        }

        const rootBox      = chunk0Snap.boxes.find(( box ) => box.tag === 'div' && box.w === 500 && box.h === 260 );
        const unretainedWr = chunk0Snap.boxes.find(( box ) => box.tag === 'div' && box.w === 460 && box.h === 220 );
        const testBox      = chunk0Snap.boxes.find(( box ) => box.text === 'Checkout CTA' );
        const cardHitBox   = chunk0Snap.boxes.find(( box ) => box.tag === 'a' )!;
        const cardLabelBox = chunk0Snap.boxes.find(( box ) => box.text === 'Pro Designer Plan' )!;

        expect( rootBox ).toBeDefined();
        expect( unretainedWr ).toBeUndefined();
        expect( testBox?.parentId ).toBe( rootBox?.id );

        const inputEvents = chunk0.events.filter(
            ( ev ): ev is ReplayInputEvent => ev.type === REPLAY_EVENT_TYPE.INPUT
        );
        expect( inputEvents ).toHaveLength( 3 );
        expect( inputEvents.map(( ev ) => ev.value )).toEqual([ '••••••••', '••••••••', '••••••••' ]);
        expect( inputEvents[ 0 ]?.selector ).toBe( 'input[type="text"]' );
        expect( inputEvents[ 1 ]?.selector ).toBe( 'select' );

        const hoverEvents = chunk0.events.filter(
            ( ev ): ev is ReplayHoverEvent => ev.type === REPLAY_EVENT_TYPE.HOVER
        );
        expect( hoverEvents ).toHaveLength( 1 );
        expect( hoverEvents[ 0 ]?.hoveredIds ).toEqual([ cardLabelBox.id, cardHitBox.id ]);

        const rawChunk1  = flushedChunks[ 1 ]!;
        const chunk1     = decodedChunks[ 1 ]!;
        const chunk1Snap = chunk1.events[ 0 ] as ReplaySnapshotEvent;
        expect( rawChunk1.fn ).toBe( 2 );
        expect( 'cr' in rawChunk1 ).toBe( false );
        expect( chunk1.frameNumber ).toBe( 2 );
        expect( chunk1.sessionId ).toBe( chunk0.sessionId );
        expect( chunk1.sessionOffsetMs ).toBeGreaterThanOrEqual( 90000 );
        expect( chunk1Snap.type ).toBe( REPLAY_EVENT_TYPE.SNAPSHOT );
        expect( chunk1Snap.timestamp ).toBe( 0 );

        const allBoxesAcrossChunks = decodedChunks.flatMap(( dc ) =>
            dc.events.flatMap(( ev ) =>
                ev.type === REPLAY_EVENT_TYPE.SNAPSHOT
                    ? ev.boxes
                    : ( ev.type === REPLAY_EVENT_TYPE.PATCH ? ev.upserts : [])
            )
        );
        expect( allBoxesAcrossChunks.some(( b ) => b.text === 'New Policy' )).toBe( true );
        expect( transportSpies.fetchCalls.length ).toBe( flushedChunks.length );
    });

    it( 'emits nested container scroll offsets with zero child moves, keeps offscreen-scrolled boxes dormant with zero removals/upserts, and emits hiddenIds/shownIds vs removals on modal toggle vs DOM removal', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());

        document.body.innerHTML = `
            <div id="feed-scroller" style="position: fixed; overflow-y: auto; background-color: rgb(248, 250, 252);">
                <div id="feed-item-1" style="background-color: rgb(255, 255, 255); color: rgb(15, 23, 42);">Item One</div>
                <div id="feed-item-2" style="background-color: rgb(255, 255, 255); color: rgb(15, 23, 42);">Item Two</div>
            </div>
            <div id="hero-banner" style="background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);">Top Banner</div>
            <div id="settings-modal" style="position: fixed; display: block; background-color: rgb(255, 255, 255); border: 1px solid rgb(203, 213, 225);">
                <h2 id="modal-heading" style="color: rgb(15, 23, 42);">Workspace Settings</h2>
                <button id="modal-save" style="background-color: rgb(37, 99, 235); color: rgb(255, 255, 255);">Save</button>
            </div>
        `;

        const scroller     = document.getElementById( 'feed-scroller' ) as HTMLElement;
        const item1        = document.getElementById( 'feed-item-1' ) as HTMLElement;
        const item2        = document.getElementById( 'feed-item-2' ) as HTMLElement;
        const heroBanner   = document.getElementById( 'hero-banner' ) as HTMLElement;
        const modal        = document.getElementById( 'settings-modal' ) as HTMLElement;
        const modalHeading = document.getElementById( 'modal-heading' ) as HTMLElement;
        const modalSave    = document.getElementById( 'modal-save' ) as HTMLElement;

        mockElementLayout( scroller, { left : 40, top : 100, width : 400, height : 300, scrollLeft : 0, scrollTop : 0 });
        mockElementLayout( item1, { left : 50, top : 120, width : 360, height : 80 });
        mockElementLayout( item2, { left : 50, top : 220, width : 360, height : 80 });
        mockElementLayout( heroBanner, { left : 40, top : 20, width : 400, height : 60 });
        mockElementLayout( modal, { left : 500, top : 100, width : 360, height : 220 });
        mockElementLayout( modalHeading, { left : 520, top : 120, width : 300, height : 32 });
        mockElementLayout( modalSave, { left : 520, top : 170, width : 120, height : 40 });

        const recorder = new ReplayRecorder({
            root             : document.body,
            viewportMarginPx : 50
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        const initialSnap = decodeReplayFrame( recorder.exportRecording()).events[ 0 ] as ReplaySnapshotEvent;
        const scrollerBox = initialSnap.boxes.find(( b ) => b.w === 400 && b.h === 300 )!;
        const bannerBox   = initialSnap.boxes.find(( b ) => b.text === 'Top Banner' )!;
        const modalBox    = initialSnap.boxes.find(( b ) => b.w === 360 && b.h === 220 )!;
        const headingBox  = initialSnap.boxes.find(( b ) => b.text === 'Workspace Settings' )!;
        const saveBox     = initialSnap.boxes.find(( b ) => b.text === 'Save' )!;

        // Act
        vi.advanceTimersByTime( 100 );
        mockElementLayout( scroller, { left : 40, top : 100, width : 400, height : 300, scrollLeft : 0, scrollTop : 240 });
        mockElementLayout( item1, { left : 50, top : 120 - 240, width : 360, height : 80 });
        mockElementLayout( item2, { left : 50, top : 220 - 240, width : 360, height : 80 });
        scroller.dispatchEvent( new Event( 'scroll' ));
        const patchAfterNestedScroll = recorder.flushDiff();

        vi.advanceTimersByTime( 100 );
        Object.defineProperty( window, 'scrollY', { value : 600, configurable : true, writable : true });
        mockElementLayout( heroBanner, { left : 40, top : 20 - 600, width : 400, height : 60 });
        window.dispatchEvent( new Event( 'scroll' ));
        const patchWhenScrolledOffscreen = recorder.flushDiff();

        vi.advanceTimersByTime( 100 );
        Object.defineProperty( window, 'scrollY', { value : 0, configurable : true, writable : true });
        mockElementLayout( heroBanner, { left : 40, top : 20, width : 400, height : 60 });
        window.dispatchEvent( new Event( 'scroll' ));
        const patchWhenScrolledBack = recorder.flushDiff();

        vi.advanceTimersByTime( 100 );
        modal.style.display = 'none';
        await flushMicrotasks();
        const patchModalHidden = recorder.flushDiff();

        vi.advanceTimersByTime( 100 );
        modal.style.display = 'block';
        await flushMicrotasks();
        const patchModalShown = recorder.flushDiff();

        vi.advanceTimersByTime( 100 );
        modal.remove();
        await flushMicrotasks();
        const patchModalRemoved = recorder.flushDiff();

        const finalEvents = decodeReplayFrame( recorder.exportRecording()).events;
        const nestedScrollEvt = finalEvents.find(
            ( ev ): ev is ReplayScrollEvent => ev.type === REPLAY_EVENT_TYPE.SCROLL && ev.targetId === scrollerBox.id
        );

        // Assert
        expect( nestedScrollEvt ).toBeDefined();
        expect( nestedScrollEvt?.scrollX ).toBe( 0 );
        expect( nestedScrollEvt?.scrollY ).toBe( 240 );
        expect( patchAfterNestedScroll ).toBeNull();

        expect( patchWhenScrolledOffscreen ).toBeNull();
        expect( patchWhenScrolledBack ).toBeNull();
        expect(
            finalEvents.some(
                ( ev ) => ev.type === REPLAY_EVENT_TYPE.PATCH && ev.removals.includes( bannerBox.id )
            )
        ).toBe( false );

        expect( patchModalHidden ).not.toBeNull();
        expect( patchModalHidden?.hiddenIds ).toEqual([ modalBox.id ]);
        expect( patchModalHidden?.removals ).toEqual([]);
        expect( patchModalHidden?.upserts ).toEqual([]);

        expect( patchModalShown ).not.toBeNull();
        expect( patchModalShown?.shownIds ).toEqual([ modalBox.id ]);
        expect( patchModalShown?.upserts ).toEqual([]);
        expect( patchModalShown?.removals ).toEqual([]);

        expect( patchModalRemoved ).not.toBeNull();
        expect( patchModalRemoved?.removals ).toContain( modalBox.id );
        expect( patchModalRemoved?.removals ).toContain( headingBox.id );
        expect( patchModalRemoved?.removals ).toContain( saveBox.id );
    });

    it( 'compacts 90 frames of 60fps script-driven opacity mutations via CompactorWorkerClient into a single ReplayAnimationEvent (AE3)', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());

        document.body.innerHTML = `
            <div id="fade-card" style="left: 40px; top: 40px; width: 280px; height: 140px; opacity: 1; background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);">
                Animated Promo Card
            </div>
        `;

        const fadeCard = document.getElementById( 'fade-card' ) as HTMLElement;
        const recorder = new ReplayRecorder({
            root : document.body
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        const snap    = decodeReplayFrame( recorder.exportRecording()).events[ 0 ] as ReplaySnapshotEvent;
        const cardBox = snap.boxes.find(( b ) => b.text === 'Animated Promo Card' )!;

        // Act
        const totalFrames = 90;

        for( let frame = 1; frame <= totalFrames; frame++ )
        {
            vi.advanceTimersByTime( 16 );
            const nextOpacity = Number(( 1 - ( 0.9 * ( frame / totalFrames ))).toFixed( 4 ));
            fadeCard.style.opacity = String( nextOpacity );
            await flushMicrotasks( 2 );
        }

        const midFlightPatches = decodeReplayFrame( recorder.exportRecording()).events.filter(
            ( ev ): ev is ReplayPatchEvent =>
                ev.type === REPLAY_EVENT_TYPE.PATCH &&
                ( ev.upserts.some(( u ) => u.id === cardBox.id ) || ev.moves.some(( m ) => m.id === cardBox.id ))
        );

        vi.advanceTimersByTime( 220 );
        await flushMicrotasks();

        const recording        = recorder.stop();
        activeRecorder         = null;
        const decodedRecording = decodeReplayFrame( recording );

        const animationEvents = decodedRecording.events.filter(
            ( ev ): ev is ReplayAnimationEvent => ev.type === REPLAY_EVENT_TYPE.ANIMATION
        );
        const cardPatches = decodedRecording.events.filter(
            ( ev ): ev is ReplayPatchEvent =>
                ev.type === REPLAY_EVENT_TYPE.PATCH &&
                ( ev.upserts.some(( u ) => u.id === cardBox.id ) || ev.moves.some(( m ) => m.id === cardBox.id ))
        );

        const foldedEnd = foldEventsToState(
            decodedRecording.events[ 0 ] as ReplaySnapshotEvent,
            decodedRecording.events.slice( 1 ),
            decodedRecording.duration + 100
        );
        const foldedCard      = foldedEnd.boxes.get( cardBox.id );
        const foldedCardStyle = foldedCard
            ? resolveEffectiveStyleRecord( foldedCard.styleId, decodedRecording.styles )
            : undefined;

        // Assert
        expect( recording.v ).toBe( REPLAY_PROTOCOL_VERSION );
        expect( recording.fn ).toBeUndefined();
        expect( workerMock.instances ).toHaveLength( 1 );
        expect( midFlightPatches ).toHaveLength( 0 );
        expect( animationEvents ).toHaveLength( 1 );
        expect( cardPatches ).toHaveLength( 1 );
        expect( animationEvents[ 0 ]?.targetId ).toBe( cardBox.id );
        expect( animationEvents[ 0 ]?.duration ).toBeGreaterThanOrEqual( 1400 );
        expect( animationEvents[ 0 ]?.keyframes[ 0 ]?.opacity ).toBe( '1' );
        expect( Number( animationEvents[ 0 ]?.keyframes[ animationEvents[ 0 ]!.keyframes.length - 1 ]?.opacity )).toBeCloseTo( 0.1, 2 );

        const settledAnim   = animationEvents[ 0 ]!;
        const restingPatch  = cardPatches[ 0 ]!;
        const restingUpsert = restingPatch.upserts.find(( u ) => u.id === cardBox.id );
        expect( restingPatch.timestamp ).toBeGreaterThanOrEqual( settledAnim.timestamp + settledAnim.duration );
        expect( resolveEffectiveStyleRecord( restingUpsert!.styleId, decodedRecording.styles )?.opacity ).toBe( '0.1' );
        expect( foldedCard ).toBeDefined();
        expect( foldedCardStyle?.opacity ).toBe( '0.1' );
    });

    it( 'retains a 30s rolling ring-buffer across a 90s visit, pins low-priority R12 silently, and auto-flushes a rebased t=0 clip containing both R12 and R11 (clickCount: 4) 1000ms after burst (F2 / AE5)', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const transportSpies = createTransportSpies();
        cleanups.push(() => transportSpies.restore());

        document.body.innerHTML = `
            <button id="dead-apply-btn" style="left: 40px; top: 60px; width: 160px; height: 44px; background-color: rgb(37, 99, 235); color: rgb(255, 255, 255);">
                Apply Coupon
            </button>
            <div id="pricing-badge" style="left: 40px; top: 140px; width: 180px; height: 36px; background-color: rgb(254, 243, 199); color: rgb(146, 64, 14);">
                SAVE 20% TODAY
            </div>
        `;

        const deadBtn      = document.getElementById( 'dead-apply-btn' ) as HTMLButtonElement;
        const pricingBadge = document.getElementById( 'pricing-badge' ) as HTMLElement;

        const recorder = new ReplayRecorder({
            root         : document.body,
            endpoint     : 'https://replay.example.com/flaw-clips',
            ringBufferMs : 30000
        });
        activeRecorder = recorder;

        // Act
        recorder.start();
        await flushMicrotasks();

        for( let sec = 1; sec <= 75; sec++ )
        {
            vi.advanceTimersByTime( 1000 );
            window.dispatchEvent( new MouseEvent( 'mousemove', {
                bubbles : true,
                clientX : 80 + ( sec % 50 ),
                clientY : 90 + ( sec % 30 )
            }));
        }

        deadBtn.dispatchEvent( new MouseEvent( 'click', { bubbles : true, clientX : 90, clientY : 80 }));
        vi.advanceTimersByTime( 700 );
        await flushMicrotasks();
        const uploadsAfterR12 = transportSpies.fetchCalls.length;

        vi.advanceTimersByTime( 9300 );

        for( let clickIdx = 0; clickIdx < 4; clickIdx++ )
        {
            if( clickIdx > 0 )
            {
                vi.advanceTimersByTime( 120 );
            }

            pricingBadge.dispatchEvent( new MouseEvent( 'click', {
                bubbles : true,
                clientX : 100 + clickIdx,
                clientY : 155
            }));
        }

        const uploadsBeforeSettlement = transportSpies.fetchCalls.length;
        vi.advanceTimersByTime( 1000 );
        await flushMicrotasks();

        // Assert
        expect( uploadsAfterR12 ).toBe( 0 );
        expect( uploadsBeforeSettlement ).toBe( 0 );
        expect( transportSpies.fetchCalls ).toHaveLength( 1 );

        const wireFrame = await decompressReplayFrame( transportSpies.fetchCalls[ 0 ]!.bodyBytes! );
        expect( wireFrame.v ).toBe( REPLAY_PROTOCOL_VERSION );
        expect( wireFrame.fn ).toBe( 1 );

        const payload = decodeReplayFrame( wireFrame );
        expect( payload.frameNumber ).toBe( 1 );
        expect( payload.mode ).toBe( REPLAY_CAPTURE_MODE.RING_BUFFER );
        expect( payload.sessionOffsetMs ).toBeGreaterThanOrEqual( 55000 );
        expect( payload.duration ).toBeLessThanOrEqual( 30000 );
        expect( payload.events[ 0 ]?.type ).toBe( REPLAY_EVENT_TYPE.SNAPSHOT );
        expect( payload.events[ 0 ]?.timestamp ).toBe( 0 );

        const snapshotsInClip = payload.events.filter(( ev ) => ev.type === REPLAY_EVENT_TYPE.SNAPSHOT );
        expect( snapshotsInClip ).toHaveLength( 1 );

        const flawsInClip = payload.events.filter(
            ( ev ): ev is ReplayFlawEvent => ev.type === REPLAY_EVENT_TYPE.FLAW
        );
        expect( flawsInClip ).toHaveLength( 2 );

        const r12Pin = flawsInClip.find(( f ) => f.kind === REPLAY_FLAW_KIND.DEAD_CONTROL );
        const r11Pin = flawsInClip.find(( f ) => f.kind === REPLAY_FLAW_KIND.REPEATED_NON_CLICKABLE );
        expect( r12Pin?.priority ).toBe( REPLAY_FLAW_PRIORITY.LOW );
        expect( r11Pin?.priority ).toBe( REPLAY_FLAW_PRIORITY.HIGH );
        expect( r11Pin?.clickCount ).toBe( 4 );
    });

    it( 'streams the final rage-click count in continuous mode instead of the count at the moment the flaw first settled into a chunk', async () =>
    {
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());

        document.body.innerHTML = `
            <div id="rage-badge" style="background-color: rgb(254, 243, 199); color: rgb(146, 64, 14);">SAVE 20% TODAY</div>
        `;
        const badge = document.getElementById( 'rage-badge' ) as HTMLElement;
        mockElementLayout( badge, { left : 40, top : 140, width : 180, height : 36 });

        const flushed: ReplayRecording[] = [];
        const recorder = new ReplayRecorder({
            root              : document.body,
            mode              : REPLAY_CAPTURE_MODE.CONTINUOUS,
            chunkIntervalMs   : 1000,
            lookaheadWindowMs : 200,
            onFlush           : ( frame ) => { flushed.push( frame ) }
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        for( let i = 0; i < 10; i++ )
        {
            vi.advanceTimersByTime( 400 );
            badge.dispatchEvent( new MouseEvent( 'click', { bubbles : true, clientX : 100, clientY : 155 }));
            await flushMicrotasks();
        }

        vi.advanceTimersByTime( 4000 );
        await flushMicrotasks();

        const ctx   = createReplayDecodeContext();
        const flaws = flushed.flatMap(( f ) => ingestContiguousReplayFrame( f, ctx )).flatMap(( f ) => f.events )
            .filter(( ev ): ev is ReplayFlawEvent => ev.type === REPLAY_EVENT_TYPE.FLAW && ev.kind === REPLAY_FLAW_KIND.REPEATED_NON_CLICKABLE );

        expect( flaws ).toHaveLength( 1 );
        expect( flaws[ 0 ]!.clickCount ).toBe( 10 );

        recorder.stop();
        activeRecorder = null;
    });

    it( 'keeps raising a rage-click count after the 10s chunk hold expires', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const idleMock = installMockIdleCallback();
        cleanups.push(() => idleMock.restore());

        document.body.innerHTML = '<div id="rage-long" style="background-color: rgb(30, 41, 59);">Again</div>';
        const badge = document.getElementById( 'rage-long' ) as HTMLElement;
        mockElementLayout( badge, { left : 40, top : 140, width : 180, height : 36 });

        const flushed: ReplayRecording[] = [];
        const recorder = new ReplayRecorder({
            root              : document.body,
            mode              : REPLAY_CAPTURE_MODE.CONTINUOUS,
            chunkIntervalMs   : 1000,
            lookaheadWindowMs : 200,
            onFlush           : ( frame ) => { flushed.push( frame ) }
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        // Act
        for( let i = 0; i < 40; i++ )
        {
            vi.advanceTimersByTime( 400 );
            badge.dispatchEvent( new MouseEvent( 'click', { bubbles : true, clientX : 100, clientY : 155 }));
            await flushMicrotasks();
        }

        vi.advanceTimersByTime( 4000 );
        await flushMicrotasks();

        const ctx   = createReplayDecodeContext();
        const flaws = flushed.flatMap(( f ) => ingestContiguousReplayFrame( f, ctx )).flatMap(( f ) => f.events )
            .filter(( ev ): ev is ReplayFlawEvent => ev.type === REPLAY_EVENT_TYPE.FLAW && ev.kind === REPLAY_FLAW_KIND.REPEATED_NON_CLICKABLE );
        const peak  = flaws.reduce(( maxCount, ev ) => Math.max( maxCount, ev.clickCount ), 0 );

        // Assert
        expect( peak ).toBe( 40 );

        recorder.stop();
        activeRecorder = null;
    });

    it( 'synchronously drains unacknowledged worker batches and truncates an in-flight 4000ms CSS transition to 1500ms via sendBeacon on pagehide (F3 / AE6)', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'delayed' );
        cleanups.push(() => workerMock.restore());
        const transportSpies = createTransportSpies();
        cleanups.push(() => transportSpies.restore());

        document.body.innerHTML = `
            <div id="slide-drawer" style="left: 0px; top: 40px; width: 260px; height: 400px; transform: translateX(0px); background-color: rgb(15, 23, 42); color: rgb(255, 255, 255);">
                Sliding Drawer
            </div>
        `;

        const drawer   = document.getElementById( 'slide-drawer' ) as HTMLElement;
        const recorder = new ReplayRecorder({
            root     : document.body,
            mode     : REPLAY_CAPTURE_MODE.CONTINUOUS,
            endpoint : 'https://replay.example.com/unload'
        });
        activeRecorder = recorder;

        recorder.start();
        await flushMicrotasks();

        const snap      = decodeReplayFrame( recorder.exportRecording()).events[ 0 ] as ReplaySnapshotEvent;
        const drawerBox = snap.boxes.find(( b ) => b.text === 'Sliding Drawer' )!;

        // Act
        drawer.style.transition = 'transform 4000ms linear';
        drawer.style.transform  = 'translateX(400px)';
        drawer.dispatchEvent( new Event( 'transitionrun', { bubbles : true }));

        vi.advanceTimersByTime( 1500 );
        window.dispatchEvent( new Event( 'pagehide' ));

        // Assert
        expect( transportSpies.beaconCalls ).toHaveLength( 1 );
        const beaconCall = transportSpies.beaconCalls[ 0 ]!;
        expect( beaconCall.url ).toBe( 'https://replay.example.com/unload' );
        expect( beaconCall.mimeType.startsWith( 'text/plain' )).toBe( true );

        const rawUnloadedChunk = JSON.parse( beaconCall.bodyText ) as ReplayRecording;
        expect( rawUnloadedChunk.v ).toBe( REPLAY_PROTOCOL_VERSION );
        expect( rawUnloadedChunk.fn ).toBe( 1 );

        const unloadedChunk = decodeReplayFrame( rawUnloadedChunk );
        expect( unloadedChunk.frameNumber ).toBe( 1 );
        const truncatedAnim = unloadedChunk.events.find(
            ( ev ): ev is ReplayAnimationEvent => ev.type === REPLAY_EVENT_TYPE.ANIMATION
        );
        expect( truncatedAnim ).toBeDefined();
        expect( truncatedAnim?.targetId ).toBe( drawerBox.id );
        expect( truncatedAnim?.duration ).toBe( 1500 );
        expect( truncatedAnim?.truncated ).toBe( true );
        expect( truncatedAnim?.keyframes[ 0 ]?.transform ).toBe( 'translateX(0px)' );
        expect( truncatedAnim?.keyframes[ 1 ]?.transform ).toBe( 'translateX(150px)' );
    });

    it( 'flushes pre-hide continuous events once on visibilitychange hidden, resumes cleanly on visible without duplicates, and prevents transport error recursion', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const transportSpies = createTransportSpies({ fetchStatus : 500 });
        cleanups.push(() => transportSpies.restore());

        document.body.innerHTML = `
            <div id="status-card" style="left: 20px; top: 20px; width: 240px; height: 80px; background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);">
                Initial Status
            </div>
        `;

        const statusCard = document.getElementById( 'status-card' ) as HTMLElement;
        const recorder   = new ReplayRecorder({
            root                : document.body,
            mode                : REPLAY_CAPTURE_MODE.CONTINUOUS,
            endpoint            : 'https://replay.example.com/continuous',
            captureConsoleError : true,
            onTransportError    : ( err ) =>
            {
                console.error( 'Transport failed internally:', err );
            }
        });
        activeRecorder = recorder;

        recorder.start();
        await flushMicrotasks();

        // Act
        vi.advanceTimersByTime( 300 );
        statusCard.textContent = 'Pre-Hide Update';
        await flushMicrotasks();
        vi.advanceTimersByTime( 100 );

        setDocumentVisibility( 'hidden' );
        document.dispatchEvent( new Event( 'visibilitychange' ));
        await flushMicrotasks();

        setDocumentVisibility( 'visible' );
        document.dispatchEvent( new Event( 'visibilitychange' ));

        vi.advanceTimersByTime( 400 );
        const postReturnToast = document.createElement( 'div' );
        postReturnToast.id    = 'post-return-toast';
        postReturnToast.setAttribute(
            'style',
            'left: 20px; top: 140px; width: 240px; height: 50px; background-color: rgb(16, 185, 129); color: rgb(255, 255, 255);'
        );
        postReturnToast.textContent = 'Welcome Back';
        document.body.appendChild( postReturnToast );
        await flushMicrotasks();
        vi.advanceTimersByTime( 100 );

        const postReturnChunk = await recorder.flushChunk();
        await flushMicrotasks();

        // Assert
        expect( transportSpies.beaconCalls ).toHaveLength( 1 );
        const decodeCtx       = createReplayDecodeContext();
        const rawPreHideChunk = JSON.parse( transportSpies.beaconCalls[ 0 ]!.bodyText ) as ReplayRecording;
        expect( rawPreHideChunk.v ).toBe( REPLAY_PROTOCOL_VERSION );
        expect( rawPreHideChunk.fn ).toBe( 1 );

        const preHideChunk = decodeReplayFrame( rawPreHideChunk, decodeCtx );
        expect( preHideChunk.frameNumber ).toBe( 1 );
        expect(
            preHideChunk.events.some(
                ( ev ) => ev.type === REPLAY_EVENT_TYPE.PATCH && ev.upserts.some(( u ) => u.text === 'Pre-Hide Update' )
            )
        ).toBe( true );

        expect( postReturnChunk ).not.toBeNull();
        expect( postReturnChunk?.fn ).toBe( 2 );

        const decodedPostReturnChunk = decodeReplayFrame( postReturnChunk!, decodeCtx );
        expect( decodedPostReturnChunk.frameNumber ).toBe( 2 );
        expect(
            decodedPostReturnChunk.events.some(( ev ) => ev.type === REPLAY_EVENT_TYPE.SNAPSHOT )
        ).toBe( false );
        expect(
            decodedPostReturnChunk.events.some(
                ( ev ) => ev.type === REPLAY_EVENT_TYPE.PATCH && ev.upserts.some(( u ) => u.text === 'Pre-Hide Update' )
            )
        ).toBe( false );
        expect(
            decodedPostReturnChunk.events.some(
                ( ev ) => ev.type === REPLAY_EVENT_TYPE.PATCH && ev.upserts.some(( u ) => u.text === 'Welcome Back' )
            )
        ).toBe( true );

        expect( transportSpies.fetchCalls ).toHaveLength( 1 );
        expect( recorder.getStats().errorCount ).toBe( 0 );
    });

    it( 'restores console.error, terminates worker, revokes blob URLs, disconnects observers, and detaches listeners on stop()', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const originalConsoleError = console.error;
        const consoleSpy           = vi.fn();
        console.error              = consoleSpy;
        cleanups.push(() => { console.error = originalConsoleError });

        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const ioMock = installMockIntersectionObserver();
        cleanups.push(() => ioMock.restore());
        const transportSpies = createTransportSpies();
        cleanups.push(() => transportSpies.restore());

        document.body.innerHTML = `
            <button id="action-btn" style="left: 20px; top: 20px; width: 140px; height: 40px; background-color: rgb(37, 99, 235); color: rgb(255, 255, 255);">
                Save Draft
            </button>
        `;

        const actionBtn = document.getElementById( 'action-btn' ) as HTMLButtonElement;
        const recorder  = new ReplayRecorder({
            root                : document.body,
            endpoint            : 'https://replay.example.com/clips',
            ringBufferMs        : 30000,
            captureConsoleError : true
        });
        activeRecorder = recorder;

        // Act
        recorder.start();
        await flushMicrotasks();
        const consoleDuringRecord = console.error;

        const stoppedRecording = recorder.stop();
        activeRecorder         = null;
        const countAtStop      = decodeReplayFrame( stoppedRecording ).events.length;

        actionBtn.dispatchEvent( new MouseEvent( 'click', { bubbles : true, clientX : 40, clientY : 30 }));
        console.error( 'Post-stop console error should not be captured' );
        window.dispatchEvent( new ErrorEvent( 'error', { message : 'Post-stop uncaught error' }));
        actionBtn.textContent = 'Mutated After Stop';
        await flushMicrotasks();
        vi.advanceTimersByTime( 2000 );
        window.dispatchEvent( new Event( 'pagehide' ));

        // Assert
        expect( consoleDuringRecord ).not.toBe( consoleSpy );
        expect( recorder.isRecording ).toBe( false );
        expect( console.error ).toBe( consoleSpy );
        expect( workerMock.instances[ 0 ]?.terminated ).toBe( true );
        expect( workerMock.revokedBlobUrls ).toEqual( workerMock.createdBlobUrls );
        expect( ioMock.instances[ 0 ]?.disconnected ).toBe( true );
        expect( decodeReplayFrame( recorder.exportRecording()).events ).toHaveLength( countAtStop );
        expect( recorder.getStats().errorCount ).toBe( 0 );
        expect( transportSpies.fetchCalls ).toHaveLength( 0 );
        expect( transportSpies.beaconCalls ).toHaveLength( 0 );
    });

    it( 'evicts oldest dormant offscreen boxes when maxDormantBoxes is exceeded and flushes periodic continuous chunks via chunkIntervalMs', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const transportSpies = createTransportSpies();
        cleanups.push(() => transportSpies.restore());

        document.body.innerHTML = `
            <div id="row-a" style="background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);">Row A</div>
            <div id="row-b" style="background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);">Row B</div>
            <div id="row-c" style="background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);">Row C</div>
        `;

        const rowA = document.getElementById( 'row-a' ) as HTMLElement;
        const rowB = document.getElementById( 'row-b' ) as HTMLElement;
        const rowC = document.getElementById( 'row-c' ) as HTMLElement;

        mockElementLayout( rowA, { left : 20, top : 20, width : 300, height : 40 });
        mockElementLayout( rowB, { left : 20, top : 80, width : 300, height : 40 });
        mockElementLayout( rowC, { left : 20, top : 140, width : 300, height : 40 });

        const recorder = new ReplayRecorder({
            root             : document.body,
            mode             : REPLAY_CAPTURE_MODE.CONTINUOUS,
            endpoint         : 'https://replay.example.com/periodic',
            chunkIntervalMs  : 5000,
            viewportMarginPx : 20,
            maxDormantBoxes  : 2
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        const snap    = decodeReplayFrame( recorder.exportRecording()).events[ 0 ] as ReplaySnapshotEvent;
        const rowABox = snap.boxes.find(( b ) => b.text === 'Row A' )!;

        // Act
        mockElementLayout( rowA, { left : 20, top : -200, width : 300, height : 40 });
        const patch1 = recorder.flushDiff();

        mockElementLayout( rowB, { left : 20, top : -200, width : 300, height : 40 });
        const patch2 = recorder.flushDiff();

        mockElementLayout( rowC, { left : 20, top : -200, width : 300, height : 40 });
        const patch3 = recorder.flushDiff();

        vi.advanceTimersByTime( 5000 );
        await flushMicrotasks();

        // Assert
        expect( patch1 ).toBeNull();
        expect( patch2 ).toBeNull();
        expect( patch3 ).not.toBeNull();
        expect( patch3?.removals ).toEqual([ rowABox.id ]);
        expect( transportSpies.fetchCalls ).toHaveLength( 1 );
        expect( transportSpies.fetchCalls[ 0 ]?.url ).toBe( 'https://replay.example.com/periodic' );
    });

    it( 'finalizes completed CSS transitions on transitionend without duplicate patches and finalizes active motion trajectories before DOM removal', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());

        document.body.innerHTML = `
            <div id="toast-a" style="left: 20px; top: 20px; width: 240px; height: 60px; transform: translateX(0px); background-color: rgb(15, 23, 42); color: rgb(255, 255, 255);">
                Completed Toast
            </div>
            <div id="toast-b" style="left: 20px; top: 100px; width: 240px; height: 60px; opacity: 1; background-color: rgb(37, 99, 235); color: rgb(255, 255, 255);">
                Removed Mid-Fade
            </div>
        `;

        const toastA   = document.getElementById( 'toast-a' ) as HTMLElement;
        const toastB   = document.getElementById( 'toast-b' ) as HTMLElement;
        const recorder = new ReplayRecorder({ root : document.body });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        const snap      = decodeReplayFrame( recorder.exportRecording()).events[ 0 ] as ReplaySnapshotEvent;
        const toastABox = snap.boxes.find(( b ) => b.text === 'Completed Toast' )!;
        const toastBBox = snap.boxes.find(( b ) => b.text === 'Removed Mid-Fade' )!;

        // Act
        toastA.style.transition = 'transform 300ms ease-out';
        toastA.style.transform  = 'translateX(120px)';
        toastA.dispatchEvent( new Event( 'transitionrun', { bubbles : true }));

        vi.advanceTimersByTime( 300 );
        toastA.dispatchEvent( new Event( 'transitionend', { bubbles : true }));
        const postTransitionPatch = recorder.flushDiff();

        for( let frame = 1; frame <= 8; frame++ )
        {
            vi.advanceTimersByTime( 16 );
            toastB.style.opacity = String( Number(( 1 - ( frame * 0.1 )).toFixed( 2 )));
            await flushMicrotasks( 2 );
        }

        toastB.remove();
        await flushMicrotasks();
        const removalPatch = recorder.flushDiff();

        const events = decodeReplayFrame( recorder.exportRecording()).events;
        const animA  = events.find(
            ( ev ): ev is ReplayAnimationEvent => ev.type === REPLAY_EVENT_TYPE.ANIMATION && ev.targetId === toastABox.id
        );
        const animBIdx = events.findIndex(
            ( ev ) => ev.type === REPLAY_EVENT_TYPE.ANIMATION && ev.targetId === toastBBox.id
        );
        const removeBIdx = events.findIndex(
            ( ev ) => ev.type === REPLAY_EVENT_TYPE.PATCH && ev.removals.includes( toastBBox.id )
        );

        // Assert
        expect( animA ).toBeDefined();
        expect( animA?.truncated ).toBeUndefined();
        expect( animA?.duration ).toBe( 300 );
        expect( postTransitionPatch ).toBeNull();
        expect( removalPatch?.removals ).toContain( toastBBox.id );
        expect( animBIdx ).toBeGreaterThan( 0 );
        expect( removeBIdx ).toBeGreaterThan( animBIdx );
    });

    it( 'auto-flushes high-priority ring-buffer clip on window error and resets capture timeline on clear()', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const transportSpies = createTransportSpies();
        cleanups.push(() => transportSpies.restore());

        document.body.innerHTML = `
            <div id="checkout-panel" style="left: 20px; top: 20px; width: 320px; height: 140px; background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);">
                Checkout Summary
            </div>
        `;

        const recorder = new ReplayRecorder({
            root         : document.body,
            endpoint     : 'https://replay.example.com/errors',
            ringBufferMs : 30000
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        // Act
        vi.advanceTimersByTime( 250 );
        window.dispatchEvent( new ErrorEvent( 'error', {
            message  : 'Uncaught ReferenceError: paymentToken is not defined',
            filename : 'checkout.js',
            lineno   : 42
        }));

        vi.advanceTimersByTime( 1000 );
        await flushMicrotasks();

        const uploadsAfterError    = transportSpies.fetchCalls.length;
        const statsBeforeClear     = recorder.getStats();
        const sessionIdBeforeClear = recorder.sessionId;

        recorder.clear();
        const statsAfterClear     = recorder.getStats();
        const sessionIdAfterClear = recorder.sessionId;

        // Assert
        expect( uploadsAfterError ).toBe( 1 );
        expect( statsBeforeClear.errorCount ).toBe( 1 );
        expect( statsAfterClear.errorCount ).toBe( 0 );
        expect( statsAfterClear.eventCount ).toBe( 1 );
        expect( sessionIdAfterClear ).not.toBe( sessionIdBeforeClear );
    });

    it( 'resets observed elements across stop() and subsequent start() so existing DOM nodes are re-observed by IntersectionObserver', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const ioMock = installMockIntersectionObserver();
        cleanups.push(() => ioMock.restore());

        document.body.innerHTML = `
            <div id="panel-alpha" style="left: 20px; top: 20px; width: 280px; height: 100px; background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);">
                Alpha Section
            </div>
            <div id="panel-beta" style="left: 20px; top: 140px; width: 280px; height: 100px; background-color: rgb(37, 99, 235); color: rgb(255, 255, 255);">
                Beta Section
            </div>
        `;

        const recorder = new ReplayRecorder({ root : document.body });
        activeRecorder = recorder;

        // Act
        recorder.start();
        await flushMicrotasks();
        const firstObservedCount = ioMock.instances[ 0 ]?.observed.size ?? 0;

        recorder.stop();
        const firstDisconnected = ioMock.instances[ 0 ]?.disconnected ?? false;

        recorder.start();
        await flushMicrotasks();
        const secondObservedCount = ioMock.instances[ 1 ]?.observed.size ?? 0;

        // Assert
        expect( ioMock.instances ).toHaveLength( 2 );
        expect( firstObservedCount ).toBeGreaterThan( 0 );
        expect( firstDisconnected ).toBe( true );
        expect( secondObservedCount ).toBeGreaterThan( 0 );
        expect( secondObservedCount ).toBe( firstObservedCount );
    });

    it( 'isolates throwing onEvent and onError callbacks without recursive error capture and restores console.error via stop() try...finally', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const originalConsoleError = console.error;
        const consoleSpy           = vi.fn();
        console.error              = consoleSpy;
        cleanups.push(() => { console.error = originalConsoleError });

        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const ioMock = installMockIntersectionObserver();
        cleanups.push(() => ioMock.restore());

        document.body.innerHTML = `
            <button id="cb-btn" style="left: 20px; top: 20px; width: 160px; height: 40px; background-color: rgb(37, 99, 235); color: rgb(255, 255, 255);">
                Trigger Action
            </button>
        `;

        const cbBtn      = document.getElementById( 'cb-btn' ) as HTMLButtonElement;
        let onEventCalls = 0;
        let onErrorCalls = 0;

        const recorder = new ReplayRecorder({
            root                : document.body,
            captureConsoleError : true,
            onEvent             : () =>
            {
                onEventCalls += 1;
                console.error( 'console.error inside consumer onEvent' );
                throw new Error( 'consumer bug' );
            },
            onError : () =>
            {
                onErrorCalls += 1;
                console.error( 'console.error inside consumer onError' );
                throw new Error( 'consumer bug' );
            }
        });

        const crashingStopRecorder = new ReplayRecorder({
            root                : document.body,
            captureConsoleError : true
        });

        // Act
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();
        const consoleDuringFirstRecord = console.error;

        cbBtn.dispatchEvent( new MouseEvent( 'click', { bubbles : true, clientX : 40, clientY : 30 }));
        recorder.recordError( new Error( 'explicit checkout failure' ));
        const statsBeforeStop = recorder.getStats();

        vi.spyOn( CompactorWorkerClient.prototype, 'destroy' ).mockImplementationOnce(() =>
        {
            throw new Error( 'compactor destroy failure' );
        });
        const firstStoppedRecording = decodeReplayFrame( recorder.stop());
        const consoleAfterFirstStop = console.error;

        activeRecorder = crashingStopRecorder;
        crashingStopRecorder.start();
        await flushMicrotasks();

        vi.spyOn( CompactorWorkerClient.prototype, 'settleNow' ).mockImplementationOnce(() =>
        {
            throw new Error( 'compactor settle failure' );
        });

        let caughtStopError: unknown = null;

        try
        {
            crashingStopRecorder.stop();
        }
        catch( err )
        {
            caughtStopError = err;
        }

        activeRecorder = null;
        const consoleAfterCrashingStop = console.error;

        // Assert
        expect( consoleDuringFirstRecord ).not.toBe( consoleSpy );
        expect( onEventCalls ).toBeGreaterThanOrEqual( 3 );
        expect( onErrorCalls ).toBe( 1 );
        expect( statsBeforeStop.errorCount ).toBe( 1 );
        expect( firstStoppedRecording.events.filter(( ev ) => ev.type === REPLAY_EVENT_TYPE.CLICK )).toHaveLength( 1 );
        expect( firstStoppedRecording.events.filter(( ev ) => ev.type === REPLAY_EVENT_TYPE.ERROR )).toHaveLength( 1 );
        expect( recorder.isRecording ).toBe( false );
        expect( consoleAfterFirstStop ).toBe( consoleSpy );
        expect( caughtStopError ).toBeInstanceOf( Error );
        expect( crashingStopRecorder.isRecording ).toBe( false );
        expect( ioMock.instances[ 1 ]?.disconnected ).toBe( true );
        expect( consoleAfterCrashingStop ).toBe( consoleSpy );
    });

    it( 'keeps the trimmed head snapshot first when a long CSS loop reports its start-stamped ANIMATION after a maxDurationMs trim', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const idleMock = installMockIdleCallback();
        cleanups.push(() => idleMock.restore());

        document.body.innerHTML = `
            <div id="loop-spinner" style="background-color: rgb(37, 99, 235);">Loop Spinner</div>
            <button id="loop-btn" style="background-color: rgb(30, 41, 59);">Tick</button>
        `;
        const spinner = document.getElementById( 'loop-spinner' ) as HTMLElement;
        const btn     = document.getElementById( 'loop-btn' ) as HTMLElement;
        mockElementLayout( spinner, { left : 0, top : 0, width : 40, height : 40 });
        mockElementLayout( btn, { left : 0, top : 60, width : 80, height : 30 });
        Object.defineProperty( spinner, 'getAnimations', { configurable : true, value : undefined });

        let elapsedMs              = 0;
        const realGetComputedStyle = window.getComputedStyle.bind( window );
        vi.spyOn( window, 'getComputedStyle' ).mockImplementation(( el: Element, pseudo?: string | null ) =>
        {
            const base = realGetComputedStyle( el, pseudo );

            if( el !== spinner ){ return base }

            return new Proxy( base, {
                get( target, prop, receiver )
                {
                    if( prop === 'animationName' ){ return 'spin' }

                    if( prop === 'animationDuration' ){ return '0.96s' }

                    if( prop === 'animationIterationCount' ){ return 'infinite' }

                    if( prop === 'transform' ){ return `rotate(${Math.round((( elapsedMs % 960 ) / 960 ) * 360 )}deg)` }

                    const val = Reflect.get( target, prop, receiver );

                    return typeof val === 'function' ? val.bind( target ) : val;
                }
            });
        });

        const recorder = new ReplayRecorder({ root : document.body, mode : REPLAY_CAPTURE_MODE.CONTINUOUS, maxDurationMs : 1000 });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        // Act
        spinner.dispatchEvent( new Event( 'animationstart', { bubbles : true }));

        for( let step = 0; step < 80; step++ )
        {
            vi.advanceTimersByTime( 80 );
            elapsedMs += 80;
            idleMock.flushAll({ timeRemainingMs : 4 });
            await flushMicrotasks( 2 );

            if( step % 10 === 0 ){ btn.dispatchEvent( new MouseEvent( 'click', { bubbles : true, clientX : 10, clientY : 70 })) }
        }

        spinner.dispatchEvent( new Event( 'animationend', { bubbles : true }));
        vi.advanceTimersByTime( 80 );
        idleMock.flushAll({ timeRemainingMs : 4 });
        const decoded  = decodeReplayFrame( recorder.stop());
        activeRecorder = null;

        // Assert
        expect( decoded.events[ 0 ]?.type ).toBe( REPLAY_EVENT_TYPE.SNAPSHOT );
        expect( decoded.events.every(( ev ) => ev.timestamp >= decoded.events[ 0 ]!.timestamp )).toBe( true );
        expect( decoded.duration ).toBeLessThanOrEqual( 2500 );
    });

    it( 'treats maxDurationMs: 0 as unbounded across 3000ms without clamping to 1ms and prunes continuous events older than positive maxDurationMs into the leading snapshot', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());

        document.body.innerHTML = `
            <div id="timeline-card" style="left: 20px; top: 20px; width: 300px; height: 90px; background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);">
                Initial State
            </div>
            <button id="timeline-btn" style="left: 20px; top: 130px; width: 160px; height: 40px; background-color: rgb(37, 99, 235); color: rgb(255, 255, 255);">
                Ping Timeline
            </button>
        `;

        const timelineCard = document.getElementById( 'timeline-card' ) as HTMLElement;
        const timelineBtn  = document.getElementById( 'timeline-btn' ) as HTMLButtonElement;

        const unboundedContinuous = new ReplayRecorder({
            root          : document.body,
            maxDurationMs : 0
        });
        const unboundedRing = new ReplayRecorder({
            root          : document.body,
            mode          : REPLAY_CAPTURE_MODE.RING_BUFFER,
            maxDurationMs : 0
        });
        const boundedContinuous = new ReplayRecorder({
            root          : document.body,
            mode          : REPLAY_CAPTURE_MODE.CONTINUOUS,
            maxDurationMs : 1000
        });

        // Act
        activeRecorder = unboundedContinuous;
        unboundedContinuous.start();
        await flushMicrotasks();
        vi.advanceTimersByTime( 500 );
        timelineBtn.dispatchEvent( new MouseEvent( 'click', { bubbles : true, clientX : 50, clientY : 145 }));
        vi.advanceTimersByTime( 2500 );
        timelineBtn.dispatchEvent( new MouseEvent( 'click', { bubbles : true, clientX : 55, clientY : 145 }));
        const unboundedContinuousRec = decodeReplayFrame( unboundedContinuous.stop());

        activeRecorder = unboundedRing;
        unboundedRing.start();
        await flushMicrotasks();
        vi.advanceTimersByTime( 500 );
        timelineBtn.dispatchEvent( new MouseEvent( 'click', { bubbles : true, clientX : 50, clientY : 145 }));
        vi.advanceTimersByTime( 2500 );
        timelineBtn.dispatchEvent( new MouseEvent( 'click', { bubbles : true, clientX : 55, clientY : 145 }));
        const unboundedRingRec = decodeReplayFrame( unboundedRing.stop());

        activeRecorder = boundedContinuous;
        boundedContinuous.start();
        await flushMicrotasks();
        vi.advanceTimersByTime( 400 );
        timelineCard.textContent = 'Folded Early State';
        boundedContinuous.flushDiff();

        vi.advanceTimersByTime( 1200 );
        timelineBtn.dispatchEvent( new MouseEvent( 'click', { bubbles : true, clientX : 60, clientY : 145 }));
        vi.advanceTimersByTime( 600 );
        timelineBtn.dispatchEvent( new MouseEvent( 'click', { bubbles : true, clientX : 65, clientY : 145 }));
        const boundedContinuousRec = decodeReplayFrame( boundedContinuous.stop());
        activeRecorder             = null;

        // Assert
        expect( unboundedContinuousRec.duration ).toBe( 3000 );
        expect( unboundedContinuousRec.sessionOffsetMs ).toBe( 0 );
        expect( unboundedContinuousRec.events.filter(( ev ) => ev.type === REPLAY_EVENT_TYPE.CLICK )).toHaveLength( 2 );

        expect( unboundedRingRec.duration ).toBe( 3000 );
        expect( unboundedRingRec.events.filter(( ev ) => ev.type === REPLAY_EVENT_TYPE.CLICK )).toHaveLength( 2 );

        expect( boundedContinuousRec.duration ).toBeLessThanOrEqual( 1000 );
        expect( boundedContinuousRec.sessionOffsetMs ).toBeGreaterThanOrEqual( 1200 );

        const boundedFirstEvent = boundedContinuousRec.events[ 0 ];
        expect( boundedFirstEvent?.type ).toBe( REPLAY_EVENT_TYPE.SNAPSHOT );
        expect( boundedFirstEvent?.timestamp ).toBe( 0 );

        const boundedSnap = boundedFirstEvent as ReplaySnapshotEvent;
        expect( boundedSnap.boxes.find(( b ) => b.w === 300 && b.h === 90 )?.text ).toBe( 'Folded Early State' );
        expect( boundedContinuousRec.events.some(( ev ) => ev.type === REPLAY_EVENT_TYPE.PATCH )).toBe( false );
        expect( boundedContinuousRec.events.filter(( ev ) => ev.type === REPLAY_EVENT_TYPE.CLICK )).toHaveLength( 2 );
    });

    it( 'slices an in-flight 2000ms CSS transition across continuous chunk boundaries with a t=0 leading snapshot and resets compactor state on clear()', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const transportSpies = createTransportSpies();
        cleanups.push(() => transportSpies.restore());

        document.body.innerHTML = `
            <div id="chunk-slider" style="left: 20px; top: 40px; width: 200px; height: 60px; transform: translateX(0px); background-color: rgb(37, 99, 235); color: rgb(255, 255, 255);">
                Sliding Track
            </div>
        `;

        const slider   = document.getElementById( 'chunk-slider' ) as HTMLElement;
        const recorder = new ReplayRecorder({
            root     : document.body,
            mode     : REPLAY_CAPTURE_MODE.CONTINUOUS,
            endpoint : 'https://replay.example.com/chunks'
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        // Act
        slider.style.transition = 'transform 2000ms linear';
        slider.style.transform  = 'translateX(200px)';
        slider.dispatchEvent( new Event( 'transitionrun', { bubbles : true }));

        vi.advanceTimersByTime( 800 );
        const chunk0 = await recorder.flushChunk();
        recorder.takeSnapshot();

        vi.advanceTimersByTime( 1200 );
        slider.dispatchEvent( new Event( 'transitionend', { bubbles : true }));
        const chunk1 = await recorder.flushChunk();

        slider.style.transform = 'translateX(40px)';
        slider.dispatchEvent( new Event( 'transitionrun', { bubbles : true }));
        vi.advanceTimersByTime( 300 );

        recorder.clear();
        const statsAfterClear = recorder.getStats();

        vi.advanceTimersByTime( 2500 );
        await flushMicrotasks();
        const rawPostClearRecording = recorder.exportRecording();
        const postClearRecording    = decodeReplayFrame( rawPostClearRecording );

        // Assert
        expect( chunk0 ).not.toBeNull();
        expect( chunk0?.fn ).toBe( 1 );
        expect( chunk1 ).not.toBeNull();
        expect( chunk1?.fn ).toBe( 2 );

        const decodeCtx     = createReplayDecodeContext();
        const decodedChunk0 = decodeReplayFrame( chunk0!, decodeCtx );
        const decodedChunk1 = decodeReplayFrame( chunk1!, decodeCtx );

        expect( decodedChunk0.frameNumber ).toBe( 1 );
        expect( decodedChunk0.events[ 0 ]?.type ).toBe( REPLAY_EVENT_TYPE.SNAPSHOT );
        expect( decodedChunk0.events[ 0 ]?.timestamp ).toBe( 0 );

        expect( decodedChunk1.frameNumber ).toBe( 2 );
        expect( decodedChunk1.sessionOffsetMs ).toBe( 800 );
        expect( decodedChunk1.events[ 0 ]?.type ).toBe( REPLAY_EVENT_TYPE.SNAPSHOT );
        expect( decodedChunk1.events[ 0 ]?.timestamp ).toBe( 0 );
        expect( decodedChunk1.events.every(( ev ) => ev.timestamp >= 0 )).toBe( true );

        const continuationAnim = decodedChunk1.events.find(
            ( ev ): ev is ReplayAnimationEvent => ev.type === REPLAY_EVENT_TYPE.ANIMATION
        );
        expect( continuationAnim ).toBeDefined();
        expect( continuationAnim?.timestamp ).toBe( 0 );
        expect( continuationAnim?.duration ).toBe( 1200 );
        expect( continuationAnim?.keyframes[ 0 ]?.transform ).toBe( 'translateX(80px)' );
        expect( continuationAnim?.keyframes[ continuationAnim.keyframes.length - 1 ]?.transform ).toBe( 'translateX(200px)' );

        expect( statsAfterClear.eventCount ).toBe( 1 );
        expect( rawPostClearRecording.fn ).toBeUndefined();
        expect( postClearRecording.events ).toHaveLength( 1 );
        expect( postClearRecording.events[ 0 ]?.type ).toBe( REPLAY_EVENT_TYPE.SNAPSHOT );
    });

    it( 'subtracts retained parent border widths from CSS transition target coordinates and redacts resting bgImage on masked elements', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());

        document.body.innerHTML = `
            <div id="bordered-parent" style="border: 6px solid rgb(15, 23, 42); border-left-width: 6px; border-top-width: 6px; background-color: rgb(248, 250, 252);">
                <div id="nested-mover" style="background-color: rgb(37, 99, 235); color: rgb(255, 255, 255);">
                    Nested Pill
                </div>
            </div>
            <div id="masked-avatar" data-replay-mask style="opacity: 1; background-color: rgb(30, 41, 59); background-image: url(&quot;https://secret.example/avatar.png&quot;);"></div>
        `;

        const borderedParent = document.getElementById( 'bordered-parent' ) as HTMLElement;
        const nestedMover    = document.getElementById( 'nested-mover' ) as HTMLElement;
        const maskedAvatar   = document.getElementById( 'masked-avatar' ) as HTMLElement;

        mockElementLayout( borderedParent, { left : 100, top : 50, width : 400, height : 300 });
        mockElementLayout( nestedMover, { left : 126, top : 86, width : 120, height : 36 });
        mockElementLayout( maskedAvatar, { left : 100, top : 380, width : 64, height : 64 });

        const recorder = new ReplayRecorder({ root : document.body });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        const initialSnap = decodeReplayFrame( recorder.exportRecording()).events[ 0 ] as ReplaySnapshotEvent;
        const moverBox    = initialSnap.boxes.find(( b ) => b.text === 'Nested Pill' )!;
        const avatarBox   = initialSnap.boxes.find(( b ) => b.w === 64 && b.h === 64 )!;

        // Act
        mockElementLayout( nestedMover, { left : 206, top : 126, width : 120, height : 36 });
        nestedMover.style.transition = 'left 300ms linear, top 300ms linear';
        nestedMover.dispatchEvent( new Event( 'transitionrun', { bubbles : true }));

        maskedAvatar.style.transition = 'opacity 250ms linear';
        maskedAvatar.style.opacity    = '0.4';
        maskedAvatar.dispatchEvent( new Event( 'transitionrun', { bubbles : true }));

        vi.advanceTimersByTime( 250 );
        maskedAvatar.dispatchEvent( new Event( 'transitionend', { bubbles : true }));

        vi.advanceTimersByTime( 50 );
        nestedMover.dispatchEvent( new Event( 'transitionend', { bubbles : true }));

        const recording = decodeReplayFrame( recorder.stop());
        activeRecorder  = null;

        // Assert
        expect( moverBox.x ).toBe( 20 );
        expect( moverBox.y ).toBe( 30 );

        const moverAnim = recording.events.find(
            ( ev ): ev is ReplayAnimationEvent => ev.type === REPLAY_EVENT_TYPE.ANIMATION && ev.targetId === moverBox.id
        );
        expect( moverAnim ).toBeDefined();
        expect( moverAnim?.keyframes[ 0 ]?.x ).toBe( 20 );
        expect( moverAnim?.keyframes[ 0 ]?.y ).toBe( 30 );
        expect( moverAnim?.keyframes[ moverAnim.keyframes.length - 1 ]?.x ).toBe( 100 );
        expect( moverAnim?.keyframes[ moverAnim.keyframes.length - 1 ]?.y ).toBe( 70 );

        const avatarPatch = recording.events.find(
            ( ev ): ev is ReplayPatchEvent =>
                ev.type === REPLAY_EVENT_TYPE.PATCH && ev.upserts.some(( u ) => u.id === avatarBox.id )
        );
        expect( avatarPatch ).toBeDefined();
        expect( JSON.stringify( recording.styles )).not.toContain( 'secret.example' );
    });

    it( 'preserves dormant off-screen boxes across mid-session keyframes with zero re-entry upserts, exempts passive scroll hydration from adaptive keyframe churn, and suppresses stationary-cursor scroll hover', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());

        Object.defineProperty( window, 'innerWidth', { value : 800, configurable : true });
        Object.defineProperty( window, 'innerHeight', { value : 400, configurable : true });
        Object.defineProperty( window, 'scrollX', { value : 0, configurable : true });
        Object.defineProperty( window, 'scrollY', { value : 0, configurable : true });

        document.body.innerHTML = `
            <div id="hero-top" style="background-color: rgb(17, 24, 39); color: rgb(248, 250, 252); border: 1px solid rgb(30, 41, 59);">
                Top Hero Banner
            </div>
            <div id="feed-row-1" style="background-color: rgb(17, 24, 39); color: rgb(248, 250, 252); border: 1px solid rgb(30, 41, 59);">
                Feed Row 1
            </div>
            <div id="feed-row-2" style="background-color: rgb(17, 24, 39); color: rgb(248, 250, 252); border: 1px solid rgb(30, 41, 59);">
                Feed Row 2
            </div>
            <div id="feed-row-3" style="background-color: rgb(17, 24, 39); color: rgb(248, 250, 252); border: 1px solid rgb(30, 41, 59);">
                Feed Row 3
            </div>
        `;

        const heroTop  = document.getElementById( 'hero-top' ) as HTMLElement;
        const feedRow1 = document.getElementById( 'feed-row-1' ) as HTMLElement;
        const feedRow2 = document.getElementById( 'feed-row-2' ) as HTMLElement;
        const feedRow3 = document.getElementById( 'feed-row-3' ) as HTMLElement;

        mockElementLayout( heroTop, { left : 20, top : 20, width : 600, height : 100 });
        mockElementLayout( feedRow1, { left : 20, top : 900, width : 600, height : 60 });
        mockElementLayout( feedRow2, { left : 20, top : 980, width : 600, height : 60 });
        mockElementLayout( feedRow3, { left : 20, top : 1060, width : 600, height : 60 });

        const recorder = new ReplayRecorder({
            root             : document.body,
            viewportMarginPx : 20
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        const initialSnap = decodeReplayFrame( recorder.exportRecording()).events[ 0 ] as ReplaySnapshotEvent;
        const heroBoxId   = initialSnap.boxes.find(( b ) => b.text === 'Top Hero Banner' )!.id;

        // Act
        window.dispatchEvent( new MouseEvent( 'mousemove', { bubbles : true, clientX : 120, clientY : 80 }));
        vi.advanceTimersByTime( 5200 );

        Object.defineProperty( window, 'scrollY', { value : 860, configurable : true });
        mockElementLayout( heroTop, { left : 20, top : -840, width : 600, height : 100 });
        mockElementLayout( feedRow1, { left : 20, top : 40, width : 600, height : 60 });
        mockElementLayout( feedRow2, { left : 20, top : 120, width : 600, height : 60 });
        mockElementLayout( feedRow3, { left : 20, top : 200, width : 600, height : 60 });

        window.dispatchEvent( new Event( 'scroll' ));
        vi.advanceTimersByTime( 40 );

        // Stationary pointer hover right after scroll (same clientX/clientY = 120, 80) -> suppressed
        feedRow1.dispatchEvent( new MouseEvent( 'mouseover', { bubbles : true, clientX : 120, clientY : 80 }));
        feedRow1.dispatchEvent( new MouseEvent( 'mouseout', { bubbles : true, clientX : 120, clientY : 80 }));

        const scrollHydrationPatch        = recorder.flushDiff();
        const snapshotsAfterPassiveScroll = decodeReplayFrame( recorder.exportRecording()).events.filter(
            ( ev ) => ev.type === REPLAY_EVENT_TYPE.SNAPSHOT
        ).length;
        const hoversWhileStationary = decodeReplayFrame( recorder.exportRecording()).events.filter(
            ( ev ) => ev.type === REPLAY_EVENT_TYPE.HOVER
        ).length;

        // Real pointer movement re-enables hover capture immediately
        window.dispatchEvent( new MouseEvent( 'mousemove', { bubbles : true, clientX : 145, clientY : 135 }));
        feedRow2.dispatchEvent( new MouseEvent( 'mouseover', { bubbles : true, clientX : 145, clientY : 135 }));

        // Mid-session keyframe while heroTop is dormant off-screen
        const midSnap = recorder.takeSnapshot();

        // Scroll back to top: heroTop must NOT emit a duplicate upsert
        vi.advanceTimersByTime( 250 );
        Object.defineProperty( window, 'scrollY', { value : 0, configurable : true });
        mockElementLayout( heroTop, { left : 20, top : 20, width : 600, height : 100 });
        mockElementLayout( feedRow1, { left : 20, top : 900, width : 600, height : 60 });
        mockElementLayout( feedRow2, { left : 20, top : 980, width : 600, height : 60 });
        mockElementLayout( feedRow3, { left : 20, top : 1060, width : 600, height : 60 });
        window.dispatchEvent( new Event( 'scroll' ));
        const scrollBackPatch = recorder.flushDiff();

        // Remove an off-screen dormant node and take another keyframe -> recorded in snapshot.removals
        const feedRow3Id = scrollHydrationPatch!.upserts.find(( b ) => b.text === 'Feed Row 3' )!.id;
        feedRow3.remove();
        await flushMicrotasks();
        const postRemoveSnap = recorder.takeSnapshot();

        const finalRecording        = recorder.stop();
        activeRecorder              = null;
        const decodedFinalRecording = decodeReplayFrame( finalRecording );
        const foldedFinal           = foldEventsToState( null, decodedFinalRecording.events, Number.POSITIVE_INFINITY );

        // Assert
        expect( scrollHydrationPatch?.upserts.map(( b ) => b.text )).toEqual([
            'Feed Row 1',
            'Feed Row 2',
            'Feed Row 3'
        ]);
        expect( snapshotsAfterPassiveScroll ).toBe( 1 );
        expect( hoversWhileStationary ).toBe( 0 );
        expect(
            decodedFinalRecording.events.filter(( ev ): ev is ReplayHoverEvent => ev.type === REPLAY_EVENT_TYPE.HOVER )
        ).toHaveLength( 1 );

        expect( midSnap.preserveDormant ).toBe( true );
        expect( midSnap.boxes.some(( b ) => b.id === heroBoxId )).toBe( false );
        expect( scrollBackPatch ).toBeNull();
        expect( postRemoveSnap.removals ).toContain( feedRow3Id );
        expect( foldedFinal.boxes.has( heroBoxId )).toBe( true );
        expect( foldedFinal.boxes.has( feedRow3Id )).toBe( false );
    });

    it( 'should reset AdaptiveKeyframer cooldown when an adaptive keyframe snapshot is emitted instead of storming', () =>
    {
        // Arrange
        vi.useFakeTimers();
        vi.setSystemTime( new Date( '2026-10-30T14:00:00.000Z' ));

        document.body.innerHTML = `
            <div id="kf-a" style="width:120px;height:40px;background:rgb(17, 24, 39);">A0</div>
            <div id="kf-b" style="width:120px;height:40px;background:rgb(17, 24, 39);">B0</div>
            <div id="kf-c" style="width:120px;height:40px;background:rgb(17, 24, 39);">C0</div>
        `;

        const boxA = document.getElementById( 'kf-a' ) as HTMLElement;
        const boxB = document.getElementById( 'kf-b' ) as HTMLElement;
        const boxC = document.getElementById( 'kf-c' ) as HTMLElement;

        mockElementLayout( boxA, { left : 20, top : 20, width : 120, height : 40 });
        mockElementLayout( boxB, { left : 20, top : 70, width : 120, height : 40 });
        mockElementLayout( boxC, { left : 20, top : 120, width : 120, height : 40 });

        const recorder = new ReplayRecorder({
            root : document.body,
            keyframeBudget :
            {
                maxBoxDeltas  : 2,
                minCooldownMs : 5000
            }
        });
        activeRecorder = recorder;
        recorder.start();

        // Act
        vi.advanceTimersByTime( 5200 );
        boxA.textContent = 'A1';
        boxB.textContent = 'B1';
        recorder.flushDiff();

        // Subsequent mutations within the 5000ms cooldown window must NOT trigger runaway snapshots
        vi.advanceTimersByTime( 100 );
        boxC.textContent = 'C1';
        recorder.flushDiff();

        vi.advanceTimersByTime( 100 );
        boxA.textContent = 'A2';
        recorder.flushDiff();

        const recording = decodeReplayFrame( recorder.stop());
        activeRecorder  = null;
        const snapshots = recording.events.filter(( ev ) => ev.type === REPLAY_EVENT_TYPE.SNAPSHOT );

        // Assert
        expect( snapshots ).toHaveLength( 2 );
    });

    it( 'should ignore stationary-pointer CSS hover transitions and mid-transition styles during scroll while capturing real DOM mutations', () =>
    {
        // Arrange
        vi.useFakeTimers();
        vi.setSystemTime( new Date( '2026-10-30T14:05:00.000Z' ));

        Object.defineProperty( window, 'innerWidth', { value : 1024, configurable : true });
        Object.defineProperty( window, 'innerHeight', { value : 768, configurable : true });
        Object.defineProperty( window, 'scrollY', { value : 0, configurable : true });

        document.body.innerHTML = `
            <div id="hover-card" style="width:400px;height:80px;background:rgb(17, 24, 39);border:1px solid rgb(30, 41, 59);transition:transform 180ms ease, box-shadow 180ms ease;">
                Feed Card
            </div>
            <div id="mutated-card" style="width:400px;height:80px;background:rgb(17, 24, 39);">
                Live Alert
            </div>
        `;

        const hoverCard   = document.getElementById( 'hover-card' ) as HTMLElement;
        const mutatedCard = document.getElementById( 'mutated-card' ) as HTMLElement;

        mockElementLayout( hoverCard, { left : 20, top : 300, width : 400, height : 80 });
        mockElementLayout( mutatedCard, { left : 20, top : 420, width : 400, height : 80 });

        const recorder = new ReplayRecorder({ root : document.body });
        activeRecorder = recorder;
        recorder.start();

        const baselineStyleCount = Object.keys( decodeReplayFrame( recorder.exportRecording()).styles ).length;
        window.dispatchEvent( new MouseEvent( 'mousemove', { bubbles : true, clientX : 180, clientY : 240 }));

        // Act
        vi.advanceTimersByTime( 60 );
        Object.defineProperty( window, 'scrollY', { value : 120, configurable : true });
        mockElementLayout( hoverCard, { left : 20, top : 180, width : 400, height : 80 });
        mockElementLayout( mutatedCard, { left : 20, top : 300, width : 400, height : 80 });
        window.dispatchEvent( new Event( 'scroll' ));

        // Simulate native browser CSS :hover + mid-transition computed values under stationary cursor (180, 240)
        const realGetComputedStyle = window.getComputedStyle.bind( window );
        let simulateMidHover       = true;
        vi.spyOn( window, 'getComputedStyle' ).mockImplementation(( el: Element, pseudo?: string | null ) =>
        {
            const base = realGetComputedStyle( el, pseudo );

            if( el === hoverCard && simulateMidHover )
            {
                return new Proxy( base, {
                    get( target, prop, receiver )
                    {
                        if( prop === 'transform' ){ return 'matrix(1, 0, 0, 1, 0, -2.7418)' }

                        if( prop === 'boxShadow' ){ return 'rgba(56, 189, 248, 0.14) 0px 4.128px 9.441px 0px' }

                        if( prop === 'borderTopColor' || prop === 'borderRightColor' || prop === 'borderBottomColor' || prop === 'borderLeftColor' )
                        {
                            return 'rgb(41, 118, 192)';
                        }

                        const val = Reflect.get( target, prop, receiver );

                        return typeof val === 'function' ? val.bind( target ) : val;
                    }
                });
            }

            return base;
        });

        hoverCard.dispatchEvent( new Event( 'transitionrun', { bubbles : true }));
        hoverCard.dispatchEvent( new Event( 'transitionstart', { bubbles : true }));

        // Delayed post-scroll mouseover at the exact same stationary coordinates (even > 200ms after scroll)
        vi.advanceTimersByTime( 260 );
        hoverCard.dispatchEvent( new MouseEvent( 'mouseover', { bubbles : true, clientX : 180, clientY : 240 }));

        const scrollHoverPatch = recorder.flushDiff();
        hoverCard.dispatchEvent( new Event( 'transitionend', { bubbles : true }));
        simulateMidHover = false;

        const stylesAfterHoverScroll = Object.keys( decodeReplayFrame( recorder.exportRecording()).styles ).length;

        // Genuine DOM mutation during scroll MUST still be captured immediately
        mutatedCard.style.backgroundColor = 'rgb(220, 38, 38)';
        mutatedCard.textContent           = 'Live Alert Triggered';
        const mutationPatch               = recorder.flushDiff();

        const finalRecording = decodeReplayFrame( recorder.stop());
        activeRecorder       = null;

        // Assert
        expect( scrollHoverPatch ).toBeNull();
        expect( stylesAfterHoverScroll ).toBe( baselineStyleCount );
        expect(
            finalRecording.events.filter(( ev ) => ev.type === REPLAY_EVENT_TYPE.ANIMATION )
        ).toHaveLength( 0 );
        // Scroll suppression expires after 200ms even though the pointer never moved, so the late mouseover is a genuine hover
        expect(
            finalRecording.events.filter(( ev ) => ev.type === REPLAY_EVENT_TYPE.HOVER )
        ).toHaveLength( 1 );
        expect( mutationPatch?.upserts.map(( b ) => b.text )).toEqual([ 'Live Alert Triggered' ]);
    });

    it( 'records a transition started by a fresh style write during scroll (a click amid momentum scroll) even after the write was already scanned', () =>
    {
        // Arrange
        vi.useFakeTimers();
        vi.setSystemTime( new Date( '2026-10-30T14:06:00.000Z' ));

        Object.defineProperty( window, 'innerWidth', { value : 1024, configurable : true });
        Object.defineProperty( window, 'innerHeight', { value : 768, configurable : true });
        Object.defineProperty( window, 'scrollY', { value : 0, configurable : true });

        document.body.innerHTML = `
            <div id="pulse-count" style="width:80px;height:40px;background:rgb(17, 24, 39);color:rgb(255, 255, 255);transition:transform 180ms ease;">1</div>
        `;
        const pulse = document.getElementById( 'pulse-count' ) as HTMLElement;
        mockElementLayout( pulse, { left : 20, top : 300, width : 80, height : 40 });

        const recorder = new ReplayRecorder({ root : document.body });
        activeRecorder = recorder;
        recorder.start();
        window.dispatchEvent( new MouseEvent( 'mousemove', { bubbles : true, clientX : 60, clientY : 320 }));

        vi.advanceTimersByTime( 60 );
        Object.defineProperty( window, 'scrollY', { value : 120, configurable : true });
        mockElementLayout( pulse, { left : 20, top : 180, width : 80, height : 40 });
        window.dispatchEvent( new Event( 'scroll' ));

        // Act: the click handler writes the pulse style; the micro checkpoint scans it before the transition event arrives
        vi.advanceTimersByTime( 20 );
        pulse.style.transform = 'scale(1.14)';
        pulse.textContent     = '2';
        recorder.flushDiff();

        const realGetComputedStyle = window.getComputedStyle.bind( window );
        vi.spyOn( window, 'getComputedStyle' ).mockImplementation(( el: Element, pseudo?: string | null ) =>
        {
            const base = realGetComputedStyle( el, pseudo );

            return el !== pulse ? base : new Proxy( base, {
                get( target, prop, receiver )
                {
                    if( prop === 'transform' ){ return 'matrix(1.02, 0, 0, 1.02, 0, 0)' }

                    const val = Reflect.get( target, prop, receiver );

                    return typeof val === 'function' ? val.bind( target ) : val;
                }
            });
        });

        vi.advanceTimersByTime( 16 );
        pulse.dispatchEvent( new Event( 'transitionrun', { bubbles : true }));
        vi.advanceTimersByTime( 180 );
        pulse.dispatchEvent( new Event( 'transitionend', { bubbles : true }));
        vi.advanceTimersByTime( 60 );

        const finalRecording = decodeReplayFrame( recorder.stop());
        activeRecorder       = null;

        // Assert
        expect( finalRecording.events.some(( ev ) => ev.type === REPLAY_EVENT_TYPE.ANIMATION )).toBe( true );
    });

    it( 'should keep ancestor bubbled styles invariant when a container partially scrolls across the viewport edge', () =>
    {
        // Arrange
        vi.useFakeTimers();
        vi.setSystemTime( new Date( '2026-10-30T14:10:00.000Z' ));

        Object.defineProperty( window, 'innerWidth', { value : 1024, configurable : true });
        Object.defineProperty( window, 'innerHeight', { value : 500, configurable : true });
        Object.defineProperty( window, 'scrollY', { value : 0, configurable : true });

        document.body.innerHTML = `
            <div id="straddle-card" style="background:rgb(17, 24, 39);border:1px solid rgb(30, 41, 59);padding:16px;">
                <h3 id="sc-h3" style="font-size:18px;font-weight:700;color:rgb(248, 250, 252);">Title</h3>
                <p id="sc-p" style="font-size:14px;font-weight:400;color:rgb(148, 163, 184);">Subtitle</p>
                <span id="sc-b1" style="font-size:13px;font-weight:600;color:rgb(248, 250, 252);">Btn 1</span>
                <span id="sc-b2" style="font-size:13px;font-weight:600;color:rgb(248, 250, 252);">Btn 2</span>
                <span id="sc-i1" style="font-size:13px;font-weight:400;color:rgb(203, 213, 225);">Row 1</span>
            </div>
        `;

        const card = document.getElementById( 'straddle-card' ) as HTMLElement;
        const h3   = document.getElementById( 'sc-h3' ) as HTMLElement;
        const p    = document.getElementById( 'sc-p' ) as HTMLElement;
        const b1   = document.getElementById( 'sc-b1' ) as HTMLElement;
        const b2   = document.getElementById( 'sc-b2' ) as HTMLElement;
        const i1   = document.getElementById( 'sc-i1' ) as HTMLElement;

        const applyCardScroll = ( scrollY: number ): void =>
        {
            Object.defineProperty( window, 'scrollY', { value : scrollY, configurable : true });
            mockElementLayout( card, { left : 20, top : 40 - scrollY, width : 500, height : 260 });
            mockElementLayout( h3, { left : 36, top : 56 - scrollY, width : 400, height : 28 });
            mockElementLayout( p, { left : 36, top : 92 - scrollY, width : 400, height : 24 });
            mockElementLayout( b1, { left : 36, top : 140 - scrollY, width : 120, height : 28 });
            mockElementLayout( b2, { left : 170, top : 140 - scrollY, width : 120, height : 28 });
            mockElementLayout( i1, { left : 36, top : 210 - scrollY, width : 400, height : 28 });
        };

        applyCardScroll( 0 );

        const recorder = new ReplayRecorder({
            root             : document.body,
            viewportMarginPx : 10
        });
        activeRecorder = recorder;
        recorder.start();

        // Act: Scroll so h3 and p exit top margin leaving {b1, b2, i1} (2/3 fontWeight 600 vs 2/5 initially!)
        vi.advanceTimersByTime( 60 );
        applyCardScroll( 130 );
        window.dispatchEvent( new Event( 'scroll' ));
        const partialScrollPatch = recorder.flushDiff();

        // Scroll back to 0 so all 6 children are visible again
        vi.advanceTimersByTime( 60 );
        applyCardScroll( 0 );
        window.dispatchEvent( new Event( 'scroll' ));
        const fullRestorePatch = recorder.flushDiff();

        recorder.stop();
        activeRecorder = null;

        // Assert
        expect( partialScrollPatch ).toBeNull();
        expect( fullRestorePatch ).toBeNull();
    });

    it( 'should emit zero incremental patches during pure scroll when IntersectionObserver sees only hydrated nodes, and hydrate unhydrated or offscreen-mutated nodes when they intersect', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const ioMock = installMockIntersectionObserver();
        cleanups.push(() => ioMock.restore());

        Object.defineProperty( window, 'innerWidth', { value : 1024, configurable : true });
        Object.defineProperty( window, 'innerHeight', { value : 768, configurable : true });
        Object.defineProperty( window, 'scrollX', { value : 0, configurable : true, writable : true });
        Object.defineProperty( window, 'scrollY', { value : 0, configurable : true, writable : true });

        document.body.innerHTML = `
            <div id="top-wrapper">
                <div id="top-card" style="background-color: rgb(30, 41, 59); color: rgb(248, 250, 252);">
                    Top Hydrated Card
                </div>
            </div>
            <div id="below-fold-wrapper">
                <div id="below-fold-card" style="background-color: rgb(37, 99, 235); color: rgb(255, 255, 255);">
                    Lazy Offscreen Card
                </div>
            </div>
        `;

        const topWrapper       = document.getElementById( 'top-wrapper' ) as HTMLElement;
        const topCard          = document.getElementById( 'top-card' ) as HTMLElement;
        const belowFoldWrapper = document.getElementById( 'below-fold-wrapper' ) as HTMLElement;
        const belowFoldCard    = document.getElementById( 'below-fold-card' ) as HTMLElement;

        mockElementLayout( topWrapper, { left : 20, top : 20, width : 600, height : 100 });
        mockElementLayout( topCard, { left : 20, top : 20, width : 600, height : 100 });
        mockElementLayout( belowFoldWrapper, { left : 20, top : 1800, width : 600, height : 100 });
        mockElementLayout( belowFoldCard, { left : 20, top : 1800, width : 600, height : 100 });

        const recorder     = new ReplayRecorder({ root : document.body, viewportMarginPx : 100 });
        activeRecorder     = recorder;
        const countPatches = (): number =>
        {
            return decodeReplayFrame( recorder.exportRecording()).events.filter(
                ( ev ) => ev.type === REPLAY_EVENT_TYPE.PATCH
            ).length;
        };

        recorder.start();
        await flushMicrotasks();
        const io = ioMock.instances[ 0 ]!;

        // Initial browser IO delivery on already-hydrated top elements + non-intersecting offscreen elements -> 0 patches
        io.trigger( document.body, true );
        io.trigger( topWrapper, true );
        io.trigger( topCard, true );
        io.trigger( belowFoldWrapper, false );
        io.trigger( belowFoldCard, false );
        vi.advanceTimersByTime( 200 );
        const patchesAfterInitialIo = countPatches();

        // Act 1: Pure scroll down & back over already-hydrated content (no unhydrated element intersects, no DOM mutations)
        Object.defineProperty( window, 'scrollY', { value : 350, configurable : true, writable : true });
        window.dispatchEvent( new Event( 'scroll' ));
        io.trigger( topWrapper, false );
        io.trigger( topCard, false );
        vi.advanceTimersByTime( 200 );
        const visibleBoxesWhileTopOffscreen = recorder.getStats().capturedBoxes;

        Object.defineProperty( window, 'scrollY', { value : 0, configurable : true, writable : true });
        window.dispatchEvent( new Event( 'scroll' ));
        io.trigger( topWrapper, true );
        io.trigger( topCard, true );
        vi.advanceTimersByTime( 200 );
        const visibleBoxesWhenTopRestored = recorder.getStats().capturedBoxes;
        const patchesDuringPureScroll     = countPatches();

        // Act 2: Scroll down so unhydrated belowFoldCard enters viewport via IntersectionObserver -> triggers 1 patch
        Object.defineProperty( window, 'scrollY', { value : 1650, configurable : true, writable : true });
        mockElementLayout( topWrapper, { left : 20, top : -1630, width : 600, height : 100 });
        mockElementLayout( topCard, { left : 20, top : -1630, width : 600, height : 100 });
        mockElementLayout( belowFoldWrapper, { left : 20, top : 150, width : 600, height : 100 });
        mockElementLayout( belowFoldCard, { left : 20, top : 150, width : 600, height : 100 });
        window.dispatchEvent( new Event( 'scroll' ));
        io.trigger( topCard, false );
        io.trigger( belowFoldWrapper, true );
        io.trigger( belowFoldCard, true );
        vi.advanceTimersByTime( 200 );
        const patchesAfterFirstHydration = countPatches();

        // Repeat scroll over now-hydrated belowFoldWrapper + belowFoldCard -> 0 extra patches
        Object.defineProperty( window, 'scrollY', { value : 1580, configurable : true, writable : true });
        window.dispatchEvent( new Event( 'scroll' ));
        io.trigger( belowFoldWrapper, true );
        io.trigger( belowFoldCard, true );
        vi.advanceTimersByTime( 200 );
        const patchesAfterRepeatHydratedScroll = countPatches();

        // Act 3: Mutate belowFoldCard + append child while offscreen, then scroll back into view with 0 mutations during scroll
        Object.defineProperty( window, 'scrollY', { value : 0, configurable : true, writable : true });
        mockElementLayout( topWrapper, { left : 20, top : 20, width : 600, height : 100 });
        mockElementLayout( topCard, { left : 20, top : 20, width : 600, height : 100 });
        mockElementLayout( belowFoldWrapper, { left : 20, top : 1800, width : 600, height : 140 });
        mockElementLayout( belowFoldCard, { left : 20, top : 1800, width : 600, height : 100 });
        window.dispatchEvent( new Event( 'scroll' ));
        io.trigger( belowFoldCard, false );
        io.trigger( topCard, true );
        vi.advanceTimersByTime( 200 );

        belowFoldCard.style.backgroundColor = 'rgb(16, 185, 129)';
        const dynamicChild = document.createElement( 'div' );
        dynamicChild.id    = 'offscreen-added-child';
        dynamicChild.setAttribute( 'style', 'background-color: rgb(124, 58, 237); color: rgb(255, 255, 255);' );
        dynamicChild.textContent = 'Inserted Offscreen';
        mockElementLayout( dynamicChild, { left : 20, top : 1910, width : 600, height : 36 });
        belowFoldWrapper.appendChild( dynamicChild );
        await flushMicrotasks();
        const wasDynamicChildObservedOffscreen = io.observed.has( dynamicChild );
        vi.advanceTimersByTime( 200 );
        const patchesBeforeScrollingMutatedIntoView = countPatches();

        Object.defineProperty( window, 'scrollY', { value : 1680, configurable : true, writable : true });
        mockElementLayout( topWrapper, { left : 20, top : -1660, width : 600, height : 100 });
        mockElementLayout( topCard, { left : 20, top : -1660, width : 600, height : 100 });
        mockElementLayout( belowFoldWrapper, { left : 20, top : 120, width : 600, height : 140 });
        mockElementLayout( belowFoldCard, { left : 20, top : 120, width : 600, height : 100 });
        mockElementLayout( dynamicChild, { left : 20, top : 230, width : 600, height : 36 });
        window.dispatchEvent( new Event( 'scroll' ));
        io.trigger( belowFoldCard, true );
        io.trigger( dynamicChild, true );
        vi.advanceTimersByTime( 200 );
        const patchesAfterScrollingMutatedIntoView = countPatches();

        const exported = decodeReplayFrame( recorder.stop());
        activeRecorder = null;

        const patches             = exported.events.filter(( ev ): ev is ReplayPatchEvent => ev.type === REPLAY_EVENT_TYPE.PATCH );
        const allUpsertedTexts    = patches.flatMap(( p ) => p.upserts.map(( b ) => b.text ));
        const latestBelowFoldUpsert = [ ...patches ]
            .reverse()
            .flatMap(( p ) => p.upserts )
            .find(( b ) => b.text === 'Lazy Offscreen Card' );

        // Assert
        expect( patchesAfterInitialIo ).toBe( 0 );
        expect( patchesDuringPureScroll ).toBe( 0 );
        expect( visibleBoxesWhileTopOffscreen ).toBe( 0 );
        expect( visibleBoxesWhenTopRestored ).toBe( 1 );
        expect( patchesAfterFirstHydration ).toBe( 1 );
        expect( patchesAfterRepeatHydratedScroll ).toBe( 1 );
        expect( wasDynamicChildObservedOffscreen ).toBe( true );
        expect( patchesAfterScrollingMutatedIntoView ).toBe( patchesBeforeScrollingMutatedIntoView + 1 );
        expect( allUpsertedTexts ).toContain( 'Lazy Offscreen Card' );
        expect( allUpsertedTexts ).toContain( 'Inserted Offscreen' );
        expect(
            resolveEffectiveStyleRecord( latestBelowFoldUpsert!.styleId, exported.styles )?.bg
        ).toBe( 'rgb(16, 185, 129)' );
    });

    it( 'should coalesce scroll bursts at 120ms default scrollThrottleMs with trailing resting offset, suppress duplicate offsets, and flush pending scroll on flushChunk and stop', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const ioMock = installMockIntersectionObserver();
        cleanups.push(() => ioMock.restore());
        const transportSpies = createTransportSpies();
        cleanups.push(() => transportSpies.restore());

        Object.defineProperty( window, 'scrollX', { value : 0, configurable : true, writable : true });
        Object.defineProperty( window, 'scrollY', { value : 0, configurable : true, writable : true });

        document.body.innerHTML = `
            <div id="hero" style="left: 20px; top: 20px; width: 400px; height: 120px; background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);">
                Scroll Coalescing Hero
            </div>
        `;

        const flushedChunks: ReplayRecording[] = [];
        const recorder = new ReplayRecorder({
            root     : document.body,
            endpoint : 'https://replay.example.com/chunks',
            onFlush  : ( chunk ) => { flushedChunks.push( chunk ) }
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        // Act 1: Dispatch no-op scroll at initial (0, 0) -> suppressed as duplicate
        window.dispatchEvent( new Event( 'scroll' ));

        // Act 2: Burst of 5 wheel scroll ticks within 95ms (< 120ms default throttle)
        const burstOffsets = [ 100, 180, 260, 340, 420 ];

        for( let i = 0; i < burstOffsets.length; i++ )
        {
            if( i > 0 )
            {
                vi.advanceTimersByTime( 22 );
            }

            Object.defineProperty( window, 'scrollY', { value : burstOffsets[ i ], configurable : true, writable : true });
            window.dispatchEvent( new Event( 'scroll' ));
        }

        const scrollsMidWindow = decodeReplayFrame( recorder.exportRecording()).events.filter(
            ( ev ): ev is ReplayScrollEvent => ev.type === REPLAY_EVENT_TYPE.SCROLL
        );

        // Advance past remaining 120ms window so trailing resting offset (420) flushes
        vi.advanceTimersByTime( 60 );
        const scrollsAfterTrailingTimer = decodeReplayFrame( recorder.exportRecording()).events.filter(
            ( ev ): ev is ReplayScrollEvent => ev.type === REPLAY_EVENT_TYPE.SCROLL
        );

        // Act 3: Trigger another in-window scroll (within 30ms < 120ms) and immediately flushChunk()
        vi.advanceTimersByTime( 30 );
        Object.defineProperty( window, 'scrollY', { value : 560, configurable : true, writable : true });
        window.dispatchEvent( new Event( 'scroll' ));
        const chunk = await recorder.flushChunk();

        // Act 4: Trigger one more in-window scroll (within 20ms < 120ms) and immediately stop()
        vi.advanceTimersByTime( 20 );
        Object.defineProperty( window, 'scrollY', { value : 710, configurable : true, writable : true });
        window.dispatchEvent( new Event( 'scroll' ));
        const finalRecording = decodeReplayFrame( recorder.stop());
        activeRecorder       = null;

        const finalScrolls = finalRecording.events.filter(
            ( ev ): ev is ReplayScrollEvent => ev.type === REPLAY_EVENT_TYPE.SCROLL
        );
        const decodedChunk = chunk ? decodeReplayFrame( chunk, createReplayDecodeContext()) : null;
        const chunkScrolls = ( decodedChunk?.events ?? []).filter(
            ( ev ): ev is ReplayScrollEvent => ev.type === REPLAY_EVENT_TYPE.SCROLL
        );

        // Assert
        expect( scrollsMidWindow.map(( s ) => s.scrollY )).toEqual([ 100 ]);
        expect( scrollsAfterTrailingTimer.map(( s ) => s.scrollY )).toEqual([ 100, 420 ]);
        expect( chunkScrolls.map(( s ) => s.scrollY )).toEqual([ 100, 420, 560 ]);
        expect( finalScrolls.map(( s ) => s.scrollY )).toEqual([ 100, 420, 560, 710 ]);
    });

    it( 'commits fn and session dictionary synchronously before async gzip so out-of-order fetch completions reorder cleanly (U4 / AE1)', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const transportSpies = createTransportSpies();
        cleanups.push(() => transportSpies.restore());

        const OriginalCompressionStream = globalThis.CompressionStream;
        const compressionDelays         = [ 80, 10 ];
        let compressionCallIndex        = 0;

        class VariableDelayCompressionStream
        {
            readonly readable : ReadableStream<Uint8Array>;
            readonly writable : WritableStream<Uint8Array>;

            constructor( _format: CompressionFormat )
            {
                const delayMs              = compressionDelays[ compressionCallIndex ] ?? 0;
                compressionCallIndex      += 1;
                const chunks: Uint8Array[] = [];
                let totalLength            = 0;
                let ctrlRef: ReadableStreamDefaultController<Uint8Array> | null = null;

                this.readable = new ReadableStream<Uint8Array>({
                    start( controller ): void
                    {
                        ctrlRef = controller;
                    }
                });

                this.writable = new WritableStream<Uint8Array>({
                    write( chunk ): void
                    {
                        const copy = new Uint8Array( chunk );
                        chunks.push( copy );
                        totalLength += copy.byteLength;
                    },
                    async close(): Promise<void>
                    {
                        const merged = new Uint8Array( totalLength );
                        let offset   = 0;

                        for( const part of chunks )
                        {
                            merged.set( part, offset );
                            offset += part.byteLength;
                        }

                        await new Promise<void>(( resolve ) =>
                        {
                            setTimeout( resolve, delayMs );
                        });

                        const compressed = gzipSync( merged );
                        const out        = new Uint8Array(
                            compressed.buffer.slice( compressed.byteOffset, compressed.byteOffset + compressed.byteLength )
                        );
                        ctrlRef?.enqueue( out );
                        ctrlRef?.close();
                    }
                });
            }
        }

        globalThis.CompressionStream = VariableDelayCompressionStream as unknown as typeof CompressionStream;
        cleanups.push(() =>
        {
            globalThis.CompressionStream = OriginalCompressionStream;
        });

        document.body.innerHTML = `
            <div id="ae1-hero" style="left: 20px; top: 20px; width: 480px; height: 140px; background-color: rgb(15, 23, 42); color: rgb(248, 250, 252);">
                Initial Large Snapshot Headline
            </div>
        `;

        const hero = document.getElementById( 'ae1-hero' ) as HTMLElement;
        mockElementLayout( hero, { left : 20, top : 20, width : 480, height : 140 });

        const recorder = new ReplayRecorder({
            root     : document.body,
            mode     : REPLAY_CAPTURE_MODE.CONTINUOUS,
            endpoint : 'https://replay.example.com/ae1'
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        // Act
        const flush1Promise = recorder.flushChunk();

        vi.advanceTimersByTime( 5 );
        const deltaBadge = document.createElement( 'span' );
        deltaBadge.id    = 'ae1-delta-badge';
        deltaBadge.setAttribute(
            'style',
            'left: 40px; top: 180px; width: 200px; height: 36px; background-color: rgb(16, 185, 129); color: rgb(255, 255, 255);'
        );
        deltaBadge.textContent = 'Fast Delta Payload';
        mockElementLayout( deltaBadge, { left : 40, top : 180, width : 200, height : 36 });
        document.body.appendChild( deltaBadge );
        recorder.flushDiff();

        const flush2Promise = recorder.flushChunk();

        for( let step = 0; step < 15; step++ )
        {
            vi.advanceTimersByTime( 10 );
            await flushMicrotasks( 8 );
        }

        const [ chunk1Result, chunk2Result ] = await Promise.all([ flush1Promise, flush2Promise ]);
        vi.useRealTimers();

        const arrivedFirst  = await decompressReplayFrame( transportSpies.fetchCalls[ 0 ]!.bodyBytes! );
        const arrivedSecond = await decompressReplayFrame( transportSpies.fetchCalls[ 1 ]!.bodyBytes! );

        const ingestCtx     = createReplayDecodeContext();
        const afterFirstArr = ingestContiguousReplayFrame( arrivedFirst, ingestCtx );
        const afterBothArr  = ingestContiguousReplayFrame( arrivedSecond, ingestCtx );

        // Assert
        expect( chunk1Result?.fn ).toBe( 1 );
        expect( chunk2Result?.fn ).toBe( 2 );
        expect( transportSpies.fetchCalls ).toHaveLength( 2 );
        expect( arrivedFirst.fn ).toBe( 2 );
        expect( arrivedSecond.fn ).toBe( 1 );
        expect( arrivedSecond.sb ).toBeUndefined();
        expect( arrivedSecond.s?.length ).toBeGreaterThan( 0 );
        expect( arrivedFirst.sb ).toBe( arrivedSecond.s!.length );
        expect( afterFirstArr ).toEqual([]);
        expect( afterBothArr.map(( f ) => f.frameNumber )).toEqual([ 1, 2 ]);
        expect(
            afterBothArr[ 1 ]?.events.some(
                ( ev ) => ev.type === REPLAY_EVENT_TYPE.PATCH && ev.upserts.some(( u ) => u.text === 'Fast Delta Payload' )
            )
        ).toBe( true );
    });

    it( 'keeps exportRecording() and empty flushChunk() read-only on fn and session dictionary while resetting sessionId and fn=1 on clear() (U4 / AE2 / R9)', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const transportSpies = createTransportSpies();
        cleanups.push(() => transportSpies.restore());

        document.body.innerHTML = `
            <div id="ae2-panel" style="left: 20px; top: 20px; width: 320px; height: 100px; background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);">
                Initial Session Panel
            </div>
        `;

        const panel = document.getElementById( 'ae2-panel' ) as HTMLElement;
        mockElementLayout( panel, { left : 20, top : 20, width : 320, height : 100 });

        const recorder = new ReplayRecorder({
            root     : document.body,
            mode     : REPLAY_CAPTURE_MODE.CONTINUOUS,
            endpoint : 'https://replay.example.com/ae2'
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        // Act
        const initialSessionId = recorder.sessionId;
        const firstChunk       = await recorder.flushChunk();
        const emptyChunk       = await recorder.flushChunk();

        vi.advanceTimersByTime( 200 );
        const badge = document.createElement( 'div' );
        badge.id    = 'ae2-new-badge';
        badge.setAttribute(
            'style',
            'left: 20px; top: 140px; width: 220px; height: 40px; background-color: rgb(124, 58, 237); color: rgb(254, 243, 199);'
        );
        badge.textContent = 'Exclusive AE2 Badge';
        mockElementLayout( badge, { left : 20, top : 140, width : 220, height : 40 });
        document.body.appendChild( badge );
        recorder.flushDiff();

        const standaloneExports = Array.from({ length : 5 }, () => recorder.exportRecording());
        const secondChunk       = await recorder.flushChunk();

        recorder.clear();
        const postClearSessionId = recorder.sessionId;
        const postClearChunk     = await recorder.flushChunk();

        // Assert
        expect( firstChunk?.fn ).toBe( 1 );
        expect( firstChunk?.sid ).toBe( initialSessionId );
        expect( firstChunk?.sb ).toBeUndefined();
        expect( emptyChunk ).toBeNull();

        for( const exported of standaloneExports )
        {
            expect( exported.v ).toBe( REPLAY_PROTOCOL_VERSION );
            expect( exported.fn ).toBeUndefined();
            expect( exported.sb ).toBeUndefined();

            const decodedExport = decodeReplayFrame( exported );
            expect( decodedExport.frameNumber ).toBeUndefined();
            expect(
                decodedExport.events.some(
                    ( ev ) =>
                        ( ev.type === REPLAY_EVENT_TYPE.SNAPSHOT && ev.boxes.some(( b ) => b.text === 'Exclusive AE2 Badge' )) ||
                        ( ev.type === REPLAY_EVENT_TYPE.PATCH && ev.upserts.some(( b ) => b.text === 'Exclusive AE2 Badge' ))
                )
            ).toBe( true );
        }

        expect( secondChunk?.fn ).toBe( 2 );
        expect( secondChunk?.sid ).toBe( initialSessionId );
        expect( secondChunk?.sb ).toBe( firstChunk!.s!.length );
        expect( secondChunk?.s ).toContain( 'Exclusive AE2 Badge' );

        const streamCtx = createReplayDecodeContext();
        const dec1      = decodeReplayFrame( firstChunk!, streamCtx );
        const dec2      = decodeReplayFrame( secondChunk!, streamCtx );
        expect( dec1.frameNumber ).toBe( 1 );
        expect( dec2.frameNumber ).toBe( 2 );

        expect( postClearSessionId ).not.toBe( initialSessionId );
        expect( postClearChunk?.fn ).toBe( 1 );
        expect( postClearChunk?.sid ).toBe( postClearSessionId );
        expect( postClearChunk?.sb ).toBeUndefined();
        expect( decodeReplayFrame( postClearChunk! ).frameNumber ).toBe( 1 );
    });

    it( 'flushes a rich ring-buffer flaw clip synchronously on pagehide as self-contained fn=2 identity JSON under 60KB with zero shedding (U4 / AE3)', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const transportSpies = createTransportSpies();
        cleanups.push(() => transportSpies.restore());

        const cardsHtml: string[] = [];

        for( let idx = 0; idx < 110; idx++ )
        {
            cardsHtml.push(
                `<div id="ae3-card-${idx}" style="background-color: rgb(${15 + ( idx % 40 )}, 23, 42); color: rgb(248, 250, 252); border: 1px solid rgb(51, 65, 85);">Order Summary Line Item #${idx} — Compact Wire Protocol Verification</div>`
            );
        }

        document.body.innerHTML = cardsHtml.join( '\n' );

        for( let idx = 0; idx < 110; idx++ )
        {
            const el = document.getElementById( `ae3-card-${idx}` ) as HTMLElement;
            mockElementLayout( el, {
                left   : 20 + (( idx % 2 ) * 340 ),
                top    : 12 + ( Math.floor( idx / 2 ) * 12 ),
                width  : 320,
                height : 10
            });
        }

        const flushRecords: Array<{ frame : ReplayRecording, meta : ReplayFlushMeta }> = [];
        const recorder = new ReplayRecorder({
            root         : document.body,
            endpoint     : 'https://replay.example.com/ae3-unload',
            ringBufferMs : 30000,
            onFlush      : ( frame, meta ) =>
            {
                flushRecords.push({ frame : frame, meta : meta });
            }
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        // Act
        const firstLiveClip = await recorder.flushClip();

        vi.advanceTimersByTime( 400 );
        window.dispatchEvent( new ErrorEvent( 'error', {
            message  : 'Uncaught TypeError: Cannot read properties of undefined (reading "charge")',
            filename : 'payment-submit.js',
            lineno   : 128
        }));

        window.dispatchEvent( new Event( 'pagehide' ));
        const beaconCountSync  = transportSpies.beaconCalls.length;
        const flushCountOnHide = flushRecords.length;

        vi.advanceTimersByTime( 2000 );
        await flushMicrotasks();

        // Assert
        expect( firstLiveClip?.fn ).toBe( 1 );
        expect( beaconCountSync ).toBe( 1 );
        expect( flushCountOnHide ).toBe( 2 );
        expect( transportSpies.fetchCalls ).toHaveLength( 1 );

        const unloadRecord = flushRecords[ 1 ]!;
        expect( unloadRecord.meta.isUnload ).toBe( true );
        expect( unloadRecord.meta.encoding ).toBe( 'identity' );
        expect( unloadRecord.meta.wireBytes ).toBeLessThan( 60000 );
        expect( unloadRecord.meta.uncompressedBytes ).toBe( unloadRecord.meta.wireBytes );
        expect( unloadRecord.frame.v ).toBe( REPLAY_PROTOCOL_VERSION );
        expect( unloadRecord.frame.fn ).toBe( 2 );
        expect( unloadRecord.frame.m ).toBe( REPLAY_WIRE_MODE.RING_BUFFER );
        expect( unloadRecord.frame.sb ).toBeUndefined();
        expect( unloadRecord.frame.tu ).toBeUndefined();

        const standaloneDecoded = decodeReplayFrame( unloadRecord.frame );
        const leadingSnap       = standaloneDecoded.events[ 0 ] as ReplaySnapshotEvent;
        expect( standaloneDecoded.frameNumber ).toBe( 2 );
        expect( standaloneDecoded.truncatedUnload ).toBeUndefined();
        expect( leadingSnap.boxes.length ).toBe( 110 );
        expect( standaloneDecoded.events.some(( ev ) => ev.type === REPLAY_EVENT_TYPE.ERROR )).toBe( true );
    });

    it( 'cancels armed 1000ms high-priority settlement timer and resets 10000ms cooldown on clear() without leaking stale flushes', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const transportSpies = createTransportSpies();
        cleanups.push(() => transportSpies.restore());

        document.body.innerHTML = `
            <div id="cooldown-box" style="left: 20px; top: 20px; width: 280px; height: 90px; background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);">
                Cooldown Isolation Target
            </div>
        `;

        const box = document.getElementById( 'cooldown-box' ) as HTMLElement;
        mockElementLayout( box, { left : 20, top : 20, width : 280, height : 90 });

        const flushedFrames: ReplayRecording[] = [];
        const recorder = new ReplayRecorder({
            root         : document.body,
            endpoint     : 'https://replay.example.com/ring-clear',
            ringBufferMs : 30000,
            onFlush      : ( frame ) => { flushedFrames.push( frame ) }
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        // Act
        const firstSessionId = recorder.sessionId;
        window.dispatchEvent( new ErrorEvent( 'error', { message : 'Session 1 Initial Crash' }));
        vi.advanceTimersByTime( 1000 );
        await flushMicrotasks();

        vi.advanceTimersByTime( 200 );
        window.dispatchEvent( new ErrorEvent( 'error', { message : 'Session 1 Armed Stale Crash' }));
        vi.advanceTimersByTime( 500 );

        recorder.clear();
        const secondSessionId = recorder.sessionId;

        vi.advanceTimersByTime( 2500 );
        await flushMicrotasks();
        const flushesAfterStaleWindow = flushedFrames.length;

        window.dispatchEvent( new ErrorEvent( 'error', { message : 'Session 2 Immediate Crash Within Old 10s Window' }));
        vi.advanceTimersByTime( 1000 );
        await flushMicrotasks();

        // Assert
        expect( secondSessionId ).not.toBe( firstSessionId );
        expect( flushesAfterStaleWindow ).toBe( 1 );
        expect( flushedFrames ).toHaveLength( 2 );
        expect( flushedFrames[ 0 ]?.sid ).toBe( firstSessionId );
        expect( flushedFrames[ 0 ]?.fn ).toBe( 1 );
        expect( flushedFrames[ 1 ]?.sid ).toBe( secondSessionId );
        expect( flushedFrames[ 1 ]?.fn ).toBe( 1 );
        expect( flushedFrames[ 1 ]?.sb ).toBeUndefined();
    });

    it( 'preserves all continuous events in memory when neither endpoint nor onFlush is configured across timers, adaptive keyframes, and unload events', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const transportSpies = createTransportSpies();
        cleanups.push(() => transportSpies.restore());

        document.body.innerHTML = `
            <div id="mem-a" style="background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);">Alpha</div>
            <div id="mem-b" style="background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);">Beta</div>
            <div id="mem-c" style="background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);">Gamma</div>
        `;

        const memA = document.getElementById( 'mem-a' ) as HTMLElement;
        const memB = document.getElementById( 'mem-b' ) as HTMLElement;
        const memC = document.getElementById( 'mem-c' ) as HTMLElement;

        mockElementLayout( memA, { left : 20, top : 20, width : 220, height : 40 });
        mockElementLayout( memB, { left : 20, top : 70, width : 220, height : 40 });
        mockElementLayout( memC, { left : 20, top : 120, width : 220, height : 40 });

        const recorder = new ReplayRecorder({
            root            : document.body,
            chunkIntervalMs : 1000,
            keyframeBudget :
            {
                maxBoxDeltas  : 2,
                minCooldownMs : 1000
            }
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        // Act
        vi.advanceTimersByTime( 1500 );
        memA.textContent = 'Alpha Churn';
        memB.textContent = 'Beta Churn';
        memC.textContent = 'Gamma Churn';
        recorder.flushDiff();

        vi.advanceTimersByTime( 1500 );
        await flushMicrotasks();

        setDocumentVisibility( 'hidden' );
        document.dispatchEvent( new Event( 'visibilitychange' ));
        window.dispatchEvent( new Event( 'pagehide' ));

        setDocumentVisibility( 'visible' );
        document.dispatchEvent( new Event( 'visibilitychange' ));

        vi.advanceTimersByTime( 300 );
        const tailBox = document.createElement( 'div' );
        tailBox.id    = 'mem-tail';
        tailBox.setAttribute( 'style', 'background-color: rgb(16, 185, 129); color: rgb(255, 255, 255);' );
        tailBox.textContent = 'Sinkless Tail Retained';
        mockElementLayout( tailBox, { left : 20, top : 180, width : 220, height : 40 });
        document.body.appendChild( tailBox );
        recorder.flushDiff();

        const rawStopped     = recorder.stop();
        activeRecorder       = null;
        const decodedStopped = decodeReplayFrame( rawStopped );

        // Assert
        expect( transportSpies.fetchCalls ).toHaveLength( 0 );
        expect( transportSpies.beaconCalls ).toHaveLength( 0 );
        expect( rawStopped.v ).toBe( REPLAY_PROTOCOL_VERSION );
        expect( rawStopped.fn ).toBeUndefined();
        expect( rawStopped.sb ).toBeUndefined();
        expect( decodedStopped.sessionOffsetMs ).toBe( 0 );
        expect( decodedStopped.events.filter(( ev ) => ev.type === REPLAY_EVENT_TYPE.SNAPSHOT )).toHaveLength( 2 );
        expect(
            decodedStopped.events.some(
                ( ev ) => ev.type === REPLAY_EVENT_TYPE.PATCH && ev.upserts.some(( u ) => u.text === 'Alpha Churn' )
            )
        ).toBe( true );
        expect(
            decodedStopped.events.some(
                ( ev ) => ev.type === REPLAY_EVENT_TYPE.PATCH && ev.upserts.some(( u ) => u.text === 'Sinkless Tail Retained' )
            )
        ).toBe( true );
    });

    it( 'omits all dictionary tables on pure interaction/move delta chunks and emits only unseen delta entries on subsequent DOM/CSS additions (U4 / AE5)', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const transportSpies = createTransportSpies();
        cleanups.push(() => transportSpies.restore());

        const headStyle = document.createElement( 'style' );
        headStyle.textContent = `
            :root { --ae5-accent: #0ea5e9; }
            @keyframes ae5Pulse { from { opacity: 1; } to { opacity: 0.7; } }
            .ae5-card { border-radius: 10px; animation: ae5Pulse 2s infinite; }
        `;
        document.head.appendChild( headStyle );

        document.body.innerHTML = `
            <div id="ae5-card" class="ae5-card" style="background-color: rgb(30, 41, 59); color: rgb(248, 250, 252); animation-name: ae5Pulse;">
                Interactive AE5 Card
            </div>
        `;

        const card = document.getElementById( 'ae5-card' ) as HTMLElement;
        mockElementLayout( card, { left : 20, top : 20, width : 280, height : 100 });

        const recorder = new ReplayRecorder({
            root     : document.body,
            mode     : REPLAY_CAPTURE_MODE.CONTINUOUS,
            endpoint : 'https://replay.example.com/ae5'
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        // Act
        const chunk1 = ( await recorder.flushChunk())!;

        vi.advanceTimersByTime( 200 );
        Object.defineProperty( window, 'scrollY', { value : 140, configurable : true, writable : true });
        window.dispatchEvent( new Event( 'scroll' ));
        vi.advanceTimersByTime( 150 );
        window.dispatchEvent( new MouseEvent( 'mousemove', { bubbles : true, clientX : 80, clientY : 50 }));
        mockElementLayout( card, { left : 48, top : 64, width : 280, height : 100 });
        const moveOnlyPatch = recorder.flushDiff();

        const chunk2 = ( await recorder.flushChunk())!;

        vi.advanceTimersByTime( 200 );
        card.dispatchEvent( new MouseEvent( 'click', { bubbles : true, clientX : 80, clientY : 50 }));
        const modalStyle = document.createElement( 'style' );
        modalStyle.textContent = '.ae5-modal { outline: 2px solid rgb(236, 72, 153); }';
        document.head.appendChild( modalStyle );

        const modal     = document.createElement( 'div' );
        modal.id        = 'ae5-modal';
        modal.className = 'ae5-modal';
        modal.setAttribute( 'style', 'background-color: rgb(190, 24, 93); color: rgb(253, 242, 248);' );
        modal.textContent = 'Dynamic AE5 Modal';
        mockElementLayout( modal, { left : 100, top : 180, width : 320, height : 140 });
        document.body.appendChild( modal );
        recorder.flushDiff();

        const chunk3 = ( await recorder.flushChunk())!;

        const streamCtx     = createReplayDecodeContext();
        const decodedStream = [ chunk1, chunk2, chunk3 ].flatMap(( frame ) => ingestContiguousReplayFrame( frame, streamCtx ));
        const foldedStream  = foldEventsToState(
            null,
            decodedStream.flatMap(( frame ) => frame.events ),
            Number.POSITIVE_INFINITY
        );
        const foldedTexts   = [ ...foldedStream.boxes.values() ].map(( box ) => box.text );

        // Assert
        expect( moveOnlyPatch?.upserts ).toEqual([]);
        expect( moveOnlyPatch?.moves ).toHaveLength( 1 );

        expect( chunk1.fn ).toBe( 1 );
        expect( chunk1.sb ).toBeUndefined();
        expect( chunk1.s?.length ).toBeGreaterThan( 0 );
        expect( chunk1.sy?.length ).toBeGreaterThan( 0 );
        expect( chunk1.rs ).toBeDefined();
        expect( 'cr' in chunk1 ).toBe( false );
        expect( 'kf' in chunk1 ).toBe( false );
        expect( 'rv' in chunk1 ).toBe( false );
        expect( 'bc' in chunk1 ).toBe( false );

        expect( chunk2.fn ).toBe( 2 );
        expect( chunk2.s ).toBeUndefined();
        expect( chunk2.sy ).toBeUndefined();
        expect( chunk2.rs ).toBeUndefined();
        expect( chunk2.sb ).toBeUndefined();

        const chunk1StyleIds = new Set(( chunk1.sy ?? []).map(( tuple ) => tuple[ 0 ]));
        expect( chunk3.fn ).toBe( 3 );
        expect( chunk3.sb ).toBe( chunk1.s!.length );
        expect( chunk3.s ).toContain( 'div#ae5-card' );
        expect( chunk3.s ).toContain( 'Dynamic AE5 Modal' );
        expect( chunk3.s ).not.toContain( 'Interactive AE5 Card' );
        expect(( chunk3.sy ?? []).every(( tuple ) => !chunk1StyleIds.has( tuple[ 0 ]))).toBe( true );
        expect( chunk3.rs ).toBeUndefined();

        expect( foldedTexts ).toContain( 'Interactive AE5 Card' );
        expect( foldedTexts ).toContain( 'Dynamic AE5 Modal' );
    });

    it( 'heals post-truncation continuous sessions after visibilitychange hidden tu=1 by prepending a full keyframe and re-emitting stripped bgImage styles on fn=2 (U4 / F4)', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const transportSpies = createTransportSpies();
        cleanups.push(() => transportSpies.restore());

        const inlineDataUri    = `data:image/png;base64,${'Q'.repeat( 22000 )}`;
        const rowMarkup: string[] = [
            `<div id="f4-hero-art" style="background-color: rgb(15, 23, 42); color: rgb(255, 255, 255); background-image: url(&quot;${inlineDataUri}&quot;);">Hero Inline Artwork</div>`
        ];

        for( let idx = 0; idx < 125; idx++ )
        {
            rowMarkup.push(
                `<div id="f4-row-${idx}" style="background-color: rgb(30, 41, 59); color: rgb(226, 232, 240);">Row-${idx}-${'X'.repeat( 480 )}</div>`
            );
        }

        document.body.innerHTML = rowMarkup.join( '\n' );

        const heroArt = document.getElementById( 'f4-hero-art' ) as HTMLElement;
        mockElementLayout( heroArt, { left : 20, top : 10, width : 400, height : 80 });

        for( let idx = 0; idx < 125; idx++ )
        {
            const rowEl = document.getElementById( `f4-row-${idx}` ) as HTMLElement;
            mockElementLayout( rowEl, {
                left   : 20 + (( idx % 5 ) * 220 ),
                top    : 100 + ( Math.floor( idx / 5 ) * 24 ),
                width  : 200,
                height : 20
            });
        }

        const flushedFrames: ReplayRecording[] = [];
        const recorder = new ReplayRecorder({
            root     : document.body,
            mode     : REPLAY_CAPTURE_MODE.CONTINUOUS,
            endpoint : 'https://replay.example.com/f4-heal',
            onFlush  : ( frame ) => { flushedFrames.push( frame ) }
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        // Act
        setDocumentVisibility( 'hidden' );
        document.dispatchEvent( new Event( 'visibilitychange' ));
        await flushMicrotasks();

        setDocumentVisibility( 'visible' );
        document.dispatchEvent( new Event( 'visibilitychange' ));

        vi.advanceTimersByTime( 300 );
        const lastShedRow       = document.getElementById( 'f4-row-124' ) as HTMLElement;
        lastShedRow.textContent = 'Recovered Tail Row After Return';
        recorder.flushDiff();

        const fn2Frame = ( await recorder.flushChunk())!;

        // Assert
        expect( transportSpies.beaconCalls ).toHaveLength( 1 );
        expect( flushedFrames ).toHaveLength( 2 );

        const fn1Frame = flushedFrames[ 0 ]!;
        expect( fn1Frame.fn ).toBe( 1 );
        expect( fn1Frame.tu ).toBe( 1 );
        expect( fn2Frame.fn ).toBe( 2 );
        expect( fn2Frame.tu ).toBeUndefined();
        expect( fn2Frame.sb ).toBe( fn1Frame.s!.length );

        const bgImagePropIdx = STYLE_PROP_KEYS.indexOf( 'bgImage' );
        const fn2EmittedBgImage = ( fn2Frame.sy ?? []).some(( styleTuple ) =>
        {
            for( let p = 2; p < styleTuple.length; p += 2 )
            {
                if( styleTuple[ p ] === bgImagePropIdx ){ return true }
            }

            return false;
        });
        expect( fn2EmittedBgImage ).toBe( true );
        expect(( fn2Frame.s ?? []).some(( entry ) => entry.includes( 'data:image/png;base64,' ))).toBe( true );

        const decodeCtx  = createReplayDecodeContext();
        const decodedFn1 = decodeReplayFrame( fn1Frame, decodeCtx );
        const decodedFn2 = decodeReplayFrame( fn2Frame, decodeCtx );
        const fn1Snap    = decodedFn1.events[ 0 ] as ReplaySnapshotEvent;
        const fn2Snap    = decodedFn2.events[ 0 ] as ReplaySnapshotEvent;

        expect( decodedFn1.truncatedUnload ).toBe( true );
        expect( fn1Snap.boxes.length ).toBeLessThan( 126 );
        expect( fn2Snap.type ).toBe( REPLAY_EVENT_TYPE.SNAPSHOT );
        expect( fn2Snap.preserveDormant ).toBeUndefined();
        expect( fn2Snap.boxes.length ).toBe( 126 );

        const healedHeroBox = fn2Snap.boxes.find(( b ) => b.text === 'Hero Inline Artwork' )!;
        expect(
            resolveEffectiveStyleRecord( healedHeroBox.styleId, decodedFn2.styles )?.bgImage
        ).toContain( inlineDataUri );

        const foldedHeal = foldEventsToState(
            null,
            [ ...decodedFn1.events, ...decodedFn2.events ],
            Number.POSITIVE_INFINITY
        );
        expect(
            [ ...foldedHeal.boxes.values() ].some(( b ) => b.text === 'Recovered Tail Row After Return' )
        ).toBe( true );
    });

    it( 'fences in-flight slow sendChunk and aborts in-flight fetch across clear() without leaking stale frames or errors, and restarts chunkIntervalMs cadence cleanly', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        cleanups.push( stubCompressionStreams({ delayMs : 800 }));

        const originalFetch = globalThis.fetch;
        const fetchSignals: Array<AbortSignal | undefined> = [];
        let fetchCount = 0;

        globalThis.fetch = (( _input: RequestInfo | URL, init?: RequestInit ): Promise<Response> =>
        {
            fetchCount += 1;
            const callIndex = fetchCount;
            const signal    = init?.signal ?? undefined;
            fetchSignals.push( signal );

            if( callIndex === 1 )
            {
                return new Promise<Response>(( _resolve, reject ) =>
                {
                    if( !signal ){ return }

                    const onAbort = (): void =>
                    {
                        reject( new DOMException( 'The operation was aborted.', 'AbortError' ));
                    };

                    if( signal.aborted )
                    {
                        onAbort();
                    }
                    else
                    {
                        signal.addEventListener( 'abort', onAbort, { once : true });
                    }
                });
            }

            return Promise.resolve( new Response( '', { status : 200 }));
        }) as typeof fetch;

        cleanups.push(() =>
        {
            globalThis.fetch = originalFetch;
        });

        document.body.innerHTML = `
            <div id="clear-race-box" style="background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);">
                Session 1 Initial
            </div>
        `;
        const box = document.getElementById( 'clear-race-box' ) as HTMLElement;
        mockElementLayout( box, { left : 20, top : 20, width : 260, height : 70 });

        const flushedFrames: ReplayRecording[] = [];
        const onTransportError = vi.fn();
        const recorder = new ReplayRecorder({
            root             : document.body,
            mode             : REPLAY_CAPTURE_MODE.CONTINUOUS,
            chunkIntervalMs  : 5000,
            endpoint         : 'https://replay.example.com/clear-fence',
            onTransportError : onTransportError,
            onFlush          : ( frame ) => { flushedFrames.push( frame ) }
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        // Act
        const firstSessionId = recorder.sessionId;
        await vi.advanceTimersByTimeAsync( 3500 );
        void recorder.flushChunk();
        await vi.advanceTimersByTimeAsync( 800 );

        window.dispatchEvent( new ErrorEvent( 'error', { message : 'Session 1 Stale Mid-Compress Error' }));
        await vi.advanceTimersByTimeAsync( 200 );
        void recorder.flushChunk();
        await vi.advanceTimersByTimeAsync( 200 );

        box.textContent = 'Session 2 Clean Cadence';
        recorder.clear();
        const secondSessionId = recorder.sessionId;

        await vi.advanceTimersByTimeAsync( 1500 );
        const flushesBeforeFullNewInterval = flushedFrames.length;
        const fetchesBeforeFullNewInterval = fetchCount;

        await vi.advanceTimersByTimeAsync( 4300 );

        // Assert
        expect( secondSessionId ).not.toBe( firstSessionId );
        expect( fetchSignals[ 0 ]?.aborted ).toBe( true );
        expect( onTransportError ).not.toHaveBeenCalled();
        expect( flushesBeforeFullNewInterval ).toBe( 1 );
        expect( fetchesBeforeFullNewInterval ).toBe( 1 );
        expect( flushedFrames ).toHaveLength( 2 );
        expect( fetchCount ).toBe( 2 );
        expect( flushedFrames[ 0 ]?.sid ).toBe( firstSessionId );
        expect( flushedFrames[ 0 ]?.fn ).toBe( 1 );
        expect( flushedFrames[ 1 ]?.sid ).toBe( secondSessionId );
        expect( flushedFrames[ 1 ]?.fn ).toBe( 1 );
        expect( flushedFrames[ 1 ]?.sb ).toBeUndefined();
        expect( flushedFrames[ 1 ]?.s ).toContain( 'Session 2 Clean Cadence' );
        expect( flushedFrames[ 1 ]?.s ).not.toContain( 'Session 1 Stale Mid-Compress Error' );
    });

    it( 'commits #sessionDict when visibilitychange hidden delivers an irreducible unload frame exceeding 60000 bytes so post-return fn=2 advances sb without overwriting string ID 0', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const transportSpies = createTransportSpies({ beaconResult : false });
        cleanups.push(() => transportSpies.restore());

        document.body.innerHTML = `
            <div id="overcap-box" style="background-color: rgb(15, 23, 42); color: rgb(248, 250, 252);">
                Initial Checkout State
            </div>
        `;
        const box = document.getElementById( 'overcap-box' ) as HTMLElement;
        mockElementLayout( box, { left : 24, top : 24, width : 320, height : 80 });

        const flushedFrames: ReplayRecording[] = [];
        const recorder = new ReplayRecorder({
            root     : document.body,
            mode     : REPLAY_CAPTURE_MODE.CONTINUOUS,
            endpoint : 'https://replay.example.com/overcap-unload',
            onFlush  : ( frame ) => { flushedFrames.push( frame ) }
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        // Act
        window.dispatchEvent(
            new ErrorEvent( 'error', { message : `Irreducible61KBCrash:${ 'E'.repeat( 60800 ) }` })
        );

        setDocumentVisibility( 'hidden' );
        document.dispatchEvent( new Event( 'visibilitychange' ));
        await flushMicrotasks();

        setDocumentVisibility( 'visible' );
        document.dispatchEvent( new Event( 'visibilitychange' ));

        vi.advanceTimersByTime( 250 );
        box.textContent = 'Recovered Post-Return Checkout State';
        recorder.flushDiff();

        const fn2Frame = ( await recorder.flushChunk())!;

        // Assert
        expect( transportSpies.fetchCalls.some(( c ) => c.keepalive )).toBe( true );
        expect( flushedFrames ).toHaveLength( 2 );

        const fn1Frame = flushedFrames[ 0 ]!;
        const fn1Bytes = measureUtf8Bytes( JSON.stringify( fn1Frame ));
        expect( fn1Frame.fn ).toBe( 1 );
        expect( fn1Bytes ).toBeGreaterThan( DEFAULT_UNLOAD_BEACON_CAP_BYTES );
        expect( fn2Frame.fn ).toBe( 2 );
        expect( fn2Frame.sb ).toBe( fn1Frame.s!.length );

        const decodeCtx  = createReplayDecodeContext();
        const stringZero = fn1Frame.s![ 0 ];
        const decodedFn1 = decodeReplayFrame( fn1Frame, decodeCtx );
        const decodedFn2 = decodeReplayFrame( fn2Frame, decodeCtx );
        expect( decodeCtx.strings[ 0 ]).toBe( stringZero );

        const foldedRecovered = foldEventsToState(
            null,
            [ ...decodedFn1.events, ...decodedFn2.events ],
            Number.POSITIVE_INFINITY
        );
        expect(
            [ ...foldedRecovered.boxes.values() ].some(( b ) => b.text === 'Recovered Post-Return Checkout State' )
        ).toBe( true );
    });

    it( 'executes zero synchronous getComputedStyle, getBoundingClientRect, or querySelectorAll reads across all live observers, interactions, unload, and onError callbacks (U4 / R1)', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const ioMock = installMockIntersectionObserver();
        cleanups.push(() => ioMock.restore());
        const idleMock = installMockIdleCallback();
        cleanups.push(() => idleMock.restore());
        const transportSpies = createTransportSpies();
        cleanups.push(() => transportSpies.restore());

        document.body.innerHTML = `
            <form id="r1-form">
                <button id="r1-btn" type="button" style="background-color: rgb(37, 99, 235); color: rgb(255, 255, 255);">
                    Submit Order
                </button>
                <input id="r1-input" type="text" value="A" style="background-color: rgb(255, 255, 255); border: 1px solid rgb(148, 163, 184);" />
                <div id="r1-card" style="background-color: rgb(30, 41, 59); color: rgb(248, 250, 252);">
                    Live Card
                </div>
            </form>
        `;

        const form  = document.getElementById( 'r1-form' ) as HTMLFormElement;
        const btn   = document.getElementById( 'r1-btn' ) as HTMLButtonElement;
        const input = document.getElementById( 'r1-input' ) as HTMLInputElement;
        const card  = document.getElementById( 'r1-card' ) as HTMLElement;

        mockElementLayout( form, { left : 20, top : 20, width : 400, height : 220 });
        mockElementLayout( btn, { left : 24, top : 24, width : 160, height : 40 });
        mockElementLayout( input, { left : 24, top : 76, width : 240, height : 36 });
        mockElementLayout( card, { left : 24, top : 124, width : 320, height : 80 });

        const onErrorSpy = vi.fn();
        const recorder   = new ReplayRecorder({
            root     : document.body,
            endpoint : 'https://replay.example.com/r1-zero-layout',
            onError  : onErrorSpy
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        const computedStyleSpy = vi.spyOn( window, 'getComputedStyle' );
        const rectSpy          = vi.spyOn( Element.prototype, 'getBoundingClientRect' );
        const qsaSpy           = vi.spyOn( Element.prototype, 'querySelectorAll' );

        // Act
        const dynamicSubtree     = document.createElement( 'div' );
        const dynamicInner       = document.createElement( 'span' );
        dynamicInner.textContent = 'Nested Dynamic Leaf';
        dynamicSubtree.appendChild( dynamicInner );
        card.appendChild( dynamicSubtree );
        card.style.opacity   = '0.85';
        card.className       = 'mutated-cls';
        card.firstChild!.nodeValue = 'Mutated Text';

        const dynamicHeadStyle       = document.createElement( 'style' );
        dynamicHeadStyle.textContent = '.mutated-cls { border-radius: 8px; }';
        document.head.appendChild( dynamicHeadStyle );
        await flushMicrotasks();

        ioMock.instances[ 0 ]?.trigger( dynamicSubtree, true );

        card.dispatchEvent( Object.assign( new Event( 'transitionrun', { bubbles : true }), { propertyName : 'opacity' }));
        card.dispatchEvent( Object.assign( new Event( 'transitionstart', { bubbles : true }), { propertyName : 'opacity' }));
        card.dispatchEvent( new Event( 'transitionend', { bubbles : true }));
        card.dispatchEvent( new Event( 'transitioncancel', { bubbles : true }));
        card.dispatchEvent( new Event( 'animationstart', { bubbles : true }));
        card.dispatchEvent( new Event( 'animationend', { bubbles : true }));
        card.dispatchEvent( new Event( 'animationcancel', { bubbles : true }));

        window.dispatchEvent( new MouseEvent( 'mousemove', { bubbles : true, clientX : 60, clientY : 40 }));
        btn.dispatchEvent( new MouseEvent( 'mouseover', { bubbles : true, clientX : 60, clientY : 40 }));
        btn.dispatchEvent( new MouseEvent( 'mouseout', { bubbles : true, clientX : 60, clientY : 40 }));
        btn.dispatchEvent( new MouseEvent( 'click', { bubbles : true, clientX : 60, clientY : 40 }));

        input.dispatchEvent( new Event( 'focusin', { bubbles : true }));
        input.value = 'AB';
        input.dispatchEvent( new Event( 'input', { bubbles : true }));
        input.dispatchEvent( new Event( 'change', { bubbles : true }));
        input.dispatchEvent( new Event( 'focusout', { bubbles : true }));

        const submitEv = new Event( 'submit', { bubbles : true, cancelable : true });
        submitEv.preventDefault();
        form.dispatchEvent( submitEv );

        window.dispatchEvent( new Event( 'popstate' ));
        window.dispatchEvent( new Event( 'hashchange' ));
        Object.defineProperty( window, 'scrollY', { value : 120, configurable : true, writable : true });
        window.dispatchEvent( new Event( 'scroll' ));
        Object.defineProperty( window, 'innerWidth', { value : 1024, configurable : true });
        window.dispatchEvent( new Event( 'resize' ));

        window.dispatchEvent( new ErrorEvent( 'error', { message : 'R1 Synchronous Error Hook Check' }));
        setDocumentVisibility( 'hidden' );
        document.dispatchEvent( new Event( 'visibilitychange' ));
        window.dispatchEvent( new Event( 'pagehide' ));

        // Assert
        expect( computedStyleSpy ).not.toHaveBeenCalled();
        expect( rectSpy ).not.toHaveBeenCalled();
        expect( qsaSpy ).not.toHaveBeenCalled();
        expect( onErrorSpy ).toHaveBeenCalledTimes( 1 );
        expect(( onErrorSpy.mock.calls[ 0 ]?.[ 1 ] as ReplayRecording | undefined )?.v ).toBe( REPLAY_PROTOCOL_VERSION );
        expect( transportSpies.beaconCalls.length ).toBeGreaterThanOrEqual( 1 );
    });

    it( 'synthesizes simplified RDP drag trajectory and cyclic .animate-spin loop specs via both getAnimations() and periodic ~80ms computed fallback strictly off the hot path (U4 / AE1)', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const idleMock = installMockIdleCallback();
        cleanups.push(() => idleMock.restore());

        document.body.innerHTML = `
            <div id="drag-card" style="transform: translate3d(0px, 0px, 0px); background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);">
                Draggable Kanban Card
            </div>
            <div id="waapi-spinner" class="animate-spin" style="background-color: rgb(37, 99, 235); color: rgb(255, 255, 255);">
                WAAPI Spinner
            </div>
            <div id="fallback-spinner" class="animate-spin" style="background-color: rgb(16, 185, 129); color: rgb(255, 255, 255);">
                Fallback Spinner
            </div>
        `;

        const dragCard        = document.getElementById( 'drag-card' ) as HTMLElement;
        const waapiSpinner    = document.getElementById( 'waapi-spinner' ) as HTMLElement;
        const fallbackSpinner = document.getElementById( 'fallback-spinner' ) as HTMLElement;

        mockElementLayout( dragCard, { left : 20, top : 20, width : 220, height : 70 });
        mockElementLayout( waapiSpinner, { left : 20, top : 110, width : 48, height : 48 });
        mockElementLayout( fallbackSpinner, { left : 90, top : 110, width : 48, height : 48 });

        Object.defineProperty( waapiSpinner, 'getAnimations', {
            configurable : true,
            value        : () =>
            {
                return [
                    {
                        effect :
                        {
                            getComputedTiming : () =>
                            {
                                return {
                                    duration   : 1000,
                                    iterations : Number.POSITIVE_INFINITY,
                                    direction  : 'normal',
                                    delay      : 0
                                };
                            }
                        }
                    }
                ];
            }
        });
        Object.defineProperty( fallbackSpinner, 'getAnimations', {
            configurable : true,
            value        : undefined
        });

        let elapsedMs              = 0;
        const realGetComputedStyle = window.getComputedStyle.bind( window );
        vi.spyOn( window, 'getComputedStyle' ).mockImplementation(( el: Element, pseudo?: string | null ) =>
        {
            const base = realGetComputedStyle( el, pseudo );

            if( el === fallbackSpinner )
            {
                const angleDeg = Math.round((( elapsedMs % 960 ) / 960 ) * 360 );

                return new Proxy( base, {
                    get( target, prop, receiver )
                    {
                        if( prop === 'animationName' ){ return 'spin' }

                        if( prop === 'animationDuration' ){ return '0.96s' }

                        if( prop === 'animationIterationCount' ){ return 'infinite' }

                        if( prop === 'transform' ){ return `rotate(${angleDeg}deg)` }

                        const val = Reflect.get( target, prop, receiver );

                        return typeof val === 'function' ? val.bind( target ) : val;
                    }
                });
            }

            if( el === waapiSpinner )
            {
                return new Proxy( base, {
                    get( target, prop, receiver )
                    {
                        if( prop === 'animationName' ){ return 'spin' }

                        if( prop === 'transform' ){ return 'rotate(45deg)' }

                        const val = Reflect.get( target, prop, receiver );

                        return typeof val === 'function' ? val.bind( target ) : val;
                    }
                });
            }

            return base;
        });

        const recorder = new ReplayRecorder({
            root              : document.body,
            idleSliceBudgetMs : 4
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        const initialSnap        = decodeReplayFrame( recorder.exportRecording()).events[ 0 ] as ReplaySnapshotEvent;
        const dragBox            = initialSnap.boxes.find(( b ) => b.text === 'Draggable Kanban Card' )!;
        const waapiSpinnerBox    = initialSnap.boxes.find(( b ) => b.text === 'WAAPI Spinner' )!;
        const fallbackSpinnerBox = initialSnap.boxes.find(( b ) => b.text === 'Fallback Spinner' )!;

        // Act
        waapiSpinner.dispatchEvent( new Event( 'animationstart', { bubbles : true }));
        fallbackSpinner.dispatchEvent( new Event( 'animationstart', { bubbles : true }));

        for( let frame = 1; frame <= 60; frame++ )
        {
            vi.advanceTimersByTime( 16 );
            elapsedMs              += 16;
            dragCard.style.transform = `translate3d(${frame * 4}px, ${frame * 2}px, 0px)`;
            await flushMicrotasks( 2 );

            if( frame % 3 === 0 )
            {
                idleMock.flushNext({ timeRemainingMs : 4 });
            }
        }

        for( let step = 0; step < 22; step++ )
        {
            vi.advanceTimersByTime( 80 );
            elapsedMs += 80;
            idleMock.flushAll({ timeRemainingMs : 4 });
            await flushMicrotasks( 2 );
        }

        waapiSpinner.dispatchEvent( new Event( 'animationend', { bubbles : true }));
        fallbackSpinner.dispatchEvent( new Event( 'animationend', { bubbles : true }));
        vi.advanceTimersByTime( 80 );
        idleMock.flushAll({ timeRemainingMs : 4 });

        const decoded = decodeReplayFrame( recorder.stop());
        activeRecorder = null;

        const animations = decoded.events.filter(
            ( ev ): ev is ReplayAnimationEvent => ev.type === REPLAY_EVENT_TYPE.ANIMATION
        );
        const dragAnim     = animations.find(( a ) => a.targetId === dragBox.id );
        const waapiAnim    = animations.find(( a ) => a.targetId === waapiSpinnerBox.id && a.periodMs !== undefined );
        const fallbackAnim = animations.find(( a ) => a.targetId === fallbackSpinnerBox.id && a.periodMs !== undefined );
        const folded       = foldEventsToState( null, decoded.events, Number.POSITIVE_INFINITY );
        const restingDrag  = folded.boxes.get( dragBox.id );

        // Assert
        expect( dragAnim ).toBeDefined();
        expect( dragAnim!.keyframes.length ).toBeLessThan( 20 );
        expect( dragAnim!.keyframes[ 0 ]?.transform ).toBe( 'translate3d(0px, 0px, 0px)' );
        expect( dragAnim!.keyframes[ dragAnim!.keyframes.length - 1 ]?.transform ).toBe( 'translate3d(240px, 120px, 0px)' );
        expect(
            resolveEffectiveStyleRecord( restingDrag!.styleId, decoded.styles )?.transform
        ).toBe( 'translate3d(240px, 120px, 0px)' );

        expect( waapiAnim ).toBeDefined();
        expect( waapiAnim?.periodMs ).toBe( 1000 );

        expect( fallbackAnim ).toBeDefined();
        expect( fallbackAnim!.periodMs ).toBeGreaterThanOrEqual( 800 );
        expect( fallbackAnim!.periodMs ).toBeLessThanOrEqual( 1120 );
    });

    it( 'captures sub-second dropdown menu open, portal option click, and unmount within 300ms via <=48ms micro-checkpoints even while requestIdleCallback stays queued (U4 / AE2)', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const idleMock = installMockIdleCallback();
        cleanups.push(() => idleMock.restore());

        document.body.innerHTML = `
            <div id="menu-host" style="background-color: rgb(15, 23, 42); color: rgb(255, 255, 255);">
                <button id="menu-trigger" type="button" style="background-color: rgb(37, 99, 235); color: rgb(255, 255, 255);">
                    Actions
                </button>
            </div>
        `;

        const menuHost    = document.getElementById( 'menu-host' ) as HTMLElement;
        const menuTrigger = document.getElementById( 'menu-trigger' ) as HTMLButtonElement;
        mockElementLayout( menuHost, { left : 20, top : 20, width : 260, height : 60 });
        mockElementLayout( menuTrigger, { left : 28, top : 28, width : 120, height : 36 });

        let inlineItem: HTMLButtonElement | null = null;
        let portalMenu: HTMLDivElement | null    = null;
        let portalItem: HTMLButtonElement | null = null;

        menuTrigger.addEventListener( 'click', () =>
        {
            inlineItem             = document.createElement( 'button' );
            inlineItem.id          = 'opt-inline';
            inlineItem.type        = 'button';
            inlineItem.textContent = 'Rename';
            inlineItem.setAttribute( 'style', 'background-color: rgb(51, 65, 85); color: rgb(255, 255, 255);' );
            mockElementLayout( inlineItem, { left : 28, top : 72, width : 160, height : 32 });
            menuHost.appendChild( inlineItem );

            portalMenu    = document.createElement( 'div' );
            portalMenu.id = 'portal-menu';
            portalMenu.setAttribute( 'style', 'background-color: rgb(30, 41, 59); border: 1px solid rgb(71, 85, 105);' );
            mockElementLayout( portalMenu, { left : 28, top : 112, width : 180, height : 48 });

            portalItem             = document.createElement( 'button' );
            portalItem.id          = 'opt-export';
            portalItem.type        = 'button';
            portalItem.textContent = 'Export CSV';
            portalItem.setAttribute( 'data-testid', 'export-csv' );
            portalItem.setAttribute( 'style', 'background-color: rgb(16, 185, 129); color: rgb(255, 255, 255);' );
            mockElementLayout( portalItem, { left : 32, top : 116, width : 172, height : 40 });

            portalItem.addEventListener( 'click', () =>
            {
                inlineItem?.remove();
                portalMenu?.remove();
            });

            portalMenu.appendChild( portalItem );
            document.body.appendChild( portalMenu );
        });

        const recorder = new ReplayRecorder({ root : document.body });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        // Act
        vi.advanceTimersByTime( 100 );
        menuTrigger.dispatchEvent( new MouseEvent( 'click', { bubbles : true, clientX : 50, clientY : 40 }));

        // Advance only DEFAULT_MICRO_CHECKPOINT_DEADLINE_MS (48ms) without flushing idleMock: micro-checkpoint alone must capture both menu options
        await flushMicrotasks();
        vi.advanceTimersByTime( DEFAULT_MICRO_CHECKPOINT_DEADLINE_MS );
        await flushMicrotasks();

        // Click 2 within 300ms total elapsed time -> clicks portal option and unmounts menu in bubble phase
        vi.advanceTimersByTime( 300 - DEFAULT_MICRO_CHECKPOINT_DEADLINE_MS );
        portalItem!.dispatchEvent( new MouseEvent( 'click', { bubbles : true, clientX : 60, clientY : 130 }));
        await flushMicrotasks();
        vi.advanceTimersByTime( 32 );
        await flushMicrotasks();

        // Mount an unscanned outer container + child button and click the child button synchronously on the same tick
        const instantOuter = document.createElement( 'div' );
        instantOuter.setAttribute( 'style', 'background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);' );
        mockElementLayout( instantOuter, { left : 20, top : 200, width : 260, height : 60 });

        const instantChildBtn       = document.createElement( 'button' );
        instantChildBtn.type        = 'button';
        instantChildBtn.textContent = 'Quick Action';
        instantChildBtn.setAttribute( 'style', 'background-color: rgb(124, 58, 237); color: rgb(255, 255, 255);' );
        mockElementLayout( instantChildBtn, { left : 28, top : 210, width : 140, height : 36 });
        instantOuter.appendChild( instantChildBtn );
        document.body.appendChild( instantOuter );

        instantChildBtn.dispatchEvent( new MouseEvent( 'click', { bubbles : true, clientX : 50, clientY : 225 }));
        await flushMicrotasks();
        vi.advanceTimersByTime( 32 );
        await flushMicrotasks();

        const decoded  = decodeReplayFrame( recorder.stop());
        activeRecorder = null;

        const patches = decoded.events.filter(( ev ): ev is ReplayPatchEvent => ev.type === REPLAY_EVENT_TYPE.PATCH );
        const clicks  = decoded.events.filter(( ev ): ev is ReplayClickEvent => ev.type === REPLAY_EVENT_TYPE.CLICK );

        const openPatch = patches.find(
            ( p ) => p.timestamp <= 140 && p.upserts.some(( u ) => u.text === 'Export CSV' )
        );
        const exportBox       = openPatch?.upserts.find(( u ) => u.text === 'Export CSV' );
        const renameBox       = openPatch?.upserts.find(( u ) => u.text === 'Rename' );
        const exportClick     = clicks[ 1 ];
        const closePatch      = patches.find(( p ) => p.timestamp >= 400 && p.removals.includes( exportBox?.id ?? -1 ));
        const quickActionBox  = patches.flatMap(( p ) => p.upserts ).find(( u ) => u.text === 'Quick Action' );
        const instantBtnClick = clicks[ 2 ];

        // Assert
        expect( openPatch ).toBeDefined();
        expect( exportBox ).toBeDefined();
        expect( renameBox ).toBeDefined();
        expect( exportClick?.targetId ).toBe( exportBox?.id );
        expect( exportClick?.selector ).toContain( 'export-csv' );
        expect( closePatch?.removals ).toContain( exportBox?.id );
        expect( closePatch?.removals ).toContain( renameBox?.id );
        expect( quickActionBox ).toBeDefined();
        expect( instantBtnClick?.targetId ).toBe( quickActionBox?.id );
    });

    it( 'lazily samples hoverStyleId including hoverStyleId = 0 reset, recovers resting styleId on mouseout without cancelling R12 checks, suppresses 200ms post-scroll hover, and captures 1-element focusin/focusout styles (U4 / AE3)', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());

        document.body.innerHTML = `
            <button id="accent-btn" type="button" style="background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);">
                Hover Accent
            </button>
            <div id="dim-badge" style="opacity: 0.6;"></div>
            <button id="prehovered-dead-btn" type="button" style="background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);">
                Dead Prehovered CTA
            </button>
            <button id="scroll-hover-btn" type="button" style="background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);">
                Scroll Suppressed Hover
            </button>
            <input id="focus-field" type="text" value="hello" style="border: 1px solid rgb(100, 116, 139); background-color: rgb(255, 255, 255);" />
        `;

        const accentBtn         = document.getElementById( 'accent-btn' ) as HTMLButtonElement;
        const dimBadge          = document.getElementById( 'dim-badge' ) as HTMLElement;
        const prehoveredDeadBtn = document.getElementById( 'prehovered-dead-btn' ) as HTMLButtonElement;
        const scrollHoverBtn    = document.getElementById( 'scroll-hover-btn' ) as HTMLButtonElement;
        const focusField        = document.getElementById( 'focus-field' ) as HTMLInputElement;

        mockElementLayout( accentBtn, { left : 20, top : 20, width : 160, height : 40 });
        mockElementLayout( dimBadge, { left : 20, top : 72, width : 160, height : 32 });
        mockElementLayout( prehoveredDeadBtn, { left : 20, top : 116, width : 180, height : 40 });
        mockElementLayout( scrollHoverBtn, { left : 20, top : 168, width : 180, height : 40 });
        mockElementLayout( focusField, { left : 20, top : 220, width : 220, height : 36 });

        const hoveredSet = new Set<Element>([ prehoveredDeadBtn ]);
        let isFocused    = false;

        const origMatches = Element.prototype.matches;
        vi.spyOn( Element.prototype, 'matches' ).mockImplementation( function( this: Element, selector: string )
        {
            if( selector === ':hover' )
            {
                return hoveredSet.has( this );
            }

            return origMatches.call( this, selector );
        });

        const realGetComputedStyle = window.getComputedStyle.bind( window );
        vi.spyOn( window, 'getComputedStyle' ).mockImplementation(( el: Element, pseudo?: string | null ) =>
        {
            const base = realGetComputedStyle( el, pseudo );

            if( el === accentBtn && hoveredSet.has( accentBtn ))
            {
                return new Proxy( base, {
                    get( target, prop, receiver )
                    {
                        if( prop === 'backgroundColor' ){ return 'rgb(59, 130, 246)' }

                        const val = Reflect.get( target, prop, receiver );

                        return typeof val === 'function' ? val.bind( target ) : val;
                    }
                });
            }

            if( el === dimBadge && hoveredSet.has( dimBadge ))
            {
                return new Proxy( base, {
                    get( target, prop, receiver )
                    {
                        if( prop === 'opacity' ){ return '1' }

                        const val = Reflect.get( target, prop, receiver );

                        return typeof val === 'function' ? val.bind( target ) : val;
                    }
                });
            }

            if( el === prehoveredDeadBtn && hoveredSet.has( prehoveredDeadBtn ))
            {
                return new Proxy( base, {
                    get( target, prop, receiver )
                    {
                        if( prop === 'backgroundColor' ){ return 'rgb(239, 68, 68)' }

                        const val = Reflect.get( target, prop, receiver );

                        return typeof val === 'function' ? val.bind( target ) : val;
                    }
                });
            }

            if( el === scrollHoverBtn && hoveredSet.has( scrollHoverBtn ))
            {
                return new Proxy( base, {
                    get( target, prop, receiver )
                    {
                        if( prop === 'backgroundColor' ){ return 'rgb(168, 85, 247)' }

                        const val = Reflect.get( target, prop, receiver );

                        return typeof val === 'function' ? val.bind( target ) : val;
                    }
                });
            }

            if( el === focusField && isFocused )
            {
                return new Proxy( base, {
                    get( target, prop, receiver )
                    {
                        if(
                            prop === 'borderTopColor' ||
                            prop === 'borderRightColor' ||
                            prop === 'borderBottomColor' ||
                            prop === 'borderLeftColor'
                        )
                        {
                            return 'rgb(56, 189, 248)';
                        }

                        const val = Reflect.get( target, prop, receiver );

                        return typeof val === 'function' ? val.bind( target ) : val;
                    }
                });
            }

            return base;
        });

        const recorder = new ReplayRecorder({ root : document.body });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        const initialSnap = decodeReplayFrame( recorder.exportRecording()).events[ 0 ] as ReplaySnapshotEvent;
        const accentId    = initialSnap.boxes.find(( b ) => b.text === 'Hover Accent' )!.id;
        const dimId       = initialSnap.boxes.find(( b ) => b.tag === 'div' && b.w === 160 && b.h === 32 )!.id;
        const deadId      = initialSnap.boxes.find(( b ) => b.text === 'Dead Prehovered CTA' )!.id;
        const scrollBtnId = initialSnap.boxes.find(( b ) => b.text === 'Scroll Suppressed Hover' )!.id;
        const focusId     = initialSnap.boxes.find(( b ) => b.tag === 'input' )!.id;

        // Act
        hoveredSet.add( accentBtn );
        window.dispatchEvent( new MouseEvent( 'mousemove', { bubbles : true, clientX : 50, clientY : 35 }));
        accentBtn.dispatchEvent( new MouseEvent( 'mouseover', { bubbles : true, clientX : 50, clientY : 35 }));
        vi.advanceTimersByTime( 60 );

        hoveredSet.delete( accentBtn );
        hoveredSet.add( dimBadge );
        window.dispatchEvent( new MouseEvent( 'mousemove', { bubbles : true, clientX : 50, clientY : 85 }));
        dimBadge.dispatchEvent( new MouseEvent( 'mouseover', { bubbles : true, clientX : 50, clientY : 85 }));
        vi.advanceTimersByTime( 60 );

        // Click pre-hovered dead button (arming R12), then immediately mouseout to recover resting styleId
        prehoveredDeadBtn.dispatchEvent( new MouseEvent( 'click', { bubbles : true, clientX : 50, clientY : 130 }));
        hoveredSet.delete( prehoveredDeadBtn );
        prehoveredDeadBtn.dispatchEvent( new MouseEvent( 'mouseout', { bubbles : true, clientX : 10, clientY : 10 }));
        vi.advanceTimersByTime( 650 );

        // Scroll and trigger mouseover within 100ms (< 200ms post-scroll suppression window) without mousemove
        Object.defineProperty( window, 'scrollY', { value : 40, configurable : true, writable : true });
        window.dispatchEvent( new Event( 'scroll' ));
        vi.advanceTimersByTime( 100 );
        hoveredSet.add( scrollHoverBtn );
        scrollHoverBtn.dispatchEvent( new MouseEvent( 'mouseover', { bubbles : true, clientX : 50, clientY : 180 }));
        vi.advanceTimersByTime( 100 );

        // Focusin -> <=48ms micro-checkpoint captures focused border; Focusout -> <=48ms restores resting border
        isFocused = true;
        focusField.dispatchEvent( new Event( 'focusin', { bubbles : true }));
        vi.advanceTimersByTime( DEFAULT_MICRO_CHECKPOINT_DEADLINE_MS );
        await flushMicrotasks();
        const midDecoded     = decodeReplayFrame( recorder.exportRecording());
        const midFoldedFocus = foldEventsToState( null, midDecoded.events, Number.POSITIVE_INFINITY ).boxes.get( focusId );
        const focusedBorder  = resolveEffectiveStyleRecord( midFoldedFocus!.styleId, midDecoded.styles )?.border;

        isFocused = false;
        focusField.dispatchEvent( new Event( 'focusout', { bubbles : true }));
        vi.advanceTimersByTime( DEFAULT_MICRO_CHECKPOINT_DEADLINE_MS );
        await flushMicrotasks();

        const decoded  = decodeReplayFrame( recorder.stop());
        activeRecorder = null;
        const folded   = foldEventsToState( null, decoded.events, Number.POSITIVE_INFINITY );

        const foldedAccent    = folded.boxes.get( accentId )!;
        const foldedDim       = folded.boxes.get( dimId )!;
        const foldedDead      = folded.boxes.get( deadId )!;
        const foldedScrollBtn = folded.boxes.get( scrollBtnId )!;
        const foldedFocus     = folded.boxes.get( focusId )!;

        const deadFlaws = decoded.events.filter(
            ( ev ): ev is ReplayFlawEvent =>
                ev.type === REPLAY_EVENT_TYPE.FLAW &&
                ev.kind === REPLAY_FLAW_KIND.DEAD_CONTROL &&
                ev.targetId === deadId
        );

        // Assert
        expect( resolveEffectiveStyleRecord( foldedAccent.styleId, decoded.styles )?.bg ).toBe( 'rgb(30, 41, 59)' );
        expect( foldedAccent.hoverStyleId ).toBeGreaterThan( 0 );
        expect( resolveEffectiveStyleRecord( foldedAccent.hoverStyleId!, decoded.styles )?.bg ).toBe( 'rgb(59, 130, 246)' );

        expect( foldedDim.styleId ).toBeGreaterThan( 0 );
        expect( resolveEffectiveStyleRecord( foldedDim.styleId, decoded.styles )?.opacity ).toBe( '0.6' );
        expect( foldedDim.hoverStyleId ).toBe( 0 );

        expect( resolveEffectiveStyleRecord( foldedDead.styleId, decoded.styles )?.bg ).toBe( 'rgb(30, 41, 59)' );
        expect( resolveEffectiveStyleRecord( foldedDead.hoverStyleId!, decoded.styles )?.bg ).toBe( 'rgb(239, 68, 68)' );
        expect( deadFlaws ).toHaveLength( 1 );

        expect( foldedScrollBtn.hoverStyleId ).toBeUndefined();
        expect( focusedBorder ).toContain( 'rgb(56, 189, 248)' );
        expect( resolveEffectiveStyleRecord( foldedFocus.styleId, decoded.styles )?.border ).toContain( 'rgb(100, 116, 139)' );
    });

    it( 'sweeps disconnected retained descendants when an unretained wrapper div is removed and isolates throwing host DOM getters during background slices (U4 / R2 / R11 / KTD3)', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());

        document.body.innerHTML = `
            <div id="unretained-wrapper">
                <div id="w-child-1" style="background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);">Wrapper Card 1</div>
                <div id="w-child-2" style="background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);">Wrapper Card 2</div>
                <div id="w-child-3" style="background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);">Wrapper Card 3</div>
            </div>
            <div id="rogue-box" style="background-color: rgb(37, 99, 235); color: rgb(255, 255, 255);">Rogue Box</div>
            <div id="healthy-box" style="background-color: rgb(16, 185, 129); color: rgb(255, 255, 255);">Healthy Box</div>
        `;

        const wrapper    = document.getElementById( 'unretained-wrapper' ) as HTMLElement;
        const child1     = document.getElementById( 'w-child-1' ) as HTMLElement;
        const child2     = document.getElementById( 'w-child-2' ) as HTMLElement;
        const child3     = document.getElementById( 'w-child-3' ) as HTMLElement;
        const rogueBox   = document.getElementById( 'rogue-box' ) as HTMLElement;
        const healthyBox = document.getElementById( 'healthy-box' ) as HTMLElement;

        mockElementLayout( wrapper, { left : 20, top : 20, width : 300, height : 150 });
        mockElementLayout( child1, { left : 20, top : 20, width : 300, height : 40 });
        mockElementLayout( child2, { left : 20, top : 70, width : 300, height : 40 });
        mockElementLayout( child3, { left : 20, top : 120, width : 300, height : 40 });
        mockElementLayout( rogueBox, { left : 20, top : 190, width : 300, height : 40 });
        mockElementLayout( healthyBox, { left : 20, top : 240, width : 300, height : 40 });

        const recorder = new ReplayRecorder({
            root                : document.body,
            captureConsoleError : true
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        const initialSnap = decodeReplayFrame( recorder.exportRecording()).events[ 0 ] as ReplaySnapshotEvent;
        const child1Id    = initialSnap.boxes.find(( b ) => b.text === 'Wrapper Card 1' )!.id;
        const child2Id    = initialSnap.boxes.find(( b ) => b.text === 'Wrapper Card 2' )!.id;
        const child3Id    = initialSnap.boxes.find(( b ) => b.text === 'Wrapper Card 3' )!.id;

        // Act
        wrapper.remove();
        await flushMicrotasks();
        vi.advanceTimersByTime( 60 );

        Object.defineProperty( rogueBox, 'getBoundingClientRect', {
            configurable : true,
            value        : (): DOMRect =>
            {
                throw new Error( 'Host custom element getter threw' );
            }
        });
        rogueBox.setAttribute( 'data-mutated', '1' );
        healthyBox.textContent = 'Healthy Box Updated';
        await flushMicrotasks();
        vi.advanceTimersByTime( 60 );

        const statsBeforeStop = recorder.getStats();
        Reflect.deleteProperty( rogueBox, 'getBoundingClientRect' );
        mockElementLayout( rogueBox, { left : 20, top : 190, width : 300, height : 40 });

        const decoded     = decodeReplayFrame( recorder.stop());
        activeRecorder    = null;
        const folded      = foldEventsToState( null, decoded.events, Number.POSITIVE_INFINITY );
        const patches     = decoded.events.filter(( ev ): ev is ReplayPatchEvent => ev.type === REPLAY_EVENT_TYPE.PATCH );
        const allRemovals = patches.flatMap(( p ) => p.removals );

        // Assert
        expect( initialSnap.boxes ).toHaveLength( 5 );
        expect( allRemovals ).toContain( child1Id );
        expect( allRemovals ).toContain( child2Id );
        expect( allRemovals ).toContain( child3Id );
        expect( folded.boxes.has( child1Id )).toBe( false );
        expect( folded.boxes.has( child2Id )).toBe( false );
        expect( folded.boxes.has( child3Id )).toBe( false );
        expect( statsBeforeStop.errorCount ).toBe( 0 );
        expect([ ...folded.boxes.values() ].some(( b ) => b.text === 'Healthy Box Updated' )).toBe( true );
    });

    it( 'always bounds requestIdleCallback with { timeout: 50 } (also when FlawDetector has pending checks), cancels R12 on responsive DOM feedback, and ignores :focus outline/box-shadow transitions on dead controls (U4 / R5 / KTD4 / KTD5)', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const idleMock = installMockIdleCallback();
        cleanups.push(() => idleMock.restore());

        document.body.innerHTML = `
            <div id="bg-noise" style="background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);">Background Status</div>
            <button id="live-btn" type="button" style="background-color: rgb(16, 185, 129); color: rgb(255, 255, 255);">
                Save Profile
            </button>
            <button id="dead-focus-btn" type="button" style="background-color: rgb(239, 68, 68); color: rgb(255, 255, 255);">
                Broken Action
            </button>
        `;

        const bgNoise      = document.getElementById( 'bg-noise' ) as HTMLElement;
        const liveBtn      = document.getElementById( 'live-btn' ) as HTMLButtonElement;
        const deadFocusBtn = document.getElementById( 'dead-focus-btn' ) as HTMLButtonElement;

        mockElementLayout( bgNoise, { left : 20, top : 20, width : 240, height : 40 });
        mockElementLayout( liveBtn, { left : 20, top : 76, width : 160, height : 40 });
        mockElementLayout( deadFocusBtn, { left : 20, top : 132, width : 160, height : 40 });

        const recorder = new ReplayRecorder({ root : document.body });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        const initialSnap = decodeReplayFrame( recorder.exportRecording()).events[ 0 ] as ReplaySnapshotEvent;
        const liveBtnId   = initialSnap.boxes.find(( b ) => b.text === 'Save Profile' )!.id;
        const deadBtnId   = initialSnap.boxes.find(( b ) => b.text === 'Broken Action' )!.id;

        // Act
        bgNoise.textContent = 'Background Dirty Before Click';
        await flushMicrotasks();
        const initialIdleTimeout = idleMock.entries[ 0 ]?.options?.timeout;

        liveBtn.dispatchEvent( new MouseEvent( 'click', { bubbles : true, clientX : 50, clientY : 90 }));
        const upgradedIdleTimeout = idleMock.entries.find(( entry ) => entry.options?.timeout !== undefined )?.options?.timeout;

        vi.advanceTimersByTime( 80 );
        liveBtn.textContent = 'Profile Saved!';
        await flushMicrotasks();
        idleMock.flushAll({ timeRemainingMs : 4 });
        vi.advanceTimersByTime( 600 );

        // Click dead button that triggers :focus outline, outline-offset, and box-shadow CSS transitions
        deadFocusBtn.dispatchEvent( new MouseEvent( 'click', { bubbles : true, clientX : 50, clientY : 148 }));
        deadFocusBtn.dispatchEvent( new Event( 'focusin', { bubbles : true }));
        deadFocusBtn.dispatchEvent(
            Object.assign( new Event( 'transitionrun', { bubbles : true }), { propertyName : 'outline' })
        );
        deadFocusBtn.dispatchEvent(
            Object.assign( new Event( 'transitionstart', { bubbles : true }), { propertyName : 'outline-offset' })
        );
        deadFocusBtn.dispatchEvent(
            Object.assign( new Event( 'transitionrun', { bubbles : true }), { propertyName : 'box-shadow' })
        );

        vi.advanceTimersByTime( 650 );
        idleMock.flushAll({ timeRemainingMs : 4 });

        const decoded  = decodeReplayFrame( recorder.stop());
        activeRecorder = null;

        const flaws = decoded.events.filter(
            ( ev ): ev is ReplayFlawEvent => ev.type === REPLAY_EVENT_TYPE.FLAW
        );

        // Assert
        expect( initialIdleTimeout ).toBe( DEFAULT_IDLE_CALLBACK_TIMEOUT_MS );
        expect( upgradedIdleTimeout ).toBe( DEFAULT_IDLE_CALLBACK_TIMEOUT_MS );
        expect( flaws.some(( f ) => f.targetId === liveBtnId )).toBe( false );
        expect(
            flaws.filter(( f ) => f.kind === REPLAY_FLAW_KIND.DEAD_CONTROL && f.targetId === deadBtnId )
        ).toHaveLength( 1 );
    });

    it( 'holds continuous visual and interaction events behind the monotonic lookahead watermark on periodic ticks while preserving causal target mounting order (U5 / KTD4)', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const idleMock = installMockIdleCallback();
        cleanups.push(() => idleMock.restore());
        const transportSpies = createTransportSpies();
        cleanups.push(() => transportSpies.restore());

        document.body.innerHTML = `
            <div id="u5-shell" style="background-color: rgb(15, 23, 42); color: rgb(248, 250, 252);">
                Account Overview
            </div>
            <input id="u5-note" type="text" value="" style="background-color: rgb(255, 255, 255); color: rgb(15, 23, 42);" />
        `;

        const shell = document.getElementById( 'u5-shell' ) as HTMLElement;
        const note  = document.getElementById( 'u5-note' ) as HTMLInputElement;
        mockElementLayout( shell, { left : 20, top : 20, width : 360, height : 60 });
        mockElementLayout( note, { left : 20, top : 96, width : 260, height : 36 });

        const flushedFrames: ReplayRecording[] = [];
        const recorder = new ReplayRecorder({
            root              : document.body,
            mode              : REPLAY_CAPTURE_MODE.CONTINUOUS,
            endpoint          : 'https://replay.example.com/u5-watermark',
            chunkIntervalMs   : 2000,
            lookaheadWindowMs : 2000,
            onFlush           : ( frame ) => { flushedFrames.push( frame ) }
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        // Act
        vi.advanceTimersByTime( 1500 );

        const lateBtn       = document.createElement( 'button' );
        lateBtn.id          = 'u5-late-cta';
        lateBtn.type        = 'button';
        lateBtn.textContent = 'Confirm Upgrade';
        lateBtn.setAttribute( 'style', 'background-color: rgb(16, 185, 129); color: rgb(255, 255, 255);' );
        mockElementLayout( lateBtn, { left : 20, top : 148, width : 180, height : 40 });
        document.body.appendChild( lateBtn );

        lateBtn.dispatchEvent( new MouseEvent( 'click', { bubbles : true, clientX : 60, clientY : 164 }));
        note.value = 'Pro Seat';
        note.dispatchEvent( new Event( 'input', { bubbles : true }));

        await flushMicrotasks();
        vi.advanceTimersByTime( 32 );
        await flushMicrotasks();

        // Tick 1 at t = 2000ms -> T_settled = 0ms; t = 1500..1532ms events must remain buffered in lookahead
        vi.advanceTimersByTime( 468 );
        await flushMicrotasks();
        const countAtFirstTick = flushedFrames.length;

        // Tick 2 at t = 4000ms -> T_settled = 2000ms; t = 1500..1532ms events must settle and flush together
        vi.advanceTimersByTime( 2000 );
        await flushMicrotasks();
        const countAtSecondTick = flushedFrames.length;

        const streamCtx     = createReplayDecodeContext();
        const decodedChunk1 = ingestContiguousReplayFrame( flushedFrames[ 0 ]!, streamCtx )[ 0 ]!;
        const decodedChunk2 = ingestContiguousReplayFrame( flushedFrames[ 1 ]!, streamCtx )[ 0 ]!;
        const foldedAll     = foldEventsToState(
            null,
            [ ...decodedChunk1.events, ...decodedChunk2.events ],
            Number.POSITIVE_INFINITY
        );
        const mountedPatch  = decodedChunk2.events.find(
            ( ev ): ev is ReplayPatchEvent =>
                ev.type === REPLAY_EVENT_TYPE.PATCH && ev.upserts.some(( u ) => u.text === 'Confirm Upgrade' )
        );
        const mountedBox    = mountedPatch?.upserts.find(( u ) => u.text === 'Confirm Upgrade' );
        const settledClick  = decodedChunk2.events.find(
            ( ev ): ev is ReplayClickEvent => ev.type === REPLAY_EVENT_TYPE.CLICK
        );
        const settledInput  = decodedChunk2.events.find(
            ( ev ): ev is ReplayInputEvent => ev.type === REPLAY_EVENT_TYPE.INPUT
        );

        // Assert
        expect( countAtFirstTick ).toBe( 1 );
        expect( decodedChunk1.events ).toHaveLength( 1 );
        expect( decodedChunk1.events[ 0 ]?.type ).toBe( REPLAY_EVENT_TYPE.SNAPSHOT );

        expect( countAtSecondTick ).toBe( 2 );
        expect( mountedBox ).toBeDefined();
        expect( settledClick?.targetId ).toBe( mountedBox?.id );
        expect( settledInput?.value ).toBe( 'Pro Seat' );
        expect([ ...foldedAll.boxes.values() ].some(( b ) => b.text === 'Confirm Upgrade' )).toBe( true );
    });

    it( 'coalesces overwritten intermediate styles across 40 thrashing elements out of SessionDictionaryState, selects a byte-cost keyframe reset without storms, and preserves click-bracketed micro-checkpoints (U5 / KTD4 / AE2)', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const idleMock = installMockIdleCallback();
        cleanups.push(() => idleMock.restore());
        const transportSpies = createTransportSpies();
        cleanups.push(() => transportSpies.restore());

        const markup: string[] = [
            '<button id="u5-menu-btn" type="button" style="background-color: rgb(37, 99, 235); color: rgb(255, 255, 255);">Actions</button>'
        ];

        for( let idx = 0; idx < 40; idx++ )
        {
            markup.push(
                `<div id="u5-thrash-${idx}" style="background-color: rgb(30, 41, 59); color: rgb(248, 250, 252);">Cell ${idx}</div>`
            );
        }

        document.body.innerHTML = markup.join( '\n' );

        const menuBtn = document.getElementById( 'u5-menu-btn' ) as HTMLButtonElement;
        mockElementLayout( menuBtn, { left : 20, top : 12, width : 140, height : 36 });

        const cells: HTMLElement[] = [];

        for( let idx = 0; idx < 40; idx++ )
        {
            const cell = document.getElementById( `u5-thrash-${idx}` ) as HTMLElement;
            mockElementLayout( cell, {
                left   : 20 + (( idx % 5 ) * 140 ),
                top    : 64 + ( Math.floor( idx / 5 ) * 36 ),
                width  : 130,
                height : 30
            });
            cells.push( cell );
        }

        const flushedFrames: ReplayRecording[] = [];
        const recorder = new ReplayRecorder({
            root              : document.body,
            mode              : REPLAY_CAPTURE_MODE.CONTINUOUS,
            endpoint          : 'https://replay.example.com/u5-thrash',
            chunkIntervalMs   : 2000,
            lookaheadWindowMs : 2000,
            onFlush           : ( frame ) => { flushedFrames.push( frame ) }
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        // Flush initial t = 0 snapshot at t = 2000ms (T_settled = 0)
        vi.advanceTimersByTime( 2000 );
        await flushMicrotasks();

        // Act
        // 5 overwritten rounds across all 40 elements inside window (2000..4000ms]
        for( let round = 1; round <= 5; round++ )
        {
            vi.advanceTimersByTime( 60 );

            for( let idx = 0; idx < 40; idx++ )
            {
                cells[ idx ]!.style.backgroundColor = `rgb(101, ${round}, ${idx})`;
            }

            await flushMicrotasks();
            idleMock.flushAll({ timeRemainingMs : 50 });
        }

        // Staggered final wave + transient badge churn inside the same window so delta bytes exceed a clean SNAPSHOT reset
        for( let idx = 0; idx < 40; idx++ )
        {
            vi.advanceTimersByTime( 20 );
            const cell                   = cells[ idx ]!;
            cell.style.backgroundColor   = `rgb(16, 185, ${idx})`;
            cell.style.borderColor       = `rgb(56, 189, ${idx})`;
            const tempPill               = document.createElement( 'span' );
            tempPill.textContent         = `TransientBurst-${idx}`;
            tempPill.style.backgroundColor = `rgb(190, 24, ${idx})`;
            mockElementLayout( tempPill, { left : 760, top : 64 + idx * 10, width : 110, height : 18 });
            document.body.appendChild( tempPill );
            await flushMicrotasks();
            idleMock.flushAll({ timeRemainingMs : 50 });

            vi.advanceTimersByTime( 10 );
            tempPill.remove();
            await flushMicrotasks();
            idleMock.flushAll({ timeRemainingMs : 50 });
        }

        // Advance past t = 4000ms to t = 6000ms so T_settled >= 4000ms settles the entire thrash window into fn = 2
        const elapsedInWindow = ( 5 * 60 ) + ( 40 * 30 );
        vi.advanceTimersByTime( 4000 - elapsedInWindow );
        await flushMicrotasks();

        // Next window: open-then-close click-bracketed dropdown + minor 1-cell update (must NOT trigger keyframe storm or collapse menu)
        vi.advanceTimersByTime( 200 );
        menuBtn.dispatchEvent( new MouseEvent( 'click', { bubbles : true, clientX : 50, clientY : 24 }));
        const dropdown       = document.createElement( 'div' );
        dropdown.id          = 'u5-dropdown-item';
        dropdown.textContent = 'Export Audit CSV';
        dropdown.setAttribute( 'style', 'background-color: rgb(15, 23, 42); color: rgb(255, 255, 255);' );
        mockElementLayout( dropdown, { left : 20, top : 50, width : 180, height : 34 });
        document.body.appendChild( dropdown );
        await flushMicrotasks();
        vi.advanceTimersByTime( 32 );
        await flushMicrotasks();

        vi.advanceTimersByTime( 250 );
        dropdown.dispatchEvent( new MouseEvent( 'click', { bubbles : true, clientX : 50, clientY : 62 }));
        dropdown.remove();
        cells[ 0 ]!.textContent = 'Cell 0 Exported';
        await flushMicrotasks();
        vi.advanceTimersByTime( 32 );
        await flushMicrotasks();

        vi.advanceTimersByTime( 4000 );
        await flushMicrotasks();

        const thrashChunk = flushedFrames[ 1 ]!;
        const nextChunk   = flushedFrames[ 2 ]!;
        const streamCtx   = createReplayDecodeContext();

        for( const frame of flushedFrames )
        {
            ingestContiguousReplayFrame( frame, streamCtx );
        }

        const decodeCheckCtx    = createReplayDecodeContext();
        ingestContiguousReplayFrame( flushedFrames[ 0 ]!, decodeCheckCtx );
        const decodedThrash     = ingestContiguousReplayFrame( thrashChunk, decodeCheckCtx )[ 0 ]!;
        const decodedNextWindow = ingestContiguousReplayFrame( nextChunk, decodeCheckCtx )[ 0 ]!;

        const thrashStrings       = thrashChunk.s ?? [];
        const leakedOverwrittenBg = thrashStrings.some(( str ) => str.startsWith( 'rgb(101,' ));
        const hasFinalRestBg      = thrashStrings.some(( str ) => str === 'rgb(16, 185, 39)' );

        // Assert
        expect( flushedFrames.length ).toBeGreaterThanOrEqual( 3 );
        expect( leakedOverwrittenBg ).toBe( false );
        expect( hasFinalRestBg ).toBe( true );
        expect( decodedThrash.events.filter(( ev ) => ev.type === REPLAY_EVENT_TYPE.SNAPSHOT )).toHaveLength( 1 );
        expect( decodedThrash.events.filter(( ev ) => ev.type === REPLAY_EVENT_TYPE.PATCH )).toHaveLength( 0 );

        expect( decodedNextWindow.events.filter(( ev ) => ev.type === REPLAY_EVENT_TYPE.SNAPSHOT )).toHaveLength( 0 );
        expect(
            decodedNextWindow.events.some(
                ( ev ) => ev.type === REPLAY_EVENT_TYPE.PATCH && ev.upserts.some(( u ) => u.text === 'Export Audit CSV' )
            )
        ).toBe( true );
        expect(
            decodedNextWindow.events.some(
                ( ev ) => ev.type === REPLAY_EVENT_TYPE.PATCH && ev.removals.length > 0
            )
        ).toBe( true );
    });

    it( 'performs zero DOM reads during synchronous onError and pagehide unload when dirty mutations are queued 100ms before crash while keeping beacon under 60,000 bytes (U5 / KTD7 / AE4)', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const idleMock = installMockIdleCallback();
        cleanups.push(() => idleMock.restore());
        const transportSpies = createTransportSpies();
        cleanups.push(() => transportSpies.restore());

        document.body.innerHTML = `
            <button id="ae4-pay-btn" type="button" style="background-color: rgb(37, 99, 235); color: rgb(255, 255, 255);">
                Place Order
            </button>
            <div id="ae4-status" style="background-color: rgb(30, 41, 59); color: rgb(248, 250, 252);">
                Cart Ready
            </div>
        `;

        const payBtn = document.getElementById( 'ae4-pay-btn' ) as HTMLButtonElement;
        const status = document.getElementById( 'ae4-status' ) as HTMLElement;
        mockElementLayout( payBtn, { left : 20, top : 20, width : 160, height : 40 });
        mockElementLayout( status, { left : 20, top : 76, width : 320, height : 60 });

        let onErrorRecording: ReplayRecording | null = null;
        const recorder = new ReplayRecorder({
            root              : document.body,
            mode              : REPLAY_CAPTURE_MODE.CONTINUOUS,
            endpoint          : 'https://replay.example.com/u5-ae4',
            chunkIntervalMs   : 5000,
            lookaheadWindowMs : 2000,
            onError           : ( _err, rec ) => { onErrorRecording = rec }
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        // Sample a settled/staged lookahead update + click + pointer + pending throttled scroll prior to crash
        vi.advanceTimersByTime( 500 );
        status.textContent = 'Validating Payment Token';
        await flushMicrotasks();
        idleMock.flushAll({ timeRemainingMs : 16 });

        window.dispatchEvent( new MouseEvent( 'mousemove', { bubbles : true, clientX : 72, clientY : 38 }));
        payBtn.dispatchEvent( new MouseEvent( 'click', { bubbles : true, clientX : 72, clientY : 38 }));
        await flushMicrotasks();
        vi.advanceTimersByTime( 32 );
        await flushMicrotasks();

        Object.defineProperty( window, 'scrollY', { value : 180, configurable : true, writable : true });
        window.dispatchEvent( new Event( 'scroll' ));
        vi.advanceTimersByTime( 20 );
        Object.defineProperty( window, 'scrollY', { value : 260, configurable : true, writable : true });
        window.dispatchEvent( new Event( 'scroll' ));

        // Queue dirty DOM mutations 100ms before pagehide WITHOUT running idle slices
        vi.advanceTimersByTime( 850 );
        const unsampledBanner       = document.createElement( 'div' );
        unsampledBanner.textContent = 'Unsampled Dirty Mutation 100ms Before Exit';
        document.body.appendChild( unsampledBanner );
        status.style.backgroundColor = 'rgb(220, 38, 38)';
        await flushMicrotasks();
        vi.advanceTimersByTime( 100 );

        const computedStyleSpy = vi.spyOn( window, 'getComputedStyle' );
        const rectSpy          = vi.spyOn( Element.prototype, 'getBoundingClientRect' );
        const qsaSpy           = vi.spyOn( Element.prototype, 'querySelectorAll' );

        // Act
        window.dispatchEvent( new ErrorEvent( 'error', { message : 'AE4 Fatal Checkout Crash' }));
        window.dispatchEvent( new Event( 'pagehide' ));

        const beaconCall  = transportSpies.beaconCalls[ 0 ];
        const beaconBytes = beaconCall?.bodyBytes;
        const beaconFrame = beaconBytes ? await decompressReplayFrame( beaconBytes ) : null;
        const decodedExit = beaconFrame
            ? ingestContiguousReplayFrame( beaconFrame, createReplayDecodeContext())[ 0 ]!
            : null;
        const decodedOnErr = onErrorRecording ? decodeReplayFrame( onErrorRecording ) : null;

        // Assert
        expect( computedStyleSpy ).not.toHaveBeenCalled();
        expect( rectSpy ).not.toHaveBeenCalled();
        expect( qsaSpy ).not.toHaveBeenCalled();

        expect( decodedOnErr ).not.toBeNull();
        expect(
            decodedOnErr!.events.some(
                ( ev ) => ev.type === REPLAY_EVENT_TYPE.ERROR && ev.message.includes( 'AE4 Fatal Checkout Crash' )
            )
        ).toBe( true );

        expect( transportSpies.beaconCalls ).toHaveLength( 1 );
        expect( beaconBytes!.byteLength ).toBeLessThanOrEqual( DEFAULT_UNLOAD_BEACON_CAP_BYTES );
        expect( decodedExit ).not.toBeNull();
        expect(
            decodedExit!.events.some(
                ( ev ) =>
                    ( ev.type === REPLAY_EVENT_TYPE.PATCH && ev.upserts.some(( u ) => u.text === 'Validating Payment Token' )) ||
                    ( ev.type === REPLAY_EVENT_TYPE.SNAPSHOT && ev.boxes.some(( b ) => b.text === 'Validating Payment Token' ))
            )
        ).toBe( true );
        expect(
            decodedExit!.events.some(
                ( ev ) => ev.type === REPLAY_EVENT_TYPE.ERROR && ev.message.includes( 'AE4 Fatal Checkout Crash' )
            )
        ).toBe( true );
        expect( decodedExit!.events.some(( ev ) => ev.type === REPLAY_EVENT_TYPE.CLICK )).toBe( true );
        expect( decodedExit!.events.some(( ev ) => ev.type === REPLAY_EVENT_TYPE.POINTER )).toBe( true );
        expect(
            decodedExit!.events.some(( ev ) => ev.type === REPLAY_EVENT_TYPE.SCROLL && ev.scrollY === 260 )
        ).toBe( true );
    });

    it( 'drains dirty queues and force-settles the 2000ms lookahead buffer when ring-buffer settlementWindowMs fires after a runtime error (U5 / KTD7)', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const idleMock = installMockIdleCallback();
        cleanups.push(() => idleMock.restore());
        const transportSpies = createTransportSpies();
        cleanups.push(() => transportSpies.restore());

        document.body.innerHTML = `
            <button id="rb-submit" type="button" style="background-color: rgb(37, 99, 235); color: rgb(255, 255, 255);">
                Charge Card
            </button>
            <input id="rb-coupon" type="text" value="" style="background-color: rgb(255, 255, 255); color: rgb(15, 23, 42);" />
        `;

        const submitBtn = document.getElementById( 'rb-submit' ) as HTMLButtonElement;
        const couponIn  = document.getElementById( 'rb-coupon' ) as HTMLInputElement;
        mockElementLayout( submitBtn, { left : 20, top : 20, width : 160, height : 40 });
        mockElementLayout( couponIn, { left : 20, top : 76, width : 220, height : 36 });

        const recorder = new ReplayRecorder({
            root              : document.body,
            mode              : REPLAY_CAPTURE_MODE.RING_BUFFER,
            ringBufferMs      : 15000,
            lookaheadWindowMs : 2000,
            endpoint          : 'https://replay.example.com/u5-ring-clip',
            flawThresholds :
            {
                settlementWindowMs : 1000
            }
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        // Act
        vi.advanceTimersByTime( 400 );
        couponIn.value = 'SAVE20';
        couponIn.dispatchEvent( new Event( 'input', { bubbles : true }));
        submitBtn.dispatchEvent( new MouseEvent( 'click', { bubbles : true, clientX : 60, clientY : 36 }));
        window.dispatchEvent( new ErrorEvent( 'error', { message : 'Unhandled Gateway 504' }));

        // Queue a dirty crash banner 10ms before settlementWindowMs (1000ms) fires while idleMock holds idle slices un-run
        vi.advanceTimersByTime( 990 );
        const crashBanner       = document.createElement( 'div' );
        crashBanner.id          = 'rb-crash-banner';
        crashBanner.textContent = 'Payment Gateway Timeout 504';
        crashBanner.setAttribute( 'style', 'background-color: rgb(220, 38, 38); color: rgb(255, 255, 255);' );
        mockElementLayout( crashBanner, { left : 20, top : 128, width : 320, height : 48 });
        document.body.appendChild( crashBanner );
        await flushMicrotasks();

        vi.advanceTimersByTime( 10 );
        await flushMicrotasks();

        const clipBytes   = transportSpies.fetchCalls[ 0 ]?.bodyBytes;
        const clipFrame   = clipBytes ? await decompressReplayFrame( clipBytes ) : null;
        const decodedClip = clipFrame ? decodeReplayFrame( clipFrame ) : null;
        const foldedClip  = decodedClip
            ? foldEventsToState( null, decodedClip.events, Number.POSITIVE_INFINITY )
            : null;

        // Assert
        expect( idleMock.pendingCount ).toBeGreaterThanOrEqual( 0 );
        expect( transportSpies.fetchCalls ).toHaveLength( 1 );
        expect( decodedClip ).not.toBeNull();
        expect( decodedClip!.events[ 0 ]?.type ).toBe( REPLAY_EVENT_TYPE.SNAPSHOT );
        expect( decodedClip!.events.some(( ev ) => ev.type === REPLAY_EVENT_TYPE.CLICK )).toBe( true );
        expect(
            decodedClip!.events.some(( ev ) => ev.type === REPLAY_EVENT_TYPE.INPUT && ev.value === 'SAVE20' )
        ).toBe( true );
        expect(
            decodedClip!.events.some(
                ( ev ) => ev.type === REPLAY_EVENT_TYPE.ERROR && ev.message.includes( 'Unhandled Gateway 504' )
            )
        ).toBe( true );
        expect(
            [ ...( foldedClip?.boxes.values() ?? []) ].some(( box ) => box.text === 'Payment Gateway Timeout 504' )
        ).toBe( true );
    });

    it( 'encodes pagehide unload beacons against confirmed SessionDictionaryState when Chunk 1 is suspended mid-gzip or its in-flight fetch is aborted by page teardown (U5 / KTD2)', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const transportSpies = createTransportSpies();
        cleanups.push(() => transportSpies.restore());

        const restoreDelayedStreams = stubCompressionStreams({ delayMs : 600 });
        cleanups.push( restoreDelayedStreams );

        document.body.innerHTML = `
            <div id="k2-hero" style="background-color: rgb(15, 23, 42); color: rgb(248, 250, 252);">
                Confirmed Dictionary Hero
            </div>
        `;

        const hero = document.getElementById( 'k2-hero' ) as HTMLElement;
        mockElementLayout( hero, { left : 20, top : 20, width : 360, height : 80 });

        const recorder = new ReplayRecorder({
            root              : document.body,
            mode              : REPLAY_CAPTURE_MODE.CONTINUOUS,
            endpoint          : 'https://replay.example.com/u5-confirmed-dict',
            lookaheadWindowMs : 2000
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        // Act 1: Start Chunk 1 (fn = 1), leaving it suspended mid-CompressionStream('gzip') (delayMs = 600)
        const pendingChunk1 = recorder.flushChunk();
        await flushMicrotasks();

        vi.advanceTimersByTime( 250 );
        const midGzipBadge       = document.createElement( 'div' );
        midGzipBadge.id          = 'k2-mid-gzip-badge';
        midGzipBadge.textContent = 'Mid-Gzip Unload Badge';
        midGzipBadge.setAttribute( 'style', 'background-color: rgb(16, 185, 129); color: rgb(255, 255, 255);' );
        mockElementLayout( midGzipBadge, { left : 20, top : 116, width : 240, height : 40 });
        document.body.appendChild( midGzipBadge );
        recorder.flushDiff();

        window.dispatchEvent( new Event( 'pagehide' ));
        vi.advanceTimersByTime( 400 );
        await pendingChunk1;

        restoreDelayedStreams();
        cleanups.push( installMicrotaskCompressionStreams());

        const midGzipBeaconRaw     = await decompressReplayFrame( transportSpies.beaconCalls[ 0 ]!.bodyBytes! );
        const midGzipDecodeCtx     = createReplayDecodeContext();
        const midGzipDecodedFrames = ingestContiguousReplayFrame( midGzipBeaconRaw, midGzipDecodeCtx );
        const midGzipFolded        = foldEventsToState(
            null,
            midGzipDecodedFrames.flatMap(( f ) => f.events ),
            Number.POSITIVE_INFINITY
        );

        // Act 2: Reset session, let Chunk 1 finish gzip and hang in-flight inside fetch(), then fire pagehide aborting fetch
        let inFlightFetchCount = 0;
        let abortedFetchSignal : AbortSignal | undefined;
        vi.spyOn( globalThis, 'fetch' ).mockImplementation(( _input: RequestInfo | URL, init?: RequestInit ) =>
        {
            inFlightFetchCount += 1;
            abortedFetchSignal  = init?.signal ?? undefined;

            return new Promise<Response>(( _resolve, reject ) =>
            {
                init?.signal?.addEventListener( 'abort', () =>
                {
                    reject( new DOMException( 'Aborted on pagehide', 'AbortError' ));
                });
            });
        });

        recorder.clear();
        await flushMicrotasks();

        const inFlightChunk1 = recorder.flushChunk();
        await flushMicrotasks();

        vi.advanceTimersByTime( 250 );
        const midFetchBadge       = document.createElement( 'div' );
        midFetchBadge.id          = 'k2-mid-fetch-badge';
        midFetchBadge.textContent = 'Aborted-Fetch Unload Badge';
        midFetchBadge.setAttribute( 'style', 'background-color: rgb(236, 72, 153); color: rgb(255, 255, 255);' );
        mockElementLayout( midFetchBadge, { left : 20, top : 168, width : 260, height : 40 });
        document.body.appendChild( midFetchBadge );
        recorder.flushDiff();

        window.dispatchEvent( new Event( 'pagehide' ));
        await inFlightChunk1;

        // The aborted fetch may already have reached the server: fn=1 is re-sent unchanged and the tail gets fn=2
        const midFetchBeaconRaw     = await decompressReplayFrame( transportSpies.beaconCalls[ 1 ]!.bodyBytes! );
        const midFetchTailRaw       = await decompressReplayFrame( transportSpies.beaconCalls[ 2 ]!.bodyBytes! );
        const midFetchDecodeCtx     = createReplayDecodeContext();
        const midFetchFn1Frames     = ingestContiguousReplayFrame( midFetchBeaconRaw, midFetchDecodeCtx );
        const midFetchDecodedFrames = [ ...midFetchFn1Frames, ...ingestContiguousReplayFrame( midFetchTailRaw, midFetchDecodeCtx ) ];
        const fn1Texts              = midFetchFn1Frames.flatMap(( f ) => f.events ).flatMap(( ev ) => ( ev.type === REPLAY_EVENT_TYPE.SNAPSHOT ? ev.boxes : ev.type === REPLAY_EVENT_TYPE.PATCH ? ev.upserts : []).map(( b ) => b.text ));
        const midFetchFolded        = foldEventsToState(
            null,
            midFetchDecodedFrames.flatMap(( f ) => f.events ),
            Number.POSITIVE_INFINITY
        );

        // Assert
        expect( transportSpies.fetchCalls ).toHaveLength( 0 );
        expect( inFlightFetchCount ).toBe( 1 );
        expect( transportSpies.beaconCalls ).toHaveLength( 3 );

        expect( midGzipBeaconRaw.fn ).toBe( 1 );
        expect( midGzipBeaconRaw.sb ).toBeUndefined();
        expect( midGzipDecodedFrames ).toHaveLength( 1 );
        expect([ ...midGzipFolded.boxes.values() ].some(( b ) => b.text === 'Confirmed Dictionary Hero' )).toBe( true );
        expect([ ...midGzipFolded.boxes.values() ].some(( b ) => b.text === 'Mid-Gzip Unload Badge' )).toBe( true );

        expect( abortedFetchSignal?.aborted ).toBe( true );
        expect( midFetchBeaconRaw.fn ).toBe( 1 );
        expect( midFetchBeaconRaw.sb ).toBeUndefined();
        expect( midFetchTailRaw.fn ).toBe( 2 );
        expect( fn1Texts ).not.toContain( 'Aborted-Fetch Unload Badge' );
        expect( midFetchDecodedFrames ).toHaveLength( 2 );
        expect([ ...midFetchFolded.boxes.values() ].some(( b ) => b.text === 'Confirmed Dictionary Hero' )).toBe( true );
        expect([ ...midFetchFolded.boxes.values() ].some(( b ) => b.text === 'Aborted-Fetch Unload Badge' )).toBe( true );
    });

    it( 'preserves full resting box geometry across sub-80ms compacted trajectories and lookahead move pruning (#4)', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const idleMock = installMockIdleCallback();
        cleanups.push(() => idleMock.restore());

        document.body.innerHTML = `
            <div id="geom-card" style="left: 20px; top: 30px; width: 240px; height: 80px; background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);">
                Geometry Card
            </div>
        `;
        const card = document.getElementById( 'geom-card' ) as HTMLElement;
        mockElementLayout( card, { left : 20, top : 30, width : 240, height : 80 });

        const recorder = new ReplayRecorder({
            root              : document.body,
            lookaheadWindowMs : 2000
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        // Act: First emit a full geometry move in lookahead, then trigger a short <80ms x-only trajectory
        vi.advanceTimersByTime( 20 );
        mockElementLayout( card, { left : 40, top : 60, width : 320, height : 110 });
        recorder.flushDiff();

        vi.advanceTimersByTime( 10 );
        mockElementLayout( card, { left : 90, top : 60, width : 320, height : 110 });
        card.setAttribute( 'style', 'left: 90px; top: 60px; width: 320px; height: 110px; background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);' );
        await flushMicrotasks();

        vi.advanceTimersByTime( 20 );
        mockElementLayout( card, { left : 140, top : 60, width : 320, height : 110 });
        card.setAttribute( 'style', 'left: 140px; top: 60px; width: 320px; height: 110px; background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);' );
        await flushMicrotasks();
        idleMock.flushAll();

        vi.advanceTimersByTime( 300 );
        const raw     = recorder.stop();
        activeRecorder = null;
        const decoded = decodeReplayFrame( raw );
        const folded  = foldEventsToState( null, decoded.events, Number.POSITIVE_INFINITY );
        const box     = [ ...folded.boxes.values() ].find(( b ) => b.text === 'Geometry Card' );

        // Assert
        expect( box ).toBeDefined();
        expect( box?.x ).toBe( 140 );
        expect( box?.y ).toBe( 60 );
        expect( box?.w ).toBe( 320 );
        expect( box?.h ).toBe( 110 );
    });

    it( 'aborts an in-flight chunk fetch on visibilitychange hidden, re-beacons fn=1 unchanged plus the tail as fn=2 without pagehide duplication, and advances to fn=3 on return (#5)', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const transportSpies = createTransportSpies();
        cleanups.push(() => transportSpies.restore());

        let abortedSignal: AbortSignal | undefined;
        vi.spyOn( globalThis, 'fetch' ).mockImplementation(( _input: RequestInfo | URL, init?: RequestInit ) =>
        {
            abortedSignal = init?.signal ?? undefined;

            return new Promise<Response>(( _resolve, reject ) =>
            {
                init?.signal?.addEventListener( 'abort', () =>
                {
                    reject( new DOMException( 'Aborted on hidden', 'AbortError' ));
                });
            });
        });

        document.body.innerHTML = `
            <div id="vis-card" style="background-color: rgb(15, 23, 42); color: rgb(248, 250, 252);">
                Initial Visible Card
            </div>
        `;
        const card = document.getElementById( 'vis-card' ) as HTMLElement;
        mockElementLayout( card, { left : 20, top : 20, width : 280, height : 60 });

        const recorder = new ReplayRecorder({
            root              : document.body,
            mode              : REPLAY_CAPTURE_MODE.CONTINUOUS,
            endpoint          : 'https://replay.example.com/vis-abort',
            lookaheadWindowMs : 2000
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        // Act: Hang fn=1 inside fetch(), queue a pre-hide delta, then hide tab
        const inFlightFn1 = recorder.flushChunk();
        await flushMicrotasks();

        vi.advanceTimersByTime( 150 );
        card.textContent = 'Pre-HideMerged Card';
        recorder.flushDiff();

        setDocumentVisibility( 'hidden' );
        document.dispatchEvent( new Event( 'visibilitychange' ));
        await inFlightFn1;

        // Subsequent pagehide while still hidden with no new events must not duplicate fn=1
        window.dispatchEvent( new Event( 'pagehide' ));
        const beaconsAfterHiddenPagehide = transportSpies.beaconCalls.length;

        // Return to visible, mutate again, and unload via pagehide
        setDocumentVisibility( 'visible' );
        document.dispatchEvent( new Event( 'visibilitychange' ));
        vi.advanceTimersByTime( 200 );
        card.textContent = 'Post-Return Card';
        recorder.flushDiff();
        window.dispatchEvent( new Event( 'pagehide' ));

        const decodeCtx = createReplayDecodeContext();
        const beacons   = transportSpies.beaconCalls.map(( c ) => JSON.parse( c.bodyText ) as ReplayRecording );
        const frames    = beacons.map(( b ) => ingestContiguousReplayFrame( b, decodeCtx ));
        const fn1Texts  = frames[ 0 ]!.flatMap(( f ) => f.events ).flatMap(( ev ) => ( ev.type === REPLAY_EVENT_TYPE.SNAPSHOT ? ev.boxes : ev.type === REPLAY_EVENT_TYPE.PATCH ? ev.upserts : []).map(( b ) => b.text?.trim()));
        const folded    = foldEventsToState(
            null,
            frames.flat().flatMap(( f ) => f.events ),
            Number.POSITIVE_INFINITY
        );

        // Assert
        expect( abortedSignal?.aborted ).toBe( true );
        expect( beaconsAfterHiddenPagehide ).toBe( 2 );
        expect( beacons.map(( b ) => b.fn )).toEqual([ 1, 2, 3 ]);
        expect( beacons[ 0 ]!.sb ).toBeUndefined();
        expect( fn1Texts ).not.toContain( 'Pre-HideMerged Card' );
        expect( frames.map(( f ) => f.length )).toEqual([ 1, 1, 1 ]);
        expect([ ...folded.boxes.values() ].some(( b ) => b.text === 'Post-Return Card' )).toBe( true );
    });

    it( 'rolls back unconfirmed continuous events and dictionary state after a transient HTTP 503 failure so the next flush delivers a gap-free fn=2 (#6)', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());

        let failFetch = false;
        const deliveredBodies: Uint8Array[] = [];
        vi.spyOn( globalThis, 'fetch' ).mockImplementation( async ( _input: RequestInfo | URL, init?: RequestInit ) =>
        {
            if( failFetch )
            {
                return new Response( 'Service Unavailable', { status : 503 });
            }

            const body = init?.body;

            if( body instanceof Uint8Array )
            {
                deliveredBodies.push( new Uint8Array( body ));
            }
            else if( typeof body === 'string' )
            {
                deliveredBodies.push( new TextEncoder().encode( body ));
            }

            return new Response( '', { status : 200 });
        });

        document.body.innerHTML = `
            <div id="retry-card" style="background-color: rgb(15, 23, 42); color: rgb(248, 250, 252);">
                Chunk 1 Baseline
            </div>
        `;
        const card = document.getElementById( 'retry-card' ) as HTMLElement;
        mockElementLayout( card, { left : 20, top : 20, width : 280, height : 60 });

        const recorder = new ReplayRecorder({
            root     : document.body,
            mode     : REPLAY_CAPTURE_MODE.CONTINUOUS,
            endpoint : 'https://replay.example.com/transient-503'
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        // Act: Deliver fn=1, fail fn=2 with HTTP 503 across retries, then recover on next flushChunk()
        await recorder.flushChunk();

        vi.advanceTimersByTime( 200 );
        card.textContent = 'Rolled Back 503 Delta';
        card.setAttribute( 'style', 'background-color: rgb(124, 58, 237); color: rgb(255, 255, 255);' );
        recorder.flushDiff();

        failFetch = true;
        const failedPromise = recorder.flushChunk();
        await vi.advanceTimersByTimeAsync( 15000 );
        await failedPromise;

        failFetch = false;
        vi.advanceTimersByTime( 200 );
        const extraBadge       = document.createElement( 'div' );
        extraBadge.id          = 'recovered-badge';
        extraBadge.textContent = 'Recovered Post-503 Badge';
        extraBadge.setAttribute( 'style', 'background-color: rgb(16, 185, 129); color: rgb(255, 255, 255);' );
        mockElementLayout( extraBadge, { left : 20, top : 100, width : 240, height : 40 });
        document.body.appendChild( extraBadge );
        recorder.flushDiff();

        await recorder.flushChunk();

        const wire1     = await decompressReplayFrame( deliveredBodies[ 0 ]! );
        const wire2     = await decompressReplayFrame( deliveredBodies[ 1 ]! );
        const decodeCtx = createReplayDecodeContext();
        const frames1   = ingestContiguousReplayFrame( wire1, decodeCtx );
        const frames2   = ingestContiguousReplayFrame( wire2, decodeCtx );
        const folded    = foldEventsToState(
            null,
            [ ...frames1, ...frames2 ].flatMap(( f ) => f.events ),
            Number.POSITIVE_INFINITY
        );

        // Assert
        expect( deliveredBodies ).toHaveLength( 2 );
        expect( wire1.fn ).toBe( 1 );
        expect( wire2.fn ).toBe( 2 );
        expect( frames1 ).toHaveLength( 1 );
        expect( frames2 ).toHaveLength( 1 );
        expect([ ...folded.boxes.values() ].some(( b ) => b.text === 'Rolled Back 503 Delta' )).toBe( true );
        expect([ ...folded.boxes.values() ].some(( b ) => b.text === 'Recovered Post-503 Badge' )).toBe( true );
    });

    it( 'never reuses the frame number of a chunk whose upload failed with a network error (it may have reached the server) and resends it unchanged before the next chunk', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());

        let failFetch = false;
        const attempted: { body : Uint8Array, delivered : boolean }[] = [];
        vi.spyOn( globalThis, 'fetch' ).mockImplementation( async ( _input: RequestInfo | URL, init?: RequestInit ) =>
        {
            const body = init?.body;
            attempted.push({
                body      : body instanceof Uint8Array ? new Uint8Array( body ) : new TextEncoder().encode( String( body )),
                delivered : !failFetch
            });

            if( failFetch ){ throw new TypeError( 'Failed to fetch' ) }

            return new Response( '', { status : 200 });
        });

        document.body.innerHTML = `
            <div id="net-card" style="background-color: rgb(15, 23, 42); color: rgb(248, 250, 252);">
                Chunk 1 Baseline
            </div>
        `;
        const card = document.getElementById( 'net-card' ) as HTMLElement;
        mockElementLayout( card, { left : 20, top : 20, width : 280, height : 60 });

        const recorder = new ReplayRecorder({
            root     : document.body,
            mode     : REPLAY_CAPTURE_MODE.CONTINUOUS,
            endpoint : 'https://replay.example.com/network-error'
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        // Act: Deliver fn=1, lose fn=2 to a network error, then recover with a new delta on the next flushChunk()
        await recorder.flushChunk();

        vi.advanceTimersByTime( 200 );
        card.textContent = 'Possibly Stored Delta';
        recorder.flushDiff();

        failFetch = true;
        await recorder.flushChunk();

        failFetch = false;
        vi.advanceTimersByTime( 200 );
        card.textContent = 'After Network Error';
        recorder.flushDiff();

        await recorder.flushChunk();
        await vi.waitFor(() => expect( attempted.filter(( a ) => a.delivered )).toHaveLength( 3 ));

        const wires     = await Promise.all( attempted.map( async ( a ) => ({ ...a, wire : await decompressReplayFrame( a.body ) })));
        const delivered = wires.filter(( w ) => w.delivered ).map(( w ) => w.wire ).sort(( a, b ) => ( a.fn ?? 0 ) - ( b.fn ?? 0 ));
        const lost      = wires.filter(( w ) => !w.delivered ).map(( w ) => w.wire );
        const decodeCtx = createReplayDecodeContext();
        const frames    = delivered.flatMap(( w ) => ingestContiguousReplayFrame( w, decodeCtx ));
        const folded    = foldEventsToState( null, frames.flatMap(( f ) => f.events ), Number.POSITIVE_INFINITY );

        // Assert
        expect( lost.map(( w ) => w.fn )).toEqual([ 2 ]);
        expect( delivered.map(( w ) => w.fn )).toEqual([ 1, 2, 3 ]);
        expect({ e : delivered[ 1 ]!.e, s : delivered[ 1 ]!.s }).toEqual({ e : lost[ 0 ]!.e, s : lost[ 0 ]!.s });
        expect( frames ).toHaveLength( 3 );
        expect([ ...folded.boxes.values() ].some(( b ) => b.text === 'After Network Error' )).toBe( true );
    });

    it( 'extracts actual non-spin WAAPI keyframes, falls back on unsupported layout keyframes, and terminates WAAPI loops when getAnimations() empties (#9)', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const idleMock = installMockIdleCallback();
        cleanups.push(() => idleMock.restore());

        document.body.innerHTML = `
            <div id="pulse-badge" class="animate-pulse" style="background-color: rgb(37, 99, 235); color: rgb(255, 255, 255);">
                Pulsing Status
            </div>
            <div id="layout-anim" class="animate-width" style="background-color: rgb(16, 185, 129); color: rgb(255, 255, 255);">
                Expanding Bar
            </div>
        `;
        const pulseBadge = document.getElementById( 'pulse-badge' ) as HTMLElement;
        const layoutAnim = document.getElementById( 'layout-anim' ) as HTMLElement;
        mockElementLayout( pulseBadge, { left : 20, top : 20, width : 160, height : 40 });
        mockElementLayout( layoutAnim, { left : 20, top : 80, width : 160, height : 40 });

        let pulseActive = true;
        Object.defineProperty( pulseBadge, 'getAnimations', {
            configurable : true,
            value        : () =>
            {
                if( !pulseActive ){ return [] }

                return [
                    {
                        effect :
                        {
                            getComputedTiming : () => ({
                                duration   : 1200,
                                iterations : Number.POSITIVE_INFINITY,
                                direction  : 'normal'
                            }),
                            getKeyframes : () => [
                                { computedOffset : 0, opacity : '1' },
                                { computedOffset : 0.5, opacity : '0.4' },
                                { computedOffset : 1, opacity : '1' }
                            ]
                        }
                    }
                ];
            }
        });

        Object.defineProperty( layoutAnim, 'getAnimations', {
            configurable : true,
            value        : () => [
                {
                    effect :
                    {
                        getComputedTiming : () => ({
                            duration   : 1000,
                            iterations : Number.POSITIVE_INFINITY,
                            direction  : 'normal'
                        }),
                        getKeyframes : () => [
                            { computedOffset : 0, width : '100px' },
                            { computedOffset : 1, width : '220px' }
                        ]
                    }
                }
            ]
        });

        let tick = 0;
        const realGetComp = window.getComputedStyle.bind( window );
        vi.spyOn( window, 'getComputedStyle' ).mockImplementation(( el: Element, pseudo?: string | null ) =>
        {
            const base = realGetComp( el, pseudo );

            if( el === pulseBadge )
            {
                return new Proxy( base, {
                    get( target, prop, receiver )
                    {
                        if( prop === 'animationName' ){ return pulseActive ? 'pulse' : 'none' }

                        const val = Reflect.get( target, prop, receiver );

                        return typeof val === 'function' ? val.bind( target ) : val;
                    }
                });
            }

            if( el === layoutAnim )
            {
                const op = tick % 2 === 0 ? '1' : '0.5';

                return new Proxy( base, {
                    get( target, prop, receiver )
                    {
                        if( prop === 'animationName' ){ return 'growWidth' }

                        if( prop === 'opacity' ){ return op }

                        const val = Reflect.get( target, prop, receiver );

                        return typeof val === 'function' ? val.bind( target ) : val;
                    }
                });
            }

            return base;
        });

        const recorder = new ReplayRecorder({
            root              : document.body,
            lookaheadWindowMs : 500
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        // Act: Sample across 400ms, then cancel pulseBadge WAAPI loop silently without animationend
        for( let step = 0; step < 5; step++ )
        {
            tick += 1;
            vi.advanceTimersByTime( 85 );
            idleMock.flushAll();
        }

        pulseActive = false;
        vi.advanceTimersByTime( 90 );
        idleMock.flushAll();

        vi.advanceTimersByTime( 50 );
        pulseBadge.textContent = 'Settled After Pulse';
        recorder.flushDiff();

        const decoded  = decodeReplayFrame( recorder.stop());
        activeRecorder = null;
        const snap     = decoded.events.find(( ev ): ev is ReplaySnapshotEvent => ev.type === REPLAY_EVENT_TYPE.SNAPSHOT )!;
        const pulseId  = snap.boxes.find(( b ) => b.text === 'Pulsing Status' )!.id;
        const layoutId = snap.boxes.find(( b ) => b.text === 'Expanding Bar' )!.id;
        const anims    = decoded.events.filter(( ev ): ev is ReplayAnimationEvent => ev.type === REPLAY_EVENT_TYPE.ANIMATION );
        const pulseAnim  = anims.find(( a ) => a.targetId === pulseId );
        const layoutEv   = anims.find(( a ) => a.targetId === layoutId );
        const folded     = foldEventsToState( null, decoded.events, Number.POSITIVE_INFINITY );

        // Assert
        expect( pulseAnim ).toBeDefined();
        expect( pulseAnim?.keyframes.some(( kf ) => kf.opacity === '0.4' )).toBe( true );
        expect( pulseAnim?.keyframes.some(( kf ) => ( kf.transform ?? '' ).includes( 'rotate(360deg)' ))).toBe( false );
        expect( layoutEv ).toBeDefined();
        expect( layoutEv?.keyframes.some(( kf ) => ( kf.transform ?? '' ).includes( 'rotate(360deg)' ))).toBe( false );
        expect( folded.boxes.get( pulseId )?.text ).toBe( 'Settled After Pulse' );
    });

    it( 'preserves resting styleId and fires R12 dead-control when an unhovered dead button is hovered and clicked with :hover + :focus outline (#11)', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const idleMock = installMockIdleCallback();
        cleanups.push(() => idleMock.restore());

        document.body.innerHTML = `
            <button id="dead-hover-cta" type="button" style="background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);">
                Unwired Save CTA
            </button>
        `;
        const btn = document.getElementById( 'dead-hover-cta' ) as HTMLButtonElement;
        mockElementLayout( btn, { left : 24, top : 24, width : 180, height : 42 });

        let isHovered = false;
        let isFocused = false;
        const origMatches = Element.prototype.matches;
        vi.spyOn( Element.prototype, 'matches' ).mockImplementation( function( this: Element, selector: string )
        {
            if( selector === ':hover' ){ return this === btn && isHovered }

            return origMatches.call( this, selector );
        });

        const realGetComp = window.getComputedStyle.bind( window );
        vi.spyOn( window, 'getComputedStyle' ).mockImplementation(( el: Element, pseudo?: string | null ) =>
        {
            const base = realGetComp( el, pseudo );

            if( el === btn && !pseudo )
            {
                return new Proxy( base, {
                    get( target, prop, receiver )
                    {
                        if( prop === 'backgroundColor' )
                        {
                            return isHovered ? 'rgb(37, 99, 235)' : 'rgb(30, 41, 59)';
                        }

                        if( prop === 'outline' )
                        {
                            return isFocused ? '2px solid rgb(96, 165, 250)' : '';
                        }

                        const val = Reflect.get( target, prop, receiver );

                        return typeof val === 'function' ? val.bind( target ) : val;
                    }
                });
            }

            return base;
        });

        const recorder = new ReplayRecorder({
            root              : document.body,
            lookaheadWindowMs : 300
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        // Act: Hover onto button, focus + click while still :hover (before idle hover probe even runs), wait 700ms for R12
        vi.advanceTimersByTime( 40 );
        isHovered = true;
        window.dispatchEvent( new MouseEvent( 'mousemove', { bubbles : true, clientX : 60, clientY : 40 }));
        btn.dispatchEvent( new MouseEvent( 'mouseover', { bubbles : true, clientX : 60, clientY : 40 }));

        isFocused = true;
        btn.dispatchEvent( new FocusEvent( 'focusin', { bubbles : true }));
        btn.dispatchEvent( new MouseEvent( 'click', { bubbles : true, clientX : 60, clientY : 40 }));

        vi.advanceTimersByTime( 700 );
        idleMock.flushAll();

        isHovered = false;
        btn.dispatchEvent( new MouseEvent( 'mouseout', { bubbles : true, clientX : 300, clientY : 300 }));
        vi.advanceTimersByTime( 100 );
        idleMock.flushAll();

        const decoded  = decodeReplayFrame( recorder.stop());
        activeRecorder = null;
        const flaws    = decoded.events.filter(( ev ): ev is ReplayFlawEvent => ev.type === REPLAY_EVENT_TYPE.FLAW );
        const folded   = foldEventsToState( null, decoded.events, Number.POSITIVE_INFINITY );
        const finalBox = [ ...folded.boxes.values() ].find(( b ) => b.text === 'Unwired Save CTA' )!;
        const finalSt  = resolveEffectiveStyleRecord( finalBox.styleId, decoded.styles );

        // Assert
        expect( flaws.some(( f ) => f.kind === REPLAY_FLAW_KIND.DEAD_CONTROL )).toBe( true );
        expect( finalSt?.bg ).toBe( 'rgb(30, 41, 59)' );
    });

    it( 'masks an input added dynamically as type="password" and toggled to type="text" before any idle scan slice runs (#12 / CWE-532)', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const idleMock = installMockIdleCallback();
        cleanups.push(() => idleMock.restore());

        document.body.innerHTML = '<div id="login-host"></div>';
        const host = document.getElementById( 'login-host' ) as HTMLElement;
        mockElementLayout( host, { left : 0, top : 0, width : 400, height : 200 });

        const recorder = new ReplayRecorder({
            root              : document.body,
            lookaheadWindowMs : 0
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        // Act: Mount hidden container with <input type="password">, then toggle to type="text" BEFORE any idle slice runs
        const wrapper = document.createElement( 'div' );
        wrapper.setAttribute( 'style', 'display: none;' );
        const secretInput = document.createElement( 'input' );
        secretInput.id    = 'reveal-pw';
        secretInput.type  = 'password';
        secretInput.value = 's3cr3t-initial';
        mockElementLayout( wrapper, { left : 20, top : 20, width : 260, height : 48 });
        mockElementLayout( secretInput, { left : 24, top : 24, width : 220, height : 36 });
        wrapper.appendChild( secretInput );
        host.appendChild( wrapper );
        await flushMicrotasks();

        // Toggle password -> text and reveal container before idleMock ever runs
        secretInput.type = 'text';
        wrapper.setAttribute( 'style', 'display: block;' );
        await flushMicrotasks();

        secretInput.value = 's3cr3t-revealed';
        secretInput.dispatchEvent( new Event( 'input', { bubbles : true }));

        recorder.flushDiff();
        recorder.takeSnapshot();

        const raw      = recorder.stop();
        activeRecorder = null;
        const rawJson  = JSON.stringify( raw );
        const decoded  = decodeReplayFrame( raw );
        const inputEvs = decoded.events.filter(( ev ): ev is ReplayInputEvent => ev.type === REPLAY_EVENT_TYPE.INPUT );
        const snaps    = decoded.events.filter(( ev ): ev is ReplaySnapshotEvent => ev.type === REPLAY_EVENT_TYPE.SNAPSHOT );
        const lastSnap = snaps.at( -1 )!;
        const inputBox = lastSnap.boxes.find(( b ) => b.tag === 'input' );

        // Assert
        expect( rawJson ).not.toContain( 's3cr3t' );
        expect( inputEvs ).toHaveLength( 1 );
        expect( inputEvs[ 0 ]?.value ).toBe( '••••••••' );
        expect( inputBox?.value ).toBe( '••••••••' );
    });

    it( 'preserves resting styleId and records hoverStyleId when transitionend settles while element is still :hover (#20)', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const idleMock = installMockIdleCallback();
        cleanups.push(() => idleMock.restore());

        document.body.innerHTML = `
            <button id="hover-trans-btn" type="button" style="background-color: rgb(30, 41, 59); color: rgb(255, 255, 255); transition: background-color 120ms ease;">
                Hover Transition CTA
            </button>
        `;
        const btn = document.getElementById( 'hover-trans-btn' ) as HTMLButtonElement;
        mockElementLayout( btn, { left : 24, top : 24, width : 180, height : 42 });

        let isHovered     = false;
        const origMatches = Element.prototype.matches;
        vi.spyOn( Element.prototype, 'matches' ).mockImplementation( function( this: Element, selector: string )
        {
            if( selector === ':hover' ){ return this === btn && isHovered }

            return origMatches.call( this, selector );
        });

        const realGetComp = window.getComputedStyle.bind( window );
        vi.spyOn( window, 'getComputedStyle' ).mockImplementation(( el: Element, pseudo?: string | null ) =>
        {
            const base = realGetComp( el, pseudo );

            if( el === btn && !pseudo )
            {
                return new Proxy( base, {
                    get( target, prop, receiver )
                    {
                        if( prop === 'backgroundColor' )
                        {
                            return isHovered ? 'rgb(37, 99, 235)' : 'rgb(30, 41, 59)';
                        }

                        if( prop === 'transitionDuration' ){ return '120ms' }

                        const val = Reflect.get( target, prop, receiver );

                        return typeof val === 'function' ? val.bind( target ) : val;
                    }
                });
            }

            return base;
        });

        const recorder = new ReplayRecorder({
            root              : document.body,
            lookaheadWindowMs : 0
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        // Act: Hover onto button, trigger CSS transition, settle transitionend while still :hover, then mouseout without reverse transition
        vi.advanceTimersByTime( 20 );
        isHovered = true;
        window.dispatchEvent( new MouseEvent( 'mousemove', { bubbles : true, clientX : 50, clientY : 35 }));
        btn.dispatchEvent( new MouseEvent( 'mouseover', { bubbles : true, clientX : 50, clientY : 35 }));
        btn.dispatchEvent( Object.assign( new Event( 'transitionstart', { bubbles : true }), { propertyName : 'background-color' }));
        idleMock.flushAll();

        vi.advanceTimersByTime( 130 );
        btn.dispatchEvent( new Event( 'transitionend', { bubbles : true }));
        idleMock.flushAll();

        isHovered = false;
        btn.dispatchEvent( new MouseEvent( 'mouseout', { bubbles : true, clientX : 300, clientY : 300 }));
        vi.advanceTimersByTime( 50 );
        idleMock.flushAll();

        const decoded  = decodeReplayFrame( recorder.stop());
        activeRecorder = null;
        const folded   = foldEventsToState( null, decoded.events, Number.POSITIVE_INFINITY );
        const finalBox = [ ...folded.boxes.values() ].find(( b ) => b.text === 'Hover Transition CTA' )!;
        const restSt   = resolveEffectiveStyleRecord( finalBox.styleId, decoded.styles );
        const hovSt    = finalBox.hoverStyleId !== undefined
            ? resolveEffectiveStyleRecord( finalBox.hoverStyleId, decoded.styles )
            : undefined;

        // Assert
        expect( restSt?.bg ).toBe( 'rgb(30, 41, 59)' );
        expect( hovSt?.bg ).toBe( 'rgb(37, 99, 235)' );
    });

    it( 'captures scrollTop once per scroll event for stored coordinates and commits the trailing throttle timer with one live read (#22)', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const idleMock = installMockIdleCallback();
        cleanups.push(() => idleMock.restore());

        document.body.innerHTML = `
            <div id="scroll-pane" style="overflow: auto; background-color: rgb(15, 23, 42);">
                <div style="height: 600px;">Scrollable Content</div>
            </div>
        `;
        const pane = document.getElementById( 'scroll-pane' ) as HTMLElement;
        mockElementLayout( pane, { left : 0, top : 0, width : 300, height : 150 });

        let currentScrollTop = 0;
        let scrollTopReads   = 0;
        Object.defineProperty( pane, 'scrollTop', {
            configurable : true,
            get()
            {
                scrollTopReads += 1;

                return currentScrollTop;
            }
        });
        Object.defineProperty( pane, 'scrollLeft', {
            configurable : true,
            get()
            {
                return 0;
            }
        });

        const recorder = new ReplayRecorder({
            root              : document.body,
            scrollThrottleMs  : 100,
            lookaheadWindowMs : 0
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        // Act: First scroll after start executes immediately; each throttled scroll event reads scrollTop once to refresh stored coords
        currentScrollTop = 40;
        pane.dispatchEvent( new Event( 'scroll', { bubbles : true }));
        scrollTopReads = 0;

        for( const pos of [ 80, 120, 160, 200, 240 ])
        {
            vi.advanceTimersByTime( 10 );
            currentScrollTop = pos;
            pane.dispatchEvent( new Event( 'scroll', { bubbles : true }));
        }

        const readsDuringThrottledBurst = scrollTopReads;

        vi.advanceTimersByTime( 100 );
        const readsAfterTrailingTimer = scrollTopReads;

        const decoded   = decodeReplayFrame( recorder.stop());
        activeRecorder  = null;
        const scrollEvs = decoded.events.filter(( ev ): ev is ReplayScrollEvent => ev.type === REPLAY_EVENT_TYPE.SCROLL );

        // Assert
        expect( readsDuringThrottledBurst ).toBe( 5 );
        expect( readsAfterTrailingTimer ).toBe( 6 );
        expect( scrollEvs.map(( ev ) => ev.scrollY )).toEqual([ 40, 240 ]);
    });

    it( 'queues scanMicroCheckpoint overflowElements (> 48 nodes) into dirtyEls and drains them on the next idle slice (#23)', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const idleMock = installMockIdleCallback();
        cleanups.push(() => idleMock.restore());

        document.body.innerHTML = `
            <form id="micro-overflow-form" style="background-color: rgb(15, 23, 42);">
                <div id="micro-overflow-list" style="background-color: rgb(30, 41, 59);"></div>
            </form>
        `;
        const form = document.getElementById( 'micro-overflow-form' ) as HTMLFormElement;
        const list = document.getElementById( 'micro-overflow-list' ) as HTMLElement;
        mockElementLayout( form, { left : 0, top : 0, width : 400, height : 500 });
        mockElementLayout( list, { left : 0, top : 0, width : 400, height : 500 });

        const recorder = new ReplayRecorder({
            root              : document.body,
            lookaheadWindowMs : 0
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        // Act: Append 60 unvisited child items (more than DEFAULT_MICRO_CHECKPOINT_MAX_NODES) and trigger submit micro-checkpoint before MutationObserver microtasks run
        for( let i = 1; i <= 60; i++ )
        {
            const item       = document.createElement( 'div' );
            item.className   = 'micro-item';
            item.textContent = `Overflow Item ${i}`;
            item.setAttribute( 'style', 'background-color: rgb(51, 65, 85); color: rgb(255, 255, 255);' );
            mockElementLayout( item, { left : 10, top : i * 10, width : 200, height : 8 });
            list.appendChild( item );
        }

        const submitEv = new Event( 'submit', { bubbles : true, cancelable : true });
        submitEv.preventDefault();
        form.dispatchEvent( submitEv );

        vi.advanceTimersByTime( 35 );
        idleMock.flushAll();

        const decoded  = decodeReplayFrame( recorder.stop());
        activeRecorder = null;
        const folded   = foldEventsToState( null, decoded.events, Number.POSITIVE_INFINITY );
        const items    = [ ...folded.boxes.values() ].filter(( b ) => b.text?.startsWith( 'Overflow Item ' ));

        // Assert
        expect( items ).toHaveLength( 60 );
    });

    it( 'preserves third-party console.error wrappers across non-LIFO stop() and forwards calls through the captured reference (#33)', async () =>
    {
        // Arrange
        document.body.innerHTML = '<div id="con-root" style="background-color: rgb(15, 23, 42);">Console Root</div>';
        const rootEl            = document.getElementById( 'con-root' ) as HTMLElement;
        mockElementLayout( rootEl, { left : 0, top : 0, width : 200, height : 60 });

        const baseCalls: unknown[][]  = [];
        const outerCalls: unknown[][] = [];
        const origConsoleErr          = console.error;
        cleanups.push(() =>
        {
            console.error = origConsoleErr;
        });

        console.error = ( ...args: unknown[]): void =>
        {
            baseCalls.push( args );
        };

        const recorder = new ReplayRecorder({
            root                : document.body,
            captureConsoleError : true
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        const recorderInstalled = console.error;
        const outerWrapper      = ( ...args: unknown[]): void =>
        {
            outerCalls.push( args );
            recorderInstalled.apply( console, args );
        };
        console.error = outerWrapper;

        // Act: Stop recorder while outerWrapper is still active on console.error, then log an error
        recorder.stop();
        activeRecorder = null;
        console.error( 'post-stop-diagnostic', 42 );

        // Assert
        expect( console.error ).toBe( outerWrapper );
        expect( outerCalls ).toEqual([ [ 'post-stop-diagnostic', 42 ] ]);
        expect( baseCalls ).toEqual([ [ 'post-stop-diagnostic', 42 ] ]);
    });

    it( 'preserves parent initial mount before child upserts and stops lookahead PATCH pruning across element T_SCROLL (#34)', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());

        document.body.innerHTML = '<div id="la-host" style="background-color: rgb(15, 23, 42);"></div>';
        const host              = document.getElementById( 'la-host' ) as HTMLElement;
        mockElementLayout( host, { left : 0, top : 0, width : 400, height : 300 });

        const recorder = new ReplayRecorder({
            root              : document.body,
            lookaheadWindowMs : 500,
            scrollThrottleMs  : 10
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        // Act: Mount parent + child + scrollable sibling in PATCH #1, scroll sibling, then mutate parent + sibling in PATCH #2
        vi.advanceTimersByTime( 40 );
        const parentEl = document.createElement( 'div' );
        parentEl.id    = 'la-parent';
        parentEl.setAttribute( 'style', 'background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);' );
        const childEl       = document.createElement( 'span' );
        childEl.id          = 'la-child';
        childEl.textContent = 'Nested Child';
        childEl.setAttribute( 'style', 'background-color: rgb(51, 65, 85); color: rgb(255, 255, 255);' );
        parentEl.appendChild( childEl );

        const scrollEl = document.createElement( 'div' );
        scrollEl.id    = 'la-scroll';
        scrollEl.setAttribute( 'style', 'overflow: auto; background-color: rgb(37, 99, 235); color: rgb(255, 255, 255);' );
        scrollEl.textContent = 'Scrollable Box';

        mockElementLayout( parentEl, { left : 10, top : 10, width : 240, height : 80 });
        mockElementLayout( childEl, { left : 16, top : 16, width : 120, height : 28 });
        mockElementLayout( scrollEl, { left : 10, top : 100, width : 240, height : 80 });

        host.appendChild( parentEl );
        host.appendChild( scrollEl );
        await flushMicrotasks();
        recorder.flushDiff();

        vi.advanceTimersByTime( 30 );
        Object.defineProperty( scrollEl, 'scrollTop', { value : 55, configurable : true });
        scrollEl.dispatchEvent( new Event( 'scroll', { bubbles : true }));

        vi.advanceTimersByTime( 30 );
        parentEl.setAttribute( 'style', 'background-color: rgb(71, 85, 105); color: rgb(255, 255, 255);' );
        scrollEl.setAttribute( 'style', 'overflow: auto; background-color: rgb(29, 78, 216); color: rgb(255, 255, 255);' );
        await flushMicrotasks();
        recorder.flushDiff();

        const decoded  = decodeReplayFrame( recorder.stop());
        activeRecorder = null;

        const mountedIds    = new Set<number>();
        let orphanChildSeen = false;
        let scrollBeforeMt  = false;

        for( const ev of decoded.events )
        {
            if( ev.type === REPLAY_EVENT_TYPE.SNAPSHOT )
            {
                for( const b of ev.boxes ){ mountedIds.add( b.id ) }
            }
            else if( ev.type === REPLAY_EVENT_TYPE.PATCH )
            {
                for( const b of ev.upserts ){ mountedIds.add( b.id ) }

                for( const b of ev.upserts )
                {
                    if( b.text === 'Nested Child' && b.parentId !== undefined && !mountedIds.has( b.parentId ))
                    {
                        orphanChildSeen = true;
                    }
                }
            }
            else if( ev.type === REPLAY_EVENT_TYPE.SCROLL && ev.targetId !== undefined && !mountedIds.has( ev.targetId ))
            {
                scrollBeforeMt = true;
            }
        }

        // Assert
        expect( orphanChildSeen ).toBe( false );
        expect( scrollBeforeMt ).toBe( false );
    });

    it( 'returns incremental delta chunks from flushChunk() and flushClip() in sinkless continuous mode (#36)', async () =>
    {
        // Arrange
        document.body.innerHTML = '<button id="sinkless-btn" type="button" style="background-color: rgb(37, 99, 235); color: rgb(255, 255, 255);">Sinkless CTA</button>';
        const btn               = document.getElementById( 'sinkless-btn' ) as HTMLButtonElement;
        mockElementLayout( btn, { left : 16, top : 16, width : 140, height : 40 });

        const recorder = new ReplayRecorder({
            root              : document.body,
            mode              : REPLAY_CAPTURE_MODE.CONTINUOUS,
            lookaheadWindowMs : 0
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        // Act
        const chunk1 = await recorder.flushChunk();
        btn.dispatchEvent( new MouseEvent( 'click', { bubbles : true, clientX : 30, clientY : 24 }));
        const chunk2 = await recorder.flushClip();
        const chunk3 = await recorder.flushChunk();
        recorder.stop();
        activeRecorder = null;

        const ctx  = createReplayDecodeContext();
        const dec1 = chunk1 ? decodeReplayFrame( chunk1, ctx ) : null;
        const dec2 = chunk2 ? decodeReplayFrame( chunk2, ctx ) : null;

        // Assert
        expect( chunk1?.fn ).toBe( 1 );
        expect( chunk2?.fn ).toBe( 2 );
        expect( chunk3 ).toBeNull();
        expect( dec1?.events.some(( ev ) => ev.type === REPLAY_EVENT_TYPE.SNAPSHOT )).toBe( true );
        expect( dec2?.events.some(( ev ) => ev.type === REPLAY_EVENT_TYPE.CLICK )).toBe( true );
        expect( dec2?.events.some(( ev ) => ev.type === REPLAY_EVENT_TYPE.SNAPSHOT )).toBe( false );
    });

    it( 'builds non-degenerate matrix(1, 0, 0, 1, 0, 0) identity baselines and samples running CSSTransition hover targets when hovering and un-hovering a button', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());

        document.body.innerHTML = `
            <button id="hover-matrix-btn" type="button" style="background-color: rgb(37, 99, 235); color: rgb(255, 255, 255); transition: transform 150ms ease, background-color 150ms ease;">
                Hover CTA
            </button>
        `;

        const btn = document.getElementById( 'hover-matrix-btn' ) as HTMLButtonElement;
        mockElementLayout( btn, { left : 20, top : 20, width : 160, height : 40 });

        let hovered = false;
        const origMatches = btn.matches.bind( btn );
        vi.spyOn( btn, 'matches' ).mockImplementation(( sel: string ) =>
        {
            if( sel === ':hover' ){ return hovered }

            return origMatches( sel );
        });

        let activeAnims: unknown[] = [];
        ( btn as unknown as { getAnimations : () => unknown[] }).getAnimations = () => activeAnims;

        const origElementFromPoint = document.elementFromPoint;
        document.elementFromPoint  = vi.fn(() => hovered ? btn : document.body );
        cleanups.push(() => { document.elementFromPoint = origElementFromPoint });

        const recorder = new ReplayRecorder({
            root              : document.body,
            mode              : REPLAY_CAPTURE_MODE.CONTINUOUS,
            lookaheadWindowMs : 0
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        // Act
        hovered = true;
        activeAnims = [
            {
                playState          : 'running',
                transitionProperty : 'transform',
                effect :
                {
                    getKeyframes : () => [
                        { transform : 'none' },
                        { transform : 'matrix(1, 0, 0, 1, 0, -1)' }
                    ]
                }
            },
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

        window.dispatchEvent( new MouseEvent( 'mousemove', { bubbles : true, clientX : 40, clientY : 30 }));
        btn.dispatchEvent( new Event( 'transitionrun', { bubbles : true }));
        vi.advanceTimersByTime( 180 );
        btn.dispatchEvent( new Event( 'transitionend', { bubbles : true }));
        await flushMicrotasks();

        hovered = false;
        activeAnims = [
            {
                playState          : 'running',
                transitionProperty : 'transform',
                effect :
                {
                    getKeyframes : () => [
                        { transform : 'matrix(1, 0, 0, 1, 0, -1)' },
                        { transform : 'none' }
                    ]
                }
            }
        ];
        window.dispatchEvent( new MouseEvent( 'mousemove', { bubbles : true, clientX : 300, clientY : 300 }));
        btn.dispatchEvent( new Event( 'transitionrun', { bubbles : true }));
        vi.advanceTimersByTime( 180 );
        btn.dispatchEvent( new Event( 'transitionend', { bubbles : true }));
        await flushMicrotasks();

        const raw     = recorder.stop();
        activeRecorder = null;
        const decoded = decodeReplayFrame( raw );
        const anims   = decoded.events.filter(
            ( ev ): ev is ReplayAnimationEvent => ev.type === REPLAY_EVENT_TYPE.ANIMATION
        );
        const allTransforms = anims.flatMap(( a ) => a.keyframes.map(( k ) => k.transform ).filter( Boolean ));

        // Assert
        expect( anims.length ).toBeGreaterThanOrEqual( 2 );
        expect( allTransforms ).toContain( 'matrix(1, 0, 0, 1, 0, 0)' );
        expect( allTransforms ).toContain( 'matrix(1, 0, 0, 1, 0, -1)' );
        expect( allTransforms ).not.toContain( 'matrix(0, 0, 0, 0, 0, 0)' );
    });

    it( 'propagates ancestor hover state to descendant badges, aligns hover PATCH and transition timestamps with T_HOVER, and restores resting styles on mouseout', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());

        document.body.innerHTML = `
            <div id="hover-card" style="background-color: rgba(15, 23, 42, 0.72); border: 1px solid rgba(148, 163, 184, 0.2); transition: background-color 180ms ease;">
                <div id="hover-card-title" style="font-weight: 700; color: rgb(248, 250, 252);">Card 01 — Subtle Lift</div>
                <span id="hover-card-badge" style="font-weight: 700; background-color: rgba(56, 189, 248, 0.14); color: rgb(125, 211, 252); transition: background-color 180ms ease;">HOVER READY</span>
            </div>
            <div id="progress-outer" style="background-color: rgb(9, 13, 22); border: 1px solid rgb(30, 41, 59);">
                <div id="progress-fill" style="width: 35%; height: 100%; background-color: rgb(56, 189, 248); transition: width 320ms ease, background-color 320ms ease;"></div>
            </div>
        `;

        const card      = document.getElementById( 'hover-card' ) as HTMLElement;
        const title     = document.getElementById( 'hover-card-title' ) as HTMLElement;
        const badge     = document.getElementById( 'hover-card-badge' ) as HTMLElement;
        const progOuter = document.getElementById( 'progress-outer' ) as HTMLElement;
        const progFill  = document.getElementById( 'progress-fill' ) as HTMLElement;

        mockElementLayout( card, { left : 20, top : 20, width : 220, height : 96 });
        mockElementLayout( title, { left : 32, top : 32, width : 180, height : 18 });
        mockElementLayout( badge, { left : 32, top : 64, width : 92, height : 20 });
        mockElementLayout( progOuter, { left : 20, top : 140, width : 768, height : 12 });
        mockElementLayout( progFill, { left : 20, top : 140, width : 269, height : 10 });

        let cardHovered = false;
        const origCardMatches = card.matches.bind( card );
        vi.spyOn( card, 'matches' ).mockImplementation(( sel: string ) =>
        {
            if( sel === ':hover' ){ return cardHovered }

            return origCardMatches( sel );
        });

        let badgeAnims: unknown[] = [];
        let progAnims: unknown[]  = [];
        ( badge as unknown as { getAnimations : () => unknown[] }).getAnimations    = () => badgeAnims;
        ( progFill as unknown as { getAnimations : () => unknown[] }).getAnimations = () => progAnims;

        const origElementFromPoint = document.elementFromPoint;
        document.elementFromPoint  = vi.fn(() => cardHovered ? title : document.body );
        cleanups.push(() => { document.elementFromPoint = origElementFromPoint });

        const recorder = new ReplayRecorder({
            root              : document.body,
            mode              : REPLAY_CAPTURE_MODE.CONTINUOUS,
            lookaheadWindowMs : 0
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        // Act
        vi.advanceTimersByTime( 100 );
        cardHovered = true;
        badgeAnims  = [
            {
                playState          : 'running',
                transitionProperty : 'background-color',
                effect :
                {
                    getKeyframes : () => [
                        { backgroundColor : 'rgba(56, 189, 248, 0.14)' },
                        { backgroundColor : 'rgba(56, 189, 248, 0.28)' }
                    ]
                }
            }
        ];

        title.dispatchEvent( new MouseEvent( 'mouseover', { bubbles : true, clientX : 50, clientY : 40 }));
        vi.advanceTimersByTime( 16 );
        badge.dispatchEvent( new Event( 'transitionrun', { bubbles : true }));
        vi.advanceTimersByTime( 180 );
        badge.dispatchEvent( new Event( 'transitionend', { bubbles : true }));
        vi.advanceTimersByTime( 60 );
        await flushMicrotasks();

        cardHovered = false;
        badgeAnims  = [
            {
                playState          : 'running',
                transitionProperty : 'background-color',
                effect :
                {
                    getKeyframes : () => [
                        { backgroundColor : 'rgba(56, 189, 248, 0.28)' },
                        { backgroundColor : 'rgba(56, 189, 248, 0.14)' }
                    ]
                }
            }
        ];

        title.dispatchEvent( new MouseEvent( 'mouseout', { bubbles : true, relatedTarget : document.body, clientX : 400, clientY : 400 }));
        badge.dispatchEvent( new Event( 'transitionrun', { bubbles : true }));
        vi.advanceTimersByTime( 180 );
        badge.dispatchEvent( new Event( 'transitionend', { bubbles : true }));
        vi.advanceTimersByTime( 60 );
        await flushMicrotasks();

        progAnims = [
            {
                playState          : 'running',
                transitionProperty : 'width',
                effect :
                {
                    getKeyframes : () => [
                        { width : '35%' },
                        { width : '55%' }
                    ]
                }
            },
            {
                playState          : 'running',
                transitionProperty : 'background-color',
                effect :
                {
                    getKeyframes : () => [
                        { backgroundColor : 'rgb(56, 189, 248)' },
                        { backgroundColor : 'rgb(16, 185, 129)' }
                    ]
                }
            }
        ];
        progFill.dispatchEvent( new Event( 'transitionrun', { bubbles : true }));
        vi.advanceTimersByTime( 320 );
        mockElementLayout( progFill, { left : 20, top : 140, width : 423, height : 10 });
        progFill.dispatchEvent( new Event( 'transitionend', { bubbles : true }));
        vi.advanceTimersByTime( 60 );
        await flushMicrotasks();

        const raw        = recorder.stop();
        activeRecorder    = null;
        const decoded    = decodeReplayFrame( raw );
        const snap       = decoded.events.find(( ev ): ev is ReplaySnapshotEvent => ev.type === REPLAY_EVENT_TYPE.SNAPSHOT )!;
        const badgeBox   = snap.boxes.find(( b ) => b.text === 'HOVER READY' )!;
        const progBox    = snap.boxes.find(( b ) => b.h === 10 && b.w === 269 )!;
        const hovers     = decoded.events.filter(( ev ): ev is ReplayHoverEvent => ev.type === REPLAY_EVENT_TYPE.HOVER );
        const patches    = decoded.events.filter(( ev ): ev is ReplayPatchEvent => ev.type === REPLAY_EVENT_TYPE.PATCH );
        const anims      = decoded.events.filter(
            ( ev ): ev is ReplayAnimationEvent => ev.type === REPLAY_EVENT_TYPE.ANIMATION && ev.targetId === badgeBox.id
        );
        const progAnimsOut = decoded.events.filter(
            ( ev ): ev is ReplayAnimationEvent => ev.type === REPLAY_EVENT_TYPE.ANIMATION && ev.targetId === progBox.id
        );
        const firstHover  = hovers.find(( h ) => h.hoveredIds.includes( badgeBox.id ))!;
        const hoverPatch  = patches.find(( p ) => p.upserts?.some(( u ) => u.id === badgeBox.id && u.hoverStyleId !== undefined ))!;
        const badgeUpsert = hoverPatch.upserts!.find(( u ) => u.id === badgeBox.id )!;

        // Assert
        expect( firstHover ).toBeDefined();
        expect( hoverPatch.timestamp ).toBeLessThanOrEqual( firstHover.timestamp );
        expect( badgeUpsert.styleId ).toBe( badgeBox.styleId );
        expect( badgeUpsert.hoverStyleId ).not.toBe( badgeBox.styleId );
        expect( anims[ 0 ]?.timestamp ).toBe( firstHover.timestamp );
        expect( anims.length ).toBeGreaterThanOrEqual( 2 );
        expect( progAnimsOut ).toHaveLength( 1 );
        expect( progAnimsOut[ 0 ]?.keyframes[ 0 ]?.w ).toBe( 269 );
        expect( progAnimsOut[ 0 ]?.keyframes[ 1 ]?.w ).toBe( 423 );
        expect( progAnimsOut[ 0 ]?.keyframes[ 1 ]?.bg ).toBe( 'rgb(16, 185, 129)' );
    });

    it( 'emits a pending throttled window scroll from stored coordinates on pagehide without DOM reads (suppressReads)', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const idleMock = installMockIdleCallback();
        cleanups.push(() => idleMock.restore());
        const transportSpies = createTransportSpies();
        cleanups.push(() => transportSpies.restore());

        document.body.innerHTML = '<div id="scroll-unload-box" style="background-color: rgb(15, 23, 42);">Scroll Unload</div>';
        mockElementLayout( document.getElementById( 'scroll-unload-box' ) as HTMLElement, { left : 0, top : 0, width : 200, height : 40 });

        const recorder = new ReplayRecorder({
            root              : document.body,
            mode              : REPLAY_CAPTURE_MODE.CONTINUOUS,
            endpoint          : 'https://replay.example.com/scroll-unload',
            chunkIntervalMs   : 5000,
            scrollThrottleMs  : 100,
            lookaheadWindowMs : 2000
        });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        Object.defineProperty( window, 'scrollY', { value : 180, configurable : true, writable : true });
        window.dispatchEvent( new Event( 'scroll' ));
        vi.advanceTimersByTime( 20 );
        Object.defineProperty( window, 'scrollY', { value : 260, configurable : true, writable : true });
        window.dispatchEvent( new Event( 'scroll' ));

        // Live scroll position changes without a scroll event must never be read during unload
        Object.defineProperty( window, 'scrollY', { value : 999, configurable : true, writable : true });

        // Act
        window.dispatchEvent( new Event( 'pagehide' ));
        const beaconBytes = transportSpies.beaconCalls[ 0 ]?.bodyBytes;
        const beaconFrame = beaconBytes ? await decompressReplayFrame( beaconBytes ) : null;
        const decodedExit = beaconFrame
            ? ingestContiguousReplayFrame( beaconFrame, createReplayDecodeContext())[ 0 ]!
            : null;
        const scrollYs = ( decodedExit?.events ?? [])
            .filter(( ev ): ev is ReplayScrollEvent => ev.type === REPLAY_EVENT_TYPE.SCROLL )
            .map(( ev ) => ev.scrollY );

        // Assert
        expect( transportSpies.beaconCalls ).toHaveLength( 1 );
        expect( scrollYs ).toContain( 260 );
        expect( scrollYs ).not.toContain( 999 );
    });

    it( 'updates rootStyle when html color changes across scans and carries it on the exported frame', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const idleMock = installMockIdleCallback();
        cleanups.push(() => idleMock.restore());

        const html = document.documentElement;
        cleanups.push(() => html.removeAttribute( 'style' ));
        html.style.color = 'rgb(10, 20, 30)';
        document.body.innerHTML = '<div id="theme-box" style="background-color: rgb(15, 23, 42);">Theme</div>';
        mockElementLayout( document.getElementById( 'theme-box' ) as HTMLElement, { left : 0, top : 0, width : 200, height : 40 });

        const recorder = new ReplayRecorder({ root : document.body, lookaheadWindowMs : 0 });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();
        const before = decodeReplayFrame( recorder.exportRecording()).rootStyle?.color;

        // Act
        html.style.color = 'rgb(240, 240, 240)';
        await flushMicrotasks();
        idleMock.flushAll({ timeRemainingMs : 16 });
        recorder.flushDiff();
        const after = decodeReplayFrame( recorder.exportRecording()).rootStyle?.color;

        // Assert
        expect( before ).toBe( 'rgb(10, 20, 30)' );
        expect( after ).toBe( 'rgb(240, 240, 240)' );
    });

    it( 'does not call getComputedStyle synchronously on mouseover once hoverStyleId exists and defers child chain sampling to idle work', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());

        document.body.innerHTML = `
            <div id="hover-card" style="background-color: rgb(30, 41, 59);">
                <span id="hover-label" style="color: rgb(255, 255, 255);">Hover Label</span>
            </div>
        `;
        const card  = document.getElementById( 'hover-card' ) as HTMLElement;
        const label = document.getElementById( 'hover-label' ) as HTMLElement;
        mockElementLayout( card, { left : 20, top : 20, width : 200, height : 60 });
        mockElementLayout( label, { left : 24, top : 24, width : 100, height : 20 });

        const hoveredSet      = new Set<Element>();
        const origMatches     = Element.prototype.matches;
        vi.spyOn( Element.prototype, 'matches' ).mockImplementation( function( this: Element, selector: string )
        {
            return selector === ':hover' ? hoveredSet.has( this ) : origMatches.call( this, selector );
        });

        const realGetComputedStyle = window.getComputedStyle.bind( window );
        const computedSpy          = vi.spyOn( window, 'getComputedStyle' ).mockImplementation(( el: Element, pseudo?: string | null ) =>
        {
            const base = realGetComputedStyle( el, pseudo );
            const hov  = hoveredSet.has( el );

            if( !hov || ( el !== card && el !== label )){ return base }

            return new Proxy( base, {
                get( target, prop, receiver )
                {
                    if( el === card && prop === 'backgroundColor' ){ return 'rgb(59, 130, 246)' }

                    if( el === label && prop === 'color' ){ return 'rgb(250, 204, 21)' }

                    const val = Reflect.get( target, prop, receiver );

                    return typeof val === 'function' ? val.bind( target ) : val;
                }
            });
        });

        const recorder = new ReplayRecorder({ root : document.body, lookaheadWindowMs : 0 });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        hoveredSet.add( card );
        hoveredSet.add( label );
        window.dispatchEvent( new MouseEvent( 'mousemove', { bubbles : true, clientX : 30, clientY : 30 }));
        label.dispatchEvent( new MouseEvent( 'mouseover', { bubbles : true, clientX : 30, clientY : 30 }));
        vi.advanceTimersByTime( 200 );
        await flushMicrotasks();

        const warm       = decodeReplayFrame( recorder.exportRecording());
        const warmSnap   = warm.events[ 0 ] as ReplaySnapshotEvent;
        const cardId     = warmSnap.boxes.find(( b ) => b.w === 200 && b.h === 60 )!.id;
        const hoverReady = warm.events.some(( ev ) => ev.type === REPLAY_EVENT_TYPE.PATCH && ev.upserts.some(( u ) => u.id === cardId && u.hoverStyleId !== undefined ));

        // Act
        computedSpy.mockClear();
        window.dispatchEvent( new MouseEvent( 'mousemove', { bubbles : true, clientX : 31, clientY : 31 }));
        card.dispatchEvent( new MouseEvent( 'mouseover', { bubbles : true, clientX : 31, clientY : 31 }));
        const syncCalls = computedSpy.mock.calls.length;

        vi.advanceTimersByTime( 200 );
        await flushMicrotasks();
        const hovers = decodeReplayFrame( recorder.exportRecording()).events.filter(( ev ): ev is ReplayHoverEvent => ev.type === REPLAY_EVENT_TYPE.HOVER );

        // Assert
        expect( hoverReady ).toBe( true );
        expect( syncCalls ).toBe( 0 );
        expect( hovers.length ).toBeGreaterThan( 0 );
    });

    it( 'keeps both the first leaf mount "Saving…" and the later "Saved" update visible in the lookahead timeline', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());

        const idleMock = installMockIdleCallback();
        cleanups.push(() => idleMock.restore());

        document.body.innerHTML = '<div id="save-host" style="background-color: rgb(15, 23, 42);"></div>';
        const host = document.getElementById( 'save-host' ) as HTMLElement;
        mockElementLayout( host, { left : 0, top : 0, width : 300, height : 80 });

        const recorder = new ReplayRecorder({ root : document.body, lookaheadWindowMs : 2000 });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        // Act
        vi.advanceTimersByTime( 100 );
        const status       = document.createElement( 'span' );
        status.textContent = 'Saving…';
        host.appendChild( status );
        mockElementLayout( status, { left : 4, top : 4, width : 80, height : 20 });
        await flushMicrotasks();
        idleMock.flushAll({ timeRemainingMs : 16 });

        vi.advanceTimersByTime( 200 );
        status.textContent = 'Saved';
        await flushMicrotasks();
        idleMock.flushAll({ timeRemainingMs : 16 });

        const decoded = decodeReplayFrame( recorder.exportRecording());
        const patches = decoded.events.filter(( ev ): ev is ReplayPatchEvent => ev.type === REPLAY_EVENT_TYPE.PATCH );
        const mounts  = patches.flatMap(( p ) => p.upserts.map(( u ) => [ p.timestamp, u.text ] as const ));
        const saving  = mounts.find(([ , text ]) => text === 'Saving…' );
        const saved   = mounts.find(([ , text ]) => text === 'Saved' );

        // Assert
        expect( saving ).toBeDefined();
        expect( saved ).toBeDefined();
        expect( saving![ 0 ]).toBeLessThan( saved![ 0 ]);
    });

    it( 'observes known elements with ResizeObserver, dirties and rescans geometry on resize, and disconnects on stop', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const idleMock = installMockIdleCallback();
        cleanups.push(() => idleMock.restore());
        const roMock = installMockResizeObserver();
        cleanups.push(() => roMock.restore());

        document.body.innerHTML = `
            <div id="reflow-a" style="background-color: rgb(15, 23, 42);">A</div>
            <div id="reflow-b" style="background-color: rgb(30, 41, 59);">B</div>
        `;
        const boxA = document.getElementById( 'reflow-a' ) as HTMLElement;
        const boxB = document.getElementById( 'reflow-b' ) as HTMLElement;
        mockElementLayout( boxA, { left : 0, top : 0, width : 100, height : 40 });
        mockElementLayout( boxB, { left : 0, top : 40, width : 100, height : 40 });

        const recorder = new ReplayRecorder({ root : document.body, lookaheadWindowMs : 0 });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();
        const ro = roMock.instances[ 0 ]!;

        // Act
        mockElementLayout( boxA, { left : 0, top : 0, width : 100, height : 90 });
        mockElementLayout( boxB, { left : 0, top : 90, width : 100, height : 40 });
        ro.callback([{ target : boxA, contentRect : { width : 100, height : 90 }} as unknown as ResizeObserverEntry ], ro as unknown as ResizeObserver );
        idleMock.flushAll({ timeRemainingMs : 16 });
        vi.advanceTimersByTime( 100 );

        const decoded = decodeReplayFrame( recorder.exportRecording());
        const patches = decoded.events.filter(( ev ): ev is ReplayPatchEvent => ev.type === REPLAY_EVENT_TYPE.PATCH );
        const snap    = decoded.events[ 0 ] as ReplaySnapshotEvent;
        const idA     = snap.boxes.find(( b ) => b.text === 'A' )!.id;
        const idB     = snap.boxes.find(( b ) => b.text === 'B' )!.id;
        const touched = patches.flatMap(( p ) => [ ...p.upserts, ...p.moves ]);
        const observedBeforeStop = roMock.instances[ 0 ]!.observed.has( boxA );

        recorder.stop();
        activeRecorder = null;

        // Assert
        expect( roMock.instances ).toHaveLength( 1 );
        expect( observedBeforeStop ).toBe( true );
        expect( touched.some(( b ) => b.id === idA && b.h === 90 )).toBe( true );
        expect( touched.some(( b ) => b.id === idB && b.y === 90 )).toBe( true );
        expect( ro.disconnected ).toBe( true );
    });
    describe( 'P2 hover fidelity', () =>
    {
        const stubElementFromPoint = ( resolve: () => Element | null ): void =>
        {
            Object.defineProperty( document, 'elementFromPoint', { value : resolve, configurable : true, writable : true });
            cleanups.push(() => Reflect.deleteProperty( document, 'elementFromPoint' ));
        };

        it( 'clears scroll hover suppression after 200ms on a stationary pointer and re-evaluates the hover target without a mousemove', async () =>
        {
            // Arrange
            vi.useFakeTimers();
            document.body.innerHTML = '<button id="stay-btn" type="button" style="background-color: rgb(30, 41, 59);">Stay</button>';
            const btn = document.getElementById( 'stay-btn' ) as HTMLButtonElement;
            mockElementLayout( btn, { left : 20, top : 20, width : 160, height : 40 });
            stubElementFromPoint(() => btn );

            const recorder = new ReplayRecorder({ root : document.body });
            activeRecorder = recorder;
            recorder.start();
            await flushMicrotasks();
            const btnId = ( decodeReplayFrame( recorder.exportRecording()).events[ 0 ] as ReplaySnapshotEvent ).boxes.find(( b ) => b.text === 'Stay' )!.id;

            // Act
            window.dispatchEvent( new MouseEvent( 'mousemove', { bubbles : true, clientX : 50, clientY : 35 }));
            window.dispatchEvent( new Event( 'scroll' ));
            vi.advanceTimersByTime( 100 );
            const hoversWhileSuppressed = decodeReplayFrame( recorder.exportRecording()).events.filter(( ev ) => ev.type === REPLAY_EVENT_TYPE.HOVER );
            vi.advanceTimersByTime( 200 );
            const hovers = decodeReplayFrame( recorder.exportRecording()).events.filter(( ev ): ev is ReplayHoverEvent => ev.type === REPLAY_EVENT_TYPE.HOVER );

            // Assert
            expect( hoversWhileSuppressed ).toHaveLength( 0 );
            expect( hovers ).toHaveLength( 1 );
            expect( hovers[ 0 ]!.hoveredIds[ 0 ]).toBe( btnId );
        });

        it( 'evaluates hover for an element mounted under a stationary pointer without requiring another mouse event', async () =>
        {
            // Arrange
            vi.useFakeTimers();
            document.body.innerHTML = '<div id="host" style="width:300px;height:100px;background:rgb(17, 24, 39);">Host</div>';
            const host = document.getElementById( 'host' ) as HTMLElement;
            mockElementLayout( host, { left : 0, top : 0, width : 300, height : 100 });
            let underPointer: Element | null = null;
            stubElementFromPoint(() => underPointer );

            const recorder = new ReplayRecorder({ root : document.body });
            activeRecorder = recorder;
            recorder.start();
            await flushMicrotasks();
            window.dispatchEvent( new MouseEvent( 'mousemove', { bubbles : true, clientX : 40, clientY : 40 }));

            // Act
            const late = document.createElement( 'button' );
            late.textContent = 'Late';
            late.style.backgroundColor = 'rgb(30, 41, 59)';
            host.appendChild( late );
            mockElementLayout( late, { left : 20, top : 20, width : 100, height : 40 });
            underPointer = late;
            recorder.flushDiff();
            vi.advanceTimersByTime( 100 );

            const decoded = decodeReplayFrame( recorder.exportRecording());
            const folded  = foldEventsToState( null, decoded.events, Number.POSITIVE_INFINITY );
            const lateId  = [ ...folded.boxes.values() ].find(( b ) => b.text === 'Late' )?.id;
            const hovers  = decoded.events.filter(( ev ): ev is ReplayHoverEvent => ev.type === REPLAY_EVENT_TYPE.HOVER );

            // Assert
            expect( lateId ).toBeDefined();
            expect( hovers.some(( h ) => h.hoveredIds.includes( lateId! ))).toBe( true );
        });

        it( 'drops a stale hoverStyleId when the resting style changes instead of carrying it over', async () =>
        {
            // Arrange
            vi.useFakeTimers();
            document.body.innerHTML = '<button id="theme-btn" type="button" style="background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);">Theme</button>';
            const btn = document.getElementById( 'theme-btn' ) as HTMLButtonElement;
            mockElementLayout( btn, { left : 20, top : 20, width : 160, height : 40 });
            const hovered = new Set<Element>();
            const origMatches = Element.prototype.matches;
            vi.spyOn( Element.prototype, 'matches' ).mockImplementation( function( this: Element, selector: string )
            {
                return selector === ':hover' ? hovered.has( this ) : origMatches.call( this, selector );
            });
            const realGetComputedStyle = window.getComputedStyle.bind( window );
            vi.spyOn( window, 'getComputedStyle' ).mockImplementation(( el: Element, pseudo?: string | null ) =>
            {
                const base = realGetComputedStyle( el, pseudo );

                return el === btn && hovered.has( btn )
                    ? new Proxy( base, {
                        get( target, prop, receiver )
                        {
                            if( prop === 'backgroundColor' ){ return 'rgb(59, 130, 246)' }

                            const val = Reflect.get( target, prop, receiver );

                            return typeof val === 'function' ? val.bind( target ) : val;
                        }
                    })
                    : base;
            });

            const recorder = new ReplayRecorder({ root : document.body });
            activeRecorder = recorder;
            recorder.start();
            await flushMicrotasks();

            hovered.add( btn );
            window.dispatchEvent( new MouseEvent( 'mousemove', { bubbles : true, clientX : 50, clientY : 35 }));
            btn.dispatchEvent( new MouseEvent( 'mouseover', { bubbles : true, clientX : 50, clientY : 35 }));
            vi.advanceTimersByTime( 60 );
            const btnId           = ( decodeReplayFrame( recorder.exportRecording()).events[ 0 ] as ReplaySnapshotEvent ).boxes.find(( b ) => b.text === 'Theme' )!.id;
            const hoverBefore     = foldEventsToState( null, decodeReplayFrame( recorder.exportRecording()).events, Number.POSITIVE_INFINITY ).boxes.get( btnId )?.hoverStyleId;

            // Act
            hovered.delete( btn );
            btn.dispatchEvent( new MouseEvent( 'mouseout', { bubbles : true, clientX : 400, clientY : 400 }));
            vi.advanceTimersByTime( 60 );
            btn.style.backgroundColor = 'rgb(5, 150, 105)';
            recorder.flushDiff();
            vi.advanceTimersByTime( 100 );
            const after = foldEventsToState( null, decodeReplayFrame( recorder.exportRecording()).events, Number.POSITIVE_INFINITY ).boxes.get( btnId );

            // Assert
            expect( hoverBefore ).toBeGreaterThan( 0 );
            expect( after?.hoverStyleId ).toBeUndefined();
        });
    });
    it( 'dirties the outermost svg host when a descendant mutates so the leaf svg is re-serialized', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        document.body.innerHTML = '<svg id="ico" viewBox="0 0 24 24"><g id="grp"><path id="shape" d="M1 1L9 9" fill="rgb(1, 2, 3)"></path></g></svg>';
        const ico = document.getElementById( 'ico' ) as unknown as HTMLElement;
        mockElementLayout( ico, { left : 10, top : 10, width : 24, height : 24 });

        const recorder = new ReplayRecorder({ root : document.body });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();
        const snap  = decodeReplayFrame( recorder.exportRecording()).events[ 0 ] as ReplaySnapshotEvent;
        const svgId = snap.boxes.find(( b ) => b.tag === 'svg' )!.id;

        // Act
        document.getElementById( 'shape' )!.setAttribute( 'fill', 'rgb(9, 8, 7)' );
        recorder.flushDiff();
        vi.advanceTimersByTime( 100 );
        const patches = decodeReplayFrame( recorder.exportRecording()).events.filter(( ev ): ev is ReplayPatchEvent => ev.type === REPLAY_EVENT_TYPE.PATCH );
        const upsert  = patches.flatMap(( p ) => p.upserts ).find(( b ) => b.id === svgId );

        // Assert
        expect( snap.boxes.find(( b ) => b.id === svgId )?.svg ).toContain( 'rgb(1, 2, 3)' );
        expect( upsert?.svg ).toContain( 'rgb(9, 8, 7)' );
    });

    it( 'reads transition-delay from the longhand list or the second time of a shorthand clause', () =>
    {
        // Assert
        expect( readTransitionDelayMs( '0s, 0.25s' )).toBe( 250 );
        expect( readTransitionDelayMs( '120ms' )).toBe( 120 );
        expect( readTransitionDelayMs( '0s', 'opacity 0.2s ease 0.1s' )).toBe( 0 );
        expect( readTransitionDelayMs( '', 'opacity 0.2s ease 0.1s' )).toBe( 100 );
        expect( readTransitionDelayMs( '', 'opacity 0.2s ease' )).toBe( 0 );
        expect( readTransitionDelayMs( '-1s' )).toBe( 0 );
    });

    it( 'reveals a display:none hover menu that only appears through CSS :hover > .menu (no DOM mutation) by dirtying descendants of the hovered chain and scanning on the next idle slice (A)', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const idleMock = installMockIdleCallback();
        cleanups.push(() => idleMock.restore());

        document.body.innerHTML = `
            <nav id="css-nav" style="background-color: rgb(15, 23, 42); color: rgb(255, 255, 255);">
                <div id="css-nav-menu" style="background-color: rgb(30, 41, 59);">
                    <span id="css-nav-item">CSS Only Item</span>
                </div>
            </nav>
        `;

        const nav  = document.getElementById( 'css-nav' ) as HTMLElement;
        const menu = document.getElementById( 'css-nav-menu' ) as HTMLElement;
        const item = document.getElementById( 'css-nav-item' ) as HTMLElement;
        mockElementLayout( nav, { left : 0, top : 0, width : 300, height : 40 });
        mockElementLayout( menu, { left : 0, top : 40, width : 200, height : 80 });
        mockElementLayout( item, { left : 8, top : 48, width : 120, height : 20 });

        let menuOpen = false;
        const realGetComputedStyle = window.getComputedStyle.bind( window );
        vi.spyOn( window, 'getComputedStyle' ).mockImplementation(( el: Element, pseudo?: string | null ) =>
        {
            const base = realGetComputedStyle( el, pseudo );

            if( el !== menu ){ return base }

            return new Proxy( base, {
                get( target, prop, receiver )
                {
                    if( prop === 'display' ){ return menuOpen ? 'block' : 'none' }

                    const val = Reflect.get( target, prop, receiver );

                    return typeof val === 'function' ? val.bind( target ) : val;
                }
            });
        });

        const recorder = new ReplayRecorder({ root : document.body, lookaheadWindowMs : 0 });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        const before = foldEventsToState( null, decodeReplayFrame( recorder.exportRecording()).events, Number.POSITIVE_INFINITY );

        // Act: CSS flips display without touching the DOM, then the pointer enters the nav
        menuOpen = true;
        nav.dispatchEvent( new MouseEvent( 'mouseover', { bubbles : true, clientX : 10, clientY : 10 }));
        await flushMicrotasks();
        idleMock.flushAll({ timeRemainingMs : 8 });
        vi.advanceTimersByTime( 100 );
        idleMock.flushAll({ timeRemainingMs : 8 });

        const decoded  = decodeReplayFrame( recorder.stop());
        activeRecorder = null;
        const after    = foldEventsToState( null, decoded.events, Number.POSITIVE_INFINITY );

        // Assert
        expect([ ...before.boxes.values() ].some(( b ) => b.text === 'CSS Only Item' )).toBe( false );
        expect([ ...after.boxes.values() ].some(( b ) => b.text === 'CSS Only Item' )).toBe( true );
    });

    it( 'reveals a CSS-only menu nested four levels down and a sibling past the old 16-node chase, with no DOM mutation', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const idleMock = installMockIdleCallback();
        cleanups.push(() => idleMock.restore());

        document.body.innerHTML = `
            <nav id="wide-nav" style="background-color: rgb(15, 23, 42); color: rgb(255, 255, 255);">
                <div id="wide-a">
                    <div id="wide-b">
                        <div id="wide-menu" style="background-color: rgb(30, 41, 59);">
                            <span id="wide-deep">Deep CSS Item</span>
                        </div>
                    </div>
                </div>
            </nav>
        `;
        const nav = document.getElementById( 'wide-nav' ) as HTMLElement;
        mockElementLayout( nav, { left : 0, top : 0, width : 300, height : 40 });
        const hidden = new Set<Element>();
        const deep = document.getElementById( 'wide-deep' ) as HTMLElement;
        const menu = document.getElementById( 'wide-menu' ) as HTMLElement;
        hidden.add( menu );
        hidden.add( deep );
        mockElementLayout( menu, { left : 0, top : 40, width : 200, height : 36 });
        mockElementLayout( deep, { left : 8, top : 48, width : 140, height : 20 });

        for( let i = 1; i <= 20; i++ )
        {
            const item = document.createElement( 'span' );
            item.id = `wide-item-${i}`;
            item.textContent = `Wide ${i}`;
            item.style.backgroundColor = 'rgb(51, 65, 85)';
            nav.append( item );
            mockElementLayout( item, { left : 0, top : 40 + i * 24, width : 180, height : 20 });
            hidden.add( item );
        }

        let menuOpen = false;
        const realGetComputedStyle = window.getComputedStyle.bind( window );
        vi.spyOn( window, 'getComputedStyle' ).mockImplementation(( el: Element, pseudo?: string | null ) =>
        {
            const base = realGetComputedStyle( el, pseudo );

            if( menuOpen || !hidden.has( el )){ return base }

            return new Proxy( base, {
                get( target, prop, receiver )
                {
                    if( prop === 'display' ){ return 'none' }

                    const val = Reflect.get( target, prop, receiver );

                    return typeof val === 'function' ? val.bind( target ) : val;
                }
            });
        });

        const recorder = new ReplayRecorder({ root : document.body, lookaheadWindowMs : 0 });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();
        const before = foldEventsToState( null, decodeReplayFrame( recorder.exportRecording()).events, Number.POSITIVE_INFINITY );
        const textsOf = ( st: typeof before ): string[] => [ ...st.boxes.values() ].map(( b ) => b.text ?? '' );

        // Act
        menuOpen = true;
        nav.dispatchEvent( new MouseEvent( 'mouseover', { bubbles : true, clientX : 10, clientY : 10 }));
        await flushMicrotasks();
        idleMock.flushAll({ timeRemainingMs : 8 });
        vi.advanceTimersByTime( 100 );
        idleMock.flushAll({ timeRemainingMs : 8 });

        const decoded = decodeReplayFrame( recorder.stop());
        activeRecorder = null;
        const after = foldEventsToState( null, decoded.events, Number.POSITIVE_INFINITY );

        // Assert
        expect( textsOf( before )).not.toContain( 'Deep CSS Item' );
        expect( textsOf( before )).not.toContain( 'Wide 20' );
        expect( textsOf( after )).toContain( 'Deep CSS Item' );
        expect( textsOf( after )).toContain( 'Wide 20' );
    });

    it( 'dirties siblings on mousedown and Escape keydown so a CSS-dismissed menu is hidden through a micro-checkpoint without any DOM mutation or idle slice (A)', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const idleMock = installMockIdleCallback();
        cleanups.push(() => idleMock.restore());

        document.body.innerHTML = `
            <div id="dismiss-host" style="background-color: rgb(15, 23, 42); color: rgb(255, 255, 255);">
                <button id="dismiss-trigger" type="button" style="background-color: rgb(37, 99, 235);">Open</button>
                <div id="dismiss-menu" style="background-color: rgb(30, 41, 59);">Dismiss Me</div>
                <div id="esc-menu" style="background-color: rgb(51, 65, 85);">Escape Me</div>
            </div>
        `;

        const host    = document.getElementById( 'dismiss-host' ) as HTMLElement;
        const trigger = document.getElementById( 'dismiss-trigger' ) as HTMLButtonElement;
        const menu    = document.getElementById( 'dismiss-menu' ) as HTMLElement;
        const escMenu = document.getElementById( 'esc-menu' ) as HTMLElement;
        mockElementLayout( host, { left : 0, top : 0, width : 300, height : 200 });
        mockElementLayout( trigger, { left : 8, top : 8, width : 80, height : 30 });
        mockElementLayout( menu, { left : 8, top : 48, width : 160, height : 40 });
        mockElementLayout( escMenu, { left : 8, top : 100, width : 160, height : 40 });

        const closed = new Set<Element>();
        const realGetComputedStyle = window.getComputedStyle.bind( window );
        vi.spyOn( window, 'getComputedStyle' ).mockImplementation(( el: Element, pseudo?: string | null ) =>
        {
            const base = realGetComputedStyle( el, pseudo );

            if( !closed.has( el )){ return base }

            return new Proxy( base, {
                get( target, prop, receiver )
                {
                    if( prop === 'display' ){ return 'none' }

                    const val = Reflect.get( target, prop, receiver );

                    return typeof val === 'function' ? val.bind( target ) : val;
                }
            });
        });

        const recorder = new ReplayRecorder({ root : document.body, lookaheadWindowMs : 0 });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        // Act 1: mousedown dismisses the menu through CSS only
        closed.add( menu );
        trigger.dispatchEvent( new MouseEvent( 'mousedown', { bubbles : true, clientX : 20, clientY : 20 }));
        vi.advanceTimersByTime( DEFAULT_MICRO_CHECKPOINT_DEADLINE_MS );
        await flushMicrotasks();
        const afterMouseDown = foldEventsToState( null, decodeReplayFrame( recorder.exportRecording()).events, Number.POSITIVE_INFINITY );

        // Act 2: Escape dismisses the other one through CSS only
        closed.add( escMenu );
        trigger.focus();
        trigger.dispatchEvent( new KeyboardEvent( 'keydown', { bubbles : true, key : 'Escape' }));
        vi.advanceTimersByTime( DEFAULT_MICRO_CHECKPOINT_DEADLINE_MS );
        await flushMicrotasks();

        const decoded  = decodeReplayFrame( recorder.stop());
        activeRecorder = null;
        const final    = foldEventsToState( null, decoded.events, Number.POSITIVE_INFINITY );
        const texts    = ( st: typeof final ): string[] => [ ...st.boxes.values() ].filter(( b ) => !b.hidden ).map(( b ) => b.text ?? '' );

        // Assert
        expect( texts( afterMouseDown )).not.toContain( 'Dismiss Me' );
        expect( texts( afterMouseDown )).toContain( 'Escape Me' );
        expect( texts( final )).not.toContain( 'Escape Me' );
        expect( texts( final )).toContain( 'Open' );
    });

    it( 'captures a short-lived toast through the mutation-triggered micro-checkpoint before it unmounts even though requestIdleCallback never runs (B)', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const idleMock = installMockIdleCallback();
        cleanups.push(() => idleMock.restore());

        document.body.innerHTML = '<div id="toast-host" style="background-color: rgb(15, 23, 42);">Host</div>';
        const hostEl = document.getElementById( 'toast-host' ) as HTMLElement;
        mockElementLayout( hostEl, { left : 0, top : 0, width : 300, height : 100 });

        const recorder = new ReplayRecorder({ root : document.body, lookaheadWindowMs : 0 });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        // Act
        const toast       = document.createElement( 'div' );
        toast.id          = 'flash-toast';
        toast.textContent = 'Saved!';
        toast.setAttribute( 'style', 'background-color: rgb(16, 185, 129); color: rgb(255, 255, 255);' );
        mockElementLayout( toast, { left : 8, top : 110, width : 120, height : 30 });
        document.body.appendChild( toast );
        await flushMicrotasks();
        vi.advanceTimersByTime( DEFAULT_MICRO_CHECKPOINT_DEADLINE_MS );
        await flushMicrotasks();
        toast.remove();
        await flushMicrotasks();
        vi.advanceTimersByTime( 200 );

        const decoded  = decodeReplayFrame( recorder.stop());
        activeRecorder = null;
        const upserts  = decoded.events
            .filter(( ev ): ev is ReplayPatchEvent => ev.type === REPLAY_EVENT_TYPE.PATCH )
            .flatMap(( ev ) => ev.upserts );

        // Assert
        expect( idleMock.entries.every(( e ) => e.options?.timeout === DEFAULT_IDLE_CALLBACK_TIMEOUT_MS )).toBe( true );
        expect( upserts.some(( u ) => u.text === 'Saved!' )).toBe( true );
    });

    it( 'records a node that is added and removed in the same turn, then drops it on the next frame', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const idleMock = installMockIdleCallback();
        cleanups.push(() => idleMock.restore());

        document.body.innerHTML = '<div id="flash-host" style="background-color: rgb(15, 23, 42); color: rgb(255, 255, 255);">Host</div>';
        const host = document.getElementById( 'flash-host' ) as HTMLElement;
        mockElementLayout( host, { left : 0, top : 0, width : 300, height : 80 });

        const recorder = new ReplayRecorder({ root : document.body, lookaheadWindowMs : 0 });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();
        idleMock.flushAll();

        const toast = document.createElement( 'div' );
        toast.textContent = 'Same Turn';
        host.appendChild( toast );
        toast.remove();

        // Act
        await flushMicrotasks();
        const mid = decodeReplayFrame( recorder.exportRecording());
        const midUpserts = mid.events
            .filter(( ev ): ev is ReplayPatchEvent => ev.type === REPLAY_EVENT_TYPE.PATCH )
            .flatMap(( ev ) => ev.upserts );
        const flash = midUpserts.find(( b ) => b.text === 'Same Turn' );

        vi.advanceTimersByTime( 20 );
        await flushMicrotasks();
        const end = decodeReplayFrame( recorder.stop());
        activeRecorder = null;
        const removed = end.events.some(
            ( ev ) => ev.type === REPLAY_EVENT_TYPE.PATCH && flash !== undefined && ev.removals.includes( flash.id )
        );

        // Assert
        expect( flash?.text ).toBe( 'Same Turn' );
        expect( removed ).toBe( true );
    });

    it( 'emits a carrier event and ships the updated rootStyle in the next continuous chunk when body style changes mid-stream, even with no other pending events (C)', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const idleMock = installMockIdleCallback();
        cleanups.push(() => idleMock.restore());

        document.body.style.color      = 'rgb(10, 20, 30)';
        document.body.style.fontFamily = 'Inter, sans-serif';
        document.body.innerHTML        = '<div id="rs-card" style="background-color: rgb(15, 23, 42);">Root Style</div>';
        const card = document.getElementById( 'rs-card' ) as HTMLElement;
        mockElementLayout( card, { left : 0, top : 0, width : 200, height : 60 });

        const recorder = new ReplayRecorder({ root : document.body, mode : REPLAY_CAPTURE_MODE.CONTINUOUS, lookaheadWindowMs : 0 });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        const decodeCtx = createReplayDecodeContext();
        const first     = await recorder.flushChunk();
        const firstDec  = decodeReplayFrame( first!, decodeCtx );

        // Act
        document.body.style.color = 'rgb(200, 100, 50)';
        await flushMicrotasks();
        idleMock.flushAll({ timeRemainingMs : 8 });
        vi.advanceTimersByTime( 100 );

        const second    = await recorder.flushChunk();
        const secondDec = second ? decodeReplayFrame( second, decodeCtx ) : null;
        const resizes   = secondDec?.events.filter(( ev ) => ev.type === REPLAY_EVENT_TYPE.RESIZE ) ?? [];

        // Assert
        expect( firstDec.rootStyle?.color ).toBe( 'rgb(10, 20, 30)' );
        expect( second ).not.toBeNull();
        expect( second?.rs ).toBeDefined();
        expect( resizes.length ).toBeGreaterThanOrEqual( 1 );
        expect( secondDec?.rootStyle?.color ).toBe( 'rgb(200, 100, 50)' );

        document.body.removeAttribute( 'style' );
    });

    it( 'stamps a continuous frame header with the root style at the frame start and carries a mid-frame root change on the resize carrier at its real time', async () =>
    {
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const idleMock = installMockIdleCallback();
        cleanups.push(() => idleMock.restore());

        document.body.style.color = 'rgb(10, 20, 30)';
        document.body.innerHTML   = '<div id="rs-mid" style="background-color: rgb(15, 23, 42);">Root Style</div>';
        mockElementLayout( document.getElementById( 'rs-mid' ) as HTMLElement, { left : 0, top : 0, width : 200, height : 60 });

        const recorder = new ReplayRecorder({ root : document.body, mode : REPLAY_CAPTURE_MODE.CONTINUOUS, lookaheadWindowMs : 0 });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        vi.advanceTimersByTime( 1000 );
        document.body.style.color = 'rgb(200, 100, 50)';
        await flushMicrotasks();
        idleMock.flushAll({ timeRemainingMs : 8 });
        vi.advanceTimersByTime( 100 );

        const frame   = decodeReplayFrame(( await recorder.flushChunk())! );
        const carrier = frame.events.find(( ev ): ev is ReplayResizeEvent => ev.type === REPLAY_EVENT_TYPE.RESIZE && ev.rootStyle !== undefined );

        expect( frame.rootStyle?.color ).toBe( 'rgb(10, 20, 30)' );
        expect( carrier?.rootStyle?.color ).toBe( 'rgb(200, 100, 50)' );
        expect( carrier!.timestamp ).toBeGreaterThanOrEqual( 1000 );

        document.body.removeAttribute( 'style' );
    });

    it( 'keeps the root style that was active at the start after more than 64 later theme changes', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const idleMock = installMockIdleCallback();
        cleanups.push(() => idleMock.restore());

        document.body.style.color = 'rgb(0, 10, 20)';
        document.body.innerHTML   = '<div id="theme-host" style="background-color: rgb(15, 23, 42);">Theme</div>';
        mockElementLayout( document.getElementById( 'theme-host' ) as HTMLElement, { left : 0, top : 0, width : 200, height : 40 });

        const recorder = new ReplayRecorder({ root : document.body, mode : REPLAY_CAPTURE_MODE.CONTINUOUS, lookaheadWindowMs : 0 });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();
        idleMock.flushAll({ timeRemainingMs : 8 });

        // Act
        for( let i = 1; i <= 70; i++ )
        {
            vi.advanceTimersByTime( 10 );
            document.body.style.color = `rgb(${i}, 10, 20)`;
            await flushMicrotasks();
            idleMock.flushAll({ timeRemainingMs : 8 });
        }

        const frame = decodeReplayFrame( recorder.exportRecording());

        // Assert
        expect( frame.rootStyle?.color ).toBe( 'rgb(0, 10, 20)' );

        document.body.removeAttribute( 'style' );
        recorder.stop();
        activeRecorder = null;
    });

    it( 'records a node removed on the next timer, and stamps a large insert at the mutation time', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());
        const idleMock = installMockIdleCallback();
        cleanups.push(() => idleMock.restore());

        document.body.innerHTML = '<div id="menu-host" style="background-color: rgb(15, 23, 42);"></div>';
        const host = document.getElementById( 'menu-host' ) as HTMLElement;
        mockElementLayout( host, { left : 0, top : 0, width : 240, height : 800 });

        const recorder = new ReplayRecorder({ root : document.body, lookaheadWindowMs : 0 });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();
        idleMock.flushAll();

        const rafs: FrameRequestCallback[] = [];
        vi.spyOn( window, 'requestAnimationFrame' ).mockImplementation(( cb ) =>
        {
            rafs.push( cb );

            return rafs.length;
        });
        const flash = document.createElement( 'div' );
        flash.textContent = 'Toast';
        flash.style.backgroundColor = 'rgb(220, 38, 38)';
        mockElementLayout( flash, { left : 0, top : 0, width : 120, height : 32 });
        host.append( flash );
        setTimeout(() => { flash.remove() }, 0 );

        // Act
        await flushMicrotasks();

        for( const cb of rafs ){ cb( 0 ) }

        const whileAlive = decodeReplayFrame( recorder.exportRecording());
        vi.advanceTimersByTime( 20 );
        await flushMicrotasks();

        for( let i = 0; i < 60; i++ )
        {
            const item = document.createElement( 'div' );
            item.textContent = `Item ${i}`;
            item.style.backgroundColor = 'rgb(30, 41, 59)';
            mockElementLayout( item, { left : 0, top : i * 12, width : 200, height : 12 });
            host.append( item );
        }

        await flushMicrotasks();
        vi.advanceTimersByTime( 80 );
        idleMock.flushAll();
        await flushMicrotasks();
        const menu = decodeReplayFrame( recorder.exportRecording());
        const itemPatches = menu.events.filter(
            ( ev ): ev is ReplayPatchEvent =>
                ev.type === REPLAY_EVENT_TYPE.PATCH && ev.upserts.some(( b ) => ( b.text ?? '' ).startsWith( 'Item ' ))
        );
        const itemTimes = itemPatches.map(( ev ) => ev.timestamp );

        // Assert
        expect( whileAlive.events.some(
            ( ev ) => ev.type === REPLAY_EVENT_TYPE.PATCH && ev.upserts.some(( b ) => b.text === 'Toast' )
        )).toBe( true );
        expect( itemTimes.length ).toBeGreaterThan( 0 );
        expect( new Set( itemTimes ).size ).toBe( 1 );

        recorder.stop();
        activeRecorder = null;
    });

    it( 'does not mask <button> text or input[type=submit|button|reset|image] values under maskAllInputs but still masks text, email, textarea, and select values (D1)', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());

        document.body.innerHTML = `
            <form id="mask-form" style="background-color: rgb(15, 23, 42);">
                <button id="mask-btn" type="button" style="background-color: rgb(37, 99, 235);">Pay Now</button>
                <input id="mask-submit" type="submit" value="Send Order" style="background-color: rgb(16, 185, 129);" />
                <input id="mask-reset" type="reset" value="Clear All" style="background-color: rgb(239, 68, 68);" />
                <input id="mask-text" type="text" value="secret-name" style="background-color: rgb(51, 65, 85);" />
                <input id="mask-email" type="email" value="jane@example.com" style="background-color: rgb(51, 65, 85);" />
                <textarea id="mask-notes" style="background-color: rgb(51, 65, 85);">private notes</textarea>
            </form>
        `;

        for( const [ id, top ] of [ [ 'mask-form', 0 ], [ 'mask-btn', 10 ], [ 'mask-submit', 50 ], [ 'mask-reset', 90 ], [ 'mask-text', 130 ], [ 'mask-email', 170 ], [ 'mask-notes', 210 ] ] as const )
        {
            mockElementLayout( document.getElementById( id )!, { left : 0, top : top, width : id === 'mask-form' ? 300 : 200, height : id === 'mask-form' ? 300 : 30 });
        }

        const recorder = new ReplayRecorder({ root : document.body, maskAllInputs : true });
        activeRecorder = recorder;

        // Act
        recorder.start();
        await flushMicrotasks();
        const snap     = decodeReplayFrame( recorder.stop()).events[ 0 ] as ReplaySnapshotEvent;
        activeRecorder = null;
        const byTag    = ( tag: string, type?: string ) => snap.boxes.find(( b ) => b.tag === tag && ( !type || b.inputType === type ));

        // Assert
        expect( byTag( 'button' )?.text ).toBe( 'Pay Now' );
        expect( byTag( 'input', 'submit' )?.value ).toBe( 'Send Order' );
        expect( byTag( 'input', 'reset' )?.value ).toBe( 'Clear All' );
        expect( byTag( 'input', 'text' )?.value ).toBe( '••••••••' );
        expect( byTag( 'input', 'email' )?.value ).not.toContain( 'jane' );
        expect( byTag( 'textarea' )?.value ).toBe( '••••••••' );
    });

    it( 'redacts the id, classes, and data-testid from click selectors when the raw click target is masked even if the resolved retained ancestor is not (D2)', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());

        document.body.innerHTML = `
            <div id="sel-card" style="background-color: rgb(15, 23, 42);">
                <button id="acct-7" class="vip-acct" data-testid="open-acct-7" type="button" style="background-color: rgb(37, 99, 235);">
                    <span class="pii">Jane Doe</span>
                </button>
            </div>
        `;

        const card = document.getElementById( 'sel-card' ) as HTMLElement;
        const btn  = document.getElementById( 'acct-7' ) as HTMLElement;
        const pii  = document.querySelector( '.pii' ) as HTMLElement;
        mockElementLayout( card, { left : 0, top : 0, width : 300, height : 100 });
        mockElementLayout( btn, { left : 8, top : 8, width : 160, height : 40 });
        // pii has no layout box of its own: the click resolves to the unmasked retained <button> ancestor

        const recorder = new ReplayRecorder({ root : document.body, maskSelector : '.pii' });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        // Act
        pii.dispatchEvent( new MouseEvent( 'click', { bubbles : true, clientX : 20, clientY : 20 }));
        btn.dispatchEvent( new MouseEvent( 'click', { bubbles : true, clientX : 150, clientY : 20 }));
        const decoded  = decodeReplayFrame( recorder.stop());
        activeRecorder = null;
        const clicks   = decoded.events.filter(( ev ): ev is ReplayClickEvent => ev.type === REPLAY_EVENT_TYPE.CLICK );

        // Assert
        expect( clicks ).toHaveLength( 2 );
        expect( clicks[ 0 ]!.selector ).not.toContain( 'acct-7' );
        expect( clicks[ 0 ]!.selector ).not.toContain( 'vip-acct' );
        expect( clicks[ 0 ]!.selector ).not.toContain( 'open-acct-7' );
        expect( clicks[ 1 ]!.selector ).toContain( 'acct-7' );
    });

    it( 'clears parentId when a box moves to the page root without any visual change (drag-and-drop to <body>)', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());

        document.body.innerHTML = `
            <div id="dnd-panel" style="background-color: rgb(30, 41, 59);">
                <div id="dnd-card" style="background-color: rgb(37, 99, 235); color: rgb(255, 255, 255);">Card</div>
            </div>
        `;
        const panel = document.getElementById( 'dnd-panel' ) as HTMLElement;
        const card  = document.getElementById( 'dnd-card' ) as HTMLElement;
        mockElementLayout( panel, { left : 200, top : 300, width : 400, height : 200 });
        mockElementLayout( card, { left : 220, top : 320, width : 100, height : 40 });

        const recorder = new ReplayRecorder({ root : document.body });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();
        const snap    = decodeReplayFrame( recorder.exportRecording()).events[ 0 ] as ReplaySnapshotEvent;
        const cardBox = snap.boxes.find(( b ) => b.text === 'Card' )!;
        expect( cardBox.parentId ).toBeDefined();

        // Act
        document.body.appendChild( card );
        await flushMicrotasks();
        recorder.flushDiff();
        const decoded  = decodeReplayFrame( recorder.stop());
        activeRecorder = null;
        const folded   = foldEventsToState( null, decoded.events, Number.POSITIVE_INFINITY );

        // Assert
        expect( folded.boxes.get( cardBox.id )?.parentId ).toBeUndefined();
    });

    it( 'hides a box that became hidden right before a mid-session takeSnapshot() instead of keeping it open from the preserved state', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());

        document.body.innerHTML = `
            <main id="ts-page" style="background-color: rgb(241, 245, 249);">Page</main>
            <div id="ts-modal" style="background-color: rgb(255, 255, 255); color: rgb(15, 23, 42);">Modal body</div>
        `;
        const page  = document.getElementById( 'ts-page' ) as HTMLElement;
        const modal = document.getElementById( 'ts-modal' ) as HTMLElement;
        mockElementLayout( page, { left : 0, top : 0, width : 800, height : 600 });
        mockElementLayout( modal, { left : 200, top : 150, width : 400, height : 300 });

        const recorder = new ReplayRecorder({ root : document.body });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();
        const snap     = decodeReplayFrame( recorder.exportRecording()).events[ 0 ] as ReplaySnapshotEvent;
        const modalBox = snap.boxes.find(( b ) => b.text === 'Modal body' )!;
        expect( modalBox ).toBeDefined();

        // Act
        modal.style.display = 'none';
        recorder.takeSnapshot();
        const decoded  = decodeReplayFrame( recorder.stop());
        activeRecorder = null;
        const folded   = foldEventsToState( null, decoded.events, Number.POSITIVE_INFINITY );

        // Assert
        const finalModal = folded.boxes.get( modalBox.id );
        expect( finalModal === undefined || finalModal.hidden === true ).toBe( true );
    });

    it( 'masks masked and ignored descendants in contenteditable INPUT values and hides checked state of masked checkables', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());

        document.body.innerHTML = `
            <div id="editor" contenteditable="true" style="background-color: rgb(255, 255, 255);">
                <p>Patient: <span class="pii">Jane Doe</span></p>
                <div data-replay-ignore>internal note</div>
            </div>
            <fieldset class="pii"><input id="consent" type="checkbox"></fieldset>
        `;
        const editor  = document.getElementById( 'editor' ) as HTMLElement;
        const consent = document.getElementById( 'consent' ) as HTMLInputElement;
        mockElementLayout( editor, { left : 0, top : 0, width : 300, height : 100 });
        mockElementLayout( consent, { left : 0, top : 120, width : 20, height : 20 });

        const recorder = new ReplayRecorder({ root : document.body, maskSelector : '.pii' });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        // Act
        editor.dispatchEvent( new Event( 'input', { bubbles : true }));
        consent.checked = true;
        consent.dispatchEvent( new Event( 'change', { bubbles : true }));
        vi.advanceTimersByTime( 50 );
        const decoded  = decodeReplayFrame( recorder.stop());
        activeRecorder = null;
        const inputs   = decoded.events.filter(( ev ): ev is ReplayInputEvent => ev.type === REPLAY_EVENT_TYPE.INPUT );
        const wire     = JSON.stringify( decoded );

        // Assert
        expect( inputs.length ).toBeGreaterThanOrEqual( 2 );
        expect( inputs[ 0 ]!.value ).toContain( 'Patient:' );
        expect( wire ).not.toContain( 'Jane' );
        expect( wire ).not.toContain( 'internal note' );
        expect( inputs.some(( ev ) => ev.checked !== undefined )).toBe( false );
        expect( decoded.events.some(( ev ) =>
            ( ev.type === REPLAY_EVENT_TYPE.SNAPSHOT ? ev.boxes : ev.type === REPLAY_EVENT_TYPE.PATCH ? ev.upserts : [])
                .some(( b ) => b.tag === 'div' && b.value !== undefined ))).toBe( false );
        expect( decoded.events.some(( ev ) =>
            ( ev.type === REPLAY_EVENT_TYPE.SNAPSHOT ? ev.boxes : ev.type === REPLAY_EVENT_TYPE.PATCH ? ev.upserts : [])
                .some(( b ) => b.checked === true ))).toBe( false );
    });

    it( 'redacts error and console.error message bodies and stack headers (keeping the error class and frames) when maskAllInputs or maskSelector is set, and honours maskErrorMessages overrides (D3)', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());

        document.body.innerHTML = '<div id="err-card" style="background-color: rgb(15, 23, 42);">Err</div>';
        mockElementLayout( document.getElementById( 'err-card' )!, { left : 0, top : 0, width : 100, height : 40 });

        const origConsoleErr = console.error;
        console.error        = () => undefined;
        cleanups.push(() =>
        {
            console.error = origConsoleErr;
        });

        const failure = new Error( 'card 4111 for jane@example.com declined' );
        failure.stack = 'Error: card 4111 for jane@example.com declined\n    at charge (https://app.example.com/pay.js:10:5)\n    at run (https://app.example.com/main.js:2:1)';

        const run = ( opts: Record<string, unknown> ): ReplayErrorEvent[] =>
        {
            const recorder = new ReplayRecorder({ root : document.body, ...opts });
            activeRecorder = recorder;
            recorder.start();
            recorder.recordError( failure );
            console.error( 'Login failed for jane@example.com' );
            const decoded  = decodeReplayFrame( recorder.stop());
            activeRecorder = null;

            return decoded.events.filter(( ev ): ev is ReplayErrorEvent => ev.type === REPLAY_EVENT_TYPE.ERROR );
        };

        // Act
        const plain      = run({ captureConsoleError : true });
        const bySelector = run({ captureConsoleError : true, maskSelector : '.pii' });
        const byInputs   = run({ captureConsoleError : true, maskAllInputs : true });
        const optedOut   = run({ captureConsoleError : true, maskAllInputs : true, maskErrorMessages : false });
        const optedIn    = run({ captureConsoleError : true, maskErrorMessages : true });

        // Assert
        expect( plain[ 0 ]!.message ).toContain( 'jane@example.com' );
        expect( plain[ 1 ]!.message ).toBe( 'Login failed for jane@example.com' );

        for( const masked of [ bySelector, byInputs, optedIn ])
        {
            expect( masked[ 0 ]!.message.startsWith( 'Error: ' )).toBe( true );
            expect( masked[ 0 ]!.message ).not.toMatch( /jane|4111|declined/ );
            expect( masked[ 0 ]!.stack ).not.toMatch( /jane|4111|declined/ );
            expect( masked[ 0 ]!.stack ).toContain( 'at charge (https://app.example.com/pay.js:10:5)' );
            expect( masked[ 0 ]!.stack ).toContain( 'at run (https://app.example.com/main.js:2:1)' );
            expect( masked[ 1 ]!.message ).not.toMatch( /Login|jane/ );
            expect( masked[ 1 ]!.message ).toMatch( /^•+( •+)*$/ );
        }

        expect( optedOut[ 0 ]!.message ).toContain( 'jane@example.com' );
        expect( optedOut[ 1 ]!.message ).toBe( 'Login failed for jane@example.com' );
    });

    it( 'maps WAAPI filter and boxShadow transition keyframes onto the appended filter / shadow animation keys (E)', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const workerMock = installMockWorker( 'instant' );
        cleanups.push(() => workerMock.restore());

        document.body.innerHTML = `
            <button id="fx-btn" type="button" style="background-color: rgb(37, 99, 235); color: rgb(255, 255, 255); transition: filter 150ms ease, box-shadow 150ms ease;">
                Glow
            </button>
        `;

        const btn = document.getElementById( 'fx-btn' ) as HTMLButtonElement;
        mockElementLayout( btn, { left : 20, top : 20, width : 160, height : 40 });

        let hovered       = false;
        const origMatches = btn.matches.bind( btn );
        vi.spyOn( btn, 'matches' ).mockImplementation(( sel: string ) =>
        {
            if( sel === ':hover' ){ return hovered }

            return origMatches( sel );
        });

        let activeAnims: unknown[] = [];
        ( btn as unknown as { getAnimations : () => unknown[] }).getAnimations = () => activeAnims;

        const origElementFromPoint = document.elementFromPoint;
        document.elementFromPoint  = vi.fn(() => hovered ? btn : document.body );
        cleanups.push(() => { document.elementFromPoint = origElementFromPoint });

        const recorder = new ReplayRecorder({ root : document.body, mode : REPLAY_CAPTURE_MODE.CONTINUOUS, lookaheadWindowMs : 0 });
        activeRecorder = recorder;
        recorder.start();
        await flushMicrotasks();

        // Act
        hovered     = true;
        activeAnims = [
            {
                playState          : 'running',
                transitionProperty : 'filter',
                effect             : { getKeyframes : () => [ { filter : 'blur(0px)' }, { filter : 'blur(4px)' } ] }
            },
            {
                playState          : 'running',
                transitionProperty : 'box-shadow',
                effect             : { getKeyframes : () => [ { boxShadow : 'none' }, { boxShadow : '0px 4px 8px rgba(0, 0, 0, 0.4)' } ] }
            }
        ];
        window.dispatchEvent( new MouseEvent( 'mousemove', { bubbles : true, clientX : 40, clientY : 30 }));
        btn.dispatchEvent( new Event( 'transitionrun', { bubbles : true }));
        vi.advanceTimersByTime( 180 );
        btn.dispatchEvent( new Event( 'transitionend', { bubbles : true }));
        await flushMicrotasks();

        const decoded = decodeReplayFrame( recorder.stop());
        activeRecorder = null;
        const kfs     = decoded.events
            .filter(( ev ): ev is ReplayAnimationEvent => ev.type === REPLAY_EVENT_TYPE.ANIMATION )
            .flatMap(( a ) => a.keyframes );

        // Assert
        expect( kfs.map(( k ) => k.filter )).toContain( 'blur(4px)' );
        expect( kfs.map(( k ) => k.shadow )).toContain( '0px 4px 8px rgba(0, 0, 0, 0.4)' );
    });

    describe( 'pseudo-element boxes and webfont capture', () =>
    {
        const pseudoStyle = ( props: Record<string, string> ): CSSStyleDeclaration =>
            ({
                content          : 'none',
                display          : 'inline',
                visibility       : 'visible',
                opacity          : '1',
                position         : 'static',
                color            : 'rgb(10, 20, 30)',
                backgroundColor  : 'rgba(0, 0, 0, 0)',
                fontSize         : '16px',
                ...props,
                getPropertyValue : () => ''
            }) as unknown as CSSStyleDeclaration;

        it( 'records ::before as a synthetic span box, patches its text on host mutation, and removes it with the host', async () =>
        {
            // Arrange
            vi.useFakeTimers();
            const idleMock = installMockIdleCallback();
            cleanups.push(() => idleMock.restore());
            document.head.innerHTML = '<style>#badge::before{content:"x"}</style>';
            document.body.innerHTML = '<div id="badge" style="background-color: rgb(30, 41, 59);">Inbox</div>';
            const badge = document.getElementById( 'badge' ) as HTMLElement;
            mockElementLayout( badge, { left : 0, top : 0, width : 120, height : 30 });

            let content          = '"1"';
            const realComputed   = window.getComputedStyle.bind( window );
            vi.spyOn( window, 'getComputedStyle' ).mockImplementation(( el: Element, pseudo?: string | null ) =>
                ( pseudo === '::before' && el === badge ? pseudoStyle({ content : content, width : '10px', height : '12px' }) : realComputed( el )));

            const recorder = new ReplayRecorder({ root : document.body, lookaheadWindowMs : 0 });
            activeRecorder = recorder;

            // Act
            recorder.start();
            await flushMicrotasks();
            const snap     = decodeReplayFrame( recorder.exportRecording()).events[ 0 ] as ReplaySnapshotEvent;
            const host     = snap.boxes.find(( b ) => b.text === 'Inbox' )!;
            const pseudo   = snap.boxes.find(( b ) => b.parentId === host.id )!;

            content = '"2"';
            badge.setAttribute( 'data-x', '1' );
            await flushMicrotasks();
            vi.advanceTimersByTime( 50 );
            idleMock.flushAll();
            const patches = decodeReplayFrame( recorder.exportRecording()).events.filter(( ev ): ev is ReplayPatchEvent => ev.type === REPLAY_EVENT_TYPE.PATCH );

            badge.remove();
            await flushMicrotasks();
            vi.advanceTimersByTime( 50 );
            idleMock.flushAll();
            const finalState = foldEventsToState( null, decodeReplayFrame( recorder.exportRecording()).events, Number.POSITIVE_INFINITY );

            // Assert
            expect( pseudo.text ).toBe( '1' );
            expect( pseudo.tag ).toBe( 'span' );
            expect( patches.flatMap(( pt ) => pt.upserts ).some(( b ) => b.id === pseudo.id && b.text === '2' )).toBe( true );
            expect( finalState.boxes.has( pseudo.id )).toBe( false );
            expect( finalState.boxes.has( host.id )).toBe( false );
        });

        it( 'embeds sanitized CDN, same-origin, and data: @font-face rules on the first snapshot only and carries them through the fold', async () =>
        {
            // Arrange
            vi.useFakeTimers();
            document.head.innerHTML = `<style>
                @font-face { font-family: "Inter"; src: url(data:font/woff2;base64,AAAA) format("woff2"); font-weight: 400; }
                @font-face { font-family: "Remote"; src: url(https://cdn.example.net/remote.woff2); }
                @font-face { font-family: "Local"; src: url(/fonts/local.woff2); }
            </style>`;
            document.body.innerHTML = '<div id="hero" style="background-color: rgb(15, 23, 42);">Hero</div>';
            mockElementLayout( document.getElementById( 'hero' )!, { left : 0, top : 0, width : 100, height : 40 });

            const recorder = new ReplayRecorder({ root : document.body, lookaheadWindowMs : 0 });
            activeRecorder = recorder;

            // Act
            recorder.start();
            await flushMicrotasks();
            const second = recorder.takeSnapshot();
            const events = decodeReplayFrame( recorder.exportRecording()).events;
            const snaps  = events.filter(( ev ): ev is ReplaySnapshotEvent => ev.type === REPLAY_EVENT_TYPE.SNAPSHOT );
            const folded = foldEventsToState( null, events, Number.POSITIVE_INFINITY );

            // Assert
            expect( snaps[ 0 ]?.fonts ).toContain( 'font-family:"Inter"' );
            expect( snaps[ 0 ]?.fonts ).toContain( 'data:font/woff2;base64,AAAA' );
            expect( snaps[ 0 ]?.fonts ).toContain( 'http://localhost:3000/fonts/local.woff2' );
            expect( snaps[ 0 ]?.fonts ).toContain( 'https://cdn.example.net/remote.woff2' );
            expect( second.fonts ).toBeUndefined();
            expect( folded.fonts ).toBe( snaps[ 0 ]?.fonts );
        });

        it( 'evicts dynamically ignored subtrees, redacts multi-frame error stacks and meta strings under maskErrorMessages, and preserves downstream history.pushState wrappers across stop()', async () =>
        {
            // Arrange
            vi.useFakeTimers();
            const workerMock = installMockWorker( 'instant' );
            cleanups.push(() => workerMock.restore());
            const origPushState = history.pushState;
            cleanups.push(() =>
            {
                history.pushState = origPushState;
            });

            document.body.innerHTML = '<div id="dyn-secret" style="background-color: rgb(37, 99, 235);">Visible Token</div>';
            const secretEl = document.getElementById( 'dyn-secret' ) as HTMLElement;
            mockElementLayout( secretEl, { left : 0, top : 0, width : 180, height : 40 });

            const recorder = new ReplayRecorder({ root : document.body, maskAllInputs : true });
            activeRecorder = recorder;
            recorder.start();
            await flushMicrotasks();

            let wrapperSawCall = false;
            const recorderBoundPush = history.pushState;
            history.pushState = function( data: unknown, unused: string, url?: string | URL | null ): void
            {
                wrapperSawCall = true;

                return recorderBoundPush.call( this, data, unused, url );
            };

            // Act
            secretEl.setAttribute( 'data-replay-ignore', 'true' );
            await flushMicrotasks();
            const diff = recorder.flushDiff();
            const err  = new Error( 'Failed for alice@example.com' );
            err.stack  = 'Error: Failed for alice@example.com\nDetails: token=sec123\n    at checkout (https://app.example.com/pay.js:12:4)';
            const recordedErr = recorder.recordError( err, { email : 'alice@example.com', retryCount : 2 });
            recorder.stop();
            activeRecorder = null;
            history.pushState( null, '', '#after-stop' );

            // Assert
            expect( diff?.removals.length ).toBeGreaterThan( 0 );
            expect( recordedErr.message ).toBe( 'Error: ••••••••' );
            expect( recordedErr.stack ).not.toContain( 'alice@example.com' );
            expect( recordedErr.stack ).not.toContain( 'sec123' );
            expect( recordedErr.stack ).toContain( 'at checkout' );
            expect( recordedErr.meta?.email ).toBe( '••••••••' );
            expect( recordedErr.meta?.retryCount ).toBe( 2 );
            expect( wrapperSawCall ).toBe( true );
        });

        it( 'captures individual CSS translate/rotate/scale animations in WAAPI loop extraction', async () =>
        {
            // Arrange
            vi.useFakeTimers();
            const workerMock = installMockWorker( 'instant' );
            cleanups.push(() => workerMock.restore());
            const idleMock = installMockIdleCallback();
            cleanups.push(() => idleMock.restore());

            document.body.innerHTML = '<div id="rot-spinner" style="background-color: rgb(14, 165, 233);">Spin</div>';
            const el = document.getElementById( 'rot-spinner' ) as HTMLElement;
            mockElementLayout( el, { left : 20, top : 20, width : 40, height : 40 });
            const origGetCS = window.getComputedStyle.bind( window );
            vi.spyOn( window, 'getComputedStyle' ).mockImplementation(( target: Element, pseudo?: string | null ) =>
            {
                const base = origGetCS( target, pseudo );

                if( target !== el ){ return base }

                return new Proxy( base, {
                    get( obj, prop, receiver )
                    {
                        if( prop === 'animationName' ){ return 'spin-ind' }

                        const val = Reflect.get( obj, prop, receiver );

                        return typeof val === 'function' ? val.bind( obj ) : val;
                    }
                });
            });
            Object.defineProperty( el, 'getAnimations', {
                configurable : true,
                value        : () =>
                [
                    {
                        playState : 'running',
                        effect    : {
                            getComputedTiming : () => ({ duration : 1000, iterations : Infinity, direction : 'normal', easing : 'linear' }),
                            getKeyframes      : () => [
                                { offset : 0, rotate : '0deg', scale : '1' },
                                { offset : 1, rotate : '360deg', scale : '1.2' }
                            ]
                        }
                    }
                ]
            });

            const recorder = new ReplayRecorder({ root : document.body });
            activeRecorder = recorder;

            // Act
            recorder.start();
            await flushMicrotasks();

            for( let step = 0; step < 3; step++ )
            {
                vi.advanceTimersByTime( 120 );
                idleMock.flushAll();
            }

            const decoded = decodeReplayFrame( recorder.stop());
            activeRecorder = null;

            // Assert
            const anim = decoded.events.find(( ev ) => ev.type === REPLAY_EVENT_TYPE.ANIMATION );
            expect( anim ).toBeDefined();

            if( anim && anim.type === REPLAY_EVENT_TYPE.ANIMATION )
            {
                expect( anim.keyframes[ 0 ]?.transform ).toBe( 'rotate(0deg) scale(1)' );
                expect( anim.keyframes[ anim.keyframes.length - 1 ]?.transform ).toBe( 'rotate(360deg) scale(1.2)' );
            }
        });

        it( 'evicts host pseudo-boxes and dormant grandchildren on maxDormantBoxes overflow and compacts observedWeakRefs above 4096', async () =>
        {
            // Arrange
            vi.useFakeTimers();
            const workerMock = installMockWorker( 'instant' );
            cleanups.push(() => workerMock.restore());
            const idleMock = installMockIdleCallback();
            cleanups.push(() => idleMock.restore());

            const ioCallbacks: IntersectionObserverCallback[] = [];
            const origIO = window.IntersectionObserver;
            class FakeIO
            {
                observe     = vi.fn();
                unobserve   = vi.fn();
                disconnect  = vi.fn();
                takeRecords = vi.fn(() => []);
                constructor( cb: IntersectionObserverCallback ){ ioCallbacks.push( cb ) }
            }
            window.IntersectionObserver = FakeIO as unknown as typeof IntersectionObserver;
            cleanups.push(() => { window.IntersectionObserver = origIO });

            const styleEl       = document.createElement( 'style' );
            styleEl.textContent = '.has-badge::before { content: "★"; display: inline-block; width: 12px; height: 12px; background-color: rgb(250, 204, 21); }';
            document.head.appendChild( styleEl );

            document.body.innerHTML = `
                <div id="host-a" class="has-badge" style="background-color: rgb(30, 41, 59);">
                    <div id="child-a" style="background-color: rgb(51, 65, 85);">
                        <div id="grand-a" style="background-color: rgb(71, 85, 105);">Grandchild A</div>
                    </div>
                </div>
                <div id="host-b" style="background-color: rgb(30, 41, 59);">Host B</div>
                <div id="host-c" style="background-color: rgb(30, 41, 59);">Host C</div>
            `;
            const hostA  = document.getElementById( 'host-a' )!;
            const childA = document.getElementById( 'child-a' )!;
            const grandA = document.getElementById( 'grand-a' )!;
            const hostB  = document.getElementById( 'host-b' )!;
            const hostC  = document.getElementById( 'host-c' )!;

            mockElementLayout( hostA, { left : 0, top : 0, width : 200, height : 80 });
            mockElementLayout( childA, { left : 10, top : 10, width : 180, height : 60 });
            mockElementLayout( grandA, { left : 20, top : 20, width : 140, height : 30 });
            mockElementLayout( hostB, { left : 0, top : 100, width : 200, height : 40 });
            mockElementLayout( hostC, { left : 0, top : 160, width : 200, height : 40 });

            const origGetCS = window.getComputedStyle.bind( window );
            vi.spyOn( window, 'getComputedStyle' ).mockImplementation(( el: Element, pseudo?: string | null ) =>
            {
                if( el === hostA && pseudo === '::before' )
                {
                    return {
                        content         : '"★"',
                        display         : 'inline-block',
                        width           : '12px',
                        height          : '12px',
                        backgroundColor : 'rgb(250, 204, 21)',
                        color           : 'rgb(0, 0, 0)',
                        getPropertyValue : () => ''
                    } as unknown as CSSStyleDeclaration;
                }

                if( pseudo )
                {
                    return { content : 'none', getPropertyValue : () => '' } as unknown as CSSStyleDeclaration;
                }

                return origGetCS( el );
            });

            const recorder = new ReplayRecorder({ root : document.body, maxDormantBoxes : 2 });
            activeRecorder = recorder;
            recorder.start();
            await flushMicrotasks();

            const snap = decodeReplayFrame( recorder.exportRecording()).events[ 0 ] as ReplaySnapshotEvent;
            const pseudoBox = snap.boxes.find(( b ) => b.text === '★' );
            const grandBox  = snap.boxes.find(( b ) => b.text === 'Grandchild A' );
            expect( pseudoBox ).toBeDefined();
            expect( grandBox ).toBeDefined();

            // Act: mark grandA, childA, hostA dormant (in order: hostA oldest -> then hostB pushes dormant > 2)
            const fireIO = ( targets: Element[]): void =>
            {
                const cb = ioCallbacks[ ioCallbacks.length - 1 ]!;
                cb( targets.map(( target ) => ({ target, isIntersecting : false } as IntersectionObserverEntry )), {} as IntersectionObserver );
            };
            fireIO([ hostA, childA, grandA, hostB ]);
            vi.advanceTimersByTime( 2200 );
            await flushMicrotasks();

            const decoded = decodeReplayFrame( recorder.stop());
            activeRecorder = null;
            const allRemovals = decoded.events
                .filter(( ev ): ev is ReplayPatchEvent => ev.type === REPLAY_EVENT_TYPE.PATCH )
                .flatMap(( ev ) => ev.removals );

            // Assert: evicting hostA also evicted its pseudo-box and dormant descendant grandA
            expect( allRemovals ).toContain( pseudoBox!.id );
            expect( allRemovals ).toContain( grandBox!.id );
        });

        it( 'syncs deselected sibling radios across different wrappers on change and resyncs form controls on form.reset()', async () =>
        {
            // Arrange
            vi.useFakeTimers();
            const workerMock = installMockWorker( 'instant' );
            cleanups.push(() => workerMock.restore());
            const idleMock = installMockIdleCallback();
            cleanups.push(() => idleMock.restore());

            document.body.innerHTML = `
                <form id="pref-form">
                    <div class="wrap-a"><input id="r-a" type="radio" name="plan" value="a" checked /></div>
                    <div class="wrap-b"><input id="r-b" type="radio" name="plan" value="b" /></div>
                    <input id="note" type="text" value="initial" />
                </form>
            `;
            const form = document.getElementById( 'pref-form' ) as HTMLFormElement;
            const rA   = document.getElementById( 'r-a' ) as HTMLInputElement;
            const rB   = document.getElementById( 'r-b' ) as HTMLInputElement;
            const note = document.getElementById( 'note' ) as HTMLInputElement;

            mockElementLayout( form, { left : 0, top : 0, width : 300, height : 160 });
            mockElementLayout( rA, { left : 10, top : 10, width : 16, height : 16 });
            mockElementLayout( rB, { left : 10, top : 40, width : 16, height : 16 });
            mockElementLayout( note, { left : 10, top : 70, width : 180, height : 32 });

            const recorder = new ReplayRecorder({ root : document.body });
            activeRecorder = recorder;
            recorder.start();
            await flushMicrotasks();

            // Act 1: select radio B in a different wrapper (deselects radio A)
            rB.checked = true;
            rA.checked = false;
            rB.dispatchEvent( new Event( 'change', { bubbles : true }));

            // Act 2: mutate text input then reset form
            note.value = 'edited';
            note.dispatchEvent( new Event( 'input', { bubbles : true }));
            vi.advanceTimersByTime( 50 );
            form.reset();
            await flushMicrotasks();
            vi.advanceTimersByTime( 2200 );
            await flushMicrotasks();

            const decoded = decodeReplayFrame( recorder.stop());
            activeRecorder = null;
            const inputs = decoded.events.filter(( ev ) => ev.type === REPLAY_EVENT_TYPE.INPUT );
            const snap   = decoded.events[ 0 ] as ReplaySnapshotEvent;
            const rAId   = snap.boxes.find(( b ) => b.tag === 'input' && b.y === 10 )?.id;
            const rBId   = snap.boxes.find(( b ) => b.tag === 'input' && b.y === 40 )?.id;
            const noteId = snap.boxes.find(( b ) => b.tag === 'input' && b.y === 70 )?.id;

            // Assert: rA received checked:false on cross-wrapper change, and form.reset() restored rA=true, rB=false, note='initial'
            const rAEvents   = inputs.filter(( ev ) => ev.targetId === rAId );
            const rBEvents   = inputs.filter(( ev ) => ev.targetId === rBId );
            const noteEvents = inputs.filter(( ev ) => ev.targetId === noteId );

            expect( rAEvents.some(( ev ) => ev.checked === false )).toBe( true );
            expect( rAEvents[ rAEvents.length - 1 ]?.checked ).toBe( true );
            expect( rBEvents[ rBEvents.length - 1 ]?.checked ).toBe( false );
            expect( noteEvents[ noteEvents.length - 1 ]?.value ).toBe( 'initial' );
        });

        it( 'safely instantiates and takes snapshots when document.body is null without throwing TypeError', () =>
        {
            // Arrange
            const origBodyDesc = Object.getOwnPropertyDescriptor( Document.prototype, 'body' );
            Object.defineProperty( document, 'body', { configurable : true, get : () => null });
            cleanups.push(() =>
            {
                if( origBodyDesc ){ Object.defineProperty( document, 'body', origBodyDesc ) }
                else { delete ( document as unknown as { body? : unknown }).body }
            });

            // Act & Assert
            const recorder = new ReplayRecorder();
            activeRecorder = recorder;
            expect(() => recorder.start()).not.toThrow();
            expect(() => recorder.takeSnapshot()).not.toThrow();
            recorder.stop();
            activeRecorder = null;
        });

        it( 'refreshes collected @font-face CSS on document.fonts loadingdone and removes the listener on stop()', async () =>
        {
            // Arrange
            vi.useFakeTimers();
            const origFontsDesc = Object.getOwnPropertyDescriptor( document, 'fonts' );
            const fontTarget    = new EventTarget();
            const faces         = [ { family : 'Initial', status : 'loaded' }, { family : 'LazyFont', status : 'unloaded' } ];
            const addSpy        = vi.spyOn( fontTarget, 'addEventListener' );
            const removeSpy     = vi.spyOn( fontTarget, 'removeEventListener' );

            Object.defineProperty( fontTarget, 'forEach',
            {
                configurable : true,
                value        : ( cb: ( face: { family : string, status : string }) => void ) => faces.forEach( cb )
            });
            Object.defineProperty( document, 'fonts', { configurable : true, value : fontTarget });
            cleanups.push(() =>
            {
                if( origFontsDesc ){ Object.defineProperty( document, 'fonts', origFontsDesc ) }
                else { delete ( document as unknown as { fonts? : unknown }).fonts }
            });

            document.head.innerHTML = `<style>
                @font-face { font-family: "Initial"; src: url(data:font/woff2;base64,AAAA) format("woff2"); }
                @font-face { font-family: "LazyFont"; src: url(data:font/woff2;base64,BBBB) format("woff2"); }
            </style>`;
            document.body.innerHTML = '<div id="font-hero" style="background-color: rgb(15, 23, 42);">Hero</div>';
            mockElementLayout( document.getElementById( 'font-hero' )!, { left : 0, top : 0, width : 100, height : 40 });

            const recorder = new ReplayRecorder({ root : document.body, lookaheadWindowMs : 0 });
            activeRecorder = recorder;

            // Act
            recorder.start();
            await flushMicrotasks();

            faces[ 1 ]!.status = 'loaded';
            vi.advanceTimersByTime( 50 );
            fontTarget.dispatchEvent( new Event( 'loadingdone' ));
            fontTarget.dispatchEvent( new Event( 'loadingdone' ));

            const events = decodeReplayFrame( recorder.exportRecording()).events;
            const snaps  = events.filter(( ev ): ev is ReplaySnapshotEvent => ev.type === REPLAY_EVENT_TYPE.SNAPSHOT );
            const folded = foldEventsToState( null, events, Number.POSITIVE_INFINITY );

            recorder.stop();
            activeRecorder = null;

            // Assert
            expect( addSpy ).toHaveBeenCalledWith( 'loadingdone', expect.any( Function ));
            expect( removeSpy ).toHaveBeenCalledWith( 'loadingdone', expect.any( Function ), undefined );
            expect( snaps.length ).toBe( 2 );
            expect( snaps[ 0 ]?.fonts ).toContain( 'font-family:"Initial"' );
            expect( snaps[ 0 ]?.fonts ).not.toContain( 'font-family:"LazyFont"' );
            expect( snaps[ 1 ]?.preserveDormant ).toBe( true );
            expect( snaps[ 1 ]?.fonts ).toContain( 'font-family:"LazyFont"' );
            expect( folded.fonts ).toContain( 'font-family:"LazyFont"' );
            expect( folded.boxes.size ).toBeGreaterThan( 0 );
        });

        it( 'handles rage-click flaw escalation without Array.prototype.findLast (Safari < 15.4)', async () =>
        {
            // Arrange
            vi.useFakeTimers();
            const origFindLastDesc = Object.getOwnPropertyDescriptor( Array.prototype, 'findLast' );
            Object.defineProperty( Array.prototype, 'findLast', { configurable : true, writable : true, value : undefined });
            cleanups.push(() =>
            {
                if( origFindLastDesc ){ Object.defineProperty( Array.prototype, 'findLast', origFindLastDesc ) }
                else { delete ( Array.prototype as unknown as { findLast? : unknown }).findLast }
            });

            document.body.innerHTML = '<div id="rage-card" style="background-color: rgb(37, 99, 235);">Pay</div>';
            const card = document.getElementById( 'rage-card' ) as HTMLElement;
            mockElementLayout( card, { left : 20, top : 20, width : 100, height : 40 });

            const recorder = new ReplayRecorder({ root : document.body, lookaheadWindowMs : 0 });
            activeRecorder = recorder;
            recorder.start();
            await flushMicrotasks();

            // Act
            for( let i = 0; i < 5; i++ )
            {
                vi.advanceTimersByTime( 80 );
                card.dispatchEvent( new MouseEvent( 'click', { bubbles : true, clientX : 50, clientY : 35 }));
            }

            const decoded = decodeReplayFrame( recorder.stop());
            activeRecorder = null;
            const rageFlaw = decoded.events.find(
                ( ev ): ev is ReplayFlawEvent => ev.type === REPLAY_EVENT_TYPE.FLAW && ev.kind === REPLAY_FLAW_KIND.REPEATED_NON_CLICKABLE
            );

            // Assert
            expect( rageFlaw ).toBeDefined();
            expect( rageFlaw?.clickCount ).toBe( 5 );
        });

        it( 'skips spurious T_RESIZE on history.pushState/replaceState when viewport is unchanged and emits when changed', async () =>
        {
            // Arrange
            vi.useFakeTimers();
            const origInnerW = Object.getOwnPropertyDescriptor( window, 'innerWidth' );
            cleanups.push(() =>
            {
                if( origInnerW ){ Object.defineProperty( window, 'innerWidth', origInnerW ) }
            });

            Object.defineProperty( window, 'innerWidth', { configurable : true, value : 1024 });
            document.body.innerHTML = '<div id="spa-view" style="background-color: rgb(15, 23, 42);">SPA</div>';
            mockElementLayout( document.getElementById( 'spa-view' )!, { left : 0, top : 0, width : 200, height : 40 });

            const recorder = new ReplayRecorder({ root : document.body, lookaheadWindowMs : 0 });
            activeRecorder = recorder;
            recorder.start();
            await flushMicrotasks();

            // Act 1: SPA navigations with unchanged viewport
            window.history.pushState( null, '', '#route-a' );
            window.history.replaceState( null, '', '#route-b' );
            const beforeResizes = decodeReplayFrame( recorder.exportRecording()).events
                .filter(( ev ) => ev.type === REPLAY_EVENT_TYPE.RESIZE );

            // Act 2: SPA navigation after viewport width changes
            Object.defineProperty( window, 'innerWidth', { configurable : true, value : 1280 });
            window.history.pushState( null, '', '#route-c' );
            const afterResizes = decodeReplayFrame( recorder.stop()).events
                .filter(( ev ) => ev.type === REPLAY_EVENT_TYPE.RESIZE );
            activeRecorder = null;

            // Assert
            expect( beforeResizes.length ).toBe( 0 );
            expect( afterResizes.length ).toBe( 1 );
            expect( afterResizes[ 0 ]?.viewportW ).toBe( 1280 );
        });

        it( 're-measures and patches shifted sibling boxes in sync when a layout-shift banner toggles display: none <-> block', async () =>
        {
            // Arrange
            vi.useFakeTimers();
            document.body.innerHTML = `
                <main class="page-shell">
                    <div id="shift-banner" style="display: none; background-color: rgb(30, 58, 138); color: rgb(219, 234, 254);">Layout Shift Banner</div>
                    <section id="card-a" style="background-color: rgb(17, 24, 39); color: rgb(248, 250, 252);">Card A</section>
                    <section id="card-b" style="background-color: rgb(17, 24, 39); color: rgb(248, 250, 252);">Card B</section>
                </main>
            `;
            const banner = document.getElementById( 'shift-banner' ) as HTMLElement;
            const cardA  = document.getElementById( 'card-a' ) as HTMLElement;
            const cardB  = document.getElementById( 'card-b' ) as HTMLElement;
            mockElementLayout( cardA, { left : 24, top : 20, width : 800, height : 100 });
            mockElementLayout( cardB, { left : 24, top : 140, width : 800, height : 100 });

            const recorder = new ReplayRecorder({ root : document.body });
            activeRecorder = recorder;
            recorder.start();
            await flushMicrotasks();

            const snap   = decodeReplayFrame( recorder.exportRecording()).events[ 0 ] as ReplaySnapshotEvent;
            const cardAId = snap.boxes.find(( b ) => b.text === 'Card A' )!.id;
            const cardBId = snap.boxes.find(( b ) => b.text === 'Card B' )!.id;

            // Act 1: Show layout-shift banner, shifting both sibling cards down by 80px
            vi.advanceTimersByTime( 100 );
            banner.style.display = 'block';
            mockElementLayout( banner, { left : 24, top : 20, width : 800, height : 60 });
            mockElementLayout( cardA, { left : 24, top : 100, width : 800, height : 100 });
            mockElementLayout( cardB, { left : 24, top : 220, width : 800, height : 100 });
            const showPatch = recorder.flushDiff();

            // Act 2: Hide layout-shift banner, shifting both sibling cards back up by 80px
            vi.advanceTimersByTime( 200 );
            banner.style.display = 'none';
            mockElementLayout( banner, { left : 0, top : 0, width : 0, height : 0 });
            mockElementLayout( cardA, { left : 24, top : 20, width : 800, height : 100 });
            mockElementLayout( cardB, { left : 24, top : 140, width : 800, height : 100 });
            const hidePatch = recorder.flushDiff();

            recorder.stop();
            activeRecorder = null;

            // Assert: siblings are patched in the exact same patch as banner show/hide (no overlap)
            expect( showPatch?.upserts.some(( b ) => b.text === 'Layout Shift Banner' )).toBe( true );
            expect( showPatch?.moves.find(( m ) => m.id === cardAId )?.y ).toBe( 100 );
            expect( showPatch?.moves.find(( m ) => m.id === cardBId )?.y ).toBe( 220 );

            expect( hidePatch?.hiddenIds?.length ).toBe( 1 );
            expect( hidePatch?.moves.find(( m ) => m.id === cardAId )?.y ).toBe( 20 );
            expect( hidePatch?.moves.find(( m ) => m.id === cardBId )?.y ).toBe( 140 );
        });

        it( 'aligns position: sticky header moves to every T_SCROLL timestamp and preserves them across lookahead move collapsing', async () =>
        {
            // Arrange
            vi.useFakeTimers();
            const origScrollY = Object.getOwnPropertyDescriptor( window, 'scrollY' );
            cleanups.push(() =>
            {
                if( origScrollY ){ Object.defineProperty( window, 'scrollY', origScrollY ) }
            });
            Object.defineProperty( window, 'scrollY', { value : 0, configurable : true });

            document.body.innerHTML = `
                <header id="top-nav" style="position: sticky; top: 0px; background-color: rgb(15, 23, 42); color: rgb(56, 189, 248);">@webergency-utils/replay v3</header>
                <div id="content" style="background-color: rgb(17, 24, 39); color: rgb(248, 250, 252);">Body Content</div>
            `;
            const topNav  = document.getElementById( 'top-nav' ) as HTMLElement;
            const content = document.getElementById( 'content' ) as HTMLElement;
            mockElementLayout( topNav, { left : 0, top : 0, width : 1024, height : 56 });
            mockElementLayout( content, { left : 0, top : 80, width : 1024, height : 2000 });

            const recorder = new ReplayRecorder({ root : document.body });
            activeRecorder = recorder;
            recorder.start();
            await flushMicrotasks();

            const snap  = decodeReplayFrame( recorder.exportRecording()).events[ 0 ] as ReplaySnapshotEvent;
            const navId = snap.boxes.find(( b ) => b.text === '@webergency-utils/replay v3' )!.id;

            // Act: Scroll down in two steps, then scroll back up by 80px; sticky header stays pinned at viewport top=0
            const scrollSteps = [ 200, 400, 320 ];

            for( const sy of scrollSteps )
            {
                vi.advanceTimersByTime( 150 );
                Object.defineProperty( window, 'scrollY', { value : sy, configurable : true });
                mockElementLayout( topNav, { left : 0, top : 0, width : 1024, height : 56 });
                mockElementLayout( content, { left : 0, top : 80 - sy, width : 1024, height : 2000 });
                window.dispatchEvent( new Event( 'scroll' ));
                vi.advanceTimersByTime( 45 );
            }

            const decoded = decodeReplayFrame( recorder.stop());
            activeRecorder = null;
            const scrollEvents = decoded.events.filter(
                ( ev ): ev is ReplayScrollEvent => ev.type === REPLAY_EVENT_TYPE.SCROLL && ev.targetId === undefined
            );

            // Assert: at every T_SCROLL timestamp, sticky header document y === scrollY (viewport top === 0)
            expect( scrollEvents.map(( s ) => s.scrollY )).toEqual( scrollSteps );

            for( const sc of scrollEvents )
            {
                const folded = foldEventsToState( null, decoded.events, sc.timestamp );
                const navBox = folded.boxes.get( navId );
                expect( navBox ).toBeDefined();
                expect( navBox!.y - folded.scrollY ).toBe( 0 );
            }
        });

        it( 'captures and preserves hoverStyleId on div#test with CSS transitions inside pruned wrappers without losing it on mid-transition hover scans', async () =>
        {
            // Arrange
            vi.useFakeTimers();
            document.body.innerHTML = `
                <div id="box" style="background-color: rgb(17, 24, 39); border: 1px solid rgb(31, 41, 55);">
                    <div id="wrap">
                        <div class="invisible-nested-wrapper">
                            <div id="test" style="background-color: rgb(37, 99, 235); color: rgb(255, 255, 255); transition: transform 180ms ease, background-color 180ms ease;">Hover Me — div#test</div>
                        </div>
                    </div>
                </div>
            `;
            const box  = document.getElementById( 'box' ) as HTMLElement;
            const test = document.getElementById( 'test' ) as HTMLElement;
            mockElementLayout( box, { left : 20, top : 20, width : 600, height : 140 });
            mockElementLayout( test, { left : 40, top : 60, width : 260, height : 42 });

            const hovered     = new Set<Element>();
            let midTransition = false;
            const origMatches = Element.prototype.matches;
            vi.spyOn( Element.prototype, 'matches' ).mockImplementation( function( this: Element, selector: string )
            {
                return selector === ':hover' ? hovered.has( this ) : origMatches.call( this, selector );
            });

            const realGetComputedStyle = window.getComputedStyle.bind( window );
            vi.spyOn( window, 'getComputedStyle' ).mockImplementation(( el: Element, pseudo?: string | null ) =>
            {
                const base = realGetComputedStyle( el, pseudo );

                if( el === test && ( hovered.has( test ) || midTransition ))
                {
                    return new Proxy( base, {
                        get( target, prop, receiver )
                        {
                            if( prop === 'backgroundColor' )
                            {
                                return midTransition ? 'rgb(80, 78, 236)' : 'rgb(124, 58, 237)';
                            }

                            if( prop === 'transform' )
                            {
                                return midTransition ? 'matrix(1, 0, 0, 1, 0, -2)' : 'translateY(-4px)';
                            }

                            const val = Reflect.get( target, prop, receiver );

                            return typeof val === 'function' ? val.bind( target ) : val;
                        }
                    });
                }

                return base;
            });

            Object.defineProperty( test, 'getAnimations', {
                configurable : true,
                value        : () => (
                    midTransition
                        ? [
                            {
                                transitionProperty : 'background-color',
                                playState          : 'running',
                                effect             : {
                                    getKeyframes : () => [
                                        { offset : 0, backgroundColor : 'rgb(37, 99, 235)', transform : 'none' },
                                        { offset : 1, backgroundColor : 'rgb(124, 58, 237)', transform : 'translateY(-4px)' }
                                    ]
                                }
                            }
                        ]
                        : []
                )
            });

            const recorder = new ReplayRecorder({ root : document.body });
            activeRecorder = recorder;
            recorder.start();
            await flushMicrotasks();

            const snap   = decodeReplayFrame( recorder.exportRecording()).events[ 0 ] as ReplaySnapshotEvent;
            const testId = snap.boxes.find(( b ) => b.text === 'Hover Me — div#test' )!.id;

            // Act 1: Hover div#box then move onto div#test while transition is running
            vi.advanceTimersByTime( 50 );
            hovered.add( box );
            window.dispatchEvent( new MouseEvent( 'mousemove', { bubbles : true, clientX : 30, clientY : 30 }));
            box.dispatchEvent( new MouseEvent( 'mouseover', { bubbles : true, clientX : 30, clientY : 30 }));
            vi.advanceTimersByTime( 50 );

            hovered.add( test );
            midTransition = true;
            window.dispatchEvent( new MouseEvent( 'mousemove', { bubbles : true, clientX : 80, clientY : 80 }));
            test.dispatchEvent( new MouseEvent( 'mouseover', { bubbles : true, clientX : 80, clientY : 80 }));
            test.dispatchEvent( new Event( 'transitionrun', { bubbles : true }));
            vi.advanceTimersByTime( 60 );

            // Act 2: Move off div#box while div#test is still mid-transition (triggers dirtyHoverDescendants)
            hovered.delete( test );
            hovered.delete( box );
            box.dispatchEvent( new MouseEvent( 'mouseout', { bubbles : true, clientX : 800, clientY : 800 }));
            vi.advanceTimersByTime( 60 );
            midTransition = false;

            const decoded = decodeReplayFrame( recorder.stop());
            activeRecorder = null;

            const hoverEv       = decoded.events.find(( ev ) => ev.type === REPLAY_EVENT_TYPE.HOVER && ev.hoveredIds.includes( testId ))!;
            const foldedAtHover = foldEventsToState( null, decoded.events, hoverEv.timestamp );
            const testAtHover   = foldedAtHover.boxes.get( testId );
            const foldedEnd     = foldEventsToState( null, decoded.events, Number.POSITIVE_INFINITY );
            const testAtEnd     = foldedEnd.boxes.get( testId );

            // Assert: div#test gets hoverStyleId (purple + translateY(-4px)) and keeps it intact after mid-transition unhover
            expect( foldedAtHover.hoveredIds ).toContain( testId );
            expect( testAtHover?.hoverStyleId ).toBeGreaterThan( 0 );
            expect( resolveEffectiveStyleRecord( testAtHover!.hoverStyleId!, decoded.styles )?.bg ).toBe( 'rgb(124, 58, 237)' );
            expect( resolveEffectiveStyleRecord( testAtHover!.hoverStyleId!, decoded.styles )?.transform ).toBe( 'translateY(-4px)' );
            expect( testAtEnd?.hoverStyleId ).toBe( testAtHover?.hoverStyleId );
            expect( resolveEffectiveStyleRecord( testAtEnd!.styleId, decoded.styles )?.bg ).toBe( 'rgb(37, 99, 235)' );
        });

        it( 'records and preserves active animations across all 4 rows of a JS translate3d marquee regardless of parent opacity (0.88 vs 1) even when frame 1 emits a T_PATCH upsert', async () =>
        {
            // Arrange
            vi.useFakeTimers();
            const workerMock = installMockWorker( 'instant' );
            cleanups.push(() => workerMock.restore());
            const idleMock = installMockIdleCallback();
            cleanups.push(() => idleMock.restore());

            document.body.innerHTML = `
                <div id="marquee-band">
                    <div id="vp-1" class="anc-viewport anc-lane-outer" style="overflow: hidden; opacity: 0.88; transition: opacity 0.25s;">
                        <div id="track-1" class="anc-track" style="transform: translate3d(0px, 0px, 0px);">
                            <span id="tile-1" style="background-color: rgb(255, 255, 255);">Logo 1</span>
                        </div>
                    </div>
                    <div id="vp-2" class="anc-viewport" style="overflow: hidden; opacity: 1;">
                        <div id="track-2" class="anc-track" style="transform: translate3d(-2200px, 0px, 0px);">
                            <span id="tile-2" style="background-color: rgb(255, 255, 255);">Logo 2</span>
                        </div>
                    </div>
                    <div id="vp-3" class="anc-viewport" style="overflow: hidden; opacity: 1;">
                        <div id="track-3" class="anc-track" style="transform: translate3d(0px, 0px, 0px);">
                            <span id="tile-3" style="background-color: rgb(255, 255, 255);">Logo 3</span>
                        </div>
                    </div>
                    <div id="vp-4" class="anc-viewport anc-lane-outer" style="overflow: hidden; opacity: 0.88; transition: opacity 0.25s;">
                        <div id="track-4" class="anc-track" style="transform: translate3d(-2172px, 0px, 0px);">
                            <span id="tile-4" style="background-color: rgb(255, 255, 255);">Logo 4</span>
                        </div>
                    </div>
                </div>
            `;

            const band = document.getElementById( 'marquee-band' )!;
            mockElementLayout( band, { left : 0, top : 0, width : 1200, height : 320 });

            const tracks: HTMLElement[] = [];
            const starts                = [ 0, -2200, 0, -2172 ];
            const dirs                  = [ -1, 1, -1, 1 ];

            for( let i = 0; i < 4; i++ )
            {
                const vp    = document.getElementById( `vp-${i + 1}` )!;
                const track = document.getElementById( `track-${i + 1}` ) as HTMLElement;
                const tile  = document.getElementById( `tile-${i + 1}` )!;
                mockElementLayout( vp, { left : 0, top : i * 80, width : 1200, height : 60 });
                mockElementLayout( track, { left : starts[ i ]!, top : i * 80, width : 4400, height : 60 });
                mockElementLayout( tile, { left : 10, top : i * 80 + 10, width : 100, height : 40 });
                tracks.push( track );
            }

            const recorder = new ReplayRecorder({ root : document.body });
            activeRecorder = recorder;
            recorder.start();
            await flushMicrotasks();

            const snap     = decodeReplayFrame( recorder.exportRecording()).events[ 0 ] as ReplaySnapshotEvent;
            const trackIds = tracks.map(( _t, i ) =>
            {
                const tileBox = snap.boxes.find(( b ) => b.text === `Logo ${i + 1}` )!;

                return tileBox.parentId!;
            });

            // Act: drive 10 rAF-style frames, flushing idle after EVERY frame so frame 1 emits count===1 T_PATCH upserts
            for( let frame = 1; frame <= 10; frame++ )
            {
                vi.advanceTimersByTime( 40 );

                for( let i = 0; i < 4; i++ )
                {
                    const x                  = starts[ i ]! + dirs[ i ]! * frame * 12;
                    tracks[ i ]!.style.transform = `translate3d(${x}px, 0px, 0px)`;
                    mockElementLayout( tracks[ i ]!, { left : x, top : i * 80, width : 4400, height : 60 });
                }

                await flushMicrotasks();
                idleMock.flushAll({ timeRemainingMs : 50 });
            }

            const decoded = decodeReplayFrame( recorder.stop());
            activeRecorder = null;

            const animEvents = decoded.events.filter(( ev ) => ev.type === REPLAY_EVENT_TYPE.ANIMATION );
            const foldedMid  = foldEventsToState( null, decoded.events, 250 );

            // Assert: ALL 4 marquee rows emit T_ANIM and remain actively animated (not cancelled by frame-1 T_PATCH)
            for( const tid of trackIds )
            {
                expect( animEvents.some(( a ) => a.targetId === tid )).toBe( true );
                expect( foldedMid.activeAnimations.some(( a ) => a.targetId === tid )).toBe( true );
            }
        });

        it( 'hides cookie dialogs dismissed via retained wrapper display:none (with fixed child), unretained wrapper opacity:0, native <dialog> open removal, and <html> class toggle', async () =>
        {
            // Arrange
            vi.useFakeTimers();
            const workerMock = installMockWorker( 'instant' );
            cleanups.push(() => workerMock.restore());
            const idleMock = installMockIdleCallback();
            cleanups.push(() => idleMock.restore());
            document.documentElement.classList.add( 'show--consent' );
            cleanups.push(() => document.documentElement.classList.remove( 'show--consent' ));
            document.body.innerHTML = `
                <style>
                    html:not(.show--consent) #html-cookie { display: none; }
                </style>
                <div id="cookie-backdrop" style="background-color: rgba(0, 0, 0, 0.5);">
                    <div id="fixed-cookie" style="position: fixed; left: 40px; top: 500px; width: 360px; height: 120px; background-color: rgb(255, 255, 255);">
                        <button id="fixed-reject" style="background-color: rgb(15, 23, 42); color: rgb(255, 255, 255);">Reject Fixed</button>
                    </div>
                </div>
                <div id="opacity-wrap">
                    <div id="opacity-cookie" style="background-color: rgb(255, 255, 255);">Reject Opacity</div>
                </div>
                <dialog id="native-cookie" open style="background-color: rgb(255, 255, 255);">
                    <button id="native-reject" style="background-color: rgb(15, 23, 42); color: rgb(255, 255, 255);">Reject Dialog</button>
                </dialog>
                <div id="html-cookie" style="background-color: rgb(255, 255, 255);">Reject HtmlClass</div>
            `;

            const backdrop      = document.getElementById( 'cookie-backdrop' )!;
            const fixedCookie   = document.getElementById( 'fixed-cookie' )!;
            const fixedReject   = document.getElementById( 'fixed-reject' )!;
            const opacityWrap   = document.getElementById( 'opacity-wrap' )!;
            const opacityCookie = document.getElementById( 'opacity-cookie' )!;
            const nativeCookie  = document.getElementById( 'native-cookie' )!;
            const nativeReject  = document.getElementById( 'native-reject' )!;
            const htmlCookie    = document.getElementById( 'html-cookie' )!;

            mockElementLayout( backdrop, { left : 0, top : 0, width : 1280, height : 800 });
            mockElementLayout( fixedCookie, { left : 40, top : 500, width : 360, height : 120 });
            mockElementLayout( fixedReject, { left : 260, top : 560, width : 120, height : 36 });
            mockElementLayout( opacityWrap, { left : 0, top : 100, width : 400, height : 80 });
            mockElementLayout( opacityCookie, { left : 0, top : 100, width : 400, height : 80 });
            mockElementLayout( nativeCookie, { left : 420, top : 100, width : 360, height : 100 });
            mockElementLayout( nativeReject, { left : 560, top : 140, width : 120, height : 36 });
            mockElementLayout( htmlCookie, { left : 0, top : 240, width : 400, height : 80 });

            const recorder = new ReplayRecorder({ root : document.body });
            activeRecorder = recorder;
            recorder.start();
            await flushMicrotasks();

            const snap      = decodeReplayFrame( recorder.exportRecording()).events[ 0 ] as ReplaySnapshotEvent;
            const fixedBox  = snap.boxes.find(( b ) => b.fixed && b.w === 360 && b.h === 120 )!;
            const opBox     = snap.boxes.find(( b ) => b.text === 'Reject Opacity' )!;
            const dlgBtnBox = snap.boxes.find(( b ) => b.text === 'Reject Dialog' )!;
            const dlgBox    = snap.boxes.find(( b ) => b.id === dlgBtnBox.parentId )!;
            const htmlBox   = snap.boxes.find(( b ) => b.text === 'Reject HtmlClass' )!;

            expect( fixedBox ).toBeDefined();
            expect( fixedBox.parentId ).toBeUndefined();
            expect( opBox ).toBeDefined();
            expect( dlgBox ).toBeDefined();
            expect( htmlBox ).toBeDefined();

            // Act: dismiss all 4 dialogs
            vi.advanceTimersByTime( 50 );
            backdrop.style.display    = 'none';
            opacityWrap.style.opacity = '0';
            nativeCookie.removeAttribute( 'open' );
            document.documentElement.classList.remove( 'show--consent' );

            await flushMicrotasks();
            idleMock.flushAll({ timeRemainingMs : 50 });

            const decoded = decodeReplayFrame( recorder.stop());
            activeRecorder = null;
            const folded  = foldEventsToState( null, decoded.events, 500 );

            // Assert: every dismissed dialog is hidden in the replay state
            expect( folded.boxes.get( fixedBox.id )?.hidden ).toBe( true );
            expect( folded.boxes.get( opBox.id )?.hidden ).toBe( true );
            expect( folded.boxes.get( dlgBox.id )?.hidden ).toBe( true );
            expect( folded.boxes.get( htmlBox.id )?.hidden ).toBe( true );
        });

        it( 'evicts or hides a position:fixed cookie dialog when removed or set display:none mid-transition', async () =>
        {
            // Arrange
            vi.useFakeTimers();
            const workerMock = installMockWorker( 'instant' );
            cleanups.push(() => workerMock.restore());
            const idleMock = installMockIdleCallback();
            cleanups.push(() => idleMock.restore());
            document.body.innerHTML = `
                <div id="fade-remove" style="position: fixed; left: 40px; top: 500px; width: 320px; height: 100px; opacity: 1; transition: opacity 250ms ease; background-color: rgb(255, 255, 255);">
                    <button id="fade-remove-btn" style="background-color: rgb(15, 23, 42); color: rgb(255, 255, 255);">Reject Remove</button>
                </div>
                <div id="fade-hide" style="position: fixed; left: 420px; top: 500px; width: 320px; height: 100px; opacity: 1; transition: opacity 250ms ease; background-color: rgb(255, 255, 255);">
                    <button id="fade-hide-btn" style="background-color: rgb(15, 23, 42); color: rgb(255, 255, 255);">Reject Hide</button>
                </div>
            `;

            const fadeRemove    = document.getElementById( 'fade-remove' )!;
            const fadeRemoveBtn = document.getElementById( 'fade-remove-btn' )!;
            const fadeHide      = document.getElementById( 'fade-hide' )!;
            const fadeHideBtn   = document.getElementById( 'fade-hide-btn' )!;

            mockElementLayout( fadeRemove, { left : 40, top : 500, width : 320, height : 100 });
            mockElementLayout( fadeRemoveBtn, { left : 200, top : 540, width : 120, height : 36 });
            mockElementLayout( fadeHide, { left : 420, top : 500, width : 320, height : 100 });
            mockElementLayout( fadeHideBtn, { left : 580, top : 540, width : 120, height : 36 });

            const recorder = new ReplayRecorder({ root : document.body });
            activeRecorder = recorder;
            recorder.start();
            await flushMicrotasks();

            const snap         = decodeReplayFrame( recorder.exportRecording()).events[ 0 ] as ReplaySnapshotEvent;
            const removeBtnBox = snap.boxes.find(( b ) => b.text === 'Reject Remove' )!;
            const removeBoxId  = removeBtnBox.parentId!;
            const hideBtnBox   = snap.boxes.find(( b ) => b.text === 'Reject Hide' )!;
            const hideBoxId    = hideBtnBox.parentId!;

            // Start opacity: 1 -> 0 transitions on both dialogs (putting both into inFlightMotion)
            vi.advanceTimersByTime( 50 );
            fadeRemove.style.opacity = '0';
            fadeHide.style.opacity   = '0';
            fadeRemove.dispatchEvent( Object.assign( new Event( 'transitionrun', { bubbles : true }), { propertyName : 'opacity' }));
            fadeRemove.dispatchEvent( Object.assign( new Event( 'transitionstart', { bubbles : true }), { propertyName : 'opacity' }));
            fadeHide.dispatchEvent( Object.assign( new Event( 'transitionrun', { bubbles : true }), { propertyName : 'opacity' }));
            fadeHide.dispatchEvent( Object.assign( new Event( 'transitionstart', { bubbles : true }), { propertyName : 'opacity' }));
            await flushMicrotasks();
            idleMock.flushAll({ timeRemainingMs : 50 });

            // Mid-transition: remove first dialog from DOM, hide second dialog with display:none (no transitionend)
            vi.advanceTimersByTime( 80 );
            fadeRemove.remove();
            fadeHide.style.display = 'none';
            await flushMicrotasks();
            idleMock.flushAll({ timeRemainingMs : 50 });

            const decoded = decodeReplayFrame( recorder.stop());
            activeRecorder = null;
            const folded  = foldEventsToState( null, decoded.events, 500 );
            const patches = decoded.events.filter(( ev ) => ev.type === REPLAY_EVENT_TYPE.PATCH );

            // Assert: removed dialog emitted removals and is completely gone; display:none dialog is hidden despite inFlightMotion
            expect( patches.some(( p ) => p.removals.includes( removeBoxId ) && p.removals.includes( removeBtnBox.id ))).toBe( true );
            expect( folded.boxes.has( removeBoxId )).toBe( false );
            expect( folded.boxes.has( removeBtnBox.id )).toBe( false );
            expect( folded.boxes.get( hideBoxId )?.hidden ).toBe( true );
        });

        it( 'skips transitions, WAAPI loops, and JS motion sampling for data-replay-no-anim / .replay-no-anim / noAnimSelector while still capturing static style changes', async () =>
        {
            vi.useFakeTimers();
            const workerMock = installMockWorker( 'instant' );
            cleanups.push(() => workerMock.restore());
            const idleMock = installMockIdleCallback();
            cleanups.push(() => idleMock.restore());

            document.body.innerHTML = `
                <div id="root">
                    <div id="no-anim" data-replay-no-anim style="background-color: rgb(15, 23, 42); opacity: 1;">NoAnim</div>
                    <div id="no-anim-cls" class="replay-no-anim" style="background-color: rgb(30, 41, 59); opacity: 1;">NoAnimCls</div>
                    <div id="yes-anim" style="background-color: rgb(51, 65, 85); opacity: 1;">YesAnim</div>
                </div>
            `;

            const noAnimEl  = document.getElementById( 'no-anim' )!;
            const noAnimCls = document.getElementById( 'no-anim-cls' )!;
            const yesAnimEl = document.getElementById( 'yes-anim' )!;
            mockElementLayout( document.getElementById( 'root' )!, { left : 0, top : 0, width : 800, height : 600 });
            mockElementLayout( noAnimEl, { left : 10, top : 10, width : 100, height : 40 });
            mockElementLayout( noAnimCls, { left : 10, top : 60, width : 100, height : 40 });
            mockElementLayout( yesAnimEl, { left : 10, top : 110, width : 100, height : 40 });

            const recorder = new ReplayRecorder({
                root              : document.body,
                lookaheadWindowMs : 0,
                noAnimSelector    : '.skip-anim'
            });
            activeRecorder = recorder;
            recorder.start();
            await flushMicrotasks();

            vi.advanceTimersByTime( 40 );
            noAnimEl.style.opacity  = '0.5';
            noAnimEl.style.backgroundColor = 'rgb(220, 38, 38)';
            noAnimEl.dispatchEvent( Object.assign( new Event( 'transitionrun', { bubbles : true }), { propertyName : 'opacity' }));
            noAnimEl.dispatchEvent( Object.assign( new Event( 'transitionstart', { bubbles : true }), { propertyName : 'opacity' }));
            noAnimCls.dispatchEvent( new Event( 'animationstart', { bubbles : true }));

            yesAnimEl.style.opacity = '0.4';
            yesAnimEl.style.transition = 'opacity 200ms linear';
            yesAnimEl.dispatchEvent( Object.assign( new Event( 'transitionrun', { bubbles : true }), { propertyName : 'opacity' }));
            yesAnimEl.dispatchEvent( Object.assign( new Event( 'transitionstart', { bubbles : true }), { propertyName : 'opacity' }));

            await flushMicrotasks();
            idleMock.flushAll({ timeRemainingMs : 20 });
            vi.advanceTimersByTime( 220 );
            yesAnimEl.dispatchEvent( Object.assign( new Event( 'transitionend', { bubbles : true }), { propertyName : 'opacity' }));
            idleMock.flushAll({ timeRemainingMs : 20 });

            const decoded   = decodeReplayFrame( recorder.stop());
            activeRecorder  = null;
            const snap      = decoded.events[ 0 ] as ReplaySnapshotEvent;
            const noAnimId  = snap.boxes.find(( b ) => b.text === 'NoAnim' )!.id;
            const yesAnimId = snap.boxes.find(( b ) => b.text === 'YesAnim' )!.id;
            const anims     = decoded.events.filter(( ev ): ev is ReplayAnimationEvent => ev.type === REPLAY_EVENT_TYPE.ANIMATION );
            const patches   = decoded.events.filter(( ev ): ev is ReplayPatchEvent => ev.type === REPLAY_EVENT_TYPE.PATCH );

            expect( anims.some(( a ) => a.targetId === noAnimId )).toBe( false );
            expect( anims.some(( a ) => a.targetId === yesAnimId )).toBe( true );
            expect( patches.some(( p ) => p.upserts.some(( u ) => u.id === noAnimId && decoded.styles[ u.styleId ]?.bg === 'rgb(220, 38, 38)' ))).toBe( true );
        });

        it( 'clears lastHoveredIds via reevalPointerHover when elementFromPoint returns null or an ignored element, and ignores non-stylesheet <head> mutations', async () =>
        {
            vi.useFakeTimers();
            const idleMock = installMockIdleCallback();
            cleanups.push(() => idleMock.restore());

            document.body.innerHTML = '<div id="root"><button id="hov-btn" style="background-color: rgb(30, 41, 59);">Hover</button><div id="ig" data-replay-ignore>Ignored</div></div>';
            const btn = document.getElementById( 'hov-btn' )!;
            const ig  = document.getElementById( 'ig' )!;
            mockElementLayout( btn, { left : 20, top : 20, width : 120, height : 40 });

            let pointTarget: Element | null = btn;
            Object.defineProperty( document, 'elementFromPoint', { value : () => pointTarget, configurable : true, writable : true });
            cleanups.push(() => Reflect.deleteProperty( document, 'elementFromPoint' ));

            const recorder = new ReplayRecorder({ root : document.body, lookaheadWindowMs : 0 });
            activeRecorder = recorder;
            recorder.start();
            await flushMicrotasks();

            window.dispatchEvent( new MouseEvent( 'mousemove', { bubbles : true, clientX : 40, clientY : 30 }));
            btn.dispatchEvent( new MouseEvent( 'mouseover', { bubbles : true, clientX : 40, clientY : 30 }));
            vi.advanceTimersByTime( 50 );
            idleMock.flushAll({ timeRemainingMs : 20 });

            // Non-stylesheet <head> mutation (<meta>) should NOT trigger stylesheet invalidation sweep
            const csSpy = vi.spyOn( window, 'getComputedStyle' );
            const meta  = document.createElement( 'meta' );
            meta.setAttribute( 'name', 'description' );
            document.head.appendChild( meta );
            await flushMicrotasks();
            csSpy.mockClear();
            idleMock.flushAll({ timeRemainingMs : 20 });
            expect( csSpy ).not.toHaveBeenCalled();

            // Scroll while pointer moves off to null / ignored element, then let hover suppression expire
            window.dispatchEvent( new Event( 'scroll' ));
            pointTarget = ig;
            vi.advanceTimersByTime( 260 );

            const decoded     = decodeReplayFrame( recorder.stop());
            activeRecorder    = null;
            const hoverEvents = decoded.events.filter(( ev ): ev is ReplayHoverEvent => ev.type === REPLAY_EVENT_TYPE.HOVER );

            expect( hoverEvents.length ).toBeGreaterThanOrEqual( 2 );
            expect( hoverEvents[ 0 ]!.hoveredIds.length ).toBe( 1 );
            expect( hoverEvents.at( -1 )!.targetId ).toBeNull();
            expect( hoverEvents.at( -1 )!.hoveredIds ).toEqual([]);
        });

        it( 'supports nonBlockingBoot / startAsync() via scanViewportSliced', async () =>
        {
            document.body.innerHTML = '<div id="async-card" style="background-color: rgb(15, 23, 42); color: rgb(255, 255, 255);">AsyncBoot</div>';
            mockElementLayout( document.getElementById( 'async-card' )!, { left : 10, top : 10, width : 160, height : 40 });

            const recorder = new ReplayRecorder({ root : document.body, nonBlockingBoot : true });
            activeRecorder = recorder;
            await recorder.startAsync();

            const decoded = decodeReplayFrame( recorder.stop());
            activeRecorder = null;
            const snap    = decoded.events[ 0 ] as ReplaySnapshotEvent;

            expect( snap.type ).toBe( REPLAY_EVENT_TYPE.SNAPSHOT );
            expect( snap.boxes.some(( b ) => b.text === 'AsyncBoot' )).toBe( true );
        });

        it( 'captures Phase R2 toggle, lazy img load, scrollend flush, touch pointer, visualViewport resize/scroll, <select multiple> input, and Shadow DOM composedPath + mutations', async () =>
        {
            // Arrange
            vi.useFakeTimers();
            const vvListeners = new Map<string, Set<EventListener>>();
            const mockVv      =
            {
                width     : 390,
                height    : 844,
                offsetTop : 0,
                offsetLeft : 0,
                addEventListener    : vi.fn(( type: string, fn: EventListener ) =>
                {
                    if( !vvListeners.has( type )){ vvListeners.set( type, new Set()) }

                    vvListeners.get( type )!.add( fn );
                }),
                removeEventListener : vi.fn(( type: string, fn: EventListener ) => vvListeners.get( type )?.delete( fn ))
            };
            Object.defineProperty( window, 'visualViewport', { value : mockVv, configurable : true });

            document.body.innerHTML = `
                <details id="det"><summary>More</summary><div id="det-body">DetailsText</div></details>
                <img id="lazy-img" src="https://cdn.example.com/placeholder.png" />
                <select id="multi-sel" multiple size="3">
                    <option value="a" selected>Alpha</option>
                    <option value="b">Beta</option>
                </select>
                <div id="sh-host"></div>
            `;
            const det      = document.getElementById( 'det' ) as HTMLDetailsElement;
            const detBody  = document.getElementById( 'det-body' )!;
            const lazyImg  = document.getElementById( 'lazy-img' ) as HTMLImageElement;
            const multiSel = document.getElementById( 'multi-sel' ) as HTMLSelectElement;
            const shHost   = document.getElementById( 'sh-host' )!;
            const sr       = shHost.attachShadow({ mode : 'open' });
            sr.innerHTML   = '<button id="sh-btn">ShadowClick</button>';
            const shBtn    = sr.getElementById( 'sh-btn' )!;

            mockElementLayout( det, { left : 10, top : 10, width : 200, height : 30 });
            mockElementLayout( lazyImg, { left : 10, top : 50, width : 100, height : 60 });
            mockElementLayout( multiSel, { left : 10, top : 120, width : 140, height : 60 });
            mockElementLayout( shHost, { left : 10, top : 190, width : 160, height : 40 });
            mockElementLayout( shBtn, { left : 12, top : 194, width : 100, height : 30 });

            const idleMock = installMockIdleCallback();
            cleanups.push(() => idleMock.restore());
            const recorder = new ReplayRecorder({ root : document.body, scrollThrottleMs : 200 });
            activeRecorder = recorder;

            // Act
            recorder.start();
            vi.advanceTimersByTime( 20 );

            // 1) Toggle <details> open
            det.open = true;
            mockElementLayout( detBody, { left : 10, top : 30, width : 180, height : 24 });
            det.dispatchEvent( new Event( 'toggle' ));

            // 2) Lazy <img load>
            lazyImg.setAttribute( 'src', 'https://cdn.example.com/loaded-full.webp' );
            lazyImg.dispatchEvent( new Event( 'load' ));

            // 3) Throttled scroll + immediate scrollend flush
            Object.defineProperty( window, 'scrollY', { value : 120, configurable : true, writable : true });
            window.dispatchEvent( new Event( 'scroll' ));
            vi.advanceTimersByTime( 20 );
            Object.defineProperty( window, 'scrollY', { value : 240, configurable : true, writable : true });
            window.dispatchEvent( new Event( 'scroll' ));
            window.dispatchEvent( new Event( 'scrollend' ));

            // 4) Touch move pointer
            const touchEv = new Event( 'touchstart', { bubbles : true }) as Event & { touches : Array<{ clientX : number, clientY : number }> };
            touchEv.touches = [ { clientX : 77, clientY : 88 } ];
            window.dispatchEvent( touchEv );

            // 5) visualViewport resize
            mockVv.width  = 390;
            mockVv.height = 520;

            for( const fn of vvListeners.get( 'resize' ) ?? []){ fn( new Event( 'resize' )) }

            // 6) <select multiple> input
            multiSel.options[ 1 ]!.selected = true;
            multiSel.dispatchEvent( new Event( 'input', { bubbles : true }));

            // 7) Shadow DOM composedPath click + mutation inside ShadowRoot
            const shClick = new MouseEvent( 'click', { bubbles : true, composed : true, clientX : 30, clientY : 205 });
            Object.defineProperty( shClick, 'composedPath', { value : () => [ shBtn, sr, shHost, document.body, window ] });
            shHost.dispatchEvent( shClick );
            shBtn.textContent = 'ShadowUpdated';
            await flushMicrotasks();
            idleMock.flushAll({ timeRemainingMs : 30 });

            const decoded = decodeReplayFrame( recorder.stop());
            activeRecorder = null;
            const folded  = foldEventsToState( null, decoded.events, Number.POSITIVE_INFINITY );

            // Assert
            expect( decoded.events.some(( e ) => e.type === REPLAY_EVENT_TYPE.SCROLL && e.scrollY === 240 )).toBe( true );
            expect( decoded.events.some(( e ) => e.type === REPLAY_EVENT_TYPE.POINTER && e.x === 77 && e.y === 88 )).toBe( true );
            expect( decoded.events.some(( e ) => e.type === REPLAY_EVENT_TYPE.RESIZE && e.viewportH === 520 )).toBe( true );
            expect( decoded.events.some(( e ) => e.type === REPLAY_EVENT_TYPE.INPUT && e.value === 'Alpha, Beta' )).toBe( true );
            expect( Array.from( folded.boxes.values()).some(( b ) => b.text === 'DetailsText' )).toBe( true );
            expect( Array.from( folded.boxes.values()).some(( b ) => b.src === 'https://cdn.example.com/loaded-full.webp' )).toBe( true );
            expect( Array.from( folded.boxes.values()).some(( b ) => b.text === 'ShadowUpdated' )).toBe( true );
            expect( mockVv.removeEventListener ).toHaveBeenCalled();
            Object.defineProperty( window, 'visualViewport', { value : undefined, configurable : true });
        });

        it( 'evicts a dismissed fixed <form role="dialog"> asynchronously even while scrolling and keeps container color', async () =>
        {
            vi.useFakeTimers();
            const idleMock = installMockIdleCallback();
            cleanups.push(() => idleMock.restore());

            document.body.innerHTML = `
                <div id="stage" data-js="stage" style="color: rgb(6, 10, 28);">
                    <main id="content" style="height: 1600px;">Page</main>
                    <form id="cookie-form" role="dialog" style="position: fixed; bottom: 12px; left: 384px; background-color: rgb(11, 19, 51); color: rgb(255, 255, 255);">
                        <p id="cookie-title">Cookies</p>
                        <button id="cookie-reject" type="button">Reject</button>
                    </form>
                </div>
            `;
            const stage      = document.getElementById( 'stage' )!;
            const content    = document.getElementById( 'content' )!;
            const cookieForm = document.getElementById( 'cookie-form' )!;
            const titleEl    = document.getElementById( 'cookie-title' )!;
            const rejectBtn  = document.getElementById( 'cookie-reject' )!;

            mockElementLayout( stage, { left : 0, top : 0, width : 1280, height : 1600 });
            mockElementLayout( content, { left : 0, top : 0, width : 1280, height : 1600 });
            mockElementLayout( cookieForm, { left : 384, top : 519, width : 512, height : 269 });
            mockElementLayout( titleEl, { left : 401, top : 536, width : 478, height : 24 });
            mockElementLayout( rejectBtn, { left : 401, top : 721, width : 155, height : 50 });

            const recorder = new ReplayRecorder({ root : document.body });
            activeRecorder = recorder;
            recorder.start();
            vi.advanceTimersByTime( 20 );

            const initialSnap = decodeReplayFrame( recorder.exportRecording()).events[ 0 ] as ReplaySnapshotEvent;
            const formBox     = initialSnap.boxes.find(( b ) => b.tag === 'form' );
            const titleBox    = initialSnap.boxes.find(( b ) => b.text === 'Cookies' );
            const rejectBox   = initialSnap.boxes.find(( b ) => b.text === 'Reject' );

            expect( formBox ).toBeDefined();
            expect( titleBox ).toBeDefined();
            expect( rejectBox ).toBeDefined();

            Object.defineProperty( window, 'scrollY', { value : 200, configurable : true, writable : true });
            window.dispatchEvent( new Event( 'scroll' ));
            rejectBtn.dispatchEvent( new MouseEvent( 'click', { bubbles : true, clientX : 440, clientY : 740 }));
            vi.advanceTimersByTime( 30 );
            cookieForm.remove();
            await flushMicrotasks();
            vi.advanceTimersByTime( 250 );
            idleMock.flushAll({ timeRemainingMs : 30 });

            const decoded    = decodeReplayFrame( recorder.stop());
            activeRecorder   = null;
            const folded     = foldEventsToState( null, decoded.events, Number.POSITIVE_INFINITY );
            const formStyle  = resolveEffectiveStyleRecord( formBox!.styleId, decoded.styles );
            const removedIds = decoded.events
                .filter(( ev ): ev is ReplayPatchEvent => ev.type === REPLAY_EVENT_TYPE.PATCH )
                .flatMap(( ev ) => ev.removals );

            expect( formStyle.color ).toBe( 'rgb(255, 255, 255)' );
            expect( removedIds ).toContain( formBox!.id );
            expect( removedIds ).toContain( titleBox!.id );
            expect( removedIds ).toContain( rejectBox!.id );
            expect( folded.boxes.has( formBox!.id )).toBe( false );
            expect( folded.boxes.has( titleBox!.id )).toBe( false );
            expect( folded.boxes.has( rejectBox!.id )).toBe( false );
        });

        it( 'sweeps removed <li> cards inside a JS-animated track even when #dirtyEls is drained by in-flight motion', async () =>
        {
            vi.useFakeTimers();
            const workerMock = installMockWorker( 'instant' );
            cleanups.push(() => workerMock.restore());
            const idleMock   = installMockIdleCallback();
            cleanups.push(() => idleMock.restore());

            document.body.innerHTML = `
                <div id="places" style="position: relative; overflow: hidden;">
                    <ul id="track" style="position: relative; overflow: visible; transform: translate3d(-100px, 0px, 0px);">
                        <li id="card-1" style="position: absolute; left: 0px; top: 0px; transform: translate3d(0px, 0px, 0px); background-color: rgb(11, 19, 51); color: rgb(255, 255, 255);">UK</li>
                        <li id="card-2" style="position: absolute; left: 0px; top: 0px; transform: translate3d(272px, 0px, 0px); background-color: rgb(11, 19, 51); color: rgb(255, 255, 255);">Germany</li>
                    </ul>
                </div>
            `;
            const places = document.getElementById( 'places' )!;
            const track  = document.getElementById( 'track' )!;
            const card1  = document.getElementById( 'card-1' )!;
            const card2  = document.getElementById( 'card-2' )!;

            mockElementLayout( places, { left : 0, top : 100, width : 1162, height : 456 });
            mockElementLayout( track, { left : 353, top : 124, width : 1162, height : 408 });
            mockElementLayout( card1, { left : 353, top : 124, width : 256, height : 408 });
            mockElementLayout( card2, { left : 625, top : 124, width : 256, height : 408 });

            const recorder = new ReplayRecorder({ root : document.body });
            activeRecorder = recorder;
            recorder.start();
            vi.advanceTimersByTime( 20 );

            const snap     = decodeReplayFrame( recorder.exportRecording()).events[ 0 ] as ReplaySnapshotEvent;
            const card1Box = snap.boxes.find(( b ) => b.text === 'UK' );
            const card2Box = snap.boxes.find(( b ) => b.text === 'Germany' );

            expect( card1Box ).toBeDefined();
            expect( card2Box ).toBeDefined();

            for( let i = 1; i <= 3; i++ )
            {
                const shift = -100 - i * 40;
                track.style.transform = `translate3d(${shift}px, 0px, 0px)`;
                mockElementLayout( track, { left : 453 + shift, top : 124, width : 1162, height : 408 });
                mockElementLayout( card1, { left : 453 + shift, top : 124, width : 256, height : 408 });
                mockElementLayout( card2, { left : 725 + shift, top : 124, width : 256, height : 408 });
                await flushMicrotasks();
                vi.advanceTimersByTime( 25 );
            }

            idleMock.flushAll({ timeRemainingMs : 30 });

            card1.remove();
            track.style.transform = 'translate3d(-320px, 0px, 0px)';
            mockElementLayout( track, { left : 133, top : 124, width : 1162, height : 408 });
            mockElementLayout( card2, { left : 405, top : 124, width : 256, height : 408 });
            await flushMicrotasks();
            vi.advanceTimersByTime( 60 );
            idleMock.flushAll({ timeRemainingMs : 30 });

            const decoded    = decodeReplayFrame( recorder.stop());
            activeRecorder   = null;
            const folded     = foldEventsToState( null, decoded.events, Number.POSITIVE_INFINITY );
            const removedIds = decoded.events
                .filter(( ev ): ev is ReplayPatchEvent => ev.type === REPLAY_EVENT_TYPE.PATCH )
                .flatMap(( ev ) => ev.removals );

            expect( removedIds ).toContain( card1Box!.id );
            expect( folded.boxes.has( card1Box!.id )).toBe( false );
            expect( folded.boxes.has( card2Box!.id )).toBe( true );
        });

        it( 'keeps offscreen non-clipping transformed tracks retained as parents of visible child cards across full and incremental scans', async () =>
        {
            vi.useFakeTimers();
            const idleMock = installMockIdleCallback();
            cleanups.push(() => idleMock.restore());

            document.body.innerHTML = `
                <div id="places-off" style="position: relative; overflow: hidden;">
                    <ul id="track-off" style="position: relative; overflow: visible; transform: translate3d(-2200px, 0px, 0px);">
                        <li id="card-vis" style="position: absolute; left: 0px; top: 0px; transform: translate3d(1904px, 0px, 0px); background-color: rgb(11, 19, 51); color: rgb(255, 255, 255);">India</li>
                    </ul>
                </div>
            `;
            const places   = document.getElementById( 'places-off' )!;
            const trackOff = document.getElementById( 'track-off' )!;
            const cardVis  = document.getElementById( 'card-vis' )!;

            mockElementLayout( places, { left : 0, top : 200, width : 1280, height : 456 });
            mockElementLayout( trackOff, { left : -1800, top : 224, width : 1000, height : 408 });
            mockElementLayout( cardVis, { left : 104, top : 224, width : 256, height : 408 });

            const recorder = new ReplayRecorder({ root : document.body, viewportMarginPx : 120 });
            activeRecorder = recorder;
            recorder.start();
            vi.advanceTimersByTime( 20 );

            const snap        = decodeReplayFrame( recorder.exportRecording()).events[ 0 ] as ReplaySnapshotEvent;
            const trackOffBox = snap.boxes.find(( b ) => b.tag === 'ul' );
            const cardVisBox  = snap.boxes.find(( b ) => b.text === 'India' );

            expect( trackOffBox ).toBeDefined();
            expect( cardVisBox ).toBeDefined();
            expect( cardVisBox!.parentId ).toBe( trackOffBox!.id );

            trackOff.setAttribute( 'data-tick', '1' );
            cardVis.textContent = 'India Updated';
            await flushMicrotasks();
            vi.advanceTimersByTime( 60 );
            idleMock.flushAll({ timeRemainingMs : 30 });

            const decoded      = decodeReplayFrame( recorder.stop());
            activeRecorder     = null;
            const folded       = foldEventsToState( null, decoded.events, Number.POSITIVE_INFINITY );
            const finalCardBox = folded.boxes.get( cardVisBox!.id );

            expect( folded.boxes.has( trackOffBox!.id )).toBe( true );
            expect( finalCardBox?.parentId ).toBe( trackOffBox!.id );
            expect( finalCardBox?.text ).toBe( 'India Updated' );
        });

        it( 'preserves descendant white color when a pure-motion transform style mutates on an in-flight container', async () =>
        {
            vi.useFakeTimers();
            const workerMock = installMockWorker( 'instant' );
            cleanups.push(() => workerMock.restore());
            const idleMock   = installMockIdleCallback();
            cleanups.push(() => idleMock.restore());

            document.body.innerHTML = `
                <form id="dialog-motion" role="dialog" style="position: fixed; background-color: rgb(11, 19, 51); color: rgb(255, 255, 255); transform: translate3d(0px, 0px, 0px);">
                    <p id="dialog-heading">Cookies</p>
                    <button id="dialog-btn" type="button" style="color: rgb(255, 255, 255);">Reject</button>
                </form>
            `;
            const form = document.getElementById( 'dialog-motion' )!;
            const p    = document.getElementById( 'dialog-heading' )!;
            const btn  = document.getElementById( 'dialog-btn' )!;

            mockElementLayout( form, { left : 300, top : 300, width : 400, height : 200 });
            mockElementLayout( p, { left : 316, top : 316, width : 360, height : 24 });
            mockElementLayout( btn, { left : 316, top : 360, width : 120, height : 40 });

            const recorder = new ReplayRecorder({ root : document.body });
            activeRecorder = recorder;
            recorder.start();
            vi.advanceTimersByTime( 20 );

            const snap       = decodeReplayFrame( recorder.exportRecording()).events[ 0 ] as ReplaySnapshotEvent;
            const formBox    = snap.boxes.find(( b ) => b.tag === 'form' )!;
            const headingBox = snap.boxes.find(( b ) => b.text === 'Cookies' )!;

            for( let i = 1; i <= 3; i++ )
            {
                form.style.transform = `translate3d(${i * 10}px, 0px, 0px)`;
                mockElementLayout( form, { left : 300 + i * 10, top : 300, width : 400, height : 200 });
                await flushMicrotasks();
                vi.advanceTimersByTime( 25 );
            }

            form.setAttribute( 'data-state', 'open' );
            await flushMicrotasks();
            vi.advanceTimersByTime( 60 );
            idleMock.flushAll({ timeRemainingMs : 30 });

            const decoded        = decodeReplayFrame( recorder.stop());
            activeRecorder       = null;
            const folded         = foldEventsToState( null, decoded.events, Number.POSITIVE_INFINITY );
            const finalFormBox   = folded.boxes.get( formBox.id )!;
            const finalFormStyle = resolveEffectiveStyleRecord( finalFormBox.styleId, decoded.styles );
            const finalHeadStyle = resolveEffectiveStyleRecord( folded.boxes.get( headingBox.id )!.styleId, decoded.styles );

            expect( finalFormStyle.color ).toBe( 'rgb(255, 255, 255)' );
            expect( finalHeadStyle.color ?? finalFormStyle.color ).toBe( 'rgb(255, 255, 255)' );
        });

        it( 'does not resurrect a display:none <form role="dialog"> when hover-tainted elements receive mouseout after or during hide', async () =>
        {
            vi.useFakeTimers();
            const workerMock = installMockWorker( 'instant' );
            cleanups.push(() => workerMock.restore());
            const idleMock   = installMockIdleCallback();
            cleanups.push(() => idleMock.restore());

            for( const flushBetweenHideAndMouseout of [ true, false ] )
            {
                document.body.innerHTML = `
                    <main id="backdrop-main" style="height: 800px; background-color: rgb(6, 10, 28);">Content</main>
                    <form id="cookie-consent" role="dialog" style="position: fixed; bottom: 12px; left: 384px; background-color: rgb(11, 19, 51); color: rgb(255, 255, 255);">
                        <p id="consent-title">Cookies</p>
                        <button id="consent-accept" type="button" style="background-color: rgb(41, 82, 255); color: rgb(255, 255, 255); box-shadow: 0 12px 30px rgba(0, 0, 0, 0.8);">Accept all</button>
                    </form>
                `;

                const mainEl     = document.getElementById( 'backdrop-main' )!;
                const cookieForm = document.getElementById( 'cookie-consent' )!;
                const titleEl    = document.getElementById( 'consent-title' )!;
                const acceptBtn  = document.getElementById( 'consent-accept' )!;

                mockElementLayout( mainEl, { left : 0, top : 0, width : 1280, height : 800 });
                mockElementLayout( cookieForm, { left : 384, top : 519, width : 512, height : 269 });
                mockElementLayout( titleEl, { left : 401, top : 536, width : 478, height : 24 });
                mockElementLayout( acceptBtn, { left : 725, top : 721, width : 153, height : 50 });

                const hoveredSet = new Set<Element>();
                const origMatches = Element.prototype.matches;
                const matchesSpy  = vi.spyOn( Element.prototype, 'matches' ).mockImplementation( function( this: Element, selector: string )
                {
                    if( selector === ':hover' ){ return hoveredSet.has( this ) }

                    return origMatches.call( this, selector );
                });

                const realGetComputedStyle = window.getComputedStyle.bind( window );
                const compSpy              = vi.spyOn( window, 'getComputedStyle' ).mockImplementation(( el: Element, pseudo?: string | null ) =>
                {
                    const base = realGetComputedStyle( el, pseudo );

                    if(( el === acceptBtn || el === cookieForm ) && hoveredSet.has( el ))
                    {
                        return new Proxy( base, {
                            get( target, prop, receiver )
                            {
                                if( prop === 'boxShadow' ){ return el === acceptBtn ? '0 18px 40px rgba(0, 0, 0, 0.95)' : '0 25px 50px rgba(0, 0, 0, 0.9)' }

                                const val = Reflect.get( target, prop, receiver );

                                return typeof val === 'function' ? val.bind( target ) : val;
                            }
                        });
                    }

                    return base;
                });

                const recorder = new ReplayRecorder({ root : document.body });
                activeRecorder = recorder;
                recorder.start();
                vi.advanceTimersByTime( 20 );

                const initialSnap = decodeReplayFrame( recorder.exportRecording()).events[ 0 ] as ReplaySnapshotEvent;
                const formBox     = initialSnap.boxes.find(( b ) => b.tag === 'form' )!;
                const btnBox      = initialSnap.boxes.find(( b ) => b.text === 'Accept all' )!;

                expect( formBox ).toBeDefined();
                expect( btnBox ).toBeDefined();

                hoveredSet.add( cookieForm );
                hoveredSet.add( acceptBtn );
                window.dispatchEvent( new MouseEvent( 'mousemove', { bubbles : true, clientX : 760, clientY : 740 }));
                acceptBtn.dispatchEvent( new MouseEvent( 'mouseover', { bubbles : true, clientX : 760, clientY : 740 }));
                vi.advanceTimersByTime( 60 );
                idleMock.flushAll({ timeRemainingMs : 30 });

                // Re-scan while still :hover so hoverTainted includes both cookieForm and acceptBtn
                acceptBtn.setAttribute( 'data-hovered', '1' );
                await flushMicrotasks();
                vi.advanceTimersByTime( 60 );
                idleMock.flushAll({ timeRemainingMs : 30 });

                acceptBtn.dispatchEvent( new MouseEvent( 'click', { bubbles : true, clientX : 760, clientY : 740 }));
                cookieForm.style.display = 'none';
                mockElementLayout( cookieForm, { left : 0, top : 0, width : 0, height : 0 });
                mockElementLayout( titleEl, { left : 0, top : 0, width : 0, height : 0 });
                mockElementLayout( acceptBtn, { left : 0, top : 0, width : 0, height : 0 });

                if( flushBetweenHideAndMouseout )
                {
                    await flushMicrotasks();
                    vi.advanceTimersByTime( 60 );
                    idleMock.flushAll({ timeRemainingMs : 30 });
                }

                hoveredSet.delete( cookieForm );
                hoveredSet.delete( acceptBtn );
                hoveredSet.add( mainEl );
                acceptBtn.dispatchEvent( new MouseEvent( 'mouseout', { bubbles : true, relatedTarget : mainEl, clientX : 760, clientY : 740 }));
                await flushMicrotasks();
                vi.advanceTimersByTime( 250 );
                idleMock.flushAll({ timeRemainingMs : 30 });

                const decoded = decodeReplayFrame( recorder.stop());
                activeRecorder = null;
                matchesSpy.mockRestore();
                compSpy.mockRestore();

                const hideIdx = decoded.events.findIndex(( ev ) => ev.type === REPLAY_EVENT_TYPE.PATCH && Boolean( ev.hiddenIds?.includes( formBox.id )));

                expect( hideIdx ).toBeGreaterThanOrEqual( 0 );

                const postHideUpserts = decoded.events
                    .slice( hideIdx + 1 )
                    .filter(( ev ): ev is ReplayPatchEvent => ev.type === REPLAY_EVENT_TYPE.PATCH )
                    .flatMap(( ev ) => ev.upserts )
                    .filter(( box ) => ( box.id === formBox.id || box.id === btnBox.id ) && !box.hidden );

                expect( postHideUpserts ).toEqual([]);

                const folded = foldEventsToState( null, decoded.events, Number.POSITIVE_INFINITY );

                expect( folded.boxes.get( formBox.id )?.hidden ).toBe( true );
            }
        });

        it( 'caps micro-checkpoint spill chains so #microOriginTs never back-dates later scrolled sections before intermediate keyframes', async () =>
        {
            vi.useFakeTimers();
            const workerMock = installMockWorker( 'instant' );
            cleanups.push(() => workerMock.restore());
            const idleMock   = installMockIdleCallback();
            cleanups.push(() => idleMock.restore());

            document.body.innerHTML = `
                <div id="spill-root" style="width: 1200px; height: 2000px; background-color: rgb(255, 255, 255);">
                    <button id="spill-trigger" type="button" style="background-color: rgb(15, 23, 42); color: rgb(255, 255, 255);">Trigger</button>
                    <div id="spill-list" style="background-color: rgb(241, 245, 249);"></div>
                    <section id="late-section" style="display: none; background-color: rgb(255, 255, 255);">
                        <div id="late-wrap" style="background-color: rgb(248, 250, 252);">
                            <h2 id="late-heading" style="color: rgb(6, 10, 28);">The RAMP Advantage</h2>
                        </div>
                    </section>
                </div>
            `;

            const rootEl      = document.getElementById( 'spill-root' )!;
            const triggerBtn  = document.getElementById( 'spill-trigger' )!;
            const spillList   = document.getElementById( 'spill-list' )!;
            const lateSection = document.getElementById( 'late-section' )!;
            const lateWrap    = document.getElementById( 'late-wrap' )!;
            const lateHeading = document.getElementById( 'late-heading' )!;

            mockElementLayout( rootEl, { left : 0, top : 0, width : 1200, height : 2000 });
            mockElementLayout( triggerBtn, { left : 20, top : 20, width : 120, height : 40 });
            mockElementLayout( spillList, { left : 20, top : 80, width : 600, height : 600 });

            const chunks: ReplayRecording[] = [];
            const recorder = new ReplayRecorder({
                root            : document.body,
                chunkIntervalMs : 500,
                onFlush         : ( chunk ) => { chunks.push( chunk ) },
                keyframeBudget  :
                {
                    maxBoxDeltas  : 20,
                    minCooldownMs : 400
                }
            });
            activeRecorder = recorder;
            recorder.start();
            vi.advanceTimersByTime( 20 );

            // Overflow micro-checkpoint (> 48 nodes) while mutations keep dirtyEls populated across 2.5s
            for( let i = 1; i <= 80; i++ )
            {
                const row       = document.createElement( 'div' );
                row.textContent = `Row ${i}`;
                row.setAttribute( 'style', 'background-color: rgb(226, 232, 240); color: rgb(15, 23, 42);' );
                mockElementLayout( row, { left : 20, top : 80 + i * 6, width : 200, height : 5 });
                spillList.appendChild( row );
            }

            triggerBtn.dispatchEvent( new MouseEvent( 'click', { bubbles : true, clientX : 40, clientY : 40 }));
            await flushMicrotasks();

            for( let step = 0; step < 50; step++ )
            {
                vi.advanceTimersByTime( 50 );
                await flushMicrotasks();
            }

            idleMock.flushAll({ timeRemainingMs : 30 });
            await recorder.flushChunk();

            // Advance past another chunk/keyframe window, then reveal the lower section
            vi.advanceTimersByTime( 600 );
            lateSection.style.display = 'block';
            mockElementLayout( lateSection, { left : 0, top : 900, width : 1200, height : 500 });
            mockElementLayout( lateWrap, { left : 40, top : 940, width : 1120, height : 420 });
            mockElementLayout( lateHeading, { left : 40, top : 950, width : 600, height : 48 });

            const subP       = document.createElement( 'p' );
            subP.textContent = 'Unified platform subtitle';
            subP.setAttribute( 'style', 'color: rgb(51, 65, 85);' );
            mockElementLayout( subP, { left : 40, top : 1010, width : 600, height : 24 });
            lateWrap.appendChild( subP );

            await flushMicrotasks();
            vi.advanceTimersByTime( 80 );
            idleMock.flushAll({ timeRemainingMs : 30 });
            recorder.stop();
            activeRecorder = null;

            const ctx       = createReplayDecodeContext();
            const allEvents : ReplayEvent[] = [];

            for( const chunk of chunks )
            {
                for( const frame of ingestContiguousReplayFrame( chunk, ctx ))
                {
                    const off = frame.sessionOffsetMs ?? 0;

                    for( const ev of frame.events )
                    {
                        allEvents.push( cloneReplayEvent( ev, -off ));
                    }
                }
            }

            allEvents.sort(( a, b ) => a.timestamp - b.timestamp );
            const folded  = foldEventsToState( null, allEvents, Number.POSITIVE_INFINITY );
            const heading = [ ...folded.boxes.values() ].find(( b ) => b.text === 'The RAMP Advantage' );
            const subBox  = [ ...folded.boxes.values() ].find(( b ) => b.text === 'Unified platform subtitle' );
            const orphans = [ ...folded.boxes.values() ].filter(( b ) => b.parentId !== undefined && !folded.boxes.has( b.parentId ));

            expect( orphans ).toEqual([]);
            expect( heading ).toBeDefined();
            expect( subBox ).toBeDefined();

            const lastResetSnapTs = Math.max(
                0,
                ...allEvents
                    .filter(( ev ): ev is ReplaySnapshotEvent => ev.type === REPLAY_EVENT_TYPE.SNAPSHOT && !ev.preserveDormant )
                    .map(( ev ) => ev.timestamp )
            );
            const lateMountTs = allEvents
                .filter(( ev ): ev is ReplayPatchEvent => ev.type === REPLAY_EVENT_TYPE.PATCH )
                .filter(( ev ) => ev.upserts.some(( b ) => b.id === heading!.id || b.id === subBox!.id ))
                .map(( ev ) => ev.timestamp );

            expect( lateMountTs.every(( ts ) => ts >= lastResetSnapTs || ts >= 2500 )).toBe( true );
        });

        it( 'hydrates newly revealed sections during continuous fast scrolling before scrollend fires', async () =>
        {
            vi.useFakeTimers();
            const workerMock = installMockWorker( 'instant' );
            cleanups.push(() => workerMock.restore());
            const ioMock = installMockIntersectionObserver();
            cleanups.push(() => ioMock.restore());
            const idleMock = installMockIdleCallback();
            cleanups.push(() => idleMock.restore());

            Object.defineProperty( window, 'innerWidth', { value : 800, configurable : true });
            Object.defineProperty( window, 'innerHeight', { value : 600, configurable : true });
            Object.defineProperty( window, 'scrollX', { value : 0, configurable : true, writable : true });
            Object.defineProperty( window, 'scrollY', { value : 0, configurable : true, writable : true });

            document.body.innerHTML = `
                <div id="above" style="background-color: rgb(30, 41, 59);">Above Section</div>
                <div id="mid" style="background-color: rgb(37, 99, 235);">Mid Section</div>
                <div id="bottom" style="background-color: rgb(22, 163, 74);">Bottom Section</div>
            `;
            const above  = document.getElementById( 'above' ) as HTMLElement;
            const mid    = document.getElementById( 'mid' ) as HTMLElement;
            const bottom = document.getElementById( 'bottom' ) as HTMLElement;
            mockElementLayout( above, { left : 0, top : 0, width : 400, height : 80 });
            mockElementLayout( mid, { left : 0, top : 2000, width : 400, height : 120 });
            mockElementLayout( bottom, { left : 0, top : 4000, width : 400, height : 120 });

            const recorder = new ReplayRecorder({ root : document.body, scrollThrottleMs : 120, viewportMarginPx : 200 });
            activeRecorder = recorder;
            recorder.start();
            await flushMicrotasks();

            const io = ioMock.instances[ 0 ]!;
            io.trigger( above, true );
            io.trigger( mid, false );
            io.trigger( bottom, false );
            idleMock.flushAll();

            // First continuous scroll step: #mid enters view while #isScrolling becomes true (no scrollend)
            vi.advanceTimersByTime( 80 );
            Object.defineProperty( window, 'scrollY', { value : 1900, configurable : true, writable : true });
            mockElementLayout( above, { left : 0, top : -1900, width : 400, height : 80 });
            mockElementLayout( mid, { left : 0, top : 100, width : 400, height : 120 });
            mockElementLayout( bottom, { left : 0, top : 2100, width : 400, height : 120 });
            window.dispatchEvent( new Event( 'scroll' ));
            io.trigger( above, false );
            io.trigger( mid, true );
            idleMock.flushAll();

            // Second continuous scroll step 80ms later (< 150ms resume timeout, so #isScrolling stayed true): #mid already left view
            vi.advanceTimersByTime( 80 );
            Object.defineProperty( window, 'scrollY', { value : 3900, configurable : true, writable : true });
            mockElementLayout( above, { left : 0, top : -3900, width : 400, height : 80 });
            mockElementLayout( mid, { left : 0, top : -1900, width : 400, height : 120 });
            mockElementLayout( bottom, { left : 0, top : 100, width : 400, height : 120 });
            window.dispatchEvent( new Event( 'scroll' ));
            io.trigger( mid, false );
            io.trigger( bottom, true );
            idleMock.flushAll();

            vi.advanceTimersByTime( 200 );
            idleMock.flushAll();

            const events    = decodeReplayFrame( recorder.exportRecording()).events;
            const midPatch  = events.find(( ev ): ev is ReplayPatchEvent => ev.type === REPLAY_EVENT_TYPE.PATCH && ev.upserts.some(( b ) => b.text === 'Mid Section' ));
            const pastScroll = events.find(( ev ) => ev.type === REPLAY_EVENT_TYPE.SCROLL && ev.scrollY === 3900 );

            expect( midPatch ).toBeDefined();
            expect( pastScroll ).toBeDefined();
            expect( midPatch!.timestamp ).toBeLessThan( pastScroll!.timestamp );

            recorder.stop();
            activeRecorder = null;
        });

        it( 'truncates objects deeper than redactMetaValue depth limit and preserves shared non-circular DAG references', () =>
        {
            // Arrange
            const shared = { secret : '123-45-6789' };
            const deep   = { a : { b : { c : { d : { ssn : '999-99-9999' } } } }, first : shared, second : shared };

            // Act
            const redacted = redactMetaValue( deep, 4, new WeakSet<object>()) as Record<string, unknown>;

            // Assert
            const lvl4 = (((( redacted.a as Record<string, unknown> ).b as Record<string, unknown> ).c as Record<string, unknown> ).d );
            expect( lvl4 ).toBe( '[Truncated]' );
            expect( JSON.stringify( redacted )).not.toContain( '999-99-9999' );
            expect( JSON.stringify( redacted )).not.toContain( '123-45-6789' );
            expect( redacted.first ).toEqual({ secret : '••••••••' });
            expect( redacted.second ).toEqual({ secret : '••••••••' });
        });
    });
});
