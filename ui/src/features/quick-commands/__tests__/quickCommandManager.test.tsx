//! M2c Task 2：快捷命令管理覆盖层（TDD）。
//!
//! 覆盖：列表/空态/加载/错误与重试、新建/编辑/删除确认、上/下重排与集合
//! 错误、后端结构化错误映射（不渲染 detail）、未来版本/隔离失败只读、
//! 损坏隔离通知（只显示文件名）、200 条上限、键盘/焦点/aria 与 i18n 键。
//!
//! 断言使用纯 DOM 属性/文本（项目未引入 jest-dom matcher）。

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import QuickCommandManager from '../QuickCommandManager'
import UpdateDialog, {
  UPDATE_PROMPT_Z_INDEX,
} from '../../update/UpdateDialog'
import { useUpdateStore } from '../../update/updateStore'
import {
  commandSummary,
  parseQuickCommandError,
  quickCommandErrorKey,
  stripTrailingNewlines,
  validateQuickCommandDraft,
  type QuickCommand,
  type QuickCommandFailureCode,
} from '../quickCommands'
import i18n from '../../../i18n'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))

const invokeMock = vi.mocked(invoke)

function row(
  id: string,
  name: string,
  commandText: string,
  description: string | null = null,
  sortOrder = 0,
): QuickCommand {
  return {
    id,
    name,
    command: commandText,
    description,
    sort_order: sortOrder,
  }
}

interface BackendOptions {
  rows?: QuickCommand[]
  status?: Record<string, unknown>
  fail?: Partial<
    Record<'status' | 'list' | 'upsert' | 'delete' | 'reorder' | 'reveal', unknown>
  >
  onceFail?: Partial<Record<'status' | 'list', unknown>>
  /** 写入调用挂起（busy 期间行为测试）；调用已登记后等待。 */
  before?: Partial<Record<'upsert' | 'delete' | 'reorder', Promise<void>>>
}

interface BackendCalls {
  upsert: QuickCommand[]
  delete: string[]
  reorder: string[][]
  reveal: string[]
  list: number
  status: number
}

/** 隔离 IPC：内存行 + 可注入失败；upsert/delete/reorder 同步维护夹具。 */
function installBackend(options: BackendOptions = {}) {
  const rows = (options.rows ?? []).map((item) => ({ ...item }))
  const once: Partial<Record<'status' | 'list', unknown>> = { ...options.onceFail }
  const calls: BackendCalls = {
    upsert: [],
    delete: [],
    reorder: [],
    reveal: [],
    list: 0,
    status: 0,
  }
  invokeMock.mockImplementation(
    async (name: string, args?: unknown) => {
      switch (name) {
        case 'quick_commands_status': {
          calls.status += 1
          if (options.fail?.status !== undefined) throw options.fail.status
          if (once.status !== undefined) {
            const error = once.status
            once.status = undefined
            throw error
          }
          return options.status ?? { schemaVersion: 1, readOnly: false }
        }
        case 'quick_commands_list': {
          calls.list += 1
          if (options.fail?.list !== undefined) throw options.fail.list
          if (once.list !== undefined) {
            const error = once.list
            once.list = undefined
            throw error
          }
          return rows.map((item) => ({ ...item }))
        }
        case 'quick_commands_upsert': {
          if (options.fail?.upsert !== undefined) throw options.fail.upsert
          const command = (args as { command: QuickCommand }).command
          calls.upsert.push({ ...command })
          await options.before?.upsert
          const index = rows.findIndex((item) => item.id === command.id)
          if (index >= 0) {
            rows[index] = { ...command, sort_order: rows[index].sort_order }
          } else {
            rows.push({ ...command, sort_order: rows.length })
          }
          return undefined
        }
        case 'quick_commands_delete': {
          if (options.fail?.delete !== undefined) throw options.fail.delete
          const id = (args as { id: string }).id
          calls.delete.push(id)
          await options.before?.delete
          const index = rows.findIndex((item) => item.id === id)
          if (index >= 0) rows.splice(index, 1)
          rows.forEach((item, position) => {
            item.sort_order = position
          })
          return undefined
        }
        case 'quick_commands_reorder': {
          if (options.fail?.reorder !== undefined) throw options.fail.reorder
          const ids = (args as { ids: string[] }).ids
          calls.reorder.push([...ids])
          await options.before?.reorder
          const byId = new Map(rows.map((item) => [item.id, item]))
          const next = ids
            .map((id) => byId.get(id))
            .filter((item): item is QuickCommand => item !== undefined)
          if (next.length !== rows.length) throw { code: 'reorder_mismatch' }
          rows.length = 0
          rows.push(
            ...next.map((item, position) => ({ ...item, sort_order: position })),
          )
          return undefined
        }
        case 'local_reveal_path': {
          if (options.fail?.reveal !== undefined) throw options.fail.reveal
          calls.reveal.push((args as { path: string }).path)
          return undefined
        }
        default:
          return undefined
      }
    },
  )
  return { rows, calls, once }
}

