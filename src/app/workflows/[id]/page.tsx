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
    <main className="h-screen w-full overflow-hidden">
      <WorkflowEditor definition={definition} agents={agents} />
    </main>
  );
}
