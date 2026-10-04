# 09 — Storage bucket `photos`, `business_photos`, master profile content

Scope: net current state after migrations 0001–0030 of every server-side path that writes media or
public profile content, plus the mobile client code that drives them. Files cited:

- `supabase/migrations/0001_init.sql` (tables `businesses`, `masters`)
- `supabase/migrations/0012_photos_storage.sql` (bucket + original storage policies)
- `supabase/migrations/0017_rls_hardening.sql` (bucket limits, `prevent_business_self_escalation`)
- `supabase/migrations/0022_admin_staff_subscription.sql` (`is_business_owner`, owner-only write policies, storage policy rewrite)
- `supabase/migrations/0024_salon_onboarding.sql` (`business_photos`, `limit_business_photos`, `sync_business_cover`, latest `prevent_business_self_escalation`)
- `supabase/migrations/0026_master_bio.sql`, `0027_fix_master_photo_policy.sql`, `0028_master_specialty.sql`, `0030_fix_function_grants.sql`
- `apps/mobile/src/utils/supabase/business.js`, `apps/mobile/src/app/business-photos/[businessId].jsx`,
  `apps/mobile/src/app/my-master-profile.jsx`, `apps/mobile/src/app/master/[masterId].jsx`,
  `apps/mobile/src/app/business-settings/[businessId].jsx`

Net current state of the objects analyzed:

| Object | Last definition |
|---|---|
| bucket `photos` (public=true) | 0012 L5-7; limits 0017 L81-84 |
| policy `photos_public_read` | 0012 L9-10 (never redefined) |
| policy `photos_business_write` | 0022 L138-148 |
| policy `photos_master_write` | 0027 L7-25 |
| table `business_photos` + RLS | 0024 L38-58 |
| `limit_business_photos` + trigger | 0024 L60-75 |
| `sync_business_cover` + trigger | 0024 L79-102 |
| `is_business_owner` | 0022 L35-38 |
| `businesses_owner_write` | 0022 L86-88 |
| `masters_owner_write` | 0022 L94-96 |
| `prevent_business_self_escalation` | 0024 L20-34 |
| `update_my_master_profile(text,text,text,int)` | 0028 L16-60; anon EXECUTE revoked 0030 L36 |

---

## Storage bucket `photos` and its policies

**Purpose:** Holds every image the app shows: salon gallery images under `business/<business_id>/…` and
master avatars under `master/<master_id>/…`. The comment at 0012 L1-4 states the design: the object path
itself is the access boundary; there is no separate registry of allowed files. Without these policies any
authenticated user could write anywhere in the bucket, and the URLs stored in `businesses.logo_url`,
`business_photos.url`, `masters.photo_url` point here.

**Inputs & Assumptions:**
- `objects.name` (text): the object key, chosen entirely by the uploading client
  (`business.js` L278, L324). Trust: untrusted.
- `objects.bucket_id`: chosen by the client (`.from('photos')`, `business.js` L255). Untrusted.
- `auth.uid()`: Supabase Auth (external black box), trusted to identify the JWT subject.
- Content bytes and declared `contentType`: untrusted (`business.js` L256, L279, L324).
- Precondition: `businesses.owner_id` correctly identifies the owner. Established by guard trigger
  `prevent_business_self_escalation` rejecting direct `owner_id` changes (0024 L26-28).
- Precondition: `masters.business_id` and `masters.user_id` correctly bind a master to a salon and a staff
  login. `masters_owner_write` (0022 L95-96) lets the owner set both columns to any value that keeps
  `is_business_owner(business_id)` true for the new row; no trigger on `masters` restricts columns
  (grep for `on public.masters` finds only policies and an index: 0001 L179-181, 0017 L73, 0022 L94-96).

**Outputs & Effects:** Grants or denies INSERT/UPDATE/DELETE/SELECT on `storage.objects` rows; the
Storage service (external) stores/serves the bytes. Public URLs `/object/public/photos/<name>` are served
because the bucket is public (0012 L5-7).

**Block-by-Block:**

```sql
-- 0012 L5-7
insert into storage.buckets (id, name, public)
values ('photos', 'photos', true)
on conflict (id) do nothing;
```
- **What:** Creates the bucket as public.
- **Why here:** First; policies reference `bucket_id = 'photos'`.
- **Assumes:** Everything written to the bucket is meant to be world-readable by URL.
- **Establishes:** Any object in `photos` is downloadable by anyone via the public-object endpoint,
  independent of `storage.objects` RLS (Supabase Storage semantics for public buckets — external black box).
