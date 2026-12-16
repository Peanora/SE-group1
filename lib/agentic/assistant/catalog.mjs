import { isolatedProgram, programCommands } from '../../runtime/isolated-program.mjs';
import { describeTools } from './extensions.mjs';

export const toolNames = {
  discover: '发现工具',
  route: '编排任务',
  workflow: '核对研发记录',
  verdict: '复核结论',
  ask: '等待补充',
  list: '浏览目录',
  read: '读取文件',
  search: '搜索原文',
  hash: '核对文件',
  compute: '执行计算',
  run: '运行程序',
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

function leadActions(ctx, turn, names) {
  names.push('browser', 'develop');
  if (turn.contribute) names.push('candidate', 'adopt');
  if (turn.external) names.push('connections', 'mcp');
  if (ctx.root && ctx.workroom) names.push('publication');
}

function basicTools({ turn, skills, root }) {
  const names = ['discover', 'list', 'read', 'hash', 'check'];
  if (root) names.push('search');
  if (skills?.length) names.push('skill');
  if (turn.execute) names.push('run');
  if (turn.compute) names.push('compute');
  return names;
}

export function available(ctx, agent) {
  const { turn } = ctx;
  const lead = !agent.depth;
  const write = !turn.readOnly && (lead || agent.outputs?.length);
  const names = basicTools(ctx);
  if (ctx.workflowReport) names.push('workflow');
  if (agent.role === 'review' && agent.contract?.verdictRequired) names.push('verdict');
  if (write) names.push('write', 'replace', 'copyImage');
  if (lead) names.push('ask', 'route');
  if (turn.workers && agent.depth < 2) names.push('delegate');
  if (lead && write) leadActions(ctx, turn, names);
  return names;
}

export async function runtimeInfo(ctx) {
  if (!ctx.turn.execute) return { commands: [], reason: '本轮未授权运行程序' };
  const cache = (ctx.probes ??= {});
  cache.programs ??= isolatedProgram({ command: 'discover', signal: ctx.signal, sandbox: ctx.sandbox }).then(
    ({ node, python, packages, isolation }) => ({
      commands: programCommands.filter((name) => node && (python || !name.startsWith('python'))),
      node,
      python,
      packages,
      isolation,
    }),
    (e) => {
      if (e.reconciliationRequired || ctx.signal.aborted) throw e;
      return { commands: [], reason: ctx.redact(e.message).slice(0, 250) };
    },
  );
  return cache.programs;
}

export function candidates(ctx, parent) {
  const { turn } = ctx;
  if (!turn.workers || parent.depth >= 2) return [];
  return ['spec', 'planning', 'review']
    .filter((role) => turn.bindings[role])
    .map((role) => {
      const { model, executor } = turn.bindings[role];
      const canWrite = role !== 'review' && turn.contribute && !parent.depth && !turn.readOnly;
      const tools = available(ctx, {
        role,
        contract: { verdictRequired: role === 'review' },
        depth: parent.depth + 1,
        outputs: canWrite ? ['candidate'] : [],
      });
      return { role, executor, model, tools, canWrite };
    });
}

export async function discover(ctx, a, agent) {
  const runtime = await runtimeInfo(ctx);
  const query = String(a.query ?? '')
    .toLowerCase()
    .trim();
  const match = (value) => !query || value.toLowerCase().includes(query);
  const tools = available(ctx, agent)
    .filter((name) => name !== 'run' || runtime.commands.length)
    .filter((name) => match(name + ' ' + toolNames[name]));
  return {
    runtime,
    tools: tools.map((name) => ({ name, title: toolNames[name] })),
    workers: candidates(ctx, agent),
    skills: ctx.skills.filter(match).slice(0, 20),
    external:
      tools.includes('mcp') || (!agent.depth && ctx.turn.external)
        ? describeTools(ctx, query).map(({ serverId, name }) => ({ serverId, name }))
        : [],
    budget: Math.min(agent.max - agent.used, ctx.turn.limit - ctx.turn.calls.length),
  };
}

function score(slot, needs, attempted) {
  let value = 0;
  if (needs.has('review')) value += slot.role === 'review' ? 20 : 0;
  else if (needs.has('run') || needs.has('compute') || needs.has('write'))
    value += slot.role === 'planning' ? 5 : 0;
  else value += slot.role === 'spec' ? 5 : 0;
  if (needs.has('run') && slot.executor === 'native') value += 7;
  if (attempted.some((a) => a.role === slot.role)) value -= 50;
  if (attempted.some((a) => a.executor === slot.executor)) value -= 12;
  return value;
}

// Explicit user model bindings are an allow-list, never a suggestion. An automatic
// route can change roles inside that list but cannot add a provider or permission.
export async function chooseWorker(ctx, parent, task, attempted = []) {
  const needs = new Set(task.needs ?? []);
  if (task.outputs?.length) needs.add('write');
  if (needs.has('python') || needs.has('node') || needs.has('run')) {
    needs.add('run');
    const runtime = await runtimeInfo(ctx);
    if (!runtime.commands.length) throw Error(runtime.reason || '运行环境不可用。');
    for (const lang of ['python', 'node'])
      if (needs.has(lang) && !runtime[lang]) throw Error('缺少 ' + lang + ' 环境。');
    needs.delete('python');
    needs.delete('node');
  }
  const eligible = candidates(ctx, parent).filter(
    (slot) =>
      (!task.role || task.role === 'auto' || slot.role === task.role) &&
      (!task.executor || task.executor === slot.executor) &&
      (!needs.has('review') || slot.role === 'review') &&
      (!needs.has('write') || task.outputs?.length) &&
      [...needs].every((n) => n === 'review' || slot.tools.includes(n)),
  );
  if (!eligible.length) throw Error('没有符合权限和能力的协作者。请检查分工、输出、可用工具与授权。');
  const best = eligible.sort((a, b) => score(b, needs, attempted) - score(a, needs, attempted))[0];
  return { role: best.role, executor: best.executor, model: best.model, needs: [...needs] };
}
