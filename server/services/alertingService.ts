import { EventEmitter } from 'events';
import { LRUCache } from 'lru-cache';
import { logger } from '../utils/logger';

export interface AlertRule {
  id: string;
  name: string;
  condition: string;
  threshold: number;
  severity: 'low' | 'medium' | 'high' | 'critical';
  enabled: boolean;
}

export interface Alert {
  id: string;
  ruleId: string;
  title: string;
  message: string;
  severity: 'low' | 'medium' | 'high' | 'critical';
  state?: 'firing' | 'resolved';
  timestamp: Date;
  acknowledged: boolean;
  resolvedAt?: Date;
  metadata: Record<string, any>;
}

export type AlertNotificationSink = (alert: Alert) => Promise<void> | void;

const MAX_ALERT_HISTORY = 500;
const ALERT_WEBHOOK_TIMEOUT_MS = 5000;

export class AlertingService extends EventEmitter {
  private alerts = new LRUCache<string, Alert>({ max: MAX_ALERT_HISTORY });
  private activeAlertsByRule: Map<string, string> = new Map();
  private rules: Map<string, AlertRule> = new Map();
  private metrics: Map<string, number> = new Map();
  private evaluationInterval: NodeJS.Timeout | null = null;
  private notificationSinks: Set<AlertNotificationSink> = new Set();

  constructor() {
    super();
    this.initializeDefaultRules();
    this.startMetricsCollection();
  }

  private initializeDefaultRules() {
    const defaultRules: AlertRule[] = [
      {
        id: 'high_error_rate',
        name: 'High Error Rate',
        condition: 'error_rate > threshold',
        threshold: 5, // 5% error rate
        severity: 'high',
        enabled: true
      },
      {
        id: 'slow_response_time',
        name: 'Slow Response Time',
        condition: 'avg_response_time > threshold',
        threshold: 2000, // 2 seconds
        severity: 'medium',
        enabled: true
      },
      {
        id: 'failed_ai_requests',
        name: 'Failed AI Requests',
        condition: 'ai_failure_rate > threshold',
        threshold: 10, // 10% failure rate
        severity: 'high',
        enabled: true
      },
      {
        id: 'database_connection_issues',
        name: 'Database Connection Issues',
        condition: 'db_connection_failures > threshold',
        threshold: 3,
        severity: 'critical',
        enabled: true
      },
      {
        id: 'security_incidents',
        name: 'Security Incidents',
        condition: 'security_events >= threshold',
        threshold: 1,
        severity: 'critical',
        enabled: true
      },
      {
        id: 'low_disk_space',
        name: 'Low Disk Space Warning',
        condition: 'low_disk_space_alert > threshold',
        threshold: 0.5,
        severity: 'high',
        enabled: true
      }
    ];

    defaultRules.forEach(rule => this.rules.set(rule.id, rule));
  }

  private startMetricsCollection() {
    this.evaluationInterval = setInterval(() => {
      this.evaluateRules();
    }, 30000); // Check every 30 seconds
    this.evaluationInterval.unref?.();
  }

  /**
   * Stop background rule evaluation interval (alias for dispose)
   */
  stop(): void {
    this.dispose();
  }

  /**
   * Release background timers and resources
   */
  dispose(): void {
    if (this.evaluationInterval) {
      clearInterval(this.evaluationInterval);
      this.evaluationInterval = null;
    }
  }

  /**
   * Register a custom notification sink invoked when alerts fire (especially critical alerts).
   * Returns an unsubscribe function.
   */
  registerNotificationSink(sink: AlertNotificationSink): () => void {
    this.notificationSinks.add(sink);
    return () => {
      this.notificationSinks.delete(sink);
    };
  }

  /**
   * Increment a counter metric (e.g., security_events) and trigger rule evaluation
   */
  incrementMetric(name: string, delta: number = 1): number {
    const nextValue = (this.metrics.get(name) ?? 0) + delta;
    this.updateMetric(name, nextValue);
    return nextValue;
  }

  updateMetric(key: string, value: number) {
    this.metrics.set(key, value);

    // Immediate evaluation for critical metrics
    if (['security_events', 'db_connection_failures', 'low_disk_space_alert'].includes(key)) {
      this.evaluateRules();
    }
  }

  private isThresholdBreached(rule: AlertRule, metricValue: number): boolean {
    if (rule.condition.includes('>=')) {
      return metricValue >= rule.threshold;
    }
    return metricValue > rule.threshold;
  }

  private evaluateRules() {
    for (const [ruleId, rule] of Array.from(this.rules.entries())) {
      if (!rule.enabled) continue;

      const metricValue = this.getMetricValue(rule.condition);
      if (metricValue === null) continue;

      const breached = this.isThresholdBreached(rule, metricValue);
      const activeAlertId = this.activeAlertsByRule.get(ruleId);
      const existingActiveAlert = activeAlertId ? this.alerts.get(activeAlertId) : undefined;

      if (breached) {
        if (existingActiveAlert && !existingActiveAlert.resolvedAt) {
          // Deduplicate: update active firing alert in place instead of emitting duplicates
          existingActiveAlert.metadata = {
            ...existingActiveAlert.metadata,
            value: metricValue,
            lastObservedAt: new Date().toISOString(),
            occurrences: (existingActiveAlert.metadata.occurrences ?? 1) + 1,
          };
          this.alerts.set(existingActiveAlert.id, existingActiveAlert);
        } else {
          this.createAlert(rule, metricValue);
        }
      } else if (existingActiveAlert && !existingActiveAlert.resolvedAt) {
        // State transition: firing -> resolved when metric drops back below threshold
        existingActiveAlert.resolvedAt = new Date();
        existingActiveAlert.state = 'resolved';
        existingActiveAlert.metadata = {
          ...existingActiveAlert.metadata,
          resolvedValue: metricValue,
        };
        this.alerts.set(existingActiveAlert.id, existingActiveAlert);
        this.activeAlertsByRule.delete(ruleId);
        this.emit('alert-resolved', existingActiveAlert);

        logger.info('Alert automatically resolved', {
          alertId: existingActiveAlert.id,
          ruleId,
          value: metricValue,
          threshold: rule.threshold,
        });
      }
    }
  }

