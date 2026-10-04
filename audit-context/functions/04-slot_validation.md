# 04 — Slot validation: `assert_slot_bookable`, `get_availability`, `baku_local_to_utc`

File abbreviations used below:
- `M29` = `supabase/migrations/0029_booking_requests.sql` (last definition of `assert_slot_bookable` L52-L139 and `get_availability` L142-L241)
- `M03` = `supabase/migrations/0003_availability.sql` (only definition of `baku_local_to_utc` L12-L18)
- `M01` = `supabase/migrations/0001_init.sql` (schema + original RLS)
- `M22` = `supabase/migrations/0022_admin_staff_subscription.sql`
- `M24` = `supabase/migrations/0024_salon_onboarding.sql`
- `M30` = `supabase/migrations/0030_fix_function_grants.sql`

---

## `baku_local_to_utc` in M03 (L12-L18)

**Purpose:** Converts a Baku-local wall-clock (date + minutes since local midnight) into a `timestamptz`. Every booking-writing RPC builds `v_starts_at` with it before calling `assert_slot_bookable` (M29 L299, L393, L588; M22 L317).

**Inputs & Assumptions:**
- `p_date` (date): Trust: untrusted (passed straight through from RPC arguments by every caller; no range check on the date in any caller found).
- `p_minutes` (int): Trust: semi-trusted — every caller derives it from a `p_start` string matched against `^([01]\d|2[0-3]):([0-5]\d)$` (M29 L286, L362, L572; M22 L299), so on all four caller paths it lies in 0..1439. The function itself does not bound it (L17).
- Implicit: the Postgres tzdata entry for `Asia/Baku` (L17). The header comment asserts UTC+4 with no DST (M03 L7-L8).

**Outputs & Effects:** Returns `(p_date::timestamp + p_minutes minutes) AT TIME ZONE 'Asia/Baku'`, i.e. interprets the local wall-clock as Baku time and yields the absolute instant (L17). No state is read or written.

**Block-by-Block:**

```sql
-- L12-L18
create function public.baku_local_to_utc(p_date date, p_minutes int)
returns timestamptz language sql immutable as $$
  select (p_date::timestamp + make_interval(mins => p_minutes)) at time zone 'Asia/Baku';
$$;
```
- **What:** Pure arithmetic + time zone conversion.
- **Assumes:** `p_minutes` in 0..1439 so the result lies on `p_date` in Baku local time — established by the callers' regex, not here (nothing found in the function body).
- **Establishes:** `v_starts_at` lands exactly on the minute grid; it does not establish alignment to `businesses.slot_step_min`.
- Declared `immutable` (L15) although `AT TIME ZONE` with a named zone depends on tzdata; no `set search_path` (L12-L16), no `security definer`.
- Grants: no explicit grant/revoke found in any migration; per ORIENTATION (L28-L32) and M30 L6-L8 Supabase default privileges gave `anon`/`authenticated` EXECUTE on functions created before M30 L45. It is therefore RPC-callable by anon; it reads nothing.

**Cross-Function Dependencies:** No calls out besides built-ins. Callers: `create_booking` (M29 L299), `reschedule_booking` (M29 L393), `propose_booking_time` (M29 L588), `create_manual_booking` (M22 L317).

**Open Questions:**
- Live tzdata for `Asia/Baku` — unclear; need to inspect the server's `pg_timezone_names` (the no-DST assumption at M03 L7 is a comment, not a check).

---

## `assert_slot_bookable` in M29 (L52-L139)

**Purpose:** The single schedule-level gate for every booking write: it is meant to establish that `[p_starts_at, p_ends_at)` is in the future, offered by the master for the service, inside the master's working intervals for that Baku date, and not overlapping other held bookings (+ business buffer). Without it, the only remaining time guard on `bookings` is the EXCLUDE constraint on `(master_id, during)` for statuses pending/proposed/confirmed (M29 L35-L38), which knows nothing about schedules, days off or buffers.

