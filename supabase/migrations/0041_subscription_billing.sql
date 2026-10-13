-- Подписка салонов: прайс, журнал платежей, пробный период, отчёты.
--
-- До этой миграции «подписка» — одна колонка businesses.paid_until (0022),
-- которую админ двигал вручную. Не было ни цен, ни учёта денег, ни следа
-- того, кто и когда продлил.
--
-- Миграция ТОЛЬКО добавляет: ни одна проверка видимости салона
-- (businesses_public_read_active, business_is_bookable, catalog_businesses)
-- здесь не трогается, поэтому каталог сломаться не может. Льготный период
-- и напоминания вынесены в 0042 — их откат не должен уносить журнал денег.
--
-- Цены показываем владельцу салона и админу, но НЕ клиенту и НЕ гостю:
-- у обеих новых таблиц RLS без политик плюс явный revoke, читать их можно
-- только через функции ниже.

-- ─── 1. Прайс ────────────────────────────────────────────────────────────
-- Цены в базе, а не в коде: поменять прайс можно без релиза приложения.
-- Строку тарифа не правим, а выключаем (active = false) и добавляем новую —
-- иначе разъедется история: business_payments хранит копию суммы.

create table public.subscription_plans (
  id text primary key,                                  -- 'standard_1m', 'standard_3m', …
  months int not null check (months between 1 and 24),
  price numeric(10,2) not null check (price >= 0),
  currency text not null default 'AZN' check (currency = 'AZN'),
  active boolean not null default true,
  sort int not null default 0,
  created_at timestamptz not null default now()
);

-- Одна активная цена на срок; прошлые остаются неактивными строками.
create unique index subscription_plans_active_months_idx
  on public.subscription_plans (months) where active;

insert into public.subscription_plans (id, months, price, sort) values
  ('standard_1m',   1,  49.00, 1),
  ('standard_3m',   3, 129.00, 2),
  ('standard_6m',   6, 239.00, 3),
  ('standard_12m', 12, 429.00, 4);

alter table public.subscription_plans enable row level security;
-- Политик нет — как у notification_outbox (0018:42) и review_reports (0039).
-- revoke поверх RLS: Supabase по умолчанию выдаёт SELECT на новые таблицы
-- в public, и RLS без политик — единственное, что закрывает прайс.
revoke all on table public.subscription_plans from anon, authenticated;

-- ─── 2. Журнал платежей ──────────────────────────────────────────────────
-- Одна строка — один оплаченный период. Заодно закрывает отсутствие журнала
-- действий админа: recorded_by помнит, кто принял платёж.

create table public.business_payments (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,

  -- subscription — оплаченный период; trial — бесплатные дни при создании;
  -- adjustment — ручная правка даты админом (сумма 0, срок не считается).
  kind text not null default 'subscription'
    check (kind in ('subscription', 'trial', 'adjustment')),
  plan_id text references public.subscription_plans(id),  -- null = нестандартная сумма
  months int not null default 0 check (months between 0 and 24),

  -- Сумма и валюта копируются в строку: смена цены в тарифе не переписывает
  -- историю. currency с check — чтобы будущая строка в другой валюте не
  -- влилась молча в общий итог отчёта.
  amount numeric(10,2) not null default 0 check (amount >= 0),
  currency text not null default 'AZN' check (currency = 'AZN'),

  method text not null default 'bank_transfer'
    check (method in ('bank_transfer', 'cash', 'card', 'free')),
  status text not null default 'paid'
    check (status in ('pending', 'paid', 'refunded')),

  -- Задел под онлайн-эквайринг (этап 3, после регистрации ИП).
  provider text,              -- 'kapital' | 'azericard' | … | null (вручную)
  provider_ref text,          -- id транзакции у банка
  invoice_no text,            -- номер счёта, когда появится ИП

  paid_at timestamptz not null default now(),
  period_start date,
  period_end date,

  recorded_by uuid references public.profiles(id) on delete set null,
  note text check (note is null or length(note) <= 500),

  created_at timestamptz not null default now(),
  refunded_at timestamptz,

  constraint business_payments_period_ck check (
    kind = 'adjustment'
    or (period_start is not null and period_end is not null and period_end >= period_start)),
  constraint business_payments_months_ck check (kind <> 'subscription' or months >= 1),
  constraint business_payments_refund_ck check (status <> 'refunded' or refunded_at is not null)
);

