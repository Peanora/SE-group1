import { inventory, folderIdentity, readMaterial, detectImage, within, hashJson } from './library.mjs';
import { userCriteria } from './criteria.mjs';
import { readTable } from './tables.mjs';
import { inferColumns, sensitive, validateMappings } from './schema.mjs';
import { readDocuments } from './analysis.mjs';
import { createLedger, logEvent } from './store.mjs';
import { drive, approve, rewind, attachBindings } from './engine.mjs';
import { chooseBindings } from './agents.mjs';
import { taskById, openTickets, labelRun, formats } from './tickets.mjs';
import { accessCandidate, accessVersion, thumbnail } from './publication.mjs';
import { affectedBy } from '../workflow/router.mjs';

const now = () => new Date().toISOString();
const excluded = new Set(['bindings', 'owner']);
function summary(job) {
  const safe = Object.fromEntries(Object.entries(job).filter(([key]) => !excluded.has(key)));
  safe.versions = job.versions.map(({ files, ...version }) => version);
  return structuredClone(safe);
}
function validateRoot(base, root) {
  if (within(root, base) || within(base, root))
    throw Error('输入资料与 Taskflow 存储位置不能重叠。请单独选择素材文件夹。');
}
function stringField(text, max) {
  if (typeof text !== 'string' || !text.trim() || text.length > max)
    throw Error('请填写 1 到 ' + max + ' 字的任务说明。');
  return text.trim();
}

async function previewSource(root, scan, id) {
  const f = scan.entries.find((e) => e.id === id);
  if (!f) throw Error('文件不在这次资料清单内。');
  if (f.kind === 'image') {
    const bytes = await readMaterial(root, f);
    const format = detectImage(bytes);
    if (!format) throw Error('图片格式无法识别。');
    return { url: 'data:' + format.mime + ';base64,' + bytes.toString('base64') };
  }
  if (f.kind === 'table') {
    const tables = await readTable(root, f);
    return {
      sheets: tables.slice(0, 6).map((t) => ({
        name: t.name,
        columns: t.columns.slice(0, 20),
        total: t.rows.length,
        suggested: inferColumns(t),
        publicColumns: t.columns.filter((c) => !sensitive(c)),
        rows: t.rows
          .slice(0, 50)
          .map((r) => ({ number: r.number, cells: r.cells.slice(0, 20).map((c) => c.slice(0, 320)) })),
      })),
    };
  }
  if (f.kind === 'text') {
    const doc = (await readDocuments(root, [f])).items[0];
    return {
      text: doc.parts
        .slice(0, 180)
        .map((p) => p.text)
        .join('\n')
        .slice(0, 24000),
      chars: doc.chars,
    };
  }
  return { text: '该格式目前仅建立索引，未提取正文。' };
}

function makeJob(env, owner, scan, action) {
  const { root, workflows, ledger, redact } = env;
  const request = redact(stringField(action.request, 4000));
  const format = action.format ?? 'auto';
  if (format !== 'auto' && !Object.hasOwn(formats, format)) throw Error('请选择支持的成品类型。');
  const bindings = chooseBindings(workflows, action.modelRoles ?? [], action.selection, action.confirmed);
  if (action.estimate && hashJson(bindings) !== action.estimate) throw Error('模型绑定已变化，请重新核对。');
  const budget = Object.keys(bindings).length;
  const criteria = userCriteria(action.criteria);
  const tasks = openTickets(scan, criteria);
  const job = ledger.newJob({
    name: labelRun(root, scan),
    owner,
    source: scan.digest,
    request,
    format,
    bindings,
    budget,
    width: action.serial === true ? 1 : 3,
    explore: action.explore === true,
    isolate: action.isolate === true,
    mappings: action.mappings,
    criteria,
    created: now(),
    tasks,
    statistics: null,
    candidates: [],
    conflicts: [],
  });
  attachBindings(job, tasks);
  Object.assign(tasks[0], { attempt: 1, started: job.created, reason: '只读核对所选目录与资料版本' });
  ledger.finish(
    job,
    tasks[0],
    scan,
    scan.entries.length + ' 份资料，跳过 ' + (scan.ignored.length + scan.protectedCount) + ' 项',
  );
  logEvent(
    job,
    'router',
    '根据资料类型分派 ' + (tasks.length - (criteria ? 2 : 3)) + ' 项资料整理任务，最多 ' + job.width + ' 项并行。',
  );
  ledger.persist(job);
  return job;
}

function conflictOptions(job, ledger) {
  if (!job.conflicts.length) return [];
  const images = ledger.read(job, 'images');
  return images.items.filter((i) => i.conflict).map((i) => ({ id: i.id, choices: i.choices }));
}

