# Yazhini Exotel alpha setup

This document describes the current backend contract and the dashboard work still required. It does not enable calls or send OTPs.

## Safety switches and server secrets

Keep these settings false in the alpha secret store until end-to-end checks pass:

```env
YAZHINI_LIVE_CALLS_ENABLED=false
YAZHINI_EXOTEL_CALL_CONTEXT_BRIDGE_VERIFIED=false
YAZHINI_OTP_DELIVERY_ENABLED=false
YAZHINI_OTP_INPUT_MODE=clocked-app
```

The local ignored backend `.env` now has generated values for `YAZHINI_EXOTEL_SESSION_WEBHOOK_TOKEN`, `YAZHINI_TOOL_SHARED_SECRET`, `YAZHINI_EXOTEL_CALLBACK_TOKEN`, and `YAZHINI_OTP_HASH_SECRET`. They must be copied to the alpha secret store through its secret-management UI, not into a deployment file, dashboard tool body, transcript, or log. Existing Exotel API key/token values were preserved.

Set the account-specific values only in the alpha secret store after the owner confirms them:

```env
EXOTEL_ACCOUNT_SID=<account SID>
EXOTEL_CALLER_ID=<approved ExoPhone>
YAZHINI_EXOTEL_MODE=voice-agent-flow
YAZHINI_EXOTEL_FLOW_URL=<App Bazaar Voice Agent flow URL>
YAZHINI_EXOTEL_STATUS_CALLBACK_URL=<public HTTPS backend URL>/api/ai/yazhini/provider-webhook
EXOTEL_SMS_SENDER_ID=<DLT-approved sender ID>
EXOTEL_DLT_ENTITY_ID=<registered DLT entity ID>
EXOTEL_DLT_TEMPLATE_ID=<approved transactional OTP template ID>
```

Exotel's SMS API requires an approved sender ID and, for India, a DLT entity ID; the template must be registered and match the body. A successful API response means accepted, not delivered. No SMS request was made during implementation. See [Exotel Send SMS](https://developer.exotel.com/docs/sms-api/api-reference/send-sms) and [Transactional SMS](https://developer.exotel.com/docs/sms-support/transactional-sms). Sending a real OTP may incur SMS charges and needs separate approval.

## Session Start webhook

Configure the existing agent's Session Start webhook:

- Method: `POST`
- URL: `https://<alpha-backend-host>/api/ai/yazhini/session-start`
- Header: `Authorization: Bearer <YAZHINI_EXOTEL_SESSION_WEBHOOK_TOKEN>`
- Exotel payload: use the actual `external_id` call SID supplied by Exotel.
- Response: `session_constants.clocked_call_id` is the opaque Clocked `YazhiniCall.id` mapped from that active Exotel SID. `session_constants.clocked_tool_token` is a short-lived HMAC token bound to that call ID.

Unknown, completed, or uncorrelated calls receive an end-call response. Never accept a call ID from spoken input.

### Flow live-call SID binding requirement

Connect-to-Flow does not forward the outbound request's `CustomField` to the Voicebot Session Start `custom_parameters`; Exotel documents that `CustomField` is available through a Passthru applet after answer. To bind an answered call before Session Start, the active flow must place a Passthru applet before the Voicebot applet and configure a POST to:

```text
https://<alpha-backend-host>/api/ai/yazhini/provider-passthru?token=<YAZHINI_EXOTEL_CALLBACK_TOKEN>
```

The applet must send its standard form-encoded fields, including `CallSid` and `CustomField`, and continue on the handler's empty HTTP 200 response. The outbound request's `CustomField` is `yazhini:<YazhiniCall.id>`. Do not use `StatusCallback` for live-start correlation because Flow mode's default callback is terminal-only. Keep `YAZHINI_EXOTEL_CALL_CONTEXT_BRIDGE_VERIFIED=false` until this exact pre-Voicebot Passthru path, Session Start mapping, and fail-closed behavior are verified with synthetic fixtures in the provider's draft flow.

## Isolated Session Start diagnostic

The alpha-only diagnostic route returns static fixtures and does not read or update `YazhiniCall`. It is served only when `BACKEND_PUBLIC_URL=https://api-alpha.goclocked.com` and uses the existing `YAZHINI_EXOTEL_SESSION_WEBHOOK_TOKEN` bearer authentication. The exact hostname check keeps this route unavailable on production hosts.

