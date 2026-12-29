export type RecordedNetworkRequest
    =
        {
            ts         : number
            method     : string
            url        : string
            status     : number
            durationMs : number
            ok         : boolean
            error    ? : string
        };

export type NetworkRecorderOptions
    =
        {
            ignoreUrlPrefix? : string
            maxBuffer      ? : number
            now            ? : () => number
        };

type XhrMeta
    =
        {
            method   : string
            url      : string
            cleanup? : () => void
        };

const DEFAULT_MAX_BUFFER = 200;
const MAX_URL_LENGTH     = 4096;
const MAX_METHOD_LENGTH  = 32;
const MAX_ERROR_LENGTH   = 1024;
const REDACTED_VALUE     = '[REDACTED]';

function clipStr( value: string, maxLen: number ): string
{
    return value.length > maxLen ? value.slice( 0, maxLen ) : value;
}
const ABS_URL_RE         = /^[a-z][a-z0-9+.-]*:/i;

const SENSITIVE_QUERY_KEYS = /* @__PURE__ */ new Set<string>([
    'token',
    'password',
    'passwd',
    'secret',
    'api_key',
    'apikey',
    'auth',
    'access_token',
    'refresh_token',
    'id_token',
    'client_secret',
    'key',
    'sid',
    'sessionid',
    'session',
    'jwt',
    'bearer',
    'code'
]);

function getBaseHref(): string
{
    if( typeof location !== 'undefined' && location.href )
    {
        return location.href;
    }

    return 'http://localhost/';
}

function resolveUrlForMatch( rawUrl: string ): string
{
    try
    {
        return new URL( rawUrl, getBaseHref()).href;
    }
    catch
    {
        return rawUrl;
    }
}

export function sanitizeNetworkUrl( rawUrl: string ): string
{
    if( !rawUrl || ( !rawUrl.includes( '?' ) && !rawUrl.includes( '@' ) && !rawUrl.includes( '#' ))){ return rawUrl }

    try
    {
        const isAbsolute = ABS_URL_RE.test( rawUrl );
        const isProtoRel = !isAbsolute && rawUrl.startsWith( '//' );
        const parsed     = new URL( rawUrl, getBaseHref());
        let modified     = false;

        if( parsed.username || parsed.password )
        {
            if( parsed.username ){ parsed.username = 'REDACTED' }

            if( parsed.password ){ parsed.password = 'REDACTED' }

            modified = true;
        }

        for( const key of [ ...new Set( parsed.searchParams.keys()) ])
        {
            if( SENSITIVE_QUERY_KEYS.has( key.toLowerCase()))
            {
                parsed.searchParams.set( key, REDACTED_VALUE );
                modified = true;
            }
        }

        if( parsed.hash && parsed.hash.includes( '=' ))
        {
            const rawHash    = parsed.hash.slice( 1 );
            const qIdx       = rawHash.indexOf( '?' );
            const prefix     = qIdx >= 0 ? rawHash.slice( 0, qIdx + 1 ) : '';
            const paramStr   = qIdx >= 0 ? rawHash.slice( qIdx + 1 ) : rawHash;
            const hashParams = new URLSearchParams( paramStr );
            let hashModified = false;

            for( const key of [ ...new Set( hashParams.keys()) ])
            {
                if( SENSITIVE_QUERY_KEYS.has( key.toLowerCase()))
                {
                    hashParams.set( key, REDACTED_VALUE );
                    hashModified = true;
                }
            }

            if( hashModified )
            {
                parsed.hash = `#${ prefix }${ hashParams.toString() }`;
                modified    = true;
            }
        }

        if( !modified ){ return rawUrl }

        if( isAbsolute ){ return parsed.href }

        if( isProtoRel ){ return parsed.href.slice( parsed.protocol.length ) }

        return `${ parsed.pathname }${ parsed.search }${ parsed.hash }`;
    }
    catch
    {
        return rawUrl;
    }
}

function extractFetchUrl( input: RequestInfo | URL ): string
{
    if( typeof input === 'string' ){ return input }

    if( input instanceof URL ){ return input.href }

    if( input && typeof input === 'object' && 'url' in input )
    {
        return String( input.url );
    }

    return String( input );
}

function extractFetchMethod( input: RequestInfo | URL, init?: RequestInit ): string
{
    const raw = init?.method
        ?? ( input && typeof input === 'object' && 'method' in input ? ( input as Request ).method : undefined )
        ?? 'GET';
    const norm = String( raw ).trim().toUpperCase();

    return norm ? clipStr( norm, MAX_METHOD_LENGTH ) : 'GET';
}

function formatNetworkError( err: unknown ): string
{
    let msg = 'Network request failed';

    if( err instanceof Error )
    {
        if( err.message ){ msg = err.message }
        else if( err.name ){ msg = err.name }
    }
    else if( err && typeof err === 'object' )
    {
        const e = err as { message? : unknown, name? : unknown };

        if( typeof e.message === 'string' && e.message ){ msg = e.message }
        else if( typeof e.name === 'string' && e.name ){ msg = e.name }
    }
    else if( typeof err === 'string' && err )
    {
        msg = err;
    }

    return clipStr( msg, MAX_ERROR_LENGTH );
}

