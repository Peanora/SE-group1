import { missingHttpStateDependencies } from './verification-http-state-dependencies.mjs';
import { missingHttpSettingsDependencies } from './verification-http-settings-dependencies.mjs';
import { compileHttpDomProofs } from './verification-http-dom-proof.mjs';

function firstBrowserFailures(report) {
  return ['DESKTOP', 'MOBILE'].flatMap(view => {
    const check = report?.checks?.find(item => item.id?.startsWith(`BROWSER-${view}-`) && item.passed === false
      && typeof item.actual === 'string' && item.actual.startsWith('{'));
    if (!check) return [];
    try { return [{ view, check, observation: JSON.parse(check.actual) }]; }
    catch { return []; }
  });
}

export function currentGraphFailureRecord(graph) {
  return graph.tasks?.findLast(task => task.status === 'failed' && task.record?.status === 'failed')?.record ?? graph;
}

export function currentReviewBlocker(version) {
  const gate = version?.acceptance, review = gate?.review;
  if (review?.status !== 'completed' || review.openBlockingIssues === 0
    || (review.binding?.candidateCommit && review.binding.candidateCommit !== version.commit)) return undefined;
  return gate.issues?.find(item => item.severity === 'blocking' && item.status === 'open');
}

// Only give the overview the small numeric observations. The original check
// remains the source of detail for user content, credentials and other text.
export function numericBrowserText(value) {
  return typeof value === 'string' && /^[+-]?\d{1,13}(?:[.,]\d{1,6})?%?$/u.test(value) ? value : null;
}

const statusIs = (request, status) => request?.assertions?.some(rule => rule.op === 'status' && rule.value === status
  || rule.op === 'statusIn' && Array.isArray(rule.value) && rule.value.includes(status));
const appPath = value => typeof value === 'string' && /^\/[A-Za-z0-9/_-]*(?:\.[A-Za-z0-9_-]+)?$/u.test(value) ? value : null;

