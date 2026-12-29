import
{
    formatBoundedErrorStack,
    isErrorLike,
    truncateText
}
    from './internal/error-format';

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
const MAX_SERIALIZE_DEPTH = 3;
const MAX_SERIALIZE_KEYS  = 30;
const MAX_ERROR_FRAMES    = 4;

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

function formatDomNode( node: { nodeType : number, nodeName : string, id? : unknown, className? : unknown } ): string
{
    if( node.nodeType === 1 )
    {
        const tag = String( node.nodeName || 'element' ).toLowerCase();
        const id  = typeof node.id === 'string' && node.id ? `#${ node.id }` : '';
        const cls = typeof node.className === 'string' && node.className.trim()
            ? `.${ node.className.trim().split( /\s+/ ).slice( 0, 2 ).join( '.' ) }`
            : '';

        return `<${ tag }${ id }${ cls }>`;
    }

    return `[Node ${ node.nodeName || node.nodeType }]`;
}

function isDomNode( val: object ): val is { nodeType : number, nodeName : string, id? : unknown, className? : unknown }
{
    if( typeof Node !== 'undefined' && val instanceof Node ){ return true }

    const rec = val as { nodeType? : unknown, nodeName? : unknown };

    return typeof rec.nodeType === 'number' && typeof rec.nodeName === 'string';
}

function isRegExpLike( val: object ): val is RegExp
{
    return val instanceof RegExp || Object.prototype.toString.call( val ) === '[object RegExp]';
}

function isDateLike( val: object ): val is Date
{
    return val instanceof Date || Object.prototype.toString.call( val ) === '[object Date]';
}

type SerializeState
    =
        {
            buf : string
        };

function appendBounded( state: SerializeState, chunk: string ): boolean
{
    if( state.buf.length >= MAX_ARG_LENGTH ){ return false }

    const rem = MAX_ARG_LENGTH - state.buf.length;
    state.buf += chunk.length > rem ? chunk.slice( 0, rem ) : chunk;

    return state.buf.length < MAX_ARG_LENGTH;
}

