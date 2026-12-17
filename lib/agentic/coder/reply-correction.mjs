import { correctableReply } from '../../core/managed-reply.mjs';

function correctionPrompt(error) {
  return [
    error.message, '这次返回的整批工具请求均未执行。之前已成功写入的文件保留，不要重复提交。',
    '请根据当前进度重新输出完整合法的 JSON 对象。每轮最多改一个文件，其他文件在后续轮次提交。',
    '使用 {"calls":[{"name":"工具名","arguments":{}}]}，只用本次提供的工具。禁止 Markdown、注释和尾逗号。',
    '字符串内的换行、引号、反斜杠都须按 JSON 转义。例如正则中的 \\. 要编码为 \\\\.。不要改变目标或测试断言。',
  ].join('\n');
}

// This runs inside the ordinary turn loop. A correction is a new, metered
// request with a fresh cancellation/budget check, never a blind transport retry.
export function hasCorrectionBudget(ctx) {
  return ctx.turns < ctx.maxTurns && ctx.rawLlm?.hasCallBudget?.() !== false;
}

export async function requestCodingTurn(ctx, request, client, state, messages) {
  try {
    return await ctx.wrappedChat(request, client);
  } catch (error) {
    const hooks = ctx.stageHooks;
    if (!correctableReply(error) || hooks?.failFast || ctx.combinedSignal.aborted) throw error;
    if (error.receipt) ctx.receipts.push(error.receipt);
    if (state.corrected || state.stageTurns >= state.stageMaxTurns || !hasCorrectionBudget(ctx)) throw error;
    state.corrected = true;
    await hooks?.requestCorrection?.(error.rejection);
    ctx.combinedSignal.throwIfAborted();
    ctx.tracer?.log?.('coding', 'warn', 'reply_correction', error.message + '本批未执行，原执行人按文件纠正。');
    messages.push({ role: 'user', content: correctionPrompt(error) });
    return null;
  }
}
