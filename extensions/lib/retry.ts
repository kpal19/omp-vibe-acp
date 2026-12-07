import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { VIBE_API_ID, VIBE_PROVIDER_ID } from "./provider-models.js";

const NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN =
  /GoUsageLimitError|FreeUsageLimitError|Monthly usage limit reached|available balance|insufficient_quota|out of budget|quota exceeded|billing/i;
const RETRYABLE_PROVIDER_ERROR_PATTERN =
  /overloaded|rate.?limit|too many requests|429|500|502|503|504|524|service.?unavailable|server.?error|internal.?error|provider.?returned.?error|network.?error|connection.?error|connection.?refused|connection.?lost|other side closed|fetch failed|getaddrinfo|ENOTFOUND|EAI_AGAIN|upstream.?connect|reset before headers|socket hang up|socket connection was closed|timed? out|timeout|terminated|websocket.?closed|websocket.?error|ended without|stream ended before message_stop|stream ended before a terminal response event|http2 request did not get a response|retry delay|you can retry your request|try your request again|please retry your request|ResourceExhausted|no internet connection|couldn.?t reach|couldn.?t connect to|FailedToOpenSocket|ETIMEOUT|ENETUNREACH|EHOSTUNREACH|TLS certificate verification failed/i;

/**
 * Compatibility implementation of historical pi-ai's `isRetryableAssistantError`.
 *
 * Classifies whether a failed assistant message looks like a transient provider
 * or transport error so legacy extensions can decide if the last assistant turn
 * should be restarted. Account/quota limits are treated as non-retryable. This
 * does not implement any retry policy; callers own budget, backoff, and reporting.
 */
export function isRetryableAssistantError(message: AssistantMessage): boolean {
  if (message.stopReason !== "error" || !message.errorMessage) return false;
  const errorMessage = message.errorMessage;
  if (NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN.test(errorMessage)) return false;
  return RETRYABLE_PROVIDER_ERROR_PATTERN.test(errorMessage);
}

/**
 * Whether Pi would replay a failed turn that carried this message.
 *
 * Pi auto-retries a turn when the failed assistant message's text looks like a
 * transient provider or transport error, and it reads nothing else: there is no
 * status code or error class on the contract, so the wording in `errorMessage`
 * is the whole decision. This extension never leans on that to ask for a retry;
 * it asks so it can refuse one. A turn the agent already accepted is not
 * replayable, and refusing means producing a message Pi reads as final.
 *
 * The classifier is copied rather than imported: OMP's compiled loader serves
 * only canonical package roots, so the legacy shim subpath needs a plugin
 * `node_modules` that the container does not install. The patterns still come
 * from the host version; `tests/retry-classification.test.ts` pins where each
 * failure lands.
 */
export function piRetriesFailure(errorMessage: string): boolean {
  const message: AssistantMessage = {
    role: "assistant",
    content: [],
    api: VIBE_API_ID,
    provider: VIBE_PROVIDER_ID,
    model: "",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "error",
    errorMessage,
    timestamp: 0,
  };
  return isRetryableAssistantError(message);
}