function renderManager() {
  const onClose = vi.fn()
  render(<QuickCommandManager open onClose={onClose} />)
  return { onClose }
}

/** 真实更新提示 + 管理覆盖层（N-01 叠层裁定测试）。 */
function renderManagerWithUpdatePrompt() {
  const onClose = vi.fn()
  render(
    <>
      <QuickCommandManager open onClose={onClose} />
      <UpdateDialog />
    </>,
  )
  return { onClose }
}

/** 打开真实更新提示（available 态，可 Esc 关闭）。 */
function showUpdatePrompt(): void {
  act(() => {
    useUpdateStore.setState({
      phase: 'available',
      info: {
        version: '1.4.0',
        notes: '修复若干问题。',
        date: '2026-12-01',
        download: async () => {},
        install: async () => {},
        close: async () => {},
      },
      progress: null,
      error: null,
      lastCheckedAt: null,
      lastResult: null,
      manual: true,
      promptOpen: true,
    })
  })
}

interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function textOf(testId: string): string {
  return screen.getByTestId(testId).textContent ?? ''
}

function listRowIds(): string[] {
  return screen
    .getAllByTestId(/^quick-command-row-/)
    .map((element) => element.getAttribute('data-testid')?.replace('quick-command-row-', '') ?? '')
}

beforeEach(() => {
  vi.clearAllMocks()
  act(() => {
    useUpdateStore.setState(useUpdateStore.getInitialState(), true)
  })
})

afterEach(() => {
  cleanup()
  act(() => {
    useUpdateStore.setState(useUpdateStore.getInitialState(), true)
  })
})

