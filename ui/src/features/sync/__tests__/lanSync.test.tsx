import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import i18n from '../../../i18n'
import zhCN from '../../../i18n/zh-CN.json'
import LanSyncPanel from '../../settings/LanSyncPanel'
import { useAppLockStore } from '../../appLock/appLockStore'
import { dispatchAppLockUiClose } from '../../appLock/api'
import { useSyncStore } from '../syncStore'
import {
  MAX_LAN_PEERS_COUNT,
  formatCountdownMs,
  formatSixDigitCode,
  isValidLanAddrPort,
  isValidLanPortInput,
  isValidPairingPin,
  lanSyncErrorMessageKey,
  parseLanSyncError,
  type LanPeerDto,
  type LanSyncStatusDto,
} from '../lanApi'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))

const invokeMock = vi.mocked(invoke)

function samplePeer(overrides: Partial<LanPeerDto> = {}): LanPeerDto {
  return {
    deviceId: '11111111-2222-4333-8444-555555555555',
    spaceId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    displayName: 'Work-Laptop',
    pairedAtUnixMs: 1_790_000_000_000,
    lastSyncAtUnixMs: 1_790_000_010_000,
    lastKnownAddr: '192.168.1.20:47890',
    lastErrorCode: null,
    revoked: false,
    revokedAtUnixMs: null,
    ...overrides,
  }
}

function sampleStatus(overrides: Partial<LanSyncStatusDto> = {}): LanSyncStatusDto {
  return {
    loadState: 'ok',
    unsupportedVersion: null,
    lanConfigEpoch: 1,
    config: {
      enabled: false,
      autoSync: true,
      listenPort: 47890,
      allowLoopbackTest: false,
    },
    tcpListening: false,
    udpListening: false,
    listenAddrs: [],
    syncRunning: false,
    globalPaused: false,
    discoveredPeers: [],
    peers: [],
    pairing: {
      stage: 'idle',
      sessionId: null,
      role: null,
      expiresAtUnixMs: null,
      failedPinAttempts: 0,
      sasCode: null,
      sasWords: null,
      peerDisplayName: null,
      peerDeviceId: null,
    },
    lastErrorCode: null,
    ...overrides,
  }
}

beforeEach(() => {
  Object.defineProperty(window, '__TAURI_INTERNALS__', {
    configurable: true,
    value: {},
  })
  window.localStorage.clear()
  window.sessionStorage.clear()
  invokeMock.mockReset()
  useAppLockStore.setState({
    hydrated: true,
    status: {
      enabled: true,
      locked: false,
      idleTimeoutMinutes: 15,
      lockOnStartup: true,
      lockVaultOnLock: false,
      failedAttempts: 0,
      retryAfterSecs: 0,
      hasVaultMaster: true,
      vaultState: 'unlocked',
      vaultCorrupt: false,
      recoveryMode: 'vault_master',
      corrupt: false,
    },
  })
  useSyncStore.getState().resetForTest()
})

afterEach(() => {
  vi.useRealTimers()
  cleanup()
  delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
})

