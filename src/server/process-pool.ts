import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import type {
  DiscussionWorkerJob,
  ToolEvent,
  WorkerExchangeEvent,
  WorkerLifecycleEvent,
  WorkerOutputChunk,
} from './discussion-worker.ts';

type WorkerState = 'idle' | 'running' | 'done' | 'error';
type FinishStatus = 'done' | 'error';

let processSeq = 0;
function nextProcessId(): string {
  processSeq += 1;
  return `P${String(processSeq).padStart(6, '0')}`;
}

interface PollResult {
  type: 'poll_result';
  processId?: string;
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

interface LeaseEnd {
  type: 'leased_end';
  processId?: string;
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
}

interface Slot {
  index: number;
  processId: string;
  child: ChildProcess | null;
  current: RunningJob | null;
  handlers: PoolHandlers | null;
  onFree: (() => void) | null;
  waiter: {
    jobId: string;
    resolve: (result: PollResult) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  } | null;
  leaseWaiter: {
    jobId: string;
    resolve: (result: LeaseEnd) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
    onOutput: (chunk: WorkerOutputChunk) => void | Promise<void>;
    chain: Promise<void>;
    onAbort: (() => void) | null;
    signal: AbortSignal | undefined;
  } | null;
}

interface RunningJob {
  id: string;
  generation: string;
  ordinal: number;
  payload: DiscussionWorkerJob;
  cursor: number;
  startedAt: number;
  lastActivityAt: number;
  emitted: string[];
  settled: boolean;
}

export interface PoolJob {
  id: string;
  ordinal: number;
  payload: Omit<DiscussionWorkerJob, 'jobId'>;
}

export interface PoolHandlers {
  onStart?: (job: PoolJob) => void | Promise<void>;
  onDelta: (jobId: string, text: string) => void | Promise<void>;
  onReasoning?: (jobId: string, text: string) => void | Promise<void>;
  onWarning?: (jobId: string, warning: string) => void | Promise<void>;
  onToolEvents?: (jobId: string, events: ToolEvent[]) => void | Promise<void>;
  onLifecycleEvents?: (jobId: string, events: WorkerLifecycleEvent[]) => void | Promise<void>;
  onExchangeEvents?: (jobId: string, events: WorkerExchangeEvent[]) => void | Promise<void>;
  onDone: (jobId: string, text: string) => void | Promise<void>;
  onError: (jobId: string, error: string) => void | Promise<void>;
}

const WORKER_PATH =
  process.env.DISCUSSION_WORKER_PATH ?? path.join(process.cwd(), 'src/server/discussion-worker.ts');

function poolSize(): number {
  const value = Number(process.env.DISCUSSION_WORKER_POOL_SIZE ?? 4);
  if (!Number.isFinite(value)) return 4;
  return Math.max(1, Math.min(16, Math.floor(value)));
}

function pollIntervalMs(): number {
  const value = Number(process.env.DISCUSSION_POLL_INTERVAL_MS ?? 80);
  if (!Number.isFinite(value)) return 80;
  return Math.max(50, Math.floor(value));
}

function pollTimeoutMs(): number {
  const value = Number(process.env.DISCUSSION_POLL_TIMEOUT_MS ?? 5000);
  if (!Number.isFinite(value)) return 5000;
  return Math.max(500, Math.floor(value));
}

function jobTimeoutMs(): number {
  const value = Number(process.env.DISCUSSION_WORKER_TIMEOUT_MS ?? 120000);
  if (!Number.isFinite(value)) return 120000;
  return Math.max(1000, Math.floor(value));
}

/** 授权输出后的空闲超时：从 grant 开始算，每收到一个 delta 重新续期 */
function leaseTimeoutMs(): number {
  const value = Number(process.env.DISCUSSION_LEASE_TIMEOUT_MS ?? 120000);
  if (!Number.isFinite(value)) return 120000;
  return Math.max(1000, Math.floor(value));
}

/** 每个时间片最多发送多少正文字符 */
function sliceMaxChars(): number {
  const value = Number(process.env.DISCUSSION_SLICE_MAX_CHARS ?? 600);
  if (!Number.isFinite(value)) return 600;
  return Math.max(200, Math.min(20000, Math.floor(value)));
}

/** 每个时间片最多占用多少毫秒 */
function sliceMaxMs(): number {
  const value = Number(process.env.DISCUSSION_SLICE_MAX_MS ?? 80);
  if (!Number.isFinite(value)) return 80;
  return Math.max(10, Math.min(1000, Math.floor(value)));
}

/** 每个时间片最多发送多少个输出块（正文/思考共用） */
function sliceMaxChunks(): number {
  const value = Number(process.env.DISCUSSION_SLICE_MAX_CHUNKS ?? 1);
  if (!Number.isFinite(value)) return 1;
  return Math.max(1, Math.min(64, Math.floor(value)));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function safeHandler(fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    console.error('[discussion-pool] handler error:', err);
  }
}

class DiscussionProcessPool {
  private slots: Slot[] = [];
  private batchLock: Promise<void> = Promise.resolve();

