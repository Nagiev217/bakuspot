-- Две находки scripts/verify-billing.js по миграции 0041.
--
-- 1. admin_revenue_summary падала с «column reference "amount" is
--    ambiguous» — то же, что в 0042 было со status: имя выходного поля
--    функции видно внутри её тела как переменная, и выходное поле amount
--    столкнулось с business_payments.amount в sum(amount). Отчёт о выручке
--    не работал вообще.
--
-- 2. admin_refund_payment оформляла возврат по платежу в статусе 'pending',
--    то есть по деньгам, которые ещё не получены. Возврат возможен только
--    по полученному платежу; неполученный платёж нужно не возвращать, а
--    отменять (отдельная задача, пока такой кнопки нет).

-- ─── 1. Выручка: квалифицируем суммы ─────────────────────────────────────

create or replace function public.admin_revenue_summary(p_months int default 12)
returns table (month date, payments_count int, salons_count int,
               amount numeric, by_method jsonb)
language plpgsql
security definer
stable
set search_path = public
as $$
declare
  v_this_month date := date_trunc('month', (now() at time zone 'Asia/Baku')::date)::date;
begin
  if not public.is_platform_admin() then
    raise exception 'Только для администратора' using errcode = '42501';
  end if;
  p_months := least(greatest(coalesce(p_months, 12), 1), 60);

  return query
  with months as (
    select (v_this_month - ((p_months - 1 - g) || ' months')::interval)::date as m
    from generate_series(0, p_months - 1) g
  ),
  paid as (
    select date_trunc('month', (bp.paid_at at time zone 'Asia/Baku'))::date as m,
           bp.method as pay_method,
           bp.amount as pay_amount,
           bp.business_id
    from public.business_payments bp
    where bp.status = 'paid' and bp.currency = 'AZN' and bp.amount > 0
      and bp.paid_at >= (v_this_month - ((p_months - 1) || ' months')::interval)
  ),
  totals as (
    select pp.m, count(*)::int as cnt, count(distinct pp.business_id)::int as salons,
           sum(pp.pay_amount)::numeric(12,2) as total
    from paid pp group by pp.m
  ),
  methods as (
    select x.m, jsonb_object_agg(x.pay_method, x.a) as agg_method
    from (select pp.m, pp.pay_method, sum(pp.pay_amount)::numeric(12,2) as a
          from paid pp group by pp.m, pp.pay_method) x
    group by x.m
  )
  select mo.m,
         coalesce(t.cnt, 0), coalesce(t.salons, 0),
         coalesce(t.total, 0)::numeric(12,2),
         coalesce(me.agg_method, '{}'::jsonb)
  from months mo
  left join totals t on t.m = mo.m
  left join methods me on me.m = mo.m
  order by mo.m desc;
end;
$$;
revoke execute on function public.admin_revenue_summary(int) from public, anon;
grant execute on function public.admin_revenue_summary(int) to authenticated;

-- ─── 2. Возврат только по полученному платежу ────────────────────────────

create or replace function public.admin_refund_payment(p_payment_id uuid, p_note text default null)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare v_status text;
begin
  if not public.is_platform_admin() then
    raise exception 'Только для администратора' using errcode = '42501';
  end if;
  select bp.status into v_status from public.business_payments bp where bp.id = p_payment_id;
  if not found then
    raise exception 'Платёж не найден' using errcode = 'P0002';
  end if;
  if v_status = 'refunded' then
    raise exception 'Платёж уже возвращён' using errcode = '22023';
  end if;
  -- Нельзя вернуть то, что не получено: платёж в ожидании отменяется, а не
  -- возвращается.
  if v_status <> 'paid' then
    raise exception 'Возврат возможен только по полученному платежу' using errcode = '22023';
  end if;
  update public.business_payments
  set status = 'refunded', refunded_at = now(), note = coalesce(p_note, note)
  where id = p_payment_id;
end;
$$;
revoke execute on function public.admin_refund_payment from public, anon;
grant execute on function public.admin_refund_payment to authenticated;
