import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import
{
    createReplayDecodeContext,
    createSessionDictionaryState,
    decodeReplayFrame,
    decompressReplayFrame,
    encodeReplayFrame,
    isGzipBytes
}
    from '../codec';
import
{
    DEFAULT_UNLOAD_BEACON_CAP_BYTES,
    REPLAY_CAPTURE_MODE,
    REPLAY_EVENT_TYPE,
    REPLAY_FLAW_KIND,
    REPLAY_FLAW_PRIORITY,
    REPLAY_PROTOCOL_VERSION
}
    from '../constants';
import { FlawDetector } from '../flaws';
import
{
    ReplayTransport,
    measureUtf8Bytes,
    shedDecodedFrameForUnload,
    shedPayloadForUnload
}
    from '../transport';
import type
{
    SendChunkOptions
}
    from '../transport';
import type
{
    DecodedReplayFrame,
    ReplayAnimationEvent,
    ReplayClickEvent,
    ReplayErrorEvent,
    ReplayEvent,
    ReplayFlawEvent,
    ReplayFlushMeta,
    ReplayInputEvent,
    ReplayPatchEvent,
    ReplayRecording,
    ReplaySnapshotEvent,
    VisualBox,
    VisualStyleRecord
}
    from '../types';
import
{
    createTransportSpies,
    installMicrotaskCompressionStreams,
    stubCompressionStreams
}
    from './mocks/browser-apis';

function createBox( overrides: Partial<VisualBox> & { id : number }): VisualBox
{
    const { id, ...rest } = overrides;

    return {
        id      : id,
        tag     : rest.tag ?? 'div',
        x       : rest.x ?? 10,
        y       : rest.y ?? 20,
        w       : rest.w ?? 200,
        h       : rest.h ?? 80,
        styleId : rest.styleId ?? 1,
        order   : rest.order ?? id,
        ...rest
    };
}

function createSnapshot( timestamp: number, boxes: VisualBox[]): ReplaySnapshotEvent
{
    return {
        type          : REPLAY_EVENT_TYPE.SNAPSHOT,
        timestamp     : timestamp,
        viewportW     : 1280,
        viewportH     : 800,
        scrollX       : 0,
        scrollY       : 0,
        background    : 'rgb(255, 255, 255)',
        boxes         : boxes,
        totalDomNodes : Math.max( 10, boxes.length * 2 ),
        skippedNodes  : 2
    };
}

function createDecodedFrame(
    events: ReplayEvent[],
    overrides: Partial<DecodedReplayFrame> = {}
): DecodedReplayFrame
{
    const styles: Record<number, VisualStyleRecord> = overrides.styles ??
    {
        1 : { bg : 'rgb(30, 41, 59)', color : 'rgb(255, 255, 255)' }
    };
    const lastTs = events[ events.length - 1 ]?.timestamp ?? 0;

    return {
        version   : REPLAY_PROTOCOL_VERSION,
        createdAt : overrides.createdAt ?? 1700000000000,
        duration  : overrides.duration ?? lastTs,
        styles    : styles,
        events    : events,
        stats     : overrides.stats ??
        {
            totalDomNodes  : 20,
            capturedBoxes  : 2,
            skippedNodes   : 4,
            uniqueStyles   : Object.keys( styles ).length,
            eventCount     : events.length,
            errorCount     : events.filter(( ev ) => ev.type === REPLAY_EVENT_TYPE.ERROR ).length,
            estimatedBytes : 512
        },
        ...overrides
    };
}

function createEncodedFrame(
    events: ReplayEvent[],
    overrides: Partial<DecodedReplayFrame> = {}
): ReplayRecording
{
    return encodeReplayFrame( createDecodedFrame( events, overrides ));
}

