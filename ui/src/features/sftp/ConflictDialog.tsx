//! 冲突处理对话框（M2a Task 10/11 契约）：上传/下载目标已存在时三选一。
//!
//! - 覆盖 / 跳过 / 重命名（重命名候选名由后端 `rename_candidate` 生成）；
//! - 展示目标路径与候选名（完整路径、等宽、可选中）；总览可传只读主机
//!   标签（`hostLabel`，不含凭证/地址）；重命名分支固定说明
//!   “从零开始、旧临时文件不会自动删除”（评审 M1）；
//! - 覆盖为破坏性动作：`btn-danger` 底 + `--on-danger` 文字；
//! - Esc 与背板取消一律按 `skip` 返回（安全、不覆盖）；初始焦点落跳过；
//! - 跨请求输入闸门（评审 C1）：新实例挂载后的 ARM 窗口内忽略指针/Enter
//!   激活（含背板），防止同一坐标快速双击把上一条选择施加到下一条；Esc
//!   始终立即按 skip；
//! - 与 ConfirmDialog 同一 overlay 语法与 alertdialog 顶层栈（后开者唯一
//!   顶层，只有顶层响应 Esc/初始焦点；表单键盘动作不冒泡至全局快捷键）。

import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useAlertDialogFocusTrap } from '../../components/useAlertDialogFocusTrap'
import { isUpdatePromptOpen } from '../../components/updatePromptGuard'
import type { ConflictStrategy } from './transferApi'

/** 新冲突实例输入闸门时长（C1：350-500ms 区间）。 */
export const CONFLICT_ARM_WINDOW_MS = 400

export interface ConflictDialogProps {
  open: boolean
  /** 冲突目标路径（上传为远端目标、下载为本地目标）。 */
  targetPath: string
  /** 只读主机归属标签（F3 Task 2 总览；缺省不渲染，不显示凭证）。 */
  hostLabel?: string
  /** 后端生成的重命名候选（裸文件名，如 `a (1).txt`；缺省时按钮用通用文案）。 */
  renameCandidate?: string
  /** 批量操作请求：展示“对本次批量剩余冲突应用同一策略”复选框。 */
  allowApplyToAll?: boolean
  /** 用户选择（Esc/背板 → skip）；第二参数仅勾选 applyToAll 时为 true。
   * 调用方负责关闭并推进下一个冲突请求。 */
  onResolve: (strategy: ConflictStrategy, applyToAll?: boolean) => void
  /** 输入闸门时长（默认 `CONFLICT_ARM_WINDOW_MS`；测试传 0 关闭）。 */
  armWindowMs?: number
}

/** basename（兼容 `/` 与 `\`；按钮文案只显示末段候选名）。 */
function basename(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '')
  const index = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  if (index < 0) return path
  const name = trimmed.slice(index + 1)
  return name === '' ? path : name
}

