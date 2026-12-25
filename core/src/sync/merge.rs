//! Phase 1b 合并与冲突引擎、SEC-1 `host-owned` 导入硬不变量与 TOTP 冻结校验。

use std::collections::HashSet;
use std::fmt;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use serde::{Deserialize, Serialize};
use uuid::Uuid;
use zeroize::{Zeroize, Zeroizing};

use crate::command_history::is_sensitive_command;
use crate::credential_target::CredentialTarget;
use crate::credentials::{CredError, Credential, CredentialKind, CredentialStore};
use crate::sync::model::{ConflictResolution, RecordId, RecordKind, Revision};
use crate::totp::{TotpAlgorithm, TotpConfig, decode_secret_b32, encode_secret_b32};
use crate::transfer_history::validate_history_key;

/// 合并引擎错误（全编译期固定短语，零秘密/零路径回显）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum MergeError {
    #[error("sync merge: host-owned credential forbids keep_both")]
    HostOwnedKeepBothForbidden,
    #[error("sync merge: invalid conflict resolution")]
    InvalidResolution,
    #[error("sync merge: setting tombstones are forbidden")]
    SettingTombstoneForbidden,
    #[error("sync merge: record id or kind mismatch")]
    RecordMismatch,
    #[error("sync merge: invalid totp payload")]
    InvalidTotp,
    #[error("sync merge: invalid credential payload")]
    InvalidCredentialPayload,
    #[error("sync merge: invalid transfer history key")]
    InvalidHistoryKey,
    #[error("sync merge: missing host-owned owner bookmark")]
    MissingOwnerBookmark,
    #[error("sync merge: credential store error")]
    CredentialStore,
}

impl From<CredError> for MergeError {
    fn from(_: CredError) -> Self {
        Self::CredentialStore
    }
}

/// 同步/快照加密载荷内的 TOTP 表示（冻结 `BASE32_NOPAD` + 小写算法名；`Debug` 脱敏）。
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TotpPayload {
    pub secret_b32: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issuer: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    pub algorithm: String,
    pub digits: u8,
    pub period: u32,
}

impl fmt::Debug for TotpPayload {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TotpPayload")
            .field("secret_b32", &"<redacted>")
            .field("algorithm", &self.algorithm)
            .field("digits", &self.digits)
            .field("period", &self.period)
            .finish()
    }
}

impl Drop for TotpPayload {
    fn drop(&mut self) {
        self.secret_b32.zeroize();
    }
}

impl TotpPayload {
    /// 从领域 [`TotpConfig`] 编码为冻结同步格式。
    pub fn from_config(cfg: &TotpConfig) -> Result<Self, MergeError> {
        let _ = cfg.validate().map_err(|_| MergeError::InvalidTotp)?;
        let secret_b32 = encode_secret_b32(&cfg.secret);
        Ok(Self {
            secret_b32: (*secret_b32).clone(),
            issuer: cfg.issuer.clone(),
            account: cfg.account.clone(),
            algorithm: String::from(cfg.algorithm.as_str()),
            digits: cfg.digits,
            period: cfg.period,
        })
    }

    /// 严格校验并解码为领域 [`TotpConfig`]（任一非法字段整条 fail-closed 拒收）。
    pub fn to_config(&self) -> Result<TotpConfig, MergeError> {
        let secret = decode_secret_b32(&self.secret_b32).map_err(|_| MergeError::InvalidTotp)?;
        let algorithm = match self.algorithm.as_str() {
            "sha1" => TotpAlgorithm::Sha1,
            "sha256" => TotpAlgorithm::Sha256,
            "sha512" => TotpAlgorithm::Sha512,
            _ => return Err(MergeError::InvalidTotp),
        };
        let cfg = TotpConfig {
            secret,
            issuer: self.issuer.clone(),
            account: self.account.clone(),
            algorithm,
            digits: self.digits,
            period: self.period,
        };
        let _ = cfg.validate().map_err(|_| MergeError::InvalidTotp)?;
        Ok(cfg)
    }
}

