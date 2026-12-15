/**
 * Minimal MCP (Model Context Protocol) client over stdio (newline-delimited JSON-RPC 2.0).
 * Supports: initialize handshake, tools/list, tools/call.
 * Tool names are exposed as `mcp__<server>__<tool>`.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import readline from 'node:readline';
import type { MCPServerConfig, ToolDefinition, ToolSchema } from '../types.ts';

export const MCP_PROTOCOL_VERSION = '2024-11-05';

export interface McpToolInfo {
  server: string;
  /** original tool name on the server */
  name: string;
  /** namespaced name exposed to the model: mcp__<server>__<tool> */
  fullName: string;
  description: string;
  inputSchema: ToolSchema['inputSchema'];
}

interface PendingCall {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
  method: string;
}

interface McpConnection {
  name: string;
  proc: ChildProcessWithoutNullStreams;
  pending: Map<number, PendingCall>;
  nextId: number;
  tools: McpToolInfo[];
  stderrTail: string;
  closed: boolean;
}

function sanitizePart(s: string): string {
  return s.replace(/[^A-Za-z0-9_-]/g, '_');
}

function normalizeSchema(raw: unknown): ToolSchema['inputSchema'] {
  if (raw && typeof raw === 'object' && (raw as { type?: unknown }).type === 'object') {
    const r = raw as { properties?: Record<string, unknown>; required?: unknown };
    return {
      type: 'object',
      properties: r.properties && typeof r.properties === 'object' ? r.properties : {},
      ...(Array.isArray(r.required) ? { required: r.required.map(String) } : {}),
    };
  }
  return { type: 'object', properties: {} };
}

export class McpManager {
  private conns = new Map<string, McpConnection>();
  private errorList: string[] = [];
  private requestTimeoutMs: number;

  constructor(opts?: { requestTimeoutMs?: number }) {
    this.requestTimeoutMs = opts?.requestTimeoutMs ?? 20_000;
  }

  errors(): string[] {
    return [...this.errorList];
  }

  /** Spawn every enabled server, handshake and fetch its tools. Failures are collected, never thrown. */
  async connect(servers: Record<string, MCPServerConfig>): Promise<void> {
    this.errorList = [];
    for (const [name, cfg] of Object.entries(servers ?? {})) {
      if (!cfg || cfg.enabled === false || !cfg.command) continue;
      try {
        await this.connectOne(name, cfg);
      } catch (e) {
        this.errorList.push(`${name}: ${(e as Error).message}`);
      }
    }
  }

