import type { Log } from './contracts/extensions.ts';

/// One JSON object per line, for launchd, systemd and container logs alike.
export const log: Log = (event, details = {}) => {
  const line = JSON.stringify({ time: new Date().toISOString(), event, ...details });
  if (event.endsWith('failed') || event.endsWith('error')) console.error(line);
  else console.log(line);
};
