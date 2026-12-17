import type { Log } from './contracts/extensions.ts';

export const log: Log = (event, details = {}) => {
  const line = JSON.stringify({ time: new Date().toISOString(), event, ...details });
  if (event.endsWith('failed') || event.endsWith('error')) console.error(line);
  else console.log(line);
};
