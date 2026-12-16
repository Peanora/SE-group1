// Match the same modularity guidance as the spec and design reviewers. Never
// grant an arbitrary write path derived from user text or model output.
const evidenceTask = '保留已有测试，补齐业务回归与启动说明。执行完整自检和浏览器操作。按原题记录已测步骤、结果和未验证项，独立验收与最终版本由平台回填，禁止提前声称通过。';

function needsModules(spec, source) {
  return spec.requirements.length >= 8 || /按.{0,32}(拆分|划分)|分模块|模块拆分|功能模块|feature modules|modularize/iu.test(source);
}

function verificationPath(source) {
  // Only existing, named verification artifacts within the normal plan.
  return source.includes('docs/verification.md') || /验证记录|交接说明|实测记录|测试报告|verification report/iu.test(source)
    ? ['docs/verification.md'] : [];
}

/** @typedef {[string, string[], string]} AssignmentBlock */
/** @returns {AssignmentBlock[]} */
export function assignmentBlocks(spec, direct, requirements) {
  const source = JSON.stringify([spec, requirements]);
  const foundation = spec.persistenceRequired ? 'src/db.mjs' : 'src/model.mjs';
  /** @type {AssignmentBlock} */
  const integration = ['联调与回归', ['tests/app.test.mjs', 'README.md', ...verificationPath(source)], evidenceTask];
  /** @type {AssignmentBlock} */
  const page = ['用户界面', ['public/index.html', 'public/styles.css', 'public/app.js'],
    '按实际接口契约接入页面操作，正确呈现筛选、空态、错误与最新数据。静态资源和脚本都应可从应用入口加载。'];
  if (direct || !needsModules(spec, source)) return [
    ['数据与接口', [foundation, 'src/app.mjs', 'tests/app.test.mjs'],
      '按规格实现数据和所有路由，支持静态资源。用单元测试覆盖错误及边界，校验写入和持久化。'],
    page, integration,
  ];
  return [
    ['数据与业务规则', [foundation, 'src/domain.mjs', 'tests/domain.test.mjs'],
      '定义数据与领域操作，落实业务约束、边界和失败保护，测试公开函数。此步无 HTTP 入口，后续由接口任务组装。'],
    ['接口与静态资源', ['src/app.mjs', 'src/validation.mjs', 'tests/app.test.mjs'],
      '根据已有导出实现服务入口、输入校验与全部接口，覆盖请求与错误映射。动态提供 public 下的静态模块。'],
    ['页面模块', ['public/api.js', 'public/forms.js', 'public/views.js'],
      '根据真实接口编写客户端与交互模块，表单、列表和展示职责分离。以导出函数供下一步入口组装，避免依赖未实现的入口。'],
    page, integration,
  ];
}

export function matchAssignmentFiles(spec, paths, requirements) {
  const requested = JSON.stringify([spec, requirements]).match(/\b(?:public|src|tests|docs)\/[\w.-]+\.(?:[cm]?js|css|html|md)\b/gu) ?? [];
  return [...new Set(requested.filter(p => !paths.includes(p)))];
}
