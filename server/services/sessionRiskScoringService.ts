/**
 * Session Risk Scoring Service
 * Implements contextual risk assessment for sessions and adaptive authentication
 * using real CIDR IP matching (`ipaddr.js`), circular time-of-day distance, and
 * configurable threat-intelligence IP/CIDR blocklists.
 */

import crypto from "crypto";
import ipaddr from "ipaddr.js";
import { logger } from "../utils/logger";

export interface SessionRiskFactors {
  // Device and Browser
  newDevice: boolean;
  newBrowser: boolean;
  newLocation: boolean;

  // Behavioral
  unusualTime: boolean;
  unusualVelocity: boolean; // Impossible travel
  unusualActivity: boolean;

  // Network
  suspiciousIP: boolean;
  vpnOrProxy: boolean;
  torNetwork: boolean;

  // Historical
  recentFailedLogins: number;
  accountAge: number; // days
  lastSuccessfulLogin?: Date;

  // Context
  highValueOperation: boolean;
  sensitiveDataAccess: boolean;
}

export interface RiskScore {
  score: number; // 0-100
  level: "low" | "medium" | "high" | "critical";
  requiresMFA: boolean;
  requiresStepUp: boolean; // Additional verification
  blockSession: boolean;
  factors: string[];
  confidence: number; // 0-1
  reasoning: string;
}

export interface SessionContext {
  userId: string;
  ipAddress: string;
  userAgent: string;
  location?: {
    country: string;
    city: string;
    lat: number;
    lon: number;
  };
  deviceFingerprint?: string;
  timestamp: Date;
}

export interface UserHistoricalData {
  accountCreatedAt: Date;
  lastLoginAt?: Date;
  lastLoginIP?: string;
  lastLoginLocation?: string;
  typicalLoginTimes: number[]; // Hours of day (0-23)
  knownDevices: string[];
  knownLocations: string[];
  recentFailedAttempts: number;
}

function parseNormalizedIp(raw: string): ipaddr.IPv4 | ipaddr.IPv6 | null {
  const cleaned = (raw || "").trim().replace(/^\[|\]$/g, "");
  if (!cleaned || !ipaddr.isValid(cleaned)) {
    return null;
  }
  const parsed = ipaddr.parse(cleaned);
  if (parsed.kind() === "ipv6" && (parsed as ipaddr.IPv6).isIPv4MappedAddress()) {
    return (parsed as ipaddr.IPv6).toIPv4Address();
  }
  return parsed;
}

function matchesAnyCidr(ipAddress: string, envList: string | undefined): boolean {
  if (!envList?.trim()) return false;
  const parsedIp = parseNormalizedIp(ipAddress);
  if (!parsedIp) return false;

  const entries = envList
    .split(",")
    .map((e) => e.trim())
    .filter(Boolean);

  for (const rule of entries) {
    try {
      if (rule.includes("/")) {
        const [rangeAddr, prefixLen] = ipaddr.parseCIDR(rule);
        const normalizedRange =
          rangeAddr.kind() === "ipv6" && (rangeAddr as ipaddr.IPv6).isIPv4MappedAddress()
            ? (rangeAddr as ipaddr.IPv6).toIPv4Address()
            : rangeAddr;
        if (parsedIp.kind() !== normalizedRange.kind()) continue;
        if (parsedIp.kind() === "ipv4") {
          if ((parsedIp as ipaddr.IPv4).match(normalizedRange as ipaddr.IPv4, prefixLen)) return true;
        } else if ((parsedIp as ipaddr.IPv6).match(normalizedRange as ipaddr.IPv6, prefixLen)) {
          return true;
        }
      } else {
        const ruleIp = parseNormalizedIp(rule);
        if (ruleIp && parsedIp.kind() === ruleIp.kind() && parsedIp.toNormalizedString() === ruleIp.toNormalizedString()) {
          return true;
        }
      }
    } catch {
      // Skip malformed CIDR entries
    }
  }
  return false;
}

