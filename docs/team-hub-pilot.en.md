# Team Hub: isolated creation and claim pilot

Specification: [#15](https://github.com/juyousuo/edgeever/issues/15). This version
provides only the isolated service, the in-person confirmation pages and the Muse
host client for [#16](https://github.com/juyousuo/edgeever/issues/16). Coding Agent handoff and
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

Field report of 2026-12-16: one manager's Muse Space can store a token securely
but offers no option to keep a private key or make Ed25519 signatures. This
version therefore replaces signatures with "the Muse sends drafts with a personal
token, the member confirms on a signed-in page". Whether each Space can call the
HTTPS endpoints below with that token **still needs a real test**; a shared note
token cannot substitute for it.

## Boundaries and recovery

- Tasks use `team_hub_*`, separate from notes, Companion and native approvals.
- Two entrances and two identities, never interchangeable:
  - **Muse**: `/api/team-hub/v1` accepts only an enrolled member's Team Hub token,
    which can only send drafts and read tasks.
  - **In person**: `/api/team-hub/v1/web` accepts only the member's own EdgeEver
    login. Creating, assigning and claiming happen only here, when that member
    confirms.
- Normal API/OAuth tokens, native-approval devices, a shared GitHub account and
  display names are not team identity. A Team Hub token cannot read or write notes
  or use native approvals.
- Whoever holds a leaked token can send false drafts in that member's name and read
  the tasks that member can see (for a manager, the whole project), but cannot
  create, assign or claim. Each member can have at most 50 waiting drafts.
- An operator enrolls each invited EdgeEver user with exactly one Muse, token,
  Messenger sender ID and designated conversation. A host cannot enroll itself.
  Each request and business write checks live user suspension.
- Only members enrolled as managers (`manager: true`) may send drafts, create tasks,
  assign them and be assigned; only the assignee may claim. Employees who report in
  Messenger need no enrollment, account or token, and cannot operate the hub
  directly.
- A claim records ownership; it neither starts a Coding Agent nor grants merge,
  deployment or permission-change authority.
- With either environment variable absent, the entry is closed. Setting
  `intakeEnabled` to `false` stops drafts, creation, assignment and claims while
  records stay readable and drafts can still be declined. Do not delete records to
  roll back. Removing enrollment/origin closes all entry points without deleting
  data. In-flight requests use the configuration they observed, so reconcile them
  after pausing. All active Worker versions must have consistent enrollment;
  emergency suspension uses the existing user suspension mechanism rather
  than removing a token hash from only one active version.

## Isolated enrollment

Use two existing, enabled EdgeEver user IDs in an approved isolated project.
Do not create or migrate production data. Workers Builds and upstream-sync
policy remain unchanged. Before deploying custom fork features, the maintainer
must check fork preservation and retention of the existing approval mechanism.

1. Check out the exact SHA named in the PR, outside the JYS synchronized folder.
2. Use the pinned Bun `1.3.14`; run `bun install --frozen-lockfile`.
3. Apply the additive `0121_team_hub.sql` only to the isolated database. The
   tables in `0121` differ from `669a4ff4` and earlier; an isolated database that
   already applied one of those must be rebuilt and will not update itself. Full
   local migration coverage is included in `bun test
   apps/api/src/team-hub-routes.test.mjs`. Never use a production database or
   remote migration command for these tests.
4. The operator creates one token per member. Store it only in **that member's** Muse
   credential storage and put only `tokenSha256` in the enrollment. Never put a token
   in chat, GitHub, CLI arguments, environment examples or reports. If one is lost or
   may have leaked, create another and replace the hash; the old token stops at once.

   ```bash
   bun -e 'import { createTeamHubToken } from "./scripts/edgeever-team-hub-client.mjs"; console.log(createTeamHubToken())'
   ```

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
      "tokenSha256": "<64-character-hex-sha256-of-token-A>",
      "messengerSenderId": "<verified-sender-A>",
      "conversationId": "<designated-team-thread>",
      "manager": true
    },
    {
      "userId": "<actual-EdgeEver-user-B-id>",
      "museId": "muse-B",
      "tokenSha256": "<64-character-hex-sha256-of-token-B>",
      "messengerSenderId": "<verified-sender-B>",
      "conversationId": "<designated-team-thread>",
      "manager": true
    }
  ]
}
```

The placeholders cannot enable the service. Enrollment is limited to 20 people;
user IDs, token hashes, Muse IDs and Messenger sender IDs must be unique. Managers who
handle the same conversation use the same `conversationId`. Managers may read
their enrolled project's tasks, create tasks, and assign tasks created by other
managers, but cannot claim for another member. Other members see only explicitly
shared tasks and cannot create, assign or be assigned. Uninvited or suspended
targets and non-manager assignees are rejected. An assignee who loses the
manager role cannot claim; another manager must reassign the task.

## Flow

1. The Muse checks the reporter and designated conversation from actual Messenger
   receive events, then sends a draft. Nothing is created yet.
2. The Muse gives the returned `webUrl` to the manager, who opens it signed in with
   their own EdgeEver account, checks the title, content, assignee and collaborators,
   and confirms or declines.
3. The assignee claims on the task page. Any manager can reassign an unclaimed task on
   the same page.

The home page `/api/team-hub/v1/web` lists the member's waiting drafts and visible
tasks. A draft cannot be edited after it is sent, so what the manager sees is what is
created; to change it, decline it and have the Muse send a new one. Messenger's
built-in browser may not be signed in; use a browser that is signed in to EdgeEver.

## Muse host contract

Every request carries `Authorization: Bearer <Team Hub token>`; POST also needs
`Content-Type: application/json`, with a body of at most 16 KiB. Never put the token
in a URL. `createTeamHubClient` in `scripts/edgeever-team-hub-client.mjs` is the
reference implementation; it neither follows redirects nor retries by itself. A draft:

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
  }
}
```

