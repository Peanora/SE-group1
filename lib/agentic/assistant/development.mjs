import { directDeliveryNote } from './delivery-note.mjs';
import { randomUUID } from 'node:crypto';
import { hashJson } from '../workspace/library.mjs';
import { addStep, now } from './ledger.mjs';
import { latestRoutes } from './routing-plan.mjs';
import { finish } from './router.mjs';
import { verifyInputs } from './tools.mjs';
import { inventoryView } from './files.mjs';
import { normalizeStagePolicy } from '../../core/stage-policy.mjs';
import { approvedEngineeringNodes, projectEngineeringNode, invalidateDependents, releasePath } from './workflow-index.mjs';

const conflict = (message) => Object.assign(Error(message), { status: 409 });
const mismatch = () => conflict('开发方案、运行或需求版本不匹配，请重新核对。');
const revoked = '正式研发验收已变化或未通过，请先核对原运行。';

function checkPlan(turn, ledger) {
  const { workflow, proposal } = turn;
  const row = latestRoutes(turn).get(workflow?.nodeId);
  const node = turn.queue?.find((n) => n.id === row?.id);
  if (
    !row ||
    row.kind !== 'development' ||
    !proposal ||
    !node ||
    workflow.proposalHash !== hashJson({ request: proposal.request, template: proposal.template }) ||
    row.contract !== hashJson(node)
  )
    throw mismatch();
  const files = ledger.latest([turn]);
  for (const { path, hash } of workflow.sources) {
    const file = files.get(path);
    if (!file || file.item.hash !== hash) throw mismatch();
    ledger.read(turn, file.item);
  }
  return row;
}

function sameSource(a, b) {
  return a.revision === b.revision && a.generation === b.generation;
}

function independentSelection(options) {
  const list = options.independentIds;
  if (list == null) return null;
  if (!options.continueIndependent || !Array.isArray(list) || !list.length || list.length > 12
    || list.some(id => typeof id !== 'string' || !id) || new Set(list).size !== list.length) throw mismatch();
  return [...list].sort();
}

function launchChoices(options) {
  const { modelSelection, requirePrdApproval, targetRepoPath, sourceCommit, stagePolicy, continueIndependent } = options;
  // The ledger only needs a digest. Do not expose local paths or service settings to the model.
  const settings = normalizeStagePolicy(stagePolicy);
  const selected = independentSelection(options);
  return hashJson([modelSelection, requirePrdApproval, targetRepoPath, sourceCommit,
    ...(settings || continueIndependent ? [settings, continueIndependent === true] : []), ...(selected ? [selected] : [])]);
}

function sameRequest(ticket, options) {
  return (
    options.mode === ticket.mode &&
    (options.versionId || '') === ticket.versionId &&
    options.template === ticket.template &&
    sameSource(ticket, options)
  );
}

function preexistingReport(turn, report) {
  // A pre-existing successful run is context, not a receipt for a new request.
  if (!turn.runId) return false;
  const proposed = Date.parse(latestRoutes(turn).get(turn.workflow.nodeId).started);
  if (report.id === turn.runId) return Date.parse(report.updated) >= proposed;
  return report.parent === turn.runId && Date.parse(report.created) >= proposed;
}

function validApprovalLink(turn, ticket, link) {
  if (!link || link.ticket !== ticket.id || link.turnId !== turn.id || link.proposalHash !== turn.workflow.proposalHash) return false;
  if (ticket.nodeId && ticket.nodeId !== link.nodeId) return false;
  return !link.nodeId || link.nodeId === turn.workflow.nodeId;
}

function permitted(turn, report) {
  if (!report || report.owner !== turn.owner || !report.id) return false;
  const { ticket } = turn.workflow;
  if (!ticket) return preexistingReport(turn, report);
  if (!validApprovalLink(turn, ticket, report.link)) return false;
  if (ticket.mode === 'brownfield')
    return report.mode === ticket.mode && (report.versionId || '') === ticket.versionId;
  return sameRequest(ticket, report);
}

function publicReport(raw) {
  const report = { ...raw };
  delete report.link;
  if (
    report.verified &&
    (!report.evidence || !(report.mode === 'brownfield' ? report.commit : report.archive))
  ) {
    report.verified = false;
    report.message = '缺少正式验收凭据或交付版本。';
  }
  return report;
}
function checkedReport(turn, runId, raw) {
  if (!permitted(turn, raw) || raw.id !== runId) throw mismatch();
  return publicReport(raw);
}