/// 同步/快照加密载荷内的凭证材料类型（`Debug` 脱敏）。
#[derive(Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum CredentialPayloadKind {
    Password { secret_b64: String },
    Key {
        pem_b64: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        passphrase_b64: Option<String>,
    },
}

impl fmt::Debug for CredentialPayloadKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Password { .. } => f.write_str("CredentialPayloadKind::Password(<redacted>)"),
            Self::Key { passphrase_b64, .. } => f
                .debug_struct("CredentialPayloadKind::Key")
                .field("pem", &"<redacted>")
                .field("has_passphrase", &passphrase_b64.is_some())
                .finish(),
        }
    }
}

impl Drop for CredentialPayloadKind {
    fn drop(&mut self) {
        match self {
            Self::Password { secret_b64 } => secret_b64.zeroize(),
            Self::Key {
                pem_b64,
                passphrase_b64,
            } => {
                pem_b64.zeroize();
                if let Some(pw) = passphrase_b64 {
                    pw.zeroize();
                }
            }
        }
    }
}

/// 同步/快照加密载荷内的凭证记录。
///
/// SEC-1 硬不变量：`remote_target_hint` 仅用于冲突/导入预览提示，导入写入 `vault.json` 时
/// **严禁**将其直接写入 `HostBinding.target`，必须强制调用 `HostBinding::legacy(owner_bookmark_id)`。
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CredentialPayload {
    pub id: Uuid,
    pub name: String,
    pub kind: CredentialPayloadKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub totp: Option<TotpPayload>,
    #[serde(default)]
    pub is_host_owned: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_bookmark_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_target_hint: Option<CredentialTarget>,
}

impl fmt::Debug for CredentialPayload {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CredentialPayload")
            .field("id", &self.id)
            .field("name", &self.name)
            .field("kind", &self.kind)
            .field("has_totp", &self.totp.is_some())
            .field("is_host_owned", &self.is_host_owned)
            .field("owner_bookmark_id", &self.owner_bookmark_id)
            .field("has_remote_target_hint", &self.remote_target_hint.is_some())
            .finish()
    }
}

impl CredentialPayload {
    /// 校验并转换为领域 [`Credential`]（含冻结 TOTP 校验）。
    pub fn to_credential(&self) -> Result<Credential, MergeError> {
        let kind = match &self.kind {
            CredentialPayloadKind::Password { secret_b64 } => {
                let raw = Zeroizing::new(
                    STANDARD
                        .decode(secret_b64.as_bytes())
                        .map_err(|_| MergeError::InvalidCredentialPayload)?,
                );
                CredentialKind::Password { secret: raw }
            }
            CredentialPayloadKind::Key {
                pem_b64,
                passphrase_b64,
            } => {
                let pem = Zeroizing::new(
                    STANDARD
                        .decode(pem_b64.as_bytes())
                        .map_err(|_| MergeError::InvalidCredentialPayload)?,
                );
                let passphrase = match passphrase_b64 {
                    Some(b64) => Some(Zeroizing::new(
                        STANDARD
                            .decode(b64.as_bytes())
                            .map_err(|_| MergeError::InvalidCredentialPayload)?,
                    )),
                    None => None,
                };
                CredentialKind::Key { pem, passphrase }
            }
        };
        let totp = match &self.totp {
            Some(t) => Some(t.to_config()?),
            None => None,
        };
        if self.is_host_owned && self.owner_bookmark_id.is_none() {
            return Err(MergeError::MissingOwnerBookmark);
        }
        Ok(Credential {
            id: self.id,
            name: self.name.clone(),
            kind,
            totp,
        })
    }
}

