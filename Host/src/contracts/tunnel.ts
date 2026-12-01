import { arch, platform } from 'node:os';
import { fileURLToPath } from 'node:url';

/// The tunnel's program built for this machine (`scripts/build-tunnel.sh`), in the Host's `tunnel/`
/// folder, which comes along when a version is staged. The tunnel extension serves this Host through
/// it, and a Host whose Claude Code runs on another machine reaches that one through it.
export const TUNNEL_PROGRAM = fileURLToPath(new URL(`../../tunnel/orzen-tunnel-${platform()}-${arch()}`, import.meta.url));
