import { randomBytes } from 'node:crypto';
import { getDb, nowIso } from './db.ts';
import {
  writeSql,
  writeSqlBatch,
  writeSqlInsert,
} from './db-writer.ts';
import { decodeTextFile } from './chat-files.ts';
import {
  getAgentPrivateDb,
  listAgentExchanges,
  listPrivateToolCalls,
} from './agent-private-db.ts';
import {
  addAgentFileToDirectory,
  appendAgentHistoryEvents,
  deleteAgentHistory,
  ensureAgentDirectory,
  listManifestFiles,
  readAgentFileText,
  removeAgentDirectory,
  removeAgentFileFromDirectory,
} from './agent-files.ts';
import type { AiApiMode, AiSettings } from './ai/settings.ts';
import { resolveEffectiveContext } from './ai/model-context.ts';
import {
  DEFAULT_DISCUSSION_TOOL_POLICY,
  type DiscussionEvidence,
  type DiscussionToolPolicy,
} from './discussions-shared.ts';

export type { DiscussionEvidence, DiscussionToolPolicy } from './discussions-shared.ts';
export { DEFAULT_DISCUSSION_TOOL_POLICY } from './discussions-shared.ts';

export interface DiscussionAgent {
  id: string;
  name: string;
  description: string;
  skills: string;
  api: AiApiMode;
  baseUrl: string;
  model: string;
  apiKey: string | null;
  contextBudget: number;
  modelContextLimit?: number | null;
  modelContextSource?: 'known' | 'probe' | 'manual';
  maxOutputTokens: number;
  thinking: boolean;
  searchEnabled: boolean;
  searchProvider: string;
  searchEndpoint: string;
  searchApiKey: string | null;
  searchMaxResults: number;
  pinnedMaterials: DiscussionPinnedMaterial[];
  toolPolicy: DiscussionToolPolicy;
  createdAt: string;
  updatedAt: string;
}

export type DiscussionSessionStatus = 'active' | 'paused' | 'closed';

export interface DiscussionSession {
  id: string;
  title: string;
  status: DiscussionSessionStatus;
  turnNo: number;
  createdAt: string;
  updatedAt: string;
}

export type DiscussionMemberRunStatus =
  | 'idle'
  | 'queued'
  | 'running'
  | 'done'
  | 'stopped'
  | 'error';

export type DiscussionMemberStateEventType =
  | 'status'
  | 'muted'
  | 'mentioned_by'
  | 'mentions';

export interface DiscussionMember {
  agent: DiscussionAgent;
  muted: boolean;
  runStatus: DiscussionMemberRunStatus;
  mentionedByUser: boolean;
  mentionedByAgentIds: string[];
  mentionsAgentIds: string[];
  stateUpdatedAt: string | null;
}

export interface DiscussionMemberState {
  agentId: string;
  turnNo: number;
  status: DiscussionMemberRunStatus | null;
  muted: boolean;
  mentionedByUser: boolean;
  mentionedByAgentIds: string[];
  mentionsAgentIds: string[];
  updatedAt: string;
}

export type DiscussionRole = 'user' | 'agent' | 'system';

export interface DiscussionMessage {
  id: number;
  sessionId: string;
  turnNo: number | null;
  agentId: string | null;
  agentName: string | null;
  role: DiscussionRole;
  content: string;
  reasoning?: string | null;
  mentions: string[];
  status: 'streaming' | 'done' | 'stopped' | 'error';
  createdAt: string;
}

export type DiscussionMessageActivityKind = 'text' | 'tool';

export interface DiscussionMessageActivity {
  id: number;
  sessionId: string;
  turnNo: number | null;
  messageId: number;
  seq: number;
  kind: DiscussionMessageActivityKind;
  text: string;
  agentId: string | null;
  toolCallId: string | null;
  toolCallDbId: number | null;
  createdAt: string;
}

export interface DiscussionAgentFile {
  id: string;
  agentId: string;
  name: string;
  chars: number;
  size: number;
  sourceType: 'book' | 'upload';
  sourceBookId: string | null;
  edition?: 'original' | 'compressed';
  chapterSelection?: string | null;
  createdAt: string;
}

export interface DiscussionPinnedMaterial {
  id: string;
  name: string;
  fileId: string;
  sourceType: 'book' | 'upload';
  sourceBookId: string | null;
  edition?: 'original' | 'compressed';
  chapterSelection?: string | null;
  chars: number;
  size: number;
  createdAt: string;
}

export interface DiscussionToolCall {
  id: number;
  sessionId: string;
  roundNo: number;
  agentId: string | null;
  agentName: string;
  toolName: string;
  summary: string;
  result: string;
  ok: boolean;
  status: string;
  code: string | null;
  evidence: DiscussionEvidence[];
  details: Record<string, unknown>;
  durationMs: number;
  createdAt: string;
}

export interface DiscussionMention {
  id: number;
  sessionId: string;
  turnNo: number | null;
  fromAgentId: string | null;
  toAgentId: string;
  source: 'user' | 'agent';
  priority: number;
  status: 'pending' | 'delivered' | 'canceled';
  createdAt: string;
}

let ensured = false;

function migrateLegacyAiSettings(): void {
  const db = getDb();
  const tableExists = (name: string): boolean =>
    Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));

  // 不再有"默认问答智能体"概念；旧标记和历史命名一起清理。
  db.prepare('DELETE FROM app_meta WHERE key = ?').run('default_agent_id');
  db.prepare(
    `UPDATE agent_setting
        SET name = '导入的问答智能体',
            description = '由旧 ai_settings 导入，请按需编辑或删除'
      WHERE name = '默认问答智能体'
        AND description = '普通问答与内部任务使用的默认智能体'`,
  ).run();

  if (tableExists('ai_settings')) {
    const row = db.prepare('SELECT * FROM ai_settings WHERE id = 1').get() as
      | Record<string, unknown>
      | undefined;
    const agentCount = Number(
      (db.prepare('SELECT COUNT(*) n FROM agent_setting').get() as { n: number }).n,
    );

    if (row && agentCount === 0) {
      const id = randomBytes(8).toString('hex');
      const now = nowIso();
      db.prepare(
        `INSERT INTO agent_setting
           (id, name, description, skills, api, base_url, model, api_key,
            context_budget, model_context_limit, model_context_source,
            max_output_tokens, thinking, search_enabled, search_provider,
            search_endpoint, search_api_key, search_max_results,
            pinned_materials_json, tool_policy_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'none', '', NULL, 5, '[]', ?, ?, ?)`,
      ).run(
        id,
        '导入的问答智能体',
        '由旧 ai_settings 导入，请按需编辑或删除',
        '',
        normalizeApiMode(row.api),
        String(row.base_url ?? 'http://127.0.0.1:11434/v1'),
        String(row.model ?? 'qwen2.5:7b'),
        row.api_key === null || row.api_key === undefined ? null : String(row.api_key),
        Number(row.context_budget ?? 24000),
        row.model_context_limit === null || row.model_context_limit === undefined
          ? null
          : Number(row.model_context_limit),
        String(row.model_context_source ?? 'manual') as 'manual' | 'known' | 'probe',
        Number(row.max_output_tokens ?? -1),
        Number(row.task_thinking ?? 0) === 1 ? 1 : 0,
        JSON.stringify(DEFAULT_DISCUSSION_TOOL_POLICY),
        now,
        now,
      );
    }

    db.exec('DROP TABLE ai_settings');
  }
}

