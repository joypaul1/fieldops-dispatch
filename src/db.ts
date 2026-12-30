import { readFile } from 'node:fs/promises';
import mysql, { type PoolConnection, type ResultSetHeader, type RowDataPacket } from 'mysql2/promise';
import { config } from './config.js';

export const pool = mysql.createPool({
  uri: config.DATABASE_URL,
  connectionLimit: 10,
  timezone: 'Z',
  decimalNumbers: true,
});
// All DATETIME values are UTC, including the database's own defaults.
pool.pool.on('connection', (connection) => connection.query("SET time_zone = '+00:00'"));

type Runner = Pick<PoolConnection, 'execute'>;
type Param = string | number | Date | null;

export async function rows<T>(db: Runner, sql: string, params: Param[] = []): Promise<T[]> {
  const [result] = await db.execute<RowDataPacket[]>(sql, params);
  return result as T[];
}

export async function run(db: Runner, sql: string, params: Param[] = []): Promise<ResultSetHeader> {
  const [result] = await db.execute<ResultSetHeader>(sql, params);
  return result;
}

export async function transaction<T>(work: (db: PoolConnection) => Promise<T>): Promise<T> {
  const db = await pool.getConnection();
  try {
    await db.beginTransaction();
    const result = await work(db);
    await db.commit();
    return result;
  } catch (error) {
    await db.rollback();
    throw error;
  } finally {
    db.release();
  }
}

export async function migrate(): Promise<void> {
  const sql = await readFile(new URL('./schema.sql', import.meta.url), 'utf8');
  for (const statement of sql.split(';').map((part) => part.trim()).filter(Boolean)) {
    await pool.query(statement);
  }
}
