# 13 — Mobile client: auth, session, routing surface

Scope: `apps/mobile` (Expo SDK 57, expo-router, supabase-js ^2.116, zustand). All paths below are relative to
`apps/mobile/` unless prefixed with `supabase/`. Line numbers are from the working tree on 2026-10-01.

This unit is a cluster of small functions rather than one dense function; each gets its own section, then a
cross-cutting section on what the client decides that the server does or does not also decide.

---

## Module `supabase` client in src/utils/supabase/config.js (L1-L33)

**Purpose:** Creates the single supabase-js client used by every screen. Without it every data call throws on
`null.from(...)`.

**Inputs & Assumptions:**
- `process.env.EXPO_PUBLIC_SUPABASE_URL`, `process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY` (L15-L16). Trust: trusted
  build-time constants. The `EXPO_PUBLIC_` prefix means Expo inlines them into the JS bundle; they are public
  by construction. The local (git-ignored) `apps/mobile/.env` contains exactly these two keys and the JWT
  payload of the key decodes to `"role":"anon"` (checked without printing the value).
- Preconditions: both variables non-empty — established by `IS_SUPABASE_READY` (L18); when false the export is
  `null` (L29) and only a `__DEV__` warning is printed (L31-L33).

**Outputs & Effects:**
- `supabase` client with `auth.storage: AsyncStorage` (L23), `autoRefreshToken: true` (L24),
  `persistSession: true` (L25), `detectSessionInUrl: false` (L26).
- `IS_SUPABASE_READY` boolean (L18).

**Block-by-Block:**

```js
// L20-L29
export const supabase = IS_SUPABASE_READY
  ? createClient(supabaseUrl, supabaseAnonKey, { auth: { storage: AsyncStorage, autoRefreshToken: true,
      persistSession: true, detectSessionInUrl: false } })
  : null;
```
- **What:** builds the client; session (access token + refresh token JSON) is persisted to AsyncStorage.
- **Why here:** module scope, so every importer shares one client and one session.
- **Assumes:** AsyncStorage is an acceptable store for the refresh token. AsyncStorage is unencrypted
  app-sandbox storage (SQLite/files on Android, plist/files on iOS). No `expo-secure-store` dependency exists
  in package.json (L5-L40) and no custom storage adapter is used — establishedBy: nothing found (no
  encryption layer).
- **Establishes:** session survives app restart; tokens refresh in the background.
- **Depended on by:** `onAuthStateChange` in `_layout.jsx` L65 (fires INITIAL_SESSION from storage), every RPC
  and table call in `src/utils/supabase/*.js`.

```js
// L26
detectSessionInUrl: false,
```
- **What:** supabase-js does not parse `#access_token=` / `?code=` from URLs.
- **Establishes:** no URL (including `bookspot://` deep links) can inject a session into the client. There is
  also no `Linking`/`exchangeCodeForSession`/`setSession` call anywhere in `src` (grep for `updateUser` returns
  only profile.js L37; no `setSession` found) — so password-recovery / magic-link / email-confirmation links
  have no in-app handler.

**Cross-Function Dependencies:**
- Callee `createClient` (external-source-available, supabase-js): depended on to store the session under its
  default key in the provided storage and to auto-refresh. Not re-read here.
- Callers: every module in `src/utils/supabase/`.

**Open Questions:**
- How EAS production builds receive `EXPO_PUBLIC_*` values: `eas.json` (L6-L19) declares no `env` block; the
  values come either from the local `.env` at build time or from EAS environment variables — unclear; need to
  inspect EAS project env config.

---

## `getMyProfile(uid)` in src/utils/supabase/profile.js (L9-L23)

**Purpose:** Reads the authoritative role/business/must-change flag for the signed-in user from
`public.profiles`, and for staff the linked master id.

**Inputs & Assumptions:**
- `uid` (string): from `session.user.id` (`_layout.jsx` L67/L83) or from `signInWithPassword`/`signUp`
  response (`login.jsx` L43, `register.jsx` L53). Trust: trusted (comes from Supabase Auth response).
- Implicit: current JWT; RLS `profiles_select_own` (`supabase/migrations/0001_init.sql` L29-L30) restricts
  the select to `auth.uid() = id`, and `profiles_admin_read` (0022 L81-L82) widens it for admins.

**Outputs & Effects:**
- Returns `{ role, businessId, masterId, mustChangePassword }` (L22). No writes.

