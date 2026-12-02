import PostalMime from "postal-mime";
import { createBotApi } from "./bot/api";
import { botConfig, type Env, type Platform } from "./env";
import { notifyMessage, type MessageRow } from "./messages";
import { getSite, type SiteRow } from "./sites";

/** Longest body stored per email. Telegram shows less; the rest stays in D1. */
const MAX_BODY = 20_000;
/** Most attachments sent per email, so one huge mail cannot flood the chat. */
const MAX_ATTACHMENTS = 20;
/** Inline images below this size are signatures and logos, not content. */
const INLINE_IMAGE_MIN = 30_000;
const PHOTO_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const PHOTO_MAX = 10_000_000;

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

export type Attachment = { filename: string | null; mimeType: string; disposition: string | null; content: ArrayBuffer | string };

function size(a: Attachment): number {
  return typeof a.content === "string" ? a.content.length : a.content.byteLength;
}

/** Attachments worth sending: real files, not small inline signature images. */
export function sendableAttachments(list: Attachment[]): Attachment[] {
  return list
    .filter((a) => typeof a.content !== "string" && size(a) > 0)
    .filter((a) => !(a.disposition === "inline" && a.mimeType.startsWith("image/") && size(a) < INLINE_IMAGE_MIN))
    .slice(0, MAX_ATTACHMENTS);
}

function fileName(a: Attachment, index: number): string {
  if (a.filename) return a.filename;
  const ext = a.mimeType.split("/")[1]?.replace(/[^a-z0-9]/gi, "") || "bin";
  return `attachment-${index + 1}.${ext}`;
}

/**
 * Sends attachments to every chat that received the message, as replies to it.
 * Files are not stored, so a failure here is logged and not retried.
 */
async function sendAttachments(env: Env, message: MessageRow, files: Attachment[]): Promise<void> {
  if (!files.length) return;
  const { results } = await env.DB.prepare("SELECT platform, chat_id, bot_message_id FROM deliveries WHERE message_id = ?")
    .bind(message.id)
    .all<{ platform: Platform; chat_id: string; bot_message_id: number }>();
  for (const d of results) {
    const bot = botConfig(env, d.platform);
    if (!bot) continue;
    const api = createBotApi(bot);
    for (const [i, a] of files.entries()) {
      const name = fileName(a, i);
      const photo = PHOTO_TYPES.has(a.mimeType) && size(a) <= PHOTO_MAX;
      try {
        await api.upload(
          photo ? "sendPhoto" : "sendDocument",
          { chat_id: d.chat_id, caption: `📎 ${name}`.slice(0, 1000), reply_parameters: { message_id: d.bot_message_id, allow_sending_without_reply: true } },
          { field: photo ? "photo" : "document", name, type: a.mimeType || "application/octet-stream", data: a.content as ArrayBuffer },
        );
      } catch (error) {
        console.error("attachment_failed", message.id, d.platform, error instanceof Error ? error.message : String(error));
      }
    }
  }
}

function isoDate(value: string | undefined): string | null {
  if (!value) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

export type IngestOptions = {
  /** Envelope sender, used when the From header has no address. */
  envelopeFrom?: string;
  /** Runs after the duplicate check and before storing, for example to forward a copy. */
  beforeStore?: () => Promise<unknown>;
};

export type IngestResult = { id: number | null; duplicate: boolean; attachments: number };

/**
 * Stores a raw RFC 822 email as a message of a site, notifies its chats and
 * sends its attachments. A repeated Message-ID is ignored, so retries and
 * repeated imports do not post the same email twice.
 */
export async function ingestEmail(
  env: Env,
  site: SiteRow,
  raw: ReadableStream | ArrayBuffer | string,
  opts: IngestOptions = {},
): Promise<IngestResult> {
  const email = await PostalMime.parse(raw);
  const text = email.text?.trim() ? email.text : email.html ? htmlToText(email.html) : "";
  const files = sendableAttachments(email.attachments as Attachment[]);
  let body = tidy(text) || "(empty email)";
  if (files.length) body += `\n\n📎 ${files.map(fileName).join(", ")}`;

  const from = email.from?.address || opts.envelopeFrom || "";
  const messageId = ((email.messageId ?? "").trim() || `${from}:${crypto.randomUUID()}`).slice(0, 500);
  const seen = await env.DB.prepare("SELECT 1 FROM messages WHERE site_id = ? AND email_message_id = ?").bind(site.id, messageId).first();
  if (seen) return { id: null, duplicate: true, attachments: 0 };

  if (opts.beforeStore) await opts.beforeStore();

  const row = await env.DB.prepare(
    `INSERT OR IGNORE INTO messages (site_id, name, email, body, page, source, subject, email_message_id, email_date)
     VALUES (?, ?, ?, ?, '', 'server', ?, ?, ?) RETURNING *`,
  )
    .bind(
      site.id,
      (email.from?.name ?? "").slice(0, 200),
      from.slice(0, 320),
      body.slice(0, MAX_BODY),
      (email.subject ?? "").slice(0, 500),
      messageId,
      isoDate(email.date),
    )
    .first<MessageRow>();
  if (!row) return { id: null, duplicate: true, attachments: 0 }; // A concurrent run stored it first.

  await notifyMessage(env, site, row);
  await sendAttachments(env, row, files);
  return { id: row.id, duplicate: false, attachments: files.length };
}

/** The site that receives email, from EMAIL_SITE_ID. */
export async function emailSite(env: Env): Promise<SiteRow | null> {
  const siteId = env.EMAIL_SITE_ID?.trim();
  return siteId ? getSite(env.DB, siteId) : null;
}

/** Handles an email from Cloudflare Email Routing. */
export async function receiveEmail(message: ForwardableEmailMessage, env: Env): Promise<void> {
  const site = await emailSite(env);
  if (!site) {
    message.setReject("Mailbox unavailable.");
    return;
  }
  if (!senderAllowed(env.EMAIL_ALLOWED_SENDERS, message.from)) {
    message.setReject("Sender not allowed.");
    return;
  }
  const forwardTo = env.EMAIL_FORWARD_TO?.trim();
  // Forward before storing: the copy in the real inbox matters more than the chat notification.
  await ingestEmail(env, site, message.raw, {
    envelopeFrom: message.from,
    beforeStore: forwardTo ? () => message.forward(forwardTo) : undefined,
  });
}
