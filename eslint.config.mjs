export default [
  {
    files: ['**/*.{js,mjs,cjs}'],
    rules: {
      'max-lines-per-function': ['warn', { max: 150, skipBlankLines: true, skipComments: true }],
      complexity: ['warn', 15],
      'no-empty': ['warn', { allowEmptyCatch: false }],
      'no-unused-vars': ['warn', { args: 'none', caughtErrors: 'none' }],
      camelcase: ['warn', { properties: 'never' }],
    },
  },
  {
    files: ['lib/agentic/**/*.mjs'],
    rules: { 'max-params': ['warn', 8] },
  },
];
