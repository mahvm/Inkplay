'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import {
  addMember,
  appendSystemNotice,
  createAgent,
  createDiscussion,
  deleteAgent,
  deleteDiscussion,
  getAgent,
  removeMember,
  setMemberMuted,
  updateAgent,
  type DiscussionAgent,
} from './discussions.ts';

export type AgentState = { error?: string; ok?: boolean } | null;

function parseAgentForm(formData: FormData) {
  const name = String(formData.get('name') ?? '').trim();
  const description = String(formData.get('description') ?? '').trim();
  const skills = String(formData.get('skills') ?? '').trim();
  const baseUrl = String(formData.get('baseUrl') ?? '').trim();
  const model = String(formData.get('model') ?? '').trim();
  const apiKey = String(formData.get('apiKey') ?? '').trim();
  const clearKey = formData.get('clearKey') === 'on';
  const contextBudget = Number(formData.get('contextBudget') ?? 24000);
  const modelContextLimitRaw = String(formData.get('modelContextLimit') ?? '').trim();
  const modelContextLimit = modelContextLimitRaw ? Number(modelContextLimitRaw) : null;
  const modelContextSource = String(formData.get('modelContextSource') ?? 'manual');
  const maxOutputTokensRaw = String(formData.get('maxOutputTokens') ?? '-1').trim();
  const maxOutputTokens = Number(maxOutputTokensRaw);
  const thinking = formData.get('thinking') === 'on';
  const searchEnabled = formData.get('searchEnabled') === 'on';
  const searchProvider = String(formData.get('searchProvider') ?? 'none').trim().toLowerCase();
  const searchEndpoint = String(formData.get('searchEndpoint') ?? '').trim();
  const searchApiKey = String(formData.get('searchApiKey') ?? '').trim();
  const clearSearchKey = formData.get('clearSearchKey') === 'on';
  const searchMaxResults = Number(formData.get('searchMaxResults') ?? 5);
  const toolAllowlist = String(formData.get('toolAllowlist') ?? '')
    .split(/[，,]/)
    .map((item) => item.trim())
    .filter(Boolean);
  const toolMaxRounds = Number(formData.get('toolMaxRounds') ?? 8);
  const toolMaxCalls = Number(formData.get('toolMaxCalls') ?? 20);
  const toolRepeatNoteAt = Number(formData.get('toolRepeatNoteAt') ?? 3);
  const toolRepeatStopAt = Number(formData.get('toolRepeatStopAt') ?? 5);
  const toolFinalizationAttempts = Number(formData.get('toolFinalizationAttempts') ?? 2);
  const toolWebTimeoutMs = Number(formData.get('toolWebTimeoutMs') ?? 30000);

  const toolPolicy = {
    allowlist: toolAllowlist,
    maxRounds: toolMaxRounds,
    maxCalls: toolMaxCalls,
    repeatNoteAt: toolRepeatNoteAt,
    repeatStopAt: toolRepeatStopAt,
    finalizationAttempts: toolFinalizationAttempts,
    webTimeoutMs: toolWebTimeoutMs,
  };

  return {
    name,
    description,
    skills,
    baseUrl,
    model,
    apiKey,
    clearKey,
    contextBudget,
    modelContextLimit,
    modelContextSource,
    maxOutputTokens,
    thinking,
    searchEnabled,
    searchProvider,
    searchEndpoint,
    searchApiKey,
    clearSearchKey,
    searchMaxResults,
    toolPolicy,
  };
}

