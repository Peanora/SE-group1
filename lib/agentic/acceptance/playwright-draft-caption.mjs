import { browserModule } from './playwright-source.mjs';

const roles = { 按钮: 'button', 标题: 'heading', 链接: 'link' };

// A generated initial caption may be a typo. Only an explicit, unambiguous
// requirement can supply its value. A snapshot by itself is never an oracle.
function requestedCaption(requirements) {
  if (typeof requirements !== 'string') return null;
  const statement = requirements.trim();
  const match = /^(?:the )?(button|heading|link) (?:must|should|shall) (?:say|read|display|show) (.+?)\.?$/iu.exec(statement)
    ?? /^(按钮|标题|链接)(?:应当|应|必须)(?:显示|写着|为)[：:]?\s*(.+?)。?$/u.exec(statement);
  if (!match) return null;
  const role = roles[match[1]] ?? match[1].toLowerCase();
  const text = match[2].replace(/^(?:"(.+)"|'(.+)'|“(.+)”)$/u, (_, a, b, c) => a ?? b ?? c);
  return /^[\p{L}\p{M} ]+$/u.test(text) && text.trim() ? { role, text } : null;
}

function singleCall(node, name) {
  if (node?.type !== 'CallExpression' || node.arguments.length !== 1) return false;
  const callee = node.callee;
  return callee.type === 'Identifier' ? callee.name === name : !callee.computed && callee.property?.name === name;
}

function soleAwaitedExpression(code) {
  const { statements } = browserModule(code);
  const test = statements[0]?.expression;
  if (statements.length !== 1 || test?.callee?.name !== 'test') return null;
  const body = test.arguments.at(-1)?.body?.body;
  if (body?.length !== 1 || body[0].expression?.type !== 'AwaitExpression') return null;
  return body[0].expression.argument;
}

function soleCaptionAssertion(code, role) {
  const assertion = soleAwaitedExpression(code);
  if (!singleCall(assertion, 'toHaveText')) return null;
  const expect = assertion.callee.object;
  if (!singleCall(expect, 'expect') || expect.callee.type !== 'Identifier') return null;
  const locator = expect.arguments[0];
  if (!singleCall(locator, 'getByRole') || locator.callee.object?.name !== 'page') return null;
  if (locator.arguments[0].value !== role) return null;
  const literal = assertion.arguments[0];
  return typeof literal.value === 'string' && /^[\p{L}\p{M} ]+$/u.test(literal.value) ? literal : null;
}

export function repairBaseline(code, frozen, round, requirements, snapshot) {
  if (!code || frozen || round !== 0) return code;
  const requested = requestedCaption(requirements);
  if (!requested || typeof snapshot !== 'string') return code;
  const { role, text } = requested;
  const observed = snapshot.trim().replace(/^-\s+/u, '').replace(/\s+\[ref=[\w-]+\]$/u, '');
  if (observed !== role + ' ' + text && observed !== role + ' "' + text + '"') return code;
  const previous = soleCaptionAssertion(code, role);
  if (!previous || previous.value === text) return code;
  return code.slice(0, previous.start) + JSON.stringify(text) + code.slice(previous.end);
}
