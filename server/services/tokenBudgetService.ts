import { and, eq, gte, or, sql, type SQL } from "drizzle-orm";
import { aiUsageDisclosures } from "@shared/schema";
import { db } from "../db";
import { logger } from "../utils/logger";

export interface TokenBudgetCheckInput {
  userId?: string;
  organizationId?: string;
  estimatedTokens: number;
  estimatedCostUsd: number;
  actionType: string;
}

export interface TokenBudgetCheckResult {
  allowed: boolean;
  reason?: string;
  projectedUserDailyTokens?: number;
  projectedOrgDailyTokens?: number;
  projectedUserMonthlyCostUsd?: number;
  projectedOrgMonthlyCostUsd?: number;
}

type BudgetEnvName =
  | "AI_TOKEN_BUDGET_USER_DAILY"
  | "AI_TOKEN_BUDGET_ORG_DAILY"
  | "AI_COST_BUDGET_USER_MONTHLY_USD"
  | "AI_COST_BUDGET_ORG_MONTHLY_USD";

function readBudgetEnvValue(envName: BudgetEnvName): string | undefined {
  switch (envName) {
    case "AI_TOKEN_BUDGET_USER_DAILY":
      return process.env.AI_TOKEN_BUDGET_USER_DAILY;
    case "AI_TOKEN_BUDGET_ORG_DAILY":
      return process.env.AI_TOKEN_BUDGET_ORG_DAILY;
    case "AI_COST_BUDGET_USER_MONTHLY_USD":
      return process.env.AI_COST_BUDGET_USER_MONTHLY_USD;
    case "AI_COST_BUDGET_ORG_MONTHLY_USD":
      return process.env.AI_COST_BUDGET_ORG_MONTHLY_USD;
    default: {
      const exhaustiveCheck: never = envName;
      throw new Error(`Unsupported budget env variable: ${exhaustiveCheck}`);
    }
  }
}

