const AUTH_ROLE_RE = /登录|注册|账号|密码|权限|角色|管理员|审核员|调度员|多用户|\b(?:rbac|auth|authentication|authorization|login|logout|sign[\s-]?in|sign[\s-]?up|permission|permissions|multi-user|admins?|administrators?|roles?)\b/iu;
const COMPLEX_WORKFLOW_RE = /候补|队列|审批|派单|工作流|状态机|并发|抢占|预约冲突|多租户|分派|工单流转|\b(?:waitlist|approval|approvals|workflow|state\s*machine|concurrent|concurrency|dispatch|queue)\b/iu;
const MULTI_MODULE_RE = /多模块|多角色|多部门|子系统|后台管理|管理端|运营端|\b(?:multi-role|multi-module|admin\s*panel)\b/iu;

const CONTRAST_BOUNDARY_RE = /(?:\s*(?:但是|但|不过|然而|而是)\s*|\s+\b(?:but|however|whereas|while|although|except|yet)\b\s+)/iu;
const CN_EXEMPT_COMPOUND_RE = /(?:免(?:登录|注册|认证|鉴权|审批|审核)(?!密)|(?:无|没有)(?:登录|注册|账号|密码|权限|多用户|角色|审批|工作流|状态机|候补|队列|派单|后台管理|管理端|多模块)(?:功能|控制|机制|系统|流程)?)/gu;
const CN_INLINE_NEGATION_RE = /(?:不得(?:擅自)?(?:增加|加入|添加|引入)|禁止(?:增加|添加|引入)|不需要|无需|不用|不必|无须|不涉及|不包含|不支持|不含|不做|不提供|不要求|不启用|排除|去除|去掉)(?:(?:(?!即可|就可以|就能|才能|并(?:要求|需要|支持|提供|允许|排|登录|审批)|且(?:要求|需要|支持|提供|允许)|要求|需要|必须|支持|包含|提供|允许|负责|使用|进行|开启|启用)[\u4e00-\u9fa5a-z0-9_、和及与/\s-]){1,36})/giu;
const CN_TRAILING_NEGATION_RE = /^(?:(?!要求|需要|必须|支持|提供|允许|负责)[\u4e00-\u9fa5a-z0-9_、和及与/\s-]){1,28}?(?:等(?:功能|模块)?)?(?:不需要|无需|不用|不必|无须|不涉及|不包含|不支持|不在范围内|可省略)/iu;
const EN_SCOPE_TERM = '(?:login|logout|auth(?:entication|orization)?|rbac|permissions?|roles?|multi-user|multi-role|multi-module|admin(?:\\s+panel)?|administrators?|accounts?|passwords?|sign[\\s-]?in|sign[\\s-]?up|waitlist|approvals?|workflow|state\\s*machine|queue|dispatch|concurren(?:t|cy))';
const EN_TRAILING_NEGATION_RE = new RegExp(
  `\\b(?:no\\s+)?(?:[\\w-]+\\s+){0,3}?${EN_SCOPE_TERM}(?:\\s*(?:,|and|or|\\/)\\s*(?:[\\w-]+\\s+){0,2}?${EN_SCOPE_TERM})*\\s+(?:is\\s+|are\\s+)?(?:not\\s+needed|not\\s+required|unnecessary|omitted|excluded)\\b`,
  'giu',
);
const EN_STOP_VERB = '(?:for|to|require|requires|required|need|needs|support|supports|allow|allows|enable|enables|use|uses|manage|manages|has|have|include|includes|must|should|will|can|may)';
const EN_INLINE_NEGATION_RE = new RegExp(
  `\\b(?:no\\s+need\\s+for|don't\\s+need|do\\s+not\\s+need|does\\s+not\\s+need|doesn't\\s+need|without|no|not\\s+requiring|not\\s+supporting|exclude|excluding|omit|omitting)\\s+(?:(?!\\b${EN_STOP_VERB}\\b)[a-z0-9_\\s/-]){1,48}(?:,\\s*(?:(?:and|or)\\s+)?(?:(?!\\b${EN_STOP_VERB}\\b)[a-z0-9_-]+(?:\\s+(?!\\b${EN_STOP_VERB}\\b)[a-z0-9_-]+){0,2})(?!\\s+${EN_STOP_VERB}\\b))*`,
  'giu',
);

