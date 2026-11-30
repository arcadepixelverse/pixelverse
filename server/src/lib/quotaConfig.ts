/**
 * AI Provider Safety Ceilings — Vault service quota budgets.
 *
 * These are INTERNAL safety limits set BELOW the real free-tier provider
 * ceilings so a single Render instance never trips upstream 429s:
 *
 *   Groq        : 30 RPM / 14,400 RPD  → we budget 12,000/day (workhorse)
 *   Gemini      : ~10 RPM / ~500 RPD   → we budget 400/day total (bottleneck)
 *   Gemini Vision: subset of Gemini    → we budget 150 vision calls/day
 *   OpenRouter  : ~20 RPM / 50 RPD free → we budget 40/day (emergency only)
 *
 * Tune everything from this one file.
 */

export const AI_PROVIDER_LIMITS = {
  groq: {
    dailyRequests: 12_000,
    /** @deprecated alias kept for readability at call sites */
    dailySafeLimit: 12_000,
  },
  gemini: {
    dailyRequests: 400,
    dailySafeLimit: 400,
    visionDailyRequests: 150,
    visionDailySafeLimit: 150,
  },
  openrouter: {
    dailyRequests: 40,
    dailySafeLimit: 40,
  },
} as const;

export type AiProviderName = keyof typeof AI_PROVIDER_LIMITS;

/** Per-user Vault message caps (separate from the Orb system). */
export const VAULT_USER_LIMITS = {
  free: 30,
  vip: 75,
} as const;

export const CIRCUIT_BREAKER = {
  /** Consecutive failures before a provider is cooled down */
  failureThreshold: 2,
  /** Cooldown duration once threshold is hit */
  cooldownMs: 5 * 60 * 1000,
} as const;

export const VAULT_LIMITS = {
  /** Approximate token budget for chat history sent to providers */
  historyTokenBudget: 2000,
  /** Hard cap on history entries before token trimming (safety bound) */
  maxHistoryMessages: 40,
  /** Max base64 image payload (~3MB binary) */
  maxImageBase64Length: 4_200_000,
} as const;
