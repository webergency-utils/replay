import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as PublicBarrel from '../index';
import
{
    REPLAY_CAPTURE_MODE,
    REPLAY_EVENT_TYPE,
    REPLAY_FLAW_KIND,
    REPLAY_PROTOCOL_VERSION,
    ReplayPlayer,
    ReplayRecorder,
    compressReplayFrame,
    createPlayer,
    createRecorder,
    createReplayDecodeContext,
    decodeReplayFrame,
    decompressReplayFrame,
    encodeReplayFrame,
    ingestContiguousReplayFrame,
    isGzipBytes
}
    from '../index';
import { DEFAULT_UNLOAD_BEACON_CAP_BYTES } from '../constants';
import { measureUtf8Bytes } from '../styles';
import type
{
    DecodedReplayFrame,
    ReplayAnimationEvent,
    ReplayBinaryInput,
    ReplayClickEvent,
    ReplayFlushMeta,
    ReplayPatchEvent,
    ReplayRecording,
    ReplaySnapshotEvent,
    VisualBox
}
    from '../types';
import
{
    createTransportSpies,
    flushMicrotasks,
    installMicrotaskCompressionStreams,
    installMockIdleCallback,
    installMockWorker,
    mockElementLayout,
    readShadowComputedStyle
}
    from './mocks/browser-apis';

type BundleAuditMetrics
    =
        {
            esmMinBytes        : number
            esmMinGzBytes      : number
            globalMinBytes     : number
            globalMinGzBytes   : number
            recorderOnlyMinGz  : number
            esmHasDecodeString : boolean
            esmHasPlayerString : boolean
            hasDecodeString    : boolean
            hasPlayerString    : boolean
        };

const TEST_DIR     = dirname( fileURLToPath( import.meta.url ));
const PACKAGE_ROOT = resolve( TEST_DIR, '../..' );

const V1_DIST_ESM_MIN_BYTES    = 229542;
const V1_DIST_GLOBAL_MIN_BYTES = 230043;
const V1_RECORDER_ONLY_MIN_GZ  = 47871;

const MAX_RECORDER_ONLY_MIN_GZ_GROWTH = 42 * 1024; // + Phase R1, R2 & R3 modular recorder split + H/M/L fixes
const MAX_V3_ESM_MIN_BYTES            = V1_DIST_ESM_MIN_BYTES + 124000; // + Record facade SDK, Phase R1, R2 & R3 modular split + H1-H6, M1-M15, handoff & prerender fixes
const MAX_V3_GLOBAL_MIN_BYTES         = V1_DIST_GLOBAL_MIN_BYTES + 124000; // + Record facade SDK, Phase R1, R2 & R3 modular split + H1-H6, M1-M15, handoff & prerender fixes
const MAX_V3_ESM_MIN_GZ_BYTES         = 125400; // + Record facade SDK, Phase R1, R2 & R3 modular split + H1-H6, M1-M15, handoff & prerender fixes
const MAX_V3_GLOBAL_MIN_GZ_BYTES      = 125900; // + Record facade SDK, Phase R1, R2 & R3 modular split + H1-H6, M1-M15, handoff & prerender fixes
const V2_INSPECTABLE_ESM_MIN_GZ_CAP   = 125400; // updated for Phase R1, R2 & R3 modular split + H1-H6, M1-M15, handoff & prerender fixes

function assertNoPassiveBoxIdentity( box: VisualBox ): void
{
    const record = box as unknown as Record<string, unknown>;
    expect( 'selector' in record ).toBe( false );
    expect( 'origId' in record ).toBe( false );
    expect( 'classNames' in record ).toBe( false );
    expect( 'ruleIds' in record ).toBe( false );
}

function assertNoRetiredFrameTables( frame: ReplayRecording ): void
{
    const record = frame as unknown as Record<string, unknown>;
    expect( 'cr' in record ).toBe( false );
    expect( 'kf' in record ).toBe( false );
    expect( 'rv' in record ).toBe( false );
    expect( 'bc' in record ).toBe( false );
}

