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

function resolveChunkFrameNumber( chunk: Record<string, unknown>, explicit?: number ): number
{
    if( explicit !== undefined ){ return explicit }

    return typeof chunk.fn === 'number' && Number.isInteger( chunk.fn ) ? chunk.fn : 0;
}

export async function handleSessionEnd( req: ServerRequest, deps: SessionEndRouteDeps )
{
    const raw     = await parseRequestBody( req, deps.config.maxChunkBytes );
    const payload = validateSessionEnd( raw );

    assertProjectKeyAllowed( payload.projectKey, deps.config.allowedProjectKeys );

    const requests    = payload.requests ?? [];
    const consoleLogs = payload.consoleLogs ?? [];
    const endUrl      = payload.url ?? '';
    const viewport    = payload.viewport ?? { w : 0, h : 0 };
    const dpr         = payload.dpr ?? 1;
    let chunkSaved    = false;
    let attachedMeta  = false;

    const chunkEntries: Array<{ frameNumber : number, chunk : Record<string, unknown> }> = [];

    if( payload.chunk )
    {
        chunkEntries.push({
            frameNumber : resolveChunkFrameNumber( payload.chunk, payload.frameNumber ),
            chunk       : payload.chunk
        });
    }

    if( payload.chunks )
    {
        for( let i = 0; i < payload.chunks.length; i++ )
        {
            const extraChunk = payload.chunks[ i ]!;

            chunkEntries.push({
                frameNumber : resolveChunkFrameNumber( extraChunk ),
                chunk       : extraChunk
            });
        }
    }

    for( let i = 0; i < chunkEntries.length; i++ )
    {
        const entry        = chunkEntries[ i ]!;
        const entryReqs    = attachedMeta ? [] : requests;
        const entryLogs    = attachedMeta ? [] : consoleLogs;
        const insertResult = await deps.chunks.insertIdempotent({
            projectKey  : payload.projectKey,
            sessionId   : payload.sessionId,
            frameNumber : entry.frameNumber,
            url         : endUrl,
            viewport    : viewport,
            dpr         : dpr,
            chunk       : entry.chunk,
            requests    : entryReqs,
            consoleLogs : entryLogs
        });

        if( insertResult.inserted )
        {
            chunkSaved   = true;
            attachedMeta = true;
            const signals = countChunkSignals( entry.chunk );

            await deps.sessions.recordChunkStats({
                projectKey  : payload.projectKey,
                sessionId   : payload.sessionId,
                seenAt      : payload.endedAt,
                ...( payload.url !== undefined ? { url : payload.url } : {}),
                viewport    : payload.viewport,
                chunkInc    : 1,
                requestInc  : entryReqs.length,
                consoleLogs : entryLogs,
                errorInc    : signals.errorCount,
                flawInc     : signals.flawCount
            });
        }
    }

    if( !attachedMeta && ( requests.length > 0 || consoleLogs.length > 0 ))
    {
        await deps.chunks.appendOrInsertResidual({
            projectKey  : payload.projectKey,
            sessionId   : payload.sessionId,
            seenAt      : payload.endedAt,
            url         : endUrl,
            viewport    : viewport,
            dpr         : dpr,
            requests    : requests,
            consoleLogs : consoleLogs
        });

        await deps.sessions.recordChunkStats({
            projectKey  : payload.projectKey,
            sessionId   : payload.sessionId,
            seenAt      : payload.endedAt,
            ...( payload.url !== undefined ? { url : payload.url } : {}),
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
        ...( payload.url !== undefined ? { url : payload.url } : {}),
        viewport   : payload.viewport
    });

    return {
        ok         : true,
        sessionId  : payload.sessionId,
        chunkSaved : chunkSaved
    };
}
