import { createToken, hashPassword, verifyPassword, type Role } from './auth.js';
import { pool, rows, run, transaction } from './db.js';
import { ApiError, conflict } from './errors.js';

export interface NewUser {
  role: Role;
  name: string;
  email: string;
  password: string;
  lat?: number | undefined;
  lng?: number | undefined;
  skills?: string[] | undefined;
}

export async function register(input: NewUser): Promise<{ id: number; token: string }> {
  const passwordHash = await hashPassword(input.password);
  try {
    const id = await transaction(async (db) => {
      const { insertId } = await run(db, 'INSERT INTO users (role, name, email, password_hash, lat, lng) VALUES (?, ?, ?, ?, ?, ?)',
        [input.role, input.name, input.email, passwordHash, input.lat ?? null, input.lng ?? null]);
      for (const skill of new Set(input.skills)) {
        await run(db, 'INSERT INTO technician_skills (user_id, skill) VALUES (?, ?)', [insertId, skill]);
      }
      return insertId;
    });
    return { id, token: createToken({ id, role: input.role }) };
  } catch (error) {
    if ((error as { code?: string }).code === 'ER_DUP_ENTRY') throw conflict('EMAIL_TAKEN', 'This email is already registered.');
    throw error;
  }
}

export async function login(email: string, password: string) {
  const [user] = await rows<{ id: number; role: Role; name: string; password_hash: string }>(pool,
    'SELECT id, role, name, password_hash FROM users WHERE email = ?', [email]);
  if (!user || !(await verifyPassword(password, user.password_hash))) {
    throw new ApiError(401, 'INVALID_LOGIN', 'Email or password is incorrect.');
  }
  return { token: createToken(user), user: { id: user.id, role: user.role, name: user.name } };
}
