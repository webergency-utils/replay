import
{
    AbstractModel,
    AbstractModels
}
from '@liqd-js/mongodb-model';
import type { Collection, Db, Filter } from '@liqd-js/mongodb-model';
import type { RecordedConsoleEntry } from './ChunkModel.js';

export interface SessionViewportInfo
{
    w : number
    h : number
}

export interface SessionScreenInfo
{
    width       : number
    height      : number
    availWidth  : number
    availHeight : number
    colorDepth  : number
    dpr         : number
}

export interface SessionBrowserInfo
{
    name      : string
    version   : string
    userAgent : string
    language  : string
    platform  : string
    timezone  : string
}

export interface SessionDeviceInfo
{
    type        : 'mobile' | 'tablet' | 'desktop'
    os          : string
    osVersion   : string
    touchPoints : number
}

export interface SessionPageEntry
{
    timestamp : number
    fromUrl   : string
    toUrl     : string
    title     : string
    viewport  : SessionViewportInfo
    trigger   : 'pushState' | 'replaceState' | 'popstate' | 'hashchange' | 'navigation' | 'initial'
}

export interface ReplaySessionDBE
{
    _id             : string
    projectKey      : string
    sessionId       : string
    userId          : string | null
    metadata        : Record<string, unknown>
    url             : string
    referrer        : string
    title           : string
    browser         : SessionBrowserInfo | null
    device          : SessionDeviceInfo | null
    screen          : SessionScreenInfo | null
    viewport        : SessionViewportInfo | null
    pages           : SessionPageEntry[]
    startedAt       : number
    lastSeenAt      : number
    lastSeenDate    : Date
    endedAt         : number | null
    endReason       : string | null
    durationMs      : number
    chunkCount        : number
    requestCount      : number
    consoleLogCount   : number
    consoleErrorCount : number
    errorCount        : number
    flawCount         : number
}

export interface ReplaySessionDTO
{
    id                : string
    projectKey        : string
    sessionId         : string
    userId            : string | null
    metadata          : Record<string, unknown>
    url               : string
    referrer          : string
    title             : string
    browser           : SessionBrowserInfo | null
    device            : SessionDeviceInfo | null
    screen            : SessionScreenInfo | null
    viewport          : SessionViewportInfo | null
    pages             : SessionPageEntry[]
    startedAt         : number
    lastSeenAt        : number
    endedAt           : number | null
    endReason         : string | null
    durationMs        : number
    chunkCount        : number
    requestCount      : number
    consoleLogCount   : number
    consoleErrorCount : number
    errorCount        : number
    flawCount         : number
}

export interface SessionStartInput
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

export interface SessionPageInput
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

export interface SessionIdentifyInput
{
    projectKey : string
    sessionId  : string
    userId   ? : string | null
    key      ? : string
    value    ? : unknown
    metadata ? : Record<string, unknown>
    updatedAt  : number
}

export interface SessionChunkStatsInput
{
    projectKey    : string
    sessionId     : string
    seenAt        : number
    url         ? : string
    viewport    ? : SessionViewportInfo
    chunkInc      : number
    requestInc    : number
    consoleLogs ? : RecordedConsoleEntry[]
    errorInc      : number
    flawInc       : number
}

export interface SessionEndInput
{
    projectKey : string
    sessionId  : string
    endedAt    : number
    durationMs : number
    reason     : string
    url      ? : string
    viewport ? : SessionViewportInfo
}

export interface SessionListOptions
{
    userId ? : string
    limit    : number
    offset   : number
}

const SESSION_COLLECTION_NAME = 'replay_sessions';
const BLOCKED_METADATA_KEYS   = new Set<string>([ '__proto__', 'constructor', 'prototype' ]);

function isSafeMetadataKey( key: string ): boolean
{
    if( !key || BLOCKED_METADATA_KEYS.has( key )){ return false }

    if( key.startsWith( '$' ) || key.includes( '.' )){ return false }

    return true;
}

