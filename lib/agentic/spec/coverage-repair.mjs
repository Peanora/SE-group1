function gaps(coverage) {
  return (coverage?.uncoveredClauses ?? []).filter(c => c.clauseType !== 'handoff');
}

export function formatSpecCoverageDetail(coverage) {
  const missing = gaps(coverage);
  if (!missing.length) return '';
  const lines = missing.slice(0, 16).map(c => `- [${c.id}] ${String(c.text).slice(0, 320)}`);
  return '\n尚未覆盖的原始需求条款，请保留已覆盖内容，在完整规格中补齐业务需求或非功能约束。进度、测试汇报和交付指令只放入 summary，不新增 REQ/NFR。\n' + lines.join('\n');
}

export function checkSpecAttempt(attempts, coverage, exhausted = false) {
  const missing = gaps(coverage);
  if (!missing.length) return '';
  const key = JSON.stringify(missing.map(c => [c.id, c.text]).sort());
  const repeated = attempts.has(key);
  if (repeated || exhausted) {
    const reason = repeated ? '未覆盖条款未变化，停止重复派工。' : '定向补齐后仍有未覆盖条款。';
    throw Object.assign(new Error(reason + formatSpecCoverageDetail(coverage)), {
      code: 'missing_node_evidence', nodeId: 'spec', requirementCoverage: coverage,
    });
  }
  attempts.add(key);
  return formatSpecCoverageDetail(coverage);
}
