import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, test } from 'node:test';
import { app } from '../src/app.js';
import { migrate, pool, rows, run } from '../src/db.js';
import { deliverDueEvents } from '../src/outbox.js';

// These tests need a real MySQL: row locks are the point, so nothing is mocked.
if (!/\/[a-z_]*test$/.test(new URL(process.env.DATABASE_URL!).pathname)) {
  throw new Error('Tests empty the database. DATABASE_URL must point to one whose name ends in "test".');
}

const server = createServer(app);
let base = '';

before(async () => {
  await migrate();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});
beforeEach(async () => {
  for (const table of ['outbox', 'idempotency_keys', 'work_order_events', 'work_orders', 'technician_skills', 'users']) {
    await run(pool, `DELETE FROM ${table}`);
  }
});
after(async () => {
  server.closeAllConnections();
  server.close();
  await pool.end();
});

async function call(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }), ...headers },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() as any };
}

async function signUp(role: 'buyer' | 'technician', extra: object = {}): Promise<string> {
  const place = role === 'technician' ? { lat: 23.81, lng: 90.41, skills: ['networking'] } : {};
  const result = await call('POST', '/auth/register', undefined, {
    role, name: 'Test User', email: `${randomUUID()}@example.com`, password: 'long-enough-password', ...place, ...extra,
  });
  assert.equal(result.status, 201);
  return result.body.token;
}

const job = (hoursFromNow = 24, extra: object = {}) => {
  const start = Date.now() + hoursFromNow * 3_600_000;
  return {
    title: 'Replace network switch', skill: 'networking', pay_cents: 5000, lat: 23.78, lng: 90.40,
    starts_at: new Date(start).toISOString(), ends_at: new Date(start + 2 * 3_600_000).toISOString(), ...extra,
  };
};

async function publish(buyer: string, body = job()): Promise<number> {
  const { body: order } = await call('POST', '/work-orders', buyer, body);
  assert.equal((await call('POST', `/work-orders/${order.id}/publish`, buyer)).status, 200);
  return order.id;
}

test('a work order goes from draft to approved with a full history', async () => {
  const [buyer, tech] = [await signUp('buyer'), await signUp('technician')];
  const id = await publish(buyer);
  for (const [action, token] of [['accept', tech], ['start', tech], ['complete', tech], ['approve', buyer]] as const) {
    assert.equal((await call('POST', `/work-orders/${id}/${action}`, token)).status, 200, action);
  }
  const { body } = await call('GET', `/work-orders/${id}`, buyer);
  assert.deepEqual(body.history.map((event: any) => event.to_status),
    ['draft', 'published', 'assigned', 'in_progress', 'completed', 'approved']);
});

test('when 15 technicians accept at once, exactly one gets the job', async () => {
  const buyer = await signUp('buyer');
  const technicians = await Promise.all(Array.from({ length: 15 }, () => signUp('technician')));
  const id = await publish(buyer);
  const results = await Promise.all(technicians.map((token) => call('POST', `/work-orders/${id}/accept`, token)));
  assert.equal(results.filter((result) => result.status === 200).length, 1);
  assert.equal(results.filter((result) => result.body.error?.code === 'ALREADY_TAKEN').length, 14);
});

test('one technician cannot take overlapping jobs, even in parallel', async () => {
  const [buyer, tech] = [await signUp('buyer'), await signUp('technician')];
  const ids = [await publish(buyer, job(24)), await publish(buyer, job(25)), await publish(buyer, job(24.5))];
  const results = await Promise.all(ids.map((id) => call('POST', `/work-orders/${id}/accept`, tech)));
  assert.deepEqual(results.map((result) => result.status).sort(), [200, 409, 409]);
  const next = await publish(buyer, job(48));
  assert.equal((await call('POST', `/work-orders/${next}/accept`, tech)).status, 200, 'a free time slot still works');
});

