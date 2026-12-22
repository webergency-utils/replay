import { gunzipSync } from 'node:zlib';
import
{
    BadRequestError,
    ForbiddenError,
    HTTPServerError
}
from '@webergency-utils/server';
import type { ServerRequest } from '@webergency-utils/server';
import { validateSchema } from '@webergency-utils/typechecker';
import type { IValidationError, JsonSchema } from '@webergency-utils/typechecker';
import type { RecordedConsoleEntry, RecordedNetworkRequest } from '../models/ChunkModel.js';
import type
{
    SessionBrowserInfo,
    SessionDeviceInfo,
    SessionScreenInfo,
    SessionViewportInfo
}
from '../models/SessionModel.js';

export interface SessionStartPayload
{
    projectKey : string
    sessionId  : string
    userId     : string | null
    metadata   : Record<string, unknown>
    startedAt  : number
    url        : string
    referrer   : string
    title      : string
    browser    : SessionBrowserInfo
    device     : SessionDeviceInfo
    screen     : SessionScreenInfo
    viewport   : SessionViewportInfo
}

export interface SessionPagePayload
{
    projectKey : string
    sessionId  : string
    timestamp  : number
    fromUrl    : string
    toUrl      : string
    title      : string
    viewport   : SessionViewportInfo
    trigger    : 'pushState' | 'replaceState' | 'popstate' | 'hashchange' | 'navigation' | 'initial'
}

export interface SessionIdentifyPayload
{
    projectKey : string
    sessionId  : string
    userId   ? : string | null
    key      ? : string
    value    ? : unknown
    metadata ? : Record<string, unknown>
    updatedAt  : number
}

export interface SessionChunkPayload
{
    projectKey  : string
    sessionId   : string
    frameNumber : number
    sentAt      : number
    url         : string
    viewport    : SessionViewportInfo
    dpr         : number
    chunk       : Record<string, unknown>
    requests    : RecordedNetworkRequest[]
    consoleLogs : RecordedConsoleEntry[]
}

export interface SessionEndPayload
{
    projectKey    : string
    sessionId     : string
    endedAt       : number
    durationMs    : number
    reason        : string
    url         ? : string
    viewport    ? : SessionViewportInfo
    dpr         ? : number
    frameNumber ? : number
    chunk       ? : Record<string, unknown>
    chunks      ? : Array<Record<string, unknown>>
    requests    ? : RecordedNetworkRequest[]
    consoleLogs ? : RecordedConsoleEntry[]
}

export interface SessionsListQuery
{
    projectKey : string
    userId   ? : string
    limit      : number
    offset     : number
}

export interface SessionDetailQuery
{
    projectKey : string
    decode     : boolean
}

export interface ChunkSignalCounts
{
    errorCount : number
    flawCount  : number
}

const DEFAULT_LIST_LIMIT   = 50;
const MAX_LIST_LIMIT       = 200;
const DEFAULT_GUNZIP_RATIO = 16;
const MIN_GUNZIP_CAP_BYTES = 1024 * 1024;
const MAX_GUNZIP_CAP_BYTES = 16 * 1024 * 1024;
const OP_ERROR             = 7;
const OP_FLAW              = 9;

const NON_EMPTY_STRING_SCHEMA: JsonSchema =
{
    type      : 'string',
    minLength : 1,
    maxLength : 256
};

const VIEWPORT_SCHEMA: JsonSchema =
{
    type       : 'object',
    required   : [ 'w', 'h' ],
    properties :
    {
        w : { type : 'number', minimum : 0 },
        h : { type : 'number', minimum : 0 }
    },
    additionalProperties : false
};

const SCREEN_SCHEMA: JsonSchema =
{
    type       : 'object',
    required   : [ 'width', 'height', 'availWidth', 'availHeight', 'colorDepth', 'dpr' ],
    properties :
    {
        width       : { type : 'number', minimum : 0 },
        height      : { type : 'number', minimum : 0 },
        availWidth  : { type : 'number', minimum : 0 },
        availHeight : { type : 'number', minimum : 0 },
        colorDepth  : { type : 'number', minimum : 0 },
        dpr         : { type : 'number', minimum : 0 }
    },
    additionalProperties : false
};

