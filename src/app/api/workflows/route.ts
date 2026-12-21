import { connection } from 'next/server';
import { DEFAULT_AGENT_WORKFLOW } from '@/server/workflow-types';
import { listWorkflowDefinitions, parseWorkflowDsl, saveWorkflowDefinition } from '@/server/workflow';

export async function GET() {
  await connection();
  return Response.json({ definitions: await listWorkflowDefinitions() });
}

export async function POST(request: Request) {
  await connection();
  const body = (await request.json()) as { name?: string; dsl?: unknown };
  const name = String(body.name ?? '').trim() || '未命名工作流';
  const dsl = parseWorkflowDsl(body.dsl ?? DEFAULT_AGENT_WORKFLOW);
  const id = await saveWorkflowDefinition({ name, dsl });
  return Response.json({ id });
}
