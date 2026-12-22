import { pathToFileURL } from 'node:url';
import { AbstractModels } from '@liqd-js/mongodb-model';
import { Server } from '@webergency-utils/server';
import type { CorsOptions, ServerRequest } from '@webergency-utils/server';
import { config } from './config.js';
import type { ServerConfig } from './config.js';
import { ChunkModel } from './models/ChunkModel.js';
import { SessionModel } from './models/SessionModel.js';
import { handleGetAsset } from './routes/assets.js';
import { handleSessionChunk } from './routes/sessionChunk.js';
import { handleSessionEnd } from './routes/sessionEnd.js';
import { handleSessionIdentify } from './routes/sessionIdentify.js';
import { handleSessionPage } from './routes/sessionPage.js';
import { handleSessionStart } from './routes/sessionStart.js';
import { handleGetSession, handleListSessions } from './routes/sessions.js';

export class ReplayModels extends AbstractModels
{
    readonly sessions : SessionModel;
    readonly chunks   : ChunkModel;

    constructor( connectionUri: string, dbName: string )
    {
        super( connectionUri );

        const db      = this.client.db( dbName );
        this.sessions = new SessionModel( this, db );
        this.chunks   = new ChunkModel( this, db );
    }

    async connect(): Promise<void>
    {
        await this.client.connect();
    }

    async ensureIndexes( retentionDays: number ): Promise<void>
    {
        await Promise.all([
            this.sessions.ensureIndexes( retentionDays ),
            this.chunks.ensureIndexes( retentionDays )
        ]);
    }

    async close(): Promise<void>
    {
        await this.client.close();
    }
}

class ReplayController
{
    #config : ServerConfig;
    #models : ReplayModels;

    constructor( cfg: ServerConfig, models: ReplayModels )
    {
        this.#config = cfg;
        this.#models = models;
    }

    sessionStart( req: ServerRequest )
    {
        return handleSessionStart( req, {
            config   : this.#config,
            sessions : this.#models.sessions
        });
    }

    sessionPage( req: ServerRequest )
    {
        return handleSessionPage( req, {
            config   : this.#config,
            sessions : this.#models.sessions
        });
    }

    sessionIdentify( req: ServerRequest )
    {
        return handleSessionIdentify( req, {
            config   : this.#config,
            sessions : this.#models.sessions
        });
    }

    sessionChunk( req: ServerRequest )
    {
        return handleSessionChunk( req, {
            config   : this.#config,
            sessions : this.#models.sessions,
            chunks   : this.#models.chunks
        });
    }

    sessionEnd( req: ServerRequest )
    {
        return handleSessionEnd( req, {
            config   : this.#config,
            sessions : this.#models.sessions,
            chunks   : this.#models.chunks
        });
    }

    listSessions( req: ServerRequest )
    {
        return handleListSessions( req, {
            config   : this.#config,
            sessions : this.#models.sessions,
            chunks   : this.#models.chunks
        });
    }

    getSession( req: ServerRequest )
    {
        return handleGetSession( req, {
            config   : this.#config,
            sessions : this.#models.sessions,
            chunks   : this.#models.chunks
        });
    }

    getAsset( req: ServerRequest )
    {
        return handleGetAsset( req, {
            config : this.#config
        });
    }
}

const CONTROLLER_NAME = 'ReplayController';

const REPLAY_ROUTES: ReadonlyArray<{
    methodName : keyof ReplayController
    httpMethod : 'GET' | 'HEAD' | 'POST'
    path       : string
    cors?      : CorsOptions
    security?  : Record<string, unknown>
}> =
[
    { methodName : 'sessionStart', httpMethod : 'POST', path : '/api/replay/session/start' },
    { methodName : 'sessionPage', httpMethod : 'POST', path : '/api/replay/session/page' },
    { methodName : 'sessionIdentify', httpMethod : 'POST', path : '/api/replay/session/identify' },
    { methodName : 'sessionChunk', httpMethod : 'POST', path : '/api/replay/session/chunk' },
    { methodName : 'sessionEnd', httpMethod : 'POST', path : '/api/replay/session/end' },
    { methodName : 'listSessions', httpMethod : 'GET', path : '/api/replay/sessions' },
    { methodName : 'getSession', httpMethod : 'GET', path : '/api/replay/sessions/:sessionId' },
    {
        methodName : 'getAsset',
        httpMethod : 'GET',
        path       : '/assets/js/*filePath',
        cors       :
        {
            origin  : '*',
            methods : [ 'GET', 'HEAD', 'OPTIONS' ]
        },
        security   :
        {
            corp : 'cross-origin'
        }
    },
    {
        methodName : 'getAsset',
        httpMethod : 'HEAD',
        path       : '/assets/js/*filePath',
        cors       :
        {
            origin  : '*',
            methods : [ 'GET', 'HEAD', 'OPTIONS' ]
        },
        security   :
        {
            corp : 'cross-origin'
        }
    }
];

function buildCorsOptions( corsOrigin: string ): CorsOptions
{
    const origin = corsOrigin === '*'
        ? '*'
        : corsOrigin.split( ',' ).map(( item ) => item.trim()).filter(( item ) => item.length > 0 );

    return {
        origin         : origin,
        methods        : [ 'GET', 'HEAD', 'POST', 'OPTIONS' ],
        allowedHeaders : [ 'Content-Type', 'Content-Encoding', 'Authorization', 'Accept' ]
    };
}

export function createReplayServer( cfg: ServerConfig, models: ReplayModels ): Server
{
    const server = new Server({
        port     : cfg.port,
        cors     : buildCorsOptions( cfg.corsOrigin ),
        security :
        {
            maxBodySize : cfg.maxChunkBytes
        },
        health   : true,
        logs     : true,
        signals  : true
    });

    const controller = new ReplayController( cfg, models );

    server.registry.registerController( CONTROLLER_NAME, controller );

    for( const route of REPLAY_ROUTES )
    {
        server.registry.registerEndpoint({
            controller   : CONTROLLER_NAME,
            methodName   : route.methodName,
            httpMethod   : route.httpMethod,
            path         : route.path,
            params       : [ { source : 'Request' } ],
            guards       : [],
            interceptors : [],
            cors         : route.cors,
            security     : route.security,
            meta         : {}
        });
    }

    server.on( 'shutdown', () => models.close().catch(( err: unknown ) =>
    {
        console.error( 'Failed to close MongoDB client during shutdown:', err );
    }));

    return server;
}

export async function startReplayServer( cfg: ServerConfig = config ): Promise<{ server : Server, models : ReplayModels }>
{
    const models = new ReplayModels( cfg.mongodbUri, cfg.mongodbDb );

    await models.connect();
    await models.ensureIndexes( cfg.retentionDays );

    const server = createReplayServer( cfg, models );

    await server.start();

    return { server : server, models : models };
}

function isMainModule(): boolean
{
    const entry = process.argv[ 1 ];

    if( !entry ){ return false }

    return import.meta.url === pathToFileURL( entry ).href;
}

if( isMainModule())
{
    startReplayServer().catch(( err: unknown ) =>
    {
        console.error( 'Failed to start replay server:', err );
        process.exit( 1 );
    });
}
