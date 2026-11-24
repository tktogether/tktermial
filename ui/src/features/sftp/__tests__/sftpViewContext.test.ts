//! SFTP 视图上下文 store 测试（F3 Task 1，TDD）：
//!
//! - 键为 contextKey（主窗 `${tabId}:${activePaneId}`、popout
//!   `popout:${sessionId}`），缺省/空串归入 `default`；
//! - 字段 localPath/localSort/localScrollTop/remotePath/remoteSort/
//!   remoteScrollTop；未写字段读取默认（无路径、名称升序、滚动 0）；
//! - 写入按 contextKey 合并，不同键互不影响；清理只作用于目标键；
//! - 纯内存：不写 localStorage，不跨窗口/重启持久化。

import { beforeEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_CONTEXT_KEY,
  DEFAULT_SFTP_VIEW_CONTEXT,
  clearSftpViewContext,
  getSftpViewContext,
  updateSftpViewContext,
  useSftpViewContextStore,
} from '../sftpViewContext'

beforeEach(() => {
  useSftpViewContextStore.getState().reset()
  window.localStorage.clear()
})

describe('sftpViewContext：默认值与键归一化', () => {
  it('未写入的键读取默认上下文：无本地/远端路径、名称升序、滚动 0', () => {
    const view = getSftpViewContext('tab-1:pane-1')
    expect(view).toBe(DEFAULT_SFTP_VIEW_CONTEXT)
    expect(view.localPath).toBeUndefined()
    expect(view.remotePath).toBeUndefined()
    expect(view.localSort).toEqual({ key: 'name', direction: 'asc' })
    expect(view.remoteSort).toEqual({ key: 'name', direction: 'asc' })
    expect(view.localScrollTop).toBe(0)
    expect(view.remoteScrollTop).toBe(0)
  })

  it('contextKey 缺省/空串/null 归入 default，与显式 default 为同一上下文', () => {
    updateSftpViewContext(undefined, { localPath: '/tmp/work' })
    expect(getSftpViewContext(DEFAULT_CONTEXT_KEY).localPath).toBe('/tmp/work')
    expect(getSftpViewContext().localPath).toBe('/tmp/work')
    expect(getSftpViewContext('').localPath).toBe('/tmp/work')
    expect(getSftpViewContext(null).localPath).toBe('/tmp/work')
    // 独立键不受 default 写入影响。
    expect(getSftpViewContext('tab-1:pane-1').localPath).toBeUndefined()
  })
})

describe('sftpViewContext：读写与隔离', () => {
  it('按 contextKey 合并写入；未写字段保持默认，先写字段不被后续写入清空', () => {
    updateSftpViewContext('tab-1:pane-1', {
      localPath: '/home/user/docs',
      localSort: { key: 'mtime', direction: 'desc' },
      localScrollTop: 120,
    })
    updateSftpViewContext('tab-1:pane-1', { remotePath: '/var/log' })

    const view = getSftpViewContext('tab-1:pane-1')
    expect(view.localPath).toBe('/home/user/docs')
    expect(view.localSort).toEqual({ key: 'mtime', direction: 'desc' })
    expect(view.localScrollTop).toBe(120)
    expect(view.remotePath).toBe('/var/log')
    expect(view.remoteSort).toEqual({ key: 'name', direction: 'asc' })
    expect(view.remoteScrollTop).toBe(0)
  })

  it('不同 contextKey（页签/pane/popout）互不影响', () => {
    updateSftpViewContext('tab-a:pane-1', {
      localPath: '/a/local',
      remotePath: '/a/remote',
      remoteScrollTop: 10,
    })
    updateSftpViewContext('tab-a:pane-2', {
      localPath: '/b/local',
      remotePath: '/b/remote',
      remoteScrollTop: 20,
    })
    updateSftpViewContext('popout:42', {
      localPath: '/pop/local',
      remotePath: '/pop/remote',
      remoteScrollTop: 30,
    })

    expect(getSftpViewContext('tab-a:pane-1')).toMatchObject({
      localPath: '/a/local',
      remotePath: '/a/remote',
      remoteScrollTop: 10,
    })
    expect(getSftpViewContext('tab-a:pane-2')).toMatchObject({
      localPath: '/b/local',
      remotePath: '/b/remote',
      remoteScrollTop: 20,
    })
    expect(getSftpViewContext('popout:42')).toMatchObject({
      localPath: '/pop/local',
      remotePath: '/pop/remote',
      remoteScrollTop: 30,
    })
  })

  it('clear 只清目标键；reset 清空全部上下文', () => {
    updateSftpViewContext('tab-a:pane-1', { localPath: '/a' })
    updateSftpViewContext('tab-a:pane-2', { localPath: '/b' })

    clearSftpViewContext('tab-a:pane-1')
    expect(getSftpViewContext('tab-a:pane-1')).toBe(DEFAULT_SFTP_VIEW_CONTEXT)
    expect(getSftpViewContext('tab-a:pane-2').localPath).toBe('/b')

    useSftpViewContextStore.getState().reset()
    expect(getSftpViewContext('tab-a:pane-2')).toBe(DEFAULT_SFTP_VIEW_CONTEXT)
    expect(useSftpViewContextStore.getState().contexts).toEqual({})
  })

  it('纯内存：写入不产生 localStorage 键', () => {
    updateSftpViewContext('tab-a:pane-1', {
      localPath: '/a',
      remotePath: '/b',
      localScrollTop: 5,
      remoteScrollTop: 6,
    })
    expect(window.localStorage.length).toBe(0)
  })
})