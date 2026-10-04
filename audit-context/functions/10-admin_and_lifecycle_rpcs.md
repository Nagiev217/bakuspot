# 10 — Platform-admin and salon-lifecycle RPCs

Scope: last definitions of `admin_set_subscription`, `admin_set_business_status`, `admin_list_businesses`,
`set_platform_admin`, `admin_create_business`, `link_staff`, `admin_unlink_business`, `create_business`,
`publish_business`, `business_setup_status`, plus the grants and default-privilege change in
`0030_fix_function_grants.sql`.

Path prefix for all citations: `supabase/migrations/`. Abbreviations: `0022:L474` = line 474 of
`0022_admin_staff_subscription.sql`, and so on.

Last-definition map (from `grep -n "function public.<name>("`):

| Function | Last definition | Identity check inside | Current EXECUTE (non-owner) |
|---|---|---|---|
| `admin_set_subscription(uuid,date)` | 0022:L467-L483 | `is_platform_admin()` 0022:L474 | authenticated (0022:L486); anon revoked 0030:L38 |
| `admin_set_business_status(uuid,text)` | 0022:L488-L507 | `is_platform_admin()` 0022:L495 | authenticated (0022:L510); anon revoked 0030:L39 |
| `admin_list_businesses()` | 0024:L241-L269 (drop + create) | `is_platform_admin()` 0024:L255 | authenticated (0024:L272); anon revoked 0030:L37 |
| `set_platform_admin(uuid,bool)` | 0022:L546-L561 | **none** — grants only | service_role (0022:L564); public/anon/authenticated revoked 0030:L18 |
| `admin_create_business(...)` | 0022:L390-L431 | **none** — grants only | service_role (0022:L434); revoked 0030:L19 |
| `link_staff(uuid,uuid,uuid)` | 0022:L438-L460 | **none** — grants only | service_role (0022:L463); revoked 0030:L20 |
| `admin_unlink_business(uuid)` | 0011:L15-L25 (0022 does not redefine it) | **none** — grants only | service_role (0011:L28); revoked 0030:L21 |
| `create_business(...)` | 0002:L6-L50 | `auth.uid() is not null` 0002:L24 | public revoked 0002:L52; authenticated granted 0002:L53 then revoked 0022:L582; anon revoked 0030:L29 |
| `business_setup_status(uuid)` | 0024:L112-L169 | `is_business_member OR is_platform_admin` 0024:L127 | authenticated (0024:L172); anon revoked 0030:L35 |
| `publish_business(uuid)` | 0025:L5-L42 (create or replace) | `is_business_owner` 0025:L16 | grants inherited from 0024:L213-L214 (see 0030 section); anon revoked 0030:L34 |

Correction to the task framing: `admin_unlink_business` is defined only in 0011; 0022 calls it nowhere and
does not redefine it (grep of `admin_unlink_business` across migrations hits only 0011 and a comment in
0013:L20).

---

## Shared helpers these functions depend on

```sql
-- 0022:L30-L38
create function public.is_platform_admin()
returns boolean language sql security definer stable set search_path = public as $$
  select exists (select 1 from public.profiles where id = auth.uid() and role = 'admin');
$$;
create function public.is_business_owner(target_business_id uuid)
returns boolean language sql security definer stable set search_path = public as $$
  select exists (select 1 from public.businesses where id = target_business_id and owner_id = auth.uid());
$$;
```
- `is_platform_admin` is true iff the caller's `profiles.role = 'admin'` (0022:L32). With no JWT
  (`auth.uid()` null — anon, or a service_role key with no user), it returns false. So the three
  `admin_set_*`/`admin_list_*` RPCs cannot be used by a bare service_role client; scripts call them through
  an admin user's session (`scripts/verify-admin.js:183`, `verify-onboarding.js:92`).
- `is_business_owner` reads `businesses.owner_id` (0022:L37), not `business_members.role`.
- `is_business_member` (0001:L123-L129) reads `business_members` rows only. Nothing in the schema ties a
  `business_members` row to `profiles.business_id` or to `businesses.owner_id`.
- `profiles.role` is only the source for `is_platform_admin`. `profiles.role` value `'admin'` was added in
  0021:L5.

### Guard triggers and the GUC

