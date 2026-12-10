import 'dotenv/config';

export interface ServerConfig
{
    port               : number
    mongodbUri         : string
    mongodbDb          : string
    corsOrigin         : string
    allowedProjectKeys : string[]
    maxChunkBytes      : number
    retentionDays      : number
}

const DEFAULT_PORT            = 4000;
const DEFAULT_MONGODB_URI     = 'mongodb://127.0.0.1:27017';
const DEFAULT_MONGODB_DB      = 'replay';
const DEFAULT_CORS_ORIGIN     = '*';
const DEFAULT_MAX_CHUNK_BYTES = 524288;
const DEFAULT_RETENTION_DAYS  = 30;

function parsePositiveInt( raw: string | undefined, fallback: number ): number
{
    if( !raw ){ return fallback }

    const parsed = Number.parseInt( raw.trim(), 10 );

    if( !Number.isFinite( parsed ) || parsed <= 0 ){ return fallback }

    return parsed;
}

function parseNonNegativeInt( raw: string | undefined, fallback: number ): number
{
    if( raw === undefined || raw.trim() === '' ){ return fallback }

    const parsed = Number.parseInt( raw.trim(), 10 );

    if( !Number.isFinite( parsed ) || parsed < 0 ){ return fallback }

    return parsed;
}

function parseStringList( raw: string | undefined ): string[]
{
    if( !raw || !raw.trim()){ return [] }

    const items = raw.split( ',' );
    const out: string[] = [];

    for( let i = 0; i < items.length; i++ )
    {
        const trimmed = items[ i ].trim();

        if( trimmed.length > 0 )
        {
            out.push( trimmed );
        }
    }

    return out;
}

export function loadConfig( env: NodeJS.ProcessEnv = process.env ): ServerConfig
{
    return {
        port               : parsePositiveInt( env.PORT, DEFAULT_PORT ),
        mongodbUri         : env.MONGODB_URI?.trim() || DEFAULT_MONGODB_URI,
        mongodbDb          : env.MONGODB_DB?.trim() || DEFAULT_MONGODB_DB,
        corsOrigin         : env.CORS_ORIGIN?.trim() || DEFAULT_CORS_ORIGIN,
        allowedProjectKeys : parseStringList( env.ALLOWED_PROJECT_KEYS ),
        maxChunkBytes      : parsePositiveInt( env.MAX_CHUNK_BYTES, DEFAULT_MAX_CHUNK_BYTES ),
        retentionDays      : parseNonNegativeInt( env.RETENTION_DAYS, DEFAULT_RETENTION_DAYS )
    };
}

export const config: ServerConfig = loadConfig();
