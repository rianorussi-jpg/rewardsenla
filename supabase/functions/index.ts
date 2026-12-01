import Stripe from 'npm:stripe@17.7.0';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type'
};

const rank: Record<string, number> = { basic: 1, pro: 2, business: 3 };

type BusinessBilling = {
  id: string;
  owner_id: string;
  billing_interval: 'monthly' | 'annual';
  rewards_plan: 'trial' | 'basic' | 'pro' | 'business';
  subscription_status: string;
  manual_plan: string | null;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  free_trial_ends_at: string | null;
};

type Table<Row> = { Row: Row; Insert: Partial<Row>; Update: Partial<Row>; Relationships: [] };
type PromoBusiness = { p_business_id: string };
type PromoSession = PromoBusiness & { p_session_id: string | null };
type BillingDatabase = {
  public: {
    Tables: {
      rewards_businesses: Table<BusinessBilling>;
      rewards_loyalty_programs: Table<{ id: string; business_id: string; publication_status: string }>;
    };
    Views: Record<never, never>;
    Functions: {
      rewards_plan_limits: { Args: { p_plan: string }; Returns: { published_cards: number } };
      rewards_admin_reserve_annual_promo: {
        Args: PromoBusiness;
        Returns: { ok: boolean; state: string; available_count: number; existing_session_id: string | null }[];
      };
      rewards_admin_attach_annual_promo_session: { Args: PromoSession; Returns: boolean };
      rewards_admin_claim_annual_promo: { Args: PromoSession; Returns: boolean };
      rewards_admin_release_annual_promo: { Args: PromoSession; Returns: boolean };
    };
  };
};

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });

  const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
  const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!;
  const SERVICE_ROLE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

  let admin: ReturnType<typeof createClient<BillingDatabase>> | null = null;
  let stripe: Stripe | null = null;
  let reservedBusinessId: string | null = null;
  let createdSessionId: string | null = null;

  try {
    const auth = req.headers.get('Authorization') || '';
    const userClient = createClient(SUPABASE_URL, ANON_KEY, {
      global: { headers: { Authorization: auth } }
    });
    const { data: { user } } = await userClient.auth.getUser();
    if (!user) throw new Error('Sesión requerida.');

    admin = createClient<BillingDatabase>(SUPABASE_URL, SERVICE_ROLE);
    const { data: business, error: businessError } = await admin
      .from('rewards_businesses')
      .select('*')
      .eq('owner_id', user.id)
      .single();
    if (businessError) throw businessError;
    if (business.manual_plan) {
      throw new Error('Tu cuenta tiene un plan de cortesía. Contacta a Rewards Enla para contratar una suscripción.');
    }

    const body = await req.json();
    stripe = new Stripe(Deno.env.get('STRIPE_SECRET_KEY')!);
    const site = new URL(Deno.env.get('APP_URL') || 'https://enlacards.com').origin;

    const trialActive = business.rewards_plan === 'trial'
      && business.subscription_status === 'trial'
      && !business.stripe_subscription_id
      && Date.parse(business.free_trial_ends_at ?? '') > Date.now();
    const stripeClient = stripe;
    const db = admin;
    const ensureCustomer = async () => {
      if (business.stripe_customer_id) return business.stripe_customer_id;
      const customer = await stripeClient.customers.create({
        email: user.email, metadata: { business_id: business.id }
      }, { idempotencyKey: `enlacards-customer-${business.id}` });
      const { error } = await db.from('rewards_businesses')
        .update({ stripe_customer_id: customer.id })
        .eq('id', business.id).is('stripe_customer_id', null);
      if (error) throw error;
      return customer.id;
    };

    if (body?.action === 'save_payment_method') {
      if (!trialActive) throw new Error('Esta opción está disponible durante el mes gratis.');
      const customer = await ensureCustomer();
      const session = await stripe.checkout.sessions.create({
        mode: 'setup',
        currency: 'mxn',
        customer,
        success_url: `${site}/app/billing.html?payment_setup={CHECKOUT_SESSION_ID}`,
        cancel_url: `${site}/app/billing.html`,
        metadata: { business_id: business.id, purpose: 'free_trial_payment_method' }
      });
      return Response.json({ url: session.url }, { headers: cors });
    }

    if (body?.action === 'verify_payment_method') {
      const sessionId = String(body.sessionId || '');
      if (!sessionId.startsWith('cs_')) throw new Error('Sesión de Stripe inválida.');
      const session = await stripe.checkout.sessions.retrieve(sessionId, { expand: ['setup_intent'] });
      const intent = session.setup_intent;
      const saved = session.mode === 'setup' && session.status === 'complete'
        && session.customer === business.stripe_customer_id
        && session.metadata?.business_id === business.id
        && typeof intent === 'object' && intent?.status === 'succeeded';
      return Response.json({ saved }, { headers: cors });
    }

    if (trialActive) throw new Error('Tu mes gratis sigue activo. Podrás contratar cuando termine.');
    const plan = String(body?.plan || '');
    const publishProgramId = body?.publishProgramId || null;
    const billingInterval = body?.billingInterval === 'annual' ? 'annual' : 'monthly';
    const annualPromo = billingInterval === 'annual';

    if (plan !== 'basic' && plan !== 'pro' && plan !== 'business') throw new Error('Plan inválido.');

    // Los Price IDs mensuales actuales ($149 / $249 / $499) se conservan
    // como precios promocionales para los primeros 50 negocios.
    const promoMonthlyPrices: Record<string, string | undefined> = {
      basic: Deno.env.get('STRIPE_PRICE_BASIC'),
      pro: Deno.env.get('STRIPE_PRICE_PRO'),
      business: Deno.env.get('STRIPE_PRICE_BUSINESS')
    };

    // Nuevos precios regulares después de agotar los primeros 50 lugares.
    const regularMonthlyPrices: Record<string, string | undefined> = {
      basic: Deno.env.get('STRIPE_PRICE_BASIC_REGULAR'),
      pro: Deno.env.get('STRIPE_PRICE_PRO_REGULAR'),
      business: Deno.env.get('STRIPE_PRICE_BUSINESS_REGULAR')
    };

    const annualPrices: Record<string, string | undefined> = {
      basic: Deno.env.get('STRIPE_PRICE_BASIC_ANNUAL_PROMO'),
      pro: Deno.env.get('STRIPE_PRICE_PRO_ANNUAL_PROMO'),
      business: Deno.env.get('STRIPE_PRICE_BUSINESS_ANNUAL_PROMO')
    };

    if (business.free_trial_ends_at && business.rewards_plan === 'trial') {
      const { data: limits, error: limitsError } = await admin.rpc('rewards_plan_limits', { p_plan: plan });
      if (limitsError) throw limitsError;
      const { count, error: countError } = await admin.from('rewards_loyalty_programs')
        .select('id', { count: 'exact', head: true }).eq('business_id', business.id)
        .eq('publication_status', 'published');
      if (countError) throw countError;
      if ((count ?? 0) > Number(limits?.published_cards)) {
        throw new Error(`Apaga tarjetas desde Mis tarjetas hasta tener ${limits.published_cards} o menos para contratar este plan.`);
      }
    }

    // Si ya existe una suscripción, consultamos Stripe y no el estado guardado
    // en Supabase, para evitar duplicados cuando la BD esté desfasada.
    let currentSubscription: any = null;
    if (business.stripe_subscription_id) {
      try {
        currentSubscription = await stripe.subscriptions.retrieve(business.stripe_subscription_id);
      } catch (error) {
        if (!(error instanceof Stripe.errors.StripeInvalidRequestError) || error.code !== 'resource_missing') throw error;
      }
    }

    const promoPriceIds = new Set(
      [...Object.values(promoMonthlyPrices), ...Object.values(annualPrices)].filter(Boolean) as string[]
    );
    const currentPriceId = currentSubscription?.items?.data?.[0]?.price?.id || null;
    const grandfatheredPromo = Boolean(currentPriceId && promoPriceIds.has(String(currentPriceId)));

    // Compartimos el mismo cupo de 50 de la promoción anual existente.
    // Si se agotó, mensual continúa con precio regular; anual deja de estar disponible.
    let openingPromo = grandfatheredPromo;
    let promoState: string | null = grandfatheredPromo ? 'grandfathered' : null;

    if (!openingPromo) {
      const { data: reservationRows, error: reservationError } = await admin.rpc(
        'rewards_admin_reserve_annual_promo',
        { p_business_id: business.id }
      );
      if (reservationError) throw reservationError;

      const reservation = Array.isArray(reservationRows) ? reservationRows[0] : reservationRows;
      if (reservation?.ok) {
        openingPromo = true;
        promoState = String(reservation.state || 'reserved');
        if (promoState === 'reserved') reservedBusinessId = business.id;
      } else if (annualPromo) {
        throw new Error('La promoción anual de apertura ya alcanzó los 50 negocios. Puedes contratar un plan mensual.');
      }
    }

    const priceId = annualPromo
      ? annualPrices[plan]
      : openingPromo
      ? promoMonthlyPrices[plan]
      : regularMonthlyPrices[plan];

    if (!priceId) {
      throw new Error(
        annualPromo
          ? 'Falta configurar el Price ID anual promocional de Stripe para este plan.'
          : openingPromo
          ? 'Falta configurar el Price ID mensual promocional de Stripe para este plan.'
          : 'Falta configurar el Price ID mensual regular de Stripe para este plan.'
      );
    }

    if (currentSubscription && ['active', 'trialing'].includes(currentSubscription.status)) {
      const item = currentSubscription.items?.data?.[0];
      if (!item) throw new Error('No se encontró el precio actual de la suscripción.');

      const currentPlan = String(business.rewards_plan || 'trial');
      const currentInterval = String(
        business.billing_interval ||
        (item.price?.recurring?.interval === 'year' ? 'annual' : 'monthly')
      );

      if (currentInterval === 'annual' && billingInterval === 'monthly') {
        throw new Error('Tu suscripción actual es anual. Para cambiarla a mensual, contacta a Rewards Enla.');
      }
      if ((rank[plan] || 0) < (rank[currentPlan] || 0)) {
        throw new Error('Selecciona tu plan actual o uno superior.');
      }
      if (plan === currentPlan && billingInterval === currentInterval && String(item.price?.id || '') === priceId) {
        throw new Error('Ese ya es tu plan y periodo de facturación actual.');
      }

      const updatedSubscription: any = await stripe.subscriptions.update(currentSubscription.id, {
        items: [{ id: item.id, price: priceId }],
        proration_behavior: 'always_invoice',
        metadata: {
          ...(currentSubscription.metadata || {}),
          business_id: business.id,
          plan,
          billing_interval: billingInterval,
          opening_promo: openingPromo ? 'true' : 'false',
          opening_promo_claimable: openingPromo && promoState !== 'grandfathered' ? 'true' : 'false',
          annual_promo: annualPromo && openingPromo ? 'true' : 'false'
        }
      });

      const { error: updateError } = await admin
        .from('rewards_businesses')
        .update({
          rewards_plan: plan,
          billing_interval: billingInterval,
          subscription_status: updatedSubscription.status
        })
        .eq('id', business.id);
      if (updateError) throw updateError;

      if (openingPromo && promoState === 'reserved') {
        const latestInvoice = updatedSubscription.latest_invoice;
        const invoice = typeof latestInvoice === 'string' ? await stripe.invoices.retrieve(latestInvoice) : latestInvoice;
        if (invoice?.status === 'paid' && invoice.amount_paid > 0) {
          const { error: claimError } = await admin.rpc('rewards_admin_claim_annual_promo', {
            p_business_id: business.id,
            p_session_id: null
          });
          if (claimError) throw claimError;
        }
      }

      reservedBusinessId = null;
      return Response.json(
        { updated: true, plan, billingInterval, openingPromo },
        { headers: cors }
      );
    }

    const customer = await ensureCustomer();

    const publishQuery = publishProgramId ? `&publish=${encodeURIComponent(String(publishProgramId))}` : '';
    const intervalQuery = `&billing=${billingInterval}`;

    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      customer,
      line_items: [{ price: priceId, quantity: 1 }],
      success_url: `${site}/app/billing.html?success=1${publishQuery}${intervalQuery}`,
      cancel_url: `${site}/app/billing.html?canceled=1${publishQuery}${intervalQuery}`,
      ...(openingPromo ? { expires_at: Math.floor(Date.now() / 1000) + 31 * 60 } : {}),
      ...(annualPromo || openingPromo ? {} : { allow_promotion_codes: true }),
      ...(business.free_trial_ends_at ? {
        saved_payment_method_options: { allow_redisplay_filters: ['always', 'limited', 'unspecified'] }
      } : {}),
      subscription_data: {
        metadata: {
          business_id: business.id,
          plan,
          billing_interval: billingInterval,
          opening_promo: openingPromo ? 'true' : 'false',
          opening_promo_claimable: openingPromo && promoState !== 'grandfathered' ? 'true' : 'false',
          annual_promo: annualPromo && openingPromo ? 'true' : 'false'
        }
      },
      metadata: {
        business_id: business.id,
        plan,
        billing_interval: billingInterval,
        opening_promo: openingPromo ? 'true' : 'false',
        opening_promo_claimable: openingPromo && promoState !== 'grandfathered' ? 'true' : 'false',
        annual_promo: annualPromo && openingPromo ? 'true' : 'false'
      }
    });

    createdSessionId = session.id;

    if (openingPromo && promoState === 'reserved') {
      const { error: attachError } = await admin.rpc('rewards_admin_attach_annual_promo_session', {
        p_business_id: business.id,
        p_session_id: session.id
      });
      if (attachError) {
        try { await stripe.checkout.sessions.expire(session.id); } catch (_) {}
        throw attachError;
      }
    }

    reservedBusinessId = null;
    return Response.json(
      { url: session.url, openingPromo },
      { headers: cors }
    );
  } catch (e) {
    if (admin && reservedBusinessId) {
      try {
        await admin.rpc('rewards_admin_release_annual_promo', {
          p_business_id: reservedBusinessId,
          p_session_id: createdSessionId
        });
      } catch (_) {}
    }
    return Response.json(
      { error: e instanceof Error ? e.message : String(e) },
      { status: 400, headers: cors }
    );
  }
});
