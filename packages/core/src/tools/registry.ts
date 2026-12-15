/**
 * Built-in tool registry. Canonical order is fixed so the L2 tool-schema
 * prefix stays byte-stable for KV-cache hits.
 */
import type { ToolDefinition, ToolSchema } from '../types.ts';
import { createCodingTools } from './coding.ts';
import { createSkillTools } from './skills.ts';
import { createGuiTools } from './gui.ts';
import { createTaskTools, taskToolNames } from './tasks.ts';

export const CANONICAL_TOOL_ORDER: string[] = [
  'read_file',
  'glob',
  'grep',
  'edit_file',
  'write_file',
  'run_shell',
  'spawn_subagent',
  'todo_write',
  'load_skill',
  'computer_screenshot',
  'computer_mouse',
  'computer_keyboard',
  'computer_window',
  'computer_wait',
  ...taskToolNames(),
];

export function toolToSchema(tool: ToolDefinition): ToolSchema {
  return { name: tool.name, description: tool.description, inputSchema: tool.inputSchema };
}

/** All built-in tools (coding + orchestration + skill + GUI + task). GUI ones are filtered by registry.list(). */
export function createDefaultTools(): ToolDefinition[] {
  return [...createCodingTools(), ...createSkillTools(), ...createGuiTools(), ...createTaskTools()];
}

export interface ToolListOptions {
  guiEnabled: boolean;
  /** extra tools (e.g. MCP) to append after the built-ins */
  extraTools?: ToolDefinition[];
}

export class ToolRegistry {
  private tools = new Map<string, ToolDefinition>();

  constructor(tools?: ToolDefinition[]) {
    for (const t of tools ?? []) this.register(t);
  }

  register(tool: ToolDefinition): void {
    this.tools.set(tool.name, tool);
  }

  unregister(name: string): void {
    this.tools.delete(name);
  }

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  all(): ToolDefinition[] {
    return [...this.tools.values()];
  }

  /** Tools exposed for a request, in canonical fixed order (GUI filtered, extras appended sorted). */
  list(opts: ToolListOptions): ToolDefinition[] {
    const out: ToolDefinition[] = [];
    const used = new Set<string>();
    for (const name of CANONICAL_TOOL_ORDER) {
      const t = this.tools.get(name);
      if (!t) continue;
      if (t.requiresGui && !opts.guiEnabled) continue;
      out.push(t);
      used.add(name);
    }
    const extras: ToolDefinition[] = [];
    for (const t of this.tools.values()) {
      if (used.has(t.name)) continue;
      if (t.requiresGui && !opts.guiEnabled) continue;
      extras.push(t);
    }
    for (const t of opts.extraTools ?? []) extras.push(t);
    extras.sort((a, b) => a.name.localeCompare(b.name));
    out.push(...extras);
    return out;
  }

  schemas(opts: ToolListOptions): ToolSchema[] {
    return this.list(opts).map(toolToSchema);
  }
}
