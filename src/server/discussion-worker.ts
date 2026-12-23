import { END, START, StateGraph } from '@langchain/langgraph';
import { nowIso } from './db.ts';
import {
  DEFAULT_AGENT_WORKFLOW,
  WORKFLOW_NODE_REGISTRY,
  type AgentWorkflowDsl,
  type AgentWorkflowEdge,
  type AgentWorkflowNode,
  type WorkflowErrorStrategy,
  type WorkflowNodeRunEvent,
  type WorkflowRetryConfig,
} from './workflow-types.ts';
import {
  applyOutputDeclarations,
  evaluateWorkflowExpression,
  interpolateWorkflowTemplate,
  parseWorkflowLiteral,
  readWorkflowPath,
  renderWorkflowJinja,
  resolveInputBindings,
} from './workflow-variables.ts';
import { z } from 'zod';
import {
  type ChatToolCall,
  type ChatToolDefinition,
  type ChatTurn,
} from './ai/client.ts';
import {
  streamChatInThread,
  type ModelCallMeta,
} from './discussion-model-client.ts';
import {
  mainActor,
  modelActor,
  type ActorAddress,
  type ThreadAgentRegistration,
} from './agent-address.ts';
import type { AiSettings } from './ai/settings.ts';
import { buildBuiltinAgentTools } from './ai/builtin-tool-adapter.ts';
import {
  DEFAULT_ALLOWED_TOOL_CAPABILITIES,
  type ToolCapability,
  immediateObservation,
  makeObservation,
  observationToTurnMessage,
  toolObservationToEvent,
  type AgentTool,
  type DiscussionEvidence,
  type DiscussionToolPolicy,
  type JsonObject,
  type JsonValue,
  type ToolEventPhase,
  type ToolExecutionContext,
  type ToolExecutionResult,
  type ToolObservation,
  type ToolRuntimeHooks,
  type ToolStatus,
  type ToolSource,
} from './ai/tool-runtime.ts';
import { listMcpAgentTools } from './ai/mcp/adapter.ts';
import {
  appendAgentExchange,
  updateAgentExchangeToolCalls,
} from './agent-private-db.ts';
import {
  listManifestFiles,
  readAgentChunk,
  readAgentFileRange,
  readAgentFileText,
  readAgentHistoryEvents,
} from './agent-files.ts';

export interface DiscussionSearchConfig {
  enabled: boolean;
  provider: string;
  endpoint: string;
  apiKey: string | null;
  maxResults: number;
}

export interface DiscussionWorkerOwner {
  sessionId: string;
  roundNo: number;
  agentId: string;
  generation: string;
}

export interface DiscussionWorkerJob {
  jobId: string;
  owner?: DiscussionWorkerOwner;
  settings: AiSettings;
  agent: {
    id: string;
    name: string;
    description: string;
  };
  instruction: string[];
  runtimeContext?: string[];
  files: { id: string; name: string; chars: number }[];
  pinnedMaterials?: {
    id: string;
    name: string;
    fileId: string;
    chars: number;
    sourceType: 'book' | 'upload';
    edition?: 'original' | 'compressed';
    chapterSelection?: string | null;
  }[];
  resources: {
    agentDir: string;
    manifestPath: string;
  };
  history: string;
  historySnapshotPath?: string;
  question: string;
  disableThinking: boolean;
  search: DiscussionSearchConfig;
  toolPolicy?: DiscussionToolPolicy;
  workflow: AgentWorkflowDsl;
  workflowRunId?: string;
}

export type { ToolStatus } from './ai/tool-runtime.ts';

export interface ToolEvent {
  name: string;
  summary: string;
  result: string;
  ok: boolean;
  durationMs: number;
  status?: ToolStatus;
  code?: string;
  toolCallId?: string;
  evidence?: DiscussionEvidence[];
  details?: Record<string, unknown>;
  phase?: ToolEventPhase;
  source?: ToolSource;
}

export interface WorkerExchangeEvent {
  exchangeId: number;
  startedAt: string;
  endedAt: string | null;
  status: string;
}

function addEvidence(
  ctx: ToolExecutionContext,
  input: Omit<DiscussionEvidence, 'id' | 'toolCallId'>,
): DiscussionEvidence {
  const item: DiscussionEvidence = {
    ...input,
    id: `E${ctx.evidence.length + 1}`,
    toolCallId: ctx.toolCallId,
  };
  ctx.evidence.push(item);
  return item;
}

function validateJsonValue(
  schema: JsonValue,
  value: unknown,
  path: string,
): string[] {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return [];
  const rule = schema as JsonObject;
  const type = typeof rule.type === 'string' ? rule.type : '';

  if (Array.isArray(rule.enum) && !rule.enum.includes(value as JsonValue)) {
    return [`${path} 必须是 ${rule.enum.join(' / ')} 之一`];
  }

  if (type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return [`${path || '参数'} 必须是对象`];
    }
    const source = value as Record<string, unknown>;
    const errors: string[] = [];
    const properties = rule.properties && typeof rule.properties === 'object' && !Array.isArray(rule.properties)
      ? (rule.properties as JsonObject)
      : {};
    const required = Array.isArray(rule.required) ? rule.required.map(String) : [];

    for (const key of required) {
      if (!(key in source) || source[key] === undefined || source[key] === null || source[key] === '') {
        errors.push(`缺少参数 ${key}`);
      }
    }

    for (const [key, item] of Object.entries(source)) {
      if (key in properties) {
        errors.push(...validateJsonValue(properties[key], item, path ? `${path}.${key}` : key));
      } else if (rule.additionalProperties === false) {
        errors.push(`未知参数 ${key}`);
      }
    }

    return errors;
  }

  if (type === 'string') {
    if (typeof value !== 'string') return [`${path} 必须是字符串`];
    const min = Number(rule.minLength ?? 0);
    if (value.length < min) return [`${path} 不能为空`];
    return [];
  }

  if (type === 'integer' || type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return [`${path} 必须是${type === 'integer' ? '整数' : '数字'}`];
    }
    if (type === 'integer' && !Number.isInteger(value)) return [`${path} 必须是整数`];
    if (typeof rule.minimum === 'number' && value < rule.minimum) {
      return [`${path} 不能小于 ${rule.minimum}`];
    }
    if (typeof rule.maximum === 'number' && value > rule.maximum) {
      return [`${path} 不能大于 ${rule.maximum}`];
    }
    return [];
  }

  if (type === 'boolean' && typeof value !== 'boolean') {
    return [`${path} 必须是布尔值`];
  }

  return [];
}

function collectEvidence(
  name: string,
  args: Record<string, unknown>,
  result: ToolExecutionResult,
  ctx: ToolExecutionContext & { policy: DiscussionToolPolicy },
): DiscussionEvidence[] {
  const before = ctx.evidence.length;
  const maxEvidence = 80;

  const push = (input: Omit<DiscussionEvidence, 'id' | 'toolCallId'>) => {
    if (ctx.evidence.length >= maxEvidence) return;
    addEvidence(ctx, input);
  };

  if (name === 'web_search') {
    const details = result.details ?? {};
    const results = Array.isArray(details.results) ? details.results : [];
    for (const item of results.slice(0, ctx.policy.maxCalls)) {
      const row = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
      push({
        kind: 'web',
        title: String(row.title ?? '搜索结果'),
        ref: String(row.url ?? ''),
        snippet: String(row.snippet ?? '').slice(0, 500),
      });
    }
  } else if (name === 'web_fetch') {
    const url = String(args.url ?? '');
    push({
      kind: 'fetch',
      title: url ? new URL(url).hostname : '网页',
      ref: url,
      snippet: result.content.slice(0, 500),
    });
  } else if (name === 'read_worker_file') {
    const fileName = String(result.details?.name ?? args.name ?? args.file ?? '私有资料');
    push({
      kind: 'file',
      title: fileName,
      ref: `${fileName}#${String(result.details?.start ?? 0)}`,
      snippet: result.content.slice(0, 500),
    });
  } else if (name === 'search_worker_files') {
    push({
      kind: 'file',
      title: '私有资料搜索',
      ref: String(args.query ?? ''),
      snippet: result.content.slice(0, 500),
    });
  } else if (name === 'search_discussion_history') {
    const details = result.details ?? {};
    const matches = Array.isArray(details.matches) ? details.matches : [];
    for (const item of matches.slice(0, 5)) {
      const row = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
      push({
        kind: 'history',
        title: String(row.speaker ?? '对话历史'),
        ref: `历史行 ${String(row.line ?? '')}`,
        snippet: String(row.snippet ?? '').slice(0, 500),
      });
    }
  }

  const created = ctx.evidence.slice(before);
  if (created.length === 0) return [];

  const index = `【证据编号】\n${created
    .map((item) => `[${item.id}] ${item.title}${item.ref ? `｜${item.ref}` : ''}`)
    .join('\n')}`;

  result.content = `${result.content}\n\n${index}`.slice(0, 20000);
  result.evidence = created;
  return created;
}

function jsonSchema(type: 'object', properties: JsonObject, required: string[] = []): JsonObject {
  return {
    type,
    properties,
    required,
    additionalProperties: false,
  };
}

function normalizeWorkerPolicy(policy?: DiscussionToolPolicy): DiscussionToolPolicy {
  const source = policy ?? ({} as DiscussionToolPolicy);
  const numberOr = (value: unknown, fallback: number) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  };

  const allowedCapabilities: ToolCapability[] = Array.isArray(source.allowedCapabilities)
    ? (source.allowedCapabilities
        .map(String)
        .filter((value): value is ToolCapability =>
          [
            'read',
            'network-read',
            'mcp-read',
            'write',
            'network-write',
            'mcp-write',
          ].includes(value),
        ))
    : DEFAULT_ALLOWED_TOOL_CAPABILITIES;

  const allowedSources: ('builtin' | 'mcp')[] = Array.isArray(source.allowedSources)
    ? source.allowedSources.filter((value): value is 'builtin' | 'mcp' => value === 'builtin' || value === 'mcp')
    : ['builtin', 'mcp'];
  const allowedOwners = Array.isArray(source.allowedOwners)
    ? source.allowedOwners.map(String).filter(Boolean)
    : undefined;

  return {
    allowlist: Array.isArray(source.allowlist) ? source.allowlist.map(String).filter(Boolean) : [],
    allowedSources,
    allowedOwners,
    allowedCapabilities,
    maxRounds: Math.max(2, Math.min(50, Math.floor(numberOr(source.maxRounds, 8)))),
    maxCalls: Math.max(4, Math.min(200, Math.floor(numberOr(source.maxCalls, 20)))),
    repeatNoteAt: Math.max(2, Math.min(10, Math.floor(numberOr(source.repeatNoteAt, 3)))),
    repeatStopAt: Math.max(3, Math.min(50, Math.floor(numberOr(source.repeatStopAt, 5)))),
    finalizationAttempts: Math.max(
      1,
      Math.min(4, Math.floor(numberOr(source.finalizationAttempts, 2))),
    ),
    webTimeoutMs: Math.max(
      1000,
      Math.min(120000, Math.floor(numberOr(source.webTimeoutMs, 30000))),
    ),
  };
}

async function buildAgentTools(
  job: DiscussionWorkerJob,
  policy: DiscussionToolPolicy,
): Promise<AgentTool[]> {
  const allowedNames = policy.allowlist.length > 0 ? new Set(policy.allowlist) : null;
  const allowedSources = new Set(policy.allowedSources ?? ['builtin', 'mcp']);
  const allowedOwners = policy.allowedOwners ? new Set(policy.allowedOwners) : null;
  const allowedCapabilities = new Set(policy.allowedCapabilities ?? DEFAULT_ALLOWED_TOOL_CAPABILITIES);

  const builtinTools = buildBuiltinAgentTools({
    job,
    policy,
    executeReadOnlyTool,
  });
  const mcpTools = await listMcpAgentTools();
  const merged = [...builtinTools, ...mcpTools];

  return merged.filter((tool) => {
    if (allowedNames && !allowedNames.has(tool.name) && !allowedNames.has(tool.toolId)) return false;
    if (!allowedSources.has(tool.source)) return false;
    if (allowedOwners && !allowedOwners.has(tool.owner)) return false;
    return allowedCapabilities.has(tool.capability);
  });
}

function toChatToolDefinitions(tools: AgentTool[]): ChatToolDefinition[] {
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters as Record<string, unknown>,
    },
  }));
}

type WorkerState = 'idle' | 'running' | 'done' | 'error';

export interface WorkerOutputChunk {
  type: 'text' | 'reasoning';
  text: string;
}

