-- ════════════════════════════════════════════════════════════════════════════
-- PixelVerse — Vault AI Quota & Per-User Usage Hardening
-- Run in Supabase SQL Editor. Idempotent (safe to re-run).
-- ════════════════════════════════════════════════════════════════════════════

-- 1. Provider-level daily quota log (UTC-day buckets, race-safe upsert)
CREATE TABLE IF NOT EXISTS public.api_quota_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL CHECK (provider IN ('groq', 'gemini', 'openrouter')),
  date_utc date NOT NULL,
  requests_used int NOT NULL DEFAULT 0,
  vision_requests_used int NOT NULL DEFAULT 0, -- only relevant for gemini
  tokens_est bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, date_utc)
);

-- 2. Per-user Vault message counter (separate from Orb/daily_usage system)
CREATE TABLE IF NOT EXISTS public.vault_usage_log (
  user_id uuid NOT NULL,
  date_utc date NOT NULL,
  messages_used int NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, date_utc)
);

-- 3. Atomic provider quota increment — single round-trip, no midnight race
CREATE OR REPLACE FUNCTION public.increment_api_quota(
  p_provider text,
  p_date date,
  p_requests int DEFAULT 1,
  p_vision int DEFAULT 0,
  p_tokens bigint DEFAULT 0
) RETURNS void
LANGUAGE sql
AS $$
  INSERT INTO public.api_quota_log (provider, date_utc, requests_used, vision_requests_used, tokens_est, updated_at)
  VALUES (p_provider, p_date, p_requests, p_vision, p_tokens, now())
  ON CONFLICT (provider, date_utc)
  DO UPDATE SET
    requests_used = public.api_quota_log.requests_used + p_requests,
    vision_requests_used = public.api_quota_log.vision_requests_used + p_vision,
    tokens_est = public.api_quota_log.tokens_est + p_tokens,
    updated_at = now();
$$;

-- 4. Atomic per-user Vault message increment — returns the NEW count
CREATE OR REPLACE FUNCTION public.increment_vault_usage(
  p_user_id uuid,
  p_date date
) RETURNS int
LANGUAGE plpgsql
AS $$
DECLARE
  v_count int;
BEGIN
  INSERT INTO public.vault_usage_log (user_id, date_utc, messages_used, updated_at)
  VALUES (p_user_id, p_date, 1, now())
  ON CONFLICT (user_id, date_utc)
  DO UPDATE SET
    messages_used = public.vault_usage_log.messages_used + 1,
    updated_at = now()
  RETURNING messages_used INTO v_count;
  RETURN v_count;
END;
$$;
