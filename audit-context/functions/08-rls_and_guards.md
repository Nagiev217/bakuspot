# 08 — Row-level security layer, guard triggers, signup trigger, RLS helpers

Scope: the net RLS policy set after migrations 0001→0030 for profiles, businesses, business_members, services,
masters, service_masters, master_schedule, master_exceptions, master_exception_intervals, bookings, favorites,
categories, notification_outbox; the guard triggers `prevent_profile_privilege_escalation` (last def 0017) and
`prevent_business_self_escalation` (last def 0024); signup trigger `handle_new_user` (only def 0001); helpers
`is_business_member` (0001), `is_business_owner`, `staff_master_id`, `is_platform_admin` (0022),
`business_is_bookable` (last def 0024).

File abbreviations: `M01` = `supabase/migrations/0001_init.sql`, `M17` = `0017_rls_hardening.sql`,
`M22` = `0022_admin_staff_subscription.sql`, `M24` = `0024_salon_onboarding.sql`, etc.

---

## Baseline facts that every policy below rests on

- **No table-level GRANT/REVOKE exists in any migration.** `grep -iE "^\s*(grant|revoke)"` over all migrations
  returns only `on function` statements (M02 L52-53 … M30 L18-45). Table privileges are therefore Supabase's
  defaults; M14 L4-7 states that anon holds table-level SELECT on the public schema by default. Consequence:
  there are **no column-level privileges**; every column restriction that exists is implemented by a BEFORE
  UPDATE trigger, never by GRANT.
- **No `FORCE ROW LEVEL SECURITY`** anywhere (grep: no hits). Table owner and `service_role` (BYPASSRLS on
  Supabase) are not subject to these policies; SECURITY DEFINER functions owned by `postgres` bypass them too.
- PostgREST exposes schemas `public`, `graphql_public` only (`supabase/config.toml` L13). No `db_pre_request`,
  no `ALTER ROLE … SET` in repo (grep: no hits).
- RLS semantics used below: for a command with no applicable policy, access is denied. A policy with `USING`
  and no `WITH CHECK` uses the `USING` expression as the check for UPDATE/INSERT. `FOR ALL` policies apply to
  SELECT as well (OR-combined with other SELECT policies).
- `auth.uid()` is NULL for anon; every `auth.uid() = x` comparison is then NULL (false).

---

## Net policy set per table

### profiles (RLS on: M01 L27)
| Policy | Cmd | Expression | Source |
|---|---|---|---|
| profiles_select_own | SELECT | `auth.uid() = id` | M01 L29-30 |
| profiles_update_own | UPDATE | USING `auth.uid() = id` (no WITH CHECK → same expr checks new row) | M01 L32-33 |
| profiles_admin_read | SELECT | `public.is_platform_admin()` | M22 L81-82 |

No INSERT policy, no DELETE policy, no admin UPDATE policy. Never dropped later (grep of `drop policy`).

- SELECT: a user reads only their own row; platform admin reads all rows (all columns incl. `phone`,
  `fcm_token`, `role`, `business_id`). anon reads nothing (auth.uid() NULL). Other users' `phone` is not
  readable through `profiles`; it reaches other parties only by denormalization: `create_booking` copies
  `p.name, p.phone` into `bookings.client_name/client_phone` (M10 L56; M29 L297), which bookings SELECT then
  exposes to the owner/staff (below). `admin_list_businesses` returns owner phone/email to admins (M24 L259-266).
- UPDATE: only own row (USING), and the new row must still satisfy `auth.uid() = id` so `id` cannot move. All
  columns are writable at the privilege layer; the only column filter is trigger
  `prevent_profile_privilege_escalation` (analysed below), which blocks `role`, `business_id`, `phone_verified`.
  Columns writable by the owner of the row with no guard: `name`, `phone`, `lang` (CHECK az/ru/en, M01 L20),
  `fcm_token`, `created_at`, `must_change_password` (added M22 L15; not referenced by the guard M17 L21-35).
  The client uses exactly this path for `fcm_token` and `name/phone/lang` (`apps/mobile/src/utils/supabase/profile.js`
  L48, L57). `must_change_password` is the gate the client uses to force a password change
  (`apps/mobile/src/app/index.jsx` L20); the server-side writer is `clear_must_change_password` (M22 L568-575),
  but the direct UPDATE path to the same column is open to the row owner (M01 L32-33 + M17 L21-35 not covering it).
- A user cannot update another user's profile by any policy (USING is `auth.uid() = id`).

