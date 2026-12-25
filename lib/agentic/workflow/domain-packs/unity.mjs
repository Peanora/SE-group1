import { select3dCatalogEntries } from '../asset-catalog-3d.mjs';

export const SKIPPED_UNITY_TESTS_RE = /^\[unity-tests\] (?:PlayMode|EditMode) [^\r\n]*\bskipped=[1-9]\d*\b/mu;
export const UNITY_TRANSIENT_RE = /UnityLockfile|Unity.*(?:locked|正在编译|正在导入)/iu;
export const UNITY_SHUTDOWN_NOISE_RE = /abort_threads: Failed aborting/iu;
export const UNITY_SOURCE_ERROR_RE = /error CS\d+/iu;
export const UNITY_PROTECTED_PATH_RE = /^(?:ProjectSettings\/(?:GraphicsSettings|ProjectVersion|EditorBuildSettings|TagManager|QualitySettings)\.(?:asset|txt)|Packages\/(?:manifest|packages-lock)\.json)$/iu;

function collectFilePaths(facts = {}) {
  const fromFiles = Array.isArray(facts.files) ? facts.files : [];
  const fromTasks = Array.isArray(facts.tasks)
    ? facts.tasks.flatMap(t => (Array.isArray(t?.writePaths) ? t.writePaths : []))
    : [];
  const fromDiff = Array.isArray(facts.state?.brownfield?.diff?.changedFiles)
    ? facts.state.brownfield.diff.changedFiles
    : [];
  const fromExisting = Array.isArray(facts.state?.brownfield?.inspection?.existingPaths)
    ? facts.state.brownfield.inspection.existingPaths
    : [];
  return [...fromFiles, ...fromTasks, ...fromDiff, ...fromExisting].map(p => String(p || '').replaceAll('\\', '/'));
}

function isUnityPath(rel) {
  return /^(?:Assets|ProjectSettings)\//iu.test(rel)
    || /\.(?:cs|asmdef|unity|prefab|shader)$/iu.test(rel)
    || /(?:^|\/)run-unity-tests\.mjs$/iu.test(rel);
}

function hasUnityTextSignal(text) {
  return SKIPPED_UNITY_TESTS_RE.test(text)
    || UNITY_TRANSIENT_RE.test(text)
    || UNITY_SHUTDOWN_NOISE_RE.test(text)
    || UNITY_SOURCE_ERROR_RE.test(text)
    || /\bLicenseClient\b/u.test(text)
    || /(?:Assets|Packages)\/[^\r\n]+\.cs/iu.test(text);
}

function hasUnityMcpSignal(state) {
  const results = state?.mcpVerification?.results;
  return Array.isArray(results) && results.some(r => r?.tool === 'script.recompile_status' || /^unity/iu.test(String(r?.serverId || '')));
}

function hasUnityProfileSignal(profile) {
  if (!profile) return false;
  if (profile.isUnity === true) return true;
  return [profile.engine, profile.stackId, profile.runtime].some(v => /unity/iu.test(String(v || '')));
}

export function detectUnityDomain(facts = {}) {
  const { state, repositoryProfile, text = '', feedback = '', requirements = '' } = facts;
  if (state?.unityBootstrap || hasUnityProfileSignal(repositoryProfile || state?.repositoryProfile)) return true;
  if (hasUnityMcpSignal(state) || collectFilePaths(facts).some(isUnityPath)) return true;
  return hasUnityTextSignal(`${text}\n${feedback}`) || /\bUnity\b/iu.test(String(requirements || ''));
}

const MISSING_RUNTIME_PROOF_RE = /运行态证明未通过|缺少有效运行态证明|visual-qa\/runtime-proof\.json/iu;

