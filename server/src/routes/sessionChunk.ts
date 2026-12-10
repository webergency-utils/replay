import type { ServerRequest } from '@webergency-utils/server';
import type { ServerConfig } from '../config.js';
import type { ChunkModel } from '../models/ChunkModel.js';
import type { SessionModel } from '../models/SessionModel.js';
import
{
    assertProjectKeyAllowed,
    countChunkSignals,
    parseRequestBody,
    validateSessionChunk
}
from '../validators/ingestSchema.js';

export interface SessionChunkRouteDeps
{
    config   : ServerConfig
    sessions : SessionModel
    chunks   : ChunkModel
}

export async function handleSessionChunk( req: ServerRequest, deps: SessionChunkRouteDeps )
{
    const raw     = await parseRequestBody( req, deps.config.maxChunkBytes );
    const payload = validateSessionChunk( raw );

    assertProjectKeyAllowed( payload.projectKey, deps.config.allowedProjectKeys );

    const insertResult = await deps.chunks.insertIdempotent({
        projectKey  : payload.projectKey,
        sessionId   : payload.sessionId,
        frameNumber : payload.frameNumber,
        url         : payload.url,
        viewport    : payload.viewport,
        dpr         : payload.dpr,
        chunk       : payload.chunk,
        requests    : payload.requests,
        consoleLogs : payload.consoleLogs
    });

    if( insertResult.inserted )
    {
        const signals = countChunkSignals( payload.chunk );

        await deps.sessions.recordChunkStats({
            projectKey  : payload.projectKey,
            sessionId   : payload.sessionId,
            seenAt      : payload.sentAt,
            url         : payload.url,
            viewport    : payload.viewport,
            chunkInc    : 1,
            requestInc  : payload.requests.length,
            consoleLogs : payload.consoleLogs,
            errorInc    : signals.errorCount,
            flawInc     : signals.flawCount
        });
    }

    return {
        ok              : true,
        sessionId       : payload.sessionId,
        frameNumber     : payload.frameNumber,
        duplicate       : !insertResult.inserted,
        rawBytes        : insertResult.rawBytes,
        compressedBytes : insertResult.compressedBytes
    };
}
