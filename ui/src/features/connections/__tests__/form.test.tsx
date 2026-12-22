//! Task 11 表单测试：ConnectionForm（书签）与 CredentialForm（凭证）。
//!
//! brief Step 1 断言：host/username 必填校验（zod）、认证方式切换（密码/密钥）
//! 渲染对应字段、全部文案走 i18n key（渲染 zh-CN 值，不出现原始 key）。
//!
//! 表单是纯展示组件：保存经 onSave 回调上抛（IPC 由 App 层处理），测试无需
//! 桩 Tauri invoke。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { invoke } from '@tauri-apps/api/core'
import ConnectionForm from '../ConnectionForm'
import CredentialForm from '../CredentialForm'
import { persistBookmark, OwnedCleanupError } from '../save'
import type { BookmarkFormInput, CredentialFormInput } from '../ConnectionForm'
import type { Bookmark, CredentialUpdateInput } from '../store'
import { updateCredential } from '../store'
import '../../../i18n'

// Round 4 测试连接：invoke 桩（connection_test 成败两路在组件层断言）。
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
const invokeMock = vi.mocked(invoke)

const GROUPS = [
  { id: 'g1', name: '生产机', parent_id: null },
  { id: 'g2', name: '华东', parent_id: 'g1' },
]

const CREDENTIALS = [{ id: 'c1', name: '跳板机口令', kind: 'password' as const }]

