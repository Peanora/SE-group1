import { validateProjectFiles } from './project-files.mjs';

const commitPattern = /^[a-f0-9]{40}$/u;

/** Resolve an exact reviewed line to one completed task's original Git history. */
export async function resolveReviewIssueOwner({ issue, candidateCommit, eligibleOwners, git }) {
  if (eligibleOwners.length === 1) return eligibleOwners[0];
  if (!eligibleOwners.length || typeof git !== 'function' || !commitPattern.test(candidateCommit ?? '')
    || !Number.isSafeInteger(issue?.line) || issue.line < 1 || issue.line > 10000 || typeof issue.evidence !== 'string' || !issue.evidence.trim()
    || eligibleOwners.some(owner => !commitPattern.test(owner.baseCommit ?? '') || !commitPattern.test(owner.candidateCommit ?? ''))) return null;

  try {
    validateProjectFiles([{ path: issue.file, content: '' }]);
    const range = `${issue.line},${issue.line}`;
    const output = await git(['--no-replace-objects', '-c', 'core.quotePath=false', 'blame', '--line-porcelain', '--root', '-L', range, candidateCommit, '--', issue.file]);
    const [header, ...lines] = output.trimEnd().split(/\r?\n/u);
    const blame = header.match(/^([a-f0-9]{40}) [1-9]\d* ([1-9]\d*) 1$/u);
    if (!blame || Number(blame[2]) !== issue.line || lines.at(-1)?.[0] !== '\t' || lines.at(-1).trim() !== issue.evidence
      || !lines.includes(`filename ${issue.file}`)) return null;
    const origin = blame[1];
    const ancestry = new Map();
    const isAncestor = async (parent, child) => {
      const key = `${parent}:${child}`;
      if (!ancestry.has(key)) {
        const common = (await git(['--no-replace-objects', 'merge-base', parent, child])).trim();
        if (!commitPattern.test(common)) throw new Error('无法核对Git提交归属。');
        ancestry.set(key, parent === common);
      }
      return ancestry.get(key);
    };
    const owners = [];
    for (const owner of eligibleOwners) {
      if (!(await isAncestor(owner.baseCommit, owner.candidateCommit)) || !(await isAncestor(owner.candidateCommit, candidateCommit))) return null;
      if (await isAncestor(origin, owner.candidateCommit) && !(await isAncestor(origin, owner.baseCommit))) owners.push(owner);
    }
    return owners.length === 1 ? { ...owners[0], originCommit: origin } : null;
  } catch (error) {
    if (error?.reconciliationRequired === true || error?.result?.terminationConfirmed === false) throw error;
    return null;
  }
}