export type WorkerLifecycleEvent =
  | WorkflowNodeRunEvent
  | { type: 'thread_agent_register'; registration: ThreadAgentRegistration }
  | { type: 'turn_start'; turnIndex: number; turnId: string }
  | {
      type: 'model_input';
      callId: string;
      inputId: string;
      turnId: string;
      phase: 'think' | 'reflect' | 'finalize';
      messageCount: number;
      messageId: string;
      messageSeq: number;
      direction: 'main-to-thread' | 'thread-to-main' | 'thread-to-thread' | 'process-to-main';
      processId: string;
      generation: string;
      kind: string;
      source: ActorAddress;
      target?: ActorAddress;
    }
  | {
      type: 'model_output';
      callId: string;
      outputId: string;
      turnId: string;
      phase: 'think' | 'reflect' | 'finalize';
      stopReason: string;
      chars: number;
      toolCalls: number;
      seq: number;
      messageId: string;
      messageSeq: number;
      direction: 'main-to-thread' | 'thread-to-main' | 'thread-to-thread' | 'process-to-main';
      processId: string;
      generation: string;
      kind: string;
      source: ActorAddress;
      target?: ActorAddress;
    }
  | {
      type: 'turn_end';
      turnIndex: number;
      turnId: string;
      stopReason: string;
      continuationRequired: boolean;
    };

interface SlotState {
  processId: string;
  jobId: string;
  exchangeId: number;
  sessionId: string;
  roundNo: number;
  agentId: string;
  agentName: string;
  generation: string;
  status: WorkerState;
  buffer: WorkerOutputChunk[];
  resultText: string;
  error: string | null;
  leased: boolean;
  leaseEnded: boolean;
  reasoningTail: string;
  textTail: string;
  loopDetected: boolean;
  warning: string | null;
  toolEvents: ToolEvent[];
  lifecycleEvents: WorkerLifecycleEvent[];
  exchangeEvents: WorkerExchangeEvent[];
  awaitingTool: boolean;
}

type WorkerIncoming =
  | { type: 'run'; processId?: string; job: DiscussionWorkerJob }
  | { type: 'poll'; processId?: string; jobId: string; cursor: number; generation?: string }
  | {
      type: 'grant';
      processId?: string;
      jobId: string;
      cursor: number;
      generation?: string;
      maxChars?: number;
      maxMs?: number;
      maxChunks?: number;
    }
  | { type: 'abort'; processId?: string; jobId: string; generation?: string };

type WorkerOutgoing =
  | {
      type: 'poll_result';
      processId: string;
      jobId: string;
      generation: string;
      cursor: number;
      chunks: WorkerOutputChunk[];
      status: WorkerState;
      text: string;
      error: string | null;
      warning: string | null;
      toolEvents: ToolEvent[];
      lifecycleEvents: WorkerLifecycleEvent[];
      exchangeEvents: WorkerExchangeEvent[];
      awaitingTool: boolean;
    }
  | {
      type: 'leased_delta';
      processId: string;
      jobId: string;
      generation: string;
      chunk: WorkerOutputChunk;
    }
  | {
      type: 'leased_end';
      processId: string;
      jobId: string;
      generation: string;
      status: 'done' | 'error' | 'yielded';
      text: string;
      error: string | null;
      warning: string | null;
      toolEvents: ToolEvent[];
      lifecycleEvents: WorkerLifecycleEvent[];
      exchangeEvents: WorkerExchangeEvent[];
      awaitingTool: boolean;
    };

const slots = new Map<string, SlotState>();
const controllers = new Map<string, AbortController>();

type WorkerOutgoingInput = WorkerOutgoing extends infer T
  ? T extends WorkerOutgoing
    ? Omit<T, 'processId'>
    : never
  : never;

function send(message: WorkerOutgoingInput): void {
  if (!process.send) return;
  const slot = slots.get(message.jobId);
  process.send({ ...message, processId: slot?.processId ?? 'P000000' });
}

function estimateTokens(text: string): number {
  let cjk = 0;
  let other = 0;

  for (const ch of text) {
    if (/[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff]/.test(ch)) cjk += 1;
    else other += 1;
  }

  return cjk + Math.ceil(other / 4);
}

function truncateByBudget(text: string, budgetTokens: number): string {
  if (estimateTokens(text) <= budgetTokens) return text;
  return text.slice(-Math.max(1000, budgetTokens));
}

function truncateFromStartByBudget(text: string, budgetTokens: number): string {
  if (estimateTokens(text) <= budgetTokens) return text;

  let cjk = 0;
  let other = 0;
  let cutoff = 0;

  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (/[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff]/.test(ch)) cjk += 1;
    else other += 1;

    if (cjk + Math.ceil(other / 4) > budgetTokens) break;
    cutoff = index + 1;
  }

  return `${text.slice(0, cutoff)}\n\n（资料过长，已按上下文预算截断）`;
}

function contextRatioEnv(name: string, fallback: number, min: number, max: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

async function buildTurns(job: DiscussionWorkerJob): Promise<ChatTurn[]> {
  // 缓存友好顺序：
  // 1. 稳定人设
  // 2. 稳定工具/执行规则（由 run() 插到 index 1）
  // 3. 稳定资料目录 + 大段资料全文
  // 4. 动态运行上下文
  // 5. 历史（已经包含本轮用户问题，不再单独追加）
  const turns: ChatTurn[] = [
    { role: 'system', content: job.instruction.filter(Boolean).join('\n') },
  ];

  if (job.files.length > 0 || (job.pinnedMaterials ?? []).length > 0) {
    const materialRatio = contextRatioEnv(
      'DISCUSSION_CONTEXT_MATERIAL_RATIO',
      0.5,
      0,
      0.8,
    );
    const materialBudget = Math.max(
      0,
      Math.floor(job.settings.contextBudget * materialRatio),
    );

    const sections: string[] = [];
    let summaryUsed = 0;

    if (job.files.length > 0) {
      const manifestFiles = await listManifestFiles(job.agent.id);
      const catalogLines: string[] = [];
      const summaryBudget = Math.max(600, Math.floor(materialBudget * 0.12));

      for (const file of manifestFiles) {
        let summary = '';
        try {
          const fullText = await readAgentFileText(job.agent.id, file.id);
          summary = truncateFromStartByBudget(fullText, Math.max(200, summaryBudget - summaryUsed));
          summaryUsed += estimateTokens(summary);
        } catch {
          summary = '（读取失败）';
        }
        catalogLines.push(
          `- ${file.id}｜${file.name}｜${file.chars}字\n  摘要：${summary.slice(0, 300)}`,
        );
      }

      sections.push(
        `【智能体私有资料目录与摘要】\n${catalogLines.join('\n')}\n` +
          '这是该智能体自己的长期资料；完整内容可用 read_worker_file / search_worker_files 按需读取。',
      );
    }

    const pinned = job.pinnedMaterials ?? [];
    let pinnedUsed = summaryUsed;
    const pinnedBlocks: string[] = [];

    for (const material of pinned) {
      if (pinnedUsed >= materialBudget) break;

      try {
        const remaining = materialBudget - pinnedUsed;
        const fullText = await readAgentFileText(job.agent.id, material.fileId);
        const text = truncateFromStartByBudget(fullText, remaining);

        const editionLabel =
          material.edition === 'compressed' ? '浓缩版' : '原文版';
        const chapterLabel = material.chapterSelection
          ? `｜章节 ${material.chapterSelection}`
          : '';
        pinnedBlocks.push(
          `【用户指定正本｜${material.id}｜${material.name}｜${editionLabel}${chapterLabel}】\n${text}`,
        );
        pinnedUsed += estimateTokens(text);
      } catch {
        pinnedBlocks.push(`【用户指定正本｜${material.id}｜${material.name}】（读取失败）`);
      }
    }

    if (pinnedBlocks.length > 0) {
      sections.push(
        `【用户指定正本资料区】\n${pinnedBlocks.join('\n\n')}\n` +
          '这些正本是用户为当前讨论指定的全文资料，是本次异源碰撞的主要依据。',
      );
    }

    turns.push({ role: 'system', content: sections.join('\n\n') });
  }

  const runtimeContext = (job.runtimeContext ?? []).filter(Boolean);
  if (runtimeContext.length > 0) {
    turns.push({
      role: 'system',
      content: `【本轮运行上下文】\n${runtimeContext.join('\n')}`,
    });
  }

  const historyRatio = contextRatioEnv(
    'DISCUSSION_CONTEXT_HISTORY_RATIO',
    0.3,
    0.05,
    0.6,
  );
  const history = truncateByBudget(
    job.history,
    Math.max(1000, Math.floor(job.settings.contextBudget * historyRatio)),
  );
  if (history) turns.push({ role: 'system', content: `【此前讨论记录】\n${history}` });
  else if (job.question) turns.push({ role: 'user', content: job.question });

  return turns;
}

function endLease(
  slot: SlotState,
  status: 'done' | 'error' | 'yielded',
  options?: { keepSlot?: boolean },
): void {
  if (!slot.leased || slot.leaseEnded) return;
  slot.leaseEnded = true;
  slot.leased = false;

  const yielding = status === 'yielded';
  send({
    type: 'leased_end',
    jobId: slot.jobId!,
    generation: slot.generation,
    status,
    text: slot.resultText,
    error: slot.error,
    warning: slot.warning,
    toolEvents: yielding ? [] : drainToolEvents(slot),
    lifecycleEvents: yielding ? [] : drainLifecycleEvents(slot),
    exchangeEvents: yielding ? [] : drainExchangeEvents(slot),
    awaitingTool: slot.awaitingTool,
  });

  slot.warning = null;
  if (status !== 'yielded' || !options?.keepSlot) slots.delete(slot.jobId!);
}

function maybeRelease(slot: SlotState): void {
  if (slot.leased) {
    if (slot.status === 'running') return;
    endLease(slot, slot.status === 'error' ? 'error' : 'done');
    return;
  }

  // 未被主进程授权输出时，即使任务已结束也保留槽位；
  // 主进程会在 poll 到终态后再 grant，由 endLease 删除。
  return;
}

function normalizeToolName(value: unknown): string {
  return String(value ?? '')
    .replace(/^functions\./, '')
    .trim();
}

function summarizeArgs(args: Record<string, unknown>): string {
  const parts: string[] = [];

  for (const [key, value] of Object.entries(args)) {
    const text = JSON.stringify(value);
    parts.push(`${key}=${text.length > 80 ? text.slice(0, 80) + '…' : text}`);
  }

  return parts.join(', ');
}

function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function webToolTimeoutMs(policy?: DiscussionToolPolicy): number {
  if (policy?.webTimeoutMs) return policy.webTimeoutMs;
  const value = Number(process.env.DISCUSSION_WEB_TOOL_TIMEOUT_MS ?? 30000);
  if (!Number.isFinite(value)) return 30000;
  return Math.max(1000, Math.min(120000, Math.floor(value)));
}

function networkErrorMessage(prefix: string, err: unknown, timeout: number): string {
  const message = err instanceof Error ? err.message : String(err);

  if (/abort|timeout/i.test(message)) {
    return `${prefix}超时：等待网络响应超过 ${timeout}ms。可调整该智能体的联网工具超时，或稍后重试。`;
  }

  return `${prefix}失败：${message}`;
}

interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

async function searchWithProvider(
  query: string,
  config: DiscussionSearchConfig,
  signal: AbortSignal,
  policy: DiscussionToolPolicy,
): Promise<SearchResult[]> {
  const timeoutMs = webToolTimeoutMs(policy);
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  const limit = Math.min(20, Math.max(1, config.maxResults || 5));

  if (config.provider === 'searxng') {
    const base = (config.endpoint || 'http://127.0.0.1:8081').replace(/\/$/, '');
    const url = `${base}/search?q=${encodeURIComponent(query)}&format=json&language=zh-CN`;
    const res = await fetch(url, {
      signal: timeout,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`SearXNG HTTP ${res.status}`);
    const data = (await res.json()) as { results?: Record<string, unknown>[] };

    return (data.results ?? []).slice(0, limit).map((item) => ({
      title: String(item.title ?? '无标题'),
      url: String(item.url ?? ''),
      snippet: String(item.content ?? item.snippet ?? ''),
    }));
  }

  if (config.provider === 'tavily') {
    const endpoint = config.endpoint || 'https://api.tavily.com/search';
    const res = await fetch(endpoint, {
      method: 'POST',
      signal: timeout,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: config.apiKey,
        query,
        search_depth: 'basic',
        max_results: limit,
      }),
    });
    if (!res.ok) throw new Error(`Tavily HTTP ${res.status}`);
    const data = (await res.json()) as { results?: Record<string, unknown>[] };

    return (data.results ?? []).slice(0, limit).map((item) => ({
      title: String(item.title ?? '无标题'),
      url: String(item.url ?? ''),
      snippet: String(item.content ?? item.snippet ?? ''),
    }));
  }

  if (config.provider === 'serper') {
    const endpoint = config.endpoint || 'https://google.serper.dev/search';
    const res = await fetch(endpoint, {
      method: 'POST',
      signal: timeout,
      headers: {
        'Content-Type': 'application/json',
        'X-API-KEY': config.apiKey ?? '',
      },
      body: JSON.stringify({ q: query, num: limit }),
    });
    if (!res.ok) throw new Error(`Serper HTTP ${res.status}`);
    const data = (await res.json()) as { organic?: Record<string, unknown>[] };

    return (data.organic ?? []).slice(0, limit).map((item) => ({
      title: String(item.title ?? '无标题'),
      url: String(item.link ?? ''),
      snippet: String(item.snippet ?? ''),
    }));
  }

  if (config.provider === 'serpapi') {
    const endpoint = config.endpoint || 'https://serpapi.com/search';
    const url = new URL(endpoint);
    url.searchParams.set('engine', 'google');
    url.searchParams.set('q', query);
    url.searchParams.set('num', String(limit));
    if (config.apiKey) url.searchParams.set('api_key', config.apiKey);

    const res = await fetch(url.toString(), { signal: timeout });
    if (!res.ok) throw new Error(`SerpAPI HTTP ${res.status}`);
    const data = (await res.json()) as { organic_results?: Record<string, unknown>[] };

    return (data.organic_results ?? []).slice(0, limit).map((item) => ({
      title: String(item.title ?? '无标题'),
      url: String(item.link ?? ''),
      snippet: String(item.snippet ?? ''),
    }));
  }

  throw new Error(`未配置的搜索服务：${config.provider || 'none'}`);
}

