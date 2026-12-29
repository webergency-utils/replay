import { gunzipSync } from 'node:zlib';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createReplayDecodeContext, decodeReplayFrame, ingestContiguousReplayFrame } from '../codec';
import { ConsoleRecorder, resolveConsoleLevels } from '../console-recorder';
import type { ConsoleLogLevel, RecordConsoleConfig, RecordedConsoleEntry } from '../console-recorder';
import { DEFAULT_UNLOAD_BEACON_CAP_BYTES } from '../constants';
import { NetworkRecorder, sanitizeNetworkUrl } from '../network-recorder';
import { Record as ReplayRecord } from '../record';
import { shouldMaskElement } from '../scanner';
import type { ReplayRecording, ReplaySnapshotEvent } from '../types';
import {
    installMicrotaskCompressionStreams,
    mockElementLayout,
    stubCompressionStreams
} from './mocks/browser-apis';

type CapturedPost
    =
        {
            url       : string
            method    : string
            headers   : { [ key: string ] : string }
            bodyText  : string
            bodyBytes : Uint8Array | null
            keepalive : boolean
            priority? : string
        };

type CapturedBeacon
    =
        {
            url        : string
            mimeType   : string
            bodyText   : string
            byteLength : number
        };

function parseHeaders( init?: RequestInit ): { [ key: string ] : string }
{
    const out: { [ key: string ] : string } = {};

    if( !init?.headers ){ return out }

    if( init.headers instanceof Headers )
    {
        init.headers.forEach(( v, k ) => { out[ k.toLowerCase() ] = v });

        return out;
    }

    if( Array.isArray( init.headers ))
    {
        for( const [ k, v ] of init.headers ){ out[ k.toLowerCase() ] = v }

        return out;
    }

    for( const [ k, v ] of Object.entries( init.headers ))
    {
        if( typeof v === 'string' ){ out[ k.toLowerCase() ] = v }
    }

    return out;
}

function readPostJson( call: CapturedPost ): { [ key: string ] : unknown }
{
    if( call.headers[ 'content-encoding' ] === 'gzip' && call.bodyBytes )
    {
        return JSON.parse( gunzipSync( call.bodyBytes ).toString( 'utf8' )) as { [ key: string ] : unknown };
    }

    return JSON.parse( call.bodyText ) as { [ key: string ] : unknown };
}

function installFetchCapture( responder?: ( url: string, init?: RequestInit ) => Response | Promise<Response> ): {
    calls   : CapturedPost[]
    restore : () => void
}
{
    const calls: CapturedPost[] = [];
    const origFetch             = window.fetch;

    window.fetch = ( async ( input: RequestInfo | URL, init?: RequestInit ): Promise<Response> =>
    {
        const url     = typeof input === 'string' ? input : ( input instanceof URL ? input.href : input.url );
        const method  = ( init?.method ?? 'GET' ).toUpperCase();
        const headers = parseHeaders( init );
        let bodyText  = '';
        let bodyBytes: Uint8Array | null = null;

        if( typeof init?.body === 'string' )
        {
            bodyText = init.body;
        }
        else if( init?.body instanceof Uint8Array )
        {
            bodyBytes = new Uint8Array( init.body );
        }
        else if( ArrayBuffer.isView( init?.body ))
        {
            bodyBytes = new Uint8Array( init.body.buffer, init.body.byteOffset, init.body.byteLength );
        }

        calls.push({
            url       : url,
            method    : method,
            headers   : headers,
            bodyText  : bodyText,
            bodyBytes : bodyBytes,
            keepalive : Boolean( init?.keepalive ),
            priority  : ( init as { priority? : string } | undefined )?.priority
        });

        if( responder )
        {
            return responder( url, init );
        }

        return new Response( JSON.stringify({ ok : true }), { status : 200 });
    }) as typeof fetch;

    return {
        calls   : calls,
        restore : (): void =>
        {
            window.fetch = origFetch;
        }
    };
}

function installBeaconCapture( returnValue = true ): {
    calls   : CapturedBeacon[]
    restore : () => void
}
{
    const calls: CapturedBeacon[] = [];
    const nav                     = navigator as unknown as { sendBeacon? : ( url: string, data?: BodyInit | null ) => boolean };
    const hadOwn                  = Object.prototype.hasOwnProperty.call( navigator, 'sendBeacon' );
    const prev                    = nav.sendBeacon;

    nav.sendBeacon = ( url: string, data?: BodyInit | null ): boolean =>
    {
        let mimeType = '';
        let bodyText = '';

        if( data instanceof Blob )
        {
            mimeType = data.type;
            const sym = Object.getOwnPropertySymbols( data ).find(( s ) => s.toString().includes( 'impl' ));
            const impl = sym ? ( data as unknown as { [ key: symbol ] : { _buffer? : Buffer } })[ sym ] : undefined;

            if( impl?._buffer )
            {
                bodyText = impl._buffer.toString( 'utf8' );
            }
        }
        else if( typeof data === 'string' )
        {
            bodyText = data;
        }

        calls.push({
            url        : url,
            mimeType   : mimeType,
            bodyText   : bodyText,
            byteLength : Buffer.byteLength( bodyText, 'utf8' )
        });

        return returnValue;
    };

    return {
        calls   : calls,
        restore : (): void =>
        {
            if( hadOwn )
            {
                nav.sendBeacon = prev;
            }
            else
            {
                delete nav.sendBeacon;
            }
        }
    };
}

describe( 'NetworkRecorder', () =>
{
    afterEach(() =>
    {
        vi.restoreAllMocks();
    });

    it( 'redacts sensitive query params while preserving non-sensitive params', () =>
    {
        const sanitized = sanitizeNetworkUrl(
            'https://api.example.com/v1/items?page=2&token=abc&Password=pw&api_key=k1&apikey=k2&secret=s1&auth=a1&access_token=at1&key=k3&passwd=p2&sort=asc'
        );
        const parsed = new URL( sanitized );

        expect( parsed.searchParams.get( 'page' )).toBe( '2' );
        expect( parsed.searchParams.get( 'sort' )).toBe( 'asc' );
        expect( parsed.searchParams.get( 'token' )).toBe( '[REDACTED]' );
        expect( parsed.searchParams.get( 'Password' )).toBe( '[REDACTED]' );
        expect( parsed.searchParams.get( 'passwd' )).toBe( '[REDACTED]' );
        expect( parsed.searchParams.get( 'secret' )).toBe( '[REDACTED]' );
        expect( parsed.searchParams.get( 'api_key' )).toBe( '[REDACTED]' );
        expect( parsed.searchParams.get( 'apikey' )).toBe( '[REDACTED]' );
        expect( parsed.searchParams.get( 'auth' )).toBe( '[REDACTED]' );
        expect( parsed.searchParams.get( 'access_token' )).toBe( '[REDACTED]' );
        expect( parsed.searchParams.get( 'key' )).toBe( '[REDACTED]' );
    });

    it( 'intercepts fetch & XHR, ignores own endPoint prefix, caps buffer, and restores originals on stop', async () =>
    {
        const fetchCap    = installFetchCapture( async ( url ) =>
        {
            if( url.includes( 'fail-net' ))
            {
                throw new Error( 'ECONNRESET' );
            }

            return new Response( 'ok', { status : url.includes( 'not-found' ) ? 404 : 201 });
        });
        const origFetch   = window.fetch;
        const origXhrOpen = XMLHttpRequest.prototype.open;
        const origXhrSend = XMLHttpRequest.prototype.send;

        // Stub XHR send so jsdom does not attempt real network IO
        XMLHttpRequest.prototype.send = function mockSend( this: XMLHttpRequest ): void
        {
            Object.defineProperty( this, 'status', { value : 200, configurable : true });
            this.dispatchEvent( new ProgressEvent( 'loadend' ));
        };
        const stubbedXhrSend = XMLHttpRequest.prototype.send;

        const net = new NetworkRecorder({
            ignoreUrlPrefix : 'https://ingest.example.com/api/replay/',
            maxBuffer       : 3
        });

        try
        {
            net.start();
            expect( net.isActive ).toBe( true );
            expect( window.fetch ).not.toBe( origFetch );

            // Ignored because it matches ignoreUrlPrefix
            await window.fetch( 'https://ingest.example.com/api/replay/session/chunk', { method : 'POST' });

            // Captured fetch (success + sensitive param)
            await window.fetch( 'https://app.example.com/api/data?token=secret123&ok=1', { method : 'POST' });

            // Captured fetch (404)
            await window.fetch( 'https://app.example.com/api/not-found' );

            // Captured fetch (network error)
            await expect( window.fetch( 'https://app.example.com/api/fail-net' )).rejects.toThrow( 'ECONNRESET' );

            // Captured XHR
            const xhr = new XMLHttpRequest();
            xhr.open( 'PUT', 'https://app.example.com/api/profile?api_key=xyz&tab=1' );
            xhr.send();

            // Ignored XHR matching endPoint
            const ignoredXhr = new XMLHttpRequest();
            ignoredXhr.open( 'POST', 'https://ingest.example.com/api/replay/session/end' );
            ignoredXhr.send();

            const drained = net.drain();

            // maxBuffer = 3 kept the last 3 of 4 recorded requests (not-found, fail-net, xhr)
            expect( drained.length ).toBe( 3 );
            expect( drained[ 0 ]?.url ).toBe( 'https://app.example.com/api/not-found' );
            expect( drained[ 0 ]?.status ).toBe( 404 );
            expect( drained[ 0 ]?.ok ).toBe( false );

            expect( drained[ 1 ]?.url ).toBe( 'https://app.example.com/api/fail-net' );
            expect( drained[ 1 ]?.status ).toBe( 0 );
            expect( drained[ 1 ]?.ok ).toBe( false );
            expect( drained[ 1 ]?.error ).toBe( 'ECONNRESET' );

            expect( drained[ 2 ]?.method ).toBe( 'PUT' );
            expect( drained[ 2 ]?.url ).toContain( 'api_key=%5BREDACTED%5D' );
            expect( drained[ 2 ]?.url ).toContain( 'tab=1' );
            expect( drained[ 2 ]?.status ).toBe( 200 );
            expect( drained[ 2 ]?.ok ).toBe( true );

            // Second drain is empty
            expect( net.drain()).toEqual([]);

            net.stop();
            expect( net.isActive ).toBe( false );
            expect( window.fetch ).toBe( origFetch );
            expect( XMLHttpRequest.prototype.open ).toBe( origXhrOpen );
            expect( XMLHttpRequest.prototype.send ).toBe( stubbedXhrSend );
        }
        finally
        {
            net.stop();
            XMLHttpRequest.prototype.open = origXhrOpen;
            XMLHttpRequest.prototype.send = origXhrSend;
            fetchCap.restore();
        }
    });

    it( 'handles unbound fetch, post-stop isolation, XHR re-open/throw cleanup, AbortError name, ignore boundaries, protocol-relative URLs, and third-party wrappers', async () =>
    {
        const fetchCap = installFetchCapture( async ( url ) =>
        {
            if( url.includes( 'abort-err' ))
            {
                const err = new Error( '' );
                err.name  = 'AbortError';
                throw err;
            }

            return new Response( 'ok', { status : 200 });
        });
        const origFetch   = window.fetch;
        const origXhrOpen = XMLHttpRequest.prototype.open;
        const origXhrSend = XMLHttpRequest.prototype.send;

        let throwOnNextSend = false;

        XMLHttpRequest.prototype.send = function mockSend( this: XMLHttpRequest ): void
        {
            if( throwOnNextSend )
            {
                throwOnNextSend = false;
                throw new Error( 'InvalidStateError' );
            }
        };

        const net = new NetworkRecorder({
            ignoreUrlPrefix : 'https://ingest.example.com/api/replay'
        });

        try
        {
            // Protocol-relative URL redaction
            expect( sanitizeNetworkUrl( '//cdn.example.com/a?token=sec&ok=1' )).toBe(
                '//cdn.example.com/a?token=%5BREDACTED%5D&ok=1'
            );

            net.start();

            // Unbound fetch invocation (this === undefined in strict mode)
            const unboundFetch = window.fetch;
            await unboundFetch( 'https://app.example.com/unbound' );

            // Ignore prefix boundary checks
            await window.fetch( 'https://ingest.example.com/api/replay/session/chunk' );
            await window.fetch( 'https://ingest.example.com/api/replay?v=1' );
            await window.fetch( 'https://ingest.example.com/api/replay-settings' );
            await window.fetch( 'https://ingest.example.com/api/replay2' );

            // Empty-message AbortError preserves err.name
            await expect( window.fetch( 'https://app.example.com/abort-err' )).rejects.toThrow();

            // XHR sync send throw cleans up listeners, re-open cleans up prior listeners, explicit abort sets error even with status=200
            const xhr = new XMLHttpRequest();
            xhr.open( 'GET', 'https://app.example.com/xhr-throw' );
            throwOnNextSend = true;
            expect(() => xhr.send()).toThrow( 'InvalidStateError' );

            xhr.open( 'POST', 'https://app.example.com/xhr-stale' );
            xhr.send();
            xhr.open( 'PUT', 'https://app.example.com/xhr-abort' );
            xhr.send();
            Object.defineProperty( xhr, 'status', { value : 200, configurable : true });
            xhr.dispatchEvent( new ProgressEvent( 'abort' ));

            const entries = net.drain();
            expect( entries.map(( e ) => e.url )).toEqual([
                'https://app.example.com/unbound',
                'https://ingest.example.com/api/replay-settings',
                'https://ingest.example.com/api/replay2',
                'https://app.example.com/abort-err',
                'https://app.example.com/xhr-abort'
            ]);
            expect( entries[ 3 ]?.error ).toBe( 'AbortError' );
            expect( entries[ 4 ]?.ok ).toBe( false );
            expect( entries[ 4 ]?.error ).toBe( 'Request aborted' );

            // Post-stop isolation for in-flight fetch & XHR
            let resolveSlow!: ( res: Response ) => void;
            const slowCap = installFetchCapture(() => new Promise<Response>(( r ) => { resolveSlow = r }));
            const net2    = new NetworkRecorder();
            net2.start();
            const inflightP = window.fetch( 'https://app.example.com/slow' );
            const slowXhr   = new XMLHttpRequest();
            slowXhr.open( 'GET', 'https://app.example.com/slow-xhr' );
            slowXhr.send();

            // Third-party wrapper installed after start() must not be clobbered by stop()
            const thirdPartyFetch = ( ( ...args: Parameters<typeof fetch> ) => origFetch( ...args ) ) as typeof fetch;
            window.fetch          = thirdPartyFetch;

            net2.stop();
            expect( window.fetch ).toBe( thirdPartyFetch );

            resolveSlow( new Response( 'late', { status : 200 }));
            await inflightP;
            slowXhr.dispatchEvent( new ProgressEvent( 'loadend' ));
            expect( net2.drain()).toEqual([]);

            slowCap.restore();
        }
        finally
        {
            net.stop();
            XMLHttpRequest.prototype.open = origXhrOpen;
            XMLHttpRequest.prototype.send = origXhrSend;
            fetchCap.restore();
        }
    });
});

