## `public.create_booking` in supabase/migrations/0029_booking_requests.sql (L248-L336)

Abbreviations used for citations:
- `0029` = supabase/migrations/0029_booking_requests.sql (target; also last def of `assert_slot_bookable`, `enqueue_booking_notifications`, the EXCLUDE constraint)
- `0001` = supabase/migrations/0001_init.sql (table definitions, RLS, profile guard)
- `0003` = supabase/migrations/0003_availability.sql (`baku_local_to_utc`, original grants)
- `0017` = supabase/migrations/0017_rls_hardening.sql (latest `prevent_profile_privilege_escalation`)
- `0022` = supabase/migrations/0022_admin_staff_subscription.sql (`require_bookable_business` + trigger)
- `0024` = supabase/migrations/0024_salon_onboarding.sql (last def of `business_is_bookable`)
- `0030` = supabase/migrations/0030_fix_function_grants.sql (grant cleanup)

**Purpose:** The single untrusted-client path that creates a client-originated row in `public.bookings`. Direct
INSERT on `bookings` is denied by RLS (`0001` L280 `with check (false)`), so this SECURITY DEFINER function
(`0029` L257) is the authority that turns `(business, master, service, local date, "HH:MM")` into a stored
`pending` booking with server-derived `starts_at`/`ends_at`/`price`/`service_name`/`client_name`/`client_phone`
and a 2-hour response deadline (`0029` L326). It also implements a per-business "3 active bookings" limit
(`0029` L314-L318) and a replay/idempotency short-circuit (`0029` L302-L310). Without it there is no way for a
client to book; with it, every stored field except the five parameters is derived server-side.

---

**Inputs & Assumptions:**

- `p_business_id` (uuid): target business. Trust: untrusted. Bound to master (`0029` L286) and service (`0029` L292).
- `p_master_id` (uuid): target master. Trust: untrusted. Must exist and have `business_id = p_business_id` (`0029` L285-L288).
- `p_service_id` (uuid): target service. Trust: untrusted. Must exist, belong to `p_business_id`, and be `active` (`0029` L290-L295). Must be linked to master via `service_masters` (checked in callee, `0029` L83-L88).
- `p_date` (date): local Baku calendar date. Trust: untrusted. No explicit bounds in this function; the only lower bound is the callee's `p_starts_at <= now()` check (`0029` L79). No upper bound found.
- `p_start` (text): local "HH:MM". Trust: untrusted. Regex `^([01]\d|2[0-3]):([0-5]\d)$` (`0029` L278) restricts to 00:00-23:59; `24:00` is rejected by `2[0-3]`.
- Implicit — caller identity: `auth.uid()` (`0029` L261), an external black box (Supabase Auth; reads the JWT `sub` claim). Null for anon-key requests without a user JWT and for service_role requests.
- Implicit — clock: `now()` used at `0029` L315, L326 and in callee `0029` L79. `now()` is the transaction start time, constant for the call.
- Implicit — state read: `masters`, `services`, `profiles`, `bookings`, and (via callees) `service_masters`, `businesses`, `master_exceptions`, `master_exception_intervals`, `master_schedule`.
- Implicit — privileges: SECURITY DEFINER (`0029` L257) runs as the function owner, so the reads at L285, L290, L297, L302, L314 and the INSERT at L321 are not filtered by RLS (owner is assumed to be `postgres`/a BYPASSRLS role; see Open Questions). `set search_path = public` (`0029` L258); every table reference in this function body is schema-qualified (`public.masters`, `public.services`, `public.profiles`, `public.bookings`).
- Grants: `revoke all ... from public; grant execute ... to authenticated` (`0003` L207-L208). `create or replace` in `0029` L248 keeps existing ACLs. `0030` L29-L39 revokes anon EXECUTE from a list of functions; `create_booking` is not in that list. `0030` L6-L8 states that Supabase default privileges grant EXECUTE to `anon` directly at function creation. Therefore anon EXECUTE on `create_booking` is retained from creation in `0003` (consistent with ORIENTATION L32: "most also by anon"). The function's own gate against anon is `v_uid is null` (`0029` L275-L277).
- Preconditions and what establishes each:
  - Caller is a logged-in user — established by `0029` L275-L277 (rejects null uid). No role check: any `profiles.role` (client, staff, business_owner, admin) passes. Nothing found restricting booking to `role='client'`.
  - Caller has a `profiles` row — not checked in the function (L297 SELECT INTO yields nulls on miss). Established only indirectly by the FK `bookings.client_id references profiles(id)` (`0001` L244), which makes the INSERT at L321 fail with a FK violation if the row is absent.
  - Business is active/published/paid — not checked in the function; established by BEFORE INSERT trigger `bookings_require_bookable_business` (`0022` L196-L198) via `business_is_bookable` (`0024` L228-L237).
  - Master is active — nothing found. `masters.active` exists (`0001` L161) but is not read by `create_booking` (L285) nor by `assert_slot_bookable` (`0029` L52-L139) nor by `require_bookable_business`.
  - Master and service share the business — established by L286 + L292 (both compared to `p_business_id`).
  - Master performs service — established by callee `0029` L83-L88.
  - Slot inside working hours and not busy — established by callee `assert_slot_bookable` (`0029` L94-L137) against a snapshot; hard non-overlap with other active bookings additionally by the EXCLUDE constraint (`0029` L36-L38).
  - Start time aligned to `businesses.slot_step_min` — nothing found. `get_availability` aligns to step (`0029` L231) but neither `create_booking` nor `assert_slot_bookable` reads `slot_step_min`.
  - Phone verified — nothing found; `profiles.phone_verified` (`0001` L19) is not read.

