function inventory(paths) {
  const assets = paths.filter(p => /^Assets\//iu.test(p) && !/\/(?:Samples~?|StarterAssets|Packages|Tests|Editor)\//iu.test(p));
  const count = pattern => assets.filter(p => pattern.test(p)).length;
  const models = count(/\.(?:fbx|obj|glb|gltf|blend)$/iu);
  const textures = count(/\.(?:png|tga|jpg|psd)$/iu);
  const prefabs = count(/\.prefab$/iu);
  const materials = count(/\.mat$/iu);
  return { models, textures, prefabs, materials, coverage: models || textures || prefabs ? 'unverified' : 'insufficient' };
}

function productKind(text) {
  if (/纯逻辑|纯算法|纯核心|headless|core.only|editor plugin|编辑器插件/iu.test(text)) return 'library';
  if (/游戏|塔防|可玩|玩法|\b(?:game|playable|tower.defen[cs]e|platformer)\b/iu.test(text)) return 'interactive_game';
  if (/交互|界面|应用|网站|\b(?:app|dashboard|website|interactive)\b/iu.test(text)) return 'interactive_app';
  return 'other';
}

export function buildRepositoryProfile({ existingPaths = [], requirements = '', techStack = '', unityBootstrap = false, testCommands = [] }) {
  const paths = existingPaths.map(p => p.replaceAll('\\','/'));
  const unity = unityBootstrap || /unity/iu.test(techStack) || paths.some(p =>
    /^ProjectSettings\/ProjectVersion\.txt$|^Assets\/.*\.(?:unity|asmdef)$/iu.test(p));
  const unreal = !unity && (/unreal|ue5/iu.test(techStack) || paths.some(p => /\.uproject$/iu.test(p)));
  const engine = unity ? 'unity' : unreal ? 'unreal' : 'other';
  const hasVisualQa = unreal || paths.some(p => /^(?:visual-qa|Assets\/Tests\/VisualQA|playwright\.config)\b/iu.test(p));
  return {
    engine, productKind: productKind(requirements),
    assetInventory: inventory(paths),
    verificationCapabilities: { managedUnity: unityBootstrap, managedUnreal: unreal, testCommands: testCommands.length > 0, graphicsCapture: hasVisualQa },
  };
}

function largeScope(text, profile) {
  const files = new Set(text.match(/[\w./-]+\.(?:cs|mjs|js|ts|tsx|py|java|go)\b/giu));
  if (files.size > 4) return true;
  const modules = /多模块|跨模块|前后端|全栈|multi[- ]?module|full.stack|multiple modules|完整功能/iu.test(text);
  const build = /从零|开发|实现|构建|制作|创建|新增|完整|全新|\b(?:build|create|develop|implement|new feature|full)\b/iu.test(text);
  const local = /修复|微调|修正|单文件|\b(?:bugfix|fix|patch|typo|single.file)\b/iu.test(text);
  if (modules) return true;
  if ((local || (files.size && !build)) && !/从零|全新|完整游戏|new game|full game/iu.test(text)) return false;
  return (profile.productKind || productKind(text)).startsWith('interactive_') || (build && (text.length > 180 || /完整|新功能|new feature|from scratch/iu.test(text)));
}

function policyReason(reserved,deliberate,mode) {
  if (reserved) return 'reserved_workflow';
  if (deliberate) return 'deliberation';
  return mode === 'compact' ? 'product_scope' : 'local_scope';
}

export function resolvePreparationPolicy({ requirements = '', repoProfile = {}, graph = {}, run = {} }) {
  const explicit = [run.approach, graph.approach, run.strategy?.approach].includes('deliberate');
  const dispute = /需求冲突|重大争议|需求矛盾|conflicting requirements|unresolved dispute/iu.test(requirements);
  const reserved = run.workflowVersionId || graph.nodes?.some(n => n.enabled && (n.requireHumanApproval || n.kind === 'human_gate'));
  const mode = explicit || dispute || reserved ? 'deliberate' : largeScope(requirements, repoProfile) ? 'compact' : 'fast';
  return { mode, requiredStages: mode === 'fast' ? [] : ['meeting','spec','design_review'],
    reasons: [policyReason(reserved,explicit || dispute,mode)] };
}
