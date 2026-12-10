import { getSupabaseClient } from './db';

interface CheckoutParams {
  email: string;
  userId?: string;
  projectId?: string;
  type: 'subscription' | 'subscription_monthly' | 'subscription_yearly' | 'project_pass';
  provider: 'paddle';
  amount: number;
}

/**
 * Invokes the Paddle Billing API (Merchant of Record) to create a verified checkout link.
 * Fail-closed: never falls back to a localhost simulation URL in production.
 */
export async function createCheckoutSession(env: any, params: CheckoutParams) {
  const { type, userId, projectId, email } = params;

  const supabase = getSupabaseClient(env);

  const { data: pSettings } = await supabase
    .from('payment_settings')
    .select('paddle_environment, paddle_api_key, paddle_price_onetime, paddle_price_monthly, paddle_price_yearly')
    .eq('id', 'global')
    .single();

  const isSandbox = pSettings?.paddle_environment === 'sandbox';
  const paddleApiUrl = isSandbox
    ? 'https://sandbox-api.paddle.com'
    : 'https://api.paddle.com';

  // Prefer Cloudflare Worker Secret over DB-stored key
  const apiKey = env.PADDLE_API_KEY || pSettings?.paddle_api_key;

  let priceId = pSettings?.paddle_price_onetime;
  let normalizedPlanType: 'onetime' | 'monthly' | 'yearly' = 'onetime';
  if (type === 'subscription_monthly' || type === 'subscription') {
    priceId = pSettings?.paddle_price_monthly;
    normalizedPlanType = 'monthly';
  } else if (type === 'subscription_yearly') {
    priceId = pSettings?.paddle_price_yearly;
    normalizedPlanType = 'yearly';
  }

  if (!apiKey || !priceId) {
    throw new Error('Payment gateway is not fully configured. Please contact support.');
  }

  const safeProjectId = encodeURIComponent(projectId || '');
  const frontendBase = (env.FRONTEND_URL || 'https://birdypages.io').replace(/\/$/, '');

  const txResponse = await fetch(`${paddleApiUrl}/transactions`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      items: [{ price_id: priceId, quantity: 1 }],
      customer_email: email,
      custom_data: {
        userId: userId || '',
        projectId: projectId || '',
        plan_type: normalizedPlanType,
        type: type,
        email: email
      },
      checkout: {
        success_url: `${frontendBase}/?payment=success&projectId=${safeProjectId}`
      }
    })
  });

  if (!txResponse.ok) {
    const errBody = await txResponse.text();
    console.error('[Paddle Checkout] API error:', txResponse.status, errBody);
    throw new Error('Failed to initialize checkout with payment provider');
  }

  const txData: any = await txResponse.json();
  const checkoutUrl = txData.data?.checkout?.url;
  if (!checkoutUrl) {
    throw new Error('Payment provider did not return a valid checkout URL');
  }

  return { checkoutUrl, transactionId: txData.data?.id };
}
