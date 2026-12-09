/**
 * Validates, against real Amazon S3, what docs/PLAN.md assumes about saving
 * pages straight to S3 with presigned URLs (audit C1, C2, C9; B9 size cap).
 *
 * The AWS docs do not say whether S3 honours an *unsigned* `If-Match` header
 * on a SigV4 presigned PUT. Conflict blocking (C2) stays unimplemented until
 * this script passes against a real bucket.
 *
 * Usage:
 *   npm run validate:s3-conditional-writes -- --bucket <name> [options]
 *
 * Options:
 *   --bucket <name>         Required. Existing bucket. Every object is written under
 *                           a unique run prefix and deleted at the end.
 *   --profile <name>        AWS CLI profile (else the default credential chain:
 *                           AWS_PROFILE, env vars, SSO, ~/.aws/credentials).
 *   --region <region>       Optional; the bucket's own region is detected.
 *   --prefix <prefix>       Parent prefix for the run (default: kb-s3-validation).
 *   --origin <url>          Also check the bucket's CORS for a browser on this origin
 *                           (e.g. https://kb.rhosys.cloud). Read-only.
 *   --test-bucket-policy    Also check that a bucket policy can require If-Match /
 *                           If-None-Match on presigned PUTs. WRITES A BUCKET POLICY
 *                           (denies unconditional PutObject under the run prefix only)
 *                           and deletes it afterwards. Refused if the bucket already
 *                           has a policy.
 *   --endpoint-url <url>    S3-compatible endpoint (MiniStack, etc.), to dry-run the
 *                           script. Results then say nothing about AWS S3.
 *   --keep                  Do not delete the test objects.
 *
 * Exit code: 0 = all required assumptions hold, 1 = at least one failed,
 * 2 = usage or setup error.
 *
 * Required permissions on the bucket: s3:ListBucket, s3:ListBucketVersions,
 * s3:GetObject, s3:GetObjectVersion, s3:PutObject, s3:DeleteObject,
 * s3:DeleteObjectVersion, s3:GetBucketVersioning, s3:GetEncryptionConfiguration;
 * with --test-bucket-policy also s3:GetBucketPolicy, s3:PutBucketPolicy,
 * s3:DeleteBucketPolicy.
 */
