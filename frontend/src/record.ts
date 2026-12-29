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

export type RecordStartStrategy
    = 'idle' | 'after-load' | 'immediate';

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
            startStrategy ? : RecordStartStrategy
            chunkIntervalMs? : number
            mode          ? : ReplayCaptureMode
            ignoreSelector? : string
            maskSelector  ? : string
            noAnimSelector? : string
            headers       ? : { [ key: string ] : string }
            persistSession? : boolean
            sessionTimeoutMs? : number
            onError       ? : ( error: unknown ) => void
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
            startStrategy    : RecordStartStrategy
            chunkIntervalMs  : number
            mode             : ReplayCaptureMode
            ignoreSelector ? : string
            maskSelector   ? : string
            noAnimSelector ? : string
            headers          : { [ key: string ] : string }
            persistSession   : boolean
            sessionTimeoutMs : number
            onError        ? : ( error: unknown ) => void
        };

type PersistedSessionState
    =
        {
            sessionId       : string
            tabId           : string
            startedAt       : number
            lastActivityAt  : number
            lastFrameNumber : number
            lastUrl         : string
            userId          : string | null
            metadata        : { [ key: string ] : unknown }
            handoffAt     ? : number
        };

type PendingChunkCapture
    =
        {
            frameNumber : number
            chunk       : ReplayRecording
        };

const DEFAULT_CHUNK_INTERVAL_MS  = 5000;
const DEFAULT_SESSION_TIMEOUT_MS = 30 * 60 * 1000;
const HANDOFF_TTL_MS             = 60000;
const SAVE_DEBOUNCE_MS           = 500;
const MAX_KEEPALIVE_BYTES        = 65536;
const MAX_END_URL_CHARS          = 2048;
const MAX_URL_CHARS              = 4096;
const MAX_TITLE_CHARS            = 1024;
const MAX_META_KEY_CHARS         = 256;
const MAX_ITEMS_PER_REQUEST      = 500;
const SESSION_STORAGE_PREFIX     = '__webergency_replay_session__:';

function clipText( value: string, maxLen: number ): string
{
    return value.length > maxLen ? value.slice( 0, maxLen ) : value;
}

function capItems<T>( items: T[] ): T[]
{
    return items.length > MAX_ITEMS_PER_REQUEST ? items.slice( -MAX_ITEMS_PER_REQUEST ) : items;
}
const WINDOW_TAB_RE              = /__wrep_tab:([a-zA-Z0-9_-]+)__/;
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

function getOrCreateTabId(): string
{
    if( typeof window === 'undefined' ){ return 'default' }

    try
    {
        const cur = window.name || '';
        const m   = WINDOW_TAB_RE.exec( cur );

        if( m?.[ 1 ] ){ return m[ 1 ] }

        const id    = generateSessionId().replace( /[^a-zA-Z0-9_-]/g, '' );
        window.name = cur ? `${ cur } __wrep_tab:${ id }__` : `__wrep_tab:${ id }__`;

        return id;
    }
    catch
    {
        return 'default';
    }
}

function isDocPrerendering(): boolean
{
    return typeof document !== 'undefined'
        && Boolean(( document as Document & { prerendering? : boolean }).prerendering );
}

function peekPersistedSessionId( projectKey: string, timeoutMs: number ): string | null
{
    try
    {
        const raw = typeof window !== 'undefined' ? window.sessionStorage?.getItem( SESSION_STORAGE_PREFIX + projectKey ) : null;
        const p   = raw ? JSON.parse( raw ) as { [ k: string ] : unknown } : null;

        if(
            !p || typeof p !== 'object' || isArr( p )
            || typeof p.sessionId !== 'string' || !p.sessionId
            || !isNum( p.lastActivityAt ) || ( Date.now() - p.lastActivityAt ) > timeoutMs
        )
        {
            return null;
        }

        return p.sessionId;
    }
    catch
    {
        return null;
    }
}

