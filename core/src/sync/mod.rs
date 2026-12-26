//! 同步引擎核心与端到端加密底座（Phase 1b + Phase 2a + Phase 2b）。
//!
//! - `crypto` / `model` / `merge` / `snapshot`：离线端到端加密与记录模型（Phase 1b）；
//! - `replicas`：纯本地副本配置与 DPAPI 独立域熵凭据存储（Phase 2a / 2b）；
//! - `scheduler`：异步 [`scheduler::SyncReplicaAdapter`] trait 与单飞退避状态机；
//! - `http_client`：WebDAV 与 S3 共享的硬化 HTTP/回环/XML/限流读取基础原语；
//! - `webdav`：HTTPS/回环受限重定向/RFC 7616 Digest/严格 XML WebDAV 适配器；
//! - `s3`：AWS SigV4 签名与 S3 兼容对象存储适配器（Phase 2b）；
//! - `engine`：`TKREC1\0\0` / `TKDEV1\0` 信封、Phase A 全量 diff、`space.enc` 合并与推拉编排。

pub mod crypto;
pub mod engine;
pub mod http_client;
pub mod merge;
pub mod model;
pub mod replicas;
pub mod s3;
pub mod scheduler;
pub mod snapshot;
pub mod webdav;