**Outputs & Effects:**

- Returns one row `(id, starts_at, ends_at, price, service_name)` (`0029` L255) — either the existing matching booking (L306-L309) or the new one (L332-L334).
- State write: one INSERT into `public.bookings` (`0029` L321-L327) with `client_id = auth.uid()`, `client_name/phone` copied from `profiles`, `business_id = p_business_id`, `master_id`, `service_id`, `service_name/price` copied from `services`, `starts_at/ends_at` computed, `status = 'pending'`, `created_by = 'client'`, `expires_at = least(now() + 2h, starts_at)`. Columns not set: `requested_starts_at`, `cancel_reason`, `reminder_sent_at` (null), `id`/`created_at` (defaults), `during` (generated, `0001` L254).
- Trigger side-effects on that INSERT:
  - BEFORE INSERT `require_bookable_business` (`0022` L186-L198) can abort with P0001.
  - AFTER INSERT `enqueue_booking_notifications` (`0018` L111-L113 trigger; body `0029` L689-L816) inserts `new_booking_business` rows into `notification_outbox` for business owner and the master's linked user (`0029` L788-L801). For `status='pending'` no client notification and no reminder are enqueued (`0029` L706-L708, L783, L805).
- External interactions: none directly; outbox rows are later sent by the `push-dispatch` Edge Function (ORIENTATION L15, L48).
- Postconditions on the success path that inserts:
  - Row exists with `status='pending'`, `starts_at > now()` (from callee `0029` L79), `expires_at <= starts_at` (L326), `ends_at = starts_at + duration_min` with `duration_min > 0` (`0001` L151), `business_id` = master's business = service's business at read time (L286, L292).
  - No other `pending|proposed|confirmed` booking of the same master overlaps `[starts_at, ends_at)` (EXCLUDE, `0029` L36-L38) — this holds at commit regardless of concurrency.
- Error exits (all abort the transaction; no partial write): 28000 (L276), 22023 format (L279), P0002 master (L287), P0002 service (L294), callee errors (`0029` L80, L87, L136, plus implicit range/timestamp errors, see below), P0001 limit (L317), 23P01 slot taken (L329, re-raised from `exclusion_violation`), P0001 from BEFORE trigger (`0022` L190), 23503 FK if profile missing (`0001` L244), any error from the AFTER trigger's outbox INSERT.

