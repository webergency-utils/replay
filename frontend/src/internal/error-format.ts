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

export function isErrorLike( val: unknown ): val is ErrorLike
{
    return val instanceof Error
        || ( typeof val === 'object' && val !== null
            && typeof ( val as ErrorLike ).message === 'string'
            && typeof ( val as ErrorLike ).stack === 'string' );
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
    const frames: string[] = [];

    for( let i = 0; i < lines.length && frames.length < maxFrames; i++ )
    {
        const line = lines[ i ]!.trimEnd();

        if( !line ){ continue }

        if( i === 0 && ( line === header || line === err.message || line.startsWith( `${ name }:` ))){ continue }

        frames.push( line );
    }

    return frames.length > 0 ? `${ header }\n${ frames.join( '\n' ) }` : header;
}

export function extractStackIfPresent( candidate: unknown ): string | undefined
{
    const raw = ( candidate as { stack? : unknown } | null | undefined )?.stack;

    return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
}

export function formatUnknownErrorValue( value: unknown ): string
{
    if( isErrorLike( value )){ return formatErrorHeader( value ) }

    if( typeof value === 'string' ){ return value }

    if( value === undefined || value === null || typeof value !== 'object' ){ return String( value ) }

    try
    {
        return JSON.stringify( value ) ?? String( value );
    }
    catch
    {
        return String( value );
    }
}
