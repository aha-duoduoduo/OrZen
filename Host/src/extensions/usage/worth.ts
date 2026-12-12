import type { Tally } from './ledger.ts';

// What usage is worth, to compare conversations and read a share of an account's allowance from it.

/// Dollars a million tokens of input and of cached input, by model, as Pi's model list has them
/// (1.9.1, 2026-12-13). In all of them output costs five times the input.
const PRICES: [RegExp, number, number][] = [
  [/fable/, 8, 0.2], [/opus-4/, 5, 0.5], [/opus/, 4, 0.2], [/sonnet/, 2, 0.1], [/haiku/, 0.1, 0.01],
  [/gpt-[\d.]+-astra/, 8, 0.4], [/gpt-[\d.]+-sol/, 2, 0.1], [/gpt-[\d.]+-terra/, 1, 0.05], [/gpt-[\d.]+-luna/, 0.1, 0.01],
  [/gemini-4-neon/, 3, 0.15], [/gemini-4-(argon|carbon)/, 4, 0.2], [/gemini-4-hydrogen/, 1.5, 0.075]
];
const OUTPUT = 5;
/// Writing the cache, over the input's price: for the hour Claude Code keeps it, and for the others.
const WRITE_HOUR = 2;
const WRITE = 1.25;

export interface Worth {
  /// Dollars: what the agent said it cost, else by the prices.
  cost: number;
  /// Some of it is by the prices.
  reckoned: boolean;
  /// What of it went to reading the cache, writing it, and output.
  read: number;
  write: number;
  output: number;
  /// Tokens of models with no known price, in no cost.
  unpriced: number;
}

export function worth(agent: string, model: string, used: Tally): Worth {
  const price = PRICES.find(([name]) => name.test(model));
  if (!price) return { cost: used.costUSD, reckoned: false, read: 0, write: 0, output: 0, unpriced: used.costUSD ? 0 : used.tokens };
  const [, input, cached] = price;
  const read = used.cacheReadTokens * cached / 1e6;
  const write = used.cacheWriteTokens * input * (agent === 'claude-code' ? WRITE_HOUR : WRITE) / 1e6;
  const output = used.outputTokens * input * OUTPUT / 1e6;
  const whole = used.inputTokens * input / 1e6 + read + write + output;
  // The parts keep their proportions where the agent's own figure differs.
  const scale = used.costUSD && whole ? used.costUSD / whole : 1;
  return { cost: whole * scale, reckoned: !used.costUSD && whole > 0, read: read * scale, write: write * scale, output: output * scale, unpriced: 0 };
}
