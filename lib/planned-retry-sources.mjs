import { createHash } from 'node:crypto';
import { copyBrowserScenarioData } from './browser-scenario-contract.mjs';
import { validateProjectFiles } from './project-files.mjs';
import { PLANNED_TASK_LIMIT } from '../public/planned-task-limits.js';

const hashPattern = /^[a-f0-9]{64}$/u;
const requireSource = value => { if (!value) throw Object.assign(new Error('逐任务重试的参考源码、哈希或写入范围无法核对。'), { code: 'worker_retry_sources_invalid' }); };
const exact = (object, keys) => object && !Array.isArray(object) && Object.keys(object).length === keys.length && keys.every(key => Object.hasOwn(object, key));
export const sourceContentHash = content => createHash('sha256').update(content, 'utf8').digest('hex');

// Source is a model reference only. Never transport workspace locations, authority, or old results.
export function inspectWorkerRetrySources(raw, tasks) {
  try {
    const rows = copyBrowserScenarioData(raw, 512 * 1024);
    requireSource(Array.isArray(rows) && rows.length > 0 && rows.length <= PLANNED_TASK_LIMIT && Array.isArray(tasks));
    const seen = new Set();
    for (const row of rows) {
      requireSource(exact(row, ['taskId', 'sourceExecutionId', 'candidateCommit', 'files']) && !seen.has(row.taskId));
      seen.add(row.taskId);
      const task = tasks.find(task => task.id === row.taskId);
      requireSource(task && typeof row.sourceExecutionId === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(row.sourceExecutionId)
        && typeof row.candidateCommit === 'string' && /^[a-f0-9]{40}$/u.test(row.candidateCommit)
        && Array.isArray(row.files) && row.files.length > 0);
      const writable = new Set(task.writePaths ?? task.suggestedFiles);
      validateProjectFiles(row.files);
      for (const file of row.files) {
        requireSource(exact(file, ['path', 'baseHash', 'contentHash', 'content']) && writable.has(file.path)
          && (file.baseHash === null || typeof file.baseHash === 'string' && hashPattern.test(file.baseHash))
          && sourceContentHash(file.content) === file.contentHash && file.baseHash !== file.contentHash);
        Object.freeze(file);
      }
      Object.freeze(row.files);
      Object.freeze(row);
    }
    return Object.freeze(rows);
  } catch { requireSource(false); }
}
