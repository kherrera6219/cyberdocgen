/**
 * Enterprise Hardening: Migrations, Audit Immutability, Concurrency & Security Suite (TST-H5)
 *
 * Verifies against REAL PGlite instances and REAL production services:
 * 1. `server/migrations/postgres` and `server/migrations/pglite` run cleanly and idempotently.
 * 2. `audit_logs` immutability trigger blocks both UPDATE and DELETE.
 * 3. Concurrent `auditRepository.createAuditEntry()` preserves an unbroken HMAC chain (CRM-01).
 * 4. Concurrent `agentQueueService.dequeueMessages()` delivers zero duplicates (CRM-02).
 * 5. `windowsEventLogService` uses shell-free `execFile` with `-EncodedCommand` cleanly.
 * 6. `ldapAuthService` blocks RFC 4515 injection, empty password, metadata SSRF, and prod plaintext LDAP.
 * 7. `idempotencyMiddleware` replays cached response on identical retry and returns 409 on payload mismatch.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import path from 'path';
import express from 'express';
import request from 'supertest';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite/vector';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { eq, sql } from 'drizzle-orm';
import * as schema from '@shared/schema';

const { mockExecFile } = vi.hoisted(() => ({
  mockExecFile: vi.fn(
    (
      _file: string,
      _args: string[],
      _opts: unknown,
      cb?: (err: Error | null, stdout: string, stderr: string) => void
    ) => {
      if (typeof cb === 'function') {
        cb(null, '', '');
      }
      return {} as any;
    }
  ),
}));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    default: {
      ...actual,
      execFile: mockExecFile,
    },
    execFile: mockExecFile,
  };
});

import { db, getDbAsync } from '../../server/db';
import { createAuditRepository } from '../../server/repositories/auditRepository';
import { agentQueueService } from '../../server/services/agentQueueService';
import { WindowsEventLogService } from '../../server/services/windowsEventLogService';
import {
  ldapAuthService,
  escapeLdapFilterValue,
  validateLdapUrl,
} from '../../server/services/ldapAuthService';
import {
  idempotencyMiddleware,
  clearIdempotencyStore,
} from '../../server/middleware/idempotency';
import { globalErrorHandler } from '../../server/utils/errorHandling';

describe('Enterprise Hardening Migrations, Immutability, Concurrency & Controls (TST-H5)', () => {
  describe('1. Migration Idempotency & Audit Immutability Trigger (Postgres & PGlite)', () => {
    const postgresMigrationsFolder = path.resolve(process.cwd(), 'server/migrations/postgres');
    const pgliteMigrationsFolder = path.resolve(process.cwd(), 'server/migrations/pglite');

    it('runs server/migrations/postgres cleanly and idempotently on fresh PGlite', async () => {
      const client = new PGlite({ extensions: { vector } });
      try {
        const testDb = drizzle(client, { schema });

        // First run on blank DB
        await migrate(testDb, { migrationsFolder: postgresMigrationsFolder });
        // Second run must be completely idempotent
        await migrate(testDb, { migrationsFolder: postgresMigrationsFolder });

        // Verify key tables from 0000 + 0001 exist
        const tables = await client.query<{ tablename: string }>(
          `SELECT tablename FROM pg_tables WHERE schemaname = 'public'`
        );
        const tableNames = new Set(tables.rows.map((r) => r.tablename));
        expect(tableNames.has('organizations')).toBe(true);
        expect(tableNames.has('users')).toBe(true);
        expect(tableNames.has('audit_logs')).toBe(true);
        expect(tableNames.has('agent_message_inbox')).toBe(true);
        expect(tableNames.has('agent_tool_logs')).toBe(true);
        expect(tableNames.has('evidence_control_mappings')).toBe(true);
      } finally {
        await client.close();
      }
    });

    it('runs server/migrations/pglite cleanly and idempotently and enforces audit_logs immutability trigger', async () => {
      const client = new PGlite({ extensions: { vector } });
      try {
        await client.exec('CREATE EXTENSION IF NOT EXISTS vector;');
        const testDb = drizzle(client, { schema });

        await migrate(testDb, { migrationsFolder: pgliteMigrationsFolder });
        await migrate(testDb, { migrationsFolder: pgliteMigrationsFolder });

        const [org] = await testDb
          .insert(schema.organizations)
          .values({ name: 'Immutability Org', slug: `imm-org-${Date.now()}` })
          .returning();

        const auditRepo = createAuditRepository(testDb as any);
        const created = await auditRepo.createAuditEntry({
          organizationId: org.id,
          action: 'document_created',
          resourceType: 'document',
          resourceId: 'doc-imm-1',
          ipAddress: '127.0.0.1',
          riskLevel: 'low',
        });

        // UPDATE on audit_logs MUST be blocked by database trigger
        let updateErr: unknown;
        try {
          await testDb
            .update(schema.auditLogs)
            .set({ action: 'tampered_action' })
            .where(eq(schema.auditLogs.id, created.id));
        } catch (err) {
          updateErr = err;
        }
        expect(updateErr).toBeDefined();
        const updateErrText = String(
          (updateErr as any)?.cause?.message || (updateErr as any)?.message || updateErr
        );
        expect(updateErrText).toMatch(/immutable|cannot be modified|deleted/i);

        // DELETE on audit_logs MUST be blocked by database trigger
        let deleteErr: unknown;
        try {
          await testDb.delete(schema.auditLogs).where(eq(schema.auditLogs.id, created.id));
        } catch (err) {
          deleteErr = err;
        }
        expect(deleteErr).toBeDefined();
        const deleteErrText = String(
          (deleteErr as any)?.cause?.message || (deleteErr as any)?.message || deleteErr
        );
        expect(deleteErrText).toMatch(/immutable|cannot be modified|deleted/i);
      } finally {
        await client.close();
      }
    });
  });

  describe('2. Concurrent Audit Log HMAC Chain Integrity (CRM-01)', () => {
    it('preserves an unbroken HMAC chain under 12 concurrent createAuditEntry() writes', async () => {
      const client = new PGlite({ extensions: { vector } });
      try {
        await client.exec('CREATE EXTENSION IF NOT EXISTS vector;');
        const testDb = drizzle(client, { schema });
        await migrate(testDb, {
          migrationsFolder: path.resolve(process.cwd(), 'server/migrations/pglite'),
        });

        const [org] = await testDb
          .insert(schema.organizations)
          .values({ name: 'Concurrent Audit Org', slug: `conc-audit-${Date.now()}` })
          .returning();

        const auditRepo = createAuditRepository(testDb as any);

        const entries = await Promise.all(
          Array.from({ length: 12 }, (_, idx) =>
            auditRepo.createAuditEntry({
              organizationId: org.id,
              action: `concurrent_event_${idx}`,
              resourceType: 'document',
              resourceId: `doc-${idx}`,
              ipAddress: '10.0.0.1',
              riskLevel: 'low',
              newValues: { sequence: idx },
            })
          )
        );

        expect(entries).toHaveLength(12);
        // Every signature must be unique and non-empty
        const signatures = new Set(entries.map((e) => e.signature));
        expect(signatures.size).toBe(12);

        const verification = await auditRepo.verifyAuditChain(org.id);
        expect(verification.valid).toBe(true);
        expect(verification.count).toBe(12);
        expect(verification.failedId).toBeUndefined();
      } finally {
        await client.close();
      }
    });
  });

  describe('3. Concurrent Agent Queue Dequeue Zero-Duplicate Guarantee (CRM-02)', () => {
    beforeAll(async () => {
      await getDbAsync();
      await db.execute(sql`CREATE EXTENSION IF NOT EXISTS vector`);
      await migrate(db, {
        migrationsFolder: path.resolve(process.cwd(), 'server/migrations/pglite'),
      });
    });

    it('delivers each queued message to at most one concurrent consumer', async () => {
      const recipient = `worker-agent-${Date.now()}`;
      const totalMessages = 10;

      // Enqueue 10 messages for the same recipient agent
      const enqueued = [];
      for (let i = 0; i < totalMessages; i++) {
        enqueued.push(
          await agentQueueService.enqueueMessage(
            'orchestrator',
            recipient,
            'compliance.check',
            { index: i },
            i % 3
          )
        );
      }

      // 6 concurrent consumers compete to dequeue up to 3 messages each
      const consumerBatches = await Promise.all(
        Array.from({ length: 6 }, () => agentQueueService.dequeueMessages(recipient, 3))
      );

      const claimedIds = consumerBatches.flat().map((m) => m.id);
      const uniqueClaimedIds = new Set(claimedIds);

      // Zero duplicate deliveries across concurrent consumers
      expect(claimedIds.length).toBe(uniqueClaimedIds.size);
      expect(uniqueClaimedIds.size).toBe(totalMessages);

      // Clean up test messages
      await db.execute(
        sql`DELETE FROM agent_message_inbox WHERE recipient_agent = ${recipient}`
      );
    });
  });

  describe('4. Windows Event Log Command Injection Defense (SEC-C01)', () => {
    beforeEach(() => {
      mockExecFile.mockClear();
    });

    it('invokes execFile with -EncodedCommand (zero shell interpolation) and validates inputs', async () => {
      const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });

      try {
        const svc = new WindowsEventLogService();
        // Force registered state so write executes via execFile
        (svc as any).isSourceRegistered = true;
        mockExecFile.mockClear();

        const maliciousPayload = `User login failed; $(calc.exe) | & whoami ' " \`$env:SECRET\``;
        const ok = await svc.logEvent(1001, 'Warning', maliciousPayload, {
          actor: 'attacker',
        });

        expect(ok).toBe(true);
        expect(mockExecFile).toHaveBeenCalledTimes(1);
        const [binary, args] = mockExecFile.mock.calls[0];
        expect(binary).toBe('powershell.exe');
        expect(args[0]).toBe('-NoProfile');
        expect(args[1]).toBe('-NonInteractive');
        expect(args[2]).toBe('-EncodedCommand');
        // Decoded PowerShell script must never interpolate raw shell metacharacters directly
        const decodedScript = Buffer.from(args[3], 'base64').toString('utf16le');
        expect(decodedScript).not.toContain('$(calc.exe)');
        expect(decodedScript).toContain('FromBase64String');
      } finally {
        if (originalPlatform) {
          Object.defineProperty(process, 'platform', originalPlatform);
        }
      }
    });
  });

  describe('5. LDAP Injection, Empty Password & SSRF Defense (SEC-C04)', () => {
    it('escapes RFC 4515 special characters (\\, *, (, ), NUL)', () => {
      expect(escapeLdapFilterValue('admin)(|(uid=*))')).toBe(
        'admin\\29\\28|\\28uid=\\2a\\29\\29'
      );
      expect(escapeLdapFilterValue('corp\\alice\0')).toBe('corp\\5calice\\00');
    });

    it('rejects empty or whitespace-only password and username before bind', async () => {
      const emptyPwd = await ldapAuthService.authenticate('alice', '');
      expect(emptyPwd.success).toBe(false);
      expect(emptyPwd.message).toMatch(/invalid username or password/i);

      const spacePwd = await ldapAuthService.authenticate('alice', '    ');
      expect(spacePwd.success).toBe(false);

      const emptyUser = await ldapAuthService.authenticate('   ', 'Secret123!');
      expect(emptyUser.success).toBe(false);
    });

    it('blocks cloud metadata SSRF URLs and plaintext ldap:// without StartTLS in production', () => {
      expect(() => validateLdapUrl('ldaps://169.254.169.254:636', true)).toThrow();
      expect(() => validateLdapUrl('ldaps://metadata.google.internal:636', true)).toThrow();
      expect(() => validateLdapUrl('http://ad.corp.local:389', true)).toThrow();

      const originalEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      try {
        expect(() => validateLdapUrl('ldap://ad.corp.internal:389', false)).toThrow(
          /plaintext ldap|starttls/i
        );
        expect(() => validateLdapUrl('ldaps://ad.corp.internal:636', false)).not.toThrow();
        expect(() => validateLdapUrl('ldap://ad.corp.internal:389', true)).not.toThrow();
      } finally {
        process.env.NODE_ENV = originalEnv;
      }
    });
  });

  describe('6. Idempotency Middleware Replay & Conflict Detection (API-05)', () => {
    beforeEach(() => {
      clearIdempotencyStore();
    });

    it('returns cached response with Idempotency-Replayed header on retry and 409 on payload mismatch', async () => {
      const app = express();
      app.use(express.json());
      app.use((req: any, _res, next) => {
        req.organizationId = 'org-idem-1';
        req.user = { id: 'user-idem-1' };
        next();
      });

      let handlerCalls = 0;
      app.post('/api/items', idempotencyMiddleware(), (req, res) => {
        handlerCalls += 1;
        res.status(201).json({
          success: true,
          data: { id: `item-${handlerCalls}`, title: req.body.title },
        });
      });
      app.use(globalErrorHandler);

      // 1. Initial request executes handler once
      const first = await request(app)
        .post('/api/items')
        .set('Idempotency-Key', 'idem-key-001')
        .send({ title: 'SOC 2 Policy' });
      expect(first.status).toBe(201);
      expect(first.body.data.id).toBe('item-1');
      expect(first.headers['idempotency-replayed']).toBeUndefined();
      expect(handlerCalls).toBe(1);

      // 2. Identical replay returns cached response without re-running handler
      const replay = await request(app)
        .post('/api/items')
        .set('Idempotency-Key', 'idem-key-001')
        .send({ title: 'SOC 2 Policy' });
      expect(replay.status).toBe(201);
      expect(replay.headers['idempotency-replayed']).toBe('true');
      expect(replay.body).toEqual(first.body);
      expect(handlerCalls).toBe(1);

      // 3. Same key with different payload returns 409 Conflict
      const conflict = await request(app)
        .post('/api/items')
        .set('Idempotency-Key', 'idem-key-001')
        .send({ title: 'Different Payload' });
      expect(conflict.status).toBe(409);
      expect(conflict.body.success).toBe(false);
      expect(conflict.body.error.code).toBe('CONFLICT');
      expect(handlerCalls).toBe(1);
    });
  });
});
