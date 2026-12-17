import { config } from '../config.ts';

export const short = (id: string, keep = 4) => (id.length > keep * 2 + 1 ? `${id.slice(0, keep)}…${id.slice(-keep)}` : id);

export const txUrl = (hash: string) => `${config.explorer}/tx/${hash}`;
export const contractUrl = (id: string) => `${config.explorer}/contract/${id}`;

/** "3m ago", "in 2h 5m", ... */
export function relative(now: number, at: number): string {
  const diff = at - now;
  const abs = Math.abs(diff);
  if (abs < 5) return 'just now';
  const parts =
    abs < 60
      ? `${abs}s`
      : abs < 3600
        ? `${Math.floor(abs / 60)}m`
        : abs < 86_400
          ? `${Math.floor(abs / 3600)}h ${Math.floor((abs % 3600) / 60)}m`
          : `${Math.floor(abs / 86_400)}d ${Math.floor((abs % 86_400) / 3600)}h`;
  return diff >= 0 ? `in ${parts}` : `${parts} ago`;
}

export const clock = (unix: number) =>
  new Date(unix * 1000).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export const nowSecs = () => Math.floor(Date.now() / 1000);
