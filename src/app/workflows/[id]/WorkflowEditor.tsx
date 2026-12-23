'use client';

import '@xyflow/react/dist/style.css';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import {
  addEdge,
  Background,
  Controls,
  Handle,
  MiniMap,
  Position,
  ReactFlow,
  useEdgesState,
  useNodesState,
  type Connection,
  type Edge,
  type Node,
  type NodeProps,
} from '@xyflow/react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { WorkflowPreviewStep } from '@/server/workflow-preview';
import type {
  WorkflowInputBinding,
  WorkflowOutputDecl,
} from '@/server/workflow-variables';
import {
  WORKFLOW_NODE_REGISTRY,
  getWorkflowNodeHandles,
  type AgentWorkflowDsl,
  type AgentWorkflowNodeType,
  type WorkflowEnvVariable,
  type WorkflowVarType,
} from '@/server/workflow-types';

type Definition = {
  id: string;
  name: string;
  version: number;
  status: string;
  updatedAt: string;
  dsl: AgentWorkflowDsl;
};

type AgentOption = { id: string; name: string; workflowId: string | null };

type WorkflowNodeData = {
  label: string;
  nodeType: AgentWorkflowNodeType;
  description: string;
  configJson: string;
  runtimeStatus?: string;
};

type WorkflowFlowNode = Node<WorkflowNodeData, 'workflow'>;

type StartInputField = {
  id: string;
  name: string;
  label: string;
  type: WorkflowVarType;
  required: boolean;
  maxLength?: number;
  defaultValue?: string;
  hidden?: boolean;
};

type LlmMessage = {
  id: string;
  role: 'system' | 'user' | 'assistant';
  text: string;
  jinja: boolean;
};

type RunNode = {
  nodeId: string;
  nodeType: string;
  status: string;
  durationMs: number;
  inputJson: string;
  outputJson: string;
  error: string | null;
  branch: string | null;
};

type WorkflowRun = {
  id: string;
  sessionId: string;
  turnNo: number;
  agentId: string;
  status: string;
  startedAt: string;
  nodes: RunNode[];
};

const NODE_TYPES = Object.keys(WORKFLOW_NODE_REGISTRY) as AgentWorkflowNodeType[];

function WorkflowNodeCard({ data, selected }: NodeProps<WorkflowFlowNode>) {
  return (
    <div
      className={`min-w-40 rounded-lg border px-3 py-2 text-xs shadow-sm ${
        data.runtimeStatus === 'running'
          ? 'border-amber-400 bg-amber-50 dark:bg-amber-950/30'
          : data.runtimeStatus === 'error'
            ? 'border-red-400 bg-red-50 dark:bg-red-950/30'
            : data.runtimeStatus === 'done'
              ? 'border-emerald-400 bg-emerald-50 dark:bg-emerald-950/30'
              : selected
                ? 'border-sky-500 bg-sky-50 dark:bg-sky-950/40'
                : 'border-zinc-300 bg-white dark:border-zinc-700 dark:bg-zinc-900'
      }`}
    >
      <Handle type="target" position={Position.Left} id="target" />
      <div className="font-medium text-zinc-800 dark:text-zinc-100">{data.label}</div>
      <div className="mt-0.5 text-[10px] uppercase tracking-wide text-zinc-400">
        {data.nodeType}
      </div>
      {data.description ? (
        <div className="mt-1 max-w-56 truncate text-[10px] text-zinc-400">{data.description}</div>
      ) : null}
      {getWorkflowNodeHandles(data.nodeType).map((handle, index, list) => (
        <Handle
          key={handle}
          type="source"
          position={Position.Right}
          id={handle}
          style={{ top: `${((index + 1) / (list.length + 1)) * 100}%` }}
        />
      ))}
    </div>
  );
}

const nodeTypes = { workflow: WorkflowNodeCard };

function dslToFlow(dsl: AgentWorkflowDsl): {
  nodes: WorkflowFlowNode[];
  edges: Edge[];
} {
  const nodes = dsl.graph.nodes.map<WorkflowFlowNode>((node, index) => ({
    id: node.id,
    type: 'workflow',
    position: node.position ?? { x: 80 + index * 210, y: 80 + (index % 2) * 120 },
    data: {
      label: node.title ?? node.id,
      nodeType: node.type,
      description: node.description ?? '',
      configJson: JSON.stringify(node.config ?? {}, null, 2),
    },
  }));
  const edges = dsl.graph.edges.map<Edge>((edge) => ({
    id: edge.id,
    source: edge.source,
    target: edge.target,
    sourceHandle: edge.sourceHandle ?? 'next',
    targetHandle: 'target',
    label: edge.sourceHandle ?? 'next',
    data: {
      handle: edge.sourceHandle ?? 'next',
      sourceType: edge.sourceType,
      targetType: edge.targetType,
      loopId: edge.loopId,
    },
  }));
  return { nodes, edges };
}

function flowToDsl(
  nodes: WorkflowFlowNode[],
  edges: Edge[],
  startNodeId: string,
  environmentVariables: WorkflowEnvVariable[],
): AgentWorkflowDsl {
  return {
    kind: 'agent-workflow',
    version: 5,
    environment_variables: environmentVariables,
    graph: {
      startNodeId,
      nodes: nodes.map((node) => {
        let config: Record<string, unknown> = {};
        try {
          config = JSON.parse(node.data.configJson || '{}') as Record<string, unknown>;
        } catch {
          config = {};
        }
        return {
          id: node.id,
          type: node.data.nodeType,
          title: node.data.label,
          description: node.data.description,
          config,
          position: node.position,
        };
      }),
      edges: edges.map((edge) => ({
        id: edge.id,
        source: edge.source,
        target: edge.target,
        sourceHandle: String(edge.sourceHandle ?? edge.data?.handle ?? edge.label ?? 'next'),
        targetHandle: 'target',
        sourceType: edge.data?.sourceType as AgentWorkflowNodeType | undefined,
        targetType: edge.data?.targetType as AgentWorkflowNodeType | undefined,
        loopId: edge.data?.loopId ? String(edge.data.loopId) : undefined,
      })),
    },
  };
}

