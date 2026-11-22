//! 领域模型：书签与分组。

use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// 书签：一台可连接主机的持久化描述。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Bookmark {
    pub id: Uuid,
    pub name: String,
    /// 所属分组；`None` 表示未分组（根层级）。
    pub group_id: Option<Uuid>,
    pub host: String,
    pub port: u16,
    pub username: String,
    /// 关联凭证的 id；凭证内容由凭证库（Task 5）管理。
    pub credential_id: Option<Uuid>,
    pub color: Option<String>,
    /// 收藏星标（M1.1 吸收段）：目录顶部"收藏"虚拟组与台账星标的数据源。
    /// serde default 向后兼容既有 bookmarks.json（缺字段 = false）。
    #[serde(default)]
    pub favorite: bool,
    /// 上次连接时间（epoch 秒；Round 9）：会话进入已建立态时由会话服务戳记
    /// 落盘。serde default 向后兼容既有数据（缺字段 = None = "—"）；
    /// 同时为 M2"最近"虚拟组的依赖字段（语义：记录时刻 = 进入已建立态）。
    #[serde(default)]
    pub last_connected_at: Option<u64>,
}

/// 分组：书签的编号目录层级，`parent_id` 允许嵌套。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Group {
    pub id: Uuid,
    pub name: String,
    pub parent_id: Option<Uuid>,
}
