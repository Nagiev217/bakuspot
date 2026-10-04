# Booking-request state machine — `supabase/migrations/0029_booking_requests.sql`

Scope: `require_booking_staff` (L471-L486), `accept_booking` (L488-L522), `decline_booking` (L524-L550),
`propose_booking_time` (L555-L612), `respond_to_proposal` (L615-L648), `expire_booking_requests` (L651-L666),
plus the AFTER UPDATE trigger body `enqueue_booking_notifications` (L689-L816) that every transition fires.
All six are their last definition (0029 is the only migration defining them; 0030 changes grants only,
0030 L22, L25, L30-L33). Sibling transition functions read for the full machine, each at its last definition:
`create_booking` 0029 L248-L336, `reschedule_booking` 0029 L342-L418, `cancel_booking` 0029 L424-L464,
`complete_booking` 0022 L221-L260, `create_manual_booking` 0022 L264-L337, `delete_my_account` 0019 (~L155-L195).
Unless a file is named, line numbers refer to 0029.

---

## 0. The state machine as implemented

### Schema facts the machine rests on

- Status domain: `pending, proposed, confirmed, cancelled, completed, no_show` (L27-L28). The column default is
  still `'confirmed'` from 0001 L255; 0029 changes only the check constraint, not the default.
- New columns: `expires_at`, `requested_starts_at` (nullable, unconstrained), `cancel_reason` constrained to
  `client, business, declined, expired, proposal_declined` (L30-L33). No constraint ties `cancel_reason` to
  `status = 'cancelled'` or `expires_at` to `status in ('pending','proposed')`.
- Overlap guard: `EXCLUDE USING gist (master_id WITH =, during WITH &&) WHERE status in ('pending','proposed','confirmed')`
  (L35-L38). `during` is the generated `tstzrange(starts_at, ends_at, '[)')` (0001 L254). The constraint does
  not include `businesses.buffer_min`; buffer is applied only inside `assert_slot_bookable` (L123).
- Index `bookings_expiring_idx (expires_at) where status in ('pending','proposed')` (L40) serves the cron scan.
- No user-level write path: RLS policies `bookings_no_direct_write` (insert `with check (false)`) and
  `bookings_no_direct_update` (update `using (false)`) (0001 L280-L281). Every transition therefore goes through a
  SECURITY DEFINER function or service_role.
- Triggers on `bookings`: BEFORE INSERT `require_bookable_business` (0022 L196-L198, insert only — UPDATEs are not
  re-checked against subscription/status, comment 0022 L184-L185); AFTER INSERT and AFTER UPDATE
  `enqueue_booking_notifications` (0018 L111-L117; body replaced at 0029 L689-L816).
- `masters.user_id` is nullable with no UNIQUE constraint (0001 L158); `bookings.business_id` and
  `bookings.master_id` are independent FKs (0001 L247-L248) with no constraint that the master belongs to the
  business.

### Transition table (who / from → to / side fields)

