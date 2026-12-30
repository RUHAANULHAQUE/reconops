import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool, type PoolConfig } from 'pg';
import * as schema from './schema.ts';

declare global {
  var _postgresPool: Pool | undefined;
}

export const createPool = () => {
  if (!global._postgresPool) {
    const portEnv = process.env['SQL_PORT'];
    const sslEnv = (process.env['SQL_SSL'] ?? '').toLowerCase();
    const rawMax = Number(process.env['SQL_POOL_MAX']);
    const poolMax = Number.isInteger(rawMax) && rawMax >= 1 && rawMax <= 100 ? rawMax : 15;
    const config: PoolConfig = {
      host: process.env['SQL_HOST'],
      user: process.env['SQL_USER'],
      password: process.env['SQL_PASSWORD'],
      database: process.env['SQL_DB_NAME'],
      max: poolMax,
      connectionTimeoutMillis: 15000,
    };

    const parsedPort = portEnv ? Number(portEnv.trim()) : NaN;
    if (Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535) {
      config.port = parsedPort;
    }
    if (sslEnv === 'true' || sslEnv === '1' || sslEnv === 'require') {
      config.ssl = {
        rejectUnauthorized: process.env['SQL_SSL_REJECT_UNAUTHORIZED'] !== 'false',
      };
    }

    global._postgresPool = new Pool(config);

    global._postgresPool.on('error', (err) => {
      console.error('Unexpected error on idle SQL pool client:', err);
    });
  }
  return global._postgresPool;
};

export const pool = createPool();
export const db = drizzle(pool, { schema });
