import { copyBrowserScenarioData, normalizeBrowserScenario } from './browser-scenario-contract.mjs';
import { inspectVerificationBehaviorCoverage } from './verification-behavior-coverage.mjs';
import { verificationBehaviorScenarios } from './verification-behavior-witnesses.mjs';

const observers = new Set(['visible', 'text', 'value', 'count', 'containsItem', 'itemOrder', 'fitsViewport']);

/** Add actual independent observations, never remove or reinterpret any original check. */
export function compileSharedBrowserObservations(raw) {
  try {
    const proposal = copyBrowserScenarioData(raw);
    const requirements = proposal.behaviorCoverage?.requirements;
    const inspect = () => inspectVerificationBehaviorCoverage({ requirements,
      scenarios: verificationBehaviorScenarios(proposal), mappings: proposal.behaviorCoverage.mappings });
    normalizeBrowserScenario(proposal.browser, requirements.map(item => item.id));
    const before = inspect();
    if (!before.issues.length || before.issues.some(issue => issue.code !== 'shared_assertion' || issue.scenarioId === 'http')) return null;
    const ids = new Set(proposal.browser.steps.map(step => step.id)), additions = new Map(), corrections = [];
    let next = 1;
    for (const issue of before.issues) {
      const source = proposal.browser.steps.find(step => step.id === issue.stepId);
      if (!source || !observers.has(source.op)) return null;
      for (const behaviorId of issue.behaviorIds.slice(1)) {
        let id;
        do { id = `behavior-observation-${next++}`; } while (ids.has(id));
        ids.add(id);
        const extra = { ...source, id };
        additions.set(source.id, [...(additions.get(source.id) ?? []), extra]);
        for (const mapping of proposal.behaviorCoverage.mappings) {
          if (mapping.behaviorId === behaviorId && mapping.scenarioId === issue.scenarioId) {
            mapping.assertionStepIds = mapping.assertionStepIds.map(ref => ref === source.id ? id : ref);
          }
        }
        corrections.push({ kind: 'independent_behavior_observation', scenarioId: issue.scenarioId,
          behaviorId, sourceStepId: source.id, addedStepId: id });
      }
    }
    proposal.browser.steps = proposal.browser.steps.flatMap(step => [step, ...(additions.get(step.id) ?? [])]);
    normalizeBrowserScenario(proposal.browser, requirements.map(item => item.id));
    if (!inspect().passed) return null;
    return { proposal, corrections };
  } catch { return null; }
}
