//! Task 8（S7）表单键盘与焦点：
//! - 打开连接/凭证表单聚焦首个名称字段（新建与编辑一致）；
//! - Esc 关闭当前表单；保存中 Esc 不关闭、不提交、不外传；
//! - 单行输入 Enter 走既有 onSubmit（含防重入），textarea Enter 保持换行；
//! - 覆盖层打开/保存中全局快捷键（Ctrl+N/T/W/\）不穿透（App 既有守卫锁定）。
//!
//! App 级渲染以 invoke/listen 桩取代 IPC；xterm 以类桩隔离（jsdom 无 canvas）。

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { StrictMode, useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { invoke } from '@tauri-apps/api/core'
import App from '../../../App'
import ConnectionForm from '../ConnectionForm'
import CredentialForm from '../CredentialForm'
import type { Bookmark, CredentialSummary } from '../store'
import UpdateDialog from '../../update/UpdateDialog'
import { useUpdateStore } from '../../update/updateStore'
import type { PendingUpdate } from '../../update/updateClient'
import { useWorkspace, type Pane, type Tab } from '../../../stores/workspace'
import '../../../i18n'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }))
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    options: Record<string, unknown> = {}
    loadAddon = vi.fn()
    open = vi.fn()
    write = vi.fn()
    onData = vi.fn().mockReturnValue({ dispose: vi.fn() })
    onResize = vi.fn().mockReturnValue({ dispose: vi.fn() })
    attachCustomKeyEventHandler = vi.fn()
    hasSelection = vi.fn().mockReturnValue(false)
    getSelection = vi.fn().mockReturnValue('')
    clearSelection = vi.fn()
    dispose = vi.fn()
  },
}))
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit = vi.fn()
    dispose = vi.fn()
  },
}))
vi.mock('@xterm/addon-webgl', () => ({
  WebglAddon: class {
    onContextLoss = vi.fn()
    dispose = vi.fn()
  },
}))

const invokeMock = vi.mocked(invoke)

const GROUPS = [{ id: 'g1', name: '生产机', parent_id: null }]
const CREDENTIALS: CredentialSummary[] = [
  { id: 'c1', name: '跳板机口令', kind: 'password' as const },
]

const BOUND_BOOKMARK: Bookmark = {
  id: 'b1',
  name: 'db-01',
  group_id: null,
  host: '10.0.0.9',
  port: 22,
  username: 'root',
  credential_id: 'c1',
  color: null,
  favorite: false,
  last_connected_at: null,
}

/** 一次性填写 ConnectionForm 必填字段（端口保持默认 22）。 */
function fillConnectionBasics(): void {
  fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'web-01' } })
  fireEvent.change(screen.getByLabelText('主机'), { target: { value: '10.0.0.8' } })
  fireEvent.change(screen.getByLabelText('用户名'), { target: { value: 'ops' } })
}

/** 打开前先聚焦的元素（断言卸载后的焦点恢复目标）。 */
function focusedTrigger(): HTMLButtonElement {
  const trigger = document.createElement('button')
  trigger.textContent = '打开表单'
  document.body.appendChild(trigger)
  trigger.focus()
  return trigger
}

/** 受控开关：Esc 关闭即卸载 ConnectionForm（焦点恢复的真实路径）。 */
function CloseOnEscConnectionForm() {
  const [open, setOpen] = useState(true)
  return open ? (
    <ConnectionForm
      bookmark={null}
      groups={GROUPS}
      credentials={CREDENTIALS}
      onSave={vi.fn()}
      onCancel={() => setOpen(false)}
    />
  ) : null
}

/** 受控开关：保存成功即卸载 CredentialForm（焦点恢复的真实路径）。 */
function CloseOnSaveCredentialForm() {
  const [open, setOpen] = useState(true)
  return open ? (
    <CredentialForm
      onSave={async () => {
        setOpen(false)
      }}
      onCancel={() => setOpen(false)}
    />
  ) : null
}

