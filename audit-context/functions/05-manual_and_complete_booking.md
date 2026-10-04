# 05 — `create_manual_booking` and `complete_booking`

Both functions are analyzed at their LAST definition, `supabase/migrations/0022_admin_staff_subscription.sql`
(no later migration redefines either; grep over 0023–0030 finds no `create ... function public.create_manual_booking(`
or `public.complete_booking(`). Callees are analyzed at their own latest definitions:

| Callee | Latest definition |
|---|---|
| `assert_slot_bookable` | 0029_booking_requests.sql L52-L139 |
| `baku_local_to_utc` | 0003_availability.sql L12-L18 |
| trigger `bookings_require_bookable_business` → `require_bookable_business()` | 0022 L186-L198 |
| `business_is_bookable` (called by the trigger) | 0024_salon_onboarding.sql L228-L237 |
| trigger `bookings_notify_after_insert/update` → `enqueue_booking_notifications()` | triggers 0018 L111-L117; body 0029 L689-L815 |
| `create_review` (downstream consumer of `completed`) | 0020_fix_create_review_ambiguity.sql L8-L46 |

Grants: `create_manual_booking` — `revoke all ... from public; grant execute ... to authenticated` (0007 L167-L168);
`complete_booking` — same pattern (0015 L56-L57). 0030 does not touch either. Per 0030 L5-L12 Supabase default
privileges grant EXECUTE to `anon` directly, which `revoke from public` does not remove; both functions reject
`auth.uid() is null` (0022 L231-L233, L289-L291), so an anon call stops at the first statement.

Table facts used throughout (0001_init.sql L242-L281, 0029 L26-L38):
- `bookings.client_id` nullable FK to profiles (0001 L244, comment "null для записи по звонку").
- `client_name text`, `client_phone text` — no CHECK, no length bound (0001 L245-L246).
- `status` CHECK in (pending, proposed, confirmed, cancelled, completed, no_show) (0029 L27-L28).
- `created_by` CHECK in (client, business) (0001 L256).
- `ends_at > starts_at` CHECK (0001 L253); `during` generated `[starts_at, ends_at)` (0001 L254).
- EXCLUDE gist `(master_id =, during &&) where status in (pending, proposed, confirmed)` (0029 L35-L38).
- RLS: `bookings_no_direct_write` insert check(false), `bookings_no_direct_update` update using(false)
  (0001 L280-L281). Writes therefore happen only inside SECURITY DEFINER functions.

---

## `create_manual_booking` in supabase/migrations/0022_admin_staff_subscription.sql (L264-L337)

**Purpose:** Business-side ("по звонку"/walk-in) booking creation. Inserts a booking that is immediately
`status='confirmed'`, `created_by='business'`, `client_id=null`, with a free-text client name/phone supplied by
the caller (L322-L329). It is the only path that creates a booking without a client account and the only path
that skips the `pending` request stage introduced in 0029 (0029 L21-L22 comment). Without it the business cannot
record walk-ins/phone bookings, and those slots would not be blocked by the EXCLUDE constraint.

**Inputs & Assumptions:**
- `p_business_id` (uuid): target business. Trust: untrusted.
- `p_master_id` (uuid): target master. Trust: untrusted.
- `p_service_id` (uuid): target service. Trust: untrusted.
- `p_date` (date): Baku local date. Trust: untrusted. No range bound other than "not in the past" via callee (0029 L79-L81).
- `p_start` (text): "HH:MM" Baku local. Trust: untrusted. Regex-checked L299.
- `p_client_name` (text): free text. Trust: untrusted. Only non-empty-after-trim is checked (L296); stored trimmed (L327). No max length found (function L296-L298; table 0001 L245).
- `p_client_phone` (text, default null): free text. Trust: untrusted. No validation of any kind in the function (stored verbatim at L327) or the table (0001 L246).
- Implicit: `auth.uid()` (L279) — black box from Supabase Auth; the clock `now()` (in callee 0029 L79 and in `business_is_bookable` 0024 L235).
- Implicit: runs SECURITY DEFINER with `search_path = public` (L275-L276) — all reads bypass RLS (as the function owner), including the callee `assert_slot_bookable`, which is SECURITY INVOKER (0029 L63-L66) and therefore runs as the definer here.
- Preconditions and what establishes them:
  - Caller authenticated — L289-L291.
  - Caller is owner of `p_business_id` OR the linked user of `p_master_id` within `p_business_id` — L292-L295.
  - Master belongs to business — L306-L309.
  - Service belongs to business and is active — L311-L315.
  - Master performs service — callee 0029 L83-L88.
  - Slot is in the future, inside working time, not overlapping busy+buffer — callee 0029 L79-L137.
  - Business is active, published and paid — BEFORE INSERT trigger, 0022 L186-L198 + 0024 L228-L237.
  - No overlap with pending/proposed/confirmed for this master — EXCLUDE constraint 0029 L35-L38, caught at L330-L331.