- **Depended on by:** `uploadPhoto` returning `getPublicUrl` (business.js L258-259); all image rendering
  (`favorites.jsx` L92, `index.jsx` L106, `search.jsx` L101, `salon/[idx].jsx` L134).

```sql
-- 0017 L81-84
update storage.buckets
set file_size_limit = 5242880, -- 5 МБ
    allowed_mime_types = array['image/jpeg', 'image/png', 'image/webp']
where id = 'photos';
```
- **What:** Per-object size cap 5 MiB, MIME allow-list of three image types.
- **Assumes:** Storage enforces `allowed_mime_types` against something that reflects the real content.
  The client supplies `contentType` itself (business.js L256) derived from `ext`, which defaults to `'jpg'`
  (L276, L315, L323). What Storage compares against (declared header vs sniffed bytes) is not visible in
  this repo — nothing found establishing content-based checking.
- **Establishes:** Per-object size bound. No bound on object count per folder exists anywhere (no policy
  references a count; 0012, 0022, 0027).

```sql
-- 0012 L9-10
create policy "photos_public_read" on storage.objects
  for select using (bucket_id = 'photos');
```
- **What:** SELECT on every object row in the bucket for every role, including anon (no `to` clause).
- **Establishes:** Listing/metadata reads of all object names, including `business/<id>/…` of salons that
  are unpublished or blocked. This is independent of `business_photos_read` (0024 L53-54), which hides
  gallery *rows* of unpublished salons via `businesses` RLS (0024 L219-226). The bytes stay reachable by
  URL and the names stay listable.
- **Depended on by:** Storage upsert path (UPDATE requires the row be visible) — this policy makes every
  row visible, so visibility never narrows writes; narrowing comes only from the write policies below.

```sql
-- 0022 L138-148
create policy "photos_business_write" on storage.objects
  for all using (
    bucket_id = 'photos'
    and (storage.foldername(name))[1] = 'business'
    and public.is_business_owner(((storage.foldername(name))[2])::uuid)
  ) with check ( …same… );
```
- **What:** INSERT/UPDATE/DELETE (and SELECT) in `business/<uuid>/…` only when `auth.uid()` owns business
  `<uuid>`.
- **Name resolution:** `name` is unqualified (L142-143, L146-147) but is not inside a subquery: it is an
  argument to `storage.foldername` and to `is_business_owner` in the policy's own scope, whose only range
  table is `storage.objects`. It resolves to `objects.name`. Contrast 0026 L17-28 where the same
  unqualified `name` sat inside `exists (select 1 from public.masters m …)` and resolved to `masters.name`
  (documented at 0027 L1-6).
- **Callee `is_business_owner`** (0022 L35-38, internal): `select exists (select 1 from public.businesses
  where id = target_business_id and owner_id = auth.uid())`. SECURITY DEFINER, so it reads `businesses`
  without RLS. Returns false for NULL argument, for a non-existent id, and for anon (`auth.uid()` NULL makes
  `owner_id = NULL` unknown). All non-owner paths return false; no path returns true except an exact owner
  match.
- **Cast:** `((storage.foldername(name))[2])::uuid`. For a second segment that is not a valid uuid text,
  `text::uuid` raises `invalid_input_syntax_for_type` (22P02); it does not yield false. For a name with
  fewer than two folder segments, `[2]` is NULL and `NULL::uuid` is NULL → `is_business_owner(NULL)` is
  false. PostgreSQL does not guarantee left-to-right short-circuit of `AND` inside a policy expression, so
  whether the cast is evaluated for rows whose first segment is not `'business'` (or whose bucket is not
  `photos`) is planner-dependent. Outcome on the write path: a non-uuid segment produces an error, which
  also denies the write. Outcome on read/list paths: see Open Questions.
- **Overwrite / upsert:** The client uploads with `upsert: true` (business.js L256). An upsert over an
  existing object needs UPDATE, whose USING is evaluated against the *existing* row's `name` and WITH CHECK
  against the new row. Both evaluate the same folder-owner test, so an object under another business's
  folder cannot be overwritten or deleted by a non-owner of that business. Within one business folder, the
  owner can overwrite or delete any object regardless of who uploaded it; the policy never reads
  `objects.owner`/`owner_id` (L139-148).
