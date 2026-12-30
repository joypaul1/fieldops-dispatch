import { z } from 'zod';

const schema = z.object({
  PORT: z.coerce.number().int().default(3000),
  DATABASE_URL: z.string().startsWith('mysql://'),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must have at least 32 characters'),
  WEBHOOK_URL: z.url().optional(),
  WEBHOOK_SECRET: z.string().min(16).optional(),
}).refine((env) => !env.WEBHOOK_URL || env.WEBHOOK_SECRET, 'WEBHOOK_URL needs WEBHOOK_SECRET');

/** Fails at start-up when a setting is missing, not on the first request. */
export const config = schema.parse(process.env);
