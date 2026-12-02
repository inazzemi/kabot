import { connect } from "cloudflare:sockets";
import { emailSite, ingestEmail } from "./email";
import { intVar, type Env } from "./env";

/**
 * A minimal IMAP4rev1 client: enough to log in, open a folder read-only,
 * search by UID and fetch raw messages. Literals ({n}) are read as bytes, so
 * message bodies arrive unchanged.
 */
export class ImapClient {
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private writer: WritableStreamDefaultWriter<Uint8Array>;
  private buffer: Uint8Array = new Uint8Array(0);
  private tag = 0;

  constructor(readable: ReadableStream<Uint8Array>, writable: WritableStream<Uint8Array>) {
    this.reader = readable.getReader();
    this.writer = writable.getWriter();
  }

  private async next(): Promise<Uint8Array> {
    const { value, done } = await this.reader.read();
    if (done) throw new Error("IMAP connection closed");
    return value;
  }

  private async readLine(): Promise<string> {
    // Lines are short; only the buffered tail is scanned, with native indexOf.
    let from = 0;
    for (;;) {
      for (let i = this.buffer.indexOf(13, from); i >= 0; i = this.buffer.indexOf(13, i + 1)) {
        if (this.buffer[i + 1] === 10) {
          const line = latin1(this.buffer.subarray(0, i));
          this.buffer = this.buffer.subarray(i + 2);
          return line;
        }
      }
      from = Math.max(0, this.buffer.length - 1);
      const chunk = await this.next();
      const joined = new Uint8Array(this.buffer.length + chunk.length);
      joined.set(this.buffer);
      joined.set(chunk, this.buffer.length);
      this.buffer = joined;
    }
  }

  /** Reads exactly n bytes into one preallocated array, so large literals are copied once. */
  private async readBytes(n: number): Promise<Uint8Array> {
    const out = new Uint8Array(n);
    let filled = Math.min(n, this.buffer.length);
    out.set(this.buffer.subarray(0, filled));
    this.buffer = this.buffer.subarray(filled);
    while (filled < n) {
      const chunk = await this.next();
      const take = Math.min(n - filled, chunk.length);
      out.set(chunk.subarray(0, take), filled);
      filled += take;
      if (take < chunk.length) this.buffer = chunk.subarray(take);
    }
    return out;
  }

  /** Reads the server greeting. */
  async greeting(): Promise<void> {
    const line = await this.readLine();
    if (!/^\* (OK|PREAUTH)/i.test(line)) throw new Error(`IMAP greeting: ${line.slice(0, 120)}`);
  }

  /** Sends a command and collects untagged lines and literals until its tagged reply. */
  async command(text: string): Promise<{ lines: string[]; literals: Uint8Array[] }> {
    const tag = `K${++this.tag}`;
    await this.writer.write(new TextEncoder().encode(`${tag} ${text}\r\n`));
    const lines: string[] = [];
    const literals: Uint8Array[] = [];
    for (;;) {
      let line = await this.readLine();
      // A line ending in {n} is followed by n raw bytes, then the rest of the line.
      for (let m = line.match(/\{(\d+)\}$/); m; m = line.match(/\{(\d+)\}$/)) {
        literals.push(await this.readBytes(Number(m[1])));
        line = `${line.slice(0, -m[0].length)}\0${await this.readLine()}`;
      }
      if (line.startsWith(`${tag} `)) {
        const status = line.slice(tag.length + 1);
        if (!/^OK/i.test(status)) throw new Error(`IMAP ${text.split(" ")[0]} failed: ${status.slice(0, 160)}`);
        return { lines, literals };
      }
      lines.push(line);
    }
  }

  async login(user: string, password: string): Promise<void> {
    await this.command(`LOGIN ${quote(user)} ${quote(password)}`);
  }

  /** Opens a folder read-only, so nothing is marked as read. */
  async examine(folder: string): Promise<{ uidValidity: number; uidNext: number }> {
    const { lines } = await this.command(`EXAMINE ${quote(folder)}`);
    const find = (key: string) => Number(lines.join("\n").match(new RegExp(`\\[${key} (\\d+)\\]`, "i"))?.[1] ?? 0);
    return { uidValidity: find("UIDVALIDITY"), uidNext: find("UIDNEXT") };
  }