class SessionRiskScoringService {
  private readonly RISK_WEIGHTS = {
    newDevice: 15,
    newBrowser: 10,
    newLocation: 20,
    unusualTime: 5,
    unusualVelocity: 30,
    unusualActivity: 15,
    suspiciousIP: 25,
    vpnOrProxy: 10,
    torNetwork: 35,
    recentFailedLogins: 20,
    newAccount: 10,
    highValueOperation: 15,
    sensitiveDataAccess: 10,
  };

  private readonly MFA_THRESHOLD = 40;
  private readonly STEP_UP_THRESHOLD = 60;
  private readonly BLOCK_THRESHOLD = 80;

  /**
   * Calculate session risk score
   */
  async calculateRiskScore(
    sessionContext: SessionContext,
    historicalData: UserHistoricalData,
    operationContext?: {
      operation: string;
      isHighValue?: boolean;
      isSensitiveData?: boolean;
    }
  ): Promise<RiskScore> {
    try {
      logger.info("Calculating session risk score", {
        userId: sessionContext.userId,
        ipAddress: sessionContext.ipAddress,
      });

      const factors = await this.analyzeRiskFactors(
        sessionContext,
        historicalData,
        operationContext
      );

      const score = this.calculateWeightedScore(factors);
      const level = this.determineRiskLevel(score);
      const requiresMFA = score >= this.MFA_THRESHOLD;
      const requiresStepUp = score >= this.STEP_UP_THRESHOLD;
      const blockSession = score >= this.BLOCK_THRESHOLD;
      const reasoning = this.buildReasoning(factors, score);
      const confidence = this.calculateConfidence(factors, historicalData);

      const riskScore: RiskScore = {
        score,
        level,
        requiresMFA,
        requiresStepUp,
        blockSession,
        factors: this.getActiveFactors(factors),
        confidence,
        reasoning,
      };

      logger.info("Risk score calculated", {
        userId: sessionContext.userId,
        score,
        level,
        requiresMFA,
        blockSession,
      });

      return riskScore;
    } catch (error: any) {
      logger.error("Failed to calculate risk score", {
        error: error.message,
        userId: sessionContext.userId,
      });

      // Fail secure - require MFA & step-up on scoring error
      return {
        score: 100,
        level: "critical",
        requiresMFA: true,
        requiresStepUp: true,
        blockSession: false,
        factors: ["error_calculating_risk"],
        confidence: 0,
        reasoning: "Error calculating risk score - requiring MFA as precaution",
      };
    }
  }

  private async analyzeRiskFactors(
    sessionContext: SessionContext,
    historicalData: UserHistoricalData,
    operationContext?: {
      operation: string;
      isHighValue?: boolean;
      isSensitiveData?: boolean;
    }
  ): Promise<SessionRiskFactors> {
    const deviceFingerprint = sessionContext.deviceFingerprint ||
      this.generateDeviceFingerprint(sessionContext.userAgent, sessionContext.ipAddress);

    const newDevice = !historicalData.knownDevices.includes(deviceFingerprint);
    const newBrowser = this.isNewBrowser(sessionContext.userAgent, historicalData);

    const locationKey = sessionContext.location
      ? `${sessionContext.location.country}-${sessionContext.location.city}`
      : sessionContext.ipAddress;
    const newLocation = !historicalData.knownLocations.includes(locationKey);

    const currentHour = sessionContext.timestamp.getUTCHours();
    const unusualTime = this.isUnusualTime(currentHour, historicalData.typicalLoginTimes);

    const unusualVelocity = this.checkImpossibleTravel(
      sessionContext,
      historicalData.lastLoginAt,
      historicalData.lastLoginLocation
    );

    const suspiciousIP = this.isSuspiciousIP(sessionContext.ipAddress);
    const vpnOrProxy = this.isVPNOrProxy(sessionContext.ipAddress);
    const torNetwork = this.isTorNetwork(sessionContext.ipAddress);

    const accountAgeMs = Date.now() - historicalData.accountCreatedAt.getTime();
    const accountAge = Math.floor(accountAgeMs / (1000 * 60 * 60 * 24));

    const highValueOperation = operationContext?.isHighValue || false;
    const sensitiveDataAccess = operationContext?.isSensitiveData || false;

    return {
      newDevice,
      newBrowser,
      newLocation,
      unusualTime,
      unusualVelocity,
      unusualActivity: false,
      suspiciousIP,
      vpnOrProxy,
      torNetwork,
      recentFailedLogins: historicalData.recentFailedAttempts,
      accountAge,
      lastSuccessfulLogin: historicalData.lastLoginAt,
      highValueOperation,
      sensitiveDataAccess,
    };
  }