  private getMetricValue(condition: string): number | null {
    // Parse condition and get metric value
    if (condition.includes('error_rate')) {
      return this.metrics.get('error_rate') ?? 0;
    }
    if (condition.includes('avg_response_time')) {
      return this.metrics.get('avg_response_time') ?? 0;
    }
    if (condition.includes('ai_failure_rate')) {
      return this.metrics.get('ai_failure_rate') ?? 0;
    }
    if (condition.includes('db_connection_failures')) {
      return this.metrics.get('db_connection_failures') ?? 0;
    }
    if (condition.includes('security_events')) {
      return this.metrics.get('security_events') ?? 0;
    }
    if (condition.includes('low_disk_space_alert')) {
      return this.metrics.get('low_disk_space_alert') ?? 0;
    }
    return null;
  }

  private createAlert(rule: AlertRule, value: number) {
    const alertId = `${rule.id}-${Date.now()}`;
    const alert: Alert = {
      id: alertId,
      ruleId: rule.id,
      title: rule.name,
      message: `${rule.name}: ${value} exceeds threshold of ${rule.threshold}`,
      severity: rule.severity,
      state: 'firing',
      timestamp: new Date(),
      acknowledged: false,
      metadata: { value, threshold: rule.threshold, occurrences: 1 }
    };

    this.alerts.set(alertId, alert);
    this.activeAlertsByRule.set(rule.id, alertId);
    this.emit('alert', alert);

    logger.error('Alert triggered', {
      alertId,
      rule: rule.name,
      ruleId: rule.id,
      value,
      threshold: rule.threshold,
      severity: rule.severity,
      state: alert.state,
    });

    // Auto-escalate critical alerts
    if (rule.severity === 'critical') {
      this.escalateAlert(alert);
    } else {
      void this.dispatchToRegisteredSinks(alert);
    }
  }

  private escalateAlert(alert: Alert) {
    logger.error('CRITICAL ALERT ESCALATED', {
      alertId: alert.id,
      ruleId: alert.ruleId,
      title: alert.title,
      message: alert.message,
      severity: alert.severity,
      state: alert.state ?? 'firing',
      metadata: alert.metadata,
      timestamp: alert.timestamp,
    });

    this.emit('critical-alert', alert);

    void this.deliverWebhookNotification(alert);
    void this.dispatchToRegisteredSinks(alert);
  }

  private async deliverWebhookNotification(alert: Alert): Promise<void> {
    const webhookUrl = process.env.ALERT_WEBHOOK_URL?.trim();
    if (!webhookUrl) {
      return;
    }

    try {
      const response = await fetch(webhookUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'CyberDocGen-Alerting/1.0',
        },
        body: JSON.stringify({
          alertId: alert.id,
          ruleId: alert.ruleId,
          title: alert.title,
          message: alert.message,
          severity: alert.severity,
          state: alert.state ?? 'firing',
          timestamp: alert.timestamp.toISOString(),
          metadata: alert.metadata,
        }),
        signal: AbortSignal.timeout(ALERT_WEBHOOK_TIMEOUT_MS),
      });

      if (!response.ok) {
        logger.error('Alert webhook delivery returned non-OK status', {
          alertId: alert.id,
          status: response.status,
        });
      }
    } catch (error) {
      logger.error('Alert webhook delivery failed', {
        alertId: alert.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async dispatchToRegisteredSinks(alert: Alert): Promise<void> {
    if (this.notificationSinks.size === 0) {
      return;
    }

    await Promise.all(
      Array.from(this.notificationSinks).map(async (sink) => {
        try {
          await sink(alert);
        } catch (error) {
          logger.error('Alert notification sink failed', {
            alertId: alert.id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      })
    );
  }

  acknowledgeAlert(alertId: string, userId: string) {
    const alert = this.alerts.get(alertId);
    if (alert) {
      alert.acknowledged = true;
      this.alerts.set(alertId, alert);
      logger.info('Alert acknowledged', { alertId, userId, alertTitle: alert.title });
    }
  }

  resolveAlert(alertId: string, userId: string) {
    const alert = this.alerts.get(alertId);
    if (alert) {
      alert.resolvedAt = new Date();
      alert.state = 'resolved';
      this.alerts.set(alertId, alert);
      if (this.activeAlertsByRule.get(alert.ruleId) === alertId) {
        this.activeAlertsByRule.delete(alert.ruleId);
      }
      logger.info('Alert resolved', { alertId, userId, alertTitle: alert.title });
    }
  }

  getActiveAlerts(): Alert[] {
    return Array.from(this.alerts.values())
      .filter(alert => !alert.resolvedAt)
      .sort((a, b) => {
        const severityOrder = { critical: 4, high: 3, medium: 2, low: 1 };
        return severityOrder[b.severity] - severityOrder[a.severity];
      });
  }

  getAlertMetrics() {
    const alerts = Array.from(this.alerts.values());
    return {
      total: alerts.length,
      active: alerts.filter(a => !a.resolvedAt).length,
      critical: alerts.filter(a => a.severity === 'critical' && !a.resolvedAt).length,
      high: alerts.filter(a => a.severity === 'high' && !a.resolvedAt).length,
      acknowledged: alerts.filter(a => a.acknowledged).length
    };
  }
}

export const alertingService = new AlertingService();
