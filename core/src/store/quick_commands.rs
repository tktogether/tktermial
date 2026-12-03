//! 快捷命令独立存储。
//!
//! 与书签/分组不同，快捷命令使用独立文件 `quick_commands.json`：
//! `{"schema_version": 1, "commands": [{id,name,command,description?,sort_order}]}`。
//! 不与 `StoreDoc` 共用文档，避免命令文本与台账数据互相影响。
//!
//! 落盘语义（与书签/分组一致）：
//! - 同目录唯一临时文件（进程 id + 进程内序号）`create_new` 写入并 `sync_all`，
//!   再 rename 覆盖目标；失败不留下 `.tmp`，旧文件保持原样。
//! - 同进程内同一路径的 store 共享一份内存文档与同一把写锁（单写者），
//!   `upsert`/`delete`/`reorder` 在锁内校验、修改并在失败时回滚内存。
//! - 文件缺失视为空文档；JSON 无法解析或版本 1 内容不合法时，原文件原样
//!   重命名为 `<文件名>.bak-<unix_ms>`（冲突追加 `-<n>`）并以空列表继续，
//!   恢复通知由 [`QuickCommandStore::status`] 提供；隔离重命名失败时同样以
//!   空列表继续，但标记只读并返回 `quarantine_failed` 通知，不阻塞启动。
//! - `schema_version` 大于当前支持版本时以只读状态加载：`list` 返回空列表，
//!   所有写入返回 [`QuickCommandStoreError::ReadOnly`]；不隔离、不覆写原文件。
//! - 缺少 `schema_version` 按 1 处理。
//! - 命令文本写入前去除末尾所有 CR/LF（保留内部换行）；发送层统一追加 `\r`。
//! - 进程异常终止可能遗留同目录 `.tmp`；后续写入使用新的唯一临时名，不复用、
//!   不自动清理。应用为单实例桌面程序，本层只做进程内单写者锁，不实现跨进程锁。

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::write_bytes_atomic;
use crate::model::QuickCommand;

/// 当前存储文档版本。
pub const QUICK_COMMANDS_SCHEMA_VERSION: u32 = 1;
/// 快捷命令总条数上限。
pub const MAX_QUICK_COMMANDS: usize = 200;
/// 名称最大字符数（Unicode chars）。
pub const MAX_QUICK_COMMAND_NAME_CHARS: usize = 100;
/// 命令文本最大字符数（Unicode chars）。
pub const MAX_QUICK_COMMAND_CHARS: usize = 8000;
/// 描述最大字符数（Unicode chars）。
pub const MAX_QUICK_COMMAND_DESCRIPTION_CHARS: usize = 500;

/// 快捷命令校验错误：结构化字段供命令层/界面映射，不包含命令正文。
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum QuickCommandValidationError {
    /// 名称 trim 后为空。
    #[error("quick command name must not be empty")]
    EmptyName,
    /// 命令 trim 后为空。
    #[error("quick command command must not be empty")]
    EmptyCommand,
    /// 名称超过 100 个字符。
    #[error("quick command name exceeds {max} characters (got {actual})")]
    NameTooLong { actual: usize, max: usize },
    /// 命令超过 8000 个字符。
    #[error("quick command command exceeds {max} characters (got {actual})")]
    CommandTooLong { actual: usize, max: usize },
    /// 描述超过 500 个字符。
    #[error("quick command description exceeds {max} characters (got {actual})")]
    DescriptionTooLong { actual: usize, max: usize },
    /// 条目数超过 200。
    #[error("quick commands are limited to {max} entries (got {actual})")]
    TooManyCommands { actual: usize, max: usize },
    /// id 在同一文档内重复。
    #[error("duplicate quick command id: {id}")]
    DuplicateId { id: Uuid },
    /// 名称（trim 后）与既有条目重复。
    #[error("duplicate quick command name: {name}")]
    DuplicateName { name: String },
    /// 重排 id 集合与当前集合不完全一致。
    #[error(
        "reorder ids must match the stored set exactly \
         (expected {expected}, got {actual}, missing {missing}, unknown {unknown}, duplicate {duplicate})"
    )]
    ReorderMismatch {
        expected: usize,
        actual: usize,
        missing: usize,
        unknown: usize,
        duplicate: usize,
    },
}

