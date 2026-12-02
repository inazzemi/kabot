-- Messages that arrive by email through Cloudflare Email Routing.
-- They keep source = 'server'; a non-NULL email_message_id marks them as email.
ALTER TABLE messages ADD COLUMN subject TEXT NOT NULL DEFAULT '';
ALTER TABLE messages ADD COLUMN email_message_id TEXT;
-- Email Routing retries a failed Worker run, so the Message-ID header keeps one row per email.
CREATE UNIQUE INDEX messages_email_id ON messages (site_id, email_message_id);