function stripNegatedSpansFromSegment(segment) {
  let cleaned = segment
    .replace(CN_EXEMPT_COMPOUND_RE, ' ')
    .replace(CN_INLINE_NEGATION_RE, ' ')
    .replace(CN_TRAILING_NEGATION_RE, ' ')
    .replace(EN_TRAILING_NEGATION_RE, ' ')
    .replace(EN_INLINE_NEGATION_RE, ' ');
  cleaned = cleaned.replace(/\s+/gu, ' ').trim();
  return cleaned;
}

function stripNegatedClauses(text) {
  const sentences = String(text || '').split(/[。！？.!?;；\n]+/u);
  const kept = [];
  for (const rawSentence of sentences) {
    const sentence = rawSentence.trim();
    if (!sentence) continue;
    for (const piece of sentence.split(CONTRAST_BOUNDARY_RE)) {
      const trimmed = piece.trim();
      if (!trimmed) continue;
      // Strip English trailing/list negations before comma-splitting so lists like
      // "without login, roles, or approval workflow" stay scoped together.
      const enCleaned = trimmed
        .replace(EN_TRAILING_NEGATION_RE, ' ')
        .replace(EN_INLINE_NEGATION_RE, ' ');
      for (const rawSub of enCleaned.split(/[，,]+/u)) {
        const sub = rawSub.trim();
        if (!sub) continue;
        const affirmative = stripNegatedSpansFromSegment(sub);
        if (affirmative) kept.push(affirmative);
      }
    }
  }
  return kept.join(' ');
}

export const SINGLE_DEV_MAX_WRITE_PATHS = 8;

function collectReasons(metrics) {
  const checks = [
    [metrics.hasAuthOrRoles, 'auth_or_roles'],
    [metrics.hasComplexWorkflow, 'stateful_workflow_or_concurrency'],
    [metrics.hasMultiModule, 'multi_module_scope'],
    [metrics.compactLen > 320, `long_requirements(${metrics.compactLen})`],
    [metrics.routeCount > 8, `many_routes(${metrics.routeCount})`],
    [metrics.prdCount > 6, `many_prd_items(${metrics.prdCount})`],
    [metrics.compactLen > 200 && metrics.reqCount > 10, `many_requirements(${metrics.reqCount})`],
  ];
  return checks.filter(([matched]) => matched).map(([, label]) => label);
}

function needsAccounts(trimmed, affirmative) {
  // A single operator is not evidence of an authentication boundary.
  const single = /(?:无[需须]|免|不用|不需要|不要求)(?:用户)?登录|(?:不允许|不得)(?:擅自)?(?:增加|添加)登录|no (?:login|authentication)/iu.test(trimmed);
  const relevant = single ? affirmative.replace(/管理员|\badmins?\b/giu, '') : affirmative;
  return AUTH_ROLE_RE.test(relevant);
}

function collectSignals(rawText, { prd = null, spec = null } = {}) {
  const trimmed = String(rawText || '').trim();
  const affirmativeText = stripNegatedClauses(trimmed);
  const metrics = {
    compactLen: trimmed.replace(/\s+/gu, '').length,
    hasAuthOrRoles: needsAccounts(trimmed, affirmativeText),
    hasComplexWorkflow: COMPLEX_WORKFLOW_RE.test(affirmativeText),
    hasMultiModule: MULTI_MODULE_RE.test(affirmativeText),
    routeCount: Array.isArray(spec?.apiRoutes) ? spec.apiRoutes.length : 0,
    reqCount: Array.isArray(spec?.requirements) ? spec.requirements.length : 0,
    prdCount: Array.isArray(prd?.inScope) ? prd.inScope.length : 0,
  };
  return { ...metrics, reasons: collectReasons(metrics) };
}

