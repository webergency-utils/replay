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
    = 'pushState' | 'replaceState' | 'popstate' | 'hashchange' | 'navigation';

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
            projectKey       : string
            endPoint         : string
            inputMode      ? : RecordInputMode
            recordRequests ? : boolean
            recordConsole  ? : RecordConsoleConfig
            autoStart      ? : boolean
            chunkIntervalMs? : number
            mode           ? : ReplayCaptureMode
            ignoreSelector ? : string
            maskSelector   ? : string
            headers        ? : { [ key: string ] : string }
            persistSession ? : boolean
            sessionTimeoutMs? : number
            onError        ? : ( error: unknown ) => void
        };

type NormalizedConfig
    =
        {
            projectKey       : string
            endPoint         : string
            inputMode        : RecordInputMode
            recordRequests   : boolean
            recordConsole    : ConsoleLogLevel[]
            autoStart        : boolean
            chunkIntervalMs  : number
            mode             : ReplayCaptureMode
            ignoreSelector ? : string
            maskSelector   ? : string
            headers          : { [ key: string ] : string }
            persistSession   : boolean
            sessionTimeoutMs : number
            onError        ? : ( error: unknown ) => void
        };

type PersistedSessionState
    =
        {
            sessionId       : string
            startedAt       : number
            lastActivityAt  : number
            lastFrameNumber : number
            lastUrl         : string
            userId          : string | null
            metadata        : { [ key: string ] : unknown }
        };

type PendingChunkCapture
    =
        {
            frameNumber : number
            chunk       : ReplayRecording
        };

const DEFAULT_CHUNK_INTERVAL_MS  = 5000;
const DEFAULT_SESSION_TIMEOUT_MS = 30 * 60 * 1000;
const SESSION_STORAGE_PREFIX     = '__webergency_replay_session__:';
const JSON_MIME                  = 'application/json';
const BEACON_MIME                = 'text/plain;charset=UTF-8';
const BLOCKED_META_KEYS          = /* @__PURE__ */ new Set<string>([ '__proto__', 'constructor', 'prototype' ]);
const isFin                      = Number.isFinite;
const isArr                      = Array.isArray;
const isNum                      = ( v: unknown ): v is number => typeof v === 'number' && isFin( v );
const nowMs                      = (): number => Date.now();

const BROWSER_RE: ReadonlyArray<[ string, RegExp ]> =
[
    [ 'Edge', /Edg(?:A|iOS)?\/([\d.]+)/ ],
    [ 'Opera', /(?:OPR|Opera)\/([\d.]+)/ ],
    [ 'Firefox', /(?:Firefox|FxiOS)\/([\d.]+)/ ],
    [ 'Chrome', /(?:Chrome|CriOS)\/([\d.]+)/ ],
    [ 'Safari', /Version\/([\d.]+).*Safari/ ]
];

const OS_RE: ReadonlyArray<[ string, RegExp ]> =
[
    [ 'iOS', /(?:iPhone OS|CPU OS|iOS)\s+([\d_]+)/i ],
    [ 'Android', /Android\s+([\d.]+)/i ],
    [ 'Windows', /Windows NT\s+([\d.]+)/i ],
    [ 'macOS', /Mac OS X\s+([\d_]+)/i ],
    [ 'ChromeOS', /CrOS\s+\S+\s+([\d.]+)/i ],
    [ 'Linux', /Linux/i ]
];

let fallbackIdCounter = 0;

function generateSessionId(): string
{
    if( typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ){ return crypto.randomUUID() }

    return `rec_${ Date.now().toString( 36 ) }_${ ( ++fallbackIdCounter ).toString( 36 ) }_${ Math.random().toString( 36 ).slice( 2, 10 ) }`;
}

const readUrl = (): string => ( typeof location !== 'undefined' && location.href ) || '';
const readDoc = ( k: 'referrer' | 'title' ): string => ( typeof document !== 'undefined' && typeof document[ k ] === 'string' ? document[ k ] : '' );

function readDpr(): number
{
    const d = typeof window !== 'undefined' ? window.devicePixelRatio : 1;

    return Number.isFinite( d ) && d > 0 ? d : 1;
}

function readViewport(): RecordViewportInfo
{
    const de = typeof document !== 'undefined' ? document.documentElement : undefined;

    return {
        w : ( typeof window !== 'undefined' ? window.innerWidth : 0 ) || de?.clientWidth || 0,
        h : ( typeof window !== 'undefined' ? window.innerHeight : 0 ) || de?.clientHeight || 0
    };
}