impl QuickCommandValidationError {
    /// 稳定错误码（前端映射文案/测试断言用；与 Display 分离）。
    pub fn code(&self) -> &'static str {
        match self {
            Self::EmptyName => "empty_name",
            Self::EmptyCommand => "empty_command",
            Self::NameTooLong { .. } => "name_too_long",
            Self::CommandTooLong { .. } => "command_too_long",
            Self::DescriptionTooLong { .. } => "description_too_long",
            Self::TooManyCommands { .. } => "too_many",
            Self::DuplicateId { .. } => "duplicate_id",
            Self::DuplicateName { .. } => "duplicate_name",
            Self::ReorderMismatch { .. } => "reorder_mismatch",
        }
    }
}

/// 快捷命令存储错误。
#[derive(Debug, thiserror::Error)]
pub enum QuickCommandStoreError {
    /// 文件读写失败（旧文件保持原样）。
    #[error("store io error: {0}")]
    Io(#[from] std::io::Error),
    /// 文件内容无法解析（损坏）；加载路径会隔离并以空列表继续，此变体保留
    /// 给显式解析/诊断调用，保证命令层错误码契约完整。
    #[error("quick commands file is corrupt: {0}")]
    Corrupt(serde_json::Error),
    /// 文档版本号不是任何已定义版本（例如 0）。
    #[error("quick commands file schema version {found} is invalid")]
    InvalidSchema { found: u32 },
    /// 序列化内存文档失败（正常不可达）。
    #[error("quick commands file encoding failed: {0}")]
    Encode(serde_json::Error),
    /// 文件版本高于当前支持版本：只读，不隔离、不覆写。
    #[error(
        "quick commands file schema version {found} is newer than supported version \
         {supported}; the file is read-only"
    )]
    ReadOnly { found: u32, supported: u32 },
    /// 损坏文件隔离重命名失败：只读，原文件保持原位，不阻塞启动。
    #[error("quick commands file is read-only because corruption quarantine failed")]
    QuarantineFailed,
    /// 输入校验失败（未写盘）。
    #[error(transparent)]
    Invalid(#[from] QuickCommandValidationError),
}

/// 快捷命令文件损坏通知：隔离成功时含备份文件名/路径；隔离失败时标记
/// `quarantine_failed` 且不带路径。文件内容不进入通知。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickCommandsCorruptionNotice {
    /// 数据目录下的备份文件名（隔离成功时）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backup_file: Option<String>,
    /// 备份文件完整路径（隔离成功时；供“在资源管理器中显示”）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backup_path: Option<String>,
    /// 损坏文件无法重命名隔离时为 true；此时原文件保持原位。
    pub quarantine_failed: bool,
}

/// 快捷命令存储状态（IPC 状态快照，不改变 list 的数组契约）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickCommandsStatus {
    /// 当前文档版本（未来版本只读时为磁盘上的版本号）。
    pub schema_version: u32,
    /// 是否禁止编辑：未来版本或损坏隔离失败均为 true。
    pub read_only: bool,
    /// 启动时损坏隔离通知；未发生损坏时为 None。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub corruption_notice: Option<QuickCommandsCorruptionNotice>,
}

/// 快捷命令存储文档（独立于书签/分组的 `StoreDoc`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct QuickCommandsDoc {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    #[serde(default)]
    pub commands: Vec<QuickCommand>,
}

impl Default for QuickCommandsDoc {
    fn default() -> Self {
        Self {
            schema_version: QUICK_COMMANDS_SCHEMA_VERSION,
            commands: Vec::new(),
        }
    }
}

fn default_schema_version() -> u32 {
    QUICK_COMMANDS_SCHEMA_VERSION
}

/// 只读取版本号：先于完整反序列化判断未来版本，避免因未来版本字段形态
/// 不同而误判为损坏并隔离。
#[derive(Deserialize)]
struct VersionProbe {
    #[serde(default)]
    schema_version: Option<u32>,
}

/// 归一化命令文本：去除末尾所有 CR/LF，保留内部换行。发送层在发送前统一
/// 追加单个 `\r`（本层只负责存储形态，不追加换行）。
fn normalized_command_text(command: &str) -> &str {
    command.trim_end_matches(['\r', '\n'])
}

