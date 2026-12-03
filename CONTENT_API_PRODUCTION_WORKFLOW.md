# Content API production workflow

The authenticated content API is:

```text
GET  /api/ai/knowledge/documents
POST /api/ai/knowledge/documents
DELETE /api/ai/knowledge/documents/:id
```

All routes require authentication. `POST` and `DELETE` additionally require
`SUPER_ADMIN`, `COMPANY_ADMIN`, `MANAGER`, or `HR`. The API never exposes
knowledge content to an unauthenticated caller.

## Deploy

1. Commit and push the backend changes to `alpha`.
2. Run the normal CI workflow and wait for all tests to pass.
3. Open **Actions → WorkPluse backend production promotion**.
4. Enter the full 40-character Alpha commit SHA in `alpha_sha`.
5. Leave destructive migrations disabled unless the migration review explicitly
   confirms a reviewed destructive statement.
6. Start the workflow. The deployment performs database backup, migrations,
   production preflight, starts PM2, and runs the content smoke test.

The smoke test checks `/api/health` and calls the content route without a token.
Expected content-route statuses are `401`, `402`, or `403`; `404`, `5xx`, and
connection failures fail the deployment.

## Verify after deployment

```powershell
curl.exe -i https://goclocked.com/api/health
node scripts/verify-content-api.js https://goclocked.com
```

For an authenticated check, use a short-lived admin token locally:

```powershell
curl.exe -i `
  -H "Authorization: Bearer <admin-token>" `
  -H "Accept: application/json" `
  https://goclocked.com/api/ai/knowledge/documents
```

The response must be a normal application JSON response, not Cloudflare 502.

## Rollback

The deployment script automatically restores the previous PM2 release when the
health or content smoke test fails. If a later manual rollback is needed, rerun
the promotion workflow with the last known-good Alpha SHA.

## If Cloudflare still returns 502

Check the origin first, not the content payload:

```text
1. Confirm the EC2/SSM node is Online.
2. Check PM2 status and logs for workpulse-production-api.
3. Check that the configured PORT is listening on 127.0.0.1.
4. Curl http://127.0.0.1:<PORT>/api/health on the origin.
5. Only after local health succeeds, check Cloudflare DNS/proxy and TLS.
```
