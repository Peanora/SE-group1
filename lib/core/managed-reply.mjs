// Only the host adapter constructs this after the CLI has finished and before
// *any* virtual call is dispatched. Never trust a model-supplied code or flag.
export const toolReplyCodes = new Set(['cli_tool_json', 'cli_tool_schema', 'cli_tool_forbidden', 'cli_native_forbidden']);
const correctable = new Set(['cli_tool_json', 'cli_tool_schema']);

function location(error, text) {
  // SyntaxError.message may include user code. Retain only numeric offsets.
  const found = /\bposition (\d+)(?: \(line (\d+) column (\d+)\))?/u.exec(error.message);
  if (!found || Number(found[1]) > text.length) return {};
  const position = Number(found[1]);
  const lines = text.slice(0, position).split(/\r\n?|\n/u);
  return { position, line: Number(found[2]) || lines.length, column: Number(found[3]) || lines.at(-1).length + 1 };
}

function description(code, info) {
  if (code === 'cli_native_forbidden') return '文本阶段出现未经授权的本机工具操作，停止执行并保留现场。';
  if (code === 'cli_tool_forbidden') return 'CLI 请求了未授权的工具或违反指定的工具选择，已拒绝。';
  if (code === 'cli_tool_schema') return info.callIndex
    ? '第 ' + info.callIndex + ' 项工具参数不符合声明，请检查必填字段、类型和多余参数。'
    : '工具请求结构无效。calls 须为非空数组，每项包含 name 和对象类型的 arguments。';
  const where = info.line ? '（第 ' + info.line + ' 行第 ' + info.column + ' 列）' : '';
  return '工具请求 JSON 语法错误' + where + '。';
}

export class ManagedReplyError extends Error {
  constructor(code, usage, info = {}) {
    super(description(code, info));
    this.code = code;
    // A read-only native session may already have acted. It supplies no
    // managed usage argument and cannot grant permission to reissue a turn.
    if (usage === undefined) return;
    this.cliUsage = usage;
    if (correctable.has(code)) this.rejection = { code, ...info, executed: 0 };
  }
}

export function parseVirtualReply(text, usage) {
  const body = text.replace(/^ *\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60\s*$/giu, '');
  try { return JSON.parse(body); }
  catch (cause) { throw new ManagedReplyError('cli_tool_json', usage, location(cause, body)); }
}

export function correctableReply(error) {
  return error instanceof ManagedReplyError && error.rejection?.executed === 0 && correctable.has(error.code);
}

// The managed tools use the object/array/primitive subset of JSON Schema.
// Check every item before returning a dispatchable batch. File permissions,
// path safety and dynamic business preconditions remain the executor's job.
function validObject(value, schema) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (schema.required?.some(key => !Object.hasOwn(value, key))) return false;
  const properties = schema.properties ?? {};
  return Object.entries(value).every(([key, item]) => Object.hasOwn(properties, key)
    ? matchesParameter(item, properties[key]) : schema.additionalProperties !== false);
}

function matchesParameter(value, schema) {
  if (!schema) return true;
  if (schema.enum && !schema.enum.includes(value)) return false;
  switch (schema.type) {
    case 'object': return validObject(value, schema);
    case 'array': return Array.isArray(value) && value.every(item => matchesParameter(item, schema.items));
    case 'integer': return Number.isSafeInteger(value);
    case 'number': return Number.isFinite(value);
    case 'boolean': case 'string': return typeof value === schema.type;
    case 'null': return value === null;
    default: return true;
  }
}

export function validateManagedArguments(calls, tools, usage) {
  const schemas = new Map(tools.map(t => [t.function?.name, t.function?.parameters]));
  for (const [index, call] of calls.entries()) {
    const args = call?.arguments;
    if (typeof call?.name !== 'string' || !args || typeof args !== 'object' || Array.isArray(args)
        || !matchesParameter(args, schemas.get(call.name)))
      throw new ManagedReplyError('cli_tool_schema', usage, { callIndex: index + 1 });
  }
}
