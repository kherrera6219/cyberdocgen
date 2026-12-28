/**
 * Circuit Breaker Pattern Implementation
 *
 * Prevents cascading failures by stopping requests to failing services.
 * States: CLOSED (normal) -> OPEN (failing) -> HALF_OPEN (bounded single-probe recovery)
 *
 * Hardening (EHR-04):
 * - Clears timeout timers in `finally` (zero timer leaks)
 * - Passes an AbortSignal to wrapped operations for true cancellation
 * - Enforces maxHalfOpenRequests = 1 to prevent recovery thundering herds
 * - Excludes 4xx client errors (except 408/429) from tripping the circuit
 * - Supports dynamic isolated per-tool/per-integration breakers via getOrCreateBreaker()
 */

import { logger } from './logger';

export enum CircuitState {
  CLOSED = 'CLOSED',
  OPEN = 'OPEN',
  HALF_OPEN = 'HALF_OPEN',
}

export interface CircuitBreakerOptions {
  /** Name for logging and metrics */
  name: string;
  /** Number of failures before opening circuit */
  failureThreshold: number;
  /** Time in ms before attempting recovery (half-open) */
  resetTimeout: number;
  /** Number of successful requests in half-open to close circuit */
  successThreshold: number;
  /** Optional timeout for individual requests */
  requestTimeout?: number;
  /** Maximum concurrent probe requests allowed in HALF_OPEN state (default: 1) */
  maxHalfOpenRequests?: number;
  /** Optional predicate to classify whether an error should count toward tripping the breaker */
  shouldRecordFailure?: (error: unknown) => boolean;
  /** Callback when circuit state changes */
  onStateChange?: (from: CircuitState, to: CircuitState, name: string) => void;
}

export interface CircuitBreakerStats {
  state: CircuitState;
  failures: number;
  successes: number;
  lastFailureTime: number | null;
  lastSuccessTime: number | null;
  totalRequests: number;
  totalFailures: number;
  totalSuccesses: number;
}

const CLIENT_ERROR_NAMES = new Set([
  'ValidationError',
  'NotFoundError',
  'UnauthorizedError',
  'ForbiddenError',
  'ConflictError',
  'ZodError',
]);

/**
 * Default failure classifier: ignores 4xx client errors (except 408 Request Timeout and 429 Too Many Requests).
 */
export function isCountableCircuitFailure(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return true;
  }

  const errObj = error as { name?: string; status?: number; statusCode?: number; response?: { status?: number } };
  if (errObj.name && CLIENT_ERROR_NAMES.has(errObj.name)) {
    return false;
  }

  const status = errObj.statusCode ?? errObj.status ?? errObj.response?.status;
  if (typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 429) {
    return false;
  }

  return true;
}

export class CircuitBreaker {
  private state: CircuitState = CircuitState.CLOSED;
  private failures: number = 0;
  private successes: number = 0;
  private halfOpenInFlight: number = 0;
  private lastFailureTime: number | null = null;
  private lastSuccessTime: number | null = null;
  private nextAttempt: number = 0;
  private totalRequests: number = 0;
  private totalFailures: number = 0;
  private totalSuccesses: number = 0;

  private readonly maxHalfOpenRequests: number;
  private readonly shouldRecordFailure: (error: unknown) => boolean;

  constructor(private options: CircuitBreakerOptions) {
    this.maxHalfOpenRequests = Math.max(1, options.maxHalfOpenRequests ?? 1);
    this.shouldRecordFailure = options.shouldRecordFailure ?? isCountableCircuitFailure;
  }

  /**
   * Execute a function with circuit breaker protection.
   * Passes an AbortSignal (cancelled on requestTimeout) as an optional parameter.
   */
  async execute<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    this.totalRequests++;

    if (this.state === CircuitState.OPEN) {
      if (Date.now() >= this.nextAttempt) {
        this.transitionTo(CircuitState.HALF_OPEN);
      } else {
        throw new CircuitBreakerError(
          `Circuit breaker '${this.options.name}' is OPEN`,
          this.options.name,
          this.state
        );
      }
    }

    const enteredHalfOpen = this.state === CircuitState.HALF_OPEN;
    if (enteredHalfOpen) {
      if (this.halfOpenInFlight >= this.maxHalfOpenRequests) {
        throw new CircuitBreakerError(
          `Circuit breaker '${this.options.name}' is HALF_OPEN and probe limit reached`,
          this.options.name,
          this.state
        );
      }
      this.halfOpenInFlight++;
    }