**Outputs & Effects:**
- Returns one row `(id, starts_at, ends_at)` (L273, L334-L335).
- One INSERT into `public.bookings` (L323-L329) with `client_id = null`, `client_name = trim(p_client_name)`,
  `client_phone = p_client_phone`, `service_name`/`price` copied from `services` at call time (L311, L327),
  `status = 'confirmed'`, `created_by = 'business'`. `expires_at`, `requested_starts_at`, `cancel_reason`
  (0029 L30-L33) are not set → null.
- Trigger side effects: BEFORE INSERT `require_bookable_business` (may abort); AFTER INSERT
  `enqueue_booking_notifications` writes `notification_outbox` rows (see callee section).
- Postcondition: a confirmed booking row exists whose (business, master, service) triple is internally
  consistent, whose interval is in the future and inside the master's working time at the moment of the check.

**Block-by-Block:**

```sql
-- L289-L291
if v_uid is null then
  raise exception 'Требуется авторизация' using errcode = '28000';
end if;
```
- **What:** rejects calls without a JWT subject.
- **Why here:** first statement; anon has EXECUTE via default privileges (0030 L5-L12).
- **Assumes:** `auth.uid()` reflects the verified JWT (Supabase black box).
- **Establishes:** `v_uid` non-null for the rest of the function.
- **Depended on by:** L292-L293 (null `v_uid` would make both `= v_uid` predicates null → `not exists` true → raise anyway, so this check is defense in depth).

```sql
-- L292-L295
if not exists (select 1 from public.businesses b where b.id = p_business_id and b.owner_id = v_uid)
   and not exists (select 1 from public.masters m where m.id = p_master_id and m.business_id = p_business_id and m.user_id = v_uid) then
  raise exception ... '42501';
end if;
```
- **What:** access gate — caller is owner of `p_business_id`, or caller is the `user_id` of `p_master_id` AND that master row has `business_id = p_business_id`.
- **Why here:** before any input parsing, so non-authorized callers learn nothing about master/service existence beyond this error.
- **Assumes:**
  - `businesses.owner_id` is the authoritative ownership marker. Writes to `owner_id` are guarded by trigger `prevent_business_self_escalation` (0022 L176-L177) — outside this function.
  - `masters.user_id = v_uid` means "this user is staff for this master". Established by `link_staff` (0022 L438-L459) and cleared by manage-accounts `remove_staff` (index.ts L149-L157). The RLS policy `masters_owner_write` (0022 L94-L96) is `for all` with only `is_business_owner(business_id)` in USING/WITH CHECK and no column restriction, so the owner of a business can also write `masters.user_id` (and `masters.business_id` within their own businesses) directly through PostgREST. No trigger on `public.masters` was found (grep `on public.masters` returns only policies, 0001 L179-L180 / 0022 L94-L95). What constrains `masters.user_id` to a user that is actually staff of that business: nothing found beyond the owner's discretion.
  - No `profiles.role` check and no `business_members` check: the staff predicate rests solely on `masters.user_id` (L293). The owner predicate rests solely on `businesses.owner_id` (L292).
- **Establishes:** caller is either (a) owner of `p_business_id` — with no constraint on `p_master_id` yet — or (b) linked user of `p_master_id`, and in case (b) the master is bound to `p_business_id` by the same predicate (`m.business_id = p_business_id`, L293). The staff branch therefore cannot book a different master of the same business nor a master of another business: the predicate requires `m.id = p_master_id` and `m.user_id = v_uid` on one row.
- **Depended on by:** everything after; in the owner branch, master↔business binding is deferred to L306-L309.

