# JYS WorkItem shared approval: gated rollout

This page is not a way to approve arbitrary Hermes commands. It is disabled except for one operator-enrolled WorkItem and the independently authenticated owner. Unenrolled jobs retain their existing approval path.

1. Bind the WorkItem ID and revision, JYS profile, session ID, prompt ID and execution generation from the trusted workflow. Include the operator-reviewed display summary in that binding. Both clients display the same URL. Do not include credentials or raw instructions in the page or logs.
2. The owner decides once. The enrolled worker claims the receipt. Use a durable atomic reservation keyed by workspace, WorkItem and revision, shared across clients and restarts. An in-memory reservation is for tests only.
3. Enroll only a local JYS adapter authorized for that exact native prompt. Hermes JYS a428f5344f7 ACP sends approval.respond with session, prompt and generation. Never use legacy FIFO, generic API keys, chat text, session/all/always options, or automatic approval. An API-owned run is not proof of control over a Desktop/ACP run.
4. Before enabling business work, both installed clients must show one non-business fixture; the owner decides and the original JYS task writes one harmless marker. Test denial, stale generation, lost reply and wrong prompt. A browser receipt or successful mock alone is not acceptance.
5. Buzz retains the existing fallback for unenrolled jobs. An outcome mirror must never emit a Buzz approval command. Do not run two authorization paths for the same enrolled prompt or change Buzz core, global Hermes transport, or upstream synchronization.

The installed JYS bootstrap exposes profile/host interactive access with submit/control capabilities, not a single-session read-and-approve connection. The adapter refuses those tickets. An operator-authenticated scoped connection is an explicit prerequisite and is not provisioned by this change.

The continuation module does not register a host, retrieve credentials, perform work or notify anyone. Its native_approval_confirmed result covers approval settlement, not business completion. Reconcile ambiguous responses against native events and the durable journal, without replay.

Rollback: disable enrollment, stop offering its links and reconcile outstanding receipts against their original prompts. Never use a claimed receipt through Buzz. Preserve audit records and use the original policy only once that prompt can no longer be approved through EdgeEver.

## Codync: one live, read-only receipt

