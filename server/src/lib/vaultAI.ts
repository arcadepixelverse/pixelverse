/**
 * Vault AI Service — quota-aware provider selection, circuit breaking,
 * failover execution, and per-user daily caps for The Vault feature.
 *
 * Provider order (text): Groq → Gemini → OpenRouter
 * Provider order (vision): Gemini only (only provider with vision on free tier)
 *
 * All quotas persist in Supabase `api_quota_log` (UTC-day buckets, atomic
 * upsert via `increment_api_quota` RPC). Circuit-breaker state is in-memory
 * per server instance — acceptable for a single Render instance.
 */

import Groq from 'groq-sdk';
import OpenAI from 'openai';
import { GoogleGenAI } from '@google/genai';
import { supabaseAdmin } from './supabaseAdmin';
import {
  AI_PROVIDER_LIMITS,
  CIRCUIT_BREAKER,
  VAULT_LIMITS,
  VAULT_USER_LIMITS,
  type AiProviderName,
} from './quotaConfig';

// ── Types ────────────────────────────────────────────────────────────────────

export type VaultChatRole = 'system' | 'user' | 'assistant';
export interface VaultChatMessage {
  role: VaultChatRole;
  content: string;
}
export type VaultRequestType = 'text' | 'vision';

export class VaultServiceUnavailableError extends Error {
  readonly code = 'SERVICE_RESTING';
  constructor(message = 'The Vault needs a moment to recharge.') {
    super(message);
    this.name = 'VaultServiceUnavailableError';
  }
}

export class VisionQuotaExhaustedError extends Error {
  readonly code = 'VISION_RESTING';
  constructor(message = 'Image reading is resting right now — text chat still works though.') {
    super(message);
    this.name = 'VisionQuotaExhaustedError';
  }
}

export class VaultVisionError extends Error {
  readonly code = 'VISION_ERROR';
  constructor(message = 'Image analysis is temporarily unavailable — try sending text only.') {
    super(message);
    this.name = 'VaultVisionError';
  }
}

export class VaultUserCapExceededError extends Error {
  readonly code = 'USER_CAP_REACHED';
  constructor(
    message = "You've used up today's Vault sessions — come back tomorrow, or upgrade to VIP for more room to talk."
  ) {
    super(message);
    this.name = 'VaultUserCapExceededError';
  }
}

// ── Provider quota log (Supabase api_quota_log) ───────────────────────────────

function utcToday(): string {
  return new Date().toISOString().slice(0, 10); // YYYY-MM-DD, UTC
}

interface QuotaRow {
  requests_used: number;
  vision_requests_used: number;
}

/** Read today's quota row for a provider. Returns zeros on miss/error. */
async function getProviderUsage(provider: AiProviderName): Promise<QuotaRow> {
  try {
    const { data, error } = await supabaseAdmin
      .from('api_quota_log')
      .select('requests_used, vision_requests_used')
      .eq('provider', provider)
      .eq('date_utc', utcToday())
      .maybeSingle();
    if (error || !data) return { requests_used: 0, vision_requests_used: 0 };
    return {
      requests_used: Number(data.requests_used) || 0,
      vision_requests_used: Number(data.vision_requests_used) || 0,
    };
  } catch {
    return { requests_used: 0, vision_requests_used: 0 };
  }
}

/** Atomic increment via RPC — safe across midnight UTC rollover. */
async function incrementProviderUsage(
  provider: AiProviderName,
  opts: { requests?: number; vision?: number; tokens?: number } = {}
): Promise<void> {
  try {
    await supabaseAdmin.rpc('increment_api_quota', {
      p_provider: provider,
      p_date: utcToday(),
      p_requests: opts.requests ?? 1,
      p_vision: opts.vision ?? 0,
      p_tokens: opts.tokens ?? 0,
    });
  } catch (err) {
    console.warn(`[vaultAI] Failed to increment quota for ${provider}:`, err);
  }
}

// ── Circuit breaker (in-memory, per instance) ────────────────────────────────

interface BreakerState {
  failures: number;
  cooldownUntil: number; // epoch ms, 0 = not cooling down
}
const circuitBreakers = new Map<AiProviderName, BreakerState>();

function getBreaker(provider: AiProviderName): BreakerState {
  let b = circuitBreakers.get(provider);
  if (!b) {
    b = { failures: 0, cooldownUntil: 0 };
    circuitBreakers.set(provider, b);
  }
  return b;
}

function isCoolingDown(provider: AiProviderName): boolean {
  return getBreaker(provider).cooldownUntil > Date.now();
}

function recordSuccess(provider: AiProviderName): void {
  const b = getBreaker(provider);
  b.failures = 0;
  b.cooldownUntil = 0;
}

