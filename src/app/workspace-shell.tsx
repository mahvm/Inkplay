import type { ReactNode } from 'react';
import Link from 'next/link';

export function BookCover({ title }: { title: string }) {
  return (
    <div className="flex h-20 w-14 shrink-0 items-center justify-center overflow-hidden rounded-md border border-zinc-200 bg-zinc-100 px-2 dark:border-zinc-800 dark:bg-zinc-900">
      <span className="text-[11px] leading-4 text-zinc-500 [writing-mode:vertical-rl] dark:text-zinc-400">
        {title.slice(0, 12)}
      </span>
    </div>
  );
}

export function WorkspaceShell({
  active,
  children,
}: {
  active: 'home' | 'works' | 'shelf' | 'stats' | 'settings';
  children: ReactNode;
}) {
  return (
    <div className="home-bg flex min-h-full flex-1">
      <aside className="sticky top-0 hidden h-screen w-60 shrink-0 flex-col border-r border-zinc-200/80 px-4 py-6 lg:flex dark:border-zinc-800/80">
        <div className="mb-8 flex items-center gap-3 px-2">
          <div className="home-serif flex size-10 items-center justify-center rounded-xl border border-zinc-300 text-lg font-semibold text-zinc-700 dark:border-zinc-700 dark:text-zinc-200">
            墨
          </div>
          <div>
            <p className="home-serif text-lg font-semibold leading-none text-zinc-900 dark:text-zinc-100">
              墨戏
            </p>
            <p className="mt-1 text-[10px] tracking-[0.18em] text-zinc-400">INKPLAY STUDIO</p>
          </div>
        </div>

        <nav className="flex flex-col gap-1">
          <Link href="/" className={active === 'home' ? 'home-nav active' : 'home-nav'}>
            首页
          </Link>
          <Link href="/books" className={active === 'works' ? 'home-nav active' : 'home-nav'}>
            我的作品
          </Link>
          <Link href="/shelf" className={active === 'shelf' ? 'home-nav active' : 'home-nav'}>
            我的书架
          </Link>
          <Link href="/stats" className={active === 'stats' ? 'home-nav active' : 'home-nav'}>
            码字统计
          </Link>
          <Link href="/discussions" className="home-nav">
            剧情讨论
          </Link>
          <Link href="/workflows" className="home-nav">
            工作流编排
          </Link>
        </nav>

        <div className="my-5 h-px bg-zinc-200/70 dark:bg-zinc-800/70" />

        <nav className="flex flex-col gap-1">
          <Link href="/discussions/agents" className="home-nav">
            智能体管理
          </Link>
          <Link
            href="/settings"
            className={active === 'settings' ? 'home-nav active' : 'home-nav'}
          >
            设置
          </Link>
        </nav>

        <div className="mt-auto px-2 text-[11px] leading-5 text-zinc-400 dark:text-zinc-600">
          墨戏 · 本地写作工作台
        </div>
      </aside>

      <main className="min-w-0 flex-1 px-4 py-8 sm:px-6 lg:px-8 lg:py-10">
        <div className="mb-5 flex items-center justify-between lg:hidden">
          <Link href="/" className="home-serif text-lg font-semibold text-zinc-900 dark:text-zinc-100">
            墨戏
          </Link>
          <div className="flex gap-2">
            <Link href="/books" className="home-top-link">
              作品
            </Link>
            <Link href="/shelf" className="home-top-link">
              书架
            </Link>
            <Link href="/stats" className="home-top-link">
              统计
            </Link>
            <Link href="/settings" className="home-top-link">
              设置
            </Link>
            <Link href="/books/new" className="home-top-link">
              新建
            </Link>
          </div>
        </div>
        {children}
      </main>
    </div>
  );
}
