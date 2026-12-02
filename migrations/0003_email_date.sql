-- The Date header of an email, so imported older email shows when it was sent.
ALTER TABLE messages ADD COLUMN email_date TEXT;
