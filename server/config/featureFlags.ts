import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { logger } from '../utils/logger';
import { ServiceUnavailableError } from '../utils/errorHandling';

/**
 * Centralized Feature Flag & Operational Kill-Switch Service (CFG-08)
 *
 * Resolution precedence (highest to lowest):
 * 1. Environment variable emergency override: `FF_<FLAG_KEY_UPPER_SNAKE>` (e.g. `FF_AI_GENERATION=false`)
 * 2. Organization-specific runtime override
 * 3. Global runtime override
 * 4. Default flag value
 */

export type BuiltInFeatureFlag =
  | 'ai.generation'
  | 'connectors.sync'
  | 'maintenance.readOnly'
  | 'webCrawler';

export type FeatureFlagName = BuiltInFeatureFlag | (string & {});

export interface FeatureFlagDefinition {
  key: string;
  description: string;
  defaultValue: boolean;
  killSwitch?: boolean;
}

export interface FeatureFlagEvaluation {
  key: string;
  enabled: boolean;
  source: 'env' | 'org_override' | 'runtime_override' | 'default';
  description?: string;
  killSwitch?: boolean;
}

const DEFAULT_DEFINITIONS: Record<BuiltInFeatureFlag, FeatureFlagDefinition> = {
  'ai.generation': {
    key: 'ai.generation',
    description: 'Controls AI-powered document generation and analysis pipelines',
    defaultValue: true,
    killSwitch: true,
  },
  'connectors.sync': {
    key: 'connectors.sync',
    description: 'Controls external GRC/cloud connector synchronization jobs',
    defaultValue: true,
    killSwitch: true,
  },
  'maintenance.readOnly': {
    key: 'maintenance.readOnly',
    description: 'Global read-only maintenance kill-switch blocking mutating API requests',
    defaultValue: false,
    killSwitch: true,
  },
  webCrawler: {
    key: 'webCrawler',
    description: 'Controls external website crawling and web-import ingestion',
    defaultValue: true,
    killSwitch: true,
  },
};

function toEnvVarName(flagKey: string): string {
  const snake = flagKey
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase();
  return `FF_${snake}`;
}

function parseEnvBoolean(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'on' || normalized === 'yes') {
    return true;
  }
  if (normalized === 'false' || normalized === '0' || normalized === 'off' || normalized === 'no') {
    return false;
  }
  return undefined;
}

const MAX_ORG_OVERRIDES = 1000;

class FeatureFlagService {
  private definitions = new Map<string, FeatureFlagDefinition>(
    Object.values(DEFAULT_DEFINITIONS).map((def) => [def.key, def])
  );
  private runtimeOverrides = new Map<string, boolean>();
  private orgOverrides = new Map<string, Map<string, boolean>>();

  /**
   * Register a custom feature flag definition.
   */
  registerFlag(definition: FeatureFlagDefinition): void {
    this.definitions.set(definition.key, definition);
  }

  /**
   * Evaluate whether a feature flag is enabled for an optional organization.
   */
  evaluate(flag: FeatureFlagName, organizationId?: string): FeatureFlagEvaluation {
    const def = this.definitions.get(flag);
    const envValue = parseEnvBoolean(process.env[toEnvVarName(flag)]);

    if (envValue !== undefined) {
      return {
        key: flag,
        enabled: envValue,
        source: 'env',
        description: def?.description,
        killSwitch: def?.killSwitch,
      };
    }

    if (organizationId) {
      const orgFlags = this.orgOverrides.get(organizationId);
      if (orgFlags?.has(flag)) {
        return {
          key: flag,
          enabled: orgFlags.get(flag)!,
          source: 'org_override',
          description: def?.description,
          killSwitch: def?.killSwitch,
        };
      }
    }

    if (this.runtimeOverrides.has(flag)) {
      return {
        key: flag,
        enabled: this.runtimeOverrides.get(flag)!,
        source: 'runtime_override',
        description: def?.description,
        killSwitch: def?.killSwitch,
      };
    }

    return {
      key: flag,
      enabled: def?.defaultValue ?? false,
      source: 'default',
      description: def?.description,
      killSwitch: def?.killSwitch,
    };
  }

  /**
   * Boolean convenience helper.
   */
  isEnabled(flag: FeatureFlagName, organizationId?: string): boolean {
    return this.evaluate(flag, organizationId).enabled;
  }