import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import {
  DeleteBucketPolicyCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetBucketEncryptionCommand,
  GetBucketPolicyCommand,
  GetBucketVersioningCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectVersionsCommand,
  PutBucketPolicyCommand,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from '@aws-sdk/client-s3';
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

const { values: args } = parseArgs({
  options: {
    bucket: { type: 'string' },
    profile: { type: 'string' },
    region: { type: 'string' },
    prefix: { type: 'string', default: 'kb-s3-validation' },
    origin: { type: 'string' },
    'test-bucket-policy': { type: 'boolean', default: false },
    'endpoint-url': { type: 'string' },
    keep: { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
  strict: true,
});

if (args.help || !args.bucket) {
  console.log(
    'Usage: npm run validate:s3-conditional-writes -- --bucket <name> [--profile <p>] [--region <r>] [--prefix <p>]\n' +
      '       [--origin <url>] [--test-bucket-policy] [--endpoint-url <url>] [--keep]\n' +
      'See the header of scripts/validate-s3-conditional-writes.ts for details.',
  );
  process.exit(args.help ? 0 : 2);
}
if (args.profile) {
  // Read by the SDK's default credential and config chain.
  process.env.AWS_PROFILE = args.profile;
}

const bucket: string = args.bucket;
const endpointUrl = args['endpoint-url'];

// ---------------------------------------------------------------------------
// Result recording
// ---------------------------------------------------------------------------

type Outcome = 'PASS' | 'FAIL' | 'SKIP' | 'INFO';

interface Result {
  id: string;
  required: boolean;
  outcome: Outcome;
  claim: string;
  observed: string;
}

const results: Result[] = [];

function record(id: string, required: boolean, outcome: Outcome, claim: string, observed: string): void {
  results.push({ id, required, outcome, claim, observed });
  console.log(`${outcome.padEnd(4)} ${id.padEnd(4)} ${claim}\n          ${observed}`);
}

/** Records PASS when `ok`, else FAIL (required) or INFO (informational). */
function check(id: string, required: boolean, ok: boolean, claim: string, observed: string): boolean {
  record(id, required, ok ? 'PASS' : required ? 'FAIL' : 'INFO', claim, observed);
  return ok;
}

class SetupError extends Error {}

// ---------------------------------------------------------------------------
// HTTP (plain fetch, the way a browser would use a presigned URL)
// ---------------------------------------------------------------------------

interface HttpResult {
  status: number;
  etag: string | undefined;
  headers: Headers;
  body: string;
}

async function http(method: string, url: string, headers: Record<string, string> = {}, body?: Uint8Array | FormData): Promise<HttpResult> {
  const res = await fetch(url, { method, headers, ...(body === undefined ? {} : { body }) });
  return { status: res.status, etag: res.headers.get('etag') ?? undefined, headers: res.headers, body: await res.text() };
}

/** "412 PreconditionFailed" style summary of a response. */
function show(r: HttpResult): string {
  const code = /<Code>([^<]+)<\/Code>/.exec(r.body)?.[1];
  const message = /<Message>([^<]+)<\/Message>/.exec(r.body)?.[1];
  return [String(r.status), code, message ? `(${message})` : undefined, r.etag ? `ETag ${r.etag}` : undefined]
    .filter(Boolean)
    .join(' ');
}

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const md5Etag = (b: Uint8Array): string => `"${createHash('md5').update(b).digest('hex')}"`;
const signedHeadersOf = (url: string): string => new URL(url).searchParams.get('X-Amz-SignedHeaders') ?? '(none)';

// ---------------------------------------------------------------------------
// S3 client
// ---------------------------------------------------------------------------

function makeClient(region: string, extra: Partial<S3ClientConfig> = {}): S3Client {
  return new S3Client({
    region,
    // Without this, current SDKs add a CRC32 of the *empty* body to presigned
    // PutObject URLs, and every upload with a real body fails.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    ...(endpointUrl ? { endpoint: endpointUrl, forcePathStyle: true } : {}),
    ...extra,
  });
}

async function resolveBucketRegion(): Promise<string> {
  const probeRegion = args.region ?? process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? 'us-east-1';
  if (endpointUrl) {
    return probeRegion;
  }
  const probe = makeClient(probeRegion, { followRegionRedirects: true });
  try {
    const head = await probe.send(new HeadBucketCommand({ Bucket: bucket }));
    const region = head.BucketRegion ?? probeRegion;
    if (args.region && args.region !== region) {
      console.log(`Note: --region ${args.region} ignored; bucket is in ${region}.`);
    }
    return region;
  } catch (e) {
    throw new SetupError(`HeadBucket ${bucket} failed: ${(e as Error).name}: ${(e as Error).message}`);
  } finally {
    probe.destroy();
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const region = await resolveBucketRegion().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(2);
});
const s3 = makeClient(region);
const runPrefix = `${args.prefix.replace(/\/+$/, '')}/${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(4).toString('hex')}`;
const key = (name: string): string => `${runPrefix}/${name}`;

async function presignPut(
  objectKey: string,
  opts: { ifMatch?: string; contentType?: string; contentLength?: number; expiresIn?: number } = {},
): Promise<string> {
  const command = new PutObjectCommand({
    Bucket: bucket,
    Key: objectKey,
    ...(opts.ifMatch === undefined ? {} : { IfMatch: opts.ifMatch }),
    ...(opts.contentType === undefined ? {} : { ContentType: opts.contentType }),
    ...(opts.contentLength === undefined ? {} : { ContentLength: opts.contentLength }),
  });
  return getSignedUrl(s3, command, {
    expiresIn: opts.expiresIn ?? 900,
    // The SDK presigner leaves Content-Type unsigned unless asked to sign it.
    ...(opts.contentType === undefined ? {} : { signableHeaders: new Set(['content-type']) }),
  });
}

async function headEtag(objectKey: string): Promise<string | undefined> {
  return (await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: objectKey }))).ETag;
}

