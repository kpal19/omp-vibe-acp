import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Effort,
  type Model,
  type SimpleStreamOptions,
  type ToolCall,
} from "@oh-my-pi/pi-ai";
import type { ProviderConfig } from "@oh-my-pi/pi-coding-agent";
import type { AcpClientCapabilities } from "./protocol.js";
import {
  discoverVibeModels,
  isVibeAcpAvailable,
  VIBE_API_ID,
  VIBE_BASE_URL,
  VIBE_FALLBACK_MODELS,
  VIBE_PROVIDER_ID,
  type VibeModel,
} from "./provider-models.js";
import { VibeSessionPool, type VibeProviderTurnResult } from "./provider-session.js";
import { debugLog } from "./debug.js";
import { formatDuration, previewText } from "./render.js";
import { buildVibeSystemPrompt, type VibeMessage } from "./system-prompt.js";
import { estimateTokens } from "./tokens.js";
import { VIBE_PERMISSIONS, type VibePermission } from "./vibe.js";

export type VibeStreamOptions = Omit<SimpleStreamOptions, "reasoning"> & {
  reasoning?: Effort | "off" | (string & {});
};

export type VibeModelLike = Model<Api> | VibeModel;

const THINKING_LEVEL_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

function snapToAdvertisedLevel(model: VibeModelLike, requested: string): string | undefined {
  const map = (model as VibeModel).thinkingLevelMap;
  if (!map) return undefined;
  const supported = THINKING_LEVEL_ORDER.filter((level) => typeof map[level] === "string");
  if (supported.length === 0) return undefined;
  const requestedIndex = THINKING_LEVEL_ORDER.indexOf(requested);
  let snapped = supported[0];
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const level of supported) {
    const distance = Math.abs(THINKING_LEVEL_ORDER.indexOf(level) - requestedIndex);
    if (
      distance < bestDistance ||
      (distance === bestDistance && THINKING_LEVEL_ORDER.indexOf(level) > THINKING_LEVEL_ORDER.indexOf(snapped))
    ) {
      snapped = level;
      bestDistance = distance;
    }
  }
  return snapped;
}

export interface VibeContext {
  messages: readonly VibeMessage[];
  systemPrompt?: readonly string[];
}

export interface VibeProviderRuntimeSettings {
  mode?: string;
  permission?: VibePermission;
}

export interface VibeProviderUiBridge {
  hasUI: () => boolean;
  confirm?: (title: string, message: string, opts?: { signal?: AbortSignal }) => Promise<boolean>;
  setStatus?: (key: string, text: string | undefined) => void;
}

export interface CreateVibeProviderOptions {
  pool: VibeSessionPool;
  getCwd: () => string;
  getSettings: () => VibeProviderRuntimeSettings;
  ui?: VibeProviderUiBridge;
  /** Override for tests. */
  discoverModels?: typeof discoverVibeModels;
  /** Override for tests. */
  checkAvailable?: typeof isVibeAcpAvailable;
  /** Extra args passed to the ACP binary (used by tests with fake-agent). */
  args?: string[];
  abortGraceMs?: number;
  /** Override for tests; defaults to the process environment. */
  getEnv?: () => NodeJS.ProcessEnv;
}

function parsePermissionEnv(raw: string | undefined): VibePermission | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim() as VibePermission;
  return VIBE_PERMISSIONS.includes(trimmed) ? trimmed : undefined;
}

function resolveThinkingLevel(
  model: VibeModelLike,
  options: VibeStreamOptions | undefined,
): string | undefined {
  const reasoning = options?.reasoning;
  // No explicit level means Pi did not pick one: leave Vibe's own thinking
  // setting alone rather than overwriting a preference the user set in the CLI.
  if (!reasoning) return undefined;
  const thinkingLevelMap = (model as VibeModel).thinkingLevelMap;
  const mapped = thinkingLevelMap?.[reasoning];
  if (typeof mapped === "string" && mapped) return mapped;
  // An explicit level this model does not offer used to send nothing, which
  // left Vibe at whatever `~/.vibe/config.toml` persisted — so asking for
  // "low" against a model that only has off/high ran at high. Snap to the
  // nearest level the model does offer, the same way Pi clamps levels for its
  // own providers, so the choice on screen is the choice that runs.
  const snapped = snapToAdvertisedLevel(model, reasoning);
  if (!snapped) return undefined;
  const snappedValue = thinkingLevelMap?.[snapped];
  if (typeof snappedValue === "string" && snappedValue) return snappedValue;
  return undefined;
}

/**
 * The Pi tools this turn can actually run.
 *
 * Pi declares tools on system messages and can add or remove them later, so the
 * live set is the replay of every `toolsAdded`/`toolsRemoved` in order. Reading
 * it here — rather than assuming a fixed toolset — is what keeps the agent from
 * delegating work this session has no tool for.
 */