function recordFailure(provider: AiProviderName, err: any): void {
  const b = getBreaker(provider);
  b.failures += 1;
  const rateLimited = err?.status === 429 || /429|rate.?limit/i.test(String(err?.message || ''));
  const serverErr = (err?.status ?? 0) >= 500;
  if ((rateLimited || serverErr) && b.failures >= CIRCUIT_BREAKER.failureThreshold) {
    b.cooldownUntil = Date.now() + CIRCUIT_BREAKER.cooldownMs;
    console.warn(`[vaultAI] Circuit OPEN for ${provider} until ${new Date(b.cooldownUntil).toISOString()} (${b.failures} consecutive failures)`);
  }
}

/**
 * Read-only snapshot of the in-memory circuit breaker state, for admin
 * reporting. `cooldownUntil` is an ISO string only while a provider is
 * actively cooling down (future timestamp), otherwise null. Exposed here so
 * admin routes never duplicate the breaker map.
 */
export interface CircuitBreakerStatus {
  failures: number;
  cooldownUntil: string | null;
}

export function getCircuitBreakerStatus(): Record<AiProviderName, CircuitBreakerStatus> {
  const providers: AiProviderName[] = ['groq', 'gemini', 'openrouter'];
  const out = {} as Record<AiProviderName, CircuitBreakerStatus>;
  for (const provider of providers) {
    const b = getBreaker(provider);
    out[provider] = {
      failures: b.failures,
      cooldownUntil:
        b.cooldownUntil > Date.now() ? new Date(b.cooldownUntil).toISOString() : null,
    };
  }
  return out;
}

// ── Provider eligibility ─────────────────────────────────────────────────────

const TEXT_PROVIDER_ORDER: AiProviderName[] = ['groq', 'gemini', 'openrouter'];

function dailyLimitFor(provider: AiProviderName): number {
  return AI_PROVIDER_LIMITS[provider].dailySafeLimit;
}

function visionLimit(): number {
  return AI_PROVIDER_LIMITS.gemini.visionDailySafeLimit;
}

/**
 * Returns the ordered list of eligible providers for a request type.
 * Vision → Gemini only (or empty + caller maps to VISION_QUOTA_EXHAUSTED).
 * Text  → Groq → Gemini → OpenRouter, skipping quota-exceeded and
 *         circuit-broken providers.
 */
export async function getEligibleProviders(type: VaultRequestType): Promise<AiProviderName[]> {
  if (type === 'vision') {
    const usage = await getProviderUsage('gemini');
    if (usage.requests_used >= dailyLimitFor('gemini')) return [];
    if (usage.vision_requests_used >= visionLimit()) return [];
    if (isCoolingDown('gemini')) return [];
    return ['gemini'];
  }

  const eligible: AiProviderName[] = [];
  for (const provider of TEXT_PROVIDER_ORDER) {
    if (isCoolingDown(provider)) continue;
    const usage = await getProviderUsage(provider);
    if (usage.requests_used >= dailyLimitFor(provider)) continue;
    eligible.push(provider);
  }
  return eligible;
}

// ── Raw provider calls ───────────────────────────────────────────────────────

function hasKey(provider: AiProviderName): boolean {
  switch (provider) {
    case 'groq':
      return !!process.env.GROQ_API_KEY && process.env.GROQ_API_KEY !== 'your-groq-api-key';
    case 'gemini':
      return !!(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || process.env.GOOGLE_GENAI_API_KEY)
        && (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || process.env.GOOGLE_GENAI_API_KEY) !== 'your-gemini-api-key';
    case 'openrouter':
      return !!process.env.OPENROUTER_API_KEY && process.env.OPENROUTER_API_KEY !== 'your-openrouter-api-key';
  }
}

async function callGroq(messages: VaultChatMessage[], jsonMode: boolean): Promise<string> {
  const groq = new Groq({ apiKey: process.env.GROQ_API_KEY! });
  const completion = await groq.chat.completions.create({
    model: 'openai/gpt-oss-20b',
    messages: messages as any,
    response_format: jsonMode ? { type: 'json_object' } : undefined,
  });
  const content = completion.choices[0]?.message?.content || '';
  if (!content.trim()) throw new Error('Empty response from Groq');
  return content;
}

