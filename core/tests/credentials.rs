//! credentials 集成测试：roundtrip、错误口令、落盘无明文秘密、截断文件报 Corrupt。

use std::fs;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use zeroize::Zeroizing;

use tk_core::credentials::{Credential, CredentialKind, CredError, CredentialStore};
use uuid::Uuid;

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
    store
        .add_host_owned(owned, owner)
        .expect("add host-owned credential");
    assert!(store.is_host_owned(owned_id));
    assert_eq!(store.owner_of(owned_id), Some(owner));
    assert_eq!(store.credential_for_owner(owner), Some(owned_id));
    assert_eq!(store.bindings_snapshot().len(), 1);

    let second = sample_password(Uuid::new_v4());
    let second_id = second.id;
    let err = store
        .add_host_owned(second, owner)
        .expect_err("duplicate owner must be rejected");
    assert!(
        err.to_string().contains("host owner"),
        "duplicate owner error must explain binding conflict, got {err}"
    );
    assert_eq!(store.owner_of(second_id), None, "rejected add leaves no binding");
    assert!(
        !store.all().iter().any(|c| c.id == second_id),
        "rejected add leaves no credential"
    );

    let err = store
        .bind_owner(owned_id, other_owner)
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

    store
        .convert_to_host(shared_id, owner)
        .expect("convert shared credential");
    assert!(store.is_host_owned(shared_id));
    assert_eq!(store.owner_of(shared_id), Some(owner));
    assert_eq!(store.all().len(), 1, "convert must not copy the credential");
    assert!(matches!(
        store.secret(shared_id).expect("secret kept"),
        CredentialKind::Password { .. }
    ));
    // 同一 owner 重复转换幂等。
    store
        .convert_to_host(shared_id, owner)
        .expect("same-owner convert is idempotent");

    let err = store
        .convert_to_host(shared_id, Uuid::new_v4())
        .expect_err("host-owned credential cannot move to another owner");
    assert!(
        err.to_string().contains("already host-owned"),
        "got {err}"
    );

    let unknown = Uuid::new_v4();
    let err = store
        .convert_to_host(unknown, Uuid::new_v4())
        .expect_err("unknown credential must be rejected");
    assert!(err.to_string().contains("not found"), "got {err}");

    let other = sample_password(Uuid::new_v4());
    let other_id = other.id;
    store.add(other).expect("add second shared credential");
    let err = store
        .convert_to_host(other_id, owner)
        .expect_err("owner already bound must be rejected");
    assert!(err.to_string().contains("host owner"), "got {err}");
    assert_eq!(store.owner_of(other_id), None, "failed convert leaves no binding");

    store.save().expect("save converted vault");
    let reopened = CredentialStore::open(&path, MASTER).expect("reopen vault");
    assert_eq!(reopened.owner_of(shared_id), Some(owner));
    assert_eq!(reopened.credential_for_owner(owner), Some(shared_id));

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

    store.bind_owner(id, owner).expect("bind shared credential");
    assert_eq!(store.owner_of(id), Some(owner));
    assert_eq!(store.unbind(id), Some(owner), "unbind returns previous owner");
    assert_eq!(store.unbind(id), None, "second unbind is a no-op");
    assert!(!store.is_host_owned(id));

    let err = store
        .bind_owner(Uuid::new_v4(), owner)
        .expect_err("unknown credential cannot be bound");
    assert!(err.to_string().contains("not found"), "got {err}");

    store.bind_owner(id, owner).expect("rebind before delete");
    assert!(store.delete(id).expect("delete owned credential"));
    assert_eq!(store.owner_of(id), None, "delete removes binding");
    assert_eq!(store.credential_for_owner(owner), None);
    assert!(store.bindings_snapshot().is_empty());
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

/// 旧文档缺 `schema_version` 字段：默认为 1 可读；保存后写 1。
#[test]
fn schema_version_defaults_to_one_and_save_writes_one() {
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
    assert_eq!(store.all().len(), 1);
    store.save().expect("save upgraded doc");

    let saved = read_age_doc(&path, MASTER);
    assert_eq!(
        saved["schema_version"],
        serde_json::json!(1),
        "保存必须写入 schema_version=1"
    );
    let _ = fs::remove_dir_all(&dir);
}

/// 读到更高 schema_version：拒绝为损坏库，文案含 unsupported vault version。
#[test]
fn unsupported_schema_version_is_reported_as_corrupt() {
    let dir = temp_dir("schema-unsupported");
    let path = dir.join("vault.age");
    write_age_doc(
        &path,
        MASTER,
        &serde_json::json!({ "schema_version": 2, "credentials": [] }),
    );

    let Some(err) = CredentialStore::open(&path, MASTER).err() else {
        panic!("schema 2 must be rejected");
    };
    match err {
        CredError::Corrupt(message) => assert!(
            message.contains("unsupported vault version"),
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
    let bindings = std::collections::HashMap::from([(id, owner)]);

    let store =
        CredentialStore::from_decrypted(&path, MASTER, credentials, bindings.clone());
    assert_eq!(store.all().len(), 1);
    assert_eq!(store.owner_of(id), Some(owner), "绑定原样保留");
    assert!(matches!(
        store.secret(id).expect("secret kept"),
        CredentialKind::Password { .. }
    ));

    store.save().expect("save adopted vault");
    let reopened = CredentialStore::open(&path, MASTER).expect("reopen");
    assert_eq!(reopened.owner_of(id), Some(owner));
    let _ = fs::remove_dir_all(&dir);
}

/// restore_document：完整文档快照覆盖内存集合与绑定；不自洽快照拒绝且不改内存。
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
    store.add(shared).expect("add shared");
    store.add_host_owned(owned, owner).expect("add host-owned");
    store.save().expect("save");

    let snapshot = store.all();
    let bindings = store.bindings_snapshot();
    store.delete(shared_id).expect("delete shared");
    store.delete(owned_id).expect("delete owned");
    assert!(store.all().is_empty());

    store
        .restore_document(snapshot.clone(), bindings.clone())
        .expect("restore snapshot");
    assert_eq!(store.all().len(), 2, "凭证恢复");
    assert_eq!(store.owner_of(owned_id), Some(owner), "绑定恢复");

    let before = store.all();
    let bad = CredentialStore::from_decrypted(&path, MASTER, Vec::new(), bindings.clone());
    let err = bad
        .restore_document(Vec::new(), bindings)
        .expect_err("binding referencing unknown credential must be rejected");
    assert!(err.to_string().contains("unknown credential"), "got {err}");
    assert!(bad.all().is_empty(), "失败不改变内存集合");
    assert_eq!(before.len(), 2);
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
        },
        Credential {
            id,
            name: String::from("second"),
            kind: duplicate.kind,
        },
    ];

    let err = store
        .restore_document(snapshot, std::collections::HashMap::new())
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
