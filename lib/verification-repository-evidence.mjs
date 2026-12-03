import { approvedVerificationObligations } from './verification-obligations.mjs';

const readmeTitle = /^(?:请\s*)?(?:提供|编写|补充|更新|交付)\s*(?:项目的?\s*)?README(?:\.md)?\s*(?:(?:使用|项目|运行|启动|安装)?(?:文档|说明|指南))?[。.]?$/iu;
const testsTitle = /^(?:请\s*)?(?:提供|编写|添加|补充|运行|执行)(?:项目的?|必要的?|所需的?|自动化|单元|集成|回归)*测试(?:用例|脚本)?(?:[，、\s]*(?:并|和|及|与)(?:实际)?(?:运行|执行)(?:测试|验证)?(?:并验证)?)?[。.]?$/u;
const layoutTitle = /^(?:请\s*)?(?:交付|保持|建立|采用|提供)(?:完整的?|清晰的?|合理的?)?(?:项目|工程)的?(?:目录(?:结构|布局)?|结构|模块(?:布局|划分|组织))(?:[与和及、]模块(?:布局|划分|组织|职责))?[。.]?$/u;
const runtimeOperation = /用户(?:可(?:以)?|能够?|通过)|在[^\n。]{0,12}页面(?:中|上)?(?:点击|显示|查看|上传|下载|预览|运行|执行)|接口返回|点击[^\n。]{0,12}(?:测试|README|目录)/iu;
const optionalArtifact = /(?:无需|无须|不必|不要求)(?:提供|编写|补充|实际运行|运行|执行)?\s*(?:README|(?:必要的?|自动化)?测试|项目目录)|(?:README|项目目录|测试运行)(?:\.md)?(?:[：:\s]*)(?:为可选|可选|非必须)/iu;
const testExecution = /(?:运行|执行)(?:自动化|单元|集成|回归|必要的?)*测试|测试(?:命令|用例|套件).{0,20}(?:运行|执行|通过)|测试(?:全部|均|须|应|必须)通过/u;
const layoutDocumentation = /(?:在|通过|用)\s*README(?:\.md)?\s*(?:中|里)?(?:记录|说明|列出|展示).{0,20}(?:目录|结构|模块)|(?:目录|结构|模块).{0,20}(?:写入|记录在|列在)\s*README/iu;

/** Retain legacy evidence and recognize standalone repository requirements in the approved scope. */
export function approvedRepositoryObligations(spec, engineering) {
  const legacy = approvedVerificationObligations(spec, engineering);
  const { routes, views, tasks } = engineering.proposal;
  const runtime = new Set([...routes, ...views].flatMap(item => item.requirementIds));
  const existingIds = new Set(legacy.artifacts.flatMap(step => step.requirementIds));
  const candidates = (spec.requirements ?? []).flatMap(requirement => {
    if (requirement.kind !== 'functional' || runtime.has(requirement.id) || existingIds.has(requirement.id)) return [];
    const { id, title, sourceQuote, description, acceptance } = requirement;
    const proof = [description, sourceQuote, ...acceptance].join('\n');
    if (runtimeOperation.test(proof) || optionalArtifact.test(`${title}\n${proof}`)) return [];
    if (readmeTitle.test(title.trim()) && /启动|安装|运行方式|\bnpm\s+start\b/iu.test(proof)) return [{ id, kind: 'readme' }];
    if (testsTitle.test(title.trim()) && testExecution.test(`${title}\n${proof}`)) return [{ id, kind: 'node-tests' }];
    if (layoutTitle.test(title.trim()) && /模块/u.test(`${title}\n${proof}`) && /目录|文件/u.test(`${title}\n${proof}`)) {
      return [{ id, kind: 'layout', documentsLayout: layoutDocumentation.test(proof) }];
    }
    return [];
  });
  if (!candidates.length) return legacy;

  const paths = [...new Set(tasks.flatMap(task => task.writePaths))].sort();
  const hasReadme = legacy.artifacts.some(step => step.artifact.kind === 'readme') || candidates.some(item => item.kind === 'readme');
  const artifacts = [...legacy.artifacts];
  for (const { id, kind, documentsLayout } of candidates) {
    let artifact;
    if (kind === 'readme') artifact = { kind, path: 'README.md' };
    if (kind === 'node-tests') artifact = { kind, paths: paths.filter(file => /^tests\/[A-Za-z0-9][A-Za-z0-9_.-]*\.test\.mjs$/u.test(file)) };
    if (kind === 'layout' && (hasReadme || documentsLayout)) {
      artifact = { kind, readme: 'README.md', paths: paths.filter(file => /^(?:src|public|migrations)\//u.test(file)) };
    }
    if (artifact) artifacts.push({ id: `source-proof-${artifacts.length + 1}`, type: 'artifact', requirementIds: [id], dependsOn: [], artifact });
  }
  return { artifacts, drag: legacy.drag };
}
