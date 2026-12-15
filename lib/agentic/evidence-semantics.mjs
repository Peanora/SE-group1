/**
 * Modular semantic extractors and constraint conflict analyzers for PRD evidence grounding:
 * - Granular role/actor extraction, exclusivity (`Only <role>`), universal/non-role negation
 * - Resource ownership / data scope (`self_only`, `group_scope`, `others_scope`, `all_scope`)
 * - Ordering / queue discipline (`fifo`, `lifo`, `priority`, `random`) & sort direction (`asc`, `desc`)
 * - Numeric bound negation stripping & comparator direction detection
 */

const ACTOR_PATTERNS = Object.freeze([
  ['all_users', /所有用户|全部用户|所有人|全部人|全员|全体用户|全体人员|全体成员|任何人|任意用户|人人|所有角色|不限角色|\b(?:all\s+users?|any\s+users?|anyone|anybody|everyone|everybody|all\s+roles?|all\s+members?|all\s+staff|any\s+role)\b/iu],
  ['admin', /超级管理员|系统管理员|后台管理员|管理员|运营人员|运营|\b(?:super\s*admins?|administrators?|admins?)\b/iu],
  ['approver', /审核员|审批人|审批员|复核员|版主|\b(?:approvers?|reviewers?|moderators?)\b/iu],
  ['dispatcher', /调度员|派单员|操作员|\b(?:dispatchers?|operators?)\b/iu],
  ['owner', /所有者|拥有者|创建者|创建人|发起人|作者|属主|房东|店主|群主|本人(?=(?:可|可以|能|能够|有权|负责|编辑|修改|删除|操作|查看))|\b(?:owners?|creators?|authors?|initiators?|organizers?|hosts?|landlords?)\b/iu],
  ['teacher', /老师|教师|讲师|教授|导师|班主任|教员|助教|\b(?:teachers?|instructors?|professors?|lecturers?|mentors?|tutors?)\b/iu],
  ['student', /学生|学员|同学|研究生|本科生|考生|\b(?:students?|learners?|pupils?|trainees?|candidates?)\b/iu],
  ['parent', /家长|监护人|\b(?:parents?|guardians?)\b/iu],
  ['doctor', /主治医师|医生|医师|大夫|\b(?:doctors?|physicians?)\b/iu],
  ['nurse', /护士|护理人员|\b(?:nurses?)\b/iu],
  ['patient', /患者|病人|就诊人|\b(?:patients?)\b/iu],
  ['buyer', /买家|购买者|购票人|下单人|消费者|\b(?:buyers?|purchasers?|shoppers?|consumers?)\b/iu],
  ['seller', /卖家|商家|商户|供应商|卖方|\b(?:sellers?|merchants?|vendors?|suppliers?)\b/iu],
  ['customer', /客户|顾客|委托人|\b(?:customers?|clients?)\b/iu],
  ['support_agent', /客服人员|客服|坐席|售后人员|\b(?:support\s+agents?|customer\s+service)\b/iu],
  ['manager', /部门经理|项目经理|经理|主管|负责人|领导|店长|院长|校长|\b(?:managers?|supervisors?|directors?|principals?)\b/iu],
  ['employee', /工作人员|员工|职员|雇员|同事|\b(?:employees?|staff|workers?)\b/iu],
  ['experimenter', /普通实验员|实验员|研究员|化验员|\b(?:experimenters?|researchers?)\b/iu],
  ['editor', /编辑员|编辑人员|内容编辑|\b(?:editors?)\b/iu],
  ['reader', /读者|阅览者|观众|参会者|参与者|\b(?:readers?|viewers?|attendees?|participants?)\b/iu],
  ['driver', /司机|驾驶员|骑手|配送员|\b(?:drivers?|couriers?|riders?)\b/iu],
  ['passenger', /乘客|旅客|\b(?:passengers?|travelers?)\b/iu],
  ['tenant', /租客|房客|\b(?:tenants?|renters?)\b/iu],
  ['auditor', /审计员|稽核员|财务|会计|\b(?:auditors?|accountants?)\b/iu],
  ['developer', /开发者|开发人员|工程师|程序员|\b(?:developers?|engineers?)\b/iu],
  ['guest', /普通访客|访客|游客|未登录用户|匿名用户|匿名|陌生人|\b(?:guests?|visitors?|anonymous(?:\s+users?)?|unauthenticated(?:\s+users?)?)\b/iu],
  ['member', /普通用户|普通成员|注册用户|一般用户|已登录用户|会员|成员|\b(?:regular\s+users?|normal\s+users?|standard\s+users?|registered\s+users?|logged[\s-]in\s+users?|members?)\b/iu],
  ['user_generic', /(?<![普通匿名注册未登录已登录所有全部任意全体一般其他])用户|\b(?<!(?:regular|normal|standard|registered|logged[\s-]in|all|any|anonymous|unauthenticated|other)\s)users?\b/iu],
]);

