/**
 * LLM Provider Circuit Breaker & Automatic Failover Engine
 * Prevents user hangs on upstream 429 rate limits, 503 overloads, or connection failures.
 */

export type CircuitState = "CLOSED" | "OPEN" | "HALF_OPEN";

export interface CircuitMetrics {
  failures: number;
  lastFailureTime: number;
  state: CircuitState;
}

export class CircuitBreaker {
  private static instance: CircuitBreaker;
  private readonly metrics: Map<string, CircuitMetrics> = new Map();
  private readonly failureThreshold = 3;
  private readonly recoveryTimeoutMs = 30_000; // 30s cooldown before retry

  private constructor() {}

  public static get shared(): CircuitBreaker {
    if (!CircuitBreaker.instance) {
      CircuitBreaker.instance = new CircuitBreaker();
    }
    return CircuitBreaker.instance;
  }

  public isAvailable(providerName: string): boolean {
    const metric = this.metrics.get(providerName);
    if (!metric) return true;

    if (metric.state === "OPEN") {
      const now = Date.now();
      if (now - metric.lastFailureTime > this.recoveryTimeoutMs) {
        metric.state = "HALF_OPEN";
        return true;
      }
      return false;
    }

    return true;
  }

  public recordSuccess(providerName: string): void {
    const metric = this.metrics.get(providerName);
    if (metric) {
      metric.failures = 0;
      metric.state = "CLOSED";
    }
  }

  public recordFailure(providerName: string, statusCode?: number): void {
    let metric = this.metrics.get(providerName);
    if (!metric) {
      metric = { failures: 0, lastFailureTime: 0, state: "CLOSED" };
      this.metrics.set(providerName, metric);
    }

    metric.failures++;
    metric.lastFailureTime = Date.now();

    // 429 Rate Limit or multiple 5xx triggers immediate circuit open
    if (statusCode === 429 || metric.failures >= this.failureThreshold) {
      metric.state = "OPEN";
      console.warn(
        `[CircuitBreaker] Provider '${providerName}' circuit OPENED (failures: ${metric.failures}, code: ${statusCode}). Routing traffic to fallback.`
      );
    }
  }

  public reset(providerName?: string): void {
    if (providerName) {
      this.metrics.delete(providerName);
    } else {
      this.metrics.clear();
    }
  }
}