**Block-by-Block:**

```js
// L10-L15
const { data, error } = await supabase.from('profiles')
  .select('role, business_id, must_change_password').eq('id', uid).single();
if (error) throw error;
```
- **What:** single-row read; any error (including 0 rows → PGRST116, network) throws.
- **Establishes:** on success, `role` reflects the server row at read time.
- **Depended on by:** `buildSession` L29.

```js
// L17-L21
let masterId = null;
if (data.role === 'staff') {
  const { data: m } = await supabase.from('masters').select('id').eq('user_id', uid).maybeSingle();
  masterId = m?.id ?? null;
}
```
- **What:** for staff, looks up their master row.
- **Assumes:** at most one `masters` row per `user_id` (`maybeSingle` errors on >1). The error from this call
  is discarded (only `data` is destructured, L19) — on error `masterId` becomes `null` silently.
- **Establishes:** `masterId` is either the linked master or null; no invariant that staff ⇒ masterId ≠ null.
- **Depended on by:** `calendar.jsx` L109 (staff filter), `my-master-profile.jsx` L18.

```js
// L22
return { ..., mustChangePassword: !!data.must_change_password };
```
- Coerces null/undefined to false.

**Cross-Function Dependencies:**
- RLS on `profiles` and `masters` (server). Callers: `buildSession` only.

**Open Questions:**
- What `masters` SELECT policy permits a staff user to read their own row by `user_id` — need to inspect masters
  RLS (0001/0017/0022).

---

## `buildSession(uid)` in src/utils/supabase/profile.js (L28-L33)

**Purpose:** One place that turns a uid into the store shape used by the routing gate.

**Block-by-Block:**

```js
// L29-L32
const profile = await getMyProfile(uid);
const mode = await resolveMode(uid, profile.role);
await setCachedRole(uid, profile.role, profile.businessId, profile.masterId);
return { status: 'signedIn', uid, ...profile, mode };
```
- **What:** server read → mode resolution from cached mode clamped by server role → write role cache → return.
- **Assumes:** `getMyProfile` throws on any failure (L15), so a returned object always carries a server-read
  role.
- **Establishes:** the returned `mode` ∈ `modesFor(profile.role)` (roleCache.js L46-L52). `mustChangePassword`
  is included (spread of L22).
- **Note:** `mustChangePassword` is NOT written to the AsyncStorage role cache (L31 passes only role,
  businessId, masterId; roleCache.js L20).
- **Depended on by:** `_layout.jsx` L83, `login.jsx` L43, `register.jsx` L53.

---

## `changeMyPassword(password)` in src/utils/supabase/profile.js (L36-L41)

**Purpose:** First-login replacement of a temporary password, then clears the server flag.

**Inputs & Assumptions:**
- `password` (string): from change-password.jsx L27. Trust: untrusted user input; client checks length ≥ 8
  and equality with repeat (change-password.jsx L23-L24).
- Server password policy: `supabase/config.toml` L181 `minimum_password_length = 6`, L184
  `password_requirements = ""`, L227 `secure_password_change = false` (local config; remote project settings
  unclear).

**Block-by-Block:**

```js
// L37-L40
const { error } = await supabase.auth.updateUser({ password });
if (error) throw error;
const { error: rpcErr } = await supabase.rpc('clear_must_change_password');
if (rpcErr) throw rpcErr;
```
- **What:** two independent server calls, not atomic.
- **Paths:**
  1. updateUser fails → throw, flag untouched.
  2. updateUser ok, RPC fails → password already changed, flag still true; UI shows error
     (change-password.jsx L31); next app start the gate sends the user back to change-password again.
  3. both ok → caller sets store `mustChangePassword:false` (change-password.jsx L28).
- **Assumes:** nothing ties `clear_must_change_password` to an actual password change. The RPC
  (`supabase/migrations/0022_admin_staff_subscription.sql` L568-L578) is `security definer`, runs
  `update public.profiles set must_change_password = false where id = auth.uid()` (L574) with no other
  condition, and is granted to `authenticated` (L578). It can be called directly via PostgREST without
  updateUser — establishedBy: nothing found.
- **Assumes:** `secure_password_change = false` (config.toml L227) means updateUser does not require the
  current password or a recent login — with a stolen access token the password can be changed; this is the
  Supabase setting, not code in this unit.

---

