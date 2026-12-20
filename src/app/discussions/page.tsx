import Link from 'next/link';
import { connection } from 'next/server';
import { listSessions } from '@/server/discussions';
import {
  createDiscussionAction,
  removeDiscussionAction,
} from '@/server/discussion-actions';

export const instant = false;
export const metadata = { title: '剧情讨论' };

export default async function DiscussionsPage() {
  await connection();
  const sessions = await listSessions();

  return (
    <main className="mx-auto w-full max-w-4xl flex-1 px-4 py-10 sm:px-6">
      <nav className="mb-6 flex items-center gap-4 text-sm">
        <Link
          href="/"
          className="text-zinc-500 transition-colors hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100"
        >
          ← 书库
        </Link>
        <Link
          href="/chat"
          className="text-zinc-400 transition-colors hover:text-zinc-700 dark:text-zinc-500 dark:hover:text-zinc-300"
        >
          问答
        </Link>
      </nav>

      <header className="mb-8 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-zinc-900 sm:text-3xl dark:text-zinc-50">
            剧情讨论
          </h1>
          <p className="mt-2 text-sm text-zinc-500 dark:text-zinc-400">
            多个智能体一轮一轮发言，由你决定方向、静音和拍板。
          </p>
        </div>
        <Link
          href="/discussions/agents"
          className="rounded-md border border-zinc-200 px-3 py-2 text-xs text-zinc-600 transition-colors hover:bg-zinc-100 dark:border-zinc-800 dark:text-zinc-300 dark:hover:bg-zinc-900"
        >
          管理智能体
        </Link>
      </header>

      <section className="mb-8 rounded-lg border border-zinc-200 p-5 dark:border-zinc-800">
        <h2 className="mb-4 text-sm font-medium text-zinc-700 dark:text-zinc-300">新建讨论</h2>
        <form action={createDiscussionAction} className="flex flex-wrap items-center gap-3">
          <input
            name="title"
            placeholder="讨论标题"
            className="min-w-64 flex-1 rounded-md border border-zinc-200 bg-white px-3 py-2 text-sm text-zinc-900 outline-none focus:border-zinc-400 dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-100"
          />
          <button
            type="submit"
            className="rounded-md bg-zinc-900 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300"
          >
            创建
          </button>
        </form>
        <p className="mt-2 text-xs text-zinc-400 dark:text-zinc-500">
          新讨论默认把所有智能体拉进群，全部未静音。
        </p>
      </section>

      <section className="flex flex-col gap-2">
        {sessions.length === 0 && (
          <p className="rounded-lg border border-dashed border-zinc-200 p-8 text-center text-sm text-zinc-400 dark:border-zinc-800 dark:text-zinc-500">
            还没有讨论。
          </p>
        )}

        {sessions.map((session) => (
          <div
            key={session.id}
            className="flex items-center justify-between gap-3 rounded-lg border border-zinc-200 p-4 dark:border-zinc-800"
          >
            <Link href={`/discussions/${session.id}`} className="min-w-0 flex-1">
              <div className="truncate text-sm font-medium text-zinc-900 dark:text-zinc-50">
                {session.title}
              </div>
              <div className="mt-1 text-xs text-zinc-400 dark:text-zinc-500">
                第 {session.turnNo} 轮 · {new Date(session.updatedAt).toLocaleString('zh-CN')}
              </div>
            </Link>
            <form action={removeDiscussionAction}>
              <input type="hidden" name="id" value={session.id} />
              <button
                type="submit"
                className="rounded-md border border-zinc-200 px-3 py-1 text-xs text-zinc-500 transition-colors hover:border-red-200 hover:text-red-600 dark:border-zinc-800 dark:text-zinc-400"
              >
                删除
              </button>
            </form>
          </div>
        ))}
      </section>
    </main>
  );
}
