import type { Api, Message, Model, ThinkingLevel } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";

import type { Note } from "./background.ts";
import { handoffContext, handoffNote } from "./handoff.ts";

export interface NoteRequest {
  registry: ModelRegistry;
  model: Model<Api>;
  sessionId: string;
  /** Live context without reserialization; prompt-cache reuse is provider-dependent. */
  messages: readonly Message[];
  /** Some Anthropic models drop the cached messages when this differs from the session's level. */
  reasoning: ThinkingLevel | undefined;
  focus?: string | undefined;
  signal: AbortSignal;
  maxTokens: number;
  timeoutMs: number;
}

/** Sends no tool choice, like the agent: Anthropic drops the cached messages when it differs. */
export async function requestNote(request: NoteRequest): Promise<Note> {
  const context = handoffContext(request.messages, request.focus);
  const response = await request.registry
    .streamSimple(request.model, context, {
      ...(request.reasoning === undefined ? {} : { reasoning: request.reasoning }),
      maxTokens: request.maxTokens,
      signal: request.signal,
      sessionId: request.sessionId,
      timeoutMs: request.timeoutMs,
    })
    .result();
  const note = handoffNote(response);
  if (note === undefined) throw new Error("the note is empty");
  return { note, usage: response.usage };
}
