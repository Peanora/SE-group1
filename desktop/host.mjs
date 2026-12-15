import { startServer } from '../server.mjs';
import { consult, contextFor, nextAction, retryImpact } from './supervisor.mjs';
import { createJournal } from './journal.mjs';
import path from 'node:path';

import { createRegistry } from './cli/catalog.mjs';
import { createSessions } from './cli/sessions.mjs';

let app;
const active = new Map();
const send = (data) => {
  if (process.connected) process.send(data);
};

const registry = createRegistry();
const sessions = createSessions(registry, (terminal) => send({ terminal }));
function terminalRequest(p) {
  if (p.op === 'running') return sessions.running();
  if (p.op === 'list') return { agents: registry.view(), sessions: sessions.list(p.owner) };
  if (p.op === 'refresh') return registry.refresh();
  if (p.op === 'inherit') return sessions.inherit(p.owner);
  if (p.op === 'open') return sessions.open(p);
  return sessions.access(p.owner, p.id, p.op, p);
}
async function handle(input, seq) {
  const { projectId, runId, op } = input;
  const project = app.store.get(projectId);
  const run = runId ? app.store.getRun(projectId, runId).run : null;
  const journal = createHistory();
  const redact = (value) => app.mcpStore.redact(app.agentSettings.redact(value));
  if (op === 'history') return journal.list(projectId);
  if (op === 'cancel') {
    active.get(projectId)?.abort();
    return;
  }
  if (op === 'impact' && run) return retryImpact(run, input.target);
  if (op === 'route') return chooseAction(project, run);
  const text = messageText(input.text);
  if (op === 'note')
    return journal.append(projectId, { role: input.system ? 'event' : 'user', text: redact(text), runId });
  if (op !== 'ask' || input.confirmed !== true) throw Error('未授权的操作');
  return ask({ projectId, runId, project, run, text, journal, redact, seq });
}
async function chooseAction(project, run) {
  if (!run) return nextAction(null);
  const state = run.automaticDelivery ? await app.agenticDelivery.status(project, run) : run;
  return nextAction(state);
}
function messageText(input) {
  const value = String(input ?? '').trim();
  if (!value || value.length > 16000) throw Error('请填写 1 到 16000 字');
  return value;
}
async function ask({ projectId, runId, project, run, text, journal, redact, seq }) {
  if (active.has(projectId)) throw Error('主管仍在回复');
  const abort = new AbortController();
  active.set(projectId, abort);
  try {
    const config = app.agentSettings.resolve('spec');
    const history = (await journal.list(projectId)).filter((message) => !message.runId || message.runId === runId);
    await journal.append(projectId, { role: 'user', text: redact(text), runId });
    const result = await consult({
      confirmed: true,
      config,
      history,
      text: redact(text),
      context: redact(contextFor(project, run)),
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(180000)]),
      onChunk: (delta) => send({ seq, delta: redact(delta) }),
    });
    return await journal.append(projectId, {
      role: 'assistant',
      text: redact(result.text),
      usage: result.usage,
      model: config.model,
      runId,
    });
  } catch (err) {
    const reason = abort.signal.aborted
      ? '已取消主管回复'
      : '主管未完成回复，请检查模型设置。' + redact(err.message);
    await journal.append(projectId, { role: 'event', text: reason, runId });
    throw Error(reason);
  } finally {
    active.delete(projectId);
  }
}
let journal;
function createHistory() {
  return (journal ??= createJournal(path.join(app.store.directory, 'desktop-chats')));
}

let closing = false;
async function stop() {
  if (closing) return;
  closing = true;
  sessions.shutdown();
  for (const abort of active.values()) abort.abort();
  if (app) {
    app.server.closeAllConnections();
    await app.close();
  }
  process.exit(0);
}
process.on('disconnect', stop);
process.on('message', async (message) => {
  const { seq, input } = message;
  try {
    if (message.stop) return await stop();
    if (message.start && !app) {
      await registry.refresh();
      app = await startServer({
        desktopCli: registry,
        host: '127.0.0.1',
        port: 0,
        teamEnabled: false,
        loadEnv: false,
        dataDir: message.start.dataDir,
        desktopToken: message.start.token,
      });
      return send({ seq, result: app.url });
    }
    if (message.cli) return send({ seq, result: await terminalRequest(message.cli) });
    send({ seq, result: await handle(input, seq) });
  } catch (error) {
    send({ seq, error: error.message });
  }
});
