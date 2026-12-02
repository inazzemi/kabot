import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { htmlToText, senderAllowed } from "../src/email";
import type { Env } from "../src/env";
import worker from "../src/index";
import { env, mockOutbound, pairedSite } from "./helpers";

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