- **Staff:** a staff login (business_members role staff) is not the owner, so `is_business_owner` is false;
  staff cannot write the business folder (the 0012 L17-20 membership-based version was replaced).
- **Path normalization:** the policy compares only segments 1 and 2 of `foldername`. Whether Storage
  rejects or normalizes keys containing `..`, empty segments, leading `/`, or percent-encoding before RLS
  sees `name` is Storage (external) behavior — open question.

```sql
-- 0027 L8-25
create policy "photos_master_write" on storage.objects
  for all using (
    bucket_id = 'photos'
    and (storage.foldername(objects.name))[1] = 'master'
    and exists (
      select 1 from public.masters m
      where m.id = ((storage.foldername(objects.name))[2])::uuid
        and (public.is_business_owner(m.business_id) or m.user_id = auth.uid())
    )
  ) with check ( …same… );
```
- **What:** Writes in `master/<uuid>/…` allowed to the owner of that master's salon, or to the staff user
  linked by `masters.user_id`.
- **Name resolution:** every reference is now `objects.name` (L11, L14, L19, L22). Grep of current
  policies finds no remaining unqualified `name` inside a subquery: `photos_business_write` has no subquery
  (0022 L139-148); `photos_public_read` does not reference `name` (0012 L10).
- **Subquery RLS:** `public.masters` inside `exists` is read under the caller's RLS; `masters_public_read`
  is `using (true)` (0001 L179), so every master row is visible and the subquery is decided only by the
  ownership predicate.
- **Cast:** same 22P02-on-non-uuid behavior as above (L14, L22).
- **Overwrite:** for one master folder, two principals can overwrite/delete each other's objects: the salon
  owner and the linked staff user (L15, L23). The client always writes the fixed key
  `master/<id>/photo.<ext>` with upsert (business.js L324, L256), so each upload replaces the previous
  object of the same extension.
- **Binding via owner-writable columns:** `m.user_id` and `m.business_id` are both owner-writable through
  `masters_owner_write` (0022 L95-96) with no column guard (nothing found). Who counts as "the staff of
  master X" for this policy is therefore whatever the owner last wrote in `masters.user_id`.

**Cross-Function Dependencies:**
- `is_business_owner` (internal, read above): false on all non-owner paths.
- `storage.foldername` (Supabase Storage SQL helper, external-source-not-in-repo): assumed to split on `/`
  and return all segments except the last. Not read; recorded as assumed.
- Supabase Storage API (external black box): applies size/MIME limits, decides upsert as INSERT…ON
  CONFLICT/UPDATE, serves public URLs.
- Callers: `uploadPhoto` (business.js L253-260), `addBusinessPhoto` cleanup remove (L284),
  `deleteBusinessPhoto` remove (L294).

**Open Questions:**
- unclear; need to inspect Storage's list/search implementation: whether a SELECT/list over
  `storage.objects` that encounters a row whose second segment is not a uuid (e.g. an object named
  `business/x/…` uploaded by service_role or an object in another bucket) raises 22P02 for every caller,
  given `FOR ALL` policies also apply their USING to SELECT and `AND` short-circuit is not guaranteed.
- unclear; whether Storage checks the uploaded bytes or only the declared Content-Type against
  `allowed_mime_types` (0017 L83).
- unclear; whether Storage normalizes `..`/empty segments in object keys before RLS evaluation.
- unclear; whether any other bucket exists whose policies interact with these (only `photos` is created in
  migrations: 0012 L5-7).

---

## Table `public.business_photos` and its RLS (0024 L38-58)

**Purpose:** Gallery of up to five photos per salon; the lowest-`position` row becomes `businesses.logo_url`
via `sync_business_cover`. `business_setup_status` counts its rows to decide the "photos" checklist item
(0024 L137, L161).

**Inputs & Assumptions:**
- Columns (L38-45): `business_id uuid not null` FK → businesses ON DELETE CASCADE; `url text not null`
  with no CHECK; `storage_path text` nullable with no CHECK (comment L42: NULL for photos migrated from an
  external `logo_url`); `position int not null default 0` with no CHECK and no UNIQUE; `created_at`
  default now() — client may supply it (no policy or trigger prevents it).
