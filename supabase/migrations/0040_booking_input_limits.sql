-- Три находки состязательных проверок (scripts/verify-abuse.js).
--
-- 1. Услуга длиннее рабочего дня роняла запись внутренней ошибкой Postgres
--    «range lower bound must be less than or equal to range upper bound»:
--    конец записи считался как «часы×60 + минуты» от ends_at, и если услуга
--    переваливала за полночь, конец получался МЕНЬШЕ начала. Теперь конец =
--    начало + длительность, и такая запись спокойно не проходит обычную
--    проверку рабочих часов с понятным текстом. Плюс верхняя граница
--    длительности услуги (600 мин = 10 ч): UI проверял только «> 0».
-- 2. Отрицательная цена услуги проходила через API и доходила до клиента —
--    и в запись, и в каталог («от -100 ₼»). UI её не давал ввести, в базе
--    проверки не было.
-- 3. Записаться можно было на любую дату — проверено на 4 января 9999 года.
--    В приложении выбор ограничен 14 днями, но API принимал что угодно:
--    так можно занять слоты далеко вперёд и засорить календарь салона.
--    Горизонт в 1 год проверяется в assert_slot_bookable — через неё
--    проходят все четыре пути записи (клиент, ручная запись владельца,
--    перенос, предложение другого времени).

-- ─── 1 и 2. Границы услуги ───────────────────────────────────────────────
-- В боевой базе нарушителей нет (проверено перед миграцией): максимальная
-- длительность 180 мин, отрицательных цен нет.

alter table public.services add constraint services_price_non_negative check (price >= 0);
alter table public.services add constraint services_duration_max check (duration_min <= 600);

-- ─── 3. Горизонт записи + конец записи без перехода через полночь ────────
-- Тело из 0038, изменены только отмеченные места.

create or replace function public.assert_slot_bookable(
  p_master_id uuid,
  p_service_id uuid,
  p_starts_at timestamptz,
  p_ends_at timestamptz,
  -- reschedule_booking переносит уже существующую подтверждённую бронь —
  -- без исключения её собственная (ещё не обновлённая на момент проверки)
  -- строка попала бы в подсчёт занятости сама на себя и могла ложно
  -- отклонить перенос на соседнее время в тот же день у того же мастера.
  p_exclude_booking_id uuid default null
)
returns void
language plpgsql
stable
set search_path = public
as $$
declare
  v_buffer int;
  v_day date;
  v_dow int;
  v_start_min int;
  v_end_min int;
  v_work int4multirange;
  v_busy int4multirange;
  v_free int4multirange;
  v_exception record;
begin
  if p_starts_at <= now() then
    raise exception 'Нельзя записаться на прошедшее время' using errcode = '22023';
  end if;

  -- Горизонт записи. Без него API принимал любую дату (найдено тестом:
  -- запись на 9999 год). Клиентский выбор дат и так ограничен двумя неделями.
  if p_starts_at > now() + interval '1 year' then
    raise exception 'Записаться можно не более чем на год вперёд' using errcode = '22023';
  end if;

  if not exists (
    select 1 from public.service_masters sm
    where sm.service_id = p_service_id and sm.master_id = p_master_id
  ) then
    raise exception 'Этот мастер не выполняет выбранную услугу' using errcode = 'P0002';
  end if;

  select b.buffer_min into v_buffer
  from public.masters m join public.businesses b on b.id = m.business_id
  where m.id = p_master_id;

  v_day := (p_starts_at at time zone 'Asia/Baku')::date;
  v_dow := extract(dow from v_day)::int;
  v_start_min := extract(hour from (p_starts_at at time zone 'Asia/Baku'))::int * 60
    + extract(minute from (p_starts_at at time zone 'Asia/Baku'))::int;
  -- Конец = начало + длительность. Раньше считался по часам ends_at и при
  -- переходе через полночь оказывался меньше начала → int4range падал.
  v_end_min := v_start_min + (extract(epoch from (p_ends_at - p_starts_at)) / 60)::int;

  select e.* into v_exception from public.master_exceptions e
  where e.master_id = p_master_id and e.date = v_day;

  if v_exception.type = 'day_off' then
    v_work := '{}'::int4multirange;
  elsif v_exception.type = 'custom_hours' then
    select coalesce(range_agg(int4range(start_min, end_min)), '{}'::int4multirange)
      into v_work
    from public.master_exception_intervals
    where exception_id = v_exception.id;
  else
    select coalesce(range_agg(int4range(start_min, end_min)), '{}'::int4multirange)
      into v_work
    from public.master_schedule
    where master_id = p_master_id and day_of_week = v_dow;
  end if;

  if not (int4range(v_start_min, v_end_min) <@ v_work) then
    raise exception 'Этот мастер не работает в выбранное время' using errcode = '22023';
  end if;

  -- Занятость соседних записей — так же от начала плюс длительность.
  select coalesce(
    range_agg(int4range(
      (extract(hour from (starts_at at time zone 'Asia/Baku'))::int * 60
        + extract(minute from (starts_at at time zone 'Asia/Baku'))::int),
      (extract(hour from (starts_at at time zone 'Asia/Baku'))::int * 60
        + extract(minute from (starts_at at time zone 'Asia/Baku'))::int)
        + (extract(epoch from (ends_at - starts_at)) / 60)::int + v_buffer
    )),
    '{}'::int4multirange
  ) into v_busy
  from public.bookings
  where master_id = p_master_id
    and status in ('pending', 'proposed', 'confirmed')
    and (starts_at at time zone 'Asia/Baku')::date = v_day
    and (p_exclude_booking_id is null or id <> p_exclude_booking_id);

  v_free := v_work - v_busy;

  if not (int4range(v_start_min, v_end_min) <@ v_free) then
    raise exception 'Этот слот уже занят — обновите доступное время' using errcode = '23P01';
  end if;
end;
$$;
