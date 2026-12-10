import type { ServerRequest } from '@webergency-utils/server';
import type { ServerConfig } from '../config.js';
import type { SessionModel } from '../models/SessionModel.js';
import
{
    assertProjectKeyAllowed,
    parseRequestBody,
    validateSessionStart
}
from '../validators/ingestSchema.js';

export interface SessionStartRouteDeps
{
    config   : ServerConfig
    sessions : SessionModel
}

export async function handleSessionStart( req: ServerRequest, deps: SessionStartRouteDeps )
{
    const raw     = await parseRequestBody( req, deps.config.maxChunkBytes );
    const payload = validateSessionStart( raw );

    assertProjectKeyAllowed( payload.projectKey, deps.config.allowedProjectKeys );

    await deps.sessions.upsertStart( payload );

    return {
        ok        : true,
        sessionId : payload.sessionId
    };
}