describe('加载、列表与状态', () => {
  it('显示名称、命令首个非空行摘要、描述与计数', async () => {
    installBackend({
      rows: [
        row('c1', '查看日志', '\n\n tail -f /var/log/app.log \n echo next', '生产环境', 0),
        row('c2', '磁盘', 'df -h', null, 1),
      ],
    })
    renderManager()

    await screen.findByTestId('quick-commands-list')
    expect(textOf('quick-commands-count')).toContain('共 2 条（上限 200 条）')
    const first = screen.getByTestId('quick-command-row-c1')
    expect(within(first).getByText('查看日志')).toBeTruthy()
    expect(within(first).getByText('tail -f /var/log/app.log')).toBeTruthy()
    expect(within(first).getByText('生产环境')).toBeTruthy()
    const second = screen.getByTestId('quick-command-row-c2')
    expect(within(second).getByText('df -h')).toBeTruthy()
    expect(within(second).queryByText('生产环境')).toBeNull()
  })

  it('空列表显示空态', async () => {
    installBackend({ rows: [] })
    renderManager()

    await screen.findByTestId('quick-commands-empty')
    expect(textOf('quick-commands-empty')).toContain('暂无快捷命令')
  })

  it('读取失败显示可重试错误，期间禁止新建；重试成功后恢复', async () => {
    installBackend({ onceFail: { status: { code: 'io' } }, rows: [] })
    renderManager()

    await screen.findByTestId('quick-commands-load-error')
    expect(textOf('quick-commands-load-error')).toContain('快捷命令读取失败，请重试。')
    const newButton = screen.getByTestId('quick-commands-new')
    expect(newButton.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(newButton)
    expect(screen.queryByTestId('quick-command-form')).toBeNull()

    fireEvent.click(screen.getByTestId('quick-commands-retry'))
    await screen.findByTestId('quick-commands-empty')
    expect(screen.getByTestId('quick-commands-new').getAttribute('aria-disabled')).toBeNull()
  })
})

describe('新建与编辑', () => {
  it('空名称/命令在前端定位字段；保存时归一化末尾换行并刷新列表', async () => {
    const { calls } = installBackend({ rows: [] })
    renderManager()
    await screen.findByTestId('quick-commands-empty')

    fireEvent.click(screen.getByTestId('quick-commands-new'))
    const form = screen.getByTestId('quick-command-form')
    expect(form.getAttribute('role')).toBe('alertdialog')
    const nameInput = screen.getByTestId('quick-command-name')
    expect(document.activeElement).toBe(nameInput)

    fireEvent.click(screen.getByTestId('quick-command-save'))
    expect(textOf('quick-command-form-error')).toContain('请输入名称。')
    expect(document.activeElement).toBe(nameInput)
    expect(nameInput.getAttribute('aria-invalid')).toBe('true')

    fireEvent.change(nameInput, { target: { value: '部署' } })
    fireEvent.click(screen.getByTestId('quick-command-save'))
    expect(textOf('quick-command-form-error')).toContain('请输入命令。')
    expect(document.activeElement).toBe(screen.getByTestId('quick-command-command'))

    fireEvent.change(screen.getByTestId('quick-command-command'), {
      target: { value: 'cd /srv/app\r\nmake deploy\r\n' },
    })
    fireEvent.change(screen.getByTestId('quick-command-description'), {
      target: { value: ' 发布  ' },
    })
    fireEvent.click(screen.getByTestId('quick-command-save'))

    await waitFor(() => expect(calls.upsert).toHaveLength(1))
    const payload = calls.upsert[0]
    expect(payload.name).toBe('部署')
    // textarea 值按 HTML 规范归一为 LF；末尾换行仍应被去除。
    expect(payload.command).toBe('cd /srv/app\nmake deploy')
    expect(payload.description).toBe('发布')
    expect(payload.sort_order).toBe(0)
    expect(payload.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    )
    await waitFor(() =>
      expect(screen.queryByTestId('quick-command-form')).toBeNull(),
    )
    expect(await screen.findByText('部署')).toBeTruthy()
    expect(textOf('quick-commands-status-message')).toContain('已保存「部署」。')
  })

  it('编辑预填原值并复用原 id/sort_order', async () => {
    const { calls } = installBackend({
      rows: [row('c1', '磁盘', 'df -h', '剩余空间', 3)],
    })
    renderManager()
    await screen.findByTestId('quick-command-row-c1')

    fireEvent.click(screen.getByTestId('quick-command-edit-c1'))
    const nameInput = screen.getByTestId('quick-command-name') as HTMLInputElement
    expect(nameInput.value).toBe('磁盘')
    expect(
      (screen.getByTestId('quick-command-command') as HTMLTextAreaElement).value,
    ).toBe('df -h')
    expect(
      (screen.getByTestId('quick-command-description') as HTMLTextAreaElement)
        .value,
    ).toBe('剩余空间')

    fireEvent.change(nameInput, { target: { value: '磁盘空间' } })
    fireEvent.click(screen.getByTestId('quick-command-save'))

    await waitFor(() => expect(calls.upsert).toHaveLength(1))
    expect(calls.upsert[0]).toMatchObject({
      id: 'c1',
      name: '磁盘空间',
      sort_order: 3,
    })
  })

  it('重名在提交前拒绝并聚焦名称（不调用后端）', async () => {
    const { calls } = installBackend({
      rows: [row('c1', '部署', 'echo 1'), row('c2', '构建', 'echo 2', null, 1)],
    })
    renderManager()
    await screen.findByTestId('quick-command-row-c1')

    fireEvent.click(screen.getByTestId('quick-command-edit-c1'))
    const nameInput = screen.getByTestId('quick-command-name') as HTMLInputElement
    fireEvent.change(nameInput, { target: { value: ' 构建 ' } })
    fireEvent.click(screen.getByTestId('quick-command-save'))

    expect(textOf('quick-command-form-error')).toContain('名称已存在，请更换名称。')
    expect(document.activeElement).toBe(nameInput)
    expect(nameInput.getAttribute('aria-invalid')).toBe('true')
    expect(calls.upsert).toHaveLength(0)
  })

  it('后端结构化错误按 field 定位且不渲染 detail', async () => {
    installBackend({
      rows: [row('c1', '部署', 'echo 1')],
      fail: {
        upsert: {
          code: 'command_too_long',
          field: 'command',
          detail: '8001 > 8000 characters',
        },
      },
    })
    renderManager()
    await screen.findByTestId('quick-command-row-c1')

    fireEvent.click(screen.getByTestId('quick-command-edit-c1'))
    fireEvent.click(screen.getByTestId('quick-command-save'))

    await screen.findByTestId('quick-command-form-error')
    expect(textOf('quick-command-form-error')).toContain('命令不能超过 8000 个字符。')
    const commandInput = screen.getByTestId('quick-command-command')
    expect(document.activeElement).toBe(commandInput)
    expect(commandInput.getAttribute('aria-invalid')).toBe('true')
    expect(screen.queryByText(/8001/)).toBeNull()
    expect(screen.queryByText(/characters/)).toBeNull()
  })

  it('描述字段错误定位到描述输入框', async () => {
    installBackend({
      rows: [row('c1', '部署', 'echo 1')],
      fail: {
        upsert: {
          code: 'description_too_long',
          field: 'description',
          detail: '501 > 500 characters',
        },
      },
    })
    renderManager()
    await screen.findByTestId('quick-command-row-c1')

    fireEvent.click(screen.getByTestId('quick-command-edit-c1'))
    fireEvent.click(screen.getByTestId('quick-command-save'))

    await screen.findByTestId('quick-command-form-error')
    const descriptionInput = screen.getByTestId('quick-command-description')
    expect(textOf('quick-command-form-error')).toContain('描述不能超过 500 个字符。')
    expect(document.activeElement).toBe(descriptionInput)
    expect(descriptionInput.getAttribute('aria-invalid')).toBe('true')
  })

  it('表单 Tab/Shift+Tab 在顶层对话框内循环，背景按钮不可达（QC-01）', async () => {
    installBackend({ rows: [row('a', '甲', 'echo a')] })
    renderManager()
    await screen.findByTestId('quick-command-row-a')

    const editButton = screen.getByTestId('quick-command-edit-a')
    editButton.focus()
    fireEvent.click(editButton)
    const form = screen.getByTestId('quick-command-form')
    const nameInput = screen.getByTestId('quick-command-name')
    const commandInput = screen.getByTestId('quick-command-command')
    const descriptionInput = screen.getByTestId('quick-command-description')
    const cancelButton = within(form).getByRole('button', { name: '取消' })
    const saveButton = screen.getByTestId('quick-command-save')
    expect(document.activeElement).toBe(nameInput)

    // 顺序：名称 → 命令 → 描述 → 取消 → 保存 → 回到名称。
    // N-02：表单 Tab 焦点使用默认滚动（不传 preventScroll）。
    const focusSpy = vi.spyOn(HTMLElement.prototype, 'focus')
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(commandInput)
    expect(focusSpy.mock.calls.at(-1)).toEqual([])
    focusSpy.mockRestore()
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(descriptionInput)
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(cancelButton)
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(saveButton)
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(nameInput)

    // Shift+Tab 从首项回末项；焦点始终留在表单内。
    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(saveButton)
    expect(form.contains(document.activeElement)).toBe(true)
    expect(document.activeElement).not.toBe(screen.getByTestId('quick-commands-new'))

    // 取消关闭后焦点回入口（编辑按钮）。
    fireEvent.click(cancelButton)
    await waitFor(() =>
      expect(screen.queryByTestId('quick-command-form')).toBeNull(),
    )
    expect(document.activeElement).toBe(editButton)
  })

  it('保存进行中锁定 Esc 与取消，完成后关闭表单（QC-04）', async () => {
    const gate = deferred<void>()
    const { calls } = installBackend({
      rows: [],
      before: { upsert: gate.promise },
    })
    renderManager()
    await screen.findByTestId('quick-commands-empty')

    fireEvent.click(screen.getByTestId('quick-commands-new'))
    fireEvent.change(screen.getByTestId('quick-command-name'), {
      target: { value: '部署' },
    })
    fireEvent.change(screen.getByTestId('quick-command-command'), {
      target: { value: 'echo 1' },
    })
    fireEvent.click(screen.getByTestId('quick-command-save'))
    await waitFor(() => expect(calls.upsert).toHaveLength(1))

    const form = screen.getByTestId('quick-command-form')
    const cancelButton = within(form).getByRole('button', { name: '取消' })
    expect(cancelButton.getAttribute('aria-disabled')).toBe('true')
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.getByTestId('quick-command-form')).toBeTruthy()
    fireEvent.click(cancelButton)
    expect(screen.getByTestId('quick-command-form')).toBeTruthy()

    gate.resolve()
    await waitFor(() =>
      expect(screen.queryByTestId('quick-command-form')).toBeNull(),
    )
    expect(await screen.findByText('部署')).toBeTruthy()
  })
})

