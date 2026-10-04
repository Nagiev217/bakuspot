# `reschedule_booking` / `cancel_booking` — function analysis

All line citations are to `supabase/migrations/0029_booking_requests.sql` unless prefixed with another file
(`0022:` = `0022_admin_staff_subscription.sql`, `0018:` = `0018_push_outbox.sql`, `0003:` =
`0003_availability.sql`, `0001:` = `0001_init.sql`, `0030:` = `0030_fix_function_grants.sql`,
`0005:` = `0005_cancel_reschedule.sql`, `0013:` = `0013_delete_account.sql`).

Both functions are the last definitions (grep of `function public.reschedule_booking(` / `cancel_booking(`
across migrations: last hits are 0029 L342 and L424; 0030 does not redefine them).

---

## `reschedule_booking` in supabase/migrations/0029_booking_requests.sql (L342-L418)

**Purpose:** Moves an existing booking to a new start time on a new or the same Baku-local date, keeping its
master, service, business and duration. Used by both the client who owns the booking and by business-side
users (owner / linked master). For a client it also re-opens the master-confirmation workflow
(`status := 'pending'`, new `expires_at`). It is the only path, besides `propose_booking_time`
(L555-L612), that changes `starts_at`/`ends_at` of an existing row, since direct UPDATE on `bookings` is
denied by RLS (`0001:L281` `bookings_no_direct_update ... using (false)`).

**Inputs & Assumptions:**
- `p_booking_id` (uuid): target booking. Trust: untrusted (any authenticated caller picks it).
- `p_date` (date): Baku-local calendar date of the new slot. Trust: untrusted. No range check in this
  function; the only lower bound is `assert_slot_bookable`'s `p_starts_at <= now()` rejection (L79-L81). No
  upper bound found (no "N days ahead" limit).
- `p_start` (text): `HH:MM`, validated by regex `^([01]\d|2[0-3]):([0-5]\d)$` (L362). Trust: untrusted.
  A NULL `p_start` makes `p_start !~ ...` evaluate to NULL, so the `if` at L362 does not raise; the NULL then
  propagates to `v_start_min` (L388-L390) and `v_starts_at` (L393). It is rejected later only because
  `assert_slot_bookable` builds `int4range(NULL, NULL)` (unbounded) which is not contained in a finite
  `v_free` (L135-L137). Same for NULL `p_date` (`baku_local_to_utc` returns NULL; `v_dow` NULL → no
  `master_schedule` rows → empty `v_work` → L135 raises).
- Implicit: `auth.uid()` (L349) — Supabase Auth black box; caller identity.
- Implicit: executes as the function owner (`security definer`, L345) with `search_path = public` (L346), so
  every read of `bookings`, `businesses`, `masters`, `service_masters`, schedules bypasses RLS.
- Implicit clock: `now()` (transaction start time) in L383, L404, and in `assert_slot_bookable` L79.
- Grants: `0005:L112-L113` revoke from public / grant to authenticated. Per `0030:L6-L8` Supabase default
  privileges also granted EXECUTE directly to `anon`; 0030 does not revoke it for this function
  (0030:L29-L39 list does not include it). The `v_uid is null` check (L359-L361) is the gate for anon.

**Preconditions and what establishes them:**
| Precondition | Established by |
|---|---|
| Caller authenticated | L359-L361 |
| Booking exists | L366-L369 |
| Caller is client, business owner, or the master row's linked user | `require_booking_access` (0022:L202-L218), L371 |
| Status is `pending` or `confirmed` | L375-L377 |
| Client moving a `confirmed` booking is outside cancel window | L381-L386 (client branch only) |
| New slot in the future, inside master working hours, free of other active bookings (+buffer), master still does the service | `assert_slot_bookable` L52-L139, called at L396 |
| No overlap with other active booking of same master | EXCLUDE constraint L35-L38, caught L411-L412 |
| Business is still bookable (active / paid) | nothing found — `require_bookable_business` is `before insert` only (0022:L196-L198) |
| Service is still `active` | nothing found — `assert_slot_bookable` checks only `service_masters` (L83-L88); `create_booking` checks `s.active` (L292) but reschedule does not |
| Booking row unchanged between read (L366) and write (L402-L409) | nothing found — L366 has no `for update`, unlike accept/decline/propose/respond (L501, L537, L576, L628) |

