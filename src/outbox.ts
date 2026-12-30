import { createHmac } from 'node:crypto';
import { rows, run, pool, transaction } from './db.js';

interface OutboxEvent { id: number; event_type: string; payload: unknown; attempts: number }

const MAX_ATTEMPTS = 8;
const LEASE_SECONDS = 60;

/**
 * Sends due events once. Several workers can run together: SKIP LOCKED gives each its own rows.
 * An event may be sent again after a crash, so receivers must ignore repeated X-Event-Id values.
 */
export async function deliverDueEvents(url: string, secret: string, limit = 10): Promise<number> {
  const events = await transaction(async (db) => {
    const due = await rows<OutboxEvent>(db,
      `SELECT id, event_type, payload, attempts FROM outbox
        WHERE status = 'pending' AND next_attempt_at <= UTC_TIMESTAMP(3)
        ORDER BY id LIMIT ${Math.trunc(limit)} FOR UPDATE SKIP LOCKED`);
    for (const event of due) {
      // Lease the row, so no lock is held while waiting for the network.
      await run(db, 'UPDATE outbox SET attempts = attempts + 1, next_attempt_at = UTC_TIMESTAMP(3) + INTERVAL ? SECOND WHERE id = ?', [LEASE_SECONDS, event.id]);
    }
    return due;
  });
  await Promise.all(events.map((event) => deliver(event, url, secret)));
  return events.length;
}

async function deliver(event: OutboxEvent, url: string, secret: string): Promise<void> {
  const body = JSON.stringify({ id: event.id, type: event.event_type, data: event.payload });
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-event-id': String(event.id),
        'x-signature': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
      },
      body,
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    await run(pool, "UPDATE outbox SET status = 'delivered', last_error = NULL WHERE id = ?", [event.id]);
  } catch (error) {
    const attempts = event.attempts + 1;
    await run(pool, 'UPDATE outbox SET status = ?, last_error = ?, next_attempt_at = UTC_TIMESTAMP(3) + INTERVAL ? SECOND WHERE id = ?', [
      attempts >= MAX_ATTEMPTS ? 'failed' : 'pending',
      String((error as Error).message).slice(0, 255),
      2 ** attempts * 5,
      event.id,
    ]);
  }
}
