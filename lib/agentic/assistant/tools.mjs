import { inventoryView, safePath, sourceBytes, decoded, rowsFor, picture } from './files.mjs';
import { addStep, requireEvidence } from './ledger.mjs';
import { runComputation } from './compute.mjs';
import { ask } from './dialog.mjs';
import { verifyPage, pageVersion } from './browser.mjs';
import { publication, softwareProposal } from './workflows.mjs';
import { callExternal, describeTools } from './extensions.mjs';
import { readAttachment, prefix } from './attachments.mjs';
import { visibleFiles, adopt, readCandidate } from './candidates.mjs';
import { digest, hashJson } from '../workspace/library.mjs';

export const toolNames = {
  ask: '等待补充',
  list: '浏览目录',
  read: '读取文件',
  search: '搜索原文',
  hash: '核对文件',
  compute: '执行计算',
  write: '生成文件',
  replace: '修改副本',
  check: '核对成果',
  browser: '浏览器实测',
  copyImage: '复制原图',
  delegate: '分派子任务',
  publication: '制作离线作品',
  develop: '准备软件开发',
  skill: '查阅本地技能',
  connections: '查找已授权工具',
  mcp: '请求外部工具',
  candidate: '检查候选稿',
  adopt: '纳入候选稿',
};

const clip = (text, n = 9000) =>
  text.length <= n ? text : text.slice(0, n) + '…（已截断，共 ' + text.length + ' 字）';
export const compact = (value, n = 9000) => clip(JSON.stringify(value) ?? '', n);
function positive(value, max) {
  return Number.isSafeInteger(value) && value >= 0 ? Math.min(value, max) : 0;
}
export function currentFiles(ctx) {
  const { ledger, turn } = ctx;
  return new Map([...ledger.latest([turn])].map(([name, { item }]) => [name, ledger.read(turn, item)]));
}