### businesses (RLS on: M01 L131)
| Policy | Cmd | Expression | Source |
|---|---|---|---|
| businesses_public_read_active | SELECT | `(status='active' and published_at is not null and (paid_until is null or paid_until >= Baku today)) or is_business_member(id) or is_platform_admin()` | M24 L218-226 (replaces M22 L62-68, which replaced M01 L133-134) |
| businesses_owner_write | UPDATE | USING/CHECK `is_business_owner(id)` | M22 L86-88 (replaces M01 businesses_member_write L136-138) |

No INSERT, no DELETE policy. Creation only via SECURITY DEFINER `admin_create_business` (service_role only,
M30 L19) and `create_business` (EXECUTE revoked from authenticated M22 L582 and anon M30 L29).

- SELECT: anon/any user sees catalog rows meeting the published/active/paid predicate. Members (any
  `business_members` row, any role) see their business regardless of status/publish/subscription. Admin sees all.
  Note: the owner path is via `is_business_member`, not `owner_id` — the owner's visibility of an unpublished
  business depends on the owner having a `business_members` row (written by admin_create_business M22 L422).
- UPDATE: only the owner (`businesses.owner_id = auth.uid()`). All columns writable at the privilege layer
  except those guarded by `prevent_business_self_escalation`: `status`, `owner_id`, `paid_until`,
  `published_at` (last one exempt for `auth.role()='service_role'`). Unguarded owner-writable columns include
  `name, category_id, description, logo_url, city, district, address, phone, slot_step_min, buffer_min,
  cancel_window_hours, created_at, rating_avg, review_count` (columns from M01 L94-110, M19 L124-125).
  `rating_avg/review_count` are normally maintained by `recompute_business_rating` (M19 L127-145), which is
  not SECURITY DEFINER (M19 L127: `language plpgsql as`), so it runs under the reviewing client's RLS on
  businesses.

### business_members (RLS on: M01 L140)
| Policy | Cmd | Expression | Source |
|---|---|---|---|
| business_members_read_own_business | SELECT | `is_business_member(business_id)` | M01 L141-142 |
| business_members_owner_insert | INSERT | CHECK `exists(select 1 from businesses b where b.id = business_id and b.owner_id = auth.uid())` | M17 L59-62 |
| business_members_owner_delete | DELETE | USING same exists(...) `and user_id <> auth.uid()` | M17 L64-68 |

No UPDATE policy. Column `role text default 'staff' check in ('owner','staff')` added M22 L17.

- INSERT: the WITH CHECK constrains only `business_id` (must be a business the caller owns). `user_id` is
  unconstrained beyond the FK to profiles (M01 L117), and `role` is unconstrained beyond its CHECK (M22 L17).
  An owner can therefore insert any existing profile id with role `'owner'` or `'staff'`. Nothing found that
  requires the inserted user to be linked to a master or to consent.
- The `exists` subquery in the INSERT/DELETE policies reads `businesses` under the caller's RLS (it is not in a
  definer function), so it sees the owner's business only if the business is publicly visible or the caller
  is a member (M24 L219-226).
- `business_members.role` is never read by any authorization predicate. grep for `role = 'owner'`/`bm.role`
  finds only writes (M22 L18, L422, L452). `is_business_member` (M01 L123-129) tests row existence only.
  Effect of an inserted row for the target user: `is_business_member(b)` becomes true, which grants
  (a) SELECT on that business regardless of status/publish/paid (M24 L224), (b) SELECT on all
  `business_members` rows of that business (M01 L141-142), (c) SELECT on that business's `business_photos`
  through the businesses-RLS-dependent `business_photos_read` (M24 L53-54), (d) the access check in
  `business_setup_status` (M24 L127). It does **not** widen bookings reads: since M22 L72-79 the bookings
  SELECT policy uses `is_business_owner` / `staff_master_id`, not `is_business_member`. It does not grant any
  write (all write policies use `is_business_owner` since M22 L86-136).
- DELETE: owner may delete any membership row of their business except their own (M17 L67). A non-owner
  member has no policy to delete their own row.

### services (RLS on: M01 L173)
| Policy | Cmd | Expression | Source |
|---|---|---|---|
| services_public_read | SELECT | `true` | M01 L174 |
| services_owner_write | ALL | USING/CHECK `is_business_owner(business_id)` | M22 L90-92 |

