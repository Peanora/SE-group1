// Advisory only. Empty invariants deliberately leave enforcement with existing validators.
function rule(id, title, tags, action, check) {
  return { id, title, appliesTo: tags.split(' '), engineKey: id,
    guidance: [action], review: [check], invariants: [] };
}

export const GAME_3D_QUALITY_RULES = [
  rule('G3D-01', '姿态', 'movement animation scene', '仅对可见直立角色校准上轴、脚底与地面接触。', '可见站姿是否倾倒、浮空或埋地'),
  rule('G3D-02', '骨骼', 'animation movement', '按人形或通用骨架匹配动画，区分循环和单次，协调根运动与脚本速度。', '动作是否错绑、滑步或错误循环'),
  rule('G3D-03', '空间', 'scene environment build', '实测包围盒与比例，避免穿插。有多种合适外部模型时混用不同建筑和道具，避免复制单栋。', '比例、穿插及可用多款模型却整街重复'),
  rule('G3D-04', '防卡', 'movement vehicle physics ai', '简化碰撞体，低摩擦沿墙滑动，限制台阶、坡度和世界边界并提供脱困。', '墙角卡死、越界及脱困'),
  rule('G3D-05', '光标', 'input camera ui', '按模式切换光标锁定和焦点归属，退出时恢复。', '菜单开关后光标或视角失控'),
  rule('G3D-06', '镜头', 'camera vehicle gameplay', '探测遮挡并收回镜头，限制俯仰，平滑阻尼并检查变换为有限值。', '贴墙穿模、跳变与俯仰翻转'),
  rule('G3D-07', '控制权', 'input vehicle gameplay replay', '保持唯一 ActiveInputOwner，切换时清空旧速度、油门和输入状态。', '上下车或切换模式后双控、残余移动'),
  rule('G3D-08', '材质', 'lighting scene environment build', '匹配渲染管线，排除错误着色器，保留多材质槽和各模型的贴图差异。', '错误色、材质丢失或不同模型被统一覆盖'),
  rule('G3D-09', '光照', 'lighting environment scene', '按美术风格安排主辅光、阴影、反射与后处理，控制曝光。', '过曝、死黑与主体轮廓丢失'),
  rule('G3D-10', '取景', 'camera lighting environment scene', '设置近远裁剪面，用构图或雾化遮蔽世界边缘。', '近景消失、远景截断或露出地图边界'),
  rule('G3D-11', '界面', 'hud ui gameplay', '适配分辨率，确保字号、中文回退字体与按键图标可读，留出视野中心。', '合成画面中缺字、重叠或遮挡目标'),
  rule('G3D-12', '声音', 'audio gameplay', '优先真实音频素材，避免刺耳合成音，调混音和空间衰减，覆盖完整游玩循环。', '实录声音是否刺耳、距离失真或流程断音'),
  rule('G3D-13', '时序', 'physics movement vehicle animation camera', '分离输入采样、固定模拟和跟随镜头，避免多处写变换及 NaN/Infinity。', '不同帧率下抖动、漂移或非有限状态'),
  rule('G3D-14', '暂停', 'ui audio replay gameplay', '暂停冻结游戏计时，菜单用真实时间响应，恢复时同步音画。', '暂停仍推进或菜单冻结'),
  rule('G3D-15', '朝向', 'animation movement ai vehicle', '对齐模型前轴与移动方向，避免倒走、突然翻转 180° 或转向抽动。', '起停转身时倒走、翻转或抽动'),
  rule('G3D-16', '寻路', 'ai environment', '动态避障，检测停滞并重规划或安全脱困。', '动态阻挡后原地踏步或穿墙'),
  rule('G3D-17', '操作', 'input movement gameplay vehicle', '捕获短按并缓冲输入，按需设置跳跃宽限与摇杆死区。', '漏短按、边缘跳跃失效或摇杆漂移'),
  rule('G3D-18', '重玩', 'replay audio build ui', '重载前解绑监听、取消计时和异步任务，防止单例、界面或实体重复。', '重玩后重复生成、叠音或旧回调'),
  rule('G3D-19', '深度', 'lighting scene environment camera', '检查透明排序、深度写入与阴影偏移，分离共面表面。', '透明遮挡错误、共面闪烁或阴影痤疮'),
  rule('G3D-20', '地形', 'physics vehicle movement ai', '跟随斜坡与移动平台，高速运动按需开启连续碰撞检测 CCD。', '坡面弹跳、平台滑落或高速穿透'),
  rule('G3D-21', '预算', 'environment build scene ai audio', '按 CPU/GPU 和内存预算使用 LOD、剔除、批处理、对象池并释放资源。', '密集区域掉帧、内存持续增长'),
  rule('G3D-22', '构建', 'build replay audio', '在独立包核查资源引用、着色器变体、场景注册和运行时路径。', '独立运行时资源或场景缺失'),
  rule('G3D-23', '失焦', 'input ui hud', '失焦清除按住状态，切换设备时重置输入，界面消费事件后阻止透传。', '切窗粘键、换设备失灵或点击穿透'),
  rule('G3D-24', '反馈', 'gameplay hud ui audio camera ai', '标明目标，命中、拾取或碰撞即时反馈，按需轻微震镜。', '目标难辨、操作无反馈或震镜干扰'),
];