async function bytesFor(ctx, path) {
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

export async function verifyInputs(ctx) {
  await ctx.checkScope();
  for (const { prefix, deep, limit } of ctx.turn.directories) await inventoryView(ctx, prefix, deep, limit);
  for (const ref of ctx.turn.references) {
    const source = ctx.ledger.load(ctx.turn.owner, ref.id);
    const attachment = ref.kind === 'attachment';
    if (!attachment) requireEvidence(source);
    const item = (attachment ? source.attachments : source.files).find((f) => f.id === ref.fileId);
    if (!item || item.hash !== ref.hash || source.scope !== ctx.turn.scope)
      throw Object.assign(Error('引用的成果版本已变化。'), { drift: true });
    ctx.ledger.read(source, item);
  }
  for (const { path } of ctx.turn.inputs) await bytesFor(ctx, path);
}

async function list(ctx, a) {
  const offset = positive(a.offset, 6000);
  if (a.path === '@/')
    return { entries: [...visibleFiles(ctx)].map(([path, { item }]) => ({ path: '@/' + path, size: item.size })) };
  const result = await inventoryView(ctx, a.path || '', a.deep !== false);
  const items = a.query
    ? result.entries.filter((i) => i.path.toLowerCase().includes(String(a.query).toLowerCase()))
    : result.entries;
  return {
    total: items.length,
    skipped: result.skipped,
    truncated: result.truncated,
    offset,
    entries: items.slice(offset, offset + 180),
  };
}

async function read(ctx, a) {
  const bytes = await bytesFor(ctx, a.path);
  const text = decoded(a.path, bytes);
  const value = typeof text === 'string' ? text : JSON.stringify(text);
  const offset = positive(a.offset, value.length);
  return {
    path: a.path,
    size: bytes.length,
    sha256: digest(bytes),
    length: value.length,
    offset,
    text: value.slice(offset, offset + 7200),
  };
}

export async function skillPaths(ctx) {
  if (!ctx.root) return [];
  const paths = [];
  const has = ctx.directory.entries;
  if (has.some((row) => row.path === 'SKILL.md' && !row.directory)) paths.push('SKILL.md');
  if (has.some((row) => row.directory && row.path === 'skills')) {
    const view = await inventoryView(ctx, 'skills', true, 500);
    for (const entry of view.entries)
      if (!entry.directory && /^skills\/[^/]+\/SKILL\.md$/u.test(entry.path)) paths.push(entry.path);
  }
  return paths.slice(0, 48);
}

async function skill(ctx, a) {
  if (!ctx.skills.includes(a.path)) throw Error('技能必须来自本次关联目录里的清单。');
  return { ...(await read(ctx, a)), note: '仅供参考。技能中的命令不能自行运行，无法更改本轮权限和验收条件。' };
}

async function search(ctx, a) {
  if (typeof a.query !== 'string' || !a.query.trim()) throw Error('需要搜索文本。');
  const found = [],
    skipped = [];
  const { entries, truncated } = await inventoryView(ctx, a.path || '', true, 250);
  for (const item of entries) {
    if (item.directory) continue;
    if (ctx.turn.inputs.length >= 250) break;
    const name = item.path;
    if (!/\.(?:[jt]sx?|[mc]js|py|cs|c|h|cpp|md|html?|css|txt|json|ya?ml|csv|tsv|xml|docx)$/i.test(name)) continue;
    try {
      const lines = decoded(name, await bytesFor(ctx, name)).split(/\r?\n/u);
      for (let n = 0; n < lines.length; n++) {
        if (!lines[n].toLowerCase().includes(a.query.toLowerCase())) continue;
        found.push({ path: name, line: n + 1, text: clip(lines[n], 240) });
        if (found.length === 24) return { found, skipped, truncated: true };
      }
    } catch (e) {
      if (e.drift) throw e;
      skipped.push(name);
    }
  }
  return { found, skipped, truncated: truncated || ctx.turn.inputs.length >= 250 };
}

function output(ctx, agent, entries) {
  ctx.signal.throwIfAborted();
  if (ctx.turn.readOnly || (agent.depth > 0 && !ctx.draft?.outputs.length))
    throw Error('本次仅允许读取与计算，不可生成文件。');
  for (const [, value] of entries)
    if (!Buffer.isBuffer(value) && hashJson(ctx.redact(value)) !== hashJson(value))
      throw Error('成果含有配置凭据，已拦截。');
  const files = ctx.ledger.write(ctx.turn, agent.name, entries, ctx.draft);
  return files.map((f) => ({ path: '@/' + f.path, bytes: f.size, sha256: f.hash, check: f.check }));
}

async function replace(ctx, a, agent) {
  if (typeof a.find !== 'string' || !a.find || typeof a.with !== 'string')
    throw Error('替换需要原文 find 与新文本 with。');
  const text = decoded(a.path, await bytesFor(ctx, a.path));
  if (typeof text !== 'string' || text.split(a.find).length !== 2)
    throw Error('原文未找到或存在多处匹配，请提供唯一片段。');
  return output(ctx, agent, [[a.path.replace(/^(?:@\/|attachment:)/u, ''), text.replace(a.find, () => a.with)]]);
}

async function copyImage(ctx, a, agent) {
  const bytes = await bytesFor(ctx, a.path);
  picture(a.path, bytes);
  picture(safePath(a.to), bytes);
  return output(ctx, agent, [[a.to, bytes]]);
}

async function computation(ctx, a, agent) {
  const paths = a.paths ?? [];
  if (!Array.isArray(paths) || paths.length > 80) throw Error('请选择不超过 80 个输入。');
  const data = Object.create(null);
  let size = 0;
  for (const name of paths) {
    const bytes = await bytesFor(ctx, name);
    const value = rowsFor(name, decoded(name, bytes));
    size += Buffer.byteLength(JSON.stringify(value));
    if (size > 22 * 1024 * 1024) throw Error('输入太大，请分批处理。');
    data[name] = value;
  }
  const { entries, truncated } = await inventoryView(ctx);
  const payload = { files: data, paths: entries.map((i) => i.path), truncated };
  const { value, ...proof } = await runComputation({
    payload,
    script: a.script,
    signal: ctx.signal,
    sandbox: ctx.sandbox,
  });
  ctx.turn.calculations.push({ ...proof, agent: agent.name, script: a.script, paths });
  const files = value?.files;
  if (files && (typeof files !== 'object' || Array.isArray(files))) throw Error('files 必须是路径到文本的对象。');
  const results = files && Object.keys(files).length ? output(ctx, agent, Object.entries(files)) : [];
  return { result: files ? value.result : value, files: results, inputTruncated: truncated };
}

function sumCheck(table, sum) {
  const { column, value } = sum;
  if (!Array.isArray(table) || !Array.isArray(table[0]) || !Number.isFinite(value))
    throw Error('需要数值合计与表头。');
  const i = table[0].indexOf(column);
  if (i < 0 || table[0].lastIndexOf(column) !== i) throw Error('合计列缺失或重复。');
  const total = table.slice(1).reduce((n, row) => {
    if (!Array.isArray(row)) return NaN;
    const field = row[i];
    if (typeof field === 'number') return n + field;
    return n + (typeof field === 'string' && field.trim() ? Number(field) : NaN);
  }, 0);
  if (!Number.isFinite(total) || Math.abs(total - value) > 1e-8)
    throw Error('实测合计 ' + total + ' 与要求 ' + value + ' 不符。');
  return column + ' 合计 ' + total;
}

export async function check(ctx, a) {
  if (!a.path?.startsWith('@/')) throw Error('核对成果时路径应以 @/ 开头。');
  const bytes = await bytesFor(ctx, a.path);
  const text = decoded(a.path, bytes);
  const table = /\.xlsx$/iu.test(a.path) ? text[0].rows : rowsFor(a.path, text);
  const checks = [];
  if (a.contains !== undefined) {
    const content = typeof text === 'string' ? text : JSON.stringify(text);
    if (typeof a.contains !== 'string' || !a.contains || !content.includes(a.contains))
      throw Error('未找到要求的内容。');
    checks.push('包含 ' + clip(a.contains, 140));
  }
  if (a.rows !== undefined) {
    if (!Number.isSafeInteger(a.rows) || !Array.isArray(table) || table.length !== a.rows)
      throw Error('实测行数 ' + table?.length + ' 与要求 ' + a.rows + ' 不符。');
    checks.push('总行数 ' + a.rows);
  }
  if (a.sum !== undefined) {
    checks.push(sumCheck(table, a.sum));
  }
  return { path: a.path, checks, sha256: digest(bytes), bytes: bytes.length };
}

async function browser(ctx, a) {
  const files = currentFiles(ctx);
  const path = safePath((a.path || 'index.html').replace(/^@\//u, ''));
  const version = pageVersion(files);
  const cached = ctx.turn.pages.find((p) => p.path === path && p.version === version);
  const prior = ctx.turn.pageTests.find((p) => p.path === path);
  if (a.steps?.length) {
    if (!Array.isArray(a.steps) || a.steps.length > 10) throw Error('页面检查项过多。');
    ctx.turn.pageTests = ctx.turn.pageTests.filter((p) => p.path !== path);
    ctx.turn.pageTests.push({ path, steps: a.steps });
  }
  const steps = a.steps?.length ? a.steps : (prior?.steps ?? []);
  if (cached && hashJson(cached.steps) === hashJson(steps)) return cached;
  const rules = ctx.turn.required.filter((f) => f.path === path && f.interaction).map((f) => f.interaction);
  const probe = await verifyPage(files, path, steps, ctx.signal, rules);
  const row = {
    path,
    version,
    engine: probe.engine,
    steps,
    rules,
    checks: probe.checks.map(({ shot, ...info }) => ({ ...info, image: ctx.ledger.shot(ctx.turn, shot) })),
  };
  ctx.turn.pages = ctx.turn.pages.filter((p) => p.path !== path);
  ctx.turn.pages.push(row);
  return row;
}

async function suggestedCheck(ctx, a, agent) {
  const result = await check(ctx, a);
  if (!agent.depth && ctx.turn.files.some((f) => '@/' + f.path === a.path)) {
    const { path, rows, sum, contains } = a;
    const spec = { path, rows, sum, contains };
    if (!ctx.turn.checks.some((p) => hashJson(p) === hashJson(spec))) ctx.turn.checks.push(spec);
  }
  return result;
}

const handlers = {
  ask,
  skill,
  mcp: callExternal,
  connections: (ctx, a) => describeTools(ctx, a.query),
  adopt,
  candidate: readCandidate,
  list,
  read,
  search,
  hash: async (ctx, a) => {
    const bytes = await bytesFor(ctx, a.path);
    return { path: a.path, bytes: bytes.length, sha256: digest(bytes) };
  },
  write: (ctx, a, agent) => output(ctx, agent, [[a.path, a.cells ?? a.content]]),
  copyImage,
  replace,
  compute: computation,
  check: suggestedCheck,
  browser,
  delegate: (ctx, a, agent) => ctx.delegate(a.tasks, agent),
  publication,
  develop: (ctx, a) => softwareProposal(ctx.turn, a),
};

function authorize(turn, agent, name) {
  if (name === 'ask' && agent.depth) throw Error('请将需要补充的信息交回主 Agent。');
  if (
    (turn.readOnly || agent.depth > 0) &&
    ['browser', 'publication', 'develop', 'connections', 'mcp', 'candidate', 'adopt'].includes(name)
  )
    throw Error('当前仅授权读取与计算。');
  if (
    (turn.readOnly || (agent.depth > 0 && !agent.outputs?.length)) &&
    ['write', 'replace', 'copyImage'].includes(name)
  )
    throw Error('当前仅授权读取与计算。');
  if (name === 'compute' && !turn.compute) throw Error('未授权本轮执行隔离计算。');
}

export async function act(ctx, a, agent) {
  const { turn, signal, persist } = ctx;
  signal.throwIfAborted();
  const name = a?.tool;
  if (!Object.hasOwn(handlers, name)) throw Error('未知工具。请根据清单选择。');
  if (turn.steps.length >= 250) throw Error('本轮步骤过多，请按子目标继续。');
  const label = toolNames[name];
  const row = addStep(turn, agent.name, label, a.path ?? a.query ?? '', 'running');
  row.tool = name;
  row.input = hashJson(a);
  persist();
  try {
    authorize(turn, agent, name);
    await ctx.checkScope();
    const result = await handlers[name](ctx, a, agent);
    signal.throwIfAborted();
    const value = ctx.redact(result);
    row.output = hashJson(value);
    row.status = name === 'mcp' && value.status !== 'received' ? value.status : 'passed';
    row.detail = clip([a.path || a.query, detail(name, value)].filter(Boolean).join('  '), 650);
    return value;
  } catch (e) {
    row.status = signal.aborted ? 'interrupted' : 'failed';
    row.detail = ctx.redact(String(e.message).replaceAll(ctx.root || '\u0000', '工作目录')).slice(0, 400);
    throw Object.assign(Error(row.detail), { fatal: e.fatal || e.reconciliationRequired || e.drift });
  } finally {
    persist();
  }
}

function detail(name, result) {
  if (name === 'ask') return result.message;
  if (name === 'connections') return result.length + ' 项可用工具';
  if (name === 'mcp') return result.status === 'received' ? '已收到工具回执' : result.message;
  if (name === 'list') return result.total != null ? result.total + ' 项' : result.entries.length + ' 项';
  if (name === 'search') return result.found.length + ' 条匹配';
  if (name === 'compute') return compact(result.result, 180) + ' ' + result.files.map((f) => f.path).join('、');
  if (name === 'browser') return '1280px 和 390px · ' + result.engine;
  return artifactDetail(name, result);
}
function artifactDetail(name, result) {
  if (name === 'delegate') return result.map((t) => t.name + ' ' + t.status).join('，');
  if (name === 'develop') return result.summary;
  if (name === 'publication') return result.title + ' ' + (result.hash ?? '等待核对');
  if (name === 'check') return result.checks.join('，') || result.sha256;
  if (result.sha256) return (result.bytes ?? result.size) + ' 字节 · ' + result.sha256.slice(0, 14);
  return result.map((f) => f.path + ' ' + f.check.summary).join('，');
}
