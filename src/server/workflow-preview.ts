import { streamChat, type ChatTurn } from './ai/client.ts';
import { agentSettings, getAgent, listAgents } from './discussions.ts';
import {
  WORKFLOW_NODE_REGISTRY,
  type AgentWorkflowDsl,
  type AgentWorkflowNode,
  type AgentWorkflowNodeType,
} from './workflow-types.ts';
import { parseWorkflowDsl } from './workflow.ts';

export interface WorkflowPreviewStep {
  nodeId: string;
  nodeType: AgentWorkflowNodeType;
  branch: string;
  input: Record<string, unknown>;
  output: Record<string, unknown>;
  durationMs: number;
}

export interface WorkflowPreviewResult {
  answer: string;
  variables: Record<string, unknown>;
  steps: WorkflowPreviewStep[];
}

function readPath(root: unknown, path: string): unknown {
  let value: unknown = root;
  for (const key of path.split('.')) {
    if (!value || typeof value !== 'object') return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

function parseValue(raw: string): unknown {
  const text = raw.trim();
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (text === 'null') return null;
  if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    return text.slice(1, -1);
  }
  return text;
}

function interpolate(text: string, variables: Record<string, unknown>): string {
  return text.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_match, path: string) => {
    const value = path.startsWith('state.')
      ? readPath(variables.state, path.slice(6))
      : path.startsWith('vars.')
        ? readPath(variables, path.slice(5))
        : readPath(variables, path);
    return value === undefined || value === null ? '' : String(value);
  });
}

function evaluateExpression(expression: string, variables: Record<string, unknown>): boolean {
  const text = String(expression ?? '').trim();
  if (!text || text === 'true') return true;
  if (text === 'false') return false;
  const match = text.match(
    /^(state\.[\w.]+|vars\.[\w.]+)\s*(===|==|!==|!=|>=|<=|>|<)\s*(.+)$/,
  );
  if (!match) return false;
  const left =
    match[1].startsWith('state.')
      ? readPath(variables.state, match[1].slice(6))
      : readPath(variables, match[1].slice(5));
  const operator = match[2];
  const right = parseValue(match[3]);
  switch (operator) {
    case '===':
      return left === right;
    case '==':
      return String(left) === String(right);
    case '!==':
      return left !== right;
    case '!=':
      return String(left) !== String(right);
    case '>=':
      return Number(left) >= Number(right);
    case '<=':
      return Number(left) <= Number(right);
    case '>':
      return Number(left) > Number(right);
    case '<':
      return Number(left) < Number(right);
    default:
      return false;
  }
}