- Only index: non-unique `(business_id, position)` (L47).

**Policies:**

```sql
-- 0024 L53-58
create policy "business_photos_read" on public.business_photos
  for select using (exists (select 1 from public.businesses b where b.id = business_id));
create policy "business_photos_owner_write" on public.business_photos
  for all using (public.is_business_owner(business_id))
  with check (public.is_business_owner(business_id));
```
- **Read:** row visible iff the parent business row is visible under `businesses_public_read_active`
  (0024 L219-226: active + published + paid, or member, or platform admin). The inner `business_id`
  is unqualified inside a subquery over `businesses b`; `businesses` has no `business_id` column
  (0001 L95-110), so it resolves to `business_photos.business_id`.
- **Write:** owner of the row's `business_id`, for INSERT/UPDATE/DELETE. For UPDATE, USING checks the old
  row's business and WITH CHECK the new row's business; an owner of two salons can move a row between them.
- **Establishes:** only the owner writes rows. Does **not** establish anything about `url`,
  `storage_path`, or `position` content: an owner may insert or update `url` to any string, including a
  URL on any external host — nothing found constraining it (L41, L56-58). `storage_path` is likewise
  free text (L42).

**Cross-Function Dependencies:**
- Triggers: `business_photos_limit` BEFORE INSERT (L73-75); `business_photos_sync_cover` AFTER
  INSERT/UPDATE/DELETE FOR EACH ROW (L100-102).
- Client writers: `addBusinessPhoto` (business.js L276-287), `deleteBusinessPhoto` (L289-295),
  `setCoverPhoto` (L298-302). Reader `listBusinessPhotos` (L265-274).
- Migration backfill (L105-108) inserts one row per existing non-empty `logo_url` with `position 0` and
  `storage_path` extracted by regex (NULL when the URL is not a `/object/public/photos/` URL). This runs
  through both triggers.

**Open Questions:**
- unclear; whether any reader outside the mobile app (e.g. publish flow, admin screens) relies on
  `business_photos.url` pointing into the `photos` bucket.

---

## `public.limit_business_photos` in 0024_salon_onboarding.sql (L60-L75)

**Purpose:** Enforces at most five gallery rows per salon. The comment at L63-64 states the intent to
serialize concurrent uploads so two inserts cannot both observe four rows.

**Inputs & Assumptions:**
- `new.business_id` (uuid): from the inserted row. Trust: owner-chosen, already constrained by RLS WITH
  CHECK (`business_photos_owner_write`, L56-58). RLS WITH CHECK runs after BEFORE triggers in PostgreSQL,
  so the trigger executes for any `business_id` the inserter supplies, including one they do not own;
  the insert is rejected afterwards.
- SECURITY DEFINER, `search_path = public` (L61): reads `businesses`/`business_photos` without RLS.
- Volatile (default): each statement inside takes a fresh snapshot.

**Outputs & Effects:** returns `new` or raises `22023` (L67). Takes a row lock on `businesses`.

**Block-by-Block:**

```sql
-- L65
perform 1 from public.businesses where id = new.business_id for update;
```
- **What:** Row-level `FOR UPDATE` lock on the parent business row.
- **Why here:** before the count, so a concurrent inserter for the same business blocks here until the
  first transaction commits or aborts.
- **Assumes:** the business row exists. If `new.business_id` matches no row, no lock is taken and execution
  continues; the FK (L40) rejects the row later.
- **Establishes:** mutual exclusion among concurrent *inserts* for one `business_id`. Also blocks against
  any concurrent `UPDATE businesses` on that row (owner editing settings, `sync_business_cover`'s UPDATE
  from another transaction).
- **Depended on by:** L66 — the count is only race-free because of this lock combined with the fresh
  snapshot of the next statement (READ COMMITTED; after the wait the count sees the other transaction's
  committed row).

```sql
-- L66-68
if (select count(*) from public.business_photos where business_id = new.business_id) >= 5 then
  raise exception 'Можно загрузить не больше 5 фото' using errcode = '22023';
end if;
```
- **What:** rejects the sixth row.
- **Multi-row INSERT:** for a single `INSERT … VALUES (…),(…)` statement, a volatile row-level BEFORE
  trigger sees rows already processed by the same command (PostgreSQL trigger visibility rules), so the
  count includes earlier rows of the same statement.
