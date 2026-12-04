//! 快捷命令管理覆盖层（M2c Task 2）。
//!
//! 结构：标题行（快捷命令 + 新建 + 关闭）→ 内容滚动区（只读/损坏提示 →
//! 计数与状态 → 列表/空态/加载/错误）。新建与编辑使用应用内表单
//! （alertdialog），删除复用共享 ConfirmDialog；不出现任何原生弹窗。
//!
//! 行为边界：
//! - 打开即读取 `quick_commands_status` + `quick_commands_list`（并行）；
//!   读取失败显示可重试错误，期间禁止编辑；
//! - 只读（未来版本/损坏隔离失败）与损坏通知只显示文件名，路径仅用于
//!   “在资源管理器中显示”（`local_reveal_path`）；
//! - 新建/编辑/删除/重排成功后重新读取列表；失败按结构化 `code` 映射
//!   i18n，并按 `field` 聚焦表单字段，不渲染 `detail`/后端英文/路径；
//! - 200 条上限：达到后新建按钮 aria-disabled 并显示上限提示；
//! - 重排为相邻上/下移（原生按钮，Enter/Space 可操作），提交完整 id 集合；
//! - 焦点：复用设置页焦点陷阱（alertdialog 打开时让出），Esc/背板关闭，
//!   关闭归还入口；表单与删除确认打开期间背景快捷键不穿透。

import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowDown, ArrowUp, Pencil, Plus, Trash2, X } from 'lucide-react'
import ConfirmDialog from '../../components/ConfirmDialog'
import OverlayBackdrop from '../../components/OverlayBackdrop'
import { useAlertDialogFocusTrap } from '../../components/useAlertDialogFocusTrap'
import { isUpdatePromptOpen } from '../../components/updatePromptGuard'
import { useModalFocusTrap } from '../../components/useModalFocusTrap'
import { useUpdateStore } from '../update/updateStore'
import {
  MAX_QUICK_COMMANDS,
  commandSummary,
  deleteQuickCommand,
  fetchQuickCommandsStatus,
  listQuickCommands,
  newQuickCommandId,
  parseQuickCommandError,
  quickCommandErrorKey,
  reorderQuickCommands,
  revealQuickCommandsBackup,
  stripTrailingNewlines,
  upsertQuickCommand,
  validateQuickCommandDraft,
  type QuickCommand,
  type QuickCommandFailureCode,
  type QuickCommandField,
  type QuickCommandsStatus,
} from './quickCommands'

export interface QuickCommandManagerProps {
  /** 是否打开；关闭即卸载并丢弃表单草稿。 */
  open: boolean
  /** 关闭请求（关闭按钮/Esc/背板）。 */
  onClose: () => void
}

/** 快捷命令管理覆盖层：关闭即卸载，避免草稿/异步状态跨会话残留。 */
export default function QuickCommandManager({
  open,
  onClose,
}: QuickCommandManagerProps) {
  if (!open) return null
  return <QuickCommandManagerPanel onClose={onClose} />
}

type LoadState = 'loading' | 'ready' | 'error'

interface ActionError {
  key: string
  code: QuickCommandFailureCode | null
}

interface FormTarget {
  mode: 'new' | 'edit'
  command: QuickCommand | null
}

