# FieldOps Dispatch

A small work order marketplace: buyers publish on-site jobs, and nearby technicians with the right skill accept and complete them.

The focus is the part that is easy to get wrong: **many people acting on the same job at the same time.**

**Stack:** Node.js 22, TypeScript, Express, MySQL 8, React, Docker, GitHub Actions

## What it handles

| Problem | Solution | Code |
|---|---|---|
| 15 technicians accept one job at once | Row lock on the work order; one wins, the rest get `409` | `applyAction` |
| One technician accepts two overlapping jobs in parallel | The technician row is locked first, then the schedule is checked | `assertCanWork` |
| A client retries "create" after a timeout | `Idempotency-Key` with a primary key in MySQL returns the first result | `createWorkOrder` |
| The app crashes after saving but before notifying | The event is saved in the same transaction (outbox) and sent later | `src/outbox.ts` |
| Several webhook workers run together | `FOR UPDATE SKIP LOCKED` gives each worker its own events | `deliverDueEvents` |
| Someone guesses another user's work order ID | The API answers `404`, the same as for an ID that does not exist | `getWorkOrder` |

## Workflow

```mermaid
stateDiagram-v2
  [*] --> draft
  draft --> published: buyer publishes
  published --> assigned: technician accepts
  assigned --> in_progress: technician starts
  in_progress --> completed: technician completes
  completed --> approved: buyer approves
  draft --> cancelled
  published --> cancelled
  assigned --> cancelled: buyer cancels
```

The rules (who, from which status, to which status) are one table: `ACTIONS` in `src/workOrders.ts`.

## Run it

You need Docker.

```bash
cp .env.example .env        # then fill in both values with: openssl rand -hex 32
docker compose up -d --build
docker compose exec app node --import tsx src/seed.ts   # demo accounts, prints the password
```

Open <http://localhost:3000>. Sign in as `buyer@example.com`, `tech1@example.com` or `tech2@example.com`.

## API

Send `Authorization: Bearer <token>` with every request except register and login.

| Method | Path | Who |
|---|---|---|
| `POST` | `/api/auth/register`, `/api/auth/login` | Anyone |
| `POST` | `/api/work-orders` (optional `Idempotency-Key` header) | Buyer |
| `GET` | `/api/work-orders` | Buyer: own. Technician: assigned |
| `GET` | `/api/work-orders/nearby?radius_km=50` | Technician |
| `GET` | `/api/work-orders/:id` (with history) | Owner, assigned technician, or any technician while published |
| `POST` | `/api/work-orders/:id/publish`, `cancel`, `approve` | Buyer |
| `POST` | `/api/work-orders/:id/accept`, `start`, `complete` | Technician |

Errors look like `{"error": {"code": "ALREADY_TAKEN", "message": "..."}}`.

### Webhooks

Set `WEBHOOK_URL` and `WEBHOOK_SECRET` on the app to receive an event for every status change. Check `X-Signature` (`sha256=` + HMAC-SHA256 of the body). Failed events are retried up to 8 times with growing delays. Delivery is at least once, so ignore an `X-Event-Id` you have already handled.

## Tests

The tests use a real MySQL, because row locks cannot be tested with mocks. They **empty the database**, so they only run when its name ends in `test`.

```bash
docker run -d --rm --name fieldops-test-db --tmpfs /var/lib/mysql \
  -e MYSQL_DATABASE=fieldops_test -e MYSQL_ROOT_PASSWORD=local-only -p 127.0.0.1:33999:3306 mysql:8.0

npm ci
export DATABASE_URL=mysql://root:local-only@127.0.0.1:33999/fieldops_test
export JWT_SECRET=$(openssl rand -hex 32)
npm test
npm run typecheck
```

## Decisions and limits

- **Pessimistic locks instead of a queue.** One database is enough at this size, and the rules stay in one transaction. A very busy job would make requests wait for its row.
- **Distance search** narrows by status, skill and latitude with an index, then computes exact distances. For very large data, use a `POINT` column with a spatial index.
- **Money is stored in cents**, and all times in UTC.
- **Not included:** payments, file uploads, rate limiting, password reset, and versioned migrations (the schema is created on start-up).
