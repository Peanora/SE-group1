import { normalizeAppProfile } from './registry.mjs';

// Infer only at creation. Explicit settings and stored projects take precedence.
export function inferAppProfile(content) {
  const text = String(content).replace(/(?:非|不需要|无需|不要|不做|不提供|no|without)\s*(?:web|网页|页面|cli|sdk|前端|后端)/giu, '');
  const profile = (archetypeId, stackId) => normalizeAppProfile({ archetypeId, stackId });
  if (/全栈|前后端|后台管理系统|管理后台|full[- ]?stack/iu.test(text)) return null;
  if (/纯前端|静态(?:网[站页]|页面|站点)|static (?:web|site|page)|静态\s*web|单页应用/iu.test(text)) {
    const stack = /vue/iu.test(text) ? 'vue-vite-spa' : 'react-vite-spa';
    return profile('frontend-spa', stack);
  }
  if (/网站|网页应用|web\s*(?:应用|平台|系统|app)|浏览器页面/iu.test(text)) return null;
  const python = /\bpython\d*\b/iu.test(text);
  const cliStack = python ? 'python-cli' : /\b(?:go|golang)\b/iu.test(text) ? 'go-cli' : 'node-ts-cli';
  if (/\betl\b|worker[- ]etl|批处理任务|数据清洗流水线/iu.test(text)) return profile('worker-etl', cliStack);
  if (/命令行(?:工具|程序|应用|项目)|\bcli\b|src[/\\]cli\.|命令行.{0,20}(?:参数|输出)/iu.test(text)) return profile('cli-tool', cliStack);
  if (/\bsdk\b|npm\s*包|python\s*包/iu.test(text) && !/(?:接入|调用|集成|使用).{0,15}sdk/iu.test(text)) {
    return profile('sdk-library', python ? 'python-package' : 'ts-npm-sdk');
  }
  return null;
}
