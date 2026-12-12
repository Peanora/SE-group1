import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';

const digest = data => createHash('sha256').update(data).digest('hex');
const missing = () => Object.assign(new Error('没有找到此节点的调用记录。'), { status: 404 });

// Keep a compressed, redacted copy on this run alone. No raw model payload,
// request headers, private reasoning, raw tool returns or runtime variables.
// Write before publishing the index so an immediate read sees the same bytes.
export function archivePrompt(dir, nodeId, record) {
  const folder = path.join(dir, 'prompts');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const bytes = gzipSync(JSON.stringify({ nodeId, ...record }), { level: 1 });
  const sha256 = digest(bytes);
  writeFileSync(path.join(folder, sha256 + '.json.gz'), bytes, { mode: 0o600, flag: 'wx' });
  const { callIndex, time, purpose, model } = record;
  return { callIndex, time, purpose, model, sha256 };
}

export async function readPrompt(dir, node, index) {
  if (!/^[1-9]\d{0,8}$/u.test(index)) throw missing();
  const ref = node?.promptIndex?.find(item => item.callIndex === Number(index));
  if (!/^[0-9a-f]{64}$/u.test(ref?.sha256)) throw missing();
  const bytes = await readFile(path.join(dir, 'prompts', ref.sha256 + '.json.gz')).catch(() => null);
  if (!bytes || digest(bytes) !== ref.sha256) throw missing();
  const record = JSON.parse(gunzipSync(bytes, { maxOutputLength: 32 * 1024 * 1024 }).toString('utf8'));
  if (record.nodeId !== node.nodeId || record.callIndex !== ref.callIndex) throw missing();
  return record;
}
