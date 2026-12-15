import path from 'node:path';
import { expandTickets } from '../workflow/router.mjs';
import { hashJson } from './library.mjs';

export const roles = {
  plan: ['planning', 'engineering', '任务规划'],
  research: ['spec', 'spec', '内容研究'],
  design: ['design_review', 'review', '展示设计'],
  editor: ['coding', 'coding', '作品编排'],
  review: ['review', 'review', '独立评阅'],
};
export const formats = { gallery: '交互展览', report: '数据报告', reader: '文献阅读' };

export function chooseFormat(request, entries) {
  const kinds = new Set(entries.map((e) => e.kind));
  if (/数据报告|统计|对比分析|报表|分析报告|analytics|dashboard|report\b/iu.test(request)) return 'report';
  if (/作品|可视化|影集|长卷|展览|图鉴|展陈|gallery|exhibit/iu.test(request)) return 'gallery';
  if (/文献|阅读|手册|笔记|资料库|reader\b/iu.test(request)) return 'reader';
  if (kinds.has('image')) return 'gallery';
  return kinds.has('table') ? 'report' : 'reader';
}

function ticket(id, title, owner, deps, expected, verifier, opts = {}) {
  return {
    id,
    title,
    owner,
    deps,
    expected,
    verifier,
    kind: 'fixed',
    status: 'pending',
    attempt: 0,
    rule: rules[id],
    writes: ['project/' + id],
    permission: '只读所需输入，写入本任务成果',
    rollback: '保留历史证据，重做本项及依赖项',
    ...opts,
  };
}
const rules = {
  plan: '按任务说明和文件类型决定交付形式',
  documents: '清单中包含文字或仅可索引的材料',
  images: '清单中包含图片，按文件内容去重',
  join: '各类材料已分开处理，核对它们之间的对应关系',
  resolve: '检测到缺失、异常或相互冲突的来源',
  curate: '根据已确认的范围重新核算可用资料',
  links: '正文或人物地点字段可用于建立原文索引',
  numbers: '数据报告需要根据原始表格独立核算',
  timeline: '有两个以上资料年份，单独对账各年的记录数量',
  research: '资料范围已锁定，按证据选择代表记录',
  design: '视觉设计和内容研究可以分别进行',
  editor: '设计和研究均已提交可用结果',
  build_a: '依据编辑方案在独立目录制作',
  build_b: '已启用探索，制作索引优先的独立版本',
  choice: '存在两个通过预览检查的版本，由负责人选定',
  verify: '打开选定版本，依据验收规则检查实际交互',
  review: '独立验收通过，核对任务要求和测试凭据',
  publish: '评阅通过后，在空目录中解包复验',
};
const task = (id, owner, deps, expected, verifier, opts = {}) =>
  ticket(id, roles[id][2], owner, deps, expected, verifier, opts);
const folders = { writes: ['project'] };
const gate = (id, title, deps, outcome) =>
  ticket(id, title, '项目负责人', deps, outcome, '核对本次资料版本与审批编号', {
    kind: 'human',
    permission: '仅用户可以确认',
    ...folders,
  });

function dataTickets(entries) {
  const tasks = [];
  const tables = entries.filter((e) => e.kind === 'table');
  const batches = Math.min(8, tables.length);
  for (let i = 0; i < batches; i++) {
    const selected = tables.filter((_, n) => n % batches === i);
    const title =
      selected.length === 1 ? '整理 ' + path.basename(selected[0].path) : '整理表格 · 第 ' + (i + 1) + ' 组';
    tasks.push(
      ticket('table_' + i, title, '表格解析', ['scan'], '带来源行号的结构化记录', '核对表头、行号与列数', {
        files: selected.map((e) => e.id),
      }),
    );
  }
  if (entries.some((e) => e.kind === 'image'))
    tasks.push(ticket('images', '整理图片', '图像索引', ['scan'], '去重图像与冲突清单', '检查文件头及内容指纹'));
  if (entries.some((e) => ['text', 'reference'].includes(e.kind)))
    tasks.push(
      ticket(
        'documents',
        '阅读原文',
        '文档索引',
        ['scan'],
        '正文分段、缺失与不可读文件',
        '保留文档行号和未解析项',
      ),
    );
  return tasks;
}

const planTicket = (deps = []) =>
  task(
    'plan',
    '规划师',
    ['scan', 'join', ...deps],
    '任务形式、分析步骤与阅读顺序',
    '只允许已注册的分析步骤，保留必需的验收',
    deps.length ? folders : {},
  );

export function openTickets(scan, criteria) {
  const root = ticket('scan', '读取资料', '本地盘点', [], '只读输入快照', '核对每份文件的大小与指纹', {
    ...folders,
    depth: 0,
  });
  const parts = dataTickets(scan.entries);
  const join = ticket(
    'join',
    '核对资料来源',
    '资料核对',
    ['scan', ...parts.map((t) => t.id)],
    '来源、对应关系与异常',
    '核对文件与记录数量',
    folders,
  );
  return [root, ...expandTickets([root], [...parts, join, ...(criteria ? [] : [planTicket()])], 'scan')];
}

