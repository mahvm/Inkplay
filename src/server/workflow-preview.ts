import { streamChat, type ChatTurn } from './ai/client.ts';
import type { AiUsage } from './ai/types.ts';
import { agentSettings, getAgent, listAgents } from './discussions.ts';
import {
  WORKFLOW_NODE_REGISTRY,
  type AgentWorkflowDsl,
  type AgentWorkflowNode,
  type AgentWorkflowNodeType,
  type WorkflowErrorStrategy,
  type WorkflowRetryConfig,
} from './workflow-types.ts';
import { parseWorkflowDsl } from './workflow.ts';
import {
  applyOutputDeclarations,
  evaluateWorkflowExpression,
  interpolateWorkflowTemplate,
  parseWorkflowLiteral,
  readWorkflowPath,
  renderWorkflowJinja,
  resolveInputBindings,
} from './workflow-variables.ts';

export interface WorkflowPreviewStep {
  nodeId: string;
  nodeType: AgentWorkflowNodeType;
  branch: string;
  input: Record<string, unknown>;
  output: Record<string, unknown>;
  durationMs: number;
  tokens?: number;
  reasoning?: string;
  status: 'success' | 'error';
}

export interface WorkflowPreviewResult {
  answer: string;
  reasoning: string;
  variables: Record<string, unknown>;
  steps: WorkflowPreviewStep[];
  usage: AiUsage;
  durationMs: number;
  startedAt: string;
}

