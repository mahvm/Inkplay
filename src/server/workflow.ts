import { randomBytes } from 'node:crypto';
import { getDb, nowIso } from './db.ts';
import { writeSql, writeSqlBatch, writeSqlInsert } from './db-writer.ts';
import {
  DEFAULT_AGENT_WORKFLOW,
  WORKFLOW_NODE_REGISTRY,
  getWorkflowNodeHandles,
  type AgentWorkflowDsl,
  type AgentWorkflowNodeType,
  type WorkflowNodeRunEvent,
} from './workflow-types.ts';

export type { AgentWorkflowDsl, WorkflowNodeRunEvent } from './workflow-types.ts';

let ensured = false;

function newId(): string {
  return randomBytes(8).toString('hex');
}

export function ensureWorkflowTables(): void {
  if (ensured) return;
  const db = getDb();

  const agentColumns = db.prepare('PRAGMA table_info(agent_setting)').all() as { name: string }[];
  if (!agentColumns.some((column) => column.name === 'workflow_id')) {
    db.exec('ALTER TABLE agent_setting ADD COLUMN workflow_id TEXT');
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS workflow_definitions (
      id          TEXT PRIMARY KEY CHECK (length(id) = 16),
      name        TEXT NOT NULL,
      version     INTEGER NOT NULL DEFAULT 1,
      status      TEXT NOT NULL DEFAULT 'draft'
                  CHECK (status IN ('draft', 'published')),
      dsl_json    TEXT NOT NULL,
      created_at  TEXT NOT NULL,
      updated_at  TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS workflow_runs (
      id                 TEXT PRIMARY KEY CHECK (length(id) = 16),
      session_id         TEXT NOT NULL,
      turn_no            INTEGER NOT NULL,
      agent_id           TEXT NOT NULL,
      workflow_id        TEXT,
      graph_snapshot_json TEXT NOT NULL,
      status             TEXT NOT NULL DEFAULT 'running'
                         CHECK (status IN ('running', 'done', 'error')),
      started_at         TEXT NOT NULL,
      ended_at           TEXT
    );

    CREATE TABLE IF NOT EXISTS workflow_node_runs (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id      TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
      node_id     TEXT NOT NULL,
      node_type   TEXT NOT NULL,
      status      TEXT NOT NULL CHECK (status IN ('running', 'done', 'error')),
      input_json  TEXT NOT NULL DEFAULT '{}',
      output_json TEXT NOT NULL DEFAULT '{}',
      error       TEXT,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      started_at  TEXT NOT NULL,
      ended_at    TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_workflow_runs_session
      ON workflow_runs (session_id, turn_no, agent_id);
    CREATE INDEX IF NOT EXISTS idx_workflow_node_runs_run
      ON workflow_node_runs (run_id, id);
  `);

  const nodeRunColumns = db.prepare('PRAGMA table_info(workflow_node_runs)').all() as {
    name: string;
  }[];
  if (!nodeRunColumns.some((column) => column.name === 'branch')) {
    db.exec('ALTER TABLE workflow_node_runs ADD COLUMN branch TEXT');
  }

  ensured = true;
}

export function validateWorkflowDsl(dsl: AgentWorkflowDsl): string[] {
  const errors: string[] = [];
  const ids = dsl.graph.nodes.map((node) => node.id);
  if (new Set(ids).size !== ids.length) errors.push('存在重复的节点编号');

  const byId = new Map(dsl.graph.nodes.map((node) => [node.id, node]));
  const requiredFields: Partial<Record<AgentWorkflowNodeType, string[]>> = {
    llm: ['toolChoice'],
    knowledge_retrieval: ['query'],
    http_request: ['method', 'url'],
    question_classifier: ['classes'],
    loop_start: ['maxIterations'],
  };
  for (const node of dsl.graph.nodes) {
    for (const field of requiredFields[node.type] ?? []) {
      const value = node.config?.[field];
      if (value === undefined || value === null || String(value).trim() === '') {
        errors.push(`节点 ${node.id} 缺少配置：${field}`);
      }
    }
  }

  const reachable = new Set<string>([dsl.graph.startNodeId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const edge of dsl.graph.edges) {
      if (reachable.has(edge.source) && !reachable.has(edge.target)) {
        reachable.add(edge.target);
        changed = true;
      }
    }
  }
  for (const node of dsl.graph.nodes) {
    if (!reachable.has(node.id)) errors.push(`节点 ${node.id} 无法从起始节点到达`);
  }

  const isLoopBack = (edge: { source: string; target: string }): boolean => {
    const source = byId.get(edge.source);
    const target = byId.get(edge.target);
    return source?.type === 'loop_end' || target?.type === 'loop_start';
  };
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const detectCycle = (id: string): boolean => {
    if (visiting.has(id)) return true;
    if (visited.has(id)) return false;
    visiting.add(id);
    for (const edge of dsl.graph.edges.filter((item) => item.source === id && !isLoopBack(item))) {
      if (detectCycle(edge.target)) return true;
    }
    visiting.delete(id);
    visited.add(id);
    return false;
  };
  if (detectCycle(dsl.graph.startNodeId)) errors.push('工作流存在非法环，循环只能通过 loop_start / loop_end 表达');

  return errors;
}

export function parseWorkflowDsl(value: unknown): AgentWorkflowDsl {
  if (!value || typeof value !== 'object') throw new Error('工作流定义格式错误');
  const dsl = value as AgentWorkflowDsl;
  if (dsl.kind !== 'agent-workflow') throw new Error('工作流类型不匹配');
  if (!dsl.graph || !Array.isArray(dsl.graph.nodes) || !Array.isArray(dsl.graph.edges)) {
    throw new Error('工作流图结构不完整');
  }
  if (!Array.isArray(dsl.environment_variables)) dsl.environment_variables = [];
  const envNames = new Set<string>();
  for (const variable of dsl.environment_variables) {
    if (!variable?.name?.trim()) throw new Error('环境变量名不能为空');
    if (envNames.has(variable.name)) throw new Error(`环境变量重名：${variable.name}`);
    envNames.add(variable.name);
  }
  if (!dsl.graph.nodes.some((node) => node.id === dsl.graph.startNodeId)) {
    throw new Error('工作流起始节点不存在');
  }
  const byId = new Map(dsl.graph.nodes.map((node) => [node.id, node]));
  for (const node of dsl.graph.nodes) {
    if (!WORKFLOW_NODE_REGISTRY[node.type]) {
      throw new Error(`不支持的工作流节点类型：${node.type}`);
    }
  }
  for (const edge of dsl.graph.edges) {
    const source = byId.get(edge.source);
    const target = byId.get(edge.target);
    if (!source || !target) throw new Error(`工作流连线引用了不存在的节点：${edge.id}`);
    const handle = edge.sourceHandle ?? 'next';
    if (!getWorkflowNodeHandles(source.type).includes(handle)) {
      throw new Error(`节点 ${source.id} 不支持出口 ${handle}`);
    }
    if (source.type !== 'end' && target.type === 'start') {
      throw new Error(`起始节点不能有入边：${edge.id}`);
    }
  }
  const errors = validateWorkflowDsl(dsl);
  if (errors.length > 0) throw new Error(errors.join('；'));
  return dsl;
}

export async function resolveAgentWorkflow(
  agentId: string,
): Promise<{ workflowId: string | null; dsl: AgentWorkflowDsl }> {
  ensureWorkflowTables();
  const row = getDb()
    .prepare('SELECT workflow_id FROM agent_setting WHERE id = ?')
    .get(agentId) as { workflow_id: string | null } | undefined;
  const workflowId = row?.workflow_id ?? null;
  if (!workflowId) return { workflowId: null, dsl: DEFAULT_AGENT_WORKFLOW };
  const definition = getDb()
    .prepare("SELECT dsl_json FROM workflow_definitions WHERE id = ? AND status = 'published'")
    .get(workflowId) as { dsl_json: string } | undefined;
  if (!definition) return { workflowId: null, dsl: DEFAULT_AGENT_WORKFLOW };
  return { workflowId, dsl: parseWorkflowDsl(JSON.parse(definition.dsl_json)) };
}

export async function createWorkflowRun(input: {
  sessionId: string;
  turnNo: number;
  agentId: string;
  workflowId: string | null;
  dsl: AgentWorkflowDsl;
}): Promise<string> {
  ensureWorkflowTables();
  const id = newId();
  await writeSqlInsert(
    `INSERT INTO workflow_runs
       (id, session_id, turn_no, agent_id, workflow_id, graph_snapshot_json, status, started_at)
     VALUES (?, ?, ?, ?, ?, ?, 'running', ?)`,
    [
      id,
      input.sessionId,
      input.turnNo,
      input.agentId,
      input.workflowId,
      JSON.stringify(input.dsl),
      nowIso(),
    ],
  );
  return id;
}

export async function finishWorkflowRun(
  runId: string,
  status: 'done' | 'error',
): Promise<void> {
  ensureWorkflowTables();
  await writeSql(
    'UPDATE workflow_runs SET status = ?, ended_at = ? WHERE id = ? AND status = ?',
    [status, nowIso(), runId, 'running'],
  );
}

export async function recordWorkflowNodeRun(event: WorkflowNodeRunEvent): Promise<void> {
  ensureWorkflowTables();
  const now = nowIso();
  await writeSqlInsert(
    `INSERT INTO workflow_node_runs
       (run_id, node_id, node_type, status, input_json, output_json, error, duration_ms, branch, started_at, ended_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      event.runId,
      event.nodeId,
      event.nodeType,
      event.status,
      event.input ?? '{}',
      event.output ?? '{}',
      event.error ?? null,
      event.durationMs,
      event.branch ?? null,
      now,
      now,
    ],
  );
}

export async function saveWorkflowDefinition(input: {
  id?: string;
  name: string;
  dsl: AgentWorkflowDsl;
}): Promise<string> {
  ensureWorkflowTables();
  const parsed = parseWorkflowDsl(input.dsl);
  const id = input.id ?? newId();
  const now = nowIso();
  const existing = getDb()
    .prepare('SELECT version FROM workflow_definitions WHERE id = ?')
    .get(id) as { version: number } | undefined;
  const version = (existing?.version ?? 0) + 1;

  if (existing) {
    await writeSql(
      `UPDATE workflow_definitions
          SET name = ?, version = ?, dsl_json = ?, status = 'published', updated_at = ?
        WHERE id = ?`,
      [input.name, version, JSON.stringify(parsed), now, id],
    );
  } else {
    await writeSqlInsert(
      `INSERT INTO workflow_definitions
         (id, name, version, status, dsl_json, created_at, updated_at)
       VALUES (?, ?, ?, 'published', ?, ?, ?)`,
      [id, input.name, version, JSON.stringify(parsed), now, now],
    );
  }
  return id;
}

export async function publishWorkflowDefinition(id: string): Promise<void> {
  ensureWorkflowTables();
  await writeSql(
    "UPDATE workflow_definitions SET status = 'published', updated_at = ? WHERE id = ?",
    [nowIso(), id],
  );
}

export async function setAgentWorkflow(agentId: string, workflowId: string | null): Promise<void> {
  ensureWorkflowTables();
  await writeSqlBatch({
    transaction: true,
    statements: [
      {
        sql: 'UPDATE agent_setting SET workflow_id = ?, updated_at = ? WHERE id = ?',
        params: [workflowId, nowIso(), agentId],
      },
    ],
  });
}

export async function listWorkflowDefinitions(): Promise<
  { id: string; name: string; version: number; status: string; updatedAt: string }[]
> {
  ensureWorkflowTables();
  const rows = getDb()
    .prepare(
      `SELECT id, name, version, status, updated_at
         FROM workflow_definitions
        ORDER BY updated_at DESC`,
    )
    .all() as { id: string; name: string; version: number; status: string; updated_at: string }[];
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    version: row.version,
    status: row.status,
    updatedAt: row.updated_at,
  }));
}