- Greeting fixture: `POST https://api-alpha.goclocked.com/api/ai/yazhini/session-start-diagnostic?shape=greeting_message`
- Comparison fixture: `POST https://api-alpha.goclocked.com/api/ai/yazhini/session-start-diagnostic?shape=call_action`
- Method at JSON root: `POST https://api-alpha.goclocked.com/api/ai/yazhini/session-start-diagnostic?shape=method_top_level`
- Method inside `response.data`: `POST https://api-alpha.goclocked.com/api/ai/yazhini/session-start-diagnostic?shape=method_in_data`
- Method and generated root request ID: `POST https://api-alpha.goclocked.com/api/ai/yazhini/session-start-diagnostic?shape=method_request_id`
- Nested response HTTP code: `POST https://api-alpha.goclocked.com/api/ai/yazhini/session-start-diagnostic?shape=nested_http_code`
- Header: `Authorization: Bearer <YAZHINI_EXOTEL_SESSION_WEBHOOK_TOKEN>`
- Body: any JSON object, for example `{}`

All fixtures use the root `http_code` / `response.data` envelope. The experimental shapes add `method: "POST"` at the JSON root or inside `response.data`. The `method_request_id` shape puts both `method: "POST"` and a newly generated UUID `request_id` at the JSON root. The `nested_http_code` shape also includes numeric `response.http_code: 200` and preserves the root fields and greeting fixture. Compare their Exotel Test URL validation results with the same configured POST request and bearer authentication. The diagnostic does not use or alter the production call mapping. The production Session Start URL remains `/api/ai/yazhini/session-start`.

The actual Session Start route returns the validated root `http_code`, `method`, and UUID `request_id`, with `response.http_code` and the mapped Session Start data under `response.data`. It retains fail-closed `call_action` responses for unknown or uncorrelated call IDs and preserves HTTP 401/500 statuses.

## Session End reporting webhook

Configure Session End on the alpha agent:

- Method: `POST`
- URL: `https://api-alpha.goclocked.com/api/ai/yazhini/session-end`
- Authentication: Exotel Bearer authentication using the dedicated alpha secret `YAZHINI_EXOTEL_SESSION_END_WEBHOOK_TOKEN`.
- Keep the Session Start webhook and all employee verification/tool credentials unchanged.

The handler accepts Exotel `session_end` payloads only when `external_id` (or `metadata.call_sid`) and `session_id` both match the same existing `YazhiniCall`; a supplied `conversation_id` must also match. Missing, mismatched, ambiguous, or cross-record identities are rejected. Session Start stores Exotel's `session_id` for this correlation. Retries are idempotent, and callbacks older than the last accepted `end_time` are ignored. Equal-time conflicting callbacks are rejected.

Only these `structured_outputs` values are persisted when present: `hr_query_category`, `resolution_status`, `verification_status`, `hr_escalation`, `conversation_language`, and `call_summary`. Values are type/length checked, limited to the allowlist, and summaries have markup, control characters, credential-like values, email addresses, and phone-like numbers redacted. Raw callback bodies and transcripts are not persisted. `verification_status` is reporting only and does not affect Clocked identity verification or tool authorization. Exotel documents that transcripts are not included in Session End callbacks.

The event response uses the established Exotel envelope: root `http_code`, `method: "POST"`, UUID `request_id`, and `response.http_code` with `response.data`. HTTP errors retain the matching numeric codes and the same envelope. HR, Company Admin, and Super Admin users can view the report fields in the existing organization-scoped `GET /api/ai/yazhini/calls` history API; no new unauthenticated history route was added.

Generate and store the token only in the alpha secret store. Example commands for AWS Systems Manager Parameter Store (replace the parameter name with the existing alpha secret path used by this deployment; the value is never printed):

```bash
set +x
YAZHINI_EXOTEL_SESSION_END_WEBHOOK_TOKEN="$(openssl rand -hex 32)"
aws ssm put-parameter --name '/clocked/alpha/YAZHINI_EXOTEL_SESSION_END_WEBHOOK_TOKEN' --type SecureString --overwrite --value "$YAZHINI_EXOTEL_SESSION_END_WEBHOOK_TOKEN"
unset YAZHINI_EXOTEL_SESSION_END_WEBHOOK_TOKEN
```