/// SEC-1 导入落地入口：将同步/快照来的 `host-owned` 凭证写入 `CredentialStore`，
/// 强制使用 `HostBinding::legacy(owner_bookmark_id)`（`target: None`、`LegacyUnconfirmed`、
/// `confirmed_at_unix_ms: None`），远端 `remote_target_hint` 仅留在预览提示。
pub fn apply_imported_host_owned_credential(
    store: &CredentialStore,
    payload: &CredentialPayload,
    replace_existing: bool,
) -> Result<(), MergeError> {
    if !payload.is_host_owned {
        return Err(MergeError::InvalidCredentialPayload);
    }
    let owner = payload
        .owner_bookmark_id
        .ok_or(MergeError::MissingOwnerBookmark)?;
    let cred = payload.to_credential()?;
    if replace_existing {
        store.replace_host_owned_unconfirmed(cred, owner)?;
    } else {
        let _ = store.add_host_owned_unconfirmed(cred, owner)?;
    }
    Ok(())
}

/// 返回指定记录类型允许的冲突裁决列表（`host-owned` 凭证与设置硬禁用 `keep_both`）。
pub fn allowed_resolutions_for(kind: RecordKind, is_host_owned: bool) -> Vec<ConflictResolution> {
    if (kind == RecordKind::Credential && is_host_owned) || kind == RecordKind::Setting {
        vec![ConflictResolution::KeepLocal, ConflictResolution::KeepRemote]
    } else {
        vec![
            ConflictResolution::KeepLocal,
            ConflictResolution::KeepRemote,
            ConflictResolution::KeepBoth,
        ]
    }
}

/// 严格校验一条冲突裁决是否合法（双层阻断 `host-owned` 凭证 `keep_both`）。
pub fn validate_conflict_resolution(
    kind: RecordKind,
    is_host_owned: bool,
    resolution: ConflictResolution,
) -> Result<(), MergeError> {
    if kind == RecordKind::Credential && is_host_owned && resolution == ConflictResolution::KeepBoth
    {
        return Err(MergeError::HostOwnedKeepBothForbidden);
    }
    if kind == RecordKind::Setting && resolution == ConflictResolution::KeepBoth {
        return Err(MergeError::InvalidResolution);
    }
    Ok(())
}

/// 合并引擎输入记录摘要。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MergeInputRecord {
    pub id: RecordId,
    pub kind: RecordKind,
    pub revision: Revision,
    pub content_hash: [u8; 32],
    pub deleted: bool,
    pub is_host_owned: bool,
    pub has_totp: bool,
    pub remote_target_hint: Option<String>,
    pub invalid_reason: Option<String>,
}

/// 合并生成的冲突详情。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct MergeConflict {
    pub record_id: RecordId,
    pub kind: RecordKind,
    pub local_revision: Revision,
    pub remote_revision: Revision,
    pub is_host_owned: bool,
    pub allowed_resolutions: Vec<ConflictResolution>,
    pub has_totp: bool,
    pub remote_target_hint: Option<String>,
    pub invalid_reason: Option<String>,
}

/// 单条记录合并决策输出。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum MergeOutcome {
    /// 幂等无操作（同 `content_hash` 且同 `deleted`）。
    NoOp,
    /// 采纳远端版本（首次并集新增或非凭证更大 revision 胜出）。
    AcceptRemote,
    /// 保留本地版本（本地非凭证 revision 更大）。
    KeepLocal,
    /// 必须交由用户裁决的冲突。
    Conflict(MergeConflict),
}