```sql
-- 0017:L21-L35 (last definition of prevent_profile_privilege_escalation)
if current_setting('bookspot.bypass_role_guard', true) = 'on' then return new; end if;
if new.role <> old.role or new.business_id is distinct from old.business_id then raise ...
if new.phone_verified <> old.phone_verified then raise ...
-- 0024:L20-L34 (last definition of prevent_business_self_escalation)
if current_setting('bookspot.bypass_role_guard', true) = 'on' then return new; end if;
if new.status <> old.status or new.owner_id <> old.owner_id or new.paid_until is distinct from old.paid_until then raise ...
if new.published_at is distinct from old.published_at and coalesce(auth.role(), '') <> 'service_role' then raise ...
```
- Triggers: `profiles_no_self_promotion` BEFORE UPDATE on profiles (0001:L53-L55);
  `businesses_no_self_status_change` BEFORE UPDATE on businesses (0017:L50-L52). No trigger on
  `businesses` INSERT, `business_members`, or `masters` (grep of `create trigger` across migrations).
- Every function in scope that writes a guarded column calls
  `set_config('bookspot.bypass_role_guard','on', true)`. The third argument `true` makes it
  transaction-local: it stays `on` until the transaction ends, not until the function returns. None of the
  in-scope functions resets it (contrast `sync_business_cover`, which saves and restores it, 0024:L83-L95).
  Consequence: after any of these functions sets it, every later statement in the same transaction runs both
  guards in bypass mode.
- The only thing that makes the GUC unreachable to clients is the claim in the comment at 0001:L35-L39 that
  "an ordinary client request cannot do this". Nothing in these files establishes that; it depends on there
  being no client-reachable path to `set_config` (PostgREST exposes only the `public` schema; `set_config`
  lives in `pg_catalog`). See open questions.
- `published_at` has a second bypass besides the GUC: `auth.role() = 'service_role'` (0024:L29).

---

## `admin_set_subscription` in 0022_admin_staff_subscription.sql (L467-L486)

**Purpose:** Lets a platform admin set `businesses.paid_until`. Bookability and catalog visibility depend
on this value (`business_is_bookable` 0024:L235; read policy 0024:L223).

**Inputs & Assumptions:**
- `p_business_id` (uuid). Trust: untrusted (any authenticated caller can submit it).
- `p_paid_until` (date). Trust: untrusted. It can be null, past, or far future. No range check.
- Implicit: `auth.uid()` from the JWT; `profiles.role` of that uid.
- Precondition: the caller is a platform admin. Established by `is_platform_admin()` (L474).

**Outputs & Effects:** UPDATE `businesses.paid_until` on exactly the row with `id = p_business_id` (L478).
Leaves the GUC `on` for the rest of the transaction (L477). Raises P0002 when no row matched (L479-L481).

**Block-by-Block:**
```sql
-- L474-L476
if not public.is_platform_admin() then raise exception ... using errcode = '42501'; end if;
```
- **What:** Rejects non-admins.
- **Why here:** before the GUC is set and before the write.
- **Assumes:** `profiles.role = 'admin'` is set only by `set_platform_admin` (0022:L555). The profile guard
  (0017:L27) blocks direct role changes unless the GUC is on.
- **Establishes:** every later line runs as an admin.

```sql
-- L477-L481
perform set_config('bookspot.bypass_role_guard', 'on', true);
update public.businesses set paid_until = p_paid_until where id = p_business_id;
if not found then raise exception 'Салон не найден' using errcode = 'P0002'; end if;
```
- **What:** Bypasses the business guard and writes `paid_until`.
- **Assumes:** null is meaningful: per the comment at 0022:L22-L24, null means "no subscription accounting".
  `business_is_bookable` treats null as "always paid" (0024:L235). So passing null removes the expiry
  completely. Nothing distinguishes "clear" from "omitted".
- **Establishes:** `paid_until = p_paid_until` for that row. No other column is touched.
- **Note:** this is a SECURITY DEFINER function (L470); whether its UPDATE is subject to the
  `businesses_owner_write` RLS policy (0022:L87-L88) depends on the owner role's BYPASSRLS / table
  ownership — see open questions.