create index business_payments_business_idx on public.business_payments (business_id, paid_at desc);
create index business_payments_revenue_idx on public.business_payments (paid_at) where status = 'paid';
-- Защита от двойного зачисления: банк может прислать вебхук дважды.
-- Только provider_ref, без provider: в уникальном индексе NULL-ы считаются
-- разными, и пара (null, 'x') дважды прошла бы проверку.
create unique index business_payments_provider_ref_idx
  on public.business_payments (provider_ref) where provider_ref is not null;
create unique index business_payments_invoice_no_idx
  on public.business_payments (invoice_no) where invoice_no is not null;

alter table public.business_payments enable row level security;
-- Политик нет: даже владелец читает свои платежи через my_payments(),
-- а не напрямую.
revoke all on table public.business_payments from anon, authenticated;

-- ─── 3. Журнал только дописывается ───────────────────────────────────────
-- RLS останавливает клиентов, но функции SECURITY DEFINER работают от
-- владельца и могли бы переписать историю. Запрещаем на уровне таблицы —
-- приём тот же, что у guard_review_moderation (0039).

create function public.guard_payment_immutable()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if TG_OP = 'DELETE' then
    raise exception 'Платежи не удаляются — оформите возврат' using errcode = '42501';
  end if;
  if new.business_id <> old.business_id
     or new.kind <> old.kind
     or new.months <> old.months
     or new.amount <> old.amount
     or new.paid_at <> old.paid_at
     or new.period_start is distinct from old.period_start
     or new.period_end is distinct from old.period_end
     or new.recorded_by is distinct from old.recorded_by then
    raise exception 'Строку платежа нельзя переписать' using errcode = '42501';
  end if;
  return new;
end;
$$;
revoke execute on function public.guard_payment_immutable() from public, anon, authenticated;

create trigger business_payments_immutable
  before update or delete on public.business_payments
  for each row execute function public.guard_payment_immutable();

-- ─── 4. Приём платежа ────────────────────────────────────────────────────
-- Арифметика отделена от проверки прав: этап 3 (вебхук банка) добавит
-- тонкую обёртку вокруг _apply_payment, а не копию этой логики.

create function public._apply_payment(
  p_business_id uuid,
  p_kind text,
  p_plan_id text,
  p_months int,
  p_days int,
  p_amount numeric,
  p_method text,
  p_status text,
  p_paid_at timestamptz,
  p_provider text,
  p_provider_ref text,
  p_invoice_no text,
  p_note text,
  p_recorded_by uuid
)
returns table (payment_id uuid, new_paid_until date, period_from date, period_to date)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_today date := (now() at time zone 'Asia/Baku')::date;
  v_current date;
  v_from date;
  v_to date;
  v_months int := p_months;
  v_amount numeric(10,2) := p_amount;
  v_prev text := coalesce(current_setting('bookspot.bypass_role_guard', true), '');
  v_id uuid;
