# Push-notification pipeline

Components analyzed (last definitions):

| Component | File | Lines |
|---|---|---|
| Edge Function handler | `supabase/functions/push-dispatch/index.ts` | L1-L103 |
| Table `notification_outbox` | `supabase/migrations/0018_push_outbox.sql` | L26-L44 |
| Type constraint (replaced) | `supabase/migrations/0029_booking_requests.sql` | L42-L47 |
| Trigger fn `enqueue_booking_notifications` (LAST def) | `supabase/migrations/0029_booking_requests.sql` | L689-L816 |
| Trigger bindings | `supabase/migrations/0018_push_outbox.sql` | L111-L117 |
| pg_cron job + Vault read | `supabase/migrations/0018_push_outbox.sql` | L123-L135 |
| Token column | `supabase/migrations/0001_init.sql` | L23 |
| profiles RLS / guard | `0001_init.sql` L27-L33, L53-L55; `0017_rls_hardening.sql` L21-L35; `0022_admin_staff_subscription.sql` L81 |
| Client token registration | `apps/mobile/src/utils/notifications.js` | L1-L60 |
| `savePushToken` | `apps/mobile/src/utils/supabase/profile.js` | L43-L50 |
| Tap routing | `apps/mobile/src/app/_layout.jsx` | L102-L118 |

Note on naming: the task brief says "push token column"; the actual column is `profiles.fcm_token text` (0001 L23). It stores Expo push tokens, not FCM tokens (notifications.js L43-L44).

---

## `push-dispatch` handler in supabase/functions/push-dispatch/index.ts (L17-L103)

**Purpose:** Drains up to 50 due rows of `notification_outbox` per invocation into one Expo Push API request, marks rows sent or increments `attempts`, and stamps `bookings.reminder_sent_at` for delivered reminders. Without it no push leaves the system; the outbox only grows.

**Inputs & Assumptions:**
- `req` (Request): HTTP request. Only `req.method` is read (L18). Headers and body are never read anywhere in L17-L103. Trust: whatever the platform gateway admits.
- Implicit: env `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` (L13-L14), both non-null-asserted with `!` and not validated. Wall clock `new Date()` (L28, L60, L86, L91).
- Caller identity: the handler performs no authentication or authorization of its own. The header comment (L1-L5) states that auth is delegated to Supabase's built-in JWT verification (verify_jwt), and that `--no-verify-jwt` is "not used". Establishment of that claim:
  - `supabase/config.toml` contains no `[functions.push-dispatch]` section and no `verify_jwt` key (grep for `functions`/`jwt` in config.toml returns only unrelated lines 19, 164, 166, 280, 285, 379). Therefore the repository leaves verify_jwt at the platform default.
  - The deploy instruction in 0018 L17 is `supabase functions deploy push-dispatch` with no `--no-verify-jwt`.
  - What the platform's verify_jwt admits is outside the repo: it checks that the bearer is a valid JWT signed by the project's JWT secret. It does not require `role = service_role`. The anon key (ORIENTATION: ships inside the app) and any authenticated user's access token are such JWTs.
  - Check inside the function that the bearer's role is `service_role`: **nothing found**.
- Preconditions: the caller is pg_cron (ORIENTATION L15, L48). Established by: nothing in the handler; the only gate is the platform gateway.

**Outputs & Effects:**
- Response JSON `{sent, undeliverable}` 200 (L102), `{sent:0}` 200 (L37), `{error}` 500 (L34), or 405 (L19).
- Writes to `notification_outbox.sent_at` (L60, L86), `notification_outbox.attempts` (L97), `bookings.reminder_sent_at` (L91), all via the service_role client (L22), which bypasses RLS.
- External: one POST to `https://exp.host/--/api/v2/push/send` (L74-L78), no Expo access-token header (L76).

**Block-by-Block:**