**Cross-Function Dependencies:**
- Callee `is_platform_admin` (internal): its only path checks `profiles.role='admin'` for `auth.uid()`.
- Callers: `apps/mobile/src/utils/supabase/admin.js:36`; `scripts/verify-admin.js:183`.
- Shared state: `businesses.paid_until`. Also written by `admin_create_business` (0022:L419). A direct
  UPDATE without the GUC is rejected by the guard (0024:L26) for every role, service_role included; only the
  `published_at` check has a service_role exemption (0024:L29).

**Open Questions:** none beyond the global GUC/ownership questions.

---

## `admin_set_business_status` in 0022_admin_staff_subscription.sql (L488-L510)

**Purpose:** An admin blocks or unblocks a salon (`businesses.status`).

**Inputs & Assumptions:**
- `p_business_id` (uuid), untrusted. `p_status` (text), untrusted.
- Precondition: caller is admin (L495, same as above).

**Block-by-Block:**
```sql
-- L498-L500
if p_status not in ('active', 'blocked') then raise ... '22023'; end if;
```
- **What:** Whitelists the status.
- **Path with `p_status = null`:** `null not in (...)` evaluates to null; `if null` does not raise. Execution
  continues to L502, where `status = null` violates `status text not null` (0001:L105) and the statement
  errors with a not-null violation. The whitelist is therefore completed by the column constraint
  (0001:L105 `check (status in ('active','blocked'))` and `not null`), not by L498 alone.

```sql
-- L501-L505
perform set_config('bookspot.bypass_role_guard', 'on', true);
update public.businesses set status = p_status where id = p_business_id;
if not found then raise ... 'P0002'; end if;
```
- **Establishes:** `status` is set for one row. It does not touch `published_at`, `paid_until`, existing
  bookings, or `business_members`. Blocking hides the salon from the catalog (0024:L221) and blocks new
  bookings (`business_is_bookable` 0024:L233 via trigger 0022:L196-L198, which fires on INSERT only, per the
  comment at 0022:L185). Existing bookings are left alone.

**Cross-Function Dependencies:** callee `is_platform_admin`; callers `apps/mobile/src/utils/supabase/admin.js:41`.
Shared state: `businesses.status`, read by `business_is_bookable` and the read policy.

---

## `admin_list_businesses` in 0024_salon_onboarding.sql (L241-L272)

**Purpose:** Admin dashboard listing every salon with owner contact data.

**Inputs & Assumptions:** no parameters. Implicit: `auth.uid()`; reads `businesses`, `profiles`,
`auth.users`, and `bookings` with definer rights.

**Outputs & Effects:** Read-only (`stable`, L251). For every row of `businesses` (no WHERE, L264-L267) it
returns: id, name, category_id, city, district, phone, status, paid_until, created_at, published_at,
owner_id, owner name (`profiles.name`), **owner email (`auth.users.email`, L261, L266)**, owner phone
(`profiles.phone`), and the count of confirmed future bookings (L262-L263).

**Block-by-Block:**
```sql
-- L255-L257
if not public.is_platform_admin() then raise ... '42501'; end if;
```
- **Establishes:** rows are returned only to a caller whose profile role is `'admin'`. This is the sole
  gate between `authenticated` (granted at L272) and `auth.users.email` for every owner.

```sql
-- L258-L267
return query select ..., u.email::text, ... from public.businesses b
  left join public.profiles p on p.id = b.owner_id
  left join auth.users u on u.id = b.owner_id
  order by b.created_at desc;
```
- **What:** reads `auth.users` directly. This requires the function owner to have SELECT on `auth.users`
  (open question: owner role).
- **Assumes:** `owner_id` always references an existing profile: enforced by FK `owner_id not null
  references profiles(id)` (0001:L96). The LEFT JOINs therefore always match for profiles; `auth.users` rows
  are cascaded to profiles (0001:L16), so they match too.
- `upcoming_bookings` counts only `status='confirmed'`; `pending`/`proposed` requests from 0029 are not
  counted (L263).

**Grant history:** the 0022 version had `revoke from public; grant authenticated` (0022:L541-L542). 0024
**dropped** and recreated the function (L241-L242), which yields a fresh ACL: built-in PUBLIC EXECUTE plus
whatever default privileges existed at that time (per 0030:L6-L8, Supabase defaults gave anon and
authenticated EXECUTE directly). L271 revoked PUBLIC, L272 granted authenticated; anon kept its direct grant
until 0030:L37.

