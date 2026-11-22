//! Task 11 表单测试：ConnectionForm（书签）与 CredentialForm（凭证）。
//!
//! brief Step 1 断言：host/username 必填校验（zod）、认证方式切换（密码/密钥）
//! 渲染对应字段、全部文案走 i18n key（渲染 zh-CN 值，不出现原始 key）。
//!
//! 表单是纯展示组件：保存经 onSave 回调上抛（IPC 由 App 层处理），测试无需
//! 桩 Tauri invoke。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { invoke } from '@tauri-apps/api/core'
import ConnectionForm from '../ConnectionForm'
import CredentialForm from '../CredentialForm'
import type { BookmarkFormInput, CredentialFormInput } from '../ConnectionForm'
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

    fireEvent.click(screen.getByRole('radio', { name: '口令认证' }))
    const secret = screen.getByLabelText('登录口令')
    expect(secret).toBeTruthy()
    expect(secret.getAttribute('type')).toBe('password')
    expect(screen.queryByLabelText('私钥（OpenSSH PEM）')).toBeNull()

    fireEvent.click(screen.getByRole('radio', { name: '密钥认证' }))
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
    fireEvent.click(screen.getByRole('radio', { name: '口令认证' }))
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
    expect(screen.getByRole('radio', { name: '已有凭证' })).toBeTruthy()
    expect((screen.getByLabelText('已有凭证') as HTMLInputElement).checked).toBe(true)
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
    fireEvent.click(screen.getByRole('radio', { name: '口令认证' }))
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
    fireEvent.click(screen.getByRole('radio', { name: '口令认证' }))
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
    fireEvent.click(screen.getByRole('radio', { name: '口令认证' }))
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
    fireEvent.click(screen.getByRole('radio', { name: '已有凭证' }))
    fireEvent.click(screen.getByRole('button', { name: '测试连接' }))
    await screen.findByText('已接通 · 0.5s')
    expect(invokeMock).toHaveBeenCalledWith('connection_test', expect.objectContaining({
      auth: { type: 'credential', id: 'c1' },
    }))
  })
})
