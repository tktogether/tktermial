import { beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { useSessionLogStore } from '../sessionLogStore'
import { useHighlightStore } from '../../terminal/highlightStore'
import { useAppLockStore } from '../../appLock/appLockStore'
import type { HighlightRule } from '../../terminal/highlightMatcher'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }))

const invokeMock = vi.mocked(invoke)

describe('sessionLogStore & highlightStore IPC 契约', () => {
  beforeEach(() => {
    invokeMock.mockReset()
    useSessionLogStore.setState({
      statusBySession: {},
      errorBySession: {},
      busyBySession: {},
      logDirPath: null,
      files: [],
      listLoading: false,
      listError: null,
      revealError: null,
      lockEpoch: 0,
      listSeq: 0,
      sessionGenBySession: {},
      statusSeqBySession: {},
      opSeqBySession: {},
    })
    useHighlightStore.setState({
      loadState: 'ok',
      rules: [],
      backupPath: null,
      loading: false,
      saving: false,
      errorCode: null,
      loaded: false,
      lockEpoch: 0,
      reqSeq: 0,
    })
    useAppLockStore.getState().resetForTest()
  })

  it('stopSession 以返回 DTO 覆盖本地状态（M-D 交接）', async () => {
    useSessionLogStore.getState().applyStatusEvent({
      sessionId: 7,
      state: 'active',
      format: 'plain',
      bytesWritten: 128,
      maxBytes: 1024,
    })
    invokeMock.mockResolvedValueOnce({
      sessionId: 7,
      state: 'stopped_cap_reached',
      format: 'plain',
      bytesWritten: 1024,
      maxBytes: 1024,
    })
    const dto = await useSessionLogStore.getState().stopSession(7)
    expect(invokeMock).toHaveBeenCalledWith('session_log_stop', { sessionId: 7 })
    expect(dto?.state).toBe('stopped_cap_reached')
    expect(useSessionLogStore.getState().statusBySession[7].state).toBe('stopped_cap_reached')
    expect(useSessionLogStore.getState().statusBySession[7].bytesWritten).toBe(1024)
  })

  it('app_locked 错误静默吞掉且不写入错误态', async () => {
    invokeMock.mockRejectedValueOnce({ code: 'app_locked' })
    const res = await useSessionLogStore.getState().startSession({
      sessionId: 7,
      format: 'plain',
    })
    expect(res).toBeNull()
    expect(useSessionLogStore.getState().errorBySession[7]).toBeNull()

    invokeMock.mockRejectedValueOnce({ code: 'app_locked' })
    const saved = await useHighlightStore.getState().saveRules([])
    expect(saved).toBe(false)
    expect(useHighlightStore.getState().errorCode).toBeNull()
  })

  it('revealLogDir 先调 session_log_list 确保目录存在再调 local_reveal_path', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'session_log_list') {
        return { dirPath: 'C:\\data\\session-logs', files: [] }
      }
      if (cmd === 'local_reveal_path') return undefined
      return undefined
    })
    const ok = await useSessionLogStore.getState().revealLogDir()
    expect(ok).toBe(true)
    expect(invokeMock.mock.calls.map(([c]) => c)).toEqual([
      'session_log_list',
      'local_reveal_path',
    ])
  })

  it('损坏态禁止直接保存高亮规则，reset 返回 backupPath', async () => {
    useHighlightStore.setState({ loadState: 'corrupt', rules: [] })
    const ok = await useHighlightStore.getState().saveRules([])
    expect(ok).toBe(false)
    expect(invokeMock).not.toHaveBeenCalled()
    expect(useHighlightStore.getState().errorCode).toBe('corrupt')

    invokeMock.mockResolvedValueOnce({
      state: 'ok',
      rules: [],
      backupPath: 'C:\\data\\highlight_rules.json.bak-corrupt-123',
    })
    const reset = await useHighlightStore.getState().resetRules()
    expect(reset?.backupPath).toBe('C:\\data\\highlight_rules.json.bak-corrupt-123')
    expect(useHighlightStore.getState().loadState).toBe('ok')
    expect(useHighlightStore.getState().backupPath).toBe(
      'C:\\data\\highlight_rules.json.bak-corrupt-123',
    )
  })

  it('F-2: 慢 loadRules 晚于 saveRules/resetRules 被丢弃，锁屏后晚到 reset 不回填 backupPath', async () => {
    const savedRule: HighlightRule = {
      id: '00000000-0000-4000-8000-000000000001',
      name: 'err',
      pattern: 'ERROR',
      match_mode: 'literal',
      preset: 'danger',
      case_sensitive: false,
      enabled: true,
    }
    let resolveLoad!: (v: unknown) => void
    const slowLoad = new Promise((res) => {
      resolveLoad = res
    })
    invokeMock.mockImplementationOnce(() => slowLoad as Promise<unknown>)
    const loadPromise = useHighlightStore.getState().loadRules()

    invokeMock.mockResolvedValueOnce({ state: 'ok', rules: [savedRule] })
    const saved = await useHighlightStore.getState().saveRules([savedRule])
    expect(saved).toBe(true)

    resolveLoad({ state: 'corrupt', rules: [] })
    await loadPromise
    expect(useHighlightStore.getState().loadState).toBe('ok')
    expect(useHighlightStore.getState().rules).toEqual([savedRule])

    // 锁屏后晚到 resetRules 绝不回填 backupPath。
    let resolveReset!: (v: unknown) => void
    invokeMock.mockImplementationOnce(
      () =>
        new Promise((res) => {
          resolveReset = res
        }) as Promise<unknown>,
    )
    const resetPromise = useHighlightStore.getState().resetRules()
    useHighlightStore.getState().clearTransientOnLock()
    resolveReset({
      state: 'ok',
      rules: [],
      backupPath: 'C:\\data\\highlight_rules.json.bak-corrupt-late',
    })
    const resetRes = await resetPromise
    expect(resetRes).toBeNull()
    expect(useHighlightStore.getState().backupPath).toBeNull()
  })

  it('F-2: 晚到 fetchStatus 不回滚 stopped_cap_reached；clearSession 后晚到 start/stop 不回填', async () => {
    let resolveFetch!: (v: unknown) => void
    invokeMock.mockImplementationOnce(
      () =>
        new Promise((res) => {
          resolveFetch = res
        }) as Promise<unknown>,
    )
    const fetchPromise = useSessionLogStore.getState().fetchStatus(7)

    useSessionLogStore.getState().applyStatusEvent({
      sessionId: 7,
      state: 'stopped_cap_reached',
      format: 'plain',
      bytesWritten: 1024,
      maxBytes: 1024,
    })

    resolveFetch({
      sessionId: 7,
      state: 'active',
      format: 'plain',
      bytesWritten: 64,
      maxBytes: 1024,
    })
    await fetchPromise
    expect(useSessionLogStore.getState().statusBySession[7].state).toBe('stopped_cap_reached')

    // clearSession 后晚到 startSession 不回填已关闭会话。
    let resolveStart!: (v: unknown) => void
    invokeMock.mockImplementationOnce(
      () =>
        new Promise((res) => {
          resolveStart = res
        }) as Promise<unknown>,
    )
    const startPromise = useSessionLogStore.getState().startSession({
      sessionId: 9,
      format: 'plain',
    })
    useSessionLogStore.getState().clearSession(9)
    resolveStart({
      sessionId: 9,
      state: 'active',
      format: 'plain',
      bytesWritten: 0,
      maxBytes: 1024,
    })
    expect(await startPromise).toBeNull()
    expect(useSessionLogStore.getState().statusBySession[9]).toBeUndefined()

    // clearSession 后晚到 stopSession 不回填已关闭会话。
    let resolveStop!: (v: unknown) => void
    invokeMock.mockImplementationOnce(
      () =>
        new Promise((res) => {
          resolveStop = res
        }) as Promise<unknown>,
    )
    const stopPromise = useSessionLogStore.getState().stopSession(10)
    useSessionLogStore.getState().clearSession(10)
    resolveStop({
      sessionId: 10,
      state: 'stopped',
      format: 'plain',
      bytesWritten: 10,
      maxBytes: 1024,
    })
    expect(await stopPromise).toBeNull()
    expect(useSessionLogStore.getState().statusBySession[10]).toBeUndefined()
  })

  it('F-2: pickAndStartSession 在 pick_path 期间锁屏或关会话不再调 session_log_start', async () => {
    let resolvePick!: (v: string | null) => void
    invokeMock.mockImplementationOnce(
      () =>
        new Promise((res) => {
          resolvePick = res
        }) as Promise<unknown>,
    )
    const pickLockPromise = useSessionLogStore.getState().pickAndStartSession({
      sessionId: 11,
      format: 'plain',
    })
    useAppLockStore.setState({
      status: {
        enabled: true,
        locked: true,
        idleTimeoutMinutes: 15,
        lockOnStartup: false,
        lockVaultOnLock: false,
        failedAttempts: 0,
        retryAfterSecs: 0,
        hasVaultMaster: true,
        vaultState: 'unlocked',
        vaultCorrupt: false,
        recoveryMode: 'master_password',
        corrupt: false,
      },
    })
    resolvePick('C:\\logs\\picked.log')
    expect(await pickLockPromise).toBeNull()
    expect(invokeMock.mock.calls.map(([c]) => c)).toEqual(['session_log_pick_path'])

    // 复位解锁状态，测试 pick_path 期间关闭会话。
    invokeMock.mockReset()
    useAppLockStore.getState().resetForTest()
    let resolvePick2!: (v: string | null) => void
    invokeMock.mockImplementationOnce(
      () =>
        new Promise((res) => {
          resolvePick2 = res
        }) as Promise<unknown>,
    )
    const pickClosePromise = useSessionLogStore.getState().pickAndStartSession({
      sessionId: 12,
      format: 'raw',
    })
    useSessionLogStore.getState().clearSession(12)
    resolvePick2('C:\\logs\\picked2.raw.log')
    expect(await pickClosePromise).toBeNull()
    expect(invokeMock.mock.calls.map(([c]) => c)).toEqual(['session_log_pick_path'])
  })

  it('Bug #2: start/stop 返回前先到达 session-log://status 事件时 busyBySession 必须归零', async () => {
    // 1. startSession 尚未 resolve 时后端先发 active 事件
    let resolveStart!: (v: unknown) => void
    invokeMock.mockImplementationOnce(
      () =>
        new Promise((res) => {
          resolveStart = res
        }) as Promise<unknown>,
    )
    const startPromise = useSessionLogStore.getState().startSession({
      sessionId: 21,
      format: 'plain',
    })
    expect(useSessionLogStore.getState().busyBySession[21]).toBe(true)

    useSessionLogStore.getState().applyStatusEvent({
      sessionId: 21,
      state: 'active',
      format: 'plain',
      bytesWritten: 0,
      maxBytes: 1024,
    })

    resolveStart({
      sessionId: 21,
      state: 'active',
      format: 'plain',
      bytesWritten: 0,
      maxBytes: 1024,
    })
    await startPromise
    expect(useSessionLogStore.getState().busyBySession[21]).toBe(false)
    expect(useSessionLogStore.getState().statusBySession[21].state).toBe('active')

    // 2. stopSession 尚未 resolve 时后端先发 interim stopped 事件；
    //    返回权威 DTO 为 stopped_cap_reached（1024 B）
    let resolveStop!: (v: unknown) => void
    invokeMock.mockImplementationOnce(
      () =>
        new Promise((res) => {
          resolveStop = res
        }) as Promise<unknown>,
    )
    const stopPromise = useSessionLogStore.getState().stopSession(21)
    expect(useSessionLogStore.getState().busyBySession[21]).toBe(true)

    useSessionLogStore.getState().applyStatusEvent({
      sessionId: 21,
      state: 'stopped',
      format: 'plain',
      bytesWritten: 0,
      maxBytes: 1024,
    })

    resolveStop({
      sessionId: 21,
      state: 'stopped_cap_reached',
      format: 'plain',
      bytesWritten: 1024,
      maxBytes: 1024,
    })
    await stopPromise
    expect(useSessionLogStore.getState().busyBySession[21]).toBe(false)
    expect(useSessionLogStore.getState().statusBySession[21].state).toBe('stopped_cap_reached')
    expect(useSessionLogStore.getState().statusBySession[21].bytesWritten).toBe(1024)
  })
})