const BROWSER_SCHEMA: JsonSchema =
{
    type       : 'object',
    required   : [ 'name', 'version', 'userAgent', 'language', 'platform', 'timezone' ],
    properties :
    {
        name      : { type : 'string' },
        version   : { type : 'string' },
        userAgent : { type : 'string' },
        language  : { type : 'string' },
        platform  : { type : 'string' },
        timezone  : { type : 'string' }
    },
    additionalProperties : false
};

const DEVICE_SCHEMA: JsonSchema =
{
    type       : 'object',
    required   : [ 'type', 'os', 'osVersion', 'touchPoints' ],
    properties :
    {
        type        : { type : 'string', enum : [ 'mobile', 'tablet', 'desktop' ] },
        os          : { type : 'string' },
        osVersion   : { type : 'string' },
        touchPoints : { type : 'number', minimum : 0 }
    },
    additionalProperties : false
};

const NETWORK_REQUEST_SCHEMA: JsonSchema =
{
    type       : 'object',
    required   : [ 'ts', 'method', 'url', 'status', 'durationMs', 'ok' ],
    properties :
    {
        ts         : { type : 'number', minimum : 0 },
        method     : { type : 'string', minLength : 1, maxLength : 32 },
        url        : { type : 'string', maxLength : 4096 },
        status     : { type : 'number', minimum : 0 },
        durationMs : { type : 'number', minimum : 0 },
        ok         : { type : 'boolean' },
        error      : { type : 'string', maxLength : 1024 }
    },
    additionalProperties : false
};

const CONSOLE_ENTRY_SCHEMA: JsonSchema =
{
    type       : 'object',
    required   : [ 'ts', 'level', 'message' ],
    properties :
    {
        ts      : { type : 'number', minimum : 0 },
        level   : { type : 'string', enum : [ 'log', 'info', 'warn', 'error', 'debug' ] },
        message : { type : 'string', maxLength : 4096 },
        args    : { type : 'array', maxItems : 50, items : { type : 'string', maxLength : 2048 } }
    },
    additionalProperties : false
};

const CHUNK_OBJECT_SCHEMA: JsonSchema =
{
    type       : 'object',
    required   : [ 'v', 'ts', 'd', 'st', 'e' ],
    properties :
    {
        v   : { type : 'number' },
        ts  : { type : 'number' },
        d   : { type : 'number' },
        st  : { type : 'array', items : { type : 'number' } },
        e   : { type : 'array' },
        sid : { type : 'string' },
        fn  : { type : 'number' },
        m   : { type : 'number' },
        so  : { type : 'number' },
        tu  : { type : 'number' },
        sb  : { type : 'number' },
        s   : { type : 'array', items : { type : 'string' } },
        sy  : { type : 'array' },
        rs  : { type : 'array' }
    },
    additionalProperties : true
};

const SESSION_START_SCHEMA: JsonSchema =
{
    type       : 'object',
    required   : [ 'projectKey', 'sessionId', 'startedAt', 'url', 'referrer', 'title', 'browser', 'device', 'screen', 'viewport' ],
    properties :
    {
        projectKey : NON_EMPTY_STRING_SCHEMA,
        sessionId  : NON_EMPTY_STRING_SCHEMA,
        userId     : { type : [ 'string', 'null' ] },
        metadata   : { type : 'object', additionalProperties : true },
        startedAt  : { type : 'number', minimum : 0 },
        url        : { type : 'string', maxLength : 4096 },
        referrer   : { type : 'string', maxLength : 4096 },
        title      : { type : 'string', maxLength : 1024 },
        browser    : BROWSER_SCHEMA,
        device     : DEVICE_SCHEMA,
        screen     : SCREEN_SCHEMA,
        viewport   : VIEWPORT_SCHEMA
    },
    additionalProperties : false
};

const SESSION_PAGE_SCHEMA: JsonSchema =
{
    type       : 'object',
    required   : [ 'projectKey', 'sessionId', 'timestamp', 'fromUrl', 'toUrl', 'title', 'viewport', 'trigger' ],
    properties :
    {
        projectKey : NON_EMPTY_STRING_SCHEMA,
        sessionId  : NON_EMPTY_STRING_SCHEMA,
        timestamp  : { type : 'number', minimum : 0 },
        fromUrl    : { type : 'string', maxLength : 4096 },
        toUrl      : { type : 'string', maxLength : 4096 },
        title      : { type : 'string', maxLength : 1024 },
        viewport   : VIEWPORT_SCHEMA,
        trigger    : { type : 'string', enum : [ 'pushState', 'replaceState', 'popstate', 'hashchange', 'navigation', 'initial' ] }
    },
    additionalProperties : false
};