beforeEach(() => {
  vi.clearAllMocks()
  invokeMock.mockResolvedValue(undefined)
  useWorkspace.setState({ tabs: [], activeTabId: null })
  useUpdateStore.setState(useUpdateStore.getInitialState(), true)
  window.localStorage.clear()
  vi.stubGlobal('crypto', {
    ...globalThis.crypto,
    randomUUID: () => '11111111-2222-3333-4444-555555555555',
  })
  // afterEach 统一撤销桩；每个用例重新提供（App 级用例会挂载 TerminalView）。
  if (typeof globalThis.ResizeObserver === 'undefined') {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
      },
    )
  }
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

beforeAll(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
})

afterAll(() => {
  vi.restoreAllMocks()
})

describe('S7 ConnectionForm 焦点与键盘', () => {
  it('新建打开聚焦首字段（名称），编辑态同样聚焦名称', () => {
    render(
      <ConnectionForm bookmark={null} groups={GROUPS} credentials={CREDENTIALS} onSave={vi.fn()} onCancel={() => {}} />,
    )
    expect(document.activeElement).toBe(screen.getByLabelText('名称'))

    cleanup()
    render(
      <ConnectionForm
        bookmark={BOUND_BOOKMARK}
        groups={GROUPS}
        credentials={CREDENTIALS}
        onSave={vi.fn()}
        onCancel={() => {}}
      />,
    )
    expect(document.activeElement).toBe(screen.getByLabelText('名称'))
  })

  it('挂载后不抢走表单内用户已有焦点（重渲染不改焦点）', () => {
    const { rerender } = render(
      <ConnectionForm bookmark={null} groups={GROUPS} credentials={CREDENTIALS} onSave={vi.fn()} onCancel={() => {}} />,
    )
    const host = screen.getByLabelText('主机')
    host.focus()
    expect(document.activeElement).toBe(host)

    rerender(
      <ConnectionForm bookmark={null} groups={GROUPS} credentials={CREDENTIALS} onSave={vi.fn()} onCancel={() => {}} />,
    )
    expect(document.activeElement).toBe(host)
  })

  it('Esc 关闭表单，且不冒泡到 window 层', () => {
    const onCancel = vi.fn()
    render(
      <ConnectionForm bookmark={null} groups={GROUPS} credentials={CREDENTIALS} onSave={vi.fn()} onCancel={onCancel} />,
    )
    const windowKey = vi.fn()
    window.addEventListener('keydown', windowKey)
    fireEvent.keyDown(screen.getByLabelText('名称'), { key: 'Escape' })
    window.removeEventListener('keydown', windowKey)

    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(windowKey).not.toHaveBeenCalled()
  })

  it('焦点在 body 时 Esc 仍关闭（新建路径）', () => {
    const onCancel = vi.fn()
    render(
      <ConnectionForm bookmark={null} groups={GROUPS} credentials={CREDENTIALS} onSave={vi.fn()} onCancel={onCancel} />,
    )
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    fireEvent.keyDown(document.body, { key: 'Escape' })

    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('编辑态焦点在 body 时 Esc 关闭', () => {
    const onCancel = vi.fn()
    render(
      <ConnectionForm
        bookmark={BOUND_BOOKMARK}
        groups={GROUPS}
        credentials={CREDENTIALS}
        onSave={vi.fn()}
        onCancel={onCancel}
      />,
    )
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    fireEvent.keyDown(document.body, { key: 'Escape' })

    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('Esc 自动重复只处理首击', () => {
    const onCancel = vi.fn()
    render(
      <ConnectionForm bookmark={null} groups={GROUPS} credentials={CREDENTIALS} onSave={vi.fn()} onCancel={onCancel} />,
    )
    fireEvent.keyDown(document.body, { key: 'Escape', repeat: true })
    expect(onCancel).not.toHaveBeenCalled()

    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('存在 alertdialog 时 Esc 不关闭表单（交给对话框层）', () => {
    const onCancel = vi.fn()
    render(
      <ConnectionForm bookmark={null} groups={GROUPS} credentials={CREDENTIALS} onSave={vi.fn()} onCancel={onCancel} />,
    )
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'alertdialog')
    document.body.appendChild(dialog)
    fireEvent.keyDown(screen.getByLabelText('名称'), { key: 'Escape' })
    dialog.remove()

    expect(onCancel).not.toHaveBeenCalled()
  })

  it('保存中 Esc 不关闭、不提交、不外传', async () => {
    let resolveSave!: () => void
    const onSave = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSave = resolve
        }),
    )
    const onCancel = vi.fn()
    render(<ConnectionForm bookmark={null} groups={GROUPS} credentials={CREDENTIALS} onSave={onSave} onCancel={onCancel} />)

    fillConnectionBasics()
    fireEvent.keyDown(screen.getByLabelText('名称'), { key: 'Enter' })
    await screen.findByRole('button', { name: '保存中…' })

    // 焦点移出表单（body）后 Esc 仍不得关闭，且提交次数不变。
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    const windowKey = vi.fn()
    window.addEventListener('keydown', windowKey)
    fireEvent.keyDown(document.body, { key: 'Escape' })
    window.removeEventListener('keydown', windowKey)

    expect(onCancel).not.toHaveBeenCalled()
    expect(onSave).toHaveBeenCalledTimes(1)
    expect(windowKey).not.toHaveBeenCalled()
    await act(async () => resolveSave())
  })

  it('单行输入 Enter 触发现有 onSubmit（防重入）', async () => {
    const onSave = vi.fn()
    render(<ConnectionForm bookmark={null} groups={GROUPS} credentials={CREDENTIALS} onSave={onSave} onCancel={() => {}} />)

    fillConnectionBasics()
    fireEvent.keyDown(screen.getByLabelText('名称'), { key: 'Enter' })

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1))
  })

  it('输入法组合期间的 Enter 不提交', async () => {
    const onSave = vi.fn()
    render(<ConnectionForm bookmark={null} groups={GROUPS} credentials={CREDENTIALS} onSave={onSave} onCancel={() => {}} />)

    fillConnectionBasics()
    fireEvent(
      screen.getByLabelText('名称'),
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, isComposing: true }),
    )

    expect(onSave).not.toHaveBeenCalled()
  })

  it('保存中 Enter 不重复提交', async () => {
    let resolveSave!: () => void
    const onSave = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSave = resolve
        }),
    )
    render(<ConnectionForm bookmark={null} groups={GROUPS} credentials={CREDENTIALS} onSave={onSave} onCancel={() => {}} />)

    fillConnectionBasics()
    const name = screen.getByLabelText('名称')
    fireEvent.keyDown(name, { key: 'Enter' })
    fireEvent.keyDown(name, { key: 'Enter' })
    await screen.findByRole('button', { name: '保存中…' })

    expect(onSave).toHaveBeenCalledTimes(1)
    await act(async () => resolveSave())
  })

  it('textarea 内 Enter 保持换行，不提交', () => {
    const onSave = vi.fn()
    render(<ConnectionForm bookmark={null} groups={GROUPS} credentials={CREDENTIALS} onSave={onSave} onCancel={() => {}} />)

    fillConnectionBasics()
    fireEvent.click(screen.getByRole('radio', { name: '密钥认证（随主机加密保存）' }))
    fireEvent.change(screen.getByLabelText('私钥（OpenSSH PEM）'), {
      target: { value: '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----' },
    })

    // 返回 true = 未被 preventDefault（浏览器默认换行保留）。
    expect(fireEvent.keyDown(screen.getByLabelText('私钥（OpenSSH PEM）'), { key: 'Enter' })).toBe(true)
    expect(onSave).not.toHaveBeenCalled()
  })

  it('测试连接中 Enter 不提交', async () => {
    let resolveTest!: (value: unknown) => void
    invokeMock.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveTest = resolve
      }),
    )
    const onSave = vi.fn()
    render(<ConnectionForm bookmark={null} groups={GROUPS} credentials={CREDENTIALS} onSave={onSave} onCancel={() => {}} />)

    fillConnectionBasics()
    fireEvent.click(screen.getByRole('button', { name: '测试连接' }))
    fireEvent.keyDown(screen.getByLabelText('名称'), { key: 'Enter' })

    expect(onSave).not.toHaveBeenCalled()
    await act(async () => resolveTest({ ok: true, elapsed_ms: 100, error: null }))
  })

  it('Esc 关闭后焦点回到打开表单前的元素', async () => {
    const trigger = focusedTrigger()
    render(<CloseOnEscConnectionForm />)
    expect(document.activeElement).toBe(screen.getByLabelText('名称'))

    fireEvent.keyDown(document.body, { key: 'Escape' })
    await waitFor(() => expect(document.activeElement).toBe(trigger))
    trigger.remove()
  })

  it('StrictMode 双挂载时不误恢复焦点（焦点留在首字段）', () => {
    const trigger = focusedTrigger()
    render(
      <StrictMode>
        <ConnectionForm
          bookmark={null}
          groups={GROUPS}
          credentials={CREDENTIALS}
          onSave={vi.fn()}
          onCancel={() => {}}
        />
      </StrictMode>,
    )

    expect(document.activeElement).toBe(screen.getByLabelText('名称'))
    trigger.remove()
  })
})