export default function ConflictDialog({
  open,
  targetPath,
  hostLabel,
  renameCandidate,
  allowApplyToAll = false,
  onResolve,
  armWindowMs = CONFLICT_ARM_WINDOW_MS,
}: ConflictDialogProps) {
  const { t } = useTranslation()
  // 顶层仲裁（N-03）：与 ConfirmDialog/HostKeyDialog 共用登记栈；只有顶层
  // 接管 Tab/焦点与 Esc。
  const panelRef = useRef<HTMLDivElement>(null)
  const { isTop, zIndex } = useAlertDialogFocusTrap({ open, panelRef })
  const skipRef = useRef<HTMLButtonElement>(null)
  // 最新回调引用：监听器无需随每次渲染重设（父组件通常传内联函数）。
  const resolveRef = useRef(onResolve)
  // 单次打开只接受一个选择（防双击/快捷键重复 resolve 推进下一条请求）。
  const settledRef = useRef(false)
  // applyToAll 仅当前冲突实例有效：以 open+目标+候选为键，重开/换目标自动
  // 视为未勾选（批次边界由上层包装器）。
  const conflictKey = `${open ? '1' : '0'}\u0000${targetPath}\u0000${renameCandidate ?? ''}`
  const [applyToAllState, setApplyToAllState] = useState({
    key: conflictKey,
    checked: false,
  })
  const applyToAllChecked =
    applyToAllState.key === conflictKey && applyToAllState.checked
  // 输入闸门截止时间：新实例（或目标切换）后的 ARM 窗口内忽略激活。
  // 初始值 0，挂载 effect 设置截止时间（渲染期间不调用 Date.now）。
  const armedAtRef = useRef(0)

  useEffect(() => {
    resolveRef.current = onResolve
  })

  useEffect(() => {
    settledRef.current = false
    armedAtRef.current = Date.now() + armWindowMs
  }, [open, targetPath, renameCandidate, armWindowMs])

  /** 激活（指针/Enter/Space）在闸门窗口内忽略；Esc 取消不受闸门限制。
   * 背板/Esc 只跳过当前冲突（allowBatch=false），只有显式策略按钮在勾选时
   * 才携带 applyToAll。 */
  const choose = (
    strategy: ConflictStrategy,
    options: { immediate?: boolean; allowBatch?: boolean } = {},
  ): void => {
    const { immediate = false, allowBatch = true } = options
    if (settledRef.current) return
    if (!immediate && Date.now() < armedAtRef.current) return
    settledRef.current = true
    const applyToAll =
      allowBatch && !immediate && allowApplyToAll && applyToAllChecked
    if (applyToAll) resolveRef.current(strategy, true)
    else resolveRef.current(strategy)
  }

  // 顶层：初始焦点在跳过（安全侧）；Esc = 跳过（立即生效）。被上层覆盖
  // 时不响应。N-05：更新提示系统级优先，打开期间让出焦点与 Esc。
  // N-08：Esc 监听始终注册（提示可能先于本对话框打开），按键时再判断
  // 提示层；提示关闭后 Esc 自动恢复。
  useEffect(() => {
    if (!open || !isTop) return
    if (!isUpdatePromptOpen()) skipRef.current?.focus()
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      if (isUpdatePromptOpen()) return
      event.preventDefault()
      choose('skip', { immediate: true, allowBatch: false })
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // choose 经 ref 读取最新回调；重开/换目标时重设监听与初始焦点。
  }, [open, isTop, targetPath, renameCandidate])

  if (!open) return null

  const candidateName = renameCandidate === undefined ? null : basename(renameCandidate)
  const renameLabel =
    candidateName === null
      ? t('transfer.conflictRename')
      : t('transfer.conflictRenameTo', { name: candidateName })
  const title = t('transfer.conflictTitle')

  return (
    <div
      className="overlay-backdrop"
      data-testid="conflict-backdrop"
      style={{ zIndex }}
      onMouseDown={(event) => {
        // 背板取消按跳过返回（安全默认）；即使已勾选 applyToAll 也只跳过
        // 当前冲突，不把取消扩散到批量剩余项。
        if (event.target !== event.currentTarget) return
        event.preventDefault()
        choose('skip', { allowBatch: false })
      }}
    >
      <div
        ref={panelRef}
        role="alertdialog"
        aria-modal="true"
        aria-label={title}
        className="overlay-panel confirm-dialog conflict-dialog"
        data-testid="conflict-dialog"
        tabIndex={-1}
        onKeyDown={(event) => {
          // 非顶层不参与键盘动作（阻断原生按钮激活与全局快捷键冒泡）。
          if (!isTop) {
            if (event.key === 'Enter' || event.key === ' ') event.preventDefault()
            if (event.key === 'Enter' || event.ctrlKey || event.metaKey || event.altKey) {
              event.stopPropagation()
            }
            return
          }
          // Enter 交给聚焦按钮原生激活；Esc 由 window 监听统一处理。
          if (event.key === 'Enter' || event.ctrlKey || event.metaKey || event.altKey) {
            event.stopPropagation()
          }
        }}
      >
        <h2 className="overlay-title">{title}</h2>
        <p className="overlay-hint">{t('transfer.conflictMessage')}</p>
        {hostLabel !== undefined && (
          <div className="conflict-row">
            <span className="conflict-label">
              {t('transfer.conflictHostLabel')}
            </span>
            <span
              className="conflict-path"
              data-testid="conflict-host"
              title={hostLabel}
            >
              {hostLabel}
            </span>
          </div>
        )}
        <div className="conflict-row">
          <span className="conflict-label">{t('transfer.conflictTargetLabel')}</span>
          <span
            className="conflict-path"
            data-testid="conflict-target"
            title={targetPath}
          >
            {targetPath}
          </span>
        </div>
        {renameCandidate !== undefined && (
          <div className="conflict-row">
            <span className="conflict-label">
              {t('transfer.conflictCandidateLabel')}
            </span>
            <span
              className="conflict-path"
              data-testid="conflict-candidate"
              title={renameCandidate}
            >
              {renameCandidate}
            </span>
          </div>
        )}
        {/* 重命名语义固定说明（评审 M1）：新目标没有旧 `.part` 进度，且
            旧临时文件不会自动清理（避免用户误以为续传/清理）。 */}
        <p
          className="overlay-hint conflict-rename-note"
          data-testid="conflict-rename-note"
        >
          {t('transfer.conflictRenameNote')}
        </p>
        {allowApplyToAll && (
          <label className="conflict-apply-all">
            <input
              type="checkbox"
              checked={applyToAllChecked}
              onChange={(event) =>
                setApplyToAllState({
                  key: conflictKey,
                  checked: event.target.checked,
                })
              }
            />
            <span>{t('transfer.conflictApplyToAll')}</span>
          </label>
        )}
        <div className="overlay-actions">
          <button
            ref={skipRef}
            type="button"
            className="btn"
            onClick={() => choose('skip')}
          >
            {t('transfer.conflictSkip')}
          </button>
          <button type="button" className="btn" onClick={() => choose('rename')}>
            {renameLabel}
          </button>
          <button
            type="button"
            className="btn btn-danger"
            onClick={() => choose('overwrite')}
          >
            {t('transfer.conflictOverwrite')}
          </button>
        </div>
      </div>
    </div>
  )
}
