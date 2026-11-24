//! 全局 Enter（图签动作位）守卫：集中判定一次 Enter 是否应交给
//! `runTitleAction`。除既有“原生/自定义按钮已自带 Enter 激活”的排除外，
//! 目录树节点/面板内的 Enter 归树自行处理（只导航），不得再触发全局动作
//! （F4 实机验收 D-FAIL-1：已建立态动作位为“新开”，会造成第二个会话）。

/** `target` 位于目录树节点或面板内，或焦点在自带 Enter 激活的控件内。 */
export function shouldIgnoreTitleAction(
  target: EventTarget | null,
  active: Element | null,
): boolean {
  if (
    target instanceof Element &&
    target.closest('[role="treeitem"], .sftp-tree-panel') !== null
  ) {
    return true
  }
  return (
    active?.closest('input, textarea, select, button, [role="button"]') != null
  )
}