export type ErrorLike
    =
        {
            name   ? : unknown
            message  : string
            stack  ? : string
        };

export function truncateText( text: string, maxLen: number ): string
{
    return text.length > maxLen ? text.slice( 0, maxLen ) : text;
}

function safeString( value: unknown ): string
{
    try
    {
        return String( value );
    }
    catch
    {
        return '[Unserializable error]';
    }
}

export function isErrorLike( val: unknown ): val is ErrorLike
{
    if( val instanceof Error ){ return true }

    if( typeof val !== 'object' || val === null ){ return false }

    try
    {
        return typeof ( val as ErrorLike ).message === 'string' && typeof ( val as ErrorLike ).stack === 'string';
    }
    catch
    {
        return false;
    }
}

export function formatErrorHeader( err: { name? : unknown, message? : unknown }, fallbackMessage?: string ): string
{
    const name = typeof err.name === 'string' && err.name ? err.name : 'Error';
    const msg  = typeof err.message === 'string' && err.message ? err.message : fallbackMessage;

    return msg ? `${ name }: ${ msg }` : name;
}

export function formatBoundedErrorStack( err: ErrorLike, maxFrames = 4 ): string
{
    const name   = typeof err.name === 'string' && err.name ? err.name : 'Error';
    const header = formatErrorHeader( err );

    if( typeof err.stack !== 'string' || !err.stack ){ return header }

    const lines            = err.stack.split( '\n' );
    const headerLines      = header.split( '\n' );
    const frames: string[] = [];
    let skippedHeader      = false;

    for( let i = 0; i < lines.length && frames.length < maxFrames; i++ )
    {
        const line = lines[ i ]!.trimEnd();

        if( !line ){ continue }

        if( !skippedHeader )
        {
            if( i < headerLines.length && ( line === headerLines[ i ]!.trimEnd() || ( i === 0 && ( line === err.message || line.startsWith( `${ name }:` )))))
            {
                if( i === headerLines.length - 1 ){ skippedHeader = true }

                continue;
            }

            skippedHeader = true;
        }

        frames.push( line );
    }

    return frames.length > 0 ? `${ header }\n${ frames.join( '\n' ) }` : header;
}

export function extractStackIfPresent( candidate: unknown ): string | undefined
{
    try
    {
        const raw = ( candidate as { stack? : unknown } | null | undefined )?.stack;

        return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
    }
    catch
    {
        return undefined;
    }
}

export function formatUnknownErrorValue( value: unknown ): string
{
    if( isErrorLike( value ))
    {
        try
        {
            return formatErrorHeader( value );
        }
        catch
        {
            return '[Unserializable error]';
        }
    }

    if( typeof value === 'string' ){ return value }

    if( value === undefined || value === null || typeof value !== 'object' ){ return safeString( value ) }

    try
    {
        return JSON.stringify( value ) ?? safeString( value );
    }
    catch
    {
        return safeString( value );
    }
}
