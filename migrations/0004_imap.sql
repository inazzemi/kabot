-- Where each polled IMAP mailbox was last read, by UID.
CREATE TABLE imap_state (
  account TEXT PRIMARY KEY,            -- user@host/folder
  uid_validity INTEGER NOT NULL,
  last_uid INTEGER NOT NULL,
  error TEXT,                          -- last polling error, NULL when the last run succeeded
  checked_at TEXT NOT NULL
);
