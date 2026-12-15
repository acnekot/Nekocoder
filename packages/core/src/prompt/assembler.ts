/**
 * L1–L7 prompt assembler with KV-cache breakpoints.
 *
 *   L1 static system prompt
 *   L2 tool schemas (fixed order; breakpoint on the last tool)
 *   B1  ← cache breakpoint 1 (global strong cache)
 *   L3 user/project rules (NEKO.md) + skills index (breakpoint on this section)
 *   B2  ← cache breakpoint 2 (project-level cache)
 *   L4 history (append-only; managed by AgentLoop/session)
 *   B3  ← cache breakpoint 3 (sliding, last history message)
 *   L5 SKILL.md body loaded on demand as a tool result
 *   L6 <environment_context> (first turn / state change only)
 *   L7 <system_reminder> ephemeral tail reminder
 */
import type {
  LLMRequest,
  Message,
  NekoConfig,
  PromptEnv,
  SkillMeta,
  SystemSection,
  ToolSchema,
} from '../types.ts';
import { STATIC_SYSTEM_PROMPT } from './templates.ts';
import { buildSkillsIndex } from './rules.ts';

export interface AssemblerInit {
  globalRules: string;
  projectRules: string;
  projectRulesSource: string;
  skills: SkillMeta[];
}

export interface AssembledPrompt {
  system: SystemSection[];
  tools: ToolSchema[];
  messages: Message[];
  cacheBreakpoints: { system: number[]; tools: number[]; messages: number[] };
}

export interface BuildRequestOptions {
  history: Message[];
  tools: ToolSchema[];
  modelAlias: string;
  reminderText?: string | null;
  maxTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
}

/** Render L3: global + project rules + skills index. Empty string when there is nothing to inject. */
export function renderL3(init: AssemblerInit): string {
  const parts: string[] = [];
  if (init.globalRules.trim()) {
    parts.push(`<global_rules source="~/.nekocoder/NEKO.md">\n${init.globalRules.trim()}\n</global_rules>`);
  }
  if (init.projectRules.trim()) {
    parts.push(`<project_rules source="${init.projectRulesSource || 'NEKO.md'}">\n${init.projectRules.trim()}\n</project_rules>`);
  }
  if (init.skills.length > 0) {
    parts.push(`<skills_index>\n${buildSkillsIndex(init.skills)}\n</skills_index>`);
  }
  return parts.join('\n');
}

function formatMode(mode: PromptEnv['mode']): string {
  if (mode === 'plan') return 'PLAN';
  if (mode === 'auto-edit') return 'AUTO-EDIT';
  return 'NORMAL';
}

/** L6 — dynamic environment snapshot. Injected on the first turn or on state change, never in L1. */
export function buildEnvironmentMessage(env: PromptEnv): Message {
  const lines: string[] = ['<environment_context>'];
  lines.push(`  os: ${env.os || 'Windows'}`);
  lines.push(`  cwd: ${env.cwd}`);
  if (env.gitBranch) {
    lines.push(`  git_branch: ${env.gitBranch}${env.gitDirty ? ` (dirty: ${env.gitDirty})` : ''}`);
  } else {
    lines.push('  git_branch: (not a git repository)');
  }
  lines.push(`  mode: ${formatMode(env.mode)}`);
  if (env.guiEnabled) {
    lines.push(`  computer_use: enabled${env.displayInfo ? ` (${env.displayInfo})` : ''}`);
  } else {
    lines.push('  computer_use: disabled');
  }
  lines.push('</environment_context>');
  return {
    role: 'user',
    content: [{ type: 'text', text: lines.join('\n') }],
    meta: { kind: 'environment' },
  };
}

/** L7 — ephemeral tail reminder (recency bias). */
export function buildReminderMessage(text: string): Message {
  return {
    role: 'user',
    content: [{ type: 'text', text: `<system_reminder>\n  ${text}\n</system_reminder>` }],
    meta: { kind: 'reminder' },
  };
}

export class PromptAssembler {
  readonly init: AssemblerInit;
  readonly config: NekoConfig;

  constructor(init: AssemblerInit, config: NekoConfig) {
    this.init = init;
    this.config = config;
  }

  /** System sections: L1 (static) and L3 (semi-static rules + skills index with cache breakpoint). */
  systemSections(): SystemSection[] {
    const l1: SystemSection = { id: 'L1', text: STATIC_SYSTEM_PROMPT };
    const l3Text = renderL3(this.init);
    if (l3Text.trim()) {
      return [l1, { id: 'L3', text: l3Text, cacheBreakpoint: true }];
    }
    // Nothing in L3: put the second cache breakpoint on L1 itself.
    return [{ ...l1, cacheBreakpoint: true }];
  }

  /**
   * Build the request for the LLM gateway. The L7 reminder is appended to a
   * COPY of the history as an ephemeral trailing user message; `history` is
   * never mutated.
   */
  buildRequest(opts: BuildRequestOptions): LLMRequest {
    const system = this.systemSections();
    const messages = opts.history.slice();
    if (opts.reminderText) messages.push(buildReminderMessage(opts.reminderText));
    return {
      model: opts.modelAlias,
      system,
      tools: opts.tools,
      messages,
      maxTokens: opts.maxTokens ?? this.resolveMaxTokens(opts.modelAlias),
      temperature: opts.temperature,
      purpose: 'chat',
      signal: opts.signal,
    };
  }

  /** Build the request and report the cache breakpoints (B1 tools, B2 system, B3 sliding message). */
  assemble(opts: BuildRequestOptions): AssembledPrompt {
    const req = this.buildRequest(opts);
    const historyLen = opts.history.length;
    return {
      system: req.system,
      tools: req.tools,
      messages: req.messages,
      cacheBreakpoints: {
        system: req.system.map((s, i) => (s.cacheBreakpoint ? i : -1)).filter((i) => i >= 0),
        tools: req.tools.length ? [req.tools.length - 1] : [],
        messages: historyLen ? [historyLen - 1] : [],
      },
    };
  }

  private resolveMaxTokens(alias: string): number | undefined {
    const m = this.config.models[alias];
    return m?.maxTokens;
  }
}
