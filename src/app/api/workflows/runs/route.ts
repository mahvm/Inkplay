import { connection } from 'next/server';
import { listWorkflowRuns } from '@/server/workflow';

export async function GET() {
  await connection();
  return Response.json({ runs: await listWorkflowRuns() });
}
