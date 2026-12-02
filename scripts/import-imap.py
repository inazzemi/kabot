#!/usr/bin/env python3
"""Sends email already in an IMAP mailbox to kabot, oldest first.

For mail that arrived before forwarding to Email Routing was set up. The
password is read from the terminal and never stored. Messages are read with
BODY.PEEK, so they stay unread in the mailbox. kabot ignores a Message-ID it
already has, so running the script twice does not post anything twice.

    python scripts/import-imap.py --host mail.example.com --user me@example.com \
        --url https://kabot-mail.example.workers.dev --token-file admin-token.txt --days 3
"""

import argparse
import datetime
import getpass
import imaplib
import json
import ssl
import sys
import time
import urllib.error
import urllib.request


def parse_args():
    p = argparse.ArgumentParser(description="Import recent IMAP email into kabot.")
    p.add_argument("--host", required=True, help="IMAP server, for example mail.example.com")
    p.add_argument("--port", type=int, default=993, help="IMAP over TLS port (default 993)")
    p.add_argument("--user", required=True, help="Mailbox user name, usually the email address")
    p.add_argument("--folder", default="INBOX", help="Folder to import (default INBOX)")
    p.add_argument("--days", type=int, default=3, help="Import email from the last N days (default 3)")
    p.add_argument("--url", required=True, help="kabot Worker URL")
    p.add_argument("--token-file", required=True, help="File holding the Worker's ADMIN_TOKEN")
    p.add_argument("--delay", type=float, default=2.0, help="Seconds between emails, to stay under Telegram limits")
    p.add_argument("--insecure", action="store_true", help="Accept an invalid TLS certificate on the IMAP server")
    p.add_argument("--dry-run", action="store_true", help="List the emails without sending them")
    return p.parse_args()


def post(url, token, raw):
    req = urllib.request.Request(
        url.rstrip("/") + "/admin/email/import",
        data=raw,
        method="POST",
        headers={"Authorization": "Bearer " + token, "Content-Type": "message/rfc822", "User-Agent": "kabot-import/1.0"},
    )
    try:
        with urllib.request.urlopen(req, timeout=120) as res:
            return json.loads(res.read())
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", "replace")[:300]
        raise RuntimeError(f"HTTP {e.code}: {body}") from None


def header(raw, name):
    head = raw.split(b"\r\n\r\n", 1)[0].decode("utf-8", "replace")
    for line in head.splitlines():
        if line.lower().startswith(name.lower() + ":"):
            return line.split(":", 1)[1].strip()[:80]
    return ""


def main():
    args = parse_args()
    with open(args.token_file, encoding="utf-8") as f:
        token = f.read().strip()
    password = getpass.getpass(f"IMAP password for {args.user}: ")

    context = ssl.create_default_context()
    if args.insecure:
        context.check_hostname = False
        context.verify_mode = ssl.CERT_NONE

    imap = imaplib.IMAP4_SSL(args.host, args.port, ssl_context=context)
    try:
        imap.login(args.user, password)
    except imaplib.IMAP4.error as e:
        sys.exit(f"Login failed: {e}")
    del password

    status, _ = imap.select(f'"{args.folder}"', readonly=True)
    if status != "OK":
        sys.exit(f"Cannot open folder {args.folder}")

    since = (datetime.date.today() - datetime.timedelta(days=args.days)).strftime("%d-%b-%Y")
    _, data = imap.uid("search", None, "SINCE", since)
    uids = sorted(data[0].split(), key=int)
    print(f"{len(uids)} emails since {since} in {args.folder}")

    sent = duplicates = failed = 0
    for n, uid in enumerate(uids, 1):
        _, parts = imap.uid("fetch", uid, "(BODY.PEEK[])")
        raw = next((p[1] for p in parts if isinstance(p, tuple)), None)
        if not raw:
            print(f"[{n}/{len(uids)}] uid {uid.decode()}: empty, skipped")
            failed += 1
            continue
        subject = header(raw, "Subject")
        if args.dry_run:
            print(f"[{n}/{len(uids)}] {subject}")
            continue
        try:
            result = post(args.url, token, raw)
        except Exception as e:
            print(f"[{n}/{len(uids)}] FAILED {subject}: {e}")
            failed += 1
            continue
        if result.get("duplicate"):
            duplicates += 1
            print(f"[{n}/{len(uids)}] already sent: {subject}")
        else:
            sent += 1
            files = result.get("attachments", 0)
            print(f"[{n}/{len(uids)}] sent #{result.get('id')}: {subject}" + (f" (+{files} files)" if files else ""))
            time.sleep(args.delay + files)

    imap.logout()
    print(f"Done: {sent} sent, {duplicates} already there, {failed} failed")


if __name__ == "__main__":
    main()
