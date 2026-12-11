// /privacy — the privacy policy Meta asks for before an app can go live.
// Edit the CONTACT line below if you want to give an email address instead.
const CONTACT = 'by sending a direct message to this Instagram account';
const UPDATED = '11 December 2026';

export async function GET() {
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Privacy policy</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; max-width: 680px; margin: 48px auto; padding: 0 20px; color: #222; line-height: 1.6; }
  h1 { font-size: 26px; } h2 { font-size: 18px; margin-top: 28px; }
</style>
</head>
<body>
<h1>Privacy policy</h1>
<p>Last updated: ${UPDATED}</p>

<p>This is a small private tool that one Instagram account uses to reply automatically to comments and
direct messages that contain certain keywords. It is not a public service and has no other users.</p>

<h2>What it receives</h2>
<p>When you comment on one of our posts or send us a direct message, Instagram (Meta) passes the tool your comment or
message text, your Instagram username, an Instagram ID number, and the time it was sent.</p>

<h2>What it does with it</h2>
<p>It checks whether your comment or message contains a keyword. If it does, it sends you a direct message
(for example, a link you asked for) and may reply to your comment. Nothing else.</p>

<h2>What it keeps, and for how long</h2>
<ul>
  <li>IDs of comments and messages it has already answered, so you are never messaged twice: deleted automatically after 30 days.</li>
  <li>A short activity log (time, username, the comment or message text, and whether the reply worked): only the latest 500 entries are kept, older ones are deleted automatically.</li>
  <li>A short "already replied" marker per person, so you are not messaged repeatedly: deleted automatically after 24 hours.</li>
</ul>
<p>This information is stored with our hosting providers (Vercel and Upstash). It is never sold, shared with
anyone else, or used for advertising.</p>

<h2 id="delete">Deleting your data</h2>
<p>To have your data deleted, contact us ${CONTACT} and ask for your data to be deleted.
We will remove anything held about you within 30 days. Most of it is deleted automatically well before then.</p>

<h2>Contact</h2>
<p>For any question about this policy, contact us ${CONTACT}.</p>
</body>
</html>`;
  return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}
