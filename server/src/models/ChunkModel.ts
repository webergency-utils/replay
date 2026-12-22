import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';
import
{
    AbstractModel,
    AbstractModels,
    Binary
}
from '@liqd-js/mongodb-model';
import type { Collection, Db } from '@liqd-js/mongodb-model';
import type { SessionViewportInfo } from './SessionModel.js';

export interface RecordedNetworkRequest
{
    ts         : number
    method     : string
    url        : string
    status     : number
    durationMs : number
    ok         : boolean
    error    ? : string
}

export type RecordedConsoleLevel = 'log' | 'info' | 'warn' | 'error' | 'debug';

export interface RecordedConsoleEntry
{
    ts      : number
    level   : RecordedConsoleLevel
    message : string
    args  ? : string[]
}

export interface ReplayChunkDBE
{
    _id             : string
    projectKey      : string
    sessionId       : string
    frameNumber     : number
    url             : string
    viewport        : SessionViewportInfo
    dpr             : number
    chunkGz         : Binary | Buffer
    chunkEncoding   : 'gzip'
    rawBytes        : number
    compressedBytes : number
    requests        : RecordedNetworkRequest[]
    consoleLogs     : RecordedConsoleEntry[]
    createdAt       : Date
}

export interface ReplayChunkDTO
{
    id              : string
    projectKey      : string
    sessionId       : string
    frameNumber     : number
    url             : string
    viewport        : SessionViewportInfo
    dpr             : number
    chunkEncoding   : 'gzip'
    chunkGzBase64   : string
    rawBytes        : number
    compressedBytes : number
    requests        : RecordedNetworkRequest[]
    consoleLogs     : RecordedConsoleEntry[]
    createdAt       : string
    chunk         ? : Record<string, unknown>
}

export interface ChunkInsertInput
{
    projectKey    : string
    sessionId     : string
    frameNumber   : number
    url           : string
    viewport      : SessionViewportInfo
    dpr           : number
    chunk         : Record<string, unknown>
    requests      : RecordedNetworkRequest[]
    consoleLogs ? : RecordedConsoleEntry[]
    createdAt   ? : Date
}

export interface ChunkInsertResult
{
    inserted        : boolean
    rawBytes        : number
    compressedBytes : number
}

export interface ResidualInsertInput
{
    projectKey    : string
    sessionId     : string
    seenAt        : number
    url           : string
    viewport      : SessionViewportInfo
    dpr           : number
    requests      : RecordedNetworkRequest[]
    consoleLogs ? : RecordedConsoleEntry[]
}

const CHUNK_COLLECTION_NAME = 'replay_chunks';
const SECONDS_PER_DAY       = 86400;
const MONGO_DUPLICATE_KEY   = 11000;
const MAX_PLAYBACK_GUNZIP   = 32 * 1024 * 1024;
const gzipAsync             = promisify( gzip );
const gunzipAsync           = promisify( gunzip );

function extractChunkBuffer( value: Binary | Buffer ): Buffer
{
    if( Buffer.isBuffer( value )){ return value }

    return Buffer.from( value.buffer.buffer, value.buffer.byteOffset, value.length());
}

function toChunkDTO( dbe: ReplayChunkDBE ): ReplayChunkDTO
{
    const isResidual = dbe.frameNumber === 0;
    const gzBuffer   = extractChunkBuffer( dbe.chunkGz );

    return {
        id              : String( dbe._id ),
        projectKey      : dbe.projectKey,
        sessionId       : dbe.sessionId,
        frameNumber     : dbe.frameNumber,
        url             : dbe.url ?? '',
        viewport        : dbe.viewport ?? { w : 0, h : 0 },
        dpr             : dbe.dpr ?? 1,
        chunkEncoding   : 'gzip',
        chunkGzBase64   : isResidual ? '' : gzBuffer.toString('base64'),
        rawBytes        : dbe.rawBytes,
        compressedBytes : dbe.compressedBytes,
        requests        : dbe.requests ?? [],
        consoleLogs     : dbe.consoleLogs ?? [],
        createdAt       : dbe.createdAt instanceof Date ? dbe.createdAt.toISOString() : String( dbe.createdAt )
    };
}

async function toChunkDTOAsync( dbe: ReplayChunkDBE, decode = false ): Promise<ReplayChunkDTO>
{
    const dto = toChunkDTO( dbe );

    if( decode && dbe.frameNumber !== 0 )
    {
        const gzBuffer = extractChunkBuffer( dbe.chunkGz );
        const rawJson  = ( await gunzipAsync( gzBuffer, { maxOutputLength : MAX_PLAYBACK_GUNZIP })).toString('utf8');
        dto.chunk      = JSON.parse( rawJson ) as Record<string, unknown>;
    }

    return dto;
}