function classifyUnityMcpOrNoise(text, result, mcpOk) {
  const hasShutdownNoise = UNITY_SHUTDOWN_NOISE_RE.test(text);
  if (result.ok && mcpOk === false) {
    return UNITY_TRANSIENT_RE.test(text) || hasShutdownNoise
      ? { kind: 'recheck', reason: 'Unity MCP 遇到临时锁或退出噪声，原提交复验' }
      : { kind: 'hold', reason: 'Unity MCP 外部验收未通过且无编译源码错误，保持阻断' };
  }
  if (UNITY_TRANSIENT_RE.test(text)) {
    return { kind: 'recheck', reason: 'Unity 临时文件锁或导入编译中，原提交复验' };
  }
  return hasShutdownNoise ? { kind: 'shutdown_noise', reason: '检测到 Unity 进程退出噪声（abort_threads）' } : null;
}

function classifyUnityFailure(facts = {}) {
  const text = String(facts.text || '');
  const result = facts.result || {};
  if (UNITY_SOURCE_ERROR_RE.test(text) || SKIPPED_UNITY_TESTS_RE.test(text)) {
    return {
      kind: 'source_error',
      needsDiagnosis: SKIPPED_UNITY_TESTS_RE.test(text),
      reason: '检测到 Unity 编译错误或跳过测试用例，路由源码诊断修复',
    };
  }
  if (result.ok && MISSING_RUNTIME_PROOF_RE.test(text)) {
    return {
      kind: 'source_error',
      needsDiagnosis: true,
      reason: 'Unity 测试已通过但缺少有效 visual-qa/runtime-proof.json 与玩家视口截图，路由补充 PlayMode 运行态证明采集用例',
    };
  }
  return classifyUnityMcpOrNoise(text, result, facts.state?.mcpVerification?.ok);
}

function validateUnityScopeAmendment(candidatePath, task = {}) {
  const clean = String(candidatePath || '').trim().replaceAll('\\', '/');
  const existing = Array.isArray(task.writePaths) ? task.writePaths.map(p => String(p).replaceAll('\\', '/')) : [];
  if (existing.includes(clean)) return { allowed: true };
  if (UNITY_PROTECTED_PATH_RE.test(clean)) {
    return {
      allowed: false,
      reason: `Unity 领域护栏禁止通过返工扩权直接修改受保护配置：${clean}`,
      suggestion: '若需处理着色器裁剪或构建预处理，请在原卡目录下新增 Editor 子目录脚本（如 Editor/UrpShaderPreprocess.cs 实现 IPreprocessBuildWithReport）。',
    };
  }
  return { allowed: true };
}

