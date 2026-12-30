import { createHash } from 'node:crypto';
import type { PoolConnection } from 'mysql2/promise';
import type { CurrentUser, Role } from './auth.js';
import { pool, rows, run, transaction } from './db.js';
import { ApiError, conflict, notFound } from './errors.js';

export type Status = 'draft' | 'published' | 'assigned' | 'in_progress' | 'completed' | 'approved' | 'cancelled';

export interface WorkOrder {
  id: number;
  buyer_id: number;
  technician_id: number | null;
  title: string;
  skill: string;
  pay_cents: number;
  lat: number;
  lng: number;
  starts_at: Date;
  ends_at: Date;
  status: Status;
}

export type NewWorkOrder = Pick<WorkOrder, 'title' | 'skill' | 'pay_cents' | 'lat' | 'lng' | 'starts_at' | 'ends_at'>;

/** The whole workflow in one place: who may do what, from which status. */
export const ACTIONS = {
  publish: { role: 'buyer', from: ['draft'], to: 'published' },
  cancel: { role: 'buyer', from: ['draft', 'published', 'assigned'], to: 'cancelled' },
  approve: { role: 'buyer', from: ['completed'], to: 'approved' },
  accept: { role: 'technician', from: ['published'], to: 'assigned' },
  start: { role: 'technician', from: ['assigned'], to: 'in_progress' },
  complete: { role: 'technician', from: ['in_progress'], to: 'completed' },
} as const satisfies Record<string, { role: Role; from: readonly Status[]; to: Status }>;

export type Action = keyof typeof ACTIONS;

const COLUMNS = 'w.id, w.buyer_id, w.technician_id, w.title, w.skill, w.pay_cents, w.lat, w.lng, w.starts_at, w.ends_at, w.status';

/** History and webhook are written in the same transaction as the change itself. */
async function record(db: PoolConnection, id: number, actor: number, from: Status | null, to: Status): Promise<void> {
  await run(db, 'INSERT INTO work_order_events (work_order_id, actor_id, from_status, to_status) VALUES (?, ?, ?, ?)', [id, actor, from, to]);
  await run(db, 'INSERT INTO outbox (event_type, payload) VALUES (?, ?)', [
    `work_order.${to}`,
    JSON.stringify({ work_order_id: id, from, to }),
  ]);
}