## `savePushToken(token)` in src/utils/supabase/profile.js (L43-L50)

**Purpose:** Store the Expo push token on the user's profile for `push-dispatch`.

**Block-by-Block:**

```js
// L44-L49
const { data: { user } } = await supabase.auth.getUser();
if (!user) throw new Error('Не авторизован');
const { error } = await supabase.from('profiles').update({ fcm_token: token }).eq('id', user.id);
```
- **What:** `getUser()` makes a server round-trip to validate the JWT (not just a local decode); then a direct
  table UPDATE under RLS `profiles_update_own` (0001 L32-L33: `using (auth.uid() = id)`, no `with check`, no
  column restriction).
- **Assumes:** column-level protection on profiles comes only from trigger
  `prevent_profile_privilege_escalation` (last def 0017 L21-L35), which blocks changes to `role`,
  `business_id`, `phone_verified` (L27-L32) unless GUC `bookspot.bypass_role_guard = 'on'` (L24). The same
  UPDATE path can write any other column of the user's own row, including `fcm_token` with any value and
  `must_change_password` — establishedBy: nothing found (the trigger body does not mention
  `must_change_password`; no `grant update (cols)` / `revoke update` on profiles found in migrations).
- **Caller:** `registerForPush` (notifications.js L22-L49), which swallows every error (L46-L48). Called from
  `(business-tabs)/_layout.jsx` L13-L15 on every mount of the business group, and booking/[idx].jsx.
- Token value is not logged anywhere (only console call in src is config.js L32).

**Open Questions:**
- Whether `push-dispatch` validates that `fcm_token` is an `ExponentPushToken[...]` — need to inspect
  `supabase/functions/push-dispatch/index.ts`.

---

## Auth store in src/utils/auth/store.js (L11-L25)

**Purpose:** In-memory (zustand, not persisted) auth state that drives the routing gate.

- Fields: `status` ('loading' initially, L12), `uid`, `role`, `businessId`, `masterId`, `mustChangePassword`
  (initial `false`, L17), `mode` (initial `'client'`, L18), `setupPromptShownFor`.
- `setAuth(patch)` (L23) is a shallow merge: fields absent from a patch keep their previous value.
- `setMode(mode)` (L24) sets mode with no validation against `role`.
- No persistence middleware — state is rebuilt on each launch from `_layout.jsx`'s listener.

---

## Role/mode cache in src/utils/auth/roleCache.js (L1-L61)

**Purpose:** Avoid a blank/incorrect screen on cold start while the profile is fetched; remember the last
chosen UI mode per uid.

**Storage:** AsyncStorage keys `bookspot:role:<uid>` → JSON `{role, businessId, masterId}` (L6, L20) and
`bookspot:mode:<uid>` → string (L7, L57). Plaintext, device-local, keyed by uid; never deleted on sign-out
(no `removeItem` in the file or in src).

**Functions:**
- `getCachedRole(uid)` (L9-L16): returns parsed JSON or null; any exception (including JSON.parse on a
  malformed value) → null (L13-L15). No schema validation of the parsed object — a value with any `role`
  string is returned as-is.
- `setCachedRole` (L18-L24): write, errors swallowed.
- `modesFor(role)` (L28-L38): admin → ['admin','client']; business_owner/staff → ['business','client'];
  anything else (incl. null, unknown) → ['client'].
- `resolveMode(uid, role)` (L46-L53): reads cached mode, returns it only if `modesFor(role).includes(raw)`
  (L49) — establishes: result ∈ modesFor(role) for the role passed in.
- `setCachedMode` (L55-L60): write, no validation; called from ProfileScreen.jsx L30 with `next` computed from
  the store role (ProfileScreen.jsx L25, L29).

