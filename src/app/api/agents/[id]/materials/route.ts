import { getBookMeta } from '@/server/books';
import { decodeTextFile } from '@/server/text-file';
import { buildBookExport, parseChapterSelection } from '@/server/export';
import {
  addAgentPrivateFile,
  deleteAgentPinnedMaterial,
  getAgent,
  pinAgentFile,
} from '@/server/discussions';

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  if (!(await getAgent(id))) {
    return Response.json({ error: '智能体不存在' }, { status: 404 });
  }

  try {
    const formData = await request.formData();
    const source = String(formData.get('source') ?? 'upload');

    if (source === 'file') {
      const fileId = String(formData.get('fileId') ?? '').trim();
      if (!fileId) return Response.json({ error: '缺少资料编号' }, { status: 400 });

      const saved = await pinAgentFile(id, fileId);
      if (!saved) return Response.json({ error: '私有资料不存在' }, { status: 404 });
      return Response.json(saved);
    }

    if (source === 'book') {
      const bookId = String(formData.get('bookId') ?? '').trim();
      const editionRaw = String(formData.get('edition') ?? 'original').trim();
      const chapterRaw = String(formData.get('chapters') ?? '').trim();
      const edition = editionRaw === 'compressed' ? 'compressed' : 'original';

      if (!bookId) return Response.json({ error: '缺少书籍编号' }, { status: 400 });

      const book = await getBookMeta(bookId);
      if (!book) return Response.json({ error: '书籍不存在' }, { status: 404 });

      let chapterSelection: number[] | null = null;
      try {
        chapterSelection = parseChapterSelection(chapterRaw, book.totalChapters);
      } catch (err) {
        return Response.json(
          { error: err instanceof Error ? err.message : '章节选择无效' },
          { status: 400 },
        );
      }

      const exported = buildBookExport(book, edition, chapterSelection);
      if (!exported.text.trim() || exported.exported === 0) {
        return Response.json({ error: '所选版本/章节没有正文' }, { status: 400 });
      }

      const suffix = edition === 'compressed' ? '浓缩版' : '原文版';
      const chapterSuffix = chapterSelection ? `（${chapterSelection.length}章）` : '';
      const saved = await addAgentPrivateFile({
        agentId: id,
        name: `${book.name} · ${suffix}${chapterSuffix}`,
        content: exported.text,
        sourceType: 'book',
        sourceBookId: book.id,
        edition,
        chapterSelection: chapterRaw || null,
      });
      return Response.json(saved);
    }

    const file = formData.get('file');
    if (!(file instanceof File)) {
      return Response.json({ error: '没有收到文件' }, { status: 400 });
    }
    if (file.size > 30 * 1024 * 1024) {
      return Response.json({ error: '文件超过 30 MB 上限' }, { status: 400 });
    }

    const content = decodeTextFile(await file.arrayBuffer());
    if (!content.trim()) {
      return Response.json({ error: '文件内容为空' }, { status: 400 });
    }

    const saved = await addAgentPrivateFile({
      agentId: id,
      name: file.name || '未命名资料.txt',
      content,
      sourceType: 'upload',
    });
    return Response.json(saved);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return Response.json({ error: message }, { status: 500 });
  }
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const url = new URL(request.url);
  const materialId = url.searchParams.get('materialId') ?? '';
  if (!materialId) {
    return Response.json({ error: '缺少资料编号' }, { status: 400 });
  }

  await deleteAgentPinnedMaterial(id, materialId);
  return Response.json({ ok: true });
}
