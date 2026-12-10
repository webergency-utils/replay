import { gunzipSync, gzipSync } from 'node:zlib';

function isCrossRealmUint8Array( value: unknown ): value is Uint8Array
{
    return value instanceof Uint8Array
        || ( ArrayBuffer.isView( value ) && Object.prototype.toString.call( value ) === '[object Uint8Array]' );
}

function isCrossRealmArrayBuffer( value: unknown ): value is ArrayBuffer
{
    return value instanceof ArrayBuffer
        || Object.prototype.toString.call( value ) === '[object ArrayBuffer]';
}

export type MockWorkerMode
    = 'instant' | 'delayed' | 'silent-timeout' | 'sync-security-error' | 'async-error';

export type MockElementLayoutInit
    =
        {
            left        ? : number
            top         ? : number
            width         : number
            height        : number
            offsetLeft  ? : number
            offsetTop   ? : number
            offsetWidth ? : number
            offsetHeight? : number
            offsetParent? : Element | null
            scrollLeft  ? : number
            scrollTop   ? : number
        };

export type CapturedFetchCall
    =
        {
            url       : string
            method    : string
            headers   : Record<string, string>
            bodyText  : string
            bodyBytes : Uint8Array | null
            keepalive : boolean
        };

export type CapturedBeaconCall
    =
        {
            url        : string
            blob       : Blob | null
            mimeType   : string
            bodyText   : string
            bodyBytes  : Uint8Array | null
            byteLength : number
        };

export type StubCompressionStreamsOptions
    =
        {
            compressUnavailable  ? : boolean
            decompressUnavailable? : boolean
            delayMs              ? : number
        };

type MockWorkerSelf
    =
        {
            onmessage   : (( event: MessageEvent ) => void ) | null
            postMessage : ( data: unknown ) => void
        };

export class MockWorkerInstance
{
    readonly url    : string;
    onmessage       : (( event: MessageEvent ) => void ) | null = null;
    onerror         : (( event: ErrorEvent ) => void ) | null = null;
    terminated      = false;
    readonly posted : unknown[] = [];

    #mode           : MockWorkerMode;
    #workerSelf     : MockWorkerSelf;
    #queuedToWorker : unknown[] = [];
    #queuedToMain   : unknown[] = [];
    #listeners      = new Map<string, Set<EventListener>>();

