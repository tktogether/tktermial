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
import { persistBookmark } from '../save'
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

    fireEvent.click(screen.getByRole('radio', { name: '口令认证（保存到凭证库）' }))
    const secret = screen.getByLabelText('登录口令')
    expect(secret).toBeTruthy()
    expect(secret.getAttribute('type')).toBe('password')
    expect(screen.queryByLabelText('私钥（OpenSSH PEM）')).toBeNull()

    fireEvent.click(screen.getByRole('radio', { name: '密钥认证（保存到凭证库）' }))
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
    fireEvent.click(screen.getByRole('radio', { name: '口令认证（保存到凭证库）' }))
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
    fireEvent.click(screen.getByRole('radio', { name: '口令认证（保存到凭证库）' }))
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
    fireEvent.click(screen.getByRole('radio', { name: '口令认证（保存到凭证库）' }))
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
    fireEvent.click(screen.getByRole('radio', { name: '口令认证（保存到凭证库）' }))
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

/** 新建表单必填字段（名称/主机/用户名）一次性填写。 */
function fillBookmarkBasics(name = 'web-01'): void {
  fireEvent.change(screen.getByLabelText('名称'), { target: { value: name } })
  fireEvent.change(screen.getByLabelText('主机'), { target: { value: '10.0.0.8' } })
  fireEvent.change(screen.getByLabelText('用户名'), { target: { value: 'ops' } })
}

describe('S1 连接表单显式保存（凭证库为唯一真相）', () => {
  it('新建口令认证：认证区四选、凭证名默认「<主机名> 凭证」可改、固定说明可见', async () => {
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
    expect(screen.getByRole('radio', { name: '口令认证（保存到凭证库）' })).toBeTruthy()
    expect(screen.getByRole('radio', { name: '密钥认证（保存到凭证库）' })).toBeTruthy()

    fillBookmarkBasics('web-01')
    fireEvent.click(screen.getByRole('radio', { name: '口令认证（保存到凭证库）' }))

    const credentialName = screen.getByLabelText('凭证名称') as HTMLInputElement
    expect(credentialName.value).toBe('web-01 凭证')
    expect(screen.getByText('秘密写入本机加密凭证库，保存后界面不回显')).toBeTruthy()

    fireEvent.change(credentialName, { target: { value: '运维口令' } })
    fireEvent.change(screen.getByLabelText('登录口令'), { target: { value: 's3cret' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1))
    const input = onSave.mock.calls[0][0] as BookmarkFormInput
    expect(input.auth).toEqual({ type: 'password', secret: 's3cret' })
    expect(input.credentialName).toBe('运维口令')
    expect(input.targetCredentialId).toBeNull()
  })

  it('编辑已绑定凭证（N=1）：显示当前绑定；更新材料留空保留并回传目标 id', async () => {
    const onSave = vi.fn()
    render(
      <ConnectionForm
        bookmark={BOUND_BOOKMARK}
        groups={GROUPS}
        credentials={CREDENTIALS}
        credentialUsage={{ c1: 1 }}
        onSave={onSave}
        onCancel={() => {}}
      />,
    )

    expect(screen.getByText('当前凭证：跳板机口令 · 口令认证 · 1 台主机')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '更新凭证材料' }))

    expect((screen.getByLabelText('凭证名称') as HTMLInputElement).value).toBe('跳板机口令')
    expect((screen.getByLabelText('登录口令') as HTMLInputElement).placeholder).toBe('留空则保留')
    fireEvent.change(screen.getByLabelText('凭证名称'), { target: { value: '日常口令' } })

    // 秘密留空：保留既有口令（auth.secret 为空，target 指向既有凭证）。
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1))
    const input = onSave.mock.calls[0][0] as BookmarkFormInput
    expect(input.auth).toEqual({ type: 'password', secret: '' })
    expect(input.credentialName).toBe('日常口令')
    expect(input.targetCredentialId).toBe('c1')
  })

  it('编辑密钥凭证：已设置口令可清除（复选框仅 has_passphrase 时出现）', async () => {
    const onSave = vi.fn()
    render(
      <ConnectionForm
        bookmark={BOUND_BOOKMARK}
        groups={GROUPS}
        credentials={[{ id: 'c1', name: '部署密钥', kind: 'key' as const, has_passphrase: true }]}
        credentialUsage={{ c1: 1 }}
        onSave={onSave}
        onCancel={() => {}}
      />,
    )

    expect(screen.getByText('当前凭证：部署密钥 · 密钥认证 · 1 台主机')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '更新凭证材料' }))
    expect(screen.getByText('密钥口令已设置，不回显')).toBeTruthy()
    expect((screen.getByLabelText('私钥（OpenSSH PEM）') as HTMLTextAreaElement).placeholder).toBe('留空则保留')
    expect((screen.getByLabelText('密钥口令（可选）') as HTMLInputElement).placeholder).toBe('留空则保留')

    fireEvent.click(screen.getByLabelText('清除密钥口令'))
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1))
    const input = onSave.mock.calls[0][0] as BookmarkFormInput
    expect(input.auth).toEqual({ type: 'key', pem: '' })
    expect(input.clearKeyPassphrase).toBe(true)
    expect(input.targetCredentialId).toBe('c1')
  })

  it('类型切换必须新材料：空私钥提交被拦截', async () => {
    const onSave = vi.fn()
    render(
      <ConnectionForm
        bookmark={BOUND_BOOKMARK}
        groups={GROUPS}
        credentials={CREDENTIALS}
        credentialUsage={{ c1: 1 }}
        onSave={onSave}
        onCancel={() => {}}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: '更新凭证材料' }))
    fireEvent.click(screen.getByRole('radio', { name: '密钥认证（保存到凭证库）' }))
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    expect(await screen.findByText('私钥必填')).toBeTruthy()
    expect(onSave).not.toHaveBeenCalled()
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
    fireEvent.click(screen.getByRole('radio', { name: '口令认证（保存到凭证库）' }))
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

  it('共享凭证（N>1）：显示警告；默认另存为新凭证并仅绑定本主机，不按共享 id 更新', async () => {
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

    expect(screen.getByText('该凭证同时被 2 台主机使用，修改材料会影响全部主机')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '更新凭证材料' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '另存为新凭证并仅绑定本主机' }))

    expect((screen.getByLabelText('凭证名称') as HTMLInputElement).value).toBe('db-01 凭证')
    fireEvent.change(screen.getByLabelText('登录口令'), { target: { value: 'only-this-host' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1))
    const input = onSave.mock.calls[0][0] as BookmarkFormInput
    expect(input.auth).toEqual({ type: 'password', secret: 'only-this-host' })
    expect(input.credentialName).toBe('db-01 凭证')
    expect(input.targetCredentialId).toBeNull()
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
    expect(input.credentialName).toBeUndefined()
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
    expect(input.credentialName).toBeUndefined()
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
    fireEvent.click(screen.getByRole('radio', { name: '口令认证（保存到凭证库）' }))
    fireEvent.change(screen.getByLabelText('登录口令'), { target: { value: 's3cret' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    expect(await screen.findByText('保存失败：vault write failed')).toBeTruthy()
    expect(screen.getByRole('form')).toBeTruthy()
    // 失败后保存按钮恢复可用（允许修正后重试）。
    expect((screen.getByRole('button', { name: '保存' }) as HTMLButtonElement).disabled).toBe(false)
  })
})

