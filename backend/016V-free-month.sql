-- Ejecutar después de 016U. La prueba no es una suscripción de Stripe.
begin;

create schema if not exists rewards_private;

alter table public.rewards_businesses
  add column if not exists free_trial_ends_at timestamptz,
  add column if not exists free_trial_plan text check (free_trial_plan in ('basic','pro','business'));

create or replace function rewards_private.free_trial_active(b public.rewards_businesses)
returns boolean language sql stable set search_path = '' as $$
  select b.rewards_plan = 'trial' and b.subscription_status = 'trial'
    and b.manual_plan is null and b.stripe_subscription_id is null
    and b.free_trial_plan is not null and coalesce(b.free_trial_ends_at > now(),false);
$$;

create or replace function rewards_private.trial_card_available(b public.rewards_businesses, published text default 'published')
returns boolean language sql stable set search_path = '' as $$
  select b.free_trial_ends_at is null
    or (b.rewards_plan <> 'trial' and b.subscription_status in ('active','trialing'))
    or (published = 'published' and rewards_private.free_trial_active(b));
$$;

create or replace function rewards_private.guard_business_billing()
returns trigger language plpgsql set search_path = '' as $$
begin
  if current_user not in ('authenticated','anon') then return new; end if;
  if tg_op = 'INSERT' then
    if new.rewards_plan = 'trial' and new.subscription_status = 'trial'
      and new.stripe_customer_id is null and new.stripe_subscription_id is null
      and new.subscription_current_period_end is null and not new.subscription_cancel_at_period_end
      and new.billing_interval = 'monthly' and new.manual_plan is null and new.free_trial_ends_at is null and new.free_trial_plan is null then
      return new;
    end if;
  elsif row(new.rewards_plan,new.subscription_status,new.stripe_customer_id,new.stripe_subscription_id,
            new.subscription_current_period_end,new.subscription_cancel_at_period_end,new.billing_interval,
            new.manual_plan,new.free_trial_ends_at,new.free_trial_plan)
    is not distinct from
        row(old.rewards_plan,old.subscription_status,old.stripe_customer_id,old.stripe_subscription_id,
            old.subscription_current_period_end,old.subscription_cancel_at_period_end,old.billing_interval,
            old.manual_plan,old.free_trial_ends_at,old.free_trial_plan) then
    return new;
  end if;
  raise exception 'La facturación del negocio se administra desde Enlacards.' using errcode='42501';
end $$;

drop trigger if exists rewards_guard_business_billing on public.rewards_businesses;
create trigger rewards_guard_business_billing before insert or update on public.rewards_businesses
for each row execute function rewards_private.guard_business_billing();