**Cross-Function Dependencies:** callee `is_platform_admin`. Callers `apps/mobile/src/utils/supabase/admin.js:30`,
`scripts/verify-admin.js:78`, `scripts/verify-onboarding.js:92`.

---

## `set_platform_admin` in 0022_admin_staff_subscription.sql (L546-L564)

**Purpose:** Grants or removes the platform-admin role. The only writer of `profiles.role = 'admin'` in the
migrations (grep for `'admin'::public.user_role`: only 0022:L555).

**Inputs & Assumptions:**
- `p_user_id` (uuid), `p_on` (boolean). Trust: trusted only because of the grants.
- **No identity check inside the function.** No `auth.uid()`, `auth.role()` or `is_platform_admin()` call
  (L552-L560). Who may call it is established only by EXECUTE grants: `revoke all from public` (L563),
  `grant service_role` (L564), and the explicit `revoke from public, anon, authenticated` (0030:L18). Before
  0030, anon and authenticated held direct EXECUTE via Supabase default privileges (0030:L6-L12).

**Block-by-Block:**
```sql
-- L553-L559
perform set_config('bookspot.bypass_role_guard', 'on', true);
update public.profiles
set role = case when p_on then 'admin'::public.user_role else 'client'::public.user_role end
where id = p_user_id and (p_on or role = 'admin');
if not found then raise exception ... 'P0002'; end if;
```
- **Path `p_on = true`:** any existing profile becomes `admin`, whatever its previous role. `business_id`,
  `business_members` rows and `businesses.owner_id` are untouched. A business owner promoted to admin keeps
  `businesses.owner_id = uid`, so `is_business_owner` stays true for that business (0022:L37) while
  `profiles.role` no longer says `business_owner`.
- **Path `p_on = false`:** only matches a current admin (`role = 'admin'`); demotes to `'client'`, not to the
  previous role. `business_id` is untouched.
- **Path `p_on = null`:** `case when null` takes the else branch (`'client'`); the WHERE becomes
  `(null or role='admin')` = true only for admins. Same as `false`.
- **No-match path:** raises P0002. The GUC stays `on` for the rest of the transaction even then (it is set
  before the UPDATE, L553), but the raise aborts the transaction.

**Cross-Function Dependencies:** callers `scripts/make-admin.js:39`, `scripts/verify-*.js` (service_role key).
Shared state: `profiles.role`, read by `is_platform_admin` (and therefore by every admin RPC and the
admin-read RLS policies 0022:L67, L78, L81-L82, 0024:L225).

---

## `admin_create_business` in 0022_admin_staff_subscription.sql (L390-L434)

**Purpose:** Creates a salon and turns an existing profile into its owner. Called by the `manage-accounts`
Edge Function after it creates a fresh Auth user (`supabase/functions/manage-accounts/index.ts:92-L102`).

**Inputs & Assumptions:**
- `p_owner_id` (uuid): trusted only via grants. **No identity check inside** (L407-L430).
- `p_name`, `p_city`: validated non-trivial (L408-L413).
- `p_category_id` (text): **not validated in the function.** Existence is enforced only by the column FK
  `category_id text not null references categories(id)` (0001:L98); a null hits the NOT NULL. Either error
  aborts the INSERT at L418.
- `p_district`, `p_address`, `p_phone`: stored as-is, no validation.
- `p_paid_until` (date): may be null; `manage-accounts` passes `b.paidUntil ?? null` (index.ts:101). Null
  means no subscription expiry (0024:L235).

**Block-by-Block:**
```sql
-- L414-L416
if exists (select 1 from public.profiles where id = p_owner_id and business_id is not null) then
  raise exception 'У этого пользователя уже есть бизнес' using errcode = '23505';
end if;
```
- **What:** rejects a profile that already has a `business_id`.
- **Paths not covered:**
  - Profile does not exist: the `exists` is false, execution proceeds; the INSERT at L418 fails on the FK
    `owner_id references profiles(id)` (0001:L96). So existence is enforced by the FK, not here.
  - Profile has `business_id is null` but `role = 'admin'`: passes. L426 overwrites the role with
    `business_owner`, removing admin status.
  - Profile has `role = 'staff'` but `business_id` null (for example after `admin_unlink_business`): passes;
    the old `business_members` row and any `masters.user_id` link remain.
  - Profile already owns another business through `businesses.owner_id` but `profiles.business_id` was
    cleared (by `admin_unlink_business`, 0011:L23): passes. The user then owns two businesses by
    `owner_id`, and `profiles.business_id` points at the newest.
  - Role is not inspected at all (L414 tests only `business_id`).
