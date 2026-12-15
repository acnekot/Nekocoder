/**
 * Context Manager (400k): four-level watermark control.
 *   0 .. softLimit (320k)   green — append-only golden zone
 *   softLimit .. hardLimit  soft  — L7 reminder injected, model should converge
 *   >= hardLimit (400k)     hard  — Auto-Compaction triggers
 * Local estimator is calibrated against real API usage every turn.
 */
import type {
  ContextInfo,
  ContextZone,
  ContextConfig,
  LLMRequest,
  SystemSection,
  ToolSchema,
  Usage,
  Message,
} from '../types.ts';
import { estimateRequestTokens, formatTokens } from './tokens.ts';

export const DEFAULT_CONTEXT_CONFIG: ContextConfig = {
  softLimit: 320_000,
  hardLimit: 400_000,
  hotTailTokens: 36_000,
  keepRecentScreenshots: 3,
};

export class ContextManager {
  readonly softLimit: number;
  readonly hardLimit: number;
  readonly hotTailTokens: number;
  readonly keepRecentScreenshots: number;

  /** calibration ratio: actual prompt tokens / estimated prompt tokens (EMA) */
  ratio = 1;
  private hasRatio = false;
  lastActualPromptTokens = 0;
  private lastEstimatedTokens = 0;
  private lastCacheHitRate = 0;

  constructor(opts?: Partial<ContextConfig>) {
    const o = { ...DEFAULT_CONTEXT_CONFIG, ...(opts ?? {}) };
    this.softLimit = o.softLimit;
    this.hardLimit = o.hardLimit;
    this.hotTailTokens = o.hotTailTokens;
    this.keepRecentScreenshots = o.keepRecentScreenshots;
  }

  estimateRequest(req: Pick<LLMRequest, 'system' | 'tools' | 'messages'> | { system: SystemSection[]; tools: ToolSchema[]; messages: Message[] }): number {
    return estimateRequestTokens(req);
  }

  calibrated(estimatedTokens: number): number {
    return Math.max(0, Math.round(estimatedTokens * this.ratio));
  }

  zone(tokens: number): ContextZone {
    if (tokens >= this.hardLimit) return 'hard';
    if (tokens >= this.softLimit) return 'soft';
    return 'green';
  }

  /**
   * Calibrate against the real usage reported by the API for the request
   * whose local estimate was `estimatedPromptTokens`.
   */
  recordUsage(usage: Usage, estimatedPromptTokens: number): void {
    const actual = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
    if (actual > 0) {
      this.lastActualPromptTokens = actual;
      if (estimatedPromptTokens > 0) {
        const observed = actual / estimatedPromptTokens;
        const clamped = Math.min(2.5, Math.max(0.4, observed));
        this.ratio = this.hasRatio ? this.ratio * 0.5 + clamped * 0.5 : clamped;
        this.hasRatio = true;
        this.lastEstimatedTokens = estimatedPromptTokens;
      }
    }
    const denom = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
    this.lastCacheHitRate = denom > 0 ? usage.cacheReadTokens / denom : 0;
  }

  /** L7 tail reminder text for the soft-warning zone, or null outside it. */
  reminderText(tokens: number): string | null {
    if (tokens < this.softLimit) return null;
    return `Context usage is at ${formatTokens(tokens)} / ${formatTokens(this.hardLimit)} tokens. Wrap up current sub-task cleanly before auto-compaction triggers at ${formatTokens(this.hardLimit)}.`;
  }

  info(estimatedTokens: number): ContextInfo {
    const tokens = this.calibrated(estimatedTokens);
    return {
      estimatedTokens,
      tokens,
      limit: this.hardLimit,
      softLimit: this.softLimit,
      percent: this.hardLimit > 0 ? (tokens / this.hardLimit) * 100 : 0,
      zone: this.zone(tokens),
      cacheHitRate: this.lastCacheHitRate,
    };
  }

  reset(): void {
    this.ratio = 1;
    this.hasRatio = false;
    this.lastActualPromptTokens = 0;
    this.lastEstimatedTokens = 0;
    this.lastCacheHitRate = 0;
  }
}