function readPersisted( projectKey: string, tabId: string, allowPrerender = false ): PersistedSessionState | null
{
    try
    {
        const raw = typeof window !== 'undefined' ? window.sessionStorage?.getItem( SESSION_STORAGE_PREFIX + projectKey ) : null;
        const p   = raw ? JSON.parse( raw ) as { [ k: string ] : unknown } : null;

        if( !p || typeof p !== 'object' || isArr( p )){ return null }

        const sameTab   = p.tabId === tabId;
        const ageMs     = isNum( p.handoffAt ) && p.handoffAt > 0 ? Date.now() - p.handoffAt : Infinity;
        const handedOff = ageMs >= -5000 && ageMs <= HANDOFF_TTL_MS;

        if(
            typeof p.sessionId !== 'string' || !p.sessionId
            || ( !sameTab && !handedOff && !allowPrerender )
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
            tabId           : tabId,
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
    #cfg         : NormalizedConfig | null = null;
    #tabId       = '';
    #rec         : ReplayRecorder | null = null;
    #net         : NetworkRecorder | null = null;
    #con         : ConsoleRecorder | null = null;
    #sid         : string | null = null;
    #recSid      : string | null = null;
    #uid         : string | null = null;
    #meta        : { [ key: string ] : unknown } = {};
    #on          = false;
    #recStarted  = false;
    #stopping    = false;
    #stopPromise : Promise<void> | null = null;
    #ending      = false;
    #ended       = false;
    #t0          = 0;
    #p0          = 0;
    #url         = '';
    #seq         = 0;
    #off         = 0;
    #from        : string | null = null;
    #unloaded    = false;
    #pageHidden  = false;
    #uChunks     : PendingChunkCapture[] = [];
    #sChunks     : PendingChunkCapture[] = [];
    #pendReqs    : RecordedNetworkRequest[] = [];
    #pendLogs    : RecordedConsoleEntry[] = [];
    #identDirty  = false;
    #inFlight    = new Set<Promise<void>>();
    #saveTimer    : ReturnType<typeof setTimeout> | null = null;
    #handoffAt    = 0;
    #handoffTimer : ReturnType<typeof setTimeout> | null = null;
    #savedFn              : number | undefined = undefined;
    #cancelBoot           : (() => void ) | null = null;
    #prerenderDeferred    = false;
    #prerenderStartQueued = false;
    #cancelPrerender      : (() => void ) | null = null;
    #offs                 : Array<() => void> = [];
    #unloadOffs  : Array<() => void> = [];
    #recFirst    = false;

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

        const prevCfg = this.#cfg;
        const wasOn   = this.#on;

        this.#cancelPendingBoot();
        this.#cancelPendingPrerender();
        this.#clearSaveTimer();
        this.#prerenderDeferred    = false;
        this.#prerenderStartQueued = false;

        if( this.#on )
        {
            this.#unbind();
            this.#net?.stop();

            if( this.#recFirst || !this.#recStarted ){ this.#con?.stop() }

            if( this.#recStarted )
            {
                this.#rec?.stop();

                if( !this.#recFirst ){ this.#con?.stop() }
            }

            this.#on         = false;
            this.#recStarted = false;
        }

        if( prevCfg !== null )
        {
            if( wasOn ){ storeOp( prevCfg.projectKey ) }

            this.#sid    = null;
            this.#uid    = null;
            this.#meta   = {};
            this.#ending = false;
            this.#ended  = false;
        }
        else if( this.#ended )
        {
            this.#sid   = null;
            this.#ended = false;
        }

        this.#recSid     = null;
        this.#unloaded   = false;
        this.#pageHidden = false;
        this.#handoffAt  = 0;
        this.#clearHandoffTimer();
        this.#recFirst   = false;
        this.#uChunks    = [];
        this.#sChunks    = [];
        this.#pendReqs   = [];
        this.#pendLogs   = [];
        this.#savedFn    = undefined;

        const projectKey       = config.projectKey.trim();
        const endPoint         = normalizeEndPoint( config.endPoint );
        const inputMode        = config.inputMode ?? 'mask';
        const startStrategy    = config.startStrategy ?? 'idle';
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
            startStrategy    : startStrategy,
            chunkIntervalMs  : config.chunkIntervalMs ?? DEFAULT_CHUNK_INTERVAL_MS,
            mode             : config.mode ?? 'continuous',
            ignoreSelector   : config.ignoreSelector,
            maskSelector     : config.maskSelector,
            noAnimSelector   : config.noAnimSelector,
            headers          : config.headers ? { ...config.headers } : {},
            persistSession   : persistSession,
            sessionTimeoutMs : sessionTimeoutMs,
            onError          : config.onError
        };

        if( isDocPrerendering())
        {
            this.#prerenderDeferred = true;
            this.#t0                = 0;
            this.#off               = 0;
            this.#from              = null;
            this.#seq               = 0;
            this.#armPrerenderListener();
        }
        else
        {
            this.#restorePersistedSession( false );
        }

        this.#rec = new ReplayRecorder({
            mode             : this.#cfg.mode,
            chunkIntervalMs  : this.#cfg.chunkIntervalMs,
            maskAllInputs    : inputMode !== 'clearText',
            ignoreSelector   : this.#cfg.ignoreSelector,
            maskSelector     : this.#cfg.maskSelector,
            ...( this.#cfg.noAnimSelector !== undefined ? { noAnimSelector : this.#cfg.noAnimSelector } : {}),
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

        if( this.#on || this.#stopping ){ return }

        if( this.#ended )
        {
            this.#sid   = null;
            this.#off   = 0;
            this.#seq   = 0;
            this.#t0    = 0;
            this.#from  = null;
            this.#ended = false;
        }

        if( isDocPrerendering())
        {
            this.#prerenderDeferred    = true;
            this.#prerenderStartQueued = true;
            this.#armPrerenderListener();

            return;
        }

        if( this.#prerenderDeferred )
        {
            this.#cancelPendingPrerender();
            this.#prerenderDeferred    = false;
            this.#prerenderStartQueued = false;
            this.#restorePersistedSession( true );
        }

        const now        = Date.now();
        this.#on         = true;
        this.#recStarted = false;
        this.#ending     = false;
        this.#ended      = false;
        this.#unloaded   = false;
        this.#pageHidden = false;
        this.#handoffAt  = 0;
        this.#clearHandoffTimer();
        this.#recSid     = null;
        this.#recFirst   = this.#cfg.startStrategy === 'immediate';
        this.#uChunks    = [];
        this.#sChunks    = [];
        this.#pendReqs   = [];
        this.#pendLogs   = [];
        this.#savedFn    = undefined;
        this.#p0         = now;
        this.#url        = clipText( readUrl(), MAX_URL_CHARS );

        if( this.#recFirst )
        {
            this.#recStarted = true;
            this.#rec.start();
        }

        this.#net?.start();
        this.#con?.start();
        this.#bind();

        if( !this.#recFirst ){ this.#scheduleBoot() }

        if( this.#from !== null )
        {
            const fromUrl = this.#from;
            this.#from    = null;

            if( this.#t0 <= 0 ){ this.#t0 = now }

            this.#save( undefined, true );
            void this.#post( '/session/page', {
                projectKey : this.#cfg.projectKey,
                sessionId  : this.getSessionID(),
                timestamp  : now,
                fromUrl    : clipText( fromUrl, MAX_URL_CHARS ),
                toUrl      : this.#url,
                title      : clipText( readDoc( 'title' ), MAX_TITLE_CHARS ),
                viewport   : readViewport(),
                trigger    : 'navigation'
            });

            if( this.#identDirty )
            {
                this.#identDirty = false;
                void this.#ident({
                    userId   : this.#uid,
                    metadata : { ...this.#meta }
                });
            }

            return;
        }

        this.#identDirty = false;
        this.#t0         = now;
        this.#save( 0, true );

        void this.#post( '/session/start', {
            projectKey : this.#cfg.projectKey,
            sessionId  : this.getSessionID(),
            userId     : this.#uid,
            metadata   : { ...this.#meta },
            startedAt  : now,
            url        : this.#url,
            referrer   : clipText( readDoc( 'referrer' ), MAX_URL_CHARS ),
            title      : clipText( readDoc( 'title' ), MAX_TITLE_CHARS ),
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
        else
        {
            this.#identDirty = true;
        }

        return this;
    }

    setMetadata( key: string, value: unknown ): this
    {
        if( typeof key !== 'string' ){ return this }

        const k = key.trim();

        if( !k || k.length > MAX_META_KEY_CHARS || k.startsWith( '$' ) || k.includes( '.' ) || BLOCKED_META_KEYS.has( k )){ return this }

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
        else
        {
            this.#identDirty = true;
        }

        return this;
    }

    getSessionID(): string
    {
        if( !this.#sid && this.#prerenderDeferred )
        {
            if( this.#cfg?.persistSession )
            {
                const peeked = peekPersistedSessionId( this.#cfg.projectKey, this.#cfg.sessionTimeoutMs );

                if( peeked ){ return peeked }
            }

            return '';
        }

        if( !this.#sid ){ this.#sid = generateSessionId() }

        return this.#sid;
    }

    async stop(): Promise<void>
    {
        if( this.#stopPromise ){ return this.#stopPromise }

        if( this.#prerenderDeferred || this.#prerenderStartQueued )
        {
            this.#prerenderStartQueued = false;
        }

        if( !this.#on || !this.#cfg || !this.#rec ){ return }

        this.#stopPromise = this.#runStop();

        return this.#stopPromise;
    }

    async #runStop(): Promise<void>
    {
        const cfg      = this.#cfg!;
        const rec      = this.#rec!;
        this.#stopping = true;
        this.#on       = false;
        this.#ended    = true;
        this.#sChunks  = [];

        this.#cancelPendingBoot();
        this.#cancelPendingPrerender();
        this.#clearSaveTimer();
        this.#prerenderDeferred    = false;
        this.#prerenderStartQueued = false;
        storeOp( cfg.projectKey );
        this.#unbind();

        const requests    = [ ...this.#pendReqs.splice( 0 ), ...( this.#net ? this.#net.drain() : []) ];
        this.#net?.stop();
        const consoleLogs = [ ...this.#pendLogs.splice( 0 ), ...( this.#con ? this.#con.drain() : []) ];

        if( this.#recFirst || !this.#recStarted ){ this.#con?.stop() }

        try
        {
            while( this.#inFlight.size > 0 )
            {
                await Promise.allSettled([ ...this.#inFlight ]);
            }

            if( this.#recStarted )
            {
                this.#ending = true;

                try
                {
                    await ( cfg.mode === 'ring-buffer' ? rec.flushClip() : rec.flushChunk());
                }
                catch( err )
                {
                    this.#err( err );
                }
                finally
                {
                    this.#ending = false;
                    rec.stop();
                    this.#recStarted = false;

                    if( !this.#recFirst ){ this.#con?.stop() }
                }
            }

            const endedAt    = nowMs();
            const stopChunks = [ ...this.#uChunks.splice( 0 ), ...this.#sChunks.splice( 0 ) ];

            if( stopChunks.length > 1 )
            {
                for( let i = 0; i < stopChunks.length - 1; i++ )
                {
                    const sc = stopChunks[ i ]!;

                    await this.#post( '/session/chunk', {
                        projectKey  : cfg.projectKey,
                        sessionId   : this.getSessionID(),
                        frameNumber : sc.frameNumber,
                        sentAt      : endedAt,
                        url         : clipText( this.#url || readUrl(), MAX_URL_CHARS ),
                        viewport    : readViewport(),
                        dpr         : readDpr(),
                        chunk       : sc.chunk,
                        requests    : []
                    }, true );
                }
            }

            if( this.#pendReqs.length > 0 ){ requests.push( ...this.#pendReqs.splice( 0 )) }

            if( this.#pendLogs.length > 0 ){ consoleLogs.push( ...this.#pendLogs.splice( 0 )) }

            if( this.#con )
            {
                const tailLogs = this.#con.drain();

                if( tailLogs.length > 0 ){ consoleLogs.push( ...tailLogs ) }
            }

            const finalChunk = stopChunks.length > 0 ? stopChunks[ stopChunks.length - 1 ]! : null;

            await this.#post( '/session/end', this.#endBody( endedAt, 'stop', finalChunk, [], capItems( requests ), capItems( consoleLogs )));
        }
        finally
        {
            this.#ending      = false;
            this.#stopping    = false;
            this.#stopPromise = null;
        }
    }

    #scheduleBoot(): void
    {
        if( !this.#on || !this.#cfg || !this.#rec || this.#recStarted ){ return }

        this.#cancelPendingBoot();

        const strategy  = this.#cfg.startStrategy;
        const targetRec = this.#rec;

        const boot = (): void =>
        {
            this.#cancelBoot = null;

            if( !this.#on || this.#stopping || this.#ended || this.#rec !== targetRec || this.#recStarted ){ return }

            this.#recStarted = true;
            targetRec.start();
            this.#bindUnload();
        };

        if( strategy === 'immediate' )
        {
            boot();

            return;
        }

        if( strategy === 'after-load' )
        {
            if( typeof document === 'undefined' || document.readyState === 'complete' || typeof window === 'undefined' )
            {
                boot();

                return;
            }

            const onLoad = (): void =>
            {
                window.removeEventListener( 'load', onLoad );
                boot();
            };

            window.addEventListener( 'load', onLoad );
            this.#cancelBoot = (): void => window.removeEventListener( 'load', onLoad );

            return;
        }

        const w = typeof window !== 'undefined' ? window : undefined;

        if( w && typeof w.requestIdleCallback === 'function' )
        {
            const id         = w.requestIdleCallback( boot );
            this.#cancelBoot = (): void => w.cancelIdleCallback?.( id );

            return;
        }

        const timerId    = setTimeout( boot, 1 );
        this.#cancelBoot = (): void => clearTimeout( timerId );
    }

    #cancelPendingBoot(): void
    {
        if( this.#cancelBoot )
        {
            this.#cancelBoot();
            this.#cancelBoot = null;
        }
    }

    #cancelPendingPrerender(): void
    {
        if( this.#cancelPrerender )
        {
            this.#cancelPrerender();
            this.#cancelPrerender = null;
        }
    }

    #restorePersistedSession( allowPrerender: boolean ): void
    {
        if( !this.#cfg ){ return }

        const { projectKey, persistSession, sessionTimeoutMs } = this.#cfg;
        this.#tabId  = persistSession ? getOrCreateTabId() : '';
        const stored = persistSession ? readPersisted( projectKey, this.#tabId, allowPrerender ) : null;

        if( stored && ( Date.now() - stored.lastActivityAt ) <= sessionTimeoutMs )
        {
            this.#sid  = stored.sessionId;
            this.#t0   = stored.startedAt;
            this.#off  = stored.lastFrameNumber;
            this.#from = stored.lastUrl;

            if( this.#uid === null && stored.userId !== null ){ this.#uid = stored.userId }

            this.#meta = { ...stored.metadata, ...this.#meta };
            storeOp( projectKey, stored );
        }
        else
        {
            this.#t0   = 0;
            this.#off  = 0;
            this.#from = null;
        }

        this.getSessionID();
        this.#seq = 0;
    }

    #armPrerenderListener(): void
    {
        if( this.#cancelPrerender || typeof document === 'undefined' ){ return }

        const onActivated = (): void =>
        {
            this.#cancelPendingPrerender();

            if( !this.#prerenderDeferred || !this.#cfg || this.#stopping ){ return }

            const shouldStart          = this.#prerenderStartQueued;
            this.#prerenderDeferred    = false;
            this.#prerenderStartQueued = false;
            this.#restorePersistedSession( true );

            if( shouldStart ){ this.start() }
        };

        document.addEventListener( 'prerenderingchange', onActivated );
        this.#cancelPrerender = (): void => document.removeEventListener( 'prerenderingchange', onActivated );
    }

    #endBody(
        endedAt: number,
        reason: string,
        c: PendingChunkCapture | null,
        extra: PendingChunkCapture[],
        r: RecordedNetworkRequest[],
        l: RecordedConsoleEntry[],
        includeUrl = true
    ): { [ key: string ] : unknown }
    {
        const rawUrl = this.#url || readUrl();
        const url    = rawUrl.length > MAX_END_URL_CHARS ? rawUrl.slice( 0, MAX_END_URL_CHARS ) : rawUrl;

        return {
            projectKey : this.#cfg!.projectKey,
            sessionId  : this.getSessionID(),
            endedAt    : endedAt,
            durationMs : Math.max( 0, endedAt - this.#t0 ),
            reason     : reason,
            ...( includeUrl && url ? { url : url } : {}),
            viewport   : readViewport(),
            dpr        : readDpr(),
            ...( c ? { frameNumber : c.frameNumber, chunk : c.chunk } : {}),
            ...( extra.length > 0 ? { chunks : extra.map(( item ) => item.chunk ) } : {}),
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

    #clearHandoffTimer( resetHandoff = true ): void
    {
        if( this.#handoffTimer !== null )
        {
            clearTimeout( this.#handoffTimer );
            this.#handoffTimer = null;

            if( resetHandoff && !this.#pageHidden ){ this.#handoffAt = 0 }
        }
    }

    #clearSaveTimer( preserveHandoff = false ): void
    {
        this.#clearHandoffTimer( !preserveHandoff );

        if( this.#saveTimer !== null )
        {
            clearTimeout( this.#saveTimer );
            this.#saveTimer = null;
        }
    }

    #writeSaved(): void
    {
        if( !this.#cfg?.persistSession || this.#ended || this.#stopping ){ return }

        storeOp( this.#cfg.projectKey, {
            sessionId       : this.getSessionID(),
            tabId           : this.#tabId,
            startedAt       : this.#t0 || Date.now(),
            lastActivityAt  : Date.now(),
            lastFrameNumber : this.#savedFn ?? ( this.#off + this.#seq ),
            lastUrl         : this.#url || readUrl(),
            userId          : this.#uid,
            metadata        : { ...this.#meta },
            ...( this.#handoffAt > 0 ? { handoffAt : this.#handoffAt } : {})
        });
    }

    #save( lastFrameNumber?: number, immediate = false, preserveHandoff = false ): void
    {
        if( !this.#cfg?.persistSession ){ return }

        if( lastFrameNumber !== undefined ){ this.#savedFn = lastFrameNumber }

        if( immediate )
        {
            this.#clearSaveTimer( preserveHandoff );
            this.#writeSaved();

            return;
        }

        if( this.#saveTimer !== null ){ return }

        this.#saveTimer = setTimeout(() =>
        {
            this.#saveTimer = null;
            this.#writeSaved();
        }, SAVE_DEBOUNCE_MS );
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
        if( payload.sid )
        {
            if( this.#recSid !== null && payload.sid !== this.#recSid )
            {
                this.#off += this.#seq;
                this.#seq  = 0;
            }

            this.#recSid = payload.sid;
        }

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
            this.#uChunks.push({ frameNumber : fn, chunk : chunk });
            this.#save( fn );

            return;
        }

        if( this.#ending )
        {
            this.#sChunks.push({ frameNumber : fn, chunk : chunk });

            return;
        }

        if(( !this.#on && !this.#stopping ) || !this.#cfg ){ return }

        this.#save( fn );

        const requests    = capItems([ ...this.#pendReqs.splice( 0 ), ...( this.#net ? this.#net.drain() : []) ]);
        const consoleLogs = capItems([ ...this.#pendLogs.splice( 0 ), ...( this.#con ? this.#con.drain() : []) ]);
        const p           = this.#post( '/session/chunk', {
            projectKey  : this.#cfg.projectKey,
            sessionId   : sid,
            frameNumber : fn,
            sentAt      : Date.now(),
            url         : clipText( readUrl(), MAX_URL_CHARS ),
            viewport    : readViewport(),
            dpr         : readDpr(),
            chunk       : chunk,
            requests    : requests,
            ...( consoleLogs.length > 0 ? { consoleLogs : consoleLogs } : {})
        }, true, true ).catch(( err: unknown ) =>
        {
            if( requests.length > 0 )
            {
                this.#pendReqs = capItems([ ...requests, ...this.#pendReqs ]);
            }

            if( consoleLogs.length > 0 )
            {
                this.#pendLogs = capItems([ ...consoleLogs, ...this.#pendLogs ]);
            }

            throw err;
        }).finally(() =>
        {
            this.#inFlight.delete( p );
        });

        this.#inFlight.add( p );

        return p;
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

        const nextUrl = clipText( readUrl(), MAX_URL_CHARS );

        if( nextUrl === this.#url ){ return }

        const fromUrl = this.#url;
        this.#url     = nextUrl;
        this.#save( undefined, true );

        void this.#post( '/session/page', {
            projectKey : this.#cfg.projectKey,
            sessionId  : this.getSessionID(),
            timestamp  : Date.now(),
            fromUrl    : clipText( fromUrl, MAX_URL_CHARS ),
            toUrl      : nextUrl,
            title      : clipText( readDoc( 'title' ), MAX_TITLE_CHARS ),
            viewport   : readViewport(),
            trigger    : trigger
        });
    }

    #sendUnload( path: string, json: string ): void
    {
        if( !this.#cfg ){ return }

        const url              = `${ this.#cfg.endPoint }${ path }`;
        const hasCustomHeaders = Object.keys( this.#cfg.headers ).length > 0;
        let sent               = false;

        if( !hasCustomHeaders && typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function' )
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

    #unload( reason: 'pagehide' | 'visibilitychange' ): void
    {
        if( !this.#on || !this.#cfg ){ return }

        if( reason === 'visibilitychange' && this.#unloaded ){ return }

        if( reason === 'pagehide' && this.#pageHidden ){ return }

        this.#unloaded = true;

        if( reason === 'pagehide' )
        {
            this.#pageHidden = true;
            this.#handoffAt  = Date.now();
            this.#clearHandoffTimer();
            this.#cancelPendingBoot();
        }

        this.#save( undefined, true );

        const endedAt = Date.now();
        const uChunks = this.#uChunks.splice( 0 );
        const reqs    = capItems([ ...this.#pendReqs.splice( 0 ), ...( this.#net ? this.#net.drain() : []) ]);
        const logs    = capItems([ ...this.#pendLogs.splice( 0 ), ...( this.#con ? this.#con.drain() : []) ]);

        if( uChunks.length > 1 )
        {
            const combined = this.#serEnd( endedAt, reason, uChunks[ 0 ]!, uChunks.slice( 1 ), reqs, logs, false );

            if( combined !== null && measureUtf8Bytes( combined ) <= DEFAULT_UNLOAD_BEACON_CAP_BYTES )
            {
                this.#sendUnload( '/session/end', combined );

                return;
            }

            const sid    = this.getSessionID();
            const curUrl = clipText( this.#url || readUrl(), MAX_URL_CHARS );
            const vp     = readViewport();
            const dpr    = readDpr();

            for( let i = 0; i < uChunks.length - 1; i++ )
            {
                const uc        = uChunks[ i ]!;
                const chunkJson = JSON.stringify({
                    projectKey  : this.#cfg.projectKey,
                    sessionId   : sid,
                    frameNumber : uc.frameNumber,
                    sentAt      : endedAt,
                    url         : curUrl,
                    viewport    : vp,
                    dpr         : dpr,
                    chunk       : uc.chunk,
                    requests    : []
                });
                this.#sendUnload( '/session/chunk', chunkJson );
            }

            const lastChunk = uChunks[ uChunks.length - 1 ]!;
            this.#sendUnload( '/session/end', this.#serEnd( endedAt, reason, lastChunk, [], reqs, logs )!);

            return;
        }

        const json = this.#serEnd( endedAt, reason, uChunks[ 0 ] ?? null, [], reqs, logs )!;
        this.#sendUnload( '/session/end', json );
    }

    #serEnd(
        endedAt: number,
        reason: string,
        uChunk: PendingChunkCapture | null,
        extraChunks: PendingChunkCapture[],
        reqs: RecordedNetworkRequest[],
        logs: RecordedConsoleEntry[],
        allowDropChunks = true
    ): string | null
    {
        const build = (
            c: PendingChunkCapture | null,
            ex: PendingChunkCapture[],
            r: RecordedNetworkRequest[],
            l: RecordedConsoleEntry[],
            includeUrl = true
        ): string =>
            JSON.stringify( this.#endBody( endedAt, reason, c, ex, r, l, includeUrl ));

        let curR = reqs;
        let curL = logs;
        let json = build( uChunk, extraChunks, curR, curL );

        if( measureUtf8Bytes( json ) <= DEFAULT_UNLOAD_BEACON_CAP_BYTES ){ return json }

        while(( curR.length > 0 || curL.length > 0 ) && measureUtf8Bytes( json ) > DEFAULT_UNLOAD_BEACON_CAP_BYTES )
        {
            if( curL.length > 0 ){ curL = curL.length > 4 ? curL.slice( curL.length - Math.floor( curL.length / 2 )) : [] }

            if( curR.length > 0 ){ curR = curR.length > 4 ? curR.slice( curR.length - Math.floor( curR.length / 2 )) : [] }

            json = build( uChunk, extraChunks, curR, curL );
        }

        if( measureUtf8Bytes( json ) <= MAX_KEEPALIVE_BYTES ){ return json }

        if( extraChunks.length > 0 )
        {
            json = build( uChunk, extraChunks, curR, curL, false );

            if( measureUtf8Bytes( json ) <= MAX_KEEPALIVE_BYTES ){ return json }
        }

        if( !allowDropChunks ){ return null }

        json = build( uChunk, [], curR, curL, false );

        if( measureUtf8Bytes( json ) <= MAX_KEEPALIVE_BYTES ){ return json }

        return build( null, [], [], [] );
    }

    async #post( path: string, body: unknown, gzip = false, rethrow = false ): Promise<void>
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

            const res = await fetchFn( this.#cfg.endPoint + path, {
                method   : 'POST',
                headers  : headers,
                body     : wireBody,
                priority : 'low'
            } as RequestInit );

            if( !res.ok ){ throw new Error( `HTTP ${ res.status }` ) }
        }
        catch( err )
        {
            if( rethrow ){ throw err }

            this.#err( err );
        }
    }

    #bind(): void
    {
        const add = ( target: EventTarget | undefined, ev: string, fn: ( ev: Event ) => void ): void =>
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

                let active    = true;
                const patched = function patched( this: History, data: unknown, unused: string, url?: string | URL | null ): void
                {
                    orig.call( this, data, unused, url );

                    if( active ){ self.#page( m ) }
                };

                history[ m ] = patched;
                this.#offs.push(() =>
                {
                    active = false;

                    if( history[ m ] === patched ){ history[ m ] = orig }
                });
            }
        }

        if( typeof window !== 'undefined' )
        {
            add( window, 'popstate', () => this.#page( 'popstate' ));
            add( window, 'hashchange', () => this.#page( 'hashchange' ));
        }

        this.#bindUnload();
    }

    #bindUnload(): void
    {
        for( const fn of this.#unloadOffs.splice( 0 )){ fn() }

        const addUnload = ( target: EventTarget | undefined, ev: string, fn: ( ev: Event ) => void ): void =>
        {
            if( !target ){ return }

            target.addEventListener( ev, fn );
            this.#unloadOffs.push(() => target.removeEventListener( ev, fn ));
        };

        if( typeof window !== 'undefined' )
        {
            addUnload( window, 'beforeunload', () =>
            {
                if( !this.#on || !this.#cfg ){ return }

                this.#handoffAt = Date.now();
                this.#save( undefined, true, true );
                this.#clearHandoffTimer( false );
                this.#handoffTimer = setTimeout(() =>
                {
                    this.#handoffTimer = null;

                    if( !this.#pageHidden && this.#handoffAt > 0 )
                    {
                        this.#handoffAt = 0;
                        this.#save( undefined, true );
                    }
                }, 1500 );
            });
            addUnload( window, 'pagehide', () => this.#unload( 'pagehide' ));
            addUnload( window, 'pageshow', ( ev: Event ) =>
            {
                if(( ev as PageTransitionEvent ).persisted )
                {
                    this.#unloaded   = false;
                    this.#pageHidden = false;
                    this.#handoffAt  = 0;
                    this.#clearHandoffTimer();

                    if( this.#on && this.#cfg ){ this.#save( undefined, true ) }

                    if( this.#on && this.#cfg && !this.#recStarted ){ this.#scheduleBoot() }
                }
            });
        }

        if( typeof document !== 'undefined' )
        {
            addUnload( document, 'visibilitychange', () =>
            {
                if( document.visibilityState === 'hidden' )
                {
                    this.#unload( 'visibilitychange' );
                }
                else if( document.visibilityState === 'visible' )
                {
                    this.#unloaded   = false;
                    this.#pageHidden = false;
                    this.#handoffAt  = 0;
                    this.#clearHandoffTimer();

                    if( this.#on && this.#cfg ){ this.#save( undefined, true ) }

                    if( this.#on && this.#cfg && !this.#recStarted ){ this.#scheduleBoot() }
                }
            });
        }
    }

    #unbind(): void
    {
        this.#clearHandoffTimer();

        for( const fn of this.#offs.splice( 0 )){ fn() }

        for( const fn of this.#unloadOffs.splice( 0 )){ fn() }
    }
}