function toSessionDTO( dbe: ReplaySessionDBE ): ReplaySessionDTO
{
    return {
        id              : String( dbe._id ),
        projectKey      : dbe.projectKey,
        sessionId       : dbe.sessionId,
        userId          : dbe.userId ?? null,
        metadata        : dbe.metadata ?? {},
        url             : dbe.url ?? '',
        referrer        : dbe.referrer ?? '',
        title           : dbe.title ?? '',
        browser         : dbe.browser ?? null,
        device          : dbe.device ?? null,
        screen          : dbe.screen ?? null,
        viewport        : dbe.viewport ?? null,
        pages           : dbe.pages ?? [],
        startedAt       : dbe.startedAt,
        lastSeenAt      : dbe.lastSeenAt,
        endedAt         : dbe.endedAt ?? null,
        endReason       : dbe.endReason ?? null,
        durationMs      : dbe.durationMs ?? 0,
        chunkCount        : dbe.chunkCount ?? 0,
        requestCount      : dbe.requestCount ?? 0,
        consoleLogCount   : dbe.consoleLogCount ?? 0,
        consoleErrorCount : dbe.consoleErrorCount ?? 0,
        errorCount        : dbe.errorCount ?? 0,
        flawCount         : dbe.flawCount ?? 0
    };
}

type SessionModelExtensions =
{
    converters :
    {
        dto : { converter : ( dbe: ReplaySessionDBE ) => ReplaySessionDTO }
        dbe : { converter : ( dbe: ReplaySessionDBE ) => ReplaySessionDBE }
    }
}

export class SessionModel extends AbstractModel<ReplaySessionDBE, ReplaySessionDTO, SessionModelExtensions>
{
    constructor( models: AbstractModels, db: Db )
    {
        const collection: Collection<ReplaySessionDBE> = db.collection<ReplaySessionDBE>( SESSION_COLLECTION_NAME );

        super( models, collection, {
            converters :
            {
                dto : { converter : toSessionDTO },
                dbe : { converter : ( dbe: ReplaySessionDBE ) => dbe }
            }
        });
    }

    async ensureIndexes( retentionDays = 0 ): Promise<void>
    {
        await this.collection.createIndex(
            { projectKey : 1, sessionId : 1 },
            { unique : true, name : 'uniq_project_session' }
        );

        await this.collection.createIndex(
            { projectKey : 1, lastSeenAt : -1 },
            { name : 'idx_project_last_seen' }
        );

        await this.collection.createIndex(
            { projectKey : 1, userId : 1, lastSeenAt : -1 },
            { name : 'idx_project_user_last_seen' }
        );

        if( retentionDays > 0 )
        {
            await this.collection.createIndex(
                { lastSeenDate : 1 },
                {
                    expireAfterSeconds : Math.round( retentionDays * 86400 ),
                    name               : 'ttl_session_last_seen_date'
                }
            );
        }
    }

    async upsertStart( input: SessionStartInput ): Promise<void>
    {
        const now = Math.max( input.startedAt, Date.now());

        const pickStr = ( field: string, fallback: string ) =>
            ({ $cond : [ { $eq : [ { $ifNull : [ `$${ field }`, '' ] }, '' ] }, fallback, `$${ field }` ] });

        await this.collection.updateOne(
            { projectKey : input.projectKey, sessionId : input.sessionId },
            [
                {
                    $set :
                    {
                        _id               : { $ifNull : [ '$_id', await this.id() ] },
                        projectKey        : input.projectKey,
                        sessionId         : input.sessionId,
                        userId            : { $ifNull : [ '$userId', input.userId ] },
                        metadata          : { $ifNull : [ '$metadata', input.metadata ] },
                        url               : pickStr( 'url', input.url ),
                        referrer          : pickStr( 'referrer', input.referrer ),
                        title             : pickStr( 'title', input.title ),
                        browser           : { $ifNull : [ '$browser', input.browser ] },
                        device            : { $ifNull : [ '$device', input.device ] },
                        screen            : { $ifNull : [ '$screen', input.screen ] },
                        viewport          : { $ifNull : [ '$viewport', input.viewport ] },
                        pages             : { $ifNull : [ '$pages', [] ] },
                        startedAt         : { $min : [ { $ifNull : [ '$startedAt', input.startedAt ] }, input.startedAt ] },
                        lastSeenAt        : { $max : [ { $ifNull : [ '$lastSeenAt', 0 ] }, now ] },
                        lastSeenDate      : { $toDate : { $max : [ { $ifNull : [ '$lastSeenAt', 0 ] }, now ] } },
                        endedAt           : { $ifNull : [ '$endedAt', null ] },
                        endReason         : { $ifNull : [ '$endReason', null ] },
                        durationMs        : { $ifNull : [ '$durationMs', 0 ] },
                        chunkCount        : { $ifNull : [ '$chunkCount', 0 ] },
                        requestCount      : { $ifNull : [ '$requestCount', 0 ] },
                        consoleLogCount   : { $ifNull : [ '$consoleLogCount', 0 ] },
                        consoleErrorCount : { $ifNull : [ '$consoleErrorCount', 0 ] },
                        errorCount        : { $ifNull : [ '$errorCount', 0 ] },
                        flawCount         : { $ifNull : [ '$flawCount', 0 ] }
                    }
                }
            ],
            { upsert : true }
        );
    }

