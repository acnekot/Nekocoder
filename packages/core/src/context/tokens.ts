/**
 * Dependency-free token estimator (CJK aware) + formatting helpers.
 * Calibrated against real API usage by ContextManager.
 */
import type { ContentBlock, Message, SystemSection, ToolSchema } from '../types.ts';

/** Average characters per token for non-CJK text. */
export const CHARS_PER_TOKEN = 3.8;
/** Tokens per CJK / full-width character. */
export const CJK_TOKENS_PER_CHAR = 1.0;
export const PER_MESSAGE_OVERHEAD = 4;
export const PER_SECTION_OVERHEAD = 8;

const CJK_START = 0x2e80;

export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (cp >= CJK_START) cjk++;
    else other++;
  }
  return Math.ceil(cjk * CJK_TOKENS_PER_CHAR + other / CHARS_PER_TOKEN);
}

/** Screenshot token estimate: ~1.2k–1.6k tokens for a <=1280px long-edge image. */
export function estimateImageTokens(width?: number, height?: number): number {
  if (width && height && width > 0 && height > 0) {
    return Math.min(1600, Math.max(800, Math.round((width * height) / 600)));
  }
  return 1600;
}

export function estimateBlockTokens(block: ContentBlock): number {
  switch (block.type) {
    case 'text':
      return estimateTextTokens(block.text);
    case 'thinking':
      return estimateTextTokens(block.thinking);
    case 'image':
      return estimateImageTokens(block.width, block.height);
    case 'tool_use':
      return 12 + estimateTextTokens(block.name) + estimateTextTokens(JSON.stringify(block.input ?? {}));
    case 'tool_result': {
      if (typeof block.content === 'string') return 8 + estimateTextTokens(block.content);
      let sum = 8;
      for (const b of block.content) sum += estimateBlockTokens(b);
      return sum;
    }
    default:
      return 0;
  }
}

export function estimateMessageTokens(message: Message): number {
  let sum = PER_MESSAGE_OVERHEAD;
  for (const b of message.content) sum += estimateBlockTokens(b);
  return sum;
}

export function estimateMessagesTokens(messages: Message[]): number {
  let sum = 0;
  for (const m of messages) sum += estimateMessageTokens(m);
  return sum;
}

export function estimateToolsTokens(tools: ToolSchema[]): number {
  if (!tools.length) return 0;
  return estimateTextTokens(JSON.stringify(tools)) + tools.length * 4;
}

export function estimateSystemTokens(system: SystemSection[]): number {
  let sum = 0;
  for (const s of system) sum += estimateTextTokens(s.text) + PER_SECTION_OVERHEAD;
  return sum;
}

export function estimateRequestTokens(req: { system: SystemSection[]; tools: ToolSchema[]; messages: Message[] }): number {
  let total = estimateSystemTokens(req.system) + estimateToolsTokens(req.tools) + estimateMessagesTokens(req.messages);
  total += 3; // priming overhead
  return total;
}

function trimZero(s: string): string {
  return s.endsWith('.0') ? s.slice(0, -2) : s;
}

export function formatTokens(n: number): string {
  if (!Number.isFinite(n)) return '0';
  const v = Math.max(0, Math.round(n));
  if (v < 1000) return String(v);
  if (v < 1_000_000) return `${trimZero((v / 1000).toFixed(1))}k`;
  return `${trimZero((v / 1_000_000).toFixed(1))}m`;
}