function formatSearchResults(
  provider: string,
  query: string,
  results: SearchResult[],
): string {
  if (results.length === 0) {
    return `搜索服务 ${provider} 没有返回结果：${query}`;
  }

  return (
    `【联网搜索｜${provider}｜${query}】\n` +
    results
      .map(
        (item, index) =>
          `${index + 1}. ${item.title}\nURL: ${item.url}\n摘要：${item.snippet}`,
      )
      .join('\n\n')
  );
}

async function executeReadOnlyTool(
  name: string,
  args: Record<string, unknown>,
  job: DiscussionWorkerJob,
  signal: AbortSignal,
  policy: DiscussionToolPolicy,
): Promise<ToolExecutionResult> {
  const timeoutMs = webToolTimeoutMs(policy);
  if (name === 'list_worker_files') {
    const files = await listManifestFiles(job.agent.id);
    const list = files.map((file) => `${file.id}｜${file.name}（${file.chars}字）`).join('\n') || '（没有资料文件）';
    return {
      content: list,
      summary: '列出私有资料',
      ok: true,
      details: { files: files.map((file) => ({ id: file.id, name: file.name, chars: file.chars })) },
    };
  }

  if (name === 'read_worker_file') {
    const fileId = String(args.fileId ?? '').trim();
    const chunkId = String(args.chunkId ?? '').trim();
    const wanted = String(args.name ?? args.file ?? '').toLowerCase();
    const start = Math.max(0, Number(args.start ?? 0) || 0);
    const length = Math.min(20000, Math.max(200, Number(args.length ?? 8000) || 8000));

    try {
      if (chunkId) {
        const chunk = await readAgentChunk(job.agent.id, chunkId);
        return {
          content: chunk.text,
          summary: `读取 chunk ${chunkId}`,
          ok: true,
          details: {
            fileId: chunk.fileId,
            chunkId,
            start: chunk.start,
            end: chunk.end,
          },
        };
      }

      let resolvedId = fileId;
      if (!resolvedId && wanted) {
        resolvedId =
          job.files.find((item) => item.name.toLowerCase().includes(wanted))?.id ?? '';
      }
      if (!resolvedId) {
        return { content: `未找到资料：${wanted || fileId || '(空)'}`, summary: '读取资料', ok: false };
      }

      const range = await readAgentFileRange(job.agent.id, resolvedId, start, length);
      const file = job.files.find((item) => item.id === resolvedId);
      return {
        content: range.text,
        summary: `读取 ${file?.name ?? resolvedId} ${range.start}–${range.end}`,
        ok: true,
        details: {
          fileId: range.fileId,
          name: file?.name ?? resolvedId,
          start: range.start,
          end: range.end,
          chunkIds: range.chunkIds,
        },
      };
    } catch (err) {
      return {
        content: err instanceof Error ? err.message : String(err),
        summary: `读取 ${fileId || chunkId || wanted}`,
        ok: false,
      };
    }
  }

  if (name === 'search_worker_files') {
    const query = String(args.query ?? '').trim();
    const limit = Math.min(20, Math.max(1, Number(args.limit ?? 5) || 5));
    const terms = query.split(/[\s，,。.!！？?]+/).filter(Boolean);

    if (!terms.length) {
      return { content: '查询为空', summary: '搜索私有资料', ok: false };
    }

    const results: string[] = [];
    const startedAt = Date.now();
    const budgetMs = Math.min(policy.webTimeoutMs, 100);
    let truncated = false;

    try {
      const manifestFiles = await listManifestFiles(job.agent.id);

      for (const file of manifestFiles) {
        for (const chunk of file.chunks) {
          if (Date.now() - startedAt > budgetMs || results.length >= limit) {
            truncated = true;
            break;
          }

          const chunkText = await readAgentFileRange(
            job.agent.id,
            file.id,
            chunk.start,
            chunk.chars,
          );
          const lower = chunkText.text.toLowerCase();

          for (const term of terms) {
            const needle = term.toLowerCase();
            let from = 0;

            while (results.length < limit) {
              const index = lower.indexOf(needle, from);
              if (index < 0) break;
              const start = Math.max(0, index - 120);
              const end = Math.min(chunkText.text.length, index + needle.length + 240);
              results.push(
                `【${file.name}｜${chunk.id}｜${chunk.start + start}】\n${chunkText.text.slice(start, end)}`,
              );
              from = index + needle.length;
            }

            if (Date.now() - startedAt > budgetMs || results.length >= limit) {
              truncated = true;
              break;
            }
          }

          if (truncated) break;
        }
        if (truncated) break;
      }
    } catch (err) {
      return {
        content: err instanceof Error ? err.message : String(err),
        summary: `搜索私有资料 ${query}`,
        ok: false,
      };
    }

    return {
      content:
        (results.slice(0, limit).join('\n\n') || '没有命中') +
        (truncated ? '\n\n（已达到本地检索时间预算，结果被截断）' : ''),
      summary: `搜索私有资料 ${query}`,
      ok: true,
      details: { query, limit, truncated, matches: results.slice(0, limit).length },
    };
  }

  if (name === 'search_discussion_history') {
    const query = String(args.query ?? '').trim();
    const limit = Math.min(20, Math.max(1, Number(args.limit ?? 8) || 8));
    const terms = query.split(/[\s，,。.!！？?]+/).filter(Boolean).map((term) => term.toLowerCase());

    if (!terms.length) {
      return { content: '查询为空', summary: '搜索对话历史', ok: false };
    }

    const sessionId = job.owner?.sessionId ?? '';
    const events = sessionId ? await readAgentHistoryEvents(job.agent.id, sessionId) : [];
    const hits: { line: number; speaker: string; snippet: string }[] = [];
    const startedAt = Date.now();
    const budgetMs = Math.min(policy.webTimeoutMs, 80);
    let truncated = false;

    if (events.length > 0) {
      for (let index = 0; index < events.length; index += 1) {
        if (Date.now() - startedAt > budgetMs || hits.length >= limit) {
          truncated = true;
          break;
        }

        const event = events[index];
        const lower = event.content.toLowerCase();
        if (!terms.every((term) => lower.includes(term))) continue;

        hits.push({
          line: index + 1,
          speaker: event.agentName || '对话历史',
          snippet: event.content.slice(0, 500),
        });
      }
    } else {
      // 兼容旧任务：没有快照时退回到 job.history 文本。
      const lines = job.history.split(/\r?\n/u);
      for (let index = 0; index < lines.length; index += 1) {
        if (Date.now() - startedAt > budgetMs || hits.length >= limit) {
          truncated = true;
          break;
        }

        const line = lines[index].trim();
        if (!line) continue;
        const lower = line.toLowerCase();
        if (!terms.every((term) => lower.includes(term))) continue;

        const speaker = line.includes('：') ? line.slice(0, line.indexOf('：')) : '对话历史';
        hits.push({
          line: index + 1,
          speaker,
          snippet: line.slice(0, 500),
        });
      }
    }

    const content =
      (hits.length > 0
        ? hits
            .map(
              (hit) =>
                `【历史行 ${hit.line}｜${hit.speaker}】\n${hit.snippet}`,
            )
            .join('\n\n')
        : '没有命中') + (truncated ? '\n\n（已达到本地检索时间预算，结果被截断）' : '');

    return {
      content,
      summary: `搜索对话历史 ${query}`,
      ok: true,
      details: { query, limit, truncated, matches: hits },
    };
  }

  if (name === 'web_fetch') {
    const url = String(args.url ?? '').trim();
    if (!/^https?:\/\//i.test(url)) {
      return { content: 'URL 必须以 http(s) 开头', summary: '抓取网页', ok: false };
    }

    try {
      const res = await fetch(url, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
        headers: {
          'User-Agent': 'Mozilla/5.0 InkplayResearch',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);

      const text = htmlToText(await res.text()).slice(0, 20000);
      return { content: text, summary: `抓取网页 ${url.slice(0, 120)}`, ok: true };
    } catch (err) {
      return {
        content: networkErrorMessage('抓取网页', err, timeoutMs),
        summary: `抓取网页 ${url.slice(0, 120)}`,
        ok: false,
      };
    }
  }

  if (name === 'web_search') {
    const query = String(args.query ?? '').trim();
    if (!query) return { content: '查询为空', summary: '联网搜索', ok: false };

    if (!job.search.enabled || job.search.provider === 'none') {
      return {
        content: '该智能体没有启用联网搜索；请在智能体配置里开启并选择搜索服务。',
        summary: `联网搜索 ${query}`,
        ok: false,
      };
    }

    try {
      const results = await searchWithProvider(query, job.search, signal, policy);
      return {
        content: formatSearchResults(job.search.provider, query, results).slice(0, 20000),
        summary: `联网搜索 ${query}｜${job.search.provider}`,
        ok: true,
        details: {
          provider: job.search.provider,
          query,
          results: results
            .slice(0, job.search.maxResults)
            .map((item) => ({ title: item.title, url: item.url, snippet: item.snippet })),
        },
      };
    } catch (err) {
      return {
        content: networkErrorMessage('联网搜索', err, timeoutMs),
        summary: `联网搜索 ${query}｜${job.search.provider}`,
        ok: false,
      };
    }
  }

  return {
    content: `未知或不允许的只读工具：${name}`,
    summary: `未知工具 ${name}`,
    ok: false,
  };
}

function envInt(name: string, fallback: number, min: number, max: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    return Object.keys(source)
      .sort()
      .map((key) => [key, stableValue(source[key])]);
  }
  return value;
}

function toolSignature(name: string, args: Record<string, unknown>): string {
  return JSON.stringify([name, stableValue(args)]);
}

function parseToolArguments(raw: string): {
  args: Record<string, unknown>;
  error: string | null;
} {
  if (!raw.trim()) return { args: {}, error: null };
  try {
    const value = JSON.parse(raw);
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return { args: value as Record<string, unknown>, error: null };
    }
    return { args: {}, error: '工具参数必须是 JSON 对象' };
  } catch {
    return { args: {}, error: '工具参数不是合法 JSON' };
  }
}

function toolStatusFor(name: string, result: ToolExecutionResult): ToolStatus {
  if (!result.ok) return 'error';
  if (/没有返回结果|没有命中|没有搜索结果/.test(result.content)) return 'empty';
  return result.status ?? 'ok';
}

function emitOutput(slot: SlotState, type: WorkerOutputChunk['type'], text: string): void {
  if (!text) return;
  slot.buffer.push({ type, text });
}

function emitWorkerText(slot: SlotState, text: string): void {
  emitOutput(slot, 'text', text);
}

function logTiming(jobId: string, phase: string, fields: Record<string, unknown>): void {
  if (process.env.DISCUSSION_TIMING_LOG === '0') return;
  console.log(`[worker-timing] job=${jobId} phase=${phase} ${JSON.stringify(fields)}`);
}

const AgentStateSchema = z.object({
  turns: z.array(z.any()),
  pendingToolCalls: z.array(z.any()),
  pendingToolResult: z.any(),
  toolObservationBuffer: z.array(z.any()),
  evidenceLedger: z.array(z.any()),
  step: z.number(),
  totalToolCalls: z.number(),
  repeatCount: z.number(),
  lastSignature: z.string(),
  lastToolName: z.string(),
  repeatStopped: z.boolean(),
  budgetExhausted: z.boolean(),
  batchTerminated: z.boolean(),
  turnIndex: z.number(),
  turnId: z.string(),
  modelCallSeq: z.number(),
  lastModelCallId: z.string(),
  lastInputId: z.string(),
  lastOutputId: z.string(),
  lastStopReason: z.enum(['stop', 'tool_use', 'length', 'incomplete', 'error', 'aborted']).nullable(),
  continuationRequired: z.boolean(),
  repetitionStopped: z.boolean(),
  finalReason: z.string(),
  finalAttempt: z.number(),
  finalText: z.string(),
  workflowVars: z.record(z.string(), z.any()),
  phase: z.enum([
    'start',
    'next',
    'think',
    'act',
    'observe',
    'reflect',
    'condition',
    'loop',
    'exit',
    'true',
    'false',
    'matched',
    'default',
    'fail',
    'finalize',
    'end',
  ]),
});