- The check and the INSERT are not serialized (no row lock on the profile); two concurrent calls for the
  same `p_owner_id` can both pass L414. Nothing found that prevents two `businesses` rows with the same
  `owner_id` (no unique constraint on `businesses.owner_id`, 0001:L94-L110).

```sql
-- L418-L422
insert into public.businesses (owner_id, name, category_id, city, district, address, phone, paid_until) values (...)
insert into public.business_members (business_id, user_id, role) values (v_business_id, p_owner_id, 'owner');
```
- `status` defaults to `'active'` (0001:L105); `published_at` has no default (0024:L12), so it is null and
  the salon is hidden from the catalog and unbookable until `publish_business` (0024:L222, L234).

```sql
-- L424-L427
perform set_config('bookspot.bypass_role_guard', 'on', true);
update public.profiles set role = 'business_owner', business_id = v_business_id, must_change_password = true where id = p_owner_id;
```
- **Establishes:** owner profile points to the new business; `must_change_password` forced on. Role is
  overwritten unconditionally.

**Cross-Function Dependencies:**
- Callers: `manage-accounts` `create_business_with_owner` (index.ts:84-L109), gated in the Edge Function
  by `caller.role === 'admin'` (index.ts:57-L59, L85). It always passes a freshly created Auth user id
  (index.ts:92), so in that caller the "already admin/staff" paths do not arise; they arise only for other
  service_role callers (`scripts/seed.js:101`, `verify-*.js`).
- On RPC error the Edge Function deletes the just-created Auth user (index.ts:103-L106).

---

## `link_staff` in 0022_admin_staff_subscription.sql (L438-L463)

**Purpose:** Turns a profile into a staff account bound to one master of one business.

**Inputs & Assumptions:**
- `p_business_id`, `p_user_id`, `p_master_id` (uuid). **No identity check inside** (L444-L459); the caller's
  ownership of the business is checked only by the Edge Function (`requireOwnerOf`, index.ts:61-L64, L114).

**Block-by-Block:**
```sql
-- L445-L450
if not exists (select 1 from public.masters m where m.id = p_master_id and m.business_id = p_business_id) then raise ... 'P0002';
if exists (select 1 from public.masters m where m.id = p_master_id and m.user_id is not null) then raise ... '23505';
```
- **Establishes:** the master belongs to `p_business_id`, and the master had no linked user at read time.
- **Not checked:** anything about `p_user_id`. Its current role (admin, business_owner, staff elsewhere), its
  `business_id`, whether it owns any business by `businesses.owner_id`, and whether it is already linked to
  another master (no unique constraint on `masters.user_id`, 0001:L158). No row lock on the master between
  the check (L448) and the write (L453).

```sql
-- L452-L453
insert into public.business_members (business_id, user_id, role) values (p_business_id, p_user_id, 'staff');
update public.masters set user_id = p_user_id where id = p_master_id;
```
- `p_user_id` nonexistent: FK `business_members.user_id references profiles(id)` (0001:L117) aborts.
- `p_user_id` already a member of the same business: PK `(business_id, user_id)` (0001:L118) aborts. This
  also means a user cannot be linked to two masters of the same business.
- `p_user_id` member of a different business: the insert succeeds; the user ends up in two
  `business_members` rows.

```sql
-- L455-L458
perform set_config('bookspot.bypass_role_guard', 'on', true);
update public.profiles set role = 'staff', business_id = p_business_id, must_change_password = true where id = p_user_id;
```
- Unconditionally overwrites `role` and `business_id`. If `p_user_id` was an admin or an owner, it becomes
  `staff`; for an owner, `businesses.owner_id` still names it, so `is_business_owner` stays true for the
  original business while `profiles.business_id` now points elsewhere.

**Cross-Function Dependencies:**
- Caller `manage-accounts` `create_staff` (index.ts:112-L127): checks ownership (L114), master membership and
  emptiness (L115-L117) — duplicating L445-L450 — and always passes a freshly created Auth user (L120-L121).
