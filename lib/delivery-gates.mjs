const COMMIT_RE = /^[a-f0-9]{40}$/u;
const HASH_RE = /^[a-f0-9]{64}$/u;
const PLANNED_ARCHIVE_NAME = /^planned-web-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.zip$/u;

export function deliveryColdStartCommand(filename = '') {
  const archive = PLANNED_ARCHIVE_NAME.test(filename) ? filename : 'delivery.zip';
  return `node scripts/verify-planned-delivery.mjs --archive "${archive}" --cold-start`;
}

function escapeHtml(value = '') {
  return String(value).replace(/[&<>"']/gu, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

function summarizeCheckRows(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return { status: 'waiting', passed: 0, failed: 0, total: 0, detail: '尚未运行检查' };
  const passed = rows.filter(row => row?.passed === true).length;
  const failed = rows.filter(row => row?.passed === false).length;
  if (failed > 0) return { status: 'failed', passed, failed, total: rows.length, detail: `${passed} / ${rows.length} 通过（${failed} 项失败）` };
  if (passed === rows.length) return { status: 'passed', passed, failed: 0, total: rows.length, detail: `${passed} / ${rows.length} 全部通过` };
  return { status: 'waiting', passed, failed: 0, total: rows.length, detail: `${passed} / ${rows.length} 待核对` };
}

/**
 * Pure release-gate evaluator: never grants a pass unless every prerequisite
 * revision, independent check, and review closure fact is explicitly satisfied.
 */
export function evaluateDeliveryGates(input = {}) {
  const legacy = Boolean(input.legacy);
  const historical = Boolean(input.historical);
  const specApproved = !legacy && !historical && Boolean(input.specApproved) && HASH_RE.test(input.specRevision || '');
  const planApproved = specApproved && Boolean(input.planApproved) && HASH_RE.test(input.planRevision || '');
  const checklistApproved = planApproved && Boolean(input.hasDefinition);
  const commitValid = checklistApproved && COMMIT_RE.test(input.candidateCommit || '') && !input.writingIntegration;

  const http = commitValid ? summarizeCheckRows(input.httpChecks) : { status: 'blocked', passed: 0, failed: 0, total: 0, detail: '等待源码候选封签' };
  const browser = commitValid ? summarizeCheckRows(input.browserChecks) : { status: 'blocked', passed: 0, failed: 0, total: 0, detail: '等待源码候选封签' };

  const openBlockers = Number.isSafeInteger(input.openBlockers) && input.openBlockers > 0 ? input.openBlockers : 0;
  let reviewGate;
  if (!commitValid) {
    reviewGate = { status: 'blocked', detail: '等待源码候选封签' };
  } else if (openBlockers > 0) {
    reviewGate = { status: 'failed', detail: `存在 ${openBlockers} 项未关闭阻塞意见` };
  } else if (input.reviewStatus === 'completed') {
    reviewGate = { status: 'passed', detail: '同提交审查完成 · 0 阻塞' };
  } else if (input.reviewStatus === 'changes_requested') {
    reviewGate = { status: 'failed', detail: '审查要求修订后再复核' };
  } else {
    reviewGate = { status: 'waiting', detail: input.reviewStatus === 'not_started' ? '等待独立审查启动' : '审查尚未完成' };
  }

  const gates = [
    {
      id: 'spec_plan_approved',
      label: '规格与计划双确认',
      status: legacy || historical ? 'blocked' : planApproved ? 'passed' : 'waiting',
      detail: legacy ? '旧版规划流程不适用' : historical ? '历史需求版本（只读）' : planApproved ? '已确认同一规格与计划版本' : specApproved ? '规格已确认，待确认开发计划' : '待确认设计规格与开发计划',
      targetStage: 'planning',
    },
    {
      id: 'checklist_approved',
      label: '联合验收清单认可',
      status: !planApproved ? 'blocked' : checklistApproved ? 'passed' : 'waiting',
      detail: !planApproved ? '需先完成规格与计划确认' : checklistApproved ? 'HTTP 与 Edge 联合清单已认可' : '待生成并确认验收清单',
      targetStage: 'verification',
    },
    {
      id: 'candidate_sealed',
      label: '候选源码封签提交',
      status: !checklistApproved ? 'blocked' : commitValid ? 'passed' : 'waiting',
      detail: !checklistApproved ? '需先认可验收清单' : commitValid ? `Commit ${input.candidateCommit.slice(0, 10)}` : input.writingIntegration ? '正在集成写入新候选' : '等待编码生成并固定提交',
      targetStage: 'coding',
    },
    {
      id: 'http_verified',
      label: 'HTTP 接口独立实测',
      status: http.status,
      detail: http.detail,
      targetStage: 'testing',
    },
    {
      id: 'browser_verified',
      label: 'Edge 桌面/窄屏实测',
      status: browser.status,
      detail: browser.detail,
      targetStage: 'testing',
    },
    {
      id: 'review_cleared',
      label: '同 Commit 独立审查',
      status: reviewGate.status,
      detail: reviewGate.detail,
      targetStage: 'testing',
    },
  ];

  const passedCount = gates.filter(gate => gate.status === 'passed').length;
  const accepted = Boolean(input.accepted) && passedCount === gates.length;
  return {
    readyForDelivery: accepted,
    allChecksPassed: passedCount === gates.length,
    passedCount,
    totalCount: gates.length,
    gates,
  };
}

export const GATE_LABELS = { passed: '已通过', failed: '未通过', waiting: '待完成', blocked: '未解锁' };

export function renderDeliveryReportMarkdown(snapshot = {}) {
  const projectName = snapshot.projectName || '未命名项目';
  const runId = snapshot.runId || '—';
  const generatedAt = snapshot.generatedAt || new Date().toISOString();
  const evaluation = snapshot.evaluation || evaluateDeliveryGates(snapshot);
  const versions = Array.isArray(snapshot.versions) ? snapshot.versions : [];
  const evidence = Array.isArray(snapshot.evidence) ? snapshot.evidence : [];
  const manifest = snapshot.manifest || null;

  const lines = [
    '# Taskflow 软件交付验收报告',
    '',
    `- **项目名称**：${projectName}`,
    `- **规划运行 ID**：\`${runId}\``,
    `- **导出时间**：${generatedAt}`,
    `- **交付结论**：${evaluation.readyForDelivery ? '已通过全部独立门禁，允许预览与交付源码' : `尚未满足完整交付条件（已通过 ${evaluation.passedCount} / ${evaluation.totalCount} 项门禁）`}`,
    '',
    '## 一、交付门禁核验清单',
    '',
    '| 门禁项 | 状态 | 核验依据 |',
    '| :--- | :--- | :--- |',
    ...evaluation.gates.map(g => `| ${g.label} | ${GATE_LABELS[g.status] || g.status} | ${g.detail} |`),
    '',
    '## 二、不可变版本绑定链',
    '',
    '| 产物 | 状态 | 版本 / 哈希 |',
    '| :--- | :--- | :--- |',
    ...versions.map(v => `| ${v.kind} | ${v.status} | ${v.reference ? `\`${v.reference}\`` : '—'} |`),
    '',
    '## 三、独立验收证据摘要',
    '',
    '| 检查项 | 实测结果 |',
    '| :--- | :--- |',
    ...evidence.map(e => `| ${e.label} | ${e.value} |`),
  ];

  if (manifest) {
    lines.push(
      '',
      '## 四、源码交付包（ZIP）完整性清单',
      '',
      `- **Archive SHA-256**：\`${manifest.archiveHash}\``,
      `- **Source SHA-256**：\`${manifest.sourceHash}\``,
      `- **文件总数**：${manifest.totalFiles}（业务源码 ${manifest.counts.source} / 可信运行时 ${manifest.counts.runtime} / 交付元数据 ${manifest.counts.delivery}）`,
      `- **独立冷启动复验命令**：\`${manifest.verifyCommand}\``,
      '',
      '| 文件路径 | 分类 | 大小 (Bytes) | SHA-256 |',
      '| :--- | :--- | ---: | :--- |',
      ...manifest.files.map(f => `| \`${f.path}\` | ${f.category} | ${f.bytes} | \`${f.sha256.slice(0, 16)}...\` |`),
    );
  }

  lines.push('', '---', '> 本报告由 Taskflow 交付门禁控制台导出，仅反映导出时刻的真实后端核验状态，不替代独立的冷启动复验。', '');
  return lines.join('\n');
}

export function renderDeliveryReportHtml(snapshot = {}) {
  const projectName = escapeHtml(snapshot.projectName || '未命名项目');
  const runId = escapeHtml(snapshot.runId || '—');
  const generatedAt = escapeHtml(snapshot.generatedAt || new Date().toISOString());
  const evaluation = snapshot.evaluation || evaluateDeliveryGates(snapshot);
  const versions = Array.isArray(snapshot.versions) ? snapshot.versions : [];
  const evidence = Array.isArray(snapshot.evidence) ? snapshot.evidence : [];
  const manifest = snapshot.manifest || null;
  const verdict = evaluation.readyForDelivery
    ? '已通过全部独立门禁 · 允许预览与交付源码'
    : `尚未满足完整交付条件（已通过 ${evaluation.passedCount} / ${evaluation.totalCount} 项门禁）`;

  const gateRows = evaluation.gates.map(g => `<tr><td><strong>${escapeHtml(g.label)}</strong></td><td><span class="badge badge-${escapeHtml(g.status)}">${escapeHtml(GATE_LABELS[g.status] || g.status)}</span></td><td>${escapeHtml(g.detail)}</td></tr>`).join('');
  const versionRows = versions.map(v => `<tr><td>${escapeHtml(v.kind)}</td><td>${escapeHtml(v.status)}</td><td><code>${escapeHtml(v.reference || '—')}</code></td></tr>`).join('');
  const evidenceRows = evidence.map(e => `<tr><td>${escapeHtml(e.label)}</td><td>${escapeHtml(e.value)}</td></tr>`).join('');
  const manifestSection = manifest ? `
    <section class="card">
      <h2>四、源码交付包（ZIP）完整性清单</h2>
      <p class="meta">Archive SHA-256: <code>${escapeHtml(manifest.archiveHash)}</code> · Source SHA-256: <code>${escapeHtml(manifest.sourceHash)}</code> · 共 ${manifest.totalFiles} 个文件 (${manifest.totalBytes} Bytes)</p>
      <p class="cmd">独立冷启动复验命令：<code>${escapeHtml(manifest.verifyCommand)}</code></p>
      <table><thead><tr><th>文件路径</th><th>分类</th><th>大小</th><th>SHA-256</th></tr></thead>
      <tbody>${manifest.files.map(f => `<tr><td><code>${escapeHtml(f.path)}</code></td><td>${escapeHtml(f.category)}</td><td>${f.bytes} B</td><td><code>${escapeHtml(f.sha256)}</code></td></tr>`).join('')}</tbody></table>
    </section>` : '';

  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Taskflow 交付验收报告 · ${projectName}</title>
<style>
  body{margin:0;padding:32px 20px;background:#f6f6f8;color:#111318;font:14px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif}
  main{max-width:960px;margin:0 auto}
  .hero{background:#111318;color:#fff;padding:24px 28px;border-radius:14px;margin-bottom:20px}
  .hero h1{margin:0 0 8px;font-size:22px}.hero p{margin:4px 0;color:#cbd5e1;font-size:13px}
  .verdict{display:inline-block;margin-top:10px;padding:4px 12px;border-radius:999px;font-size:12px;font-weight:600;background:${evaluation.readyForDelivery ? '#0d6e59' : '#9a580a'};color:#fff}
  .card{background:#fff;border:1px solid #e5e7ec;border-radius:12px;padding:20px 24px;margin-bottom:16px}
  h2{margin:0 0 12px;font-size:16px;color:#111318}
  table{width:100%;border-collapse:collapse;font-size:13px}
  th,td{padding:8px 10px;border-bottom:1px solid #eceef2;text-align:left;vertical-align:top;word-break:break-word}
  th{background:#f8f8fa;color:#5e6472;font-weight:600}
  code{font:12px/1.4 ui-monospace,Consolas,monospace;background:#f2f3f7;padding:2px 6px;border-radius:5px;color:#111318}
  .badge{display:inline-block;padding:2px 8px;border-radius:999px;font-size:11.5px;font-weight:600}
  .badge-passed{background:#ecfdf5;color:#0d6e59}.badge-failed{background:#fff1f2;color:#b4233c}
  .badge-waiting{background:#fffbeb;color:#9a580a}.badge-blocked{background:#f2f3f7;color:#5e6472}
  .meta,.cmd{font-size:12.5px;color:#5e6472;margin:6px 0 12px}
  footer{text-align:center;color:#646a76;font-size:12px;margin-top:20px}
</style></head><body><main>
  <header class="hero">
    <h1>Taskflow 软件交付验收报告 · ${projectName}</h1>
    <p>规划运行 ID：<code>${runId}</code> · 导出时间：${generatedAt}</p>
    <span class="verdict">${escapeHtml(verdict)}</span>
  </header>
  <section class="card"><h2>一、交付门禁核验清单</h2><table><thead><tr><th>门禁项</th><th>状态</th><th>核验依据</th></tr></thead><tbody>${gateRows}</tbody></table></section>
  <section class="card"><h2>二、不可变版本绑定链</h2><table><thead><tr><th>产物</th><th>状态</th><th>版本 / 哈希</th></tr></thead><tbody>${versionRows}</tbody></table></section>
  <section class="card"><h2>三、独立验收证据摘要</h2><table><thead><tr><th>检查项</th><th>实测结果</th></tr></thead><tbody>${evidenceRows}</tbody></table></section>
  ${manifestSection}
  <footer>本报告由 Taskflow 交付门禁控制台导出，仅反映导出时刻的真实后端核验状态。</footer>
</main></body></html>`;
}