type AgentState = z.infer<typeof AgentStateSchema>;

interface AgentGraphDeps {
  job: DiscussionWorkerJob;
  slot: SlotState;
  controller: AbortController;
  tools: ChatToolDefinition[];
  toolByName: Map<string, AgentTool>;
  policy: DiscussionToolPolicy;
  maxRounds: number;
  maxToolCalls: number;
  repeatNoteAt: number;
  repeatStopAt: number;
  finalizationAttempts: number;
  hooks?: ToolRuntimeHooks;
}

function appendToolObservation(state: AgentState, observation: ToolObservation): ToolObservation[] {
  return [...(state.toolObservationBuffer as ToolObservation[]), observation];
}

function pushToolEventAndTurn(
  state: AgentState,
  slot: SlotState,
  observation: ToolObservation,
): ChatTurn[] {
  if (slot.exchangeId > 0) {
    const details = observation.details ?? {};
    updateAgentExchangeToolCalls({
      agentId: slot.agentId,
      exchangeId: slot.exchangeId,
      results: [
        {
          toolCallId: observation.toolCallId,
          result: observation.content,
          status: observation.status,
          ok: observation.ok,
          code: observation.code ?? null,
          evidence: observation.evidence,
          details: {
            ...details,
            owner: typeof details.owner === 'string' ? details.owner : undefined,
            toolId: typeof details.toolId === 'string' ? details.toolId : undefined,
            capability: typeof details.capability === 'string' ? details.capability : undefined,
            processId: slot.processId,
            threadId: modelActor(slot.processId).threadId,
          },
          durationMs: observation.durationMs,
          startedAt:
            typeof details.startedAt === 'number'
              ? new Date(details.startedAt).toISOString()
              : new Date(observation.timestamp).toISOString(),
          endedAt: new Date(observation.timestamp).toISOString(),
        },
      ],
    });
  }

  const endEvent = toolObservationToEvent(observation);
  slot.toolEvents.push(endEvent);
  return [
    ...state.turns,
    {
      role: 'tool',
      tool_call_id: observation.toolCallId,
      content: observationToTurnMessage(observation),
    },
  ];
}

function emitToolProgress(input: {
  slot: SlotState;
  phase: ToolEventPhase;
  name: string;
  toolCallId: string;
  source: ToolSource;
  args?: Record<string, unknown>;
  partial?: ToolExecutionResult;
}): void {
  const event: ToolEvent = {
    name: input.name,
    summary: input.phase === 'start' ? `开始 ${input.name}` : `${input.name} 进行中`,
    result: input.partial?.content ?? '',
    ok: input.partial?.ok ?? true,
    durationMs: 0,
    status: input.partial?.status ?? 'ok',
    toolCallId: input.toolCallId,
    evidence: input.partial?.evidence ?? [],
    details: {
      ...(input.partial?.details ?? {}),
      args: input.args ?? {},
      phase: input.phase,
      source: input.source,
    },
    phase: input.phase,
    source: input.source,
  };
  input.slot.toolEvents.push(event);
}

