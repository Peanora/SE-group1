import { hashJson } from '../workspace/library.mjs';
import { now } from './ledger.mjs';
import { verify, leadName } from './loop.mjs';
import { describePublication, publicationBusy } from './workflows.mjs';

export function createHandoff({ ledger, workroom, scopeFor, summary, redact }) {
  async function synchronize(root, owner, id) {
    const turn = ledger.load(owner, id);
    if (turn.status !== 'approval' || !turn.publication || !workroom) return summary(turn);
    if (!root || (await scopeFor(root)) !== turn.scope) return { ...summary(turn), disconnected: true };
    const job = await workroom.dispatch(root, { verb: 'status', runId: turn.publication.id });
    const next = describePublication(job);
    if (hashJson(next) === hashJson(turn.publication)) return summary(turn);
    turn.publication = next;
    if (job.status === 'completed') {
      const ctx = {
        root,
        workroom,
        turn,
        ledger,
        signal: new AbortController().signal,
        redact,
        persist: () => ledger.persist(turn),
        prior: turn.priorIds.map((id) => ledger.load(owner, id)),
        async checkScope() {
          if ((await scopeFor(root)) !== turn.scope) throw Error('工作目录已变化。');
        },
      };
      try {
        await verify(ctx, { name: leadName, role: 'lead', depth: 0 });
        turn.answer = '已收到你的选择。离线作品已完成，交付包与预览文件均通过复验。';
        turn.status = 'completed';
        turn.ended = now();
      } catch (e) {
        turn.answer = '';
        turn.status = 'failed';
        turn.unsafe = !!e.drift;
        turn.issue = redact(e.message);
      }
    } else if (job.status === 'stopped') {
      turn.status = 'stopped';
      turn.answer = '资料任务已停止。';
    } else
      turn.answer = publicationBusy(job) ? '正在按你的选择继续制作离线作品。' : '请打开资料面板核对当前进度。';
    ledger.persist(turn);
    return summary(turn);
  }

  async function link(root, owner, a, current) {
    const turn = ledger.load(owner, a.id);
    if (
      current ||
      turn.status !== 'approval' ||
      !turn.proposal ||
      !a.runId ||
      turn.scope !== (await scopeFor(root))
    )
      throw Error('当前方案与软件流程无法关联。');
    turn.proposal.runId = a.runId;
    turn.status = 'handed';
    turn.answer = '已提交到软件流程，请在项目进度中查看实际执行与验收结果。';
    ledger.persist(turn);
    return summary(turn);
  }
  return { link, synchronize };
}