function updateJob(job, action, env) {
  const { ledger, redact } = env;
  if (action.revision !== job.revision) throw Error('这次任务已有新进展，请刷新查看。');
  if (action.verb === 'approve') approve(job, ledger, action);
  else if (action.verb === 'resume') {
    for (const t of job.tasks) if (t.status === 'interrupted') t.status = 'pending';
  } else if (action.verb === 'retry') {
    const t = taskById(job, action.ticket);
    if (!t.attempt || t.kind === 'human') throw Error('当前步骤不能返工。');
    if (t.id === 'review' && t.recommended === 'editor') throw Error('本版已被退回，请先修改作品再复审。');
    rewind(job, t.id);
    if (action.note) t.note = redact(stringField(action.note, 1000));
    if (t.id === 'editor') t.override = editorOverride(action);
  } else throw Error('未知操作。');
  ensureBudget(job, action);
  job.status = 'running';
}

function ensureBudget(job, action) {
  if (action.local === true) {
    for (const t of job.tasks)
      if (t.status !== 'completed') {
        delete t.binding;
        delete job.bindings[t.id];
      }
    for (const role of Object.keys(job.bindings))
      if (!job.tasks.some((t) => t.id === role && t.status === 'completed')) delete job.bindings[role];
    logEvent(job, 'router', '用户选择剩余步骤仅使用本地处理，不再发起模型请求。');
  }
  const remaining = Object.keys(job.bindings).filter(
    (id) => !job.tasks.some((t) => t.id === id && t.status === 'completed'),
  );
  const gap = job.calls.length + remaining.length - job.budget;
  if (gap > 0) {
    if (action.confirmed !== true || action.grant !== gap)
      throw Error('本次重做需要单独确认 ' + gap + ' 次模型用量。');
    job.budget += gap;
    logEvent(job, 'router', '用户确认追加 ' + gap + ' 次调用。');
  }
}

function editorOverride(action) {
  const override = {};
  if (action.title) override.title = stringField(action.title, 48);
  if (action.theme && ['jade', 'cobalt', 'plum'].includes(action.theme)) override.theme = action.theme;
  if (action.cover) override.cover = stringField(action.cover, 32);
  return override;
}
function impact(job, ticket) {
  const changed = ticket
    ? affectedBy(job.tasks, ticket)
    : new Set(job.tasks.filter((t) => t.status !== 'completed').map((t) => t.id));
  const names = job.tasks.filter((t) => changed.has(t.id)).map((t) => t.title);
  const remaining = Object.keys(job.bindings).filter(
    (id) => changed.has(id) || !job.tasks.some((t) => t.id === id && t.status === 'completed'),
  );
  return { names, remaining, grant: Math.max(0, job.calls.length + remaining.length - job.budget) };
}

async function viewFile(env, job, action) {
  const { base, ledger } = env;
  if (action.version) {
    const version = job.versions.find((v) => v.version === action.version);
    if (!version) throw Error('交付版本不存在。');
    if (
      version.version === job.versions.length &&
      job.tasks.find((t) => t.id === 'publish')?.status === 'completed'
    ) {
      const proof = ledger.read(job, 'publish');
      if (proof.hash !== version.hash || proof.uid !== version.uid) throw Error('交付信息不匹配。');
    }
    if (action.verb === 'thumbnail') return thumbnail(base, version);
    return accessVersion(base, version, action.verb === 'export');
  }
  if (action.verb === 'export') throw Error('请指定已通过复验的版本。');
  const candidate = ledger.read(job, 'compose').editions.find((e) => e.id === action.edition);
  if (!candidate) throw Error('该方案尚未产生。');
  return action.verb === 'thumbnail' ? thumbnail(base, candidate) : accessCandidate(base, candidate);
}

function viewJob(env, job, action) {
  switch (action.verb) {
    case 'status':
      return summary(job);
    case 'conflicts':
      return conflictOptions(job, env.ledger);
    case 'preview':
    case 'export':
    case 'thumbnail':
      return viewFile(env, job, action);
    case 'impact':
      return impact(job, action.ticket);
    case 'outcome':
      return previewOutcome(env, job, action.ticket);
    case 'sources':
      return env.ledger.read(job, 'scan');
    default:
      return null;
  }
}
function previewOutcome(env, job, id) {
  if (id === 'scan' || id === 'publish') throw Error('请使用工作区中的资料和交付入口。');
  const value = env.ledger.read(job, id);
  if (id === 'join' || id === 'curate')
    return {
      records: value.records.slice(0, 2000),
      issues: value.issues,
      tables: value.tables.map((t) => ({ source: t.path, metrics: t.metrics })),
    };
  if (id === 'compose') return job.candidates;
  if (id === 'images') return { items: value.items.slice(0, 1000), issues: value.issues };
  return { text: JSON.stringify(value, null, 2).slice(0, 28000) };
}

