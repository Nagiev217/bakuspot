-- App Store: два требования Review Guidelines.
--
-- 1. 5.1.1(v) — аккаунт удаляется из приложения, в том числе владельцем
--    салона. Раньше delete_my_account отказывал владельцу («сначала отвяжите
--    бизнес»), а сделать это из приложения было нельзя. Теперь удаление
--    закрывает салон: статус 'closed', снят с публикации, будущие записи
--    отменены (клиенты получают обычный push «запись отменена» —
--    cancel_reason = 'business', 0035), мастера-сотрудники отвязаны.
--    Строка салона остаётся: на неё ссылается история визитов клиентов
--    (bookings.business_id без cascade), поэтому owner_id становится null.
--
-- 2. 1.2 — пользовательский контент (отзывы) должен иметь жалобу,
--    модерацию и блокировку автора. Жалоба — report_review (любой вошедший,
--    кроме автора). Админ: список жалоб, скрыть/вернуть отзыв, отклонить
--    жалобы, запретить автору писать отзывы. Скрытый отзыв не виден публично
--    и не входит в рейтинг; автор видит его у себя.

-- ─── 1. Удаление аккаунта владельца ─────────────────────────────────────

alter table public.businesses drop constraint businesses_status_check;
alter table public.businesses add constraint businesses_status_check check (status in ('active', 'blocked', 'closed'));
alter table public.businesses alter column owner_id drop not null;

create or replace function public.delete_my_account()
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_role public.user_role;
  v_business_id uuid;
  v_prev text := coalesce(current_setting('bookspot.bypass_role_guard', true), '');
begin
  if v_uid is null then
    raise exception 'Требуется авторизация' using errcode = '28000';
  end if;

  select role, business_id into v_role, v_business_id from public.profiles where id = v_uid;

  if v_role = 'business_owner' and v_business_id is not null then
    perform set_config('bookspot.bypass_role_guard', 'on', true);

    -- Будущие записи отменяет салон: клиенты получат push (0035).
    update public.bookings
    set status = 'cancelled', cancel_reason = 'business', expires_at = null
    where business_id = v_business_id
      and status in ('pending', 'proposed', 'confirmed')
      and starts_at > now();

    update public.businesses
    set status = 'closed', published_at = null, owner_id = null
    where id = v_business_id;

    -- Сотрудники салона становятся обычными клиентами.
    update public.profiles
    set business_id = null, role = 'client'
    where business_id = v_business_id and id <> v_uid;
    update public.masters set user_id = null where business_id = v_business_id;

    perform set_config('bookspot.bypass_role_guard', v_prev, true);
  end if;

  update public.bookings
  set client_id = null,
      client_name = 'Удалённый пользователь',
      client_phone = null
  where client_id = v_uid;

  update public.reviews
  set client_id = null,
      client_name = 'Удалённый пользователь'
  where client_id = v_uid;

  update public.masters
  set user_id = null
  where user_id = v_uid;

  -- favorites, business_members и review_reports уходят каскадом вместе с
  -- profiles, а profiles — каскадом от auth.users.
  delete from auth.users where id = v_uid;
end;
$$;

-- ─── 2. Модерация отзывов ───────────────────────────────────────────────

alter table public.reviews add column hidden_at timestamptz;
alter table public.profiles add column review_banned_at timestamptz;

create table public.review_reports (
  id uuid primary key default gen_random_uuid(),
  review_id uuid not null references public.reviews(id) on delete cascade,
  reporter_id uuid not null references public.profiles(id) on delete cascade,
  reason text not null check (reason in ('spam', 'offensive', 'fake', 'other')),
  created_at timestamptz not null default now(),
  resolved_at timestamptz,
  unique (review_id, reporter_id)
);
create index review_reports_open_idx on public.review_reports (review_id) where resolved_at is null;
alter table public.review_reports enable row level security;
-- Политик нет: таблица доступна только через функции ниже.

-- Скрытые отзывы видят только автор и админ.
drop policy "reviews_public_read" on public.reviews;
create policy "reviews_public_read" on public.reviews for select using (
  hidden_at is null or client_id = auth.uid() or public.is_platform_admin()
);
grant select (hidden_at) on public.reviews to anon, authenticated;

-- hidden_at меняют только функции модерации (автор правит свой отзыв
-- напрямую под RLS и иначе мог бы снять скрытие сам).
create or replace function public.guard_review_moderation()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.hidden_at is distinct from old.hidden_at
     and coalesce(current_setting('bookspot.bypass_role_guard', true), '') <> 'on' then
    raise exception 'Эти поля отзыва нельзя менять' using errcode = '22023';
  end if;
  return new;
end;
$$;
create trigger reviews_guard_moderation
  before update on public.reviews
  for each row execute function public.guard_review_moderation();

-- Автору под запретом нельзя писать и править отзывы.
create or replace function public.guard_review_ban()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if exists (select 1 from public.profiles where id = new.client_id and review_banned_at is not null) then
    raise exception 'Вы больше не можете оставлять отзывы' using errcode = '42501';
  end if;
  return new;
end;
$$;
revoke execute on function public.guard_review_ban() from public, anon, authenticated;
create trigger reviews_guard_ban
  before insert or update of rating, comment on public.reviews
  for each row execute function public.guard_review_ban();

