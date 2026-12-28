import { db } from "../db";
import {
  vendors,
  vendorQuestionnaires,
  type Vendor,
  type InsertVendor,
  type VendorQuestionnaire,
  type InsertVendorQuestionnaire,
} from "@shared/schema";
import { eq, and, desc } from "drizzle-orm";
import { normalizePagination, type PaginationParams } from "./utils";

export interface IVendorsRepository {
  getVendor(id: string, organizationId?: string): Promise<Vendor | undefined>;
  getVendors(organizationId: string, pagination?: PaginationParams): Promise<Vendor[]>;
  createVendor(vendor: InsertVendor): Promise<Vendor>;
  updateVendor(
    id: string,
    vendor: Partial<InsertVendor>,
    organizationId?: string
  ): Promise<Vendor | undefined>;
  deleteVendor(id: string, organizationId?: string): Promise<boolean>;

  getVendorQuestionnaire(
    id: string,
    organizationId?: string
  ): Promise<VendorQuestionnaire | undefined>;
  getVendorQuestionnaires(
    vendorId: string,
    pagination?: PaginationParams
  ): Promise<VendorQuestionnaire[]>;
  createVendorQuestionnaire(
    questionnaire: InsertVendorQuestionnaire
  ): Promise<VendorQuestionnaire>;
  updateVendorQuestionnaire(
    id: string,
    questionnaire: Partial<InsertVendorQuestionnaire>,
    organizationId?: string
  ): Promise<VendorQuestionnaire | undefined>;
  deleteVendorQuestionnaire(id: string, organizationId?: string): Promise<boolean>;
}

export function createVendorsRepository(dbClient: typeof db): IVendorsRepository {
  return {
    async getVendor(id: string, organizationId?: string): Promise<Vendor | undefined> {
      const whereClause = organizationId
        ? and(eq(vendors.id, id), eq(vendors.organizationId, organizationId))
        : eq(vendors.id, id);

      const [result] = await dbClient.select().from(vendors).where(whereClause).limit(1);
      return result;
    },

    async getVendors(organizationId: string, pagination?: PaginationParams): Promise<Vendor[]> {
      const { limit, offset } = normalizePagination(pagination, { limit: 25, maxLimit: 100 });
      return await dbClient
        .select()
        .from(vendors)
        .where(eq(vendors.organizationId, organizationId))
        .orderBy(desc(vendors.createdAt))
        .limit(limit)
        .offset(offset);
    },

    async createVendor(vendor: InsertVendor): Promise<Vendor> {
      const [result] = await dbClient.insert(vendors).values(vendor).returning();
      return result;
    },

    async updateVendor(
      id: string,
      vendor: Partial<InsertVendor>,
      organizationId?: string
    ): Promise<Vendor | undefined> {
      const whereClause = organizationId
        ? and(eq(vendors.id, id), eq(vendors.organizationId, organizationId))
        : eq(vendors.id, id);

      const [result] = await dbClient
        .update(vendors)
        .set({ ...vendor, updatedAt: new Date() })
        .where(whereClause)
        .returning();
      return result;
    },

    async deleteVendor(id: string, organizationId?: string): Promise<boolean> {
      const whereClause = organizationId
        ? and(eq(vendors.id, id), eq(vendors.organizationId, organizationId))
        : eq(vendors.id, id);

      const deleted = await dbClient.delete(vendors).where(whereClause).returning({ id: vendors.id });
      return Array.isArray(deleted) ? deleted.length > 0 : ((deleted as any)?.rowCount ?? 0) > 0;
    },

    async getVendorQuestionnaire(
      id: string,
      organizationId?: string
    ): Promise<VendorQuestionnaire | undefined> {
      const whereClause = organizationId
        ? and(
            eq(vendorQuestionnaires.id, id),
            eq(vendorQuestionnaires.organizationId, organizationId)
          )
        : eq(vendorQuestionnaires.id, id);

      const [result] = await dbClient
        .select()
        .from(vendorQuestionnaires)
        .where(whereClause)
        .limit(1);
      return result;
    },

    async getVendorQuestionnaires(
      vendorId: string,
      pagination?: PaginationParams
    ): Promise<VendorQuestionnaire[]> {
      const { limit, offset } = normalizePagination(pagination, { limit: 25, maxLimit: 100 });
      return await dbClient
        .select()
        .from(vendorQuestionnaires)
        .where(eq(vendorQuestionnaires.vendorId, vendorId))
        .orderBy(desc(vendorQuestionnaires.createdAt))
        .limit(limit)
        .offset(offset);
    },

    async createVendorQuestionnaire(
      questionnaire: InsertVendorQuestionnaire
    ): Promise<VendorQuestionnaire> {
      const [result] = await dbClient
        .insert(vendorQuestionnaires)
        .values(questionnaire)
        .returning();
      return result;
    },

    async updateVendorQuestionnaire(
      id: string,
      questionnaire: Partial<InsertVendorQuestionnaire>,
      organizationId?: string
    ): Promise<VendorQuestionnaire | undefined> {
      const whereClause = organizationId
        ? and(
            eq(vendorQuestionnaires.id, id),
            eq(vendorQuestionnaires.organizationId, organizationId)
          )
        : eq(vendorQuestionnaires.id, id);

      const [result] = await dbClient
        .update(vendorQuestionnaires)
        .set({ ...questionnaire, updatedAt: new Date() })
        .where(whereClause)
        .returning();
      return result;
    },

    async deleteVendorQuestionnaire(id: string, organizationId?: string): Promise<boolean> {
      const whereClause = organizationId
        ? and(
            eq(vendorQuestionnaires.id, id),
            eq(vendorQuestionnaires.organizationId, organizationId)
          )
        : eq(vendorQuestionnaires.id, id);

      const deleted = await dbClient
        .delete(vendorQuestionnaires)
        .where(whereClause)
        .returning({ id: vendorQuestionnaires.id });
      return Array.isArray(deleted) ? deleted.length > 0 : ((deleted as any)?.rowCount ?? 0) > 0;
    },
  };
}