function QuickCommandManagerPanel({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation()
  const idSeed = useId()
  const titleId = `${idSeed}-title`
  // 系统级更新提示打开期间让出 Esc 与焦点陷阱（与设置页同一纪律）。
  const updatePromptOpen = useUpdateStore((state) => state.promptOpen)
  const panelRef = useRef<HTMLDivElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const newRef = useRef<HTMLButtonElement>(null)
  const aliveRef = useRef(true)
  const busyRef = useRef(false)
  const onCloseRef = useRef(onClose)
  useEffect(() => {
    onCloseRef.current = onClose
  })

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  const [loadState, setLoadState] = useState<LoadState>('loading')
  const [commands, setCommands] = useState<QuickCommand[]>([])
  const [status, setStatus] = useState<QuickCommandsStatus | null>(null)
  const [actionError, setActionError] = useState<ActionError | null>(null)
  const [revealFailed, setRevealFailed] = useState(false)
  const [statusMessage, setStatusMessage] = useState<string | null>(null)
  const [form, setForm] = useState<FormTarget | null>(null)
  const [pendingDelete, setPendingDelete] = useState<QuickCommand | null>(null)
  const [busy, setBusy] = useState(false)

  /** 读取状态与列表；失败进入可重试错误态（期间禁止编辑）。 */
  const load = useCallback(async (): Promise<void> => {
    setLoadState('loading')
    setActionError(null)
    try {
      const [nextStatus, nextCommands] = await Promise.all([
        fetchQuickCommandsStatus(),
        listQuickCommands(),
      ])
      if (!aliveRef.current) return
      setStatus(nextStatus)
      setCommands(nextCommands)
      setLoadState('ready')
    } catch {
      if (!aliveRef.current) return
      setStatus(null)
      setCommands([])
      setLoadState('error')
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  /** 静默刷新列表（保存/删除/重排后）；失败显示可重试错误，保留当前列表。 */
  const reloadList = useCallback(async (): Promise<void> => {
    try {
      const rows = await listQuickCommands()
      if (!aliveRef.current) return
      setCommands(rows)
    } catch {
      if (!aliveRef.current) return
      setActionError({ key: 'quickCommands.loadFailed', code: null })
    }
  }, [])

  // 初始焦点落关闭按钮；加载完成且可编辑时，若用户尚未移动焦点则转到
  // 主操作「新建」。只读/加载失败保持关闭按钮，不把焦点落在不可用动作上。
  useModalFocusTrap({
    open: !updatePromptOpen,
    panelRef,
    initialFocusRef: closeRef,
  })

  const statusReady = loadState === 'ready' && status !== null
  const readOnly = status === null || status.readOnly
  const rowActionsDisabled = readOnly || busy
  const atLimit = commands.length >= MAX_QUICK_COMMANDS
  const newDisabled = rowActionsDisabled || atLimit

  useEffect(() => {
    if (!statusReady || readOnly || atLimit) return
    if (document.activeElement !== closeRef.current) return
    if (document.querySelector('[role="alertdialog"]') !== null) return
    newRef.current?.focus({ preventScroll: true })
  }, [atLimit, readOnly, statusReady])

  // Esc 关闭：中文输入法组合中不关闭；alertdialog（表单/删除确认）打开时
  // 让出；写入进行中（删除/重排）锁定关闭；更新提示层打开时让出（Esc 归
  // 更新对话框的“稍后”）。
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.isComposing) return
      if (document.querySelector('[role="alertdialog"]') !== null) return
      if (updatePromptOpen) return
      if (busyRef.current) return
      event.preventDefault()
      onCloseRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [updatePromptOpen])

  /** 面板 keydown：Enter/Ctrl/Meta/Alt 不冒泡到全局快捷键；Tab/Esc 保留。 */
  const onPanelKeyDown = (
    event: ReactKeyboardEvent<HTMLDivElement>,
  ): void => {
    if (event.key === 'Enter' || event.ctrlKey || event.metaKey || event.altKey) {
      event.stopPropagation()
    }
  }

  const openNewForm = (): void => {
    if (newDisabled) return
    setActionError(null)
    setStatusMessage(null)
    setForm({ mode: 'new', command: null })
  }

  const openEditForm = (command: QuickCommand): void => {
    if (rowActionsDisabled) return
    setActionError(null)
    setStatusMessage(null)
    setForm({ mode: 'edit', command })
  }

  const requestDelete = (command: QuickCommand): void => {
    if (rowActionsDisabled) return
    setActionError(null)
    setStatusMessage(null)
    setPendingDelete(command)
  }

  /** 保存成功：关闭表单、提示并重新读取列表（排序/长度以存储为准）。 */
  const handleSaved = (saved: QuickCommand): void => {
    setForm(null)
    setStatusMessage(t('quickCommands.saved', { name: saved.name }))
    void reloadList()
  }

  const performDelete = async (): Promise<void> => {
    const target = pendingDelete
    setPendingDelete(null)
    if (target === null || busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setActionError(null)
    setStatusMessage(null)
    try {
      await deleteQuickCommand(target.id)
      if (!aliveRef.current) return
      setStatusMessage(t('quickCommands.deleted', { name: target.name }))
      await reloadList()
    } catch (raw: unknown) {
      if (!aliveRef.current) return
      const parsed = parseQuickCommandError(raw)
      setActionError({ key: quickCommandErrorKey(parsed.code), code: parsed.code })
      if (parsed.code === 'corrupt' || parsed.code === 'reorder_mismatch') {
        void reloadList()
      }
    } finally {
      busyRef.current = false
      if (aliveRef.current) setBusy(false)
    }
  }

  /** 相邻上/下移：提交完整 id 集合，成功后才更新本地顺序。 */
  const moveCommand = (index: number, step: -1 | 1): void => {
    if (rowActionsDisabled) return
    const target = index + step
    if (target < 0 || target >= commands.length) return
    const next = [...commands]
    const [moved] = next.splice(index, 1)
    next.splice(target, 0, moved)
    void applyReorder(next)
  }

  const applyReorder = async (next: QuickCommand[]): Promise<void> => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setActionError(null)
    setStatusMessage(null)
    try {
      await reorderQuickCommands(next.map((command) => command.id))
      if (!aliveRef.current) return
      setCommands(next)
    } catch (raw: unknown) {
      if (!aliveRef.current) return
      const parsed = parseQuickCommandError(raw)
      setActionError({ key: quickCommandErrorKey(parsed.code), code: parsed.code })
      // 集合不一致说明本地快照过期：重新读取以恢复真实顺序。
      if (parsed.code === 'reorder_mismatch') await reloadList()
    } finally {
      busyRef.current = false
      if (aliveRef.current) setBusy(false)
    }
  }

  const revealBackup = (path: string): void => {
    setRevealFailed(false)
    void revealQuickCommandsBackup(path).catch(() => {
      if (aliveRef.current) setRevealFailed(true)
    })
  }

  const corruption =
    statusReady && status.corruptionNotice !== null && status.corruptionNotice !== undefined
      ? status.corruptionNotice
      : null
  const corruptionFailed = corruption?.quarantineFailed === true
  const showCorruption = corruption !== null && !corruption.quarantineFailed

  let readOnlyNotice: string | null = null
  if (statusReady && status.readOnly) {
    if (corruptionFailed) {
      readOnlyNotice = t('quickCommands.readOnlyQuarantineFailed')
    } else if (status.schemaVersion > 1) {
      readOnlyNotice = t('quickCommands.readOnlyFuture', {
        version: status.schemaVersion,
      })
    } else {
      readOnlyNotice = t('quickCommands.readOnlyUnavailable')
    }
  }

  return (
    <>
      <OverlayBackdrop
        onCancel={() => {
          if (busyRef.current) return
          onClose()
        }}
        locked={busy}
      >
        <div
          ref={panelRef}
          className="overlay-panel quick-commands-dialog"
          data-testid="quick-commands-dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          tabIndex={-1}
          onKeyDown={onPanelKeyDown}
        >
          <div className="settings-dialog-header">
            <h2 className="settings-dialog-title" id={titleId}>
              {t('quickCommands.title')}
            </h2>
            <div className="quick-commands-header-actions">
              <button
                ref={newRef}
                type="button"
                className="btn btn-primary quick-commands-new"
                data-testid="quick-commands-new"
                aria-disabled={newDisabled || undefined}
                onClick={openNewForm}
              >
                <Plus size={14} strokeWidth={1.5} />
                {t('quickCommands.new')}
              </button>
              <button
                ref={closeRef}
                type="button"
                className="icon-btn settings-dialog-close"
                data-testid="quick-commands-close"
                aria-label={t('quickCommands.close')}
                title={t('quickCommands.close')}
                aria-disabled={busy || undefined}
                onClick={() => {
                  if (busyRef.current) return
                  onClose()
                }}
              >
                <X size={16} strokeWidth={1.5} />
              </button>
            </div>
          </div>

          <div
            className="settings-dialog-content quick-commands-content"
            role="region"
            aria-label={t('quickCommands.contentLabel')}
            tabIndex={0}
          >
            {readOnlyNotice !== null && (
              <p
                className="quick-commands-banner"
                role="status"
                data-testid="quick-commands-read-only"
              >
                {readOnlyNotice}
              </p>
            )}

            {showCorruption && corruption !== null && (
              <div
                className="quick-commands-banner"
                role="status"
                data-testid="quick-commands-corruption"
              >
                <span className="quick-commands-banner-text">
                  {corruption.backupFile
                    ? t('quickCommands.corruptionNotice', {
                        file: corruption.backupFile,
                      })
                    : t('quickCommands.corruptionNoticeNoFile')}
                </span>
                {corruption.backupPath ? (
                  <button
                    type="button"
                    className="row-btn quick-commands-reveal"
                    data-testid="quick-commands-reveal"
                    onClick={() => {
                      if (corruption.backupPath) {
                        revealBackup(corruption.backupPath)
                      }
                    }}
                  >
                    {t('quickCommands.reveal')}
                  </button>
                ) : (
                  <span className="quick-commands-banner-note">
                    {t('quickCommands.revealUnavailable')}
                  </span>
                )}
              </div>
            )}

            {revealFailed && (
              <p
                className="overlay-error"
                role="alert"
                data-testid="quick-commands-reveal-error"
              >
                {t('quickCommands.revealFailed')}
              </p>
            )}

            {loadState === 'loading' && (
              <p
                className="quick-commands-status"
                role="status"
                data-testid="quick-commands-loading"
              >
                {t('quickCommands.loading')}
              </p>
            )}

            {loadState === 'error' && (
              <div className="quick-commands-error-row" role="alert">
                <p
                  className="overlay-error"
                  data-testid="quick-commands-load-error"
                >
                  {t('quickCommands.loadFailed')}
                </p>
                <button
                  type="button"
                  className="row-btn quick-commands-retry"
                  data-testid="quick-commands-retry"
                  onClick={() => void load()}
                >
                  {t('quickCommands.retry')}
                </button>
              </div>
            )}

            {loadState === 'ready' && (
              <>
                <div className="quick-commands-summary">
                  <span data-testid="quick-commands-count">
                    {t('quickCommands.count', { total: commands.length })}
                  </span>
                  {atLimit && (
                    <span
                      className="quick-commands-limit"
                      data-testid="quick-commands-limit"
                    >
                      {t('quickCommands.limitReached')}
                    </span>
                  )}
                </div>

                {actionError !== null && (
                  <div className="quick-commands-error-row" role="alert">
                    <p
                      className="overlay-error"
                      data-testid="quick-commands-action-error"
                    >
                      {t(actionError.key)}
                    </p>
                    <button
                      type="button"
                      className="row-btn quick-commands-retry"
                      data-testid="quick-commands-action-retry"
                      onClick={() => void load()}
                    >
                      {t('quickCommands.retry')}
                    </button>
                  </div>
                )}

                {statusMessage !== null && (
                  <p
                    className="quick-commands-saved"
                    role="status"
                    data-testid="quick-commands-status-message"
                  >
                    {statusMessage}
                  </p>
                )}

                {commands.length === 0 ? (
                  <p
                    className="quick-commands-empty"
                    data-testid="quick-commands-empty"
                  >
                    {readOnly
                      ? t('quickCommands.emptyReadOnly')
                      : t('quickCommands.empty')}
                  </p>
                ) : (
                  <ul
                    className="quick-commands-list"
                    aria-label={t('quickCommands.listLabel')}
                    data-testid="quick-commands-list"
                  >
                    {commands.map((command, index) => {
                      const summary = commandSummary(command.command)
                      const upDisabled = rowActionsDisabled || index === 0
                      const downDisabled =
                        rowActionsDisabled || index === commands.length - 1
                      return (
                        <li
                          className="quick-commands-row"
                          key={command.id}
                          data-testid={`quick-command-row-${command.id}`}
                        >
                          <div className="quick-commands-info">
                            <div className="quick-commands-name-line">
                              <span
                                className="quick-commands-name"
                                title={command.name}
                              >
                                {command.name}
                              </span>
                              <span className="quick-commands-order">
                                {index + 1}
                              </span>
                            </div>
                            <code
                              className="quick-commands-command"
                              title={summary}
                            >
                              {summary === ''
                                ? t('quickCommands.commandEmpty')
                                : summary}
                            </code>
                            {command.description !== null &&
                              command.description !== undefined &&
                              command.description !== '' && (
                                <p
                                  className="quick-commands-description"
                                  title={command.description}
                                >
                                  {command.description}
                                </p>
                              )}
                          </div>
                          <div className="quick-commands-actions">
                            <button
                              type="button"
                              className="row-btn"
                              data-testid={`quick-command-up-${command.id}`}
                              aria-label={t('quickCommands.moveUpNamed', {
                                name: command.name,
                              })}
                              title={t('quickCommands.moveUp')}
                              aria-disabled={upDisabled || undefined}
                              onClick={() => moveCommand(index, -1)}
                            >
                              <ArrowUp size={14} strokeWidth={1.5} />
                            </button>
                            <button
                              type="button"
                              className="row-btn"
                              data-testid={`quick-command-down-${command.id}`}
                              aria-label={t('quickCommands.moveDownNamed', {
                                name: command.name,
                              })}
                              title={t('quickCommands.moveDown')}
                              aria-disabled={downDisabled || undefined}
                              onClick={() => moveCommand(index, 1)}
                            >
                              <ArrowDown size={14} strokeWidth={1.5} />
                            </button>
                            <button
                              type="button"
                              className="row-btn"
                              data-testid={`quick-command-edit-${command.id}`}
                              aria-label={t('quickCommands.editNamed', {
                                name: command.name,
                              })}
                              title={t('quickCommands.edit')}
                              aria-disabled={rowActionsDisabled || undefined}
                              onClick={() => openEditForm(command)}
                            >
                              <Pencil size={14} strokeWidth={1.5} />
                            </button>
                            <button
                              type="button"
                              className="row-btn quick-command-delete"
                              data-testid={`quick-command-delete-${command.id}`}
                              aria-label={t('quickCommands.deleteNamed', {
                                name: command.name,
                              })}
                              title={t('quickCommands.delete')}
                              aria-disabled={rowActionsDisabled || undefined}
                              onClick={() => requestDelete(command)}
                            >
                              <Trash2 size={14} strokeWidth={1.5} />
                            </button>
                          </div>
                        </li>
                      )
                    })}
                  </ul>
                )}
              </>
            )}
          </div>
        </div>
      </OverlayBackdrop>

      {form !== null && (
        <QuickCommandForm
          mode={form.mode}
          command={form.command}
          existing={commands}
          onSaved={handleSaved}
          onCancel={() => setForm(null)}
        />
      )}

      {/* 删除确认（应用内，无原生弹窗）：正文含名称与不可恢复说明。 */}
      <ConfirmDialog
        open={pendingDelete !== null}
        title={t('quickCommands.deleteTitle')}
        message={
          pendingDelete === null
            ? ''
            : t('quickCommands.deleteConfirm', { name: pendingDelete.name })
        }
        confirmLabel={t('quickCommands.deleteAction')}
        onCancel={() => setPendingDelete(null)}
        onConfirm={() => void performDelete()}
      />
    </>
  )
}

interface QuickCommandFormProps {
  mode: 'new' | 'edit'
  command: QuickCommand | null
  existing: QuickCommand[]
  onSaved: (command: QuickCommand) => void
  onCancel: () => void
}

/**
 * 新建/编辑表单（alertdialog）：名称 + 命令 textarea + 描述；前端预校验
 * 定位字段，成功后由上层关闭并刷新列表；失败保留输入并按结构化错误聚焦。
 * busy 期间不可关闭；Esc 关闭（IME 组合中不关闭）。
 */
function QuickCommandForm({
  mode,
  command,
  existing,
  onSaved,
  onCancel,
}: QuickCommandFormProps) {
  const { t } = useTranslation()
  const formRef = useRef<HTMLFormElement>(null)
  const { isTop, zIndex } = useAlertDialogFocusTrap({
    open: true,
    panelRef: formRef,
  })
  const idSeed = useId()
  const nameId = `${idSeed}-name`
  const commandId = `${idSeed}-command`
  const descriptionId = `${idSeed}-description`
  const nameHintId = `${idSeed}-name-hint`
  const commandHintId = `${idSeed}-command-hint`
  const descriptionHintId = `${idSeed}-description-hint`
  const errorId = `${idSeed}-error`
  const nameRef = useRef<HTMLInputElement>(null)
  const commandRef = useRef<HTMLTextAreaElement>(null)
  const descriptionRef = useRef<HTMLTextAreaElement>(null)
  const cancelRef = useRef(onCancel)
  const busyRef = useRef(false)
  const aliveRef = useRef(true)
  const [name, setName] = useState(command?.name ?? '')
  const [commandText, setCommandText] = useState(command?.command ?? '')
  const [description, setDescription] = useState(command?.description ?? '')
  const [error, setError] = useState<{
    key: string
    field: QuickCommandField | null
  } | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    cancelRef.current = onCancel
  })

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  // 顶层期间初始焦点落名称输入；Esc = 取消（busy/IME 除外）。N-05：更新
  // 提示系统级优先，提示打开时本层让出 Esc（Tab 由共享陷阱让出）。
  // N-08：Esc 监听始终注册（提示可能先于本表单打开），按键时再判断提示层；
  // 提示关闭后 Esc 自动恢复。
  useEffect(() => {
    if (!isTop) return
    if (!isUpdatePromptOpen()) nameRef.current?.focus()
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.isComposing) return
      if (busyRef.current) return
      if (isUpdatePromptOpen()) return
      cancelRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [isTop])

  const focusField = (field: QuickCommandField | null): void => {
    if (field === 'name') nameRef.current?.focus()
    else if (field === 'command') commandRef.current?.focus()
    else if (field === 'description') descriptionRef.current?.focus()
  }

  const showError = (
    key: string,
    field: QuickCommandField | null,
  ): void => {
    setError({ key, field })
    focusField(field)
  }

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    if (busyRef.current) return
    const draft = {
      name: name.trim(),
      command: stripTrailingNewlines(commandText),
      description: description.trim(),
    }
    const issue = validateQuickCommandDraft(
      draft,
      existing,
      command?.id ?? null,
    )
    if (issue !== null) {
      showError(quickCommandErrorKey(issue.code), issue.field)
      return
    }
    setError(null)
    busyRef.current = true
    setBusy(true)
    const payload: QuickCommand = {
      id: command?.id ?? newQuickCommandId(),
      name: draft.name,
      command: draft.command,
      description: draft.description === '' ? null : draft.description,
      sort_order: command?.sort_order ?? 0,
    }
    void upsertQuickCommand(payload).then(
      () => {
        busyRef.current = false
        if (!aliveRef.current) return
        onSaved(payload)
      },
      (raw: unknown) => {
        busyRef.current = false
        if (!aliveRef.current) return
        setBusy(false)
        const parsed = parseQuickCommandError(raw)
        showError(quickCommandErrorKey(parsed.code), parsed.field)
      },
    )
  }

  const fieldInvalid = (field: QuickCommandField): boolean =>
    error !== null && error.field === field

  const describedBy = (
    field: QuickCommandField,
    hintId: string,
  ): string => (fieldInvalid(field) ? `${hintId} ${errorId}` : hintId)

  const title =
    mode === 'new' ? t('quickCommands.newCommand') : t('quickCommands.editTitle')

  return (
    <OverlayBackdrop
      onCancel={() => {
        if (busyRef.current) return
        onCancel()
      }}
      locked={busy}
      zIndex={zIndex}
    >
      <form
        ref={formRef}
        role="alertdialog"
        aria-modal="true"
        aria-label={title}
        className="overlay-panel quick-command-form"
        data-testid="quick-command-form"
        noValidate
        tabIndex={-1}
        onSubmit={submit}
        onKeyDown={(event) => {
          // 输入法组合态 Enter 交给输入法（不提交）；其余 Enter/Ctrl/Meta/Alt
          // 不冒泡到全局快捷键。
          if (event.key === 'Enter' && event.nativeEvent.isComposing) {
            event.preventDefault()
            return
          }
          if (event.key === 'Enter' || event.ctrlKey || event.metaKey || event.altKey) {
            event.stopPropagation()
          }
        }}
      >
        <h2 className="overlay-title">{title}</h2>

        <div className="field">
          <label className="field-label" htmlFor={nameId}>
            {t('quickCommands.name')}
          </label>
          <input
            ref={nameRef}
            id={nameId}
            className="input"
            type="text"
            autoComplete="off"
            value={name}
            readOnly={busy}
            aria-invalid={fieldInvalid('name') ? true : undefined}
            aria-describedby={describedBy('name', nameHintId)}
            data-testid="quick-command-name"
            onChange={(event) => {
              setName(event.target.value)
              setError(null)
            }}
          />
          <p className="quick-command-hint" id={nameHintId}>
            {t('quickCommands.nameHint')}
          </p>
        </div>

        <div className="field">
          <label className="field-label" htmlFor={commandId}>
            {t('quickCommands.command')}
          </label>
          <textarea
            ref={commandRef}
            id={commandId}
            className="input quick-command-textarea"
            rows={8}
            spellCheck={false}
            autoComplete="off"
            value={commandText}
            readOnly={busy}
            aria-invalid={fieldInvalid('command') ? true : undefined}
            aria-describedby={describedBy('command', commandHintId)}
            data-testid="quick-command-command"
            onChange={(event) => {
              setCommandText(event.target.value)
              setError(null)
            }}
          />
          <p className="quick-command-hint" id={commandHintId}>
            {t('quickCommands.commandHint')}
          </p>
        </div>

        <div className="field">
          <label className="field-label" htmlFor={descriptionId}>
            {t('quickCommands.description')}
            <span className="quick-command-optional">
              {t('quickCommands.optional')}
            </span>
          </label>
          <textarea
            ref={descriptionRef}
            id={descriptionId}
            className="input quick-command-textarea quick-command-description-input"
            rows={2}
            value={description}
            readOnly={busy}
            aria-invalid={fieldInvalid('description') ? true : undefined}
            aria-describedby={describedBy('description', descriptionHintId)}
            data-testid="quick-command-description"
            onChange={(event) => {
              setDescription(event.target.value)
              setError(null)
            }}
          />
          <p className="quick-command-hint" id={descriptionHintId}>
            {t('quickCommands.descriptionHint')}
          </p>
        </div>

        {error !== null && (
          <p
            className="field-error"
            id={errorId}
            role="alert"
            data-testid="quick-command-form-error"
          >
            {t(error.key)}
          </p>
        )}

        <div className="overlay-actions">
          <button
            type="button"
            className="btn"
            aria-disabled={busy || undefined}
            onClick={() => {
              if (busyRef.current) return
              onCancel()
            }}
          >
            {t('quickCommands.cancel')}
          </button>
          <button
            type="submit"
            className="btn btn-primary"
            data-testid="quick-command-save"
            aria-disabled={busy || undefined}
          >
            {busy ? t('quickCommands.saving') : t('quickCommands.save')}
          </button>
        </div>
      </form>
    </OverlayBackdrop>
  )
}