**Is it an authority?** The cached role is applied to the store on cold start BEFORE the server read
(`_layout.jsx` L74-L80) and remains the store role if the server read fails (L86-L91). The store role then
selects the navigation group (`index.jsx` L22-L25) and conditional UI (`(business-tabs)/_layout.jsx` L9/L34,
ProfileScreen.jsx L23-L25, L127-L135, calendar.jsx L109). It is therefore the routing authority on the
offline / pre-fetch path. Whether it is a data authority is decided entirely server-side (see "Client-only
checks" below).

---

## `RootLayout` auth listener in src/app/_layout.jsx (L52-L96)

**Purpose:** Converts Supabase auth events into store state; the only subscriber to `onAuthStateChange`.

**Block-by-Block:**

```js
// L53-L58
if (!IS_SUPABASE_READY) { setAuth({ status: 'signedOut', uid: null, role: null, businessId: null }); return; }
```
- Unconfigured build → signed-out UI.

```js
// L62-L72
let sessionRef = 0;
... onAuthStateChange(async (_event, session) => {
  const mySession = ++sessionRef;
  const user = session?.user ?? null;
  if (!user) { setAuth({ status: 'signedOut', ..., mustChangePassword: false, mode: 'client' }); return; }
```
- **What:** monotonic counter guards against out-of-order async completion (checked at L75, L78, L84, L89).
- **Establishes:** only the latest event's results are written to the store.
- Note: `_event` is ignored — TOKEN_REFRESHED and USER_UPDATED events also re-run the full path (cache apply +
  buildSession). `changeMyPassword`'s `updateUser` (profile.js L37) emits USER_UPDATED, which triggers a
  `buildSession` concurrently with the `clear_must_change_password` RPC (profile.js L39); ordering of that
  re-read vs. the RPC is not controlled.

```js
// L74-L80
const cached = await getCachedRole(user.id);
if (mySession !== sessionRef) return;
if (cached) {
  const mode = await resolveMode(user.id, cached.role);
  if (mySession !== sessionRef) return;
  setAuth({ status: 'signedIn', uid: user.id, role: cached.role, businessId: cached.businessId,
            masterId: cached.masterId ?? null, mode });
}
```
- **What:** optimistic signed-in state from the device cache.
- **Assumes:** the patch omits `mustChangePassword`; via the shallow merge (store.js L23) the store keeps its
  prior value — `false` on a cold start (store.js L17). So between this write and the `buildSession` write,
  the gate sees `mustChangePassword === false` for a user whose server flag is true.
- **Assumes:** cached role matches the server — establishedBy: nothing until L85 overwrites it.

```js
// L82-L92
try {
  const session = await buildSession(user.id);
  if (mySession !== sessionRef) return;
  setAuth(session);
} catch {
  if (!cached && mySession === sessionRef) {
    setAuth({ status: 'signedIn', uid: user.id, role: null, businessId: null, masterId: null, mode: 'client' });
  }
}
```
- **Paths:**
  1. Success → store = server profile, incl. `mustChangePassword` (authoritative).
  2. Failure with cache → store keeps the cached role, `mustChangePassword` stays at its prior value
     (`false` on cold start). The must-change gate is not applied on this path.
  3. Failure without cache → `role: null`, which `index.jsx` L16 routes to `/(auth)/register`.
- **Establishes:** nothing about `mustChangePassword` on path 2.

```js
// L102-L118  notification tap routing
const sub = addNotificationResponseListener((data) => {
  const businessMode = useAuthStore.getState().mode === 'business';
  if (data.type === 'new_booking_business' && data.bookingId) router.push(`/booking-request/${data.bookingId}`);
  else if (data.type === 'proposal_answered' || (data.type === 'booking_cancelled' && businessMode))
    router.push('/(business-tabs)/calendar');
  else router.push('/(client-tabs)/bookings');
});
```
- **What:** push payload `data` (notifications.js L57) drives `router.push` without checking store status,
  role, or `mustChangePassword`. `data.bookingId` is interpolated into a path unvalidated (L110).
- **Assumes:** payload originates from push-dispatch. Expo push payloads are set by whoever holds the push
  token and the project's push credentials — establishedBy: nothing found on the client.

**Route table:** L124-L151 registers every top-level screen in one root Stack: `(auth)`, `(client-tabs)`,
`(business-tabs)`, `(admin-tabs)`, `admin-business/[id]`, `booking-request/[bookingId]`,
`manual-booking/[businessId]`, `services/[businessId]`, `business-settings/[businessId]`,
`business-photos/[businessId]`, `salon-setup/[businessId]`, `my-master-profile`, `master-info/[masterId]`,
`master/[masterId]`, `salon/[idx]`, `booking/[idx]`, `reschedule/[bookingId]`, `review/[bookingId]`. No
layout in this Stack performs a status/role check.

**ErrorBoundary** (L29-L39) renders `error?.message` verbatim (L33) to the user.

---

## `Index` gate in src/app/index.jsx (L5-L26)

**Purpose:** The sole place that maps store state → landing navigation group.

```js
// L8-L25
if (status === 'loading') return null;
if (status === 'signedOut') return <Redirect href="/(client-tabs)" />;
if (role === null) return <Redirect href="/(auth)/register" />;
if (mustChangePassword) return <Redirect href="/(auth)/change-password" />;
if (role === 'admin' && mode === 'admin') return <Redirect href="/(admin-tabs)" />;
const isBusinessSide = role === 'business_owner' || role === 'staff';
if (isBusinessSide && mode === 'business') return <Redirect href="/(business-tabs)" />;
return <Redirect href="/(client-tabs)" />;
```
- **Invariant:** the gate runs only when the route `/` is rendered. It is not a layout wrapper — routes
  entered by any other path (deep link `bookspot://<route>`, `router.push`/`replace` with an explicit path,
  `redirect` param, notification tap, ProfileScreen.jsx L37 `router.replace('/(admin-tabs)' …)`) do not pass
  through it.
- **must_change_password:** enforced only here (L20) and in login.jsx L47 (redirect suppression). No server
  RPC or RLS policy reads `must_change_password` (grep over `supabase/migrations` finds only the column
  definition 0022 L15, the two setters 0022 L426/L457, the RPC 0022 L574, and manage-accounts L144). An
  authenticated user with the flag set has the same server capabilities as without it.
- **role === null → register:** `register.jsx` performs a fresh `auth.signUp` (L40-L44); it does not create a
  profile for the already-signed-in user. The comment at index.jsx L14-L15 describes a "registerProfile" step
  that does not exist in the current code (profiles are created by trigger `handle_new_user`, register.jsx
  L38-L39).
- **mode:** admin group shown only if `role==='admin'` AND `mode==='admin'` (L22); business group if
  business-side role AND `mode==='business'` (L24). `mode` is clamped to role by `resolveMode`, but `setMode`
  (store.js L24) is not clamped.

---

## `Login.handleLogin` in src/app/(auth)/login.jsx (L21-L53)

```js
// L29-L47
const { data, error: signInError } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
if (signInError) throw signInError;
const session = await buildSession(data.user.id);
setAuth(session);
router.replace(typeof redirect === 'string' && !session.mustChangePassword ? redirect : '/');
```
- **What:** sign in, synchronously build store, then navigate.
- **`redirect`:** from `useLocalSearchParams()` (L14) — i.e. from the URL, including a deep link
  `bookspot://login?redirect=...` (expo-router strips groups, so `(auth)/login` resolves at `/login`). The only
  constraint is `typeof redirect === 'string'` (L47); no allow-list or prefix check. In-app producers pass
  `/booking/<id>` and `/salon/<id>` (booking/[idx].jsx L160, salon/[idx].jsx L83) and SignInPrompt
  (L22). An arbitrary in-app path (e.g. `/admin-business/<id>`, `/(business-tabs)/team`) is accepted.
  Whether expo-router's `router.replace` accepts an absolute external URL (`https://…`) and opens it is
  unclear — open question.
- **must_change_password:** when true, redirect is suppressed and `/` is used (L47), so index.jsx L20 applies.
- **Failure:** if signIn succeeds but `buildSession` throws, the catch (L48-L49) shows an error, but the
  Supabase session is already persisted; `_layout.jsx`'s listener (SIGNED_IN) independently runs.
- **Error display:** `mapAuthError` (L104-L113) falls through to `friendlyError` which returns the raw server
  message (errors.js L30).
- Client validation: non-empty email/password only (L23-L26).

---

## `Register.handleRegister` in src/app/(auth)/register.jsx (L29-L60)

- Client validation: name non-empty (L32), email/password non-empty (L33), `password.length < 6` rejected
  (L34). Server minimum is also 6 in local config (config.toml L181) with no character-class requirement
  (L184).
- `signUp` with `options.data = { name, lang }` (L43) — `raw_user_meta_data` is attacker-controlled input
  consumed by trigger `handle_new_user` (server); this client constrains `lang` to az/ru/en (L12-L16, L96) but
  any client can send arbitrary metadata.
- If `data.session` is null (email confirmation on), stops with an info message (L47-L51). Local
  config.toml L225 `enable_confirmations = false`.
- Otherwise `buildSession` and `router.replace(redirect ?? '/')` (L53-L54). Unlike login.jsx L47, there is
  no `mustChangePassword` check on the redirect; a freshly signed-up profile has the column default `false`
  (0022 L15), so the flag is false on this path unless `handle_new_user` sets it — need to confirm.
- `redirect` has the same unvalidated-string handling as login (L19, L54).

---

## `ChangePassword.handleSave` in src/app/(auth)/change-password.jsx (L21-L35)

- Client rule: length ≥ 8 (L23) and match (L24). Server minimum (local config) is 6 (config.toml L181);
  the 8-char rule is client-only. The `clear_must_change_password` RPC does not verify that a change occurred
  (0022 L574).
- On success sets store `mustChangePassword:false` (L28) and `router.replace('/')` (L29).
- `handleSignOut` (L37-L40) → listener writes signed-out state.
- The screen sits in `(auth)` Stack with `gestureEnabled: false` (`(auth)/_layout.jsx` L8); root Stack also
  sets `gestureEnabled: false` (`_layout.jsx` L124). Nothing prevents navigating to another route by URL.

---

## app.json — scheme, deep links, permissions (L1-L65)

- `"scheme": "bookspot"` (L8): registers `bookspot://` custom URL scheme on both platforms. With expo-router,
  every file route is addressable, e.g. `bookspot://admin-business/<id>`, `bookspot://booking-request/<id>`,
  `bookspot://manual-booking/<businessId>`, `bookspot://business-settings/<businessId>`,
  `bookspot://login?redirect=…`, `bookspot://change-password`.
- No `ios.associatedDomains` and no `android.intentFilters` (L10-L24) — no universal/app links; only the
  custom scheme. A custom scheme can be claimed by any other installed app.
- `extra.router: {}` (L58) — no `origin`; `web.output: "static"` (L26).
- Plugins: expo-image-picker with photos permission only, camera/microphone disabled (L39-L46);
  expo-notifications (L47-L52).
- `extra.eas.projectId` (L60) is duplicated as a literal in notifications.js L42. Not a secret.
- No `+native-intent` handler found in `src/app` (route list in `git ls-files`), so incoming URLs are not
  rewritten/filtered before routing.

---

## Secrets and tracked files

- `git ls-files` (179 entries): env files tracked are only `apps/mobile/.env.example` (5 lines, empty values,
  L4-L5) and `scripts/.env.example`. `apps/mobile/.env` is ignored by `apps/mobile/.gitignore` L34;
  `scripts/.env` by root `.gitignore` L5.
- `git grep` over tracked content for `eyJ…`, `sbp_…`, `sb_secret_`, `sb_publishable_`: no matches.
  `service_role` / `SUPABASE_SERVICE` occur only as identifiers/comments (README L120/L209/L219, scripts/*.js
  `process.env.SUPABASE_SERVICE_ROLE_KEY`, Edge Functions `Deno.env.get`), never as values.
- Full history (`git log --all -p`, 28 commits): 0 matches for those patterns; no commit ever touched a
  `.env` file.
- Untracked, ignored local files containing JWTs: `apps/mobile/.env` (anon), `apps/mobile/.expo/dev/logs/
  start.log` (anon key echoed in Expo's env dump; ignored via `.gitignore` L7 `.expo/`), `scripts/.env`
  (anon + service_role). None are in the repo.
- The mobile client source references only `EXPO_PUBLIC_SUPABASE_URL` / `EXPO_PUBLIC_SUPABASE_ANON_KEY`
  (config.js L15-L16).

## `.agents/skills` and `.claude/skills` inside apps/mobile/src

- Tracked: 20 markdown files under `src/.agents/skills/**` and 13 entries under `src/.claude/skills/*`
  that are git symlinks (mode 120000), plus `src/skills-lock.json` (agent skill manifest with GitHub sources
  and hashes).
- No JS import of `.agents`, `.claude`, or `skills-lock.json` exists in `src` (grep). Expo Router's route
  discovery is rooted at `src/app`, so these are not routes. No `metro.config.js` or `babel.config.js` exists
  in `apps/mobile`, so default Expo Metro config applies; Metro bundles only modules reachable from the
  entry (`package.json` `main: expo-router/entry`). On that basis the markdown is not in the JS bundle;
  whether `skills-lock.json` could be pulled in is governed by the same reachability rule (no importer found).
- They are inside `src`, which `tsconfig.json` includes (`**/*.js`, `**/*.jsx`) — no `.js` files exist there.

---

## Client-only checks vs. server enforcement

| Client rule | Where (client) | Server counterpart |
|---|---|---|
| must_change_password blocks app use | index.jsx L20; login.jsx L47 | None reads the flag (migrations grep). Flag clearable by `clear_must_change_password` without a password change (0022 L574), and by direct `profiles` UPDATE (0001 L32-L33; guard 0017 L21-L35 does not cover the column). |
| Change-password min length 8 | change-password.jsx L23 | Auth min 6, no requirements (config.toml L181/L184, local). |
| Register min length 6 | register.jsx L34 | Auth min 6 (config.toml L181, local). |
| Admin group visible only to admin+mode | index.jsx L22; ProfileScreen L25 | Admin RPCs check `is_platform_admin()` (0022 L474/L495/L525); `is_platform_admin` reads `profiles.role` (0022 L30-L33). manage-accounts checks `caller.role` from DB (index.ts L51, L58). |
| Business group visible only to owner/staff | index.jsx L23-L24 | Per-RPC/RLS ownership checks (other analyses). |
| "Team" tab owner-only | (business-tabs)/_layout.jsx L9, L34 (`href: null` hides the tab, route remains) | manage-accounts `requireOwnerOf` (index.ts L136, L155) for staff actions. |
| Redirect target after login | login.jsx L47; register.jsx L54 | Not applicable (client navigation); no allow-list. |
| Mode switch | ProfileScreen L28-L37 | No server concept of mode. |
| Role used for staff calendar filter | calendar.jsx L109 | RLS on bookings (other analyses). |

No screen outside `index.jsx` reads `status`, `role`, or `mustChangePassword` to block rendering (grep of
`useAuthStore` usages in `src/app` and `src/components`). Sensitive screens load data through RPCs/tables
whose authorization is server-side: admin-business/[id].jsx (admin.js wrappers L25-L40),
booking-request/[bookingId].jsx (`getBookingRequest`, accept/decline/propose), manual-booking, services,
business-settings, business-photos, salon-setup (business.js), team.jsx (admin.js → manage-accounts).

## Logging / PII

- Only `console.*` in src: config.js L32 (static string).
- Raw server error messages are shown in UI: errors.js L30, `_layout.jsx` L33, team.jsx L95/L113/L135,
  calendar.jsx L146, ProfileScreen L84.
- Temporary passwords returned by manage-accounts (index.ts L126, L145) are displayed and shared via
  CredentialsCard.jsx (WhatsApp/Share, L27) — out of this unit's depth.

---

**Cross-Function Dependencies (unit-level):**
- `supabase.auth.signInWithPassword`, `signUp`, `updateUser`, `getUser`, `signOut`, `onAuthStateChange`
  (external-source-available, supabase-js + GoTrue black box).
- `public.clear_must_change_password` (0022 L568-L578): depended on to clear flag; establishes nothing about
  password state.
- RLS `profiles_select_own` / `profiles_update_own` (0001 L29-L33) and trigger
  `prevent_profile_privilege_escalation` (0017 L21-L35).
- `manage-accounts` sets `must_change_password = true` on reset (index.ts L144); `admin_create_business` /
  `link_staff` set it (0022 L426, L457).
- Shared state: AsyncStorage keys `bookspot:role:<uid>`, `bookspot:mode:<uid>`, supabase-js session key;
  zustand `useAuthStore`.

**Open Questions:**
- Remote Supabase project auth settings (min password length, `secure_password_change`, email confirmations)
  — config.toml values are for local dev only; need remote project settings.
- Does expo-router `router.replace(redirect)` with an absolute `https://` or `bookspot://` string open it
  externally or route internally? Need expo-router 57 source (`router.replace` → `linkTo`).
- Does `handle_new_user` ever set `must_change_password` or `role` from `raw_user_meta_data`? Need last
  definition in migrations.
- Does push-dispatch constrain `data.bookingId`/`data.type` payload fields? Need push-dispatch index.ts.
- Is AsyncStorage on Android included in auto-backup (`allowBackup`) for this app? No `android.allowBackup`
  key in app.json L15-L24; Expo default unclear for SDK 57.
- masters SELECT policy for staff reading own row (getMyProfile L19).
- Ordering of USER_UPDATED-triggered `buildSession` (_layout.jsx L83) vs. `clear_must_change_password`
  (profile.js L39) — a stale `mustChangePassword: true` re-read could overwrite change-password.jsx L28.
