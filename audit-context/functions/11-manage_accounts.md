## `manage-accounts` Edge Function handler in supabase/functions/manage-accounts/index.ts (L1-L174)

Sources read: `supabase/functions/manage-accounts/index.ts` (whole file); `supabase/migrations/0022_admin_staff_subscription.sql`
(`admin_create_business` L390-L433, `link_staff` L438-L462, `is_platform_admin` L30-L33, `is_business_owner` L35-L38,
`masters_owner_write` policy L94-L95, `clear_must_change_password` L568-L578, `business_members.role` column L17);
`supabase/migrations/0001_init.sql` (profiles L15-L25, `handle_new_user` L59-L75, businesses.owner_id L96,
business_members L115-L119, masters L155-L162, bookings.client_id L244); `0017_rls_hardening.sql`
(`prevent_profile_privilege_escalation` L21-L35); `0019_reviews.sql` (reviews.client_id L21, `delete_my_account` L152-L197);
`0021_admin_role.sql` L5; `0030_fix_function_grants.sql` L19-L20; `supabase/config.toml`;
`apps/mobile/src/utils/supabase/admin.js`; `apps/mobile/src/app/(business-tabs)/team.jsx`.

---

**Purpose:** The only code path that creates Supabase Auth users for business owners and staff, sets/resets their
passwords, and deletes staff Auth users. It holds the `service_role` key (L13, L43) and so bypasses RLS on every
table it touches and can call the server-only RPCs `admin_create_business` and `link_staff` (grants: 0022 L435-L436,
L464-L465; revoked from anon/authenticated in 0030 L19-L20). All authorization for these operations lives in this file;
the RPCs assume it has already been done (0022 L436-L437 comment: "вызывает только manage-accounts после проверки,
что вызывающий — владелец этого салона").

**Inputs & Assumptions:**
- `req.method` — untrusted. OPTIONS short-circuits (L40), non-POST → 405 (L41).
- `Authorization` header — untrusted. Bearer prefix stripped case-insensitively (L47); the remainder is passed to
  `admin.auth.getUser(token)` (L48).
- JSON body — untrusted. Parse failures are swallowed into `{}` (L54). Fields consumed: `action` (L55);
  `business.{name,categoryId,city,district,address,phone,paidUntil}` (L86, L95-L101); `owner.{email,name,phone}`
  (L87-L92); `businessId`, `masterId`, `email`, `phone` (L113, L119-L120, L150); `userId` (L131).
- Implicit: env `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` (L12-L13, non-null asserted, no runtime check).
- Implicit: caller identity = `auth.users.id` returned by Supabase Auth for the token (L50); caller authority =
  `profiles.role` (L51, L58) and `businesses.owner_id` (L62-L63), both read with service_role (RLS bypassed).
- Preconditions: that only a valid user JWT reaches this code. Established by `getUser` (black box, L48) and possibly
  by the Edge gateway's `verify_jwt`; `supabase/config.toml` contains no `[functions.manage-accounts]` section, so the
  deployed `verify_jwt` setting is not visible in the repo.

**Outputs & Effects:**
- HTTP JSON responses with CORS headers (L20-L21). On success returns plaintext temporary passwords (L108, L126, L145).
- Auth Admin API: `createUser` (L69), `deleteUser` (L105, L123, L162), `updateUserById` (L142).
- DB writes (service_role): RPC `admin_create_business` (L93), RPC `link_staff` (L121), `profiles.must_change_password`
  (L144), `masters.user_id = null` (L157), `bookings` anonymization (L160), `reviews` anonymization (L161).
- Indirect: `handle_new_user` trigger inserts a `profiles` row on every `createUser` (0001 L59-L75).
- No transaction spans the multiple calls; each Admin API call and each PostgREST request is independent.

---

**Block-by-Block:**

```ts
// L15-L21
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type' };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
```
- **What:** Every response, success or error, carries `Access-Control-Allow-Origin: *` and allows the `authorization` header.
- **Why here:** Shared by all responses including the OPTIONS preflight (L40).
- **Assumes:** Authentication is bearer-token only (no cookies), so a wildcard origin does not confer ambient credentials.
  Established by: L47 reads only the `Authorization` header. No `Access-Control-Allow-Methods` header is set.
- **Establishes:** Any web origin can issue requests and read responses, provided it supplies a token.

```ts
// L29-L34
function tempPassword() {
  const alphabet = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}
```
- **What:** 10-character password from a 55-symbol alphabet (23 lowercase without i/l/o, 24 uppercase without I/O,
  8 digits 2-9), one CSPRNG byte per character (Web Crypto `getRandomValues`, L32).
- **Assumes:** Uniformity is not required. `256 % 55 = 36`, so symbols at indices 0-35 (`a`…`Y` region of the alphabet
  string) have probability 5/256 and indices 36-54 have 4/256 — reduction by modulo with no rejection sampling (L33).
  Per-character entropy is slightly below log2(55) ≈ 5.78 bits; total below ≈ 57.8 bits.
- **Establishes:** Password is unpredictable without access to the CSPRNG; it is returned in the response body and
  shown in the UI (team.jsx L111, L276 `CredentialsCard`).
- **Depended on by:** L68, L141. Passwords are not checked against any Auth password policy in this file; Supabase Auth
  enforces its own (black box, config not inspected).

```ts
// L36-L37
const cleanEmail = (e) => String(e ?? '').trim().toLowerCase();
const isEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
```
- **What:** Normalization and a loose syntactic check (one `@`, a dot in the domain part, no whitespace). No length cap.
- **Depended on by:** `createAuthUser` L67. The check is applied only at account creation; Supabase Auth applies its own
  validation afterwards (black box).

```ts
// L40-L43
if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405);
const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { persistSession: false } });
```
- **What:** Preflight returns before any auth; one service_role client per request.
- **Establishes:** Every DB access below runs as service_role (RLS not applied); every DB-level authorization check must
  therefore be reproduced in this file or inside the RPCs.

```ts
// L47-L52
const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
const { data: userData, error: userErr } = await admin.auth.getUser(token);
if (userErr || !userData?.user) throw new HttpError(401, 'Требуется авторизация');
const callerId = userData.user.id;
const { data: caller } = await admin.from('profiles').select('role, business_id').eq('id', callerId).single();
if (!caller) throw new HttpError(401, 'Профиль не найден');
```
- **What:** Caller authentication and profile load.
- **Paths:**
  - Header missing → `token = ''` (L47). With an empty string, `getUser` in supabase-js v2 falls back to the client's
    stored session; `persistSession: false` (L43) and no `setSession` mean there is none, so the expected result is an
    error → 401 (L49). This fallback behaviour is library-internal (black box; see Open Questions).
  - Header without `Bearer ` prefix → the whole header value is sent as the token (regex only strips a prefix, L47).
  - Malformed / expired / revoked token → `getUser` calls the Auth server `/user` endpoint, which validates the JWT
    and session server-side; on failure `userErr` set → 401 (L49).
  - Non-user JWT (anon key, service_role key) → no `sub`/user; Auth server returns an error → 401 (black box).
  - Valid token, profile row missing → 401 (L52). `.single()` errors (0 or >1 rows, network) are discarded; only
    `data` is checked.
- **Why here:** Before the body is parsed (L54) and before any action, so every action has `callerId` and `caller`.
- **Assumes:** `getUser` returns the user the token was issued to and rejects expired tokens. Established by: Supabase
  Auth server (external black box).
- **Establishes:** `callerId` = authenticated auth user id; `caller.role`, `caller.business_id` = that user's profile
  values at time of read. `caller.business_id` is read but never used anywhere in the file (only `caller.role`, L58, L134).
- **Depended on by:** `requireAdmin` (L58), `requireOwnerOf` (L63), reset_password branch (L134).

```ts
// L54-L55
const body = await req.json().catch(() => ({}));
const action = body.action;
```
- **What:** Body parse; a non-object JSON value (e.g. `null`) would make `body.action` throw a TypeError, caught at
  L170 and returned as 500 with the JS error message (L172). A JSON array/number yields `action = undefined` → default
  branch 400 (L168).

```ts
// L57-L64
const requireAdmin = () => { if (caller.role !== 'admin') throw new HttpError(403, ...); };
const requireOwnerOf = async (businessId) => {
  const { data } = await admin.from('businesses').select('owner_id').eq('id', businessId).maybeSingle();
  if (!data || data.owner_id !== callerId) throw new HttpError(403, 'Только владелец салона');
};
```
- **What:** The two authority predicates.
- **requireAdmin:** `profiles.role = 'admin'` (enum value added 0021 L5). Same predicate as `is_platform_admin()`
  (0022 L30-L33) but evaluated against `callerId` from the JWT instead of `auth.uid()`.
- **requireOwnerOf:** ownership by `businesses.owner_id = callerId`, identical to `is_business_owner` (0022 L35-L38).
  It does not consult `caller.role` or `business_members`. Query error (e.g. non-UUID `businessId` → cast error) leaves
  `data` null → 403. `businessId === undefined` produces a filter on the literal string `undefined` → error → 403.
- **Assumes:** `profiles.role` cannot be self-modified by users. Established by trigger
  `prevent_profile_privilege_escalation` (0017 L21-L35) unless GUC `bookspot.bypass_role_guard = 'on'`.
  `businesses.owner_id` cannot be self-modified: trigger `prevent_business_self_escalation` (0017 L37-L48), same GUC.
- **Establishes:** For owner-scoped actions, "caller owns business X" for the X passed in.

```ts
// L66-L80  createAuthUser
if (!isEmail(email)) throw new HttpError(400, ...);
const password = tempPassword();
const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true, user_metadata: { name, phone, lang: 'ru' } });
if (error) { const msg = /already|registered|exists/i.test(error.message) ? '...уже есть' : error.message; throw new HttpError(400, msg); }
return { userId: data.user!.id, password };
```
- **What:** Creates a pre-confirmed Auth user (`email_confirm: true`, L72) with a temp password.
- **Email collision:** If the email already exists, Auth returns an error; the message is mapped to a fixed string
  (L76) → 400. No lookup of the existing user, no linking of an existing account — every successful path creates a
  brand-new auth user id. Other Auth errors are returned verbatim (L76-L77).
- **Side effect:** Trigger `handle_new_user` (0001 L59-L75) inserts `profiles(id, name, phone, lang)` from
  `user_metadata`; `role` defaults to `'client'` (0001 L21), `business_id` null. `name` and `phone` come from the
  request (owner path L89, L92) or from `masters.name` (staff path L120) plus `body.phone` (L120); neither is length-
  or format-checked here. `phone` is passed as-is: `o.phone ?? null` / `body.phone ?? null` can be any JSON value; the
  trigger reads it with `->>` (text).
- **Establishes:** A fresh `auth.users` row and a `profiles` row with role `client`, whose password only this request knows.
- **Depended on by:** Both creation actions, which then promote the role via RPC.

---

### Action `create_business_with_owner` (L84-L109)

```ts
requireAdmin();
const b = body.business ?? {}; const o = body.owner ?? {};
const email = cleanEmail(o.email); const ownerName = String(o.name ?? '').trim();
if (!ownerName) throw ...400;
const { userId, password } = await createAuthUser(email, ownerName, o.phone ?? null);
const { data: businessId, error } = await admin.rpc('admin_create_business', { p_owner_id: userId, p_name: b.name, ... p_paid_until: b.paidUntil ?? null });
if (error) { await admin.auth.admin.deleteUser(userId); throw new HttpError(400, error.message); }
return json({ businessId, email, password });
```
- **Authority:** `caller.role === 'admin'` (L85). Nothing else.
- **Input validation in this file:** owner name non-empty after trim (L90); email via `isEmail` (L67). Business fields
  are forwarded unvalidated (L95-L101); validation is delegated to the RPC.
- **RPC `admin_create_business` (0022 L390-L433), every path:**
  - `p_name` null or `< 2` chars after trim → exception (L408-L410).
  - `p_city` null/blank → exception (L411-L413).
  - Profile `p_owner_id` already has `business_id` → exception (L414-L416). For a just-created user this is never true.
  - Insert into `businesses` (L418-L420): `category_id` FK to `categories` (0001 L98) → FK error if unknown; `district`,
    `address`, `phone` untrimmed and uncapped; `p_paid_until` cast from JSON string by PostgREST (cast error possible).
  - Insert `business_members(business_id, user_id, 'owner')` (L422).
  - `set_config('bookspot.bypass_role_guard','on', true)` (L424) — transaction-local; remains on for the remainder of
    the PostgREST request's transaction, which ends when the RPC returns.
  - Update profile → `role='business_owner'`, `business_id`, `must_change_password=true` (L425-L427).
  - The RPC performs no caller check (it has no notion of caller; executed as service_role, grant L435-L436).
- **What the RPC assumes the function checked:** that the caller is a platform admin (nothing in the RPC enforces
  this; the EXECUTE grant restricts it to service_role, so the function's L85 is the only gate).
- **Failure compensation:** RPC error → `deleteUser(userId)` (L105); the result of `deleteUser` is not inspected. If
  that delete fails, the auth user and its `client` profile remain. Profile deletion cascades from auth.users
  (0001 L16); `business_members` cascades (0001 L117).
- **Network/exception between L92 and L103:** if `admin.rpc` throws (rather than returning `error`), control jumps to
  L170 without the compensating delete.
- **Error surface:** raw Postgres `error.message` returned to the admin (L106), including FK/constraint text.
- **Output:** plaintext `password` (L108).

---

### Action `create_staff` (L112-L127)

```ts
const { businessId, masterId } = body;
await requireOwnerOf(businessId);
const { data: master } = await admin.from('masters').select('name, user_id, business_id').eq('id', masterId).maybeSingle();
if (!master || master.business_id !== businessId) throw ...404;
if (master.user_id) throw ...400;
const email = cleanEmail(body.email);
const { userId, password } = await createAuthUser(email, master.name, body.phone ?? null);
const { error } = await admin.rpc('link_staff', { p_business_id: businessId, p_user_id: userId, p_master_id: masterId });
if (error) { await admin.auth.admin.deleteUser(userId); throw new HttpError(400, error.message); }
return json({ email, password });
```
- **Authority:** caller is `owner_id` of `body.businessId` (L114). `caller.role` not consulted — an admin who is not the
  owner gets 403; any user who is `owner_id` passes regardless of role.
- **Target-in-scope check:** master must exist and `master.business_id === businessId` (L116) — strict string equality
  of the UUID string from the DB against the body value; a differently-cased UUID in the body would already have
  passed `requireOwnerOf` (Postgres uuid comparison is case-insensitive) but fail here → 404.
- **Already-linked check:** L117, re-checked inside `link_staff` (0022 L445-L447). Neither read locks the master row.
- **Email collision:** handled by `createAuthUser` (L76) → 400; no takeover/linking of an existing user.
- **RPC `link_staff` (0022 L438-L462), every path:**
  - Master not in business → exception P0002 (L443-L444).
  - Master already has `user_id` → exception 23505 (L445-L447). `exists` check without `FOR UPDATE`.
  - Insert `business_members(business_id, p_user_id, 'staff')` (L452) — PK `(business_id, user_id)` (0001 L118).
  - `update masters set user_id = p_user_id` (L453) — unconditional overwrite, no `where user_id is null`.
  - GUC bypass on (L455), profile → `role='staff'`, `business_id`, `must_change_password=true` (L456-L458).
  - Does not verify the profile `p_user_id` is fresh, is a `client`, or has no `business_id`; it relies on the function
    passing an id it just created (L120-L121).
- **What the RPC assumes the function checked:** that the caller owns `p_business_id` (0022 L436-L437 comment); nothing
  in the RPC enforces it.
- **Concurrency:** two concurrent `create_staff` calls for the same master both pass L117 and L445-L447 (no lock), both
  create auth users, and the later `update masters` (0022 L453) overwrites the earlier `user_id`; both get
  `business_members` rows and `role='staff'`. No unique constraint on `masters.user_id` found (grep of migrations).
- **Compensation:** same pattern as admin path (L123, result ignored; thrown exceptions skip it).
- **Client wrapper:** `grantStaffAccess` sends `{businessId, masterId, email}` (admin.js L47-L49), no `phone`;
  `businessId` comes from the auth store (team.jsx L20, L90). The server does not rely on client-side checks
  (team.jsx L84 regex duplicates L37).

---

### Action `reset_password` (L130-L146)

```ts
const targetId = String(body.userId ?? '');
const { data: target } = await admin.from('profiles').select('role, business_id').eq('id', targetId).maybeSingle();
if (!target) throw ...404;
if (caller.role === 'admin' && target.role === 'business_owner') { /* ok */ }
else if (target.role === 'staff' && target.business_id) { await requireOwnerOf(target.business_id); }
else throw ...403;
const password = tempPassword();
const { data: u, error } = await admin.auth.admin.updateUserById(targetId, { password });
if (error) throw new HttpError(400, error.message);
await admin.from('profiles').update({ must_change_password: true }).eq('id', targetId);
return json({ email: u.user?.email, password });
```
- **Authorization matrix (L134-L140):**

  | caller \ target role | business_owner | staff (business_id set) | staff (business_id null) | admin | client |
  |---|---|---|---|---|---|
  | admin | allowed (any owner, no business scoping) | only if caller is `owner_id` of target.business_id | 403 | 403 | 403 |
  | owner of business B | 403 | allowed iff `target.business_id = B` | 403 | 403 | 403 |
  | staff / client | 403 | allowed iff caller is `owner_id` of target.business_id | 403 | 403 | 403 |

  - An admin cannot reset another admin, a client, or staff (unless also owner). An owner cannot reset an admin, another
    owner, or themselves.
  - Owner→staff authority is derived from `profiles.business_id` of the target (L132, L137), not from `masters` or
    `business_members`. `profiles.business_id` is writable only via the GUC bypass (0017 L27-L29), set by `link_staff`
    (0022 L457) and `admin_create_business` (L426).
  - The staff branch is entered by any caller role (no `caller.role` check on L136).
- **Target lookup:** `targetId = ''` or non-UUID → query error discarded, `data` null → 404 (L133). Error vs not-found
  are indistinguishable to the caller; the 404/403 split does reveal whether a UUID corresponds to a profile.
- **Effects:** password replaced via Admin API (L142); existing sessions/refresh tokens are not revoked in this file
  (no sign-out call). `must_change_password = true` write result not checked (L144) — if it fails the response still
  returns 200 with the new password. The flag is cleared by the user via `clear_must_change_password()` (0022 L568-L578),
  executable by any authenticated user for themselves; whether the client enforces the flag is outside this file.
- **Output:** target's email and plaintext password (L145). team.jsx passes `m.user_id` as `userId` (L110).

---

### Action `remove_staff` (L149-L165)

```ts
const { masterId } = body;
const { data: master } = await admin.from('masters').select('business_id, user_id').eq('id', masterId).maybeSingle();
if (!master) throw ...404;
await requireOwnerOf(master.business_id);
if (!master.user_id) return json({ ok: true });
const staffId = master.user_id;
await admin.from('masters').update({ user_id: null }).eq('id', masterId);
await admin.from('bookings').update({ client_id: null, client_name: 'Удалённый пользователь', client_phone: null }).eq('client_id', staffId);
await admin.from('reviews').update({ client_id: null, client_name: 'Удалённый пользователь' }).eq('client_id', staffId);
const { error } = await admin.auth.admin.deleteUser(staffId);
if (error) throw new HttpError(400, error.message);
return json({ ok: true });
```
- **Authority:** caller is `owner_id` of `master.business_id` (L153) — business is derived from the master row, so the
  master is in the caller's business by construction.
- **Target of the delete:** `staffId = masters.user_id` (L156). The function does not read the target's profile: it
  does not check `role = 'staff'`, that `profiles.business_id = master.business_id`, that a `business_members` row with
  role `staff` exists, that `staffId !== callerId`, or that the target is not an admin/owner. The identity deleted is
  whatever `masters.user_id` holds.
- **Who can write `masters.user_id`:** `link_staff` (0022 L453), `remove_staff` (L157), `delete_my_account`
  (0019 L188-L190), and — via PostgREST — any business owner under policy `masters_owner_write`
  (0022 L94-L95: `for all using/with check is_business_owner(business_id)`), which has no column restriction. No column
  grant/revoke and no trigger on `public.masters` guarding `user_id` was found in migrations (grep for
  `grant update`, `before … on public.masters`). FK `masters.user_id → profiles(id)` (0001 L158) only requires the id
  to exist. So the invariant "`masters.user_id` refers to a staff account of that business" is established on the
  `link_staff` path and by nothing found on the direct-table path.
- **Sequence (non-atomic, results unchecked):**
  1. `masters.user_id = null` for this master (L157; result ignored).
  2. Anonymize all `bookings` where `client_id = staffId` across all businesses (L160; result ignored).
  3. Anonymize all `reviews` where `client_id = staffId` (L161; result ignored).
  4. `deleteUser(staffId)` (L162). Cascade: `profiles` (0001 L16) → `business_members` (L117), favorites (0009 L5),
     notification_outbox (0018 L28) cascade; reviews `on delete set null` (0019 L21). Non-cascading FKs to profiles:
     `businesses.owner_id` (0001 L96), `masters.user_id` (L158), `bookings.client_id` (L244). If `staffId` is still
     referenced by another master row or owns a business, the profile delete fails and `deleteUser` returns an error →
     400, after steps 1-3 have already committed.
- **Comparison with `delete_my_account` (0019 L152-L197):** that RPC refuses for an owner with a business (L170-L173)
  and nulls `masters.user_id` for *all* masters of the user (L188-L190); this action nulls only the one master (L157)
  and has no owner/admin guard.
- **Idempotence:** a master with null `user_id` returns `{ok:true}` (L154) after the ownership check.

---

### Error handling (L170-L173)
- `HttpError` → its status and message. Messages include verbatim Auth Admin API errors (L76-L77, L143, L163) and
  verbatim PostgREST/Postgres errors from RPCs (L106, L124).
- Any other exception → 500 with `(e as Error).message` (L172) — e.g. TypeErrors from malformed bodies, network errors
  from supabase-js. `?? 'Ошибка сервера'` applies only when `message` is null/undefined.
- The client surfaces `body.error` to the user verbatim (admin.js L13-L14; team.jsx L95, L113, L135).

---

**Cross-Function Dependencies:**
- Callee `admin.auth.getUser` (external-black-box, Supabase Auth): the function depends on it to reject missing,
  malformed, expired and non-user tokens and to return the true user id (L48-L50). All paths.
- Callee `admin.auth.admin.createUser` (external-black-box): depends on it to reject duplicate emails (L76) — the only
  guard against attaching a new role to an existing account. Fires `handle_new_user` (0001 L59-L75).
- Callee `admin.auth.admin.updateUserById` (external-black-box): sets password (L142). Session revocation behaviour unknown.
- Callee `admin.auth.admin.deleteUser` (external-black-box): compensation (L105, L123, unchecked) and staff removal
  (L162, checked). Failure depends on FK cascades in the DB.
- Callee `admin_create_business` (external-source-available, 0022 L390-L433): validates name/city, inserts business +
  owner membership, promotes profile via GUC bypass. Assumes caller authorization done by L85.
- Callee `link_staff` (external-source-available, 0022 L438-L462): re-validates master∈business and master unlinked
  (unlocked), inserts membership, overwrites `masters.user_id`, promotes profile via GUC bypass. Assumes caller
  ownership done by L114 and that `p_user_id` is fresh.
- Callee `handle_new_user` trigger (0001 L59-L75): creates profile with role default `client`.
- Callee `prevent_profile_privilege_escalation` / `prevent_business_self_escalation` (0017 L21-L48): protect the
  `profiles.role`, `profiles.business_id`, `businesses.owner_id` values this function reads for authorization.
  The function's own `profiles.update({must_change_password})` (L144) does not touch guarded columns.
- Callers: `apps/mobile/src/utils/supabase/admin.js` `callAccounts` (L8-L21) via `supabase.functions.invoke`, which
  attaches the user's session JWT; exported wrappers `createBusinessWithOwner` (L25), `grantStaffAccess` (L47),
  `revokeStaffAccess` (L51), `resetPassword` (L56). UI: team.jsx L90, L110, L131. Any HTTP client holding a user JWT
  can call the endpoint directly with arbitrary body fields; the client wrappers impose no constraint the server relies on.
- Shared state: `profiles` (role, business_id, must_change_password — also written by link_staff, admin_create_business,
  set_platform_admin, clear_must_change_password, delete_my_account); `businesses.owner_id`; `masters.user_id` (also
  written by owners via RLS policy `masters_owner_write`, link_staff, delete_my_account); `business_members`;
  `bookings.client_*`, `reviews.client_*`; `auth.users`.
- Invariant couplings: owner-scoped authorization in this file and in RLS (`is_business_owner`) use the same predicate
  (`businesses.owner_id`), so they agree. `remove_staff`'s choice of which auth user to delete depends on
  `masters.user_id`, which RLS lets the owner set freely; `reset_password`'s owner scoping depends on
  `profiles.business_id`, which only GUC-bypassing definers can set. The two owner→staff actions therefore derive the
  staff identity from differently-protected columns.

**Open Questions:**
- unclear; need to inspect deployed function settings: is `verify_jwt` enabled for `manage-accounts` at the gateway?
  `supabase/config.toml` has no per-function section.
- unclear; need to inspect supabase-js `GoTrueClient.getUser('')` for the pinned `@supabase/supabase-js@2` (unversioned
  esm.sh import, L10): confirms that an empty token falls back to a (non-existent) stored session and returns an error
  rather than an unexpected result.
- unclear; need to inspect Supabase Auth: does `updateUserById({password})` revoke existing refresh tokens/sessions of
  the target? Nothing in this file does so.
- unclear; need to inspect whether any path other than `link_staff` can leave `profiles.role='staff'` with a
  `business_id` that does not match a `business_members` row (relevant to reset_password's scoping at L136-L137).
- unclear; need to inspect whether `set_platform_admin` (0022 L546) can produce an admin whose `businesses.owner_id`
  rows exist, and how `create_business_with_owner` interacts with `admin_unlink_business` (not read here).
- unclear; need to inspect client: does the app enforce `must_change_password` before allowing use (L144 sets it;
  failure is silent)?
- unclear; need to inspect `masters` INSERT path for owners: can an owner insert a new master row with `user_id`
  pre-set (policy 0022 L94-L95 `for all`), and does any client screen do so?
- Supabase Auth password policy (minimum length/complexity) vs the 10-char generated password: not inspected.
