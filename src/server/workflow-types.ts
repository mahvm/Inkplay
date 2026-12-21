export type WorkflowVarType = 'string' | 'number' | 'boolean' | 'object' | 'array' | 'any';
export type ValueSelector = string[];

export interface WorkflowVariable {
  key: string;
  label: string;
  type: WorkflowVarType;
  selector?: ValueSelector;
  description?: string;
}

export type AgentWorkflowNodeType =
  | 'start'
  | 'llm'
  | 'tool'
  | 'condition'
  | 'template'
  | 'assigner'
  | 'loop_start'
  | 'loop_end'
  | 'end'
  | 'answer'
  | 'think'
  | 'act'
  | 'observe'
  | 'reflect'
  | 'finalize'
  | 'loop';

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

export interface WorkflowNodeDefinition {
  label: string;
  category: '基础' | '模型' | '工具' | '逻辑' | '变量' | '兼容节点';
  description: string;
  handles: string[];
  outputs: WorkflowVariable[];
  fields: WorkflowNodeField[];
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
  },
  answer: {
    label: '回答',
    category: '基础',
    description: '输出最终答复。',
    handles: ['next'],
    outputs: [],
    fields: [{ key: 'answer', label: '回答模板', type: 'textarea' }],
  },
  think: {
    label: '思考（兼容）',
    category: '兼容节点',
    description: '旧固定流程节点。',
    handles: ['act', 'reflect', 'finalize', 'end'],
    outputs: [],
    fields: [],
  },
  act: {
    label: '工具执行（兼容）',
    category: '兼容节点',
    description: '旧固定流程节点。',
    handles: ['act', 'observe'],
    outputs: [],
    fields: [],
  },
  observe: {
    label: '观察（兼容）',
    category: '兼容节点',
    description: '旧固定流程节点。',
    handles: ['reflect'],
    outputs: [],
    fields: [],
  },
  reflect: {
    label: '反思（兼容）',
    category: '兼容节点',
    description: '旧固定流程节点。',
    handles: ['think', 'act', 'finalize', 'end'],
    outputs: [],
    fields: [],
  },
  finalize: {
    label: '最终化（兼容）',
    category: '兼容节点',
    description: '旧固定流程节点。',
    handles: ['finalize', 'end'],
    outputs: [],
    fields: [],
  },
  loop: {
    label: '循环（兼容）',
    category: '兼容节点',
    description: '旧分支式循环节点。',
    handles: ['loop', 'exit'],
    outputs: [],
    fields: [],
  },
};

export const DEFAULT_AGENT_WORKFLOW: AgentWorkflowDsl = {
  kind: 'agent-workflow',
  version: 3,
  graph: {
    startNodeId: 'start',
    nodes: [
      { id: 'start', type: 'start', title: '开始' },
      { id: 'llm', type: 'llm', title: '模型调用' },
      { id: 'tool', type: 'tool', title: '工具执行' },
      { id: 'condition', type: 'condition', title: '是否已有最终答复' },
      { id: 'end', type: 'end', title: '结束' },
    ],
    edges: [
      { id: 'start:llm', source: 'start', target: 'llm', sourceHandle: 'next' },
      { id: 'llm:tool', source: 'llm', target: 'tool', sourceHandle: 'act' },
      { id: 'tool:llm', source: 'tool', target: 'llm', sourceHandle: 'next' },
      { id: 'llm:condition', source: 'llm', target: 'condition', sourceHandle: 'next' },
      { id: 'condition:end', source: 'condition', target: 'end', sourceHandle: 'true' },
      { id: 'condition:finish', source: 'condition', target: 'end', sourceHandle: 'false' },
    ],
  },
};