  private calculateWeightedScore(factors: SessionRiskFactors): number {
    let score = 0;

    if (factors.newDevice) score += this.RISK_WEIGHTS.newDevice;
    if (factors.newBrowser) score += this.RISK_WEIGHTS.newBrowser;
    if (factors.newLocation) score += this.RISK_WEIGHTS.newLocation;
    if (factors.unusualTime) score += this.RISK_WEIGHTS.unusualTime;
    if (factors.unusualVelocity) score += this.RISK_WEIGHTS.unusualVelocity;
    if (factors.unusualActivity) score += this.RISK_WEIGHTS.unusualActivity;
    if (factors.suspiciousIP) score += this.RISK_WEIGHTS.suspiciousIP;
    if (factors.vpnOrProxy) score += this.RISK_WEIGHTS.vpnOrProxy;
    if (factors.torNetwork) score += this.RISK_WEIGHTS.torNetwork;
    if (factors.highValueOperation) score += this.RISK_WEIGHTS.highValueOperation;
    if (factors.sensitiveDataAccess) score += this.RISK_WEIGHTS.sensitiveDataAccess;

    if (factors.recentFailedLogins > 0) {
      score += Math.min(factors.recentFailedLogins * 5, this.RISK_WEIGHTS.recentFailedLogins);
    }

    if (factors.accountAge < 7) {
      score += this.RISK_WEIGHTS.newAccount;
    }

    return Math.min(score, 100);
  }

  private determineRiskLevel(score: number): "low" | "medium" | "high" | "critical" {
    if (score >= 80) return "critical";
    if (score >= 60) return "high";
    if (score >= 40) return "medium";
    return "low";
  }

  private buildReasoning(factors: SessionRiskFactors, _score: number): string {
    const reasons: string[] = [];

    if (factors.torNetwork) reasons.push("Login from Tor network");
    if (factors.unusualVelocity) reasons.push("Impossible travel detected");
    if (factors.suspiciousIP) reasons.push("Suspicious IP address");
    if (factors.newLocation) reasons.push("New geographic location");
    if (factors.newDevice) reasons.push("New device detected");
    if (factors.recentFailedLogins > 0) {
      reasons.push(`${factors.recentFailedLogins} recent failed login(s)`);
    }
    if (factors.vpnOrProxy) reasons.push("VPN or proxy detected");
    if (factors.highValueOperation) reasons.push("High-value operation");
    if (factors.accountAge < 7) reasons.push("Recently created account");

    if (reasons.length === 0) {
      return "Normal session activity";
    }

    return reasons.join("; ");
  }

  private calculateConfidence(
    factors: SessionRiskFactors,
    historicalData: UserHistoricalData
  ): number {
    let confidence = 0.5;

    if (historicalData.knownDevices.length > 5) confidence += 0.1;
    if (historicalData.knownLocations.length > 3) confidence += 0.1;
    if (factors.accountAge > 30) confidence += 0.2;
    if (historicalData.lastLoginAt) confidence += 0.1;

    return Math.min(confidence, 1.0);
  }