    async recordPage( input: SessionPageInput ): Promise<void>
    {
        const pageEntry: SessionPageEntry =
        {
            timestamp : input.timestamp,
            fromUrl   : input.fromUrl,
            toUrl     : input.toUrl,
            title     : input.title,
            viewport  : input.viewport,
            trigger   : input.trigger
        };

        const reopen =
        {
            $and :
            [
                { $ne : [ { $ifNull : [ '$endedAt', null ] }, null ] },
                { $gt : [ input.timestamp, '$endedAt' ] }
            ]
        };

        await this.collection.updateOne(
            { projectKey : input.projectKey, sessionId : input.sessionId },
            [
                {
                    $set :
                    {
                        _id               : { $ifNull : [ '$_id', await this.id() ] },
                        projectKey        : input.projectKey,
                        sessionId         : input.sessionId,
                        userId            : { $ifNull : [ '$userId', null ] },
                        metadata          : { $ifNull : [ '$metadata', {} ] },
                        referrer          : { $ifNull : [ '$referrer', '' ] },
                        browser           : { $ifNull : [ '$browser', null ] },
                        device            : { $ifNull : [ '$device', null ] },
                        screen            : { $ifNull : [ '$screen', null ] },
                        startedAt         : { $min : [ { $ifNull : [ '$startedAt', input.timestamp ] }, input.timestamp ] },
                        lastSeenAt        : { $max : [ { $ifNull : [ '$lastSeenAt', 0 ] }, input.timestamp ] },
                        lastSeenDate      : { $toDate : { $max : [ { $ifNull : [ '$lastSeenAt', 0 ] }, input.timestamp ] } },
                        durationMs        : { $ifNull : [ '$durationMs', 0 ] },
                        chunkCount        : { $ifNull : [ '$chunkCount', 0 ] },
                        requestCount      : { $ifNull : [ '$requestCount', 0 ] },
                        consoleLogCount   : { $ifNull : [ '$consoleLogCount', 0 ] },
                        consoleErrorCount : { $ifNull : [ '$consoleErrorCount', 0 ] },
                        errorCount        : { $ifNull : [ '$errorCount', 0 ] },
                        flawCount         : { $ifNull : [ '$flawCount', 0 ] },
                        url               : input.toUrl,
                        title             : input.title,
                        viewport          : input.viewport,
                        endedAt           : { $cond : [ reopen, null, { $ifNull : [ '$endedAt', null ] } ] },
                        endReason         : { $cond : [ reopen, null, { $ifNull : [ '$endReason', null ] } ] },
                        pages             : { $concatArrays : [ { $ifNull : [ '$pages', [] ] }, [ pageEntry ] ] }
                    }
                }
            ],
            { upsert : true }
        );
    }