export const PRIVILEGED_ACTORS = new Set([
  'admin', 'approver', 'dispatcher', 'owner', 'manager', 'auditor',
]);

const GENERIC_USER_SUBTYPES = new Set([
  'member', 'guest', 'student', 'teacher', 'parent', 'doctor', 'nurse', 'patient',
  'buyer', 'seller', 'customer', 'employee', 'experimenter', 'reader', 'driver',
  'passenger', 'tenant', 'developer', 'owner',
]);

const NON_ACTOR_EN_WORDS = new Set([
  'the', 'this', 'that', 'these', 'those', 'there', 'here', 'and', 'but', 'yet', 'nor', 'for',
  'not', 'only', 'also', 'just', 'even', 'still', 'never', 'always', 'then', 'thus', 'hence',
  'however', 'whereas', 'while', 'although', 'though', 'except', 'unless', 'until', 'after',
  'before', 'when', 'where', 'what', 'which', 'who', 'whom', 'whose', 'they', 'them', 'their',
  'you', 'your', 'our', 'its', 'she', 'him', 'her', 'some', 'each', 'every', 'both', 'either',
  'neither', 'many', 'most', 'more', 'other', 'such', 'one', 'ones', 'all', 'any', 'none',
  'please', 'often', 'usually', 'already', 'soon', 'later', 'first', 'second', 'next', 'finally',
  'system', 'app', 'application',
  'page', 'data', 'record', 'records', 'order', 'orders', 'item', 'items', 'book', 'books',
  'note', 'notes', 'task', 'tasks', 'file', 'files', 'password', 'passwords', 'booking',
  'bookings', 'event', 'events', 'slot', 'slots', 'time', 'limit', 'status', 'code',
  'view', 'read', 'edit', 'delete', 'create', 'submit', 'approve', 'export', 'import',
  'waitlist', 'queue', 'service', 'server', 'client', 'module', 'api', 'endpoint', 'form',
  'list', 'table', 'field', 'input', 'output', 'report', 'query', 'search', 'filter',
  'request', 'response', 'session', 'token', 'account', 'profile', 'registration', 'login',
  'checkout', 'payment', 'notification', 'email', 'message', 'comment', 'review', 'approval',
  'upload', 'download', 'sync', 'backup', 'log', 'audit', 'rule', 'policy', 'permission',
  'role', 'scope', 'quota', 'capacity', 'timeout', 'retry', 'attempt',
]);

const NON_ACTOR_CN_WORDS = new Set([
  '可以', '能够', '允许', '支持', '用于', '需要', '用来', '查看', '浏览', '读取', '编辑',
  '修改', '删除', '提交', '导出', '审批', '自己', '本人', '个人', '系统', '页面', '功能',
  '数据', '记录', '订单', '内容', '列表', '信息', '密码', '活动', '预约', '图书', '笔记',
]);

const CN_ACTOR_ONLY_EXPLICIT_RE = /(?:仅限|仅由|仅有|只有|专由|只限|只由)\s*([^的和与及或并可能要会允支看查编修删提导发审在向对把将，。！？]{2,6}?)(?=(?:角色|可|可以|能|能够|允许|有权|负责|执行|进行|操作|审批|审核|编辑|修改|删除|查看|导出|提交|发布|提升|访问|使用|，|。|$))/u;
const CN_ACTOR_ONLY_SHORT_RE = /(?:(?:只允许|仅允许)|(?:仅|只)(?![可能要会允支供读看查]))\s*([^的和与及或并可能要会允支看查编修删提导发审在向对把将，。！？]{2,5}?)(?=(?:角色|可|可以|能|能够|有权|负责|审批|审核|编辑|修改|删除|查看|导出|提交|发布|提升|操作))/u;
const EN_ACTOR_ONLY_PRE_RE = /\bonly\s+(?:the\s+)?([a-z][a-z_-]{2,}(?:\s+[a-z][a-z_-]{2,})?)\s+(?:can|may|are\s+allowed\s+to|should|must|will)\b(?!\s+be\b)/iu;
const EN_ACTOR_ONLY_POST_RE = /\b(?:restricted\s+to\s+(?:the\s+)?([a-z][a-z_-]{2,}(?:\s+[a-z][a-z_-]{2,})?)|([a-z][a-z_-]{2,})\s+only)\b/iu;