function buildAgentGraph(deps: AgentGraphDeps) {
  const {
    job,
    slot,
    controller,
    tools,
    toolByName,
    policy,
    maxRounds,
    maxToolCalls,
    repeatNoteAt,
    repeatStopAt,
    finalizationAttempts,
    hooks,
  } = deps;

  const applyAfterHooks = async (input: {
    tool: AgentTool;
    toolName: string;
    toolCallId: string;
    args: Record<string, unknown>;
    result: ToolExecutionResult;
    observation: ToolObservation;
    executionStarted: boolean;
  }): Promise<ToolObservation> => {
    let result = { ...input.result };
    let isError = !result.ok;
    let terminate = result.terminate === true;
    const context = {
      tool: input.tool,
      toolName: input.toolName,
      toolCallId: input.toolCallId,
      args: input.args,
      signal: controller.signal,
    };

    if (input.executionStarted && hooks?.afterToolCall) {
      try {
        const patched = await hooks.afterToolCall({
          ...context,
          result,
          isError,
          executionStarted: input.executionStarted,
        });
        if (patched.result) result = { ...result, ...patched.result };
        if (patched.isError !== undefined) isError = patched.isError;
        if (patched.terminate !== undefined) terminate = patched.terminate;
      } catch (error) {
        result = {
          ...result,
          ok: false,
          status: 'error',
          content: `afterToolCall hook 失败：${error instanceof Error ? error.message : String(error)}`,
        };
        isError = true;
      }
    }

    if (hooks?.afterToolOutcome) {
      try {
        const patched = await hooks.afterToolOutcome({ ...context, result, isError, executionStarted: input.executionStarted });
        if (patched.result) result = { ...result, ...patched.result };
        if (patched.isError !== undefined) isError = patched.isError;
        if (patched.terminate !== undefined) terminate = patched.terminate;
      } catch (error) {
        result = {
          ...result,
          ok: false,
          status: 'error',
          content: `afterToolOutcome hook 失败：${error instanceof Error ? error.message : String(error)}`,
        };
        isError = true;
      }
    }

    return {
      ...input.observation,
      content: result.content,
      summary: result.summary,
      details: result.details ?? input.observation.details,
      ok: result.ok && !isError,
      isError,
      status: result.status ?? (isError ? 'error' : 'ok'),
      evidence: result.evidence ?? input.observation.evidence,
      terminateVote: terminate,
    };
  };

  const skipPendingToolCalls = (state: AgentState): { turns: unknown[]; pendingToolCalls: [] } => {
    let turns = state.turns;
    for (const [index, call] of state.pendingToolCalls.entries()) {
      const skipped = immediateObservation({
        index: state.totalToolCalls + index,
        toolCallId: call.id,
        name: normalizeToolName(call.function.name),
        source: 'builtin',
        message: '未执行：本轮工具调用提前结束，剩余调用已跳过。',
        status: 'skipped',
        code: 'tool_skipped',
        errorKind: 'blocked',
        details: { args: parseToolArguments(call.function.arguments).args },
      });
      turns = pushToolEventAndTurn({ ...state, turns }, slot, skipped);
    }
    return { turns, pendingToolCalls: [] };
  };

  const nextModelMeta = (
    state: AgentState,
    phase: ModelCallMeta['phase'],
  ): ModelCallMeta => {
    const seq = state.modelCallSeq + 1;
    const callId = `${job.jobId}:m:${seq}`;
    const actor = modelActor(slot.processId);
    return {
      jobId: job.jobId,
      generation: slot.generation,
      processId: slot.processId,
      turnId: state.turnId,
      phase,
      threadId: actor.threadId,
      agentId: actor.agentId,
      role: actor.role,
      callId,
      inputId: `${callId}:in`,
      outputId: `${callId}:out`,
    };
  };

  const writeAgentExchange = (input: {
    meta: ModelCallMeta;
    turns: ChatTurn[];
    result: {
      text: string;
      reasoning: string;
      usage?: unknown;
      stopReason?: string;
      toolCalls: ChatToolCall[];
      truncated?: boolean;
      incomplete?: boolean;
    };
    startedAt: number;
    status?: string;
    errorCode?: string | null;
    errorMsg?: string | null;
  }): void => {
    const toolCalls = input.result.toolCalls.map((call, index) => {
      const parsed = parseToolArguments(call.function.arguments);
      const toolName = normalizeToolName(call.function.name);
      const tool = toolByName.get(toolName);
      const toolCallId =
        String(call.id ?? call.callNo ?? `${input.meta.callId}:tool:${index + 1}`);
      return {
        toolCallId,
        id: call.id ?? toolCallId,
        name: toolName,
        arguments: parsed.args,
        result: '',
        status: 'pending',
        ok: true,
        details: {
          toolCallNo: call.callNo ?? `${input.meta.callId}:tool:${index + 1}`,
          source: tool?.source ?? 'builtin',
          owner: tool?.owner ?? 'core',
          toolId: tool?.toolId ?? `builtin:core:${toolName}`,
          capability: tool?.capability ?? 'read',
          processId: slot.processId,
          threadId: input.meta.threadId,
        },
      };
    });

    const endedAt = nowIso();
    const startedAtIso = new Date(input.startedAt).toISOString();
    const status =
      input.status ??
      (input.result.truncated || input.result.incomplete ? 'incomplete' : 'ok');
    const record = appendAgentExchange({
      agentId: slot.agentId,
      processId: slot.processId,
      threadId: input.meta.threadId,
      sessionId: slot.sessionId,
      turnNo: slot.roundNo,
      request: input.turns,
      responseText: input.result.text || '',
      reasoning: input.result.reasoning || '',
      toolCalls,
      model: job.settings.model,
      baseUrl: job.settings.baseUrl,
      usage: input.result.usage ?? {},
      status,
      errorCode: input.errorCode ?? null,
      errorMsg: input.errorMsg ?? null,
      startedAt: startedAtIso,
      endedAt,
      durationMs: Date.now() - input.startedAt,
    });
    slot.exchangeId = record.id;
    slot.exchangeEvents.push({
      exchangeId: record.id,
      startedAt: startedAtIso,
      endedAt,
      status,
    });
  };

  const finalizationSystemMessage = (reason: string, state: AgentState): string =>
    [
      '## Tool Finalization',
      reason,
      '- 禁止再调用任何工具。',
      '- 仅基于 transcript 中已经存在的 tool 结果与可见正文回答。',
      '- 不要重复已完成调用，不要从头开始；只说明当前已有的证据。',
      '- 明确区分：已验证、仅初步发现、无法确认、工具失败且未成功重试。',
      '- 工具失败且未成功重试时，不能宣称完成；证据不足就明确说明不足。',
      state.evidenceLedger.length > 0
        ? `【私有证据账本】\n${state.evidenceLedger
            .map(
              (item: DiscussionEvidence) =>
                `[${item.id}] ${item.kind}｜${item.title}｜${item.ref}\n${item.snippet}`,
            )
            .join('\n\n')}\n引用证据时使用 [E编号]。`
        : '私有证据账本为空；不得声称有外部证据。',
    ].join('\n');

  const thinkNode = async (
    state: AgentState,
    options?: {
      tools?: ChatToolDefinition[];
      toolChoice?: 'auto' | 'none' | 'required';
      disableThinking?: boolean;
    },
  ): Promise<Partial<AgentState>> => {
    if (slot.status !== 'running' || controller.signal.aborted) return { phase: 'end' };
    if (state.step >= maxRounds) {
      return {
        phase: 'finalize',
        finalReason: `工具轮次已达到上限（上限 ${maxRounds} 轮）。`,
      };
    }

    const turnIndex = state.turnIndex + 1;
    const turnId = `${job.jobId}:turn:${turnIndex}`;
    slot.lifecycleEvents.push({ type: 'turn_start', turnIndex, turnId });

    const meta = nextModelMeta({ ...state, turnIndex, turnId }, 'think');
    const callTurns = [...(state.turns as ChatTurn[])];

    let stepText = '';
    const streamStartedAt = Date.now();
    let firstReasoningMs: number | null = null;
    let firstTextMs: number | null = null;

    const result = await streamChatInThread(
      {
        settings: job.settings,
        messages: callTurns,
        signal: controller.signal,
        disableThinking: options?.disableThinking ?? job.disableThinking,
        tools: options?.tools ?? tools,
        toolChoice: options?.toolChoice ?? 'auto',
        context: {
          scene: 'discussion',
          agentId: job.agent.id,
          agentName: job.agent.name,
        },
      },
      meta,
      {
        onRegister: (registration) => {
          slot.lifecycleEvents.push({ type: 'thread_agent_register', registration });
        },
        onInput: (messageCount, envelope) => {
          slot.lifecycleEvents.push({
            type: 'model_input',
            callId: meta.callId,
            inputId: meta.inputId,
            turnId: meta.turnId,
            phase: meta.phase,
            messageCount,
            messageId: envelope.messageId,
            messageSeq: envelope.seq,
            direction: envelope.direction,
            processId: envelope.source.processId,
            generation: envelope.generation,
            kind: envelope.kind,
            source: envelope.source,
            target: envelope.target,
          });
        },
        onReasoning: (piece, seq, envelope) => {
          if (firstReasoningMs === null) firstReasoningMs = Date.now() - streamStartedAt;
          logTiming(job.jobId, 'model_thread_reasoning', {
            callId: meta.callId,
            outputId: meta.outputId,
            messageId: envelope.messageId,
            messageSeq: envelope.seq,
            seq,
            chars: piece.length,
          });
          handleReasoning(slot, piece, controller);
        },
        onDelta: (piece, seq, envelope) => {
          if (firstTextMs === null) firstTextMs = Date.now() - streamStartedAt;
          stepText += piece;
          logTiming(job.jobId, 'model_thread_output', {
            callId: meta.callId,
            outputId: meta.outputId,
            messageId: envelope.messageId,
            messageSeq: envelope.seq,
            seq,
            chars: piece.length,
          });
          handleText(slot, piece, controller);
        },
        onOutput: (info, envelope) => {
          slot.lifecycleEvents.push({
            type: 'model_output',
            callId: meta.callId,
            outputId: meta.outputId,
            turnId: meta.turnId,
            phase: meta.phase,
            stopReason: info.stopReason,
            chars: info.chars,
            toolCalls: info.toolCalls,
            seq: info.deltaSeq,
            messageId: envelope.messageId,
            messageSeq: envelope.seq,
            direction: envelope.direction,
            processId: envelope.source.processId,
            generation: envelope.generation,
            kind: envelope.kind,
            source: envelope.source,
            target: envelope.target,
          });
        },
      },
    );

    writeAgentExchange({
      meta,
      turns: callTurns,
      result,
      startedAt: streamStartedAt,
    });

    logTiming(job.jobId, 'langgraph_think', {
      callId: meta.callId,
      inputId: meta.inputId,
      outputId: meta.outputId,
      step: state.step,
      ms: Date.now() - streamStartedAt,
      firstReasoningMs,
      firstTextMs,
      chars: stepText.length,
      toolCalls: result.toolCalls.length,
    });

    const pendingToolCalls = result.toolCalls.filter((call) => call?.function?.name);
    const stopReason = result.stopReason;
    const continuationRequired = result.incomplete || result.truncated;

    if (pendingToolCalls.length === 0) {
      return {
        turns: [...state.turns, { role: 'assistant', content: (result.text || stepText).trim() }],
        finalText: (result.text || stepText).trim(),
        turnIndex,
        turnId,
        modelCallSeq: state.modelCallSeq + 1,
        lastModelCallId: meta.callId,
        lastInputId: meta.inputId,
        lastOutputId: meta.outputId,
        lastStopReason: stopReason,
        continuationRequired,
        phase: 'reflect',
      };
    }

    return {
      turns: [
        ...state.turns,
        {
          role: 'assistant',
          content: result.text || stepText || '',
          tool_calls: pendingToolCalls,
        },
      ],
      pendingToolCalls,
      turnIndex,
      turnId,
      modelCallSeq: state.modelCallSeq + 1,
      lastModelCallId: meta.callId,
      lastInputId: meta.inputId,
      lastOutputId: meta.outputId,
      lastStopReason: stopReason,
      continuationRequired,
      step: state.step + 1,
      phase: 'act',
    };
  };

  const actNode = async (state: AgentState): Promise<Partial<AgentState>> => {
    const call = state.pendingToolCalls[0] as ChatToolCall | undefined;
    if (!call) return { phase: 'observe' };

    const started = Date.now();
    const toolCallNo =
      call.callNo ??
      `${state.lastModelCallId || 'model'}:tool:${call.index !== undefined ? call.index + 1 : state.totalToolCalls + 1}`;
    const toolName = normalizeToolName(call.function.name);
    const parsed = parseToolArguments(call.function.arguments);
    const args = parsed.args;
    const signature = toolSignature(toolName, args);
    const repeatCount = signature === state.lastSignature ? state.repeatCount + 1 : 1;
    const totalToolCalls = state.totalToolCalls + 1;
    const nextActionPhase = (): 'act' | 'observe' =>
      state.pendingToolCalls.slice(1).length > 0 ? 'act' : 'observe';

    const fallbackTool: AgentTool = {
      name: toolName,
      label: toolName,
      description: '不可用工具',
      parameters: { type: 'object', properties: {}, additionalProperties: true },
      source: 'builtin',
      owner: 'core',
      toolId: `builtin:core:${toolName}`,
      capability: 'read',
      execute: async ({ args }) => ({
        content: `工具 ${toolName} 不可用`,
        summary: `阻断 ${toolName}`,
        ok: false,
        status: 'blocked',
        details: { args },
      }),
    };

    const blocked = async (
      content: string,
      status: ToolStatus,
      code: string,
    ): Promise<ToolObservation> => {
      const observation = immediateObservation({
        index: totalToolCalls - 1,
        toolCallId: call.id,
        name: toolName,
        source: toolByName.get(toolName)?.source ?? 'builtin',
        message: content,
        status,
        code,
        startedAt: started,
        details: {
          args,
          toolCallNo,
          toolSource: toolByName.get(toolName)?.source ?? 'builtin',
          owner: toolByName.get(toolName)?.owner ?? 'core',
          toolId: toolByName.get(toolName)?.toolId ?? `builtin:core:${toolName}`,
          capability: toolByName.get(toolName)?.capability ?? 'read',
          processId: slot.processId,
          threadId: modelActor(slot.processId).threadId,
          agentId: modelActor(slot.processId).agentId,
          modelCallId: state.lastModelCallId,
          inputId: state.lastInputId,
          outputId: state.lastOutputId,
        },
      });
      return applyAfterHooks({
        tool: toolByName.get(toolName) ?? fallbackTool,
        toolName,
        toolCallId: call.id,
        args,
        result: {
          content,
          summary: `阻断 ${toolName}`,
          ok: status === 'ok' || status === 'empty',
          status,
          details: { args },
        },
        observation,
        executionStarted: false,
      });
    };

    if (state.repeatStopped) {
      return {
        pendingToolCalls: state.pendingToolCalls.slice(1),
        toolObservationBuffer: appendToolObservation(state, await blocked(
          `未执行：${toolName} 的重复调用已达到上限，本轮工具调用已终止。`,
          'blocked',
          'tool_repeat_limit',
        )),
        totalToolCalls,
        repeatCount,
        lastSignature: signature,
        lastToolName: toolName,
        phase: nextActionPhase(),
      };
    }

    if (repeatCount >= repeatStopAt) {
      return {
        pendingToolCalls: state.pendingToolCalls.slice(1),
        toolObservationBuffer: appendToolObservation(state, await blocked(
          `未执行：工具「${toolName}」已用相同参数连续调用 ${repeatCount} 次；为避免死循环，本轮工具调用已终止。`,
          'blocked',
          'tool_repeat_limit',
        )),
        repeatStopped: true,
        totalToolCalls,
        repeatCount,
        lastSignature: signature,
        lastToolName: toolName,
        phase: nextActionPhase(),
      };
    }

    if (totalToolCalls > maxToolCalls) {
      return {
        pendingToolCalls: state.pendingToolCalls.slice(1),
        toolObservationBuffer: appendToolObservation(state, await blocked(
          `未执行：本次任务的工具调用预算已用尽（上限 ${maxToolCalls} 次）。`,
          'blocked',
          'tool_budget_exhausted',
        )),
        budgetExhausted: true,
        totalToolCalls,
        repeatCount,
        lastSignature: signature,
        lastToolName: toolName,
        phase: nextActionPhase(),
      };
    }

    if (parsed.error) {
      return {
        pendingToolCalls: state.pendingToolCalls.slice(1),
        toolObservationBuffer: appendToolObservation(state, await blocked(
          `${parsed.error}；该工具调用未执行。请修正参数后重试，或基于已有证据给出可见回答。`,
          'error',
          'invalid_tool_arguments',
        )),
        totalToolCalls,
        repeatCount,
        lastSignature: signature,
        lastToolName: toolName,
        phase: nextActionPhase(),
      };
    }

    const tool = toolByName.get(toolName);
    if (!tool) {
      return {
        pendingToolCalls: state.pendingToolCalls.slice(1),
        toolObservationBuffer: appendToolObservation(state, await blocked(
          `工具「${toolName}」不存在，或不在该智能体的工具白名单内；该调用未执行。`,
          'blocked',
          'tool_not_allowed',
        )),
        totalToolCalls,
        repeatCount,
        lastSignature: signature,
        lastToolName: toolName,
        phase: nextActionPhase(),
      };
    }

    const preparedArgs = tool.prepareArguments ? tool.prepareArguments(args) : args;
    const validationErrors = validateJsonValue(tool.parameters, preparedArgs, '');
    if (validationErrors.length > 0) {
      return {
        pendingToolCalls: state.pendingToolCalls.slice(1),
        toolObservationBuffer: appendToolObservation(state, await blocked(
          `工具参数校验失败：${validationErrors.join('；')}。该调用未执行。请修正参数后重试，或基于已有证据给出可见回答。`,
          'error',
          'invalid_tool_arguments',
        )),
        totalToolCalls,
        repeatCount,
        lastSignature: signature,
        lastToolName: toolName,
        phase: nextActionPhase(),
      };
    }

    let executionArgs = preparedArgs;
    if (hooks?.beforeToolCall) {
      try {
        const before = await hooks.beforeToolCall({
          tool,
          toolName,
          toolCallId: call.id,
          args: executionArgs,
          signal: controller.signal,
        });
        if (before.block) {
          return {
            pendingToolCalls: state.pendingToolCalls.slice(1),
            toolObservationBuffer: appendToolObservation(state, await blocked(
              before.reason || `工具「${toolName}」被 hook 阻断；该调用未执行。`,
              'blocked',
              'blocked',
            )),
            totalToolCalls,
            repeatCount,
            lastSignature: signature,
            lastToolName: toolName,
            phase: nextActionPhase(),
          };
        }
        if (before.args) executionArgs = before.args;
      } catch (error) {
        return {
          pendingToolCalls: state.pendingToolCalls.slice(1),
          toolObservationBuffer: appendToolObservation(state, await blocked(
            `beforeToolCall hook 失败：${error instanceof Error ? error.message : String(error)}`,
            'error',
            'blocked',
          )),
          totalToolCalls,
          repeatCount,
          lastSignature: signature,
          lastToolName: toolName,
          phase: nextActionPhase(),
        };
      }
    }

    slot.awaitingTool = true;
    if (slot.leased) endLease(slot, 'yielded', { keepSlot: true });
    emitToolProgress({
      slot,
      phase: 'start',
      name: toolName,
      toolCallId: call.id,
      source: tool.source,
      args: executionArgs,
    });

    const evidenceLedger = [...state.evidenceLedger] as DiscussionEvidence[];
    let toolResult: ToolExecutionResult;
    let executionStarted = false;
    let partialResult: ToolExecutionResult | undefined;

    try {
      executionStarted = true;
      toolResult = await tool.execute({
        args: executionArgs,
        signal: controller.signal,
        toolCallId: call.id,
        evidence: evidenceLedger,
        onUpdate: (partial) => {
          partialResult = partial;
          emitToolProgress({
            slot,
            phase: 'update',
            name: toolName,
            toolCallId: call.id,
            source: tool.source,
            args: executionArgs,
            partial,
          });
        },
      });

      if (controller.signal.aborted) {
        toolResult = {
          ...toolResult,
          ok: false,
          status: 'interrupted',
          content: `${toolResult.content}\n\n已中断：工具可能被部分执行。`.trim(),
          details: {
            ...(toolResult.details ?? {}),
            status: 'interrupted',
            reason: 'abort',
            partialResult: partialResult?.details ?? null,
          },
        };
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const interrupted = controller.signal.aborted;
      toolResult = {
        content: interrupted
          ? `${partialResult?.content ?? ''}\n\n已中断：工具可能被部分执行。${message}`.trim()
          : `工具执行失败：${message}`,
        summary: interrupted ? `中断 ${toolName}` : `执行错误 ${toolName}`,
        ok: false,
        status: interrupted ? 'interrupted' : 'error',
        details: {
          status: interrupted ? 'interrupted' : 'error',
          reason: interrupted ? 'abort' : 'tool-execution',
          message,
          partialResult: partialResult?.details ?? null,
        },
      };
    } finally {
      slot.awaitingTool = false;
    }

    if (toolResult.ok || toolResult.status === 'interrupted') {
      collectEvidence(toolName, executionArgs, toolResult, {
        signal: controller.signal,
        toolCallId: call.id,
        evidence: evidenceLedger,
        policy,
      });
    }

    const warnings: string[] = [];
    if (repeatCount === repeatNoteAt) {
      warnings.push(
        `重复调用提醒：你已用相同参数连续调用「${toolName}」${repeatCount} 次。继续重复不太可能有帮助；请换参数、换工具，或基于现有证据回答。`,
      );
    }

    toolResult = {
      ...toolResult,
      details: {
        ...(toolResult.details ?? {}),
        toolCallNo,
        toolSource: tool.source,
        owner: tool.owner,
        toolId: tool.toolId,
        capability: tool.capability,
        processId: slot.processId,
        threadId: modelActor(slot.processId).threadId,
        agentId: modelActor(slot.processId).agentId,
        modelCallId: state.lastModelCallId,
        inputId: state.lastInputId,
        outputId: state.lastOutputId,
      },
    };

    const rawStatus = toolStatusFor(toolName, toolResult);
    const status: ToolStatus =
      warnings.length && (rawStatus === 'ok' || rawStatus === 'empty') ? 'warning' : rawStatus;

    const observation = makeObservation({
      index: totalToolCalls - 1,
      toolCallId: call.id,
      name: toolName,
      source: tool.source,
      result: { ...toolResult, status },
      startedAt: started,
      warnings,
      errorKind: status === 'interrupted' ? 'aborted' : status === 'error' ? 'tool-execution' : undefined,
      code: status === 'interrupted' ? 'tool_interrupted' : status === 'error' ? 'tool_execution_error' : undefined,
      executionStarted,
    });

    return {
      pendingToolCalls: state.pendingToolCalls.slice(1),
      toolObservationBuffer: appendToolObservation(state, await applyAfterHooks({
        tool,
        toolName,
        toolCallId: call.id,
        args: executionArgs,
        result: { ...toolResult, status },
        observation,
        executionStarted,
      })),
      evidenceLedger,
      totalToolCalls,
      repeatCount,
      lastSignature: signature,
      lastToolName: toolName,
      phase: nextActionPhase(),
    };
  };

  const observeNode = (state: AgentState): Partial<AgentState> => {
    const observations = [...(state.toolObservationBuffer as ToolObservation[])].sort(
      (a, b) => a.index - b.index,
    );

    let turns = state.turns;
    let batchTerminated = state.batchTerminated;
    for (const observation of observations) {
      turns = pushToolEventAndTurn({ ...state, turns }, slot, observation);
      if (observation.terminateVote) batchTerminated = true;
    }

    return {
      turns,
      pendingToolResult: null,
      toolObservationBuffer: [],
      batchTerminated,
      phase: 'reflect',
    };
  };

  const reflectNode = async (state: AgentState): Promise<Partial<AgentState>> => {
    slot.lifecycleEvents.push({
      type: 'turn_end',
      turnIndex: state.turnIndex,
      turnId: state.turnId,
      stopReason: state.lastStopReason ?? 'stop',
      continuationRequired:
        state.continuationRequired || state.pendingToolCalls.length > 0,
    });

    if (slot.status !== 'running' || controller.signal.aborted) {
      return { ...skipPendingToolCalls(state), phase: 'end' };
    }

    if (state.repetitionStopped) {
      slot.resultText = '检测到正文重复输出，已停止本轮生成。';
      slot.status = 'done';
      maybeRelease(slot);
      return { ...skipPendingToolCalls(state), phase: 'end' };
    }
    if (state.batchTerminated) {
      return {
        ...skipPendingToolCalls(state),
        phase: 'finalize',
        finalReason: '工具批次已请求结束；请基于当前证据给出最终回答。',
      };
    }
    if (state.repeatStopped) {
      slot.resultText = '';
      slot.error =
        `tool_repeat_limit：工具「${state.lastToolName}」` +
        `相同参数连续调用 ${state.repeatCount} 次，已终止本轮工具调用。`;
      slot.status = 'error';
      maybeRelease(slot);
      return { ...skipPendingToolCalls(state), phase: 'end' };
    }
    if (state.budgetExhausted) {
      return {
        ...skipPendingToolCalls(state),
        phase: 'finalize',
        finalReason: `工具调用预算已用尽（上限 ${maxToolCalls} 次）。`,
      };
    }
    if (state.pendingToolCalls.length > 0) return { phase: 'act' };

    if (state.lastStopReason === 'length' || state.lastStopReason === 'incomplete') {
      const reason =
        state.lastStopReason === 'length'
          ? '模型输出达到上限，可能被截断。'
          : '模型输出流未正常结束。';
      return {
        phase: 'finalize',
        finalReason: `${reason}请基于已生成内容给出简短、完整的可见回答；不要声称已验证未验证的信息。`,
        continuationRequired: false,
      };
    }

    if (state.continuationRequired && state.step < maxRounds) {
      return { phase: 'think', continuationRequired: false };
    }

    if (state.step >= maxRounds) {
      return {
        ...skipPendingToolCalls(state),
        phase: 'finalize',
        finalReason: `工具轮次已达到上限（上限 ${maxRounds} 轮）。`,
        continuationRequired: false,
      };
    }

    const answer = state.finalText.trim();
    if (answer) {
      slot.resultText = answer;
      slot.status = 'done';
      maybeRelease(slot);
      return { phase: 'end', continuationRequired: false };
    }

    return { phase: 'think', continuationRequired: false };
  };

  const finalizeNode = async (state: AgentState): Promise<Partial<AgentState>> => {
    if (slot.status !== 'running' || controller.signal.aborted) return { phase: 'end' };

    const turns = [...state.turns] as ChatTurn[];
    if (state.finalAttempt === 0) {
      turns.push({ role: 'system', content: finalizationSystemMessage(state.finalReason, state) });
    }

    const meta = nextModelMeta(state, 'finalize');
    const attempt = state.finalAttempt + 1;
    let collected = '';
    const streamStartedAt = Date.now();
    let firstReasoningMs: number | null = null;
    let firstTextMs: number | null = null;

    const result = await streamChatInThread(
      {
        settings: job.settings,
        messages: turns,
        signal: controller.signal,
        disableThinking: job.disableThinking,
        context: {
          scene: 'discussion',
          agentId: job.agent.id,
          agentName: job.agent.name,
        },
      },
      meta,
      {
        onRegister: (registration) => {
          slot.lifecycleEvents.push({ type: 'thread_agent_register', registration });
        },
        onInput: (messageCount, envelope) => {
          slot.lifecycleEvents.push({
            type: 'model_input',
            callId: meta.callId,
            inputId: meta.inputId,
            turnId: meta.turnId,
            phase: meta.phase,
            messageCount,
            messageId: envelope.messageId,
            messageSeq: envelope.seq,
            direction: envelope.direction,
            processId: envelope.source.processId,
            generation: envelope.generation,
            kind: envelope.kind,
            source: envelope.source,
            target: envelope.target,
          });
        },
        onReasoning: (piece, seq, envelope) => {
          if (firstReasoningMs === null) firstReasoningMs = Date.now() - streamStartedAt;
          logTiming(job.jobId, 'model_thread_reasoning', {
            callId: meta.callId,
            outputId: meta.outputId,
            messageId: envelope.messageId,
            messageSeq: envelope.seq,
            seq,
            chars: piece.length,
          });
          handleReasoning(slot, piece, controller);
        },
        onDelta: (piece, seq, envelope) => {
          if (firstTextMs === null) firstTextMs = Date.now() - streamStartedAt;
          collected += piece;
          logTiming(job.jobId, 'model_thread_output', {
            callId: meta.callId,
            outputId: meta.outputId,
            messageId: envelope.messageId,
            messageSeq: envelope.seq,
            seq,
            chars: piece.length,
          });
          const tail = `${state.finalText}${collected}`.slice(-6000);
          if (detectAssistantOutputLoop(tail)) controller.abort();
        },
        onOutput: (info, envelope) => {
          slot.lifecycleEvents.push({
            type: 'model_output',
            callId: meta.callId,
            outputId: meta.outputId,
            turnId: meta.turnId,
            phase: meta.phase,
            stopReason: info.stopReason,
            chars: info.chars,
            toolCalls: info.toolCalls,
            seq: info.deltaSeq,
            messageId: envelope.messageId,
            messageSeq: envelope.seq,
            direction: envelope.direction,
            processId: envelope.source.processId,
            generation: envelope.generation,
            kind: envelope.kind,
            source: envelope.source,
            target: envelope.target,
          });
        },
      },
    );

    writeAgentExchange({
      meta,
      turns,
      result,
      startedAt: streamStartedAt,
    });

    logTiming(job.jobId, 'langgraph_finalize', {
      callId: meta.callId,
      inputId: meta.inputId,
      outputId: meta.outputId,
      attempt,
      ms: Date.now() - streamStartedAt,
      firstReasoningMs,
      firstTextMs,
      chars: collected.length,
    });

    const answer = (collected || result.text || '').trim();
    if (answer) {
      emitWorkerText(slot, answer);
      slot.resultText = answer;
      slot.status = 'done';
      maybeRelease(slot);
      return {
        turns,
        finalText: answer,
        finalAttempt: attempt,
        modelCallSeq: state.modelCallSeq + 1,
        lastModelCallId: meta.callId,
        lastInputId: meta.inputId,
        lastOutputId: meta.outputId,
        phase: 'end',
      };
    }

    if (attempt < finalizationAttempts) {
      turns.push({
        role: 'system',
        content:
          '上一次最终化没有产生可见回答。请直接给出一段简短、可见的最终答复；' +
          '不要调用工具，不要只输出思考或空白。',
      });
      return { turns, finalAttempt: attempt, phase: 'finalize' };
    }

    slot.error = `${state.finalReason}：最终化未产生可见回答`;
    slot.status = 'error';
    maybeRelease(slot);
    return { turns, finalAttempt: attempt, phase: 'end' };
  };

  type WorkflowNodeHandler = (
    node: AgentWorkflowNode,
    state: AgentState,
  ) => Promise<Partial<AgentState>> | Partial<AgentState>;

  const readExpressionPath = (root: unknown, path: string): unknown => readWorkflowPath(root, path);

  const evaluateExpression = (expression: string, state: AgentState): boolean =>
    evaluateWorkflowExpression(expression, { state, vars: state.workflowVars });

  const interpolateTemplate = (text: string, state: AgentState): string =>
    interpolateWorkflowTemplate(text, { state, vars: state.workflowVars });

  const nodeInputs = (node: AgentWorkflowNode, state: AgentState): Record<string, unknown> =>
    resolveInputBindings(node, { state, vars: state.workflowVars });

  const loopDecision = (node: AgentWorkflowNode, state: AgentState) => {
    const key = `__loop_${node.id}`;
    const current = Number(state.workflowVars?.[key] ?? 0) + 1;
    const maxIterations = Math.max(1, Math.min(100, Number(node.config?.maxIterations ?? 1)));
    const until = String(node.config?.untilExpression ?? '');
    const iteratorExpression = String(node.config?.iteratorExpression ?? '');
    const item = iteratorExpression
      ? readExpressionPath(state.workflowVars, iteratorExpression.replace(/^vars\./, ''))
      : undefined;
    const exit = until ? evaluateExpression(until, state) : current >= maxIterations;
    return {
      vars: {
        ...state.workflowVars,
        [key]: current,
        [`${node.id}.index`]: current,
        [`${node.id}.item`]: item,
      },
      phase: exit ? ('exit' as const) : ('loop' as const),
    };
  };

  const handlers: Record<string, WorkflowNodeHandler> = {
    start: (node, state) => {
      const question = String(
        ([...state.turns].reverse().find((turn) => turn.role === 'user') as { content?: unknown })
          ?.content ?? '',
      );
      const fields = Array.isArray(node.config?.inputs)
        ? (node.config?.inputs as { name?: string; defaultValue?: string }[])
        : [{ name: 'question' }, { name: 'history' }];
      const values: Record<string, unknown> = { question, history: '' };
      for (const field of fields) {
        if (!field.name || field.name === 'question' || field.name === 'history') continue;
        values[field.name] = state.workflowVars?.[field.name] ?? field.defaultValue ?? '';
      }
      return {
        phase: 'next' as const,
        workflowVars: {
          ...state.workflowVars,
          state: values,
          [node.id]: { ...values },
        },
      };
    },
    llm: async (node, state) => {
      const inputs = nodeInputs(node, state);
      const prompt = String(
        inputs.prompt ?? interpolateTemplate(String(node.config?.prompt ?? ''), state),
      );
      const configured = Array.isArray(node.config?.messages)
        ? (node.config?.messages as {
            role: 'system' | 'user' | 'assistant';
            text: string;
            jinja?: boolean;
          }[])
        : [
            { role: 'system' as const, text: prompt, jinja: true },
            { role: 'user' as const, text: '{{state.question}}', jinja: true },
          ];
      const extraTurns = configured
        .filter((message) => message.text.trim())
        .map((message) => ({
          role: message.role,
          content: message.jinja
            ? renderWorkflowJinja(message.text, { state, ...state.workflowVars })
            : interpolateTemplate(message.text, state),
        })) as (typeof state.turns)[number][];
      const turns = [...state.turns, ...extraTurns];
      const toolChoice = String(node.config?.toolChoice ?? 'auto') as 'auto' | 'none' | 'required';
      const patch = await thinkNode(
        { ...state, turns },
        {
          toolChoice,
          tools: toolChoice === 'none' ? [] : tools,
          disableThinking:
            node.config?.reasoningEnabled === false ? true : job.disableThinking,
        },
      );
      const phase = patch.phase === 'act' ? ('act' as const) : ('next' as const);
      return {
        ...patch,
        phase,
        workflowVars: {
          ...state.workflowVars,
          [node.id]: {
            text: patch.finalText ?? '',
            reasoning_content: '',
            usage: {},
            toolCalls: patch.pendingToolCalls?.length ?? 0,
          },
        },
      };
    },
    tool: async (node, state) => {
      const inputs = nodeInputs(node, state);
      const toolName = String(inputs.toolName ?? node.config?.toolName ?? '').trim();
      let calls = state.pendingToolCalls as ChatToolCall[];
      if (calls.length === 0 && toolName) {
        let args: Record<string, unknown> = {};
        try {
          const raw = interpolateTemplate(String(node.config?.args ?? '{}'), state);
          const parsed = inputs.args ?? JSON.parse(raw) as unknown;
          args = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
        } catch {
          args = {};
        }
        calls = [
          {
            id: `workflow:${node.id}:${Date.now()}`,
            type: 'function',
            function: { name: toolName, arguments: JSON.stringify(args) },
          } as unknown as ChatToolCall,
        ];
      }
      if (calls.length === 0) {
        return { phase: 'next' as const, workflowVars: state.workflowVars };
      }

      let current: AgentState = state;
      for (const call of calls) {
        const patch = await actNode({ ...current, pendingToolCalls: [call] });
        current = { ...current, ...patch } as AgentState;
      }
      const observations = current.toolObservationBuffer as { content?: string }[];
      const last = observations[observations.length - 1];
      return {
        ...current,
        pendingToolCalls: [],
        phase: 'next' as const,
        workflowVars: {
          ...state.workflowVars,
          [node.id]: { result: last?.content ?? '' },
        },
      };
    },
    condition: (node, state) => {
      const inputs = nodeInputs(node, state);
      return {
        phase: evaluateExpression(String(inputs.expression ?? node.config?.expression ?? 'true'), state)
          ? ('true' as const)
          : ('false' as const),
      };
    },
    template: (node, state) => {
      const inputs = nodeInputs(node, state);
      const text = String(inputs.template ?? interpolateTemplate(String(node.config?.template ?? ''), state));
      const key = String(node.config?.outputKey ?? node.id);
      return {
        phase: 'next' as const,
        workflowVars: {
          ...state.workflowVars,
          [key]: { text },
          [node.id]: { text },
        },
      };
    },
    assigner: (node, state) => {
      const inputs = nodeInputs(node, state);
      let assignments: { key: string; value: unknown }[] = [];
      try {
        const parsed = inputs.assignments ?? JSON.parse(
          interpolateTemplate(String(node.config?.assignments ?? '[]'), state),
        ) as unknown;
        assignments = Array.isArray(parsed) ? (parsed as { key: string; value: unknown }[]) : [];
      } catch {
        assignments = [];
      }
      const vars = { ...state.workflowVars };
      for (const item of assignments) {
        if (item && item.key) vars[item.key] = item.value;
      }
      return { phase: 'next' as const, workflowVars: vars };
    },
    knowledge_retrieval: async (node, state) => {
      const tool = toolByName.get('search_worker_files');
      if (!tool) throw new Error('资料检索工具不可用');
      const inputs = nodeInputs(node, state);
      const query = String(inputs.query ?? interpolateTemplate(String(node.config?.query ?? '{{state.question}}'), state));
      const result = await tool.execute({
        args: { query },
        signal: controller.signal,
        toolCallId: `workflow:${node.id}`,
        evidence: state.evidenceLedger as DiscussionEvidence[],
      });
      return {
        phase: 'next' as const,
        workflowVars: { ...state.workflowVars, [node.id]: { result: result.content } },
      };
    },
    http_request: async (node, state) => {
      const inputs = nodeInputs(node, state);
      let headers: Record<string, string> = {};
      try {
        const parsed = inputs.headers ?? JSON.parse(interpolateTemplate(String(node.config?.headers ?? '{}'), state)) as unknown;
        headers = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, string>) : {};
      } catch {
        headers = {};
      }
      const method = String(node.config?.method ?? 'GET').toUpperCase();
      const url = String(inputs.url ?? interpolateTemplate(String(node.config?.url ?? ''), state));
      const body = String(inputs.body ?? interpolateTemplate(String(node.config?.body ?? ''), state));
      const res = await fetch(url, {
        method,
        headers,
        body: method === 'GET' || method === 'DELETE' ? undefined : body,
        signal: controller.signal,
      });
      const text = await res.text();
      return {
        phase: 'next' as const,
        workflowVars: {
          ...state.workflowVars,
          [node.id]: { result: text, status: res.status },
        },
      };
    },
    question_classifier: (node, state) => {
      const inputs = nodeInputs(node, state);
      const query = String(inputs.query ?? interpolateTemplate(String(node.config?.query ?? '{{state.question}}'), state));
      let classes: { id: string; keywords?: string[] }[] = [];
      try {
        const parsed = inputs.classes ?? JSON.parse(
          interpolateTemplate(String(node.config?.classes ?? '[]'), state),
        ) as unknown;
        classes = Array.isArray(parsed) ? (parsed as { id: string; keywords?: string[] }[]) : [];
      } catch {
        classes = [];
      }
      const matched = classes.find((item) =>
        (item.keywords ?? []).some((keyword) => query.includes(keyword)),
      );
      return {
        phase: matched ? ('matched' as const) : ('default' as const),
        workflowVars: {
          ...state.workflowVars,
          [node.id]: { class: matched?.id ?? 'default', question: query },
        },
      };
    },
    parameter_extractor: (node, state) => {
      const inputs = nodeInputs(node, state);
      const query = String(inputs.query ?? interpolateTemplate(String(node.config?.query ?? '{{state.question}}'), state));
      let parameters: { key: string; pattern: string }[] = [];
      try {
        const parsed = inputs.parameters ?? JSON.parse(
          interpolateTemplate(String(node.config?.parameters ?? '[]'), state),
        ) as unknown;
        parameters = Array.isArray(parsed) ? (parsed as { key: string; pattern: string }[]) : [];
      } catch {
        parameters = [];
      }
      const vars = { ...state.workflowVars };
      for (const item of parameters) {
        try {
          const match = query.match(new RegExp(item.pattern));
          vars[item.key] = match?.[1] ?? match?.[0] ?? '';
        } catch {
          vars[item.key] = '';
        }
      }
      return { phase: 'next' as const, workflowVars: vars };
    },
    code: (node, state) => {
      const inputs = nodeInputs(node, state);
      const text = String(inputs.template ?? interpolateTemplate(String(node.config?.template ?? ''), state));
      const key = String(node.config?.outputKey ?? node.id);
      return {
        phase: 'next' as const,
        workflowVars: {
          ...state.workflowVars,
          [key]: { result: text },
          [node.id]: { result: text },
        },
      };
    },
    loop_start: (node, state) => {
      const decision = loopDecision(node, state);
      return { phase: decision.phase, workflowVars: decision.vars };
    },
    loop_end: (_node, state) => ({ phase: 'loop' as const, workflowVars: state.workflowVars }),
    answer: (node, state) => {
      const inputs = nodeInputs(node, state);
      return {
        phase: 'next' as const,
        finalText: String(inputs.answer ?? interpolateTemplate(String(node.config?.answer ?? ''), state)),
      };
    },
    end: () => ({ phase: 'end' as const }),
  };

  const summarizeState = (state: AgentState): string =>
    JSON.stringify({
      step: state.step,
      phase: state.phase,
      turnIndex: state.turnIndex,
      turns: state.turns.length,
      pendingToolCalls: state.pendingToolCalls.length,
      finalTextChars: state.finalText.length,
    });

  const summarizePatch = (patch: Partial<AgentState>): string =>
    JSON.stringify({
      step: patch.step,
      phase: patch.phase,
      turnIndex: patch.turnIndex,
      pendingToolCalls: patch.pendingToolCalls?.length ?? 0,
      finalTextChars: patch.finalText?.length ?? 0,
    });

  const traceNode = (node: AgentWorkflowNode, handler: WorkflowNodeHandler) => {
    return async (state: AgentState): Promise<Partial<AgentState>> => {
      const startedAt = Date.now();
      if (job.workflowRunId && node.type !== 'end') {
        slot.lifecycleEvents.push({
          type: 'workflow_node_run',
          runId: job.workflowRunId,
          nodeId: node.id,
          nodeType: node.type,
          status: 'running',
          input: summarizeState(state),
          durationMs: 0,
        });
      }
      try {
        const stepCount = Number(state.workflowVars?.__workflow_steps ?? 0) + 1;
        if (stepCount > 200) throw new Error('工作流执行步数超过安全上限（200）');
        const retry = (node.config?.retry ?? {}) as Partial<WorkflowRetryConfig> & {
          enabled?: boolean;
        };
        const maxAttempts =
          retry.enabled === false
            ? 1
            : Math.max(1, Math.min(5, Number(retry.maxAttempts ?? 1)));
        const delayMs = Math.max(0, Math.min(5000, Number(retry.delayMs ?? 0)));
        const strategy = String(node.config?.errorStrategy ?? 'none') as WorkflowErrorStrategy;
        const inputState: AgentState = {
          ...state,
          workflowVars: { ...state.workflowVars, __workflow_steps: stepCount },
        };

        let patch: Partial<AgentState> | undefined;
        let lastError: unknown;
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          try {
            patch = await handler(node, inputState);
            break;
          } catch (error) {
            lastError = error;
            if (attempt < maxAttempts && delayMs > 0) {
              await new Promise((resolve) => setTimeout(resolve, delayMs));
            }
          }
        }

        if (!patch) {
          const errorText = lastError instanceof Error ? lastError.message : String(lastError);
          if (strategy === 'fail-branch') {
            patch = {
              phase: 'fail' as const,
              workflowVars: {
                ...state.workflowVars,
                [node.id]: { error: errorText },
              },
            };
          } else if (strategy === 'default-value') {
            patch = {
              phase: 'next' as const,
              finalText: String(node.config?.defaultValue ?? ''),
              workflowVars: {
                ...state.workflowVars,
                [node.id]: { error: errorText, value: node.config?.defaultValue ?? '' },
              },
            };
          } else {
            throw lastError;
          }
        }

        if (WORKFLOW_NODE_REGISTRY[node.type]?.declarableOutputs || node.config?.outputs) {
          const runtime = { state, ...state.workflowVars };
          const outputValues = (patch.workflowVars?.[node.id] as Record<string, unknown>) ?? {};
          applyOutputDeclarations(node, outputValues, runtime);
          const { state: _state, ...pool } = runtime;
          patch.workflowVars = {
            ...state.workflowVars,
            ...pool,
            ...(patch.workflowVars ?? {}),
          };
        }
        if (job.workflowRunId && node.type !== 'end') {
          slot.lifecycleEvents.push({
            type: 'workflow_node_run',
            runId: job.workflowRunId,
            nodeId: node.id,
            nodeType: node.type,
            status: 'done',
            output: summarizePatch(patch),
            durationMs: Date.now() - startedAt,
            branch: patch.phase ? String(patch.phase) : undefined,
          });
        }
        return patch;
      } catch (error) {
        if (job.workflowRunId && node.type !== 'end') {
          slot.lifecycleEvents.push({
            type: 'workflow_node_run',
            runId: job.workflowRunId,
            nodeId: node.id,
            nodeType: node.type,
            status: 'error',
            error: error instanceof Error ? error.message : String(error),
            durationMs: Date.now() - startedAt,
          });
        }
        throw error;
      }
    };
  };

  const workflow = job.workflow ?? DEFAULT_AGENT_WORKFLOW;
  const graph = new StateGraph(AgentStateSchema);
  const outgoing = new Map<string, AgentWorkflowEdge[]>();
  for (const edge of workflow.graph.edges) {
    const list = outgoing.get(edge.source) ?? [];
    list.push(edge);
    outgoing.set(edge.source, list);
  }

  for (const node of workflow.graph.nodes) {
    if (node.type === 'end') continue;
    const handler = handlers[node.type];
    if (!handler) throw new Error(`工作流节点类型不支持：${node.type}`);
    graph.addNode(node.id, traceNode(node, handler));
  }
  graph.addEdge(START, workflow.graph.startNodeId as typeof END);

  for (const node of workflow.graph.nodes) {
    if (node.type === 'end') continue;
    const edges = outgoing.get(node.id) ?? [];
    if (edges.length === 0) continue;
    const targets = edges.every((edge) => edge.sourceHandle)
      ? Object.fromEntries(
          edges.map((edge) => [
            edge.sourceHandle as string,
            edge.target === 'end' ? END : edge.target,
          ]),
        )
      : null;
    if (targets) {
      graph.addConditionalEdges(
        node.id as typeof START,
        (state: AgentState) => String(state.phase),
        targets as Record<string, typeof END>,
      );
    } else {
      graph.addEdge(
        node.id as typeof START,
        (edges[0].target === 'end' ? END : edges[0].target) as typeof END,
      );
    }
  }

  return graph.compile();
}