function readScreen(): RecordScreenInfo
{
    const s = typeof screen !== 'undefined' ? screen : undefined;

    return {
        width       : s?.width || 0,
        height      : s?.height || 0,
        availWidth  : s?.availWidth || 0,
        availHeight : s?.availHeight || 0,
        colorDepth  : s?.colorDepth || 0,
        dpr         : readDpr()
    };
}

function matchList( ua: string, list: ReadonlyArray<[ string, RegExp ]> ): [ string, string ]
{
    for( const [ name, re ] of list )
    {
        const m = re.exec( ua );

        if( m ){ return [ name, m[ 1 ] ?? '' ] }
    }

    return [ 'Unknown', '' ];
}

function detectBrowser(): RecordBrowserInfo
{
    const nav               = typeof navigator !== 'undefined' ? navigator : undefined;
    const ua                = nav?.userAgent || '';
    const [ name, version ] = matchList( ua, BROWSER_RE );
    let tz                  = '';

    try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '' }
    catch {}

    return {
        name      : name,
        version   : version,
        userAgent : ua,
        language  : nav?.language || '',
        platform  : nav?.platform || '',
        timezone  : tz
    };
}

function detectDevice(): RecordDeviceInfo
{
    const nav              = typeof navigator !== 'undefined' ? navigator : undefined;
    const ua               = nav?.userAgent || '';
    const [ os, rawVer ]   = matchList( ua, OS_RE );
    const type             = /iPad|Tablet|PlayBook|Silk|(?:Android(?!.*Mobile))/i.test( ua )
        ? 'tablet'
        : ( /Mobi|iPhone|iPod|Android.*Mobile|Windows Phone/i.test( ua ) ? 'mobile' : 'desktop' );

    return {
        type        : type,
        os          : os,
        osVersion   : rawVer.replace( /_/g, '.' ),
        touchPoints : nav?.maxTouchPoints || 0
    };
}

function sanitizeMetaValue( value: unknown, depth: number, seen: WeakSet<object> ): unknown
{
    if( value === null || typeof value === 'string' || typeof value === 'boolean' ){ return value }

    if( typeof value === 'number' ){ return Number.isFinite( value ) ? value : undefined }

    if( typeof value === 'bigint' ){ return String( value ) }

    if( value instanceof Date ){ return Number.isNaN( value.getTime()) ? undefined : value.toISOString() }

    if( typeof value !== 'object' || depth >= 6 || seen.has( value )){ return undefined }

    seen.add( value );

    if( Array.isArray( value ))
    {
        const out: unknown[] = [];

        for( let i = 0, n = Math.min( value.length, 100 ); i < n; i++ )
        {
            const item = sanitizeMetaValue( value[ i ], depth + 1, seen );
            out.push( item === undefined ? null : item );
        }

        seen.delete( value );

        return out;
    }

    const out: { [ key: string ] : unknown } = {};
    let count = 0;

    for( const [ k, v ] of Object.entries( value ))
    {
        if( count >= 50 ){ break }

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

        return cleanPath ? `${ parsed.origin }${ cleanPath }` : `${ parsed.origin }/api/replay`;
    }
    catch
    {
        return trimmed.replace( /\/+$/, '' );
    }
}

function readPersisted( projectKey: string ): PersistedSessionState | null
{
    try
    {
        const raw = typeof window !== 'undefined' ? window.sessionStorage?.getItem( SESSION_STORAGE_PREFIX + projectKey ) : null;
        const p   = raw ? JSON.parse( raw ) as { [ k: string ] : unknown } : null;

        if(
            !p || typeof p !== 'object' || isArr( p )
            || typeof p.sessionId !== 'string' || !p.sessionId
            || !isNum( p.startedAt ) || !isNum( p.lastActivityAt ) || !isNum( p.lastFrameNumber ) || p.lastFrameNumber < 0
            || typeof p.lastUrl !== 'string'
        )
        {
            return null;
        }

        const meta: { [ k: string ] : unknown } = {};

        if( p.metadata && typeof p.metadata === 'object' && !isArr( p.metadata ))
        {
            for( const [ k, v ] of Object.entries( p.metadata ))
            {
                if( !BLOCKED_META_KEYS.has( k )){ meta[ k ] = v }
            }
        }

        return {
            sessionId       : p.sessionId,
            startedAt       : p.startedAt,
            lastActivityAt  : p.lastActivityAt,
            lastFrameNumber : Math.floor( p.lastFrameNumber ),
            lastUrl         : p.lastUrl,
            userId          : typeof p.userId === 'string' ? p.userId : null,
            metadata        : meta
        };
    }
    catch
    {
        return null;
    }
}

