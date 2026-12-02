import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { backfillAccount, ImapClient, imapAccounts, imapDate, pollAccount, quote, type ImapAccount } from "../src/imap";
import { env, mockOutbound, pairedSite } from "./helpers";

let out: ReturnType<typeof mockOutbound>;
beforeEach(() => (out = mockOutbound()));
afterEach(() => out.restore());

function rfc822(id: string, subject: string) {
  return [`From: Sara <sara@client.example>`, `Subject: ${subject}`, `Message-ID: <${id}@client.example>`, "Content-Type: text/plain; charset=utf-8", "", `Body of ${subject}`, ""].join("\r\n");
}

/** A scripted IMAP server: a mailbox of UID -> raw message, answering the commands ImapClient sends. */
function fakeServer(mailbox: Map<number, string>, uidValidity = 7) {
  const toServer = new TransformStream<Uint8Array, Uint8Array>();
  const toClient = new TransformStream<Uint8Array, Uint8Array>();
  const writer = toClient.writable.getWriter();
  const enc = new TextEncoder();
  const commands: string[] = [];
  const send = (s: string) => writer.write(enc.encode(s));

  (async () => {
    await send("* OK IMAP ready\r\n");
    const reader = toServer.readable.getReader();
    let pending = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      pending += new TextDecoder().decode(value);
      let i: number;
      while ((i = pending.indexOf("\r\n")) >= 0) {
        const line = pending.slice(0, i);
        pending = pending.slice(i + 2);
        const [tag, ...rest] = line.split(" ");
        const cmd = rest.join(" ");
        commands.push(cmd);
        const uids = [...mailbox.keys()].sort((a, b) => a - b);
        if (/^LOGIN/.test(cmd)) await send(`${tag} OK logged in\r\n`);
        else if (/^EXAMINE/.test(cmd)) {
          await send(`* ${uids.length} EXISTS\r\n* OK [UIDVALIDITY ${uidValidity}] ok\r\n* OK [UIDNEXT ${(uids.at(-1) ?? 0) + 1}] ok\r\n${tag} OK [READ-ONLY] done\r\n`);
        } else if (/^UID SEARCH UID (\d+):\*/.test(cmd)) {
          const from = Number(cmd.match(/UID (\d+):/)![1]);
          const hits = uids.filter((u) => u >= from);
          // Real servers also return the newest UID when none is in range.
          if (!hits.length && uids.length) hits.push(uids.at(-1)!);
          await send(`* SEARCH ${hits.join(" ")}\r\n${tag} OK search done\r\n`);
        } else if (/^UID SEARCH SINCE /.test(cmd)) {
          await send(`* SEARCH ${uids.join(" ")}\r\n${tag} OK search done\r\n`);
        } else if (/^UID FETCH (\d+)/.test(cmd)) {
          const uid = Number(cmd.match(/FETCH (\d+)/)![1]);
          const raw = enc.encode(mailbox.get(uid)!);
          await send(`* 1 FETCH (UID ${uid} BODY[] {${raw.length}}\r\n`);
          await writer.write(raw);
          await send(`)\r\n${tag} OK fetch done\r\n`);
        } else if (/^LOGOUT/.test(cmd)) {
          await send(`* BYE\r\n${tag} OK bye\r\n`);
        } else await send(`${tag} BAD unknown\r\n`);
      }
    }
  })();

  return { open: async () => new ImapClient(toClient.readable, toServer.writable), commands };
}

const account: ImapAccount = { user: "info@corp.example", password: 'p"w\\d', host: "mail.corp.example", port: 993, folder: "INBOX" };