// Read-only projection. Keep the signed historical result intact so a restored
// archive can be checked against the exact original evidence, never rebound.
function prepareTicket(source, a) {
  if (!source.revision || !sameSource(source, a)) throw mismatch();
  const { mode, versionId = '' } = a;
  if (!['greenfield', 'brownfield'].includes(mode) || typeof versionId !== 'string') throw mismatch();
  const template = versionId || mode === 'brownfield' ? 'standard' : a.template;
  if (!['standard', 'fast'].includes(template)) throw mismatch();
  const adaptive = a.adaptive === true && mode === 'greenfield' && !versionId && template === 'standard';
  return { id: randomUUID(), ...source, mode, template, versionId, choices: launchChoices(a), adaptive,
    ...(a.continueIndependent === true ? { continueIndependent: true } : {}) };
}

function linkedId(turn, a, development) {
  const { workflow, proposal } = turn;
  if (proposal.runId) {
    if (a.runId && a.runId !== proposal.runId) throw mismatch();
    return proposal.runId;
  }
  if (turn.status !== 'approval') throw mismatch();
  if (a.runId) return a.runId;
  if (workflow.ticket) return development.find(turn.owner, workflow.ticket.id);
}

function retainPriorWork(workflow, work) {
  // A full-candidate repair can supersede all the incremental commits.
  // Keep one prior snapshot for inspection, outside current release evidence.
  const prior = workflow.report?.work;
  if (!prior?.passed || (workflow.previousWork?.parallelBatches ?? 0) > (prior.parallelBatches ?? 0)) return;
  if (prior.passed > (work?.passed ?? 0) || (prior.parallelBatches && !work?.parallelBatches))
    workflow.previousWork = prior;
}

function record(turn, row, report) {
  turn.proposal.runId = report.id;
  retainPriorWork(turn.workflow, report.work);
  turn.workflow.report = report;
  row.detail = report.message;
  turn.status = 'handed';
  turn.answer = report.message;
  if (!report.verified) {
    row.status = ['failed', 'stopped', 'completed', 'interrupted', 'interrupted_recoverable'].includes(
      report.status,
    )
      ? 'failed'
      : 'waiting';
    return;
  }
  const label = report.message + ' · ' + (report.archive || report.commit);
  finish(row, true, label, report.evidence);
  addStep(turn, '软件工作流', '交付复验通过', label);
  turn.answer = label;
  turn.ended = now();
  const more = [...latestRoutes(turn).values()].some((r) => r.status !== 'passed');
  if (more || turn.required.length || turn.files.length || turn.attachments.some((f) => f.acceptance)) {
    turn.status = 'ready';
    turn.answer += '。继续前请确认本轮后续工作的用量。';
  }
}

function bindIndependentTasks(turn, a) {
  const selected = independentSelection(a);
  if (selected) {
    const current = latestRoutes(turn);
    for (const id of selected) {
      const node = turn.queue.find(n => n.id === id);
      if (!node || node.kind === 'development' || !['queued', 'blocked'].includes(current.get(id)?.status)
        || !node.after.every(dep => current.get(dep)?.status === 'passed')) throw mismatch();
    }
    turn.workflow.ticket.independentIds = selected;
  }
}

function checkPredecessorReports(workflow, signed) {
  for (const dep of workflow.predecessors ?? []) {
    const prior = signed.get(dep.nodeId);
    if (prior?.evidence !== dep.evidence || prior?.id !== dep.runId ||
      (prior?.archive || prior?.commit) !== dep.version) throw conflict(revoked);
  }
}