  private getActiveFactors(factors: SessionRiskFactors): string[] {
    const active: string[] = [];

    if (factors.newDevice) active.push("new_device");
    if (factors.newBrowser) active.push("new_browser");
    if (factors.newLocation) active.push("new_location");
    if (factors.unusualTime) active.push("unusual_time");
    if (factors.unusualVelocity) active.push("impossible_travel");
    if (factors.suspiciousIP) active.push("suspicious_ip");
    if (factors.vpnOrProxy) active.push("vpn_proxy");
    if (factors.torNetwork) active.push("tor_network");
    if (factors.recentFailedLogins > 0) active.push("failed_logins");
    if (factors.accountAge < 7) active.push("new_account");
    if (factors.highValueOperation) active.push("high_value_op");
    if (factors.sensitiveDataAccess) active.push("sensitive_data");

    return active;
  }

  private generateDeviceFingerprint(userAgent: string, ipAddress: string): string {
    const data = `${userAgent}:${ipAddress}`;
    return crypto.createHash("sha256").update(data).digest("hex").substring(0, 32);
  }

  private isNewBrowser(userAgent: string, historicalData: UserHistoricalData): boolean {
    const browser = userAgent.toLowerCase();
    const knownBrowsers = historicalData.knownDevices
      .map((d) => d.toLowerCase())
      .join(" ");

    if (browser.includes("chrome") && knownBrowsers.includes("chrome")) return false;
    if (browser.includes("firefox") && knownBrowsers.includes("firefox")) return false;
    if (browser.includes("safari") && knownBrowsers.includes("safari")) return false;
    if (browser.includes("edg") && knownBrowsers.includes("edg")) return false;

    return true;
  }

  /**
   * Circular 24-hour distance check so midnight wrap-around (e.g. 23:00 vs 01:00) is handled properly.
   */
  private isUnusualTime(currentHour: number, typicalHours: number[]): boolean {
    if (typicalHours.length === 0) return false;

    return !typicalHours.some((hour) => {
      const diff = Math.abs(hour - currentHour);
      const circularDiff = Math.min(diff, 24 - diff);
      return circularDiff <= 2;
    });
  }

  private checkImpossibleTravel(
    sessionContext: SessionContext,
    lastLoginAt?: Date,
    lastLoginLocation?: string
  ): boolean {
    if (!lastLoginAt || !lastLoginLocation || !sessionContext.location) {
      return false;
    }

    const timeDiffMs = sessionContext.timestamp.getTime() - lastLoginAt.getTime();
    if (timeDiffMs < 0) return false;
    const timeDiffHours = timeDiffMs / (1000 * 60 * 60);

    if (timeDiffHours > 1) {
      return false;
    }

    const currentLocation = `${sessionContext.location.country}-${sessionContext.location.city}`;
    if (currentLocation === lastLoginLocation) {
      return false;
    }

    const currentCountry = sessionContext.location.country;
    const lastCountry = lastLoginLocation.split("-")[0];

    return currentCountry !== lastCountry;
  }

  /**
   * Checks IP against configured threat-intel CIDR blocklist (`SUSPICIOUS_IP_CIDRS`).
   */
  private isSuspiciousIP(ipAddress: string): boolean {
    return matchesAnyCidr(ipAddress, process.env.SUSPICIOUS_IP_CIDRS);
  }

  /**
   * Checks IP against configured VPN/Proxy CIDR list (`VPN_PROXY_CIDRS`).
   */
  private isVPNOrProxy(ipAddress: string): boolean {
    return matchesAnyCidr(ipAddress, process.env.VPN_PROXY_CIDRS);
  }

  /**
   * Checks IP against configured Tor exit-node CIDR/IP list (`TOR_EXIT_IPS`).
   */
  private isTorNetwork(ipAddress: string): boolean {
    return matchesAnyCidr(ipAddress, process.env.TOR_EXIT_IPS);
  }

  shouldRequireMFA(riskScore: RiskScore): boolean {
    return riskScore.requiresMFA || riskScore.score >= this.MFA_THRESHOLD;
  }

  shouldBlockSession(riskScore: RiskScore): boolean {
    return riskScore.blockSession || riskScore.score >= this.BLOCK_THRESHOLD;
  }
}

export const sessionRiskScoringService = new SessionRiskScoringService();
