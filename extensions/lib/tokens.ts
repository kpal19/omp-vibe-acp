import { Tokenizer } from "@oh-my-pi/pi-agent-core";

const tokenizer = new Tokenizer();

export function estimateTokens(message: unknown): number {
  return tokenizer.countMessage(message as Parameters<typeof tokenizer.countMessage>[0]);
}