function complexScope(signals) {
  return (signals.hasMultiModule && signals.reasons.length >= 3)
    || (signals.hasAuthOrRoles && signals.hasComplexWorkflow && signals.reasons.length >= 4)
    || (signals.routeCount > 8 && signals.hasComplexWorkflow && signals.reasons.length >= 4)
    || (signals.routeCount > 12 && signals.reqCount > 12);
}

/**
 * Assess delivery scope directly from raw user input (and optional converged PRD/Spec)
 * so small apps run in a cohesive single-Dev track while medium apps stay modular
 * without scope creep or over-specified micro-rules.
 *
 * @param {{ requirements?: string, prd?: Object|null, spec?: Object|null }} [input]
 */
export function assessScopeProfile({ requirements = '', prd = null, spec = null } = {}) {
  const signals = collectSignals(requirements, { prd, spec });
  const isMedium = signals.reasons.length > 0;
  if (!isMedium) {
    return {
      tier: 'light',
      codingMode: 'single_dev',
      parallelRecommended: false,
      recommendedMaxParallelDevs: 1,
      maxWritePathsPerTask: SINGLE_DEV_MAX_WRITE_PATHS,
      targetRequirements: '3-6',
      targetTestMatrix: '8-16',
      targetE2eScenarios: '2-3',
      signals,
      summary: '轻量小任务（单角色/无复杂状态机）：采用单 Dev 整体编码，精简核心需求与主流程验收，禁止无依据拓展规则。',
    };
  }
  if (complexScope(signals)) {
    return {
      tier: 'complex',
      codingMode: 'layered',
      parallelRecommended: true,
      recommendedMaxParallelDevs: 2,
      maxWritePathsPerTask: 3,
      targetRequirements: '10-18',
      targetTestMatrix: '24-40',
      targetE2eScenarios: '4-6',
      signals,
      summary: '复杂多模块任务：采用钻石型分层 WBS（单 Dev 骨架层 → 受控多 Dev 互斥模块并行层 → 单 Dev 集成收口层），聚焦核心业务与接口契约。',
    };
  }
  return {
    tier: 'medium',
    codingMode: 'layered',
    parallelRecommended: false,
    recommendedMaxParallelDevs: 1,
    maxWritePathsPerTask: 3,
    targetRequirements: '6-12',
    targetTestMatrix: '16-30',
    targetE2eScenarios: '3-5',
    signals,
    summary: '中型任务：采用模块化 WBS 分层编码，严格聚焦用户明确的核心功能与必要校验，克制拓展未要求的微交互细节。',
  };
}

