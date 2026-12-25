//! 同步引擎核心与端到端加密底座（Phase 1b）。
//!
//! 本模块保持完全离线与平台无关（仅在 `crypto::DpapiKeyProtector` 复用 Windows DPAPI 域分离接口），
//! 不接入任何网络适配器（WebDAV / S3 / Gist / LAN）。

pub mod crypto;
pub mod merge;
pub mod model;
pub mod scheduler;
pub mod snapshot;
