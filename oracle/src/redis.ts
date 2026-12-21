import { isIP, connect as tcpConnect, type Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';

/** An error reply from Redis, such as WRONGTYPE or NOAUTH. */
export class RedisReplyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RedisReplyError';
  }
}

export type RedisReply = string | number | null | RedisReplyError | RedisReply[];
export type RedisCommand = Array<string | number>;

type Waiting = { resolve: (reply: RedisReply) => void; reject: (err: Error) => void };

/**
 * Just enough of the Redis protocol (RESP2) for the code store, so the oracle
 * needs no Redis library. One connection carries every command in order and
 * the replies come back in the same order. `redis://` and `rediss://` (TLS)
 * URLs work, with a user name, a password and a database number, as Render
 * Key Value, Upstash and a local redis-server hand them out.
 *
 * A dropped connection fails what was waiting on it, and the next command opens
 * a new one. A command with no answer in time closes the connection the same way.
 */
export class RedisClient {
  /** The server, for logs: the URL without user name or password. */
  readonly where: string;
  readonly #url: URL;
  readonly #timeoutMs: number;
  #socket: Socket | null = null;
  #ready: Promise<void> | null = null;
  #waiting: Waiting[] = [];
  #buffer: Buffer = Buffer.alloc(0);

  constructor(url: string, opts: { timeoutMs?: number } = {}) {
    this.#url = new URL(url);
    if (this.#url.protocol !== 'redis:' && this.#url.protocol !== 'rediss:') {
      throw new Error('A Redis URL starts with redis:// or rediss://');
    }
    this.#timeoutMs = opts.timeoutMs ?? 3_000;
    const db = this.#db();
    this.where = `${this.#url.protocol}//${this.#url.hostname}:${this.#port()}${db ? `/${db}` : ''}`;
  }

  /**
   * Sends the commands together and returns their replies in order. An error
   * reply comes back in its command's place as a RedisReplyError. Throws when
   * the server can't be reached or doesn't answer in time.
   */
  async pipeline(commands: RedisCommand[]): Promise<RedisReply[]> {
    await this.#open();
    return this.#send(commands);
  }

  /** Closes the connection. Commands sent later open a new one. */
  close() {
    const socket = this.#socket;
    this.#drop(new Error('connection closed'));
    socket?.end();
  }

  #open(): Promise<void> {
    if (!this.#ready) {
      this.#ready = this.#connect().catch((err: unknown) => {
        this.#drop(err instanceof Error ? err : new Error(String(err)));
        throw err;
      });
    }
    return this.#ready;
  }

  async #connect() {
    const host = this.#url.hostname.replace(/^\[|\]$/g, '');
    const port = this.#port();
    const socket =
      this.#url.protocol === 'rediss:'
        ? tlsConnect({ host, port, servername: isIP(host) ? undefined : host })
        : tcpConnect({ host, port });
    this.#socket = socket;
    socket.setNoDelay(true);
    // A socket that has been replaced may still say something; only the current one counts.
    socket.on('data', (chunk: Buffer) => {
      if (this.#socket === socket) this.#read(chunk);
    });
    socket.on('error', (err) => this.#lost(socket, err));
    socket.on('close', () => this.#lost(socket, new Error('connection closed')));
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`no connection within ${this.#timeoutMs} ms`));
        socket.destroy();
      }, this.#timeoutMs);
      socket.once(this.#url.protocol === 'rediss:' ? 'secureConnect' : 'connect', () => {
        clearTimeout(timer);
        resolve();
      });
      socket.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    const setup: RedisCommand[] = [];
    const password = decodeURIComponent(this.#url.password);
    const user = decodeURIComponent(this.#url.username);
    if (password) setup.push(user ? ['AUTH', user, password] : ['AUTH', password]);
    const db = this.#db();
    if (db) setup.push(['SELECT', db]);
    if (!setup.length) return;
    const replies = await this.#send(setup);
    const failed = replies.find((r) => r instanceof RedisReplyError);
    // Never echo the AUTH command: it holds the password.
    if (failed) throw new Error(`the server refused the connection settings: ${failed.message}`);
  }

  #send(commands: RedisCommand[]): Promise<RedisReply[]> {
    const socket = this.#socket;
    if (!socket || socket.destroyed) return Promise.reject(new Error('not connected'));
    const replies = commands.map(
      () =>
        new Promise<RedisReply>((resolve, reject) => {
          this.#waiting.push({ resolve, reject });
        }),
    );
    socket.write(Buffer.concat(commands.map(encode)));
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error(`no answer within ${this.#timeoutMs} ms`);
        // The replies would arrive out of step with later commands, so this connection is done.
        this.#lost(socket, err);
        socket.destroy();
        reject(err);
      }, this.#timeoutMs);
    });
    return Promise.race([Promise.all(replies), late]).finally(() => clearTimeout(timer));
  }

  #read(chunk: Buffer) {
    this.#buffer = this.#buffer.length ? Buffer.concat([this.#buffer, chunk]) : chunk;
    let at = 0;
    for (;;) {
      let parsed: [RedisReply, number] | null;
      try {
        parsed = parse(this.#buffer, at);
      } catch (err) {
        this.#socket?.destroy(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      if (!parsed) break;
      at = parsed[1];
      this.#waiting.shift()?.resolve(parsed[0]);
    }
    this.#buffer = this.#buffer.subarray(at);
  }

  #lost(socket: Socket, err: Error) {
    if (this.#socket === socket) this.#drop(err);
  }

  #drop(err: Error) {
    const waiting = this.#waiting;
    this.#waiting = [];
    this.#socket = null;
    this.#ready = null;
    this.#buffer = Buffer.alloc(0);
    for (const w of waiting) w.reject(err);
  }

  #port(): number {
    return this.#url.port ? Number(this.#url.port) : 6379;
  }

  #db(): number {
    const db = this.#url.pathname.replace(/^\//, '');
    if (!db) return 0;
    if (!/^\d+$/.test(db)) throw new Error('The database in a Redis URL is a number, as in redis://host:6379/2');
    return Number(db);
  }
}

function encode(command: RedisCommand): Buffer {
  const parts = command.map((arg) => Buffer.from(String(arg)));
  return Buffer.concat([
    Buffer.from(`*${parts.length}\r\n`),
    ...parts.flatMap((p) => [Buffer.from(`$${p.length}\r\n`), p, Buffer.from('\r\n')]),
  ]);
}

/** One reply starting at `at`, and where the next one starts; null until all of it has arrived. */
export function parse(buf: Buffer, at: number): [RedisReply, number] | null {
  const end = buf.indexOf('\r\n', at);
  if (end < 0) return null;
  const type = String.fromCharCode(buf[at]);
  const line = buf.toString('utf8', at + 1, end);
  const next = end + 2;
  switch (type) {
    case '+':
      return [line, next];
    case '-':
      return [new RedisReplyError(line), next];
    case ':':
      return [Number(line), next];
    case '$': {
      const length = Number(line);
      if (length < 0) return [null, next];
      if (buf.length < next + length + 2) return null;
      return [buf.toString('utf8', next, next + length), next + length + 2];
    }
    case '*': {
      const count = Number(line);
      if (count < 0) return [null, next];
      const items: RedisReply[] = [];
      let pos = next;
      for (let i = 0; i < count; i += 1) {
        const item = parse(buf, pos);
        if (!item) return null;
        items.push(item[0]);
        pos = item[1];
      }
      return [items, pos];
    }
    default:
      throw new Error(`Redis sent a reply this client doesn't read (type ${JSON.stringify(type)})`);
  }
}
