//! 原生输入提示治理（App 根挂载一次）：WebView2 会在输入框上触发自动填充、
//! 拼写检查、自动更正与自动大写，与桌面应用外观不一致。对未显式声明
//! autocomplete 的 input/textarea 写入关闭属性；已有 autocomplete（如密码
//! new-password）不覆盖，不改值/事件/IME。MutationObserver 覆盖后挂载的
//! 覆盖层与弹层输入。

const INPUT_SELECTOR = 'input, textarea'

/**
 * 对单个元素补充关闭属性；非 input/textarea 忽略。
 * autocomplete 只在未声明时补（尊重 new-password/current-password 等语义）。
 */
export function hardenNativeInput(element: Element): void {
  if (
    !(element instanceof HTMLInputElement) &&
    !(element instanceof HTMLTextAreaElement)
  ) {
    return
  }
  if (!element.hasAttribute('autocomplete')) {
    element.setAttribute('autocomplete', 'off')
  }
  element.setAttribute('spellcheck', 'false')
  element.setAttribute('autocorrect', 'off')
  element.setAttribute('autocapitalize', 'off')
}

function hardenTree(root: ParentNode): void {
  if (root instanceof Element) hardenNativeInput(root)
  for (const element of root.querySelectorAll(INPUT_SELECTOR)) {
    hardenNativeInput(element)
  }
}

/** 安装全局输入治理；返回卸载函数（只断开观察器，不回滚已写属性）。 */
export function installNativeInputHardening(
  root: Document = document,
): () => void {
  hardenTree(root)
  const observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        if (node instanceof Element) hardenTree(node)
      }
    }
  })
  observer.observe(root.documentElement, { childList: true, subtree: true })
  return () => observer.disconnect()
}