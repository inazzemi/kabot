-- The UID being ingested and how many runs tried it, so an email that keeps
-- killing the run (for example over the CPU limit) is skipped instead of
-- blocking the mailbox.
ALTER TABLE imap_state ADD COLUMN pending_uid INTEGER;
ALTER TABLE imap_state ADD COLUMN pending_tries INTEGER NOT NULL DEFAULT 0;
