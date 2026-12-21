import Link from 'next/link';
import { connection } from 'next/server';
import { formatCount, getBookMeta, listBooks, listChapters } from '@/server/books';
import { BookCover, WorkspaceShell } from './workspace-shell';

export const instant = false;

function greeting(): string {
  const hour = new Date().getHours();
  if (hour < 5) return '夜深了，创作者。';
  if (hour < 11) return '早上好，创作者。';
  if (hour < 14) return '中午好，创作者。';
  if (hour < 18) return '下午好，创作者。';
  return '晚上好，创作者。';
}

function ToolCard({
  href,
  title,
  description,
}: {
  href: string | null;
  title: string;
  description: string;
}) {
  const inner = (
    <>
      <span className="text-sm font-medium">{title}</span>
      <span className="mt-1 text-[11px] leading-5 text-zinc-400 dark:text-zinc-500">
        {description}
      </span>
    </>
  );

  if (!href) {
    return (
      <div className="flex h-20 flex-col justify-center rounded-xl border border-zinc-200 px-3 opacity-50 dark:border-zinc-800">
        {inner}
      </div>
    );
  }

  return (
    <Link
      href={href}
      className="flex h-20 flex-col justify-center rounded-xl border border-zinc-200 px-3 transition-colors hover:border-zinc-300 hover:bg-zinc-50 dark:border-zinc-800 dark:hover:border-zinc-700 dark:hover:bg-zinc-900"
    >
      {inner}
    </Link>
  );
}

