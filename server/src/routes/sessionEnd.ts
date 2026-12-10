import type { ServerRequest } from '@webergency-utils/server';
import type { ServerConfig } from '../config.js';
import type { ChunkModel } from '../models/ChunkModel.js';
import type { SessionModel } from '../models/SessionModel.js';
import
{
    assertProjectKeyAllowed,
    countChunkSignals,
    parseRequestBody,
    validateSessionEnd
}
from '../validators/ingestSchema.js';

export interface SessionEndRouteDeps
{
    config   : ServerConfig
    sessions : SessionModel
    chunks   : ChunkModel
}

export async function handleSessionEnd( req: ServerRequest, deps: SessionEndRouteDeps )
{
    const raw     = await parseRequestBody( req, deps.config.maxChunkBytes );
    const payload = validateSessionEnd( raw );

    assertProjectKeyAllowed( payload.projectKey, deps.config.allowedProjectKeys );

    const requests    = payload.requests ?? [];
    const consoleLogs = payload.consoleLogs ?? [];
    let chunkSaved    = false;

    if( payload.chunk )
    {
        const fallbackFn = typeof payload.chunk.fn === 'number' && Number.isInteger( payload.chunk.fn )
            ? payload.chunk.fn
            : 0;
        const frameNumber = payload.frameNumber ?? fallbackFn;

        const insertResult = await deps.chunks.insertIdempotent({
            projectKey  : payload.projectKey,
            sessionId   : payload.sessionId,
            frameNumber : frameNumber,
            url         : '',
            viewport    : payload.viewport ?? { w : 0, h : 0 },
            dpr         : payload.dpr ?? 1,
            chunk       : payload.chunk,
            requests    : requests,
            consoleLogs : consoleLogs
        });

        chunkSaved = insertResult.inserted;

        if( insertResult.inserted )
        {
            const signals = countChunkSignals( payload.chunk );

            await deps.sessions.recordChunkStats({
                projectKey  : payload.projectKey,
                sessionId   : payload.sessionId,
                seenAt      : payload.endedAt,
                viewport    : payload.viewport,
                chunkInc    : 1,
                requestInc  : requests.length,
                consoleLogs : consoleLogs,
                errorInc    : signals.errorCount,
                flawInc     : signals.flawCount
            });
        }
    }
    else if( requests.length > 0 || consoleLogs.length > 0 )
    {
        await deps.sessions.recordChunkStats({
            projectKey  : payload.projectKey,
            sessionId   : payload.sessionId,
            seenAt      : payload.endedAt,
            viewport    : payload.viewport,
            chunkInc    : 0,
            requestInc  : requests.length,
            consoleLogs : consoleLogs,
            errorInc    : 0,
            flawInc     : 0
        });
    }

    await deps.sessions.markEnded({
        projectKey : payload.projectKey,
        sessionId  : payload.sessionId,
        endedAt    : payload.endedAt,
        durationMs : payload.durationMs,
        reason     : payload.reason,
        viewport   : payload.viewport
    });

    return {
        ok         : true,
        sessionId  : payload.sessionId,
        chunkSaved : chunkSaved
    };
}
