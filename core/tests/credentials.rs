//! credentials 集成测试：roundtrip、错误口令、落盘无明文秘密、截断文件报 Corrupt。

use std::collections::{BTreeSet, HashMap};
use std::fs;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::time::{SystemTime, UNIX_EPOCH};

use zeroize::Zeroizing;

use tk_core::credentials::{
    ensure_upgrade_backup, ensure_upgrade_backup_with, ensure_v2_upgrade_backup,
    ensure_v2_upgrade_backup_with, CredError, Credential, CredentialKind, CredentialStore,
    CredentialTarget, HostBinding, HostBindingState, TotpUpdate, VaultDocument,
    PAYLOAD_PARSE_FAILED, VAULT_SCHEMA_VERSION,
};
use tk_core::import_export::{ExportBookmark, ExportDocumentV1, IMPORT_EXPORT_SCHEMA_VERSION};
use tk_core::totp::{TotpAlgorithm, TotpConfig};
use uuid::Uuid;

fn sample_target(host: &str, port: u16, username: &str) -> CredentialTarget {
    CredentialTarget {
        host: String::from(host),
        port,
        username: String::from(username),
    }
}

fn sec1_backups(dir: &Path, file_name: &str) -> Vec<String> {
    let prefix = format!("{file_name}.bak-sec1-");
    fs::read_dir(dir)
        .expect("read dir")
        .map(|entry| entry.expect("dir entry").file_name().to_string_lossy().into_owned())
        .filter(|name| name.starts_with(&prefix))
        .collect()
}

fn totp_backups(dir: &Path, file_name: &str) -> Vec<String> {
    let prefix = format!("{file_name}.bak-totp-");
    fs::read_dir(dir)
        .expect("read dir")
        .map(|entry| entry.expect("dir entry").file_name().to_string_lossy().into_owned())
        .filter(|name| name.starts_with(&prefix))
        .collect()
}

fn sample_totp(secret: &[u8]) -> TotpConfig {
    TotpConfig {
        secret: Zeroizing::new(secret.to_vec()),
        issuer: Some(String::from("ProdSSH")),
        account: Some(String::from("ops@prod")),
        algorithm: TotpAlgorithm::Sha256,
        digits: 8,
        period: 60,
    }
}

const MASTER: &str = "correct-horse-battery-staple";
/// 修改主口令的目标口令（满足命令层 12–1024 策略）。
const ROTATED: &str = "rotated-master-passphrase-2026";

/// 在系统临时目录下创建一次性的独立目录，测试之间互不影响。
fn temp_dir(label: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system clock before epoch")
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "tktermial-credentials-test-{}-{}-{}",
        label,
        std::process::id(),
        nanos
    ));
    fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

/// 口令型凭证样例。
fn sample_password(id: Uuid) -> Credential {
    Credential {
        id,
        name: String::from("dev-server"),
        kind: CredentialKind::Password {
            secret: Zeroizing::new(b"S3cret-P@ssw0rd-#5!".to_vec()),
        },
        totp: None,
    }
}

/// 口令保护的密钥型凭证样例。
fn sample_key(id: Uuid) -> Credential {
    Credential {
        id,
        name: String::from("prod-key"),
        kind: CredentialKind::Key {
            pem: Zeroizing::new(b"-----BEGIN OPENSSH PRIVATE KEY-----".to_vec()),
            passphrase: Some(Zeroizing::new(b"key-passphrase-42".to_vec())),
        },
        totp: None,
    }
}

/// 朴素子串匹配：`needle` 的原始字节序列是否出现在 `haystack` 中。
fn contains_subslice(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|w| w == needle)
}