If alpha injects secrets from a different SSM path or secret manager, use that existing mechanism and do not put the value in a repository, deployment command argument visible in shell history, or Exotel request body. Configure Exotel's Session End webhook Bearer credential from the same protected secret value. Confirm the alpha deployment has applied migrations `20261230130000_yazhini_session_end_reports` and `20270101150000_yazhini_dispatch_idempotency` before enabling the webhook or dispatch API. Keep `YAZHINI_LIVE_CALLS_ENABLED=false`, `YAZHINI_EXOTEL_CALL_CONTEXT_BRIDGE_VERIFIED=false`, and `YAZHINI_OTP_DELIVERY_ENABLED=false` during synthetic callback validation.

Validation steps: confirm the alpha URL setting above; test each fixture in the Draft agent and record Exotel's validation text; then restore the production Session Start URL. Do not roll out the agent or place a live call for this schema check.

## Exotel HTTP tools

The HTTP tool configuration screen may expose header names and types without a usable header value field. The backend therefore supports a per-call tool credential returned by the authenticated Session Start webhook. For every tool, include `toolToken` in the JSON body as Dynamic Variable `session_constants.clocked_tool_token`, and `callId` as Dynamic Variable `session_constants.clocked_call_id`. Never map either field from an LLM Prompt. The credential is signed by the server-only `YAZHINI_TOOL_SHARED_SECRET`, expires after one hour, and is bound to that exact call. The existing `x-yazhini-tool-secret` header remains accepted for older configured agents, but is not required for this per-call flow.

| Tool | Method and path | Request body | Notes |
| --- | --- | --- | --- |
| Identity status | `POST /api/ai/yazhini/tool-identity-status` | `{"callId":"<session_constants.clocked_call_id>","toolToken":"<session_constants.clocked_tool_token>"}` | Returns whether to continue or ask the employee to open Clocked. It returns no HR data. |
| Attendance | `POST /api/ai/yazhini/tool-data` | `{"callId":"<session_constants.clocked_call_id>","toolToken":"<session_constants.clocked_tool_token>","action":"attendance"}` | Employee's own recent attendance; location fields are omitted. |
| Leave balance | Same | `{"callId":"<session_constants.clocked_call_id>","toolToken":"<session_constants.clocked_tool_token>","action":"leave_balance"}` | Calls the existing leave service. |
| Leave status | Same | `{"callId":"<session_constants.clocked_call_id>","toolToken":"<session_constants.clocked_tool_token>","action":"leave_status"}` | Calls the existing leave service. |
| Permission | Same | `{"callId":"<session_constants.clocked_call_id>","toolToken":"<session_constants.clocked_tool_token>","action":"permission"}` | Read-only employee permission history and allowance. |
| Overtime | Same | `{"callId":"<session_constants.clocked_call_id>","toolToken":"<session_constants.clocked_tool_token>","action":"overtime"}` | Read-only employee overtime history. |
| Payroll | Same | `{"callId":"<session_constants.clocked_call_id>","toolToken":"<session_constants.clocked_tool_token>","action":"payroll"}` | Employee's disbursed payslip summary only. |
| Shift details | Same | `{"callId":"<session_constants.clocked_call_id>","toolToken":"<session_constants.clocked_tool_token>","action":"shift_details"}` | Uses the employee's assigned shift. |
| HR ticket | `POST /api/ai/yazhini/tool-ticket` | `{"callId":"<session_constants.clocked_call_id>","toolToken":"<session_constants.clocked_tool_token>","subject":"<LLM Prompt>","description":"<LLM Prompt>"}` | Creates a ticket via the existing support service. Returns only reference, subject, and status. |
| HR escalation | `POST /api/ai/yazhini/tool-escalation` | `{"callId":"<session_constants.clocked_call_id>","toolToken":"<session_constants.clocked_tool_token>","subject":"<optional LLM Prompt>","description":"<LLM Prompt>"}` | Creates an urgent HR ticket via the existing support service. |
| Outcome capture | `POST /api/ai/yazhini/tool-outcome` | `{"callId":"<session_constants.clocked_call_id>","toolToken":"<session_constants.clocked_tool_token>","outcomeCode":"<LLM Prompt>","employeeResponse":"<LLM Prompt>"}` | Active verified call only; do not ask for or store OTPs here. |

