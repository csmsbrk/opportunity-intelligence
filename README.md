# Opportunity Intelligence

A remote-first opportunity discovery platform focused on legitimate competitions and promotions that are accessible to participants in the Philippines.

## Non-negotiable eligibility gates

- Fully online participation at every required stage.
- Open to eligible participants residing in the Philippines.
- No additional wagering, deposits, or mandatory purchases.
- Real prize value and remote payment or delivery conditions must be evidenced.
- No automatic entry, account creation, payment, or submission on a user's behalf.

Unverified claims must remain clearly labelled. Opportunities failing a hard gate must be excluded from recommendations.

## Initial architecture

- React + TypeScript + Vite frontend
- Cloudflare Worker API
- Cloudflare D1 database
- Cloudflare Cron Triggers for scheduled jobs
- GitHub for source control and deployment automation

## Local development

Requirements: Node.js 20.19+ or 22.12+ and npm.

```bash
npm install
npm run dev
```

## Build

```bash
npm run build
```

## Cloudflare

Before deployment, create a D1 database and update the database_id in `wrangler.jsonc`. Never commit credentials or API tokens.

Apply migrations:

```bash
npx wrangler d1 migrations apply opportunity-intelligence-db --remote
```

Deploy:

```bash
npm run deploy
```

## Current status

Initial repository scaffold. Discovery, evidence verification, scoring, and dashboard features will be added incrementally.