**Inputs & Assumptions:**
- `p_master_id` (uuid): Trust: untrusted when called directly over RPC; semi-trusted from callers (create_booking/create_manual_booking verify master belongs to `p_business_id`, M29 L294-L297, M22 L306-L309; reschedule/propose take it from the stored booking, M29 L396, L595).
- `p_service_id` (uuid): same trust profile; create_booking / create_manual_booking verify `business_id` and `active` (M29 L299-L304, M22 L311-L315); reschedule/propose pass the stored `v_booking.service_id` without re-checking `active` (M29 L396, L595).
- `p_starts_at`, `p_ends_at` (timestamptz): computed by callers as `baku_local_to_utc(...)` and `+ duration minutes` (M29 L299-L300, L393-L394, L588-L589; M22 L317-L318). Direct RPC callers supply arbitrary values; no `p_ends_at > p_starts_at` check in the function (L79-L137).
- `p_exclude_booking_id` (uuid, default null, L61): booking row to omit from the busy set.
- Implicit state read: `service_masters` (L83-L88), `masters` ⨝ `businesses` (L90-L92), `master_exceptions` (L101-L102), `master_exception_intervals` (L107-L110), `master_schedule` (L112-L115), `bookings` (L118-L131). Clock: `now()` (transaction start time, L79).
- Execution context: `language plpgsql stable set search_path = public` (L64-L66), **not** `security definer`. All reads run as `current_user` of the calling context, under that role's RLS (see "Whose RLS" below).

**Outputs & Effects:** Returns `void` (L63) or raises. Raise sites:
- `22023` past time (L79-L81)
- `P0002` master does not perform service (L83-L88)
- `22023` slot not contained in free time (L135-L137)
- Implicit `22000`-class "range lower bound must be less than or equal to range upper bound" from any `int4range(a,b)` with `a > b` at L119-L124 (busy aggregation) or L135 (requested range). No other effects; no writes, no locks.

**Block-by-Block:**

```sql
-- L79-L81
if p_starts_at <= now() then raise exception ... using errcode = '22023';
```
- **What:** Rejects starts at or before transaction start time.
- **Establishes:** `p_starts_at > now()` for all later logic. Does not bound how far in the future (nothing found).

```sql
-- L83-L88
if not exists (select 1 from public.service_masters sm
  where sm.service_id = p_service_id and sm.master_id = p_master_id) then raise ... 'P0002';
```
- **What:** Requires a link row for (service, master).
- **Assumes:** a `service_masters` link implies the service and master are in the same business — nothing found enforcing that: the table has only FKs and a PK (M01 L167-L171), and the owner write policy checks only that the caller owns the **service's** business (M22 L98-L104), not the master's.
- **Does not check:** `services.active`, `masters.active` (M01 L152, L161), `services.business_id = masters.business_id`, business status/published/paid. Business bookability is enforced for INSERTs only by trigger `bookings_require_bookable_business` (M22 L186-L198, "before insert"); UPDATE paths (reschedule, propose) are not covered by that trigger (M22 L183-L185 comment, L197).
- RLS note: `service_masters` has a `using (true)` read policy (M01 L184), so this check sees all rows for every role.

```sql
-- L90-L92
select b.buffer_min into v_buffer from public.masters m join public.businesses b on b.id = m.business_id where m.id = p_master_id;
```
- **What:** Loads the business buffer.
- **Paths:** row found → `v_buffer` = `businesses.buffer_min` (no CHECK on sign or range, M01 L107; not guarded by `prevent_business_self_escalation`, M24 L26-L29 checks only status/owner/paid_until/published_at; owner may UPDATE businesses, M22 L86-L88). Row not visible → `v_buffer` NULL. Under invoker RLS the `businesses` row is hidden from non-members when the business is blocked, unpublished or expired (M24 L218-L226), so a direct anon/client call against such a business leaves `v_buffer` NULL. `masters` is readable by all (M01 L179).
- **Depended on by:** L123 (`+ v_buffer`). With `v_buffer` NULL the upper bound becomes NULL and `int4range(lo, NULL)` is unbounded above, so each visible booking blocks the rest of that day.
- Negative `buffer_min` shrinks each busy interval at L123 and, if `end_min + buffer < start_min`, makes `int4range` raise.