  /** UIDs greater than `after`, oldest first. */
  async uidsAfter(after: number): Promise<number[]> {
    const { lines } = await this.command(`UID SEARCH UID ${after + 1}:*`);
    const uids = lines
      .filter((l) => /^\* SEARCH/i.test(l))
      .flatMap((l) => l.slice(8).trim().split(/\s+/))
      .map(Number)
      // "n:*" always matches the newest message, even when its UID is lower than n.
      .filter((u) => Number.isSafeInteger(u) && u > after);
    return [...new Set(uids)].sort((a, b) => a - b);
  }

  /** UIDs of messages received on or after a date, oldest first. */
  async uidsSince(date: Date): Promise<number[]> {
    const { lines } = await this.command(`UID SEARCH SINCE ${imapDate(date)}`);
    const uids = lines
      .filter((l) => /^\* SEARCH/i.test(l))
      .flatMap((l) => l.slice(8).trim().split(/\s+/))
      .map(Number)
      .filter((u) => Number.isSafeInteger(u) && u > 0);
    return [...new Set(uids)].sort((a, b) => a - b);
  }

  /** The raw RFC 822 message with this UID, without setting \Seen. */
  async fetchRaw(uid: number): Promise<Uint8Array | null> {
    const { literals } = await this.command(`UID FETCH ${uid} (UID BODY.PEEK[])`);
    return literals[0] ?? null;
  }

  async logout(): Promise<void> {
    try {
      await this.command("LOGOUT");
    } catch {
      // The server may close the connection before replying.
    }
  }
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** A date in IMAP's SEARCH format, such as 29-Nov-2026. */
export function imapDate(date: Date): string {
  return `${date.getUTCDate()}-${MONTHS[date.getUTCMonth()]}-${date.getUTCFullYear()}`;
}

/** Rejects when a promise takes longer than `ms`, so a stalled server cannot hold a run open. */
export function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms / 1000}s`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const LATIN1 = new TextDecoder("latin1");

function latin1(bytes: Uint8Array): string {
  return LATIN1.decode(bytes);
}

/** An IMAP quoted string. */
export function quote(value: string): string {
  return `"${value.replace(/[\\"]/g, (c) => `\\${c}`)}"`;
}

export type ImapAccount = { user: string; password: string; host: string; port: number; folder: string };

/** IMAP_USERS lists mailboxes; the Nth one's password is the secret IMAP_PASSWORD_N. */
export function imapAccounts(env: Env): ImapAccount[] {
  const host = env.IMAP_HOST?.trim();
  if (!host) return [];
  const port = intVar(env.IMAP_PORT, 993);
  const folder = env.IMAP_FOLDER?.trim() || "INBOX";
  const vars = env as unknown as Record<string, string | undefined>;
  return (env.IMAP_USERS ?? "")
    .split(",")
    .map((u) => u.trim())
    .filter(Boolean)
    .flatMap((user, i) => {
      const password = vars[`IMAP_PASSWORD_${i + 1}`];
      return password ? [{ user, password, host, port, folder }] : [];
    });
}

type State = { account: string; uid_validity: number; last_uid: number; pending_uid: number | null; pending_tries: number };

/** Most emails taken per mailbox per run, so one run stays short; the rest wait for the next run. */
const PER_RUN = 3;
/** Runs that may die on the same email before it is skipped. */
const MAX_TRIES = 2;
/** Longest time one IMAP step may take. */
const STEP_TIMEOUT = 30_000;

/**
 * Checks one mailbox for email newer than the last UID seen and ingests it.
 * The first run only records where the mailbox is, so history is not posted;
 * use scripts/import-imap.py for older email.
 */