/// 校验单条快捷命令（名称/命令非空，长度按 Unicode chars 计）。
///
/// 名称与命令的“非空”按 trim 后判断，但保存原文不裁剪；命令长度按去除
/// 末尾 CR/LF 后的归一化文本计算；描述不要求非空。
pub fn validate_quick_command(command: &QuickCommand) -> Result<(), QuickCommandValidationError> {
    if command.name.trim().is_empty() {
        return Err(QuickCommandValidationError::EmptyName);
    }
    let name_len = command.name.chars().count();
    if name_len > MAX_QUICK_COMMAND_NAME_CHARS {
        return Err(QuickCommandValidationError::NameTooLong {
            actual: name_len,
            max: MAX_QUICK_COMMAND_NAME_CHARS,
        });
    }
    let command_text = normalized_command_text(&command.command);
    if command_text.trim().is_empty() {
        return Err(QuickCommandValidationError::EmptyCommand);
    }
    let command_len = command_text.chars().count();
    if command_len > MAX_QUICK_COMMAND_CHARS {
        return Err(QuickCommandValidationError::CommandTooLong {
            actual: command_len,
            max: MAX_QUICK_COMMAND_CHARS,
        });
    }
    if let Some(description) = &command.description {
        let description_len = description.chars().count();
        if description_len > MAX_QUICK_COMMAND_DESCRIPTION_CHARS {
            return Err(QuickCommandValidationError::DescriptionTooLong {
                actual: description_len,
                max: MAX_QUICK_COMMAND_DESCRIPTION_CHARS,
            });
        }
    }
    Ok(())
}

/// 校验整个快捷命令集合：逐条字段、总条数、id 唯一、名称（trim 后）唯一。
pub fn validate_quick_commands(
    commands: &[QuickCommand],
) -> Result<(), QuickCommandValidationError> {
    if commands.len() > MAX_QUICK_COMMANDS {
        return Err(QuickCommandValidationError::TooManyCommands {
            actual: commands.len(),
            max: MAX_QUICK_COMMANDS,
        });
    }
    let mut ids = HashSet::with_capacity(commands.len());
    let mut names = HashSet::with_capacity(commands.len());
    for command in commands {
        validate_quick_command(command)?;
        if !ids.insert(command.id) {
            return Err(QuickCommandValidationError::DuplicateId { id: command.id });
        }
        if !names.insert(command.name.trim().to_owned()) {
            return Err(QuickCommandValidationError::DuplicateName {
                name: command.name.trim().to_owned(),
            });
        }
    }
    Ok(())
}