| Function | Actor check | From | To | Side fields written | Lock |
|---|---|---|---|---|---|
| `create_booking` | any `auth.uid()` (L275) | (insert) | pending | `expires_at = least(now()+2h, starts_at)` (L326) | none (insert) |
| `create_manual_booking` | owner of p_business_id or user of p_master_id in that business (0022 L292-L295) | (insert) | confirmed | `client_id = null` (0022 L327) | none |
| `accept_booking` | `require_booking_staff` (L505) | pending | confirmed | `expires_at = null` (L520) | `FOR UPDATE` (L501) |
| `accept_booking` | same | confirmed | (no-op return) | — (L507-L509) | `FOR UPDATE` |
| `decline_booking` | `require_booking_staff` (L541) | pending, proposed | cancelled | `cancel_reason='declined'`, `expires_at=null` (L548) | `FOR UPDATE` (L537) |
| `propose_booking_time` | `require_booking_staff` (L580) | pending | proposed | `requested_starts_at=coalesce(requested_starts_at, starts_at)`, `starts_at`, `ends_at`, `expires_at=least(now()+12h, new starts_at)` (L598-L604) | `FOR UPDATE` (L576) |
| `respond_to_proposal(true)` | `client_id = uid` (L632) | proposed | confirmed | `expires_at=null` (L643) | `FOR UPDATE` (L628) |
| `respond_to_proposal(false)` | same | proposed | cancelled | `cancel_reason='proposal_declined'`, `expires_at=null` (L645) | `FOR UPDATE` |
| `expire_booking_requests` | none (grant: service_role L679; cron L681) | pending, proposed with `expires_at <= now()` | cancelled | `cancel_reason='expired'`; `expires_at` left as is (L660-L662) | implicit row lock of UPDATE |
| `reschedule_booking` (client) | `require_booking_access` (L371) and `client_id = uid` (L401) | pending, confirmed | pending | `starts_at`, `ends_at`, `expires_at = least(now()+2h, new starts_at)` (L402-L405) | **none** (L366) |
| `reschedule_booking` (staff/owner) | `require_booking_access` (L371) | pending, confirmed | unchanged | `starts_at`, `ends_at` only (L407-L409) | **none** |
| `cancel_booking` | `require_booking_access` (L444) | pending, proposed, confirmed | cancelled | `cancel_reason = 'client'` if `client_id = uid` else `'business'` (L460-L461); `expires_at` untouched | **none** (L439) |
| `complete_booking` | owner of booking.business_id or user of booking.master_id (0022 L243-L246) | confirmed (and `starts_at <= now()`, 0022 L254) | completed / no_show | — (0022 L258) | **none** (0022 L238) |
| `complete_booking` | same | status already = p_status | (no-op) | 0022 L248-L250 | none |

Terminal states: `cancelled`, `completed`, `no_show` — no function in the set accepts them as a "from" state
(L446, L513/L544/L582/L635, L662, L375, 0022 L251).

`requested_starts_at` is written only at L599. `proposed` is reachable only from `pending` (L582) and leaves
only to `confirmed` or `cancelled` (L643, L645, L548, L460, L661); `reschedule_booking` refuses `proposed`
(L375). So a booking passes through `proposed` at most once per pending episode, but a booking can re-enter
`pending` from `confirmed` via client reschedule (L402-L404), which does not clear `requested_starts_at`. A
second propose on such a row then keeps the first original time via `coalesce` (L599).

The unlocked writers (`reschedule_booking`, `cancel_booking`, `complete_booking`) read the row without
`FOR UPDATE` and then `UPDATE ... WHERE id = p_booking_id` with no status predicate (L402-L409, L459-L462,
0022 L258). Their status precondition is evaluated on a snapshot read; a concurrent locked transition committed
between that read and their UPDATE is overwritten. The locked functions in this file are protected against each
other and against the unlocked writers only in the direction "locked function reads after the unlocked writer
commits" (their `FOR UPDATE` re-reads the latest version under READ COMMITTED).

---

## `require_booking_staff` in supabase/migrations/0029_booking_requests.sql (L471-L486)

**Purpose:** The single authorization gate for the three staff-side transitions (accept, decline, propose).
Raises `42501` unless `p_uid` is the owner of the booking's business or the linked user of the booking's
master.

**Inputs & Assumptions:**
- `p_booking` (`public.bookings` row): the row the caller has already fetched (and locked) — callers pass
  `v_booking` (L505, L541, L580). Trust: trusted *as a value* (it came from the table), but its
  `business_id`/`master_id` are whatever the row holds.
- `p_uid` (uuid): callers pass `auth.uid()` captured at declaration (L495, L531, L562). Trust: established by
  Supabase Auth (black box).
- Implicit: reads `public.businesses.owner_id` (L478) and `public.masters.user_id` (L481).
- Language/attributes: plpgsql, `stable`, `set search_path = public`, **not** SECURITY DEFINER (L472-L475).
  It therefore executes with the privileges of `current_user` at call time. All three callers are
  SECURITY DEFINER (L491, L527, L558), so inside them `current_user` is the function owner; the reads at
  L478/L481 run as that owner, not as the end user.
- EXECUTE: `revoke all ... from public` (L668) and from `anon, authenticated` (0030 L25). The callers still
  invoke it because the privilege check is against the definer role, which owns the function.
