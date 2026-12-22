import type
{
    ReplayBinaryInput,
    ReplayDecodeContext,
    ReplayRecording
}
    from '../types';
import
{
    UTF8_ENCODER,
    fail,
    isArrBuf,
    isFin,
    isGzipBytes,
    isUint8,
    isView,
    noop,
    toUint8View
}
    from './constants';
import { parseReplayRecordingInput } from './decode';

export { isGzipBytes } from './constants';

export const DEFAULT_MAX_DECOMPRESSED_BYTES = 32 * 1024 * 1024;

export type DecompressReplayFrameOptions
    =
        {
            maxDecompressedBytes? : number
        };

type ByteTransform
    =
        {
            readable : ReadableStream<Uint8Array>
            writable : WritableStream<Uint8Array>
        };

export async function readBinaryInputBytes( input: ReplayBinaryInput ): Promise<Uint8Array>
{
    if( isView( input ) || isArrBuf( input )){ return toUint8View( input ) }

    if( typeof input.arrayBuffer === 'function' ){ return new Uint8Array( await input.arrayBuffer()) }

    return await new Promise<Uint8Array>(( resolve, reject ) =>
    {
        if( typeof FileReader === 'undefined' ){ fail( 'No FileReader' ) }

        const reader   = new FileReader();
        const failRead = ( msg: string ): void => reject( reader.error ?? new Error( msg ));
        reader.onload  = (): void =>
            isArrBuf( reader.result ) ? resolve( new Uint8Array( reader.result )) : failRead( 'Read failed' );
        reader.onerror = (): void => failRead( 'Read failed' );
        reader.onabort = (): void => failRead( 'Failed to read binary replay Blob (aborted)' );
        reader.readAsArrayBuffer( input );
    });
}

function throwMaxDecompressedBytes( maxBytes: number ): never
{
    fail( `exceeds maxDecompressedBytes (${maxBytes})` );
}

function releaseLockSafe( lock: { releaseLock : () => void }): void
{
    try
    {
        lock.releaseLock();
    }
    catch
    {
    }
}

function openGzipStream( ctor: unknown, name: string ): ByteTransform
{
    if( typeof ctor !== 'function' ){ fail( `${name} unavailable` ) }

    return new ( ctor as new ( format: string ) => ByteTransform )( 'gzip' );
}

async function drainReader(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    checkTotal?: ( total: number ) => void
): Promise<Uint8Array>
{
    const chunks: Uint8Array[] = [];
    let total                  = 0;

    for( ;; )
    {
        const step = await reader.read();

        if( step.done ){ break }

        total += step.value.byteLength;
        checkTotal?.( total );
        chunks.push( toUint8View( step.value ));
    }

    if( chunks.length === 1 ){ return chunks[ 0 ]! }

    const merged = new Uint8Array( total );
    let offset   = 0;

    for( const c of chunks )
    {
        merged.set( c, offset );
        offset += c.byteLength;
    }

    return merged;
}

export async function compressReplayFrame(
    input: ReplayRecording | string | Uint8Array
): Promise<Uint8Array>
{
    const raw       = isUint8( input )
        ? input
        : UTF8_ENCODER.encode( typeof input === 'string' ? input : JSON.stringify( input ));
    const transform = openGzipStream( globalThis.CompressionStream, 'CompressionStream' );
    const writer    = transform.writable.getWriter();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

    try
    {
        reader = transform.readable.getReader();

        const [ , out ] = await Promise.all([
            writer.write( raw ).then(() => writer.close()),
            drainReader( reader )
        ]);

        return out;
    }
    catch( err )
    {
        writer.abort( err ).catch( noop );
        reader?.cancel( err ).catch( noop );

        throw err;
    }
    finally
    {
        releaseLockSafe( writer );

        if( reader ){ releaseLockSafe( reader ) }
    }
}