- An authenticated owner can explicitly issue a new credential with only `workitem:status`, no notebook access, and an expiry within one hour. It is immutable and its value is shown only at issuance. It is not part of a general API or OAuth grant.
- The operator binds its ID as the optional `statusTokenId` on the existing enrollment. It must differ from `requesterTokenId`. The status credential cannot issue, claim, or decide a request, or read another receipt, notebook, or generic MCP route.
- Configure `scripts/edgeever-work-item-status-stdio.mjs` with the trusted origin, receipt ID, task ID, version and dedicated credential via secure process configuration. Its single no-argument tool reads the enrolled status live on every call, with no redirect or action endpoint. An interrupted reader can call it again.
- `claimed` means EdgeEver receipt consumption, not Hermes execution. This reader does not supply native Hermes approval authority or change Codync's native permission workflow. Keep formal enrollment disabled until the approved first-item acceptance succeeds.
- Attach a Codync local Command connector only after verifying the isolated test bot is its sole consumer. A newly added connector can be enabled for all bots by default. Do not add it globally or enter a credential before verifying isolation. If owner entry is needed later, use the official [encrypted Codync credential field](https://www.codync.dev/docs/connectors-and-skills#where-credentials-are-kept), not chat, command arguments or plaintext configuration. Verify with one shared synthetic WorkItem first.
- `observedAt` is when the live read succeeded, not when approval, claim, or execution occurred. After observer access expires or is revoked, report the status as unavailable: do not reinterpret the saved decision as denied or request approval again. Verify JYS workflow release separately.

## Single WorkItem workflow pilot

Use `mode: "workitem-pilot"` for one explicitly enrolled task revision and digest. An owner provisions separate short-lived `workitem:pilot` executor and `workitem:status` observer credentials, with no notebook grants. The executor can issue or claim only the enrolled receipt; the observer can never claim. Non-pilot credentials cannot substitute.

In the authenticated Web settings, open **MCP → WorkItem short-lived credentials**. Choose a descriptive label and issue the two roles separately. Each issuance lasts 30 minutes and the secret is available only in that dialog; lists show the ID/expiry but cannot retrieve the value. Revoke unused or uncertain issuances before trying again. Use IDs for enrollment, never the secret, and enter the secret only in the approved local input or an isolated client credential store. Issuance alone does not enable the pilot, update enrollment, or authorize native actions.

Configure `scripts/edgeever-work-item-pilot-gate.mjs` with secure `EDGE_EVER_PILOT_*` process settings and a dedicated local SQLite journal. `--tick` checks once, `--watch` has a fifteen-minute limit, and `--status` only reads the local gate. A durable reservation precedes the remote claim. Ambiguous claims require reconciliation rather than replay. The only state change is release of that fixed local workflow gate, not a tool execution or native permission grant. Verify a first non-business fixture before enabling any formal item.

For operator entry on JYS, run the gate directly in a trusted interactive local terminal using `--prompt-once`. Preconfigure only the non-secret binding and journal path for this mode. Check the displayed origin, task ID and version before typing the dedicated executor credential. Entry is hidden, retained only by this process for one check, and never written to a file, the journal, process environment, or logs. Do not pass it as a command, argument, redirected input, or launch this mode inside an agent. Escape, invalid entry, or a one-minute timeout makes no request. This does not set up Codync's separate read-only credential or change native approvals. It is not a boundary against privileged local monitoring.

## Draft: one native Hermes request, shared owner page

Do not enable this alongside a real job until both installed clients pass a
private synthetic run. This is a separate `hermes-native-once` enrollment, not
a change to the existing pilot or to Buzz. The owner credential has only
`workitem:hermes-native`; the Codync credential still has only `workitem:status`.
Neither the latter, a workflow pilot credential, nor an ordinary API/OAuth
credential can claim a native receipt. The server refuses an inactive
enrollment or a deadline more than five minutes away.

The isolated host uses Hermes's documented approval-transport contract.
`hermes_exact_owner_transport.py` accepts the exact native request identified
by the host's observer hook, a pre-reviewed action fingerprint, and the
canonical session. The operator must pin the resulting challenge digest,
owner, task revision and deadline in the existing enrollment. Only a trusted
operator may set that enrollment. The `NativeOwnerExchange` in
`hermes_exact_owner_exchange.py` sends one request to the pinned HTTPS origin,
offers the same owner URL to both clients, polls read-only, and claims once
only after a matching decision. It does not install a plugin, grant a native
gateway ticket or send any command text. Timeouts and uncertain responses
fail closed without replay or using Buzz for that already offered prompt.

Codync's isolated connector can surface the owner URL when explicitly started
with `EDGE_EVER_WORK_ITEM_STATUS_APPROVAL_VIEW=hermes-native-once`. This link
does not confer ownership. Only the owner decides on EdgeEver; Codync never
posts an approval. The isolated host still needs trusted enrollment readback,
secure credential entry, and presentation callbacks linked to the two real
clients. No production profile, bot or service is enrolled by this change.

Acceptance: with one harmless fixture, show the same owner URL in both
installed apps, approve once as the owner, confirm both see the decision,
and check one real Hermes continuation marker. Verify deny, expiry, wrong
prompt, duplicate taps and lost response in isolation. A claimed receipt alone
is not proof of continued execution. Roll back by stopping the isolated
transport and removing enrollment after reconciling the pending request and
revoking any unused credentials. Leave regular Buzz routing unchanged.

### Per-request native lane (opt-in; no re-deploy per request)

The fixed canary and the per-request lane are mutually exclusive. Keep the exact HTTPS
`EDGE_EVER_WORK_ITEM_APPROVAL_ORIGIN` and unset `EDGE_EVER_WORK_ITEM_APPROVAL_ENROLLMENT`.
Set `EDGE_EVER_WORK_ITEM_NATIVE_LANE` to a JSON object with exactly `workspaceId`,
`ownerId`, and `laneId`. None of these values is a token. Workers Builds stays the
deployment path; migration 0119 is additive. Leave the lane unset until the regression
checks and the intended host entry point have been verified. To roll back, unset the
lane or restore the previous Worker version. Do not change the existing Buzz route.

From the signed-in owner browser visit `/api/v1/work-item-approvals/lane`, and pair the
public IDs of existing short-lived, dedicated native requester and status observer
credentials in that same workspace. Paste **IDs only**, never token values. A pair can
be replaced without deploying again. Replacement invalidates old pending/approved but
unclaimed requests instead of transferring authority. A stale settings form, mixed
role, revoked/expired key or notebook-capable key fails closed. Retain short credential
lifetimes. An operator-pinned pair may also be specified by adding exactly
`requesterTokenId` and `statusTokenId` to the environment object instead of using the
owner pairing page.

A native client submits one exact task/revision/digest, bounded redacted review summary,
and a deadline no more than five minutes ahead. Only one request can be in flight for
a pair. Exact retries reuse the same unextended receipt; changing the scope, summary,
or deadline is not a retry. The existing same-origin owner form is the only approval
decision, and the separate observer role cannot create, approve, or claim. Claimed is
not proof that execution succeeded; verify the native result separately.

`NativeLaneTransport` and `NativeLaneExchange` are opt-in host adapters. Install
them only under a named, owner-controlled Hermes profile, with a host-supplied session
allowlist and credentials loaded by the operating system store. The visible command
is bounded and already redacted by the stock host; do not transmit arbitrary history.
Keep the observer pinned to the issued receipt ID. Do not bypass the native gate or
silently retry via another surface. Hermes tool kinds that do not support a selected
approval transport are unchanged. The API and stock host fixture tests do not by
themselves verify daily Hermes/Codync wiring or enable this setting in production.

Both clients can bookmark the same owner-only `/api/v1/work-item-approvals/lane` entrance. It shows one exact pending link for the currently paired lane; viewing it does not decide anything. The Codync status credential cannot enumerate requests or use the owner page. Expired requests, decided requests, a revoked requester credential, or an old pairing never appears as a pending link.

For links in Muse or other external applications, point to `/?open=work-item-approval` on the same EdgeEver origin. The ordinary web login (including required MFA) runs before navigation to the existing owner-only page. The raw `/api/v1/work-item-approvals/lane` URL still returns 401 without authentication. The browser entry does not approve, expand permissions, or carry a token.

Workers Builds carries forward just the two existing non-secret settings from the **currently serving** Worker versions. It does not copy settings from an undeployed version, fixed pilot, unrelated binding or previously disabled Worker. Conflicting active settings stop the deployment. To turn off the lane, remove the two settings from the active deployment, or set `EDGE_EVER_DISABLE_MANAGED_WORK_ITEM_LANE=true` for the normal deployment. This does not renew credentials, extend expiration, change generic Hermes tool approvals, wire a Codync Bot or modify Buzz.

For daily host integration, `DailyNativeLane` admits only an authenticated local `gui` or `acp` viewer supplied by the host with its actual profile, session key, and approval-capable viewer admission; a client-supplied name is not authority. Both short-lived roles must pass a read-only probe before sending anything. Only a failure at that phase may use the host's explicit builtin fallback. After a request may have reached the server, denial, expiry, an uncertain response or a claim never falls back or retries the same action. This does not serve other profiles, remote chats, scheduled work, or agent children. Generic stock tool approvals without an external transport remain on the stock path. Verify the deployed daily desktops, receipt matching, expiry and fallback before changing the live Bot configuration.

## JYS Windows daily devices

Use the maintained Windows helper to initialize separate Hermes and Codync Ed25519 public keys once, then have the signed-in owner pair them at `/api/v1/work-item-approvals/lane/devices`. Pairing or replacement requires a fresh owner sign-in; revocation is available on the same page. Private keys are DPAPI-protected for the current Windows account and never displayed. This does not isolate processes already running as that Windows user. HTTP message signatures cover the HTTPS target, method, content type, body digest, time, nonce and device. Signed writes cannot be replayed; steady-state status reads do not add D1 writes. Only the active exact devices can submit and retrieve an owner-approved receipt or observe a known receipt, respectively. Neither device can approve, use a general API, or access Wiki. Pairing/revocation are audited; the old test pairing is removed atomically on first device pairing, so rollback does not revive it.

Package `node scripts/package-jys-edgeever-daily.mjs <absolute path>/jys-edgeever-daily-staged`. Inside it run `node edgeever-work-item-device-windows.mjs init hermes` and `... init codync`; only the two `publicKey` values go into the owner form. The Hermes plugin's operator-owned `%LOCALAPPDATA%/JYS-EdgeEver-Device/hermes-profile.json` pins `origin`, `workspaceId`, `ownerId`, the approved `home` and absolute `node` path. Select the verified native transport on that profile only, with builtin fallback for readiness failures before issuing a receipt. In the selected Codync Bot only, use the local command `"<Node.exe>" "<bundle>/edgeever-work-item-device-windows.mjs" codync-stdio "<origin>"` with no key or environment secret. Test real user-initiated Desktop and ACP sessions, same receipt, single continuation and revocation before switching the daily app settings. Native prompts that do not implement the public transport and standard ACP-native consent remain on the existing path; Buzz remains unchanged. Do not replace signed executables or substitute profile-wide approval tickets.
