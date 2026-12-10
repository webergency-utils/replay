import type { ServerRequest } from '@webergency-utils/server';
import type { ServerConfig } from '../config.js';
import type { SessionModel } from '../models/SessionModel.js';
import
{
    assertProjectKeyAllowed,
    parseRequestBody,
    validateSessionPage
}
from '../validators/ingestSchema.js';

export interface SessionPageRouteDeps
{
    config   : ServerConfig
    sessions : SessionModel
}

export async function handleSessionPage( req: ServerRequest, deps: SessionPageRouteDeps )
{
    const raw     = await parseRequestBody( req, deps.config.maxChunkBytes );
    const payload = validateSessionPage( raw );

    assertProjectKeyAllowed( payload.projectKey, deps.config.allowedProjectKeys );

    await deps.sessions.recordPage( payload );

    return {
        ok        : true,
        sessionId : payload.sessionId
    };
}