export async function pollAccount(env: Env, account: ImapAccount, open = openSocket): Promise<{ ingested: number }> {
  const site = await emailSite(env);
  if (!site) throw new Error("EMAIL_SITE_ID does not name an existing site.");
  const key = `${account.user}@${account.host}/${account.folder}`;
  const client = await withTimeout(open(account), STEP_TIMEOUT, "IMAP connect");
  try {
    await withTimeout(client.greeting(), STEP_TIMEOUT, "IMAP greeting");
    await withTimeout(client.login(account.user, account.password), STEP_TIMEOUT, "IMAP login");
    const { uidValidity, uidNext } = await withTimeout(client.examine(account.folder), STEP_TIMEOUT, "IMAP EXAMINE");
    const state = await env.DB.prepare("SELECT * FROM imap_state WHERE account = ?").bind(key).first<State>();

    if (!state || state.uid_validity !== uidValidity) {
      // New mailbox, or the server renumbered it: start from now.
      const start = Math.max(0, (uidNext || 1) - 1);
      await saveState(env, key, uidValidity, start, null);
      return { ingested: 0 };
    }

    let last = state.last_uid;
    let ingested = 0;
    for (const uid of (await withTimeout(client.uidsAfter(last), STEP_TIMEOUT, "IMAP SEARCH")).slice(0, PER_RUN)) {
      // A run killed mid-email (CPU or memory limit) leaves pending_uid set; give up after MAX_TRIES.
      const tries = state.pending_uid === uid ? state.pending_tries + 1 : 1;
      if (tries > MAX_TRIES) {
        console.error("imap_skipped", key, uid);
      } else {
        await env.DB.prepare("UPDATE imap_state SET pending_uid = ?, pending_tries = ? WHERE account = ?").bind(uid, tries, key).run();
        const raw = await withTimeout(client.fetchRaw(uid), STEP_TIMEOUT, "IMAP FETCH");
        if (raw) {
          await ingestEmail(env, site, raw.buffer as ArrayBuffer);
          ingested++;
        }
      }
      last = uid;
      await saveState(env, key, uidValidity, last, null);
    }
    if (!ingested) await saveState(env, key, uidValidity, last, null);
    return { ingested };
  } catch (error) {
    const message = String(error instanceof Error ? error.message : error).slice(0, 300);
    console.error("imap_failed", key, message);
    await env.DB.prepare("UPDATE imap_state SET error = ?, checked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE account = ?")
      .bind(message, key)
      .run();
    throw error;
  } finally {
    await withTimeout(client.logout(), 5_000, "IMAP LOGOUT").catch(() => {});
  }
}

export type BackfillResult = { found: number; ingested: number; duplicates: number; next: number; done: boolean };

/**
 * Ingests email received since `days` ago with a UID above `after`, at most
 * `limit` per call. Call again with `next` until `done`. Email already posted
 * is skipped by Message-ID, so overlapping with polling is harmless.
 */
export async function backfillAccount(
  env: Env,
  account: ImapAccount,
  opts: { days: number; after: number; limit: number },
  open = openSocket,
): Promise<BackfillResult> {
  const site = await emailSite(env);
  if (!site) throw new Error("EMAIL_SITE_ID does not name an existing site.");
  const client = await withTimeout(open(account), STEP_TIMEOUT, "IMAP connect");
  try {
    await withTimeout(client.greeting(), STEP_TIMEOUT, "IMAP greeting");
    await withTimeout(client.login(account.user, account.password), STEP_TIMEOUT, "IMAP login");
    await withTimeout(client.examine(account.folder), STEP_TIMEOUT, "IMAP EXAMINE");
    const since = new Date(Date.now() - opts.days * 86_400_000);
    const all = (await withTimeout(client.uidsSince(since), STEP_TIMEOUT, "IMAP SEARCH")).filter((u) => u > opts.after);
    const batch = all.slice(0, opts.limit);
    let ingested = 0;
    let duplicates = 0;
    let next = opts.after;
    for (const uid of batch) {
      const raw = await withTimeout(client.fetchRaw(uid), STEP_TIMEOUT, "IMAP FETCH");
      if (raw) {
        const result = await ingestEmail(env, site, raw.buffer as ArrayBuffer);
        if (result.duplicate) duplicates++;
        else ingested++;
      }
      next = uid;
    }
    return { found: all.length, ingested, duplicates, next, done: all.length <= batch.length };
  } finally {
    await withTimeout(client.logout(), 5_000, "IMAP LOGOUT").catch(() => {});
  }
}

async function saveState(env: Env, key: string, uidValidity: number, lastUid: number, error: string | null): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO imap_state (account, uid_validity, last_uid, error, checked_at) VALUES (?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
     ON CONFLICT (account) DO UPDATE SET uid_validity = excluded.uid_validity, last_uid = excluded.last_uid, error = excluded.error,
       checked_at = excluded.checked_at, pending_uid = NULL, pending_tries = 0`,
  )
    .bind(key, uidValidity, lastUid, error)
    .run();
}

async function openSocket(account: ImapAccount): Promise<ImapClient> {
  const socket = connect({ hostname: account.host, port: account.port }, { secureTransport: "on", allowHalfOpen: false });
  return new ImapClient(socket.readable, socket.writable);
}

/** Polls every configured mailbox. Runs from the cron trigger. */
export async function pollImap(env: Env): Promise<Record<string, number | string>> {
  const result: Record<string, number | string> = {};
  for (const account of imapAccounts(env)) {
    try {
      result[account.user] = (await pollAccount(env, account)).ingested;
    } catch (error) {
      result[account.user] = `error: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  return result;
}
