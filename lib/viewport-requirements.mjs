/** Detect explicit UI viewport obligations, without treating phone data fields as layout requirements. */
export function requiresViewportProof(requirement) {
  const text = [requirement.title, requirement.description, requirement.sourceQuote, requirement.text,
    ...(Array.isArray(requirement.acceptance) ? requirement.acceptance : [])].filter(value => typeof value === 'string').join('\n');
  return text.split(/[。；;\n]/u).some(clause => {
    if (/无需|无须|不要求|不支持|不需要|暂不|后续再|out of scope|not required/iu.test(clause)) return false;
    return /响应式|responsive|(?:屏幕|视口)适配/iu.test(clause)
      || /(?:手机(?!号)|移动端|窄屏|多设备|多终端|\bmobile\b)/iu.test(clause)
        && /界面|页面|浏览器|操作|可用|适配|布局|显示|\busable\b|\blayout\b/iu.test(clause);
  });
}