**Outputs & Effects:**
- Returns one row `(id, starts_at, ends_at)` = `(p_booking_id, v_starts_at, v_ends_at)` (L415-L416).
- Client branch (L401-L405): writes `starts_at`, `ends_at`, `status = 'pending'`,
  `expires_at = least(now() + 2h, v_starts_at)`.
- Non-client branch (L406-L409): writes only `starts_at`, `ends_at`. `status`, `expires_at`,
  `requested_starts_at`, `cancel_reason` are left as they were.
- Never written by either branch: `master_id`, `service_id`, `business_id`, `price`, `service_name`,
  `client_id`, `requested_starts_at`. So reschedule cannot move a booking to another master, service or
  business (L402-L409 are the only writes).
- Side effects through the AFTER UPDATE trigger `bookings_notify_after_update` (0018:L115-L117 →
  `enqueue_booking_notifications`, L689-L816): `notification_outbox` rows deleted/inserted (detailed below).
- `during` is a generated column (`0001:L254`) and is recomputed from the new `starts_at/ends_at`, which is
  what the EXCLUDE constraint evaluates.

**Block-by-Block:**

```sql
-- L359-L364
if v_uid is null then raise ... '28000'; end if;
if p_start !~ '^([01]\d|2[0-3]):([0-5]\d)$' then raise ... '22023'; end if;
```
- **What:** auth gate and time-string format gate.
- **Why here:** before any table read.
- **Assumes:** `auth.uid()` reflects the JWT subject.
- **Establishes:** `v_uid` non-null; `p_start` either NULL or a valid 00:00–23:59 string (NULL slips through,
  see Inputs).
- **Depended on by:** L388-L390 integer parsing (cannot overflow: max 23*60+59 = 1439).

```sql
-- L366-L371
select b.* into v_booking from public.bookings b where b.id = p_booking_id;
if v_booking.id is null then raise ... 'P0002'; end if;
perform public.require_booking_access(v_booking, v_uid);
```
- **What:** snapshot the row (no lock) and authorize.
- **Why here:** all later decisions (status, client branch, duration, master/service) read from this snapshot.
- **Assumes:** row not changed concurrently until L402-L409 — nothing found enforcing it.
- **Establishes:** caller ∈ {client of booking, `businesses.owner_id` of `v_booking.business_id`, `masters.user_id`
  of `v_booking.master_id`} (0022:L207-L216).
- **Depended on by:** every following block.

```sql
-- L375-L377
if v_booking.status not in ('pending', 'confirmed') then raise ... end if;
```
- **What:** status gate. `proposed`, `cancelled`, `completed`, `no_show` are rejected for every actor.
- **Establishes:** pre-update status ∈ {pending, confirmed} (as of the L366 snapshot).
- **Depended on by:** trigger branch selection (L736-L780).

```sql
-- L381-L386
if v_booking.client_id = v_uid and v_booking.status = 'confirmed' then
  select biz.cancel_window_hours into v_cancel_window_hours from public.businesses biz where biz.id = v_booking.business_id;
  if now() > v_booking.starts_at - make_interval(hours => v_cancel_window_hours) then raise ... end if;
end if;
```
- **What:** cancel-window check, client + confirmed only.
- **Why here:** before computing the new slot.
- **Assumes:** `cancel_window_hours` is a non-negative sensible integer. Column is `int not null default 4`
  (`0001:L108`) with no CHECK constraint found; it is writable by the owner via `businesses_owner_write`
  (0022:L86-L88), and `prevent_business_self_escalation` guards only `status/owner_id/paid_until`
  (0022:L176). Range of the value: nothing found.
- **Establishes:** for client+confirmed: `now() <= old starts_at - window`. Not applied to: business-side
  actors (any status), client on `pending`.
- **Note:** the window is evaluated against the *old* `starts_at`; the new `v_starts_at` is not checked
  against the window (only against `now()` in L79).