-- Рейтинг считается только по видимым отзывам и пересчитывается при скрытии.
create or replace function public.recompute_business_rating()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_business_id uuid := coalesce(new.business_id, old.business_id);
  v_prev text := coalesce(current_setting('bookspot.bypass_role_guard', true), '');
begin
  perform set_config('bookspot.bypass_role_guard', 'on', true);
  update public.businesses b
  set rating_avg = sub.avg_rating, review_count = sub.cnt
  from (
    select avg(rating)::numeric(2,1) as avg_rating, count(*) as cnt
    from public.reviews where business_id = v_business_id and hidden_at is null
  ) sub
  where b.id = v_business_id;
  perform set_config('bookspot.bypass_role_guard', v_prev, true);
  return null;
end;
$$;
revoke execute on function public.recompute_business_rating() from public, anon, authenticated;
create trigger reviews_recompute_rating_on_hide
  after update of hidden_at on public.reviews
  for each row execute function public.recompute_business_rating();

-- Жалоба: любой вошедший, кроме автора; повторная — без ошибки.
create or replace function public.report_review(p_review_id uuid, p_reason text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_author uuid;
begin
  if v_uid is null then
    raise exception 'Требуется авторизация' using errcode = '28000';
  end if;
  if p_reason not in ('spam', 'offensive', 'fake', 'other') then
    raise exception 'Неверная причина жалобы' using errcode = '22023';
  end if;
  select client_id into v_author from public.reviews where id = p_review_id;
  if not found then
    raise exception 'Отзыв не найден' using errcode = 'P0002';
  end if;
  if v_author = v_uid then
    raise exception 'Нельзя пожаловаться на свой отзыв' using errcode = '22023';
  end if;
  insert into public.review_reports (review_id, reporter_id, reason)
  values (p_review_id, v_uid, p_reason)
  on conflict (review_id, reporter_id) do nothing;
end;
$$;
revoke execute on function public.report_review(uuid, text) from public, anon;
grant execute on function public.report_review(uuid, text) to authenticated;

-- Админ: отзывы с открытыми жалобами (и уже скрытые — чтобы можно было вернуть).
create or replace function public.admin_list_review_reports()
returns table (
  review_id uuid, business_id uuid, business_name text, client_name text,
  author_banned boolean, rating smallint, comment text, created_at timestamptz,
  hidden_at timestamptz, open_reports int, reasons text[], last_report_at timestamptz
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
  select r.id, r.business_id, b.name, r.client_name,
         coalesce(p.review_banned_at is not null, false),
         r.rating, r.comment, r.created_at, r.hidden_at,
         count(rr.id) filter (where rr.resolved_at is null)::int,
         array_agg(distinct rr.reason) filter (where rr.resolved_at is null),
         max(rr.created_at)
  from public.reviews r
  join public.businesses b on b.id = r.business_id
  left join public.profiles p on p.id = r.client_id
  join public.review_reports rr on rr.review_id = r.id
  group by r.id, b.name, p.review_banned_at
  having count(rr.id) filter (where rr.resolved_at is null) > 0 or r.hidden_at is not null
  order by count(rr.id) filter (where rr.resolved_at is null) > 0 desc, max(rr.created_at) desc;
end;
$$;
revoke execute on function public.admin_list_review_reports() from public, anon;
grant execute on function public.admin_list_review_reports() to authenticated;

-- Админ: hide — скрыть отзыв; restore — вернуть; dismiss — жалобы
-- необоснованны; ban — скрыть все отзывы автора и запретить ему новые.
-- Любое действие закрывает открытые жалобы на этот отзыв.
create or replace function public.admin_moderate_review(p_review_id uuid, p_action text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_author uuid;
  v_prev text := coalesce(current_setting('bookspot.bypass_role_guard', true), '');
begin
  if not public.is_platform_admin() then
    raise exception 'Только для администратора' using errcode = '42501';
  end if;
  if p_action not in ('hide', 'restore', 'dismiss', 'ban') then
    raise exception 'Неизвестное действие' using errcode = '22023';
  end if;
  select client_id into v_author from public.reviews where id = p_review_id;
  if not found then
    raise exception 'Отзыв не найден' using errcode = 'P0002';
  end if;

  perform set_config('bookspot.bypass_role_guard', 'on', true);
  if p_action = 'hide' then
    update public.reviews set hidden_at = now() where id = p_review_id and hidden_at is null;
  elsif p_action = 'restore' then
    update public.reviews set hidden_at = null where id = p_review_id;
  elsif p_action = 'ban' then
    if v_author is not null then
      update public.profiles set review_banned_at = now() where id = v_author;
      update public.reviews set hidden_at = now() where client_id = v_author and hidden_at is null;
    else
      update public.reviews set hidden_at = now() where id = p_review_id and hidden_at is null;
    end if;
  end if;
  update public.review_reports set resolved_at = now() where review_id = p_review_id and resolved_at is null;
  perform set_config('bookspot.bypass_role_guard', v_prev, true);
end;
$$;
revoke execute on function public.admin_moderate_review(uuid, text) from public, anon;
grant execute on function public.admin_moderate_review(uuid, text) to authenticated;
