import { agentDirectory, agentHistoryPath, agentManifestPath } from './agent-files.ts';
import { discussionProcessPool } from './process-pool.ts';
import type { DiscussionWorkerJob } from './discussion-worker.ts';
import {
  appendAgentExchangeMessage,
  appendAgentMessageHistory,
  appendMemberStateEvent,
  appendMessage,
  appendSystemNotice,
  agentSettings,
  buildAgentPrompt,
  createRound,
  deleteMessage,
  getDiscussion,
  insertMention,
  listAgentFileRefs,
  listMembers,
  listMessages,
  listPendingMentions,
  parseAgentMentions,
  setMemberStatus,
  setMentionStatus,
  type DiscussionMember,
  type DiscussionMessage,
  type DiscussionMessageActivity,
} from './discussions.ts';

const SKIP_PATTERN = /^[（(]?(本轮)?无补充[）)]?[。.!！]?$/;

export type DiscussionEvent =
  | { type: 'thread_agent_register'; registration: unknown }
  | { type: 'round'; roundNo: number }
  | { type: 'system'; content: string }
  | {
      type: 'agent_start';
      messageId: number;
      agentId: string;
      agentName: string;
    }
  | { type: 'agent_delta'; messageId: number; text: string }
  | { type: 'agent_reasoning'; messageId: number; text: string }
  | { type: 'message_activity'; activity: DiscussionMessageActivity }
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
      source: unknown;
      target?: unknown;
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
      source: unknown;
      target?: unknown;
    }
  | {
      type: 'turn_end';
      turnIndex: number;
      turnId: string;
      stopReason: string;
      continuationRequired: boolean;
    }
  | {
      type: 'agent_done';
      messageId: number;
      content: string;
      mentions: string[];
    }
  | { type: 'agent_skip'; messageId: number }
  | {
      type: 'tool_call';
      id: number;
      roundNo: number;
      agentId: string | null;
      agentName: string;
      toolName: string;
      summary: string;
      result: string;
      ok: boolean;
      status?: string;
      code?: string | null;
      evidence?: unknown[];
      details?: Record<string, unknown>;
      durationMs: number;
    }
  | {
      type: 'agent_error';
      messageId: number;
      content: string;
      status?: 'stopped' | 'error';
    }
  | { type: 'done'; roundNo: number };

function memberNameMap(members: DiscussionMember[]): Map<string, DiscussionMember> {
  return new Map(members.map((member) => [member.agent.name, member]));
}

function formatHistory(messages: DiscussionMessage[], members: DiscussionMember[]): string {
  return messages
    .map((message) => {
      if (message.role === 'user') return `用户：${message.content}`;
      if (message.role === 'system') return `【系统】${message.content}`;
      return `${message.agentName ?? '未知成员'}：${message.content}`;
    })
    .filter((line) => line.trim())
    .join('\n');
}

interface RoundContext {
  sessionId: string;
  roundNo: number;
  members: DiscussionMember[];
  byId: Map<string, DiscussionMember>;
  speakers: DiscussionMember[];
  history: string;
  userMentions: string[];
  pendingByTarget: Map<string, string[]>;
  mutedNames: string[];
}

