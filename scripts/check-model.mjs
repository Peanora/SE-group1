import { loadEnv } from '../server.mjs';
import { getModelConfig } from '../lib/core/model-config.mjs';
import { createAgenticLlm, extractJsonObject } from '../lib/agentic/llm.mjs';
import { buildSpecMessages } from '../lib/agentic/prompts/spec.mjs';
import { normalizeSpec } from '../lib/agentic/planning.mjs';

await loadEnv();
const config = getModelConfig();
if (!config.configured) {
  console.error('模型配置未完成。请在本地 .env 中填写 LLM_BASE_URL、LLM_MODEL 和 LLM_API_KEY；不要将密钥发到聊天或提交 Git。');
  process.exitCode = 2;
} else {
  console.log(`正在检查模型连接：${config.model}（不输出密钥）`);
  try {
    const llm = createAgenticLlm();
    const res = await llm.chat({
      role: 'spec',
      purpose: 'model_check',
      jsonMode: true,
      maxOutputTokens: 2048,
      messages: buildSpecMessages({
        requirements: '用户可以新增待办事项，并在刷新页面后继续看到已保存的事项。',
      }),
    });
    const { spec } = normalizeSpec(extractJsonObject(res.content), '用户可以新增待办事项，并在刷新页面后继续看到已保存的事项。');
    console.log(`连接与 JSON 规格校验通过，返回 ${spec.requirements.length} 条可追溯需求。`);
  } catch (error) {
    console.error(`检查未通过：${error.message}`);
    process.exitCode = 1;
  }
}
