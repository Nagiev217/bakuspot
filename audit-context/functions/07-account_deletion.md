# 07 — Account deletion and first-login flag

Targets:
- `public.delete_my_account()`: last definition is `supabase/migrations/0019_reviews.sql` L152-L194. The first definition is `0013_delete_account.sql` L22-L62. The 0013 grants (L61-L62) carry over because 0019 uses `create or replace`. A grep for `delete_my_account` over all migrations finds no later redefinition (0023 only mentions it in a comment, L2).
- `public.clear_must_change_password()`: `supabase/migrations/0022_admin_staff_subscription.sql` L568-L578. It is defined only once.

Abbreviations: `0001` = `0001_init.sql`, and so on. "Owner role" means the role that owns the function. That role is not shown in the migrations (see Open Questions).

---

## `delete_my_account` in supabase/migrations/0019_reviews.sql (L152-L194)

**Purpose:** Lets a signed-in user delete their own account. The function removes the `auth.users` row, and the delete cascades to `profiles` and from there to other tables. Before that, it rewrites the user's identity in `bookings` and `reviews` to a fixed placeholder and detaches any `masters` row linked to the user. The point is to keep booking and review history while removing the user's name, phone and id. Without this function, a user cannot delete their own `auth.users` row (0013 L4-L5 comment).

**Inputs & Assumptions:**
- No parameters.
- Implicit: `auth.uid()` (L159) comes from the request JWT `sub` claim. It is a black box (Supabase Auth). Trust: the claim is authenticated by the JWT signature. Whether the user still exists is not checked against `auth.users` before L192.
- Implicit: `public.profiles` row for `v_uid` (L167). A missing row leaves `v_role`/`v_business_id` NULL. No error is raised on that path.
- Implicit: execution context is SECURITY DEFINER with `search_path = public` (L155-L156). Writes to `bookings` succeed even though `bookings_no_direct_update` is `using (false)` (0001 L281). This holds because the definer role is exempt from RLS on these tables. Established by: Supabase table ownership. The migrations do not show that ownership (Open Questions).
- Implicit: the definer role has DELETE privilege on `auth.users` (L192). Established by: nothing in the migrations. It is confirmed empirically by `scripts/verify-release.js` L236-L237 and L254-L255.
- Callable by: `authenticated` (0013 L62). It is also callable by `anon` unless the Supabase default privileges were removed. 0030 L5-L8 records that default privileges grant EXECUTE to anon/authenticated directly, so `revoke ... from public` (0013 L61) does not remove them. 0030 does not list `delete_my_account` among its revokes (0030 L18-L39). The default-privilege change at 0030 L45 applies only to functions created after it. The anon path ends at L163-L164 because `auth.uid()` is NULL.

**Outputs & Effects:**
- Returns void.
- `bookings` rows with `client_id = v_uid`: `client_id` becomes NULL, `client_name` becomes `'Удалённый пользователь'` and `client_phone` becomes NULL (L174-L178). This happens for every status. `status`, `starts_at` and `expires_at` stay as they were.
- `reviews` rows with `client_id = v_uid`: `client_id` becomes NULL and `client_name` becomes `'Удалённый пользователь'` (L180-L183). `rating` and `comment` stay as they were.
- `masters` rows with `user_id = v_uid`: `user_id` becomes NULL (L185-L187).
- Deletes `auth.users` where `id = v_uid` (L192). The FK cascade chain is listed under Block L192.
- Does not set or read `bookspot.bypass_role_guard`. The GUC appears nowhere in L152-L194.
- On any error, the whole RPC transaction rolls back, including the anonymizing updates. PostgREST runs each RPC as a single transaction, and plpgsql has no exception block here.

**Block-by-Block:**

```sql
-- L159-L165
v_uid uuid := auth.uid();
...
if v_uid is null then
  raise exception 'Требуется авторизация' using errcode = '28000';
end if;
```
- **What:** Rejects calls with no authenticated subject.
- **Why here:** Every later statement filters on `v_uid`. With NULL, every `where x = v_uid` would match nothing, and the call would silently succeed doing nothing.
- **Assumes:** `auth.uid()` reflects the caller. That is Supabase Auth's job (black box).
- **Establishes:** `v_uid` is non-null for the rest of the body.
- **Depended on by:** L167, L178, L183, L187, L192.

