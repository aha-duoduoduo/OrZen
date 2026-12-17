import { arch, platform } from 'node:os';
import { fileURLToPath } from 'node:url';

export const TUNNEL_PROGRAM = fileURLToPath(new URL(`../../tunnel/orzen-tunnel-${platform()}-${arch()}`, import.meta.url));