    constructor( url: string, mode: MockWorkerMode, scriptSource: string | undefined )
    {
        this.url   = url;
        this.#mode = mode;

        if( mode === 'sync-security-error' )
        {
            throw new DOMException( 'Worker construction blocked by Content Security Policy', 'SecurityError' );
        }

        this.#workerSelf =
        {
            onmessage   : null,
            postMessage : ( data: unknown ): void =>
            {
                if( this.terminated ){ return }

                const msg = data as { type? : string } | null;

                if( this.#mode === 'delayed' && msg?.type !== 'ready' )
                {
                    this.#queuedToMain.push( data );

                    return;
                }

                this.#deliverToMain( data );
            }
        };

        if( mode === 'async-error' )
        {
            queueMicrotask(() =>
            {
                if( this.terminated ){ return }

                const errEvt = new ErrorEvent( 'error', { message : 'Worker script load blocked by CSP' });
                this.onerror?.( errEvt );
                this.#emit( 'error', errEvt );
            });

            return;
        }

        if( mode === 'silent-timeout' )
        {
            return;
        }

        if( scriptSource )
        {
            const runner = new Function( 'self', scriptSource ) as ( workerGlobal: MockWorkerSelf ) => void;
            runner( this.#workerSelf );
        }
    }

    postMessage( data: unknown ): void
    {
        if( this.terminated ){ return }

        this.posted.push( data );

        if( this.#mode === 'silent-timeout' || this.#mode === 'async-error' )
        {
            return;
        }

        if( this.#mode === 'delayed' )
        {
            this.#queuedToWorker.push( data );

            return;
        }

        this.#workerSelf.onmessage?.( new MessageEvent( 'message', { data : data }));
    }

    flushDelayedMessages(): void
    {
        if( this.terminated ){ return }

        const pendingWorker = this.#queuedToWorker.splice( 0, this.#queuedToWorker.length );

        for( const payload of pendingWorker )
        {
            this.#workerSelf.onmessage?.( new MessageEvent( 'message', { data : payload }));
        }

        const pendingMain = this.#queuedToMain.splice( 0, this.#queuedToMain.length );

        for( const reply of pendingMain )
        {
            this.#deliverToMain( reply );
        }
    }

    terminate(): void
    {
        this.terminated     = true;
        this.#queuedToMain  = [];
        this.#queuedToWorker = [];
    }

    addEventListener( type: string, listener: EventListener ): void
    {
        let bucket = this.#listeners.get( type );

        if( !bucket )
        {
            bucket = new Set<EventListener>();
            this.#listeners.set( type, bucket );
        }

        bucket.add( listener );
    }

    removeEventListener( type: string, listener: EventListener ): void
    {
        this.#listeners.get( type )?.delete( listener );
    }

    #deliverToMain( data: unknown ): void
    {
        queueMicrotask(() =>
        {
            if( this.terminated ){ return }

            const evt = new MessageEvent( 'message', { data : data });
            this.onmessage?.( evt );
            this.#emit( 'message', evt );
        });
    }

    #emit( type: string, event: Event ): void
    {
        const bucket = this.#listeners.get( type );

        if( !bucket ){ return }

        for( const listener of bucket )
        {
            listener( event );
        }
    }
}

export function installMockWorker( initialMode: MockWorkerMode = 'instant' ):
{
    instances       : MockWorkerInstance[]
    createdBlobUrls : string[]
    revokedBlobUrls : string[]
    setMode         : ( nextMode: MockWorkerMode ) => void
    restore         : () => void
}
{
    let mode = initialMode;
    let nextBlobId = 1;
    const instances: MockWorkerInstance[] = [];
    const createdBlobUrls: string[] = [];
    const revokedBlobUrls: string[] = [];
    const blobSourceByUrl = new Map<string, string>();

    const originalWorker          = globalThis.Worker;
    const originalBlob            = globalThis.Blob;
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    const blobTextMap             = new WeakMap<Blob, string>();

    class TrackedBlob extends originalBlob
    {
        constructor( blobParts?: BlobPart[], options?: BlobPropertyBag )
        {
            super( blobParts, options );
            const joined = ( blobParts ?? []).map(( part ) =>
            {
                if( typeof part === 'string' ){ return part }

                if( part instanceof Uint8Array ){ return new TextDecoder().decode( part ) }

                return String( part );
            }).join( '' );
            blobTextMap.set( this, joined );
        }
    }

    globalThis.Blob = TrackedBlob as typeof Blob;

    URL.createObjectURL = ( obj: Blob | MediaSource ): string =>
    {
        const url = `blob:https://replay.test/${nextBlobId++}`;
        createdBlobUrls.push( url );

        if( obj instanceof originalBlob )
        {
            const text = blobTextMap.get( obj );

            if( text !== undefined )
            {
                blobSourceByUrl.set( url, text );
            }
        }

        return url;
    };

    URL.revokeObjectURL = ( url: string ): void =>
    {
        revokedBlobUrls.push( url );
        blobSourceByUrl.delete( url );
    };

    class InstalledWorker extends MockWorkerInstance
    {
        constructor( scriptURL: string | URL )
        {
            const urlStr = String( scriptURL );
            super( urlStr, mode, blobSourceByUrl.get( urlStr ));
            instances.push( this );
        }
    }

    globalThis.Worker = InstalledWorker as unknown as typeof Worker;

    return {
        instances       : instances,
        createdBlobUrls : createdBlobUrls,
        revokedBlobUrls : revokedBlobUrls,
        setMode         : ( nextMode: MockWorkerMode ): void =>
        {
            mode = nextMode;
        },
        restore : (): void =>
        {
            globalThis.Worker   = originalWorker;
            globalThis.Blob     = originalBlob;
            URL.createObjectURL = originalCreateObjectURL;
            URL.revokeObjectURL = originalRevokeObjectURL;
            blobSourceByUrl.clear();
        }
    };
}

export class MockIntersectionObserver
{
    readonly callback   : IntersectionObserverCallback;
    readonly rootMargin : string;
    readonly observed   = new Set<Element>();
    disconnected        = false;

    constructor( callback: IntersectionObserverCallback, options?: IntersectionObserverInit )
    {
        this.callback   = callback;
        this.rootMargin = options?.rootMargin ?? '0px';
    }

    observe( target: Element ): void
    {
        this.observed.add( target );
    }

    unobserve( target: Element ): void
    {
        this.observed.delete( target );
    }

    disconnect(): void
    {
        this.disconnected = true;
        this.observed.clear();
    }

    takeRecords(): IntersectionObserverEntry[]
    {
        return [];
    }

    trigger( target: Element, isIntersecting: boolean ): void
    {
        const entry =
        {
            target         : target,
            isIntersecting : isIntersecting
        } as IntersectionObserverEntry;
        this.callback([ entry ], this as unknown as IntersectionObserver );
    }
}

export function installMockIntersectionObserver():
{
    instances : MockIntersectionObserver[]
    restore   : () => void
}
{
    const instances: MockIntersectionObserver[] = [];
    const original = globalThis.IntersectionObserver;

    class InstalledIntersectionObserver extends MockIntersectionObserver
    {
        constructor( callback: IntersectionObserverCallback, options?: IntersectionObserverInit )
        {
            super( callback, options );
            instances.push( this );
        }
    }

    globalThis.IntersectionObserver = InstalledIntersectionObserver as unknown as typeof IntersectionObserver;

    return {
        instances : instances,
        restore   : (): void =>
        {
            globalThis.IntersectionObserver = original;
        }
    };
}

export class MockResizeObserver
{
    readonly callback : ResizeObserverCallback;
    readonly observed = new Set<Element>();
    disconnected      = false;

    constructor( callback: ResizeObserverCallback )
    {
        this.callback = callback;
    }

    observe( target: Element ): void
    {
        this.observed.add( target );
    }

    unobserve( target: Element ): void
    {
        this.observed.delete( target );
    }

    disconnect(): void
    {
        this.disconnected = true;
        this.observed.clear();
    }

    trigger(): void
    {
        this.callback([], this as unknown as ResizeObserver );
    }
}

export function installMockResizeObserver():
{
    instances : MockResizeObserver[]
    restore   : () => void
}
{
    const instances: MockResizeObserver[] = [];
    const original = globalThis.ResizeObserver;

    class InstalledResizeObserver extends MockResizeObserver
    {
        constructor( callback: ResizeObserverCallback )
        {
            super( callback );
            instances.push( this );
        }
    }

    globalThis.ResizeObserver = InstalledResizeObserver as unknown as typeof ResizeObserver;

    return {
        instances : instances,
        restore   : (): void =>
        {
            globalThis.ResizeObserver = original;
        }
    };
}

export function createTransportSpies( options:
{
    fetchStatus ?  : number
    fetchReject ?  : Error
    beaconResult?  : boolean
    beaconMissing? : boolean
} = {}):
{
    fetchCalls      : CapturedFetchCall[]
    beaconCalls     : CapturedBeaconCall[]
    setFetchStatus  : ( status: number ) => void
    setFetchReject  : ( err: Error | null ) => void
    setBeaconResult : ( ok: boolean ) => void
    restore         : () => void
}
{
    let fetchStatus  = options.fetchStatus ?? 200;
    let fetchReject  = options.fetchReject ?? null;
    let beaconResult = options.beaconResult ?? true;

    const fetchCalls: CapturedFetchCall[]   = [];
    const beaconCalls: CapturedBeaconCall[] = [];

    const originalFetch      = globalThis.fetch;
    const originalSendBeacon = navigator.sendBeacon;
    const originalBlob       = globalThis.Blob;
    const blobRawBytesMap    = new WeakMap<Blob, Uint8Array>();

    const encodePartToBytes = ( part: BlobPart ): Uint8Array =>
    {
        if( typeof part === 'string' ){ return new TextEncoder().encode( part ) }

        if( isCrossRealmUint8Array( part ))
        {
            return new Uint8Array( part.buffer.slice( part.byteOffset, part.byteOffset + part.byteLength ));
        }

        if( isCrossRealmArrayBuffer( part )){ return new Uint8Array( part.slice( 0 )) }

        if( ArrayBuffer.isView( part ))
        {
            return new Uint8Array( part.buffer.slice( part.byteOffset, part.byteOffset + part.byteLength ));
        }

        if( part instanceof originalBlob )
        {
            const existing = blobRawBytesMap.get( part );

            return existing ? new Uint8Array( existing ) : new Uint8Array( 0 );
        }

        return new TextEncoder().encode( String( part ));
    };

    const concatByteChunks = ( parts: Uint8Array[]): Uint8Array =>
    {
        let total = 0;

        for( const chunk of parts )
        {
            total += chunk.byteLength;
        }

        const out = new Uint8Array( total );
        let offset = 0;

        for( const chunk of parts )
        {
            out.set( chunk, offset );
            offset += chunk.byteLength;
        }

        return out;
    };

    const extractBodyPayload = ( raw: BodyInit | null | undefined ): { bodyText : string, bodyBytes : Uint8Array | null } =>
    {
        if( raw === undefined || raw === null )
        {
            return { bodyText : '', bodyBytes : null };
        }

        if( typeof raw === 'string' )
        {
            return {
                bodyText  : raw,
                bodyBytes : new TextEncoder().encode( raw )
            };
        }

        if( isCrossRealmUint8Array( raw ))
        {
            const copy = new Uint8Array( raw.buffer.slice( raw.byteOffset, raw.byteOffset + raw.byteLength ));

            return {
                bodyText  : new TextDecoder().decode( copy ),
                bodyBytes : copy
            };
        }

        if( isCrossRealmArrayBuffer( raw ))
        {
            const copy = new Uint8Array( raw.slice( 0 ));

            return {
                bodyText  : new TextDecoder().decode( copy ),
                bodyBytes : copy
            };
        }

        if( ArrayBuffer.isView( raw ))
        {
            const copy = new Uint8Array( raw.buffer.slice( raw.byteOffset, raw.byteOffset + raw.byteLength ));

            return {
                bodyText  : new TextDecoder().decode( copy ),
                bodyBytes : copy
            };
        }

        if( raw instanceof originalBlob )
        {
            const tracked = blobRawBytesMap.get( raw ) ?? new Uint8Array( 0 );
            const copy    = new Uint8Array( tracked );

            return {
                bodyText  : new TextDecoder().decode( copy ),
                bodyBytes : copy
            };
        }

        const fallbackText = String( raw );

        return {
            bodyText  : fallbackText,
            bodyBytes : new TextEncoder().encode( fallbackText )
        };
    };

    class BeaconTrackedBlob extends originalBlob
    {
        constructor( blobParts?: BlobPart[], optionsBag?: BlobPropertyBag )
        {
            super( blobParts, optionsBag );
            const chunks = ( blobParts ?? []).map(( part ) => encodePartToBytes( part ));
            blobRawBytesMap.set( this, concatByteChunks( chunks ));
        }
    }

    globalThis.Blob = BeaconTrackedBlob as typeof Blob;

    globalThis.fetch = async ( input: RequestInfo | URL, init?: RequestInit ): Promise<Response> =>
    {
        const url = typeof input === 'string'
            ? input
            : input instanceof URL
                ? input.toString()
                : input.url;

        const headersRecord: Record<string, string> = {};

        if( init?.headers )
        {
            if( init.headers instanceof Headers )
            {
                init.headers.forEach(( val, key ) =>
                {
                    headersRecord[ key ] = val;
                });
            }
            else if( Array.isArray( init.headers ))
            {
                for( const [ key, val ] of init.headers )
                {
                    headersRecord[ key ] = val;
                }
            }
            else
            {
                Object.assign( headersRecord, init.headers );
            }
        }

        const extracted = extractBodyPayload( init?.body );

        fetchCalls.push({
            url       : url,
            method    : init?.method ?? 'GET',
            headers   : headersRecord,
            bodyText  : extracted.bodyText,
            bodyBytes : extracted.bodyBytes,
            keepalive : Boolean( init?.keepalive )
        });

        if( fetchReject )
        {
            throw fetchReject;
        }

        return new Response( '', { status : fetchStatus });
    };

    if( options.beaconMissing )
    {
        Object.defineProperty( navigator, 'sendBeacon', {
            value        : undefined,
            configurable : true,
            writable     : true
        });
    }
    else
    {
        Object.defineProperty( navigator, 'sendBeacon', {
            value : ( url: string | URL, data?: BodyInit | null ): boolean =>
            {
                let blob: Blob | null = null;
                let mimeType = '';

                if( typeof data === 'string' )
                {
                    mimeType = 'text/plain';
                }
                else if( data instanceof originalBlob )
                {
                    blob     = data;
                    mimeType = data.type;
                }
                else if( data !== undefined && data !== null )
                {
                    mimeType = 'application/octet-stream';
                }

                const extracted  = extractBodyPayload( data );
                const byteLength = extracted.bodyBytes ? extracted.bodyBytes.byteLength : 0;

                beaconCalls.push({
                    url        : String( url ),
                    blob       : blob,
                    mimeType   : mimeType,
                    bodyText   : extracted.bodyText,
                    bodyBytes  : extracted.bodyBytes,
                    byteLength : byteLength
                });

                return beaconResult;
            },
            configurable : true,
            writable     : true
        });
    }

    return {
        fetchCalls     : fetchCalls,
        beaconCalls    : beaconCalls,
        setFetchStatus : ( status: number ): void =>
        {
            fetchStatus = status;
        },
        setFetchReject : ( err: Error | null ): void =>
        {
            fetchReject = err;
        },
        setBeaconResult : ( ok: boolean ): void =>
        {
            beaconResult = ok;
        },
        restore : (): void =>
        {
            globalThis.fetch = originalFetch;
            globalThis.Blob  = originalBlob;
            Object.defineProperty( navigator, 'sendBeacon', {
                value        : originalSendBeacon,
                configurable : true,
                writable     : true
            });
        }
    };
}

export function mockElementLayout( element: Element, init: MockElementLayoutInit ): void
{
    const left         = init.left ?? init.offsetLeft ?? 0;
    const top          = init.top ?? init.offsetTop ?? 0;
    const width        = init.width;
    const height       = init.height;
    const offsetLeft   = init.offsetLeft ?? left;
    const offsetTop    = init.offsetTop ?? top;
    const offsetWidth  = init.offsetWidth ?? width;
    const offsetHeight = init.offsetHeight ?? height;

    element.getBoundingClientRect = (): DOMRect =>
        ({
            x      : left,
            y      : top,
            left   : left,
            top    : top,
            width  : width,
            height : height,
            right  : left + width,
            bottom : top + height,
            toJSON : () => ({})
        });

    Object.defineProperties( element, {
        offsetLeft   : { value : offsetLeft, configurable : true },
        offsetTop    : { value : offsetTop, configurable : true },
        offsetWidth  : { value : offsetWidth, configurable : true },
        offsetHeight : { value : offsetHeight, configurable : true }
    });

    if( init.offsetParent !== undefined )
    {
        Object.defineProperty( element, 'offsetParent', {
            value        : init.offsetParent,
            configurable : true
        });
    }

    if( init.scrollLeft !== undefined )
    {
        Object.defineProperty( element, 'scrollLeft', {
            value        : init.scrollLeft,
            configurable : true,
            writable     : true
        });
    }

    if( init.scrollTop !== undefined )
    {
        Object.defineProperty( element, 'scrollTop', {
            value        : init.scrollTop,
            configurable : true,
            writable     : true
        });
    }
}

function transformZlibChunks(
    chunks: Uint8Array[],
    totalLength: number,
    mode: 'compress' | 'decompress'
): Uint8Array
{
    const merged = new Uint8Array( totalLength );
    let offset   = 0;

    for( const part of chunks )
    {
        merged.set( part, offset );
        offset += part.byteLength;
    }

    const transformed = mode === 'compress'
        ? gzipSync( merged )
        : gunzipSync( merged );

    return new Uint8Array(
        transformed.buffer.slice(
            transformed.byteOffset,
            transformed.byteOffset + transformed.byteLength
        )
    );
}

export async function flushMicrotasks( turns = 12 ): Promise<void>
{
    for( let i = 0; i < turns; i++ )
    {
        await Promise.resolve();
    }
}

export function createMicrotaskZlibStreamCtor(
    mode: 'compress' | 'decompress'
): typeof CompressionStream
{
    class MicrotaskZlibStream
    {
        readonly readable : ReadableStream<Uint8Array>;
        readonly writable : WritableStream<Uint8Array>;

        constructor( _format: CompressionFormat )
        {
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
                    const view = ArrayBuffer.isView( chunk )
                        ? new Uint8Array( chunk.buffer, chunk.byteOffset, chunk.byteLength )
                        : new Uint8Array( chunk );
                    chunks.push( view );
                    totalLength += view.byteLength;
                },
                close(): void
                {
                    const out = transformZlibChunks( chunks, totalLength, mode );
                    ctrlRef?.enqueue( out );
                    ctrlRef?.close();
                }
            });
        }
    }

    return MicrotaskZlibStream as unknown as typeof CompressionStream;
}

export function installMicrotaskCompressionStreams(): () => void
{
    const originalCompression   = globalThis.CompressionStream;
    const originalDecompression = globalThis.DecompressionStream;

    globalThis.CompressionStream   = createMicrotaskZlibStreamCtor( 'compress' );
    globalThis.DecompressionStream = createMicrotaskZlibStreamCtor( 'decompress' ) as unknown as typeof DecompressionStream;

    return (): void =>
    {
        globalThis.CompressionStream   = originalCompression;
        globalThis.DecompressionStream = originalDecompression;
    };
}

function createDelayedZlibStreamCtor(
    mode: 'compress' | 'decompress',
    delayMs: number
): typeof CompressionStream
{
    class DelayedZlibStream
    {
        readonly readable : ReadableStream<Uint8Array>;
        readonly writable : WritableStream<Uint8Array>;

        constructor( _format: CompressionFormat )
        {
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
                    const view = isCrossRealmUint8Array( chunk )
                        ? new Uint8Array( chunk.buffer, chunk.byteOffset, chunk.byteLength )
                        : new Uint8Array( chunk );
                    chunks.push( view );
                    totalLength += view.byteLength;
                },
                async close(): Promise<void>
                {
                    await new Promise<void>(( resolve ) =>
                    {
                        setTimeout( resolve, delayMs );
                    });

                    const out = transformZlibChunks( chunks, totalLength, mode );
                    ctrlRef?.enqueue( out );
                    ctrlRef?.close();
                }
            });
        }
    }

    return DelayedZlibStream as unknown as typeof CompressionStream;
}