function normalizeUnityFeedback(feedback) {
  if (!feedback) return feedback;
  const normalized = String(feedback).replaceAll('\\', '/');
  const compiler = /(?:Assets|Packages)\/[^\r\n]+\.cs\(\d+,\s*\d+\):\s*error CS\d+\b/iu.test(normalized);
  const nunit = /^- FAIL /mu.test(normalized) && /(?:Assets|Packages)\/[^\r\n]+\.cs:\d+/iu.test(normalized);
  if (!compiler && !nunit && !SKIPPED_UNITY_TESTS_RE.test(feedback)) return feedback;
  return String(feedback).replace(
    /^[ \t]*(?:at[ \t]+(?:[^\r\n(]+\()?)?file:\/\/\/[^\r\n]*\/scripts\/run-unity-tests\.mjs:\d+(?::\d+)?\)?[ \t]*$/gimu,
    '',
  );
}

export const unity3dEngineMapping = Object.freeze({
  'G3D-02': 'Animator 按骨架选 Humanoid 或 Generic，按需用 BlendTree；外部资产库存在着装写实人物模型（如 Swat_TPose / Civilians_RPM）时，主角选用标准 T-Pose 写实人物模型，勿用动作包自带裸体假人（X Bot / Y Bot / UEFN_Mannequin）充当主角；纯动画 FBX 切 Humanoid 时以 CopyFromOther 复用同源 T-Pose 角色的 Avatar，勿用 CreateFromThisModel 拿第 0 帧当零点；跳跃采用克制三段式（短起跳 0.15s→InAir 滞空→Land 落地）；持枪与射击系统优先接入外部持枪/瞄准/换弹动捕（如 Animations_Combat_Rifle / Animations_Combat_UAL1）并将 4K 武器模型挂接到角色右手骨骼（RightHand）或持枪挂点，禁止空手站桩发射子弹。',
  'G3D-06': '可用 SphereCast 或 Cinemachine 防遮挡。',
  'G3D-08': '使用 URP Lit Shader 时保留原有多材质与完整 PBR 通道：_BaseMap、_BumpMap（启用 _NORMALMAP 与 _BumpScale）、rough 贴图反相 1-roughness 写入 _MetallicGlossMap Alpha（或设 _Smoothness）、_OcclusionMap，发光牌/车灯/夜窗设 HDR _EmissionColor（>=2.5x）；严禁退化为纯色塑料材质。',
  'G3D-09': '按美术风格配置 URP 光照与后处理：勿用空 VolumeProfile 覆盖基线，主相机开 UniversalAdditionalCameraData.renderPostProcessing=true 与 HDR，配电影级 Tonemapping（Filmic/ACES 曲线）+ HDR Bloom + Vignette + ColorAdjustments；写实场景用 AmbientMode.Skybox + DynamicGI.UpdateEnvironment() 搭 HDRI EXR/HDR 天空盒与 ReflectionProbe（勿用高亮灰白 Trilight 洗平明暗），主光/雾色匹配时段与局域路灯/车灯，阴影距离 >=90m + 软阴影 + SSAO。',
  'G3D-13': 'Update 采样，FixedUpdate 模拟，LateUpdate 跟随。',
  'G3D-14': '暂停 UI 可用 Unscaled Time。',
  'G3D-16': 'NavMeshAgent 遇阻时重算路径。',
  'G3D-18': 'SceneManager 重载时在 OnDestroy 等处解绑。',
});

export const unityApiWarning = 'Unity 6.3 / 6000.6: Object.GetInstanceID() is obsolete and causes CS0619 in Unity 6000.6 (use GetEntityId() or avoid object IDs). In Windows -batchmode PlayMode tests, unfocused Editor windows silently reset OS Cursor.lockState to None; controllers must apply Cursor.lockState AND expose logical lock intent (e.g. DesiredCursorLockMode / IsCursorLocked) so PlayMode tests verify Locked<->None transitions, Cursor.visible, and Time.timeScale reliably. NEVER call yield return new WaitForEndOfFrame() or ScreenCapture.CaptureScreenshot in -batchmode PlayMode tests (WaitForEndOfFrame hangs indefinitely in headless Unity batchmode); ALWAYS capture PNG screenshots synchronously via camera.targetTexture = rt; camera.Render(); RenderTexture.active = rt; tex.ReadPixels(...).';

function unityDiagnosisHints() {
  return [
    unityApiWarning,
    '【Unity 领域规则】消除同目录冲突（如 Unity 同目录重复 .asmdef）时，可将原卡自有文件迁入该目录的新子目录路径（平台支持同目录子文件夹迁移与自动清理旧副本）。',
    '【Unity 领域规则】Unity 用例被跳过时检查 Explicit、Ignore 和手工等待，把交互改为可在批处理中复现的自动输入，保留全部原断言，不可放宽运行器的通过条件。',
    '【Unity 领域规则】Unity 物理需检查每帧有限性、绝对偏差和相对改善、首次碰撞速度及松绳，桌面交互通过真实输入链验证，不用直接调用按钮代替；检查独立构建着色器资源引用。',
    '【Unity 领域规则】严禁越界修改 ProjectSettings/GraphicsSettings.asset 等受保护 YAML；若需解决 Unity 着色器裁剪，可在原视觉卡目录下新增 Editor 子目录预处理脚本（如 Assets/Scripts/Visuals/Editor/UrpShaderPreprocess.cs，通过 IPreprocessBuildWithReport 处理）。',
    '【Unity 领域规则】若 EditMode/PlayMode 测试全部通过但 api_test 失败于缺少 visual-qa/runtime-proof.json 或 playerExperience.playerShotPath，根因是缺少 PlayMode 运行态证明与 GPU 截图采集用例：须在 PlayMode 测试目录（Assets/Tests/PlayMode/...）补充真实输入驱动的 PlayMode 端到端采集测试，使用 Environment.GetEnvironmentVariable("TASKFLOW_CANDIDATE_COMMIT") 绑定 commitSha，使用 Camera.Render()+RenderTexture+ReadPixels 同步捕获真实非空白 PNG 到 visual-qa/shot_player_pie.png 等多视角截图（严禁在 -batchmode PlayMode 测试中使用 WaitForEndOfFrame 或 ScreenCapture，会永久挂起），并按契约写出包含全部 EXP-* 流程实测数据的 visual-qa/runtime-proof.json。',
    '【Unity 领域规则 · 角色姿态】仅对预期直立且可见的 3D 角色，结合动画、朝向与接地画面核验。第一人称无可见身体时跳过，不能单凭包围盒比例或缺少可选标记判错。',
    '【Unity 领域规则 · 素材与写实光影】按目标风格与可用素材选型：风格化项目保持风格统一；写实项目（尤其已挂载 Assets/ExternalAssets 写实资产库）直接使用高精写实人物/载具/建筑/道具与 2K-8K PBR 通道（Normal/Roughness->Smoothness/AO/HDR Emission），勿混入低模卡通占位或拿裸体动作假人（X Bot/Y Bot）当主角，并配置 HDRI Skybox IBL + ReflectionProbe + 电影级 Tonemapping（Filmic/ACES 曲线）+ Bloom + SSAO 与匹配时段的层次灯光。',
  ];
}

function unityAssetOptions(facts) {
  const source = facts || {};
  const state = source.state || {};
  const bf = state.brownfield || {};
  const onboarding = state.onboarding || {};
  const manifest = onboarding.manifest || {};
  const graph = source.graph || {};
  return {
    requirements: source.requirements,
    repositoryProfile: source.repositoryProfile,
    repoPath: graph.targetRepoPath || bf.repoPath || null,
    worktreePath: bf.worktreePath || null,
    externalAssetCatalog: state.externalAssetCatalog || null,
    externalAssets: manifest.externalAssets || null,
  };
}

/** @param {any} [facts] */
function unityDesignReviewNotice(facts = {}) {
  const models = select3dCatalogEntries(unityAssetOptions(facts));
  if (!models.length) return '';
  return `平台前置资产装配声明：编码启动前 Taskflow 资产管线会自动在隔离工作树中写入 ${models.length} 个自包含 CC0 Kenney .glb 模型至 Assets/Resources/Art/Models/ 并为 Unity 注入 com.unity.cloud.gltfast。前置设计评审查看的是编码前基线快照，请勿因基线快照尚未包含该批由平台自动装配的资产而判阻断或 hold。`;
}

export const unityDomainPack = Object.freeze({
  id: 'unity',
  name: 'Unity 工程领域规则包',
  priority: 100,
  detect: detectUnityDomain,
  diagnosisHints: unityDiagnosisHints,
  classifyFailure: classifyUnityFailure,
  extractImportantLogLine(line) {
    return SKIPPED_UNITY_TESTS_RE.test(line) || UNITY_SOURCE_ERROR_RE.test(line);
  },
  isTransientLock(text) {
    return UNITY_TRANSIENT_RE.test(String(text || ''));
  },
  normalizeFeedback: normalizeUnityFeedback,
  rankSourceForInspection(file, feedback) {
    return SKIPPED_UNITY_TESTS_RE.test(String(feedback || '')) && /\/Tests\/.*\.cs$/iu.test(file) ? 2 : 0;
  },
  focusLineForExcerpt(lines, feedback) {
    if (!SKIPPED_UNITY_TESTS_RE.test(String(feedback || ''))) return -1;
    return lines.findIndex(line => /\b(?:Explicit|Ignore|Inconclusive)\b/u.test(line));
  },
  validateScopeAmendment: validateUnityScopeAmendment,
  designReviewNotice: unityDesignReviewNotice,
});
