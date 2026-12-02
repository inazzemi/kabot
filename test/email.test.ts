import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { htmlToText, senderAllowed } from "../src/email";
import { formatTime, messageScreen } from "../src/messages";
import type { Env } from "../src/env";
import worker from "../src/index";
import { admin, BASE, call, env, mockOutbound, pairedSite } from "./helpers";

let out: ReturnType<typeof mockOutbound>;
beforeEach(() => (out = mockOutbound()));
afterEach(() => out.restore());

type Fake = ForwardableEmailMessage & { rejected: string | null; forwarded: string[] };

function mail(raw: string, from = "ali@partner.example"): Fake {
  const bytes = new TextEncoder().encode(raw.replace(/\n/g, "\r\n"));
  const fake = {
    from,
    to: "inbox@mail.example.com",
    headers: new Headers(),
    raw: new Blob([bytes]).stream(),
    rawSize: bytes.length,
    rejected: null as string | null,
    forwarded: [] as string[],
    setReject(reason: string) {
      fake.rejected = reason;
    },
    async forward(to: string) {
      fake.forwarded.push(to);
      return { messageId: "fwd" };
    },
    async reply() {
      return { messageId: "reply" };
    },
  };
  return fake as unknown as Fake;
}

function rfc822(opts: { id?: string; subject?: string; body?: string; html?: boolean } = {}) {
  return [
    `From: Ali Rezaei <ali@partner.example>`,
    `To: info@corp.example`,
    `Subject: ${opts.subject ?? "Invoice for November"}`,
    `Message-ID: <${opts.id ?? crypto.randomUUID()}@partner.example>`,
    `Content-Type: ${opts.html ? "text/html" : "text/plain"}; charset=utf-8`,
    "",
    opts.body ?? "Hello, the invoice is attached.\nThanks",
    "",
  ].join("\n");
}

async function deliver(message: Fake, vars: Partial<Env>) {
  const ctx = createExecutionContext();
  await worker.email!(message, { ...env, ...vars } as Env, ctx);
  await waitOnExecutionContext(ctx);
}

describe("email", () => {
  it("stores an email and sends it to the paired chat", async () => {
    const site = await pairedSite("telegram", 42);
    out.clear();
    const message = mail(rfc822());
    await deliver(message, { EMAIL_SITE_ID: site.id });

    expect(message.rejected).toBeNull();
    const row = await env.DB.prepare("SELECT * FROM messages WHERE site_id = ?").bind(site.id).first<any>();
    expect(row).toMatchObject({ name: "Ali Rezaei", email: "ali@partner.example", subject: "Invoice for November", status: "new" });
    expect(row.email_message_id).toMatch(/@partner\.example>?$/);
    expect(row.notified_at).not.toBeNull();

    const [sent] = out.sent();
    expect(sent.payload.chat_id).toBe("42");
    expect(sent.payload.text).toContain("📧");
    expect(sent.payload.text).toContain("Subject: <b>Invoice for November</b>");
    expect(sent.payload.text).toContain("via email");
    expect(sent.payload.text).toContain("the invoice is attached");
  });

  it("ignores a retried email with the same Message-ID", async () => {
    const site = await pairedSite();
    out.clear();
    await deliver(mail(rfc822({ id: "same" })), { EMAIL_SITE_ID: site.id, EMAIL_FORWARD_TO: "boss@corp.example" });
    const retry = mail(rfc822({ id: "same" }));
    await deliver(retry, { EMAIL_SITE_ID: site.id, EMAIL_FORWARD_TO: "boss@corp.example" });

    expect(retry.forwarded).toEqual([]);
    expect(out.sent()).toHaveLength(1);
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE site_id = ?").bind(site.id).first<{ n: number }>();
    expect(n!.n).toBe(1);
  });

  it("forwards a copy when EMAIL_FORWARD_TO is set", async () => {
    const site = await pairedSite();
    const message = mail(rfc822());
    await deliver(message, { EMAIL_SITE_ID: site.id, EMAIL_FORWARD_TO: "boss@corp.example" });
    expect(message.forwarded).toEqual(["boss@corp.example"]);
  });

  it("rejects email when no site is configured or the sender is not allowed", async () => {
    const none = mail(rfc822());
    await deliver(none, { EMAIL_SITE_ID: "" });
    expect(none.rejected).not.toBeNull();

    const site = await pairedSite();
    const stranger = mail(rfc822(), "spam@else.example");
    await deliver(stranger, { EMAIL_SITE_ID: site.id, EMAIL_ALLOWED_SENDERS: "@partner.example, boss@corp.example" });
    expect(stranger.rejected).not.toBeNull();
  });

  it("escapes HTML-only emails and truncates long bodies", async () => {
    const site = await pairedSite();
    out.clear();
    const long = "x".repeat(5000);
    await deliver(mail(rfc822({ html: true, body: `<p>Hi &amp; <b>welcome</b></p><script>bad()</script><p>${long}</p>` })), { EMAIL_SITE_ID: site.id });
    const text = out.sent()[0].payload.text as string;
    expect(text).toContain("Hi &amp; welcome");
    expect(text).not.toContain("bad()");
    expect(text).toContain("truncated");
    expect(text.length).toBeLessThanOrEqual(4000);
  });
});