async function readBody(objectKey: string): Promise<string> {
  const out = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: objectKey }));
  return (await out.Body?.transformToString()) ?? '';
}

async function setup(): Promise<{ versioning: string; encryption: string }> {
  console.log(`Bucket   ${bucket} (${region})${endpointUrl ? ` via ${endpointUrl}` : ''}`);
  console.log(`Prefix   ${runPrefix}/`);
  if (endpointUrl) {
    console.log('WARNING  --endpoint-url is set: results describe that endpoint, NOT Amazon S3.');
  }

  const creds = await s3.config.credentials();
  console.log(
    creds.expiration
      ? `Creds    temporary, expire ${creds.expiration.toISOString()}. Presigned URLs signed with them stop working then, whatever expiresIn says.`
      : 'Creds    long-lived (no expiration reported).',
  );

  const versioning = (await s3.send(new GetBucketVersioningCommand({ Bucket: bucket }))).Status ?? 'Never enabled';
  let encryption = 'unknown';
  try {
    const out = await s3.send(new GetBucketEncryptionCommand({ Bucket: bucket }));
    encryption = out.ServerSideEncryptionConfiguration?.Rules?.[0]?.ApplyServerSideEncryptionByDefault?.SSEAlgorithm ?? 'none';
  } catch (e) {
    encryption = `unknown (${(e as Error).name})`;
  }
  console.log(`Bucket   versioning: ${versioning}; default encryption: ${encryption}\n`);
  return { versioning, encryption };
}

