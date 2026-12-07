import type { ExtensionAPI } from "../compat.js";
import { createVibeProvider, VIBE_PROVIDER_ID } from "../../extensions/lib/provider.ts";
import { VibeSessionPool } from "../../extensions/lib/provider-session.ts";
import { FAKE_AGENT } from "../helpers.ts";

export const MODEL = "mistral-large-4-0";

export default function (pi: ExtensionAPI): void {
  const pool = new VibeSessionPool();
  pi.registerProvider(VIBE_PROVIDER_ID, createVibeProvider({
    pool,
    getCwd: () => process.cwd(),
    getSettings: () => ({ permission: "deny" }),
    args: [FAKE_AGENT, "--behavior", "provider-context", "--model-id", MODEL],
  }).config);
  pi.on("session_shutdown", () => pool.reset());
}