---

**Block-by-Block:**

```sql
-- 0029 L261, L275-L277
v_uid uuid := auth.uid();
...
if v_uid is null then
  raise exception 'Требуется авторизация' using errcode = '28000';
end if;
```
- **What:** captures the JWT subject and rejects calls with no user.
- **Why here:** first statement; every later write uses `v_uid` as `client_id`.
- **Assumes:** `auth.uid()` returns the authenticated user's id and is null for anon/service_role requests (Supabase Auth black box). Any non-null JWT `sub` accepted by PostgREST passes; no `auth.role()` check.
- **Establishes:** `v_uid` non-null for the rest of the body.
- **Depended on by:** idempotency lookup (L304), limit count (L315), INSERT `client_id` (L325), profile lookup (L297).

```sql
-- 0029 L278-L283
if p_start !~ '^([01]\d|2[0-3]):([0-5]\d)$' then
  raise exception 'Неверный формат времени' using errcode = '22023';
end if;
v_hh := split_part(p_start, ':', 1)::int;
v_mm := split_part(p_start, ':', 2)::int;
v_start_min := v_hh * 60 + v_mm;
```
- **What:** validates "HH:MM" and converts to minutes since local midnight.
- **Why here:** before any table reads; bounds the minute value fed to `baku_local_to_utc`.
- **Assumes:** `\d` matches only ASCII 0-9 so that `::int` succeeds (see Open Questions on locale-dependent `\d`).
- **Establishes:** for non-null `p_start`, `v_start_min ∈ [0, 1439]`.
- **Null path:** `NULL !~ regex` evaluates to NULL, and `if NULL` does not raise. With `p_start = null`, `split_part` returns null, `v_start_min` is null, and `baku_local_to_utc` returns null (`make_interval(mins => null)` is strict). See the null-time path under `assert_slot_bookable` below: it ends in the callee's L136 exception. So a null `p_start` is not rejected here, but it is rejected later.
- **Depended on by:** L299.

```sql
-- 0029 L285-L288
select m.business_id into v_master_business from public.masters m where m.id = p_master_id;
if v_master_business is null or v_master_business <> p_business_id then
  raise exception 'Мастер не найден в этом бизнесе' using errcode = 'P0002';
end if;
```
- **What:** confirms the master exists and belongs to `p_business_id`.
- **Why here:** ties the master to the business before deriving service and price.
- **Assumes:** `masters.business_id` is not null (`0001` L157 `not null`).
- **Null path:** if `p_business_id` is null and the master exists, `v_master_business <> null` is NULL; `false or NULL` is NULL; the branch is not taken. The next block (L292, `s.business_id = null`) then finds no row and raises P0002. Net effect: null business is rejected at L294, not here.
- **Does not check:** `masters.active` (`0001` L161). Nothing found that enforces an active master on this path.
- **Establishes:** `master.business_id = p_business_id` (when `p_business_id` non-null).
- **Depended on by:** INSERT `business_id` (L325); the trigger checks bookability of `p_business_id`, which is the master's business only because of this block.

```sql
-- 0029 L290-L295
select s.id, s.name, s.price, s.duration_min into v_service
from public.services s
where s.id = p_service_id and s.business_id = p_business_id and s.active;
if v_service.id is null then
  raise exception 'Услуга не найдена в этом бизнесе' using errcode = 'P0002';
end if;
```
- **What:** loads the service, requiring same business and `active = true`.
- **Why here:** price, name and duration must come from the server, not from the client.
- **Assumes:** `duration_min > 0` (`0001` L151). No upper bound on `duration_min` found in the schema (`0001` L151 has only `> 0`).
- **Establishes:** `v_service` refers to an active service of `p_business_id`; `v_service.price`/`name` are what is stored (L325).
- **Depended on by:** L300 (`ends_at`), L325, L333.