- **Assumes:** rows only enter a business's set via INSERT. Nothing found enforcing that: the trigger is
  `before insert` only (L73-75), and `business_photos_owner_write` permits UPDATE of `business_id` to
  another business the same user owns (L56-58). Moving a row via UPDATE adds to the destination's count
  without passing through this function, so the "≤5 per business" invariant holds for INSERT paths only.
- **Assumes:** isolation level is READ COMMITTED (Supabase/PostgREST default). Under REPEATABLE READ the
  count would use the transaction snapshot and the lock would instead produce a serialization failure on
  the `FOR UPDATE` after a concurrent commit. PostgREST clients cannot change isolation level; nothing
  else needed.

**Cross-Function Dependencies:**
- Caller: trigger `business_photos_limit` (L73-75). Reached from client `addBusinessPhoto` (business.js
  L280-282) and the 0024 backfill (L105-108).
- Shared state: `businesses` row lock (also taken by `sync_business_cover`'s UPDATE, by owner UPDATEs via
  `businesses_owner_write`, and by RPCs that update `businesses`).
- Client mirror: `MAX_PHOTOS = 5` and `canAdd` (business-photos screen L14, L85) are UI-only.

**Open Questions:**
- None beyond the UPDATE-of-business_id path recorded above.

---

## `public.sync_business_cover` in 0024_salon_onboarding.sql (L79-L102)

**Purpose:** Keeps `businesses.logo_url` equal to the URL of the first gallery photo (lowest `position`,
then oldest `created_at`). Catalog, search, favorites and the salon page read only `logo_url`
(comment L77-78; client: catalog.js L29, L45, L49; favorites.js L8; salon/[idx].jsx L134).

**Inputs & Assumptions:**
- `new`/`old` row of `business_photos`; `v_business_id := coalesce(new.business_id, old.business_id)` (L82).
- SECURITY DEFINER, `search_path = public` (L80): the UPDATE on `businesses` and the subselect on
  `business_photos` run as the function owner, without the caller's RLS.
- Current value of GUC `bookspot.bypass_role_guard` (L83).

**Outputs & Effects:** UPDATE of `businesses.logo_url` for one business; GUC toggled and restored; returns
NULL (AFTER trigger, return value ignored).

**Block-by-Block:**

```sql
-- L82-83
v_business_id uuid := coalesce(new.business_id, old.business_id);
v_prev text := coalesce(current_setting('bookspot.bypass_role_guard', true), '');
```
- **What:** picks the business to recompute; saves the GUC.
- **INSERT:** `new` set → new business. **DELETE:** `new` is NULL → `old.business_id`.
  **UPDATE:** `new.business_id` non-null (column NOT NULL, L40) → always the *new* business. When an UPDATE
  changes `business_id` from A to B, only B is recomputed; A's `logo_url` keeps whatever it held,
  including the URL of the row that moved away. Nothing found recomputes A.
- `current_setting(…, true)` returns NULL when the GUC was never set in the session; `coalesce` maps that
  to `''`.

```sql
-- L85
perform set_config('bookspot.bypass_role_guard', 'on', true);
```
- **What:** transaction-local (`is_local = true`) bypass of guard triggers.
- **Why here:** the UPDATE at L86-93 fires `businesses_no_self_status_change`
  (`prevent_business_self_escalation`, 0024 L20-34, trigger 0017 L50-52). The guard checks only
  `status`, `owner_id`, `paid_until`, `published_at`; it does not check `logo_url`. The UPDATE changes only
  `logo_url`, so the guard would pass without the bypass too; the bypass additionally skips the
  `published_at`/`auth.role()` branch (0024 L29) — which also would not fire because `published_at` is
  unchanged.
- **Scope of effect while on:** every trigger evaluated between L85 and L95 in this transaction —
  the businesses UPDATE's BEFORE/AFTER triggers and anything they cascade into — sees the bypass on.

```sql
-- L86-93
update public.businesses b
set logo_url = (select p.url from public.business_photos p
                where p.business_id = v_business_id
                order by p.position, p.created_at limit 1)
where b.id = v_business_id;
```
- **What:** sets cover to the minimum-position photo's `url`, or NULL when the gallery is empty.
- **Assumes:** `business_photos.url` is a suitable public image URL. Nothing found constrains it (L41);
  whatever the owner inserts/updates there propagates into `logo_url`, which is shown in the public catalog.