const STAGE_GUIDANCE = {
  meeting: {
    light: [
      'Scope Profile: LIGHT (single-Dev small app).',
      '- Strictly stick to the core user goal. Keep `inScope` concise (typically 2-4 P0/P1 items).',
      '- Do NOT invent extra features, secondary widgets, fancy confirmation mechanics, undo snackbars, or unrequested latency/performance thresholds.',
      '- Leave unspecified UI micro-interactions open (do not mandate whether editing a date stays on the old date or switches views, or which specific confirmation button pattern is used).',
    ],
    medium: [
      'Scope Profile: MEDIUM (focused core delivery).',
      '- Cover every explicitly stated requirement, role/permission boundary, and core state transition — and stop there.',
      '- Minimize expansion: do NOT invent extra features, extra roles, unrequested confirmation protocols, rapid-click debounce rules, or synthetic failure-injection requirements not requested by the user.',
    ],
  },
  spec: {
    light: [
      'Scope Profile: LIGHT (single-Dev small app).',
      '- Consolidate into 3-6 cohesive `REQ-xxx` clauses (avoid splitting every UI label, badge, empty state, or CSS style into separate REQs).',
      '- Keep `apiRoutes`, `uiFlows`, and `edgeCases` strictly focused on core CRUD/behavior and essential validation/persistence. Do NOT invent unrequested micro-interaction rules.',
    ],
    medium: [
      'Scope Profile: MEDIUM (focused core delivery).',
      '- Keep `requirements` focused on core capabilities, explicit business rules, permissions, and persistence (typically 6-12 cohesive REQs).',
      '- Avoid expanding into unrequested micro-interactions or speculative edge cases not grounded in the user input.',
    ],
  },
  planning: {
    light: [
      'Scope Profile: LIGHT (single-Dev execution).',
      '- This is a small, cohesive app that a single full-stack Dev can build cleanly in one pass without splitting into many micro-layers.',
      '- Return `"executionMode": "single_dev"` at the top level and plan a SINGLE cohesive task `TASK-001` covering backend, frontend, and `tests/app.test.mjs` (up to 8 `writePaths` allowed for this single task).',
      '- Keep the file structure compact (typically 4-6 files: e.g. `src/app.mjs`, `public/index.html`, `public/styles.css`, `public/app.js`, `tests/app.test.mjs`, `README.md`).',
    ],
    medium: [
      'Scope Profile: MEDIUM (modular layered WBS).',
      '- Return `"executionMode": "layered"` and split into focused cohesive tasks (typically 3-8 tasks, each <= 3 `writePaths`), covering only the core requirements without unnecessary scaffolding.',
    ],
    complex: [
      'Scope Profile: COMPLEX (double-diamond multi-module WBS).',
      '- Return `"executionMode": "layered"` and design a double diamond-shaped DAG (typically 6-10 tasks, each <= 3 `writePaths`):',
      '  1) Layer 0 (`"taskRole": "foundation"`): 1 cohesive task establishing shared DB schema, auth/session helpers, and core unit test.',
      '  2) Parallel Backend Layer (`"taskRole": "module"`): 2-3 independent backend domain tasks with STRICTLY DISJOINT `writePaths` (each owning its dedicated unit test; NEVER touching `src/app.mjs`).',
      '  3) Serial Backend Closure (`"taskRole": "integration"`, single-task layer depending on backend modules): `src/app.mjs` + `tests/app.test.mjs` so all HTTP routes and response shapes work and pass unit tests BEFORE frontend begins.',
      '  4) Serial Frontend Shell (`"taskRole": "foundation"`, single-task layer depending on backend closure): thin `public/index.html` (header/nav, login view, and empty per-feature mount containers ONLY) + `public/styles.css` + `public/api.js`.',
      '  5) Parallel Frontend Layer (`"taskRole": "module"`, depending on frontend shell): 2-3 disjoint self-rendering UI feature JS modules (`public/*.js`) that render their own tables, forms, and modals inside their assigned mount containers.',
      '  6) Final Integration (`"taskRole": "integration"`): 1 thin single-Dev task writing `public/app.js` to connect auth/navigation/feature mounts and passing full self-checks + `probe_browser`.',
    ],
  },
  design_review: {
    light: [
      'Scope Profile: LIGHT (single-Dev small app).',
      '- Keep `testMatrix` lean and high-signal (typically 8-16 rows total). Do NOT pad the matrix to 40+ rows or fabricate negative/boundary cases for purely visual/display clauses.',
      '- Focus E2E (`viewport: "desktop"`) rows on 2-3 core user journeys (initial empty/list view, core create/edit/toggle/delete flow, reload persistence and essential form validation).',
      '- NEVER invent unrequested micro-interaction mandates (e.g. forbidding view switch after date edit, requiring rapid double-click delete debounce, or simulating missing CSS classes / mocked frontend network faults). For unspecified interaction details, assert the observable business outcome only.',
    ],
    medium: [
      'Scope Profile: MEDIUM (focused core delivery).',
      '- Keep `testMatrix` focused on core business capabilities, explicit rules, auth/state boundaries, and persistence (typically 16-30 rows). Do NOT inflate with redundant or speculative micro-interaction cases.',
      '- NEVER invent unrequested UI micro-interaction rules (e.g. exact post-edit navigation when unspecified, rapid-click debounce, or synthetic CSS-class-missing checks). Assert business outcomes rather than arbitrary UI implementation preferences.',
    ],
  },
  e2e: {
    light: [
      'Scope Profile: LIGHT (single-Dev small app).',
      '- Plan 2-3 concise, high-value desktop journeys covering the core user flow end to end. Keep steps clean and focused on user-visible business outcomes.',
      '- Do NOT test unrequested micro-interaction preferences (such as whether editing an item date stays on the previous date or navigates to the target date, rapid double-click debounce, or mocked/fault-injected HTTP responses).',
    ],
    medium: [
      'Scope Profile: MEDIUM (focused core delivery).',
      '- Plan 3-5 focused desktop journeys covering the core business capabilities, permissions, and key state transitions requested by the user.',
      '- Do NOT turn unspecified UI preferences (such as post-edit view switching, confirmation widget style, or synthetic CSS/fault injection) into business failures when the underlying user requirement is satisfied.',
    ],
  },
};