```sql
-- 0029 L297
select p.name, p.phone into v_client_name, v_client_phone from public.profiles p where p.id = v_uid;
```
- **What:** copies the caller's profile name and phone onto the booking.
- **Assumes:** profile row exists (missing row gives nulls; then FK `0001` L244 rejects the INSERT).
- **Trust of the copied values:** `profiles.name`/`phone` are writable by the user (`0001` L32-L33 `profiles_update_own` has no column restriction; the guard trigger `0017` L21-L35 only blocks `role`, `business_id`, `phone_verified`). Initial values come from `raw_user_meta_data` at signup (`0001` L62-L68). So `client_name`/`client_phone` on the booking are user-supplied text, and `client_name` flows into the staff push body (`0029` L698, L708).
- **Establishes:** denormalized snapshot of name/phone at booking time.

```sql
-- 0029 L299-L300
v_starts_at := public.baku_local_to_utc(p_date, v_start_min);
v_ends_at := v_starts_at + make_interval(mins => v_service.duration_min);
```
- **What:** converts local Baku date+minutes to a UTC instant and adds the service duration.
- **Callee body** (`0003` L12-L18): `select (p_date::timestamp + make_interval(mins => p_minutes)) at time zone 'Asia/Baku'` — `language sql immutable`, no `security definer`, no `search_path`. Single path; no branches. `timestamp AT TIME ZONE 'Asia/Baku'` interprets the naive timestamp as Baku wall time and returns `timestamptz`.
- **Assumes:**
  - `Asia/Baku` has a fixed offset for the dates involved. The comment at `0003` L7-L8 states UTC+4 without DST. The tz database holds DST rules for Azerbaijan for years before 2016; such dates are in the past and are rejected by `0029` L79. For future dates the mapping depends on the server's tzdata. The function is declared `immutable` (`0003` L15) although its result depends on tzdata.
  - `p_date` within the `timestamp` range. `date` accepts years up to 5874897 while `timestamp` accepts up to 294276 AD; a `p_date` above the timestamp range makes the `p_date::timestamp` cast raise (an implicit, untranslated error). No explicit upper bound on how far in the future `p_date` can be — nothing found.
- **Establishes:** `v_ends_at > v_starts_at` (duration > 0). It does **not** establish that `v_ends_at` falls on the same Baku calendar day as `v_starts_at`: `v_start_min` up to 1439 plus any positive duration can cross midnight. This matters in the callee (see below).
- **Null path:** null `p_date` or null `v_start_min` gives `v_starts_at = null`, `v_ends_at = null`.
- **Depended on by:** idempotency lookup (L304), callee (L312), INSERT (L326), `expires_at` (L326).

```sql
-- 0029 L302-L310
select b.id, b.starts_at, b.ends_at, b.price, b.service_name into v_existing
from public.bookings b
where b.client_id = v_uid and b.master_id = p_master_id and b.starts_at = v_starts_at and b.status in ('pending', 'confirmed');
if v_existing.id is not null then
  id := v_existing.id; starts_at := v_existing.starts_at; ends_at := v_existing.ends_at;
  price := v_existing.price; service_name := v_existing.service_name;
  return next;
  return;
end if;
```
- **What:** replay short-circuit: if the same client already holds a `pending` or `confirmed` booking with the same master at the same instant, return it without writing.
- **Why here:** before `assert_slot_bookable`, because the existing booking would count as busy and make the slot check fail on a retry (rationale in the `0016` L211-L214 comment, carried over).
- **Key fields:** `(client_id, master_id, starts_at, status ∈ {pending, confirmed})`. Not part of the key: `service_id`, `business_id`, `ends_at`. A call with a different `p_service_id` but same master and same start returns the existing booking (for the other service) with its stored `price`/`service_name`/`ends_at`.
- **Excludes `proposed`** (L304), unlike the busy filter (`0029` L129) and the limit count (L315), which include it. A call matching a `proposed` booking's current `starts_at` falls through to the callee, which counts that booking as busy and raises at `0029` L136.
- **Skipped on this path:** `assert_slot_bookable`, limit check, BEFORE INSERT trigger. No write occurs, so the business-bookable check is not re-applied to the returned row.
- **Multiple matches:** `SELECT INTO` takes the first row; with the EXCLUDE constraint (`0029` L36-L38) at most one active booking per master can cover a given instant, so at most one row matches.
- **Concurrency:** this is a plain snapshot read with no lock. Two concurrent identical calls both miss here; one INSERT succeeds and the other hits the EXCLUDE constraint and gets 23P01 (L328-L329) instead of the existing row.
- **Null path:** `starts_at = null` matches nothing; flow continues.