const SESSION_IDENTIFY_SCHEMA: JsonSchema =
{
    type       : 'object',
    required   : [ 'projectKey', 'sessionId', 'updatedAt' ],
    properties :
    {
        projectKey : NON_EMPTY_STRING_SCHEMA,
        sessionId  : NON_EMPTY_STRING_SCHEMA,
        userId     : { type : [ 'string', 'null' ] },
        key        : NON_EMPTY_STRING_SCHEMA,
        value      : {},
        metadata   : { type : 'object', additionalProperties : true },
        updatedAt  : { type : 'number', minimum : 0 }
    },
    additionalProperties : false
};

const SESSION_CHUNK_SCHEMA: JsonSchema =
{
    type       : 'object',
    required   : [ 'projectKey', 'sessionId', 'frameNumber', 'sentAt', 'url', 'viewport', 'dpr', 'chunk' ],
    properties :
    {
        projectKey  : NON_EMPTY_STRING_SCHEMA,
        sessionId   : NON_EMPTY_STRING_SCHEMA,
        frameNumber : { type : 'integer', minimum : 0 },
        sentAt      : { type : 'number', minimum : 0 },
        url         : { type : 'string', maxLength : 4096 },
        viewport    : VIEWPORT_SCHEMA,
        dpr         : { type : 'number', minimum : 0 },
        chunk       : CHUNK_OBJECT_SCHEMA,
        requests    : { type : 'array', maxItems : 500, items : NETWORK_REQUEST_SCHEMA },
        consoleLogs : { type : 'array', maxItems : 500, items : CONSOLE_ENTRY_SCHEMA }
    },
    additionalProperties : false
};

const SESSION_END_SCHEMA: JsonSchema =
{
    type       : 'object',
    required   : [ 'projectKey', 'sessionId', 'endedAt', 'durationMs', 'reason' ],
    properties :
    {
        projectKey  : NON_EMPTY_STRING_SCHEMA,
        sessionId   : NON_EMPTY_STRING_SCHEMA,
        endedAt     : { type : 'number', minimum : 0 },
        durationMs  : { type : 'number', minimum : 0 },
        reason      : { type : 'string', minLength : 1, maxLength : 64 },
        url         : { type : 'string', maxLength : 4096 },
        viewport    : VIEWPORT_SCHEMA,
        dpr         : { type : 'number', minimum : 0 },
        frameNumber : { type : 'integer', minimum : 0 },
        chunk       : CHUNK_OBJECT_SCHEMA,
        chunks      : { type : 'array', maxItems : 50, items : CHUNK_OBJECT_SCHEMA },
        requests    : { type : 'array', maxItems : 500, items : NETWORK_REQUEST_SCHEMA },
        consoleLogs : { type : 'array', maxItems : 500, items : CONSOLE_ENTRY_SCHEMA }
    },
    additionalProperties : false
};

const SESSIONS_LIST_QUERY_SCHEMA: JsonSchema =
{
    type       : 'object',
    required   : [ 'projectKey' ],
    properties :
    {
        projectKey : NON_EMPTY_STRING_SCHEMA,
        userId     : { type : 'string', minLength : 1, maxLength : 256 },
        limit      : { type : 'integer', minimum : 1, maximum : MAX_LIST_LIMIT },
        offset     : { type : 'integer', minimum : 0 }
    },
    additionalProperties : true
};

const SESSION_DETAIL_QUERY_SCHEMA: JsonSchema =
{
    type       : 'object',
    required   : [ 'projectKey' ],
    properties :
    {
        projectKey : NON_EMPTY_STRING_SCHEMA,
        decode     : { type : 'string' }
    },
    additionalProperties : true
};

function formatValidationErrors( errors: IValidationError[] ): string
{
    if( errors.length === 0 ){ return 'Validation failed' }

    const first = errors[ 0 ];
    const path  = first.path || '$';

    return `${ path }: ${ first.error }`;
}