```sql
-- L94-L99
v_day := (p_starts_at at time zone 'Asia/Baku')::date;
v_dow := extract(dow from v_day)::int;
v_start_min := hour(p_starts_at@Baku)*60 + minute(p_starts_at@Baku);
v_end_min   := hour(p_ends_at@Baku)*60   + minute(p_ends_at@Baku);
```
- **What:** Derives the local day, weekday (0=Sunday, matching `master_schedule.day_of_week` convention M01 L196) and minute-of-day for start and end.
- **Key structural facts:**
  - `v_end_min` is computed from `p_ends_at`'s own wall-clock, **independent of `v_day`**. `extract(hour)` of a timestamp is 0..23, so a local midnight end yields `0`, never `1440` (L98-L99). `master_schedule.end_min` / interval `end_min` may be `1440` (M01 L198, L212), so the "work until 24:00" representation exists on the schedule side but cannot be matched by a booking end.
  - Seconds and sub-minute parts are truncated (only hour and minute extracted). Direct RPC callers can pass non-minute-aligned timestamps; trusted callers always produce minute-aligned values.
  - Paths for the end relative to start:
    1. Same local day, `end > start`: `v_end_min > v_start_min` — normal path.
    2. End crosses local midnight with `v_end_min < v_start_min` (e.g. 23:30 + 60 min → 0:30): `int4range(v_start_min, v_end_min)` at L135 raises a range-bound error before containment is evaluated. Rejection happens via an error from the range constructor, not via the L136 message.
    3. End exactly at next local midnight: `v_end_min = 0` → same as path 2 unless `v_start_min = 0`.
    4. Duration an exact multiple of 1440 min (24h, 48h, …): `v_end_min = v_start_min` → `int4range(x, x)` is the **empty range**. In Postgres every multirange (including `'{}'`) contains the empty range, so L135 evaluates `true` and the function returns without error regardless of schedule, day-off, or busy set.
    5. Duration > 1440 but not a multiple, end wall-clock later than start wall-clock (e.g. 10:00 + 25h → next day 11:00): checks only `[600, 660)` on the start day; days in between and the end day are not examined.
  - `services.duration_min` is only constrained `> 0` (M01 L151); no upper bound found. Reschedule/propose reuse the stored booking's `ends_at - starts_at` (M29 L391, L587). So which of paths 1-5 is reachable is determined by the service's `duration_min` (owner-writable, M22 L90-L92) and by direct RPC callers who choose `p_ends_at` freely.
  - `p_ends_at <= p_starts_at` is not checked here; with same-day wall-clock it reduces to path 2/4. The `bookings` CHECK `ends_at > starts_at` (M01 L253) covers the eventual write.

```sql
-- L101-L116
select e.* into v_exception from public.master_exceptions e where e.master_id = p_master_id and e.date = v_day;
if v_exception.type = 'day_off' then v_work := '{}';
elsif v_exception.type = 'custom_hours' then v_work := range_agg(intervals of that exception) or '{}';
else v_work := range_agg(master_schedule for v_dow) or '{}';
end if;
```
- **What:** Builds the working-minutes multirange for `v_day`.
- **Paths:**
  - No exception row → record fields NULL → falls to `else` (weekly schedule).
  - `day_off` → empty.
  - `custom_hours` with zero interval rows → empty (coalesce, L107) — equivalent to day off.
  - `custom_hours` replaces (does not intersect with) the weekly schedule.
  - Weekly schedule: multiple rows per weekday are unioned by `range_agg` (overlaps merge).
