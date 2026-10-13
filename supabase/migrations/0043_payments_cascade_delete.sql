-- Исправление 0041: салон стало невозможно удалить.
--
-- Триггер business_payments_immutable запрещал любое удаление строки
-- платежа, в том числе каскадное — при удалении самого салона
-- (business_payments.business_id ... on delete cascade). А с 0041 у каждого
-- нового салона есть строка пробного периода, так что удаление любого
-- салона, созданного после 0041, падало с «Платежи не удаляются».
-- Проверочные скрипты глотали эту ошибку при уборке и оставляли салоны
-- в каталоге.
--
-- Правило теперь такое: платёж нельзя удалить сам по себе, но он уходит
-- вместе со своим салоном. Каскад выполняется после удаления строки
-- салона, поэтому в момент срабатывания триггера салона уже нет — по этому
-- признаку каскад и отличается от прямого delete.

create or replace function public.guard_payment_immutable()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if TG_OP = 'DELETE' then
    if not exists (select 1 from public.businesses where id = old.business_id) then
      return old;   -- каскад от удаления салона
    end if;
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