```sql
-- L167-L172
select role, business_id into v_role, v_business_id from public.profiles where id = v_uid;
if v_role = 'business_owner' and v_business_id is not null then
  raise exception '...' using errcode = '23503';
end if;
```
- **What:** Refuses deletion when the profile says `business_owner` and `profiles.business_id` is set.
- **Why here:** It runs before any write, so a refused call leaves no partial anonymization.
- **Assumes:**
  - That "owns a business" is equivalent to `role='business_owner' AND profiles.business_id IS NOT NULL`. Established by: nothing found. Ownership is stored in `businesses.owner_id` (0001 L96), and that column is never queried here.
  - Paths where the two disagree:
    - (a) `admin_unlink_business` (0011 L22-L23) sets `profiles.business_id = NULL` but leaves `businesses.owner_id` unchanged.
    - (b) `set_platform_admin(uid, true)` (0022 L553-L556) sets `role='admin'` without touching `business_id` or `owner_id`.
    - (c) `set_platform_admin(uid, false)` sets `role='client'` (0022 L555) for a former admin who may still own a business.
  - On every one of these paths the guard at L169 does not fire. The later delete at L192 then hits the `businesses.owner_id → profiles(id)` FK, which has no `on delete` clause and so defaults to NO ACTION (0001 L96). That raises a foreign-key error and the whole transaction rolls back. The outcome is still a refusal, but it comes from the FK rather than from L170, with a different error message.
- **Establishes:** For `role='business_owner'` with a non-null `business_id`, nothing below runs.
- **Role branches:**
  - `client`: passes.
  - `staff`: passes even though `profiles.business_id` is non-null (link_staff sets it, 0022 L457). The check only matches `business_owner`.
  - `admin`: passes. No check for "last admin" (L167-L172).
  - `business_owner` with `business_id IS NULL`: passes to L174 (see above).
  - Missing profile (`v_role` NULL): `NULL = 'business_owner'` is NULL, so the branch is skipped and execution continues.
- **Locking:** The SELECT at L167 takes no row lock (no `FOR UPDATE`). A concurrent `admin_create_business`/`link_staff` on the same uid can commit between L167 and L192.
- **Depended on by:** The FK reasoning at L192.

```sql
-- L174-L178
update public.bookings
set client_id = null, client_name = 'Удалённый пользователь', client_phone = null
where client_id = v_uid;
```
- **What:** Anonymizes every booking where the caller is the client, with no status filter.
- **Why here:** It must run before L192. `bookings.client_id → profiles(id)` has no `on delete` clause (0001 L244), so NO ACTION applies, and any remaining row with `client_id = v_uid` blocks the profile cascade.
- **Assumes:** No booking with `client_id = v_uid` is inserted between this statement and L192. Established by: nothing in this function. A concurrent `create_booking` (0029 L321-L327, which inserts `client_id = v_uid`) that commits in that window leaves a row the UPDATE did not see. The FK then raises at L192 and everything rolls back. A `create_booking` that has not committed holds a FOR KEY SHARE lock on the profile row, so L192 waits for it.
- **Triggers fired:** `bookings_notify_after_update` (0018 L115-L117), which runs the 0029 body of `enqueue_booking_notifications` (0029 L689-L816).
  - Only `client_id`, `client_name` and `client_phone` change, so the condition at 0029 L723 (status/starts_at changed) is false.
  - None of the transition branches at L736-L780 match, because `old.status = new.status`.
  - Result: no outbox rows are inserted or deleted.
  - `bookings_require_bookable_business` is BEFORE INSERT only (0022 L196-L198), so it does not fire.
  - The EXCLUDE constraint (0029 L36-L38) is rechecked for the new tuple version. `master_id` and `during` are unchanged, so no new conflict can arise.