export async function listAgentsWithWorkflow(): Promise<
  { id: string; name: string; workflowId: string | null }[]
> {
  ensureWorkflowTables();
  const rows = getDb()
    .prepare('SELECT id, name, workflow_id FROM agent_setting ORDER BY created_at, id')
    .all() as { id: string; name: string; workflow_id: string | null }[];
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    workflowId: row.workflow_id ?? null,
  }));
}

export async function getWorkflowDefinition(id: string): Promise<{
  id: string;
  name: string;
  version: number;
  status: string;
  updatedAt: string;
  dsl: AgentWorkflowDsl;
} | null> {
  ensureWorkflowTables();
  const row = getDb()
    .prepare(
      'SELECT id, name, version, status, updated_at, dsl_json FROM workflow_definitions WHERE id = ?',
    )
    .get(id) as
    | {
        id: string;
        name: string;
        version: number;
        status: string;
        updated_at: string;
        dsl_json: string;
      }
    | undefined;
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    version: row.version,
    status: row.status,
    updatedAt: row.updated_at,
    dsl: parseWorkflowDsl(JSON.parse(row.dsl_json)),
  };
}

export async function listWorkflowRuns(): Promise<
  {
    id: string;
    sessionId: string;
    turnNo: number;
    agentId: string;
    status: string;
    startedAt: string;
    nodes: {
      nodeId: string;
      nodeType: string;
      status: string;
      durationMs: number;
      inputJson: string;
      outputJson: string;
      error: string | null;
      branch: string | null;
    }[];
  }[]