- **Ordering:** ties in `position` are broken by `created_at`; equal `created_at` (e.g. multi-row insert in
  one transaction, `now()` is transaction start) leaves order to the executor. `created_at` is
  client-suppliable on INSERT (L44, no guard found).
- **Fires on every row change**, including UPDATE of `url` alone: an owner `UPDATE business_photos SET url
  = …` re-points the cover without any upload.
- **Business deleted:** cascade delete of photos (L40) fires this trigger with an `old.business_id` whose
  business row is being deleted; the UPDATE matches 0 rows.

```sql
-- L95-96
perform set_config('bookspot.bypass_role_guard', v_prev, true);
return null;
```
- **What:** restores the saved value (transaction-local).
- **Paths:** normal path restores. If L86-93 raises, L95 is skipped; the error aborts the statement and the
  enclosing (sub)transaction, and PostgreSQL rolls back GUC changes made inside an aborted
  (sub)transaction, so the bypass does not survive the error. If the caller had set `'on'` itself
  (e.g. `publish_business`, 0025 L37), `v_prev = 'on'` and it is restored to `'on'` — the trigger preserves,
  not clears, a caller's bypass.
- **Restoring `''`:** when the GUC was unset, it becomes the empty string for the rest of the transaction;
  guards compare `= 'on'` (0024 L23), so `''` behaves like off.

**Cross-Function Dependencies:**
- `prevent_business_self_escalation` (internal, 0024 L20-34): bypassed while L85-L95 runs.
- Caller: trigger only (L100-102); trigger functions cannot be invoked via `/rpc`.
- Shared state: `businesses.logo_url`, also directly writable by the owner (next section); GUC
  `bookspot.bypass_role_guard`, also set by 0002 L45, 0011 L22, 0022 L424/L455/L477/L501/L553, 0024 L206,
  0025 L37.
- Invariant coupling: "`logo_url` = first gallery photo" holds only immediately after a `business_photos`
  change. A later direct owner UPDATE of `logo_url` breaks it until the next gallery change.

**Open Questions:**
- unclear; whether any role reachable by clients can call `set_config('bookspot.bypass_role_guard', …)`
  directly (PostgREST exposes only configured schemas; `pg_catalog.set_config` is not in `public`). Not
  established in this module; need to inspect PostgREST `db-schemas` config and any `public` wrapper that
  forwards to `set_config`.

---

## Direct owner writes: `businesses.logo_url` and `masters.photo_url` / `bio` / `specialty`

**Purpose:** The owner edits salon and master cards with plain table UPDATEs from the client
(`updateBusiness`, business.js L237-240; `updateMaster`, L211-214).

**Policies and guards in force:**

```sql
-- 0022 L87-88
create policy "businesses_owner_write" on public.businesses
  for update using (public.is_business_owner(id)) with check (public.is_business_owner(id));
-- 0022 L95-96
create policy "masters_owner_write" on public.masters
  for all using (public.is_business_owner(business_id)) with check (public.is_business_owner(business_id));
```

- `businesses`: column-unrestricted UPDATE for the owner. The only column guard is
  `prevent_business_self_escalation` (0024 L20-34), covering `status`, `owner_id`, `paid_until`,
  `published_at`. `logo_url` (0001 L100) is not covered: the owner can set it to any text, including an
  external URL, without going through `business_photos` or Storage. Nothing found constraining its value.
  The client screen does not send `logo_url` (business-settings L73-84), but the PostgREST endpoint
  accepts it. Other unguarded columns on the same row include `rating_avg`, `review_count`
  (0019 L124-125), `description`, `name` — noted only because they share the same UPDATE path.
- `masters`: column-unrestricted INSERT/UPDATE/DELETE for the owner of the row's business. Constraints on
  content: `bio` ≤ 500 chars CHECK (0026 L10), `specialty` ≤ 40 chars CHECK (0028 L9),
  `experience_years` 0..70 CHECK (0028 L10). `photo_url` (0001 L160) has no CHECK; nothing found
  constraining it. `user_id` and `business_id` are also writable (see Storage section).