async function prepareRound(
  sessionId: string,
  userContent: string,
  targetAgentIds: string[],
  emit: (event: DiscussionEvent) => void,
): Promise<RoundContext> {
  const session = await getDiscussion(sessionId);
  if (!session) throw new Error('讨论不存在');

  const members = await listMembers(sessionId);
  if (members.length === 0) throw new Error('讨论还没有成员');

  const byId = new Map(members.map((member) => [member.agent.id, member]));
  const roundNo = session.turnNo + 1;
  await createRound({ sessionId, roundNo, userContent });

  emit({ type: 'round', roundNo });

  const notice = async (content: string) => {
    await appendSystemNotice(sessionId, content);
    emit({ type: 'system', content });
  };

  // 用户点名：本轮优先回复；被静音的点名直接取消
  const userMentions = parseAgentMentions(userContent, members);
  const mutedUserMentions: string[] = [];

  for (const agentId of userMentions) {
    const member = byId.get(agentId);
    if (!member) continue;

    if (member.muted) {
      mutedUserMentions.push(member.agent.name);
      continue;
    }

    await insertMention({
      sessionId,
      turnNo: roundNo,
      fromMessageId: null,
      fromAgentId: null,
      toAgentId: agentId,
      source: 'user',
      priority: 100,
    });
    await appendMemberStateEvent({
      sessionId,
      agentId,
      turnNo: roundNo,
      eventType: 'mentioned_by',
      fromUser: true,
    });
  }

  if (mutedUserMentions.length > 0) {
    await notice(
      `用户点名了「${mutedUserMentions.join('、')}」，但他们已被静音，本轮不会回复。请不要继续要求他们发言。`,
    );
  }

  await appendMessage({
    sessionId,
    turnNo: roundNo,
    agentId: null,
    role: 'user',
    content: userContent,
  });

  // 上一轮成员之间的点名：本轮生效
  const pending = await listPendingMentions(sessionId);
  const pendingByTarget = new Map<string, string[]>();

  for (const mention of pending) {
    const target = byId.get(mention.toAgentId);
    if (!target || target.muted) {
      await setMentionStatus(mention.id, 'canceled');
      continue;
    }

    await setMentionStatus(mention.id, 'delivered');
    const sourceName =
      mention.source === 'user'
        ? '用户'
        : members.find((member) => member.agent.id === mention.fromAgentId)?.agent.name ?? '某成员';
    const list = pendingByTarget.get(mention.toAgentId) ?? [];
    list.push(sourceName);
    pendingByTarget.set(mention.toAgentId, list);

    await appendMemberStateEvent({
      sessionId,
      agentId: mention.toAgentId,
      turnNo: roundNo,
      eventType: 'mentioned_by',
      fromUser: mention.source === 'user',
      fromAgentIds: mention.source === 'agent' && mention.fromAgentId ? [mention.fromAgentId] : [],
    });
  }

  const explicitTargets = Array.from(
    new Set([...targetAgentIds, ...userMentions]),
  ).filter((id) => byId.has(id) && !byId.get(id)?.muted);

  const speakers =
    explicitTargets.length > 0
      ? explicitTargets.map((id) => byId.get(id)!)
      : members.filter((member) => !member.muted);

  const mutedNames = members.filter((member) => member.muted).map((member) => member.agent.name);

  if (speakers.length === 0) {
    await notice('本轮没有可发言的成员。请添加成员或解除静音。');
  }

  for (const member of members) {
    await setMemberStatus(
      sessionId,
      member.agent.id,
      roundNo,
      speakers.some((speaker) => speaker.agent.id === member.agent.id) ? 'queued' : 'idle',
    );
  }

  const allMessages = await listMessages(sessionId);
  const history = formatHistory(allMessages, members);

  return {
    sessionId,
    roundNo,
    members,
    byId,
    speakers,
    history,
    userMentions,
    pendingByTarget,
    mutedNames,
  };
}

function agentResourcePaths(agentId: string) {
  return {
    agentDir: agentDirectory(agentId),
    manifestPath: agentManifestPath(agentId),
  };
}

