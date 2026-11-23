//! Windows 本地 PTY 会话的进程围栏（Job Object）。
//!
//! 背景：ConPTY 由 `conhost.exe --headless` 承载，`portable-pty` 的
//! `ChildKiller::kill()` 只 `TerminateProcess` 直接子进程（shell），shell 拉起的
//! 孙进程仍挂在伪控制台上；随后 `ClosePseudoConsole` 可能长时间阻塞，应用退出
//! 时未关闭的 conhost 会变成孤儿并空转占满 CPU（Windows 控制台宿主的已知缺陷，
//! 参见 node-pty#965、turborepo#11829、neovim#38244）。
//!
//! 修复方式与工业界一致：每个本地会话建一个
//! `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` 的 Job Object，把 shell 子进程与
//! ConPTY 新建的 conhost 一并加入；会话关闭/应用退出时 TerminateJobObject
//! （句柄最后一次关闭时也会兜底终止），整棵进程树连同 conhost 一起回收。
//!
//! 非 Windows 平台为空实现（Unix PTY 无此问题，进程组/会话语义由内核处理）。

use std::io;

#[cfg(windows)]
use std::sync::Mutex;

/// 已收入某个会话围栏的 conhost PID（进程级登记）。
///
/// ConPTY 的 conhost 由 `CreatePseudoConsole` 异步拉起：若会话 A 的 conhost
/// 在 A 释放创建锁之后才出现，随后打开会话 B 的差分会把 A 的 conhost 误收进
/// B 的围栏，关闭 B 时错误终止 A 的终端。登记表保证每个 conhost 只归属
/// 最先观察到它的会话；WindowsJob 释放时归还。
#[cfg(windows)]
static CLAIMED_CONHOSTS: Mutex<Vec<u32>> = Mutex::new(Vec::new());

/// 本地 PTY 会话的 Job Object 句柄（Windows）；其他平台为空标记。
#[derive(Debug, Default)]
pub struct PtyJob {
    #[cfg(windows)]
    inner: Option<WindowsJob>,
}

#[cfg(windows)]
#[derive(Debug)]
struct WindowsJob {
    handle: std::os::windows::io::OwnedHandle,
    /// 已收入围栏的 conhost PID（诊断用）。
    conhosts: Vec<u32>,
}

impl PtyJob {
    /// 创建带 `KILL_ON_JOB_CLOSE` 的 Job Object（非 Windows 返回空实现）。
    pub fn create() -> io::Result<Self> {
        #[cfg(windows)]
        {
            WindowsJob::create().map(|job| Self { inner: Some(job) })
        }
        #[cfg(not(windows))]
        {
            Ok(Self::default())
        }
    }

    /// 把刚启动的 shell 子进程加入围栏。
    pub fn assign_child(&mut self, pid: u32) -> io::Result<()> {
        #[cfg(windows)]
        if let Some(job) = &self.inner {
            return job.assign_pid(pid);
        }
        let _ = pid;
        Ok(())
    }

