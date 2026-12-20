import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { agentDirectory } from './agent-files.ts';

const DB_FILE = 'runtime.sqlite';
const dbCache = new Map<string, DatabaseSync>();

function nowIso(): string {
  return new Date().toISOString();
}

function json(value: unknown, fallback = '{}'): string {
  if (value === undefined || value === null) return fallback;
  try {
    return JSON.stringify(value);
  } catch {
    return fallback;
  }
}

function parseJson(value: unknown, fallback: unknown = null): any {
  if (typeof value !== 'string' || !value) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function tableExists(db: DatabaseSync, name: string): boolean {
  return Boolean(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name),
  );
}

export function agentPrivateDbPath(agentId: string): string {
  return path.join(agentDirectory(agentId), DB_FILE);
}

function migrateLegacyPrivateDb(db: DatabaseSync, agentId: string): void {
  const versionRow = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
  const version = Number(versionRow?.user_version ?? 0);
  const hasLegacy = tableExists(db, 'agent_run_events') || tableExists(db, 'agent_tool_calls');

  if (version < 1 && hasLegacy) {
    const events = tableExists(db, 'agent_run_events')
      ? (db.prepare('SELECT * FROM agent_run_events ORDER BY id ASC').all() as Record<string, unknown>[])
      : [];
    const runs = tableExists(db, 'agent_runs')
      ? new Map(
          (db.prepare('SELECT * FROM agent_runs').all() as Record<string, unknown>[]).map((row) => [
            String(row.run_id),
            row,
          ]),
        )
      : new Map<string, Record<string, unknown>>();
    const tools = tableExists(db, 'agent_tool_calls')
      ? (db.prepare('SELECT * FROM agent_tool_calls ORDER BY id ASC').all() as Record<string, unknown>[])
      : [];
    const reasonings = tableExists(db, 'agent_message_reasoning')
      ? (db
          .prepare('SELECT * FROM agent_message_reasoning ORDER BY updated_at ASC')
          .all() as Record<string, unknown>[])
      : [];

    const grouped = new Map<
      string,
      { input?: Record<string, unknown>; output?: Record<string, unknown>; runId: string }
    >();
    for (const row of events) {
      const payload = parseJson(row.payload_json, {}) as Record<string, unknown>;
      const callId = String(payload.callId ?? '');
      if (!callId) continue;
      const group = grouped.get(callId) ?? { runId: String(row.run_id ?? '') };
      if (String(row.kind) === 'model_input') group.input = row;
      if (String(row.kind) === 'model_output') group.output = row;
      grouped.set(callId, group);
    }

    const toolsByCall = new Map<string, Record<string, unknown>[]>();
    for (const tool of tools) {
      const callId = String(tool.model_call_id ?? '');
      if (!callId) continue;
      const list = toolsByCall.get(callId) ?? [];
      list.push(tool);
      toolsByCall.set(callId, list);
    }

    const rows = [...grouped.entries()].map(([callId, group]) => {
      const inputRow = group.input ?? {};
      const outputRow = group.output ?? {};
      const inputPayload = parseJson(inputRow.payload_json, {}) as Record<string, unknown>;
      const outputPayload = parseJson(outputRow.payload_json, {}) as Record<string, unknown>;
      const run = runs.get(group.runId) ?? {};
      const source = (inputPayload.source ?? {}) as Record<string, unknown>;
      const turnMatch = String(inputPayload.turnId ?? '').match(/:turn:(\d+)$/);
      const startedAt = String(inputRow.created_at ?? run.started_at ?? nowIso());
      const endedAt = String(outputRow.created_at ?? run.ended_at ?? startedAt);
      const durationMs = Math.max(0, Date.parse(endedAt) - Date.parse(startedAt)) || 0;
      const toolCalls = (toolsByCall.get(callId) ?? []).map((tool) => ({
        toolCallId: String(tool.tool_call_id ?? ''),
        id: String(tool.tool_call_id ?? ''),
        name: String(tool.tool_name ?? ''),
        arguments: parseJson(tool.args_json, {}),
        result: String(tool.result_text ?? ''),
        summary: String((parseJson(tool.details_json, {}) as Record<string, unknown>).summary ?? ''),
        status: String(tool.status ?? 'ok'),
        ok: Number(tool.ok ?? 1) === 1,
        code: tool.code ?? null,
        evidence: parseJson(tool.evidence_json, []),
        details: {
          ...(parseJson(tool.details_json, {}) as Record<string, unknown>),
          toolCallNo: String(tool.tool_call_no ?? ''),
          source: String(tool.source ?? ''),
          owner: String(tool.owner ?? ''),
          toolId: String(tool.tool_id ?? ''),
          capability: String(tool.capability ?? ''),
          processId: String(tool.process_id ?? ''),
          threadId: String(tool.thread_id ?? ''),
          modelCallId: callId,
        },
        startedAt: String(tool.started_at ?? startedAt),
        endedAt: String(tool.ended_at ?? endedAt),
        durationMs: Number(tool.duration_ms ?? 0),
      }));

      return {
        processId: String(inputPayload.processId ?? run.process_id ?? 'P000000'),
        threadId: String(source.threadId ?? run.thread_id ?? 'P000000:T0001'),
        sessionId: String(run.session_id ?? ''),
        turnNo: Number(turnMatch?.[1] ?? 1),
        requestJson: {
          legacy: true,
          callId,
          inputId: String(inputPayload.inputId ?? ''),
          outputId: String(outputPayload.outputId ?? ''),
          turnId: String(inputPayload.turnId ?? ''),
          messageCount: Number(inputPayload.messageCount ?? 0),
          messageId: String(inputPayload.messageId ?? ''),
          messageSeq: Number(inputPayload.messageSeq ?? 0),
        },
        responseText: '',
        reasoning: '',
        toolCalls,
        model: String(run.metadata_json ? (parseJson(run.metadata_json, {}) as any).model ?? '' : ''),
        baseUrl: '',
        usageJson: {},
        status: String(outputPayload.stopReason ?? 'ok') === 'error' ? 'error' : 'ok',
        errorCode: null,
        errorMsg: null,
        startedAt,
        endedAt,
        durationMs,
      };
    });

    rows.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));

    for (const row of rows) {
      db.prepare(
        `INSERT INTO agent_exchanges
           (process_id, thread_id, agent_id, session_id, turn_no,
            request_json, response_text, reasoning, tool_calls_json,
            model, base_url, usage_json, status, error_code, error_msg,
            started_at, ended_at, duration_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        row.processId,
        row.threadId,
        agentId,
        row.sessionId,
        row.turnNo,
          json(row.requestJson),
          row.responseText,
          row.reasoning,
          json(row.toolCalls, '[]'),
          row.model || null,
          row.baseUrl || null,
          json(row.usageJson),
          row.status,
          row.errorCode,
          row.errorMsg,
          row.startedAt,
          row.endedAt,
          row.durationMs,
        );
    }

    const orderedReasonings = [...reasonings].sort((a, b) =>
      String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')),
    );
    for (let index = 0; index < orderedReasonings.length; index += 1) {
      const item = orderedReasonings[index];
      const sessionId = String(item.session_id ?? '');
      const reasoning = String(item.reasoning ?? '');
      if (!reasoning) continue;
      const from = String(item.created_at ?? '');
      const next = orderedReasonings[index + 1];
      const to = next ? String(next.created_at ?? '') : '';
      const sql = to
        ? `SELECT id, reasoning FROM agent_exchanges
            WHERE session_id = ? AND agent_id = ? AND started_at >= ? AND started_at < ?
            ORDER BY started_at ASC LIMIT 1`
        : `SELECT id, reasoning FROM agent_exchanges
            WHERE session_id = ? AND agent_id = ? AND started_at >= ?
            ORDER BY started_at ASC LIMIT 1`;
      const candidates = (to
        ? db.prepare(sql).all(sessionId, agentId, from, to)
        : db.prepare(sql).all(sessionId, agentId, from)) as {
        id: number;
        reasoning: string;
      }[];
      const target = candidates[0];
      if (!target) continue;
      const merged = target.reasoning ? `${target.reasoning}\n${reasoning}` : reasoning;
      db.prepare('UPDATE agent_exchanges SET reasoning = ? WHERE id = ?').run(merged, target.id);
    }
  }

  db.exec('PRAGMA user_version = 1');
  for (const table of [
    'agent_runs',
    'agent_run_events',
    'agent_model_calls',
    'agent_tool_calls',
    'agent_tool_events',
    'agent_message_reasoning',
    'agent_reflections',
    'agent_memories',
    'agent_context_snapshots',
    'agent_state_checkpoints',
  ]) {
    db.exec(`DROP TABLE IF EXISTS ${table}`);
  }
}

export function getAgentPrivateDb(agentId: string): DatabaseSync {
  const existing = dbCache.get(agentId);
  if (existing) return existing;

  const dir = agentDirectory(agentId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(dir, DB_FILE));
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000');

  const exchangeColumns = db
    .prepare('PRAGMA table_info(agent_exchanges)')
    .all() as { name: string }[];
  if (exchangeColumns.some((column) => column.name === 'seq')) {
    db.exec(`
      DROP INDEX IF EXISTS idx_agent_exchanges_session_turn;
      CREATE TABLE agent_exchanges_new (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        process_id      TEXT NOT NULL,
        thread_id       TEXT NOT NULL,
        agent_id        TEXT NOT NULL,
        session_id      TEXT NOT NULL,
        turn_no         INTEGER NOT NULL,

        request_json    TEXT NOT NULL,
        response_text   TEXT NOT NULL DEFAULT '',
        reasoning       TEXT NOT NULL DEFAULT '',
        tool_calls_json TEXT NOT NULL DEFAULT '[]',

        model           TEXT,
        base_url        TEXT,
        usage_json      TEXT NOT NULL DEFAULT '{}',

        status          TEXT NOT NULL DEFAULT 'ok',
        error_code      TEXT,
        error_msg       TEXT,

        started_at      TEXT NOT NULL,
        ended_at        TEXT,
        duration_ms     INTEGER NOT NULL DEFAULT 0
      );

      INSERT INTO agent_exchanges_new
        (id, process_id, thread_id, agent_id, session_id, turn_no,
         request_json, response_text, reasoning, tool_calls_json,
         model, base_url, usage_json, status, error_code, error_msg,
         started_at, ended_at, duration_ms)
      SELECT
        id, process_id, thread_id, agent_id, session_id, turn_no,
        request_json, response_text, reasoning, tool_calls_json,
        model, base_url, usage_json, status, error_code, error_msg,
        started_at, ended_at, duration_ms
      FROM agent_exchanges
      ORDER BY id ASC;

      DROP TABLE agent_exchanges;
      ALTER TABLE agent_exchanges_new RENAME TO agent_exchanges;
    `);
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_exchanges (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      process_id      TEXT NOT NULL,
      thread_id       TEXT NOT NULL,
      agent_id        TEXT NOT NULL,
      session_id      TEXT NOT NULL,
      turn_no         INTEGER NOT NULL,

      request_json    TEXT NOT NULL,
      response_text   TEXT NOT NULL DEFAULT '',
      reasoning       TEXT NOT NULL DEFAULT '',
      tool_calls_json TEXT NOT NULL DEFAULT '[]',

      model           TEXT,
      base_url        TEXT,
      usage_json      TEXT NOT NULL DEFAULT '{}',

      status          TEXT NOT NULL DEFAULT 'ok',
      error_code      TEXT,
      error_msg       TEXT,

      started_at      TEXT NOT NULL,
      ended_at        TEXT,
      duration_ms     INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_agent_exchanges_session_turn
      ON agent_exchanges (session_id, turn_no, id);
  `);

  migrateLegacyPrivateDb(db, agentId);

  dbCache.set(agentId, db);
  return db;
}

