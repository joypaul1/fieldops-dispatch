import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { config } from './config.js';
import { ApiError } from './errors.js';

export type Role = 'buyer' | 'technician';
export interface CurrentUser { id: number; role: Role }

const derive = promisify(scrypt) as (password: string, salt: Buffer, length: number) => Promise<Buffer>;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${(await derive(password, salt, 32)).toString('hex')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [salt = '', hash = ''] = stored.split(':');
  const expected = Buffer.from(hash, 'hex');
  return expected.length === 32
    && timingSafeEqual(await derive(password, Buffer.from(salt, 'hex'), 32), expected);
}

export function createToken(user: CurrentUser): string {
  return jwt.sign({ role: user.role }, config.JWT_SECRET, { subject: String(user.id), expiresIn: '8h', algorithm: 'HS256' });
}

/** Requires a valid token and, when given, one role. Sets res.locals.user. */
export function requireUser(role?: Role) {
  return (req: Request, res: Response, next: NextFunction) => {
    const token = /^Bearer (\S+)$/.exec(req.get('authorization') ?? '')?.[1] ?? '';
    let user: CurrentUser;
    try {
      const claims = jwt.verify(token, config.JWT_SECRET, { algorithms: ['HS256'] }) as jwt.JwtPayload;
      user = { id: Number(claims.sub), role: claims.role };
    } catch {
      throw new ApiError(401, 'UNAUTHENTICATED', 'Please sign in.');
    }
    if (role && user.role !== role) {
      throw new ApiError(403, 'FORBIDDEN', `Only a ${role} can do this.`);
    }
    res.locals.user = user;
    next();
  };
}
