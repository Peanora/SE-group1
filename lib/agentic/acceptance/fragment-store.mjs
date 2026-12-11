import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expectedFragmentCases, generationCoverageContract, inspectAcceptanceFragments } from './fragments.mjs';

export async function writeAcceptanceSnapshot(directory, name, content) {
  if (!directory) return;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const target = path.join(directory, name);
  const temporary = target + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary, content, { encoding: 'utf8', mode: 0o600 });
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}

export function storedFragments(fragmentStore) {
  return Object.values(fragmentStore).flatMap(unit => unit.persistedFragments);
}

export async function saveFragmentUnit(options, kind, { code, coverageSummary = '' }, { anchor = null, complete = false, errors = [] } = {}) {
  const id = options.unitId ?? `${kind}:single`;
  const coverageContract = generationCoverageContract(kind, options);
  const inspection = inspectAcceptanceFragments(code, kind, { forbidExports: options.chunk });
  const persistedFragments = inspection.preamble.fatal ? [] : inspection.fragments.filter(item => item.passed).map(item => ({
    ...item, unitId: id, kind, coverageContract, expectedCases: expectedFragmentCases(options.testCases, item),
  }));
  const runtimeTriage = complete ? null : options.runtimeTriage;
  const unit = { id, kind, code, anchor, complete, coverageSummary, errors, coverageContract, persistedFragments,
    ...(runtimeTriage && { runtimeTriage, runtimeFeedback: options.feedback }) };
  options.fragmentStore[id] = unit;
  await writeAcceptanceSnapshot(options.persistenceDir, 'acceptance-fragments.json', JSON.stringify({
    ...options.candidateIdentity, fragmentStore: options.fragmentStore, persistedFragments: storedFragments(options.fragmentStore),
  }, null, 2));
  return unit;
}

export function registerBlockedAcceptance(tracer, blockedState) {
  const content = JSON.stringify(blockedState, null, 2);
  tracer?.registerArtifact({
    nodeId: blockedState.suite, name: 'acceptance-blocked-state.json',
    title: 'Resumable independent acceptance generation', stageId: 'export', kind: 'json', content,
  });
  return content;
}
