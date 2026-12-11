-- ==============================================================================
-- BIRDY PAGES: Migration Phase 18 — Comprehensive Security Hardening
-- Idempotent SQL script for Supabase SQL Editor
-- Addresses: C-04, C-05, H-03, H-04, M-04
-- ==============================================================================

-- 0. Ensure required columns exist on public.profiles before updating trigger functions
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS has_lifetime_access BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS subscription_id TEXT;

-- 1. Harden SECURITY DEFINER functions with explicit search_path
CREATE OR REPLACE FUNCTION public.is_admin()
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
BEGIN
  RETURN EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = auth.uid() AND role = 'admin'
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  INSERT INTO public.profiles (
    id,
    email,
    role,
    subscription_status,
    generation_credits,
    has_lifetime_access,
    is_lifetime_free
  )
  VALUES (
    NEW.id,
    COALESCE(NEW.email, ''),
    'user',
    'free',
    0,
    false,
    false
  )
  ON CONFLICT (id) DO UPDATE
  SET email = EXCLUDED.email;

  RETURN NEW;
END;
$$;

-- 2. [C-05 CRITICAL] Close public read access to payment_settings (protects paddle_api_key / allpay_secret_key)
ALTER TABLE public.payment_settings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Public read payment settings" ON public.payment_settings;
DROP POLICY IF EXISTS "Admins update payment settings" ON public.payment_settings;
DROP POLICY IF EXISTS "Admins manage payment settings" ON public.payment_settings;

CREATE POLICY "Admins manage payment settings"
  ON public.payment_settings FOR ALL
  USING (public.is_admin() OR auth.role() = 'service_role')
  WITH CHECK (public.is_admin() OR auth.role() = 'service_role');

-- 3. [M-04] Enforce strict RLS on profiles (drop any legacy self-update policies)
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can update own profile" ON public.profiles;
DROP POLICY IF EXISTS "Users can update their own profile" ON public.profiles;
DROP POLICY IF EXISTS "Allow update profiles" ON public.profiles;
CREATE POLICY "Allow update profiles"
  ON public.profiles FOR UPDATE
  USING (public.is_admin() OR auth.role() = 'service_role')
  WITH CHECK (public.is_admin() OR auth.role() = 'service_role');

-- 4. [H-03] Close direct anonymous inserts into support_tickets (enforce submission via backend API)
ALTER TABLE public.support_tickets ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Anyone can submit support tickets" ON public.support_tickets;
DROP POLICY IF EXISTS "Service role or admin insert support tickets" ON public.support_tickets;
CREATE POLICY "Service role or admin insert support tickets"
  ON public.support_tickets FOR INSERT
  WITH CHECK (public.is_admin() OR auth.role() = 'service_role');

-- 5. [H-04] Lock down public.healthcheck and public.keep_alive_ping() to service_role only
ALTER TABLE public.healthcheck ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Public read and ping healthcheck" ON public.healthcheck;
DROP POLICY IF EXISTS "Allow select healthcheck" ON public.healthcheck;
DROP POLICY IF EXISTS "Allow insert healthcheck" ON public.healthcheck;
DROP POLICY IF EXISTS "Allow update healthcheck" ON public.healthcheck;
DROP POLICY IF EXISTS "Service role manages healthcheck" ON public.healthcheck;

CREATE POLICY "Service role manages healthcheck"
  ON public.healthcheck FOR ALL
  USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');

CREATE OR REPLACE FUNCTION public.keep_alive_ping()
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_profiles_count int := 0;
  v_licenses_count int := 0;
BEGIN
  UPDATE public.healthcheck
  SET last_ping = timezone('utc'::text, now())
  WHERE id = 'birdy_ping';

  SELECT count(*) INTO v_profiles_count FROM public.profiles;
  SELECT count(*) INTO v_licenses_count FROM public.desktop_licenses;

  RETURN json_build_object(
    'status', 'ok',
    'timestamp', timezone('utc'::text, now()),
    'profiles_count', v_profiles_count,
    'licenses_count', v_licenses_count
  );
END;
$$;

REVOKE ALL ON FUNCTION public.keep_alive_ping() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.keep_alive_ping() TO service_role;

-- 6. [C-04] Webhook Idempotency Table (prevents replay / duplicate license minting)
CREATE TABLE IF NOT EXISTS public.processed_webhook_events (
  event_id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

ALTER TABLE public.processed_webhook_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service role manages webhook events" ON public.processed_webhook_events;
CREATE POLICY "Service role manages webhook events"
  ON public.processed_webhook_events FOR ALL
  USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');

-- 7. Atomic credit consumption RPC (prevents race conditions on one-time generation credits)
CREATE OR REPLACE FUNCTION public.consume_generation_credit(p_user_id UUID)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_remaining INTEGER;
BEGIN
  UPDATE public.profiles
  SET generation_credits = generation_credits - 1,
      updated_at = timezone('utc'::text, now())
  WHERE id = p_user_id AND generation_credits > 0
  RETURNING generation_credits INTO v_remaining;

  IF NOT FOUND THEN
    RETURN -1;
  END IF;

  RETURN v_remaining;
END;
$$;

REVOKE ALL ON FUNCTION public.consume_generation_credit(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.consume_generation_credit(UUID) TO service_role;