    async identify( input: SessionIdentifyInput ): Promise<void>
    {
        const setDoc: Record<string, unknown> = {};
        let hasMetadataUpdate                 = false;

        if( input.userId !== undefined )
        {
            setDoc.userId = input.userId;
        }

        if( input.metadata )
        {
            for( const [ k, v ] of Object.entries( input.metadata ))
            {
                if( !isSafeMetadataKey( k )){ continue }

                setDoc[ `metadata.${ k }` ] = v;
                hasMetadataUpdate           = true;
            }
        }

        if( input.key !== undefined )
        {
            const trimmedKey = input.key.trim();

            if( isSafeMetadataKey( trimmedKey ))
            {
                setDoc[ `metadata.${ trimmedKey }` ] = input.value ?? null;
                hasMetadataUpdate                    = true;
            }
        }

        const setOnInsert: Record<string, unknown> =
        {
            _id             : await this.id(),
            projectKey      : input.projectKey,
            sessionId       : input.sessionId,
            url             : '',
            referrer        : '',
            title           : '',
            browser         : null,
            device          : null,
            screen          : null,
            viewport        : null,
            pages           : [],
            startedAt       : input.updatedAt,
            endedAt         : null,
            endReason       : null,
            durationMs      : 0,
            chunkCount        : 0,
            requestCount      : 0,
            consoleLogCount   : 0,
            consoleErrorCount : 0,
            errorCount        : 0,
            flawCount         : 0
        };

        if( input.userId === undefined )
        {
            setOnInsert.userId = null;
        }

        if( !hasMetadataUpdate )
        {
            setOnInsert.metadata = {};
        }

        const updateDoc: Record<string, unknown> =
        {
            $max :
            {
                lastSeenAt   : input.updatedAt,
                lastSeenDate : new Date( input.updatedAt )
            },
            $setOnInsert : setOnInsert
        };

        if( Object.keys( setDoc ).length > 0 )
        {
            updateDoc.$set = setDoc;
        }

        await this.collection.updateOne(
            { projectKey : input.projectKey, sessionId : input.sessionId },
            updateDoc,
            { upsert : true }
        );
    }

    async recordChunkStats( input: SessionChunkStatsInput ): Promise<void>
    {
        const consoleLogs     = input.consoleLogs ?? [];
        let consoleErrorCount = 0;

        for( let i = 0; i < consoleLogs.length; i++ )
        {
            if( consoleLogs[ i ].level === 'error' )
            {
                consoleErrorCount += 1;
            }
        }

        const isNewer =
        {
            $or :
            [
                { $eq : [ { $ifNull : [ '$endedAt', null ] }, null ] },
                { $gt : [ input.seenAt, '$endedAt' ] }
            ]
        };

        const setStage: Record<string, unknown> =
        {
            _id               : { $ifNull : [ '$_id', await this.id() ] },
            projectKey        : input.projectKey,
            sessionId         : input.sessionId,
            userId            : { $ifNull : [ '$userId', null ] },
            metadata          : { $ifNull : [ '$metadata', {} ] },
            referrer          : { $ifNull : [ '$referrer', '' ] },
            title             : { $ifNull : [ '$title', '' ] },
            browser           : { $ifNull : [ '$browser', null ] },
            device            : { $ifNull : [ '$device', null ] },
            screen            : { $ifNull : [ '$screen', null ] },
            pages             : { $ifNull : [ '$pages', [] ] },
            startedAt         : { $min : [ { $ifNull : [ '$startedAt', input.seenAt ] }, input.seenAt ] },
            lastSeenAt        : { $max : [ { $ifNull : [ '$lastSeenAt', 0 ] }, input.seenAt ] },
            lastSeenDate      : { $toDate : { $max : [ { $ifNull : [ '$lastSeenAt', 0 ] }, input.seenAt ] } },
            durationMs        : { $ifNull : [ '$durationMs', 0 ] },
            endedAt           : { $cond : [ isNewer, null, { $ifNull : [ '$endedAt', null ] } ] },
            endReason         : { $cond : [ isNewer, null, { $ifNull : [ '$endReason', null ] } ] },
            chunkCount        : { $add : [ { $ifNull : [ '$chunkCount', 0 ] }, input.chunkInc ] },
            requestCount      : { $add : [ { $ifNull : [ '$requestCount', 0 ] }, input.requestInc ] },
            consoleLogCount   : { $add : [ { $ifNull : [ '$consoleLogCount', 0 ] }, consoleLogs.length ] },
            consoleErrorCount : { $add : [ { $ifNull : [ '$consoleErrorCount', 0 ] }, consoleErrorCount ] },
            errorCount        : { $add : [ { $ifNull : [ '$errorCount', 0 ] }, input.errorInc ] },
            flawCount         : { $add : [ { $ifNull : [ '$flawCount', 0 ] }, input.flawInc ] },
            url               : input.url !== undefined ? { $cond : [ isNewer, input.url, { $ifNull : [ '$url', '' ] } ] } : { $ifNull : [ '$url', '' ] },
            viewport          : input.viewport !== undefined ? { $cond : [ isNewer, input.viewport, { $ifNull : [ '$viewport', null ] } ] } : { $ifNull : [ '$viewport', null ] }
        };

        await this.collection.updateOne(
            { projectKey : input.projectKey, sessionId : input.sessionId },
            [ { $set : setStage } ],
            { upsert : true }
        );
    }