describe('更新提示层为系统级模态', () => {
  function makePending(version = '1.4.0'): PendingUpdate {
    return {
      version,
      notes: null,
      date: null,
      download: vi.fn(async () => {}),
      install: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    }
  }

  function renderFormWithUpdatePrompt(): ReturnType<typeof vi.fn> {
    const onCancel = vi.fn()
    render(
      <>
        <ConnectionForm
          bookmark={null}
          groups={GROUPS}
          credentials={CREDENTIALS}
          onSave={vi.fn()}
          onCancel={onCancel}
        />
        <UpdateDialog />
      </>,
    )
    return onCancel
  }

  it('表单+available：Esc 只关更新提示，表单与草稿保留', () => {
    const onCancel = renderFormWithUpdatePrompt()
    fireEvent.change(screen.getByLabelText('名称'), {
      target: { value: '草稿主机' },
    })
    act(() => {
      useUpdateStore.setState({
        phase: 'available',
        info: makePending(),
        promptOpen: true,
      })
    })
    expect(screen.getByRole('dialog')).toBeTruthy()

    fireEvent.keyDown(window, { key: 'Escape' })

    expect(screen.queryByRole('dialog')).toBeNull()
    expect(onCancel).not.toHaveBeenCalled()
    expect(
      (screen.getByLabelText('名称') as HTMLInputElement).value,
    ).toBe('草稿主机')
  })

  it('表单+downloading：Esc 不关更新提示，也不关表单/丢草稿', () => {
    const onCancel = renderFormWithUpdatePrompt()
    fireEvent.change(screen.getByLabelText('名称'), {
      target: { value: '下载中草稿' },
    })
    act(() => {
      useUpdateStore.setState({
        phase: 'downloading',
        info: makePending(),
        progress: { received: 10, total: 100 },
        promptOpen: true,
      })
    })
    fireEvent.keyDown(window, { key: 'Escape' })

    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(onCancel).not.toHaveBeenCalled()
    expect(
      (screen.getByLabelText('名称') as HTMLInputElement).value,
    ).toBe('下载中草稿')
  })

  it('无更新提示时 Esc 仍关闭表单', () => {
    const onCancel = renderFormWithUpdatePrompt()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onCancel).toHaveBeenCalledTimes(1)
  })
})

