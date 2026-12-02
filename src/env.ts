export type Platform = "telegram" | "bale";
export const PLATFORMS: readonly Platform[] = ["telegram", "bale"];

export type Env = {
  DB: D1Database;
  /** Per visitor IP, for browser submissions. */
  RATE_LIMITER: RateLimit;
  /** Per site, for API-key submissions that do not forward a visitor IP. */
  SERVER_RATE_LIMITER: RateLimit;

  /** Bearer token for the /admin endpoints. */
  ADMIN_TOKEN?: string;
  /** Master secret: webhook paths, IP hashing and Turnstile secret encryption are derived from it. */
  KABOT_SECRET?: string;

  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_API_BASE?: string;
  BALE_BOT_TOKEN?: string;
  BALE_API_BASE?: string;

  /** Messages per visitor IP per site in 24 hours. Default 20. */
  DAILY_LIMIT_PER_IP?: string;
  /** Delete archived messages older than this many days. 0 or unset keeps them. */
  RETENTION_DAYS?: string;

  /** Site that receives email from Cloudflare Email Routing. Unset rejects all email. */
  EMAIL_SITE_ID?: string;
  /** Optional verified Email Routing destination that also gets a copy of every email. */
  EMAIL_FORWARD_TO?: string;
  /** Optional comma-separated envelope senders or @domains allowed to send email. Empty allows all. */
  EMAIL_ALLOWED_SENDERS?: string;

  /** "fa" shows message screens in Persian with Tehran time. Default English. */
  LANGUAGE?: string;

  /** IMAP server polled every minute for new email, as an alternative to forwarding. */
  IMAP_HOST?: string;
  /** IMAP over TLS port. Default 993. */
  IMAP_PORT?: string;
  /** Comma-separated mailbox users. The Nth one's password is the secret IMAP_PASSWORD_N. */
  IMAP_USERS?: string;
  /** Folder to poll. Default INBOX. */
  IMAP_FOLDER?: string;
};

export const DEFAULT_API_BASE: Record<Platform, string> = {
  telegram: "https://api.telegram.org",
  bale: "https://tapi.bale.ai",
};

export type BotConfig = { platform: Platform; token: string; apiBase: string };

/** The bots this deployment has a token for. */
export function configuredBots(env: Env): BotConfig[] {
  const bots: BotConfig[] = [];
  for (const platform of PLATFORMS) {
    const bot = botConfig(env, platform);
    if (bot) bots.push(bot);
  }
  return bots;
}

export function botConfig(env: Env, platform: Platform): BotConfig | null {
  const token = (platform === "telegram" ? env.TELEGRAM_BOT_TOKEN : env.BALE_BOT_TOKEN)?.trim();
  if (!token) return null;
  const base = (platform === "telegram" ? env.TELEGRAM_API_BASE : env.BALE_API_BASE)?.trim() || DEFAULT_API_BASE[platform];
  return { platform, token, apiBase: base.replace(/\/+$/, "") };
}

export function intVar(value: string | undefined, fallback: number): number {
  const n = Number.parseInt(value ?? "", 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function requireSecret(env: Env): string {
  const secret = env.KABOT_SECRET?.trim();
  if (!secret || secret.length < 32) throw new Error("KABOT_SECRET must be set to at least 32 characters.");
  return secret;
}