- **Effect by status:**
  - `pending` (future): the row stays `pending` with `client_id = NULL` and keeps holding the master's slot through the EXCLUDE constraint (0029 L38) and `assert_slot_bookable`/`get_availability` busy filters (0029 L129, L225). It is released only when `expire_booking_requests` cancels it (`expires_at <= now()`, 0029 L660-L662). `expires_at` is at most 2 h after creation (0029 L326). In the meantime staff can still `accept_booking` it (0029 L488-L521). `require_booking_staff` checks the staff side only (0029 L478-L484).
  - `proposed`: the client path `respond_to_proposal` requires `client_id = v_uid` (0029 L632). With NULL, nobody can answer, so the row waits for expiry (up to 12 h, 0029 L603). On expiry from `proposed`, the trigger sends a staff notification (0029 L761-L763).
  - `confirmed` (future): it stays confirmed and holds the slot indefinitely. It ends only when the business cancels (`cancel_booking` → `require_booking_access` owner/master branch, 0022 L210-L215; `cancel_reason` evaluates `NULL = uid` → NULL → `'business'`, 0029 L461) or completes it (0022 L243-L258). The resulting client notification is suppressed because `new.client_id is not null` is false (0029 L783).
  - `completed`/`cancelled`/`no_show`: history is preserved with the placeholder name.
- **Establishes:** After L178, no `bookings` row seen by this statement references `v_uid`.
- **Depended on by:** L192 (FK NO ACTION).

```sql
-- L180-L183
update public.reviews
set client_id = null, client_name = 'Удалённый пользователь'
where client_id = v_uid;
```
- **What:** Anonymizes the caller's reviews.
- **Why here:** The FK is `on delete set null` (0019 L21), so the cascade alone would NULL `client_id` but leave `client_name`. This UPDATE also overwrites the name.
- **Triggers fired:**
  - `reviews_lock_identity` BEFORE UPDATE (0019 L66-L68), last body at 0023 L10-L28. `v_anonymizing` is true when `new.client_id IS NULL AND new.client_name = 'Удалённый пользователь'` (0023 L13). That is exactly this UPDATE's target state, so the identity check at L18 passes and `updated_at` is not touched (L23-L25).
  - Before 0023 this UPDATE raised `22023` (0023 L1-L5).
  - `reviews_recompute_rating` fires only on `update of rating` (0019 L144), so it does not fire. `businesses.rating_avg`/`review_count` stay the same.
- **Assumes:** The literal `'Удалённый пользователь'` matches the trigger's literal exactly. Established by: the identical strings at 0019 L182 and 0023 L13.
- **Side note on the trigger:** `lock_review_identity` lets any UPDATE that reaches that target state through, not only this function's. That includes an authenticated author under `reviews_own_update` (0019 L37). After such an update `client_id` is NULL, and the author no longer passes `client_id = auth.uid()`.
- **Establishes:** No review row authored by `v_uid` carries the real name.

```sql
-- L185-L187
update public.masters set user_id = null where user_id = v_uid;
```
- **What:** Detaches a staff login from its master row.
- **Why here:** `masters.user_id → profiles(id)` has no `on delete` clause (0001 L158), so NO ACTION applies and an attached row would block the cascade at L192.
- **Staff path:** The master row, its schedule, its services and its bookings as master all remain (nothing here touches `master_id`-keyed tables). `staff_master_id()` (0022 L41-L46) and `require_booking_staff` (0029 L481) no longer resolve to anyone for that master. Only the business owner can act on its bookings.
- **RLS:** Bypassed for the definer. Owner-only write policy is `masters_owner_write` (0022 L95-L96).
- **Establishes:** No `masters` row references `v_uid`.

```sql
-- L192
delete from auth.users where id = v_uid;
```
- **What:** Deletes the Auth user. Every other removal is a side effect of the FK cascade.
- **Cascade chain, with every FK that references `profiles(id)`** (exhaustive grep of `references (public\.)?profiles` / `references profiles` over 0001-0030):
  - `profiles.id → auth.users(id) on delete cascade` (0001 L16): the profile row is deleted. `profiles_no_self_promotion` is BEFORE UPDATE only (0001 L53-L55), so it does not fire.
  - `business_members.user_id ... on delete cascade` (0001 L117): staff/owner membership rows are deleted.
  - `favorites.user_id ... on delete cascade` (0009 L5): deleted.
  - `notification_outbox.user_id ... on delete cascade` (0018 L28): all outbox rows addressed to this user are deleted, whether sent or unsent.
  - `reviews.client_id ... on delete set null` (0019 L21): already NULL after L180-L183, so this is a no-op.
  - `bookings.client_id` (0001 L244): NO ACTION. It must already be clear (L174-L178).
  - `masters.user_id` (0001 L158): NO ACTION. It must already be clear (L185-L187).
  - `businesses.owner_id` (0001 L96): NO ACTION. Nothing in this function clears it. If any `businesses` row has `owner_id = v_uid`, the delete raises a foreign-key error and everything rolls back. This is the effective guard for the owner-role mismatch paths listed under L167-L172.
  - `profiles.business_id → businesses(id)` (0001 L113): an outgoing reference, so it does not block.
