-- Исправление 0041: admin_list_businesses падала с «column reference
-- "status" is ambiguous».
--
-- Причина та же, от которой в 0041 защищено поле new_paid_until: имена
-- выходных полей функции видны внутри её тела как переменные. Выходное поле
-- status столкнулось с business_payments.status в filter-условиях
-- подзапроса. Лечится квалификацией всех колонок внутри lateral (bp.status,
-- bp.kind, bp.amount, bp.currency) — так имя колонки нельзя спутать с
-- выходным полем.
--
-- Поймано verify-onboarding.js:92-94 — единственной проверкой, которая
-- вызывает эту функцию от имени настоящего админа.

create or replace function public.admin_list_businesses()
returns table (
  id uuid, name text, category_id text, city text, district text, phone text,
  status text, paid_until date, created_at timestamptz, published_at timestamptz,
  owner_id uuid, owner_name text, owner_email text, owner_phone text,
  upcoming_bookings int,
  is_trial boolean, paid_total numeric, payments_count int,
  last_payment_at timestamptz, last_payment_amount numeric, pending_payments int
)
language plpgsql
security definer
stable
set search_path = public
as $$
begin
  if not public.is_platform_admin() then
    raise exception 'Только для администратора' using errcode = '42501';
  end if;
  return query
  select b.id, b.name, b.category_id, b.city, b.district, b.phone,
         b.status, b.paid_until, b.created_at, b.published_at,
         b.owner_id, p.name, u.email::text, p.phone,
         (select count(*)::int from public.bookings bk
          where bk.business_id = b.id and bk.status = 'confirmed' and bk.starts_at > now()),
         (agg.trials > 0 and agg.paid_subs = 0),
         coalesce(agg.paid_total, 0)::numeric(12,2),
         coalesce(agg.paid_subs, 0),
         lastp.paid_at, lastp.amount,
         coalesce(agg.pending, 0)
  from public.businesses b
  left join public.profiles p on p.id = b.owner_id
  left join auth.users u on u.id = b.owner_id
  left join lateral (
    select count(*) filter (where bp.kind = 'trial')::int as trials,
           count(*) filter (where bp.kind = 'subscription' and bp.status = 'paid')::int as paid_subs,
           count(*) filter (where bp.status = 'pending')::int as pending,
           sum(bp.amount) filter (where bp.status = 'paid' and bp.currency = 'AZN') as paid_total
    from public.business_payments bp where bp.business_id = b.id
  ) agg on true
  left join lateral (
    select bp.paid_at, bp.amount
    from public.business_payments bp
    where bp.business_id = b.id and bp.status = 'paid' and bp.kind = 'subscription'
    order by bp.paid_at desc limit 1
  ) lastp on true
  order by b.created_at desc;
end;
$$;
revoke all on function public.admin_list_businesses() from public, anon;
grant execute on function public.admin_list_businesses() to authenticated;
