-- Каталог одним запросом. Раньше приложение брало businesses с вложенными
-- services(price, active) ради «от N ₼»: PostgREST строил JSON всех услуг
-- каждого салона, а RLS проверялся по каждой строке (у services, кроме
-- services_public_read, есть services_owner_write FOR ALL — is_business_owner
-- на каждую услугу). Под нагрузкой это в ~3.5 раза дороже каталога без услуг
-- (100 одновременных клиентов: 807 мс против 230 мс, scripts/load-test.js).
--
-- catalog_businesses отдаёт только публичные салоны — те же условия, что
-- businesses_public_read_active (0024) для гостя и onlyPublic() в приложении:
-- активный, опубликованный, подписка не истекла. SECURITY DEFINER нужен,
-- чтобы не платить за RLS построчно; поэтому фильтр здесь явный, а колонки —
-- только те, что и так видит любой гость.
--
-- p_query ищет по названию салона или активной услуги (как searchBusinesses).

create or replace function public.catalog_businesses(
  p_category_id text default null,
  p_query text default null
)
returns table (
  id uuid,
  name text,
  city text,
  district text,
  category_id text,
  logo_url text,
  address text,
  lat double precision,
  lng double precision,
  min_price numeric
)
language sql
stable
security definer
set search_path = public
as $$
  with q as (select nullif(trim(p_query), '') as text)
  select b.id, b.name, b.city, b.district, b.category_id, b.logo_url, b.address, b.lat, b.lng,
         (select min(s.price) from public.services s where s.business_id = b.id and s.active) as min_price
  from public.businesses b, q
  where b.status = 'active'
    and b.published_at is not null
    and (b.paid_until is null or b.paid_until >= (now() at time zone 'Asia/Baku')::date)
    and (p_category_id is null or b.category_id = p_category_id)
    and (
      q.text is null
      or b.name ilike '%' || q.text || '%'
      or exists (select 1 from public.services s where s.business_id = b.id and s.active and s.name ilike '%' || q.text || '%')
    )
  order by b.name;
$$;

revoke all on function public.catalog_businesses(text, text) from public;
grant execute on function public.catalog_businesses(text, text) to anon, authenticated;