```sql
-- 0029 L312
perform public.assert_slot_bookable(p_master_id, p_service_id, v_starts_at, v_ends_at);
```
- **What:** schedule/occupancy validation in the callee (detailed in Cross-Function Dependencies). `p_exclude_booking_id` defaults to null (`0029` L61).
- **Why here:** after times are known and after the replay check; before the limit count and INSERT.
- **Establishes (on return):** `v_starts_at > now()`; `(service, master)` pair exists in `service_masters`; `[start_min, end_min)` (computed from local time-of-day) is inside the master's working intervals for that local date minus same-day active bookings extended by `buffer_min` — as seen in this transaction's snapshot.
- **Depended on by:** the INSERT; and `expires_at = least(now()+2h, starts_at)` relies on `starts_at > now()` to yield a future `expires_at`.

```sql
-- 0029 L314-L318
select count(*) into v_active_count from public.bookings b
where b.client_id = v_uid and b.business_id = p_business_id and b.status in ('pending', 'proposed', 'confirmed') and b.starts_at > now();
if v_active_count >= 3 then
  raise exception '...' using errcode = 'P0001';
end if;
```
- **What:** per-(client, business) cap of 3 future active bookings, counting the new one as the 4th.
- **Why here:** after slot validation; before INSERT.
- **Scope:** per business only; no cross-business or global cap found.
- **Concurrency:** count is a snapshot read; no row lock, advisory lock, or serializable isolation found in this function. The EXCLUDE constraint only prevents overlaps per master (`0029` L37), not per client. Two concurrent calls from the same client for different slots/masters in the same business can each read a count of 2 and both insert. Enforcement of `count <= 3` under concurrency: nothing found.
- **Establishes:** in the absence of concurrent calls by the same client, at most 3 future active bookings for (client, business) after insert.

```sql
-- 0029 L320-L330
begin
  insert into public.bookings (...) values (
    v_uid, v_client_name, v_client_phone, p_business_id, p_master_id, p_service_id, v_service.name, v_service.price,
    v_starts_at, v_ends_at, 'pending', 'client', least(now() + interval '2 hours', v_starts_at)
  ) returning bookings.id into v_new_id;
exception when exclusion_violation then
  raise exception 'Этот слот уже занят — обновите доступное время' using errcode = '23P01';
end;
```
- **What:** the only write. Runs in a subtransaction (BEGIN/EXCEPTION block) that maps `exclusion_violation` to a 23P01 message; all other errors propagate unchanged.
- **Constraints and triggers that fire:**
  - RLS insert policy `with check (false)` (`0001` L280) — bypassed because of SECURITY DEFINER (owner assumed BYPASSRLS; see Open Questions).
  - CHECK `ends_at > starts_at` (`0001` L253); CHECK `status in (...)` (`0029` L27-L28); CHECK `created_by in ('client','business')` (`0001` L256).
  - NOT NULL on `starts_at`/`ends_at` (`0001` L252-L253) — rejects a null-time row if the callee had not already raised.
  - FKs: `client_id → profiles`, `business_id → businesses`, `master_id → masters`, `service_id → services` (`0001` L244-L249).
  - EXCLUDE `(master_id =, during &&) where status in ('pending','proposed','confirmed')` (`0029` L36-L38), `during = tstzrange(starts_at, ends_at, '[)')` (`0001` L254). Half-open, so back-to-back bookings are allowed. `buffer_min` is not part of `during`, so the buffer is not enforced by the constraint.
  - BEFORE INSERT `require_bookable_business` (`0022` L186-L198).
  - AFTER INSERT `bookings_notify_after_insert` → `enqueue_booking_notifications` (`0018` L111-L113; body `0029` L689-L816).