- Related path outside this function: the RLS policy `business_members_owner_insert` (0017:L59-L62) lets an
  owner insert `business_members` rows directly for any `user_id`, and the `role` column accepts `'owner'` or
  `'staff'` (0022:L17). That path does not touch `masters.user_id` or `profiles`. It is still active (no
  `drop policy` for it in 0018-0030).
- Reverse operation: `manage-accounts` `remove_staff` (index.ts:149-L165) clears `masters.user_id` and deletes
  the Auth user; the `business_members` row goes by cascade from profiles (0001:L117).

---

## `admin_unlink_business` in 0011_admin_unlink_business.sql (L15-L28)

**Purpose:** Breaks the `businesses.owner_id -> profiles` / `profiles.business_id -> businesses` FK cycle
(both NO ACTION) so a business, then a profile, can be deleted (comment 0011:L1-L14).

**Inputs & Assumptions:** `p_business_id` (uuid). **No identity check, no existence check** (L21-L24).
Caller restriction is grants only: 0011:L27-L28 and 0030:L21.

**Block-by-Block:**
```sql
-- L22-L23
perform set_config('bookspot.bypass_role_guard', 'on', true);
update public.profiles set business_id = null where business_id = p_business_id;
```
- **Effects:** every profile pointing at the business (owner and all staff) gets `business_id = null`.
- **Not changed:** `profiles.role` (owner stays `business_owner`, staff stay `staff`),
  `must_change_password`, `business_members` rows, `masters.user_id`, `businesses.owner_id`,
  `businesses.status/published_at`. So after the call, `is_business_owner` and `is_business_member` still
  return true for the same users (they read `businesses.owner_id` and `business_members`, not
  `profiles.business_id`), and the salon remains visible and bookable if it was before.
- Non-existent business id: updates zero rows, returns normally.
- Leaves the GUC `on` for the rest of the transaction; callers (`scripts/verify-*.js`) follow it with a
  `delete from businesses` in a separate request (e.g. `verify-selfserve.js:138`).

---

## `create_business` in 0002_create_business.sql (L6-L53) — revoked

**Purpose (historical):** self-service salon creation by the caller.

**Current reachability:** `revoke all from public` (0002:L52), `grant authenticated` (0002:L53) then
`revoke execute from authenticated` (0022:L582), `revoke from anon` (0030:L29). Remaining holders:
the owner and whatever default privileges gave at creation (service_role per Supabase defaults; open
question). With the service_role key there is no JWT, so `auth.uid()` is null and L24-L26 raises 28000 on
every call. No in-repo caller other than `scripts/verify-admin.js:80`, which asserts it fails.

**Logic (for completeness):** requires a uid (L24); validates name and city (L27-L32); rejects a profile
with non-null `business_id` (L34-L37); inserts the business with owner = caller and default status
`'active'`, `paid_until` null, `published_at` null (columns added later; 0022:L25, 0024:L12); inserts
`business_members` without `role`, so the 0022 default `'staff'` applies (0022:L17) — the owner of a salon
created by this function would hold a `'staff'` membership row; sets profile role `business_owner` (L45-L46).

---

## `business_setup_status` in 0024_salon_onboarding.sql (L112-L172)

**Purpose:** Computes the publication checklist for one salon. Used by the owner UI
(`apps/mobile/src/utils/supabase/business.js:305`) and by `publish_business` (0025:L25).

**Inputs & Assumptions:** `p_business_id`, untrusted. Implicit: `auth.uid()`.

**Block-by-Block:**
```sql
-- L127-L129
if not (public.is_business_member(p_business_id) or public.is_platform_admin()) then raise ... '42501';
```
- **Establishes:** caller is a member (any `business_members` row — owner or staff) or an admin. Staff can
  call it. A user given a `business_members` row through the owner-insert policy (0017:L59-L62) can call it.

```sql
-- L131-L135
select b.description, b.published_at into ... from public.businesses b where b.id = p_business_id;
if not found then raise ... '22023';
```
- For a non-existent id, non-admins fail at L127 first (no membership), so only admins reach the 22023 path.

