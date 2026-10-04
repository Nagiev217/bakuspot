-- Верная ошибка, когда время заняли раньше. assert_slot_bookable (0029)
-- вычитала занятые записи из рабочих часов и на любое несовпадение отвечала
-- «Этот мастер не работает в выбранное время» (22023). Нагрузочный тест
-- (scripts/load-test.js) показал: когда двое одновременно берут одно время,
-- проигравший в большинстве случаев получал именно этот текст, а не «слот
-- занят». Приложение ловит 23P01 (booking/[idx], reschedule, manual-booking):
-- показывает «время уже заняли», перезагружает слоты и возвращает к выбору
-- времени — с 22023 этот путь не срабатывал.
--
-- Теперь две проверки: вне рабочих часов → прежняя ошибка 22023; в рабочих
-- часах, но пересекается с чужой записью → 23P01 «Этот слот уже занят»,
-- тем же текстом и кодом, что и EXCLUDE-constraint при вставке.
-- Остальное тело — без изменений из 0029.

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
  v_end_min := extract(hour from (p_ends_at at time zone 'Asia/Baku'))::int * 60
    + extract(minute from (p_ends_at at time zone 'Asia/Baku'))::int;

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

  select coalesce(
    range_agg(int4range(
      (extract(hour from (starts_at at time zone 'Asia/Baku'))::int * 60
        + extract(minute from (starts_at at time zone 'Asia/Baku'))::int),
      (extract(hour from (ends_at at time zone 'Asia/Baku'))::int * 60
        + extract(minute from (ends_at at time zone 'Asia/Baku'))::int) + v_buffer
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
