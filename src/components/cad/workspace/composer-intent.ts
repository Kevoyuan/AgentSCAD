export function composerIntent(input: string) {
  const text = input.trim()
  if (/^(?:请)?(?:检查|验证|检查模型|检查当前模型|查看检查结果|check|validate|check model|validate model|view checks)[。!！]?$/i.test(text)) return 'check'
  if (/^(?:请)?(?:自动)?(?:修复|修复模型|修复当前模型|修复错误|repair|fix|fix model|repair model)[。!！]?$/i.test(text)) return 'repair'
  if (/^(?:\/ask\s|问[：:]|为什么|怎么|如何|解释|请问|what |how |why |explain )|[?？]$/i.test(text)) return 'ask'
  return 'design'
}