    async markEnded( input: SessionEndInput ): Promise<void>
    {
        const isNewerOrUnset =
        {
            $or :
            [
                { $eq : [ { $ifNull : [ '$endedAt', null ] }, null ] },
                { $gte : [ input.endedAt, '$endedAt' ] }
            ]
        };

        const setStage: Record<string, unknown> =
        {
            _id               : { $ifNull : [ '$_id', await this.id() ] },
            projectKey        : input.projectKey,
            sessionId         : input.sessionId,
            userId            : { $ifNull : [ '$userId', null ] },
            metadata          : { $ifNull : [ '$metadata', {} ] },
            referrer          : { $ifNull : [ '$referrer', '' ] },
            title             : { $ifNull : [ '$title', '' ] },
            browser           : { $ifNull : [ '$browser', null ] },
            device            : { $ifNull : [ '$device', null ] },
            screen            : { $ifNull : [ '$screen', null ] },
            pages             : { $ifNull : [ '$pages', [] ] },
            startedAt         : { $ifNull : [ '$startedAt', Math.max( 0, input.endedAt - input.durationMs ) ] },
            lastSeenAt        : { $max : [ { $ifNull : [ '$lastSeenAt', 0 ] }, input.endedAt ] },
            lastSeenDate      : { $toDate : { $max : [ { $ifNull : [ '$lastSeenAt', 0 ] }, input.endedAt ] } },
            endedAt           : { $max : [ { $ifNull : [ '$endedAt', 0 ] }, input.endedAt ] },
            durationMs        : { $max : [ { $ifNull : [ '$durationMs', 0 ] }, input.durationMs ] },
            endReason         : { $cond : [ isNewerOrUnset, input.reason, '$endReason' ] },
            chunkCount        : { $ifNull : [ '$chunkCount', 0 ] },
            requestCount      : { $ifNull : [ '$requestCount', 0 ] },
            consoleLogCount   : { $ifNull : [ '$consoleLogCount', 0 ] },
            consoleErrorCount : { $ifNull : [ '$consoleErrorCount', 0 ] },
            errorCount        : { $ifNull : [ '$errorCount', 0 ] },
            flawCount         : { $ifNull : [ '$flawCount', 0 ] },
            url               : ( input.url !== undefined && input.url !== '' ) ? { $cond : [ isNewerOrUnset, input.url, { $ifNull : [ '$url', '' ] } ] } : { $ifNull : [ '$url', '' ] },
            viewport          : input.viewport !== undefined ? { $cond : [ isNewerOrUnset, input.viewport, { $ifNull : [ '$viewport', null ] } ] } : { $ifNull : [ '$viewport', null ] }
        };

        await this.collection.updateOne(
            { projectKey : input.projectKey, sessionId : input.sessionId },
            [ { $set : setStage } ],
            { upsert : true }
        );
    }

    async listByProject( projectKey: string, options: SessionListOptions ): Promise<{ items : ReplaySessionDTO[], total : number }>
    {
        const filter: Filter<ReplaySessionDBE> = { projectKey : projectKey };

        if( options.userId !== undefined )
        {
            filter.userId = options.userId;
        }

        const [ docs, total ] = await Promise.all([
            this.collection
                .find( filter )
                .sort({ lastSeenAt : -1 })
                .skip( options.offset )
                .limit( options.limit )
                .toArray(),
            this.collection.countDocuments( filter )
        ]);

        return {
            items : docs.map( toSessionDTO ),
            total : total
        };
    }

    async findBySessionId( sessionId: string, projectKey?: string ): Promise<ReplaySessionDTO | null>
    {
        const filter: Filter<ReplaySessionDBE> = projectKey !== undefined
            ? { projectKey : projectKey, sessionId : sessionId }
            : { sessionId : sessionId };

        const doc = await this.collection.findOne( filter );

        if( !doc ){ return null }

        return toSessionDTO( doc );
    }
}