    try {
      const result = this.options.requestTimeout
        ? await this.executeWithTimeout(fn, this.options.requestTimeout)
        : await fn(new AbortController().signal);

      this.onSuccess();
      return result;
    } catch (error) {
      if (this.shouldRecordFailure(error)) {
        this.onFailure();
      }
      throw error;
    } finally {
      if (enteredHalfOpen && this.halfOpenInFlight > 0) {
        this.halfOpenInFlight--;
      }
    }
  }

  /**
   * Execute with timeout, passing an AbortSignal and always clearing the timer.
   */
  private async executeWithTimeout<T>(
    fn: (signal: AbortSignal) => Promise<T>,
    timeout: number
  ): Promise<T> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      return await Promise.race([
        fn(controller.signal),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const timeoutErr = new Error(`Request timeout after ${timeout}ms`);
            controller.abort(timeoutErr);
            reject(timeoutErr);
          }, timeout);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  private onSuccess(): void {
    this.lastSuccessTime = Date.now();
    this.totalSuccesses++;

    if (this.state === CircuitState.HALF_OPEN) {
      this.successes++;
      if (this.successes >= this.options.successThreshold) {
        this.transitionTo(CircuitState.CLOSED);
      }
    } else {
      this.failures = 0;
    }
  }

  private onFailure(): void {
    this.lastFailureTime = Date.now();
    this.totalFailures++;
    this.failures++;

    if (this.state === CircuitState.HALF_OPEN) {
      this.transitionTo(CircuitState.OPEN);
    } else if (this.failures >= this.options.failureThreshold) {
      this.transitionTo(CircuitState.OPEN);
    }
  }

  private transitionTo(newState: CircuitState): void {
    const oldState = this.state;
    this.state = newState;

    this.failures = 0;
    this.successes = 0;
    if (newState !== CircuitState.HALF_OPEN) {
      this.halfOpenInFlight = 0;
    }

    if (newState === CircuitState.OPEN) {
      this.nextAttempt = Date.now() + this.options.resetTimeout;
    }

    logger.debug('circuit_breaker_state_change', {
      type: 'circuit_breaker_state_change',
      name: this.options.name,
      from: oldState,
      to: newState,
      timestamp: new Date().toISOString(),
    });

    if (this.options.onStateChange) {
      this.options.onStateChange(oldState, newState, this.options.name);
    }
  }

  getStats(): CircuitBreakerStats {
    return {
      state: this.state,
      failures: this.failures,
      successes: this.successes,
      lastFailureTime: this.lastFailureTime,
      lastSuccessTime: this.lastSuccessTime,
      totalRequests: this.totalRequests,
      totalFailures: this.totalFailures,
      totalSuccesses: this.totalSuccesses,
    };
  }

  isAllowing(): boolean {
    if (this.state === CircuitState.CLOSED) return true;
    if (this.state === CircuitState.HALF_OPEN) {
      return this.halfOpenInFlight < this.maxHalfOpenRequests;
    }
    if (this.state === CircuitState.OPEN && Date.now() >= this.nextAttempt) {
      return true;
    }
    return false;
  }

  reset(): void {
    this.transitionTo(CircuitState.CLOSED);
    this.totalRequests = 0;
    this.totalFailures = 0;
    this.totalSuccesses = 0;
  }
}

export class CircuitBreakerError extends Error {
  constructor(
    message: string,
    public readonly circuitName: string,
    public readonly state: CircuitState
  ) {
    super(message);
    this.name = 'CircuitBreakerError';
  }
}

/**
 * Pre-configured circuit breakers for core platform services
 */
export const circuitBreakers = {
  openai: new CircuitBreaker({
    name: 'openai',
    failureThreshold: 5,
    resetTimeout: 30000,
    successThreshold: 2,
    requestTimeout: 60000,
    maxHalfOpenRequests: 1,
  }),

  anthropic: new CircuitBreaker({
    name: 'anthropic',
    failureThreshold: 5,
    resetTimeout: 30000,
    successThreshold: 2,
    requestTimeout: 60000,
    maxHalfOpenRequests: 1,
  }),

  gemini: new CircuitBreaker({
    name: 'gemini',
    failureThreshold: 5,
    resetTimeout: 30000,
    successThreshold: 2,
    requestTimeout: 60000,
    maxHalfOpenRequests: 1,
  }),

  database: new CircuitBreaker({
    name: 'database',
    failureThreshold: 3,
    resetTimeout: 10000,
    successThreshold: 1,
    requestTimeout: 5000,
    maxHalfOpenRequests: 1,
  }),

  cloudStorage: new CircuitBreaker({
    name: 'cloudStorage',
    failureThreshold: 5,
    resetTimeout: 20000,
    successThreshold: 2,
    requestTimeout: 30000,
    maxHalfOpenRequests: 1,
  }),
};

const MAX_DYNAMIC_BREAKERS = 200;
const dynamicBreakers = new Map<string, CircuitBreaker>();

/**
 * Retrieve or create an isolated per-tool/per-integration circuit breaker.
 * Never falls back to `circuitBreakers.openai` (fixes ARCH-03 / EHR-04).
 */
export function getOrCreateBreaker(
  name: string,
  options?: Partial<Omit<CircuitBreakerOptions, 'name'>>
): CircuitBreaker {
  const normalized = name.trim() || 'external-default';
  if (normalized in circuitBreakers) {
    return circuitBreakers[normalized as keyof typeof circuitBreakers];
  }

  const existing = dynamicBreakers.get(normalized);
  if (existing) {
    return existing;
  }

  if (dynamicBreakers.size >= MAX_DYNAMIC_BREAKERS) {
    const oldestKey = dynamicBreakers.keys().next().value;
    if (oldestKey) {
      dynamicBreakers.delete(oldestKey);
    }
  }

  const created = new CircuitBreaker({
    name: normalized,
    failureThreshold: options?.failureThreshold ?? 5,
    resetTimeout: options?.resetTimeout ?? 30000,
    successThreshold: options?.successThreshold ?? 2,
    requestTimeout: options?.requestTimeout ?? 30000,
    maxHalfOpenRequests: options?.maxHalfOpenRequests ?? 1,
    shouldRecordFailure: options?.shouldRecordFailure,
    onStateChange: options?.onStateChange,
  });

  dynamicBreakers.set(normalized, created);
  return created;
}

/**
 * Get all circuit breaker stats (static + dynamic) for monitoring & health probes.
 */
export function getAllCircuitBreakerStats(): Record<string, CircuitBreakerStats> {
  const entries: Array<[string, CircuitBreakerStats]> = [
    ...Object.entries(circuitBreakers).map(([name, breaker]): [string, CircuitBreakerStats] => [
      name,
      breaker.getStats(),
    ]),
    ...Array.from(dynamicBreakers.entries()).map(([name, breaker]): [string, CircuitBreakerStats] => [
      name,
      breaker.getStats(),
    ]),
  ];
  return Object.fromEntries(entries);
}