- **Assumes:** at most one exception per (master, date) — established by `unique (master_id, date)` (M01 L206). `type` limited to the two values by CHECK (M01 L205). Interval minutes within `[0,1440]` and `end > start` — established by CHECKs (M01 L197-L198, L211-L212).
- RLS: `master_exceptions`, `master_exception_intervals`, `master_schedule` all have `using (true)` read policies (M01 L216, L223, L230); results are identical for every role.

```sql
-- L118-L131
select coalesce(range_agg(int4range(start_min(starts_at@Baku), end_min(ends_at@Baku) + v_buffer)), '{}') into v_busy
from public.bookings
where master_id = p_master_id and status in ('pending','proposed','confirmed')
  and (starts_at at time zone 'Asia/Baku')::date = v_day
  and (p_exclude_booking_id is null or id <> p_exclude_booking_id);
```
- **What:** Busy minutes for that master on `v_day`, each extended by `v_buffer` after the booking's end only (no leading buffer).
- **Paths / structural facts:**
  - Only bookings whose **start** is on `v_day` are considered (L130). A booking starting on the previous local day and running past midnight is not in `v_busy`; the EXCLUDE constraint (M29 L35-L38) still covers real `during` overlap at write time, but the buffer after such a booking is not applied anywhere.
  - If any included booking's end wall-clock is `< ` its start wall-clock (crosses midnight) or ends at exactly 00:00 with `start > buffer`, `int4range` raises inside the aggregate, so every call for that master/day raises (for all callers that can see that booking row).
  - A booking that is an exact 24h multiple starting at minute `s` contributes `[s, s+buffer)` — not the whole day.
  - Status set matches the EXCLUDE predicate (M29 L38 vs L129).
  - `p_exclude_booking_id` removes exactly one row by id; it is not checked to belong to `p_master_id`, nor to the caller. Callers pass the booking being moved (M29 L396, L595). A direct RPC caller can pass any id; the only effect is removing that row from the busy set if it was in it.
  - The requested candidate interval (L135) is not extended by `v_buffer`; a new booking may end exactly where an existing one starts.
- **RLS (decisive):** `bookings` SELECT policy is `auth.uid() = client_id OR is_business_owner(business_id) OR master_id = staff_master_id(business_id) OR is_platform_admin()` (M22 L72-L79). Because the function is invoker-rights, `v_busy` contains only rows that policy reveals to the current role — see "Whose RLS".

```sql
-- L133-L137
v_free := v_work - v_busy;
if not (int4range(v_start_min, v_end_min) <@ v_free) then raise ... '22023';
```
- **What:** Multirange difference, then containment of the half-open `[start,end)` range.
- **Establishes (on the normal path 1):** requested minutes lie wholly inside one free working interval of the start day, i.e. inside work hours, not on a day off, and not overlapping visible held bookings + trailing buffer.
- **Does not establish:** alignment to `slot_step_min` (never read in this function), any lead/lag time beyond `now()`, anything on paths 4 and 5 above.

**Whose RLS do the reads run under?**
- No `security definer` (L64-L67). Inside a SECURITY DEFINER caller, `current_user` is the caller function's owner; inside a direct PostgREST RPC it is `anon` or `authenticated`.
- Tables involved are created by migrations (owner = migration role) and no `FORCE ROW LEVEL SECURITY` exists anywhere in `supabase/migrations` (grep returned nothing). Table owners bypass non-forced RLS. So when reached from `create_booking` (M29 L312), `reschedule_booking` (L396), `propose_booking_time` (L595) and `create_manual_booking` (M22 L320) — all `security definer` (M29 L257, L345, L558; M22 L275) — every read sees all rows, provided those functions are owned by the table owner (open question below).
- When called directly over RPC:
  - `anon`: `auth.uid()` is NULL; `bookings` policy (M22 L74-L79) yields no rows → `v_busy = '{}'`. `businesses` row visible only if active/published/paid (M24 L219-L226), else `v_buffer` NULL.
  - `authenticated` client: sees only own bookings (M22 L75) → `v_busy` = own held bookings only.
  - owner/staff: sees business / own-master bookings (M22 L76-L77).
  - admin: all (M22 L78).
  The function then acts as a predicate (`void` vs error) over the caller-visible data. EXECUTE: granted to `authenticated` (M29-era grant from M0016 L104-L105); M30 did not revoke from `anon` (M30 L18-L39 list) and per M30 L6-L8 default privileges granted `anon` directly, so anon EXECUTE is present (consistent with ORIENTATION L32, L39).

