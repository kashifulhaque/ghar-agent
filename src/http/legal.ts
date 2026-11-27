// The privacy policy and terms of service. Google's OAuth consent screen needs public links to
// both before the app can be published. They're served without sign-in at /privacy and /terms.

const UPDATED = "November 27, 2026";
const CONTACT = "https://github.com/kashifulhaque";

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Claude bot</title>
<style>
  :root { color-scheme: light dark; --fg: #1d1b18; --muted: #6b665e; --bg: #f7f4ee; --line: #ddd6ca; }
  @media (prefers-color-scheme: dark) { :root { --fg: #ece7de; --muted: #a39d92; --bg: #1a1917; --line: #3a3732; } }
  body { margin: 0; background: var(--bg); color: var(--fg); font: 17px/1.6 Georgia, "Iowan Old Style", serif; }
  main { max-width: 40rem; margin: 0 auto; padding: 3rem 1rem 4rem; }
  h1 { font-size: 2rem; font-weight: 400; margin: 0 0 .25rem; }
  h2 { font-size: 1.15rem; margin: 2rem 0 .5rem; }
  p, li { margin: .5rem 0; }
  .meta { color: var(--muted); font: 13px/1.5 ui-monospace, Menlo, monospace; margin-bottom: 2rem; }
  nav { margin-top: 3rem; padding-top: 1rem; border-top: 1px solid var(--line); font-size: 15px; }
  a { color: inherit; }
</style>
</head>
<body><main>
${body}
<nav><a href="/privacy">Privacy policy</a> · <a href="/terms">Terms of service</a></nav>
</main></body>
</html>`;
}

export const PRIVACY_HTML = page(
  "Privacy policy",
  `<h1>Privacy policy</h1>
<p class="meta">Claude bot at bot.ifkash.dev · Updated ${UPDATED}</p>

<p>Claude bot is a private assistant that one person runs on their own home server for their own
use. It isn't offered to the public, and nobody else can sign in to it. This policy describes what
it does with data from the accounts its owner connects.</p>

<h2>Data it accesses</h2>
<p>When the owner connects an account, the app gets access to the data that the owner approves on
the provider's consent screen:</p>
<ul>
  <li><strong>Gmail:</strong> read, label, draft, send, and move messages to the trash.</li>
  <li><strong>Google Calendar:</strong> read and change events and calendars.</li>
  <li><strong>Google Drive:</strong> read, create, change, share, and move files to the trash.</li>
  <li><strong>GitHub:</strong> read and change repositories, issues, pull requests, and notifications.</li>
</ul>

<h2>How it uses data</h2>
<p>The app uses this data only to do what the owner asks, in conversations with the assistant or
in tasks the owner schedules. Actions that send, share, or delete data ask the owner for approval
first, unless the owner turns that off.</p>
<p>To answer a request, the app sends the relevant content to Anthropic's Claude service for
processing, under the owner's own Claude subscription. Web searches go to Exa. No data is sold,
used for advertising, or shared with anyone else.</p>

<h2>Storage and security</h2>
<p>Access tokens are stored encrypted on the owner's server, which is reachable only from the
owner's home network and VPN, behind passkey sign-in. Conversation history stays on that server
until the owner deletes it.</p>

<h2>Google user data</h2>
<p>The app's use and transfer of information received from Google APIs adheres to the
<a href="https://developers.google.com/terms/api-services-user-data-policy">Google API Services
User Data Policy</a>, including the Limited Use requirements.</p>

<h2>Removing access</h2>
<p>To remove access, select <strong>Disconnect</strong> in the app, or revoke it in your
<a href="https://myaccount.google.com/permissions">Google account permissions</a> or
<a href="https://github.com/settings/applications">GitHub application settings</a>. Disconnecting
deletes the stored tokens.</p>

<h2>Contact</h2>
<p>For questions about this policy, contact the owner through <a href="${CONTACT}">GitHub</a>.</p>`,
);

export const TERMS_HTML = page(
  "Terms of service",
  `<h1>Terms of service</h1>
<p class="meta">Claude bot at bot.ifkash.dev · Updated ${UPDATED}</p>

<p>Claude bot is a personal tool that its owner runs for their own use. It isn't a public service,
and no one else is permitted to use it.</p>

<h2>Use</h2>
<p>Only the owner can sign in. The owner is responsible for what the assistant does with the
accounts they connect, including the actions they approve.</p>

<h2>No warranty</h2>
<p>The software is provided as is, without warranty of any kind. The assistant can make mistakes,
so review its work before you rely on it.</p>

<h2>Third-party services</h2>
<p>Connected services, including Google, GitHub, Anthropic, and Exa, are governed by their own
terms.</p>

<h2>Changes</h2>
<p>These terms can change. The date at the top shows the last update.</p>

<h2>Contact</h2>
<p>For questions about these terms, contact the owner through <a href="${CONTACT}">GitHub</a>.</p>

<p>See also the <a href="/privacy">privacy policy</a>.</p>`,
);
