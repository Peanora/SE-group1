/**
 * Deterministic CN/EN semantic grounding and conflict analyzer for PRD evidence audit.
 * Evaluates ONLY the claim text (`title` + `requirement`) against real cited `sourceSegments`
 * and explicit `revisionFeedback`. Never uses `sourceBasis` or model paraphrases for self-support.
 */

import {
  PRIVILEGED_ACTORS,
  actorAllowedBySource,
  actorsCompatible,
  clauseAllowsActors,
  detectQuantityComparator,
  extractActorsAndExclusivity,
  extractDataScopes,
  extractOrderingPolicies,
  findDataScopeConflicts,
  findOrderingConflicts,
  stripActorMentions,
  stripNumericBoundNegation,
} from './evidence-semantics.mjs';

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'have', 'has', 'had', 'will', 'would', 'should',
  'could', 'can', 'may', 'might', 'must', 'are', 'was', 'were', 'been', 'being', 'about', 'after', 'before',
  'when', 'where', 'what', 'which', 'while', 'then', 'than', 'only', 'also', 'just', 'very', 'more', 'most',
  'some', 'each', 'every', 'other', 'such', 'their', 'there', 'here', 'they', 'them', 'your', 'our', 'its',
  'able', 'allow', 'allows', 'allowed', 'allowing', 'support', 'supports', 'supported', 'supporting',
  'provide', 'provides', 'provided', 'enable', 'enables', 'enabled', 'need', 'needs', 'needed', 'require',
  'requires', 'required', 'user', 'users', 'system', 'page', 'app', 'application', 'feature', 'features',
  'function', 'item', 'items', 'data', 'info', 'information', 'operation', 'action', 'manage', 'management',
  '支持', '可以', '能够', '进行', '实现', '系统', '用户', '页面', '功能', '提供', '需要', '使用', '管理',
  '操作', '信息', '数据', '以及', '并且', '同时', '或者', '相关', '对应', '基本', '核心', '能力', '模块',
  '通过', '基于', '方式', '规则', '流程', '业务', '需求', '条目', '要求', '允许', '必须', '应当', '应该',
  '负责', '处理', '完成', '针对', '用于', '作为', '包括', '包含', '涉及', '具有', '拥有', '具备',
  '限制', '最多', '最少', '至少', '上限', '下限', '最大', '最小', '不超过', '不少于', '至多', '低于', '高于',
]);

const CJK_GLUE_RE = /[的了着过和与及或并且可能要会可把将对向给在为是有从到以被由按等之中内上下时后前每各个条名人]/gu;

const COLLISION_RESPONSE_RE = /(?:重号|重复编号|冲突)(?:时|后)?(?:要|应)?(?:返回|响应)\s*(?:HTTP\s*)?409\b/iu;
const ACTION_PATTERNS = Object.freeze([
  ['view', /查看|浏览|查阅|查询|查(?=[\u4e00-\u9fff]{1,12}(?:记录|明细|清单))|检索|搜索|筛选|展示|显示|列表|只读|列出|看到|\b(?:view|read|list|browse|search|query|filter|show|display|inspect|get)\b/iu],
  ['create', /新增|创建|添加|发布|提交|录入|新建|登记|报名|预约|加入|下单|\b(?:create|add|new|publish|submit|register|booking|bookings|book\s+(?:a|an|the|slots?|rooms?|seats?|tickets?|events?|equipment|devices?)|post|insert)\b/iu],
  ['edit', /编辑|修改|更新|变更|调整|设置|配置|修订|更改|勾选|切换|\b(?:edit|update|modify|change|set|configure|patch|put|toggle|check\s+off)\b/iu],
  ['delete', /删除|移除|清空|清除|销毁|注销|下架|\b(?:delete|deleting|deletion|remove|removing|destroy|erase|drop|purge|clear)\b/iu],
  ['cancel', /取消|撤销|退订|退回|作废|\b(?:cancel|canceling|cancelling|cancellation|revoke|withdraw|undo)\b/iu],
  ['borrow', /借阅|借出|租借|借用|超借|\b(?:borrow|borrowing|loan|rent)\b/iu],
  ['return_item', /归还|还书|返还|\b(?:return|returning|check\s*in)\b/iu],
  ['approve', /审批|审核|批准|驳回|复核|\b(?:approve|approval|approving|review|audit|vet)\b/iu],
  ['login', /登录|登入|认证|鉴权|会话|\b(?:log\s*in|login|sign\s*in|signin|authenticate|authentication|auth|session)\b/iu],
  ['register_account', /注册|开户|\b(?:sign\s*up|signup|register\s+account|account\s+registration)\b/iu],
  ['permission', /权限|授权|访问控制|越权|\b(?:rbac|permission|permissions|authorize|authorization|access\s+control)\b/iu],
  ['pay', /微信支付|支付宝|支付|付款|缴费|收费|结算|充值|退款|购买|购书|付费|收款|\b(?:wechat\s*pay|alipay|stripe|paypal|pay|payment|payments|billing|charge|refund|purchase|checkout)\b/iu],
  ['export', /导出|下载|打印|生成\s*pdf|\b(?:export|exporting|download|print|pdf|excel|csv)\b/iu],
  ['import', /导入|批量上传|\b(?:import|importing|bulk\s+upload)\b/iu],
  ['notify', /短信|邮件|通知|推送|消息提醒|\b(?:sms|email|e-mail|notify|notification|notifications|push\s+notification|webhook)\b/iu],
  ['share', /分享|转发|\b(?:share|sharing|forward)\b/iu],
  ['comment', /评论|留言|回复|评价|\b(?:comment|comments|reply|rating)\b/iu],
  ['promote', /候补|排队|晋升|转正|提升|派单|分派|\b(?:waitlist|queue|promote|promotion|dispatch)\b/iu],
  ['oauth', /第三方登录|单点登录|微信登录|社交登录|\b(?:oauth|sso|openid|saml)\b/iu],
  ['sync', /云同步|多端同步|\b(?:cloud\s+sync|syncing|synchronize)\b/iu],
  ['upload', /上传|附件|\b(?:upload|uploading|attachment|attachments)\b/iu],
  ['accept_duplicate', /(?:重号|重复编号|冲突)(?:时|后)?(?:要|需|须|应|必须)?(?:明确)?(?:提示并)?(?:拒绝|阻止|不允许|允许)(?=继续|通过|提交|办理|保存|$)|(?:允许|拒绝|禁止|接受)(?:重号|重复编号)(?=通过|提交|办理|保存|$)/u],
  ['empty_input', /(?:允许|禁止|不能|不得|不可|可以)为空/u],
  ['persist', /持久化|落库|存盘|重启.*不丢失|不丢失|零丢失|\b(?:persist|persistent|persistence|sqlite|storage)\b/iu],
]);

