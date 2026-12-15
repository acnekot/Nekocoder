/**
 * 400k Auto-Compaction (§6):
 *  - Hot tail: keep the most recent ~30k–40k tokens of raw interaction, plus
 *    the most recent N screenshots (default 3) when Computer Use is active.
 *  - Cold prefix: summarized by an independent LLM call into a 4k–8k token
 *    structured handoff summary; every historical screenshot in the cold
 *    prefix collapses into a single-line text trace.
 *  - Rebuild: [handoff summary (+ preserved screenshots), ...hotTail].
 */
import type { ContentBlock, ImageBlock, Message, Usage } from '../types.ts';
import { estimateMessageTokens, estimateMessagesTokens, formatTokens } from './tokens.ts';

export interface CompactInput {
  messages: Message[];
  /** tokens occupied by system prompt + tool schemas (constant across compaction) */
  systemTokens: number;
  guiActive: boolean;
  focus?: string;
  reason: 'auto' | 'manual';
  summarize: (transcript: string, focus?: string) => Promise<{ text: string; usage?: Usage }>;
  keepRecentScreenshots?: number;
  hotTailTokens?: number;
}

export interface CompactOutput {
  summary: string;
  newMessages: Message[];
  coldMessageCount: number;
  hotTailStart: number;
  tokensBefore: number;
  tokensAfter: number;
  collapsedScreenshots: number;
  preservedScreenshots: number;
  preservedImages: ImageBlock[];
  usage?: Usage;
  usedFallback: boolean;
}

export interface ImageRef {
  msgIndex: number;
  globalIndex: number;
  block: ImageBlock;
}

export function collectImages(messages: Message[]): ImageRef[] {
  const refs: ImageRef[] = [];
  const visit = (blocks: ContentBlock[], msgIndex: number): void => {
    for (const b of blocks) {
      if (b.type === 'image') refs.push({ msgIndex, globalIndex: refs.length, block: b });
      else if (b.type === 'tool_result' && Array.isArray(b.content)) visit(b.content, msgIndex);
    }
  };
  for (let mi = 0; mi < messages.length; mi++) visit(messages[mi].content, mi);
  return refs;
}

