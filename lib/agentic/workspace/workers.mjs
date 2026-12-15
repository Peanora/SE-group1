import { inventory, hashJson } from './library.mjs';
import { checkCriteria } from './criteria.mjs';
import { catalogImages, readDocuments, joinMaterials } from './analysis.mjs';
import { readTable } from './tables.mjs';
import { chooseFormat, formats } from './tickets.mjs';
import { consultWorker, sampleContent } from './agents.mjs';
import { assemble, inspectEdition, publishEdition } from './publication.mjs';
import { checkLinks, textLinks, comparisons } from './insights.mjs';

const localTheme = (goal, format) => {
  if (/绛紫|紫色|plum/iu.test(goal)) return 'plum';
  if (/青绿|水墨|jade/iu.test(goal)) return 'jade';
  if (/蓝色|蓝白|cobalt/iu.test(goal)) return 'cobalt';
  return format === 'report' ? 'cobalt' : 'jade';
};
const result = (value, summary) => ({ value, summary });

async function tableWorker({ root, t, signal, read }) {
  const all = read('scan').entries;
  const tables = [];
  for (const id of t.files)
    tables.push(
      ...(await readTable(
        root,
        all.find((f) => f.id === id),
        signal,
      )),
    );
  if (!tables.length) throw Error('没有可读取的工作表，请检查格式。');
  return result(
    tables,
    tables.length + ' 张表，' + tables.reduce((n, v) => n + v.rows.length, 0) + ' 条数据，已保留原始行号',
  );
}

function datasetFrom(ctx, resolutions = {}) {
  const { job, read } = ctx;
  const tables = job.tasks.filter((k) => k.id.startsWith('table_')).flatMap((k) => read(k.id));
  const maybe = (id) => (job.tasks.some((k) => k.id === id) ? read(id) : undefined);
  return joinMaterials({
    tables,
    images: maybe('images'),
    documents: maybe('documents'),
    resolutions,
    mappings: ctx.job.mappings,
  });
}

function curated(ctx) {
  const task = ctx.job.tasks.find((t) => t.id === 'resolve');
  const resolutions = task ? ctx.read('resolve').resolutions : {};
  const data = Object.keys(resolutions).length ? datasetFrom(ctx, resolutions) : ctx.read('join');
  if (!data.records.length && !data.images.length) throw Error('没有可展示的资料，请检查文件格式或重新核对归属。');
  return result(
    data,
    data.records.length +
      ' 条记录，纳入 ' +
      data.images.length +
      ' 张图片，隔离 ' +
      data.conflicts.length +
      ' 组冲突',
  );
}
const materialData = (ctx) => ctx.read('curate');

function analyzeLinks(ctx) {
  const { records } = materialData(ctx);
  const value = textLinks(records);
  const total = checkLinks(value, records);
  return result(value, '在 ' + value.analyzed + ' 条记录中定位 ' + total + ' 处提及，按原文回查');
}
function analyzeNumbers(ctx) {
  const charts = comparisons(materialData(ctx).tables);
  return result(charts, charts.length + ' 组可比较指标，分组计数和合计已对账');
}
function timeIndex(ctx) {
  const { records } = materialData(ctx);
  const dated = records.filter((r) => r.year && !r.uncertain);
  const groups = Map.groupBy(dated, (r) => r.year);
  const timeline = Array.from(groups, ([year, items]) => ({ year, ids: items.map((r) => r.id) })).sort(
    (a, b) => a.year - b.year,
  );
  if (new Set(timeline.flatMap((v) => v.ids)).size !== dated.length) throw Error('编年索引中存在重复记录。');
  return result(
    timeline,
    timeline.length +
      ' 个年份，' +
      dated.length +
      ' 条带年份记录，另有 ' +
      (records.length - dated.length) +
      ' 条未纳入',
  );
}

