export const GENERATED_CODE_RULES = Object.freeze({
  'max-lines-per-function': ['warn', { max: 150, skipBlankLines: true, skipComments: true }],
  complexity: ['warn', 15], 'no-empty': ['warn', { allowEmptyCatch: false }],
  'no-unused-vars': ['warn', { args: 'none', caughtErrors: 'none' }],
  camelcase: ['warn', { properties: 'never' }],
});

/** Lint generated source text only. Never execute candidate ESLint plugins/config. */
export async function lintGeneratedCode(files, { load = () => import('eslint') } = {}) {
  let Linter;
  try { ({ Linter } = await load()); }
  catch (error) {
    return { status: 'unavailable', findings: [], reason: error?.code === 'ERR_MODULE_NOT_FOUND'
      ? 'ESLint dependency is not installed; install eslint to enable static lint checks.' : 'ESLint could not be loaded.' };
  }
  const linter = new Linter(), findings = [];
  for (const file of files.filter(item => /^(?:src|public)\/.*\.[cm]?js$/u.test(item.path))) {
    const messages = linter.verify(file.content, [{ files: ['**/*.{js,mjs,cjs}'],
      languageOptions: { ecmaVersion: 'latest', sourceType: file.path.endsWith('.cjs') ? 'commonjs' : 'module' },
      rules: GENERATED_CODE_RULES }], { filename: file.path });
    for (const message of messages) findings.push({ ruleId: message.ruleId ?? 'syntax', severity: message.fatal ? 'blocking' : 'major',
      path: file.path, startLine: message.line ?? 1, endLine: message.endLine ?? message.line ?? 1, message: message.message });
  }
  return { status: 'completed', findings, errorCount: findings.filter(item => item.severity === 'blocking').length };
}