```sql
-- L137-L157
v_photos   := count(business_photos)
v_masters  := exists active master
v_schedule := exists active master with ≥1 master_schedule row
v_services := exists active service linked (service_masters) to an active master that has ≥1 schedule row
```
- `schedule` and `services` are independent `exists` checks; they may be satisfied by different masters.
- Master exceptions (`master_exceptions`) are not consulted; a schedule row on any weekday counts.
- These reads are under definer rights; RLS is not what limits them.

```sql
-- L159-L167
return jsonb_build_object('description', length(trim(coalesce(v_description,''))) >= 30, 'photos', v_photos >= 1, ...
                          'published', v_published_at is not null);
```
- **Establishes:** a snapshot at call time. Nothing persists it.

---

## `publish_business` in 0025_fix_publish_business_missing.sql (L5-L42)

**Purpose:** Sets `businesses.published_at`, the only non-service_role way to make a new salon visible and
bookable (0024:L18-L19, L29).

**Inputs & Assumptions:** `p_business_id`, untrusted. Implicit: `auth.uid()`.

**Block-by-Block:**
```sql
-- L16-L18
if not public.is_business_owner(p_business_id) then raise ... '42501';
```
- **Establishes:** `businesses.owner_id = auth.uid()`. Staff and admins cannot publish
  (`scripts/verify-onboarding.js:166-L178` asserts the client and staff cases).

```sql
-- L20-L23
select b.published_at into v_published_at from public.businesses b where b.id = p_business_id;
if v_published_at is not null then return v_published_at; end if;
```
- Idempotent early return. No `for update`; two concurrent calls can both pass and both write `now()`.

```sql
-- L25-L35
v_status := public.business_setup_status(p_business_id);
... array_append(...) for each false item ...
if array_length(v_missing, 1) > 0 then raise ... '22023';
```
- **Assumes:** the owner is also a `business_members` row, because `business_setup_status` requires
  `is_business_member OR is_platform_admin` (0024:L127) while this function checked `is_business_owner`. For
  `admin_create_business` salons the row exists (0022:L422). If it is missing, the nested call raises 42501
  and publish fails. Nothing ties `owner_id` to a membership row besides the creating functions;
  `business_members_owner_delete` stops the owner deleting their own row (0017:L64-L68).
- **Not checked:** `status = 'active'` or `paid_until`. A blocked or expired salon can be published; it stays
  hidden by the read policy (0024:L221-L223) and unbookable (0024:L233-L235) until those change, at which
  point it appears immediately.
- `photos_count` is returned but only the boolean is checked.

```sql
-- L37-L40
perform set_config('bookspot.bypass_role_guard', 'on', true);
update public.businesses set published_at = now() where id = p_business_id returning published_at into v_published_at;
```
- The guard (0024:L23-L24) returns early on the GUC, so the `published_at` service_role check at 0024:L29
  is not reached. `now()` is transaction start time.

### Consistency between `publish_business` and `business_setup_status` over time

- The checklist is evaluated once, at publish time (L25). `published_at` is a one-way flag: nothing in the
  migrations sets it back to null (writers: 0024:L15 backfill, 0025:L38; owners cannot change it,
  0024:L29).
- After publishing, the owner retains full write access under RLS to everything the checklist counted:
  `services` FOR ALL (0022:L91-L92), `masters` FOR ALL (0022:L95-L96), `service_masters` (0022:L99-L104),
  `master_schedule` (0022:L107-L112), `business_photos` FOR ALL (0024:L56-L58), and `businesses.description`
  (the update policy 0022:L87-L88; `description` is not among the guarded columns, 0024:L26-L31). Deleting
  or deactivating all services/masters/schedules/photos, or blanking the description, does not touch
  `published_at`. `business_is_bookable` (0024:L228-L237) and the catalog policy (0024:L219-L226) consult
  only `status`, `published_at`, `paid_until`. So a published salon can lose every checklist item and stay
  published. `business_setup_status` would report `published: true` with other items false.
- Pre-existing salons were backfilled as published regardless of the checklist (0024:L14-L16).

---

## `0030_fix_function_grants.sql` (L1-L45)

**Structure:**
- L18-L22: revoke EXECUTE from `public, anon, authenticated` on the four server-only RPCs and
  `expire_booking_requests`. Each uses an explicit signature.
- L25: same for `require_booking_staff`.
- L29-L39: revoke only from `anon` on functions that keep `authenticated`. L29, L38, L39 omit the signature;
  that resolves only if the name is not overloaded (grep shows one definition each).
