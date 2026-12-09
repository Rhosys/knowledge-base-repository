# knowledge-base-repository
Backend service and AWS infrastructure for the multi-tenant knowledge base (SilverBullet on Lambda).

See [docs/PLAN.md](docs/PLAN.md).

## Scripts

| Command | Purpose |
| --- | --- |
| `npm run validate:s3-conditional-writes -- <bucket>` | Checks, against real S3 with your AWS CLI credentials (the bucket name is the only input), how presigned PUT, `If-Match` / `If-None-Match`, versioning, expiry and size caps actually behave (plan audit C2). Writes only under a unique prefix and deletes it afterwards. Exit codes are in the script header. |