**Cross-Function Dependencies:**
- Callees: only built-ins (`now`, `extract`, `int4range`, `range_agg`, multirange `-`, `<@`). No user-defined function calls; RLS helper functions `is_business_owner`, `staff_master_id`, `is_platform_admin`, `is_business_member` (M22 L74-L79, M24 L219-L226) are invoked implicitly through RLS on invoker paths only.
- Callers and what they assume it enforces:
  - `create_booking` (M29 L312): relies on it for schedule/day-off/overlap/buffer/master-offers-service; itself checks master∈business and service∈business ∧ active (L294-L304). Business bookability via insert trigger (M22 L196-L198).
  - `create_manual_booking` (M22 L320): same as above (L306-L315).
  - `reschedule_booking` (M29 L396): passes stored master/service, duration from stored row, excludes itself. Does not re-check service/master active or business bookability; UPDATE does not fire the bookable trigger.
  - `propose_booking_time` (M29 L595): same shape as reschedule; row locked `for update` (L576).
- Shared state: `bookings` (written by those callers, `expire_booking_requests`, cancel/accept/decline/respond RPCs), `master_schedule` / `master_exceptions` / `master_exception_intervals` / `service_masters` / `businesses.buffer_min` (owner-writable under M22 L86-L130).
- Invariant couplings:
  - The EXCLUDE constraint (M29 L35-L38) is the only concurrency-safe overlap guard. `assert_slot_bookable` is a snapshot read with no lock; two concurrent transactions can both pass it. Buffer and working-hours compliance are enforced only by this snapshot check, not by any constraint.
  - Schedule edits after a booking exists are not re-validated against existing bookings (no trigger found on schedule tables).

**Open Questions:**
- Owner of `create_booking`, `reschedule_booking`, `propose_booking_time`, `create_manual_booking` and of the `bookings` / `businesses` tables on the live DB, and whether that role has BYPASSRLS — unclear; need `\df+` / `pg_class.relowner` on live DB. The "definer callers see all rows" statement depends on it.
- Whether an empty `int4range` being contained in any multirange holds on the deployed Postgres version (header M03 L4 says Postgres 17; ORIENTATION says 15 — multiranges require 14+) — need to run `select 'empty'::int4range <@ '{}'::int4multirange` on live DB.
- Whether any existing `services.duration_min` ≥ 1440 or any booking crossing local midnight exists in data — need live data query.

---

## `get_availability` in M29 (L142-L241)

**Purpose:** Produces the bookable start times ("HH:MM", Baku local) for a (master, service) over `p_days` consecutive dates starting `p_from`. Consumed by the client booking grid (`apps/mobile/src/utils/supabase/booking.js` L8-L21). Its algorithm mirrors `assert_slot_bookable` so the grid offers what `create_booking` will accept.

