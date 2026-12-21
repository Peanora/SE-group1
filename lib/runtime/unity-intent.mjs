export function unityIntent(request) {
  if (typeof request !== 'string') return null;
  const text = request.normalize('NFKC');
  if (/(?:不用|不要|禁止|不使用|无需|不采用|without|no)\s*(?:用|使用)?\s*unity/iu.test(text)) return null;
  const explicit = /(?:^|[^a-z])unity(?:3d|[56])?(?![a-z])/iu.test(text);
  if (!explicit && /网页|浏览器|WebGL|godot|unreal|虚幻引擎|three\.js/iu.test(text)) return null;
  if (!explicit && !/(?:3D|2D|三维|二维|立体|平面).{0,32}(?:游戏|仿真|模拟器|模拟训练|交互演示)|(?:游戏|仿真|模拟器).{0,20}(?:3D|2D|三维|二维)/iu.test(text)) return null;
  return /(?:2D|二维|横版)/iu.test(text) ? '2d' : 'urp-blank';
}