  private ensureSlots(): void {
    if (this.slots.length > 0) return;
    this.slots = Array.from({ length: poolSize() }, (_, index) => ({
      index,
      processId: '',
      child: null,
      current: null,
      handlers: null,
      onFree: null,
      waiter: null,
      leaseWaiter: null,
    }));
  }

  private spawn(slot: Slot): ChildProcess {
    if (slot.child) return slot.child;

    slot.processId = nextProcessId();
    const child = spawn(process.execPath, [WORKER_PATH], {
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      env: { ...process.env, CHAPTERMEM_NO_DB: '1' },
    });

    child.on('message', (message: unknown) => {
      const poll = message as
        | PollResult
        | (LeaseEnd & { type: 'leased_end' })
        | {
            type: 'leased_delta';
            processId?: string;
            jobId: string;
            generation: string;
            chunk: WorkerOutputChunk;
          };
      const expectedGeneration = slot.current?.generation;

      if (
        typeof poll?.generation === 'string' &&
        expectedGeneration &&
        poll.generation !== expectedGeneration
      ) {
        return;
      }

      if (
        typeof poll?.processId === 'string' &&
        slot.processId &&
        poll.processId !== slot.processId
      ) {
        return;
      }

      if (poll?.type === 'poll_result') {
        const waiter = slot.waiter;
        if (!waiter || waiter.jobId !== poll.jobId) return;
        clearTimeout(waiter.timer);
        slot.waiter = null;
        waiter.resolve(poll);
        return;
      }

      if (poll?.type === 'leased_delta') {
        const lease = slot.leaseWaiter;
        if (!lease || lease.jobId !== poll.jobId) return;
        lease.chain = lease.chain
          .then(async () => {
            this.touchLease(slot, lease);
            await lease.onOutput(poll.chunk);
          })
          .catch((err) => {
            lease.reject(err instanceof Error ? err : new Error(String(err)));
          });
        return;
      }

      if (poll?.type === 'leased_end') {
        const lease = slot.leaseWaiter;
        if (!lease || lease.jobId !== poll.jobId) return;
        clearTimeout(lease.timer);
        if (lease.onAbort && lease.signal) {
          lease.signal.removeEventListener('abort', lease.onAbort);
        }
        slot.leaseWaiter = null;
        lease.chain
          .then(() => lease.resolve(poll))
          .catch((err) => lease.reject(err instanceof Error ? err : new Error(String(err))));
      }
    });

    child.on('error', (error) => {
      this.rejectWaiter(slot, error);
      const job = slot.current;
      if (job) void this.finishJob(slot, job, 'error', error.message);
      slot.child = null;
    });

    child.on('exit', (code, signal) => {
      const error = new Error(`worker 退出：code=${code} signal=${signal ?? 'none'}`);
      this.rejectWaiter(slot, error);
      const job = slot.current;
      if (job) void this.finishJob(slot, job, 'error', error.message);
      slot.child = null;
    });

    child.unref();
    child.channel?.unref();
    slot.child = child;
    return child;
  }

  private touchLease(slot: Slot, lease: NonNullable<Slot['leaseWaiter']>): void {
    if (slot.leaseWaiter !== lease) return;

    clearTimeout(lease.timer);
    lease.timer = setTimeout(() => {
      if (slot.leaseWaiter === lease) {
        slot.leaseWaiter = null;
      }
      lease.reject(new Error('worker 授权输出超时'));
    }, leaseTimeoutMs());
  }

