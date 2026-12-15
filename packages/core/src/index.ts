/**
 * @nekocoder/core — public API surface.
 */
export * from './types.ts';

// config & rules
export * from './config.ts';
export * from './prompt/rules.ts';
export * from './prompt/templates.ts';
export * from './prompt/assembler.ts';

// context engine
export * from './context/tokens.ts';
export * from './context/truncate.ts';
export * from './context/compactor.ts';
export * from './context/context-manager.ts';

// utils
export * from './utils/diff.ts';

// security
export * from './security/permissions.ts';

// session
export { emptyUsage, addUsage, totalPromptTokens, cacheHitRate, normalizePricing, computeCost, resolvePricing, createStats, accumulateStats, formatUsd, formatCostSummary } from './session/cost.ts';
export { SessionStore, getSessionsRoot, generateSessionId, usageRate, usagePromptTotal } from './session/store.ts';
export type { SessionMeta, LoadedSession } from './session/store.ts';

// llm
export { APIError, abortError, isAbortError, throwIfAborted, parseSSE, apiErrorFromResponse } from './llm/errors.ts';
export type { SSEEvent } from './llm/errors.ts';
export type { LLMProvider } from './llm/provider.ts';
export { LLMGateway, AnthropicProvider, OpenAIProvider, GeminiProvider } from './llm/gateway.ts';
export type { LLMGatewayOptions } from './llm/gateway.ts';
export { ANTHROPIC_VERSION, normalizeAnthropicUsage, toAnthropicMessages, buildAnthropicRequest, anthropicMessagesUrl } from './llm/anthropic.ts';
export { normalizeOpenAIUsage, toOpenAIMessages, buildOpenAIRequest } from './llm/openai.ts';
export { normalizeGeminiUsage, cleanGeminiSchema, toGeminiContents, buildGeminiRequest } from './llm/gemini.ts';
export {
  fetchRemoteModels,
  modelsUrl,
  resolveProviderForAlias,
  findRemoteModel,
  modelAliasForRemote,
  modelConfigForRemote,
} from './llm/models.ts';
export type { RemoteModel, FetchRemoteModelsOptions, ProviderLookup } from './llm/models.ts';

// tools
export { makeError, toDisplayPath, resolveToolPath, globToRegExp, walkFiles, runShellCommand, createCodingTools } from './tools/coding.ts';
export type { WalkedFile, ShellRunResult } from './tools/coding.ts';
export { createSkillTools } from './tools/skills.ts';
export { createGuiTools } from './tools/gui.ts';
export { CANONICAL_TOOL_ORDER, toolToSchema, createDefaultTools, ToolRegistry } from './tools/registry.ts';
export type { ToolListOptions } from './tools/registry.ts';

// gui driver client
export { GuiDriverClient, resolveDriverPath, driverCandidates, expandHome } from './gui/driver-client.ts';
export type { GuiDriverClientOptions, DriverNotificationHandler } from './gui/driver-client.ts';

// mcp
export { McpManager, MCP_PROTOCOL_VERSION } from './mcp/client.ts';
export type { McpToolInfo } from './mcp/client.ts';

// tasks
export * from './tasks/git.ts';
export * from './tasks/patch.ts';
export * from './tasks/store.ts';
export * from './tasks/workspace.ts';
export * from './tasks/brief.ts';
export * from './tasks/manager.ts';
export { createTaskTools, taskToolNames } from './tools/tasks.ts';
export { hasGitRedirectArgs, commandReferencesDir } from './security/permissions.ts';

// loop
export { AgentLoop, messageTokens } from './loop/agent-loop.ts';
export type { AgentLoopOptions } from './loop/agent-loop.ts';
