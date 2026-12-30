import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist'] },
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    files: ['**/*.ts'],
    rules: {
      quotes: ['warn', 'single', { avoidEscape: true, allowTemplateLiterals: true }],
      semi: ['warn', 'always'],
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/no-explicit-any': 'off',
    },
  },
  {
    files: ['pool-page/**/*.js'],
    languageOptions: {
      sourceType: 'script',
      globals: Object.fromEntries(
        ['document', 'window', 'location', 'fetch', 'AbortController', 'setInterval', 'setTimeout', 'clearTimeout', 'matchMedia', 'devicePixelRatio', 'requestAnimationFrame'].map((g) => [g, 'readonly']),
      ),
    },
    // Scripts of one page use what the others declare.
    rules: { '@typescript-eslint/no-unused-vars': ['error', { varsIgnorePattern: '^(Words|Water)$' }] },
  },
  {
    files: ['homebridge-ui/**/*.js'],
    languageOptions: {
      sourceType: 'script',
      globals: Object.fromEntries(
        ['require', 'process', 'document', 'homebridge', 'navigator', 'setTimeout', 'clearTimeout'].map((g) => [g, 'readonly']),
      ),
    },
    rules: { '@typescript-eslint/no-require-imports': 'off' },
  },
);