export function stubCompressionStreams( options: StubCompressionStreamsOptions = {}): () => void
{
    const originalCompression   = globalThis.CompressionStream;
    const originalDecompression = globalThis.DecompressionStream;
    const globalRecord          = globalThis as unknown as Record<string, unknown>;
    const delayMs               = options.delayMs ?? 0;

    if( options.compressUnavailable )
    {
        globalRecord.CompressionStream = undefined;
    }
    else if( delayMs > 0 )
    {
        globalThis.CompressionStream = createDelayedZlibStreamCtor( 'compress', delayMs );
    }

    if( options.decompressUnavailable )
    {
        globalRecord.DecompressionStream = undefined;
    }
    else if( delayMs > 0 )
    {
        globalThis.DecompressionStream = createDelayedZlibStreamCtor( 'decompress', delayMs ) as unknown as typeof DecompressionStream;
    }

    return (): void =>
    {
        globalRecord.CompressionStream   = originalCompression;
        globalRecord.DecompressionStream = originalDecompression;
    };
}

export type MockIdleCallbackEntry
    =
        {
            handle   : number
            callback : IdleRequestCallback
            options  : IdleRequestOptions | undefined
        };

export type MockIdleCallbackFlushOptions
    =
        {
            timeRemainingMs? : number | undefined
            didTimeout     ? : boolean | undefined
        };