function matchesIgnorePrefix( candidate: string, prefix: string ): boolean
{
    if( !prefix || !candidate.startsWith( prefix )){ return false }

    const next = candidate[ prefix.length ];

    return next === undefined || next === '/' || next === '?' || next === '#';
}

export class NetworkRecorder
{
    #ignorePrefix        : string;
    #resolvedIgnorePrefix: string;
    #maxBuffer           : number;
    #now                 : () => number;
    #buffer              : RecordedNetworkRequest[] = [];
    #active              = false;
    #sessionEpoch        = 0;
    #xhrMeta             = new WeakMap<XMLHttpRequest, XhrMeta>();

    #origFetch           : typeof fetch | null = null;
    #patchedFetch        : typeof fetch | null = null;
    #fetchHost           : { fetch : typeof fetch } | null = null;
    #origXhrOpen         : XMLHttpRequest[ 'open' ] | null = null;
    #patchedXhrOpen      : XMLHttpRequest[ 'open' ] | null = null;
    #origXhrSend         : XMLHttpRequest[ 'send' ] | null = null;
    #patchedXhrSend      : XMLHttpRequest[ 'send' ] | null = null;

    constructor( options: NetworkRecorderOptions = {})
    {
        const rawPrefix            = ( options.ignoreUrlPrefix ?? '' ).trim().replace( /\/+$/, '' );
        this.#ignorePrefix         = rawPrefix;
        this.#resolvedIgnorePrefix = rawPrefix ? resolveUrlForMatch( rawPrefix ).replace( /\/+$/, '' ) : '';
        this.#maxBuffer            = options.maxBuffer !== undefined && options.maxBuffer > 0
            ? Math.floor( options.maxBuffer )
            : DEFAULT_MAX_BUFFER;
        this.#now                  = options.now ?? (() => Date.now());
    }

    get isActive(): boolean
    {
        return this.#active;
    }