- **Data not covered by the cascade:** `notification_outbox` rows addressed to *other* users (owner/staff) whose `body` text embeds the client name. That text is copied at enqueue time from `new.client_name` (0029 L698, L708, L711, L748, L763, L767, L770, L779; 0022 L366). Those rows have `user_id` = owner/master, are not cascaded, and are not rewritten by this function.
- **Black box:** Supabase `auth` schema dependents (identities, sessions, refresh tokens, MFA factors) and `storage.objects.owner`. Their FK behaviour is not defined in this repo.
- **Assumes:** The definer can DELETE from `auth.users`. Established by: nothing in the migrations, only empirical evidence (verify-release.js L236-L255).
- **Access tokens issued before deletion:** They remain signature-valid until expiry. This function does not revoke sessions, and the client only calls `signOut()` on its own session (profile.js L69). After deletion, `auth.uid()` in such a token still returns the deleted uuid.

**GUC (`bookspot.bypass_role_guard`):** This function does not call `set_config`. The only trigger in the cascade path that reads the GUC is `prevent_profile_privilege_escalation` (0017 L21-L35), and it is BEFORE UPDATE, which a DELETE does not fire. Nothing is set, so nothing can leak to the rest of the transaction. Cascaded statements in the same transaction could still see a GUC value set earlier in that transaction by someone else. Within one PostgREST RPC transaction nothing else runs first.

**Cross-Function Dependencies:**
- Callee `auth.uid()` (external black box): supplies the subject on all paths.
- Callee `delete from auth.users` (external black box: Supabase Auth schema): must accept the delete from the definer role and cascade to `profiles` (0001 L16).
- Trigger `enqueue_booking_notifications` (0029 L689-L816, internal): this function depends on it producing no rows for a change to identity columns only. It holds because L723 and L736-L780 all key on status/starts_at.
- Trigger `lock_review_identity` (0023 L10-L28, internal): this function depends on its anonymization exemption (L13, L18).
- Trigger `recompute_business_rating` (0019 L127-L145): not fired.
- Callers:
  - `apps/mobile/src/utils/supabase/profile.js` `deleteMyAccount` (L66-L70). It calls the RPC, throws on error, then `supabase.auth.signOut()`. It does no client-side role pre-check (comment L63-L65).
  - `apps/mobile/src/components/ProfileScreen.jsx` `confirmDeleteAccount` (L78-L88). It is reached via a two-step `Alert` (L58-L76) and is rendered for every signed-in role (L150-L159). The client trusts the server to refuse owners (L55-L57).
  - `scripts/verify-release.js` L236 (client role, as a test).
- Related path, not a caller: `manage-accounts` `remove_staff` (index.ts L149-L165) repeats the same anonymization (L157, L160-L161) and then `auth.admin.deleteUser`, as four separate non-transactional calls.
- Shared state:
  - `bookings`: written by create/reschedule/cancel/accept/decline/propose/respond/expire RPCs (0029).
  - `reviews`: create_review, plus own update/delete under RLS.
  - `masters.user_id`: link_staff 0022 L453, remove_staff.
  - `profiles`, `business_members`, `favorites`, `notification_outbox` (push-dispatch drains it), `businesses.owner_id`.
- Invariant couplings:
  - "No profile is referenced by a NO-ACTION FK at delete time" is established only for `bookings.client_id` and `masters.user_id`. For `businesses.owner_id` it is approximated by the role/business_id check (L169) and backstopped by the FK itself.
  - The anonymization literal is shared by this function, the review trigger (0023 L13) and `remove_staff` (index.ts L160-L161).