  private rejectWaiter(slot: Slot, error: Error): void {
    const waiter = slot.waiter;
    if (waiter) {
      clearTimeout(waiter.timer);
      slot.waiter = null;
      waiter.reject(error);
    }

    const lease = slot.leaseWaiter;
    if (lease) {
      clearTimeout(lease.timer);
      if (lease.onAbort && lease.signal) {
        lease.signal.removeEventListener('abort', lease.onAbort);
      }
      slot.leaseWaiter = null;
      lease.reject(error);
    }
  }

  private release(slot: Slot): void {
    const waiter = slot.waiter;
    if (waiter) {
      clearTimeout(waiter.timer);
      slot.waiter = null;
    }

    const lease = slot.leaseWaiter;
    if (lease) {
      clearTimeout(lease.timer);
      if (lease.onAbort && lease.signal) {
        lease.signal.removeEventListener('abort', lease.onAbort);
      }
      slot.leaseWaiter = null;
    }

    slot.current = null;
    slot.handlers = null;

    if (slot.child) {
      slot.child.unref();
      slot.child.channel?.unref();
    }

    slot.onFree?.();
  }

  /**
   * 所有终态只经这里一次，避免 child exit / poll catch / abort 重复回调。
   */
  private async finishJob(
    slot: Slot,
    job: RunningJob,
    status: FinishStatus,
    text: string,
  ): Promise<void> {
    if (job.settled) return;
    job.settled = true;

    const lease = slot.leaseWaiter;
    if (lease?.jobId === job.id) {
      clearTimeout(lease.timer);
      if (lease.onAbort && lease.signal) {
        lease.signal.removeEventListener('abort', lease.onAbort);
      }
      slot.leaseWaiter = null;
      try {
        await lease.chain;
      } catch {
        // 片段回调错误已经由链上的 catch 转成 lease reject
      }
    }

    const handlers = slot.handlers;
    try {
      if (!handlers) return;
      if (status === 'done') {
        await safeHandler(() => handlers.onDone(job.id, text));
      } else {
        await safeHandler(() => handlers.onError(job.id, text));
      }
    } finally {
      this.release(slot);
    }
  }

  private finishQueued(job: RunningJob, handlers: PoolHandlers, text: string): void {
    if (job.settled) return;
    job.settled = true;
    void safeHandler(() => handlers.onError(job.id, text));
  }

  private send(slot: Slot, message: Record<string, unknown>): void {
    const child = this.spawn(slot);
    const payload = { ...message, processId: slot.processId };
    child.ref();
    child.channel?.ref();
    child.send(payload, (error: Error | null) => {
      if (error) this.rejectWaiter(slot, error);
    });
  }

  private startJob(
    slot: Slot,
    job: RunningJob,
    handlers: PoolHandlers,
    onFree: () => void,
  ): void {
    slot.current = job;
    slot.handlers = handlers;
    slot.onFree = onFree;
    slot.waiter = null;
    job.startedAt = Date.now();
    this.send(slot, { type: 'run', processId: slot.processId, job: job.payload });
  }

  private poll(slot: Slot, job: RunningJob): Promise<PollResult> {
    if (!slot.child || slot.child.exitCode !== null || slot.child.signalCode !== null) {
      return Promise.reject(new Error('worker 不可用'));
    }

    return new Promise<PollResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (slot.waiter?.jobId === job.id) {
          slot.waiter = null;
        }
        reject(new Error('轮询 worker 超时'));
      }, pollTimeoutMs());