export function availableToolNames(messages: readonly VibeMessage[]): Set<string> {
  const names = new Set<string>();
  for (const message of messages) {
    if (message.role !== "system") continue;
    for (const tool of message.toolsAdded ?? []) names.add(tool.name);
    for (const removed of message.toolsRemoved ?? []) names.delete(removed.name);
  }
  return names;
}

/**
 * Client tools to delegate, limited to what Pi can execute.
 *
 * Reads stay with the agent on purpose: Pi's `read` truncates, and content
 * truncated on the way to the model could be written back over the real file.
 * Writes and shell commands are the actions with side effects, so those become
 * Pi tool calls that Pi approves, logs, and renders like any other.
 */
export function deriveCapabilities(messages: readonly VibeMessage[]): AcpClientCapabilities | undefined {
  const names = availableToolNames(messages);
  const capabilities: AcpClientCapabilities = {
    fs: names.has("write") ? { writeTextFile: true } : undefined,
    terminal: names.has("bash"),
  };
  if (!capabilities.fs && !capabilities.terminal) return undefined;
  return capabilities;
}

function emptyUsage(): AssistantMessage["usage"] {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function applyTurnUsage(
  output: AssistantMessage,
  result: VibeProviderTurnResult,
  messages: readonly VibeMessage[],
): void {
  const replyEstimate = estimateTokens(output);
  const occupied = result.contextTokens ?? (result.cancelled
    ? 0
    : messages.reduce((sum, message) => sum + estimateTokens(message), replyEstimate));
  debugLog("turn.usage", { contextTokens: result.contextTokens, replyEstimate, occupied });
  // Pi uses totalTokens for the meter and input + cacheRead for silent
  // overflow detection. Neither may carry Vibe's multi-call spend. ACP
  // reports only combined occupancy, so estimate the visible reply portion
  // and do not invent a cache split for the last model call, even when
  // the turn-wide spend fits inside that occupancy.
  output.usage.output = Math.min(occupied, replyEstimate);
  output.usage.input = occupied - output.usage.output;
  output.usage.totalTokens = occupied;
}

export type VibeStreamFn = (
  model: VibeModelLike,
  context: VibeContext,
  options?: VibeStreamOptions,
) => AssistantMessageEventStream;

export interface VibeProviderHandle {
  readonly config: ProviderConfig;
  readonly streamSimple: VibeStreamFn;
  setEnv(env: Record<string, string | undefined>): void;
}

export function createVibeProvider(deps: CreateVibeProviderOptions): VibeProviderHandle {
  return createVibeRuntime(deps);
}

/** The provider plus the prewarm hook the extension host schedules. */
export function createVibeRuntime(deps: CreateVibeProviderOptions): VibeProviderHandle & {
  prewarm: (model: Model<Api>) => Promise<void>;
} {
  let lastProviderEnv: NodeJS.ProcessEnv | undefined;

  const mergedEnv = (): NodeJS.ProcessEnv => ({
    ...(deps.getEnv?.() ?? process.env),
    ...lastProviderEnv,
  });
  const setEnv = (env: Record<string, string | undefined>): void => {
    lastProviderEnv = env;
  };

  /**
   * Everything a turn needs from settings, environment, and the model.
   *
   * Shared by a real turn and by `prewarm`, so warming an agent cannot
   * negotiate a different contract from the one the first turn will ask for.
   */
  const resolveRuntime = (
    model: VibeModelLike,
    options?: VibeStreamOptions,
  ): {
    env: NodeJS.ProcessEnv;
    hasUI: boolean;
    permission: VibePermission;
    mode: string | undefined;
    thinking: string | undefined;
  } => {
    const env = mergedEnv();
    const settings = deps.getSettings();
    const configuredPermission =
      settings.permission ?? parsePermissionEnv(env.PI_VIBE_ACP_PERMISSION);
    return {
      env,
      hasUI: deps.ui?.hasUI() ?? false,
      // Same posture as Pi's own tools: no dialog per action. Vibe's policy
      // (`mode`) decides what needs approval, and `/vibe permission ask`
      // restores a per-pattern review when you want one.
      permission: configuredPermission ?? "approve",
      mode: settings.mode ?? (env.PI_VIBE_ACP_MODE?.trim() || undefined),
      thinking: resolveThinkingLevel(model, options),
    };
  };

  /**
   * Open the agent for the selected model before the first turn asks for it.
   *
   * Nothing here prompts: spawn, `initialize`, `session/new`, and the first
   * config write are all the handshake work that does not depend on the
   * transcript, and it is the part the user otherwise waits through with
   * nothing on screen.
   */
  const prewarm = (model: Model<Api>): Promise<void> => {
    if (model.provider !== VIBE_PROVIDER_ID) return Promise.resolve();
    const runtime = resolveRuntime(model);
    return deps.pool.prewarm({
      cwd: deps.getCwd(),
      // No prompt yet: the session is created, not prompted. Capabilities are
      // negotiated per toolset at `initialize`, and a prewarm cannot know the
      // transcript's tools, so a bridged turn simply rebuilds its own.
      messages: [],
      model: model.id,
      thinking: runtime.thinking,
      mode: runtime.mode,
      permission: runtime.permission,
      command: runtime.env.VIBE_ACP_BIN,
      args: deps.args,
      env: runtime.env,
      clientName: runtime.env.PI_VIBE_ACP_CLIENT_NAME ?? "pi",
    });
  };

  const discover = deps.discoverModels ?? discoverVibeModels;
  const checkAvailable = deps.checkAvailable ?? isVibeAcpAvailable;

  function streamVibe(
    model: VibeModelLike,
    context: VibeContext,
    options?: VibeStreamOptions,
  ): AssistantMessageEventStream {
    const stream = createAssistantMessageEventStream();

    void (async () => {
      const output: AssistantMessage = {
        role: "assistant",
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: emptyUsage(),
        stopReason: "stop",
        timestamp: Date.now(),
      };

      const dialogLifetime = new AbortController();
      const signal = options?.signal;
      const dialogSignal = signal
        ? AbortSignal.any([signal, dialogLifetime.signal])
        : dialogLifetime.signal;

      const setStatus = (label: string | undefined) => {
        deps.ui?.setStatus?.(VIBE_PROVIDER_ID, label);
      };

      let thinkingIndex = -1;
      let textIndex = -1;

      const ensureThinking = (): number => {
        if (thinkingIndex !== -1) return thinkingIndex;
        // Vibe reasons again between steps: a thought after text closes that
        // text so the next one gets its own block.
        // shortcut: a thought arriving mid-text splits the reply in two, which
        // breaks an open code fence, split on fences if agents reason mid-text.
        closeText();
        thinkingIndex = output.content.length;
        output.content.push({ type: "thinking", thinking: "" });
        stream.push({ type: "thinking_start", contentIndex: thinkingIndex, partial: output });
        return thinkingIndex;
      };

      const closeThinking = (): void => {
        if (thinkingIndex === -1) return;
        const block = output.content[thinkingIndex] as { type: "thinking"; thinking: string };
        stream.push({
          type: "thinking_end",
          contentIndex: thinkingIndex,
          content: block.thinking,
          partial: output,
        });
        thinkingIndex = -1;
      };

      const ensureText = (): number => {
        if (textIndex !== -1) return textIndex;
        closeThinking();
        textIndex = output.content.length;
        output.content.push({ type: "text", text: "" });
        stream.push({ type: "text_start", contentIndex: textIndex, partial: output });
        return textIndex;
      };

      const closeText = (): void => {
        if (textIndex === -1) return;
        const block = output.content[textIndex] as { type: "text"; text: string };
        stream.push({
          type: "text_end",
          contentIndex: textIndex,
          content: block.text,
          partial: output,
        });
        textIndex = -1;
      };

      const turnStartedAt = Date.now();
      try {
        stream.push({ type: "start", partial: output });

        const runtime = resolveRuntime(model, options);
        debugLog("turn.start", { model: model.id, thinking: runtime.thinking });
        const { env, hasUI, permission, mode, thinking } = runtime;
        // Off by default: advertising a capability changes what the agent is
        // allowed to hand us, and vibe-acp 3.1.5 never delegates (see README).
        // Opting in is how a future agent, or a different one, gets Pi's tools.
        const capabilities =
          env.PI_VIBE_ACP_CLIENT_TOOLS?.trim() === "1"
            ? deriveCapabilities(context.messages)
            : undefined;
        const delegated = [
          ...(capabilities?.fs?.writeTextFile ? ["write"] : []),
          ...(capabilities?.terminal ? ["bash"] : []),
        ];
        const systemPrompt = buildVibeSystemPrompt(context.messages, {
          delegated,
          systemPrompt: context.systemPrompt,
        });

        // Name the stage from the first moment: the run starts with a silent
        // handshake that costs seconds, and an empty status bar over a still
        // screen is what "it hangs" looks like.
        setStatus("vibe · starting");

        const result = await deps.pool.runTurn({
          cwd: deps.getCwd(),
          messages: context.messages,
          systemPrompt,
          model: model.id,
          thinking,
          mode,
          permission: permission === "ask" && !hasUI ? "deny" : permission,
          capabilities,
          command: env.VIBE_ACP_BIN,
          args: deps.args,
          env,
          clientName: env.PI_VIBE_ACP_CLIENT_NAME ?? "pi",
          signal,
          abortGraceMs: deps.abortGraceMs,
          confirm:
            permission === "ask" && hasUI && deps.ui?.confirm
              ? ({ title, message }) => deps.ui!.confirm!(title, message, { signal: dialogSignal })
              : undefined,
          onThinkingDelta: (delta) => {
            // The first reasoning chunk is the end of the dead air at turn start.
            if (thinkingIndex === -1) setStatus("vibe · thinking");
            const idx = ensureThinking();
            const block = output.content[idx] as { type: "thinking"; thinking: string };
            block.thinking += delta;
            stream.push({
              type: "thinking_delta",
              contentIndex: idx,
              delta,
              partial: output,
            });
          },
          onTextDelta: (delta) => {
            if (textIndex === -1) setStatus("vibe · replying");
            const idx = ensureText();
            const block = output.content[idx] as { type: "text"; text: string };
            block.text += delta;
            stream.push({
              type: "text_delta",
              contentIndex: idx,
              delta,
              partial: output,
            });
          },
          onToolActivity: (title) => {
            setStatus(`vibe · ${previewText(title, 48)}`);
          },
          onIdle: (silentMs) => {
            const quiet = formatDuration(silentMs);
            if (quiet) setStatus(`vibe · silent ${quiet}`);
          },
        });

        setStatus(undefined);
        debugLog("turn.answered", { model: model.id, ms: Date.now() - turnStartedAt });

        if (result.parks && result.parks.length > 0) {
          // Vibe asked Pi to act in its place. Emit the calls for real: Pi runs
          // them with its own permissions and rendering, and the tool results
          // resume this same Vibe turn on the next request.
          closeThinking();
          closeText();
          for (const park of result.parks) {
            const toolCall: ToolCall = {
              type: "toolCall",
              id: park.id,
              name: park.tool,
              arguments: park.arguments,
            };
            output.content.push(toolCall);
            const contentIndex = output.content.length - 1;
            stream.push({ type: "toolcall_start", contentIndex, partial: output });
            stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: output });
          }
          applyTurnUsage(output, result, context.messages);
          output.stopReason = "toolUse";
          stream.push({ type: "done", reason: "toolUse", message: output });
          stream.end();
          return;
        }

        closeThinking();
        closeText();

        // A thought or a tool call may have closed the reply block already;
        // only a turn that never produced one needs the fallback.
        if (!result.cancelled && !output.content.some((block) => block.type === "text")) {
          const idx = ensureText();
          const fallback = result.text || "(Vibe returned no text)";
          const block = output.content[idx] as { type: "text"; text: string };
          block.text = fallback;
          stream.push({ type: "text_delta", contentIndex: idx, delta: fallback, partial: output });
          stream.push({ type: "text_end", contentIndex: idx, content: fallback, partial: output });
        }

        applyTurnUsage(output, result, context.messages);

        if (result.cancelled) {
          output.stopReason = "aborted";
          output.errorMessage = "Request was aborted";
          stream.push({ type: "error", reason: "aborted", error: output });
          stream.end();
          return;
        }

        output.stopReason = result.stopReason === "max_tokens" ? "length" : "stop";
        result.commitSync(output);
        stream.push({ type: "done", reason: output.stopReason, message: output });
        stream.end();
      } catch (error) {
        setStatus(undefined);
        const aborted = Boolean(signal?.aborted);
        output.stopReason = aborted ? "aborted" : "error";
        output.errorMessage = error instanceof Error ? error.message : String(error);
        stream.push({ type: "error", reason: output.stopReason, error: output });
        stream.end();
      } finally {
        dialogLifetime.abort();
      }
    })();

    return stream;
  }

  const provider: ProviderConfig = {
    baseUrl: VIBE_BASE_URL,
    apiKey: "external-process",
    api: VIBE_API_ID,
    models: [...VIBE_FALLBACK_MODELS],
    streamSimple: streamVibe,
    async fetchDynamicModels() {
      const startedAt = Date.now();
      const env = mergedEnv();
      if (!checkAvailable(env.VIBE_ACP_BIN, env)) return [];
      try {
        const models: VibeModel[] = await discover({
          cwd: deps.getCwd(),
          command: env.VIBE_ACP_BIN,
          args: deps.args,
          env,
          clientName: env.PI_VIBE_ACP_CLIENT_NAME ?? "pi",
        });
        debugLog("models.fetched", { ms: Date.now() - startedAt, count: models.length });
        return models;
      } catch {
        debugLog("models.failed", { ms: Date.now() - startedAt });
        return [...VIBE_FALLBACK_MODELS];
      }
    },
  };
  return { config: provider, streamSimple: streamVibe, setEnv, prewarm };
}

export { VIBE_API_ID, VIBE_PROVIDER_ID };
