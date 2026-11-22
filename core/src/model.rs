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
}

/// 分组：书签的编号目录层级，`parent_id` 允许嵌套。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Group {
    pub id: Uuid,
    pub name: String,
    pub parent_id: Option<Uuid>,
}
