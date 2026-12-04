import { approvedVerificationObligations } from './verification-obligations.mjs';

const readmeTitle = /^(?:请\s*)?(?:提供|编写|补充|更新|交付)\s*(?:项目的?\s*)?README(?:\.md)?\s*(?:(?:使用|项目|运行|启动|安装)?(?:文档|说明|指南))?[。.]?$/iu;
const testsTitle = /^(?:请\s*)?(?:提供|编写|添加|补充|运行|执行)(?:项目的?|必要的?|所需的?|自动化|单元|集成|回归)*测试(?:用例|脚本)?(?:[，、\s]*(?:并|和|及|与)(?:实际)?(?:运行|执行)(?:测试|验证)?(?:并验证)?)?[。.]?$/u;
const layoutTitle = /^(?:请\s*)?(?:交付|保持|建立|采用|提供)(?:完整的?|清晰的?|合理的?)?(?:项目|工程)的?(?:目录(?:结构|布局)?|结构|模块(?:布局|划分|组织))(?:[与和及、]模块(?:布局|划分|组织|职责))?[。.]?$/u;
const runtimeOperation = /用户(?:可(?:以)?|能够?|通过)|在[^\n。]{0,12}页面(?:中|上)?(?:点击|显示|查看|上传|下载|预览|运行|执行)|接口返回|点击[^\n。]{0,12}(?:测试|README|目录)/iu;
const optionalArtifact = /(?:无需|无须|不必|不要求)(?:提供|编写|补充|实际运行|运行|执行)?\s*(?:README|(?:必要的?|自动化)?测试|项目目录)|(?:README|项目目录|测试运行)(?:\.md)?(?:[：:\s]*)(?:为可选|可选|非必须)/iu;
const testExecution = /(?:运行|执行)(?:自动化|单元|集成|回归|必要的?)*测试|测试(?:命令|用例|套件).{0,20}(?:运行|执行|通过)|测试(?:全部|均|须|应|必须)通过/u;
const layoutDocumentation = /(?:在|通过|用)\s*README(?:\.md)?\s*(?:中|里)?(?:记录|说明|列出|展示).{0,20}(?:目录|结构|模块)|(?:目录|结构|模块).{0,20}(?:写入|记录在|列在)\s*README/iu;
const repositoryReadmeSource = /^(?:请\s*)?(?:提供|编写|补充)\s*README(?:\.md)?[，,:：\s].{0,60}(?:目录|结构).{0,60}(?:启动|运行)(?:方式|步骤|命令)?/iu;
const splitLayoutSource = /^(?:请\s*)?(?:(?:保持|建立|采用|使用)(?:清晰|合理)(?:的)?(?:项目|工程)(?:的)?目录(?:结构|布局)|(?:合理|按职责)划分(?:代码)?模块[，,、]\s*避免(?:代码)?过度耦合)[。.]?$/u;

/** Retain legacy evidence and recognize standalone repository requirements in the approved scope. */
export function approvedRepositoryObligations(spec, engineering) {
  const legacy = approvedVerificationObligations(spec, engineering);
  const { routes, views, tasks } = engineering.proposal;
  const runtime = new Set([...routes, ...views].flatMap(item => item.requirementIds));
  const requirements = spec.requirements ?? [];
  const repositoryConstraints = requirements.filter(requirement => requirement.kind === 'constraint' && !runtime.has(requirement.id)
    && typeof requirement.sourceQuote === 'string');
  const documentedLayout = repositoryConstraints.some(requirement => repositoryReadmeSource.test(requirement.sourceQuote.trim()));
  const splitLayouts = new Set(documentedLayout ? repositoryConstraints.filter(requirement => splitLayoutSource.test(requirement.sourceQuote.trim())).map(requirement => requirement.id) : []);
  const existingIds = new Set(legacy.artifacts.flatMap(step => step.requirementIds));
  const candidates = requirements.flatMap(requirement => {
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
  if (!splitLayouts.size && !candidates.length) return legacy;

  const paths = [...new Set(tasks.flatMap(task => task.writePaths))].sort();
  const hasReadme = legacy.artifacts.some(step => step.artifact.kind === 'readme') || candidates.some(item => item.kind === 'readme');
  const layout = { kind: 'layout', readme: 'README.md', paths: paths.filter(file => /^(?:src|public|migrations)\//u.test(file)) };
  const artifacts = [];
  const add = (id, artifact) => artifacts.push({ id: `source-proof-${artifacts.length + 1}`, type: 'artifact', requirementIds: [id], dependsOn: [], artifact });
  // Keep source-ordered constraint proof IDs as emitted for the frozen plan.
  const legacyById = new Map(legacy.artifacts.map(step => [step.requirementIds[0], step.artifact]));
  for (const { id } of requirements) {
    if (splitLayouts.has(id)) add(id, layout);
    else if (legacyById.has(id)) add(id, legacyById.get(id));
  }
  for (const { id, kind, documentsLayout } of candidates) {
    let artifact;
    if (kind === 'readme') artifact = { kind, path: 'README.md' };
    if (kind === 'node-tests') artifact = { kind, paths: paths.filter(file => /^tests\/[A-Za-z0-9][A-Za-z0-9_.-]*\.test\.mjs$/u.test(file)) };
    if (kind === 'layout' && (hasReadme || documentsLayout)) {
      artifact = layout;
    }
    if (artifact) add(id, artifact);
  }
  return { artifacts, drag: legacy.drag };
}