    start(): void
    {
        if( this.#active ){ return }

        this.#active       = true;
        this.#sessionEpoch += 1;
        this.#patchFetch();
        this.#patchXhr();
    }

    stop(): void
    {
        if( !this.#active ){ return }

        this.#active       = false;
        this.#sessionEpoch += 1;
        this.#restoreFetch();
        this.#restoreXhr();
    }

    drain(): RecordedNetworkRequest[]
    {
        if( this.#buffer.length === 0 ){ return [] }

        const out    = this.#buffer;
        this.#buffer = [];

        return out;
    }

    clear(): void
    {
        this.#buffer = [];
    }

    #shouldIgnore( rawUrl: string ): boolean
    {
        if( !this.#ignorePrefix ){ return false }

        if( matchesIgnorePrefix( rawUrl, this.#ignorePrefix )){ return true }

        return matchesIgnorePrefix( resolveUrlForMatch( rawUrl ), this.#resolvedIgnorePrefix );
    }

    #record( entry: RecordedNetworkRequest ): void
    {
        const safeMethod = ( entry.method || 'GET' ).trim().toUpperCase().slice( 0, MAX_METHOD_LENGTH ) || 'GET';
        const safeEntry: RecordedNetworkRequest =
        {
            ...entry,
            method : safeMethod,
            url    : clipStr( entry.url, MAX_URL_LENGTH ),
            ...( entry.error !== undefined ? { error : clipStr( entry.error, MAX_ERROR_LENGTH ) } : {})
        };

        if( this.#buffer.length >= this.#maxBuffer )
        {
            this.#buffer.shift();
        }

        this.#buffer.push( safeEntry );
    }

    #patchFetch(): void
    {
        const host = typeof window !== 'undefined' && typeof window.fetch === 'function'
            ? window
            : ( typeof globalThis !== 'undefined' && typeof globalThis.fetch === 'function' ? globalThis : null );

        if( !host ){ return }

        const origFetch = host.fetch;
        this.#origFetch = origFetch;
        this.#fetchHost = host;

        const self = this;

        const patchedFetch = function patchedFetch( this: unknown, input: RequestInfo | URL, init?: RequestInit ): Promise<Response>
        {
            const rawUrl = extractFetchUrl( input );
            const ctx    = this ?? host;

            if( !self.#active || self.#shouldIgnore( rawUrl ))
            {
                return origFetch.call( ctx, input, init );
            }

            const method       = extractFetchMethod( input, init );
            const sanitizedUrl = sanitizeNetworkUrl( rawUrl );
            const startTs      = self.#now();
            const epoch        = self.#sessionEpoch;

            return origFetch.call( ctx, input, init ).then(
                ( response ) =>
                {
                    if( self.#active && self.#sessionEpoch === epoch )
                    {
                        self.#record({
                            ts         : startTs,
                            method     : method,
                            url        : sanitizedUrl,
                            status     : response.status,
                            durationMs : Math.max( 0, self.#now() - startTs ),
                            ok         : response.ok
                        });
                    }

                    return response;
                },
                ( err: unknown ) =>
                {
                    if( self.#active && self.#sessionEpoch === epoch )
                    {
                        self.#record({
                            ts         : startTs,
                            method     : method,
                            url        : sanitizedUrl,
                            status     : 0,
                            durationMs : Math.max( 0, self.#now() - startTs ),
                            ok         : false,
                            error      : formatNetworkError( err )
                        });
                    }

                    throw err;
                }
            );
        };

        this.#patchedFetch = patchedFetch as typeof fetch;
        host.fetch         = this.#patchedFetch;
    }

    #restoreFetch(): void
    {
        if( this.#fetchHost && this.#origFetch && this.#fetchHost.fetch === this.#patchedFetch )
        {
            this.#fetchHost.fetch = this.#origFetch;
        }

        this.#fetchHost    = null;
        this.#origFetch    = null;
        this.#patchedFetch = null;
    }

    #patchXhr(): void
    {
        if( typeof XMLHttpRequest === 'undefined' || !XMLHttpRequest.prototype ){ return }

        const proto       = XMLHttpRequest.prototype;
        const origOpen    = proto.open;
        const origSend    = proto.send;
        this.#origXhrOpen = origOpen;
        this.#origXhrSend = origSend;

        const self = this;

        const patchedOpen = function patchedOpen(
            this: XMLHttpRequest,
            method: string,
            url: string | URL,
            async?: boolean,
            username?: string | null,
            password?: string | null
        ): void
        {
            self.#xhrMeta.get( this )?.cleanup?.();

            self.#xhrMeta.set( this, {
                method : String( method || 'GET' ).toUpperCase(),
                url    : typeof url === 'string' ? url : String( url )
            });

            if( arguments.length <= 2 )
            {
                origOpen.call( this, method, url, true );
            }
            else
            {
                origOpen.call( this, method, url, async ?? true, username, password );
            }
        } as XMLHttpRequest[ 'open' ];

        const patchedSend = function patchedSend( this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null ): void
        {
            const meta = self.#xhrMeta.get( this );
            meta?.cleanup?.();

            if( self.#active && meta && !self.#shouldIgnore( meta.url ))
            {
                const startTs      = self.#now();
                const sanitizedUrl = sanitizeNetworkUrl( meta.url );
                const epoch        = self.#sessionEpoch;
                let settled        = false;

                const cleanup = (): void =>
                {
                    this.removeEventListener( 'loadend', onLoadEnd );
                    this.removeEventListener( 'error', onError );
                    this.removeEventListener( 'abort', onAbort );
                    this.removeEventListener( 'timeout', onTimeout );

                    if( meta.cleanup === cleanup ){ meta.cleanup = undefined }
                };

                const finish = ( evType: string ): void =>
                {
                    if( settled ){ return }

                    settled = true;
                    cleanup();

                    if( !self.#active || self.#sessionEpoch !== epoch ){ return }

                    const status = this.status || 0;
                    const isErr  = evType === 'timeout' || evType === 'abort' || evType === 'error';
                    const ok     = !isErr && status >= 200 && status < 400;
                    const entry: RecordedNetworkRequest =
                    {
                        ts         : startTs,
                        method     : meta.method,
                        url        : sanitizedUrl,
                        status     : status,
                        durationMs : Math.max( 0, self.#now() - startTs ),
                        ok         : ok
                    };

                    if( isErr || ( !ok && status === 0 ))
                    {
                        entry.error = evType === 'timeout'
                            ? 'Request timed out'
                            : ( evType === 'abort' ? 'Request aborted' : 'Network request failed' );
                    }

                    self.#record( entry );
                };

                const onLoadEnd = (): void => finish( 'loadend' );
                const onError   = (): void => finish( 'error' );
                const onAbort   = (): void => finish( 'abort' );
                const onTimeout = (): void => finish( 'timeout' );

                meta.cleanup = cleanup;
                this.addEventListener( 'loadend', onLoadEnd );
                this.addEventListener( 'error', onError );
                this.addEventListener( 'abort', onAbort );
                this.addEventListener( 'timeout', onTimeout );

                try
                {
                    origSend.call( this, body );
                }
                catch( err )
                {
                    cleanup();
                    throw err;
                }

                return;
            }

            origSend.call( this, body );
        };

        this.#patchedXhrOpen = patchedOpen;
        this.#patchedXhrSend = patchedSend;
        proto.open           = patchedOpen;
        proto.send           = patchedSend;
    }

    #restoreXhr(): void
    {
        if( typeof XMLHttpRequest !== 'undefined' && XMLHttpRequest.prototype )
        {
            if( this.#origXhrOpen && XMLHttpRequest.prototype.open === this.#patchedXhrOpen )
            {
                XMLHttpRequest.prototype.open = this.#origXhrOpen;
            }

            if( this.#origXhrSend && XMLHttpRequest.prototype.send === this.#patchedXhrSend )
            {
                XMLHttpRequest.prototype.send = this.#origXhrSend;
            }
        }

        this.#origXhrOpen    = null;
        this.#patchedXhrOpen = null;
        this.#origXhrSend    = null;
        this.#patchedXhrSend = null;
    }
}