/// 执行单条记录合并。
///
/// 冻结规则：
/// - `Setting` 严禁墓碑；
/// - 首次同步（`local == None` 且 `is_first_sync`）取并集，绝不推断“本地缺失 = 删除”；
/// - 同 `content_hash` 且同 `deleted` 幂等无操作；
/// - 同 `revision` 不同 `content_hash` 或不同 `deleted`：全类型必出冲突；
/// - 凭证（`RecordKind::Credential`）绝不自动合并：内容不同必出冲突，`host-owned` 禁 `keep_both`；
/// - 非凭证记录较大 `revision` 胜出（含墓碑抑制）。
pub fn merge_record(
    local: Option<&MergeInputRecord>,
    remote: &MergeInputRecord,
    _is_first_sync: bool,
) -> Result<MergeOutcome, MergeError> {
    if remote.kind == RecordKind::Setting && remote.deleted {
        return Err(MergeError::SettingTombstoneForbidden);
    }
    let Some(local) = local else {
        // 本地缺失：首次并集或远端新增，直接采纳远端（绝不推断本地删除）。
        return Ok(MergeOutcome::AcceptRemote);
    };
    if local.id != remote.id || local.kind != remote.kind {
        return Err(MergeError::RecordMismatch);
    }
    if local.kind == RecordKind::Setting && local.deleted {
        return Err(MergeError::SettingTombstoneForbidden);
    }
    if local.content_hash == remote.content_hash && local.deleted == remote.deleted {
        return Ok(MergeOutcome::NoOp);
    }

    let is_host_owned = local.is_host_owned || remote.is_host_owned;
    let make_conflict = || {
        MergeOutcome::Conflict(MergeConflict {
            record_id: remote.id.clone(),
            kind: remote.kind,
            local_revision: local.revision,
            remote_revision: remote.revision,
            is_host_owned,
            allowed_resolutions: allowed_resolutions_for(remote.kind, is_host_owned),
            has_totp: local.has_totp || remote.has_totp,
            remote_target_hint: remote.remote_target_hint.clone(),
            invalid_reason: remote.invalid_reason.clone(),
        })
    };

    // 凭证绝不自动合并。
    if remote.kind == RecordKind::Credential {
        return Ok(make_conflict());
    }
    // 同 revision 不同内容：全类型必冲突。
    if local.revision == remote.revision {
        return Ok(make_conflict());
    }
    // 较大 revision 胜出（墓碑与非墓碑统一遵循 Lamport revision 偏序）。
    if remote.revision > local.revision {
        Ok(MergeOutcome::AcceptRemote)
    } else {
        Ok(MergeOutcome::KeepLocal)
    }
}

/// 命令历史同步准入过滤器（默认关闭 `sync_enabled == false` 且敏感命令一律跳过）。
pub fn should_sync_command_event(command: &str, sync_enabled: bool, is_sensitive: bool) -> bool {
    sync_enabled && !is_sensitive && !is_sensitive_command(command)
}