function createReportReader(ledger, development, redact) {
  async function verifiedReports(turn) {
    const signed = new Map();
    for (const { workflow } of approvedEngineeringNodes(turn)) {
      try {
        const scoped = projectEngineeringNode(turn, workflow.nodeId);
        const row = checkPlan(scoped, ledger);
        const id = scoped.proposal.runId;
        if (!id || signed.has(workflow.nodeId) || [...signed.values()].some(r => r.id === id)) throw mismatch();
        const report = checkedReport(scoped, id, await development.read(turn.owner, id));
        if (!report.verified || report.evidence !== workflow.report?.evidence || row.status !== 'passed'
          || (report.archive || report.commit) !== (workflow.report.archive || workflow.report.commit)) throw conflict(revoked);
        checkPredecessorReports(workflow, signed);
        signed.set(workflow.nodeId, report);
      } catch (cause) {
        throw Object.assign(cause, { nodeId: workflow.nodeId });
      }
    }
    return signed;
  }

  async function reportFor(turn, nodeId = turn.workflow?.nodeId) {
    const reports = await verifiedReports(turn);
    if (!reports.has(nodeId)) throw conflict(revoked);
    return reports.get(nodeId);
  }

  async function readRelease(turn, nodeId, filePath) {
    const path = releasePath(filePath);
    const report = await reportFor(turn, nodeId);
    if (!report.archive || !development?.releaseFile) throw conflict('该节点没有可读取的正式交付包。');
    const file = await development.releaseFile(turn.owner, report.id, report.archive, path);
    if (file.path !== path || typeof file.content !== 'string' || file.content.includes('\0')
      || Buffer.byteLength(file.content, 'utf8') > 24 * 1024) throw conflict('请使用不超过 24 KiB 的文本交接文件。');
    const current = await reportFor(turn, nodeId);
    if (current.archive !== report.archive || current.evidence !== report.evidence) throw conflict(revoked);
    return { nodeId, path, archive: report.archive, hash: hashJson(file.content), text: redact(file.content),
      message: '已核对正式交付包 · ' + path };
  }
  return { verifiedReports, reportFor, readRelease };
}

async function refreshUnityInventory(development, ctx, inspected, commit) {
  const { turn, root } = ctx;
  const empty = hashJson({ entries: [], skipped: 0, truncated: false });
  const previous = turn.directories;
  if (inspected.techStack === 'unity' && !turn.inputs.length && previous.length &&
      previous.every(dir => dir.prefix === '' && dir.hash === empty) &&
      await development.unityBaseline?.(root, commit)) {
    // Refresh every recorded view, including recursive listings. Persist only
    // with a valid ticket after the normal checks on all remaining inputs.
    turn.directories = [];
    for (const { prefix, deep, limit } of previous) await inventoryView(ctx, prefix, deep, limit);
    turn.workflow.unitySeedCommit = commit;
  }
  if (turn.workflow.unitySeedCommit && (turn.workflow.unitySeedCommit !== commit ||
      !await development.unityBaseline?.(root, commit)))
    throw Object.assign(Error('Unity 初始工程已变化，请按新版本重新执行。'), { drift: true });
}

