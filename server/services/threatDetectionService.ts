import crypto from 'crypto';
import { LRUCache } from 'lru-cache';
import { logger } from '../utils/logger';
import { alertingService } from './alertingService';
import { auditService, RiskLevel, AuditAction } from './auditService';

interface ThreatPattern {
  id: string;
  name: string;
  pattern: RegExp | ((data: any) => boolean);
  severity: 'low' | 'medium' | 'high' | 'critical';
  description: string;
}

interface SecurityEvent {
  id: string;
  type: string;
  severity: 'low' | 'medium' | 'high' | 'critical';
  source: string;
  description: string;
  metadata: Record<string, any>;
  timestamp: Date;
  blocked: boolean;
}

const MAX_INSPECTED_BYTES = 16 * 1024; // 16 KB cap prevents 10 MB JSON.stringify CPU DoS (PS-H7)
const MAX_SECURITY_EVENTS = 1000;
const MAX_SUSPICIOUS_IPS = 5000;
const MAX_RATE_LIMIT_VIOLATIONS = 5000;
const RATE_LIMIT_TTL_MS = 60 * 60 * 1000; // 1 hour

function safeBoundedSerialize(value: unknown, maxLen: number = MAX_INSPECTED_BYTES): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') {
    return value.length > maxLen ? value.slice(0, maxLen) : value;
  }

  let output = '';
  const visited = new WeakSet<object>();

  const append = (chunk: string): boolean => {
    if (output.length >= maxLen) return false;
    const remaining = maxLen - output.length;
    output += chunk.length > remaining ? chunk.slice(0, remaining) : chunk;
    return output.length < maxLen;
  };

  const walk = (node: unknown, depth: number): boolean => {
    if (output.length >= maxLen || depth > 8) return false;
    if (node === null || node === undefined) return true;
    const t = typeof node;
    if (t === 'string') return append(node as string) && append(' ');
    if (t === 'number' || t === 'boolean') return append(String(node)) && append(' ');
    if (t !== 'object') return true;
    if (visited.has(node as object)) return true;
    visited.add(node as object);

    if (Array.isArray(node)) {
      for (const item of node) {
        if (!walk(item, depth + 1)) return false;
      }
      return true;
    }

    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (!append(k) || !append(':') || !walk(v, depth + 1)) return false;
    }
    return true;
  };

  walk(value, 0);
  return output;
}

export class ThreatDetectionService {
  private patterns: Map<string, ThreatPattern> = new Map();
  private suspiciousIPs = new Map<string, { attempts: number; lastAttempt: Date }>();
  private rateLimitViolations = new LRUCache<string, number>({
    max: MAX_RATE_LIMIT_VIOLATIONS,
    ttl: RATE_LIMIT_TTL_MS,
  });
  private securityEvents: SecurityEvent[] = [];
  private cleanupIntervals: ReturnType<typeof setInterval>[] = [];

  constructor() {
    this.initializeThreatPatterns();
    this.startCleanupTasks();
  }

  private initializeThreatPatterns() {
    // Note: ZERO /g flags on any RegExp used with .test() (SEC-H08, EHR-11)
    const patterns: ThreatPattern[] = [
      {
        id: 'sql_injection',
        name: 'SQL Injection Attempt',
        pattern: /(\bselect\b.*\bfrom\b|\bunion\b.*\bselect\b|\binsert\b.*\binto\b|\bdelete\b.*\bfrom\b|\bdrop\b.*\btable\b)/i,
        severity: 'high',
        description: 'Potential SQL injection attack detected'
      },
      {
        id: 'xss_attempt',
        name: 'Cross-Site Scripting',
        pattern: /<script[^>]*>[\s\S]*?<\/script>/i,
        severity: 'medium',
        description: 'Potential XSS attack detected'
      },
      {
        id: 'path_traversal',
        name: 'Path Traversal',
        pattern: /(\.\.[\\/]){2,}/,
        severity: 'high',
        description: 'Directory traversal attempt detected'
      },
      {
        id: 'command_injection',
        name: 'Command Injection',
        pattern: /(;\s*rm\s+-rf|;\s*cat\s+\/etc\/passwd|;\s*wget\s+|;\s*curl\s+)/i,
        severity: 'critical',
        description: 'Command injection attempt detected'
      },
      {
        id: 'excessive_requests',
        name: 'Excessive Requests',
        pattern: (data: any) => {
          const ip = data.ip;
          const current = this.rateLimitViolations.get(ip) || 0;
          return current > 100;
        },
        severity: 'medium',
        description: 'Excessive request rate from IP'
      }
    ];

    patterns.forEach(pattern => this.patterns.set(pattern.id, pattern));
  }