function stopWork(active, action) {
  const { job, env } = active;
  if (action.verb === 'pause' && job.status === 'running') {
    job.status = 'pausing';
    logEvent(job, 'router', '将在当前一批独立任务结束后暂停。');
  } else if (action.verb === 'stop') {
    job.status = 'stopping';
    active.abort.abort();
    logEvent(job, 'router', '已请求停止，保留任务证据。');
  } else throw Error('任务执行中，请先暂停再调整。');
  env.ledger.persist(job);
  return summary(job);
}

export function createWorkspaceHub({ base, workflows = null, redact = (x) => x }) {
  const ledger = createLedger(base);
  const active = new Map(),
    locks = new Set(),
    scans = new Map();
  let closed = false;
  function run(env, job) {
    const abort = new AbortController();
    const entry = { job, abort, env };
    active.set(job.owner, entry);
    entry.done = drive(env, job, abort.signal).finally(() => active.delete(job.owner));
    return summary(job);
  }
  async function open(root, owner, action, env) {
    if (action.verb === 'estimate') {
      const bindings = chooseBindings(workflows, action.modelRoles ?? [], action.selection, true);
      return { bindings, estimate: hashJson(bindings) };
    }
    if (action.verb === 'scan') {
      const scan = await inventory(root);
      if (scans.size > 8) scans.delete(scans.keys().next().value);
      scans.set(owner, scan);
      return scan;
    }
    if (action.verb === 'list') return ledger.list(owner);
    if (action.verb === 'read') {
      const scan = action.runId ? ledger.read(ledger.load(owner, action.runId), 'scan') : scans.get(owner);
      if (!scan || scan.digest !== action.source) throw Error('请重新扫描后预览文件。');
      return previewSource(root, scan, action.fileId);
    }
    if (action.verb === 'start') {
      if (active.has(owner)) throw Error('该目录已有运行中的任务。');
      const scan = await inventory(root);
      if (action.source !== scan.digest) throw Error('资料发生变化，请重新扫描。');
      const mappings = await validateMappings(root, scan, action.mappings);
      return run(env, makeJob(env, owner, scan, { ...action, mappings }));
    }
    return handleExisting(env, owner, action);
  }
  async function handleExisting(env, owner, action) {
    const current = active.get(owner);
    const job = current && current.job.id === action.runId ? current.job : ledger.load(owner, action.runId);
    const viewed = viewJob(env, job, action);
    if (viewed !== null) return viewed;
    if (current?.job === job) return stopWork(current, action);
    if (current) throw Error('同一目录中已有运行。');
    if (action.verb === 'stop') {
      if (!['paused', 'waiting', 'interrupted'].includes(job.status)) throw Error('该任务已经结束。');
      job.status = 'stopped';
      ledger.persist(job);
      return summary(job);
    }
    if (action.verb === 'resume' && !['paused', 'interrupted'].includes(job.status))
      throw Error('该任务当前不能继续。');
    if (job.status === 'stopped') throw Error('停止后需要新建任务。');
    if ((await inventory(env.root)).digest !== job.source)
      throw Error('原始资料已变化，请新建任务，旧版成果保留。');
    updateJob(job, action, env);
    ledger.persist(job);
    return run(env, job);
  }
  async function dispatch(root, action) {
    if (closed) throw Error('工作区已关闭。');
    const owner = await folderIdentity(root);
    validateRoot(base, root);
    const env = { base, root, ledger, workflows, redact };
    if (
      [
        'estimate',
        'list',
        'status',
        'read',
        'sources',
        'conflicts',
        'outcome',
        'impact',
        'preview',
        'export',
        'thumbnail',
      ].includes(action.verb)
    )
      return open(root, owner, action, env);
    if (locks.has(owner)) throw Error('正在处理上一条工作区操作。');
    locks.add(owner);
    try {
      return await open(root, owner, action, env);
    } finally {
      locks.delete(owner);
    }
  }
  async function close() {
    if (closed) return;
    closed = true;
    const jobs = [...active.values()];
    for (const a of jobs) a.abort.abort();
    await Promise.allSettled(jobs.map((a) => a.done));
    ledger.close();
  }
  return { dispatch, close };
}