describe('S7 CredentialForm 焦点与键盘', () => {
  it('新建/编辑打开聚焦名称字段', () => {
    render(<CredentialForm onSave={vi.fn()} onCancel={() => {}} />)
    expect(document.activeElement).toBe(screen.getByLabelText('凭证名称'))

    cleanup()
    render(
      <CredentialForm
        credential={{ id: 'c1', name: '跳板机口令', kind: 'password' }}
        onSave={vi.fn()}
        onCancel={() => {}}
      />,
    )
    expect(document.activeElement).toBe(screen.getByLabelText('凭证名称'))
  })

  it('Esc 关闭表单，且不冒泡到 window 层', () => {
    const onCancel = vi.fn()
    render(<CredentialForm onSave={vi.fn()} onCancel={onCancel} />)
    const windowKey = vi.fn()
    window.addEventListener('keydown', windowKey)
    fireEvent.keyDown(screen.getByLabelText('凭证名称'), { key: 'Escape' })
    window.removeEventListener('keydown', windowKey)

    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(windowKey).not.toHaveBeenCalled()
  })

  it('焦点在 body 时 Esc 关闭表单（新建路径）', () => {
    const onCancel = vi.fn()
    render(<CredentialForm onSave={vi.fn()} onCancel={onCancel} />)
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    fireEvent.keyDown(document.body, { key: 'Escape' })

    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('编辑态焦点在 body 时 Esc 关闭', () => {
    const onCancel = vi.fn()
    render(
      <CredentialForm
        credential={{ id: 'c1', name: '跳板机口令', kind: 'password' }}
        onSave={vi.fn()}
        onCancel={onCancel}
      />,
    )
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    fireEvent.keyDown(document.body, { key: 'Escape' })

    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('保存中 Esc 不关闭、不外传', async () => {
    let resolveSave!: () => void
    const onSave = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSave = resolve
        }),
    )
    const onCancel = vi.fn()
    render(<CredentialForm onSave={onSave} onCancel={onCancel} />)

    fireEvent.change(screen.getByLabelText('凭证名称'), { target: { value: '备份机口令' } })
    fireEvent.change(screen.getByLabelText('口令'), { target: { value: 'p@ss' } })
    fireEvent.keyDown(screen.getByLabelText('凭证名称'), { key: 'Enter' })
    await screen.findByRole('button', { name: '保存中…' })

    // 焦点移出表单（body）后 Esc 仍不得关闭，且提交次数不变。
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    const windowKey = vi.fn()
    window.addEventListener('keydown', windowKey)
    fireEvent.keyDown(document.body, { key: 'Escape' })
    window.removeEventListener('keydown', windowKey)

    expect(onCancel).not.toHaveBeenCalled()
    expect(onSave).toHaveBeenCalledTimes(1)
    expect(windowKey).not.toHaveBeenCalled()
    await act(async () => resolveSave())
  })

  it('单行输入 Enter 提交；保存中 Enter 不重复提交', async () => {
    let resolveSave!: () => void
    const onSave = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSave = resolve
        }),
    )
    render(<CredentialForm onSave={onSave} onCancel={() => {}} />)

    fireEvent.change(screen.getByLabelText('凭证名称'), { target: { value: '备份机口令' } })
    fireEvent.change(screen.getByLabelText('口令'), { target: { value: 'p@ss' } })
    const name = screen.getByLabelText('凭证名称')
    fireEvent.keyDown(name, { key: 'Enter' })
    fireEvent.keyDown(name, { key: 'Enter' })
    await screen.findByRole('button', { name: '保存中…' })

    expect(onSave).toHaveBeenCalledTimes(1)
    await act(async () => resolveSave())
  })

  it('textarea 内 Enter 保持换行，不提交', () => {
    const onSave = vi.fn()
    render(<CredentialForm onSave={onSave} onCancel={() => {}} />)

    fireEvent.change(screen.getByLabelText('凭证名称'), { target: { value: '跳板密钥' } })
    fireEvent.click(screen.getByRole('radio', { name: '密钥认证' }))
    fireEvent.change(screen.getByLabelText('私钥（OpenSSH PEM）'), {
      target: { value: '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----' },
    })

    expect(fireEvent.keyDown(screen.getByLabelText('私钥（OpenSSH PEM）'), { key: 'Enter' })).toBe(true)
    expect(onSave).not.toHaveBeenCalled()
  })

  it('共享凭证确认对话框打开时 Esc 只取消对话框，不关闭表单', async () => {
    const onSave = vi.fn()
    const onCancel = vi.fn()
    render(
      <CredentialForm
        credential={{ id: 'c1', name: '共享口令', kind: 'password' }}
        usageCount={2}
        onSave={onSave}
        onCancel={onCancel}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.keyDown(within(dialog).getByRole('button', { name: '取消' }), { key: 'Escape' })

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByRole('form', { name: '编辑凭证' })).toBeTruthy()
    expect(onCancel).not.toHaveBeenCalled()
    expect(onSave).not.toHaveBeenCalled()

    // 对话框已关闭、焦点落回 body：下一次 Esc 由表单窗口监听关闭覆盖层。
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('保存关闭后焦点回到打开表单前的元素', async () => {
    const trigger = focusedTrigger()
    render(<CloseOnSaveCredentialForm />)

    fireEvent.change(screen.getByLabelText('凭证名称'), { target: { value: '备份机口令' } })
    fireEvent.change(screen.getByLabelText('口令'), { target: { value: 'p@ss' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(document.activeElement).toBe(trigger))
    trigger.remove()
  })
})

// —— App 级：全局快捷键不穿透（锁定既有 overlay 守卫，不改语义） ——

interface BackendOptions {
  bookmarks?: Bookmark[]
  credentials?: CredentialSummary[]
  /** bookmarks_upsert 的进行中句柄（保存中场景）。 */
  upsert?: Promise<void>
}

function installBackend({ bookmarks = [], credentials = [], upsert }: BackendOptions = {}): void {
  invokeMock.mockImplementation((command: string) => {
    switch (command) {
      case 'vault_status':
        return Promise.resolve({ status: 'unlocked' })
      case 'bookmarks_list':
        return Promise.resolve(bookmarks)
      case 'groups_list':
        return Promise.resolve([])
      case 'credentials_list':
        return Promise.resolve(credentials)
      case 'known_hosts_list':
        return Promise.resolve([])
      case 'shell_probe':
        return Promise.resolve('pwsh')
      case 'bookmarks_upsert':
        return upsert ?? Promise.resolve()
      default:
        return Promise.resolve(undefined)
    }
  })
}

/** 预置一个已断线的活动页签（Ctrl+W / Ctrl+\ 是否穿透可直接观测）。 */
function presetDisconnectedPane(): void {
  const pane: Pane = {
    id: 'p1',
    sessionId: '7',
    bookmarkId: 'b1',
    kind: { Ssh: { bookmark_id: 'b1' } },
    title: 'db-01',
    hostPort: '10.0.0.9:22',
    authLabel: '口令',
    status: 'disconnected',
    failure: null,
    startedAt: null,
    fingerprint: null,
    progress: [],
  }
  const tab: Tab = {
    id: 't1',
    panes: [pane],
    activePaneId: 'p1',
    splitDir: null,
    splitRatio: 0.5,
  }
  useWorkspace.setState({ tabs: [tab], activeTabId: 't1' })
}

/**
 * 数据装载完成后触发全局 Ctrl+N，并等待“新建主机”表单出现。
 *
 * 主界面元素与 App 的 window keydown 监听分属两次提交：元素已可见时监听
 * 可能尚未挂载（慢机窗口更宽），此时单次 keydown 会被丢弃且无错误可观测。
 * 以表单出现作为监听就绪的具体信号，在限期内重试同一组合键；覆盖层打开后
 * Ctrl+N 被 App 守卫忽略，重试不会叠加表单。监听完全失效时重试耗尽仍失败，
 * 不掩盖回归。
 */
async function openNewHostFormViaCtrlN(timeoutMs = 8000): Promise<HTMLElement> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    fireEvent.keyDown(document.body, { key: 'n', ctrlKey: true })
    const form = screen.queryByRole('form', { name: '新建主机' })
    if (form !== null) return form
    if (Date.now() >= deadline) {
      // 最后一轮交给 findByRole：失败时输出标准超时与查询错误。
      return await screen.findByRole('form', { name: '新建主机' })
    }
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50))
    })
  }
}

