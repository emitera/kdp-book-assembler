#!/usr/bin/env node

/**
 * Enterprise Supabase Multi-Service Keep-Alive Script (Birdy Pages)
 * Purpose: Prevent Supabase project auto-pause by executing multi-subsystem
 * active operations (Database Transactions, PostgREST CRUD, and GoTrue Auth API).
 * 
 * Frequency: Twice daily (via GitHub Actions cron)
 */

const rawUrl = (process.env.SUPABASE_URL || '').trim();
const SUPABASE_URL = (rawUrl || 'https://jezhiebjkbpuidabhvav.supabase.co').replace(/\/$/, '');

// Administrative service role key provides full access to keep DB and Auth engines warm
const SERVICE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
const ANON_KEY = (process.env.SUPABASE_ANON_KEY || 'sb_publishable_06RsSpB-EhaTncT7xgsCHA_5L7Prauz').trim();
const ACTIVE_KEY = SERVICE_KEY || ANON_KEY;

const PING_ID = 'birdy_ping';

async function runKeepAlive() {
  const timestamp = new Date().toISOString();
  console.log(`[KeepAlive] ========================================================`);
  console.log(`[KeepAlive] Starting Supabase Multi-Service Ping at ${timestamp}`);
  console.log(`[KeepAlive] Target Project: ${SUPABASE_URL}`);
  console.log(`[KeepAlive] Auth Mode: ${SERVICE_KEY ? 'SERVICE_ROLE (Admin Full Access)' : 'ANON_KEY (Public Access)'}`);
  if (!SERVICE_KEY) {
    console.log(`[KeepAlive] Recommendation: Add SUPABASE_SERVICE_ROLE_KEY to GitHub Secrets for comprehensive DB & Auth coverage.`);
  }
  console.log(`[KeepAlive] ========================================================`);

  let writeSuccess = false;
  let readSuccess = false;
  const results = [];

  // ------------------------------------------------------------------
  // 1. RPC STORED PROCEDURE PING (Postgres WAL & Transaction Activity)
  // ------------------------------------------------------------------
  try {
    const startTime = Date.now();
    const rpcUrl = `${SUPABASE_URL}/rest/v1/rpc/keep_alive_ping`;
    const rpcRes = await fetch(rpcUrl, {
      method: 'POST',
      headers: {
        'apikey': ACTIVE_KEY,
        'Authorization': `Bearer ${ACTIVE_KEY}`,
        'Content-Type': 'application/json'
      }
    });

    const elapsed = Date.now() - startTime;
    if (rpcRes.ok) {
      const data = await rpcRes.json();
      console.log(`[KeepAlive] [1/6] RPC keep_alive_ping: SUCCESS (${rpcRes.status}, ${elapsed}ms)`, data);
      writeSuccess = true;
      readSuccess = true;
      results.push({ test: 'rpc_keep_alive_ping', status: 'OK', latencyMs: elapsed });
    } else {
      console.log(`[KeepAlive] [1/6] RPC keep_alive_ping: Skipped/Unavailable (${rpcRes.status})`);
      results.push({ test: 'rpc_keep_alive_ping', status: 'SKIPPED', code: rpcRes.status });
    }
  } catch (err) {
    console.warn(`[KeepAlive] [1/6] RPC Error: ${err.message}`);
    results.push({ test: 'rpc_keep_alive_ping', status: 'ERROR', error: err.message });
  }

  // ------------------------------------------------------------------
  // 2. PRIMARY REST WRITE: Table "healthcheck" Upsert
  // ------------------------------------------------------------------
  try {
    const startTime = Date.now();
    const healthcheckUrl = `${SUPABASE_URL}/rest/v1/healthcheck?on_conflict=id`;
    const res = await fetch(healthcheckUrl, {
      method: 'POST',
      headers: {
        'apikey': ACTIVE_KEY,
        'Authorization': `Bearer ${ACTIVE_KEY}`,
        'Content-Type': 'application/json',
        'Prefer': 'resolution=merge-duplicates,return=representation'
      },
      body: JSON.stringify([
        {
          id: PING_ID,
          last_ping: timestamp,
          note: 'Automated GitHub Actions multi-service keep-alive ping'
        }
      ])
    });

    const elapsed = Date.now() - startTime;
    if (res.ok) {
      const data = await res.json();
      console.log(`[KeepAlive] [2/6] Table healthcheck: UPSERT SUCCESS (${res.status}, ${elapsed}ms)`);
      writeSuccess = true;
      results.push({ test: 'healthcheck_upsert', status: 'OK', latencyMs: elapsed });
    } else {
      const txt = await res.text();
      console.warn(`[KeepAlive] [2/6] Table healthcheck: FAILED (${res.status}): ${txt}`);
      results.push({ test: 'healthcheck_upsert', status: 'FAIL', code: res.status });
    }
  } catch (err) {
    console.warn(`[KeepAlive] [2/6] Table healthcheck Error: ${err.message}`);
    results.push({ test: 'healthcheck_upsert', status: 'ERROR', error: err.message });
  }

  // ------------------------------------------------------------------
  // 3. CORE TABLE READ: Table "profiles" Count Query
  // ------------------------------------------------------------------
  try {
    const startTime = Date.now();
    const profilesUrl = `${SUPABASE_URL}/rest/v1/profiles?select=count`;
    const res = await fetch(profilesUrl, {
      method: 'GET',
      headers: {
        'apikey': ACTIVE_KEY,
        'Authorization': `Bearer ${ACTIVE_KEY}`,
        'Range-Unit': 'items',
        'Prefer': 'count=exact'
      }
    });

    const elapsed = Date.now() - startTime;
    if (res.ok) {
      const data = await res.json();
      const contentRange = res.headers.get('content-range') || '';
      console.log(`[KeepAlive] [3/6] Table profiles: SELECT SUCCESS (${res.status}, ${elapsed}ms, range: ${contentRange})`);
      readSuccess = true;
      results.push({ test: 'profiles_count', status: 'OK', latencyMs: elapsed });
    } else {
      console.warn(`[KeepAlive] [3/6] Table profiles: Status ${res.status}`);
      results.push({ test: 'profiles_count', status: 'STATUS_' + res.status, code: res.status });
    }
  } catch (err) {
    console.warn(`[KeepAlive] [3/6] Table profiles Error: ${err.message}`);
    results.push({ test: 'profiles_count', status: 'ERROR', error: err.message });
  }

  // ------------------------------------------------------------------
  // 4. CORE TABLE READ: Table "desktop_licenses" Count Query
  // ------------------------------------------------------------------
  try {
    const startTime = Date.now();
    const licensesUrl = `${SUPABASE_URL}/rest/v1/desktop_licenses?select=count`;
    const res = await fetch(licensesUrl, {
      method: 'GET',
      headers: {
        'apikey': ACTIVE_KEY,
        'Authorization': `Bearer ${ACTIVE_KEY}`,
        'Range-Unit': 'items',
        'Prefer': 'count=exact'
      }
    });

    const elapsed = Date.now() - startTime;
    if (res.ok) {
      console.log(`[KeepAlive] [4/6] Table desktop_licenses: SELECT SUCCESS (${res.status}, ${elapsed}ms)`);
      readSuccess = true;
      results.push({ test: 'desktop_licenses_count', status: 'OK', latencyMs: elapsed });
    } else {
      results.push({ test: 'desktop_licenses_count', status: 'STATUS_' + res.status, code: res.status });
    }
  } catch (err) {
    results.push({ test: 'desktop_licenses_count', status: 'ERROR', error: err.message });
  }

  // ------------------------------------------------------------------
  // 5. CORE TABLE READ: Table "payment_settings" Query
  // ------------------------------------------------------------------
  try {
    const startTime = Date.now();
    const payUrl = `${SUPABASE_URL}/rest/v1/payment_settings?select=id,active_gateway&limit=1`;
    const res = await fetch(payUrl, {
      method: 'GET',
      headers: {
        'apikey': ACTIVE_KEY,
        'Authorization': `Bearer ${ACTIVE_KEY}`
      }
    });

    const elapsed = Date.now() - startTime;
    if (res.ok) {
      console.log(`[KeepAlive] [5/6] Table payment_settings: SELECT SUCCESS (${res.status}, ${elapsed}ms)`);
      readSuccess = true;
      results.push({ test: 'payment_settings', status: 'OK', latencyMs: elapsed });
    } else {
      results.push({ test: 'payment_settings', status: 'STATUS_' + res.status, code: res.status });
    }
  } catch (err) {
    results.push({ test: 'payment_settings', status: 'ERROR', error: err.message });
  }

  // ------------------------------------------------------------------
  // 6. GOTRUE AUTH ENGINE ACTIVITY: Admin Users Query
  // ------------------------------------------------------------------
  if (SERVICE_KEY) {
    try {
      const startTime = Date.now();
      const authUrl = `${SUPABASE_URL}/auth/v1/admin/users?page=1&per_page=1`;
      const res = await fetch(authUrl, {
        method: 'GET',
        headers: {
          'apikey': SERVICE_KEY,
          'Authorization': `Bearer ${SERVICE_KEY}`
        }
      });

      const elapsed = Date.now() - startTime;
      if (res.ok) {
        const data = await res.json();
        const userCount = data?.users?.length || 0;
        console.log(`[KeepAlive] [6/6] GoTrue Auth Engine: SUCCESS (${res.status}, ${elapsed}ms, users inspected: ${userCount})`);
        readSuccess = true;
        results.push({ test: 'gotrue_auth_query', status: 'OK', latencyMs: elapsed });
      } else {
        results.push({ test: 'gotrue_auth_query', status: 'FAIL', code: res.status });
      }
    } catch (err) {
      results.push({ test: 'gotrue_auth_query', status: 'ERROR', error: err.message });
    }
  } else {
    console.log(`[KeepAlive] [6/6] GoTrue Auth Engine: Skipped (Requires SUPABASE_SERVICE_ROLE_KEY)`);
    results.push({ test: 'gotrue_auth_query', status: 'SKIPPED_NO_SERVICE_KEY' });
  }

  // ------------------------------------------------------------------
  // SUMMARY EVALUATION
  // ------------------------------------------------------------------
  console.log(`[KeepAlive] ========================================================`);
  console.log(`[KeepAlive] Summary: Write=${writeSuccess ? 'SUCCESS' : 'FAILED'}, Read=${readSuccess ? 'SUCCESS' : 'FAILED'}`);
  console.log(`[KeepAlive] Detailed Execution Matrix:`, JSON.stringify(results, null, 2));
  console.log(`[KeepAlive] ========================================================`);

  if (writeSuccess || readSuccess) {
    console.log(`[KeepAlive] RESULT: Supabase database and API gateway traffic verified. Project active.`);
    process.exit(0);
  } else {
    console.error(`[KeepAlive] CRITICAL ERROR: All keep-alive endpoints failed to reach Supabase.`);
    process.exit(1);
  }
}

runKeepAlive();