const readPath = readWorkflowPath;
const interpolate = interpolateWorkflowTemplate;
const evaluateExpression = evaluateWorkflowExpression;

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

  const startNode = dsl.graph.nodes.find((node) => node.id === dsl.graph.startNodeId);
  const declaredInputs = Array.isArray(startNode?.config?.inputs)
    ? (startNode?.config?.inputs as { name?: string }[])
    : [];
  const stateValues: Record<string, string> = { ...input.inputs };
  stateValues.question =
    stateValues.question ?? String(input.inputs[declaredInputs[0]?.name ?? ''] ?? '');
  stateValues.history = stateValues.history ?? '';

  const variables: Record<string, unknown> = {
    state: stateValues,
    [startNode?.id ?? 'start']: { ...stateValues },
    env: Object.fromEntries(
      (dsl.environment_variables ?? []).map((variable) => [
        variable.name,
        parseWorkflowLiteral(variable.value),
      ]),
    ),
  };
  const steps: WorkflowPreviewStep[] = [];
  const runStartedAt = new Date().toISOString();
  const runStartedMs = Date.now();
  const usage: AiUsage = {};
  let reasoning = '';
  let stepTokens = 0;
  let stepReasoning = '';
  let stepStatus: WorkflowPreviewStep['status'] = 'success';
  let answer = '';
  let currentId: string | null = dsl.graph.startNodeId;

  for (let iteration = 0; iteration < 200 && currentId; iteration += 1) {
    const node = nodes.get(currentId);
    if (!node) throw new Error(`节点不存在：${currentId}`);
    if (node.type === 'end') {
      const startedAt = Date.now();
      const output = applyOutputDeclarations(node, {}, variables);
      if (!answer) {
        const first = Object.values(output)[0];
        if (first !== undefined) {
          answer = typeof first === 'string' ? first : JSON.stringify(first);
        }
      }
      steps.push({
        nodeId: node.id,
        nodeType: node.type,
        branch: 'next',
        input: {},
        output,
        durationMs: Date.now() - startedAt,
        status: 'success',
      });
      break;
    }

    const startedAt = Date.now();
    stepTokens = 0;
    stepReasoning = '';
    stepStatus = 'success';
    const inputs = resolveInputBindings(node, variables);
    let branch = 'next';
    let output: Record<string, unknown> = {};

    const executeNode = async () => {
      switch (node.type) {
        case 'start':
        output = { ...(variables.state as Record<string, unknown>) };
        break;
      case 'llm': {
        const prompt = String(
          inputs.prompt ?? interpolate(String(node.config?.prompt ?? ''), variables),
        );
        const configured = Array.isArray(node.config?.messages)
          ? (node.config?.messages as {
              role: 'system' | 'user' | 'assistant';
              text: string;
              jinja?: boolean;
            }[])
          : [
              { role: 'system' as const, text: prompt, jinja: true },
              { role: 'user' as const, text: '{{state.question}}', jinja: true },
            ];
        const messages: ChatTurn[] = configured
          .filter((message) => message.text.trim())
          .map((message) => ({
            role: message.role,
            content: message.jinja
              ? renderWorkflowJinja(message.text, variables)
              : interpolate(message.text, variables),
          }));
        if (messages.length === 0) {
          messages.push({ role: 'user', content: '请直接回答问题。' });
        }
        const result = await streamChat({
          settings: agentSettings(agent),
          messages,
          disableThinking: !agent.thinking || node.config?.reasoningEnabled === false,
          toolChoice: 'none',
          recordCalls: false,
        });
        const promptTokens = result.usage.promptTokens ?? 0;
        const completionTokens = result.usage.completionTokens ?? 0;
        usage.promptTokens = (usage.promptTokens ?? 0) + promptTokens;
        usage.completionTokens = (usage.completionTokens ?? 0) + completionTokens;
        stepTokens = promptTokens + completionTokens;
        stepReasoning = result.reasoning ?? '';
        reasoning += stepReasoning;
        output = {
          text: result.text,
          reasoning_content: stepReasoning,
          usage: result.usage,
        };
        variables[node.id] = output;
        break;
      }
      case 'condition':
        branch = evaluateExpression(
          String(inputs.expression ?? node.config?.expression ?? 'true'),
          variables,
        )
          ? 'true'
          : 'false';
        output = { branch };
        break;
      case 'template': {
        const text = String(inputs.template ?? interpolate(String(node.config?.template ?? ''), variables));
        const key = String(node.config?.outputKey ?? node.id);
        output = { text };
        variables[key] = output;
        variables[node.id] = output;
        break;
      }
      case 'assigner': {
        let assignments: { key: string; value: unknown }[] = [];
        try {
          const parsed = inputs.assignments ?? JSON.parse(
            interpolate(String(node.config?.assignments ?? '[]'), variables),
          ) as unknown;
          assignments = Array.isArray(parsed) ? (parsed as { key: string; value: unknown }[]) : [];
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
        const text = String(inputs.template ?? interpolate(String(node.config?.template ?? ''), variables));
        const key = String(node.config?.outputKey ?? node.id);
        output = { result: text };
        variables[key] = output;
        variables[node.id] = output;
        break;
      }
      case 'question_classifier': {
        const query = String(inputs.query ?? interpolate(String(node.config?.query ?? '{{state.question}}'), variables));
        let classes: { id: string; keywords?: string[] }[] = [];
        try {
          const parsed = inputs.classes ?? JSON.parse(
            interpolate(String(node.config?.classes ?? '[]'), variables),
          ) as unknown;
          classes = Array.isArray(parsed) ? (parsed as { id: string; keywords?: string[] }[]) : [];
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
        const query = String(inputs.query ?? interpolate(String(node.config?.query ?? '{{state.question}}'), variables));
        let parameters: { key: string; pattern: string }[] = [];
        try {
          const parsed = inputs.parameters ?? JSON.parse(
            interpolate(String(node.config?.parameters ?? '[]'), variables),
          ) as unknown;
          parameters = Array.isArray(parsed) ? (parsed as { key: string; pattern: string }[]) : [];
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
          const parsed = inputs.headers ?? JSON.parse(interpolate(String(node.config?.headers ?? '{}'), variables)) as unknown;
          headers = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, string>) : {};
        } catch {
          headers = {};
        }
        const method = String(node.config?.method ?? 'GET').toUpperCase();
        const url = String(inputs.url ?? interpolate(String(node.config?.url ?? ''), variables));
        const body = String(inputs.body ?? interpolate(String(node.config?.body ?? ''), variables));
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
        answer = String(inputs.answer ?? interpolate(String(node.config?.answer ?? ''), variables));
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
    };

    const retry = (node.config?.retry ?? {}) as Partial<WorkflowRetryConfig> & {
      enabled?: boolean;
    };
    const maxAttempts =
      retry.enabled === false
        ? 1
        : Math.max(1, Math.min(5, Number(retry.maxAttempts ?? 1)));
    const delayMs = Math.max(0, Math.min(5000, Number(retry.delayMs ?? 0)));
    const strategy = String(node.config?.errorStrategy ?? 'none') as WorkflowErrorStrategy;
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        await executeNode();
        lastError = undefined;
        break;
      } catch (error) {
        lastError = error;
        if (attempt < maxAttempts && delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
      }
    }
    if (lastError) {
      stepStatus = 'error';
      const errorText = lastError instanceof Error ? lastError.message : String(lastError);
      if (strategy === 'fail-branch') {
        branch = 'fail';
        output = { error: errorText };
        variables[node.id] = output;
      } else if (strategy === 'default-value') {
        branch = 'next';
        output = { error: errorText, value: node.config?.defaultValue ?? '' };
        variables[node.id] = output;
        answer = String(node.config?.defaultValue ?? '');
      } else {
        throw lastError;
      }
    }

    if (WORKFLOW_NODE_REGISTRY[node.type]?.declarableOutputs || node.config?.outputs) {
      output = applyOutputDeclarations(node, output, variables);
    }

    steps.push({
      nodeId: node.id,
      nodeType: node.type,
      branch,
      input: { ...(variables.state as Record<string, unknown>) },
      output,
      durationMs: Date.now() - startedAt,
      tokens: stepTokens,
      reasoning: stepReasoning,
      status: stepStatus,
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

  return {
    answer,
    reasoning,
    variables,
    steps,
    usage,
    durationMs: Date.now() - runStartedMs,
    startedAt: runStartedAt,
  };
}