- **Depended on by:** nothing later; it is a pure gate.

```sql
-- L388-L396
v_start_min := hh*60+mm;
v_duration := extract(epoch from (v_booking.ends_at - v_booking.starts_at))::int / 60;
v_starts_at := public.baku_local_to_utc(p_date, v_start_min);
v_ends_at := v_starts_at + make_interval(mins => v_duration);
perform public.assert_slot_bookable(v_booking.master_id, v_booking.service_id, v_starts_at, v_ends_at, p_booking_id);
```
- **What:** compute new interval keeping the *stored* duration (not current `services.duration_min`), then
  validate it.
- **Assumes:** stored duration is a whole number of minutes (true for rows written via
  `make_interval(mins => ...)` at L300, L394, L589; integer division at L391 otherwise truncates).
- **Establishes (via callee):** `v_starts_at > now()`; master still linked to the service; the interval lies
  inside the master's working set for the Baku day of `v_starts_at`, minus other active bookings of that
  master on that same Baku day each extended by `buffer_min`, excluding this booking itself.
- **Depended on by:** the UPDATE; the EXCLUDE constraint is the second, buffer-less check.

```sql
-- L398-L413
begin
  if v_booking.client_id = v_uid then
    update ... set starts_at, ends_at, status = 'pending', expires_at = least(now() + 2h, v_starts_at) where id = p_booking_id;
  else
    update ... set starts_at, ends_at where id = p_booking_id;
  end if;
exception when exclusion_violation then raise ... '23P01';
end;
```
- **What:** branch on actor; write.
- **Assumes:** "not the client" ⇔ "business side". This holds because `require_booking_access` only lets
  three classes through and the first (client) is tested here identically (`client_id = v_uid`).
- **Dual-role caller:** if `v_uid` is both `client_id` and owner/linked master, `client_id = v_uid` wins at
  L381, L401 (and in `require_booking_access` at 0022:L207). Such a caller is treated purely as the client.
- **Client with `client_id` NULL:** manual bookings (`create_manual_booking`) and bookings of deleted accounts
  (`0013:L44-L47` sets `client_id = null`) have NULL `client_id`; `NULL = v_uid` is NULL → not-client
  branch. Only business-side actors pass access for these rows.
- **Business branch on a `pending` booking:** status stays `pending`, `expires_at` stays its old value,
  which was computed as `least(created_or_last_client_move + 2h, old starts_at)` (L326 / L404). After the
  move, `expires_at` is not recomputed relative to the new `starts_at`: if moved earlier,
  `expires_at` can be later than the new `starts_at`; if moved later, `expires_at` may be the old
  `starts_at`. `expire_booking_requests` cancels on `expires_at <= now()` (L660-L662) regardless of
  `starts_at`. Consistency of `expires_at` with the new `starts_at`: nothing found.
- **Business branch on `confirmed`:** stays `confirmed`, no re-confirmation.
- **Client branch on `confirmed`:** booking becomes `pending` again; `requested_starts_at` untouched.
- **Error handling:** only `exclusion_violation` is caught; other errors propagate and roll back.
- **Establishes:** the EXCLUDE constraint (L35-L38) guarantees, at commit, no two rows with same `master_id`,
  overlapping `during`, both status ∈ {pending, proposed, confirmed}.

**Trigger effects (L689-L816) for each branch:**
- `starts_at` always changes or status changes → L723-L734 deletes unsent `booking_reminder` rows for this
  booking and re-inserts one iff new status `confirmed` and `client_id` not null.
  - Business move of `confirmed`: reminder re-created at new `starts_at - 2h` (L726-L733).
  - Client move of `confirmed`: becomes `pending` → reminder deleted, none inserted.
  - Any move of `pending`: reminder deletion (none expected to exist) only.
- Message branch L736-L780:
  - Client move (`pending|confirmed` → `pending`, `starts_at` changed): L777-L779 — staff notified
    "Клиент перенёс запись", type `new_booking_business` (L792).
  - Business move of `pending` (`pending` → `pending`, starts changed): also matches L777 — staff (owner +
    linked master, L797-L801) get the "Клиент перенёс запись" text although the actor was business-side.
    No client notification.
  - Business move of `confirmed` (`confirmed` → `confirmed`): no branch L736-L780 matches → no message to
    the client or staff; only the reminder is moved.
  - Same start time re-submitted by client on `confirmed`: status changes → L723 path; L777 requires
    `starts_at` changed so no staff message.
