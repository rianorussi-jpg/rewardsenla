-- Registro de un primer cobro histórico confirmado en Stripe. Configurar el ID y la fecha en la transacción.
-- Modifica únicamente el registro del cupo, no el negocio ni su suscripción.
insert into public.rewards_annual_promo_claims (business_id,status,claimed_at,reserved_until)
select id,'claimed',nullif(current_setting('rewards.verified_first_payment_at',true),'')::timestamptz,null
from public.rewards_businesses
where stripe_subscription_id=nullif(current_setting('rewards.verified_subscription',true),'')
  and nullif(current_setting('rewards.verified_first_payment_at',true),'') is not null
  and rewards_plan='basic' and subscription_status='active'
on conflict (business_id) do nothing;
