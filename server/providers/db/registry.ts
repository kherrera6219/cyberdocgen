/**
 * Shared Database Runtime Handle Registry
 *
 * Decouples `server/db.ts` from `server/providers/db/{postgres,pglite}.ts`
 * so neither module imports the other circularly while both share a single
 * active `pg.Pool` (cloud mode) or `PGlite` instance (local mode).
 */

import type { PGlite } from '@electric-sql/pglite';
import type { Pool } from 'pg';
import path from 'path';

interface ActivePgliteEntry {
  instance: PGlite;
  dataDir: string;
}

interface ActivePostgresEntry {
  pool: Pool;
  connectionString: string;
}

let activePglite: ActivePgliteEntry | null = null;
let activePostgres: ActivePostgresEntry | null = null;

export function registerActivePglite(instance: PGlite, dataDir: string): void {
  activePglite = {
    instance,
    dataDir: path.resolve(dataDir),
  };
}

export function getActivePglite(expectedDataDir?: string): ActivePgliteEntry | null {
  if (!activePglite) {
    return null;
  }
  if ((activePglite.instance as unknown as { closed?: boolean }).closed) {
    activePglite = null;
    return null;
  }
  if (expectedDataDir && path.resolve(expectedDataDir) !== activePglite.dataDir) {
    return null;
  }
  return activePglite;
}

export function clearActivePglite(instance?: PGlite | null): void {
  if (!instance || activePglite?.instance === instance) {
    activePglite = null;
  }
}

export function registerActivePostgresPool(pool: Pool, connectionString: string): void {
  activePostgres = { pool, connectionString };
}

export function getActivePostgresPool(expectedConnectionString?: string): ActivePostgresEntry | null {
  if (!activePostgres) {
    return null;
  }
  if ((activePostgres.pool as unknown as { ended?: boolean }).ended) {
    activePostgres = null;
    return null;
  }
  if (expectedConnectionString && activePostgres.connectionString !== expectedConnectionString) {
    return null;
  }
  return activePostgres;
}

export function clearActivePostgresPool(pool?: Pool | null): void {
  if (!pool || activePostgres?.pool === pool) {
    activePostgres = null;
  }
}
