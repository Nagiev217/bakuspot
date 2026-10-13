-- База клиентов салона.
--
-- Записи клиентов в bookings есть с 0001, но нигде не сводятся: владелец не
-- мог увидеть, что этот человек был у него семь раз, всегда к одному
-- мастеру и всегда на одну услугу. Постоянные клиенты — главный актив
-- салона, и приложение про них не знало ничего.
--
-- Решение без дублирования данных: счётчики НЕ хранятся, а считаются из
-- bookings при каждом запросе. Хранится только то, что пишет владелец —
-- заметка, отметка «постоянный» и своё имя клиента. Поэтому цифры не могут
-- разойтись с записями, и существующие брони дают базу клиентов сразу,
-- без переноса данных.
--
-- Опознаём клиента по телефону, а не по client_id: записи «по звонку»
-- (created_by = 'business') вообще не имеют client_id. Телефон при этом
-- нормализуется в базе — см. ниже, почему это обязательно.

-- ─── 1. Нормализация телефона на сервере ─────────────────────────────────
-- Повторяет apps/mobile/src/utils/phone.js. Нужна именно в базе:
-- create_manual_booking сохраняла телефон как набрал владелец (trim и всё),
-- а запись из приложения — уже нормализованным. Один и тот же человек,
-- записанный один раз по звонку как «050 123 45 67» и один раз сам как
-- «+994501234567», становился двумя разными клиентами.

create function public.normalize_phone(p_input text)
returns text
language plpgsql
immutable
as $$
declare
  v_raw text := btrim(coalesce(p_input, ''));
  v_digits text := regexp_replace(v_raw, '\D', '', 'g');
begin
  if v_digits = '' then return null; end if;
  -- Иностранный номер с «+» принимаем как есть.
  if left(v_raw, 1) = '+' then
    return case when length(v_digits) between 9 and 15 then '+' || v_digits else null end;
  end if;
  if left(v_digits, 3) = '994' and length(v_digits) = 12 then return '+' || v_digits; end if;
  if left(v_digits, 1) = '0' and length(v_digits) = 10 then return '+994' || substr(v_digits, 2); end if;
  if length(v_digits) = 9 then return '+994' || v_digits; end if;
  return null;
end;
$$;
revoke all on function public.normalize_phone(text) from public;
grant execute on function public.normalize_phone(text) to authenticated, service_role;

-- Ключ клиента внутри салона. Телефон — основной признак; «id:<uuid>»
-- остаётся для записи без телефона у зарегистрированного клиента.
create function public.client_key(p_phone text, p_client_id uuid)
returns text
language sql
immutable
as $$
  select coalesce(
    public.normalize_phone(p_phone),
    case when p_client_id is null then null else 'id:' || p_client_id::text end);
$$;
revoke all on function public.client_key(text, uuid) from public;
grant execute on function public.client_key(text, uuid) to authenticated, service_role;

-- Приводим то, что уже лежит в базе, к одному виду. Телефон, который не
-- разбирается (мусор), затираем в null — иначе он склеит разных людей
-- в одного «клиента с нераспознанным номером».
--
-- Пуши это не разошлёт: enqueue_booking_notifications (0035) ставит
-- уведомления только внутри ветки, где изменились status или starts_at,
-- а здесь меняется один client_phone.
update public.bookings
set client_phone = public.normalize_phone(client_phone)
where client_phone is not null
  and client_phone is distinct from public.normalize_phone(client_phone);

-- ─── 2. Ручная запись нормализует телефон ────────────────────────────────
-- Тело из 0022, изменена одна строка: client_phone нормализуется, а не
-- сохраняется как набрали.

create or replace function public.create_manual_booking(
  p_business_id uuid,
  p_master_id uuid,
  p_service_id uuid,
  p_date date,
  p_start text,
  p_client_name text,
  p_client_phone text default null
)
returns table (id uuid, starts_at timestamptz, ends_at timestamptz)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_hh int;
  v_mm int;
  v_start_min int;
  v_service record;
  v_master_business uuid;
  v_starts_at timestamptz;
  v_ends_at timestamptz;
  v_new_id uuid;