  analyzeRequest(req: any): SecurityEvent | null {
    const ip = req.ip || 'unknown';
    const userAgent = typeof req.get === 'function' ? (req.get('User-Agent') || '') : '';
    const url = typeof req.url === 'string' ? req.url.slice(0, 2048) : '';
    // Bounded 16 KB inspection prevents 10 MB payload JSON.stringify CPU exhaustion (PS-H7)
    const body = safeBoundedSerialize(req.body, MAX_INSPECTED_BYTES);
    const query = safeBoundedSerialize(req.query, 4096);
    const testData = `${url} ${body} ${query}`;

    for (const [, pattern] of Array.from(this.patterns.entries())) {
      let isMatch = false;

      if (pattern.pattern instanceof RegExp) {
        isMatch = pattern.pattern.test(testData);
      } else if (typeof pattern.pattern === 'function') {
        isMatch = pattern.pattern({ ip, userAgent, url, body, query });
      }

      if (isMatch) {
        return this.createSecurityEvent(pattern, {
          ip,
          userAgent,
          url,
          body: body.substring(0, 200),
          query: query.substring(0, 500)
        });
      }
    }

    if (this.isBruteForceAttempt(ip)) {
      return this.createSecurityEvent({
        id: 'brute_force',
        name: 'Brute Force Attack',
        pattern: () => true,
        severity: 'high',
        description: 'Brute force attack detected'
      }, { ip, attempts: this.suspiciousIPs.get(ip)?.attempts });
    }

    return null;
  }

  recordFailedLogin(ip: string) {
    const existing = this.suspiciousIPs.get(ip);
    if (!existing && this.suspiciousIPs.size >= MAX_SUSPICIOUS_IPS) {
      const oldestKey = this.suspiciousIPs.keys().next().value;
      if (oldestKey !== undefined) {
        this.suspiciousIPs.delete(oldestKey);
      }
    }

    const current = existing || { attempts: 0, lastAttempt: new Date() };
    current.attempts++;
    current.lastAttempt = new Date();
    this.suspiciousIPs.set(ip, current);

    if (current.attempts > 5) {
      alertingService.updateMetric('security_events', 1);
    }
  }

  recordRateLimitViolation(ip: string) {
    const current = this.rateLimitViolations.get(ip) || 0;
    this.rateLimitViolations.set(ip, current + 1);
  }

  private isBruteForceAttempt(ip: string): boolean {
    const attempts = this.suspiciousIPs.get(ip);
    if (!attempts) return false;

    const fifteenMinutesAgo = new Date(Date.now() - 15 * 60 * 1000);
    return attempts.attempts > 10 && attempts.lastAttempt > fifteenMinutesAgo;
  }