#[test]
fn roundtrip_preserves_credential_contents() {
    let dir = temp_dir("roundtrip");
    let path = dir.join("vault.age");

    let password = sample_password(Uuid::new_v4());
    let key = sample_key(Uuid::new_v4());

    let store = CredentialStore::create(&path, MASTER).expect("create vault");
    let password_id = store.add(password.clone()).expect("add password credential");
    let key_id = store.add(key.clone()).expect("add key credential");
    store.save().expect("save vault");

    let reopened =
        CredentialStore::open(&path, MASTER).expect("open vault with correct passphrase");

    match reopened
        .secret(password_id)
        .expect("password credential present after reload")
    {
        CredentialKind::Password { secret } => assert_eq!(
            secret.as_slice(),
            b"S3cret-P@ssw0rd-#5!",
            "password secret must survive save/open roundtrip"
        ),
        other => panic!("expected Password kind, got {other:?}"),
    }

    match reopened
        .secret(key_id)
        .expect("key credential present after reload")
    {
        CredentialKind::Key { pem, passphrase } => {
            assert_eq!(
                pem.as_slice(),
                b"-----BEGIN OPENSSH PRIVATE KEY-----",
                "key pem must survive save/open roundtrip"
            );
            assert_eq!(
                passphrase.as_ref().map(|p| p.as_slice()),
                Some(b"key-passphrase-42".as_slice()),
                "key passphrase must survive save/open roundtrip"
            );
        }
        other => panic!("expected Key kind, got {other:?}"),
    }

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn wrong_passphrase_reports_bad_password() {
    let dir = temp_dir("wrong-passphrase");
    let path = dir.join("vault.age");

    let store = CredentialStore::create(&path, MASTER).expect("create vault");
    store
        .add(sample_password(Uuid::new_v4()))
        .expect("add password credential");
    store.save().expect("save vault");

    let result = CredentialStore::open(&path, "wrong-passphrase").err();
    assert!(
        matches!(result, Some(CredError::BadPassword)),
        "open with wrong passphrase must return CredError::BadPassword, got {result:?}"
    );

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn saved_file_contains_no_plaintext_secret_bytes() {
    let dir = temp_dir("disk-scan");
    let path = dir.join("vault.age");

    let password = sample_password(Uuid::new_v4());
    let key = sample_key(Uuid::new_v4());

    let store = CredentialStore::create(&path, MASTER).expect("create vault");
    store.add(password.clone()).expect("add password credential");
    store.add(key.clone()).expect("add key credential");
    store.save().expect("save vault");

    // 逐字节读取落盘文件，断言任何秘密的原始字节序列都不出现。
    let raw = fs::read(&path).expect("read vault file from disk");
    assert!(!raw.is_empty(), "vault file must exist after save");

    let (password_secret, key_pem, key_passphrase) = match (&password.kind, &key.kind) {
        (
            CredentialKind::Password { secret },
            CredentialKind::Key {
                pem,
                passphrase: Some(pass),
            },
        ) => (secret.as_slice(), pem.as_slice(), pass.as_slice()),
        _ => unreachable!("sample fixtures are a password and a passphrase-protected key"),
    };
    let needles = [
        ("master passphrase", MASTER.as_bytes()),
        ("password secret", password_secret),
        ("key pem", key_pem),
        ("key passphrase", key_passphrase),
    ];
    for (label, needle) in needles {
        assert!(
            !contains_subslice(&raw, needle),
            "saved vault file must not contain plaintext {label} bytes"
        );
    }

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn truncated_file_reports_corrupt() {
    let dir = temp_dir("truncated");
    let path = dir.join("vault.age");
    let truncated_path = dir.join("vault-truncated.age");

    let store = CredentialStore::create(&path, MASTER).expect("create vault");
    store
        .add(sample_password(Uuid::new_v4()))
        .expect("add password credential");
    store.save().expect("save vault");

    let raw = fs::read(&path).expect("read vault file");
    fs::write(&truncated_path, &raw[..raw.len() / 2]).expect("write truncated fixture");

    let result = CredentialStore::open(&truncated_path, MASTER).err();
    assert!(
        matches!(result, Some(CredError::Corrupt(_))),
        "open on truncated vault must return CredError::Corrupt, got {result:?}"
    );

    let _ = fs::remove_dir_all(&dir);
}

/// Round 4 解锁性能：索引（`all`）取内存集合——解锁后即使盘上文件损坏，
/// 全量枚举仍完整返回（证明不再重读盘/二次解密推导）。
#[test]
fn all_serves_memory_set_without_rereading_disk() {
    let dir = temp_dir("all-memory");
    let path = dir.join("vault.age");

    let store = CredentialStore::create(&path, MASTER).expect("create vault");
    let password_id = store.add(sample_password(Uuid::new_v4())).expect("add");
    let key_id = store.add(sample_key(Uuid::new_v4())).expect("add");
    store.save().expect("save");

    let reopened = CredentialStore::open(&path, MASTER).expect("open vault");
    // 模拟解锁后时刻：破坏盘上文件。
    fs::write(&path, b"corrupted-after-unlock").expect("corrupt vault file");

    let all = reopened.all();
    assert_eq!(all.len(), 2, "in-memory set must survive disk corruption");
    assert!(all.iter().any(|c| c.id == password_id));
    assert!(all.iter().any(|c| c.id == key_id));
    // 秘密仍可取（T6 契约不受影响）。
    assert!(reopened.secret(password_id).is_ok());
    assert!(reopened.secret(key_id).is_ok());

    let _ = fs::remove_dir_all(&dir);
}

// —— S1：凭证更新面（名称/材料/留空保留/类型切换/清除密钥口令） ——

/// 取内存集合中指定 id 的名称（更新后断言用）。
fn name_of(store: &CredentialStore, id: Uuid) -> String {
    store
        .all()
        .into_iter()
        .find(|c| c.id == id)
        .map(|c| c.name)
        .expect("credential present in memory set")
}

/// 只改名称（kind=None）：秘密原样保留，落盘/重开后仍一致。
#[test]
fn update_rename_only_preserves_secret_across_reload() {
    let dir = temp_dir("update-rename");
    let path = dir.join("vault.age");
    let store = CredentialStore::create(&path, MASTER).expect("create vault");
    let id = store.add(sample_password(Uuid::new_v4())).expect("add");
    store.save().expect("save");

    store
        .update(id, String::from("renamed-server"), None, false)
        .expect("rename");
    assert_eq!(name_of(&store, id), "renamed-server");
    match store.secret(id).expect("secret after rename") {
        CredentialKind::Password { secret } => {
            assert_eq!(secret.as_slice(), b"S3cret-P@ssw0rd-#5!", "kind=None 必须保留原秘密")
        }
        other => panic!("expected Password kind, got {other:?}"),
    }
    store.save().expect("save renamed vault");

    let reopened = CredentialStore::open(&path, MASTER).expect("reopen");
    assert_eq!(name_of(&reopened, id), "renamed-server");
    match reopened.secret(id).expect("secret after reopen") {
        CredentialKind::Password { secret } => {
            assert_eq!(secret.as_slice(), b"S3cret-P@ssw0rd-#5!")
        }
        other => panic!("expected Password kind, got {other:?}"),
    }

    let _ = fs::remove_dir_all(&dir);
}

/// 换口令秘密：新秘密替换旧秘密并可跨重开。
#[test]
fn update_password_replaces_secret() {
    let dir = temp_dir("update-password");
    let path = dir.join("vault.age");
    let store = CredentialStore::create(&path, MASTER).expect("create vault");
    let id = store.add(sample_password(Uuid::new_v4())).expect("add");

    store
        .update(
            id,
            String::from("rotated"),
            Some(CredentialKind::Password {
                secret: Zeroizing::new(b"rotated-secret-99".to_vec()),
            }),
            false,
        )
        .expect("rotate password");
    store.save().expect("save");

    let reopened = CredentialStore::open(&path, MASTER).expect("reopen");
    match reopened.secret(id).expect("secret") {
        CredentialKind::Password { secret } => {
            assert_eq!(secret.as_slice(), b"rotated-secret-99")
        }
        other => panic!("expected Password kind, got {other:?}"),
    }

    let _ = fs::remove_dir_all(&dir);
}

/// 密钥“留空保留”语义：空 PEM 表示保留原私钥，口令字段单独更新。
#[test]
fn update_key_blank_pem_keeps_pem_and_replaces_passphrase() {
    let dir = temp_dir("update-key-blank-pem");
    let path = dir.join("vault.age");
    let store = CredentialStore::create(&path, MASTER).expect("create vault");
    let id = store.add(sample_key(Uuid::new_v4())).expect("add");

    store
        .update(
            id,
            String::from("prod-key"),
            Some(CredentialKind::Key {
                pem: Zeroizing::new(Vec::new()),
                passphrase: Some(Zeroizing::new(b"new-passphrase".to_vec())),
            }),
            false,
        )
        .expect("update passphrase with blank pem");

    match store.secret(id).expect("secret") {
        CredentialKind::Key { pem, passphrase } => {
            assert_eq!(
                pem.as_slice(),
                b"-----BEGIN OPENSSH PRIVATE KEY-----",
                "空 PEM 必须保留原私钥"
            );
            assert_eq!(
                passphrase.as_ref().map(|p| p.as_slice()),
                Some(b"new-passphrase".as_slice()),
                "口令字段应替换"
            );
        }
        other => panic!("expected Key kind, got {other:?}"),
    }

    let _ = fs::remove_dir_all(&dir);
}

/// 回归（评审 Critical 1）：仅空白 PEM 与空 PEM 同义，绝不覆盖原私钥。
#[test]
fn update_key_whitespace_pem_never_overwrites_existing_pem() {
    let dir = temp_dir("update-key-whitespace-pem");
    let path = dir.join("vault.age");
    let store = CredentialStore::create(&path, MASTER).expect("create vault");
    let id = store.add(sample_key(Uuid::new_v4())).expect("add");
    let original = match store.secret(id).expect("secret") {
        CredentialKind::Key { pem, .. } => pem,
        other => panic!("expected Key kind, got {other:?}"),
    };

    store
        .update(
            id,
            String::from("prod-key"),
            Some(CredentialKind::Key {
                pem: Zeroizing::new(b"   \n\t ".to_vec()),
                passphrase: None,
            }),
            false,
        )
        .expect("whitespace pem treated as keep");

    match store.secret(id).expect("secret") {
        CredentialKind::Key { pem, passphrase } => {
            assert_eq!(
                pem.as_slice(),
                original.as_slice(),
                "仅空白 PEM 必须保留原私钥"
            );
            assert_eq!(
                passphrase.as_ref().map(|p| p.as_slice()),
                Some(b"key-passphrase-42".as_slice()),
                "口令未提供时必须保留"
            );
        }
        other => panic!("expected Key kind, got {other:?}"),
    }
    store.save().expect("save");
    let reopened = CredentialStore::open(&path, MASTER).expect("reopen");
    match reopened.secret(id).expect("secret after reopen") {
        CredentialKind::Key { pem, .. } => {
            assert_eq!(pem.as_slice(), original.as_slice(), "空白 PEM 不可持久化为新私钥")
        }
        other => panic!("expected Key kind, got {other:?}"),
    }

    let _ = fs::remove_dir_all(&dir);
}

/// 密钥换 PEM 且口令留空（None/未提供）：保留旧密钥口令。
#[test]
fn update_key_new_pem_keeps_existing_passphrase_when_omitted() {
    let dir = temp_dir("update-key-keep-pass");
    let path = dir.join("vault.age");
    let store = CredentialStore::create(&path, MASTER).expect("create vault");
    let id = store.add(sample_key(Uuid::new_v4())).expect("add");

    store
        .update(
            id,
            String::from("prod-key-2"),
            Some(CredentialKind::Key {
                pem: Zeroizing::new(b"-----BEGIN OPENSSH PRIVATE KEY-----new".to_vec()),
                passphrase: None,
            }),
            false,
        )
        .expect("rotate pem");

    match store.secret(id).expect("secret") {
        CredentialKind::Key { pem, passphrase } => {
            assert_eq!(pem.as_slice(), b"-----BEGIN OPENSSH PRIVATE KEY-----new");
            assert_eq!(
                passphrase.as_ref().map(|p| p.as_slice()),
                Some(b"key-passphrase-42".as_slice()),
                "口令留空（None）必须保留旧密钥口令"
            );
        }
        other => panic!("expected Key kind, got {other:?}"),
    }

    let _ = fs::remove_dir_all(&dir);
}

/// 清除密钥口令（kind=None + clear）：口令置空、私钥保留，落盘/重开后仍无口令。
#[test]
fn update_clear_key_passphrase() {
    let dir = temp_dir("update-clear-passphrase");
    let path = dir.join("vault.age");
    let store = CredentialStore::create(&path, MASTER).expect("create vault");
    let id = store.add(sample_key(Uuid::new_v4())).expect("add");

    store
        .update(id, String::from("prod-key"), None, true)
        .expect("clear passphrase");
    match store.secret(id).expect("secret") {
        CredentialKind::Key { pem, passphrase } => {
            assert_eq!(pem.as_slice(), b"-----BEGIN OPENSSH PRIVATE KEY-----");
            assert!(passphrase.is_none(), "clear_key_passphrase 必须清除口令");
        }
        other => panic!("expected Key kind, got {other:?}"),
    }
    store.save().expect("save");

    let reopened = CredentialStore::open(&path, MASTER).expect("reopen");
    match reopened.secret(id).expect("secret after reopen") {
        CredentialKind::Key { pem, passphrase } => {
            assert_eq!(pem.as_slice(), b"-----BEGIN OPENSSH PRIVATE KEY-----");
            assert!(passphrase.is_none(), "清除后的口令必须持久");
        }
        other => panic!("expected Key kind, got {other:?}"),
    }

    let _ = fs::remove_dir_all(&dir);
}

/// 类型切换必须新材料：空材料被拒绝且原凭证状态不变；合法材料可切换。
#[test]
fn update_type_switch_requires_new_material() {
    let dir = temp_dir("update-type-switch");
    let path = dir.join("vault.age");
    let store = CredentialStore::create(&path, MASTER).expect("create vault");

    // Password → Key：空 PEM 被拒绝，原秘密保留。
    let password_id = store.add(sample_password(Uuid::new_v4())).expect("add password");
    let err = store
        .update(
            password_id,
            String::from("dev-server"),
            Some(CredentialKind::Key {
                pem: Zeroizing::new(Vec::new()),
                passphrase: None,
            }),
            false,
        )
        .expect_err("type switch without new pem must fail");
    assert!(
        err.to_string().contains("new material"),
        "type switch rejection must explain material requirement, got {err}"
    );
    assert!(matches!(
        store.secret(password_id).expect("password intact"),
        CredentialKind::Password { .. }
    ));

    // Key → Password：空口令被拒绝，原密钥保留。
    let key_id = store.add(sample_key(Uuid::new_v4())).expect("add key");
    let err = store
        .update(
            key_id,
            String::from("prod-key"),
            Some(CredentialKind::Password {
                secret: Zeroizing::new(Vec::new()),
            }),
            false,
        )
        .expect_err("type switch without new secret must fail");
    assert!(err.to_string().contains("new material"), "got {err}");
    assert!(matches!(
        store.secret(key_id).expect("key intact"),
        CredentialKind::Key { .. }
    ));

    // 提供新材料后允许切换。
    store
        .update(
            password_id,
            String::from("dev-key"),
            Some(CredentialKind::Key {
                pem: Zeroizing::new(b"-----BEGIN OPENSSH PRIVATE KEY-----".to_vec()),
                passphrase: Some(Zeroizing::new(b"pass".to_vec())),
            }),
            false,
        )
        .expect("switch password → key with material");
    assert!(matches!(
        store.secret(password_id).expect("secret"),
        CredentialKind::Key { .. }
    ));
    store
        .update(
            key_id,
            String::from("prod-password"),
            Some(CredentialKind::Password {
                secret: Zeroizing::new(b"new-pass".to_vec()),
            }),
            false,
        )
        .expect("switch key → password with material");
    assert!(matches!(
        store.secret(key_id).expect("secret"),
        CredentialKind::Password { .. }
    ));

    let _ = fs::remove_dir_all(&dir);
}

/// 不存在的 id：返回错误且不改变任何凭证。
#[test]
fn update_unknown_id_is_an_error() {
    let dir = temp_dir("update-unknown");
    let path = dir.join("vault.age");
    let store = CredentialStore::create(&path, MASTER).expect("create vault");
    let id = store.add(sample_password(Uuid::new_v4())).expect("add");

    let unknown = Uuid::new_v4();
    let err = store
        .update(unknown, String::from("ghost"), None, false)
        .expect_err("unknown id must error");
    assert!(
        err.to_string().contains("not found"),
        "unknown id must report not found, got {err}"
    );
    assert_eq!(store.all().len(), 1);
    assert_eq!(name_of(&store, id), "dev-server");

    let _ = fs::remove_dir_all(&dir);
}

// —— H2：host-owned secret（credential_id → owner_bookmark_id 绑定） ——

/// 旧库兼容：没有 `host_bindings` 字段的旧文档读取后绑定为空（全部 shared），
/// 秘密保留，保存后升级为新文档格式且不影响后续读取。
#[test]
fn legacy_doc_without_host_bindings_defaults_to_shared() {
    let dir = temp_dir("legacy-no-bindings");
    let path = dir.join("vault.age");
    let id = Uuid::new_v4();
    let legacy = serde_json::json!({
        "credentials": [{
            "id": id,
            "name": "legacy-shared",
            "kind": { "Password": { "secret": [108, 101, 103, 97, 99, 121] } }
        }]
    });
    let plaintext = serde_json::to_vec(&legacy).expect("serialize legacy doc");
    let encryptor =
        age::Encryptor::with_user_passphrase(age::secrecy::SecretString::from(MASTER.to_owned()));
    let mut ciphertext = Vec::new();
    let mut writer = encryptor.wrap_output(&mut ciphertext).expect("wrap legacy output");
    writer.write_all(&plaintext).expect("write legacy plaintext");
    writer.finish().expect("finish legacy encryption");
    fs::write(&path, &ciphertext).expect("write legacy vault");

    let store = CredentialStore::open(&path, MASTER).expect("open legacy vault");
    assert!(store.bindings_snapshot().is_empty(), "旧库缺字段默认空");
    assert!(!store.is_host_owned(id));
    assert_eq!(store.owner_of(id), None);
    assert_eq!(store.credential_for_owner(Uuid::new_v4()), None);
    assert!(store.all().iter().any(|c| c.id == id), "旧凭证保留");

    // 旧库可直接保存（写入空 host_bindings），重开后秘密不丢。
    store.save().expect("save upgraded doc");
    let reopened = CredentialStore::open(&path, MASTER).expect("reopen upgraded vault");
    assert!(reopened.bindings_snapshot().is_empty());
    assert!(matches!(
        reopened.secret(id).expect("legacy secret survives"),
        CredentialKind::Password { .. }
    ));

    let _ = fs::remove_dir_all(&dir);
}

/// add_host_owned：绑定随 save/open 往返；owner 唯一；同一凭证不得再绑定
/// 第二个 owner；被拒绝的添加不留下凭证或绑定。
#[test]
fn host_owned_binding_roundtrip_and_owner_uniqueness() {
    let dir = temp_dir("host-owned-roundtrip");
    let path = dir.join("vault.age");
    let owner = Uuid::new_v4();
    let other_owner = Uuid::new_v4();
    let owned = sample_password(Uuid::new_v4());
    let owned_id = owned.id;

    let store = CredentialStore::create(&path, MASTER).expect("create vault");
    let target = sample_target("10.0.0.8", 22, "ops");
    store
        .add_host_owned(owned, owner, target.clone(), Some(1_790_000_000_000))
        .expect("add host-owned credential");
    assert!(store.is_host_owned(owned_id));
    assert_eq!(store.owner_of(owned_id), Some(owner));
    assert_eq!(store.credential_for_owner(owner), Some(owned_id));
    assert_eq!(store.bindings_snapshot().len(), 1);
    assert!(store.host_owned_snapshot().contains(&owned_id));

    let second = sample_password(Uuid::new_v4());
    let second_id = second.id;
    let err = store
        .add_host_owned(second, owner, target.clone(), Some(1))
        .expect_err("duplicate owner must be rejected");
    assert!(
        err.to_string().contains("host owner"),
        "duplicate owner error must explain binding conflict, got {err}"
    );
    assert_eq!(store.owner_of(second_id), None, "rejected add leaves no binding");
    assert!(!store.is_host_owned(second_id), "rejected add leaves no marker");
    assert!(
        !store.all().iter().any(|c| c.id == second_id),
        "rejected add leaves no credential"
    );

    let err = store
        .bind_owner_legacy(owned_id, other_owner)
        .expect_err("host-owned credential cannot be rebound to another owner");
    assert!(
        err.to_string().contains("already host-owned"),
        "rebind error must explain host ownership, got {err}"
    );
    assert_eq!(store.owner_of(owned_id), Some(owner), "original binding kept");

    store.save().expect("save vault");
    let reopened = CredentialStore::open(&path, MASTER).expect("reopen vault");
    assert_eq!(
        reopened.owner_of(owned_id),
        Some(owner),
        "host binding persists across save/open"
    );
    let binding = reopened.binding_of(owned_id).expect("binding present");
    assert_eq!(binding.owner_bookmark_id, owner);
    assert_eq!(binding.target, Some(target));
    assert_eq!(binding.state, HostBindingState::Confirmed);
    assert_eq!(binding.confirmed_at_unix_ms, Some(1_790_000_000_000));
    assert_eq!(reopened.bindings_snapshot().len(), 1);
    assert_eq!(reopened.credential_for_owner(owner), Some(owned_id));
    assert!(matches!(
        reopened.secret(owned_id).expect("owned secret readable"),
        CredentialKind::Password { .. }
    ));

    let _ = fs::remove_dir_all(&dir);
}

/// convert_to_host：只加绑定、不复制秘密、不改 id；未知 id 报 not found；
/// 已绑定其他 owner 拒绝；owner 被占用拒绝；绑定落盘后可重开读取。
#[test]
fn convert_to_host_binds_existing_credential_without_copying_secret() {
    let dir = temp_dir("convert-to-host");
    let path = dir.join("vault.age");
    let owner = Uuid::new_v4();
    let shared = sample_password(Uuid::new_v4());
    let shared_id = shared.id;

    let store = CredentialStore::create(&path, MASTER).expect("create vault");
    store.add(shared).expect("add shared credential");
    assert_eq!(store.owner_of(shared_id), None);

    let target = sample_target("10.0.0.9", 2222, "deploy");
    store
        .convert_to_host(shared_id, owner, target.clone(), Some(1234))
        .expect("convert shared credential");
    assert!(store.is_host_owned(shared_id));
    assert_eq!(store.owner_of(shared_id), Some(owner));
    assert!(store.host_owned_snapshot().contains(&shared_id));
    assert_eq!(
        store.binding_of(shared_id),
        Some(HostBinding::confirmed(owner, target.clone(), Some(1234)).unwrap())
    );
    assert_eq!(store.all().len(), 1, "convert must not copy the credential");
    assert!(matches!(
        store.secret(shared_id).expect("secret kept"),
        CredentialKind::Password { .. }
    ));
    // 同一 owner 重复转换幂等。
    store
        .convert_to_host(shared_id, owner, target.clone(), Some(5678))
        .expect("same-owner convert is idempotent");

    let err = store
        .convert_to_host(shared_id, Uuid::new_v4(), target.clone(), Some(1))
        .expect_err("host-owned credential cannot move to another owner");
    assert!(
        err.to_string().contains("already host-owned"),
        "got {err}"
    );

    let unknown = Uuid::new_v4();
    let err = store
        .convert_to_host(unknown, Uuid::new_v4(), target.clone(), Some(1))
        .expect_err("unknown credential must be rejected");
    assert!(err.to_string().contains("not found"), "got {err}");

    let other = sample_password(Uuid::new_v4());
    let other_id = other.id;
    store.add(other).expect("add second shared credential");
    let err = store
        .convert_to_host(other_id, owner, target.clone(), Some(1))
        .expect_err("owner already bound must be rejected");
    assert!(err.to_string().contains("host owner"), "got {err}");
    assert_eq!(store.owner_of(other_id), None, "failed convert leaves no binding");
    assert!(!store.is_host_owned(other_id), "failed convert leaves no marker");

    store.save().expect("save converted vault");
    let reopened = CredentialStore::open(&path, MASTER).expect("reopen vault");
    assert_eq!(reopened.owner_of(shared_id), Some(owner));
    assert_eq!(reopened.credential_for_owner(owner), Some(shared_id));
    assert_eq!(
        reopened.binding_of(shared_id).and_then(|b| b.target),
        Some(target)
    );

    let _ = fs::remove_dir_all(&dir);
}

/// bind_owner / unbind 仅作用于内存（调用方负责 save/回滚）；delete 同时
/// 移除凭证与绑定；bind_owner 对未知凭证报错。
#[test]
fn bind_unbind_and_delete_keep_binding_consistent() {
    let dir = temp_dir("bind-unbind-delete");
    let path = dir.join("vault.age");
    let owner = Uuid::new_v4();
    let credential = sample_password(Uuid::new_v4());
    let id = credential.id;

    let store = CredentialStore::create(&path, MASTER).expect("create vault");
    store.add(credential).expect("add shared");

    store
        .bind_owner_legacy(id, owner)
        .expect("bind shared credential");
    assert_eq!(store.owner_of(id), Some(owner));
    assert_eq!(
        store.unbind(id).map(|b| b.owner_bookmark_id),
        Some(owner),
        "unbind returns previous binding"
    );
    assert_eq!(store.unbind(id), None, "second unbind is a no-op");
    assert!(!store.is_host_owned(id));

    let err = store
        .bind_owner_legacy(Uuid::new_v4(), owner)
        .expect_err("unknown credential cannot be bound");
    assert!(err.to_string().contains("not found"), "got {err}");

    store
        .bind_owner_legacy(id, owner)
        .expect("rebind before delete");
    assert!(store.delete(id).expect("delete owned credential"));
    assert_eq!(store.owner_of(id), None, "delete removes binding");
    assert!(!store.is_host_owned(id), "delete removes host_owned marker");
    assert_eq!(store.credential_for_owner(owner), None);
    assert!(store.bindings_snapshot().is_empty());
    assert!(store.host_owned_snapshot().is_empty());
    assert!(store.all().is_empty());

    let _ = fs::remove_dir_all(&dir);
}

// —— G1：schema_version、主口令轮换、原子写临时文件清理 ——

/// 以指定口令写入一份本库形态的 JSON 文档（age 口令加密）。
fn write_age_doc(path: &Path, password: &str, doc: &serde_json::Value) {
    let plaintext = serde_json::to_vec(doc).expect("serialize vault doc");
    let encryptor =
        age::Encryptor::with_user_passphrase(age::secrecy::SecretString::from(password.to_owned()));
    let mut ciphertext = Vec::new();
    let mut writer = encryptor.wrap_output(&mut ciphertext).expect("wrap output");
    writer.write_all(&plaintext).expect("write plaintext");
    writer.finish().expect("finish encryption");
    fs::write(path, &ciphertext).expect("write vault");
}

/// 读取并解密本库文档为 JSON（断言磁盘内容用）。
fn read_age_doc(path: &Path, password: &str) -> serde_json::Value {
    let ciphertext = fs::read(path).expect("read vault");
    let plaintext = age::decrypt(
        &age::scrypt::Identity::new(age::secrecy::SecretString::from(password.to_owned())),
        &ciphertext,
    )
    .expect("decrypt vault");
    serde_json::from_slice(&plaintext).expect("parse vault doc")
}

/// 临时目录中是否存在原子写遗留的 `.tmp` 文件。
fn tmp_entries(dir: &Path) -> Vec<String> {
    fs::read_dir(dir)
        .expect("read temp dir")
        .map(|entry| entry.expect("dir entry").file_name().to_string_lossy().into_owned())
        .filter(|name| name.ends_with(".tmp"))
        .collect()
}

/// 旧文档缺 `schema_version` 字段：默认为 1 可读；保存时先备份再写 3。
#[test]
fn schema_version_defaults_to_one_and_save_writes_two() {
    let dir = temp_dir("schema-default");
    let path = dir.join("vault.age");
    let id = Uuid::new_v4();
    let legacy = serde_json::json!({
        "credentials": [{
            "id": id,
            "name": "legacy-schema",
            "kind": { "Password": { "secret": [108, 101, 103, 97, 99, 121] } }
        }]
    });
    write_age_doc(&path, MASTER, &legacy);

    let store = CredentialStore::open(&path, MASTER).expect("旧文档缺字段按 1 兼容");
    assert_eq!(store.loaded_schema_version(), 1);
    assert!(store.upgrade_pending());
    assert_eq!(store.all().len(), 1);
    store.save().expect("save upgraded doc");
    assert_eq!(store.loaded_schema_version(), VAULT_SCHEMA_VERSION);
    assert!(!store.upgrade_pending());
    assert_eq!(sec1_backups(&dir, "vault.age").len(), 1);

    let saved = read_age_doc(&path, MASTER);
    assert_eq!(
        saved["schema_version"],
        serde_json::json!(VAULT_SCHEMA_VERSION),
        "保存必须写入 schema_version=3"
    );
    let _ = fs::remove_dir_all(&dir);
}

/// 读到更高 schema_version（4）：拒绝为损坏库，文案含 unsupported vault version。
#[test]
fn unsupported_schema_version_is_reported_as_corrupt() {
    let dir = temp_dir("schema-unsupported");
    let path = dir.join("vault.age");
    write_age_doc(
        &path,
        MASTER,
        &serde_json::json!({ "schema_version": 4, "credentials": [] }),
    );

    let Some(err) = CredentialStore::open(&path, MASTER).err() else {
        panic!("schema 4 must be rejected");
    };
    match err {
        CredError::Corrupt(message) => assert!(
            message.contains("unsupported vault version 4"),
            "corrupt message must explain unsupported version, got {message}"
        ),
        other => panic!("expected Corrupt, got {other:?}"),
    }
    let _ = fs::remove_dir_all(&dir);
}

/// change_master：当前口令错误拒绝；成功后磁盘按新口令加密，旧口令失效。
#[test]
fn change_master_rotates_disk_passphrase() {
    let dir = temp_dir("change-master");
    let path = dir.join("vault.age");
    let store = CredentialStore::create(&path, MASTER).expect("create vault");
    let id = store.add(sample_password(Uuid::new_v4())).expect("add");
    store.save().expect("save");

    let err = store
        .change_master("wrong-current-pass", ROTATED)
        .expect_err("wrong current passphrase must fail");
    assert!(
        matches!(err, CredError::BadPassword),
        "wrong current passphrase → BadPassword, got {err:?}"
    );

    store.change_master(MASTER, ROTATED).expect("rotate master");
    // 轮换后内存 master 已更新：再次保存使用新口令。
    store.add(sample_key(Uuid::new_v4())).expect("add after rotate");
    store.save().expect("save with rotated master");

    let reopened = CredentialStore::open(&path, ROTATED).expect("new passphrase opens vault");
    assert_eq!(reopened.all().len(), 2, "凭证保留");
    assert!(reopened.secret(id).is_ok(), "原凭证秘密仍可取");
    let err = CredentialStore::open(&path, MASTER).err();
    assert!(matches!(err, Some(CredError::BadPassword)), "旧口令必须失效, got {err:?}");
    let _ = fs::remove_dir_all(&dir);
}

/// change_master 保存失败：恢复旧 master（失败后 save 仍能用旧口令解密）。
#[test]
fn change_master_restores_old_master_when_save_fails() {
    let dir = temp_dir("change-master-save-fail");
    let path = dir.join("vault.age");
    let store = CredentialStore::create(&path, MASTER).expect("create vault");
    store.add(sample_password(Uuid::new_v4())).expect("add");
    store.save().expect("save");

    // 目标路径被目录占用：save 必然失败。
    fs::remove_file(&path).expect("remove vault file");
    fs::create_dir(&path).expect("block vault path with directory");

    let err = store
        .change_master(MASTER, ROTATED)
        .expect_err("save must fail while path is blocked");
    assert!(err.to_string().contains("io error"), "got {err}");
    assert!(tmp_entries(&dir).is_empty(), "失败不得遗留 .tmp");

    fs::remove_dir(&path).expect("unblock vault path");
    store.save().expect("save with restored master");

    let reopened = CredentialStore::open(&path, MASTER).expect("restored master decrypts disk");
    assert_eq!(reopened.all().len(), 1);
    let err = CredentialStore::open(&path, ROTATED).err();
    assert!(matches!(err, Some(CredError::BadPassword)), "新口令不生效, got {err:?}");
    let _ = fs::remove_dir_all(&dir);
}

/// 原子写失败清理临时文件：目录被阻塞时 save 失败且不遗留 `.tmp`。
#[test]
fn atomic_write_failure_leaves_no_tmp_files() {
    let dir = temp_dir("atomic-tmp");
    let path = dir.join("vault.age");
    let store = CredentialStore::create(&path, MASTER).expect("create vault");
    store.add(sample_password(Uuid::new_v4())).expect("add");

    fs::remove_file(&path).expect("remove vault file");
    fs::create_dir(&path).expect("block vault path with directory");
    store.save().expect_err("save must fail");
    assert!(tmp_entries(&dir).is_empty(), "失败后不得遗留 .tmp");

    fs::remove_dir(&path).expect("unblock vault path");
    store.save().expect("save recovers");
    assert!(tmp_entries(&dir).is_empty(), "成功后不得遗留 .tmp");
    let _ = fs::remove_dir_all(&dir);
}

/// create 拒绝覆盖既有库，且错误文案不含完整路径。
#[test]
fn create_existing_error_does_not_leak_path() {
    let dir = temp_dir("create-exists");
    let path = dir.join("vault.age");
    CredentialStore::create(&path, MASTER).expect("create vault");

    let Some(err) = CredentialStore::create(&path, MASTER).err() else {
        panic!("existing vault must be rejected");
    };
    assert!(
        matches!(&err, CredError::Io(io) if io.kind() == std::io::ErrorKind::AlreadyExists),
        "expected AlreadyExists, got {err:?}"
    );
    let rendered = err.to_string();
    assert!(
        !rendered.contains(&*dir.to_string_lossy()),
        "错误文案不得含完整路径, got {rendered}"
    );
    let _ = fs::remove_dir_all(&dir);
}

/// 迁移入口：由已解密文档直接构造 store（不重读盘、不重做 KDF）；
/// 绑定与秘密原样保留，可继续保存。
#[test]
fn from_decrypted_builds_store_without_rereading_disk() {
    let dir = temp_dir("from-decrypted");
    let path = dir.join("vault.age");
    let id = Uuid::new_v4();
    let owner = Uuid::new_v4();
    let credentials = vec![sample_password(id)];
    let binding = HostBinding::confirmed(owner, sample_target("10.0.0.8", 22, "ops"), Some(99))
        .expect("confirmed binding");
    let bindings = HashMap::from([(id, binding)]);

    let store = CredentialStore::from_decrypted(
        &path,
        MASTER,
        credentials,
        bindings.clone(),
        BTreeSet::new(),
        VAULT_SCHEMA_VERSION,
        true,
    );
    assert_eq!(store.all().len(), 1);
    assert_eq!(store.owner_of(id), Some(owner), "绑定原样保留");
    assert!(store.is_host_owned(id), "并集归一补齐 marker");
    assert!(matches!(
        store.secret(id).expect("secret kept"),
        CredentialKind::Password { .. }
    ));

    store.save().expect("save adopted vault");
    let reopened = CredentialStore::open(&path, MASTER).expect("reopen");
    assert_eq!(reopened.owner_of(id), Some(owner));
    let _ = fs::remove_dir_all(&dir);
}

/// restore_document：完整文档快照覆盖内存集合、绑定与 marker；允许惰性/missing；
/// 拒绝重复凭证 id / 重复 owner / 非法绑定且不改内存。
#[test]
fn restore_document_restores_full_snapshot_and_rejects_inconsistent_one() {
    let dir = temp_dir("restore-document");
    let path = dir.join("vault.age");
    let store = CredentialStore::create(&path, MASTER).expect("create vault");
    let shared = sample_password(Uuid::new_v4());
    let shared_id = shared.id;
    let owned = sample_key(Uuid::new_v4());
    let owned_id = owned.id;
    let owner = Uuid::new_v4();
    let target = sample_target("10.0.0.8", 22, "ops");
    store.add(shared).expect("add shared");
    store
        .add_host_owned(owned, owner, target.clone(), Some(10))
        .expect("add host-owned");
    store.save().expect("save");

    let (snapshot, bindings, markers) = store.document_snapshot();
    store.delete(shared_id).expect("delete shared");
    store.delete(owned_id).expect("delete owned");
    assert!(store.all().is_empty());
    assert!(store.host_owned_snapshot().is_empty());

    store
        .restore_document(snapshot.clone(), bindings.clone(), markers.clone())
        .expect("restore snapshot");
    assert_eq!(store.all().len(), 2, "凭证恢复");
    assert_eq!(store.owner_of(owned_id), Some(owner), "绑定恢复");
    assert_eq!(
        store.binding_of(owned_id).and_then(|b| b.target),
        Some(target)
    );
    assert!(store.host_owned_snapshot().contains(&owned_id), "marker 恢复");

    // 允许惰性记录（绑定指向不存在的凭证）并归一补 marker。
    let inert_store = CredentialStore::from_decrypted(
        &path,
        MASTER,
        Vec::new(),
        HashMap::new(),
        BTreeSet::new(),
        VAULT_SCHEMA_VERSION,
        true,
    );
    inert_store
        .restore_document(Vec::new(), bindings.clone(), BTreeSet::new())
        .expect("inert binding allowed in restore_document");
    assert!(inert_store.is_host_owned(owned_id));

    // 拒绝重复 owner（含惰性绑定）。
    let mut dup_bindings = bindings;
    dup_bindings.insert(Uuid::new_v4(), HostBinding::legacy(owner));
    let err = inert_store
        .restore_document(Vec::new(), dup_bindings, BTreeSet::new())
        .expect_err("duplicate owner must be rejected");
    assert!(err.to_string().contains("duplicate host owners"), "got {err}");
    let _ = fs::remove_dir_all(&dir);
}

/// schema_version=0 拒绝（缺字段仍默认 1）。
#[test]
fn schema_zero_is_rejected_as_corrupt() {
    let dir = temp_dir("schema-zero");
    let path = dir.join("vault.age");
    write_age_doc(
        &path,
        MASTER,
        &serde_json::json!({ "schema_version": 0, "credentials": [] }),
    );

    let Some(err) = CredentialStore::open(&path, MASTER).err() else {
        panic!("schema 0 must be rejected");
    };
    match err {
        CredError::Corrupt(message) => assert!(
            message.contains("unsupported vault version 0"),
            "corrupt message must name version 0, got {message}"
        ),
        other => panic!("expected Corrupt, got {other:?}"),
    }
    let _ = fs::remove_dir_all(&dir);
}

/// v1 契约之外的未知顶层字段：拒绝为损坏库（不得静默丢弃）。
#[test]
fn unknown_top_level_fields_are_rejected_as_corrupt() {
    let dir = temp_dir("schema-unknown-field");
    let path = dir.join("vault.age");
    write_age_doc(
        &path,
        MASTER,
        &serde_json::json!({ "credentials": [], "future_field": 1 }),
    );

    let Some(err) = CredentialStore::open(&path, MASTER).err() else {
        panic!("unknown field must be rejected");
    };
    assert!(
        matches!(err, CredError::Corrupt(_)),
        "unknown field must map to Corrupt, got {err:?}"
    );
    let _ = fs::remove_dir_all(&dir);
}

/// restore_document 拒绝重复凭证 id 的快照（fail closed，不改变内存）。
#[test]
fn restore_document_rejects_duplicate_credential_ids() {
    let dir = temp_dir("restore-duplicate");
    let path = dir.join("vault.age");
    let store = CredentialStore::create(&path, MASTER).expect("create vault");
    let duplicate = sample_password(Uuid::new_v4());
    let id = duplicate.id;
    let snapshot = vec![
        Credential {
            id,
            name: String::from("first"),
            kind: duplicate.kind.clone(),
            totp: None,
        },
        Credential {
            id,
            name: String::from("second"),
            kind: duplicate.kind,
            totp: None,
        },
    ];

    let err = store
        .restore_document(snapshot, HashMap::new(), BTreeSet::new())
        .expect_err("duplicate ids must be rejected");
    assert!(err.to_string().contains("duplicate credential id"), "got {err}");
    assert!(store.all().is_empty(), "失败不改变内存集合");
    let _ = fs::remove_dir_all(&dir);
}

/// 秘密永不进入 Debug 输出（凭证/认证材料均只呈现占位）。
#[test]
fn debug_output_never_contains_secret_bytes() {
    let password = sample_password(Uuid::new_v4());
    let rendered = format!("{password:?}");
    assert!(
        !rendered.contains("S3cret-P@ssw0rd-#5!"),
        "Debug must redact password secret, got {rendered}"
    );
    assert!(rendered.contains("<redacted>"));

    let key = sample_key(Uuid::new_v4());
    let rendered = format!("{key:?}");
    assert!(
        !rendered.contains("BEGIN OPENSSH PRIVATE KEY"),
        "Debug must redact key pem, got {rendered}"
    );
    assert!(
        !rendered.contains("key-passphrase-42"),
        "Debug must redact key passphrase, got {rendered}"
    );
}

// —— F2 Task 2：机器绑定加密库（DPAPI 信封，免主口令） ——

/// 机器信封的磁盘 JSON 读取（断言信封契约用；只含密文，无秘密）。
fn read_envelope_json(path: &Path) -> serde_json::Value {
    let raw = fs::read(path).expect("read machine vault");
    serde_json::from_slice(&raw).expect("parse envelope JSON")
}

/// 机器库往返：create_machine → open（master 任意值）→ 增删凭证 → save →
/// 重新 open 一致；磁盘为 JSON 信封且不含任何明文秘密。
#[test]
fn machine_vault_roundtrip_create_open_save() {
    let dir = temp_dir("machine-roundtrip");
    let path = dir.join("vault.json");

    let store = CredentialStore::create_machine(&path).expect("create machine vault");
    let password = sample_password(Uuid::new_v4());
    let key = sample_key(Uuid::new_v4());
    let password_id = store.add(password.clone()).expect("add password");
    let key_id = store.add(key.clone()).expect("add key");
    store.save().expect("save machine vault");

    // 磁盘形态：首字节 `{`，信封字段契约，不含明文秘密（DPAPI blob 为密文）。
    let raw = fs::read(&path).expect("read machine vault");
    assert_eq!(raw[0], b'{', "machine vault must be a JSON envelope");
    let envelope = read_envelope_json(&path);
    assert_eq!(envelope["format"], "tktermial-vault");
    assert_eq!(envelope["schema_version"], serde_json::json!(2));
    assert_eq!(envelope["key_source"], "dpapi");
    assert!(
        envelope["blob"].as_str().map(|b| !b.is_empty()).unwrap_or(false),
        "envelope must carry a DPAPI blob"
    );

    let (password_secret, key_pem, key_passphrase) = match (&password.kind, &key.kind) {
        (
            CredentialKind::Password { secret },
            CredentialKind::Key {
                pem,
                passphrase: Some(pass),
            },
        ) => (secret.as_slice(), pem.as_slice(), pass.as_slice()),
        _ => unreachable!("sample fixtures are a password and a passphrase-protected key"),
    };
    for (label, needle) in [
        ("password secret", password_secret),
        ("key pem", key_pem),
        ("key passphrase", key_passphrase),
    ] {
        assert!(
            !contains_subslice(&raw, needle),
            "machine envelope must not contain plaintext {label} bytes"
        );
    }

    // 重新打开：master 任意值均可（机器库忽略口令参数）。
    let reopened =
        CredentialStore::open(&path, "arbitrary-ignored").expect("open machine vault");
    assert_eq!(reopened.all().len(), 2);
    match reopened
        .secret(password_id)
        .expect("password credential present")
    {
        CredentialKind::Password { secret } => assert_eq!(
            secret.as_slice(),
            b"S3cret-P@ssw0rd-#5!",
            "password secret survives the machine envelope roundtrip"
        ),
        other => panic!("expected Password kind, got {other:?}"),
    }

    // 增删凭证 → save → 再开一致。
    assert!(reopened.delete(key_id).expect("delete key credential"));
    reopened.save().expect("save after delete");
    let again = CredentialStore::open(&path, "ignored-again").expect("reopen machine vault");
    assert_eq!(again.all().len(), 1);
    assert!(
        again.secret(key_id).is_err(),
        "deleted credential stays deleted across reopen"
    );
    let _ = fs::remove_dir_all(&dir);
}

/// 嗅探：口令库文件不被误判——open 走 age 路径（错误口令 → BadPassword），
/// open_machine 对口令库明确拒绝。
#[test]
fn sniff_keeps_passphrase_vault_on_age_path() {
    let dir = temp_dir("machine-sniff-age");
    let path = dir.join("vault.json");
    CredentialStore::create(&path, MASTER).expect("create passphrase vault");

    let Some(err) = CredentialStore::open(&path, "wrong-passphrase").err() else {
        panic!("wrong passphrase must fail");
    };
    assert!(
        matches!(err, CredError::BadPassword),
        "age file must keep the age path, got {err:?}"
    );
    CredentialStore::open(&path, MASTER).expect("correct passphrase opens");

    let Some(err) = CredentialStore::open_machine(&path).err() else {
        panic!("open_machine must reject a passphrase vault");
    };
    assert!(
        matches!(&err, CredError::Io(e) if e.kind() == std::io::ErrorKind::InvalidInput),
        "open_machine must reject with InvalidInput, got {err:?}"
    );
    let _ = fs::remove_dir_all(&dir);
}

/// 信封字段校验：缺字段 / 未知 key_source / 信封版本 3（或 0）/ 未知 format /
/// 非法 base64 / 未知字段 → 一律 Corrupt（沿用既有损坏语义）。
#[test]
fn machine_envelope_field_failures_are_corrupt() {
    let dir = temp_dir("machine-envelope-validation");
    let cases: Vec<(&str, serde_json::Value)> = vec![
        (
            "missing-blob",
            serde_json::json!({
                "format": "tktermial-vault",
                "schema_version": 2,
                "key_source": "dpapi"
            }),
        ),
        (
            "unknown-key-source",
            serde_json::json!({
                "format": "tktermial-vault",
                "schema_version": 2,
                "key_source": "hello",
                "blob": "AAAA"
            }),
        ),
        (
            "envelope-version-3",
            serde_json::json!({
                "format": "tktermial-vault",
                "schema_version": 3,
                "key_source": "dpapi",
                "blob": "AAAA"
            }),
        ),
        (
            "envelope-version-0",
            serde_json::json!({
                "format": "tktermial-vault",
                "schema_version": 0,
                "key_source": "dpapi",
                "blob": "AAAA"
            }),
        ),
        (
            "wrong-format",
            serde_json::json!({
                "format": "other-app",
                "schema_version": 2,
                "key_source": "dpapi",
                "blob": "AAAA"
            }),
        ),
        (
            "invalid-base64",
            serde_json::json!({
                "format": "tktermial-vault",
                "schema_version": 2,
                "key_source": "dpapi",
                "blob": "!!not-base64!!"
            }),
        ),
        (
            "unknown-field",
            serde_json::json!({
                "format": "tktermial-vault",
                "schema_version": 2,
                "key_source": "dpapi",
                "blob": "AAAA",
                "extra": 1
            }),
        ),
    ];
    for (label, doc) in cases {
        let path = dir.join(format!("{label}.json"));
        fs::write(&path, serde_json::to_vec(&doc).expect("serialize envelope"))
            .expect("write malformed envelope");

        let err = CredentialStore::open(&path, MASTER)
            .err()
            .unwrap_or_else(|| panic!("{label} must be rejected via open"));
        assert!(
            matches!(err, CredError::Corrupt(_)),
            "{label} must map to Corrupt, got {err:?}"
        );
        assert!(
            CredentialStore::open_machine(&path).is_err(),
            "{label} must be rejected via open_machine"
        );
    }
    let _ = fs::remove_dir_all(&dir);
}

/// T2-M2 反向测试：信封含未知字段 → Corrupt 且消息为固定短语
/// `vault envelope parse failed`，不回显文件中的字段名（serde 错误文本会把
/// 文件内容带进日志/错误面，构造文件可借此注入）。
#[test]
fn machine_envelope_unknown_field_reports_fixed_phrase() {
    let dir = temp_dir("machine-envelope-fixed-phrase");
    let path = dir.join("envelope-unknown-field.json");
    fs::write(
        &path,
        br#"{"format":"tktermial-vault","schema_version":2,"key_source":"dpapi","blob":"AAAA","extra_injected":1}"#,
    )
    .expect("write envelope with unknown field");

    let open_err = CredentialStore::open(&path, MASTER)
        .err()
        .unwrap_or_else(|| panic!("open must reject"));
    let machine_err = CredentialStore::open_machine(&path)
        .err()
        .unwrap_or_else(|| panic!("open_machine must reject"));
    for open_err in [open_err, machine_err] {
        match open_err {
            CredError::Corrupt(message) => {
                assert_eq!(
                    message,
                    tk_core::credentials::ENVELOPE_PARSE_FAILED,
                    "corrupt message must be the fixed envelope phrase"
                );
                assert!(
                    !message.contains("extra_injected"),
                    "message must not echo file field names: {message}"
                );
            }
            other => panic!("expected Corrupt, got {other:?}"),
        }
    }
    let _ = fs::remove_dir_all(&dir);
}

/// T2-M2 反向测试（载荷路径）：age 口令库载荷含未知顶层字段 → Corrupt 且
/// 消息为固定短语 `vault payload parse failed`，不回显字段名。
#[test]
fn vault_payload_unknown_field_reports_fixed_phrase() {
    let dir = temp_dir("vault-payload-fixed-phrase");
    let path = dir.join("vault.age");
    write_age_doc(
        &path,
        MASTER,
        &serde_json::json!({ "credentials": [], "future_field": 1 }),
    );

    let err = CredentialStore::open(&path, MASTER)
        .err()
        .expect("unknown payload field must be rejected");
    match err {
        CredError::Corrupt(message) => {
            assert_eq!(
                message,
                tk_core::credentials::PAYLOAD_PARSE_FAILED,
                "corrupt message must be the fixed payload phrase"
            );
            assert!(
                !message.contains("future_field"),
                "message must not echo file field names: {message}"
            );
        }
        other => panic!("expected Corrupt, got {other:?}"),
    }
    let _ = fs::remove_dir_all(&dir);
}

/// set_master（机器 → 口令）：转换后旧“无口令打开”不再适用（age 文件需口令、
/// open_machine 拒绝），新口令可开、数据一致；后续保存保持口令库形态；
/// 口令库上调 set_master 明确拒绝。
#[test]
fn set_master_converts_machine_to_passphrase() {
    let dir = temp_dir("machine-set-master");
    let path = dir.join("vault.json");
    let store = CredentialStore::create_machine(&path).expect("create machine vault");
    let id = store.add(sample_password(Uuid::new_v4())).expect("add");
    store.save().expect("save");

    // 口令库上调 set_master：明确拒绝（应走 change_master）。
    let passphrase_path = dir.join("pass.json");
    let passphrase_store =
        CredentialStore::create(&passphrase_path, MASTER).expect("create passphrase vault");
    let err = passphrase_store
        .set_master(ROTATED)
        .expect_err("set_master on passphrase vault must fail");
    assert!(
        matches!(&err, CredError::Io(e) if e.kind() == std::io::ErrorKind::InvalidInput),
        "got {err:?}"
    );

    store
        .set_master(ROTATED)
        .expect("set master converts to passphrase vault");

    // 文件不再是机器信封：open_machine 拒绝；age 文件需口令（错误口令 → BadPassword）。
    let raw = fs::read(&path).expect("read converted vault");
    assert_ne!(raw[0], b'{', "converted vault must be an age passphrase file");
    let Some(err) = CredentialStore::open_machine(&path).err() else {
        panic!("open_machine no longer applies");
    };
    assert!(
        matches!(&err, CredError::Io(e) if e.kind() == std::io::ErrorKind::InvalidInput),
        "got {err:?}"
    );
    let err = CredentialStore::open(&path, "wrong-pass").err();
    assert!(
        matches!(err, Some(CredError::BadPassword)),
        "converted vault requires the passphrase, got {err:?}"
    );

    // 新口令可开、凭证数据一致；继续保存仍为口令库。
    let reopened = CredentialStore::open(&path, ROTATED).expect("new passphrase opens");
    assert_eq!(reopened.all().len(), 1);
    match reopened.secret(id).expect("credential present") {
        CredentialKind::Password { secret } => assert_eq!(
            secret.as_slice(),
            b"S3cret-P@ssw0rd-#5!",
            "secret survives the machine → passphrase conversion"
        ),
        other => panic!("expected Password kind, got {other:?}"),
    }
    reopened.save().expect("save keeps passphrase format");
    let raw = fs::read(&path).expect("read after save");
    assert_ne!(raw[0], b'{', "post-conversion save must stay an age file");
    let _ = fs::remove_dir_all(&dir);
}

/// remove_master（口令 → 机器）：口令错误拒绝且文件未变；成功后文件变信封、
/// 免口令打开、数据一致；机器库上调 remove_master 明确拒绝。
#[test]
fn remove_master_converts_passphrase_to_machine() {
    let dir = temp_dir("machine-remove-master");
    let path = dir.join("vault.json");
    let store = CredentialStore::create(&path, MASTER).expect("create passphrase vault");
    let id = store.add(sample_password(Uuid::new_v4())).expect("add");
    store.save().expect("save");

    // 口令错误：拒绝且文件未变（仍是 age 口令库，旧口令可开）。
    let before = fs::read(&path).expect("read before");
    let err = store
        .remove_master("wrong-current-pass")
        .expect_err("wrong current passphrase must fail");
    assert!(
        matches!(err, CredError::BadPassword),
        "wrong current → BadPassword, got {err:?}"
    );
    assert_eq!(
        fs::read(&path).expect("read after"),
        before,
        "failed removal must not touch the file"
    );

    store
        .remove_master(MASTER)
        .expect("remove master converts to machine vault");

    // 文件变为信封：免口令打开（master 任意值）且 open_machine 入口可用；数据一致。
    let raw = fs::read(&path).expect("read converted vault");
    assert_eq!(raw[0], b'{', "converted vault must be a machine envelope");
    let reopened =
        CredentialStore::open(&path, "arbitrary-ignored").expect("opens without passphrase");
    assert_eq!(reopened.all().len(), 1);
    match reopened.secret(id).expect("credential present") {
        CredentialKind::Password { secret } => assert_eq!(
            secret.as_slice(),
            b"S3cret-P@ssw0rd-#5!",
            "secret survives the passphrase → machine conversion"
        ),
        other => panic!("expected Password kind, got {other:?}"),
    }
    let via_machine = CredentialStore::open_machine(&path).expect("open_machine entry works");
    assert_eq!(via_machine.all().len(), 1);

    // 机器库上调 remove_master：明确拒绝（应走 open_machine）。
    let err = via_machine
        .remove_master(MASTER)
        .expect_err("remove_master on machine vault must fail");
    assert!(
        matches!(&err, CredError::Io(e) if e.kind() == std::io::ErrorKind::InvalidInput),
        "got {err:?}"
    );
    let _ = fs::remove_dir_all(&dir);
}

/// 转换覆盖前验证（G1-04 同款语义）：磁盘被外部替换（同机器/同口令可解）时，
/// set_master/remove_master 拒绝且替换文件未被改动。
#[test]
fn conversions_reject_externally_replaced_disk_vault() {
    let dir = temp_dir("machine-external-replace");

    // 机器库：内存打开后 vault.json 被替换为另一份机器信封 → set_master 拒绝。
    let path = dir.join("vault.json");
    let store = CredentialStore::create_machine(&path).expect("create machine vault");
    store.add(sample_password(Uuid::new_v4())).expect("add");
    let other_path = dir.join("other.json");
    CredentialStore::create_machine(&other_path).expect("create replacement machine vault");
    let replaced = fs::read(&other_path).expect("read replacement");
    fs::write(&path, &replaced).expect("externally replace vault.json");
    let err = store
        .set_master(ROTATED)
        .expect_err("set_master must reject external replacement");
    assert!(
        err.to_string().contains("does not match the unlocked state"),
        "got {err}"
    );
    assert_eq!(fs::read(&path).expect("read"), replaced, "替换文件未被改动");

    // 口令库：vault.json 被替换为同口令、不同内容的 age 库 → remove_master 拒绝。
    let p2 = dir.join("pass.json");
    let pstore = CredentialStore::create(&p2, MASTER).expect("create passphrase vault");
    pstore.add(sample_password(Uuid::new_v4())).expect("add");
    pstore.save().expect("save");
    let decoy_path = dir.join("decoy.json");
    let decoy = CredentialStore::create(&decoy_path, MASTER).expect("create decoy vault");
    decoy.save().expect("save decoy");
    let decoy_bytes = fs::read(&decoy_path).expect("read decoy");
    fs::write(&p2, &decoy_bytes).expect("replace passphrase vault.json");
    let err = pstore
        .remove_master(MASTER)
        .expect_err("remove_master must reject external replacement");
    assert!(
        err.to_string().contains("does not match the unlocked state"),
        "got {err}"
    );
    assert_eq!(fs::read(&p2).expect("read"), decoy_bytes, "替换文件未被改动");
    let _ = fs::remove_dir_all(&dir);
}

/// set_master 写失败（rename 共享冲突）：密钥状态恢复为机器、磁盘仍是机器库。
/// 仅 Windows（rename 冲突注入依赖 Windows 共享模式；非 Windows 的失败路径
/// 由 unsupported-platform 测试与既有 io 错误路径覆盖）。
#[cfg(windows)]
#[test]
fn set_master_write_failure_restores_machine_vault() {
    use std::os::windows::fs::OpenOptionsExt as _;

    let dir = temp_dir("machine-set-master-fail");
    let path = dir.join("vault.json");
    let store = CredentialStore::create_machine(&path).expect("create machine vault");
    store.add(sample_password(Uuid::new_v4())).expect("add");
    store.save().expect("save");

    // 锁住 vault.json（共享读写、不共享删除）：覆盖前验证（读盘）仍可用，
    // rename 覆盖失败 → set_master 报错并恢复机器状态。
    let lock = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(0x1 | 0x2)
        .open(&path)
        .expect("open without share-delete");

    let err = store
        .set_master(ROTATED)
        .expect_err("rename must fail while the target is locked");
    assert!(err.to_string().contains("io error"), "got {err}");
    assert!(tmp_entries(&dir).is_empty(), "失败不得遗留 .tmp");
    drop(lock);

    // 密钥状态已恢复：save 仍按机器信封写，数据一致。
    store.save().expect("save with restored machine key");
    let raw = fs::read(&path).expect("read");
    assert_eq!(raw[0], b'{', "机器库在转换失败后必须保留");
    let reopened = CredentialStore::open_machine(&path).expect("machine vault still opens");
    assert_eq!(reopened.all().len(), 1);
    let _ = fs::remove_dir_all(&dir);
}

/// remove_master 写失败（rename 共享冲突）：密钥状态恢复为口令、磁盘仍是口令库。
#[cfg(windows)]
#[test]
fn remove_master_write_failure_restores_passphrase_vault() {
    use std::os::windows::fs::OpenOptionsExt as _;

    let dir = temp_dir("machine-remove-master-fail");
    let path = dir.join("vault.json");
    let store = CredentialStore::create(&path, MASTER).expect("create passphrase vault");
    store.add(sample_password(Uuid::new_v4())).expect("add");
    store.save().expect("save");

    let lock = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(0x1 | 0x2)
        .open(&path)
        .expect("open without share-delete");

    let err = store
        .remove_master(MASTER)
        .expect_err("rename must fail while the target is locked");
    assert!(err.to_string().contains("io error"), "got {err}");
    assert!(tmp_entries(&dir).is_empty(), "失败不得遗留 .tmp");
    drop(lock);

    // 密钥状态已恢复：save 仍按 age 口令库写，旧口令可开。
    store.save().expect("save with restored passphrase key");
    let raw = fs::read(&path).expect("read");
    assert_ne!(raw[0], b'{', "口令库在转换失败后必须保留");
    let reopened = CredentialStore::open(&path, MASTER).expect("passphrase vault still opens");
    assert_eq!(reopened.all().len(), 1);
    let _ = fs::remove_dir_all(&dir);
}

/// 非 Windows 目标：机器库 API 返回明确错误（MachineKeyUnavailable），不写盘。
/// Windows 上 DPAPI 真实加解密由上方机器库往返测试覆盖；跨机器/跨账户解密
/// 失败无法注入（环境限制，见设计 D7）。
#[cfg(not(windows))]
#[test]
fn machine_vault_unsupported_platform_reports_clear_error() {
    let dir = temp_dir("machine-unsupported");
    let path = dir.join("vault.json");

    let err = CredentialStore::create_machine(&path)
        .expect_err("create_machine must fail without DPAPI");
    assert!(
        matches!(err, CredError::MachineKeyUnavailable(_)),
        "got {err:?}"
    );
    assert!(!path.exists(), "unsupported platform must not write a vault");

    fs::write(
        &path,
        b"{\"format\":\"tktermial-vault\",\"schema_version\":2,\"key_source\":\"dpapi\",\"blob\":\"AAAA\"}",
    )
    .expect("seed machine envelope");
    let err = CredentialStore::open_machine(&path)
        .expect_err("open_machine must fail without DPAPI");
    assert!(
        matches!(err, CredError::MachineKeyUnavailable(_)),
        "got {err:?}"
    );
    let _ = fs::remove_dir_all(&dir);
}

// —— SEC-1 Task 1：C1–C16 覆盖（v2 绑定模型、schema 边界、强制备份、轮换归一） ——

/// 写入机器信封（使用测试 DPAPI? 不，通过真实 `create_machine` 不可注入自定义载荷，
/// 因此仅在 Windows 下借助 `windows-sys` 加密构造信封测试载荷 v1/v2）。
#[cfg(windows)]
fn write_machine_doc(path: &Path, doc: &serde_json::Value) {
    use base64::Engine as _;
    use std::ptr;
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    const APP_ENTROPY: &[u8] = b"TKtermial/credential-vault/machine-binding/v2";
    let plaintext = serde_json::to_vec(doc).expect("serialize doc");
    let input = CRYPT_INTEGER_BLOB {
        cbData: plaintext.len() as u32,
        pbData: plaintext.as_ptr() as *mut u8,
    };
    let entropy = CRYPT_INTEGER_BLOB {
        cbData: APP_ENTROPY.len() as u32,
        pbData: APP_ENTROPY.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: ptr::null_mut(),
    };
    let ok = unsafe {
        CryptProtectData(
            &input,
            ptr::null(),
            &entropy,
            ptr::null(),
            ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };
    assert_ne!(ok, 0, "CryptProtectData failed");
    let blob =
        unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize) }.to_vec();
    unsafe { LocalFree(output.pbData.cast()) };
    let envelope = serde_json::json!({
        "format": "tktermial-vault",
        "schema_version": 2,
        "key_source": "dpapi",
        "blob": base64::engine::general_purpose::STANDARD.encode(blob),
    });
    fs::write(path, serde_json::to_vec(&envelope).expect("serialize envelope"))
        .expect("write machine vault");
}

/// C1: v2 创建 host-owned + target，save/open 往返一致。
#[test]
fn c1_v2_host_owned_target_roundtrip() {
    let dir = temp_dir("c1-roundtrip");
    let path = dir.join("vault.json");
    let owner = Uuid::new_v4();
    let target = sample_target("db-01.internal", 2222, "ops");
    let cred = sample_password(Uuid::new_v4());
    let cred_id = cred.id;

    let store = CredentialStore::create(&path, MASTER).expect("create");
    assert_eq!(store.loaded_schema_version(), VAULT_SCHEMA_VERSION);
    assert!(!store.upgrade_pending());
    store
        .add_host_owned(cred, owner, target.clone(), Some(1_790_000_001_234))
        .expect("add host-owned");
    store.save().expect("save");
    assert!(sec1_backups(&dir, "vault.json").is_empty(), "new v3 vault must not create sec1 backup");
    assert!(totp_backups(&dir, "vault.json").is_empty(), "new v3 vault must not create totp backup");

    let reopened = CredentialStore::open(&path, MASTER).expect("reopen");
    assert_eq!(reopened.loaded_schema_version(), VAULT_SCHEMA_VERSION);
    assert!(!reopened.upgrade_pending());
    assert!(reopened.is_host_owned(cred_id));
    assert!(reopened.host_owned_snapshot().contains(&cred_id));
    let binding = reopened.binding_of(cred_id).expect("binding present");
    assert_eq!(binding.owner_bookmark_id, owner);
    assert_eq!(binding.target, Some(target.clone()));
    assert_eq!(binding.state, HostBindingState::Confirmed);
    assert_eq!(binding.confirmed_at_unix_ms, Some(1_790_000_001_234));
    assert_eq!(reopened.binding_for_owner(owner), Some((cred_id, binding)));
    let _ = fs::remove_dir_all(&dir);
}

/// C2: v1 文档（缺 host_owned + 裸 UUID 绑定）解析为 LegacyUnconfirmed、target=None、推导 marker，
/// 首次保存先备份并升级为 v2。
#[test]
fn c2_v1_doc_with_uuid_binding_upgrades_to_legacy_unconfirmed() {
    let dir = temp_dir("c2-v1-legacy");
    let path = dir.join("vault.json");
    let cred_id = Uuid::new_v4();
    let owner = Uuid::new_v4();
    let v1 = serde_json::json!({
        "schema_version": 1,
        "credentials": [{
            "id": cred_id,
            "name": "legacy-host-cred",
            "kind": { "Password": { "secret": [1, 2, 3] } }
        }],
        "host_bindings": {
            cred_id.to_string(): owner.to_string()
        }
    });
    write_age_doc(&path, MASTER, &v1);
    let original_bytes = fs::read(&path).expect("read original v1");

    let store = CredentialStore::open(&path, MASTER).expect("open v1");
    assert_eq!(store.loaded_schema_version(), 1);
    assert!(store.upgrade_pending());
    assert!(store.is_host_owned(cred_id));
    assert!(store.host_owned_snapshot().contains(&cred_id), "marker derived from host_bindings");
    let binding = store.binding_of(cred_id).expect("legacy binding present");
    assert_eq!(binding.owner_bookmark_id, owner);
    assert_eq!(binding.target, None);
    assert_eq!(binding.state, HostBindingState::LegacyUnconfirmed);
    assert_eq!(binding.confirmed_at_unix_ms, None);

    store.save().expect("save upgrades to v3");
    assert_eq!(store.loaded_schema_version(), VAULT_SCHEMA_VERSION);
    assert!(!store.upgrade_pending());
    let backups = sec1_backups(&dir, "vault.json");
    assert_eq!(backups.len(), 1, "exactly one bak-sec1-* backup");
    assert_eq!(fs::read(dir.join(&backups[0])).expect("read backup"), original_bytes);

    let saved = read_age_doc(&path, MASTER);
    assert_eq!(saved["schema_version"], VAULT_SCHEMA_VERSION);
    assert_eq!(saved["host_owned"], serde_json::json!([cred_id]));
    assert_eq!(
        saved["host_bindings"][cred_id.to_string()]["state"],
        "legacy_unconfirmed"
    );
    assert!(saved["host_bindings"][cred_id.to_string()].get("target").is_none());
    let _ = fs::remove_dir_all(&dir);
}

/// C3: v2 序列化形态。
#[test]
fn c3_v2_serialization_shape() {
    let dir = temp_dir("c3-shape");
    let path = dir.join("vault.json");
    let c1 = sample_password(Uuid::new_v4());
    let c1_id = c1.id;
    let o1 = Uuid::new_v4();
    let c2 = sample_password(Uuid::new_v4());
    let c2_id = c2.id;
    let o2 = Uuid::new_v4();
    let target = sample_target("10.0.0.8", 22, "ops");

    let store = CredentialStore::create(&path, MASTER).expect("create");
    store
        .add_host_owned(c1, o1, target.clone(), Some(777))
        .expect("add confirmed");
    store.add(c2).expect("add legacy base");
    store.bind_owner_legacy(c2_id, o2).expect("bind legacy");
    store.save().expect("save");

    let raw = read_age_doc(&path, MASTER);
    assert_eq!(raw["schema_version"], VAULT_SCHEMA_VERSION);
    assert!(raw["host_owned"].is_array());
    let owned_arr = raw["host_owned"].as_array().expect("host_owned array");
    assert_eq!(owned_arr.len(), 2);
    assert!(owned_arr.iter().any(|v| v == &serde_json::json!(c1_id)));
    assert!(owned_arr.iter().any(|v| v == &serde_json::json!(c2_id)));

    let b1 = &raw["host_bindings"][c1_id.to_string()];
    assert_eq!(b1["owner_bookmark_id"], serde_json::json!(o1));
    assert_eq!(b1["state"], "confirmed");
    assert_eq!(b1["target"], serde_json::json!(target));
    assert_eq!(b1["confirmed_at_unix_ms"], 777);

    let b2 = &raw["host_bindings"][c2_id.to_string()];
    assert_eq!(b2["owner_bookmark_id"], serde_json::json!(o2));
    assert_eq!(b2["state"], "legacy_unconfirmed");
    assert!(b2.get("target").is_none());
    assert!(b2.get("confirmed_at_unix_ms").is_none());
    let _ = fs::remove_dir_all(&dir);
}

/// C4: 版本边界 schema_version=0 与 schema_version=4 拒绝且文件不变；3 可读。
#[test]
fn c4_schema_version_zero_and_three_rejected() {
    let dir = temp_dir("c4-versions");
    for version in [0u32, 4u32] {
        let path = dir.join(format!("vault-v{version}.json"));
        write_age_doc(
            &path,
            MASTER,
            &serde_json::json!({ "schema_version": version, "credentials": [] }),
        );
        let original = fs::read(&path).expect("read original");
        match CredentialStore::open(&path, MASTER).err().expect("must reject") {
            CredError::Corrupt(msg) => assert!(
                msg.contains(&format!("unsupported vault version {version}")),
                "got {msg}"
            ),
            other => panic!("expected Corrupt, got {other:?}"),
        }
        assert_eq!(fs::read(&path).expect("read after"), original);
    }
    let _ = fs::remove_dir_all(&dir);
}

/// C5: 非法 schema 一律 Corrupt(PAYLOAD_PARSE_FAILED)，不回显字段名/内容。
#[test]
fn c5_invalid_binding_schemas_report_fixed_parse_phrase() {
    let dir = temp_dir("c5-invalid-schema");
    let cid = Uuid::new_v4();
    let owner = Uuid::new_v4();
    let cases = vec![
        (
            "missing-owner",
            serde_json::json!({
                "schema_version": 2,
                "credentials": [],
                "host_bindings": {
                    cid.to_string(): { "state": "legacy_unconfirmed" }
                }
            }),
            "owner_bookmark_id",
        ),
        (
            "unknown-top-field",
            serde_json::json!({
                "schema_version": 2,
                "credentials": [],
                "secret_injected_top": 123
            }),
            "secret_injected_top",
        ),
        (
            "unknown-binding-field",
            serde_json::json!({
                "schema_version": 2,
                "credentials": [],
                "host_bindings": {
                    cid.to_string(): {
                        "owner_bookmark_id": owner,
                        "state": "legacy_unconfirmed",
                        "secret_injected_binding": "oops"
                    }
                }
            }),
            "secret_injected_binding",
        ),
        (
            "confirmed-without-target",
            serde_json::json!({
                "schema_version": 2,
                "credentials": [],
                "host_bindings": {
                    cid.to_string(): {
                        "owner_bookmark_id": owner,
                        "state": "confirmed"
                    }
                }
            }),
            "confirmed",
        ),
        (
            "legacy-with-target",
            serde_json::json!({
                "schema_version": 2,
                "credentials": [],
                "host_bindings": {
                    cid.to_string(): {
                        "owner_bookmark_id": owner,
                        "state": "legacy_unconfirmed",
                        "target": { "host": "secret.example", "port": 22, "username": "root" }
                    }
                }
            }),
            "secret.example",
        ),
        (
            "omitted-state-with-target",
            serde_json::json!({
                "schema_version": 2,
                "credentials": [],
                "host_bindings": {
                    cid.to_string(): {
                        "owner_bookmark_id": owner,
                        "target": { "host": "secret2.example", "port": 22, "username": "root" }
                    }
                }
            }),
            "secret2.example",
        ),
        (
            "legacy-with-null-target",
            serde_json::json!({
                "schema_version": 2,
                "credentials": [],
                "host_bindings": {
                    cid.to_string(): {
                        "owner_bookmark_id": owner,
                        "state": "legacy_unconfirmed",
                        "target": null
                    }
                }
            }),
            "target",
        ),
        (
            "confirmed-with-null-target",
            serde_json::json!({
                "schema_version": 2,
                "credentials": [],
                "host_bindings": {
                    cid.to_string(): {
                        "owner_bookmark_id": owner,
                        "state": "confirmed",
                        "target": null
                    }
                }
            }),
            "target",
        ),
    ];

    for (label, doc, forbidden_echo) in cases {
        let path = dir.join(format!("{label}.json"));
        write_age_doc(&path, MASTER, &doc);
        match CredentialStore::open(&path, MASTER)
            .err()
            .unwrap_or_else(|| panic!("{label} must be rejected"))
        {
            CredError::Corrupt(msg) => {
                assert_eq!(msg, PAYLOAD_PARSE_FAILED, "{label}: got {msg}");
                assert!(!msg.contains(forbidden_echo), "{label}: echoed {forbidden_echo}");
            }
            other => panic!("{label}: expected Corrupt, got {other:?}"),
        }
    }
    let _ = fs::remove_dir_all(&dir);
}

/// C6: owner 重复（含惰性绑定参与唯一性）→ Corrupt。
#[test]
fn c6_duplicate_owner_including_inert_binding_rejected() {
    let dir = temp_dir("c6-dup-owner");
    let path = dir.join("vault.json");
    let live = sample_password(Uuid::new_v4());
    let live_id = live.id;
    let inert_id = Uuid::new_v4();
    let owner = Uuid::new_v4();
    let doc = serde_json::json!({
        "schema_version": 2,
        "credentials": [live],
        "host_owned": [live_id, inert_id],
        "host_bindings": {
            live_id.to_string(): {
                "owner_bookmark_id": owner,
                "state": "legacy_unconfirmed"
            },
            inert_id.to_string(): {
                "owner_bookmark_id": owner,
                "state": "legacy_unconfirmed"
            }
        }
    });
    write_age_doc(&path, MASTER, &doc);
    let err = CredentialStore::open(&path, MASTER)
        .err()
        .expect("duplicate owner with inert binding must fail");
    assert!(matches!(err, CredError::Corrupt(_)), "got {err:?}");
    let _ = fs::remove_dir_all(&dir);
}

/// C7: 惰性记录加载成功、使用判定忽略、`restore_document` 保留、`remove_inert_bindings` 仅删指定惰性项。
#[test]
fn c7_inert_bindings_and_markers_behavior() {
    let dir = temp_dir("c7-inert");
    let path = dir.join("vault.json");
    let live = sample_password(Uuid::new_v4());
    let live_id = live.id;
    let inert_binding_id = Uuid::new_v4();
    let inert_marker_id = Uuid::new_v4();
    let inert_owner = Uuid::new_v4();
    let doc = serde_json::json!({
        "schema_version": 2,
        "credentials": [live],
        "host_owned": [inert_marker_id],
        "host_bindings": {
            inert_binding_id.to_string(): {
                "owner_bookmark_id": inert_owner,
                "state": "legacy_unconfirmed"
            }
        }
    });
    write_age_doc(&path, MASTER, &doc);

    let store = CredentialStore::open(&path, MASTER).expect("inert records allowed");
    assert!(store.is_host_owned(inert_binding_id));
    assert!(store.is_host_owned(inert_marker_id));
    // 安全判定忽略惰性记录，清理接口可见。
    assert_eq!(store.binding_for_owner(inert_owner), None);
    assert_eq!(store.credential_for_owner(inert_owner), Some(inert_binding_id));

    // restore_document 保留惰性记录。
    let (creds, bindings, markers) = store.document_snapshot();
    store
        .restore_document(creds, bindings, markers)
        .expect("restore keeps inert records");
    assert!(store.is_host_owned(inert_binding_id));
    assert!(store.is_host_owned(inert_marker_id));

    // remove_inert_bindings 拒绝删存活凭证（且不改内存）。
    let err = store
        .remove_inert_bindings(&[inert_binding_id, live_id])
        .expect_err("must reject live credential id");
    assert!(err.to_string().contains("existing credential"), "got {err}");
    assert!(store.is_host_owned(inert_binding_id));

    // 仅删指定惰性项。
    assert_eq!(store.remove_inert_bindings(&[inert_binding_id]).expect("remove inert binding"), 1);
    assert!(!store.is_host_owned(inert_binding_id));
    assert!(store.is_host_owned(inert_marker_id));
    assert_eq!(store.remove_inert_bindings(&[inert_marker_id]).expect("remove inert marker"), 1);
    assert!(!store.is_host_owned(inert_marker_id));
    assert_eq!(store.all().len(), 1);
    let _ = fs::remove_dir_all(&dir);
}

/// C8: `add_host_owned` 非法 target、重复 owner、重复 id 拒绝且不留残余。
#[test]
fn c8_add_host_owned_rejects_invalid_and_conflicts() {
    let dir = temp_dir("c8-add-host-owned");
    let path = dir.join("vault.json");
    let store = CredentialStore::create(&path, MASTER).expect("create");
    let owner = Uuid::new_v4();

    let bad_cred = sample_password(Uuid::new_v4());
    let bad_id = bad_cred.id;
    let err = store
        .add_host_owned(bad_cred, owner, sample_target("10.0.0.8", 0, "ops"), Some(1))
        .expect_err("port 0 rejected");
    assert!(!err.to_string().contains("10.0.0.8"));
    assert!(store.all().is_empty());
    assert!(!store.is_host_owned(bad_id));

    let first = sample_password(Uuid::new_v4());
    let first_id = first.id;
    store
        .add_host_owned(first, owner, sample_target("10.0.0.8", 22, "ops"), Some(1))
        .expect("first ok");

    // 重复 id。
    let dup_id = sample_password(first_id);
    assert!(store
        .add_host_owned(dup_id, Uuid::new_v4(), sample_target("10.0.0.9", 22, "ops"), Some(2))
        .is_err());
    // 重复 owner。
    let dup_owner = sample_password(Uuid::new_v4());
    let dup_owner_id = dup_owner.id;
    assert!(store
        .add_host_owned(dup_owner, owner, sample_target("10.0.0.9", 22, "ops"), Some(2))
        .is_err());
    assert!(!store.is_host_owned(dup_owner_id));
    assert_eq!(store.all().len(), 1);
    let _ = fs::remove_dir_all(&dir);
}

/// C9: `convert_to_host` 带 target 写 marker+binding 且 Confirmed；幂等同 owner；
/// 其他 owner 与 missing 拒绝。
#[test]
fn c9_convert_to_host_matrix() {
    let dir = temp_dir("c9-convert");
    let path = dir.join("vault.json");
    let store = CredentialStore::create(&path, MASTER).expect("create");
    let shared = sample_password(Uuid::new_v4());
    let shared_id = shared.id;
    let missing = sample_password(Uuid::new_v4());
    let missing_id = missing.id;
    let owner = Uuid::new_v4();
    let target = sample_target("10.0.0.8", 22, "ops");

    store.add(shared).expect("add shared");
    store.add(missing).expect("add missing");
    // 构造 marker-only missing 状态。
    let (creds, bindings, mut markers) = store.document_snapshot();
    markers.insert(missing_id);
    store
        .restore_document(creds, bindings, markers)
        .expect("set missing marker");

    let err = store
        .convert_to_host(missing_id, Uuid::new_v4(), target.clone(), Some(1))
        .expect_err("missing must reject");
    assert!(err.to_string().contains("missing"), "got {err}");

    store
        .convert_to_host(shared_id, owner, target.clone(), Some(100))
        .expect("convert ok");
    assert!(store.host_owned_snapshot().contains(&shared_id));
    assert_eq!(
        store.binding_of(shared_id).expect("binding").state,
        HostBindingState::Confirmed
    );
    // 幂等同 owner。
    store
        .convert_to_host(shared_id, owner, target.clone(), Some(200))
        .expect("idempotent");
    // 不同 owner 拒绝。
    assert!(store
        .convert_to_host(shared_id, Uuid::new_v4(), target, Some(300))
        .is_err());
    let _ = fs::remove_dir_all(&dir);
}

/// C10: `rebind_target` 与 `confirm_legacy_binding` 仅允许正确 owner 与状态。
#[test]
fn c10_rebind_and_confirm_legacy_binding() {
    let dir = temp_dir("c10-rebind-confirm");
    let path = dir.join("vault.json");
    let store = CredentialStore::create(&path, MASTER).expect("create");
    let cred = sample_password(Uuid::new_v4());
    let id = cred.id;
    let owner = Uuid::new_v4();
    let wrong_owner = Uuid::new_v4();
    let t1 = sample_target("10.0.0.1", 22, "ops");
    let t2 = sample_target("10.0.0.2", 2222, "admin");

    store.add(cred).expect("add");
    store.bind_owner_legacy(id, owner).expect("bind legacy");

    // LegacyUnconfirmed 不能 rebind_target。
    assert!(store.rebind_target(id, owner, t1.clone(), Some(1)).is_err());
    // 错误 owner 不能 confirm_legacy_binding。
    assert!(store
        .confirm_legacy_binding(id, wrong_owner, t1.clone(), Some(1))
        .is_err());
    // 正确 confirm。
    store
        .confirm_legacy_binding(id, owner, t1.clone(), Some(10))
        .expect("confirm ok");
    assert_eq!(
        store.binding_of(id),
        Some(HostBinding::confirmed(owner, t1, Some(10)).unwrap())
    );
    // 已确认不能再次 confirm_legacy_binding。
    assert!(store
        .confirm_legacy_binding(id, owner, t2.clone(), Some(20))
        .is_err());
    // 错误 owner 不能 rebind。
    assert!(store
        .rebind_target(id, wrong_owner, t2.clone(), Some(20))
        .is_err());
    // 正确 rebind。
    store
        .rebind_target(id, owner, t2.clone(), Some(30))
        .expect("rebind ok");
    assert_eq!(
        store.binding_of(id),
        Some(HostBinding::confirmed(owner, t2, Some(30)).unwrap())
    );
    let _ = fs::remove_dir_all(&dir);
}

/// C11: `restore_binding` 与 `restore_document` 完整恢复且拒绝非法快照。
#[test]
fn c11_restore_binding_and_invalid_restore_document() {
    let dir = temp_dir("c11-restore");
    let path = dir.join("vault.json");
    let store = CredentialStore::create(&path, MASTER).expect("create");
    let cred = sample_password(Uuid::new_v4());
    let id = cred.id;
    let owner = Uuid::new_v4();
    let target = sample_target("10.0.0.8", 22, "ops");
    let binding = HostBinding::confirmed(owner, target.clone(), Some(55)).unwrap();

    store.add(cred).expect("add");
    store.restore_binding(id, binding.clone()).expect("restore binding");
    assert!(store.is_host_owned(id));
    assert_eq!(store.binding_of(id), Some(binding));

    // 非法绑定（Confirmed 无 target）拒绝且不改内存。
    let mut bad_bindings = HashMap::new();
    bad_bindings.insert(
        id,
        HostBinding {
            owner_bookmark_id: owner,
            target: None,
            state: HostBindingState::Confirmed,
            confirmed_at_unix_ms: None,
        },
    );
    let err = store
        .restore_document(Vec::new(), bad_bindings, BTreeSet::new())
        .expect_err("confirmed without target rejected");
    assert_eq!(err.to_string(), format!("credential vault is corrupt: {PAYLOAD_PARSE_FAILED}"));
    assert_eq!(store.all().len(), 1, "failed restore must not alter memory");
    assert_eq!(store.binding_of(id).and_then(|b| b.target), Some(target));
    let _ = fs::remove_dir_all(&dir);
}

/// C12: `VaultDocument::disk_matches_memory` 比较完整绑定与 `host_owned` 集合。
#[test]
fn c12_disk_matches_memory_compares_full_binding_and_markers() {
    let dir = temp_dir("c12-disk-match");
    let path = dir.join("vault.json");
    let cred = sample_password(Uuid::new_v4());
    let id = cred.id;
    let owner = Uuid::new_v4();
    let target = sample_target("10.0.0.8", 22, "ops");

    let store = CredentialStore::create(&path, MASTER).expect("create");
    store
        .add_host_owned(cred, owner, target.clone(), Some(100))
        .expect("add");
    let (credentials, bindings, markers) = store.document_snapshot();
    let matching = VaultDocument {
        schema_version: VAULT_SCHEMA_VERSION,
        credentials: credentials.clone(),
        host_bindings: bindings.clone(),
        host_owned: markers.clone(),
    };
    assert!(matching.disk_matches_memory(&store));

    // target 不同 → 不一致。
    let mut diff_target = bindings.clone();
    diff_target.insert(
        id,
        HostBinding::confirmed(owner, sample_target("10.0.0.9", 22, "ops"), Some(100)).unwrap(),
    );
    assert!(
        !VaultDocument {
            schema_version: 2,
            credentials: credentials.clone(),
            host_bindings: diff_target,
            host_owned: markers.clone(),
        }
        .disk_matches_memory(&store)
    );

    // state 不同 → 不一致。
    let mut diff_state = bindings.clone();
    diff_state.insert(id, HostBinding::legacy(owner));
    assert!(
        !VaultDocument {
            schema_version: 2,
            credentials: credentials.clone(),
            host_bindings: diff_state,
            host_owned: markers.clone(),
        }
        .disk_matches_memory(&store)
    );

    // confirmed_at 不同 → 不一致。
    let mut diff_ts = bindings.clone();
    diff_ts.insert(id, HostBinding::confirmed(owner, target, Some(999)).unwrap());
    assert!(
        !VaultDocument {
            schema_version: 2,
            credentials: credentials.clone(),
            host_bindings: diff_ts,
            host_owned: markers.clone(),
        }
        .disk_matches_memory(&store)
    );

    // host_owned 集合不同（多出/缺少 marker）→ 不一致。
    // 注：序列化失败分支（serde_json::to_vec 返回 Err）在有效 Rust Credential 类型上不可注入，
    // 已在 VaultDocument::disk_matches_memory 的 `(Ok, Ok) => ..., _ => false` 分支按 fail closed 实现。
    let mut extra_marker = markers.clone();
    extra_marker.insert(Uuid::new_v4());
    assert!(
        !VaultDocument {
            schema_version: 2,
            credentials: credentials.clone(),
            host_bindings: bindings.clone(),
            host_owned: extra_marker,
        }
        .disk_matches_memory(&store)
    );
    assert!(
        !VaultDocument {
            schema_version: 2,
            credentials,
            host_bindings: bindings,
            host_owned: BTreeSet::new(),
        }
        .disk_matches_memory(&store)
    );
    let _ = fs::remove_dir_all(&dir);
}

/// C13: 首次 v2 保存备份（含共享凭证保存触发 v1→v2）、冲突追加 `-<n>`、
/// 备份失败中止且 v1 不变、二次保存不重复备份。
#[test]
fn c13_upgrade_backup_conflict_suffix_failure_abort_and_single_shot() {
    let dir = temp_dir("c13-backup");
    let path = dir.join("vault.json");
    let shared_id = Uuid::new_v4();
    let v1 = serde_json::json!({
        "schema_version": 1,
        "credentials": [{
            "id": shared_id,
            "name": "shared-only",
            "kind": { "Password": { "secret": [9, 8, 7] } }
        }]
    });
    write_age_doc(&path, MASTER, &v1);
    let original = fs::read(&path).expect("read original v1");

    // 无关共享凭证添加保存同样触发 v1→v2 备份与升级。
    let store = CredentialStore::open(&path, MASTER).expect("open v1");
    assert!(store.upgrade_pending());
    store.add(sample_password(Uuid::new_v4())).expect("add shared");
    store.save().expect("save upgrades");
    assert_eq!(store.loaded_schema_version(), VAULT_SCHEMA_VERSION);
    assert!(!store.upgrade_pending());
    let backups = sec1_backups(&dir, "vault.json");
    assert_eq!(backups.len(), 1);
    assert_eq!(fs::read(dir.join(&backups[0])).expect("backup content"), original);

    // 二次保存不再创建备份。
    store.add(sample_password(Uuid::new_v4())).expect("add another");
    store.save().expect("second save");
    assert_eq!(sec1_backups(&dir, "vault.json").len(), 1);

    // 备份写入失败：真实走过 create_new -> 写入半截 -> remove_file 清理，原 v1 不变且 backup_done=false。
    let fail_dir = temp_dir("c13-backup-write-fail");
    let fail_path = fail_dir.join("vault.json");
    write_age_doc(&fail_path, MASTER, &v1);
    let fail_orig = fs::read(&fail_path).expect("read fail v1");
    let done = AtomicBool::new(false);
    let err = ensure_v2_upgrade_backup_with(&fail_path, 1, &done, |file, _bytes| {
        file.write_all(b"partial-sec1-backup")?;
        Err(std::io::Error::other("simulated backup io failure"))
    })
    .expect_err("backup write failure must abort");
    assert!(matches!(err, CredError::Io(_)), "got {err:?}");
    assert!(!done.load(std::sync::atomic::Ordering::Acquire));
    assert_eq!(fs::read(&fail_path).expect("read v1 after"), fail_orig);
    assert!(
        sec1_backups(&fail_dir, "vault.json").is_empty(),
        "partial bak-sec1-* file must be removed"
    );
    let _ = fs::remove_dir_all(&fail_dir);

    // 真实 store.save() 读取 v1 原文件失败：中止保存且保持 loaded_schema_version=1 / upgrade_pending=true。
    let missing_store_dir = temp_dir("c13-save-missing-v1");
    let missing_v1_path = missing_store_dir.join("vault.json");
    write_age_doc(&missing_v1_path, MASTER, &v1);
    let missing_store = CredentialStore::open(&missing_v1_path, MASTER).expect("open v1");
    fs::remove_file(&missing_v1_path).expect("simulate unreadable/missing source");
    assert!(missing_store.save().is_err());
    assert_eq!(missing_store.loaded_schema_version(), 1);
    assert!(missing_store.upgrade_pending());
    assert!(sec1_backups(&missing_store_dir, "vault.json").is_empty());
    let _ = fs::remove_dir_all(&missing_store_dir);

    // 备份失败中止保存且 v1 原文件不变（使用不存在文件触发 read 失败）。
    let missing_path = dir.join("nonexistent-v1.json");
    let done = AtomicBool::new(false);
    assert!(ensure_v2_upgrade_backup(&missing_path, 1, &done).is_err());
    assert!(!done.load(std::sync::atomic::Ordering::Acquire));

    // 同毫秒冲突追加 `-1`。
    let conflict_path = dir.join("conflict.json");
    fs::write(&conflict_path, b"orig-v1").expect("seed conflict source");
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    // 预置若干连续毫秒的占位文件确保命中冲突后缀分支。
    for offset in 0..50 {
        let p = dir.join(format!("conflict.json.bak-sec1-{}", now_ms + offset));
        fs::write(&p, b"preexisting").expect("seed colliding backup");
    }
    let done = AtomicBool::new(false);
    ensure_v2_upgrade_backup(&conflict_path, 1, &done).expect("conflict handled with suffix");
    assert!(done.load(std::sync::atomic::Ordering::Acquire));
    let suffixed: Vec<String> = sec1_backups(&dir, "conflict.json")
        .into_iter()
        .filter(|name| fs::read(dir.join(name)).ok().as_deref() == Some(b"orig-v1"))
        .collect();
    assert_eq!(suffixed.len(), 1, "backup written with unique suffix: {suffixed:?}");
    assert!(suffixed[0].ends_with("-1"), "expected -1 suffix, got {}", suffixed[0]);
    let _ = fs::remove_dir_all(&dir);
}

/// C14: 机器信封 v2 × 载荷 v1 与信封 v2 × 载荷 v2 往返与升级。
#[cfg(windows)]
#[test]
fn c14_machine_envelope_v2_with_payload_v1_and_v2() {
    let dir = temp_dir("c14-machine-v1-v2");
    let path = dir.join("vault.json");
    let cred_id = Uuid::new_v4();
    let owner = Uuid::new_v4();
    write_machine_doc(
        &path,
        &serde_json::json!({
            "schema_version": 1,
            "credentials": [{
                "id": cred_id,
                "name": "m-legacy",
                "kind": { "Password": { "secret": [4, 5, 6] } }
            }],
            "host_bindings": { cred_id.to_string(): owner.to_string() }
        }),
    );

    let store = CredentialStore::open_machine(&path).expect("open machine envelope v2 / payload v1");
    assert_eq!(store.loaded_schema_version(), 1);
    assert!(store.upgrade_pending());
    assert_eq!(
        store.binding_of(cred_id).expect("legacy binding").state,
        HostBindingState::LegacyUnconfirmed
    );
    store.save().expect("upgrade machine vault payload to v3");
    assert_eq!(store.loaded_schema_version(), VAULT_SCHEMA_VERSION);
    assert!(!store.upgrade_pending());
    assert_eq!(sec1_backups(&dir, "vault.json").len(), 1);

    let reopened = CredentialStore::open_machine(&path).expect("reopen upgraded machine vault");
    assert_eq!(reopened.loaded_schema_version(), VAULT_SCHEMA_VERSION);
    assert!(reopened.is_host_owned(cred_id));
    let _ = fs::remove_dir_all(&dir);
}

/// C15: `change_master`/`set_master`/`remove_master` 在 v1 上触发备份、归一并保留完整绑定。
#[cfg(windows)]
#[test]
fn c15_master_transitions_backup_normalize_and_preserve_bindings() {
    let dir = temp_dir("c15-transitions");
    let path = dir.join("vault.json");
    let cred_id = Uuid::new_v4();
    let owner = Uuid::new_v4();
    write_age_doc(
        &path,
        MASTER,
        &serde_json::json!({
            "schema_version": 1,
            "credentials": [{
                "id": cred_id,
                "name": "v1-owned",
                "kind": { "Password": { "secret": [1, 2, 3, 4] } }
            }],
            "host_bindings": { cred_id.to_string(): owner.to_string() }
        }),
    );

    let store = CredentialStore::open(&path, MASTER).expect("open v1");
    store.change_master(MASTER, ROTATED).expect("change_master upgrades v1");
    assert_eq!(sec1_backups(&dir, "vault.json").len(), 1);
    assert_eq!(store.loaded_schema_version(), VAULT_SCHEMA_VERSION);
    assert!(store.is_host_owned(cred_id));

    store.remove_master(ROTATED).expect("remove_master keeps binding");
    store.set_master(MASTER).expect("set_master keeps binding");
    let reopened = CredentialStore::open(&path, MASTER).expect("reopen");
    assert_eq!(reopened.owner_of(cred_id), Some(owner));
    assert!(reopened.host_owned_snapshot().contains(&cred_id));
    assert_eq!(
        reopened.binding_of(cred_id).expect("binding").state,
        HostBindingState::LegacyUnconfirmed
    );
    let _ = fs::remove_dir_all(&dir);
}

/// C15 补充：从 v1 机器库直接 `set_master` 触发强制备份、并集归一并保留绑定。
#[cfg(windows)]
#[test]
fn c15_v1_machine_set_master_triggers_backup_and_normalizes() {
    let dir = temp_dir("c15-v1-machine-set-master");
    let path = dir.join("vault.json");
    let cred_id = Uuid::new_v4();
    let owner = Uuid::new_v4();
    write_machine_doc(
        &path,
        &serde_json::json!({
            "schema_version": 1,
            "credentials": [{
                "id": cred_id,
                "name": "v1-machine-owned",
                "kind": { "Password": { "secret": [7, 8, 9] } }
            }],
            "host_bindings": { cred_id.to_string(): owner.to_string() }
        }),
    );
    let original_v1 = fs::read(&path).expect("read original v1 machine vault");

    let store = CredentialStore::open_machine(&path).expect("open v1 machine");
    assert_eq!(store.loaded_schema_version(), 1);
    assert!(store.upgrade_pending());
    store.set_master(ROTATED).expect("set_master directly upgrades v1 machine");

    let backups = sec1_backups(&dir, "vault.json");
    assert_eq!(backups.len(), 1, "set_master on v1 must create bak-sec1-*");
    assert_eq!(fs::read(dir.join(&backups[0])).expect("read backup"), original_v1);
    assert_eq!(store.loaded_schema_version(), VAULT_SCHEMA_VERSION);
    assert!(!store.upgrade_pending());
    assert!(store.host_owned_snapshot().contains(&cred_id));

    let reopened = CredentialStore::open(&path, ROTATED).expect("reopen passphrase v3");
    assert_eq!(reopened.loaded_schema_version(), VAULT_SCHEMA_VERSION);
    assert!(reopened.host_owned_snapshot().contains(&cred_id));
    assert_eq!(reopened.owner_of(cred_id), Some(owner));
    assert_eq!(
        reopened.binding_of(cred_id).expect("binding").state,
        HostBindingState::LegacyUnconfirmed
    );
    let _ = fs::remove_dir_all(&dir);
}

/// C15 补充：从 v1 口令库直接 `remove_master` 触发强制备份、并集归一并保留绑定。
#[cfg(windows)]
#[test]
fn c15_v1_passphrase_remove_master_triggers_backup_and_normalizes() {
    let dir = temp_dir("c15-v1-pass-remove-master");
    let path = dir.join("vault.json");
    let cred_id = Uuid::new_v4();
    let owner = Uuid::new_v4();
    write_age_doc(
        &path,
        MASTER,
        &serde_json::json!({
            "schema_version": 1,
            "credentials": [{
                "id": cred_id,
                "name": "v1-pass-owned",
                "kind": { "Password": { "secret": [3, 4, 5] } }
            }],
            "host_bindings": { cred_id.to_string(): owner.to_string() }
        }),
    );
    let original_v1 = fs::read(&path).expect("read original v1 passphrase vault");

    let store = CredentialStore::open(&path, MASTER).expect("open v1 passphrase");
    assert_eq!(store.loaded_schema_version(), 1);
    assert!(store.upgrade_pending());
    store
        .remove_master(MASTER)
        .expect("remove_master directly upgrades v1 passphrase");

    let backups = sec1_backups(&dir, "vault.json");
    assert_eq!(backups.len(), 1, "remove_master on v1 must create bak-sec1-*");
    assert_eq!(fs::read(dir.join(&backups[0])).expect("read backup"), original_v1);
    assert_eq!(store.loaded_schema_version(), VAULT_SCHEMA_VERSION);
    assert!(!store.upgrade_pending());
    assert!(store.host_owned_snapshot().contains(&cred_id));

    let reopened = CredentialStore::open_machine(&path).expect("reopen machine v3");
    assert_eq!(reopened.loaded_schema_version(), VAULT_SCHEMA_VERSION);
    assert!(reopened.host_owned_snapshot().contains(&cred_id));
    assert_eq!(reopened.owner_of(cred_id), Some(owner));
    assert_eq!(
        reopened.binding_of(cred_id).expect("binding").state,
        HostBindingState::LegacyUnconfirmed
    );
    let _ = fs::remove_dir_all(&dir);
}

/// C16: `host_owned` 标记：v2 往返保留、marker-only 为 missing、binding-only 归一补 marker、`delete` 同时移除。
#[test]
fn c16_host_owned_marker_semantics() {
    let dir = temp_dir("c16-markers");
    let path = dir.join("vault.json");
    let missing_cred = sample_password(Uuid::new_v4());
    let missing_id = missing_cred.id;
    let binding_only_cred = sample_password(Uuid::new_v4());
    let binding_only_id = binding_only_cred.id;
    let owner = Uuid::new_v4();

    write_age_doc(
        &path,
        MASTER,
        &serde_json::json!({
            "schema_version": 2,
            "credentials": [missing_cred, binding_only_cred],
            "host_owned": [missing_id],
            "host_bindings": {
                binding_only_id.to_string(): {
                    "owner_bookmark_id": owner,
                    "state": "legacy_unconfirmed"
                }
            }
        }),
    );

    let store = CredentialStore::open(&path, MASTER).expect("open");
    // marker-only → is_host_owned=true, binding_of=None (missing)。
    assert!(store.is_host_owned(missing_id));
    assert_eq!(store.binding_of(missing_id), None);
    // binding-only → 归一补 marker。
    assert!(store.is_host_owned(binding_only_id));
    assert!(store.host_owned_snapshot().contains(&binding_only_id));

    // delete 同时移除 marker 与 binding。
    assert!(store.delete(missing_id).expect("delete missing"));
    assert!(!store.is_host_owned(missing_id));
    assert!(store.delete(binding_only_id).expect("delete binding-only"));
    assert!(!store.is_host_owned(binding_only_id));
    assert!(store.host_owned_snapshot().is_empty());
    assert!(store.bindings_snapshot().is_empty());
    let _ = fs::remove_dir_all(&dir);
}

// —— M3 B3 (M3a) Task 1：Vault v3、`.bak-totp-*` 强制备份、`update_with_totp` 与零泄漏 ——

#[test]
fn v2_to_v3_upgrade_emits_bak_totp_and_preserves_totp_without_plaintext_leak() {
    let dir = temp_dir("v2-to-v3-totp");
    let path = dir.join("vault.json");
    let cred_id = Uuid::new_v4();
    let owner = Uuid::new_v4();
    let target = sample_target("10.0.0.8", 22, "ops");
    let v2 = serde_json::json!({
        "schema_version": 2,
        "credentials": [{
            "id": cred_id,
            "name": "v2-prod",
            "kind": { "Password": { "secret": [1, 2, 3, 4] } }
        }],
        "host_owned": [cred_id],
        "host_bindings": {
            cred_id.to_string(): {
                "owner_bookmark_id": owner,
                "target": target,
                "state": "confirmed",
                "confirmed_at_unix_ms": 1_790_000_000_000u64
            }
        }
    });
    write_age_doc(&path, MASTER, &v2);
    let original_v2 = fs::read(&path).expect("read original v2");

    let store = CredentialStore::open(&path, MASTER).expect("open v2");
    assert_eq!(store.loaded_schema_version(), 2);
    assert!(store.upgrade_pending());
    assert_eq!(store.totp(cred_id).expect("totp query"), None);

    let totp_secret = b"12345678901234567890";
    let updated = store
        .update_with_totp(
            cred_id,
            String::from("v2-prod"),
            None,
            false,
            TotpUpdate::Replace(sample_totp(totp_secret)),
        )
        .expect("attach totp");
    assert_eq!(updated.totp, Some(sample_totp(totp_secret)));

    store.save().expect("save upgrades v2 -> v3");
    assert_eq!(store.loaded_schema_version(), 3);
    assert!(!store.upgrade_pending());
    assert!(sec1_backups(&dir, "vault.json").is_empty(), "v2->v3 must not emit bak-sec1-*");
    let backups = totp_backups(&dir, "vault.json");
    assert_eq!(backups.len(), 1, "exactly one bak-totp-* backup");
    assert_eq!(
        fs::read(dir.join(&backups[0])).expect("read backup"),
        original_v2
    );

    // 磁盘密文中绝不出现 TOTP 秘密明文。
    let disk_raw = fs::read(&path).expect("read saved v3 vault");
    assert!(!contains_subslice(&disk_raw, totp_secret));

    // 二次保存不再重复备份。
    store.save().expect("second save");
    assert_eq!(totp_backups(&dir, "vault.json").len(), 1);

    // 重开后 TOTP 完整保留且 schema_version=3。
    let reopened = CredentialStore::open(&path, MASTER).expect("reopen v3");
    assert_eq!(reopened.loaded_schema_version(), 3);
    assert!(!reopened.upgrade_pending());
    assert_eq!(reopened.totp(cred_id).expect("totp after reopen"), Some(sample_totp(totp_secret)));
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn ensure_upgrade_backup_with_matrix_and_fail_closed() {
    let dir = temp_dir("upgrade-backup-matrix");
    let path = dir.join("vault.json");
    let orig = b"simulated-ciphertext";
    fs::write(&path, orig).expect("seed vault");

    // 0 和 >=4 一律 fail closed（即便 backup_done = true 也必须拒绝）。
    for bad in [0u32, 4u32, 99u32] {
        let done_false = AtomicBool::new(false);
        let done_true = AtomicBool::new(true);
        for done in [&done_false, &done_true] {
            let err = ensure_upgrade_backup_with(&path, bad, done, |_f, _b| Ok(()))
                .expect_err(&format!("version {bad} must fail closed"));
            assert!(
                err.to_string().contains(&format!("unsupported vault version {bad}")),
                "got {err}"
            );
        }
    }
    assert!(sec1_backups(&dir, "vault.json").is_empty());
    assert!(totp_backups(&dir, "vault.json").is_empty());

    // 3 为无操作。
    let done = AtomicBool::new(false);
    ensure_upgrade_backup(&path, VAULT_SCHEMA_VERSION, &done).expect("v3 noop");
    assert!(!done.load(std::sync::atomic::Ordering::Acquire));
    assert!(sec1_backups(&dir, "vault.json").is_empty());
    assert!(totp_backups(&dir, "vault.json").is_empty());

    // 2 写入失败清理半截 .bak-totp-* 且原文件不变。
    let err = ensure_upgrade_backup_with(&path, 2, &done, |file, _bytes| {
        file.write_all(b"partial-totp-backup")?;
        Err(std::io::Error::other("simulated disk full"))
    })
    .expect_err("v2 backup write failure must abort");
    assert!(matches!(err, CredError::Io(_)));
    assert!(!done.load(std::sync::atomic::Ordering::Acquire));
    assert!(totp_backups(&dir, "vault.json").is_empty(), "partial bak-totp-* cleaned up");
    assert_eq!(fs::read(&path).expect("read original"), orig);

    // 2 成功生成 .bak-totp-*。
    ensure_upgrade_backup(&path, 2, &done).expect("v2 backup ok");
    assert!(done.load(std::sync::atomic::Ordering::Acquire));
    let b = totp_backups(&dir, "vault.json");
    assert_eq!(b.len(), 1);
    assert_eq!(fs::read(dir.join(&b[0])).expect("read backup"), orig);
    let _ = fs::remove_dir_all(&dir);
}

#[cfg(windows)]
#[test]
fn v2_with_totp_master_transitions_and_inert_cleanup_emit_bak_totp_and_preserve_totp() {
    // 1) remove_master（口令 v2 + TOTP → 机器 v3）
    let dir1 = temp_dir("v2-totp-remove-master");
    let path1 = dir1.join("vault.json");
    let cid = Uuid::new_v4();
    let inert_id = Uuid::new_v4();
    let totp = sample_totp(b"ABCDEFGHIJKLMNOPQRST");
    let v2 = serde_json::json!({
        "schema_version": 2,
        "credentials": [{
            "id": cid,
            "name": "pass-totp",
            "kind": { "Password": { "secret": [1, 2, 3] } },
            "totp": totp
        }],
        "host_owned": [inert_id]
    });
    write_age_doc(&path1, MASTER, &v2);
    let orig1 = fs::read(&path1).expect("read orig");

    let store1 = CredentialStore::open(&path1, MASTER).expect("open v2");
    assert_eq!(store1.totp(cid).expect("totp"), Some(totp.clone()));
    store1.remove_master(MASTER).expect("remove_master upgrades v2");
    assert_eq!(store1.loaded_schema_version(), 3);
    let b1 = totp_backups(&dir1, "vault.json");
    assert_eq!(b1.len(), 1);
    assert_eq!(fs::read(dir1.join(&b1[0])).expect("backup"), orig1);
    assert_eq!(
        CredentialStore::open_machine(&path1)
            .expect("reopen machine")
            .totp(cid)
            .expect("totp"),
        Some(totp.clone())
    );
    let _ = fs::remove_dir_all(&dir1);

    // 2) set_master（机器 v2 + TOTP → 口令 v3）
    let dir2 = temp_dir("v2-totp-set-master");
    let path2 = dir2.join("vault.json");
    write_machine_doc(&path2, &v2);
    let orig2 = fs::read(&path2).expect("read orig machine");

    let store2 = CredentialStore::open_machine(&path2).expect("open v2 machine");
    store2.set_master(ROTATED).expect("set_master upgrades v2");
    assert_eq!(store2.loaded_schema_version(), 3);
    let b2 = totp_backups(&dir2, "vault.json");
    assert_eq!(b2.len(), 1);
    assert_eq!(fs::read(dir2.join(&b2[0])).expect("backup"), orig2);
    assert_eq!(
        CredentialStore::open(&path2, ROTATED)
            .expect("reopen passphrase")
            .totp(cid)
            .expect("totp"),
        Some(totp.clone())
    );
    let _ = fs::remove_dir_all(&dir2);

    // 3) change_master（口令 v2 + TOTP → 口令 v3 新口令）
    let dir3 = temp_dir("v2-totp-change-master");
    let path3 = dir3.join("vault.json");
    write_age_doc(&path3, MASTER, &v2);
    let store3 = CredentialStore::open(&path3, MASTER).expect("open v2");
    store3.change_master(MASTER, ROTATED).expect("change_master upgrades v2");
    assert_eq!(totp_backups(&dir3, "vault.json").len(), 1);
    assert_eq!(
        CredentialStore::open(&path3, ROTATED)
            .expect("reopen rotated")
            .totp(cid)
            .expect("totp"),
        Some(totp.clone())
    );
    let _ = fs::remove_dir_all(&dir3);

    // 4) remove_inert_bindings + save（清理孤立绑定触发 v2→v3 备份并保留 TOTP）
    let dir4 = temp_dir("v2-totp-inert-cleanup");
    let path4 = dir4.join("vault.json");
    write_age_doc(&path4, MASTER, &v2);
    let store4 = CredentialStore::open(&path4, MASTER).expect("open v2");
    assert_eq!(store4.remove_inert_bindings(&[inert_id]).expect("remove inert"), 1);
    store4.save().expect("save after cleanup");
    assert_eq!(totp_backups(&dir4, "vault.json").len(), 1);
    let reopened4 = CredentialStore::open(&path4, MASTER).expect("reopen");
    assert_eq!(reopened4.loaded_schema_version(), 3);
    assert!(!reopened4.is_host_owned(inert_id));
    assert_eq!(reopened4.totp(cid).expect("totp kept"), Some(totp));
    let _ = fs::remove_dir_all(&dir4);
}

#[test]
fn add_and_add_host_owned_validate_totp_before_mutating() {
    let dir = temp_dir("add-validate-totp");
    let path = dir.join("vault.json");
    let store = CredentialStore::create(&path, MASTER).expect("create");

    let mut bad_shared = sample_password(Uuid::new_v4());
    bad_shared.totp = Some(TotpConfig {
        secret: Zeroizing::new(b"short".to_vec()),
        issuer: None,
        account: None,
        algorithm: TotpAlgorithm::Sha1,
        digits: 6,
        period: 30,
    });
    let err = store.add(bad_shared).expect_err("short totp secret rejected");
    assert!(
        matches!(&err, CredError::Io(e) if e.kind() == std::io::ErrorKind::InvalidInput),
        "got {err:?}"
    );
    assert!(!err.to_string().contains("short\u{0}"), "got {err}");
    assert!(store.all().is_empty());

    let mut bad_owned = sample_password(Uuid::new_v4());
    let bad_owned_id = bad_owned.id;
    bad_owned.totp = Some(sample_totp(b"123456789")); // 9 bytes < 10
    let err = store
        .add_host_owned(bad_owned, Uuid::new_v4(), sample_target("10.0.0.8", 22, "ops"), Some(1))
        .expect_err("short owned totp secret rejected");
    assert!(
        matches!(&err, CredError::Io(e) if e.kind() == std::io::ErrorKind::InvalidInput),
        "got {err:?}"
    );
    assert!(store.all().is_empty());
    assert!(!store.is_host_owned(bad_owned_id));
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn update_with_totp_keep_replace_clear_and_cross_type() {
    let dir = temp_dir("update-with-totp");
    let path = dir.join("vault.json");
    let store = CredentialStore::create(&path, MASTER).expect("create");
    let id = store.add(sample_password(Uuid::new_v4())).expect("add");
    let t1 = sample_totp(b"11111111111111111111");
    let t2 = sample_totp(b"22222222222222222222");

    // Replace 设置。
    let updated = store
        .update_with_totp(id, String::from("p1"), None, false, TotpUpdate::Replace(t1.clone()))
        .expect("replace totp");
    assert_eq!(updated.totp, Some(t1.clone()));

    // 非法 Replace 在修改前拒绝，内存原值不变。
    let bad = TotpConfig {
        secret: Zeroizing::new(b"too-short".to_vec()),
        issuer: None,
        account: None,
        algorithm: TotpAlgorithm::Sha1,
        digits: 6,
        period: 30,
    };
    assert!(store
        .update_with_totp(id, String::from("bad-name"), None, false, TotpUpdate::Replace(bad))
        .is_err());
    assert_eq!(name_of(&store, id), "p1");
    assert_eq!(store.totp(id).expect("totp intact"), Some(t1.clone()));

    // 跨类型切换失败（空 PEM）不破坏原 TOTP。
    assert!(store
        .update_with_totp(
            id,
            String::from("bad-switch"),
            Some(CredentialKind::Key {
                pem: Zeroizing::new(Vec::new()),
                passphrase: None,
            }),
            false,
            TotpUpdate::Clear,
        )
        .is_err());
    assert_eq!(store.totp(id).expect("totp intact after failed switch"), Some(t1.clone()));

    // 跨类型切换成功 + Keep：默认保留 TOTP。
    let switched = store
        .update_with_totp(
            id,
            String::from("k1"),
            Some(CredentialKind::Key {
                pem: Zeroizing::new(b"-----BEGIN OPENSSH PRIVATE KEY-----".to_vec()),
                passphrase: None,
            }),
            false,
            TotpUpdate::Keep,
        )
        .expect("switch to key keeping totp");
    assert!(matches!(switched.kind, CredentialKind::Key { .. }));
    assert_eq!(switched.totp, Some(t1));

    // Replace 更新。
    let replaced = store
        .update_with_totp(id, String::from("k2"), None, false, TotpUpdate::Replace(t2.clone()))
        .expect("replace totp");
    assert_eq!(replaced.totp, Some(t2));

    // Clear 清除。
    let cleared = store
        .update_with_totp(id, String::from("k3"), None, false, TotpUpdate::Clear)
        .expect("clear totp");
    assert_eq!(cleared.totp, None);
    assert_eq!(store.totp(id).expect("totp cleared"), None);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn vault_payload_invalid_totp_reports_fixed_parse_phrase() {
    let dir = temp_dir("invalid-totp-payload");
    let path = dir.join("vault.json");
    let cid = Uuid::new_v4();
    let doc = serde_json::json!({
        "schema_version": 3,
        "credentials": [{
            "id": cid,
            "name": "bad-totp",
            "kind": { "Password": { "secret": [1, 2, 3] } },
            "totp": {
                "secret": [1, 2, 3],
                "issuer": "LEAKED_ISSUER_MARKER",
                "algorithm": "sha1",
                "digits": 6,
                "period": 30
            }
        }]
    });
    write_age_doc(&path, MASTER, &doc);
    match CredentialStore::open(&path, MASTER).err().expect("must reject") {
        CredError::Corrupt(msg) => {
            assert_eq!(msg, PAYLOAD_PARSE_FAILED);
            assert!(!msg.contains("LEAKED_ISSUER_MARKER"));
        }
        other => panic!("expected Corrupt, got {other:?}"),
    }
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn disk_matches_memory_detects_totp_diff() {
    let dir = temp_dir("disk-match-totp");
    let path = dir.join("vault.json");
    let store = CredentialStore::create(&path, MASTER).expect("create");
    let mut cred = sample_password(Uuid::new_v4());
    cred.totp = Some(sample_totp(b"11111111111111111111"));
    store.add(cred).expect("add");
    let (mut creds, bindings, markers) = store.document_snapshot();
    creds[0].totp = Some(sample_totp(b"22222222222222222222"));
    let mismatch = VaultDocument {
        schema_version: VAULT_SCHEMA_VERSION,
        credentials: creds,
        host_bindings: bindings,
        host_owned: markers,
    };
    assert!(!mismatch.disk_matches_memory(&store));
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn credential_debug_redacts_totp_secret() {
    let mut cred = sample_password(Uuid::new_v4());
    cred.totp = Some(sample_totp(b"SUPER-SECRET-TOTP-KEY"));
    let dbg = format!("{cred:?}");
    assert!(dbg.contains("<redacted>"), "got {dbg}");
    assert!(!dbg.contains("SUPER-SECRET-TOTP-KEY"), "got {dbg}");
    assert!(!dbg.contains("83, 85, 80, 69"), "got {dbg}");
}

#[test]
fn export_document_excludes_totp_completely() {
    let doc = ExportDocumentV1 {
        schema_version: IMPORT_EXPORT_SCHEMA_VERSION,
        exported_at: String::from("2026-12-22T00:00:00Z"),
        groups: Vec::new(),
        bookmarks: vec![ExportBookmark {
            id: Uuid::new_v4(),
            name: String::from("prod"),
            group_id: None,
            host: String::from("10.0.0.8"),
            port: 22,
            username: String::from("ops"),
            credential_name: Some(String::from("prod-shared")),
            color: None,
            favorite: false,
        }],
        tunnels: Vec::new(),
    };
    let json = serde_json::to_string(&doc).expect("serialize export doc");
    assert!(!json.contains("totp"), "export doc must exclude totp: {json}");
    let with_totp = serde_json::json!({
        "schema_version": IMPORT_EXPORT_SCHEMA_VERSION,
        "exported_at": "2026-12-22T00:00:00Z",
        "groups": [],
        "bookmarks": [{
            "id": Uuid::new_v4(),
            "name": "prod",
            "host": "10.0.0.8",
            "port": 22,
            "username": "ops",
            "totp": { "secret_b32": "JBSWY3DPEHPK3PXP" }
        }],
        "tunnels": []
    });
    assert!(
        serde_json::from_value::<ExportDocumentV1>(with_totp).is_err(),
        "ExportDocumentV1 must reject totp field"
    );
}