export function createDevelopment({ ledger, scopeFor, summary, development, redact }) {
  const { verifiedReports, reportFor, readRelease } = createReportReader(ledger, development, redact);
  function inputContext(turn, root) {
    return {
      turn,
      root,
      ledger,
      redact,
      signal: new AbortController().signal,
      prior: turn.priorIds.map((id) => ledger.load(turn.owner, id)),
      async checkScope() {
        if (turn.scope !== (await scopeFor(root))) throw mismatch();
      },
    };
  }
  function pending(owner, id) {
    const turn = ledger.load(owner, id);
    if (!development || turn.status !== 'approval' || !turn.workflow || turn.proposal?.runId)
      throw mismatch();
    const row = checkPlan(turn, ledger);
    const { ticket } = turn.workflow;
    if (row.status !== 'approval' || (ticket && development.find(owner, ticket.id))) throw mismatch();
    return turn;
  }
  async function prepare(root, owner, a) {
    const turn = pending(owner, a.id);
    if (a.nodeId && a.nodeId !== turn.workflow.nodeId) throw mismatch();
    await verifiedReports(turn);
    const ctx = inputContext(turn, root);
    await ctx.checkScope();
    if (a.mode === 'brownfield') {
      if (!root || !a.sourceCommit || !a.targetRepoPath) throw mismatch();
      const inspected = await development.repository(root, a.sourceCommit);
      if (inspected.repoPath !== a.targetRepoPath || inspected.sourceCommit !== a.sourceCommit) throw mismatch();
      await refreshUnityInventory(development, ctx, inspected, a.sourceCommit);
    }
    await verifyInputs(ctx);
    turn.workflow.ticket = prepareTicket(development.source(owner), a);
    if (turn.queue.filter(n => n.kind === 'development').length > 1)
      turn.workflow.ticket.nodeId = turn.workflow.nodeId;
    bindIndependentTasks(turn, a);
    ledger.persist(turn);
    return { turnId: turn.id, ticket: turn.workflow.ticket.id };
  }

  function claim(owner, ref, options) {
    if (typeof ref?.turnId !== 'string') throw mismatch();
    const turn = pending(owner, ref.turnId);
    const { ticket } = turn.workflow;
    if (
      !ticket ||
      ticket.id !== ref.ticket ||
      ticket.choices !== launchChoices(options) ||
      !sameSource(ticket, development.source(owner)) ||
      !sameRequest(ticket, options)
    )
      throw mismatch();
    const node = turn.queue.find(n => n.id === turn.workflow.nodeId);
    return { ticket: ticket.id, turnId: turn.id, proposalHash: turn.workflow.proposalHash,
      ...(turn.queue.filter(n => n.kind === 'development').length > 1 ? { nodeId: turn.workflow.nodeId } : {}),
      ...(ticket.adaptive ? { adaptive: true, approach: node?.approach ?? 'auto' } : {}) };
  }


  async function project(turn, root) {
    const view = summary(turn);
    if (turn.workflow && turn.scope !== (await scopeFor(root))) view.disconnected = true;
    if (!approvedEngineeringNodes(turn).length) return view;
    try {
      const reports = await verifiedReports(turn);
      const report = reports.get(turn.workflow.nodeId);
      if (!report) return view;
      // Old direct turns stored only the receipt label. Refresh that view
      // without rewriting signed history or replacing a custom follow-up.
      const label = report.message + ' · ' + (report.archive || report.commit);
      if (turn.status === 'completed' && turn.answer === label && turn.routes?.length === 1)
        view.answer = directDeliveryNote(report);
      return view;
    } catch (cause) {
      return invalidateDependents(view, cause.nodeId || turn.workflow.nodeId, revoked);
    }
  }

  async function finishDirect(turn, root, verify) {
    try {
      await verify(
        { ...inputContext(turn, root), workflowReport: id => reportFor(turn, id), verifiedReports: () => verifiedReports(turn) },
        { name: '主 Agent', role: 'lead', depth: 0 },
      );
      turn.answer = directDeliveryNote(turn.workflow.report);
      turn.status = 'completed';
    } catch (e) {
      turn.issue = redact(e.message);
      turn.status = 'failed';
      turn.unsafe = !!e.drift;
    }
  }
  async function sync(root, owner, a, verify) {
    const turn = ledger.load(owner, a.id);
    if (!development || !turn.workflow || !turn.proposal) throw mismatch();
    if (turn.workflow.report?.verified) {
      if (a.runId && a.runId !== turn.proposal.runId) throw mismatch();
      return project(turn, root);
    }
    if (turn.scope !== (await scopeFor(root))) return { ...summary(turn), disconnected: true };
    await verifiedReports(turn);
    const row = checkPlan(turn, ledger);
    const id = linkedId(turn, a, development);
    if (!id) return summary(turn);
    const report = checkedReport(turn, id, await development.read(owner, id));
    const old = turn.workflow.report;
    if (old && hashJson(report) === hashJson(old)) return summary(turn);
    record(turn, row, report);
    if (report.verified && turn.status === 'handed') await finishDirect(turn, root, verify);
    ledger.persist(turn);
    return summary(turn);
  }
  async function connect(ctx, independent = false) {
    const { turn } = ctx;
    if (!turn.runId && !turn.readOnly) ctx.workflowVersions = development?.versions?.(turn.owner);
    if (turn.workflow) {
      ctx.verifiedReports = () => verifiedReports(turn);
      ctx.workflowReport = id => reportFor(turn, id);
      ctx.workflowFile = (id, path) => readRelease(turn, id ?? turn.workflow.nodeId, path);
      if (independent) {
        await ctx.verifiedReports();
        ctx.workflowReport = async id => {
          if (id && id !== turn.workflow.nodeId) return reportFor(turn, id);
          const runId = turn.proposal.runId;
          return checkedReport(turn, runId, await development.read(turn.owner, runId));
        };
      }
      else await ctx.workflowReport();
    } else if (development && turn.runId) {
      // A conversation about the selected run may inspect failures and pending
      // approvals. Reading a report grants no permission to continue its DAG.
      ctx.workflowReport = async () => {
        const raw = await development.read(turn.owner, turn.runId);
        if (raw.owner !== turn.owner || raw.id !== turn.runId) throw mismatch();
        return publicReport(raw);
      };
    }
  }
  return { prepare, claim, sync, reportFor, connect, project };
}
