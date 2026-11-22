//! credentials 集成测试：roundtrip、错误口令、落盘无明文秘密、截断文件报 Corrupt。

use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use zeroize::Zeroizing;

use tk_core::credentials::{Credential, CredentialKind, CredentialStore, CredError};
use uuid::Uuid;

const MASTER: &str = "correct-horse-battery-staple";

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