- Contrast with staff: `update_my_master_profile` applies a URL containment test to staff-supplied photo
  URLs (0028 L46). That test applies only to the RPC path; the owner's direct UPDATE path skips it.
- Client owner flow: `uploadMasterPhoto` uploads then `updateMaster(masterId, { photo_url: url })`
  (business.js L315-319), called from `master/[masterId].jsx` L106; profile save at L123-129 writes
  `name, active, bio, specialty, experience_years`.

**Open Questions:**
- unclear; whether `masters.user_id` re-pointing by an owner (to any profile id) is intended; it changes
  who passes `photos_master_write` (0027 L15) and who `update_my_master_profile` resolves to (0028 L32).
  Need to cross-reference the manage-accounts / link_staff analysis.

---

## `public.update_my_master_profile` in 0028_master_specialty.sql (L18-L60)

**Purpose:** Lets a staff login edit exactly its own master card's public fields (bio, photo, specialty,
experience) without an UPDATE policy on `masters` (rationale 0026 L4-7).

**Inputs & Assumptions:**
- `p_bio text` — untrusted. `p_photo_url text default null` — untrusted. `p_specialty text default ''` —
  untrusted. `p_experience_years int default null` — untrusted.
- Implicit: `auth.uid()`; EXECUTE granted to `authenticated` (L60), revoked from anon (0030 L36).
- SECURITY DEFINER, `search_path = public` (L26-27): the final UPDATE bypasses `masters` RLS.

**Outputs & Effects:** UPDATE of one `masters` row: `bio`, `specialty`, `experience_years` always
overwritten; `photo_url` overwritten only when `p_photo_url` is non-null.

**Block-by-Block:**

```sql
-- L32-35
select m.id into v_master_id from public.masters m where m.user_id = auth.uid() limit 1;
if v_master_id is null then raise exception … '42501';
```
- **What:** resolves the caller's master.
- **Assumes:** at most one master per `user_id`. Nothing found enforcing that: no UNIQUE on
  `masters.user_id` (0001 L155-162; grep finds none). With several, `limit 1` without `order by` picks an
  unspecified row.
- **Assumes:** a `user_id` match means the caller is staff of that master. The caller's role,
  `business_members` row, master `active`, business status are not checked. `masters.user_id` is set by
  `link_staff`/manage-accounts and is also owner-writable (0022 L95-96).
- **Establishes:** the row updated at L50-55 is one whose `user_id = auth.uid()`; anon/unauthenticated
  fails here (`auth.uid()` NULL matches nothing).

```sql
-- L36-44
char_length(coalesce(p_bio,'')) > 500 → 22023
char_length(trim(coalesce(p_specialty,''))) > 40 → 22023
p_experience_years not null and outside 0..70 → 22023
```
- Mirrors the table CHECKs (0026 L10, 0028 L9-10). Bio is measured untrimmed and stored trimmed (L51),
  so stored length ≤ checked length.

```sql
-- L46-48
if p_photo_url is not null and position(('/object/public/photos/master/' || v_master_id || '/') in p_photo_url) = 0 then
  raise exception 'Недопустимая ссылка на фото' using errcode = '22023';
end if;
```
- **What:** requires the literal substring `/object/public/photos/master/<own id>/` to appear somewhere in
  the URL.
- **Establishes:** the URL text contains that substring. It does **not** establish a scheme, host, prefix,
  or that the substring is in the path rather than the query/fragment: `position(... in ...)` is a
  containment test anywhere in the string. Nothing found constraining the host to this project's Supabase
  URL. `''` fails (position 0) and is rejected; NULL skips the check and keeps the old photo (L54).
- **Assumes:** that the referenced object exists. Nothing found verifying it.

```sql
-- L50-55
update public.masters m
set bio = trim(coalesce(p_bio, '')),
    specialty = trim(coalesce(p_specialty, '')),
    experience_years = p_experience_years,
    photo_url = coalesce(p_photo_url, m.photo_url)
where m.id = v_master_id;
```
- **What:** writes the four fields. Omitted arguments reset `specialty` to `''` and `experience_years` to
  NULL (defaults L21-22); the client therefore always passes all fields (my-master-profile.jsx L73, L97,
  comment L70-72).
- **Establishes:** staff cannot change `name`, `active`, `business_id`, `user_id` through this path.