const topics = {
  movement: /movement|locomotion|walk|jump|player *controller|移动|行走|跳跃|角色控制/i,
  animation: /animat|skeleton|rig\b|骨骼|动画|动捕/i,
  vehicle: /vehicle|car *controller|driv|racing|载具|驾驶|赛车|车辆/i,
  camera: /camera|followcam|镜头|相机|视角/i,
  input: /input|cursor|control[s]?\b|输入|按键|光标|手柄/i,
  scene: /scene|layout|building|\bprops?\b|\bcity\b|场景|布局|建筑|城市|摆放/i,
  environment: /environment|terrain|world|地形|环境|世界/i,
  lighting: /light|shadow|shader|material|光照|灯光|材质|阴影|着色/i,
  ui: /\bui|menu|pause|界面|菜单|暂停/i,
  hud: /hud|准星|血条|仪表/i,
  audio: /audio|sound|music|音频|音效|声音|音乐/i,
  ai: /\bai\b|enemy|npc|nav *mesh|path *find|寻路|敌人|避障/i,
  build: /\bbuild\b|standalone|packag|release|构建|打包|发布/i,
  replay: /replay|restart|reload|lifecycle|重玩|重开|重载|生命周期/i,
  physics: /physics|collision|collider|rigidbody|物理|碰撞|刚体/i,
  gameplay: /gameplay|combat|pickup|玩法|战斗|拾取|命中/i,
};

function describe(...values) {
  return values.map(v => typeof v === 'object' ? JSON.stringify(v) : v)
    .join(' ').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]/g, ' ');
}

function projectText(spec = {}) {
  return describe(spec?.title, spec?.summary, spec?.description, spec?.productKind,
    spec?.dimension, spec?.gameDimension, spec?.genre, spec?.gameType, spec?.presentationSpec?.visualSystem?.direction);
}

function taskText(task) {
  return describe(task?.title, task?.description, task?.goal, task?.writePaths, task?.acceptance);
}

function profileText(profile, spec) {
  return describe(profile?.productKind, profile?.stackId, profile?.type, profile?.projectType, profile?.genre,
    spec?.productKind, spec?.projectType);
}