describe('S7 全局快捷键不穿透（App 守卫）', () => {
  it('无覆盖层时 Ctrl+N 打开新建主机表单（守卫路径基线）', async () => {
    installBackend()
    render(<App />)
    // 等数据装载完成（vault_status → 列表刷新）再触发全局键位。
    await screen.findAllByRole('button', { name: '凭证库' }, { timeout: 8000 })
    expect(await openNewHostFormViaCtrlN()).toBeTruthy()
  })

  it('表单打开时 Ctrl+N/T/W/\\ 均不穿透：覆盖层、页签与分屏不变', async () => {
    installBackend({ bookmarks: [BOUND_BOOKMARK], credentials: CREDENTIALS })
    render(<App />)

    const row = await screen.findByTestId('ledger-b1', {}, { timeout: 8000 })
    fireEvent.click(within(row).getByRole('button', { name: '编辑' }))
    const form = await screen.findByRole('form', { name: '编辑主机' }, { timeout: 8000 })

    // 覆盖层打开期间挂上线上的页签（用于观测 Ctrl+T/W/\ 是否泄漏）。
    act(() => presetDisconnectedPane())
    const name = within(form).getByLabelText('名称')
    for (const key of ['n', 't', 'w', '\\']) {
      fireEvent.keyDown(name, { key, ctrlKey: true })
    }

    expect(screen.getByRole('form', { name: '编辑主机' })).toBeTruthy()
    expect(screen.queryByRole('form', { name: '新建主机' })).toBeNull()
    const tabs = useWorkspace.getState().tabs
    expect(tabs).toHaveLength(1)
    expect(tabs[0].panes).toHaveLength(1)
  })

  it('表单打开时 Enter 不触发图签动作：不建立会话', async () => {
    installBackend({ bookmarks: [BOUND_BOOKMARK], credentials: CREDENTIALS })
    render(<App />)

    const row = await screen.findByTestId('ledger-b1', {}, { timeout: 8000 })
    fireEvent.click(row)
    fireEvent.click(within(row).getByRole('button', { name: '编辑' }))
    await screen.findByRole('form', { name: '编辑主机' }, { timeout: 8000 })

    // 焦点离开输入框后，全局 Enter 不得落到图签动作位（覆盖层优先）。
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    fireEvent.keyDown(document.body, { key: 'Enter' })

    expect(useWorkspace.getState().tabs).toHaveLength(0)
    expect(invokeMock.mock.calls.some(([command]) => command === 'session_open')).toBe(false)
  })

  it('保存中 Ctrl+N 不穿透：编辑表单不被替换为新建表单', async () => {
    let resolveUpsert!: () => void
    const upsert = new Promise<void>((resolve) => {
      resolveUpsert = resolve
    })
    installBackend({ bookmarks: [BOUND_BOOKMARK], credentials: CREDENTIALS, upsert })
    render(<App />)

    const row = await screen.findByTestId('ledger-b1', {}, { timeout: 8000 })
    fireEvent.click(within(row).getByRole('button', { name: '编辑' }))
    await screen.findByRole('form', { name: '编辑主机' }, { timeout: 8000 })

    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await screen.findByRole('button', { name: '保存中…' }, { timeout: 8000 })

    fireEvent.keyDown(screen.getByLabelText('名称'), { key: 'n', ctrlKey: true })
    expect(screen.getByRole('form', { name: '编辑主机' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '保存中…' })).toBeTruthy()
    expect(screen.queryByRole('form', { name: '新建主机' })).toBeNull()

    await act(async () => resolveUpsert())
  })
})