function describeInputs(data) {
  const available = [];
  const years = new Set(data.records.filter((r) => r.year && !r.uncertain).map((r) => r.year)).size;
  const quotes = data.records.filter((r) => r.quote || r.person || r.place).length;
  const metrics = data.tables.reduce((n, t) => n + t.metrics.length, 0);
  if (years > 1) available.push('timeline');
  if (quotes) available.push('links');
  if (metrics) available.push('numbers');
  return { available, years, quotes, metrics, recordCount: data.records.length, unconfirmed: data.issues.length };
}
export function selectAnalyses(plan, available, request, criteria = {}) {
  const offered = plan.analyses ?? available.filter((k) => k !== 'numbers' || plan.format === 'report');
  const required = new Set();
  if (criteria.groups || criteria.total) required.add('numbers');
  if (criteria.timeline) required.add('timeline');
  if (plan.format === 'report' || /统计|合计|分组|均值|金额|数值/u.test(request)) required.add('numbers');
  if (/年代|年份|按年|时间|编年|历程|年谱|year|timeline/iu.test(request)) required.add('timeline');
  if (/线索|人物|关系|地名|原文|出处|主题词/u.test(request)) required.add('links');
  return available.filter((k) => offered.includes(k) || required.has(k));
}

async function planWorker(ctx) {
  const { t, job, read } = ctx;
  const { entries } = read('scan');
  const counts = Object.fromEntries(
    Object.entries(Object.groupBy(entries, (e) => e.kind)).map(([key, list]) => [key, list.length]),
  );
  const format = job.format === 'auto' ? chooseFormat(job.request, entries) : job.format;
  const focus = {
    gallery: '先核对图像与题名，再按记录编排展览。',
    reader: '按来源分段，建立可回到原文的阅读索引。',
    report: '根据资料字段汇总数据，按分组与原始行交叉核对。',
  }[format];
  const profile = describeInputs(read(job.criteria ? 'curate' : 'join'));
  const local = { format, focus };
  const plan = t.binding ? await consultWorker(ctx, { counts, proposal: local, ...profile }) : local;
  const analyses = selectAnalyses(plan, profile.available, job.request, job.criteria);
  return result({ ...plan, analyses, profile }, formats[plan.format] + ' · ' + plan.focus);
}

function bestRecords(data) {
  const aspect = new Map(data.images.map((i) => [i.id, i.format.width / i.format.height]));
  const score = (r) => {
    const ratio = aspect.get(r.image) ?? 0;
    const layout = ratio > 1.75 && ratio < 3.4 ? 2 : ratio > 1.45 ? 1 : 0;
    return (
      Number(!!r.image) * 10 +
      Number(!!r.quote) * 3 +
      Number(!!r.year) +
      layout +
      Number(r.quote.includes(r.title)) * 2 -
      Number(r.match === '别名候选') * 4
    );
  };
  const sorted = data.records.filter((r) => !r.notice).sort((a, b) => score(b) - score(a));
  const n = Math.min(6, sorted.length);
  return Array.from({ length: n }, (_, i) => ({
    id: sorted[Math.floor((i * Math.max(n, sorted.filter((r) => score(r) === score(sorted[0])).length)) / n)].id,
  }));
}

async function researchWorker(ctx) {
  const data = materialData(ctx);
  const indexes = optionalAnalysis(ctx);
  const hints = indexes.links?.topics.slice(0, 8).map((t) => t.value);
  const findings = ctx.t.binding
    ? await consultWorker(ctx, { ...sampleContent(data), plan: ctx.read('plan'), terms: hints }, data)
    : { items: bestRecords(data), note: '优先收录有图、原文与时间的记录' };
  return result(findings, findings.items.length + ' 条精选，' + findings.note);
}

async function designWorker(ctx) {
  const data = materialData(ctx),
    plan = ctx.read('plan');
  const theme = localTheme(ctx.t.note || ctx.job.request, plan.format);
  const answer = ctx.t.binding
    ? await consultWorker(ctx, { ...sampleContent(data), plan }, data)
    : { theme, lead: '', rationale: '根据输入类型及要求确定信息层次' };
  return result(answer, answer.rationale);
}