    /// 把 ConPTY 在 `openpty` 之后新建的 conhost 子进程加入围栏。
    ///
    /// ConPTY 的 conhost 由 `CreatePseudoConsole` 异步拉起，可能晚于
    /// `spawn_command` 返回数毫秒；这里在创建锁内短暂轮询（上限 300ms），
    /// 确保本会话的 conhost 被收入围栏后才允许下一个会话快照/差分。
    /// 返回本次新收入的数量（诊断/测试用）。
    pub fn assign_new_conhosts(&mut self, before: &[u32]) -> usize {
        #[cfg(windows)]
        if let Some(job) = &mut self.inner {
            let mut assigned = 0usize;
            let deadline = std::time::Instant::now() + std::time::Duration::from_millis(300);
            loop {
                let fresh: Vec<u32> = conhost_children_of_self()
                    .into_iter()
                    .filter(|pid| !before.contains(pid))
                    .collect();
                let mut claimed = CLAIMED_CONHOSTS
                    .lock()
                    .expect("claimed conhost registry poisoned");
                for pid in fresh {
                    if claimed.contains(&pid) {
                        continue; // 已归属其他会话，不得抢占
                    }
                    match job.assign_pid(pid) {
                        Ok(()) => {
                            claimed.push(pid);
                            job.conhosts.push(pid);
                            assigned += 1;
                        }
                        Err(err) => {
                            log::warn!("pty job: assign conhost pid={pid} failed: {err}");
                        }
                    }
                }
                drop(claimed);
                if assigned > 0 || std::time::Instant::now() >= deadline {
                    return assigned;
                }
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
        }
        let _ = before;
        0
    }

    /// 终止围栏内全部进程（含 conhost 与孙进程）；幂等。
    pub fn terminate(&self) {
        #[cfg(windows)]
        if let Some(job) = &self.inner {
            job.terminate();
        }
    }

    /// 已收入围栏的 conhost 数量（诊断/测试用）。
    pub fn conhost_count(&self) -> usize {
        #[cfg(windows)]
        if let Some(job) = &self.inner {
            return job.conhosts.len();
        }
        0
    }

    /// 已收入围栏的 conhost PID 列表（诊断/回归测试用）。
    pub fn conhost_pids(&self) -> Vec<u32> {
        #[cfg(windows)]
        if let Some(job) = &self.inner {
            return job.conhosts.clone();
        }
        Vec::new()
    }
}

#[cfg(windows)]
impl Drop for WindowsJob {
    fn drop(&mut self) {
        // 会话结束归还登记，允许这些 PID 在回收后被后续会话重新识别。
        let mut claimed = CLAIMED_CONHOSTS
            .lock()
            .expect("claimed conhost registry poisoned");
        claimed.retain(|pid| !self.conhosts.contains(pid));
    }
}

/// 当前进程直接子进程中的 conhost.exe PID（Windows；其他平台为空）。
/// 用于在 `openpty` 前快照、启动后差分，避免误收其他会话的 conhost。
pub fn conhost_children_of_self() -> Vec<u32> {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
        use windows_sys::Win32::System::Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
            TH32CS_SNAPPROCESS,
        };
        use windows_sys::Win32::System::Threading::GetCurrentProcessId;

        let mut pids = Vec::new();
        unsafe {
            let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snapshot == INVALID_HANDLE_VALUE {
                return pids;
            }
            let mut entry = PROCESSENTRY32W {
                dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
                ..Default::default()
            };
            let self_pid = GetCurrentProcessId();
            let mut has_entry = Process32FirstW(snapshot, &mut entry) != 0;
            while has_entry {
                let name_len = entry
                    .szExeFile
                    .iter()
                    .position(|ch| *ch == 0)
                    .unwrap_or(entry.szExeFile.len());
                let name = String::from_utf16_lossy(&entry.szExeFile[..name_len]);
                if name.eq_ignore_ascii_case("conhost.exe") && entry.th32ParentProcessID == self_pid
                {
                    pids.push(entry.th32ProcessID);
                }
                has_entry = Process32NextW(snapshot, &mut entry) != 0;
            }
            CloseHandle(snapshot);
        }
        pids
    }
    #[cfg(not(windows))]
    {
        Vec::new()
    }
}

#[cfg(windows)]
impl WindowsJob {
    fn create() -> io::Result<Self> {
        use windows_sys::Win32::System::JobObjects::{
            CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
            SetInformationJobObject,
        };

        unsafe {
            let handle = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if handle.is_null() {
                return Err(io::Error::last_os_error());
            }
            let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let set = SetInformationJobObject(
                handle,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const core::ffi::c_void,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            if set == 0 {
                let err = io::Error::last_os_error();
                windows_sys::Win32::Foundation::CloseHandle(handle);
                return Err(err);
            }
            use std::os::windows::io::FromRawHandle;
            Ok(Self {
                handle: std::os::windows::io::OwnedHandle::from_raw_handle(
                    handle as std::os::windows::io::RawHandle,
                ),
                conhosts: Vec::new(),
            })
        }
    }

    fn assign_pid(&self, pid: u32) -> io::Result<()> {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;
        use windows_sys::Win32::System::Threading::{
            OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE,
        };

        unsafe {
            let process = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
            if process.is_null() {
                return Err(io::Error::last_os_error());
            }
            let assigned = AssignProcessToJobObject(
                self.handle.as_raw_handle() as windows_sys::Win32::Foundation::HANDLE,
                process,
            );
            CloseHandle(process);
            if assigned == 0 {
                return Err(io::Error::last_os_error());
            }
        }
        Ok(())
    }

    fn terminate(&self) {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::System::JobObjects::TerminateJobObject;

        unsafe {
            let _ = TerminateJobObject(
                self.handle.as_raw_handle() as windows_sys::Win32::Foundation::HANDLE,
                1,
            );
        }
    }
}