```sql
-- L296-L298
if p_client_name is null or length(trim(p_client_name)) < 1 then
  raise exception 'Укажите имя клиента' using errcode = '22023';
end if;
```
- **What:** requires a non-blank name.
- **Assumes:** nothing else about the name — no upper length bound, no character class. `trim` removes only spaces (Postgres default `trim` strips the space character only), so a name of only tabs/newlines passes `length(trim(...)) >= 1`.
- **Establishes:** stored `client_name` is non-null and non-empty after space-trim.
- **Depended on by:** notification body text `v_client := coalesce(new.client_name, 'Клиент')` (0029 L698, L711), pushed to the owner and master user (0029 L788-L801). Max-length enforcement: nothing found.
- `p_client_phone`: no block exists. Format/length enforcement: nothing found.

```sql
-- L299-L304
if p_start !~ '^([01]\d|2[0-3]):([0-5]\d)$' then ... end if;
v_hh := split_part(p_start, ':', 1)::int;
v_mm := split_part(p_start, ':', 2)::int;
v_start_min := v_hh * 60 + v_mm;
```
- **What:** parse HH:MM to minutes-of-day 0..1439.
- **Assumes:** `p_start` non-null. If `p_start` is null, `null !~ ...` is null and the IF does not fire (L299); then `v_hh`, `v_mm`, `v_start_min` are null (L302-L304). See L317 for how the null propagates; rejection on that path is established only by the callee (0029 L135-L137).
- **Establishes (non-null path):** `0 <= v_start_min <= 1439`.

```sql
-- L306-L309
select m.business_id into v_master_business from public.masters m where m.id = p_master_id;
if v_master_business is null or v_master_business <> p_business_id then
  raise exception 'Мастер не найден в этом бизнесе' using errcode = 'P0002';
end if;
```
- **What:** binds master to business for both access branches.
- **Why here:** the owner branch at L292 does not reference `p_master_id`; this is where the owner is prevented from booking another business's master.
- **Establishes:** `masters(p_master_id).business_id = p_business_id`. `masters.business_id` is NOT NULL? — unclear (see Open Questions); if it were null the check would raise (L307 `is null`), so the invariant holds either way.
- **Depended on by:** the INSERT (L327) and the EXCLUDE constraint semantics (per-master).

```sql
-- L311-L315
select s.id, s.name, s.price, s.duration_min into v_service
from public.services s where s.id = p_service_id and s.business_id = p_business_id and s.active;
if v_service.id is null then raise ... 'P0002'; end if;
```
- **What:** binds service to business and requires `active`.
- **Establishes:** service in same business, active; `name`, `price`, `duration_min` captured at this instant (snapshot copied to booking at L327).
- **Assumes:** `duration_min > 0`. If `duration_min <= 0` the table CHECK `ends_at > starts_at` (0001 L253) rejects the INSERT; a CHECK on `services.duration_min` was not inspected (Open Questions).

```sql
-- L317-L318
v_starts_at := public.baku_local_to_utc(p_date, v_start_min);
v_ends_at := v_starts_at + make_interval(mins => v_service.duration_min);
```
- **What:** convert Baku local date+minute to UTC timestamptz; add duration.
- **Callee:** `baku_local_to_utc` is `language sql immutable`, body `(p_date::timestamp + make_interval(mins => p_minutes)) at time zone 'Asia/Baku'` (0003 L12-L18). No validation inside it; a null `p_date` or null `p_minutes` yields null (make_interval and `+` are strict).
- **Establishes (non-null path):** `v_starts_at` is the UTC instant of local `p_date HH:MM`; `v_ends_at = v_starts_at + duration`.
- **Null path:** `p_date` null or `p_start` null → `v_starts_at`, `v_ends_at` null; continues to L320.

