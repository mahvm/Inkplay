import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export interface AgentManifestChunk {
  id: string;
  path: string;
  start: number;
  end: number;
  chars: number;
}

export interface AgentManifestFile {
  id: string;
  name: string;
  chars: number;
  size: number;
  createdAt: string;
  path: string;
  chunks: AgentManifestChunk[];
}

export interface AgentManifest {
  version: 1;
  agentId: string;
  updatedAt: string;
  files: AgentManifestFile[];
}

export interface AgentHistoryEvent {
  key: string;
  messageId: number;
  sessionId: string;
  turnNo: number | null;
  role: string;
  agentId: string | null;
  agentName: string;
  content: string;
  status: string;
  createdAt: string;
}

const CHUNK_CHARS = 8000;

function agentDataRoot(): string {
  return process.env.DISCUSSION_AGENT_DATA_DIR
    ? path.resolve(process.env.DISCUSSION_AGENT_DATA_DIR)
    : path.join(process.cwd(), 'data', 'agents');
}

function assertAgentId(agentId: string): void {
  if (!/^[0-9a-f]{16}$/.test(agentId)) throw new Error('智能体编号无效');
}

export function agentDirectory(agentId: string): string {
  assertAgentId(agentId);
  return path.join(agentDataRoot(), agentId);
}

export function agentManifestPath(agentId: string): string {
  return path.join(agentDirectory(agentId), 'manifest.json');
}

export function agentHistoryDir(agentId: string): string {
  return path.join(agentDirectory(agentId), 'history');
}

export function agentHistoryPath(agentId: string, sessionId: string): string {
  if (!/^[0-9a-f]{16}$/.test(sessionId)) throw new Error('讨论编号无效');
  return path.join(agentHistoryDir(agentId), `${sessionId}.jsonl`);
}

function resolveInside(root: string, relativePath: string): string {
  const target = path.resolve(root, relativePath);
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new Error('路径越界');
  }
  return target;
}

async function readSafeText(root: string, relativePath: string): Promise<string> {
  const target = resolveInside(root, relativePath);
  const stat = await fs.lstat(target);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('资料不可用');
  return fs.readFile(target, 'utf8');
}

async function writeSafeText(
  root: string,
  relativePath: string,
  content: string,
): Promise<void> {
  const target = resolveInside(root, relativePath);
  await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  await fs.writeFile(target, content, { encoding: 'utf8', mode: 0o600 });
}

export async function ensureAgentDirectory(agentId: string): Promise<void> {
  const root = agentDirectory(agentId);
  await fs.mkdir(path.join(root, 'files'), { recursive: true, mode: 0o700 });
  await fs.mkdir(path.join(root, 'chunks'), { recursive: true, mode: 0o700 });
  await fs.mkdir(path.join(root, 'history'), { recursive: true, mode: 0o700 });
  await fs.chmod(root, 0o700);

  const manifestPath = agentManifestPath(agentId);
  try {
    await fs.access(manifestPath);
  } catch {
    const manifest: AgentManifest = {
      version: 1,
      agentId,
      updatedAt: new Date().toISOString(),
      files: [],
    };
    await writeManifest(agentId, manifest);
  }
}

async function readManifest(agentId: string): Promise<AgentManifest> {
  const root = agentDirectory(agentId);
  const raw = await readSafeText(root, 'manifest.json');
  const parsed = JSON.parse(raw) as AgentManifest;
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.files)) {
    throw new Error('资料索引损坏');
  }
  return parsed;
}

async function writeManifest(agentId: string, manifest: AgentManifest): Promise<void> {
  const root = agentDirectory(agentId);
  const target = resolveInside(root, 'manifest.json');
  const tmp = `${target}.tmp-${randomBytes(4).toString('hex')}`;
  await fs.writeFile(tmp, JSON.stringify(manifest, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
  });
  await fs.rename(tmp, target);
}

export async function listManifestFiles(agentId: string): Promise<AgentManifestFile[]> {
  await ensureAgentDirectory(agentId);
  const manifest = await readManifest(agentId);
  return manifest.files;
}

export async function addAgentFileToDirectory(input: {
  agentId: string;
  id: string;
  name: string;
  content: string;
  bytes: number;
  createdAt: string;
}): Promise<void> {
  await ensureAgentDirectory(input.agentId);
  const root = agentDirectory(input.agentId);
  const manifest = await readManifest(input.agentId);

  if (manifest.files.some((file) => file.id === input.id)) return;

  const filePath = `files/${input.id}.txt`;
  await writeSafeText(root, filePath, input.content);

  const chunks: AgentManifestChunk[] = [];
  for (let start = 0, index = 1; start < input.content.length; start += CHUNK_CHARS, index += 1) {
    const end = Math.min(input.content.length, start + CHUNK_CHARS);
    const chunkId = `${input.id}-${String(index).padStart(4, '0')}`;
    const chunkPath = `chunks/${chunkId}.txt`;
    const text = input.content.slice(start, end);
    await writeSafeText(root, chunkPath, text);
    chunks.push({
      id: chunkId,
      path: chunkPath,
      start,
      end,
      chars: text.length,
    });
  }

  manifest.files.push({
    id: input.id,
    name: input.name,
    chars: input.content.length,
    size: input.bytes,
    createdAt: input.createdAt,
    path: filePath,
    chunks,
  });
  manifest.updatedAt = new Date().toISOString();
  await writeManifest(input.agentId, manifest);
}