async function decompressGzipSource(
    source: Uint8Array | ReadableStream<Uint8Array>,
    maxBytes: number
): Promise<Uint8Array>
{
    const transform    = openGzipStream( globalThis.DecompressionStream, 'DecompressionStream' );
    const sourceReader = isUint8( source ) ? undefined : source.getReader();
    const writer       = transform.writable.getWriter();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

    try
    {
        reader = transform.readable.getReader();
    }
    catch( err )
    {
        sourceReader?.cancel( err ).catch( noop );

        if( sourceReader ){ releaseLockSafe( sourceReader ) }

        writer.abort( err ).catch( noop );
        releaseLockSafe( writer );

        throw err;
    }

    const activeReader       = reader;
    let errBox: [ unknown ] | undefined;
    let out: Uint8Array | undefined;

    const runLocked = async ( lock: { releaseLock : () => void }, fn: () => Promise<void> ): Promise<void> =>
    {
        try
        {
            await fn();
        }
        catch( err )
        {
            errBox ??= [ err ];
            sourceReader?.cancel( err ).catch( noop );

            if( sourceReader ){ releaseLockSafe( sourceReader ) }

            writer.abort( err ).catch( noop );
            activeReader.cancel( err ).catch( noop );
        }
        finally
        {
            releaseLockSafe( lock );
        }
    };

    await Promise.all([
        runLocked( writer, async () =>
        {
            if( !sourceReader )
            {
                const bytes = source as Uint8Array;
                const step  = 65536;

                for( let off = 0; off < bytes.byteLength && !errBox; off += step )
                {
                    await writer.write( bytes.subarray( off, Math.min( bytes.byteLength, off + step )));
                }

                if( !errBox ){ await writer.close() }

                return;
            }

            try
            {
                for( ;; )
                {
                    const step = await sourceReader.read();

                    if( step.done || errBox ){ break }

                    await writer.write( toUint8View( step.value ));
                }

                if( !errBox ){ await writer.close() }
            }
            finally
            {
                releaseLockSafe( sourceReader );
            }
        }),
        runLocked( activeReader, async () =>
        {
            out = await drainReader( activeReader, ( total ) =>
            {
                if( total > maxBytes ){ throwMaxDecompressedBytes( maxBytes ) }
            });
        })
    ]);

    if( errBox ){ throw errBox[ 0 ] }

    return out!;
}

/**
 * Decompresses (when gzipped) and parses a binary wire frame into a `ReplayRecording`.
 * Note: Returns the raw wire `ReplayRecording`; pass it to `decodeReplayFrame(recording, decodeContext)`
 * or `ingestContiguousReplayFrame(recording, decodeContext)` to resolve session dictionaries.
 */
export async function decompressReplayFrame(
    input: ReplayBinaryInput,
    options?: DecompressReplayFrameOptions
): Promise<ReplayRecording>;
/**
 * Decompresses (when gzipped) and parses a binary wire frame into a `ReplayRecording`.
 * Note: Returns the raw wire `ReplayRecording`; pass it to `decodeReplayFrame(recording, decodeContext)`
 * or `ingestContiguousReplayFrame(recording, decodeContext)` to resolve session dictionaries.
 */
export async function decompressReplayFrame(
    input: ReplayBinaryInput,
    decodeContext?: ReplayDecodeContext | DecompressReplayFrameOptions,
    options?: DecompressReplayFrameOptions
): Promise<ReplayRecording>;
/**
 * Decompresses (when gzipped) and parses a binary wire frame into a `ReplayRecording`.
 * Note: Returns the raw wire `ReplayRecording`; pass it to `decodeReplayFrame(recording, decodeContext)`
 * or `ingestContiguousReplayFrame(recording, decodeContext)` to resolve session dictionaries.
 */
export async function decompressReplayFrame(
    input: ReplayBinaryInput,
    decodeContextOrOptions?: ReplayDecodeContext | DecompressReplayFrameOptions,
    maybeOptions?: DecompressReplayFrameOptions
): Promise<ReplayRecording>
{
    const opts = maybeOptions ?? (
        decodeContextOrOptions != null && !( 'strings' in decodeContextOrOptions )
            ? decodeContextOrOptions
            : undefined
    );
    const maxBytes = opts?.maxDecompressedBytes ?? DEFAULT_MAX_DECOMPRESSED_BYTES;

    if( typeof maxBytes !== 'number' || !isFin( maxBytes ) || maxBytes < 0 ){ fail( 'Invalid maxDecompressedBytes' ) }

    if(
        !isView( input )
        && !isArrBuf( input )
        && typeof input.size === 'number'
        && input.size > maxBytes
        && typeof input.slice === 'function'
    )
    {
        const header = await readBinaryInputBytes( input.slice( 0, 2 ));

        if( !isGzipBytes( header )){ throwMaxDecompressedBytes( maxBytes ) }

        const size   = input.size;
        let offset   = 0;
        const stream = typeof input.stream === 'function'
            ? input.stream()
            : new ReadableStream<Uint8Array>({
                async pull( controller ): Promise<void>
                {
                    const span  = Math.min( 65536, size - offset );
                    const chunk = await readBinaryInputBytes( input.slice( offset, offset + span ));
                    offset     += span;
                    controller.enqueue( chunk );

                    if( chunk.byteLength < span || offset >= size ){ controller.close() }
                }
            });
        const out = await decompressGzipSource( stream, maxBytes );

        return parseReplayRecordingInput( out );
    }

    const raw = await readBinaryInputBytes( input );
    const out = isGzipBytes( raw )
        ? await decompressGzipSource( raw, maxBytes )
        : ( raw.byteLength > maxBytes ? throwMaxDecompressedBytes( maxBytes ) : raw );

    return parseReplayRecordingInput( out );
}