- Staff recipients are owner of `new.business_id` ∪ `masters.user_id` of `new.master_id` (L797-L801); the
  actor is not excluded from recipients.

**Cross-Function Dependencies:**
- `require_booking_access(record, uuid)` (internal, 0022:L202-L218): plpgsql, **not** `security definer`, no
  `set search_path`, takes a generic `record`. Paths:
  1. `p_booking.client_id = p_uid` → return (L207-L209). NULL client_id → falls through.
  2. `exists businesses where id = p_booking.business_id and owner_id = p_uid` → return (L210-L212).
  3. `exists masters where id = p_booking.master_id and user_id = p_uid` → return (L213-L215). Does **not**
     check that the master belongs to `p_booking.business_id`, nor `business_members` membership, nor
     `profiles.role`.
  4. otherwise raise `42501` (L216).
  It reads the fields from the record passed in; it does not re-read the booking, so its decision is only as
  current as the L366 snapshot. Called from inside a SECURITY DEFINER function it executes with the definer's
  privileges, so RLS on `businesses` / `masters` does not filter it. Platform admin (`is_platform_admin`) is
  not a path — admins without one of the three relations are rejected.
  Trust anchors: `businesses.owner_id` (changes guarded by `prevent_business_self_escalation`, 0022:L176);
  `masters.user_id` — writable by the business owner through `masters_owner_write` (0022:L94-L96, `for all`
  using/with check `is_business_owner(business_id)`); no trigger on `masters` found (grep of `create trigger`
  across migrations) restricting which uid can be placed in `user_id`. Validity of path 3's anchor:
  nothing found beyond owner RLS. Also `masters.business_id` is owner-writable under the same policy, so
  `masters.business_id = bookings.business_id` is not enforced after creation: nothing found.
  Grants: created in 0005 (0005:L7); per 0030:L6-L8 default privileges gave EXECUTE to anon/authenticated;
  never revoked (0030 revokes only `require_booking_staff`, L25). Callable directly via RPC only if PostgREST
  can pass a `record` argument — unclear.
- `assert_slot_bookable(..., p_exclude_booking_id)` (internal, L52-L139): not security definer; called from a
  definer context so reads bypass RLS. All paths:
  - L79 raise if `p_starts_at <= now()`.
  - L83-L88 raise if no `service_masters(service_id, master_id)`.
  - L90-L92 `v_buffer` from master's business; if the master row vanished v_buffer is NULL (FK at
    `0001:L248` prevents that while the booking exists).
  - L94-L99 Baku-local day and minute-of-day for start and end. If `p_ends_at` falls after Baku midnight,
    `v_end_min` < `v_start_min` and `int4range(v_start_min, v_end_min)` at L135 raises a range-bound error
    (a raise, not a pass).
  - L101-L116 working set from `master_exceptions` (`day_off` → empty; `custom_hours` → intervals) else
    weekly `master_schedule`.
  - L118-L131 busy set: active bookings of the master whose *start* is on the same Baku day, minus
    `p_exclude_booking_id`, each extended by `v_buffer` at the end. Bookings starting on the previous day
    are not considered. The candidate interval itself is not extended by buffer.
  - L135 raise unless `[start,end)` ⊆ free.
  Return is void; the only success path is falling through L135. `p_exclude_booking_id = p_booking_id`
  (L396) removes only this booking's own row from busy.
- `baku_local_to_utc(date, int)` (internal, 0003:L12-L18): `(p_date::timestamp + mins) at time zone
  'Asia/Baku'`; immutable SQL; NULL in → NULL out. Minutes ≤ 1439 here so no day rollover.
- EXCLUDE constraint `bookings_master_id_during_excl` (L35-L38): `gist (master_id =, during &&) where status in
  (pending, proposed, confirmed)`; final overlap guard; does not include buffer.
