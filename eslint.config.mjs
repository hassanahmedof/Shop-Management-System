import firebaseRulesPlugin from '@firebase/eslint-plugin-security-rules';

export default [
  {
    ignores: [
      'dist/**/*',
      'dist-server/**/*',
      'node_modules/**/*',
      // TypeScript 7.0.2 is enforced strictly via `tsc -b` (`npm run typecheck`);
      // @typescript-eslint/parser@8.x currently throws on TS 7.0.
      '**/*.ts',
      '**/*.tsx',
    ],
  },
  firebaseRulesPlugin.configs['flat/recommended'],
  {
    files: ['**/*.{js,mjs,cjs}'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
    },
    rules: {
      'no-debugger': 'error',
      'no-dupe-keys': 'error',
      'no-duplicate-case': 'error',
      'no-unreachable': 'error',
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_' }],
      eqeqeq: ['error', 'always'],
    },
  },
];