begin
  -- Блокировка строки салона: без неё два админа, нажавшие «продлить»
  -- одновременно, прочитают одну и ту же дату и запишут одинаковую —
  -- оплаченный месяц потеряется при двух строках в журнале.
  select b.paid_until into v_current
  from public.businesses b where b.id = p_business_id for update;
  if not found then
    raise exception 'Салон не найден' using errcode = 'P0002';
  end if;

  if p_plan_id is not null then
    select coalesce(v_months, sp.months), coalesce(v_amount, sp.price)
      into v_months, v_amount
    from public.subscription_plans sp where sp.id = p_plan_id;
    if not found then
      raise exception 'Тариф не найден' using errcode = 'P0002';
    end if;
  end if;
  if p_kind = 'subscription' and coalesce(v_months, 0) < 1 then
    raise exception 'Не указан срок подписки' using errcode = '22023';
  end if;
  v_amount := coalesce(v_amount, 0);

  -- Продление от max(paid_until, сегодня): предоплаченные месяцы не
  -- сгорают, а истёкшая подписка не продлевается «в прошлое».
  -- Та же логика, что была на клиенте (admin-business/[id].jsx), но здесь
  -- без ошибки JS: addMonthsISO('2026-10-31', 1) давал 1 декабря,
  -- а date + interval '1 month' корректно даёт 30 ноября.
  v_from := greatest(coalesce(v_current, v_today), v_today);
  v_to := case
    when p_days is not null then v_from + p_days
    else (v_from + (coalesce(v_months, 0) || ' months')::interval)::date
  end;

  insert into public.business_payments (
    business_id, kind, plan_id, months, amount, method, status,
    provider, provider_ref, invoice_no, paid_at,
    period_start, period_end, recorded_by, note, refunded_at)
  values (
    p_business_id, p_kind, p_plan_id, coalesce(v_months, 0), v_amount, p_method, p_status,
    p_provider, p_provider_ref, p_invoice_no, coalesce(p_paid_at, now()),
    case when p_kind = 'adjustment' then null else v_from end,
    case when p_kind = 'adjustment' then null else v_to end,
    p_recorded_by, p_note,
    case when p_status = 'refunded' then now() end)
  returning id into v_id;

  -- Дату двигает только фактически полученная оплата (и пробный период).
  if p_status = 'paid' and p_kind in ('subscription', 'trial') then
    perform set_config('bookspot.bypass_role_guard', 'on', true);
    update public.businesses set paid_until = v_to where id = p_business_id;
    -- Возвращаем прежнее значение: admin_set_subscription (0022) защиту
    -- включала и не выключала, оставляя её снятой до конца запроса.
    perform set_config('bookspot.bypass_role_guard', v_prev, true);
  else
    v_to := v_current;   -- pending ничего не продлевает
  end if;

  payment_id := v_id;
  new_paid_until := v_to;   -- не paid_until: имя совпало бы с колонкой businesses
  period_from := v_from;
  period_to := v_to;
  return next;
end;
$$;
revoke execute on function public._apply_payment from public, anon, authenticated, service_role;

create function public.admin_add_payment(
  p_business_id uuid,
  p_plan_id text default null,
  p_months int default null,
  p_amount numeric default null,
  p_method text default 'bank_transfer',
  p_status text default 'paid',
  p_paid_at timestamptz default null,
  p_provider text default null,
  p_provider_ref text default null,
  p_invoice_no text default null,
  p_note text default null
)
returns table (payment_id uuid, new_paid_until date, period_from date, period_to date)
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_platform_admin() then
    raise exception 'Только для администратора' using errcode = '42501';
  end if;
  if p_method not in ('bank_transfer', 'cash', 'card', 'free') then
    raise exception 'Неизвестный способ оплаты' using errcode = '22023';
  end if;
  if p_status not in ('pending', 'paid') then
    raise exception 'Недопустимый статус платежа' using errcode = '22023';
  end if;
  if p_amount is not null and (p_amount < 0 or p_amount > 100000) then
    raise exception 'Недопустимая сумма' using errcode = '22023';
  end if;
  if p_paid_at is not null and p_paid_at > now() + interval '1 day' then
    raise exception 'Дата оплаты в будущем' using errcode = '22023';
  end if;
  return query select * from public._apply_payment(
    p_business_id, 'subscription', p_plan_id, p_months, null, p_amount, p_method, p_status,
    coalesce(p_paid_at, now()), p_provider, p_provider_ref, p_invoice_no, p_note, auth.uid());
end;
$$;
revoke execute on function public.admin_add_payment from public, anon;
grant execute on function public.admin_add_payment to authenticated;