**Inputs & Assumptions:**
- `p_master_id`, `p_service_id` (uuid): Trust: untrusted (anon-callable: `grant execute … to anon`, `supabase/migrations/0014_guest_catalog.sql` L14; authenticated M03 L121).
- `p_from` (date): untrusted; no lower/upper bound (L145, no check in L165-L193). Past dates are accepted.
- `p_days` (int, default 7): bounded `1..31` (L166-L168). NULL `p_days` makes both comparisons NULL → no raise; `generate_series` with a NULL bound yields zero rows (L194) → empty result. Same for NULL `p_from`.
- Execution context: `language plpgsql stable` (L149-L150); **no `security definer` and no `set search_path`** (L142-L151). Reads run under the caller's RLS with the caller's search_path (all table references are `public.`-qualified; built-ins resolve via pg_catalog).

**Outputs & Effects:** Set of `(slot_date date, slot_time text)` rows (L148, L233-L235). No writes.

**Block-by-Block:**

```sql
-- L166-L168
if p_days < 1 or p_days > 31 then raise ... '22023';
```
- **Establishes:** at most 31 day iterations of the L194 loop.

```sql
-- L170-L178
select m.business_id, b.slot_step_min, b.buffer_min into ... from public.masters m join public.businesses b on b.id = m.business_id where m.id = p_master_id;
if v_business_id is null then raise 'Мастер не найден' 'P0002';
```
- **What:** Resolves the master's business and its slot step and buffer.
- **RLS effect:** `businesses` visible to non-members only when `status='active' AND published_at IS NOT NULL AND (paid_until IS NULL OR paid_until >= today Baku)` (M24 L219-L226). For anon and ordinary clients, a master of a hidden business resolves to NULL → "Мастер не найден". This RLS join is the only business-status gate in the function; nothing in the body checks status explicitly (L170-L178). Members and admins pass for unpublished/blocked businesses.
- **Does not check:** `masters.active` (M01 L161).
- `slot_step_min`, `buffer_min`: `int not null` with defaults and no CHECK (M01 L106-L107), owner-writable (M22 L86-L88), not covered by the escalation trigger (M24 L26-L29).

```sql
-- L180-L185
select duration_min into v_duration from public.services where id = p_service_id and business_id = v_business_id;
```
- **Establishes:** the service belongs to the master's business (unlike `assert_slot_bookable`).
- **Does not check:** `services.active` (M01 L152). `create_booking` does (M29 L301), so inactive services can show availability but not be booked.

```sql
-- L187-L192
service_masters link check — identical to assert L83-L88.
```

```sql
-- L194-L239  per-day loop
for v_day in generate_series(p_from, p_from + (p_days-1), '1 day') loop
  v_dow := extract(dow from v_day);
  exception / custom_hours / weekly schedule → v_work     (L197-L212, identical branches to assert L101-L116)
  v_busy from bookings starting on v_day, status held, + v_buffer   (L214-L226; no p_exclude_booking_id)
  v_free := v_work - v_busy                               (L228)
  for v_range in unnest(v_free) loop
    v_s := ceil(lower(v_range)/v_slot_step)*v_slot_step;  (L231)
    while v_s + v_duration <= upper(v_range) loop emit; v_s += v_slot_step; end loop;  (L232-L237)
```
- **What:** For each day, enumerates step-aligned starts whose `[v_s, v_s+duration)` fits inside one free interval.
- **Structural facts per path:**
  - Branch logic for day_off/custom_hours/weekly is line-for-line the same as assert (L200-L212 vs L104-L116), including empty `custom_hours` → no slots. `SELECT … INTO v_exception` with no row resets the record to NULLs each iteration, so a previous day's exception does not carry over (L197-L198).
  - Slots are confined to a single free interval within `[0,1440]`, so the loop never emits a slot whose end crosses midnight: `v_s + v_duration <= upper(v_range) <= 1440` (L232, interval bounds from M01 L198/L212). A service with `duration_min > 1440` produces no slots. A slot ending exactly at 1440 is emitted, but `assert_slot_bookable` computes its end as minute 0 (L98-L99) and raises a range error — so the two functions disagree on slots ending at local midnight.
  - No `now()` filter: past dates and earlier-today times are returned (no reference to `now()` in L165-L240). `assert_slot_bookable` L79 rejects them at booking time.
  - Busy set uses the same start-day filter and trailing-buffer shape as assert (L223-L226 vs L127-L130); a booking crossing midnight in the set raises the range error and aborts the whole call for all `p_days`.
  - Candidate slot is not extended by buffer (L232), matching assert L135.
  - `v_slot_step`: if 0 → `division_by_zero` at L231; if negative → `v_s` decreases each iteration (L236) while `v_s + v_duration <= upper` stays true, so the inner loop does not terminate on its own and emits rows until the statement is cancelled (statement timeout value not set anywhere in the repo; grep for `statement_timeout` found nothing). Positive steps that do not divide 60 produce non-round times; `assert_slot_bookable` never reads `slot_step_min`, so alignment is advisory only.
  - `v_buffer` NULL is not reachable here on the success path: L176 raises when the business row is invisible, and buffer comes from the same row.