async function run(job: DiscussionWorkerJob, slot: SlotState): Promise<void> {
  const controller = new AbortController();
  controllers.set(job.jobId, controller);

  try {
    const buildStartedAt = Date.now();
    const turns = await buildTurns(job);
    logTiming(job.jobId, 'buildTurns', {
      ms: Date.now() - buildStartedAt,
      files: job.files.length,
      pinned: job.pinnedMaterials?.length ?? 0,
      historyChars: job.history.length,
    });

    const policy = normalizeWorkerPolicy(job.toolPolicy);
    const agentTools = await buildAgentTools(job, policy);
    const tools = toChatToolDefinitions(agentTools);
    const toolByName = new Map(agentTools.map((tool) => [tool.name, tool]));

    const maxRounds = policy.maxRounds;
    const maxToolCalls = policy.maxCalls;
    const repeatNoteAt = policy.repeatNoteAt;
    const repeatStopAt = policy.repeatStopAt;
    const finalizationAttempts = policy.finalizationAttempts;

    turns.splice(1, 0, {
      role: 'system',
      content: [
        '## Execution Bias',
        '- 只做用户要求的一件事；在当前任务范围内复用已有授权。遵守用户指令、技能门槛、安全规则和工具策略。',
        '- 工具可访问不等于用户授权。读取和核查保持只读；不要做未要求的外部、破坏性、不可逆或隐私敏感动作。',
        '- 常规且可逆的细节自行决定；有重大未定选择时询问用户，同时继续做不依赖该选择的部分。',
        '- 对弱查询、空结果或不可信结果，必须换不同查询词或不同来源重试。可变事实必须实时核查。',
        '- 每次工具调用后判断是否新增证据。不要用完全相同的参数重复调用。',
        '- 工具调用预算耗尽时，停止调用工具，基于已有证据给最终回答；明确区分已验证、未验证和无法确认。',
        '- 工具执行失败且未成功重试时，不得宣称完成，必须说明失败和未完成部分。',
        '- 最终判断必须基于证据。长任务中先给简短进度，然后继续执行。',
        '- 工具通过标准 tool_calls 发起，结果会以 tool 消息返回。需要外部资料时调用 web_search；需要看某个结果详情时调用 web_fetch。',
        '- 不要尝试写文件、删除、数据库修改等写操作；这些工具没有开放。',
      ].join('\n'),
    });

    const graph = buildAgentGraph({
      job,
      slot,
      controller,
      tools,
      toolByName,
      policy,
      maxRounds,
      maxToolCalls,
      repeatNoteAt,
      repeatStopAt,
      finalizationAttempts,
    });

    const initialState: AgentState = {
      turns,
      pendingToolCalls: [],
      pendingToolResult: null,
      toolObservationBuffer: [],
      evidenceLedger: [],
      step: 0,
      totalToolCalls: 0,
      repeatCount: 0,
      lastSignature: '',
      lastToolName: '',
      turnIndex: 0,
      turnId: `${job.jobId}:turn:0`,
      modelCallSeq: 0,
      lastModelCallId: '',
      lastInputId: '',
      lastOutputId: '',
      lastStopReason: null,
      continuationRequired: false,
      repetitionStopped: false,
      repeatStopped: false,
      budgetExhausted: false,
      batchTerminated: false,
      finalReason: `工具轮次已达到上限（上限 ${maxRounds} 轮）。`,
      finalAttempt: 0,
      finalText: '',
      workflowVars: {
        env: Object.fromEntries(
          (job.workflow.environment_variables ?? []).map((variable) => [
            variable.name,
            parseWorkflowLiteral(variable.value),
          ]),
        ),
      },
      phase: 'start',
    };

    const finalState = (await graph.invoke(initialState, {
      recursionLimit: maxRounds * 4 + maxToolCalls * 4 + finalizationAttempts * 2 + 20,
    })) as AgentState;
    if (slot.status === 'running') {
      const endNode = job.workflow.graph.nodes.find(
        (node: AgentWorkflowNode) => node.type === 'end',
      );
      let resultText = String(finalState.finalText ?? '').trim();
      if (endNode) {
        const outputs = applyOutputDeclarations(endNode, {}, finalState.workflowVars);
        const first = Object.values(outputs)[0];
        if (first !== undefined) {
          resultText = typeof first === 'string' ? first : JSON.stringify(first);
        }
      }
      slot.resultText = resultText;
      slot.status = 'done';
      maybeRelease(slot);
    }
  } catch (err) {
    if (slot.status === 'done' || slot.status === 'error') return;
    slot.error = err instanceof Error ? err.message : String(err);
    slot.status = 'error';
    maybeRelease(slot);
  } finally {
    controllers.delete(job.jobId);
  }
}

