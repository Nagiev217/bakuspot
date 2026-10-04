# Reviews subsystem — function analysis

Scope: `public.reviews` table and its RLS policies (0019), `public.create_review` (last definition 0020),
`public.lock_review_identity` (last definition 0023), `public.recompute_business_rating` + `businesses.rating_avg /
review_count` (0019), the two other server writers of `reviews` (`delete_my_account` 0019 L152-L194,
`manage-accounts` `remove_staff`), and the mobile client (`apps/mobile/src/utils/supabase/reviews.js`,
`apps/mobile/src/app/review/[bookingId].jsx`).

Grep confirms: `reviews`, `review`, `rating` appear in migrations only in 0019, 0020, 0023. No later migration
redefines any of these functions or policies. No table-level `GRANT/REVOKE` exists in any migration (all
`revoke` lines are on functions), so `anon`/`authenticated` hold Supabase's default table privileges on
`reviews` and `businesses`; RLS is the only row gate. No `FORCE ROW LEVEL SECURITY` appears anywhere.

---

## Table `public.reviews` and RLS (supabase/migrations/0019_reviews.sql L15-L44)

**Purpose:** Stores one rating/comment per completed booking; public UGC shown on salon and master pages and
aggregated into `businesses.rating_avg/review_count`.

```sql
-- L15-L29
create table public.reviews (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null unique references public.bookings(id) on delete cascade,
  client_id uuid references public.profiles(id) on delete set null,
  business_id uuid not null references public.businesses(id) on delete cascade,
  master_id uuid references public.masters(id) on delete set null,
  client_name text not null,
  rating smallint not null check (rating between 1 and 5),
  comment text,
  created_at timestamptz not null default now(),
  updated_at timestamptz
);
```
- **Establishes:**
  - One review per booking: `booking_id ... unique` (L17). This is the only uniqueness; there is no unique on
    `(client_id, business_id)`, so a client with N completed bookings at one business can hold N reviews, each
    counted in the aggregate (L135-L136).
  - Rating bound 1..5 at the column level (L25) — holds for every writer (RPC, direct UPDATE, service_role).
    `NOT NULL` on rating (L25) is what stops a NULL `p_rating` (see create_review).
  - `comment text` (L26): no length check, no content check, no NOT NULL. Empty string `''` is storable.
  - `client_name text not null` (L24): no length check.
  - `created_at` default `now()` (L27), but no constraint or trigger keeps it immutable (see lock_review_identity).
- **FK actions and their interaction with the BEFORE UPDATE trigger:**
  - `client_id ... on delete set null` (L21): the referential action is an UPDATE on `reviews`, which fires
    `reviews_lock_identity` (L66-L68). With the 0023 trigger, NEW has `client_id = null` but `client_name`
    unchanged, so `v_anonymizing` is false unless the row was already anonymized, and the trigger raises
    (0023 L13, L18). So deleting a `profiles` row (or its `auth.users` row, cascading via 0001 L15) succeeds only
    if every review of that user was anonymized beforehand. Both in-repo deletion paths do that first:
    `delete_my_account` (0019 L180-L183) and `remove_staff` (manage-accounts/index.ts L161 before L162).
    Any other deletion path (Supabase dashboard, `admin.auth.admin.deleteUser` elsewhere — manage-accounts L105,
    L123 delete freshly created users who have no reviews) gets no anonymization.
  - `master_id ... on delete set null` (L23): same mechanism; `master_id is distinct from old.master_id`
    always raises (0023 L17). In practice `bookings.master_id` is `not null references masters(id)` with no
    ON DELETE action (0001 L248), and every review has a booking with that master (0020 L38), so a master with
    reviewed bookings cannot be deleted anyway while those bookings exist.
  - `booking_id ... on delete cascade` (L17), `business_id ... on delete cascade` (L22): deletes, not updates;
    they fire `reviews_recompute_rating` on DELETE (L143-L145).