async function run(): Promise<void> {
  const { versioning } = await setup();
  const page = key('page.md');
  let pageWrites = 0; // successful writes to `page`, for the versioning check

  // --- Reusable URL, no conditional headers signed --------------------------
  const url = await presignPut(page);
  console.log(`Presigned PUT for ${page}: X-Amz-SignedHeaders=${signedHeadersOf(url)}\n`);

  const v1 = enc('version 1\n');
  const r1 = await http('PUT', url, {}, v1);
  if (!check('W1', true, r1.status === 200 && !!r1.etag, 'A presigned PUT creates the object.', show(r1))) {
    throw new SetupError('Cannot write with a presigned PUT; the remaining checks need it.');
  }
  pageWrites++;
  record(
    'E1',
    false,
    'INFO',
    'ETag format (the client must treat it as opaque).',
    r1.etag === md5Etag(v1) ? 'ETag is the MD5 of the body (SSE-S3 or unencrypted).' : `ETag is not the body MD5 (${r1.etag}); e.g. SSE-KMS.`,
  );

  const v2 = enc('version 2\n');
  const r2 = await http('PUT', url, {}, v2);
  check('R1', true, r2.status === 200, 'The same presigned URL works for a second save (reuse).', show(r2));
  if (r2.status === 200) pageWrites++;
  const e2 = r2.etag ?? (await headEtag(page)) ?? '';

  // --- Unsigned If-Match ----------------------------------------------------
  const v3 = enc('version 3\n');
  const r3 = await http('PUT', url, { 'If-Match': e2 }, v3);
  check('R2a', true, r3.status === 200, 'Unsigned If-Match = current ETag is accepted on the reused URL.', show(r3));
  if (r3.status === 200) pageWrites++;

  const r4 = await http('PUT', url, { 'If-Match': e2 }, enc('stale write\n'));
  check('R2b', true, r4.status === 412, 'Unsigned If-Match = stale ETag is rejected with 412 (not ignored).', show(r4));
  if (r4.status === 200) pageWrites++;
  const afterStale = await readBody(page);
  check('R2c', true, afterStale === 'version 3\n', 'The rejected save left the object unchanged.', `body now: ${JSON.stringify(afterStale)}`);

  const e3 = (await headEtag(page)) ?? '';
  check('R5', true, !!r3.etag && r3.etag === e3, 'The ETag returned by the PUT equals HeadObject ETag (chain saves without re-reading).', `PUT ${r3.etag} / HEAD ${e3}`);

  // --- Unsigned If-None-Match -----------------------------------------------
  const r5 = await http('PUT', url, { 'If-None-Match': '*' }, enc('create-only on existing\n'));
  check('R3a', true, r5.status === 412, 'Unsigned If-None-Match: * on an existing key is rejected with 412.', show(r5));
  if (r5.status === 200) pageWrites++;

  const created = key('created.md');
  const urlCreated = await presignPut(created);
  const r6 = await http('PUT', urlCreated, { 'If-None-Match': '*' }, enc('new page\n'));
  check('R3b', true, r6.status === 200, 'Unsigned If-None-Match: * creates a new key.', show(r6));
  const r7 = await http('PUT', urlCreated, { 'If-None-Match': '*' }, enc('new page again\n'));
  check('R3c', true, r7.status === 412, 'A second create-only save on the same key is rejected with 412.', show(r7));

  // --- Concurrent conditional saves -----------------------------------------
  const current = (await headEtag(page)) ?? '';
  const n = 5;
  const racers = await Promise.all(
    Array.from({ length: n }, (_, i) => http('PUT', url, { 'If-Match': current }, enc(`concurrent ${i}\n`)).then((r) => ({ i, r }))),
  );
  const winners = racers.filter(({ r }) => r.status === 200);
  const losers = racers.filter(({ r }) => r.status === 412 || r.status === 409);
  const statuses = racers.map(({ r }) => r.status).join(', ');
  check('R4a', true, winners.length === 1 && losers.length === n - 1, `${n} concurrent saves with the same If-Match: exactly one wins, the rest get 412/409.`, `statuses: ${statuses}`);
  pageWrites += winners.length;
  if (racers.some(({ r }) => r.status === 409)) {
    record('R4i', false, 'INFO', '409 ConditionalRequestConflict seen: the client must treat 409 like 412 (re-read, merge).', 'AWS: "On a 409 failure you should fetch the object\'s ETag and retry".');
  }
  if (winners.length === 1) {
    const finalBody = await readBody(page);
    check('R4b', true, finalBody === `concurrent ${winners[0]!.i}\n`, 'The stored content is the winning save.', `body now: ${JSON.stringify(finalBody)}`);
  }

  // --- Fallback: If-Match signed into the URL --------------------------------
  const eS = (await headEtag(page)) ?? '';
  const signedUrl = await presignPut(page, { ifMatch: eS });
  const signedHdrs = signedHeadersOf(signedUrl);
  record('S0', false, 'INFO', 'Presigning with IfMatch puts if-match in the signature.', `X-Amz-SignedHeaders=${signedHdrs}`);
  const s1 = await http('PUT', signedUrl, { 'If-Match': eS }, enc('signed 1\n'));
  check('S1', false, s1.status === 200, 'Signed If-Match: first save succeeds.', show(s1));
  if (s1.status === 200) pageWrites++;
  const s2 = await http('PUT', signedUrl, { 'If-Match': eS }, enc('signed 2\n'));
  check('S2', false, s2.status === 412, 'Signed If-Match: reusing the URL after that save gets 412 (its ETag is now stale).', show(s2));
  if (s2.status === 200) pageWrites++;
  if (s1.etag) {
    const s3r = await http('PUT', signedUrl, { 'If-Match': s1.etag }, enc('signed 3\n'));
    check('S3', false, s3r.status === 403, 'Signed If-Match: sending the new ETag breaks the signature (403), so a signed URL serves one save only.', show(s3r));
    if (s3r.status === 200) pageWrites++;
  }
  const s4 = await http('PUT', signedUrl, {}, enc('signed 4\n'));
  check('S4', false, s4.status === 403, 'Signed If-Match: omitting the header is refused (403).', show(s4));
  if (s4.status === 200) pageWrites++;

  // --- Versioning -------------------------------------------------------------
  if (versioning === 'Enabled') {
    const listed = await s3.send(new ListObjectVersionsCommand({ Bucket: bucket, Prefix: page }));
    const count = (listed.Versions ?? []).filter((v) => v.Key === page).length;
    check('R6', true, count === pageWrites, 'Every accepted save is one S3 version; rejected saves create none.', `${count} versions for ${pageWrites} accepted saves`);

    // Delete marker as the current version (a page deleted by another user).
    if (r6.status === 200 && r6.etag) {
      await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: created }));
      const d1 = await http('PUT', urlCreated, { 'If-Match': r6.etag }, enc('save after remote delete\n'));
      check('D1', false, d1.status === 404, 'If-Match when the current version is a delete marker: 404 (AWS docs). The client must treat it as a conflict.', show(d1));
      const d2 = await http('PUT', urlCreated, { 'If-None-Match': '*' }, enc('recreate\n'));
      check('D2', false, d2.status === 200, 'If-None-Match: * over a delete marker succeeds (AWS docs).', show(d2));
    }
  } else {
    record('R6', true, 'SKIP', 'Every accepted save is one S3 version.', `Bucket versioning is "${versioning}". Re-run on a bucket with versioning Enabled.`);
  }

  // --- Expiry -----------------------------------------------------------------
  const expiring = await presignPut(key('expiry.md'), { expiresIn: 5 });
  await sleep(8000);
  const x1 = await http('PUT', expiring, {}, enc('after expiry\n'));
  check('R7', true, x1.status === 403, 'A presigned URL is refused after it expires.', show(x1));

  // --- Content-Type (C9) ------------------------------------------------------
  const ctKey = key('content-type.md');
  const c1 = await http('PUT', await presignPut(ctKey), { 'Content-Type': 'text/html' }, enc('<script>alert(1)</script>\n'));
  const storedType = c1.status === 200 ? (await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: ctKey }))).ContentType : undefined;
  record('C1', false, 'INFO', 'Unsigned Content-Type (the SDK default): the client chooses the stored type (C9: never serve it as-is).', `${show(c1)}; stored Content-Type: ${storedType ?? '-'}`);
  const pinned = await presignPut(ctKey, { contentType: 'text/markdown' });
  const c2 = await http('PUT', pinned, { 'Content-Type': 'text/html' }, enc('x\n'));
  check('C2', false, c2.status === 403, 'Signed Content-Type: a different Content-Type is refused (403).', `X-Amz-SignedHeaders=${signedHeadersOf(pinned)}; ${show(c2)}`);

  // --- Size cap (B9) ----------------------------------------------------------
  const sizeKey = key('size.md');
  const sized = await presignPut(sizeKey, { contentLength: 10 });
  const z1 = await http('PUT', sized, {}, enc('0123456789A'));
  check('Z1', false, z1.status === 403, 'PUT with a signed Content-Length of 10: an 11-byte body is refused (a PUT can only pin one exact size).', `X-Amz-SignedHeaders=${signedHeadersOf(sized)}; ${show(z1)}`);

  const postKey = key('post.md');
  const post = await createPresignedPost(s3, { Bucket: bucket, Key: postKey, Conditions: [['content-length-range', 0, 1024]], Expires: 300 });
  const postForm = (bytes: Uint8Array): FormData => {
    const form = new FormData();
    for (const [k, v] of Object.entries(post.fields)) form.append(k, v);
    form.append('file', new Blob([bytes]));
    return form;
  };
  const p1 = await http('POST', post.url, {}, postForm(new Uint8Array(2048)));
  check('Z2', false, p1.status === 400, 'POST policy content-length-range 0..1024: a 2048-byte upload is refused.', show(p1));
  const p2 = await http('POST', post.url, {}, postForm(enc('small\n')));
  check('Z3', false, p2.status === 204 || p2.status === 200, 'POST policy: an upload within the range succeeds.', show(p2));
  const p3 = await http('POST', post.url, { 'If-Match': '"00000000000000000000000000000000"' }, postForm(enc('post with stale If-Match\n')));
  record(
    'Z4',
    false,
    'INFO',
    'Does POST Object honour an If-Match header? (AWS lists only PutObject, CompleteMultipartUpload, CopyObject.)',
    `${show(p3)} -> ${p3.status === 412 ? 'honoured' : p3.status < 300 ? 'IGNORED: POST cannot detect conflicts' : 'refused'}`,
  );

  // --- Optional: bucket policy enforcement ------------------------------------
  if (args['test-bucket-policy']) {
    await testBucketPolicy();
  } else {
    record('P1', false, 'SKIP', 'A bucket policy can require If-Match / If-None-Match on presigned PUTs.', 'Not run; pass --test-bucket-policy.');
  }

  // --- Optional: browser CORS -------------------------------------------------
  if (args.origin) {
    await testCors(args.origin, url, page);
  } else {
    record('B1', false, 'SKIP', 'Bucket CORS lets a browser send If-Match and read ETag / 412.', 'Not run; pass --origin <url>.');
  }
}