describe( '@webergency-utils/replay', () =>
{
    let activePlayers: ReplayPlayer[]       = [];
    let activeRecorders: ReplayRecorder[]   = [];
    let cleanupCallbacks: Array<() => void> = [];

    beforeEach(() =>
    {
        activePlayers    = [];
        activeRecorders  = [];
        cleanupCallbacks = [];
        document.head.replaceChildren();
        document.body.replaceChildren();
        Object.defineProperty( window, 'innerWidth', { value : 1024, configurable : true });
        Object.defineProperty( window, 'innerHeight', { value : 768, configurable : true });
        Object.defineProperty( window, 'scrollX', { value : 0, configurable : true, writable : true });
        Object.defineProperty( window, 'scrollY', { value : 0, configurable : true, writable : true });
        Object.defineProperty( window, 'pageXOffset', { value : 0, configurable : true, writable : true });
        Object.defineProperty( window, 'pageYOffset', { value : 0, configurable : true, writable : true });
    });

    afterEach(() =>
    {
        for( const player of activePlayers )
        {
            player.destroy();
        }

        for( const recorder of activeRecorders )
        {
            recorder.stop();
        }

        while( cleanupCallbacks.length > 0 )
        {
            const restore = cleanupCallbacks.pop();
            restore?.();
        }

        vi.useRealTimers();
        vi.restoreAllMocks();
        document.head.replaceChildren();
        document.body.replaceChildren();
    });

    it( 'skips invisible layout wrappers (div#box > div#wrap > div#test) and omits passive DOM identity keys in v3 compact frames', () =>
    {
        // Arrange
        document.body.innerHTML = `
            <div id="box" class="flex flex-col p-5 bg-slate-800 rounded-xl" style="left: 20px; top: 20px; width: 400px; height: 200px; background-color: rgb(30, 41, 59); border-radius: 12px;">
                <div id="wrap" class="w-full h-full" style="left: 20px; top: 20px; width: 360px; height: 160px;">
                    <div id="test" class="px-4 py-3 bg-blue-600 text-white" style="left: 40px; top: 50px; width: 200px; height: 48px; background-color: rgb(37, 99, 235); color: rgb(255, 255, 255);">
                        Submit Order
                    </div>
                </div>
            </div>
        `;
        const recorder = createRecorder({ root : document.body });
        activeRecorders.push( recorder );

        // Act
        recorder.start();
        const recording = recorder.stop();
        const decoded   = decodeReplayFrame( recording );

        // Assert
        expect( recording.v ).toBe( 3 );
        expect( recording.v ).toBe( REPLAY_PROTOCOL_VERSION );
        expect( recording.fn ).toBeUndefined();
        assertNoRetiredFrameTables( recording );
        expect( decoded.version ).toBe( REPLAY_PROTOCOL_VERSION );

        const snapshot = decoded.events[ 0 ];
        expect( snapshot?.type ).toBe( REPLAY_EVENT_TYPE.SNAPSHOT );

        const snap     = snapshot as ReplaySnapshotEvent;
        const outerBox = snap.boxes.find(( b ) => b.w === 400 && b.h === 200 );
        const innerBox = snap.boxes.find(( b ) => b.text === 'Submit Order' );
        const wrapBox  = snap.boxes.find(( b ) => b.w === 360 && b.h === 160 );

        expect( snap.skippedNodes ).toBeGreaterThanOrEqual( 1 );
        expect( snap.boxes ).toHaveLength( 2 );
        expect( outerBox ).toBeDefined();
        expect( innerBox ).toBeDefined();
        expect( innerBox?.w ).toBe( 200 );
        expect( innerBox?.h ).toBe( 48 );
        expect( innerBox?.parentId ).toBe( outerBox?.id );
        expect( wrapBox ).toBeUndefined();

        for( const box of snap.boxes )
        {
            assertNoPassiveBoxIdentity( box );
        }
    });

    it( 'omits off-screen elements outside the viewport margin until hydrated by flushDiff with zero passive identity fields', () =>
    {
        // Arrange
        document.body.innerHTML = `
            <div id="visible-card" class="rounded-lg bg-emerald-500 p-4" style="left: 10px; top: 50px; width: 300px; height: 100px; background-color: rgb(16, 185, 129);">
                Onscreen Card
            </div>
            <div id="offscreen-card" class="rounded-lg bg-red-500 p-4" style="left: 10px; top: 2400px; width: 300px; height: 100px; background-color: rgb(239, 68, 68);">
                Deep Offscreen Card
            </div>
        `;
        const recorder = new ReplayRecorder({
            root             : document.body,
            viewportMarginPx : 100
        });
        activeRecorders.push( recorder );

        // Act
        recorder.start();
        const initial        = recorder.exportRecording();
        const decodedInitial = decodeReplayFrame( initial );
        const offscreen      = document.getElementById( 'offscreen-card' )!;
        offscreen.style.top  = '200px';
        const patch          = recorder.flushDiff();

        // Assert
        const snapshot = decodedInitial.events[ 0 ];
        expect( snapshot?.type ).toBe( REPLAY_EVENT_TYPE.SNAPSHOT );

        const snap = snapshot as ReplaySnapshotEvent;
        expect( snap.boxes.some(( b ) => b.text === 'Onscreen Card' && b.y === 50 )).toBe( true );
        expect( snap.boxes.some(( b ) => b.text === 'Deep Offscreen Card' )).toBe( false );
        expect( patch ).not.toBeNull();
        expect( patch?.upserts.some(( b ) => b.text === 'Deep Offscreen Card' && b.y === 200 )).toBe( true );

        for( const box of [ ...snap.boxes, ...( patch?.upserts ?? []) ])
        {
            assertNoPassiveBoxIdentity( box );
        }
    });

    it( 'Covers AE1, AE2, AE3, AE5: records a full lookahead utility-class session (CSS spinner loop, card drag trajectory, 300ms dropdown open/close, complete hover reset, masked password burst, rage-click flaw, runtime error) through gzip ReplayTransport into ReplayPlayer', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const restoreStreams = installMicrotaskCompressionStreams();
        cleanupCallbacks.push( restoreStreams );
        const workerMock = installMockWorker( 'instant' );
        cleanupCallbacks.push(() => workerMock.restore());
        const idleMock = installMockIdleCallback();
        cleanupCallbacks.push(() => idleMock.restore());

        document.body.innerHTML = `
            <div id="app-root" class="flex flex-col gap-4 p-6 bg-slate-950" style="left: 0px; top: 0px; width: 720px; height: 520px; background-color: rgb(2, 6, 23);">
                <div id="sync-spinner" class="animate-spin rounded-full border-2 border-sky-400" style="background-color: rgb(14, 165, 233); color: rgb(255, 255, 255);">
                    Syncing
                </div>
                <div id="drag-card" class="flex items-center px-4 py-2 bg-slate-900 rounded-xl shadow-lg text-slate-100" style="transform: translate3d(0px, 0px, 0px); background-color: rgb(15, 23, 42); color: rgb(241, 245, 249);">
                    Draggable Kanban Card
                </div>
                <button id="menu-trigger" type="button" class="flex items-center px-4 py-2 bg-blue-600 rounded-xl shadow-lg text-white" style="background-color: rgb(37, 99, 235); color: rgb(255, 255, 255);">
                    Actions Menu
                </button>
                <button id="hover-reset-btn" type="button" class="px-4 py-2 rounded-lg transition-opacity" style="opacity: 0.6; background-color: rgb(240, 240, 240); color: rgb(15, 23, 42);">
                    Ghost Reset CTA
                </button>
                <input id="secret-input" name="password" type="password" value="" class="px-3 py-2 bg-slate-900 rounded-lg border border-slate-700" style="background-color: rgb(15, 23, 42); color: rgb(248, 250, 252);" />
                <div id="billing-card" class="flex items-center px-4 py-3 bg-slate-900 rounded-xl shadow-lg text-slate-200" style="background-color: rgb(30, 41, 59); color: rgb(226, 232, 240);">
                    Non-Clickable Summary Tile
                </div>
            </div>
            <div id="player-host" style="left: 0px; top: 0px; width: 800px; height: 600px;"></div>
        `;

        const appRoot       = document.getElementById( 'app-root' ) as HTMLElement;
        const spinnerEl     = document.getElementById( 'sync-spinner' ) as HTMLElement;
        const dragCardEl    = document.getElementById( 'drag-card' ) as HTMLElement;
        const menuTriggerEl = document.getElementById( 'menu-trigger' ) as HTMLButtonElement;
        const hoverResetBtn = document.getElementById( 'hover-reset-btn' ) as HTMLButtonElement;
        const secretInputEl = document.getElementById( 'secret-input' ) as HTMLInputElement;
        const billingCardEl = document.getElementById( 'billing-card' ) as HTMLElement;
        const playerHost    = document.getElementById( 'player-host' ) as HTMLElement;

        mockElementLayout( appRoot, { left : 0, top : 0, width : 720, height : 520 });
        mockElementLayout( spinnerEl, { left : 24, top : 24, width : 48, height : 48 });
        mockElementLayout( dragCardEl, { left : 96, top : 24, width : 240, height : 52 });
        mockElementLayout( menuTriggerEl, { left : 24, top : 96, width : 150, height : 40 });
        mockElementLayout( hoverResetBtn, { left : 200, top : 96, width : 170, height : 40 });
        mockElementLayout( secretInputEl, { left : 24, top : 164, width : 220, height : 38 });
        mockElementLayout( billingCardEl, { left : 24, top : 228, width : 280, height : 64 });

        Object.defineProperty( spinnerEl, 'getAnimations', {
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
                                    duration   : 800,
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

        const hoveredElements = new Set<Element>();
        const origMatches     = Element.prototype.matches;
        vi.spyOn( Element.prototype, 'matches' ).mockImplementation( function( this: Element, selector: string )
        {
            if( selector === ':hover' )
            {
                return hoveredElements.has( this );
            }

            return origMatches.call( this, selector );
        });

        const realGetComputedStyle = window.getComputedStyle.bind( window );
        vi.spyOn( window, 'getComputedStyle' ).mockImplementation(( el: Element, pseudo?: string | null ) =>
        {
            const base = realGetComputedStyle( el, pseudo );

            if( el === spinnerEl )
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

            if( el === hoverResetBtn && hoveredElements.has( hoverResetBtn ))
            {
                return new Proxy( base, {
                    get( target, prop, receiver )
                    {
                        if( prop === 'opacity' ){ return '1' }

                        if( prop === 'backgroundColor' ){ return 'rgba(0, 0, 0, 0)' }

                        const val = Reflect.get( target, prop, receiver );

                        return typeof val === 'function' ? val.bind( target ) : val;
                    }
                });
            }

            return base;
        });

        let dropdownMenuEl: HTMLDivElement | null    = null;
        let dropdownItemEl: HTMLButtonElement | null = null;

        menuTriggerEl.addEventListener( 'click', () =>
        {
            dropdownMenuEl           = document.createElement( 'div' );
            dropdownMenuEl.id        = 'transient-dropdown';
            dropdownMenuEl.className = 'flex flex-col p-2 bg-slate-800 rounded-xl shadow-xl';
            dropdownMenuEl.setAttribute( 'style', 'background-color: rgb(30, 41, 59); color: rgb(255, 255, 255);' );
            mockElementLayout( dropdownMenuEl, { left : 24, top : 140, width : 180, height : 56 });

            dropdownItemEl             = document.createElement( 'button' );
            dropdownItemEl.id          = 'dropdown-archive-opt';
            dropdownItemEl.type        = 'button';
            dropdownItemEl.className   = 'px-3 py-2 bg-emerald-600 rounded-lg text-white';
            dropdownItemEl.textContent = 'Archive Sprint';
            dropdownItemEl.setAttribute( 'data-testid', 'archive-sprint' );
            dropdownItemEl.setAttribute( 'style', 'background-color: rgb(5, 150, 105); color: rgb(255, 255, 255);' );
            mockElementLayout( dropdownItemEl, { left : 30, top : 148, width : 168, height : 40 });

            dropdownItemEl.addEventListener( 'click', () =>
            {
                dropdownMenuEl?.remove();
            });

            dropdownMenuEl.appendChild( dropdownItemEl );
            appRoot.appendChild( dropdownMenuEl );
        });

        const transportSpies = createTransportSpies();
        cleanupCallbacks.push(() => transportSpies.restore());

        const flushedChunks: Array<{ frame : ReplayRecording, meta : ReplayFlushMeta }> = [];
        let capturedErrorMsg = '';

        const recorder = createRecorder({
            root              : appRoot,
            mode              : REPLAY_CAPTURE_MODE.CONTINUOUS,
            endpoint          : 'https://ingest.example.com/v3/replay',
            chunkIntervalMs   : 2000,
            lookaheadWindowMs : 2000,
            pointerThrottleMs : 0,
            onError           : ( err ) =>
            {
                capturedErrorMsg = err.message;
            },
            onFlush : ( frame, meta ) =>
            {
                flushedChunks.push({ frame : frame, meta : meta });
            }
        });
        activeRecorders.push( recorder );

        // Act
        recorder.start();
        await flushMicrotasks();

        // 1. AE1: Start cyclic CSS spinner + multi-step card drag trajectory
        spinnerEl.dispatchEvent( new Event( 'animationstart', { bubbles : true }));

        for( let step = 1; step <= 24; step++ )
        {
            vi.advanceTimersByTime( 20 );
            dragCardEl.style.transform = `translate3d(${step * 8}px, ${step * 3}px, 0px)`;
            await flushMicrotasks( 2 );

            if( step % 3 === 0 )
            {
                idleMock.flushAll({ timeRemainingMs : 8 });
            }
        }

        // 2. AE2: Open transient dropdown on trigger click, then select option and close 300ms later inside 2000ms lookahead window
        vi.advanceTimersByTime( 40 );
        menuTriggerEl.dispatchEvent( new MouseEvent( 'click', { bubbles : true, clientX : 60, clientY : 112 }));
        await flushMicrotasks();
        vi.advanceTimersByTime( 32 );
        await flushMicrotasks();

        vi.advanceTimersByTime( 268 );
        dropdownItemEl!.dispatchEvent( new MouseEvent( 'click', { bubbles : true, clientX : 72, clientY : 164 }));
        await flushMicrotasks();
        vi.advanceTimersByTime( 32 );
        await flushMicrotasks();

        // 3. AE3: Hover button whose resting style sets opacity: 0.6 & bg: rgb(240, 240, 240) and :hover resets to opacity: 1 & transparent
        vi.advanceTimersByTime( 100 );
        hoveredElements.add( hoverResetBtn );
        window.dispatchEvent( new MouseEvent( 'mousemove', { bubbles : true, clientX : 240, clientY : 112 }));
        hoverResetBtn.dispatchEvent( new MouseEvent( 'mouseover', { bubbles : true, clientX : 240, clientY : 112 }));
        await flushMicrotasks();
        vi.advanceTimersByTime( 20 );
        idleMock.flushAll({ timeRemainingMs : 8 });
        vi.advanceTimersByTime( 160 );

        hoveredElements.delete( hoverResetBtn );
        window.dispatchEvent( new MouseEvent( 'mousemove', { bubbles : true, clientX : 12, clientY : 12 }));
        hoverResetBtn.dispatchEvent( new MouseEvent( 'mouseout', { bubbles : true, clientX : 12, clientY : 12 }));
        await flushMicrotasks();
        vi.advanceTimersByTime( 60 );
        idleMock.flushAll({ timeRemainingMs : 8 });

        // 4. Masked password typing burst (5 keystrokes within 1500ms -> single coalesced INPUT scrubber pin, fixed mask '••••••••')
        const typedProgression = [ 'h', 'hu', 'hun', 'hunt', 'hunter2' ];

        for( const partial of typedProgression )
        {
            vi.advanceTimersByTime( 120 );
            secretInputEl.value = partial;
            secretInputEl.dispatchEvent( new Event( 'input', { bubbles : true }));
            await flushMicrotasks();
            vi.advanceTimersByTime( 32 );
            await flushMicrotasks();
        }

        // 5. AE5: Rage-click FLAW on non-clickable tile + runtime ERROR
        vi.advanceTimersByTime( 200 );

        for( let clickIdx = 0; clickIdx < 4; clickIdx++ )
        {
            vi.advanceTimersByTime( 50 );
            billingCardEl.dispatchEvent( new MouseEvent( 'click', { bubbles : true, clientX : 110, clientY : 254 }));
        }

        await flushMicrotasks();
        vi.advanceTimersByTime( 150 );
        idleMock.flushAll({ timeRemainingMs : 8 });

        spinnerEl.dispatchEvent( new Event( 'animationend', { bubbles : true }));
        recorder.recordError( new TypeError( 'Cannot read properties of null (reading "id")' ));
        await flushMicrotasks();

        // Settle and flush remaining continuous lookahead chunks through gzip ReplayTransport
        await recorder.flushChunk();
        const standaloneRecording = recorder.stop();

        restoreStreams();
        vi.useRealTimers();

        const nativeGzRoundTrip = await decompressReplayFrame( await compressReplayFrame( standaloneRecording ));

        const sortedChunks = [ ...flushedChunks ].sort(( a, b ) => ( a.frame.fn ?? 0 ) - ( b.frame.fn ?? 0 ));
        const decodeCtx    = createReplayDecodeContext();
        const allEvents    = sortedChunks
            .flatMap(( c ) => ingestContiguousReplayFrame( c.frame, decodeCtx ))
            .flatMap(( f ) => f.events );

        const gzipStreamPayloads: ReplayBinaryInput[] = sortedChunks.map(( c ) => c.meta.wireData as Uint8Array );
        const player = createPlayer( playerHost, gzipStreamPayloads, { controls : true });
        activePlayers.push( player );
        await player.ready;

        const snap        = allEvents.find(( ev ): ev is ReplaySnapshotEvent => ev.type === REPLAY_EVENT_TYPE.SNAPSHOT )!;
        const spinnerBox  = snap.boxes.find(( b ) => b.text === 'Syncing' )!;
        const dragBox     = snap.boxes.find(( b ) => b.text === 'Draggable Kanban Card' )!;
        const hoverBtnBox = snap.boxes.find(( b ) => b.text === 'Ghost Reset CTA' )!;
        const inputBox    = snap.boxes.find(( b ) => b.tag === 'input' )!;

        const openPatch = allEvents.find(
            ( ev ): ev is ReplayPatchEvent =>
                ev.type === REPLAY_EVENT_TYPE.PATCH && ev.upserts.some(( u ) => u.text === 'Archive Sprint' )
        )!;
        const archiveBox = openPatch.upserts.find(( u ) => u.text === 'Archive Sprint' )!;
        const closePatch = allEvents.find(
            ( ev ): ev is ReplayPatchEvent =>
                ev.type === REPLAY_EVENT_TYPE.PATCH && ev.removals.includes( archiveBox.id )
        )!;
        const hoverEnterEv = allEvents.find(
            ( ev ) => ev.type === REPLAY_EVENT_TYPE.HOVER && ev.hoveredIds.includes( hoverBtnBox.id )
        )!;
        const hoverLeaveEv = allEvents.find(
            ( ev ) =>
                ev.type === REPLAY_EVENT_TYPE.HOVER &&
                ev.timestamp > hoverEnterEv.timestamp &&
                !ev.hoveredIds.includes( hoverBtnBox.id )
        )!;

        // Probe stage across dropdown open -> dropdown close -> hover active -> hover cleared -> final state
        const shadowRoot    = player.shadowRoot;
        const midDropdownTs = Math.floor(( openPatch.timestamp + closePatch.timestamp ) / 2 );
        player.seek( midDropdownTs );
        const dropdownMountedMidWindow = shadowRoot.querySelector( `[data-box-id="${archiveBox.id}"]` )?.textContent ?? '';

        player.seek( closePatch.timestamp + 10 );
        const dropdownAfterClose = shadowRoot.querySelector( `[data-box-id="${archiveBox.id}"]` );

        player.seek( hoverEnterEv.timestamp - 10 );
        const hoverBtnBeforeEl = shadowRoot.querySelector( `[data-box-id="${hoverBtnBox.id}"]` ) as HTMLElement;
        const restComputed     = readShadowComputedStyle( hoverBtnBeforeEl );
        const restOpacity      = restComputed.opacity;
        const restBg           = restComputed.backgroundColor;

        player.seek( hoverEnterEv.timestamp + 60 );
        const hoverBtnActiveEl = shadowRoot.querySelector( `[data-box-id="${hoverBtnBox.id}"]` ) as HTMLElement;
        const hoverActiveAttr  = hoverBtnActiveEl.getAttribute( 'data-replay-hover' );
        const hoveredComputed  = readShadowComputedStyle( hoverBtnActiveEl );
        const hoveredOpacity   = hoveredComputed.opacity;
        const hoveredBg        = hoveredComputed.backgroundColor;

        player.seek( hoverLeaveEv.timestamp + 10 );
        const hoverBtnAfterEl  = shadowRoot.querySelector( `[data-box-id="${hoverBtnBox.id}"]` ) as HTMLElement;
        const restoredComputed = readShadowComputedStyle( hoverBtnAfterEl );
        const restoredOpacity  = restoredComputed.opacity;
        const restoredBg       = restoredComputed.backgroundColor;

        player.seek( player.duration );
        const stageInputEl          = shadowRoot.querySelector( `[data-box-id="${inputBox.id}"]` ) as HTMLInputElement | null;
        const finalMaskedInputValue = stageInputEl?.value;
        const stageDragEl           = shadowRoot.querySelector( `[data-box-id="${dragBox.id}"]` ) as HTMLElement | null;

        const pinButtons = Array.from( shadowRoot.querySelectorAll<HTMLButtonElement>( '[data-pin-kind]' ));
        const inputPins  = pinButtons.filter(( btn ) => btn.getAttribute( 'data-pin-kind' ) === 'input' );
        const flawPins   = pinButtons.filter(( btn ) => btn.getAttribute( 'data-pin-kind' ) === 'flaw' );
        const errorPins  = pinButtons.filter(( btn ) => btn.getAttribute( 'data-pin-kind' ) === 'error' );
        const clickPins  = pinButtons.filter(( btn ) => btn.getAttribute( 'data-pin-kind' ) === 'click' );

        errorPins[ 0 ]?.click();
        const seekTimeAtErrorPin = player.currentTime;
        flawPins[ 0 ]?.click();
        const seekTimeAtFlawPin = player.currentTime;
        inputPins[ 0 ]?.click();
        const seekTimeAtInputPin = player.currentTime;

        player.toggleFullscreen();
        const fullscreenAfterOpen = player.isFullscreen;
        player.toggleScaleMode();
        const scaleModeAfterToggle = player.scaleMode;
        player.toggleFullscreen();
        const fullscreenAfterClose = player.isFullscreen;

        // Assert
        expect( sortedChunks.length ).toBeGreaterThanOrEqual( 1 );
        expect( sortedChunks.every(( c ) => c.meta.encoding === 'gzip' && isGzipBytes( c.meta.wireData as Uint8Array ))).toBe( true );
        expect( nativeGzRoundTrip ).toEqual( standaloneRecording );
        expect( capturedErrorMsg ).toContain( 'Cannot read properties of null' );

        for( const chunk of sortedChunks )
        {
            expect( chunk.frame.v ).toBe( 3 );
            assertNoRetiredFrameTables( chunk.frame );
        }

        for( const ev of allEvents )
        {
            if( ev.type === REPLAY_EVENT_TYPE.SNAPSHOT )
            {
                for( const b of ev.boxes )
                {
                    assertNoPassiveBoxIdentity( b );
                }
            }
            else if( ev.type === REPLAY_EVENT_TYPE.PATCH )
            {
                for( const b of ev.upserts )
                {
                    assertNoPassiveBoxIdentity( b );
                }
            }
        }

        // AE1: Cyclic spinner loop (periodMs: 800) + simplified RDP card drag trajectory
        const animations  = allEvents.filter(( ev ): ev is ReplayAnimationEvent => ev.type === REPLAY_EVENT_TYPE.ANIMATION );
        const spinnerAnim = animations.find(( a ) => a.targetId === spinnerBox.id && a.periodMs !== undefined );
        const dragAnim    = animations.find(( a ) => a.targetId === dragBox.id );

        expect( spinnerAnim ).toBeDefined();
        expect( spinnerAnim?.periodMs ).toBe( 800 );
        expect( dragAnim ).toBeDefined();
        expect( dragAnim!.keyframes.length ).toBeLessThan( 16 );
        expect( dragAnim!.keyframes[ 0 ]?.transform ).toBe( 'translate3d(0px, 0px, 0px)' );
        expect( dragAnim!.keyframes[ dragAnim!.keyframes.length - 1 ]?.transform ).toBe( 'translate3d(192px, 72px, 0px)' );
        expect( stageDragEl ).not.toBeNull();

        // AE2: Sub-second 300ms dropdown open & close both survive intra-window coalescing
        expect( openPatch ).toBeDefined();
        expect( closePatch ).toBeDefined();
        expect( closePatch.timestamp ).toBeGreaterThan( openPatch.timestamp );
        expect( dropdownMountedMidWindow ).toContain( 'Archive Sprint' );
        expect( dropdownAfterClose ).toBeNull();

        // AE3: Complete computed hoverStyleId replacement resets resting opacity: 0.6 & bg: rgb(240, 240, 240)
        expect( restOpacity ).toBe( '0.6' );
        expect( restBg ).toBe( 'rgb(240, 240, 240)' );
        expect( hoverActiveAttr ).toBe( 'true' );
        expect( hoveredOpacity ).not.toBe( '0.6' );
        expect( hoveredBg ).not.toBe( 'rgb(240, 240, 240)' );
        expect( restoredOpacity ).toBe( '0.6' );
        expect( restoredBg ).toBe( 'rgb(240, 240, 240)' );

        // Masked password burst & single coalesced INPUT pin omitting typed/masked values
        expect( finalMaskedInputValue ).toBe( '••••••••' );
        expect( stageInputEl?.value ).toBe( '••••••••' );
        expect( inputPins ).toHaveLength( 1 );

        for( const pinBtn of pinButtons )
        {
            expect( pinBtn.title ).not.toContain( 'hunter2' );
            expect( pinBtn.title ).not.toContain( '•••••••' );
        }

        // AE5: Scrubber pins seek accurately, Flaw-Reel stays scoped to ERROR + FLAW, and stage exposes zero inspect attributes
        expect( clickPins.length ).toBeGreaterThanOrEqual( 2 );
        expect( flawPins ).toHaveLength( 1 );
        expect( errorPins ).toHaveLength( 1 );
        expect( allEvents.some(( ev ) => ev.type === REPLAY_EVENT_TYPE.FLAW && ev.kind === REPLAY_FLAW_KIND.REPEATED_NON_CLICKABLE )).toBe( true );

        const errorEv = allEvents.find(( ev ) => ev.type === REPLAY_EVENT_TYPE.ERROR )!;
        const flawEv  = allEvents.find(( ev ) => ev.type === REPLAY_EVENT_TYPE.FLAW )!;
        const inputEv = allEvents.find(( ev ) => ev.type === REPLAY_EVENT_TYPE.INPUT )!;
        expect( seekTimeAtErrorPin ).toBe( errorEv.timestamp );
        expect( seekTimeAtFlawPin ).toBe( flawEv.timestamp );
        expect( seekTimeAtInputPin ).toBe( inputEv.timestamp );

        const flawWindows = player.getFlawWindows();
        expect( flawWindows.flatMap(( w ) => w.pins )).toHaveLength( 2 );
        expect(
            flawWindows.flatMap(( w ) => w.pins ).every(
                ( p ) => p.type === REPLAY_EVENT_TYPE.ERROR || p.type === REPLAY_EVENT_TYPE.FLAW
            )
        ).toBe( true );

        const toolbarButtons = Array.from( shadowRoot.querySelectorAll( 'button' )).map(( b ) => b.textContent ?? '' );
        expect( toolbarButtons.some(( label ) => /inspect/i.test( label ))).toBe( false );
        expect( shadowRoot.querySelector( '[data-selector]' )).toBeNull();
        expect( shadowRoot.querySelector( '[data-orig-id]' )).toBeNull();
        expect( playerHost.querySelector( '[data-box-id]' )).toBeNull();

        for( const stageBoxEl of Array.from( shadowRoot.querySelectorAll<HTMLElement>( '[data-box-id]' )))
        {
            const classTokens = stageBoxEl.className.trim().length > 0
                ? stageBoxEl.className.trim().split( /\s+/ )
                : [];
            expect( classTokens.every(( tok ) => /^r-s\d+$/.test( tok ))).toBe( true );
        }

        expect( player ).toBeInstanceOf( ReplayPlayer );
        expect( fullscreenAfterOpen ).toBe( true );
        expect( scaleModeAfterToggle ).toBe( 'actual' );
        expect( fullscreenAfterClose ).toBe( false );
    });

    it( 'Covers AE4: flushes trailing events and latest settled state via navigator.sendBeacon on mid-window pagehide with zero unload DOM layout/style reads and replays cleanly in ReplayPlayer', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        const restoreStreams = installMicrotaskCompressionStreams();
        cleanupCallbacks.push( restoreStreams );
        const workerMock = installMockWorker( 'instant' );
        cleanupCallbacks.push(() => workerMock.restore());
        const idleMock = installMockIdleCallback();
        cleanupCallbacks.push(() => idleMock.restore());
        const transportSpies = createTransportSpies();
        cleanupCallbacks.push(() => transportSpies.restore());

        document.body.innerHTML = `
            <div id="checkout-root" style="background-color: rgb(15, 23, 42);">
                <button id="pay-now-btn" type="button" class="px-4 py-2 bg-blue-600 rounded-lg text-white" style="background-color: rgb(37, 99, 235); color: rgb(255, 255, 255);">
                    Confirm Payment
                </button>
                <div id="order-banner" class="px-4 py-3 bg-slate-800 rounded-lg text-slate-100" style="background-color: rgb(30, 41, 59); color: rgb(248, 250, 252);">
                    Cart Ready
                </div>
            </div>
            <div id="unload-player-host" style="left: 0px; top: 0px; width: 800px; height: 600px;"></div>
        `;

        const checkoutRoot = document.getElementById( 'checkout-root' ) as HTMLElement;
        const payNowBtn    = document.getElementById( 'pay-now-btn' ) as HTMLButtonElement;
        const orderBanner  = document.getElementById( 'order-banner' ) as HTMLElement;
        const playerHost   = document.getElementById( 'unload-player-host' ) as HTMLElement;

        mockElementLayout( checkoutRoot, { left : 0, top : 0, width : 640, height : 360 });
        mockElementLayout( payNowBtn, { left : 24, top : 24, width : 168, height : 42 });
        mockElementLayout( orderBanner, { left : 24, top : 84, width : 340, height : 56 });

        const recorder = createRecorder({
            root              : checkoutRoot,
            mode              : REPLAY_CAPTURE_MODE.CONTINUOUS,
            endpoint          : 'https://replay.example.com/v3-stream',
            chunkIntervalMs   : 2000,
            lookaheadWindowMs : 2000
        });
        activeRecorders.push( recorder );
        recorder.start();
        await flushMicrotasks();

        // Flush initial t = 0 snapshot chunk at t = 2000ms (T_settled = 0)
        vi.advanceTimersByTime( 2000 );
        await flushMicrotasks();

        // Sample an intra-window settled visual update via idle slice at t = 2500ms
        vi.advanceTimersByTime( 500 );
        orderBanner.textContent = 'Authorizing Card Token';
        await flushMicrotasks();
        idleMock.flushAll({ timeRemainingMs : 12 });

        // Queue dirty DOM mutations 100ms before sudden crash + click + pagehide WITHOUT running idle slices
        vi.advanceTimersByTime( 300 );
        const unsampledNode       = document.createElement( 'div' );
        unsampledNode.textContent = 'Unsampled Dirty Toast 100ms Before Exit';
        checkoutRoot.appendChild( unsampledNode );
        orderBanner.style.backgroundColor = 'rgb(220, 38, 38)';
        await flushMicrotasks();
        vi.advanceTimersByTime( 100 );

        const computedStyleSpy = vi.spyOn( window, 'getComputedStyle' );
        const rectSpy          = vi.spyOn( Element.prototype, 'getBoundingClientRect' );
        const qsaSpy           = vi.spyOn( Element.prototype, 'querySelectorAll' );

        // Act
        window.dispatchEvent( new MouseEvent( 'mousemove', { bubbles : true, clientX : 84, clientY : 42 }));
        payNowBtn.dispatchEvent( new MouseEvent( 'click', { bubbles : true, clientX : 84, clientY : 42 }));
        window.dispatchEvent( new ErrorEvent( 'error', { message : 'Checkout Gateway Socket Closed' }));
        window.dispatchEvent( new Event( 'pagehide' ));

        const unloadComputedStyleCalls = computedStyleSpy.mock.calls.length;
        const unloadRectCalls          = rectSpy.mock.calls.length;
        const unloadQsaCalls           = qsaSpy.mock.calls.length;

        const fetchCountAtExit = transportSpies.fetchCalls.length;
        const beaconCall       = transportSpies.beaconCalls[ 0 ];
        const streamWireChunks = [
            ...transportSpies.fetchCalls.map(( f ) => f.bodyBytes! ),
            ...( beaconCall?.bodyBytes ? [ beaconCall.bodyBytes ] : [])
        ];

        restoreStreams();
        vi.useRealTimers();

        const player = createPlayer( playerHost, streamWireChunks, { controls : true });
        activePlayers.push( player );
        await player.ready;
        player.seek( player.duration );

        const stageText    = player.shadowRoot.textContent ?? '';
        const errorPinBtns = player.shadowRoot.querySelectorAll( '[data-pin-kind="error"]' );
        const clickPinBtns = player.shadowRoot.querySelectorAll( '[data-pin-kind="click"]' );

        // Assert
        expect( unloadComputedStyleCalls ).toBe( 0 );
        expect( unloadRectCalls ).toBe( 0 );
        expect( unloadQsaCalls ).toBe( 0 );

        expect( fetchCountAtExit ).toBe( 1 );
        expect( transportSpies.beaconCalls ).toHaveLength( 1 );
        expect( beaconCall!.byteLength ).toBeLessThanOrEqual( DEFAULT_UNLOAD_BEACON_CAP_BYTES );

        expect( stageText ).toContain( 'Authorizing Card Token' );
        expect( stageText ).toContain( 'Checkout Gateway Socket Closed' );
        expect( stageText ).not.toContain( 'Unsampled Dirty Toast 100ms Before Exit' );
        expect( errorPinBtns.length ).toBe( 1 );
        expect( clickPinBtns.length ).toBe( 1 );
    });

    it( 'neutralizes hostile DOM and untrusted v3 frames (<script>, <evil-widget>, javascript: URLs, inline SVG event/script/foreignObject payloads, @import/body CSS breakouts, and __proto__/constructor pollution) while preserving safe <svg><path/></svg>', () =>
    {
        // Arrange
        document.body.innerHTML = `
            <div id="hostile-live-root" style="left: 0px; top: 0px; width: 500px; height: 400px; background-color: rgb(15, 23, 42);">
                <evil-widget __proto__="polluted" constructor="polluted" style="left: 10px; top: 10px; width: 160px; height: 40px; background-color: rgb(30, 41, 59); background-image: url(javascript:alert(1)); color: rgb(255, 255, 255);">
                    Live Custom Widget
                </evil-widget>
                <div id="live-svg-wrap" style="left: 10px; top: 70px; width: 64px; height: 64px;">
                    <svg id="live-hostile-svg" width="48" height="48" viewBox="0 0 16 16" onload="window.__xss=1" style="left: 10px; top: 70px; width: 48px; height: 48px;">
                        <foreignObject><div onclick="window.__xss=3">foreign</div></foreignObject>
                        <path d="M0 0L10 10" stroke="#38bdf8" />
                    </svg>
                </div>
            </div>
            <div id="live-security-host"></div>
            <div id="wire-security-host"></div>
        `;

        const hostileLiveRoot = document.getElementById( 'hostile-live-root' ) as HTMLElement;
        const liveHostileSvg  = document.getElementById( 'live-hostile-svg' ) as Element;
        const liveHost        = document.getElementById( 'live-security-host' ) as HTMLElement;
        const wireHost        = document.getElementById( 'wire-security-host' ) as HTMLElement;
        mockElementLayout( liveHostileSvg, { left : 10, top : 70, width : 48, height : 48 });

        const untrustedDecoded: DecodedReplayFrame =
        {
            version   : REPLAY_PROTOCOL_VERSION,
            createdAt : 1700000000000,
            duration  : 500,
            styles :
            {
                1 :
                {
                    bg      : 'rgb(15, 23, 42); } @import url("https://evil.test/steal.css"); body { background: red',
                    bgImage : 'url(javascript:alert(1))'
                },
                2 :
                {
                    bg    : 'rgb(30, 41, 59)',
                    color : 'rgb(248, 250, 252)'
                }
            },
            stats :
            {
                totalDomNodes  : 5,
                capturedBoxes  : 4,
                skippedNodes   : 1,
                uniqueStyles   : 2,
                eventCount     : 1,
                errorCount     : 0,
                estimatedBytes : 256
            },
            events :
            [
                {
                    type          : REPLAY_EVENT_TYPE.SNAPSHOT,
                    timestamp     : 0,
                    viewportW     : 800,
                    viewportH     : 600,
                    scrollX       : 0,
                    scrollY       : 0,
                    background    : '#0f172a',
                    totalDomNodes : 5,
                    skippedNodes  : 1,
                    boxes :
                    [
                        {
                            id      : 1,
                            tag     : 'script',
                            x       : 10,
                            y       : 10,
                            w       : 100,
                            h       : 30,
                            styleId : 1,
                            order   : 1,
                            text    : 'window.__xssExecuted = true;'
                        },
                        {
                            id      : 2,
                            tag     : 'evil-widget',
                            x       : 10,
                            y       : 48,
                            w       : 140,
                            h       : 36,
                            styleId : 2,
                            order   : 2,
                            text    : 'Downgraded Widget'
                        },
                        {
                            id      : 3,
                            tag     : 'img',
                            x       : 10,
                            y       : 96,
                            w       : 80,
                            h       : 60,
                            styleId : 1,
                            order   : 3,
                            src     : 'javascript:alert(1)'
                        },
                        {
                            id      : 4,
                            tag     : 'div',
                            x       : 10,
                            y       : 168,
                            w       : 64,
                            h       : 64,
                            styleId : 2,
                            order   : 4,
                            svg     : '<svg onload="window.__xss=1"><script>window.__xss=2</script><foreignObject><iframe src="javascript:alert(1)"></iframe></foreignObject><path d="M0 0L10 10"/></svg>'
                        }
                    ]
                }
            ]
        };

        const baseWireJson = JSON.stringify( encodeReplayFrame( untrustedDecoded ));
        const pollutedJson = baseWireJson.replace(
            /^\{/,
            '{"__proto__":{"polluted":"yes"},"constructor":{"prototype":{"polluted":"yes"}},'
        );

        // Act
        const recorder = createRecorder({ root : hostileLiveRoot });
        activeRecorders.push( recorder );
        recorder.start();
        const liveRecording = recorder.stop();

        const livePlayer = createPlayer( liveHost, liveRecording );
        const wirePlayer = createPlayer( wireHost, pollutedJson );
        activePlayers.push( livePlayer, wirePlayer );

        const wireScopedStyleText = wirePlayer.shadowRoot.querySelector( 'style[data-replay-scoped-styles="1"]' )?.textContent ?? '';
        const liveScopedStyleText = livePlayer.shadowRoot.querySelector( 'style[data-replay-scoped-styles="1"]' )?.textContent ?? '';
        const downgradedScriptBox = wirePlayer.shadowRoot.querySelector( '[data-box-id="1"]' ) as HTMLElement | null;
        const downgradedWidgetBox = wirePlayer.shadowRoot.querySelector( '[data-box-id="2"]' ) as HTMLElement | null;
        const jsImgBox            = wirePlayer.shadowRoot.querySelector( '[data-box-id="3"]' ) as HTMLElement | null;
        const safeSvgBox          = wirePlayer.shadowRoot.querySelector( '[data-box-id="4"]' ) as HTMLElement | null;

        // Assert
        for( const root of [ liveHost, wireHost, livePlayer.shadowRoot, wirePlayer.shadowRoot ])
        {
            expect( root.querySelector( 'script' )).toBeNull();
            expect( root.querySelector( 'iframe' )).toBeNull();
            expect( root.querySelector( 'foreignObject' )).toBeNull();
            expect( root.querySelector( 'evil-widget' )).toBeNull();

            for( const el of Array.from( root.querySelectorAll( '*' )))
            {
                for( const attr of Array.from( el.attributes ))
                {
                    expect( attr.name.toLowerCase().startsWith( 'on' )).toBe( false );
                    expect( attr.value.toLowerCase()).not.toContain( 'javascript:' );
                }
            }
        }

        expect( downgradedScriptBox?.tagName.toLowerCase()).toBe( 'div' );
        expect( downgradedWidgetBox?.tagName.toLowerCase()).toBe( 'div' );
        expect( jsImgBox?.getAttribute( 'src' ) ?? '' ).toBe( '' );
        expect( safeSvgBox?.querySelector( 'svg path[d="M0 0L10 10"]' )).not.toBeNull();
        expect( livePlayer.shadowRoot.querySelector( 'svg path[d="M0 0L10 10"]' )).not.toBeNull();

        for( const cssText of [ wireScopedStyleText, liveScopedStyleText ])
        {
            expect( cssText ).not.toContain( '@import' );
            expect( cssText ).not.toContain( 'body {' );
            expect( cssText.toLowerCase()).not.toContain( 'javascript:' );
        }

        expect(( window as Window & { __xss? : number, __xssExecuted? : boolean }).__xss ).toBeUndefined();
        expect(( window as Window & { __xss? : number, __xssExecuted? : boolean }).__xssExecuted ).toBeUndefined();
        const cleanObject: Record<string, unknown> = {};
        expect( cleanObject.polluted ).toBeUndefined();
    });

    it( 'exports built dist v3 surface without retired inspector/slicer symbols, rejects legacy v1 and v2 payloads, and runs createCompactorKernel isolated on trajectories and cyclic css-loop tracks', async () =>
    {
        // Arrange
        const distMod       = await import( '../../dist/index.js' ) as unknown as Record<string, unknown> & typeof PublicBarrel;
        const kernelFactory = distMod.createCompactorKernel;

        const legacyV1Json = JSON.stringify({
            version   : 1,
            createdAt : 1700000000000,
            duration  : 0,
            styles    : {},
            events    : [],
            stats :
            {
                totalDomNodes  : 0,
                capturedBoxes  : 0,
                skippedNodes   : 0,
                uniqueStyles   : 0,
                eventCount     : 0,
                errorCount     : 0,
                estimatedBytes : 0
            }
        });
        const legacyV2Json = JSON.stringify({
            v  : 2,
            ts : 1700000000000,
            d  : 0,
            st : [ 0, 0, 0, 0, 0, 0, 0 ],
            e  : []
        });

        const host = document.createElement( 'div' );
        document.body.appendChild( host );

        // Act
        const isolatedCreate = new Function( `return (${kernelFactory.toString()})();` ) as () => ReturnType<typeof PublicBarrel.createCompactorKernel>;
        const kernel         = isolatedCreate();
        const trajectory     = [];

        for( let i = 0; i < 60; i++ )
        {
            trajectory.push({
                kind      : 'sample' as const,
                targetId  : 7,
                timestamp : i * 20,
                opacity   : String( Number(( 1 - i / 59 ).toFixed( 4 )))
            });
        }

        kernel.ingest(
            [
                ...trajectory,
                {
                    kind          : 'css-loop' as const,
                    targetId      : 9,
                    timestamp     : 100,
                    periodMs      : 800,
                    duration      : 2400,
                    phaseOffsetMs : 200,
                    keyframes :
                    [
                        { offset : 0, transform : 'rotate(0deg)' },
                        { offset : 1, transform : 'rotate(360deg)' }
                    ]
                }
            ],
            1200,
            1
        );
        const flushed = kernel.flushAll( 2600 );

        const trajectoryAnim = flushed.events.find(
            ( ev ): ev is ReplayAnimationEvent => ev.type === REPLAY_EVENT_TYPE.ANIMATION && ev.targetId === 7
        );
        const cyclicLoopAnim = flushed.events.find(
            ( ev ): ev is ReplayAnimationEvent => ev.type === REPLAY_EVENT_TYPE.ANIMATION && ev.targetId === 9
        );

        // Assert
        expect( distMod.REPLAY_PROTOCOL_VERSION ).toBe( 3 );
        expect( 'DesignerInspector' in distMod ).toBe( false );
        expect( 'buildShortSelector' in distMod ).toBe( false );
        expect( 'StyleSheetSlicer' in distMod ).toBe( false );
        expect( 'isBoxVisibleInViewport' in distMod ).toBe( false );

        expect( distMod.encodeReplayFrame ).toBeTypeOf( 'function' );
        expect( distMod.decodeReplayFrame ).toBeTypeOf( 'function' );
        expect( distMod.compressReplayFrame ).toBeTypeOf( 'function' );
        expect( distMod.decompressReplayFrame ).toBeTypeOf( 'function' );
        expect( distMod.isGzipBytes ).toBeTypeOf( 'function' );
        expect( distMod.createSessionDictionaryState ).toBeTypeOf( 'function' );
        expect( distMod.createReplayDecodeContext ).toBeTypeOf( 'function' );
        expect( distMod.ingestContiguousReplayFrame ).toBeTypeOf( 'function' );

        expect(() => distMod.decodeReplayFrame( legacyV1Json )).toThrow( /v:\s*3/i );
        expect(() => distMod.decodeReplayFrame( legacyV2Json )).toThrow( /v:\s*3/i );
        expect(() => distMod.createPlayer( host, legacyV1Json )).toThrow( /v:\s*3/i );
        expect(() => distMod.createPlayer( host, legacyV2Json )).toThrow( /v:\s*3/i );

        expect( PublicBarrel.createCompactorKernel ).toBeTypeOf( 'function' );
        expect( kernelFactory ).toBeTypeOf( 'function' );
        expect( trajectoryAnim ).toBeDefined();
        expect( trajectoryAnim!.keyframes.length ).toBeLessThan( 10 );
        expect( cyclicLoopAnim ).toBeDefined();
        expect( cyclicLoopAnim?.periodMs ).toBe( 800 );
        expect( cyclicLoopAnim?.phaseOffsetMs ).toBe( 200 );
    });

    it( 'meets the 40-sweep utility-class session benchmark (<= 24 KiB raw v3 JSON, <= 6 KiB gzip, 0 resent dictionary entries on pure scroll/pointer delta, and single-time lazy click selector interning)', async () =>
    {
        // Arrange
        const cardsHtml: string[] = [];

        for( let i = 1; i <= 30; i++ )
        {
            const topPx = 280 + ( i - 1 ) * 76;
            cardsHtml.push( `
                <div id="feed-wrapper-${i}" class="w-full">
                    <div id="feed-item-${i}" class="flex items-center justify-between px-4 py-3 rounded-xl bg-slate-900 border border-slate-800 text-slate-100 shadow-sm hover:border-sky-400 transition-transform" style="left: 24px; top: ${topPx}px; width: 820px; height: 62px; background-color: rgb(17, 24, 39); border-radius: 10px; padding: 14px;">
                        <span id="feed-title-${i}" class="text-sm font-semibold tracking-tight text-slate-50" style="left: 38px; top: ${topPx + 18}px; width: 520px; height: 22px; color: rgb(248, 250, 252); font-weight: 600;">
                            Viewport Activity Item #${i} — Hydrated when visible
                        </span>
                        <span id="feed-badge-${i}" class="inline-flex items-center px-2.5 py-0.5 rounded-md text-xs font-medium bg-slate-800 text-sky-300" style="left: 740px; top: ${topPx + 16}px; width: 84px; height: 26px; background-color: rgb(30, 41, 59); color: rgb(147, 197, 253); border-radius: 6px;">
                            Row ${i}
                        </span>
                    </div>
                </div>
            ` );
        }

        document.body.innerHTML = `
            <div id="bench-root" class="min-h-screen bg-slate-950 text-slate-100 antialiased" style="left: 0px; top: 0px; width: 900px; height: 2700px; background-color: rgb(11, 17, 32);">
                <div id="hero-bar" class="sticky top-0 z-20 flex items-center px-6 bg-slate-900 border-b border-slate-800" style="left: 0px; top: 0px; width: 900px; height: 56px; background-color: rgb(15, 23, 42);">
                    <span id="hero-brand" class="text-base font-bold text-sky-400 tracking-wide" style="left: 24px; top: 16px; width: 280px; height: 24px; color: rgb(56, 189, 248); font-weight: 700;">
                        Lookahead Video Session Benchmark
                    </span>
                </div>
                <div id="tile-1" class="flex items-center justify-between px-4 py-3 rounded-xl bg-slate-900 border border-slate-800 text-slate-100 shadow-sm hover:border-sky-400 transition-transform" style="left: 24px; top: 80px; width: 260px; height: 150px; background-color: rgb(17, 24, 39); border-radius: 12px;">
                    Lookahead Video Stream
                </div>
                <div id="tile-2" class="flex items-center justify-between px-4 py-3 rounded-xl bg-slate-900 border border-slate-800 text-slate-100 shadow-sm hover:border-sky-400 transition-transform" style="left: 304px; top: 80px; width: 260px; height: 150px; background-color: rgb(17, 24, 39); border-radius: 12px;">
                    Lazy Computed Hover
                </div>
                <div id="tile-3" class="flex items-center justify-between px-4 py-3 rounded-xl bg-slate-900 border border-slate-800 text-slate-100 shadow-sm hover:border-sky-400 transition-transform" style="left: 584px; top: 80px; width: 260px; height: 150px; background-color: rgb(17, 24, 39); border-radius: 12px;">
                    Compact v3 Wire Tuples
                </div>
                ${cardsHtml.join( '' )}
            </div>
            <div id="bench-player-host" style="left: 0px; top: 0px; width: 800px; height: 600px;"></div>
        `;

        const benchRoot  = document.getElementById( 'bench-root' )!;
        const playerHost = document.getElementById( 'bench-player-host' )!;
        const tile1      = document.getElementById( 'tile-1' )!;
        const transportSpies = createTransportSpies();
        cleanupCallbacks.push(() => transportSpies.restore());
        const flushed: Array<{ frame : ReplayRecording, meta : ReplayFlushMeta }> = [];

        const recorder = createRecorder({
            root              : benchRoot,
            endpoint          : 'https://ingest.example.com/v3/bench',
            scrollThrottleMs  : 0,
            pointerThrottleMs : 0,
            onFlush           : ( frame, meta ) =>
            {
                flushed.push({ frame : frame, meta : meta });
            }
        });
        activeRecorders.push( recorder );

        // Act
        recorder.start();

        // Chunk 1: Hydrate offscreen utility-class feed items once into SessionDictionaryState
        Object.defineProperty( window, 'scrollY', { value : 1600, configurable : true, writable : true });
        Object.defineProperty( window, 'pageYOffset', { value : 1600, configurable : true, writable : true });
        window.dispatchEvent( new Event( 'scroll' ));
        recorder.flushDiff();
        await recorder.flushChunk();

        // Chunk 2: 40 pure scroll sweeps + pointer trajectory (zero DOM/style/selector additions)
        for( let sweep = 1; sweep <= 40; sweep++ )
        {
            const nextScrollY = ( sweep % 20 ) * 85;
            Object.defineProperty( window, 'scrollY', { value : nextScrollY, configurable : true, writable : true });
            Object.defineProperty( window, 'pageYOffset', { value : nextScrollY, configurable : true, writable : true });
            window.dispatchEvent( new Event( 'scroll' ));
            window.dispatchEvent(
                new MouseEvent( 'mousemove', {
                    bubbles : true,
                    clientX : 80 + sweep * 14,
                    clientY : 90 + ( sweep % 12 ) * 24
                })
            );
        }

        await recorder.flushChunk();

        // Chunk 3: First click on tile-1 -> lazily interns tile-1 selector exactly once
        Object.defineProperty( window, 'scrollY', { value : 0, configurable : true, writable : true });
        Object.defineProperty( window, 'pageYOffset', { value : 0, configurable : true, writable : true });
        window.dispatchEvent( new Event( 'scroll' ));
        tile1.dispatchEvent( new MouseEvent( 'click', { bubbles : true, clientX : 120, clientY : 130 }));
        await recorder.flushChunk();

        // Chunk 4: Second click on tile-1 -> selector already interned, so s === undefined
        tile1.dispatchEvent( new MouseEvent( 'click', { bubbles : true, clientX : 180, clientY : 140 }));
        await recorder.flushChunk();

        // Chunk 5: Mutated text delta chunk -> emits only the new mutated string against sb > 0
        tile1.textContent = 'Lookahead Video Stream (Updated)';
        recorder.flushDiff();
        await recorder.flushChunk();

        const fullExport          = recorder.stop();
        const rawExportBytes      = measureUtf8Bytes( JSON.stringify( fullExport ));
        const gzExportBytes       = ( await compressReplayFrame( fullExport )).byteLength;
        const totalStreamRawBytes = flushed.reduce(( sum, item ) => sum + item.meta.uncompressedBytes, 0 );
        const totalStreamGzBytes  = flushed.reduce(( sum, item ) => sum + item.meta.wireBytes, 0 );

        const decodeCtx     = createReplayDecodeContext();
        const sortedFlushed = [ ...flushed ].sort(( a, b ) => ( a.frame.fn ?? 0 ) - ( b.frame.fn ?? 0 ));
        const decodedStream: DecodedReplayFrame[] = [];

        for( const item of sortedFlushed )
        {
            decodedStream.push( ...ingestContiguousReplayFrame( item.frame, decodeCtx ));
        }

        const chunk1 = sortedFlushed[ 0 ]!;
        const chunk2 = sortedFlushed[ 1 ]!;
        const chunk3 = sortedFlushed[ 2 ]!;
        const chunk4 = sortedFlushed[ 3 ]!;
        const chunk5 = sortedFlushed[ 4 ]!;

        const initialSnap = decodedStream[ 0 ]!.events.find(
            ( ev ): ev is ReplaySnapshotEvent => ev.type === REPLAY_EVENT_TYPE.SNAPSHOT
        )!;
        const tile1Box = initialSnap.boxes.find(( b ) => b.text === 'Lookahead Video Stream' )!;

        const player = createPlayer( playerHost, sortedFlushed.map(( c ) => c.frame ));
        activePlayers.push( player );
        player.seek( player.duration );

        // Assert
        expect( rawExportBytes ).toBeLessThanOrEqual( 24 * 1024 );
        expect( gzExportBytes ).toBeLessThanOrEqual( 6 * 1024 );
        expect( totalStreamRawBytes ).toBeLessThanOrEqual( 24 * 1024 );
        expect( totalStreamGzBytes ).toBeLessThanOrEqual( 6 * 1024 );

        expect( chunk1.frame.fn ).toBe( 1 );
        expect( chunk2.frame.fn ).toBe( 2 );
        expect( chunk3.frame.fn ).toBe( 3 );
        expect( chunk4.frame.fn ).toBe( 4 );
        expect( chunk5.frame.fn ).toBe( 5 );
        expect( chunk1.meta.encoding ).toBe( 'gzip' );
        expect( chunk2.meta.encoding ).toBe( 'gzip' );

        // Zero passive utility-class tokens or selectors interned in initial dictionary
        expect(( chunk1.frame.s ?? []).some(( str ) => str.includes( 'justify-between' ))).toBe( false );
        expect(( chunk1.frame.s ?? []).some(( str ) => str === 'div#tile-1' )).toBe( false );

        // Pure 40-sweep scroll + pointer delta chunk resends 0 dictionary tables
        expect( chunk2.frame.s ).toBeUndefined();
        expect( chunk2.frame.sb ).toBeUndefined();
        expect( chunk2.frame.sy ).toBeUndefined();
        expect( chunk2.frame.rs ).toBeUndefined();
        assertNoRetiredFrameTables( chunk2.frame );

        // First click on tile-1 lazily interns selector once; second click resends 0 strings
        const chunk3Click = decodedStream[ 2 ]!.events.find(
            ( ev ): ev is ReplayClickEvent => ev.type === REPLAY_EVENT_TYPE.CLICK
        );
        expect( chunk3Click?.selector ).toBe( 'div#tile-1' );
        expect( chunk3.frame.sb ).toBeGreaterThan( 0 );
        expect( chunk3.frame.s ).toEqual([ 'div#tile-1' ]);
        expect( chunk3.frame.sy ).toBeUndefined();

        expect( chunk4.frame.s ).toBeUndefined();
        expect( chunk4.frame.sb ).toBeUndefined();
        expect( chunk4.frame.sy ).toBeUndefined();

        // Mutated text delta chunk emits only the new mutated string against sb > 0
        expect( chunk5.frame.sb ).toBeGreaterThan( 0 );
        expect( chunk5.frame.s ).toEqual([ 'Lookahead Video Stream (Updated)' ]);
        expect( chunk5.frame.sy ).toBeUndefined();

        expect( decodedStream.length ).toBe( 5 );
        expect(
            player.shadowRoot.querySelector( `[data-box-id="${tile1Box.id}"]` )?.textContent
        ).toContain( 'Lookahead Video Stream (Updated)' );
    });

    it( 'enforces zero runtime dependencies, createRecorder tree-shaking isolation, and v3 minified / min+gzip bundle budgets across dist/', () =>
    {
        // Arrange
        const pkgJson = JSON.parse( readFileSync( resolve( PACKAGE_ROOT, 'package.json' ), 'utf8' )) as {
            sideEffects ? : boolean
            dependencies? : Record<string, string>
        };
        const auditScript = `
            const fs = require('node:fs');
            const zlib = require('node:zlib');
            const esbuild = require('esbuild');
            const esmMinText = esbuild.transformSync(fs.readFileSync('dist/index.js', 'utf8'), { minify: true }).code;
            const globalMin = esbuild.transformSync(fs.readFileSync('dist/index.global.js', 'utf8'), { minify: true }).code;
            const recOut = esbuild.buildSync({
                stdin: { contents: 'export { createRecorder } from "./dist/index.js";', resolveDir: process.cwd(), loader: 'ts' },
                bundle: true,
                minify: true,
                format: 'esm',
                write: false
            }).outputFiles[0].contents;
            const recText = Buffer.from(recOut).toString('utf8');
            process.stdout.write(JSON.stringify({
                esmMinBytes: Buffer.byteLength(esmMinText, 'utf8'),
                esmMinGzBytes: zlib.gzipSync(Buffer.from(esmMinText, 'utf8')).byteLength,
                globalMinBytes: Buffer.byteLength(globalMin, 'utf8'),
                globalMinGzBytes: zlib.gzipSync(Buffer.from(globalMin, 'utf8')).byteLength,
                recorderOnlyMinGz: zlib.gzipSync(recOut).byteLength,
                esmHasDecodeString: esmMinText.includes('in ReplayDecodeContext dictionary'),
                esmHasPlayerString: esmMinText.includes('Flaw-Reel'),
                hasDecodeString: recText.includes('in ReplayDecodeContext dictionary'),
                hasPlayerString: recText.includes('Flaw-Reel')
            }));
        `;

        // Act
        const rawMetrics = execFileSync( process.execPath, [ '-e', auditScript ], {
            cwd      : PACKAGE_ROOT,
            encoding : 'utf8'
        });
        const metrics = JSON.parse( rawMetrics ) as BundleAuditMetrics;

        // Assert
        expect( pkgJson.sideEffects ).toBe( false );
        expect( Object.keys( pkgJson.dependencies ?? {}).length ).toBe( 0 );

        expect( metrics.esmHasDecodeString ).toBe( true );
        expect( metrics.esmHasPlayerString ).toBe( true );
        expect( metrics.hasDecodeString ).toBe( false );
        expect( metrics.hasPlayerString ).toBe( false );

        expect( metrics.recorderOnlyMinGz ).toBeLessThanOrEqual(
            V1_RECORDER_ONLY_MIN_GZ + MAX_RECORDER_ONLY_MIN_GZ_GROWTH
        );
        expect( metrics.esmMinGzBytes ).toBeLessThan( V2_INSPECTABLE_ESM_MIN_GZ_CAP );
        expect( metrics.esmMinGzBytes ).toBeLessThanOrEqual( MAX_V3_ESM_MIN_GZ_BYTES );
        expect( metrics.globalMinGzBytes ).toBeLessThanOrEqual( MAX_V3_GLOBAL_MIN_GZ_BYTES );
        expect( metrics.esmMinBytes ).toBeLessThanOrEqual( MAX_V3_ESM_MIN_BYTES );
        expect( metrics.globalMinBytes ).toBeLessThanOrEqual( MAX_V3_GLOBAL_MIN_BYTES );
    });

    it( 'builds isolated ./recorder, ./player, and ./codec ESM + CJS subpath entrypoints matching package.json exports', () =>
    {
        // Arrange
        const pkgJson = JSON.parse( readFileSync( resolve( PACKAGE_ROOT, 'package.json' ), 'utf8' )) as {
            exports : Record<string, unknown>
        };
        const recorderEsm = readFileSync( resolve( PACKAGE_ROOT, 'dist/recorder.js' ), 'utf8' );
        const playerEsm   = readFileSync( resolve( PACKAGE_ROOT, 'dist/player.js' ), 'utf8' );
        const codecEsm    = readFileSync( resolve( PACKAGE_ROOT, 'dist/codec.js' ), 'utf8' );
        const cjsProbe    = `
            const rec = require('./dist/recorder.cjs');
            const ply = require('./dist/player.cjs');
            const cdc = require('./dist/codec.cjs');
            process.stdout.write(JSON.stringify({
                recHasCreate: typeof rec.createRecorder === 'function',
                recHasPlayer: 'createPlayer' in rec,
                plyHasCreate: typeof ply.createPlayer === 'function',
                plyHasRecorder: 'createRecorder' in ply,
                cdcHasEncode: typeof cdc.encodeReplayFrame === 'function',
                cdcHasDecode: typeof cdc.decodeReplayFrame === 'function'
            }));
        `;

        // Act
        const rawProbe = execFileSync( process.execPath, [ '-e', cjsProbe ], {
            cwd      : PACKAGE_ROOT,
            encoding : 'utf8'
        });
        const probe = JSON.parse( rawProbe ) as Record<string, boolean>;

        // Assert
        expect( Object.keys( pkgJson.exports )).toEqual([ '.', './recorder', './player', './codec', './package.json' ]);
        expect( recorderEsm ).not.toContain( 'Flaw-Reel' );
        expect( recorderEsm ).not.toContain( 'in ReplayDecodeContext dictionary' );
        expect( playerEsm ).not.toContain( 'createCompactorKernel' );
        expect( codecEsm ).not.toContain( 'Flaw-Reel' );
        expect( codecEsm ).not.toContain( 'createCompactorKernel' );
        expect( probe ).toEqual({
            recHasCreate   : true,
            recHasPlayer   : false,
            plyHasCreate   : true,
            plyHasRecorder : false,
            cdcHasEncode   : true,
            cdcHasDecode   : true
        });
    });

    it( 'records, encodes, decodes, and plays mixed inline paragraph markup (<p> + <code> + <strong>) in exact inline DOM order', async () =>
    {
        // Arrange
        vi.useFakeTimers();
        document.body.innerHTML = `
            <div id="inline-e2e-root" style="background-color: rgb(255, 255, 255);">
                <p id="inline-e2e-p" class="section-subtitle" style="font-family: system-ui; font-weight: 400; color: rgb(148, 163, 184);">
                    <code id="inline-e2e-c1" style="font-family: monospace;">div#wrap</code> is pruned while <code id="inline-e2e-c2" style="font-family: monospace;">div#test</code> preserves <strong id="inline-e2e-s1" style="font-weight: 700;">parent-relative</strong> <code id="inline-e2e-c3" style="font-family: monospace;">left/top</code>.
                </p>
            </div>
        `;
        const root = document.getElementById( 'inline-e2e-root' )!;
        const p    = document.getElementById( 'inline-e2e-p' )!;
        const c1   = document.getElementById( 'inline-e2e-c1' )!;
        const c2   = document.getElementById( 'inline-e2e-c2' )!;
        const s1   = document.getElementById( 'inline-e2e-s1' )!;
        const c3   = document.getElementById( 'inline-e2e-c3' )!;

        mockElementLayout( root, { left : 0, top : 0, width : 900, height : 200 });
        mockElementLayout( p, { left : 16, top : 16, width : 680, height : 40 });
        mockElementLayout( c1, { left : 16, top : 16, width : 64, height : 18 });
        mockElementLayout( c2, { left : 140, top : 16, width : 64, height : 18 });
        mockElementLayout( s1, { left : 260, top : 16, width : 100, height : 18 });
        mockElementLayout( c3, { left : 370, top : 16, width : 60, height : 18 });

        const recorder = createRecorder({ root : root });
        activeRecorders.push( recorder );

        // Act
        recorder.start();
        await flushMicrotasks();
        const recording = recorder.stop();
        vi.useRealTimers();

        const host   = document.createElement( 'div' );
        document.body.appendChild( host );
        const player = createPlayer( host, recording );
        activePlayers.push( player );
        await player.ready;

        const pStageEl = Array.from( player.shadowRoot.querySelectorAll( '[data-box-id]' )).find(
            ( el ) => el.tagName.toLowerCase() === 'p'
        ) as HTMLElement | undefined;

        // Assert
        expect( pStageEl ).toBeDefined();
        const inlineChildren = Array.from( pStageEl!.children ).filter(
            ( el ) => el.getAttribute( 'data-replay-inline' ) === '1'
        );
        expect( inlineChildren.map(( el ) => `${el.tagName.toLowerCase()}:${el.textContent}` )).toEqual([
            'code:div#wrap',
            'code:div#test',
            'strong:parent-relative',
            'code:left/top'
        ]);
        expect( pStageEl!.textContent ).toBe(
            'div#wrap is pruned while div#test preserves parent-relative left/top.'
        );
        expect( pStageEl!.textContent ).not.toContain( '\uFFFC' );
    });
});