```sql
-- L31-L44
alter table public.reviews enable row level security;
create policy "reviews_public_read" on public.reviews for select using (true);
create policy "reviews_own_update" on public.reviews for update using (client_id = auth.uid());
create policy "reviews_own_delete" on public.reviews for delete using (client_id = auth.uid());
create policy "reviews_no_direct_insert" on public.reviews for insert with check (false);
```
- **SELECT** (L35): `using (true)` for every role including `anon`. RLS is row-level only; all columns —
  `client_id`, `booking_id`, `master_id`, `business_id`, `updated_at` — are readable. Rows are readable
  regardless of whether the referenced business is published/active (contrast `businesses_public_read_active`,
  0024 L218-L226). The client selects a subset (reviews.js L11, catalog.js L117-L119) but that is presentation,
  not access control.
- **INSERT** (L44): the only INSERT policy is `with check (false)`. With RLS on and no permissive INSERT policy
  that passes, a direct INSERT by `anon`/`authenticated` is rejected. INSERT therefore happens only from a
  role that bypasses RLS: `create_review` (SECURITY DEFINER, 0020 L11) or `service_role`. No other INSERT policy
  exists (grep).
- **UPDATE** (L37): `using (client_id = auth.uid())`, no `WITH CHECK`. In Postgres, when an UPDATE policy has no
  WITH CHECK, the USING expression is also applied to the new row. Consequences:
  - Only the current author (non-null `client_id` equal to caller) can target a row; anonymized rows
    (`client_id is null`) are untargetable by any end user.
  - The new row must still satisfy `client_id = auth.uid()`; setting `client_id` to NULL makes the check NULL →
    rejected. So an end user cannot take the trigger's anonymization branch through direct UPDATE; the
    branch is reachable only by RLS-bypassing writers.
  - Columns the policy leaves free are governed only by `lock_review_identity` and table constraints.
- **DELETE** (L38): `using (client_id = auth.uid())`. Author can delete own review; this frees the `booking_id`
  unique slot, so `create_review` can be called again for the same booking (the booking is still `completed`)
  and creates a new row with fresh `id`/`created_at`.

**Open in table design:** no policy or trigger restricts `id` changes on UPDATE (see below).

---

## `create_review` in supabase/migrations/0020_fix_create_review_ambiguity.sql (L8-L46)

**Purpose:** The only end-user path to INSERT a review. Binds the review to a booking the caller owns that is
`completed`, and snapshots identity fields (business, master, author name) from server state, not from input.

**Inputs & Assumptions:**
- `p_booking_id` (uuid): untrusted.
- `p_rating` (smallint): untrusted.
- `p_comment` (text, default null): untrusted; passed through unchanged.
- Implicit: `auth.uid()` (black box, Supabase Auth); `bookings` row; `profiles.name`.
- Privilege: `security definer`, `search_path = public` (L11-L12). Runs as function owner (migration role,
  `postgres` per 0030 L45 `alter default privileges for role postgres`), which owns `reviews`/`businesses`, so
  RLS does not apply inside it (no FORCE RLS anywhere).
- Grants: `revoke all ... from public; grant execute ... to authenticated` (0019 L117-L118). 0030 does not
  revoke `anon` on `create_review` (0030 L29-L39 list does not include it), and 0030 L7-L12 documents that
  Supabase grants EXECUTE to `anon` directly; so `anon` can invoke it. The body's L19-L21 check handles that.

**Outputs & Effects:** one INSERT into `reviews` (fires `reviews_recompute_rating` AFTER INSERT, as the definer);
returns one row `(id, rating, comment, created_at)`.

**Block-by-Block:**

```sql
-- L19-L24
if v_uid is null then raise exception ... '28000'; end if;
if p_rating < 1 or p_rating > 5 then raise exception ... '22023'; end if;
```
- **What:** rejects unauthenticated callers and out-of-range ratings.
- **Assumes:** `auth.uid()` returns the caller's user id from the JWT.
- **Path not covered:** `p_rating IS NULL` makes the condition NULL, IF does not fire; the INSERT at L37-L39
  then fails on `rating smallint not null` (0019 L25) with `not_null_violation`, which is not caught by the
  `unique_violation` handler (L40). Outcome: error, no row. The bound is ultimately established by the column
  CHECK (0019 L25), so L22 is redundant with it for non-null values.

