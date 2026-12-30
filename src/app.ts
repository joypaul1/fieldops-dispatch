import { fileURLToPath } from 'node:url';
import express, { type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { requireUser, type CurrentUser } from './auth.js';
import { pool } from './db.js';
import { ApiError } from './errors.js';
import { login, register } from './users.js';
import { ACTIONS, applyAction, createWorkOrder, findNearby, getHistory, getWorkOrder, listWorkOrders, type Action } from './workOrders.js';

const lat = z.number().min(-90).max(90);
const lng = z.number().min(-180).max(180);
const skill = z.string().trim().toLowerCase().min(2).max(40);
const account = {
  name: z.string().trim().min(2).max(100),
  email: z.email().max(190).toLowerCase(),
  password: z.string().min(10).max(200),
};
const registerBody = z.discriminatedUnion('role', [
  z.object({ role: z.literal('buyer'), ...account }),
  z.object({ role: z.literal('technician'), ...account, lat, lng, skills: z.array(skill).min(1).max(20) }),
]);
const loginBody = z.object({ email: z.string().toLowerCase(), password: z.string() });
const workOrderBody = z.object({
  title: z.string().trim().min(5).max(150),
  skill,
  pay_cents: z.number().int().positive().max(100_000_000),
  lat,
  lng,
  starts_at: z.coerce.date(),
  ends_at: z.coerce.date(),
}).refine((order) => order.ends_at > order.starts_at, { path: ['ends_at'], error: 'ends_at must be after starts_at' });
const idParam = z.coerce.number().int().positive();
const radius = z.coerce.number().positive().max(500).default(50);
const idempotencyKey = z.string().min(8).max(100).optional();
const actionName = z.enum(Object.keys(ACTIONS) as [Action, ...Action[]]);

const currentUser = (res: Response) => res.locals.user as CurrentUser;

export const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '50kb' }));

app.get('/health', async (_req, res) => {
  await pool.query('SELECT 1');
  res.json({ status: 'ok' });
});

app.post('/api/auth/register', async (req, res) => {
  res.status(201).json(await register(registerBody.parse(req.body)));
});
app.post('/api/auth/login', async (req, res) => {
  const { email, password } = loginBody.parse(req.body);
  res.json(await login(email, password));
});

app.post('/api/work-orders', requireUser('buyer'), async (req, res) => {
  const { order, replayed } = await createWorkOrder(currentUser(res), workOrderBody.parse(req.body), idempotencyKey.parse(req.get('idempotency-key')));
  res.status(replayed ? 200 : 201).json(order);
});
app.get('/api/work-orders', requireUser(), async (_req, res) => {
  res.json(await listWorkOrders(currentUser(res)));
});
app.get('/api/work-orders/nearby', requireUser('technician'), async (req, res) => {
  res.json(await findNearby(currentUser(res), radius.parse(req.query.radius_km)));
});
app.get('/api/work-orders/:id', requireUser(), async (req, res) => {
  const user = currentUser(res);
  const id = idParam.parse(req.params.id);
  res.json({ ...(await getWorkOrder(user, id)), history: await getHistory(user, id) });
});
app.post('/api/work-orders/:id/:action', requireUser(), async (req, res) => {
  const user = currentUser(res);
  const action = actionName.parse(req.params.action);
  if (ACTIONS[action].role !== user.role) {
    throw new ApiError(403, 'FORBIDDEN', `Only a ${ACTIONS[action].role} can ${action} a work order.`);
  }
  res.json(await applyAction(user, idParam.parse(req.params.id), action));
});

app.use('/api', () => {
  throw new ApiError(404, 'NOT_FOUND', 'Unknown API route.');
});
app.use(express.static(fileURLToPath(new URL('../dist', import.meta.url))));

app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (error instanceof ApiError) {
    res.status(error.status).json({ error: { code: error.code, message: error.message } });
  } else if (error instanceof z.ZodError) {
    res.status(400).json({ error: { code: 'INVALID_INPUT', message: 'Check the request.', fields: z.flattenError(error).fieldErrors } });
  } else if ((error as { type?: string }).type === 'entity.parse.failed') {
    res.status(400).json({ error: { code: 'INVALID_JSON', message: 'The body is not valid JSON.' } });
  } else {
    console.error(error);
    res.status(500).json({ error: { code: 'INTERNAL', message: 'Something went wrong.' } });
  }
});