  private createSecurityEvent(pattern: ThreatPattern, metadata: Record<string, any>): SecurityEvent {
    const event: SecurityEvent = {
      id: `${pattern.id}-${crypto.randomUUID()}`,
      type: pattern.id,
      severity: pattern.severity,
      source: metadata.ip || 'unknown',
      description: pattern.description,
      metadata,
      timestamp: new Date(),
      blocked: pattern.severity === 'critical' || pattern.severity === 'high'
    };

    // Bound securityEvents ring buffer to MAX_SECURITY_EVENTS (CRM-07)
    this.securityEvents.push(event);
    if (this.securityEvents.length > MAX_SECURITY_EVENTS) {
      this.securityEvents.splice(0, this.securityEvents.length - MAX_SECURITY_EVENTS);
    }

    logger.error('Security threat detected', {
      eventId: event.id,
      type: event.type,
      severity: event.severity,
      source: event.source,
      description: event.description,
      blocked: event.blocked
    });

    // Pass userId: null (never invalid FK string 'system') and handle promise rejections cleanly (DM-H6)
    void Promise.resolve(
      auditService.logAuditEvent({
        userId: null as any,
        action: AuditAction.CREATE,
        resourceType: 'security_event',
        resourceId: event.id,
        ipAddress: metadata.ip || '127.0.0.1',
        riskLevel: this.severityToRiskLevel(event.severity),
        additionalContext: {
          threatType: event.type,
          blocked: event.blocked,
          ...metadata
        }
      })
    ).catch((err) => {
      logger.warn('Failed to persist threat detection audit event', {
        eventId: event.id,
        error: err instanceof Error ? err.message : String(err),
      });
    });

    alertingService.updateMetric('security_events', 1);

    return event;
  }

  private severityToRiskLevel(severity: string): RiskLevel {
    switch (severity) {
      case 'critical': return RiskLevel.CRITICAL;
      case 'high': return RiskLevel.HIGH;
      case 'medium': return RiskLevel.MEDIUM;
      default: return RiskLevel.LOW;
    }
  }

  shouldBlockRequest(event: SecurityEvent): boolean {
    return event.blocked;
  }

  getRecentSecurityEvents(limit = 100): SecurityEvent[] {
    return this.securityEvents
      .slice(-limit)
      .sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime());
  }

  getSecurityMetrics() {
    const events = this.securityEvents;
    const last24Hours = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const recentEvents = events.filter(e => e.timestamp > last24Hours);

    return {
      totalEvents: events.length,
      recentEvents: recentEvents.length,
      blockedRequests: events.filter(e => e.blocked).length,
      criticalThreats: recentEvents.filter(e => e.severity === 'critical').length,
      suspiciousIPs: this.suspiciousIPs.size,
      topThreatTypes: this.getTopThreatTypes(recentEvents)
    };
  }

  private getTopThreatTypes(events: SecurityEvent[]): Array<{ type: string; count: number }> {
    const counts = new Map<string, number>();
    events.forEach(event => {
      counts.set(event.type, (counts.get(event.type) || 0) + 1);
    });

    return Array.from(counts.entries())
      .map(([type, count]) => ({ type, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 5);
  }

  private startCleanupTasks() {
    const eventsInterval = setInterval(() => {
      const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
      this.securityEvents = this.securityEvents.filter(e => e.timestamp > thirtyDaysAgo);
    }, 24 * 60 * 60 * 1000);
    if (typeof (eventsInterval as any).unref === 'function') {
      (eventsInterval as any).unref();
    }
    this.cleanupIntervals.push(eventsInterval);

    const ipInterval = setInterval(() => {
      const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
      for (const [ip, data] of Array.from(this.suspiciousIPs.entries())) {
        if (data.lastAttempt < oneDayAgo) {
          this.suspiciousIPs.delete(ip);
        }
      }
    }, 60 * 60 * 1000);
    if (typeof (ipInterval as any).unref === 'function') {
      (ipInterval as any).unref();
    }
    this.cleanupIntervals.push(ipInterval);
  }

  /**
   * Clears background cleanup timers for clean process shutdown and tests (CRM-08).
   */
  dispose(): void {
    for (const handle of this.cleanupIntervals) {
      clearInterval(handle);
    }
    this.cleanupIntervals = [];
  }
}

export const threatDetectionService = new ThreatDetectionService();