- RLS on the reads: `masters` is world-readable (`masters_public_read using (true)`, 0001 L179), so L481 sees
  every row regardless. `businesses` has a restrictive SELECT policy (0022 L63-L68 / 0024 L218), but L478 runs
  as the definer; whether the definer bypasses RLS depends on it being the table owner or having BYPASSRLS. No
  `FORCE ROW LEVEL SECURITY` found in any migration (grep). Owner identity of functions/tables: not declared in
  migrations (no `OWNER TO` found) — see Open Questions.

**Outputs & Effects:** returns void on success; raises `42501` (L484). No writes.

**Block-by-Block:**

```sql
-- L478-L480
if exists (select 1 from public.businesses b where b.id = p_booking.business_id and b.owner_id = p_uid) then
  return;
end if;
```
- **What:** passes if the caller owns the business recorded on the booking.
- **Why here:** owner path first; the owner may answer for any of their masters (header comment L4-L6).
- **Assumes:** `bookings.business_id` equals the business of `bookings.master_id`. Established at insert by
  `create_booking` L285-L288 and `create_manual_booking` 0022 L306-L308. After insert, nothing re-establishes it:
  `masters.business_id` is updatable by an owner under `masters_owner_write` (0022 L95-L96, `using` and
  `with check` both require ownership — so moving requires owning old and new business). No table constraint
  ties the two (0001 L247-L248). Nothing found that keeps them equal after a master row moves.
- **Establishes:** owner-of-booking's-business authority. It does not check that the master belongs to that
  business, nor `businesses.status`/`paid_until`.
- **Depended on by:** L505, L541, L580.

```sql
-- L481-L483
if exists (select 1 from public.masters m where m.id = p_booking.master_id and m.user_id = p_uid) then
  return;
end if;
```
- **What:** passes if the caller is the linked login of the booking's master.
- **Why here:** second path for staff.
- **Assumes:** `masters.user_id = uid` means "this uid is that master's staff login". Writers of
  `masters.user_id`: `link_staff` (0022 L453; service_role only, 0030 L20), `delete_my_account` (0019 nulling),
  manage-accounts `remove_staff` (ORIENTATION), and any owner directly through RLS `masters_owner_write`
  (0022 L95-L96), which constrains `business_id` but not `user_id`. No trigger on `masters` found guarding
  `user_id` (grep of `on public.masters` returned policies only). Whether the owner-written `user_id` must be a
  `business_members` row of that business: nothing found.
- **Establishes:** per-master scoping: staff linked to master A do not pass for a booking whose `master_id` is B
  unless the same uid is also `user_id` of B. Because `masters.user_id` is not UNIQUE (0001 L158), one uid can
  be `user_id` of several masters, including in different businesses.
- **Depended on by:** same callers.