async function editorWorker(ctx) {
  const data = materialData(ctx);
  const { job, t, read } = ctx;
  const plan = read('plan'),
    design = read('design'),
    research = read('research');
  const local = {
    title: job.name,
    intro: design.lead,
    order: research.items.map((i) => i.id),
    theme: design.theme,
  };
  const edition = t.binding
    ? await consultWorker(ctx, { ...sampleContent(data), plan, design, research }, data)
    : local;
  if (t.override?.title) edition.title = t.override.title;
  if (t.override?.theme) edition.theme = t.override.theme;
  if (t.override?.cover) {
    if (!data.records.some((r) => r.image && r.id === t.override.cover)) throw Error('所选封面记录没有可用图片。');
    edition.order = [t.override.cover, ...edition.order.filter((id) => id !== t.override.cover)];
  }
  return result(edition, '《' + edition.title + '》 · ' + formats[plan.format]);
}

function joined(ctx) {
  const data = datasetFrom(ctx);
  if (!data.records.length && !data.images.length && !data.conflicts.length)
    throw Error('没有可展示的记录。请提供可读取的文档、表格或图片。');
  if (ctx.job.isolate && !data.records.length && !data.images.length)
    throw Error('隔离全部冲突后没有可展示的资料。请新建任务，选择手动核对图片来源。');
  const matched = data.records.filter((r) => r.image).length;
  return result(
    data,
    data.records.length + ' 条记录，' + matched + ' 条关联图片，' + data.issues.length + ' 项资料说明',
  );
}

export function selectedCandidate({ job, read }) {
  const { editions } = read('compose');
  const id = job.explore ? read('choice').edition : 'A';
  const candidate = editions.find((c) => c.id === id);
  if (!candidate) throw Error('所选设计不存在。');
  return candidate;
}

function optionalAnalysis(ctx) {
  const maybe = (id) => (ctx.job.tasks.some((t) => t.id === id) ? ctx.read(id) : undefined);
  return { links: maybe('links'), charts: maybe('numbers'), timeline: maybe('timeline') };
}
async function buildWorker(ctx) {
  const { job, read } = ctx;
  const data = materialData(ctx);
  const edition = read('editor'),
    research = read('research'),
    plan = read('plan');
  const selection = job.tasks.some((t) => t.id === 'resolve') ? read('resolve').resolutions : {};
  const info = { edition, research, plan, data, selection, scan: read('scan'), ...optionalAnalysis(ctx) };
  const candidate = await assemble(ctx, info, ctx.t.id === 'build_a' ? 'A' : 'B');
  return result(
    candidate,
    candidate.label + ' · ' + candidate.count + ' 个文件' + (candidate.previewHash ? '，预览已核对' : ''),
  );
}
function composeWorker(ctx) {
  const editions = ctx.job.explore ? [ctx.read('build_a'), ctx.read('build_b')] : [ctx.read('build_a')];
  const unique = new Set(editions.map((c) => c.hash));
  if (
    unique.size !== editions.length ||
    editions.some((c, i) => c.source !== ctx.job.source || c.id !== ['A', 'B'][i])
  )
    throw Error('候选版本的输入或编号不一致。');
  return result({ editions }, editions.length + ' 份候选作品 · ' + editions[0].count + ' 个文件');
}

