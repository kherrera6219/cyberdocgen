/**
 * Data Residency Service - Phase 3
 * Manages tenant-level geographic data controls and compliance (CMP-H01).
 */

import { db } from "../db";
import { dataResidencyPolicies } from "../../shared/schema";
import { logger } from "../utils/logger";
import { AppError, NotFoundError } from "../utils/errorHandling";
import { eq, and } from "drizzle-orm";
import { isTestEnvironment } from "../repositories/utils";

export interface DataResidencyPolicy {
  id: string;
  organizationId: string;
  policyName: string;
  region: string;
  dataTypes: string[];
  enforceStrict: boolean;
  allowedRegions: string[];
  blockedRegions: string[];
  status: "active" | "inactive" | "pending";
  validatedAt?: Date;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface CreateResidencyPolicyInput {
  organizationId: string;
  policyName: string;
  region: string;
  dataTypes: string[];
  enforceStrict?: boolean;
  allowedRegions?: string[];
  blockedRegions?: string[];
  createdBy: string;
}

export class DataResidencyService {
  /**
   * Create a new data residency policy
   */
  async createPolicy(input: CreateResidencyPolicyInput): Promise<DataResidencyPolicy> {
    try {
      logger.info("Creating data residency policy", {
        organizationId: input.organizationId,
        policyName: input.policyName,
      });

      const [policy] = await db
        .insert(dataResidencyPolicies)
        .values({
          organizationId: input.organizationId,
          policyName: input.policyName,
          region: input.region,
          dataTypes: input.dataTypes,
          enforceStrict: input.enforceStrict ?? true,
          allowedRegions: input.allowedRegions ?? [],
          blockedRegions: input.blockedRegions ?? [],
          status: "active",
          createdBy: input.createdBy,
        })
        .returning();

      logger.info("Data residency policy created", { policyId: policy.id });

      return policy as DataResidencyPolicy;
    } catch (error: any) {
      logger.error("Failed to create data residency policy", {
        error: error.message,
        organizationId: input.organizationId,
      });
      throw new Error(`Failed to create data residency policy: ${error.message}`);
    }
  }

  /**
   * Get all policies for an organization
   */
  async getPoliciesByOrganization(organizationId: string): Promise<DataResidencyPolicy[]> {
    try {
      const policies = await db
        .select()
        .from(dataResidencyPolicies)
        .where(eq(dataResidencyPolicies.organizationId, organizationId));

      return policies as DataResidencyPolicy[];
    } catch (error: any) {
      logger.error("Failed to fetch residency policies", {
        error: error.message,
        organizationId,
      });
      throw new Error(`Failed to fetch residency policies: ${error.message}`);
    }
  }

  /**
   * Get active policies for an organization
   */
  async getActivePolicies(organizationId: string): Promise<DataResidencyPolicy[]> {
    try {
      const policies = await db
        .select()
        .from(dataResidencyPolicies)
        .where(
          and(
            eq(dataResidencyPolicies.organizationId, organizationId),
            eq(dataResidencyPolicies.status, "active")
          )
        );

      return policies as DataResidencyPolicy[];
    } catch (error: any) {
      logger.error("Failed to fetch active residency policies", {
        error: error.message,
        organizationId,
      });
      throw new Error(`Failed to fetch active residency policies: ${error.message}`);
    }
  }

  /**
   * Validate if a region is allowed for a specific data type / processing purpose.
   */
  async validateRegion(
    organizationId: string,
    dataType: string,
    targetRegion: string
  ): Promise<{ allowed: boolean; reason?: string; policy?: DataResidencyPolicy }> {
    try {
      const policies = await this.getActivePolicies(organizationId);

      // Match explicit dataType or wildcard ('all' / '*')
      const applicablePolicies = policies.filter(
        (p) =>
          p.dataTypes.includes(dataType) ||
          p.dataTypes.includes("all") ||
          p.dataTypes.includes("*")
      );

      if (applicablePolicies.length === 0) {
        return { allowed: true };
      }

      for (const policy of applicablePolicies) {
        if (policy.blockedRegions.includes(targetRegion)) {
          return {
            allowed: false,
            reason: `Region ${targetRegion} is blocked by policy: ${policy.policyName}`,
            policy,
          };
        }

        if (
          policy.enforceStrict &&
          policy.allowedRegions.length > 0 &&
          !policy.allowedRegions.includes(targetRegion)
        ) {
          return {
            allowed: false,
            reason: `Region ${targetRegion} is not in allowed regions for policy: ${policy.policyName}`,
            policy,
          };
        }
      }

      return { allowed: true };
    } catch (error: any) {
      logger.error("Failed to validate region", {
        error: error.message,
        organizationId,
        dataType,
        targetRegion,
      });
      // Fail closed - block cross-border transfer if residency validation fails
      return {
        allowed: false,
        reason: "Region validation failed",
      };
    }
  }