begin
  if v_uid is null then
    raise exception 'Требуется авторизация' using errcode = '28000';
  end if;
  if not exists (select 1 from public.businesses b where b.id = p_business_id and b.owner_id = v_uid)
     and not exists (select 1 from public.masters m where m.id = p_master_id and m.business_id = p_business_id and m.user_id = v_uid) then
    raise exception 'Нет доступа к записи к этому мастеру' using errcode = '42501';
  end if;
  if p_client_name is null or length(trim(p_client_name)) < 1 then
    raise exception 'Укажите имя клиента' using errcode = '22023';
  end if;
  if p_start !~ '^([01]\d|2[0-3]):([0-5]\d)$' then
    raise exception 'Неверный формат времени' using errcode = '22023';
  end if;
  v_hh := split_part(p_start, ':', 1)::int;
  v_mm := split_part(p_start, ':', 2)::int;
  v_start_min := v_hh * 60 + v_mm;

  select m.business_id into v_master_business from public.masters m where m.id = p_master_id;
  if v_master_business is null or v_master_business <> p_business_id then
    raise exception 'Мастер не найден в этом бизнесе' using errcode = 'P0002';
  end if;

  select s.id, s.name, s.price, s.duration_min into v_service
  from public.services s where s.id = p_service_id and s.business_id = p_business_id and s.active;
  if v_service.id is null then
    raise exception 'Услуга не найдена в этом бизнесе' using errcode = 'P0002';
  end if;

  v_starts_at := public.baku_local_to_utc(p_date, v_start_min);
  v_ends_at := v_starts_at + make_interval(mins => v_service.duration_min);

  perform public.assert_slot_bookable(p_master_id, p_service_id, v_starts_at, v_ends_at);

  begin
    insert into public.bookings (
      client_id, client_name, client_phone, business_id, master_id, service_id, service_name, price,
      starts_at, ends_at, status, created_by
    ) values (
      null, trim(p_client_name), public.normalize_phone(p_client_phone),
      p_business_id, p_master_id, p_service_id, v_service.name, v_service.price,
      v_starts_at, v_ends_at, 'confirmed', 'business'
    ) returning bookings.id into v_new_id;
  exception when exclusion_violation then
    raise exception 'Этот слот уже занят — обновите доступное время' using errcode = '23P01';
  end;

  id := v_new_id; starts_at := v_starts_at; ends_at := v_ends_at;
  return next;
end;
$$;
revoke all on function public.create_manual_booking from public, anon;
grant execute on function public.create_manual_booking to authenticated;

-- ─── 3. Что пишет о клиенте сам владелец ─────────────────────────────────
-- Только авторские поля. Ни одного счётчика: они считаются из bookings.

create table public.business_clients (
  business_id uuid not null references public.businesses(id) on delete cascade,
  client_key text not null,
  -- «аллергия на краску», «не любит машинку», «вечно опаздывает»
  note text check (note is null or length(note) <= 2000),
  display_name text check (display_name is null or length(trim(display_name)) between 1 and 120),
  is_vip boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (business_id, client_key)
);

alter table public.business_clients enable row level security;
-- Политик нет: заметки о клиентах — персональные данные, доступ только
-- через функции ниже, где проверяется, что это владелец своего салона.
revoke all on table public.business_clients from anon, authenticated;

-- ─── 4. Записи клиента с разрешённым телефоном ───────────────────────────
-- Один источник правды для обеих функций ниже, чтобы логика ключа не
-- разъехалась между списком и карточкой.
--
-- Имена выходных полей намеренно не совпадают с именами колонок bookings:
-- в plpgsql выходное поле видно как переменная, и неквалифицированная
-- колонка с таким же именем ломает функцию (на этом уже дважды обожглись
-- в 0042 и 0044).

create function public._client_bookings(p_business_id uuid)
returns table (ckey text, bid uuid, cname text, cphone text, cid uuid,
               bstatus text, bprice numeric, bstarts timestamptz,
               mname text, sname text)
