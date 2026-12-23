'use client';

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { WorkflowVarType } from '@/server/workflow-types';

export type PromptVariableOption = {
  ref: string;
  label: string;
  type: WorkflowVarType;
  group: string;
  nodeType?: string;
};

const NODE_ICON: Record<string, string> = {
  start: '⊕',
  llm: '✦',
  tool: '⚒',
  condition: '◇',
  template: '▣',
  code: '▣',
  assigner: '≡',
  http_request: '↗',
  knowledge_retrieval: '▤',
  question_classifier: '◇',
  parameter_extractor: '⌕',
  loop_start: '↻',
  loop_end: '↻',
  end: '■',
  answer: '▣',
};

const VAR_ICON: Record<WorkflowVarType, string> = {
  string: 'x',
  number: '#',
  boolean: '✓',
  object: '{}',
  array: '[]',
  any: 'x',
};

type Trigger = {
  start: number;
  query: string;
  active: number;
  anchor: { left: number; top: number };
};

function tokenize(text: string): ({ type: 'text'; value: string } | { type: 'var'; ref: string })[] {
  const tokens: ({ type: 'text'; value: string } | { type: 'var'; ref: string })[] = [];
  const regex = /\{\{\s*([\w.]+)\s*\}\}/g;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    if (match.index > last) tokens.push({ type: 'text', value: text.slice(last, match.index) });
    tokens.push({ type: 'var', ref: match[1] });
    last = regex.lastIndex;
  }
  if (last < text.length) tokens.push({ type: 'text', value: text.slice(last) });
  return tokens;
}

function serialize(el: HTMLElement): string {
  let out = '';
  for (const child of Array.from(el.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) {
      out += (child.textContent ?? '').replace(/\u200b/g, '');
    } else if (child instanceof HTMLElement && child.dataset.varRef) {
      out += `{{${child.dataset.varRef}}}`;
    } else {
      out += (child.textContent ?? '').replace(/\u200b/g, '');
    }
  }
  return out;
}

function tokenLength(child: Node): number {
  if (child.nodeType === Node.TEXT_NODE) return (child.textContent ?? '').replace(/\u200b/g, '').length;
  if (child instanceof HTMLElement && child.dataset.varRef) return `{{${child.dataset.varRef}}}`.length;
  return (child.textContent ?? '').replace(/\u200b/g, '').length;
}

function domOffsetToTextOffset(el: HTMLElement, container: Node, offset: number): number {
  let total = 0;
  for (const child of Array.from(el.childNodes)) {
    if (child === container) {
      if (child.nodeType === Node.TEXT_NODE) {
        return total + Math.min(offset, (child.textContent ?? '').replace(/\u200b/g, '').length);
      }
      return total;
    }
    if (container === el && offset < Array.from(el.childNodes).indexOf(child)) return total;
    total += tokenLength(child);
  }
  return total;
}

function getCaretTextOffset(el: HTMLElement): number | null {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  if (!el.contains(range.startContainer)) return null;
  return domOffsetToTextOffset(el, range.startContainer, range.startOffset);
}

function setCaretAtTextOffset(el: HTMLElement, textOffset: number) {
  let remaining = Math.max(0, textOffset);
  const children = Array.from(el.childNodes);
  let caretNode: Node = el;
  let caretOffset = children.length;
  let found = false;

  for (const child of children) {
    const length = tokenLength(child);
    if (remaining <= length) {
      if (child.nodeType === Node.TEXT_NODE) {
        const text = (child.textContent ?? '').replace(/\u200b/g, '');
        caretNode = child;
        caretOffset = Math.min(remaining, text.length);
      } else if (child instanceof HTMLElement && child.dataset.varRef) {
        caretNode = el;
        caretOffset = children.indexOf(child) + 1;
      } else {
        caretNode = el;
        caretOffset = children.indexOf(child);
      }
      found = true;
      break;
    }
    remaining -= length;
  }

  const range = document.createRange();
  if (found) {
    try {
      range.setStart(caretNode, caretOffset);
    } catch {
      range.selectNodeContents(el);
      range.collapse(false);
    }
  } else {
    range.selectNodeContents(el);
    range.collapse(false);
  }
  range.collapse(true);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

function rectAtTextOffset(el: HTMLElement, textOffset: number): DOMRect | null {
  const children = Array.from(el.childNodes);
  let remaining = Math.max(0, textOffset);
  for (const child of children) {
    const length = tokenLength(child);
    if (remaining <= length) {
      const range = document.createRange();
      if (child.nodeType === Node.TEXT_NODE) {
        const text = child.textContent ?? '';
        const zeroWidthPos = text.indexOf('\u200b');
        const plainLength = text.replace(/\u200b/g, '').length;
        const offsetInNode =
          zeroWidthPos >= 0 && zeroWidthPos <= remaining
            ? zeroWidthPos
            : Math.min(remaining, plainLength);
        range.setStart(child, offsetInNode);
      } else {
        range.setStartBefore(child);
      }
      range.collapse(true);
      const rects = range.getClientRects();
      return rects.length > 0 ? rects[0] : range.getBoundingClientRect();
    }
    remaining -= length;
  }
  const range = document.createRange();
  range.selectNodeContents(el);
  range.collapse(false);
  const rects = range.getClientRects();
  return rects.length > 0 ? rects[rects.length - 1] : range.getBoundingClientRect();
}

function findTrigger(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const start = before.lastIndexOf('{');
  if (start < 0) return null;
  const query = before.slice(start + 1);
  if (query.includes('}') || query.includes('\n')) return null;
  return { start, query };
}

function createChip(option: PromptVariableOption, onClick: () => void): HTMLElement {
  const chip = document.createElement('span');
  chip.contentEditable = 'false';
  chip.dataset.varRef = option.ref;
  chip.className =
    'mx-0.5 inline-flex items-center gap-0.5 rounded-[5px] border border-blue-100 bg-blue-50/80 px-1 align-baseline text-[11px] leading-5 text-zinc-600 shadow-xs dark:border-blue-900 dark:bg-blue-950/40 dark:text-zinc-300';
  chip.title = `${option.group} / ${option.label} · ${option.type}`;

  const isSystem = option.ref.startsWith('sys.');
  if (!isSystem && option.group) {
    const nodeIcon = document.createElement('span');
    nodeIcon.className = 'text-zinc-400';
    nodeIcon.textContent = NODE_ICON[option.nodeType ?? ''] ?? '⊞';
    chip.appendChild(nodeIcon);

    const nodeLabel = document.createElement('span');
    nodeLabel.className = 'max-w-[72px] truncate text-zinc-500';
    nodeLabel.textContent = option.group;
    chip.appendChild(nodeLabel);

  }

  const varIcon = document.createElement('span');
  varIcon.className = 'font-mono text-blue-600';
  varIcon.textContent = VAR_ICON[option.type] ?? 'x';
  chip.appendChild(varIcon);

  const varName = document.createElement('span');
  varName.className = 'font-mono text-blue-600';
  varName.textContent = option.label;
  chip.appendChild(varName);

  chip.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    onClick();
  });
  return chip;
}

