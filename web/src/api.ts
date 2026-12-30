export type Status = 'draft' | 'published' | 'assigned' | 'in_progress' | 'completed' | 'approved' | 'cancelled';

export interface WorkOrder {
  id: number;
  title: string;
  skill: string;
  pay_cents: number;
  starts_at: string;
  status: Status;
  distance_km?: number;
}

export interface Session {
  token: string;
  user: { id: number; role: 'buyer' | 'technician'; name: string };
}

export async function api<T>(method: 'GET' | 'POST', path: string, token?: string, body?: unknown, idempotencyKey?: string): Promise<T> {
  const response = await fetch(`/api${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token && { authorization: `Bearer ${token}` }),
      ...(idempotencyKey && { 'idempotency-key': idempotencyKey }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message ?? 'Request failed.');
  return data as T;
}
