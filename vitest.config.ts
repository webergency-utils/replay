import { defineConfig } from 'vitest/config';

export default defineConfig({
    test : {
        environment : 'jsdom',
        include     : [ 'src/tests/**/*.test.ts' ],
        coverage    : {
            provider : 'v8',
            include  : [ 'src/**/*.ts' ],
            exclude  : [
                '**/*.test.ts',
                'src/tests/**',
                'src/index.ts',
                'src/*-entry.ts',
                'src/types.ts'
            ]
        }
    }
});