async function buildWorkerJob(
  context: RoundContext,
  member: DiscussionMember,
  userContent: string,
): Promise<Omit<DiscussionWorkerJob, 'jobId'>> {
  const files = await listAgentFileRefs(member.agent.id);
  const settings = agentSettings(member.agent);

  // 稳定前缀：主进程分配的本次任务角色。
  const taskRole = [
    '## 本次任务角色（由主进程分配）',
    `你是「${member.agent.name}」，正在一个多人剧情讨论群里。`,
    '你是总导演之外的成员。用户是总导演，用户的话优先于任何其他成员。',
    '本轮只发言一次；没有新意见就只输出：本轮无补充。',
    '如果要让某位成员下一轮回应，请在正文里写 @他的名字。',
    '@点名只在下一轮生效，不会让对方本轮立刻回复。',
    '不要点名已经静音的成员；他们不会回复，也不要在下一轮继续要求他们回复。',
  ];

  const instruction = [...taskRole, '', buildAgentPrompt(member.agent)];

  // 动态运行上下文：每轮都可能变化，放在稳定 system 前缀之后。
  const runtimeContext: string[] = [
    context.mutedNames.length > 0
      ? `当前已静音成员：${context.mutedNames.join('、')}。请忽略他们的发言要求。`
      : '当前没有静音成员。',
  ];

  const requestedBudget = member.agent.contextBudget;
  const effectiveBudget = settings.contextBudget;
  if (effectiveBudget < requestedBudget) {
    runtimeContext.push(
      `上下文预算已从 ${requestedBudget} 按模型上限夹紧到 ${effectiveBudget}` +
        `（来源：${settings.modelContextSource ?? 'manual'}）。`,
    );
  }

  if (context.userMentions.includes(member.agent.id)) {
    runtimeContext.push('用户在本轮直接点名了你：请优先回答用户的问题。');
  }

  const fromPrevious = context.pendingByTarget.get(member.agent.id);
  if (fromPrevious && fromPrevious.length > 0) {
    runtimeContext.push(
      `上一轮 ${fromPrevious.join('、')} 点名了你：请在回应其他成员之前，先回应这些点名；但用户点名仍然优先。`,
    );
  }

  return {
    owner: {
      sessionId: context.sessionId,
      roundNo: context.roundNo,
      agentId: member.agent.id,
      generation: `${context.sessionId}:${context.roundNo}:${member.agent.id}`,
    },
    settings,
    agent: {
      id: member.agent.id,
      name: member.agent.name,
      description: member.agent.description,
    },
    instruction,
    runtimeContext,
    files: files.map((file) => ({ id: file.id, name: file.name, chars: file.chars })),
    pinnedMaterials: member.agent.pinnedMaterials.map((item) => ({
      id: item.id,
      name: item.name,
      fileId: item.fileId,
      chars: item.chars,
      sourceType: item.sourceType,
      edition: item.edition,
      chapterSelection: item.chapterSelection,
    })),
    resources: agentResourcePaths(member.agent.id),
    history: context.history,
    historySnapshotPath: agentHistoryPath(member.agent.id, context.sessionId),
    question: userContent,
    disableThinking: !member.agent.thinking,
    search: {
      enabled: member.agent.searchEnabled,
      provider: member.agent.searchProvider,
      endpoint: member.agent.searchEndpoint,
      apiKey: member.agent.searchApiKey,
      maxResults: member.agent.searchMaxResults,
    },
    toolPolicy: member.agent.toolPolicy,
  };
}

const sessionLocks = new Map<string, Promise<void>>();

async function withSessionLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
  const previous = sessionLocks.get(sessionId) ?? Promise.resolve();
  let unlock: () => void = () => {};
  const current = new Promise<void>((resolve) => {
    unlock = resolve;
  });
  sessionLocks.set(sessionId, current);

  await previous;
  try {
    return await fn();
  } finally {
    unlock();
    if (sessionLocks.get(sessionId) === current) {
      sessionLocks.delete(sessionId);
    }
  }
}

export async function stopDiscussionAgent(
  sessionId: string,
  agentId: string,
): Promise<boolean> {
  const session = await getDiscussion(sessionId);
  if (!session || session.turnNo <= 0) return false;

  const jobId = `${sessionId}:${session.turnNo}:${agentId}`;
  return discussionProcessPool.abortJob(jobId);
}

/** 非流式入口，保留给脚本或其他调用 */
export async function runDiscussionRound(
  sessionId: string,
  userContent: string,
  targetAgentIds: string[] = [],
): Promise<void> {
  await runDiscussionRoundStream(sessionId, userContent, targetAgentIds, () => {});
}

