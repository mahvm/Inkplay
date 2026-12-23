import nunjucks from 'nunjucks';
import type { AgentWorkflowNode, WorkflowVarType } from './workflow-types.ts';

export interface WorkflowInputBinding {
  name: string;
  mode: 'literal' | 'ref' | 'template';
  value: string;
  type?: WorkflowVarType;
  required?: boolean;
}

export interface WorkflowOutputDecl {
  name: string;
  type: WorkflowVarType;
  ref?: string;
}

export function readWorkflowPath(root: unknown, path: string): unknown {
  let value: unknown = root;
  for (const key of path.split('.')) {
    if (!value || typeof value !== 'object') return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

export function parseWorkflowLiteral(raw: string): unknown {
  const text = String(raw ?? '').trim();
  if (text === '') return '';
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (text === 'null') return null;
  if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
  if ((text.startsWith('{') && text.endsWith('}')) || (text.startsWith('[') && text.endsWith(']'))) {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text;
    }
  }
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    return text.slice(1, -1);
  }
  return text;
}

export function interpolateWorkflowTemplate(
  text: string,
  variables: Record<string, unknown>,
): string {
  return String(text ?? '').replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_match, path: string) => {
    const value = path.startsWith('state.')
      ? readWorkflowPath(variables.state, path.slice(6))
      : path.startsWith('env.')
        ? readWorkflowPath(variables.env, path.slice(4))
        : path.startsWith('vars.')
          ? readWorkflowPath(variables, path.slice(5))
          : readWorkflowPath(variables, path);
    return value === undefined || value === null ? '' : String(value);
  });
}

const jinjaEnv = new nunjucks.Environment(null, {
  autoescape: false,
  throwOnUndefined: false,
  trimBlocks: false,
  lstripBlocks: false,
});

export function renderWorkflowJinja(
  text: string,
  variables: Record<string, unknown>,
): string {
  const context = {
    ...variables,
    state: variables.state ?? {},
    env: variables.env ?? {},
    vars: variables,
  };
  try {
    return jinjaEnv.renderString(String(text ?? ''), context);
  } catch {
    return interpolateWorkflowTemplate(text, variables);
  }
}

export function resolveInputBindings(
  node: AgentWorkflowNode,
  variables: Record<string, unknown>,
): Record<string, unknown> {
  const bindings = (node.config?.inputs ?? []) as WorkflowInputBinding[];
  const resolved: Record<string, unknown> = {};
  for (const binding of bindings) {
    if (!binding?.name) continue;
    if (binding.mode === 'ref') {
      const path = String(binding.value ?? '').replace(/^vars\./, '');
      resolved[binding.name] = path.startsWith('state.')
        ? readWorkflowPath(variables.state, path.slice(6))
        : path.startsWith('env.')
          ? readWorkflowPath(variables.env, path.slice(4))
          : readWorkflowPath(variables, path);
    } else if (binding.mode === 'template') {
      resolved[binding.name] = interpolateWorkflowTemplate(String(binding.value ?? ''), variables);
    } else {
      resolved[binding.name] = parseWorkflowLiteral(String(binding.value ?? ''));
    }
  }
  return resolved;
}

export function resolveWorkflowReference(
  ref: string,
  variables: Record<string, unknown>,
): unknown {
  const path = String(ref ?? '').replace(/^vars\./, '').trim();
  if (!path) return undefined;
  if (path.startsWith('state.')) return readWorkflowPath(variables.state, path.slice(6));
  if (path.startsWith('env.')) return readWorkflowPath(variables.env, path.slice(4));
  if (path.startsWith('sys.')) return undefined;
  return readWorkflowPath(variables, path);
}

export function applyOutputDeclarations(
  node: AgentWorkflowNode,
  outputValues: Record<string, unknown>,
  variables: Record<string, unknown>,
): Record<string, unknown> {
  const declarations = (node.config?.outputs ?? []) as WorkflowOutputDecl[];
  const values = { ...outputValues };
  const keys = Object.keys(values);
  const result: Record<string, unknown> = { ...(variables[node.id] as Record<string, unknown> | undefined) };

  for (const declaration of declarations) {
    if (!declaration?.name) continue;
    const value =
      declaration.ref
        ? resolveWorkflowReference(declaration.ref, variables)
        : values[declaration.name] !== undefined
          ? values[declaration.name]
          : keys.length === 1
            ? values[keys[0]]
            : undefined;
    result[declaration.name] = value;
  }
  variables[node.id] = result;
  return result;
}

export function evaluateWorkflowExpression(
  expression: string,
  variables: Record<string, unknown>,
): boolean {
  const text = String(expression ?? '').trim();
  if (!text || text === 'true') return true;
  if (text === 'false') return false;
  const match = text.match(
    /^(state\.[\w.]+|vars\.[\w.]+|env\.[\w.]+)\s*(===|==|!==|!=|>=|<=|>|<)\s*(.+)$/,
  );
  if (!match) return false;
  const left = match[1].startsWith('state.')
    ? readWorkflowPath(variables.state, match[1].slice(6))
    : match[1].startsWith('env.')
      ? readWorkflowPath(variables.env, match[1].slice(4))
      : readWorkflowPath(variables, match[1].slice(5));
  const operator = match[2];
  const right = parseWorkflowLiteral(match[3]);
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
