const count = n => Number.isSafeInteger(n) && n >= 0;

function describeSuite(report, id, name) {
  const suite = report.checks?.find(item => item.id === id);
  if (!suite) return name + '未提供记录';
  if (suite.skipped === true) return name + '已跳过';
  const facts = [];
  if (count(suite.passed)) facts.push(suite.passed + ' 项通过');
  if (count(suite.failed) && suite.failed) facts.push(suite.failed + ' 项失败');
  if (count(suite.notRun) && suite.notRun) facts.push(suite.notRun + ' 项未运行');
  if (count(suite.skipped) && suite.skipped) facts.push(suite.skipped + ' 项跳过');
  return name + (facts.length ? ' ' + facts.join('，') : '未提供数量');
}

function coldStart(value) {
  if (value === true) return '交付包冷启动通过';
  if (value === false) return '交付包冷启动未通过';
  return '交付包冷启动未提供结果';
}

// Only the host's verified receipt supplies these fields. Avoid passing test
// titles, model text or stale attempt summaries off as release assertions.
export function directDeliveryNote(report) {
  const repo = report.mode === 'brownfield';
  const lines = [report.message + '。'];
  if (report.commit) lines.push('候选版本 ' + report.commit);
  if (!repo) lines.push('交付包 SHA-256 ' + report.archive);
  if (!repo) lines.push(coldStart(report.coldStart) + '。');
  const checks = [
    describeSuite(report, 'http', '接口'),
    describeSuite(report, 'browserSuite', '浏览器自动化'),
  ];
  if (report.checks?.some(s => s.id === 'contractSuite')) checks.push(describeSuite(report, 'contractSuite', '契约'));
  lines.push(checks.join('，') + '。');
  lines.push(repo
    ? '未验证范围包括合并后行为和部署环境，候选尚未合并。'
    : '本次回执没有确认其他设备和浏览器的兼容性、长期运行或生产部署，均按未验证处理。');
  return lines.join('\n');
}