async function testBucketPolicy(): Promise<void> {
  try {
    await s3.send(new GetBucketPolicyCommand({ Bucket: bucket }));
    record('P1', false, 'SKIP', 'A bucket policy can require If-Match / If-None-Match on presigned PUTs.', 'Bucket already has a policy; not modified. Use a bucket without one.');
    return;
  } catch (e) {
    if ((e as Error).name !== 'NoSuchBucketPolicy') throw e;
  }
  const partition = region.startsWith('cn-') ? 'aws-cn' : region.startsWith('us-gov-') ? 'aws-us-gov' : 'aws';
  const policy = {
    Version: '2012-10-17',
    Statement: [
      {
        Sid: 'KbValidationRequireConditionalPut',
        Effect: 'Deny',
        Principal: '*',
        Action: 's3:PutObject',
        Resource: `arn:${partition}:s3:::${bucket}/${runPrefix}/policy/*`,
        Condition: { Null: { 's3:if-match': 'true', 's3:if-none-match': 'true' } },
      },
    ],
  };
  console.log(`\nApplying temporary bucket policy on ${bucket} (scope: ${runPrefix}/policy/*) ...`);
  await s3.send(new PutBucketPolicyCommand({ Bucket: bucket, Policy: JSON.stringify(policy) }));
  try {
    const target = key('policy/page.md');
    const unconditional = await presignPut(target);
    // Policies propagate within seconds; retry until the deny shows or 60 s pass.
    let denied: HttpResult | undefined;
    let last: HttpResult | undefined;
    for (let i = 0; i < 12 && !denied; i++) {
      last = await http('PUT', unconditional, {}, enc('unconditional\n'));
      if (last.status === 403) denied = last;
      else await sleep(5000);
    }
    check('P1', false, !!denied, 'Bucket policy (Null s3:if-match AND s3:if-none-match) denies a presigned PUT without either header.', show(denied ?? last!));
    if (!denied) return;

    // A fresh key: the probe above may have written its key before the deny took effect.
    const fresh = await presignPut(key('policy/fresh.md'));
    const create = await http('PUT', fresh, { 'If-None-Match': '*' }, enc('created under policy\n'));
    check('P2', false, create.status === 200, 'Under that policy, an unsigned If-None-Match: * counts (allowed).', show(create));
    if (create.etag) {
      const update = await http('PUT', fresh, { 'If-Match': create.etag }, enc('updated under policy\n'));
      check('P3', false, update.status === 200, 'Under that policy, an unsigned If-Match counts (allowed).', show(update));
    }
  } finally {
    await s3.send(new DeleteBucketPolicyCommand({ Bucket: bucket }));
    console.log('Temporary bucket policy deleted.\n');
  }
}

