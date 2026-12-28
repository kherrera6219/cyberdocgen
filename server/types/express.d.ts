import 'express-session';

declare global {
  namespace Express {
    interface User {
      id: string | number;
      username?: string;
      email?: string;
      role?: string;
      organizationId?: string;
      organization?: {
        requireMFA: boolean;
      };
      mfaVerified?: boolean;
      mfaVerifiedAt?: number | string | Date;
      claims?: {
        sub: string;
        email?: string;
        [key: string]: unknown;
      };
    }

    interface Request {
      user?: User;
      requestId?: string;
      traceId?: string;
      spanId?: string;
      parentSpanId?: string;
      organizationId?: string;
      organizationRole?: string;
      userOrganizations?: Array<{ organizationId: string; role: string }>;
      mfaRequired?: boolean;
      mfaVerified?: boolean;
      validated?: unknown;
      validatedBody?: unknown;
      validatedQuery?: unknown;
      validatedParams?: unknown;
      routeInfo?: {
        path: string;
        method: string;
        requiresAuth: boolean;
        requiresMfa: boolean;
        rateLimitTier: 'low' | 'medium' | 'high' | 'critical';
        validationSchema?: unknown;
      };
    }
  }
}

export {};
