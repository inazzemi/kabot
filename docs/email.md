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

3. **Enable Email Routing** on a domain in Cloudflare (dashboard → the domain → **Email** → **Email Routing**). A subdomain such as `tg.example.com` keeps the main domain's MX records untouched.

4. **Route an address to the Worker**: **Email Routing → Routing rules → Create address**, for example `inbox@tg.example.com`, action **Send to a Worker**, Worker **kabot**.

5. **Forward the corporate mailbox** to that address with a forwarding rule in its provider (Gmail, Microsoft 365, cPanel, Zimbra and so on). Some providers send a confirmation email first; it arrives in Telegram like any other email, so open the link from there.

## Variables

| Variable | Description |
| --- | --- |
| `EMAIL_SITE_ID` | Site whose chats receive email. Unset rejects every email. |
| `EMAIL_ALLOWED_SENDERS` | Optional. Comma-separated envelope senders or `@domains`, for example `@corp.example`. Others are rejected. |
| `EMAIL_FORWARD_TO` | Optional. When the domain's MX points at Cloudflare itself, a verified destination address that also gets every email, so nothing is lost. |

## What arrives

- Sender name and address, subject, and the plain-text body (HTML-only email is converted to text).
- Attachment names after a 📎; the files themselves are not sent.
- Long bodies are cut to 3,000 characters in the chat. The full body, up to 20,000 characters, stays in D1.
- Each `Message-ID` is stored once, so Email Routing retries do not post an email twice.

> [!WARNING]
> Anyone who learns the routing address can post to your chat. Use an address that is hard to guess, or set `EMAIL_ALLOWED_SENDERS`.
