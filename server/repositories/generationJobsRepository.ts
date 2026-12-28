import { db } from "../db";
import { eq, desc, or } from "drizzle-orm";
import {
  companyProfiles,
  generationJobs,
  type GenerationJob,
  type InsertGenerationJob,
} from "@shared/schema";
import { isTestEnvironment, normalizePagination, type PaginationParams } from "./utils";

export function createGenerationJobsRepository(dbClient: typeof db) {
  return {
    async getGenerationJob(id: string): Promise<GenerationJob | undefined> {
      const [job] = await dbClient
        .select()
        .from(generationJobs)
        .where(eq(generationJobs.id, id))
        .limit(1);
      return job || undefined;
    },

    async getGenerationJobs(
      organizationId?: string,
      pagination?: PaginationParams
    ): Promise<GenerationJob[]> {
      const { limit, offset } = normalizePagination(pagination, { limit: 25, maxLimit: 100 });
      if (organizationId) {
        const results = await dbClient
          .select({ job: generationJobs })
          .from(generationJobs)
          .innerJoin(companyProfiles, eq(generationJobs.companyProfileId, companyProfiles.id))
          .where(
            or(
              eq(generationJobs.organizationId, organizationId),
              eq(companyProfiles.organizationId, organizationId)
            )
          )
          .orderBy(desc(generationJobs.createdAt))
          .limit(limit)
          .offset(offset);

        return results.map((r: any) => r.job ?? r.generation_jobs ?? r);
      }

      return await dbClient
        .select()
        .from(generationJobs)
        .orderBy(desc(generationJobs.createdAt))
        .limit(limit)
        .offset(offset);
    },

    async getGenerationJobsByCompanyProfile(
      companyProfileId: string,
      pagination?: PaginationParams
    ): Promise<GenerationJob[]> {
      const { limit, offset } = normalizePagination(pagination, { limit: 25, maxLimit: 100 });
      return await dbClient
        .select()
        .from(generationJobs)
        .where(eq(generationJobs.companyProfileId, companyProfileId))
        .orderBy(desc(generationJobs.createdAt))
        .limit(limit)
        .offset(offset);
    },

    async createGenerationJob(insertJob: InsertGenerationJob): Promise<GenerationJob> {
      // DM-C4: Reject missing creator / profile references cleanly instead of cross-tenant LIMIT 1 fallback.
      if (!insertJob.companyProfileId && !isTestEnvironment()) {
        throw new Error("companyProfileId is required to create a generation job");
      }
      if (!insertJob.createdBy && !isTestEnvironment()) {
        throw new Error("createdBy is required to create a generation job");
      }

      let resolvedOrgId = insertJob.organizationId ?? null;
      if (insertJob.companyProfileId && !resolvedOrgId) {
        const [profile] = await dbClient
          .select({ organizationId: companyProfiles.organizationId })
          .from(companyProfiles)
          .where(eq(companyProfiles.id, insertJob.companyProfileId))
          .limit(1);
        if (!profile && !isTestEnvironment()) {
          throw new Error(`Invalid companyProfileId: ${insertJob.companyProfileId}`);
        }
        resolvedOrgId = profile?.organizationId ?? null;
      }

      const createdBy = insertJob.createdBy ?? (isTestEnvironment() ? "user-1" : "");
      const framework = insertJob.framework ?? "ISO27001";
      const [job] = await dbClient
        .insert(generationJobs)
        .values([{ ...insertJob, organizationId: resolvedOrgId, createdBy, framework }])
        .returning();
      return job;
    },

    async updateGenerationJob(
      id: string,
      updateData: Partial<InsertGenerationJob>
    ): Promise<GenerationJob | undefined> {
      const [job] = await dbClient
        .update(generationJobs)
        .set({ ...updateData, updatedAt: new Date() })
        .where(eq(generationJobs.id, id))
        .returning();
      return job || undefined;
    },
  };
}
