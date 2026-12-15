import { defineConfig } from 'tsup';

export default defineConfig([
    {
        entry :
        {
            index    : 'src/index.ts',
            recorder : 'src/recorder-entry.ts',
            player   : 'src/player-entry.ts',
            codec    : 'src/codec-entry.ts'
        },
        format    : [ 'cjs', 'esm' ],
        dts       : true,
        sourcemap : false,
        minify    : false,
        clean     : false,
        shims     : true,
        splitting : false
    },
    {
        entry      : { index : 'src/index.ts' },
        format     : [ 'iife' ],
        globalName : 'WebergencyReplay',
        dts        : false,
        sourcemap  : false,
        minify     : false,
        clean      : false,
        shims      : true,
        splitting  : false
    },
    {
        entry      : { recorder : 'src/recorder-entry.ts' },
        format     : [ 'iife' ],
        globalName : 'WebergencyReplayRecorder',
        minify     : true,
        dts        : false,
        sourcemap  : false,
        clean      : false,
        shims      : true,
        splitting  : false
    }
]);
