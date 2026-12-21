'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  addMemberAction,
  removeMemberAction,
  toggleMuteAction,
} from '@/server/discussion-actions';
import type {
  DiscussionAgent,
  DiscussionAgentFile,
  DiscussionMember,
  DiscussionMessage,
  DiscussionMessageActivity,
  DiscussionToolCall,
} from '@/server/discussions';

const AVATAR_COLORS = [
  'bg-sky-600',
  'bg-violet-600',
  'bg-emerald-600',
  'bg-amber-600',
  'bg-rose-600',
  'bg-cyan-600',
  'bg-indigo-600',
  'bg-teal-600',
  'bg-fuchsia-600',
];

function avatarColor(index: number): string {
  return AVATAR_COLORS[index % AVATAR_COLORS.length];
}

function prepareMarkdown(content: string): string {
  return content.replace(/(@[^\s，。！？、；;：:()[\]{}<>`]+)/g, '[$1](#mention)');
}

function MarkdownContent({ content }: { content: string }) {
  return (
    <div className="text-sm leading-7 text-zinc-800 dark:text-zinc-100">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          p: ({ children }) => (
            <p className="mb-2 whitespace-pre-wrap last:mb-0">{children}</p>
          ),
          strong: ({ children }) => (
            <strong className="font-semibold text-zinc-900 dark:text-zinc-50">{children}</strong>
          ),
          em: ({ children }) => <em className="italic">{children}</em>,
          a: ({ href, children }) =>
            href === '#mention' ? (
              <span className="font-medium text-sky-600 dark:text-sky-400">{children}</span>
            ) : (
              <a
                href={href}
                target="_blank"
                rel="noreferrer noopener"
                className="text-sky-600 underline underline-offset-2 dark:text-sky-400"
              >
                {children}
              </a>
            ),
          h1: ({ children }) => (
            <h1 className="mb-2 mt-3 text-base font-semibold first:mt-0">{children}</h1>
          ),
          h2: ({ children }) => (
            <h2 className="mb-2 mt-3 text-base font-semibold first:mt-0">{children}</h2>
          ),
          h3: ({ children }) => (
            <h3 className="mb-2 mt-3 text-sm font-semibold first:mt-0">{children}</h3>
          ),
          h4: ({ children }) => (
            <h4 className="mb-1 mt-2 text-sm font-semibold first:mt-0">{children}</h4>
          ),
          h5: ({ children }) => (
            <h5 className="mb-1 mt-2 text-sm font-semibold first:mt-0">{children}</h5>
          ),
          h6: ({ children }) => (
            <h6 className="mb-1 mt-2 text-sm font-semibold first:mt-0">{children}</h6>
          ),
          ul: ({ children }) => (
            <ul className="mb-2 list-disc space-y-1 pl-5 last:mb-0">{children}</ul>
          ),
          ol: ({ children }) => (
            <ol className="mb-2 list-decimal space-y-1 pl-5 last:mb-0">{children}</ol>
          ),
          li: ({ children }) => <li className="leading-7">{children}</li>,
          blockquote: ({ children }) => (
            <blockquote className="my-2 border-l-2 border-zinc-300 pl-3 text-zinc-500 dark:border-zinc-700 dark:text-zinc-400">
              {children}
            </blockquote>
          ),
          hr: () => <hr className="my-3 border-zinc-200 dark:border-zinc-800" />,
          pre: ({ children }) => (
            <pre className="my-2 overflow-x-auto rounded-lg border border-zinc-200 bg-zinc-950 p-3 text-xs leading-5 text-zinc-100 dark:border-zinc-800">
              {children}
            </pre>
          ),
          code: ({ className, children }) => {
            const text = String(children ?? '');
            const isBlock = Boolean(className) || text.includes('\n');
            if (isBlock) {
              return (
                <code className={className ?? 'font-mono'}>{children}</code>
              );
            }
            return (
              <code className="rounded bg-zinc-100 px-1 py-0.5 font-mono text-[0.9em] text-zinc-700 dark:bg-zinc-800 dark:text-zinc-200">
                {children}
              </code>
            );
          },
          table: ({ children }) => (
            <div className="my-2 overflow-x-auto rounded-lg border border-zinc-200 dark:border-zinc-800">
              <table className="w-full border-collapse text-xs">{children}</table>
            </div>
          ),
          th: ({ children }) => (
            <th className="border-b border-zinc-200 bg-zinc-50 px-2 py-1 text-left font-medium dark:border-zinc-800 dark:bg-zinc-900">
              {children}
            </th>
          ),
          td: ({ children }) => (
            <td className="border-b border-zinc-100 px-2 py-1 align-top dark:border-zinc-900">
              {children}
            </td>
          ),
          img: ({ src, alt }) => (
            <img
              src={typeof src === 'string' ? src : undefined}
              alt={alt ?? ''}
              className="my-2 max-h-80 max-w-full rounded-lg border border-zinc-200 dark:border-zinc-800"
            />
          ),
        }}
      >
        {prepareMarkdown(content)}
      </ReactMarkdown>
    </div>
  );
}

function ThinkingDetails({ text, streaming }: { text: string; streaming: boolean }) {
  const [open, setOpen] = useState(streaming);

  return (
    <details
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
      className="mb-1 rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs dark:border-zinc-800 dark:bg-zinc-950"
    >
      <summary className="cursor-pointer text-zinc-500 dark:text-zinc-400">
        {streaming ? '思考中…' : '查看思考过程'}（{text.length} 字）
      </summary>
      <div className="mt-2 max-h-56 overflow-y-auto whitespace-pre-wrap leading-6 text-zinc-500 dark:text-zinc-400">
        {text}
      </div>
    </details>
  );
}

type ToolContextBlock = DiscussionToolCall & {
  toolCallId: string;
  phases: string[];
};

function ToolContextDetails({ call, active }: { call: ToolContextBlock; active: boolean }) {
  const [open, setOpen] = useState(active);

  useEffect(() => {
    setOpen(active);
  }, [active]);

  const detail = call.details ?? {};
  const toolId = String(detail.toolId ?? call.toolName);
  const capability = String(detail.capability ?? '');
  const processId = String(detail.processId ?? '');
  const threadId = String(detail.threadId ?? '');
  const statusLabel = active
    ? call.status === 'ok'
      ? '执行中'
      : call.status
    : call.status;

  return (
    <details
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
      className="mb-2 rounded-lg border border-zinc-200 bg-zinc-50/70 px-3 py-1.5 text-[11px] dark:border-zinc-800 dark:bg-zinc-950/50"
    >
      <summary className="cursor-pointer text-zinc-500 dark:text-zinc-400">
        <span className="font-mono text-sky-700 dark:text-sky-400">{call.toolName}</span>
        <span className="ml-2">{statusLabel}</span>
        <span className="ml-2 font-mono text-[10px] text-zinc-400 dark:text-zinc-500">
          {call.toolCallId}
        </span>
        {call.summary && <span className="ml-2 text-zinc-400 dark:text-zinc-500">· {call.summary}</span>}
      </summary>

      <div className="mt-2 border-t border-zinc-200 pt-2 dark:border-zinc-800">
        {call.result && (
          <div
            className="line-clamp-4 whitespace-pre-wrap leading-5 text-zinc-500 dark:text-zinc-400"
            title={call.result}
          >
            {call.result}
          </div>
        )}
        {(toolId || capability || processId || threadId) && (
          <div className="mt-2 flex flex-wrap gap-1 text-[10px] text-zinc-400 dark:text-zinc-500">
            {toolId && <span className="rounded bg-white/70 px-1 py-0.5 dark:bg-zinc-900">{toolId}</span>}
            {capability && <span className="rounded bg-white/70 px-1 py-0.5 dark:bg-zinc-900">{capability}</span>}
            {processId && <span className="rounded bg-white/70 px-1 py-0.5 dark:bg-zinc-900">{processId}</span>}
            {threadId && <span className="rounded bg-white/70 px-1 py-0.5 dark:bg-zinc-900">{threadId}</span>}
          </div>
        )}
        {call.evidence.length > 0 && (
          <div className="mt-2 text-[10px] text-zinc-500 dark:text-zinc-400">
            证据 {call.evidence.length} 条
          </div>
        )}
      </div>
    </details>
  );
}

function toolCallKey(call: DiscussionToolCall): string {
  const details = call.details ?? {};
  return String(details.toolCallId ?? details.toolCallNo ?? `db:${call.id}`);
}

function coalesceToolCalls(calls: DiscussionToolCall[]): ToolContextBlock[] {
  const blocks = new Map<string, ToolContextBlock>();

  for (const call of [...calls].sort((a, b) => a.id - b.id)) {
    const key = toolCallKey(call);
    const phase = String(call.details?.phase ?? 'end');
    const existing = blocks.get(key);

    if (!existing) {
      blocks.set(key, {
        ...call,
        toolCallId: key,
        phases: [phase],
      });
      continue;
    }

    if (!existing.phases.includes(phase)) existing.phases.push(phase);
    if (existing.id > call.id) existing.id = call.id;

    if (phase === 'end' || call.result || call.summary) {
      existing.result = call.result || existing.result;
      existing.summary = call.summary || existing.summary;
      existing.ok = call.ok;
      existing.status = call.status;
      existing.code = call.code;
      existing.details = call.details;
      existing.durationMs = call.durationMs || existing.durationMs;
      if (call.evidence.length > 0) existing.evidence = call.evidence;
    }
  }

  return [...blocks.values()].sort((a, b) => {
    const aTime = Date.parse(a.createdAt);
    const bTime = Date.parse(b.createdAt);
    return aTime - bTime || a.id - b.id;
  });
}

export function DiscussionPanel({
  sessionId,
  members,
  messages,
  toolCalls,
  messageActivities,
  initialHasMore,
  initialOldestCursorId,
  filesByAgent,
  allAgents,
}: {
  sessionId: string;
  members: DiscussionMember[];
  messages: DiscussionMessage[];
  toolCalls: DiscussionToolCall[];
  messageActivities: DiscussionMessageActivity[];
  initialHasMore: boolean;
  initialOldestCursorId?: number;
  filesByAgent: Record<string, DiscussionAgentFile[]>;
  allAgents: DiscussionAgent[];
}) {
  const [content, setContent] = useState('');
  const [targets, setTargets] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [uploadingFor, setUploadingFor] = useState<string | null>(null);
  const [stoppingAgents, setStoppingAgents] = useState<string[]>([]);
  const [localMessages, setLocalMessages] = useState<DiscussionMessage[]>(messages);
  const [localToolCalls, setLocalToolCalls] = useState<DiscussionToolCall[]>(toolCalls);
  const [localActivities, setLocalActivities] = useState<DiscussionMessageActivity[]>(messageActivities);
  const [hasMore, setHasMore] = useState(initialHasMore);
  const [loadingMore, setLoadingMore] = useState(false);
  const [showMobileMembers, setShowMobileMembers] = useState(false);
  const [showMobileTools, setShowMobileTools] = useState(false);
  const [awayFromBottom, setAwayFromBottom] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const sendingRef = useRef(false);
  const localIdRef = useRef(-1);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const followRef = useRef(true);
  const oldestCursorRef = useRef<number | undefined>(initialOldestCursorId);
  const router = useRouter();

  function mergeMessages(
    older: DiscussionMessage[],
    newer: DiscussionMessage[],
  ): DiscussionMessage[] {
    const persisted = new Map<number, DiscussionMessage>();
    const local = new Map<number, DiscussionMessage>();
    for (const message of [...older, ...newer]) {
      if (message.id > 0) persisted.set(message.id, message);
      else if (message.status === 'streaming') local.set(message.id, message);
    }
    return [
      ...[...persisted.values()].sort(
        (a, b) => (a.cursorId ?? a.id) - (b.cursorId ?? b.id),
      ),
      ...[...local.values()].sort((a, b) => a.id - b.id),
    ];
  }

  function mergeActivities(
    older: DiscussionMessageActivity[],
    newer: DiscussionMessageActivity[],
  ): DiscussionMessageActivity[] {
    const merged = new Map<string, DiscussionMessageActivity>();
    for (const activity of [...older, ...newer]) {
      merged.set(`${activity.messageId}:${activity.seq}`, activity);
    }
    return [...merged.values()].sort(
      (a, b) => a.messageId - b.messageId || a.seq - b.seq,
    );
  }

  function mergeToolCalls(
    older: DiscussionToolCall[],
    newer: DiscussionToolCall[],
  ): DiscussionToolCall[] {
    const seen = new Set<string>();
    return [...older, ...newer]
      .filter((call) => {
        const key = `${toolCallKey(call)}:${call.id}:${String(call.details?.phase ?? 'end')}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .sort((a, b) => a.id - b.id);
  }

  useEffect(() => {
    setLocalMessages((current) => mergeMessages(current, messages));
  }, [messages]);

  useEffect(() => {
    setLocalToolCalls((current) => mergeToolCalls(current, toolCalls));
  }, [toolCalls]);

  useEffect(() => {
    setLocalActivities((current) => mergeActivities(current, messageActivities));
  }, [messageActivities]);

  const toolContextBlocks = useMemo(() => coalesceToolCalls(localToolCalls), [localToolCalls]);
  const toolBlocksByMessage = useMemo(() => {
    const map = new Map<number, ToolContextBlock[]>();
    const agentMessages = [...localMessages]
      .filter((message) => message.role === 'agent')
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));

    for (const block of toolContextBlocks) {
      const blockTime = Date.parse(block.createdAt) || 0;
      const candidates = agentMessages.filter(
        (message) =>
          message.agentId === block.agentId &&
          (Date.parse(message.createdAt) || 0) <= blockTime,
      );
      const target = candidates.at(-1) ?? agentMessages.at(-1);
      if (!target) continue;
      const list = map.get(target.id) ?? [];
      list.push(block);
      map.set(target.id, list);
    }

    return map;
  }, [localMessages, toolContextBlocks]);

  const activitiesByMessage = useMemo(() => {
    const map = new Map<number, DiscussionMessageActivity[]>();
    for (const activity of [...localActivities].sort((a, b) => a.seq - b.seq || a.id - b.id)) {
      const list = map.get(activity.messageId) ?? [];
      list.push(activity);
      map.set(activity.messageId, list);
    }
    return map;
  }, [localActivities]);

  const toolBlockByActivity = useMemo(() => {
    const map = new Map<string, ToolContextBlock>();
    for (const block of toolContextBlocks) {
      map.set(block.toolCallId, block);
      map.set(`db:${block.id}`, block);
    }
    return map;
  }, [toolContextBlocks]);

  useEffect(() => {
    if (!followRef.current) return;
    bottomRef.current?.scrollIntoView({ block: 'end' });
  }, [localMessages]);

  function isNearBottom(element: HTMLDivElement): boolean {
    return element.scrollHeight - element.scrollTop - element.clientHeight < 80;
  }

  function handleScroll() {
    const element = scrollRef.current;
    if (!element) return;

    const nearBottom = isNearBottom(element);
    if (followRef.current !== nearBottom) {
      followRef.current = nearBottom;
      setAwayFromBottom(!nearBottom);
    }
  }

  function scrollToBottom() {
    followRef.current = true;
    setAwayFromBottom(false);
    bottomRef.current?.scrollIntoView({ block: 'end' });
  }

  async function loadOlder() {
    if (loadingMore || !hasMore || busy) return;
    const firstPersisted = localMessages.find((message) => message.id > 0);
    const cursor =
      firstPersisted?.cursorId ?? firstPersisted?.id ?? oldestCursorRef.current;
    if (!cursor) return;

    setLoadingMore(true);
    followRef.current = false;
    const box = scrollRef.current;
    const previousHeight = box?.scrollHeight ?? 0;
    const previousTop = box?.scrollTop ?? 0;

    try {
      const res = await fetch(
        `/api/discussions/${encodeURIComponent(sessionId)}/messages?before=${cursor}&limit=30`,
      );
      if (!res.ok) return;
      const data = (await res.json()) as {
        messages: DiscussionMessage[];
        messageActivities: DiscussionMessageActivity[];
        toolCalls: DiscussionToolCall[];
        hasMore: boolean;
        oldestCursorId: number | null;
      };

      setLocalMessages((current) => mergeMessages(data.messages, current));
      setLocalActivities((current) => mergeActivities(data.messageActivities, current));
      setLocalToolCalls((current) => mergeToolCalls(current, data.toolCalls));
      setHasMore(data.hasMore);
      if (data.oldestCursorId !== null) {
        oldestCursorRef.current = Math.min(
          oldestCursorRef.current ?? data.oldestCursorId,
          data.oldestCursorId,
        );
      }

      requestAnimationFrame(() => {
        if (!box) return;
        box.scrollTop = box.scrollHeight - previousHeight + previousTop;
      });
    } finally {
      setLoadingMore(false);
    }
  }

  function toggleTarget(id: string) {
    setTargets((list) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]));
  }

  function patchMessage(id: number, patch: Partial<DiscussionMessage>) {
    setLocalMessages((list) =>
      list.map((item) => (item.id === id ? { ...item, ...patch } : item)),
    );
  }

  function addLocalMessage(message: DiscussionMessage) {
    setLocalMessages((list) => [...list, message]);
  }

  function nextLocalId(): number {
    localIdRef.current -= 1;
    return localIdRef.current;
  }

  const stop = () => abortRef.current?.abort();

  async function stopAgent(agentId: string) {
    setError('');
    setStoppingAgents((list) => (list.includes(agentId) ? list : [...list, agentId]));

    try {
      const res = await fetch(
        `/api/discussions/${sessionId}/stop?agentId=${encodeURIComponent(agentId)}`,
        { method: 'POST' },
      );
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `终止失败：${res.status}`);
      if (!data.stopped) {
        setError('该智能体当前没有正在执行的任务。');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setStoppingAgents((list) => list.filter((id) => id !== agentId));
    }
  }

  async function sendRound() {
    const text = content.trim();
    if (!text || sendingRef.current) return;
    sendingRef.current = true;

    setBusy(true);
    setError('');
    setContent('');
    followRef.current = true;
    setAwayFromBottom(false);

    addLocalMessage({
      id: nextLocalId(),
      sessionId,
      turnNo: null,
      agentId: null,
      agentName: null,
      role: 'user',
      content: text,
      mentions: [],
      status: 'done',
      createdAt: new Date().toISOString(),
    });

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const res = await fetch(`/api/discussions/${sessionId}/round`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: text, targetAgentIds: targets }),
        signal: controller.signal,
      });

      if (!res.ok || !res.body) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || `请求失败：${res.status}`);
      }

      setTargets([]);

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });

        let idx: number;
        while ((idx = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (!line.startsWith('data:')) continue;

          let event: Record<string, unknown>;
          try {
            event = JSON.parse(line.slice(5).trim());
          } catch {
            continue;
          }

          const type = String(event.type ?? '');

          if (
            type === 'thread_agent_register' ||
            type === 'round' ||
            type === 'turn_start' ||
            type === 'turn_end' ||
            type === 'model_input' ||
            type === 'model_output' ||
            type === 'done'
          ) {
            continue;
          }

          if (type === 'system' && typeof event.content === 'string') {
            addLocalMessage({
              id: nextLocalId(),
              sessionId,
              turnNo: null,
              agentId: null,
              agentName: null,
              role: 'system',
              content: event.content,
              mentions: [],
              status: 'done',
              createdAt: new Date().toISOString(),
            });
            continue;
          }

          if (type === 'agent_start') {
            addLocalMessage({
              id: Number(event.messageId),
              sessionId,
              turnNo: null,
              agentId: String(event.agentId ?? ''),
              agentName: String(event.agentName ?? ''),
              role: 'agent',
              content: '',
              reasoning: '',
              mentions: [],
              status: 'streaming',
              createdAt: new Date().toISOString(),
            });
            continue;
          }

          if (type === 'message_activity' && event.activity) {
            const activity = event.activity as DiscussionMessageActivity;
            setLocalActivities((list) =>
              list.some(
                (item) => item.messageId === activity.messageId && item.seq === activity.seq,
              )
                ? list
                : [...list, activity],
            );
            continue;
          }

          if (type === 'agent_delta' && typeof event.text === 'string') {
            const id = Number(event.messageId);
            setLocalMessages((list) =>
              list.map((item) =>
                item.id === id ? { ...item, content: item.content + event.text } : item,
              ),
            );
            continue;
          }

          if (type === 'agent_reasoning' && typeof event.text === 'string') {
            const id = Number(event.messageId);
            setLocalMessages((list) =>
              list.map((item) =>
                item.id === id
                  ? { ...item, reasoning: `${item.reasoning ?? ''}${event.text}` }
                  : item,
              ),
            );
            continue;
          }

          if (type === 'agent_done') {
            patchMessage(Number(event.messageId), {
              content: String(event.content ?? ''),
              mentions: Array.isArray(event.mentions)
                ? event.mentions.map(String)
                : [],
              status: 'done',
            });
            continue;
          }

          if (type === 'agent_skip') {
            const id = Number(event.messageId);
            setLocalMessages((list) => list.filter((item) => item.id !== id));
            continue;
          }

          if (type === 'agent_error') {
            const status =
              event.status === 'stopped' || event.status === 'error'
                ? event.status
                : 'error';
            patchMessage(Number(event.messageId), {
              content: String(event.content ?? '调用失败'),
              status,
            });
            continue;
          }

          if (type === 'tool_call') {
            setLocalToolCalls((list) => [
              ...list,
              {
                id: Number(event.id ?? Date.now()),
                sessionId,
                roundNo: Number(event.roundNo ?? 0),
                agentId: event.agentId === null ? null : String(event.agentId ?? ''),
                agentName: String(event.agentName ?? '某成员'),
                toolName: String(event.toolName ?? 'tool'),
                summary: String(event.summary ?? ''),
                result: String(event.result ?? ''),
                ok: event.ok !== false,
                status: String(event.status ?? 'ok'),
                code: event.code === null || event.code === undefined ? null : String(event.code),
                evidence: Array.isArray(event.evidence) ? (event.evidence as typeof toolCalls[number]['evidence']) : [],
                details:
                  event.details && typeof event.details === 'object'
                    ? (event.details as Record<string, unknown>)
                    : {},
                durationMs: Number(event.durationMs ?? 0),
                createdAt: new Date().toISOString(),
              },
            ]);
          }
        }
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      sendingRef.current = false;
      setBusy(false);
      abortRef.current = null;

      if (controller.signal.aborted) {
        setLocalMessages((list) =>
          list.map((item) =>
            item.status === 'streaming'
              ? {
                  ...item,
                  content: item.content || '已停止',
                  status: 'stopped',
                }
              : item,
          ),
        );
      } else {
        router.refresh();
      }
    }
  }

  async function uploadFile(agentId: string, file: File | undefined) {
    if (!file) return;
    setUploadingFor(agentId);
    setError('');

    try {
      const formData = new FormData();
      formData.set('agentId', agentId);
      formData.set('file', file);

      const res = await fetch(`/api/discussions/${sessionId}/files`, {
        method: 'POST',
        body: formData,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `上传失败：${res.status}`);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setUploadingFor(null);
    }
  }

  async function deletePrivateFile(agentId: string, fileId: string) {
    setError('');
    try {
      const res = await fetch(
        `/api/discussions/${sessionId}/files?agentId=${encodeURIComponent(agentId)}&fileId=${encodeURIComponent(fileId)}`,
        { method: 'DELETE' },
      );
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `删除资料失败：${res.status}`);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  function memberStatus(member: DiscussionMember): string {
    if (member.muted) return '已静音';
    if (member.runStatus === 'running') return '输出中';
    if (member.runStatus === 'stopped') return '已停止';
    if (member.runStatus === 'error') return '调用失败';

    for (let i = localMessages.length - 1; i >= 0; i -= 1) {
      const message = localMessages[i];
      if (message.role !== 'agent' || message.agentId !== member.agent.id) continue;
      if (message.status === 'streaming') return '输出中';
      if (message.status === 'stopped') return '已停止';
      if (message.status === 'error') return '调用失败';
      break;
    }

    return '待命';
  }

  function renderMemberList(compact = false) {
    return (
      <div className="flex flex-col gap-1">
        {members.map((member, index) => {
          const files = filesByAgent[member.agent.id] ?? [];
          const status = memberStatus(member);
          const checked = targets.includes(member.agent.id);

          return (
            <div
              key={member.agent.id}
              className={`rounded-lg px-2.5 py-2 transition-colors ${
                checked ? 'bg-sky-50 dark:bg-sky-950/30' : 'hover:bg-zinc-50 dark:hover:bg-zinc-900'
              }`}
            >
              <div className="flex items-center gap-2.5">
                <div
                  className={`flex size-9 shrink-0 items-center justify-center rounded-full text-xs font-medium text-white ${avatarColor(index)} ${
                    member.muted ? 'opacity-40' : ''
                  }`}
                >
                  {member.agent.name.slice(0, 1)}
                </div>

                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-sm text-zinc-800 dark:text-zinc-100">
                      {member.agent.name}
                    </span>
                    <span
                      className={`shrink-0 rounded px-1 py-0.5 text-[10px] ${
                        status === '输出中'
                          ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-400'
                          : status === '已静音'
                            ? 'bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-400'
                            : status === '调用失败'
                              ? 'bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-400'
                              : 'bg-zinc-100 text-zinc-500 dark:bg-zinc-900 dark:text-zinc-400'
                      }`}
                    >
                      {status}
                    </span>
                    {status === '输出中' && (
                      <button
                        type="button"
                        onClick={() => void stopAgent(member.agent.id)}
                        disabled={stoppingAgents.includes(member.agent.id)}
                        className="shrink-0 rounded border border-red-200 px-1 py-0.5 text-[10px] text-red-600 transition-colors hover:bg-red-50 disabled:opacity-50 dark:border-red-900 dark:text-red-400 dark:hover:bg-red-950"
                        title="终止这个智能体本轮输出，包括思考和正文"
                      >
                        {stoppingAgents.includes(member.agent.id) ? '终止中' : '终止'}
                      </button>
                    )}
                  </div>
                  <p className="mt-0.5 truncate text-[11px] text-zinc-400 dark:text-zinc-500">
                    {member.agent.model} · {files.length} 份资料
                  </p>
                </div>

                <label className="flex cursor-pointer items-center gap-1 text-[11px] text-zinc-400 dark:text-zinc-500">
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggleTarget(member.agent.id)}
                    disabled={member.muted}
                    className="size-3"
                  />
                  点名
                </label>
              </div>

              {!compact && (
                <div className="mt-2 flex flex-wrap items-center gap-1.5 pl-11">
                  <form action={toggleMuteAction}>
                    <input type="hidden" name="sessionId" value={sessionId} />
                    <input type="hidden" name="agentId" value={member.agent.id} />
                    <input type="hidden" name="muted" value={member.muted ? '' : 'on'} />
                    <button
                      type="submit"
                      className="rounded border border-zinc-200 px-1.5 py-0.5 text-[11px] text-zinc-500 hover:bg-zinc-100 dark:border-zinc-800 dark:text-zinc-400 dark:hover:bg-zinc-900"
                    >
                      {member.muted ? '解除' : '静音'}
                    </button>
                  </form>

                  <label className="cursor-pointer rounded border border-zinc-200 px-1.5 py-0.5 text-[11px] text-zinc-500 hover:bg-zinc-100 dark:border-zinc-800 dark:text-zinc-400 dark:hover:bg-zinc-900">
                    {uploadingFor === member.agent.id ? '上传中' : '＋资料'}
                    <input
                      type="file"
                      accept=".txt,.md,.markdown,text/plain"
                      className="hidden"
                      onChange={(event) => void uploadFile(member.agent.id, event.target.files?.[0])}
                    />
                  </label>

                  {files.map((file) => (
                    <span
                      key={file.id}
                      className="flex max-w-28 items-center rounded bg-zinc-100 text-[10px] text-zinc-500 dark:bg-zinc-900 dark:text-zinc-400"
                      title={file.name}
                    >
                      <a
                        href={`/api/discussions/${sessionId}/files?agentId=${member.agent.id}&fileId=${file.id}`}
                        className="min-w-0 truncate py-0.5 pl-1.5"
                      >
                        {file.name}
                      </a>
                      <button
                        type="button"
                        onClick={() => void deletePrivateFile(member.agent.id, file.id)}
                        className="shrink-0 px-1 py-0.5 text-zinc-400 hover:text-red-600"
                        title="删除资料"
                      >
                        ×
                      </button>
                    </span>
                  ))}

                  <form action={removeMemberAction}>
                    <input type="hidden" name="sessionId" value={sessionId} />
                    <input type="hidden" name="agentId" value={member.agent.id} />
                    <button
                      type="submit"
                      className="text-[11px] text-zinc-400 hover:text-red-600 dark:text-zinc-500"
                    >
                      移出
                    </button>
                  </form>
                </div>
              )}
            </div>
          );
        })}
      </div>
    );
  }

  function renderToolContextBlock(call: ToolContextBlock) {
    const active = !call.phases.includes('end');
    return (
      <ToolContextDetails
        key={`tool-${call.toolCallId}`}
        call={call}
        active={active}
      />
    );
  }

  function renderToolList() {
    const groups = new Map<number, DiscussionToolCall[]>();
    for (const call of localToolCalls) {
      const list = groups.get(call.roundNo) ?? [];
      list.push(call);
      groups.set(call.roundNo, list);
    }

    const ordered = [...groups.entries()].sort((a, b) => b[0] - a[0]);

    if (ordered.length === 0) {
      return (
        <p className="px-2 py-8 text-center text-xs leading-6 text-zinc-400 dark:text-zinc-500">
          暂无工具调用记录。
        </p>
      );
    }

    return (
      <div className="flex flex-col gap-4">
        {ordered.map(([roundNo, calls]) => (
          <section key={roundNo}>
            <div className="mb-2 flex items-center justify-between px-1">
              <span className="text-xs font-medium text-zinc-700 dark:text-zinc-300">
                第 {roundNo} 轮
              </span>
              <span className="text-[10px] text-zinc-400 dark:text-zinc-500">
                {calls.length} 次调用
              </span>
            </div>

            <div className="flex flex-col gap-2">
              {calls.map((call) => {
                const index = members.findIndex(
                  (member) => member.agent.id === call.agentId,
                );

                return (
                  <div
                    key={call.id}
                    className="rounded-lg border border-zinc-200 bg-white p-2 dark:border-zinc-800 dark:bg-zinc-900"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span
                          className={`flex size-5 shrink-0 items-center justify-center rounded-full text-[10px] text-white ${avatarColor(Math.max(0, index))}`}
                        >
                          {call.agentName.slice(0, 1)}
                        </span>
                        <span className="truncate text-xs text-zinc-700 dark:text-zinc-300">
                          {call.agentName}
                        </span>
                      </div>
                      <span
                        title={call.code ?? undefined}
                        className={`shrink-0 rounded px-1 py-0.5 text-[10px] ${
                          call.status === 'warning' || call.status === 'empty'
                            ? 'bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-400'
                            : call.ok
                              ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-400'
                              : 'bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-400'
                        }`}
                      >
                        {call.status === 'empty'
                          ? '空结果'
                          : call.status === 'warning'
                            ? '警告'
                            : call.status === 'blocked'
                              ? call.code === 'tool_repeat_limit'
                                ? '重复阻断'
                                : '预算阻断'
                              : call.status === 'error'
                                ? '错误'
                                : call.ok
                                  ? '成功'
                                  : '失败'}
                      </span>
                    </div>

                    <div className="mt-1.5 truncate font-mono text-xs text-sky-700 dark:text-sky-400">
                      {call.toolName}
                    </div>
                    {call.summary && (
                      <div
                        className="mt-1 truncate text-[11px] text-zinc-500 dark:text-zinc-400"
                        title={call.summary}
                      >
                        {call.summary}
                      </div>
                    )}
                    {call.result && (
                      <div
                        className="mt-1 truncate text-[10px] text-zinc-400 dark:text-zinc-500"
                        title={call.result}
                      >
                        {call.result}
                      </div>
                    )}
                    {call.evidence.length > 0 && (
                      <div className="mt-2 border-t border-zinc-100 pt-2 dark:border-zinc-800">
                        <div className="mb-1 text-[10px] font-medium text-zinc-400 dark:text-zinc-500">
                          证据
                        </div>
                        <div className="flex flex-col gap-1">
                          {call.evidence.slice(0, 5).map((item) => (
                            <div
                              key={`${call.id}:${item.id}`}
                              className="rounded bg-zinc-50 px-1.5 py-1 text-[10px] leading-4 text-zinc-500 dark:bg-zinc-950 dark:text-zinc-400"
                            >
                              <span className="font-mono text-sky-600 dark:text-sky-400">
                                [{item.id}]
                              </span>{' '}
                              <span className="line-clamp-1">{item.title}</span>
                              {item.ref && (
                                <div className="truncate text-zinc-400 dark:text-zinc-600">
                                  {item.ref}
                                </div>
                              )}
                            </div>
                          ))}
                          {call.evidence.length > 5 && (
                            <div className="text-[10px] text-zinc-400 dark:text-zinc-500">
                              还有 {call.evidence.length - 5} 条
                            </div>
                          )}
                        </div>
                      </div>
                    )}
                    <div className="mt-1 text-[10px] text-zinc-400 dark:text-zinc-500">
                      {call.durationMs}ms
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        ))}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden bg-zinc-50 dark:bg-zinc-950">
      <aside className="hidden w-64 shrink-0 flex-col border-r border-zinc-200 bg-white lg:flex dark:border-zinc-800 dark:bg-zinc-900">
        <div className="border-b border-zinc-200 px-4 py-3 dark:border-zinc-800">
          <div className="text-sm font-medium text-zinc-800 dark:text-zinc-100">群成员</div>
          <div className="mt-0.5 text-xs text-zinc-400 dark:text-zinc-500">
            {members.length} 位成员 · 勾选为本轮优先
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-2">{renderMemberList()}</div>

        <div className="border-t border-zinc-200 p-2 dark:border-zinc-800">
          {allAgents
            .filter((agent) => !members.some((member) => member.agent.id === agent.id))
            .map((agent) => (
              <form key={agent.id} action={addMemberAction}>
                <input type="hidden" name="sessionId" value={sessionId} />
                <input type="hidden" name="agentId" value={agent.id} />
                <button
                  type="submit"
                  className="w-full rounded-md border border-dashed border-zinc-300 px-2 py-1.5 text-xs text-zinc-500 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-400 dark:hover:bg-zinc-800"
                >
                  ＋ 加入 @{agent.name}
                </button>
              </form>
            ))}
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <div className="border-b border-zinc-200 bg-white px-3 py-2 lg:hidden dark:border-zinc-800 dark:bg-zinc-900">
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setShowMobileMembers((value) => !value)}
              className="rounded-md border border-zinc-200 px-2 py-1 text-xs text-zinc-500 dark:border-zinc-800 dark:text-zinc-400"
            >
              {showMobileMembers ? '收起成员' : `群成员（${members.length}）`}
            </button>
            <button
              type="button"
              onClick={() => setShowMobileTools((value) => !value)}
              className="rounded-md border border-zinc-200 px-2 py-1 text-xs text-zinc-500 dark:border-zinc-800 dark:text-zinc-400"
            >
              {showMobileTools ? '收起工具' : `工具记录（${localToolCalls.length}）`}
            </button>
          </div>
          {showMobileMembers && (
            <div className="mt-2 max-h-64 overflow-y-auto rounded-lg border border-zinc-200 p-2 dark:border-zinc-800">
              {renderMemberList(true)}
            </div>
          )}
          {showMobileTools && (
            <div className="mt-2 max-h-72 overflow-y-auto rounded-lg border border-zinc-200 p-2 dark:border-zinc-800">
              {renderToolList()}
            </div>
          )}
        </div>

        <div
          ref={scrollRef}
          onScroll={handleScroll}
          className="relative min-h-0 flex-1 overflow-y-auto px-3 py-5 sm:px-6"
        >
          {awayFromBottom && (
            <button
              type="button"
              onClick={scrollToBottom}
              className="fixed bottom-24 left-1/2 z-30 -translate-x-1/2 rounded-full border border-zinc-200 bg-white/95 px-3 py-1 text-xs text-zinc-600 shadow-sm transition-colors hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-900/95 dark:text-zinc-300 dark:hover:bg-zinc-800"
            >
              回到底部
            </button>
          )}
          <div className="mx-auto flex max-w-4xl flex-col gap-4">
            {hasMore && (
              <div className="flex justify-center pb-2">
                <button
                  type="button"
                  onClick={() => void loadOlder()}
                  disabled={loadingMore || busy}
                  className="rounded-full border border-zinc-200 px-3 py-1 text-xs text-zinc-500 transition-colors hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-400 dark:hover:bg-zinc-800"
                >
                  {loadingMore ? '加载中…' : '加载更早消息'}
                </button>
              </div>
            )}
            {localMessages.length === 0 && (
              <p className="py-16 text-center text-sm text-zinc-400 dark:text-zinc-500">
                写下第一个剧情问题，开启第 1 轮。
              </p>
            )}

            {localMessages.map((message) => {
              if (message.role === 'system') {
                if (message.content.startsWith('【工具】')) return null;

                return (
                  <div key={message.id} className="flex justify-center">
                    <span className="max-w-[90%] rounded-full bg-zinc-200/70 px-3 py-1 text-center text-[11px] leading-5 text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400">
                      {message.content}
                    </span>
                  </div>
                );
              }

              if (message.role === 'user') {
                return (
                  <div key={message.id} className="flex items-start justify-end gap-2">
                    <div className="max-w-[78%] rounded-xl rounded-tr-sm bg-sky-100 px-3.5 py-2.5 text-sm leading-7 text-sky-950 shadow-sm dark:bg-sky-900/60 dark:text-sky-50">
                      <div className="whitespace-pre-wrap">{message.content}</div>
                    </div>
                    <div className="flex size-9 shrink-0 items-center justify-center rounded-full bg-zinc-800 text-xs font-medium text-white dark:bg-zinc-200 dark:text-zinc-900">
                      我
                    </div>
                  </div>
                );
              }

              const agentIndex = members.findIndex(
                (member) => member.agent.id === message.agentId,
              );
              const agentName = message.agentName ?? '未知成员';

              return (
                <div key={message.id} className="flex items-start gap-2">
                  <div
                    className={`flex size-9 shrink-0 items-center justify-center rounded-full text-xs font-medium text-white ${avatarColor(Math.max(0, agentIndex))}`}
                  >
                    {agentName.slice(0, 1)}
                  </div>

                  <div className="min-w-0 max-w-[78%]">
                    <div className="mb-1 flex flex-wrap items-center gap-2 text-[11px] text-zinc-400 dark:text-zinc-500">
                      <span className="font-medium text-zinc-600 dark:text-zinc-300">
                        {agentName}
                      </span>
                      {message.mentions.length > 0 && (
                        <span>
                          点名：
                          {message.mentions
                            .map(
                              (id) =>
                                members.find((member) => member.agent.id === id)?.agent.name ?? id,
                            )
                            .join('、')}
                        </span>
                      )}
                      {message.status === 'streaming' && (
                        <span>
                          {!message.content && !message.reasoning
                            ? '正在思考…'
                            : message.content
                              ? '正在输入…'
                              : '正在思考…'}
                        </span>
                      )}
                    </div>

                    {message.reasoning ? (
                      <ThinkingDetails
                        text={message.reasoning}
                        streaming={message.status === 'streaming'}
                      />
                    ) : null}

                    {(activitiesByMessage.get(message.id) ?? []).length > 0 ? (
                      <div className="flex flex-col gap-2">
                        {(activitiesByMessage.get(message.id) ?? []).map((activity) => {
                          if (activity.kind === 'text') {
                            return (
                              <div
                                key={`activity-${activity.messageId}-${activity.seq}`}
                                className="whitespace-pre-wrap text-sm leading-7 text-zinc-800 dark:text-zinc-100"
                              >
                                <MarkdownContent content={activity.text} />
                              </div>
                            );
                          }

                          const key = activity.toolCallId ?? `db:${activity.toolCallDbId ?? 0}`;
                          const block = toolBlockByActivity.get(key);
                          return block ? (
                            <div key={`activity-${activity.messageId}-${activity.seq}`}>{renderToolContextBlock(block)}</div>
                          ) : null;
                        })}
                        {message.status === 'streaming' && (
                          <span className="ml-0.5 inline-block h-4 w-[2px] animate-pulse bg-zinc-500 align-middle" />
                        )}
                      </div>
                    ) : (
                      <>
                        {(toolBlocksByMessage.get(message.id) ?? []).map(renderToolContextBlock)}

                        <div
                          className={`rounded-xl rounded-tl-sm border px-3.5 py-2.5 text-sm leading-7 shadow-sm ${
                            message.status === 'error'
                              ? 'border-red-200 bg-red-50 text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300'
                              : message.status === 'stopped'
                                ? 'border-zinc-200 bg-zinc-100 text-zinc-500 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-400'
                                : 'border-zinc-200 bg-white text-zinc-800 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100'
                          }`}
                        >
                          <MarkdownContent content={message.content} />
                          {message.status === 'streaming' && (
                            <span className="ml-0.5 inline-block h-4 w-[2px] animate-pulse bg-zinc-500 align-middle" />
                          )}
                        </div>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
            <div ref={bottomRef} />
          </div>
        </div>

        <div className="border-t border-zinc-200 bg-white px-3 py-2.5 sm:px-6 dark:border-zinc-800 dark:bg-zinc-900">
          <div className="mx-auto max-w-4xl">
            <div className="mb-1.5 flex flex-wrap items-center gap-2 text-[11px] text-zinc-400 dark:text-zinc-500">
              <span>
                本轮点名：
                {targets.length === 0
                  ? '全部未静音成员'
                  : targets
                      .map((id) => members.find((member) => member.agent.id === id)?.agent.name ?? id)
                      .join('、')}
              </span>
              <span>· @名字 可指定下一轮回应</span>
              <span>· 一轮结束后停住</span>
            </div>

            <div className="flex items-end gap-2">
              <textarea
                value={content}
                onChange={(event) => setContent(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.shiftKey) {
                    event.preventDefault();
                    void sendRound();
                  }
                }}
                rows={2}
                placeholder="发消息给群里…… Enter 开启一轮，Shift+Enter 换行"
                className="max-h-40 min-h-[2.75rem] flex-1 resize-y rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm text-zinc-900 outline-none focus:border-sky-400 focus:bg-white dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100 dark:focus:border-sky-700"
              />

              {busy ? (
                <button
                  type="button"
                  onClick={stop}
                  className="h-11 rounded-lg border border-zinc-200 px-4 text-sm text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                >
                  停止
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void sendRound()}
                  disabled={!content.trim()}
                  className="h-11 rounded-lg bg-sky-600 px-5 text-sm font-medium text-white transition-colors hover:bg-sky-500 disabled:bg-zinc-200 disabled:text-zinc-400 dark:disabled:bg-zinc-800 dark:disabled:text-zinc-600"
                >
                  发送
                </button>
              )}
            </div>

            {error && <p className="mt-1.5 text-xs text-red-600 dark:text-red-400">{error}</p>}
          </div>
        </div>
      </div>

      <aside className="hidden w-80 shrink-0 flex-col border-l border-zinc-200 bg-white xl:flex dark:border-zinc-800 dark:bg-zinc-900">
        <div className="border-b border-zinc-200 px-4 py-3 dark:border-zinc-800">
          <div className="text-sm font-medium text-zinc-800 dark:text-zinc-100">工具记录</div>
          <div className="mt-0.5 text-xs text-zinc-400 dark:text-zinc-500">
            按轮次显示每个成员的只读工具调用
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-3">{renderToolList()}</div>
      </aside>
    </div>
  );
}
