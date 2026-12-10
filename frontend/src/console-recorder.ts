export type ConsoleLogLevel
    = 'log' | 'info' | 'warn' | 'error' | 'debug';

export type RecordConsoleConfig
    = boolean | ConsoleLogLevel | ReadonlyArray<ConsoleLogLevel> | string;

export type RecordedConsoleEntry
    =
        {
            ts      : number
            level   : ConsoleLogLevel
            message : string
            args  ? : string[]
        };

export type ConsoleRecorderOptions
    =
        {
            maxEntries? : number
            now       ? : () => number
            levels    ? : ReadonlyArray<ConsoleLogLevel>
        };

type ConsoleMethod = ( ...args: unknown[] ) => void;

const CONSOLE_LEVELS: ReadonlyArray<ConsoleLogLevel> = [ 'log', 'info', 'warn', 'error', 'debug' ];
const CONSOLE_LEVEL_SET                              = /* @__PURE__ */ new Set<string>( CONSOLE_LEVELS );
const DEFAULT_MAX_ENTRIES = 200;
const MAX_ARGS            = 10;
const MAX_ARG_LENGTH      = 1000;
const MAX_MESSAGE_LENGTH  = 2000;

export function resolveConsoleLevels( config?: RecordConsoleConfig ): ConsoleLogLevel[]
{
    if( !config ){ return [] }

    if( config === true ){ return [ ...CONSOLE_LEVELS ] }

    const rawItems: ReadonlyArray<unknown> = typeof config === 'string'
        ? config.split( ',' )
        : ( Array.isArray( config ) ? config : [] );

    const seen                   = new Set<ConsoleLogLevel>();
    const out: ConsoleLogLevel[] = [];

    for( const item of rawItems )
    {
        if( typeof item !== 'string' ){ continue }

        const normalized = item.trim().toLowerCase();

        if( !CONSOLE_LEVEL_SET.has( normalized )){ continue }

        const level = normalized as ConsoleLogLevel;

        if( !seen.has( level ))
        {
            seen.add( level );
            out.push( level );
        }
    }

    return out;
}

function truncateText( text: string, maxLen: number ): string
{
    return text.length > maxLen ? text.slice( 0, maxLen ) : text;
}

function formatError( err: Error ): string
{
    const name = err.name || 'Error';

    return err.message ? `${ name }: ${ err.message }` : name;
}

function serializeConsoleArg( arg: unknown ): string
{
    if( typeof arg === 'string' )
    {
        return truncateText( arg, MAX_ARG_LENGTH );
    }

    if( arg === null ){ return 'null' }

    if( arg === undefined ){ return 'undefined' }

    if( typeof arg === 'number' || typeof arg === 'boolean' || typeof arg === 'bigint' || typeof arg === 'symbol' )
    {
        return truncateText( String( arg ), MAX_ARG_LENGTH );
    }

    if( typeof arg === 'function' )
    {
        return arg.name ? `[Function: ${ arg.name }]` : '[Function]';
    }

    if( arg instanceof Error )
    {
        return truncateText( formatError( arg ), MAX_ARG_LENGTH );
    }

    if( typeof arg === 'object' )
    {
        try
        {
            const fast = JSON.stringify( arg );

            if( fast !== undefined )
            {
                return truncateText( fast, MAX_ARG_LENGTH );
            }
        }
        catch
        {
            // Fall through to circular-safe serialization
        }

        try
        {
            const seen = new WeakSet<object>();
            const safe = JSON.stringify( arg, ( _key: string, val: unknown ): unknown =>
            {
                if( typeof val === 'bigint' ){ return String( val ) }

                if( val instanceof Error ){ return formatError( val ) }

                if( val && typeof val === 'object' )
                {
                    if( seen.has( val )){ return '[Circular]' }

                    seen.add( val );
                }

                return val;
            });

            if( safe !== undefined )
            {
                return truncateText( safe, MAX_ARG_LENGTH );
            }
        }
        catch
        {
            // Fall through to String() fallback
        }
    }

    try
    {
        return truncateText( String( arg ), MAX_ARG_LENGTH );
    }
    catch
    {
        return '[Unserializable]';
    }
}

export class ConsoleRecorder
{
    #maxEntries : number;
    #now        : () => number;
    #levels     : ReadonlyArray<ConsoleLogLevel>;
    #buffer     : RecordedConsoleEntry[] = [];
    #active     = false;
    #inCapture  = false;
    #originals  : Partial<{ [ K in ConsoleLogLevel ] : ConsoleMethod }> = {};

    constructor( options: ConsoleRecorderOptions = {})
    {
        this.#maxEntries = options.maxEntries !== undefined && options.maxEntries > 0
            ? Math.floor( options.maxEntries )
            : DEFAULT_MAX_ENTRIES;
        this.#now        = options.now ?? (() => Date.now());
        this.#levels     = options.levels !== undefined
            ? resolveConsoleLevels( options.levels )
            : [ ...CONSOLE_LEVELS ];
    }

    get isActive(): boolean
    {
        return this.#active;
    }

    start(): void
    {
        if( this.#active || this.#levels.length === 0 || typeof console === 'undefined' ){ return }

        this.#active = true;
        const self   = this;

        for( const level of this.#levels )
        {
            const orig = console[ level ];

            if( typeof orig !== 'function' ){ continue }

            this.#originals[ level ] = orig as ConsoleMethod;

            console[ level ] = function patchedConsole( ...args: unknown[] ): void
            {
                if( self.#active && !self.#inCapture )
                {
                    self.#inCapture = true;

                    try
                    {
                        self.#capture( level, args );
                    }
                    catch
                    {
                        // Never break host console calls
                    }
                    finally
                    {
                        self.#inCapture = false;
                    }
                }

                orig.apply( console, args );
            };
        }
    }

    stop(): void
    {
        if( !this.#active ){ return }

        this.#active = false;

        if( typeof console !== 'undefined' )
        {
            for( const level of this.#levels )
            {
                const orig = this.#originals[ level ];

                if( orig )
                {
                    console[ level ] = orig;
                }
            }
        }

        this.#originals = {};
    }

    drain(): RecordedConsoleEntry[]
    {
        if( this.#buffer.length === 0 ){ return [] }

        const out    = this.#buffer;
        this.#buffer = [];

        return out;
    }

    clear(): void
    {
        this.#buffer = [];
    }

    #capture( level: ConsoleLogLevel, rawArgs: unknown[] ): void
    {
        const limit          = Math.min( rawArgs.length, MAX_ARGS );
        const serializedArgs : string[] = [];

        for( let i = 0; i < limit; i++ )
        {
            serializedArgs.push( serializeConsoleArg( rawArgs[ i ] ));
        }

        const entry: RecordedConsoleEntry =
        {
            ts      : this.#now(),
            level   : level,
            message : truncateText( serializedArgs.join( ' ' ), MAX_MESSAGE_LENGTH ),
            ...( serializedArgs.length > 0 ? { args : serializedArgs } : {})
        };

        if( this.#buffer.length >= this.#maxEntries )
        {
            this.#buffer.shift();
        }

        this.#buffer.push( entry );
    }
}
