'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { DEFAULT_AGENT_WORKFLOW } from '@/server/workflow-types';

type Definition = {
  id: string;
  name: string;
  version: number;
  status: string;
  updatedAt: string;
};

export function WorkflowList({
  definitions,
  agents,
}: {
  definitions: Definition[];
  agents: { id: string; name: string; workflowId: string | null }[];
}) {
  const router = useRouter();
  const [creating, setCreating] = useState(false);

  async function create() {
    setCreating(true);
    try {
      const res = await fetch('/api/workflows', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: `工作流 ${new Date().toLocaleString('zh-CN')}`,
          dsl: DEFAULT_AGENT_WORKFLOW,
        }),
      });
      const data = await res.json();
      if (res.ok && data.id) router.push(`/workflows/${data.id}`);
    } finally {
      setCreating(false);
    }
  }

  const boundBy = (id: string) => agents.filter((agent) => agent.workflowId === id);

  return (
    <div className="space-y-4">
      <div className="flex justify-end">
        <button
          type="button"
          onClick={() => void create()}
          disabled={creating}
          className="rounded-lg bg-zinc-900 px-3 py-1.5 text-xs text-white disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900"
        >
          {creating ? '创建中…' : '新建工作流'}
        </button>
      </div>

      {definitions.length === 0 ? (
        <p className="py-12 text-center text-sm text-zinc-400">还没有工作流，先新建一个。</p>
      ) : (
        <div className="grid gap-3 md:grid-cols-2">
          {definitions.map((item) => (
            <Link
              key={item.id}
              href={`/workflows/${item.id}`}
              className="rounded-xl border border-zinc-200 bg-white p-4 transition-colors hover:border-zinc-400 dark:border-zinc-800 dark:bg-zinc-900"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium">{item.name}</span>
                <span className="text-xs text-zinc-400">
                  {item.status === 'published' ? '已发布' : '草稿'} · v{item.version}
                </span>
              </div>
              <div className="mt-2 text-xs text-zinc-400">
                绑定智能体：{boundBy(item.id).map((agent) => agent.name).join('、') || '无'}
              </div>
              <div className="mt-1 text-[11px] text-zinc-300 dark:text-zinc-600">
                更新于 {new Date(item.updatedAt).toLocaleString('zh-CN')}
              </div>
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}
