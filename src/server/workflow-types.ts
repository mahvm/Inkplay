export type WorkflowVarType = 'string' | 'number' | 'boolean' | 'object' | 'array' | 'any';
export type WorkflowErrorStrategy = 'none' | 'fail-branch' | 'default-value';

export interface WorkflowRetryConfig {
  maxAttempts: number;
  delayMs: number;
}
export type ValueSelector = string[];

export interface WorkflowVariable {
  key: string;
  label: string;
  type: WorkflowVarType;
  selector?: ValueSelector;
  description?: string;
}

export interface WorkflowEnvVariable {
  id: string;
  name: string;
  type: WorkflowVarType;
  value: string;
  description?: string;
  secret?: boolean;
}

export type AgentWorkflowNodeType =
  | 'start'
  | 'llm'
  | 'tool'
  | 'condition'
  | 'template'
  | 'assigner'
  | 'knowledge_retrieval'
  | 'http_request'
  | 'question_classifier'
  | 'parameter_extractor'
  | 'code'
  | 'loop_start'
  | 'loop_end'
  | 'end'
  | 'answer';

export interface AgentWorkflowNode {
  id: string;
  type: AgentWorkflowNodeType;
  title?: string;
  description?: string;
  config?: Record<string, unknown>;
  position?: { x: number; y: number };
  loopId?: string;
}

export interface AgentWorkflowEdge {
  id: string;
  source: string;
  target: string;
  sourceHandle?: string;
  targetHandle?: string;
  label?: string;
  sourceType?: AgentWorkflowNodeType;
  targetType?: AgentWorkflowNodeType;
  loopId?: string;
}

export interface AgentWorkflowDsl {
  kind: 'agent-workflow';
  version: number;
  environment_variables?: WorkflowEnvVariable[];
  graph: {
    startNodeId: string;
    nodes: AgentWorkflowNode[];
    edges: AgentWorkflowEdge[];
  };
}

export interface WorkflowNodeRunEvent {
  type: 'workflow_node_run';
  runId: string;
  nodeId: string;
  nodeType: AgentWorkflowNodeType;
  status: 'running' | 'done' | 'error';
  input?: string;
  output?: string;
  error?: string;
  durationMs: number;
  branch?: string;
}

export interface WorkflowNodeField {
  key: string;
  label: string;
  type: 'text' | 'textarea' | 'json' | 'select';
  options?: string[];
  placeholder?: string;
}

export interface WorkflowInputSlot {
  name: string;
  label: string;
  type: WorkflowVarType;
  required?: boolean;
}

export interface WorkflowNodeDefinition {
  label: string;
  category: '基础' | '模型' | '工具' | '逻辑' | '变量' | '兼容节点';
  description: string;
  handles: string[];
  outputs: WorkflowVariable[];
  fields: WorkflowNodeField[];
  inputSlots?: WorkflowInputSlot[];
  declarableOutputs?: boolean;
}

export const WORKFLOW_NODE_REGISTRY: Record<
  AgentWorkflowNodeType,
  WorkflowNodeDefinition
