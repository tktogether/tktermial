//! M2b TunnelRulesEditor 与 ConnectionForm 集成测试：
//! CRUD、类型切换联动、内联校验阻止提交、R2 提示、零“书签”、零原生弹窗。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import ConnectionForm, { type BookmarkFormInput } from '../../connections/ConnectionForm'
import { persistBookmark, type BookmarkSaveDeps } from '../../connections/save'
import type { Bookmark, CredentialSummary, TunnelRule } from '../../connections/store'
import '../../../i18n'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))

const BASE_RULE: TunnelRule = {
  id: '00000000-0000-4000-8000-000000000001',
  kind: 'local',
  bind_host: '127.0.0.1',
  bind_port: 8080,
  target_host: '10.0.0.2',
  target_port: 80,
  enabled: true,
}

function fillBasics(): void {
  fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'web-01' } })
  fireEvent.change(screen.getByLabelText('主机'), { target: { value: '10.0.0.8' } })
  fireEvent.change(screen.getByLabelText('用户名'), { target: { value: 'ops' } })
}

describe('TunnelRulesEditor & ConnectionForm', () => {
  const alertSpy = vi.spyOn(window, 'alert')
  const confirmSpy = vi.spyOn(window, 'confirm')
  const promptSpy = vi.spyOn(window, 'prompt')

  beforeEach(() => {
    alertSpy.mockClear()
    confirmSpy.mockClear()
    promptSpy.mockClear()
  })

  afterEach(() => {
    cleanup()
  })

  it('默认折叠并显示规则数量摘要；展开显示 R2 与回环提示且无“书签”', () => {
    const bookmark: Bookmark = {
      id: 'b1',
      name: 'web-01',
      group_id: null,
      host: '10.0.0.8',
      port: 22,
      username: 'ops',
      credential_id: null,
      color: null,
      favorite: false,
      last_connected_at: null,
      tunnels: [BASE_RULE, { ...BASE_RULE, id: 'r2', enabled: false }],
    }

    const { container } = render(
      <ConnectionForm
        bookmark={bookmark}
        groups={[]}
        credentials={[]}
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />,
    )

    const toggle = screen.getByRole('button', { name: '端口转发（2 条，1 条已启用）' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText('规则修改将在下次连接/重连时生效，不影响当前已打开的会话。')).toBeTruthy()
    expect(
      screen.getByText('仅允许本机回环（127.0.0.1 / ::1 / localhost），动态转发为 SOCKS5 无认证 CONNECT。'),
    ).toBeTruthy()
    expect(container.textContent).not.toContain('书签')
  })

  it('支持新增/切换 dynamic 清空目标/切换 remote 提示 0 端口/启用切换/删除', async () => {
    const onSave = vi.fn<(input: BookmarkFormInput) => Promise<void>>().mockResolvedValue(undefined)
    render(
      <ConnectionForm
        bookmark={null}
        groups={[]}
        credentials={[]}
        onSave={onSave}
        onCancel={vi.fn()}
      />,
    )

    fillBasics()
    fireEvent.click(screen.getByRole('button', { name: '端口转发' }))
    fireEvent.click(screen.getByRole('button', { name: '添加规则' }))

    const card0 = screen.getByTestId('tunnel-rule-card-0')
    fireEvent.change(within(card0).getByLabelText('绑定端口'), { target: { value: '1080' } })
    fireEvent.change(within(card0).getByLabelText('目标地址'), { target: { value: '10.0.0.9' } })
    fireEvent.change(within(card0).getByLabelText('目标端口'), { target: { value: '3306' } })

    // 切换为 dynamic：目标字段隐藏且内部清空
    fireEvent.change(within(card0).getByLabelText('第 1 条转发类型'), {
      target: { value: 'dynamic' },
    })
    expect(within(card0).queryByLabelText('目标地址')).toBeNull()
    expect(within(card0).queryByLabelText('目标端口')).toBeNull()

    // 新增第二条并切为 remote（允许绑定端口 0）
    fireEvent.click(screen.getByRole('button', { name: '添加规则' }))
    const card1 = screen.getByTestId('tunnel-rule-card-1')
    fireEvent.change(within(card1).getByLabelText('第 2 条转发类型'), {
      target: { value: 'remote' },
    })
    expect(within(card1).getByText('端口填 0 由服务器自动分配')).toBeTruthy()
    fireEvent.change(within(card1).getByLabelText('绑定端口'), { target: { value: '0' } })
    fireEvent.change(within(card1).getByLabelText('目标地址'), { target: { value: '127.0.0.1' } })
    fireEvent.change(within(card1).getByLabelText('目标端口'), { target: { value: '3000' } })
    fireEvent.click(within(card1).getByLabelText('启用第 2 条规则'))

    // 新增第三条并删除
    fireEvent.click(screen.getByRole('button', { name: '添加规则' }))
    expect(screen.getByTestId('tunnel-rule-card-2')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '删除第 3 条端口转发规则' }))
    expect(screen.queryByTestId('tunnel-rule-card-2')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1))

    const saved = onSave.mock.calls[0][0]
    expect(saved.tunnels).toHaveLength(2)
    expect(saved.tunnels?.[0]).toMatchObject({
      kind: 'dynamic',
      bind_host: '127.0.0.1',
      bind_port: 1080,
      target_host: '',
      target_port: 0,
      enabled: true,
    })
    expect(saved.tunnels?.[1]).toMatchObject({
      kind: 'remote',
      bind_host: '127.0.0.1',
      bind_port: 0,
      target_host: '127.0.0.1',
      target_port: 3000,
      enabled: false,
    })

    expect(alertSpy).not.toHaveBeenCalled()
    expect(confirmSpy).not.toHaveBeenCalled()
    expect(promptSpy).not.toHaveBeenCalled()
  })

  it('非法规则（非回环绑定地址）内联报错并阻止表单提交', async () => {
    const onSave = vi.fn()
    render(
      <ConnectionForm
        bookmark={null}
        groups={[]}
        credentials={[]}
        onSave={onSave}
        onCancel={vi.fn()}
      />,
    )

    fillBasics()
    fireEvent.click(screen.getByRole('button', { name: '端口转发' }))
    fireEvent.click(screen.getByRole('button', { name: '添加规则' }))
    const card0 = screen.getByTestId('tunnel-rule-card-0')
    fireEvent.change(within(card0).getByLabelText('绑定地址'), { target: { value: '0.0.0.0' } })
    fireEvent.change(within(card0).getByLabelText('绑定端口'), { target: { value: '8080' } })
    fireEvent.change(within(card0).getByLabelText('目标地址'), { target: { value: '10.0.0.2' } })
    fireEvent.change(within(card0).getByLabelText('目标端口'), { target: { value: '80' } })

    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(await screen.findByText('仅允许 127.0.0.1、::1 或 localhost')).toBeTruthy()
    expect(onSave).not.toHaveBeenCalled()
  })

  it('save.ts：仅修改 tunnels 时不触发 SEC-1 确认，且写入新 tunnels', async () => {
    const bookmark: Bookmark = {
      id: 'b1',
      name: 'prod-01',
      group_id: null,
      host: '10.0.0.8',
      port: 22,
      username: 'ops',
      credential_id: 'owned-1',
      color: null,
      favorite: false,
      last_connected_at: null,
      tunnels: [BASE_RULE],
    }
    const cred: CredentialSummary = {
      id: 'owned-1',
      name: 'prod-01',
      kind: 'password',
      scope: 'host',
      owner_bookmark_id: 'b1',
      binding_state: 'confirmed',
      bound_target: { host: '10.0.0.8', port: 22, username: 'ops' },
    }
    const deps: BookmarkSaveDeps = {
      bookmarks: [bookmark],
      credentials: [cred],
      addCredential: vi.fn(),
      updateCredential: vi.fn().mockResolvedValue(undefined),
      upsertBookmark: vi.fn().mockResolvedValue(undefined),
      upsertBookmarkConfirmedTarget: vi.fn().mockResolvedValue(undefined),
      deleteCredential: vi.fn(),
      deleteOwnedCredentialForBookmark: vi.fn(),
      rollbackCleanupFailedMessage: (r) => r,
      orphanCleanupFailedMessage: (r) => r,
      ownerConflictMessage: () => 'conflict',
      cleanupFailedMessage: (r) => r,
    }
    const updatedRules: TunnelRule[] = [{ ...BASE_RULE, bind_port: 9090 }]
    await persistBookmark(
      {
        id: 'b1',
        name: 'prod-01',
        host: '10.0.0.8',
        port: 22,
        username: 'ops',
        groupId: null,
        auth: { type: 'password', secret: '' },
        targetCredentialId: 'owned-1',
        tunnels: updatedRules,
      },
      deps,
    )

    expect(deps.upsertBookmarkConfirmedTarget).not.toHaveBeenCalled()
    expect(deps.upsertBookmark).toHaveBeenCalledWith(
      expect.objectContaining({ tunnels: updatedRules }),
    )
  })

  it('Important #3：原始端口草稿支持清空 remote bind_port 不回弹 0，且保留 1.5 非整数并阻止提交', async () => {
    const onSave = vi.fn()
    render(
      <ConnectionForm
        bookmark={null}
        groups={[]}
        credentials={[]}
        onSave={onSave}
        onCancel={vi.fn()}
      />,
    )

    fillBasics()
    fireEvent.click(screen.getByRole('button', { name: '端口转发' }))
    fireEvent.click(screen.getByRole('button', { name: '添加规则' }))
    const card0 = screen.getByTestId('tunnel-rule-card-0')
    fireEvent.change(within(card0).getByLabelText('第 1 条转发类型'), {
      target: { value: 'remote' },
    })

    const bindPortInput = within(card0).getByLabelText('绑定端口') as HTMLInputElement
    fireEvent.change(bindPortInput, { target: { value: '0' } })
    expect(bindPortInput.value).toBe('0')

    // 清空 remote bind_port：不得回弹为 '0'
    fireEvent.change(bindPortInput, { target: { value: '' } })
    expect(bindPortInput.value).toBe('')

    // 输入非整数 '1.5'：原样保留并报错拦截提交
    fireEvent.change(bindPortInput, { target: { value: '1.5' } })
    expect(bindPortInput.value).toBe('1.5')
    fireEvent.change(within(card0).getByLabelText('目标地址'), { target: { value: '127.0.0.1' } })
    fireEvent.change(within(card0).getByLabelText('目标端口'), { target: { value: '3000' } })

    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(await within(card0).findByText('端口须为 0–65535（0 表示服务器分配）')).toBeTruthy()
    expect(bindPortInput.value).toBe('1.5')
    expect(onSave).not.toHaveBeenCalled()
  })

  it('Important #5：非法提交展开 → 手动折叠 → 再次非法提交仍重新展开', async () => {
    const onSave = vi.fn()
    render(
      <ConnectionForm
        bookmark={null}
        groups={[]}
        credentials={[]}
        onSave={onSave}
        onCancel={vi.fn()}
      />,
    )

    fillBasics()
    fireEvent.click(screen.getByRole('button', { name: '端口转发' }))
    fireEvent.click(screen.getByRole('button', { name: '添加规则' }))
    // 保留空端口（非法）
    const toggle = screen.getByRole('button', { name: '端口转发（1 条，1 条已启用）' })
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')

    // 第一次非法提交 → 自动展开
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(toggle.getAttribute('aria-expanded')).toBe('true'))
    expect(onSave).not.toHaveBeenCalled()

    // 手动折叠后第二次非法提交 → 仍重新展开
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(toggle.getAttribute('aria-expanded')).toBe('true'))
    expect(onSave).not.toHaveBeenCalled()
  })

  it('删除已有主机的全部隧道规则后提交 tunnels: [] 并经 save.ts 清空持久化', async () => {
    const bookmark: Bookmark = {
      id: 'b1',
      name: 'prod-01',
      group_id: null,
      host: '10.0.0.8',
      port: 22,
      username: 'ops',
      credential_id: null,
      color: null,
      favorite: false,
      last_connected_at: null,
      tunnels: [BASE_RULE],
    }
    const upsertBookmark = vi.fn().mockResolvedValue(undefined)
    const deps: BookmarkSaveDeps = {
      bookmarks: [bookmark],
      credentials: [],
      addCredential: vi.fn(),
      updateCredential: vi.fn(),
      upsertBookmark,
      deleteCredential: vi.fn(),
      deleteOwnedCredentialForBookmark: vi.fn(),
      rollbackCleanupFailedMessage: (r) => r,
      orphanCleanupFailedMessage: (r) => r,
      ownerConflictMessage: () => 'conflict',
      cleanupFailedMessage: (r) => r,
    }
    render(
      <ConnectionForm
        bookmark={bookmark}
        groups={[]}
        credentials={[]}
        onSave={(input) => persistBookmark(input, deps)}
        onCancel={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '端口转发（1 条，1 条已启用）' }))
    fireEvent.click(screen.getByRole('button', { name: '删除第 1 条端口转发规则' }))
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(upsertBookmark).toHaveBeenCalledTimes(1))
    expect(upsertBookmark).toHaveBeenCalledWith(expect.objectContaining({ tunnels: [] }))
  })
})
