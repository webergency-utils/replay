import { BadRequestError, NotFoundError } from '@webergency-utils/server';
import type { ServerRequest } from '@webergency-utils/server';
import type { ServerConfig } from '../config.js';
import type { ChunkModel } from '../models/ChunkModel.js';
import type { SessionModel } from '../models/SessionModel.js';
import
{
    assertProjectKeyAllowed,
    validateSessionDetailQuery,
    validateSessionsListQuery
}
from '../validators/ingestSchema.js';

export interface SessionsRouteDeps
{
    config   : ServerConfig
    sessions : SessionModel
    chunks   : ChunkModel
}

export async function handleListSessions( req: ServerRequest, deps: SessionsRouteDeps )
{
    const query = validateSessionsListQuery( req.query );

    assertProjectKeyAllowed( query.projectKey, deps.config.allowedProjectKeys );

    const result = await deps.sessions.listByProject( query.projectKey, {
        userId : query.userId,
        limit  : query.limit,
        offset : query.offset
    });

    return {
        items  : result.items,
        total  : result.total,
        limit  : query.limit,
        offset : query.offset
    };
}

export async function handleGetSession( req: ServerRequest, deps: SessionsRouteDeps )
{
    const sessionId = ( req.getParam( 'sessionId' ) ?? '' ).trim();

    if( !sessionId )
    {
        throw new BadRequestError( 'sessionId parameter is required' );
    }

    const query = validateSessionDetailQuery( req.query );

    if( query.projectKey !== undefined )
    {
        assertProjectKeyAllowed( query.projectKey, deps.config.allowedProjectKeys );
    }

    const session = await deps.sessions.findBySessionId( sessionId, query.projectKey );

    if( !session )
    {
        throw new NotFoundError( `Session not found: ${ sessionId }` );
    }

    assertProjectKeyAllowed( session.projectKey, deps.config.allowedProjectKeys );

    const chunks = await deps.chunks.listBySession( session.projectKey, session.sessionId, query.decode );

    return {
        session : session,
        chunks  : chunks
    };
}
