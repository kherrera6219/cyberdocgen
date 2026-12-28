-- 0001_enterprise_hardening.sql
-- Additive, idempotent enterprise schema hardening & full 76-table parity migration.
-- Shared identically between server/migrations/postgres and server/migrations/pglite.

DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS vector;
EXCEPTION
  WHEN insufficient_privilege THEN NULL;
  WHEN undefined_file THEN NULL;
END $$;
--> statement-breakpoint

-- ============================================================================
-- 1. Synchronize 13 tables present in PGlite 0000 but missing in Postgres 0000
-- ============================================================================

CREATE TABLE IF NOT EXISTS "agent_memory" (
  "id" text PRIMARY KEY NOT NULL,
  "organization_id" text,
  "memory_type" text NOT NULL,
  "content" text NOT NULL,
  "embedding_model" text,
  "embedding_version" text,
  "embedding" vector(1536),
  "impact_score" text,
  "created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "agent_message_inbox" (
  "id" varchar PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "organization_id" varchar,
  "sender_agent" varchar NOT NULL,
  "recipient_agent" varchar NOT NULL,
  "topic" varchar NOT NULL,
  "payload" jsonb NOT NULL,
  "priority" integer DEFAULT 0,
  "status" varchar DEFAULT 'queued',
  "attempts" integer DEFAULT 0,
  "queued_at" timestamp DEFAULT now() NOT NULL,
  "processed_at" timestamp
);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "agent_state_store" (
  "id" varchar PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "agent_id" varchar NOT NULL,
  "agent_name" varchar NOT NULL,
  "trajectory" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "variables" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "status" varchar DEFAULT 'running' NOT NULL,
  "organization_id" varchar NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "agent_tool_logs" (
  "id" varchar PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "organization_id" varchar NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "agent_id" varchar NOT NULL,
  "agent_name" varchar NOT NULL,
  "tool_name" varchar NOT NULL,
  "inputs" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "outputs" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "status" varchar DEFAULT 'success' NOT NULL,
  "duration_ms" integer DEFAULT 0 NOT NULL,
  "ip_address" varchar,
  "hmac_seal" varchar NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "control_embeddings" (
  "id" text PRIMARY KEY NOT NULL,
  "control_id" text NOT NULL,
  "framework" text NOT NULL,
  "title" text NOT NULL,
  "description" text,
  "embedding_model" text,
  "embedding_version" text,
  "embedding" vector(1536),
  "created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "document_embeddings" (
  "id" text PRIMARY KEY NOT NULL,
  "document_id" text,
  "evidence_id" text,
  "organization_id" text,
  "content" text NOT NULL,
  "framework" text,
  "chunk_index" integer DEFAULT 0 NOT NULL,
  "embedding_model" text,
  "embedding_version" text,
  "embedding" vector(1536),
  "created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "enterprise_idp_configs" (
  "id" varchar PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "organization_id" varchar NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "provider_type" varchar NOT NULL,
  "domain" varchar NOT NULL,
  "client_id_encrypted" text NOT NULL,
  "client_secret_encrypted" text NOT NULL,
  "sync_settings" jsonb DEFAULT '{}'::jsonb,
  "is_active" boolean DEFAULT true,
  "last_sync_at" timestamp,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "enterprise_idp_configs_organization_id_provider_type_unique" UNIQUE("organization_id","provider_type")
);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "evidence_control_mappings" (
  "id" varchar PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "evidence_id" varchar NOT NULL REFERENCES "cloud_files"("id") ON DELETE CASCADE,
  "framework" varchar NOT NULL,
  "control_id" varchar NOT NULL,
  "organization_id" varchar NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "mapped_by" varchar REFERENCES "users"("id") ON DELETE SET NULL,
  "mapping_source" varchar DEFAULT 'manual' NOT NULL,
  "confidence_score" numeric(5, 2),
  "status" varchar DEFAULT 'active' NOT NULL,
  "notes" text,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "evidence_control_mappings_evidence_id_framework_control_id_unique" UNIQUE("evidence_id","framework","control_id")
);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "policy_acknowledgments" (
  "id" varchar PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "organization_id" varchar,
  "user_id" varchar NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "document_id" varchar NOT NULL REFERENCES "documents"("id") ON DELETE CASCADE,
  "signed_at" timestamp DEFAULT now() NOT NULL,
  "signature_envelope" jsonb NOT NULL
);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "questionnaire_solvers" (
  "id" varchar PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "organization_id" varchar NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "file_name" varchar NOT NULL,
  "status" varchar DEFAULT 'pending' NOT NULL,
  "total_questions_count" integer DEFAULT 0 NOT NULL,
  "completed_questions_count" integer DEFAULT 0 NOT NULL,
  "average_confidence_score" numeric(5, 2) DEFAULT '0.00',
  "questions_data" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "file_path" varchar,
  "created_by" varchar REFERENCES "users"("id") ON DELETE SET NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "risks" (
  "id" varchar PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "organization_id" varchar NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "title" varchar NOT NULL,
  "description" text,
  "category" varchar NOT NULL,
  "status" varchar DEFAULT 'identified' NOT NULL,
  "inherent_likelihood" integer NOT NULL,
  "inherent_impact" integer NOT NULL,
  "inherent_score" integer NOT NULL,
  "residual_likelihood" integer NOT NULL,
  "residual_impact" integer NOT NULL,
  "residual_score" integer NOT NULL,
  "mitigating_controls" jsonb DEFAULT '[]'::jsonb,
  "treatment_plan" text,
  "created_by" varchar REFERENCES "users"("id") ON DELETE SET NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "vendors" (
  "id" varchar PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "organization_id" varchar NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "name" varchar NOT NULL,
  "service_description" text,
  "data_classification" varchar DEFAULT 'public' NOT NULL,
  "security_status" varchar DEFAULT 'pending' NOT NULL,
  "last_assessment_date" timestamp,
  "soc2_status" varchar DEFAULT 'not_provided' NOT NULL,
  "iso27001_status" varchar DEFAULT 'not_provided' NOT NULL,
  "created_by" varchar REFERENCES "users"("id") ON DELETE SET NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "vendor_questionnaires" (
  "id" varchar PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "vendor_id" varchar NOT NULL REFERENCES "vendors"("id") ON DELETE CASCADE,
  "organization_id" varchar NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "status" varchar DEFAULT 'draft' NOT NULL,
  "score" integer,
  "questions_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "sent_at" timestamp,
  "received_at" timestamp,
  "reviewed_at" timestamp,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint

-- ============================================================================
-- 2. Add 5 previously unmigrated operational & key-rotation tables (76 total)
-- ============================================================================

CREATE TABLE IF NOT EXISTS "schema_migrations" (
  "version" integer PRIMARY KEY NOT NULL,
  "applied_at" timestamp DEFAULT now() NOT NULL,
  "description" text NOT NULL
);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "database_snapshots" (
  "id" text PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "snapshot_type" text NOT NULL,
  "file_path" text,
  "size_bytes" bigint,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "retention_until" timestamp,
  "description" text
);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "project_settings" (
  "project_id" text PRIMARY KEY NOT NULL,
  "frameworks" text[] DEFAULT ARRAY[]::text[] NOT NULL,
  "backup_schedule" text DEFAULT 'daily',
  "encryption_enabled" boolean DEFAULT false,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "usage_metrics" (
  "id" text PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "event_type" text NOT NULL,
  "event_data" text,
  "timestamp" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "key_rotation_history" (
  "id" varchar PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "key_name" varchar NOT NULL,
  "key_type" varchar NOT NULL,
  "previous_key_id" varchar,
  "new_key_id" varchar NOT NULL,
  "rotation_reason" varchar NOT NULL,
  "rotated_by" varchar REFERENCES "users"("id") ON DELETE SET NULL,
  "key_metadata" jsonb,
  "status" varchar DEFAULT 'pending' NOT NULL,
  "rotated_at" timestamp DEFAULT now() NOT NULL,
  "activated_at" timestamp,
  "revoked_at" timestamp
);
--> statement-breakpoint

-- ============================================================================
-- 3. Additive columns (Multi-tenant keys, soft-delete, extractedText, Entra, vector metadata)
-- ============================================================================

ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "entra_tenant_id" varchar;
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "deleted_at" timestamp;
--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN IF NOT EXISTS "organization_id" varchar;
--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN IF NOT EXISTS "deleted_at" timestamp;
--> statement-breakpoint
ALTER TABLE "generation_jobs" ADD COLUMN IF NOT EXISTS "organization_id" varchar;
--> statement-breakpoint
ALTER TABLE "document_versions" ADD COLUMN IF NOT EXISTS "organization_id" varchar;
--> statement-breakpoint
ALTER TABLE "document_approvals" ADD COLUMN IF NOT EXISTS "organization_id" varchar;
--> statement-breakpoint
ALTER TABLE "policy_acknowledgments" ADD COLUMN IF NOT EXISTS "organization_id" varchar;
--> statement-breakpoint
ALTER TABLE "agent_message_inbox" ADD COLUMN IF NOT EXISTS "organization_id" varchar;
--> statement-breakpoint
ALTER TABLE "cloud_files" ADD COLUMN IF NOT EXISTS "extracted_text" text;
--> statement-breakpoint
ALTER TABLE "document_embeddings" ADD COLUMN IF NOT EXISTS "embedding_model" text;
--> statement-breakpoint
ALTER TABLE "document_embeddings" ADD COLUMN IF NOT EXISTS "embedding_version" text;
--> statement-breakpoint
ALTER TABLE "control_embeddings" ADD COLUMN IF NOT EXISTS "embedding_model" text;
--> statement-breakpoint
ALTER TABLE "control_embeddings" ADD COLUMN IF NOT EXISTS "embedding_version" text;
--> statement-breakpoint
ALTER TABLE "agent_memory" ADD COLUMN IF NOT EXISTS "embedding_model" text;
--> statement-breakpoint
ALTER TABLE "agent_memory" ADD COLUMN IF NOT EXISTS "embedding_version" text;
--> statement-breakpoint

-- Backfill organization_id for any pre-existing rows
UPDATE "documents" d
SET "organization_id" = cp."organization_id"
FROM "company_profiles" cp
WHERE d."company_profile_id" = cp."id" AND d."organization_id" IS NULL;
--> statement-breakpoint

UPDATE "generation_jobs" gj
SET "organization_id" = cp."organization_id"
FROM "company_profiles" cp
WHERE gj."company_profile_id" = cp."id" AND gj."organization_id" IS NULL;
--> statement-breakpoint

UPDATE "document_versions" dv
SET "organization_id" = d."organization_id"
FROM "documents" d
WHERE dv."document_id" = d."id" AND dv."organization_id" IS NULL;
--> statement-breakpoint

UPDATE "document_approvals" da
SET "organization_id" = d."organization_id"
FROM "documents" d
WHERE da."document_id" = d."id" AND da."organization_id" IS NULL;
--> statement-breakpoint

UPDATE "policy_acknowledgments" pa
SET "organization_id" = d."organization_id"
FROM "documents" d
WHERE pa."document_id" = d."id" AND pa."organization_id" IS NULL;
--> statement-breakpoint

-- ============================================================================
-- 4. Upgrade byte-size columns from 32-bit integer to 64-bit bigint (DM-M2)
-- ============================================================================

ALTER TABLE "documents" ALTER COLUMN "file_size" TYPE bigint;
--> statement-breakpoint
ALTER TABLE "cloud_files" ALTER COLUMN "file_size" TYPE bigint;
--> statement-breakpoint
ALTER TABLE "document_versions" ALTER COLUMN "file_size" TYPE bigint;
--> statement-breakpoint
ALTER TABLE "repository_snapshots" ALTER COLUMN "repository_size" TYPE bigint;
--> statement-breakpoint
ALTER TABLE "repository_files" ALTER COLUMN "file_size" TYPE bigint;
--> statement-breakpoint
ALTER TABLE "database_snapshots" ALTER COLUMN "size_bytes" TYPE bigint;
--> statement-breakpoint

-- ============================================================================
-- 5. Foreign key constraints (idempotent, DM-H3)
-- ============================================================================

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_documents_organization_id') THEN
    ALTER TABLE "documents" ADD CONSTRAINT "fk_documents_organization_id" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_generation_jobs_organization_id') THEN
    ALTER TABLE "generation_jobs" ADD CONSTRAINT "fk_generation_jobs_organization_id" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_document_versions_organization_id') THEN
    ALTER TABLE "document_versions" ADD CONSTRAINT "fk_document_versions_organization_id" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_document_approvals_organization_id') THEN
    ALTER TABLE "document_approvals" ADD CONSTRAINT "fk_document_approvals_organization_id" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_policy_ack_organization_id') THEN
    ALTER TABLE "policy_acknowledgments" ADD CONSTRAINT "fk_policy_ack_organization_id" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_agent_inbox_organization_id') THEN
    ALTER TABLE "agent_message_inbox" ADD CONSTRAINT "fk_agent_inbox_organization_id" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_gap_reports_organization_id') THEN
    ALTER TABLE "gap_analysis_reports" ADD CONSTRAINT "fk_gap_reports_organization_id" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_maturity_organization_id') THEN
    ALTER TABLE "compliance_maturity_assessments" ADD CONSTRAINT "fk_maturity_organization_id" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_framework_control_organization_id') THEN
    ALTER TABLE "framework_control_statuses" ADD CONSTRAINT "fk_framework_control_organization_id" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_framework_control_updated_by') THEN
    ALTER TABLE "framework_control_statuses" ADD CONSTRAINT "fk_framework_control_updated_by" FOREIGN KEY ("updated_by") REFERENCES "users"("id") ON DELETE SET NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_org_fine_tuning_organization_id') THEN
    ALTER TABLE "organization_fine_tuning" ADD CONSTRAINT "fk_org_fine_tuning_organization_id" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_org_fine_tuning_industry_id') THEN
    ALTER TABLE "organization_fine_tuning" ADD CONSTRAINT "fk_org_fine_tuning_industry_id" FOREIGN KEY ("industry_id") REFERENCES "industry_configurations"("id") ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_remediation_assigned_to') THEN
    ALTER TABLE "remediation_recommendations" ADD CONSTRAINT "fk_remediation_assigned_to" FOREIGN KEY ("assigned_to") REFERENCES "users"("id") ON DELETE SET NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_audit_trail_organization_id') THEN
    ALTER TABLE "audit_trail" ADD CONSTRAINT "fk_audit_trail_organization_id" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE SET NULL;
  END IF;
END $$;
--> statement-breakpoint

-- ============================================================================
-- 6. Domain CHECK constraints (DM-H7, idempotent)
-- ============================================================================

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_gap_reports_overall_score') THEN
    ALTER TABLE "gap_analysis_reports" ADD CONSTRAINT "chk_gap_reports_overall_score" CHECK ("overall_score" >= 0 AND "overall_score" <= 100);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_gap_findings_compliance_score') THEN
    ALTER TABLE "gap_analysis_findings" ADD CONSTRAINT "chk_gap_findings_compliance_score" CHECK ("compliance_score" >= 0 AND "compliance_score" <= 100);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_gap_findings_priority') THEN
    ALTER TABLE "gap_analysis_findings" ADD CONSTRAINT "chk_gap_findings_priority" CHECK ("priority" >= 1 AND "priority" <= 5);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_maturity_level_range') THEN
    ALTER TABLE "compliance_maturity_assessments" ADD CONSTRAINT "chk_maturity_level_range" CHECK ("maturity_level" >= 1 AND "maturity_level" <= 5);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_generation_jobs_progress') THEN
    ALTER TABLE "generation_jobs" ADD CONSTRAINT "chk_generation_jobs_progress" CHECK ("progress" >= 0 AND "progress" <= 100);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_retention_days_positive') THEN
    ALTER TABLE "data_retention_policies" ADD CONSTRAINT "chk_retention_days_positive" CHECK ("retention_days" > 0);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_risks_inherent_likelihood') THEN
    ALTER TABLE "risks" ADD CONSTRAINT "chk_risks_inherent_likelihood" CHECK ("inherent_likelihood" >= 1 AND "inherent_likelihood" <= 5);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_risks_inherent_impact') THEN
    ALTER TABLE "risks" ADD CONSTRAINT "chk_risks_inherent_impact" CHECK ("inherent_impact" >= 1 AND "inherent_impact" <= 5);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_risks_residual_likelihood') THEN
    ALTER TABLE "risks" ADD CONSTRAINT "chk_risks_residual_likelihood" CHECK ("residual_likelihood" >= 1 AND "residual_likelihood" <= 5);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_risks_residual_impact') THEN
    ALTER TABLE "risks" ADD CONSTRAINT "chk_risks_residual_impact" CHECK ("residual_impact" >= 1 AND "residual_impact" <= 5);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_repo_runs_progress') THEN
    ALTER TABLE "repository_analysis_runs" ADD CONSTRAINT "chk_repo_runs_progress" CHECK ("progress" IS NULL OR ("progress" >= 0 AND "progress" <= 100));
  END IF;
END $$;
--> statement-breakpoint

-- ============================================================================
-- 7. Parity indexes, hot-table secondary/composite indexes, natural-key & partial uniques
-- ============================================================================

-- Parity indexes from PGlite & Postgres 0000
CREATE INDEX IF NOT EXISTS "agent_memory_vector_idx" ON "agent_memory" USING hnsw ("embedding" vector_cosine_ops);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_memory_org_idx" ON "agent_memory" USING btree ("organization_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_agent_state_agent_id" ON "agent_state_store" USING btree ("agent_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "control_embeddings_vector_idx" ON "control_embeddings" USING hnsw ("embedding" vector_cosine_ops);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "control_embeddings_framework_idx" ON "control_embeddings" USING btree ("framework");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "document_embeddings_vector_idx" ON "document_embeddings" USING hnsw ("embedding" vector_cosine_ops);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "document_embeddings_org_idx" ON "document_embeddings" USING btree ("organization_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "document_embeddings_framework_idx" ON "document_embeddings" USING btree ("framework");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "document_embeddings_doc_idx" ON "document_embeddings" USING btree ("document_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "document_embeddings_evidence_idx" ON "document_embeddings" USING btree ("evidence_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_evidence_mappings_org" ON "evidence_control_mappings" USING btree ("organization_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_evidence_mappings_evidence" ON "evidence_control_mappings" USING btree ("evidence_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_evidence_analyses_evidence" ON "evidence_analyses" USING btree ("evidence_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_evidence_analyses_org" ON "evidence_analyses" USING btree ("organization_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_trust_center_ndas_org" ON "trust_center_ndas" USING btree ("organization_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_trust_center_ndas_email" ON "trust_center_ndas" USING btree ("email");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_trust_center_downloads_nda" ON "trust_center_downloads" USING btree ("nda_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_trust_center_downloads_file" ON "trust_center_downloads" USING btree ("file_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_mock_audits_org" ON "mock_audits" USING btree ("organization_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_mock_audits_framework" ON "mock_audits" USING btree ("framework");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_mock_audits_status" ON "mock_audits" USING btree ("status");
--> statement-breakpoint

-- Hot-table secondary & composite indexes (PS-H1)
CREATE INDEX IF NOT EXISTS "idx_users_role" ON "users" USING btree ("role");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_users_account_status" ON "users" USING btree ("account_status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_users_deleted_at" ON "users" USING btree ("deleted_at");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_organizations_entra_tenant_id" ON "organizations" USING btree ("entra_tenant_id") WHERE "entra_tenant_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_organizations_entra_tenant_id" ON "organizations" USING btree ("entra_tenant_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_organizations_is_active" ON "organizations" USING btree ("is_active");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_user_orgs_user_id" ON "user_organizations" USING btree ("user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_user_orgs_org_id" ON "user_organizations" USING btree ("organization_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_user_invitations_org_id" ON "user_invitations" USING btree ("organization_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_user_invitations_email" ON "user_invitations" USING btree ("email");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_user_invitations_status" ON "user_invitations" USING btree ("status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_user_sessions_user_id" ON "user_sessions" USING btree ("user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_user_sessions_expires_at" ON "user_sessions" USING btree ("expires_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_company_profiles_org_id" ON "company_profiles" USING btree ("organization_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_company_profiles_created_by" ON "company_profiles" USING btree ("created_by");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_documents_org_id" ON "documents" USING btree ("organization_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_documents_profile_id" ON "documents" USING btree ("company_profile_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_documents_org_framework_updated" ON "documents" USING btree ("organization_id","framework","updated_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_documents_framework" ON "documents" USING btree ("framework");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_documents_status" ON "documents" USING btree ("status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_documents_created_by" ON "documents" USING btree ("created_by");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_documents_deleted_at" ON "documents" USING btree ("deleted_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_document_templates_framework" ON "document_templates" USING btree ("framework");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_document_templates_category" ON "document_templates" USING btree ("category");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_password_reset_user_id" ON "password_reset_tokens" USING btree ("user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_password_reset_expires_at" ON "password_reset_tokens" USING btree ("expires_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_email_verification_user_id" ON "email_verification_tokens" USING btree ("user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_email_verification_expires_at" ON "email_verification_tokens" USING btree ("expires_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_passkey_credentials_user_id" ON "passkey_credentials" USING btree ("user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_evidence_snapshots_org_id" ON "evidence_snapshots" USING btree ("organization_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_evidence_snapshots_status" ON "evidence_snapshots" USING btree ("status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_cloud_files_snapshot_id" ON "cloud_files" USING btree ("snapshot_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_cloud_files_processing_status" ON "cloud_files" USING btree ("processing_status");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_document_workspace_document_id" ON "document_workspace" USING btree ("document_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_document_workspace_org_id" ON "document_workspace" USING btree ("organization_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_generation_jobs_org_id" ON "generation_jobs" USING btree ("organization_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_generation_jobs_profile_id" ON "generation_jobs" USING btree ("company_profile_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_generation_jobs_status" ON "generation_jobs" USING btree ("status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_generation_jobs_created_at" ON "generation_jobs" USING btree ("created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_org_fine_tuning_org_id" ON "organization_fine_tuning" USING btree ("organization_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_org_fine_tuning_industry_id" ON "organization_fine_tuning" USING btree ("industry_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_fine_tuning_metrics_config_id" ON "fine_tuning_metrics" USING btree ("config_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_fine_tuning_metrics_measured_at" ON "fine_tuning_metrics" USING btree ("measured_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_gap_reports_org_framework" ON "gap_analysis_reports" USING btree ("organization_id","framework");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_gap_reports_status" ON "gap_analysis_reports" USING btree ("status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_gap_findings_report_id" ON "gap_analysis_findings" USING btree ("report_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_gap_findings_risk_level" ON "gap_analysis_findings" USING btree ("risk_level");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_remediation_finding_id" ON "remediation_recommendations" USING btree ("finding_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_remediation_status" ON "remediation_recommendations" USING btree ("status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_remediation_assigned_to" ON "remediation_recommendations" USING btree ("assigned_to");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_maturity_org_framework" ON "compliance_maturity_assessments" USING btree ("organization_id","framework");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_framework_control_org_fw_ctrl" ON "framework_control_statuses" USING btree ("organization_id","framework","control_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_framework_control_org_fw" ON "framework_control_statuses" USING btree ("organization_id","framework");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_document_versions_doc_num" ON "document_versions" USING btree ("document_id","version_number");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_document_versions_doc_id" ON "document_versions" USING btree ("document_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_document_versions_org_id" ON "document_versions" USING btree ("organization_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_audit_logs_org_timestamp" ON "audit_logs" USING btree ("organization_id","timestamp");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_audit_logs_resource" ON "audit_logs" USING btree ("resource_type","resource_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_audit_trail_org_timestamp" ON "audit_trail" USING btree ("organization_id","timestamp");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_audit_trail_entity" ON "audit_trail" USING btree ("entity_type","entity_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_document_approvals_doc_id" ON "document_approvals" USING btree ("document_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_document_approvals_org_id" ON "document_approvals" USING btree ("organization_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_document_approvals_status" ON "document_approvals" USING btree ("status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_document_approvals_assigned_to" ON "document_approvals" USING btree ("assigned_to");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_notifications_user_unread" ON "notifications" USING btree ("user_id","is_read","created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_disclosure_user_created" ON "ai_usage_disclosures" USING btree ("user_id","created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_disclosure_org_created" ON "ai_usage_disclosures" USING btree ("organization_id","created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_contact_messages_status" ON "contact_messages" USING btree ("status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_contact_messages_created_at" ON "contact_messages" USING btree ("created_at");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_repo_analysis_active_snapshot" ON "repository_analysis_runs" USING btree ("snapshot_id") WHERE "phase_status" IN ('pending', 'running');
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_policy_ack_user_doc" ON "policy_acknowledgments" USING btree ("user_id","document_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_policy_ack_org_id" ON "policy_acknowledgments" USING btree ("organization_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_policy_ack_doc_id" ON "policy_acknowledgments" USING btree ("document_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_agent_inbox_dequeue" ON "agent_message_inbox" USING btree ("recipient_agent","status","priority","queued_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_agent_inbox_org_id" ON "agent_message_inbox" USING btree ("organization_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_risks_org_id" ON "risks" USING btree ("organization_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_risks_status" ON "risks" USING btree ("status");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_agent_state_agent_id" ON "agent_state_store" USING btree ("agent_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_agent_state_org_id" ON "agent_state_store" USING btree ("organization_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_vendors_org_id" ON "vendors" USING btree ("organization_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_vendors_security_status" ON "vendors" USING btree ("security_status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_vendor_q_vendor_id" ON "vendor_questionnaires" USING btree ("vendor_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_vendor_q_org_id" ON "vendor_questionnaires" USING btree ("organization_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_vendor_q_status" ON "vendor_questionnaires" USING btree ("status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_q_solvers_org_id" ON "questionnaire_solvers" USING btree ("organization_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_q_solvers_status" ON "questionnaire_solvers" USING btree ("status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_agent_tool_logs_org_created" ON "agent_tool_logs" USING btree ("organization_id","created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_agent_tool_logs_agent_id" ON "agent_tool_logs" USING btree ("agent_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_database_snapshots_type" ON "database_snapshots" USING btree ("snapshot_type");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_database_snapshots_created_at" ON "database_snapshots" USING btree ("created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_usage_metrics_event_type" ON "usage_metrics" USING btree ("event_type");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_usage_metrics_timestamp" ON "usage_metrics" USING btree ("timestamp");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_key_rotation_name" ON "key_rotation_history" USING btree ("key_name");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_key_rotation_status" ON "key_rotation_history" USING btree ("status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_key_rotation_date" ON "key_rotation_history" USING btree ("rotated_at");
--> statement-breakpoint

-- ============================================================================
-- 8. Tamper-Evident Audit Log Immutability Trigger (CMP-C04)
-- Blocks UPDATE / DELETE on audit_logs unless app.audit_archive_bypass = 'true'
-- ============================================================================

CREATE OR REPLACE FUNCTION public.prevent_audit_log_mutation()
RETURNS trigger AS $$
BEGIN
  IF current_setting('app.audit_archive_bypass', true) = 'true' THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'audit_logs is immutable: % operations are forbidden unless app.audit_archive_bypass is enabled for sealed WORM archival', TG_OP
    USING ERRCODE = '42501';
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint

DROP TRIGGER IF EXISTS "trg_prevent_audit_log_mutation" ON "audit_logs";
--> statement-breakpoint

CREATE TRIGGER "trg_prevent_audit_log_mutation"
  BEFORE UPDATE OR DELETE ON "audit_logs"
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_audit_log_mutation();
--> statement-breakpoint

-- ============================================================================
-- 9. PostgreSQL Row-Level Security (RLS) Multi-Tenant Isolation Policies
-- Enforced automatically whenever session sets `SET LOCAL app.current_organization_id = '<orgId>'`.
-- Safe in local PGlite / unscoped system tasks when `app.current_organization_id` is unset.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.current_app_organization_id()
RETURNS text AS $$
BEGIN
  RETURN NULLIF(current_setting('app.current_organization_id', true), '');
END;
$$ LANGUAGE plpgsql STABLE;
--> statement-breakpoint

DO $$
DECLARE
  rls_table text;
  rls_tables text[] := ARRAY[
    'company_profiles',
    'documents',
    'generation_jobs',
    'document_versions',
    'document_approvals',
    'policy_acknowledgments',
    'agent_message_inbox',
    'evidence_snapshots',
    'cloud_files',
    'evidence_control_mappings',
    'gap_analysis_reports',
    'compliance_maturity_assessments',
    'framework_control_statuses',
    'risks',
    'vendors',
    'vendor_questionnaires',
    'questionnaire_solvers',
    'agent_state_store',
    'agent_tool_logs',
    'evidence_analyses',
    'trust_center_ndas',
    'mock_audits',
    'repository_snapshots',
    'data_residency_policies',
    'data_retention_policies'
  ];
BEGIN
  FOREACH rls_table IN ARRAY rls_tables LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY;', rls_table);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I;', 'tenant_isolation_' || rls_table, rls_table);
    EXECUTE format(
      'CREATE POLICY %I ON %I USING (public.current_app_organization_id() IS NULL OR organization_id = public.current_app_organization_id()) WITH CHECK (public.current_app_organization_id() IS NULL OR organization_id = public.current_app_organization_id());',
      'tenant_isolation_' || rls_table,
      rls_table
    );
  END LOOP;
END $$;
