# demo-shop

Example shop for developing and measuring Antibug: React, an Express API (`catalog`, `checkout`, `auth`), Postgres, a worker and a queue in Redis. It has [deliberately seeded bugs](BUGS.md). Do not use it as the base for a real application.

## With Docker

```sh
docker compose -f deploy/docker-compose.yml up -d --build
```

The shop is at <http://localhost:5173> and the API at <http://localhost:3000> (on `127.0.0.1` only). The first start loads 1,000,000 order lines (`SEED_ORDER_ITEMS`).

## Without Docker

Uses in-memory Postgres (PGlite) and an in-memory queue. Bug 4 does not reproduce this way.

```sh
pnpm install
pnpm local              # or: pnpm local --no-worker
```

## Test cards

| Number | Result |
|--------|-----------|
| `4242 4242 4242 4242` | approved |
| `4000 0000 0000 0002` | declined (402) |
| `4000 0000 0000 0044` | the provider does not respond (504) |

Coupons: `WELCOME10`, `TEAM25`.

## Error tracking

Set `SENTRY_DSN` to send the errors of the API and the worker to [Sentry](https://sentry.io); without it nothing is sent. API errors are tagged with `module` (`checkout`, `catalog` or `auth`), which is how Antibug's profile finds them, so name the Sentry project `demo-api`.

```bash
SENTRY_DSN=https://...ingest.sentry.io/... docker compose -f deploy/docker-compose.yml up -d --build
```

## Checks

```sh
pnpm typecheck
pnpm test
```

`pnpm capture` regenerates the dataset screenshots in `../../eval/images/`. It needs Edge or Chrome and only works inside the Antibug monorepo.
