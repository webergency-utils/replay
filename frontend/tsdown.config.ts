import { defineConfig } from 'tsdown';

const LIBRARY_ENTRIES: Array<[ string, string ]> =
[
    [ 'index', 'src/index.ts' ],
    [ 'recorder', 'src/recorder-entry.ts' ],
    [ 'player', 'src/player-entry.ts' ],
    [ 'codec', 'src/codec-entry.ts' ]
];

export default defineConfig([
    ...LIBRARY_ENTRIES.map(([ name, file ]) => ({
        entry         : { [ name ] : file },
        format        : [ 'cjs', 'esm' ] as const,
        dts           : true,
        sourcemap     : false,
        minify        : false,
        clean         : false,
        shims         : true,
        target        : 'esnext',
        platform      : 'neutral' as const,
        inputOptions  : { checks : { invalidAnnotation : false } },
        outputOptions : { codeSplitting : false },
        outExtensions : ({ format }: { format : string }) =>
        {
            if( format === 'cjs' ){ return { js : '.cjs', dts : '.d.cts' } }

            return { js : '.js', dts : '.d.ts' };
        }
    })),
    {
        entry         : { index : 'src/index.ts' },
        format        : [ 'iife' ],
        globalName    : 'WebergencyReplay',
        dts           : false,
        sourcemap     : false,
        minify        : false,
        clean         : false,
        shims         : true,
        target        : 'esnext',
        platform      : 'browser',
        inputOptions  : { checks : { invalidAnnotation : false } },
        outputOptions : { entryFileNames : '[name].global.js' }
    },
    {
        entry         : { recorder : 'src/recorder-entry.ts' },
        format        : [ 'iife' ],
        globalName    : 'WebergencyReplayRecorder',
        minify        : true,
        dts           : false,
        sourcemap     : false,
        clean         : false,
        shims         : true,
        target        : 'esnext',
        platform      : 'browser',
        inputOptions  : { checks : { invalidAnnotation : false } },
        outputOptions : { entryFileNames : '[name].global.js' }
    }
]);