Use `Content-Type: application/json`. Add the same `toolToken` Dynamic Variable to the leave balance, leave status, permission, overtime, payroll, shift details, and any context tool body. All data, ticket, escalation, and outcome tools reject calls without an unexpired employee verification for that exact active call. Exotel tool parameter mapping supports Dynamic Variables, and Session Start values are available as session constants in Exotel's documented workflow.

## Employee verification in the Clocked app

The employee enters the OTP only in an authenticated Clocked app session. The voice assistant must never ask the employee to say or type an OTP in the conversation.

- `GET /api/ai/yazhini/identity/pending` — authenticated Clocked employee session; lists only that employee's active Yazhini calls.
- `POST /api/ai/yazhini/identity/<callId>/otp` — authenticated employee session; empty JSON body; sends to that employee's registered mobile after rate checks.
- `POST /api/ai/yazhini/identity/<callId>/verify` — authenticated employee session; JSON body `{"otp":"<six digits>"}`.

OTP delivery stays disabled until the Exotel account SID, approved sender ID, DLT entity/template, account cost approval, and backend secret values are installed. The code is stored only as a per-call HMAC, expires after five minutes, allows at most five guesses and three sends per call, enforces cooldown and employee rate limits, and is consumed on success. A successful verification authorizes the exact call for fifteen minutes. OTP input and request bodies must not be added to transcript or request-body logging.

The authenticated Clocked web app has a `/yazhini` employee verification screen, and the native app has a dedicated **Verify** tab. Both list only the signed-in employee's active calls, request delivery to the registered mobile, submit codes to the authenticated verify endpoint, clear the code after success or failure, and warn employees never to say it in the call. UI visibility does not enable live calling or OTP delivery; the backend still enforces both server flags.

The HR call-history detail and CSV expose the six structured Session End report fields: HR query category, resolution status, reported verification status, HR escalation, conversation language, and call summary. The reported verification status is explicitly reporting data and never grants Clocked authorization.

### Synthetic Alpha verification and tool integration

Run the controlled test manually on the Alpha host after deployment. It creates a synthetic tenant, employee and two call sessions; verifies one session through the real OTP state machine using an in-memory sender stub; tests all 11 HRMS tools against verified and unverified sessions; and removes only its synthetic records. The test does not send an SMS, call Exotel, or enable the OTP setting. The CI deployment workflow deliberately does not run this database-writing test until the first manual run and cleanup have been confirmed.

```bash
cd /var/www/backend_api_attendance_
node scripts/test-yazhini-tools-alpha.js --expected-node-env=development --show-db-fingerprint
# Independently confirm the displayed Alpha database host/name, then pass both exactly:
node scripts/test-yazhini-tools-alpha.js --expected-node-env=development --expected-db-host=<confirmed-alpha-db-host> --expected-db-name=<confirmed-alpha-db-name>
```

The read-only fingerprint command displays only the database hostname and database name. The writing run requires those exact values as explicit confirmations and also checks the Alpha EC2 host, project directory, protected `.env` permissions, API host, environment mode, and disabled live-call, context-bridge and OTP-delivery flags. It authenticates tool requests against the running Alpha process without printing the shared secret.

## Manual dashboard and deployment steps

1. Confirm the exact existing `Yazhini / Clocked HRMS AI` agent and leave it in Draft during setup. Review the Tamil/English prompt, greeting, natural female voice, privacy language, and failure/escalation responses.
2. Configure Session Start and the HTTP tools above in the existing workflow. Test tool calls against synthetic data only.
3. Confirm the alpha backend URL, TLS, reverse-proxy reachability, `YazhiniCall` migration state, and Exotel callback allowlist. The proxy must preserve the `/api` path for webhook/tool endpoints.
4. Assign the verified existing App Bazaar flow to the approved ExoPhone. Do not change the ExoPhone's active flow or production traffic during alpha preparation.
5. Add the generated server secrets to alpha secrets storage and supply account SID, ExoPhone ID, flow URL, SMS sender/DLT values there. Rotate any Exotel API credentials that were previously exposed.
6. Obtain approval for any real SMS charge and the one synthetic alpha call before testing delivery or telephony.
7. Keep live calls, bridge verification, and OTP delivery disabled until tenant isolation, OTP expiry/replay/rate tests, Exotel session mapping, tool failures, and a synthetic end-to-end call all pass.
8. Roll out the agent draft and enable alpha dispatch only after the owner approves the resulting reviewable configuration. Production rollout and traffic remain a separate approval.