function storeOp( projectKey: string, state?: PersistedSessionState ): void
{
    try
    {
        const s = typeof window !== 'undefined' ? window.sessionStorage : null;
        const k = SESSION_STORAGE_PREFIX + projectKey;

        if( state ){ s?.setItem( k, JSON.stringify( state )) }
        else { s?.removeItem( k ) }
    }
    catch
    {
    }
}

function getFetchFn(): typeof fetch | null
{
    if( typeof window !== 'undefined' && typeof window.fetch === 'function' ){ return window.fetch.bind( window ) }

    if( typeof globalThis !== 'undefined' && typeof globalThis.fetch === 'function' ){ return globalThis.fetch.bind( globalThis ) }

    return null;
}

export class Record
{
    #cfg      : NormalizedConfig | null = null;
    #rec      : ReplayRecorder | null = null;
    #net      : NetworkRecorder | null = null;
    #con      : ConsoleRecorder | null = null;
    #sid      : string | null = null;
    #uid      : string | null = null;
    #meta     : { [ key: string ] : unknown } = {};
    #on       = false;
    #ending   = false;
    #ended    = false;
    #t0       = 0;
    #p0       = 0;
    #url      = '';
    #seq      = 0;
    #off      = 0;
    #from     : string | null = null;
    #unloaded = false;
    #uChunk   : PendingChunkCapture | null = null;
    #sChunk   : PendingChunkCapture | null = null;
    #offs     : Array<() => void> = [];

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

