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
            method : string
            url    : string
        };

const DEFAULT_MAX_BUFFER = 200;
const REDACTED_VALUE     = '[REDACTED]';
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
    'key'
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
    if( !rawUrl || !rawUrl.includes( '?' )){ return rawUrl }

    try
    {
        const isAbsolute = ABS_URL_RE.test( rawUrl );
        const parsed     = new URL( rawUrl, getBaseHref());
        let modified     = false;

        for( const key of [ ...new Set( parsed.searchParams.keys()) ])
        {
            if( SENSITIVE_QUERY_KEYS.has( key.toLowerCase()))
            {
                parsed.searchParams.set( key, REDACTED_VALUE );
                modified = true;
            }
        }

        if( !modified ){ return rawUrl }

        return isAbsolute
            ? parsed.href
            : `${ parsed.pathname }${ parsed.search }${ parsed.hash }`;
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

    return String( raw ).toUpperCase();
}

function formatNetworkError( err: unknown ): string
{
    if( err instanceof Error && err.message ){ return err.message }

    if( typeof err === 'string' && err ){ return err }

    return 'Network request failed';
}

export class NetworkRecorder
{
    #ignorePrefix        : string;
    #resolvedIgnorePrefix: string;
    #maxBuffer           : number;
    #now                 : () => number;
    #buffer              : RecordedNetworkRequest[] = [];
    #active              = false;
    #xhrMeta             = new WeakMap<XMLHttpRequest, XhrMeta>();

    #origFetch           : typeof fetch | null = null;
    #fetchHost           : { fetch : typeof fetch } | null = null;
    #origXhrOpen         : XMLHttpRequest[ 'open' ] | null = null;
    #origXhrSend         : XMLHttpRequest[ 'send' ] | null = null;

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

        this.#active = true;
        this.#patchFetch();
        this.#patchXhr();
    }

    stop(): void
    {
        if( !this.#active ){ return }

        this.#active = false;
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

        if( rawUrl.startsWith( this.#ignorePrefix )){ return true }

        const resolved = resolveUrlForMatch( rawUrl );

        return resolved.startsWith( this.#resolvedIgnorePrefix );
    }

    #record( entry: RecordedNetworkRequest ): void
    {
        if( this.#buffer.length >= this.#maxBuffer )
        {
            this.#buffer.shift();
        }

        this.#buffer.push( entry );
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

        host.fetch = function patchedFetch( input: RequestInfo | URL, init?: RequestInit ): Promise<Response>
        {
            const rawUrl = extractFetchUrl( input );

            if( !self.#active || self.#shouldIgnore( rawUrl ))
            {
                return origFetch.call( this, input, init );
            }

            const method       = extractFetchMethod( input, init );
            const sanitizedUrl = sanitizeNetworkUrl( rawUrl );
            const startTs      = self.#now();

            return origFetch.call( this, input, init ).then(
                ( response ) =>
                {
                    self.#record({
                        ts         : startTs,
                        method     : method,
                        url        : sanitizedUrl,
                        status     : response.status,
                        durationMs : Math.max( 0, self.#now() - startTs ),
                        ok         : response.ok
                    });

                    return response;
                },
                ( err: unknown ) =>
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

                    throw err;
                }
            );
        };
    }

    #restoreFetch(): void
    {
        if( this.#fetchHost && this.#origFetch )
        {
            this.#fetchHost.fetch = this.#origFetch;
        }

        this.#fetchHost = null;
        this.#origFetch = null;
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

        proto.open = function patchedOpen(
            this: XMLHttpRequest,
            method: string,
            url: string | URL,
            async?: boolean,
            username?: string | null,
            password?: string | null
        ): void
        {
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

        proto.send = function patchedSend( this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null ): void
        {
            const meta = self.#xhrMeta.get( this );

            if( self.#active && meta && !self.#shouldIgnore( meta.url ))
            {
                const startTs      = self.#now();
                const sanitizedUrl = sanitizeNetworkUrl( meta.url );
                let settled        = false;

                const finish = ( evType: string ): void =>
                {
                    if( settled ){ return }

                    settled = true;
                    this.removeEventListener( 'loadend', onLoadEnd );
                    this.removeEventListener( 'error', onError );
                    this.removeEventListener( 'abort', onAbort );
                    this.removeEventListener( 'timeout', onTimeout );

                    const status = this.status || 0;
                    const ok     = status >= 200 && status < 400;
                    const entry: RecordedNetworkRequest =
                    {
                        ts         : startTs,
                        method     : meta.method,
                        url        : sanitizedUrl,
                        status     : status,
                        durationMs : Math.max( 0, self.#now() - startTs ),
                        ok         : ok
                    };

                    if( !ok && status === 0 )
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

                this.addEventListener( 'loadend', onLoadEnd );
                this.addEventListener( 'error', onError );
                this.addEventListener( 'abort', onAbort );
                this.addEventListener( 'timeout', onTimeout );
            }

            origSend.call( this, body );
        };
    }

    #restoreXhr(): void
    {
        if( typeof XMLHttpRequest !== 'undefined' && XMLHttpRequest.prototype )
        {
            if( this.#origXhrOpen ){ XMLHttpRequest.prototype.open = this.#origXhrOpen }

            if( this.#origXhrSend ){ XMLHttpRequest.prototype.send = this.#origXhrSend }
        }

        this.#origXhrOpen = null;
        this.#origXhrSend = null;
    }
}