```sql
-- L26-L32
select * into v_booking from public.bookings b where b.id = p_booking_id;
if v_booking.id is null or v_booking.client_id is distinct from v_uid then raise ... 'P0002';
if v_booking.status <> 'completed' then raise ... '22023';
```
- **What:** ownership + status gate.
- **Assumes:** `bookings.client_id` faithfully identifies who attended; `status = 'completed'` means the visit
  happened. `completed` is set only by `complete_booking` (last def 0022 L221-L259), callable by the business
  owner or the booking's staff master (0022 L243-L246), only from `confirmed` (L251) and only once
  `starts_at <= now()` (L254). Whether the visit actually occurred is attested by the business side only.
- **Establishes:** caller == booking client; booking completed at time of read.
- **Not checked:** whether the caller is also owner/staff of `v_booking.business_id` (a person who is a client on
  a booking at a business they own/staff can review it — nothing found preventing it). No row lock
  (`select ... for update` absent), so a concurrent status change is not serialized with the insert.
- `is distinct from` correctly rejects `client_id is null` bookings (phone/manual bookings).

```sql
-- L34
select p.name into v_client_name from public.profiles p where p.id = v_uid;
```
- **What:** snapshots author display name. `profiles.name` is `not null` (0001 L16). If no profile row exists,
  `v_client_name` is NULL and the INSERT fails on `client_name not null` (0019 L24).
- The name is a snapshot; later profile renames do not propagate (no trigger found).

```sql
-- L36-L42
begin
  insert into public.reviews (booking_id, client_id, business_id, master_id, client_name, rating, comment)
  values (p_booking_id, v_uid, v_booking.business_id, v_booking.master_id, v_client_name, p_rating, p_comment)
  returning reviews.id, reviews.rating, reviews.comment, reviews.created_at into id, rating, comment, created_at;
exception when unique_violation then raise ... '23505';
end;
```
- **What:** inserts with identity columns taken from server rows, not input.
- **Establishes:** `business_id`/`master_id` of the review equal those of the booking at insert time;
  `client_id = auth.uid()`; `created_at = now()`.
- **Assumes:** comment content/length acceptable — nothing found limiting it (0019 L26; client TextInput has
  no `maxLength`, [bookingId].jsx L109-L116).
- The only unique constraint besides PK is `booking_id` (0019 L17), so `unique_violation` here means a review
  for that booking already exists (or, with negligible probability, a PK collision).
- Fires `reviews_recompute_rating` (0019 L143-L145) in the definer context.

```sql
-- L44
return next;
```
- Returns the OUT row.

**Cross-Function Dependencies:**
- `auth.uid()` (external black box): depended on for identity on all paths.
- `complete_booking` (external-source-available, 0022 L221-L259): sole producer of `status='completed'`.
- Trigger `recompute_business_rating` (internal): updates `businesses` aggregate; inside this function it runs
  as definer, bypassing `businesses` RLS.
- Trigger `prevent_business_self_escalation` (0024 L20-L35) fires on the resulting `businesses` UPDATE; it only
  compares `status`, `owner_id`, `paid_until`, `published_at`, none of which the recompute changes, so it passes
  without needing the bypass GUC.
- Callers: mobile `createReview` (reviews.js L28-L36) from `[bookingId].jsx` L56; any PostgREST caller.

**Open Questions:**
- Can a `completed` booking later change status (e.g. cancel/reschedule paths) or `client_id`? If so the review
  persists; no trigger re-validates reviews against booking status. Need to inspect every function that updates
  `bookings.status` / `client_id` after 0019.
- Confirm on the live DB the owner of `create_review` and that it owns `businesses` (RLS bypass inside the
  trigger depends on it).

---

## `lock_review_identity` in supabase/migrations/0023_fix_review_anonymization.sql (L10-L28)

Trigger `reviews_lock_identity` BEFORE UPDATE FOR EACH ROW (0019 L66-L68). Not SECURITY DEFINER (0023 L11).

**Purpose:** Keep a review attached to its booking/business/master/author after creation; permit exactly one
author change — anonymization.

```sql
-- L13
v_anonymizing boolean := new.client_id is null and new.client_name = 'Удалённый пользователь';
```
- **What:** classifies the update as anonymization purely from NEW values.
- **Assumes:** only privileged writers produce such NEW rows. Not checked in the trigger: OLD values, caller
  role, `auth.uid()`. For end users this assumption is established by the UPDATE policy's implicit WITH CHECK
  (`client_id = auth.uid()`, 0019 L37), which rejects `client_id = null`. For RLS-bypassing writers
  (`service_role`, SECURITY DEFINER functions) nothing else constrains it.
