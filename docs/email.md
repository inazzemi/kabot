# Email to Telegram

kabot can receive email through [Cloudflare Email Routing](https://developers.cloudflare.com/email-routing/) and post each one to the chats paired with a site, with the same **Mark read** and **Archive** buttons as website messages.

```
corporate mailbox ──forward rule──► inbox@tg.example.com ──► Email Routing ──► kabot Worker ──► Telegram / Bale
```

The corporate mailbox stays where it is. Its provider keeps filtering spam and only forwards a copy to an address on a domain or subdomain that uses Cloudflare.

## Set up

1. **Create a site** for email and pair your chat, as in [Get started](getting-started.md):

   ```bash
   curl -X POST "$KABOT/admin/sites" -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \
     -d '{"id": "corp-mail", "name": "Corporate mail", "allowedOrigins": []}'
   ```

   Open `pairing.links.telegram` from the response and press **Start**.

2. **Point the Worker at the site** in `wrangler.toml` and deploy:

   ```toml
   [vars]
   EMAIL_SITE_ID = "corp-mail"
   ```

   ```bash
   npm run deploy
   ```

3. **Enable Email Routing** on a domain in Cloudflare (dashboard → the domain → **Email** → **Email Routing**).

   > [!WARNING]
   > If the corporate mailbox lives on this same domain, do **not** let the Email Routing setup replace the domain's own MX records: all company mail would then go to Cloudflare instead of your mail provider. Use a subdomain instead (**Email Routing → Settings → Subdomains**, which adds MX records only for, say, `tg.example.com`), or a separate domain that receives no other mail.

4. **Route an address to the Worker**: **Email Routing → Routing rules → Create address**, for example `inbox@tg.example.com`, action **Send to a Worker**, Worker **kabot**.

5. **Forward the corporate mailbox** to that address with a forwarding rule in its provider (Gmail, Microsoft 365, cPanel, Zimbra and so on). Some providers send a confirmation email first; it arrives in Telegram like any other email, so open the link from there.

## Or poll the mailbox over IMAP

Forwarding can fail: when a mail server forwards email from an outside sender, Email Routing may reject it for failing SPF. Instead, the Worker can read the mailbox itself on a schedule over IMAP with TLS:

```toml
[triggers]
crons = ["*/5 * * * *"]

[vars]
EMAIL_SITE_ID = "corp-mail"
IMAP_HOST = "mail.example.com"
IMAP_USERS = "info@example.com, sales@example.com"
```

```bash
npx wrangler secret put IMAP_PASSWORD_1   # password of the first user in IMAP_USERS
npx wrangler secret put IMAP_PASSWORD_2   # and so on
```

The folder is opened read-only and messages are fetched with `BODY.PEEK`, so they stay unread. The first run only records the newest message; from then on each new email is posted once. Up to 15 emails per mailbox are taken per run. The server needs a valid TLS certificate. `IMAP_PORT` (default 993) and `IMAP_FOLDER` (default `INBOX`) are optional. Forwarding and polling can run together: an email that arrives both ways is posted once.

Two admin calls help: `POST /admin/imap/poll` runs a poll now and returns the result, and `POST /admin/imap/backfill` with `{"days": 3, "after": 0, "limit": 5}` posts older email in batches (repeat with `"after": next` until `done` is true).

## Variables

| Variable | Description |
| --- | --- |
| `EMAIL_SITE_ID` | Site whose chats receive email. Unset rejects every email. |
| `EMAIL_ALLOWED_SENDERS` | Optional. Comma-separated envelope senders or `@domains`. Others are rejected. Forwarding often rewrites the envelope sender (Gmail uses `name+caf_=…@your-domain`, Microsoft 365 uses SRS addresses), so deploy without it first, read the real sender in **Email Routing → Activity log**, then set it. |
| `EMAIL_FORWARD_TO` | Optional. When the domain's MX points at Cloudflare itself, a verified destination address that also gets every email, so nothing is lost. |

## What arrives

- Sender name and address, subject, and the plain-text body (HTML-only email is converted to text).
- Attachments as files, sent as replies under the email: images as photos, everything else as documents. Small inline images such as signature logos are skipped, and at most 20 files are sent per email. Files are not stored, so if sending one fails it is not retried.
- The email's own date on a **Sent** line.
- Long bodies are cut to 3,000 characters in the chat. The full body, up to 20,000 characters, stays in D1.
- Each `Message-ID` is stored once, so Email Routing retries do not post an email twice.

> [!WARNING]
> Anyone who learns the routing address can post to your chat. Use an address that is hard to guess, or set `EMAIL_ALLOWED_SENDERS`.

## Import older email

Forwarding only covers new mail. To send what is already in the mailbox, run the import script on your own computer with Python 3. It reads the mailbox over IMAP, leaves every message unread, and posts each email to `POST /admin/email/import`, oldest first:

```bash
python scripts/import-imap.py --host mail.example.com --user me@example.com --days 3   --url https://kabot.<your-subdomain>.workers.dev --token-file admin-token.txt
```

It asks for the mailbox password in the terminal and does not store it. Add `--dry-run` to list the emails first, `--folder` for another folder, and `--insecure` if the mail server's certificate is not valid. Running it again skips email kabot already has.