describe("IMAP polling", () => {
  it("starts from the current mailbox, then ingests only new email once", async () => {
    const site = await pairedSite("telegram", 4301);
    const vars = { ...env, EMAIL_SITE_ID: site.id } as Env;
    const mailbox = new Map([[10, rfc822("old", "Old one")]]);
    const server = () => fakeServer(mailbox);
    out.clear();

    // First run records the position and posts nothing.
    expect(await pollAccount(vars, account, server().open)).toEqual({ ingested: 0 });
    expect(out.sent()).toHaveLength(0);

    mailbox.set(11, rfc822("new-1", "First new"));
    mailbox.set(12, rfc822("new-2", "Second new"));
    const s2 = server();
    expect(await pollAccount(vars, account, s2.open)).toEqual({ ingested: 2 });
    expect(out.sent().map((c) => c.payload.text.match(/Subject: <b>(.*?)<\/b>/)?.[1])).toEqual(["First new", "Second new"]);
    expect(s2.commands.some((c) => c.includes("BODY.PEEK[]"))).toBe(true);
    expect(s2.commands.some((c) => /^SELECT/.test(c))).toBe(false);
    expect(s2.commands[0]).toBe(`LOGIN "info@corp.example" "p\\"w\\\\d"`);

    // Nothing new: the server's "newest UID" answer is not ingested again.
    expect(await pollAccount(vars, account, server().open)).toEqual({ ingested: 0 });
    expect(out.sent()).toHaveLength(2);
  });

  it("reads accounts from IMAP_USERS and numbered passwords", () => {
    const vars = { IMAP_HOST: "mail.x", IMAP_USERS: "a@x, b@x, c@x", IMAP_PASSWORD_1: "one", IMAP_PASSWORD_3: "three" } as unknown as Env;
    expect(imapAccounts(vars).map((a) => [a.user, a.password, a.port, a.folder])).toEqual([
      ["a@x", "one", 993, "INBOX"],
      ["c@x", "three", 993, "INBOX"],
    ]);
    expect(imapAccounts({} as Env)).toEqual([]);
  });

  it("skips an email that keeps killing the run", async () => {
    const site = await pairedSite("telegram", 4303);
    const vars = { ...env, EMAIL_SITE_ID: site.id } as Env;
    const mailbox = new Map([[20, rfc822("p-20", "Start")]]);
    await pollAccount(vars, account, fakeServer(mailbox).open);
    mailbox.set(21, rfc822("p-21", "Too big"));
    mailbox.set(22, rfc822("p-22", "Fine"));
    // Simulate two runs that died while ingesting UID 21.
    const key = `${account.user}@${account.host}/${account.folder}`;
    await env.DB.prepare("UPDATE imap_state SET pending_uid = 21, pending_tries = 2 WHERE account = ?").bind(key).run();
    out.clear();

    expect(await pollAccount(vars, account, fakeServer(mailbox).open)).toEqual({ ingested: 1 });
    expect(out.sent().map((c) => c.payload.text)).toEqual([expect.stringContaining("Fine")]);
    const state = await env.DB.prepare("SELECT last_uid, pending_uid FROM imap_state WHERE account = ?").bind(key).first<any>();
    expect(state).toEqual({ last_uid: 22, pending_uid: null });
  });

  it("backfills older email in batches and skips what was already posted", async () => {
    const site = await pairedSite("telegram", 4302);
    const vars = { ...env, EMAIL_SITE_ID: site.id } as Env;
    const mailbox = new Map([1, 2, 3].map((u) => [u, rfc822(`bf-${u}`, `Old ${u}`)] as [number, string]));
    out.clear();

    const first = await backfillAccount(vars, account, { days: 3, after: 0, limit: 2 }, fakeServer(mailbox).open);
    expect(first).toEqual({ found: 3, ingested: 2, duplicates: 0, next: 2, done: false });
    const second = await backfillAccount(vars, account, { days: 3, after: first.next, limit: 2 }, fakeServer(mailbox).open);
    expect(second).toEqual({ found: 1, ingested: 1, duplicates: 0, next: 3, done: true });
    const again = await backfillAccount(vars, account, { days: 3, after: 0, limit: 5 }, fakeServer(mailbox).open);
    expect(again).toMatchObject({ ingested: 0, duplicates: 3, done: true });
    expect(out.sent()).toHaveLength(3);
  });

  it("formats IMAP search dates", () => {
    expect(imapDate(new Date("2026-11-29T10:00:00Z"))).toBe("29-Nov-2026");
  });

  it("quotes IMAP strings", () => {
    expect(quote('a"b\\c')).toBe('"a\\"b\\\\c"');
  });
});