export function findMissingBrowserLogin({ definition, browserReport, files } = {}) {
  const failures = firstBrowserFailures(browserReport);
  if (!failures.length) return null;
  const { view, check, observation } = failures[0];
  const steps = definition?.browser?.steps;
  if (!Array.isArray(steps) || failures.some(item => item.check.id.slice(item.view.length + 9) !== check.id.slice(view.length + 9))) return null;
  const index = steps.findIndex(step => check.id === `BROWSER-${view}-${step.id}`);
  const step = steps[index], page = appPath(step?.path);
  if (step?.op !== 'goto' || !page || observation.operation !== 'goto' || observation.observed?.status !== 200
    || !observation.guardFailures?.console_error) return null;
  if (steps.slice(0, index).some(prior => prior.session === step.session)) return null;

  const requests = (definition.steps ?? []).flatMap(item => item.type === 'request' ? [item.request] : []);
  if (!requests.some(request => request.path === '/api/auth/login' && request.method === 'POST' && request.session === step.session
    && (statusIs(request, 200) || statusIs(request, 201)))
    || !requests.some(request => request.path === '/api/auth/me' && request.method === 'GET' && !request.session && statusIs(request, 401))) return null;
  const before = steps.slice(0, index);
  const login = before.find(prior => prior.op === 'goto' && appPath(prior.path) && /^\/login(?:\.html)?$/u.test(prior.path));
  if (!login || !before.some(prior => prior.session === login.session && prior.op === 'fill' && /password/u.test(prior.testId))
    || !before.some(prior => prior.session === login.session && prior.op === 'click' && /login/u.test(prior.testId))) return null;
  if (files !== undefined) {
    const script = files.find(file => file.path === `public${page.replace(/\.html$/u, '')}.js`);
    const api = files.find(file => file.path === 'public/api.js');
    if (!script || !api?.content.includes('/api/auth/me') || !script.content.includes(login.path)
      || !/await\s+(?:window\.)?api\.me\(/u.test(script.content)) return null;
  }
  return { code: 'browser_login_missing', path: page, session: step.session, checkId: step.id };
}

export function plannedFailureHelp({ record, definition, engineeringContract, taskId } = {}) {
  if (!record || !['failed', 'stopped', 'timed_out', 'reconciliation_required'].includes(record.status)) return undefined;
  const version = record.versions?.at(-1), gate = version?.acceptance;
  const login = record.status === 'failed' && findMissingBrowserLogin({ definition, browserReport: gate?.browser });
  if (login) {
    const title = engineeringContract?.views?.find(view => view.path === login.path)?.title?.trim().slice(0, 80) || login.path;
    return { title: '验收清单漏了登录步骤', detail: `浏览器用测试账号 ${login.session} 打开「${title}」前，清单没有安排该账号登录。这一步失败后，后续页面检查没有跑完。`,
      nextStep: '点击「准备清单修订」，核对新方案和清单后再继续开发。原需求和执行记录都会保留。', action: 'review_checklist' };
  }
  if (record.status === 'failed' && definition?.taskScopes && engineeringContract) {
    const checks = gate?.test?.checks ?? version?.selfCheck?.checks ?? [];
    const dependencies = [...missingHttpStateDependencies(definition.steps, engineeringContract),
      ...missingHttpSettingsDependencies(definition.steps, engineeringContract)];
    const dependency = dependencies.find(issue =>
      checks.some(check => check.id === issue.assertionId && check.passed === false && check.actual === '响应未满足固定断言')
      && !checks.some(check => check.id === issue.writerAssertionId));
    if (dependency) return { title: '验收清单缺少写入前置',
      detail: `${dependency.readerId} 读取重启后的状态，但当前任务清单没有执行 ${dependency.missingDependencyIds.join('、')} 的已批准写入。`,
      checkId: dependency.assertionId, code: 'http_state_dependency_missing',
      nextStep: '点击「准备清单修订」，补上原写入的依赖后重新确认计划及清单。', action: 'review_checklist' };
    const domProof = compileHttpDomProofs(definition, engineeringContract).corrections.find(proof =>
      checks.some(check => check.id === proof.assertionId && check.passed === false && check.actual === '响应未满足固定断言'));
    if (domProof) return { title: '动态页面结果需要浏览器验证',
      detail: `${domProof.stepId} 在初始 HTTP 响应查找 ${domProof.testId}。浏览器步骤 ${domProof.browserStepId} 已检查渲染后的实际结果。`,
      checkId: domProof.assertionId, code: 'http_dom_proof_mismatch',
      nextStep: '点击「准备清单修订」，使用渲染后的浏览器证据重新确认并验收。', action: 'review_checklist' };
  }
  const lastCall = record.modelCalls?.at(-1);
  const transport = lastCall?.role === 'coding' && lastCall.dispatched === true && lastCall.transportFailure;
  const httpStatus = transport?.httpStatus;
  const transportDetail = transport?.code === 'model_http_error' && Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599
    ? `编码模型服务返回 HTTP ${httpStatus}。`
    : ({
        model_http_error: '编码模型服务返回 HTTP 错误。',
        model_response_invalid: '编码模型服务的响应格式无效。',
        model_response_too_large: '编码模型的响应超过平台可读取的大小。',
        model_connection_error: '编码模型的连接或响应读取中断。',
      })[transport?.code];
  if (record.status === 'reconciliation_required') return { title: '上一次执行的状态仍待核对', detail: transportDetail
    ? `${transportDetail}该请求的回执和用量仍待核对。` : '系统还没有确认上次任务已经停止。',
    nextStep: '查看执行记录，核对状态后再继续。', action: 'inspect' };
  if (record.status === 'stopped') return { title: '这次开发已停止', detail: '已生成的代码和运行记录已保留。',
    nextStep: '可以继续修复或重新开始开发。', action: 'retry' };
  if (record.status === 'timed_out') return { title: '这次开发超过了时限', detail: '系统保留了最后一版代码和已经得到的检查结果。',
    nextStep: '可以在已有代码上再运行一轮。', action: 'retry' };
  if (record.errorCode === 'review_continuation_conflict') return { title: '原审查候选无法直接续接',
    detail: `任务 ${taskId ?? record.taskId ?? '当前任务'} 的原审查候选与本轮基础或回执不一致。该任务尚未发起模型调用。`,
    nextStep: '查看原审查和当前任务的源码归属，核对冲突后再续接。', action: 'inspect' };
  if (lastCall?.role === 'coding' && lastCall.requestState === 'completed' && lastCall.dispatched === true
    && lastCall.receiptConfirmed === false && (transportDetail || !version && record.errorCode === 'execution_failed')) {
    return { title: '编码未生成新候选',
      detail: transportDetail ? `${transportDetail}本次请求没有可用的编码回执。` : '编码请求已结束，未保存可用回执。',
      nextStep: '根据当前进度核对本次模型请求后继续。', action: 'inspect' };
  }
  if (record.errorCode === 'rework_no_progress') {
    const blocker = currentReviewBlocker(version);
    if (gate?.review?.status === 'completed' && blocker) return {
      title: '自动返工后仍有相同审查阻塞',
      detail: `独立审查仍指出 ${blocker.file} 第 ${blocker.line} 行的问题。${String(blocker.message ?? '').slice(0, 160)}`,
      nextStep: '查看原审查意见和两次候选的修订记录。', action: 'inspect',
    };
    const first = firstBrowserFailures(gate?.browser)[0];
    const observation = first?.observation;
    const missingItem = observation?.operation === 'containsItem' && observation.currentGuardSatisfied === true
      && observation.observed?.targetCount === 1 && observation.observed.targetVisible === true && observation.observed.itemCount === 0
      && /^[A-Za-z0-9_-]{1,150}$/u.test(first.check.id);
    return { title: '自动返工后仍卡在同一步',
      detail: missingItem ? `浏览器检查 ${first.check.id} 找到了目标列表，但没有找到预期条目。两轮候选都卡在这一步。`
        : '新代码跑出的检查结果和上一轮相同。系统保留了失败的位置和两轮结果。',
      ...(missingItem ? { checkId: first.check.id } : {}),
      nextStep: '打开检查结果查看预期和实测，再决定是否继续修复。', action: 'inspect' };
  }
  if (record.errorCode === 'integration_mixed_rework_required') return { title: '集成审查需要分任务返工',
    detail: '审查同时发现上游共享源码和集成产物的问题。平台已保存实际修改位置和原审查回执。',
    nextStep: '查看对应的上游任务和集成审查结果。', action: 'inspect' };
  if (record.errorCode === 'unchanged_candidate') return { title: '返工没有产生代码改动', detail: '系统保留了上次的失败结果。',
    nextStep: '查看上次失败的检查，再决定是否继续修复。', action: 'inspect' };
  if (record.failureClassification?.route === 'tooling_block') return { title: '验收工具缺少必需能力',
    detail: `检查需要 ${record.failureClassification.operation}。`, nextStep: '补齐验收工具后复验现有候选。', action: 'inspect' };
  if (record.failureClassification?.route === 'retry_verification') {
    const labels = { test_environment_unavailable: '项目测试环境不可用', test_report_missing: '项目测试未返回有效报告',
      test_process_unconfirmed: '项目测试进程停止尚未确认', test_snapshot_changed: '测试快照发生变化',
      test_cancelled_or_timed_out: '项目测试取消或超时' };
    const diagnostics = Array.isArray(record.failureClassification.diagnosticCodes)
      ? [...new Set(record.failureClassification.diagnosticCodes.map(code => typeof code === 'string' && Object.hasOwn(labels, code) ? labels[code] : null).filter(Boolean))] : [];
    return { title: '验收运行未取得完整结论',
      detail: `${diagnostics.length ? diagnostics.join('；') + '。' : ''}已保留当前候选和验收运行记录。`,
      nextStep: record.failureClassification.requiresSettlement ? '先核对原进程是否停止，状态确认前不会重新派发。'
        : '修复验收环境后复验同一候选，当前记录不作为代码缺陷返工依据。', action: 'inspect' };
  }
  const blocking = currentReviewBlocker(version);
  if (blocking) return { title: '代码审查还有待修复的问题', detail: String(blocking.message ?? '检查到一个尚未解决的阻塞项。').slice(0, 280),
    nextStep: '继续修复时，系统会把这条问题交给开发流程，再检查新代码。', action: 'retry' };
  const first = firstBrowserFailures(gate?.browser)[0];
  if (first) {
    const page = appPath(first.observation.operation === 'goto' ? first.observation.expected : null);
    const title = engineeringContract?.views?.find(view => view.path === page)?.title || page;
    const position = definition?.browser?.steps?.findIndex(step => first.check.id === `BROWSER-${first.view}-${step.id}`) ?? -1;
    const operation = ({ fill: '填写内容', click: '点击按钮', visible: '检查内容是否显示', text: '核对页面文字', value: '核对输入值', count: '核对条数', createWithDelayedLoad: '在首次加载时提交内容' })[first.observation.operation];
    const detail = title ? `浏览器打开「${title}」时遇到页面错误，后续操作未完成。` : position >= 0 && operation
      ? `页面测试第 ${position + 1} 步「${operation}」未按预期完成。` : '浏览器未能完成验收清单里的一个页面操作。';
    const checkId = /^[A-Za-z0-9_-]{1,150}$/u.test(first.check.id) ? first.check.id : null;
    const expected = numericBrowserText(first.observation.expected), actual = numericBrowserText(first.observation.observed?.text);
    const mismatch = first.observation.operation === 'text' && expected !== null && actual !== null && expected !== actual
      ? `预期「${expected}」，实测「${actual}」。` : '';
    return { title: '有一步页面操作没通过', detail: `${taskId ? `任务 ${taskId}。 ` : ''}${detail}${checkId ? `检查 ${checkId}。` : ''}${mismatch}`,
      ...(checkId ? { checkId } : {}),
      nextStep: '可以查看失败步骤，或让系统按这份检查记录继续修复。', action: 'retry' };
  }
  const failedInterface = (gate?.test?.checks ?? version?.selfCheck?.checks)?.find(check => check.passed === false && !check.actual?.includes?.('未执行'));
  if (failedInterface) return { title: '有一项功能检查没通过', detail: `首先失败的是「${String(failedInterface.name ?? failedInterface.id).slice(0, 120)}」。`,
    nextStep: '打开检查结果看实际反馈，或按这份反馈继续修复。', action: 'retry' };
  return { title: '这次开发未完成', detail: '系统未获得可以交付的检查结果。', nextStep: '查看本次执行记录再继续。', action: 'inspect' };
}