- L45: `alter default privileges for role postgres in schema public revoke execute on functions from anon, authenticated;`

**What L45 affects:**
- Only functions **created after** L45 runs, **by role `postgres`**, **in schema `public`**. Functions
  created by another role (for example a different migration-runner role) keep that role's default ACL.
  Which role runs migrations is an open question.
- It does not touch existing functions. Every function in this file's scope existed before 0030, so their
  ACLs are exactly the result of their own grant/revoke statements plus 0030:L18-L39.
- It does not affect PUBLIC. PostgreSQL's built-in default gives EXECUTE on new functions to PUBLIC, and
  per-schema default privileges only add to or remove from per-schema entries; they cannot remove a global
  default. So a function created after 0030 without its own `revoke ... from public` remains executable by
  anon and authenticated through PUBLIC. All migrations in scope follow the convention `revoke all ... from
  public` (e.g. 0022:L433, L462, L563; 0011:L27), so the convention, not L45, is what closes PUBLIC.
- The comment at L41-L44 expects a forgotten grant to show up as "permission denied". That holds for
  anon/authenticated direct grants; it does not hold for the PUBLIC path above.

**`create or replace` vs. drop + create:**
- `CREATE OR REPLACE FUNCTION` on an existing signature keeps the function's OID, owner and ACL (PostgreSQL
  documents that ownership and permissions do not change). Default privileges apply only at creation. So
  `publish_business` in 0025 kept the ACL from 0024:L213-L214 (+ any default-privilege grants at 0024 time),
  and a future `create or replace` of any in-scope function keeps its post-0030 ACL.
- `DROP` then `CREATE` (as 0024:L241-L242 did for `admin_list_businesses`) creates a new object whose ACL is
  rebuilt from built-in defaults (PUBLIC EXECUTE) plus the default privileges in force at that moment. After
  0030, that means PUBLIC EXECUTE (unless revoked) but no direct anon/authenticated grant for postgres-created
  functions. A changed signature in `create or replace` is also a new object.

---

## Cross-cutting invariant couplings

- Three different sources of "who belongs to a business" coexist: `businesses.owner_id` (used by
  `is_business_owner`, `publish_business`, owner write policies), `business_members` (used by
  `is_business_member`, `business_setup_status`, read policies), and `profiles.business_id`/`profiles.role`
  (written by `admin_create_business`, `link_staff`, `admin_unlink_business`, `set_platform_admin`; read by
  `manage-accounts` `reset_password` at index.ts:132-L137). None of the in-scope functions keeps all three
  consistent; each writes a subset.
- The four server-only RPCs depend on grants alone for caller identity (0030:L18-L21). Their callers
  (`manage-accounts`, scripts) carry the authorization logic.
- Every GUC-setting function leaves bypass `on` until transaction end.

---

## Open Questions

- unclear which role owns these SECURITY DEFINER functions and which role ran the migrations; need to inspect
  `pg_proc.proowner` and the deploy process. This determines RLS bypass inside the functions, SELECT on
  `auth.users` for `admin_list_businesses`, and whether 0030:L45 (`for role postgres`) covers future
  migrations.
- unclear whether Supabase's default privileges for `public` functions are per-schema or global; need to
  inspect `pg_default_acl` on the live DB. If global, 0030:L45 does not remove them.
- unclear which roles other than service_role and the owner hold EXECUTE on `set_platform_admin`,
  `admin_create_business`, `link_staff`, `admin_unlink_business`, `create_business` (for example
  `postgres`, `supabase_admin`, `dashboard_user`); need `\df+` / `has_function_privilege` on the live DB.
- unclear whether any client-reachable path can call `set_config('bookspot.bypass_role_guard', ...)` (e.g. a
  `public` function that executes dynamic SQL or forwards a setting name, or PostgREST settings); need to
  inspect all `public` functions for `set_config` with caller-controlled arguments and the PostgREST config.
- unclear whether anything (cron, client, admin UI) re-checks the checklist after publication or un-publishes
  a salon; nothing in the migrations does. Need to inspect `apps/mobile/src` admin screens.
- unclear whether `businesses` deletion is ever performed outside scripts after `admin_unlink_business`, and
  what happens to `business_members`, `masters.user_id`, staff `role` in that flow; need to inspect any admin
  deletion path.