  private async connectOne(name: string, cfg: MCPServerConfig): Promise<void> {
    let proc: ChildProcessWithoutNullStreams;
    try {
      proc = spawn(cfg.command, cfg.args ?? [], {
        env: { ...process.env, ...(cfg.env ?? {}) },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: process.platform === 'win32',
      });
    } catch (e) {
      throw new Error(`failed to spawn "${cfg.command}": ${(e as Error).message}`);
    }
    const conn: McpConnection = { name, proc, pending: new Map(), nextId: 1, tools: [], stderrTail: '', closed: false };
    conn.proc.stderr?.on('data', (d: Buffer) => {
      conn.stderrTail = (conn.stderrTail + d.toString('utf8')).slice(-2000);
    });
    conn.proc.on('exit', () => {
      conn.closed = true;
      for (const [id, p] of conn.pending) {
        clearTimeout(p.timer);
        p.reject(new Error(`MCP server "${name}" exited while waiting for ${p.method}`));
        conn.pending.delete(id);
      }
    });
    conn.proc.on('error', (err) => {
      conn.stderrTail = `${conn.stderrTail}\n${err.message}`.slice(-2000);
    });
    const rl = readline.createInterface({ input: conn.proc.stdout });
    rl.on('line', (line) => this.handleLine(conn, line));
    this.conns.set(name, conn);

    try {
      await this.rpc(conn, 'initialize', {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'nekocoder', version: '0.1.0' },
      });
      this.notify(conn, 'notifications/initialized', {});
      const listed = (await this.rpc(conn, 'tools/list', {})) as { tools?: unknown[] };
      const tools = Array.isArray(listed?.tools) ? listed.tools : [];
      for (const raw of tools) {
        if (!raw || typeof raw !== 'object') continue;
        const t = raw as Record<string, unknown>;
        const orig = String(t.name ?? '');
        if (!orig) continue;
        conn.tools.push({
          server: name,
          name: orig,
          fullName: `mcp__${sanitizePart(name)}__${sanitizePart(orig)}`,
          description: String(t.description ?? ''),
          inputSchema: normalizeSchema(t.inputSchema),
        });
      }
    } catch (e) {
      const tail = conn.stderrTail.trim().slice(-200);
      try {
        conn.proc.kill();
      } catch {
        // ignore
      }
      this.conns.delete(name);
      throw new Error(`${(e as Error).message}${tail ? ` — ${tail}` : ''}`);
    }
  }

  private handleLine(conn: McpConnection, line: string): void {
    const text = line.trim();
    if (!text) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }
    const id = msg.id;
    if (id !== undefined && id !== null) {
      if (typeof msg.method === 'string') {
        // Server → client request.
        if (msg.method === 'ping') {
          try {
            conn.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, result: {} }) + '\n');
          } catch {
            // ignore
          }
        } else {
          try {
            conn.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${msg.method}` } }) + '\n');
          } catch {
            // ignore
          }
        }
        return;
      }
      const p = conn.pending.get(Number(id));
      if (!p) return;
      conn.pending.delete(Number(id));
      clearTimeout(p.timer);
      const err = msg.error as { message?: string } | undefined;
      if (err) p.reject(new Error(`${p.method}: ${err.message ?? JSON.stringify(err)}`));
      else p.resolve(msg.result);
    }
  }

  private notify(conn: McpConnection, method: string, params: Record<string, unknown>): void {
    try {
      conn.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    } catch {
      // ignore
    }
  }

  private rpc(conn: McpConnection, method: string, params: Record<string, unknown>): Promise<unknown> {
    if (conn.closed) return Promise.reject(new Error(`MCP server "${conn.name}" is not running`));
    const id = conn.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        conn.pending.delete(id);
        reject(new Error(`${method} timed out after ${this.requestTimeoutMs}ms`));
      }, this.requestTimeoutMs);
      timer.unref?.();
      conn.pending.set(id, { resolve, reject, timer, method });
      try {
        conn.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      } catch (e) {
        clearTimeout(timer);
        conn.pending.delete(id);
        reject(new Error(`failed to write to MCP server "${conn.name}": ${(e as Error).message}`));
      }
    });
  }

  listTools(): McpToolInfo[] {
    const out: McpToolInfo[] = [];
    for (const conn of this.conns.values()) out.push(...conn.tools);
    return out;
  }

  toolSchemas(): ToolSchema[] {
    return this.listTools().map((t) => ({
      name: t.fullName,
      description: `[MCP server: ${t.server}] ${t.description}`.trim(),
      inputSchema: t.inputSchema,
    }));
  }

  /** ToolDefinitions for the ToolRegistry (permission L1, serial). */
  toolDefinitions(): ToolDefinition[] {
    return this.listTools().map((t) => ({
      name: t.fullName,
      description: `[MCP server: ${t.server}] ${t.description}`.trim(),
      inputSchema: t.inputSchema,
      permission: 'L1',
      concurrency: 'serial',
      category: 'mcp',
      mutating: true,
      summarize: (input) => `${t.server}/${t.name}(${JSON.stringify(input).slice(0, 80)})`,
      execute: async (input) => {
        try {
          const text = await this.callTool(t.fullName, input);
          return { content: text || '(empty result)' };
        } catch (e) {
          return { content: `MCP tool failed: ${(e as Error).message}`, isError: true };
        }
      },
    }));
  }

  async callTool(fullName: string, input: Record<string, unknown>): Promise<string> {
    const info = this.listTools().find((t) => t.fullName === fullName);
    if (!info) throw new Error(`Unknown MCP tool: ${fullName}`);
    const conn = this.conns.get(info.server);
    if (!conn) throw new Error(`MCP server "${info.server}" is not connected`);
    const result = (await this.rpc(conn, 'tools/call', { name: info.name, arguments: input ?? {} })) as Record<string, unknown>;
    const content = Array.isArray(result?.content) ? (result.content as Record<string, unknown>[]) : [];
    const texts: string[] = [];
    for (const part of content) {
      if (part && part.type === 'text' && typeof part.text === 'string') texts.push(part.text);
      else if (part && part.type === 'image') texts.push('[image content omitted]');
      else if (part && typeof part.text === 'string') texts.push(part.text);
    }
    const text = texts.join('\n');
    if (result?.isError) throw new Error(text || 'MCP tool returned an error');
    return text || (result !== undefined ? JSON.stringify(result) : '');
  }

  async closeAll(): Promise<void> {
    for (const conn of this.conns.values()) {
      conn.closed = true;
      for (const [id, p] of conn.pending) {
        clearTimeout(p.timer);
        p.reject(new Error('MCP manager closed'));
        conn.pending.delete(id);
      }
      try {
        conn.proc.stdin.end();
      } catch {
        // ignore
      }
      try {
        conn.proc.kill();
      } catch {
        // ignore
      }
    }
    this.conns.clear();
  }
}
