import { db } from "../db";
import { eq, and, desc } from "drizzle-orm";
import {
  complianceMaturityAssessments,
  type ComplianceMaturityAssessment,
  type InsertComplianceMaturityAssessment,
} from "@shared/schema";

const MATURITY_LEVEL_TO_NUM = new Map<string, number>([
  ["Initial", 1],
  ["Developing", 2],
  ["Defined", 3],
  ["Managed", 4],
  ["Optimizing", 5],
]);

const MATURITY_NUM_TO_LEVEL = new Map<number, string>([
  [1, "Initial"],
  [2, "Developing"],
  [3, "Defined"],
  [4, "Managed"],
  [5, "Optimizing"],
]);

export function createComplianceMaturityRepository(dbClient: typeof db) {
  return {
    async createComplianceMaturityAssessment(
      assessment: InsertComplianceMaturityAssessment
    ): Promise<ComplianceMaturityAssessment> {
      const inputOverallScore = (assessment as any).overallScore ?? (assessment as any).score ?? 3;
      const inputMaturityLevel = assessment.maturityLevel;

      let maturityLevel = 3;
      if (typeof inputMaturityLevel === "string") {
        maturityLevel =
          MATURITY_LEVEL_TO_NUM.get(inputMaturityLevel) ??
          (parseInt(inputMaturityLevel, 10) || 3);
      } else if (typeof inputMaturityLevel === "number") {
        maturityLevel = inputMaturityLevel;
      }

      const assessmentData = assessment.assessmentData ?? {
        categoryScores: (assessment as any).categoryScores,
        overallScore: inputOverallScore,
        maturityLevelString: inputMaturityLevel,
      };
      const framework = (
        assessment.framework ? assessment.framework.toLowerCase() : "soc2"
      ) as InsertComplianceMaturityAssessment["framework"];

      const [newAssessment] = await dbClient
        .insert(complianceMaturityAssessments)
        .values({ ...assessment, maturityLevel, assessmentData, framework })
        .returning();

      if (newAssessment) {
        return {
          ...newAssessment,
          maturityLevel: (MATURITY_NUM_TO_LEVEL.get(newAssessment.maturityLevel) ?? newAssessment.maturityLevel) as any,
          overallScore: (newAssessment.assessmentData as any)?.overallScore ?? newAssessment.maturityLevel,
        } as any;
      }
      return newAssessment;
    },

    async getComplianceMaturityAssessment(
      organizationId: string,
      framework: ComplianceMaturityAssessment["framework"]
    ): Promise<ComplianceMaturityAssessment | undefined> {
      const normalizedFramework = (
        framework ? framework.toLowerCase() : "soc2"
      ) as ComplianceMaturityAssessment["framework"];
      const [assessment] = await dbClient
        .select()
        .from(complianceMaturityAssessments)
        .where(
          and(
            eq(complianceMaturityAssessments.organizationId, organizationId),
            eq(complianceMaturityAssessments.framework, normalizedFramework)
          )
        )
        .orderBy(desc(complianceMaturityAssessments.createdAt))
        .limit(1);

      if (assessment) {
        return {
          ...assessment,
          maturityLevel: (MATURITY_NUM_TO_LEVEL.get(assessment.maturityLevel) ?? assessment.maturityLevel) as any,
          overallScore: (assessment.assessmentData as any)?.overallScore ?? assessment.maturityLevel,
        } as any;
      }
      return assessment || undefined;
    },
  };
}
