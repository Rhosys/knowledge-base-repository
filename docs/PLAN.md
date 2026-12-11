# Knowledge Base — Plan

Multi-tenant knowledge base built on [SilverBullet](https://github.com/silverbulletmd/silverbullet) (MIT), deployed with the same infrastructure expectations as `SES-Email-Adapter` (backend) and `SES-Email-Adapter-UI` (web).

Source references below are to upstream `silverbulletmd/silverbullet` @ `203394e` (v3.0.1).

| Repo | Role | SES equivalent |
| --- | --- | --- |
| `knowledge-base-repository` | Fork of SilverBullet (Rust server + TS client) + our AWS adapters + **all** AWS infra (Tofu) | `SES-Email-Adapter` |
| `knowledge-base-ui` | Vue 3 shell (login, accounts, spaces, settings) + landing page | `SES-Email-Adapter-UI` |
| `knowledge-base-android` (to be created) | Native Kotlin Android app | — |

---

## 1. Decisions so far

| # | Topic | Decision |
| --- | --- | --- |
| 1 | Domain | `kb.rhosys.cloud`. Route53 zone exists; looked up as a data source. |
| 2 | AWS | Separate AWS account, `eu-central-1`. Bootstrap identical to SES (§9). |
| 3 | `service_name` | `knowledge-base`. Tofu state key `knowledge-base-repository/terraform.tfstate`. |
| 4 | Auth | Authress at `login.rhosys.cloud`, new KB application. |
| 5 | Runtime | Lambda only. |
| 6 | Language | **Keep SilverBullet's Rust server.** Add AWS adapters as new crates. No rewrite (§2). |
| 7 | Data | DynamoDB + S3. No Aurora. |
| 8 | Search | DynamoDB native vector search, Titan Embed Text v2 (1024d). |
| 9 | Tenancy | Accounts contain **several spaces**. Account ID and space ID are in paths, PKs and S3 prefixes. |
| 10 | URL layout | SES layout: `/` landing, `/a/` shell, `/pr/<slug>/`, `/api/*`, `/content/*`, `/.well-known/*`, `wss.`. The **space origin** is still open (§5, A1). |
| 11 | WebSocket | API GW WebSocket API, mirroring SES. |
| 12 | Sanitizer | Duplicate SES ADR-011 isolated Lambda (§6). |
| 13 | File bodies | **Reads:** CloudFront signed cookies, path-scoped to the space, served from S3. **Writes:** presigned S3 PUT/POST, one URL per file, reused for each save until it expires (audit C1). |
| 14 | CI/CD | Mirror SES pipeline, including MiniStack. |
| 15 | Web | Vue 3 shell, like SES UI. |
| 16 | Android | Native Kotlin, new repo, plan only (§8). |
| 17 | Branches | Both repos work on `main`. |

---

## 2. Why we keep Rust

Nothing requires TypeScript. The upstream server already isolates every part we must replace behind a trait. We implement those traits for AWS and keep the rest unchanged.

| Upstream trait | Where | Our implementation |
| --- | --- | --- |
| `SpacePrimitives` + `ConditionalSpacePrimitives` (list, meta, read, write, delete, conditional write/delete) | `server-common/src/types.rs:152`, `server-common/src/space/conditional.rs` | `S3DynamoSpace`: metadata in DynamoDB, bytes in S3. Conditional writes are DynamoDB condition expressions on `sha256`. |
| `RequestAuthorizer` | `server/src/auth/authorizer.rs:61` | `AuthressAuthorizer`: session verified per §4. |
| `AccessPolicy`, `IdentityResolver` | `ServerState` fields (`server/src/state.rs`) | Authress permissions on `accounts/{accountId}/spaces/{spaceId}` → `none` / `read` / `write`. |
| `SearchBackend` | `server-search`, `ServerState.search` | `DynamoVectorSearch`: Bedrock Titan v2 + DynamoDB vector index. |
| `ServerState.space: Arc<dyn SpacePrimitives>` | `server/src/state.rs:70` | One `ServerState` per space, built on request and cached per warm Lambda instance. |

New crates:
- `server-aws`: the adapters above.
- `bin/lambda`: entry point.
  - Uses the `lambda_http` crate to run the upstream axum router.
  - Parses `/accounts/{accountId}/spaces/{spaceId}/` from the path, then dispatches to that space's router.
  - This replaces upstream `multi` mode (`spaces.json` on disk).

Upstream features turned off on Lambda (no local disk, no long-lived process):
- file watcher
- Git revisions
- headless-Chrome runtime
- `/.shell`
- built-in login and dashboard
- SSR (only used for anonymous public spaces, `server/src/ssr.rs:1`)
- local ONNX semantic models

Exact consequences are listed in §10, B.

**Follows from upstream:**
- The server serves the client bundle, and `/.ping` reports `X-Server-Version`; the client shows "new version available" on mismatch (`server/src/state.rs`, `version`).
- So the client and server **must be built from the same fork commit**. The SilverBullet client therefore lives in **this** repo, not in `knowledge-base-ui`.

---

## 3. Client integration (explicit)

What the upstream client does today, and what we do:

| Client behaviour (source) | Our integration | Client change? |
| --- | --- | --- |
| Server URL is `document.baseURI + "/.fs"` (`client/client.ts:526`). The service worker uses its own location (`client/service_worker.ts:66,381`). The server renders `<base href="{host_prefix}/">` (`client/html/index.html:9`). | Each space is served at prefix `/accounts/{accountId}/spaces/{spaceId}`, with `host_url_prefix` set to it. | **No** |
| Browser auth is **cookie-only**. A Bearer token is only for embedders and is read once (`client/client.ts:538-542`). Service-worker sync passes no token (`client/service_worker.ts:397`). `EventSource` cannot send headers. | The Authress SDK's own `authorization` cookie, which the browser sends automatically on same-host requests (§4). | **No** |
| On `401`, the client follows the `Location` header (`client/spaces/http_space_primitives.ts:196-206`). | Our server answers `401` + `Location: /a/login?redirect=<space path>`. That is the SES `LoginView` flow (§4). | **No** |
| Live changes come from `/.events` SSE (`client/realtime_events.ts`). Without it, the client re-probes every 60 s, and the service worker syncs every **20 s** (`client/service_worker/sync_engine.ts:25`). | Phase 1: `/.events` returns `404` → polling. Phase 2: WebSocket push (§10, B8): the `EventSource` in `realtime_events.ts` is replaced by a WebSocket. | Phase 2 only |
| File bodies go over `GET` / `PUT /.fs/<path>` (`client/spaces/http_space_primitives.ts:325,361`), from both the editor and the service worker (same class). | Required: presigned S3 (decision 13). Contract below. | **Yes — `HttpSpacePrimitives.readFile` and `writeFile` only** |

### Presigned file contract (the only client change)

> **Superseded by audit B3 (S3 versioning), C1 (signed-cookie reads, reusable presigned writes) and C2 (presigned PUT; `If-Match` blocking waits for `scripts/validate-s3-conditional-writes.ts`).** To be rewritten once C8 and C9 are decided.

**Download**
1. `GET /.fs/<path>` with request header `X-Presign: 1`.
2. Server returns `200`, empty body, and today's meta headers (`X-Last-Modified`, `X-Created`, `X-Permission`, `X-Content-Length`, `ETag`), plus `X-Download-Url` (presigned S3 GET, 5 min).
3. Client fetches that URL without credentials. The S3 bucket CORS allows GET from the space origin.

**Upload**
1. `POST /.uploads` with `{path, size, sha256, contentType}`. Server returns `{uploadId, url, fields}`: a presigned POST to `accounts/{a}/spaces/{s}/uploads/{uploadId}`, with `content-length-range` = `size`.
2. Client POSTs the file to S3.
3. Client sends `PUT /.fs/<path>` with header `X-Upload-Id: <uploadId>`, an empty body, and today's `If-Match` / `If-None-Match`. Server then:
   - has the **sanitizer** verify size + sha256 of the staged object;
   - does a DynamoDB conditional commit;
   - returns meta, as today.
4. Storage is content-addressed: `accounts/{a}/spaces/{s}/blobs/{sha256}`. A commit only moves the DynamoDB pointer, so concurrent commits cannot leave S3 and DynamoDB disagreeing.
5. Staged uploads expire via lifecycle. Unreferenced blobs are garbage-collected.

The patch is kept as one commit on our fork's client, rebased on each upstream release.

---

## 4. Tenancy, origin and session

**Model:** Account → Spaces → Files. Authress resources:
- `accounts/{accountId}` (manage the account)
- `accounts/{accountId}/spaces/{spaceId}` (`read` | `write`)

**DynamoDB** (single table, `pk` / `sk` / `gsi1`, SES conventions):

| Item | `pk` | `sk` |
| --- | --- | --- |
| Account | `ACCT#{a}` | `ACCOUNT` |
| Space | `ACCT#{a}` | `SPACE#{s}` |
| Search chunk + `embedding` | `ACCT#{a}#SPACE#{s}` | `CHUNK#{path}#{n}` |
| WebSocket connection | `WSCONN#{connectionId}` | — (`gsi1pk = ACCT#{a}#SPACE#{s}`) |

The vector index partition key is the space `pk`, so every search is scoped to one space.

**S3:**
- Spaces bucket (private): `accounts/{a}/spaces/{s}/blobs/…` and `…/uploads/…`
- Content bucket (CDN `/content/*`): `content/accounts/{a}/spaces/{s}/…` — sanitizer output only, SES layout.

### Authress login SDK — how it works

Source: `@authress/login` 2.6.450 (the version SES UI locks), `src/index.js`.

1. **`new LoginClient({ authressApiUrl: 'https://login.rhosys.cloud', applicationId })`**
   - Sets `enableCredentials = true` when the page is HTTPS, not localhost, and shares the parent domain with the login host (`kb.rhosys.cloud` vs `login.rhosys.cloud` → `rhosys.cloud`) (`index.js:52`, `getMatchingDomainInfo`).
   - Then every SDK call to `login.rhosys.cloud` uses `credentials: 'include'` (`httpClient.js:104`), so the Authress login session cookie is sent.
   - On page load it runs `userSessionExists({ backgroundTrigger: true })` unless `skipBackgroundCredentialsCheck` is set (`index.js:56`).
2. **`authenticate({ redirectUrl, inviteId?, connectionId? })`** (`index.js:780`)
   - POSTs `/authentication` with a PKCE S256 challenge.
   - Stores the nonce, code verifier and redirect URL in `localStorage['AuthenticationRequestNonce']`.
   - Redirects to the Authress login page, which returns to `redirectUrl` with `?code&nonce`.
3. **`userSessionExists()`**: serialized, collapses duplicate calls.
   - **Returning from login** (stored nonce matches the URL): exchanges the code at `/authentication/{nonce}/tokens`. It writes the access token with `document.cookie` as `authorization` (`path=/`, `SameSite=Strict`, expiry = token expiry, host-only, **not HttpOnly**), and the ID token into `localStorage['AuthenticationCredentialsStorage']` (`index.js:364`).
   - **Otherwise**: if a valid identity exists (ID token not expired, and the `authorization` cookie is still present), it returns `true`.
   - **Otherwise**: `PATCH /session` with credentials (`index.js:406`). This is a silent refresh from the Authress session; it writes a new `authorization` cookie (`index.js:411`).
4. **`ensureToken()`** (`index.js:852`)
   - Calls `userSessionExists()`, waits up to 5 s for a session, and returns the `authorization` cookie whose `iss` is the login host.
   - Returns `null` if the Authress application is configured to keep the access token away from JavaScript (HttpOnly mode, the `enableAccessToToken` messages at `index.js:888`).
5. **`logout(redirectUrl)`** (`index.js:954`): clears the SDK cookies and localStorage, then `DELETE /session` with credentials, or redirects to `/logout`.

### How SES UI uses it

| Use | Where | Call |
| --- | --- | --- |
| Single client | `src/lib/auth.ts` | `new LoginClient({ authressApiUrl: VITE_AUTHRESS_LOGIN_URL, applicationId: VITE_AUTHRESS_APPLICATION_ID })` |
| Route guard (every `requiresAuth` route) | `src/router/index.ts:210` | `userSessionExists()`; if false → `/login?redirect=<fullPath>` |
| Login page / OAuth callback | `src/views/LoginView.vue` | `userSessionExists()` (handles `?code`), then `router.replace(redirect)`; else `authenticate({ redirectUrl: location.href })` |
| API calls | `src/lib/api.ts:153` | `ensureToken()` → `Authorization: Bearer <token>` |
| WebSocket | `src/composables/useRealtime.ts:124,160` | `ensureToken()` → `?token=` query string; re-sent to the shared worker every 30 s |
| Identity | `src/composables/useIdentity.ts`, `src/main.ts:82` | `waitForUserSession()`, `getUserIdentity()` |
| Invites | `src/views/InviteView.vue` | `authenticate({ inviteId, redirectUrl: <base>/login })` |
| Settings | `src/views/SettingsView.vue` | devices, MFA, `linkIdentity`, `getUserProfile` |
| Logout | `src/lib/auth.ts` | `logout(redirectUrl)` |

The SES backend authorizer reads only `Authorization: Bearer`. CloudFront's `/api/*` cache policy already forwards the `authorization` cookie.

### KB session (same SDK, same flow as SES)

- **Shell** (`kb.rhosys.cloud/a/`): identical to SES UI — same `LoginClient`, route guard, `LoginView`, `InviteView`, `ensureToken()` + Bearer for `/api/*`, and `?token=` for the WebSocket.
- **Space pages** (SilverBullet client on the same host): the browser automatically sends the SDK's host-only `authorization` cookie with every same-host request, including the client's `fetch`, its service-worker sync and `EventSource`. **No SilverBullet client change.**
- **Server** (Rust): our dispatch layer, async and run before the upstream router:
  1. Takes the Authress JWT from the `authorization` cookie, or from `Authorization: Bearer` for Android.
  2. Verifies it against the `login.rhosys.cloud` JWKS (cached per instance).
  3. Checks the Authress permission on `accounts/{a}/spaces/{s}`.
  4. Puts the result in a request extension, which our sync `RequestAuthorizer` reads.
- **Keeping the cookie fresh inside a space:** the SDK only refreshes on `userSessionExists()`, and the SilverBullet page doesn't load the SDK. Two pieces:
  1. Inject a small script through upstream's `additional_head_html` hook (`ServerState.additional_head_html`, `SB_HEAD_HTML`). It creates the same `LoginClient` and calls `userSessionExists()` on load, on `visibilitychange`, and shortly before token expiry. This is a silent `PATCH /session` that rewrites the cookie in place. No client change.
  2. Fallback when the Authress session itself is gone: `401` + `Location: /a/login?redirect=<space path>`. The KB `LoginView` must `location.assign()` paths outside the Vue router base; SES's `router.replace()` only handles in-app paths.

Whether the token is exposed to space scripts is decision **A1** (§10).

---

## 4a. Scripts = macros (decided, audit A1)

**Rule:** scripts are macros that run on the page, like a plugin system. They can only call primitives we provide. **A raw HTTP client is never provided.**

**Why it's enforceable:** Space Lua is a tree-walking interpreter in TypeScript (`client/space_lua/parse.ts`, `eval.ts`, `runtime.ts`), with no JavaScript `eval`. A script can only call what its environment exposes: the stdlib modules in `client/space_lua/stdlib/` and the syscalls bridged in `client/space_lua_api.ts`. We own that environment.

**Must be removed from the macro environment:**
- `js.import` / `js.importFromSpace`: loads arbitrary JavaScript (`docs/Reference/API/js.md`).
- `http.request` and `net.*` fetch / proxy functions: a raw HTTP client (`docs/Reference/API/http.md`, `net.md`).
- **User-supplied plugs** (`*.plug.js` in a space): plain JavaScript in Web Workers with `fetch`, which cannot be sandboxed by an interpreter. Only plugs bundled in our build run.

**Macro plugin system (to design, audit A4):**
- Every macro is explicitly defined through a plugin system. There is no generic endpoint and no generic proxy.
- **Server-side macros** run automatically on the data, driven by the macro definition and the macro saved in the document or space.
- **Frontend macros** run only on the page. They may call the same published endpoints through a frontend macro system.
- Precedent to evaluate: SES runs user code in an isolated Lambda (`src/isolated/user-code-executor.ts`, QuickJS, 128 MB, 1 s, logs-only IAM).

**To do next (Phase 1):**
- Classify every stdlib module and every syscall exposed to Lua (allow / remove / replace with a scoped primitive), and write the result here.
- Widget and DOM output that macros render must be HTML-sanitized. A CSP on space pages limits `img-src` / `connect-src` / `script-src` to our own origins, so rendered output can't leak data through resource loads.

---

## 4b. Concurrent editing (decided, audit B1)

Upstream deliberately does not use CRDT (`docs/Features/Collaboration.md`, marked experimental). Behaviour we keep:
- Concurrent saves are merged line- and word-aware on the server (`server-common/src/reconcile.rs`, `server-merge`).
- Real clashes are written with Git-style markers and shown as an edit-conflict widget with both sides + the original, so no text is lost.
- Binaries (and text over 1 MB) get a sibling `name.conflicted-<hash>.ext` copy.
- A deletion never silently wins over an edit.

On Lambda:
- Every save is a DynamoDB conditional write on the content hash.
- A `412` goes to upstream reconcile (`POST /.fs/<path>`). The client sends the base text itself (`ReconcileRequest.base_text`, `server-common/src/reconcile.rs`), so merging does not depend on stored history (B3).
- Reconcile bodies pass through Lambda (6 MB limit; upstream merge limit is 1 MB).
- Upstream applies remote edits to open editors "within a couple of seconds" only with server push, so **B8 is a priority**.
- Integration tests cover concurrent writers across Lambda instances.

---

## 5. Backend infrastructure (`deploy/`, OpenTofu)

Mirrors SES `deploy/`, with the same conventions:
- `allowed_account_ids`, `default_tags`, `us_east_1` alias
- S3 backend with `use_lockfile`
- `-an` account-regional buckets
- deletion protection on data stores
- CI-managed Lambda code via `ignore_changes`

| File | Contents |
| --- | --- |
| `providers.tf`, `variables.tf`, `config.tf` | As SES. Zone `kb.rhosys.cloud`, `service_name = "knowledge-base"`. |
| `encryption.tf` | Authress service-client Ed25519 KMS key, as SES. |
| `api.tf` | HTTP API + Lambda authorizer for `/api/*` (shell management API, Bearer header). Space routes `ANY /accounts/{a}/spaces/{s}/{proxy+}` are cookie-authenticated **inside** the server (`RequestAuthorizer`), so they have no API GW authorizer. WebSocket API + authorizer. Regional ACM cert + custom domains. |
| `cdn.tf` | CloudFront as SES (`/a/*`, `/a/assets/*`, `/pr/*`, `/api/*`, `/.well-known/*`, `/content/*`, landing default), plus space routing per A1. Client bundle (`/.client/*`) cached at CloudFront by fork version. |
| `compute.tf` | Main Lambda: **Rust**, `provided.al2023`, `production` alias, shared log group, IAM (DynamoDB, spaces/content S3, SQS, Bedrock Titan, KMS, WebSocket manage, invoke sanitizer). |
| `isolated.tf` | Content-sanitizer Lambda; role has **CloudWatch Logs only**. |
| `storage.tf` | DynamoDB table + vector index; spaces bucket (CORS for presigned GET/POST, lifecycle on `uploads/`); SQS jobs queue. |
| `content_storage.tf`, `bedrock.tf`, `outputs.tf`, `tests/*.tftest.hcl`, `summarise-destructive-changes.ts` | As SES. |

Not carried over: VPC, Aurora, CodeBuild migrations, SES mail, Step Functions, Scheduler, long poller, user-code executor.

Build and deploy:
- `cargo lambda build --release` (main + sanitizer)
- client bundle built by upstream `npm run build`, embedded as upstream does
- `make.ts` keeps the SES flow: upload zip, publish `production` alias.

---

## 6. Isolated content sanitizer (SES ADR-011 duplicate)

KB content is untrusted: uploads, imported zips, attachments, and fetched URLs. Parsing it must not happen where S3, DynamoDB and Bedrock credentials live.

```
Main Lambda (full IAM)                      Content Sanitizer (logs-only IAM)
──────────────────────                      ─────────────────────────────────
presigned GET  (staged upload / blob)  ───► fetch bytes
presigned POST (content/accounts/…)    ───► upload sanitized derivatives
                                            verify size + sha256 of uploads,
                                            parse markdown/HTML, sanitize HTML,
                                            decode/re-encode images, unzip
                                            imports, extract text (PDF/Office),
                                            chunk for embeddings
                                 ◄───────── { sha256, size, text, chunks[], assets[], issues[] }
```

**Enforcement** (four layers, as SES):
1. `CLAUDE.md` rule.
2. Banned parsing/hashing crates outside `sanitizer/` (`cargo deny` or a test that greps `Cargo.toml` dependencies per crate).
3. A test that fails if the main Lambda crate graph includes a banned crate.
4. IAM: the sanitizer role has logs only. Data enters only via presigned URLs and leaves only via the response or presigned POST.

Written as `docs/adr/001-content-sanitizer-security-boundary.md` in Phase 0.

---

## 6a. Search

1. A commit of a `.md` file enqueues an `INDEX` job on SQS.
2. The sanitizer chunks the file (upstream chunker reused).
3. The main Lambda embeds the chunks with Titan v2 and writes `CHUNK#` items.
4. `/.search/status` advertises the `natural` mode. `/.search/query` and `/.search/related` run inside the space partition.

---

## 7. CI/CD and phases

CI is the SES `build.yml` with the KB names. Changes:
- Rust toolchain + `cargo-lambda` in `.github/actions/setup`
- `cargo test` + `cargo clippy` added to `npm test` / `check`
- MiniStack integration tests:
  - `.fs` contract per space
  - cross-space and cross-account denial
  - presigned upload/download
  - sanitizer invoke

| Phase | Deliverable | Done when |
| --- | --- | --- |
| 0 | Fork imported, Tofu skeleton, Lambda serving `/.ping` for a hard-coded space, sanitizer stub, CI, ADR-001. Shell placeholder at `/a/`. | Pipeline green; `/.ping` via CloudFront. |
| 1 | `S3DynamoSpace`, Authress session, space dispatch, presigned client change, account/space management API + shell UI. | A user edits a space; other spaces and accounts are refused (tested). |
| 2 | Live updates via WebSocket push (B8), reconcile/merge verified across Lambda instances. | Two browsers converge. |
| 3 | Search. | Results scoped to the space. |
| 4 | Revisions, proxy (via sanitizer), attachment text extraction. | — |
| 5 | Android (§8). | Play internal track. |

---

## 8. Android (native Kotlin) — `knowledge-base-android`

- Kotlin + Jetpack Compose. Authress OAuth + PKCE (AppAuth). Tokens in Keystore.
- Uses the same space HTTP contract (`/.fs` listing, presigned GET/POST, conditional writes, `/.search/*`). Room cache for offline use.
- **Limitation from upstream:** queries, Space Lua and plugs run only in the SilverBullet web client. Native Android renders static markdown; dynamic blocks do not render (§10, E6).
- `/.well-known/assetlinks.json` for App Links. FCM later.

---

## 9. Prerequisites (KB AWS account, same pattern as SES)

- OIDC + `GitHubActionsRole` trusting both KB repos.
- `rhosys-opentofu-<acct>-eu-central-1` (state) and `rhosys-deployments-artifacts-<acct>-eu-central-1` buckets.
- Zone `kb.rhosys.cloud`.
- GitHub: secret `AWS_ACCOUNT_ID`; environments `production-auto` and `dangerous-infrastructure-deployment`.
- Authress KB application. Service client registered with the KMS public key.
- Bedrock Titan v2 access.

---

## 10. Audit — hidden assumptions and issues we would otherwise fix later

Status: **D** = needs your decision · **V** = verify before building · **P** = planned handling.

### A. Security / tenancy
| # | Finding | Status |
| --- | --- | --- |
| A1 | **Decided: scripts become macros.** They run on the page like a plugin system and may only call primitives we provide. A raw HTTP client is never provided. See §4a. | **Decided** |
| A2 | **Decided: never cache.** Authress tokens are not account-scoped, so every request checks Authress for permission on `accounts/{a}/spaces/{s}`, with no caching. Revocation is immediate. Cost: one Authress call per request, including every 20 s sync poll. | **Decided** |
| A3 | **Decided: add a macro-author role.** Per space: `read`, `write` (page text), `macro-author` (may add or change macros). On every commit, the sanitizer extracts the script-bearing parts of the page and returns their hash. The server compares it with the stored hash and refuses (`403`) a change from a user without `macro-author`. To classify in Phase 1: which constructs count as macros (`space-lua` blocks, inline `${...}` expressions, query blocks, `space-style`). | **Decided** |
| A4 | **Decided: no generic `/.proxy` endpoint.** Macros are explicitly defined through a plugin system (to be designed, §4a). No generic macro endpoint is assumed. | **Decided** |
| A5 | **Decided: client-side encryption deleted.** Too complex now, unclear with several users editing at once, and it would break server-side search. Our fork always sends `enableClientEncryption = false` in `BootConfig` (`server-common/src/types.rs`) and removes the option from the client. Note: server-side search itself "may or may not be necessary" (affects §6a and B4). | **Decided** |
| A6 | **Decided: no anonymous access to the app; publishing is explicit,** the way CI/CD platforms publish sites (e.g. GitHub Pages on `github.io`). A page or space is made public only by explicitly publishing it. It is rendered to static files in S3 and served by a **dedicated CloudFront** on a **separate registrable domain**, not under `rhosys.cloud` or `rhosys.ch`, because the rendered content is untrusted (same reason as `github.io` / `googleusercontent.com`). Rendering parses untrusted markdown, so it runs in the isolated sanitizer (§6). Upstream SSR stays off. Open: the domain name, and when it is built. | **Decided** |
| A7 | **Decided: copy SES flows, no billing.** Account creation/onboarding, Authress invite links (`InviteView`, `authenticate({ inviteId })`), team invites and membership as SES (`.kiro/specs/account-creation-flow`, `team-invite-flow`). Billing later. | **Decided** |

### B. SilverBullet server on Lambda
| # | Finding | Status |
| --- | --- | --- |
| B1 | **Decided: keep upstream three-way merge (no CRDT).** See §4b. **B8 (server push) is a priority.** | **Decided** |
| B2 | **Decided: later.** `/.help` returns `404` for now. It will come from the same per-space index / unified RAG store we build for search (§6a, B4), not from an in-memory scan. | **Decided** |
| B3 | **Decided: history = S3 object versioning.** Files are stored path-keyed (`accounts/{a}/spaces/{s}/files/{path}`) in a bucket with **versioning on**; every write is a version. The client **batches/debounces** local changes before writing to the server, to keep versions meaningful (upstream autosaves 1 s after typing stops, `client/content_manager.ts:76`; to verify whether the service-worker sync path already batches). This **replaces the content-addressed `blobs/{sha256}` design in §3**; the commit mechanism is revisited under C1/C2. Still to define: the history UI (upstream `/.revisions/*` contract over `ListObjectVersions`), and retention of old versions (C6). Upstream Git revisions and Git Sync stay off. | **Decided** |
| B4 | **Decided: semantic only in v1.** DynamoDB vector index + Titan v2 (§6a). `/.search/status` advertises `capabilities.modes = ["natural"]` (the first mode is the default, per upstream `docs/Integrations/HTTP API.md`); no word/phrase modes. Verify the client UI hides word/phrase when they are not advertised. | **Decided** |
| B5 | **Decided: fork the storage interface to async.** `SpacePrimitives` / `ConditionalSpacePrimitives` (`server-common/src/types.rs:152`, `space/conditional.rs`) become async, so S3/DynamoDB calls are awaited directly instead of blocking a thread in `run_blocking`. Scope measured at `203394e`: 11 non-test implementations and 49 non-test files that call them or use `run_blocking` (server, server-common, server-search, server-mcp, server-space-tools, bin). This widens the upstream diff we must rebase per release (E7). Option to evaluate: propose the async change upstream to shrink our fork. | **Decided** |
| B6 | **Decided: S3 + CloudFront.** At deploy, the editor bundle (`/.client/*`) is published to the web bucket under a per-backend-version prefix. CloudFront serves `/.client/*` from S3. The bundle is not embedded in the Lambda binary. The bundle version must equal the server version. | **Decided** |
| B7 | **Decided: same as SES.** Backend PRs get no preview environment. SilverBullet changes are tested locally and with MiniStack, and only `main` deploys. The UI repo `/pr/<slug>/` previews cover the shell only. | **Decided** |
| B8 | **Decided: WebSocket push, like SES.** API GW WebSocket API; `WSCONN#` items indexed per space (`gsi1pk = ACCT#{a}#SPACE#{s}`); every successful write does `postToConnection` to that space's connections. Client change: replace the `EventSource` in `client/realtime_events.ts` with a WebSocket. Auth as SES: `?token=` from `ensureToken()` of the head-injected SDK (§4). No SSE; `/.events` returns `404`. | **Decided** |
| B9 | **Decided: cap `.md` at 2 MB.** The server rejects larger `.md` writes with `413`, so a reconcile request (base text + client text) always fits in Lambda's 6 MB payload and 30 s timeout. Attachments are not capped by this; their transfer path is decided under C1/C2. | **Decided** |

### C. Storage, cost, scale
| # | Finding | Status |
| --- | --- | --- |
| C1 | **Decided: reads via CloudFront signed cookies; writes via presigned PUT/POST.** Reads: cookies scoped to `/accounts/{a}/spaces/{s}/`; CloudFront serves the file from S3 with no Lambda. Writes: the client gets one presigned URL per file and reuses it for every save while editing. Verified: a presigned URL works any number of times until it expires, and its lifetime is capped by the signing credentials (the Lambda role's are temporary). Anyone holding it can write until it expires, even after their access is revoked. Consequences: C2, C8, C9. | **Decided** |
| C2 | **Decided (interim): save to S3 now; conflict blocking waits for a test.** **Planning assumption (until the script is run): unsigned `If-Match` works on a reused presigned PUT, so the plan continues on that basis.** Pages are saved with a presigned **PUT**, one URL per file, reused for each save. AWS lists conditional writes only for `PutObject`, `CompleteMultipartUpload` and `CopyObject`, not POST. The AWS docs we read (conditional writes, conditional requests, `PutObject`, presigned upload, enforcement) do not say whether S3 honours an **unsigned** `If-Match` on a presigned PUT, so it must be tested. **Until `scripts/validate-s3-conditional-writes.ts` passes against real S3, the client sends no `If-Match`:** the last write wins, and S3 versioning (B3) keeps every overwritten version. When the test passes: patch the client to treat S3's ETag as opaque (`client/spaces/revision.ts`) and send it as `If-Match`; treat `409` like `412`; treat `404` (delete marker) as a conflict. If only signed `If-Match` works: one presigned URL per save. Run: `npm run validate:s3-conditional-writes -- <bucket>` (the only input; AWS CLI credentials). It also checks: URL reuse, create-only `If-None-Match`, concurrent saves, one version per save, expiry, Content-Type control (C9), size caps (B9), whether POST honours `If-Match`, and bucket-policy enforcement. Found while writing it: the JS SDK leaves `Content-Type` unsigned unless asked, and presigned `PutObject` URLs need `requestChecksumCalculation: WHEN_REQUIRED`, or every upload fails its checksum. Check the Rust SDK for the same. Client reads still need `X-Last-Modified` / `X-Permission` (`client/lib/util.ts:32`), which S3 does not send: decide with C8. | **Decided** (interim) / **V** |
| C3 | **Decided: fetch the full listing only on page load and on route change** (navigating to another page in the space). There is no 20 s periodic listing: a client change to the sync engine (`client/service_worker/sync_engine.ts:25`). Changes between those come from the WebSocket push (B8). Pushes missed while the WebSocket was disconnected are picked up at the next route change. | **Decided** |
| C8 | **Decided: S3 is the only file store; no DynamoDB file items.** The listing is `ListObjectsV2` on the space prefix, run by the Lambda on load and route change (C3), giving `name`, `size` and `lastModified`. `contentType` comes from the extension; `perm` comes from the user's role. An S3 event → Lambda queues the embedding job (C7) and sends the WebSocket push (B8). DynamoDB keeps only `WSCONN#` connection items for the push, no file data. The `FILE#` items in §4 are removed. Per-file fields live in S3 user metadata (`x-amz-meta-*`, 2 KB max), e.g. `x-amz-meta-created`. The presigned PUT URL is issued with `created` signed into it: the original value for an existing file, or "now" for a new one, so reusing the URL keeps `created` unchanged. `ListObjectsV2` cannot return user metadata (its only optional attribute is `RestoreStatus`), so the listing Lambda does one `HeadObject` per file to read it. That is N extra requests per listing, made only on load and route change (C3). Page reads via CloudFront return `x-amz-meta-created`, which the client must map to `created` (client change, or a CloudFront Function renaming the header to `X-Created`). **To verify:** whether S3 requires `x-amz-meta-*` headers to be signed on presigned PUTs. | **Decided** |
| C9 | Files are served by CloudFront on the app's own origin (`kb.rhosys.cloud`). An uploaded `.html` / `.svg` would run as the app (stored XSS). Needs `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff` and a CSP `sandbox` on file responses, or a separate file domain. | **D** |
| C4 | **Decided: search is per space only.** Partition stays per space (`ACCT#{a}#SPACE#{s}`); no cross-space fan-out. | **Decided** |
| C5 | **Decided: mirror SES + S3 CRR.** DynamoDB global table replica in `eu-central-2` (as SES), plus S3 cross-region replication of the files bucket to `eu-central-2`, all versions included (needs versioning on both buckets, B3). Deletes and purges (C6) must also reach the replica. | **Decided** |
| C6 | **Decided.** Retention: versions kept 5 years (S3 lifecycle `NoncurrentVersionExpiration` = 1826 days on the files bucket and its `eu-central-2` replica, C5; expired delete markers removed). Account/space deletion: **not offered yet.** The API routes and UI exist, but the API returns `501 Not Implemented` and logs a TRACK (SES convention) on every attempt. The purge design comes later. | **Decided** |
| C7 | **Decided: async whole-page embedding via SQS FIFO.** Each save enqueues a message to a FIFO queue with `MessageGroupId = {accountId}#{spaceId}#{path}`, so one page's jobs run in order. The queue delay is the maximum: 900 s (15 min). FIFO queues allow a queue-level delay only, not a per-message one. The worker embeds the page's **current** S3 version and skips the job if that version's hash is already embedded, so a burst of saves costs one embedding. `MessageDeduplicationId` = group id + S3 version id. Saves go straight to S3 (C1), so the S3-event Lambda (C8) enqueues. | **Decided** |

### D. Auth integration
| # | Finding | Status |
| --- | --- | --- |
| D1 | The SilverBullet client never sends a Bearer header in the browser. Space routes authenticate inside the server with the `authorization` cookie, not with the API GW authorizer (which in SES reads only `$request.header.Authorization`). | P |
| D2 | The token expires while a user stays inside a space. Head-injected `userSessionExists()` refresh, with `401` → `/a/login?redirect=` as fallback (§4). Verify that the service worker's `auth-error` broadcast also follows the redirect. | V |
| D3 | `/.accounts` (members list) would call Authress per request → cache it. | P |
| D4 | `authorization` cookie is `SameSite=Strict` and host-only (`index.js:364`). The space and the shell must be on the **same host** for the space to receive it without its own SDK login. A subdomain per account (A1) would need the SDK login flow to run on each subdomain. | P |
| D5 | Android has no browser cookie. It uses Authress OAuth + PKCE and sends `Authorization: Bearer`. The server accepts both cookie and Bearer. | P |

### E. Infra / CI / Android
| # | Finding | Status |
| --- | --- | --- |
| E1 | SES reads `alias/default` KMS, owned by another repo. It may not exist in the new account. | **V** |
| E2 | DynamoDB vector index support in the `hashicorp/aws` provider is unverified. | **V** |
| E3 | MiniStack support for Rust (`provided.al2023`) Lambdas, DynamoDB vector indexes and Bedrock is unverified → may need stubs. | **V** |
| E4 | aws-architect deploying a Rust zip to the `production` alias is unverified. | **V** |
| E5 | ADR-003 (one Lambda): the management API (accounts, spaces, invites) goes in the same Rust binary, not a separate Node Lambda. The sanitizer is the only second function, as in SES. | **D** |
| E6 | Native Android cannot run Space Lua, plugs or queries, so it is not at feature parity with the web. | **D** (confirm scope) |
| E7 | Upstream drift: fork rebased per release. Our changes are limited to new crates + one client commit. | P |
