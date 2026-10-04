# Orientation — BookSpot / SalonHub (audit-context-building, phase 1)

Repo root: `C:\Users\Ferid\Downloads\bookspot`. Language: SQL (Postgres 15, plpgsql) for all server logic;
TypeScript/Deno for two Edge Functions; JavaScript (React Native / Expo) for the client.

Migrations are applied in file-number order and many functions are redefined later with
`create or replace`. **Always analyze the LAST definition** of a function (highest-numbered migration that
defines it). `grep -n "function public.<name>(" supabase/migrations/*.sql` lists them.

## Modules
| Module | Path | Role |
|---|---|---|
| Schema, RLS, RPCs, triggers, cron | `supabase/migrations/0001…0030_*.sql` | the entire server-side authority |
| manage-accounts | `supabase/functions/manage-accounts/index.ts` | creates Auth users (owner/staff), resets passwords, removes staff — runs with service_role |
| push-dispatch | `supabase/functions/push-dispatch/index.ts` | drains `notification_outbox` to Expo Push; invoked by pg_cron with service_role bearer |
| Mobile client | `apps/mobile/src` | Expo app; talks to Supabase with the public anon key + user JWT |
| Scripts | `scripts/*.js` | seed / verify, run locally with service_role key |

## Actors and trust
- **anonymous** (anon key, no JWT) — untrusted. The anon key ships inside the app.
- **client** (authenticated, profiles.role='client') — untrusted.
- **staff** (role='staff', masters.user_id = uid, business_members row role='staff') — semi-trusted, scoped to own master.
- **business_owner** (businesses.owner_id = uid) — semi-trusted, scoped to own business.
- **platform admin** (profiles.role='admin') — trusted; checked by `is_platform_admin()`.
- **service_role** (Edge Functions, scripts, pg_cron) — trusted.
- External black boxes: Supabase Auth (`auth.users`, `auth.uid()`, `auth.role()`), Expo Push API, Supabase Storage.

Anyone with the anon key can call any `public` function they have EXECUTE on via PostgREST `/rpc/<name>`, and
read/write any table subject only to RLS. Function grants as of now (verified on the live DB after 0030):
server-only (no anon/authenticated EXECUTE): `set_platform_admin`, `admin_create_business`, `link_staff`,
`admin_unlink_business`, `expire_booking_requests`, `require_booking_staff`, `create_business`.
Everything else in `public` is executable by `authenticated`, and most also by `anon`.

## Entrypoints
- PostgREST RPC: create_booking, reschedule_booking, cancel_booking, accept_booking, decline_booking,
  propose_booking_time, respond_to_proposal, create_manual_booking, complete_booking, create_review,
  delete_my_account, clear_must_change_password, publish_business, business_setup_status,
  update_my_master_profile, admin_list_businesses, admin_set_subscription, admin_set_business_status,
  get_availability, assert_slot_bookable, business_is_bookable, is_*/staff_master_id helpers.
- PostgREST table access under RLS: profiles, businesses, business_members, services, masters,
  service_masters, master_schedule, master_exceptions, master_exception_intervals, bookings, reviews,
  favorites, business_photos, categories, notification_outbox (RLS on, no policies).
- Storage bucket `photos` (public read): policies `photos_business_write` (business/<id>/…),
  `photos_master_write` (master/<id>/…).
- Auth signup → trigger `handle_new_user` creates the profile row.
- Edge Function `manage-accounts` (POST, user JWT): actions create_business_with_owner, create_staff,
  reset_password, remove_staff.
- Edge Function `push-dispatch` (POST, invoked by pg_cron with service_role bearer from Vault).
- pg_cron: push-dispatch every minute; `expire_booking_requests()` every minute.

## Persistent state (written by)
- profiles.role / business_id / must_change_password / phone_verified — handle_new_user, admin_create_business,
  link_staff, set_platform_admin, clear_must_change_password, delete_my_account; guarded by trigger
  `prevent_profile_privilege_escalation` (GUC `bookspot.bypass_role_guard`).
- businesses.status / paid_until / published_at / owner_id — admin RPCs, publish_business; guarded by
  `prevent_business_self_escalation`.
- bookings — only via RPCs (no INSERT/UPDATE/DELETE policy for users); EXCLUDE constraint on
  (master_id, during) where status in ('pending','proposed','confirmed'); trigger require_bookable_business.
- reviews — create_review RPC + own update/delete under RLS; trigger lock_review_identity; rating aggregate
  trigger recompute_business_rating.
- notification_outbox — trigger enqueue_booking_notifications; drained by push-dispatch.
- business_photos — owner under RLS; triggers limit_business_photos, sync_business_cover.
- masters.user_id — link_staff / manage-accounts remove_staff.

## Bypass mechanism to keep in mind
Several SECURITY DEFINER functions set the GUC `bookspot.bypass_role_guard = on` (transaction-local) to
skip the escalation-guard triggers. Whether a user can set that GUC themselves, and whether it stays on for
the rest of the transaction, is part of what must be understood.
