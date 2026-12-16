import { requireEvidence } from './ledger.mjs';
import { safePath, sourceBytes } from './files.mjs';
import { readAttachment, prefix } from './attachments.mjs';
import { visibleFiles } from './candidates.mjs';
import { digest, hashJson } from '../workspace/library.mjs';

export async function bytesFor(ctx, path) {
  const bytes = await fetchBytes(ctx, path);
  ctx.observe?.(path, bytes);
  return bytes;
}
async function fetchBytes(ctx, path) {
  const { turn, ledger, root, signal } = ctx;
  if (typeof path !== 'string') throw Error('缺少文件路径。');
  if (path.startsWith(prefix)) return readAttachment(ctx, path);
  if (path.startsWith('@/')) {
    const pair = visibleFiles(ctx).get(safePath(path.slice(2)));
    if (!pair) throw Error('找不到会话成果，请先列出 @/。');
    if (pair.turn.id !== turn.id && !turn.references.some((ref) => ref.fileId === pair.item.id)) {
      requireEvidence(pair.turn);
      turn.references.push({
        path,
        hash: pair.item.hash,
        id: pair.turn.id,
        fileId: pair.item.id,
        version: pair.item.version,
      });
    }
    return ledger.read(pair.turn, pair.item);
  }
  const bytes = await sourceBytes(root, path, signal);
  const hash = digest(bytes);
  const old = turn.inputs.find((r) => r.path === path);
  if (old && hash !== old.hash)
    throw Object.assign(Error('输入已发生变化，请根据新版本重新开始。'), { drift: true });
  if (!old) turn.inputs.push({ path, hash, size: bytes.length });
  return bytes;
}

export function output(ctx, agent, entries) {
  ctx.signal.throwIfAborted();
  if (ctx.turn.readOnly || (agent.depth > 0 && !ctx.draft?.outputs.length))
    throw Error('本次仅允许读取与计算，不可生成文件。');
  for (const [, value] of entries)
    if (!Buffer.isBuffer(value) && hashJson(ctx.redact(value)) !== hashJson(value))
      throw Error('成果含有配置凭据，已拦截。');
  const files = ctx.ledger.write(ctx.turn, agent.name, entries, ctx.draft);
  return files.map((f) => ({ path: '@/' + f.path, bytes: f.size, sha256: f.hash, check: f.check }));
}