language sql
security definer
stable
set search_path = public
as $$
  select public.client_key(
           coalesce(bo.client_phone, pr.phone), bo.client_id),
         bo.id,
         bo.client_name,
         public.normalize_phone(coalesce(bo.client_phone, pr.phone)),
         bo.client_id, bo.status, bo.price, bo.starts_at,
         m.name, bo.service_name
  from public.bookings bo
  left join public.profiles pr on pr.id = bo.client_id
  left join public.masters m on m.id = bo.master_id
  where bo.business_id = p_business_id;
$$;
revoke execute on function public._client_bookings(uuid) from public, anon, authenticated, service_role;

-- ─── 5. Список клиентов ──────────────────────────────────────────────────
-- Только владелец салона. Мастеру базу клиентов не отдаём намеренно:
-- список телефонов и сумм — актив владельца, а ушедший мастер не должен
-- уносить его с собой.

create function public.my_clients(
  p_query text default null,
  p_limit int default 100,
  p_offset int default 0
)
returns table (
  client_key text, name text, phone text, client_id uuid,
  visits int, upcoming int, no_shows int, cancelled int,
  total_spent numeric, first_visit timestamptz, last_visit timestamptz,
  top_master text, top_service text,
  note text, is_vip boolean
)
language plpgsql
security definer
stable
set search_path = public
as $$
declare
  v_biz uuid;
  v_q text := nullif(btrim(coalesce(p_query, '')), '');
begin
  select b.id into v_biz from public.businesses b where b.owner_id = auth.uid();
  if v_biz is null then
    raise exception 'Только для владельца салона' using errcode = '42501';
  end if;
  p_limit := least(greatest(coalesce(p_limit, 100), 1), 500);
  p_offset := greatest(coalesce(p_offset, 0), 0);

  return query
  with bk as (select * from public._client_bookings(v_biz) where ckey is not null),
  agg as (
    select x.ckey,
           -- Последнее известное имя: клиент мог записаться как «Фарид»,
           -- а в прошлый раз как «Farid».
           (array_agg(x.cname order by x.bstarts desc) filter (where x.cname is not null))[1] as nm,
           (array_agg(x.cphone order by x.bstarts desc) filter (where x.cphone is not null))[1] as ph,
           (array_agg(x.cid order by x.bstarts desc) filter (where x.cid is not null))[1] as uid,
           count(*) filter (where x.bstatus = 'completed')::int as n_visits,
           count(*) filter (where x.bstatus = 'confirmed' and x.bstarts > now())::int as n_upcoming,
           count(*) filter (where x.bstatus = 'no_show')::int as n_noshow,
           count(*) filter (where x.bstatus = 'cancelled')::int as n_cancel,
           coalesce(sum(x.bprice) filter (where x.bstatus = 'completed'), 0)::numeric(12,2) as spent,
           min(x.bstarts) filter (where x.bstatus = 'completed') as f_visit,
           max(x.bstarts) filter (where x.bstatus = 'completed') as l_visit,
           max(x.bstarts) as recent,
           mode() within group (order by x.mname) as fav_master,
           mode() within group (order by x.sname) as fav_service
    from bk x group by x.ckey
  )
  select a.ckey,
         coalesce(bc.display_name, a.nm),
         a.ph, a.uid,
         a.n_visits, a.n_upcoming, a.n_noshow, a.n_cancel, a.spent,
         a.f_visit, a.l_visit, a.fav_master, a.fav_service,
         bc.note, coalesce(bc.is_vip, false)
  from agg a
  left join public.business_clients bc
    on bc.business_id = v_biz and bc.client_key = a.ckey
  where v_q is null
     or coalesce(bc.display_name, a.nm) ilike '%' || v_q || '%'
     or a.ph like '%' || regexp_replace(v_q, '\D', '', 'g') || '%'
  -- Сначала постоянные, потом по свежести последней записи.
  order by coalesce(bc.is_vip, false) desc, a.recent desc nulls last
  limit p_limit offset p_offset;
end;
$$;
revoke execute on function public.my_clients(text, int, int) from public, anon;
grant execute on function public.my_clients(text, int, int) to authenticated;

-- ─── 6. История одного клиента ───────────────────────────────────────────

