import { digest } from '../workspace/library.mjs';
import { MAX_INPUT, safePath, decoded } from './files.mjs';

export const prefix = 'attachment:';
export function attachmentPlan(raw = []) {
  if (!Array.isArray(raw) || raw.length > 8) throw Error('每轮可选 8 个附件。');
  const names = new Set();
  let total = 0;
  return raw.map((file) => {
    const path = safePath(file?.path);
    const { size, hash } = file;
    total += size;
    if (!Number.isSafeInteger(size) || size <= 0 || total > MAX_INPUT || !/^[0-9a-f]{64}$/u.test(hash))
      throw Error('附件不可为空，合计最大为 16 MiB。');
    if (path.includes('/') || names.has(path.toLowerCase())) throw Error('附件名称重复或包含目录。');
    names.add(path.toLowerCase());
    return { path, size, hash, ...(file.acceptance === true ? { acceptance: true } : {}) };
  });
}

export function attachmentBytes(plan, upload = []) {
  if (!Array.isArray(upload) || upload.length !== plan.length) throw Error('授权附件与实际文件数不同。');
  return plan.map(({ path, size, hash, acceptance }, i) => {
    const encoded = upload[i];
    if (typeof encoded !== 'string' || encoded.length !== Math.ceil(size / 3) * 4) throw Error('附件编码有误。');
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.length !== size || digest(bytes) !== hash) throw Error('附件内容已变化，请重新授权。');
    decoded(path, bytes);
    return { path, bytes, ...(acceptance ? { acceptance: true } : {}) };
  });
}

export function testAttachments(turn) {
  return (turn.attachments ?? []).filter((file) => file.acceptance).map((file) => prefix + file.path);
}

export function availableAttachments(ctx) {
  const result = new Map();
  for (const turn of [...ctx.prior, ctx.turn]) {
    for (const file of turn.attachments ?? []) result.set(prefix + file.path, { turn, item: file });
  }
  return result;
}

export function readAttachment(ctx, name) {
  const pair = availableAttachments(ctx).get(name);
  if (!pair) throw Error('找不到该附件。请使用上下文所列文件名。');
  const { item, turn } = pair;
  const bytes = ctx.ledger.read(turn, item);
  if (!ctx.turn.references.some((ref) => ref.fileId === item.id)) {
    ctx.turn.references.push({
      path: name,
      id: turn.id,
      kind: 'attachment',
      fileId: item.id,
      hash: item.hash,
      version: item.version,
    });
  }
  return bytes;
}
