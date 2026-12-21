import Link from 'next/link';
import { notFound } from 'next/navigation';
import { connection } from 'next/server';
import {
  getDiscussion,
  listAgentFiles,
  listAgents,
  listMembers,
  loadDiscussionPage,
} from '@/server/discussions';
import { DiscussionPanel } from './DiscussionPanel';

export const instant = false;

type Props = { params: Promise<{ id: string }> };

export async function generateMetadata({ params }: Props) {
  const { id } = await params;
  const session = await getDiscussion(id);
  return { title: session?.title ?? '剧情讨论' };
}

export default async function DiscussionPage({ params }: Props) {
  await connection();
  const { id } = await params;
  const session = await getDiscussion(id);
  if (!session) notFound();

  const [members, page, allAgents] = await Promise.all([
    listMembers(id),
    loadDiscussionPage(id, { limit: 30 }),
    listAgents(),
  ]);
  const { messages, messageActivities, toolCalls, hasMore, oldestCursorId } = page;

  const filesByAgent: Record<string, Awaited<ReturnType<typeof listAgentFiles>>> = {};
  for (const member of members) {
    filesByAgent[member.agent.id] = await listAgentFiles(member.agent.id);
  }

  return (
    <div className="flex h-dvh w-full flex-col">
      <header className="flex items-center justify-between gap-4 border-b border-zinc-200 px-4 py-3 sm:px-6 dark:border-zinc-800">
        <div className="flex min-w-0 items-center gap-4 text-sm">
          <Link
            href="/discussions"
            className="shrink-0 text-zinc-500 transition-colors hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100"
          >
            ←
          </Link>
          <span className="truncate font-medium text-zinc-900 dark:text-zinc-50">
            {session.title}
          </span>
          <span className="shrink-0 text-xs text-zinc-400 dark:text-zinc-500">
            第 {session.turnNo} 轮
          </span>
        </div>
        <Link
          href="/discussions/agents"
          className="shrink-0 text-xs text-zinc-400 transition-colors hover:text-zinc-700 dark:text-zinc-500 dark:hover:text-zinc-300"
        >
          配置智能体
        </Link>
      </header>

      <DiscussionPanel
        sessionId={id}
        members={members}
        messages={messages}
        toolCalls={toolCalls}
        messageActivities={messageActivities}
        initialHasMore={hasMore}
        initialOldestCursorId={oldestCursorId ?? undefined}
        filesByAgent={filesByAgent}
        allAgents={allAgents}
      />
    </div>
  );
}
