import js from '@eslint/js';
import globals from 'globals';

export default [
  // src/vendor — vendored polyfill.
  { ignores: ['src/vendor/**', 'dist/**'] },
  js.configs.recommended,
  {
    files: ['src/**/*.js'],
    languageOptions: { globals: { ...globals.worker, FIREFOX: 'readonly', require: 'readonly' } },
    rules: { 'no-eval': 'error', 'no-implied-eval': 'error' },
  },
  { files: ['src/background/**'], languageOptions: { globals: globals.serviceworker } },
  { files: ['src/{content,page,popup,options}/**'], languageOptions: { globals: globals.browser } },
  { files: ['tools/**', 'tests/**'], languageOptions: { globals: globals.node } },
  // Примеры проверяет npm run check:examples: это скрипты Node, браузерных имён в них нет.
  { files: ['examples/**/*.mjs'], languageOptions: { globals: globals.node } },
  {
    // Единственные два файла примеров, которые исполняются на странице.
    files: ['examples/lib/{contract,record-events}.js'],
    languageOptions: { globals: { document: 'readonly', window: 'readonly' } },
    // contract.js — одно выражение-функция: его значение вызывает харнесс.
    rules: { 'no-unused-expressions': 'off' },
  },
];