- SELECT `true`: anon and everyone read every service row, including `active=false` and services of
  blocked / unpublished / subscription-expired businesses. Nothing found joins visibility to the business's
  catalog predicate.
- Write: owner of the row's business; WITH CHECK keeps `business_id` within businesses the caller owns. All
  columns (`name, price, duration_min, active`) writable.

### masters (RLS on: M01 L178)
| Policy | Cmd | Expression | Source |
|---|---|---|---|
| masters_public_read | SELECT | `true` | M01 L179 |
| masters_owner_write | ALL | USING/CHECK `is_business_owner(business_id)` | M22 L94-96 |

- SELECT `true`: all rows and all columns to anon, including `user_id` (profile id of the linked staff
  account, M01 L158), `active=false` masters, masters of non-catalog businesses, `bio/specialty/
  experience_years` (M26 L9-10, M28 L8-10).
- Write: owner. WITH CHECK constrains `business_id` only. `user_id` is unconstrained beyond FK to profiles;
  there is no UNIQUE on `masters.user_id` (grep: none) and no trigger on masters (grep of `create trigger`:
  none). The owner can therefore set `masters.user_id` to any profile id through the table API, bypassing
  `link_staff` (M22 L438-460, service_role only). Downstream readers keyed on `masters.user_id`:
  `staff_master_id` (M22 L41-46) → bookings SELECT (M22 L77); `update_my_master_profile` (M28 L32);
  storage `photos_master_write` (M27 L15, L23); `require_booking_access` (M22 L213); `complete_booking`
  (M22 L244); `create_manual_booking` (M22 L293); notification fan-out (M22 L371).
  Staff's own direct write to masters is not permitted (no policy); staff edits go through
  `update_my_master_profile`.

### service_masters (RLS on: M01 L183)
| Policy | Cmd | Expression | Source |
|---|---|---|---|
| service_masters_public_read | SELECT | `true` | M01 L184 |
| service_masters_owner_write | ALL | USING/CHECK `exists(services s where s.id=service_id and is_business_owner(s.business_id))` | M22 L98-104 |

- Write check covers only the service side. `master_id` is constrained only by FK (M01 L169); nothing found
  requires the master to belong to the same business as the service.

### master_schedule / master_exceptions / master_exception_intervals (RLS on: M01 L215, L222, L229)
| Policy | Cmd | Expression | Source |
|---|---|---|---|
| *_public_read | SELECT | `true` | M01 L216, L223, L230 |
| master_schedule_owner_write | ALL | via masters m: `is_business_owner(m.business_id)` | M22 L106-112 |
| master_exceptions_owner_write | ALL | same | M22 L114-120 |
| master_exception_intervals_owner_write | ALL | via exceptions→masters `is_business_owner` | M22 L122-136 |

- Public read of all schedules/exceptions for all masters of all businesses (anon included).
- The `exists` subqueries over `masters`/`master_exceptions` run under caller RLS; masters/exceptions are
  `using (true)` for SELECT, so they always resolve.

### bookings (RLS on: M01 L273)
| Policy | Cmd | Expression | Source |
|---|---|---|---|
| bookings_read_own_or_business | SELECT | `auth.uid()=client_id or is_business_owner(business_id) or master_id = staff_master_id(business_id) or is_platform_admin()` | M22 L72-79 (replaces M01 L275-276) |
| bookings_no_direct_write | INSERT | CHECK `false` | M01 L280 |
| bookings_no_direct_update | UPDATE | USING `false` | M01 L281 |

No DELETE policy → denied. All writes are via SECURITY DEFINER RPCs.
- Client: own rows (all columns incl. `client_phone` they supplied/denormalized).
- Owner: all rows of their businesses (incl. `client_name`, `client_phone` of other users).
- Staff: rows where `master_id = staff_master_id(business_id)`. For a non-staff caller `staff_master_id`
  returns NULL → `master_id = NULL` is NULL → false. `staff_master_id` returns one master (LIMIT 1, no ORDER
  BY, M22 L45) per business; a user linked to two masters of the same business sees bookings of an
  arbitrary one of them per evaluation.
- Admin: all.
- anon: none.

### favorites (RLS on: M09 L11)
| Policy | Cmd | Expression | Source |
|---|---|---|---|
| favorites_own_read | SELECT | `user_id = auth.uid()` | M09 L13-14 |
| favorites_own_insert | INSERT | CHECK `user_id = auth.uid()` | M09 L16-17 |
| favorites_own_delete | DELETE | `user_id = auth.uid()` | M09 L19-20 |