beforeEach(() => {
  vi.stubGlobal('crypto', {
    ...globalThis.crypto,
    randomUUID: () => '11111111-2222-3333-4444-555555555555',
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  invokeMock.mockReset()
})

describe('ConnectionForm 书签表单', () => {
  it('空表单提交：host/username（及名称）必填校验错误可见，onSave 不被调用', async () => {
    const onSave = vi.fn()
    render(<ConnectionForm bookmark={null} groups={GROUPS} credentials={CREDENTIALS} onSave={onSave} onCancel={() => {}} />)

    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    // zod 校验错误以 i18n 文案渲染。
    expect(await screen.findByText('主机必填')).toBeTruthy()
    expect(screen.getByText('用户名必填')).toBeTruthy()
    expect(screen.getByText('名称必填')).toBeTruthy()
    expect(onSave).not.toHaveBeenCalled()
  })

  it('认证方式切换：口令渲染口令输入（type=password），密钥渲染私钥域与密钥口令域，口令输入消失', () => {
    render(<ConnectionForm bookmark={null} groups={GROUPS} credentials={[]} onSave={vi.fn()} onCancel={() => {}} />)

    // 默认不使用凭证：无认证字段。
    expect(screen.queryByLabelText('登录口令')).toBeNull()

    fireEvent.click(screen.getByRole('radio', { name: '口令认证（随主机加密保存）' }))
    const secret = screen.getByLabelText('登录口令')
    expect(secret).toBeTruthy()
    expect(secret.getAttribute('type')).toBe('password')
    expect(screen.queryByLabelText('私钥（OpenSSH PEM）')).toBeNull()

    fireEvent.click(screen.getByRole('radio', { name: '密钥认证（随主机加密保存）' }))
    expect(screen.getByLabelText('私钥（OpenSSH PEM）')).toBeTruthy()
    expect(screen.getByLabelText('密钥口令（可选）')).toBeTruthy()
    expect(screen.queryByLabelText('登录口令')).toBeNull()
  })

  it('合法提交：onSave 收到 host/username/port 与认证载荷；端口非法时被校验拦截', async () => {
    const onSave = vi.fn()
    render(<ConnectionForm bookmark={null} groups={GROUPS} credentials={CREDENTIALS} onSave={onSave} onCancel={() => {}} />)

    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'web-01' } })
    fireEvent.change(screen.getByLabelText('主机'), { target: { value: '10.0.0.8' } })
    fireEvent.change(screen.getByLabelText('端口'), { target: { value: '2222' } })
    fireEvent.change(screen.getByLabelText('用户名'), { target: { value: 'ops' } })
    fireEvent.click(screen.getByRole('radio', { name: '口令认证（随主机加密保存）' }))
    fireEvent.change(screen.getByLabelText('登录口令'), { target: { value: 's3cret' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => {
      expect(onSave).toHaveBeenCalledTimes(1)
    })
    const input = onSave.mock.calls[0][0] as BookmarkFormInput
    expect(input.name).toBe('web-01')
    expect(input.host).toBe('10.0.0.8')
    expect(input.port).toBe(2222)
    expect(input.username).toBe('ops')
    expect(input.auth).toEqual({ type: 'password', secret: 's3cret' })

    // 端口越界：清空重填为 0 → 校验拦截，不再触发 onSave。
    fireEvent.change(screen.getByLabelText('端口'), { target: { value: '0' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(await screen.findByText('端口须为 1-65535')).toBeTruthy()
    expect(onSave).toHaveBeenCalledTimes(1)
  })

  it('编辑模式：既有书签字段回填，认证方式显示已有凭证选项', () => {
    const bookmark = {
      id: 'b1',
      name: 'db-01',
      group_id: 'g1',
      host: '10.0.0.9',
      port: 22,
      username: 'root',
      credential_id: 'c1',
      color: null,
      favorite: false,
      last_connected_at: null,
    }
    render(<ConnectionForm bookmark={bookmark} groups={GROUPS} credentials={CREDENTIALS} onSave={vi.fn()} onCancel={() => {}} />)

    expect((screen.getByLabelText('名称') as HTMLInputElement).value).toBe('db-01')
    expect((screen.getByLabelText('主机') as HTMLInputElement).value).toBe('10.0.0.9')
    expect((screen.getByLabelText('用户名') as HTMLInputElement).value).toBe('root')
    // 已有凭证选项存在且默认选中（credential_id 命中）。
    expect(screen.getByRole('radio', { name: '选择已有凭证' })).toBeTruthy()
    expect((screen.getByLabelText('选择已有凭证') as HTMLInputElement).checked).toBe(true)
  })

  it('全部文案走 i18n：不渲染原始 key', () => {
    render(<ConnectionForm bookmark={null} groups={GROUPS} credentials={[]} onSave={vi.fn()} onCancel={() => {}} />)
    expect(document.body.textContent).not.toContain('form.')
  })
})

describe('CredentialForm 凭证表单', () => {
  it('类型切换：口令渲染密码输入（type=password，秘密不回显），密钥渲染私钥域', () => {
    render(<CredentialForm onSave={vi.fn()} onCancel={() => {}} />)

    const secret = screen.getByLabelText('口令')
    expect(secret.getAttribute('type')).toBe('password')

    fireEvent.click(screen.getByRole('radio', { name: '密钥认证' }))
    expect(screen.getByLabelText('私钥（OpenSSH PEM）')).toBeTruthy()
    expect(screen.getByLabelText('密钥口令（可选）')).toBeTruthy()
    expect(screen.queryByLabelText('口令')).toBeNull()
  })

  it('空秘密提交被拦截；填写后 onSave 收到 { Password: { secret } } 载荷', async () => {
    const onSave = vi.fn()
    render(<CredentialForm onSave={onSave} onCancel={() => {}} />)

    fireEvent.change(screen.getByLabelText('凭证名称'), { target: { value: '备份机口令' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(await screen.findByText('口令必填')).toBeTruthy()
    expect(onSave).not.toHaveBeenCalled()

    fireEvent.change(screen.getByLabelText('口令'), { target: { value: 'p@ss' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => {
      expect(onSave).toHaveBeenCalledTimes(1)
    })
    const input = onSave.mock.calls[0][0] as CredentialFormInput
    expect(input.name).toBe('备份机口令')
    expect(input.kind).toEqual({ Password: { secret: 'p@ss' } })
  })

  it('密钥类型：填写 PEM 后 onSave 收到 { Key: { pem, passphrase } } 载荷', async () => {
    const onSave = vi.fn()
    render(<CredentialForm onSave={onSave} onCancel={() => {}} />)

    fireEvent.change(screen.getByLabelText('凭证名称'), { target: { value: '跳板密钥' } })
    fireEvent.click(screen.getByRole('radio', { name: '密钥认证' }))
    fireEvent.change(screen.getByLabelText('私钥（OpenSSH PEM）'), {
      target: { value: '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----' },
    })
    fireEvent.change(screen.getByLabelText('密钥口令（可选）'), { target: { value: 'keypass' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => {
      expect(onSave).toHaveBeenCalledTimes(1)
    })
    const input = onSave.mock.calls[0][0] as CredentialFormInput
    expect(input.kind).toEqual({ Key: { pem: expect.stringContaining('OPENSSH PRIVATE KEY'), passphrase: 'keypass' } })
  })

  it('全部文案走 i18n：不渲染原始 key', () => {
    render(<CredentialForm onSave={vi.fn()} onCancel={() => {}} />)
    expect(document.body.textContent).not.toContain('credentials.')
  })
})

describe('Round 4 测试连接（表单内联结果）', () => {
  it('点击测试连接：connection_test 收到表单当前输入（口令材料）；成功显示"已接通 · N.Ns"', async () => {
    invokeMock.mockResolvedValueOnce({
      ok: true,
      elapsed_ms: 1234,
      error: null,
      hostKey: { state: 'matched', stored: 'SHA256:recorded' },
    })
    render(<ConnectionForm bookmark={null} groups={GROUPS} credentials={[]} onSave={vi.fn()} onCancel={() => {}} />)

    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'web-01' } })
    fireEvent.change(screen.getByLabelText('主机'), { target: { value: '10.0.0.8' } })
    fireEvent.change(screen.getByLabelText('端口'), { target: { value: '2222' } })
    fireEvent.change(screen.getByLabelText('用户名'), { target: { value: 'ops' } })
    fireEvent.click(screen.getByRole('radio', { name: '口令认证（随主机加密保存）' }))
    fireEvent.change(screen.getByLabelText('登录口令'), { target: { value: 's3cret' } })

    fireEvent.click(screen.getByRole('button', { name: '测试连接' }))
    expect(await screen.findByText('已接通 · 1.2s')).toBeTruthy()
    expect(invokeMock).toHaveBeenCalledWith('connection_test', {
      host: '10.0.0.8',
      port: 2222,
      username: 'ops',
      auth: { type: 'password', secret: 's3cret' },
    })
  })

  it('失败路径：显示"测试失败：+ 后端原因"；测试中按钮禁用', async () => {
    let resolveLater: (v: unknown) => void = () => {}
    invokeMock.mockReturnValueOnce(new Promise((resolve) => { resolveLater = resolve }))
    render(<ConnectionForm bookmark={null} groups={GROUPS} credentials={[]} onSave={vi.fn()} onCancel={() => {}} />)

    fireEvent.click(screen.getByRole('button', { name: '测试连接' }))
    // 测试中：按钮禁用 + "测试中…"。
    expect((screen.getByRole('button', { name: '测试中…' }) as HTMLButtonElement).disabled).toBe(true)

    resolveLater({ ok: false, elapsed_ms: 999, error: 'ssh connect failed: dial failed' })
    expect(await screen.findByText((_, el) => el?.className === 'test-result fail')).toBeTruthy()
    expect(screen.getByText((_, el) => el?.className === 'test-result fail')!.textContent).toContain('dial failed')
  })

  it('未记录指纹：成功行追加"主机指纹未记录（接通时将确认）"', async () => {
    invokeMock.mockResolvedValueOnce({
      ok: true,
      elapsed_ms: 800,
      error: null,
      hostKey: { state: 'unrecorded' },
    })
    render(<ConnectionForm bookmark={null} groups={GROUPS} credentials={[]} onSave={vi.fn()} onCancel={() => {}} />)
    fireEvent.click(screen.getByRole('radio', { name: '口令认证（随主机加密保存）' }))
    fireEvent.change(screen.getByLabelText('登录口令'), { target: { value: 's3cret' } })
    fireEvent.click(screen.getByRole('button', { name: '测试连接' }))

    expect(
      await screen.findByText('已接通 · 0.8s · 主机指纹未记录（接通时将确认）'),
    ).toBeTruthy()
  })

  it('指纹变更：保留原错误并追加旧/新指纹与"接通时将要求确认"', async () => {
    invokeMock.mockResolvedValueOnce({
      ok: false,
      elapsed_ms: 600,
      error: 'ssh error: ssh host key fingerprint changed',
      hostKey: { state: 'changed', stored: 'SHA256:old', presented: 'SHA256:new' },
    })
    render(<ConnectionForm bookmark={null} groups={GROUPS} credentials={[]} onSave={vi.fn()} onCancel={() => {}} />)
    fireEvent.click(screen.getByRole('radio', { name: '口令认证（随主机加密保存）' }))
    fireEvent.change(screen.getByLabelText('登录口令'), { target: { value: 's3cret' } })
    fireEvent.click(screen.getByRole('button', { name: '测试连接' }))

    const row = await screen.findByText((_, el) => el?.className === 'test-result fail')
    expect(row.textContent).toContain('ssh host key fingerprint changed')
    expect(row.textContent).toContain(
      '主机指纹已变更（已记录 SHA256:old / 当前 SHA256:new）；接通时将要求确认',
    )
  })

  it('无凭证探测：成功行显示"可达 · 未认证（已完成 SSH 握手）"', async () => {
    invokeMock.mockResolvedValueOnce({
      ok: true,
      elapsed_ms: 400,
      error: null,
      hostKey: { state: 'unrecorded' },
    })
    render(<ConnectionForm bookmark={null} groups={GROUPS} credentials={[]} onSave={vi.fn()} onCancel={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: '测试连接' }))

    expect(await screen.findByText('可达 · 未认证（已完成 SSH 握手）')).toBeTruthy()
  })

  it('已有凭证模式：auth 载荷为 { type: "credential", id }（秘密不出后端）', async () => {
    invokeMock.mockResolvedValueOnce({ ok: true, elapsed_ms: 500, error: null })
    const CREDENTIALS = [{ id: 'c1', name: '跳板机口令', kind: 'password' as const }]
    render(<ConnectionForm bookmark={null} groups={GROUPS} credentials={CREDENTIALS} onSave={vi.fn()} onCancel={() => {}} />)

    // 新建表单默认"不使用凭证"：切到已有凭证后再测试（载荷带凭证 id）。
    fireEvent.click(screen.getByRole('radio', { name: '选择已有凭证' }))
    fireEvent.click(screen.getByRole('button', { name: '测试连接' }))
    await screen.findByText('已接通 · 0.5s')
    expect(invokeMock).toHaveBeenCalledWith('connection_test', expect.objectContaining({
      auth: { type: 'credential', id: 'c1' },
    }))
  })

  it('编辑主机：凭证测试载荷携带当前编辑书签 bookmarkId', async () => {
    invokeMock.mockResolvedValueOnce({ ok: true, elapsed_ms: 500, error: null })
    const bookmark: Bookmark = {
      id: 'b1',
      name: 'db-01',
      group_id: null,
      host: '10.0.0.9',
      port: 22,
      username: 'root',
      credential_id: 'owned-1',
      color: null,
      favorite: false,
      last_connected_at: null,
    }
    render(
      <ConnectionForm
        bookmark={bookmark}
        groups={GROUPS}
        credentials={[
          {
            id: 'owned-1',
            name: 'db-01',
            kind: 'password',
            scope: 'host',
            owner_bookmark_id: 'b1',
          },
        ]}
        onSave={vi.fn()}
        onCancel={() => {}}
      />,
    )

    // 留空口令即“保留既有绑定”：测试按当前书签使用 host-owned 凭证。
    fireEvent.click(screen.getByRole('button', { name: '测试连接' }))
    await screen.findByText('已接通 · 0.5s')
    expect(invokeMock).toHaveBeenCalledWith('connection_test', expect.objectContaining({
      auth: { type: 'credential', id: 'owned-1', bookmarkId: 'b1' },
    }))
  })

  it('跨 owner 的 host-owned 凭证按悬空回退：测试连接使用 none，不携带凭证 id', async () => {
    invokeMock.mockResolvedValueOnce({ ok: true, elapsed_ms: 400, error: null })
    const bookmark: Bookmark = {
      id: 'b1',
      name: 'db-01',
      group_id: null,
      host: '10.0.0.9',
      port: 22,
      username: 'root',
      credential_id: 'owned-2',
      color: null,
      favorite: false,
      last_connected_at: null,
    }
    render(
      <ConnectionForm
        bookmark={bookmark}
        groups={GROUPS}
        credentials={[
          {
            id: 'owned-2',
            name: 'other-host',
            kind: 'password',
            scope: 'host',
            owner_bookmark_id: 'b2',
          },
        ]}
        onSave={vi.fn()}
        onCancel={() => {}}
      />,
    )

    expect(screen.getByText('原凭证已删除，请重新配置')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '测试连接' }))
    await screen.findByText('可达 · 未认证（已完成 SSH 握手）')
    expect(invokeMock).toHaveBeenCalledWith('connection_test', expect.objectContaining({
      auth: { type: 'none' },
    }))
  })
})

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

/** 编辑 host-owned 凭证的主机与 summary（名称不作为表单输入显示）。 */
const HOST_BOOKMARK: Bookmark = { ...BOUND_BOOKMARK, credential_id: 'owned-1' }
const HOST_CREDENTIALS = [
  {
    id: 'owned-1',
    name: 'db-01',
    kind: 'password' as const,
    scope: 'host' as const,
    owner_bookmark_id: 'b1',
    binding_state: 'confirmed' as const,
    bound_target: { host: '10.0.0.9', port: 22, username: 'root' },
  },
]

/** 新建表单必填字段（名称/主机/用户名）一次性填写。 */
function fillBookmarkBasics(name = 'web-01'): void {
  fireEvent.change(screen.getByLabelText('名称'), { target: { value: name } })
  fireEvent.change(screen.getByLabelText('主机'), { target: { value: '10.0.0.8' } })
  fireEvent.change(screen.getByLabelText('用户名'), { target: { value: 'ops' } })
}

describe('S1 连接表单显式保存（凭证库为唯一真相）', () => {
  it('新建口令认证：认证区四选、无凭证名称输入，保存载荷为新建 host-owned（target 为空）', async () => {
    const onSave = vi.fn()
    render(
      <ConnectionForm
        bookmark={null}
        groups={GROUPS}
        credentials={CREDENTIALS}
        credentialUsage={{ c1: 1 }}
        onSave={onSave}
        onCancel={() => {}}
      />,
    )

    // 凭证库非空：四选齐全（暂不配置 / 选择已有 / 口令 / 密钥）。
    expect(screen.getByRole('radio', { name: '暂不配置凭证' })).toBeTruthy()
    expect(screen.getByRole('radio', { name: '选择已有凭证' })).toBeTruthy()
    expect(screen.getByRole('radio', { name: '口令认证（随主机加密保存）' })).toBeTruthy()
    expect(screen.getByRole('radio', { name: '密钥认证（随主机加密保存）' })).toBeTruthy()

    fillBookmarkBasics('web-01')
    fireEvent.click(screen.getByRole('radio', { name: '口令认证（随主机加密保存）' }))

    // H2b：不再要求凭证名称；host-owned 名称由保存层按主机名自动生成。
    expect(screen.queryByLabelText('凭证名称')).toBeNull()
    expect(screen.getByText('保存到本机加密凭证库，随该主机管理；界面不回显')).toBeTruthy()

    fireEvent.change(screen.getByLabelText('登录口令'), { target: { value: 's3cret' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1))
    const input = onSave.mock.calls[0][0] as BookmarkFormInput
    expect(input.auth).toEqual({ type: 'password', secret: 's3cret' })
    expect(input.targetCredentialId).toBeNull()
    expect('credentialName' in input).toBe(false)
  })

  it('编辑 host-owned：显示随主机保存 · 口令认证；留空更新同一 credential_id', async () => {
    const onSave = vi.fn()
    render(
      <ConnectionForm
        bookmark={HOST_BOOKMARK}
        groups={GROUPS}
        credentials={HOST_CREDENTIALS}
        credentialUsage={{ 'owned-1': 1 }}
        onSave={onSave}
        onCancel={() => {}}
      />,
    )

    expect(screen.getByText('随主机保存 · 口令认证')).toBeTruthy()
    expect((screen.getByRole('radio', { name: '口令认证（随主机加密保存）' }) as HTMLInputElement).checked).toBe(true)
    expect((screen.getByLabelText('登录口令') as HTMLInputElement).placeholder).toBe('留空则保留')

    // 秘密留空：保留既有口令，目标仍是同一 host-owned 凭证。
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1))
    const input = onSave.mock.calls[0][0] as BookmarkFormInput
    expect(input.auth).toEqual({ type: 'password', secret: '' })
    expect(input.targetCredentialId).toBe('owned-1')
    expect('credentialName' in input).toBe(false)
  })

  it('编辑 host-owned：更新新材料仍指向同一 id，不新增', async () => {
    const onSave = vi.fn()
    render(
      <ConnectionForm
        bookmark={HOST_BOOKMARK}
        groups={GROUPS}
        credentials={HOST_CREDENTIALS}
        credentialUsage={{ 'owned-1': 1 }}
        onSave={onSave}
        onCancel={() => {}}
      />,
    )

    fireEvent.change(screen.getByLabelText('登录口令'), { target: { value: 'rotated' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1))
    const input = onSave.mock.calls[0][0] as BookmarkFormInput
    expect(input.auth).toEqual({ type: 'password', secret: 'rotated' })
    expect(input.targetCredentialId).toBe('owned-1')
  })

  it('编辑 host-owned 类型切换：必须新材料，保存仍更新同一 id', async () => {
    const onSave = vi.fn()
    render(
      <ConnectionForm
        bookmark={HOST_BOOKMARK}
        groups={GROUPS}
        credentials={HOST_CREDENTIALS}
        credentialUsage={{ 'owned-1': 1 }}
        onSave={onSave}
        onCancel={() => {}}
      />,
    )
    fireEvent.click(screen.getByRole('radio', { name: '密钥认证（随主机加密保存）' }))
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    expect(await screen.findByText('私钥必填')).toBeTruthy()
    expect(onSave).not.toHaveBeenCalled()

    fireEvent.change(screen.getByLabelText('私钥（OpenSSH PEM）'), {
      target: { value: '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----' },
    })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1))
    const input = onSave.mock.calls[0][0] as BookmarkFormInput
    expect(input.auth).toEqual({ type: 'key', pem: expect.stringContaining('OPENSSH PRIVATE KEY') })
    expect(input.targetCredentialId).toBe('owned-1')
    expect(input.clearKeyPassphrase).toBeUndefined()
  })

  it('编辑 host-owned 密钥：已设置口令可清除，保存仍更新同一 id', async () => {
    const onSave = vi.fn()
    render(
      <ConnectionForm
        bookmark={HOST_BOOKMARK}
        groups={GROUPS}
        credentials={[
          {
            id: 'owned-1',
            name: 'db-01',
            kind: 'key',
            has_passphrase: true,
            scope: 'host',
            owner_bookmark_id: 'b1',
            binding_state: 'confirmed',
            bound_target: { host: '10.0.0.9', port: 22, username: 'root' },
          },
        ]}
        credentialUsage={{ 'owned-1': 1 }}
        onSave={onSave}
        onCancel={() => {}}
      />,
    )

    expect(screen.getByText('随主机保存 · 密钥认证')).toBeTruthy()
    expect(screen.getByText('密钥口令已设置，不回显')).toBeTruthy()
    fireEvent.click(screen.getByLabelText('清除密钥口令'))
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1))
    const input = onSave.mock.calls[0][0] as BookmarkFormInput
    expect(input.auth).toEqual({ type: 'key', pem: '' })
    expect(input.clearKeyPassphrase).toBe(true)
    expect(input.targetCredentialId).toBe('owned-1')
  })

  it('保存防重入：新书签 id 打开表单时生成一次；保存中禁用按钮且只提交一次', async () => {
    const randomUUID = vi.fn(() => 'bookmark-open-id')
    vi.stubGlobal('crypto', { ...globalThis.crypto, randomUUID })
    let resolveSave: () => void = () => {}
    const onSave = vi.fn(
      async (_input: BookmarkFormInput): Promise<void> =>
        new Promise<void>((resolve) => {
          resolveSave = resolve
        }),
    )
    render(
      <ConnectionForm
        bookmark={null}
        groups={GROUPS}
        credentials={[]}
        onSave={onSave}
        onCancel={() => {}}
      />,
    )
    fillBookmarkBasics('web-01')
    fireEvent.click(screen.getByRole('radio', { name: '口令认证（随主机加密保存）' }))
    fireEvent.change(screen.getByLabelText('登录口令'), { target: { value: 's3cret' } })

    expect(randomUUID).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    const saving = await screen.findByRole('button', { name: '保存中…' })
    expect((saving as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: '测试连接' }) as HTMLButtonElement).disabled).toBe(true)

    fireEvent.click(saving)
    expect(onSave).toHaveBeenCalledTimes(1)
    expect(onSave.mock.calls[0]![0]!.id).toBe('bookmark-open-id')

    resolveSave()
    await waitFor(() => {
      expect((screen.getByRole('button', { name: '保存' }) as HTMLButtonElement).disabled).toBe(false)
    })
  })

  it('共享凭证（N>1）：默认改口令为新建 host-owned 并仅绑定本主机，不按共享 id 更新', async () => {
    const onSave = vi.fn()
    render(
      <ConnectionForm
        bookmark={BOUND_BOOKMARK}
        groups={GROUPS}
        credentials={CREDENTIALS}
        credentialUsage={{ c1: 2 }}
        onSave={onSave}
        onCancel={() => {}}
      />,
    )

    expect(screen.getByText('共享凭证 · 跳板机口令 · 口令认证 · 2 台主机')).toBeTruthy()
    expect(
      screen.getByText('输入口令或密钥将新建随主机保存的凭证并仅绑定本主机，共享凭证不受影响'),
    ).toBeTruthy()
    expect(screen.queryByRole('button', { name: '更新随主机保存的材料' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '改为随主机保存' }))

    expect(screen.queryByLabelText('凭证名称')).toBeNull()
    fireEvent.change(screen.getByLabelText('登录口令'), { target: { value: 'only-this-host' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    // 默认路径不弹共享危险确认：只新建 host-owned（target=null）。
    expect(screen.queryByRole('alertdialog')).toBeNull()
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1))
    const input = onSave.mock.calls[0][0] as BookmarkFormInput
    expect(input.auth).toEqual({ type: 'password', secret: 'only-this-host' })
    expect(input.targetCredentialId).toBeNull()
    expect('credentialName' in input).toBe(false)
  })

  it('共享凭证：显式“更新共享凭证”经危险确认后才回传共享 id', async () => {
    const onSave = vi.fn()
    render(
      <ConnectionForm
        bookmark={BOUND_BOOKMARK}
        groups={GROUPS}
        credentials={CREDENTIALS}
        credentialUsage={{ c1: 2 }}
        onSave={onSave}
        onCancel={() => {}}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '更新共享凭证' }))
    expect(screen.getByText('正在更新共享凭证：该凭证同时被 2 台主机使用，修改材料会影响全部主机')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('登录口令'), { target: { value: 'shared-new' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('该凭证同时被 2 台主机使用')
    expect(onSave).not.toHaveBeenCalled()

    fireEvent.click(within(dialog).getByRole('button', { name: '更新共享凭证（影响 2 台主机）' }))
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1))
    const input = onSave.mock.calls[0][0] as BookmarkFormInput
    expect(input.auth).toEqual({ type: 'password', secret: 'shared-new' })
    expect(input.targetCredentialId).toBe('c1')
  })

  it('选择已有凭证：下拉只列共享凭证，host-owned 不出现在选项中', () => {
    const onSave = vi.fn()
    render(
      <ConnectionForm
        bookmark={null}
        groups={GROUPS}
        credentials={[
          ...CREDENTIALS,
          {
            id: 'owned-1',
            name: 'db-01',
            kind: 'password',
            scope: 'host',
            owner_bookmark_id: 'b1',
          },
        ]}
        credentialUsage={{ c1: 1, 'owned-1': 1 }}
        onSave={onSave}
        onCancel={() => {}}
      />,
    )

    fireEvent.click(screen.getByRole('radio', { name: '选择已有凭证' }))
    const options = within(screen.getByLabelText('选择凭证')).getAllByRole('option')
    expect(options).toHaveLength(1)
    expect(options[0]!.textContent).toContain('跳板机口令')
    expect(screen.getByText('仅显示共享凭证；随主机保存的凭证在编辑主机中管理')).toBeTruthy()
  })

  it('只有 host-owned 凭证时不出现“选择已有凭证”选项', () => {
    render(
      <ConnectionForm
        bookmark={null}
        groups={GROUPS}
        credentials={HOST_CREDENTIALS}
        credentialUsage={{ 'owned-1': 1 }}
        onSave={vi.fn()}
        onCancel={() => {}}
      />,
    )
    expect(screen.queryByRole('radio', { name: '选择已有凭证' })).toBeNull()
  })

  it('悬空 credential_id：默认暂不配置、提示原凭证已删除，保存解绑', async () => {
    const onSave = vi.fn()
    const danglingBookmark: Bookmark = { ...BOUND_BOOKMARK, credential_id: 'deleted-cred' }
    render(
      <ConnectionForm
        bookmark={danglingBookmark}
        groups={GROUPS}
        credentials={[]}
        credentialUsage={{}}
        onSave={onSave}
        onCancel={() => {}}
      />,
    )

    expect((screen.getByRole('radio', { name: '暂不配置凭证' }) as HTMLInputElement).checked).toBe(true)
    expect(screen.getByText('原凭证已删除，请重新配置')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1))
    const input = onSave.mock.calls[0][0] as BookmarkFormInput
    expect(input.auth).toEqual({ type: 'none' })
    expect(input.targetCredentialId).toBeUndefined()
  })

  it('悬空且凭证库非空：仍默认暂不配置（不得把旧 id 或首个凭证当绑定提交）', async () => {
    const onSave = vi.fn()
    const danglingBookmark: Bookmark = { ...BOUND_BOOKMARK, credential_id: 'deleted-cred' }
    render(
      <ConnectionForm
        bookmark={danglingBookmark}
        groups={GROUPS}
        credentials={CREDENTIALS}
        credentialUsage={{ c1: 1 }}
        onSave={onSave}
        onCancel={() => {}}
      />,
    )

    // 凭证库非空时"选择已有凭证"选项出现，但默认仍是暂不配置；
    // 错误态开启即可见（不按旧 id 保存）。
    expect(screen.getByRole('radio', { name: '选择已有凭证' })).toBeTruthy()
    expect((screen.getByRole('radio', { name: '暂不配置凭证' }) as HTMLInputElement).checked).toBe(true)
    expect(screen.getByText('原凭证已删除，请重新配置')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1))
    const input = onSave.mock.calls[0][0] as BookmarkFormInput
    expect(input.auth).toEqual({ type: 'none' })
    expect(input.targetCredentialId).toBeUndefined()
    expect(input.id).toBe('b1')
  })

  it('运行期凭证被删：existing 选择重新校验，禁止按旧 id 提交（onSave 不调用）', () => {
    const onSave = vi.fn()
    const view = render(
      <ConnectionForm
        bookmark={BOUND_BOOKMARK}
        groups={GROUPS}
        credentials={CREDENTIALS}
        credentialUsage={{ c1: 1 }}
        onSave={onSave}
        onCancel={() => {}}
      />,
    )
    expect((screen.getByRole('radio', { name: '选择已有凭证' }) as HTMLInputElement).checked).toBe(true)

    // 表单打开期间凭证被删除（刷新后 credentials 不再含 c1）：组件仍停留在
    // existing 模式并保留旧 credentialId。
    view.rerender(
      <ConnectionForm
        bookmark={BOUND_BOOKMARK}
        groups={GROUPS}
        credentials={[]}
        credentialUsage={{}}
        onSave={onSave}
        onCancel={() => {}}
      />,
    )
    expect(screen.getByText('原凭证已删除，请重新配置')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(onSave).not.toHaveBeenCalled()
  })

  it('保存失败：表单内错误行可见且覆盖层不关闭（onSave reject）', async () => {
    const onSave = vi.fn(() => Promise.reject(new Error('vault write failed')))
    render(
      <ConnectionForm
        bookmark={null}
        groups={GROUPS}
        credentials={[]}
        onSave={onSave}
        onCancel={() => {}}
      />,
    )
    fillBookmarkBasics('web-01')
    fireEvent.click(screen.getByRole('radio', { name: '口令认证（随主机加密保存）' }))
    fireEvent.change(screen.getByLabelText('登录口令'), { target: { value: 's3cret' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    expect(await screen.findByText('保存未完成：vault write failed')).toBeTruthy()
    expect(screen.getByRole('form')).toBeTruthy()
    // 失败后保存按钮恢复可用（允许修正后重试）。
    expect((screen.getByRole('button', { name: '保存' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('编辑 host-owned 密钥：留空 PEM 仅改口令时禁用测试连接并提示（材料口径一致）', () => {
    render(
      <ConnectionForm
        bookmark={HOST_BOOKMARK}
        groups={GROUPS}
        credentials={[
          { ...HOST_CREDENTIALS[0]!, kind: 'key' as const, has_passphrase: true },
        ]}
        onSave={vi.fn()}
        onCancel={() => {}}
      />,
    )
    const testButton = screen.getByRole('button', { name: '测试连接' }) as HTMLButtonElement
    // 留空 PEM 且不改口令：测试使用现有绑定，与保存材料一致。
    expect(testButton.disabled).toBe(false)

    fireEvent.change(screen.getByLabelText('密钥口令（可选）'), {
      target: { value: 'new-pass' },
    })
    expect(
      screen.getByText(
        '当前材料将保留原私钥或仅修改口令，无法单独测试；请先保存，或清空新口令后使用现有绑定测试',
      ),
    ).toBeTruthy()
    expect((screen.getByRole('button', { name: '测试连接' }) as HTMLButtonElement).disabled).toBe(
      true,
    )
    fireEvent.click(screen.getByRole('button', { name: '测试连接' }))
    expect(invokeMock).not.toHaveBeenCalled()
  })
})

describe('书签保存流程（persistBookmark：host-owned 创建/更新/清理/回滚）', () => {
  const NEW_INPUT: BookmarkFormInput = {
    id: 'b-new',
    name: 'web-01',
    host: '10.0.0.8',
    port: 22,
    username: 'ops',
    groupId: null,
    auth: { type: 'password', secret: 's3cret' },
    targetCredentialId: null,
  }

  const HOST_SUMMARY = {
    id: 'owned-1',
    name: 'db-01',
    kind: 'password' as const,
    scope: 'host' as const,
    owner_bookmark_id: 'b1',
    binding_state: 'confirmed' as const,
    bound_target: { host: '10.0.0.9', port: 22, username: 'root' },
  }

  type BookmarkSaveMockDeps = Parameters<typeof persistBookmark>[1] & {
    addCredential: ReturnType<typeof vi.fn>
    updateCredential: ReturnType<typeof vi.fn>
    upsertBookmark: ReturnType<typeof vi.fn>
    deleteCredential: ReturnType<typeof vi.fn>
    deleteOwnedCredentialForBookmark: ReturnType<typeof vi.fn>
  }

  function baseDeps(
    overrides: Partial<Parameters<typeof persistBookmark>[1]> = {},
  ): BookmarkSaveMockDeps {
    const deps = {
      bookmarks: [] as Bookmark[],
      credentials: [] as {
        id: string
        name: string
        kind: 'password' | 'key'
        scope?: 'shared' | 'host'
        owner_bookmark_id?: string | null
      }[],
      addCredential: vi.fn(async () => 'new-cred'),
      updateCredential: vi.fn(async (_input: CredentialUpdateInput) => {}),
      upsertBookmark: vi.fn(async () => {}),
      deleteCredential: vi.fn(async () => {}),
      deleteOwnedCredentialForBookmark: vi.fn(async () => false),
      rollbackCleanupFailedMessage: (reason: string) =>
        `主机保存失败，本次新建的随主机凭证也未能清理：${reason}`,
      orphanCleanupFailedMessage: (reason: string) =>
        `本机存在上次保存遗留的随主机凭证，清理失败：${reason}`,
      ownerConflictMessage: () => '本机的随主机凭证绑定仍被占用，无法新建',
      cleanupFailedMessage: (reason: string) => `旧的本机凭证清理失败：${reason}`,
      ...overrides,
    }
    return deps as BookmarkSaveMockDeps
  }

  it('新建口令：创建一条 host-owned 凭证（owner=书签 id、名称自动取主机名），upsert 绑定该 id', async () => {
    const deps = baseDeps()
    await persistBookmark(NEW_INPUT, deps)

    expect(deps.addCredential).toHaveBeenCalledTimes(1)
    expect(deps.addCredential).toHaveBeenCalledWith({
      name: 'web-01',
      kind: { Password: { secret: 's3cret' } },
      owner_bookmark_id: 'b-new',
      target: { host: '10.0.0.8', port: 22, username: 'ops' },
    })
    expect(deps.updateCredential).not.toHaveBeenCalled()
    expect(deps.upsertBookmark).toHaveBeenCalledWith(expect.objectContaining({
      id: 'b-new',
      credential_id: 'new-cred',
    }))
    expect(deps.deleteCredential).not.toHaveBeenCalled()
    expect(deps.deleteOwnedCredentialForBookmark).not.toHaveBeenCalled()
  })

  it('新建密钥：host-owned 名称同样自动生成，秘密不进入书签', async () => {
    const deps = baseDeps()
    await persistBookmark(
      {
        ...NEW_INPUT,
        auth: { type: 'key', pem: 'PEM-BODY', passphrase: 'keypass' },
      },
      deps,
    )

    expect(deps.addCredential).toHaveBeenCalledWith({
      name: 'web-01',
      kind: { Key: { pem: 'PEM-BODY', passphrase: 'keypass' } },
      owner_bookmark_id: 'b-new',
      target: { host: '10.0.0.8', port: 22, username: 'ops' },
    })
    const upserted = deps.upsertBookmark.mock.calls[0]![0]!
    expect(upserted.credential_id).toBe('new-cred')
    expect(JSON.stringify(upserted)).not.toContain('PEM-BODY')
  })

  it('编辑 host-owned：留空秘密保留，更新同一 id 且不新增、不清理', async () => {
    const deps = baseDeps({
      bookmarks: [HOST_BOOKMARK],
      credentials: [HOST_SUMMARY],
    })
    await persistBookmark(
      {
        id: 'b1',
        name: 'db-01',
        host: '10.0.0.9',
        port: 22,
        username: 'root',
        groupId: null,
        auth: { type: 'password', secret: '' },
        targetCredentialId: 'owned-1',
      },
      deps,
    )

    expect(deps.addCredential).not.toHaveBeenCalled()
    expect(deps.updateCredential).toHaveBeenCalledTimes(1)
    const updated = deps.updateCredential.mock.calls[0]![0]!
    expect(updated.id).toBe('owned-1')
    expect(updated.name).toBe('db-01')
    expect(updated.kind).toBeUndefined()
    expect(deps.upsertBookmark).toHaveBeenCalledWith(expect.objectContaining({
      id: 'b1',
      credential_id: 'owned-1',
    }))
    expect(deps.deleteOwnedCredentialForBookmark).not.toHaveBeenCalled()
  })

  it('编辑 host-owned 改口令/切换类型：更新同一 id 新材料，不新增', async () => {
    const deps = baseDeps({
      bookmarks: [HOST_BOOKMARK],
      credentials: [HOST_SUMMARY],
    })
    await persistBookmark(
      {
        id: 'b1',
        name: 'db-01',
        host: '10.0.0.9',
        port: 22,
        username: 'root',
        groupId: null,
        auth: { type: 'key', pem: 'NEW-PEM' },
        targetCredentialId: 'owned-1',
      },
      deps,
    )

    expect(deps.addCredential).not.toHaveBeenCalled()
    expect(deps.updateCredential.mock.calls[0]![0]!.kind).toEqual({ Key: { pem: 'NEW-PEM' } })
    expect(deps.upsertBookmark).toHaveBeenCalledWith(expect.objectContaining({ credential_id: 'owned-1' }))
  })

  it('编辑 host-owned 密钥：仅空白 PEM 视为留空保留，不覆盖原私钥', async () => {
    const deps = baseDeps({
      bookmarks: [HOST_BOOKMARK],
      credentials: [{ ...HOST_SUMMARY, kind: 'key' }],
    })
    await persistBookmark(
      {
        id: 'b1',
        name: 'db-01',
        host: '10.0.0.9',
        port: 22,
        username: 'root',
        groupId: null,
        auth: { type: 'key', pem: '   \n\t ' },
        targetCredentialId: 'owned-1',
      },
      deps,
    )

    expect(deps.addCredential).not.toHaveBeenCalled()
    expect(deps.updateCredential.mock.calls[0]![0]!.kind).toBeUndefined()
  })

  it('共享凭证改口令：新建 host-owned 并绑定本机，不修改共享凭证', async () => {
    const deps = baseDeps({
      bookmarks: [BOUND_BOOKMARK],
      credentials: [{ id: 'c1', name: '跳板机口令', kind: 'password' }],
    })
    await persistBookmark(
      {
        id: 'b1',
        name: 'db-01',
        host: '10.0.0.9',
        port: 22,
        username: 'root',
        groupId: null,
        auth: { type: 'password', secret: 'only-this-host' },
        targetCredentialId: null,
      },
      deps,
    )

    expect(deps.updateCredential).not.toHaveBeenCalled()
    expect(deps.addCredential).toHaveBeenCalledWith({
      name: 'db-01',
      kind: { Password: { secret: 'only-this-host' } },
      owner_bookmark_id: 'b1',
      target: { host: '10.0.0.9', port: 22, username: 'root' },
    })
    expect(deps.upsertBookmark).toHaveBeenCalledWith(expect.objectContaining({
      id: 'b1',
      credential_id: 'new-cred',
    }))
    // 旧绑定是共享凭证：不触发 host-owned 清理。
    expect(deps.deleteOwnedCredentialForBookmark).not.toHaveBeenCalled()
  })

  it('显式更新共享凭证：按共享 id 更新材料，不新建 host-owned', async () => {
    const deps = baseDeps({
      bookmarks: [BOUND_BOOKMARK],
      credentials: [{ id: 'c1', name: '跳板机口令', kind: 'password' }],
    })
    await persistBookmark(
      {
        id: 'b1',
        name: 'db-01',
        host: '10.0.0.9',
        port: 22,
        username: 'root',
        groupId: null,
        auth: { type: 'password', secret: 'shared-new' },
        targetCredentialId: 'c1',
      },
      deps,
    )

    expect(deps.addCredential).not.toHaveBeenCalled()
    expect(deps.updateCredential.mock.calls[0]![0]).toEqual({
      id: 'c1',
      name: '跳板机口令',
      kind: { Password: { secret: 'shared-new' } },
      clearKeyPassphrase: false,
    })
    expect(deps.upsertBookmark).toHaveBeenCalledWith(expect.objectContaining({ credential_id: 'c1' }))
    expect(deps.deleteOwnedCredentialForBookmark).not.toHaveBeenCalled()
  })

  it('host-owned 切换为共享/暂不配置：upsert 成功后清理旧 owned 凭证', async () => {
    const deps = baseDeps({
      bookmarks: [HOST_BOOKMARK],
      credentials: [
        HOST_SUMMARY,
        { id: 'c1', name: '跳板机口令', kind: 'password' },
      ],
      deleteOwnedCredentialForBookmark: vi.fn(async () => true),
    })
    await persistBookmark(
      {
        id: 'b1',
        name: 'db-01',
        host: '10.0.0.9',
        port: 22,
        username: 'root',
        groupId: null,
        auth: { type: 'existing', credentialId: 'c1' },
      },
      deps,
    )

    expect(deps.upsertBookmark).toHaveBeenCalledWith(expect.objectContaining({ credential_id: 'c1' }))
    expect(deps.deleteOwnedCredentialForBookmark).toHaveBeenCalledWith('b1')

    const noneDeps = baseDeps({
      bookmarks: [HOST_BOOKMARK],
      credentials: [HOST_SUMMARY],
      deleteOwnedCredentialForBookmark: vi.fn(async () => true),
    })
    await persistBookmark(
      {
        id: 'b1',
        name: 'db-01',
        host: '10.0.0.9',
        port: 22,
        username: 'root',
        groupId: null,
        auth: { type: 'none' },
      },
      noneDeps,
    )
    expect(noneDeps.upsertBookmark).toHaveBeenCalledWith(expect.objectContaining({ credential_id: null }))
    expect(noneDeps.deleteOwnedCredentialForBookmark).toHaveBeenCalledWith('b1')
  })

  it('旧绑定悬空或共享：不触发 host-owned 清理（不误删共享/未知凭证）', async () => {
    const danglingDeps = baseDeps({
      bookmarks: [{ ...BOUND_BOOKMARK, credential_id: 'deleted-cred' }],
      credentials: [],
      deleteOwnedCredentialForBookmark: vi.fn(async () => true),
    })
    await persistBookmark(
      {
        id: 'b1',
        name: 'db-01',
        host: '10.0.0.9',
        port: 22,
        username: 'root',
        groupId: null,
        auth: { type: 'none' },
      },
      danglingDeps,
    )
    expect(danglingDeps.deleteOwnedCredentialForBookmark).not.toHaveBeenCalled()

    const sharedDeps = baseDeps({
      bookmarks: [BOUND_BOOKMARK],
      credentials: [{ id: 'c1', name: '跳板机口令', kind: 'password' }],
      deleteOwnedCredentialForBookmark: vi.fn(async () => true),
    })
    await persistBookmark(
      {
        id: 'b1',
        name: 'db-01',
        host: '10.0.0.9',
        port: 22,
        username: 'root',
        groupId: null,
        auth: { type: 'none' },
      },
      sharedDeps,
    )
    expect(sharedDeps.deleteOwnedCredentialForBookmark).not.toHaveBeenCalled()
  })

  it('旧 owned 清理失败：书签已保存但上抛可重试说明（不静默）', async () => {
    const deps = baseDeps({
      bookmarks: [HOST_BOOKMARK],
      credentials: [HOST_SUMMARY],
      deleteOwnedCredentialForBookmark: vi.fn(async () => {
        throw new Error('vault write failed')
      }),
    })
    await expect(persistBookmark(
      {
        id: 'b1',
        name: 'db-01',
        host: '10.0.0.9',
        port: 22,
        username: 'root',
        groupId: null,
        auth: { type: 'none' },
      },
      deps,
    )).rejects.toBeInstanceOf(OwnedCleanupError)
    // 绑定已改为未配置；重试保存可再次尝试清理。
    expect(deps.upsertBookmark).toHaveBeenCalledWith(expect.objectContaining({ credential_id: null }))
  })

  it('清理失败后再次保存：书签已指向共享/未配置时仍按 owner 重试清理', async () => {
    const cleanup = vi
      .fn(async () => false)
      .mockRejectedValueOnce(new Error('vault write failed'))
      .mockResolvedValueOnce(true)
    const deps = baseDeps({
      bookmarks: [HOST_BOOKMARK],
      credentials: [
        HOST_SUMMARY,
        { id: 'c1', name: '跳板机口令', kind: 'password' },
      ],
      deleteOwnedCredentialForBookmark: cleanup,
    })
    const retryInput: BookmarkFormInput = {
      id: 'b1',
      name: 'db-01',
      host: '10.0.0.9',
      port: 22,
      username: 'root',
      groupId: null,
      auth: { type: 'existing', credentialId: 'c1' },
    }

    await expect(persistBookmark(retryInput, deps)).rejects.toBeInstanceOf(
      OwnedCleanupError,
    )
    expect(cleanup).toHaveBeenCalledTimes(1)

    // 模拟 App catch 中的 refresh：书签已绑定共享凭证，旧 owned summary 仍在。
    deps.bookmarks = [{ ...HOST_BOOKMARK, credential_id: 'c1' }]
    await persistBookmark(retryInput, deps)

    expect(cleanup).toHaveBeenCalledTimes(2)
    expect(cleanup).toHaveBeenNthCalledWith(1, 'b1')
    expect(cleanup).toHaveBeenNthCalledWith(2, 'b1')

    // 清理成功后继续重试：summary 不再含本机 owned，不再调用清理（幂等）。
    deps.credentials = [{ id: 'c1', name: '跳板机口令', kind: 'password' }]
    await persistBookmark(retryInput, deps)
    expect(cleanup).toHaveBeenCalledTimes(2)
  })

  it('更新材料成功但书签 upsert 失败：不回滚已更新凭证，错误上抛可重试', async () => {
    const deps = baseDeps({
      bookmarks: [HOST_BOOKMARK],
      credentials: [HOST_SUMMARY],
      upsertBookmark: vi.fn(async () => {
        throw new Error('bookmarks write failed')
      }),
    })
    await expect(persistBookmark(
      {
        id: 'b1',
        name: 'db-01',
        host: '10.0.0.9',
        port: 22,
        username: 'root',
        groupId: null,
        auth: { type: 'password', secret: 'rotated' },
        targetCredentialId: 'owned-1',
      },
      deps,
    )).rejects.toThrow('bookmarks write failed')

    // 材料轮换已持久化（重试保存安全）；不得删除既有凭证或误报回滚。
    expect(deps.updateCredential).toHaveBeenCalledTimes(1)
    expect(deps.addCredential).not.toHaveBeenCalled()
    expect(deps.deleteCredential).not.toHaveBeenCalled()
    expect(deps.deleteOwnedCredentialForBookmark).not.toHaveBeenCalled()
  })

  it('upsert 失败：删除刚建 host-owned 凭证回滚，错误继续上抛', async () => {
    const deps = baseDeps({
      upsertBookmark: vi.fn(async () => {
        throw new Error('bookmarks write failed')
      }),
    })
    await expect(persistBookmark(NEW_INPUT, deps)).rejects.toThrow('bookmarks write failed')
    expect(deps.deleteCredential).toHaveBeenCalledWith('new-cred')
    expect(deps.deleteOwnedCredentialForBookmark).not.toHaveBeenCalled()
  })

  it('回滚直接删除失败：按 owner 二次清理成功后上抛原始 upsert 错误，无可重试条', async () => {
    const deps = baseDeps({
      addCredential: vi.fn(async () => 'new-cred'),
      upsertBookmark: vi.fn(async () => {
        throw new Error('bookmarks write failed')
      }),
      deleteCredential: vi.fn(async () => {
        throw new Error('delete failed')
      }),
      deleteOwnedCredentialForBookmark: vi.fn(async () => true),
    })
    await expect(persistBookmark(NEW_INPUT, deps)).rejects.toThrow('bookmarks write failed')
    expect(deps.deleteCredential).toHaveBeenCalledWith('new-cred')
    expect(deps.deleteOwnedCredentialForBookmark).toHaveBeenCalledWith('b-new')
  })

  it('回滚两次清理都失败：抛 phase=rollback 的 OwnedCleanupError，文案含清理重试', async () => {
    const deps = baseDeps({
      addCredential: vi.fn(async () => 'new-cred'),
      upsertBookmark: vi.fn(async () => {
        throw new Error('bookmarks write failed')
      }),
      deleteCredential: vi.fn(async () => {
        throw new Error('delete failed')
      }),
      deleteOwnedCredentialForBookmark: vi.fn(async () => {
        throw new Error('vault write failed')
      }),
    })
    const error = await persistBookmark(NEW_INPUT, deps).catch((err: unknown) => err)
    expect(error).toBeInstanceOf(OwnedCleanupError)
    const cleanup = error as OwnedCleanupError
    expect(cleanup.phase).toBe('rollback')
    expect(cleanup.bookmarkId).toBe('b-new')
    expect(cleanup.message).toContain('新建的随主机凭证也未能清理')
    expect(cleanup.message).toContain('delete failed')
    expect(cleanup.message).toContain('vault write failed')
    // 原始保存失败仍作为 cause，便于日志回溯。
    expect((cleanup.cause as Error).message).toBe('bookmarks write failed')
  })

  it('新建 host-owned 前先清理本机孤儿 owned（无书签引用），再创建新凭证', async () => {
    const deps = baseDeps({
      credentials: [
        {
          id: 'orphan',
          name: 'web-01',
          kind: 'password',
          scope: 'host',
          owner_bookmark_id: 'b-new',
        },
      ],
      deleteOwnedCredentialForBookmark: vi.fn(async () => true),
    })
    await persistBookmark(NEW_INPUT, deps)
    expect(deps.deleteOwnedCredentialForBookmark).toHaveBeenCalledWith('b-new')
    expect(deps.addCredential).toHaveBeenCalledTimes(1)
    // 先清理后创建（避免 owner 冲突）。
    expect(deps.deleteOwnedCredentialForBookmark.mock.invocationCallOrder[0]!).toBeLessThan(
      deps.addCredential.mock.invocationCallOrder[0]!,
    )
  })

  it('孤儿 owned 仍被书签引用：不清理，交由 owner 冲突路径安全拒绝', async () => {
    const deps = baseDeps({
      bookmarks: [HOST_BOOKMARK],
      credentials: [HOST_SUMMARY],
      deleteOwnedCredentialForBookmark: vi.fn(async () => false),
    })
    await persistBookmark(
      {
        id: 'b1',
        name: 'db-01',
        host: '10.0.0.9',
        port: 22,
        username: 'root',
        groupId: null,
        auth: { type: 'password', secret: 'new-secret' },
        targetCredentialId: null,
      },
      deps,
    )
    expect(deps.deleteOwnedCredentialForBookmark).not.toHaveBeenCalled()
    expect(deps.addCredential).toHaveBeenCalledWith(
      expect.objectContaining({ owner_bookmark_id: 'b1' }),
    )
  })

  it('保存前孤儿清理失败：不继续创建凭证，抛 phase=blocked 的可重试错误', async () => {
    const deps = baseDeps({
      credentials: [
        {
          id: 'orphan',
          name: 'web-01',
          kind: 'password',
          scope: 'host',
          owner_bookmark_id: 'b-new',
        },
      ],
      deleteOwnedCredentialForBookmark: vi.fn(async () => {
        throw new Error('vault write failed')
      }),
    })
    const error = await persistBookmark(NEW_INPUT, deps).catch((err: unknown) => err)
    expect(error).toBeInstanceOf(OwnedCleanupError)
    const cleanup = error as OwnedCleanupError
    expect(cleanup.phase).toBe('blocked')
    expect(cleanup.bookmarkId).toBe('b-new')
    expect(cleanup.reason).toBe('vault write failed')
    expect(cleanup.message).toContain(
      '本机存在上次保存遗留的随主机凭证，清理失败：vault write failed',
    )
    expect(deps.addCredential).not.toHaveBeenCalled()
    expect(deps.upsertBookmark).not.toHaveBeenCalled()
  })

  it('owner 冲突：清理孤儿后自动重试一次并成功', async () => {
    const add = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error('host owner is already bound to another credential'))
      .mockResolvedValueOnce('new-cred')
    const deps = baseDeps({
      addCredential: add,
      deleteOwnedCredentialForBookmark: vi.fn(async () => true),
    })
    await persistBookmark(NEW_INPUT, deps)
    expect(add).toHaveBeenCalledTimes(2)
    expect(deps.deleteOwnedCredentialForBookmark).toHaveBeenCalledWith('b-new')
    expect(deps.upsertBookmark).toHaveBeenCalledWith(
      expect.objectContaining({ credential_id: 'new-cred' }),
    )
  })

  it('owner 冲突重试仍失败：抛 phase=conflict 的本地化错误，不显示后端英文', async () => {
    const deps = baseDeps({
      addCredential: vi.fn(async () => {
        throw new Error('host owner is already bound to another credential')
      }),
      deleteOwnedCredentialForBookmark: vi.fn(async () => false),
    })
    const error = await persistBookmark(NEW_INPUT, deps).catch((err: unknown) => err)
    expect(error).toBeInstanceOf(OwnedCleanupError)
    const cleanup = error as OwnedCleanupError
    expect(cleanup.phase).toBe('conflict')
    expect(cleanup.bookmarkId).toBe('b-new')
    expect(cleanup.message).toContain('本机的随主机凭证绑定仍被占用')
    expect(cleanup.message).not.toContain('host owner')
    expect(deps.addCredential).toHaveBeenCalledTimes(2)
    expect(deps.upsertBookmark).not.toHaveBeenCalled()
  })

  it('目标凭证名称取自库中既有名称，更新不改名', async () => {
    const deps = baseDeps({
      bookmarks: [BOUND_BOOKMARK],
      credentials: [{ id: 'c1', name: '原名', kind: 'password' }],
    })
    await persistBookmark(
      {
        id: 'b1',
        name: '改名后的主机',
        host: '10.0.0.9',
        port: 22,
        username: 'root',
        groupId: null,
        auth: { type: 'password', secret: 'rotated' },
        targetCredentialId: 'c1',
      },
      deps,
    )
    expect(deps.updateCredential.mock.calls[0]![0]!.name).toBe('原名')
  })
})

describe('S1 凭证表单编辑模式（预填/留空保留/清除口令/共享警告）', () => {
  it('编辑口令凭证：名称预填，秘密留空表示保留，onSave 回传 credentialId', async () => {
    const onSave = vi.fn()
    render(
      <CredentialForm
        credential={{ id: 'c1', name: '备份机口令', kind: 'password' }}
        usageCount={1}
        onSave={onSave}
        onCancel={() => {}}
      />,
    )

    expect((screen.getByLabelText('凭证名称') as HTMLInputElement).value).toBe('备份机口令')
    expect(screen.getByText('秘密已设置，不回显；留空则保留')).toBeTruthy()
    expect((screen.getByLabelText('口令') as HTMLInputElement).placeholder).toBe('留空则保留')
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1))
    const input = onSave.mock.calls[0][0] as CredentialFormInput
    expect(input.credentialId).toBe('c1')
    expect(input.name).toBe('备份机口令')
    expect(input.kind).toBeUndefined()
  })

  it('编辑密钥凭证（has_passphrase）：清除口令复选框与共享警告可见，勾选后回传清除语义', async () => {
    const onSave = vi.fn()
    render(
      <CredentialForm
        credential={{ id: 'c2', name: '部署密钥', kind: 'key', has_passphrase: true }}
        usageCount={2}
        onSave={onSave}
        onCancel={() => {}}
      />,
    )

    expect(screen.getByText('该凭证同时被 2 台主机使用，保存将影响全部主机')).toBeTruthy()
    expect(screen.getByText('密钥口令已设置，不回显')).toBeTruthy()
    fireEvent.click(screen.getByLabelText('清除密钥口令'))
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    // 共享整体更新：danger 确认（列受影响主机数，初始焦点在取消）。
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('该凭证同时被 2 台主机使用')
    expect(dialog.textContent).toContain('更新将立即影响全部主机')
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: '取消' }))
    expect(onSave).not.toHaveBeenCalled()

    fireEvent.click(within(dialog).getByRole('button', { name: '更新共享凭证（影响 2 台主机）' }))
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1))
    const input = onSave.mock.calls[0][0] as CredentialFormInput
    expect(input.credentialId).toBe('c2')
    expect(input.kind).toBeUndefined()
    expect(input.clearKeyPassphrase).toBe(true)
  })

  it('共享凭证确认取消：不调用 onSave，表单保持打开', async () => {
    const onSave = vi.fn()
    render(
      <CredentialForm
        credential={{ id: 'c1', name: '共享口令', kind: 'password' }}
        usageCount={3}
        onSave={onSave}
        onCancel={() => {}}
      />,
    )
    fireEvent.change(screen.getByLabelText('口令'), { target: { value: 'rotated' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('该凭证同时被 3 台主机使用')
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    expect(onSave).not.toHaveBeenCalled()
    expect(screen.getByRole('form')).toBeTruthy()
  })

  it('编辑时把秘密改为新材料：onSave 回传完整 kind（不新增凭证）', async () => {
    const onSave = vi.fn()
    render(
      <CredentialForm
        credential={{ id: 'c1', name: '备份机口令', kind: 'password' }}
        usageCount={1}
        onSave={onSave}
        onCancel={() => {}}
      />,
    )
    fireEvent.change(screen.getByLabelText('口令'), { target: { value: 'rotated' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1))
    const input = onSave.mock.calls[0][0] as CredentialFormInput
    expect(input.credentialId).toBe('c1')
    expect(input.kind).toEqual({ Password: { secret: 'rotated' } })
  })
})

describe('credentials_update IPC 参数映射', () => {
  it('kind 缺省映射 null，clearKeyPassphrase 原样上行', async () => {
    invokeMock.mockResolvedValue(undefined)
    await updateCredential({
      id: 'c1',
      name: '新名称',
      kind: { Password: { secret: 's3cret' } },
      clearKeyPassphrase: true,
    })
    expect(invokeMock).toHaveBeenNthCalledWith(1, 'credentials_update', {
      id: 'c1',
      name: '新名称',
      kind: { Password: { secret: 's3cret' } },
      clearKeyPassphrase: true,
    })

    await updateCredential({ id: 'c2', name: '仅改名' })
    expect(invokeMock).toHaveBeenNthCalledWith(2, 'credentials_update', {
      id: 'c2',
      name: '仅改名',
      kind: null,
      clearKeyPassphrase: false,
    })
  })
})

describe('H1 R4：initialGroupId 白名单校验', () => {
  it('哨兵/失效分组回落未分组（groupId=null）；真实分组保留', async () => {
    const onSave = vi.fn()
    const view = render(
      <ConnectionForm
        bookmark={null}
        groups={GROUPS}
        credentials={[]}
        initialGroupId="__ungrouped__"
        onSave={onSave}
        onCancel={() => {}}
      />,
    )
    const select = screen.getByLabelText('归属分组') as HTMLSelectElement
    expect(select.value).toBe('')

    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'web-01' } })
    fireEvent.change(screen.getByLabelText('主机'), { target: { value: '10.0.0.8' } })
    fireEvent.change(screen.getByLabelText('用户名'), { target: { value: 'ops' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1))
    expect(onSave.mock.calls[0][0].groupId).toBeNull()

    view.unmount()
    onSave.mockReset()
    render(
      <ConnectionForm
        bookmark={null}
        groups={GROUPS}
        credentials={[]}
        initialGroupId="g2"
        onSave={onSave}
        onCancel={() => {}}
      />,
    )
    expect((screen.getByLabelText('归属分组') as HTMLSelectElement).value).toBe('g2')
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'web-02' } })
    fireEvent.change(screen.getByLabelText('主机'), { target: { value: '10.0.0.9' } })
    fireEvent.change(screen.getByLabelText('用户名'), { target: { value: 'ops' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1))
    expect(onSave.mock.calls[0][0].groupId).toBe('g2')
  })

  it('已删除分组 id（不在 groups）同样回落 null，不把未知 UUID 上行', () => {
    render(
      <ConnectionForm
        bookmark={null}
        groups={GROUPS}
        credentials={[]}
        initialGroupId="9a7b6c5d-0000-4000-8000-000000000000"
        onSave={vi.fn()}
        onCancel={() => {}}
      />,
    )
    expect((screen.getByLabelText('归属分组') as HTMLSelectElement).value).toBe('')
  })
})
