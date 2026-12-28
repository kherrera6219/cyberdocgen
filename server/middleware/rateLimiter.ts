import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { Request, Response, NextFunction } from 'express';
import { logger } from '../utils/logger';
import {
  generalLimiter as canonicalGeneralLimiter,
  authLimiter as canonicalAuthLimiter,
  aiLimiter as canonicalAiLimiter,
  generationLimiter as canonicalGenerationLimiter,
} from './security';

interface RateLimitConfig {
  windowMs: number;
  max: number;
  message: string;
  skipSuccessfulRequests?: boolean;
  skipFailedRequests?: boolean;
}

const rateLimitConfigs: Record<string, RateLimitConfig> = {
  general: {
    windowMs: Number.parseInt(process.env.RATE_LIMIT_WINDOW_MS || '', 10) || 15 * 60 * 1000,
    max: Number.parseInt(process.env.RATE_LIMIT_GENERAL || process.env.RATE_LIMIT_MAX || '', 10) || 1000,
    message: 'Too many requests, please try again later.',
  },
  auth: {
    windowMs: Number.parseInt(process.env.RATE_LIMIT_AUTH_WINDOW_MS || '', 10) || 15 * 60 * 1000,
    max: Number.parseInt(process.env.RATE_LIMIT_AUTH || '', 10) || 5,
    message: 'Too many authentication attempts, please try again later.',
    skipSuccessfulRequests: true,
  },
  authStrict: {
    windowMs: 60 * 60 * 1000,
    max: 5,
    message: 'Too many failed authentication attempts. Account temporarily locked.',
    skipSuccessfulRequests: true,
  },
  ai: {
    windowMs: Number.parseInt(process.env.RATE_LIMIT_AI_WINDOW_MS || '', 10) || 60 * 60 * 1000,
    max: Number.parseInt(process.env.RATE_LIMIT_AI || '', 10) || 50,
    message: 'AI generation rate limit exceeded. Please wait before making more requests.',
  },
  aiGeneration: {
    windowMs: Number.parseInt(process.env.RATE_LIMIT_GENERATION_WINDOW_MS || '', 10) || 60 * 60 * 1000,
    max: Number.parseInt(process.env.RATE_LIMIT_GENERATION || '', 10) || 10,
    message: 'AI document generation limit exceeded. Please try again later.',
  },
  api: {
    windowMs: 60 * 1000,
    max: 100,
    message: 'API rate limit exceeded. Please slow down your requests.',
  },
  connectorRead: {
    windowMs: 60 * 1000,
    max: 120,
    message: 'Connector read rate limit exceeded. Please slow down your requests.',
  },
  connectorWrite: {
    windowMs: 15 * 60 * 1000,
    max: 60,
    message: 'Connector configuration rate limit exceeded. Please try again later.',
  },
  connectorImport: {
    windowMs: 60 * 60 * 1000,
    max: 15,
    message: 'Connector import rate limit exceeded. Please wait before starting another import.',
  },
  upload: {
    windowMs: 60 * 60 * 1000,
    max: 100,
    message: 'Upload rate limit exceeded. Please try again later.',
  },
};

const onLimitReached = (tier: string, req: Request) => {
  const userId = req.session?.userId || req.user?.claims?.sub;
  const key = userId ? `user:${userId}` : `ip:${req.ip}`;

  logger.warn('Rate limit exceeded', {
    tier,
    key,
    path: req.path,
    method: req.method,
    userAgent: req.get('user-agent'),
  });
};

function createRateLimiter(tier: keyof typeof rateLimitConfigs) {
  // Delegate core tiers to security.ts so there are zero conflicting duplicate rate limiters (PS-M1, CRM-13)
  if (tier === 'general') return canonicalGeneralLimiter;
  if (tier === 'auth') return canonicalAuthLimiter;
  if (tier === 'ai') return canonicalAiLimiter;
  if (tier === 'aiGeneration') return canonicalGenerationLimiter;

  const configMap = new Map(Object.entries(rateLimitConfigs));
  const config = configMap.get(tier);
  if (!config) {
    throw new Error(`Unknown rate limiter tier: ${tier}`);
  }

  return rateLimit({
    windowMs: config.windowMs,
    limit: config.max,
    message: {
      error: config.message,
      retryAfter: Math.ceil(config.windowMs / 1000),
    },
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: (req) => {
      const userId = req.session?.userId || req.user?.claims?.sub;
      const rawIp = req.ip || req.socket?.remoteAddress || '127.0.0.1';
      let normalizedIp = rawIp;
      try {
        normalizedIp = ipKeyGenerator(rawIp, 64);
      } catch {
        normalizedIp = rawIp;
      }
      return userId ? `${tier}:user:${userId}:${normalizedIp}` : `${tier}:ip:${normalizedIp}`;
    },
    validate: {
      xForwardedForHeader: false,
      trustProxy: false,
      default: true,
    },
    skip: () => process.env.NODE_ENV === 'test',
    skipSuccessfulRequests: config.skipSuccessfulRequests || false,
    skipFailedRequests: config.skipFailedRequests || false,
    handler: (req, res) => {
      onLimitReached(tier, req);
      res.status(429).json({
        success: false,
        error: {
          code: 'RATE_LIMIT_EXCEEDED',
          message: config.message,
          details: { retryAfter: Math.ceil(config.windowMs / 1000) },
        },
      });
    },
  });
}