- **`expires_at`:** `least(now()+2h, starts_at)`. Read by `expire_booking_requests` (`0029` L660-L662) every minute (`0029` L681), which cancels with `cancel_reason='expired'`.
- **Establishes:** the stored row; EXCLUDE guarantees no overlapping active booking for the master at commit time, regardless of the snapshot used by the callee.

```sql
-- 0029 L332-L334
id := v_new_id; starts_at := v_starts_at; ends_at := v_ends_at;
price := v_service.price; service_name := v_service.name;
return next;
```
- **What:** returns the values the function computed (not re-read from the row). They match the inserted values because the BEFORE trigger only returns `new` unchanged (`0022` L192).

---

**Cross-Function Dependencies:**

- **Callee `auth.uid()` (external-black-box, Supabase Auth):** relied on for caller identity (L261). Depended on to return null for unauthenticated requests so L275 rejects them. What a hostile or unexpected return would mean: any non-null uuid is accepted as the client.

- **Callee `public.baku_local_to_utc` (internal, `0003` L12-L18):** single expression, single path. Relied on to map local wall time to UTC. Not bounded in date range; declared `immutable` while depending on tzdata; no `search_path` set (the body uses no relations). Propagates null inputs as null output.

- **Callee `public.assert_slot_bookable` (internal, last def `0029` L52-L139):** `language plpgsql stable set search_path = public`, **not** SECURITY DEFINER (L63-L67). When called from `create_booking`, it runs as the definer owner (current_user inside a SECURITY DEFINER function), so its reads bypass RLS. Paths:
  1. `p_starts_at <= now()` → raise 22023 (L79-L81). With null `p_starts_at` the condition is NULL and does not raise.
  2. No `service_masters(service, master)` row → raise P0002 (L83-L88). Checks the link only; does not read `services.active` or `masters.active`.
  3. Reads `businesses.buffer_min` via master join (L90-L92). `buffer_min` is NOT NULL default 0 (`0001` L107); no non-negative CHECK found on `buffer_min` in `0001` L107.
  4. Computes `v_day`, `v_dow`, `v_start_min`, `v_end_min` from Baku local time (L94-L99). `v_end_min` is the time-of-day of `p_ends_at` with the date dropped.
  5. Loads an exception for `(master, v_day)` (L101-L102). Branches: `day_off` → empty work set (L104-L105); `custom_hours` → union of intervals (L106-L110); else (no row, record fields null) → union of weekly schedule rows for `v_dow` (L111-L115). Interval columns are bounded `[0,1440]` with `end > start` (`0001` L197-L198, L211-L212).
  6. Builds `v_busy` from this master's `pending|proposed|confirmed` bookings whose **start** falls on `v_day` local (L118-L131), each range `[start_min, end_min + buffer)`. Bookings that start on the previous local day and run past midnight are not included.
  7. `v_free := v_work - v_busy` (L133); raise 22023 unless `int4range(v_start_min, v_end_min) <@ v_free` (L135-L137).
  - **Paths that end in implicit (untranslated) errors rather than the coded ones:**
    - New booking crossing local midnight: `v_end_min < v_start_min` (or `= 0` for an end exactly at 00:00) makes `int4range(v_start_min, v_end_min)` at L135 raise "range lower bound must be less than or equal to range upper bound". A booking ending exactly at 24:00 local therefore cannot pass, even with a schedule `end_min = 1440`.
    - Same expression inside `range_agg` (L119-L124): if any existing active booking of this master that starts on `v_day` ends after local midnight, building `v_busy` raises the same range error, for every later `assert_slot_bookable` call on that master/day.
    - Duration ≥ 24h: `duration_min` has no upper bound (`0001` L151). If `ends_at`'s time-of-day is greater than `start_min`, the range check passes using only the first day's minutes; the multi-day span is not compared against the schedule. Nothing found bounding duration to the same day.
  - **Null time path:** `v_day`/`v_dow`/`v_start_min`/`v_end_min` null; no exception row and no schedule row match null → `v_work` empty; `int4range(null, null)` is unbounded and not contained in an empty set → raise 22023 at L136. So null `p_date`/`p_start` end here.
  - **What `create_booking` depends on it for:** past-time rejection, service/master link, working-hours containment, buffer-aware non-overlap. All of these are evaluated against the statement snapshot; under concurrency only the EXCLUDE constraint (without buffer) holds at commit.
  - **Minute alignment:** does not read `slot_step_min`; off-grid minutes (e.g. 10:07) pass if inside free time.