export function PromptEditor({
  value,
  onChange,
  options,
  onJumpToNode,
  placeholder,
}: {
  value: string;
  onChange: (next: string) => void;
  options: PromptVariableOption[];
  onJumpToNode?: (ref: string) => void;
  placeholder?: string;
}) {
  const editorRef = useRef<HTMLDivElement | null>(null);
  const optionsRef = useRef(options);
  const onChangeRef = useRef(onChange);
  const onJumpRef = useRef(onJumpToNode);
  const [trigger, setTrigger] = useState<Trigger | null>(null);
  const [mounted, setMounted] = useState(false);

  optionsRef.current = options;
  onChangeRef.current = onChange;
  onJumpRef.current = onJumpToNode;

  useEffect(() => setMounted(true), []);

  const renderDom = (text: string) => {
    const el = editorRef.current;
    if (!el) return;
    el.innerHTML = '';
    const lookup = new Map(optionsRef.current.map((item) => [item.ref, item]));
    for (const token of tokenize(text)) {
      if (token.type === 'text') {
        el.appendChild(document.createTextNode(token.value));
      } else {
        const option = lookup.get(token.ref) ?? {
          ref: token.ref,
          label: token.ref.split('.').pop() ?? token.ref,
          type: 'any' as WorkflowVarType,
          group: '',
        };
        el.appendChild(
          createChip(option, () => {
            onJumpRef.current?.(token.ref);
          }),
        );
        el.appendChild(document.createTextNode('\u200b'));
      }
    }
  };

  useEffect(() => {
    const el = editorRef.current;
    if (!el) return;
    if (serialize(el) !== value) renderDom(value);
  }, [value]);

  const filteredOptions = (query: string) => {
    const keyword = query.toLowerCase();
    return optionsRef.current.filter((option) =>
      `${option.group} ${option.label} ${option.ref} ${option.type}`
        .toLowerCase()
        .includes(keyword),
    );
  };

  const insertVariable = (ref: string) => {
    const el = editorRef.current;
    if (!el || !trigger) return;
    const text = serialize(el);
    const end = trigger.start + 1 + trigger.query.length;
    const next = `${text.slice(0, trigger.start)}{{${ref}}}${text.slice(end)}`;
    renderDom(next);
    onChangeRef.current(next);
    setCaretAtTextOffset(el, trigger.start + `{{${ref}}}`.length);
    setTrigger(null);
    el.focus();
  };

  const syncFromDom = () => {
    const el = editorRef.current;
    if (!el) return;
    const text = serialize(el);
    onChangeRef.current(text);
    const caret = getCaretTextOffset(el);
    if (caret === null) {
      setTrigger(null);
      return;
    }
    const found = findTrigger(text, caret);
    if (!found) {
      setTrigger(null);
      return;
    }
    const rect = rectAtTextOffset(el, found.start);
    if (!rect) {
      setTrigger(null);
      return;
    }
    setTrigger({
      start: found.start,
      query: found.query,
      active: 0,
      anchor: { left: rect.left, top: rect.bottom + 6 },
    });
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const el = editorRef.current;
    if (!el) return;
    const list = trigger ? filteredOptions(trigger.query) : [];
    if (list.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setTrigger((current) =>
          current ? { ...current, active: Math.min(current.active + 1, list.length - 1) } : null,
        );
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setTrigger((current) =>
          current ? { ...current, active: Math.max(current.active - 1, 0) } : null,
        );
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        insertVariable(list[trigger!.active % list.length].ref);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setTrigger(null);
        return;
      }
    } else if (event.key === 'Escape') {
      setTrigger(null);
      return;
    }

    if (event.key === 'Enter') {
      event.preventDefault();
      const caret = getCaretTextOffset(el) ?? serialize(el).length;
      const text = serialize(el);
      const next = `${text.slice(0, caret)}\n${text.slice(caret)}`;
      renderDom(next);
      onChangeRef.current(next);
      setCaretAtTextOffset(el, caret + 1);
      return;
    }

    if (event.key === 'Backspace' || event.key === 'Delete') {
      const caret = getCaretTextOffset(el);
      if (caret === null) return;
      const children = Array.from(el.childNodes);
      let pos = 0;
      for (const child of children) {
        const length = tokenLength(child);
        const isChip = child instanceof HTMLElement && Boolean(child.dataset.varRef);
        if (isChip && event.key === 'Backspace' && pos + length === caret) {
          event.preventDefault();
          const text = serialize(el);
          const next = `${text.slice(0, pos)}${text.slice(pos + length)}`;
          renderDom(next);
          onChangeRef.current(next);
          setCaretAtTextOffset(el, pos);
          return;
        }
        if (isChip && event.key === 'Delete' && pos === caret) {
          event.preventDefault();
          const text = serialize(el);
          const next = `${text.slice(0, pos)}${text.slice(pos + length)}`;
          renderDom(next);
          onChangeRef.current(next);
          setCaretAtTextOffset(el, pos);
          return;
        }
        pos += length;
      }
    }
  };

  const handlePaste = (event: React.ClipboardEvent<HTMLDivElement>) => {
    event.preventDefault();
    const el = editorRef.current;
    if (!el) return;
    const plain = event.clipboardData.getData('text/plain');
    const caret = getCaretTextOffset(el) ?? serialize(el).length;
    const text = serialize(el);
    const next = `${text.slice(0, caret)}${plain}${text.slice(caret)}`;
    renderDom(next);
    onChangeRef.current(next);
    setCaretAtTextOffset(el, caret + plain.length);
  };

  const list = trigger ? filteredOptions(trigger.query) : [];
  const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1200;
  const viewportHeight = typeof window !== 'undefined' ? window.innerHeight : 800;

  return (
    <div className="relative">
      <div
        ref={editorRef}
        contentEditable
        suppressContentEditableWarning
        role="textbox"
        aria-multiline="true"
        data-placeholder={placeholder}
        onInput={syncFromDom}
        onKeyUp={(event) => {
          if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) syncFromDom();
        }}
        onClick={() => {
          const el = editorRef.current;
          if (!el) return;
          const caret = getCaretTextOffset(el);
          if (caret === null) return;
          const found = findTrigger(serialize(el), caret);
          if (!found) {
            setTrigger(null);
            return;
          }
          const rect = rectAtTextOffset(el, found.start);
          if (rect) {
            setTrigger({
              start: found.start,
              query: found.query,
              active: 0,
              anchor: { left: rect.left, top: rect.bottom + 6 },
            });
          }
        }}
        onBlur={() => {
          window.setTimeout(() => setTrigger(null), 150);
        }}
        onKeyDown={handleKeyDown}
        onPaste={handlePaste}
        className="min-h-[96px] w-full whitespace-pre-wrap rounded border border-zinc-200 bg-transparent px-2 py-1 text-[11px] leading-6 outline-none focus:border-blue-400 empty:before:text-zinc-300 empty:before:content-[attr(data-placeholder)] dark:border-zinc-700"
      />

      {mounted && trigger && list.length > 0
        ? createPortal(
            <div
              className="fixed z-[70] w-[340px] rounded-xl border border-zinc-200 bg-white p-1 shadow-2xl dark:border-zinc-700 dark:bg-zinc-900"
              style={{
                left: Math.max(8, Math.min(trigger.anchor.left, viewportWidth - 348)),
                top: Math.max(8, Math.min(trigger.anchor.top, viewportHeight - 280)),
              }}
              onMouseDown={(event) => event.preventDefault()}
            >
              <div className="max-h-56 overflow-y-auto">
                {list.map((option, index) => {
                  const active = index === trigger.active;
                  return (
                    <button
                      key={option.ref}
                      type="button"
                      onClick={() => insertVariable(option.ref)}
                      className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs ${
                        active
                          ? 'bg-blue-50 dark:bg-blue-950/40'
                          : 'hover:bg-zinc-100 dark:hover:bg-zinc-800'
                      }`}
                    >
                      <span className="text-blue-600">x</span>
                      <span>{option.group}</span>
                      <span className="font-mono text-blue-600">[{option.label}]</span>
                      <span className="ml-auto text-[10px] text-zinc-400">{option.type}</span>
                    </button>
                  );
                })}
              </div>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
