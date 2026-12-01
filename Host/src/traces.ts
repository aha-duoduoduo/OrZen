import { appendFileSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentTrace } from './contracts/agents.ts';
import { truncateStrings } from './core/text.ts';

const KEEP_DAYS = 7;
const MAX_FILE_BYTES = 200 * 1024 * 1024;
const FIELD_LIMIT = 8 * 1024;

/// Writes each agent's raw protocol traffic to `<directory>/<agent>-<date>.jsonl`, one record per
/// line, with long strings (images, file contents) cut. Files older than a week are removed.
export function traceWriter(directory: string): (agent: string) => AgentTrace {
  mkdirSync(directory, { recursive: true });
  const cutoff = Date.now() - KEEP_DAYS * 86_400_000;
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    if (statSync(path).mtimeMs < cutoff) rmSync(path, { force: true });
  }
  const sizes = new Map<string, number>();
  return agent => (direction, record) => {
    const path = join(directory, `${agent}-${new Date().toISOString().slice(0, 10)}.jsonl`);
    try {
      const size = sizes.get(path) ?? statSync(path, { throwIfNoEntry: false })?.size ?? 0;
      if (size > MAX_FILE_BYTES) return;
      const line = `${JSON.stringify({ time: new Date().toISOString(), direction, record: truncateStrings(record, FIELD_LIMIT).value })}\n`;
      appendFileSync(path, line);
      sizes.set(path, size + Buffer.byteLength(line));
    } catch {
      // Tracing is for debugging; a full disk must not stop the agent.
    }
  };
}