```sql
-- L484
raise exception '...' using errcode = '42501';
```
- No branch checks `p_booking.client_id`. A uid that is both the booking's client and its master's `user_id`
  (or its business owner) passes. The header comment L469-L470 ("not to the client, even if he is staff of
  another salon") is satisfied only in the sense that client identity alone grants nothing; nothing found that
  excludes client = staff of the same master.
- Platform admin (`is_platform_admin`) has no path here.
- Not checked: `business_members` membership/role, `profiles.role`, `masters.active`, business status.

**Cross-Function Dependencies:**
- Callers: `accept_booking` L505, `decline_booking` L541, `propose_booking_time` L580. Each assumes the row passed
  is the locked current row.
- Sibling: `require_booking_access` (0022 L202-L218) is identical plus a `client_id = p_uid` first branch; used by
  `reschedule_booking` L371 and `cancel_booking` L444. `complete_booking` inlines the same two checks
  (0022 L243-L246).
- Shared state: `businesses.owner_id`, `masters.user_id`.

**Open Questions:**
- unclear; need to inspect the live DB: owner role of `require_booking_staff`, its callers, and `businesses`,
  and whether that role has BYPASSRLS — this decides whether L478 is evaluated under the `businesses` SELECT
  policy. (If RLS applied with `current_user` = postgres-owner, it is bypassed as table owner absent FORCE RLS.)
- unclear; need to inspect `apps/mobile` / owner UI and any masters trigger outside migrations: whether an
  owner can write arbitrary `masters.user_id` via PostgREST in practice (policy at 0022 L95-L96 permits it).

---

## `accept_booking` in supabase/migrations/0029_booking_requests.sql (L488-L522)

**Purpose:** Staff/owner confirms a client's pending request; the transition `pending → confirmed`.

**Inputs & Assumptions:**
- `p_booking_id` (uuid): untrusted.
- Implicit: `auth.uid()` (L495); clock `now()` (L516). SECURITY DEFINER (L491). EXECUTE: `authenticated`
  (L674), anon revoked (0030 L30).

**Outputs & Effects:** UPDATE `status='confirmed', expires_at=null` (L520); trigger effects below.

**Block-by-Block:**

```sql
-- L498-L504
if v_uid is null then raise ... '28000'; end if;
select b.* into v_booking from public.bookings b where b.id = p_booking_id for update;
if v_booking.id is null then raise ... 'P0002'; end if;
```
- **What:** requires a session uid; locks the row.
- **Why here:** lock precedes auth and status checks so they see the committed latest version and no other
  locking transaction (decline/propose/respond/expire's UPDATE) interleaves.
- **Assumes:** RLS does not hide the row from the definer (same owner question as above).
- **Establishes:** row lock until commit; `v_booking` is the latest committed version.
- Existence is revealed before authorization: `P0002` for missing ids vs `42501` for existing ones
  (L502-L505). Structural fact; booking ids are uuids.

```sql
-- L505
perform public.require_booking_staff(v_booking, v_uid);
```
- **Establishes:** caller is owner of `v_booking.business_id` or `user_id` of `v_booking.master_id`.

```sql
-- L507-L518
if v_booking.status = 'confirmed' then return; end if;
if v_booking.status = 'proposed' then raise ... '22023'; end if;
if v_booking.status <> 'pending' then raise ... '22023'; end if;
if v_booking.starts_at <= now() then raise ... '22023'; end if;
```
- **What:** idempotent on confirmed; refuses proposed (client must answer) and terminal states; refuses past
  start.
- **Assumes:** an unexpired request is one whose `expires_at > now()`. Nothing found: `expires_at` is not read.
  Since `expires_at = least(created/rescheduled_at + 2h, starts_at)` (L326, L404) and cron runs once a minute
  (L681), a `pending` row with `expires_at <= now() < starts_at` remains acceptable until the cron UPDATE
  commits. For rows where `expires_at = starts_at` the L516 check coincides with expiry.
- **Assumes:** the slot is still valid under current schedule/exceptions. Nothing found: no
  `assert_slot_bookable` call; the overlap is guaranteed only because the row already held the slot under the
  exclusion constraint while `pending` (L38), and confirming does not change `during`.
- Not checked: business status/subscription (`require_bookable_business` is INSERT-only, 0022 L196-L198),
  `masters.active`.

```sql
-- L520
update public.bookings set status = 'confirmed', expires_at = null where id = p_booking_id;
```
- **Establishes:** `confirmed` with `expires_at` null; excluded from cron (L662) and from the expiring index.
- Trigger (L719-L739): status changed → delete unsent reminders and insert a new `booking_reminder` at
  `starts_at - 2h` if `client_id` not null (L723-L733); `pending → confirmed` → client `booking_confirmed`
  (L736-L739, inserted L783-L786). No staff notification.

**Cross-Function Dependencies:**
- `require_booking_staff` (internal) — sole authorization.
- `enqueue_booking_notifications` (internal trigger, SECURITY DEFINER L692) — outbox writes.
- Shared state: `bookings` row (status, expires_at); `notification_outbox`.
- Callers: mobile `apps/mobile/src/utils/supabase/booking.js:91`; `scripts/verify-requests.js:135-175`,
  `scripts/verify-release.js:187`.

**Open Questions:**
- unclear; need to confirm intent: whether acceptance after `expires_at` but before the cron tick is meant to
  succeed (no check at L507-L518).

---

## `decline_booking` in supabase/migrations/0029_booking_requests.sql (L524-L550)

**Purpose:** Staff/owner rejects a pending request or withdraws their own proposal.

**Inputs & Assumptions:** `p_booking_id` untrusted; `auth.uid()` (L531); SECURITY DEFINER (L527); EXECUTE
`authenticated` (L675), anon revoked (0030 L31).

**Block-by-Block:**

```sql
-- L534-L541
-- uid not null; select ... for update; not found → P0002; require_booking_staff
```
- Same structure and guarantees as accept L498-L505.

```sql
-- L544-L546
if v_booking.status not in ('pending', 'proposed') then raise ... '22023'; end if;
```
- **What:** allows pending and proposed.
- **Assumes:** nothing about time — no `starts_at` or `expires_at` check. A past or expired-but-not-yet-swept
  row in pending/proposed can be declined.

```sql
-- L548
update public.bookings set status = 'cancelled', cancel_reason = 'declined', expires_at = null where id = p_booking_id;
```
- **Establishes:** terminal `cancelled`; releases the slot (exclusion predicate L38 no longer matches).
- Trigger: status changed → delete unsent reminders (L723-L725), no new reminder; `cancel_reason='declined'` →
  client `booking_declined` (L752-L755). For a `proposed` row, `v_when` is the proposed time (L696 uses
  `new.starts_at`, which propose already rewrote).
- `requested_starts_at` is left as written by a prior propose.

**Cross-Function Dependencies:** as accept. Caller: `booking.js:96`.

**Open Questions:** none beyond the shared owner/RLS question.

---

## `propose_booking_time` in supabase/migrations/0029_booking_requests.sql (L555-L612)

**Purpose:** Staff/owner moves a pending request to a different time and hands the decision to the client.
It is the only staff-side function that rewrites `starts_at`/`ends_at` from caller input.

**Inputs & Assumptions:**
- `p_booking_id` (uuid) untrusted; `p_date` (date) untrusted, unbounded (no range check in this function);
  `p_start` (text) untrusted, validated by regex `^([01]\d|2[0-3]):([0-5]\d)$` (L572) → 00:00–23:59.
- Implicit: `auth.uid()` (L562), `now()` (via `assert_slot_bookable` L79 and L603). SECURITY DEFINER (L558).
  EXECUTE `authenticated` (L676), anon revoked (0030 L32).

**Outputs & Effects:** returns `(id, starts_at, ends_at)` (L609-L610); UPDATE of five columns (L598-L604);
trigger effects.

**Block-by-Block:**

```sql
-- L569-L584
-- uid not null; regex; select ... for update; not found → P0002; require_booking_staff; status must be 'pending'
```
- **What:** auth, input format, lock, authorization, state precondition.
- **Establishes:** row locked; caller passes owner/master check; status `pending`. `proposed` rows cannot be
  re-proposed (L582), so one propose per pending episode.

```sql
-- L586-L589
v_start_min := split_part(p_start, ':', 1)::int * 60 + split_part(p_start, ':', 2)::int;
v_duration := extract(epoch from (v_booking.ends_at - v_booking.starts_at))::int / 60;
v_starts_at := public.baku_local_to_utc(p_date, v_start_min);
v_ends_at := v_starts_at + make_interval(mins => v_duration);
```
- **What:** new start = `p_date` local midnight + minutes in `Asia/Baku` (0003 L12-L18, `immutable` SQL);
  duration copied from the current row (integer minutes, truncating division).
- **Assumes:** the stored duration equals the service duration. Established at insert from `services.duration_min`
  (L300, 0022 L318) and preserved by `reschedule_booking` (L391) and here. Not re-read from `services`.
- **Establishes:** `v_ends_at > v_starts_at` iff stored duration ≥ 1 min (0001 L253 check guarantees
  `ends_at > starts_at`, so ≥ 1 minute after truncation only if the original gap was ≥ 60 s; durations come
  from `duration_min > 0`, 0001 L151).

```sql
-- L591-L593
if v_starts_at = v_booking.starts_at then raise ... '22023'; end if;
```
- Only start equality; not compared with `requested_starts_at`.

```sql
-- L595
perform public.assert_slot_bookable(v_booking.master_id, v_booking.service_id, v_starts_at, v_ends_at, p_booking_id);
```
- Callee read in full (L52-L139); `stable`, invoker-rights, so runs as the definer. Paths:
  - L79-L81: `p_starts_at <= now()` → `22023`. Establishes future start. No upper bound on how far in the
    future; `p_date` may be any date.
  - L83-L88: requires `(service_id, master_id)` in `service_masters` → else `P0002`.
  - L90-L92: `v_buffer` from the master's business (`buffer_min not null default 0`, 0001 L107).
  - L94-L99: local day/dow and start/end minute-of-day. `v_end_min` is computed from `p_ends_at`'s local
    time-of-day; if the interval crosses local midnight, `v_end_min < v_start_min` and `int4range(v_start_min,
    v_end_min)` at L135 raises a range-construction error (not `22023`) — the function exits by exception on
    that path too.
  - L101-L116: working intervals from `master_exceptions` (day_off → empty; custom_hours → intervals) else
    weekly `master_schedule`.
  - L118-L131: busy ranges = other bookings of this master in pending/proposed/confirmed on the same local day
    (by `starts_at` date), each extended by `v_buffer`, excluding `p_exclude_booking_id` (this row).
  - L133-L137: requires `[start, end)` ⊆ work − busy, else `22023`.
  - Not checked: `masters.active`, `services.active`, `businesses.status`/`paid_until`, master belonging to
    `bookings.business_id`. No early `return` paths: every path either raises or reaches L138 having checked
    L135.
- **Establishes (on return):** proposed slot is in the future, inside the master's working hours for that day,
  and does not overlap (with buffer) any other active booking of the master as of the statement snapshot.
- **Assumes:** concurrent inserts/updates of other bookings between this check and L598 are caught by the
  exclusion constraint (L36-L38) — which does not include the buffer. Buffer-only conflicts between concurrent
  transactions: nothing found that serializes them.

```sql
-- L597-L607
begin
  update public.bookings b
  set requested_starts_at = coalesce(b.requested_starts_at, b.starts_at),
      starts_at = v_starts_at, ends_at = v_ends_at,
      status = 'proposed',
      expires_at = least(now() + interval '12 hours', v_starts_at)
  where b.id = p_booking_id;
exception when exclusion_violation then
  raise exception '...' using errcode = '23P01';
end;
```
- **What:** moves the hold to the new time immediately (old interval released), records the original start
  once, sets a 12-hour (or until-start) response deadline.
- **Assumes:** `requested_starts_at` is null on the first propose for this request. Nothing clears it: client
  reschedule (L402-L405) and staff reschedule (L407-L409) leave it; so for a row proposed → confirmed → client
  reschedule → pending → proposed again, `coalesce` keeps the first original time rather than the client's
  latest requested time.
- **Establishes:** `status='proposed'`, `expires_at ≤ new starts_at`, `requested_starts_at` non-null.
  Exclusion violation is the only caught error; it is re-raised as `23P01` and the subtransaction rolls back the
  UPDATE (and therefore the trigger's outbox inserts).
- Trigger on `pending → proposed` (L741-L744): client `booking_proposed`, message uses `old.starts_at`
  (L720) as "instead of", not `requested_starts_at`. Status changed → unsent reminders deleted, no reminder
  inserted (status ≠ confirmed, L723-L733).

**Cross-Function Dependencies:**
- `require_booking_staff` (internal): authorization.
- `baku_local_to_utc` (internal, 0003 L12-L18): pure conversion; no validation of `p_date`.
- `assert_slot_bookable` (internal, L52-L139): every validity property of the new time listed above.
- Exclusion constraint (L36-L38): final overlap guard without buffer.
- Trigger `enqueue_booking_notifications`.
- Callers: `booking.js:101`; `verify-requests.js:162-188`.
- Invariant coupling: the proposed time is held against other clients (L38, L129) for up to 12 h
  (L603) or until respond/decline/cancel/expire.

**Open Questions:**
- unclear; need to confirm whether proposals crossing local midnight erroring at L135 with a non-`22023` code
  is reached by the UI (slot pickers).
- unclear; whether `requested_starts_at` is meant to reflect the latest client request on second-cycle proposals
  (coalesce at L599 keeps the first).

---

## `respond_to_proposal` in supabase/migrations/0029_booking_requests.sql (L615-L648)

**Purpose:** The client accepts or rejects the time proposed by staff.

**Inputs & Assumptions:** `p_booking_id` untrusted; `p_accept` boolean untrusted (null → else branch, see below);
`auth.uid()` (L622); SECURITY DEFINER (L618); EXECUTE `authenticated` (L677), anon revoked (0030 L33).

**Block-by-Block:**

```sql
-- L625-L637
-- uid not null; select ... for update; not found → P0002;
if v_booking.client_id is distinct from v_uid then raise ... '42501'; end if;
if v_booking.status <> 'proposed' then raise ... '22023'; end if;
```
- **Establishes:** only the booking's own client (non-null `client_id`) may answer. Rows with `client_id` null
  (manual bookings 0022 L327, or anonymized by `delete_my_account` 0019 L174-L178) cannot be answered; they
  can only leave `proposed` via decline/cancel/expire.
- Staff/owner have no path here; accept refuses proposed (L510-L512).

```sql
-- L639-L646
if p_accept then
  if v_booking.starts_at <= now() then raise ... '22023'; end if;
  update public.bookings set status = 'confirmed', expires_at = null where id = p_booking_id;
else
  update public.bookings set status = 'cancelled', cancel_reason = 'proposal_declined', expires_at = null where id = p_booking_id;
end if;
```
- `p_accept` null: `if null` is false in plpgsql → decline branch. Structural fact.
- **Assumes:** proposal not expired. Nothing found: `expires_at` not read; same cron-gap window as accept.
- **Assumes:** the proposed slot is still valid (schedule unchanged). Nothing found: no re-validation; the slot
  has been held since L598 so overlap is preserved by L38.
- Trigger `proposed → confirmed`: reminder re-created (L723-L733); staff notification "client accepted"
  (L746-L748), outbox type resolves to `proposal_answered` (L791-L795) for owner + master user (L797-L801).
- Trigger `proposal_declined`: reminders deleted; staff notification (L765-L767), type `proposal_answered`.

**Cross-Function Dependencies:** no authorization helper; inline identity check. Callers: `booking.js:85`;
`verify-requests.js:177-189`.

**Open Questions:** none beyond the expiry-gap item.

---

## `expire_booking_requests` in supabase/migrations/0029_booking_requests.sql (L651-L666)

**Purpose:** Cron sweep that cancels unanswered requests and proposals.

**Inputs & Assumptions:**
- No parameters. Implicit: `now()`.
- SECURITY DEFINER (L654). EXECUTE: service_role (L679); revoked from public (L673) and from
  anon/authenticated (0030 L22). Scheduled every minute by `cron.schedule` (L681), which runs as the role that
  created the job.

**Block-by-Block:**

```sql
-- L660-L664
update public.bookings
set status = 'cancelled', cancel_reason = 'expired'
where status in ('pending', 'proposed') and expires_at <= now();
get diagnostics v_count = row_count;
```
- **What:** set-based cancel of all overdue pending/proposed rows.
- **Assumes:** every pending/proposed row has non-null `expires_at`. Writers: create_booking L326,
  client reschedule L404, propose L603. Staff-side reschedule of a pending row (L407-L409) leaves the existing
  `expires_at`, so it stays non-null but may now exceed the new `starts_at`. A pending/proposed row written by any other
  path (e.g. service_role scripts; the column default status is `confirmed`, 0001 L255) with null
  `expires_at` is never swept: `null <= now()` is not true. Nothing found enforcing non-null for these statuses.
- **Concurrency:** the UPDATE takes row locks as it goes. If an `accept`/`decline`/`propose`/`respond` holds
  `FOR UPDATE` on a matching row, the sweep waits and, under READ COMMITTED, re-evaluates the WHERE on the
  committed new version (status now confirmed/cancelled → skipped; or propose's new `expires_at` > now →
  skipped). If the sweep commits first, the locked functions' `FOR UPDATE` returns the cancelled version and
  they raise "closed" (L513, L544, L582, L635). Unlocked writers (`reschedule_booking`, `cancel_booking`) can
  overwrite the sweep's result because they gate on a pre-read status (L375, L446) and update by id only.
- `expires_at` is not nulled (unlike L520, L548, L643, L645).
- Trigger on `cancel_reason='expired'` (L756-L764): from pending → client `booking_declined` "salon did not
  answer"; from proposed → staff notification "client did not answer" (type `proposal_answered`, L794). One
  trigger execution per row in the set.

**Cross-Function Dependencies:** callers: pg_cron (L681), `scripts/verify-requests.js:198` (service_role).
Shared state: `bookings.status/expires_at/cancel_reason`, `notification_outbox`.

**Open Questions:**
- unclear; need to inspect `cron.job` on the live DB: the role the job runs as, and whether it has EXECUTE
  (L679 grants only service_role; the function owner always has it).

---

## `enqueue_booking_notifications` (AFTER UPDATE effects relevant to the machine, L689-L816)

- SECURITY DEFINER (L692): writes `notification_outbox` (RLS on, no policies, 0018 L42-L44) regardless of the
  caller.
- Reminder invariant (L722-L734): whenever status or `starts_at` changes, unsent `booking_reminder` rows are
  deleted; one is re-inserted at `starts_at - 2h` iff the new status is `confirmed` and `client_id` is not null.
  Combined with INSERT path L805-L811, a confirmed client booking has exactly one unsent reminder; a
  non-confirmed booking has none — conditional on every status/time change going through UPDATE on this table
  (true given 0001 L280-L281).
- Branch order (L736-L780) is an `elsif` chain keyed on `(old.status, new.status)`. `confirmed → completed /
  no_show` matches no branch (no message). `cancelled` from any active state dispatches on `cancel_reason`
  (L751-L775); the `else` arm (reason `business`, or null) notifies the client.
- L777-L779: `old ∈ {pending, confirmed} → new = pending` with changed start produces staff text "client
  rescheduled". Staff-side reschedule of a pending row (L407-L409) also satisfies this predicate (status stays
  pending, start changes), so the staff receive the "client rescheduled" message for their own move.
- Staff recipients (L797-L801): `businesses.owner_id` of `new.business_id` ∪ `masters.user_id` of
  `new.master_id` — the same two identities `require_booking_staff` authorizes.
- Staff outbox `type` (L791-L795): INSERT or `new.status='pending'` → `new_booking_business`; cancelled by
  client → `booking_cancelled`; everything else → `proposal_answered` (includes expired-proposal).

---

## Cross-cutting invariants and couplings

1. **Slot hold:** while in pending/proposed/confirmed a booking holds `[starts_at, ends_at)` for its master
   (L38); leaving to cancelled/completed/no_show releases it. Buffer is enforced only by
   `assert_slot_bookable` (L123), which is called on create (L312), reschedule (L396), propose (L595), manual
   create (0022 L320) — not on accept or respond.
2. **Authorization identities:** staff-side = owner(`booking.business_id`) ∪ user(`booking.master_id`)
   (L478-L483); client-side = `booking.client_id` (L632). `require_booking_access` = union of both (0022
   L207-L215).
3. **Expiry:** `expires_at ≤ starts_at` at every writer except staff-side reschedule (L407-L409). Expiry is
   enforced only by the minute cron (L662); none of the four interactive functions reads `expires_at`.
4. **Locking discipline:** the five functions in this file lock or update atomically; `reschedule_booking`,
   `cancel_booking`, `complete_booking` do not lock and update by id only.
5. **No subscription gate on transitions:** `require_bookable_business` fires only BEFORE INSERT (0022 L197);
   accept/propose/respond operate on rows of suspended/expired businesses.

**Open Questions (global):**
- unclear; need to inspect live DB: owner and BYPASSRLS status of the role owning these functions and tables.
- unclear; whether `masters.user_id` writes by owners via RLS (0022 L95-L96) are reachable and intended, given
  they extend `require_booking_staff`'s master branch to any uid the owner chooses (scoped to that owner's
  masters).
- unclear; whether bookings' `business_id` can diverge from `masters.business_id` after a master row is moved by
  an owner of both businesses (no constraint; owner-branch L478 keys on `bookings.business_id`).