> = {
  start: {
    label: '开始',
    category: '基础',
    description: '声明本轮输入变量与运行入口。',
    handles: ['next'],
    outputs: [
      { key: 'question', label: '用户问题', type: 'string' },
      { key: 'history', label: '历史记录', type: 'string' },
    ],
    fields: [
      { key: 'inputs', label: '输入变量（JSON 数组）', type: 'json', placeholder: '[]' },
    ],
    inputSlots: [
      { name: 'question', label: '用户问题', type: 'string', required: true },
      { name: 'history', label: '历史记录', type: 'string' },
    ],
    declarableOutputs: true,
  },
  llm: {
    label: '模型调用',
    category: '模型',
    description: '调用模型生成文本或工具调用。',
    handles: ['act', 'next'],
    outputs: [
      { key: 'text', label: '输出文本', type: 'string' },
      { key: 'toolCalls', label: '工具调用数', type: 'number' },
    ],
    fields: [
      { key: 'prompt', label: '追加提示词', type: 'textarea' },
      { key: 'toolChoice', label: '工具选择', type: 'select', options: ['auto', 'none', 'required'] },
    ],
    inputSlots: [
      { name: 'prompt', label: '追加提示词', type: 'string' },
      { name: 'question', label: '用户问题', type: 'string' },
    ],
    declarableOutputs: true,
  },
  tool: {
    label: '工具调用',
    category: '工具',
    description: '执行指定工具并输出工具结果。',
    handles: ['next'],
    outputs: [{ key: 'result', label: '工具结果', type: 'string' }],
    fields: [
      { key: 'toolName', label: '工具名称', type: 'text' },
      { key: 'args', label: '参数（JSON）', type: 'json', placeholder: '{}' },
    ],
    inputSlots: [
      { name: 'toolName', label: '工具名称', type: 'string' },
      { name: 'args', label: '参数', type: 'object' },
    ],
    declarableOutputs: true,
  },
  condition: {
    label: '条件分支',
    category: '逻辑',
    description: '按表达式走 true / false 分支。',
    handles: ['true', 'false'],
    outputs: [],
    fields: [
      { key: 'expression', label: '表达式', type: 'text', placeholder: 'state.step < 3' },
    ],
    inputSlots: [{ name: 'expression', label: '判断表达式', type: 'string' }],
  },
  template: {
    label: '模板转换',
    category: '变量',
    description: '把变量插值成文本并写入变量池。',
    handles: ['next'],
    outputs: [{ key: 'text', label: '模板结果', type: 'string' }],
    fields: [
      { key: 'template', label: '模板', type: 'textarea', placeholder: '{{state.question}}' },
      { key: 'outputKey', label: '输出变量名', type: 'text' },
    ],
    inputSlots: [{ name: 'template', label: '模板', type: 'string' }],
    declarableOutputs: true,
  },
  assigner: {
    label: '变量赋值',
    category: '变量',
    description: '把常量或变量写入工作流变量池。',
    handles: ['next'],
    outputs: [],
    fields: [
      { key: 'assignments', label: '赋值（JSON 数组）', type: 'json', placeholder: '[{"key":"x","value":1}]' },
    ],
    inputSlots: [{ name: 'assignments', label: '赋值规则', type: 'array' }],
  },
  knowledge_retrieval: {
    label: '资料检索',
    category: '工具',
    description: '检索智能体私有资料。',
    handles: ['next'],
    outputs: [{ key: 'result', label: '检索结果', type: 'string' }],
    fields: [
      { key: 'query', label: '查询词模板', type: 'textarea', placeholder: '{{state.question}}' },
      { key: 'limit', label: '结果条数', type: 'text' },
    ],
    inputSlots: [{ name: 'query', label: '查询词', type: 'string' }],
    declarableOutputs: true,
  },
  http_request: {
    label: 'HTTP 请求',
    category: '工具',
    description: '调用外部 HTTP 接口。',
    handles: ['next'],
    outputs: [{ key: 'result', label: '响应文本', type: 'string' }],
    fields: [
      { key: 'method', label: '方法', type: 'select', options: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] },
      { key: 'url', label: 'URL', type: 'text' },
      { key: 'headers', label: '请求头（JSON）', type: 'json', placeholder: '{}' },
      { key: 'body', label: '请求体', type: 'textarea' },
    ],
    inputSlots: [
      { name: 'url', label: 'URL', type: 'string' },
      { name: 'headers', label: '请求头', type: 'object' },
      { name: 'body', label: '请求体', type: 'string' },
    ],
    declarableOutputs: true,
  },
  question_classifier: {
    label: '问题分类',
    category: '逻辑',
    description: '按关键词把问题分到不同分支。',
    handles: ['matched', 'default'],
    outputs: [
      { key: 'class', label: '命中的分类', type: 'string' },
      { key: 'question', label: '问题文本', type: 'string' },
    ],
    fields: [
      { key: 'query', label: '问题模板', type: 'textarea', placeholder: '{{state.question}}' },
      { key: 'classes', label: '分类规则（JSON）', type: 'json', placeholder: '[{"id":"plot","keywords":["剧情","角色"]}]' },
    ],
    inputSlots: [
      { name: 'query', label: '问题', type: 'string' },
      { name: 'classes', label: '分类规则', type: 'array' },
    ],
    declarableOutputs: true,
  },
  parameter_extractor: {
    label: '参数提取',
    category: '逻辑',
    description: '用正则从问题中提取参数。',
    handles: ['next'],
    outputs: [],
    fields: [
      { key: 'query', label: '问题模板', type: 'textarea', placeholder: '{{state.question}}' },
      { key: 'parameters', label: '参数规则（JSON）', type: 'json', placeholder: '[{"key":"name","pattern":"(.+)"}]' },
    ],
    inputSlots: [
      { name: 'query', label: '问题', type: 'string' },
      { name: 'parameters', label: '参数规则', type: 'array' },
    ],
  },
  code: {
    label: '文本处理',
    category: '变量',
    description: '安全地做模板插值，不执行任意 JavaScript。',
    handles: ['next'],
    outputs: [{ key: 'result', label: '处理结果', type: 'string' }],
    fields: [
      { key: 'template', label: '模板', type: 'textarea' },
      { key: 'outputKey', label: '输出变量名', type: 'text' },
    ],
    inputSlots: [{ name: 'template', label: '模板', type: 'string' }],
    declarableOutputs: true,
  },
  loop_start: {
    label: '循环开始',
    category: '逻辑',
    description: '进入循环体，根据条件决定继续或退出。',
    handles: ['loop', 'exit'],
    outputs: [{ key: 'index', label: '当前轮次', type: 'number' }],
    fields: [
      { key: 'maxIterations', label: '最大次数', type: 'text' },
      { key: 'untilExpression', label: '退出条件', type: 'text' },
      { key: 'iteratorExpression', label: '循环项表达式', type: 'text', placeholder: 'vars.items' },
    ],
  },
  loop_end: {
    label: '循环结束',
    category: '逻辑',
    description: '回到循环开始节点。',
    handles: ['loop'],
    outputs: [],
    fields: [],
  },
  end: {
    label: '结束',
    category: '基础',
    description: '工作流终点。',
    handles: [],
    outputs: [],
    fields: [
      { key: 'outputs', label: '输出映射（JSON）', type: 'json', placeholder: '{}' },
    ],
    declarableOutputs: true,
  },
  answer: {
    label: '回答',
    category: '基础',
    description: '输出最终答复。',
    handles: ['next'],
    outputs: [],
    fields: [{ key: 'answer', label: '回答模板', type: 'textarea' }],
    inputSlots: [{ name: 'answer', label: '回答模板', type: 'string' }],
    declarableOutputs: true,
  },
};

/**
 * 除终点外，所有节点都可以走 fail 分支。
 */
export function getWorkflowNodeHandles(type: AgentWorkflowNodeType): string[] {
  const handles = WORKFLOW_NODE_REGISTRY[type].handles;
  if (type === 'end' || type === 'loop_end' || handles.includes('fail')) return handles;
  return [...handles, 'fail'];
}

export const DEFAULT_AGENT_WORKFLOW: AgentWorkflowDsl = {
  kind: 'agent-workflow',
  version: 5,
  environment_variables: [],
  graph: {
    startNodeId: 'start',
    nodes: [
      { id: 'start', type: 'start', title: '开始' },
      { id: 'llm', type: 'llm', title: '模型调用', config: { toolChoice: 'none' } },
      { id: 'end', type: 'end', title: '结束' },
    ],
    edges: [
      { id: 'start:llm', source: 'start', target: 'llm', sourceHandle: 'next' },
      { id: 'llm:end', source: 'llm', target: 'end', sourceHandle: 'next' },
    ],
  },
};