export function appendAgentExchange(input: {
  agentId: string;
  processId: string;
  threadId: string;
  sessionId: string;
  turnNo: number;
  request: unknown;
  responseText?: string;
  reasoning?: string;
  toolCalls?: unknown[];
  model?: string | null;
  baseUrl?: string | null;
  usage?: unknown;
  status?: string;
  errorCode?: string | null;
  errorMsg?: string | null;
  startedAt?: string;
  endedAt?: string;
  durationMs?: number;
 }): { id: number } {
  const db = getAgentPrivateDb(input.agentId);
  const startedAt = input.startedAt ?? nowIso();
  const endedAt = input.endedAt ?? nowIso();
  const result = db
    .prepare(
      `INSERT INTO agent_exchanges
         (process_id, thread_id, agent_id, session_id, turn_no,
          request_json, response_text, reasoning, tool_calls_json,
          model, base_url, usage_json, status, error_code, error_msg,
          started_at, ended_at, duration_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.processId,
      input.threadId,
      input.agentId,
      input.sessionId,
      input.turnNo,
      json(input.request),
      input.responseText ?? '',
      input.reasoning ?? '',
      json(input.toolCalls ?? [], '[]'),
      input.model ?? null,
      input.baseUrl ?? null,
      json(input.usage ?? {}),
      input.status ?? 'ok',
      input.errorCode ?? null,
      input.errorMsg ?? null,
      startedAt,
      endedAt,
      input.durationMs ?? Math.max(0, Date.parse(endedAt) - Date.parse(startedAt)),
    );
  return { id: Number(result.lastInsertRowid) };
}

export function updateAgentExchangeToolCalls(input: {
  agentId: string;
  exchangeId: number;
  results: {
    toolCallId: string;
    result?: string;
    status?: string;
    ok?: boolean;
    code?: string | null;
    evidence?: unknown[];
    details?: Record<string, unknown>;
    durationMs?: number;
    startedAt?: string;
    endedAt?: string;
  }[];
}): void {
  if (input.results.length === 0) return;
  const db = getAgentPrivateDb(input.agentId);
  const row = db
    .prepare('SELECT tool_calls_json FROM agent_exchanges WHERE id = ?')
    .get(input.exchangeId) as { tool_calls_json: string } | undefined;
  if (!row) return;

  const calls = parseJson(row.tool_calls_json, []) as Record<string, unknown>[];
  const byId = new Map(calls.map((call) => [String(call.toolCallId ?? call.id ?? ''), call]));

  for (const result of input.results) {
    const call = byId.get(result.toolCallId);
    if (!call) continue;
    call.result = result.result ?? '';
    call.status = result.status ?? 'ok';
    call.ok = result.ok !== false;
    call.code = result.code ?? null;
    call.evidence = result.evidence ?? [];
    call.details = {
      ...((call.details as Record<string, unknown> | undefined) ?? {}),
      ...(result.details ?? {}),
    };
    call.durationMs = result.durationMs ?? 0;
    call.startedAt = result.startedAt ?? call.startedAt;
    call.endedAt = result.endedAt ?? call.endedAt;
  }

  db.prepare('UPDATE agent_exchanges SET tool_calls_json = ? WHERE id = ?').run(
    json(calls, '[]'),
    input.exchangeId,
  );
}

export function listAgentExchanges(input: {
  agentId: string;
  sessionId?: string;
}): Record<string, unknown>[] {
  const db = getAgentPrivateDb(input.agentId);
  if (input.sessionId) {
    return db
      .prepare('SELECT * FROM agent_exchanges WHERE session_id = ? ORDER BY id ASC')
      .all(input.sessionId) as Record<string, unknown>[];
  }
  return db
    .prepare('SELECT * FROM agent_exchanges ORDER BY started_at ASC, id ASC')
    .all() as Record<string, unknown>[];
}

export function listPrivateToolCalls(input: {
  agentId: string;
  sessionId: string;
}): Record<string, unknown>[] {
  const db = getAgentPrivateDb(input.agentId);
  const rows = db
    .prepare('SELECT * FROM agent_exchanges WHERE session_id = ? ORDER BY id ASC')
    .all(input.sessionId) as Record<string, unknown>[];
  const out: Record<string, unknown>[] = [];

  for (const row of rows) {
    const calls = parseJson(row.tool_calls_json, []) as Record<string, unknown>[];
    for (const [index, call] of calls.entries()) {
      const details = (call.details ?? {}) as Record<string, unknown>;
      out.push({
        id: Number(row.id) * 1000 + index,
        tool_call_id: String(call.toolCallId ?? call.id ?? ''),
        tool_name: String(call.name ?? ''),
        result_text: String(call.result ?? ''),
        status: String(call.status ?? 'ok'),
        ok: call.ok === false ? 0 : 1,
        code: call.code ?? null,
        evidence_json: json(call.evidence ?? [], '[]'),
        details_json: json({ ...details, toolCallId: call.toolCallId }, '{}'),
        duration_ms: Number(call.durationMs ?? 0),
        started_at: String(call.startedAt ?? row.started_at ?? ''),
        ended_at: String(call.endedAt ?? row.ended_at ?? ''),
        session_id: String(row.session_id ?? ''),
        agent_id: String(row.agent_id ?? ''),
        agent_name: String(row.agent_name ?? ''),
        round_no: Number(row.turn_no ?? details.roundNo ?? 0),
      });
    }
  }

  return out;
}
