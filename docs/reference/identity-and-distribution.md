# Identity and distribution

Local authoring, builds and execution work without login. The invited desk can
bind one project to a private Registry. [The supervised pilot](#supervise-a-single-invited-desk)
exercised sign-in, membership, private publication and retrieval. Sign-in alone
grants no Registry access. GitHub import, [credential broker proof](#accounts-and-credentials)
and [shared workspaces](../../specs/derived-workspace-and-meta-graph.md#storage-and-selective-sync)
are separate from that pilot. See [machine access](../../specs/machine-access-and-references.md)
for local authority.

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

## Run a private HTTPS desk

Use a dedicated hostname and a certificate trusted by both browsers. The
[listener](../../tooling/cloud-auth/serve.ts) serves TLS on `127.0.0.1:8791`.
For remote access use an approved private TCP tunnel to **that port only**.
The browser must use the certificate hostname and port 8791. Never forward the
Registry, database or object store. Do not terminate TLS at a shared HTTP proxy.

1. In the same closed WorkOS staging application, register the exact HTTPS
   origin plus `/auth/callback`. Keep public registration disabled.
2. Create owner-only JSON outside the checkout with `origin` (for example
   `https://desk.example.test:8791`, no trailing slash), `certFile` (PEM chain
   path) and `keyFile` (protected PEM key path). Use absolute paths. Pass the
   file to the launcher above with `-HttpsConfig`. Without this option the
   launcher still serves HTTP on localhost. Neither forwarded headers nor a
   request URL can select an origin. The browser gets no CORS grants.
3. Sign in with an invited account. Test a canceled login and start again.
   From a second private browser, sign in independently and check the saved
   projects. Signing out in the first browser must retire that session.
   Stop the listener and tunnel to take the desk offline; restart loses all
   sessions and pending approvals. Protect and back up the desk database
   separately from the Registry export.

## Supervise a single invited desk

The [systemd profile](../../deploy/README.md#supervised-invited-desk) accepts one canonical HTTPS origin on port 443 (for example `https://desk.example.org`, no trailing slash or explicit port). The edge passes TCP to the loopback TLS listener. Do not register an HTTP callback, a wildcard, a shared hostname or an origin you cannot retain. Keep signup closed and register only the exact new `/auth/callback` URL for this deployment.

Prepare `desk.json` in the protected service credential directory, never in the checkout. Set `origin`, Staging `clientId` and `apiKey`, `organizationId`, one invited `subject` and optionally `secondSubject` from the same organization. Use user IDs, not emails. GitHub import is off by default. The operator must protect the WorkOS key separately from the Registry administrator secret.

1. On a fresh installation only, set `bootstrap` to JSON `true` and omit both `registry` and `github`. Sign in and [create the organization and project](#manage-projects-in-the-local-desk). Record both UUIDs. Stop the desk and **remove** `bootstrap`. Bootstrap refuses an existing file. Normal startup opens the existing SQLite file without creating tables, checks its schema marker and identity environment, and requires the configured project and owner in the expected tenant for each configured binding. Investigate missing state; do not bootstrap a replacement. Registry exports exclude memberships. Retain a separate verified copy of the closed desk database and reconcile bindings, roles and removals before restoring access.
2. To enable publishing, add `registry` with the [private binding fields](#publish-and-fork-privately) and writer origin `http://127.0.0.1:8788`. Use a dedicated private organization and only the three named scopes. Restart the desk. No GitHub pairing is needed for a private CLI transfer.
3. Use two independent browser profiles. Verify sign-in, role change and removal, stale requests and denial outside the bound organization. Pair the CLI for one publication, fork from the desk and fetch the original exact pin. Restart both services under an approved window. Verify old sessions and pending approvals fail, sign in again, compare saved roles, projects, pins and bytes, and sign out. Test this through the external origin, not just local readiness.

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

Use **Projects**, **Members** (owner), **Registry** (bound project) and **My
activity** to move keyboard focus, including across pages. **My activity** shows
up to 18 of your own recent outcomes, newest first. It does not expose other
members’ audit records. Refresh to check changes from another browser.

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
The App and installation IDs must match. Removal of a different repository
has no effect. Duplicate deliveries cannot reopen access. A revoked binding
stays blocked even after restart. Live imports separately check installation
access. Use signed fixtures on localhost without exposing the desk.

### Qualify an invited HTTPS desk

This path still needs live qualification. Keep GitHub as the accepted writer.
Obtain approval for the selected repository, App credentials, service change,
test deliveries and recovery window before using the supervised path.

1. After [bootstrap](#supervise-a-single-invited-desk), put the same GitHub
   configuration object under `github` in protected `desk.json`. Keep the App
   read-only. Remove `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` and
   `BUN_VERBOSE_FETCH` (including lowercase forms) from the service environment.
   Use the canonical desk origin plus `/api/github/webhook` for
   installation and repository changes. Deliver JSON with the matching secret.
   The desk caps webhook bodies at 256 KiB. Investigate failed deliveries
   before relying on the binding.
2. Use the HTTPS origin in the pairing command. Check foreign access, spent
   codes, logout and token revocation. Keep tokens, source and raw payloads
   out of logs and receipts.
3. For a [reviewed proposal](#source-packages-and-hosted-ui), use a separately
   authorized draft path. A webhook response cannot confirm acceptance.
   Independently reread the owner's decision, PR head and base, current branch
   tip, parent and complete tree. Only pair again for the exact confirmed
   commit. Keep the prior pin on rejection or uncertainty. The supervised
   importer neither submits proposals nor advances a branch.
4. With a disposable installation, remove the selected repository or suspend
   the installation. Redeliver the signed event and verify that pending and
   new imports fail. [Restore the closed desk and writer](../../deploy/README.md#rehearse-the-desk-and-writer-together)
   independently. Compare roles, removals, imported commits, trees, bytes and
   revocations against the approved inventory. Keep pairing disabled if any
   delivery since the backup is unaccounted for. A revoked binding requires
   a fresh installation after review. To disable pairing, omit `github` and
   restart under approval. Retain the database and reconcile missed events
   before re-enabling it.

## Publish and fork privately

An operator can connect **one existing desk project** to a dedicated private
project on the [managed writer](../../deploy/README.md#remote-registry).
Use an isolated organization: Registry tokens span its projects. Keep the
writer on loopback. Do not expose its management routes to browsers.

1. From the writer, issue a service token with exactly `read`, `write` and
   `withdraw`. Keep the bootstrap token separate. Use `GET /api/v1/orgs` to
   find the Registry organization ID and private project ID.
2. Start the desk with `-RegistryConfig` pointing to an owner-only JSON file
   outside the checkout. Set `tenant` to `sandbox`, `orgId` and `projectId` to
   the desk UUIDs, `registryOrgId` and `registryProjectId` to the writer IDs,
   `origin` to `http://127.0.0.1:PORT` for the writer and `token` to the service
   token. Optionally set `restoredAt` to the completion time of a verified
   independent restore of this project, in Unix milliseconds. The desk displays
   that operator report in UTC, or **Unknown** when omitted. It cannot detect
   writes since the drill. Never substitute a backup time or a health check.
   Start without HTTP, HTTPS or all-proxy environment variables or
   `BUN_VERBOSE_FETCH`. Omit the option to disable Registry access. A GitHub import approval
   cannot authorize publication.
3. In the project, choose **List releases**. Owners and editors can publish a
   Component up to 512 KiB, fork an exact release, or update a grant-free fork
   with new bytes and a new version. Check the WIT world, parent and SHA-256.
   Only an owner can confirm withdrawal. Viewers can list metadata only.
4. To publish or fetch from another directory with a matching CLI build, use
   the **desk** origin and UUIDs. For each transfer enter the printed code under
   that project, check the action and pins, then approve it. Save the JSON receipt.

```powershell
$scope = @('--origin','http://localhost:8791','--org-id',$orgId,'--project-id',$projectId)
loop cloud private publish @scope --wasm echo.wasm --name echo --version 1.0.0 --world echo
$pin = @('--release-id',$releaseId,'--digest',$digest,'--cache','./private-cache')
loop cloud private fetch @scope @pin --out fetched.wasm
loop cloud private offline @scope @pin --registry-org-id $registryOrgId --registry-project-id $registryProjectId --out offline.wasm
```

Use the release ID and digest from publication, and Registry IDs from the fetch
receipt. Protect the cache and files as private plaintext. Offline verifies the
pin and bytes without contacting Cloud or checking current access. It cannot
fetch an uncached artifact. Neither transfer installs or executes code.

The [desk adapter](../../tooling/cloud-auth/private-registry.ts) checks destination
and visibility. [CLI approvals](../../tooling/cloud-auth/registry-session.ts) last
at most five minutes, cover one attempt and expire with the browser session or a
membership change. The desk records pseudonymous outcomes locally; the Registry
commits its service-token receipt with the release. They are not one transaction.
A timeout or logout cannot undo a dispatched write. Refresh and compare pins
before retrying. See [conflicts and withdrawal](../../crates/loop-cloud/README.md#conflict-and-withdrawal-rules)
for retained history, service upgrades and rollback.

### Resume a private upload

If a browser upload stops, refresh releases first. Compare the name, version,
digest and parent pin. A lost reply can hide a successful publish. If the
version is absent, sign in with the same account, select the same file and
enter the same release details. The browser checks the saved prefix digest,
discards a mismatch and sends the remaining bytes in chunks of up to 64 KiB.
The 512 KiB file limit still applies. CLI pairing remains single use.

The desk checks membership and project version on each request. Before commit
it checks the full digest and lists existing versions. A matching name and
version returns a conflict even if the bytes match. The writer enforces
create-only publication across races. **Activity** records staging and publish
outcomes. Neither a prefix nor a successful transfer grants execution.

Protect the desk database and its backups as private artifact storage.
[SQLite staging](../../tooling/cloud-auth/upload-store.ts) retains at most three
partial files per account and 32 per desk. Success, a version conflict or a
definitive validation rejection from the writer clears the completed file.
Other uploads expire 24 hours after the first chunk and the next upload check
removes expired rows. A changed project version, binding or restore timestamp
starts a separate transfer. Staging stays out of Registry exports. To roll back,
stop the desk, restore the previous desk and browser assets together and, if
discarding unfinished transfers, run `DROP TABLE IF EXISTS registry_uploads`
on the closed desk database. The desk creates this table on first use.

### Keep a signed release lock

After reviewing an exact private fetch, a trusted Node publisher can call
[`signPrivateRelease`](../../tooling/cloud-auth/release-lock.ts) with the fetch
response, its Ed25519 signing key, tenant, publisher, contract pin and build
receipt digest. Keep the returned compact JWS alongside the Registry export.
Distribute the public key, manifest digest and expected contract and WIT pins
independently. Never include the signing key in the export or desk.

After import, call `resolvePrivateRelease` with the lock, host policy and an
authorized fetch callback. It selects the release ID and digest from the pinned
payload. The [admission check](#verify-a-distributed-component-before-execution)
compares the fetched bytes, Registry organization and project IDs, release
metadata, parent, imports and WIT surface with the signed manifest and checks
current host status. It returns verified metadata and the provenance digest.
A changed destination or a same-byte sibling requires a separate review.
Use `verifyPrivateRelease` for an already retrieved record. The
[isolated example](../../tooling/cloud-auth/release-lock.proof.ts) uses a
temporary key. Signing is an explicit publisher step outside the desk and CLI.

### Review a failed fork

If the Registry returns 503 during a fork, refresh releases and compare the
parent pin first: the writer may have committed before the reply was lost.
Choose **Review** under **Recent failed private forks**. You can open that
address in a second browser and sign in with the same invited account. The
fragment selects the review; it cannot supply release fields or submit a write.

**Retry fork** consumes the saved attempt before dispatch. The desk rechecks
the project, organization version, session and role. The writer only creates
new versions. A conflict or a spent link cannot overwrite a release. Refresh
and check the result instead of assuming that a conflict means success.

The desk keeps up to three recovery records per account in SQLite, separate
from audit. Each includes the destination label and full parent pin, not the
artifact. Only attempts from the past 24 hours under the current binding are
eligible. A new 503 gets a new review. Other operations have no automatic replay.

## Verify a distributed Component before execution

Run `bun test tooling/component-admission.test.ts` for the isolated Node proof.
The [admission adapter](../../tooling/component-admission.ts) accepts a Registry
catalog response and selected blob, or a saved JSON record containing the raw
row, compact JWS and base64 bytes. Both use the workbench catalog parser and the
same verifier. The live desk, CLI transfer commands and site retain their existing
behavior. No publisher keys ship with Loop.

The trusted host selects one tenant, publisher Ed25519 public key, release ID
and immutable SHA-256 manifest pin. It supplies the exact contract release,
world, profile and expected WIT surface independently. The publisher signs a
`loop-component-v1` payload covering the tenant, publisher, entire Registry row
(including the blob digest and requested capabilities), contract pin, WIT digest,
import names and build provenance digest. The host pins the exact payload bytes.
`jose` 6.3.1 verifies the signature. `jco` 1.15.2 extracts WIT and generates
bindings to compare imports without instantiating the guest. The digest links a
build receipt. Verifying the build itself is outside this check.

Use a trusted clock and a host status record scoped to that tenant and release,
kept separately from the artifact cache. Both paths refuse known withdrawals,
future observations and observations **24 hours old or older**. A disconnected
host can miss a new withdrawal until the next refresh or expiry. Missing status
fails closed. Never refresh status from a cache hit.

Unsigned local drafts have a separate inspection label. Verified inspection
grants no imports. The host checks its separate grant and release status again
before handing a fresh byte copy to an executor. The host still controls
instantiation, calls, activation and revocation of running instances. Publisher
verification conveys no service-owner endorsement.

## Accounts and credentials

**Local proof.** Run `bun test tooling/cloud-auth/connection.test.ts` from the
checkout. The [host broker](../../tooling/cloud-auth/connection.ts) gives an
adapter one function. It checks whether GitHub returns the pinned commit for
one repository. The adapter supplies no arguments and receives only a boolean.
Denial, a failed request and a mismatched commit all return false.

The host owns one attempt per session. Keep its state and callback private.
The trusted verifier must check the provider exchange and the installation’s
selected-repository read grant. The host separately checks live project
membership and approval for the frozen scope at grant, dispatch and result
delivery. Disconnect on session replacement or revocation. This clears the
credential, aborts pending requests and rejects late replies. It cannot recall
a request already sent. The attempt expires within five minutes.

The [tests](../../tooling/cloud-auth/connection.test.ts) use two disposable
accounts, a simulated exchange and a trusted transport mapped to loopback.
They inspect fixture logs, traces, stored results and exports. Only the final
hop receives the bearer. This proof covers a read, with no remote write or
durable secret storage. It provides no process isolation, live OAuth or GitHub
integration, or changes to the invited desk.

**Proposed connection model.** Give a GitHub integration an operation such as
“open a draft against this base in the selected repository”, not a token. Pin the
account, installation, repository, allowed operations and expiry. A trusted
broker checks them, attaches the credential at the last responsible hop and
returns only permitted fields. For HTTP adapters restrict origin, method, path,
headers, body, redirect and response handling. Refuse a new recipient. Keep
secrets out of errors, traces, callbacks and exports. Test a malicious adapter
against a disposable endpoint. Disconnect must stop new work and fence pending
commits. A trusted in-process plugin already shares host privilege; use a
separate broker boundary when the host itself is outside the trust perimeter.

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
Git-backed adapter, drafts pin a base commit and propose the next tree. [Local tooling](../portable-development.md)
prepares checked requests. Only the repository owner decides whether to merge.

Run `bun test tooling/cloud-auth/proposal.test.ts` after building
`@loop-kit/workspace` to exercise the [disposable adapter](../../tooling/cloud-auth/proposal.ts).
It uses local Git objects and a simulated GitHub App installation. The host
selects the project, repository, base and path mapping. A retry looks up the
same request even if the owner merged before the draft reply arrived.
A signed delivery prompts a fresh read of the pull request. Acceptance requires
the current upstream tip, the pinned parent and the exact proposed tree,
including unchanged files. Rejection leaves the base selected.

The [local mirror](../../tooling/cloud-auth/proposal-local.ts) imports the receipt
with a digest approved separately by the host. It checks the project, local
base, source bytes and request before advancing. It retains the mapping and
delivery for provenance and has no submission capability. The proof covers
linear text revisions and in-memory decisions. It uses no live credentials,
managed writer, durable webhook log or CI service.

Hosted proposal reconciliation still needs a separately authorized adapter
and durable tracking of pull request deliveries. CI must verify selected commit
bytes before advancing asset heads. Never auto-merge or re-export an import
back to its origin.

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
