import { connection } from 'next/server';
import { runWorkflowPreview } from '@/server/workflow-preview';
import type { AgentWorkflowDsl } from '@/server/workflow-types';

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  await connection();
  const { id } = await params;
  const body = (await request.json()) as {
    dsl?: AgentWorkflowDsl;
    agentId?: string;
    inputs?: Record<string, string>;
  };
  if (!body.dsl) return Response.json({ error: '缺少工作流定义' }, { status: 400 });
  try {
    const result = await runWorkflowPreview({
      dsl: body.dsl,
      agentId: body.agentId,
      inputs: body.inputs ?? {},
    });
    return Response.json({ ...result, workflowId: id });
  } catch (error) {
    return Response.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 400 },
    );
  }
}