async function callGeminiText(messages: VaultChatMessage[], jsonMode: boolean): Promise<string> {
  const key = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || process.env.GOOGLE_GENAI_API_KEY!;
  const ai = new GoogleGenAI({ apiKey: key });
  const systemInstruction = messages.find((m) => m.role === 'system')?.content;
  const contents = messages
    .filter((m) => m.role !== 'system')
    .map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] }));

  const modelName = process.env.GEMINI_MODEL || 'gemini-3.1-flash-lite';
  try {
    const res = await ai.models.generateContent({
      model: modelName,
      contents,
      config: {
        systemInstruction: systemInstruction || undefined,
        responseMimeType: jsonMode ? 'application/json' : undefined,
      },
    });
    const content = res.text || '';
    if (!content.trim()) throw new Error('Empty response from Gemini');
    return content;
  } catch (err: any) {
    // Fallback model on transient failure
    const retry = await ai.models.generateContent({
      model: 'gemini-flash-latest',
      contents,
      config: {
        systemInstruction: systemInstruction || undefined,
        responseMimeType: jsonMode ? 'application/json' : undefined,
      },
    });
    const content = retry.text || '';
    if (!content.trim()) throw err;
    return content;
  }
}

async function callOpenRouter(messages: VaultChatMessage[], jsonMode: boolean): Promise<string> {
  const openrouter = new OpenAI({
    apiKey: process.env.OPENROUTER_API_KEY!,
    baseURL: 'https://openrouter.ai/api/v1',
  });
  let completion;
  try {
    completion = await openrouter.chat.completions.create({
      model: 'meta-llama/llama-3.3-70b-instruct:free',
      messages: messages as any,
      response_format: jsonMode ? { type: 'json_object' } : undefined,
    });
  } catch (err: any) {
    if (err?.status === 404 || /unavailable for free|not found/i.test(String(err?.message || ''))) {
      completion = await openrouter.chat.completions.create({
        model: 'meta-llama/llama-3.3-70b-instruct',
        messages: messages as any,
        response_format: jsonMode ? { type: 'json_object' } : undefined,
      });
    } else {
      throw err;
    }
  }
  const content = completion.choices[0]?.message?.content || '';
  if (!content.trim()) throw new Error('Empty response from OpenRouter');
  return content;
}

async function callProviderText(provider: AiProviderName, messages: VaultChatMessage[], jsonMode: boolean): Promise<string> {
  switch (provider) {
    case 'groq': return callGroq(messages, jsonMode);
    case 'gemini': return callGeminiText(messages, jsonMode);
    case 'openrouter': return callOpenRouter(messages, jsonMode);
  }
}

// ── Public API ───────────────────────────────────────────────────────────────

/**
 * Ordered eligible providers for a request type.
 * Throws VisionQuotaExhaustedError when Gemini's vision sub-budget is spent.
 */
export async function selectProvider(type: VaultRequestType): Promise<AiProviderName[]> {
  const eligible = await getEligibleProviders(type);
  if (type === 'vision' && eligible.length === 0) {
    throw new VisionQuotaExhaustedError();
  }
  return eligible;
}

/**
 * Failover wrapper: tries each eligible provider in order, applies circuit
 * breaker on failure, increments quota log for the provider that succeeded.
 * Throws VaultServiceUnavailableError (Vault-toned, no provider internals).
 */
export async function callAIWithFailover(
  messages: VaultChatMessage[],
  type: VaultRequestType = 'text',
  opts: { jsonMode?: boolean } = {}
): Promise<string> {
  const eligible = await selectProvider(type);
  const attempts = eligible.filter(hasKey);
  if (attempts.length === 0) {
    throw new VaultServiceUnavailableError();
  }

  const errors: Record<string, string> = {};
  for (const provider of attempts) {
    try {
      const content = await callProviderText(provider, messages, opts.jsonMode === true);
      recordSuccess(provider);
      await incrementProviderUsage(provider, { requests: 1 });
      return content;
    } catch (err: any) {
      errors[provider] = String(err?.message || err).slice(0, 200);
      recordFailure(provider, err);
      console.warn(`[vaultAI] Provider ${provider} failed, failing over:`, errors[provider]);
    }
  }

  console.error('[vaultAI] ALL PROVIDERS FAILED:', errors);
  throw new VaultServiceUnavailableError();
}

/**
 * Gemini Vision call for image analysis — the ONLY vision-capable provider.
 * Enforces the separate vision sub-budget before attempting.
 *
 * Tries active multimodal models in order; if all fail it throws a
 * VaultVisionError so the route can return a structured 503 instead of a 500.
 */
const GEMINI_VISION_MODELS = ['gemini-2.5-flash', 'gemini-2.0-flash'];

