import { db } from "../db";
import {
  trustCenterNdas,
  trustCenterDownloads,
  cloudFiles,
  type TrustCenterNda,
  type InsertTrustCenterNda,
  type TrustCenterDownload,
  type InsertTrustCenterDownload,
} from "@shared/schema";
import { eq, and, desc } from "drizzle-orm";
import { normalizePagination, type PaginationParams } from "./utils";

export interface ITrustCenterRepository {
  getTrustCenterNda(id: string, organizationId?: string): Promise<TrustCenterNda | undefined>;
  getTrustCenterNdaByEmail(
    organizationId: string,
    email: string
  ): Promise<TrustCenterNda | undefined>;
  getTrustCenterNdaHistory(
    organizationId: string,
    pagination?: PaginationParams
  ): Promise<TrustCenterNda[]>;
  createTrustCenterNda(nda: InsertTrustCenterNda): Promise<TrustCenterNda>;
  updateTrustCenterNda(
    id: string,
    nda: Partial<InsertTrustCenterNda>,
    organizationId?: string
  ): Promise<TrustCenterNda | undefined>;

  createTrustCenterDownload(download: InsertTrustCenterDownload): Promise<TrustCenterDownload>;
  getTrustCenterDownloads(
    ndaId: string,
    pagination?: PaginationParams
  ): Promise<TrustCenterDownload[]>;
  getTrustCenterDownloadsByOrg(
    organizationId: string,
    pagination?: PaginationParams
  ): Promise<(TrustCenterDownload & { ndaEmail: string; ndaName: string; fileName: string })[]>;
}

export function createTrustCenterRepository(dbClient: typeof db): ITrustCenterRepository {
  return {
    async getTrustCenterNda(
      id: string,
      organizationId?: string
    ): Promise<TrustCenterNda | undefined> {
      const whereClause = organizationId
        ? and(eq(trustCenterNdas.id, id), eq(trustCenterNdas.organizationId, organizationId))
        : eq(trustCenterNdas.id, id);

      const [result] = await dbClient
        .select()
        .from(trustCenterNdas)
        .where(whereClause)
        .limit(1);
      return result;
    },

    async getTrustCenterNdaByEmail(
      organizationId: string,
      email: string
    ): Promise<TrustCenterNda | undefined> {
      const [result] = await dbClient
        .select()
        .from(trustCenterNdas)
        .where(
          and(
            eq(trustCenterNdas.organizationId, organizationId),
            eq(trustCenterNdas.email, email.toLowerCase().trim()),
            eq(trustCenterNdas.status, "active")
          )
        )
        .orderBy(desc(trustCenterNdas.signedAt))
        .limit(1);
      return result;
    },

    async getTrustCenterNdaHistory(
      organizationId: string,
      pagination?: PaginationParams
    ): Promise<TrustCenterNda[]> {
      const { limit, offset } = normalizePagination(pagination, { limit: 25, maxLimit: 100 });
      return await dbClient
        .select()
        .from(trustCenterNdas)
        .where(eq(trustCenterNdas.organizationId, organizationId))
        .orderBy(desc(trustCenterNdas.signedAt))
        .limit(limit)
        .offset(offset);
    },

    async createTrustCenterNda(nda: InsertTrustCenterNda): Promise<TrustCenterNda> {
      const normalized = {
        ...nda,
        email: nda.email.toLowerCase().trim(),
      };
      const [result] = await dbClient.insert(trustCenterNdas).values(normalized).returning();
      return result;
    },

    async updateTrustCenterNda(
      id: string,
      nda: Partial<InsertTrustCenterNda>,
      organizationId?: string
    ): Promise<TrustCenterNda | undefined> {
      const whereClause = organizationId
        ? and(eq(trustCenterNdas.id, id), eq(trustCenterNdas.organizationId, organizationId))
        : eq(trustCenterNdas.id, id);

      const [result] = await dbClient
        .update(trustCenterNdas)
        .set(nda)
        .where(whereClause)
        .returning();
      return result;
    },

    async createTrustCenterDownload(
      download: InsertTrustCenterDownload
    ): Promise<TrustCenterDownload> {
      const [result] = await dbClient.insert(trustCenterDownloads).values(download).returning();
      return result;
    },

    async getTrustCenterDownloads(
      ndaId: string,
      pagination?: PaginationParams
    ): Promise<TrustCenterDownload[]> {
      const { limit, offset } = normalizePagination(pagination, { limit: 25, maxLimit: 100 });
      return await dbClient
        .select()
        .from(trustCenterDownloads)
        .where(eq(trustCenterDownloads.ndaId, ndaId))
        .orderBy(desc(trustCenterDownloads.downloadedAt))
        .limit(limit)
        .offset(offset);
    },

    async getTrustCenterDownloadsByOrg(
      organizationId: string,
      pagination?: PaginationParams
    ): Promise<(TrustCenterDownload & { ndaEmail: string; ndaName: string; fileName: string })[]> {
      const { limit, offset } = normalizePagination(pagination, { limit: 25, maxLimit: 100 });
      return await dbClient
        .select({
          id: trustCenterDownloads.id,
          ndaId: trustCenterDownloads.ndaId,
          fileId: trustCenterDownloads.fileId,
          downloadedAt: trustCenterDownloads.downloadedAt,
          ipAddress: trustCenterDownloads.ipAddress,
          ndaEmail: trustCenterNdas.email,
          ndaName: trustCenterNdas.fullName,
          fileName: cloudFiles.fileName,
        })
        .from(trustCenterDownloads)
        .innerJoin(trustCenterNdas, eq(trustCenterDownloads.ndaId, trustCenterNdas.id))
        .innerJoin(cloudFiles, eq(trustCenterDownloads.fileId, cloudFiles.id))
        .where(eq(trustCenterNdas.organizationId, organizationId))
        .orderBy(desc(trustCenterDownloads.downloadedAt))
        .limit(limit)
        .offset(offset);
    },
  };
}
