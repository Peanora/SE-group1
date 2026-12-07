export interface ProviderPreset {
  id: string;
  vendor: string;
  badge: string;
  tone: 'emerald' | 'indigo' | 'sky' | 'violet' | 'blue' | 'amber' | 'slate' | 'teal';
  defaultName: string;
  baseUrl: string;
  defaultModel: string;
  models: string[];
  keyPlaceholder: string;
  hint: string;
  jsonMode: boolean;
  thinking: '' | 'enabled' | 'disabled';
  local?: boolean;
}

export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: 'openai',
    vendor: 'OpenAI GPT',
    badge: 'GPT',
    tone: 'emerald',
    defaultName: 'OpenAI GPT',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4.1',
    models: ['gpt-5.4', 'gpt-4.1', 'gpt-4.1-mini', 'gpt-4o', 'o3-mini'],
    keyPlaceholder: 'sk-proj-...',
    hint: 'OpenAI 官方接口，粘贴 API Key 即可开用 GPT 系列模型。',
    jsonMode: true,
    thinking: '',
  },
  {
    id: 'gemini',
    vendor: 'Google Gemini',
    badge: 'Gemini',
    tone: 'indigo',
    defaultName: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    defaultModel: 'gemini-2.5-pro',
    models: ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.0-flash'],
    keyPlaceholder: 'AIzaSy...',
    hint: 'Google AI Studio 官方 OpenAI 兼容入口，直接填 Gemini API Key。',
    jsonMode: true,
    thinking: '',
  },
  {
    id: 'deepseek',
    vendor: 'DeepSeek',
    badge: 'DeepSeek',
    tone: 'sky',
    defaultName: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    models: ['deepseek-chat', 'deepseek-reasoner'],
    keyPlaceholder: 'sk-...',
    hint: '深度求索官方接口，代码生成与规划性价比极高。',
    jsonMode: true,
    thinking: '',
  },
  {
    id: 'openrouter',
    vendor: 'OpenRouter (Claude)',
    badge: 'Claude',
    tone: 'violet',
    defaultName: 'OpenRouter Claude',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'anthropic/claude-sonnet-4',
    models: ['anthropic/claude-sonnet-4', 'openai/gpt-4.1', 'google/gemini-2.5-pro', 'deepseek/deepseek-chat-v3-0324'],
    keyPlaceholder: 'sk-or-v1-...',
    hint: '统一网关，一把 Key 调用 Claude、GPT、Gemini 等主流模型。',
    jsonMode: true,
    thinking: '',
  },
  {
    id: 'zhipu',
    vendor: '智谱 GLM',
    badge: 'GLM',
    tone: 'blue',
    defaultName: '智谱 GLM',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4-plus',
    models: ['glm-4-plus', 'glm-4.5', 'glm-4-flash'],
    keyPlaceholder: '粘贴智谱开放平台 API Key',
    hint: '智谱 AI 官方接口，中文需求与架构规划稳定。',
    jsonMode: true,
    thinking: '',
  },
  {
    id: 'qwen',
    vendor: '通义千问 Qwen',
    badge: 'Qwen',
    tone: 'amber',
    defaultName: '通义千问 Qwen',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen3-coder-plus',
    models: ['qwen3-coder-plus', 'qwen-max', 'qwen-plus'],
    keyPlaceholder: 'sk-...',
    hint: '阿里云百炼 DashScope 兼容接口，含 Qwen Coder 专用编码模型。',
    jsonMode: true,
    thinking: '',
  },
  {
    id: 'kimi',
    vendor: 'Moonshot Kimi',
    badge: 'Kimi',
    tone: 'slate',
    defaultName: 'Moonshot Kimi',
    baseUrl: 'https://api.moonshot.cn/v1',
    defaultModel: 'kimi-k2-0711-preview',
    models: ['kimi-k2-0711-preview', 'moonshot-v1-128k'],
    keyPlaceholder: 'sk-...',
    hint: '月之暗面官方接口，擅长长需求文档解析。',
    jsonMode: true,
    thinking: '',
  },
  {
    id: 'ollama',
    vendor: '本地 Ollama',
    badge: 'Local',
    tone: 'teal',
    defaultName: '本地 Ollama',
    baseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen2.5-coder:32b',
    models: ['qwen2.5-coder:32b', 'deepseek-r1:14b', 'llama3.3:70b'],
    keyPlaceholder: '本机服务无需填写密钥',
    hint: '本机离线推理，免 API Key 且数据不出本机。',
    jsonMode: true,
    thinking: '',
    local: true,
  },
];

export function detectPresetByUrl(baseUrl: string): ProviderPreset | undefined {
  const lower = String(baseUrl || '').toLowerCase();
  if (!lower) return undefined;
  return PROVIDER_PRESETS.find(preset => {
    try {
      return lower.includes(new URL(preset.baseUrl).hostname);
    } catch {
      return false;
    }
  });
}

export function uniqueProviderName(baseName: string, existingNames: string[]): string {
  const used = new Set(existingNames.map(n => n.trim()));
  if (!used.has(baseName)) return baseName;
  for (let i = 2; i <= 30; i += 1) {
    const candidate = `${baseName} ${i}`;
    if (!used.has(candidate)) return candidate;
  }
  return `${baseName} ${Date.now() % 1000}`;
}