// High-signal functional capabilities that must be explicitly grounded when asserted affirmatively.
const EXTRANEOUS_CAPABILITY_ACTIONS = new Set([
  'pay', 'oauth', 'notify', 'export', 'import', 'share', 'sync', 'comment',
  'approve', 'delete', 'login', 'register_account', 'upload', 'promote',
]);

// Mutating/substantive actions that violate an action-only (e.g., view-only / read-only) restriction.
const NON_READ_ACTIONS = new Set([
  'create', 'edit', 'delete', 'cancel', 'borrow', 'return_item', 'approve', 'pay',
  'export', 'import', 'notify', 'share', 'comment', 'promote', 'oauth', 'sync', 'upload',
]);

const ACTION_ONLY_RE = /(?:只可以|只能|只允许|仅可以|仅可|仅能|仅允许|仅支持|只支持|只读|仅供(?:查看|浏览)|只(?:查看|浏览)|\b(?:can\s+only|may\s+only|only\s+(?:view|read|browse|list|search)|read[\s-]?only|exclusively\s+(?:view|read))\b)/iu;

const PERSISTENCE_NO_LOSS_RE = /不丢失|不会丢失|零丢失|不丢|not\s+(?:be\s+)?lost|zero\s+loss/iu;
const FORBID_RE = /(?:严禁|禁止|不得|不可(?:以)?|不能|不允许|不准|不予|阻止|拦截|拒绝|禁用|杜绝|防止|绝不|\b(?:do\s+not|don't|does\s+not|doesn't|must\s+not|mustn't|cannot|can't|may\s+not|should\s+not|shouldn't|not\s+allowed|disallow(?:ed|ing)?|forbid(?:den|ding)?|prohibit(?:ed|ing)?|ban(?:ned|ning)?|prevent(?:ed|ing)?|block(?:ed|ing)?|deny|denied|reject(?:ed|ing)?|disable(?:d|ing)?|never)\b)/iu;
const NEGATED_RE = /(?:不需要|无需|不用|不必|无须|不支持|不提供|不包含|不涉及|不做|不要求|不启用|免(?:登录|注册|认证|鉴权|审批|审核)|无(?:登录|注册|权限|审批|多用户)|\b(?:no\s+need(?:\s+for)?|not\s+needed|not\s+required|don't\s+need|do\s+not\s+need|without\s+(?:login|auth|authentication|approval|registration|permission)|no\s+(?:login|auth|authentication|approval|registration|permission|deletion)|unnecessary|unsupported|not\s+supported|omitted|excluded)\b)/iu;
const AFFIRMATIVE_RE = /(?:允许|可以|可|支持|需要|必须|应当|要求|提供|开放|启用|负责|\b(?:allow|allows|can|may|must|need|needs|require|requires|support|supports|enable|enables|permit|permits|grant|grants|let)\b)/iu;

const CONTRAST_SPLIT_RE = /(?:\s*(?:但是|但|不过|然而|而是|却)\s*|\s+\b(?:but|however|whereas|while|although|except|yet)\b\s+)/iu;
const MULTI_INTENT_SPLIT_RE = /(?:\s*(?:并且|而且|同时|另外|此外|以及|(?:并|和)(?=支持|允许|提供|新增|创建|生成|编辑|修改|删除|导出|导入|发送|推送|接入|开启|启用|集成|实现|购买|支付|要求|禁止|不得|不可|不能|不允许|排|晋升|审批|取消|借阅|归还))\s*|\s+\b(?:and\s+also|as\s+well\s+as|plus|and(?=\s+(?:support|supports|allow|allows|enable|enables|provide|provides|export|exports|import|imports|send|sends|notify|pay|delete|deletes|edit|edits|create|creates|add|adds|approve|approves|cancel|cancels|do\s+not|don't|must\s+not|cannot|forbid|prohibit|prevent)))\b\s+)/iu;

const ID_NOISE_RE = /\b(?:PRD|REQ|SRC|NFR|AC|PER|SCN|TASK|TM|DR|DRF|OI|MOD|SVC|FLOW|CHECK|QUALITY)-\d+\b|\b[RrVv]\d+\b/gu;

const HTTP_STATUS_CODES = new Set([200, 201, 202, 204, 301, 302, 304, 400, 401, 403, 404, 405, 409, 410, 422, 429, 500, 502, 503]);

const UNIT_RULES = Object.freeze([
  [/^(?:字|字符|char|chars|character|characters|word|words)$/u, 'chars', 1],
  [/^(?:ms|毫秒)$/u, 'time', 0.001],
  [/^(?:s|sec|secs|second|seconds|秒)$/u, 'time', 1],
  [/^(?:min|mins|minute|minutes|分|分钟)$/u, 'time', 60],
  [/^(?:h|hr|hrs|hour|hours|小时|时)$/u, 'time', 3600],
  [/^(?:d|day|days|天|日)$/u, 'time', 86400],
  [/^(?:b|byte|bytes|字节)$/u, 'size', 1],
  [/^(?:kb|k)$/u, 'size', 1024],
  [/^(?:mb)$/u, 'size', 1024 * 1024],
  [/^(?:gb|g)$/u, 'size', 1024 * 1024 * 1024],
  [/^(?:%|百分比|percent)$/u, 'percent', 1],
  [/^(?:元|块|rmb|cny|usd|\$|¥)$/u, 'currency', 1],
  [/^(?:位|digits?)$/u, 'length', 1],
  [/^(?:人|名|people|users?|members?|seats?)$/u, 'people', 1],
  [/^(?:次|attempts?|retries|retry|times?)$/u, 'attempts', 1],
  [/^(?:条|个|项|份|本|件|台|笔|张|页|items?|records?|files?|entries|slots?|books?|notes?|tasks?)$/u, 'count', 1],
]);

const CN_DIGIT_MAP = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

function stemEnglish(word) {
  let w = word.toLowerCase();
  if (w.length > 5 && w.endsWith('ing')) w = w.slice(0, -3);
  else if (w.length > 4 && w.endsWith('ied')) w = `${w.slice(0, -3)}y`;
  else if (w.length > 4 && w.endsWith('ed')) w = w.slice(0, -2);
  else if (w.length > 4 && w.endsWith('es')) w = w.slice(0, -2);
  else if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) w = w.slice(0, -1);
  if (w.length > 4 && w.endsWith('e')) w = w.slice(0, -1);
  return w;
}

function cleanMarkdownDecor(text) {
  return String(text || '')
    .replace(/^\s*(?:[#*\-]+\s*|>\s+(?!\d)|\d+[.)]\s+)?(?:REQ-\d+\s*)?/gmu, '')
    .replaceAll('**', '')
    .replaceAll('`', '')
    .trim();
}

export function extractContentTokens(text) {
  const cleaned = cleanMarkdownDecor(text).replace(ID_NOISE_RE, ' ').toLowerCase();
  const tokens = new Set();
  for (const m of cleaned.matchAll(/[a-z][a-z0-9_-]{2,}/gu)) {
    const raw = m[0];
    const stem = stemEnglish(raw);
    if (!STOPWORDS.has(raw) && !STOPWORDS.has(stem) && stem.length >= 3) {
      tokens.add(stem);
    }
  }
  const cjkCleaned = cleaned.replace(CJK_GLUE_RE, ' ');
  for (const m of cjkCleaned.matchAll(/[\u4e00-\u9fa5]{2,}/gu)) {
    const seq = m[0];
    if (seq.length <= 4 && !STOPWORDS.has(seq)) tokens.add(seq);
    for (let i = 0; i < seq.length - 1; i += 1) {
      const bi = seq.slice(i, i + 2);
      if (!STOPWORDS.has(bi)) tokens.add(bi);
    }
  }
  return tokens;
}

function extractActions(text) {
  const actions = [];
  // Resolve only unambiguous code/route syntax. Keep other capability words
  // in the very same clause (such as an additional fee or report export).
  const actionText = text
    .replace(/\bexport\s+(?=(?:default\s+)?(?:async\s+)?(?:const|let|var|function|class|interface|type)\s+[$\w]+)/gu, '')
    .replace(/(?:导出|\bexport)\s*(?:函数\s*)?(?=createApp\s*[(（])/gu, '')
    .replace(/(\/(?:loans?|borrowings?|equipment)\/(?:(?::[\w-]*id|\{[\w-]*id\}|\d+)\/)?)checkout\b/giu, '$1')
    .replace(/取消(?:预约|报名|预订)/gu, '取消')
    .replace(/自助退(?:课|订)?|退课(?!记录)/gu, '自助取消')
    .replace(/约上|直接约(?!定)|约课(?!和|记录)/gu, '预约');
  for (const [name, re] of ACTION_PATTERNS) {
    if (re.test(actionText)) actions.push(name);
  }
  if (COLLISION_RESPONSE_RE.test(actionText) && !actions.includes('accept_duplicate')) actions.push('accept_duplicate');
  return actions;
}

function detectPolarity(text, actorMeta = null) {
  if (actorMeta?.negatedNonActor) return 'allow';
  if (actorMeta?.partialUniversalNeg || actorMeta?.negativeSubject) return 'forbid';
  const stripped = stripNumericBoundNegation(text.replace(PERSISTENCE_NO_LOSS_RE, '持久化'));
  if (COLLISION_RESPONSE_RE.test(stripped)) return 'forbid';
  if (FORBID_RE.test(stripped) || /不让|不许|不可以|没法|不破坏|防(?:并发与)?重复(?:办理|提交|登记)/u.test(stripped)) return 'forbid';
  if (NEGATED_RE.test(stripped)) return 'negated';
  if (AFFIRMATIVE_RE.test(stripped)) return 'allow';
  return 'allow';
}

function normalizeUnit(rawUnit, contextText, value) {
  const u = String(rawUnit || '').toLowerCase().trim();
  for (const [re, category, factor] of UNIT_RULES) {
    if (re.test(u)) return { category, factor };
  }
  if (HTTP_STATUS_CODES.has(value) && /返回|状态|status|http|code|响应|错误|冲突|越权|禁止|reject|return/iu.test(contextText)) {
    return { category: 'http_status', factor: 1 };
  }
  return { category: 'generic', factor: 1 };
}

function parseCnNumber(str) {
  if (str === '十') return 10;
  if (/^[一二两三四五六七八九]$/u.test(str)) return CN_DIGIT_MAP[str];
  const tens = /^([一二三四五六七八九])?十([一二三四五六七八九])?$/u.exec(str);
  if (tens) return (tens[1] ? CN_DIGIT_MAP[tens[1]] : 1) * 10 + (tens[2] ? CN_DIGIT_MAP[tens[2]] : 0);
  return null;
}

// Only distinguish clear noun groups. For ambiguous counts retain the
// conservative token, action and bound checks below.
function countedSubject(suffix) {
  if (/^\s*(?:枚举|状态)/u.test(suffix)) return 'state';
  if (/^\s*(?:工作台|界面|页面|屏幕)/u.test(suffix)) return 'screen';
  if (/^\s*(?:记录|条目|订单|单据)/u.test(suffix)) return 'record';
  return '';
}

function buildQuantityEntry(cleaned, rawMatch, rawNum, rawUnit, idx) {
  const prefix = cleaned.slice(Math.max(0, idx - 22), idx);
  const suffix = cleaned.slice(idx + rawMatch.length, Math.min(cleaned.length, idx + rawMatch.length + 10));
  const windowText = cleaned.slice(Math.max(0, idx - 24), Math.min(cleaned.length, idx + rawMatch.length + 24));
  const { category, factor } = normalizeUnit(rawUnit, windowText, rawNum);
  if (category === 'generic' && rawNum === 0 && /为\s*0|不足|空|empty|zero/iu.test(windowText)) return null;
  return {
    raw: rawMatch.trim(),
    value: Number((rawNum * factor).toFixed(6)),
    category,
    subject: category === 'count' ? countedSubject(suffix) : '',
    comparator: detectQuantityComparator(prefix, suffix),
    strict: /(?:不足|不到|未满|未达|(?<!不|不得|不能)(?:少于|低于|小于|多于|大于|高于|超过)|[<>])\s*$/u.test(prefix),
    contextTokens: extractContentTokens(windowText),
  };
}

function extractQuantities(text) {
  const cleaned = cleanMarkdownDecor(text).replace(ID_NOISE_RE, ' ');
  const quantities = [];
  const numRe = /(\d+(?:\.\d+)?)\s*(%|毫秒|分钟|小时|字节|字符|字|秒|分|天|日|位|人|名|次|条|个|项|份|本|件|台|笔|张|页|元|块|ms|sec|secs|seconds?|mins?|minutes?|hrs?|hours?|days?|bytes?|kb|mb|gb|chars?|characters?|words?|digits?|people|users?|members?|seats?|attempts?|retries|retry|times?|items?|records?|files?|entries|slots?|books?|notes?|tasks?|percent|usd|rmb|cny)?/giu;
  for (const m of cleaned.matchAll(numRe)) {
    const rawNum = Number(m[1]);
    if (!Number.isFinite(rawNum)) continue;
    const entry = buildQuantityEntry(cleaned, m[0], rawNum, m[2], m.index ?? 0);
    if (entry) quantities.push(entry);
  }
  const cnRe = /([一二两三四五六七八九]?十[一二三四五六七八九]?|[一二两三四五六七八九])\s*(条|个|项|次|份|本|人|名|位|分钟|小时|天|秒)/gu;
  for (const m of cleaned.matchAll(cnRe)) {
    const val = parseCnNumber(m[1]);
    if (val === null) continue;
    const entry = buildQuantityEntry(cleaned, m[0], val, m[2], m.index ?? 0);
    if (entry) quantities.push(entry);
  }
  return quantities;
}

// Keep a condition and its consequence in one clause. A comma in
// "库存不足时，禁止下单" must not turn the prohibition into a global rule.
const CONDITION_END = /(?:不够|不足|充足|足够|耗尽|用完|[零一二两三四五六七八九十\d]\s*(?:小时|分钟|秒|天|日))(?:的情况下|时|以内|以下|以上)?$/u;

// Outside the action dictionary, only match the same explicit predicate.
// A shared condition alone cannot establish a different permission.
function modalPredicate(text) {
  return text.match(/(?:允许|可以|禁止|不得|不许|不准|不能|不可|严禁|不让)([\p{Script=Han}]{2,24})$/u)?.[1];
}

function splitSentenceToClauses(sentence) {
  const result = [];
  const commaParts = sentence.split(/[，,]+/u).map(s => s.trim()).filter(Boolean);
  for (const [index, part] of commaParts.entries()) {
    for (const cp of part.split(CONTRAST_SPLIT_RE).map(s => s.trim()).filter(Boolean)) {
      const intentParts = cp.split(MULTI_INTENT_SPLIT_RE)
        .flatMap(piece => piece.split(/(?:并|且)(?=禁用|不破坏|拒绝(?:重号|重复编号))|后(?=(?:不能|不得|允许|禁止|可以)为空)/u))
        .map(s => s.trim()).filter(Boolean);
      for (let i = 0; i < intentParts.length; i += 1) {
        const prev = result.at(-1);
        if (index > 0 && !i && part.startsWith(cp) && prev && CONDITION_END.test(prev.text)
          && !extractActions(prev.text).length && (extractActions(intentParts[i]).length || modalPredicate(intentParts[i]))) {
          prev.text += '，' + intentParts[i];
        } else result.push({ text: intentParts[i], sameSegmentContinuation: i > 0 });
      }
    }
  }
  return result;
}

function buildParsedClause(part, origin, state) {
  const actorMeta = extractActorsAndExclusivity(part.text);
  const explicitActors = actorMeta.actors;
  const actors = explicitActors.length ? explicitActors : state.inheritedActors;
  const actorOnly = explicitActors.length
    ? actorMeta.actorOnly
    : (part.sameSegmentContinuation ? state.inheritedActorOnly : false);
  if (explicitActors.length) {
    state.inheritedActors = explicitActors;
    state.inheritedActorOnly = actorMeta.actorOnly;
  } else if (!part.sameSegmentContinuation) {
    state.inheritedActorOnly = false;
  }

  const tokens = extractContentTokens(part.text);
  const effectiveTokens = tokens.size ? tokens : state.inheritedTokens;
  if (tokens.size) state.inheritedTokens = tokens;
  const predTokens = extractContentTokens(stripActorMentions(part.text));

  return {
    text: part.text,
    origin,
    actors,
    explicitActors,
    actions: extractActions(part.text),
    polarity: detectPolarity(part.text, actorMeta),
    partialUniversalNeg: actorMeta.partialUniversalNeg,
    actionOnly: ACTION_ONLY_RE.test(part.text),
    actorOnly,
    dataScopes: extractDataScopes(part.text),
    orderingPolicies: extractOrderingPolicies(part.text),
    quantities: extractQuantities(part.text),
    tokens: effectiveTokens,
    predicateTokens: predTokens.size ? predTokens : effectiveTokens,
  };
}

function parseClauses(text, origin = 'source') {
  const sentences = String(text || '')
    .replace(/\r\n/gu, '\n')
    .split(/[。！？!?;；\n]+|\.(?!\d)/u)
    .map(s => cleanMarkdownDecor(s))
    .filter(Boolean);

  const clauses = [];
  for (const sentence of sentences) {
    const state = { inheritedActors: [], inheritedActorOnly: false, inheritedTokens: new Set() };
    for (const part of splitSentenceToClauses(sentence)) {
      clauses.push(buildParsedClause(part, origin, state));
    }
  }
  return clauses;
}

function isNegativePolarity(polarity) {
  return polarity === 'forbid' || polarity === 'negated';
}

function setsOverlap(a, b) {
  for (const v of a) {
    if (b.has(v)) return true;
  }
  return false;
}

function countOverlap(a, b) {
  let n = 0;
  for (const v of a) {
    if (b.has(v)) n += 1;
  }
  return n;
}

function shareTopicOrAction(claimClause, sourceClause) {
  const sharedActions = claimClause.actions.filter(a => sourceClause.actions.includes(a));
  const sharedTokens = countOverlap(claimClause.tokens, sourceClause.tokens);
  if (sharedActions.length > 0 && sharedTokens > 0) return true;
  if (sharedActions.length > 0 && (claimClause.tokens.size <= 2 || sourceClause.tokens.size <= 2)) return true;
  return sharedTokens >= 2;
}

function clauseSatisfiesPolarity(claimClause, refClause, claimNeg) {
  if (isNegativePolarity(refClause.polarity) !== claimNeg) return false;
  if (!claimNeg) return clauseAllowsActors(claimClause.actors, refClause);
  if (refClause.partialUniversalNeg) {
    return claimClause.partialUniversalNeg || claimClause.actors.includes('all_users');
  }
  return true;
}

function clauseOpposesPolarity(claimClause, refClause, claimNeg) {
  if (isNegativePolarity(refClause.polarity) === claimNeg) return false;
  if (!claimNeg && refClause.partialUniversalNeg) {
    return claimClause.actors.includes('all_users');
  }
  return true;
}

function resourceState(text) {
  const match = text.match(/([\p{Script=Han}]{1,2})(不够|不足(?!\s*[\d一二两三四五六七八九十])|耗尽|用完|充足|足够)/u);
  if (!match) return null;
  return match[1] + (/充足|足够/u.test(match[2]) ? ':sufficient' : ':insufficient');
}

function timeRule(clause) {
  if (clause.quantities.length !== 1 || (!clause.actions.length && !modalPredicate(clause.text))) return null;
  const [q] = clause.quantities;
  if (q.category !== 'time') return null;
  if (q.comparator === 'max' || q.comparator === 'min') return q;
  return /(?:离|距|还有|剩余|恰好|正好|提前)|^\d/u.test(clause.text) ? q : null;
}

function coversTime(rule, claim) {
  if (claim.comparator === 'max' || claim.comparator === 'min') {
    return claim.comparator === rule.comparator && claim.value === rule.value && claim.strict === rule.strict;
  }
  if (rule.comparator === 'max') return claim.value < rule.value || (!rule.strict && claim.value === rule.value);
  if (rule.comparator === 'min') return claim.value > rule.value || (!rule.strict && claim.value === rule.value);
  return rule.value === claim.value;
}

function conditionalEvidence(claim, pool) {
  const quantity = timeRule(claim);
  const state = resourceState(claim.text);
  if (!quantity && !state) return null;
  const predicate = !claim.actions.length && modalPredicate(claim.text);
  const candidates = pool.filter(sc => actorsCompatible(claim.actors, sc.actors)
    && (predicate ? predicate === modalPredicate(sc.text) : claim.actions.some(action => sc.actions.includes(action))));
  if (predicate && !candidates.length) return { unsupported: true };
  if (quantity) {
    const rules = candidates.filter(sc => timeRule(sc));
    if (!rules.length) return null;
    const matches = rules.filter(sc => coversTime(timeRule(sc), quantity));
    return { matches, quantity, rules };
  }
  const matches = candidates.filter(sc => state === resourceState(sc.text));
  if (matches.length) return { matches };
  return candidates.some(sc => resourceState(sc.text)) ? { unsupported: true } : null;
}

function findPolarityConflicts(claimClause, referenceClauses, revisionClauses) {
  const conflicts = [];
  const claimNeg = isNegativePolarity(claimClause.polarity);

  for (const action of (claimClause.actions.length ? claimClause.actions : [null])) {
    const candidates = referenceClauses.filter(sc => (
      (!action || sc.actions.includes(action))
      && (action || countOverlap(claimClause.tokens, sc.tokens) >= 2)
      && actorsCompatible(claimClause.actors, sc.actors)
      && shareTopicOrAction(claimClause, sc)
    ));
    if (!candidates.length) continue;
    if (candidates.some(sc => clauseSatisfiesPolarity(claimClause, sc, claimNeg))) continue;

    const opposing = candidates.find(sc => clauseOpposesPolarity(claimClause, sc, claimNeg));
    if (!opposing) continue;

    const overriddenByRevision = revisionClauses.some(rc => (
      (!action || rc.actions.includes(action))
      && actorsCompatible(claimClause.actors, rc.actors)
      && clauseSatisfiesPolarity(claimClause, rc, claimNeg)
      && shareTopicOrAction(claimClause, rc)
    ));
    if (overriddenByRevision) continue;

    conflicts.push({
      kind: 'polarity_conflict',
      message: claimNeg
        ? `条目条款「${claimClause.text}」否定/禁止了原文明确要求的「${opposing.text}」。`
        : `条目条款「${claimClause.text}」允许/开启了原文明确禁止或排除的「${opposing.text}」。`,
      claimClause: claimClause.text,
      sourceClause: opposing.text,
      details: { action, claimPolarity: claimClause.polarity, sourcePolarity: opposing.polarity },
    });
    break;
  }
  return conflicts;
}

function findActionExclusivityConflicts(claimClause, referenceClauses, revisionClauses) {
  const conflicts = [];
  if (isNegativePolarity(claimClause.polarity)) return conflicts;
  const allAffirmativeRef = [...referenceClauses, ...revisionClauses].filter(sc => !isNegativePolarity(sc.polarity));

  for (const sc of referenceClauses) {
    if (!sc.actionOnly || isNegativePolarity(sc.polarity)) continue;
    if (!actorsCompatible(claimClause.actors, sc.actors)) continue;
    if (!setsOverlap(claimClause.tokens, sc.tokens) && (claimClause.tokens.size || sc.tokens.size)) continue;

    const extraActions = claimClause.actions.filter(a => (
      NON_READ_ACTIONS.has(a)
      && !sc.actions.includes(a)
      && !allAffirmativeRef.some(other => (
        other !== sc
        && other.actions.includes(a)
        && actorsCompatible(claimClause.actors, other.actors)
        && shareTopicOrAction(claimClause, other)
      ))
    ));
    if (extraActions.length) {
      conflicts.push({
        kind: 'permission_conflict',
        message: `条目条款「${claimClause.text}」超出了原文「${sc.text}」的权限限定（仅允许 ${sc.actions.join('/') || '限定操作'}，新增 ${extraActions.join('/')}）。`,
        claimClause: claimClause.text,
        sourceClause: sc.text,
        details: { allowedActions: sc.actions, extraActions },
      });
      break;
    }
  }
  return conflicts;
}

function findActionActorConflict(claimClause, referenceClauses, revisionClauses) {
  for (const action of claimClause.actions) {
    if (action === 'persist') continue;
    const allActionRef = referenceClauses.filter(sc => !isNegativePolarity(sc.polarity) && sc.actions.includes(action));
    if (!allActionRef.length) continue;

    const topicMatchedRef = allActionRef.filter(sc => (
      setsOverlap(claimClause.predicateTokens, sc.predicateTokens) || sc.predicateTokens.size <= 2
    ));
    const matchingRef = topicMatchedRef.length
      ? topicMatchedRef
      : (allActionRef.every(sc => sc.actors.length > 0) ? allActionRef : []);
    if (!matchingRef.length) continue;

    const matchingRev = revisionClauses.filter(rc => !isNegativePolarity(rc.polarity) && rc.actions.includes(action));
    const allowedByAny = [...matchingRef, ...matchingRev].some(sc => (
      claimClause.actors.every(ca => actorAllowedBySource(ca, sc.actors, sc.actorOnly))
    ));
    if (allowedByAny) continue;

    const restrictedRef = matchingRef.find(sc => sc.actorOnly || sc.actors.some(a => PRIVILEGED_ACTORS.has(a)));
    const concreteMismatch = matchingRef.every(sc => sc.actors.length > 0)
      && claimClause.actors.some(ca => ca !== 'user_generic');
    if (restrictedRef || concreteMismatch) {
      const targetRef = restrictedRef || matchingRef[0];
      if (action === 'view' && !matchingRef.some(sc => sc.actorOnly)) {
        return {
          kind: 'unsupported_intent',
          message: '原文未明确支持该角色查看这些数据，请核对授权范围。',
          claimClause: claimClause.text, sourceClause: targetRef.text,
        };
      }
      return {
        kind: 'actor_conflict',
        message: `条目条款「${claimClause.text}」的主体角色（${claimClause.actors.join('/')}）与原文「${targetRef.text}」的角色权限限定（${targetRef.actors.join('/')}）冲突。`,
        claimClause: claimClause.text,
        sourceClause: targetRef.text,
        details: { action, claimActors: claimClause.actors, sourceActors: targetRef.actors },
      };
    }
  }
  return null;
}

function findPredicateActorConflict(claimClause, referenceClauses, revisionClauses) {
  if (!claimClause.predicateTokens.size || !claimClause.actors.some(a => a !== 'user_generic')) return null;
  const minOverlap = claimClause.predicateTokens.size <= 2 ? claimClause.predicateTokens.size : 2;
  const coveringRef = referenceClauses.filter(sc => (
    !isNegativePolarity(sc.polarity)
    && countOverlap(claimClause.predicateTokens, sc.predicateTokens) >= minOverlap
  ));
  if (!coveringRef.length) return null;

  const allowedByAny = [...coveringRef, ...revisionClauses.filter(rc => !isNegativePolarity(rc.polarity))]
    .some(sc => (
      countOverlap(claimClause.predicateTokens, sc.predicateTokens) >= minOverlap
      && claimClause.actors.every(ca => actorAllowedBySource(ca, sc.actors, sc.actorOnly))
    ));
  if (allowedByAny) return null;

  const concreteRef = coveringRef.find(sc => sc.actors.length > 0);
  if (!concreteRef) return null;
  return {
    kind: 'actor_conflict',
    message: `条目条款「${claimClause.text}」的主体角色（${claimClause.actors.join('/')}）与原文「${concreteRef.text}」的主体动作归属（${concreteRef.actors.join('/')}）冲突。`,
    claimClause: claimClause.text,
    sourceClause: concreteRef.text,
    details: { action: null, claimActors: claimClause.actors, sourceActors: concreteRef.actors },
  };
}

function findActorRoleConflicts(claimClause, referenceClauses, revisionClauses) {
  if (isNegativePolarity(claimClause.polarity) || !claimClause.actors.length) return [];
  const actionConflict = findActionActorConflict(claimClause, referenceClauses, revisionClauses);
  if (actionConflict) return [actionConflict];
  const predicateConflict = findPredicateActorConflict(claimClause, referenceClauses, revisionClauses);
  return predicateConflict ? [predicateConflict] : [];
}

function sameQuantityKind(qc, qs) {
  return qc.category === qs.category && (!qc.subject || !qs.subject || qc.subject === qs.subject);
}

function quantitiesCompatibleContext(qc, qs, claimClause, sourceClause) {
  if (!sameQuantityKind(qc, qs)) return false;
  if (qc.subject === 'state' && qs.subject === 'state' && /枚举/u.test(claimClause.text + sourceClause.text)) return true;
  if (setsOverlap(qc.contextTokens, qs.contextTokens)) return true;
  if (setsOverlap(claimClause.tokens, sourceClause.tokens)) return true;
  return claimClause.actions.some(a => sourceClause.actions.includes(a));
}

function boundsDiffer(a, b) {
  const isBound = q => q.comparator === 'min' || q.comparator === 'max';
  return isBound(a) && isBound(b) && (a.comparator !== b.comparator || a.strict !== b.strict);
}

function findQuantityConflicts(claimClause, referenceClauses, revisionClauses) {
  const conflicts = [];
  for (const qc of claimClause.quantities) {
    const revMatches = revisionClauses.flatMap(rc => rc.quantities.map(qr => ({ clause: rc, q: qr })))
      .filter(({ clause, q }) => quantitiesCompatibleContext(qc, q, claimClause, clause));
    if (revMatches.some(({ q }) => q.value === qc.value && !boundsDiffer(q, qc))) {
      continue;
    }

    const refPool = revMatches.length
      ? revMatches
      : referenceClauses.flatMap(sc => sc.quantities.map(qs => ({ clause: sc, q: qs })))
        .filter(({ clause, q }) => quantitiesCompatibleContext(qc, q, claimClause, clause));
    if (!refPool.length) continue;

    const exactMatch = refPool.find(({ q }) => q.value === qc.value);
    if (exactMatch) {
      if (boundsDiffer(exactMatch.q, qc)) {
        conflicts.push({
          kind: 'quantity_conflict',
          message: `条目条款「${claimClause.text}」与原文「${exactMatch.clause.text}」的边界方向或等号范围不一致。`,
          claimClause: claimClause.text,
          sourceClause: exactMatch.clause.text,
          details: { claimQuantity: qc.raw, sourceQuantity: exactMatch.q.raw, claimComparator: qc.comparator, sourceComparator: exactMatch.q.comparator },
        });
      }
      continue;
    }

    const refSample = refPool[0];
    conflicts.push({
      kind: 'quantity_conflict',
      message: `条目条款「${claimClause.text}」的数值「${qc.raw}」与原文「${refSample.clause.text}」中的「${refSample.q.raw}」冲突。`,
      claimClause: claimClause.text,
      sourceClause: refSample.clause.text,
      details: { claimQuantity: qc.raw, sourceQuantity: refSample.q.raw, category: qc.category },
    });
  }
  return conflicts;
}

function resolveMatchedBy(claimTokens, matchedActions, sourceTokens, revisionTokens) {
  const inSource = [...claimTokens].some(t => sourceTokens.has(t));
  const inRev = [...claimTokens].some(t => revisionTokens.has(t));
  if (inSource && inRev) return 'source_and_revision';
  if (inRev) return 'revision';
  if (inSource || matchedActions.length) return 'source';
  return 'none';
}

function countMatchedQuantities(claimClause, refQuantities) {
  let matched = 0;
  for (const qc of claimClause.quantities) {
    if (refQuantities.some(rq => sameQuantityKind(qc, rq) && rq.value === qc.value)) {
      matched += 1;
    }
  }
  return matched;
}

function countMatchedOrderings(claimClause, refOrderings) {
  let matched = 0;
  for (const op of claimClause.orderingPolicies) {
    if (refOrderings.some(ro => ro.dimension === op.dimension && ro.value === op.value)) {
      matched += 1;
    }
  }
  return matched;
}

function countMatchedConcreteActors(claimClause, corpusActors) {
  let matched = 0;
  for (const actor of claimClause.explicitActors) {
    if (actor === 'user_generic' || actor === 'all_users') continue;
    if (corpusActors.has(actor)) matched += 1;
  }
  return matched;
}

function detectCrossClauseActorStitch(claimClause, corpus) {
  if (isNegativePolarity(claimClause.polarity)) return false;
  const hasConcreteActor = claimClause.actors.some(a => a !== 'user_generic' && a !== 'all_users');
  if (!hasConcreteActor || !claimClause.predicateTokens.size) return false;
  const incompatibleExists = corpus.allRefClauses.some(sc => (
    sc.actors.length > 0 && !clauseAllowsActors(claimClause.actors, sc)
  ));
  if (!incompatibleExists) return false;

  const compatible = corpus.allRefClauses.filter(sc => (
    sc.actors.length === 0 || clauseAllowsActors(claimClause.actors, sc)
  ));
  const compatTokens = new Set(compatible.flatMap(sc => [...sc.predicateTokens]));
  const compatActions = new Set(compatible.flatMap(sc => sc.actions));
  const hasPredMatch = setsOverlap(claimClause.predicateTokens, compatTokens);
  const hasActMatch = claimClause.actions.some(a => compatActions.has(a));
  return !hasPredMatch && !hasActMatch;
}

function evaluateClauseSupport(claimClause, corpus) {
  const { corpusTokens, corpusActions, corpusActors, sourceTokens, revisionTokens, refQuantities, refOrderings } = corpus;
  const extraCapabilities = !isNegativePolarity(claimClause.polarity)
    ? claimClause.actions.filter(a => EXTRANEOUS_CAPABILITY_ACTIONS.has(a) && !corpusActions.has(a))
    : [];

  const matchedTokens = [...claimClause.tokens].filter(t => corpusTokens.has(t));
  const matchedActions = claimClause.actions.filter(a => corpusActions.has(a));
  const matchedQuantities = countMatchedQuantities(claimClause, refQuantities);
  const matchedOrderings = countMatchedOrderings(claimClause, refOrderings);
  const concreteActors = claimClause.explicitActors.filter(a => a !== 'user_generic' && a !== 'all_users');
  const matchedActors = countMatchedConcreteActors(claimClause, corpusActors);
  const totalSignals = claimClause.tokens.size + claimClause.actions.length
    + claimClause.quantities.length + claimClause.orderingPolicies.length + concreteActors.length;
  const matchedSignals = matchedTokens.length + matchedActions.length
    + matchedQuantities + matchedOrderings + matchedActors;
  const supportScore = totalSignals > 0 ? Number((matchedSignals / totalSignals).toFixed(3)) : 0;
  const matchedBy = resolveMatchedBy(claimClause.tokens, matchedActions, sourceTokens, revisionTokens);

  if (extraCapabilities.length) {
    return {
      status: 'unsupported',
      supportScore,
      matchedBy,
      reason: {
        kind: 'extraneous_addition',
        message: `条目条款「${claimClause.text}」新增了原文与修订意见均未提及的功能能力（${extraCapabilities.join('、')}）。`,
        claimClause: claimClause.text,
        details: { extraCapabilities, supportScore },
      },
    };
  }

  if (detectCrossClauseActorStitch(claimClause, corpus)) {
    return {
      status: 'unsupported',
      supportScore: 0,
      matchedBy: 'none',
      reason: {
        kind: 'unsupported_intent',
        message: `条目条款「${claimClause.text}」将不同分句的主体与动作跨分句拼凑，原文中该角色缺少对应动作支持。`,
        claimClause: claimClause.text,
        details: { supportScore: 0, crossClauseStitch: true },
      },
    };
  }

  if (matchedSignals === 0 || ungroundedConstraint(claimClause, corpus)) {
    return {
      status: 'unsupported',
      supportScore: 0,
      matchedBy: 'none',
      reason: {
        kind: 'unsupported_intent',
        message: `条目条款「${claimClause.text}」在引用原文与修订意见中缺少语义支持。`,
        claimClause: claimClause.text,
        details: { supportScore: 0 },
      },
    };
  }

  const unmatchedTokenCount = claimClause.tokens.size - matchedTokens.length;
  if (supportScore < 0.25 && unmatchedTokenCount >= 3) {
    return {
      status: 'unsupported',
      supportScore,
      matchedBy,
      reason: {
        kind: 'unsupported_intent',
        message: `条目条款「${claimClause.text}」与引用原文重合度过低（${Math.round(supportScore * 100)}%），包含大量原文未支持的语义。`,
        claimClause: claimClause.text,
        details: { supportScore, unmatchedTokenCount },
      },
    };
  }

  if (supportScore < 0.42 && unmatchedTokenCount >= 4) {
    return {
      status: 'uncertain',
      supportScore,
      matchedBy,
      reason: {
        kind: 'partial_support',
        message: `条目条款「${claimClause.text}」仅部分与原文对应（${Math.round(supportScore * 100)}%），包含未确认细节，需人工核对。`,
        claimClause: claimClause.text,
        details: { supportScore, unmatchedTokenCount },
      },
    };
  }

  return { status: 'supported', supportScore, matchedBy, reason: null };
}

// A short continuation such as "不能为空" often inherits every token from
// its subject. Matching the subject alone cannot prove a new constraint.
function ungroundedConstraint(claim, corpus) {
  const rules = ['empty_input', 'accept_duplicate'];
  return rules.some(action => claim.actions.includes(action)
    && !corpus.allRefClauses.some(sc => sc.actions.includes(action)));
}

const SEMANTIC_HELPERS = Object.freeze({
  isNegativePolarity,
  shareTopicOrAction,
  setsOverlap,
});

function collectClauseConflicts(clause, sourceClauses, revisionClauses) {
  return [
    ...findPolarityConflicts(clause, sourceClauses, revisionClauses),
    ...findActionExclusivityConflicts(clause, sourceClauses, revisionClauses),
    ...findActorRoleConflicts(clause, sourceClauses, revisionClauses),
    ...findDataScopeConflicts(clause, sourceClauses, revisionClauses, SEMANTIC_HELPERS),
    ...findOrderingConflicts(clause, sourceClauses, revisionClauses, SEMANTIC_HELPERS),
    ...findQuantityConflicts(clause, sourceClauses, revisionClauses),
  ];
}

function collectTitleIssues(titleText, requirementText, sourceClauses, revisionClauses, corpusActions) {
  const title = cleanMarkdownDecor(titleText);
  if (!title || title === cleanMarkdownDecor(requirementText)) return [];
  const titleClauses = parseClauses(title, 'claim');
  const reqActions = new Set(extractActions(requirementText));
  const reasons = [];

  for (const tc of titleClauses) {
    reasons.push(...collectClauseConflicts(tc, sourceClauses, revisionClauses));
    if (!isNegativePolarity(tc.polarity)) {
      const extraInTitle = tc.actions.filter(a => (
        EXTRANEOUS_CAPABILITY_ACTIONS.has(a) && !corpusActions.has(a) && !reqActions.has(a)
      ));
      if (extraInTitle.length) {
        reasons.push({
          kind: 'extraneous_addition',
          message: `条目标题「${title}」包含原文未提及的附加能力（${extraInTitle.join('、')}）。`,
          claimClause: tc.text,
          details: { extraCapabilities: extraInTitle, inTitle: true },
        });
      }
    }
  }
  return reasons;
}

const CONFLICT_KINDS = new Set([
  'polarity_conflict',
  'permission_conflict',
  'actor_conflict',
  'scope_conflict',
  'order_conflict',
  'quantity_conflict',
]);

function resolveAggregateStatus(clauseResults, titleIssues) {
  const allReasons = [...clauseResults.flatMap(c => c.reasons), ...titleIssues];
  if (allReasons.some(r => CONFLICT_KINDS.has(r.kind))) return { status: 'conflicted', reasons: allReasons };
  if (allReasons.some(r => r.kind === 'extraneous_addition' || r.kind === 'unsupported_intent')) {
    return { status: 'unsupported', reasons: allReasons };
  }
  if (allReasons.some(r => r.kind === 'partial_support')) return { status: 'needs_review', reasons: allReasons };
  return { status: 'verified', reasons: [] };
}

function buildEmptyResult(status, citedSourceIds, kind, message) {
  return {
    status,
    verified: false,
    basis: 'none',
    citedSourceIds,
    usedSourceBasisForVerification: false,
    reasons: [{ kind, message }],
    clauses: [],
  };
}

function resolveOverallBasis(clauseResults) {
  const usedSource = clauseResults.some(c => c.matchedBy === 'source' || c.matchedBy === 'source_and_revision');
  const usedRevision = clauseResults.some(c => c.matchedBy === 'revision' || c.matchedBy === 'source_and_revision');
  if (usedSource && usedRevision) return 'source_and_revision';
  if (usedRevision) return 'revision';
  return usedSource ? 'source' : 'none';
}

function buildReferenceCorpus(sourceText, revText) {
  const sourceClauses = parseClauses(sourceText, 'source');
  const revisionClauses = parseClauses(revText, 'revision');
  const allRefClauses = [...sourceClauses, ...revisionClauses];
  const sourceTokens = extractContentTokens(sourceText);
  const revisionTokens = extractContentTokens(revText);
  return {
    sourceClauses,
    revisionClauses,
    allRefClauses,
    sourceTokens,
    revisionTokens,
    corpusTokens: new Set([...sourceTokens, ...revisionTokens]),
    corpusActions: new Set([...extractActions(sourceText), ...extractActions(revText)]),
    corpusActors: new Set(allRefClauses.flatMap(c => c.actors)),
    refQuantities: allRefClauses.flatMap(c => c.quantities),
    refOrderings: allRefClauses.flatMap(c => c.orderingPolicies),
  };
}

function evaluateSingleClause(clause, corpus) {
  const { sourceClauses, revisionClauses } = corpus;
  const scope = conditionalEvidence(clause, corpus.allRefClauses);
  const conflicts = scope ? conditionalConflicts(clause, scope) : collectClauseConflicts(clause, sourceClauses, revisionClauses);
  const support = evaluateClauseSupport(clause, corpus);
  const reasons = [...conflicts, ...(support.reason ? [support.reason] : [])];
  const conflictKinds = conflicts.map(c => c.kind).filter(kind => CONFLICT_KINDS.has(kind));
  const hasMissingSupport = reasons.some(r => r.kind === 'unsupported_intent' || r.kind === 'extraneous_addition');
  return {
    text: clause.text,
    status: conflictKinds.length ? 'conflicted' : hasMissingSupport ? 'unsupported' : reasons.length ? 'uncertain' : support.status,
    matchedBy: support.matchedBy,
    supportScore: support.supportScore,
    conflictKinds,
    reasons,
  };
}

function conditionalConflicts(clause, { matches, quantity, rules, unsupported }) {
  if (unsupported) return [{ kind: 'unsupported_intent',
    message: '引用依据未支持该条件与动作的组合。', claimClause: clause.text }];
  if (!matches.length) {
    const point = ['none', 'exact'].includes(quantity.comparator);
    return [{
      kind: point ? 'partial_support' : 'quantity_conflict',
      message: point ? '引用的时间条件未覆盖该时刻，请明确边界规则。' : '时间条件的范围或等号边界和引用依据不一致。',
      claimClause: clause.text, sourceClause: rules[0].text,
    }];
  }
  // An explicit revision only supersedes the rule for its own interval.
  const revisions = matches.filter(c => c.origin === 'revision');
  const refs = revisions.length ? revisions : matches;
  const compared = quantity
    ? refs.map(sc => ({ ...sc, quantities: [] }))
    : refs;
  return collectClauseConflicts(clause, compared, []);
}

function normalizeReferenceInputs(citedSegments, revisionFeedback) {
  const citedSourceIds = citedSegments.map(s => s.id);
  const sourceText = citedSegments.map(s => (s ? s.text || '' : '')).join('\n').trim();
  const revText = revisionFeedback ? String(revisionFeedback).trim() : '';
  return { citedSourceIds, sourceText, revText };
}

function resolveClaimFields(item) {
  const safe = item && typeof item === 'object' ? item : {};
  const title = typeof safe.title === 'string' ? safe.title : '';
  const requirement = typeof safe.requirement === 'string' ? safe.requirement : '';
  return { title, requirement, body: (requirement || title).trim() };
}

/**
 * Evaluate semantic grounding of a single PRD item against ONLY its real cited sourceSegments
 * and explicit Product Owner revisionFeedback (never `item.sourceBasis`).
 *
 * @param {{ item: Object, citedSegments?: Array<{id: string, text: string}>, revisionFeedback?: string|null }} input
 */
export function evaluateItemEvidenceSupport({ item, citedSegments = [], revisionFeedback = null }) {
  const { citedSourceIds, sourceText, revText } = normalizeReferenceInputs(citedSegments, revisionFeedback);
  if (!sourceText && !revText) {
    return buildEmptyResult('unverified', citedSourceIds, 'missing_citation', '缺少有效的原文证据段落内容，无法核验。');
  }

  const corpus = buildReferenceCorpus(sourceText, revText);
  if (!corpus.corpusTokens.size && !corpus.corpusActions.size) {
    return buildEmptyResult('unsupported', citedSourceIds, 'unsupported_intent', '引用原文不包含可核验的语义内容。');
  }

  const claim = resolveClaimFields(item);
  const claimClauses = parseClauses(claim.body, 'claim');
  if (!claimClauses.length) {
    return buildEmptyResult('unsupported', citedSourceIds, 'unsupported_intent', '需求条目缺少可核验的需求陈述。');
  }

  const clauseResults = claimClauses.map(clause => evaluateSingleClause(clause, corpus));
  const titleIssues = collectTitleIssues(
    claim.title,
    claim.requirement,
    corpus.sourceClauses,
    corpus.revisionClauses,
    corpus.corpusActions,
  );
  const { status, reasons } = resolveAggregateStatus(clauseResults, titleIssues);
  return {
    status,
    verified: status === 'verified',
    basis: resolveOverallBasis(clauseResults),
    citedSourceIds,
    usedSourceBasisForVerification: false,
    reasons,
    clauses: clauseResults.map(({ text, status: cStatus, matchedBy, supportScore, conflictKinds }) => ({
      text,
      status: cStatus,
      matchedBy,
      supportScore,
      conflictKinds,
    })),
  };
}