test('retries with the same Idempotency-Key create one work order', async () => {
  const buyer = await signUp('buyer');
  const body = job();
  const headers = { 'idempotency-key': randomUUID() };
  const results = await Promise.all(Array.from({ length: 5 }, () => call('POST', '/work-orders', buyer, body, headers)));
  assert.equal(new Set(results.map((result) => result.body.id)).size, 1);
  assert.deepEqual(results.map((result) => result.status).sort(), [200, 200, 200, 200, 201]);
  assert.equal((await call('GET', '/work-orders', buyer)).body.length, 1);
  const changed = await call('POST', '/work-orders', buyer, { ...body, pay_cents: 1 }, headers);
  assert.equal(changed.body.error.code, 'IDEMPOTENCY_KEY_REUSED');
});

test('users cannot see or change work that is not theirs', async () => {
  const [owner, otherBuyer, tech, otherTech] = [await signUp('buyer'), await signUp('buyer'), await signUp('technician'), await signUp('technician')];
  const { body: draft } = await call('POST', '/work-orders', owner, job());
  assert.equal((await call('GET', `/work-orders/${draft.id}`, tech)).status, 404, 'drafts are private');
  assert.equal((await call('POST', `/work-orders/${draft.id}/accept`, tech)).status, 404);
  assert.equal((await call('POST', `/work-orders/${draft.id}/publish`, otherBuyer)).status, 404);
  await call('POST', `/work-orders/${draft.id}/publish`, owner);
  await call('POST', `/work-orders/${draft.id}/accept`, tech);
  assert.equal((await call('GET', `/work-orders/${draft.id}`, otherTech)).status, 404);
  assert.equal((await call('POST', `/work-orders/${draft.id}/start`, otherTech)).status, 404);
  assert.equal((await call('POST', `/work-orders/${draft.id}/approve`, tech)).status, 403, 'a technician cannot approve pay');
  assert.equal((await call('POST', `/work-orders/${draft.id}/approve`, owner)).body.error.code, 'INVALID_STATUS');
  assert.equal((await call('GET', '/work-orders')).status, 401);
});

test('nearby search matches skill and radius, nearest first', async () => {
  const [buyer, tech] = [await signUp('buyer'), await signUp('technician')];
  const far = await publish(buyer, job(24, { lat: 24.00 }));
  const near = await publish(buyer, job(24, { lat: 23.80 }));
  await publish(buyer, job(24, { skill: 'cctv' }));
  await publish(buyer, job(24, { lat: 22.35, lng: 91.78 })); // Chattogram, about 215 km away
  const { body } = await call('GET', '/work-orders/nearby?radius_km=50', tech);
  assert.deepEqual(body.map((order: any) => order.id), [near, far]);
  assert.ok(body[0].distance_km < 5);
});

test('bad input is refused with field errors', async () => {
  const buyer = await signUp('buyer');
  const result = await call('POST', '/work-orders', buyer, job(24, { pay_cents: -5, ends_at: '2020-01-01' }));
  assert.equal(result.status, 400);
  assert.ok(result.body.error.fields.pay_cents);
});

test('webhooks are signed, retried after a failure and not sent twice by parallel workers', async () => {
  const secret = 'webhook-test-secret';
  const received: string[] = [];
  let healthy = false;
  const receiver = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      assert.equal(req.headers['x-signature'], `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`);
      if (healthy) received.push(String(req.headers['x-event-id']));
      res.writeHead(healthy ? 200 : 503).end();
    });
  });
  await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`;
  try {
    await publish(await signUp('buyer'));
    assert.equal(await deliverDueEvents(url, secret), 2);
    assert.equal(await deliverDueEvents(url, secret), 0, 'failed events wait before the next try');
    const waiting = await rows<{ status: string; attempts: number; last_error: string }>(pool, 'SELECT status, attempts, last_error FROM outbox');
    assert.deepEqual(waiting.map((event) => ({ ...event })), Array(2).fill({ status: 'pending', attempts: 1, last_error: 'HTTP 503' }));

    healthy = true;
    await run(pool, 'UPDATE outbox SET next_attempt_at = UTC_TIMESTAMP(3)');
    await Promise.all(Array.from({ length: 4 }, () => deliverDueEvents(url, secret)));
    assert.equal(received.length, 2);
    assert.equal(new Set(received).size, 2);
  } finally {
    receiver.closeAllConnections();
    receiver.close();
  }
});
