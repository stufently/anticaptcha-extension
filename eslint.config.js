import js from '@eslint/js';
import globals from 'globals';

export default [
  // src/vendor — vendored polyfill; tests/e2e/.tmp — снимки сборки с baked-ключом.
  { ignores: ['src/vendor/**', 'tests/e2e/.tmp/**', 'dist/**'] },
  js.configs.recommended,
  {
    files: ['src/**/*.js'],
    languageOptions: { globals: { ...globals.worker, FIREFOX: 'readonly', require: 'readonly' } },
    rules: { 'no-eval': 'error', 'no-implied-eval': 'error' },
  },
  { files: ['src/background/**'], languageOptions: { globals: globals.serviceworker } },
  { files: ['src/{content,page,popup,options}/**'], languageOptions: { globals: globals.browser } },
  { files: ['tools/**', 'tests/**'], languageOptions: { globals: globals.node } },
];
