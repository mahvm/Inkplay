import Link from 'next/link';
import { notFound } from 'next/navigation';
import { connection } from 'next/server';
import { getWorkflowDefinition, listAgentsWithWorkflow } from '@/server/workflow';
import { WorkflowEditor } from './WorkflowEditor';

export const instant = false;

export default async function WorkflowEditorPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  await connection();
  const { id } = await params;
  const [definition, agents] = await Promise.all([
    getWorkflowDefinition(id),
    listAgentsWithWorkflow(),
  ]);
  if (!definition) notFound();

  return (
    <main className="mx-auto w-full max-w-[1600px] px-4 py-6 sm:px-8">
      <nav className="mb-4 flex items-center gap-4 text-sm">
        <Link href="/workflows" className="text-zinc-500 hover:text-zinc-900 dark:text-zinc-400">
          ← 工作流列表
        </Link>
        <span className="text-xs text-zinc-400">
          {definition.status === 'published' ? '已发布' : '草稿'} · v{definition.version}
        </span>
      </nav>
      <WorkflowEditor definition={definition} agents={agents} />
    </main>
  );
}