/// 按当前顺序写入 0 起始连续 `sort_order`。
fn normalize_sort_order(commands: &mut [QuickCommand]) {
    for (index, command) in commands.iter_mut().enumerate() {
        command.sort_order = index as u32;
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ReadOnlyReason {
    /// 文件版本高于支持版本（`found` 为磁盘版本）。
    FutureSchema(u32),
    /// 损坏文件隔离重命名失败，原文件保持原位。
    QuarantineFailed,
}

#[derive(Default)]
struct State {
    doc: QuickCommandsDoc,
    /// 只读原因；`Some` 时所有写入返回只读错误。
    read_only: Option<ReadOnlyReason>,
    corruption_notice: Option<QuickCommandsCorruptionNotice>,
}

type SharedState = Arc<Mutex<State>>;

/// 路径 → 共享状态（Weak：全部实例释放后条目消失）。同路径加载复用同一份
/// 内存文档，写锁即单写者锁。
static SHARED_STATES: OnceLock<Mutex<HashMap<PathBuf, Weak<Mutex<State>>>>> = OnceLock::new();

/// 快捷命令存储：独立文档、同进程单写者、变更后立即原子落盘。
pub struct QuickCommandStore {
    path: PathBuf,
    state: SharedState,
}

impl QuickCommandStore {
    /// 从 `path` 加载。
    ///
    /// - 文件缺失：空文档；
    /// - 损坏：原样隔离为 `<文件名>.bak-<unix_ms>`，空列表 + 损坏通知；
    ///   隔离重命名失败也继续启动，改为只读 + `quarantine_failed` 通知；
    /// - 未来版本：只读状态，不隔离、不覆写；
    /// - 同进程内同路径重复加载复用同一份内存状态。
    pub fn load(path: &Path) -> Result<Self, QuickCommandStoreError> {
        let registry = SHARED_STATES.get_or_init(|| Mutex::new(HashMap::new()));
        let mut registry = registry.lock().expect("quick command registry poisoned");
        if let Some(weak) = registry.get(path)
            && let Some(state) = weak.upgrade()
        {
            return Ok(Self {
                path: path.to_path_buf(),
                state,
            });
        }
        let state: SharedState = Arc::new(Mutex::new(load_state(path)?));
        registry.insert(path.to_path_buf(), Arc::downgrade(&state));
        Ok(Self {
            path: path.to_path_buf(),
            state,
        })
    }

    /// 全部快捷命令，按 `sort_order` 升序（未来版本只读时为空列表）。
    pub fn list(&self) -> Vec<QuickCommand> {
        let state = self
            .state
            .lock()
            .expect("quick command store lock poisoned");
        let mut commands = state.doc.commands.clone();
        commands.sort_by_key(|command| command.sort_order);
        commands
    }

    /// 新增或按 id 覆盖快捷命令，并立即原子落盘。
    ///
    /// `sort_order` 由存储维护：新条目追加到末尾；更新保留原位置。写盘失败
    /// 时回滚内存并返回 `Err`（错误即“未应用”）。校验失败不写盘。
    pub fn upsert(&self, mut command: QuickCommand) -> Result<(), QuickCommandStoreError> {
        let mut state = self
            .state
            .lock()
            .expect("quick command store lock poisoned");
        ensure_writable(&state)?;

        // CRLF 归一：末尾所有 CR/LF 不进入存储，内部换行保留；发送层统一
        // 追加 `\r`（Task 3）。
        command.command = normalized_command_text(&command.command).to_owned();
        let mut next = state.doc.commands.clone();
        match next.iter_mut().find(|item| item.id == command.id) {
            Some(existing) => {
                command.sort_order = existing.sort_order;
                *existing = command;
            }
            None => {
                command.sort_order = next.len() as u32;
                next.push(command);
            }
        }
        validate_quick_commands(&next)?;
        normalize_sort_order(&mut next);

        let previous = std::mem::replace(&mut state.doc.commands, next);
        if let Err(error) = write_doc_atomic(&self.path, &state.doc) {
            state.doc.commands = previous;
            return Err(error);
        }
        Ok(())
    }

    /// 按 id 删除快捷命令并立即原子落盘；id 不存在时为无操作（不写盘）。
    /// 删除后 `sort_order` 连续化；写盘失败回滚内存。
    pub fn delete(&self, id: Uuid) -> Result<(), QuickCommandStoreError> {
        let mut state = self
            .state
            .lock()
            .expect("quick command store lock poisoned");
        ensure_writable(&state)?;
        let Some(position) = state
            .doc
            .commands
            .iter()
            .position(|command| command.id == id)
        else {
            return Ok(());
        };
        let previous = state.doc.commands.clone();
        state.doc.commands.remove(position);
        normalize_sort_order(&mut state.doc.commands);
        if let Err(error) = write_doc_atomic(&self.path, &state.doc) {
            state.doc.commands = previous;
            return Err(error);
        }
        Ok(())
    }

    /// 按给定 id 顺序重排并立即原子落盘。
    ///
    /// `ids` 必须与当前 id 集合完全一致（无缺失、无未知、无重复），否则
    /// 返回 [`QuickCommandValidationError::ReorderMismatch`] 且不写盘；
    /// 成功后 `sort_order` 为 0 起始连续编号。顺序未变化时不写盘。
    pub fn reorder(&self, ids: &[Uuid]) -> Result<(), QuickCommandStoreError> {
        let mut state = self
            .state
            .lock()
            .expect("quick command store lock poisoned");
        ensure_writable(&state)?;

        let expected = state.doc.commands.len();
        let current: HashSet<Uuid> = state.doc.commands.iter().map(|item| item.id).collect();
        let mut seen = HashSet::with_capacity(ids.len());
        let mut duplicate = 0usize;
        for id in ids {
            if !seen.insert(*id) {
                duplicate += 1;
            }
        }
        let unknown = ids.iter().filter(|id| !current.contains(id)).count();
        let missing = current.iter().filter(|id| !seen.contains(id)).count();
        if duplicate > 0 || unknown > 0 || missing > 0 || ids.len() != expected {
            return Err(QuickCommandValidationError::ReorderMismatch {
                expected,
                actual: ids.len(),
                missing,
                unknown,
                duplicate,
            }
            .into());
        }

        if state
            .doc
            .commands
            .iter()
            .map(|item| item.id)
            .eq(ids.iter().copied())
        {
            return Ok(());
        }

        let mut remaining: HashMap<Uuid, QuickCommand> = state
            .doc
            .commands
            .iter()
            .cloned()
            .map(|item| (item.id, item))
            .collect();
        let mut next: Vec<QuickCommand> = ids
            .iter()
            .map(|id| {
                remaining
                    .remove(id)
                    .expect("reorder id set verified before reordering")
            })
            .collect();
        normalize_sort_order(&mut next);

        let previous = std::mem::replace(&mut state.doc.commands, next);
        if let Err(error) = write_doc_atomic(&self.path, &state.doc) {
            state.doc.commands = previous;
            return Err(error);
        }
        Ok(())
    }

    /// 将当前内存文档整体校验后原子落盘（写入前再次归一化命令末尾 CR/LF）。
    pub fn save(&self) -> Result<(), QuickCommandStoreError> {
        let mut state = self
            .state
            .lock()
            .expect("quick command store lock poisoned");
        ensure_writable(&state)?;
        for command in &mut state.doc.commands {
            command.command = normalized_command_text(&command.command).to_owned();
        }
        validate_quick_commands(&state.doc.commands)?;
        write_doc_atomic(&self.path, &state.doc)
    }

    /// 快捷命令状态快照（IPC 单一状态入口）：版本、只读标记与损坏通知。
    pub fn status(&self) -> QuickCommandsStatus {
        let state = self
            .state
            .lock()
            .expect("quick command store lock poisoned");
        QuickCommandsStatus {
            schema_version: state.doc.schema_version,
            read_only: state.read_only.is_some(),
            corruption_notice: state.corruption_notice.clone(),
        }
    }

    /// 当前文档的 `schema_version`（未来版本只读时为磁盘上的版本号）。
    pub fn schema_version(&self) -> u32 {
        self.state
            .lock()
            .expect("quick command store lock poisoned")
            .doc
            .schema_version
    }

    /// 文件是否为只读状态（未来版本或损坏隔离失败）。
    pub fn is_read_only(&self) -> bool {
        self.state
            .lock()
            .expect("quick command store lock poisoned")
            .read_only
            .is_some()
    }
}

fn ensure_writable(state: &State) -> Result<(), QuickCommandStoreError> {
    match state.read_only {
        Some(ReadOnlyReason::FutureSchema(found)) => Err(QuickCommandStoreError::ReadOnly {
            found,
            supported: QUICK_COMMANDS_SCHEMA_VERSION,
        }),
        Some(ReadOnlyReason::QuarantineFailed) => Err(QuickCommandStoreError::QuarantineFailed),
        None => Ok(()),
    }
}

fn load_state(path: &Path) -> Result<State, QuickCommandStoreError> {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(State::default());
        }
        Err(error) => return Err(error.into()),
    };

    // 先只解析版本：未来版本可能改变 commands 形态，不能据此判定损坏。
    let version = match serde_json::from_slice::<VersionProbe>(&bytes) {
        Ok(probe) => probe
            .schema_version
            .unwrap_or(QUICK_COMMANDS_SCHEMA_VERSION),
        Err(_) => return Ok(quarantine(path)),
    };
    if version > QUICK_COMMANDS_SCHEMA_VERSION {
        return Ok(State {
            doc: QuickCommandsDoc {
                schema_version: version,
                commands: Vec::new(),
            },
            read_only: Some(ReadOnlyReason::FutureSchema(version)),
            corruption_notice: None,
        });
    }
    // 0 不是任何已定义版本，按损坏隔离（不把未知旧格式当作空文档覆盖）。
    if version == 0 {
        return Ok(quarantine(path));
    }

    let mut doc = match serde_json::from_slice::<QuickCommandsDoc>(&bytes) {
        Ok(doc) => doc,
        Err(_) => return Ok(quarantine(path)),
    };
    doc.schema_version = QUICK_COMMANDS_SCHEMA_VERSION;
    for command in &mut doc.commands {
        command.command = normalized_command_text(&command.command).to_owned();
    }
    if validate_quick_commands(&doc.commands).is_err() {
        return Ok(quarantine(path));
    }
    doc.commands.sort_by_key(|command| command.sort_order);
    normalize_sort_order(&mut doc.commands);
    Ok(State {
        doc,
        read_only: None,
        corruption_notice: None,
    })
}