```sql
-- L320
perform public.assert_slot_bookable(p_master_id, p_service_id, v_starts_at, v_ends_at);
```
- **What:** future/qualification/working-hours/free-time check (detail in Cross-Function section).
- **Called without** `p_exclude_booking_id` (defaults null, 0029 L61) — correct for a new row.
- **Establishes:** on return without exception — starts in the future (0029 L79), master performs service (0029 L83-L88), `[start_min, end_min)` local-minute range lies inside working intervals minus busy intervals+buffer on that Baku date (0029 L94-L137).
- **Null-input path:** with `v_starts_at` null: L79 `null <= now()` → IF not taken; L94 `v_day` null; L101-L102 no exception row; L112-L115 `day_of_week = null` → `v_work = '{}'`; L135 `int4range(null,null)` is the unbounded range, `<@ '{}'` false → raises. So null date/start is rejected, but by this callee, not by create_manual_booking.

```sql
-- L322-L332
begin
  insert into public.bookings (...) values (null, trim(p_client_name), p_client_phone, ..., 'confirmed', 'business')
  returning bookings.id into v_new_id;
exception when exclusion_violation then
  raise exception 'Этот слот уже занят — обновите доступное время' using errcode = '23P01';
end;
```
- **What:** the only write. Sub-block catches only `exclusion_violation`.
- **Why here:** `assert_slot_bookable` reads without locks (it is `stable`, plain SELECT at 0029 L118-L131); two concurrent inserts can both pass it, and the EXCLUDE constraint (0029 L35-L38) is the serialization point for exact overlap. The buffer (0029 L123) is only enforced by the callee's read, not by the constraint — EXCLUDE uses raw `during`.
- **Assumes:** `client_id = null` is acceptable to every downstream consumer (notifications 0029 L712, L783, L805; reviews 0020 L27).
- **Other exceptions:** `require_bookable_business` raises P0001 (0022 L190), the CHECK `ends_at > starts_at` (0001 L253), FK violations — all propagate unmodified (not caught by L330).
- **Establishes:** row inserted with `status='confirmed'` — this row immediately occupies the slot under EXCLUDE (0029 L38) and is eligible for `complete_booking` once `starts_at <= now()` (0022 L251-L256).

```sql
-- L334-L335
id := v_new_id; starts_at := v_starts_at; ends_at := v_ends_at;
return next;
```
- Copies OUT params; three lines, nothing else.

**Cross-Function Dependencies:**

- Callee `baku_local_to_utc` (internal, 0003 L12-L18): pure conversion; establishes nothing beyond arithmetic. Depended on for correct Baku→UTC (Asia/Baku has no DST per comment 0003 L7-L8).

- Callee `assert_slot_bookable` (internal, 0029 L52-L139), SECURITY INVOKER, `stable`. All paths:
  1. L79-L81: `p_starts_at <= now()` → raise. Null starts → not raised here.
  2. L83-L88: no `service_masters(p_service_id, p_master_id)` → raise.
  3. L90-L92: `v_buffer := businesses.buffer_min` via master→business. Not re-checked against `p_business_id` (caller established that at L306-L309). If `buffer_min` were null, L123 upper bound becomes null → `int4range(x, null)` = unbounded above for every busy row → busy covers the rest of the day. Whether `buffer_min` is NOT NULL: unclear (Open Questions).
  4. L94-L99: derives local day/dow/start/end minutes from the timestamps. `v_end_min` is minutes-of-day of `p_ends_at`; if the booking crosses Baku midnight, `v_end_min < v_start_min` and `int4range(v_start_min, v_end_min)` at L135 raises a Postgres range-construction error (lower > upper) — rejection by a data exception rather than the explicit message. If ends exactly at 00:00 next day, `v_end_min = 0` → same.
  5. L101-L116: work intervals — `day_off` → empty; `custom_hours` → intervals of that exception; else weekly schedule.
  6. L118-L131: busy = pending/proposed/confirmed bookings of this master whose Baku start date = `v_day`, each extended by `v_buffer` at the end. Bookings that started the previous day and spill past midnight are not counted (filter on start date only, L130).
  7. L133-L137: requested `[start,end)` must be contained in `work − busy`.
  - What create_manual_booking depends on it for: the only enforcement that the slot is in the future, inside working hours, that the master performs the service, and that the buffer is respected. None of this is repeated in the caller.
  - It takes no locks; concurrent-insert safety for raw overlap rests on EXCLUDE (0029 L35-L38), for buffer on nothing found.