describe( 'transport (U3)', () =>
{
    let activeTransport: ReplayTransport | null = null;
    let activeDetector: FlawDetector | null = null;
    let restoreSpies: (() => void ) | null = null;
    let restoreStreams: (() => void ) | null = null;

    beforeEach(() =>
    {
        vi.clearAllMocks();
        document.body.innerHTML = '';
    });

    afterEach(() =>
    {
        activeTransport?.dispose();
        activeTransport = null;
        activeDetector?.dispose();
        activeDetector = null;
        restoreStreams?.();
        restoreStreams = null;
        restoreSpies?.();
        restoreSpies = null;
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    describe( 'sendChunk live HTTP POST, native gzip, fallback, resolvers, & onFlush', () =>
    {
        it( 'reports hasSink=false and never invokes builders or network requests when neither endpoint nor onFlush is configured', async () =>
        {
            // Arrange
            vi.useFakeTimers();
            const spies = createTransportSpies();
            restoreSpies = spies.restore;
            const transport = new ReplayTransport();
            activeTransport = transport;
            const payload = createEncodedFrame([ createSnapshot( 0, [ createBox({ id : 1 }) ]) ]);
            const flushNowBuilder = vi.fn(() => payload );
            const scheduledBuilder = vi.fn(() => payload );
            const unloadBuilder = vi.fn(() => createDecodedFrame([ createSnapshot( 0, [ createBox({ id : 1 }) ]) ]));

            // Act
            const sentChunk = await transport.sendChunk( payload );
            const flushedNow = await transport.flushNow( flushNowBuilder );
            const scheduled = transport.scheduleHighPriorityClip( scheduledBuilder );
            await vi.advanceTimersByTimeAsync( 2000 );
            const unloaded = transport.flushOnUnload( unloadBuilder );

            // Assert
            expect( transport.hasSink ).toBe( false );
            expect( transport.hasOnFlushSink ).toBe( false );
            expect( sentChunk ).toBe( false );
            expect( flushedNow ).toBe( false );
            expect( scheduled ).toBe( false );
            expect( unloaded ).toBeNull();
            expect( flushNowBuilder ).not.toHaveBeenCalled();
            expect( scheduledBuilder ).not.toHaveBeenCalled();
            expect( unloadBuilder ).not.toHaveBeenCalled();
            expect( spies.fetchCalls ).toHaveLength( 0 );
            expect( spies.beaconCalls ).toHaveLength( 0 );
        });

        it( 'dispatches gzipped Uint8Array POST with Content-Type: application/gzip, preserves exact pre-signed URL without X-Replay-* headers, and delivers ReplayFlushMeta to onFlush (Covers F1 / AE1)', async () =>
        {
            // Arrange
            const spies = createTransportSpies();
            restoreSpies = spies.restore;
            const capturedFlushCalls: Array<{ payload : ReplayRecording, meta : ReplayFlushMeta }> = [];
            const presignedUrl = 'https://storage.example.com/upload/clip.gz?X-Amz-Signature=sig_abc123&expires=999';
            const transport = new ReplayTransport({
                endpoint : presignedUrl,
                onFlush  : ( payload, meta ) =>
                {
                    capturedFlushCalls.push({ payload : payload, meta : meta });
                }
            });
            activeTransport = transport;
            const repeatedProse = 'Visual session replay compact wire protocol benchmark text. '.repeat( 1400 );
            const frame = createEncodedFrame(
                [ createSnapshot( 0, [ createBox({ id : 1, text : repeatedProse }) ]) ],
                {
                    sessionId   : 'sess-gzip-1',
                    frameNumber : 1,
                    mode        : REPLAY_CAPTURE_MODE.CONTINUOUS
                }
            );

            // Act
            const sent = await transport.sendChunk( frame );

            // Assert
            expect( transport.hasSink ).toBe( true );
            expect( sent ).toBe( true );
            expect( capturedFlushCalls ).toHaveLength( 1 );
            const flushed = capturedFlushCalls[ 0 ]!;
            expect( flushed.payload ).toEqual( frame );
            expect( flushed.meta.sessionId ).toBe( 'sess-gzip-1' );
            expect( flushed.meta.frameNumber ).toBe( 1 );
            expect( flushed.meta.encoding ).toBe( 'gzip' );
            expect( flushed.meta.isUnload ).toBe( false );
            expect( flushed.meta.wireBytes ).toBeLessThan( flushed.meta.uncompressedBytes );
            expect( flushed.meta.wireData ).toBeInstanceOf( Uint8Array );

            expect( spies.fetchCalls ).toHaveLength( 1 );
            const call = spies.fetchCalls[ 0 ]!;
            expect( call.url ).toBe( presignedUrl );
            expect( call.method ).toBe( 'POST' );
            expect( call.keepalive ).toBe( false );
            expect( call.headers ).toEqual({
                'Content-Type' : 'application/gzip'
            });
            expect( Object.keys( call.headers ).some(( k ) => k.toLowerCase().startsWith( 'x-replay-' ))).toBe( false );
            expect( call.bodyBytes ).not.toBeNull();
            expect( isGzipBytes( call.bodyBytes! )).toBe( true );
            expect( call.bodyBytes![ 0 ]).toBe( 0x1f );
            expect( call.bodyBytes![ 1 ]).toBe( 0x8b );
            expect( call.bodyBytes!.byteLength ).toBe( flushed.meta.wireBytes );

            const roundTripped = await decompressReplayFrame( call.bodyBytes! );
            expect( roundTripped ).toEqual( frame );
        });

        it( 'skips redundant JSON.stringify and CompressionStream when onFlush is provided without an endpoint', async () =>
        {
            // Arrange
            const spies = createTransportSpies();
            restoreSpies = spies.restore;
            const stringifySpy = vi.spyOn( JSON, 'stringify' );
            const capturedMetas: ReplayFlushMeta[] = [];
            const capturedPayloads: ReplayRecording[] = [];
            const transport = new ReplayTransport({
                onFlush : ( payload, meta ) =>
                {
                    capturedPayloads.push( payload );
                    capturedMetas.push( meta );
                }
            });
            activeTransport = transport;
            const frame = createEncodedFrame(
                [ createSnapshot( 0, [ createBox({ id : 1, text : 'Local sink gzip test '.repeat( 120 ) }) ]) ],
                {
                    sessionId   : 'sess-local-only',
                    frameNumber : 2
                }
            );
            stringifySpy.mockClear();

            // Act
            const sent = await transport.sendChunk( frame );

            // Assert
            expect( transport.hasSink ).toBe( true );
            expect( sent ).toBe( true );
            expect( spies.fetchCalls ).toHaveLength( 0 );
            expect( stringifySpy ).not.toHaveBeenCalled();
            expect( capturedPayloads ).toEqual([ frame ]);
            expect( capturedMetas ).toHaveLength( 1 );
            expect( capturedMetas[ 0 ]?.encoding ).toBe( 'identity' );
            expect( capturedMetas[ 0 ]?.isUnload ).toBe( false );
            expect( capturedMetas[ 0 ]?.wireBytes ).toBe( 0 );
            expect( capturedMetas[ 0 ]?.wireData ).toBe( '' );
            expect( capturedMetas[ 0 ]?.uncompressedBytes ).toBe( frame.st[ 6 ]);
        });

        it( 'falls back cleanly to uncompressed compact JSON when CompressionStream is unavailable or throws without calling onTransportError (Covers AE4)', async () =>
        {
            // Arrange
            const spies = createTransportSpies();
            restoreSpies = spies.restore;
            restoreStreams = stubCompressionStreams({ compressUnavailable : true });
            const onTransportError = vi.fn();
            const capturedMetas: ReplayFlushMeta[] = [];
            const transport = new ReplayTransport({
                endpoint         : 'https://ingest.example.com/v2/replay',
                headers          : { 'X-Project-Key' : 'proj_live_123' },
                onTransportError : onTransportError,
                onFlush          : ( _payload, meta ) =>
                {
                    capturedMetas.push( meta );
                }
            });
            activeTransport = transport;
            const frameA = createEncodedFrame(
                [ createSnapshot( 0, [ createBox({ id : 1, text : 'Fallback chunk A' }) ]) ],
                { sessionId : 'sess-fallback', frameNumber : 1 }
            );
            const frameB = createEncodedFrame(
                [ createSnapshot( 0, [ createBox({ id : 2, text : 'Fallback clip B' }) ]) ],
                { sessionId : 'sess-fallback', frameNumber : 2 }
            );

            // Act
            const sentChunk = await transport.sendChunk( frameA );
            const sentFlushNow = await transport.flushNow(() => frameB );

            restoreStreams();
            const originalCompression = globalThis.CompressionStream;
            globalThis.CompressionStream = class BrokenCompressionStream
            {
                constructor()
                {
                    throw new DOMException( 'CompressionStream disabled by policy', 'NotSupportedError' );
                }
            } as unknown as typeof CompressionStream;
            restoreStreams = (): void =>
            {
                globalThis.CompressionStream = originalCompression;
            };

            const frameC = createEncodedFrame(
                [ createSnapshot( 0, [ createBox({ id : 3, text : 'Fallback broken stream C' }) ]) ],
                { sessionId : 'sess-fallback', frameNumber : 3 }
            );
            const sentBroken = await transport.sendChunk( frameC );

            // Assert
            expect( sentChunk ).toBe( true );
            expect( sentFlushNow ).toBe( true );
            expect( sentBroken ).toBe( true );
            expect( onTransportError ).not.toHaveBeenCalled();
            expect( capturedMetas ).toHaveLength( 3 );

            for( let i = 0; i < 3; i++ )
            {
                const meta = capturedMetas[ i ]!;
                const call = spies.fetchCalls[ i ]!;
                expect( meta.encoding ).toBe( 'identity' );
                expect( meta.wireBytes ).toBe( meta.uncompressedBytes );
                expect( typeof meta.wireData ).toBe( 'string' );
                expect( call.headers ).toEqual({
                    'Content-Type'  : 'application/json',
                    'X-Project-Key' : 'proj_live_123'
                });
            }

            expect( JSON.parse( spies.fetchCalls[ 0 ]!.bodyText )).toEqual( frameA );
            expect( JSON.parse( spies.fetchCalls[ 1 ]!.bodyText )).toEqual( frameB );
            expect( JSON.parse( spies.fetchCalls[ 2 ]!.bodyText )).toEqual( frameC );
        });

        it( 'resolves functional endpoint(meta) and headers(meta) callbacks on both async sendChunk and sync flushOnUnload', async () =>
        {
            // Arrange
            const spies = createTransportSpies();
            restoreSpies = spies.restore;
            const transport = new ReplayTransport({
                endpoint : ( meta ) =>
                    `https://blobs.example.com/sessions/${ meta.sessionId }/frames/${ meta.frameNumber }.${ meta.encoding === 'gzip' ? 'json.gz' : 'json' }`,
                headers : ( meta ): Record<string, string> =>
                    ( meta.isUnload
                        ? {}
                        : {
                            'X-Frame-Encoding' : meta.encoding,
                            'X-Wire-Bytes'     : String( meta.wireBytes )
                        })
            });
            activeTransport = transport;
            const liveFrame = createEncodedFrame(
                [ createSnapshot( 0, [ createBox({ id : 1, text : 'Live routed chunk' }) ]) ],
                { sessionId : 'sess-routed', frameNumber : 1 }
            );
            const unloadDecoded = createDecodedFrame(
                [ createSnapshot( 0, [ createBox({ id : 2, text : 'Unload routed beacon' }) ]) ],
                { sessionId : 'sess-routed', frameNumber : 2 }
            );

            // Act
            const liveSent = await transport.sendChunk( liveFrame );
            const unloadSent = transport.flushOnUnload(() => unloadDecoded );

            // Assert
            expect( liveSent ).toBe( true );
            expect( unloadSent ).not.toBeNull();
            expect( spies.fetchCalls ).toHaveLength( 1 );
            expect( spies.fetchCalls[ 0 ]?.url ).toBe( 'https://blobs.example.com/sessions/sess-routed/frames/1.json.gz' );
            expect( spies.fetchCalls[ 0 ]?.headers[ 'Content-Type' ]).toBe( 'application/gzip' );
            expect( spies.fetchCalls[ 0 ]?.headers[ 'X-Frame-Encoding' ]).toBe( 'gzip' );
            expect( Number( spies.fetchCalls[ 0 ]?.headers[ 'X-Wire-Bytes' ])).toBeGreaterThan( 0 );

            expect( spies.beaconCalls ).toHaveLength( 1 );
            expect( spies.beaconCalls[ 0 ]?.url ).toBe( 'https://blobs.example.com/sessions/sess-routed/frames/2.json' );
            expect( JSON.parse( spies.beaconCalls[ 0 ]!.bodyText )).toEqual( unloadSent );
        });

        it( 'aborts a hanging fetch request after timeoutMs, reports AbortError to onTransportError, and resolves sendChunk to false', async () =>
        {
            // Arrange
            vi.useFakeTimers();
            restoreStreams = installMicrotaskCompressionStreams();
            const originalFetch = globalThis.fetch;
            const fetchCapture:
            {
                signal     : AbortSignal | undefined
                abortCount : number
            } =
            {
                signal     : undefined,
                abortCount : 0
            };

            globalThis.fetch = (( _input: RequestInfo | URL, init?: RequestInit ): Promise<Response> =>
            {
                fetchCapture.signal = init?.signal ?? undefined;

                return new Promise<Response>(( _resolve, reject ) =>
                {
                    const signal = init?.signal;

                    if( !signal ){ return }

                    const onAbort = (): void =>
                    {
                        fetchCapture.abortCount += 1;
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
            }) as typeof fetch;

            restoreSpies = (): void =>
            {
                globalThis.fetch = originalFetch;
            };

            const onTransportError = vi.fn();
            const transport = new ReplayTransport({
                endpoint         : 'https://ingest.example/replay',
                timeoutMs        : 250,
                onTransportError : onTransportError
            });
            activeTransport = transport;
            const payload = createEncodedFrame([ createSnapshot( 0, [ createBox({ id : 1 }) ]) ]);

            // Act
            const sendPromise = transport.sendChunk( payload );
            await vi.advanceTimersByTimeAsync( 250 );
            const sent = await sendPromise;

            // Assert
            expect( sent ).toBe( false );
            expect( fetchCapture.signal?.aborted ).toBe( true );
            expect( fetchCapture.abortCount ).toBe( 1 );
            expect( onTransportError ).toHaveBeenCalledTimes( 1 );
            expect(( onTransportError.mock.calls[ 0 ]?.[ 0 ] as { name? : string })?.name ).toBe( 'AbortError' );
        });

        it( 'suppresses onTransportError when dispose() is called before an in-flight sendChunk fetch settles and rejects', async () =>
        {
            // Arrange
            const originalFetch = globalThis.fetch;
            const inFlight:
            {
                reject : (( reason?: unknown ) => void ) | null
            } =
            {
                reject : null
            };
            let notifyFetchCalled!: () => void;
            const fetchCalled = new Promise<void>(( res ) =>
            {
                notifyFetchCalled = res;
            });

            globalThis.fetch = ((): Promise<Response> =>
                new Promise<Response>(( _resolve, reject ) =>
                {
                    inFlight.reject = reject;
                    notifyFetchCalled();
                })
            ) as typeof fetch;

            restoreSpies = (): void =>
            {
                globalThis.fetch = originalFetch;
            };

            const onTransportError = vi.fn();
            const transport = new ReplayTransport({
                endpoint         : 'https://ingest.example/replay',
                onTransportError : onTransportError
            });
            activeTransport = transport;
            const payload = createEncodedFrame([ createSnapshot( 0, [ createBox({ id : 1 }) ]) ]);

            // Act
            const sendPromise = transport.sendChunk( payload );
            await fetchCalled;
            transport.dispose();
            expect( inFlight.reject ).not.toBeNull();
            inFlight.reject!( new Error( 'aborted after dispose' ));
            const sent = await sendPromise;
            await Promise.resolve();

            // Assert
            expect( sent ).toBe( false );
            expect( onTransportError ).not.toHaveBeenCalled();
        });
    });

    describe( 'pre-dispatch async gzip cancellation, onDispatchInitiated, & abortInFlightChunks (U5a)', () =>
    {
        it( 'reports hasOnFlushSink accurately across endpoint-only, onFlush-only, dual-sink, and disposed transports', () =>
        {
            // Arrange
            const noSinkTransport = new ReplayTransport();
            const endpointOnlyTransport = new ReplayTransport({
                endpoint : 'https://ingest.example.com/v3/replay'
            });
            const onFlushOnlyTransport = new ReplayTransport({
                onFlush : () => undefined
            });
            const dualSinkTransport = new ReplayTransport({
                endpoint : 'https://ingest.example.com/v3/replay',
                onFlush  : () => undefined
            });

            // Act
            const dualBeforeDispose = dualSinkTransport.hasOnFlushSink;
            dualSinkTransport.dispose();
            const dualAfterDispose = dualSinkTransport.hasOnFlushSink;

            // Assert
            expect( noSinkTransport.hasSink ).toBe( false );
            expect( noSinkTransport.hasOnFlushSink ).toBe( false );
            expect( endpointOnlyTransport.hasSink ).toBe( true );
            expect( endpointOnlyTransport.hasOnFlushSink ).toBe( false );
            expect( onFlushOnlyTransport.hasSink ).toBe( true );
            expect( onFlushOnlyTransport.hasOnFlushSink ).toBe( true );
            expect( dualBeforeDispose ).toBe( true );
            expect( dualAfterDispose ).toBe( false );

            noSinkTransport.dispose();
            endpointOnlyTransport.dispose();
            onFlushOnlyTransport.dispose();
        });

        it( 'fires onDispatchInitiated synchronously right after CompressionStream (or sync fallback) finishes and right BEFORE onFlush and fetch dispatch', async () =>
        {
            // Arrange
            vi.useFakeTimers();
            restoreStreams = stubCompressionStreams({ delayMs : 30 });
            const originalFetch = globalThis.fetch;
            const callOrder: string[] = [];
            const guardedStates: boolean[] = [];
            let transportRef: ReplayTransport | null = null;

            globalThis.fetch = ( async (): Promise<Response> =>
            {
                callOrder.push( 'fetch' );

                return new Response( '', { status : 200 });
            }) as typeof fetch;

            restoreSpies = (): void =>
            {
                globalThis.fetch = originalFetch;
            };

            const transport = new ReplayTransport({
                endpoint : 'https://ingest.example.com/v3/replay',
                onFlush  : () =>
                {
                    callOrder.push( 'onFlush' );
                }
            });
            transportRef = transport;
            activeTransport = transport;

            const frame1 = createEncodedFrame(
                [ createSnapshot( 0, [ createBox({ id : 1, text : 'gzipped-chunk' }) ]) ],
                { sessionId : 'sess-hook', frameNumber : 1 }
            );
            const frame2 = createEncodedFrame(
                [ createSnapshot( 0, [ createBox({ id : 2, text : 'fallback-chunk' }) ]) ],
                { sessionId : 'sess-hook', frameNumber : 2 }
            );
            const sendOptions: SendChunkOptions =
            {
                onDispatchInitiated : () =>
                {
                    callOrder.push( 'onDispatchInitiated' );
                    guardedStates.push( Boolean( transportRef?.isInInternalOp ));
                }
            };

            // Act
            const send1Promise = transport.sendChunk( frame1, sendOptions );
            await vi.advanceTimersByTimeAsync( 20 );
            const orderMidCompression = [ ...callOrder ];
            await vi.advanceTimersByTimeAsync( 15 );
            const sent1 = await send1Promise;

            restoreStreams();
            restoreStreams = stubCompressionStreams({ compressUnavailable : true });
            const sent2 = await transport.sendChunk( frame2, sendOptions );

            const noSinkTransport = new ReplayTransport();
            const noSinkHook = vi.fn();
            const sentNoSink = await noSinkTransport.sendChunk( frame1, {
                onDispatchInitiated : noSinkHook
            });
            noSinkTransport.dispose();

            // Assert
            expect( orderMidCompression ).toEqual([]);
            expect( sent1 ).toBe( true );
            expect( sent2 ).toBe( true );
            expect( sentNoSink ).toBe( false );
            expect( noSinkHook ).not.toHaveBeenCalled();
            expect( guardedStates ).toEqual([ true, true ]);
            expect( callOrder ).toEqual([
                'onDispatchInitiated',
                'onFlush',
                'fetch',
                'onDispatchInitiated',
                'onFlush',
                'fetch'
            ]);
        });

        it( 'fires onRefused only when every configured sink answered without storing the frame, never for network errors or a partial store', async () =>
        {
            // Arrange
            let fetchMode: 'ok' | '503' | 'network' = 'ok';
            vi.spyOn( globalThis, 'fetch' ).mockImplementation( async () =>
            {
                if( fetchMode === 'network' ){ throw new TypeError( 'Failed to fetch' ) }

                return new Response( '', { status : fetchMode === '503' ? 503 : 200 });
            });

            const endpoint      = 'https://ingest.example.com/v3/replay';
            const silent        = (): void => undefined;
            const endpointOnly  = new ReplayTransport({ endpoint, onTransportError : silent });
            const throwingFlush = new ReplayTransport({ onFlush : () => { throw new Error( 'quota' ) }, onTransportError : silent });
            const dualSink      = new ReplayTransport({ endpoint, onFlush : () => undefined, onTransportError : silent });
            const frame         = createEncodedFrame(
                [ createSnapshot( 0, [ createBox({ id : 1, text : 'refusal-probe' }) ]) ],
                { sessionId : 'sess-refused', frameNumber : 1 }
            );
            const send          = async ( transport: ReplayTransport, mode: typeof fetchMode ): Promise<[ boolean, boolean ]> =>
            {
                fetchMode   = mode;
                let refused = false;
                const ok    = await transport.sendChunk( frame, { onRefused : () => { refused = true } });

                return [ ok, refused ];
            };

            // Act
            const endpointOk      = await send( endpointOnly, 'ok' );
            const endpoint503     = await send( endpointOnly, '503' );
            const endpointNetwork = await send( endpointOnly, 'network' );
            const flushThrew      = await send( throwingFlush, 'ok' );
            const dual503         = await send( dualSink, '503' );

            endpointOnly.dispose();
            throwingFlush.dispose();
            dualSink.dispose();

            // Assert
            expect( endpointOk ).toEqual([ true, false ]);
            expect( endpoint503 ).toEqual([ false, true ]);
            expect( endpointNetwork ).toEqual([ false, false ]);
            expect( flushThrew ).toEqual([ false, true ]);
            expect( dual503 ).toEqual([ false, false ]);
        });

        it( 'routes a synchronous onDispatchInitiated exception to onTransportError, skips onFlush and fetch, and resolves sendChunk to false', async () =>
        {
            // Arrange
            const spies = createTransportSpies();
            restoreSpies = spies.restore;
            const onFlush = vi.fn();
            const reportedErrors: unknown[] = [];
            const transport = new ReplayTransport({
                endpoint         : 'https://ingest.example.com/v3/replay',
                onFlush          : onFlush,
                onTransportError : ( err ) =>
                {
                    reportedErrors.push( err );
                }
            });
            activeTransport = transport;
            const frame = createEncodedFrame([ createSnapshot( 0, [ createBox({ id : 1 }) ]) ]);

            // Act
            const sent = await transport.sendChunk( frame, {
                onDispatchInitiated : () =>
                {
                    throw new Error( 'commit hook exploded' );
                }
            });

            // Assert
            expect( sent ).toBe( false );
            expect( onFlush ).not.toHaveBeenCalled();
            expect( spies.fetchCalls ).toHaveLength( 0 );
            expect( reportedErrors ).toHaveLength( 1 );
            expect(( reportedErrors[ 0 ] as Error ).message ).toBe( 'commit hook exploded' );
        });

        it( 'cancelPreDispatchChunks() fences in-flight CompressionStream chunks without calling onDispatchInitiated, onFlush, or fetch while preserving already-dispatched fetches and subsequent chunks', async () =>
        {
            // Arrange
            vi.useFakeTimers();
            restoreStreams = stubCompressionStreams({ delayMs : 40 });
            const originalFetch = globalThis.fetch;
            const fetchedUrls: string[] = [];
            let resolveFirstFetch!: ( res: Response ) => void;

            globalThis.fetch = (( input: RequestInfo | URL ): Promise<Response> =>
            {
                const url = String( input );
                fetchedUrls.push( url );

                if( fetchedUrls.length === 1 )
                {
                    return new Promise<Response>(( resolve ) =>
                    {
                        resolveFirstFetch = resolve;
                    });
                }

                return Promise.resolve( new Response( '', { status : 200 }));
            }) as typeof fetch;

            restoreSpies = (): void =>
            {
                globalThis.fetch = originalFetch;
            };

            const flushedFrameNumbers: Array<number | undefined> = [];
            const initiatedFrameNumbers: number[] = [];
            const onTransportError = vi.fn();
            const transport = new ReplayTransport({
                endpoint : ( meta ) => `https://ingest.example.com/v3/frames/${ meta.frameNumber }`,
                onFlush  : ( payload ) =>
                {
                    flushedFrameNumbers.push( payload.fn );
                },
                onTransportError : onTransportError
            });
            activeTransport = transport;

            const fn1 = createEncodedFrame(
                [ createSnapshot( 0, [ createBox({ id : 1, text : 'fn1-already-dispatched' }) ]) ],
                { sessionId : 'sess-cancel', frameNumber : 1 }
            );
            const fn2 = createEncodedFrame(
                [ createSnapshot( 0, [ createBox({ id : 2, text : 'fn2-mid-gzip-cancelled' }) ]) ],
                { sessionId : 'sess-cancel', frameNumber : 2 }
            );
            const fn3 = createEncodedFrame(
                [ createSnapshot( 0, [ createBox({ id : 3, text : 'fn3-post-cancel-fresh' }) ]) ],
                { sessionId : 'sess-cancel', frameNumber : 3 }
            );

            // Act
            const sendFn1 = transport.sendChunk( fn1, {
                onDispatchInitiated : () =>
                {
                    initiatedFrameNumbers.push( 1 );
                }
            });
            await vi.advanceTimersByTimeAsync( 40 );

            const sendFn2 = transport.sendChunk( fn2, {
                onDispatchInitiated : () =>
                {
                    initiatedFrameNumbers.push( 2 );
                }
            });
            await vi.advanceTimersByTimeAsync( 15 );

            transport.cancelPreDispatchChunks();

            await vi.advanceTimersByTimeAsync( 35 );
            const fn2Result = await sendFn2;

            resolveFirstFetch( new Response( '', { status : 200 }));
            const fn1Result = await sendFn1;

            const sendFn3 = transport.sendChunk( fn3, {
                onDispatchInitiated : () =>
                {
                    initiatedFrameNumbers.push( 3 );
                }
            });
            await vi.advanceTimersByTimeAsync( 45 );
            const fn3Result = await sendFn3;

            // Assert
            expect( fn1Result ).toBe( true );
            expect( fn2Result ).toBe( false );
            expect( fn3Result ).toBe( true );
            expect( initiatedFrameNumbers ).toEqual([ 1, 3 ]);
            expect( flushedFrameNumbers ).toEqual([ 1, 3 ]);
            expect( fetchedUrls ).toEqual([
                'https://ingest.example.com/v3/frames/1',
                'https://ingest.example.com/v3/frames/3'
            ]);
            expect( onTransportError ).not.toHaveBeenCalled();
        });

        it( 'cancelPreDispatchChunks() prevents fallback uncompressed dispatch when an in-flight CompressionStream rejects after cancellation', async () =>
        {
            // Arrange
            vi.useFakeTimers();
            const originalCompression = globalThis.CompressionStream;
            globalThis.CompressionStream = class DelayedFailingCompressionStream
            {
                readonly readable : ReadableStream<Uint8Array>;
                readonly writable : WritableStream<Uint8Array>;

                constructor()
                {
                    this.readable = new ReadableStream<Uint8Array>({
                        start(): void
                        {
                            // Wait for writer close rejection
                        }
                    });
                    this.writable = new WritableStream<Uint8Array>({
                        write(): void
                        {
                            // Accept chunk
                        },
                        async close(): Promise<void>
                        {
                            await new Promise<void>(( resolve ) =>
                            {
                                setTimeout( resolve, 40 );
                            });
                            throw new Error( 'delayed gzip stream failure' );
                        }
                    });
                }
            } as unknown as typeof CompressionStream;
            restoreStreams = (): void =>
            {
                globalThis.CompressionStream = originalCompression;
            };

            const spies = createTransportSpies();
            restoreSpies = spies.restore;
            const onDispatchInitiated = vi.fn();
            const onFlush = vi.fn();
            const transport = new ReplayTransport({
                endpoint : 'https://ingest.example.com/v3/replay',
                onFlush  : onFlush
            });
            activeTransport = transport;
            const frame = createEncodedFrame([ createSnapshot( 0, [ createBox({ id : 1 }) ]) ]);

            // Act
            const sendPromise = transport.sendChunk( frame, {
                onDispatchInitiated : onDispatchInitiated
            });
            await vi.advanceTimersByTimeAsync( 15 );
            transport.cancelPreDispatchChunks();
            await vi.advanceTimersByTimeAsync( 40 );
            const sent = await sendPromise;

            // Assert
            expect( sent ).toBe( false );
            expect( onDispatchInitiated ).not.toHaveBeenCalled();
            expect( onFlush ).not.toHaveBeenCalled();
            expect( spies.fetchCalls ).toHaveLength( 0 );
        });

        it( 'abortInFlightChunks() cancels pre-dispatch gzip chunks AND aborts active fetch controllers without firing onTransportError or disabling subsequent flushOnUnload', async () =>
        {
            // Arrange
            vi.useFakeTimers();
            restoreStreams = stubCompressionStreams({ delayMs : 40 });
            const originalFetch = globalThis.fetch;
            const spies = createTransportSpies();
            const spyFetch = globalThis.fetch;
            const fetchSignals: Array<AbortSignal | undefined> = [];
            let fetchCalls = 0;

            globalThis.fetch = (( input: RequestInfo | URL, init?: RequestInit ): Promise<Response> =>
            {
                if( init?.keepalive )
                {
                    return spyFetch( input, init );
                }

                fetchCalls += 1;
                const signal = init?.signal ?? undefined;
                fetchSignals.push( signal );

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
            }) as typeof fetch;

            restoreSpies = (): void =>
            {
                spies.restore();
                globalThis.fetch = originalFetch;
            };

            const initiatedFns: number[] = [];
            const flushedFns: Array<number | undefined> = [];
            const onTransportError = vi.fn();
            const transport = new ReplayTransport({
                endpoint : 'https://ingest.example.com/v3/replay',
                onFlush  : ( payload ) =>
                {
                    flushedFns.push( payload.fn );
                },
                onTransportError : onTransportError
            });
            activeTransport = transport;

            const fn1InFetch = createEncodedFrame(
                [ createSnapshot( 0, [ createBox({ id : 1, text : 'in-flight-fetch' }) ]) ],
                { sessionId : 'sess-pagehide', frameNumber : 1 }
            );
            const fn2InGzip = createEncodedFrame(
                [ createSnapshot( 0, [ createBox({ id : 2, text : 'in-flight-gzip' }) ]) ],
                { sessionId : 'sess-pagehide', frameNumber : 2 }
            );
            const unloadDecoded = createDecodedFrame(
                [ createSnapshot( 0, [ createBox({ id : 3, text : 'pagehide-beacon' }) ]) ],
                { sessionId : 'sess-pagehide', frameNumber : 99 }
            );

            // Act
            const sendFn1 = transport.sendChunk( fn1InFetch, {
                onDispatchInitiated : () =>
                {
                    initiatedFns.push( 1 );
                }
            });
            await vi.advanceTimersByTimeAsync( 40 );

            const sendFn2 = transport.sendChunk( fn2InGzip, {
                onDispatchInitiated : () =>
                {
                    initiatedFns.push( 2 );
                }
            });
            await vi.advanceTimersByTimeAsync( 15 );

            transport.abortInFlightChunks();
            const unloadDispatched = transport.flushOnUnload(() => unloadDecoded );

            await vi.advanceTimersByTimeAsync( 40 );
            const [ fn1Ok, fn2Ok ] = await Promise.all([ sendFn1, sendFn2 ]);

            // Assert
            expect( fn1Ok ).toBe( false );
            expect( fn2Ok ).toBe( false );
            expect( fetchCalls ).toBe( 1 );
            expect( fetchSignals[ 0 ]?.aborted ).toBe( true );
            expect( initiatedFns ).toEqual([ 1 ]);
            expect( flushedFns ).toEqual([ 1, 99 ]);
            expect( unloadDispatched ).not.toBeNull();
            expect( spies.beaconCalls ).toHaveLength( 1 );
            expect( onTransportError ).not.toHaveBeenCalled();
        });

        it( 'never fires onDispatchInitiated when resetSession() or dispose() runs while sendChunk is suspended in CompressionStream', async () =>
        {
            // Arrange
            vi.useFakeTimers();
            restoreStreams = stubCompressionStreams({ delayMs : 40 });
            const spies = createTransportSpies();
            restoreSpies = spies.restore;

            const resetHook = vi.fn();
            const disposeHook = vi.fn();
            const transportA = new ReplayTransport({
                endpoint : 'https://ingest.example.com/v3/replay'
            });
            const transportB = new ReplayTransport({
                endpoint : 'https://ingest.example.com/v3/replay'
            });
            activeTransport = transportA;
            const frame = createEncodedFrame([ createSnapshot( 0, [ createBox({ id : 1 }) ]) ]);

            // Act
            const sendReset = transportA.sendChunk( frame, { onDispatchInitiated : resetHook });
            const sendDispose = transportB.sendChunk( frame, { onDispatchInitiated : disposeHook });
            await vi.advanceTimersByTimeAsync( 15 );
            transportA.resetSession();
            transportB.dispose();
            await vi.advanceTimersByTimeAsync( 40 );
            const [ resetResult, disposeResult ] = await Promise.all([ sendReset, sendDispose ]);

            // Assert
            expect( resetResult ).toBe( false );
            expect( disposeResult ).toBe( false );
            expect( resetHook ).not.toHaveBeenCalled();
            expect( disposeHook ).not.toHaveBeenCalled();
            expect( spies.fetchCalls ).toHaveLength( 0 );
        });
    });

    describe( 'settlement coalescing, AE5 flow, flushCooldownMs, and resetSession()', () =>
    {
        it( 'keeps R12 dead-control silent in ring-buffer mode and flushes one settled clip containing both R12 and 4-click R11 pins (Covers AE5)', async () =>
        {
            // Arrange
            vi.useFakeTimers();
            restoreStreams = installMicrotaskCompressionStreams();
            vi.spyOn( window, 'getSelection' ).mockReturnValue({
                toString : () => ''
            } as unknown as Selection );
            document.body.innerHTML = `
                <button id="dead-btn">Apply Promo</button>
                <span class="pricing-badge">Best Value</span>
            `;
            const deadBtn = document.getElementById( 'dead-btn' )!;
            const badge = document.querySelector( 'span.pricing-badge' )!;
            const spies = createTransportSpies();
            restoreSpies = spies.restore;
            const bufferEvents: ReplayEvent[] =
            [
                createSnapshot( 0, [
                    createBox({ id : 10, tag : 'button' }),
                    createBox({ id : 20, tag : 'span' })
                ])
            ];
            let currentNow = 0;
            const transport = new ReplayTransport({
                endpoint : 'https://ingest.example.com/v2/clips',
                now      : () => currentNow
            });
            activeTransport = transport;
            const detector = new FlawDetector({
                now    : () => currentNow,
                onFlaw : ( flawEvent, meta ) =>
                {
                    if( !meta.isContinuation )
                    {
                        bufferEvents.push( flawEvent );
                    }

                    if( flawEvent.priority === REPLAY_FLAW_PRIORITY.HIGH )
                    {
                        transport.scheduleHighPriorityClip(() =>
                            createEncodedFrame([ ...bufferEvents ], {
                                mode        : REPLAY_CAPTURE_MODE.RING_BUFFER,
                                frameNumber : 1
                            })
                        );
                    }
                }
            });
            activeDetector = detector;

            // Act
            currentNow = 500;
            detector.recordClick({
                target    : deadBtn,
                targetId  : 10,
                selector  : 'button#dead-btn',
                x         : 50,
                y         : 60,
                timestamp : 500
            });
            currentNow = 1100;
            vi.advanceTimersByTime( 600 );
            const fetchCountAfterR12 = spies.fetchCalls.length;
            const pendingAfterR12 = transport.hasPendingHighPrioFlaw;

            const clickTimes = [ 2000, 2250, 2500, 2750 ];

            for( let i = 0; i < clickTimes.length; i++ )
            {
                currentNow = clickTimes[ i ]!;
                detector.recordClick({
                    target    : badge,
                    targetId  : 20,
                    selector  : 'span.pricing-badge',
                    x         : 300 + i * 3,
                    y         : 150 + i * 2,
                    timestamp : currentNow
                });
            }

            const pendingDuringSettlement = transport.hasPendingHighPrioFlaw;
            currentNow = 3750;
            await vi.advanceTimersByTimeAsync( 1000 );

            // Assert
            expect( fetchCountAfterR12 ).toBe( 0 );
            expect( pendingAfterR12 ).toBe( false );
            expect( pendingDuringSettlement ).toBe( true );
            expect( transport.hasPendingHighPrioFlaw ).toBe( false );
            expect( spies.fetchCalls ).toHaveLength( 1 );

            const decompressed = await decompressReplayFrame( spies.fetchCalls[ 0 ]!.bodyBytes! );
            const uploaded = decodeReplayFrame( decompressed );
            const uploadedFlaws = uploaded.events.filter(
                ( ev ): ev is ReplayFlawEvent => ev.type === REPLAY_EVENT_TYPE.FLAW
            );
            expect( uploadedFlaws ).toHaveLength( 2 );
            expect( uploadedFlaws[ 0 ]?.kind ).toBe( REPLAY_FLAW_KIND.DEAD_CONTROL );
            expect( uploadedFlaws[ 0 ]?.priority ).toBe( REPLAY_FLAW_PRIORITY.LOW );
            expect( uploadedFlaws[ 1 ]?.kind ).toBe( REPLAY_FLAW_KIND.REPEATED_NON_CLICKABLE );
            expect( uploadedFlaws[ 1 ]?.priority ).toBe( REPLAY_FLAW_PRIORITY.HIGH );
            expect( uploadedFlaws[ 1 ]?.clickCount ).toBe( 4 );
        });

        it( 'coalesces R11 at t=1000ms + R10 error at t=1300ms into one flush at t=2300ms and enforces 10000ms flushCooldownMs', async () =>
        {
            // Arrange
            vi.useFakeTimers();
            restoreStreams = installMicrotaskCompressionStreams();
            const spies = createTransportSpies();
            restoreSpies = spies.restore;
            let currentNow = 1000;
            const transport = new ReplayTransport({
                endpoint            : 'https://ingest.example.com/v2/clips',
                settlementWindowMs  : 1000,
                maxCoalesceWindowMs : 2000,
                flushCooldownMs     : 10000,
                now                 : () => currentNow
            });
            activeTransport = transport;
            const buildClip = ( label: string, fn: number ): ReplayRecording =>
                createEncodedFrame(
                    [
                        createSnapshot( 0, [ createBox({ id : 1, text : label }) ]),
                        {
                            type      : REPLAY_EVENT_TYPE.ERROR,
                            timestamp : currentNow,
                            source    : 'onerror',
                            message   : label
                        }
                    ],
                    { frameNumber : fn }
                );

            // Act
            const firstScheduled = transport.scheduleHighPriorityClip(() => buildClip( 'r11-trigger', 1 ));
            currentNow = 1300;
            await vi.advanceTimersByTimeAsync( 300 );
            const coalescedScheduled = transport.scheduleHighPriorityClip(() => buildClip( 'r11+r10-coalesced', 1 ));

            currentNow = 2000;
            await vi.advanceTimersByTimeAsync( 700 );
            const countAt2000 = spies.fetchCalls.length;

            currentNow = 2300;
            await vi.advanceTimersByTimeAsync( 300 );
            const countAt2300 = spies.fetchCalls.length;

            currentNow = 5000;
            const suppressedInCooldown = transport.scheduleHighPriorityClip(() => buildClip( 'during-cooldown', 2 ));
            await vi.advanceTimersByTimeAsync( 2000 );
            const countDuringCooldown = spies.fetchCalls.length;

            currentNow = 12300;
            const scheduledAfterCooldown = transport.scheduleHighPriorityClip(() => buildClip( 'after-cooldown', 2 ));
            currentNow = 13300;
            await vi.advanceTimersByTimeAsync( 1000 );

            // Assert
            expect( firstScheduled ).toBe( true );
            expect( coalescedScheduled ).toBe( true );
            expect( countAt2000 ).toBe( 0 );
            expect( countAt2300 ).toBe( 1 );
            expect( suppressedInCooldown ).toBe( false );
            expect( countDuringCooldown ).toBe( 1 );
            expect( scheduledAfterCooldown ).toBe( true );
            expect( spies.fetchCalls ).toHaveLength( 2 );

            const firstSent = await decompressReplayFrame( spies.fetchCalls[ 0 ]!.bodyBytes! );
            const secondSent = await decompressReplayFrame( spies.fetchCalls[ 1 ]!.bodyBytes! );
            expect( firstSent.s ).toContain( 'r11+r10-coalesced' );
            expect( secondSent.s ).toContain( 'after-cooldown' );
        });

        it( 'caps continuous high-priority triggers at maxCoalesceWindowMs (2000ms) and supports immediate flushNow bypass', async () =>
        {
            // Arrange
            vi.useFakeTimers();
            restoreStreams = installMicrotaskCompressionStreams();
            const spies = createTransportSpies();
            restoreSpies = spies.restore;
            let currentNow = 1000;
            const transport = new ReplayTransport({
                endpoint            : 'https://ingest.example.com/v2/clips',
                settlementWindowMs  : 1000,
                maxCoalesceWindowMs : 2000,
                flushCooldownMs     : 10000,
                now                 : () => currentNow
            });
            activeTransport = transport;
            const makePayload = ( tag: string, fn: number ): ReplayRecording =>
                createEncodedFrame([ createSnapshot( 0, [ createBox({ id : 1, text : tag }) ]) ], { frameNumber : fn });

            // Act
            transport.scheduleHighPriorityClip(() => makePayload( 'burst-0', 1 ));

            for( const nextTs of [ 1400, 1800, 2200, 2600 ])
            {
                const step = nextTs - currentNow;
                currentNow = nextTs;
                await vi.advanceTimersByTimeAsync( step );
                transport.scheduleHighPriorityClip(() => makePayload( `burst-${ nextTs }`, 1 ));
            }

            currentNow = 2999;
            await vi.advanceTimersByTimeAsync( 399 );
            const countBefore2000Cap = spies.fetchCalls.length;

            currentNow = 3000;
            await vi.advanceTimersByTimeAsync( 1 );
            const countAt2000Cap = spies.fetchCalls.length;

            currentNow = 3500;
            const manualFlushed = await transport.flushNow(() => makePayload( 'manual-override', 2 ));

            // Assert
            expect( countBefore2000Cap ).toBe( 0 );
            expect( countAt2000Cap ).toBe( 1 );
            expect( manualFlushed ).toBe( true );
            expect( spies.fetchCalls ).toHaveLength( 2 );

            const firstSent = await decompressReplayFrame( spies.fetchCalls[ 0 ]!.bodyBytes! );
            const secondSent = await decompressReplayFrame( spies.fetchCalls[ 1 ]!.bodyBytes! );
            expect( firstSent.s ).toContain( 'burst-2600' );
            expect( secondSent.s ).toContain( 'manual-override' );
        });

        it( 'resetSession() cancels an active 1000ms settlement timer and clears 10000ms cooldown state so the first flaw in a new session flushes as frameNumber = 1', async () =>
        {
            // Arrange
            vi.useFakeTimers();
            restoreStreams = installMicrotaskCompressionStreams();
            const spies = createTransportSpies();
            restoreSpies = spies.restore;
            let currentNow = 1000;
            const flushedMetas: ReplayFlushMeta[] = [];
            const transport = new ReplayTransport({
                endpoint           : 'https://ingest.example.com/v2/clips',
                settlementWindowMs : 1000,
                flushCooldownMs    : 10000,
                now                : () => currentNow,
                onFlush            : ( _payload, meta ) =>
                {
                    flushedMetas.push( meta );
                }
            });
            activeTransport = transport;
            const staleSessionBuilder = vi.fn(() =>
                createEncodedFrame(
                    [ createSnapshot( 0, [ createBox({ id : 1, text : 'stale-session-pending' }) ]) ],
                    { sessionId : 'sess-old', frameNumber : 2 }
                )
            );

            // Act
            await transport.flushNow(() =>
                createEncodedFrame(
                    [ createSnapshot( 0, [ createBox({ id : 1, text : 'sess-old-fn-1' }) ]) ],
                    { sessionId : 'sess-old', frameNumber : 1 }
                )
            );
            currentNow = 2000;
            const suppressedInOldCooldown = transport.scheduleHighPriorityClip( staleSessionBuilder );
            const armedBypassTimer = transport.scheduleHighPriorityClip( staleSessionBuilder, { bypassCooldown : true });
            const pendingBeforeReset = transport.hasPendingHighPrioFlaw;

            transport.resetSession();
            const pendingAfterReset = transport.hasPendingHighPrioFlaw;

            currentNow = 2500;
            await vi.advanceTimersByTimeAsync( 500 );
            let nextNewSessionFn = 1;
            const scheduledInNewSession = transport.scheduleHighPriorityClip(() =>
                createEncodedFrame(
                    [ createSnapshot( 0, [ createBox({ id : 1, text : 'sess-new-fn-1' }) ]) ],
                    { sessionId : 'sess-new', frameNumber : nextNewSessionFn++ }
                )
            );
            currentNow = 3500;
            await vi.advanceTimersByTimeAsync( 1000 );

            // Assert
            expect( suppressedInOldCooldown ).toBe( false );
            expect( armedBypassTimer ).toBe( true );
            expect( pendingBeforeReset ).toBe( true );
            expect( pendingAfterReset ).toBe( false );
            expect( staleSessionBuilder ).not.toHaveBeenCalled();
            expect( scheduledInNewSession ).toBe( true );
            expect( spies.fetchCalls ).toHaveLength( 2 );
            expect( flushedMetas ).toHaveLength( 2 );
            expect( flushedMetas[ 1 ]?.sessionId ).toBe( 'sess-new' );
            expect( flushedMetas[ 1 ]?.frameNumber ).toBe( 1 );
        });

        it( 'resetSession() fences in-flight compression and aborts in-flight fetch without firing onFlush, fetch, or onTransportError for the cleared session', async () =>
        {
            // Arrange
            vi.useFakeTimers();
            restoreStreams = stubCompressionStreams({ delayMs : 50 });
            const originalFetch = globalThis.fetch;
            const fetchSignals: Array<AbortSignal | undefined> = [];
            let fetchCallCount = 0;

            globalThis.fetch = (( _input: RequestInfo | URL, init?: RequestInit ): Promise<Response> =>
            {
                fetchCallCount += 1;
                const callNum = fetchCallCount;
                const signal  = init?.signal ?? undefined;
                fetchSignals.push( signal );

                if( callNum === 1 )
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

            restoreSpies = (): void =>
            {
                globalThis.fetch = originalFetch;
            };

            const flushedFrames: ReplayRecording[] = [];
            const onTransportError = vi.fn();
            const transport = new ReplayTransport({
                endpoint         : 'https://ingest.example.com/v2/replay',
                onTransportError : onTransportError,
                onFlush          : ( payload ) =>
                {
                    flushedFrames.push( payload );
                }
            });
            activeTransport = transport;

            const oldInFlightFetchFrame = createEncodedFrame(
                [ createSnapshot( 0, [ createBox({ id : 1, text : 'old-sess-in-fetch' }) ]) ],
                { sessionId : 'sess-old', frameNumber : 1 }
            );
            const oldInFlightCompressFrame = createEncodedFrame(
                [ createSnapshot( 0, [ createBox({ id : 1, text : 'old-sess-in-compress' }) ]) ],
                { sessionId : 'sess-old', frameNumber : 2 }
            );
            const newSessionFrame = createEncodedFrame(
                [ createSnapshot( 0, [ createBox({ id : 1, text : 'new-sess-clean' }) ]) ],
                { sessionId : 'sess-new', frameNumber : 1 }
            );

            // Act
            const oldFetchSend = transport.sendChunk( oldInFlightFetchFrame );
            await vi.advanceTimersByTimeAsync( 50 );

            const oldCompressSend = transport.sendChunk( oldInFlightCompressFrame );
            await vi.advanceTimersByTimeAsync( 20 );

            transport.resetSession();

            const newSessionSend = transport.sendChunk( newSessionFrame );
            await vi.advanceTimersByTimeAsync( 60 );

            const [ oldFetchOk, oldCompressOk, newSessionOk ] = await Promise.all([
                oldFetchSend,
                oldCompressSend,
                newSessionSend
            ]);

            // Assert
            expect( oldFetchOk ).toBe( false );
            expect( oldCompressOk ).toBe( false );
            expect( newSessionOk ).toBe( true );
            expect( fetchSignals[ 0 ]?.aborted ).toBe( true );
            expect( fetchCallCount ).toBe( 2 );
            expect( onTransportError ).not.toHaveBeenCalled();
            expect( flushedFrames ).toHaveLength( 2 );
            expect( flushedFrames[ 0 ]?.sid ).toBe( 'sess-old' );
            expect( flushedFrames[ 0 ]?.fn ).toBe( 1 );
            expect( flushedFrames[ 1 ]?.sid ).toBe( 'sess-new' );
            expect( flushedFrames[ 1 ]?.fn ).toBe( 1 );
        });
    });

    describe( 're-entrancy guard (isInInternalOp) & error isolation', () =>
    {
        it( 'guards synchronous fetch/onFlush/onTransportError execution with isInInternalOp and routes HTTP 500 or rejections strictly to onTransportError', async () =>
        {
            // Arrange
            const originalFetch = globalThis.fetch;
            const originalConsoleError = console.error;
            const unguardedConsoleCalls: string[] = [];
            const guardedConsoleCalls: string[] = [];
            const transportErrors: unknown[] = [];

            let transportRef: ReplayTransport | null = null;

            console.error = ( ...args: unknown[]): void =>
            {
                const text = args.map(( a ) => String( a )).join( ' ' );

                if( transportRef?.isInInternalOp )
                {
                    guardedConsoleCalls.push( text );
                }
                else
                {
                    unguardedConsoleCalls.push( text );
                }
            };

            let callIdx = 0;
            globalThis.fetch = ( async (): Promise<Response> =>
            {
                callIdx += 1;
                console.error( `sync-fetch-log-${ callIdx }` );

                if( callIdx === 1 )
                {
                    return new Response( 'Internal Server Error', { status : 500 });
                }

                throw new TypeError( 'Failed to fetch' );
            }) as typeof fetch;

            restoreSpies = (): void =>
            {
                globalThis.fetch = originalFetch;
                console.error = originalConsoleError;
            };

            const transport = new ReplayTransport({
                endpoint : 'https://ingest.example.com/v2/replay',
                onFlush  : () =>
                {
                    console.error( 'sync-onflush-log' );
                    throw new Error( 'onFlush callback failure' );
                },
                onTransportError : ( err ) =>
                {
                    transportErrors.push( err );
                    console.error( 'sync-ontransporterror-log' );
                }
            });
            transportRef = transport;
            activeTransport = transport;
            const payload = createEncodedFrame([ createSnapshot( 0, [ createBox({ id : 1 }) ]) ]);

            // Act
            const firstResult = await transport.sendChunk( payload );
            const secondResult = await transport.sendChunk( payload );
            console.error( 'genuine-app-error-outside-transport' );

            // Assert
            expect( firstResult ).toBe( false );
            expect( secondResult ).toBe( false );
            expect( transport.isInInternalOp ).toBe( false );
            expect( transportErrors ).toHaveLength( 4 );
            expect( guardedConsoleCalls ).toEqual([
                'sync-onflush-log',
                'sync-ontransporterror-log',
                'sync-fetch-log-1',
                'sync-ontransporterror-log',
                'sync-onflush-log',
                'sync-ontransporterror-log',
                'sync-fetch-log-2',
                'sync-ontransporterror-log'
            ]);
            expect( unguardedConsoleCalls ).toEqual([ 'genuine-app-error-outside-transport' ]);
        });

        it( 'keeps isInInternalOp true throughout pending async compression and async onFlush microtask/timer execution until rejection settles', async () =>
        {
            // Arrange
            vi.useFakeTimers();
            restoreStreams = stubCompressionStreams({ delayMs : 25 });
            const guardSnapshots: { phase : string, guarded : boolean }[] = [];
            const capturedErrors: unknown[] = [];
            let transportRef: ReplayTransport | null = null;
            const transport = new ReplayTransport({
                onFlush : async () =>
                {
                    guardSnapshots.push({
                        phase   : 'before-await',
                        guarded : Boolean( transportRef?.isInInternalOp )
                    });
                    await Promise.resolve();
                    guardSnapshots.push({
                        phase   : 'after-microtask',
                        guarded : Boolean( transportRef?.isInInternalOp )
                    });
                    await new Promise<void>(( resolve ) =>
                    {
                        setTimeout( resolve, 40 );
                    });
                    guardSnapshots.push({
                        phase   : 'after-timer',
                        guarded : Boolean( transportRef?.isInInternalOp )
                    });
                    throw new Error( 'async onFlush failure' );
                },
                onTransportError : ( err ) =>
                {
                    capturedErrors.push( err );
                    guardSnapshots.push({
                        phase   : 'on-transport-error',
                        guarded : Boolean( transportRef?.isInInternalOp )
                    });
                }
            });
            transportRef = transport;
            activeTransport = transport;
            const payload = createEncodedFrame([ createSnapshot( 0, [ createBox({ id : 1 }) ]) ]);

            // Act
            const sendPromise = transport.sendChunk( payload );
            const guardedDuringCompression = transport.isInInternalOp;
            await vi.advanceTimersByTimeAsync( 25 );
            const guardedDuringOnFlush = transport.isInInternalOp;
            await vi.advanceTimersByTimeAsync( 40 );
            const sent = await sendPromise;

            // Assert
            expect( guardedDuringCompression ).toBe( true );
            expect( guardedDuringOnFlush ).toBe( true );
            expect( sent ).toBe( false );
            expect( transport.isInInternalOp ).toBe( false );
            expect( capturedErrors ).toHaveLength( 1 );
            expect( guardSnapshots ).toEqual([
                { phase : 'before-await', guarded : true },
                { phase : 'after-microtask', guarded : true },
                { phase : 'after-timer', guarded : true },
                { phase : 'on-transport-error', guarded : true }
            ]);
        });
    });

    describe( 'flushOnUnload routing & synchronous ~19 KB beacon dispatch (Covers F2 / AE3)', () =>
    {
        it( 'dispatches a ~19 KB compact clip (> 60 KB verbose equivalent) synchronously via sendBeacon in the same turn with zero shedding and identical onFlush payload/bytes (Covers F2 / AE3)', () =>
        {
            // Arrange
            const spies = createTransportSpies();
            restoreSpies = spies.restore;
            const callOrder: string[] = [];
            let flushedFrame = null as ReplayRecording | null;
            let flushedMeta  = null as ReplayFlushMeta | null;

            const boxes: VisualBox[] = [];

            for( let i = 1; i <= 215; i++ )
            {
                boxes.push( createBox({
                    id           : i,
                    tag          : 'div',
                    x            : 16,
                    y            : i * 28,
                    w            : 420,
                    h            : 24,
                    styleId      : 1,
                    hoverStyleId : 2,
                    interactive  : true,
                    clip         : true,
                    text         : `Order line item #${ i } — Parcel`
                }));
            }

            const events: ReplayEvent[] = [ createSnapshot( 0, boxes ) ];

            for( let i = 1; i <= 480; i++ )
            {
                events.push({
                    type      : REPLAY_EVENT_TYPE.POINTER,
                    timestamp : i * 12,
                    x         : 120 + ( i % 240 ),
                    y         : 80 + ( i % 180 )
                });
            }

            events.push({
                type       : REPLAY_EVENT_TYPE.FLAW,
                priority   : REPLAY_FLAW_PRIORITY.HIGH,
                kind       : REPLAY_FLAW_KIND.REPEATED_NON_CLICKABLE,
                timestamp  : 6500,
                x          : 220,
                y          : 160,
                clickCount : 4,
                targetId   : 1
            });

            const clipStyles: Record<number, VisualStyleRecord> =
            {
                1 : { bg : 'rgb(255, 255, 255)', color : 'rgb(15, 23, 42)', border : '1px solid rgb(226, 232, 240)' },
                2 : { ext : 1, bg : 'rgb(241, 245, 249)' }
            };
            const candidate = createDecodedFrame( events, {
                mode        : REPLAY_CAPTURE_MODE.RING_BUFFER,
                sessionId   : 'sess-unload-19kb',
                frameNumber : 1,
                styles      : clipStyles
            });
            const verboseV1EquivalentBytes = measureUtf8Bytes( JSON.stringify( candidate ));

            const origSendBeacon = navigator.sendBeacon.bind( navigator );
            Object.defineProperty( navigator, 'sendBeacon', {
                value : ( url: string | URL, data?: BodyInit | null ): boolean =>
                {
                    callOrder.push( 'sendBeacon' );

                    return origSendBeacon( url, data );
                },
                configurable : true,
                writable     : true
            });

            const transport = new ReplayTransport({
                endpoint : 'https://ingest.example.com/v2/clips',
                onFlush  : ( payload, meta ) =>
                {
                    callOrder.push( 'onFlush' );
                    flushedFrame = payload;
                    flushedMeta  = meta;
                }
            });
            activeTransport = transport;

            // Act
            const dispatched = transport.flushOnUnload(() => candidate );

            // Assert
            expect( verboseV1EquivalentBytes ).toBeGreaterThan( 60000 );
            expect( dispatched ).not.toBeNull();
            expect( dispatched?.tu ).toBeUndefined();
            expect( callOrder ).toEqual([ 'onFlush', 'sendBeacon' ]);
            expect( spies.beaconCalls ).toHaveLength( 1 );
            expect( spies.fetchCalls ).toHaveLength( 0 );

            const beacon = spies.beaconCalls[ 0 ]!;
            expect( beacon.byteLength ).toBeGreaterThan( 16000 );
            expect( beacon.byteLength ).toBeLessThan( 23000 );
            expect( beacon.byteLength ).toBeLessThanOrEqual( DEFAULT_UNLOAD_BEACON_CAP_BYTES );
            expect( beacon.blob?.type.toLowerCase().startsWith( 'text/plain;charset=utf-8' )).toBe( true );

            expect( flushedFrame ).toEqual( dispatched );
            expect( flushedMeta?.encoding ).toBe( 'identity' );
            expect( flushedMeta?.isUnload ).toBe( true );
            expect( flushedMeta?.wireBytes ).toBe( beacon.byteLength );
            expect( flushedMeta?.uncompressedBytes ).toBe( beacon.byteLength );
            expect( JSON.parse( beacon.bodyText )).toEqual( dispatched );
        });

        it( 'immediately flushes via navigator.sendBeacon when unload occurs 200ms after an R11 trigger and cancels the settlement timer', async () =>
        {
            // Arrange
            vi.useFakeTimers();
            const spies = createTransportSpies();
            restoreSpies = spies.restore;
            let currentNow = 1000;
            const transport = new ReplayTransport({
                endpoint           : 'https://ingest.example.com/v2/clips',
                settlementWindowMs : 1000,
                now                : () => currentNow
            });
            activeTransport = transport;
            const decodedClip = createDecodedFrame(
                [
                    createSnapshot( 0, [ createBox({ id : 5, tag : 'span' }) ]),
                    {
                        type       : REPLAY_EVENT_TYPE.FLAW,
                        priority   : REPLAY_FLAW_PRIORITY.HIGH,
                        kind       : REPLAY_FLAW_KIND.REPEATED_NON_CLICKABLE,
                        timestamp  : 1000,
                        x          : 120,
                        y          : 80,
                        clickCount : 3,
                        targetId   : 5,
                        selector   : 'span.pricing-badge'
                    }
                ],
                {
                    mode        : REPLAY_CAPTURE_MODE.RING_BUFFER,
                    frameNumber : 1
                }
            );

            // Act
            transport.scheduleHighPriorityClip(() => encodeReplayFrame( decodedClip ));
            currentNow = 1200;
            vi.advanceTimersByTime( 200 );
            const flushed = transport.flushOnUnload(() => decodedClip );
            currentNow = 2500;
            await vi.advanceTimersByTimeAsync( 1300 );

            // Assert
            expect( flushed ).not.toBeNull();
            expect( transport.hasPendingHighPrioFlaw ).toBe( false );
            expect( spies.beaconCalls ).toHaveLength( 1 );
            expect( spies.fetchCalls ).toHaveLength( 0 );
            expect( spies.beaconCalls[ 0 ]?.url ).toBe( 'https://ingest.example.com/v2/clips' );
            expect( spies.beaconCalls[ 0 ]?.blob?.type.toLowerCase().startsWith( 'text/plain;charset=utf-8' )).toBe( true );
        });

        it( 'routes unload directly via fetch with keepalive: true when custom auth headers are configured', () =>
        {
            // Arrange
            const spies = createTransportSpies();
            restoreSpies = spies.restore;
            const transport = new ReplayTransport({
                endpoint : 'https://ingest.example.com/v2/clips',
                headers  : { Authorization : 'Bearer tok_secret_99' }
            });
            activeTransport = transport;
            const candidate = createDecodedFrame([ createSnapshot( 0, [ createBox({ id : 1 }) ]) ]);

            // Act
            const flushed = transport.flushOnUnload(() => candidate );

            // Assert
            expect( flushed ).not.toBeNull();
            expect( spies.beaconCalls ).toHaveLength( 0 );
            expect( spies.fetchCalls ).toHaveLength( 1 );
            expect( spies.fetchCalls[ 0 ]?.keepalive ).toBe( true );
            expect( spies.fetchCalls[ 0 ]?.headers ).toEqual({
                'Content-Type' : 'application/json',
                Authorization  : 'Bearer tok_secret_99'
            });
        });

        it( 'falls back to fetch with keepalive: true when navigator.sendBeacon returns false or is unavailable, and avoids committing sessionDict if all sinks fail', () =>
        {
            // Arrange
            const spiesFalse = createTransportSpies({ beaconResult : false });
            restoreSpies = spiesFalse.restore;
            const transportA = new ReplayTransport({
                endpoint : 'https://ingest.example.com/v2/continuous'
            });
            activeTransport = transportA;
            const candidate = createDecodedFrame([ createSnapshot( 0, [ createBox({ id : 1, text : 'Unload delta' }) ]) ]);

            // Act
            const flushedWhenFalse = transportA.flushOnUnload(() => candidate );
            spiesFalse.restore();

            const spiesMissing = createTransportSpies({ beaconMissing : true });
            restoreSpies = spiesMissing.restore;
            const transportB = new ReplayTransport({
                endpoint : 'https://ingest.example.com/v2/continuous'
            });
            activeTransport = transportB;
            const flushedWhenMissing = transportB.flushOnUnload(() => candidate );
            spiesMissing.restore();

            const spiesTotalFail = createTransportSpies({ beaconResult : false });
            const origFetch = globalThis.fetch;
            globalThis.fetch = ((): Promise<Response> =>
            {
                throw new TypeError( 'Synchronous keepalive quota exceeded' );
            }) as typeof fetch;
            restoreSpies = (): void =>
            {
                globalThis.fetch = origFetch;
                spiesTotalFail.restore();
            };

            const dict = createSessionDictionaryState();
            const transportFail = new ReplayTransport({
                endpoint : 'https://ingest.example.com/v2/continuous'
            });
            activeTransport = transportFail;
            const failedResult = transportFail.flushOnUnload(() => candidate, dict );

            // Assert
            expect( flushedWhenFalse ).not.toBeNull();
            expect( spiesFalse.beaconCalls ).toHaveLength( 1 );
            expect( spiesFalse.fetchCalls ).toHaveLength( 1 );
            expect( spiesFalse.fetchCalls[ 0 ]?.keepalive ).toBe( true );

            expect( flushedWhenMissing ).not.toBeNull();
            expect( spiesMissing.beaconCalls ).toHaveLength( 0 );
            expect( spiesMissing.fetchCalls ).toHaveLength( 1 );
            expect( spiesMissing.fetchCalls[ 0 ]?.keepalive ).toBe( true );

            expect( failedResult ).toBeNull();
            expect( dict.nextStringId ).toBe( 0 );
            expect( dict.emittedStyleIds.size ).toBe( 0 );
        });

        it( 'handles onFlush-only unload, async onFlush rejections, throwing sendBeacon fallback, and empty/throwing builders', async () =>
        {
            // Arrange
            const spies = createTransportSpies();
            restoreSpies = spies.restore;
            Object.defineProperty( navigator, 'sendBeacon', {
                value : (): boolean =>
                {
                    throw new DOMException( 'QuotaExceededError' );
                },
                configurable : true,
                writable     : true
            });
            const errors: unknown[] = [];
            const flushedPayloads: ReplayRecording[] = [];
            const onFlushOnlyTransport = new ReplayTransport({
                onFlush : async ( payload ) =>
                {
                    flushedPayloads.push( payload );
                    throw new Error( 'async onFlush failure' );
                },
                onTransportError : ( err ) =>
                {
                    errors.push( err );
                }
            });
            const beaconThrowTransport = new ReplayTransport({
                endpoint         : 'https://ingest.example.com/v2/unload',
                onTransportError : ( err ) =>
                {
                    errors.push( err );
                }
            });
            activeTransport = beaconThrowTransport;
            const validCandidate = createDecodedFrame(
                [ createSnapshot( 0, [ createBox({ id : 1 }) ]) ],
                { mode : REPLAY_CAPTURE_MODE.RING_BUFFER }
            );
            const validEncoded = encodeReplayFrame( validCandidate );

            // Act
            const emptyResult = onFlushOnlyTransport.flushOnUnload(() => null );
            const emptyEventsResult = onFlushOnlyTransport.flushOnUnload(() => createDecodedFrame([]));
            const throwBuilderResult = onFlushOnlyTransport.flushOnUnload(() =>
            {
                throw new Error( 'builder exploded' );
            });
            const onFlushOnlyResult = onFlushOnlyTransport.flushOnUnload(() => validCandidate );
            const asyncSendResult = await onFlushOnlyTransport.sendChunk( validEncoded );
            const fallbackAfterThrow = beaconThrowTransport.flushOnUnload(() => validCandidate );
            const cooldownBlockedFlushNow = await beaconThrowTransport.flushNow(
                () => validEncoded,
                { bypassCooldown : false }
            );

            // Assert
            expect( emptyResult ).toBeNull();
            expect( emptyEventsResult ).toBeNull();
            expect( throwBuilderResult ).toBeNull();
            expect( onFlushOnlyResult ).not.toBeNull();
            expect( asyncSendResult ).toBe( false );
            expect( flushedPayloads ).toHaveLength( 2 );
            expect( fallbackAfterThrow ).not.toBeNull();
            expect( spies.fetchCalls ).toHaveLength( 1 );
            expect( spies.fetchCalls[ 0 ]?.keepalive ).toBe( true );
            expect( cooldownBlockedFlushNow ).toBe( false );
            expect( errors.length ).toBeGreaterThanOrEqual( 3 );
        });

        it( 'clears cooldown-deferred hasPendingHighPrioFlaw when flushOnUnload dispatches on unload', async () =>
        {
            // Arrange
            const spies = createTransportSpies();
            restoreSpies = spies.restore;
            let currentNow = 1000;
            const transport = new ReplayTransport({
                endpoint        : 'https://ingest.example.com/v2/clips',
                flushCooldownMs : 10000,
                now             : () => currentNow
            });
            activeTransport = transport;
            const liveClip = createEncodedFrame([
                createSnapshot( 0, [ createBox({ id : 1, text : 'initial-live-flush' }) ])
            ]);
            const cooldownFlawDecoded = createDecodedFrame(
                [
                    createSnapshot( 0, [ createBox({ id : 2, text : 'cooldown-deferred-flaw' }) ]),
                    {
                        type       : REPLAY_EVENT_TYPE.FLAW,
                        priority   : REPLAY_FLAW_PRIORITY.HIGH,
                        kind       : REPLAY_FLAW_KIND.REPEATED_NON_CLICKABLE,
                        timestamp  : 3000,
                        x          : 80,
                        y          : 90,
                        clickCount : 3,
                        targetId   : 2
                    }
                ],
                { mode : REPLAY_CAPTURE_MODE.RING_BUFFER }
            );

            // Act
            const initialFlushed = await transport.flushNow(() => liveClip );
            currentNow = 3000;
            const scheduledInCooldown = transport.scheduleHighPriorityClip(
                () => encodeReplayFrame( cooldownFlawDecoded )
            );
            const pendingBeforeUnload = transport.hasPendingHighPrioFlaw;
            currentNow = 3500;
            const flushedOnUnload = transport.flushOnUnload(() => cooldownFlawDecoded );

            // Assert
            expect( initialFlushed ).toBe( true );
            expect( spies.fetchCalls ).toHaveLength( 1 );
            expect( scheduledInCooldown ).toBe( false );
            expect( pendingBeforeUnload ).toBe( true );
            expect( flushedOnUnload ).not.toBeNull();
            expect( transport.hasPendingHighPrioFlaw ).toBe( false );
            expect( spies.beaconCalls ).toHaveLength( 1 );
            expect( spies.beaconCalls[ 0 ]?.bodyText ).toContain( 'cooldown-deferred-flaw' );
        });
    });

    describe( 'pre-onFlush trial-dictionary 60000-byte progressive unload shedding', () =>
    {
        it( 'sheds data:image/* & <svg>, retains transitive ext base styles, purges shed strings from s, excludes bgImage-stripped styleId from committed SessionDictionaryState, stamps tu: 1, and delivers post-shed frame to onFlush BEFORE sendBeacon', () =>
        {
            // Arrange
            const spies = createTransportSpies();
            restoreSpies = spies.restore;
            const callOrder: string[] = [];
            let onFlushFrame = null as ReplayRecording | null;
            let onFlushMeta  = null as ReplayFlushMeta | null;

            const origSendBeacon = navigator.sendBeacon.bind( navigator );
            Object.defineProperty( navigator, 'sendBeacon', {
                value : ( url: string | URL, data?: BodyInit | null ): boolean =>
                {
                    callOrder.push( 'sendBeacon' );

                    return origSendBeacon( url, data );
                },
                configurable : true,
                writable     : true
            });

            const sessionDict = createSessionDictionaryState();
            const decodeCtx   = createReplayDecodeContext();
            const chunk1Styles: Record<number, VisualStyleRecord> =
            {
                10 : { bg : 'rgb(255, 255, 255)', color : 'rgb(15, 23, 42)' }
            };
            const chunk1 = encodeReplayFrame(
                createDecodedFrame(
                    [ createSnapshot( 0, [ createBox({ id : 1, styleId : 10, text : 'Chunk 1 header' }) ]) ],
                    {
                        mode        : REPLAY_CAPTURE_MODE.CONTINUOUS,
                        sessionId   : 'sess-trial-shed',
                        frameNumber : 1,
                        styles      : chunk1Styles
                    }
                ),
                sessionDict
            );
            decodeReplayFrame( chunk1, decodeCtx );

            const inlineCanvasDataUrl = `data:image/png;base64,${ 'A'.repeat( 12000 ) }`;
            const inlineBgDataUrl     = `url("data:image/png;base64,${ 'B'.repeat( 10000 ) }")`;
            const hugeSvgMarkup       = `<svg viewBox="0 0 800 400"><path d="${ 'M1 1 L9 9 '.repeat( 1500 ) }"/></svg>`;
            const preFlawDraft        = `superseded-draft-${ 'Z'.repeat( 62000 ) }`;

            const canvasBox = createBox({
                id      : 20,
                tag     : 'canvas',
                w       : 640,
                h       : 360,
                styleId : 2,
                src     : inlineCanvasDataUrl
            });
            const svgBox = createBox({
                id      : 21,
                tag     : 'svg',
                w       : 800,
                h       : 400,
                styleId : 2,
                svg     : hugeSvgMarkup
            });
            const layoutSiblingA = createBox({
                id      : 22,
                w       : 120,
                h       : 48,
                styleId : 2,
                text    : 'Surviving CTA Button'
            });
            const inputBox = createBox({
                id      : 23,
                tag     : 'input',
                w       : 240,
                h       : 40,
                styleId : 2,
                value   : 'initial'
            });
            const transientToast = createBox({
                id      : 99,
                w       : 180,
                h       : 36,
                styleId : 3,
                text    : 'Transient Toast'
            });

            const unloadStyles: Record<number, VisualStyleRecord> =
            {
                1 : { bg : 'rgb(15, 23, 42)', color : 'rgb(248, 250, 252)', radius : '12px' },
                2 : { ext : 1, bgImage : inlineBgDataUrl, border : '1px solid rgb(51, 65, 85)' },
                3 : { bg : 'rgb(239, 68, 68)', color : 'rgb(255, 255, 255)' }
            };
            const unloadCandidate = createDecodedFrame(
                [
                    createSnapshot( 0, [ canvasBox, svgBox, layoutSiblingA, inputBox, transientToast ]),
                    {
                        type      : REPLAY_EVENT_TYPE.INPUT,
                        timestamp : 1000,
                        targetId  : 23,
                        value     : preFlawDraft
                    },
                    {
                        type      : REPLAY_EVENT_TYPE.INPUT,
                        timestamp : 2000,
                        targetId  : 23,
                        value     : 'final-input'
                    },
                    {
                        type      : REPLAY_EVENT_TYPE.PATCH,
                        timestamp : 3000,
                        upserts   : [],
                        moves     : [],
                        removals  : [ 99 ]
                    },
                    {
                        type       : REPLAY_EVENT_TYPE.FLAW,
                        priority   : REPLAY_FLAW_PRIORITY.HIGH,
                        kind       : REPLAY_FLAW_KIND.REPEATED_NON_CLICKABLE,
                        timestamp  : 12000,
                        x          : 100,
                        y          : 100,
                        clickCount : 3,
                        targetId   : 20
                    }
                ],
                {
                    mode        : REPLAY_CAPTURE_MODE.CONTINUOUS,
                    sessionId   : 'sess-trial-shed',
                    frameNumber : 2,
                    styles      : unloadStyles
                }
            );
            const rawCompactBytes = measureUtf8Bytes(
                JSON.stringify( encodeReplayFrame( unloadCandidate, createSessionDictionaryState()))
            );

            const transport = new ReplayTransport({
                endpoint : 'https://ingest.example.com/v2/unload',
                onFlush  : ( payload, meta ) =>
                {
                    callOrder.push( 'onFlush' );
                    onFlushFrame = payload;
                    onFlushMeta  = meta;
                }
            });
            activeTransport = transport;

            // Act
            const dispatched = transport.flushOnUnload(() => unloadCandidate, sessionDict );

            // Assert
            expect( rawCompactBytes ).toBeGreaterThan( 75000 );
            expect( dispatched ).not.toBeNull();
            expect( callOrder ).toEqual([ 'onFlush', 'sendBeacon' ]);
            expect( spies.beaconCalls ).toHaveLength( 1 );

            const beacon = spies.beaconCalls[ 0 ]!;
            expect( beacon.byteLength ).toBeLessThanOrEqual( DEFAULT_UNLOAD_BEACON_CAP_BYTES );
            expect( onFlushFrame ).toEqual( dispatched );
            expect( onFlushMeta?.wireBytes ).toBe( beacon.byteLength );
            expect( onFlushMeta?.isUnload ).toBe( true );
            expect( onFlushMeta?.encoding ).toBe( 'identity' );

            expect( canvasBox.src ).toBe( inlineCanvasDataUrl );
            expect( unloadCandidate.styles[ 2 ]?.bgImage ).toBe( inlineBgDataUrl );
            expect( unloadCandidate.truncatedUnload ).toBeUndefined();

            const wirePayload = JSON.parse( beacon.bodyText ) as ReplayRecording;
            expect( wirePayload.tu ).toBe( 1 );
            expect( wirePayload.s?.some(( str ) => str.includes( 'data:image/' ))).toBe( false );
            expect( wirePayload.s?.some(( str ) => str.includes( 'M1 1 L9 9' ))).toBe( false );
            expect( wirePayload.s?.some(( str ) => str.includes( 'superseded-draft-' ))).toBe( false );

            expect( sessionDict.emittedStyleIds.has( 10 )).toBe( true );
            expect( sessionDict.emittedStyleIds.has( 1 )).toBe( true );
            expect( sessionDict.emittedStyleIds.has( 2 )).toBe( false );
            expect( sessionDict.stringToId.has( inlineCanvasDataUrl )).toBe( false );
            expect( sessionDict.stringToId.has( inlineBgDataUrl )).toBe( false );
            expect( sessionDict.stringToId.has( hugeSvgMarkup )).toBe( false );

            const decodedUnload = decodeReplayFrame( wirePayload, decodeCtx );
            expect( decodedUnload.truncatedUnload ).toBe( true );
            expect( decodedUnload.styles[ 1 ]?.radius ).toBe( '12px' );
            expect( decodedUnload.styles[ 2 ]?.ext ).toBe( 1 );
            expect( decodedUnload.styles[ 2 ]?.bgImage ).toBeUndefined();
            expect( decodedUnload.styles[ 3 ]).toBeUndefined();

            const wireSnap = decodedUnload.events[ 0 ] as ReplaySnapshotEvent;
            expect( wireSnap.boxes.find(( b ) => b.id === 20 )?.src ).toBeUndefined();
            expect( wireSnap.boxes.find(( b ) => b.id === 20 )?.placeholderLabel ).toBe( 'canvas 640×360' );
            expect( wireSnap.boxes.find(( b ) => b.id === 21 )?.svg ).toBeUndefined();
            expect( wireSnap.boxes.find(( b ) => b.id === 21 )?.placeholderLabel ).toBe( 'svg 800×400' );
            expect( wireSnap.boxes.find(( b ) => b.id === 22 )?.text ).toBe( 'Surviving CTA Button' );
            expect( wireSnap.boxes.find(( b ) => b.id === 23 )?.value ).toBe( 'final-input' );
        });

        it( 'Step 2: sheds oversized inline <svg> bodies (> 512 bytes) to sized placeholders while keeping small icons intact and purging shed markup from s', () =>
        {
            // Arrange
            const smallIconSvg = '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>';
            const hugeIllustrationSvg = `<svg viewBox="0 0 800 400"><path d="${ 'M10 10 L20 20 '.repeat( 5000 ) }"/></svg>`;
            const candidate = createDecodedFrame([
                createSnapshot( 0, [
                    createBox({ id : 1, tag : 'svg', w : 16, h : 16, svg : smallIconSvg }),
                    createBox({ id : 2, tag : 'svg', w : 800, h : 400, svg : hugeIllustrationSvg })
                ])
            ]);

            // Act
            const result = shedDecodedFrameForUnload( candidate, DEFAULT_UNLOAD_BEACON_CAP_BYTES, 5000 );
            const decoded = decodeReplayFrame( result.frame );
            const snap = decoded.events[ 0 ] as ReplaySnapshotEvent;

            // Assert
            expect( result.byteLength ).toBeLessThanOrEqual( DEFAULT_UNLOAD_BEACON_CAP_BYTES );
            expect( result.frame.tu ).toBe( 1 );
            expect( result.frame.s ).not.toContain( hugeIllustrationSvg );
            expect( decoded.truncatedUnload ).toBe( true );
            expect( snap.boxes[ 0 ]?.svg ).toBe( smallIconSvg );
            expect( snap.boxes[ 1 ]?.svg ).toBeUndefined();
            expect( snap.boxes[ 1 ]?.placeholderLabel ).toBe( 'svg 800×400' );
        });

        it( 'Step 3: folds pre-flaw ring-buffer history earlier than [firstHighPrioTs - 5000ms] into the anchor snapshot, rebases timestamps, and purges evicted draft strings from s', () =>
        {
            // Arrange
            const preFlawEvents: ReplayEvent[] =
            [
                createSnapshot( 0, [
                    createBox({ id : 1, tag : 'input', value : 'initial', styleId : 1 }),
                    createBox({ id : 2, tag : 'div', text : 'Transient Toast', styleId : 2 })
                ])
            ];

            for( let i = 1; i <= 450; i++ )
            {
                preFlawEvents.push({
                    type      : REPLAY_EVENT_TYPE.INPUT,
                    timestamp : i * 40,
                    targetId  : 1,
                    value     : `typed-draft-${ i }-${ 'x'.repeat( 135 ) }`
                });
            }

            preFlawEvents.push({
                type      : REPLAY_EVENT_TYPE.PATCH,
                timestamp : 19000,
                upserts   : [],
                moves     : [],
                removals  : [ 2 ]
            });
            preFlawEvents.push({
                type      : REPLAY_EVENT_TYPE.SCROLL,
                timestamp : 19500,
                scrollX   : 0,
                scrollY   : 320
            });
            preFlawEvents.push({
                type      : REPLAY_EVENT_TYPE.CLICK,
                timestamp : 22000,
                x         : 150,
                y         : 200,
                targetId  : 1,
                selector  : 'input#box-1'
            });
            preFlawEvents.push({
                type      : REPLAY_EVENT_TYPE.ERROR,
                timestamp : 25000,
                source    : 'onerror',
                message   : 'TypeError: Checkout validation crashed'
            });

            const stylesMap: Record<number, VisualStyleRecord> =
            {
                1 : { bg : 'rgb(255, 255, 255)', color : 'rgb(15, 23, 42)' },
                2 : { bg : 'rgb(239, 68, 68)', color : 'rgb(255, 255, 255)' }
            };
            const candidate = createDecodedFrame( preFlawEvents, {
                mode            : REPLAY_CAPTURE_MODE.RING_BUFFER,
                sessionOffsetMs : 10000,
                styles          : stylesMap
            });
            const rawBytes = measureUtf8Bytes( JSON.stringify( encodeReplayFrame( candidate )));

            // Act
            const shedFrame = shedPayloadForUnload( candidate, DEFAULT_UNLOAD_BEACON_CAP_BYTES, 5000 );
            const shedBytes = measureUtf8Bytes( JSON.stringify( shedFrame ));
            const decoded = decodeReplayFrame( shedFrame );
            const anchor = decoded.events[ 0 ] as ReplaySnapshotEvent;
            const clickAfterCutoff = decoded.events.find(( ev ) => ev.type === REPLAY_EVENT_TYPE.CLICK );
            const errorEvt = decoded.events.find(( ev ) => ev.type === REPLAY_EVENT_TYPE.ERROR );

            // Assert
            expect( rawBytes ).toBeGreaterThan( DEFAULT_UNLOAD_BEACON_CAP_BYTES );
            expect( shedBytes ).toBeLessThanOrEqual( DEFAULT_UNLOAD_BEACON_CAP_BYTES );
            expect( shedFrame.s?.some(( str ) => str.startsWith( 'typed-draft-1-' ))).toBe( false );
            expect( decoded.truncatedUnload ).toBe( true );
            expect( decoded.sessionOffsetMs ).toBe( 30000 );
            expect( anchor.timestamp ).toBe( 0 );
            expect( anchor.scrollY ).toBe( 320 );
            expect( anchor.boxes.find(( b ) => b.id === 1 )?.value ).toContain( 'typed-draft-450-' );
            expect( anchor.boxes.find(( b ) => b.id === 2 )).toBeUndefined();
            expect( decoded.styles[ 2 ]).toBeUndefined();
            expect( clickAfterCutoff?.timestamp ).toBe( 2000 );
            expect( errorEvt?.timestamp ).toBe( 5000 );
        });

        it( 'Step 4 (v3): drops pointer churn, strips optional selector tails on CLICK/INPUT/FLAW events, strips hoverStyleId + HOVER events (pruning hover-only sy), and trims lowest-area boxes without over-evicting siblings', () =>
        {
            // Arrange
            const clickSelector = `button.checkout-cta-${ 'C'.repeat( 600 ) }`;
            const inputSelector = `input.billing-email-${ 'I'.repeat( 600 ) }`;
            const flawSelector  = `span.pricing-badge-${ 'F'.repeat( 600 ) }`;
            const hoverOnlyBg   = `linear-gradient(135deg, rgb(37, 99, 235), rgb(29, 78, 216)) /* ${ 'H'.repeat( 900 ) } */`;

            const styles: Record<number, VisualStyleRecord> =
            {
                1 : { bg : 'rgb(255, 255, 255)', color : 'rgb(15, 23, 42)' },
                2 : { ext : 1, bgImage : hoverOnlyBg, shadow : '0 10px 25px rgba(37,99,235,0.4)' },
                3 : { bg : 'rgb(241, 245, 249)', color : 'rgb(71, 85, 105)' }
            };

            const events: ReplayEvent[] =
            [
                createSnapshot( 0, [
                    createBox({ id : 1, w : 500, h : 400, styleId : 1, hoverStyleId : 2, text : 'Hero Container' }),
                    createBox({ id : 2, w : 8, h : 8, styleId : 1, text : 'Tiny Pixel A'.repeat( 45 ) }),
                    createBox({ id : 3, w : 20, h : 20, styleId : 1, text : 'Medium Sibling Box' })
                ])
            ];

            for( let i = 1; i <= 80; i++ )
            {
                events.push({
                    type      : REPLAY_EVENT_TYPE.POINTER,
                    timestamp : i * 10,
                    x         : i * 4,
                    y         : i * 3
                });
            }

            events.push({
                type       : REPLAY_EVENT_TYPE.HOVER,
                timestamp  : 900,
                targetId   : 1,
                hoveredIds : [ 1 ]
            });
            events.push({
                type      : REPLAY_EVENT_TYPE.CLICK,
                timestamp : 1100,
                x         : 120,
                y         : 80,
                targetId  : 1,
                selector  : clickSelector
            });
            events.push({
                type      : REPLAY_EVENT_TYPE.INPUT,
                timestamp : 1300,
                targetId  : 1,
                value     : 'user@example.com',
                checked   : true,
                selector  : inputSelector
            });
            events.push({
                type      : REPLAY_EVENT_TYPE.PATCH,
                timestamp : 1500,
                upserts   : [
                    createBox({ id : 3, w : 20, h : 20, styleId : 1, hoverStyleId : 3, text : 'Medium Sibling Box' })
                ],
                moves    : [],
                removals : []
            });
            events.push({
                type       : REPLAY_EVENT_TYPE.FLAW,
                priority   : REPLAY_FLAW_PRIORITY.HIGH,
                kind       : REPLAY_FLAW_KIND.REPEATED_NON_CLICKABLE,
                timestamp  : 1800,
                x          : 200,
                y          : 150,
                clickCount : 3,
                targetId   : 1,
                selector   : flawSelector
            });

            const candidate = createDecodedFrame( events, { styles : styles });

            // Act
            const selectorShed = shedDecodedFrameForUnload( candidate, 2600, 5000 );
            const hoverShed    = shedDecodedFrameForUnload( candidate, 1400, 5000 );
            const tightCapShed = shedDecodedFrameForUnload( candidate, 620, 5000 );

            const selectorDecoded = decodeReplayFrame( selectorShed.frame );
            const hoverDecoded    = decodeReplayFrame( hoverShed.frame );
            const tightDecoded    = decodeReplayFrame( tightCapShed.frame );
            const tightSnap       = tightDecoded.events[ 0 ] as ReplaySnapshotEvent;

            // Assert
            expect( selectorShed.byteLength ).toBeLessThanOrEqual( 2600 );
            expect( selectorDecoded.events.some(( ev ) => ev.type === REPLAY_EVENT_TYPE.POINTER )).toBe( false );
            expect( selectorShed.frame.s?.some(( str ) => str.includes( 'checkout-cta-' ))).toBe( false );
            expect( selectorShed.frame.s?.some(( str ) => str.includes( 'billing-email-' ))).toBe( false );
            expect( selectorShed.frame.s?.some(( str ) => str.includes( 'pricing-badge-' ))).toBe( false );

            const clickAfterSelectorShed = selectorDecoded.events.find(
                ( ev ): ev is ReplayClickEvent => ev.type === REPLAY_EVENT_TYPE.CLICK
            );
            const inputAfterSelectorShed = selectorDecoded.events.find(
                ( ev ): ev is ReplayInputEvent => ev.type === REPLAY_EVENT_TYPE.INPUT
            );
            const flawAfterSelectorShed = selectorDecoded.events.find(
                ( ev ): ev is ReplayFlawEvent => ev.type === REPLAY_EVENT_TYPE.FLAW
            );
            expect( clickAfterSelectorShed?.targetId ).toBe( 1 );
            expect( clickAfterSelectorShed?.selector ).toBeUndefined();
            expect( inputAfterSelectorShed?.value ).toBe( 'user@example.com' );
            expect( inputAfterSelectorShed?.checked ).toBe( true );
            expect( inputAfterSelectorShed?.selector ).toBeUndefined();
            expect( flawAfterSelectorShed?.targetId ).toBe( 1 );
            expect( flawAfterSelectorShed?.selector ).toBeUndefined();
            expect( selectorDecoded.events.some(( ev ) => ev.type === REPLAY_EVENT_TYPE.HOVER )).toBe( true );
            expect( selectorDecoded.styles[ 2 ]).toBeDefined();

            expect( hoverShed.byteLength ).toBeLessThanOrEqual( 1400 );
            expect( hoverDecoded.events.some(( ev ) => ev.type === REPLAY_EVENT_TYPE.HOVER )).toBe( false );
            expect( hoverDecoded.styles[ 1 ]).toBeDefined();
            expect( hoverDecoded.styles[ 2 ]).toBeUndefined();
            expect( hoverDecoded.styles[ 3 ]).toBeUndefined();
            expect( hoverShed.frame.s?.some(( str ) => str.includes( 'linear-gradient' ))).toBe( false );
            const hoverSnap = hoverDecoded.events[ 0 ] as ReplaySnapshotEvent;
            expect( hoverSnap.boxes[ 0 ]?.hoverStyleId ).toBeUndefined();

            expect( tightCapShed.byteLength ).toBeLessThanOrEqual( 620 );
            expect( tightSnap.boxes.some(( b ) => b.id === 2 )).toBe( false );
            expect( tightSnap.boxes.some(( b ) => b.id === 3 )).toBe( true );
            expect( tightSnap.boxes.some(( b ) => b.id === 1 )).toBe( true );
        });

        it( 'Step 4d (v3): drops older ANIMATION and PATCH events BEFORE earlier discrete interaction events (CLICK, INPUT, SCROLL, RESIZE, low-prio FLAW), and drops older discrete events only when still over capBytes', () =>
        {
            // Arrange
            const events: ReplayEvent[] =
            [
                createSnapshot( 0, [
                    createBox({ id : 1, w : 400, h : 300, text : 'Primary Checkout Container' })
                ]),
                {
                    type      : REPLAY_EVENT_TYPE.CLICK,
                    timestamp : 100,
                    x         : 80,
                    y         : 90,
                    targetId  : 1
                },
                {
                    type      : REPLAY_EVENT_TYPE.INPUT,
                    timestamp : 200,
                    targetId  : 1,
                    value     : `DiscreteInputValue-${ 'V'.repeat( 320 ) }`,
                    selector  : 'input.shared-or-shed-label'
                },
                {
                    type      : REPLAY_EVENT_TYPE.SCROLL,
                    timestamp : 300,
                    scrollX   : 0,
                    scrollY   : 240
                },
                {
                    type      : REPLAY_EVENT_TYPE.RESIZE,
                    timestamp : 400,
                    viewportW : 1024,
                    viewportH : 768
                },
                {
                    type       : REPLAY_EVENT_TYPE.FLAW,
                    priority   : REPLAY_FLAW_PRIORITY.LOW,
                    kind       : REPLAY_FLAW_KIND.DEAD_CONTROL,
                    timestamp  : 500,
                    x          : 80,
                    y          : 90,
                    clickCount : 1,
                    targetId   : 1
                },
                {
                    type          : REPLAY_EVENT_TYPE.ANIMATION,
                    targetId      : 1,
                    timestamp     : 700,
                    duration      : 2400,
                    periodMs      : 800,
                    phaseOffsetMs : 200,
                    alternate     : true,
                    easing        : 'linear',
                    keyframes     : [
                        { offset : 0, transform : `rotate(0deg) translate3d(0px, 0px, 0px) /* ${ 'A'.repeat( 900 ) } */` },
                        { offset : 1, transform : `rotate(360deg) translate3d(0px, 0px, 0px) /* ${ 'B'.repeat( 900 ) } */` }
                    ]
                },
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 900,
                    upserts   : [
                        createBox({ id : 2, w : 100, h : 40, text : `OldPatchPayload-${ 'P'.repeat( 1200 ) }` })
                    ],
                    moves    : [],
                    removals : []
                },
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 1800,
                    upserts   : [
                        createBox({ id : 3, w : 100, h : 40, text : `NewerPatchPayload-${ 'N'.repeat( 700 ) }` })
                    ],
                    moves    : [],
                    removals : []
                },
                {
                    type      : REPLAY_EVENT_TYPE.ERROR,
                    timestamp : 2200,
                    source    : 'onerror',
                    message   : 'Payment submission failed'
                }
            ];
            const candidate = createDecodedFrame( events );

            // Act
            const motionFirstShed = shedDecodedFrameForUnload( candidate, 2100, 5000 );
            const discreteShed    = shedDecodedFrameForUnload( candidate, 680, 5000 );

            const motionFirstDecoded = decodeReplayFrame( motionFirstShed.frame );
            const discreteDecoded    = decodeReplayFrame( discreteShed.frame );

            // Assert
            expect( motionFirstShed.byteLength ).toBeLessThanOrEqual( 2100 );
            expect( motionFirstDecoded.events.some(( ev ) => ev.type === REPLAY_EVENT_TYPE.ANIMATION )).toBe( false );
            const survivingPatches = motionFirstDecoded.events.filter(
                ( ev ): ev is ReplayPatchEvent => ev.type === REPLAY_EVENT_TYPE.PATCH
            );
            expect( survivingPatches ).toHaveLength( 1 );
            expect( survivingPatches[ 0 ]?.timestamp ).toBe( 1800 );
            expect( motionFirstDecoded.events.some(( ev ) => ev.type === REPLAY_EVENT_TYPE.CLICK )).toBe( true );
            expect( motionFirstDecoded.events.some(( ev ) => ev.type === REPLAY_EVENT_TYPE.INPUT )).toBe( true );
            expect( motionFirstDecoded.events.some(( ev ) => ev.type === REPLAY_EVENT_TYPE.SCROLL )).toBe( true );
            expect( motionFirstDecoded.events.some(( ev ) => ev.type === REPLAY_EVENT_TYPE.RESIZE )).toBe( true );
            expect(
                motionFirstDecoded.events.some(
                    ( ev ) => ev.type === REPLAY_EVENT_TYPE.FLAW && ev.priority === REPLAY_FLAW_PRIORITY.LOW
                )
            ).toBe( true );
            expect( motionFirstDecoded.events.some(( ev ) => ev.type === REPLAY_EVENT_TYPE.ERROR )).toBe( true );

            expect( discreteShed.byteLength ).toBeLessThanOrEqual( 680 );
            expect( discreteDecoded.events[ 0 ]?.type ).toBe( REPLAY_EVENT_TYPE.SNAPSHOT );
            expect( discreteDecoded.events.some(( ev ) => ev.type === REPLAY_EVENT_TYPE.PATCH )).toBe( false );
            expect( discreteDecoded.events.some(( ev ) => ev.type === REPLAY_EVENT_TYPE.INPUT )).toBe( false );
            expect( discreteDecoded.events.some(( ev ) => ev.type === REPLAY_EVENT_TYPE.ERROR )).toBe( true );
        });

        it( 'slices both trajectory and cyclic loop animations crossing the Step 3 pre-roll cutoff and drops intermediate non-high-prio events under extreme caps', () =>
        {
            // Arrange
            const patchUpserts: VisualBox[] =
            [
                createBox({
                    id  : 2,
                    tag : 'img',
                    w   : 40,
                    h   : 40,
                    src : `data:image/png;base64,${ 'D'.repeat( 2000 ) }`
                }),
                createBox({
                    id  : 3,
                    tag : 'svg',
                    w   : 60,
                    h   : 60,
                    svg : `<svg>${ 'E'.repeat( 800 ) }</svg>`
                })
            ];
            const animKeyframes =
            [
                { offset : 0, opacity : '1', x : 10 },
                { offset : 1, opacity : '0.2', x : 210 }
            ];
            const loopKeyframes =
            [
                { offset : 0, transform : 'rotate(0deg)' },
                { offset : 1, transform : 'rotate(360deg)' }
            ];
            const events: ReplayEvent[] =
            [
                createSnapshot( 0, [
                    createBox({ id : 1, w : 300, h : 200 }),
                    createBox({ id : 2, w : 20, h : 20 })
                ]),
                {
                    type      : REPLAY_EVENT_TYPE.INPUT,
                    timestamp : 3000,
                    targetId  : 1,
                    value     : 'X'.repeat( 3200 )
                },
                {
                    type      : REPLAY_EVENT_TYPE.INPUT,
                    timestamp : 5000,
                    targetId  : 1,
                    value     : 'short'
                },
                {
                    type      : REPLAY_EVENT_TYPE.ANIMATION,
                    targetId  : 1,
                    timestamp : 8000,
                    duration  : 6000,
                    easing    : 'linear',
                    keyframes : animKeyframes
                },
                {
                    type          : REPLAY_EVENT_TYPE.ANIMATION,
                    targetId      : 2,
                    timestamp     : 8700,
                    duration      : 4000,
                    periodMs      : 800,
                    phaseOffsetMs : 100,
                    easing        : 'linear',
                    keyframes     : loopKeyframes
                },
                {
                    type       : REPLAY_EVENT_TYPE.HOVER,
                    timestamp  : 11000,
                    targetId   : 1,
                    hoveredIds : [ 1 ]
                },
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 12000,
                    upserts   : patchUpserts,
                    moves     : [],
                    removals  : [],
                    hiddenIds : [ 2 ],
                    shownIds  : [ 1 ]
                },
                {
                    type      : REPLAY_EVENT_TYPE.ERROR,
                    timestamp : 15000,
                    source    : 'manual',
                    message   : 'Critical checkout failure',
                    meta      : { step : 'payment' }
                }
            ];
            const candidate = createDecodedFrame( events );

            // Act
            const unchangedUnderLargeCap = shedDecodedFrameForUnload( candidate, 200000, 5000 );
            const step3Sliced = shedDecodedFrameForUnload( candidate, 2600, 5000 );
            const extremeShed = shedDecodedFrameForUnload( candidate, 450, 5000 );

            const step3Decoded = decodeReplayFrame( step3Sliced.frame );
            const extremeDecoded = decodeReplayFrame( extremeShed.frame );

            // Assert
            expect( unchangedUnderLargeCap.frame.tu ).toBeUndefined();
            expect( step3Sliced.byteLength ).toBeLessThanOrEqual( 2600 );
            const slicedAnims = step3Decoded.events.filter(
                ( ev ): ev is ReplayAnimationEvent => ev.type === REPLAY_EVENT_TYPE.ANIMATION
            );
            expect( slicedAnims ).toHaveLength( 2 );
            expect( slicedAnims[ 0 ]?.timestamp ).toBe( 0 );
            expect( slicedAnims[ 0 ]?.duration ).toBe( 4000 );
            expect( slicedAnims[ 1 ]?.timestamp ).toBe( 0 );
            expect( slicedAnims[ 1 ]?.duration ).toBe( 2700 );
            expect( slicedAnims[ 1 ]?.periodMs ).toBe( 800 );
            expect( slicedAnims[ 1 ]?.phaseOffsetMs ).toBe( 600 );

            expect( extremeShed.byteLength ).toBeLessThanOrEqual( 450 );
            expect( extremeDecoded.events[ 0 ]?.type ).toBe( REPLAY_EVENT_TYPE.SNAPSHOT );
            expect( extremeDecoded.events.some(( ev ) => ev.type === REPLAY_EVENT_TYPE.ERROR )).toBe( true );
        });

        it( 'preserves delta-only continuous chunk events without injecting a 0x0 leading snapshot during pre-flaw trimming', () =>
        {
            // Arrange
            const patchTimestamps = [ 500, 1500, 4500, 7000 ];
            const deltaEvents: ReplayEvent[] = [];

            for( let i = 0; i < patchTimestamps.length; i++ )
            {
                const ts = patchTimestamps[ i ]!;
                const upserts: VisualBox[] =
                [
                    createBox({
                        id   : i + 1,
                        text : `delta-patch-${ ts }-${ 'P'.repeat( 13500 ) }`
                    })
                ];
                const patch: ReplayPatchEvent =
                {
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : ts,
                    upserts   : upserts,
                    moves     : [],
                    removals  : []
                };
                deltaEvents.push( patch );
            }

            for( let i = 1; i <= 950; i++ )
            {
                deltaEvents.push({
                    type      : REPLAY_EVENT_TYPE.POINTER,
                    timestamp : i * 8,
                    x         : 100 + ( i % 400 ),
                    y         : 80 + ( i % 300 )
                });
            }

            deltaEvents.push({
                type      : REPLAY_EVENT_TYPE.ERROR,
                timestamp : 8000,
                source    : 'onerror',
                message   : 'Uncaught delta-chunk error at t=8000'
            });

            const candidate = createDecodedFrame( deltaEvents, {
                mode            : REPLAY_CAPTURE_MODE.CONTINUOUS,
                frameNumber     : 1,
                sessionOffsetMs : 30000
            });
            const rawBytes = measureUtf8Bytes( JSON.stringify( encodeReplayFrame( candidate )));

            // Act
            const result = shedDecodedFrameForUnload( candidate, DEFAULT_UNLOAD_BEACON_CAP_BYTES, 5000 );
            const decoded = decodeReplayFrame( result.frame );
            const survivingPatches = decoded.events.filter(
                ( ev ): ev is ReplayPatchEvent => ev.type === REPLAY_EVENT_TYPE.PATCH
            );
            const survivingError = decoded.events.find(
                ( ev ): ev is ReplayErrorEvent => ev.type === REPLAY_EVENT_TYPE.ERROR
            );

            // Assert
            expect( rawBytes ).toBeGreaterThan( DEFAULT_UNLOAD_BEACON_CAP_BYTES );
            expect( result.byteLength ).toBeLessThanOrEqual( DEFAULT_UNLOAD_BEACON_CAP_BYTES );
            expect( decoded.events[ 0 ]?.type ).toBe( REPLAY_EVENT_TYPE.PATCH );
            expect( decoded.events.some(( ev ) => ev.type === REPLAY_EVENT_TYPE.SNAPSHOT )).toBe( false );
            expect( survivingPatches.map(( p ) => p.timestamp )).toEqual( patchTimestamps );
            expect( survivingError?.timestamp ).toBe( 8000 );
            expect( decoded.sessionOffsetMs ).toBe( 30000 );
        });

        it( 'sheds a 60-event large-stack error storm past 70000 bytes down to <= 60000 UTF-8 bytes while preserving the first and last errors', () =>
        {
            // Arrange
            const events: ReplayEvent[] =
            [
                createSnapshot( 0, [
                    createBox({ id : 1, w : 400, h : 300, text : 'P'.repeat( 43000 ) })
                ]),
                {
                    type       : REPLAY_EVENT_TYPE.FLAW,
                    priority   : REPLAY_FLAW_PRIORITY.HIGH,
                    kind       : REPLAY_FLAW_KIND.REPEATED_NON_CLICKABLE,
                    timestamp  : 100,
                    x          : 120,
                    y          : 100,
                    clickCount : 3,
                    targetId   : 1
                }
            ];

            for( let i = 0; i < 60; i++ )
            {
                const label = i === 0
                    ? 'Error #0 (initial root cause)'
                    : ( i === 59 ? 'Error #59 (terminal crash)' : ( i % 2 === 0 ? 'Duplicate cascade error' : `Error #${ i } (storm cascade)` ));
                const uniqueStack = `Error #${ i }\n${ '    at executeStormFrame (https://app.example/bundle.js:142:19)\n'.repeat( 25 ) }`;
                events.push({
                    type      : REPLAY_EVENT_TYPE.ERROR,
                    timestamp : 200 + i * 25,
                    source    : 'onerror',
                    message   : label,
                    stack     : uniqueStack
                });
            }

            const candidate = createDecodedFrame( events );
            const rawBytes = measureUtf8Bytes( JSON.stringify( encodeReplayFrame( candidate )));

            // Act
            const result = shedDecodedFrameForUnload( candidate, 60000, 5000 );
            const decoded = decodeReplayFrame( result.frame );
            const survivingErrors = decoded.events.filter(
                ( ev ): ev is ReplayErrorEvent => ev.type === REPLAY_EVENT_TYPE.ERROR
            );

            // Assert
            expect( rawBytes ).toBeGreaterThan( 70000 );
            expect( result.byteLength ).toBeLessThanOrEqual( 60000 );
            expect( survivingErrors.length ).toBeGreaterThanOrEqual( 2 );
            expect( survivingErrors.length ).toBeLessThan( 60 );
            expect( survivingErrors[ 0 ]?.message ).toBe( 'Error #0 (initial root cause)' );
            expect( survivingErrors[ survivingErrors.length - 1 ]?.message ).toBe( 'Error #59 (terminal crash)' );
            expect( survivingErrors[ 0 ]?.stack?.length ).toBeLessThanOrEqual( 300 );
            expect( survivingErrors[ survivingErrors.length - 1 ]?.stack?.length ).toBeLessThanOrEqual( 300 );
        });

        it( 'protects high-priority flaw target ancestors from eviction and rebases surviving child coordinates when an unprotected parent container is shed', () =>
        {
            // Arrange
            const unprotectedParent = createBox({
                id   : 10,
                x    : 100,
                y    : 200,
                w    : 10,
                h    : 10,
                text : 'U'.repeat( 12000 )
            });
            const survivingChild = createBox({
                id       : 11,
                parentId : 10,
                x        : 15,
                y        : 25,
                w        : 500,
                h        : 400,
                text     : 'L'.repeat( 50000 )
            });
            const flawAncestor = createBox({
                id : 20,
                x  : 50,
                y  : 60,
                w  : 5,
                h  : 5
            });
            const flawTarget = createBox({
                id       : 21,
                parentId : 20,
                x        : 4,
                y        : 6,
                w        : 80,
                h        : 30
            });
            const candidate = createDecodedFrame([
                createSnapshot( 0, [
                    unprotectedParent,
                    survivingChild,
                    flawAncestor,
                    flawTarget
                ]),
                {
                    type       : REPLAY_EVENT_TYPE.FLAW,
                    priority   : REPLAY_FLAW_PRIORITY.HIGH,
                    kind       : REPLAY_FLAW_KIND.REPEATED_NON_CLICKABLE,
                    timestamp  : 1200,
                    x          : 54,
                    y          : 66,
                    clickCount : 3,
                    targetId   : 21
                }
            ]);
            const rawBytes = measureUtf8Bytes( JSON.stringify( encodeReplayFrame( candidate )));

            // Act
            const result = shedDecodedFrameForUnload( candidate, DEFAULT_UNLOAD_BEACON_CAP_BYTES, 5000 );
            const decoded = decodeReplayFrame( result.frame );
            const snap = decoded.events[ 0 ] as ReplaySnapshotEvent;
            const shedParent = snap.boxes.find(( b ) => b.id === 10 );
            const rebasedChild = snap.boxes.find(( b ) => b.id === 11 );
            const protectedAncestor = snap.boxes.find(( b ) => b.id === 20 );
            const protectedTarget = snap.boxes.find(( b ) => b.id === 21 );

            // Assert
            expect( rawBytes ).toBeGreaterThan( DEFAULT_UNLOAD_BEACON_CAP_BYTES );
            expect( result.byteLength ).toBeLessThanOrEqual( DEFAULT_UNLOAD_BEACON_CAP_BYTES );
            expect( shedParent ).toBeUndefined();
            expect( rebasedChild ).toBeDefined();
            expect( rebasedChild?.x ).toBe( 115 );
            expect( rebasedChild?.y ).toBe( 225 );
            expect( rebasedChild?.parentId ).toBeUndefined();
            expect( protectedAncestor ).toBeDefined();
            expect( protectedTarget?.parentId ).toBe( 20 );
        });

        it( 'commits SessionDictionaryState when flushOnUnload delivers an irreducible frame exceeding unloadBeaconCapBytes so subsequent delta chunks advance sb without overwriting string ID 0', async () =>
        {
            // Arrange
            const spies = createTransportSpies({ beaconResult : false });
            restoreSpies = spies.restore;
            const sessionDict = createSessionDictionaryState();
            const flushedFrames: ReplayRecording[] = [];
            const transport = new ReplayTransport({
                endpoint             : 'https://ingest.example.com/v2/unload',
                unloadBeaconCapBytes : DEFAULT_UNLOAD_BEACON_CAP_BYTES,
                onFlush              : ( payload ) =>
                {
                    flushedFrames.push( payload );
                }
            });
            activeTransport = transport;

            const irreducibleErrorMsg = `Irreducible61KBError:${ 'E'.repeat( 60800 ) }`;
            const unloadCandidate = createDecodedFrame(
                [
                    createSnapshot( 0, [
                        createBox({
                            id          : 1,
                            tag         : 'button',
                            placeholder : 'button#checkout-submit',
                            text        : 'Place Order Now'
                        })
                    ]),
                    {
                        type      : REPLAY_EVENT_TYPE.ERROR,
                        timestamp : 400,
                        source    : 'onerror',
                        message   : irreducibleErrorMsg
                    }
                ],
                {
                    mode        : REPLAY_CAPTURE_MODE.CONTINUOUS,
                    sessionId   : 'sess-over-cap-unload',
                    frameNumber : 1
                }
            );

            const postReturnDeltaCandidate = createDecodedFrame(
                [
                    {
                        type      : REPLAY_EVENT_TYPE.PATCH,
                        timestamp : 900,
                        upserts   : [
                            createBox({
                                id          : 1,
                                tag         : 'button',
                                placeholder : 'button#checkout-submit',
                                text        : 'Retry After Tab Return'
                            })
                        ],
                        moves    : [],
                        removals : []
                    }
                ],
                {
                    mode        : REPLAY_CAPTURE_MODE.CONTINUOUS,
                    sessionId   : 'sess-over-cap-unload',
                    frameNumber : 2
                }
            );

            // Act
            const fn1UnloadFrame = transport.flushOnUnload(() => unloadCandidate, sessionDict );
            expect( sessionDict.nextStringId ).toBe( 0 );
            await vi.waitFor(() =>
            {
                expect( sessionDict.nextStringId ).toBe( fn1UnloadFrame!.s!.length );
            });
            const fn2DeltaFrame  = encodeReplayFrame( postReturnDeltaCandidate, sessionDict );

            // Assert
            expect( fn1UnloadFrame ).not.toBeNull();
            expect( spies.fetchCalls ).toHaveLength( 1 );
            expect( spies.fetchCalls[ 0 ]?.keepalive ).toBe( true );
            expect( flushedFrames ).toHaveLength( 1 );

            const fn1Bytes = measureUtf8Bytes( JSON.stringify( fn1UnloadFrame ));
            expect( fn1Bytes ).toBeGreaterThan( DEFAULT_UNLOAD_BEACON_CAP_BYTES );
            expect( fn1UnloadFrame!.s?.length ).toBeGreaterThan( 0 );
            expect( sessionDict.nextStringId ).toBe( fn1UnloadFrame!.s!.length + ( fn2DeltaFrame.s?.length ?? 0 ));
            expect( fn2DeltaFrame.sb ).toBe( fn1UnloadFrame!.s!.length );

            const decodeCtx  = createReplayDecodeContext();
            const stringZero = fn1UnloadFrame!.s![ 0 ];
            const decodedFn1 = decodeReplayFrame( fn1UnloadFrame!, decodeCtx );
            const decodedFn2 = decodeReplayFrame( fn2DeltaFrame, decodeCtx );
            const fn2Patch   = decodedFn2.events[ 0 ] as ReplayPatchEvent;

            expect( decodeCtx.strings[ 0 ]).toBe( stringZero );
            expect( decodedFn1.events.some(( ev ) => ev.type === REPLAY_EVENT_TYPE.ERROR )).toBe( true );
            expect( fn2Patch.upserts[ 0 ]?.placeholder ).toBe( 'button#checkout-submit' );
            expect( fn2Patch.upserts[ 0 ]?.text ).toBe( 'Retry After Tab Return' );
        });

        it( 'attaches priority: low on fetch requests and treats unload dispatch as unaccepted when sendBeacon/fetch fails despite onFlush succeeding', async () =>
        {
            // Arrange
            const spies  = createTransportSpies({ beaconResult : false });
            restoreSpies = spies.restore;
            vi.spyOn( globalThis, 'fetch' ).mockImplementation(() =>
            {
                throw new Error( 'unload network blocked' );
            });

            let onFlushCount = 0;
            const transport = new ReplayTransport({
                endpoint : 'https://ingest.example.com/v2/clips',
                onFlush  : () =>
                {
                    onFlushCount++;
                }
            });
            activeTransport = transport;
            const candidate = createDecodedFrame([ createSnapshot( 0, [ createBox({ id : 1 }) ]) ], {
                mode        : REPLAY_CAPTURE_MODE.CONTINUOUS,
                sessionId   : 'sess-partial-unload',
                frameNumber : 1
            });
            const sessionDict = createSessionDictionaryState();

            // Act
            const unloadResult = transport.flushOnUnload(() => candidate, sessionDict );
            vi.restoreAllMocks();
            spies.restore();
            let seenPriority = '';
            vi.spyOn( globalThis, 'fetch' ).mockImplementation( async ( _url, init ) =>
            {
                seenPriority = ( init as ( RequestInit & { priority? : string }) | undefined )?.priority ?? '';

                return new Response( null, { status : 200 });
            });
            const okTransport = new ReplayTransport({ endpoint : 'https://ingest.example.com/v2/chunks' });
            activeTransport   = okTransport;
            await okTransport.sendChunk( encodeReplayFrame( candidate ));

            // Assert
            expect( onFlushCount ).toBe( 1 );
            expect( unloadResult ).toBeNull();
            expect( sessionDict.nextStringId ).toBe( 0 );
            expect( seenPriority ).toBe( 'low' );
        });

        it( 'reports an error via onTransportError when sendBeacon fails and unload payload exceeds 65536 bytes instead of silently dropping', () =>
        {
            // Arrange
            const spies  = createTransportSpies({ beaconResult : false });
            restoreSpies = spies.restore;
            const errors: unknown[] = [];
            const transport = new ReplayTransport({
                endpoint             : 'https://ingest.example.com/v2/unload',
                unloadBeaconCapBytes : DEFAULT_UNLOAD_BEACON_CAP_BYTES,
                onTransportError     : ( err ) => errors.push( err )
            });
            activeTransport = transport;

            const hugeMsg   = `Over64KB:${ 'X'.repeat( 66000 ) }`;
            const candidate = createDecodedFrame(
                [
                    createSnapshot( 0, [ createBox({ id : 1 }) ]),
                    {
                        type      : REPLAY_EVENT_TYPE.ERROR,
                        timestamp : 200,
                        source    : 'onerror',
                        message   : hugeMsg
                    }
                ],
                {
                    mode        : REPLAY_CAPTURE_MODE.CONTINUOUS,
                    sessionId   : 'sess-over-64k-drop',
                    frameNumber : 1
                }
            );

            // Act
            const res = transport.flushOnUnload(() => candidate );

            // Assert
            expect( res ).toBeNull();
            expect( spies.beaconCalls ).toHaveLength( 1 );
            expect( spies.beaconCalls[ 0 ]?.blob?.type.toLowerCase().startsWith( 'text/plain;charset=utf-8' )).toBe( true );
            expect( spies.fetchCalls ).toHaveLength( 0 );
            expect( errors ).toHaveLength( 1 );
            expect( String( errors[ 0 ])).toMatch( /65536/ );
        });

        it( 'does not commit sessionDict on flushOnUnload when keepalive fetch or async onFlush fails, and commits only after async confirmation succeeds', async () =>
        {
            // Arrange: keepalive fetch HTTP 500 failure
            const spies500 = createTransportSpies({ beaconResult : false, fetchStatus : 500 });
            restoreSpies   = spies500.restore;
            const errors: unknown[] = [];
            const transport500 = new ReplayTransport({
                endpoint         : 'https://ingest.example.com/v2/unload',
                onTransportError : ( err ) => errors.push( err )
            });
            activeTransport = transport500;
            const candidate = createDecodedFrame(
                [ createSnapshot( 0, [ createBox({ id : 1, text : 'BFCacheResilient' }) ]) ],
                {
                    mode        : REPLAY_CAPTURE_MODE.CONTINUOUS,
                    sessionId   : 'sess-bfcache-1',
                    frameNumber : 1
                }
            );
            const dict500 = createSessionDictionaryState();

            // Act
            const dispatched500 = transport500.flushOnUnload(() => candidate, dict500 );
            expect( dispatched500 ).not.toBeNull();
            expect( dict500.nextStringId ).toBe( 0 );
            await vi.waitFor(() => expect( errors ).toHaveLength( 1 ));

            // Assert: sessionDict was never committed after HTTP 500
            expect( dict500.nextStringId ).toBe( 0 );
            spies500.restore();

            // Arrange: async onFlush rejection
            const asyncErrors: unknown[] = [];
            const transportAsyncReject = new ReplayTransport({
                onFlush          : async () => { throw new Error( 'async flush rejected' ) },
                onTransportError : ( err ) => asyncErrors.push( err )
            });
            activeTransport = transportAsyncReject;
            const dictAsyncReject = createSessionDictionaryState();

            // Act
            const dispatchedReject = transportAsyncReject.flushOnUnload(() => candidate, dictAsyncReject );
            expect( dispatchedReject ).not.toBeNull();
            expect( dictAsyncReject.nextStringId ).toBe( 0 );
            await vi.waitFor(() => expect( asyncErrors ).toHaveLength( 1 ));

            // Assert: sessionDict was never committed after async onFlush rejection
            expect( dictAsyncReject.nextStringId ).toBe( 0 );

            // Arrange: keepalive fetch 200 OK
            const spies200 = createTransportSpies({ beaconResult : false, fetchStatus : 200 });
            restoreSpies   = spies200.restore;
            const transport200 = new ReplayTransport({
                endpoint : 'https://ingest.example.com/v2/unload'
            });
            activeTransport = transport200;
            const dict200 = createSessionDictionaryState();

            // Act
            const dispatched200 = transport200.flushOnUnload(() => candidate, dict200 );
            expect( dispatched200 ).not.toBeNull();
            expect( dict200.nextStringId ).toBe( 0 );
            await vi.waitFor(() => expect( dict200.nextStringId ).toBe( dispatched200!.s!.length ));
        });

        it( 'preserves T_RESIZE.rootStyle and viewport dimensions from evicted pre-flaw events during trimPreFlawHistory', () =>
        {
            // Arrange
            const lightRoot = { bg : 'rgb(255, 255, 255)', color : 'rgb(15, 23, 42)' };
            const darkRoot  = { bg : 'rgb(2, 6, 23)', color : 'rgb(248, 250, 252)' };
            const preFlawEvents: ReplayEvent[] =
            [
                createSnapshot( 0, [ createBox({ id : 1, text : 'RootThemeTest' }) ]),
                {
                    type      : REPLAY_EVENT_TYPE.RESIZE,
                    timestamp : 2000,
                    viewportW : 1024,
                    viewportH : 640,
                    rootStyle : darkRoot
                }
            ];

            for( let i = 1; i <= 160; i++ )
            {
                preFlawEvents.push({
                    type      : REPLAY_EVENT_TYPE.PATCH,
                    timestamp : 2500 + i * 50,
                    upserts   : [ createBox({ id : 100 + i, text : `PreFlawPayload_${ i }_${ 'A'.repeat( 40 ) }` }) ],
                    moves     : [],
                    removals  : []
                });
            }

            preFlawEvents.push({
                type      : REPLAY_EVENT_TYPE.ERROR,
                timestamp : 25000,
                source    : 'onerror',
                message   : 'Late failure after theme switch'
            });

            const candidate = createDecodedFrame( preFlawEvents, {
                mode            : REPLAY_CAPTURE_MODE.RING_BUFFER,
                sessionId       : 'sess-trim-rootstyle',
                frameNumber     : 1,
                rootStyle       : lightRoot,
                sessionOffsetMs : 0
            });

            // Act: cap small enough to force trimPreFlawHistory (cutoff = 25000 - 5000 = 20000)
            const shed    = shedDecodedFrameForUnload( candidate, 6000, 5000 );
            const decoded = decodeReplayFrame( shed.frame );
            const anchor  = decoded.events[ 0 ] as ReplaySnapshotEvent;

            // Assert
            expect( decoded.sessionOffsetMs ).toBe( 20000 );
            expect( decoded.rootStyle ).toEqual( darkRoot );
            expect( anchor.viewportW ).toBe( 1024 );
            expect( anchor.viewportH ).toBe( 640 );
        });
    });
});
