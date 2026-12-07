import type {
  AssistantMessage,
  AssistantMessageEvent,
  Effort,
  Model,
  ToolCall,
  ToolResultMessage,
} from "@oh-my-pi/pi-ai";
import { calculateContextTokens } from "@oh-my-pi/pi-agent-core/compaction/compaction";
import type { ExtensionAPI, Theme } from "@oh-my-pi/pi-coding-agent";
import { getSupportedThinkingLevels as legacyGetSupportedThinkingLevels } from "@oh-my-pi/pi-coding-agent/extensibility/legacy-pi-ai-shim";
import type { VibeModel } from "../extensions/lib/provider-models.js";
import { isRetryableAssistantError } from "../extensions/lib/retry.js";
import type { VibeMessage, VibeSystemMessage } from "../extensions/lib/system-prompt.js";

export type { AssistantMessage, AssistantMessageEvent, Model, ToolCall, ToolResultMessage };
export type { ExtensionAPI, Theme };
export type ThinkingLevel = Effort | "off";
export type Message = VibeMessage;
export type SystemMessage = VibeSystemMessage;
export type TranscriptContext = { messages: VibeMessage[] };
export interface AuthContext {
  env(name: string): Promise<string | undefined>;
  fileExists?(path: string): Promise<boolean>;
}
export { calculateContextTokens, isRetryableAssistantError };
export { estimateTokens } from "../extensions/lib/tokens.js";
export function getSupportedThinkingLevels(model: unknown) {
  const vibeModel = model as VibeModel;
  const levels = legacyGetSupportedThinkingLevels(vibeModel as unknown as Model);
  return levels.filter((level) => vibeModel.thinkingLevelMap?.[level] !== null);
}