create function public.my_client_history(p_client_key text, p_limit int default 50)
returns table (
  booking_id uuid, starts_at timestamptz, status text,
  service_name text, master_name text, price numeric
)
language plpgsql
security definer
stable
set search_path = public
as $$
declare v_biz uuid;
begin
  select b.id into v_biz from public.businesses b where b.owner_id = auth.uid();
  if v_biz is null then
    raise exception 'Только для владельца салона' using errcode = '42501';
  end if;
  p_limit := least(greatest(coalesce(p_limit, 50), 1), 200);

  return query
  select x.bid, x.bstarts, x.bstatus, x.sname, x.mname, x.bprice
  from public._client_bookings(v_biz) x
  where x.ckey = p_client_key
  order by x.bstarts desc
  limit p_limit;
end;
$$;
revoke execute on function public.my_client_history(text, int) from public, anon;
grant execute on function public.my_client_history(text, int) to authenticated;

-- ─── 7. Заметка и отметка «постоянный» ───────────────────────────────────

create function public.my_client_save(
  p_client_key text,
  p_note text default null,
  p_is_vip boolean default null,
  p_display_name text default null
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_biz uuid;
  v_exists boolean;
begin
  select b.id into v_biz from public.businesses b where b.owner_id = auth.uid();
  if v_biz is null then
    raise exception 'Только для владельца салона' using errcode = '42501';
  end if;
  if p_client_key is null or length(btrim(p_client_key)) = 0 then
    raise exception 'Не указан клиент' using errcode = '22023';
  end if;
  -- Заметку можно оставить только о том, кто действительно записывался:
  -- иначе функция превратилась бы в хранилище произвольных данных.
  select exists (select 1 from public._client_bookings(v_biz) x where x.ckey = p_client_key)
    into v_exists;
  if not v_exists then
    raise exception 'У этого клиента нет записей в вашем салоне' using errcode = 'P0002';
  end if;

  insert into public.business_clients as bc
    (business_id, client_key, note, display_name, is_vip)
  values (v_biz, p_client_key, nullif(btrim(coalesce(p_note, '')), ''),
          nullif(btrim(coalesce(p_display_name, '')), ''), coalesce(p_is_vip, false))
  on conflict (business_id, client_key) do update
  set note = case when p_note is null then bc.note
                  else nullif(btrim(p_note), '') end,
      display_name = case when p_display_name is null then bc.display_name
                          else nullif(btrim(p_display_name), '') end,
      is_vip = coalesce(p_is_vip, bc.is_vip),
      updated_at = now();
end;
$$;
revoke execute on function public.my_client_save(text, text, boolean, text) from public, anon;
grant execute on function public.my_client_save(text, text, boolean, text) to authenticated;

-- ─── 8. Сводка по базе для главного экрана бизнеса ───────────────────────

create function public.my_clients_summary()
returns table (total int, regulars int, new_this_month int, lapsed int, with_no_shows int)
language plpgsql
security definer
stable
set search_path = public
as $$
declare
  v_biz uuid;
  v_month_start timestamptz;
begin
  select b.id into v_biz from public.businesses b where b.owner_id = auth.uid();
  if v_biz is null then
    raise exception 'Только для владельца салона' using errcode = '42501';
  end if;
  v_month_start := date_trunc('month', (now() at time zone 'Asia/Baku'))::timestamptz;

  return query
  with bk as (select * from public._client_bookings(v_biz) where ckey is not null),
  agg as (
    select x.ckey,
           count(*) filter (where x.bstatus = 'completed')::int as n_visits,
           count(*) filter (where x.bstatus = 'no_show')::int as n_noshow,
           min(x.bstarts) as f_any,
           max(x.bstarts) filter (where x.bstatus = 'completed') as l_visit
    from bk x group by x.ckey
  )
  select count(*)::int,
         -- постоянный = три и больше состоявшихся визита
         count(*) filter (where a.n_visits >= 3)::int,
         count(*) filter (where a.f_any >= v_month_start)::int,
         -- «отвалился» = был, но не приходил больше 90 дней
         count(*) filter (where a.n_visits > 0 and a.l_visit < now() - interval '90 days')::int,
         count(*) filter (where a.n_noshow > 0)::int
  from agg a;
end;
$$;
revoke execute on function public.my_clients_summary() from public, anon;
grant execute on function public.my_clients_summary() to authenticated;
