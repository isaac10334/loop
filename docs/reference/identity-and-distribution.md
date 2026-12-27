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
2. Enter the client ID, organization ID, one or two distinct user IDs from that
   organization and the staging API key at the masked prompts. This allows those
   users to sign in to the local `sandbox` tenant. Never put credentials in
   arguments, logs, files or browser code.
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
Restart clears them. The application does not retain access or refresh tokens.

## Manage projects in the local desk

Sign in with the two allowed accounts in separate browser profiles. Two private
windows of the same browser can share cookies. A Loop organization belongs to
this sandbox; creating one does not change anything in WorkOS.

1. Choose **Create organization**, then **Create project**. Names are 1–64
   characters. Organization names are unique per creator and project names per
   organization. Compare organization IDs when names match.
2. Copy **Your principal** from the second profile. As owner, enter that exact
   value under **Members** and choose **Invite viewer**. Access starts immediately;
   no email is sent. Choose **Refresh** in the second profile to see projects.
3. Choose **Make editor** as owner. Refresh the second profile and create a
   project there. Only the owner can see the roster or change access. The owner
   cannot be removed or demoted.
4. Refresh the owner profile, then choose **Remove** and **Confirm removal**.
   The next request by the former member cannot read or change this organization.
   Removal does not sign them out or affect other organizations. A tab can still
   display previously loaded data until refresh. A denied or conflicting write
   refreshes the view without replaying the change. If a save is unconfirmed,
   reload and check the result before retrying.

The [desk store](../../tooling/cloud-auth/desk.ts) uses local SQLite under
`~/.loop/staging`, separated by application, issuer and provider organization.
Protect that directory: names and Loop principal IDs are local plaintext. Restart
with the same settings and sign in again to recover projects and roles. Omitting
an account blocks sign-in but does not erase its memberships. Remove membership
in the desk to revoke it persistently.

Writes require the current session context and same-origin action header. The
[server](../../tooling/cloud-auth/server.ts) checks live sign-in, then checks
membership and organization version in the write transaction. Its `audit` table
records time, pseudonymous actor and member references, action, outcome (200,
403 or 409), successful organization ID and requested role changes. It excludes
names, provider IDs, cookies and request bodies. Invalid requests rejected before
the transaction are not logged. If the receipt fails, the change rolls back.
This is a single-host rehearsal, not managed persistence or a tamper-proof log.

`bun test tooling/cloud-auth` exercises signed loopback exchanges, stale and
replayed callbacks, direct write denial, revocation, restart and audit rollback.
These tests do not contact a real WorkOS organization.

## Pair a CLI for one GitHub import (local staging)

Use a private GitHub App with read-only Contents and Metadata. Install it on
**only the test repository**. The operator binds one existing desk project to
that repository; a CLI argument cannot create a binding. Sign in first to find
organization and project IDs in the owner's desk.

Restart `tooling/cloud-auth/start.ps1` with `-GitHubConfig` pointing to an
owner-only JSON file outside the checkout. Supply `appId` (decimal string),
`privateKey` (PEM string), `webhookSecret` (at least 32 random characters),
and `binding` with `tenant` (`sandbox`), `orgId`, `projectId`, `repo`
(`owner/name`), and numeric `installationId` and `repositoryId`. Keep that
file and the staging database private. Omit the option to disable pairing.

From any directory, substitute the exact repository and full lowercase commit:

```sh
loop cloud pair --origin http://localhost:8791 --repo owner/name --revision <40-hex-commit>
```

Open the printed origin, sign in as an owner or editor, and enter the code
under the intended organization and project. Use only a code from your own
terminal. Review the repository and commit before approving. Cancel before
approval or sign out to revoke. A failed attempt needs a new code. Only the
fixed local desk uses HTTP; other origins require HTTPS.

The [pairing server](../../tooling/cloud-auth/pairing.ts) issues one in-memory
import grant for at most five minutes, bounded by browser sign-in. Restart,
logout, revoked membership or an organization version change invalidates it.
The CLI requests revocation after use. The [App adapter](../../tooling/cloud-auth/github.ts)
requests a repository-specific read token, verifies the commit, tree and Git
blob IDs, then revokes that token before returning. It accepts at most 512 tree
entries and 128 plain non-executable files (256 KiB each, 2 MiB total).
Immutable `github_imports` rows contain private base64 bytes in plaintext SQLite.
The desk records a successful import in `audit`; it never checks out or runs
those files. GitHub remains the writer.

`POST /api/github/webhook` checks the raw-body SHA-256 HMAC and records
installation deletion, suspension and repository removal in `github_events`.
Duplicate deliveries cannot reopen access. A revoked binding stays blocked;
use a fresh installation after operator review. Localhost cannot receive
GitHub deliveries directly. Test signed fixtures locally; do not expose the
desk or management router. Live imports separately check installation access.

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
