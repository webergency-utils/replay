import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { ForbiddenError, NotFoundError } from '@webergency-utils/server';
import type { ServerRequest } from '@webergency-utils/server';
import type { ServerConfig } from '../config.js';

export interface AssetsRouteDeps
{
    config : ServerConfig
}

const CONTENT_TYPES = new Map<string, string>
([
    [ '.js', 'application/javascript; charset=utf-8' ],
    [ '.mjs', 'application/javascript; charset=utf-8' ],
    [ '.cjs', 'application/javascript; charset=utf-8' ],
    [ '.json', 'application/json; charset=utf-8' ],
    [ '.map', 'application/json; charset=utf-8' ],
    [ '.d.ts', 'text/plain; charset=utf-8' ],
    [ '.d.cts', 'text/plain; charset=utf-8' ]
]);

const DEFAULT_CONTENT_TYPE = 'application/octet-stream';

function resolveContentType( fileName: string ): string
{
    const lower = fileName.toLowerCase();

    if( lower.endsWith( '.d.ts' )){ return CONTENT_TYPES.get( '.d.ts' ) ?? DEFAULT_CONTENT_TYPE }

    if( lower.endsWith( '.d.cts' )){ return CONTENT_TYPES.get( '.d.cts' ) ?? DEFAULT_CONTENT_TYPE }

    const ext = path.extname( lower );

    return CONTENT_TYPES.get( ext ) ?? DEFAULT_CONTENT_TYPE;
}

function extractSegments( req: ServerRequest ): string[]
{
    const rawParam: unknown = req.getParam( 'filePath' );

    if( Array.isArray( rawParam ))
    {
        return rawParam.map(( item ) => String( item ));
    }

    if( typeof rawParam === 'string' && rawParam.length > 0 )
    {
        return rawParam.split( '/' );
    }

    return [];
}

function resolveSafeAssetPath( distDir: string, segments: string[] ): string
{
    if( segments.length === 0 ){ throw new NotFoundError( 'Asset not found' ) }

    for( let i = 0; i < segments.length; i++ )
    {
        const seg = segments[ i ];

        if( !seg || seg === '.' || seg === '..' )
        {
            throw new ForbiddenError( 'Invalid asset path' );
        }

        if( seg.includes( '\0' ) || seg.includes( '/' ) || seg.includes( '\\' ))
        {
            throw new ForbiddenError( 'Invalid asset path' );
        }
    }

    const rootDir    = path.resolve( distDir );
    const rootPrefix = rootDir.endsWith( path.sep ) ? rootDir : `${ rootDir }${ path.sep }`;
    const targetPath = path.resolve( rootDir, ...segments );

    if( targetPath === rootDir || !targetPath.startsWith( rootPrefix ))
    {
        throw new ForbiddenError( 'Invalid asset path' );
    }

    return targetPath;
}

export async function handleGetAsset( req: ServerRequest, deps: AssetsRouteDeps ): Promise<Response>
{
    const segments   = extractSegments( req );
    const targetPath = resolveSafeAssetPath( deps.config.frontendDistDir, segments );

    let fileStat;

    try
    {
        fileStat = await stat( targetPath );
    }
    catch
    {
        throw new NotFoundError( 'Asset not found' );
    }

    if( !fileStat.isFile()){ throw new NotFoundError( 'Asset not found' ) }

    let realRoot;
    let realTarget;

    try
    {
        [ realRoot, realTarget ] = await Promise.all([
            realpath( deps.config.frontendDistDir ),
            realpath( targetPath )
        ]);
    }
    catch
    {
        throw new NotFoundError( 'Asset not found' );
    }

    const realRootPrefix = realRoot.endsWith( path.sep ) ? realRoot : `${ realRoot }${ path.sep }`;

    if( realTarget === realRoot || !realTarget.startsWith( realRootPrefix ))
    {
        throw new ForbiddenError( 'Invalid asset path' );
    }

    const headers =
    {
        'Content-Type'                  : resolveContentType( realTarget ),
        'Content-Length'                : String( fileStat.size ),
        'Cache-Control'                 : 'no-cache',
        'Cross-Origin-Resource-Policy'  : 'cross-origin',
        'Access-Control-Allow-Origin'   : '*'
    };

    if( req.method === 'HEAD' )
    {
        return new Response( null, {
            status  : 200,
            headers : headers
        });
    }

    const content = await readFile( realTarget );

    return new Response( content, {
        status  : 200,
        headers : headers
    });
}
