import { createClient } from '@supabase/supabase-js';

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL || 'https://jezhiebjkbpuidabhvav.supabase.co';
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY || 'sb_publishable_06RsSpB-EhaTncT7xgsCHA_5L7Prauz';

export const supabase = createClient(supabaseUrl, supabaseAnonKey);

/**
 * Keep-alive is now handled exclusively server-side via GitHub Actions
 * using SUPABASE_SERVICE_ROLE_KEY (public.healthcheck is locked down to service_role).
 * Kept as a safe no-op export for backwards compatibility with App.jsx.
 */
export async function pingSupabaseKeepAlive() {
  return;
}
