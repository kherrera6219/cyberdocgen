import { eq } from 'drizzle-orm';
import { db } from '../db';
import {
  gapAnalysisFindings,
  gapAnalysisReports,
  remediationRecommendations,
} from '@shared/schema';
import type { GapAnalysisResult } from '../services/complianceGapAnalysis';

export const gapAnalysisResultsRepository = {
  async persistCompletedAnalysis(reportId: string, result: GapAnalysisResult): Promise<void> {
    await db.transaction(async (tx) => {
      let insertedFindings: Array<typeof gapAnalysisFindings.$inferSelect> = [];

      if (result.findings.length > 0) {
        insertedFindings = await tx
          .insert(gapAnalysisFindings)
          .values(
            result.findings.map((findingData) => ({
              reportId,
              controlId: findingData.controlId,
              controlTitle: findingData.controlTitle,
              currentStatus: findingData.currentStatus,
              riskLevel: findingData.riskLevel,
              gapDescription: findingData.gapDescription,
              businessImpact: findingData.businessImpact,
              evidenceRequired:
                findingData.evidenceRequired || 'Documentation and evidence of implementation',
              complianceScore: findingData.complianceScore,
              priority: findingData.priority,
              estimatedEffort: findingData.estimatedEffort,
            }))
          )
          .returning();
      }

      // PS-M5: Map recommendations strictly by explicit findingId (attach unlinked recs ONCE to first finding, never Cartesian!)
      if (insertedFindings.length > 0 && result.recommendations.length > 0) {
        const sourceIdToInsertedId = new Map<string, string>();
        result.findings.forEach((sourceFinding, idx) => {
          const inserted = insertedFindings.at(idx);
          if (inserted && sourceFinding.id) {
            sourceIdToInsertedId.set(sourceFinding.id, inserted.id);
          }
        });

        const fallbackFindingId = insertedFindings[0].id;
        const recRows = result.recommendations.map((rec) => {
          const mappedFindingId =
            (rec.findingId && sourceIdToInsertedId.get(rec.findingId)) || fallbackFindingId;
          return {
            findingId: mappedFindingId,
            title: rec.title,
            description: rec.description,
            implementation: rec.implementation,
            resources: rec.resources,
            timeframe: rec.timeframe,
            cost: rec.cost,
            priority: rec.priority,
            status: 'pending' as const,
            assignedTo: null,
            dueDate: null,
            completedDate: null,
          };
        });

        if (recRows.length > 0) {
          await tx.insert(remediationRecommendations).values(recRows);
        }
      }

      await tx
        .update(gapAnalysisReports)
        .set({
          status: 'completed',
          overallScore: result.report.overallScore ?? 0,
          metadata: result.report.metadata,
          updatedAt: new Date(),
        })
        .where(eq(gapAnalysisReports.id, reportId));
    });
  },
};
