# Identity and distribution

Local authoring, builds and execution work without login. The staging sign-in
below is a standalone application, not access to the Registry or a deployed
service. The remaining sections describe proposed product direction. See
[Cloud build](../../specs/cloud-build.md) for hosted operations and
[machine access](../../specs/machine-access-and-references.md) for local authority.

## Sign in as an invited organization member

Use a dedicated WorkOS Staging project with the default AuthKit issuer and
application. Keep signup closed. Register `http://localhost:8791/auth/callback`
as an allowed redirect and add a test user to a test organization. Confirm the
membership is active. Use a trusted machine and a fresh private Chrome or Edge
window: cookies on localhost are **not** isolated by port. Do not visit other
localhost apps in that window.

1. From a prepared checkout, run `bun run build` if the SDK outputs are missing.
   Then run `pwsh -NoProfile -File tooling/cloud-auth/start.ps1` with PowerShell 7.
2. Enter the client ID, organization ID, user ID and staging API key at the
   masked prompts. This explicitly invites that one user into the local `sandbox`
   tenant. Never put credentials in arguments, logs, files or browser code.
3. Open `http://localhost:8791`, choose **Sign in** and authenticate with the
   invited account. Check the organization and account after reloading. **Sign
   out** invalidates the local session before requesting provider revocation.
   If revocation fails, end the test session in WorkOS too.
4. Sign in again. Revoke that session in WorkOS and reload. Expect a signed-out
   page. For failed sign-in, check the exact redirect, default issuer, invitation
   IDs and active membership, then start again. Never resend a callback URL.
   Close the private window and stop the listener with Ctrl+C.

The [server](../../tooling/cloud-auth/server.ts) keeps one-use, browser-bound
state and PKCE verifiers in memory for five minutes. Start and logout require a
same-origin POST and action header. Host-only Secure, HttpOnly cookies carry
opaque handles, with Lax for the callback and Strict for the Loop session. The
HTTP exception is **localhost only**; this is not a deployment recipe.

The [WorkOS adapter](../../tooling/cloud-auth/workos.ts) checks the signature,
discovered issuer, expiry, user, organization and application. [AuthKit session
tokens](https://workos.com/docs/authkit/sessions) use `client_id`; any explicit
`aud` must name only that client. The issuer and subject determine the stable
Loop account. Email, profile labels and provider roles grant nothing. Loop
checks the invitation and a live provider session on every protected request.
An unavailable provider or a session missing from the first 100 results cannot
authorize a read. Sessions last at most five minutes, never beyond token expiry.
Restart clears them; there is no refresh, persistent membership store or
management API. The application does not retain access or refresh tokens.

`bun test tooling/cloud-auth` exercises signed loopback exchanges, stale and
replayed callbacks, tenant denial and revocation. These tests do not contact a
real WorkOS organization.

## Accounts and credentials

Use one official Loop issuer and separate registered host application/CLI/native/web
clients with API-specific audiences. Store connection identity as issuer+subject;
personal/work connections can coexist. Select a connection per project/operation
and pin it to jobs. Switching the visible account does not retarget running work.
Add compatible self-hosted issuers later; email equality does not link accounts.

Use a maintained OAuth/OIDC implementation. CLI uses device authorization with
denial/expiry/backoff; native clients use system-browser code+S256 PKCE; hosted
web clients prefer server-held tokens and HttpOnly sessions. Installed public
clients carry no shared secret. Better Auth's OAuth provider is a candidate;
host application's existing cookie session is not already an authorization server.

The broker owns refresh rotation and OS-backed storage. One foreground owner per
connection holds an interprocess lock; other native clients route through it or
fail rather than race refresh rotation. Use Windows Credential Manager for
long-lived native secrets. Source, snapshots, arguments and logs exclude tokens.
Same-user malicious native processes remain outside that protection claim.

Proposed access-token maximum: five minutes. Check current project membership and
connection status per operation and at commit. Cancel affected live streams/jobs
through the active registry. A disconnected host cannot observe cloud revocation
at once. OIDC login, project membership, package entitlement, GitHub installation
and native grants remain separate checks.

host application keeps its current login and browser-local data. Add Connect Loop account
before considering login migration. Link legacy identities only after proving
both sessions. Loop login does not upload or partition existing host application assets.

References: [OAuth security BCP](https://www.rfc-editor.org/rfc/rfc9700.html),
[native OAuth](https://www.rfc-editor.org/info/rfc8252),
[Better Auth OAuth provider](https://better-auth.com/docs/plugins/oauth-provider),
[device authorization](https://better-auth.com/docs/plugins/device-authorization).
Verify pinned library/plugin compatibility during implementation.

## Source, packages and hosted UI

The [workspace engine](../../specs/derived-workspace-and-meta-graph.md) tracks
which writer can advance each object or project. A fork can follow an upstream
without granting that upstream permission to overwrite local changes. In the
Git-backed adapter, drafts pin a base commit and propose the next tree. [Existing local tooling](../portable-development.md)
already prepares these requests. A managed GitHub App needs selected-repository
installation, server-held credentials, webhook signatures/deduplication and
request reconciliation. No auto-merge. CI verifies selected commit bytes before
advancing asset heads; provenance prevents import/export feedback loops.

Keep download, install, grant, instance and activation separate. Registry data
(images/themes/docs), Component/script tools, sandboxed web surfaces and trusted
native extensions each declare their own profile. Show contributions, resolved
bindings, resource restrictions and active consumers. Offer reverse inspection
of which principals/instances can access a resource. Entitlement cannot replace
runtime authority; client code secrecy cannot protect paid services.

One web shell can serve public Markdown guides and private project/build/registry
pages. Anonymous in-memory examples precede optional private save/build. Reuse
the independent editor and semantic surfaces without importing host application's shell.
Sanitize registry documentation and gate runnable examples through installation
and grants. Official pages acquire no machine authority by reputation. Hosted
HTTPS-to-loopback access needs its own browser network-policy acceptance.