async function testCors(origin: string, url: string, page: string): Promise<void> {
  const pre = await http('OPTIONS', url, {
    Origin: origin,
    'Access-Control-Request-Method': 'PUT',
    'Access-Control-Request-Headers': 'content-type,if-match,if-none-match',
  });
  const allowOrigin = pre.headers.get('access-control-allow-origin');
  check(
    'B1',
    false,
    pre.status === 200 && !!allowOrigin,
    `CORS preflight from ${origin} allows PUT with If-Match / If-None-Match / Content-Type.`,
    `${show(pre)}; allow-origin=${allowOrigin}; allow-headers=${pre.headers.get('access-control-allow-headers')}; allow-methods=${pre.headers.get('access-control-allow-methods')}`,
  );
  const etag = (await headEtag(page)) ?? '';
  const ok = await http('PUT', url, { Origin: origin, 'If-Match': etag }, enc('cors save\n'));
  const expose = ok.headers.get('access-control-expose-headers') ?? '';
  check('B2', false, ok.status === 200 && /(^|,\s*)etag(\s*,|$)/i.test(expose), 'A browser can read the new ETag (ETag in Access-Control-Expose-Headers).', `${show(ok)}; expose-headers=${expose || '-'}`);
  const stale = await http('PUT', url, { Origin: origin, 'If-Match': etag }, enc('cors stale\n'));
  check('B3', false, stale.status === 412 && !!stale.headers.get('access-control-allow-origin'), 'A browser can read the 412 (CORS headers present on the error).', `${show(stale)}; allow-origin=${stale.headers.get('access-control-allow-origin') ?? '-'}`);
}