describe('书签保存流程（persistBookmark：凭证创建/更新/回滚）', () => {
  const NEW_INPUT: BookmarkFormInput = {
    id: 'b-new',
    name: 'web-01',
    host: '10.0.0.8',
    port: 22,
    username: 'ops',
    groupId: null,
    auth: { type: 'password', secret: 's3cret' },
    credentialName: '运维口令',
    targetCredentialId: null,
  }

  it('新建：只创建一条具名凭证，成功后 upsert 书签绑定该 id', async () => {
    const add = vi.fn(async () => 'new-cred')
    const update = vi.fn(async (_input: CredentialUpdateInput) => {})
    const upsert = vi.fn(async () => {})
    const remove = vi.fn(async () => {})
    await persistBookmark(NEW_INPUT, {
      bookmarks: [],
      addCredential: add,
      updateCredential: update,
      upsertBookmark: upsert,
      deleteCredential: remove,
      rollbackKeptMessage: (name) => `凭证「${name}」已创建但未绑定，已保留为未使用`,
    })

    expect(add).toHaveBeenCalledTimes(1)
    expect(add).toHaveBeenCalledWith({
      name: '运维口令',
      kind: { Password: { secret: 's3cret' } },
    })
    expect(update).not.toHaveBeenCalled()
    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({
      id: 'b-new',
      credential_id: 'new-cred',
    }))
    expect(remove).not.toHaveBeenCalled()
  })

  it('编辑：目标凭证 id + 空白秘密 → 仅更新名称/元数据，不新增凭证', async () => {
    const add = vi.fn(async () => 'must-not-happen')
    const update = vi.fn(async (_input: CredentialUpdateInput) => {})
    const upsert = vi.fn(async () => {})
    await persistBookmark(
      {
        id: 'b1',
        name: 'db-01',
        host: '10.0.0.9',
        port: 22,
        username: 'root',
        groupId: null,
        auth: { type: 'password', secret: '' },
        credentialName: '日常口令',
        targetCredentialId: 'c1',
      },
      {
        bookmarks: [BOUND_BOOKMARK],
        addCredential: add,
        updateCredential: update,
        upsertBookmark: upsert,
        deleteCredential: vi.fn(async () => {}),
        rollbackKeptMessage: (name) => `${name} 未使用`,
      },
    )

    expect(add).not.toHaveBeenCalled()
    expect(update).toHaveBeenCalledTimes(1)
    const updated = update.mock.calls[0]![0]!
    expect(updated.id).toBe('c1')
    expect(updated.name).toBe('日常口令')
    expect(updated.kind).toBeUndefined()
    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({
      id: 'b1',
      credential_id: 'c1',
    }))
  })

  it('编辑改口令：走 update 携带新材料，不新增凭证', async () => {
    const add = vi.fn(async () => 'must-not-happen')
    const update = vi.fn(async (_input: CredentialUpdateInput) => {})
    const upsert = vi.fn(async () => {})
    await persistBookmark(
      {
        id: 'b1',
        name: 'db-01',
        host: '10.0.0.9',
        port: 22,
        username: 'root',
        groupId: null,
        auth: { type: 'password', secret: 'rotated' },
        credentialName: '日常口令',
        targetCredentialId: 'c1',
      },
      {
        bookmarks: [BOUND_BOOKMARK],
        addCredential: add,
        updateCredential: update,
        upsertBookmark: upsert,
        deleteCredential: vi.fn(async () => {}),
        rollbackKeptMessage: (name) => `${name} 未使用`,
      },
    )

    expect(add).not.toHaveBeenCalled()
    expect(update).toHaveBeenCalledTimes(1)
    const updated = update.mock.calls[0]![0]!
    expect(updated.id).toBe('c1')
    expect(updated.kind).toEqual({ Password: { secret: 'rotated' } })
    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ credential_id: 'c1' }))
  })

  it('编辑密钥：仅空白 PEM 视为留空保留，不覆盖原私钥', async () => {
    const add = vi.fn(async () => 'must-not-happen')
    const update = vi.fn(async (_input: CredentialUpdateInput) => {})
    await persistBookmark(
      {
        id: 'b1',
        name: 'db-01',
        host: '10.0.0.9',
        port: 22,
        username: 'root',
        groupId: null,
        auth: { type: 'key', pem: '   \n\t ' },
        credentialName: '部署密钥',
        targetCredentialId: 'c1',
      },
      {
        bookmarks: [BOUND_BOOKMARK],
        addCredential: add,
        updateCredential: update,
        upsertBookmark: vi.fn(async () => {}),
        deleteCredential: vi.fn(async () => {}),
        rollbackKeptMessage: (name) => `${name} 未使用`,
      },
    )

    expect(add).not.toHaveBeenCalled()
    expect(update).toHaveBeenCalledTimes(1)
    expect(update.mock.calls[0]![0]!.kind).toBeUndefined()
  })

  it('更新材料成功但书签 upsert 失败：不回滚已更新凭证，错误上抛可重试', async () => {
    const add = vi.fn(async () => 'must-not-happen')
    const update = vi.fn(async (_input: CredentialUpdateInput) => {})
    const remove = vi.fn(async () => {})
    const upsert = vi.fn(async () => {
      throw new Error('bookmarks write failed')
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
        credentialName: '日常口令',
        targetCredentialId: 'c1',
      },
      {
        bookmarks: [BOUND_BOOKMARK],
        addCredential: add,
        updateCredential: update,
        upsertBookmark: upsert,
        deleteCredential: remove,
        rollbackKeptMessage: (name) => `${name} 未使用`,
      },
    )).rejects.toThrow('bookmarks write failed')

    // 材料轮换已持久化（重试保存安全）；不得删除既有凭证或误报回滚。
    expect(update).toHaveBeenCalledTimes(1)
    expect(add).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
  })

  it('upsert 失败：删除刚建凭证回滚，错误继续上抛', async () => {
    const add = vi.fn(async () => 'new-cred')
    const remove = vi.fn(async () => {})
    const upsert = vi.fn(async () => {
      throw new Error('bookmarks write failed')
    })
    await expect(persistBookmark(NEW_INPUT, {
      bookmarks: [],
      addCredential: add,
      updateCredential: vi.fn(async () => {}),
      upsertBookmark: upsert,
      deleteCredential: remove,
      rollbackKeptMessage: (name) => `${name} 未使用`,
    })).rejects.toThrow('bookmarks write failed')
    expect(remove).toHaveBeenCalledWith('new-cred')
  })

  it('回滚删除也失败：不得静默，错误标注凭证保留为「未使用」', async () => {
    const remove = vi.fn(async () => {
      throw new Error('delete failed')
    })
    await expect(persistBookmark(NEW_INPUT, {
      bookmarks: [],
      addCredential: vi.fn(async () => 'new-cred'),
      updateCredential: vi.fn(async () => {}),
      upsertBookmark: vi.fn(async () => {
        throw new Error('bookmarks write failed')
      }),
      deleteCredential: remove,
      rollbackKeptMessage: (name) => `凭证「${name}」已创建但未绑定，已保留为未使用`,
    })).rejects.toThrow('已保留为未使用')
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