function QuickShelf({
  title,
  description,
  books,
  moreHref,
  moreLabel,
  emptyText,
}: {
  title: string;
  description: string;
  books: Awaited<ReturnType<typeof listBooks>>;
  moreHref: string;
  moreLabel: string;
  emptyText: string;
}) {
  return (
    <section className="home-card p-4 sm:p-5">
      <div className="mb-4 flex items-center justify-between gap-3">
        <div>
          <h2 className="home-serif text-base font-semibold text-zinc-900 dark:text-zinc-100">
            {title}
          </h2>
          <p className="mt-1 text-[11px] text-zinc-400">{description}</p>
        </div>
        <Link href={moreHref} className="home-small-button">
          {moreLabel}
        </Link>
      </div>

      {books.length === 0 ? (
        <div className="rounded-xl border border-dashed border-zinc-300 px-4 py-10 text-center text-sm text-zinc-400 dark:border-zinc-800 dark:text-zinc-500">
          {emptyText}
        </div>
      ) : (
        <ul className="grid gap-3 sm:grid-cols-2">
          {books.map((book) => (
            <li
              key={book.id}
              className="flex gap-3 rounded-xl border border-zinc-200 p-3 transition-colors hover:border-zinc-300 hover:bg-zinc-50 dark:border-zinc-800 dark:hover:border-zinc-700 dark:hover:bg-zinc-900"
            >
              <BookCover title={book.name} />
              <div className="flex min-w-0 flex-1 flex-col">
                <Link
                  href={`/books/${book.id}`}
                  className="truncate text-sm font-medium text-zinc-900 dark:text-zinc-100"
                >
                  {book.name}
                </Link>
                <p className="mt-1 truncate text-[11px] text-zinc-500 dark:text-zinc-400">
                  {book.author || '未署名作者'}
                </p>
                <p className="mt-2 text-[11px] text-zinc-400 dark:text-zinc-500">
                  {book.totalChapters} 章 · {formatCount(book.totalChars)}
                </p>
                <div className="mt-auto flex items-center justify-between pt-2 text-[11px]">
                  <span
                    className={
                      book.warningsCount > 0
                        ? 'text-amber-600 dark:text-amber-500'
                        : 'text-zinc-400'
                    }
                  >
                    {book.warningsCount > 0 ? `${book.warningsCount} 条告警` : '解析正常'}
                  </span>
                  <Link
                    href={`/books/${book.id}/chapters/1`}
                    className="text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100"
                  >
                    打开
                  </Link>
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export default async function Home() {
  await connection();
  const allBooks = await listBooks();
  const works = allBooks.filter((book) => book.bookType === 'work');
  const shelfBooks = allBooks.filter((book) => book.bookType === 'shelf');
  const workCards = works.slice(0, 2);
  const shelfCards = shelfBooks.slice(0, 2);

  const recentChapters = (
    await Promise.all(
      works.slice(0, 4).map(async (book) => {
        const chapters = await listChapters(book.id);
        const chapter = chapters[chapters.length - 1];
        if (!chapter) return null;
        return {
          bookId: book.id,
          idx: chapter.idx,
          title: chapter.title,
          chars: chapter.chars,
        };
      }),
    )
  ).filter((item): item is NonNullable<typeof item> => item !== null);

  const primaryBook = works[0] ?? shelfBooks[0] ?? null;
  const primaryChapters = primaryBook ? await listChapters(primaryBook.id) : [];
  const primaryIdx = primaryChapters[0]?.idx ?? 1;
  const primaryMeta = primaryBook ? await getBookMeta(primaryBook.id) : null;

  const totalChapters = works.reduce((sum, book) => sum + book.totalChapters, 0);
  const totalChars = works.reduce((sum, book) => sum + book.totalChars, 0);
  const warnings = shelfBooks.reduce((sum, book) => sum + book.warningsCount, 0);

  return (
    <WorkspaceShell active="home">
      <div className="mb-8 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="home-serif text-2xl font-semibold tracking-tight text-zinc-900 sm:text-3xl dark:text-zinc-50">
            {greeting()}
          </h1>
          <p className="mt-2 text-sm text-zinc-500 dark:text-zinc-400">
            沉住气，慢慢写。每一章都算数。
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Link href="/books" className="home-top-link">
            我的作品
          </Link>
          <Link href="/shelf" className="home-top-link">
            我的书架
          </Link>
          <Link href="/books/new" className="home-top-link">
            新建作品
          </Link>
        </div>
      </div>

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_320px]">
        <div className="flex min-w-0 flex-col gap-4">
          <QuickShelf
            title="我的作品"
            description="从零新建的小说"
            books={workCards}
            moreHref="/books"
            moreLabel="全部作品"
            emptyText="还没有新建小说。去「我的作品」创建一部。"
          />

          <QuickShelf
            title="我的书架"
            description="上传的书籍资料"
            books={shelfCards}
            moreHref="/shelf"
            moreLabel="全部书架"
            emptyText="书架里还没有上传的书籍资料。"
          />

          <section className="home-card p-4 sm:p-5">
            <h2 className="home-serif mb-4 text-base font-semibold text-zinc-900 dark:text-zinc-100">
              常用工具
            </h2>
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
              <ToolCard
                href={primaryBook ? `/books/${primaryBook.id}/chapters/${primaryIdx}` : null}
                title="进入写作"
                description="打开当前作品正文"
              />
              <ToolCard
                href={primaryBook ? `/books/${primaryBook.id}/compress` : null}
                title="批量压缩"
                description="选择一个或多个智能体"
              />
              <ToolCard href="/discussions" title="剧情讨论" description="多智能体异源碰撞" />
              <ToolCard href="/workflows" title="工作流编排" description="图形化配置智能体执行图" />
            </div>
          </section>
        </div>

        <div className="flex min-w-0 flex-col gap-4">
          <section className="home-card p-4 sm:p-5">
            <h2 className="home-serif text-base font-semibold text-zinc-900 dark:text-zinc-100">
              写作进度
            </h2>
            <div className="mt-4 grid grid-cols-2 gap-3">
              <div className="rounded-xl bg-zinc-50 p-3 dark:bg-zinc-950">
                <p className="text-[11px] text-zinc-400">总字数</p>
                <p className="mt-1 text-xl font-semibold tabular-nums text-zinc-900 dark:text-zinc-100">
                  {formatCount(totalChars)}
                </p>
              </div>
              <div className="rounded-xl bg-zinc-50 p-3 dark:bg-zinc-950">
                <p className="text-[11px] text-zinc-400">章节数</p>
                <p className="mt-1 text-xl font-semibold tabular-nums text-zinc-900 dark:text-zinc-100">
                  {totalChapters}
                </p>
              </div>
              <div className="rounded-xl bg-zinc-50 p-3 dark:bg-zinc-950">
                <p className="text-[11px] text-zinc-400">我的作品</p>
                <p className="mt-1 text-xl font-semibold tabular-nums text-zinc-900 dark:text-zinc-100">
                  {works.length}
                </p>
              </div>
              <div className="rounded-xl bg-zinc-50 p-3 dark:bg-zinc-950">
                <p className="text-[11px] text-zinc-400">解析告警</p>
                <p className="mt-1 text-xl font-semibold tabular-nums text-zinc-900 dark:text-zinc-100">
                  {warnings}
                </p>
              </div>
            </div>

            <Link
              href={
                primaryBook
                  ? `/books/${primaryBook.id}/chapters/${primaryIdx}`
                  : '/books/new'
              }
              className="mt-4 flex h-10 items-center justify-center rounded-xl bg-zinc-900 text-xs font-medium text-white transition-colors hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300"
            >
              {primaryBook ? '进入写作模式' : '创建第一部作品'}
            </Link>

            {primaryMeta && (
              <p className="mt-3 text-center text-[11px] text-zinc-400">
                当前：{primaryMeta.name}
              </p>
            )}
          </section>

          <section className="home-card min-h-64 flex-1 p-4 sm:p-5">
            <h2 className="home-serif text-base font-semibold text-zinc-900 dark:text-zinc-100">
              最近更新
            </h2>
            {recentChapters.length === 0 ? (
              <p className="mt-6 text-center text-xs text-zinc-400">还没有章节记录</p>
            ) : (
              <ul className="mt-3 flex flex-col gap-1">
                {recentChapters.map((item) => (
                  <li key={`${item.bookId}-${item.idx}`}>
                    <Link
                      href={`/books/${item.bookId}/chapters/${item.idx}`}
                      className="flex items-center gap-2 rounded-lg px-2 py-2 text-xs transition-colors hover:bg-zinc-50 dark:hover:bg-zinc-900"
                    >
                      <span className="min-w-0 flex-1 truncate text-zinc-700 dark:text-zinc-300">
                        {item.title}
                      </span>
                      <span className="shrink-0 text-[10px] text-zinc-400">
                        {item.chars} 字
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      </div>
    </WorkspaceShell>
  );
}