/** 流式入口：同一 session 的轮次严格串行 */
export async function runDiscussionRoundStream(
  sessionId: string,
  userContent: string,
  targetAgentIds: string[],
  emit: (event: DiscussionEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  await withSessionLock(sessionId, () =>
    runDiscussionRoundStreamLocked(sessionId, userContent, targetAgentIds, emit, signal),
  );
}

async function runDiscussionRoundStreamLocked(
  sessionId: string,
  userContent: string,
  targetAgentIds: string[],
  emit: (event: DiscussionEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const context = await prepareRound(sessionId, userContent, targetAgentIds, emit);
  if (context.speakers.length === 0) return;

  // 每个 exchange 在 discussion_rounds 中一行；主进程流式事件使用本地虚拟消息 id 聚合展示
  const jobs: {
    id: string;
    ordinal: number;
    payload: Awaited<ReturnType<typeof buildWorkerJob>>;
  }[] = [];

  const memberByJob = new Map<string, DiscussionMember>();
  const messageByJob = new Map<string, number>();
  const exchangeRowIdsByJob = new Map<string, number[]>();
  const reasoningByJob = new Map<string, string>();
  const activitySeqByJob = new Map<string, number>();
  const pendingTextByJob = new Map<string, string>();
  const activityToolCallIdsByJob = new Map<string, Set<string>>();
  let localToolCallId = -1;
  let localMessageId = -1_000_000;
  let localActivityId = -2_000_000;
  const startingByJob = new Map<string, Promise<number | undefined>>();

  function makeActivity(input: {
    messageId: number;
    seq: number;
    kind: 'text' | 'tool';
    text?: string;
    agentId?: string | null;
    toolCallId?: string | null;
  }): DiscussionMessageActivity {
    return {
      id: localActivityId--,
      sessionId,
      turnNo: context.roundNo,
      messageId: input.messageId,
      seq: input.seq,
      kind: input.kind,
      text: input.text ?? '',
      agentId: input.agentId ?? null,
      toolCallId: input.toolCallId ?? null,
      toolCallDbId: null,
      createdAt: new Date().toISOString(),
    };
  }

  async function appendTextActivity(jobId: string, text: string): Promise<void> {
    const clean = text.trim();
    if (!clean) return;
    const messageId = messageByJob.get(jobId);
    if (messageId === undefined) return;

    const seq = (activitySeqByJob.get(jobId) ?? 0) + 1;
    activitySeqByJob.set(jobId, seq);
    emit({
      type: 'message_activity',
      activity: makeActivity({
        messageId,
        seq,
        kind: 'text',
        text: clean,
      }),
    });
  }

  async function flushPendingText(jobId: string): Promise<void> {
    const text = pendingTextByJob.get(jobId) ?? '';
    if (!text.trim()) return;
    pendingTextByJob.set(jobId, '');
    await appendTextActivity(jobId, text);
  }

  async function ensureStarted(jobId: string): Promise<number | undefined> {
    const existing = messageByJob.get(jobId);
    if (existing !== undefined) return existing;

    const pending = startingByJob.get(jobId);
    if (pending) return pending;

    const task = (async () => {
      const member = memberByJob.get(jobId);
      if (!member) return undefined;

      const messageId = localMessageId--;
      messageByJob.set(jobId, messageId);
      emit({
        type: 'agent_start',
        messageId,
        agentId: member.agent.id,
        agentName: member.agent.name,
      });
      await setMemberStatus(sessionId, member.agent.id, context.roundNo, 'running');

      return messageId;
    })();

    startingByJob.set(jobId, task);
    try {
      return await task;
    } finally {
      startingByJob.delete(jobId);
    }
  }

  for (const [ordinal, member] of context.speakers.entries()) {
    const jobId = `${sessionId}:${context.roundNo}:${member.agent.id}`;
    memberByJob.set(jobId, member);

    jobs.push({
      id: jobId,
      ordinal,
      payload: await buildWorkerJob(context, member, userContent),
    });
  }

  async function finalizeDone(jobId: string, generated: string): Promise<void> {
    const member = memberByJob.get(jobId);
    if (!member) return;

    const content = generated.trim();
    const existingMessageId = messageByJob.get(jobId);
    const exchangeRows = exchangeRowIdsByJob.get(jobId) ?? [];

    if (!content || SKIP_PATTERN.test(content)) {
      for (const rowId of exchangeRows) {
        await deleteMessage(rowId);
      }
      exchangeRowIdsByJob.delete(jobId);
      if (existingMessageId !== undefined) {
        emit({ type: 'agent_skip', messageId: existingMessageId });
      }
      return;
    }

    const messageId = await ensureStarted(jobId);
    if (messageId === undefined) return;

    const mentions = parseAgentMentions(content, context.members).filter(
      (id) => id !== member.agent.id,
    );

    await flushPendingText(jobId);

    const anchorRowId = exchangeRows.length > 0 ? exchangeRows[exchangeRows.length - 1] : null;
    await appendAgentMessageHistory({
      sessionId,
      turnNo: context.roundNo,
      agentId: member.agent.id,
      messageId: anchorRowId ?? messageId,
      content,
      status: 'done',
      createdAt: new Date().toISOString(),
      agentName: member.agent.name,
    });
    emit({ type: 'agent_done', messageId, content, mentions });
    await setMemberStatus(sessionId, member.agent.id, context.roundNo, 'done');

    if (mentions.length > 0) {
      await appendMemberStateEvent({
        sessionId,
        agentId: member.agent.id,
        turnNo: context.roundNo,
        eventType: 'mentions',
        toAgentIds: mentions,
      });
      for (const targetId of mentions) {
        await appendMemberStateEvent({
          sessionId,
          agentId: targetId,
          turnNo: context.roundNo,
          eventType: 'mentioned_by',
          fromAgentIds: [member.agent.id],
        });
      }
    }

    for (const targetId of mentions) {
      if (!context.byId.has(targetId)) continue;

      await insertMention({
        sessionId,
        turnNo: context.roundNo,
        fromMessageId: anchorRowId,
        fromAgentId: member.agent.id,
        toAgentId: targetId,
        source: 'agent',
        priority: 1,
      });
    }
  }

  async function finalizeError(jobId: string, errorText: string): Promise<void> {
    const member = memberByJob.get(jobId);
    const messageId = messageByJob.get(jobId);
    const exchangeRows = exchangeRowIdsByJob.get(jobId) ?? [];
    const aborted = signal?.aborted || errorText === '已停止' || errorText === '已中止';
    const anomaly = errorText.includes('检测到思考异常');

    if (member) {
      await setMemberStatus(
        sessionId,
        member.agent.id,
        context.roundNo,
        aborted ? 'stopped' : 'error',
      );
    }

    if (messageId !== undefined) {
      const content = aborted ? '已停止' : anomaly ? errorText : `调用失败：${errorText}`;
      emit({
        type: 'agent_error',
        messageId,
        content,
        status: aborted ? 'stopped' : 'error',
      });

      if (member) {
        const notice = aborted
          ? `成员「${member.agent.name}」上一轮已停止；已执行的工具可能部分生效，` +
            '后续讨论不要假设它已经完成全部动作。'
          : anomaly
            ? `成员「${member.agent.name}」${errorText}。`
            : `成员「${member.agent.name}」本轮调用失败：${errorText}`;
        await appendSystemNotice(sessionId, notice);
        emit({ type: 'system', content: notice });
      }
      return;
    }

    if (member) {
      const notice = aborted
        ? `成员「${member.agent.name}」本轮已停止。`
        : anomaly
          ? `成员「${member.agent.name}」${errorText}。`
          : `成员「${member.agent.name}」本轮调用失败：${errorText}`;
      await appendSystemNotice(sessionId, notice);
      emit({ type: 'system', content: notice });
    }
  }

  const threadAgents = new Map<string, unknown>();

  await discussionProcessPool.runBatch(
    jobs,
    {
      onStart: async (job) => {
        await ensureStarted(job.id);
      },
      onDelta: async (jobId, text) => {
        const messageId = await ensureStarted(jobId);
        if (messageId !== undefined) {
          pendingTextByJob.set(jobId, `${pendingTextByJob.get(jobId) ?? ''}${text}`.slice(-50000));
          emit({ type: 'agent_delta', messageId, text });
        }
      },
      onReasoning: async (jobId, text) => {
        const messageId = await ensureStarted(jobId);
        if (messageId !== undefined) {
          const reasoning = `${reasoningByJob.get(jobId) ?? ''}${text}`.slice(0, 50000);
          reasoningByJob.set(jobId, reasoning);
          emit({ type: 'agent_reasoning', messageId, text });
        }
      },
      onWarning: async (jobId, warning) => {
        const member = memberByJob.get(jobId);
        const content = member
          ? `成员「${member.agent.name}」${warning}`
          : warning;

        await appendSystemNotice(sessionId, content);
        emit({ type: 'system', content });
      },
      onExchangeEvents: async (jobId, events) => {
        const member = memberByJob.get(jobId);
        if (!member) return;
        await ensureStarted(jobId);
        const rows = exchangeRowIdsByJob.get(jobId) ?? [];
        exchangeRowIdsByJob.set(jobId, rows);
        for (const event of events) {
          const rowId = await appendAgentExchangeMessage({
            sessionId,
            turnNo: context.roundNo,
            agentId: member.agent.id,
            exchangeId: event.exchangeId,
            createdAt: event.startedAt,
          });
          rows.push(rowId);
        }
      },
      onLifecycleEvents: async (jobId, events) => {
        for (const event of events) {
          if (event.type === 'thread_agent_register') {
            const registration = event.registration as {
              processId?: string;
              threadId?: string;
              agentId?: string;
            };
            if (registration?.processId && registration.threadId) {
              threadAgents.set(
                `${registration.processId}:${registration.threadId}:${registration.agentId ?? ''}`,
                registration,
              );
            }
            emit({
              type: 'thread_agent_register',
              registration: event.registration,
            });
            continue;
          }
          if (event.type === 'turn_start') {
            emit({ type: 'turn_start', turnIndex: event.turnIndex, turnId: event.turnId });
            continue;
          }
          if (event.type === 'model_input') {
            emit({
              type: 'model_input',
              callId: event.callId,
              inputId: event.inputId,
              turnId: event.turnId,
              phase: event.phase,
              messageCount: event.messageCount,
              messageId: event.messageId,
              messageSeq: event.messageSeq,
              direction: event.direction,
              processId: event.processId,
              generation: event.generation,
              kind: event.kind,
              source: event.source,
              target: event.target,
            });
            continue;
          }
          if (event.type === 'model_output') {
            emit({
              type: 'model_output',
              callId: event.callId,
              outputId: event.outputId,
              turnId: event.turnId,
              phase: event.phase,
              stopReason: event.stopReason,
              chars: event.chars,
              toolCalls: event.toolCalls,
              seq: event.seq,
              messageId: event.messageId,
              messageSeq: event.messageSeq,
              direction: event.direction,
              processId: event.processId,
              generation: event.generation,
              kind: event.kind,
              source: event.source,
              target: event.target,
            });
            continue;
          }
          if (event.type === 'turn_end') {
            emit({
              type: 'turn_end',
              turnIndex: event.turnIndex,
              turnId: event.turnId,
              stopReason: event.stopReason,
              continuationRequired: event.continuationRequired,
            });
            continue;
          }
        }
      },
      onToolEvents: async (jobId, events) => {
        const member = memberByJob.get(jobId);
        const name = member?.agent.name ?? '某成员';
        await ensureStarted(jobId);
        await flushPendingText(jobId);

        const seen = activityToolCallIdsByJob.get(jobId) ?? new Set<string>();
        activityToolCallIdsByJob.set(jobId, seen);

        for (const event of events) {
          const toolCallId = String(event.toolCallId ?? `local:${localToolCallId}`);
          const phase = String(event.phase ?? 'end');
          const details = {
            ...(event.details ?? {}),
            ...(event.toolCallId ? { toolCallId: event.toolCallId } : {}),
            ...(event.phase ? { phase: event.phase } : {}),
            ...(event.source ? { source: event.source } : {}),
          };
          const record = {
            id: localToolCallId--,
            sessionId,
            roundNo: context.roundNo,
            agentId: member?.agent.id ?? null,
            agentName: name,
            toolName: event.name,
            summary: event.summary,
            result: event.result,
            ok: event.ok,
            status: String(event.status ?? 'ok'),
            code: event.code ?? null,
            evidence: Array.isArray(event.evidence) ? event.evidence : [],
            details,
            durationMs: event.durationMs,
            createdAt: new Date().toISOString(),
          };

          if (phase === 'end' && !seen.has(toolCallId)) {
            seen.add(toolCallId);
            const messageId = messageByJob.get(jobId);
            if (messageId !== undefined) {
              const seq = (activitySeqByJob.get(jobId) ?? 0) + 1;
              activitySeqByJob.set(jobId, seq);
              emit({
                type: 'message_activity',
                activity: makeActivity({
                  messageId,
                  seq,
                  kind: 'tool',
                  agentId: record.agentId,
                  toolCallId,
                }),
              });
            }
          }

          emit({
            type: 'tool_call',
            id: record.id,
            roundNo: record.roundNo,
            agentId: record.agentId,
            agentName: record.agentName,
            toolName: record.toolName,
            summary: record.summary,
            result: record.result,
            ok: record.ok,
            status: record.status,
            code: record.code,
            evidence: record.evidence,
            details: record.details,
            durationMs: record.durationMs,
          });
        }
      },
      onDone: finalizeDone,
      onError: finalizeError,
    },
    signal,
  );

  const ending = `第 ${context.roundNo} 轮结束。默认不会自动进入下一轮；请由用户决定是否继续。`;
  await appendSystemNotice(sessionId, ending);
  emit({ type: 'system', content: ending });
  emit({ type: 'done', roundNo: context.roundNo });
}