function migrateDiscussionRoundSchema(): void {
  const db = getDb();
  const roundColumns = db
    .prepare('PRAGMA table_info(discussion_rounds)')
    .all() as { name: string }[];
  if (
    roundColumns.length === 0 ||
    !roundColumns.some((column) => column.name === 'round_no')
  ) {
    return;
  }

  db.exec('PRAGMA foreign_keys = OFF');
  try {
    db.exec(`
      BEGIN IMMEDIATE;

      DROP TABLE IF EXISTS temp._discussion_round_map;
      CREATE TEMP TABLE _discussion_round_map AS
        SELECT id, session_id, round_no AS turn_no
          FROM discussion_rounds;

      DELETE FROM discussion_messages
       WHERE id IN (
         SELECT id FROM (
           SELECT id,
                  ROW_NUMBER() OVER (
                    PARTITION BY round_id, agent_id
                    ORDER BY id ASC
                  ) AS rn
             FROM discussion_messages
            WHERE role = 'agent'
              AND round_id IS NOT NULL
              AND agent_id IS NOT NULL
         ) WHERE rn > 1
       );

      CREATE TABLE discussion_rounds_new (
        session_id   TEXT NOT NULL REFERENCES discussion_sessions(id) ON DELETE CASCADE,
        turn_no      INTEGER NOT NULL,
        user_content TEXT NOT NULL,
        replies_json TEXT NOT NULL DEFAULT '[]',
        created_at   TEXT NOT NULL,
        updated_at   TEXT NOT NULL,
        PRIMARY KEY (session_id, turn_no)
      );

      INSERT INTO discussion_rounds_new
        (session_id, turn_no, user_content, replies_json, created_at, updated_at)
      SELECT r.session_id,
             r.round_no,
             r.user_content,
             COALESCE((
               SELECT json_group_array(id)
                 FROM (
                   SELECT m.id
                     FROM discussion_messages m
                    WHERE m.round_id = r.id
                      AND m.role = 'agent'
                    ORDER BY m.id ASC
                 )
             ), '[]'),
             r.created_at,
             COALESCE((
               SELECT MAX(m.created_at)
                 FROM discussion_messages m
                WHERE m.round_id = r.id
             ), r.created_at)
        FROM discussion_rounds r;

      CREATE TABLE discussion_messages_new (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id    TEXT NOT NULL REFERENCES discussion_sessions(id) ON DELETE CASCADE,
        turn_no       INTEGER,
        agent_id      TEXT REFERENCES agent_setting(id) ON DELETE SET NULL,
        role          TEXT NOT NULL CHECK (role IN ('user', 'agent', 'system')),
        content       TEXT NOT NULL DEFAULT '',
        mentions_json TEXT,
        status        TEXT NOT NULL DEFAULT 'done'
                      CHECK (status IN ('streaming', 'done', 'stopped', 'error')),
        created_at    TEXT NOT NULL,
        FOREIGN KEY (session_id, turn_no)
          REFERENCES discussion_rounds(session_id, turn_no) ON DELETE CASCADE
      );

      INSERT INTO discussion_messages_new
        (id, session_id, turn_no, agent_id, role, content, mentions_json, status, created_at)
      SELECT m.id,
             m.session_id,
             rm.turn_no,
             m.agent_id,
             m.role,
             m.content,
             m.mentions_json,
             m.status,
             m.created_at
        FROM discussion_messages m
        LEFT JOIN _discussion_round_map rm ON rm.id = m.round_id;

      CREATE TABLE discussion_message_activities_new (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id     TEXT NOT NULL REFERENCES discussion_sessions(id) ON DELETE CASCADE,
        turn_no        INTEGER,
        message_id     INTEGER NOT NULL REFERENCES discussion_messages(id) ON DELETE CASCADE,
        seq            INTEGER NOT NULL,
        kind           TEXT NOT NULL CHECK (kind IN ('text', 'tool')),
        text           TEXT NOT NULL DEFAULT '',
        agent_id       TEXT,
        tool_call_id   TEXT,
        tool_call_db_id INTEGER,
        created_at     TEXT NOT NULL,
        UNIQUE (message_id, seq),
        FOREIGN KEY (session_id, turn_no)
          REFERENCES discussion_rounds(session_id, turn_no) ON DELETE CASCADE
      );

      INSERT INTO discussion_message_activities_new
        (id, session_id, turn_no, message_id, seq, kind, text, agent_id,
         tool_call_id, tool_call_db_id, created_at)
      SELECT a.id,
             a.session_id,
             COALESCE(mm.turn_no, rm.turn_no),
             a.message_id,
             a.seq,
             a.kind,
             a.text,
             a.agent_id,
             a.tool_call_id,
             a.tool_call_db_id,
             a.created_at
        FROM discussion_message_activities a
        LEFT JOIN discussion_messages m ON m.id = a.message_id
        LEFT JOIN _discussion_round_map mm ON mm.id = m.round_id
        LEFT JOIN _discussion_round_map rm ON rm.id = a.round_id;

      CREATE TABLE discussion_mentions_new (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id      TEXT NOT NULL REFERENCES discussion_sessions(id) ON DELETE CASCADE,
        turn_no         INTEGER,
        from_message_id INTEGER REFERENCES discussion_messages(id) ON DELETE CASCADE,
        from_agent_id   TEXT REFERENCES agent_setting(id) ON DELETE SET NULL,
        to_agent_id     TEXT NOT NULL REFERENCES agent_setting(id) ON DELETE CASCADE,
        source          TEXT NOT NULL CHECK (source IN ('user', 'agent')),
        priority        INTEGER NOT NULL DEFAULT 1,
        status          TEXT NOT NULL CHECK (status IN ('pending', 'delivered', 'canceled')),
        created_at      TEXT NOT NULL,
        FOREIGN KEY (session_id, turn_no)
          REFERENCES discussion_rounds(session_id, turn_no) ON DELETE CASCADE
      );

      INSERT INTO discussion_mentions_new
        (id, session_id, turn_no, from_message_id, from_agent_id,
         to_agent_id, source, priority, status, created_at)
      SELECT a.id,
             a.session_id,
             COALESCE(rm.turn_no, fmr.turn_no),
             a.from_message_id,
             a.from_agent_id,
             a.to_agent_id,
             a.source,
             a.priority,
             a.status,
             a.created_at
        FROM discussion_mentions a
        LEFT JOIN _discussion_round_map rm ON rm.id = a.round_id
        LEFT JOIN discussion_messages fm ON fm.id = a.from_message_id
        LEFT JOIN _discussion_round_map fmr ON fmr.id = fm.round_id;

      DROP TABLE discussion_message_activities;
      DROP TABLE discussion_mentions;
      DROP TABLE discussion_messages;
      DROP TABLE discussion_rounds;

      ALTER TABLE discussion_rounds_new RENAME TO discussion_rounds;
      ALTER TABLE discussion_messages_new RENAME TO discussion_messages;
      ALTER TABLE discussion_message_activities_new RENAME TO discussion_message_activities;
      ALTER TABLE discussion_mentions_new RENAME TO discussion_mentions;

      DROP TABLE _discussion_round_map;

      CREATE INDEX idx_discussion_messages_session
        ON discussion_messages (session_id, id);
      CREATE UNIQUE INDEX idx_discussion_messages_agent_turn
        ON discussion_messages (session_id, turn_no, agent_id)
       WHERE role = 'agent' AND turn_no IS NOT NULL AND agent_id IS NOT NULL;
      CREATE INDEX idx_discussion_message_activities_message
        ON discussion_message_activities (message_id, seq);
      CREATE INDEX idx_discussion_mentions_pending
        ON discussion_mentions (session_id, status, id);
    `);

    const violations = db.prepare('PRAGMA foreign_key_check').all();
    if (violations.length > 0) {
      throw new Error('轮次表迁移后存在外键不一致');
    }
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // 事务可能尚未开始
    }
    throw error;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}

function migratePrivateExchangeTurnNos(): void {
  const db = getDb();
  const roundColumns = db
    .prepare('PRAGMA table_info(discussion_rounds)')
    .all() as { name: string }[];
  if (!roundColumns.some((column) => column.name === 'user_content')) return;
  const rounds = db
    .prepare(
      `SELECT session_id, turn_no, created_at
         FROM discussion_rounds
        ORDER BY created_at ASC`,
    )
    .all() as { session_id: string; turn_no: number; created_at: string }[];
  if (rounds.length === 0) return;

  const agents = db.prepare('SELECT id FROM agent_setting').all() as { id: string }[];
  for (const agent of agents) {
    const agentId = String(agent.id);
    if (!/^[0-9a-f]{16}$/.test(agentId)) continue;
    const privateDb = getAgentPrivateDb(agentId);
    const exchanges = privateDb
      .prepare('SELECT id, session_id, started_at, turn_no FROM agent_exchanges')
      .all() as { id: number; session_id: string; started_at: string; turn_no: number }[];
    const update = privateDb.prepare('UPDATE agent_exchanges SET turn_no = ? WHERE id = ?');

    for (const exchange of exchanges) {
      const startedAt = Date.parse(String(exchange.started_at ?? '')) || 0;
      const candidates = rounds.filter((round) => {
        if (round.session_id !== exchange.session_id) return false;
        const from = Date.parse(round.created_at) || 0;
        const next = rounds.find(
          (item) =>
            item.session_id === exchange.session_id &&
            Date.parse(item.created_at) > from &&
            Date.parse(item.created_at) <= Number.MAX_SAFE_INTEGER,
        );
        const to = next ? Date.parse(next.created_at) || Number.MAX_SAFE_INTEGER : Number.MAX_SAFE_INTEGER;
        return startedAt >= from && startedAt < to;
      });
      const round = candidates.at(-1);
      if (!round || Number(exchange.turn_no) === Number(round.turn_no)) continue;
      update.run(Number(round.turn_no), Number(exchange.id));
    }
  }
}