export type MockIdleCallbackController
    =
        {
            readonly pendingCount : number
            readonly entries      : ReadonlyArray<MockIdleCallbackEntry>
            readonly history      : ReadonlyArray<{ handle : number, options : IdleRequestOptions | undefined }>
            readonly cancelledIds : ReadonlyArray<number>
            flushNext             : ( options?: MockIdleCallbackFlushOptions ) => boolean
            flushAll              : ( options?: MockIdleCallbackFlushOptions ) => number
            restore               : () => void
        };

export function installMockIdleCallback(): MockIdleCallbackController
{
    let nextHandle = 1;
    const queue: MockIdleCallbackEntry[] = [];
    const history: Array<{ handle : number, options : IdleRequestOptions | undefined }> = [];
    const cancelledIds: number[] = [];

    const globalObj = globalThis as unknown as Record<string, unknown>;
    const winObj    = typeof window !== 'undefined' ? ( window as unknown as Record<string, unknown> ) : null;

    const hadGlobalRic = 'requestIdleCallback' in globalObj;
    const hadGlobalCic = 'cancelIdleCallback' in globalObj;
    const origGlobalRic = globalObj.requestIdleCallback;
    const origGlobalCic = globalObj.cancelIdleCallback;

    const hadWinRic  = winObj !== null && 'requestIdleCallback' in winObj;
    const hadWinCic  = winObj !== null && 'cancelIdleCallback' in winObj;
    const origWinRic = winObj ? winObj.requestIdleCallback : undefined;
    const origWinCic = winObj ? winObj.cancelIdleCallback : undefined;

    const mockRic = ( callback: IdleRequestCallback, options?: IdleRequestOptions ): number =>
    {
        const handle     = nextHandle++;
        const clonedOpts = options !== undefined ? { ...options } : undefined;

        queue.push({
            handle   : handle,
            callback : callback,
            options  : clonedOpts
        });
        history.push({
            handle  : handle,
            options : clonedOpts
        });

        return handle;
    };

    const mockCic = ( handle: number ): void =>
    {
        cancelledIds.push( handle );
        const idx = queue.findIndex(( entry ) => entry.handle === handle );

        if( idx >= 0 )
        {
            queue.splice( idx, 1 );
        }
    };

    Object.defineProperty( globalObj, 'requestIdleCallback', {
        value        : mockRic,
        configurable : true,
        writable     : true
    });
    Object.defineProperty( globalObj, 'cancelIdleCallback', {
        value        : mockCic,
        configurable : true,
        writable     : true
    });

    if( winObj && winObj !== globalObj )
    {
        Object.defineProperty( winObj, 'requestIdleCallback', {
            value        : mockRic,
            configurable : true,
            writable     : true
        });
        Object.defineProperty( winObj, 'cancelIdleCallback', {
            value        : mockCic,
            configurable : true,
            writable     : true
        });
    }

    const flushNext = ( options?: MockIdleCallbackFlushOptions ): boolean =>
    {
        const entry = queue.shift();

        if( !entry ){ return false }

        const remaining  = options?.timeRemainingMs ?? 12;
        const didTimeout = options?.didTimeout ?? false;
        const deadline: IdleDeadline =
        {
            didTimeout    : didTimeout,
            timeRemaining : (): DOMHighResTimeStamp => remaining
        };

        entry.callback( deadline );

        return true;
    };

    const flushAll = ( options?: MockIdleCallbackFlushOptions ): number =>
    {
        let flushed = 0;

        while( queue.length > 0 && flushed < 1000 )
        {
            if( !flushNext( options )){ break }

            flushed++;
        }

        return flushed;
    };

    return {
        get pendingCount(): number
        {
            return queue.length;
        },
        get entries(): ReadonlyArray<MockIdleCallbackEntry>
        {
            return [ ...queue ];
        },
        history      : history,
        cancelledIds : cancelledIds,
        flushNext    : flushNext,
        flushAll     : flushAll,
        restore      : (): void =>
        {
            queue.length = 0;

            if( hadGlobalRic )
            {
                globalObj.requestIdleCallback = origGlobalRic;
            }
            else
            {
                Reflect.deleteProperty( globalObj, 'requestIdleCallback' );
            }

            if( hadGlobalCic )
            {
                globalObj.cancelIdleCallback = origGlobalCic;
            }
            else
            {
                Reflect.deleteProperty( globalObj, 'cancelIdleCallback' );
            }

            if( winObj && winObj !== globalObj )
            {
                if( hadWinRic )
                {
                    winObj.requestIdleCallback = origWinRic;
                }
                else
                {
                    Reflect.deleteProperty( winObj, 'requestIdleCallback' );
                }

                if( hadWinCic )
                {
                    winObj.cancelIdleCallback = origWinCic;
                }
                else
                {
                    Reflect.deleteProperty( winObj, 'cancelIdleCallback' );
                }
            }
        }
    };
}

