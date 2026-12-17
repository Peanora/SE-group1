import { stageSourceHash } from '../../lib/agentic/workflow/stage-coordinator.mjs';

export function stageFixture() {
  const stages = [0, 1, 2].map(index => ({ index, id: 'V' + index, goal: 'goal ' + index, contract: 'field A remains valid', startWhen: 'quick' }));
  const tasks = stages.map(({ index }) => ({
    id: 'T' + index, title: 'feature ' + index, stageIndex: index, startWhen: 'quick',
    owner: index ? 'Ada' : 'Bob', dependsOn: index ? ['T' + (index - 1)] : [],
    priority: 2, sharedEntities: index ? ['slot'] : ['equipment'], reads: [], writePaths: ['src/f' + index + '.mjs'],
    requirementIds: ['R' + index], acceptance: ['works'],
  }));
  return { plan: { stages, tasks, planRevision: 'fixture' }, initialFiles: [], policy: { maxDevelopers: 3, failFast: false } };
}

export function stageAdapters(log = []) {
  const saved = [];
  return {
    saved,
    async save(state) { saved.push(structuredClone(state)); },
    async develop({ task, base }) {
      log.push('start:' + task.id);
      const file = { path: task.writePaths[0], content: 'export const id = "' + task.id + '";' };
      return { ok: true, files: [...base.files.filter(f => f.path !== file.path), file], summary: task.title };
    },
    async commit({ files }) { return { commit: stageSourceHash(files).slice(0, 40) }; },
    async quick({ base }) { return { ok: true, digest: base.digest }; },
    async verify({ stage, base }) {
      log.push('pass:' + stage.index);
      return { ok: true, digest: base.digest, suite: { id: stage.id }, checks: [stage.goal] };
    },
  };
}