function validateWithSchema<T>( schema: JsonSchema, input: unknown ): T
{
    const result = validateSchema<T>( schema, input, { mode : 'strict' });

    if( !result.success )
    {
        throw new BadRequestError( formatValidationErrors( result.errors ), {
            errors : result.errors
        });
    }

    return result.data;
}

export function validateSessionStart( input: unknown ): SessionStartPayload
{
    const validated = validateWithSchema<Partial<SessionStartPayload>>( SESSION_START_SCHEMA, input );

    return {
        projectKey : validated.projectKey!,
        sessionId  : validated.sessionId!,
        userId     : validated.userId ?? null,
        metadata   : validated.metadata ?? {},
        startedAt  : validated.startedAt!,
        url        : validated.url!,
        referrer   : validated.referrer!,
        title      : validated.title!,
        browser    : validated.browser!,
        device     : validated.device!,
        screen     : validated.screen!,
        viewport   : validated.viewport!
    };
}

export function validateSessionPage( input: unknown ): SessionPagePayload
{
    return validateWithSchema<SessionPagePayload>( SESSION_PAGE_SCHEMA, input );
}

export function validateSessionIdentify( input: unknown ): SessionIdentifyPayload
{
    const validated = validateWithSchema<Partial<SessionIdentifyPayload>>( SESSION_IDENTIFY_SCHEMA, input );
    const payload: SessionIdentifyPayload =
    {
        projectKey : validated.projectKey!,
        sessionId  : validated.sessionId!,
        updatedAt  : validated.updatedAt!
    };

    if( validated.userId !== undefined )
    {
        payload.userId = validated.userId;
    }

    if( validated.key !== undefined )
    {
        payload.key   = validated.key;
        payload.value = validated.value ?? null;
    }

    if( validated.metadata !== undefined )
    {
        payload.metadata = validated.metadata;
    }

    return payload;
}

export function validateSessionChunk( input: unknown ): SessionChunkPayload
{
    const validated = validateWithSchema<Partial<SessionChunkPayload>>( SESSION_CHUNK_SCHEMA, input );

    return {
        projectKey  : validated.projectKey!,
        sessionId   : validated.sessionId!,
        frameNumber : validated.frameNumber!,
        sentAt      : validated.sentAt!,
        url         : validated.url!,
        viewport    : validated.viewport!,
        dpr         : validated.dpr!,
        chunk       : validated.chunk!,
        requests    : validated.requests ?? [],
        consoleLogs : validated.consoleLogs ?? []
    };
}

export function validateSessionEnd( input: unknown ): SessionEndPayload
{
    return validateWithSchema<SessionEndPayload>( SESSION_END_SCHEMA, input );
}

export function validateSessionsListQuery( query: Record<string, string> ): SessionsListQuery
{
    const normalized: Record<string, unknown> =
    {
        projectKey : query.projectKey
    };

    if( query.userId !== undefined && query.userId !== '' )
    {
        normalized.userId = query.userId;
    }

    if( query.limit !== undefined && query.limit !== '' )
    {
        const parsedLimit = Number( query.limit );

        if( !Number.isInteger( parsedLimit ))
        {
            throw new BadRequestError( 'limit must be an integer' );
        }

        normalized.limit = parsedLimit;
    }

    if( query.offset !== undefined && query.offset !== '' )
    {
        const parsedOffset = Number( query.offset );

        if( !Number.isInteger( parsedOffset ))
        {
            throw new BadRequestError( 'offset must be an integer' );
        }

        normalized.offset = parsedOffset;
    }

    const validated = validateWithSchema<{
        projectKey : string
        userId   ? : string
        limit    ? : number
        offset   ? : number
    }>( SESSIONS_LIST_QUERY_SCHEMA, normalized );

    return {
        projectKey : validated.projectKey,
        userId     : validated.userId,
        limit      : validated.limit ?? DEFAULT_LIST_LIMIT,
        offset     : validated.offset ?? 0
    };
}