-- Возврат: помечает платёж, дату НЕ трогает. Срок правится отдельно через
-- admin_set_subscription — два простых шага понятнее одного хитрого.
create function public.admin_refund_payment(p_payment_id uuid, p_note text default null)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_platform_admin() then
    raise exception 'Только для администратора' using errcode = '42501';
  end if;
  update public.business_payments
  set status = 'refunded', refunded_at = now(),
      note = coalesce(p_note, note)
  where id = p_payment_id and status <> 'refunded';
  if not found then
    raise exception 'Платёж не найден или уже возвращён' using errcode = 'P0002';
  end if;
end;
$$;
revoke execute on function public.admin_refund_payment from public, anon;
grant execute on function public.admin_refund_payment to authenticated;

-- ─── 5. Коррекция даты (тело из 0022:467-486) ────────────────────────────
-- Остаётся, но теперь это ТОЛЬКО исправление даты: обычное продление —
-- admin_add_payment, которое пишет сумму, способ оплаты и кто её принял.
-- Добавлены: блокировка строки, восстановление GUC и строка в журнале.

create or replace function public.admin_set_subscription(p_business_id uuid, p_paid_until date)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_old date;
  v_prev text := coalesce(current_setting('bookspot.bypass_role_guard', true), '');
begin
  if not public.is_platform_admin() then
    raise exception 'Только для администратора' using errcode = '42501';
  end if;
  select paid_until into v_old from public.businesses where id = p_business_id for update;
  if not found then
    raise exception 'Салон не найден' using errcode = 'P0002';
  end if;
  perform set_config('bookspot.bypass_role_guard', 'on', true);
  update public.businesses set paid_until = p_paid_until where id = p_business_id;
  perform set_config('bookspot.bypass_role_guard', v_prev, true);

  insert into public.business_payments
    (business_id, kind, months, amount, method, status, recorded_by, note)
  values (p_business_id, 'adjustment', 0, 0, 'free', 'paid', auth.uid(),
          'paid_until: ' || coalesce(v_old::text, '∞') || ' → ' || coalesce(p_paid_until::text, '∞'));
end;
$$;
revoke execute on function public.admin_set_subscription from public, anon;
grant execute on function public.admin_set_subscription to authenticated;

-- ─── 6. Пробный период ───────────────────────────────────────────────────
-- Выдаётся строкой kind='trial', которая ставит paid_until = сегодня + N.
--
-- Почему не колонкой trial_ends_at: три проверки видимости начали бы
-- сверять две даты вместо одной.
-- Почему не «нет платежей = пробный»: у старых салонов с paid_until = NULL
-- платежей тоже нет, и они навсегда стали бы «пробными».
-- Почему не триггером на insert: seed-baku-salons.js пишет в businesses
-- напрямую под service_role и полагается на NULL = бессрочно — триггер
-- тихо похоронил бы демо-салоны через 30 дней.

create function public.business_is_trial(target_business_id uuid)
returns boolean
language sql
security definer
stable
set search_path = public
as $$
  select exists (select 1 from public.business_payments
                 where business_id = target_business_id and kind = 'trial')
     and not exists (select 1 from public.business_payments
                 where business_id = target_business_id
                   and kind = 'subscription' and status = 'paid');
$$;
revoke execute on function public.business_is_trial(uuid) from public, anon, authenticated;

-- drop обязателен: с двумя сигнатурами (8 и 9 аргументов, девятый с
-- default) PostgREST на вызов с 8 ключами упал бы с «could not choose the
-- best candidate function». Edge Function manage-accounts шлёт 8 — она
-- продолжит работать без переразвёртывания.
drop function public.admin_create_business(uuid, text, text, text, text, text, text, date);