- **Trigger `require_bookable_business` (internal, `0022` L186-L198):** `language plpgsql`, not SECURITY DEFINER, no `search_path` set; BEFORE INSERT FOR EACH ROW. Single branch: if `not business_is_bookable(new.business_id)` raise P0001, else return `new` unchanged. Depended on to block bookings for blocked/unpublished/expired businesses. Calls `public.business_is_bookable` schema-qualified.

- **Callee `business_is_bookable` (internal, last def `0024` L228-L237):** `language sql security definer stable set search_path = public`. True iff a business row exists with `status='active'`, `published_at is not null`, and `paid_until is null or paid_until >= current Baku date`. A null `paid_until` means no expiry. This is the only check of business state on the `create_booking` path; `create_booking` itself never reads `businesses` (only the callee reads `buffer_min`).

- **Trigger `enqueue_booking_notifications` (internal, last def `0029` L689-L816):** SECURITY DEFINER, `search_path = public`; AFTER INSERT. For `TG_OP='INSERT'` and `status='pending'` (L705-L708) sets a staff title/body that contains `client_name` (or 'Клиент' if null, L698), `service_name`, and the Baku-formatted time. `v_client_type` stays null, so no client row (L783). Staff rows go to `{businesses.owner_id} ∪ {masters.user_id where not null}` (L797-L801), deduplicated by `UNION`, type `new_booking_business` (L792). No reminder for pending (L805). An error in these inserts (e.g. FK `notification_outbox.user_id → profiles`, `0018` L28) aborts the whole booking.

- **EXCLUDE `bookings_master_id_during_excl` (`0029` L36-L38):** the concurrency-safe part of slot exclusivity. Covers `pending`, `proposed`, `confirmed`. Does not include `buffer_min`. Depends on `btree_gist` (`0001` L8).

- **Callers:**
  - Mobile app `createBooking` → `supabase.rpc('create_booking', ...)` (apps/mobile/src/utils/supabase/booking.js L25-L35); it passes `date`/`start` from `get_availability` slots and reads `data[0]`. The server does not depend on the client having used `get_availability` output.
  - Verification scripts: scripts/verify-booking.js L59-L72, scripts/verify-admin.js L148-L187, scripts/verify-onboarding.js L164/L193, scripts/verify-requests.js L104, scripts/verify-selfserve.js L106, scripts/verify-release.js L140-L178 (includes an anon call at L140 expected to fail).
  - Direct PostgREST `/rpc/create_booking` by any holder of a user JWT (and by anon, who is stopped at L275).