/** @param {{repositoryProfile?:any, spec?:any, requirements?:any, task?:any}} [context] */
export function is3dGameContext({repositoryProfile: profile, spec, requirements, task} = {}) {
  const kind = profileText(profile, spec);
  if (/\b(web|website|cli|library|dashboard|backend)\b|网站|命令行|工具库/i.test(kind)) return false;
  const project = describe(kind, profile?.techStack, profile?.dimension, profile?.template, profile?.gameDimension,
    profile?.engine, projectText(spec), requirements);
  if (/网页|网站|命令行|工具库|\b(cli|website|library|dashboard|web)\b/i.test(project)) return false;
  const text = describe(project, taskText(task));
  if (/\b2d\b(?!\s*(?:hud|ui|overlay)\b)|二维/i.test(text)) return false;
  if (!/\b3d\b|三维|第一人称射击|第三人称动作|\bfps game\b/i.test(text)) return false;
  return /\bgames?\b|gameplay|\b(?:fps|rpg|arpg|tps)\b|游戏|可玩|玩家|赛车|第一人称射击|第三人称动作|interactive (?:3d )?(?:world|simulation)|交互式三维/i.test(text);
}

// Earlier tags in a rule describe its primary audience. Explicit task signals
// outrank project-wide defaults, even when the spec covers many disciplines.
function scoreRules(task, spec) {
  const sources = [describe(task?.title), describe(task?.description, task?.goal),
    describe(task?.writePaths), describe(task?.acceptance)];
  const weights = new Map();
  for (const [tag, pattern] of Object.entries(topics)) {
    const weight = sources.reduce((sum, text, i) => sum + (pattern.test(text) ? 8 - i * 2 : 0), 0);
    if (weight) weights.set(tag, weight);
  }
  if (!weights.size) {
    const fallback = projectText(spec);
    for (const [tag, pattern] of Object.entries(topics)) {
      if (pattern.test(fallback)) weights.set(tag, 1);
    }
  }
  if (!weights.size) weights.set('gameplay', 1);
  return rule => rule.appliesTo.reduce((sum, tag, i) => sum + (weights.get(tag) || 0) * (10 - i), 0);
}

/**
 * @param {{task?:any, repositoryProfile?:any, spec?:any, requirements?:any,
 * engine?:string, engineMapping?:Record<string, any>, maxRules?:number}} [context]
 */
export function select3dQualityRulesForTask(context = {}) {
  if (!is3dGameContext(context)) return [];
  const {task, spec, maxRules = 5, engineMapping = {}} = context;
  const engine = String(context.engine || context.repositoryProfile?.engine || spec?.engine || '').toLowerCase();
  const hints = engineMapping[engine] || engineMapping;
  const limit = Number.isFinite(maxRules) ? Math.max(3, Math.min(5, Math.floor(maxRules))) : 5;
  const score = scoreRules(task, spec);
  const bodyContext = describe(context.requirements, projectText(spec), taskText(task));
  const hiddenBody = /no visible body|without (?:a )?visible body|无可见身体|不显示身体/i.test(bodyContext);
  return GAME_3D_QUALITY_RULES.map(rule => ({rule, weight: score(rule)}))
    .filter(item => item.weight > 0 && !(hiddenBody && item.rule.id === 'G3D-01'))
    .sort((a, b) => b.weight - a.weight)
    .slice(0, limit)
    .map(({rule}) => hints[rule.engineKey] ? {...rule, engineHint: hints[rule.engineKey]} : rule);
}

export function format3dWorkerGuidance(rules, {maxChars = 1400} = {}) {
  if (!rules?.length) return '';
  const lines = ['3D 建议仅限本卡适用项，允许等效实现，不因可选检查阻塞。'];
  for (const rule of rules.slice(0, 5)) {
    const line = [rule.id, ...rule.guidance, rule.engineHint].filter(Boolean).join(' ');
    if ([...lines, line].join('\n').length > maxChars) break;
    lines.push(line);
  }
  return lines.length > 1 ? lines.join('\n') : '';
}

export function format3dReviewChecklist(rules) {
  if (!rules?.length) return '';
  return ['3D 复核仅看适用项。检查实际采集的合成截图、连续帧和运行输入/音频证据，单帧不能证明行为。',
    '缺少画面或证据标为 unverified，禁止因缺少可选字段推断缺陷或要求返工。',
    ...rules.map(rule => rule.id + ' ' + rule.review.join('、'))].join('\n');
}