- **Cost:** per day — one indexed unique lookup on `master_exceptions (master_id,date)` (M01 L206), one aggregate over `master_schedule` or intervals, one aggregate over `bookings` filtered by `master_id`, status and a non-indexed expression on `starts_at` (indexes on bookings: `(client_id, starts_at)`, `(business_id, starts_at)`, `(status, starts_at)` M01 L269-L271, `(expires_at)` partial M29 L40, and the GiST exclusion index on `(master_id, during)` partial on the same status set M29 L36-L38). Max 31 iterations. Output rows ≤ Σ over days of (free minutes / step); with step 1 and a full-day schedule ≈ 1440 × 31 = 44,640 rows. Rows accumulate in the RETURN NEXT tuplestore.

**Whose RLS / what does anon learn:**
- `bookings` SELECT under M22 L72-L79: anon sees zero rows → `v_busy = '{}'` for every day → anon's result is pure working hours minus nothing (bookings of other clients are not subtracted and therefore not exposed). Busy intervals of other people are neither exposed nor applied.
- Authenticated client: only own held bookings subtracted. Owner/staff: business/own-master bookings. Admin: all.
- Consequently the slot list differs by caller identity for the same inputs; for anon and clients it does not reflect other clients' held bookings, and the actual overlap rejection happens later in `assert_slot_bookable` (under definer visibility) and the EXCLUDE constraint. The M0014 rationale comment (`0014_guest_catalog.sql` L8-L10) states the function "reads only schedule/busy slots, does not use auth.uid()" — it does not mention that RLS on `bookings` depends on `auth.uid()` (M22 L75).
- Schedule / exception tables are world-readable regardless (`using (true)`, M01 L216, L223, L230); `get_availability` reveals nothing about them that direct table reads do not.

**Cross-Function Dependencies:**
- Callees: built-ins only (`generate_series`, `range_agg`, `unnest`, `ceil`, `make_time`, `to_char`). Implicit RLS helper calls as in assert.
- Callers: PostgREST RPC from the mobile client (`apps/mobile/src/utils/supabase/booking.js` L9-L14; `DateTimeGrid.jsx` header L1). No SQL callers found.
- Shared state: same tables as `assert_slot_bookable`; `businesses.slot_step_min` is read only here.
- Invariant couplings: the client assumes "a slot returned here will be accepted by `create_booking`". This holds only when (a) caller visibility of bookings equals definer visibility (true for owner/admin, not for anon/client), (b) the slot is in the future, (c) the slot does not end at local midnight, (d) the service is active — the last three are checked only by assert/create_booking.

**Open Questions:**
- Effective `statement_timeout` for `anon`/`authenticated` roles on the live project — unclear; need `select rolname, rolconfig from pg_roles`.
- Whether the planner uses the partial GiST index `bookings_master_id_during_excl` for the `master_id = … and status in (...)` predicate at L224-L225 — need `EXPLAIN` on live DB.
- Whether `p_from` far in the past/future is used by any client path other than the booking grid — only `booking.js` found.