      slot.waiter = { jobId: job.id, resolve, reject, timer };
      this.send(slot, {
        type: 'poll',
        processId: slot.processId,
        jobId: job.id,
        generation: job.generation,
        cursor: job.cursor,
      });
    });
  }

  private grantLease(
    slot: Slot,
    job: RunningJob,
    onOutput: (chunk: WorkerOutputChunk) => void | Promise<void>,
    signal?: AbortSignal,
  ): Promise<LeaseEnd> {
    if (!slot.child || slot.child.exitCode !== null || slot.child.signalCode !== null) {
      return Promise.reject(new Error('worker 不可用'));
    }

    return new Promise<LeaseEnd>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (slot.leaseWaiter?.jobId === job.id) {
          slot.leaseWaiter = null;
        }
        reject(new Error('worker 授权输出超时'));
      }, leaseTimeoutMs());

      const onAbort = () => {
        if (slot.leaseWaiter?.jobId === job.id) {
          slot.leaseWaiter = null;
        }
        clearTimeout(timer);
        reject(new Error('已中止'));
      };

      slot.leaseWaiter = {
        jobId: job.id,
        resolve,
        reject,
        timer,
        onOutput,
        chain: Promise.resolve(),
        onAbort,
        signal,
      };

      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this.send(slot, {
        type: 'grant',
        processId: slot.processId,
        jobId: job.id,
        generation: job.generation,
        cursor: job.cursor,
        maxChars: sliceMaxChars(),
        maxMs: sliceMaxMs(),
        maxChunks: sliceMaxChunks(),
      });
    });
  }

  private abort(slot: Slot, job: RunningJob): void {
    if (!slot.child || slot.child.exitCode !== null || slot.child.signalCode !== null) return;
    try {
      slot.child.send({
        type: 'abort',
        processId: slot.processId,
        jobId: job.id,
        generation: job.generation,
      });
    } catch {
      // 子进程可能已经退出
    }
  }

  /** 只中止指定 job；找不到时返回 false，不影响其他 slot。 */
  abortJob(jobId: string, generation?: string): boolean {
    for (const slot of this.slots) {
      const job = slot.current;
      if (!job || job.id !== jobId) continue;
      if (generation && job.generation !== generation) continue;
      this.abort(slot, job);
      return true;
    }
    return false;
  }

  async runBatch(
    jobs: PoolJob[],
    handlers: PoolHandlers,
    signal?: AbortSignal,
  ): Promise<void> {
    const previous = this.batchLock;
    let unlock: () => void = () => {};
    this.batchLock = new Promise<void>((resolve) => {
      unlock = resolve;
    });

    await previous;

    try {
      await this.runBatchLocked(jobs, handlers, signal);
    } finally {
      unlock();
    }
  }

  private async runBatchLocked(
    jobs: PoolJob[],
    handlers: PoolHandlers,
    signal?: AbortSignal,
  ): Promise<void> {
    if (jobs.length === 0) return;
    this.ensureSlots();

    const ordered = [...jobs].sort((a, b) => a.ordinal - b.ordinal);
    const queue: RunningJob[] = ordered.map((job) => ({
      id: job.id,
      generation: job.payload.owner?.generation ?? job.id,
      ordinal: job.ordinal,
      payload: { ...job.payload, jobId: job.id },
      cursor: 0,
      startedAt: 0,
      lastActivityAt: Date.now(),
      emitted: [],
      settled: false,
    }));

    const assignQueued = () => {
      for (const slot of this.slots) {
        if (slot.current) continue;
        const next = queue.shift();
        if (!next) return;
        void safeHandler(() => handlers.onStart?.(ordered.find((job) => job.id === next.id)!));
        this.startJob(slot, next, handlers, assignQueued);
      }
    };

    assignQueued();

    let sliceCursor = 0;

    while (queue.length > 0 || this.slots.some((slot) => slot.current)) {
      if (signal?.aborted) {
        for (const slot of this.slots) {
          const job = slot.current;
          if (!job) continue;
          this.abort(slot, job);
          await this.finishJob(slot, job, 'error', '已停止');
        }
        for (const job of queue) {
          this.finishQueued(job, handlers, '已停止');
        }
        queue.length = 0;
        break;
      }

      const active = this.slots
        .map((slot) => ({ slot, job: slot.current }))
        .filter((item): item is { slot: Slot; job: RunningJob } => item.job !== null)
        .filter(({ job }) => !job.settled)
        .sort((a, b) => a.job.ordinal - b.job.ordinal);

      if (active.length === 0) {
        await sleep(pollIntervalMs());
        continue;
      }

      sliceCursor %= active.length;
      const orderedActive = [...active.slice(sliceCursor), ...active.slice(0, sliceCursor)];

      let progressed = false;

      for (const { slot, job } of orderedActive) {
        if (slot.current?.id !== job.id || job.settled) continue;

        let result: PollResult;
        try {
          result = await this.poll(slot, job);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          slot.child?.kill('SIGKILL');
          slot.child = null;
          await this.finishJob(slot, job, 'error', message);
          progressed = true;
          continue;
        }

        if (result.jobId !== job.id || job.settled) continue;

        if (
          result.chunks.length > 0 ||
          result.toolEvents.length > 0 ||
          result.warning ||
          result.awaitingTool ||
          result.status !== 'running'
        ) {
          job.lastActivityAt = Date.now();
        }

        if (result.warning) {
          await safeHandler(() => handlers.onWarning?.(job.id, result.warning!));
          progressed = true;
        }

        if (result.exchangeEvents.length > 0) {
          await safeHandler(() =>
            handlers.onExchangeEvents?.(job.id, result.exchangeEvents),
          );
          progressed = true;
        }

        let ended: LeaseEnd | null = null;
        const hasLease = result.chunks.length > 0 || result.status === 'done' || result.status === 'error';
        if (hasLease) {
          try {
            ended = await this.grantLease(
              slot,
              job,
              async (chunk) => {
                if (chunk.type === 'reasoning') {
                  await handlers.onReasoning?.(job.id, chunk.text);
                } else {
                  await handlers.onDelta(job.id, chunk.text);
                  job.emitted.push(chunk.text);
                }
                job.cursor += 1;
                progressed = true;
              },
              signal,
            );
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            slot.child?.kill('SIGKILL');
            slot.child = null;
            await this.finishJob(slot, job, 'error', message);
            progressed = true;
            break;
          }

          if (job.settled) break;
        }

        if (result.toolEvents.length > 0) {
          await safeHandler(() => handlers.onToolEvents?.(job.id, result.toolEvents));
          progressed = true;
        }

        if (result.lifecycleEvents.length > 0) {
          await safeHandler(() => handlers.onLifecycleEvents?.(job.id, result.lifecycleEvents));
          progressed = true;
        }

        if (ended) {
          if (ended.awaitingTool) job.lastActivityAt = Date.now();

          if (ended.warning) {
            await safeHandler(() => handlers.onWarning?.(job.id, ended.warning!));
            progressed = true;
          }

          if (ended.exchangeEvents.length > 0) {
            await safeHandler(() =>
              handlers.onExchangeEvents?.(job.id, ended.exchangeEvents),
            );
            progressed = true;
          }

          if (ended.toolEvents.length > 0) {
            await safeHandler(() => handlers.onToolEvents?.(job.id, ended.toolEvents));
            progressed = true;
          }

          if (ended.lifecycleEvents.length > 0) {
            await safeHandler(() => handlers.onLifecycleEvents?.(job.id, ended.lifecycleEvents));
            progressed = true;
          }

          if (ended.status === 'yielded') {
            sliceCursor = (active.findIndex((item) => item.job.id === job.id) + 1) % active.length;
            break;
          }

          if (ended.status === 'done') {
            await this.finishJob(slot, job, 'done', ended.text || job.emitted.join(''));
          } else if (ended.status === 'error') {
            await this.finishJob(slot, job, 'error', ended.error || '模型调用失败');
          }

          progressed = true;
          break;
        }

        if (result.status === 'idle') {
          await this.finishJob(slot, job, 'error', result.error || '任务不存在');
          progressed = true;
          continue;
        }

        if (result.awaitingTool) {
          sliceCursor = (active.findIndex((item) => item.job.id === job.id) + 1) % active.length;
          break;
        }

        if (result.chunks.length === 0 && result.status === 'running') {
          if (Date.now() - job.lastActivityAt > jobTimeoutMs()) {
            slot.child?.kill('SIGKILL');
            slot.child = null;
            await this.finishJob(slot, job, 'error', '模型子进程生成超时');
            progressed = true;
          }
          continue;
        }

      }

      if (!progressed) {
        await sleep(pollIntervalMs());
      }
    }
  }
}

const GLOBAL_KEY = '__chaptermemDiscussionProcessPool';

type PoolGlobal = typeof globalThis & {
  [GLOBAL_KEY]?: DiscussionProcessPool;
};

const poolGlobal = globalThis as PoolGlobal;
if (!poolGlobal[GLOBAL_KEY]) {
  poolGlobal[GLOBAL_KEY] = new DiscussionProcessPool();
}

export const discussionProcessPool = poolGlobal[GLOBAL_KEY]!;