  /**
   * Set a global runtime override (effective immediately without restart).
   */
  setFlag(flag: FeatureFlagName, enabled: boolean, actorId?: string): void {
    this.runtimeOverrides.set(flag, enabled);
    logger.info('Feature flag updated', {
      flag,
      enabled,
      scope: 'global',
      actorId: actorId || 'system',
    });
  }

  /**
   * Clear a global runtime override (reverts to default or env override).
   */
  clearFlag(flag: FeatureFlagName, actorId?: string): void {
    this.runtimeOverrides.delete(flag);
    logger.info('Feature flag override cleared', {
      flag,
      scope: 'global',
      actorId: actorId || 'system',
    });
  }

  /**
   * Set a per-organization feature flag override.
   */
  setOrgOverride(organizationId: string, flag: FeatureFlagName, enabled: boolean, actorId?: string): void {
    let orgMap = this.orgOverrides.get(organizationId);
    if (!orgMap) {
      if (this.orgOverrides.size >= MAX_ORG_OVERRIDES) {
        const oldestKey = this.orgOverrides.keys().next().value;
        if (oldestKey) {
          this.orgOverrides.delete(oldestKey);
        }
      }
      orgMap = new Map<string, boolean>();
      this.orgOverrides.set(organizationId, orgMap);
    }
    orgMap.set(flag, enabled);
    logger.info('Organization feature flag updated', {
      flag,
      enabled,
      organizationId,
      actorId: actorId || 'system',
    });
  }

  /**
   * Clear a per-organization override.
   */
  clearOrgOverride(organizationId: string, flag?: FeatureFlagName): void {
    if (!flag) {
      this.orgOverrides.delete(organizationId);
      return;
    }
    const orgMap = this.orgOverrides.get(organizationId);
    orgMap?.delete(flag);
    if (orgMap && orgMap.size === 0) {
      this.orgOverrides.delete(organizationId);
    }
  }

  /**
   * Return all evaluated feature flags for an optional organization.
   */
  getAllFlags(organizationId?: string): Record<string, FeatureFlagEvaluation> {
    const keys = new Set<string>([
      ...this.definitions.keys(),
      ...this.runtimeOverrides.keys(),
      ...(organizationId ? this.orgOverrides.get(organizationId)?.keys() ?? [] : []),
    ]);

    const evaluated = new Map<string, FeatureFlagEvaluation>();
    for (const key of keys) {
      evaluated.set(key, this.evaluate(key, organizationId));
    }
    return Object.fromEntries(evaluated);
  }

  /**
   * Reset all runtime and org overrides (useful for tests).
   */
  reset(): void {
    this.runtimeOverrides.clear();
    this.orgOverrides.clear();
  }
}

export const featureFlags = new FeatureFlagService();

/**
 * Express middleware that returns 503 Service Unavailable when a feature flag is disabled.
 */
export function requireFeatureFlag(flag: FeatureFlagName, message?: string): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction) => {
    const orgId = req.organizationId;
    if (!featureFlags.isEnabled(flag, orgId)) {
      return next(
        new ServiceUnavailableError(
          message || `Feature '${flag}' is temporarily disabled`,
          { featureFlag: flag }
        )
      );
    }
    next();
  };
}

/**
 * Express middleware enforcing the global `maintenance.readOnly` kill-switch on mutating requests.
 */
export function maintenanceReadOnlyGuard(req: Request, _res: Response, next: NextFunction): void {
  const isMutating = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method.toUpperCase());
  if (!isMutating) {
    return next();
  }

  // Always allow health/auth logout/admin feature-flag recovery paths
  const fullPath = `${req.baseUrl || ''}${req.path}`;
  if (
    fullPath.startsWith('/api/admin/feature-flags') ||
    fullPath === '/api/logout' ||
    fullPath === '/api/auth/enterprise/logout' ||
    fullPath === '/api/auth/temp-logout'
  ) {
    return next();
  }

  if (featureFlags.isEnabled('maintenance.readOnly', req.organizationId)) {
    return next(
      new ServiceUnavailableError(
        'System is currently in read-only maintenance mode. Please try again later.',
        { maintenanceMode: true }
      )
    );
  }

  next();
}