No UPDATE. `business_id` constrained only by FK (M09 L6); FK checks bypass RLS, so any business id (including
non-catalog ones) is insertable; a failing FK distinguishes existing from non-existing business ids.

### categories (RLS on: M01 L88)
`categories_public_read` SELECT `true` (M01 L89). No write policies (M01 L90 comment: service role only).

### notification_outbox (RLS on: M18 L44)
No policies at all. anon/authenticated: no SELECT/INSERT/UPDATE/DELETE. Writers: SECURITY DEFINER trigger
`enqueue_booking_notifications` (M22 L341-386, latest-def question out of scope) and service_role
`push-dispatch`.

---

## `prevent_profile_privilege_escalation` in supabase/migrations/0017_rls_hardening.sql (L21-L35)

**Purpose:** Column filter for `profiles` UPDATEs: the only thing that keeps a row owner (who has an unrestricted
UPDATE policy, M01 L32-33) from changing their own `role`, `business_id`, `phone_verified`.

**Inputs & Assumptions:**
- `NEW`, `OLD` (profiles rows). Trust: NEW is caller-controlled on the direct PostgREST path.
- Implicit: session GUC `bookspot.bypass_role_guard`.
- Not SECURITY DEFINER (L22: `language plpgsql as`), runs as the invoking role.
- Bound by trigger `profiles_no_self_promotion` BEFORE UPDATE FOR EACH ROW (M01 L53-55). Not redefined after
  M17 (grep). No INSERT trigger: rows created by `handle_new_user` are not filtered (not needed — see below).

**Outputs & Effects:** returns NEW (allow) or raises (abort statement).

**Block-by-Block:**
```sql
-- L24-26
if current_setting('bookspot.bypass_role_guard', true) = 'on' then
  return new;
end if;
```
- **What:** total bypass when GUC equals exactly `'on'`.
- **Why here:** first, so SECURITY DEFINER writers skip every check.
- **Assumes:** only trusted code can set the GUC to `'on'` in the current transaction/session. Established by:
  no exposed function passes user input to `set_config` (all calls use the literal `'on'` or a value read back
  from `current_setting`: M02 L45, M11 L22, M22 L424/455/477/501/553, M24 L85/95/206, M25 L37); `set_config`
  itself lives in `pg_catalog`, outside the exposed schemas (`config.toml` L13). Whether no other surface
  (pg_graphql, extensions installed into `public`) can set an arbitrary GUC: nothing found in repo either way.
- `missing_ok=true` → NULL when unset → NULL = 'on' is NULL → falls through.

```sql
-- L27-29
if new.role <> old.role or new.business_id is distinct from old.business_id then raise ...
```
- `role` is NOT NULL (M01 L21) so `<>` is total. `business_id` nullable, compared null-safely.

```sql
-- L30-32
if new.phone_verified <> old.phone_verified then raise ...
```
- NOT NULL column (M01 L19).

- **Not covered:** `must_change_password` (M22 L15), `name`, `phone`, `lang`, `fcm_token`, `created_at`, `id`
  (id pinned by policy WITH CHECK instead).

**Cross-Function Dependencies:**
- Callers: every UPDATE on profiles. Bypass-setting writers: `create_business` (M02 L45-46),
  `admin_unlink_business` (M11 L22-23), `admin_create_business` (M22 L424-427), `link_staff` (M22 L455-458),
  `set_platform_admin` (M22 L553-556). All of these except create_business are service_role-only (M30 L18-21);
  create_business has no EXECUTE for anon/authenticated (M22 L582, M30 L29).
- `manage-accounts` updates `must_change_password` with service_role (`index.ts` L144) — not guarded anyway.
- Invariant coupling: `is_platform_admin` (role='admin'), `manage-accounts` `requireAdmin` (`index.ts` L58,
  reads profiles.role), `delete_my_account` (M13 L37-42) all trust `profiles.role`, which this trigger is the
  only direct-write protection for.

---

## `prevent_business_self_escalation` in supabase/migrations/0024_salon_onboarding.sql (L20-L34)

**Purpose:** column filter for owner UPDATEs on businesses (`businesses_owner_write`, M22 L87-88): protects
`status`, `owner_id`, `paid_until`, `published_at`.

**Inputs & Assumptions:** NEW/OLD businesses rows; GUC; `auth.role()` (Supabase black box, derived from the
PostgREST-verified JWT). Not SECURITY DEFINER (L21). Trigger `businesses_no_self_status_change` BEFORE UPDATE
FOR EACH ROW (M17 L50-52). Previous defs M17 L37-48, M22 L170-181 superseded.