```ts
// L18-L20
if (req.method !== 'POST') return new Response('method not allowed', { status: 405 });
```
- **What:** method filter.
- **Assumes:** nothing else needs checking; it is the only request-dependent branch in the handler.
- **Establishes:** only POST reaches the drain.
- **Depended on by:** nothing; any POST that clears the gateway executes a full drain.

```ts
// L22
const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);
```
- **What:** service_role client built from env, independent of the incoming `Authorization` header.
- **Establishes:** all subsequent DB operations run with RLS bypassed, regardless of who called.
- **Depended on by:** L24-L31 (reading an RLS-no-policy table, 0018 L44), L41 (reading other users' `fcm_token`, otherwise blocked by `profiles_select_own` 0001 L29-L30), L60/L86/L91/L97 writes.

```ts
// L24-L31
.from('notification_outbox').select('id, user_id, booking_id, type, title, body, data, attempts')
  .is('sent_at', null).lte('send_after', now).lt('attempts', 5).order('send_after').limit(50)
```
- **What:** selects up to 50 unsent, due rows with fewer than 5 attempts, oldest `send_after` first.
- **Why here:** defines the batch; everything downstream acts on exactly these ids.
- **Assumes:** only one invocation processes a given row. Row claiming / locking (e.g. `FOR UPDATE SKIP LOCKED`, a `claimed_at` column, or an atomic update-returning): **nothing found**. Two overlapping invocations (cron tick plus any other admitted caller, or a slow tick overlapping the next) select the same rows and each POST them to Expo.
- **Assumes:** `attempts >= 5` rows are terminal. They are never selected again (L29) and never get `sent_at`; they remain in the table permanently and keep matching the partial index `notification_outbox_pending_idx` (0018 L40, predicate `sent_at is null`).
- **Establishes:** `rows` ⊆ due, unsent, attempts<5.

```ts
// L33-L38
if (error) return 500; if (!rows || rows.length === 0) return {sent:0};
```
- **What:** early exits. No writes on either path.

```ts
// L40-L42
const userIds = [...new Set(rows.map(r => r.user_id))];
const { data: profiles } = await supabase.from('profiles').select('id, fcm_token').in('id', userIds);
const tokenByUser = new Map((profiles ?? []).map(p => [p.id, p.fcm_token]));
```
- **What:** looks up current token per recipient.
- **Assumes:** the profiles query succeeds. Its `error` is not destructured or checked (L41). On error `profiles` is null, `tokenByUser` is empty (L42), and **every** row in the batch falls into `undeliverable` (L50-L56) and is marked sent at L60. Check for this path: **nothing found**.
- **Assumes:** `fcm_token` belongs to, and is only held by, the device of `user_id`. Established by: nothing found (see token-write analysis below — any user can write any string, no uniqueness).
- **Note:** token is read at dispatch time, not at enqueue time; a token change between enqueue and dispatch redirects the push to the new token.

```ts
// L48-L57
if (token && typeof token === 'string' && token.startsWith('ExponentPushToken')) deliverable.push({...row, token});
else undeliverable.push(row.id);
```
- **What:** the only token validation: prefix `ExponentPushToken`.
- **Assumes:** all valid Expo tokens carry that prefix. Expo also documents an `ExpoPushToken[...]` form; such a token would be classified undeliverable. Unclear which form `getExpoPushTokenAsync` returns for this project (open question).
- **Establishes:** `deliverable[i].token` is a string with that prefix; nothing about its format beyond the prefix or its ownership.

```ts
// L59-L61
if (undeliverable.length > 0) update({ sent_at: now }).in('id', undeliverable);
```
- **What:** tokenless rows are marked sent (dropped) immediately, not retried. Comment L44-L47 states the intent.
- **Assumes:** the update succeeds; result not checked. On failure the rows are reprocessed next tick (idempotent outcome).
- **Effect:** `sent_at` is overloaded — it means "sent" or "dropped as undeliverable"; no column distinguishes them.

```ts
// L64-L70
const messages = deliverable.map(r => ({ to: r.token, title: r.title, body: r.body,
  data: { bookingId: r.booking_id, type: r.type, ...(r.data ?? {}) } }));
```
- **What:** builds Expo messages. `title`/`body` are taken verbatim from the outbox row.
- **Assumes:** `r.data` keys do not collide with `bookingId`/`type`. The spread comes **after** both keys, so any `bookingId` or `type` key in `outbox.data` overrides the server-computed values. Established by: the trigger never writes `data` (all inserts at 0029 L727-L732, L784-L785, L789-L801, L806-L811 omit the column → NULL), and the table has RLS with no policies (0018 L42-L44) so only service_role / SECURITY DEFINER code can insert. No other writer of `notification_outbox.data` found in migrations (grep of `notification_outbox` across migrations hits only 0018, 0022, 0029, 0030-comment).
- **Assumes:** batch ≤ Expo's per-request limit (100); 50 holds by L15/L31.

```ts
// L72-L82
try { const resp = await fetch(EXPO, {POST, JSON}); pushOk = resp.ok; } catch { pushOk = false; }
```
- **What:** one HTTP call for the whole batch; success = HTTP 2xx.
- **Assumes:** HTTP 2xx means every message was accepted. Expo returns per-message tickets in the response body (`status: 'error'`, e.g. `DeviceNotRegistered`) with an overall 200; the body is never read (L79). Ticket / receipt processing: **nothing found**. Clearing or invalidating `profiles.fcm_token` on a rejected token: **nothing found** in the handler or elsewhere (grep `fcm_token` hits only 0001 L23, profile.js L48, index.ts L41-L42).
- **Assumes:** a non-2xx response is transient. A whole-request 4xx (e.g. one malformed message, or mixed-project tokens) fails all 50 rows together and increments each (L96-L98); after 5 ticks every row in that batch becomes terminal.
- **Timeout:** no `AbortController`/timeout on the fetch; bounded only by the Edge runtime limit.
- **No Expo access token** header (L76). If the Expo project enabled "enhanced push security", every send fails; conversely, successful delivery implies the project accepts unauthenticated sends to its tokens.

```ts
// L84-L92  (success)
update({ sent_at: now }).in('id', ids); sent = deliverable.length;
reminderIds = deliverable.filter(r => r.type === 'booking_reminder').map(r => r.booking_id);
if (reminderIds.length) bookings.update({ reminder_sent_at: now }).in('id', reminderIds);
```
- **What:** marks the batch sent; stamps bookings for reminders.
- **Assumes:** the L86 update succeeds; result unchecked. If it fails after Expo accepted, the rows are re-sent next tick (at-least-once, not exactly-once).
- **Effect on bookings:** L91 is an UPDATE on `public.bookings` and fires `bookings_notify_after_update` (0018 L115-L117) → `enqueue_booking_notifications`. With status and starts_at unchanged, 0029 L723 is false and none of the transition branches L736-L780 match, so it enqueues nothing. Other bookings UPDATE triggers (e.g. `require_bookable_business`, ORIENTATION L58) also fire under service_role; their behaviour on this update is outside this analysis (open question).
- `booking_id` may be NULL in principle (0018 L29 nullable); reminders always carry `new.id` (0029 L729, L808).

```ts
// L93-L99  (failure)
for (const r of deliverable) update({ attempts: r.attempts + 1 }).eq('id', r.id);
```
- **What:** per-row read-modify-write increment using the value read at L26.
- **Assumes:** no concurrent invocation updated `attempts` in between; lost updates are possible under overlap (both write `old+1`). Result unchecked.
- **No backoff:** retried on the next cron tick (comment L7-L10).

**Cross-Function Dependencies:**
- `createClient` (external-source-available, supabase-js): service_role client; depended on to bypass RLS.
- PostgREST over service_role (external): L24-L31, L41, L60, L86, L91, L97. Error results checked only at L33.
- Expo Push API (external-black-box): depended on for HTTP-status semantics only.
- Supabase Functions gateway verify_jwt (external-black-box): the sole caller gate.
- Callers: pg_cron job `push-dispatch-every-minute` (0018 L123-L135); any HTTP client holding a JWT the gateway accepts.
- Shared state: `notification_outbox` (also written by `enqueue_booking_notifications`; cascaded by deletes of `profiles` 0018 L28 and `bookings` 0018 L29), `profiles.fcm_token` (written by clients via RLS), `bookings.reminder_sent_at` (only writer found is L91).

---

## Table `notification_outbox` (0018 L26-L44; constraint 0029 L42-L47)

- Columns: `user_id` NOT NULL FK profiles ON DELETE CASCADE (L28); `booking_id` nullable FK bookings ON DELETE CASCADE (L29); `type` checked (L30, replaced by 0029 L43-L47 with seven values: booking_confirmed, booking_reminder, booking_cancelled, new_booking_business, booking_proposed, booking_declined, proposal_answered); `title`, `body` NOT NULL (L31-L32); `data jsonb` nullable (L33); `send_after` default now() (L34); `sent_at` (L35); `attempts` default 0 (L36).
- RLS enabled, zero policies (L42-L44): anon/authenticated cannot select/insert/update/delete. Writers: `enqueue_booking_notifications` (SECURITY DEFINER), service_role.
- No uniqueness on (booking_id, type, user_id): duplicate rows for the same event are not prevented at the table level.
- `title`/`body` are computed and frozen at enqueue time; later changes to `client_name`/`service_name` do not propagate.

---

## `enqueue_booking_notifications` in supabase/migrations/0029_booking_requests.sql (L689-L816)

**Purpose:** AFTER INSERT/UPDATE row trigger on `bookings` (bindings 0018 L111-L117, still attached; 0022 and 0029 only `create or replace` the function body) that turns booking state transitions into outbox rows for the client and for "the salon".

**Inputs & Assumptions:**
- `new`, `old` (bookings rows), `TG_OP`. Trust: semi-trusted — rows produced by booking RPCs (create_booking, create_manual_booking, accept/decline/propose/respond, cancel, reschedule, expire, complete) or by service_role.
- SECURITY DEFINER, `search_path = public` (L692-L693): insert into RLS-locked outbox regardless of invoker.
- `new.client_name` source: profiles.name of the booking client (create_booking, e.g. 0016 L264, L289-L292) — user-editable through `updateProfile` (profile.js L52-L58) under `profiles_update_own`; or free text typed by staff in `create_manual_booking` (0016 L408, L436-L439); or `'Удалённый пользователь'` after account deletion (0013 L46). Content restrictions on name length/characters for push: nothing found in this function.
- `new.service_name`: copied from services at booking creation (0016 L289-L292).
- Precondition: `new.starts_at` non-null (used unguarded L696).

**Outputs & Effects:** inserts into / deletes from `notification_outbox`; returns `new` (L814).

**Block-by-Block:**

```sql
-- L696-L703
v_when := to_char(new.starts_at at time zone 'Asia/Baku', 'DD.MM HH24:MI');
v_client := coalesce(new.client_name, 'Клиент');
```
- Fixed Baku timezone for all recipients. `v_client` is the only client-identifying datum placed into bodies; `client_phone` is not referenced anywhere in L689-L816.

```sql
-- L705-L717  INSERT
if new.status = 'pending' then staff: 'Новая заявка' (client name, service, time)
else staff: 'Новая запись'; client (if client_id): booking_confirmed
```
- INSERT with any non-pending status (in practice `confirmed`, e.g. manual booking or instant booking) is treated as confirmed.

```sql
-- L719-L734  UPDATE: reminder maintenance
if status changed or starts_at changed:
  delete unsent booking_reminder for new.id;
  if new.status = 'confirmed' and client_id not null: insert reminder at starts_at - 2h
```
- **Establishes:** for every status/time change there is at most one unsent reminder per booking, and only when confirmed with a client. Updates that change neither (e.g. L91 of push-dispatch, delete_my_account's `client_id = null` 0013 L44-L48) leave existing reminders untouched.
- **Assumes:** send_after in the past means "send now" (comment 0018 L71-L73); a booking confirmed less than 2h ahead (or already started) gets its reminder on the next tick.
- When `client_id` is later nulled by delete_my_account (0013 L44-L48), the reminder row for that user is removed by the FK cascade from profiles (0018 L28), not by this function.

```sql
-- L736-L780  UPDATE: transition table
```
| old → new | condition | client row (type) | staff rows (title) |
|---|---|---|---|
| pending → confirmed | L736 | booking_confirmed | — |
| pending → proposed | L741 | booking_proposed (new time "вместо" old time) | — |
| proposed → confirmed | L746 | — | "Клиент принял ваше время" |
| {pending,proposed,confirmed} → cancelled, reason `declined` | L752 | booking_declined | — |
| pending → cancelled, `expired` | L757 | booking_declined | — |
| proposed → cancelled, `expired` | L761 | — | "Клиент не ответил…" |
| → cancelled, `proposal_declined` | L765 | — | "Клиент отказался…" |
| → cancelled, `client` | L768 | — | "Клиент отменил запись" |
| → cancelled, any other reason (`business`, NULL) | L771 | booking_cancelled | — |
| {pending,confirmed} → pending with starts_at changed | L777 | — | "Клиент перенёс запись" |
| anything else (completed, no_show, confirmed→confirmed time change, etc.) | — | — | — |

- Branch order matters: `elsif` chain, first match wins. `proposed → confirmed` (L746) precedes the cancellation branch, so it cannot double-fire.
- confirmed → confirmed with a time change produces only the reminder rewrite (L723-L733), no message to either side.
- `old.status = 'pending' and new.status = 'pending'` with time change hits L777, sending "Клиент перенёс запись" even though it is not necessarily the client who changed it; the actor is not consulted (no `auth.uid()` read anywhere in L689-L816).

```sql
-- L783-L786  client row
if v_client_type is not null and new.client_id is not null: insert (new.client_id, ...)
```
- Recipient = `new.client_id` only.

```sql
-- L788-L802  staff rows
select r.uid ... from (
  select b.owner_id from businesses b where b.id = new.business_id
  union
  select m.user_id from masters m where m.id = new.master_id and m.user_id is not null) r
type := case when INSERT or new.status='pending' then 'new_booking_business'
             when cancelled and cancel_reason='client' then 'booking_cancelled'
             else 'proposal_answered' end
```
- **Recipient selection:** business owner (`businesses.owner_id`, NOT NULL 0001 L96) ∪ the booking's master's linked user (if any). `union` deduplicates when the owner is also the master. Other `business_members` rows (other staff, additional owners) are not recipients. Whether a recipient's current `profiles.role` / membership still matches is not checked: `masters.user_id` is the only link consulted (cleared by remove_staff / delete_my_account 0013 L50-L52).
- **Type mapping consequences** (consumed by `_layout.jsx` L109-L115): INSERT-confirmed (manual booking) and reschedule-to-pending (L777) are typed `new_booking_business` → routed to `/booking-request/<id>`; proposed→confirmed, expired-proposal and proposal_declined → `proposal_answered`; client cancellation → `booking_cancelled`.
- Bodies contain `v_client` (client name), service name, Baku time; no phone, no price.

```sql
-- L805-L812  INSERT confirmed reminder
```
- Mirrors L726-L732 for INSERT. A `pending` INSERT gets no reminder until it transitions to confirmed (L723-L733).

**Cross-Function Dependencies:**
- Fired by every INSERT/UPDATE on bookings from any role, including service_role (push-dispatch L91, scripts) and SECURITY DEFINER RPCs.
- Reads `businesses`, `masters` with definer rights (bypasses their RLS).
- Shared state: `notification_outbox` (push-dispatch reads/updates).
- Invariant coupling: push-dispatch trusts `title`/`body`/`type` of outbox rows entirely; this function is the only producer found.

**Open Questions** — see end of file.

---

## pg_cron job and Vault (0018 L123-L135)

- Job `push-dispatch-every-minute`, schedule `* * * * *` (L124-L125).
- Body: `net.http_post` to hard-coded `https://uuklytehdhirblhxbgfv.supabase.co/functions/v1/push-dispatch` (L128), header `Authorization: 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'service_role_key')` (L131), body `{}` (L133).
- The secret is created manually, not by migration (L14-L21). If absent, the concatenation is NULL and the header value is NULL; the request then reaches the gateway without a usable bearer and is rejected (verify_jwt default). Nothing monitors this.
- `net.http_post` is asynchronous; the job does not inspect the response (L127-L134).
- Overlap: a tick fires every minute regardless of whether the previous invocation has finished; combined with the absence of row claiming in push-dispatch (L24-L31) overlapping runs operate on the same rows.
- The job runs as the role that executed the migration (0030 L17 comment: "pg_cron (работает от владельца функции)"); the Vault read is performed with that role's rights.
- The function body sent is `{}` and push-dispatch ignores the body; the Vault secret's only function is to clear the gateway, which (see handler) admits any project-signed JWT, so the service_role bearer is not distinguished by the handler from an anon or user bearer.

---

## Token storage and writes

### `profiles.fcm_token` (0001 L23)
- `text`, nullable, no CHECK, no UNIQUE, no index.

### RLS and guard on profiles
- `profiles_select_own` USING `auth.uid() = id` (0001 L29-L30); `profiles_admin_read` (0022 L81) for platform admins. No other SELECT policy found, so a user reads only their own token.
- `profiles_update_own` FOR UPDATE USING `auth.uid() = id` (0001 L32-L33), no WITH CHECK (USING then also applies to the new row, so `id` cannot be changed to another user's). No column restriction.
- `prevent_profile_privilege_escalation` (last def 0017 L21-L35; bound 0001 L53-L55) blocks changes to `role`, `business_id`, `phone_verified` only. `fcm_token` is not covered.
- **Consequence (structural):** a user can write any string into their own `fcm_token` via `PATCH /profiles?id=eq.<self>`; validation of format, ownership of the device token, or uniqueness across profiles: **nothing found**. A user cannot write another user's row (USING `auth.uid() = id`). Two profiles can hold the same token; push-dispatch then delivers both users' notifications to that device (L41-L42, L51).

### `savePushToken` in apps/mobile/src/utils/supabase/profile.js (L43-L50)
- Calls `supabase.auth.getUser()` (L44-L46) — server round-trip — throws if no user (L47); updates `fcm_token` for `user.id` (L48); throws on error (L49).
- Called only from `registerForPush` (notifications.js L44).

### `registerForPush` in apps/mobile/src/utils/notifications.js (L22-L49)
- Returns null on simulator (L24), on denied permission (L32), or on any exception (L46-L48, swallows savePushToken errors).
- Hard-coded Expo `projectId` (L42).
- Callers: `(business-tabs)/_layout.jsx` L14 (on entering business tabs) and `booking/[idx].jsx` L327 (after a successful booking). A client who never books and a staff/owner who never opens business tabs have no token.
- Lifecycle: sign-out paths (`ProfileScreen.jsx` L43, `change-password.jsx` L38, `deleteMyAccount` profile.js L69) do not clear `fcm_token`. Clearing on sign-out: **nothing found**. After sign-out on a shared device, the previous account's profile keeps the device token; if another account then registers on that device, both profiles reference the same token.
- `setNotificationHandler` (L11-L18) shows banners for all foreground notifications unconditionally.

---

## Tap routing

### `addNotificationResponseListener` (notifications.js L55-L60)
- Forwards `response.notification.request.content.data` to `onTap` when `data?.type` is truthy (L58). Origin of the notification (server outbox vs. any other sender to the token vs. local notification) is not checked: **nothing found**.
- Only `addNotificationResponseReceivedListener` is used; `getLastNotificationResponseAsync` / `useLastNotificationResponse` is not referenced (grep over `apps/mobile/src`), so taps that cold-start a killed app are handled only to the extent the listener receives them (open question).

### Root layout effect (_layout.jsx L102-L118)
```jsx
const businessMode = useAuthStore.getState().mode === 'business';
if (data.type === 'new_booking_business' && data.bookingId) router.push(`/booking-request/${data.bookingId}`);
else if (data.type === 'proposal_answered' || (data.type === 'booking_cancelled' && businessMode)) router.push('/(business-tabs)/calendar');
else router.push('/(client-tabs)/bookings');
```
- Registered once with empty deps (L118), independent of auth state; it routes even when `status` is `signedOut` or loading. Auth gating of the destination screens is outside this file.
- `data.bookingId` is interpolated into the path unencoded and unvalidated (L110). Shape check (UUID) or `encodeURIComponent`: **nothing found**. The path prefix `/booking-request/` is fixed, so the target is always a string beginning with that prefix; how expo-router resolves a suffix containing `/`, `..`, `?` or `#` is outside the repo (open question).
- Destination `booking-request/[bookingId].jsx` reads `useLocalSearchParams().bookingId` (L37) and queries `bookings.select(REQUEST_COLUMNS).eq('id', bookingId).single()` (business.js L81-L85) under the user's RLS; the screen's actions call `accept_booking` / `decline_booking` / `propose_booking_time`, which ORIENTATION states are gated server-side by `require_booking_staff` (comment booking-request L4-L5).
- `type` values that are not one of the three matched fall through to `/(client-tabs)/bookings` (L114), including `booking_cancelled` in client mode, `booking_confirmed`, `booking_proposed`, `booking_declined`, `booking_reminder`.
- Values of `data` that reach this code in the server path: `bookingId` (booking UUID or NULL) and `type` from the outbox row (push-dispatch L69), plus any keys of `outbox.data` (always NULL from the trigger).

---

## Open Questions

- Is push-dispatch deployed with verify_jwt on? The repo leaves it at the default (config.toml has no function section; 0018 L17 deploy command has no flag), but the live deployment setting is not visible in the repo.
- Does the project use legacy JWT API keys or the new `sb_publishable_`/`sb_secret_` keys? Gateway verify_jwt behaviour for each determines exactly which bearers clear it; the handler itself accepts every admitted caller identically (L17-L22).
- Does `getExpoPushTokenAsync` for projectId `dc12ae3c-…` (notifications.js L42) return `ExponentPushToken[...]` or `ExpoPushToken[...]`? The prefix filter (push-dispatch L52) admits only the former.
- Has "enhanced push security" (Expo access token) been enabled for this Expo project? push-dispatch sends no access token (L76).
- Expo per-ticket errors (DeviceNotRegistered, MessageTooBig, InvalidCredentials) are not read (L79); unclear how Expo responds (whole-request 4xx vs per-ticket error) for a batch containing a syntactically valid but foreign/unregistered token.
- Behaviour of other `bookings` UPDATE triggers (e.g. `require_bookable_business`) when push-dispatch updates `reminder_sent_at` (L91) for a booking whose business is no longer bookable; need to inspect that trigger's last definition.
- How expo-router normalizes `router.push('/booking-request/' + s)` when `s` contains `/`, `..`, `?`, `#` or a scheme (_layout.jsx L110).
- Whether notification taps that launch the app from killed state reach `addNotificationResponseReceivedListener` in Expo SDK 57 without `getLastNotificationResponseAsync`.
- Whether any SQL outside migrations (dashboard-created functions, scripts) writes `notification_outbox.data`; none found in `supabase/migrations`.
- Who besides the migration owner can read `vault.decrypted_secrets` in this project (affects exposure of the service_role key stored for the cron job).
- `REQUEST_COLUMNS` (business.js) content and the `bookings` SELECT policies that govern what the booking-request screen shows for an arbitrary `bookingId`; need to inspect business.js and bookings RLS.