async function cleanup(): Promise<void> {
  if (args.keep) {
    console.log(`\nKept test objects under ${runPrefix}/`);
    return;
  }
  try {
    for (let round = 0; round < 50; round++) {
      const page = await s3.send(new ListObjectVersionsCommand({ Bucket: bucket, Prefix: `${runPrefix}/` }));
      const objects = [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])]
        .filter((v) => v.Key?.startsWith(`${runPrefix}/`))
        .map((v) => ({ Key: v.Key!, ...(v.VersionId ? { VersionId: v.VersionId } : {}) }));
      if (objects.length === 0) break;
      await s3.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: objects, Quiet: true } }));
    }
    console.log(`\nDeleted all test objects and versions under ${runPrefix}/`);
  } catch (e) {
    console.log(`\nCleanup failed (${(e as Error).name}: ${(e as Error).message}). Delete ${runPrefix}/ manually.`);
  }
}

function summary(): number {
  const required = results.filter((r) => r.required);
  const failed = required.filter((r) => r.outcome === 'FAIL');
  const skipped = required.filter((r) => r.outcome === 'SKIP');
  console.log('\n=== Summary ===');
  for (const r of results) console.log(`${r.outcome.padEnd(4)} ${r.id.padEnd(4)} ${r.required ? '[required] ' : ''}${r.claim}`);

  const byId = new Map(results.map((r) => [r.id, r.outcome]));
  const unsignedWorks = ['R1', 'R2a', 'R2b', 'R2c', 'R3a', 'R3b', 'R3c', 'R4a'].every((id) => byId.get(id) === 'PASS');
  const signedWorks = ['S1', 'S2'].every((id) => byId.get(id) === 'PASS');
  console.log('\n=== Plan impact (C2) ===');
  if (unsignedWorks) {
    console.log('Unsigned If-Match / If-None-Match are honoured on a reused presigned PUT: implement conflict blocking with one URL per file.');
  } else if (signedWorks) {
    console.log('Unsigned conditional headers are NOT reliably honoured, but signed If-Match works: conflict blocking needs a new presigned URL per save.');
  } else {
    console.log('Neither unsigned nor signed If-Match behaved as expected: conflict blocking via S3 is not possible as assumed.');
  }
  if (endpointUrl) console.log('(--endpoint-url was set: this describes that endpoint, not Amazon S3.)');
  console.log(`\n${required.length - failed.length - skipped.length}/${required.length} required passed, ${failed.length} failed, ${skipped.length} skipped.`);
  return failed.length > 0 ? 1 : 0;
}

let exitCode = 0;
try {
  await run();
} catch (e) {
  console.error(`\nAborted: ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`);
  exitCode = 2;
} finally {
  await cleanup();
}
const verdict = summary();
process.exit(exitCode || verdict);
