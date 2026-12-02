import PostalMime from "postal-mime";
import type { Env } from "./env";
import { notifyMessage, type MessageRow } from "./messages";
import { getSite } from "./sites";

/** Longest body stored per email. Telegram shows less; the rest stays in D1. */
const MAX_BODY = 20_000;

/** Turns an HTML-only email into readable text. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, "")
    // Keep link targets: confirmation and invoice links are often the point of an email.
    .replace(/<a\s[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, "$2 ($1)")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(Number.parseInt(n, 16)))
    .replace(/&amp;/gi, "&");
}

function tidy(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Whether an envelope sender matches EMAIL_ALLOWED_SENDERS ("a@x.com, @y.com"). */
export function senderAllowed(list: string | undefined, from: string): boolean {
  const rules = (list ?? "").split(",").map((r) => r.trim().toLowerCase()).filter(Boolean);
  if (!rules.length) return true;
  const sender = from.trim().toLowerCase();
  return rules.some((r) => (r.startsWith("@") ? sender.endsWith(r) : sender === r));
}

/**
 * Handles an email from Cloudflare Email Routing: stores it as a message of
 * EMAIL_SITE_ID and notifies the site's chats. A repeated Message-ID is
 * ignored, so a retried run does not post the same email twice.
 */
export async function receiveEmail(message: ForwardableEmailMessage, env: Env): Promise<void> {
  const siteId = env.EMAIL_SITE_ID?.trim();
  const site = siteId ? await getSite(env.DB, siteId) : null;
  if (!site) {
    message.setReject("Mailbox unavailable.");
    return;
  }
  if (!senderAllowed(env.EMAIL_ALLOWED_SENDERS, message.from)) {
    message.setReject("Sender not allowed.");
    return;
  }

  const email = await PostalMime.parse(message.raw);
  const text = email.text?.trim() ? email.text : email.html ? htmlToText(email.html) : "";
  const attachments = email.attachments.map((a) => a.filename || a.mimeType).filter(Boolean);
  let body = tidy(text) || "(empty email)";
  if (attachments.length) body += `\n\n📎 ${attachments.join(", ")}`;

  const messageId = (email.messageId ?? message.headers.get("message-id") ?? "").trim() || `${message.from}:${crypto.randomUUID()}`;
  const seen = await env.DB.prepare("SELECT 1 FROM messages WHERE site_id = ? AND email_message_id = ?").bind(site.id, messageId.slice(0, 500)).first();
  if (seen) return; // A retried run: already stored, forwarded and notified.

  // Forward before storing: the copy in the real inbox matters more than the chat notification.
  const forwardTo = env.EMAIL_FORWARD_TO?.trim();
  if (forwardTo) await message.forward(forwardTo);

  const row = await env.DB.prepare(
    `INSERT OR IGNORE INTO messages (site_id, name, email, body, page, source, subject, email_message_id)
     VALUES (?, ?, ?, ?, '', 'server', ?, ?) RETURNING *`,
  )
    .bind(
      site.id,
      (email.from?.name ?? "").slice(0, 200),
      (email.from?.address || message.from).slice(0, 320),
      body.slice(0, MAX_BODY),
      (email.subject ?? "").slice(0, 500),
      messageId.slice(0, 500),
    )
    .first<MessageRow>();
  if (!row) return; // A concurrent run stored it first.

  await notifyMessage(env, site, row);
}