const CN_NON_ACTOR_FORBID_RE = /(?<!并)非\s*([\u4e00-\u9fa5]{2,6}?)\s*(?:不得|不能|不可(?:以)?|禁止|严禁|不允许|无权|不准)/u;
const EN_NON_ACTOR_FORBID_RE = /\bnon[\s-]([a-z][a-z_-]{2,})\b[^.,;]*\b(?:cannot|can't|must\s+not|mustn't|may\s+not|not\s+allowed|forbid(?:den)?|prohibit(?:ed)?)\b/iu;

const PARTIAL_UNIVERSAL_NEG_RE = /(?:(?:不是|并非|并不是)\s*(?:所有人|所有用户|全部人|全部用户|全体人员|全体用户|全员|每个人|人人|任何人|任意用户|任何(?:用户|人|角色)|每个(?:用户|人|角色))\s*(?:都|均|全)?\s*(?:能|可以|可|允许|有权|具备)|\bnot\s+(?:everyone|everybody|all\s+users?|all\s+members?|all\s+roles?|anyone|anybody|every\s+user)\s+(?:can|may|should|is\s+allowed\s+to|are\s+allowed\s+to)\b)/iu;

const NEGATIVE_SUBJECT_ALL_RE = /(?:无人(?:能|可|可以|有权)|没有人(?:能|可|可以|有权)|没有任何人(?:能|可|可以|有权)|\b(?:no\s+one|nobody|none\s+of\s+the\s+users?|no\s+users?)\s+(?:can|may|should|is\s+allowed\s+to|are\s+allowed\s+to)\b)/iu;
const NEGATIVE_SUBJECT_ROLE_RE = /\bno\s+([a-z][a-z_-]{2,})\s+(?:can|may|should|are\s+allowed\s+to)\b/iu;

const EN_ACTIVE_SUBJECT_RE = /^\s*(?:the\s+)?([a-z][a-z_-]{2,})\s+(?:can|may|must|should|are\s+allowed\s+to)\s+(?!be\b)/iu;