type ChunkModelExtensions =
{
    converters :
    {
        dto : { converter : ( dbe: ReplayChunkDBE ) => ReplayChunkDTO }
        dbe : { converter : ( dbe: ReplayChunkDBE ) => ReplayChunkDBE }
    }
}

export class ChunkModel extends AbstractModel<ReplayChunkDBE, ReplayChunkDTO, ChunkModelExtensions>
{
    constructor( models: AbstractModels, db: Db )
    {
        const collection: Collection<ReplayChunkDBE> = db.collection<ReplayChunkDBE>( CHUNK_COLLECTION_NAME );

        super( models, collection, {
            converters :
            {
                dto : { converter : ( dbe: ReplayChunkDBE ) => toChunkDTO( dbe ) },
                dbe : { converter : ( dbe: ReplayChunkDBE ) => dbe }
            }
        });
    }

    async ensureIndexes( retentionDays: number ): Promise<void>
    {
        await this.collection.createIndex(
            { projectKey : 1, sessionId : 1, frameNumber : 1 },
            { unique : true, name : 'uniq_project_session_frame' }
        );

        if( retentionDays > 0 )
        {
            await this.collection.createIndex(
                { createdAt : 1 },
                {
                    expireAfterSeconds : Math.round( retentionDays * SECONDS_PER_DAY ),
                    name               : 'ttl_chunk_created_at'
                }
            );
        }
    }

    async insertIdempotent( input: ChunkInsertInput ): Promise<ChunkInsertResult>
    {
        const serialized = JSON.stringify( input.chunk );
        const rawBuffer  = Buffer.from( serialized, 'utf8' );
        const gzBuffer   = await gzipAsync( rawBuffer );

        const doc: Omit<ReplayChunkDBE, '_id'> =
        {
            projectKey      : input.projectKey,
            sessionId       : input.sessionId,
            frameNumber     : input.frameNumber,
            url             : input.url,
            viewport        : input.viewport,
            dpr             : input.dpr,
            chunkGz         : new Binary( gzBuffer ),
            chunkEncoding   : 'gzip',
            rawBytes        : rawBuffer.byteLength,
            compressedBytes : gzBuffer.byteLength,
            requests        : input.requests,
            consoleLogs     : input.consoleLogs ?? [],
            createdAt       : input.createdAt ?? new Date()
        };

        try
        {
            await this.create( doc );

            return {
                inserted        : true,
                rawBytes        : rawBuffer.byteLength,
                compressedBytes : gzBuffer.byteLength
            };
        }
        catch( err: unknown )
        {
            const code = typeof err === 'object' && err !== null && 'code' in err
                ? ( err as { code? : unknown }).code
                : undefined;

            if( code === MONGO_DUPLICATE_KEY )
            {
                return {
                    inserted        : false,
                    rawBytes        : rawBuffer.byteLength,
                    compressedBytes : gzBuffer.byteLength
                };
            }

            throw err;
        }
    }

    async listBySession( projectKey: string, sessionId: string, decode = false ): Promise<ReplayChunkDTO[]>
    {
        const docs = await this.collection
            .find({ projectKey : projectKey, sessionId : sessionId })
            .sort({ frameNumber : 1 })
            .toArray();

        return Promise.all( docs.map(( dbe ) => toChunkDTOAsync( dbe, decode )));
    }

    async appendOrInsertResidual( input: ResidualInsertInput ): Promise<void>
    {
        const requests    = input.requests ?? [];
        const consoleLogs = input.consoleLogs ?? [];

        if( requests.length === 0 && consoleLogs.length === 0 ){ return }

        const pushResidual = async (): Promise<boolean> =>
        {
            const latest = await this.collection.findOne(
                { projectKey : input.projectKey, sessionId : input.sessionId },
                { sort : { frameNumber : -1 }, projection : { _id : 1 } }
            );

            if( !latest ){ return false }

            const pushDoc: Record<string, unknown> = {};

            if( requests.length > 0 ){ pushDoc.requests = { $each : requests } }

            if( consoleLogs.length > 0 ){ pushDoc.consoleLogs = { $each : consoleLogs } }

            await this.collection.updateOne({ _id : latest._id }, { $push : pushDoc });

            return true;
        };

        if( await pushResidual()){ return }

        const emptyChunk =
        {
            v  : 3,
            ts : input.seenAt,
            d  : 0,
            st : [ 0, 0, 0, 0, 0, 0, 0 ],
            e  : []
        };

        const res = await this.insertIdempotent({
            projectKey  : input.projectKey,
            sessionId   : input.sessionId,
            frameNumber : 0,
            url         : input.url,
            viewport    : input.viewport,
            dpr         : input.dpr,
            chunk       : emptyChunk,
            requests    : requests,
            consoleLogs : consoleLogs,
            createdAt   : new Date( input.seenAt )
        });

        if( !res.inserted )
        {
            await pushResidual();
        }
    }
}
