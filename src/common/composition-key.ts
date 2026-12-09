// 不依赖编辑器运行时，供工作台和各编辑面共同避开输入法候选按键。
export function isCompositionKey(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229
    || (typeof Element !== 'undefined' && event.target instanceof Element && !!event.target.closest('[data-ziedit-composing]'));
}