export async function callGeminiVision(
  messages: VaultChatMessage[],
  imageBase64: string,
  imageMimeType: string
): Promise<string> {
  const eligible = await selectProvider('vision'); // throws VISION_QUOTA_EXHAUSTED
  if (eligible.length === 0 || !hasKey('gemini')) {
    throw new VaultServiceUnavailableError();
  }

  const key = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || process.env.GOOGLE_GENAI_API_KEY!;
  const ai = new GoogleGenAI({ apiKey: key });
  const systemInstruction = messages.find((m) => m.role === 'system')?.content;
  const historyMsgs = messages.filter((m) => m.role !== 'system').slice(-VAULT_LIMITS.maxHistoryMessages);

  const contents = [
    ...historyMsgs.map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }],
    })),
    {
      role: 'user',
      parts: [
        { inlineData: { mimeType: imageMimeType, data: imageBase64 } },
        { text: 'Please look at this image and respond naturally in the Vault conversation.' },
      ],
    },
  ];

  let lastErr: any;
  for (const model of GEMINI_VISION_MODELS) {
    try {
      const res = await ai.models.generateContent({
        model,
        contents,
        config: { systemInstruction: systemInstruction || undefined, temperature: 0.85 },
      });
      const content = res.text?.trim() || '';
      if (!content) throw new Error('Empty vision response');
      recordSuccess('gemini');
      await incrementProviderUsage('gemini', { requests: 1, vision: 1 });
      return content;
    } catch (err: any) {
      lastErr = err;
      console.error('[Vault Vision Error]:', err?.message || err);
    }
  }

  recordFailure('gemini', lastErr);
  throw new VaultVisionError();
}

// ── Token-budget history trimming ────────────────────────────────────────────

/**
 * Rough token estimate: ~4 chars per token. Good enough for budget shaping —
 * no external tokenizer needed for a chat-history trim.
 */
export function estimateTokens(text: string): number {
  return Math.ceil((text || '').length / 4);
}

/**
 * Trim history to fit within VAULT_LIMITS.historyTokenBudget estimated tokens.
 * Walks newest→oldest, keeping messages until the budget is exhausted.
 * Always retains at least the last 4 messages (context floor) — logs a
 * warning when that floor itself exceeds the budget.
 */
export function trimHistoryByTokenBudget<T extends { content?: string; text?: string }>(
  history: T[]
): T[] {
  const budget = 2000; // VAULT_LIMITS.historyTokenBudget
  const MIN_KEEP = 4;
  if (history.length <= MIN_KEEP) return history;

  const kept: T[] = [];
  let used = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i];
    const tokens = estimateTokens(String(msg.content ?? msg.text ?? ''));
    if (kept.length >= MIN_KEEP && used + tokens > budget) break;
    kept.unshift(msg);
    used += tokens;
  }
  if (kept.length === MIN_KEEP && history.length > MIN_KEEP) {
    const floorTokens = kept.reduce((sum, m) => sum + estimateTokens(String(m.content ?? m.text ?? '')), 0);
    if (floorTokens > budget) {
      console.warn(`[vaultAI] History floor (${MIN_KEEP} msgs ≈ ${floorTokens} tokens) exceeds budget ${budget}`);
    }
  }
  return kept;
}

// ── Per-user daily Vault cap ─────────────────────────────────────────────────

export interface VaultUserQuota {
  allowed: boolean;
  cap: number;
  used: number;
  unlimited: boolean;
}

/**
 * Check + describe a user's remaining Vault messages for today (UTC).
 * Owner → unlimited. VIP → 75/day. Free → 30/day.
 */
export async function getVaultUserQuota(
  userId: string,
  isVip: boolean,
  isOwner: boolean
): Promise<VaultUserQuota> {
  if (isOwner) {
    return { allowed: true, cap: Infinity, used: 0, unlimited: true };
  }
  const cap = isVip ? VAULT_USER_LIMITS.vip : VAULT_USER_LIMITS.free;
  try {
    const { data } = await supabaseAdmin
      .from('vault_usage_log')
      .select('messages_used')
      .eq('user_id', userId)
      .eq('date_utc', utcToday())
      .maybeSingle();
    const used = Number(data?.messages_used) || 0;
    return { allowed: used < cap, cap, used, unlimited: false };
  } catch {
    // Fail open on lookup error — the increment RPC still guards abuse loosely
    return { allowed: true, cap, used: 0, unlimited: false };
  }
}

/** Atomically consume one Vault message for the user. Returns new count. */
export async function consumeVaultMessage(userId: string): Promise<number> {
  const { data, error } = await supabaseAdmin.rpc('increment_vault_usage', {
    p_user_id: userId,
    p_date: utcToday(),
  });
  if (error) {
    console.warn('[vaultAI] Failed to increment vault usage:', error);
    return -1;
  }
  return Number(data) || 0;
}
