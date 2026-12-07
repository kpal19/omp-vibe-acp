import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { AssistantMessage } from "./compat.js";
import { MODEL } from "./fixtures/pi-context-extension.ts";

const ompBin = process.env.OMP_BIN ?? "omp";
const extension = fileURLToPath(new URL("./fixtures/pi-context-extension.ts", import.meta.url));

interface OmpEvent {
  type: string;
  reason?: string;
  message?: AssistantMessage | { role: string };
}

test("OMP does not compact when ACP model-call spend exceeds a healthy context", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-vibe-context-"));
  try {
    const state = join(dir, "state");
    const sessions = join(dir, "sessions");
    mkdirSync(state);
    mkdirSync(sessions);
    // Give OMP a valid cut point, so absence of compaction can't be explained
    // by a fixture that was too short to compact.
    writeFileSync(
      join(state, "config.yml"),
      [
        "compaction:",
        "  enabled: true",
        "  reserveTokens: 16384",
        "  keepRecentTokens: 64",
        "",
      ].join("\n"),
    );
    const run = (...args: string[]): OmpEvent[] => {
      const processResult = spawnSync(ompBin, [
        "--no-extensions", "-e", extension, "--model", `vibe/${MODEL}`,
        "--thinking", "low", "--session-dir", sessions, "--mode", "json", "-p", ...args,
      ], {
        cwd: dir,
        env: { ...process.env, PI_CODING_AGENT_DIR: state, VIBE_ACP_BIN: process.execPath },
        encoding: "utf8",
        timeout: 20_000,
      });
      if (processResult.error) throw processResult.error;
      assert.equal(processResult.status, 0, processResult.stderr);
      return processResult.stdout.trim().split("\n").map((line) => JSON.parse(line) as OmpEvent);
    };
    const assertHealthy = (events: OmpEvent[]) => {
      const reply = events.find((e) => e.type === "message_end" && e.message?.role === "assistant")?.message as AssistantMessage | undefined;
      assert.ok(reply);
      assert.equal(reply.stopReason, "stop", reply.errorMessage);
      // OMP may bill the turn's utility call too; the invariant is only that
      // the reported spend is well past the configured reserve, not that it is
      // exactly the fixture's 32k.
      assert.ok(reply.usage.totalTokens >= 32_000);
      assert.deepEqual(events.filter((e) => e.type === "auto_compaction_start").map((e) => e.reason), []);
    };
    assertHealthy(run("Seed fixture content. ".repeat(100)));
    const session = readdirSync(sessions).find((name) => name.endsWith(".jsonl"));
    assert.ok(session);
    assertHealthy(run("--session", join(sessions, session), "Follow-up fixture."));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
