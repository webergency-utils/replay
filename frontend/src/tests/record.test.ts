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
            keepalive : Boolean( init?.keepalive )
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
            expect( chunkLogs[ 3 ]?.message ).toBe( 'TypeError: bad input' );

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
});