function truncateText(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n... [${text.length - max} chars omitted]`;
}

function truncateJson(value: unknown, max: number): string {
  let s: string;
  try {
    s = JSON.stringify(value ?? {});
  } catch {
    s = '{}';
  }
  return s.length <= max ? s : `${s.slice(0, max)}…`;
}

/** One-line description of a Computer Use action for collapsed screenshot traces. */
export function describeScreenshotAction(toolName: string, input: Record<string, unknown> | undefined): string {
  const name = (toolName || '').replace(/^computer_/, '');
  const inp = input ?? {};
  switch (name) {
    case 'mouse': {
      const action = String(inp.action ?? 'click');
      if (action === 'drag') return `drag (${inp.x ?? '?'}, ${inp.y ?? '?'}) -> (${inp.end_x ?? '?'}, ${inp.end_y ?? '?'})`;
      if (action === 'scroll') return `scroll (${inp.x ?? '?'}, ${inp.y ?? '?'}) delta=${inp.scroll_delta ?? 0}`;
      return `${action} (${inp.x ?? '?'}, ${inp.y ?? '?'})`;
    }
    case 'keyboard': {
      const action = String(inp.action ?? 'type');
      if (action === 'type') return `type "${String(inp.text ?? '').slice(0, 40)}"`;
      const keys = Array.isArray(inp.keys) ? inp.keys.join('+') : String(inp.keys ?? '');
      return `${action} ${keys}`;
    }
    case 'window':
      return `window ${String(inp.action ?? 'focus')} ${String(inp.title_pattern ?? inp.hwnd ?? '')}`.trim();
    case 'wait':
      return `wait ${inp.ms ?? 0}ms`;
    case 'screenshot':
      return `screenshot${inp.region ? ' region' : ''}${inp.with_uia ? ' +uia' : ''}`;
    default:
      return name || 'screenshot';
  }
}

/**
 * Hard cap for the flattened cold-prefix transcript. Per-message truncation
 * alone still lets many short messages add up to an unbounded summarization
 * prompt, so the final transcript keeps a head slice (original goals) and a
 * tail slice (most recent cold context) with an omission marker in between.
 */
export const MAX_TRANSCRIPT_CHARS = 48_000;

function capTranscript(transcript: string, maxChars: number): string {
  if (maxChars <= 0 || transcript.length <= maxChars) return transcript;
  const reserve = `\n\n... [transcript truncated: ${transcript.length} chars omitted] ...\n\n`.length;
  const budget = Math.max(0, maxChars - reserve);
  const headBudget = Math.floor(budget * 0.35);
  let head = transcript.slice(0, headBudget);
  const nlHead = head.lastIndexOf('\n');
  if (nlHead > 0 && nlHead >= headBudget * 0.5) head = head.slice(0, nlHead);
  let tail = transcript.slice(transcript.length - (budget - head.length));
  const nlTail = tail.indexOf('\n');
  if (nlTail >= 0 && nlTail <= tail.length * 0.5) tail = tail.slice(nlTail + 1);
  const omitted = transcript.length - head.length - tail.length;
  return `${head}\n\n... [transcript truncated: ${omitted} chars omitted] ...\n\n${tail}`;
}

/**
 * Flatten messages into a plain-text transcript. Every screenshot becomes a
 * single line `[Step N] <action> -> screenshot (WxH)`.
 */
export function buildCompactionTranscript(
  messages: Message[],
  preservedGlobal?: Set<number>,
  maxChars: number = MAX_TRANSCRIPT_CHARS,
): { transcript: string; collapsedScreenshots: number; totalScreenshots: number; stepCount: number } {
  const toolIndex = new Map<string, { name: string; input: Record<string, unknown> }>();
  for (const m of messages) {
    if (m.role !== 'assistant') continue;
    for (const b of m.content) {
      if (b.type === 'tool_use') toolIndex.set(b.id, { name: b.name, input: b.input });
    }
  }

  const chunks: string[] = [];
  let globalImg = 0;
  let step = 0;
  let collapsed = 0;

  const imageLine = (img: ImageBlock, toolName?: string, input?: Record<string, unknown>): string => {
    const idx = globalImg++;
    step++;
    const kept = preservedGlobal?.has(idx) ?? false;
    if (!kept) collapsed++;
    const caption = img.caption || describeScreenshotAction(toolName ?? 'computer_screenshot', input);
    return `[Step ${step}] ${caption} -> screenshot (${img.width ?? '?'}x${img.height ?? '?'})${kept ? ' [kept]' : ''}`;
  };

  for (const m of messages) {
    if (m.role === 'assistant') {
      const texts: string[] = [];
      const calls: string[] = [];
      for (const b of m.content) {
        if (b.type === 'text' && b.text.trim()) texts.push(b.text.trim());
        else if (b.type === 'tool_use') calls.push(`[tool_call] ${b.name}(${truncateJson(b.input, 400)})`);
      }
      if (texts.length) chunks.push(`### Assistant\n${texts.join('\n')}`);
      if (calls.length) chunks.push(calls.join('\n'));
      continue;
    }

    // user message
    const texts: string[] = [];
    const results: string[] = [];
    for (const b of m.content) {
      if (b.type === 'text' && b.text.trim()) {
        texts.push(truncateText(b.text.trim(), 4000));
      } else if (b.type === 'image') {
        results.push(imageLine(b));
      } else if (b.type === 'tool_result') {
        const info = toolIndex.get(b.toolUseId);
        const label = info ? info.name : 'tool';
        const parts: string[] = [];
        let hasImage = false;
        if (typeof b.content === 'string') {
          parts.push(truncateText(b.content, 2500));
        } else {
          for (const rb of b.content) {
            if (rb.type === 'text') parts.push(truncateText(rb.text, 2500));
            else if (rb.type === 'image') {
              hasImage = true;
              parts.push(imageLine(rb, info?.name, info?.input));
            }
          }
        }
        const body = parts.filter((p) => p !== '').join('\n');
        const header = `[tool_result: ${label}${hasImage ? ' (screenshot)' : ''}${b.isError ? ' ERROR' : ''}]`;
        results.push(body ? `${header}\n${body}` : header);
      }
    }
    if (texts.length) chunks.push(`### User\n${texts.join('\n')}`);
    if (results.length) chunks.push(results.join('\n'));
  }

  return { transcript: capTranscript(chunks.join('\n\n'), maxChars), collapsedScreenshots: collapsed, totalScreenshots: globalImg, stepCount: step };
}