async function verifyWorker(ctx) {
  const candidate = selectedCandidate(ctx);
  const proof = await inspectEdition(ctx, candidate);
  return result(proof, proof.summary);
}
async function reviewWorker(ctx) {
  const candidate = selectedCandidate(ctx);
  const prior = ctx.job.rejections?.find((r) => r.hash === candidate.hash);
  if (prior) throw reviewRejected(prior.reason, candidate);
  const proof = ctx.read('verify');
  if (!proof.passed || proof.editionHash !== candidate.hash) throw Error('候选与浏览器证据不一致。');
  const data = materialData(ctx);
  const answer = ctx.t.binding
    ? await consultWorker(
        ctx,
        {
          ...sampleContent(data),
          plan: ctx.read('plan'),
          editor: ctx.read('editor'),
          selected: candidate.label,
          result: proof.summary,
          interactions: proof.interactions,
        },
        data,
      )
    : { approved: true, reason: '浏览器操作、来源与候选清单一致。内容判断仍需人工复核。' };
  if (!answer.approved) throw reviewRejected(answer.reason, candidate);
  return result(answer, answer.reason);
}
function reviewRejected(reason, candidate) {
  return Object.assign(Error('评阅要求修订 · ' + reason), {
    code: 'review_rejected',
    reason,
    hash: candidate.hash,
  });
}
async function publishWorker(ctx) {
  const { job, read, root, signal } = ctx;
  for (const t of job.tasks) if (t.id !== 'publish') read(t.id);
  if (!read('review').approved) throw Error('尚未通过评阅。');
  if ((await inventory(root, { signal })).digest !== job.source)
    throw Error('资料已变化，请保留之前的版本并重新扫描。');
  const proof = job.tasks
    .filter((t) => t.id !== 'publish')
    .map((t) => ({
      id: t.id,
      title: t.title,
      role: t.owner,
      kind: t.kind,
      dependsOn: t.deps,
      attempt: t.attempt,
      check: t.verifier,
      expected: t.expected,
      permission: t.permission,
      digest: t.evidence.digest,
      input: t.evidence.input,
      output: t.evidence.output,
      summary: t.evidence.summary,
      finished: t.evidence.time,
      model: t.binding?.model,
      executor: t.binding?.executor,
      approval: t.kind === 'human' ? read(t.id).approval : undefined,
    }));
  const calls = job.calls.map((c) => ({
    role: c.id,
    model: c.actualModel ?? c.model,
    executor: c.executor,
    status: c.status,
    effort: c.reasoningEffort,
    transport: c.transport,
    attempts: c.attempts,
    unknown: c.unknown,
    inputTokens: c.inputTokens,
    outputTokens: c.outputTokens,
    cachedInputTokens: c.cachedInputTokens,
    commands: c.commands,
    durationMs: c.durationMs,
  }));
  const summary = {
    proof,
    proofHash: hashJson(proof),
    calls,
    analysis: job.route.analyses,
    ...(job.criteria ? { criteria: job.criteria, criteriaChecks: read('criteria') } : {}),
    chosen: job.chosen ?? 'A',
  };
  const delivery = await publishEdition(ctx, selectedCandidate(ctx), summary);
  return result(delivery, '已解包复验，SHA-256 ' + delivery.hash.slice(0, 16));
}

const handlers = {
  criteria(ctx) {
    const checks = checkCriteria(ctx.job.criteria, ctx.read('curate'));
    return result(
      checks,
      checks.length + ' 项验收条件满足 · ' + checks.map((c) => c.label + ' ' + c.actual).join('、'),
    );
  },
  plan: planWorker,
  join: joined,
  research: researchWorker,
  design: designWorker,
  curate: curated,
  links: analyzeLinks,
  numbers: analyzeNumbers,
  timeline: timeIndex,
  build_a: buildWorker,
  build_b: buildWorker,
  editor: editorWorker,
  compose: composeWorker,
  verify: verifyWorker,
  review: reviewWorker,
  publish: publishWorker,
  resolve: () => result({ resolutions: {} }, '争议项已隔离，保留原文件和核对说明'),
  async documents({ root, signal, read }) {
    const documents = await readDocuments(root, read('scan').entries, signal);
    return result(documents, documents.items.length + ' 份正文，' + documents.issues.length + ' 项缺失或未解析');
  },
  async images({ root, signal, read }) {
    const images = await catalogImages(root, read('scan').entries, signal);
    return result(images, images.items.length + ' 张不同图像，' + images.issues.length + ' 项需核对');
  },
};
export async function executeWorker(ctx) {
  const { id } = ctx.t;
  const handle = id.startsWith('table_') ? tableWorker : handlers[id];
  if (typeof handle !== 'function') throw Error('找不到受支持的执行者。');
  return handle(ctx);
}
