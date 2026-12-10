import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import stylistic from '@stylistic/eslint-plugin';

export default tseslint.config(
    {
        ignores : [ '**/dist/**', '**/node_modules/**', '**/coverage/**', '**/build/**', '**/docs/**', '**/examples/**' ]
    },
    {
        files   : [ 'src/**/*.ts' ],
        extends : [
            js.configs.recommended,
            ...tseslint.configs.recommended
        ],
        plugins : {
            '@stylistic' : stylistic
        },
        rules : {
            '@typescript-eslint/no-explicit-any'         : 'off',
            '@typescript-eslint/no-unsafe-function-type' : 'off',
            '@typescript-eslint/no-unused-vars'          : 'off',
            '@typescript-eslint/no-unused-expressions'   : 'off',
            'no-control-regex'                           : 'off',
            'no-empty'                                   : 'off',
            '@stylistic/indent'                          : [ 'error', 4, {
                'ignoredNodes' : [
                    'VariableDeclarator > ArrayExpression',
                    'VariableDeclarator > ObjectExpression',
                    'PropertyDefinition > ArrayExpression',
                    'PropertyDefinition > ObjectExpression',
                    'AssignmentExpression > ArrayExpression',
                    'AssignmentExpression > ObjectExpression',
                    'VariableDeclarator > TSAsExpression > ArrayExpression',
                    'VariableDeclarator > TSAsExpression > ObjectExpression'
                ]
            } ],
            'indent'                                     : 'off',
            '@stylistic/quotes'                          : [ 'error', 'single', { 'avoidEscape' : true } ],
            '@stylistic/brace-style'                     : [ 'error', 'allman', { 'allowSingleLine' : true } ],
            'curly'                                      : [ 'error', 'all' ],
            '@stylistic/space-in-parens'                 : [ 'error', 'always', { 'exceptions' : [ 'empty', '()', '{}', '[]' ] } ],
            '@stylistic/key-spacing'                     : [ 'error', {
                'align'       : 'colon',
                'beforeColon' : true,
                'afterColon'  : true
            } ],
            '@stylistic/block-spacing'                   : [ 'error', 'always' ],
            '@stylistic/semi'                            : [ 'error', 'always', { 'omitLastInOneLineBlock' : true } ],
            '@stylistic/comma-dangle'                    : [ 'error', 'never' ],
            '@stylistic/member-delimiter-style'          : [ 'error', {
                'multiline' : {
                    'delimiter'   : 'none',
                    'requireLast' : false
                },
                'singleline' : {
                    'delimiter'   : 'comma',
                    'requireLast' : false
                }
            } ],
            '@stylistic/keyword-spacing'                 : [ 'error', {
                'overrides' : {
                    'if'    : { 'after' : false },
                    'for'   : { 'after' : false },
                    'while' : { 'after' : false },
                    'catch' : { 'after' : false }
                }
            } ],
            '@stylistic/padding-line-between-statements' : [
                'error',
                { 'blankLine' : 'always', 'prev' : '*', 'next' : [ 'if', 'for', 'while', 'return' ] }
            ]
        }
    }
);