describe('LanSyncPanel & lanApi', () => {
  it('默认关闭态展示防火墙「专用网络」、多网卡手动提示及未初始化引导', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'lan_sync_status') return sampleStatus()
      return undefined
    })

    render(<LanSyncPanel spaceInitialized={false} />)
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith('lan_sync_status'))

    expect(screen.getByTestId('lan-need-init-banner')).toBeTruthy()
    expect(screen.getByTestId('lan-tcp-status-badge').textContent).toContain('TCP 未监听')
    expect(screen.getByTestId('lan-udp-status-badge').textContent).toContain('UDP 未开启')
    expect(screen.getByTestId('lan-firewall-hint').textContent).toContain('专用网络')
    expect(screen.getByTestId('lan-firewall-hint').textContent).toContain('公共 Wi-Fi')
    expect(screen.getByTestId('lan-multinic-hint').textContent).toContain('IP:port')
    expect(
      (screen.getByTestId('lan-enabled-toggle') as HTMLInputElement).checked,
    ).toBe(false)
    expect(
      (screen.getByTestId('lan-enabled-toggle') as HTMLInputElement).disabled,
    ).toBe(true)
    expect(
      (screen.getByTestId('lan-save-config-btn') as HTMLButtonElement).disabled,
    ).toBe(true)
  })

  it('启用/端口/自动同步保存与全局暂停联动提示 + 高级折叠 allow_loopback_test 警示', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'lan_sync_status') return sampleStatus({ globalPaused: true })
      if (cmd === 'lan_sync_set_config') {
        return sampleStatus({
          globalPaused: true,
          config: {
            enabled: true,
            autoSync: false,
            listenPort: 48888,
            allowLoopbackTest: true,
          },
          tcpListening: true,
          udpListening: true,
          listenAddrs: ['127.0.0.1:48888'],
        })
      }
      return undefined
    })

    render(<LanSyncPanel spaceInitialized globalPaused />)
    await waitFor(() =>
      expect(screen.getByTestId('lan-global-paused-banner')).toBeTruthy(),
    )
    expect(screen.getByTestId('lan-global-paused-banner').textContent).toContain(
      '全局暂停生效时不会自动触发局域网同步',
    )

    const advanced = screen.getByTestId('lan-advanced-details') as HTMLDetailsElement
    expect(advanced.open).toBe(false)
    expect(screen.getByTestId('lan-allow-loopback-warning').textContent).toContain(
      '仅限本机测试，请勿在日常环境开启',
    )

    const enabledSwitch = screen.getByTestId('lan-enabled-toggle') as HTMLInputElement
    expect(enabledSwitch.classList.contains('settings-switch-input')).toBe(true)
    fireEvent.click(enabledSwitch)
    fireEvent.click(screen.getByTestId('lan-auto-sync-toggle'))
    fireEvent.change(screen.getByTestId('lan-listen-port-input'), {
      target: { value: '48888' },
    })

    const loopbackCb = screen.getByTestId(
      'lan-allow-loopback-checkbox',
    ) as HTMLInputElement
    expect(loopbackCb.closest('label')?.classList.contains('checkbox-item')).toBe(true)
    fireEvent.click(loopbackCb)

    fireEvent.click(screen.getByTestId('lan-save-config-btn'))
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('lan_sync_set_config', {
        enabled: true,
        autoSync: false,
        listenPort: 48888,
        allowLoopbackTest: true,
      }),
    )
    expect(screen.getByTestId('lan-tcp-status-badge').textContent).toContain('TCP 监听中')
    expect(screen.getByTestId('lan-udp-status-badge').textContent).toContain('UDP 发现中')
  })

  it('发起配对展示一次性 6 位配对码与倒计时，轮询进入 awaiting_confirm 自动清空 PIN 并展示 SAS', async () => {
    vi.useFakeTimers()
    const baseNow = 1_790_000_000_000
    vi.setSystemTime(baseNow)

    let statusCalls = 0
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'lan_sync_status') {
        statusCalls += 1
        if (statusCalls <= 1) {
          return sampleStatus({
            config: {
              enabled: true,
              autoSync: true,
              listenPort: 47890,
              allowLoopbackTest: false,
            },
            tcpListening: true,
          })
        }
        return sampleStatus({
          config: {
            enabled: true,
            autoSync: true,
            listenPort: 47890,
            allowLoopbackTest: false,
          },
          tcpListening: true,
          pairing: {
            stage: 'awaiting_confirm',
            sessionId: 'sess-init-1',
            role: 'initiator',
            expiresAtUnixMs: baseNow + 120_000,
            failedPinAttempts: 0,
            sasCode: '654321',
            sasWords: ['apple', 'river', 'cloud', 'stone'],
            peerDisplayName: 'Home-Desktop',
            peerDeviceId: '22222222-3333-4444-8555-666666666666',
          },
        })
      }
      if (cmd === 'lan_pairing_start') {
        return {
          sessionId: 'sess-init-1',
          pairingCode: '123456',
          expiresAtUnixMs: baseNow + 300_000,
          listenAddrs: ['192.168.1.10:47890'],
        }
      }
      if (cmd === 'lan_pairing_confirm') {
        return {
          peer: samplePeer({ displayName: 'Home-Desktop' }),
          lanConfigEpoch: 2,
        }
      }
      return undefined
    })

    render(<LanSyncPanel spaceInitialized />)
    await act(async () => {
      await Promise.resolve()
    })

    fireEvent.click(screen.getByTestId('lan-start-pairing-btn'))
    await act(async () => {
      await Promise.resolve()
    })

    const dialog = screen.getByTestId('lan-pairing-dialog')
    expect(dialog.getAttribute('role')).toBe('alertdialog')
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(screen.getByTestId('lan-pairing-code').textContent).toBe('123 456')
    expect(screen.getByTestId('lan-pairing-countdown').textContent).toContain('05:00')
    expect(screen.getByTestId('lan-pairing-attempts-warning').textContent).toContain(
      '连续输错 3 次将自动销毁配对码',
    )
    expect(window.localStorage.length).toBe(0)
    expect(window.sessionStorage.length).toBe(0)

    // 触发 1s 轮询，进入 SAS 确认阶段
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1100)
    })

    expect(screen.queryByTestId('lan-pairing-code')).toBeNull()
    expect(screen.getByTestId('lan-sas-panel')).toBeTruthy()
    expect(screen.getByTestId('lan-sas-code').textContent).toBe('654 321')
    expect(screen.getByTestId('lan-sas-word-0').textContent).toBe('apple')
    expect(screen.getByTestId('lan-sas-word-3').textContent).toBe('stone')
    expect(screen.getByTestId('lan-sas-peer-name').textContent).toBe('Home-Desktop')

    fireEvent.click(screen.getByTestId('lan-sas-confirm-btn'))
    await act(async () => {
      await Promise.resolve()
    })
    expect(invokeMock).toHaveBeenCalledWith('lan_pairing_confirm', {
      sessionId: 'sess-init-1',
    })
    expect(screen.queryByTestId('lan-pairing-dialog')).toBeNull()
    expect(screen.getByTestId('lan-panel-notice').textContent).toContain(
      '已完成配对并添加设备「Home-Desktop」。',
    )
  })

  it('发现设备按 (ip, port) 去重并支持一键填入加入配对 + SAS 取消清零', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'lan_sync_status') {
        return sampleStatus({
          config: {
            enabled: true,
            autoSync: true,
            listenPort: 47890,
            allowLoopbackTest: false,
          },
          discoveredPeers: [
            {
              addr: '192.168.1.30:47890',
              sourceIp: '192.168.1.30',
              tcpPort: 47890,
              pairingOpen: true,
              syncReady: false,
              lastSeenUnixMs: 1_790_000_000_000,
            },
            {
              addr: '192.168.1.30:47890',
              sourceIp: '192.168.1.30',
              tcpPort: 47890,
              pairingOpen: true,
              syncReady: true,
              lastSeenUnixMs: 1_790_000_005_000,
            },
          ],
        })
      }
      if (cmd === 'lan_pairing_join') {
        return {
          sessionId: 'sess-join-1',
          sasCode: '009988',
          sasWords: ['amber', 'delta', 'frost', 'spark'],
          peerDisplayName: 'Office-PC',
          peerDeviceId: '99999999-8888-4777-8666-555555555555',
        }
      }
      if (cmd === 'lan_pairing_cancel') return undefined
      return undefined
    })

    render(<LanSyncPanel spaceInitialized />)
    await waitFor(() => expect(screen.getByTestId('lan-discovered-list')).toBeTruthy())

    expect(
      screen.getByTestId('lan-discovered-list').querySelectorAll('li').length,
    ).toBe(1)

    fireEvent.click(screen.getByTestId('lan-discovered-pair-192.168.1.30:47890'))
    const addrInput = screen.getByTestId('lan-join-addr-input') as HTMLInputElement
    expect(addrInput.value).toBe('192.168.1.30:47890')

    fireEvent.change(screen.getByTestId('lan-join-pin-input'), {
      target: { value: '778899' },
    })
    fireEvent.click(screen.getByTestId('lan-join-submit-btn'))

    await waitFor(() => expect(screen.getByTestId('lan-sas-panel')).toBeTruthy())
    expect(invokeMock).toHaveBeenCalledWith('lan_pairing_join', {
      addr: '192.168.1.30:47890',
      pairingCode: '778899',
    })
    expect(screen.getByTestId('lan-sas-code').textContent).toBe('009 988')

    // 点击取消 -> 调 lan_pairing_cancel 并关闭弹窗
    fireEvent.click(screen.getByTestId('lan-pairing-cancel-btn'))
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('lan_pairing_cancel', {
        sessionId: 'sess-join-1',
      }),
    )
    expect(screen.queryByTestId('lan-pairing-dialog')).toBeNull()
  })

  it('已配对列表支持单设备/全局同步、吊销二次确认含 key_epoch 轮换提示及清理已吊销记录', async () => {
    const activePeer = samplePeer()
    const revokedPeer = samplePeer({
      deviceId: 'aaaa1111-2222-4333-8444-555555555555',
      displayName: 'Old-Laptop',
      revoked: true,
      revokedAtUnixMs: 1_790_000_020_000,
    })
    const peers64 = [
      activePeer,
      revokedPeer,
      ...Array.from({ length: MAX_LAN_PEERS_COUNT - 2 }, (_, idx) =>
        samplePeer({
          deviceId: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
          displayName: `Peer-${idx + 1}`,
        }),
      ),
    ]

    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'lan_sync_status') {
        return sampleStatus({
          config: {
            enabled: true,
            autoSync: true,
            listenPort: 47890,
            allowLoopbackTest: false,
          },
          peers: peers64,
        })
      }
      if (cmd === 'lan_sync_now') {
        return {
          status: 'partial_success',
          peerResults: [],
          pushedCount: 2,
          pulledCount: 1,
          conflictCount: 0,
          failedCount: 0,
          vaultLockedSkippedCredentials: true,
          errorCode: null,
        }
      }
      if (cmd === 'lan_peer_revoke') {
        return {
          deviceId: activePeer.deviceId,
          revokedAtUnixMs: 1_790_000_030_000,
          lanConfigEpoch: 3,
          disconnectedActiveSession: true,
        }
      }
      if (cmd === 'lan_peers_prune_revoked') {
        return { prunedCount: 1, lanConfigEpoch: 4 }
      }
      return undefined
    })

    render(<LanSyncPanel spaceInitialized />)
    await waitFor(() => expect(screen.getByTestId('lan-peers-list')).toBeTruthy())

    expect(screen.getByTestId('lan-peers-full-banner')).toBeTruthy()
    expect(screen.getByTestId('lan-prune-revoked-hint').textContent).toContain(
      'monotone_revoked_devices',
    )

    fireEvent.click(screen.getByTestId('lan-prune-revoked-btn'))
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('lan_peers_prune_revoked'),
    )
    expect(screen.getByTestId('lan-panel-notice').textContent).toContain('已清理 1 条')

    fireEvent.click(screen.getByTestId(`lan-peer-sync-${activePeer.deviceId}`))
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('lan_sync_now', {
        peerDeviceId: activePeer.deviceId,
      }),
    )
    expect(screen.getByTestId('lan-sync-vault-skipped')).toBeTruthy()

    fireEvent.click(screen.getByTestId('lan-sync-all-btn'))
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('lan_sync_now', {
        peerDeviceId: null,
      }),
    )

    // 吊销二次确认框包含轮换根密钥与不可撤销提示
    fireEvent.click(screen.getByTestId(`lan-peer-revoke-${activePeer.deviceId}`))
    const revokeDialog = screen.getByRole('alertdialog')
    expect(revokeDialog.textContent).toContain('轮换同步根密钥')
    expect(revokeDialog.textContent).toContain('key_epoch')
    expect(revokeDialog.textContent).toContain('不可撤销')

    fireEvent.click(screen.getByText('确认吊销'))
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('lan_peer_revoke', {
        deviceId: activePeer.deviceId,
      }),
    )
    expect(screen.getByTestId('lan-panel-notice').textContent).toContain('key_epoch')
  })

  it('corrupt 态支持 RESET 备份重置并展示 backupSuffix 与打开目录；unsupported_version 只读硬禁', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'lan_sync_status') return sampleStatus({ loadState: 'corrupt' })
      if (cmd === 'lan_peers_reset_corrupt') {
        return {
          backupSuffix: 'lan_peers.json.bak-corrupt-1790000000000',
          lanConfigEpoch: 5,
        }
      }
      if (cmd === 'data_store_reveal_target') return undefined
      return undefined
    })

    const { unmount } = render(<LanSyncPanel spaceInitialized />)
    await waitFor(() => expect(screen.getByTestId('lan-corrupt-banner')).toBeTruthy())
    expect(
      (screen.getByTestId('lan-save-config-btn') as HTMLButtonElement).disabled,
    ).toBe(true)

    fireEvent.click(screen.getByTestId('lan-corrupt-reset-btn'))
    const submitBtn = screen.getByTestId('lan-reset-confirm-submit') as HTMLButtonElement
    expect(submitBtn.disabled).toBe(true)
    fireEvent.change(screen.getByTestId('lan-reset-confirm-input'), {
      target: { value: 'RESET' },
    })
    expect(submitBtn.disabled).toBe(false)
    fireEvent.click(submitBtn)

    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('lan_peers_reset_corrupt', {
        confirmation: 'RESET',
      }),
    )
    expect(screen.getByTestId('lan-reset-backup-row').textContent).toContain(
      'lan_peers.json.bak-corrupt-1790000000000',
    )
    fireEvent.click(screen.getByTestId('lan-open-data-dir-btn'))
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('data_store_reveal_target', {
        target: 'data_dir',
      }),
    )
    unmount()

    // unsupported_version: 硬禁保存与重置按钮
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'lan_sync_status') {
        return sampleStatus({
          loadState: 'unsupported_version',
          unsupportedVersion: '99',
        })
      }
      return undefined
    })
    render(<LanSyncPanel spaceInitialized />)
    await waitFor(() => expect(screen.getByTestId('lan-readonly-banner')).toBeTruthy())
    expect(screen.queryByTestId('lan-corrupt-reset-btn')).toBeNull()
    expect(
      (screen.getByTestId('lan-save-config-btn') as HTMLButtonElement).disabled,
    ).toBe(true)
  })

  it('APP_LOCK_UI_CLOSE_EVENT 立即关闭配对弹窗并清空敏感草稿（零 localStorage）', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'lan_sync_status') {
        return sampleStatus({
          config: {
            enabled: true,
            autoSync: true,
            listenPort: 47890,
            allowLoopbackTest: false,
          },
        })
      }
      if (cmd === 'lan_pairing_start') {
        return {
          sessionId: 'sess-lock-1',
          pairingCode: '987654',
          expiresAtUnixMs: Date.now() + 300_000,
          listenAddrs: ['192.168.1.10:47890'],
        }
      }
      return undefined
    })

    render(<LanSyncPanel spaceInitialized />)
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith('lan_sync_status'))

    fireEvent.change(screen.getByTestId('lan-manual-addr-input'), {
      target: { value: '192.168.1.99:47890' },
    })
    fireEvent.click(screen.getByTestId('lan-start-pairing-btn'))
    await waitFor(() => expect(screen.getByTestId('lan-pairing-code')).toBeTruthy())

    act(() => {
      dispatchAppLockUiClose()
    })

    expect(screen.queryByTestId('lan-pairing-dialog')).toBeNull()
    expect(
      (screen.getByTestId('lan-manual-addr-input') as HTMLInputElement).value,
    ).toBe('')
    expect(window.localStorage.length).toBe(0)
    expect(window.sessionStorage.length).toBe(0)
  })

  it('全部 14 个新错误码与既有复用错误码均映射到有效非空 zh-CN 文案且零禁用术语', () => {
    const fourteenNewCodes = [
      'pairing_invalid_code',
      'pairing_exhausted',
      'pairing_expired',
      'pairing_busy',
      'pairing_sas_mismatch',
      'space_mismatch',
      'self_pairing_forbidden',
      'pubkey_mismatch',
      'peers_limit_reached',
      'lan_unreachable',
      'lan_port_in_use',
      'lan_disabled',
      'peer_revoked',
      'peer_busy',
    ] as const
    const reusedCodes = [
      'app_locked',
      'busy',
      'not_initialized',
      'vault_locked',
      'key_epoch_upgrade_required',
      'epoch_rollback',
      'corrupt',
      'unsupported_version',
      'confirmation_mismatch',
      'network',
      'aborted',
      'io',
    ] as const

    for (const code of [...fourteenNewCodes, ...reusedCodes]) {
      const key = lanSyncErrorMessageKey(code)
      const translated = i18n.t(key)
      expect(key).toMatch(/^lanSync\.err\./)
      expect(translated).not.toBe(key)
      expect(translated.length).toBeGreaterThan(2)
      expect(parseLanSyncError({ code }).code).toBe(code)
    }

    // 格式化与校验辅助
    expect(formatSixDigitCode('123456')).toBe('123 456')
    expect(isValidPairingPin('123 456')).toBe(true)
    expect(isValidPairingPin('12ab56')).toBe(false)
    expect(isValidLanPortInput(80, false)).toBe(false)
    expect(isValidLanPortInput(80, true)).toBe(true)
    expect(isValidLanPortInput(47890, false)).toBe(true)
    expect(formatCountdownMs(65_000)).toBe('01:05')

    // [M-4] IP:port 预校验（含 IPv6 方括号格式）
    expect(isValidLanAddrPort('192.168.1.20:47890')).toBe(true)
    expect(isValidLanAddrPort('[fe80::1]:47890')).toBe(true)
    expect(isValidLanAddrPort('[::1]:80')).toBe(true)
    expect(isValidLanAddrPort(':47890')).toBe(false)
    expect(isValidLanAddrPort('192.168.1.20:0')).toBe(false)
    expect(isValidLanAddrPort('192.168.1.20:70000')).toBe(false)
    expect(isValidLanAddrPort('192.168.1.20:abc')).toBe(false)
    expect(isValidLanAddrPort('fe80::1:47890')).toBe(false)
    expect(isValidLanAddrPort('192.168.1.20')).toBe(false)

    // 术语核查：严禁出现「书签」「服务器」
    const serialized = JSON.stringify(zhCN.lanSync)
    expect(serialized).not.toContain('书签')
    expect(serialized).not.toContain('服务器')
    expect(serialized).toContain('主机')
  })

  it('[C-1] 输入框与配对码展示 mousedown 不被 preventDefault，仅背板自身 preventDefault', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'lan_sync_status') {
        return sampleStatus({
          config: {
            enabled: true,
            autoSync: true,
            listenPort: 47890,
            allowLoopbackTest: false,
          },
        })
      }
      if (cmd === 'lan_pairing_start') {
        return {
          sessionId: 'sess-c1',
          pairingCode: '112233',
          expiresAtUnixMs: Date.now() + 300_000,
          listenAddrs: ['192.168.1.10:47890'],
        }
      }
      return undefined
    })

    render(<LanSyncPanel spaceInitialized />)
    await waitFor(() =>
      expect(
        (screen.getByTestId('lan-start-pairing-btn') as HTMLButtonElement).disabled,
      ).toBe(false),
    )

    fireEvent.click(screen.getByTestId('lan-start-pairing-btn'))
    await waitFor(() => expect(screen.getByTestId('lan-pairing-code')).toBeTruthy())

    const pinEl = screen.getByTestId('lan-pairing-code')
    const pinEvent = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    pinEl.dispatchEvent(pinEvent)
    expect(pinEvent.defaultPrevented).toBe(false)

    const backdrop = screen.getByTestId('lan-pairing-dialog').parentElement!
    const backdropEvent = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
    })
    backdrop.dispatchEvent(backdropEvent)
    expect(backdropEvent.defaultPrevented).toBe(true)

    fireEvent.click(screen.getByTestId('lan-pairing-cancel-btn'))
    await waitFor(() => expect(screen.queryByTestId('lan-pairing-dialog')).toBeNull())

    fireEvent.click(screen.getByTestId('lan-open-join-btn'))
    const joinPinEl = screen.getByTestId('lan-join-pin-input')
    const joinPinEvent = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    joinPinEl.dispatchEvent(joinPinEvent)
    expect(joinPinEvent.defaultPrevented).toBe(false)
  })

  it('[I-1] 发起端轮询收到 stage=idle + pairing_exhausted 立即清空 PIN、停止轮询并弹窗内报错', async () => {
    vi.useFakeTimers()
    const baseNow = 1_790_000_000_000
    vi.setSystemTime(baseNow)
    let statusCalls = 0

    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'lan_sync_status') {
        statusCalls += 1
        if (statusCalls <= 1) {
          return sampleStatus({
            config: {
              enabled: true,
              autoSync: true,
              listenPort: 47890,
              allowLoopbackTest: false,
            },
          })
        }
        return sampleStatus({
          config: {
            enabled: true,
            autoSync: true,
            listenPort: 47890,
            allowLoopbackTest: false,
          },
          pairing: {
            stage: 'idle',
            sessionId: null,
            role: null,
            expiresAtUnixMs: null,
            failedPinAttempts: 0,
            sasCode: null,
            sasWords: null,
            peerDisplayName: null,
            peerDeviceId: null,
          },
          lastErrorCode: 'pairing_exhausted',
        })
      }
      if (cmd === 'lan_pairing_start') {
        return {
          sessionId: 'sess-exhaust',
          pairingCode: '445566',
          expiresAtUnixMs: baseNow + 300_000,
          listenAddrs: ['192.168.1.10:47890'],
        }
      }
      return undefined
    })

    render(<LanSyncPanel spaceInitialized />)
    await act(async () => {
      await Promise.resolve()
    })
    fireEvent.click(screen.getByTestId('lan-start-pairing-btn'))
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.getByTestId('lan-pairing-code').textContent).toBe('445 566')

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1100)
    })

    expect(screen.getByTestId('lan-pairing-code').textContent).toBe('—')
    expect(screen.getByTestId('lan-pairing-dialog-error').textContent).toContain(
      '连续输错 3 次',
    )
    expect(screen.queryByTestId('lan-pairing-countdown')).toBeNull()
    expect(screen.queryByTestId('lan-pairing-waiting-hint')).toBeNull()
    expect(screen.getByTestId('lan-pairing-cancel-btn').textContent).toBe('关闭')
    const callsAfterStop = statusCalls
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000)
    })
    expect(statusCalls).toBe(callsAfterStop)
  })

  it('[I-2] lanPairingJoin 在途时按 Esc 关窗不调用 lanPairingCancel(null) 且忽略晚到 resolve', async () => {
    let resolveJoin!: (val: {
      sessionId: string
      sasCode: string
      sasWords: [string, string, string, string]
      peerDisplayName: string
      peerDeviceId: string
    }) => void
    const joinPromise = new Promise<{
      sessionId: string
      sasCode: string
      sasWords: [string, string, string, string]
      peerDisplayName: string
      peerDeviceId: string
    }>((resolve) => {
      resolveJoin = resolve
    })

    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'lan_sync_status') {
        return sampleStatus({
          config: {
            enabled: true,
            autoSync: true,
            listenPort: 47890,
            allowLoopbackTest: false,
          },
        })
      }
      if (cmd === 'lan_pairing_join') return joinPromise
      return undefined
    })

    render(<LanSyncPanel spaceInitialized />)
    await waitFor(() =>
      expect(
        (screen.getByTestId('lan-open-join-btn') as HTMLButtonElement).disabled,
      ).toBe(false),
    )

    fireEvent.click(screen.getByTestId('lan-open-join-btn'))
    fireEvent.change(screen.getByTestId('lan-join-addr-input'), {
      target: { value: '192.168.1.30:47890' },
    })
    fireEvent.change(screen.getByTestId('lan-join-pin-input'), {
      target: { value: '123456' },
    })
    fireEvent.click(screen.getByTestId('lan-join-submit-btn'))
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith('lan_pairing_join', {
      addr: '192.168.1.30:47890',
      pairingCode: '123456',
    }))

    // 按 Esc 关闭弹窗
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('lan-pairing-dialog')).toBeNull())
    expect(invokeMock).not.toHaveBeenCalledWith(
      'lan_pairing_cancel',
      expect.anything(),
    )

    // 晚到 resolve 不得重新打开弹窗或回写 SAS
    await act(async () => {
      resolveJoin({
        sessionId: 'sess-late',
        sasCode: '999888',
        sasWords: ['a', 'b', 'c', 'd'],
        peerDisplayName: 'Late-PC',
        peerDeviceId: '99999999-8888-4777-8666-555555555555',
      })
      await Promise.resolve()
    })
    expect(screen.queryByTestId('lan-pairing-dialog')).toBeNull()
    expect(screen.queryByTestId('lan-sas-panel')).toBeNull()
  })

  it('[I-3] lanPairingConfirm 等待期间显示等待对端确认文案、保持按钮焦点、成功后显示已完成文案', async () => {
    let resolveConfirm!: (val: { peer: LanPeerDto; lanConfigEpoch: number }) => void
    const confirmPromise = new Promise<{ peer: LanPeerDto; lanConfigEpoch: number }>(
      (resolve) => {
        resolveConfirm = resolve
      },
    )

    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'lan_sync_status') {
        return sampleStatus({
          config: {
            enabled: true,
            autoSync: true,
            listenPort: 47890,
            allowLoopbackTest: false,
          },
        })
      }
      if (cmd === 'lan_pairing_join') {
        return {
          sessionId: 'sess-i3',
          sasCode: '123123',
          sasWords: ['oak', 'sky', 'sun', 'ice'],
          peerDisplayName: 'Confirm-Peer',
          peerDeviceId: '33333333-4444-4555-8666-777777777777',
        }
      }
      if (cmd === 'lan_pairing_confirm') return confirmPromise
      return undefined
    })

    render(<LanSyncPanel spaceInitialized />)
    await waitFor(() =>
      expect(
        (screen.getByTestId('lan-open-join-btn') as HTMLButtonElement).disabled,
      ).toBe(false),
    )

    fireEvent.click(screen.getByTestId('lan-open-join-btn'))
    fireEvent.change(screen.getByTestId('lan-join-addr-input'), {
      target: { value: '192.168.1.40:47890' },
    })
    fireEvent.change(screen.getByTestId('lan-join-pin-input'), {
      target: { value: '654321' },
    })
    fireEvent.click(screen.getByTestId('lan-join-submit-btn'))
    await waitFor(() => expect(screen.getByTestId('lan-sas-confirm-btn')).toBeTruthy())

    const confirmBtn = screen.getByTestId('lan-sas-confirm-btn')
    confirmBtn.focus()
    fireEvent.click(confirmBtn)

    await waitFor(() => expect(screen.getByTestId('lan-sas-waiting-peer')).toBeTruthy())
    expect(screen.getByTestId('lan-sas-waiting-peer').textContent).toContain(
      '正在等待对端确认配对',
    )
    expect(confirmBtn.getAttribute('aria-disabled')).toBe('true')
    expect(document.activeElement).not.toBe(document.body)

    await act(async () => {
      resolveConfirm({
        peer: samplePeer({ displayName: 'Confirm-Peer' }),
        lanConfigEpoch: 2,
      })
      await Promise.resolve()
    })
    await waitFor(() =>
      expect(screen.getByTestId('lan-panel-notice').textContent).toContain(
        '已完成配对并添加设备「Confirm-Peer」。',
      ),
    )
  })

  it('[M-1/M-2] 未启用时禁用配对与同步；64 条满额时禁用已发现行的填入配对；store 锁屏切换清空草稿', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'lan_sync_status') {
        return sampleStatus({
          config: {
            enabled: false,
            autoSync: true,
            listenPort: 47890,
            allowLoopbackTest: false,
          },
          discoveredPeers: [
            {
              addr: '192.168.1.50:47890',
              sourceIp: '192.168.1.50',
              tcpPort: 47890,
              pairingOpen: true,
              syncReady: true,
              lastSeenUnixMs: 1_790_000_000_000,
            },
          ],
          peers: [samplePeer()],
        })
      }
      return undefined
    })

    const { unmount } = render(<LanSyncPanel spaceInitialized />)
    await waitFor(() => expect(screen.getByTestId('lan-enable-first-hint')).toBeTruthy())
    expect(
      (screen.getByTestId('lan-start-pairing-btn') as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(
      (screen.getByTestId('lan-open-join-btn') as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(
      (screen.getByTestId('lan-sync-all-btn') as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(
      (screen.getByTestId('lan-discovered-pair-192.168.1.50:47890') as HTMLButtonElement)
        .disabled,
    ).toBe(true)

    fireEvent.click(screen.getByTestId('lan-enabled-toggle'))
    expect(screen.getByTestId('lan-unsaved-config-hint')).toBeTruthy()
    unmount()

    // 64 条满额 + enabled=true 时，已发现行「填入配对」也应禁用；store locked: false -> true 清空草稿
    const peers64 = Array.from({ length: MAX_LAN_PEERS_COUNT }, (_, idx) =>
      samplePeer({
        deviceId: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
        displayName: `Peer-${idx + 1}`,
      }),
    )
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'lan_sync_status') {
        return sampleStatus({
          config: {
            enabled: true,
            autoSync: true,
            listenPort: 47890,
            allowLoopbackTest: false,
          },
          discoveredPeers: [
            {
              addr: '192.168.1.50:47890',
              sourceIp: '192.168.1.50',
              tcpPort: 47890,
              pairingOpen: true,
              syncReady: true,
              lastSeenUnixMs: 1_790_000_000_000,
            },
          ],
          peers: peers64,
        })
      }
      return undefined
    })

    render(<LanSyncPanel spaceInitialized />)
    await waitFor(() => expect(screen.getByTestId('lan-peers-full-banner')).toBeTruthy())
    expect(
      (screen.getByTestId('lan-discovered-pair-192.168.1.50:47890') as HTMLButtonElement)
        .disabled,
    ).toBe(true)

    fireEvent.change(screen.getByTestId('lan-manual-addr-input'), {
      target: { value: '192.168.1.88:47890' },
    })
    act(() => {
      const prev = useAppLockStore.getState().status!
      useAppLockStore.setState({ status: { ...prev, locked: true } })
    })
    expect(
      (screen.getByTestId('lan-manual-addr-input') as HTMLInputElement).value,
    ).toBe('')
  })
})