export function validateSessionDetailQuery( query: Record<string, string> ): SessionDetailQuery
{
    const normalized: Record<string, unknown> = {};

    if( query.projectKey !== undefined && query.projectKey !== '' )
    {
        normalized.projectKey = query.projectKey;
    }

    if( query.decode !== undefined )
    {
        normalized.decode = query.decode;
    }

    const validated = validateWithSchema<{
        projectKey : string
        decode   ? : string
    }>( SESSION_DETAIL_QUERY_SCHEMA, normalized );

    return {
        projectKey : validated.projectKey,
        decode     : validated.decode === '1' || validated.decode === 'true'
    };
}

export function assertProjectKeyAllowed( projectKey: string, allowedProjectKeys: string[] ): void
{
    if( allowedProjectKeys.length === 0 ){ return }

    if( !allowedProjectKeys.includes( projectKey ))
    {
        throw new ForbiddenError( 'Project key is not allowed' );
    }
}

function isAllowedContentType( contentTypeHeader: string | null ): boolean
{
    if( !contentTypeHeader ){ return true }

    const mime = contentTypeHeader.split( ';' )[ 0 ].trim().toLowerCase();

    return mime === 'application/json'
        || mime.endsWith( '+json' )
        || mime === 'text/plain'
        || mime === '';
}

export async function parseRequestBody( req: ServerRequest, maxBytes: number ): Promise<unknown>
{
    const contentType = req.header( 'content-type' );

    if( !isAllowedContentType( contentType ))
    {
        throw new HTTPServerError( 415, `Unsupported Content-Type: ${ contentType }` );
    }

    const rawArrayBuffer = await req.rawBody({ maxBodySize : maxBytes });
    const rawBuffer      = Buffer.from( rawArrayBuffer );

    if( rawBuffer.byteLength === 0 )
    {
        throw new BadRequestError( 'Request body is empty' );
    }

    if( rawBuffer.byteLength > maxBytes )
    {
        throw new HTTPServerError( 413, 'Request payload exceeds maximum allowed size' );
    }

    const encoding = ( req.header( 'content-encoding' ) ?? '' ).trim().toLowerCase();
    let jsonText: string;

    if( encoding === 'gzip' || encoding === 'x-gzip' )
    {
        const maxOutputLength = Math.min(
            MAX_GUNZIP_CAP_BYTES,
            Math.max( MIN_GUNZIP_CAP_BYTES, maxBytes * DEFAULT_GUNZIP_RATIO )
        );

        try
        {
            const decompressed = gunzipSync( rawBuffer, { maxOutputLength : maxOutputLength });

            if( decompressed.byteLength > maxOutputLength )
            {
                throw new HTTPServerError( 413, 'Decompressed payload exceeds maximum allowed size' );
            }

            jsonText = decompressed.toString('utf8');
        }
        catch( err: unknown )
        {
            if( err instanceof HTTPServerError ){ throw err }

            const code = typeof err === 'object' && err !== null && 'code' in err
                ? ( err as { code? : unknown }).code
                : undefined;

            if( code === 'ERR_BUFFER_TOO_LARGE' || code === 'ERR_MEMORY_ALLOCATION_FAILED' )
            {
                throw new HTTPServerError( 413, 'Decompressed payload exceeds maximum allowed size' );
            }

            throw new BadRequestError( 'Invalid gzip request body' );
        }
    }
    else if( encoding === '' || encoding === 'identity' )
    {
        jsonText = rawBuffer.toString('utf8');
    }
    else
    {
        throw new HTTPServerError( 415, `Unsupported Content-Encoding: ${ encoding }` );
    }

    try
    {
        return JSON.parse( jsonText ) as unknown;
    }
    catch
    {
        throw new BadRequestError( 'Malformed JSON body' );
    }
}

export function countChunkSignals( chunk: Record<string, unknown> ): ChunkSignalCounts
{
    let errorCount = 0;
    let flawCount  = 0;

    if( Array.isArray( chunk.e ))
    {
        for( let i = 0; i < chunk.e.length; i++ )
        {
            const ev = chunk.e[ i ];

            if( !Array.isArray( ev ) || ev.length === 0 ){ continue }

            const op = ev[ 0 ];

            if( op === OP_ERROR )
            {
                errorCount += 1;
            }
            else if( op === OP_FLAW )
            {
                flawCount += 1;
            }
        }
    }

    return {
        errorCount : errorCount,
        flawCount  : flawCount
    };
}
