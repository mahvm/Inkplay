import Link from 'next/link';
import { connection } from 'next/server';
import { listAgentsWithWorkflow, listWorkflowDefinitions } from '@/server/workflow';
import { WorkflowList } from './WorkflowList';

export const instant = false;

export default async function WorkflowsPage() {
  await connection();
  const [definitions, agents] = await Promise.all([
    listWorkflowDefinitions(),
    listAgentsWithWorkflow(),
  ]);

  return (
    <main className="mx-auto w-full max-w-6xl px-4 py-8 sm:px-8">
      <nav className="mb-6 flex items-center gap-4 text-sm">
        <Link href="/" className="text-zinc-500 hover:text-zinc-900 dark:text-zinc-400">
          ← 书库
        </Link>
        <Link href="/discussions" className="text-zinc-500 hover:text-zinc-900 dark:text-zinc-400">
          剧情讨论
        </Link>
      </nav>

      <header className="mb-8">
        <h1 className="text-2xl font-semibold sm:text-3xl">工作流编排</h1>
        <p className="mt-2 text-sm text-zinc-500 dark:text-zinc-400">
          为不同智能体配置不同的执行图，并查看每一次运行的节点轨迹。
        </p>
      </header>

      <WorkflowList definitions={definitions} agents={agents} />
    </main>
  );
}