-- Owners choose one trial plan. The conditional update makes retries idempotent.
create or replace function public.rewards_start_free_trial(p_plan text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare b public.rewards_businesses%rowtype;
begin
  if auth.uid() is null or p_plan is null or p_plan not in ('basic','pro','business') then
    raise exception 'Selecciona un plan válido.';
  end if;
  select * into b from public.rewards_businesses where owner_id=auth.uid() for update;
  if not found then raise exception 'No se encontró el negocio.'; end if;
  if rewards_private.free_trial_active(b) and b.free_trial_plan=p_plan then return true; end if;
  if b.free_trial_ends_at is not null or b.rewards_plan<>'trial' or b.subscription_status<>'trial'
    or b.manual_plan is not null or b.stripe_subscription_id is not null then
    raise exception 'Este negocio ya no puede iniciar un mes gratis.';
  end if;
  if (select count(*) from public.rewards_loyalty_programs where business_id=b.id and publication_status='published')
    > (public.rewards_plan_limits(p_plan)->>'published_cards')::int then
    raise exception 'Apaga las tarjetas que superen el cupo del plan de prueba antes de activarlo.';
  end if;
  update public.rewards_businesses set free_trial_plan=p_plan,
    free_trial_ends_at=((now() at time zone 'America/Mexico_City') + interval '1 month') at time zone 'America/Mexico_City'
    where id=b.id;
  return true;
end $$;
revoke all on function public.rewards_start_free_trial(text) from public, anon;
grant execute on function public.rewards_start_free_trial(text) to authenticated;

create or replace function public.rewards_my_billing()
returns table(plan text,status text,current_period_end timestamptz,cancel_at_period_end boolean,limits jsonb)
language plpgsql stable security definer set search_path = '' as $$
declare b public.rewards_businesses%rowtype; free_active boolean;
begin
  select * into b from public.rewards_businesses where owner_id=auth.uid();
  if not found then raise exception 'No se encontró el negocio.'; end if;
  free_active:=rewards_private.free_trial_active(b);
  return query select case when free_active then b.free_trial_plan else b.rewards_plan end,
    case when free_active then 'free_trial'
         when b.rewards_plan='trial' and b.free_trial_ends_at is not null and b.subscription_status='trial' then 'trial_expired'
         else b.subscription_status end,
    case when b.rewards_plan='trial' and b.subscription_status='trial' then b.free_trial_ends_at
         else b.subscription_current_period_end end,
    b.subscription_cancel_at_period_end,
    public.rewards_plan_limits(case when free_active then b.free_trial_plan else b.rewards_plan end);
end $$;
revoke all on function public.rewards_my_billing() from public, anon;
grant execute on function public.rewards_my_billing() to authenticated;

create or replace function public.rewards_publication_overview(p_program_id uuid default null)
returns table(plan text,status text,published_count int,published_limit int,total_cards int,can_publish boolean,reason text)
language plpgsql security definer set search_path = '' as $$
declare b public.rewards_businesses%rowtype; pc int; tc int; lim int; target_status text; allowed boolean; free_active boolean;
begin
  select * into b from public.rewards_businesses where owner_id=auth.uid();
  if not found then raise exception 'No se encontró el negocio.'; end if;
  free_active:=rewards_private.free_trial_active(b);
  allowed:=free_active or (b.rewards_plan<>'trial' and b.subscription_status in ('active','trialing'));
  select count(*) filter (where publication_status='published')::int,count(*)::int into pc,tc
  from public.rewards_loyalty_programs where business_id=b.id;
  lim:=coalesce((public.rewards_plan_limits(case when free_active then b.free_trial_plan else b.rewards_plan end)->>'published_cards')::int,0);
  if p_program_id is not null then
    select publication_status into target_status from public.rewards_loyalty_programs where id=p_program_id and business_id=b.id;
    if not found then raise exception 'Tarjeta no encontrada.'; end if;
  end if;
  return query select case when free_active then b.free_trial_plan else b.rewards_plan end,case when free_active then 'free_trial' else b.subscription_status end,pc,lim,tc,
    case when not allowed then false when target_status='published' then true else pc<lim end,
    case when not allowed then 'plan_required' when target_status='published' then 'already_published'
         when pc>=lim then 'published_limit' else 'ok' end;
end $$;

create or replace function public.rewards_publish_program(p_program_id uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare b public.rewards_businesses%rowtype; lim int; used int; ps text; free_active boolean;
begin
  select rb.* into b from public.rewards_businesses rb
  join public.rewards_loyalty_programs p on p.business_id=rb.id
  where p.id=p_program_id and rb.owner_id=auth.uid() for update of rb;
  if not found then raise exception 'Tarjeta no encontrada.'; end if;
  free_active:=rewards_private.free_trial_active(b);
  if not free_active and (b.rewards_plan='trial' or b.subscription_status not in ('active','trialing')) then
    raise exception 'PLAN_REQUIRED: Debes contratar un plan para publicar esta tarjeta.';
  end if;
  select publication_status into ps from public.rewards_loyalty_programs where id=p_program_id and business_id=b.id;
  if ps='published' then return true; end if;
  lim:=coalesce((public.rewards_plan_limits(case when free_active then b.free_trial_plan else b.rewards_plan end)->>'published_cards')::int,0);
  select count(*)::int into used from public.rewards_loyalty_programs where business_id=b.id and publication_status='published';
  if used>=lim then raise exception 'PUBLISHED_LIMIT: Puedes publicar hasta % tarjeta(s). Apaga una tarjeta o mejora tu plan.',lim; end if;
  update public.rewards_loyalty_programs
    set publication_status='published',published_at=coalesce(published_at,now())
    where id=p_program_id and business_id=b.id;
  return found;
end $$;

create or replace function rewards_private.guard_trial_program_publication()
returns trigger language plpgsql security definer set search_path = '' as $$
declare b public.rewards_businesses%rowtype; used int;
begin
  if new.publication_status<>'published' then return new; end if;
  select rb.* into b from public.rewards_businesses rb where rb.id=new.business_id;
  if b.free_trial_ends_at is null or (b.rewards_plan<>'trial' and b.subscription_status in ('active','trialing')) then return new; end if;
  -- A trial card keeps its stored publication state on expiry, for automatic reactivation after payment.
  if tg_op='UPDATE' and old.publication_status='published' and old.business_id=new.business_id then return new; end if;
  perform 1 from public.rewards_businesses where id=b.id for update;
  select rb.* into b from public.rewards_businesses rb where rb.id=new.business_id;
  if not rewards_private.free_trial_active(b) then
    raise exception 'PLAN_REQUIRED: Contrata un plan para publicar.';
  end if;
  select count(*)::int into used from public.rewards_loyalty_programs
    where business_id=b.id and publication_status='published' and id<>new.id;
  if used>=(public.rewards_plan_limits(b.free_trial_plan)->>'published_cards')::int then
    raise exception 'PUBLISHED_LIMIT: Alcanzaste el cupo de tarjetas publicadas de tu prueba.';
  end if;
  return new;
end $$;

drop trigger if exists rewards_trial_program_publication on public.rewards_loyalty_programs;
create trigger rewards_trial_program_publication before insert or update of publication_status,business_id
on public.rewards_loyalty_programs for each row execute function rewards_private.guard_trial_program_publication();

create or replace function rewards_private.guard_trial_customer_activity()
returns trigger language plpgsql security definer set search_path = '' as $$
declare b public.rewards_businesses%rowtype;
begin
  select rb.* into b from public.rewards_businesses rb where rb.id=new.business_id;
  if not rewards_private.trial_card_available(b) then
    raise exception 'El mes gratis terminó. Contrata un plan para retomar la operación de esta tarjeta.';
  end if;
  return new;
end $$;

drop trigger if exists rewards_trial_customer_activity on public.rewards_customers;
create trigger rewards_trial_customer_activity
before insert or update of current_value,expires_at,last_access_state on public.rewards_customers
for each row execute function rewards_private.guard_trial_customer_activity();

-- Amend the installed functions in place, retaining their result columns and legacy overloads.
-- A missing anchor raises an error and rolls back the entire migration.
do $$
declare f record; ddl text; amended text; old_clause text; new_clause text;
begin
  for f in select p.oid,p.proname,pg_get_function_identity_arguments(p.oid) as args
    from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname='public' and p.proname in (
      'rewards_public_program','rewards_public_program_card','rewards_public_card',
      'rewards_join_program','rewards_join_program_card','rewards_join_program_wallet',
      'rewards_enforce_program_limit','rewards_enforce_customer_limit','rewards_enforce_staff_plan_limit',
      'rewards_scan_has_program_access','rewards_scan_lookup',
      'rewards_send_wallet_notification','rewards_check_birthday_plan','rewards_claim_birthday_notifications')
  loop
    ddl:=pg_get_functiondef(f.oid);
    if f.proname='rewards_join_program_wallet' and position('p_phone text' in f.args)=0 then
      continue;
    end if;
    case f.proname
      when 'rewards_public_card' then
        old_clause:='where c.public_code=upper(p_code)';
        new_clause:=old_clause||' and rewards_private.trial_card_available(b)';
      when 'rewards_scan_lookup' then
        old_clause:='AND (b.owner_id=auth.uid() OR public.rewards_is_program_staff(p.id))';
        new_clause:=old_clause||' and rewards_private.trial_card_available(b)';
      when 'rewards_scan_has_program_access' then
        old_clause:='select exists(';
        new_clause:='select exists(select 1 from public.rewards_loyalty_programs p join public.rewards_businesses b on b.id=p.business_id where p.id=p_program and rewards_private.trial_card_available(b)) and (exists(';
      when 'rewards_enforce_program_limit' then
        old_clause:='select coalesce(b.rewards_plan,''trial'') into v_plan';
        new_clause:='select case when rewards_private.free_trial_active(b) then b.free_trial_plan else coalesce(b.rewards_plan,''trial'') end into v_plan';
      when 'rewards_enforce_customer_limit' then
        old_clause:='select coalesce(b.rewards_plan,''trial'') into v_plan';
        new_clause:='select case when rewards_private.free_trial_active(b) then b.free_trial_plan else coalesce(b.rewards_plan,''trial'') end into v_plan';
      when 'rewards_enforce_staff_plan_limit' then
        old_clause:='select coalesce(b.rewards_plan,''trial'') into v_plan';
        new_clause:='select case when rewards_private.free_trial_active(b) then b.free_trial_plan else coalesce(b.rewards_plan,''trial'') end into v_plan';
      when 'rewards_send_wallet_notification' then
        old_clause:='select b.rewards_plan, b.subscription_status into v_plan, v_subscription_status';
        new_clause:='select case when rewards_private.free_trial_active(b) then b.free_trial_plan else b.rewards_plan end, case when rewards_private.free_trial_active(b) then ''trialing'' else b.subscription_status end into v_plan, v_subscription_status';
      when 'rewards_check_birthday_plan' then
        old_clause:='SELECT rewards_plan,subscription_status INTO v_plan,v_status FROM public.rewards_businesses WHERE id=NEW.business_id';
        new_clause:='select case when rewards_private.free_trial_active(b) then b.free_trial_plan else b.rewards_plan end, case when rewards_private.free_trial_active(b) then ''trialing'' else b.subscription_status end into v_plan,v_status from public.rewards_businesses b where id=NEW.business_id';
      when 'rewards_claim_birthday_notifications' then
        old_clause:='b.rewards_plan IN (''basic'',''pro'',''business'') AND b.subscription_status IN (''active'',''trialing'')';
        new_clause:='('||old_clause||' or rewards_private.free_trial_active(b))';
      else
        old_clause:='p.status=''active''';
        new_clause:=old_clause||' and exists(select 1 from public.rewards_businesses trial_business where trial_business.id=p.business_id and rewards_private.trial_card_available(trial_business,p.publication_status))';
    end case;
    if position(new_clause in ddl)>0 then continue; end if;
    if position(lower(old_clause) in lower(ddl))=0 then
      raise exception 'No se encontró el control esperado en %(%)',f.proname,f.args;
    end if;
    -- Replace exactly the observed token, case-insensitively, only once.
    amended:=overlay(ddl placing new_clause from position(lower(old_clause) in lower(ddl)) for length(old_clause));
    if f.proname='rewards_scan_has_program_access' then
      amended:=replace(amended,');'||chr(10)||'$function$', '));'||chr(10)||'$function$');
    end if;
    execute amended;
  end loop;
end $$;

-- Both plan-limit triggers run with the role of the operation. Expose only the
-- pure row-based predicate to those roles, without granting access to any data.
grant usage on schema rewards_private to anon, authenticated, service_role;
revoke all on all functions in schema rewards_private from public;
grant execute on function rewards_private.free_trial_active(public.rewards_businesses) to anon, authenticated, service_role;

commit;
