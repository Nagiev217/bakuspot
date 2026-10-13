-- Находка scripts/verify-clients.js по миграции 0045.
--
-- Поиск по базе клиентов возвращал ВСЮ базу на любой запрос, в котором нет
-- цифр. Условие по телефону выглядело так:
--
--   a.ph like '%' || regexp_replace(v_q, '\D', '', 'g') || '%'
--
-- и на запросе «Орхан» regexp_replace вырезал все нецифры, оставляя пустую
-- строку, то есть like '%%' — совпадение с каждой строкой. Владелец,
-- искавший клиента по имени, которого нет, видел вместо пустого списка
-- всех своих клиентов.
--
-- Лечится тем, что условие по телефону применяется только когда в запросе
-- действительно есть цифры.

create or replace function public.my_clients(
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
  -- null, если в запросе нет ни одной цифры: тогда по телефону не ищем.
  v_digits text := nullif(regexp_replace(coalesce(p_query, ''), '\D', '', 'g'), '');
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
     or (v_digits is not null and a.ph like '%' || v_digits || '%')
  order by coalesce(bc.is_vip, false) desc, a.recent desc nulls last
  limit p_limit offset p_offset;
end;
$$;
revoke execute on function public.my_clients(text, int, int) from public, anon;
grant execute on function public.my_clients(text, int, int) to authenticated;