- **Shared state:**
  - `bookings`: also written by `reschedule_booking` (`0029` L342-L418), `cancel_booking` (L424-L464), `accept_booking` (L488-L522), `decline_booking` (L524-L550), `propose_booking_time` (L555-L612), `respond_to_proposal` (L615-L648), `expire_booking_requests` (L651-L666), and `create_manual_booking`/`complete_booking` (other migrations). `expires_at` written here is consumed by `expire_booking_requests`.
  - `profiles.name/phone`: written by the user under `profiles_update_own` (`0001` L32-L33) and by `handle_new_user` (`0001` L59-L71); read here as booking snapshot.
  - `services.active/price/name/duration_min`, `masters.business_id/active`, `service_masters`, schedules/exceptions: written by business owner under RLS (`0022` L90-L136).
  - `businesses.status/published_at/paid_until/buffer_min`: admin RPCs, `publish_business`, owner updates (buffer_min is not guarded by `prevent_business_self_escalation`, `0022` L170-L181).
  - `notification_outbox`: written by the AFTER trigger; drained by push-dispatch.

- **Invariant couplings:**
  - Slot exclusivity = snapshot check in `assert_slot_bookable` (with buffer, same-day starts only) ∧ commit-time EXCLUDE (without buffer). Only the EXCLUDE part is concurrency-safe.
  - The "3 active" cap counts `pending|proposed|confirmed` with `starts_at > now()` (L315). Bookings leave the count by cancel/decline/expire/complete or by `starts_at` passing. `propose_booking_time` changes `starts_at` of a counted booking (`0029` L598-L604) without re-checking the cap.
  - Status machine: this function only creates `pending` (L326); `accept/decline/propose/expire/cancel/reschedule` move it on.
  - Business bookability is checked once at insert (trigger is INSERT-only, `0022` L197); later status changes of the business do not touch existing bookings.

---

**Open Questions:**

- Owner of `create_booking` and whether that role has BYPASSRLS — unclear; migrations do not set `owner to`. Need to inspect `pg_proc.proowner` on the live DB. The INSERT at L321 succeeding under `bookings_no_direct_write` (`0001` L280) requires it.
- Current EXECUTE ACL for `anon` on `create_booking(uuid,uuid,uuid,date,text)` — inferred from `0030` L6-L8 + absence from `0030` L29-L39; need `has_function_privilege('anon', 'public.create_booking(uuid,uuid,uuid,date,text)', 'execute')` to confirm.
- Whether `\d` in the L278 regex can match non-ASCII Unicode digits under the database's locale/ctype; if it can, `::int` at L281-L282 raises 22P02 instead of the coded 22023. Need to inspect the DB's `LC_CTYPE`.
- Whether `auth.uid()` can return a uuid with no `auth.users`/`profiles` row (deleted user with a still-valid JWT). Then L297 returns nulls and the FK at `0001` L244 rejects the insert; confirm FK is still present and not deferred.
- `masters.active` is never read on this path — need to inspect `get_availability` / client UI to see whether inactive masters are hidden only client-side.
- Whether `businesses.buffer_min` can be negative (no CHECK seen at `0001` L107); a negative buffer shrinks busy ranges in `assert_slot_bookable` L123. Need to grep later migrations for a constraint on `buffer_min`.
- Whether any existing bookings (e.g. from `create_manual_booking`, or long services) cross local midnight; if so `assert_slot_bookable` raises a range error for that master/day (L119-L124). Need to inspect `create_manual_booking`'s callee path.
- Whether the server's tzdata and the client's hand-rolled UTC+4 conversion (`0003` L9-L10) stay in agreement; `baku_local_to_utc` is `immutable` (`0003` L15), so any index or cached plan using it would not re-evaluate after a tzdata change. Need to grep for indexes/generated columns using it.
- Unqualified relation names inside `assert_slot_bookable` (`public` only via `search_path`, e.g. L109, L114, L127): whether `pg_temp` precedes `public` for relation lookup in this context. Callers through PostgREST cannot run DDL, so this depends on whether any other entry path can create temp tables in the same session.
