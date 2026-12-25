# Freechat: free Instagram auto-replies (Instagram API with Unified Login)

When someone comments a keyword on your posts or reels, Freechat sends them a DM with your link and replies
"Sent 📩" under their comment. If it can't DM them, it replies publicly asking them to DM you the keyword.
When someone DMs you a keyword, it replies in the DM. You manage everything from a password-protected dashboard.

It runs free on **Vercel** (hosting) with **Upstash Redis** (database), and **cron-job.org** pokes it every minute as a backup.

---

## What's in this folder

| File | What it is |
|---|---|
| `public/` | The dashboard (`index.html`, `style.css`, `app.js`). |
| `api/admin.js` | Everything the dashboard talks to. Needs your dashboard password. |
| `api/webhook.js` | Instagram tells this about new comments and DMs, instantly. |
| `api/poll.js` | The backup check cron-job.org calls every minute. |
| `api/privacy.js` | The privacy policy page Meta asks for (`/privacy`). |
| `lib/` | The shared code behind those (`instagram.js`, `facebook.js`, the engine and the backup check). You don't need to touch it. |
| `scripts/` | The local preview (`npm run dev`). Not used on Vercel. |
| `.env.example` | The list of every setting the app needs (no real values). |
| `package.json`, `vercel.json` | Settings for Vercel. Leave as they are. |

---

## How it talks to Instagram (checked against your real account)

- Host: `graph.facebook.com`, version `v27.0` (graph.instagram.com is not used anywhere).
- Your token is a **System User** token that **never expires**, so there is no token refresh.
  The app checks the token's health every 6 hours (Setup & health tab) and warns you if anything changes.
- Your Instagram account ID comes from `/me/assigned_instagram_accounts`. `/me` is the system user, not your
  Instagram account, so it is never used as one.
- Sending (private replies and DMs): `POST /{instagram-account-id}/messages`. Public replies: `POST /{comment-id}/replies`.
- Webhooks are checked with your **App Secret** (X-Hub-Signature-256), and your account is subscribed with
  `POST /{instagram-account-id}/subscribed_apps` (comments, messages). That's a button on the dashboard.
- Rate limits are read from `X-Business-Use-Case-Usage` (and `X-App-Usage`). At 90% usage, or when Meta says
  "wait N minutes", sending pauses by itself and carries on afterwards. Nobody is lost; they wait in the queue.

---

## Deploying, step by step

You need: your Meta **App ID**, **App Secret** and **access token** (you already have these).

### Step 1. Make three passwords
You need three made-up secrets. To generate strong ones, open the Terminal app on your Mac and run this
(it prints three random codes):

```bash
for n in WEBHOOK_VERIFY_TOKEN CRON_SECRET DASHBOARD_PASSWORD; do echo "$n = $(openssl rand -hex 16)"; done
```

Keep them in your password manager or notes app. **Don't put them in any file in this folder.**