create function public.admin_create_business(
  p_owner_id uuid,
  p_name text,
  p_category_id text,
  p_city text,
  p_district text,
  p_address text,
  p_phone text,
  p_paid_until date,
  p_trial_days int default 30   -- 0 = без подписки (NULL, как демо-салоны)
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_business_id uuid;
begin
  if p_name is null or length(trim(p_name)) < 2 then
    raise exception 'Некорректное название' using errcode = '22023';
  end if;
  if p_city is null or length(trim(p_city)) = 0 then
    raise exception 'Не указан город' using errcode = '22023';
  end if;
  if exists (select 1 from public.profiles where id = p_owner_id and business_id is not null) then
    raise exception 'У этого пользователя уже есть бизнес' using errcode = '23505';
  end if;

  insert into public.businesses (owner_id, name, category_id, city, district, address, phone, paid_until)
  values (p_owner_id, trim(p_name), p_category_id, trim(p_city), p_district, p_address, p_phone, p_paid_until)
  returning id into v_business_id;

  insert into public.business_members (business_id, user_id, role) values (v_business_id, p_owner_id, 'owner');

  perform set_config('bookspot.bypass_role_guard', 'on', true);
  update public.profiles
  set role = 'business_owner', business_id = v_business_id, must_change_password = true
  where id = p_owner_id;

  -- Пробный период — только если конкретная дата не передана.
  if p_paid_until is null and coalesce(p_trial_days, 0) > 0 then
    perform public._apply_payment(
      v_business_id, 'trial', null, 0, p_trial_days, 0, 'free', 'paid', now(),
      null, null, null, p_trial_days || ' дней бесплатно', null);
  end if;

  return v_business_id;
end;
$$;
revoke all on function public.admin_create_business(uuid, text, text, text, text, text, text, date, int) from public;
grant execute on function public.admin_create_business(uuid, text, text, text, text, text, text, date, int) to service_role;

-- ─── 7. Что видит владелец салона ────────────────────────────────────────
-- Только о своём салоне. Цены показываем (решение владельца продукта:
-- экран «Размещение» в режиме бизнеса), но клиенту и гостю — нет.

create function public.my_subscription()
returns table (business_id uuid, business_name text, paid_until date,
               days_left int, state text, is_trial boolean)
language plpgsql
security definer
stable
set search_path = public
as $$
declare v_today date := (now() at time zone 'Asia/Baku')::date;
begin
  return query
  select b.id, b.name, b.paid_until,
         (b.paid_until - v_today)::int,
         case when b.paid_until is null then 'unlimited'
              when b.paid_until >= v_today then
                   case when public.business_is_trial(b.id) then 'trial' else 'active' end
              when b.paid_until + 3 >= v_today then 'grace'
              else 'expired' end,
         public.business_is_trial(b.id)
  from public.businesses b
  where b.owner_id = auth.uid();
end;
$$;
revoke execute on function public.my_subscription() from public, anon;
grant execute on function public.my_subscription() to authenticated;

create function public.my_plans()
returns table (id text, months int, price numeric, currency text)
language plpgsql
security definer
stable
set search_path = public
as $$
begin
  -- Прайс видит только владелец салона (и админ ниже своей функцией).
  if not exists (select 1 from public.businesses where owner_id = auth.uid()) then
    raise exception 'Нет доступа' using errcode = '42501';
  end if;
  return query
  select sp.id, sp.months, sp.price, sp.currency
  from public.subscription_plans sp where sp.active order by sp.sort, sp.months;
end;
$$;
revoke execute on function public.my_plans() from public, anon;
grant execute on function public.my_plans() to authenticated;

create function public.my_payments(p_limit int default 50)
returns table (id uuid, kind text, months int, amount numeric, currency text,
               method text, status text, paid_at timestamptz,
               period_start date, period_end date, invoice_no text)
language plpgsql
security definer
stable
set search_path = public
as $$
begin
  p_limit := least(greatest(coalesce(p_limit, 50), 1), 200);
  return query
  select bp.id, bp.kind, bp.months, bp.amount, bp.currency,
         bp.method, bp.status, bp.paid_at, bp.period_start, bp.period_end, bp.invoice_no
  from public.business_payments bp
  join public.businesses b on b.id = bp.business_id
  where b.owner_id = auth.uid() and bp.kind <> 'adjustment'
  order by bp.paid_at desc
  limit p_limit;
end;
$$;
revoke execute on function public.my_payments(int) from public, anon;
grant execute on function public.my_payments(int) to authenticated;

-- ─── 8. Что видит админ ──────────────────────────────────────────────────

create function public.admin_list_plans()
returns table (id text, months int, price numeric, currency text, active boolean)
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
  select sp.id, sp.months, sp.price, sp.currency, sp.active
  from public.subscription_plans sp where sp.active order by sp.sort, sp.months;
end;
$$;
revoke execute on function public.admin_list_plans() from public, anon;
grant execute on function public.admin_list_plans() to authenticated;

create function public.admin_list_payments(
  p_business_id uuid default null,
  p_limit int default 100,
  p_offset int default 0
)
returns table (id uuid, business_id uuid, business_name text, kind text, plan_id text,
               months int, amount numeric, currency text, method text, status text,
               provider text, provider_ref text, invoice_no text,
               paid_at timestamptz, period_start date, period_end date,
               note text, recorded_by uuid, recorded_by_name text, refunded_at timestamptz)
language plpgsql
security definer
stable
set search_path = public
as $$
begin
  if not public.is_platform_admin() then
    raise exception 'Только для администратора' using errcode = '42501';
  end if;
  p_limit := least(greatest(coalesce(p_limit, 100), 1), 500);
  p_offset := greatest(coalesce(p_offset, 0), 0);
  return query
  select bp.id, bp.business_id, b.name, bp.kind, bp.plan_id,
         bp.months, bp.amount, bp.currency, bp.method, bp.status,
         bp.provider, bp.provider_ref, bp.invoice_no,
         bp.paid_at, bp.period_start, bp.period_end,
         bp.note, bp.recorded_by, rp.name, bp.refunded_at
  from public.business_payments bp
  join public.businesses b on b.id = bp.business_id
  left join public.profiles rp on rp.id = bp.recorded_by
  where p_business_id is null or bp.business_id = p_business_id
  order by bp.paid_at desc
  limit p_limit offset p_offset;
end;
$$;
revoke execute on function public.admin_list_payments(uuid, int, int) from public, anon;
grant execute on function public.admin_list_payments(uuid, int, int) to authenticated;

-- Тип результата меняется → drop + create (как в 0024:241).
-- ВАЖНО: drop уносит с собой права, а 0030 отменил выдачу EXECUTE по
-- умолчанию — без grant ниже вся админка получит «permission denied».
drop function public.admin_list_businesses();
create function public.admin_list_businesses()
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
    select count(*) filter (where kind = 'trial')::int as trials,
           count(*) filter (where kind = 'subscription' and status = 'paid')::int as paid_subs,
           count(*) filter (where status = 'pending')::int as pending,
           sum(amount) filter (where status = 'paid' and currency = 'AZN') as paid_total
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

-- ─── 9. Выручка по месяцам ───────────────────────────────────────────────
-- Первая серверная агрегация денег в проекте (выручка салона за день до сих
-- пор считалась на клиенте).
--
-- Кассовый метод: сумма попадает в месяц оплаты (paid_at), а не
-- размазывается по оплаченному периоду — так понятнее владельцу. Строки
-- trial и adjustment несут сумму 0 и отсекаются условием amount > 0.

create function public.admin_revenue_summary(p_months int default 12)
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
           bp.method, bp.amount, bp.business_id
    from public.business_payments bp
    where bp.status = 'paid' and bp.currency = 'AZN' and bp.amount > 0
      and bp.paid_at >= (v_this_month - ((p_months - 1) || ' months')::interval)
  ),
  totals as (
    select m, count(*)::int as cnt, count(distinct business_id)::int as salons,
           sum(amount)::numeric(12,2) as amount
    from paid group by m
  ),
  methods as (
    select m, jsonb_object_agg(method, a) as by_method
    from (select m, method, sum(amount)::numeric(12,2) as a from paid group by m, method) x
    group by m
  )
  select mo.m,
         coalesce(t.cnt, 0), coalesce(t.salons, 0),
         coalesce(t.amount, 0)::numeric(12,2),
         coalesce(me.by_method, '{}'::jsonb)
  from months mo
  left join totals t on t.m = mo.m
  left join methods me on me.m = mo.m
  order by mo.m desc;
end;
$$;
revoke execute on function public.admin_revenue_summary(int) from public, anon;
grant execute on function public.admin_revenue_summary(int) to authenticated;