describe( 'Password & sensitive input masking', () =>
{
    beforeEach(() =>
    {
        document.body.innerHTML = '';
    });

    it( 'always masks password and sensitive autocomplete inputs even when maskAllInputs is false', () =>
    {
        const pwInput = document.createElement( 'input' );
        pwInput.type  = 'password';

        const textInput = document.createElement( 'input' );
        textInput.type  = 'text';

        const sensitiveTokens = [
            'current-password',
            'new-password',
            'cc-number',
            'cc-csc',
            'cc-exp',
            'one-time-code'
        ];

        expect( shouldMaskElement( pwInput, { maskAllInputs : false })).toBe( true );
        expect( shouldMaskElement( textInput, { maskAllInputs : false })).toBe( false );
        expect( shouldMaskElement( textInput, { maskAllInputs : true })).toBe( true );

        for( const token of sensitiveTokens )
        {
            const el = document.createElement( 'input' );
            el.type  = 'text';
            el.setAttribute( 'autocomplete', token );
            expect( shouldMaskElement( el, { maskAllInputs : false })).toBe( true );
        }
    });
});

describe( 'Record facade SDK', () =>
{
    let restoreGzip: (() => void ) | null = null;

    beforeEach(() =>
    {
        document.body.innerHTML = '';
        document.title          = 'Replay Test App';
        window.sessionStorage.clear();
        history.replaceState( null, '', '/initial' );
        restoreGzip = installMicrotaskCompressionStreams();
    });

    afterEach(() =>
    {
        restoreGzip?.();
        restoreGzip = null;
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it( 'validates init config, generates stable sessionId, and supports autoStart', async () =>
    {
        const fetchCap = installFetchCapture();
        const rec      = new ReplayRecord();

        try
        {
            expect(() => rec.start()).toThrow();
            expect(() => rec.init({ projectKey : '', endPoint : 'https://api.example.com/replay' })).toThrow();
            expect(() => rec.init({ projectKey : 'pk_1', endPoint : '   ' })).toThrow();

            const sidBefore = rec.getSessionID();
            expect( sidBefore.length ).toBeGreaterThan( 0 );

            const chained = rec.init({
                projectKey : 'pk_123',
                endPoint   : 'https://api.example.com/api/replay///',
                autoStart  : true,
                headers    : { 'X-Custom' : 'yes' }
            });

            expect( chained ).toBe( rec );
            expect( rec.getSessionID()).toBe( sidBefore );

            // /session/start should be posted immediately with stripped trailing slash
            const startCall = fetchCap.calls.find(( c ) => c.url === 'https://api.example.com/api/replay/session/start' );
            expect( startCall ).toBeDefined();
            expect( startCall?.headers[ 'x-custom' ] ).toBe( 'yes' );
            expect( startCall?.priority ).toBe( 'low' );

            const body = readPostJson( startCall! );
            expect( body.projectKey ).toBe( 'pk_123' );
            expect( body.sessionId ).toBe( sidBefore );
            expect( body.title ).toBe( 'Replay Test App' );
            expect( body.browser ).toBeDefined();
            expect( body.device ).toBeDefined();
            expect( body.screen ).toBeDefined();
            expect( body.viewport ).toEqual({ w : window.innerWidth, h : window.innerHeight });

            await rec.stop();
        }
        finally
        {
            await rec.stop();
            fetchCap.restore();
        }
    });

    it( 'normalizes origin-only endPoint to <origin>/api/replay while preserving explicit paths and NetworkRecorder ignore prefix', async () =>
    {
        vi.useFakeTimers();

        const cases: ReadonlyArray<{ input : string, expectedBase : string }> =
        [
            { input : 'http://localhost:4000', expectedBase : 'http://localhost:4000/api/replay' },
            { input : 'https://replay.example.com/', expectedBase : 'https://replay.example.com/api/replay' },
            { input : 'https://example.com/custom/replay', expectedBase : 'https://example.com/custom/replay' },
            { input : 'https://example.com/custom/replay///', expectedBase : 'https://example.com/custom/replay' },
            { input : '/relative/replay/', expectedBase : '/relative/replay' }
        ];

        for( const tc of cases )
        {
            const fetchCap = installFetchCapture();
            const rec      = new ReplayRecord();

            const el = document.createElement( 'div' );
            el.textContent = `Endpoint test ${ tc.input }`;
            document.body.appendChild( el );
            mockElementLayout( el, { left : 0, top : 0, width : 100, height : 30 });

            try
            {
                rec.init({
                    projectKey      : 'pk_ep',
                    endPoint        : tc.input,
                    recordRequests  : true,
                    chunkIntervalMs : 1000
                });
                rec.start();

                if( tc.input === 'http://localhost:4000' )
                {
                    // /health on the same origin must still be recorded while /api/replay/session/* is ignored
                    await window.fetch( 'http://localhost:4000/health' );
                }

                await vi.advanceTimersByTimeAsync( 3100 );
                await rec.stop();

                const startCall = fetchCap.calls.find(( c ) => c.url === `${ tc.expectedBase }/session/start` );
                const chunkCall = fetchCap.calls.find(( c ) => c.url === `${ tc.expectedBase }/session/chunk` );
                const endCall   = fetchCap.calls.find(( c ) => c.url === `${ tc.expectedBase }/session/end` );

                expect( startCall ).toBeDefined();
                expect( chunkCall ).toBeDefined();
                expect( endCall ).toBeDefined();

                if( tc.input === 'http://localhost:4000' )
                {
                    const chunkBody = readPostJson( chunkCall! );
                    const reqs      = ( chunkBody.requests as Array<{ url : string }> ) ?? [];
                    expect( reqs.map(( r ) => r.url )).toEqual([ 'http://localhost:4000/health' ]);
                }
            }
            finally
            {
                await rec.stop();
                fetchCap.restore();
                el.remove();
            }
        }
    });

    it( 'sends /session/identify on setUserID and setMetadata(key, value) with sanitized values and ignores invalid keys', async () =>
    {
        const fetchCap = installFetchCapture();
        const rec      = new ReplayRecord();

        try
        {
            rec
                .setUserID( 'user_initial' )
                .setMetadata( 'plan', 'pro' )
                .setMetadata( 'locale', 'sk' )
                .setMetadata( '   ', 'ignored' )
                .setMetadata( '__proto__', 'polluted' )
                .setMetadata( 'constructor', 'polluted' )
                .setMetadata( 'prototype', 'polluted' )
                .init({
                    projectKey : 'pk_ident',
                    endPoint   : 'https://api.example.com/api/replay'
                })
                .start();

            const startBody = readPostJson( fetchCap.calls[ 0 ]! );
            expect( startBody.userId ).toBe( 'user_initial' );
            expect( startBody.metadata ).toEqual({ plan : 'pro', locale : 'sk' });

            rec.setUserID( 'user_42' );

            const cyclic: { [ key: string ] : unknown } = { ok : true };
            cyclic.self                                 = cyclic;

            rec
                .setMetadata( 'role', 'admin' )
                .setMetadata( 'createdAt', new Date( '2026-01-01T00:00:00.000Z' ))
                .setMetadata( 'nested', cyclic )
                .setMetadata( 'badNum', Number.NaN )
                .setMetadata( 'fn', () => 'nope' )
                .setMetadata( '__proto__', 'ignored_active' )
                .setMetadata( '', 'ignored_empty' );

            const identifyCalls = fetchCap.calls.filter(( c ) => c.url.endsWith( '/session/identify' ));
            expect( identifyCalls.length ).toBe( 6 );

            const userIdent = readPostJson( identifyCalls[ 0 ]! );
            expect( userIdent.userId ).toBe( 'user_42' );
            expect( userIdent.key ).toBeUndefined();
            expect( typeof userIdent.updatedAt ).toBe( 'number' );

            const roleIdent = readPostJson( identifyCalls[ 1 ]! );
            expect( roleIdent.userId ).toBe( 'user_42' );
            expect( roleIdent.key ).toBe( 'role' );
            expect( roleIdent.value ).toBe( 'admin' );
            expect( typeof roleIdent.updatedAt ).toBe( 'number' );

            const dateIdent = readPostJson( identifyCalls[ 2 ]! );
            expect( dateIdent.key ).toBe( 'createdAt' );
            expect( dateIdent.value ).toBe( '2026-01-01T00:00:00.000Z' );

            const nestedIdent = readPostJson( identifyCalls[ 3 ]! );
            expect( nestedIdent.key ).toBe( 'nested' );
            expect( nestedIdent.value ).toEqual({ ok : true });

            const nanIdent = readPostJson( identifyCalls[ 4 ]! );
            expect( nanIdent.key ).toBe( 'badNum' );
            expect( nanIdent.value ).toBeNull();

            const fnIdent = readPostJson( identifyCalls[ 5 ]! );
            expect( fnIdent.key ).toBe( 'fn' );
            expect( fnIdent.value ).toBeNull();
        }
        finally
        {
            await rec.stop();
            fetchCap.restore();
        }
    });

    it( 'sends /session/page on pushState, replaceState, popstate, and restores history on stop', async () =>
    {
        const fetchCap        = installFetchCapture();
        const origPushState   = history.pushState;
        const origReplace     = history.replaceState;
        const rec             = new ReplayRecord();

        try
        {
            rec.init({
                projectKey : 'pk_spa',
                endPoint   : 'https://api.example.com/api/replay'
            });
            rec.start();

            history.pushState({}, '', '/dashboard' );
            history.replaceState({}, '', '/dashboard/settings' );
            history.pushState({}, '', '/checkout' );
            window.dispatchEvent( new PopStateEvent( 'popstate' ));

            // Simulate popstate back to another URL
            origReplace.call( history, {}, '', '/cart' );
            window.dispatchEvent( new PopStateEvent( 'popstate' ));

            const pageCalls = fetchCap.calls.filter(( c ) => c.url.endsWith( '/session/page' ));
            expect( pageCalls.length ).toBe( 4 );

            const p0 = readPostJson( pageCalls[ 0 ]! );
            expect( p0.trigger ).toBe( 'pushState' );
            expect( String( p0.fromUrl )).toContain( '/initial' );
            expect( String( p0.toUrl )).toContain( '/dashboard' );

            const p1 = readPostJson( pageCalls[ 1 ]! );
            expect( p1.trigger ).toBe( 'replaceState' );
            expect( String( p1.toUrl )).toContain( '/dashboard/settings' );

            const p3 = readPostJson( pageCalls[ 3 ]! );
            expect( p3.trigger ).toBe( 'popstate' );
            expect( String( p3.fromUrl )).toContain( '/checkout' );
            expect( String( p3.toUrl )).toContain( '/cart' );

            await rec.stop();

            expect( history.pushState ).toBe( origPushState );
            expect( history.replaceState ).toBe( origReplace );
        }
        finally
        {
            await rec.stop();
            fetchCap.restore();
        }
    });

    it( 'enforces inputMode mask vs clearText while always masking passwords and sensitive autocomplete', async () =>
    {
        const textInput = document.createElement( 'input' );
        textInput.type  = 'text';
        textInput.value = 'alice@example.com';

        const pwInput = document.createElement( 'input' );
        pwInput.type  = 'password';
        pwInput.value = 'super-secret-pw';

        const acInput = document.createElement( 'input' );
        acInput.type  = 'text';
        acInput.setAttribute( 'autocomplete', 'current-password' );
        acInput.value = 'ac-secret-pw';

        document.body.append( textInput, pwInput, acInput );
        mockElementLayout( textInput, { left : 10, top : 10, width : 200, height : 30 });
        mockElementLayout( pwInput, { left : 10, top : 50, width : 200, height : 30 });
        mockElementLayout( acInput, { left : 10, top : 90, width : 200, height : 30 });

        const captureEndSnapshot = async ( inputMode: 'mask' | 'clearText' ): Promise<ReplaySnapshotEvent> =>
        {
            const fetchCap = installFetchCapture();
            const rec      = new ReplayRecord();

            try
            {
                rec.init({
                    projectKey      : 'pk_mask',
                    endPoint        : 'https://api.example.com/api/replay',
                    inputMode       : inputMode,
                    startStrategy   : 'immediate',
                    chunkIntervalMs : 60000
                });
                rec.start();
                await rec.stop();

                const endCall = fetchCap.calls.find(( c ) => c.url.endsWith( '/session/end' ));
                expect( endCall ).toBeDefined();

                const endBody = readPostJson( endCall! );
                const decoded = decodeReplayFrame( endBody.chunk as ReplayRecording );
                const snap    = decoded.events.find(( e ): e is ReplaySnapshotEvent => e.type === 'snapshot' );
                expect( snap ).toBeDefined();

                return snap!;
            }
            finally
            {
                fetchCap.restore();
            }
        };

        const maskedSnap = await captureEndSnapshot( 'mask' );
        const maskedVals = maskedSnap.boxes.filter(( b ) => b.tag === 'input' ).map(( b ) => b.value );
        expect( maskedVals ).toEqual([ '••••••••', '••••••••', '••••••••' ]);

        const clearSnap = await captureEndSnapshot( 'clearText' );
        const clearVals = clearSnap.boxes.filter(( b ) => b.tag === 'input' ).map(( b ) => b.value );
        expect( clearVals ).toEqual([ 'alice@example.com', '••••••••', '••••••••' ]);
    });

    it( 'sends gzip-compressed /session/chunk with viewport, dpr, and captured requests, and falls back to plain JSON', async () =>
    {
        vi.useFakeTimers();

        const fetchCap = installFetchCapture();
        const rec      = new ReplayRecord();

        const box = document.createElement( 'div' );
        box.textContent = 'Hello Chunk';
        document.body.appendChild( box );
        mockElementLayout( box, { left : 0, top : 0, width : 100, height : 40 });

        try
        {
            rec.init({
                projectKey      : 'pk_chunk',
                endPoint        : 'https://api.example.com/api/replay',
                recordRequests  : true,
                chunkIntervalMs : 1000
            });
            rec.start();

            // Perform an app request that should be captured and redacted
            await window.fetch( 'https://shop.example.com/items?token=tok_secret&cat=books' );

            // Advance timer past lookahead window (2000ms) + chunkIntervalMs (1000ms)
            await vi.advanceTimersByTimeAsync( 3100 );

            const chunkCalls = fetchCap.calls.filter(( c ) => c.url.endsWith( '/session/chunk' ));
            expect( chunkCalls.length ).toBeGreaterThanOrEqual( 1 );

            const firstChunk = chunkCalls[ 0 ]!;
            expect( firstChunk.headers[ 'content-type' ] ).toBe( 'application/json' );
            expect( firstChunk.headers[ 'content-encoding' ] ).toBe( 'gzip' );
            expect( firstChunk.bodyBytes ).not.toBeNull();

            const chunkJson = readPostJson( firstChunk );
            expect( chunkJson.projectKey ).toBe( 'pk_chunk' );
            expect( chunkJson.sessionId ).toBe( rec.getSessionID());
            expect( typeof chunkJson.frameNumber ).toBe( 'number' );
            expect( chunkJson.viewport ).toEqual({ w : window.innerWidth, h : window.innerHeight });
            expect( typeof chunkJson.dpr ).toBe( 'number' );
            expect( chunkJson.chunk ).toBeDefined();

            const reqs = chunkJson.requests as Array<{ url : string, status : number }>;
            expect( reqs.length ).toBe( 1 );
            expect( reqs[ 0 ]?.url ).toContain( 'token=%5BREDACTED%5D' );
            expect( reqs[ 0 ]?.url ).toContain( 'cat=books' );

            // Now verify plain JSON fallback when CompressionStream is unavailable
            restoreGzip?.();
            restoreGzip = stubCompressionStreams({ compressUnavailable : true });

            box.textContent = 'Updated Chunk';
            window.dispatchEvent( new Event( 'resize' ));
            await vi.advanceTimersByTimeAsync( 3100 );

            const allChunks = fetchCap.calls.filter(( c ) => c.url.endsWith( '/session/chunk' ));
            const plainCall = allChunks.at( -1 )!;
            expect( plainCall.headers[ 'content-encoding' ] ).toBeUndefined();
            expect( plainCall.headers[ 'content-type' ] ).toBe( 'application/json' );
            expect( readPostJson( plainCall ).projectKey ).toBe( 'pk_chunk' );
        }
        finally
        {
            await rec.stop();
            fetchCap.restore();
        }
    });

    it( 'flushes /session/end via sendBeacon on pagehide (shedding oversized requests) and falls back to fetch keepalive', async () =>
    {
        const fetchCap  = installFetchCapture();
        const beaconCap = installBeaconCapture( true );
        const rec       = new ReplayRecord();

        const el = document.createElement( 'div' );
        el.textContent = 'Unload Target';
        document.body.appendChild( el );
        mockElementLayout( el, { left : 0, top : 0, width : 120, height : 40 });

        try
        {
            rec.init({
                projectKey      : 'pk_unload',
                endPoint        : 'https://api.example.com/api/replay',
                recordRequests  : true,
                startStrategy   : 'immediate',
                chunkIntervalMs : 60000
            });
            rec.start();

            // Queue many long requests so payload exceeds 60KB cap and requires shedding
            const longQuery = 'x'.repeat( 900 );

            for( let i = 0; i < 80; i++ )
            {
                await window.fetch( `https://shop.example.com/item/${ i }?q=${ longQuery }` );
            }

            window.dispatchEvent( new Event( 'pagehide' ));

            expect( beaconCap.calls.length ).toBe( 1 );
            const beacon = beaconCap.calls[ 0 ]!;
            expect( beacon.url ).toBe( 'https://api.example.com/api/replay/session/end' );
            expect( beacon.mimeType.toLowerCase()).toBe( 'text/plain;charset=utf-8' );
            expect( beacon.byteLength ).toBeLessThanOrEqual( DEFAULT_UNLOAD_BEACON_CAP_BYTES );

            const beaconBody = JSON.parse( beacon.bodyText ) as { [ key: string ] : unknown };
            expect( beaconBody.projectKey ).toBe( 'pk_unload' );
            expect( beaconBody.reason ).toBe( 'pagehide' );
            expect( beaconBody.chunk ).toBeDefined();

            await rec.stop();
        }
        finally
        {
            await rec.stop();
            beaconCap.restore();
            fetchCap.restore();
        }

        // Now verify fetch({ keepalive: true }) fallback when sendBeacon returns false
        const fetchCap2  = installFetchCapture();
        const beaconCap2 = installBeaconCapture( false );
        const rec2       = new ReplayRecord();

        try
        {
            rec2.init({
                projectKey      : 'pk_fallback',
                endPoint        : 'https://api.example.com/api/replay',
                chunkIntervalMs : 60000
            });
            rec2.start();

            window.dispatchEvent( new Event( 'pagehide' ));

            const keepaliveCall = fetchCap2.calls.find(( c ) => c.url.endsWith( '/session/end' ) && c.keepalive );
            expect( keepaliveCall ).toBeDefined();
            expect( keepaliveCall?.method ).toBe( 'POST' );

            const body = readPostJson( keepaliveCall! );
            expect( body.projectKey ).toBe( 'pk_fallback' );
            expect( body.reason ).toBe( 'pagehide' );
        }
        finally
        {
            await rec2.stop();
            beaconCap2.restore();
            fetchCap2.restore();
        }
    });

    it( 'does not wrap console or include consoleLogs when recordConsole is omitted or false', async () =>
    {
        for( const cfgValue of [ undefined, false ] as ReadonlyArray<RecordConsoleConfig | undefined> )
        {
            const fetchCap  = installFetchCapture();
            const origLog   = console.log;
            const origInfo  = console.info;
            const origWarn  = console.warn;
            const origDebug = console.debug;
            const rec       = new ReplayRecord();

            try
            {
                rec.init({
                    projectKey      : 'pk_no_console',
                    endPoint        : 'https://api.example.com/api/replay',
                    recordConsole   : cfgValue,
                    chunkIntervalMs : 60000
                });
                rec.start();

                expect( console.log ).toBe( origLog );
                expect( console.info ).toBe( origInfo );
                expect( console.warn ).toBe( origWarn );
                expect( console.error.name ).not.toBe( 'patchedConsole' );
                expect( console.debug ).toBe( origDebug );

                await rec.stop();

                const endCall = fetchCap.calls.find(( c ) => c.url.endsWith( '/session/end' ));
                expect( endCall ).toBeDefined();

                const endBody = readPostJson( endCall! );
                expect( endBody.consoleLogs ).toBeUndefined();
            }
            finally
            {
                await rec.stop();
                fetchCap.restore();
            }
        }
    });

    it( 'supports granular recordConsole levels (single string, CSV string, and array) without wrapping unselected methods', async () =>
    {
        const cases: ReadonlyArray<{ config : RecordConsoleConfig, expected : ConsoleLogLevel[] }> =
        [
            { config : 'error', expected : [ 'error' ] },
            { config : 'log,info,warn', expected : [ 'log', 'info', 'warn' ] },
            { config : [ 'warn', 'error' ], expected : [ 'warn', 'error' ] }
        ];

        const allLevels: ReadonlyArray<ConsoleLogLevel> = [ 'log', 'info', 'warn', 'error', 'debug' ];

        for( const tc of cases )
        {
            const fetchCap  = installFetchCapture();
            const originals =
            {
                log   : console.log,
                info  : console.info,
                warn  : console.warn,
                error : console.error,
                debug : console.debug
            };
            const spies =
            {
                log   : vi.fn(),
                info  : vi.fn(),
                warn  : vi.fn(),
                error : vi.fn(),
                debug : vi.fn()
            };

            console.log   = spies.log;
            console.info  = spies.info;
            console.warn  = spies.warn;
            console.error = spies.error;
            console.debug = spies.debug;

            const rec = new ReplayRecord();

            try
            {
                rec.init({
                    projectKey      : 'pk_granular_console',
                    endPoint        : 'https://api.example.com/api/replay',
                    recordConsole   : tc.config,
                    chunkIntervalMs : 60000
                });
                rec.start();

                const expectedSet = new Set<ConsoleLogLevel>( tc.expected );

                for( const level of allLevels )
                {
                    if( expectedSet.has( level ))
                    {
                        expect( console[ level ] ).not.toBe( spies[ level ] );
                        expect( console[ level ].name ).toBe( 'patchedConsole' );
                    }
                    else if( level === 'error' )
                    {
                        // ReplayRecorder itself hooks console.error for R10 error pins,
                        // so verify ConsoleRecorder did not wrap it with patchedConsole.
                        expect( console.error.name ).not.toBe( 'patchedConsole' );
                    }
                    else
                    {
                        expect( console[ level ] ).toBe( spies[ level ] );
                    }
                }

                console.log( 'msg-log' );
                console.info( 'msg-info' );
                console.warn( 'msg-warn' );
                console.error( 'msg-error' );
                console.debug( 'msg-debug' );

                for( const level of allLevels )
                {
                    expect( spies[ level ] ).toHaveBeenCalledTimes( 1 );
                }

                await rec.stop();

                for( const level of allLevels )
                {
                    expect( console[ level ] ).toBe( spies[ level ] );
                }

                const endCall = fetchCap.calls.find(( c ) => c.url.endsWith( '/session/end' ));
                expect( endCall ).toBeDefined();

                const endBody = readPostJson( endCall! );
                const endLogs = endBody.consoleLogs as RecordedConsoleEntry[];
                expect( Array.isArray( endLogs )).toBe( true );
                expect( endLogs.map(( e ) => e.level )).toEqual( tc.expected );
                expect( endLogs.map(( e ) => e.message )).toEqual( tc.expected.map(( l ) => `msg-${ l }` ));
            }
            finally
            {
                await rec.stop();
                console.log   = originals.log;
                console.info  = originals.info;
                console.warn  = originals.warn;
                console.error = originals.error;
                console.debug = originals.debug;
                fetchCap.restore();
            }
        }
    });

    it( 'captures consoleLogs in /session/chunk and /session/end when recordConsole is true and restores console on stop', async () =>
    {
        vi.useFakeTimers();

        const fetchCap  = installFetchCapture();
        const origLog   = console.log;
        const origInfo  = console.info;
        const origWarn  = console.warn;
        const origError = console.error;
        const origDebug = console.debug;
        const spyLog    = vi.fn();
        const spyInfo   = vi.fn();
        const spyWarn   = vi.fn();
        const spyError  = vi.fn();
        const spyDebug  = vi.fn();

        console.log   = spyLog;
        console.info  = spyInfo;
        console.warn  = spyWarn;
        console.error = spyError;
        console.debug = spyDebug;

        const rec = new ReplayRecord();

        const box = document.createElement( 'div' );
        box.textContent = 'Console Chunk';
        document.body.appendChild( box );
        mockElementLayout( box, { left : 0, top : 0, width : 100, height : 40 });

        try
        {
            rec.init({
                projectKey      : 'pk_console',
                endPoint        : 'https://api.example.com/api/replay',
                recordConsole   : true,
                chunkIntervalMs : 1000
            });
            rec.start();

            expect( console.log ).not.toBe( spyLog );
            expect( console.info ).not.toBe( spyInfo );
            expect( console.warn ).not.toBe( spyWarn );
            expect( console.error ).not.toBe( spyError );
            expect( console.debug ).not.toBe( spyDebug );

            const cyclic: { [ key: string ] : unknown } = { ok : true };
            cyclic.self = cyclic;

            console.log( 'hello', { a : 1 });
            console.info( 'info-msg' );
            console.warn( 'warn-cyclic', cyclic );
            console.error( new TypeError( 'bad input' ));
            console.debug( 'debug-msg' );

            expect( spyLog ).toHaveBeenCalledTimes( 1 );
            expect( spyInfo ).toHaveBeenCalledTimes( 1 );
            expect( spyWarn ).toHaveBeenCalledTimes( 1 );
            expect( spyError ).toHaveBeenCalledTimes( 1 );
            expect( spyDebug ).toHaveBeenCalledTimes( 1 );

            await vi.advanceTimersByTimeAsync( 3100 );

            const chunkCalls = fetchCap.calls.filter(( c ) => c.url.endsWith( '/session/chunk' ));
            expect( chunkCalls.length ).toBeGreaterThanOrEqual( 1 );

            const chunkJson = readPostJson( chunkCalls[ 0 ]! );
            const chunkLogs = chunkJson.consoleLogs as RecordedConsoleEntry[];
            expect( Array.isArray( chunkLogs )).toBe( true );
            expect( chunkLogs.length ).toBe( 5 );
            expect( chunkLogs.map(( e ) => e.level )).toEqual([ 'log', 'info', 'warn', 'error', 'debug' ]);
            expect( chunkLogs[ 0 ]?.message ).toBe( 'hello {"a":1}' );
            expect( chunkLogs[ 2 ]?.message ).toContain( '[Circular]' );
            expect( chunkLogs[ 3 ]?.message ).toContain( 'TypeError: bad input' );

            // Emit one more log before stop() so it is flushed in /session/end
            console.warn( 'final-warning' );
            await rec.stop();

            expect( console.log ).toBe( spyLog );
            expect( console.info ).toBe( spyInfo );
            expect( console.warn ).toBe( spyWarn );
            expect( console.error ).toBe( spyError );
            expect( console.debug ).toBe( spyDebug );

            const endCall = fetchCap.calls.find(( c ) => c.url.endsWith( '/session/end' ));
            expect( endCall ).toBeDefined();

            const endJson = readPostJson( endCall! );
            const endLogs = endJson.consoleLogs as RecordedConsoleEntry[];
            expect( Array.isArray( endLogs )).toBe( true );
            expect( endLogs.length ).toBe( 1 );
            expect( endLogs[ 0 ]?.level ).toBe( 'warn' );
            expect( endLogs[ 0 ]?.message ).toBe( 'final-warning' );
        }
        finally
        {
            await rec.stop();
            console.log   = origLog;
            console.info  = origInfo;
            console.warn  = origWarn;
            console.error = origError;
            console.debug = origDebug;
            fetchCap.restore();
        }
    });

    it( 'sheds oversized consoleLogs during sendBeacon unload to stay within 60KB cap', async () =>
    {
        const fetchCap  = installFetchCapture();
        const beaconCap = installBeaconCapture( true );
        const origLog   = console.log;
        console.log     = vi.fn();

        const rec = new ReplayRecord();

        try
        {
            rec.init({
                projectKey      : 'pk_console_unload',
                endPoint        : 'https://api.example.com/api/replay',
                recordConsole   : true,
                chunkIntervalMs : 60000
            });
            rec.start();

            const longStr = 'z'.repeat( 900 );

            for( let i = 0; i < 80; i++ )
            {
                console.log( `entry-${ i }`, longStr );
            }

            window.dispatchEvent( new Event( 'pagehide' ));

            expect( beaconCap.calls.length ).toBe( 1 );
            expect( beaconCap.calls[ 0 ]!.byteLength ).toBeLessThanOrEqual( DEFAULT_UNLOAD_BEACON_CAP_BYTES );
        }
        finally
        {
            await rec.stop();
            console.log = origLog;
            beaconCap.restore();
            fetchCap.restore();
        }
    });

    it( 'persists session across full page reload (same sessionId, continuous frameNumber 1->2->3, continuous so offset, /session/page navigation, decodes cleanly)', async () =>
    {
        vi.useFakeTimers();
        vi.setSystemTime( new Date( '2026-01-01T12:00:00.000Z' ));

        const fetchCap        = installFetchCapture();
        const beaconCap       = installBeaconCapture( true );
        const origReplace     = history.replaceState;
        const rec1            = new ReplayRecord();
        const rec2            = new ReplayRecord();

        const box1 = document.createElement( 'div' );
        box1.textContent = 'Page 1 Content';
        document.body.appendChild( box1 );
        mockElementLayout( box1, { left : 0, top : 0, width : 160, height : 40 });

        try
        {
            // Page 1: init + start + flush chunk 1
            rec1
                .setUserID( 'user_persist_1' )
                .setMetadata( 'tier', 'enterprise' )
                .init({
                    projectKey      : 'pk_persist_reload',
                    endPoint        : 'https://api.example.com/api/replay',
                    chunkIntervalMs : 1000
                });
            rec1.start();

            const page1SessionId = rec1.getSessionID();
            await vi.advanceTimersByTimeAsync( 3100 );

            // Mutate DOM on Page 1 so pagehide has residual events for chunk 2
            box1.textContent = 'Page 1 Before Reload';
            window.dispatchEvent( new Event( 'resize' ));

            // Simulate full-page unload via pagehide (must NOT clear sessionStorage)
            window.dispatchEvent( new Event( 'pagehide' ));

            const p1Chunks = fetchCap.calls.filter(( c ) => c.url.endsWith( '/session/chunk' ));
            expect( p1Chunks.length ).toBeGreaterThanOrEqual( 1 );
            const chunk1Body  = readPostJson( p1Chunks[ 0 ]! );
            const chunk1Frame = chunk1Body.frameNumber as number;
            const chunk1Wire  = chunk1Body.chunk as ReplayRecording;
            expect( chunk1Frame ).toBe( 1 );
            expect( chunk1Wire.fn ).toBe( 1 );
            expect( chunk1Wire.sid ).toBe( page1SessionId );

            expect( beaconCap.calls.length ).toBe( 1 );
            const unloadBody  = JSON.parse( beaconCap.calls[ 0 ]!.bodyText ) as { [ key: string ] : unknown };
            const unloadFrame = unloadBody.frameNumber as number;
            const unloadWire  = unloadBody.chunk as ReplayRecording;
            expect( unloadFrame ).toBe( 2 );
            expect( unloadWire.fn ).toBe( 2 );
            expect( unloadWire.sid ).toBe( page1SessionId );

            // Detach Page 1 as a real page unload destroys the JS environment (restore persisted state as if stop() hadn't run)
            const storedRaw = window.sessionStorage.getItem( '__webergency_replay_session__:pk_persist_reload' );
            expect( storedRaw ).not.toBeNull();
            await rec1.stop();
            window.sessionStorage.setItem( '__webergency_replay_session__:pk_persist_reload', storedRaw! );

            // Simulate full page navigation to /page-2 after 5 seconds
            vi.setSystemTime( Date.now() + 5000 );
            origReplace.call( history, null, '', '/page-2' );
            document.title          = 'Page 2 Checkout';
            document.body.innerHTML = '';

            const box2 = document.createElement( 'div' );
            box2.textContent = 'Page 2 Content';
            document.body.appendChild( box2 );
            mockElementLayout( box2, { left : 0, top : 0, width : 180, height : 50 });

            const startCountBeforePage2 = fetchCap.calls.filter(( c ) => c.url.endsWith( '/session/start' )).length;
            const chunkCountBeforePage2 = fetchCap.calls.filter(( c ) => c.url.endsWith( '/session/chunk' )).length;

            // Page 2: fresh Record instance resumes persisted session
            rec2.init({
                projectKey      : 'pk_persist_reload',
                endPoint        : 'https://api.example.com/api/replay',
                chunkIntervalMs : 1000
            });
            expect( rec2.getSessionID()).toBe( page1SessionId );

            rec2.start();

            // Must NOT send a duplicate /session/start; must send /session/page with trigger: 'navigation'
            const startCallsAfterPage2 = fetchCap.calls.filter(( c ) => c.url.endsWith( '/session/start' ));
            expect( startCallsAfterPage2.length ).toBe( startCountBeforePage2 );

            const pageCalls = fetchCap.calls.filter(( c ) => c.url.endsWith( '/session/page' ));
            expect( pageCalls.length ).toBe( 1 );
            const navBody = readPostJson( pageCalls[ 0 ]! );
            expect( navBody.sessionId ).toBe( page1SessionId );
            expect( navBody.trigger ).toBe( 'navigation' );
            expect( String( navBody.fromUrl )).toContain( '/initial' );
            expect( String( navBody.toUrl )).toContain( '/page-2' );
            expect( navBody.title ).toBe( 'Page 2 Checkout' );

            // Advance timers on Page 2 to flush chunk 3
            await vi.advanceTimersByTimeAsync( 3100 );

            const allChunkCalls = fetchCap.calls.filter(( c ) => c.url.endsWith( '/session/chunk' ));
            expect( allChunkCalls.length ).toBeGreaterThan( chunkCountBeforePage2 );

            const chunk3Body = readPostJson( allChunkCalls[ chunkCountBeforePage2 ]! );
            const chunk3Wire = chunk3Body.chunk as ReplayRecording;
            expect( chunk3Body.sessionId ).toBe( page1SessionId );
            expect( chunk3Body.frameNumber ).toBe( 3 );
            expect( chunk3Wire.fn ).toBe( 3 );
            expect( chunk3Wire.sid ).toBe( page1SessionId );
            expect( chunk3Wire.so ).toBeGreaterThanOrEqual( 8000 );

            // Verify all 3 chunks decode seamlessly in one shared decodeContext
            const decodeCtx = createReplayDecodeContext();
            const d1        = ingestContiguousReplayFrame( chunk1Wire, decodeCtx );
            const d2        = ingestContiguousReplayFrame( unloadWire, decodeCtx );
            const d3        = ingestContiguousReplayFrame( chunk3Wire, decodeCtx );
            expect( d1 ).toHaveLength( 1 );
            expect( d2 ).toHaveLength( 1 );
            expect( d3 ).toHaveLength( 1 );
            expect( d3[ 0 ]!.frameNumber ).toBe( 3 );
            expect( d3[ 0 ]!.sessionOffsetMs ).toBeGreaterThanOrEqual( 8000 );

            // Verify persisted userId & metadata were restored on Page 2
            const storedAfterP2 = JSON.parse(
                window.sessionStorage.getItem( '__webergency_replay_session__:pk_persist_reload' )!
            ) as { userId : string | null, metadata : { [ key: string ] : unknown }, lastFrameNumber : number };
            expect( storedAfterP2.userId ).toBe( 'user_persist_1' );
            expect( storedAfterP2.metadata ).toEqual({ tier : 'enterprise' });
            expect( storedAfterP2.lastFrameNumber ).toBeGreaterThanOrEqual( 3 );
        }
        finally
        {
            await rec2.stop();
            await rec1.stop();
            beaconCap.restore();
            fetchCap.restore();
        }
    });

    it( 'starts a fresh session when persistSession is false, when sessionTimeoutMs expires, or after explicit stop()', async () =>
    {
        vi.useFakeTimers();
        vi.setSystemTime( new Date( '2026-01-01T12:00:00.000Z' ));

        const fetchCap = installFetchCapture();
        const rec1     = new ReplayRecord();
        const rec2     = new ReplayRecord();
        const rec3     = new ReplayRecord();
        const rec4     = new ReplayRecord();

        try
        {
            // 1. Start initial session and persist it in sessionStorage
            rec1.init({
                projectKey : 'pk_persist_opts',
                endPoint   : 'https://api.example.com/api/replay'
            });
            rec1.start();
            const sid1 = rec1.getSessionID();

            // 2. persistSession: false must ignore stored session and create a brand-new sessionId + /session/start
            rec2.init({
                projectKey     : 'pk_persist_opts',
                endPoint       : 'https://api.example.com/api/replay',
                persistSession : false
            });
            rec2.start();
            const sid2 = rec2.getSessionID();
            expect( sid2 ).not.toBe( sid1 );

            const startCallsAfter2 = fetchCap.calls.filter(( c ) => c.url.endsWith( '/session/start' ));
            expect( startCallsAfter2.length ).toBe( 2 );

            // 3. Advancing wall clock past sessionTimeoutMs (while Page 1 is closed/idle) must expire the persisted session
            vi.setSystemTime( Date.now() + 15000 );
            rec3.init({
                projectKey       : 'pk_persist_opts',
                endPoint         : 'https://api.example.com/api/replay',
                sessionTimeoutMs : 10000
            });
            rec3.start();
            const sid3 = rec3.getSessionID();
            expect( sid3 ).not.toBe( sid1 );
            expect( sid3 ).not.toBe( sid2 );

            const startCallsAfter3 = fetchCap.calls.filter(( c ) => c.url.endsWith( '/session/start' ));
            expect( startCallsAfter3.length ).toBe( 3 );

            // 4. Explicit stop() clears sessionStorage so the next instance starts a brand-new session
            await rec3.stop();
            expect( window.sessionStorage.getItem( '__webergency_replay_session__:pk_persist_opts' )).toBeNull();

            rec4.init({
                projectKey : 'pk_persist_opts',
                endPoint   : 'https://api.example.com/api/replay'
            });
            rec4.start();
            const sid4 = rec4.getSessionID();
            expect( sid4 ).not.toBe( sid3 );

            const startCallsAfter4 = fetchCap.calls.filter(( c ) => c.url.endsWith( '/session/start' ));
            expect( startCallsAfter4.length ).toBe( 4 );
        }
        finally
        {
            await rec4.stop();
            await rec3.stop();
            await rec2.stop();
            await rec1.stop();
            fetchCap.restore();
        }
    });

    it( 'supports idle, after-load, and immediate startStrategy and cancels deferred start cleanly on stop', async () =>
    {
        vi.useFakeTimers();

        const box = document.createElement( 'div' );
        box.textContent = 'Start Strategy Box';
        document.body.appendChild( box );
        mockElementLayout( box, { left : 0, top : 0, width : 100, height : 30 });

        // 1. Default ('idle') defers ReplayRecorder start and cancels cleanly on early stop()
        const fetchCap1 = installFetchCapture();
        const recIdle   = new ReplayRecord();

        try
        {
            recIdle.init({
                projectKey      : 'pk_strat_idle',
                endPoint        : 'https://api.example.com/api/replay',
                chunkIntervalMs : 60000
            });
            recIdle.start();
            expect( fetchCap1.calls.some(( c ) => c.url.endsWith( '/session/start' ))).toBe( true );

            // Stop immediately before idle callback fires -> no snapshot chunk emitted
            await recIdle.stop();
            const endCallEarly = fetchCap1.calls.find(( c ) => c.url.endsWith( '/session/end' ));
            expect( endCallEarly ).toBeDefined();
            expect( readPostJson( endCallEarly! ).chunk ).toBeUndefined();

            // Advancing timers after stop must not trigger late snapshot
            await vi.advanceTimersByTimeAsync( 2500 );
            expect( fetchCap1.calls.filter(( c ) => c.url.endsWith( '/session/chunk' )).length ).toBe( 0 );
        }
        finally
        {
            await recIdle.stop();
            fetchCap1.restore();
        }

        // 2. 'idle' starts ReplayRecorder once idle callback fires
        const fetchCap2 = installFetchCapture();
        const recIdleGo = new ReplayRecord();

        try
        {
            recIdleGo.init({
                projectKey      : 'pk_strat_idle_go',
                endPoint        : 'https://api.example.com/api/replay',
                chunkIntervalMs : 60000
            });
            recIdleGo.start();
            await vi.advanceTimersByTimeAsync( 50 );
            await recIdleGo.stop();

            const endBody = readPostJson( fetchCap2.calls.find(( c ) => c.url.endsWith( '/session/end' ))! );
            expect( endBody.chunk ).toBeDefined();
        }
        finally
        {
            await recIdleGo.stop();
            fetchCap2.restore();
        }

        // 3. 'after-load' waits for window load when document.readyState !== 'complete'
        const origReadyState = Object.getOwnPropertyDescriptor( document, 'readyState' );
        Object.defineProperty( document, 'readyState', { value : 'loading', configurable : true });

        const fetchCap3    = installFetchCapture();
        const recAfterLoad = new ReplayRecord();

        try
        {
            recAfterLoad.init({
                projectKey      : 'pk_strat_load',
                endPoint        : 'https://api.example.com/api/replay',
                startStrategy   : 'after-load',
                chunkIntervalMs : 60000
            });
            recAfterLoad.start();

            // Not loaded yet -> advance timers does NOT boot ReplayRecorder
            await vi.advanceTimersByTimeAsync( 500 );
            window.dispatchEvent( new Event( 'load' ));
            await recAfterLoad.stop();

            const endBody = readPostJson( fetchCap3.calls.find(( c ) => c.url.endsWith( '/session/end' ))! );
            expect( endBody.chunk ).toBeDefined();
        }
        finally
        {
            await recAfterLoad.stop();
            fetchCap3.restore();

            if( origReadyState ){ Object.defineProperty( document, 'readyState', origReadyState ) }
            else { delete ( document as unknown as { readyState? : string }).readyState }
        }
    });

    it( 'skips sendBeacon when custom headers exist, handles BFCache pageshow and hidden->pagehide, includes url, and debounces sessionStorage', async () =>
    {
        vi.useFakeTimers();

        const fetchCap  = installFetchCapture();
        const beaconCap = installBeaconCapture( true );
        const rec       = new ReplayRecord();
        const setSpy    = vi.spyOn( Storage.prototype, 'setItem' );

        try
        {
            rec.init({
                projectKey      : 'pk_headers_bf',
                endPoint        : 'https://api.example.com/api/replay',
                headers         : { 'X-API-Key' : 'secret_key' },
                recordConsole   : [ 'warn' ],
                startStrategy   : 'immediate',
                chunkIntervalMs : 60000
            });
            rec.start();

            // Initial save on start() runs once synchronously; subsequent setMetadata debounces ~500ms
            const savesAfterStart = setSpy.mock.calls.length;
            rec.setMetadata( 'step', 1 );
            rec.setMetadata( 'step', 2 );
            expect( setSpy.mock.calls.length ).toBe( savesAfterStart );

            await vi.advanceTimersByTimeAsync( 550 );
            expect( setSpy.mock.calls.length ).toBe( savesAfterStart + 1 );

            // 1. visibilitychange -> hidden must use fetch keepalive (NOT sendBeacon) because headers exist
            Object.defineProperty( document, 'visibilityState', { value : 'hidden', configurable : true });
            document.dispatchEvent( new Event( 'visibilitychange' ));
            expect( beaconCap.calls.length ).toBe( 0 );

            const hiddenCall = fetchCap.calls.find(( c ) => c.url.endsWith( '/session/end' ) && c.keepalive );
            expect( hiddenCall ).toBeDefined();
            expect( hiddenCall?.headers[ 'x-api-key' ] ).toBe( 'secret_key' );
            const hiddenBody = readPostJson( hiddenCall! );
            expect( hiddenBody.reason ).toBe( 'visibilitychange' );
            expect( String( hiddenBody.url )).toContain( '/initial' );

            // 2. pagehide while still hidden must STILL send residual logs & reason: 'pagehide'
            console.warn( 'residual-while-hidden' );
            window.dispatchEvent( new Event( 'pagehide' ));

            const endCallsAfterHide = fetchCap.calls.filter(( c ) => c.url.endsWith( '/session/end' ) && c.keepalive );
            expect( endCallsAfterHide.length ).toBe( 2 );
            const pagehideBody = readPostJson( endCallsAfterHide[ 1 ]! );
            expect( pagehideBody.reason ).toBe( 'pagehide' );
            expect(( pagehideBody.consoleLogs as RecordedConsoleEntry[] )[ 0 ]?.message ).toBe( 'residual-while-hidden' );

            // 3. BFCache pageshow(persisted=true) resets unload flags so another pagehide works
            const psEv = new Event( 'pageshow' ) as Event & { persisted : boolean };
            Object.defineProperty( psEv, 'persisted', { value : true });
            window.dispatchEvent( psEv );

            console.warn( 'after-bfcache' );
            window.dispatchEvent( new Event( 'pagehide' ));

            const endCallsAfterBf = fetchCap.calls.filter(( c ) => c.url.endsWith( '/session/end' ) && c.keepalive );
            expect( endCallsAfterBf.length ).toBe( 3 );
            expect(( readPostJson( endCallsAfterBf[ 2 ]! ).consoleLogs as RecordedConsoleEntry[] )[ 0 ]?.message ).toBe( 'after-bfcache' );
        }
        finally
        {
            Object.defineProperty( document, 'visibilityState', { value : 'visible', configurable : true });
            await rec.stop();
            beaconCap.restore();
            fetchCap.restore();
        }
    });

    it( 'serializes stop() against in-flight chunk posts, guards concurrent start(), and resets state on re-init()', async () =>
    {
        vi.useFakeTimers();

        let releaseChunk!: ( res: Response ) => void;
        const fetchCap = installFetchCapture(( url ) =>
        {
            if( url.endsWith( '/session/chunk' ) && !releaseChunk )
            {
                return new Promise<Response>(( r ) => { releaseChunk = r });
            }

            return new Response( JSON.stringify({ ok : true }), { status : 200 });
        });
        const rec      = new ReplayRecord();
        const el       = document.createElement( 'div' );
        el.textContent = 'Serialize Stop';
        document.body.appendChild( el );
        mockElementLayout( el, { left : 0, top : 0, width : 100, height : 30 });

        try
        {
            rec.init({
                projectKey      : 'pk_serial',
                endPoint        : 'https://api.example.com/api/replay',
                startStrategy   : 'immediate',
                chunkIntervalMs : 1000
            });
            rec.start();
            const sid1 = rec.getSessionID();

            await vi.advanceTimersByTimeAsync( 3100 );
            expect( typeof releaseChunk ).toBe( 'function' );

            // Initiate stop() while /session/chunk is still in flight, and call concurrent start()
            const stopP = rec.stop();
            rec.start();

            // /session/end must NOT have fired before in-flight /session/chunk completes
            expect( fetchCap.calls.some(( c ) => c.url.endsWith( '/session/end' ))).toBe( false );

            releaseChunk( new Response( JSON.stringify({ ok : true }), { status : 200 }));
            await stopP;

            const endCalls = fetchCap.calls.filter(( c ) => c.url.endsWith( '/session/end' ));
            expect( endCalls.length ).toBe( 1 );
            expect( readPostJson( endCalls[ 0 ]! ).sessionId ).toBe( sid1 );

            // Double init() without stop() resets session state cleanly (new sid, no spurious /session/page)
            rec.init({
                projectKey    : 'pk_serial',
                endPoint      : 'https://api.example.com/api/replay',
                startStrategy : 'immediate'
            });
            rec.start();
            const sid2 = rec.getSessionID();
            expect( sid2 ).toBe( rec.getSessionID());
            rec.init({
                projectKey    : 'pk_serial_2',
                endPoint      : 'https://api.example.com/api/replay',
                startStrategy : 'immediate'
            });
            rec.start();
            const sid3 = rec.getSessionID();
            expect( sid3 ).not.toBe( sid2 );
            expect( fetchCap.calls.filter(( c ) => c.url.endsWith( '/session/page' )).length ).toBe( 0 );
        }
        finally
        {
            await rec.stop();
            fetchCap.restore();
            el.remove();
        }
    });

    it( 'preserves multi-hole unload chunks in #uChunks and continues frameNumbers across 64-chunk outage rotation', async () =>
    {
        vi.useFakeTimers();

        let hangChunks   = true;
        const resolvers: Array<( res: Response ) => void> = [];
        const fetchCap   = installFetchCapture(( url ) =>
        {
            if( url.endsWith( '/session/chunk' ) && hangChunks )
            {
                return new Promise<Response>(( r ) => { resolvers.push( r ) });
            }

            return new Response( JSON.stringify({ ok : true }), { status : 200 });
        });
        const beaconCap  = installBeaconCapture( true );
        const rec        = new ReplayRecord();
        const el         = document.createElement( 'div' );
        el.textContent   = 'Outage Box';
        document.body.appendChild( el );
        mockElementLayout( el, { left : 0, top : 0, width : 120, height : 30 });

        try
        {
            rec.init({
                projectKey      : 'pk_outage',
                endPoint        : 'https://api.example.com/api/replay',
                startStrategy   : 'immediate',
                chunkIntervalMs : 50
            });
            rec.start();

            // Wait past initial lookahead so chunk 1 dispatches and remains in-flight (hole #1)
            await vi.advanceTimersByTimeAsync( 2200 );

            // Create a pending mutation right before pagehide so unload flushes both hole #1 and tail #2
            el.textContent = 'Unload Hole + Tail';
            window.dispatchEvent( new Event( 'resize' ));
            window.dispatchEvent( new Event( 'pagehide' ));

            expect( beaconCap.calls.length ).toBe( 1 );
            const endBody = JSON.parse( beaconCap.calls[ 0 ]!.bodyText ) as {
                frameNumber? : number
                chunk?       : ReplayRecording
                chunks?      : ReplayRecording[]
            };
            expect( endBody.chunk ).toBeDefined();
            expect( endBody.frameNumber ).toBe( 1 );
            expect( Array.isArray( endBody.chunks )).toBe( true );
            expect( endBody.chunks!.length ).toBeGreaterThanOrEqual( 1 );
            expect( endBody.chunks![ 0 ]!.fn ).toBe( 2 );

            // Recover visibility and drive > 64 in-flight chunks to trigger 64-chunk outage rotation
            Object.defineProperty( document, 'visibilityState', { value : 'visible', configurable : true });
            document.dispatchEvent( new Event( 'visibilitychange' ));
            const psEv = new Event( 'pageshow' ) as Event & { persisted : boolean };
            Object.defineProperty( psEv, 'persisted', { value : true });
            window.dispatchEvent( psEv );

            for( let i = 0; i < 66; i++ )
            {
                el.textContent = `Outage Tick ${ i }`;
                window.dispatchEvent( new Event( 'resize' ));
                await vi.advanceTimersByTimeAsync( 100 );
            }

            // Recover network and verify next chunk frameNumber is monotonic (> 64, never reset to 1)
            hangChunks = false;

            while( resolvers.length > 0 )
            {
                resolvers.shift()!( new Response( JSON.stringify({ ok : true }), { status : 200 }));
            }

            el.textContent = 'Recovered Tick';
            window.dispatchEvent( new Event( 'resize' ));
            await vi.advanceTimersByTimeAsync( 2200 );

            const chunkFns = fetchCap.calls
                .filter(( c ) => c.url.endsWith( '/session/chunk' ))
                .map(( c ) => readPostJson( c ).frameNumber as number );
            const maxFn = Math.max( ...chunkFns );
            expect( maxFn ).toBeGreaterThan( 64 );
            expect( chunkFns.filter(( n ) => n === 1 ).length ).toBe( 1 );
        }
        finally
        {
            while( resolvers.length > 0 )
            {
                resolvers.shift()!( new Response( JSON.stringify({ ok : true }), { status : 200 }));
            }

            await rec.stop();
            beaconCap.restore();
            fetchCap.restore();
            el.remove();
        }
    });

    it( 'isolates cloned sessionStorage across concurrent tabs when window.name is empty while preserving same-tab reload continuity', async () =>
    {
        vi.useFakeTimers();
        const fetchCap = installFetchCapture();
        const rec1     = new ReplayRecord();
        const rec2     = new ReplayRecord();
        const rec3     = new ReplayRecord();

        try
        {
            window.name = 'host-app';
            rec1.init({
                projectKey    : 'pk_multitab',
                endPoint      : 'https://api.example.com/api/replay',
                startStrategy : 'immediate'
            });
            rec1.start();
            const sid1      = rec1.getSessionID();
            const tab1Name  = window.name;
            expect( tab1Name ).toContain( 'host-app' );

            // Simulate opening a new tab without noopener (sessionStorage cloned, window.name empty)
            window.name = '';
            rec2.init({
                projectKey    : 'pk_multitab',
                endPoint      : 'https://api.example.com/api/replay',
                startStrategy : 'immediate'
            });
            rec2.start();
            const sid2 = rec2.getSessionID();
            expect( sid2 ).not.toBe( sid1 );

            // Simulate reload inside tab 2 (window.name preserved)
            const tab2Name = window.name;
            window.name    = tab2Name;
            rec3.init({
                projectKey    : 'pk_multitab',
                endPoint      : 'https://api.example.com/api/replay',
                startStrategy : 'immediate'
            });
            rec3.start();
            expect( rec3.getSessionID()).toBe( sid2 );
        }
        finally
        {
            await rec1.stop();
            await rec2.stop();
            await rec3.stop();
            window.name = '';
            fetchCap.restore();
        }
    });

    it( 'preserves session continuity across same-tab full-load navigation when window.name is cleared after beforeunload/pagehide, consumes handoffAt, and keeps concurrent tabs isolated', async () =>
    {
        vi.useFakeTimers();
        const beaconCap  = installBeaconCapture();
        const fetchCap   = installFetchCapture();
        const page1      = new ReplayRecord();
        const page2      = new ReplayRecord();
        const otherTab   = new ReplayRecord();
        const cancelTab  = new ReplayRecord();
        const storageKey = '__webergency_replay_session__:pk_handoff';
        const el         = document.createElement( 'div' );
        el.id            = 'handoff-el';
        el.textContent   = 'Page 1';
        document.body.appendChild( el );

        try
        {
            // 1. Page 1 records, user clicks <a href="/stay-compliant"> firing beforeunload + pagehide
            window.name = 'tab-one-orig';
            page1.init({
                projectKey    : 'pk_handoff',
                endPoint      : 'https://api.example.com/api/replay',
                startStrategy : 'immediate'
            });
            page1.start();
            const sid1 = page1.getSessionID();

            el.textContent = 'Navigating';
            window.dispatchEvent( new Event( 'beforeunload' ));
            window.dispatchEvent( new Event( 'pagehide' ));

            const rawAfterUnload = JSON.parse( window.sessionStorage.getItem( storageKey )!) as Record<string, unknown>;
            expect( typeof rawAfterUnload.handoffAt ).toBe( 'number' );
            const p1EndBody = JSON.parse( beaconCap.calls[ beaconCap.calls.length - 1 ]!.bodyText ) as Record<string, unknown>;
            const p1LastFn  = typeof p1EndBody.frameNumber === 'number' ? p1EndBody.frameNumber : 0;

            // 2. Browser navigates to /stay-compliant and wipes window.name while keeping sessionStorage
            const callsBeforePage2 = fetchCap.calls.length;
            window.name            = '';
            page2.init({
                projectKey    : 'pk_handoff',
                endPoint      : 'https://api.example.com/api/replay',
                startStrategy : 'immediate'
            });
            page2.start();

            expect( page2.getSessionID()).toBe( sid1 );

            // handoffAt must be consumed immediately so a later cloned tab cannot reuse it
            const rawAfterPage2 = JSON.parse( window.sessionStorage.getItem( storageKey )!) as Record<string, unknown>;
            expect( rawAfterPage2.handoffAt ).toBeUndefined();

            const page2Calls = fetchCap.calls.slice( callsBeforePage2 );
            expect( page2Calls.some(( c ) => c.url.endsWith( '/session/start' ))).toBe( false );
            expect( page2Calls.some(( c ) => c.url.endsWith( '/session/page' ))).toBe( true );

            el.textContent = 'Page 2';
            window.dispatchEvent( new Event( 'pagehide' ));
            const p2EndBody = JSON.parse( beaconCap.calls[ beaconCap.calls.length - 1 ]!.bodyText ) as Record<string, unknown>;

            if( typeof p2EndBody.frameNumber === 'number' )
            {
                expect( p2EndBody.frameNumber ).toBeGreaterThan( p1LastFn );
            }

            // Simulate page 2 staying alive (BFCache restore) to clear handoffAt for concurrent tab check
            const pageshowEv = new Event( 'pageshow' );
            Object.defineProperty( pageshowEv, 'persisted', { value : true });
            window.dispatchEvent( pageshowEv );

            // 3. Concurrent tab with cloned sessionStorage and empty window.name must stay isolated
            const page2WindowName = window.name;
            window.name           = '';
            otherTab.init({
                projectKey    : 'pk_handoff',
                endPoint      : 'https://api.example.com/api/replay',
                startStrategy : 'immediate'
            });
            otherTab.start();
            expect( otherTab.getSessionID()).not.toBe( sid1 );
            await otherTab.stop();

            // 4. beforeunload without pagehide (e.g. <a download>) clears handoffAt after 1500ms
            window.name = page2WindowName;
            page2.init({
                projectKey    : 'pk_handoff',
                endPoint      : 'https://api.example.com/api/replay',
                startStrategy : 'immediate'
            });
            page2.start();
            const activeSid = page2.getSessionID();
            window.dispatchEvent( new Event( 'beforeunload' ));
            const duringBeforeUnload = JSON.parse( window.sessionStorage.getItem( storageKey )!) as Record<string, unknown>;
            expect( typeof duringBeforeUnload.handoffAt ).toBe( 'number' );

            vi.advanceTimersByTime( 1500 );
            const afterExpiry = JSON.parse( window.sessionStorage.getItem( storageKey )!) as Record<string, unknown>;
            expect( afterExpiry.handoffAt ).toBeUndefined();

            window.name = '';
            cancelTab.init({
                projectKey    : 'pk_handoff',
                endPoint      : 'https://api.example.com/api/replay',
                startStrategy : 'immediate'
            });
            cancelTab.start();
            expect( cancelTab.getSessionID()).not.toBe( activeSid );
        }
        finally
        {
            await page1.stop();
            await page2.stop();
            await otherTab.stop();
            await cancelTab.stop();
            window.name = '';
            beaconCap.restore();
            fetchCap.restore();
            el.remove();
        }
    });

    it( 'defers recording and session creation during Chrome Speculation Rules prerendering (hover) and continues the active session on prerenderingchange', async () =>
    {
        vi.useFakeTimers();
        const beaconCap    = installBeaconCapture();
        const fetchCap     = installFetchCapture();
        const page1        = new ReplayRecord();
        const hoverRec     = new ReplayRecord();
        const prerenderRec = new ReplayRecord();
        const el           = document.createElement( 'div' );
        el.id              = 'prerender-el';
        el.textContent     = 'Home';
        document.body.appendChild( el );

        const setPrerendering = ( value: boolean ): void =>
        {
            Object.defineProperty( document, 'prerendering', { value : value, configurable : true });
        };

        try
        {
            // 1. Page 1 records normally
            window.name = 'tab-main';
            page1.init({
                projectKey    : 'pk_prerender',
                endPoint      : 'https://api.example.com/api/replay',
                startStrategy : 'immediate'
            });
            page1.start();
            const sid1 = page1.getSessionID();

            const fetchCountBeforeHover  = fetchCap.calls.length;
            const beaconCountBeforeHover = beaconCap.calls.length;

            // 2. Unclicked hover prerender: document.prerendering === true, window.name === ''
            const page1WindowName = window.name;
            window.name           = '';
            setPrerendering( true );

            hoverRec.init({
                projectKey    : 'pk_prerender',
                endPoint      : 'https://api.example.com/api/replay',
                startStrategy : 'immediate',
                autoStart     : true
            });

            expect( hoverRec.getSessionID()).toBe( sid1 );
            expect( fetchCap.calls.length ).toBe( fetchCountBeforeHover );
            expect( beaconCap.calls.length ).toBe( beaconCountBeforeHover );

            await hoverRec.stop();
            expect( fetchCap.calls.length ).toBe( fetchCountBeforeHover );
            expect( beaconCap.calls.length ).toBe( beaconCountBeforeHover );

            // 3. Hovered link that IS subsequently clicked: prerender starts paused, Page 1 unloads, then prerenderingchange activates
            prerenderRec.init({
                projectKey    : 'pk_prerender',
                endPoint      : 'https://api.example.com/api/replay',
                startStrategy : 'immediate'
            });
            prerenderRec.start();

            expect( prerenderRec.getSessionID()).toBe( sid1 );
            expect( fetchCap.calls.length ).toBe( fetchCountBeforeHover );
            expect( beaconCap.calls.length ).toBe( beaconCountBeforeHover );

            // Page 1 unloads as user clicks the hovered link
            window.name    = page1WindowName;
            el.textContent = 'Leaving';
            window.dispatchEvent( new Event( 'beforeunload' ));
            window.dispatchEvent( new Event( 'pagehide' ));
            const p1EndBody = JSON.parse( beaconCap.calls[ beaconCap.calls.length - 1 ]!.bodyText ) as Record<string, unknown>;
            const p1LastFn  = typeof p1EndBody.frameNumber === 'number' ? p1EndBody.frameNumber : 0;

            const fetchCountBeforeActivate = fetchCap.calls.length;
            window.name                    = '';
            setPrerendering( false );
            document.dispatchEvent( new Event( 'prerenderingchange' ));

            expect( prerenderRec.getSessionID()).toBe( sid1 );
            const activationCalls = fetchCap.calls.slice( fetchCountBeforeActivate );
            expect( activationCalls.some(( c ) => c.url.endsWith( '/session/start' ))).toBe( false );
            expect( activationCalls.some(( c ) => c.url.endsWith( '/session/page' ))).toBe( true );

            el.textContent = 'Detail page activated';
            window.dispatchEvent( new Event( 'pagehide' ));
            const p2EndBody = JSON.parse( beaconCap.calls[ beaconCap.calls.length - 1 ]!.bodyText ) as Record<string, unknown>;

            if( typeof p2EndBody.frameNumber === 'number' )
            {
                expect( p2EndBody.frameNumber ).toBeGreaterThan( p1LastFn );
            }
        }
        finally
        {
            delete ( document as Document & { prerendering? : boolean }).prerendering;
            await page1.stop();
            await hoverRec.stop();
            await prerenderRec.stop();
            window.name = '';
            beaconCap.restore();
            fetchCap.restore();
            el.remove();
        }
    });

    it( 'starts a new sessionId after stop()->start() without init(), preserves third-party history wrappers on stop(), and keeps failed in-flight logs in /session/end', async () =>
    {
        const origPush = history.pushState;
        let rejectNextChunk: (( err: Error ) => void ) | null = null;
        const calls: Array<{ url : string, body : string }> = [];
        const origFetch = globalThis.fetch;
        globalThis.fetch = vi.fn(( input: RequestInfo | URL, init?: RequestInit ) =>
        {
            const url  = String( input );
            const body = typeof init?.body === 'string' ? init.body : '';
            calls.push({ url : url, body : body });

            if( url.endsWith( '/session/chunk' ) && rejectNextChunk )
            {
                const rej       = rejectNextChunk;
                rejectNextChunk = null;

                return new Promise<Response>(( _res, reject ) => { setTimeout(() => { rej( new Error( 'net down' )); reject( new Error( 'net down' )) }, 5 ) });
            }

            return Promise.resolve( new Response( JSON.stringify({ ok : true }), { status : 200 }));
        }) as typeof fetch;

        const rec = new ReplayRecord();

        try
        {
            rec.init({
                projectKey    : 'pk_phase1',
                endPoint      : 'https://api.example.com/api/replay',
                recordConsole : [ 'warn' ],
                startStrategy : 'immediate'
            });
            rec.start();
            const sid1 = rec.getSessionID();

            // Wrap history.pushState externally after Record.start() (M3)
            let extCalled = 0;
            const afterWrap = history.pushState;
            history.pushState = function ext( data: unknown, unused: string, url?: string | URL | null ): void
            {
                extCalled += 1;
                afterWrap.call( this, data, unused, url );
            };

            // Stop and restart without init() (H5)
            await rec.stop();
            history.pushState( null, '', '/check-wrapper' );
            expect( extCalled ).toBe( 1 );

            rec.start();
            const sid2 = rec.getSessionID();
            expect( sid2 ).not.toBe( sid1 );

            // Confirm console warn failed in-flight during stop() is drained into /session/end (M5)
            console.warn( 'must-survive-stop' );
            rejectNextChunk = () => undefined;
            const el        = document.createElement( 'div' );
            el.textContent  = 'trigger';
            document.body.appendChild( el );
            const stopP     = rec.stop();
            await stopP;
            el.remove();

            const endCalls = calls.filter(( c ) => c.url.endsWith( '/session/end' ) && c.body.includes( sid2 ));
            expect( endCalls.length ).toBe( 1 );
            const endBody = JSON.parse( endCalls[ 0 ]!.body ) as { consoleLogs? : Array<{ message : string }> };
            expect( endBody.consoleLogs?.some(( l ) => l.message === 'must-survive-stop' )).toBe( true );
        }
        finally
        {
            await rec.stop();
            history.pushState = origPush;
            globalThis.fetch  = origFetch;
        }
    });
});

describe( 'ConsoleRecorder', () =>
{
    it( 'resolves console levels from boolean, string, CSV string, and arrays', () =>
    {
        expect( resolveConsoleLevels( undefined )).toEqual([]);
        expect( resolveConsoleLevels( false )).toEqual([]);
        expect( resolveConsoleLevels( '' )).toEqual([]);
        expect( resolveConsoleLevels( true )).toEqual([ 'log', 'info', 'warn', 'error', 'debug' ]);
        expect( resolveConsoleLevels( 'error' )).toEqual([ 'error' ]);
        expect( resolveConsoleLevels( 'log,info,warn' )).toEqual([ 'log', 'info', 'warn' ]);
        expect( resolveConsoleLevels( ' log , INFO , warn , log , invalid ' )).toEqual([ 'log', 'info', 'warn' ]);
        expect( resolveConsoleLevels([ 'warn', 'error', 'warn' ])).toEqual([ 'warn', 'error' ]);
        expect( resolveConsoleLevels([])).toEqual([]);
    });

    it( 'does not wrap console when levels is empty', () =>
    {
        const origLog   = console.log;
        const origError = console.error;
        const recorder  = new ConsoleRecorder({ levels : [] });

        recorder.start();
        expect( recorder.isActive ).toBe( false );
        expect( console.log ).toBe( origLog );
        expect( console.error ).toBe( origError );
        recorder.stop();
    });

    it( 'only wraps and restores configured levels when levels option is provided', () =>
    {
        const origLog   = console.log;
        const origInfo  = console.info;
        const origWarn  = console.warn;
        const origError = console.error;
        const origDebug = console.debug;
        const spyLog    = vi.fn();
        const spyError  = vi.fn();

        console.log   = spyLog;
        console.error = spyError;

        const recorder = new ConsoleRecorder({ levels : [ 'log' ] });

        try
        {
            recorder.start();
            expect( recorder.isActive ).toBe( true );
            expect( console.log ).not.toBe( spyLog );
            expect( console.info ).toBe( origInfo );
            expect( console.warn ).toBe( origWarn );
            expect( console.error ).toBe( spyError );
            expect( console.debug ).toBe( origDebug );

            console.log( 'kept' );
            console.error( 'ignored' );

            const entries = recorder.drain();
            expect( entries.length ).toBe( 1 );
            expect( entries[ 0 ]?.level ).toBe( 'log' );
            expect( entries[ 0 ]?.message ).toBe( 'kept' );

            recorder.stop();
            expect( console.log ).toBe( spyLog );
            expect( console.error ).toBe( spyError );
        }
        finally
        {
            recorder.stop();
            console.log   = origLog;
            console.info  = origInfo;
            console.warn  = origWarn;
            console.error = origError;
            console.debug = origDebug;
        }
    });

    it( 'enforces maxEntries, arg/message limits, re-entrancy guard, and restores exact originals', () =>
    {
        const origLog = console.log;
        const spyLog  = vi.fn();
        console.log   = spyLog;

        const recorder = new ConsoleRecorder({ maxEntries : 2 });

        try
        {
            recorder.start();
            expect( recorder.isActive ).toBe( true );
            expect( console.log ).not.toBe( spyLog );

            // Re-entrancy: toJSON triggers console.log internally
            const reentrant =
            {
                toJSON(): string
                {
                    console.log( 'nested-call' );

                    return 'outer-value';
                }
            };

            console.log( reentrant );
            console.log( 'a'.repeat( 1500 ), 'b'.repeat( 1500 ));
            console.log( 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12 );

            const entries = recorder.drain();

            // maxEntries = 2 kept the last 2 entries (reentrant entry was evicted, nested-call was ignored)
            expect( entries.length ).toBe( 2 );
            expect( entries[ 0 ]?.args?.[ 0 ]?.length ).toBe( 1000 );
            expect( entries[ 0 ]?.message.length ).toBe( 2000 );
            expect( entries[ 1 ]?.args?.length ).toBe( 10 );
            expect( entries[ 1 ]?.args?.[ 9 ] ).toBe( '10' );

            // Second drain is empty
            expect( recorder.drain()).toEqual([]);

            recorder.stop();
            expect( recorder.isActive ).toBe( false );
            expect( console.log ).toBe( spyLog );
        }
        finally
        {
            recorder.stop();
            console.log = origLog;
        }
    });

    it( 'preserves error stacks, cross-realm errors, DAG shared objects, bounded Map/Set/RegExp/DOM serialization, and safe restore', () =>
    {
        const origLog   = console.log;
        const origError = console.error;
        console.log     = vi.fn();
        console.error   = vi.fn();

        const recorder = new ConsoleRecorder({ levels : [ 'log', 'error' ] });

        try
        {
            recorder.start();

            // 1. Cross-realm Error-like object + real Error stack
            const crossRealmErr = { name : 'CrossError', message : 'bad state', stack : 'CrossError: bad state\n    at foo (app.js:12:4)' };
            console.error( new Error( 'boom' ), { nestedErr : crossRealmErr });

            // 2. DAG shared reference must NOT emit [Circular], true cycle MUST emit [Circular]
            const shared = { tag : 'shared' };
            const dag    = { left : shared, right : shared };
            const cycle: { self? : unknown } = {};
            cycle.self   = cycle;
            console.log( dag, cycle );

            // 3. Map, Set, RegExp, DOM node, huge object (> 30 keys, > depth 3, > 1000 chars)
            const div = document.createElement( 'div' );
            div.id    = 'hero';
            const big: Record<string, string> = {};

            for( let i = 0; i < 60; i++ ){ big[ `k${ i }` ] = 'v'.repeat( 40 ) }

            console.log(
                new Map<string, unknown>([[ 'a', 1 ]]),
                new Set([ 10, 20 ]),
                /abc/gi,
                div,
                big
            );

            const entries = recorder.drain();
            expect( entries.length ).toBe( 3 );

            expect( entries[ 0 ]?.args?.[ 0 ] ).toContain( 'Error: boom' );
            expect( entries[ 0 ]?.args?.[ 0 ] ).toContain( 'at ' );
            expect( entries[ 0 ]?.args?.[ 1 ] ).toContain( 'CrossError: bad state' );

            expect( entries[ 1 ]?.args?.[ 0 ] ).toBe( '{"left":{"tag":"shared"},"right":{"tag":"shared"}}' );
            expect( entries[ 1 ]?.args?.[ 1 ] ).toBe( '{"self":"[Circular]"}' );

            expect( entries[ 2 ]?.args?.[ 0 ] ).toBe( 'Map(1){"a"=>1}' );
            expect( entries[ 2 ]?.args?.[ 1 ] ).toBe( 'Set(2)[10,20]' );
            expect( entries[ 2 ]?.args?.[ 2 ] ).toBe( '/abc/gi' );
            expect( entries[ 2 ]?.args?.[ 3 ] ).toBe( '<div#hero>' );
            expect( entries[ 2 ]?.args?.[ 4 ]?.length ).toBeLessThanOrEqual( 1000 );

            // Identity check on stop: third-party console.log wrapper must not be overwritten
            const thirdPartyLog = vi.fn();
            console.log         = thirdPartyLog;
            recorder.stop();
            expect( console.log ).toBe( thirdPartyLog );
            expect( console.error ).not.toBe( origError );
        }
        finally
        {
            recorder.stop();
            console.log   = origLog;
            console.error = origError;
        }
    });

    it( 'guards re-wrapped console wrappers, caps recursive/throwing toJSON, handles fake Dates and throwing Array getters, and validates maxEntries', () =>
    {
        const origLog = console.log;
        const baseLog = vi.fn();
        console.log   = baseLog;

        const recorder = new ConsoleRecorder({ levels : [ 'log' ], maxEntries : 0.5 });

        try
        {
            // maxEntries: 0.5 falls back to default (should retain entries)
            recorder.start();
            console.log( 'keep-me' );
            expect( recorder.drain()).toHaveLength( 1 );

            // Simulate third-party wrapper around our patched console.log across stop() -> start()
            const ourFirstPatch = console.log;
            const thirdParty    = ( ...args: unknown[] ): void => { ourFirstPatch( ...args ) };
            console.log         = thirdParty;
            recorder.stop();
            recorder.start();
            console.log( 'single-capture' );
            expect( recorder.drain()).toHaveLength( 1 );

            // Recursive toJSON (depth cap), throwing toJSON getter, Object.create(Date.prototype), throwing Array element
            const recursive = { toJSON() { return { next : { toJSON() { return { next : { toJSON() { return { next : { toJSON() { return 'deep' } } } } } } } } } } };
            const badGetter = Object.defineProperty({}, 'toJSON', { get() { throw new Error( 'nope' ) } });
            const fakeDate  = Object.create( Date.prototype ) as Date;
            const badArr    = [ 'ok' ] as unknown[];
            Object.defineProperty( badArr, 1, { enumerable : true, get() { throw new Error( 'boom' ) } });
            badArr.length = 2;

            console.log( recursive, badGetter, fakeDate, badArr );
            const [ entry ] = recorder.drain();
            expect( entry?.args?.[ 0 ] ).toContain( '[Object]' );
            expect( entry?.args?.[ 1 ] ).toBe( '"[Unserializable]"' );
            expect( entry?.args?.[ 2 ] ).toBe( '"Invalid Date"' );
            expect( entry?.args?.[ 3 ] ).toBe( '["ok","[Thrown]"]' );
        }
        finally
        {
            recorder.stop();
            console.log = origLog;
        }

        // maxEntries: NaN and Infinity also fall back to default
        for( const badMax of [ NaN, Infinity ])
        {
            const rec = new ConsoleRecorder({ levels : [ 'log' ], maxEntries : badMax });
            console.log = baseLog;

            try
            {
                rec.start();
                console.log( 'ok' );
                expect( rec.drain()).toHaveLength( 1 );
            }
            finally
            {
                rec.stop();
                console.log = origLog;
            }
        }
    });
});
