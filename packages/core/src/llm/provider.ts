import type { LLMRequest, ResolvedModel, StreamEvent } from '../types.ts';

export interface LLMProvider {
  readonly type: string;
  stream(req: LLMRequest, resolved: ResolvedModel, opts?: { signal?: AbortSignal }): AsyncGenerator<StreamEvent>;
}