### Step 2. Put the code on GitHub
1. Make a free account at [github.com](https://github.com) and install **GitHub Desktop** ([desktop.github.com](https://desktop.github.com)). Sign in.
2. In GitHub Desktop: **File → Add Local Repository…**, choose this folder. It says it isn't a repository yet:
   click **create a repository**, then **Create Repository**.
3. Check the left list: you should see `api`, `lib`, `public`, `scripts`, `README.md`, `.env.example` and so on,
   and **not** `node_modules`, `.env` or `.claude` (the `.gitignore` file hides those for you).
4. Click **Publish repository**. Keep **Keep this code private** ticked. Click **Publish Repository**.

Later changes: GitHub Desktop shows what changed. Write a short summary, click **Commit to main**, then **Push origin**.
Vercel redeploys by itself within a minute.

No secrets are in this folder: your token, App Secret and passwords only live in Vercel (and, for the local preview,
in `~/.freechat/local.env` in your home folder, which is never uploaded).

### Step 3. Put it on Vercel
1. Make a free account at [vercel.com](https://vercel.com) with **Continue with GitHub**.
2. **Add New → Project** → pick `freechat` → **Deploy** (leave every setting as it is).
3. You'll get an address like `https://freechat-abc123.vercel.app`. That's **your project address**.

### Step 4. Connect the database
In your Vercel project: **Storage** → **Create Database** (or Browse Marketplace) → **Upstash for Redis** →
free plan → **Create** → connect it to this project. It fills in the database settings for you.

### Step 5. Add your settings
Vercel project → **Settings → Environment Variables**. Add each of these (name on the left, value on the right):

| Name | Value |
|---|---|
| `META_APP_ID` | your App ID |
| `META_APP_SECRET` | your App Secret |
| `META_ACCESS_TOKEN` | your access token (starts with `EAA`) |
| `WEBHOOK_VERIFY_TOKEN` | password 1 from step 1 |
| `CRON_SECRET` | password 2 from step 1 |
| `DASHBOARD_PASSWORD` | password 3 from step 1 |

Then **Deployments** → **⋯** on the newest one → **Redeploy**. (Settings only apply after a redeploy.)

### Step 6. Open your dashboard
Go to your project address (e.g. `https://freechat-abc123.vercel.app`) and sign in with your `DASHBOARD_PASSWORD`.
Open **Setup & health**. "Settings in Vercel", "Instagram account" and "Access token" should all be green.

### Step 7. Connect webhooks (instant replies)
1. In the Meta app ([developers.facebook.com](https://developers.facebook.com) → your app) open
   **Instagram → API setup with Unified login → Configure webhooks**.
2. **Callback URL**: copy it from the dashboard's Webhooks card (it's `https://<your-project>.vercel.app/api/webhook`).
3. **Verify token**: your `WEBHOOK_VERIFY_TOKEN`. Click **Verify and save**.
4. Subscribe the fields **comments** and **messages**.
5. Back on the dashboard's Webhooks card, click **Subscribe my account**. It should turn green.

### Step 8. Start the backup check
1. Free account at [cron-job.org](https://cron-job.org) → **Create cronjob**.
2. URL: `https://<your-project>.vercel.app/api/poll?key=<your CRON_SECRET>`
3. Schedule: **every 1 minute**. Save. Within a minute, the dashboard's "Backup check" card turns green.

### Step 9. Make your first automation and test it
1. **Automations → + New automation** (or **Reels & posts →** click a reel **→ New automation for this reel**).
   Follow the numbered steps: name, comments or DMs, which reels, keywords, the public reply, the DM with up to
   3 link buttons, and what to say if the DM can't be sent. The phone on the right shows exactly what people get. Save.
2. **Test tab**: type a pretend comment (pick the reel) or DM and see exactly what would be sent. This never sends anything.
3. Dry run is **on** at first (top right), so nothing is really sent.
4. From a **different** Instagram account, comment your keyword on one of your reels.
5. Within seconds (or up to 5 minutes) the **Activity** tab shows `DM sent (dry run)`.
6. Happy? Switch **Dry run** off (top right). Now it's real.

Dry runs count, so that test account is on the 24-hour cooldown afterwards. Test the live version with another account.

### Step 10. Go live with Meta
In the Meta app → **App settings → Basic**: set **Privacy policy URL** to `https://<your-project>.vercel.app/privacy`
and **User data deletion** to `https://<your-project>.vercel.app/privacy#delete`, add an icon and category, then switch
the app to **Live**. Meta only sends webhooks to Live apps, and comment webhooks may also need **Advanced Access** for
`instagram_manage_comments` (App Review). Until then, the backup check still answers everyone, with up to a 5-minute delay.

---

## Facebook Page (optional)

The same automations can also answer comments on your **Facebook Page** (with a private Messenger message and a
public reply) and keyword messages sent to the Page in Messenger. In the builder, tick **Instagram**, **Facebook** or
both. With both ticked, the post picker can pick the same reel on both platforms at once (matched by caption and date).

To connect the Page (once):
1. **business.facebook.com → Settings → Users → System users → your system user → Assign assets → Pages**:
   choose your Page and switch on **Full control** (or at least messages, content and community activity). Save.
2. If the next step doesn't list the `pages_…` permissions: in **developers.facebook.com → your app → Use cases**,
   add the use case for managing your Page and Messenger, then come back.
3. Same system user → **Generate new token** → your app → expiry **Never** → tick the Instagram permissions you had
   plus `pages_show_list`, `pages_read_engagement`, `pages_read_user_content`, `pages_manage_metadata`,
   `pages_manage_engagement` and `pages_messaging`. Copy the token.
4. Vercel → **Settings → Environment Variables → META_ACCESS_TOKEN → Edit**: paste the new token, save, **Redeploy**.
5. Dashboard → **Setup & health → Facebook Page** should show your Page. Click **Subscribe my Page**.
   The Meta app's webhook also needs the **Page** object with the fields `feed` and `messages`
   (same Callback URL and verify token as Instagram).

Facebook names people by their name, not a username, so `{username}` becomes the person's name on Facebook
(first name in Messenger). As on Instagram, the private reply is one message within 7 days of the comment.

---

## Using the dashboard

- **Automations**: create, edit, duplicate, test, delete, and switch each one on or off. Changes apply immediately.
  Each card shows how often it was triggered, DMs sent, fallbacks and failures, and when it last fired.
  - *Keywords*: capitals, emojis, punctuation, accents and @mentions don't matter. "AI SEO" also matches "aiseo".
    "Contains" needs whole words ("guide" matches "send the guide" but not "guidebook"). "Is exactly" means the
    whole comment is just the keyword. **"Any comment"** answers every comment, so it only works on chosen reels.
  - *Only specific ones*: tick reels/posts from your grid (search by caption). "All posts & reels" includes old posts too.
  - *Public reply*: switch it off if you only want the DM. One of your replies is picked at random each time.
  - *The DM*: `{username}` and `{keyword}` are filled in. Up to 3 link buttons; if Instagram refuses buttons, the
    links are sent as plain text instead. For comments, Instagram allows only one message, so the follow-up line is
    added to the same DM. For DMs it's sent as a second message.
  - *Comments or DMs*: an automation answers one or the other. One for comments never answers people who simply
    message you. To answer a keyword in DMs, make a separate automation and choose DMs.
  - If two automations match, the older one wins.
- **Reels & posts**: all your reels with the automations on each. Click one to edit those or create one just for it.
- **Test**: try a pretend comment or DM and see the exact DM, buttons and replies. Nothing is sent.
- **Automations on** (top right): the master switch. Off = nothing is answered and new events are ignored.
- **Dry run** (top right): on = replies are only written to Activity. `DRY_RUN=true` in Vercel forces it on.
- **Activity**: every DM, reply, skip and problem, with the reason. "Problems only" filters to what needs attention.
- **Setup & health**: settings, account, token, webhooks, backup check, API budget and queue.

---

## Safety built in

- **Signed webhooks only are trusted.** Unsigned or wrongly signed webhooks are never acted on directly: comment IDs
  are looked up on Instagram first, DMs are left for the backup check.
- **Nothing before day one.** On its first run it records the time and ignores anything older.
- **Never twice.** Every comment and message is saved and "claimed" before sending, so webhook retries,
  the backup check and duplicates can't double-send. Temporary errors release the claim and retry (3 tries).
- **Cooldowns.** The same person gets the same automation at most once per 24 hours from comments, once per 10 minutes from DMs.
- **Never replies to itself** or to other accounts' events.
- **Rate limits.** Stops at once when Instagram says "slow down" (codes 4, 17, 32, 613, 80002, 80006 or HTTP 429)
  and waits. Queued DMs are answered before queued comments (a DM reply expires after 24 hours, a comment's after 7 days).
- **Dashboard login.** Password checked on the server, a signed HttpOnly cookie for 30 days, 15-minute lockout after
  10 wrong passwords, and requests from other websites are blocked. Changing `DASHBOARD_PASSWORD` logs everyone out.
- The token and app secret are never stored in the database, logged or put in a web address.

---

## Preview it on your computer (optional)

Needs [Node.js 20+](https://nodejs.org). In Terminal, inside this folder: `npm install` once, then `npm run dev`, and
open http://localhost:3000. A built-in checker looks at your real reels and DMs every few minutes and answers matching
comments in dry run (see the Activity tab), so you can test with a real comment from another account. It reads your settings from `~/.freechat/local.env`, keeps its data in
`~/.freechat/local-data.json`, and **can never send anything**: dry run is forced on and every write to Instagram is
blocked. Stop it with Ctrl+C.

---

## If something goes wrong

- **"Webhook signature missing or wrong" in Activity**: `META_APP_SECRET` doesn't match the app that sends the webhooks.
  Copy the App Secret again from App settings → Basic, redeploy. (It still works meanwhile, more slowly.)
- **Instagram account "Not found"**: the token has no Instagram account assigned, or several. If several, set
  `IG_ACCOUNT_ID` in Vercel to the ID the dashboard shows, and redeploy.
- **Comments aren't answered instantly**: check the Webhooks card is green, your app is **Live**, and your Instagram
  account is **public** (Meta sends no comment webhooks for private accounts). The backup check still catches them.
- **DMs fail with "not the thread owner"**: another tool (ManyChat etc.) is connected. Disconnect it.
- **DMs fail for everyone**: in the Instagram app, Settings → Messages and story replies → Message controls →
  Connected tools → turn on **Allow access to messages**.
- **Token problem in Activity**: generate a new system user token in the Meta app, paste it into `META_ACCESS_TOKEN`, redeploy.
- **Upstash usage warning**: the free plan has a monthly allowance; this uses roughly 250,000 commands a month on a
  quiet account. If you get close, set cron-job.org to every 2 minutes.