export type ShadowComputedStyleSnapshot
    =
        {
            opacity         : string
            backgroundColor : string
            boxShadow       : string
            transform       : string
            textDecoration  : string
            color           : string
            fontFamily      : string
            fontSize        : string
            lineHeight      : string
        };

export function readShadowComputedStyle( el: HTMLElement ): ShadowComputedStyleSnapshot
{
    const doc    = el.ownerDocument;
    const root   = el.getRootNode();
    const boxId  = el.dataset.boxId;
    const frame  = doc.createElement( 'iframe' );
    frame.style.display = 'none';
    doc.body.appendChild( frame );

    try
    {
        const fdoc = frame.contentDocument!;
        const fwin = frame.contentWindow!;

        for( const child of Array.from( root.childNodes ))
        {
            fdoc.body.appendChild( fdoc.importNode( child, true ));
        }

        const target = boxId !== undefined
            ? fdoc.querySelector<HTMLElement>( `[data-box-id="${boxId}"]` ) ?? el
            : el;
        const cs     = fwin.getComputedStyle( target );

        return {
            opacity         : cs.opacity,
            backgroundColor : cs.backgroundColor,
            boxShadow       : cs.boxShadow,
            transform       : cs.transform,
            textDecoration  : cs.textDecoration,
            color           : cs.color,
            fontFamily      : cs.fontFamily,
            fontSize        : cs.fontSize,
            lineHeight      : cs.lineHeight
        };
    }
    finally
    {
        frame.remove();
    }
}
