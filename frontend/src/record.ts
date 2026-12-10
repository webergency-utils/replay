import { compressReplayFrame } from './codec';
import { ConsoleRecorder, resolveConsoleLevels } from './console-recorder';
import type { ConsoleLogLevel, RecordConsoleConfig, RecordedConsoleEntry } from './console-recorder';
import { DEFAULT_UNLOAD_BEACON_CAP_BYTES } from './constants';
import { NetworkRecorder } from './network-recorder';
import type { RecordedNetworkRequest } from './network-recorder';
import { ReplayRecorder } from './recorder';
import { measureUtf8Bytes } from './styles';
import type { ReplayCaptureMode, ReplayFlushMeta, ReplayRecording } from './types';

export type RecordInputMode
    = 'mask' | 'clearText';

export type RecordPageTrigger
    = 'pushState' | 'replaceState' | 'popstate' | 'hashchange';

export type RecordViewportInfo
    =
        {
            w : number
            h : number
        };

export type RecordScreenInfo
    =
        {
            width       : number
            height      : number
            availWidth  : number
            availHeight : number
            colorDepth  : number
            dpr         : number
        };

export type RecordBrowserInfo
    =
        {
            name      : string
            version   : string
            userAgent : string
            language  : string
            platform  : string
            timezone  : string
        };

export type RecordDeviceInfo
    =
        {
            type        : 'mobile' | 'tablet' | 'desktop'
            os          : string
            osVersion   : string
            touchPoints : number
        };

export type RecordInitConfig
    =
        {
            projectKey      : string
            endPoint        : string
            inputMode     ? : RecordInputMode
            recordRequests? : boolean
            recordConsole ? : RecordConsoleConfig
            autoStart     ? : boolean
            chunkIntervalMs? : number
            mode          ? : ReplayCaptureMode
            ignoreSelector? : string
            maskSelector  ? : string
            headers       ? : { [ key: string ] : string }
            onError       ? : ( error: unknown ) => void
        };

type NormalizedConfig
    =
        {
            projectKey      : string
            endPoint        : string
            inputMode       : RecordInputMode
            recordRequests  : boolean
            recordConsole   : ConsoleLogLevel[]
            autoStart       : boolean
            chunkIntervalMs : number
            mode            : ReplayCaptureMode
            ignoreSelector? : string
            maskSelector  ? : string
            headers         : { [ key: string ] : string }
            onError       ? : ( error: unknown ) => void
        };

type PendingChunkCapture
    =
        {
            frameNumber : number
            chunk       : ReplayRecording
        };

const DEFAULT_CHUNK_INTERVAL_MS = 5000;
const JSON_MIME                 = 'application/json';
const BEACON_MIME               = 'text/plain;charset=UTF-8';
const MAX_META_DEPTH            = 6;
const MAX_META_KEYS             = 50;
const MAX_META_ARRAY_LEN        = 100;
const BLOCKED_META_KEYS         = /* @__PURE__ */ new Set<string>([ '__proto__', 'constructor', 'prototype' ]);

let fallbackIdCounter = 0;