/// 隔离损坏文件：原样重命名为 `<文件名>.bak-<unix_ms>`（冲突追加 `-<n>`，
/// 不覆盖既有备份）。
///
/// 隔离成功：空文档 + 备份通知，可写。隔离失败（重命名错误）：空文档 +
/// 只读 + `quarantine_failed` 通知，原文件保持原位；两种情况都不阻塞启动。
fn quarantine(path: &Path) -> State {
    match isolate_corrupt_file(path) {
        Ok(backup_file) => State {
            doc: QuickCommandsDoc::default(),
            read_only: None,
            corruption_notice: Some(QuickCommandsCorruptionNotice {
                backup_path: Some(
                    path.with_file_name(&backup_file)
                        .to_string_lossy()
                        .into_owned(),
                ),
                backup_file: Some(backup_file),
                quarantine_failed: false,
            }),
        },
        Err(_) => State {
            doc: QuickCommandsDoc::default(),
            read_only: Some(ReadOnlyReason::QuarantineFailed),
            corruption_notice: Some(QuickCommandsCorruptionNotice {
                backup_file: None,
                backup_path: None,
                quarantine_failed: true,
            }),
        },
    }
}

fn isolate_corrupt_file(path: &Path) -> std::io::Result<String> {
    let unix_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let name = unique_backup_file_name(path, &unix_ms.to_string())?;
    std::fs::rename(path, path.with_file_name(&name))?;
    Ok(name)
}

