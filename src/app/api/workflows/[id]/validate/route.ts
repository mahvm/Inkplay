import { connection } from 'next/server';
import { parseWorkflowDsl, validateWorkflowDsl } from '@/server/workflow';
import type { AgentWorkflowDsl } from '@/server/workflow-types';

export async function POST(request: Request) {
  await connection();
  const body = (await request.json()) as { dsl?: AgentWorkflowDsl };
  if (!body.dsl) return Response.json({ error: '缺少工作流定义' }, { status: 400 });
  try {
    const errors = validateWorkflowDsl(parseWorkflowDsl(body.dsl));
    return Response.json({ errors });
  } catch (error) {
    return Response.json(
      { errors: [error instanceof Error ? error.message : String(error)] },
      { status: 400 },
    );
  }
}
