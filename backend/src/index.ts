import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { createCheckoutSession } from './billing';
import { verifyUserSession, verifyAdminUser, verifyPaddleWebhookSignature } from './auth';
import { getSupabaseClient } from './db';

type Bindings = {
  SUPABASE_URL: string;
  SUPABASE_SERVICE_ROLE_KEY: string;
  JWT_SECRET: string;
  FRONTEND_URL?: string;
  RESEND_API_KEY?: string;
  SUPPORT_EMAIL?: string;
  PADDLE_API_KEY?: string;
  PADDLE_VENDOR_ID?: string;
  PADDLE_WEBHOOK_SECRET?: string;
};

type Variables = {
  adminUser?: { id: string; email?: string };
};

const app = new Hono<{ Bindings: Bindings; Variables: Variables }>();

// Enable CORS for frontend requests
app.use('/*', cors({
  origin: (origin) => {
    const allowed = [
      'https://birdypages.io',
      'https://www.birdypages.io',
      'https://kdp-smart-assembler.pages.dev',
      'http://localhost:5173',
      'http://localhost:3000'
    ];
    if (!origin) {
      return 'https://birdypages.io';
    }
    if (allowed.includes(origin) || origin.endsWith('.kdp-smart-assembler.pages.dev')) {
      return origin;
    }
    return 'https://birdypages.io';
  },
  allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization', 'x-paddle-signature', 'Paddle-Signature', 'paddle-signature'],
  exposeHeaders: ['Content-Length'],
  maxAge: 600
}));

app.get('/', (c) => c.text('Birdy Pages Backend API Running (Paddle MoR Exclusive)'));

// ==============================================================================
// SECURITY HELPERS & RATE LIMITER
// ==============================================================================

const ALLOWED_ROLES = new Set(['user', 'admin']);
const ALLOWED_PLANS = new Set(['free', 'onetime', 'monthly', 'yearly', 'canceled', 'lifetime']);
const ALLOWED_TICKET_CATEGORIES = new Set(['general', 'billing', 'technical', 'feature']);
const ALLOWED_TICKET_STATUSES = new Set(['open', 'in_progress', 'resolved', 'closed']);
const ALLOWED_CHECKOUT_TYPES = new Set(['project_pass', 'subscription', 'subscription_monthly', 'subscription_yearly']);

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const HARDWARE_ID_REGEX = /^[A-Za-z0-9._:-]{4,128}$/;

function escapeHtml(input: unknown): string {
  return String(input ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeHeaderValue(input: unknown): string {
  return String(input ?? '').replace(/[\r\n]+/g, ' ').trim();
}

function maskEmail(email?: string | null): string | undefined {
  if (!email || !email.includes('@')) return undefined;
  const [local, domain] = email.split('@');
  if (local.length <= 2) return `${local[0] || '*'}***@${domain}`;
  return `${local.slice(0, 2)}***@${domain}`;
}

function maskApiKey(key?: string | null): string {
  if (!key) return '';
  if (key.length <= 8) return '••••••••';
  return `${key.slice(0, 4)}••••••••${key.slice(-4)}`;
}

interface RateLimitRecord {
  count: number;
  resetAt: number;
}
const rateLimitMap = new Map<string, RateLimitRecord>();

/**
 * In-memory sliding window rate limiter (first line of defense; pair with Cloudflare WAF Rate Limiting)
 */
function isRateLimited(key: string, limit: number, windowMs: number): boolean {
  const now = Date.now();
  const record = rateLimitMap.get(key);
  if (!record || record.resetAt < now) {
    rateLimitMap.set(key, { count: 1, resetAt: now + windowMs });
    return false;
  }
  if (record.count >= limit) {
    return true;
  }
  record.count++;
  return false;
}

/**
 * Generate Cryptographic License Key Format: BIRDY-XXXX-XXXX-XXXX
 */
function generateLicenseKey(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // Avoid ambiguous chars (0, O, 1, I)
  const getRandomBlock = (len: number) => {
    let result = '';
    const randomBytes = new Uint8Array(len);
    crypto.getRandomValues(randomBytes);
    for (let i = 0; i < len; i++) {
      result += chars[randomBytes[i] % chars.length];
    }
    return result;
  };
  return `BIRDY-${getRandomBlock(4)}-${getRandomBlock(4)}-${getRandomBlock(4)}`;
}

/**
 * Send Transactional Email via Resend API
 */
async function sendResendEmail(
  env: Bindings,
  to: string,
  subject: string,
  html: string,
  replyTo?: string
) {
  const apiKey = env.RESEND_API_KEY;
  if (!apiKey) {
    console.warn('[Resend] RESEND_API_KEY is not configured. Email not dispatched.');
    return false;
  }
  try {
    const fromEmail = env.SUPPORT_EMAIL || 'support@birdypages.io';
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: `Birdy Pages <${fromEmail}>`,
        to: [sanitizeHeaderValue(to)],
        reply_to: replyTo ? sanitizeHeaderValue(replyTo) : undefined,
        subject: sanitizeHeaderValue(subject),
        html
      })
    });
    return res.ok;
  } catch (err) {
    console.error('[Resend] Error dispatching email:', err);
    return false;
  }
}

/**
 * Helper to send HTML-escaped email notification to support@birdypages.io
 */
