export type AgentWorkflowNodeType =
  | 'start'
  | 'think'
  | 'act'
  | 'observe'
  | 'reflect'
  | 'condition'
  | 'loop'
  | 'finalize'
  | 'end';

export interface AgentWorkflowNode {
  id: string;
  type: AgentWorkflowNodeType;
  title?: string;
  description?: string;
  config?: Record<string, unknown>;
  position?: { x: number; y: number };
}

export interface AgentWorkflowEdge {
  id: string;
  source: string;
  target: string;
  sourceHandle?: string;
  targetHandle?: string;
  label?: string;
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
}

export const DEFAULT_AGENT_WORKFLOW: AgentWorkflowDsl = {
  kind: 'agent-workflow',
  version: 2,
  graph: {
    startNodeId: 'start',
    nodes: [
      { id: 'start', type: 'start', title: '开始' },
      { id: 'think', type: 'think', title: '模型思考与拟稿' },
      { id: 'act', type: 'act', title: '执行工具调用' },
      { id: 'observe', type: 'observe', title: '整理工具结果' },
      { id: 'reflect', type: 'reflect', title: '判断下一步' },
      { id: 'finalize', type: 'finalize', title: '生成最终答复' },
      { id: 'end', type: 'end', title: '结束' },
    ],
    edges: [
      { id: 'start:think', source: 'start', target: 'think', sourceHandle: 'next' },
      { id: 'think:act', source: 'think', target: 'act', sourceHandle: 'act' },
      { id: 'think:reflect', source: 'think', target: 'reflect', sourceHandle: 'reflect' },
      { id: 'think:finalize', source: 'think', target: 'finalize', sourceHandle: 'finalize' },
      { id: 'think:end', source: 'think', target: 'end', sourceHandle: 'end' },
      { id: 'act:act', source: 'act', target: 'act', sourceHandle: 'act' },
      { id: 'act:observe', source: 'act', target: 'observe', sourceHandle: 'observe' },
      { id: 'observe:reflect', source: 'observe', target: 'reflect', sourceHandle: 'reflect' },
      { id: 'reflect:think', source: 'reflect', target: 'think', sourceHandle: 'think' },
      { id: 'reflect:act', source: 'reflect', target: 'act', sourceHandle: 'act' },
      { id: 'reflect:finalize', source: 'reflect', target: 'finalize', sourceHandle: 'finalize' },
      { id: 'reflect:end', source: 'reflect', target: 'end', sourceHandle: 'end' },
      { id: 'finalize:finalize', source: 'finalize', target: 'finalize', sourceHandle: 'finalize' },
      { id: 'finalize:end', source: 'finalize', target: 'end', sourceHandle: 'end' },
    ],
  },
};
