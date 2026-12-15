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
    endedAt         : number | null
    endReason       : string | null
    durationMs      : number
    chunkCount      : number
    requestCount    : number
    consoleLogCount : number
    errorCount      : number
    flawCount       : number
}

export interface ReplaySessionDTO
{
    id              : string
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
    endedAt         : number | null
    endReason       : string | null
    durationMs      : number
    chunkCount      : number
    requestCount    : number
    consoleLogCount : number
    errorCount      : number
    flawCount       : number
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
        chunkCount      : dbe.chunkCount ?? 0,
        requestCount    : dbe.requestCount ?? 0,
        consoleLogCount : dbe.consoleLogCount ?? 0,
        errorCount      : dbe.errorCount ?? 0,
        flawCount       : dbe.flawCount ?? 0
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

    async ensureIndexes(): Promise<void>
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
    }

    async upsertStart( input: SessionStartInput ): Promise<void>
    {
        const now = Math.max( input.startedAt, Date.now());

        await this.collection.updateOne(
            { projectKey : input.projectKey, sessionId : input.sessionId },
            {
                $set :
                {
                    userId   : input.userId,
                    metadata : input.metadata,
                    url      : input.url,
                    referrer : input.referrer,
                    title    : input.title,
                    browser  : input.browser,
                    device   : input.device,
                    screen   : input.screen,
                    viewport : input.viewport
                },
                $min :
                {
                    startedAt : input.startedAt
                },
                $max :
                {
                    lastSeenAt : now
                },
                $setOnInsert :
                {
                    _id             : await this.id(),
                    projectKey      : input.projectKey,
                    sessionId       : input.sessionId,
                    pages           : [],
                    endedAt         : null,
                    endReason       : null,
                    durationMs      : 0,
                    chunkCount      : 0,
                    requestCount    : 0,
                    consoleLogCount : 0,
                    errorCount      : 0,
                    flawCount       : 0
                }
            },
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

        await this.collection.updateOne(
            { projectKey : input.projectKey, sessionId : input.sessionId },
            {
                $set :
                {
                    url       : input.toUrl,
                    title     : input.title,
                    viewport  : input.viewport,
                    endedAt   : null,
                    endReason : null
                },
                $push :
                {
                    pages : pageEntry
                },
                $max :
                {
                    lastSeenAt : input.timestamp
                },
                $setOnInsert :
                {
                    _id             : await this.id(),
                    projectKey      : input.projectKey,
                    sessionId       : input.sessionId,
                    userId          : null,
                    metadata        : {},
                    referrer        : '',
                    browser         : null,
                    device          : null,
                    screen          : null,
                    startedAt       : input.timestamp,
                    durationMs      : 0,
                    chunkCount      : 0,
                    requestCount    : 0,
                    consoleLogCount : 0,
                    errorCount      : 0,
                    flawCount       : 0
                }
            },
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
            chunkCount      : 0,
            requestCount    : 0,
            consoleLogCount : 0,
            errorCount      : 0,
            flawCount       : 0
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
                lastSeenAt : input.updatedAt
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
        const setFields: Partial<ReplaySessionDBE> =
        {
            endedAt   : null,
            endReason : null
        };

        if( input.url !== undefined )
        {
            setFields.url = input.url;
        }

        if( input.viewport !== undefined )
        {
            setFields.viewport = input.viewport;
        }

        const consoleLogs     = input.consoleLogs ?? [];
        let consoleErrorCount = 0;

        for( let i = 0; i < consoleLogs.length; i++ )
        {
            if( consoleLogs[ i ].level === 'error' )
            {
                consoleErrorCount += 1;
            }
        }

        const updateDoc: Record<string, unknown> =
        {
            $set : setFields,
            $max :
            {
                lastSeenAt : input.seenAt
            },
            $inc :
            {
                chunkCount      : input.chunkInc,
                requestCount    : input.requestInc,
                consoleLogCount : consoleLogs.length,
                errorCount      : input.errorInc + consoleErrorCount,
                flawCount       : input.flawInc
            },
            $setOnInsert :
            {
                _id        : await this.id(),
                projectKey : input.projectKey,
                sessionId  : input.sessionId,
                userId     : null,
                metadata   : {},
                referrer   : '',
                title      : '',
                browser    : null,
                device     : null,
                screen     : null,
                pages      : [],
                startedAt  : input.seenAt,
                durationMs : 0
            }
        };

        await this.collection.updateOne(
            { projectKey : input.projectKey, sessionId : input.sessionId },
            updateDoc,
            { upsert : true }
        );
    }

    async markEnded( input: SessionEndInput ): Promise<void>
    {
        const setFields: Partial<ReplaySessionDBE> =
        {
            endedAt    : input.endedAt,
            endReason  : input.reason,
            durationMs : input.durationMs
        };

        if( input.url !== undefined && input.url !== '' )
        {
            setFields.url = input.url;
        }

        if( input.viewport !== undefined )
        {
            setFields.viewport = input.viewport;
        }

        const setOnInsert: Record<string, unknown> =
        {
            _id             : await this.id(),
            projectKey      : input.projectKey,
            sessionId       : input.sessionId,
            userId          : null,
            metadata        : {},
            referrer        : '',
            title           : '',
            browser         : null,
            device          : null,
            screen          : null,
            pages           : [],
            startedAt       : Math.max( 0, input.endedAt - input.durationMs ),
            chunkCount      : 0,
            requestCount    : 0,
            consoleLogCount : 0,
            errorCount      : 0,
            flawCount       : 0
        };

        if( setFields.url === undefined )
        {
            setOnInsert.url = '';
        }

        await this.collection.updateOne(
            { projectKey : input.projectKey, sessionId : input.sessionId },
            {
                $set : setFields,
                $max :
                {
                    lastSeenAt : input.endedAt
                },
                $setOnInsert : setOnInsert
            },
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