function validateAgentForm(parsed: ReturnType<typeof parseAgentForm>): string | null {
  if (!parsed.name) return '智能体名称不能为空';
  if (!/^https?:\/\//.test(parsed.baseUrl)) return '接口地址必须以 http:// 或 https:// 开头';
  if (!parsed.model) return '模型名不能为空';
  if (
    !Number.isInteger(parsed.contextBudget) ||
    parsed.contextBudget < 2000 ||
    parsed.contextBudget > 2_000_000
  ) {
    return '上下文预算需在 2000–2000000 之间';
  }
  if (
    parsed.modelContextLimit !== null &&
    (!Number.isInteger(parsed.modelContextLimit) ||
      parsed.modelContextLimit < 2000 ||
      parsed.modelContextLimit > 2_000_000)
  ) {
    return '模型上下文上限需在 2000–2000000 之间';
  }
  if (!['known', 'probe', 'manual'].includes(parsed.modelContextSource)) {
    return '模型上下文来源无效';
  }
  if (
    !Number.isInteger(parsed.maxOutputTokens) ||
    (parsed.maxOutputTokens !== -1 &&
      (parsed.maxOutputTokens < 256 || parsed.maxOutputTokens > 65536))
  ) {
    return '最大输出填 -1 表示不限制，或填 256–65536';
  }
  if (!['none', 'searxng', 'tavily', 'serper', 'serpapi'].includes(parsed.searchProvider)) {
    return '搜索服务只支持 none、searxng、tavily、serper、serpapi';
  }
  if (parsed.searchEnabled && parsed.searchProvider !== 'none') {
    if (
      parsed.searchEndpoint &&
      !/^https?:\/\//.test(parsed.searchEndpoint)
    ) {
      return '搜索 API 地址必须以 http:// 或 https:// 开头';
    }
    if (parsed.searchProvider !== 'searxng' && !parsed.searchApiKey) {
      return '当前搜索服务需要填写 API Key；SearXNG 可以不填';
    }
  }
  if (
    !Number.isInteger(parsed.searchMaxResults) ||
    parsed.searchMaxResults < 1 ||
    parsed.searchMaxResults > 20
  ) {
    return '搜索结果条数需在 1–20 之间';
  }

  const allowedTools = new Set([
    'list_worker_files',
    'read_worker_file',
    'search_worker_files',
    'search_discussion_history',
    'web_fetch',
    'web_search',
  ]);
  if (parsed.toolPolicy.allowlist.some((name) => !allowedTools.has(name))) {
    return '工具白名单只能包含：list_worker_files、read_worker_file、search_worker_files、search_discussion_history、web_fetch、web_search';
  }
  const policy = parsed.toolPolicy;
  if (!Number.isInteger(policy.maxRounds) || policy.maxRounds < 2 || policy.maxRounds > 50) {
    return '工具轮次需在 2–50 之间';
  }
  if (!Number.isInteger(policy.maxCalls) || policy.maxCalls < 4 || policy.maxCalls > 200) {
    return '工具调用次数需在 4–200 之间';
  }
  if (!Number.isInteger(policy.repeatNoteAt) || policy.repeatNoteAt < 2 || policy.repeatNoteAt > 10) {
    return '重复提醒次数需在 2–10 之间';
  }
  if (!Number.isInteger(policy.repeatStopAt) || policy.repeatStopAt < 3 || policy.repeatStopAt > 50) {
    return '重复阻断次数需在 3–50 之间';
  }
  if (policy.repeatStopAt <= policy.repeatNoteAt) {
    return '重复阻断次数必须大于重复提醒次数';
  }
  if (
    !Number.isInteger(policy.finalizationAttempts) ||
    policy.finalizationAttempts < 1 ||
    policy.finalizationAttempts > 4
  ) {
    return '最终化尝试次数需在 1–4 之间';
  }
  if (
    !Number.isInteger(policy.webTimeoutMs) ||
    policy.webTimeoutMs < 1000 ||
    policy.webTimeoutMs > 120000
  ) {
    return '联网工具超时需在 1000–120000ms 之间';
  }

  return null;
}

export async function createAgentAction(
  _prev: AgentState,
  formData: FormData,
): Promise<AgentState> {
  const parsed = parseAgentForm(formData);
  const error = validateAgentForm(parsed);
  if (error) return { error };

  const agent = await createAgent({
    name: parsed.name,
    description: parsed.description,
    skills: parsed.skills,
    baseUrl: parsed.baseUrl,
    model: parsed.model,
    apiKey: parsed.apiKey || null,
    contextBudget: parsed.contextBudget,
    modelContextLimit: parsed.modelContextLimit,
    modelContextSource: parsed.modelContextSource as DiscussionAgent['modelContextSource'],
    maxOutputTokens: parsed.maxOutputTokens,
    thinking: parsed.thinking,
    searchEnabled: parsed.searchEnabled,
    searchProvider: parsed.searchProvider,
    searchEndpoint: parsed.searchEndpoint,
    searchApiKey: parsed.searchApiKey || null,
    searchMaxResults: parsed.searchMaxResults,
    toolPolicy: parsed.toolPolicy,
  });

  revalidatePath('/discussions/agents');
  revalidatePath('/discussions');
  redirect(`/discussions/agents/${agent.id}`);
}

export async function updateAgentAction(
  _prev: AgentState,
  formData: FormData,
): Promise<AgentState> {
  const id = String(formData.get('id') ?? '').trim();
  const parsed = parseAgentForm(formData);
  const error = validateAgentForm(parsed);
  if (error) return { error };
  if (!id) return { error: '缺少智能体编号' };

  const existingKey = String(formData.get('existingKey') ?? '');
  const finalKey = parsed.apiKey ? parsed.apiKey : parsed.clearKey ? null : existingKey || null;
  const existingSearchKey = String(formData.get('existingSearchKey') ?? '');
  const finalSearchKey = parsed.searchApiKey
    ? parsed.searchApiKey
    : parsed.clearSearchKey
      ? null
      : existingSearchKey || null;
  const existing = await getAgent(id);
  if (!existing) return { error: '智能体不存在' };

  await updateAgent(id, {
    name: parsed.name,
    description: parsed.description,
    skills: parsed.skills,
    baseUrl: parsed.baseUrl,
    model: parsed.model,
    apiKey: finalKey,
    contextBudget: parsed.contextBudget,
    modelContextLimit: parsed.modelContextLimit,
    modelContextSource: parsed.modelContextSource as DiscussionAgent['modelContextSource'],
    maxOutputTokens: parsed.maxOutputTokens,
    thinking: parsed.thinking,
    searchEnabled: parsed.searchEnabled,
    searchProvider: parsed.searchProvider,
    searchEndpoint: parsed.searchEndpoint,
    searchApiKey: finalSearchKey,
    searchMaxResults: parsed.searchMaxResults,
    pinnedMaterials: existing.pinnedMaterials,
    toolPolicy: parsed.toolPolicy,
  });

  revalidatePath('/discussions/agents');
  revalidatePath('/discussions');
  return { ok: true };
}

export async function removeAgentAction(formData: FormData): Promise<void> {
  const id = String(formData.get('id') ?? '').trim();
  if (id) await deleteAgent(id);
  revalidatePath('/discussions/agents');
  revalidatePath('/discussions');
  redirect('/discussions/agents');
}

export async function createDiscussionAction(formData: FormData): Promise<void> {
  const title = String(formData.get('title') ?? '').trim() || '未命名讨论';
  const session = await createDiscussion(title);
  redirect(`/discussions/${session.id}`);
}

export async function removeDiscussionAction(formData: FormData): Promise<void> {
  const id = String(formData.get('id') ?? '').trim();
  if (id) await deleteDiscussion(id);
  revalidatePath('/discussions');
}

export async function toggleMuteAction(formData: FormData): Promise<void> {
  const sessionId = String(formData.get('sessionId') ?? '').trim();
  const agentId = String(formData.get('agentId') ?? '').trim();
  const muted = formData.get('muted') === 'on';
  if (sessionId && agentId) {
    await setMemberMuted(sessionId, agentId, muted);
    const agent = await getAgent(agentId);
    await appendSystemNotice(
      sessionId,
      muted
        ? `用户已将「${agent?.name ?? agentId}」静音：他不会回复，其他成员也不要继续要求他发言。`
        : `用户已解除「${agent?.name ?? agentId}」的静音：从下一轮起他可以正常发言。`,
    );
  }
  revalidatePath(`/discussions/${sessionId}`);
}

export async function addMemberAction(formData: FormData): Promise<void> {
  const sessionId = String(formData.get('sessionId') ?? '').trim();
  const agentId = String(formData.get('agentId') ?? '').trim();
  if (sessionId && agentId) await addMember(sessionId, agentId);
  revalidatePath(`/discussions/${sessionId}`);
}

export async function removeMemberAction(formData: FormData): Promise<void> {
  const sessionId = String(formData.get('sessionId') ?? '').trim();
  const agentId = String(formData.get('agentId') ?? '').trim();
  if (sessionId && agentId) await removeMember(sessionId, agentId);
  revalidatePath(`/discussions/${sessionId}`);
}