- Trigger `require_bookable_business` (internal, 0022 L186-L198), BEFORE INSERT, not SECURITY DEFINER, calls `business_is_bookable(new.business_id)` (SECURITY DEFINER, 0024 L228-L237): requires `status='active'`, `published_at is not null`, `paid_until is null or >= today(Baku)`. Single path: false → raise P0001 (0022 L189-L191). Establishes for create_manual_booking: no booking is created for a suspended/unpublished/expired business, including by its owner. Fires only on INSERT (0022 L197) — does not constrain `complete_booking`.

- Trigger `enqueue_booking_notifications` (internal, 0029 L689-L815), AFTER INSERT (0018 L111-L113), SECURITY DEFINER. On this INSERT (`status='confirmed'`, `client_id=null`):
  - L705-L717: `status <> 'pending'` → `v_staff_title='Новая запись'`, body includes `client_name`; client-notification fields left null because `client_id is null` (L712).
  - L783-L786: skipped (`client_id` null).
  - L788-L801: inserts one `new_booking_business` row per distinct uid in {business owner, master.user_id if non-null} (L792 `TG_OP='INSERT'`). The caller themself receives a push about the booking they just made.
  - L804-L811: reminder only if `client_id is not null` → skipped.
  - Body text carries the unbounded caller-supplied `client_name` to push-dispatch.

- Callers:
  - Mobile `apps/mobile/src/utils/supabase/business.js` L87-L99 (`createManualBooking`), passes `p_client_phone: clientPhone || null` (L95). The client side is not a trust boundary.
  - Scripts `scripts/verify-booking.js` L103, `scripts/verify-admin.js` L167 (verification; the latter calls as staff with another master `mB`, i.e. expects the L293 rejection).
  - Any authenticated PostgREST caller via `/rpc/create_manual_booking` (grant 0007 L168).

- Shared state: `bookings` (written; also written by create_booking, reschedule_booking, cancel_booking, accept/decline/propose/respond, expire_booking_requests, complete_booking, delete_my_account); `masters`, `services`, `service_masters`, `master_schedule`, `master_exceptions`, `master_exception_intervals`, `businesses` (read; all writable by the owner under RLS 0022 L88-L135); `notification_outbox` (written via trigger).

- Invariant couplings:
  - "Only the salon creates confirmed-at-insert bookings with `client_id = null`" — this function is the sole such path (0029 L21-L22). A manual booking holds the slot under EXCLUDE exactly like a client booking.
  - Staff authority = `masters.user_id`. The same predicate is used by `complete_booking` (0022 L244), `require_booking_access` (0022 L213), RLS `bookings_read_own_or_business` via `staff_master_id` (0022 L41-L46, L77). Whoever can write `masters.user_id` defines staff authority across all of these.

---

## `complete_booking` in supabase/migrations/0022_admin_staff_subscription.sql (L221-L260)

**Purpose:** Business-side finalization of a past visit: `confirmed` → `completed` or `no_show`. It is the only
writer of `status in ('completed','no_show')` in the migrations (grep: only 0015 L23 / 0022 L234 / CHECK lines
mention these values). `completed` is the gate for `create_review` (0020 L30-L32), as stated in 0019 L8-L11.