export function scopeTickets(job, dataset) {
  const approval = dataset.issues.some((i) =>
    ['conflict', 'year', 'missing', 'corrupt', 'table', 'caution'].includes(i.kind),
  );
  const requiresHuman = approval && !job.isolate;
  const next = [];
  if (approval)
    next.push(
      requiresHuman
        ? gate('resolve', '核对有疑问的资料', ['join'], '选择来源或暂时隔离')
        : ticket(
            'resolve',
            '隔离待核资料',
            '质量检查',
            ['join'],
            '不展示争议图片与年份，保留待核清单',
            '核对用户选择的隔离方式',
          ),
    );
  const sourceDeps = ['join', ...(approval ? ['resolve'] : [])];
  const deps = job.criteria ? sourceDeps : [...sourceDeps, 'plan'];
  next.push(
    ticket(
      'curate',
      '锁定本轮资料范围',
      '资料核对',
      deps,
      '经确认的记录、出处与配图',
      '重算归属与总数，排除未确认的冲突',
      folders,
    ),
  );
  if (job.criteria) {
    next.push(
      ticket(
        'criteria',
        '检查验收条件',
        '独立验收',
        ['join', 'curate'],
        '用户指定的 ' + Object.keys(job.criteria).length + ' 项验收条件及实测值',
        '在发出模型请求前核对，成品和交付时执行同一组检查',
        { rule: '已指定验收条件，先确认现有资料是否足够' },
      ),
      planTicket(['curate', 'criteria']),
    );
  }
  return expandTickets(job.tasks, next, 'join');
}

export function enrichTickets(job) {
  const deps = job.criteria ? ['curate', 'plan'] : ['curate'];
  const analytics = [];
  if (job.route.analyses.includes('links')) {
    analytics.push(
      ticket(
        'links',
        '提取原文线索',
        '文本分析',
        deps,
        '人名、地点或主题与原文的对应表',
        '只保留可定位到记录原文字段的线索',
      ),
    );
  }
  if (job.route.analyses.includes('numbers')) {
    analytics.push(
      ticket('numbers', '核算表格指标', '数据分析', deps, '各组计数及数值分布', '剔除标识码与空值，再按明细对账'),
    );
  }
  if (job.route.analyses.includes('timeline')) {
    analytics.push(
      ticket(
        'timeline',
        '核对按年分布',
        '编年分析',
        deps,
        '按年分组的记录编号',
        '去除待核年份，核对各组与全表计数',
      ),
    );
  }
  const analysisIds = analytics.map((t) => t.id);
  const next = [...analytics];
  next.push(
    task(
      'research',
      '研究员',
      [...deps, ...analysisIds],
      '代表记录与可核查的出处',
      '仅接受有效记录，核对引用原文',
    ),
  );
  next.push(
    task('design', '视觉设计', deps, '展示布局与配色方案', '验证布局、主题及图片引用', { kind: 'explore' }),
  );
  next.push(task('editor', '编辑', [...deps, 'design', 'research'], '可执行的展示配置', '仅导入允许的展示字段'));
  const variants = job.explore ? ['a', 'b'] : ['a'];
  for (const key of variants) {
    next.push(
      ticket(
        'build_' + key,
        job.explore ? '制作方案 ' + key.toUpperCase() : '制作作品',
        '作品制作',
        [...deps, 'editor', ...analysisIds],
        '独立目录中的可交互作品',
        '核对数据来源与文件摘要，探索方案需浏览器预览',
        { kind: job.explore ? 'explore' : 'fixed', permission: '输入只读，只写本方案的独立目录' },
      ),
    );
  }
  next.push(
    ticket(
      'compose',
      '汇总候选作品',
      '版本核对',
      [...deps, ...variants.map((k) => 'build_' + k)],
      '候选版本与对应凭据',
      '核对输入版本和方案编号',
      folders,
    ),
  );
  return expandTickets(job.tasks, next, job.criteria ? 'plan' : 'curate');
}

export function finalTickets(job) {
  const tasks = [];
  if (job.explore) tasks.push(gate('choice', '选择保留的设计', ['compose'], '选定两个独立版本之一'));
  const deps = job.explore ? ['compose', 'choice'] : ['compose'];
  tasks.push(
    ticket('verify', '实际操作与核验', '独立验收', deps, '浏览器回执和截图', '图片解码、筛选、详情与来源对照'),
  );
  tasks.push(task('review', '评阅员', ['compose', 'verify'], '质量判断与剩余问题', '验收失败无法放行'));
  tasks.push(
    ticket(
      'publish',
      '打包与解包复验',
      '交付检查',
      ['compose', 'review'],
      '可下载的离线包',
      '重新读取原始资料、解包核对与冷启动验证',
    ),
  );
  return expandTickets(job.tasks, tasks, 'compose', { maxDepth: 4 });
}

export function taskById(job, id) {
  const t = job.tasks.find((t) => t.id === id);
  if (!t) throw Error('找不到本轮任务。');
  return t;
}
export function sealedInput(job, t) {
  const inputs = t.deps.map((id) => [id, taskById(job, id).evidence?.digest]);
  return hashJson({
    source: job.source,
    request: job.request,
    inputs,
    contract: [t.id, t.kind, t.owner, t.writes, t.expected, t.verifier, t.permission, t.rollback, t.files ?? []],
    note: t.note ?? '',
    ...(t.override ? { override: t.override } : {}),
    runner: t.binding ?? 'local',
    ...(job.criteria ? { criteria: job.criteria } : {}),
    options: [job.format, job.explore, job.isolate, job.mappings ?? []],
  });
}

export function labelRun(root, scan) {
  const briefs = scan.entries.filter((f) => f.kind === 'text' && /(?:^|\/)readme\.md$/iu.test(f.path));
  const segments = briefs[0]?.path.split('/') ?? [];
  return segments.at(-2) || path.basename(root);
}