/// 生成不与既有文件冲突的备份名 `<文件名>.bak-<base>`；冲突时追加 `-<n>`
/// （从 1 递增）。`base` 参数化以便测试固定时间戳下的冲突行为。
fn unique_backup_file_name(path: &Path, base: &str) -> std::io::Result<String> {
    let file_name = path.file_name().ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "quick commands path has no file name",
        )
    })?;
    let prefix = format!("{}.bak-", file_name.to_string_lossy());
    let mut suffix = base.to_owned();
    let mut attempt = 0u32;
    let name = loop {
        let candidate = format!("{prefix}{suffix}");
        if std::fs::symlink_metadata(path.with_file_name(&candidate)).is_err() {
            break candidate;
        }
        attempt += 1;
        suffix = format!("{base}-{attempt}");
    };
    Ok(name)
}

fn write_doc_atomic(path: &Path, doc: &QuickCommandsDoc) -> Result<(), QuickCommandStoreError> {
    let json = serde_json::to_string_pretty(doc).map_err(QuickCommandStoreError::Encode)?;
    write_bytes_atomic(path, json.as_bytes())?;
    Ok(())
}

#[cfg(test)]
mod backup_name_tests {
    use std::fs;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::*;

    fn temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock before epoch")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "tktermial-quick-commands-backup-{label}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    /// 同一时间戳的备份名已存在时依次追加 `-1`、`-2`，不覆盖既有备份。
    #[test]
    fn conflicting_backup_names_append_counter() {
        let dir = temp_dir("conflict");
        let path = dir.join("quick_commands.json");
        let base = "1234567890";
        let first = format!("quick_commands.json.bak-{base}");
        let second = format!("quick_commands.json.bak-{base}-1");
        fs::write(dir.join(&first), b"first").expect("seed first backup");

        assert_eq!(
            unique_backup_file_name(&path, base).expect("unique name"),
            second
        );
        assert_eq!(
            fs::read(dir.join(&first)).expect("first backup intact"),
            b"first",
            "命名不得覆盖既有备份"
        );

        fs::write(dir.join(&second), b"second").expect("seed second backup");
        assert_eq!(
            unique_backup_file_name(&path, base).expect("unique name"),
            format!("quick_commands.json.bak-{base}-2")
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
