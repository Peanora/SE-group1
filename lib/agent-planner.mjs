import { createEngineeringModel } from './engineering-model.mjs';
import { configuredModelPrice } from './planned-model-cost.mjs';
import { isCodexModel } from './codex-provider.mjs';

export function modelConfigured(config) {
  if (isCodexModel(config)) return typeof config.model === 'string' && !!config.model.trim();
  try {
    const url = new URL(config.baseUrl);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash
      && !!config.model?.trim() && (!!config.apiKey?.trim() || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
  } catch { return false; }
}

/** Each native request owns a snapshot; returning its original Promise retains transport evidence. */
export function createAgentPlanner(planner, settings) {
  return { ...planner,
    recordsModelPricing: true,
    usesLocalCodex(role) {
      try { return isCodexModel(settings.resolve(role)); }
      catch { return false; }
    },
    getModelConfig() {
      try {
        const config = settings.resolve('spec');
        return { configured: modelConfigured(config), model: config.model, baseUrl: config.baseUrl };
      } catch { return { configured: false, model: '', baseUrl: '' }; }
    },
    analyzeWithModel(source, name, { onModelPrice, ...options } = {}) {
      const { pricing, ...config } = settings.resolve('spec');
      onModelPrice?.(configuredModelPrice({ ...config, pricing }));
      return planner.analyzeWithModel(source, name, { ...options, config });
    },
    createEngineeringModel({ onModelPrice, timeoutMs, ...options } = {}) {
      const { pricing, ...config } = settings.resolve('engineering');
      onModelPrice?.(configuredModelPrice({ ...config, pricing }));
      const requestConfig = timeoutMs === undefined ? config : { ...config, timeoutMs };
      return (planner.createEngineeringModel ?? createEngineeringModel)({ ...options, config: requestConfig });
    },
  };
}