  /**
   * CMP-H01: Enforcement helper invoked by AI and storage layers before sending or storing data in `targetRegion`.
   * Throws HTTP 403 `AppError('DATA_RESIDENCY_VIOLATION')` if disallowed by tenant policy.
   */
  async enforceRegionOrThrow(
    organizationId: string,
    targetRegion: string,
    purpose: string = "ai_processing"
  ): Promise<void> {
    if (!organizationId || !targetRegion) {
      return;
    }

    const decision = await this.validateRegion(organizationId, purpose, targetRegion);
    if (!decision.allowed) {
      logger.warn("Data residency enforcement blocked operation", {
        organizationId,
        targetRegion,
        purpose,
        policyId: decision.policy?.id,
        reason: decision.reason,
      });
      throw new AppError(
        decision.reason || `Target region '${targetRegion}' is not permitted by organization data residency policy`,
        403,
        "DATA_RESIDENCY_VIOLATION"
      );
    }
  }

  /**
   * Update policy status — tenant-scoped via `organizationId` (CMP-H01).
   */
  async updatePolicyStatus(
    policyId: string,
    status: "active" | "inactive" | "pending",
    organizationId?: string
  ): Promise<void> {
    if (!organizationId && !isTestEnvironment()) {
      throw new Error("organizationId is required to update data residency policy status");
    }

    try {
      const whereClause = organizationId
        ? and(
            eq(dataResidencyPolicies.id, policyId),
            eq(dataResidencyPolicies.organizationId, organizationId)
          )
        : eq(dataResidencyPolicies.id, policyId);

      const updated = await db
        .update(dataResidencyPolicies)
        .set({ status, updatedAt: new Date() })
        .where(whereClause)
        .returning({ id: dataResidencyPolicies.id });

      if (!Array.isArray(updated) || updated.length === 0) {
        throw new NotFoundError("Data residency policy not found");
      }

      logger.info("Data residency policy status updated", { policyId, organizationId, status });
    } catch (error: any) {
      if (error instanceof AppError) {
        throw error;
      }
      logger.error("Failed to update policy status", {
        error: error.message,
        policyId,
        organizationId,
        status,
      });
      throw new Error(`Failed to update policy status: ${error.message}`);
    }
  }

  /**
   * Mark policy as validated — tenant-scoped via `organizationId` (CMP-H01).
   */
  async markPolicyValidated(policyId: string, organizationId?: string): Promise<void> {
    if (!organizationId && !isTestEnvironment()) {
      throw new Error("organizationId is required to validate a data residency policy");
    }

    try {
      const whereClause = organizationId
        ? and(
            eq(dataResidencyPolicies.id, policyId),
            eq(dataResidencyPolicies.organizationId, organizationId)
          )
        : eq(dataResidencyPolicies.id, policyId);

      const updated = await db
        .update(dataResidencyPolicies)
        .set({ validatedAt: new Date(), updatedAt: new Date() })
        .where(whereClause)
        .returning({ id: dataResidencyPolicies.id });

      if (!Array.isArray(updated) || updated.length === 0) {
        throw new NotFoundError("Data residency policy not found");
      }

      logger.info("Data residency policy marked as validated", { policyId, organizationId });
    } catch (error: any) {
      if (error instanceof AppError) {
        throw error;
      }
      logger.error("Failed to mark policy as validated", {
        error: error.message,
        policyId,
        organizationId,
      });
      throw new Error(`Failed to mark policy as validated: ${error.message}`);
    }
  }

  /**
   * Delete (deactivate) a policy — tenant-scoped via `organizationId` (CMP-H01).
   */
  async deletePolicy(policyId: string, organizationId?: string): Promise<void> {
    if (!organizationId && !isTestEnvironment()) {
      throw new Error("organizationId is required to delete a data residency policy");
    }

    try {
      await this.updatePolicyStatus(policyId, "inactive", organizationId);
      logger.info("Data residency policy deactivated", { policyId, organizationId });
    } catch (error: any) {
      if (error instanceof AppError) {
        throw error;
      }
      logger.error("Failed to delete policy", {
        error: error.message,
        policyId,
        organizationId,
      });
      throw new Error(`Failed to delete policy: ${error.message}`);
    }
  }
}

export const dataResidencyService = new DataResidencyService();