const SENTENCE_SEPARATOR = /[，,。.\n\r]+/u;

function normalizeSentence(text: string): string {
  return text
    .trim()
    .replace(/^[-*•\d.、]+/u, '')
    .replace(/[\p{P}\p{S}]/gu, '')
    .replace(/\s+/gu, '')
    .toLocaleLowerCase();
}

function detectSymbolLoop(tail: string): string | null {
  const compact = tail.replace(/\s+/gu, '');
  if (!compact || compact.length < 12) return null;
  if (/[\p{L}\p{N}]/u.test(compact)) return null;

  for (let length = 1; length <= 6; length += 1) {
    if (compact.length < length * 5) continue;

    const pattern = compact.slice(0, length);
    let repeated = true;
    for (let i = length; i < compact.length; i += length) {
      if (compact.slice(i, i + length) !== pattern) {
        repeated = false;
        break;
      }
    }
    if (repeated) return '思考中出现无意义符号循环';
  }

  if (compact.length >= 30) return '思考中出现无意义符号刷屏';
  return null;
}

function detectRepeatedSentence(tail: string): string | null {
  const counts = new Map<string, number>();

  for (const raw of tail.split(SENTENCE_SEPARATOR)) {
    const sentence = normalizeSentence(raw);
    if (sentence.length < 4) continue;
    counts.set(sentence, (counts.get(sentence) ?? 0) + 1);
  }

  for (const count of counts.values()) {
    if (count > 4) return '思考中同一短句重复超过4次';
  }

  return null;
}