function serializeBoundedValue( val: unknown, depth: number, seen: WeakSet<object>, state: SerializeState ): void
{
    if( state.buf.length >= MAX_ARG_LENGTH ){ return }

    if( val === null )
    {
        appendBounded( state, 'null' );

        return;
    }

    if( val === undefined )
    {
        appendBounded( state, 'undefined' );

        return;
    }

    const t = typeof val;

    if( t === 'string' )
    {
        appendBounded( state, JSON.stringify( truncateText( val as string, MAX_ARG_LENGTH )));

        return;
    }

    if( t === 'number' )
    {
        appendBounded( state, Number.isFinite( val as number ) ? String( val ) : 'null' );

        return;
    }

    if( t === 'boolean' )
    {
        appendBounded( state, val ? 'true' : 'false' );

        return;
    }

    if( t === 'bigint' || t === 'symbol' )
    {
        appendBounded( state, JSON.stringify( truncateText( String( val ), MAX_ARG_LENGTH )));

        return;
    }

    if( t === 'function' )
    {
        const fn = val as ( ...args: unknown[] ) => unknown;
        appendBounded( state, JSON.stringify( fn.name ? `[Function: ${ fn.name }]` : '[Function]' ));

        return;
    }

    if( t !== 'object' )
    {
        appendBounded( state, JSON.stringify( String( val )));

        return;
    }

    const obj = val as object;

    if( isErrorLike( obj ))
    {
        appendBounded( state, JSON.stringify( truncateText( formatBoundedErrorStack( obj, MAX_ERROR_FRAMES ), MAX_ARG_LENGTH )));

        return;
    }

    if( isDateLike( obj ))
    {
        try
        {
            const ms = obj.getTime();
            appendBounded( state, Number.isNaN( ms ) ? '"Invalid Date"' : JSON.stringify( obj.toISOString()));
        }
        catch
        {
            appendBounded( state, '"Invalid Date"' );
        }

        return;
    }

    if( isRegExpLike( obj ))
    {
        appendBounded( state, JSON.stringify( String( obj )));

        return;
    }

    if( isDomNode( obj ))
    {
        appendBounded( state, JSON.stringify( formatDomNode( obj )));

        return;
    }

    if( seen.has( obj ))
    {
        appendBounded( state, '"[Circular]"' );

        return;
    }

    let toJson: unknown;

    try
    {
        toJson = ( obj as { toJSON? : unknown }).toJSON;
    }
    catch
    {
        appendBounded( state, '"[Unserializable]"' );

        return;
    }

    if( typeof toJson === 'function' )
    {
        if( depth >= MAX_SERIALIZE_DEPTH )
        {
            appendBounded( state, '"[Object]"' );

            return;
        }

        seen.add( obj );

        try
        {
            const converted = ( toJson as ( this: object ) => unknown ).call( obj );
            serializeBoundedValue( converted, depth + 1, seen, state );
        }
        catch
        {
            appendBounded( state, '"[Unserializable]"' );
        }
        finally
        {
            seen.delete( obj );
        }

        return;
    }

    if( obj instanceof Map )
    {
        if( depth >= MAX_SERIALIZE_DEPTH )
        {
            appendBounded( state, `"[Map(${ obj.size })]"` );

            return;
        }

        seen.add( obj );

        try
        {
            appendBounded( state, `Map(${ obj.size }){` );
            let count = 0;

            for( const [ k, v ] of obj.entries())
            {
                if( state.buf.length >= MAX_ARG_LENGTH ){ break }

                if( count >= MAX_SERIALIZE_KEYS )
                {
                    appendBounded( state, ',...' );
                    break;
                }

                if( count > 0 ){ appendBounded( state, ',' ) }

                serializeBoundedValue( k, depth + 1, seen, state );
                appendBounded( state, '=>' );
                serializeBoundedValue( v, depth + 1, seen, state );
                count += 1;
            }

            appendBounded( state, '}' );
        }
        finally
        {
            seen.delete( obj );
        }

        return;
    }

    if( obj instanceof Set )
    {
        if( depth >= MAX_SERIALIZE_DEPTH )
        {
            appendBounded( state, `"[Set(${ obj.size })]"` );

            return;
        }

        seen.add( obj );

        try
        {
            appendBounded( state, `Set(${ obj.size })[` );
            let count = 0;

            for( const item of obj.values())
            {
                if( state.buf.length >= MAX_ARG_LENGTH ){ break }

                if( count >= MAX_SERIALIZE_KEYS )
                {
                    appendBounded( state, ',...' );
                    break;
                }

                if( count > 0 ){ appendBounded( state, ',' ) }

                serializeBoundedValue( item, depth + 1, seen, state );
                count += 1;
            }

            appendBounded( state, ']' );
        }
        finally
        {
            seen.delete( obj );
        }

        return;
    }

    if( Array.isArray( obj ))
    {
        if( depth >= MAX_SERIALIZE_DEPTH )
        {
            appendBounded( state, `"[Array(${ obj.length })]"` );

            return;
        }

        seen.add( obj );

        try
        {
            appendBounded( state, '[' );
            const limit = Math.min( obj.length, MAX_SERIALIZE_KEYS );

            for( let i = 0; i < limit && state.buf.length < MAX_ARG_LENGTH; i++ )
            {
                if( i > 0 ){ appendBounded( state, ',' ) }

                let item: unknown;

                try
                {
                    item = obj[ i ];
                }
                catch
                {
                    appendBounded( state, '"[Thrown]"' );

                    continue;
                }

                serializeBoundedValue( item === undefined ? null : item, depth + 1, seen, state );
            }

            if( obj.length > limit ){ appendBounded( state, ',...' ) }

            appendBounded( state, ']' );
        }
        finally
        {
            seen.delete( obj );
        }

        return;
    }

    if( depth >= MAX_SERIALIZE_DEPTH )
    {
        appendBounded( state, '"[Object]"' );

        return;
    }

    seen.add( obj );

    try
    {
        appendBounded( state, '{' );
        const keys  = Object.keys( obj );
        const limit = Math.min( keys.length, MAX_SERIALIZE_KEYS );
        let wrote   = 0;

        for( let i = 0; i < limit && state.buf.length < MAX_ARG_LENGTH; i++ )
        {
            const k = keys[ i ]!;
            let v: unknown;

            try { v = ( obj as Record<string, unknown> )[ k ] }
            catch { v = '[Thrown]' }

            if( v === undefined || typeof v === 'function' || typeof v === 'symbol' ){ continue }

            if( wrote > 0 ){ appendBounded( state, ',' ) }

            appendBounded( state, JSON.stringify( k ));
            appendBounded( state, ':' );
            serializeBoundedValue( v, depth + 1, seen, state );
            wrote += 1;
        }

        if( keys.length > limit ){ appendBounded( state, `${ wrote > 0 ? ',' : '' }...` ) }

        appendBounded( state, '}' );
    }
    finally
    {
        seen.delete( obj );
    }
}

function serializeConsoleArg( arg: unknown ): string
{
    if( typeof arg === 'string' ){ return truncateText( arg, MAX_ARG_LENGTH ) }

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

    if( isErrorLike( arg ))
    {
        return truncateText( formatBoundedErrorStack( arg, MAX_ERROR_FRAMES ), MAX_ARG_LENGTH );
    }

    if( typeof arg === 'object' )
    {
        const obj = arg as object;

        if( isRegExpLike( obj )){ return truncateText( String( obj ), MAX_ARG_LENGTH ) }

        if( isDomNode( obj )){ return truncateText( formatDomNode( obj ), MAX_ARG_LENGTH ) }

        try
        {
            const state: SerializeState = { buf : '' };
            serializeBoundedValue( obj, 0, new WeakSet<object>(), state );

            if( state.buf ){ return truncateText( state.buf, MAX_ARG_LENGTH ) }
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
    #patched    : Partial<{ [ K in ConsoleLogLevel ] : ConsoleMethod }> = {};

    constructor( options: ConsoleRecorderOptions = {})
    {
        this.#maxEntries = options.maxEntries !== undefined && Number.isFinite( options.maxEntries ) && options.maxEntries >= 1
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

            const patched: ConsoleMethod = function patchedConsole( ...args: unknown[] ): void
            {
                if( self.#active && self.#patched[ level ] === patched && !self.#inCapture )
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

            try
            {
                console[ level ]         = patched;
                this.#originals[ level ] = orig as ConsoleMethod;
                this.#patched[ level ]   = patched;
            }
            catch
            {
                // Ignore non-writable console properties
            }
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
                const orig    = this.#originals[ level ];
                const patched = this.#patched[ level ];

                if( orig && patched && console[ level ] === patched )
                {
                    try
                    {
                        console[ level ] = orig;
                    }
                    catch
                    {
                        // Ignore non-writable console properties
                    }
                }
            }
        }

        this.#originals = {};
        this.#patched   = {};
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
