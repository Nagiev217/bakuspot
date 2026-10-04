# DOSSIER — BookSpot / SalonHub (audit-context-building synthesis)

Built from 13 per-function analyses in `audit-context/functions/`. This is context, not findings — the
hunting phase that follows decides which of these matter and with what severity.

## State map

| State | Written by | Invariant it should carry |
|---|---|---|
| `bookings` (status, starts_at/ends_at, expires_at, requested_starts_at, cancel_reason) | create_booking, reschedule_booking, cancel_booking, accept/decline/propose/respond, create_manual_booking, complete_booking, expire_booking_requests, delete_my_account | No two active (pending/proposed/confirmed) rows for one master overlap (EXCLUDE). Only `complete_booking` reaches completed/no_show. |
| `profiles.role/business_id/must_change_password/phone_verified` | handle_new_user, admin_create_business, link_staff, set_platform_admin, clear_must_change_password, delete_my_account, direct owner UPDATE (must_change_password only) | role/business_id/phone_verified locked by `prevent_profile_privilege_escalation` unless GUC bypass is on. **`must_change_password` is NOT in that guard** — any user can clear it on themselves directly. |
| `businesses.status/paid_until/published_at/owner_id` | admin RPCs, publish_business, direct owner UPDATE (other columns) | locked by `prevent_business_self_escalation` unless GUC bypass; `published_at` has a second bypass (`auth.role()='service_role'`). `rating_avg`/`review_count` are **not** covered by the guard and are owner-writable via `businesses_owner_write`. |
| `masters.user_id/business_id/photo_url/bio` | link_staff, manage-accounts remove_staff, update_my_master_profile (own row), **owner direct UPDATE via `masters_owner_write` (FOR ALL, no column restriction)** | Everything downstream (`require_booking_staff`, `photos_master_write`, `update_my_master_profile`'s self-lookup, `staff_master_id`) trusts `masters.user_id` as "this uid is linked staff" — but the owner can set it to any uid directly, bypassing `link_staff`/manage-accounts entirely. No UNIQUE constraint, so more than one master row can share a `user_id`. |
| `business_members(business_id, user_id, role)` | admin_create_business, link_staff, owner INSERT (business_members_owner_insert, 0017) | Grants `is_business_member`, which widens visibility of unpublished/blocked businesses, `business_photos`, `business_setup_status`. Owner INSERT policy checks only business ownership, not the added user's consent or role value. |
| `notification_outbox` | enqueue_booking_notifications (trigger), delete_my_account | RLS on, zero policies — unreachable to any client role. Drained only by push-dispatch (service_role). |
| `business_photos` | add/delete via client under owner RLS; `limit_business_photos` (5-cap, row-locked), `sync_business_cover` (writes `businesses.logo_url`) | 5-photo cap enforced only on INSERT, not after an owner UPDATEs `business_id` to move a photo into another owned business. `url`/`storage_path` have no CHECK tying them to the `photos` bucket. |
| `bookspot.bypass_role_guard` GUC | create_business, admin_unlink_business, admin_create_business, link_staff, admin_set_subscription, admin_set_business_status, set_platform_admin, sync_business_cover, publish_business | Transaction-local (`is_local=true`). Every setter except `sync_business_cover` turns it on and never turns it back off — it stays on for the rest of that transaction/request. Whether any client-reachable path can set it directly is unresolved (see below). |

## Trust boundaries

| Actor | Entrypoint | Reaches |
|---|---|---|
| anon (no JWT) | `get_availability`, `assert_slot_bookable`, catalog tables (services/masters/schedule/categories — `using(true)`), `photos` bucket read, `reviews` SELECT (`using(true)`, all columns) | Full public schedules of every master in every business, including unpublished/blocked ones (policy gap unconfirmed — see RLS dossier below); every review's `client_id`/`booking_id` alongside its text. |
| authenticated / client | `create_booking`, `reschedule_booking`, `cancel_booking`, `respond_to_proposal`, `create_review`, `delete_my_account`, `clear_must_change_password`, direct table RLS on `profiles`/`favorites`/`reviews` (own rows) | Anything a client role can reach is also reachable by a brand-new signup with no verification (`phone_verified` defaults false and is never checked by any booking/review RPC). |
| business_owner | all of the above plus `services/masters/schedule` writes (`is_business_owner`), `accept/decline/propose_booking_time`, `complete_booking`, `business_photos`, `publish_business`, `business_setup_status`, direct `businesses` UPDATE (minus guarded columns), direct `masters` UPDATE (**all columns, including `user_id`**) | Can mint arbitrary "staff" bindings by UPDATE on `masters.user_id`, bypassing the Edge Function's checks (existing-account-only, same-business, one-time) entirely. Can set `businesses.rating_avg`/`review_count` to anything. |
| staff (masters.user_id = uid) | own-master bookings (`require_booking_access`, `require_booking_staff`), `update_my_master_profile`, `master/<id>/` storage | Scoped correctly IF `masters.user_id` was set honestly — see above, it need not have been. |
| platform admin | `admin_*` RPCs via manage-accounts (service_role) and direct SQL (`admin_set_subscription`, `admin_set_business_status`, `admin_list_businesses` — EXECUTE granted to `authenticated`, identity check inside) | `admin_list_businesses` returns every owner's email from `auth.users` to any admin. |
| service_role (Edge Functions, cron, scripts) | `set_platform_admin`, `admin_create_business`, `link_staff`, `admin_unlink_business`, `expire_booking_requests`, `create_business` (EXECUTE revoked everywhere else since 0030) | `manage-accounts` is the only caller-identity gate for the first four; it derives authority from `profiles.role`/`businesses.owner_id`/`masters` rows read with the service_role client (no RLS), and none of the underlying RPCs re-check caller identity themselves — **the RPC's only protection is the GRANT**. |

## Fragility clusters

1. **`masters.user_id` as an unguarded trust anchor.** Three independent subsystems (booking-request
   authorization via `require_booking_staff`/`require_booking_access`, storage policy `photos_master_write`,
   and `update_my_master_profile`'s self-lookup) all treat "a `masters` row with `user_id = auth.uid()`" as
   proof of a legitimately granted staff login. The only legitimate writer is `link_staff` (service_role,
   behind manage-accounts' checks). But RLS policy `masters_owner_write` is `FOR ALL` with no column
   restriction, so the business owner can UPDATE `user_id` directly from the client, to any uuid, with no
   involvement of manage-accounts, no password exchange, and no uniqueness constraint stopping the same uid
   from being staff of unrelated masters.

2. **The booking-request state machine's locking is inconsistent.** `accept_booking`, `decline_booking`,
   `propose_booking_time`, `respond_to_proposal` all `SELECT ... FOR UPDATE` before checking status.
   `reschedule_booking`, `cancel_booking`, and `complete_booking` do not lock the row at all between their
   read and their `UPDATE ... WHERE id = ...`. Every one of these functions is reachable concurrently by
   different actors (client vs. staff vs. owner) on the same booking id.

3. **The `bypass_role_guard` GUC is never reset by eight of nine setters.** Functions that are supposed to
   make one narrow, audited change (e.g. "set this one date") leave the transaction-wide escalation guard
   off for every statement that follows in the same request/transaction. Whether PostgREST executes each RPC
   call in its own transaction (making this moot) or allows multiple statements per request is an open
   question in every function record that touches this GUC — it was asked independently by five different
   analyses, which is itself a signal.

4. **Self-service columns the escalation guards don't cover.** `profiles.must_change_password` and
   `businesses.rating_avg`/`review_count` are both freely UPDATE-able by their row owner under plain RLS,
   because the two guard triggers (`prevent_profile_privilege_escalation`, `prevent_business_self_escalation`)
   enumerate a fixed column list that doesn't include them. One is a client-only gate with apparently no
   server-side consumer; the other is public-facing data that's supposed to be an aggregate of `reviews`.

5. **Public exposure surface is broader than the UI shows.** `reviews_public_read` is `using(true)` with no
   column list, so `client_id` and `booking_id` are readable by anon alongside the review text — the app
   only displays `client_name`/`rating`/`comment`. Separately, `services`/`masters`/`master_schedule`/
   `master_exceptions` are all `using(true)` with no business-bookability or business-membership filter,
   unlike the `businesses` table itself (which was tightened in 0024 to require `published_at is not null`).

## Cross-function invariants worth stating once

- **"A booking's `master_id` belongs to its `business_id`"** is checked at every INSERT path
  (`create_booking` L285-L288, `create_manual_booking` 0022 L306-L309) but nothing re-checks it afterward.
  If an owner later moves a master to a different business they also own (`masters_owner_write` allows
  writing `business_id`), existing bookings referencing that master keep the old `business_id`, and
  `require_booking_staff`'s owner branch keys off `bookings.business_id`, not `masters.business_id` — so the
  two tables can state different owners for the same master without an error.
- **"`auth.uid()` identifies someone with a `profiles` row"** is assumed by `create_booking` (denormalizes
  `client_name`/`client_phone`, tolerates a miss) but required by the FK from `bookings.client_id` /
  `reviews.client_id` to `profiles(id)`. `handle_new_user` is the only insertion point for `profiles`, fired
  from Auth signup.
- **"Business must be bookable" is an INSERT-time check, not an UPDATE-time one.** `require_bookable_business`
  is `BEFORE INSERT` only. `reschedule_booking`, `accept_booking`, `respond_to_proposal`, `complete_booking`
  can all move a booking to `confirmed` or change its time for a business that has since gone unpublished,
  blocked, or unpaid.
- **The anonymization literal `'Удалённый пользователь'` is load-bearing across three independent writers**
  (`delete_my_account`, `lock_review_identity`'s exemption, `manage-accounts remove_staff`) with no shared
  constant — a typo in any one breaks either the delete flow (FK violation surfaces as a raw error to the
  user) or the review-identity lock (silently fails to exempt).

## Unenforced assumptions carried forward verbatim (`establishedBy: "nothing found"`)

Grouped by theme; see the per-function files for full context and line citations.

**Owner can self-escalate around guarded flows:**
- Owner can set `masters.user_id` to any uuid directly (09, 08, 03, 05, 11 all independently flag this).
- Owner can set `businesses.rating_avg`/`review_count` directly (06, 08).
- Owner can set `businesses.logo_url` / `masters.photo_url` to an arbitrary external URL, bypassing the
  photos-bucket containment check that only `update_my_master_profile` applies (09).
- Owner can UPDATE `business_photos.business_id` to move a photo between two businesses they own, sidestepping
  the 5-photo INSERT-time cap (09).
- Owner's `business_members` INSERT (adding a user as owner/staff) has no check on the target user's role,
  consent, or prior business (08).

**No re-validation after initial grant:**
- No function re-checks `services.active`/`masters.active`/business-bookability on reschedule, accept,
  propose, or respond (01, 02, 03, 04, 05).
- `service_masters` link is checked for the service's business only, never that the master is actually in
  that business (04, 05).
- `complete_booking` has no upper bound on booking age and no bookability check (05).

**Concurrency:**
- 3-active-bookings client cap is a snapshot count, not locked (01).
- Buffer-time enforcement between bookings is a snapshot read in `assert_slot_bookable`, not covered by the
  EXCLUDE constraint, which only covers raw interval overlap (01, 04).
- `reschedule_booking`/`cancel_booking`/`complete_booking` read-then-write without `FOR UPDATE` while
  `accept/decline/propose/respond` do lock (02, 03, 05).

**Input bounds:**
- `p_client_name`/`p_client_phone` (manual booking) and `client_name`/`client_phone` (profile-editable,
  denormalized into every booking and push body) have no length/content constraint (01, 05, 11, 12).
- `businesses.slot_step_min`/`buffer_min`/`cancel_window_hours` have no CHECK and are owner-writable; a
  non-positive `slot_step_min` makes `get_availability`'s slot-stepping loop non-terminating (04, 02).
- Review `comment` has no length cap (06).
- Bookings/services that cross local midnight or last ≥24h make `assert_slot_bookable`/`get_availability`
  disagree or raise an unmapped range-construction error (01, 04, 05).

**Push / notification pipeline:**
- `push-dispatch`'s only caller gate is the platform's default JWT verification — nothing in the function
  itself confirms the caller is the service_role cron job, and no code in the repo disables default
  verify_jwt for it, so the actual protection level depends on Supabase project settings not visible in the
  repo (12).
- `fcm_token` has no format/ownership constraint; `savePushToken` writes whatever string the client sends
  under plain own-row RLS (12, 13).
- Expo push responses are checked only for HTTP status; ticket-level per-recipient errors (invalid token,
  device not registered) are never read, so `sent_at` is set even for pushes Expo itself rejected per-ticket
  (12).

**Auth / session:**
- `must_change_password` has no server-side enforcement found anywhere outside the client's own routing gate
  (`app/index.jsx`) — a user can clear it on themselves via direct UPDATE or the RPC without having changed
  anything (13, 08).
- Session tokens are stored in plain AsyncStorage, not SecureStore (13).
- Notification-tap deep-link routing interpolates `data.bookingId` into a route path with no validation of
  its shape (12, 13).

## Open questions carried forward (unresolved — not findings)

- **Function ownership / BYPASSRLS on the live DB.** Nearly every analysis (01, 02, 03, 04, 05, 06, 08, 09,
  10) separately asked who owns these SECURITY DEFINER functions and whether that role has BYPASSRLS, since
  every claim that a definer function "sees all bookings" / "writes businesses despite owner RLS" depends on
  it. This is the single highest-value thing to check first in the hunting phase — it resolves roughly a
  dozen "assumption, nothing found" entries at once.
- Whether any client-reachable path can call `set_config('bookspot.bypass_role_guard', ...)` directly
  (exposed schemas, PostgREST settings passthrough, pg_graphql) — asked independently by 08, 09, 10.
- Live `has_function_privilege` / `pg_default_acl` check that 0030's revokes and the new default-privilege
  policy actually hold for every function listed, and for any function added after 0030 without an explicit
  grant (10, 08).
- Whether PostgREST (or Supabase's RPC transport) runs each `/rpc/<name>` call in its own transaction — this
  decides whether the un-reset `bypass_role_guard` GUC can ever leak into a later unrelated statement from
  the same session (03, 08, 09, 10).
- Live data: do any `masters` rows already share a `user_id`? Does any `business_members` row lack a
  corresponding `profiles.business_id`/`businesses.owner_id`? (08, 09, 10)
- `push-dispatch` deployment config (`verify_jwt` on/off) and whether Expo's enhanced push security
  (access-token-authenticated push) is enabled (12).
- Whether Supabase Auth's remote settings (password length, `secure_password_change`, email confirmation)
  match the permissive local `config.toml` defaults quoted by analysis 13 — the repo has no record of the
  production settings.
