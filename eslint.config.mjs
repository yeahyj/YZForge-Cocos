import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import prettier from 'eslint-config-prettier/flat';
import globals from 'globals';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import tseslint from 'typescript-eslint';

const root = dirname(fileURLToPath(import.meta.url));
const unused = {
    args: 'all',
    argsIgnorePattern: '^_',
    varsIgnorePattern: '^_',
    caughtErrors: 'all',
    caughtErrorsIgnorePattern: '^_',
    destructuredArrayIgnorePattern: '^_',
    ignoreRestSiblings: true,
};

export default defineConfig(
    {
        name: 'forge/ignored-files',
        ignores: [
            '**/node_modules/**',
            '**/*.d.ts',
            'library/**',
            'temp/**',
            'local/**',
            'build/**',
            'profiles/**',
            'settings/**',
            'coverage/**',
            '.agents/**',
            '.creator/**',
            'tools/luban/**',
            '**/assets/code/shared/contracts/cfg/**',
        ],
    },
    {
        name: 'forge/javascript-and-typescript',
        files: ['**/*.{js,mjs,cjs,ts}'],
        extends: [js.configs.recommended],
        languageOptions: { ecmaVersion: 2022 },
        linterOptions: { reportUnusedDisableDirectives: 'error' },
        rules: {
            eqeqeq: ['error', 'always', { null: 'ignore' }],
            'no-debugger': 'error',
            'no-var': 'error',
            'prefer-const': 'error',
            'no-unused-vars': ['error', unused],
        },
    },
    {
        name: 'forge/typescript',
        files: ['**/*.ts'],
        extends: [tseslint.configs.recommended],
        languageOptions: { parserOptions: { ecmaFeatures: { legacyDecorators: true } } },
        rules: { '@typescript-eslint/no-unused-vars': ['error', unused] },
    },
    {
        name: 'forge/runtime-type-aware-checks',
        files: ['assets/**/*.ts'],
        languageOptions: {
            parserOptions: { project: './tsconfig.json', tsconfigRootDir: root },
        },
        rules: {
            '@typescript-eslint/no-floating-promises': 'error',
            '@typescript-eslint/no-misused-promises': 'error',
            '@typescript-eslint/await-thenable': 'error',
        },
    },
    {
        name: 'forge/node-tools-and-tests',
        files: ['*.mjs', 'tools/**/*.{js,cjs,mjs}', 'extensions/**/*.cjs', 'tests/**/*.{ts,js,cjs,mjs}'],
        languageOptions: { globals: globals.node },
    },
    {
        name: 'forge/test-fixtures',
        files: ['tests/**/*.ts'],
        rules: { '@typescript-eslint/no-explicit-any': 'off' },
    },
    prettier,
);