/** With an Idempotency-Key, a retried request returns the first work order instead of creating another. */
export async function createWorkOrder(user: CurrentUser, input: NewWorkOrder, key: string | undefined): Promise<{ order: WorkOrder; replayed: boolean }> {
  const hash = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  try {
    const id = await transaction(async (db) => {
      if (key) {
        // The primary key makes a parallel request with the same key wait here, then fail.
        await run(db, 'INSERT INTO idempotency_keys (user_id, idem_key, request_hash) VALUES (?, ?, ?)', [user.id, key, hash]);
      }
      const { insertId } = await run(db,
        'INSERT INTO work_orders (buyer_id, title, skill, pay_cents, lat, lng, starts_at, ends_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [user.id, input.title, input.skill, input.pay_cents, input.lat, input.lng, input.starts_at, input.ends_at]);
      if (key) {
        await run(db, 'UPDATE idempotency_keys SET work_order_id = ? WHERE user_id = ? AND idem_key = ?', [insertId, user.id, key]);
      }
      await record(db, insertId, user.id, null, 'draft');
      return insertId;
    });
    return { order: await getWorkOrder(user, id), replayed: false };
  } catch (error) {
    if (!key || (error as { code?: string }).code !== 'ER_DUP_ENTRY') throw error;
    const [saved] = await rows<{ request_hash: string; work_order_id: number }>(pool,
      'SELECT request_hash, work_order_id FROM idempotency_keys WHERE user_id = ? AND idem_key = ?', [user.id, key]);
    if (!saved || saved.request_hash !== hash) {
      throw new ApiError(422, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was used for a different request.');
    }
    return { order: await getWorkOrder(user, saved.work_order_id), replayed: true };
  }
}

/** Buyers see their own orders; technicians see orders assigned to them. */
export function listWorkOrders(user: CurrentUser): Promise<WorkOrder[]> {
  const owner = user.role === 'buyer' ? 'buyer_id' : 'technician_id';
  return rows<WorkOrder>(pool, `SELECT ${COLUMNS} FROM work_orders w WHERE w.${owner} = ? ORDER BY w.id DESC LIMIT 100`, [user.id]);
}

export async function getWorkOrder(user: CurrentUser, id: number): Promise<WorkOrder> {
  const [order] = await rows<WorkOrder>(pool, `SELECT ${COLUMNS} FROM work_orders w WHERE w.id = ?`, [id]);
  if (!order || !canSee(user, order)) throw notFound();
  return order;
}

export async function getHistory(user: CurrentUser, id: number) {
  await getWorkOrder(user, id);
  return rows(pool, 'SELECT from_status, to_status, actor_id, created_at FROM work_order_events WHERE work_order_id = ? ORDER BY id', [id]);
}

function canSee(user: CurrentUser, order: WorkOrder): boolean {
  return user.role === 'buyer'
    ? order.buyer_id === user.id
    : order.technician_id === user.id || order.status === 'published';
}

/** Open work that matches the technician's skills, nearest first. */
export async function findNearby(user: CurrentUser, radiusKm: number) {
  const [me] = await rows<{ lat: number; lng: number }>(pool, 'SELECT lat, lng FROM users WHERE id = ?', [user.id]);
  if (!me) throw new ApiError(401, 'UNAUTHENTICATED', 'Please sign in.');
  // The latitude range uses ix_search; the exact distance is only computed for those rows.
  const latRange = radiusKm / 111;
  return rows<WorkOrder & { distance_km: number }>(pool,
    `SELECT * FROM (
       SELECT ${COLUMNS}, ROUND(ST_Distance_Sphere(POINT(w.lng, w.lat), POINT(?, ?)) / 1000, 1) AS distance_km
         FROM work_orders w
         JOIN technician_skills s ON s.skill = w.skill AND s.user_id = ?
        WHERE w.status = 'published' AND w.starts_at > UTC_TIMESTAMP(3) AND w.lat BETWEEN ? AND ?
     ) nearby
     WHERE distance_km <= ? ORDER BY distance_km, id LIMIT 50`,
    [me.lng, me.lat, user.id, me.lat - latRange, me.lat + latRange, radiusKm]);
}

export async function applyAction(user: CurrentUser, id: number, action: Action): Promise<WorkOrder> {
  const rule = ACTIONS[action];
  await transaction(async (db) => {
    // Lock order is always technician, then work order, so two requests cannot deadlock.
    if (action === 'accept') {
      await rows(db, 'SELECT id FROM users WHERE id = ? FOR UPDATE', [user.id]);
    }
    const [order] = await rows<WorkOrder>(db, `SELECT ${COLUMNS} FROM work_orders w WHERE w.id = ? FOR UPDATE`, [id]);
    if (!order) throw notFound();

    if (action === 'accept') {
      if (order.status === 'draft') throw notFound();
      if (order.status !== 'published') throw conflict('ALREADY_TAKEN', 'This work order is no longer available.');
      await assertCanWork(db, user.id, order);
      await run(db, 'UPDATE work_orders SET technician_id = ? WHERE id = ?', [user.id, id]);
    } else {
      const owner = rule.role === 'buyer' ? order.buyer_id : order.technician_id;
      if (owner !== user.id) throw notFound();
      if (!(rule.from as readonly Status[]).includes(order.status)) {
        throw conflict('INVALID_STATUS', `Cannot ${action} a work order that is ${order.status}.`);
      }
    }
    await run(db, 'UPDATE work_orders SET status = ? WHERE id = ?', [rule.to, id]);
    await record(db, id, user.id, order.status, rule.to);
  });
  const [order] = await rows<WorkOrder>(pool, `SELECT ${COLUMNS} FROM work_orders w WHERE w.id = ?`, [id]);
  return order!;
}

async function assertCanWork(db: PoolConnection, technicianId: number, order: WorkOrder): Promise<void> {
  const [skill] = await rows(db, 'SELECT 1 FROM technician_skills WHERE user_id = ? AND skill = ?', [technicianId, order.skill]);
  if (!skill) throw new ApiError(403, 'SKILL_REQUIRED', `This work needs the skill "${order.skill}".`);

  // FOR UPDATE also makes this read see the latest committed jobs, not the transaction's old snapshot.
  const [clash] = await rows<{ id: number }>(db,
    `SELECT id FROM work_orders
      WHERE technician_id = ? AND status IN ('assigned', 'in_progress') AND starts_at < ? AND ends_at > ?
      LIMIT 1 FOR UPDATE`,
    [technicianId, order.ends_at, order.starts_at]);
  if (clash) throw conflict('SCHEDULE_CONFLICT', `You already have work order #${clash.id} at that time.`);
}
