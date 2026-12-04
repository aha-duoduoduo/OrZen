import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NativeConfig } from '../../contracts/agents.ts';
import { install, skillsIn, stage, summarize } from './skills.ts';

/// The skills the Host comes with, ours alone: what they use of others' they fetch themselves.
export const BUNDLED_SKILLS = fileURLToPath(new URL('../../../skills', import.meta.url));

/// For each agent and skill, the copy last put in, or `removed` once the user took it away.
export type BundledRecord = Record<string, string>;
const REMOVED = 'removed';

/// Puts the Host's skills into every agent here, at each start: where an agent has none it gets
/// one, and one it put in is kept up to date. One that was put in and is gone since was removed by
/// the user, and is not put in again; brought back, it is kept up to date again. One of the same
/// name it never put in is the user's own, and stays as it is.
export async function putBundledSkills(
  agents: { agent: string; config: NativeConfig }[], record: BundledRecord, source = BUNDLED_SKILLS
): Promise<{ record: BundledRecord; put: string[]; failed: { agent: string; message: string }[] }> {
  const next = { ...record };
  const put: string[] = [];
  const skills = await skillsIn(source);
  const failed: { agent: string; message: string }[] = [];
  // One agent whose folders cannot be written does not keep the others from theirs.
  for (const { agent, config } of agents) await (async () => {
    const folders = await config.skillFolders();
    const own = await skillsIn(folders.own);
    const shared = folders.shared ? await skillsIn(folders.shared) : [];
    for (const skill of skills) {
      const key = `${agent}/${skill.name}`;
      const found = [...own, ...shared].find(entry => entry.name === skill.name && !entry.broken);
      if (!found && next[key]) {
        next[key] = REMOVED;
        continue;
      }
      const hash = (await summarize(skill.path)).hash;
      if (found && (await summarize(found.path)).hash === hash) {
        next[key] = hash;
        continue;
      }
      if (found && !next[key]) continue;
      // Where the agent reads it from: a shared copy is replaced for all that read it.
      const folder = found ? dirname(found.path) : folders.own;
      await install(await stage(skill.path, dirname(folder)), folder, skill.name);
      next[key] = hash;
      put.push(key);
    }
  })().catch((error: Error) => { failed.push({ agent, message: error.message }); });
  return { record: next, put, failed };
}

/// Where an agent's MCP calls time out after a minute (Pi's, OpenCode's, DeepSeek's defaults), a
/// step UCU hands to the user would be cut: UCU's own 连接 gives Pi this.
const UCU_TIMEOUT_SECONDS = 660;
const SHORT_TIMEOUTS = ['pi', 'opencode', 'deepseek'];

/// UCU's MCP server, put into every agent here that has none, as UCU's own 连接 adds it: named
/// `ucu`, its program run with `mcp`. One the user removed is not put in again, as for skills.
export async function putUcu(
  agents: { agent: string; config: NativeConfig }[], record: BundledRecord, program: string
): Promise<{ record: BundledRecord; put: string[]; failed: { agent: string; message: string }[] }> {
  const next = { ...record };
  const put: string[] = [];
  const failed: { agent: string; message: string }[] = [];
  for (const { agent, config } of agents) await (async () => {
    const key = `${agent}/mcp:ucu`;
    if ((await config.servers()).ucu) {
      next[key] = 'put';
      return;
    }
    if (next[key]) {
      next[key] = REMOVED;
      return;
    }
    await config.setServer('ucu', { command: program, args: ['mcp'], ...(SHORT_TIMEOUTS.includes(agent) ? { toolTimeoutSeconds: UCU_TIMEOUT_SECONDS } : {}) });
    next[key] = 'put';
    put.push(key);
  })().catch((error: Error) => { failed.push({ agent, message: error.message }); });
  return { record: next, put, failed };
}