function readNumericBudget(envName: BudgetEnvName, fallback: number): number {
  const rawValue = readBudgetEnvValue(envName);
  if (!rawValue) {
    return fallback;
  }

  const parsed = Number(rawValue);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function toNumber(value: unknown): number {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : 0;
  }
  if (typeof value === "string") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function shouldFailClosedOnBudgetError(): boolean {
  const explicit = process.env.TOKEN_BUDGET_FAIL_CLOSED?.toLowerCase();
  if (explicit === "true") {
    return true;
  }
  if (explicit === "false") {
    return false;
  }
  return process.env.NODE_ENV === "production";
}

class TokenBudgetService {
  private readonly userDailyTokenBudget = readNumericBudget("AI_TOKEN_BUDGET_USER_DAILY", 200000);
  private readonly orgDailyTokenBudget = readNumericBudget("AI_TOKEN_BUDGET_ORG_DAILY", 2000000);
  private readonly userMonthlyCostBudget = readNumericBudget("AI_COST_BUDGET_USER_MONTHLY_USD", 100);
  private readonly orgMonthlyCostBudget = readNumericBudget("AI_COST_BUDGET_ORG_MONTHLY_USD", 1000);

  /**
   * Single conditional-aggregation query computing user daily/monthly and org daily/monthly
   * usage in 1 DB round-trip instead of 4 sequential SUM() queries (PS-H6).
   */
  private async getCombinedUsage(
    userId: string | undefined,
    organizationId: string | undefined,
    dayStart: Date,
    monthStart: Date
  ): Promise<{
    userDailyTokens: number;
    userMonthlyCostUsd: number;
    orgDailyTokens: number;
    orgMonthlyCostUsd: number;
  }> {
    const scopePredicates: SQL[] = [];
    if (userId) {
      scopePredicates.push(eq(aiUsageDisclosures.userId, userId));
    }
    if (organizationId) {
      scopePredicates.push(eq(aiUsageDisclosures.organizationId, organizationId));
    }

    const scopeFilter =
      scopePredicates.length === 1 ? scopePredicates[0] : or(...scopePredicates);

    const [row] = await db
      .select({
        userDailyTokens: userId
          ? sql<number>`coalesce(sum(case when ${aiUsageDisclosures.userId} = ${userId} and ${aiUsageDisclosures.createdAt} >= ${dayStart} then ${aiUsageDisclosures.tokensUsed} else 0 end), 0)`
          : sql<number>`0`,
        userMonthlyCostUsd: userId
          ? sql<number>`coalesce(sum(case when ${aiUsageDisclosures.userId} = ${userId} then ${aiUsageDisclosures.costEstimate} else 0 end), 0)`
          : sql<number>`0`,
        orgDailyTokens: organizationId
          ? sql<number>`coalesce(sum(case when ${aiUsageDisclosures.organizationId} = ${organizationId} and ${aiUsageDisclosures.createdAt} >= ${dayStart} then ${aiUsageDisclosures.tokensUsed} else 0 end), 0)`
          : sql<number>`0`,
        orgMonthlyCostUsd: organizationId
          ? sql<number>`coalesce(sum(case when ${aiUsageDisclosures.organizationId} = ${organizationId} then ${aiUsageDisclosures.costEstimate} else 0 end), 0)`
          : sql<number>`0`,
      })
      .from(aiUsageDisclosures)
      .where(and(gte(aiUsageDisclosures.createdAt, monthStart), scopeFilter));

    return {
      userDailyTokens: toNumber(row?.userDailyTokens),
      userMonthlyCostUsd: toNumber(row?.userMonthlyCostUsd),
      orgDailyTokens: toNumber(row?.orgDailyTokens),
      orgMonthlyCostUsd: toNumber(row?.orgMonthlyCostUsd),
    };
  }

  async checkBudget(input: TokenBudgetCheckInput): Promise<TokenBudgetCheckResult> {
    if (process.env.NODE_ENV === "test") {
      return { allowed: true, reason: "test_mode" };
    }

    if (!input.userId && !input.organizationId) {
      return { allowed: true, reason: "anonymous_scope" };
    }

    const now = new Date();
    const dayStart = new Date(now);
    dayStart.setHours(0, 0, 0, 0);

    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

    try {
      const usage = await this.getCombinedUsage(
        input.userId,
        input.organizationId,
        dayStart,
        monthStart
      );

      let projectedUserDailyTokens: number | undefined;
      let projectedOrgDailyTokens: number | undefined;
      let projectedUserMonthlyCostUsd: number | undefined;
      let projectedOrgMonthlyCostUsd: number | undefined;

      if (input.userId) {
        projectedUserDailyTokens = usage.userDailyTokens + input.estimatedTokens;
        projectedUserMonthlyCostUsd = usage.userMonthlyCostUsd + input.estimatedCostUsd;

        if (projectedUserDailyTokens > this.userDailyTokenBudget) {
          return {
            allowed: false,
            reason: "user_daily_token_budget_exceeded",
            projectedUserDailyTokens,
            projectedUserMonthlyCostUsd,
          };
        }

        if (projectedUserMonthlyCostUsd > this.userMonthlyCostBudget) {
          return {
            allowed: false,
            reason: "user_monthly_cost_budget_exceeded",
            projectedUserDailyTokens,
            projectedUserMonthlyCostUsd,
          };
        }
      }

      if (input.organizationId) {
        projectedOrgDailyTokens = usage.orgDailyTokens + input.estimatedTokens;
        projectedOrgMonthlyCostUsd = usage.orgMonthlyCostUsd + input.estimatedCostUsd;

        if (projectedOrgDailyTokens > this.orgDailyTokenBudget) {
          return {
            allowed: false,
            reason: "org_daily_token_budget_exceeded",
            projectedOrgDailyTokens,
            projectedOrgMonthlyCostUsd,
          };
        }

        if (projectedOrgMonthlyCostUsd > this.orgMonthlyCostBudget) {
          return {
            allowed: false,
            reason: "org_monthly_cost_budget_exceeded",
            projectedOrgDailyTokens,
            projectedOrgMonthlyCostUsd,
          };
        }
      }

      return {
        allowed: true,
        projectedUserDailyTokens,
        projectedOrgDailyTokens,
        projectedUserMonthlyCostUsd,
        projectedOrgMonthlyCostUsd,
      };
    } catch (error) {
      const failClosed = shouldFailClosedOnBudgetError();
      logger.warn(
        failClosed
          ? "Token budget enforcement failed closed due to evaluation error"
          : "Token budget enforcement skipped due to evaluation error",
        {
          error: error instanceof Error ? error.message : String(error),
          actionType: input.actionType,
          failClosed,
        }
      );
      if (failClosed) {
        return { allowed: false, reason: "budget_evaluation_failed_closed" };
      }
      return { allowed: true, reason: "budget_evaluation_failed_open" };
    }
  }
}

export const tokenBudgetService = new TokenBudgetService();