**Block-by-Block:**
```sql
-- L23-25  bypass on GUC = 'on' (same as profiles guard)
-- L26-28
if new.status <> old.status or new.owner_id <> old.owner_id or new.paid_until is distinct from old.paid_until then raise
```
- `status` and `owner_id` are NOT NULL (M01 L96, L105) so `<>` is total; `paid_until` nullable, null-safe.
```sql
-- L29-31
if new.published_at is distinct from old.published_at and coalesce(auth.role(), '') <> 'service_role' then raise
```
- **Assumes:** `auth.role()` reflects a verified JWT. Established by Supabase/PostgREST (black box);
  `auth.role()` reads request.jwt.* GUCs set by PostgREST.
- Not covered: every other column (listed above under businesses UPDATE), including `rating_avg`,
  `review_count`, `logo_url`, `id`.

**Bypass setters touching businesses:** `admin_set_subscription` (M22 L477-478), `admin_set_business_status`
(M22 L501-502), `publish_business` (M25 L37-38, latest), `sync_business_cover` (M24 L83-95, saves & restores
prior value), migration backfill with session-scope `false` (M24 L14-16, turned `'off'` at L16).

---

## The GUC `bookspot.bypass_role_guard`

- Every runtime `set_config` call uses `is_local = true` (M02 L45, M11 L22, M22 L424, L455, L477, L501, L553,
  M24 L85, L95, L206, M25 L37). The only `false` (session) uses are in migration M24 L14 and L16, which set
  `'on'` then `'off'` in the migration session.
- `is_local=true` means "until end of the current transaction", not "until end of the function". No function
  that sets it uses a `SET bookspot.bypass_role_guard` clause in its header and none resets it on exit except
  `sync_business_cover` (M24 L95). Thus after any of those RPCs runs `set_config`, every subsequent statement
  and trigger in the same transaction sees `'on'`. In a PostgREST request the RPC is the whole transaction, so
  the window covers the rest of that function body and the triggers its statements fire. Ordering inside
  functions: `link_staff` performs the business_members INSERT and masters UPDATE before setting it
  (M22 L452-455); `admin_create_business` likewise (M22 L418-424).
- `sync_business_cover` (M24 L79-98) runs as a trigger on owner-driven `business_photos` writes (M24 L100-102),
  sets `'on'` (L85), updates only `logo_url` (L86-93), then restores the captured prior value (L95). Prior value
  is `coalesce(current_setting(...,true),'')`, so an unset GUC is restored to `''` (not `'on'`).
- Can an ordinary caller set it? Paths examined: (1) direct `set_config` — in `pg_catalog`, not exposed
  (`config.toml` L13); (2) any public function that takes text and forwards it to `set_config` — none found
  (all call sites above use literals); (3) PostgREST `request.*` settings — PostgREST writes only GUCs under
  `request.` (headers, cookies, jwt claims, method, path), a different namespace; (4) role-level defaults —
  no `ALTER ROLE … SET` in repo. Nothing found that lets anon/authenticated set it. The custom GUC is a plain
  placeholder (no extension owns the `bookspot.` prefix), which Postgres lets any role set if they can execute
  `set_config` — the protection is purely the absence of an exposed path.

---

## `handle_new_user` in supabase/migrations/0001_init.sql (L59-L71)

**Purpose:** creates the `profiles` row for each new `auth.users` row. Only definition (grep). Trigger
`on_auth_user_created` AFTER INSERT ON auth.users (L73-75).

**Inputs:** `NEW.raw_user_meta_data` — fully caller-controlled at `supabase.auth.signUp({options:{data}})`
(untrusted); also set by `manage-accounts` `createUser` with `{name, phone, lang:'ru'}` (`index.ts` L73).

**Block:**
```sql
-- L62-68
insert into public.profiles (id, name, phone, lang)
values (new.id, coalesce(meta->>'name',''), meta->>'phone', coalesce(meta->>'lang','ru'));
```
- Reads only `name`, `phone`, `lang`. `role`, `business_id`, `phone_verified`, `must_change_password`, `fcm_token`
  take column defaults: `'client'` (L21), NULL (L22), false (L19), false (M22 L15), NULL.
- A signup cannot choose role/business_id/phone_verified through this trigger. It can choose an arbitrary
  unverified `phone` and `name`. A `lang` outside ('az','ru','en') violates CHECK (L20) and aborts the
  auth.users INSERT.