export async function removeAgentFileFromDirectory(
  agentId: string,
  fileId: string,
): Promise<void> {
  await ensureAgentDirectory(agentId);
  const root = agentDirectory(agentId);
  const manifest = await readManifest(agentId);
  const file = manifest.files.find((item) => item.id === fileId);
  if (!file) return;

  for (const relativePath of [file.path, ...file.chunks.map((chunk) => chunk.path)]) {
    const target = resolveInside(root, relativePath);
    await fs.rm(target, { force: true });
  }

  manifest.files = manifest.files.filter((item) => item.id !== fileId);
  manifest.updatedAt = new Date().toISOString();
  await writeManifest(agentId, manifest);
}

export async function removeAgentDirectory(agentId: string): Promise<void> {
  const root = agentDirectory(agentId);
  await fs.rm(root, { recursive: true, force: true });
}

export async function appendAgentHistoryEvents(
  agentIds: string[],
  input: Omit<AgentHistoryEvent, 'key'>,
): Promise<void> {
  if (agentIds.length === 0) return;

  const event: AgentHistoryEvent = {
    ...input,
    key: `${input.messageId}:${input.status}`,
  };
  const line = JSON.stringify(event) + '\n';

  for (const agentId of agentIds) {
    await ensureAgentDirectory(agentId);
    const target = agentHistoryPath(agentId, input.sessionId);

    let existing = '';
    try {
      existing = await readSafeText(agentHistoryDir(agentId), path.basename(target));
    } catch {
      existing = '';
    }

    if (
      existing
        .split('\n')
        .filter(Boolean)
        .some((row) => {
          try {
            return (JSON.parse(row) as AgentHistoryEvent).key === event.key;
          } catch {
            return false;
          }
        })
    ) {
      continue;
    }

    await fs.appendFile(target, line, { encoding: 'utf8', mode: 0o600 });
  }
}

export async function readAgentHistoryEvents(
  agentId: string,
  sessionId: string,
): Promise<AgentHistoryEvent[]> {
  await ensureAgentDirectory(agentId);
  const root = agentHistoryDir(agentId);
  const relativePath = path.basename(agentHistoryPath(agentId, sessionId));

  let raw = '';
  try {
    raw = await readSafeText(root, relativePath);
  } catch {
    return [];
  }

  return raw
    .split('\n')
    .filter(Boolean)
    .flatMap((line) => {
      try {
        const item = JSON.parse(line) as AgentHistoryEvent;
        return item && typeof item.key === 'string' ? [item] : [];
      } catch {
        return [];
      }
    });
}

export async function deleteAgentHistory(agentId: string, sessionId: string): Promise<void> {
  const target = agentHistoryPath(agentId, sessionId);
  await fs.rm(target, { force: true });
}

export async function readAgentFileText(agentId: string, fileId: string): Promise<string> {
  const root = agentDirectory(agentId);
  const manifest = await readManifest(agentId);
  const file = manifest.files.find((item) => item.id === fileId);
  if (!file) throw new Error('资料不存在');
  return readSafeText(root, file.path);
}

export async function readAgentChunk(agentId: string, chunkId: string): Promise<{
  text: string;
  fileId: string;
  start: number;
  end: number;
}> {
  const root = agentDirectory(agentId);
  const manifest = await readManifest(agentId);

  for (const file of manifest.files) {
    const chunk = file.chunks.find((item) => item.id === chunkId);
    if (!chunk) continue;
    const text = await readSafeText(root, chunk.path);
    return { text, fileId: file.id, start: chunk.start, end: chunk.end };
  }

  throw new Error('chunk 不存在');
}

export async function readAgentFileRange(
  agentId: string,
  fileId: string,
  start: number,
  length: number,
): Promise<{ text: string; fileId: string; start: number; end: number; chunkIds: string[] }> {
  const root = agentDirectory(agentId);
  const manifest = await readManifest(agentId);
  const file = manifest.files.find((item) => item.id === fileId);
  if (!file) throw new Error('资料不存在');

  const from = Math.max(0, Math.min(file.chars, Math.floor(start)));
  const to = Math.min(file.chars, from + Math.max(1, Math.floor(length)));
  let text = '';
  const chunkIds: string[] = [];

  for (const chunk of file.chunks) {
    if (chunk.end <= from || chunk.start >= to) continue;
    const chunkText = await readSafeText(root, chunk.path);
    const localStart = Math.max(0, from - chunk.start);
    const localEnd = Math.min(chunkText.length, to - chunk.start);
    text += chunkText.slice(localStart, localEnd);
    chunkIds.push(chunk.id);
    if (text.length >= to - from) break;
  }

  return { text, fileId: file.id, start: from, end: from + text.length, chunkIds };
}
