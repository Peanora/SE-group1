// Track the specific value returned by login, never match nearby assertion text
// or include credential literals in diagnostics. Syntax errors are handled by the
// existing module check. Each block gets a separate lexical binding map.
const LOGIN_FN = /^(?:handle)?(?:login(?:user)?|signin|authenticate(?:user)?)$/iu;
const LOGIN_ROUTE = /\/(?:login|signin|session)\/?(?:\?|$)/iu;
const INVALID = /wrong|bad(?:pass|[-_ ]|$)|incorrect|invalid|错误|无效/iu;
const property = node => node?.name ?? node?.value;
const called = call => property(call?.callee?.property ?? call?.callee);
const unwrap = node => node?.type === 'AwaitExpression' ? node.argument : node;

function visit(node, bindings, fn) {
  if (!node?.type) return;
  const local = node.type === 'BlockStatement' || /Function/u.test(node.type) ? new Map(bindings) : bindings;
  for (const param of node.params ?? []) local.delete(param.name);
  fn(node, local);
  for (const child of Object.values(node)) {
    if (Array.isArray(child)) child.forEach(item => visit(item, local, fn));
    else if (child?.type) visit(child, local, fn);
  }
}

function isLoginCall(call, aliases) {
  if (call?.type !== 'CallExpression') return false;
  return LOGIN_FN.test(called(call)) || aliases.has(called(call))
    || call.arguments.some(a => typeof a?.value === 'string' && LOGIN_ROUTE.test(a.value));
}

function badInput(call) {
  for (const arg of call.arguments) {
    if (arg.value === false || INVALID.test(arg.value ?? '')) return true;
    if (arg.type !== 'ObjectExpression') continue;
    const password = arg.properties.find(p => /^(?:password|passwd|pwd|credential)$/iu.test(property(p.key)));
    if (password && INVALID.test(property(password.value) ?? '')) return true;
  }
  return false;
}

function isStatusOf(node, bindings, aliases) {
  const expr = node?.type === 'LogicalExpression' ? node.left : node;
  if (expr?.type !== 'MemberExpression' || !/^(?:status|statusCode)$/u.test(property(expr.property))) return false;
  const object = unwrap(expr.object);
  if (object?.type === 'Identifier') return bindings.get(object.name) === true;
  return isLoginCall(object, aliases) && badInput(object);
}

function passesStatus(expr, bindings) {
  if (!expr) return false;
  if (expr.type === 'Identifier') return bindings.get(expr.name) === true;
  if (expr.type === 'ObjectExpression') {
    return expr.properties.some(p => property(p.key) === 'status' && isStatusOf(p.value, bindings, new Set()));
  }
  if (expr.type !== 'CallExpression') return false;
  if (LOGIN_FN.test(called(expr))) return true;
  return /(?:response|error|reply|status|json)/iu.test(called(expr)) && isStatusOf(expr.arguments[0], bindings, new Set());
}

function findPassthrough(ast) {
  const aliases = new Set();
  let match = false;
  visit(ast, new Map(), (node, bindings) => {
    if (node.type === 'VariableDeclarator') {
      const call = unwrap(node.init);
      bindings.set(node.id.name, call?.type === 'CallExpression' && LOGIN_FN.test(called(call)));
    }
    if (node.type === 'AssignmentExpression') bindings.delete(node.left.name);
    if (node.type === 'ReturnStatement' && passesStatus(unwrap(node.argument), bindings)) match = true;
    if (node.type === 'ArrowFunctionExpression' && passesStatus(unwrap(node.body), bindings)) {
      match = true;
      // Only the declaration at the call site may name a forwarding helper.
    }
    if (node.type === 'VariableDeclarator' && node.init?.type === 'ArrowFunctionExpression'
      && passesStatus(unwrap(node.init.body), bindings)) aliases.add(node.id.name);
  });
  return { match, aliases };
}

function findAssertions(file, ast, aliases) {
  const observations = [];
  visit(ast, new Map(), (node, bindings) => {
    if (node.type === 'VariableDeclarator' || node.type === 'AssignmentExpression') {
      const name = (node.id ?? node.left).name;
      const call = unwrap(node.init ?? node.right);
      bindings.set(name, isLoginCall(call, aliases) && badInput(call));
    }
    if (node.type !== 'CallExpression' || !/^(?:strictEqual|equal)$/u.test(called(node))) return;
    const [actual, expected] = node.arguments;
    if (![400, 401, 403].includes(expected?.value) || !isStatusOf(actual, bindings, aliases)) return;
    observations.push({ file, line: node.loc.start.line, status: expected.value });
  });
  return observations;
}

export function collectLoginExpectations(astByPath) {
  const passthroughFiles = [];
  const aliases = new Set();
  for (const [file, ast] of astByPath) {
    if (!/^src\/.*\.[cm]?js$/u.test(file)) continue;
    const found = findPassthrough(ast);
    if (found.match) passthroughFiles.push(file);
    for (const name of found.aliases) aliases.add(name);
  }
  const observations = [];
  if (passthroughFiles.length) {
    for (const [file, ast] of astByPath) {
      if (/^tests\/.*\.test\.[cm]?js$/u.test(file)) observations.push(...findAssertions(file, ast, aliases));
    }
  }
  return { observations, passthroughFiles };
}