export function formatScopeGuidance(profile, stage) {
  const tier = profile?.tier === 'light' ? 'light' : (profile?.tier === 'complex' ? 'complex' : 'medium');
  if (tier === 'complex' && !STAGE_GUIDANCE[stage]?.complex && STAGE_GUIDANCE[stage]?.medium) {
    return ['Scope Profile: COMPLEX (dependency-aware delivery).',
      'Cover each confirmed domain, cross-module contracts and risky interactions. Keep a traceable link to the original clauses. Do not create unrelated requirements.',
      ...STAGE_GUIDANCE[stage].medium.slice(1).filter(line => !line.includes('typically'))].join('\n');
  }
  const lines = STAGE_GUIDANCE[stage]?.[tier] ?? STAGE_GUIDANCE[stage]?.medium;
  return lines ? lines.join('\n') : '';
}

// Advisory only. Never change a saved workflow, user selection or approval gate.
export function suggestWorkflow(requirements = '') {
  const standard = reason => ({ template: 'standard', reason });
  if (requirements.replace(/\s+/gu, '').length > 320) return standard('需求较长，建议先拆解并核对范围。');
  const { signals } = assessScopeProfile({ requirements });
  if (/抢购|秒杀|超卖|库存扣减|锁库存|多人同时|限量|原子操作|race condition|oversell|flash sale/iu.test(requirements)) {
    return standard('涉及共享资源竞争，建议先确认并发与一致性要求。');
  }
  if (signals.hasAuthOrRoles) return standard('涉及账号或权限，需要核对角色边界。');
  if (signals.hasComplexWorkflow || signals.hasMultiModule) return standard('涉及复杂流程或多个模块，建议先确认状态变化和模块依赖。');
  if (/支付|转账|退款|余额|扣款|金额|资金|交易|隐私|个人信息|身份证|医疗|患者|(?<!不)敏感|加密|\b(?:payment|refund|privacy|patient|transfer|sensitive)\b/iu.test(requirements)) {
    return standard('涉及资金或敏感数据，建议先确认风险和验收条件。');
  }
  if (signals.compactLen < 12 || /待定|待确认|暂未|不确定|稍后补充|\btbd\b|？|\?(?![\w.-]+=)/iu.test(requirements)) {
    return standard('需求较短或存在待确认项，建议先讨论范围。');
  }
  return { template: 'fast', reason: '暂未识别复杂流程或敏感数据。若范围已明确，可跳过需求会议与前置设计评审，保留独立验收。' };
}