function migrateMessageRowsSchema(): void {
  const db = getDb();
  const tableExists = (name: string): boolean =>
    Boolean(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(name),
    );
  const roundColumns = db
    .prepare('PRAGMA table_info(discussion_rounds)')
    .all() as { name: string }[];
  const hasOldRounds = roundColumns.some((column) => column.name === 'user_content');
  const hasOldMessages = tableExists('discussion_messages');
  if (!hasOldRounds && !hasOldMessages) return;

  const oldRounds = hasOldRounds
    ? (db
        .prepare('SELECT * FROM discussion_rounds ORDER BY created_at ASC, turn_no ASC')
        .all() as Record<string, unknown>[])
    : [];
  const oldMessages = hasOldMessages
    ? (db.prepare('SELECT * FROM discussion_messages ORDER BY id ASC').all() as Record<
        string,
        unknown
      >[])
    : [];
  const oldMentions = tableExists('discussion_mentions')
    ? (db.prepare('SELECT * FROM discussion_mentions ORDER BY id ASC').all() as Record<
        string,
        unknown
      >[])
    : [];

  const exchangeCache = new Map<string, Record<string, unknown>[]>();
  const exchangesFor = (
    agentId: string,
    sessionId: string,
    turnNo: unknown,
  ): Record<string, unknown>[] => {
    if (!agentId || !/^[0-9a-f]{16}$/.test(agentId) || turnNo === null || turnNo === undefined) {
      return [];
    }
    const key = `${agentId}:${sessionId}`;
    let list = exchangeCache.get(key);
    if (!list) {
      list = listAgentExchanges({ agentId, sessionId });
      exchangeCache.set(key, list);
    }
    return list
      .filter((exchange) => Number(exchange.turn_no) === Number(turnNo))
      .sort((a, b) => Number(a.id) - Number(b.id));
  };

  type Entry = {
    order: number;
    oldId: number | null;
    sessionId: string;
    turnNo: number | null;
    role: string;
    agentId: string | null;
    content: string;
    createdAt: string;
  };
  const entries: Entry[] = oldMessages.map((message) => ({
    order: Number(message.id) * 10,
    oldId: Number(message.id),
    sessionId: String(message.session_id ?? ''),
    turnNo:
      message.turn_no === null || message.turn_no === undefined
        ? null
        : Number(message.turn_no),
    role: String(message.role ?? 'system'),
    agentId:
      message.agent_id === null || message.agent_id === undefined
        ? null
        : String(message.agent_id),
    content: String(message.content ?? ''),
    createdAt: String(message.created_at ?? nowIso()),
  }));

  const userKeys = new Set(
    entries
      .filter((entry) => entry.role === 'user' && entry.turnNo !== null)
      .map((entry) => `${entry.sessionId}:${entry.turnNo}`),
  );
  let syntheticOrder = oldMessages.length * 10 + 5;
  for (const round of oldRounds) {
    const sessionId = String(round.session_id ?? '');
    const turnNo = Number(round.turn_no);
    const key = `${sessionId}:${turnNo}`;
    if (userKeys.has(key)) continue;
    const firstAgentEntry = entries.find(
      (entry) =>
        entry.sessionId === sessionId &&
        entry.turnNo === turnNo &&
        entry.role !== 'user',
    );
    entries.push({
      order: firstAgentEntry ? firstAgentEntry.order - 1 : syntheticOrder++,
      oldId: null,
      sessionId,
      turnNo,
      role: 'user',
      agentId: null,
      content: String(round.user_content ?? ''),
      createdAt: String(round.created_at ?? nowIso()),
    });
    userKeys.add(key);
  }
  entries.sort((a, b) => a.order - b.order);

  db.exec('PRAGMA foreign_keys = OFF');
  try {
    db.exec('BEGIN IMMEDIATE');
    db.exec(`
      DROP TABLE IF EXISTS discussion_message_activities;
      DROP TABLE IF EXISTS discussion_mentions;
      DROP TABLE IF EXISTS discussion_messages;
      DROP TABLE IF EXISTS discussion_rounds;

      CREATE TABLE discussion_rounds (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id  TEXT NOT NULL REFERENCES discussion_sessions(id) ON DELETE CASCADE,
        turn_no     INTEGER,
        role        TEXT NOT NULL CHECK (role IN ('user', 'agent', 'system')),
        agent_id    TEXT REFERENCES agent_setting(id) ON DELETE SET NULL,
        exchange_id INTEGER,
        content     TEXT NOT NULL DEFAULT '',
        created_at  TEXT NOT NULL
      );

      CREATE TABLE discussion_mentions (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id      TEXT NOT NULL REFERENCES discussion_sessions(id) ON DELETE CASCADE,
        turn_no         INTEGER,
        from_message_id INTEGER REFERENCES discussion_rounds(id) ON DELETE SET NULL,
        from_agent_id   TEXT REFERENCES agent_setting(id) ON DELETE SET NULL,
        to_agent_id     TEXT NOT NULL REFERENCES agent_setting(id) ON DELETE CASCADE,
        source          TEXT NOT NULL CHECK (source IN ('user', 'agent')),
        priority        INTEGER NOT NULL DEFAULT 1,
        status          TEXT NOT NULL CHECK (status IN ('pending', 'delivered', 'canceled')),
        created_at      TEXT NOT NULL
      );
    `);

    const insertRound = db.prepare(
      `INSERT INTO discussion_rounds
         (session_id, turn_no, role, agent_id, exchange_id, content, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    const oldMessageToNewId = new Map<number, number>();
    const migratedAgentTurns = new Map<string, number>();

    for (const entry of entries) {
      if (entry.role === 'agent' && entry.agentId) {
        const agentTurnKey = `${entry.sessionId}:${entry.turnNo}:${entry.agentId}`;
        const existingLastId = migratedAgentTurns.get(agentTurnKey);
        if (existingLastId !== undefined) {
          if (entry.oldId !== null) oldMessageToNewId.set(entry.oldId, existingLastId);
          continue;
        }
        const exchanges = exchangesFor(entry.agentId, entry.sessionId, entry.turnNo);
        if (exchanges.length > 0) {
          let lastId = 0;
          for (const exchange of exchanges) {
            const info = insertRound.run(
              entry.sessionId,
              entry.turnNo,
              'agent',
              entry.agentId,
              Number(exchange.id),
              '',
              String(exchange.started_at ?? entry.createdAt),
            );
            lastId = Number(info.lastInsertRowid);
          }
          migratedAgentTurns.set(agentTurnKey, lastId);
          if (entry.oldId !== null) oldMessageToNewId.set(entry.oldId, lastId);
          continue;
        }
      }
      const info = insertRound.run(
        entry.sessionId,
        entry.turnNo,
        entry.role === 'agent' || entry.role === 'user' ? entry.role : 'system',
        entry.role === 'agent' ? entry.agentId : null,
        null,
        entry.content,
        entry.createdAt,
      );
      if (entry.oldId !== null) oldMessageToNewId.set(entry.oldId, Number(info.lastInsertRowid));
    }

    const insertMention = db.prepare(
      `INSERT INTO discussion_mentions
         (session_id, turn_no, from_message_id, from_agent_id, to_agent_id,
          source, priority, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const mention of oldMentions) {
      const oldFromMessageId =
        mention.from_message_id === null || mention.from_message_id === undefined
          ? null
          : Number(mention.from_message_id);
      const newFromMessageId =
        oldFromMessageId === null ? null : oldMessageToNewId.get(oldFromMessageId) ?? null;
      try {
        insertMention.run(
          String(mention.session_id ?? ''),
          mention.turn_no === null || mention.turn_no === undefined
            ? null
            : Number(mention.turn_no),
          newFromMessageId,
          mention.from_agent_id === null || mention.from_agent_id === undefined
            ? null
            : String(mention.from_agent_id),
          String(mention.to_agent_id ?? ''),
          String(mention.source ?? 'user'),
          Number(mention.priority ?? 1),
          String(mention.status ?? 'pending'),
          String(mention.created_at ?? nowIso()),
        );
      } catch {
        // 旧数据可能引用了已删除的成员，迁移时跳过无法满足外键的点名记录。
      }
    }

    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_discussion_rounds_agent_exchange
        ON discussion_rounds (agent_id, exchange_id)
       WHERE role = 'agent' AND agent_id IS NOT NULL AND exchange_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_discussion_rounds_session
        ON discussion_rounds (session_id, id);
      CREATE INDEX IF NOT EXISTS idx_discussion_rounds_session_turn
        ON discussion_rounds (session_id, turn_no, id);
      CREATE INDEX IF NOT EXISTS idx_discussion_mentions_pending
        ON discussion_mentions (session_id, status, id);
    `);
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // 事务可能尚未开始
    }
    throw error;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}

export function ensureDiscussionTables(): void {
  if (ensured) return;

  const tableExists = (name: string): boolean =>
    Boolean(
      getDb()
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(name),
    );

  if (tableExists('discussion_agents') && !tableExists('agent_setting')) {
    getDb().exec('ALTER TABLE discussion_agents RENAME TO agent_setting');
  }

  if (tableExists('discussion_members')) {
    const memberColumns = getDb()
      .prepare('PRAGMA table_info(discussion_members)')
      .all() as { name: string }[];
    if (
      memberColumns.some((column) => column.name === 'muted') ||
      memberColumns.some((column) => column.name === 'sort_order')
    ) {
      getDb().exec(`
        CREATE TABLE discussion_members_new (
          session_id TEXT NOT NULL REFERENCES discussion_sessions(id) ON DELETE CASCADE,
          agent_id   TEXT NOT NULL REFERENCES agent_setting(id) ON DELETE CASCADE,
          PRIMARY KEY (session_id, agent_id)
        );
        INSERT INTO discussion_members_new (session_id, agent_id)
          SELECT session_id, agent_id FROM discussion_members;
        DROP TABLE discussion_members;
        ALTER TABLE discussion_members_new RENAME TO discussion_members;
      `);
    }
  }

  if (tableExists('discussion_sessions')) {
    const sessionColumns = getDb()
      .prepare('PRAGMA table_info(discussion_sessions)')
      .all() as { name: string }[];
    const hasCurrentRound = sessionColumns.some((column) => column.name === 'current_round');
    const hasTurnNo = sessionColumns.some((column) => column.name === 'turn_no');
    const hasStatus = sessionColumns.some((column) => column.name === 'status');

    if (hasCurrentRound && !hasTurnNo) {
      getDb().exec('ALTER TABLE discussion_sessions RENAME COLUMN current_round TO turn_no');
    }
    if (!hasStatus) {
      getDb().exec(
        "ALTER TABLE discussion_sessions ADD COLUMN status TEXT NOT NULL DEFAULT 'active'",
      );
    }
  }

  migrateDiscussionRoundSchema();

  getDb().exec(`
    CREATE TABLE IF NOT EXISTS agent_setting (
      id                TEXT PRIMARY KEY CHECK (length(id) = 16),
      name              TEXT NOT NULL,
      description       TEXT NOT NULL DEFAULT '',
      skills            TEXT NOT NULL DEFAULT '',
      api               TEXT NOT NULL DEFAULT 'auto',
      base_url          TEXT NOT NULL,
      model             TEXT NOT NULL,
      api_key           TEXT,
      context_budget    INTEGER NOT NULL DEFAULT 24000,
      model_context_limit INTEGER,
      model_context_source TEXT NOT NULL DEFAULT 'manual',
      max_output_tokens INTEGER NOT NULL DEFAULT -1,
      thinking          INTEGER NOT NULL DEFAULT 0,
      search_enabled    INTEGER NOT NULL DEFAULT 0,
      search_provider   TEXT NOT NULL DEFAULT 'none',
      search_endpoint   TEXT NOT NULL DEFAULT '',
      search_api_key    TEXT,
      search_max_results INTEGER NOT NULL DEFAULT 5,
      pinned_materials_json TEXT NOT NULL DEFAULT '[]',
      tool_policy_json  TEXT NOT NULL DEFAULT '{}',
      created_at        TEXT NOT NULL,
      updated_at        TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS discussion_sessions (
      id         TEXT PRIMARY KEY CHECK (length(id) = 16),
      title      TEXT NOT NULL DEFAULT '',
      status     TEXT NOT NULL DEFAULT 'active'
                 CHECK (status IN ('active', 'paused', 'closed')),
      turn_no    INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS discussion_members (
      session_id TEXT NOT NULL REFERENCES discussion_sessions(id) ON DELETE CASCADE,
      agent_id   TEXT NOT NULL REFERENCES agent_setting(id) ON DELETE CASCADE,
      PRIMARY KEY (session_id, agent_id)
    );

    CREATE TABLE IF NOT EXISTS discussion_member_state_events (
      id                    INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id            TEXT NOT NULL REFERENCES discussion_sessions(id) ON DELETE CASCADE,
      agent_id              TEXT NOT NULL REFERENCES agent_setting(id) ON DELETE CASCADE,
      turn_no               INTEGER NOT NULL,
      event_type            TEXT NOT NULL
                            CHECK (event_type IN ('status', 'muted', 'mentioned_by', 'mentions')),
      status                TEXT,
      muted                 INTEGER,
      from_user             INTEGER NOT NULL DEFAULT 0,
      from_agent_ids_json   TEXT NOT NULL DEFAULT '[]',
      to_agent_ids_json     TEXT NOT NULL DEFAULT '[]',
      created_at            TEXT NOT NULL,
      updated_at            TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_member_state_events_session_agent
      ON discussion_member_state_events (session_id, agent_id, id);

    CREATE TABLE IF NOT EXISTS discussion_rounds (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id  TEXT NOT NULL REFERENCES discussion_sessions(id) ON DELETE CASCADE,
      turn_no     INTEGER,
      role        TEXT NOT NULL CHECK (role IN ('user', 'agent', 'system')),
      agent_id    TEXT REFERENCES agent_setting(id) ON DELETE SET NULL,
      exchange_id INTEGER,
      content     TEXT NOT NULL DEFAULT '',
      created_at  TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS discussion_mentions (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id      TEXT NOT NULL REFERENCES discussion_sessions(id) ON DELETE CASCADE,
      turn_no         INTEGER,
      from_message_id INTEGER REFERENCES discussion_rounds(id) ON DELETE SET NULL,
      from_agent_id   TEXT REFERENCES agent_setting(id) ON DELETE SET NULL,
      to_agent_id     TEXT NOT NULL REFERENCES agent_setting(id) ON DELETE CASCADE,
      source          TEXT NOT NULL CHECK (source IN ('user', 'agent')),
      priority        INTEGER NOT NULL DEFAULT 1,
      status          TEXT NOT NULL CHECK (status IN ('pending', 'delivered', 'canceled')),
      created_at      TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS discussion_agent_files (
      id         TEXT PRIMARY KEY CHECK (length(id) = 16),
      agent_id   TEXT NOT NULL REFERENCES agent_setting(id) ON DELETE CASCADE,
      name       TEXT NOT NULL,
      chars      INTEGER NOT NULL DEFAULT 0,
      size       INTEGER NOT NULL DEFAULT 0,
      content    TEXT NOT NULL,
      source_type TEXT NOT NULL DEFAULT 'upload',
      source_book_id TEXT,
      edition TEXT NOT NULL DEFAULT 'original',
      chapter_selection TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_discussion_agent_files_agent
      ON discussion_agent_files (agent_id, created_at);
  `);

  const fileColumns = getDb()
    .prepare('PRAGMA table_info(discussion_agent_files)')
    .all() as { name: string }[];
  for (const [name, ddl] of [
    ['source_type', "ALTER TABLE discussion_agent_files ADD COLUMN source_type TEXT NOT NULL DEFAULT 'upload'"],
    ['source_book_id', 'ALTER TABLE discussion_agent_files ADD COLUMN source_book_id TEXT'],
    ['edition', "ALTER TABLE discussion_agent_files ADD COLUMN edition TEXT NOT NULL DEFAULT 'original'"],
    ['chapter_selection', 'ALTER TABLE discussion_agent_files ADD COLUMN chapter_selection TEXT'],
  ] as const) {
    if (!fileColumns.some((column) => column.name === name)) getDb().exec(ddl);
  }

  const agentColumns = getDb()
    .prepare('PRAGMA table_info(agent_setting)')
    .all() as { name: string }[];
  const addAgentColumn = (name: string, ddl: string) => {
    if (!agentColumns.some((column) => column.name === name)) getDb().exec(ddl);
  };
  addAgentColumn(
    'api',
    "ALTER TABLE agent_setting ADD COLUMN api TEXT NOT NULL DEFAULT 'auto'",
  );
  addAgentColumn(
    'skills',
    "ALTER TABLE agent_setting ADD COLUMN skills TEXT NOT NULL DEFAULT ''",
  );
  addAgentColumn(
    'search_enabled',
    'ALTER TABLE agent_setting ADD COLUMN search_enabled INTEGER NOT NULL DEFAULT 0',
  );
  addAgentColumn(
    'search_provider',
    "ALTER TABLE agent_setting ADD COLUMN search_provider TEXT NOT NULL DEFAULT 'none'",
  );
  addAgentColumn(
    'search_endpoint',
    "ALTER TABLE agent_setting ADD COLUMN search_endpoint TEXT NOT NULL DEFAULT ''",
  );
  addAgentColumn(
    'search_api_key',
    'ALTER TABLE agent_setting ADD COLUMN search_api_key TEXT',
  );
  addAgentColumn(
    'search_max_results',
    'ALTER TABLE agent_setting ADD COLUMN search_max_results INTEGER NOT NULL DEFAULT 5',
  );
  addAgentColumn(
    'tool_policy_json',
    "ALTER TABLE agent_setting ADD COLUMN tool_policy_json TEXT NOT NULL DEFAULT '{}'",
  );
  addAgentColumn(
    'pinned_materials_json',
    "ALTER TABLE agent_setting ADD COLUMN pinned_materials_json TEXT NOT NULL DEFAULT '[]'",
  );
  addAgentColumn(
    'model_context_limit',
    'ALTER TABLE agent_setting ADD COLUMN model_context_limit INTEGER',
  );
  addAgentColumn(
    'model_context_source',
    "ALTER TABLE agent_setting ADD COLUMN model_context_source TEXT NOT NULL DEFAULT 'manual'",
  );

  migrateLegacyAiSettings();
  migratePrivateExchangeTurnNos();
  migrateMessageRowsSchema();

  getDb().exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_discussion_rounds_agent_exchange
      ON discussion_rounds (agent_id, exchange_id)
     WHERE role = 'agent' AND agent_id IS NOT NULL AND exchange_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_discussion_rounds_session
      ON discussion_rounds (session_id, id);
    CREATE INDEX IF NOT EXISTS idx_discussion_rounds_session_turn
      ON discussion_rounds (session_id, turn_no, id);
    CREATE INDEX IF NOT EXISTS idx_discussion_mentions_pending
      ON discussion_mentions (session_id, status, id);
  `);

  ensured = true;
}

function normalizeToolPolicy(value: unknown): DiscussionToolPolicy {
  const source = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  const numberOr = (key: keyof DiscussionToolPolicy, fallback: number) => {
    const parsed = Number(source[key]);
    return Number.isFinite(parsed) ? parsed : fallback;
  };

  const allowlist = Array.isArray(source.allowlist)
    ? source.allowlist.map(String).filter(Boolean)
    : DEFAULT_DISCUSSION_TOOL_POLICY.allowlist;

  return {
    allowlist,
    maxRounds: Math.max(2, Math.min(50, Math.floor(numberOr('maxRounds', 8)))),
    maxCalls: Math.max(4, Math.min(200, Math.floor(numberOr('maxCalls', 20)))),
    repeatNoteAt: Math.max(2, Math.min(10, Math.floor(numberOr('repeatNoteAt', 3)))),
    repeatStopAt: Math.max(3, Math.min(50, Math.floor(numberOr('repeatStopAt', 5)))),
    finalizationAttempts: Math.max(1, Math.min(4, Math.floor(numberOr('finalizationAttempts', 2)))),
    webTimeoutMs: Math.max(1000, Math.min(120000, Math.floor(numberOr('webTimeoutMs', 30000)))),
  };
}

function parseJsonRecord(value: unknown, fallback: Record<string, unknown>): Record<string, unknown> {
  if (typeof value !== 'string') return fallback;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : fallback;
  } catch {
    return fallback;
  }
}

function parseJsonArray(value: unknown): unknown[] {
  if (typeof value !== 'string') return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function parsePinnedMaterials(value: unknown): DiscussionPinnedMaterial[] {
  const rows = parseJsonArray(value);
  return rows.flatMap((row) => {
    if (!row || typeof row !== 'object') return [];
    const item = row as Record<string, unknown>;
    const fileId = String(item.fileId ?? '');
    if (!fileId) return [];
    return [
      {
        id: String(item.id ?? fileId),
        name: String(item.name ?? '正本资料'),
        fileId,
        sourceType: String(item.sourceType ?? 'upload') === 'book' ? 'book' : 'upload',
        sourceBookId:
          item.sourceBookId === null || item.sourceBookId === undefined
            ? null
            : String(item.sourceBookId),
        edition: String(item.edition ?? 'original') === 'compressed' ? 'compressed' : 'original',
        chapterSelection:
          item.chapterSelection === null || item.chapterSelection === undefined
            ? null
            : String(item.chapterSelection),
        chars: Number(item.chars ?? 0),
        size: Number(item.size ?? 0),
        createdAt: String(item.createdAt ?? ''),
      },
    ];
  });
}

function normalizeApiMode(value: unknown): AiApiMode {
  if (
    value === 'openai-completions' ||
    value === 'anthropic-messages' ||
    value === 'ollama-native'
  ) {
    return value;
  }
  return 'auto';
}

function toAgent(r: Record<string, unknown>): DiscussionAgent {
  return {
    id: String(r.id),
    name: String(r.name),
    description: String(r.description ?? ''),
    skills: String(r.skills ?? ''),
    api: normalizeApiMode(r.api),
    baseUrl: String(r.base_url),
    model: String(r.model),
    apiKey: r.api_key === null || r.api_key === undefined ? null : String(r.api_key),
    contextBudget: Number(r.context_budget ?? 24000),
    modelContextLimit:
      r.model_context_limit === null || r.model_context_limit === undefined
        ? null
        : Number(r.model_context_limit),
    modelContextSource: String(r.model_context_source ?? 'manual') as DiscussionAgent['modelContextSource'],
    maxOutputTokens: Number(r.max_output_tokens ?? -1),
    thinking: Number(r.thinking ?? 0) === 1,
    searchEnabled: Number(r.search_enabled ?? 0) === 1,
    searchProvider: String(r.search_provider ?? 'none'),
    searchEndpoint: String(r.search_endpoint ?? ''),
    searchApiKey:
      r.search_api_key === null || r.search_api_key === undefined
        ? null
        : String(r.search_api_key),
    searchMaxResults: Number(r.search_max_results ?? 5),
    pinnedMaterials: parsePinnedMaterials(r.pinned_materials_json),
    toolPolicy: normalizeToolPolicy(parseJsonRecord(r.tool_policy_json, {})),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function toSession(r: Record<string, unknown>): DiscussionSession {
  const status = String(r.status ?? 'active');
  return {
    id: String(r.id),
    title: String(r.title ?? ''),
    status: status === 'paused' || status === 'closed' ? status : 'active',
    turnNo: Number(r.turn_no ?? r.current_round ?? 0),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

interface DiscussionMessageGroup {
  representativeId: number;
  rowIds: number[];
  exchangeIds: number[];
  role: DiscussionRole;
  turnNo: number | null;
  agentId: string | null;
  agentName: string | null;
  content: string;
  createdAt: string;
}

function loadMessageGroups(sessionId: string): {
  groups: DiscussionMessageGroup[];
  statusByTurnAgent: Map<string, DiscussionMemberRunStatus>;
} {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT r.id, r.session_id, r.turn_no, r.role, r.agent_id, r.exchange_id, r.content, r.created_at,
              a.name AS agent_name
         FROM discussion_rounds r
         LEFT JOIN agent_setting a ON a.id = r.agent_id
        WHERE r.session_id = ?
        ORDER BY r.id ASC`,
    )
    .all(sessionId) as Record<string, unknown>[];

  const statusByTurnAgent = new Map<string, DiscussionMemberRunStatus>();
  const stateRows = db
    .prepare(
      `SELECT turn_no, agent_id, status
         FROM discussion_member_state_events
        WHERE session_id = ? AND event_type = 'status' AND agent_id IS NOT NULL
        ORDER BY id ASC`,
    )
    .all(sessionId) as Record<string, unknown>[];
  for (const row of stateRows) {
    const turnNo = row.turn_no === null || row.turn_no === undefined ? null : Number(row.turn_no);
    if (turnNo === null) continue;
    const status = String(row.status ?? '');
    if (!status) continue;
    statusByTurnAgent.set(
      `${turnNo}:${String(row.agent_id)}`,
      status as DiscussionMemberRunStatus,
    );
  }

  const groups: DiscussionMessageGroup[] = [];
  const agentGroups = new Map<string, DiscussionMessageGroup>();
  for (const row of rows) {
    const role = String(row.role) as DiscussionRole;
    const turnNo = row.turn_no === null || row.turn_no === undefined ? null : Number(row.turn_no);
    const agentId =
      row.agent_id === null || row.agent_id === undefined ? null : String(row.agent_id);
    const agentName =
      row.agent_name === null || row.agent_name === undefined ? null : String(row.agent_name);
    const content = String(row.content ?? '');
    const createdAt = String(row.created_at);

    if (role === 'agent' && agentId) {
      const key = turnNo === null ? `row:${String(row.id)}` : `${turnNo}:${agentId}`;
      const existing = agentGroups.get(key);
      if (existing) {
        existing.representativeId = Number(row.id);
        existing.rowIds.push(Number(row.id));
        if (row.exchange_id !== null && row.exchange_id !== undefined) {
          existing.exchangeIds.push(Number(row.exchange_id));
        }
        if (!existing.agentName && agentName) existing.agentName = agentName;
        if (content) existing.content = content;
        continue;
      }
      const group: DiscussionMessageGroup = {
        representativeId: Number(row.id),
        rowIds: [Number(row.id)],
        exchangeIds:
          row.exchange_id === null || row.exchange_id === undefined
            ? []
            : [Number(row.exchange_id)],
        role,
        turnNo,
        agentId,
        agentName,
        content,
        createdAt,
      };
      agentGroups.set(key, group);
      groups.push(group);
      continue;
    }

    groups.push({
      representativeId: Number(row.id),
      rowIds: [Number(row.id)],
      exchangeIds: [],
      role,
      turnNo,
      agentId,
      agentName,
      content,
      createdAt,
    });
  }

  return { groups, statusByTurnAgent };
}

function loadExchangesForGroups(
  sessionId: string,
  groups: DiscussionMessageGroup[],
): Map<string, Map<number, Record<string, unknown>>> {
  const byAgent = new Map<string, Map<number, Record<string, unknown>>>();
  for (const group of groups) {
    if (group.role !== 'agent' || !group.agentId || group.exchangeIds.length === 0) continue;
    if (byAgent.has(group.agentId)) continue;
    const exchanges = listAgentExchanges({ agentId: group.agentId, sessionId });
    const map = new Map<number, Record<string, unknown>>();
    for (const exchange of exchanges) {
      map.set(Number(exchange.id), exchange);
    }
    byAgent.set(group.agentId, map);
  }
  return byAgent;
}

function getGroupExchanges(
  group: DiscussionMessageGroup,
  exchangesByAgent: Map<string, Map<number, Record<string, unknown>>>,
): Record<string, unknown>[] {
  if (group.role !== 'agent' || !group.agentId || group.exchangeIds.length === 0) return [];
  const exchangeMap = exchangesByAgent.get(group.agentId);
  if (!exchangeMap) return [];
  return group.exchangeIds
    .map((id) => exchangeMap.get(id))
    .filter((item): item is Record<string, unknown> => Boolean(item))
    .sort((a, b) => Number(a.id) - Number(b.id));
}

function deriveMessageStatus(
  status: DiscussionMemberRunStatus | undefined,
): DiscussionMessage['status'] {
  if (status === 'stopped') return 'stopped';
  if (status === 'error') return 'error';
  if (status === 'running') return 'streaming';
  return 'done';
}

function toMention(r: Record<string, unknown>): DiscussionMention {
  return {
    id: Number(r.id),
    sessionId: String(r.session_id),
    turnNo: r.turn_no === null || r.turn_no === undefined ? null : Number(r.turn_no),
    fromAgentId:
      r.from_agent_id === null || r.from_agent_id === undefined ? null : String(r.from_agent_id),
    toAgentId: String(r.to_agent_id),
    source: String(r.source) as 'user' | 'agent',
    priority: Number(r.priority ?? 1),
    status: String(r.status) as 'pending' | 'delivered' | 'canceled',
    createdAt: String(r.created_at),
  };
}

/**
 * 智能体自身提示词：用户填写的描述与技能，所有任务每次都加入。
 * 这里只负责表达"这个智能体是谁、会什么"，不写任务角色的覆盖规则。
 */
export function buildAgentPrompt(agent: DiscussionAgent): string {
  return [
    '## 智能体自身提示词（用户配置，每次加入）',
    '【描述】',
    agent.description || '（未填写）',
    '【技能】',
    agent.skills || '（未填写）',
  ].join('\n');
}

export function agentSettings(agent: DiscussionAgent): AiSettings {
  const effective = resolveEffectiveContext(
    {
      baseUrl: agent.baseUrl,
      model: agent.model,
      contextBudget: agent.contextBudget,
    },
    {
      limit: agent.modelContextLimit,
      source: agent.modelContextSource,
    },
  );

  return {
    api: agent.api,
    baseUrl: agent.baseUrl,
    model: agent.model,
    apiKey: agent.apiKey,
    contextBudget: effective.budget,
    modelContextLimit: effective.limit,
    modelContextSource: effective.source,
    maxOutputTokens: agent.maxOutputTokens,
    taskThinking: agent.thinking,
  };
}

export async function listAgents(): Promise<DiscussionAgent[]> {
  ensureDiscussionTables();
  const rows = getDb()
    .prepare('SELECT * FROM agent_setting ORDER BY created_at DESC')
    .all() as Record<string, unknown>[];
  return rows.map(toAgent);
}

export async function getAgent(id: string): Promise<DiscussionAgent | null> {
  ensureDiscussionTables();
  const row = getDb()
    .prepare('SELECT * FROM agent_setting WHERE id = ?')
    .get(id) as Record<string, unknown> | undefined;
  return row ? toAgent(row) : null;
}

export async function createAgent(input: {
  name: string;
  description: string;
  skills?: string;
  api?: AiApiMode;
  baseUrl: string;
  model: string;
  apiKey: string | null;
  contextBudget: number;
  modelContextLimit?: number | null;
  modelContextSource?: DiscussionAgent['modelContextSource'];
  maxOutputTokens: number;
  thinking: boolean;
  searchEnabled: boolean;
  searchProvider: string;
  searchEndpoint: string;
  searchApiKey: string | null;
  searchMaxResults: number;
  pinnedMaterials?: DiscussionPinnedMaterial[];
  toolPolicy?: DiscussionToolPolicy;
}): Promise<DiscussionAgent> {
  ensureDiscussionTables();
  const id = randomBytes(8).toString('hex');
  const now = nowIso();

  await ensureAgentDirectory(id);

  await writeSql(
    `INSERT INTO agent_setting
       (id, name, description, skills, api, base_url, model, api_key,
        context_budget, model_context_limit, model_context_source,
        max_output_tokens, thinking,
        search_enabled, search_provider, search_endpoint, search_api_key, search_max_results,
        pinned_materials_json, tool_policy_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.name,
      input.description,
      input.skills ?? '',
      normalizeApiMode(input.api),
      input.baseUrl,
      input.model,
      input.apiKey,
      input.contextBudget,
      input.modelContextLimit ?? null,
      input.modelContextSource ?? 'manual',
      input.maxOutputTokens,
      input.thinking ? 1 : 0,
      input.searchEnabled ? 1 : 0,
      input.searchProvider,
      input.searchEndpoint,
      input.searchApiKey,
      input.searchMaxResults,
      JSON.stringify(input.pinnedMaterials ?? []),
      JSON.stringify(normalizeToolPolicy(input.toolPolicy ?? {})),
      now,
      now,
    ],
  );

  return (await getAgent(id))!;
}

export async function updateAgent(
  id: string,
  input: {
    name: string;
    description: string;
    skills?: string;
    api?: AiApiMode;
    baseUrl: string;
    model: string;
    apiKey: string | null;
    contextBudget: number;
    modelContextLimit?: number | null;
    modelContextSource?: DiscussionAgent['modelContextSource'];
    maxOutputTokens: number;
    thinking: boolean;
    searchEnabled: boolean;
    searchProvider: string;
    searchEndpoint: string;
    searchApiKey: string | null;
    searchMaxResults: number;
    pinnedMaterials?: DiscussionPinnedMaterial[];
    toolPolicy?: DiscussionToolPolicy;
  },
): Promise<void> {
  ensureDiscussionTables();
  const current = await getAgent(id);
  const api = input.api === undefined ? (current?.api ?? 'auto') : normalizeApiMode(input.api);
  await writeSql(
    `UPDATE agent_setting
        SET name = ?, description = ?, skills = ?, api = ?, base_url = ?, model = ?, api_key = ?,
            context_budget = ?, model_context_limit = ?, model_context_source = ?,
            max_output_tokens = ?, thinking = ?,
            search_enabled = ?, search_provider = ?, search_endpoint = ?,
            search_api_key = ?, search_max_results = ?,
            pinned_materials_json = ?, tool_policy_json = ?,
            updated_at = ?
      WHERE id = ?`,
    [
      input.name,
      input.description,
      input.skills ?? '',
      api,
      input.baseUrl,
      input.model,
      input.apiKey,
      input.contextBudget,
      input.modelContextLimit ?? null,
      input.modelContextSource ?? 'manual',
      input.maxOutputTokens,
      input.thinking ? 1 : 0,
      input.searchEnabled ? 1 : 0,
      input.searchProvider,
      input.searchEndpoint,
      input.searchApiKey,
      input.searchMaxResults,
      JSON.stringify(input.pinnedMaterials ?? []),
      JSON.stringify(normalizeToolPolicy(input.toolPolicy ?? {})),
      nowIso(),
      id,
    ],
  );
}

export async function deleteAgent(id: string): Promise<void> {
  ensureDiscussionTables();
  await writeSql('DELETE FROM agent_setting WHERE id = ?', [id]);
  await removeAgentDirectory(id);
}

export async function listSessions(): Promise<DiscussionSession[]> {
  ensureDiscussionTables();
  const rows = getDb()
    .prepare('SELECT * FROM discussion_sessions ORDER BY updated_at DESC')
    .all() as Record<string, unknown>[];
  return rows.map(toSession);
}

export async function getDiscussion(id: string): Promise<DiscussionSession | null> {
  ensureDiscussionTables();
  const row = getDb()
    .prepare('SELECT * FROM discussion_sessions WHERE id = ?')
    .get(id) as Record<string, unknown> | undefined;
  return row ? toSession(row) : null;
}

/** 新建讨论，默认把所有智能体拉进群 */
export async function createDiscussion(title: string): Promise<DiscussionSession> {
  ensureDiscussionTables();
  const id = randomBytes(8).toString('hex');
  const now = nowIso();
  const agents = getDb()
    .prepare('SELECT id FROM agent_setting ORDER BY created_at ASC')
    .all() as { id: string }[];

  const statements: { sql: string; params: (string | number | null)[] }[] = [
    {
      sql: `INSERT INTO discussion_sessions
              (id, title, status, turn_no, created_at, updated_at)
            VALUES (?, ?, 'active', 0, ?, ?)`,
      params: [id, title, now, now],
    },
    ...agents.map((agent) => ({
      sql: `INSERT INTO discussion_members (session_id, agent_id)
            VALUES (?, ?)`,
      params: [id, agent.id],
    })),
  ];

  await writeSqlBatch({ transaction: true, statements });

  return (await getDiscussion(id))!;
}

export async function deleteDiscussion(id: string): Promise<void> {
  ensureDiscussionTables();
  const agentIds = (
    getDb()
      .prepare('SELECT agent_id FROM discussion_members WHERE session_id = ?')
      .all(id) as { agent_id: string }[]
  ).map((row) => String(row.agent_id));

  await writeSql('DELETE FROM discussion_sessions WHERE id = ?', [id]);

  for (const agentId of agentIds) {
    await deleteAgentHistory(agentId, id);
  }
}

export async function listMembers(sessionId: string): Promise<DiscussionMember[]> {
  ensureDiscussionTables();
  const rows = getDb()
    .prepare(
      `SELECT a.*
         FROM discussion_members m
         JOIN agent_setting a ON a.id = m.agent_id
        WHERE m.session_id = ?
        ORDER BY a.created_at ASC, a.id ASC`,
    )
    .all(sessionId) as Record<string, unknown>[];

  const states = await listMemberStates(sessionId);
  const stateByAgent = new Map(states.map((state) => [state.agentId, state]));

  return rows.map((row) => {
    const agent = toAgent(row);
    const state = stateByAgent.get(agent.id);
    return {
      agent,
      muted: state?.muted ?? false,
      runStatus: state?.status ?? 'idle',
      mentionedByUser: state?.mentionedByUser ?? false,
      mentionedByAgentIds: state?.mentionedByAgentIds ?? [],
      mentionsAgentIds: state?.mentionsAgentIds ?? [],
      stateUpdatedAt: state?.updatedAt ?? null,
    };
  });
}

export async function appendMemberStateEvent(input: {
  sessionId: string;
  agentId: string;
  turnNo: number;
  eventType: DiscussionMemberStateEventType;
  status?: DiscussionMemberRunStatus | null;
  muted?: boolean | null;
  fromUser?: boolean;
  fromAgentIds?: string[];
  toAgentIds?: string[];
}): Promise<number> {
  ensureDiscussionTables();
  const now = nowIso();
  return writeSqlInsert(
    `INSERT INTO discussion_member_state_events
       (session_id, agent_id, turn_no, event_type, status, muted,
        from_user, from_agent_ids_json, to_agent_ids_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      input.sessionId,
      input.agentId,
      input.turnNo,
      input.eventType,
      input.status ?? null,
      input.muted === undefined || input.muted === null ? null : input.muted ? 1 : 0,
      input.fromUser ? 1 : 0,
      JSON.stringify(input.fromAgentIds ?? []),
      JSON.stringify(input.toAgentIds ?? []),
      now,
      now,
    ],
  );
}

export async function listMemberStates(sessionId: string): Promise<DiscussionMemberState[]> {
  ensureDiscussionTables();
  const rows = getDb()
    .prepare(
      `SELECT * FROM discussion_member_state_events
        WHERE session_id = ?
        ORDER BY id ASC`,
    )
    .all(sessionId) as Record<string, unknown>[];
  if (rows.length === 0) return [];

  const currentTurn = Math.max(...rows.map((row) => Number(row.turn_no ?? 0)));
  const byAgent = new Map<string, DiscussionMemberState>();

  for (const row of rows) {
    const agentId = String(row.agent_id);
    const state: DiscussionMemberState = byAgent.get(agentId) ?? {
      agentId,
      turnNo: Number(row.turn_no ?? 0),
      status: null,
      muted: false,
      mentionedByUser: false,
      mentionedByAgentIds: [],
      mentionsAgentIds: [],
      updatedAt: String(row.updated_at ?? row.created_at ?? ''),
    };
    const eventType = String(row.event_type);
    const turnNo = Number(row.turn_no ?? 0);

    if (eventType === 'status') {
      state.status = String(row.status ?? 'idle') as DiscussionMemberRunStatus;
      state.turnNo = turnNo;
    } else if (eventType === 'muted') {
      state.muted = Number(row.muted ?? 0) === 1;
      state.turnNo = turnNo;
    } else if (eventType === 'mentioned_by' && turnNo === currentTurn) {
      state.mentionedByUser = Number(row.from_user ?? 0) === 1 || state.mentionedByUser;
      state.mentionedByAgentIds = [
        ...new Set([
          ...state.mentionedByAgentIds,
          ...parseJsonArray(row.from_agent_ids_json).map(String),
        ]),
      ];
      state.turnNo = turnNo;
    } else if (eventType === 'mentions' && turnNo === currentTurn) {
      state.mentionsAgentIds = [
        ...new Set([
          ...state.mentionsAgentIds,
          ...parseJsonArray(row.to_agent_ids_json).map(String),
        ]),
      ];
      state.turnNo = turnNo;
    }

    state.updatedAt = String(row.updated_at ?? row.created_at ?? state.updatedAt);
    byAgent.set(agentId, state);
  }

  return [...byAgent.values()];
}

export async function setMemberMuted(
  sessionId: string,
  agentId: string,
  muted: boolean,
): Promise<void> {
  ensureDiscussionTables();
  const session = await getDiscussion(sessionId);
  const states = await listMemberStates(sessionId);
  const current = states.find((state) => state.agentId === agentId);
  if (current?.muted === muted) return;

  const now = nowIso();
  const statements: { sql: string; params: (string | number | null)[] }[] = [
    {
      sql: `INSERT INTO discussion_member_state_events
              (session_id, agent_id, turn_no, event_type, status, muted,
               from_user, from_agent_ids_json, to_agent_ids_json, created_at, updated_at)
            VALUES (?, ?, ?, 'muted', NULL, ?, 0, '[]', '[]', ?, ?)`,
      params: [sessionId, agentId, session?.turnNo ?? 0, muted ? 1 : 0, now, now],
    },
  ];

  if (muted) {
    statements.push({
      sql: `UPDATE discussion_mentions
              SET status = 'canceled'
            WHERE session_id = ? AND to_agent_id = ? AND status = 'pending'`,
      params: [sessionId, agentId],
    });
  }

  await writeSqlBatch({ transaction: true, statements });
}

export async function setMemberStatus(
  sessionId: string,
  agentId: string,
  turnNo: number,
  status: DiscussionMemberRunStatus,
): Promise<void> {
  ensureDiscussionTables();
  const states = await listMemberStates(sessionId);
  const current = states.find((state) => state.agentId === agentId);
  if (current?.status === status && current.turnNo === turnNo) return;
  await appendMemberStateEvent({ sessionId, agentId, turnNo, eventType: 'status', status });
}

export async function addMember(sessionId: string, agentId: string): Promise<void> {
  ensureDiscussionTables();
  await writeSql(
    `INSERT OR IGNORE INTO discussion_members (session_id, agent_id)
     VALUES (?, ?)`,
    [sessionId, agentId],
  );
}

export async function removeMember(sessionId: string, agentId: string): Promise<void> {
  ensureDiscussionTables();
  await writeSql(
    'DELETE FROM discussion_members WHERE session_id = ? AND agent_id = ?',
    [sessionId, agentId],
  );
}

export async function listMessages(sessionId: string): Promise<DiscussionMessage[]> {
  ensureDiscussionTables();
  const db = getDb();
  const { groups, statusByTurnAgent } = loadMessageGroups(sessionId);
  const exchangesByAgent = loadExchangesForGroups(sessionId, groups);

  const userMentions = new Map<number, string[]>();
  const agentMentions = new Map<string, string[]>();
  const mentionRows = db
    .prepare(
      `SELECT turn_no, from_agent_id, to_agent_id, source
         FROM discussion_mentions
        WHERE session_id = ?
        ORDER BY id ASC`,
    )
    .all(sessionId) as Record<string, unknown>[];
  for (const row of mentionRows) {
    const turnNo = row.turn_no === null || row.turn_no === undefined ? null : Number(row.turn_no);
    if (turnNo === null) continue;
    const toAgentId = String(row.to_agent_id ?? '');
    if (!toAgentId) continue;
    const source = String(row.source ?? 'user');
    if (source === 'user') {
      const list = userMentions.get(turnNo) ?? [];
      if (!list.includes(toAgentId)) list.push(toAgentId);
      userMentions.set(turnNo, list);
      continue;
    }
    const fromAgentId =
      row.from_agent_id === null || row.from_agent_id === undefined
        ? null
        : String(row.from_agent_id);
    if (!fromAgentId) continue;
    const key = `${turnNo}:${fromAgentId}`;
    const list = agentMentions.get(key) ?? [];
    if (!list.includes(toAgentId)) list.push(toAgentId);
    agentMentions.set(key, list);
  }

  const messages: DiscussionMessage[] = [];
  for (const group of groups) {
    if (group.role === 'agent' && group.agentId) {
      const exchanges = getGroupExchanges(group, exchangesByAgent);
      let content = group.content;
      let reasoning: string | null = null;
      if (exchanges.length > 0) {
        for (let index = exchanges.length - 1; index >= 0; index -= 1) {
          const text = String(exchanges[index].response_text ?? '').trim();
          if (text) {
            content = text;
            break;
          }
        }
        const parts = exchanges
          .map((exchange) => String(exchange.reasoning ?? ''))
          .filter(Boolean);
        reasoning = parts.length > 0 ? parts.join('\n') : null;
      }
      messages.push({
        id: group.representativeId,
        sessionId,
        turnNo: group.turnNo,
        agentId: group.agentId,
        agentName: group.agentName,
        role: 'agent',
        content,
        reasoning,
        mentions:
          group.turnNo === null
            ? []
            : agentMentions.get(`${group.turnNo}:${group.agentId}`) ?? [],
        status: deriveMessageStatus(
          group.turnNo === null
            ? undefined
            : statusByTurnAgent.get(`${group.turnNo}:${group.agentId}`),
        ),
        createdAt: group.createdAt,
      });
      continue;
    }
    messages.push({
      id: group.representativeId,
      sessionId,
      turnNo: group.turnNo,
      agentId: group.agentId,
      agentName: group.agentName,
      role: group.role,
      content: group.content,
      reasoning: null,
      mentions:
        group.role === 'user' && group.turnNo !== null
          ? userMentions.get(group.turnNo) ?? []
          : [],
      status: 'done',
      createdAt: group.createdAt,
    });
  }
  return messages;
}

export async function listMessageActivities(
  sessionId: string,
): Promise<DiscussionMessageActivity[]> {
  ensureDiscussionTables();
  const { groups } = loadMessageGroups(sessionId);
  const exchangesByAgent = loadExchangesForGroups(sessionId, groups);
  const activities: DiscussionMessageActivity[] = [];
  let activityId = 1;

  for (const group of groups) {
    if (group.role !== 'agent' || !group.agentId) continue;
    const exchanges = getGroupExchanges(group, exchangesByAgent);
    if (exchanges.length === 0) continue;

    let seq = 0;
    const push = (item: {
      kind: DiscussionMessageActivityKind;
      text?: string;
      toolCallId?: string | null;
      createdAt: string;
    }) => {
      seq += 1;
      activities.push({
        id: activityId++,
        sessionId,
        turnNo: group.turnNo,
        messageId: group.representativeId,
        seq,
        kind: item.kind,
        text: item.text ?? '',
        agentId: group.agentId,
        toolCallId: item.toolCallId ?? null,
        toolCallDbId: null,
        createdAt: item.createdAt,
      });
    };

    for (const exchange of exchanges) {
      const createdAt = String(exchange.ended_at ?? exchange.started_at ?? group.createdAt);
      const text = String(exchange.response_text ?? '').trim();
      if (text) {
        push({ kind: 'text', text, createdAt });
      }
      const calls = parseJsonArray(exchange.tool_calls_json);
      for (const call of calls) {
        if (!call || typeof call !== 'object') continue;
        const item = call as Record<string, unknown>;
        const toolCallId = String(item.toolCallId ?? item.tool_call_id ?? item.id ?? '');
        if (!toolCallId) continue;
        push({
          kind: 'tool',
          toolCallId,
          createdAt: String(item.startedAt ?? item.started_at ?? createdAt),
        });
      }
    }
  }

  return activities;
}

function toToolCall(r: Record<string, unknown>): DiscussionToolCall {
  return {
    id: Number(r.id),
    sessionId: String(r.session_id),
    roundNo: Number(r.round_no ?? 0),
    agentId: r.agent_id === null || r.agent_id === undefined ? null : String(r.agent_id),
    agentName: String(r.agent_name ?? '未知成员'),
    toolName: String(r.tool_name),
    summary: String(r.summary ?? ''),
    result: String(r.result ?? ''),
    ok: Number(r.ok ?? 1) === 1,
    status: String(r.status ?? 'ok'),
    code: r.code === null || r.code === undefined ? null : String(r.code),
    evidence: parseJsonArray(r.evidence_json).filter(
      (item): item is DiscussionEvidence =>
        typeof item === 'object' && item !== null && typeof (item as DiscussionEvidence).id === 'string',
    ),
    details: parseJsonRecord(r.detail_json, {}),
    durationMs: Number(r.duration_ms ?? 0),
    createdAt: String(r.created_at),
  };
}

function toPrivateToolCall(r: Record<string, unknown>): DiscussionToolCall {
  const details = parseJsonRecord(r.details_json, {});
  const toolCallId = String(r.tool_call_id ?? details.toolCallId ?? '');
  return {
    id: Number(r.id),
    sessionId: String(r.session_id ?? ''),
    roundNo: Number(r.round_no ?? 0),
    agentId: r.agent_id === null || r.agent_id === undefined ? null : String(r.agent_id),
    agentName: String(r.agent_name ?? '未知成员'),
    toolName: String(r.tool_name ?? ''),
    summary: String(details.summary ?? ''),
    result: String(r.result_text ?? ''),
    ok: Number(r.ok ?? 1) === 1,
    status: String(r.status ?? 'ok'),
    code: r.code === null || r.code === undefined ? null : String(r.code),
    evidence: parseJsonArray(r.evidence_json).filter(
      (item): item is DiscussionEvidence =>
        typeof item === 'object' && item !== null && typeof (item as DiscussionEvidence).id === 'string',
    ),
    details: {
      ...details,
      toolCallId,
    },
    durationMs: Number(r.duration_ms ?? 0),
    createdAt: String(r.ended_at ?? r.started_at ?? ''),
  };
}

export async function listToolCalls(sessionId: string): Promise<DiscussionToolCall[]> {
  ensureDiscussionTables();
  const db = getDb();
  const ids = new Set<string>();
  for (const row of db
    .prepare(
      `SELECT agent_id FROM discussion_members WHERE session_id = ?
       UNION
       SELECT DISTINCT agent_id FROM discussion_rounds
        WHERE session_id = ? AND role = 'agent' AND agent_id IS NOT NULL`,
    )
    .all(sessionId, sessionId) as { agent_id: string }[]) {
    if (/^[0-9a-f]{16}$/.test(row.agent_id)) ids.add(String(row.agent_id));
  }

  const agentNames = new Map(
    (db.prepare('SELECT id, name FROM agent_setting').all() as { id: string; name: string }[]).map(
      (row) => [String(row.id), String(row.name)],
    ),
  );

  const rows: DiscussionToolCall[] = [];
  for (const agentId of ids) {
    rows.push(
      ...listPrivateToolCalls({ agentId, sessionId }).map(toPrivateToolCall),
    );
  }

  for (const row of rows) {
    if (!row.agentName || row.agentName === '未知成员') {
      row.agentName = row.agentId ? agentNames.get(row.agentId) ?? '未知成员' : '未知成员';
    }
  }

  return rows.sort((a, b) => a.roundNo - b.roundNo || a.id - b.id);
}

export async function createRound(input: {
  sessionId: string;
  roundNo: number;
  userContent?: string;
}): Promise<void> {
  ensureDiscussionTables();
  const now = nowIso();
  await writeSql(
    'UPDATE discussion_sessions SET turn_no = ?, updated_at = ? WHERE id = ?',
    [input.roundNo, now, input.sessionId],
  );
}

async function appendHistorySnapshot(message: {
  id: number;
  sessionId: string;
  turnNo: number | null;
  agentId: string | null;
  role: DiscussionRole;
  content: string;
  status: DiscussionMessage['status'];
  createdAt: string;
  agentName?: string;
  }): Promise<void> {
  const status = message.status;
  if (status === 'streaming') return;
  if (!message.content.trim() && status === 'done') return;

  const members = getDb()
    .prepare('SELECT agent_id FROM discussion_members WHERE session_id = ?')
    .all(message.sessionId) as { agent_id: string }[];
  const agentIds = members.map((row) => String(row.agent_id));

  await appendAgentHistoryEvents(agentIds, {
    messageId: message.id,
    sessionId: message.sessionId,
    turnNo: message.turnNo,
    role: message.role,
    agentId: message.agentId,
    agentName:
      message.role === 'user'
        ? '用户'
        : message.role === 'system'
          ? '系统'
          : (message.agentName ?? '成员'),
    content: message.content,
    status,
    createdAt: message.createdAt,
  });
}

export async function appendMessage(input: {
  sessionId: string;
  turnNo: number | null;
  agentId: string | null;
  role: DiscussionRole;
  content: string;
  status?: DiscussionMessage['status'];
  agentName?: string;
}): Promise<number> {
  ensureDiscussionTables();
  const createdAt = nowIso();
  const role: DiscussionRole =
    input.role === 'user' || input.role === 'system' ? input.role : 'system';
  const id = await writeSqlInsert(
    `INSERT INTO discussion_rounds
       (session_id, turn_no, role, agent_id, exchange_id, content, created_at)
     VALUES (?, ?, ?, ?, NULL, ?, ?)`,
    [input.sessionId, input.turnNo, role, input.agentId, input.content, createdAt],
  );
  await writeSql(
    'UPDATE discussion_sessions SET updated_at = ? WHERE id = ?',
    [createdAt, input.sessionId],
  );
  await appendHistorySnapshot({
    id,
    sessionId: input.sessionId,
    turnNo: input.turnNo,
    agentId: input.agentId,
    role,
    content: input.content,
    status: input.status ?? 'done',
    createdAt,
    agentName: input.agentName,
  });

  return id;
}

export async function appendAgentExchangeMessage(input: {
  sessionId: string;
  turnNo: number;
  agentId: string;
  exchangeId: number;
  createdAt: string;
}): Promise<number> {
  ensureDiscussionTables();
  try {
    return await writeSqlInsert(
      `INSERT INTO discussion_rounds
         (session_id, turn_no, role, agent_id, exchange_id, content, created_at)
       VALUES (?, ?, 'agent', ?, ?, '', ?)`,
      [input.sessionId, input.turnNo, input.agentId, input.exchangeId, input.createdAt],
    );
  } catch (error) {
    const row = getDb()
      .prepare(
        `SELECT id
           FROM discussion_rounds
          WHERE role = 'agent' AND agent_id = ? AND exchange_id = ?
          LIMIT 1`,
      )
      .get(input.agentId, input.exchangeId) as { id: number } | undefined;
    if (row) return Number(row.id);
    throw error;
  }
}

export async function appendAgentMessageHistory(input: {
  sessionId: string;
  turnNo: number;
  agentId: string;
  messageId: number;
  content: string;
  status: DiscussionMessage['status'];
  createdAt: string;
  agentName?: string | null;
}): Promise<void> {
  ensureDiscussionTables();
  await appendHistorySnapshot({
    id: input.messageId,
    sessionId: input.sessionId,
    turnNo: input.turnNo,
    agentId: input.agentId,
    role: 'agent',
    content: input.content,
    status: input.status,
    createdAt: input.createdAt,
    agentName: input.agentName ?? undefined,
  });
}

export async function deleteMessage(id: number): Promise<void> {
  ensureDiscussionTables();
  const row = getDb()
    .prepare('SELECT session_id FROM discussion_rounds WHERE id = ?')
    .get(id) as { session_id: string } | undefined;
  if (!row) return;
  await writeSql('DELETE FROM discussion_rounds WHERE id = ?', [id]);
  await writeSql(
    'UPDATE discussion_sessions SET updated_at = ? WHERE id = ?',
    [nowIso(), row.session_id],
  );
}

export async function appendSystemNotice(sessionId: string, content: string): Promise<void> {
  await appendMessage({ sessionId, turnNo: null, agentId: null, role: 'system', content });
}

export async function listPendingMentions(sessionId: string): Promise<DiscussionMention[]> {
  ensureDiscussionTables();
  const rows = getDb()
    .prepare(
      `SELECT * FROM discussion_mentions
        WHERE session_id = ? AND status = 'pending'
        ORDER BY priority DESC, id ASC`,
    )
    .all(sessionId) as Record<string, unknown>[];
  return rows.map(toMention);
}

export async function insertMention(input: {
  sessionId: string;
  turnNo: number;
  fromMessageId: number | null;
  fromAgentId: string | null;
  toAgentId: string;
  source: 'user' | 'agent';
  priority: number;
}): Promise<void> {
  ensureDiscussionTables();
  await writeSql(
    `INSERT INTO discussion_mentions
       (session_id, turn_no, from_message_id, from_agent_id, to_agent_id,
        source, priority, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
    [
      input.sessionId,
      input.turnNo,
      input.fromMessageId,
      input.fromAgentId,
      input.toAgentId,
      input.source,
      input.priority,
      nowIso(),
    ],
  );
}

export async function addAgentPrivateFile(input: {
  agentId: string;
  name: string;
  content: string;
  sourceType: 'book' | 'upload';
  sourceBookId?: string | null;
  edition?: 'original' | 'compressed';
  chapterSelection?: string | null;
}): Promise<DiscussionAgentFile> {
  ensureDiscussionTables();
  const agent = await getAgent(input.agentId);
  if (!agent) throw new Error('智能体不存在');

  return saveAgentFile({
    agentId: input.agentId,
    name: input.name,
    bytes: new TextEncoder().encode(input.content),
    sourceType: input.sourceType,
    sourceBookId: input.sourceBookId,
    edition: input.edition,
    chapterSelection: input.chapterSelection,
  });
}

export async function addAgentPinnedMaterial(input: {
  agentId: string;
  name: string;
  content: string;
  sourceType: 'book' | 'upload';
  sourceBookId?: string | null;
  edition?: 'original' | 'compressed';
  chapterSelection?: string | null;
}): Promise<DiscussionPinnedMaterial> {
  const agent = await getAgent(input.agentId);
  if (!agent) throw new Error('智能体不存在');

  const file = await addAgentPrivateFile(input);
  const material: DiscussionPinnedMaterial = {
    id: file.id,
    name: input.name,
    fileId: file.id,
    sourceType: input.sourceType,
    sourceBookId: input.sourceBookId ?? null,
    edition: input.edition ?? 'original',
    chapterSelection: input.chapterSelection ?? null,
    chars: file.chars,
    size: file.size,
    createdAt: file.createdAt,
  };

  await updateAgent(input.agentId, {
    ...agent,
    pinnedMaterials: [...agent.pinnedMaterials, material],
  });

  return material;
}

export async function pinAgentFile(
  agentId: string,
  fileId: string,
): Promise<DiscussionPinnedMaterial | null> {
  const agent = await getAgent(agentId);
  if (!agent) return null;

  const existing = agent.pinnedMaterials.find((item) => item.fileId === fileId);
  if (existing) return existing;

  const file = (await listAgentFiles(agentId)).find((item) => item.id === fileId);
  if (!file) return null;

  const material: DiscussionPinnedMaterial = {
    id: file.id,
    name: file.name,
    fileId: file.id,
    sourceType: file.sourceType,
    sourceBookId: file.sourceBookId,
    edition: file.edition,
    chapterSelection: file.chapterSelection,
    chars: file.chars,
    size: file.size,
    createdAt: file.createdAt,
  };

  await updateAgent(agentId, {
    ...agent,
    pinnedMaterials: [...agent.pinnedMaterials, material],
  });

  return material;
}

export async function deleteAgentPinnedMaterial(
  agentId: string,
  materialId: string,
): Promise<void> {
  const agent = await getAgent(agentId);
  if (!agent) return;

  const next = agent.pinnedMaterials.filter((item) => item.id !== materialId);
  await updateAgent(agentId, { ...agent, pinnedMaterials: next });
}

export async function setMentionStatus(id: number, status: 'delivered' | 'canceled'): Promise<void> {
  ensureDiscussionTables();
  await writeSql(
    'UPDATE discussion_mentions SET status = ? WHERE id = ?',
    [status, id],
  );
}

async function migrateLegacyAgentFiles(agentId: string): Promise<void> {
  ensureDiscussionTables();
  await ensureAgentDirectory(agentId);

  const rows = getDb()
    .prepare(
      `SELECT id, name, chars, size, content, created_at
         FROM discussion_agent_files
        WHERE agent_id = ? AND content <> ''`,
    )
    .all(agentId) as Record<string, unknown>[];

  for (const row of rows) {
    const fileId = String(row.id);
    const content = String(row.content ?? '');
    if (!content) continue;

    await addAgentFileToDirectory({
      agentId,
      id: fileId,
      name: String(row.name ?? '未命名文件.txt'),
      content,
      bytes: Number(row.size ?? inputBytes(content)),
      createdAt: String(row.created_at ?? nowIso()),
    });

    await writeSql(
      'UPDATE discussion_agent_files SET content = ? WHERE id = ? AND agent_id = ?',
      ['', fileId, agentId],
    );
  }
}

function inputBytes(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

export async function listAgentFiles(agentId: string): Promise<DiscussionAgentFile[]> {
  ensureDiscussionTables();
  await migrateLegacyAgentFiles(agentId);

  const rows = getDb()
    .prepare(
      `SELECT id, agent_id, name, chars, size, source_type, source_book_id,
              edition, chapter_selection, created_at
         FROM discussion_agent_files
        WHERE agent_id = ?
        ORDER BY created_at DESC`,
    )
    .all(agentId) as Record<string, unknown>[];
  return rows.map((row) => ({
    id: String(row.id),
    agentId: String(row.agent_id),
    name: String(row.name),
    chars: Number(row.chars),
    size: Number(row.size),
    sourceType: String(row.source_type ?? 'upload') === 'book' ? 'book' : 'upload',
    sourceBookId:
      row.source_book_id === null || row.source_book_id === undefined
        ? null
        : String(row.source_book_id),
    edition: String(row.edition ?? 'original') === 'compressed' ? 'compressed' : 'original',
    chapterSelection:
      row.chapter_selection === null || row.chapter_selection === undefined
        ? null
        : String(row.chapter_selection),
    createdAt: String(row.created_at),
  }));
}

export async function listAgentFileRefs(agentId: string): Promise<DiscussionAgentFile[]> {
  return listAgentFiles(agentId);
}

export async function readAgentFileContent(agentId: string, fileId: string): Promise<string> {
  await migrateLegacyAgentFiles(agentId);
  return readAgentFileText(agentId, fileId);
}

export async function saveAgentFile(input: {
  agentId: string;
  name: string;
  bytes: Uint8Array;
  sourceType?: 'book' | 'upload';
  sourceBookId?: string | null;
  edition?: 'original' | 'compressed';
  chapterSelection?: string | null;
}): Promise<DiscussionAgentFile> {
  ensureDiscussionTables();
  if (input.bytes.byteLength > 30 * 1024 * 1024) {
    throw new Error('文件超过 30 MB 上限');
  }

  await migrateLegacyAgentFiles(input.agentId);

  const content = decodeTextFile(
    input.bytes.buffer.slice(
      input.bytes.byteOffset,
      input.bytes.byteOffset + input.bytes.byteLength,
    ) as ArrayBuffer,
  );

  if (!content.trim()) throw new Error('文件内容为空');

  const id = randomBytes(8).toString('hex');
  const now = nowIso();

  await addAgentFileToDirectory({
    agentId: input.agentId,
    id,
    name: input.name,
    content,
    bytes: input.bytes.byteLength,
    createdAt: now,
  });

  await writeSql(
    `INSERT INTO discussion_agent_files
       (id, agent_id, name, chars, size, content, source_type,
        source_book_id, edition, chapter_selection, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.agentId,
      input.name,
      content.length,
      input.bytes.byteLength,
      '',
      input.sourceType ?? 'upload',
      input.sourceBookId ?? null,
      input.edition ?? 'original',
      input.chapterSelection ?? null,
      now,
    ],
  );

  return {
    id,
    agentId: input.agentId,
    name: input.name,
    chars: content.length,
    size: input.bytes.byteLength,
    sourceType: input.sourceType ?? 'upload',
    sourceBookId: input.sourceBookId ?? null,
    edition: input.edition ?? 'original',
    chapterSelection: input.chapterSelection ?? null,
    createdAt: now,
  };
}

export async function deleteAgentPrivateFile(agentId: string, id: string): Promise<void> {
  const agent = await getAgent(agentId);
  if (agent) {
    const next = agent.pinnedMaterials.filter((item) => item.fileId !== id);
    if (next.length !== agent.pinnedMaterials.length) {
      await updateAgent(agentId, { ...agent, pinnedMaterials: next });
    }
  }

  await deleteAgentFile(agentId, id);
}

export async function deleteAgentFile(agentId: string, id: string): Promise<void> {
  ensureDiscussionTables();
  await migrateLegacyAgentFiles(agentId);
  await writeSql(
    'DELETE FROM discussion_agent_files WHERE agent_id = ? AND id = ?',
    [agentId, id],
  );
  await removeAgentFileFromDirectory(agentId, id);
}

/**
 * 按名字解析 @点名；名字完全匹配才生效。
 * 可传智能体数组，也可传讨论成员数组。
 */
export function parseAgentMentions(
  text: string,
  agents: ({ id: string; name: string } | { agent: { id: string; name: string } })[],
): string[] {
  const found = new Set<string>();
  const sorted = [...agents].sort((a, b) => {
    const aName = 'agent' in a ? a.agent.name : a.name;
    const bName = 'agent' in b ? b.agent.name : b.name;
    return bName.length - aName.length;
  });

  for (const item of sorted) {
    const agent = 'agent' in item ? item.agent : item;
    const escaped = agent.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`@${escaped}(?![\\p{L}\\p{N}_])`, 'u');

    if (pattern.test(text)) found.add(agent.id);
  }

  return [...found];
}