async function sendSupportEmail(
  env: Bindings,
  ticket: { email: string; subject: string; category: string; message: string; userId?: string | null; ticketId?: string }
) {
  const supportEmail = env.SUPPORT_EMAIL || 'support@birdypages.io';
  const safeEmail = escapeHtml(ticket.email);
  const safeSubject = escapeHtml(ticket.subject);
  const safeCategory = escapeHtml(ticket.category.toUpperCase());
  const safeMessage = escapeHtml(ticket.message);
  const safeUserId = escapeHtml(ticket.userId || 'Guest (Not authenticated)');
  const safeTicketId = escapeHtml(ticket.ticketId || 'N/A');

  const emailHtml = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; padding: 24px; color: #1e293b; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 16px; background-color: #ffffff;">
      <div style="border-bottom: 2px solid #6366f1; padding-bottom: 12px; margin-bottom: 16px;">
        <h2 style="color: #4f46e5; margin: 0; font-size: 20px;">Birdy Pages Support Request</h2>
        <span style="font-size: 12px; color: #64748b;">Ticket ID: ${safeTicketId}</span>
      </div>
      <table style="width: 100%; font-size: 14px; margin-bottom: 20px; border-collapse: collapse;">
        <tr>
          <td style="font-weight: bold; width: 130px; color: #475569; padding: 6px 0;">From Email:</td>
          <td style="padding: 6px 0;"><span style="color: #4f46e5; font-weight: 600;">${safeEmail}</span></td>
        </tr>
        <tr>
          <td style="font-weight: bold; color: #475569; padding: 6px 0;">User ID:</td>
          <td style="padding: 6px 0;">${safeUserId}</td>
        </tr>
        <tr>
          <td style="font-weight: bold; color: #475569; padding: 6px 0;">Category:</td>
          <td style="padding: 6px 0;"><span style="background: #eef2ff; color: #4338ca; padding: 3px 8px; border-radius: 6px; font-weight: 600; font-size: 12px;">${safeCategory}</span></td>
        </tr>
        <tr>
          <td style="font-weight: bold; color: #475569; padding: 6px 0;">Subject:</td>
          <td style="padding: 6px 0; font-weight: 600;">${safeSubject}</td>
        </tr>
      </table>
      <div style="background: #f8fafc; border-left: 4px solid #6366f1; padding: 16px; border-radius: 8px; font-size: 14px; line-height: 1.6; white-space: pre-wrap; color: #334155;">${safeMessage}</div>
      <div style="margin-top: 24px; font-size: 11px; color: #94a3b8; text-align: center; border-top: 1px solid #f1f5f9; padding-top: 12px;">
        Birdy Pages Automated Support Notification • ${new Date().toUTCString()}
      </div>
    </div>
  `;

  await sendResendEmail(
    env,
    supportEmail,
    `[Support - ${sanitizeHeaderValue(ticket.category.toUpperCase())}] ${sanitizeHeaderValue(ticket.subject)}`,
    emailHtml,
    ticket.email
  );
}

// ==============================================================================
// 1. PADDLE WEBHOOK ROUTE (Merchant of Record — Strict Fail-Closed)
// ==============================================================================
/**
 * Paddle Webhook Endpoint (transaction.completed, subscription.created, subscription.canceled)
 * POST /api/webhooks/paddle
 */
app.post('/api/webhooks/paddle', async (c) => {
  const supabase = getSupabaseClient(c.env);

  try {
    // STRICT FAIL-CLOSED: Reject all webhook requests if secret is not configured
    if (!c.env.PADDLE_WEBHOOK_SECRET) {
      console.error('[Paddle Webhook] CRITICAL: PADDLE_WEBHOOK_SECRET is not configured. Rejecting webhook (fail-closed).');
      return c.json({ error: 'Webhook verification secret is not configured' }, 503);
    }

    const rawBody = await c.req.text();
    const signatureHeader =
      c.req.header('paddle-signature') ||
      c.req.header('Paddle-Signature') ||
      c.req.header('x-paddle-signature');

    const isValid = await verifyPaddleWebhookSignature(rawBody, signatureHeader, c.env.PADDLE_WEBHOOK_SECRET);
    if (!isValid) {
      console.error('[Paddle Webhook] Rejected: Invalid or expired webhook signature');
      return c.json({ error: 'Unauthorized: Invalid webhook signature' }, 401);
    }

    let event: any;
    try {
      event = JSON.parse(rawBody);
    } catch {
      return c.json({ error: 'Invalid JSON payload' }, 400);
    }

    const eventType = String(event.event_type || event.alert_name || '');
    const data = event.data || event;
    const eventId = String(event.event_id || event.notification_id || `${eventType}:${data.id || ''}`);

    console.log(`[Paddle Webhook] Verified event: ${eventType} (${eventId})`);

    // Idempotency guard: prevent duplicate processing / replay within the 5-min window
    if (eventId && eventId !== ':') {
      const { error: idempError } = await supabase
        .from('processed_webhook_events')
        .insert({
          event_id: eventId,
          event_type: eventType
        });

      if (idempError) {
        // Postgres unique_violation (23505) means this event was already processed
        if (idempError.code === '23505') {
          console.log(`[Paddle Webhook] Duplicate event ignored: ${eventId}`);
          return c.json({ received: true, duplicate: true });
        }
        console.warn('[Paddle Webhook] Idempotency log warning:', idempError.message);
      }
    }

    if (eventType === 'transaction.completed' || eventType === 'subscription.created') {
      const customerEmail = data.customer?.email || data.user_email || data.customer_email;
      const customData = data.custom_data || {};
      let userId = customData.userId || customData.user_id;

      // Lookup user if userId not provided in customData
      if (!userId && customerEmail) {
        const { data: profile } = await supabase
          .from('profiles')
          .select('id')
          .ilike('email', customerEmail)
          .maybeSingle();
        userId = profile?.id;
      }

      // Determine plan strictly by matching Paddle's verified price_id against payment_settings
      const { data: pSettings } = await supabase
        .from('payment_settings')
        .select('paddle_price_onetime, paddle_price_monthly, paddle_price_yearly')
        .eq('id', 'global')
        .maybeSingle();

      const purchasedPriceId: string | undefined =
        data.items?.[0]?.price?.id || data.items?.[0]?.price_id;

      let resolvedPlan: 'onetime' | 'monthly' | 'yearly' = 'monthly';
      if (purchasedPriceId && pSettings) {
        if (purchasedPriceId === pSettings.paddle_price_onetime) {
          resolvedPlan = 'onetime';
        } else if (purchasedPriceId === pSettings.paddle_price_yearly) {
          resolvedPlan = 'yearly';
        } else if (purchasedPriceId === pSettings.paddle_price_monthly) {
          resolvedPlan = 'monthly';
        }
      } else if (customData.plan_type === 'onetime' || customData.type === 'project_pass') {
        resolvedPlan = 'onetime';
      } else if (customData.plan_type === 'yearly' || customData.type === 'subscription_yearly') {
        resolvedPlan = 'yearly';
      }

      // Compute expiration for subscriptions
      let expiresAt: string | null = null;
      if (resolvedPlan === 'monthly') {
        const d = new Date();
        d.setDate(d.getDate() + 31);
        expiresAt = d.toISOString();
      } else if (resolvedPlan === 'yearly') {
        const d = new Date();
        d.setDate(d.getDate() + 366);
        expiresAt = d.toISOString();
      }

      const licenseKey = generateLicenseKey();

      if (userId) {
        if (resolvedPlan === 'onetime') {
          // One-time pass: add +1 generation credit
          const { data: currentProfile } = await supabase
            .from('profiles')
            .select('generation_credits, subscription_status')
            .eq('id', userId)
            .maybeSingle();

          const nextCredits = (currentProfile?.generation_credits || 0) + 1;
          await supabase
            .from('profiles')
            .update({
              generation_credits: nextCredits,
              subscription_status:
                currentProfile?.subscription_status === 'monthly' ||
                currentProfile?.subscription_status === 'yearly' ||
                currentProfile?.subscription_status === 'lifetime'
                  ? currentProfile.subscription_status
                  : 'onetime',
              updated_at: new Date().toISOString()
            })
            .eq('id', userId);
        } else {
          // Monthly / Yearly subscription: activate profile + issue time-bound desktop license
          await supabase.from('desktop_licenses').insert({
            user_id: userId,
            license_key: licenseKey,
            status: 'active',
            expires_at: expiresAt
          });

          await supabase
            .from('profiles')
            .update({
              subscription_status: resolvedPlan,
              subscription_expires_at: expiresAt,
              updated_at: new Date().toISOString()
            })
            .eq('id', userId);
        }
      }

      // Send License Key Email for subscriptions via Resend (never return license_key in HTTP response)
      if (customerEmail && resolvedPlan !== 'onetime') {
        const safeSupport = escapeHtml(c.env.SUPPORT_EMAIL || 'support@birdypages.io');
        const emailHtml = `
          <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 12px; background-color: #ffffff;">
            <h2 style="color: #4f46e5; text-align: center; margin-top: 0;">Welcome to Birdy Pages Desktop &amp; Pro!</h2>
            <p style="color: #334155; font-size: 15px;">Thank you for your purchase. Here is your official license key for Birdy Pages:</p>
            <div style="background: #f1f5f9; padding: 16px; border-radius: 8px; text-align: center; margin: 24px 0; border: 1px solid #cbd5e1;">
              <span style="font-size: 24px; font-family: monospace; font-weight: bold; letter-spacing: 2px; color: #1e293b;">${escapeHtml(licenseKey)}</span>
            </div>
            <p style="color: #64748b; font-size: 14px; line-height: 1.5;">
              Enter this key in the Birdy Pages Desktop app to activate all Pro features, local AI upscaling, and unlimited zero-crop book generation.
            </p>
            <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 24px 0;" />
            <p style="color: #94a3b8; font-size: 12px; text-align: center; margin-bottom: 0;">
              Questions? Reach us anytime at ${safeSupport}
            </p>
          </div>
        `;

        await sendResendEmail(
          c.env,
          customerEmail,
          'Your Birdy Pages License Key',
          emailHtml
        );
      }

      return c.json({ received: true });
    }

    if (eventType === 'subscription.canceled' || eventType === 'subscription.past_due') {
      const customerEmail = data.customer?.email || data.user_email;
      const customData = data.custom_data || {};
      let userId = customData.userId || customData.user_id;

      if (!userId && customerEmail) {
        const { data: profile } = await supabase
          .from('profiles')
          .select('id, has_lifetime_access, is_lifetime_free')
          .ilike('email', customerEmail)
          .maybeSingle();
        userId = profile?.id;
      }

      if (userId) {
        const { data: profile } = await supabase
          .from('profiles')
          .select('id, has_lifetime_access, is_lifetime_free')
          .eq('id', userId)
          .maybeSingle();

        // Do not downgrade lifetime users
        if (!profile?.has_lifetime_access && !profile?.is_lifetime_free) {
          await supabase
            .from('profiles')
            .update({
              subscription_status: 'canceled',
              subscription_expires_at: new Date().toISOString(),
              updated_at: new Date().toISOString()
            })
            .eq('id', userId);

          // Revoke active desktop licenses tied to this canceled subscription
          await supabase
            .from('desktop_licenses')
            .update({
              status: 'revoked',
              updated_at: new Date().toISOString()
            })
            .eq('user_id', userId)
            .eq('status', 'active');
        }
      }

      return c.json({ received: true });
    }

    return c.json({ received: true });
  } catch (err: any) {
    console.error('[Paddle Webhook Error]', err);
    return c.json({ error: 'Webhook processing failed' }, 500);
  }
});

// ==============================================================================
// 2. DESKTOP BRIDGE: CLIENT LICENSE VALIDATION ENDPOINT
// ==============================================================================
/**
 * Desktop App License Validation
 * POST /api/desktop/validate-license
 */
app.post('/api/desktop/validate-license', async (c) => {
  const clientIp = c.req.header('cf-connecting-ip') || 'unknown';
  if (isRateLimited(`license:${clientIp}`, 20, 60_000)) {
    return c.json({ valid: false, error: 'RATE_LIMIT_EXCEEDED', message: 'Too many license validation requests. Please wait a minute.' }, 429);
  }

  let body: { license_key?: string; hardware_id?: string };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ valid: false, error: 'INVALID_JSON' }, 400);
  }

  const licenseKey = typeof body.license_key === 'string' ? body.license_key.trim().toUpperCase() : '';
  const hardwareId = typeof body.hardware_id === 'string' ? body.hardware_id.trim() : '';

  if (!licenseKey || licenseKey.length < 6 || licenseKey.length > 64) {
    return c.json({ valid: false, error: 'INVALID_PARAMETERS', message: 'Valid license_key is required' }, 400);
  }
  if (!hardwareId || !HARDWARE_ID_REGEX.test(hardwareId)) {
    return c.json({ valid: false, error: 'INVALID_PARAMETERS', message: 'Valid hardware_id is required' }, 400);
  }

  const supabase = getSupabaseClient(c.env);

  const { data: license, error } = await supabase
    .from('desktop_licenses')
    .select('*, profiles:user_id(email, subscription_status, subscription_expires_at, has_lifetime_access, is_lifetime_free)')
    .eq('license_key', licenseKey)
    .maybeSingle();

  if (error || !license) {
    return c.json({ valid: false, error: 'INVALID_KEY', message: 'License key not found' }, 404);
  }

  if (license.status === 'revoked') {
    return c.json({ valid: false, error: 'REVOKED', message: 'License has been revoked' }, 403);
  }

  if (license.status === 'expired' || (license.expires_at && new Date(license.expires_at) < new Date())) {
    return c.json({ valid: false, error: 'EXPIRED', message: 'License has expired' }, 403);
  }

  const ownerProfile = license.profiles as any;
  const isLifetime = Boolean(
    ownerProfile?.has_lifetime_access ||
    ownerProfile?.is_lifetime_free ||
    ownerProfile?.subscription_status === 'lifetime'
  );

  if (ownerProfile && !isLifetime && ownerProfile.subscription_status === 'canceled') {
    return c.json({ valid: false, error: 'SUBSCRIPTION_CANCELED', message: 'Associated subscription has been canceled' }, 403);
  }

  // Atomic Device Binding: Prevents TOCTOU race condition on first activation
  if (!license.hardware_id) {
    const { data: bound } = await supabase
      .from('desktop_licenses')
      .update({ hardware_id: hardwareId, updated_at: new Date().toISOString() })
      .eq('id', license.id)
      .is('hardware_id', null)
      .select('id, hardware_id')
      .maybeSingle();

    if (!bound) {
      // Concurrent request already bound this license; verify match
      const { data: refreshed } = await supabase
        .from('desktop_licenses')
        .select('hardware_id')
        .eq('id', license.id)
        .maybeSingle();

      if (refreshed?.hardware_id !== hardwareId) {
        return c.json({
          valid: false,
          error: 'DEVICE_MISMATCH',
          message: 'License is bound to another computer hardware ID',
        }, 403);
      }
    }
  } else if (license.hardware_id !== hardwareId) {
    return c.json({
      valid: false,
      error: 'DEVICE_MISMATCH',
      message: 'License is bound to another computer hardware ID',
    }, 403);
  }

  return c.json({
    valid: true,
    license_id: license.id,
    user_email: maskEmail(ownerProfile?.email),
    plan: ownerProfile?.subscription_status || 'desktop_pro',
    expires_at: license.expires_at
  });
});

// ==============================================================================
// 2.5. AUTHENTICATED USER ENTITLEMENT / CREDIT CONSUMPTION
// ==============================================================================
/**
 * Atomically verifies Pro access or deducts 1 generation credit for authenticated users.
 * POST /api/user/consume-credit
 */
app.post('/api/user/consume-credit', async (c) => {
  const user = await verifyUserSession(c.env, c.req.header('Authorization'));
  if (!user) {
    return c.json({ authorized: false, error: 'Unauthorized: Valid session required' }, 401);
  }

  const supabase = getSupabaseClient(c.env);
  const { data: profile, error } = await supabase
    .from('profiles')
    .select('id, role, subscription_status, subscription_expires_at, generation_credits, has_lifetime_access, is_lifetime_free')
    .eq('id', user.id)
    .single();

  if (error || !profile) {
    return c.json({ authorized: false, error: 'User profile not found' }, 404);
  }

  const isUnlimited =
    profile.role === 'admin' ||
    profile.is_lifetime_free === true ||
    profile.has_lifetime_access === true ||
    profile.subscription_status === 'lifetime' ||
    (
      ['monthly', 'yearly', 'pro'].includes(profile.subscription_status) &&
      (!profile.subscription_expires_at || new Date(profile.subscription_expires_at) > new Date())
    );

  if (isUnlimited) {
    return c.json({ authorized: true, unlimited: true, remainingCredits: profile.generation_credits });
  }

  // Try atomic RPC first
  const { data: rpcRemaining, error: rpcErr } = await supabase.rpc('consume_generation_credit', {
    p_user_id: user.id
  });

  if (!rpcErr && typeof rpcRemaining === 'number') {
    if (rpcRemaining < 0) {
      return c.json({ authorized: false, error: 'Insufficient generation credits or active subscription required' }, 402);
    }
    return c.json({ authorized: true, unlimited: false, remainingCredits: rpcRemaining });
  }

  // Fallback if RPC not yet applied in DB
  if ((profile.generation_credits || 0) <= 0) {
    return c.json({ authorized: false, error: 'Insufficient generation credits or active subscription required' }, 402);
  }

  const { data: updated } = await supabase
    .from('profiles')
    .update({
      generation_credits: profile.generation_credits - 1,
      updated_at: new Date().toISOString()
    })
    .eq('id', user.id)
    .eq('generation_credits', profile.generation_credits)
    .select('generation_credits')
    .maybeSingle();

  if (!updated) {
    return c.json({ authorized: false, error: 'Credit balance changed concurrently. Please try again.' }, 409);
  }

  return c.json({ authorized: true, unlimited: false, remainingCredits: updated.generation_credits });
});

// ==============================================================================
// ADMIN AUTHORIZATION MIDDLEWARE
// Strictly requires valid Supabase session AND 'admin' role in profiles table
// ==============================================================================
app.use('/api/admin/*', async (c, next) => {
  const authHeader = c.req.header('Authorization');
  const result = await verifyAdminUser(c.env, authHeader);
  if (!result.authorized) {
    return c.json({ error: result.error }, result.status as any);
  }
  c.set('adminUser', { id: result.user.id, email: result.user.email });
  await next();
});

// ==============================================================================
// 3. ADMIN CRM: DESKTOP LICENSES MANAGEMENT
// ==============================================================================

/**
 * Admin API: Fetch All Desktop Licenses
 * GET /api/admin/licenses
 */
app.get('/api/admin/licenses', async (c) => {
  try {
    const supabase = getSupabaseClient(c.env);
    const userId = c.req.query('user_id');

    let query = supabase
      .from('desktop_licenses')
      .select('*, profiles:user_id(id, email, subscription_status)')
      .order('created_at', { ascending: false });

    if (userId) {
      query = query.eq('user_id', userId);
    }

    const { data: licenses, error } = await query;
    if (error) {
      return c.json({ error: error.message }, 500);
    }

    return c.json({ licenses: licenses || [] });
  } catch (err: any) {
    return c.json({ error: err.message || 'Failed to fetch licenses' }, 500);
  }
});

/**
 * Admin API: Manually Generate Free License for a User
 * POST /api/admin/generate-license
 */
app.post('/api/admin/generate-license', async (c) => {
  try {
    const supabase = getSupabaseClient(c.env);
    const body = await c.req.json<{ user_id: string; expires_at?: string; send_email?: boolean }>();

    if (!body.user_id) {
      return c.json({ error: 'user_id is required' }, 400);
    }

    const licenseKey = generateLicenseKey();

    const { data: license, error } = await supabase
      .from('desktop_licenses')
      .insert({
        user_id: body.user_id,
        license_key: licenseKey,
        status: 'active',
        expires_at: body.expires_at || null
      })
      .select()
      .single();

    if (error) {
      return c.json({ error: error.message }, 500);
    }

    if (body.send_email) {
      const { data: userProfile } = await supabase
        .from('profiles')
        .select('email')
        .eq('id', body.user_id)
        .single();

      if (userProfile?.email) {
        const emailHtml = `
          <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e2e8f0; border-radius: 10px;">
            <h2 style="color: #4f46e5;">Birdy Pages Desktop License Issued</h2>
            <p>Your administrator has granted you a free license for Birdy Pages Desktop:</p>
            <div style="background: #f1f5f9; padding: 15px; border-radius: 8px; text-align: center; margin: 20px 0;">
              <span style="font-size: 22px; font-family: monospace; font-weight: bold; letter-spacing: 2px;">${escapeHtml(licenseKey)}</span>
            </div>
            <p style="color: #64748b; font-size: 14px;">Enter this license key in Birdy Pages to unlock full Pro capabilities.</p>
          </div>
        `;
        await sendResendEmail(c.env, userProfile.email, 'Your Birdy Pages Desktop License', emailHtml);
      }
    }

    return c.json({ success: true, license });
  } catch (err: any) {
    return c.json({ error: err.message || 'Failed to generate license' }, 500);
  }
});

/**
 * Admin API: Revoke a Desktop License
 * POST /api/admin/revoke-license
 */
app.post('/api/admin/revoke-license', async (c) => {
  try {
    const supabase = getSupabaseClient(c.env);
    const body = await c.req.json<{ license_id: string }>();

    if (!body.license_id) {
      return c.json({ error: 'license_id is required' }, 400);
    }

    const { data: license, error } = await supabase
      .from('desktop_licenses')
      .update({ status: 'revoked', updated_at: new Date().toISOString() })
      .eq('id', body.license_id)
      .select()
      .single();

    if (error) {
      return c.json({ error: error.message }, 500);
    }

    return c.json({ success: true, license });
  } catch (err: any) {
    return c.json({ error: err.message || 'Failed to revoke license' }, 500);
  }
});

// ==============================================================================
// 4. CORE CHECKOUT & SUPPORT ROUTES
// ==============================================================================

/**
 * Creates checkout session (Paddle sole provider).
 * Server-authoritative: userId comes strictly from verified session; price comes from app_settings.
 * POST /api/create-checkout
 */
app.post('/api/create-checkout', async (c) => {
  try {
    const clientIp = c.req.header('cf-connecting-ip') || 'unknown';
    if (isRateLimited(`checkout:${clientIp}`, 15, 60_000)) {
      return c.json({ error: 'Too many checkout requests. Please wait a minute.' }, 429);
    }

    const body = await c.req.json();
    const rawEmail = typeof body.email === 'string' ? body.email.trim() : '';
    const projectId = typeof body.projectId === 'string' ? body.projectId.slice(0, 128) : undefined;
    const type = typeof body.type === 'string' ? body.type : '';

    if (!ALLOWED_CHECKOUT_TYPES.has(type)) {
      return c.json({ error: 'Invalid checkout plan type' }, 400);
    }

    // Derive userId strictly from verified session token (never trust body.userId)
    const authUser = await verifyUserSession(c.env, c.req.header('Authorization'));
    const targetEmail = authUser?.email || rawEmail;

    if (!targetEmail || targetEmail.length > 254 || !EMAIL_REGEX.test(targetEmail)) {
      return c.json({ error: 'Valid email address is required' }, 400);
    }

    // Lookup authoritative price from app_settings (never trust client body.amount)
    const supabase = getSupabaseClient(c.env);
    const { data: pricing } = await supabase
      .from('app_settings')
      .select('one_time_pass_price_usd, subscription_price_usd, yearly_subscription_price_usd')
      .eq('id', 'global')
      .maybeSingle();

    let serverAmount = Number(pricing?.one_time_pass_price_usd ?? 9.99);
    if (type === 'subscription' || type === 'subscription_monthly') {
      serverAmount = Number(pricing?.subscription_price_usd ?? 19.99);
    } else if (type === 'subscription_yearly') {
      serverAmount = Number(pricing?.yearly_subscription_price_usd ?? 99.99);
    }

    const session = await createCheckoutSession(c.env, {
      email: targetEmail,
      userId: authUser?.id,
      projectId,
      type: type as any,
      provider: 'paddle',
      amount: serverAmount
    });

    return c.json(session);
  } catch (err: any) {
    console.error('[Checkout Error]', err?.message);
    return c.json({ error: err.message || 'Checkout session failed' }, 503);
  }
});

/**
 * Public API: Submit Support Ticket and send HTML-escaped email to support
 * POST /api/support/ticket
 */
app.post('/api/support/ticket', async (c) => {
  try {
    const clientIp = c.req.header('cf-connecting-ip') || 'unknown';
    if (isRateLimited(`ticket:${clientIp}`, 5, 10 * 60_000)) {
      return c.json({ error: 'Too many support tickets submitted. Please wait 10 minutes before submitting again.' }, 429);
    }

    const body = await c.req.json();
    const email = typeof body.email === 'string' ? body.email.trim() : '';
    const subject = typeof body.subject === 'string' ? body.subject.trim() : '';
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    const rawCategory = typeof body.category === 'string' ? body.category.trim().toLowerCase() : 'general';
    const category = ALLOWED_TICKET_CATEGORIES.has(rawCategory) ? rawCategory : 'general';

    if (!email || !subject || !message) {
      return c.json({ error: 'Email, subject, and message are required' }, 400);
    }
    if (email.length > 254 || !EMAIL_REGEX.test(email)) {
      return c.json({ error: 'Invalid email address format' }, 400);
    }
    if (subject.length > 200 || message.length > 5000) {
      return c.json({ error: 'Subject (max 200 chars) or message (max 5000 chars) exceeds allowed length' }, 400);
    }

    // Derive userId strictly from verified Supabase session if provided (never trust body.userId)
    const authUser = await verifyUserSession(c.env, c.req.header('Authorization'));
    const verifiedUserId = authUser?.id || null;

    const supabase = getSupabaseClient(c.env);

    // 1. Insert into support_tickets table via service_role
    const { data: ticket, error: insertError } = await supabase
      .from('support_tickets')
      .insert({
        user_id: verifiedUserId,
        email,
        subject,
        category,
        message,
        status: 'open'
      })
      .select()
      .single();

    if (insertError) {
      console.error('Supabase support_tickets insert error:', insertError.message);
      return c.json({ error: 'Failed to record support ticket' }, 500);
    }

    // 2. Dispatch escaped email to support@birdypages.io
    await sendSupportEmail(c.env, {
      email,
      subject,
      category,
      message,
      userId: verifiedUserId,
      ticketId: ticket?.id
    });

    return c.json({ success: true, ticketId: ticket?.id });
  } catch (err: any) {
    console.error('Support ticket error:', err);
    return c.json({ error: 'Failed to submit support ticket' }, 500);
  }
});

/**
 * Admin API: Get Support Tickets
 * GET /api/admin/support-tickets
 */
app.get('/api/admin/support-tickets', async (c) => {
  try {
    const supabase = getSupabaseClient(c.env);
    const { data: tickets, error } = await supabase
      .from('support_tickets')
      .select('*')
      .order('created_at', { ascending: false });

    if (error) {
      return c.json({ error: error.message }, 500);
    }

    return c.json({ tickets: tickets || [] });
  } catch (err: any) {
    return c.json({ error: err.message || 'Failed to fetch support tickets' }, 500);
  }
});

/**
 * Admin API: Update Support Ticket Status
 * POST /api/admin/update-ticket-status
 */
app.post('/api/admin/update-ticket-status', async (c) => {
  try {
    const body = await c.req.json();
    const { ticketId, status, adminNotes } = body;

    if (!ticketId || !status || !ALLOWED_TICKET_STATUSES.has(status)) {
      return c.json({ error: 'Valid ticketId and status are required' }, 400);
    }

    const supabase = getSupabaseClient(c.env);
    const updatePayload: any = { status, updated_at: new Date().toISOString() };
    if (adminNotes !== undefined) updatePayload.admin_notes = String(adminNotes).slice(0, 2000);

    const { data: updated, error } = await supabase
      .from('support_tickets')
      .update(updatePayload)
      .eq('id', ticketId)
      .select()
      .single();

    if (error) {
      return c.json({ error: error.message }, 500);
    }

    return c.json({ success: true, ticket: updated });
  } catch (err: any) {
    return c.json({ error: err.message || 'Failed to update ticket status' }, 500);
  }
});

// ==============================================================================
// 5. ADMIN CRM: USER & CREDITS MANAGEMENT
// ==============================================================================

/**
 * Admin API: Fetch all registered users
 * GET /api/admin/users
 */
app.get('/api/admin/users', async (c) => {
  try {
    const supabase = getSupabaseClient(c.env);
    const { data: users, error } = await supabase
      .from('profiles')
      .select('id, email, subscription_status, subscription_expires_at, role, is_lifetime_free, generation_credits, created_at')
      .order('created_at', { ascending: false });

    if (error) {
      return c.json({ error: error.message }, 500);
    }

    return c.json({ users: users || [] });
  } catch (err: any) {
    return c.json({ error: err.message || 'Failed to fetch users' }, 500);
  }
});

/**
 * Admin API: Create New User (Auth + Profile)
 * POST /api/admin/create-user
 */
app.post('/api/admin/create-user', async (c) => {
  try {
    const body = await c.req.json();
    const { email, password, role, subscriptionStatus, isLifetimeFree, generationCredits } = body;

    if (!email || !password || !EMAIL_REGEX.test(String(email).trim())) {
      return c.json({ error: 'Valid email and password are required' }, 400);
    }
    if (String(password).length < 6) {
      return c.json({ error: 'Password must be at least 6 characters' }, 400);
    }

    const safeRole = ALLOWED_ROLES.has(role) ? role : 'user';
    const safeSubStatus = ALLOWED_PLANS.has(subscriptionStatus) ? subscriptionStatus : 'free';

    const supabase = getSupabaseClient(c.env);

    const { data: authData, error: authError } = await supabase.auth.admin.createUser({
      email: String(email).trim(),
      password: String(password),
      email_confirm: true
    });

    if (authError || !authData.user) {
      const rawMsg = authError?.message && authError.message !== '{}'
        ? authError.message
        : `Supabase Auth error (HTTP ${(authError as any)?.status || 500}): check database trigger/columns on public.profiles`;
      console.error('[Admin Create User] Auth error:', authError);
      return c.json({ error: rawMsg }, 400);
    }

    const userId = authData.user.id;

    const { data: profile, error: profileError } = await supabase
      .from('profiles')
      .upsert({
        id: userId,
        email: String(email).trim(),
        role: safeRole,
        subscription_status: safeSubStatus,
        is_lifetime_free: Boolean(isLifetimeFree),
        generation_credits: Math.max(0, parseInt(String(generationCredits), 10) || 0),
        updated_at: new Date().toISOString()
      })
      .select('id, email, subscription_status, subscription_expires_at, role, is_lifetime_free, generation_credits')
      .single();

    if (profileError) {
      return c.json({ error: profileError.message }, 500);
    }

    return c.json({ success: true, user: profile });
  } catch (err: any) {
    return c.json({ error: err.message || 'Failed to create user' }, 500);
  }
});

/**
 * Admin API: Update User Generation Credits (Refund Policy +1, +5, -1)
 * POST /api/admin/update-user-credits
 */
app.post('/api/admin/update-user-credits', async (c) => {
  try {
    const body = await c.req.json();
    const { userId, credits, delta } = body;

    if (!userId) {
      return c.json({ error: 'Missing userId' }, 400);
    }

    const supabase = getSupabaseClient(c.env);

    let finalCredits = credits;
    if (typeof delta === 'number' && Number.isFinite(delta)) {
      const { data: current } = await supabase
        .from('profiles')
        .select('generation_credits')
        .eq('id', userId)
        .single();
      finalCredits = Math.max(0, (current?.generation_credits || 0) + Math.trunc(delta));
    }

    const { data: updatedProfile, error } = await supabase
      .from('profiles')
      .update({
        generation_credits: Math.max(0, parseInt(String(finalCredits), 10) || 0),
        updated_at: new Date().toISOString()
      })
      .eq('id', userId)
      .select('id, email, subscription_status, subscription_expires_at, role, is_lifetime_free, generation_credits')
      .single();

    if (error) {
      return c.json({ error: error.message }, 500);
    }

    return c.json({ success: true, profile: updatedProfile });
  } catch (err: any) {
    return c.json({ error: err.message || 'Failed to update user credits' }, 500);
  }
});

/**
 * Admin API: Update User Subscription Plan
 * POST /api/admin/update-user-plan
 */
app.post('/api/admin/update-user-plan', async (c) => {
  try {
    const body = await c.req.json();
    const { userId, plan, expiresAt } = body;

    if (!userId || !plan || !ALLOWED_PLANS.has(plan)) {
      return c.json({ error: 'Valid userId and plan are required' }, 400);
    }

    const supabase = getSupabaseClient(c.env);
    const updatePayload: any = {
      subscription_status: plan,
      updated_at: new Date().toISOString()
    };
    if (expiresAt !== undefined) {
      updatePayload.subscription_expires_at = expiresAt;
    }

    const { data: updated, error } = await supabase
      .from('profiles')
      .update(updatePayload)
      .eq('id', userId)
      .select('id, email, subscription_status, subscription_expires_at, role, is_lifetime_free, generation_credits')
      .single();

    if (error) {
      return c.json({ error: error.message }, 500);
    }

    return c.json({ success: true, profile: updated });
  } catch (err: any) {
    return c.json({ error: err.message || 'Failed to update user plan' }, 500);
  }
});

/**
 * Admin API: Cancel User Subscription
 * POST /api/admin/cancel-subscription
 */
app.post('/api/admin/cancel-subscription', async (c) => {
  try {
    const body = await c.req.json();
    const { userId } = body;

    if (!userId) {
      return c.json({ error: 'Missing userId' }, 400);
    }

    const supabase = getSupabaseClient(c.env);

    const { data: updated, error } = await supabase
      .from('profiles')
      .update({
        subscription_status: 'canceled',
        subscription_expires_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      })
      .eq('id', userId)
      .select('id, email, subscription_status, subscription_expires_at, role, is_lifetime_free, generation_credits')
      .single();

    if (error) {
      return c.json({ error: error.message }, 500);
    }

    return c.json({ success: true, profile: updated, message: 'Subscription canceled successfully' });
  } catch (err: any) {
    return c.json({ error: err.message || 'Failed to cancel subscription' }, 500);
  }
});

/**
 * Admin API: Toggle Lifetime Free Access
 * POST /api/admin/toggle-lifetime
 */
app.post('/api/admin/toggle-lifetime', async (c) => {
  try {
    const body = await c.req.json();
    const { userId, isLifetimeFree } = body;

    if (!userId || typeof isLifetimeFree !== 'boolean') {
      return c.json({ error: 'Missing userId or isLifetimeFree status' }, 400);
    }

    const supabase = getSupabaseClient(c.env);

    const { data: updatedProfile, error } = await supabase
      .from('profiles')
      .update({
        is_lifetime_free: isLifetimeFree,
        updated_at: new Date().toISOString()
      })
      .eq('id', userId)
      .select('id, email, subscription_status, subscription_expires_at, role, is_lifetime_free, generation_credits')
      .single();

    if (error) {
      return c.json({ error: error.message }, 500);
    }

    return c.json({ success: true, profile: updatedProfile });
  } catch (err: any) {
    return c.json({ error: err.message || 'Failed to update lifetime status' }, 500);
  }
});

/**
 * Admin API: Update User Role (with self-demotion protection)
 * POST /api/admin/update-user-role
 */
app.post('/api/admin/update-user-role', async (c) => {
  try {
    const body = await c.req.json();
    const { userId, role } = body;

    if (!userId || !role || !ALLOWED_ROLES.has(role)) {
      return c.json({ error: 'Valid userId and role (user | admin) are required' }, 400);
    }

    const currentAdmin = c.get('adminUser');
    if (currentAdmin?.id === userId && role !== 'admin') {
      return c.json({ error: 'Cannot demote your own admin account' }, 400);
    }

    const supabase = getSupabaseClient(c.env);
    const { data: updated, error } = await supabase
      .from('profiles')
      .update({ role, updated_at: new Date().toISOString() })
      .eq('id', userId)
      .select('id, email, subscription_status, subscription_expires_at, role, is_lifetime_free, generation_credits')
      .single();

    if (error) {
      return c.json({ error: error.message }, 500);
    }

    return c.json({ success: true, profile: updated });
  } catch (err: any) {
    return c.json({ error: err.message || 'Failed to update user role' }, 500);
  }
});

/**
 * Admin API: Delete User (with self-deletion protection)
 * POST /api/admin/delete-user
 */
app.post('/api/admin/delete-user', async (c) => {
  try {
    const body = await c.req.json();
    const { userId } = body;

    if (!userId) {
      return c.json({ error: 'Missing userId' }, 400);
    }

    const currentAdmin = c.get('adminUser');
    if (currentAdmin?.id === userId) {
      return c.json({ error: 'Cannot delete your own admin account' }, 400);
    }

    const supabase = getSupabaseClient(c.env);

    await supabase.from('profiles').delete().eq('id', userId);
    await supabase.auth.admin.deleteUser(userId);

    return c.json({ success: true });
  } catch (err: any) {
    return c.json({ error: err.message || 'Failed to delete user' }, 500);
  }
});

// ==============================================================================
// 6. PRICING & PADDLE PAYMENT SETTINGS APIS
// ==============================================================================

/**
 * Public API: Fetch dynamic app pricing
 * GET /api/settings
 */
app.get('/api/settings', async (c) => {
  try {
    const supabase = getSupabaseClient(c.env);
    const { data: settings } = await supabase
      .from('app_settings')
      .select('*')
      .eq('id', 'global')
      .single();

    return c.json({
      one_time_pass_price_usd: settings?.one_time_pass_price_usd ?? 9.99,
      subscription_price_usd: settings?.subscription_price_usd ?? 19.99,
      yearly_subscription_price_usd: settings?.yearly_subscription_price_usd ?? 99.99
    });
  } catch {
    return c.json({ one_time_pass_price_usd: 9.99, subscription_price_usd: 19.99, yearly_subscription_price_usd: 99.99 });
  }
});

/**
 * Public API: Fetch safe subset of dynamic payment gateway settings (never returns API keys)
 * GET /api/payment-settings
 */
app.get('/api/payment-settings', async (c) => {
  try {
    const supabase = getSupabaseClient(c.env);
    const { data: settings, error } = await supabase
      .from('payment_settings')
      .select('active_gateway, paddle_environment, paddle_client_token, paddle_price_onetime, paddle_price_monthly, paddle_price_yearly')
      .eq('id', 'global')
      .single();

    if (error) {
      return c.json({
        active_gateway: 'paddle',
        paddle_environment: 'sandbox',
        paddle_client_token: '',
        paddle_price_onetime: '',
        paddle_price_monthly: '',
        paddle_price_yearly: ''
      });
    }

    return c.json(settings || {
      active_gateway: 'paddle',
      paddle_environment: 'sandbox'
    });
  } catch (err: any) {
    console.error('Error in /api/payment-settings:', err);
    return c.json({ active_gateway: 'paddle', paddle_environment: 'sandbox' });
  }
});

/**
 * Admin API: Fetch full dynamic payment settings (with masked paddle_api_key)
 * GET /api/admin/payment-settings
 */
app.get('/api/admin/payment-settings', async (c) => {
  try {
    const supabase = getSupabaseClient(c.env);
    const { data: settings, error } = await supabase
      .from('payment_settings')
      .select('id, active_gateway, paddle_environment, paddle_client_token, paddle_api_key, paddle_price_onetime, paddle_price_monthly, paddle_price_yearly, updated_at')
      .eq('id', 'global')
      .single();

    if (error) {
      return c.json({
        active_gateway: 'paddle',
        paddle_environment: 'sandbox',
        paddle_client_token: '',
        paddle_api_key: '',
        paddle_price_onetime: '',
        paddle_price_monthly: '',
        paddle_price_yearly: ''
      });
    }

    const maskedSettings = { ...settings };
    if (maskedSettings.paddle_api_key) {
      maskedSettings.paddle_api_key = maskApiKey(maskedSettings.paddle_api_key);
    }

    return c.json(maskedSettings);
  } catch (err: any) {
    return c.json({ error: err.message || 'Failed to fetch payment settings' }, 500);
  }
});

/**
 * Admin API: Update payment settings (Paddle MoR — returns masked key)
 * POST /api/admin/update-payment-settings
 */
app.post('/api/admin/update-payment-settings', async (c) => {
  try {
    const body = await c.req.json();
    const {
      paddle_environment,
      paddle_client_token,
      paddle_api_key,
      paddle_price_onetime,
      paddle_price_monthly,
      paddle_price_yearly
    } = body;

    const safeEnv = paddle_environment === 'production' ? 'production' : 'sandbox';

    const supabase = getSupabaseClient(c.env);
    const payload: any = {
      id: 'global',
      active_gateway: 'paddle',
      paddle_environment: safeEnv,
      paddle_client_token: paddle_client_token ?? '',
      paddle_price_onetime: paddle_price_onetime ?? '',
      paddle_price_monthly: paddle_price_monthly ?? '',
      paddle_price_yearly: paddle_price_yearly ?? '',
      updated_at: new Date().toISOString()
    };

    // Only update paddle_api_key if a new unmasked string is provided
    if (paddle_api_key && !String(paddle_api_key).includes('••••')) {
      payload.paddle_api_key = String(paddle_api_key).trim();
    } else if (paddle_api_key === '') {
      payload.paddle_api_key = '';
    }

    const { data: updated, error } = await supabase
      .from('payment_settings')
      .upsert(payload)
      .select('id, active_gateway, paddle_environment, paddle_client_token, paddle_api_key, paddle_price_onetime, paddle_price_monthly, paddle_price_yearly, updated_at')
      .single();

    if (error) {
      return c.json({ error: error.message || 'Database error updating payment settings' }, 500);
    }

    const maskedUpdated = { ...updated };
    if (maskedUpdated.paddle_api_key) {
      maskedUpdated.paddle_api_key = maskApiKey(maskedUpdated.paddle_api_key);
    }

    return c.json({ success: true, settings: maskedUpdated });
  } catch (err: any) {
    return c.json({ error: err.message || 'Failed to update payment settings' }, 500);
  }
});

/**
 * Admin API: Update dynamic app pricing (with strict numeric bounds)
 * POST /api/admin/update-pricing
 */
app.post('/api/admin/update-pricing', async (c) => {
  try {
    const body = await c.req.json();
    const oneTime = parseFloat(body.oneTimePassPriceUsd);
    const monthly = parseFloat(body.subscriptionPriceUsd);
    const yearly = parseFloat(body.yearlySubscriptionPriceUsd);

    const isValidPrice = (n: number) => Number.isFinite(n) && n > 0 && n < 100000;
    if (!isValidPrice(oneTime) || !isValidPrice(monthly) || !isValidPrice(yearly)) {
      return c.json({ error: 'All prices must be valid positive numbers below 100,000' }, 400);
    }

    const supabase = getSupabaseClient(c.env);
    const pricingPayload = {
      id: 'global',
      one_time_pass_price_usd: oneTime,
      subscription_price_usd: monthly,
      yearly_subscription_price_usd: yearly,
      updated_at: new Date().toISOString()
    };

    const { data: updated, error } = await supabase
      .from('app_settings')
      .upsert(pricingPayload)
      .select()
      .single();

    if (error) {
      return c.json({ error: error.message || 'Failed to update pricing' }, 500);
    }

    return c.json({ success: true, settings: updated });
  } catch (err: any) {
    return c.json({ error: err.message || 'Failed to update pricing on server' }, 500);
  }
});

export default app;
