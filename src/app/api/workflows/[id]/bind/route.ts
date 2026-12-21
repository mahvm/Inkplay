import { connection } from 'next/server';
import { setAgentWorkflow } from '@/server/workflow';

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  await connection();
  const { id } = await params;
  const body = (await request.json()) as { agentId?: string; unbind?: boolean };
  const agentId = String(body.agentId ?? '').trim();
  if (!agentId) return Response.json({ error: '缺少智能体编号' }, { status: 400 });
  await setAgentWorkflow(agentId, body.unbind ? null : id);
  return Response.json({ ok: true });
}