- SECURITY DEFINER with `search_path = public` (L60); fires only on INSERT, so later `auth.updateUser({data})`
  metadata edits never reach profiles.
- Users have no INSERT policy on profiles (above), so this trigger is the only profile-creation path.

---

## Helpers

### `is_business_member(target_business_id)` — M01 L123-129
`security definer stable`, `search_path=public`. `exists(business_members where business_id = arg and
user_id = auth.uid())`. Ignores `business_members.role`. anon → false. Definer status means it reads
business_members without RLS, avoiding recursion in the business_members SELECT policy (M01 L142).
Callers: businesses SELECT (M24 L224), business_members SELECT (M01 L142), `business_setup_status` (M24 L127).
EXECUTE: anon + authenticated (ORIENTATION L32; not in M30's revoke list).

### `is_business_owner(target_business_id)` — M22 L35-38
Definer, stable. `exists(businesses where id = arg and owner_id = auth.uid())`. Ownership is determined
solely by `businesses.owner_id`, which is guard-protected (M24 L26). Used by all write policies, bookings
SELECT, `publish_business`, storage policies.

### `staff_master_id(target_business_id)` — M22 L41-46
Definer, stable. `select m.id from masters m where m.business_id = arg and m.user_id = auth.uid() limit 1`.
Depends entirely on `masters.user_id`, which is writable by the business owner via `masters_owner_write`
(M22 L95-96) and by `link_staff` (M22 L453); no uniqueness on `user_id`; LIMIT 1 without ORDER BY.
Does not consult `business_members` or `profiles.role`.

### `is_platform_admin()` — M22 L30-33
Definer, stable. `exists(profiles where id = auth.uid() and role = 'admin')`. Rests on the profiles guard
(M17 L27) and on `set_platform_admin` being service_role-only (M30 L18).

### `business_is_bookable(target_business_id)` — M24 L228-237 (latest)
Definer, stable. `status='active' and published_at is not null and (paid_until is null or paid_until >=
Baku today)`. Used by trigger `require_bookable_business` (M22 L186-198, BEFORE INSERT on bookings).
Callable via RPC by anon/authenticated for any business id; returns a boolean about businesses whose row the
caller may not be able to SELECT (definer bypasses businesses RLS).

---

## Actor matrix (net)

| Table | anon | client | staff (member + masters.user_id) | owner | admin |
|---|---|---|---|---|---|
| profiles | — | R/U own (U: not role/business_id/phone_verified) | same | same | R all; U own |
| businesses | R catalog | R catalog | R catalog + own biz | R catalog + own (via membership); U own (guarded cols) | R all |
| business_members | — | — (R if added as member) | R own biz rows | R; I any user_id/role into own biz; D others | — |
| services / masters / service_masters / schedule tables | R all | R all | R all | R all; ALL own biz | R all |
| bookings | — | R own | R own-master rows + own client rows | R all own biz | R all |
| favorites | — | R/I/D own | same | same | same |
| categories | R | R | R | R | R |
| notification_outbox | — | — | — | — | — |

(R=SELECT, U=UPDATE, I=INSERT, D=DELETE; admin write paths are RPC-only.)

---

## Open Questions
- Whether `btree_gist`/`pgcrypto` were installed into `public` (M01 L7-8 have no `schema` clause) and thus
  expose extra callable functions via PostgREST; unclear; need live `pg_proc` listing for `public`.
- Whether pg_graphql (`graphql_public`) offers any path to `set_config` or to functions not exposed via
  PostgREST; unclear; need live inspection.
- Whether an owner can change `businesses.id` through `businesses_owner_write`: WITH CHECK `is_business_owner(id)`
  evaluates the new id against a stable snapshot; FK `business_members.business_id` (M01 L116, NO ACTION on
  update) would reject it while a membership row exists. Unclear; need a live test.
- Whether the owner's own `business_members` row always exists for every business (owner visibility of an
  unpublished business and the INSERT/DELETE policy subqueries depend on it, M24 L224, M17 L61); rows created
  before M22 rely on M02 L43; need live data check.
- Latest definition of `enqueue_booking_notifications` (writer to notification_outbox) is in 0029, not analysed here.
- How the client reacts when `must_change_password` is cleared via direct UPDATE rather than
  `clear_must_change_password`; out of scope (client gating, `apps/mobile/src/app/index.jsx` L20).
