# Knowledge Base — Plan

Multi-tenant knowledge base built from [SilverBullet](https://github.com/silverbulletmd/silverbullet) (MIT), deployed with the same infrastructure expectations as `SES-Email-Adapter` (backend) and `SES-Email-Adapter-UI` (web).

| Repo | Role | SES equivalent |
| --- | --- | --- |
| `knowledge-base-repository` | Backend service + **all** AWS infra (Tofu) | `SES-Email-Adapter` |
| `knowledge-base-ui` | Web app (Vue 3 shell + SilverBullet client), landing page | `SES-Email-Adapter-UI` |
| `knowledge-base-android` (to be created) | Native Kotlin Android app | — |

---

## 1. Decisions

| # | Topic | Decision |
| --- | --- | --- |
| 1 | Domain | `kb.rhosys.cloud`. Route53 zone already exists; looked up as a data source. |
| 2 | AWS | Separate AWS account, `eu-central-1`. Bootstrap identical to SES (see §10). |
| 3 | `service_name` | `knowledge-base` (resource names). Tofu state key stays `knowledge-base-repository/terraform.tfstate` (repo name, as in SES). |
| 4 | Auth | Authress at `login.rhosys.cloud`, **new** KB application ID. |
| 5 | Runtime | Lambda only. Node 24, one main Lambda (ADR-003 pattern) behind API Gateway. |
| 6 | Data | **DynamoDB only.** No Aurora/VPC. |
| 7 | Search | DynamoDB native vector search (GA Aug 2026), Titan Embed Text v2 (1024d) via Bedrock. |
| 8 | Tenancy | Account ID in the URL path, as in SES: `/api/accounts/{accountId}/...`. `ACCT#{accountId}` in DynamoDB PKs, `accounts/{accountId}/` in S3 prefixes. |
| 9 | URL layout | Exactly SES: `/` landing, `/a/` app, `/pr/<slug>/` previews, `/api/*`, `/content/*`, `/.well-known/*`, `wss.kb.rhosys.cloud`. |
| 10 | WebSocket | Yes — API GW WebSocket API at `wss.kb.rhosys.cloud`, mirroring SES. |
| 11 | Content sanitizer | Yes — duplicate SES ADR-011 isolated Lambda (§6). |
| 12 | CI/CD | Mirror SES pipeline, **including** MiniStack integration tests. |
| 13 | Web | Vue 3 (like SES UI). See `knowledge-base-ui/docs/PLAN.md`. |
| 14 | Android | Native Kotlin, new repo. Plan only for now (§9). |

---

## 2. SilverBullet: what we take, what we replace

Facts from the source (`silverbulletmd/silverbullet` @ `203394e`, v3.0.1):

- **Server is Rust** (axum). **Client is TypeScript** (Preact + CodeMirror 6, esbuild) with a service worker for offline/sync.
- The **client** builds the structured Object Index, runs Space Lua and plugs, and renders the editor.
- The **server** owns file access, auth, conflict reconciliation (3-way merge), full-text + semantic search, Git revisions, and an optional headless-Chrome Lua runtime.
- The client already supports a **URL prefix** (multi-space mode) and a **Bearer token** (`globalThis.silverbullet.bearerToken`, sent on every request with `X-Sync-Mode: true`).

**Approach:** keep the client, drop the Rust server, re-implement the server's HTTP contract in TypeScript on our Lambda, backed by S3 + DynamoDB, scoped per account.

### Endpoint mapping

Served at `https://kb.rhosys.cloud/api/accounts/{accountId}/<endpoint>`.

| SilverBullet endpoint | Phase | Our implementation |
| --- | --- | --- |
| `GET /.ping` | 1 | Lambda, public route. |
| `GET /.config` | 1 | Lambda; static config per account (`readOnly`, `indexPage`, `spaceFolderPath = accountId`). |
| `GET /.fs` (listing) | 1 | DynamoDB query on `ACCT#{accountId}` file-metadata items (not an S3 list). |
| `GET/HEAD /.fs/*` | 1 | S3 `GetObject`; headers `X-Last-Modified`, `X-Created`, `X-Permission`, `X-Content-Length`, `ETag: "sha256:<hash>"`; honours `X-Get-Meta`. Large files → 302 to presigned S3 GET. |
| `PUT /.fs/*` | 1 | S3 `PutObject` + metadata item in one conditional DynamoDB write. `If-Match` / `If-None-Match: *` → `412`. Large files → presigned upload (client patch). |
| `DELETE /.fs/*` | 1 | Same conditional semantics. |
| `POST /.fs/*` (reconcile), `POST /.merge` | 2 | Port `server-merge` (diff3) to TS. |
| `GET /.accounts` | 1 | Authress users with access to the account. |
| `GET /.client/manifest.json` | 1 | Lambda, per-account PWA manifest. |
| `GET /.client/*` | 1 | **Not** Lambda — client bundle is static, served from the web bucket by the UI repo. |
| `POST /.logs` | 1 | Lambda → shared CloudWatch log group. |
| `GET /.events` (SSE) | 2 | Replaced by the WebSocket API (`wss.kb.rhosys.cloud`); client patch. The client's polling backstop covers Phase 1. |
| `/.search/status`, `/.search/query`, `/.search/related` | 3 | DynamoDB vector index + Titan v2 (§5). |
| `/.revisions/*` | 4 | S3 object versioning on the spaces bucket. |
| `/.auth*`, `/.logout`, `/.dashboard/*`, OAuth/MCP | — | **Dropped.** Authress replaces auth and accounts. |
| `POST /.shell` | — | **Dropped** (remote command execution). |
| `/.runtime/*` | — | **Dropped** (headless Chrome is not Lambda-compatible). |
| `* /.proxy/*` | 4 | Only through the isolated sanitizer Lambda (SSRF risk); otherwise dropped. |

### Client patch set (owned by `knowledge-base-ui`)

Kept as a small, rebased patch set on the upstream client:

1. Space URL = `/api/accounts/{accountId}` (API) while the UI is served from `/a/...`.
2. Bearer-token refresh hook (Authress tokens expire; upstream reads the token once at boot).
3. `/.events` SSE → WebSocket subscription.
4. Large-file upload via presigned S3 POST.

---

## 3. Multi-tenancy

- **Path**: `/api/accounts/{accountId}/...`. The HTTP authorizer only authenticates the Authress token. Each route checks an Authress permission on `accounts/{accountId}` (SES `authz` pattern). Never trust an account ID that has not been permission-checked.
- **DynamoDB** (single table `knowledge-base-accounts`, `pk`/`sk`/`gsi1`, as in SES):
  - `pk = ACCT#{accountId}`, `sk = ACCOUNT` — account record
  - `pk = ACCT#{accountId}`, `sk = FILE#{path}` — file metadata (`lastModified`, `created`, `size`, `sha256`, `contentType`, `perm`)
  - `pk = ACCT#{accountId}`, `sk = CHUNK#{path}#{n}` — search chunks + `embedding` (vector index partition key = `pk`, so every search is account-scoped)
  - `pk = WSCONN#{connectionId}` / `gsi1pk = ACCT#{accountId}` — WebSocket connections
- **S3**:
  - spaces bucket (private, versioned): `accounts/{accountId}/space/{path}`
  - uploads quarantine: `accounts/{accountId}/uploads/{uploadId}`, never served
  - content bucket (CDN `/content/*`): `content/accounts/{accountId}/...` — sanitizer output only (SES layout)
- IAM can't enforce prefix-per-tenant inside one Lambda role. Isolation is enforced in code by building every key from the authorized `accountId`, with tests asserting this.

---

## 4. Backend infrastructure (`deploy/`, OpenTofu)

Mirrors SES `deploy/` file by file. The same conventions apply: `allowed_account_ids`, `default_tags { App = service_name }`, a `us_east_1` provider alias, an S3 backend with `use_lockfile`, `-an` account-regional bucket names, `prevent_destroy` / `deletion_protection` on data stores, and CI-managed Lambda code via `ignore_changes`.

| File | Contents |
| --- | --- |
| `providers.tf` | aws `~> 6.0` (+ `us_east_1` alias), random, archive; S3 backend; `data "aws_route53_zone" "main" { name = "kb.rhosys.cloud" }` |
| `variables.tf` | `aws_account_id`, `service_name = "knowledge-base"` |
| `config.tf` | `primary_region = "eu-central-1"` |
| `encryption.tf` | `alias/default` KMS lookup; Authress service-client Ed25519 KMS key + public-key output |
| `api.tf` | HTTP API (dualstack, CORS), Lambda REQUEST authorizer (Authorization header, TTL 3600), public routes `OPTIONS /{proxy+}`, `GET /`, `GET /.well-known/{path+}`, `GET /accounts/{accountId}/.ping`; `$default` → authorizer. WebSocket API + authorizer (`token` query string). Regional ACM cert `api.` + `wss.`; custom domains, `api` mapping key + root mapping; A/AAAA/HTTPS records. |
| `cdn.tf` | CloudFront (PriceClass_100, ACM us-east-1, `x-origin-verify` secret), origins: web, landing (`/v1`), content, API GW. Behaviours `/a/assets/*`, `/a/*`, `/pr/*`, `/.well-known/*`, `/api/*`, `/content/*`, default landing. SPA-rewrite function (`site_version = "main/2026"`). Web/landing buckets + OAC + policies + lifecycle (`pr/` 30-day expiry). Same cache policies as SES. |
| `compute.tf` | Shared log group `/aws/lambda/knowledge-base`; main Lambda (nodejs24.x, 1024 MB, stub zip, `production` alias, X-Ray); IAM: logs, DynamoDB, S3 (spaces / uploads / content), SQS, Bedrock `InvokeModel` (Titan v2), KMS, `execute-api:ManageConnections`, invoke sanitizer. SQS → alias event source mapping. |
| `isolated.tf` | Content-sanitizer Lambda + role with **CloudWatch Logs only** (§6). |
| `storage.tf` | DynamoDB `accounts` table (PAY_PER_REQUEST, `pk`/`sk`, `gsi1`, TTL, PITR, deletion protection, streams; replica `eu-central-2` as in SES) + vector index on the `embedding` attribute. Spaces bucket (versioned) + uploads bucket. SQS `jobs` queue (indexing, sanitizing). |
| `content_storage.tf` | Content bucket (`content/` prefix, CDN-served via OAC), lifecycle. |
| `bedrock.tf` | Titan v2 model access + invocation logging (as in SES `compute.tf`). |
| `outputs.tf` | Same names as SES where applicable: `lambda_function_name`, `content_sanitizer_function_name`, `cloudfront_distribution_id`, `site_bucket_name`, `landing_bucket_name`, `site_bucket_arn`, `api_gateway_endpoint`, `ws_api_endpoint`, `authress_service_client_public_key`. |
| `tests/*.tftest.hcl` | Mock-provider plan tests (bucket `-an` naming + length ≤ 63, SPA rewrite, sanitizer IAM is logs-only, `/api/*` routing). |
| `summarise-destructive-changes.ts` | Copied from SES. |

**Not carried over from SES:** VPC, Aurora, CodeBuild migrations, SES identities/receipt rules, Step Functions, EventBridge Scheduler, long poller, user-code executor.

**Risk:** confirm the `hashicorp/aws` provider supports DynamoDB vector indexes before writing `storage.tf`. If it doesn't, use a `terraform_data` + AWS CLI stopgap (same pattern as SES `bedrock.tf`) until it does.

### Code layout (`src/`)

Mirrors SES:

- `handler.ts`: entry
- `create-handler.ts`: dispatch for HTTP/WS authorizers, API, WS, SQS
- `composite-root.ts`
- `api/`: Hono + `@hono/zod-openapi`, `CF_ORIGIN_SECRET` check, Authress auth/authz, `wellKnownApi` with `/.well-known/api-catalog`
- `space/`: SilverBullet fs contract
- `search/`
- `isolated/`
- `logger.ts`, `errors.ts`: neverthrow, per ADR-005

Tooling as in SES: `make.ts` (esbuild + aws-architect, deploys `main` and `content-sanitizer` to the `production` alias), `@authress/eslint-config` with the `void` ban, vitest, and husky `pre-push` (`npm run check` + `tofu test`).

---

## 5. Search (Phase 3)

1. A `PUT`/`DELETE` on `/.fs/*.md` enqueues an `INDEX` job on SQS (same Lambda consumes it, ADR-003).
2. The job hands the markdown to the **sanitizer** for parsing/chunking (untrusted content, §6). For attachments (PDF, Office, images), the sanitizer extracts text.
3. The main Lambda calls Bedrock `amazon.titan-embed-text-v2:0` (1024d) on each chunk and writes `CHUNK#` items with `embedding`. The vector index is partitioned by `pk = ACCT#{accountId}`.
4. `/.search/status` advertises `natural` mode. `/.search/query` and `/.search/related` run `SearchVectors` within the caller's account partition.
5. **Open:** `words`/`phrase` modes. DynamoDB has no full-text search. Options: (a) advertise semantic only, (b) keyword filter over chunk text in Lambda, (c) leave to the client's Object Index. Decide in Phase 3.

---

## 6. Isolated content sanitizer (duplicate of SES ADR-011)

**Why:** KB content is untrusted (uploads, imported zips, pasted HTML, attachments, fetched URLs). Parsing it must not happen where S3/DynamoDB/Bedrock credentials live.

**Boundary:**

```
Main Lambda (full IAM)                       Content Sanitizer (logs-only IAM)
──────────────────────                       ─────────────────────────────────
presigned GET  (uploads/… or space file) ──► fetch bytes
presigned POST (content/accounts/{id}/…) ──► upload sanitized derivatives
                                             parse markdown/HTML, sanitize HTML,
                                             decode images, unzip imports,
                                             extract text (PDF/Office), chunk
                                  ◄───────── { text, chunks[], assets[], issues[] }
```

**What lives in `src/isolated/`:** markdown/HTML parsing, HTML sanitization (`dompurify`, `happy-dom`), image decoding/re-encoding, ZIP import (`jszip`), PDF/Office text extraction, chunking for embeddings. The `/.proxy` URL fetch (Phase 4) also runs here.

**Enforcement (same four layers as SES):**

1. `CLAUDE.md` rule — parsing only in `src/isolated/`.
2. ESLint `no-restricted-imports` banning the parsing libraries outside `src/isolated/`.
3. Unit test (acorn) failing if any non-isolated file imports a banned library.
4. IAM — sanitizer role has only `logs:CreateLogStream` / `logs:PutLogEvents`. Data reaches it only via presigned URLs and leaves only via its response payload or presigned POST.

Write as `docs/adr/001-content-sanitizer-security-boundary.md` in Phase 1.

---

## 7. CI/CD (`.github/workflows/build.yml`)

Copied from SES with KB names:

- `env`: `AWS_DEFAULT_REGION=eu-central-1`, `STATE_BUCKET=rhosys-opentofu-${{ secrets.AWS_ACCOUNT_ID }}-eu-central-1`, `STATE_KEY=${{ github.event.repository.name }}/terraform.tfstate`, `TF_VAR_aws_account_id`.
- `.github/actions/setup`: Node 24, OpenTofu 1.12.0, OIDC `GitHubActionsRole`, `npm ci`.
- **pr_validate**: merge base, `npm test`, `tofu init` + `plan`.
- **mirror_ministack** + **integration_test**: MiniStack from GHCR, full `deploy/*.tf` apply via a transformer (`tests-integration/infrastructure/`), then API round-trip tests (`.fs` PUT/GET/list/DELETE per account, cross-account denial, sanitizer invoke).
- **prod_build_and_plan**: build, `npm run check`, plan, destructive-change detection + summary, tf-summarize, artifacts.
- **prod_deploy**: `needs: [prod_build_and_plan, integration_test]`, environment `dangerous-infrastructure-deployment` or `production-auto`, apply, `npm run deploy`, deployment summary.
- No LLM classifier job.

---

## 8. Phases

| Phase | Deliverable | Done when |
| --- | --- | --- |
| **0 — Infra skeleton** | `deploy/` (§4, without search), Lambda hello-world (`/.well-known/api-catalog`, `/.ping`, authorizer), sanitizer stub, CI (§7), MiniStack provisioning, `CLAUDE.md`, ADR-001. UI repo deploys a Vue 3 placeholder to `/a/`. | `https://kb.rhosys.cloud/a/` loads; authenticated `/api/accounts/{id}/.ping` returns 200; integration tests green. |
| **1 — SilverBullet core** | fs contract (§2, Phase 1 rows), account-scoped storage (§3), client patches 1, 2 and 4, SilverBullet client served at `/a/`. | A user edits pages in their account, offline sync works, and another account can't read them (tested). |
| **2 — Collaboration** | Reconcile / `/.merge` (diff3 port), WebSocket change events (client patch 3). | Two clients editing the same page converge; changes appear live. |
| **3 — Search** | Vector index, SQS indexing pipeline via sanitizer, `/.search/*`. | Semantic search returns only own-account results. |
| **4 — Extras** | Revisions (S3 versioning), `/.proxy` via sanitizer, attachment text extraction. | — |
| **5 — Android** | §9. | Play internal track build. |

---

## 9. Android (native Kotlin) — `knowledge-base-android`

- Kotlin + Jetpack Compose, minSdk 26, Gradle KTS, version catalog.
- Auth: Authress OAuth 2.0 + PKCE via AppAuth (custom tab), same KB application ID; tokens in EncryptedSharedPreferences / Keystore.
- Data: talks to the same SilverBullet contract (`/api/accounts/{accountId}/.fs`, `/.search/*`) plus the WebSocket for change events. Local Room cache for offline reading and editing, using the same `If-Match` conflict semantics as the web client.
- Markdown editing/rendering: CommonMark-based. Space Lua and plugs are **not** supported natively — scope is read/edit/search/attachments.
- Push: FCM (SES already has an FCM deliverer to copy) — later.
- CI: GitHub Actions — lint, unit tests, `assembleRelease`, signed AAB to the Play internal track (Gradle Play Publisher).
- `/.well-known/assetlinks.json` served by the backend for App Links (`kb.rhosys.cloud/a/...` opens the app).

---

## 10. Prerequisites (same expectations as SES, in the KB AWS account)

- OIDC provider + `GitHubActionsRole` trusting `Rhosys/knowledge-base-repository` and `Rhosys/knowledge-base-ui`.
- State bucket `rhosys-opentofu-<account>-eu-central-1`.
- Artifacts bucket `rhosys-deployments-artifacts-<account>-eu-central-1`.
- Route53 zone `kb.rhosys.cloud` (exists).
- GitHub: `AWS_ACCOUNT_ID` secret, plus environments `production-auto` and `dangerous-infrastructure-deployment` (with required reviewers) on the backend repo.
- Authress: new KB application (ID needed); service client registered with the KMS public key after the first apply.
- Bedrock: Titan Embed v2 model access in `eu-central-1`.

---

## 11. Open questions / risks

1. **Authress KB application ID** — needed for Phase 0.
2. **One space per account, or many?** The plan assumes one (`/api/accounts/{accountId}/.fs`). Many would add `/spaces/{spaceId}`.
3. **Lambda payload limits** (6 MB sync) — large `.fs` transfers need presigned S3 (client patch 4).
4. **DynamoDB vector index in Tofu** — provider support unverified.
5. **Search `words`/`phrase` modes** without full-text search (§5).
6. **Upstream drift** — the client patch set must be rebased on each SilverBullet release. Pin a version (start at `3.0.1`).
7. **API GW WebSocket vs collaboration** — fine for change events. True real-time co-editing (CRDT) would need more.
8. **MiniStack coverage** — may not emulate DynamoDB vector indexes or Bedrock. The integration transformer may need to stub them, as SES does for unsupported resources.
