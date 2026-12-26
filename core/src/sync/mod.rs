//! 同步引擎核心与端到端加密底座（Phase 1b + Phase 2a + Phase 2b + Phase 2c）。
//!
//! - `crypto` / `model` / `merge` / `snapshot`：离线端到端加密与记录模型（Phase 1b）；
//! - `replicas`：纯本地副本配置与 DPAPI 独立域熵凭据存储（Phase 2a / 2b / 2c）；
//! - `scheduler`：异步 [`scheduler::SyncReplicaAdapter`] trait 与单飞退避状态机；
//! - `http_client`：WebDAV / S3 / Gist 共享的硬化 HTTP/回环/XML/限流读取基础原语；
//! - `webdav`：HTTPS/回环受限重定向/RFC 7616 Digest/严格 XML WebDAV 适配器；
//! - `s3`：AWS SigV4 签名与 S3 兼容对象存储适配器（Phase 2b）；
//! - `gist`：GitHub 私密 Gist 包级分片适配器与 `TKGST1\0` 编解码（Phase 2c）；
//! - `engine`：`TKREC1\0\0` / `TKDEV1\0` 信封、Phase A 全量 diff、`space.enc` 合并与推拉编排；
//! - `lan`：Phase 3 局域网发现、配对状态机、加密分帧 TCP 与同步交换协议。

pub mod crypto;
pub mod engine;
pub mod gist;
pub mod http_client;
pub mod lan;
pub mod merge;
pub mod model;
pub mod replicas;
pub mod s3;
pub mod scheduler;
pub mod snapshot;
pub mod webdav;
