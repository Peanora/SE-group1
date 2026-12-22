export const PLATFORM_MEMORY_PROJECT_ID = '__platform__';

const IGNORED_PIP_RE = /数据缺失|未生成过程改进建议|一次通过|无阻塞/u;
const ACTIONABLE_PIP_RE = /高频根因|返工|静态检查|测试代码比|低于|建议|缺陷|阻塞|失败|超时|熔断/u;

function cleanText(value, maxLen = 220) {
  const normalized = String(value ?? '').replace(/\s+/gu, ' ').trim();
  return normalized.length > maxLen ? `${normalized.slice(0, maxLen - 1)}…` : normalized;
}

function lessonSignature(category, title, content) {
  return `${category}|${cleanText(title, 80).toLowerCase()}|${cleanText(content, 120).toLowerCase()}`;
}

function extractPipLessons(pspReport, modulePath) {
  const items = Array.isArray(pspReport?.pipRecommendations) ? pspReport.pipRecommendations : [];
  const lessons = [];
  for (const raw of items) {
    const text = cleanText(raw, 240);
    if (!text || IGNORED_PIP_RE.test(text) || !ACTIONABLE_PIP_RE.test(text)) continue;
    const tagMatch = /^【([^】]{1,24})】/u.exec(text);
    const title = tagMatch ? `PIP-${tagMatch[1]}` : 'PIP 过程改进约束';
    lessons.push({
      role: 'coding',
      category: 'ruling',
      modulePath,
      title,
      content: text,
      promoteToPlatform: true,
    });
  }
  return lessons;
}

function isBlockingBug(bug) {
  const severity = String(bug?.severity ?? '').toLowerCase();
  return bug?.blocking === true || severity === 'critical' || severity === 'high' || bug?.status === 'open';
}

function summarizeBugEntry(bug) {
  const rootCause = cleanText(bug?.rootCause || bug?.category || bug?.source || '验收缺陷', 48);
  const summary = cleanText(bug?.summary || bug?.message || bug?.title || '', 180);
  return summary ? { rootCause, summary } : null;
}

function extractBugLessons(bugTracker, modulePath) {
  const counts = new Map();
  for (const bug of Array.isArray(bugTracker) ? bugTracker : []) {
    if (!isBlockingBug(bug)) continue;
    const parsed = summarizeBugEntry(bug);
    if (!parsed) continue;
    const key = `${parsed.rootCause}|${parsed.summary}`;
    const prev = counts.get(key) ?? { ...parsed, count: 0 };
    prev.count += 1;
    counts.set(key, prev);
  }
  return [...counts.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, 4)
    .map(item => ({
      role: 'coding',
      category: 'pitfall',
      modulePath,
      title: `高频缺陷 · ${item.rootCause}`,
      content: item.count > 1 ? `累计出现 ${item.count} 次：${item.summary}` : item.summary,
      promoteToPlatform: item.count >= 2 || /401|403|409|sqlite|冷启|语法|端口|静态|e2e/iu.test(`${item.rootCause} ${item.summary}`),
    }));
}

function extractFailureLesson(releasePassed, failureReason, modulePath) {
  if (releasePassed) return [];
  const reason = cleanText(failureReason, 220);
  if (!reason) return [];
  return [{
    role: 'shared',
    category: 'root_cause',
    modulePath,
    title: '交付失败根因',
    content: reason,
    promoteToPlatform: /冷启|验收|静态|e2e|语法|端口|sqlite|打包|测试/iu.test(reason),
  }];
}

function persistUniqueLessons(memoryStore, targetProjectId, runId, lessons) {
  const existing = memoryStore.recall({ projectId: targetProjectId, limit: 60 });
  const seen = new Set(existing.map(item => lessonSignature(item.category, item.title, item.content)));
  const recorded = [];
  let skippedDuplicates = 0;

  for (const lesson of lessons) {
    const sig = lessonSignature(lesson.category, lesson.title, lesson.content);
    if (seen.has(sig)) {
      skippedDuplicates += 1;
      continue;
    }
    seen.add(sig);
    recorded.push(memoryStore.remember({
      projectId: targetProjectId,
      role: lesson.role,
      category: lesson.category,
      modulePath: lesson.modulePath,
      title: lesson.title,
      content: lesson.content,
      sourceRunId: runId ?? null,
    }));
  }
  return { recorded, skippedDuplicates };
}

/**
 * Automatically distill actionable PIP recommendations, blocking defects, and failure
 * root causes from a completed/failed delivery run into persistent project & platform memory.
 * @param {any} [options]
 */
export function distillAndRecordRunLessons(options = {}) {
  const { memoryStore, projectId, runId = null, pspReport, bugTracker, releasePassed = true, failureReason, stackId } = options;
  if (!memoryStore || !projectId) {
    return { projectRecorded: [], platformRecorded: [], skippedDuplicates: 0 };
  }
  const modulePath = stackId ? String(stackId) : '*';
  const candidates = [
    ...extractFailureLesson(releasePassed, failureReason, modulePath),
    ...extractBugLessons(bugTracker, modulePath),
    ...extractPipLessons(pspReport, modulePath),
  ].slice(0, 8);
  if (!candidates.length) {
    return { projectRecorded: [], platformRecorded: [], skippedDuplicates: 0 };
  }
  const projectResult = persistUniqueLessons(memoryStore, projectId, runId, candidates);
  const platformCandidates = projectId === PLATFORM_MEMORY_PROJECT_ID ? [] : candidates.filter(item => item.promoteToPlatform);
  const platformResult = platformCandidates.length
    ? persistUniqueLessons(memoryStore, PLATFORM_MEMORY_PROJECT_ID, runId, platformCandidates)
    : { recorded: [], skippedDuplicates: 0 };
  return {
    projectRecorded: projectResult.recorded,
    platformRecorded: platformResult.recorded,
    skippedDuplicates: projectResult.skippedDuplicates + platformResult.skippedDuplicates,
  };
}

/**
 * Recall deduplicated project-level and platform-level self-improving rules/pitfalls
 * for automatic prompt injection into the next coding/verification run.
 * @param {any} [options]
 */
export function buildSelfImprovingPromptFeedback({
  memoryStore = null,
  projectId = '',
  role = 'coding',
  stackId = null,
  limit = 8,
} = {}) {
  if (!memoryStore) return { block: '', entries: [] };
  const paths = stackId ? [String(stackId)] : [];
  const categories = ['ruling', 'pitfall', 'root_cause'];
  const projectEntries = projectId
    ? memoryStore.recall({ projectId, role, paths, categories, limit })
    : [];
  const platformEntries = projectId !== PLATFORM_MEMORY_PROJECT_ID
    ? memoryStore.recall({ projectId: PLATFORM_MEMORY_PROJECT_ID, role, paths, categories, limit })
    : [];

  const merged = [];
  const seen = new Set();
  for (const item of [...projectEntries, ...platformEntries]) {
    const sig = lessonSignature(item.category, item.title, item.content);
    if (seen.has(sig)) continue;
    seen.add(sig);
    merged.push(item);
    if (merged.length >= limit) break;
  }

  if (!merged.length) return { block: '', entries: [] };
  const lines = [
    '## 历史复盘与平台防踩坑约束（自动反哺，编码与自测必须遵守）',
    ...merged.map(item => {
      const scope = item.projectId === PLATFORM_MEMORY_PROJECT_ID ? '平台经验' : '本项目历史';
      return `- [${scope}/${item.category}/${item.modulePath}] ${item.title}：${item.content}`;
    }),
  ];
  return { block: lines.join('\n'), entries: merged };
}
