/**
 * Cost estimation and /cost formatting.
 */
import type { CostSummary, ModelConfig, NekoConfig, Pricing, ResolvedModel, SessionStats, Usage } from '../types.ts';

export function emptyUsage(): Usage {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
}

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
  };
}

export function totalPromptTokens(u: Usage): number {
  return u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens;
}

export function cacheHitRate(u: Usage): number {
  const total = totalPromptTokens(u);
  return total > 0 ? u.cacheReadTokens / total : 0;
}

export function normalizePricing(p?: Partial<Pricing> | null): Pricing | null {
  if (!p || typeof p.inputPerM !== 'number' || typeof p.outputPerM !== 'number') return null;
  return {
    inputPerM: p.inputPerM,
    outputPerM: p.outputPerM,
    cacheReadPerM: typeof p.cacheReadPerM === 'number' ? p.cacheReadPerM : p.inputPerM * 0.1,
    cacheWritePerM: typeof p.cacheWritePerM === 'number' ? p.cacheWritePerM : p.inputPerM * 1.25,
  };
}

/** USD cost of one request. Returns 0 when pricing is unknown. */
export function computeCost(usage: Usage, pricing?: Partial<Pricing> | null): number {
  const p = normalizePricing(pricing);
  if (!p) return 0;
  return (
    (usage.inputTokens * p.inputPerM +
      usage.outputTokens * p.outputPerM +
      usage.cacheReadTokens * (p.cacheReadPerM ?? 0) +
      usage.cacheWriteTokens * (p.cacheWritePerM ?? 0)) /
    1_000_000
  );
}

/**
 * Pricing lookup precedence (later overrides earlier):
 *   model.pricing  →  config.pricing["*"]  →  config.pricing[alias]
 */
export function resolvePricing(
  config: NekoConfig,
  model: ModelConfig | ResolvedModel | undefined,
  alias?: string,
): Pricing | undefined {
  const merged: Partial<Pricing> = {};
  const apply = (p?: Partial<Pricing>) => {
    if (!p) return;
    for (const k of ['inputPerM', 'outputPerM', 'cacheReadPerM', 'cacheWritePerM'] as const) {
      if (typeof p[k] === 'number') merged[k] = p[k] as number;
    }
  };
  if (model && 'pricing' in model && model.pricing) apply(model.pricing);
  if (alias && config.models[alias]?.pricing) apply(config.models[alias].pricing);
  if (config.pricing?.['*']) apply(config.pricing['*']);
  if (alias && config.pricing?.[alias]) apply(config.pricing[alias]);
  return normalizePricing(merged) ?? undefined;
}

export function createStats(now: number = Date.now()): SessionStats {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    requests: 0,
    costUsd: 0,
    lastPromptTokens: 0,
    lastCacheHitRate: 0,
    startedAt: now,
    updatedAt: now,
    tasks: { usage: emptyUsage(), costUsd: 0 },
  };
}

export function accumulateStats(stats: SessionStats, usage: Usage, costUsd: number, ts: number = Date.now()): SessionStats {
  return {
    ...stats,
    inputTokens: stats.inputTokens + usage.inputTokens,
    outputTokens: stats.outputTokens + usage.outputTokens,
    cacheReadTokens: stats.cacheReadTokens + usage.cacheReadTokens,
    cacheWriteTokens: stats.cacheWriteTokens + usage.cacheWriteTokens,
    requests: stats.requests + 1,
    costUsd: stats.costUsd + costUsd,
    lastPromptTokens: totalPromptTokens(usage),
    lastCacheHitRate: cacheHitRate(usage),
    updatedAt: Math.max(ts, stats.startedAt),
  };
}

export function formatUsd(n: number): string {
  if (!Number.isFinite(n)) return '$0.0000';
  if (n !== 0 && Math.abs(n) < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}

function fmtInt(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

export function formatCostSummary(summary: CostSummary): string[] {
  const s = summary.stats;
  const pct = (summary.cacheHitRate * 100).toFixed(1);
  const lines: string[] = [];
  lines.push(`Session cost estimate: ${formatUsd(s.costUsd)}${summary.pricingKnown ? '' : ' (pricing unknown for some/all models — shown as $0)'}`);
  lines.push(`  Requests: ${s.requests}`);
  lines.push(`  Input (uncached): ${fmtInt(s.inputTokens)} tokens`);
  lines.push(`  Output: ${fmtInt(s.outputTokens)} tokens`);
  lines.push(`  Cache read: ${fmtInt(s.cacheReadTokens)} tokens`);
  lines.push(`  Cache write: ${fmtInt(s.cacheWriteTokens)} tokens`);
  lines.push(`  Cache hit rate: ${pct}%`);
  const models = Object.entries(summary.byModel);
  if (models.length) {
    lines.push('  By model:');
    for (const [m, v] of models) {
      lines.push(
        `    ${m}: ${v.requests} req · in ${fmtInt(v.inputTokens)} · out ${fmtInt(v.outputTokens)} · cache read ${fmtInt(v.cacheReadTokens)} · cache write ${fmtInt(v.cacheWriteTokens)} · ${formatUsd(v.costUsd)}`,
      );
    }
  }
  if (summary.tasks) {
    const t = summary.tasks;
    lines.push(`  Delegated tasks: ${formatUsd(t.costUsd)} · in ${fmtInt(t.usage.inputTokens)} · out ${fmtInt(t.usage.outputTokens)} · cache read ${fmtInt(t.usage.cacheReadTokens)} (hit ${(cacheHitRate(t.usage) * 100).toFixed(1)}%)`);
    if (t.items.length) lines.push('  By task:');
    for (const item of t.items) {
      lines.push(
        `    ${item.id} ${item.title ? `"${item.title.slice(0, 40)}" ` : ''}· in ${fmtInt(item.usage.inputTokens)} · out ${fmtInt(item.usage.outputTokens)} · cache hit ${(item.cacheHitRate * 100).toFixed(1)}% · ${formatUsd(item.costUsd)}`,
      );
    }
  }
  return lines;
}
