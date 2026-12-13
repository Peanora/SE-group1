import { readFile } from 'node:fs/promises';
import { deriveDesign, renderDerivedDesign, specJson } from '../lib/agentic/spec/requirements.mjs';

const [file, format = '--json', ...extra] = process.argv.slice(2);
try {
  if (!file || !['--json', '--markdown'].includes(format) || extra.length) {
    throw new Error('用法  node scripts/derive-design.mjs srs.json [--json | --markdown]');
  }
  const input = (await readFile(file, 'utf8')).replace(/^\uFEFF/u, '');
  const design = deriveDesign(JSON.parse(input));
  process.stdout.write(format === '--markdown' ? renderDerivedDesign(design) : specJson(design));
} catch (error) {
  console.error('无法生成设计规格。' + (error instanceof SyntaxError ? '请检查需求规格的 JSON 格式。' : error.message));
  process.exitCode = 1;
}