describe('删除与重排', () => {
  it('删除确认含名称；取消不调用，确认后删除并提示', async () => {
    const { calls } = installBackend({
      rows: [row('c1', '部署', 'echo 1'), row('c2', '构建', 'echo 2', null, 1)],
    })
    renderManager()
    await screen.findByTestId('quick-command-row-c1')

    fireEvent.click(screen.getByTestId('quick-command-delete-c1'))
    const dialog = screen.getByRole('alertdialog', { name: '删除快捷命令' })
    expect(dialog.textContent).toContain('确认删除快捷命令「部署」')
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    expect(calls.delete).toHaveLength(0)

    fireEvent.click(screen.getByTestId('quick-command-delete-c1'))
    const confirmDialog = screen.getByRole('alertdialog', { name: '删除快捷命令' })
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '删除' }))

    await waitFor(() => expect(calls.delete).toEqual(['c1']))
    await screen.findByTestId('quick-commands-status-message')
    expect(textOf('quick-commands-status-message')).toContain('已删除「部署」。')
    expect(screen.queryByTestId('quick-command-row-c1')).toBeNull()
  })

  it('删除确认 Tab/Shift+Tab 在 alertdialog 内循环，关闭回入口（QC-01）', async () => {
    installBackend({ rows: [row('c1', '部署', 'echo 1')] })
    renderManager()
    await screen.findByTestId('quick-command-row-c1')

    const deleteButton = screen.getByTestId('quick-command-delete-c1')
    deleteButton.focus()
    fireEvent.click(deleteButton)
    const dialog = screen.getByRole('alertdialog', { name: '删除快捷命令' })
    const cancelButton = within(dialog).getByRole('button', { name: '取消' })
    const confirmButton = within(dialog).getByRole('button', { name: '删除' })
    expect(document.activeElement).toBe(cancelButton)

    // Tab 从末项回首项；Shift+Tab 从首项回末项；焦点不离开顶层对话框。
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(confirmButton)
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(cancelButton)
    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(confirmButton)
    expect(dialog.contains(document.activeElement)).toBe(true)
    expect(document.activeElement).not.toBe(screen.getByTestId('quick-commands-new'))

    fireEvent.click(cancelButton)
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(document.activeElement).toBe(deleteButton)
  })

  it('删除进行中锁定右上关闭与 Esc，完成后恢复（QC-04）', async () => {
    const gate = deferred<void>()
    const { calls } = installBackend({
      rows: [row('c1', '部署', 'echo 1')],
      before: { delete: gate.promise },
    })
    const { onClose } = renderManager()
    await screen.findByTestId('quick-command-row-c1')

    fireEvent.click(screen.getByTestId('quick-command-delete-c1'))
    fireEvent.click(
      within(screen.getByRole('alertdialog', { name: '删除快捷命令' })).getByRole(
        'button',
        { name: '删除' },
      ),
    )
    await waitFor(() => expect(calls.delete).toEqual(['c1']))

    const closeButton = screen.getByTestId('quick-commands-close')
    expect(closeButton.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(closeButton)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).not.toHaveBeenCalled()

    gate.resolve()
    await waitFor(() =>
      expect(closeButton.getAttribute('aria-disabled')).toBeNull(),
    )
    fireEvent.click(closeButton)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('重排进行中锁定关闭，完成后恢复（QC-04）', async () => {
    const gate = deferred<void>()
    const { calls } = installBackend({
      rows: [row('a', '甲', 'echo a'), row('b', '乙', 'echo b', null, 1)],
      before: { reorder: gate.promise },
    })
    const { onClose } = renderManager()
    await screen.findByTestId('quick-command-row-a')

    fireEvent.click(screen.getByTestId('quick-command-down-a'))
    await waitFor(() => expect(calls.reorder).toHaveLength(1))
    const closeButton = screen.getByTestId('quick-commands-close')
    expect(closeButton.getAttribute('aria-disabled')).toBe('true')
    fireEvent.keyDown(window, { key: 'Escape' })
    fireEvent.click(closeButton)
    expect(onClose).not.toHaveBeenCalled()

    gate.resolve()
    await waitFor(() =>
      expect(closeButton.getAttribute('aria-disabled')).toBeNull(),
    )
    fireEvent.click(closeButton)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('上/下移提交完整 id 集合；首尾方向不可用', async () => {
    const { calls } = installBackend({
      rows: [
        row('a', '甲', 'echo a'),
        row('b', '乙', 'echo b', null, 1),
        row('c', '丙', 'echo c', null, 2),
      ],
    })
    renderManager()
    await screen.findByTestId('quick-command-row-a')

    expect(screen.getByTestId('quick-command-up-a').getAttribute('aria-disabled')).toBe(
      'true',
    )
    expect(
      screen.getByTestId('quick-command-down-c').getAttribute('aria-disabled'),
    ).toBe('true')

    fireEvent.click(screen.getByTestId('quick-command-down-a'))
    await waitFor(() => expect(calls.reorder).toHaveLength(1))
    expect(calls.reorder[0]).toEqual(['b', 'a', 'c'])
    await waitFor(() => expect(listRowIds()).toEqual(['b', 'a', 'c']))

    fireEvent.click(screen.getByTestId('quick-command-up-c'))
    await waitFor(() => expect(calls.reorder).toHaveLength(2))
    expect(calls.reorder[1]).toEqual(['b', 'c', 'a'])
    await waitFor(() => expect(listRowIds()).toEqual(['b', 'c', 'a']))
  })

  it('重排集合错误映射文案并刷新真实顺序', async () => {
    const { calls } = installBackend({
      rows: [row('a', '甲', 'echo a'), row('b', '乙', 'echo b', null, 1)],
      fail: { reorder: { code: 'reorder_mismatch' } },
    })
    renderManager()
    await screen.findByTestId('quick-command-row-a')
    const listCallsBefore = calls.list

    fireEvent.click(screen.getByTestId('quick-command-down-a'))
    await screen.findByTestId('quick-commands-action-error')
    expect(textOf('quick-commands-action-error')).toContain(
      '快捷命令列表已变化，已刷新，请重试。',
    )
    await waitFor(() => expect(calls.list).toBeGreaterThan(listCallsBefore))
    expect(listRowIds()).toEqual(['a', 'b'])
  })
})

describe('只读与恢复通知', () => {
  it('未来版本只读：提示版本并禁用新建与行内编辑/删除/重排', async () => {
    const { calls } = installBackend({
      rows: [row('a', '甲', 'echo a')],
      status: { schemaVersion: 2, readOnly: true },
    })
    renderManager()

    await screen.findByTestId('quick-commands-read-only')
    expect(textOf('quick-commands-read-only')).toContain('更高版本（版本 2）')
    const newButton = screen.getByTestId('quick-commands-new')
    expect(newButton.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(newButton)
    expect(screen.queryByTestId('quick-command-form')).toBeNull()

    const edit = screen.getByTestId('quick-command-edit-a')
    const remove = screen.getByTestId('quick-command-delete-a')
    expect(edit.getAttribute('aria-disabled')).toBe('true')
    expect(remove.getAttribute('aria-disabled')).toBe('true')
    expect(screen.getByTestId('quick-command-up-a').getAttribute('aria-disabled')).toBe(
      'true',
    )
    fireEvent.click(edit)
    fireEvent.click(remove)
    fireEvent.click(screen.getByTestId('quick-command-down-a'))
    expect(screen.queryByTestId('quick-command-form')).toBeNull()
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(calls.upsert).toHaveLength(0)
    expect(calls.delete).toHaveLength(0)
    expect(calls.reorder).toHaveLength(0)
  })

  it('隔离失败提示只读（不显示重建入口）', async () => {
    installBackend({
      rows: [],
      status: {
        schemaVersion: 1,
        readOnly: true,
        corruptionNotice: { quarantineFailed: true },
      },
    })
    renderManager()

    await screen.findByTestId('quick-commands-read-only')
    expect(textOf('quick-commands-read-only')).toContain('文件损坏且无法隔离备份')
    expect(screen.getByTestId('quick-commands-new').getAttribute('aria-disabled')).toBe(
      'true',
    )
    expect(screen.queryByTestId('quick-commands-reveal')).toBeNull()
  })

  it('损坏隔离通知只显示文件名；reveal 调用备份路径且失败可见', async () => {
    const options: BackendOptions = {
      rows: [],
      status: {
        schemaVersion: 1,
        readOnly: false,
        corruptionNotice: {
          backupFile: 'quick_commands.json.bak-1730000000000',
          backupPath: 'C:\\Users\\tester\\AppData\\quick_commands.json.bak-1730000000000',
          quarantineFailed: false,
        },
      },
    }
    const { calls } = installBackend(options)
    renderManager()

    await screen.findByTestId('quick-commands-corruption')
    expect(textOf('quick-commands-corruption')).toContain(
      'quick_commands.json.bak-1730000000000',
    )
    expect(screen.queryByText(/C:\\Users/)).toBeNull()

    fireEvent.click(screen.getByTestId('quick-commands-reveal'))
    await waitFor(() => expect(calls.reveal).toHaveLength(1))
    expect(calls.reveal[0]).toBe(
      'C:\\Users\\tester\\AppData\\quick_commands.json.bak-1730000000000',
    )

    options.fail = { reveal: { code: 'io' } }
    fireEvent.click(screen.getByTestId('quick-commands-reveal'))
    await screen.findByTestId('quick-commands-reveal-error')
    expect(textOf('quick-commands-reveal-error')).toContain(
      '无法打开资源管理器，请重试。',
    )
  })

  it('200 条上限：新建不可用并显示上限提示', async () => {
    const rows = Array.from({ length: 200 }, (_, index) =>
      row(`c${index}`, `命令${index}`, `echo ${index}`, null, index),
    )
    const { calls } = installBackend({ rows })
    renderManager()

    await screen.findByTestId('quick-commands-limit')
    expect(textOf('quick-commands-limit')).toContain('已达 200 条上限')
    const newButton = screen.getByTestId('quick-commands-new')
    expect(newButton.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(newButton)
    expect(screen.queryByTestId('quick-command-form')).toBeNull()
    expect(calls.upsert).toHaveLength(0)
  })
})

describe('焦点、键盘与 aria', () => {
  it('加载完成后初始焦点落新建；Esc 关闭；表单 Esc 只关表单', async () => {
    installBackend({ rows: [row('a', '甲', 'echo a')] })
    const { onClose } = renderManager()
    await screen.findByTestId('quick-command-row-a')

    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId('quick-commands-new')),
    )
    expect(
      screen.getByTestId('quick-commands-dialog').getAttribute('aria-modal'),
    ).toBe('true')
    expect(screen.getByRole('list', { name: '快捷命令列表' })).toBeTruthy()
    expect(screen.getByLabelText('上移快捷命令 甲')).toBeTruthy()
    expect(screen.getByLabelText('下移快捷命令 甲')).toBeTruthy()
    expect(screen.getByLabelText('编辑快捷命令 甲')).toBeTruthy()
    expect(screen.getByLabelText('删除快捷命令 甲')).toBeTruthy()

    fireEvent.click(screen.getByTestId('quick-command-edit-a'))
    const form = screen.getByTestId('quick-command-form')
    expect(form.getAttribute('aria-modal')).toBe('true')
    expect(document.activeElement).toBe(screen.getByTestId('quick-command-name'))

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByTestId('quick-command-form')).toBeNull()
    expect(onClose).not.toHaveBeenCalled()

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})

describe('校验与错误码映射', () => {
  it('纯函数：末尾换行归一、摘要首行、Unicode 字符计数边界与重名', () => {
    expect(stripTrailingNewlines('echo hi\r\n\r\n')).toBe('echo hi')
    expect(stripTrailingNewlines('echo hi\nline2\n')).toBe('echo hi\nline2')
    expect(commandSummary('\r\n\n  echo hi  \nnext')).toBe('echo hi')
    expect(commandSummary('\n\n')).toBe('')

    const existing = [row('c1', '部署', 'echo 1')]
    expect(
      validateQuickCommandDraft(
        { name: '部署', command: 'echo 2', description: '' },
        existing,
        null,
      ),
    ).toEqual({ code: 'duplicate_name', field: 'name' })
    expect(
      validateQuickCommandDraft(
        { name: '部署', command: 'echo 2', description: '' },
        existing,
        'c1',
      ),
    ).toBeNull()
    expect(
      validateQuickCommandDraft(
        { name: '😀'.repeat(100), command: 'echo', description: '' },
        [],
        null,
      ),
    ).toBeNull()
    expect(
      validateQuickCommandDraft(
        { name: '😀'.repeat(101), command: 'echo', description: '' },
        [],
        null,
      ),
    ).toEqual({ code: 'name_too_long', field: 'name' })
    expect(
      validateQuickCommandDraft(
        { name: 'a', command: 'x'.repeat(8001), description: '' },
        [],
        null,
      ),
    ).toEqual({ code: 'command_too_long', field: 'command' })
    expect(
      validateQuickCommandDraft(
        { name: 'a', command: 'echo', description: 'x'.repeat(501) },
        [],
        null,
      ),
    ).toEqual({ code: 'description_too_long', field: 'description' })
  })

  it('全部错误码映射到存在的 i18n 文案；解析丢弃 detail', () => {
    const codes: QuickCommandFailureCode[] = [
      'empty_name',
      'empty_command',
      'name_too_long',
      'command_too_long',
      'description_too_long',
      'too_many',
      'duplicate_id',
      'duplicate_name',
      'reorder_mismatch',
      'read_only',
      'io',
      'corrupt',
      'invalid_schema',
      'unknown',
    ]
    for (const code of codes) {
      const key = quickCommandErrorKey(code)
      expect(key.startsWith('quickCommands.')).toBe(true)
      expect(i18n.t(key)).not.toBe(key)
    }
    expect(
      parseQuickCommandError({
        code: 'io',
        detail: 'C:\\Users\\secret\\quick_commands.json',
      }),
    ).toEqual({ code: 'io', field: null })
    expect(parseQuickCommandError('backend english failure')).toEqual({
      code: 'unknown',
      field: null,
    })
  })
})

describe('更新提示叠层（N-05 裁定：更新提示系统级优先）', () => {
  it('快捷表单：更新提示接管焦点/Tab/Esc；关闭后焦点回表单', async () => {
    installBackend({ rows: [row('a', '甲', 'echo a')] })
    const { onClose } = renderManagerWithUpdatePrompt()
    await screen.findByTestId('quick-command-row-a')

    const editButton = screen.getByTestId('quick-command-edit-a')
    editButton.focus()
    fireEvent.click(editButton)
    const form = screen.getByTestId('quick-command-form')
    const nameInput = screen.getByTestId('quick-command-name')
    expect(document.activeElement).toBe(nameInput)

    showUpdatePrompt()
    await screen.findByText('发现新版本 1.4.0')
    const updateBackdrop = document.querySelector('.update-dialog')
      ?.parentElement as HTMLElement
    expect(updateBackdrop.style.zIndex).toBe(String(UPDATE_PROMPT_Z_INDEX))
    expect(UPDATE_PROMPT_Z_INDEX).toBe(55)
    expect(form.parentElement?.style.zIndex).toBe('45')

    // 焦点归更新提示（主按钮），Tab 只在更新提示内循环。
    const download = screen.getByRole('button', { name: '下载并安装' })
    const skip = screen.getByRole('button', { name: '跳过此版本' })
    expect(document.activeElement).toBe(download)
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(skip)
    expect(form.contains(document.activeElement)).toBe(false)

    // Esc 只关闭更新提示；表单保留并恢复焦点；管理面板不关闭。
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() =>
      expect(screen.queryByText('发现新版本 1.4.0')).toBeNull(),
    )
    expect(screen.getByTestId('quick-command-form')).toBeTruthy()
    await waitFor(() => expect(form.contains(document.activeElement)).toBe(true))
    expect(onClose).not.toHaveBeenCalled()

    // 无更新提示后 Esc 仍归表单。
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() =>
      expect(screen.queryByTestId('quick-command-form')).toBeNull(),
    )
  })

  it('更新提示先开、快捷表单后开：提示关闭后 Esc 关闭表单（N-08）', async () => {
    installBackend({ rows: [row('a', '甲', 'echo a')] })
    renderManagerWithUpdatePrompt()
    await screen.findByTestId('quick-command-row-a')

    // 提示先打开，再把表单叠上来（模拟提示已存在时的用户操作）。
    showUpdatePrompt()
    await screen.findByText('发现新版本 1.4.0')
    fireEvent.click(screen.getByTestId('quick-command-edit-a'))
    const form = screen.getByTestId('quick-command-form')
    expect(form).toBeTruthy()
    // 提示打开期间表单不抢初始焦点。
    expect(document.activeElement).not.toBe(
      screen.getByTestId('quick-command-name'),
    )

    // Esc 只关闭提示，表单保留。
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() =>
      expect(screen.queryByText('发现新版本 1.4.0')).toBeNull(),
    )
    expect(screen.getByTestId('quick-command-form')).toBeTruthy()

    // 提示关闭后 Esc 监听仍在：关闭表单。
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() =>
      expect(screen.queryByTestId('quick-command-form')).toBeNull(),
    )
  })

  it('删除确认：更新提示接管焦点/Tab/Esc；关闭后焦点回确认框', async () => {
    installBackend({ rows: [row('a', '甲', 'echo a')] })
    renderManagerWithUpdatePrompt()
    await screen.findByTestId('quick-command-row-a')

    fireEvent.click(screen.getByTestId('quick-command-delete-a'))
    const dialog = screen.getByRole('alertdialog', { name: '删除快捷命令' })
    const cancelButton = within(dialog).getByRole('button', { name: '取消' })
    expect(document.activeElement).toBe(cancelButton)

    showUpdatePrompt()
    await screen.findByText('发现新版本 1.4.0')
    const download = screen.getByRole('button', { name: '下载并安装' })
    const skip = screen.getByRole('button', { name: '跳过此版本' })
    expect(document.activeElement).toBe(download)

    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(skip)
    expect(dialog.contains(document.activeElement)).toBe(false)

    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() =>
      expect(screen.queryByText('发现新版本 1.4.0')).toBeNull(),
    )
    expect(screen.getByRole('alertdialog', { name: '删除快捷命令' })).toBeTruthy()
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true))

    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByTestId('quick-commands-dialog')).toBeTruthy()
  })
})