- The predicate is also true for any update of an already-anonymized row whose NEW keeps those values.

```sql
-- L15-L21
if new.booking_id <> old.booking_id
  or new.business_id <> old.business_id
  or new.master_id is distinct from old.master_id
  or (not v_anonymizing and (new.client_id is distinct from old.client_id or new.client_name <> old.client_name))
then raise exception ... '22023';
```
- **Protected columns:** `booking_id`, `business_id` (`<>` is safe: both NOT NULL, 0019 L17, L22), `master_id`
  (null-safe), and — outside anonymization — `client_id`, `client_name` (`<>` safe: NOT NULL, L24).
- **Free columns (no check here, no other trigger):** `rating` (bounded only by CHECK 1..5), `comment`
  (unbounded), `created_at`, `id` (PK; no FK references `reviews` found), `updated_at` (overwritten at L24 on
  non-anonymizing updates, so effectively server-set there).
- So the author, via direct PostgREST UPDATE, can set `rating`, `comment`, `created_at`, and `id` on own review.
  `created_at` is the sort key in `listReviews` (reviews.js L13) and `listMasterReviews` (catalog.js L120).
- Anonymization branch: when `v_anonymizing` is true, `client_id` may go from any value to NULL and
  `client_name` from any value to the literal; `booking_id/business_id/master_id` are still locked;
  `rating/comment/created_at` changes in the same statement are not blocked.

```sql
-- L23-L26
if not v_anonymizing then new.updated_at := now(); end if;
return new;
```
- Author edits always stamp `updated_at`; anonymization leaves it.

**Callers / writers that reach it:**
- End user direct UPDATE under `reviews_own_update` (reviews.js L38-L41 sends `{rating, comment}`).
- `delete_my_account` (0019 L180-L183, SECURITY DEFINER) — anonymization; NEW satisfies L13.
- `manage-accounts` `remove_staff` (index.ts L161, service_role) — anonymization; same literal.
- FK `ON DELETE SET NULL` on `client_id` / `master_id` (0019 L21, L23) — raises unless already anonymized
  (see table section).

**Invariant coupling:** the anonymization string literal must match byte-for-byte in 0023 L13, 0019 L182 and
index.ts L161; it does in source.

---

## `recompute_business_rating` in supabase/migrations/0019_reviews.sql (L127-L145)

Trigger `reviews_recompute_rating` AFTER INSERT OR UPDATE OF rating OR DELETE FOR EACH ROW (L143-L145).
Function is **not** SECURITY DEFINER and has no `set search_path` (L127-L128); it runs with the privileges and
RLS context of whoever executed the triggering statement.

```sql
-- L130-L139
v_business_id uuid := coalesce(new.business_id, old.business_id);
update public.businesses b
set rating_avg = sub.avg_rating, review_count = sub.cnt
from (select avg(rating)::numeric(2,1) as avg_rating, count(*) as cnt
      from public.reviews where business_id = v_business_id) sub
where b.id = v_business_id;
return null;
```
- **What:** full recount of avg/count for the affected business on every insert/delete and every UPDATE whose
  SET list includes `rating` (`UPDATE OF rating` fires on column presence, not change). Anonymization updates
  (no `rating` in SET) do not fire it; comment-only updates fire it only if `rating` is sent — the client always
  sends it (reviews.js L39).
- `rating_avg` is `numeric(2,1)` (L124); avg of 1..5 fits. `review_count int not null default 0` (L125).
  avg over zero rows → NULL (comment L122-L123).
- Recompute uses the statement's snapshot; there is no lock on `businesses` or `reviews` before the aggregate
  read, so two concurrent transactions on the same business each compute from a snapshot that excludes the
  other's uncommitted row.

**Execution contexts:**
1. Inside `create_review` (definer = table owner): RLS on `businesses` not applied; UPDATE succeeds.
   `prevent_business_self_escalation` (0024 L20-L35) fires BEFORE UPDATE and passes because it only compares
   `status/owner_id/paid_until/published_at` (L26-L31), all unchanged. The bypass GUC is neither needed nor set.