export async function runWorkflowPreview(input: {
  dsl: AgentWorkflowDsl;
  agentId?: string;
  inputs: Record<string, string>;
}): Promise<WorkflowPreviewResult> {
  const dsl = parseWorkflowDsl(input.dsl);
  const nodes = new Map(dsl.graph.nodes.map((node) => [node.id, node]));
  const outgoing = new Map<string, typeof dsl.graph.edges>();
  for (const edge of dsl.graph.edges) {
    const list = outgoing.get(edge.source) ?? [];
    list.push(edge);
    outgoing.set(edge.source, list);
  }

  const agentId = input.agentId || (await listAgents())[0]?.id;
  const agent = agentId ? await getAgent(agentId) : null;
  if (!agent) throw new Error('测试运行需要选择一个智能体');

  const variables: Record<string, unknown> = {
    state: { question: input.inputs.question ?? '', history: input.inputs.history ?? '' },
  };
  const steps: WorkflowPreviewStep[] = [];
  let answer = '';
  let currentId: string | null = dsl.graph.startNodeId;

  for (let iteration = 0; iteration < 200 && currentId; iteration += 1) {
    const node = nodes.get(currentId);
    if (!node) throw new Error(`节点不存在：${currentId}`);
    if (node.type === 'end') break;

    const startedAt = Date.now();
    let branch = 'next';
    let output: Record<string, unknown> = {};

    switch (node.type) {
      case 'start':
        output = { ...(variables.state as Record<string, unknown>) };
        break;
      case 'llm': {
        const prompt = interpolate(String(node.config?.prompt ?? ''), variables);
        const question = String((variables.state as Record<string, unknown>).question ?? '');
        const messages: ChatTurn[] = [
          { role: 'system', content: prompt || '请直接回答问题。' },
          { role: 'user', content: question },
        ];
        const result = await streamChat({
          settings: agentSettings(agent),
          messages,
          disableThinking: !agent.thinking,
          toolChoice: 'none',
          recordCalls: false,
        });
        output = { text: result.text };
        variables[node.id] = output;
        break;
      }
      case 'condition':
        branch = evaluateExpression(String(node.config?.expression ?? 'true'), variables)
          ? 'true'
          : 'false';
        output = { branch };
        break;
      case 'template': {
        const text = interpolate(String(node.config?.template ?? ''), variables);
        const key = String(node.config?.outputKey ?? node.id);
        output = { text };
        variables[key] = output;
        break;
      }
      case 'assigner': {
        let assignments: { key: string; value: unknown }[] = [];
        try {
          assignments = JSON.parse(
            interpolate(String(node.config?.assignments ?? '[]'), variables),
          ) as { key: string; value: unknown }[];
        } catch {
          assignments = [];
        }
        for (const item of assignments) {
          if (item?.key) variables[item.key] = item.value;
        }
        output = { assigned: assignments.length };
        break;
      }
      case 'code': {
        const text = interpolate(String(node.config?.template ?? ''), variables);
        const key = String(node.config?.outputKey ?? node.id);
        output = { result: text };
        variables[key] = output;
        break;
      }
      case 'question_classifier': {
        const query = interpolate(String(node.config?.query ?? '{{state.question}}'), variables);
        let classes: { id: string; keywords?: string[] }[] = [];
        try {
          classes = JSON.parse(
            interpolate(String(node.config?.classes ?? '[]'), variables),
          ) as { id: string; keywords?: string[] }[];
        } catch {
          classes = [];
        }
        const matched = classes.find((item) =>
          (item.keywords ?? []).some((keyword) => query.includes(keyword)),
        );
        branch = matched ? 'matched' : 'default';
        output = { class: matched?.id ?? 'default', question: query };
        variables[node.id] = output;
        break;
      }
      case 'parameter_extractor': {
        const query = interpolate(String(node.config?.query ?? '{{state.question}}'), variables);
        let parameters: { key: string; pattern: string }[] = [];
        try {
          parameters = JSON.parse(
            interpolate(String(node.config?.parameters ?? '[]'), variables),
          ) as { key: string; pattern: string }[];
        } catch {
          parameters = [];
        }
        for (const item of parameters) {
          try {
            const match = query.match(new RegExp(item.pattern));
            variables[item.key] = match?.[1] ?? match?.[0] ?? '';
          } catch {
            variables[item.key] = '';
          }
        }
        output = { extracted: parameters.length };
        break;
      }
      case 'http_request': {
        let headers: Record<string, string> = {};
        try {
          headers = JSON.parse(interpolate(String(node.config?.headers ?? '{}'), variables)) as Record<
            string,
            string
          >;
        } catch {
          headers = {};
        }
        const method = String(node.config?.method ?? 'GET').toUpperCase();
        const url = interpolate(String(node.config?.url ?? ''), variables);
        const body = interpolate(String(node.config?.body ?? ''), variables);
        const res = await fetch(url, {
          method,
          headers,
          body: method === 'GET' || method === 'DELETE' ? undefined : body,
        });
        const text = await res.text();
        output = { result: text, status: res.status };
        variables[node.id] = output;
        break;
      }
      case 'answer': {
        answer = interpolate(String(node.config?.answer ?? ''), variables);
        output = { answer };
        break;
      }
      case 'tool':
      case 'knowledge_retrieval':
      case 'loop_start':
      case 'loop_end':
        throw new Error(`测试运行暂不支持节点类型：${WORKFLOW_NODE_REGISTRY[node.type].label}`);
      default:
        throw new Error(`测试运行不支持节点类型：${node.type}`);
    }

    steps.push({
      nodeId: node.id,
      nodeType: node.type,
      branch,
      input: { ...(variables.state as Record<string, unknown>) },
      output,
      durationMs: Date.now() - startedAt,
    });

    const edges = outgoing.get(node.id) ?? [];
    const edge = edges.find((item) => (item.sourceHandle ?? 'next') === branch) ?? edges[0];
    if (!edge) break;
    currentId = edge.target;
  }

  if (!answer) {
    const lastLlm = [...steps].reverse().find((step) => step.nodeType === 'llm');
    answer = String((lastLlm?.output as { text?: string } | undefined)?.text ?? '');
  }

  return { answer, variables, steps };
}
