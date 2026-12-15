/**
 * Progressive Skills: only metadata is listed in L3 (<skills_index>);
 * the full SKILL.md body is loaded on demand as a tool result (L5).
 */
import type { ToolDefinition } from '../types.ts';
import { discoverSkills, loadSkillBody } from '../prompt/rules.ts';

export function createSkillTools(): ToolDefinition[] {
  return [
    {
      name: 'load_skill',
      description:
        'Load the full SKILL.md instructions for a skill listed in <skills_index>. Call this before performing a task that matches a skill description; the returned text is the skill body (L5).',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Skill name exactly as listed in the skills index' },
        },
        required: ['name'],
        additionalProperties: false,
      },
      permission: 'L0',
      concurrency: 'parallel',
      category: 'skill',
      summarize: (input) => String(input.name ?? ''),
      async execute(input, ctx) {
        const name = String(input.name ?? '').trim();
        if (!name) return { content: 'name is required', isError: true };
        const skills = discoverSkills(ctx.cwd, ctx.config.configDir);
        const skill = skills.find((s) => s.name.toLowerCase() === name.toLowerCase());
        if (!skill) {
          return {
            content: `Skill "${name}" not found. Available skills: ${skills.map((s) => s.name).join(', ') || '(none)'}`,
            isError: true,
          };
        }
        try {
          const body = loadSkillBody(skill);
          return {
            content: `# Skill: ${skill.name}\nPath: ${skill.path}\nSource: ${skill.source}\n\n${body}`,
            meta: { skill: skill.name, path: skill.path, source: skill.source },
          };
        } catch (e) {
          return { content: `Failed to read skill "${name}": ${(e as Error).message}`, isError: true };
        }
      },
    },
  ];
}