- `require_bookable_business` trigger (0022:L186-L198): `before insert` only — does not fire on this UPDATE.
- `enqueue_booking_notifications` AFTER UPDATE trigger (L689-L816, bound at 0018:L115-L117): SECURITY
  DEFINER; writes `notification_outbox`. Runs in the same transaction; an exception inside it rolls back
  the reschedule.
- Callers: PostgREST RPC from the mobile client `apps/mobile/src/utils/supabase/booking.js:L67-L76`, used
  only by `app/reschedule/[bookingId].jsx` (L93), reached from the client bookings tab
  (`app/(client-tabs)/bookings.jsx:L192`). No business-side screen calls it (grep), but the server permits
  business-side callers. Also `scripts/verify-booking.js:L85`, `scripts/verify-requests.js:L219`.
- Shared state: `bookings` (also written by create_booking L320-L327, accept L520, decline L548, propose
  L598-L604, respond L643/L645, expire L660-L662, complete_booking, create_manual_booking, delete_my_account
  0013:L44); `notification_outbox` (trigger; drained by push-dispatch); reads `businesses.cancel_window_hours`,
  `buffer_min`, `masters`, `service_masters`, `master_schedule`, `master_exceptions(_intervals)`.
- Invariant couplings: the status machine in the 0029 header (L1-L22) says business-created/confirmed
  times need no re-confirmation; reschedule follows that for the business branch (L399-L400 comment). The
  `expires_at` invariant "pending/proposed rows have `expires_at <= starts_at`" (established at L326, L404,
  L603) is maintained by the client branch only.

**Open Questions:**
- Concurrency: reschedule reads without `for update` (L366). If `accept_booking` (L501-L520) confirms the row
  between L366 and L402, the client branch sets it back to `pending`; if `expire_booking_requests` cancels
  it in between, the UPDATE at L402-L409 (WHERE only on id) moves a `cancelled` row — need to confirm
  READ COMMITTED re-evaluation semantics here (WHERE `id = ...` still matches, so the write lands on the
  newer row version).
- unclear whether PostgREST can invoke `require_booking_access(record, uuid)` directly; it has no side
  effects either way.
- Who may set `masters.user_id` besides `link_staff` / manage-accounts — need to inspect masters RLS after
  0022 and `manage-accounts` for constraints on the uid stored.
- Whether a business-side reschedule of a `pending` booking is expected to refresh `expires_at` — design
  intent not stated anywhere found.
- `requested_starts_at` (set by propose, L599) is never cleared; reschedule rejects `proposed` (L375), so it
  persists only on rows that went proposed → confirmed and are later rescheduled — need to check how the
  client renders it.

---

## `cancel_booking` in supabase/migrations/0029_booking_requests.sql (L424-L464)

**Purpose:** Moves an active booking (`pending`, `proposed`, `confirmed`) to `cancelled`, recording who
cancelled in `cancel_reason` (`client` or `business`), which in turn selects the notification recipients in
the trigger (L751-L775). Shared by client and business-side actors.

**Inputs & Assumptions:**
- `p_booking_id` (uuid): untrusted.
- Implicit: `auth.uid()` (L431); `now()` (L454); SECURITY DEFINER with `search_path = public` (L427-L428).
- Grants: `0005:L54-L55` (authenticated); anon via default privileges not revoked by 0030 (same as above);
  L435-L437 is the gate.

**Preconditions:**
| Precondition | Established by |
|---|---|
| Authenticated | L435-L437 |
| Booking exists | L439-L442 |
| Caller is client / owner / linked master | `require_booking_access`, L444 |
| Status ∈ {pending, proposed, confirmed} | L446-L448 |
| Client cancelling `confirmed` is outside window | L452-L457 |
| Booking start is in the future | nothing found — no `starts_at > now()` check on any branch |
| Row unchanged between L439 and L459 | nothing found — no `for update` |

**Outputs & Effects:**
- `update bookings set status = 'cancelled', cancel_reason = case when client_id = v_uid then 'client' else
  'business' end where id = p_booking_id` (L459-L462).
