import { copyBrowserScenarioData } from './browser-scenario-contract.mjs';

const limitAliases = [['totalMs', 'timeoutMs'], ['actionMs', 'actionTimeoutMs']];
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function inspectShape(raw) {
  let proposal;
  try { proposal = copyBrowserScenarioData(raw); }
  catch (error) {
    if (error.code !== 'invalid_browser_scenario') throw error;
    return null;
  }
  if (!object(proposal) || proposal.version !== 1 || !Array.isArray(proposal.sessions) || !Array.isArray(proposal.steps)) return null;

  const missingIds = [];
  proposal.steps.forEach((step, index) => {
    if (object(step) && !Object.hasOwn(step, 'id')) missingIds.push(index);
  });
  const aliases = object(proposal.limits) ? limitAliases.filter(([alias]) => Object.hasOwn(proposal.limits, alias)) : [];
  return { proposal, missingIds, aliases };
}

export function diagnoseBrowserScenarioShape(raw) {
  const shape = inspectShape(raw);
  if (!shape || !shape.missingIds.length && !shape.aliases.length) return null;

  const { proposal, missingIds, aliases } = shape;
  const message = [];
  const field = missingIds.length ? `steps[${missingIds[0]}].id` : 'limits';
  if (missingIds.length) message.push(`浏览器清单有 ${missingIds.length} 个步骤缺少必填的唯一 id，第一处是 ${field}。`);
  for (const [alias, canonical] of aliases) {
    if (Object.hasOwn(proposal.limits, canonical)) {
      message.push(`浏览器清单的 limits 同时提供了 ${alias} 和 ${canonical}，请核对后只保留 ${canonical}。`);
    } else {
      message.push(`浏览器清单的 limits 不支持 ${alias}，应使用 ${canonical}。`);
    }
  }
  return { field, message: message.join('') };
}

export function repairBrowserScenarioShape(raw) {
  const shape = inspectShape(raw);
  if (!shape) return null;

  const { proposal, missingIds, aliases } = shape;
  const renames = aliases.filter(([, canonical]) => !Object.hasOwn(proposal.limits, canonical));
  if (!missingIds.length && !renames.length) return null;

  const ids = new Set(proposal.steps.map(step => step?.id));
  let number = 1;
  for (const index of missingIds) {
    while (ids.has(`step-${number}`)) number++;
    proposal.steps[index].id = `step-${number++}`;
  }
  for (const [alias, canonical] of renames) {
    proposal.limits[canonical] = proposal.limits[alias];
    delete proposal.limits[alias];
  }
  return proposal;
}