const DATA_SCOPE_PATTERNS = Object.freeze([
  ['all_scope', /全馆|全店|全院|全门店/u],
  ['self_only', /自己(?:的)?|(?<!非)本人(?:的)?(?!可|可以|能|能够|有权|负责|编辑|修改|删除|操作|查看)|个人(?:的)?|自身(?:的)?|当前用户(?:的)?|名下(?:的)?|归属(?:于)?(?:自己|本人)|我(?:的(?!们)|(?:提交|创建|发布|发起|名下)的)|\b(?:(?:their|his|her|one's|its|my|user's)\s+own|own\s+(?:orders?|records?|data|items?|tasks?|notes?|files?|bookings?|requests?|posts?|comments?|profile|account|tickets?|leaves?|submissions?)|self[\s-]?(?:owned|created)|created\s+by\s+(?:themselves|them|the\s+user)|belonging\s+to\s+(?:themselves|them|the\s+user)|current\s+user(?:'s)?|personal\s+(?:orders?|records?|data|items?|tasks?|notes?|files?|bookings?|requests?))\b/iu],
  ['group_scope', /本部门(?:的)?|本团队(?:的)?|本班(?:级)?(?:的)?|本组织(?:的)?|本租户(?:的)?|所属(?:部门|团队|班级|组织)(?:的)?|同部门(?:的)?|同组(?:的)?|\b(?:(?:their|own|same)\s+(?:department|team|class|organization|org|group|tenant)(?:'s)?)\b/iu],
  ['others_scope', /他人(?:的)?|别人(?:的)?|其他(?:用户|人|成员|部门|团队|租户)(?:的)?|非本人(?:的)?|跨用户|跨部门|跨租户|\b(?:other\s+(?:users?|people|members?|departments?|teams?|tenants?)(?:'s|')?|others'|another\s+user(?:'s)?|someone\s+else(?:'s)?|cross[\s-]?(?:user|department|tenant))\b/iu],
  ['all_scope', /(?:所有|全部|全体|全员|任何|任意)(?:用户|人|成员|员工|学生|客户)的|(?:所有|全部|全量|全局|全站|全校|全公司|不限归属)(?!用户|人|成员|员工|学生|客户|角色|人员|访客)|(?:任意|任何)(?!用户|人|成员|角色|人员|情况|时候|时间|地点|方式|原因)(?=[\u4e00-\u9fa5]{2})|\b(?:all\s+(?:users?|members?|people|customers?|students?|employees?)(?:'s|')|everyone's|everybody's|any\s+user's|all\s+(?!(?:users?|people|members?|roles?|staff|guests?|admins?|owners?|students?|teachers?)\b)[a-z][a-z_-]{2,}|(?:any|every)\s+(?:orders?|records?|data|items?|tasks?|notes?|files?|bookings?|requests?|posts?|tickets?|leaves?|submissions?)|global\s+(?:orders?|records?|data|items?|bookings?))\b/iu],
]);

const DATA_SCOPE_RANK = Object.freeze({
  self_only: 1,
  group_scope: 2,
  others_scope: 3,
  all_scope: 4,
});

const ORDERING_PATTERNS = Object.freeze([
  ['queue_order', 'fifo', /先到先得|先进先出|先来先得|先来后到|队首(?:优先|转正|递补|提升)|候补(?:第[一1]位|首位)|首位(?:自动)?(?:转正|递补|优先|提升)|(?:按|依)(?:报名|提交|申请|排队|入队|加入|到达|创建)?(?:时间)?(?:先后|从早到晚|顺序)(?:排队|候补|分配|处理|转正|递补|排序)|最早(?:报名|提交|入队|加入|排队|申请)(?:的|者)?(?:优先|转正|递补)|\b(?:fifo|fcfs|first[\s-]come[\s,]*first[\s-]served|first[\s-]in[\s,]*first[\s-]out|in\s+order\s+of\s+arrival)\b/iu],
  ['queue_order', 'lifo', /后到先得|后进先出|后来先得|后到优先|队尾(?:优先|转正|递补|提升)|候补(?:最后一位|末位)|(?:倒序|逆序)(?:候补|排队|递补|转正)|最晚(?:报名|提交|入队|加入|排队|申请)(?:的|者)?(?:优先|转正|递补)|\b(?:lifo|lcfs|last[\s-]come[\s,]*first[\s-]served|last[\s-]in[\s,]*first[\s-]out|reverse\s+queue\s+order)\b/iu],
  ['queue_order', 'priority', /按优先级(?:排队|候补|分配|排序|处理)|高优先级优先|VIP\s*优先|插队|跳队|\b(?:priority[\s-]based(?:\s+(?:queue|waitlist|order|ordering|sorting))?|highest\s+priority\s+first|vip\s+priority|jump\s+the\s+queue|skip\s+the\s+queue)\b/iu],
  ['queue_order', 'random', /随机(?:抽取|分配|排序|候补|转正|选择|抽签)|抽签(?:分配|候补|决定|排序)|\b(?:random(?:ly)?\s+(?:order|ordered|select|selected|assign|assigned|sort|sorted|pick|picked)|lottery)\b/iu],
  ['sort_direction', 'asc', /升序|正序|从小到大|从低到高|从早到晚|由低到高|由小到大|由早到晚|递增(?:排列|排序)?|\b(?:ascending|asc|low[\s-]to[\s-]high|oldest[\s-]first|earliest[\s-]first|chronological(?:ly)?|increasing\s+order)\b/iu],
  ['sort_direction', 'desc', /降序|倒序|逆序|从大到小|从高到低|从晚到早|由高到低|由大到小|由晚到早|递减(?:排列|排序)?|\b(?:descending|desc|high[\s-]to[\s-]low|newest[\s-]first|latest[\s-]first|reverse[\s-]chronological|decreasing\s+order)\b/iu],
]);

const NEGATED_MAX_BOUND_RE = /(?:不能|不得|不可(?:以)?|不允许|不应(?:该|当)?|不要|无法|禁止|严禁|不)\s*(?:超过|多于|高于|大于|超出)(?=\s*(?:约|总共|总计|共)?\s*(?:\d|[一二两三四五六七八九十]))/gu;
const NEGATED_MIN_BOUND_RE = /(?:不能|不得|不可(?:以)?|不允许|不应(?:该|当)?|不要|无法|禁止|严禁|不)\s*(?:少于|低于|小于)(?=\s*(?:约|总共|总计|共)?\s*(?:\d|[一二两三四五六七八九十]))/gu;
const EN_NEGATED_MAX_BOUND_RE = /\b(?:cannot|can't|must\s+not|mustn't|may\s+not|should\s+not|shouldn't|do\s+not|don't|does\s+not|doesn't|not)\s+(?:exceed|be\s+(?:more|greater|higher|larger)\s+than|go\s+(?:over|above))\b(?=\s*(?:the\s+|a\s+|an\s+)?\d)/giu;
const EN_NEGATED_MIN_BOUND_RE = /\b(?:cannot|can't|must\s+not|mustn't|may\s+not|should\s+not|shouldn't|do\s+not|don't|does\s+not|doesn't|not)\s+(?:be\s+(?:less|fewer|lower|smaller)\s+than|go\s+(?:below|under)|fall\s+(?:below|under))\b(?=\s*(?:the\s+|a\s+|an\s+)?\d)/giu;

const NEGATED_MAX_COMP_RE = /(?:(?:不能|不得|不可(?:以)?|不允许|不应(?:该|当)?|不要|无法|禁止|严禁|不)\s*(?:超过|多于|高于|大于|超出)|\b(?:no\s+more\s+than|not\s+more\s+than|no\s+greater\s+than|not\s+greater\s+than|not\s+above|not\s+over|(?:cannot|can't|must\s+not|mustn't|may\s+not|should\s+not|do\s+not|does\s+not|not)\s+(?:exceed|be\s+(?:more|greater|higher|larger)\s+than|go\s+(?:over|above)))\b)/iu;
const NEGATED_MIN_COMP_RE = /(?:(?:不能|不得|不可(?:以)?|不允许|不应(?:该|当)?|不要|无法|禁止|严禁|不)\s*(?:少于|低于|小于)|\b(?:no\s+less\s+than|not\s+less\s+than|no\s+fewer\s+than|not\s+fewer\s+than|not\s+below|not\s+under|(?:cannot|can't|must\s+not|mustn't|may\s+not|should\s+not|do\s+not|does\s+not|not)\s+(?:be\s+(?:less|fewer|lower|smaller)\s+than|go\s+(?:below|under)|fall\s+(?:below|under)))\b)/iu;
const DIRECT_MAX_COMP_RE = /(?:最多|至多|上限(?:为|是)?|最大(?:为|是)?|小于等于|小于|少于|低于|<=|<|\b(?:at\s+most|max(?:imum)?|up\s+to|less\s+than|fewer\s+than|below|under)\b)/iu;
const DIRECT_MIN_COMP_RE = /(?:至少|最少|下限(?:为|是)?|最小(?:为|是)?|大于等于|大于|多于|高于|超过|超出|>=|>|\b(?:at\s+least|min(?:imum)?|more\s+than|greater\s+than|higher\s+than|over|above|exceeds?|exceeding)\b)/iu;
const SUFFIX_MAX_COMP_RE = /^\s*(?:以内|以下|及以下|或以下|封顶|为止)/u;
const SUFFIX_MIN_COMP_RE = /^\s*(?:以上|及以上|或以上|起步)/u;
const EXACT_COMP_RE = /(?:仅允许|恰好|等于|返回|状态码(?:为)?|为|\b(?:exactly|equals?|return(?:s|ing)?|status(?:\s+code)?)\b)/iu;

const RESTRICTIVE_SCOPE_CUE_RE = /仅|只|只能|仅可|仅能|仅限|\bonly\b/iu;

function normalizeCustomRole(raw) {
  const cleaned = String(raw || '').trim().toLowerCase().replace(/\s+/gu, '_');
  if (!cleaned) return null;
  if (/^[a-z]/u.test(cleaned)) {
    const singular = cleaned.length > 3 && cleaned.endsWith('s') && !cleaned.endsWith('ss')
      ? cleaned.slice(0, -1)
      : cleaned;
    if (NON_ACTOR_EN_WORDS.has(cleaned) || NON_ACTOR_EN_WORDS.has(singular)) return null;
    return `custom:${singular}`;
  }
  if (NON_ACTOR_CN_WORDS.has(cleaned)) return null;
  return `custom:${cleaned}`;
}

export function extractActors(text) {
  const actors = [];
  for (const [name, re] of ACTOR_PATTERNS) {
    if (re.test(text)) actors.push(name);
  }
  return actors;
}

function resolveActorsFromPhrase(phrase) {
  if (String(phrase || '').trim() === '本人') return ['owner'];
  const known = extractActors(phrase);
  if (known.length) return known;
  const custom = normalizeCustomRole(phrase);
  return custom ? [custom] : [];
}

function detectActorOnlyPhrase(text) {
  const cnExplicit = CN_ACTOR_ONLY_EXPLICIT_RE.exec(text);
  if (cnExplicit && !NON_ACTOR_CN_WORDS.has(cnExplicit[1])) return cnExplicit[1];
  const cnShort = CN_ACTOR_ONLY_SHORT_RE.exec(text);
  if (cnShort && !NON_ACTOR_CN_WORDS.has(cnShort[1])) return cnShort[1];
  const enPre = EN_ACTOR_ONLY_PRE_RE.exec(text);
  if (enPre) return enPre[1];
  const enPost = EN_ACTOR_ONLY_POST_RE.exec(text);
  if (enPost) return enPost[1] || enPost[2];
  return null;
}

function detectNonActorForbid(text) {
  const cn = CN_NON_ACTOR_FORBID_RE.exec(text);
  if (cn && !NON_ACTOR_CN_WORDS.has(cn[1])) return cn[1];
  const en = EN_NON_ACTOR_FORBID_RE.exec(text);
  if (en) return en[1];
  return null;
}

export function extractActorsAndExclusivity(text) {
  const nonActorPhrase = detectNonActorForbid(text);
  if (nonActorPhrase) {
    const allowed = resolveActorsFromPhrase(nonActorPhrase);
    if (allowed.length) {
      return {
        actors: allowed,
        actorOnly: true,
        negatedNonActor: true,
        partialUniversalNeg: false,
        negativeSubject: false,
      };
    }
  }

  const partialUniversalNeg = PARTIAL_UNIVERSAL_NEG_RE.test(text);
  const negativeSubjectAll = NEGATIVE_SUBJECT_ALL_RE.test(text);
  const negativeSubjectRole = NEGATIVE_SUBJECT_ROLE_RE.exec(text);

  // The beneficiary in "老师为学生办证" is not the actor of this or the
  // following coordinated actions. Preserve an explicit subject before it.
  const subject = text
    .replace(/(?:给|替|帮|为|向)\s*(?:普通|注册|已登录)?(?:会员|用户|学生|学员|患者|客户|顾客|员工|读者|访客|居民)(?=办|申请|登记|充|查|发|代|开|提供|分配|创建|修改|重置|录入|更新|补|审核)/gu, '')
    .replace(/(?:查[看询]?|浏览|编辑|修改|删除)(?:所有|全部|全体|其他|任何|任意)(?:用户|人|成员|员工|学生|客户)的/gu, '');
  let actors = extractActors(subject);
  const onlyPhrase = detectActorOnlyPhrase(text);
  let actorOnly = false;

  if (onlyPhrase) {
    const onlyActors = resolveActorsFromPhrase(onlyPhrase);
    if (onlyActors.length) {
      actorOnly = true;
      for (const a of onlyActors) {
        if (!actors.includes(a)) actors.push(a);
      }
    }
  }

  if (negativeSubjectAll && !actors.includes('all_users')) {
    actors.push('all_users');
  } else if (negativeSubjectRole && !actors.length) {
    actors = resolveActorsFromPhrase(negativeSubjectRole[1]);
  } else if (!actors.length) {
    const enSubj = EN_ACTIVE_SUBJECT_RE.exec(text);
    if (enSubj) actors = resolveActorsFromPhrase(enSubj[1]);
  }

  return {
    actors,
    actorOnly,
    negatedNonActor: false,
    partialUniversalNeg,
    negativeSubject: negativeSubjectAll || Boolean(negativeSubjectRole),
  };
}

export function stripActorMentions(text) {
  let out = String(text || '');
  for (const [, re] of ACTOR_PATTERNS) {
    out = out.replace(new RegExp(re.source, `${re.flags.replace(/g/gu, '')}g`), ' ');
  }
  return out;
}

export function actorsCompatible(claimActors, sourceActors) {
  if (!claimActors.length || !sourceActors.length) return true;
  if (claimActors.includes('all_users') || sourceActors.includes('all_users')) return true;
  for (const ca of claimActors) {
    if (sourceActors.includes(ca)) return true;
    if (ca === 'user_generic' && sourceActors.some(a => GENERIC_USER_SUBTYPES.has(a)) && !sourceActors.some(a => PRIVILEGED_ACTORS.has(a))) {
      return true;
    }
    if (sourceActors.includes('user_generic') && GENERIC_USER_SUBTYPES.has(ca)) return true;
  }
  return false;
}

export function actorAllowedBySource(claimActor, sourceActors, sourceActorOnly) {
  if (!sourceActors.length) return true;
  if (sourceActors.includes(claimActor) || sourceActors.includes('all_users')) return true;
  if (sourceActors.includes('user_generic') && GENERIC_USER_SUBTYPES.has(claimActor)) return true;
  if (!sourceActorOnly && claimActor === 'user_generic'
    && sourceActors.some(a => GENERIC_USER_SUBTYPES.has(a))
    && !sourceActors.some(a => PRIVILEGED_ACTORS.has(a))) {
    return true;
  }
  return false;
}

export function clauseAllowsActors(claimActors, sourceClause) {
  if (!claimActors.length || !sourceClause.actors.length) return true;
  return claimActors.every(ca => actorAllowedBySource(ca, sourceClause.actors, sourceClause.actorOnly));
}

export function extractDataScopes(text) {
  const scopes = [];
  for (const [scope, re] of DATA_SCOPE_PATTERNS) {
    if (re.test(text)) scopes.push(scope);
  }
  return scopes;
}

export function extractOrderingPolicies(text) {
  const policies = [];
  for (const [dimension, value, re] of ORDERING_PATTERNS) {
    const match = re.exec(text);
    if (match) policies.push({ dimension, value, raw: match[0] });
  }
  return policies;
}

export function stripNumericBoundNegation(text) {
  return String(text || '')
    .replace(NEGATED_MAX_BOUND_RE, '最多')
    .replace(NEGATED_MIN_BOUND_RE, '至少')
    .replace(EN_NEGATED_MAX_BOUND_RE, 'at most')
    .replace(EN_NEGATED_MIN_BOUND_RE, 'at least');
}

export function detectQuantityComparator(prefix, suffix = '') {
  const localPrefix = String(prefix || '').replace(/^.*\d[\u4e00-\u9fa5a-zA-Z%]*\s*/u, '');
  if (NEGATED_MAX_COMP_RE.test(localPrefix)) return 'max';
  if (NEGATED_MIN_COMP_RE.test(localPrefix)) return 'min';
  if (/(?:不足|不到|未满|未达)\s*$/u.test(localPrefix)) return 'max';
  if (DIRECT_MAX_COMP_RE.test(localPrefix)) return 'max';
  if (DIRECT_MIN_COMP_RE.test(localPrefix)) return 'min';
  if (SUFFIX_MAX_COMP_RE.test(suffix)) return 'max';
  if (SUFFIX_MIN_COMP_RE.test(suffix)) return 'min';
  if (EXACT_COMP_RE.test(localPrefix)) return 'exact';
  return 'none';
}

function sharesActionOrTopicForConstraint(claimClause, sourceClause, shareTopicOrAction) {
  const bothHaveActions = claimClause.actions.length > 0 && sourceClause.actions.length > 0;
  if (bothHaveActions) {
    const sharedActions = claimClause.actions.filter(a => sourceClause.actions.includes(a));
    if (!sharedActions.length) return false;
  }
  return shareTopicOrAction(claimClause, sourceClause);
}

function maxScopeRank(scopes) {
  let max = 0;
  for (const s of scopes) {
    if ((DATA_SCOPE_RANK[s] || 0) > max) max = DATA_SCOPE_RANK[s];
  }
  return max;
}

function scopeSatisfies(sourceScopes, claimScopes) {
  const srcRank = maxScopeRank(sourceScopes);
  const claimRank = maxScopeRank(claimScopes);
  if (srcRank >= claimRank) return true;
  return claimScopes.every(s => sourceScopes.includes(s));
}

function findForbiddenScopeConflict(claimClause, negCandidates, affPool) {
  const claimRank = maxScopeRank(claimClause.dataScopes);
  for (const sc of negCandidates) {
    const forbiddenMatched = sc.dataScopes.some(fs => (
      claimClause.dataScopes.includes(fs)
      || (fs === 'others_scope' && claimRank >= DATA_SCOPE_RANK.others_scope)
    ));
    if (!forbiddenMatched) continue;
    if (affPool.some(ac => scopeSatisfies(ac.dataScopes, claimClause.dataScopes))) continue;
    return {
      kind: 'scope_conflict',
      message: `条目条款「${claimClause.text}」开放了原文「${sc.text}」明确禁止的数据归属范围（${claimClause.dataScopes.join('/')}）。`,
      claimClause: claimClause.text,
      sourceClause: sc.text,
      details: { claimScopes: claimClause.dataScopes, sourceScopes: sc.dataScopes },
    };
  }
  return null;
}

export function findDataScopeConflicts(claimClause, referenceClauses, revisionClauses, helpers) {
  const { isNegativePolarity, shareTopicOrAction } = helpers;
  if (isNegativePolarity(claimClause.polarity) || !claimClause.dataScopes.length) return [];

  const matchFilter = sc => (
    sc.dataScopes.length > 0
    && actorsCompatible(claimClause.actors, sc.actors)
    && sharesActionOrTopicForConstraint(claimClause, sc, shareTopicOrAction)
  );
  const refCandidates = referenceClauses.filter(matchFilter);
  if (!refCandidates.length) return [];

  const revAffirmative = revisionClauses.filter(rc => (
    !isNegativePolarity(rc.polarity) && matchFilter(rc) && clauseAllowsActors(claimClause.actors, rc)
  ));
  const refAffirmative = refCandidates.filter(sc => !isNegativePolarity(sc.polarity));
  const refNegative = refCandidates.filter(sc => isNegativePolarity(sc.polarity));

  const forbiddenConflict = findForbiddenScopeConflict(claimClause, refNegative, [...refAffirmative, ...revAffirmative]);
  if (forbiddenConflict) return [forbiddenConflict];

  if (!refAffirmative.length) return [];
  const allAllowedPool = [...refAffirmative, ...revAffirmative].filter(sc => clauseAllowsActors(claimClause.actors, sc));
  const claimRank = maxScopeRank(claimClause.dataScopes);

  if (allAllowedPool.some(sc => scopeSatisfies(sc.dataScopes, claimClause.dataScopes))) {
    const claimRestrictiveSelf = claimRank === DATA_SCOPE_RANK.self_only
      && (claimClause.actionOnly || RESTRICTIVE_SCOPE_CUE_RE.test(claimClause.text));
    const allRefWider = refAffirmative.every(sc => maxScopeRank(sc.dataScopes) >= DATA_SCOPE_RANK.all_scope)
      && !revAffirmative.some(rc => maxScopeRank(rc.dataScopes) === DATA_SCOPE_RANK.self_only);
    if (!claimRestrictiveSelf || !allRefWider) return [];
    const sample = refAffirmative[0];
    return [{
      kind: 'scope_conflict',
      message: `条目条款「${claimClause.text}」将原文「${sample.text}」的全范围数据权限收窄为仅本人范围。`,
      claimClause: claimClause.text,
      sourceClause: sample.text,
      details: { claimScopes: claimClause.dataScopes, sourceScopes: sample.dataScopes },
    }];
  }

  const narrowRef = refAffirmative[0];
  return [{
    kind: 'scope_conflict',
    message: `条目条款「${claimClause.text}」的数据归属范围（${claimClause.dataScopes.join('/')}）超出了原文「${narrowRef.text}」的限定（${narrowRef.dataScopes.join('/')}）。`,
    claimClause: claimClause.text,
    sourceClause: narrowRef.text,
    details: { claimScopes: claimClause.dataScopes, sourceScopes: narrowRef.dataScopes },
  }];
}

function selectOrderingCandidates(claimClause, clauses, dimension, helpers) {
  const withDim = clauses.filter(sc => (
    sc.orderingPolicies.some(p => p.dimension === dimension)
    && actorsCompatible(claimClause.actors, sc.actors)
  ));
  if (!withDim.length) return [];
  const topicMatched = withDim.filter(sc => (
    helpers.setsOverlap(claimClause.predicateTokens, sc.predicateTokens)
    || claimClause.actions.some(a => sc.actions.includes(a))
  ));
  return topicMatched.length ? topicMatched : withDim;
}

export function findOrderingConflicts(claimClause, referenceClauses, revisionClauses, helpers) {
  const { isNegativePolarity } = helpers;
  if (isNegativePolarity(claimClause.polarity) || !claimClause.orderingPolicies.length) return [];

  const conflicts = [];
  for (const cp of claimClause.orderingPolicies) {
    const revCandidates = selectOrderingCandidates(claimClause, revisionClauses, cp.dimension, helpers)
      .filter(rc => !isNegativePolarity(rc.polarity));
    if (revCandidates.some(rc => rc.orderingPolicies.some(p => p.dimension === cp.dimension && p.value === cp.value))) {
      continue;
    }

    const refCandidates = selectOrderingCandidates(claimClause, referenceClauses, cp.dimension, helpers);
    if (!refCandidates.length) continue;

    const affRef = refCandidates.filter(sc => !isNegativePolarity(sc.polarity));
    if (affRef.some(sc => sc.orderingPolicies.some(p => p.dimension === cp.dimension && p.value === cp.value))) {
      continue;
    }

    const negForbidden = refCandidates.find(sc => (
      isNegativePolarity(sc.polarity)
      && sc.orderingPolicies.some(p => p.dimension === cp.dimension && p.value === cp.value)
    ));
    const conflictingRef = negForbidden || affRef[0];
    if (!conflictingRef) continue;

    const refValues = conflictingRef.orderingPolicies
      .filter(p => p.dimension === cp.dimension)
      .map(p => p.value);
    conflicts.push({
      kind: 'order_conflict',
      message: negForbidden
        ? `条目条款「${claimClause.text}」启用了原文「${negForbidden.text}」明确禁止的顺序规则（${cp.value}）。`
        : `条目条款「${claimClause.text}」的顺序规则（${cp.value}）与原文「${conflictingRef.text}」（${refValues.join('/')}）冲突。`,
      claimClause: claimClause.text,
      sourceClause: conflictingRef.text,
      details: { dimension: cp.dimension, claimOrder: cp.value, sourceOrders: refValues },
    });
    break;
  }
  return conflicts;
}