function generateSessionId(): string
{
    if( typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' )
    {
        return crypto.randomUUID();
    }

    fallbackIdCounter += 1;
    const rand = Math.random().toString( 36 ).slice( 2, 10 );

    return `rec_${ Date.now().toString( 36 ) }_${ fallbackIdCounter.toString( 36 ) }_${ rand }`;
}

function readCurrentUrl(): string
{
    return typeof location !== 'undefined' && location.href ? location.href : '';
}

function readReferrer(): string
{
    return typeof document !== 'undefined' && typeof document.referrer === 'string' ? document.referrer : '';
}

function readTitle(): string
{
    return typeof document !== 'undefined' && typeof document.title === 'string' ? document.title : '';
}

function readDpr(): number
{
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio : 1;

    return Number.isFinite( dpr ) && dpr > 0 ? dpr : 1;
}

function readViewportInfo(): RecordViewportInfo
{
    const w = ( typeof window !== 'undefined' ? window.innerWidth : 0 )
        || ( typeof document !== 'undefined' ? document.documentElement?.clientWidth : 0 )
        || 0;
    const h = ( typeof window !== 'undefined' ? window.innerHeight : 0 )
        || ( typeof document !== 'undefined' ? document.documentElement?.clientHeight : 0 )
        || 0;

    return { w : w, h : h };
}

function readScreenInfo(): RecordScreenInfo
{
    const scr = typeof screen !== 'undefined' ? screen : undefined;

    return {
        width       : scr?.width || 0,
        height      : scr?.height || 0,
        availWidth  : scr?.availWidth || 0,
        availHeight : scr?.availHeight || 0,
        colorDepth  : scr?.colorDepth || 0,
        dpr         : readDpr()
    };
}

function detectBrowserInfo(): RecordBrowserInfo
{
    const nav = typeof navigator !== 'undefined' ? navigator : undefined;
    const ua  = nav?.userAgent || '';
    let name    = 'Unknown';
    let version = '';

    const matchers: ReadonlyArray<[ string, RegExp ]> =
    [
        [ 'Edge', /Edg(?:A|iOS)?\/([\d.]+)/ ],
        [ 'Opera', /(?:OPR|Opera)\/([\d.]+)/ ],
        [ 'Firefox', /(?:Firefox|FxiOS)\/([\d.]+)/ ],
        [ 'Chrome', /(?:Chrome|CriOS)\/([\d.]+)/ ],
        [ 'Safari', /Version\/([\d.]+).*Safari/ ]
    ];

    for( const [ bName, re ] of matchers )
    {
        const m = re.exec( ua );

        if( m )
        {
            name    = bName;
            version = m[ 1 ] ?? '';

            break;
        }
    }

    let timezone = '';

    try
    {
        timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
    }
    catch
    {
        timezone = '';
    }

    return {
        name      : name,
        version   : version,
        userAgent : ua,
        language  : nav?.language || '',
        platform  : nav?.platform || '',
        timezone  : timezone
    };
}

function detectDeviceInfo(): RecordDeviceInfo
{
    const nav         = typeof navigator !== 'undefined' ? navigator : undefined;
    const ua          = nav?.userAgent || '';
    const touchPoints = nav?.maxTouchPoints || 0;

    let type: 'mobile' | 'tablet' | 'desktop' = 'desktop';

    if( /iPad|Tablet|PlayBook|Silk|(?:Android(?!.*Mobile))/i.test( ua ))
    {
        type = 'tablet';
    }
    else if( /Mobi|iPhone|iPod|Android.*Mobile|Windows Phone/i.test( ua ))
    {
        type = 'mobile';
    }

    let os        = 'Unknown';
    let osVersion = '';

    const osMatchers: ReadonlyArray<[ string, RegExp ]> =
    [
        [ 'iOS', /(?:iPhone OS|CPU OS|iOS)\s+([\d_]+)/i ],
        [ 'Android', /Android\s+([\d.]+)/i ],
        [ 'Windows', /Windows NT\s+([\d.]+)/i ],
        [ 'macOS', /Mac OS X\s+([\d_]+)/i ],
        [ 'ChromeOS', /CrOS\s+\S+\s+([\d.]+)/i ],
        [ 'Linux', /Linux/i ]
    ];

    for( const [ osName, re ] of osMatchers )
    {
        const m = re.exec( ua );

        if( m )
        {
            os        = osName;
            osVersion = ( m[ 1 ] ?? '' ).replace( /_/g, '.' );

            break;
        }
    }

    return {
        type        : type,
        os          : os,
        osVersion   : osVersion,
        touchPoints : touchPoints
    };
}

function sanitizeMetaValue( value: unknown, depth: number, seen: WeakSet<object> ): unknown
{
    if( value === null || typeof value === 'string' || typeof value === 'boolean' )
    {
        return value;
    }

    if( typeof value === 'number' )
    {
        return Number.isFinite( value ) ? value : undefined;
    }

    if( typeof value === 'bigint' )
    {
        return String( value );
    }

    if( value instanceof Date )
    {
        return Number.isNaN( value.getTime()) ? undefined : value.toISOString();
    }

    if( typeof value !== 'object' || depth >= MAX_META_DEPTH )
    {
        return undefined;
    }

    if( seen.has( value )){ return undefined }

    seen.add( value );

    if( Array.isArray( value ))
    {
        const out: unknown[] = [];
        const len            = Math.min( value.length, MAX_META_ARRAY_LEN );

        for( let i = 0; i < len; i++ )
        {
            const item = sanitizeMetaValue( value[ i ], depth + 1, seen );
            out.push( item === undefined ? null : item );
        }

        seen.delete( value );

        return out;
    }

    const out: { [ key: string ] : unknown } = {};
    let count                          = 0;

    for( const [ k, v ] of Object.entries( value ))
    {
        if( count >= MAX_META_KEYS ){ break }

        if( BLOCKED_META_KEYS.has( k )){ continue }

        const sanitized = sanitizeMetaValue( v, depth + 1, seen );

        if( sanitized !== undefined )
        {
            out[ k ] = sanitized;
            count   += 1;
        }
    }

    seen.delete( value );

    return out;
}

export function normalizeEndPoint( rawEndPoint: string ): string
{
    const trimmed = rawEndPoint.trim();

    try
    {
        const parsed    = new URL( trimmed );
        const cleanPath = parsed.pathname.replace( /\/+$/, '' );

        if( cleanPath === '' )
        {
            return `${ parsed.origin }/api/replay`;
        }

        return `${ parsed.origin }${ cleanPath }`;
    }
    catch
    {
        return trimmed.replace( /\/+$/, '' );
    }
}

function getFetchFn(): typeof fetch | null
{
    if( typeof window !== 'undefined' && typeof window.fetch === 'function' )
    {
        return window.fetch.bind( window );
    }

    if( typeof globalThis !== 'undefined' && typeof globalThis.fetch === 'function' )
    {
        return globalThis.fetch.bind( globalThis );
    }

    return null;
}

export class Record
{
    #config             : NormalizedConfig | null = null;
    #recorder           : ReplayRecorder | null = null;
    #networkRecorder    : NetworkRecorder | null = null;
    #consoleRecorder    : ConsoleRecorder | null = null;
    #sessionId          : string | null = null;
    #userId             : string | null = null;
    #metadata           : { [ key: string ] : unknown } = {};
    #active             = false;
    #stopping           = false;
    #startedAt          = 0;
    #lastUrl            = '';
    #frameSeq           = 0;
    #unloadSent         = false;
    #pendingUnloadChunk : PendingChunkCapture | null = null;
    #pendingStopChunk   : PendingChunkCapture | null = null;

    #origPushState      : History[ 'pushState' ] | null = null;
    #origReplaceState   : History[ 'replaceState' ] | null = null;
    #onPopState         : (() => void ) | null = null;
    #onHashChange       : (() => void ) | null = null;
    #onVisibilityChange : (() => void ) | null = null;
    #onPageHide         : (() => void ) | null = null;

    init( config: RecordInitConfig ): this
    {
        if( !config || typeof config.projectKey !== 'string' || !config.projectKey.trim())
        {
            throw new Error( 'Record.init requires a non-empty projectKey' );
        }

        if( typeof config.endPoint !== 'string' || !config.endPoint.trim())
        {
            throw new Error( 'Record.init requires a non-empty endPoint' );
        }

        if( this.#active )
        {
            this.#teardownListeners();
            this.#networkRecorder?.stop();
            this.#consoleRecorder?.stop();
            this.#recorder?.stop();
            this.#active = false;
        }

        const endPoint      = normalizeEndPoint( config.endPoint );
        const inputMode     = config.inputMode ?? 'mask';
        const consoleLevels = resolveConsoleLevels( config.recordConsole );

        this.#config =
        {
            projectKey      : config.projectKey.trim(),
            endPoint        : endPoint,
            inputMode       : inputMode,
            recordRequests  : Boolean( config.recordRequests ),
            recordConsole   : consoleLevels,
            autoStart       : Boolean( config.autoStart ),
            chunkIntervalMs : config.chunkIntervalMs ?? DEFAULT_CHUNK_INTERVAL_MS,
            mode            : config.mode ?? 'continuous',
            ignoreSelector  : config.ignoreSelector,
            maskSelector    : config.maskSelector,
            headers         : config.headers ? { ...config.headers } : {},
            onError         : config.onError
        };

        this.getSessionID();
        this.#frameSeq = 0;

        this.#recorder = new ReplayRecorder({
            mode             : this.#config.mode,
            chunkIntervalMs  : this.#config.chunkIntervalMs,
            maskAllInputs    : inputMode !== 'clearText',
            ignoreSelector   : this.#config.ignoreSelector,
            maskSelector     : this.#config.maskSelector,
            onTransportError : this.#config.onError,
            onFlush          : ( payload: ReplayRecording, meta: ReplayFlushMeta ) => this.#handleFlush( payload, meta )
        });

        this.#networkRecorder = this.#config.recordRequests
            ? new NetworkRecorder({ ignoreUrlPrefix : this.#config.endPoint })
            : null;

        this.#consoleRecorder = consoleLevels.length > 0
            ? new ConsoleRecorder({ levels : consoleLevels })
            : null;

        if( this.#config.autoStart )
        {
            this.start();
        }

        return this;
    }

    start(): void
    {
        if( !this.#config || !this.#recorder )
        {
            throw new Error( 'Record.init must be called before Record.start' );
        }

        if( this.#active ){ return }

        this.#active             = true;
        this.#stopping           = false;
        this.#unloadSent         = false;
        this.#pendingUnloadChunk = null;
        this.#pendingStopChunk   = null;
        this.#startedAt          = Date.now();
        this.#lastUrl            = readCurrentUrl();

        this.#recorder.start();

        if( this.#config.recordRequests && this.#networkRecorder )
        {
            this.#networkRecorder.start();
        }

        if( this.#config.recordConsole.length > 0 && this.#consoleRecorder )
        {
            this.#consoleRecorder.start();
        }

        this.#attachListeners();

        const startPayload =
        {
            projectKey : this.#config.projectKey,
            sessionId  : this.getSessionID(),
            userId     : this.#userId,
            metadata   : { ...this.#metadata },
            startedAt  : this.#startedAt,
            url        : this.#lastUrl,
            referrer   : readReferrer(),
            title      : readTitle(),
            browser    : detectBrowserInfo(),
            device     : detectDeviceInfo(),
            screen     : readScreenInfo(),
            viewport   : readViewportInfo()
        };

        void this.#postJson( `${ this.#config.endPoint }/session/start`, startPayload );
    }

    setUserID( userId: string | null ): this
    {
        this.#userId = userId === null ? null : String( userId );

        if( this.#active && this.#config )
        {
            void this.#sendIdentifyUser();
        }

        return this;
    }

    setMetadata( key: string, value: unknown ): this
    {
        if( typeof key !== 'string' ){ return this }

        const normalizedKey = key.trim();

        if( !normalizedKey || BLOCKED_META_KEYS.has( normalizedKey )){ return this }

        const rawSanitized = sanitizeMetaValue( value, 0, new WeakSet<object>());
        const sanitized    = rawSanitized === undefined ? null : rawSanitized;

        this.#metadata[ normalizedKey ] = sanitized;

        if( this.#active && this.#config )
        {
            void this.#sendIdentifyMetadata( normalizedKey, sanitized );
        }

        return this;
    }

    getSessionID(): string
    {
        if( !this.#sessionId )
        {
            this.#sessionId = generateSessionId();
        }

        return this.#sessionId;
    }

    async stop(): Promise<void>
    {
        if( !this.#active || !this.#config || !this.#recorder ){ return }

        this.#active           = false;
        this.#stopping         = true;
        this.#pendingStopChunk = null;

        this.#teardownListeners();

        const requests    = this.#networkRecorder ? this.#networkRecorder.drain() : [];
        this.#networkRecorder?.stop();

        const consoleLogs = this.#consoleRecorder ? this.#consoleRecorder.drain() : [];
        this.#consoleRecorder?.stop();

        try
        {
            if( this.#config.mode === 'ring-buffer' )
            {
                await this.#recorder.flushClip();
            }
            else
            {
                await this.#recorder.flushChunk();
            }
        }
        catch( err )
        {
            this.#reportError( err );
        }
        finally
        {
            this.#stopping = false;
            this.#recorder.stop();
        }

        const endedAt   = Date.now();
        const stopChunk = this.#pendingStopChunk as PendingChunkCapture | null;
        this.#pendingStopChunk = null;

        const endPayload =
        {
            projectKey : this.#config.projectKey,
            sessionId  : this.getSessionID(),
            endedAt    : endedAt,
            durationMs : Math.max( 0, endedAt - this.#startedAt ),
            reason     : 'stop',
            viewport   : readViewportInfo(),
            dpr        : readDpr(),
            ...( stopChunk ? { frameNumber : stopChunk.frameNumber, chunk : stopChunk.chunk } : {}),
            ...( requests.length > 0 ? { requests : requests } : {}),
            ...( consoleLogs.length > 0 ? { consoleLogs : consoleLogs } : {})
        };

        await this.#postJson( `${ this.#config.endPoint }/session/end`, endPayload );
    }

    #reportError( err: unknown ): void
    {
        if( !this.#config?.onError ){ return }

        try
        {
            this.#config.onError( err );
        }
        catch
        {
            // Ignore user onError callback failures
        }
    }

    #nextFrameNumber( payload: ReplayRecording, meta: ReplayFlushMeta ): number
    {
        const explicit = meta.frameNumber ?? payload.fn;

        if( typeof explicit === 'number' && Number.isFinite( explicit ))
        {
            this.#frameSeq = Math.max( this.#frameSeq, explicit );

            return explicit;
        }

        this.#frameSeq += 1;

        return this.#frameSeq;
    }

    #handleFlush( payload: ReplayRecording, meta: ReplayFlushMeta ): Promise<void> | void
    {
        const frameNumber = this.#nextFrameNumber( payload, meta );

        if( meta.isUnload )
        {
            this.#pendingUnloadChunk = { frameNumber : frameNumber, chunk : payload };

            return;
        }

        if( this.#stopping )
        {
            this.#pendingStopChunk = { frameNumber : frameNumber, chunk : payload };

            return;
        }

        if( !this.#active || !this.#config ){ return }

        const requests     = this.#networkRecorder ? this.#networkRecorder.drain() : [];
        const consoleLogs  = this.#consoleRecorder ? this.#consoleRecorder.drain() : [];
        const chunkPayload =
        {
            projectKey  : this.#config.projectKey,
            sessionId   : this.getSessionID(),
            frameNumber : frameNumber,
            sentAt      : Date.now(),
            url         : readCurrentUrl(),
            viewport    : readViewportInfo(),
            dpr         : readDpr(),
            chunk       : payload,
            requests    : requests,
            ...( consoleLogs.length > 0 ? { consoleLogs : consoleLogs } : {})
        };

        return this.#postChunk( `${ this.#config.endPoint }/session/chunk`, chunkPayload );
    }

    #sendIdentifyUser(): Promise<void>
    {
        if( !this.#config ){ return Promise.resolve() }

        return this.#postJson( `${ this.#config.endPoint }/session/identify`, {
            projectKey : this.#config.projectKey,
            sessionId  : this.getSessionID(),
            userId     : this.#userId,
            updatedAt  : Date.now()
        });
    }

    #sendIdentifyMetadata( key: string, value: unknown ): Promise<void>
    {
        if( !this.#config ){ return Promise.resolve() }

        return this.#postJson( `${ this.#config.endPoint }/session/identify`, {
            projectKey : this.#config.projectKey,
            sessionId  : this.getSessionID(),
            ...( this.#userId !== null ? { userId : this.#userId } : {}),
            key        : key,
            value      : value,
            updatedAt  : Date.now()
        });
    }

    #handlePageChange( trigger: RecordPageTrigger ): void
    {
        if( !this.#active || !this.#config ){ return }

        const nextUrl = readCurrentUrl();

        if( nextUrl === this.#lastUrl ){ return }

        const fromUrl = this.#lastUrl;
        this.#lastUrl = nextUrl;

        void this.#postJson( `${ this.#config.endPoint }/session/page`, {
            projectKey : this.#config.projectKey,
            sessionId  : this.getSessionID(),
            timestamp  : Date.now(),
            fromUrl    : fromUrl,
            toUrl      : nextUrl,
            title      : readTitle(),
            viewport   : readViewportInfo(),
            trigger    : trigger
        });
    }

    #handleUnload( reason: 'pagehide' | 'visibilitychange' ): void
    {
        if( !this.#active || !this.#config || this.#unloadSent ){ return }

        this.#unloadSent = true;

        const endedAt     = Date.now();
        const unloadChunk = this.#pendingUnloadChunk;
        this.#pendingUnloadChunk = null;

        const requests    = this.#networkRecorder ? this.#networkRecorder.drain() : [];
        const consoleLogs = this.#consoleRecorder ? this.#consoleRecorder.drain() : [];
        const url         = `${ this.#config.endPoint }/session/end`;
        const json        = this.#serializeUnloadEnd( endedAt, reason, unloadChunk, requests, consoleLogs );

        let sent = false;

        if( typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function' )
        {
            try
            {
                const blob = new Blob([ json ], { type : BEACON_MIME });
                sent       = navigator.sendBeacon( url, blob );
            }
            catch
            {
                sent = false;
            }
        }

        if( !sent )
        {
            const fetchFn = getFetchFn();

            if( !fetchFn ){ return }

            try
            {
                void fetchFn( url, {
                    method    : 'POST',
                    keepalive : true,
                    headers   :
                    {
                        ...this.#config.headers,
                        'Content-Type' : JSON_MIME
                    },
                    body : json
                }).catch(( err: unknown ) => this.#reportError( err ));
            }
            catch( err )
            {
                this.#reportError( err );
            }
        }
    }

    #serializeUnloadEnd(
        endedAt: number,
        reason: string,
        unloadChunk: PendingChunkCapture | null,
        requests: RecordedNetworkRequest[],
        consoleLogs: RecordedConsoleEntry[]
    ): string
    {
        const base =
        {
            projectKey : this.#config!.projectKey,
            sessionId  : this.getSessionID(),
            endedAt    : endedAt,
            durationMs : Math.max( 0, endedAt - this.#startedAt ),
            reason     : reason,
            viewport   : readViewportInfo(),
            dpr        : readDpr()
        };

        const buildJson = (
            chunkCap: PendingChunkCapture | null,
            reqs: RecordedNetworkRequest[],
            logs: RecordedConsoleEntry[]
        ): string =>
            JSON.stringify({
                ...base,
                ...( chunkCap ? { frameNumber : chunkCap.frameNumber, chunk : chunkCap.chunk } : {}),
                ...( reqs.length > 0 ? { requests : reqs } : {}),
                ...( logs.length > 0 ? { consoleLogs : logs } : {})
            });

        let currentReqs = requests;
        let currentLogs = consoleLogs;
        let json        = buildJson( unloadChunk, currentReqs, currentLogs );

        if( measureUtf8Bytes( json ) <= DEFAULT_UNLOAD_BEACON_CAP_BYTES )
        {
            return json;
        }

        // Shed oldest requests and consoleLogs first to respect the 60KB beacon cap
        while(( currentReqs.length > 0 || currentLogs.length > 0 ) && measureUtf8Bytes( json ) > DEFAULT_UNLOAD_BEACON_CAP_BYTES )
        {
            if( currentLogs.length > 0 )
            {
                const nextLogLen = currentLogs.length > 4 ? Math.floor( currentLogs.length / 2 ) : 0;
                currentLogs      = nextLogLen > 0 ? currentLogs.slice( currentLogs.length - nextLogLen ) : [];
            }

            if( currentReqs.length > 0 )
            {
                const nextReqLen = currentReqs.length > 4 ? Math.floor( currentReqs.length / 2 ) : 0;
                currentReqs      = nextReqLen > 0 ? currentReqs.slice( currentReqs.length - nextReqLen ) : [];
            }

            json = buildJson( unloadChunk, currentReqs, currentLogs );
        }

        if( measureUtf8Bytes( json ) <= DEFAULT_UNLOAD_BEACON_CAP_BYTES )
        {
            return json;
        }

        // If the residual chunk itself still exceeds 60KB, drop it so the end beacon succeeds
        return buildJson( null, [], []);
    }

    async #postJson( url: string, body: unknown ): Promise<void>
    {
        const fetchFn = getFetchFn();

        if( !fetchFn || !this.#config ){ return }

        try
        {
            const res = await fetchFn( url, {
                method  : 'POST',
                headers :
                {
                    ...this.#config.headers,
                    'Content-Type' : JSON_MIME
                },
                body : JSON.stringify( body )
            });

            if( !res.ok )
            {
                this.#reportError( new Error( `HTTP ${ res.status }` ));
            }
        }
        catch( err )
        {
            this.#reportError( err );
        }
    }

    async #postChunk( url: string, body: unknown ): Promise<void>
    {
        const fetchFn = getFetchFn();

        if( !fetchFn || !this.#config ){ return }

        try
        {
            const json                         = JSON.stringify( body );
            const headers: { [ key: string ] : string } =
            {
                ...this.#config.headers,
                'Content-Type' : JSON_MIME
            };
            let wireBody: BodyInit = json;

            if( typeof CompressionStream !== 'undefined' )
            {
                try
                {
                    const compressed             = await compressReplayFrame( json );
                    wireBody                     = compressed as unknown as BodyInit;
                    headers[ 'Content-Encoding' ] = 'gzip';
                }
                catch
                {
                    wireBody = json;
                }
            }

            const res = await fetchFn( url, {
                method  : 'POST',
                headers : headers,
                body    : wireBody
            });

            if( !res.ok )
            {
                this.#reportError( new Error( `HTTP ${ res.status }` ));
            }
        }
        catch( err )
        {
            this.#reportError( err );
        }
    }

    #attachListeners(): void
    {
        if( typeof history !== 'undefined' )
        {
            const self = this;

            if( typeof history.pushState === 'function' )
            {
                const origPush       = history.pushState;
                this.#origPushState  = origPush;
                history.pushState    = function patchedPushState( data: unknown, unused: string, url?: string | URL | null ): void
                {
                    origPush.call( this, data, unused, url );
                    self.#handlePageChange( 'pushState' );
                };
            }

            if( typeof history.replaceState === 'function' )
            {
                const origReplace      = history.replaceState;
                this.#origReplaceState = origReplace;
                history.replaceState   = function patchedReplaceState( data: unknown, unused: string, url?: string | URL | null ): void
                {
                    origReplace.call( this, data, unused, url );
                    self.#handlePageChange( 'replaceState' );
                };
            }
        }

        if( typeof window !== 'undefined' )
        {
            this.#onPopState   = () => this.#handlePageChange( 'popstate' );
            this.#onHashChange = () => this.#handlePageChange( 'hashchange' );
            this.#onPageHide   = () => this.#handleUnload( 'pagehide' );

            window.addEventListener( 'popstate', this.#onPopState );
            window.addEventListener( 'hashchange', this.#onHashChange );
            window.addEventListener( 'pagehide', this.#onPageHide );
        }

        if( typeof document !== 'undefined' )
        {
            this.#onVisibilityChange = () =>
            {
                if( document.visibilityState === 'hidden' )
                {
                    this.#handleUnload( 'visibilitychange' );
                }
                else if( document.visibilityState === 'visible' )
                {
                    this.#unloadSent = false;
                }
            };

            document.addEventListener( 'visibilitychange', this.#onVisibilityChange );
        }
    }

    #teardownListeners(): void
    {
        if( typeof history !== 'undefined' )
        {
            if( this.#origPushState )
            {
                history.pushState   = this.#origPushState;
                this.#origPushState = null;
            }

            if( this.#origReplaceState )
            {
                history.replaceState   = this.#origReplaceState;
                this.#origReplaceState = null;
            }
        }

        if( typeof window !== 'undefined' )
        {
            if( this.#onPopState ){ window.removeEventListener( 'popstate', this.#onPopState ) }

            if( this.#onHashChange ){ window.removeEventListener( 'hashchange', this.#onHashChange ) }

            if( this.#onPageHide ){ window.removeEventListener( 'pagehide', this.#onPageHide ) }
        }

        if( typeof document !== 'undefined' && this.#onVisibilityChange )
        {
            document.removeEventListener( 'visibilitychange', this.#onVisibilityChange );
        }

        this.#onPopState         = null;
        this.#onHashChange       = null;
        this.#onPageHide         = null;
        this.#onVisibilityChange = null;
    }
}