        if( this.#on )
        {
            this.#unbind();
            this.#net?.stop();
            this.#con?.stop();
            this.#rec?.stop();
            this.#on = false;
        }

        const projectKey       = config.projectKey.trim();
        const endPoint         = normalizeEndPoint( config.endPoint );
        const inputMode        = config.inputMode ?? 'mask';
        const consoleLevels    = resolveConsoleLevels( config.recordConsole );
        const persistSession   = config.persistSession !== false;
        const sessionTimeoutMs = typeof config.sessionTimeoutMs === 'number' && Number.isFinite( config.sessionTimeoutMs ) && config.sessionTimeoutMs >= 0
            ? config.sessionTimeoutMs
            : DEFAULT_SESSION_TIMEOUT_MS;

        this.#cfg =
        {
            projectKey       : projectKey,
            endPoint         : endPoint,
            inputMode        : inputMode,
            recordRequests   : Boolean( config.recordRequests ),
            recordConsole    : consoleLevels,
            autoStart        : Boolean( config.autoStart ),
            chunkIntervalMs  : config.chunkIntervalMs ?? DEFAULT_CHUNK_INTERVAL_MS,
            mode             : config.mode ?? 'continuous',
            ignoreSelector   : config.ignoreSelector,
            maskSelector     : config.maskSelector,
            headers          : config.headers ? { ...config.headers } : {},
            persistSession   : persistSession,
            sessionTimeoutMs : sessionTimeoutMs,
            onError          : config.onError
        };

        if( this.#ended )
        {
            this.#sid   = null;
            this.#ended = false;
        }

        const stored = persistSession ? readPersisted( projectKey ) : null;

        if( stored && ( Date.now() - stored.lastActivityAt ) <= sessionTimeoutMs )
        {
            this.#sid = stored.sessionId;
            this.#t0  = stored.startedAt;
            this.#off = stored.lastFrameNumber;
            this.#from = stored.lastUrl;

            if( this.#uid === null && stored.userId !== null ){ this.#uid = stored.userId }

            this.#meta = { ...stored.metadata, ...this.#meta };
        }
        else
        {
            this.#t0   = 0;
            this.#off  = 0;
            this.#from = null;
        }

        this.getSessionID();
        this.#seq = 0;

        this.#rec = new ReplayRecorder({
            mode             : this.#cfg.mode,
            chunkIntervalMs  : this.#cfg.chunkIntervalMs,
            maskAllInputs    : inputMode !== 'clearText',
            ignoreSelector   : this.#cfg.ignoreSelector,
            maskSelector     : this.#cfg.maskSelector,
            onTransportError : this.#cfg.onError,
            onFlush          : ( payload: ReplayRecording, meta: ReplayFlushMeta ) => this.#flush( payload, meta )
        });

        this.#net = this.#cfg.recordRequests ? new NetworkRecorder({ ignoreUrlPrefix : endPoint }) : null;
        this.#con = consoleLevels.length > 0 ? new ConsoleRecorder({ levels : consoleLevels }) : null;

        if( this.#cfg.autoStart ){ this.start() }

        return this;
    }

    start(): void
    {
        if( !this.#cfg || !this.#rec ){ throw new Error( 'Record.init must be called before Record.start' ) }

        if( this.#on ){ return }

        const now      = Date.now();
        this.#on       = true;
        this.#ending   = false;
        this.#ended    = false;
        this.#unloaded = false;
        this.#uChunk   = null;
        this.#sChunk   = null;
        this.#p0       = now;
        this.#url      = readUrl();

        this.#rec.start();
        this.#net?.start();
        this.#con?.start();
        this.#bind();

        if( this.#from !== null )
        {
            const fromUrl = this.#from;
            this.#from    = null;

            if( this.#t0 <= 0 ){ this.#t0 = now }

            this.#save();
            void this.#post( '/session/page', {
                projectKey : this.#cfg.projectKey,
                sessionId  : this.getSessionID(),
                timestamp  : now,
                fromUrl    : fromUrl,
                toUrl      : this.#url,
                title      : readDoc( 'title' ),
                viewport   : readViewport(),
                trigger    : 'navigation'
            });

            return;
        }

        this.#t0 = now;
        this.#save( 0 );

        void this.#post( '/session/start', {
            projectKey : this.#cfg.projectKey,
            sessionId  : this.getSessionID(),
            userId     : this.#uid,
            metadata   : { ...this.#meta },
            startedAt  : now,
            url        : this.#url,
            referrer   : readDoc( 'referrer' ),
            title      : readDoc( 'title' ),
            browser    : detectBrowser(),
            device     : detectDevice(),
            screen     : readScreen(),
            viewport   : readViewport()
        });
    }

    setUserID( userId: string | null ): this
    {
        this.#uid = userId === null ? null : String( userId );

        if( this.#on && this.#cfg )
        {
            this.#save();
            void this.#ident({ userId : this.#uid });
        }

        return this;
    }

    setMetadata( key: string, value: unknown ): this
    {
        if( typeof key !== 'string' ){ return this }

        const k = key.trim();

        if( !k || BLOCKED_META_KEYS.has( k )){ return this }

        const raw = sanitizeMetaValue( value, 0, new WeakSet<object>());
        const val = raw === undefined ? null : raw;

        this.#meta[ k ] = val;

        if( this.#on && this.#cfg )
        {
            this.#save();
            void this.#ident({
                ...( this.#uid !== null ? { userId : this.#uid } : {}),
                key   : k,
                value : val
            });
        }

        return this;
    }

    getSessionID(): string
    {
        if( !this.#sid ){ this.#sid = generateSessionId() }

        return this.#sid;
    }

    async stop(): Promise<void>
    {
        if( !this.#on || !this.#cfg || !this.#rec ){ return }

        this.#on     = false;
        this.#ending = true;
        this.#ended  = true;
        this.#sChunk = null;

        storeOp( this.#cfg.projectKey );
        this.#unbind();

        const requests    = this.#net ? this.#net.drain() : [];
        this.#net?.stop();
        const consoleLogs = this.#con ? this.#con.drain() : [];
        this.#con?.stop();

        try
        {
            await ( this.#cfg.mode === 'ring-buffer' ? this.#rec.flushClip() : this.#rec.flushChunk());
        }
        catch( err )
        {
            this.#err( err );
        }
        finally
        {
            this.#ending = false;
            this.#rec.stop();
        }

        const endedAt   = nowMs();
        const stopChunk = this.#sChunk as PendingChunkCapture | null;
        this.#sChunk    = null;

        await this.#post( '/session/end', this.#endBody( endedAt, 'stop', stopChunk, requests, consoleLogs ));
    }

    #endBody(
        endedAt: number,
        reason: string,
        c: PendingChunkCapture | null,
        r: RecordedNetworkRequest[],
        l: RecordedConsoleEntry[]
    ): { [ key: string ] : unknown }
    {
        return {
            projectKey : this.#cfg!.projectKey,
            sessionId  : this.getSessionID(),
            endedAt    : endedAt,
            durationMs : Math.max( 0, endedAt - this.#t0 ),
            reason     : reason,
            viewport   : readViewport(),
            dpr        : readDpr(),
            ...( c ? { frameNumber : c.frameNumber, chunk : c.chunk } : {}),
            ...( r.length > 0 ? { requests : r } : {}),
            ...( l.length > 0 ? { consoleLogs : l } : {})
        };
    }

    #err( err: unknown ): void
    {
        if( !this.#cfg?.onError ){ return }

        try { this.#cfg.onError( err ) }
        catch {}
    }

    #save( lastFrameNumber?: number ): void
    {
        if( !this.#cfg?.persistSession ){ return }

        storeOp( this.#cfg.projectKey, {
            sessionId       : this.getSessionID(),
            startedAt       : this.#t0 || Date.now(),
            lastActivityAt  : Date.now(),
            lastFrameNumber : lastFrameNumber ?? ( this.#off + this.#seq ),
            lastUrl         : this.#url || readUrl(),
            userId          : this.#uid,
            metadata        : { ...this.#meta }
        });
    }

    #nextFn( payload: ReplayRecording, meta: ReplayFlushMeta ): number
    {
        const explicit = meta.frameNumber ?? payload.fn;

        if( typeof explicit === 'number' && Number.isFinite( explicit ))
        {
            this.#seq = Math.max( this.#seq, explicit );

            return this.#off + explicit;
        }

        return this.#off + ( ++this.#seq );
    }

    #flush( payload: ReplayRecording, meta: ReplayFlushMeta ): Promise<void> | void
    {
        const fn      = this.#nextFn( payload, meta );
        const sid     = this.getSessionID();
        const shiftMs = this.#t0 > 0 ? Math.max( 0, this.#p0 - this.#t0 ) : 0;
        const nextSo  = Math.round(( payload.so ?? 0 ) + shiftMs );
        const chunk   : ReplayRecording =
        {
            ...payload,
            sid : sid,
            fn  : fn,
            ...( nextSo !== 0 ? { so : nextSo } : {})
        };

        if( meta.isUnload )
        {
            this.#uChunk = { frameNumber : fn, chunk : chunk };
            this.#save( fn );

            return;
        }

        if( this.#ending )
        {
            this.#sChunk = { frameNumber : fn, chunk : chunk };

            return;
        }

        if( !this.#on || !this.#cfg ){ return }

        this.#save( fn );

        const requests    = this.#net ? this.#net.drain() : [];
        const consoleLogs = this.#con ? this.#con.drain() : [];

        return this.#post( '/session/chunk', {
            projectKey  : this.#cfg.projectKey,
            sessionId   : sid,
            frameNumber : fn,
            sentAt      : Date.now(),
            url         : readUrl(),
            viewport    : readViewport(),
            dpr         : readDpr(),
            chunk       : chunk,
            requests    : requests,
            ...( consoleLogs.length > 0 ? { consoleLogs : consoleLogs } : {})
        }, true );
    }

    #ident( extra: { [ key: string ] : unknown } ): Promise<void>
    {
        if( !this.#cfg ){ return Promise.resolve() }

        return this.#post( '/session/identify', {
            projectKey : this.#cfg.projectKey,
            sessionId  : this.getSessionID(),
            ...extra,
            updatedAt  : Date.now()
        });
    }

    #page( trigger: RecordPageTrigger ): void
    {
        if( !this.#on || !this.#cfg ){ return }

        const nextUrl = readUrl();

        if( nextUrl === this.#url ){ return }

        const fromUrl = this.#url;
        this.#url     = nextUrl;
        this.#save();

        void this.#post( '/session/page', {
            projectKey : this.#cfg.projectKey,
            sessionId  : this.getSessionID(),
            timestamp  : Date.now(),
            fromUrl    : fromUrl,
            toUrl      : nextUrl,
            title      : readDoc( 'title' ),
            viewport   : readViewport(),
            trigger    : trigger
        });
    }

    #unload( reason: 'pagehide' | 'visibilitychange' ): void
    {
        if( !this.#on || !this.#cfg || this.#unloaded ){ return }

        this.#unloaded = true;
        this.#save();

        const endedAt = Date.now();
        const uChunk  = this.#uChunk;
        this.#uChunk  = null;

        const reqs = this.#net ? this.#net.drain() : [];
        const logs = this.#con ? this.#con.drain() : [];
        const url  = `${ this.#cfg.endPoint }/session/end`;
        const json = this.#serEnd( endedAt, reason, uChunk, reqs, logs );
        let sent   = false;

        if( typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function' )
        {
            try { sent = navigator.sendBeacon( url, new Blob([ json ], { type : BEACON_MIME })) }
            catch { sent = false }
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
                    headers   : { ...this.#cfg.headers, 'Content-Type' : JSON_MIME },
                    body      : json
                }).catch(( err: unknown ) => this.#err( err ));
            }
            catch( err )
            {
                this.#err( err );
            }
        }
    }

    #serEnd(
        endedAt: number,
        reason: string,
        uChunk: PendingChunkCapture | null,
        reqs: RecordedNetworkRequest[],
        logs: RecordedConsoleEntry[]
    ): string
    {
        const build = ( c: PendingChunkCapture | null, r: RecordedNetworkRequest[], l: RecordedConsoleEntry[] ): string =>
            JSON.stringify( this.#endBody( endedAt, reason, c, r, l ));

        let curR = reqs;
        let curL = logs;
        let json = build( uChunk, curR, curL );

        if( measureUtf8Bytes( json ) <= DEFAULT_UNLOAD_BEACON_CAP_BYTES ){ return json }

        while(( curR.length > 0 || curL.length > 0 ) && measureUtf8Bytes( json ) > DEFAULT_UNLOAD_BEACON_CAP_BYTES )
        {
            if( curL.length > 0 ){ curL = curL.length > 4 ? curL.slice( curL.length - Math.floor( curL.length / 2 )) : [] }

            if( curR.length > 0 ){ curR = curR.length > 4 ? curR.slice( curR.length - Math.floor( curR.length / 2 )) : [] }

            json = build( uChunk, curR, curL );
        }

        return measureUtf8Bytes( json ) <= DEFAULT_UNLOAD_BEACON_CAP_BYTES ? json : build( null, [], []);
    }

    async #post( path: string, body: unknown, gzip = false ): Promise<void>
    {
        const fetchFn = getFetchFn();

        if( !fetchFn || !this.#cfg ){ return }

        try
        {
            const json    = JSON.stringify( body );
            const headers : { [ key: string ] : string } = { ...this.#cfg.headers, 'Content-Type' : JSON_MIME };
            let wireBody  : BodyInit = json;

            if( gzip && typeof CompressionStream !== 'undefined' )
            {
                try
                {
                    wireBody                      = await compressReplayFrame( json ) as unknown as BodyInit;
                    headers[ 'Content-Encoding' ] = 'gzip';
                }
                catch
                {
                    wireBody = json;
                }
            }

            const res = await fetchFn( this.#cfg.endPoint + path, { method : 'POST', headers : headers, body : wireBody });

            if( !res.ok ){ this.#err( new Error( `HTTP ${ res.status }` )) }
        }
        catch( err )
        {
            this.#err( err );
        }
    }

    #bind(): void
    {
        const add = ( target: EventTarget | undefined, ev: string, fn: () => void ): void =>
        {
            if( !target ){ return }

            target.addEventListener( ev, fn );
            this.#offs.push(() => target.removeEventListener( ev, fn ));
        };

        if( typeof history !== 'undefined' )
        {
            const self = this;

            for( const m of [ 'pushState', 'replaceState' ] as const )
            {
                const orig = history[ m ];

                if( typeof orig !== 'function' ){ continue }

                history[ m ] = function patched( data: unknown, unused: string, url?: string | URL | null ): void
                {
                    orig.call( this, data, unused, url );
                    self.#page( m );
                };
                this.#offs.push(() => { history[ m ] = orig });
            }
        }

        if( typeof window !== 'undefined' )
        {
            add( window, 'popstate', () => this.#page( 'popstate' ));
            add( window, 'hashchange', () => this.#page( 'hashchange' ));
            add( window, 'pagehide', () => this.#unload( 'pagehide' ));
        }

        if( typeof document !== 'undefined' )
        {
            add( document, 'visibilitychange', () =>
            {
                if( document.visibilityState === 'hidden' ){ this.#unload( 'visibilitychange' ) }
                else if( document.visibilityState === 'visible' ){ this.#unloaded = false }
            });
        }
    }

    #unbind(): void
    {
        for( const fn of this.#offs.splice( 0 )){ fn() }
    }
}