**Inputs & Assumptions:**
- `p_booking_id` (uuid): Trust: untrusted.
- `p_status` (text): Trust: untrusted; whitelisted to `completed|no_show` at L234.
- Implicit: `auth.uid()` (L228); `now()` (L254); SECURITY DEFINER, `search_path=public` (L224-L225).
- Preconditions and what establishes them:
  - Authenticated — L231-L233.
  - Target status in whitelist — L234-L236.
  - Booking exists — L238-L241.
  - Caller is owner of the booking's business OR `user_id` of the booking's master — L243-L246.
  - Current status is `confirmed` (unless already equal to target) — L248-L253.
  - Visit start has passed — L254-L256.
  - Status unchanged between the read (L238) and the write (L258) — nothing found (no `FOR UPDATE` at L238; the UPDATE's WHERE at L258 is `id = p_booking_id` only, with no status predicate).

**Outputs & Effects:**
- Returns void.
- One UPDATE of `bookings.status` (L258). No other column touched (`cancel_reason`, `expires_at` unchanged).
- AFTER UPDATE trigger `enqueue_booking_notifications` (0018 L115-L117).
- Postcondition (absent concurrent writers): booking status ∈ {completed, no_show}; it no longer occupies the slot under EXCLUDE (0029 L38 covers only pending/proposed/confirmed) or in `assert_slot_bookable` busy computation (0029 L129).

**Block-by-Block:**

```sql
-- L231-L236
if v_uid is null then raise ... '28000'; end if;
if p_status not in ('completed', 'no_show') then raise ... '22023'; end if;
```
- **What:** auth and target whitelist. `p_status` null → `null not in (...)` is null → IF not taken. Then on a confirmed past booking L248 `status = null` null → not taken, L251 `'confirmed' <> 'confirmed'` false, L254 passes, L258 `set status = null` → violates `status not null` (0001 L255) → error. So null target is rejected by the column constraint, not by L234.
- **Establishes (non-null):** `p_status ∈ {completed, no_show}`.

```sql
-- L238-L241
select b.* into v_booking from public.bookings b where b.id = p_booking_id;
if v_booking.id is null then raise ... 'P0002'; end if;
```
- **What:** load row, bypassing RLS (definer).
- **Note on ordering:** "not found" (P0002) is returned before the access check, so a caller distinguishes nonexistent ids from existing-but-forbidden ids (42501 at L245). Booking ids are uuids (0001 L243 `gen_random_uuid()`).
- **Lock:** none.

```sql
-- L243-L246
if not exists (select 1 from public.businesses b where b.id = v_booking.business_id and b.owner_id = v_uid)
   and not exists (select 1 from public.masters m where m.id = v_booking.master_id and m.user_id = v_uid) then
  raise ... '42501';
end if;
```
- **What:** access = owner of booking's business OR linked user of booking's master.
- **Assumes:** `bookings.master_id` belongs to `bookings.business_id`. Established at insert by create_manual_booking L306-L309 and by the other booking-creation RPCs (not re-verified here). The master branch does not check `m.business_id = v_booking.business_id`; it relies on that insert-time consistency and on `masters.business_id` not changing afterwards. `masters.business_id` can be updated by the owner under `masters_owner_write` WITH CHECK `is_business_owner(business_id)` (0022 L95-L96) — to another business the same user owns only. Immutability of `masters.business_id`: nothing found.
- **Assumes:** `masters.user_id` reflects current staff linkage — same coupling as in create_manual_booking (written by `link_staff`, `remove_staff`, and directly by the owner via RLS 0022 L94-L96).
- **Does not check:** profile role, `business_members` row (the 0015 version used `business_members`, 0015 L32-L37; 0022 replaced it), or `business_is_bookable` — a suspended/unpaid business's owner and staff can still complete.
- **Does not grant:** the client (`client_id`) — unlike `require_booking_access` (0022 L207-L209). Platform admin has no branch here.

```sql
-- L248-L250
if v_booking.status = p_status then return; end if;
```
- **What:** idempotent no-op if already in the target state (comment 0015 L39-L40: repeated tap on slow network).
- **Why here:** after the access check, so unauthorized callers cannot use it as a status oracle beyond L240/L245; before the confirmed check, so `completed→completed` returns success while `completed→no_show` falls through to L251 and raises.
- **Establishes:** repeated identical calls do not raise and do not fire the UPDATE trigger.

```sql
-- L251-L256
if v_booking.status <> 'confirmed' then raise ... '22023'; end if;
if v_booking.starts_at > now() then raise ... '22023'; end if;
```
- **What:** only `confirmed` may transition; and only once `starts_at <= now()`.
- **Allowed transitions (from the read snapshot):** `confirmed → completed`, `confirmed → no_show`. Rejected: `pending`, `proposed`, `cancelled`, and cross-final (`completed ↔ no_show`). `pending`/`proposed` therefore cannot be completed directly; they must first become `confirmed` via accept_booking / respond_to_proposal (0029).
- **Time check:** compares to `starts_at`, not `ends_at` — a visit can be marked complete from its first minute. No upper age bound: any past confirmed booking, however old, is completable.
- **For a manual booking:** `confirmed` from insert (L328), so it is completable as soon as its start passes.

```sql
-- L258
update public.bookings set status = p_status where public.bookings.id = p_booking_id;
```
- **What:** the write. WHERE clause filters on id only.
- **Assumes:** row still `confirmed` — nothing found that enforces it at write time. Under READ COMMITTED, a concurrent transaction that changed the row (e.g. a cancel, or expire/decline paths) between L238 and L258 is waited on and then overwritten, because the re-evaluated WHERE (`id = ...`) still matches.
- **Establishes:** status = `p_status`.
- **Triggers:** BEFORE INSERT trigger does not fire. AFTER UPDATE `enqueue_booking_notifications`:
  - 0029 L723-L725: status changed → deletes unsent `booking_reminder` rows for this booking.
  - L726: `new.status = 'confirmed'` false → no new reminder.
  - L736-L780: no branch matches `confirmed → completed/no_show` → no client or staff notification.
  - Net: only reminder cleanup.

**Cross-Function Dependencies:**
- Callee: no direct function calls; only the UPDATE and its trigger (above).
- Downstream consumer `create_review` (0020 L8-L46): requires `v_booking.client_id is not distinct from auth.uid()` (L27) and `status = 'completed'` (L30). Consequences that follow structurally:
  - A manual booking (`client_id = null`) is not reviewable by anyone: `null is distinct from v_uid` is true for every non-null uid → P0002 (L27-L28). Direct INSERT into `reviews` is blocked by `reviews_no_direct_insert` (0019 L44). No other review-insert path found.
  - A client booking becomes reviewable by its client only after the business side (owner or master user) calls `complete_booking(..., 'completed')`. The review gate is therefore entirely in business hands; `no_show` permanently prevents a review (L251 blocks no_show → completed).
  - `create_review` does not check booking age or business status; `reviews.booking_id` is unique (0019 L17).
- Callers:
  - Mobile `apps/mobile/src/utils/supabase/business.js` L32-L35 (`completeBooking`); `apps/mobile/src/app/(business-tabs)/calendar.jsx` L114 references the same time rule client-side.
  - `scripts/verify-release.js` L198, L212 (owner path, too-early and success).
  - Any authenticated PostgREST caller (grant 0015 L57).
- Shared state: `bookings.status` — also written by cancel_booking, reschedule_booking, accept_booking, decline_booking, propose_booking_time, respond_to_proposal, expire_booking_requests (pg_cron every minute, 0029 L681). None of these share a lock protocol with complete_booking that was found in this function. `notification_outbox` (reminder deletion via trigger). `reviews` (indirectly unlocked).
- Invariant couplings:
  - "A booking is `completed` only if it was `confirmed` and its start passed" holds for the snapshot read at L238; at write time it depends on no concurrent status change (nothing found).
  - Rating aggregate (`recompute_business_rating`, per ORIENTATION) depends on reviews, which depend on `completed`, which depends on this function's access predicate (owner / `masters.user_id`).

---

**Open Questions:**
- unclear; need to inspect `public.masters` definition (0001 ~L170-L180) for NOT NULL on `business_id` and any CHECK; and whether `authenticated` holds table-level UPDATE on `masters` (Supabase default grants) so that `masters_owner_write` (0022 L94-L96) actually permits direct `user_id`/`business_id` writes.
- unclear; need to inspect `services.duration_min` CHECK and `businesses.buffer_min` NOT NULL/default (0001) — affects L318 and 0029 L123.
- unclear; need to inspect whether cancel_booking / expire_booking_requests / decline / respond lock the row (`FOR UPDATE`) or include a status predicate in their UPDATE, to determine which interleavings with complete_booking L238→L258 are possible.
- unclear; does push-dispatch (supabase/functions/push-dispatch/index.ts) bound or escape `title/body` lengths? `client_name` reaches the body unbounded (0029 L698, L711).
- unclear; whether the function owner of these SECURITY DEFINER functions has BYPASSRLS / is table owner (assumed from Supabase `postgres` role); assert_slot_bookable's busy SELECT (0029 L118-L131) depends on seeing all bookings, not only RLS-visible ones.
- unclear; whether any UI or RPC lets the owner of a suspended business continue to call complete_booking intentionally (no `business_is_bookable` check at L243-L256) — design intent not documented in 0022 L220.