/// 传输历史事件准入校验（仅按 `history_key` 精确匹配墓碑 + `cleared_at_unix_ms` 防复活）。
pub fn should_accept_transfer_event(
    history_key: &str,
    finished_at_unix_ms: u64,
    cleared_at_unix_ms: Option<u64>,
    tombstones: &HashSet<String>,
) -> Result<bool, MergeError> {
    validate_history_key(history_key).map_err(|_| MergeError::InvalidHistoryKey)?;
    if let Some(cleared) = cleared_at_unix_ms
        && finished_at_unix_ms <= cleared
    {
        return Ok(false);
    }
    Ok(!tombstones.contains(history_key))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::credential_target::HostBindingState;
    use crate::credentials::CredentialStore;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn temp_vault_path(label: &str) -> std::path::PathBuf {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let id = SEQ.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "tk_sync_merge_vault_{label}_{}_{}.json",
            std::process::id(),
            id
        ))
    }

    fn rev(counter: u64, dev_byte: u8) -> Revision {
        Revision {
            counter,
            device_id: Uuid::from_bytes([dev_byte; 16]),
        }
    }

    fn sample_rec(
        id: &str,
        kind: RecordKind,
        r: Revision,
        hash_byte: u8,
        deleted: bool,
        is_host_owned: bool,
    ) -> MergeInputRecord {
        MergeInputRecord {
            id: String::from(id),
            kind,
            revision: r,
            content_hash: [hash_byte; 32],
            deleted,
            is_host_owned,
            has_totp: false,
            remote_target_hint: None,
            invalid_reason: None,
        }
    }

    #[test]
    fn first_sync_union_tombstone_and_setting_rules() {
        let bm_id = format!("bookmark:{}", Uuid::new_v4());
        let remote_new = sample_rec(&bm_id, RecordKind::Bookmark, rev(1, 2), 0xAA, false, false);
        assert_eq!(
            merge_record(None, &remote_new, true).unwrap(),
            MergeOutcome::AcceptRemote
        );

        // 同 content_hash 幂等。
        assert_eq!(
            merge_record(Some(&remote_new), &remote_new, false).unwrap(),
            MergeOutcome::NoOp
        );

        // 墓碑以更大 revision 胜出并抑制旧记录。
        let local_old = sample_rec(&bm_id, RecordKind::Bookmark, rev(1, 1), 0x01, false, false);
        let remote_tomb = sample_rec(&bm_id, RecordKind::Bookmark, rev(2, 2), 0x02, true, false);
        assert_eq!(
            merge_record(Some(&local_old), &remote_tomb, false).unwrap(),
            MergeOutcome::AcceptRemote
        );

        // 同 revision 不同 hash 必冲突。
        let conflict_remote = sample_rec(&bm_id, RecordKind::Bookmark, rev(1, 1), 0x02, false, false);
        assert!(matches!(
            merge_record(Some(&local_old), &conflict_remote, false).unwrap(),
            MergeOutcome::Conflict(_)
        ));

        // Setting 禁止墓碑。
        let setting_tomb = sample_rec("setting:theme", RecordKind::Setting, rev(1, 1), 0x03, true, false);
        assert_eq!(
            merge_record(None, &setting_tomb, false),
            Err(MergeError::SettingTombstoneForbidden)
        );

        // id 或 kind 不匹配拒绝合并。
        let other_id = sample_rec(&format!("bookmark:{}", Uuid::new_v4()), RecordKind::Bookmark, rev(2, 2), 0x09, false, false);
        assert_eq!(
            merge_record(Some(&local_old), &other_id, false),
            Err(MergeError::RecordMismatch)
        );
        let other_kind = sample_rec(&bm_id, RecordKind::Group, rev(2, 2), 0x09, false, false);
        assert_eq!(
            merge_record(Some(&local_old), &other_kind, false),
            Err(MergeError::RecordMismatch)
        );
    }

    #[test]
    fn credentials_never_auto_merge_and_host_owned_forbids_keep_both() {
        let cid = format!("credential:{}", Uuid::new_v4());
        let local_shared = sample_rec(&cid, RecordKind::Credential, rev(1, 1), 0x01, false, false);
        let remote_shared = sample_rec(&cid, RecordKind::Credential, rev(5, 2), 0x02, false, false);
        let out = merge_record(Some(&local_shared), &remote_shared, false).unwrap();
        match out {
            MergeOutcome::Conflict(c) => {
                assert!(!c.is_host_owned);
                assert!(c.allowed_resolutions.contains(&ConflictResolution::KeepBoth));
            }
            _ => panic!("credentials must never auto-merge"),
        }

        // host-owned 凭证冲突硬禁 keep_both！
        let local_ho = sample_rec(&cid, RecordKind::Credential, rev(1, 1), 0x01, false, true);
        let remote_ho = sample_rec(&cid, RecordKind::Credential, rev(9, 2), 0x02, false, true);
        let out_ho = merge_record(Some(&local_ho), &remote_ho, false).unwrap();
        match out_ho {
            MergeOutcome::Conflict(c) => {
                assert!(c.is_host_owned);
                assert_eq!(
                    c.allowed_resolutions,
                    vec![ConflictResolution::KeepLocal, ConflictResolution::KeepRemote]
                );
            }
            _ => panic!("host-owned credential must conflict"),
        }

        assert_eq!(
            validate_conflict_resolution(RecordKind::Credential, true, ConflictResolution::KeepBoth),
            Err(MergeError::HostOwnedKeepBothForbidden)
        );
        assert!(
            validate_conflict_resolution(RecordKind::Credential, true, ConflictResolution::KeepLocal)
                .is_ok()
        );
        assert!(
            validate_conflict_resolution(RecordKind::Credential, true, ConflictResolution::KeepRemote)
                .is_ok()
        );
    }

    #[test]
    fn sec1_import_forces_legacy_unconfirmed_and_rejects_invalid_totp() {
        let vault_path = temp_vault_path("sec1");
        let _ = std::fs::remove_file(&vault_path);
        let store = CredentialStore::create(&vault_path, "test-master-passphrase").unwrap();
        let owner = Uuid::new_v4();
        let cred_id = Uuid::new_v4();

        let payload = CredentialPayload {
            id: cred_id,
            name: String::from("prod-ssh"),
            kind: CredentialPayloadKind::Password {
                secret_b64: STANDARD.encode(b"super-secret"),
            },
            totp: Some(TotpPayload {
                secret_b32: String::from("JBSWY3DPEHPK3PXP"),
                issuer: Some(String::from("TK")),
                account: Some(String::from("ops")),
                algorithm: String::from("sha1"),
                digits: 6,
                period: 30,
            }),
            is_host_owned: true,
            owner_bookmark_id: Some(owner),
            remote_target_hint: Some(CredentialTarget {
                host: String::from("prod.example.com"),
                port: 22,
                username: String::from("root"),
            }),
        };

        // 首次导入强制 LegacyUnconfirmed + target=None。
        apply_imported_host_owned_credential(&store, &payload, false).expect("import ok");
        let binding = store.binding_of(cred_id).expect("binding present");
        assert_eq!(binding.owner_bookmark_id, owner);
        assert_eq!(binding.state, HostBindingState::LegacyUnconfirmed);
        assert_eq!(binding.target, None);
        assert_eq!(binding.confirmed_at_unix_ms, None);
        assert!(store.is_host_owned(cred_id));

        // replace_existing 依然保持 LegacyUnconfirmed + host_owned 集合。
        apply_imported_host_owned_credential(&store, &payload, true).expect("replace ok");
        let binding2 = store.binding_of(cred_id).expect("binding still present");
        assert_eq!(binding2.state, HostBindingState::LegacyUnconfirmed);
        assert_eq!(binding2.target, None);

        // 非法 TOTP 载荷整条拒收（不崩库、不修改已有记录）。
        let mut bad_totp = payload.clone();
        bad_totp.id = Uuid::new_v4();
        bad_totp.totp = Some(TotpPayload {
            secret_b32: String::from("NOT!VALID!BASE32!"),
            issuer: None,
            account: None,
            algorithm: String::from("sha1"),
            digits: 6,
            period: 30,
        });
        assert_eq!(
            apply_imported_host_owned_credential(&store, &bad_totp, false),
            Err(MergeError::InvalidTotp)
        );
        assert!(store.secret(bad_totp.id).is_err());

        // 非法算法/digits/period 全拒收。
        let mut bad_alg = payload.clone();
        bad_alg.totp.as_mut().unwrap().algorithm = String::from("md5");
        assert_eq!(bad_alg.to_credential().unwrap_err(), MergeError::InvalidTotp);

        let _ = std::fs::remove_file(&vault_path);
    }

    #[test]
    fn command_and_transfer_history_filters() {
        assert!(!should_sync_command_event("ls -la", false, false));
        assert!(!should_sync_command_event("ls -la", true, true));
        assert!(!should_sync_command_event("curl -u admin:secret https://x", true, false));
        assert!(should_sync_command_event("ls -la", true, false));

        let mut tombs = HashSet::new();
        tombs.insert(String::from("hk-deleted"));
        assert!(!should_accept_transfer_event("hk-deleted", 200, Some(100), &tombs).unwrap());
        assert!(!should_accept_transfer_event("hk-old", 100, Some(100), &tombs).unwrap());
        assert!(should_accept_transfer_event("hk-new", 200, Some(100), &tombs).unwrap());
        assert_eq!(
            should_accept_transfer_event("", 200, None, &tombs),
            Err(MergeError::InvalidHistoryKey)
        );
    }
}