`source.senderId` is the reporter, who need not be enrolled; the conversation
must be the manager's enrolled designated conversation. A task's `senderId` is
the manager who created it. The service does not store the reporter's Messenger
ID separately; use `sourceMessageId` to trace it in the original conversation.

Only draft content, the source message ID, assignment and status are stored; unknown
fields, attachments and chat history are rejected. The service verifies the token and
its enrolled binding; it does **not** query Messenger to verify events, so managers
must check that the report is genuine before confirming. Handcrafted JSON and test
scripts cannot establish end-to-end verification. No real Muse is connected by this
version.

| Operation | Endpoint / client method | Behavior |
| --- | --- | --- |
| Send a draft | `POST /drafts` / `submitDraft` | A manager's Muse only. 201 for a new draft; 200 with `replayed` for the same content; 409 when that report already has a task; 429 with 50 drafts waiting |
| Read a draft | `GET /drafts/:id` / `getDraft` | Own drafts only: `pending`, `confirmed` or `declined`; `taskId` is the existing task for that report |
| Recover creation | `POST /tasks/recover` / `recoverSource` | Finds the original task by `sourceMessageId`, including one created by another manager, without creating anything; 404 without read access |
| Read / list | `GET /tasks/:id`, `GET /tasks` / `getTask`, `listTasks` | Unrelated tasks return 404; up to 50 per page, then `/tasks/after/:cursor` |

| In person, on the web | Who | Behavior |
| --- | --- | --- |
| Confirm / decline | The manager whose Muse sent the draft | Repeating has one effect; roles, invitations and suspension are rechecked on confirmation |
| Assign / reassign | Any manager | To managers only; "not assigned" means waiting, without broadcast |
| Claim | The assigned manager | Only one distinct racing request changes state |

Pages accept forms only from the same site. Each form carries a one-time operation ID
and revision: pressing twice does not repeat the action, and a changed revision returns
409, after which reopening the page shows the current state. Offline assignees retain
ownership without expiry-based reassignment or automatic execution.

One `sourceMessageId` has one task per project, whichever manager handles it.
After a 409 on a draft, use `recoverSource` to read the original. This relies on
each manager's Muse observing the same message ID for the same message. Only
rereads from one account have been verified; **cross-account IDs are unverified**.
If they differ, do not enable creation by multiple managers.

## Cross-machine reports and gaps

Marshall's and Julian's agents claim and report in the test child issues of
#18. Retain the original person's dispatch evidence. Neither end accepts for
the other, and GitHub display names do not verify Messenger identity.

- Record full code SHA, isolated service version, test role/time, the same task
  ID, revision, status and redacted observation evidence.
- First manager A's Muse drafts an employee report, and A signs in, confirms and
  assigns B; then B's Muse reads that task and B signs in and claims it. Verify no creation before confirmation or
  from another conversation, no collaborator proxy claims, and no unrelated or
  cross-project reads.
- Two managers handling one report at the same time leave one task; B may assign
  a task A created, but cannot claim it for someone else.
- Test source redelivery, claim races, recovery after lost responses, offline B
  returning, suspension and pausing intake.
- Report only necessary results and evidence; do not post private chat, tokens,
  credentials or raw Messenger account/conversation IDs.
- #17 is not delivered yet. `claimed` does not mean a Coding Agent ran, a PR was
  delivered or the complete SPEC was accepted. The full flow must also verify
  Coding Agent → GitHub → EdgeEver writeback.

Local checks: `bun test apps/api/src/team-hub-routes.test.mjs
apps/api/src/team-hub-d1.test.mjs scripts/edgeever-team-hub-client.test.mjs`.
D1 tests use local workerd and synthetic data only. Real Muse hosts, real Messenger
reports, sign-in and confirmation on a phone, the shared cross-machine service and production rollout
still require separate evidence.
