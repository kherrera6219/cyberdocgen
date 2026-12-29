/**
 * Local Database Maintenance Service (ARCH-06)
 * Encapsulates local PGlite backup, restore, and maintenance operations behind a service boundary.
 */
export {
  backupLocalDatabase,
  restoreLocalDatabase,
  runLocalDatabaseMaintenance,
} from '../db';