**Open Questions:**
- unclear: which role owns `delete_my_account`, and whether it has `BYPASSRLS`/table ownership and DELETE on `auth.users`. Need to inspect the live DB (`pg_proc.proowner`, `\dp auth.users`).
- unclear: whether `anon` currently has EXECUTE on `delete_my_account` and `clear_must_change_password`. Need `has_function_privilege('anon', ...)` on the live DB. 0030 did not revoke them.
- unclear: which `auth`-schema and `storage` tables reference `auth.users(id)`, and with what `on delete` behaviour. These are owned by Supabase and not defined in the repo.
- unclear: whether any code path can leave `businesses.owner_id = uid` while `role <> 'business_owner'` or `business_id IS NULL` in production (0011, set_platform_admin), and whether the resulting FK error is handled in the UI. ProfileScreen L84 shows `e.message` raw.
- unclear: how many future `pending/proposed/confirmed` bookings a deleted client can leave holding master slots, and whether any job ever closes anonymized `confirmed` rows. Nothing found besides manual business action.
- unclear: whether owner/staff `notification_outbox.body` texts containing the deleted client's name are ever purged. Need to inspect push-dispatch for retention or deletion of sent rows.

---

## `clear_must_change_password` in supabase/migrations/0022_admin_staff_subscription.sql (L568-L578)

**Purpose:** Clears `profiles.must_change_password` for the caller after first login with a temporary password. The flag is set to true by `admin_create_business` (0022 L426), `link_staff` (0022 L457) and `manage-accounts` `reset_password` (index.ts L144).

**Inputs & Assumptions:**
- No parameters.
- Implicit: `auth.uid()` (L574). If NULL, the `where` clause matches no rows and the function returns without error. There is no explicit authentication check.
- Assumption: the caller has actually changed the password before calling. Established by: nothing found. The SQL body (L574) reads no `auth.users` column (e.g. `updated_at`, `encrypted_password`), takes no argument, and does not compare against anything.
- Assumption: the flag is currently true. Not checked; the UPDATE is unconditional on the flag value (L574).
- Grants: `authenticated` (L578). `revoke ... from public` (L577) does not remove the default-privilege grants to `anon`/`authenticated` (0030 L5-L8), and 0030 does not revoke this function.

**Outputs & Effects:**
- Returns void. Executes `update public.profiles set must_change_password = false where id = auth.uid()` as definer (L570-L574).
- Fires `profiles_no_self_promotion` (0001 L53-L55; body 0017 L21-L35). `role`, `business_id` and `phone_verified` are unchanged, so it passes without the GUC. No GUC is set.

**Block-by-Block:**

```sql
-- L574
update public.profiles set must_change_password = false where id = auth.uid();
```
- **What:** A single unconditional clear of the caller's flag.
- **Assumes:**
  - The password was changed. Established by: nothing found on the server.
  - The client orders the calls `auth.updateUser({password})` then this RPC (profile.js L36-L41). If the RPC fails after `updateUser` succeeds, the password is changed but the flag stays true. `changeMyPassword` throws (L40).
- **Equivalent path:** `profiles_update_own` (0001 L32-L33) allows the owner to UPDATE any column of their row. The escalation guard covers only `role`, `business_id` and `phone_verified` (0017 L27-L32). So a direct `PATCH /profiles?id=eq.<uid>` with `must_change_password=false` reaches the same state without this function. The SECURITY DEFINER wrapper adds no restriction beyond RLS.
- **Where the flag is read:** Only by the client: `getMyProfile` (profile.js L12, L22) and the redirect gate in `app/index.jsx` L20 and `login.jsx` L47. A grep of the migrations and Edge Functions finds no server-side read of `must_change_password`.
- **Establishes:** After the call, the caller's `must_change_password` is false.

**Cross-Function Dependencies:**
- Callee `auth.uid()`: black box.
- Trigger `prevent_profile_privilege_escalation` (0017 L21-L35): passes on this path.
- Callers: `changeMyPassword` (profile.js L36-L41), which is called from `app/(auth)/change-password.jsx` L27. Afterwards the store sets `mustChangePassword: false` (L28).
- Shared state: `profiles.must_change_password`. Writers: admin_create_business (0022 L426), link_staff (0022 L457), manage-accounts reset_password (index.ts L144), seed.js L116, this function, and direct owner UPDATE under `profiles_update_own`.
- Invariant couplings: "A temporary password must be replaced before use" depends entirely on the client redirect (index.jsx L20). The server neither ties the flag to the password state nor gates any RPC/RLS on it.

**Open Questions:**
- unclear: whether the product intends `must_change_password` as a server-enforced control. Nothing found that enforces it.
- unclear: whether Supabase Auth `updateUser({password})` has any additional requirement (reauthentication, `secure_password_change`) configured in the project. Need to inspect the Auth settings, which are not in the repo.