function detectReasoningLoop(tail: string): string | null {
  return detectSymbolLoop(tail) ?? detectRepeatedSentence(tail);
}

function detectAssistantOutputLoop(tail: string): string | null {
  const normalized = normalizeSentence(tail);
  if (normalized.length < 30) return null;

  const counts = new Map<string, number>();
  for (let size = 8; size <= 40; size += 4) {
    for (let index = 0; index + size <= normalized.length; index += size) {
      const chunk = normalized.slice(index, index + size);
      counts.set(chunk, (counts.get(chunk) ?? 0) + 1);
    }
  }
  for (const count of counts.values()) {
    if (count >= 8) return '正文出现明显重复输出';
  }
  return null;
}

function handleText(slot: SlotState, piece: string, controller: AbortController): void {
  if (slot.status !== 'running' || slot.loopDetected) return;
  emitWorkerText(slot, piece);
  slot.textTail = (slot.textTail + piece).slice(-6000);
  const reason = detectAssistantOutputLoop(slot.textTail);
  if (!reason) return;

  slot.loopDetected = true;
  slot.error = `检测到正文异常：${reason}，已停止该成员的模型请求；本轮其他成员继续`;
  slot.status = 'error';
  controller.abort();
  maybeRelease(slot);
}

function handleReasoning(slot: SlotState, piece: string, controller: AbortController): void {
  if (slot.status !== 'running' || slot.loopDetected) return;

  emitOutput(slot, 'reasoning', piece);

  slot.reasoningTail = (slot.reasoningTail + piece).slice(-6000);
  const reason = detectReasoningLoop(slot.reasoningTail);
  if (!reason) return;

  slot.loopDetected = true;
  slot.error = `检测到思考异常：${reason}，已停止该成员的模型请求；本轮其他成员继续`;
  slot.status = 'error';
  controller.abort();
  maybeRelease(slot);
}

function drainToolEvents(slot: SlotState): ToolEvent[] {
  const events = slot.toolEvents;
  slot.toolEvents = [];
  return events;
}

function drainExchangeEvents(slot: SlotState): WorkerExchangeEvent[] {
  const events = slot.exchangeEvents;
  slot.exchangeEvents = [];
  return events;
}

function drainLifecycleEvents(slot: SlotState): WorkerLifecycleEvent[] {
  const events = slot.lifecycleEvents;
  slot.lifecycleEvents = [];
  return events;
}

function generationFor(jobId: string): string {
  const slot = slots.get(jobId);
  return slot?.generation ?? jobId;
}

function handlePoll(jobId: string, cursor: number, expectedGeneration?: string): void {
  const slot = slots.get(jobId);
  if (!slot || (expectedGeneration && expectedGeneration !== slot.generation)) {
    send({
      type: 'poll_result',
      jobId,
      generation: expectedGeneration ?? generationFor(jobId),
      cursor,
      chunks: [],
      status: 'idle',
      text: '',
      error: slot ? '任务代次不匹配' : '任务不存在',
      warning: null,
      toolEvents: [],
      lifecycleEvents: [],
      exchangeEvents: [],
      awaitingTool: false,
    });
    return;
  }

  const warning = slot.warning;
  slot.warning = null;

  send({
    type: 'poll_result',
    jobId,
    generation: slot.generation,
    cursor,
    chunks: slot.buffer.slice(cursor),
    status: slot.status,
    text: slot.resultText,
    error: slot.error,
    warning,
    toolEvents: drainToolEvents(slot),
    lifecycleEvents: drainLifecycleEvents(slot),
    exchangeEvents: drainExchangeEvents(slot),
    awaitingTool: slot.awaitingTool,
  });
}

function handleGrant(
  jobId: string,
  cursor: number,
  expectedGeneration: string | undefined,
  maxChars: number,
  maxMs: number,
  maxChunks: number,
): void {
  const slot = slots.get(jobId);
  if (!slot || (expectedGeneration && expectedGeneration !== slot.generation)) {
    send({
      type: 'leased_end',
      jobId,
      generation: expectedGeneration ?? generationFor(jobId),
      status: 'error',
      text: '',
      error: slot ? '任务代次不匹配' : '任务不存在',
      warning: null,
      toolEvents: [],
      lifecycleEvents: [],
      exchangeEvents: [],
      awaitingTool: slot?.awaitingTool ?? false,
    });
    return;
  }

  if (slot.awaitingTool) {
    slot.leased = true;
    slot.leaseEnded = false;
    endLease(slot, 'yielded', { keepSlot: true });
    return;
  }

  slot.leased = true;
  slot.leaseEnded = false;

  const available = slot.buffer.slice(cursor);
  const started = Date.now();
  let sentChars = 0;
  let sentChunks = 0;

  while (
    sentChunks < available.length &&
    sentChunks < maxChunks &&
    sentChars < maxChars &&
    Date.now() - started < maxMs
  ) {
    const chunk = available[sentChunks];
    send({ type: 'leased_delta', jobId, generation: slot.generation, chunk });
    sentChars += chunk.text.length;
    sentChunks += 1;
  }

  if (slot.status !== 'running') {
    if (sentChunks < available.length) {
      endLease(slot, 'yielded', { keepSlot: true });
    } else {
      maybeRelease(slot);
    }
    return;
  }

  if (sentChunks > 0 || sentChars >= maxChars) {
    endLease(slot, 'yielded', { keepSlot: true });
    return;
  }

  setTimeout(() => {
    if (slot.leased && !slot.leaseEnded && slot.status === 'running') {
      endLease(slot, 'yielded', { keepSlot: true });
    }
  }, maxMs);
}

function handleAbort(jobId: string, expectedGeneration?: string): void {
  const slot = slots.get(jobId);
  if (slot && expectedGeneration && expectedGeneration !== slot.generation) return;

  const controller = controllers.get(jobId);
  if (controller) controller.abort();

  if (slot && slot.status === 'running') {
    slot.error = '已停止';
    slot.status = 'error';
    maybeRelease(slot);
  }
}

process.on('disconnect', () => {
  for (const controller of controllers.values()) controller.abort();
  process.exit(0);
});

process.on('message', (message: unknown) => {
  const input = message as WorkerIncoming;
  if (!input || typeof input.type !== 'string') return;

  if (input.type === 'run' && input.job) {
    const slot: SlotState = {
      processId: String(input.processId ?? 'P000000'),
      jobId: input.job.jobId,
      exchangeId: 0,
      sessionId: input.job.owner?.sessionId ?? '',
      roundNo: input.job.owner?.roundNo ?? 0,
      agentId: input.job.agent.id,
      agentName: input.job.agent.name,
      generation: input.job.owner?.generation ?? input.job.jobId,
      status: 'running',
      buffer: [],
      resultText: '',
      error: null,
      leased: false,
      leaseEnded: false,
      reasoningTail: '',
      textTail: '',
      loopDetected: false,
      warning: null,
      toolEvents: [],
      lifecycleEvents: [],
      exchangeEvents: [],
      awaitingTool: false,
    };
    slots.set(input.job.jobId, slot);
    void run(input.job, slot);
    return;
  }

  if (input.type === 'poll' && input.jobId) {
    handlePoll(input.jobId, Number(input.cursor) || 0, input.generation);
    return;
  }

  if (input.type === 'grant' && input.jobId) {
    handleGrant(
      input.jobId,
      Number(input.cursor) || 0,
      input.generation,
      Number(input.maxChars ?? 600) || 600,
      Number(input.maxMs ?? 80) || 80,
      Number(input.maxChunks ?? 2) || 2,
    );
    return;
  }

  if (input.type === 'abort' && input.jobId) {
    handleAbort(input.jobId, input.generation);
  }
});
