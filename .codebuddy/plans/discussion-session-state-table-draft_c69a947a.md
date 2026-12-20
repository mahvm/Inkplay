---
name: discussion-session-state-table-draft
overview: 按用户要求逐表设计公共库改造，先只产出“会话状态记录表”的设计初稿供审阅，不执行代码修改。
todos:
  - id: draft-session-fields
    content: 整理discussion_sessions字段、类型、默认值与约束初稿
    status: completed
  - id: define-session-boundaries
    content: 明确本表与成员、轮次、消息表的边界
    status: completed
    dependencies:
      - draft-session-fields
  - id: define-session-migration
    content: 列出旧库补列迁移与API兼容要点
    status: completed
    dependencies:
      - draft-session-fields
---

## User Requirements
- 逐个改造公共表，本次只设计第一个表：会话状态记录表，供用户审阅。
- 表名优先沿用当前 `discussion_sessions`，定位为会话身份与状态记录表。
- 本表只记录会话级身份、状态、轮次缓存和排序信息。
- 不在本表记录正文、成员明细、消息正文、工具详情、思考过程或模型调用细节。
- 仅输出设计初稿，不执行代码修改、数据库迁移或提交。

## Product Overview
会话状态记录表用于给剧情讨论提供一个稳定的会话身份入口。所有成员、轮次、消息引用和投递记录都通过该会话编号关联。

## Core Features
- 唯一标识一个剧情讨论会话。
- 记录会话标题、状态和当前轮次缓存。
- 支持会话列表排序。
- 为后续成员表、轮次表、消息引用表和投递表提供外键锚点。

## Tech Stack Selection
- 数据库：SQLite，使用现有 `src/server/db.ts` 的主库连接。
- 表结构定义与读写入口：`src/server/discussions.ts`。
- 前端类型消费：`DiscussionSession`，页面通过 `listSessions()` 和 `getDiscussion()` 读取会话。
- 不新增依赖。

## Implementation Approach
本次只产出设计初稿，不实施。设计方向是让公共库成为“讨论调度账本”，而不是正文仓库。

`discussion_sessions` 只承担：

```text
会话身份
会话状态
当前轮次缓存
会话排序
创建和更新时间
```

不承担：

```text
成员列表
成员状态
用户输入正文
agent 返回正文
消息 id 列表
工具调用详情
reasoning
模型调用信息
```

### 初稿字段

```sql
CREATE TABLE discussion_sessions (
  id            TEXT PRIMARY KEY CHECK (length(id) = 16),
  title         TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'active'
                CHECK (status IN ('active', 'paused', 'archived', 'closed')),
  current_round INTEGER NOT NULL DEFAULT 0,
  sort_order    INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
```

字段意义：

- `id`：会话唯一编号，公共库所有讨论表的锚点。
- `title`：会话显示标题。
- `status`：会话状态。
  - `active`：正常讨论中。
  - `paused`：暂停。
  - `archived`：归档。
  - `closed`：关闭，不再继续。
- `current_round`：当前轮次缓存，权威轮次数据后续由 `discussion_rounds` 承担。
- `sort_order`：会话展示排序权重，数值越小越靠前；是否启用待用户审阅。
- `created_at`：创建时间。
- `updated_at`：最后状态或轮次变更时间。

### 保留字段

```text
id
title
current_round
created_at
updated_at
```

这些是当前已有字段，继续保留。

### 新增字段

```text
status
sort_order
```

`status` 用于表达会话生命周期。  
`sort_order` 用于提供稳定排序能力，避免完全依赖 `updated_at`。

### 不放入本表的字段

```text
agent_ids_json
member_status_json
message_ids_json
content
reasoning
tool_calls_json
model
usage_json
```

原因：

```text
成员属于成员表
轮次属于轮次表
消息引用属于消息引用表
正文和思考属于 agent 私有库
工具详情属于 agent_exchanges.tool_calls_json
```

## Implementation Notes
- 当前 `listSessions()` 按 `updated_at DESC` 排序；如果启用 `sort_order`，后续应改为 `sort_order ASC, updated_at DESC`。
- 当前 `createDiscussion()` 插入 `id/title/current_round/created_at/updated_at`；后续需要补 `status` 和 `sort_order`。
- 当前 `createRound()` 更新 `current_round` 和 `updated_at`；后续可继续沿用。
- 旧库迁移只需要补列并设置默认值：
  - `status = 'active'`
  - `sort_order = 0`
- 不需要迁移正文，因为本表本来不存正文。
- 本次不修改类型定义、DDL、迁移逻辑或页面代码。

## Directory Structure
本次仅设计，不创建或修改文件。后续用户确认后可能涉及：

```text
project-root/
└── src/server/
    └── discussions.ts  # [MODIFY] 后续实施时修改 discussion_sessions DDL、DiscussionSession 类型、toSession、listSessions、createDiscussion、createRound。
```

## Key Code Structures
当前读取结构：

```ts
export interface DiscussionSession {
  id: string;
  title: string;
  currentRound: number;
  createdAt: string;
  updatedAt: string;
}
```

后续实施时建议扩展为：

```ts
export type DiscussionSessionStatus =
  | 'active'
  | 'paused'
  | 'archived'
  | 'closed';

export interface DiscussionSession {
  id: string;
  title: string;
  status: DiscussionSessionStatus;
  currentRound: number;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}
```
