# form

[![CI](https://github.com/djpardis/form/actions/workflows/ci.yml/badge.svg)](https://github.com/djpardis/form/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

<p align="center">
  <img src="assets/hero.png" alt="Vintage gallery interior with art and furniture" width="560">
</p>

A lightweight backend for embedded forms that need spam filtering, storage, and notifications.

`form` runs on [Cloudflare Workers](https://developers.cloudflare.com/workers/), stores accepted submissions in [D1](https://developers.cloudflare.com/d1/), and can send notifications through [Resend](https://resend.com/).

It returns JSON for same-page success states and supports origin allowlists, required fields, email validation, current-or-future date validation, honeypots, invisible proof-of-work challenges and minimum fill-time checks via `@djpardis/stamp`, per-IP rate limiting, submission quarantine, Turnstile, and generic success responses for spam.

## Requirements

- **Node** 22 or newer
- **Cloudflare** account - install [Wrangler](https://developers.cloudflare.com/workers/wrangler/) and run `npx wrangler login`
- **Resend** account - only needed for email notifications

## Quick start

Local development needs no Cloudflare or Resend resources:

```bash
npm install
cp .dev.vars.example .dev.vars
npm run db:migrate:local
npm run dev
```

The Worker runs at `http://localhost:8787` and stores submissions in a local D1
database. With the notification settings blank, it skips email. `npm run smoke`
runs these steps against `.dev.vars.example` and fails on any Worker error.

To deploy, follow [SETUP.md](SETUP.md#deploy). The embedded form example is
[examples/contact.html](examples/contact.html).

## Project docs

- Setup: [SETUP.md](SETUP.md)
- Contributions: [CONTRIBUTING.md](CONTRIBUTING.md)
- Security reports: [SECURITY.md](SECURITY.md)
- Coding agent instructions: [AGENTS.md](AGENTS.md)
- Changelog: [CHANGELOG.md](CHANGELOG.md)
- License: [MIT](LICENSE)

