import type { ServerRequest } from '@webergency-utils/server';
import type { ServerConfig } from '../config.js';
import type { SessionModel } from '../models/SessionModel.js';
import
{
    assertProjectKeyAllowed,
    parseRequestBody,
    validateSessionIdentify
}
from '../validators/ingestSchema.js';

export interface SessionIdentifyRouteDeps
{
    config   : ServerConfig
    sessions : SessionModel
}

export async function handleSessionIdentify( req: ServerRequest, deps: SessionIdentifyRouteDeps )
{
    const raw     = await parseRequestBody( req, deps.config.maxChunkBytes );
    const payload = validateSessionIdentify( raw );

    assertProjectKeyAllowed( payload.projectKey, deps.config.allowedProjectKeys );

    await deps.sessions.identify({
        projectKey : payload.projectKey,
        sessionId  : payload.sessionId,
        userId     : payload.userId,
        key        : payload.key,
        value      : payload.value,
        metadata   : payload.metadata,
        updatedAt  : payload.updatedAt
    });

    return {
        ok        : true,
        sessionId : payload.sessionId
    };
}