/** Deterministic fallback summary used when the summarization LLM call fails. */
export function fallbackSummary(messages: Message[]): string {
  const edited = new Set<string>();
  const read = new Set<string>();
  const toolCounts = new Map<string, number>();
  let lastUser = '';
  let verified: string[] = [];

  for (const m of messages) {
    if (m.role === 'assistant') {
      for (const b of m.content) {
        if (b.type !== 'tool_use') continue;
        toolCounts.set(b.name, (toolCounts.get(b.name) ?? 0) + 1);
        const p = typeof b.input.path === 'string' ? b.input.path : typeof b.input.file_path === 'string' ? b.input.file_path : '';
        if ((b.name === 'edit_file' || b.name === 'write_file') && p) edited.add(p);
        if (b.name === 'read_file' && p) read.add(p);
      }
    } else {
      for (const b of m.content) {
        if (b.type === 'text' && b.text.trim() && m.meta?.kind !== 'environment' && m.meta?.kind !== 'reminder') {
          lastUser = b.text.trim().slice(0, 500);
        } else if (b.type === 'tool_result' && typeof b.content === 'string' && b.content.startsWith('exit_code:')) {
          const first = b.content.split('\n')[0];
          verified.push(first);
        }
      }
    }
  }
  if (verified.length > 8) verified = verified.slice(-8);

  const lines = [
    '(automatic fallback summary — the compaction model call failed; raw history remains in the session JSONL)',
    '',
    '<goal_and_constraints>',
    lastUser ? `Last user request: ${lastUser}` : 'Goal not recovered — rely on the most recent interaction below.',
    '</goal_and_constraints>',
    '',
    '<files_modified>',
    edited.size ? [...edited].map((p) => `- ${p}`).join('\n') : '(none recorded)',
    '</files_modified>',
    '',
    '<verified_facts>',
    `Tools executed: ${[...toolCounts.entries()].map(([k, v]) => `${k} x${v}`).join(', ') || 'none'}`,
    verified.length ? `Shell results observed:\n${verified.map((v) => `- ${v}`).join('\n')}` : '',
    '</verified_facts>',
    '',
    '<gui_state>',
    '(not summarized; check recent screenshots below if any)',
    '</gui_state>',
    '',
    '<next_steps>',
    'Continue the task from the most recent raw interaction below.',
    '</next_steps>',
  ];
  return lines.filter((l) => l !== undefined).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function isPureToolResult(msg: Message): boolean {
  return msg.role === 'user' && msg.content.length > 0 && msg.content.every((b) => b.type === 'tool_result');
}

function buildSummaryMessage(summary: string): Message {
  const text = [
    '<handoff_summary>',
    summary.trim(),
    '</handoff_summary>',
    'The earlier conversation was compacted into this handoff summary. Continue from it seamlessly; the most recent raw interaction follows below.',
  ].join('\n');
  return { role: 'user', content: [{ type: 'text', text }], meta: { kind: 'compaction' } };
}

/** Message carrying the most recent screenshots across a compaction boundary. */
export function buildPreservedScreenshotMessage(images: ImageBlock[]): Message {
  const blocks: ContentBlock[] = [
    {
      type: 'text',
      text: `[Preserved recent screenshots — the most recent ${images.length} screenshot(s) before compaction, kept for visual continuity]`,
    },
    ...images,
  ];
  return { role: 'user', content: blocks, meta: { kind: 'screenshot' } };
}

export async function compactMessages(input: CompactInput): Promise<CompactOutput> {
  const messages = input.messages;
  const hotTailBudget = input.hotTailTokens ?? 36_000;
  const keepShots = input.guiActive ? (input.keepRecentScreenshots ?? 3) : 0;
  const tokensBefore = input.systemTokens + estimateMessagesTokens(messages);

  // 1. Find the hot-tail boundary: accumulate tokens from the end.
  const msgTokens = messages.map((m) => estimateMessageTokens(m));
  let hotTailStart = messages.length;
  let acc = 0;
  while (hotTailStart > 0 && acc < hotTailBudget) {
    hotTailStart--;
    acc += msgTokens[hotTailStart];
  }
  // Never split an assistant tool_use from its tool_result user message.
  while (hotTailStart > 0 && isPureToolResult(messages[hotTailStart])) hotTailStart--;

  if (hotTailStart <= 0 || messages.length === 0) {
    return {
      summary: '',
      newMessages: messages.slice(),
      coldMessageCount: 0,
      hotTailStart: 0,
      tokensBefore,
      tokensAfter: tokensBefore,
      collapsedScreenshots: 0,
      preservedScreenshots: 0,
      preservedImages: [],
      usedFallback: false,
    };
  }

  const cold = messages.slice(0, hotTailStart);
  const hotTail = messages.slice(hotTailStart);

  // 2. Pick the most recent screenshots to preserve as real images.
  const coldImages = collectImages(cold);
  const hotImageCount = collectImages(hotTail).length;
  const need = Math.max(0, keepShots - hotImageCount);
  const preserved = need > 0 ? coldImages.slice(-need) : [];
  const preservedSet = new Set(preserved.map((p) => p.globalIndex));

  // 3. Build the text transcript (all cold screenshots collapse to one-liners).
  const { transcript, collapsedScreenshots } = buildCompactionTranscript(cold, preservedSet);

  // 4. Summarize (with deterministic fallback).
  let summary = '';
  let usage: Usage | undefined;
  let usedFallback = false;
  const focusLine = input.focus?.trim() ? `\n\nAdditional user focus for this compaction: ${input.focus.trim()}` : '';
  const userContent = `<conversation_transcript>\n${transcript}\n</conversation_transcript>${focusLine}\n\nProduce the handoff summary now, following the required structure exactly.`;
  try {
    const res = await input.summarize(userContent, input.focus);
    summary = (res.text ?? '').trim();
    usage = res.usage;
    if (!summary) throw new Error('empty compaction summary');
  } catch {
    summary = fallbackSummary(cold);
    usedFallback = true;
  }

  // 5. Rebuild: [handoff summary, (preserved screenshots), ...hotTail].
  // Preserved screenshots sit right after the summary (chronologically
  // before the hot tail) and are stored inside the compaction record so
  // JSONL replay reproduces exactly the same array.
  const preservedImages = preserved.map((p) => p.block);
  const newMessages: Message[] = [
    buildSummaryMessage(summary),
    ...(preservedImages.length > 0 ? [buildPreservedScreenshotMessage(preservedImages)] : []),
    ...hotTail,
  ];

  const tokensAfter = input.systemTokens + estimateMessagesTokens(newMessages);
  return {
    summary,
    newMessages,
    coldMessageCount: hotTailStart,
    hotTailStart,
    tokensBefore,
    tokensAfter,
    collapsedScreenshots,
    preservedScreenshots: preserved.length,
    preservedImages,
    usage,
    usedFallback,
  };
}

/** Human readable line for the compaction event card. */
export function formatCompactionLine(tokensBefore: number, tokensAfter: number, coldMessages: number, collapsed: number): string {
  return `compacted ${coldMessages} messages: ${formatTokens(tokensBefore)} → ${formatTokens(tokensAfter)} tokens, ${collapsed} old screenshot(s) collapsed`;
}
