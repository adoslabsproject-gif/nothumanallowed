# Security policy

## Reporting a vulnerability

Please report it privately, not in a public issue:

- through GitHub: **Security → Report a vulnerability** on this repository;
- or by email to ados.labsproject@gmail.com.

You will get an answer within a few days. We fix confirmed issues in a new
release, publish a GitHub security advisory, request a CVE where it applies,
and credit the reporter as they ask.

## Supported versions

Only the latest release on npm receives fixes. Update with:

```
npm i -g nothumanallowed@latest
```

## What `nha ui` exposes

`nha ui` starts a local server (port 3847) that can run commands, read files
and use your connected accounts on your behalf; `nha voice` (port 3849) and
the PAO daemon (port 3848) start two more. Since 17.0.4 all three answer only
their own pages: every request and WebSocket must carry the server's Host and,
from a browser, its Origin. `nha ui --lan` opens it to your network: other
machines need the session token printed at start, and anyone with that link
controls this computer. Use `--lan` only on a network you trust.

## Past advisories

- 17.0.3 and 17.0.4: any web page open in the browser could run commands
  through `/ws/terminal` and call the local API while `nha ui` was running
  (no Origin or Host check, `Access-Control-Allow-Origin: *`); reported by
  F1Security Team HLML (@HLMLSAMDO), fixed in 17.0.3. While fixing it we found
  the same hole in the daemon's event socket (fixed in 17.0.3) and in
  `nha voice`, whose `/api/chat` runs tools (fixed in 17.0.4), and escaped the
  error text of the OAuth callback pages (17.0.4). Update to 17.0.4.
- 17.0.5: one request for the path `//` ended `nha ui` and `nha voice`
  (`new URL()` threw outside any handler), and the login command while it
  waited for the OAuth callback. Reported by F1Security Team HLML
  (@HLMLSAMDO) on their retest of 17.0.4. Requests whose address cannot be
  parsed now get 400 (404 on the callback page) and the process keeps running.
- 17.0.7: text written by others reached a shell. The daemon's desktop
  notifications put the sender and subject of an email, or the title of a
  meeting, into a shell command (only `"` escaped on macOS, nothing on Linux
  and Windows): a subject with `$(...)` ran on the machine of a user with the
  daemon, a connected mailbox and desktop notifications on. WebCraft ran
  `tsc` through a shell with a project file's name in it, and `npm install`
  with package names read from a project's imports. Notifications now reach
  the notifier only as arguments, tsc runs without a shell, and only npm
  package names reach `npm install`. Found while answering issue #6.
  Update to 17.0.7. (17.0.6 was tagged but never published: its release
  gate failed under `FORCE_COLOR`, fixed in 17.0.7.)
- 17.0.8: the email client trusted any server. IMAP and SMTP accepted any
  certificate, IMAP fell back by itself to a connection without TLS, and
  SMTP sent the password in clear to a server that did not offer STARTTLS:
  on an untrusted network whoever answered in the server's place got the
  mailbox password. Every account now verifies the certificate and requires
  TLS. For a server with its own certificate, or one without TLS on a
  network you control, choose it per account:
  `nha email tls <address> untrusted-certificate` or `... plaintext`.
  After updating, an account on such a server stops syncing until you do,
  and the error says which command to run.