> {
  ensureWorkflowTables();
  const runs = getDb()
    .prepare(
      `SELECT id, session_id, turn_no, agent_id, status, started_at
         FROM workflow_runs
        ORDER BY rowid DESC
        LIMIT 50`,
    )
    .all() as {
    id: string;
    session_id: string;
    turn_no: number;
    agent_id: string;
    status: string;
    started_at: string;
  }[];

  const nodeStmt = getDb().prepare(
    `SELECT node_id, node_type, status, duration_ms, input_json, output_json, error, branch
       FROM workflow_node_runs
      WHERE run_id = ?
      ORDER BY id ASC`,
  );
  return runs.map((run) => ({
    id: run.id,
    sessionId: run.session_id,
    turnNo: run.turn_no,
    agentId: run.agent_id,
    status: run.status,
    startedAt: run.started_at,
    nodes: (nodeStmt.all(run.id) as {
      node_id: string;
      node_type: string;
      status: string;
      duration_ms: number;
      input_json: string;
      output_json: string;
      error: string | null;
      branch: string | null;
    }[]).map((node) => ({
      nodeId: node.node_id,
      nodeType: node.node_type,
      status: node.status,
      durationMs: node.duration_ms,
      inputJson: node.input_json,
      outputJson: node.output_json,
      error: node.error,
      branch: node.branch,
    })),
  }));
}