export function WorkflowEditor({
  definition,
  agents,
}: {
  definition: Definition;
  agents: AgentOption[];
}) {
  const router = useRouter();
  const initial = useMemo(() => dslToFlow(definition.dsl), [definition.dsl]);
  const [name, setName] = useState(definition.name);
  const [nodes, setNodes, onNodesChange] = useNodesState<WorkflowFlowNode>(initial.nodes);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>(initial.edges);
  const [startNodeId, setStartNodeId] = useState(definition.dsl.graph.startNodeId);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [nodePanelOpen, setNodePanelOpen] = useState(false);
  const [nodePanelTab, setNodePanelTab] = useState<'settings' | 'lastRun'>('settings');
  const [nodeMoreOpen, setNodeMoreOpen] = useState(false);
  const [outputPickerIndex, setOutputPickerIndex] = useState<number | null>(null);
  const [variableSearch, setVariableSearch] = useState('');
  const [promptTrigger, setPromptTrigger] = useState<{
    messageIndex: number;
    start: number;
    query: string;
    active: number;
    anchor: { left: number; top: number };
  } | null>(null);
  const [variableModalOpen, setVariableModalOpen] = useState(false);
  const [variableDraftIndex, setVariableDraftIndex] = useState<number | null>(null);
  const [variableDraft, setVariableDraft] = useState<StartInputField>({
    id: '',
    name: '',
    label: '',
    type: 'string',
    required: false,
    maxLength: undefined,
    defaultValue: '',
    hidden: false,
  });
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const [boundAgentId, setBoundAgentId] = useState(
    agents.find((agent) => agent.workflowId === definition.id)?.id ?? '',
  );
  const [runs, setRuns] = useState<WorkflowRun[]>([]);
  const [testInputs, setTestInputs] = useState<Record<string, string>>({
    question: '',
    history: '',
  });
  const [testAgentId, setTestAgentId] = useState(agents[0]?.id ?? '');
  const [testing, setTesting] = useState(false);
  const [preview, setPreview] = useState<{
    answer: string;
    reasoning: string;
    steps: WorkflowPreviewStep[];
    variables: Record<string, unknown>;
    usage: { promptTokens?: number; completionTokens?: number };
    durationMs: number;
    startedAt: string;
  } | null>(null);
  const [previewTab, setPreviewTab] = useState<'input' | 'result' | 'details' | 'trace'>('input');
  const [runLabel, setRunLabel] = useState('');
  const [previewError, setPreviewError] = useState('');
  const [environmentVariables, setEnvironmentVariables] = useState<WorkflowEnvVariable[]>(
    definition.dsl.environment_variables ?? [],
  );
  const [testPanelOpen, setTestPanelOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [checklistOpen, setChecklistOpen] = useState(false);
  const [checkErrors, setCheckErrors] = useState<string[]>([]);
  const [checking, setChecking] = useState(false);
  const [envOpen, setEnvOpen] = useState(false);
  const [systemVarsOpen, setSystemVarsOpen] = useState(false);
  const [versionHistoryOpen, setVersionHistoryOpen] = useState(false);
  const [publishMenuOpen, setPublishMenuOpen] = useState(false);
  const [workflowStatus, setWorkflowStatus] = useState(definition.status);
  const [lastSavedAt, setLastSavedAt] = useState(definition.updatedAt);
  const [dirty, setDirty] = useState(false);
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    nodeId?: string;
  } | null>(null);
  const firstRender = useRef(true);
  const promptTextareaRef = useRef<HTMLTextAreaElement | null>(null);

  const selectedNode = nodes.find((node) => node.id === selectedId) ?? null;
  const selectedRunNode = runs[0]?.nodes.find((node) => node.nodeId === selectedId) ?? null;
  const nodeStatusById = useMemo(() => {
    const map = new Map<string, string>();
    for (const node of runs[0]?.nodes ?? []) map.set(node.nodeId, node.status);
    return map;
  }, [runs]);
  const flowNodes = useMemo(
    () =>
      nodes.map((node) => ({
        ...node,
        data: { ...node.data, runtimeStatus: nodeStatusById.get(node.id) },
      })),
    [nodes, nodeStatusById],
  );

  const loadRuns = useCallback(async () => {
    const res = await fetch('/api/workflows/runs');
    if (!res.ok) return;
    const data = (await res.json()) as { runs: WorkflowRun[] };
    setRuns(data.runs);
  }, []);

  useEffect(() => {
    void loadRuns();
  }, [loadRuns]);

  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    setDirty(true);
  }, [name, nodes, edges, startNodeId, environmentVariables]);

  useEffect(() => {
    if (!dirty) return;
    const timer = window.setTimeout(async () => {
      try {
        const res = await fetch(`/api/workflows/${definition.id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, dsl: flowToDsl(nodes, edges, startNodeId, environmentVariables) }),
        });
        if (res.ok) {
          setLastSavedAt(new Date().toISOString());
          setDirty(false);
        } else {
          setMessage('自动保存失败');
        }
      } catch {
        setMessage('自动保存失败');
      }
    }, 800);
    return () => window.clearTimeout(timer);
  }, [dirty, name, nodes, edges, startNodeId, environmentVariables, definition.id]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.altKey && event.key.toLowerCase() === 'r') {
        event.preventDefault();
        setTestPanelOpen(true);
      }
      if (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === 'p') {
        event.preventDefault();
        void save(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [name, nodes, edges, startNodeId, environmentVariables]);

  const onConnect = useCallback(
    (connection: Connection) => {
      setEdges((current) =>
        addEdge(
          {
            ...connection,
            id: `${connection.source}:${connection.target}:${Date.now()}`,
            sourceHandle: connection.sourceHandle ?? 'next',
            targetHandle: 'target',
            label: connection.sourceHandle ?? 'next',
            data: {
              handle: connection.sourceHandle ?? 'next',
              sourceType: nodes.find((node) => node.id === connection.source)?.data.nodeType,
              targetType: nodes.find((node) => node.id === connection.target)?.data.nodeType,
            },
          },
          current,
        ),
      );
    },
    [nodes, setEdges],
  );

  function addNode(type: AgentWorkflowNodeType) {
    const id = `${type}_${Date.now().toString(36)}`;
    const node: WorkflowFlowNode = {
      id,
      type: 'workflow',
      position: { x: 120 + Math.random() * 300, y: 120 + Math.random() * 180 },
      data: { label: type, nodeType: type, description: '', configJson: '{}' },
    };
    setNodes((current) => [...current, node]);
    if (!startNodeId) setStartNodeId(id);
  }

  function patchNode(patch: Partial<WorkflowNodeData>) {
    if (!selectedId) return;
    setNodes((current) =>
      current.map((node) =>
        node.id === selectedId ? { ...node, data: { ...node.data, ...patch } } : node,
      ),
    );
  }

  function readNodeConfig(node: WorkflowFlowNode): Record<string, unknown> {
    try {
      return JSON.parse(node.data.configJson || '{}') as Record<string, unknown>;
    } catch {
      return {};
    }
  }

  function upstreamVariables(nodeId: string): { ref: string; label: string }[] {
    const upstream = new Set<string>();
    let changed = true;
    while (changed) {
      changed = false;
      for (const edge of edges) {
        if (edge.target === nodeId && !upstream.has(edge.source)) {
          upstream.add(edge.source);
          changed = true;
        }
      }
      for (const id of [...upstream]) {
        for (const edge of edges) {
          if (edge.target === id && !upstream.has(edge.source)) {
            upstream.add(edge.source);
            changed = true;
          }
        }
      }
    }
    const variables = [
      { ref: 'state.question', label: '用户问题' },
      { ref: 'state.history', label: '历史记录' },
    ];
    for (const id of upstream) {
      const node = nodes.find((candidate) => candidate.id === id);
      if (!node) continue;
      for (const output of WORKFLOW_NODE_REGISTRY[node.data.nodeType].outputs) {
        variables.push({
          ref: `${id}.${output.key}`,
          label: `${node.data.label} · ${output.label}`,
        });
      }
    }
    return variables;
  }

  function availableVariableGroups(nodeId: string): {
    title: string;
    options: { ref: string; label: string; type: WorkflowVarType }[];
  }[] {
    const groups = nodes
      .filter((node) => node.id !== nodeId)
      .map((node) => {
        const options: { ref: string; label: string; type: WorkflowVarType }[] = [];
        if (node.data.nodeType === 'start') {
          for (const field of readStartFields(node)) {
            options.push({
              ref: `${node.id}.${field.name}`,
              label: field.name,
              type: field.type,
            });
          }
        } else {
          for (const output of WORKFLOW_NODE_REGISTRY[node.data.nodeType].outputs) {
            options.push({
              ref: `${node.id}.${output.key}`,
              label: output.key,
              type: output.type,
            });
          }
        }
        return { title: node.data.label, options };
      })
      .filter((group) => group.options.length > 0);

    groups.push({
      title: 'SYSTEM',
      options: [
        { ref: 'sys.user_id', label: 'sys.user_id', type: 'string' },
        { ref: 'sys.app_id', label: 'sys.app_id', type: 'string' },
        { ref: 'sys.workflow_id', label: 'sys.workflow_id', type: 'string' },
        { ref: 'sys.workflow_run_id', label: 'sys.workflow_run_id', type: 'string' },
        { ref: 'sys.timestamp', label: 'sys.timestamp', type: 'number' },
      ],
    });
    return groups;
  }

  function findVariableOption(nodeId: string, ref: string) {
    for (const group of availableVariableGroups(nodeId)) {
      const option = group.options.find((candidate) => candidate.ref === ref);
      if (option) return { group: group.title, option };
    }
    return null;
  }

  function patchConfig(key: string, value: unknown) {
    if (!selectedId) return;
    setNodes((current) =>
      current.map((node) => {
        if (node.id !== selectedId) return node;
        const config = { ...readNodeConfig(node), [key]: value };
        return { ...node, data: { ...node.data, configJson: JSON.stringify(config, null, 2) } };
      }),
    );
  }

  function readBindings(node: WorkflowFlowNode): WorkflowInputBinding[] {
    const value = readNodeConfig(node).inputs;
    return Array.isArray(value) ? (value as WorkflowInputBinding[]) : [];
  }

  function patchBindings(bindings: WorkflowInputBinding[]) {
    patchConfig('inputs', bindings);
  }

  function readStartFields(node: WorkflowFlowNode): StartInputField[] {
    const value = readNodeConfig(node).inputs;
    if (Array.isArray(value) && value.every((item) => item && typeof item === 'object' && 'id' in item)) {
      return value as StartInputField[];
    }
    return [
      { id: 'question', name: 'question', label: 'question', type: 'string', required: true },
      { id: 'history', name: 'history', label: 'history', type: 'string', required: false },
    ];
  }

  function patchStartFields(fields: StartInputField[]) {
    patchConfig('inputs', fields);
  }

  function readLlmMessages(node: WorkflowFlowNode): LlmMessage[] {
    const value = readNodeConfig(node).messages;
    if (Array.isArray(value) && value.length > 0) return value as LlmMessage[];
    const prompt = String(readNodeConfig(node).prompt ?? '');
    return [
      {
        id: 'system',
        role: 'system',
        text: prompt,
        jinja: true,
      },
      {
        id: 'user',
        role: 'user',
        text: '{{state.question}}',
        jinja: true,
      },
    ];
  }

  function patchLlmMessages(messages: LlmMessage[]) {
    patchConfig('messages', messages);
  }

  function promptVariableOptions(nodeId: string, query: string) {
    const keyword = query.toLowerCase();
    return availableVariableGroups(nodeId)
      .flatMap((group) =>
        group.options.map((option) => ({ ...option, group: group.title })),
      )
      .filter((option) =>
        `${option.group} ${option.label} ${option.ref} ${option.type}`
          .toLowerCase()
          .includes(keyword),
      );
  }

  function measureTextareaCaret(target: HTMLTextAreaElement, position: number) {
    const style = window.getComputedStyle(target);
    const mirror = document.createElement('div');
    const properties = [
      'boxSizing',
      'width',
      'fontFamily',
      'fontSize',
      'fontWeight',
      'fontStyle',
      'lineHeight',
      'letterSpacing',
      'paddingTop',
      'paddingRight',
      'paddingBottom',
      'paddingLeft',
      'borderTopWidth',
      'borderRightWidth',
      'borderBottomWidth',
      'borderLeftWidth',
      'tabSize',
    ] as const;
    for (const property of properties) {
      mirror.style[property] = style[property];
    }
    mirror.style.position = 'fixed';
    mirror.style.left = '-9999px';
    mirror.style.top = '0';
    mirror.style.visibility = 'hidden';
    mirror.style.whiteSpace = 'pre-wrap';
    mirror.style.overflowWrap = 'break-word';
    mirror.style.height = 'auto';
    mirror.appendChild(document.createTextNode(target.value.slice(0, position)));
    const marker = document.createElement('span');
    marker.textContent = '\u200b';
    mirror.appendChild(marker);
    document.body.appendChild(mirror);
    const left = marker.offsetLeft - target.scrollLeft;
    const top = marker.offsetTop - target.scrollTop;
    const lineHeight = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.4;
    document.body.removeChild(mirror);
    const rect = target.getBoundingClientRect();
    return { left: rect.left + left, top: rect.top + top + lineHeight + 6 };
  }

  function updatePromptAnchor(target: HTMLTextAreaElement) {
    setPromptTrigger((current) =>
      current
        ? { ...current, anchor: measureTextareaCaret(target, current.start) }
        : null,
    );
  }

  function handlePromptChange(index: number, target: HTMLTextAreaElement) {
    if (!selectedNode) return;
    const text = target.value;
    const cursor = target.selectionStart ?? text.length;
    patchLlmMessages(
      readLlmMessages(selectedNode).map((item, i) =>
        i === index ? { ...item, text } : item,
      ),
    );
    const start = text.lastIndexOf('{', Math.max(0, cursor - 1));
    const query = start >= 0 ? text.slice(start + 1, cursor) : '';
    if (start >= 0 && !query.includes('}') && !query.includes('\n')) {
      setPromptTrigger({
        messageIndex: index,
        start,
        query,
        active: 0,
        anchor: measureTextareaCaret(target, start),
      });
    } else {
      setPromptTrigger(null);
    }
  }

  function insertPromptVariable(ref: string) {
    if (!selectedNode || !promptTrigger) return;
    const { messageIndex, start, query } = promptTrigger;
    const end = start + 1 + query.length;
    patchLlmMessages(
      readLlmMessages(selectedNode).map((item, i) => {
        if (i !== messageIndex) return item;
        return {
          ...item,
          text: `${item.text.slice(0, start)}{{${ref}}}${item.text.slice(end)}`,
        };
      }),
    );
    setPromptTrigger(null);
  }

  function handlePromptKeyDown(
    index: number,
    event: ReactKeyboardEvent<HTMLTextAreaElement>,
  ) {
    if (!selectedNode || !promptTrigger || promptTrigger.messageIndex !== index) return;
    const options = promptVariableOptions(selectedNode.id, promptTrigger.query);
    if (options.length === 0) {
      if (event.key === 'Escape') setPromptTrigger(null);
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setPromptTrigger((current) =>
        current
          ? { ...current, active: Math.min(current.active + 1, options.length - 1) }
          : null,
      );
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setPromptTrigger((current) =>
        current ? { ...current, active: Math.max(current.active - 1, 0) } : null,
      );
    } else if (event.key === 'Enter' || event.key === 'Tab') {
      event.preventDefault();
      insertPromptVariable(options[promptTrigger.active % options.length].ref);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      setPromptTrigger(null);
    }
  }

  function openVariableModal(index?: number) {
    if (!selectedNode) return;
    const fields = readStartFields(selectedNode);
    setVariableDraftIndex(index ?? null);
    setVariableDraft(
      index === undefined
        ? {
            id: `field_${Date.now().toString(36)}`,
            name: '',
            label: '',
            type: 'string',
            required: false,
            maxLength: undefined,
            defaultValue: '',
            hidden: false,
          }
        : { ...fields[index] },
    );
    setVariableModalOpen(true);
  }

  function saveVariableDraft() {
    if (!selectedNode) return;
    const name = variableDraft.name.trim();
    if (!name) return;
    const field: StartInputField = {
      ...variableDraft,
      name,
      label: variableDraft.label.trim() || name,
    };
    const fields = readStartFields(selectedNode);
    patchStartFields(
      variableDraftIndex === null
        ? [...fields, field]
        : fields.map((item, index) => (index === variableDraftIndex ? field : item)),
    );
    setTestInputs((current) => ({
      ...current,
      [name]: current[name] ?? field.defaultValue ?? '',
    }));
    setVariableModalOpen(false);
  }

  function nextNodes(nodeId: string) {
    return edges
      .filter((edge) => edge.source === nodeId)
      .map((edge) => ({
        edge,
        node: nodes.find((candidate) => candidate.id === edge.target),
      }))
      .filter((item) => item.node !== undefined);
  }

  function addParallelNode() {
    if (!selectedId) return;
    const id = `llm_${Date.now().toString(36)}`;
    const source = nodes.find((node) => node.id === selectedId);
    const handle = source ? getWorkflowNodeHandles(source.data.nodeType)[0] : 'next';
    const node: WorkflowFlowNode = {
      id,
      type: 'workflow',
      position: {
        x: (source?.position.x ?? 0) + 280,
        y: (source?.position.y ?? 0) + 120,
      },
      data: { label: '模型调用', nodeType: 'llm', description: '', configJson: '{}' },
    };
    setNodes((current) => [...current, node]);
    setEdges((current) => [
      ...current,
      {
        id: `${selectedId}:${id}`,
        source: selectedId,
        target: id,
        sourceHandle: handle,
        targetHandle: 'target',
        label: handle,
        data: {
          handle,
          sourceType: source?.data.nodeType,
          targetType: 'llm',
        },
      },
    ]);
  }

  function readOutputs(node: WorkflowFlowNode): WorkflowOutputDecl[] {
    const value = readNodeConfig(node).outputs;
    return Array.isArray(value) ? (value as WorkflowOutputDecl[]) : [];
  }

  function patchOutputs(outputs: WorkflowOutputDecl[]) {
    patchConfig('outputs', outputs);
  }

  function deleteNode(id?: string) {
    const targetId = id ?? selectedId;
    if (!targetId || targetId === startNodeId) return;
    setNodes((current) => current.filter((node) => node.id !== targetId));
    setEdges((current) =>
      current.filter((edge) => edge.source !== targetId && edge.target !== targetId),
    );
    setSelectedId(null);
  }

  function patchEdge(edgeId: string, handle: string) {
    setEdges((current) =>
      current.map((edge) =>
        edge.id === edgeId
          ? { ...edge, label: handle, data: { ...edge.data, handle } }
          : edge,
      ),
    );
  }

  async function save(publish: boolean): Promise<boolean> {
    setSaving(true);
    setMessage('');
    try {
      const dsl = flowToDsl(nodes, edges, startNodeId, environmentVariables);
      const res = await fetch(`/api/workflows/${definition.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, dsl }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        setMessage(data.error ?? '保存失败');
        return false;
      }
      if (publish) {
        const published = await fetch(`/api/workflows/${definition.id}`, { method: 'POST' });
        if (!published.ok) {
          setMessage('发布失败');
          return false;
        }
      }
      setLastSavedAt(new Date().toISOString());
      setDirty(false);
      if (publish) setWorkflowStatus('published');
      setMessage(publish ? '已保存并应用' : '已保存');
      router.refresh();
      return true;
    } finally {
      setSaving(false);
    }
  }

  async function runTest() {
    setTesting(true);
    setPreviewError('');
    setPreview(null);
    setRunLabel(new Date().toLocaleTimeString('zh-CN', { hour12: false }));
    try {
      const dsl = flowToDsl(nodes, edges, startNodeId, environmentVariables);
      const res = await fetch(`/api/workflows/${definition.id}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dsl, agentId: testAgentId, inputs: testInputs }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        answer?: string;
        reasoning?: string;
        steps?: WorkflowPreviewStep[];
        variables?: Record<string, unknown>;
        usage?: { promptTokens?: number; completionTokens?: number };
        durationMs?: number;
        startedAt?: string;
        error?: string;
      };
      if (!res.ok) {
        setPreviewError(data.error ?? '测试运行失败');
        return;
      }
      setPreview({
        answer: data.answer ?? '',
        reasoning: data.reasoning ?? '',
        steps: data.steps ?? [],
        variables: data.variables ?? {},
        usage: data.usage ?? {},
        durationMs: data.durationMs ?? 0,
        startedAt: data.startedAt ?? new Date().toISOString(),
      });
      setPreviewTab('result');
    } finally {
      setTesting(false);
    }
  }

  function copyText(text: string) {
    void navigator.clipboard.writeText(text);
  }

  async function bind() {
    if (!boundAgentId) return;
    const res = await fetch(`/api/workflows/${definition.id}/bind`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: boundAgentId }),
    });
    setMessage(res.ok ? '已绑定智能体' : '绑定失败');
    router.refresh();
  }

  async function runChecklist() {
    setChecking(true);
    setCheckErrors([]);
    try {
      const res = await fetch(`/api/workflows/${definition.id}/validate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dsl: flowToDsl(nodes, edges, startNodeId, environmentVariables) }),
      });
      const data = (await res.json().catch(() => ({}))) as { errors?: string[] };
      setCheckErrors(data.errors ?? []);
    } finally {
      setChecking(false);
    }
  }

  function addEnvironmentVariable() {
    setEnvironmentVariables((current) => [
      ...current,
      {
        id: `env_${Date.now().toString(36)}`,
        name: `ENV_${current.length + 1}`,
        type: 'string',
        value: '',
      },
    ]);
  }

  function patchEnvironmentVariable(id: string, patch: Partial<WorkflowEnvVariable>) {
    setEnvironmentVariables((current) =>
      current.map((item) => (item.id === id ? { ...item, ...patch } : item)),
    );
  }

  return (
    <div className="relative h-screen w-full overflow-hidden bg-zinc-50 dark:bg-zinc-950">
      <div className="absolute left-3 top-3 z-20 flex items-center gap-2 rounded-full border border-zinc-200 bg-white/95 px-3 py-1.5 text-xs text-zinc-500 shadow-sm dark:border-zinc-700 dark:bg-zinc-900/95">
        <Link href="/workflows" title="返回工作流列表" className="text-zinc-400 hover:text-zinc-700">
          ←
        </Link>
        {dirty ? '保存中…' : `自动保存 ${new Date(lastSavedAt).toLocaleTimeString('zh-CN')}`}
        <span>·</span>
        <span>{workflowStatus === 'published' ? '已发布' : '未发布'}</span>
        {message ? <span className="text-emerald-600">{message}</span> : null}
      </div>

      <div className="absolute right-3 top-3 z-20 flex items-center gap-2">
        <div className="flex items-center rounded-full border border-zinc-200 bg-white shadow-sm dark:border-zinc-700 dark:bg-zinc-900">
          <button
            type="button"
            onClick={() => setTestPanelOpen(true)}
            title="测试运行 (Alt+R)"
            className="flex items-center gap-1 rounded-l-full px-3 py-1.5 text-xs text-blue-600 hover:bg-blue-50 dark:hover:bg-blue-950/30"
          >
            <span>▶</span>
            <span>测试运行</span>
            <span className="text-[10px] text-zinc-400">Alt R</span>
          </button>
          <div className="h-4 w-px bg-zinc-200 dark:bg-zinc-700" />
          <button
            type="button"
            onClick={() => {
              setHistoryOpen((current) => !current);
              void loadRuns();
            }}
            title="运行历史"
            className="px-2 py-1.5 text-xs text-zinc-500 hover:text-zinc-800"
          >
            ◴
          </button>
          <button
            type="button"
            onClick={() => {
              setChecklistOpen((current) => !current);
              void runChecklist();
            }}
            title="检查清单"
            className="rounded-r-full px-2 py-1.5 text-xs text-zinc-500 hover:text-zinc-800"
          >
            ≡
          </button>
        </div>

        <div className="flex items-center rounded-full border border-zinc-200 bg-white shadow-sm dark:border-zinc-700 dark:bg-zinc-900">
          <button
            type="button"
            onClick={() => setEnvOpen((current) => !current)}
            title="环境变量"
            className="rounded-l-full px-2.5 py-1.5 text-[11px] font-semibold text-zinc-500 hover:text-zinc-800"
          >
            ENV
          </button>
          <div className="h-4 w-px bg-zinc-200 dark:bg-zinc-700" />
          <button
            type="button"
            onClick={() => setSystemVarsOpen((current) => !current)}
            title="系统变量"
            className="rounded-r-full px-2 py-1.5 text-xs text-zinc-500 hover:text-zinc-800"
          >
            ⊠
          </button>
        </div>

        <div className="relative">
          <button
            type="button"
            onClick={() => setPublishMenuOpen((current) => !current)}
            title="发布"
            className="flex items-center gap-1 rounded-full bg-blue-600 px-3 py-1.5 text-xs text-white shadow-sm"
          >
            发布 ▾
          </button>
          {publishMenuOpen ? (
            <div className="absolute right-0 top-9 z-50 w-80 rounded-xl border border-zinc-200 bg-white p-3 text-xs shadow-2xl dark:border-zinc-700 dark:bg-zinc-900">
              <div className="mb-2 flex items-center gap-2 text-zinc-500">
                <span className="h-2 w-2 rounded-full border border-zinc-300" />
                {workflowStatus === 'published' ? '已发布' : '尚未发布'}
              </div>
              <button
                type="button"
                onClick={() => {
                  setPublishMenuOpen(false);
                  void save(true);
                }}
                className="mb-2 w-full rounded-lg bg-blue-600 px-3 py-2 text-center font-medium text-white"
              >
                发布 Ctrl Shift P
              </button>
              <div className="mb-2 text-zinc-400">
                自动保存 ·{' '}
                {dirty ? '几秒前' : new Date(lastSavedAt).toLocaleTimeString('zh-CN')}
              </div>
              <div className="border-t border-zinc-200 pt-2 dark:border-zinc-800">
                <div className="rounded px-2 py-1.5 text-zinc-300 dark:text-zinc-600">打开 Web 应用 ↗</div>
                <div className="rounded px-2 py-1.5 text-zinc-300 dark:text-zinc-600">访问入口 ↗</div>
                <div className="rounded px-2 py-1.5 text-zinc-300 dark:text-zinc-600">发布到 Marketplace ↗</div>
                <div className="rounded px-2 py-1.5 text-zinc-300 dark:text-zinc-600">工作流作为工具</div>
              </div>
              <div className="mt-2 border-t border-zinc-200 pt-2 dark:border-zinc-800">
                <button
                  type="button"
                  onClick={() => {
                    setPublishMenuOpen(false);
                    setSettingsOpen(true);
                  }}
                  className="w-full rounded px-2 py-1.5 text-left hover:bg-zinc-100 dark:hover:bg-zinc-800"
                >
                  工作流设置
                </button>
              </div>
            </div>
          ) : null}
        </div>

        <button
          type="button"
          onClick={() => setVersionHistoryOpen((current) => !current)}
          title="版本历史"
          className="rounded-full border border-zinc-200 bg-white px-2.5 py-1.5 text-xs text-zinc-500 shadow-sm dark:border-zinc-700 dark:bg-zinc-900"
        >
          ↺
        </button>
      </div>

        {checklistOpen ? (
          <div className="absolute right-3 top-11 z-50 w-[560px] rounded-xl border border-zinc-200 bg-white p-4 shadow-2xl dark:border-zinc-700 dark:bg-zinc-900">
            <div className="mb-3 flex items-center justify-between">
              <span className="text-xs font-medium">检查清单</span>
              <button
                type="button"
                onClick={() => setChecklistOpen(false)}
                className="text-xs text-zinc-400"
              >
                ×
              </button>
            </div>
            {checking ? (
              <p className="py-10 text-center text-xs text-zinc-400">检查中…</p>
            ) : checkErrors.length === 0 ? (
              <div className="py-10 text-center">
                <div className="mx-auto mb-3 flex h-10 w-10 items-center justify-center rounded-lg border border-zinc-200 text-zinc-400 dark:border-zinc-700">
                  ✓
                </div>
                <div className="text-sm">所有问题均已解决</div>
              </div>
            ) : (
              <div className="space-y-2">
                {checkErrors.map((error, index) => (
                  <div
                    key={`${error}-${index}`}
                    className="rounded-lg border border-red-200 bg-red-50 p-2 text-xs text-red-600 dark:border-red-900 dark:bg-red-950/30"
                  >
                    {error}
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : null}

        {envOpen ? (
          <div className="absolute right-3 top-11 z-50 w-[560px] rounded-xl border border-zinc-200 bg-white p-4 shadow-2xl dark:border-zinc-700 dark:bg-zinc-900">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-xs font-medium">环境变量</span>
              <button
                type="button"
                onClick={() => setEnvOpen(false)}
                className="text-xs text-zinc-400"
              >
                ×
              </button>
            </div>
            <p className="mb-3 text-xs leading-5 text-zinc-400">
              环境变量是一种存储敏感信息的方法，如 API 密钥、数据库密码等。它们被存储在工作流中，以便在不同环境中共享。
            </p>
            <button
              type="button"
              onClick={addEnvironmentVariable}
              className="mb-3 rounded-lg bg-blue-600 px-3 py-1.5 text-xs text-white"
            >
              + 添加环境变量
            </button>
            <div className="max-h-80 space-y-2 overflow-y-auto">
              {environmentVariables.map((variable) => (
                <div
                  key={variable.id}
                  className="grid grid-cols-[1fr_96px_1fr_24px] gap-2 rounded-lg border border-zinc-200 p-2 dark:border-zinc-800"
                >
                  <input
                    value={variable.name}
                    onChange={(event) =>
                      patchEnvironmentVariable(variable.id, { name: event.target.value })
                    }
                    className="min-w-0 rounded border border-zinc-200 px-2 py-1 text-xs dark:border-zinc-700 dark:bg-zinc-950"
                  />
                  <select
                    value={variable.type}
                    onChange={(event) =>
                      patchEnvironmentVariable(variable.id, {
                        type: event.target.value as WorkflowEnvVariable['type'],
                      })
                    }
                    className="rounded border border-zinc-200 px-2 py-1 text-xs dark:border-zinc-700 dark:bg-zinc-950"
                  >
                    {['string', 'number', 'boolean', 'object', 'array', 'any'].map((type) => (
                      <option key={type} value={type}>
                        {type}
                      </option>
                    ))}
                  </select>
                  <input
                    value={variable.value}
                    onChange={(event) =>
                      patchEnvironmentVariable(variable.id, { value: event.target.value })
                    }
                    className="min-w-0 rounded border border-zinc-200 px-2 py-1 text-xs dark:border-zinc-700 dark:bg-zinc-950"
                  />
                  <button
                    type="button"
                    onClick={() =>
                      setEnvironmentVariables((current) =>
                        current.filter((item) => item.id !== variable.id),
                      )
                    }
                    className="text-xs text-red-500"
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          </div>
        ) : null}

        {settingsOpen ? (
          <div className="absolute right-3 top-11 z-50 w-72 rounded-lg border border-zinc-200 bg-white p-3 shadow-xl dark:border-zinc-700 dark:bg-zinc-900">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-xs font-medium">工作流设置</span>
              <button
                type="button"
                onClick={() => setSettingsOpen(false)}
                className="text-xs text-zinc-400"
              >
                ×
              </button>
            </div>
            <label className="mb-2 block text-xs">
              名称
              <input
                value={name}
                onChange={(event) => setName(event.target.value)}
                className="mt-1 w-full rounded border border-zinc-200 px-2 py-1 text-xs dark:border-zinc-700 dark:bg-zinc-950"
              />
            </label>
            <label className="block text-xs">
              起始节点
              <select
                value={startNodeId}
                onChange={(event) => setStartNodeId(event.target.value)}
                className="mt-1 w-full rounded border border-zinc-200 px-2 py-1 text-xs dark:border-zinc-700 dark:bg-zinc-950"
              >
                <option value="">选择起始节点</option>
                {nodes.map((node) => (
                  <option key={node.id} value={node.id}>
                    {node.data.label}
                  </option>
                ))}
              </select>
            </label>
          </div>
        ) : null}

        {historyOpen ? (
          <div className="absolute right-3 top-11 z-50 max-h-[520px] w-[420px] overflow-y-auto rounded-xl border border-zinc-200 bg-white p-4 shadow-2xl dark:border-zinc-700 dark:bg-zinc-900">
            <div className="mb-3 flex items-center justify-between">
              <span className="text-sm font-medium">运行历史</span>
              <button
                type="button"
                onClick={() => setHistoryOpen(false)}
                className="text-xs text-zinc-400"
              >
                ×
              </button>
            </div>
            {runs.length === 0 ? (
              <p className="text-xs text-zinc-400">还没有运行记录。</p>
            ) : (
              runs.map((run) => (
                <div key={run.id} className="mb-3 rounded-lg border border-zinc-100 p-3 dark:border-zinc-800">
                  <div className="flex items-center gap-2 text-sm">
                    <span className="text-emerald-500">✓</span>
                    <span>Test Run ({new Date(run.startedAt).toLocaleTimeString('zh-CN')})</span>
                  </div>
                  <div className="mt-1 pl-6 text-xs text-zinc-400">
                    {run.agentId.slice(0, 6)} · {run.status}
                  </div>
                </div>
              ))
            )}
          </div>
        ) : null}

        {systemVarsOpen ? (
          <div className="absolute right-3 top-11 z-50 w-[520px] rounded-xl border border-zinc-200 bg-white p-4 shadow-2xl dark:border-zinc-700 dark:bg-zinc-900">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-sm font-medium">系统变量</span>
              <button
                type="button"
                onClick={() => setSystemVarsOpen(false)}
                className="text-xs text-zinc-400"
              >
                ×
              </button>
            </div>
            <p className="mb-3 text-xs leading-5 text-zinc-400">
              系统变量是全局变量，在类型匹配时无需连线即可被任意节点引用，例如用户 ID 和工作流 ID。
            </p>
            {[
              ['sys.user_id', 'String', '用户 ID'],
              ['sys.app_id', 'String', '应用 ID'],
              ['sys.workflow_id', 'String', '工作流 ID'],
              ['sys.workflow_run_id', 'String', '工作流运行 ID'],
              ['sys.timestamp', 'Number', '应用开始运行的时间戳'],
            ].map(([name, type, desc]) => (
              <div key={name} className="mb-2 rounded-lg border border-zinc-200 p-3 dark:border-zinc-800">
                <div className="text-sm">
                  <span className="mr-2 text-orange-500">⊠</span>
                  <span className="font-mono">{name}</span>
                  <span className="ml-2 text-xs text-zinc-400">{type}</span>
                </div>
                <div className="mt-1 pl-6 text-xs text-zinc-400">{desc}</div>
              </div>
            ))}
          </div>
        ) : null}

        {versionHistoryOpen ? (
          <div className="absolute right-3 top-11 z-50 w-80 rounded-xl border border-zinc-200 bg-white p-4 shadow-2xl dark:border-zinc-700 dark:bg-zinc-900">
            <div className="mb-3 flex items-center justify-between">
              <span className="text-sm font-medium">版本历史</span>
              <button
                type="button"
                onClick={() => setVersionHistoryOpen(false)}
                className="text-xs text-zinc-400"
              >
                ×
              </button>
            </div>
            <p className="text-xs text-zinc-400">这个个人版暂不保存历史版本。</p>
          </div>
        ) : null}

        <div className="absolute inset-0">
          <ReactFlow
            style={{ width: '100%', height: '100%' }}
            fitViewOptions={{ padding: 0.2 }}
            nodes={flowNodes}
            edges={edges}
            nodeTypes={nodeTypes}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onConnect={onConnect}
            onInit={(instance) => {
              window.requestAnimationFrame(() => instance.fitView({ padding: 0.2 }));
            }}
            isValidConnection={(connection) => connection.source !== connection.target}
            onNodeClick={(_, node) => {
              setSelectedId(node.id);
              setNodePanelOpen(true);
              setNodePanelTab('settings');
            }}
            onPaneClick={() => {
              setSelectedId(null);
              setNodePanelOpen(false);
              setContextMenu(null);
            }}
            onPaneContextMenu={(event) => {
              event.preventDefault();
              setContextMenu({ x: event.clientX, y: event.clientY });
            }}
            onNodeContextMenu={(event, node) => {
              event.preventDefault();
              setSelectedId(node.id);
              setNodePanelOpen(true);
              setNodePanelTab('settings');
              setContextMenu({ x: event.clientX, y: event.clientY, nodeId: node.id });
            }}
            fitView
          >
            <Background />
            <Controls />
            <MiniMap />
          </ReactFlow>
        </div>

      <aside className="pointer-events-none fixed right-0 top-0 z-30 h-screen w-[400px]">
        {testPanelOpen ? (
          <aside className="pointer-events-auto fixed right-0 top-0 z-30 flex h-screen w-[460px] flex-col border-l border-zinc-200 bg-white shadow-2xl dark:border-zinc-800 dark:bg-zinc-900">
            <div className="flex items-center justify-between border-b border-zinc-200 px-4 py-3 dark:border-zinc-800">
              <h2 className="text-sm font-medium">
                Test Run ({runLabel || new Date().toLocaleTimeString('zh-CN', { hour12: false })})
              </h2>
              <button
                type="button"
                onClick={() => setTestPanelOpen(false)}
                className="text-xs text-zinc-400 hover:text-zinc-700"
              >
                ×
              </button>
            </div>
            <div className="flex gap-4 border-b border-zinc-200 px-4 text-xs dark:border-zinc-800">
              {([
                ['input', '输入'],
                ['result', '结果'],
                ['details', '详情'],
                ['trace', '追踪'],
              ] as const).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setPreviewTab(key)}
                  className={`border-b-2 py-2 ${
                    previewTab === key
                      ? 'border-blue-600 text-blue-600'
                      : 'border-transparent text-zinc-400'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto p-4">
              {previewError ? (
                <div className="mb-3 rounded-lg bg-red-50 p-2 text-xs text-red-600 dark:bg-red-950/30">
                  {previewError}
                </div>
              ) : null}

              {previewTab === 'input' ? (
                <div className="space-y-3">
                  <label className="block text-xs">
                    测试智能体
                    <select
                      value={testAgentId}
                      onChange={(event) => setTestAgentId(event.target.value)}
                      className="mt-1 w-full rounded-lg border border-zinc-200 px-2 py-2 text-xs dark:border-zinc-700 dark:bg-zinc-950"
                    >
                      <option value="">选择智能体</option>
                      {agents.map((agent) => (
                        <option key={agent.id} value={agent.id}>
                          {agent.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  {(() => {
                    const startNode = nodes.find((node) => node.id === startNodeId);
                    const fields = startNode ? readStartFields(startNode) : [];
                    return fields.map((field, index) => (
                      <label key={field.id} className="block text-xs">
                        {field.label}
                        {field.required ? <span className="ml-1 text-red-500">*</span> : null}
                        <textarea
                          value={testInputs[field.name] ?? ''}
                          onChange={(event) =>
                            setTestInputs((current) => ({
                              ...current,
                              [field.name]: event.target.value,
                            }))
                          }
                          className={`mt-1 w-full rounded-lg border px-3 py-2 text-sm outline-none dark:bg-zinc-950 ${
                            index === 0
                              ? 'border-blue-500 ring-2 ring-blue-100'
                              : 'border-zinc-200 dark:border-zinc-700'
                          }`}
                          rows={index === 0 ? 4 : 3}
                          maxLength={field.maxLength || undefined}
                          placeholder={field.label}
                        />
                      </label>
                    ));
                  })()}
                  <button
                    type="button"
                    onClick={() => void runTest()}
                    disabled={testing || !testAgentId}
                    className="w-full rounded-lg bg-blue-600 px-3 py-2 text-sm font-medium text-white disabled:opacity-50"
                  >
                    {testing ? '运行中…' : '开始运行'}
                  </button>
                </div>
              ) : null}

              {previewTab === 'result' ? (
                preview ? (
                  <div>
                    {preview.reasoning ? (
                      <details className="mb-3 rounded-lg border border-zinc-200 dark:border-zinc-800">
                        <summary className="cursor-pointer px-3 py-2 text-xs text-zinc-500">
                          已深度思考 ({(preview.durationMs / 1000).toFixed(1)}s)
                        </summary>
                        <pre className="max-h-60 overflow-auto whitespace-pre-wrap border-t border-zinc-200 p-3 text-xs text-zinc-500 dark:border-zinc-800">
                          {preview.reasoning}
                        </pre>
                      </details>
                    ) : null}
                    <div className="rounded-lg border border-zinc-200 p-3 text-sm leading-7 dark:border-zinc-800 [&_h1]:mb-2 [&_h1]:mt-4 [&_h1]:text-lg [&_h1]:font-semibold [&_h2]:mb-2 [&_h2]:mt-4 [&_h2]:text-base [&_h2]:font-semibold [&_li]:ml-5 [&_li]:list-decimal [&_ol]:my-2 [&_p]:my-2 [&_ul]:my-2">
                      <ReactMarkdown remarkPlugins={[remarkGfm]}>{preview.answer || '(空)'}</ReactMarkdown>
                    </div>
                  </div>
                ) : (
                  <p className="text-xs text-zinc-400">还没有运行结果，请先到“输入”页运行。</p>
                )
              ) : null}

              {previewTab === 'details' ? (
                preview ? (
                  <div className="space-y-3">
                    <div className="grid grid-cols-3 gap-2 rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-center text-xs dark:border-emerald-900 dark:bg-emerald-950/30">
                      <div>
                        <div className="text-zinc-400">状态</div>
                        <div className="text-emerald-600">成功</div>
                      </div>
                      <div>
                        <div className="text-zinc-400">运行时间</div>
                        <div>{(preview.durationMs / 1000).toFixed(3)}s</div>
                      </div>
                      <div>
                        <div className="text-zinc-400">总 TOKEN 数</div>
                        <div>
                          {(preview.usage.promptTokens ?? 0) + (preview.usage.completionTokens ?? 0)} tokens
                        </div>
                      </div>
                    </div>
                    <details className="rounded-lg border border-zinc-200 p-3 dark:border-zinc-800">
                      <summary className="mb-2 flex cursor-pointer items-center justify-between text-xs">
                        <span>输入</span>
                        <button
                          type="button"
                          onClick={() => copyText(JSON.stringify(preview.variables.state, null, 2))}
                          className="text-zinc-400"
                        >
                          复制
                        </button>
                      </summary>
                      <pre className="max-h-60 overflow-auto whitespace-pre-wrap text-[11px] text-zinc-500">
                        {JSON.stringify(preview.variables.state, null, 2)}
                      </pre>
                    </details>
                    <details className="rounded-lg border border-zinc-200 p-3 dark:border-zinc-800">
                      <summary className="mb-2 flex cursor-pointer items-center justify-between text-xs">
                        <span>输出</span>
                        <button
                          type="button"
                          onClick={() =>
                            copyText(
                              JSON.stringify(
                                {
                                  answer: preview.answer,
                                  reasoning: preview.reasoning,
                                  usage: preview.usage,
                                  variables: preview.variables,
                                },
                                null,
                                2,
                              ),
                            )
                          }
                          className="text-zinc-400"
                        >
                          复制
                        </button>
                      </summary>
                      <pre className="max-h-60 overflow-auto whitespace-pre-wrap text-[11px] text-zinc-500">
                        {JSON.stringify(
                          {
                            answer: preview.answer,
                            reasoning: preview.reasoning,
                            usage: preview.usage,
                            variables: preview.variables,
                          },
                          null,
                          2,
                        )}
                      </pre>
                    </details>
                  </div>
                ) : (
                  <p className="text-xs text-zinc-400">还没有运行结果。</p>
                )
              ) : null}

              {previewTab === 'trace' ? (
                preview ? (
                  <div className="space-y-2">
                    {preview.steps.map((step, index) => (
                      <details
                        key={`${step.nodeId}-${index}`}
                        className="rounded-lg border border-zinc-200 p-3 dark:border-zinc-800"
                      >
                        <summary className="flex cursor-pointer items-center gap-2 text-xs">
                          <span className="flex h-6 w-6 items-center justify-center rounded bg-blue-50 text-blue-600 dark:bg-blue-950/30">
                            {step.nodeType === 'llm' ? 'L' : step.nodeType === 'tool' ? 'T' : 'N'}
                          </span>
                          <span className="font-medium">{WORKFLOW_NODE_REGISTRY[step.nodeType]?.label ?? step.nodeType}</span>
                          <span className="ml-auto text-zinc-400">
                            {step.tokens ? `${step.tokens} tokens · ` : ''}
                            {(step.durationMs / 1000).toFixed(3)}s
                          </span>
                          <span className={step.status === 'success' ? 'text-emerald-500' : 'text-red-500'}>
                            {step.status === 'success' ? '✓' : '×'}
                          </span>
                        </summary>
                        <div className="mt-2 border-t border-zinc-200 pt-2 text-[11px] dark:border-zinc-800">
                          <div className="text-zinc-400">分支 {step.branch}</div>
                          <pre className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap text-zinc-500">
                            {JSON.stringify(step.output, null, 2)}
                          </pre>
                        </div>
                      </details>
                    ))}
                  </div>
                ) : (
                  <p className="text-xs text-zinc-400">还没有运行轨迹。</p>
                )
              ) : null}
            </div>
          </aside>
        ) : null}

        <section
          className={
            nodePanelOpen
              ? 'pointer-events-auto fixed right-4 top-4 z-40 flex max-h-[calc(100vh-2rem)] w-[560px] flex-col overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-2xl dark:border-zinc-700 dark:bg-zinc-900'
              : 'hidden'
          }
        >
          {selectedNode ? (
            <>
              <div className="flex items-start gap-3 border-b border-zinc-200 p-4 dark:border-zinc-800">
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-blue-600 text-sm font-semibold text-white">
                  {WORKFLOW_NODE_REGISTRY[selectedNode.data.nodeType].label.slice(0, 1)}
                </div>
                <div className="min-w-0 flex-1">
                  <input
                    value={selectedNode.data.label}
                    onChange={(event) => patchNode({ label: event.target.value })}
                    className="w-full border-b border-transparent bg-transparent text-base font-medium outline-none focus:border-blue-500"
                  />
                  <input
                    value={selectedNode.data.description}
                    onChange={(event) => patchNode({ description: event.target.value })}
                    placeholder="添加描述..."
                    className="mt-1 w-full border-b border-transparent bg-transparent text-xs text-zinc-400 outline-none focus:border-blue-500"
                  />
                </div>
                <div className="relative flex items-center gap-1">
                  <button
                    type="button"
                    title="运行此步骤"
                    onClick={() => {
                      setTestPanelOpen(true);
                      setPreviewTab('input');
                      setNodeMoreOpen(false);
                    }}
                    className="rounded p-1.5 text-xs text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                  >
                    ▶
                  </button>
                  <button
                    type="button"
                    title="关于"
                    onClick={() => setNodeMoreOpen((current) => !current)}
                    className="rounded p-1.5 text-xs text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                  >
                    ▤
                  </button>
                  <button
                    type="button"
                    title="更多"
                    onClick={() => setNodeMoreOpen((current) => !current)}
                    className="rounded p-1.5 text-xs text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                  >
                    ⋯
                  </button>
                  <button
                    type="button"
                    title="关闭"
                    onClick={() => {
                      setNodePanelOpen(false);
                      setNodeMoreOpen(false);
                    }}
                    className="rounded p-1.5 text-xs text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                  >
                    ×
                  </button>
                  {nodeMoreOpen ? (
                    <div className="absolute right-0 top-9 z-50 w-60 rounded-lg border border-zinc-200 bg-white p-1 text-xs shadow-xl dark:border-zinc-700 dark:bg-zinc-900">
                      <button
                        type="button"
                        onClick={() => {
                          setTestPanelOpen(true);
                          setPreviewTab('input');
                          setNodeMoreOpen(false);
                        }}
                        className="block w-full rounded px-2 py-1.5 text-left hover:bg-zinc-100 dark:hover:bg-zinc-800"
                      >
                        运行此步骤
                      </button>
                      <label className="block px-2 py-1.5">
                        更改节点
                        <select
                          value={selectedNode.data.nodeType}
                          onChange={(event) => {
                            patchNode({ nodeType: event.target.value as AgentWorkflowNodeType });
                            setNodeMoreOpen(false);
                          }}
                          className="mt-1 w-full rounded border border-zinc-200 px-1 py-1 dark:border-zinc-700 dark:bg-zinc-950"
                        >
                          {NODE_TYPES.map((type) => (
                            <option key={type} value={type}>
                              {WORKFLOW_NODE_REGISTRY[type].label}
                            </option>
                          ))}
                        </select>
                      </label>
                      {selectedNode.id !== startNodeId ? (
                        <button
                          type="button"
                          onClick={() => {
                            deleteNode(selectedNode.id);
                            setNodeMoreOpen(false);
                          }}
                          className="block w-full rounded px-2 py-1.5 text-left text-red-600 hover:bg-red-50 dark:hover:bg-red-950/30"
                        >
                          删除
                        </button>
                      ) : null}
                      <div className="mt-1 border-t border-zinc-200 px-2 pt-2 text-[11px] text-zinc-400 dark:border-zinc-800">
                        <div className="font-medium text-zinc-500">关于</div>
                        <div className="mt-1">{WORKFLOW_NODE_REGISTRY[selectedNode.data.nodeType].description}</div>
                        <div className="mt-1">节点 ID：{selectedNode.id}</div>
                      </div>
                    </div>
                  ) : null}
                </div>
              </div>

              <div className="flex gap-5 border-b border-zinc-200 px-4 text-xs dark:border-zinc-800">
                <button
                  type="button"
                  onClick={() => setNodePanelTab('settings')}
                  className={`border-b-2 py-2 ${
                    nodePanelTab === 'settings'
                      ? 'border-blue-600 text-blue-600'
                      : 'border-transparent text-zinc-400'
                  }`}
                >
                  设置
                </button>
                <button
                  type="button"
                  onClick={() => setNodePanelTab('lastRun')}
                  className={`border-b-2 py-2 ${
                    nodePanelTab === 'lastRun'
                      ? 'border-blue-600 text-blue-600'
                      : 'border-transparent text-zinc-400'
                  }`}
                >
                  上次运行
                </button>
              </div>

              <div
                className="min-h-0 flex-1 overflow-y-auto p-4"
                onScroll={() => {
                  if (promptTextareaRef.current) updatePromptAnchor(promptTextareaRef.current);
                }}
              >
                {nodePanelTab === 'settings' ? (
                  <div className="space-y-4">
                    {selectedNode.data.nodeType === 'start' ? (
                      <section>
                        <div className="mb-2 flex items-center justify-between">
                          <span className="text-xs font-medium">输入变量</span>
                          <button
                            type="button"
                            onClick={() => openVariableModal()}
                            className="rounded border border-zinc-200 px-2 py-0.5 text-[11px] text-zinc-500 hover:border-blue-400 hover:text-blue-600 dark:border-zinc-700"
                          >
                            + 添加变量
                          </button>
                        </div>
                        <div className="space-y-2">
                          {readStartFields(selectedNode).map((field, index) => (
                            <div
                              key={field.id}
                              className="flex items-center gap-2 rounded-lg border border-zinc-200 px-3 py-2 text-xs dark:border-zinc-800"
                            >
                              <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded bg-blue-600 font-mono text-[10px] text-white">
                                {field.type.slice(0, 1).toUpperCase()}
                              </span>
                              <input
                                value={field.name}
                                onChange={(event) =>
                                  patchStartFields(
                                    readStartFields(selectedNode).map((item, i) =>
                                      i === index ? { ...item, name: event.target.value } : item,
                                    ),
                                  )
                                }
                                className="w-24 border-b border-zinc-200 bg-transparent font-mono outline-none dark:border-zinc-700"
                              />
                              <span className="text-zinc-300">·</span>
                              <input
                                value={field.label}
                                onChange={(event) =>
                                  patchStartFields(
                                    readStartFields(selectedNode).map((item, i) =>
                                      i === index ? { ...item, label: event.target.value } : item,
                                    ),
                                  )
                                }
                                className="min-w-0 flex-1 border-b border-zinc-200 bg-transparent outline-none dark:border-zinc-700"
                              />
                              <label className="flex items-center gap-1 text-[11px] text-zinc-400">
                                <input
                                  type="checkbox"
                                  checked={field.required}
                                  onChange={(event) =>
                                    patchStartFields(
                                      readStartFields(selectedNode).map((item, i) =>
                                        i === index
                                          ? { ...item, required: event.target.checked }
                                          : item,
                                      ),
                                    )
                                  }
                                />
                                必填
                              </label>
                              <select
                                value={field.type}
                                onChange={(event) =>
                                  patchStartFields(
                                    readStartFields(selectedNode).map((item, i) =>
                                      i === index
                                        ? { ...item, type: event.target.value as WorkflowVarType }
                                        : item,
                                    ),
                                  )
                                }
                                className="rounded border border-zinc-200 px-1 py-0.5 text-[10px] dark:border-zinc-700 dark:bg-zinc-950"
                              >
                                {['string', 'number', 'boolean', 'object', 'array', 'any'].map((type) => (
                                  <option key={type} value={type}>
                                    {type}
                                  </option>
                                ))}
                              </select>
                              <button
                                type="button"
                                title="删除变量"
                                onClick={() =>
                                  patchStartFields(
                                    readStartFields(selectedNode).filter((_, i) => i !== index),
                                  )
                                }
                                className="rounded border border-red-200 px-1.5 py-0.5 text-[10px] text-red-600 hover:bg-red-50 dark:border-red-900 dark:hover:bg-red-950/30"
                              >
                                删除
                              </button>
                            </div>
                          ))}
                        </div>
                      </section>
                    ) : null}

                    {selectedNode.data.nodeType === 'llm' ? (
                      <div className="space-y-4">
                        <section>
                          <div className="mb-2 text-xs font-medium">
                            模型 <span className="text-red-500">*</span>
                          </div>
                          <div className="flex items-center gap-2 rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 dark:border-zinc-800 dark:bg-zinc-950">
                            <span className="text-blue-600">[x]</span>
                            <select
                              value={String(readNodeConfig(selectedNode).modelAgentId ?? testAgentId)}
                              onChange={(event) => patchConfig('modelAgentId', event.target.value)}
                              className="min-w-0 flex-1 bg-transparent text-xs outline-none"
                            >
                              <option value="">选择智能体模型</option>
                              {agents.map((agent) => (
                                <option key={agent.id} value={agent.id}>
                                  {agent.name} · CHAT
                                </option>
                              ))}
                            </select>
                            <span className="text-zinc-400">≡</span>
                          </div>
                        </section>

                        <section>
                          <div className="mb-2 text-xs font-medium">上下文</div>
                          <select
                            value={String(readNodeConfig(selectedNode).contextVariable ?? '')}
                            onChange={(event) =>
                              patchConfig('contextVariable', event.target.value)
                            }
                            className="w-full rounded-lg border border-zinc-200 px-3 py-2 text-xs dark:border-zinc-700 dark:bg-zinc-950"
                          >
                            <option value="">设置变量值</option>
                            {availableVariableGroups(selectedNode.id)
                              .flatMap((group) => group.options)
                              .map((option) => (
                                <option key={option.ref} value={option.ref}>
                                  {option.label} · {option.type}
                                </option>
                              ))}
                          </select>
                        </section>

                        <section className="relative">
                          <div className="mb-2 text-xs font-medium">提示词</div>
                          <div className="space-y-2">
                            {readLlmMessages(selectedNode).map((message, index) => (
                              <div
                                key={message.id}
                                className="relative rounded-lg border border-zinc-200 p-3 dark:border-zinc-800"
                              >
                                <div className="mb-2 flex items-center gap-2">
                                  <select
                                    value={message.role}
                                    onChange={(event) =>
                                      patchLlmMessages(
                                        readLlmMessages(selectedNode).map((item, i) =>
                                          i === index
                                            ? {
                                                ...item,
                                                role: event.target.value as LlmMessage['role'],
                                              }
                                            : item,
                                        ),
                                      )
                                    }
                                    className="rounded border border-zinc-200 px-1.5 py-0.5 text-[10px] uppercase dark:border-zinc-700 dark:bg-zinc-950"
                                  >
                                    <option value="system">SYSTEM</option>
                                    <option value="user">USER</option>
                                    <option value="assistant">ASSISTANT</option>
                                  </select>
                                  <label className="flex items-center gap-1 text-[10px] text-zinc-400">
                                    <input
                                      type="checkbox"
                                      checked={message.jinja}
                                      onChange={(event) =>
                                        patchLlmMessages(
                                          readLlmMessages(selectedNode).map((item, i) =>
                                            i === index
                                              ? { ...item, jinja: event.target.checked }
                                              : item,
                                          ),
                                        )
                                      }
                                    />
                                    Jinja
                                  </label>
                                  <button
                                    type="button"
                                    onClick={() => copyText(message.text)}
                                    className="ml-auto text-[10px] text-zinc-400"
                                  >
                                    复制
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      patchLlmMessages(
                                        readLlmMessages(selectedNode).filter((_, i) => i !== index),
                                      )
                                    }
                                    className="text-[10px] text-red-500"
                                  >
                                    删除
                                  </button>
                                </div>
                                <textarea
                                  ref={
                                    index === (promptTrigger?.messageIndex ?? 0)
                                      ? promptTextareaRef
                                      : undefined
                                  }
                                  value={message.text}
                                  onChange={(event) =>
                                    handlePromptChange(index, event.currentTarget)
                                  }
                                  onKeyDown={(event) => handlePromptKeyDown(index, event)}
                                  onScroll={(event) => updatePromptAnchor(event.currentTarget)}
                                  rows={4}
                                  placeholder="在这里写你的提示词，输入 { 插入变量"
                                  className="w-full rounded border border-zinc-200 bg-transparent px-2 py-1 text-[11px] outline-none dark:border-zinc-700"
                                />
                              </div>
                            ))}
                          </div>
                          <button
                            type="button"
                            onClick={() =>
                              patchLlmMessages([
                                ...readLlmMessages(selectedNode),
                                {
                                  id: `msg_${Date.now().toString(36)}`,
                                  role: 'user',
                                  text: '',
                                  jinja: true,
                                },
                              ])
                            }
                            className="mt-2 w-full rounded-lg border border-dashed border-zinc-300 px-2 py-1.5 text-[11px] text-zinc-400 dark:border-zinc-700"
                          >
                            + 添加消息
                          </button>

                          {promptTrigger
                            ? (() => {
                                const options = promptVariableOptions(
                                  selectedNode.id,
                                  promptTrigger.query,
                                );
                                if (options.length === 0) return null;
                                const viewportWidth =
                                  typeof window !== 'undefined' ? window.innerWidth : 1200;
                                const viewportHeight =
                                  typeof window !== 'undefined' ? window.innerHeight : 800;
                                const left = Math.max(
                                  8,
                                  Math.min(promptTrigger.anchor.left, viewportWidth - 348),
                                );
                                const top = Math.max(
                                  8,
                                  Math.min(promptTrigger.anchor.top, viewportHeight - 280),
                                );
                                return (
                                  <div
                                    className="fixed z-[70] w-[340px] rounded-xl border border-zinc-200 bg-white p-1 shadow-2xl dark:border-zinc-700 dark:bg-zinc-900"
                                    style={{ left, top }}
                                  >
                                    <div className="max-h-56 overflow-y-auto">
                                      {options.map((option, optionIndex) => {
                                        const active = optionIndex === promptTrigger.active;
                                        return (
                                          <button
                                            key={option.ref}
                                            type="button"
                                            onClick={() => insertPromptVariable(option.ref)}
                                            className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs ${
                                              active
                                                ? 'bg-blue-50 dark:bg-blue-950/40'
                                                : 'hover:bg-zinc-100 dark:hover:bg-zinc-800'
                                            }`}
                                          >
                                            <span className="text-blue-600">x</span>
                                            <span>{option.group}</span>
                                            <span className="font-mono text-blue-600">
                                              [{option.label}]
                                            </span>
                                            <span className="ml-auto text-[10px] text-zinc-400">
                                              {option.type}
                                            </span>
                                          </button>
                                        );
                                      })}
                                    </div>
                                  </div>
                                );
                              })()
                            : null}
                        </section>

                        <section className="space-y-2">
                          {[
                            ['vision', '视觉'],
                            ['reasoningEnabled', '启用推理标签'],
                            ['structuredOutput', '结构化输出'],
                          ].map(([key, label]) => (
                            <label key={key} className="flex items-center justify-between text-xs">
                              {label}
                              <input
                                type="checkbox"
                                checked={Boolean(readNodeConfig(selectedNode)[key])}
                                onChange={(event) => patchConfig(key, event.target.checked)}
                                className="h-4 w-4 accent-blue-600"
                              />
                            </label>
                          ))}
                        </section>

                        <section>
                          <div className="mb-2 flex items-center justify-between text-xs font-medium">
                            <span>输出变量</span>
                            <label className="flex items-center gap-1 text-[11px] font-normal text-zinc-400">
                              结构化输出
                              <input
                                type="checkbox"
                                checked={Boolean(readNodeConfig(selectedNode).structuredOutput)}
                                onChange={(event) =>
                                  patchConfig('structuredOutput', event.target.checked)
                                }
                                className="h-3 w-3 accent-blue-600"
                              />
                            </label>
                          </div>
                          <div className="space-y-1">
                            {WORKFLOW_NODE_REGISTRY.llm.outputs.map((output) => (
                              <div key={output.key} className="text-xs">
                                <div className="font-mono">{output.key}</div>
                                <div className="text-[10px] text-zinc-400">
                                  {output.label} · {output.type}
                                </div>
                              </div>
                            ))}
                          </div>
                        </section>

                        <section>
                          <div className="mb-2 text-xs font-medium">失败时重试</div>
                          {(() => {
                            const retry = (readNodeConfig(selectedNode).retry ?? {}) as {
                              enabled?: boolean;
                              maxAttempts?: number;
                              delayMs?: number;
                            };
                            return (
                              <div className="space-y-2 rounded-lg border border-zinc-200 p-3 dark:border-zinc-800">
                                <label className="flex items-center justify-between text-xs">
                                  启用重试
                                  <input
                                    type="checkbox"
                                    checked={retry.enabled ?? true}
                                    onChange={(event) =>
                                      patchConfig('retry', {
                                        ...retry,
                                        enabled: event.target.checked,
                                      })
                                    }
                                    className="h-4 w-4 accent-blue-600"
                                  />
                                </label>
                                <label className="block text-xs">
                                  最大重试次数：{retry.maxAttempts ?? 3}
                                  <input
                                    type="range"
                                    min={1}
                                    max={5}
                                    value={retry.maxAttempts ?? 3}
                                    onChange={(event) =>
                                      patchConfig('retry', {
                                        ...retry,
                                        maxAttempts: Number(event.target.value),
                                      })
                                    }
                                    className="mt-1 w-full accent-blue-600"
                                  />
                                </label>
                                <label className="block text-xs">
                                  重试间隔：{retry.delayMs ?? 1000} 毫秒
                                  <input
                                    type="range"
                                    min={0}
                                    max={5000}
                                    step={100}
                                    value={retry.delayMs ?? 1000}
                                    onChange={(event) =>
                                      patchConfig('retry', {
                                        ...retry,
                                        delayMs: Number(event.target.value),
                                      })
                                    }
                                    className="mt-1 w-full accent-blue-600"
                                  />
                                </label>
                              </div>
                            );
                          })()}
                        </section>

                        <section>
                          <div className="mb-2 text-xs font-medium">异常处理</div>
                          <select
                            value={String(readNodeConfig(selectedNode).errorStrategy ?? 'none')}
                            onChange={(event) =>
                              patchConfig('errorStrategy', event.target.value)
                            }
                            className="w-full rounded-lg border border-zinc-200 px-3 py-2 text-xs dark:border-zinc-700 dark:bg-zinc-950"
                          >
                            <option value="none">无</option>
                            <option value="fail-branch">走 fail 分支</option>
                            <option value="default-value">使用默认值</option>
                          </select>
                        </section>
                      </div>
                    ) : null}

                    {selectedNode.data.nodeType !== 'start' &&
                    selectedNode.data.nodeType !== 'llm' &&
                    WORKFLOW_NODE_REGISTRY[selectedNode.data.nodeType].fields.length > 0 ? (
                      <section>
                        <div className="mb-2 text-xs font-medium">设置</div>
                        <div className="space-y-2 rounded-lg border border-zinc-200 p-3 dark:border-zinc-800">
                          {WORKFLOW_NODE_REGISTRY[selectedNode.data.nodeType].fields.map((field) => {
                            const config = readNodeConfig(selectedNode);
                            const value = config[field.key];
                            if (field.type === 'select') {
                              return (
                                <label key={field.key} className="block text-xs">
                                  {field.label}
                                  <select
                                    value={String(value ?? field.options?.[0] ?? '')}
                                    onChange={(event) => patchConfig(field.key, event.target.value)}
                                    className="mt-1 w-full rounded border border-zinc-200 px-2 py-1 dark:border-zinc-700 dark:bg-zinc-950"
                                  >
                                    {(field.options ?? []).map((option) => (
                                      <option key={option} value={option}>
                                        {option}
                                      </option>
                                    ))}
                                  </select>
                                </label>
                              );
                            }
                            if (field.type === 'textarea' || field.type === 'json') {
                              return (
                                <label key={field.key} className="block text-xs">
                                  {field.label}
                                  <textarea
                                    value={typeof value === 'string' ? value : JSON.stringify(value ?? null, null, 2)}
                                    onChange={(event) => patchConfig(field.key, event.target.value)}
                                    className="mt-1 w-full rounded border border-zinc-200 px-2 py-1 font-mono text-[11px] dark:border-zinc-700 dark:bg-zinc-950"
                                    rows={4}
                                  />
                                </label>
                              );
                            }
                            return (
                              <label key={field.key} className="block text-xs">
                                {field.label}
                                <input
                                  value={String(value ?? '')}
                                  onChange={(event) => patchConfig(field.key, event.target.value)}
                                  className="mt-1 w-full rounded border border-zinc-200 px-2 py-1 dark:border-zinc-700 dark:bg-zinc-950"
                                />
                              </label>
                            );
                          })}
                        </div>
                      </section>
                    ) : null}

                    {selectedNode.data.nodeType !== 'start' &&
                    selectedNode.data.nodeType !== 'llm' &&
                    selectedNode.data.nodeType !== 'end' &&
                    selectedNode.data.nodeType !== 'loop_end' ? (
                      <section>
                        <div className="mb-2 text-xs font-medium">错误处理</div>
                        <div className="rounded-lg border border-zinc-200 p-3 text-xs dark:border-zinc-800">
                          {(() => {
                            const config = readNodeConfig(selectedNode);
                            const retry = (config.retry ?? {}) as { maxAttempts?: number; delayMs?: number };
                            const strategy = String(config.errorStrategy ?? 'none');
                            return (
                              <>
                                <label className="mb-2 block">
                                  失败策略
                                  <select
                                    value={strategy}
                                    onChange={(event) => patchConfig('errorStrategy', event.target.value)}
                                    className="mt-1 w-full rounded border border-zinc-200 px-2 py-1 dark:border-zinc-700 dark:bg-zinc-950"
                                  >
                                    <option value="none">中断工作流</option>
                                    <option value="fail-branch">走 fail 分支</option>
                                    <option value="default-value">使用默认值</option>
                                  </select>
                                </label>
                                <div className="grid grid-cols-2 gap-2">
                                  <label>
                                    重试次数
                                    <input
                                      type="number"
                                      min={1}
                                      max={5}
                                      value={retry.maxAttempts ?? 1}
                                      onChange={(event) =>
                                        patchConfig('retry', { ...retry, maxAttempts: Number(event.target.value) })
                                      }
                                      className="mt-1 w-full rounded border border-zinc-200 px-2 py-1 dark:border-zinc-700 dark:bg-zinc-950"
                                    />
                                  </label>
                                  <label>
                                    重试间隔(ms)
                                    <input
                                      type="number"
                                      min={0}
                                      max={5000}
                                      step={100}
                                      value={retry.delayMs ?? 0}
                                      onChange={(event) =>
                                        patchConfig('retry', { ...retry, delayMs: Number(event.target.value) })
                                      }
                                      className="mt-1 w-full rounded border border-zinc-200 px-2 py-1 dark:border-zinc-700 dark:bg-zinc-950"
                                    />
                                  </label>
                                </div>
                              </>
                            );
                          })()}
                        </div>
                      </section>
                    ) : null}

                    {selectedNode.data.nodeType !== 'start' && WORKFLOW_NODE_REGISTRY[selectedNode.data.nodeType].inputSlots?.length ? (
                      <section>
                        <div className="mb-2 text-xs font-medium">输入绑定</div>
                        <div className="space-y-2">
                          {WORKFLOW_NODE_REGISTRY[selectedNode.data.nodeType].inputSlots?.map((slot) => {
                            const bindings = readBindings(selectedNode);
                            const binding =
                              bindings.find((item) => item.name === slot.name) ??
                              ({ name: slot.name, mode: 'literal', value: '' } as WorkflowInputBinding);
                            const setBinding = (patch: Partial<WorkflowInputBinding>) => {
                              patchBindings([
                                ...bindings.filter((item) => item.name !== slot.name),
                                { ...binding, ...patch },
                              ]);
                            };
                            return (
                              <div key={slot.name} className="rounded-lg border border-zinc-200 p-2 dark:border-zinc-800">
                                <div className="mb-1 text-[11px]">{slot.label}</div>
                                <div className="flex gap-1">
                                  <select
                                    value={binding.mode}
                                    onChange={(event) => setBinding({ mode: event.target.value as WorkflowInputBinding['mode'] })}
                                    className="rounded border border-zinc-200 px-1 py-0.5 text-[10px] dark:border-zinc-700 dark:bg-zinc-900"
                                  >
                                    <option value="literal">常量</option>
                                    <option value="ref">变量</option>
                                    <option value="template">模板</option>
                                  </select>
                                  {binding.mode === 'ref' ? (
                                    <select
                                      value={binding.value}
                                      onChange={(event) => setBinding({ value: event.target.value })}
                                      className="min-w-0 flex-1 rounded border border-zinc-200 px-1 py-0.5 text-[10px] dark:border-zinc-700 dark:bg-zinc-900"
                                    >
                                      <option value="">选择变量</option>
                                      {upstreamVariables(selectedNode.id).map((variable) => (
                                        <option key={variable.ref} value={variable.ref}>
                                          {variable.label}
                                        </option>
                                      ))}
                                    </select>
                                  ) : (
                                    <input
                                      value={binding.value}
                                      onChange={(event) => setBinding({ value: event.target.value })}
                                      className="min-w-0 flex-1 rounded border border-zinc-200 px-1 py-0.5 text-[10px] dark:border-zinc-700 dark:bg-zinc-900"
                                    />
                                  )}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </section>
                    ) : null}

                    {WORKFLOW_NODE_REGISTRY[selectedNode.data.nodeType].declarableOutputs ? (
                      <section className="relative">
                        {selectedNode.data.nodeType === 'end' ? (
                          <>
                            <div className="mb-2 flex items-center justify-between">
                              <span className="text-xs font-medium">输出变量 <span className="text-red-500">*</span></span>
                              <button
                                type="button"
                                onClick={() =>
                                  patchOutputs([
                                    ...readOutputs(selectedNode),
                                    {
                                      name: `output${readOutputs(selectedNode).length + 1}`,
                                      type: 'string',
                                      ref: '',
                                    },
                                  ])
                                }
                                className="rounded border border-zinc-200 px-2 py-0.5 text-[11px] text-zinc-500 hover:border-blue-400 hover:text-blue-600 dark:border-zinc-700"
                              >
                                + 添加变量
                              </button>
                            </div>
                            <div className="space-y-2">
                              {readOutputs(selectedNode).map((output, index) => (
                                <div key={`${output.name}-${index}`} className="flex gap-2">
                                  <input
                                    value={output.name}
                                    onChange={(event) =>
                                      patchOutputs(
                                        readOutputs(selectedNode).map((item, i) =>
                                          i === index ? { ...item, name: event.target.value } : item,
                                        ),
                                      )
                                    }
                                    className="w-24 rounded border border-zinc-200 px-2 py-1 text-xs dark:border-zinc-700 dark:bg-zinc-950"
                                  />
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setOutputPickerIndex(index);
                                      setVariableSearch('');
                                    }}
                                    className="flex min-w-0 flex-1 items-center gap-2 rounded border border-zinc-200 px-2 py-1 text-left text-xs dark:border-zinc-700 dark:bg-zinc-950"
                                  >
                                    <span className="text-zinc-400">⊕</span>
                                    {(() => {
                                      const selected = output.ref
                                        ? findVariableOption(selectedNode.id, output.ref)
                                        : null;
                                      return selected ? (
                                        <>
                                          <span className="truncate">
                                            {selected.group}{' '}
                                            <span className="font-mono text-blue-600">
                                              [{selected.option.label}]
                                            </span>
                                          </span>
                                          <span className="ml-auto text-[10px] text-zinc-400">
                                            {selected.option.type}
                                          </span>
                                        </>
                                      ) : (
                                        <>
                                          <span className="truncate font-mono">
                                            {output.ref || '选择变量'}
                                          </span>
                                          <span className="ml-auto text-[10px] text-zinc-400">
                                            {output.type}
                                          </span>
                                        </>
                                      );
                                    })()}
                                  </button>
                                  <button
                                    type="button"
                                    title="删除变量"
                                    onClick={() =>
                                      patchOutputs(
                                        readOutputs(selectedNode).filter((_, i) => i !== index),
                                      )
                                    }
                                    className="rounded border border-red-200 px-1.5 py-0.5 text-[10px] text-red-600 hover:bg-red-50 dark:border-red-900 dark:hover:bg-red-950/30"
                                  >
                                    删除
                                  </button>
                                </div>
                              ))}
                            </div>
                            {outputPickerIndex !== null ? (
                              <div className="absolute right-0 top-16 z-50 w-80 rounded-xl border border-zinc-200 bg-white p-2 shadow-2xl dark:border-zinc-700 dark:bg-zinc-900">
                                <input
                                  autoFocus
                                  value={variableSearch}
                                  onChange={(event) => setVariableSearch(event.target.value)}
                                  placeholder="搜索变量"
                                  className="mb-2 w-full rounded-lg border border-blue-500 px-3 py-2 text-xs outline-none ring-2 ring-blue-100 dark:bg-zinc-950"
                                />
                                <div className="max-h-80 overflow-y-auto">
                                  {availableVariableGroups(selectedNode.id).map((group) => {
                                    const options = group.options.filter((option) =>
                                      `${option.label} ${option.ref} ${option.type}`
                                        .toLowerCase()
                                        .includes(variableSearch.toLowerCase()),
                                    );
                                    if (options.length === 0) return null;
                                    return (
                                      <div key={group.title} className="mb-2">
                                        <div className="px-2 py-1 text-[10px] uppercase tracking-wide text-zinc-400">
                                          {group.title}
                                        </div>
                                        {options.map((option) => (
                                          <button
                                            key={option.ref}
                                            type="button"
                                            onClick={() => {
                                              patchOutputs(
                                                readOutputs(selectedNode).map((item, i) =>
                                                  i === outputPickerIndex
                                                    ? {
                                                        ...item,
                                                        ref: option.ref,
                                                        type: option.type,
                                                      }
                                                    : item,
                                                ),
                                              );
                                              setOutputPickerIndex(null);
                                            }}
                                            className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-zinc-100 dark:hover:bg-zinc-800"
                                          >
                                            <span className="text-blue-600">x</span>
                                            <span className="truncate">{group.title}</span>
                                            <span className="font-mono text-blue-600">
                                              [{option.label}]
                                            </span>
                                            <span className="ml-auto text-[10px] text-zinc-400">
                                              {option.type}
                                            </span>
                                          </button>
                                        ))}
                                      </div>
                                    );
                                  })}
                                </div>
                              </div>
                            ) : null}
                          </>
                        ) : (
                          <>
                            <div className="mb-2 flex items-center justify-between">
                              <span className="text-xs font-medium">输出变量</span>
                              <button
                                type="button"
                                onClick={() =>
                                  patchOutputs([
                                    ...readOutputs(selectedNode),
                                    {
                                      name: `output${readOutputs(selectedNode).length + 1}`,
                                      type: 'string',
                                    },
                                  ])
                                }
                                className="text-zinc-400 hover:text-blue-600"
                              >
                                +
                              </button>
                            </div>
                            <div className="space-y-1">
                              {readOutputs(selectedNode).map((output, index) => (
                                <div key={`${output.name}-${index}`} className="flex gap-1">
                                  <input
                                    value={output.name}
                                    onChange={(event) =>
                                      patchOutputs(
                                        readOutputs(selectedNode).map((item, i) =>
                                          i === index ? { ...item, name: event.target.value } : item,
                                        ),
                                      )
                                    }
                                    className="min-w-0 flex-1 rounded border border-zinc-200 px-2 py-1 text-xs dark:border-zinc-700 dark:bg-zinc-950"
                                  />
                                  <select
                                    value={output.type}
                                    onChange={(event) =>
                                      patchOutputs(
                                        readOutputs(selectedNode).map((item, i) =>
                                          i === index
                                            ? {
                                                ...item,
                                                type: event.target.value as WorkflowOutputDecl['type'],
                                              }
                                            : item,
                                        ),
                                      )
                                    }
                                    className="rounded border border-zinc-200 px-2 py-1 text-xs dark:border-zinc-700 dark:bg-zinc-950"
                                  >
                                    {['string', 'number', 'boolean', 'object', 'array', 'any'].map(
                                      (type) => (
                                        <option key={type} value={type}>
                                          {type}
                                        </option>
                                      ),
                                    )}
                                  </select>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      patchOutputs(
                                        readOutputs(selectedNode).filter((_, i) => i !== index),
                                      )
                                    }
                                    className="text-zinc-400 hover:text-red-600"
                                  >
                                    ×
                                  </button>
                                </div>
                              ))}
                            </div>
                          </>
                        )}
                      </section>
                    ) : null}

                    <section>
                      <div className="mb-2 text-xs font-medium">下一步</div>
                      <p className="mb-2 text-[11px] text-zinc-400">添加此工作流程中的下一个节点</p>
                      <div className="space-y-1">
                        {nextNodes(selectedNode.id).map(({ edge, node }) => (
                          <div
                            key={edge.id}
                            className="flex items-center gap-2 rounded-lg border border-zinc-200 p-2 text-xs dark:border-zinc-800"
                          >
                            <span className="rounded bg-blue-50 px-1.5 py-0.5 text-[10px] text-blue-600 dark:bg-blue-950/30">
                              {edge.sourceHandle ?? 'next'}
                            </span>
                            <span>{node?.data.label}</span>
                            <span className="ml-auto text-zinc-400">
                              {node ? WORKFLOW_NODE_REGISTRY[node.data.nodeType].label : ''}
                            </span>
                          </div>
                        ))}
                      </div>
                      {selectedNode.data.nodeType !== 'end' ? (
                        <button
                          type="button"
                          onClick={addParallelNode}
                          className="mt-2 w-full rounded-lg border border-dashed border-zinc-300 px-2 py-1.5 text-[11px] text-zinc-400 hover:border-blue-400 hover:text-blue-600 dark:border-zinc-700"
                        >
                          + 添加并行节点
                        </button>
                      ) : null}
                    </section>

                    {selectedNode.data.nodeType !== 'start' ? (
                    <details className="rounded-lg border border-zinc-200 p-3 text-xs dark:border-zinc-800">
                      <summary className="cursor-pointer text-zinc-400">高级</summary>
                      <div className="mt-2 space-y-2">
                        <div className="text-[11px] text-zinc-400">可引用变量</div>
                        <div className="flex flex-wrap gap-1">
                          {upstreamVariables(selectedNode.id).map((variable) => (
                            <button
                              key={variable.ref}
                              type="button"
                              title={variable.label}
                              onClick={() => copyText(`{{${variable.ref}}}`)}
                              className="rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-[10px] text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300"
                            >
                              {variable.ref}
                            </button>
                          ))}
                        </div>
                        <label className="block">
                          原始配置 JSON
                          <textarea
                            value={selectedNode.data.configJson}
                            onChange={(event) => patchNode({ configJson: event.target.value })}
                            className="mt-1 w-full rounded border border-zinc-200 px-2 py-1 font-mono text-[10px] dark:border-zinc-700 dark:bg-zinc-950"
                            rows={4}
                          />
                        </label>
                      </div>
                    </details>
                    ) : null}
                  </div>
                ) : (
                  <div className="space-y-3">
                    {selectedRunNode ? (
                      <>
                        <div className="grid grid-cols-3 gap-2 rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-center text-xs dark:border-emerald-900 dark:bg-emerald-950/30">
                          <div>
                            <div className="text-zinc-400">状态</div>
                            <div className="text-emerald-600">{selectedRunNode.status === 'done' ? '成功' : selectedRunNode.status}</div>
                          </div>
                          <div>
                            <div className="text-zinc-400">运行时间</div>
                            <div>{(selectedRunNode.durationMs / 1000).toFixed(4)}s</div>
                          </div>
                          <div>
                            <div className="text-zinc-400">总 TOKEN 数</div>
                            <div>0 tokens</div>
                          </div>
                        </div>
                        {(() => {
                          const sections: [string, string][] = [
                            ['输入', selectedRunNode.inputJson],
                            [
                              '数据处理',
                              JSON.stringify(
                                {
                                  branch: selectedRunNode.branch,
                                  durationMs: selectedRunNode.durationMs,
                                },
                                null,
                                2,
                              ),
                            ],
                          ];
                          if (selectedNode.data.nodeType !== 'start') {
                            sections.push(['输出', selectedRunNode.outputJson]);
                          }
                          return sections;
                        })().map(([label, text]) => (
                          <details key={label} className="rounded-lg border border-zinc-200 p-3 dark:border-zinc-800">
                            <summary className="flex cursor-pointer items-center justify-between text-xs">
                              <span>{label}</span>
                              <button
                                type="button"
                                onClick={() => copyText(text)}
                                className="text-zinc-400 hover:text-zinc-700"
                              >
                                复制
                              </button>
                            </summary>
                            <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap text-[11px] text-zinc-500">
                              {text}
                            </pre>
                          </details>
                        ))}
                        {selectedRunNode.error ? (
                          <div className="rounded-lg bg-red-50 p-2 text-xs text-red-600 dark:bg-red-950/30">
                            {selectedRunNode.error}
                          </div>
                        ) : null}
                      </>
                    ) : (
                      <p className="text-xs text-zinc-400">这个节点还没有运行记录。</p>
                    )}
                  </div>
                )}
              </div>
            </>
          ) : (
            <p className="p-4 text-xs text-zinc-400">点击画布上的节点进行配置。</p>
          )}
        </section>
      </aside>

      {variableModalOpen ? (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-zinc-950/50 p-4"
          onClick={() => setVariableModalOpen(false)}
        >
          <div
            className="w-full max-w-lg rounded-2xl border border-zinc-200 bg-white p-6 shadow-2xl dark:border-zinc-700 dark:bg-zinc-900"
            onClick={(event) => event.stopPropagation()}
          >
            <h2 className="mb-5 text-lg font-semibold">
              {variableDraftIndex === null ? '添加变量' : '编辑变量'}
            </h2>
            <div className="space-y-4">
              <label className="block text-sm">
                字段类型
                <div className="mt-1 flex items-center rounded-lg bg-zinc-100 px-3 py-2 dark:bg-zinc-800">
                  <span className="text-zinc-500">T</span>
                  <select
                    value={variableDraft.type}
                    onChange={(event) =>
                      setVariableDraft((current) => ({
                        ...current,
                        type: event.target.value as WorkflowVarType,
                      }))
                    }
                    className="ml-2 min-w-0 flex-1 bg-transparent text-sm outline-none"
                  >
                    <option value="string">文本</option>
                    <option value="number">数字</option>
                    <option value="boolean">布尔</option>
                    <option value="object">对象</option>
                    <option value="array">数组</option>
                    <option value="any">任意</option>
                  </select>
                  <span className="rounded border border-zinc-200 px-2 py-0.5 text-xs text-zinc-500 dark:border-zinc-700">
                    {variableDraft.type}
                  </span>
                </div>
              </label>
              <label className="block text-sm">
                变量名称
                <input
                  value={variableDraft.name}
                  onChange={(event) => {
                    const nextName = event.target.value;
                    setVariableDraft((current) => ({
                      ...current,
                      name: nextName,
                      label:
                        current.label === '' || current.label === current.name
                          ? nextName
                          : current.label,
                    }));
                  }}
                  placeholder="请输入"
                  className="mt-1 w-full rounded-lg bg-zinc-100 px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-blue-200 dark:bg-zinc-800"
                />
              </label>
              <label className="block text-sm">
                显示名称
                <input
                  value={variableDraft.label}
                  onChange={(event) =>
                    setVariableDraft((current) => ({ ...current, label: event.target.value }))
                  }
                  placeholder="请输入"
                  className="mt-1 w-full rounded-lg bg-zinc-100 px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-blue-200 dark:bg-zinc-800"
                />
              </label>
              <label className="block text-sm">
                最大长度
                <input
                  type="number"
                  min={0}
                  value={variableDraft.maxLength ?? ''}
                  onChange={(event) =>
                    setVariableDraft((current) => ({
                      ...current,
                      maxLength:
                        event.target.value === '' ? undefined : Number(event.target.value),
                    }))
                  }
                  placeholder="请输入"
                  className="mt-1 w-full rounded-lg bg-zinc-100 px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-blue-200 dark:bg-zinc-800"
                />
              </label>
              <label className="block text-sm">
                默认值
                <input
                  value={variableDraft.defaultValue ?? ''}
                  onChange={(event) =>
                    setVariableDraft((current) => ({
                      ...current,
                      defaultValue: event.target.value,
                    }))
                  }
                  placeholder="请输入"
                  className="mt-1 w-full rounded-lg bg-zinc-100 px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-blue-200 dark:bg-zinc-800"
                />
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={variableDraft.required}
                  onChange={(event) =>
                    setVariableDraft((current) => ({
                      ...current,
                      required: event.target.checked,
                    }))
                  }
                  className="h-4 w-4 accent-blue-600"
                />
                必填
              </label>
              <label className="flex items-center gap-2 text-sm text-zinc-400">
                <input
                  type="checkbox"
                  checked={variableDraft.hidden ?? false}
                  onChange={(event) =>
                    setVariableDraft((current) => ({
                      ...current,
                      hidden: event.target.checked,
                    }))
                  }
                  className="h-4 w-4 accent-blue-600"
                />
                隐藏并预填
                <span className="text-xs">?</span>
              </label>
            </div>
            <div className="mt-6 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setVariableModalOpen(false)}
                className="rounded-lg border border-zinc-200 px-4 py-2 text-sm dark:border-zinc-700"
              >
                取消
              </button>
              <button
                type="button"
                onClick={saveVariableDraft}
                disabled={!variableDraft.name.trim()}
                className="rounded-lg bg-blue-600 px-4 py-2 text-sm text-white disabled:opacity-50"
              >
                保存
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {contextMenu ? (
        <div
          className="fixed z-50 w-56 rounded-lg border border-zinc-200 bg-white p-1 text-xs shadow-xl dark:border-zinc-700 dark:bg-zinc-900"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          onClick={(event) => event.stopPropagation()}
        >
          {contextMenu.nodeId ? (
            <>
              <button
                type="button"
                onClick={() => {
                  setStartNodeId(contextMenu.nodeId!);
                  setContextMenu(null);
                }}
                className="block w-full rounded px-2 py-1.5 text-left hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                设为起始节点
              </button>
              {contextMenu.nodeId !== startNodeId ? (
                <button
                  type="button"
                  onClick={() => {
                    deleteNode(contextMenu.nodeId!);
                    setContextMenu(null);
                  }}
                  className="block w-full rounded px-2 py-1.5 text-left text-red-600 hover:bg-red-50 dark:hover:bg-red-950/30"
                >
                  删除节点
                </button>
              ) : null}
            </>
          ) : (
            <>
              <div className="px-2 py-1 text-[10px] uppercase tracking-wide text-zinc-400">
                添加节点
              </div>
              {NODE_TYPES.map((type) => (
                <button
                  key={type}
                  type="button"
                  onClick={() => {
                    addNode(type);
                    setContextMenu(null);
                  }}
                  className="block w-full rounded px-2 py-1.5 text-left hover:bg-zinc-100 dark:hover:bg-zinc-800"
                >
                  {WORKFLOW_NODE_REGISTRY[type].label}
                </button>
              ))}
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}
