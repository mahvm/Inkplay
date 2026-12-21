import { connection } from 'next/server';
import {
  getWorkflowDefinition,
  parseWorkflowDsl,
  publishWorkflowDefinition,
  saveWorkflowDefinition,
} from '@/server/workflow';

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  await connection();
  const { id } = await params;
  const definition = await getWorkflowDefinition(id);
  if (!definition) return Response.json({ error: '工作流不存在' }, { status: 404 });
  return Response.json(definition);
}

export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  await connection();
  const { id } = await params;
  const body = (await request.json()) as { name?: string; dsl?: unknown };
  const existing = await getWorkflowDefinition(id);
  if (!existing) return Response.json({ error: '工作流不存在' }, { status: 404 });
  await saveWorkflowDefinition({
    id,
    name: String(body.name ?? existing.name),
    dsl: parseWorkflowDsl(body.dsl ?? existing.dsl),
  });
  return Response.json({ ok: true });
}

export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  await connection();
  const { id } = await params;
  if (!(await getWorkflowDefinition(id))) {
    return Response.json({ error: '工作流不存在' }, { status: 404 });
  }
  await publishWorkflowDefinition(id);
  return Response.json({ ok: true });
}
