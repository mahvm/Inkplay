import { connection } from 'next/server';
import { getDiscussion, loadDiscussionPage } from '@/server/discussions';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  await connection();
  const { id } = await params;
  if (!(await getDiscussion(id))) {
    return Response.json({ error: '讨论不存在' }, { status: 404 });
  }

  const url = new URL(request.url);
  const beforeRaw = url.searchParams.get('before');
  const limitRaw = Number(url.searchParams.get('limit') ?? 30);
  const limit = Number.isFinite(limitRaw)
    ? Math.max(1, Math.min(50, Math.floor(limitRaw)))
    : 30;

  let beforeCursorId: number | undefined;
  if (beforeRaw) {
    if (!/^\d+$/.test(beforeRaw)) {
      return Response.json({ error: '游标格式错误' }, { status: 400 });
    }
    beforeCursorId = Number(beforeRaw);
  }

  const page = await loadDiscussionPage(id, { limit, beforeCursorId });
  return Response.json(page);
}