function b64(bytes: number, fill = 65) {
  const data = new Uint8Array(bytes).fill(fill);
  let bin = "";
  for (const b of data) bin += String.fromCharCode(b);
  return btoa(bin).replace(/.{76}/g, "$&\n");
}

function withAttachments(id: string) {
  return [
    "From: Ali Rezaei <ali@partner.example>",
    "To: info@corp.example",
    "Subject: Contract",
    `Message-ID: <${id}@partner.example>`,
    "Date: Sun, 29 Nov 2026 08:15:00 +0000",
    'Content-Type: multipart/mixed; boundary="b1"',
    "",
    "--b1",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Contract attached.",
    "--b1",
    'Content-Type: application/pdf; name="contract.pdf"',
    'Content-Disposition: attachment; filename="contract.pdf"',
    "Content-Transfer-Encoding: base64",
    "",
    b64(2000),
    "--b1",
    'Content-Type: image/png; name="logo.png"',
    "Content-Disposition: inline",
    "Content-ID: <logo>",
    "Content-Transfer-Encoding: base64",
    "",
    b64(500),
    "--b1",
    'Content-Type: image/jpeg; name="photo.jpg"',
    'Content-Disposition: attachment; filename="photo.jpg"',
    "Content-Transfer-Encoding: base64",
    "",
    b64(3000),
    "--b1--",
    "",
  ].join("\n");
}

describe("attachments and import", () => {
  it("sends files as replies and skips small inline images", async () => {
    const site = await pairedSite("telegram", 4201);
    out.clear();
    await deliver(mail(withAttachments(crypto.randomUUID())), { EMAIL_SITE_ID: site.id });

    const [msg] = out.sent();
    expect(msg.payload.text).toContain("📎 contract.pdf, photo.jpg");
    expect(msg.payload.text).toContain("Sent: 2026-11-29 08:15 UTC");
    const doc = out.sent("sendDocument");
    const photo = out.sent("sendPhoto");
    expect(doc).toHaveLength(1);
    expect(photo).toHaveLength(1);
    expect(doc[0].payload.document).toMatchObject({ name: "contract.pdf", size: 2000, type: "application/pdf" });
    expect(photo[0].payload.photo).toMatchObject({ name: "photo.jpg", size: 3000 });
    expect(JSON.parse(doc[0].payload.reply_parameters).message_id).toBeTypeOf("number");
    expect(doc[0].payload.chat_id).toBe("4201");
  });

  it("imports a raw email through the admin API once", async () => {
    const site = await pairedSite("telegram", 4202);
    out.clear();
    const raw = withAttachments("imported-1");
    const post = () =>
      call("/admin/email/import", { method: "POST", headers: { authorization: `Bearer ${env.ADMIN_TOKEN}`, "content-type": "message/rfc822" }, body: raw });

    const original = env.EMAIL_SITE_ID;
    (env as any).EMAIL_SITE_ID = site.id;
    try {
      const first = await post();
      expect(first.status).toBe(201);
      expect(await first.json()).toMatchObject({ ok: true, duplicate: false, attachments: 2 });
      const again = await post();
      expect(again.status).toBe(200);
      expect(await again.json()).toMatchObject({ duplicate: true });
      expect(out.sent()).toHaveLength(1);

      const anon = await call("/admin/email/import", { method: "POST", body: raw });
      expect(anon.status).toBe(401);
    } finally {
      (env as any).EMAIL_SITE_ID = original;
    }
  });
});

describe("Persian screens", () => {
  it("labels fields in Persian and shows Tehran time in the Persian calendar", () => {
    const row: any = { id: 7, name: "Ali", email: "a@b.c", subject: "Hi", page: "", body: "x", source: "server", status: "new",
      email_message_id: "<1@b.c>", email_date: "2026-12-02T08:30:00.000Z", created_at: "2026-12-02T08:31:00.000Z" };
    const screen = messageScreen("telegram", { name: "Mail" }, row, "fa");
    expect(screen.text).toContain("از طرف: <b>Ali</b>");
    const [first, second] = screen.text.split("\n");
    expect(first.startsWith("‏📧")).toBe(true);
    expect(second.startsWith("‏از طرف")).toBe(true);
    expect(screen.text.endsWith("\n\nx")).toBe(true);
    expect(screen.text).toContain("موضوع: <b>Hi</b>");
    expect(screen.text).toContain("تاریخ ارسال: ");
    expect(screen.text).toContain("آذر");
    expect(screen.keyboard!.inline_keyboard[0][0].text).toBe("✅ خوانده شد");
    expect(formatTime("2026-12-02T08:30:00.000Z", "fa")).toContain("۱۲:۰۰");
    expect(formatTime("2026-12-02T08:30:00.000Z", "en")).toBe("2026-12-02 08:30 UTC");
  });
});

describe("email helpers", () => {
  it("matches allowed senders by address or domain", () => {
    expect(senderAllowed(undefined, "a@b.c")).toBe(true);
    expect(senderAllowed("@corp.example", "Ali@Corp.Example")).toBe(true);
    expect(senderAllowed("boss@corp.example", "other@corp.example")).toBe(false);
  });

  it("converts HTML to text", () => {
    expect(htmlToText("<p>a</p><p>b<br>c</p>").trim()).toBe("a\nb\nc");
    expect(htmlToText('<a href="https://x.example/ok">Confirm</a> &#8211; &#x2713;')).toBe("Confirm (https://x.example/ok) – ✓");
  });
});
