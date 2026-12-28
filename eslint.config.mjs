import js from '@eslint/js';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/.venv/**',
      '**/dist/**',
      '**/build/**',
      // C100-009: the classic-100 SPA is a build artifact committed under
      // `public/` (see apps/web/scripts/build-classic-games.mjs). Its minified
      // `app.js` / `chunks/*.js` are generated code, like `dist/`.
      'apps/web/public/games/classic/**',
      '**/.expo/**',
      '**/coverage/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      globals: { ...globals.browser },
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    rules: {
      // `ignoreRestSiblings`: the standard way to omit one key is
      // `const { drop, ...rest } = obj` — `drop` is never read on purpose.
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', ignoreRestSiblings: true },
      ],
    },
  },
  {
    // React hooks rules. Only these two are on: several files carry
    // `eslint-disable react-hooks/exhaustive-deps` comments, which error out
    // outright ("definition for rule not found") when the plugin is missing —
    // the disable silently does nothing and the rule never runs. Registering
    // the plugin makes the directive real and the stale-closure check live.
    //
    // The plugin's full `recommended` set (16 rules incl. the React Compiler
    // family: purity, immutability, refs, set-state-in-effect) is deliberately
    // not adopted here — it is a migration of its own, not a lint fix.
    files: ['**/*.{tsx,jsx}'],
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
    },
  },
  {
    files: ['**/*.{js,cjs,mjs}'],
    languageOptions: {
      globals: { ...globals.node },
    },
    rules: {
      '@typescript-eslint/no-require-imports': 'off',
    },
  },

  {
    // `web_diag.js` is not a Node script: `web_diag.rs` embeds it with
    // `include_str!` and injects it into the Tauri webview as an
    // initialization script, so it runs in the browser and talks to `window`
    // / `document`.
    files: ['apps/desktop/src-tauri/src/*.js'],
    languageOptions: {
      globals: { ...globals.browser },
    },
  },
);