- Not written: `expires_at` (unlike decline L548 / respond L645 which set it NULL), `requested_starts_at`.
  `expire_booking_requests` filters `status in ('pending','proposed')` (L662) and the index is partial on the
  same statuses (L40), so a leftover `expires_at` on a `cancelled` row is not selected.
- Returns void.
- Cancelling frees the slot: the row leaves the EXCLUDE predicate (L38) and the busy queries (L129, L225).

**Block-by-Block:**

```sql
-- L439-L448
select b.* into v_booking ... where b.id = p_booking_id;
...
perform public.require_booking_access(v_booking, v_uid);
if v_booking.status not in ('pending', 'proposed', 'confirmed') then raise ... end if;
```
- Same snapshot/authorization pattern as reschedule. `proposed` is allowed here (unlike reschedule L375), so a
  client can cancel a master's proposal via this function (yielding `cancel_reason = 'client'`, not
  `proposal_declined`), and business-side can withdraw a proposal (yielding `business`, not `declined`).

```sql
-- L452-L457
if v_booking.client_id = v_uid and v_booking.status = 'confirmed' then
  select biz.cancel_window_hours ...;
  if now() > v_booking.starts_at - make_interval(hours => v_cancel_window_hours) then raise ... end if;
end if;
```
- Client + confirmed only. Client may cancel `pending`/`proposed` at any time, including after
  `starts_at` (until the cron expires it, L660-L662). Business-side may cancel any active booking at any
  time, including after `starts_at` (no check found). Same unconstrained `cancel_window_hours` value
  domain as reschedule (`0001:L108`, owner-writable).

```sql
-- L459-L462
update public.bookings set status = 'cancelled',
  cancel_reason = case when v_booking.client_id = v_uid then 'client' else 'business' end
where id = p_booking_id;
```
- `cancel_reason` derives from the L439 snapshot's `client_id`. Dual-role caller (client and owner/master)
  → `client`. `client_id` NULL → `business`.
- The UPDATE has no status predicate. Under a concurrent `expire_booking_requests` / decline that already
  cancelled the row, this write overwrites `cancel_reason` (e.g. `expired` → `client`); the trigger then
  sees `old.status = 'cancelled'` and L750 requires `old.status in (active)`, so no new message; L723 is
  false (status and starts unchanged) so reminders untouched.

**Trigger effects (L689-L816):**
- Status change → L724-L725 deletes unsent `booking_reminder`; none re-inserted (status not confirmed).
- L750-L775 by `cancel_reason`:
  - `client` (L768-L770): staff (owner ∪ linked master, L797-L801) notified, type `booking_cancelled` (L793).
  - `business` (else branch L771-L774): client notified `booking_cancelled` if `client_id` not null (L783).
    Staff not notified.

**Cross-Function Dependencies:**
- `require_booking_access` — as described for reschedule (0022:L202-L218).
- `enqueue_booking_notifications` AFTER UPDATE (0018:L115-L117).
- EXCLUDE (L35-L38) — not engaged (cancel only removes from the predicate).
- `require_bookable_business` — INSERT only; not involved.
- Callers: mobile `booking.js:L61-L64`, used from `app/reschedule/[bookingId].jsx:L121` (client screen);
  `scripts/verify-booking.js:L94,L97`, `scripts/verify-requests.js:L208`.
- Shared state: `bookings.status / cancel_reason`, `notification_outbox`, `businesses.cancel_window_hours`.
- Invariant couplings: `cancel_reason` vocabulary (L33) has five values; this function produces only
  `client`/`business` for all three source statuses, while sibling functions produce `declined`,
  `proposal_declined`, `expired`. The trigger's recipient selection depends on that vocabulary (L751-L775).

**Open Questions:**
- Whether business-side cancellation of past (`starts_at < now()`) `confirmed` bookings is intended as an
  alternative to `complete_booking(..., 'no_show')` — nothing in code restricts it.
- Whether a platform admin is meant to cancel bookings: `require_booking_access` has no admin path
  (0022:L207-L216).
- Lack of `for update` (L439) vs. siblings (L501, L537, L576, L628): intent unclear.
