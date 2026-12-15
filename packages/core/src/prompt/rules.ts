/**
 * Rule files (NEKO.md / AGENTS.md / CLAUDE.md), skills discovery, git + env info.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { SkillMeta } from '../types.ts';

export interface LoadedRules {
  globalRules: string;
  projectRules: string;
  projectRulesSource: string;
}

const PROJECT_RULE_FILES = ['NEKO.md', 'AGENTS.md', 'CLAUDE.md'];

export function parseFrontmatter(md: string): { attrs: Record<string, string>; body: string } {
  const text = md.replace(/\r\n/g, '\n');
  if (!text.startsWith('---\n')) return { attrs: {}, body: text.trim() };
  const end = text.indexOf('\n---', 4);
  if (end === -1) return { attrs: {}, body: text.trim() };
  const head = text.slice(4, end);
  let bodyStart = end + 4;
  if (text[bodyStart] === '\n') bodyStart++;
  const attrs: Record<string, string> = {};
  for (const line of head.split('\n')) {
    const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim());
    if (!m) continue;
    let value = m[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    attrs[m[1]] = value;
  }
  return { attrs, body: text.slice(bodyStart).replace(/^\n+/, '').trim() };
}

function readIfExists(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/** Load global rules (~/.nekocoder/NEKO.md) and project rules (NEKO.md > AGENTS.md > CLAUDE.md). */
export function loadRules(cwd: string, configDir: string): LoadedRules {
  const globalRules = (readIfExists(path.join(configDir, 'NEKO.md')) ?? '').trim();
  let projectRules = '';
  let projectRulesSource = 'NEKO.md';
  for (const name of PROJECT_RULE_FILES) {
    const content = readIfExists(path.join(cwd, name));
    if (content !== null) {
      projectRules = content.trim();
      projectRulesSource = name;
      break;
    }
  }
  return { globalRules, projectRules, projectRulesSource };
}

function skillFromFile(file: string, source: 'global' | 'project', fallbackName: string): SkillMeta | null {
  const raw = readIfExists(file);
  if (raw === null) return null;
  const { attrs, body } = parseFrontmatter(raw);
  const name = (attrs.name || fallbackName).trim();
  let description = (attrs.description || '').trim();
  if (!description) {
    const line = body
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('#'));
    description = (line ?? '').slice(0, 160);
  }
  return { name, description, path: path.resolve(file), source };
}

/** Discover skills in `~/.nekocoder/skills/` and `<cwd>/.nekocoder/skills/` (dirs with SKILL.md, or plain .md files). */
export function discoverSkills(cwd: string, configDir: string): SkillMeta[] {
  const found = new Map<string, SkillMeta>();
  const scan = (root: string, source: 'global' | 'project') => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(root, entry.name);
      if (entry.isDirectory()) {
        const meta = skillFromFile(path.join(full, 'SKILL.md'), source, entry.name);
        if (meta) found.set(meta.name, meta);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        const meta = skillFromFile(full, source, entry.name.replace(/\.md$/i, ''));
        if (meta) found.set(meta.name, meta);
      }
    }
  };
  scan(path.join(configDir, 'skills'), 'global');
  scan(path.join(path.resolve(cwd), '.nekocoder', 'skills'), 'project');
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Read the full SKILL.md body for a skill (frontmatter stripped). */
export function loadSkillBody(skill: SkillMeta): string {
  const raw = fs.readFileSync(skill.path, 'utf8');
  return parseFrontmatter(raw).body;
}

/** Format the L3 `<skills_index>` lines. */
export function buildSkillsIndex(skills: SkillMeta[]): string {
  return skills.map((s) => `- ${s.name}: ${s.description} Path: ${s.path}`).join('\n');
}

export function collectGitInfo(cwd: string): { branch?: string; dirty?: string } {
  try {
    const opts = { cwd, timeout: 1500, encoding: 'utf8' as const, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] as Array<'ignore' | 'pipe'> };
    const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], opts).trim();
    const porcelain = execFileSync('git', ['status', '--porcelain'], opts);
    const lines = porcelain.split('\n').filter((l) => l.trim().length > 0);
    if (!branch) return {};
    if (lines.length === 0) return { branch };
    let modified = 0;
    let untracked = 0;
    for (const l of lines) {
      if (l.startsWith('??')) untracked++;
      else modified++;
    }
    const parts: string[] = [];
    if (modified > 0) parts.push(`${modified} modified`);
    if (untracked > 0) parts.push(`${untracked} untracked`);
    return { branch, dirty: parts.join(', ') || `${lines.length} changed` };
  } catch {
    return {};
  }
}

export function collectEnvInfo(): { os: string; shell: string } {
  const release = os.release();
  if (process.platform === 'win32') {
    const build = Number(release.split('.')[2] ?? 0);
    const ver = build >= 22000 ? 'Windows 11' : 'Windows 10';
    return { os: `${ver} (${release})`, shell: 'PowerShell' };
  }
  const shellPath = process.env.SHELL || 'sh';
  return { os: `${os.type()} ${release}`, shell: path.basename(shellPath) };
}
