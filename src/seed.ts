import { randomBytes } from 'node:crypto';
import { migrate, pool, rows } from './db.js';
import { register } from './users.js';
import { applyAction, createWorkOrder } from './workOrders.js';

// Demo data for local use. The password is random unless DEMO_PASSWORD is set.
await migrate();
const [existing] = await rows(pool, "SELECT id FROM users WHERE email = 'buyer@example.com'");
if (existing) {
  console.log('Demo data already exists.');
} else {
  const password = process.env.DEMO_PASSWORD ?? randomBytes(9).toString('base64url');
  const buyer = await register({ role: 'buyer', name: 'Demo Buyer', email: 'buyer@example.com', password });
  await register({ role: 'technician', name: 'Tech Dhaka', email: 'tech1@example.com', password, lat: 23.8103, lng: 90.4125, skills: ['networking', 'pos'] });
  await register({ role: 'technician', name: 'Tech Uttara', email: 'tech2@example.com', password, lat: 23.8759, lng: 90.3795, skills: ['networking', 'cctv'] });

  const jobs = [
    ['Replace a failed network switch', 'networking', 4500, 23.7806, 90.4070],
    ['Install two POS terminals', 'pos', 6000, 23.7465, 90.3760],
    ['Repair a CCTV camera', 'cctv', 3500, 23.8690, 90.3990],
  ] as const;
  for (const [index, [title, skill, pay_cents, lat, lng]] of jobs.entries()) {
    const starts_at = new Date(Date.now() + (index + 1) * 86_400_000);
    const ends_at = new Date(starts_at.getTime() + 2 * 3_600_000);
    const user = { id: buyer.id, role: 'buyer' as const };
    const { order } = await createWorkOrder(user, { title, skill, pay_cents, lat, lng, starts_at, ends_at }, undefined);
    await applyAction(user, order.id, 'publish');
  }
  console.log(`Demo accounts: buyer@example.com, tech1@example.com, tech2@example.com\nPassword: ${password}`);
}
await pool.end();
