import { HttpException, HttpStatus, Injectable, OnModuleDestroy } from "@nestjs/common";
import type { Response } from "express";

export const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;
export const MODELS_CACHE_TTL_MS = 5 * 60_000;
const SWEEP_INTERVAL_MS = 60_000;

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAt: number;
  retryAfterSec: number;
}

export interface RateLimitStore {
  checkAndIncrement(
    key: string,
    limit: number,
    windowMs: number,
    now?: number,
  ): RateLimitResult;
  acquire(key: string, max: number): (() => void) | null;
  getActiveCount(key: string): number;
}

export interface RateLimitConfig {
  windowMs: number;
  chatStreamRateLimit: number;
  chatStreamMaxConcurrency: number;
  modelsRateLimit: number;
  modelsMaxConcurrency: number;
  mcpRateLimit: number;
  mcpMaxConcurrency: number;
  mcpIpRateLimit: number;
  mcpKeysCreateRateLimit: number;
  mcpMgmtRateLimit: number;
}

function readPositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : fallback;
}

export function getRateLimitConfig(): RateLimitConfig {
  return {
    windowMs: DEFAULT_RATE_LIMIT_WINDOW_MS,
    chatStreamRateLimit: readPositiveIntEnv("CHAT_STREAM_RATE_LIMIT", 20),
    chatStreamMaxConcurrency: readPositiveIntEnv("CHAT_STREAM_MAX_CONCURRENCY", 2),
    modelsRateLimit: readPositiveIntEnv("MODELS_RATE_LIMIT", 10),
    modelsMaxConcurrency: readPositiveIntEnv("MODELS_MAX_CONCURRENCY", 2),
    mcpRateLimit: readPositiveIntEnv("MCP_RATE_LIMIT", 60),
    mcpMaxConcurrency: readPositiveIntEnv("MCP_MAX_CONCURRENCY", 5),
    mcpIpRateLimit: readPositiveIntEnv("MCP_IP_RATE_LIMIT", 30),
    mcpKeysCreateRateLimit: readPositiveIntEnv("MCP_KEYS_CREATE_RATE_LIMIT", 10),
    mcpMgmtRateLimit: readPositiveIntEnv("MCP_MGMT_RATE_LIMIT", 60),
  };
}

export function applyRateLimitHeaders(res: Response, result: RateLimitResult): void {
  res.setHeader("X-RateLimit-Limit", String(result.limit));
  res.setHeader("X-RateLimit-Remaining", String(Math.max(0, result.remaining)));
  res.setHeader("X-RateLimit-Reset", String(Math.ceil(result.resetAt / 1000)));
  if (!result.allowed) {
    res.setHeader("Retry-After", String(Math.max(1, result.retryAfterSec)));
  }
}

export function sendRestRateLimitError(
  res: Response,
  result: RateLimitResult,
  code: "RATE_LIMITED" | "CONCURRENCY_LIMITED",
  message: string,
): void {
  applyRateLimitHeaders(res, result);
  res.status(HttpStatus.TOO_MANY_REQUESTS).json({
    statusCode: HttpStatus.TOO_MANY_REQUESTS,
    code,
    message,
    retryAfterSec: Math.max(1, result.retryAfterSec),
  });
}

export function sendMcpRateLimitError(
  res: Response,
  result: RateLimitResult,
  message: string,
): void {
  applyRateLimitHeaders(res, result);
  res.status(HttpStatus.TOO_MANY_REQUESTS).json({
    jsonrpc: "2.0",
    error: { code: -32000, message },
    id: null,
  });
}

export function createRestRateLimitException(
  res: Response,
  result: RateLimitResult,
  code: "RATE_LIMITED" | "CONCURRENCY_LIMITED",
  message: string,
): HttpException {
  applyRateLimitHeaders(res, result);
  return new HttpException(
    {
      statusCode: HttpStatus.TOO_MANY_REQUESTS,
      code,
      message,
      retryAfterSec: Math.max(1, result.retryAfterSec),
    },
    HttpStatus.TOO_MANY_REQUESTS,
  );
}

export function createMcpRateLimitException(
  res: Response,
  result: RateLimitResult,
  message: string,
): HttpException {
  applyRateLimitHeaders(res, result);
  return new HttpException(
    {
      jsonrpc: "2.0",
      error: { code: -32000, message },
      id: null,
    },
    HttpStatus.TOO_MANY_REQUESTS,
  );
}

interface Bucket {
  count: number;
  resetAt: number;
}

@Injectable()
export class RateLimitService implements RateLimitStore, OnModuleDestroy {
  private readonly buckets = new Map<string, Bucket>();
  private readonly active = new Map<string, number>();
  private readonly sweepTimer: NodeJS.Timeout;

  constructor() {
    this.sweepTimer = setInterval(() => this.sweep(), SWEEP_INTERVAL_MS);
    this.sweepTimer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.sweepTimer);
  }

  checkAndIncrement(
    key: string,
    limit: number,
    windowMs: number,
    now = Date.now(),
  ): RateLimitResult {
    let bucket = this.buckets.get(key);
    if (!bucket || now >= bucket.resetAt) {
      bucket = { count: 0, resetAt: now + windowMs };
      this.buckets.set(key, bucket);
    }

    if (bucket.count >= limit) {
      return {
        allowed: false,
        limit,
        remaining: 0,
        resetAt: bucket.resetAt,
        retryAfterSec: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)),
      };
    }

    bucket.count += 1;
    return {
      allowed: true,
      limit,
      remaining: Math.max(0, limit - bucket.count),
      resetAt: bucket.resetAt,
      retryAfterSec: 0,
    };
  }

  acquire(key: string, max: number): (() => void) | null {
    const current = this.active.get(key) ?? 0;
    if (current >= max) return null;

    this.active.set(key, current + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (this.active.get(key) ?? 0) - 1;
      if (next <= 0) {
        this.active.delete(key);
      } else {
        this.active.set(key, next);
      }
    };
  }

  getActiveCount(key: string): number {
    return this.active.get(key) ?? 0;
  }

  sweep(now = Date.now()): number {
    let removed = 0;
    for (const [key, bucket] of this.buckets.entries()) {
      if (now >= bucket.resetAt) {
        this.buckets.delete(key);
        removed += 1;
      }
    }
    return removed;
  }
}
