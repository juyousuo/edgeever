# Team Hub: isolated creation and claim pilot

Specification: [#15](https://github.com/juyousuo/edgeever/issues/15). This version
provides only the isolated service and Muse host client for
[#16](https://github.com/juyousuo/edgeever/issues/16). Coding Agent handoff and
GitHub writeback belong to #17; the cross-machine two-person acceptance belongs
to #18. Synthetic local tests do not verify Marshall's or Julian's Messenger
identity and do not establish a production rollout.

## Installation target: each person's Muse Space

On 2026-12-15 Ben confirmed that Marshall and Julian install their own hub
version in their own **Muse Space**; Ben supplies the EdgeEver MCP connection.
Each cross-machine test issue records its Space version and link and reports
to #18. Engineering checkouts and Bun commands below are development checks,
not the user installation target. Muse Code CLI is not Muse Space.

Each Space is a personal interface; shared team tasks retain the same EdgeEver
ID and authoritative state. Use separate member bindings, never Ben's identity
or copied personal hub/approval data. After Ben supplies MCP, inspect the
authenticated member, actual tools and data scope. Existing note MCP does not
expose these team APIs, and this host client is not a Muse Space install package.
Each end must verify whether its Space's trusted host/connector can implement
the contract. Space installation and MCP adaptation remain unverified; a shared
note token or browser-embedded private key cannot substitute for that work.

## Boundaries and recovery

- Tasks use `team_hub_*`, separate from notes, Companion and native approvals.
- `/api/team-hub/v1` accepts only enrolled Muse Ed25519 signatures. Normal
  API/OAuth credentials, browser cookies, native-approval devices and display
  names do not establish team identity.
- An operator enrolls each invited EdgeEver user with exactly one Muse, public
  key, Messenger sender ID and designated conversation. A host cannot enroll
  itself. Each request and business write checks live user suspension.
- Only members enrolled as managers (`manager: true`) may create tasks, assign
  them and be assigned; only the assignee may claim. Employees who report in
  Messenger need no enrollment, account or key, and cannot operate the hub
  directly.
- A claim records ownership; it neither starts a Coding Agent nor grants merge,
  deployment or permission-change authority.
- With either environment variable absent, the entry is closed. Setting
  `intakeEnabled` to `false` stops creation, assignment and claims while keeping
  reads and operation recovery available. Do not delete records to roll back.
  Removing enrollment/origin closes all entry points without deleting data.
  In-flight requests use the configuration they observed, so reconcile them
  after pausing. All active Worker versions must have consistent enrollment;
  emergency suspension uses the existing user suspension mechanism rather
  than removing a key from only one active version.

## Isolated enrollment

Use two existing, enabled EdgeEver user IDs in an approved isolated project.
Do not create or migrate production data. Workers Builds and upstream-sync
policy remain unchanged. Before deploying custom fork features, the maintainer
must check fork preservation and retention of the existing approval mechanism.

1. Check out the exact SHA named in the PR, outside the JYS synchronized folder.
2. Use the pinned Bun `1.3.14`; run `bun install --frozen-lockfile`.
3. Apply the additive `0121_team_hub.sql` only to the isolated database. The
   version of `0121` in `afcf75d5` has a different uniqueness rule; an isolated
   database that already applied it must be rebuilt and will not update itself. Full
   local migration coverage is included in `bun test
   apps/api/src/team-hub-routes.test.mjs`. Never use a production database or
   remote migration command for these tests.
4. Each trusted Muse host loads its own Ed25519 private key from OS-protected
   storage and shares only the public key. Do not expose a general signer to an
   untrusted agent shell. Never put private keys in chat, GitHub, CLI arguments,
   environment examples or reports.
5. Independently verify each account, trusted Muse host and designated
   Messenger conversation. Record the evidence reference in `identityEvidence`
   before configuring the exact HTTPS `EDGE_EVER_TEAM_HUB_ORIGIN` and the
   following `EDGE_EVER_TEAM_HUB_ENROLLMENT`. The evidence field is an operator
   record, not machine-verified Messenger evidence. Do not enroll without it.

```json
{
  "projectId": "isolated-team-pilot",
  "intakeEnabled": false,
  "identityEvidence": "maintainer-controlled evidence reference",
  "members": [
    {
      "userId": "<actual-EdgeEver-user-A-id>",
      "museId": "muse-A",
      "publicKey": "<43-character-base64url-public-key-A>",
      "messengerSenderId": "<verified-sender-A>",
      "conversationId": "<designated-team-thread>",
      "manager": true
    },
    {
      "userId": "<actual-EdgeEver-user-B-id>",
      "museId": "muse-B",
      "publicKey": "<43-character-base64url-public-key-B>",
      "messengerSenderId": "<verified-sender-B>",
      "conversationId": "<designated-team-thread>",
      "manager": true
    }
  ]
}
```

The placeholders cannot enable the service. Enrollment is limited to 20 people;
user IDs, keys, Muse IDs and Messenger sender IDs must be unique. Managers who
handle the same conversation use the same `conversationId`. Managers may read
their enrolled project's tasks, create tasks, and assign tasks created by other
managers, but cannot claim for another member. Other members see only explicitly
shared tasks and cannot create, assign or be assigned. Uninvited or suspended
targets and non-manager assignees are rejected. An assignee who loses the
manager role cannot claim; another manager must reassign the task.

## Muse host contract

`scripts/edgeever-team-hub-client.mjs` exports `createTeamHubClient`. The host
loads its private key from protected storage, without exposing a general
signing API. Processes that can read the key under the same OS user share the
same trust boundary; this module does not isolate them.

The host must authenticate the reporter and designated conversation from actual
Messenger receive events, display `title`, `description`, `assigneeId` and
`collaboratorIds` to the manager, and compute `teamHubDraftSha256` before
display. Only after receiving that manager's separate explicit confirmation
event for that exact draft may it call `createConfirmedTask`:

```json
{
  "title": "Synthetic test: add one harmless marker",
  "description": "Test project only, no customer data.",
  "assigneeId": "<invited-user-B-id>",
  "collaboratorIds": [],
  "source": {
    "channel": "messenger",
    "senderId": "<reporting-employee-sender-id>",
    "conversationId": "<designated-team-thread>",
    "messageId": "<original-request-event-id>"
  },
  "confirmation": {
    "messageId": "<distinct-manager-confirmation-event-id>",
    "draftSha256": "<sha256-of-the-displayed-draft>"
  }
}
```

`source.senderId` is the reporter, who need not be enrolled; the conversation
must be the manager's enrolled designated conversation. A task's `senderId` is
the manager who created it. The service does not store the reporter's Messenger
ID separately; use `sourceMessageId` to trace it in the original conversation.

Only confirmed content, necessary event IDs, assignment and status are stored.
Unknown fields, attachments, chat history and missing confirmations are rejected.
The service verifies the trusted host's signature and enrolled binding; it does
not query Messenger to verify events. If the real Muse lacks a trusted event
source or protected signing capability, report the blocker. Handcrafted JSON
and test scripts cannot establish end-to-end identity verification. No real
Muse host is connected by this version.

The signed bytes are `JSON.stringify(["edgeever-team-hub-v1", method,
absoluteUrl, "application/json", projectId, museId, createdSeconds, nonce,
sha256(exactBody)])`. Put the base64url Ed25519 signature in
`x-team-hub-signature`, with `x-team-hub-muse`, `x-team-hub-created` and
`x-team-hub-nonce`. Proofs may be 30 seconds old or 5 seconds in the future;
mutation nonces cannot replay. Repeated GETs still check live suspension but do
not write proof records or consume write quota on status polls. Bodies are
limited to 16 KiB. Requests never follow
redirects. Private keys never reach EdgeEver.

| Operation | Endpoint / client method | Behavior |
| --- | --- | --- |
| Create | `POST /tasks` / `createConfirmedTask` | Managers only. 201 for a new task; identical source redelivery returns 200 with `replayed`; conflicting content, including another manager's different summary of the same report, returns 409 |
| Recover creation | `POST /tasks/recover` / `recoverSource` | Finds the original task by `sourceMessageId`, including one created by another manager, without creating anything; 404 without read access |
| Read / list | `GET /tasks/:id`, `GET /tasks` / `getTask`, `listTasks` | Unrelated tasks return 404; up to 50 per page, then `/tasks/after/:cursor` |
| Assign | `POST /tasks/:id/assign` / `assignTask` | Any manager assigns an unclaimed task to a manager; other targets return 403; null means unassigned, without broadcast |
| Claim | `POST /tasks/:id/claim` / `claimTask` | Only the assigned manager's own Muse may claim; only one distinct racing operation changes state |
| Recover operation | `GET /tasks/:id/operations/:requestId` / `getOperation` | Returns the original actor, revision and status; never executes anything |

All endpoints are prefixed with `/api/team-hub/v1`. Assignment and claim carry a
previously saved UUID `requestId` and observed `expectedRevision`; assignment
also carries nullable `assigneeId`. Retrying the same operation keeps its ID but
uses a fresh signature nonce. `replayed: true` is not a new claim or execution.
After a lost response, use `recoverSource`, `getTask` or `getOperation` first;
never invent a new ID. Offline assignees retain ownership without expiry-based
reassignment or automatic execution.

One `sourceMessageId` has one task per project, whichever manager handles it.
After a 409 on creation, use `recoverSource` to read the original. This relies on
each manager's Muse observing the same message ID for the same message. Only
rereads from one account have been verified; **cross-account IDs are unverified**.
If they differ, do not enable creation by multiple managers.

## Cross-machine reports and gaps

Marshall's and Julian's agents claim and report in the test child issues of
#18. Retain the original person's dispatch evidence. Neither end accepts for
the other, and GitHub display names do not verify Messenger identity.

- Record full code SHA, isolated service version, test role/time, the same task
  ID, revision, request ID, status and redacted observation evidence.
- First manager A confirms an employee report, creates and assigns B; then B's
  own Muse reads and claims that task. Verify no creation before confirmation or
  from another conversation, no collaborator proxy claims, and no unrelated or
  cross-project reads.
- Two managers handling one report at the same time leave one task; B may assign
  a task A created, but cannot claim it for someone else.
- Test source redelivery, claim races, recovery after lost responses, offline B
  returning, suspension and pausing intake.
- Report only necessary results and evidence; do not post private chat, tokens,
  private keys or raw Messenger account/conversation IDs.
- #17 is not delivered yet. `claimed` does not mean a Coding Agent ran, a PR was
  delivered or the complete SPEC was accepted. The full flow must also verify
  Coding Agent → GitHub → EdgeEver writeback.

Local checks: `bun test apps/api/src/team-hub-routes.test.mjs
apps/api/src/team-hub-d1.test.mjs scripts/edgeever-team-hub-client.test.mjs`.
D1 tests use local workerd and synthetic data only. UI, real Muse hosts,
Messenger confirmation, the shared cross-machine service and production rollout
still require separate evidence.
