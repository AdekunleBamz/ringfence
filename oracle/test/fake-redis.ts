import { createServer, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { parse } from '../src/redis.ts';

/**
 * A stand-in for redis-server in tests, so they run where none is installed.
 * It knows the commands the code store and the code limits send (and KEYS,
 * for tests to look in), keeps expiries on a clock tests can move forward,
 * can ask for a password, and can stop answering or drop every connection.
 */
export async function startFakeRedis(opts: { user?: string; password?: string } = {}) {
  const data = new Map<string, { value: string | Map<string, number>; expiresAtMs: number | null }>();
  const sockets = new Set<Socket>();
  let offsetMs = 0;
  let hanging = false;
  const now = () => Date.now() + offsetMs;

  const live = (key: string) => {
    const entry = data.get(key);
    if (entry && entry.expiresAtMs !== null && entry.expiresAtMs <= now()) {
      data.delete(key);
      return undefined;
    }
    return entry;
  };

  const bulk = (value: string | null) => (value === null ? '$-1\r\n' : `$${Buffer.byteLength(value)}\r\n${value}\r\n`);
  const WRONGTYPE = '-WRONGTYPE Operation against a key holding the wrong kind of value\r\n';
  const text = (key: string) => {
    const value = live(key)?.value;
    return typeof value === 'string' ? value : null;
  };
  /** The sorted set at a key, made when asked to, or null when the key holds something else. */
  const zset = (key: string, make: boolean): Map<string, number> | null | undefined => {
    const entry = live(key);
    if (!entry) {
      if (!make) return undefined;
      const set = new Map<string, number>();
      data.set(key, { value: set, expiresAtMs: null });
      return set;
    }
    return typeof entry.value === 'string' ? null : entry.value;
  };
  const score = (s: string) => (s === '-inf' ? -Infinity : s === '+inf' ? Infinity : Number(s));

  function run(cmd: string[], session: { authed: boolean }): string {
    const name = cmd[0].toUpperCase();
    if (name === 'AUTH') {
      const [user, password] = cmd.length === 3 ? [cmd[1], cmd[2]] : ['default', cmd[1]];
      session.authed = password === opts.password && user === (opts.user ?? 'default');
      return session.authed ? '+OK\r\n' : '-WRONGPASS invalid username-password pair or user is disabled.\r\n';
    }
    if (!session.authed) return '-NOAUTH Authentication required.\r\n';
    switch (name) {
      case 'PING':
        return '+PONG\r\n';
      case 'SELECT':
        return '+OK\r\n';
      case 'SET': {
        const [, key, value, ...rest] = cmd;
        let expiresAtMs: number | null = null;
        let onlyNew = false;
        for (let i = 0; i < rest.length; i += 1) {
          const option = rest[i].toUpperCase();
          if (option === 'NX') onlyNew = true;
          else if (option === 'EX') expiresAtMs = now() + Number(rest[++i]) * 1000;
          else if (option === 'PX') expiresAtMs = now() + Number(rest[++i]);
          else return `-ERR syntax error\r\n`;
        }
        if (onlyNew && live(key)) return '$-1\r\n';
        data.set(key, { value, expiresAtMs });
        return '+OK\r\n';
      }
      case 'GET':
        return live(cmd[1]) && text(cmd[1]) === null ? WRONGTYPE : bulk(text(cmd[1]));
      case 'MGET':
        return `*${cmd.length - 1}\r\n${cmd
          .slice(1)
          .map((k) => bulk(text(k)))
          .join('')}`;
      case 'DEL':
        return `:${cmd.slice(1).filter((k) => live(k) && data.delete(k)).length}\r\n`;
      case 'INCR': {
        const entry = live(cmd[1]);
        if (entry && typeof entry.value !== 'string') return WRONGTYPE;
        const n = Number(entry?.value ?? 0);
        if (!Number.isInteger(n)) return '-ERR value is not an integer or out of range\r\n';
        data.set(cmd[1], { value: String(n + 1), expiresAtMs: entry?.expiresAtMs ?? null });
        return `:${n + 1}\r\n`;
      }
      case 'PTTL': {
        const entry = live(cmd[1]);
        if (!entry) return ':-2\r\n';
        return entry.expiresAtMs === null ? ':-1\r\n' : `:${entry.expiresAtMs - now()}\r\n`;
      }
      case 'PEXPIRE': {
        const entry = live(cmd[1]);
        if (!entry) return ':0\r\n';
        entry.expiresAtMs = now() + Number(cmd[2]);
        return ':1\r\n';
      }
      case 'ZADD': {
        const set = zset(cmd[1], true);
        if (!set) return WRONGTYPE;
        let added = 0;
        for (let i = 2; i + 1 < cmd.length; i += 2) {
          if (!set.has(cmd[i + 1])) added += 1;
          set.set(cmd[i + 1], Number(cmd[i]));
        }
        return `:${added}\r\n`;
      }
      case 'ZREM':
      case 'ZREMRANGEBYSCORE': {
        const set = zset(cmd[1], false);
        if (set === null) return WRONGTYPE;
        if (!set) return ':0\r\n';
        const before = set.size;
        if (name === 'ZREM') cmd.slice(2).forEach((m) => set.delete(m));
        else for (const [m, sc] of set) if (sc >= score(cmd[2]) && sc <= score(cmd[3])) set.delete(m);
        if (!set.size) data.delete(cmd[1]);
        return `:${before - set.size}\r\n`;
      }
      case 'ZCARD': {
        const set = zset(cmd[1], false);
        return set === null ? WRONGTYPE : `:${set?.size ?? 0}\r\n`;
      }
      case 'ZRANGE': {
        const set = zset(cmd[1], false);
        if (set === null) return WRONGTYPE;
        const sorted = [...(set ?? [])].sort(([a, x], [b, y]) => x - y || (a < b ? -1 : a > b ? 1 : 0));
        const at = (i: number) => (i < 0 ? sorted.length + i : i);
        const picked = sorted.slice(at(Number(cmd[2])), at(Number(cmd[3])) + 1);
        const withScores = cmd[4]?.toUpperCase() === 'WITHSCORES';
        const items = picked.flatMap(([m, sc]) => (withScores ? [m, String(sc)] : [m]));
        return `*${items.length}\r\n${items.map(bulk).join('')}`;
      }
      case 'KEYS': {
        const keys = [...data.keys()].filter((k) => live(k));
        return `*${keys.length}\r\n${keys.map(bulk).join('')}`;
      }
      default:
        return `-ERR unknown command '${cmd[0]}'\r\n`;
    }
  }

  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    const session = { authed: !opts.password };
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      let at = 0;
      for (;;) {
        const parsed = parse(buffer, at);
        if (!parsed) break;
        at = parsed[1];
        if (!hanging) socket.write(run((parsed[0] as string[]).map(String), session));
      }
      buffer = buffer.subarray(at);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const auth = opts.password ? `${opts.user ?? ''}:${encodeURIComponent(opts.password)}@` : '';

  return {
    url: `redis://${auth}127.0.0.1:${port}`,
    /** Every key that hasn't expired. */
    keys: () => [...data.keys()].filter((k) => live(k)),
    /** Moves the clock forward, for expiry. */
    advance: (ms: number) => {
      offsetMs += ms;
    },
    /** Takes commands but never answers, until turned off again. */
    hang: (on: boolean) => {
      hanging = on;
    },
    /** Cuts every open connection, as a restart or a network blip would. */
    dropConnections: () => sockets.forEach((s) => s.destroy()),
    close: () =>
      new Promise<void>((resolve) => {
        sockets.forEach((s) => s.destroy());
        server.close(() => resolve());
      }),
  };
}