**Cross-Function Dependencies:**
- Callers: `updateMyMasterProfile` (business.js L327-335) from my-master-profile.jsx L73 (photo upload then
  RPC) and L97 (save). The photo upload uses `uploadMasterPhotoFile` → `master/<masterId>/photo.jpg` with
  `masterId` from the auth store (my-master-profile.jsx L18, L69; business.js L323-325).
- Shared state: `masters` row also written by owner via `masters_owner_write` (0022 L95-96), which applies
  none of L36-48 except what table CHECKs duplicate.
- Invariant coupling: "a master's `photo_url` points into its own storage folder" holds only for writes via
  this RPC, and only in the substring sense above.

**Open Questions:**
- unclear; whether more than one `masters` row can carry the same `user_id` in practice (need to inspect
  `link_staff` and manage-accounts `create_staff`).

---

## Client code: `uploadPhoto`, `addBusinessPhoto`, `deleteBusinessPhoto`, `setCoverPhoto`, `uploadMasterPhoto*` (business.js L246-L335) and `business-photos/[businessId].jsx`

**Purpose:** Drives the writes above. Server-side policies are the authority; everything here is
reproducible or bypassable by any holder of a JWT calling PostgREST/Storage directly.

**Block-by-Block:**

```js
// business.js L253-260
async function uploadPhoto(path, base64, contentType) {
  … .upload(path, base64ToArrayBuffer(base64), { contentType, upsert: true });
  const { data } = supabase.storage.from('photos').getPublicUrl(path);
  return `${data.publicUrl}?t=${Date.now()}`;
}
```
- Upsert overwrites an existing key (permitted only within a folder the caller may write — see Storage
  section). The returned URL carries a `?t=` cache-buster (L259), so stored URLs are not equal to the bare
  object URL; `update_my_master_profile`'s containment test (0028 L46) accepts this form because it is a
  substring test.

```js
// business.js L276-287
const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const path = `business/${businessId}/gallery/${id}.${ext}`;
const url = await uploadPhoto(path, …);
const { error } = await supabase.from('business_photos').insert({ business_id: businessId, url, storage_path: path, position });
if (error) { await supabase.storage.from('photos').remove([path]); throw error; }
```
- Order: storage first, row second. On the sixth-photo rejection (`limit_business_photos`, 0024 L66-67)
  the uploaded object is removed by the client; nothing server-side removes it if the client does not.
  Storage object count is not bounded server-side (no policy references counts).
- `position` comes from the screen: `max(position)+1` over the locally loaded list, or 0 (screen L66).
  Two devices computing concurrently get the same value; `position` has no UNIQUE (0024 L43, L47).

```js
// business.js L289-295
const { error } = await supabase.from('business_photos').delete().eq('id', photo.id);
if (error) throw error;
if (photo.storage_path) await supabase.storage.from('photos').remove([photo.storage_path]);
```
- A DELETE filtered out by RLS returns success with zero rows; the client then attempts the storage
  removal anyway. That removal is itself gated by storage policies (owner of the folder in the path).
  `storage_path` is read back from the row, which the owner can set to any text (0024 L42).
- Removal result is not checked (L294).

```js
// business.js L298-302
const minPos = Math.min(...photos.map((p) => p.position));
update({ position: minPos - 1 }).eq('id', photoId);
```
- Cover is changed by moving one row below the current minimum. `position` is `int` (0024 L43): values
  decrease by one each time; any integer, including negative, is accepted. An owner can write any
  `position` directly (policy L56-58), e.g. to tie or reorder; the server recomputes the cover via
  `sync_business_cover` on each UPDATE.

```js
// business.js L315-325
uploadMasterPhoto: uploadMasterPhotoFile(...) then updateMaster(masterId, { photo_url: url })   // owner
uploadMasterPhotoFile: uploadPhoto(`master/${masterId}/photo.${ext}`, …)                         // owner or staff
```
- `masterId` for staff comes from client state (`useAuthStore`, my-master-profile.jsx L18); the server
  re-derives the staff's master from `auth.uid()` in the RPC (0028 L32) and from `masters.user_id` in the
  storage policy (0027 L15), so the client value is not trusted server-side.
- `ext` is always the default `'jpg'` at every call site found (screen L67; my-master-profile.jsx L69;
  master/[masterId].jsx L106).

**Open Questions:**
- None beyond those recorded per server object.
