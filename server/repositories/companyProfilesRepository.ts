import { db } from "../db";
import { eq, desc } from "drizzle-orm";
import {
  companyProfiles,
  type CompanyProfile,
  type InsertCompanyProfile,
} from "@shared/schema";
import { isTestEnvironment, normalizePagination, type PaginationParams } from "./utils";

export function createCompanyProfilesRepository(dbClient: typeof db) {
  return {
    async getCompanyProfile(id: string): Promise<CompanyProfile | undefined> {
      const [profile] = await dbClient
        .select()
        .from(companyProfiles)
        .where(eq(companyProfiles.id, id))
        .limit(1);
      return profile || undefined;
    },

    async getCompanyProfiles(
      organizationId?: string,
      pagination?: PaginationParams
    ): Promise<CompanyProfile[]> {
      const { limit, offset } = normalizePagination(pagination, { limit: 25, maxLimit: 100 });
      if (organizationId) {
        return await dbClient
          .select()
          .from(companyProfiles)
          .where(eq(companyProfiles.organizationId, organizationId))
          .orderBy(desc(companyProfiles.updatedAt))
          .limit(limit)
          .offset(offset);
      }
      return await dbClient
        .select()
        .from(companyProfiles)
        .orderBy(desc(companyProfiles.updatedAt))
        .limit(limit)
        .offset(offset);
    },

    async createCompanyProfile(insertProfile: InsertCompanyProfile): Promise<CompanyProfile> {
      if (insertProfile.id) {
        const [existing] = await dbClient
          .select()
          .from(companyProfiles)
          .where(eq(companyProfiles.id, insertProfile.id))
          .limit(1);
        if (existing) {
          return existing;
        }
      }

      // DM-C4: Reject missing tenant/creator references instead of falling back to another tenant's LIMIT 1 row.
      if (!insertProfile.organizationId && !isTestEnvironment()) {
        throw new Error("organizationId is required to create a company profile");
      }
      if (!insertProfile.createdBy && !isTestEnvironment()) {
        throw new Error("createdBy is required to create a company profile");
      }

      const industry = insertProfile.industry ?? "Technology";
      const companySize = insertProfile.companySize ?? "1-10";
      const headquarters = insertProfile.headquarters ?? "USA";
      const dataClassification = insertProfile.dataClassification ?? "Public";
      const businessApplications = insertProfile.businessApplications ?? "None";

      const [profile] = await dbClient
        .insert(companyProfiles)
        .values([
          {
            ...insertProfile,
            industry,
            companySize,
            headquarters,
            dataClassification,
            businessApplications,
          },
        ])
        .returning();
      return profile;
    },

    async updateCompanyProfile(
      id: string,
      updateData: Partial<InsertCompanyProfile>
    ): Promise<CompanyProfile | undefined> {
      const updateValues: Partial<InsertCompanyProfile> = {
        ...updateData,
        updatedAt: new Date(),
        // Preserve existing arrays if an invalid payload was passed
        cloudInfrastructure: Array.isArray(updateData.cloudInfrastructure)
          ? updateData.cloudInfrastructure
          : undefined,
      };

      const cleanUpdateValues = Object.fromEntries(
        Object.entries(updateValues).filter(([, value]) => value !== undefined)
      ) as Partial<InsertCompanyProfile>;

      const [profile] = await dbClient
        .update(companyProfiles)
        .set(cleanUpdateValues)
        .where(eq(companyProfiles.id, id))
        .returning();
      return profile || undefined;
    },
  };
}