2. Direct end-user UPDATE/DELETE on `reviews` (role `authenticated`): the trigger's UPDATE on `businesses` is
   subject to `businesses_owner_write` `using (is_business_owner(id))` (0022 L87-L88; `is_business_owner` =
   `owner_id = auth.uid()`, 0022 L35-L38) plus SELECT visibility (0024 L218-L226). For a reviewer who is not the
   owner, zero rows match; Postgres RLS filters silently, no error. Result: after an author edits rating or
   deletes a review, `rating_avg/review_count` keep their previous values until the next RLS-bypassing review
   write on that business. When the reviewer is the business owner, the update applies.
3. `delete_my_account` / `remove_staff` anonymization: trigger does not fire (no `rating` in SET).
4. FK cascades (booking delete, business delete): fire on DELETE in the context of the deleting role. No
   end-user DELETE path on `bookings` is noted in ORIENTATION (bookings only via RPCs).

**Other writers of `businesses.rating_avg/review_count`:** `businesses_owner_write` permits the owner to UPDATE
any column of own business (0022 L87-L88); `prevent_business_self_escalation` (0024 L20-L35) does not compare
`rating_avg` or `review_count`. So the owner can write the aggregate columns directly via PostgREST. No
column-level grants restrict this (no table GRANT/REVOKE in migrations). Nothing found that re-derives the
aggregate on read; the client displays the stored columns (salon/[idx].jsx L160-L161). The master page
computes its own average from rows (master-info/[masterId].jsx L88).

---

## `delete_my_account` (review-related part) in 0019_reviews.sql (L152-L194)

Last definition grep: only 0013 and 0019 define it; 0019 is last. SECURITY DEFINER (L155). L180-L183 anonymize
all of the caller's reviews before `delete from auth.users` (L192). This ordering is what lets the subsequent
FK `set null` on `reviews.client_id` pass the trigger (row already has `client_id null` → set-null is a no-op
match on zero rows). Reviews and their contribution to the aggregate are retained by design (comment L147-L151).

---

## Mobile client

- `reviews.js` L28-L36: `createReview` → RPC; returns `data[0]`. L38-L41 `updateReview` → direct PostgREST
  UPDATE of `{rating, comment}` filtered by `id`; RLS limits to own rows; an UPDATE matching zero rows returns
  no error, so the client treats it as success. L43-L46 `deleteReview` → direct DELETE (no screen caller found
  in the grep; exported only).
- `[bookingId].jsx`: rating gate `rating < 1` client-side (L49, L120); stars 1..5 (L101). No max length on
  comment (L109-L116). Chooses update vs create by whether `getReviewForBooking` returned a row (L30-L37,
  L53-L57); `getReviewForBooking` filters by `booking_id` only (reviews.js L18-L26) and, because SELECT is
  public, returns another user's review if `bookingId` belonged to someone else — the screen would then call
  `updateReview`, which RLS reduces to zero rows.
- Comments state the server is the authority (reviews.js L1-L5, [bookingId].jsx L4-L5); the client duplicates
  no checks.

---

**Cross-Function Dependencies (subsystem):**
- `auth.uid()` — black box, all identity decisions.
- `complete_booking` (0022 L221) — producer of `completed`.
- `prevent_business_self_escalation` (0024 L20) — fires on aggregate writes; does not cover aggregate columns.
- `is_business_owner` (0022 L35) — decides whether invoker-context recompute affects rows.
- Shared state: `reviews` (create_review, delete_my_account, remove_staff, author UPDATE/DELETE, FK cascades);
  `businesses.rating_avg/review_count` (recompute trigger, owner direct UPDATE, service_role).

**Open Questions:**
- Live-DB confirmation of table/function ownership and that `postgres` (function owner) bypasses RLS on
  `businesses` — the definer-context success of the recompute depends on it.
- Live-DB check for column-level privileges on `reviews`/`businesses` that are not in migrations (none in repo).
- Whether any path changes a `completed` booking's status or `client_id` afterwards (unclear; need to inspect
  cancel/reschedule/respond functions in 0015/0029).
- Whether any other process deletes `auth.users`/`profiles` without first anonymizing reviews (dashboard,
  scripts/*.js) — such a delete raises in `lock_review_identity` via the FK set-null.
- Whether a business owner/staff can be the `client_id` of a booking at their own business (create_booking
  rules) — create_review does not check membership.
