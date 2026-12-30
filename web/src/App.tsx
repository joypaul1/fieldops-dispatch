import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { api, type Session, type Status, type WorkOrder } from './api.js';

// The server decides what is allowed; this only chooses which buttons to show.
const BUTTONS = {
  buyer: { draft: ['publish', 'cancel'], published: ['cancel'], assigned: ['cancel'], completed: ['approve'] },
  technician: { published: ['accept'], assigned: ['start'], in_progress: ['complete'] },
} as const satisfies Record<string, Partial<Record<Status, readonly string[]>>>;

export function App() {
  const [session, setSession] = useState<Session>();
  return (
    <main>
      <header>
        <h1>FieldOps Dispatch</h1>
        {session && <p>{session.user.name} ({session.user.role}) <button onClick={() => setSession(undefined)}>Sign out</button></p>}
      </header>
      {session ? <Board session={session} /> : <Login onLogin={setSession} />}
    </main>
  );
}

function Login({ onLogin }: { onLogin: (session: Session) => void }) {
  const [error, setError] = useState('');
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      onLogin(await api<Session>('POST', '/auth/login', undefined, Object.fromEntries(form)));
    } catch (cause) {
      setError((cause as Error).message);
    }
  }
  return (
    <form className="card" onSubmit={submit}>
      <label>Email <input name="email" type="email" autoComplete="username" required /></label>
      <label>Password <input name="password" type="password" autoComplete="current-password" required /></label>
      <button>Sign in</button>
      {error && <p role="alert">{error}</p>}
    </form>
  );
}

function Board({ session: { token, user } }: { session: Session }) {
  const [mine, setMine] = useState<WorkOrder[]>([]);
  const [nearby, setNearby] = useState<WorkOrder[]>([]);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    const [own, open] = await Promise.all([
      api<WorkOrder[]>('GET', '/work-orders', token),
      user.role === 'technician' ? api<WorkOrder[]>('GET', '/work-orders/nearby?radius_km=50', token) : [],
    ]);
    setMine(own);
    setNearby(open);
  }, [token, user.role]);

  useEffect(() => { load().catch((cause) => setError(cause.message)); }, [load]);

  async function act(id: number, action: string) {
    setError('');
    try {
      await api('POST', `/work-orders/${id}/${action}`, token);
    } catch (cause) {
      setError((cause as Error).message); // for example: another technician was faster
    }
    await load().catch((cause) => setError(cause.message));
  }

  const table = (orders: WorkOrder[]) => <Orders orders={orders} role={user.role} onAction={act} />;
  return (
    <>
      {error && <p role="alert">{error}</p>}
      {user.role === 'buyer' && <NewOrder token={token} onCreated={load} />}
      {user.role === 'technician' && <section><h2>Open work within 50 km</h2>{table(nearby)}</section>}
      <section><h2>My work orders</h2>{table(mine)}</section>
    </>
  );
}

function Orders({ orders, role, onAction }: { orders: WorkOrder[]; role: 'buyer' | 'technician'; onAction: (id: number, action: string) => void }) {
  if (orders.length === 0) return <p>Nothing here yet.</p>;
  const buttons: Partial<Record<Status, readonly string[]>> = BUTTONS[role];
  return (
    <table>
      <thead><tr><th>Job</th><th>Skill</th><th>Starts</th><th>Pay</th><th>Status</th><th></th></tr></thead>
      <tbody>
        {orders.map((order) => (
          <tr key={order.id}>
            <td>#{order.id} {order.title}{order.distance_km !== undefined && <small> {order.distance_km} km</small>}</td>
            <td>{order.skill}</td>
            <td>{new Date(order.starts_at).toLocaleString()}</td>
            <td>${(order.pay_cents / 100).toFixed(2)}</td>
            <td><span className={`status ${order.status}`}>{order.status.replace('_', ' ')}</span></td>
            <td>{buttons[order.status]?.map((action) => <button key={action} onClick={() => onAction(order.id, action)}>{action}</button>)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function NewOrder({ token, onCreated }: { token: string; onCreated: () => Promise<void> }) {
  const [error, setError] = useState('');
  // Kept until the order is saved, so pressing the button again after a lost response is safe.
  const key = useRef(crypto.randomUUID());
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const element = event.currentTarget;
    const form = new FormData(element);
    const start = new Date(String(form.get('starts_at')));
    try {
      await api('POST', '/work-orders', token, {
        title: form.get('title'),
        skill: form.get('skill'),
        pay_cents: Math.round(Number(form.get('pay')) * 100),
        lat: 23.7806,
        lng: 90.407,
        starts_at: start.toISOString(),
        ends_at: new Date(start.getTime() + Number(form.get('hours')) * 3_600_000).toISOString(),
      }, key.current);
      key.current = crypto.randomUUID();
      element.reset();
      setError('');
      await onCreated();
    } catch (cause) {
      setError((cause as Error).message);
    }
  }
  return (
    <form className="card row" onSubmit={submit} onChange={() => { key.current = crypto.randomUUID(); }}>
      <label>Title <input name="title" minLength={5} maxLength={150} required /></label>
      <label>Skill <select name="skill"><option>networking</option><option>pos</option><option>cctv</option></select></label>
      <label>Pay ($) <input name="pay" type="number" min="1" step="0.01" required /></label>
      <label>Starts <input name="starts_at" type="datetime-local" required /></label>
      <label>Hours <input name="hours" type="number" min="1" max="12" defaultValue="2" required /></label>
      <button>Create draft</button>
      {error && <p role="alert">{error}</p>}
    </form>
  );
}