// Consolidated exports delegating core tiers to security.ts
export const generalLimiter = canonicalGeneralLimiter;
export const authLimiter = canonicalAuthLimiter;
export const authStrictLimiter = createRateLimiter('authStrict');
export const aiLimiter = canonicalAiLimiter;
export const aiGenerationLimiter = canonicalGenerationLimiter;
export const apiLimiter = createRateLimiter('api');
export const connectorReadLimiter = createRateLimiter('connectorRead');
export const connectorWriteLimiter = createRateLimiter('connectorWrite');
export const connectorImportLimiter = createRateLimiter('connectorImport');
export const uploadLimiter = createRateLimiter('upload');

export function getRateLimitMiddleware(tier: keyof typeof rateLimitConfigs = 'general') {
  return createRateLimiter(tier);
}

const AI_REQUEST_LIMITS = {
  maxPromptLength: 100000,
  maxContentLength: 500000,
  maxContextItems: 50,
  maxMetadataSize: 10000,
};

export function validateAIRequestSize(req: Request, res: Response, next: NextFunction) {
  try {
    const body = req.body;

    if (!body || typeof body !== 'object') {
      return next();
    }

    if (body.prompt && typeof body.prompt === 'string') {
      if (body.prompt.length > AI_REQUEST_LIMITS.maxPromptLength) {
        logger.warn('AI request rejected: prompt too large', {
          promptLength: body.prompt.length,
          maxAllowed: AI_REQUEST_LIMITS.maxPromptLength,
          ip: req.ip,
        });
        return res.status(413).json({
          error: 'Request payload too large',
          detail: `Prompt exceeds maximum length of ${AI_REQUEST_LIMITS.maxPromptLength} characters`,
        });
      }
    }

    if (body.content && typeof body.content === 'string') {
      if (body.content.length > AI_REQUEST_LIMITS.maxContentLength) {
        logger.warn('AI request rejected: content too large', {
          contentLength: body.content.length,
          maxAllowed: AI_REQUEST_LIMITS.maxContentLength,
          ip: req.ip,
        });
        return res.status(413).json({
          error: 'Request payload too large',
          detail: `Content exceeds maximum length of ${AI_REQUEST_LIMITS.maxContentLength} characters`,
        });
      }
    }

    if (body.documentContent && typeof body.documentContent === 'string') {
      if (body.documentContent.length > AI_REQUEST_LIMITS.maxContentLength) {
        logger.warn('AI request rejected: documentContent too large', {
          contentLength: body.documentContent.length,
          maxAllowed: AI_REQUEST_LIMITS.maxContentLength,
          ip: req.ip,
        });
        return res.status(413).json({
          error: 'Request payload too large',
          detail: `Document content exceeds maximum length of ${AI_REQUEST_LIMITS.maxContentLength} characters`,
        });
      }
    }

    if (body.context && Array.isArray(body.context)) {
      if (body.context.length > AI_REQUEST_LIMITS.maxContextItems) {
        logger.warn('AI request rejected: too many context items', {
          contextItems: body.context.length,
          maxAllowed: AI_REQUEST_LIMITS.maxContextItems,
          ip: req.ip,
        });
        return res.status(413).json({
          error: 'Request payload too large',
          detail: `Context array exceeds maximum of ${AI_REQUEST_LIMITS.maxContextItems} items`,
        });
      }
    }

    next();
  } catch (error) {
    logger.error('Error validating AI request size', { error });
    next();
  }
}

export { rateLimitConfigs, AI_REQUEST_LIMITS };
