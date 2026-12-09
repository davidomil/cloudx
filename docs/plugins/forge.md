# Forge Workers

## What it does

Forge Workers turns GitHub or GitLab issues into Codex implementation
work and reviews pull or merge requests. It creates isolated checkouts,
tracks each worker, publishes completed issue work, and coordinates
review feedback. The **Issues**, **Pull requests** or **Merge
requests**, and **Workers** sections keep the workflow together.

![Forge Workers panel offering Configure Forge before a repository is connected.](../screenshots/cloudx-plugin-forge.png)

Forge setup screen from the isolated demo. No provider account is connected.

![An issue runs through implementation, publication and review; findings return to coding, while approval proceeds through merge checks.](diagrams/forge.png)

Auto review coordinates the loop; manual work pauses for review and Resume. [Diagram source](diagrams/forge.mmd).

## Provider safety or access stops

The worker card retains a redacted provider incident with the failed
worker, attempt, execution, conversation and turn, timestamp, available
request ID and model. Policy and access stops do not enter Forge's model
capacity retry mechanism. Unknown diagnostics stay unclassified.

Use the support and access links in the incident to investigate a possible
false positive. After resolving access, select **Resume** deliberately.
Forge verifies the failed receipt and continues the same saved conversation
with its original model and account settings. It preserves the checkout
and existing evidence. Resume does not prove provider acceptance; a
subsequent successful native completion confirms recovery. Cancellation
and stale or unrelated completions leave the incident unresolved. A
missing required review still prevents merge.

## Set up

1.  Create implementation and review templates in [Rules &
    Skills](rules-skills.md).
2.  Open **Settings → Forge Workers**. Set **Provider**, **API URL**,
    **Repository**, **Target branch**, **Issue worker template**, and
    **Review template**. Choose model settings and **Worker time limit
    (minutes)** for your work.
3.  Save the repository settings, then reopen settings to connect the
    identities. A Forge tab is not required for setup.

For GitHub, use **Connect issue worker** and **Connect reviewer**
separately, then finish each app registration and repository
installation in GitHub. For GitLab, the UI requires version 18.11 or
later and a one-time setup token with `api` scope from a project
Maintainer or Owner; select **Create GitLab bot connections**. Follow
the [complete connection
guide](../implementation/forge-workers.md#configure) for permissions and
renewal.

## Example: resolve a bug with a review pause

1.  Create a **Forge Workers** tab. In **Issues**, find a bug with
    reproducible steps and acceptance criteria. GitHub filters use
    search qualifiers such as `is:open label:bug`; GitLab filters use
    URL query parameters such as `state=opened&labels=bug`.
2.  Select the issue and leave **Auto review** off for a manual review
    pause. Select **Start work**.
3.  Open **Workers** to inspect progress. **View worker** opens the
    terminal overlay; closing the overlay leaves the worker running.
4.  After publication, inspect the PR/MR and its reported validation.
    Review it, then select **Resume** on the issue worker to process the
    latest feedback.

Resume can merge completed work when the current head is approved and
mergeable, discussions are resolved, and feedback still matches the
worker’s input. Enabling **Auto review** coordinates coding, review,
corrections, and the eligible merge automatically; a clarification
request pauses the loop.

With **Auto review** enabled, a terminal failure in required CI starts
a diagnosis on the same issue checkout, even before approval.
Forge waits for any running reviewer, collects bounded and sanitized
job logs, and pins the diagnosis to the request, source and target
commits, tested commit and run attempt. For an application failure, the
worker reproduces the failure and commits a validated fix. Forge publishes
to the existing PR/MR with the saved source-head lease, reviews the patch,
and requires fresh passing CI before merging.

A transport error in a failed GitHub artifact action pinned to a commit
can recover through a failed-job rerun. Successful upstream jobs do not make
the gate's own failure ambiguous. Forge keeps the original failure logs,
step and commit identities, records the rerun before sending it, and waits
for a newer run attempt and fresh passing checks. Each issue worker can
request at most two transport reruns. These reruns preserve the completed
implementation, conversation, review and CI repair budget. A restart
or repeated **Resume** only observes a recorded request; it never sends
that request again. If no newer attempt appears within two minutes, Forge
pauses for inspection. A running recovery has a two-hour wait limit.

The worker card shows the repair phase, attempt count and job links.
Each issue worker has a budget of two automatic CI repair attempts;
the same source commit cannot start another attempt. Missing logs,
other infrastructure or credential failures, and uncertain launch outcomes
retain the checkout and show the action needed. **Pause**, **Stop** and
disabled **Auto review** prevent automatic repair and transport recovery.
GitHub issue worker Apps need **Actions: write** permission to collect logs
and rerun failed jobs; approve the updated permission on existing
installations before continuing setup.

After the automatic budget is exhausted, Forge still refreshes the current
CI diagnosis. The card shows the budget separately from the failing producer
lane and any downstream required gate. If current evidence is unavailable,
older job links remain under **Historical CI diagnosis**.

Select **Continue CI repair** to request another implementation turn on the
same issue, checkout, conversation and PR/MR. Forge collects fresh pinned
failure evidence and current review findings before launch. This action
preserves the automatic attempt history. **Resume** only rechecks the loop;
it cannot replenish the automatic budget. Pending publication, merge,
review or uncertain native launch outcomes must be reconciled first.
A manual repair still requires publication, review and fresh passing CI
before merge.

If Forge preserves an unknown producer failure, inspect its failed step and
original logs first. **Continue CI repair** can start a deliberate repair when
the collector proves the current checkout, dependencies and run attempt,
even when the error text has no code classification. Forge retains the
completed exact-head reviewer draft and gives its findings to the repair
turn. Missing or ambiguous evidence, infrastructure, credential and policy
failures remain blocked. Unknown failures never start an automatic repair.

## Recover missing PR CI

For GitHub, **PR CI admission** shows the required contexts, expected publishers,
source and target commits, and workflow run identities. It separates missing CI,
validation-only runs, admitted events and unknown metadata. Pending and failed
checks retain their own status. Forge uses the current test merge's checks when
present and verifies its ordered target and source parents and current PR merge
ref. A successful `workflow_dispatch` run does not
satisfy a PR gate. GitHub documents the
[eligible events and publisher requirements](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks#checks-from-some-workflow-jobs-are-not-evaluated).

When current evidence confirms missing PR CI, pause the issue loop and every
related reviewer or scheduled restart. Select the approval checkbox, then
**Close and reopen PR for CI**. This authorizes one controlled close and reopen
of the existing owned PR. The action keeps the source, reviews, saved
continuations and CI repair history unchanged. It holds the worker's source
lease and does not launch another native worker. GitHub supports
[`pull_request: reopened`](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request)
as a workflow event; repository trigger filters and permissions still apply.

Forge saves the close and reopen outcomes before it observes new CI. Select
**Reconcile CI admission** after an interruption or when provider metadata is
late. A recorded mutation is never repeated. Reconciliation can finish a
confirmed close whose reopen was not yet requested. If the close or reopen
outcome is unknown and the PR is closed, inspect and reopen that exact PR in
GitHub, then reconcile. The card retains the operation and any returned
PR-associated run identity across restarts. If the source or target moves after a
confirmed reopen, reconciliation can mark the original operation superseded.
It verifies the open request and unchanged reviews, retains the original history,
and permits normal source sync and re-review. It sends no further close or reopen.

While recovery is unresolved, auto review settings and related review drafts stay
fixed. An observed or superseded operation becomes a historical receipt. Normal
workflow actions can then change saved work without invalidating that receipt.
The receipt retains its original refs after checkout cleanup and across restarts.
Unresolved recovery preserves prepared human-answer checkpoints during Pause and
Stop. Answer delivery stays on hold until CI recovery is reconciled.
After Stop, select **Reconcile CI admission** on the recorded recovery. Successful
reconciliation leaves the worker paused without delivering a saved answer. When
recovery settles, use **Retry continuation** on the original request to deliver
its accepted answer.

The loop stays paused after recovery. Inspect the new checks, then select
**Resume**. Admission does not establish passing CI or bypass the separate
synthetic merge identity guard. Missing or uncertain evidence keeps the merge
blocked.

## Answer a worker request

A worker that needs a decision shows **Waiting for your answer**. Open
**Requests** in the Forge panel, or use the persistent **Requests** button
in the workbench. Read the question, requested action, affected issues and
commit. Select **Read artifact** to inspect a committed proposal.

Choose an answer or enter the requested information, then select **Answer
and continue**. An approval applies to the displayed action and scope.
**Decline** and **Request changes** do not approve that action. Closing the
request panel leaves the question unanswered. Do not enter secrets in an
answer; complete credential setup in the appropriate settings instead.

Native secure questions keep their input in the native provider. If that
prompt closes before you answer, select **Recover secure prompt**. CloudX
saves a recovery request and continues the owning worker to issue a new
secure prompt. Enter the secret only in that native prompt. Recovery does
not supply an answer or approve an action.

CloudX saves the answer before delivery. Request history survives refresh
and restart. A known delivery failure offers **Retry continuation** for the
same saved decision. An uncertain delivery stays visible while CloudX checks
its matching native receipt. A changed commit, attempt or owner requires a
new request. **Pause** and **Stop** cancel pending requests.

Waiting does not use the worker's active-work timeout or CI repair budget.
It preserves the checkout, conversation and completed batch results. A human
answer permits the specified next step; implementation, validation, review
and publication requirements still apply. Hardware recovery decisions use
the same Requests surface and retain their exact recovery scope.

## Batch related issues

In **Issues**, select the checkboxes beside related issues, enter a
**Batch name**, and choose **Save batch**. A batch contains up to 50
issues from the configured repository. The saved draft survives refresh
and restart.

Open **Workers** to edit the draft name or its comma-separated **Issue
numbers**. Save any edits, choose **Auto review**, then select **Start
batch**. Forge validates all members before starting one worker with one
checkout and one shared PR/MR. An issue already owned by an unfinished
worker cannot start in another batch.

The batch card lists every issue and its provider state, together with
the last reported changes, validation and blockers. Every member must
have a completed result before publication. Blockers identify a decision,
remaining implementation, an external capability, or an execution failure.
Older reports show an unclassified blocker until the worker records its kind.

For an idle mixed-status batch, select completed members and choose
**Preview defer/split**. The preview lists issue ownership, commit and file
boundaries, dependencies, retained files and evidence. A split requires an
explicit commit mapping for every member, a linear completed prefix, separate
files, and no dependency on deferred issues. A missing mapping or shared
implementation offers **Continue to separate implementation**. It does not
approve a pending decision. Use **Requests** for scoped answers and approvals.

Choose **Split completed subset** after checking the preview. Deferred issues
stay open and owned by the original worker. Its checkout, report, native
conversation and evidence stay intact. The selected members move once to a
paused worker with a separate checkout. Resume that worker to validate the
subset and produce a fresh handoff before normal publication. Preparation
failures keep the same successor and offer Resume; they do not release issue
ownership. Deferred publication waits for the selected implementation to reach
the target branch and for the PR comparison to exclude the completed changes.

A rejected report shows the exact field, such as `issueResults[0].blocker`.
**Correct report and continue** starts a fresh attempt and preserves the
original report. The worker submits the candidate through the validated report
helper before finishing. Report validation never substitutes for native turn
completion.

**Pause**, **Stop**, **Resume** and **Continue with message** keep the
existing batch membership, native session history, commits, working
files and shared request. Changing repository settings does not retarget
it. After merge, Forge checks actual issue states and waits for any open
member before cleanup.

## Review an existing request

Select a PR/MR and choose **Review** to retain a draft, or **Review and
post** to publish automatically. Inspect the current draft summary,
outcome, and comments; use **Save draft** or **Submit review**. Earlier
rounds remain read-only history. A changed head invalidates an old
draft.

## Limits and recovery

Forge tracks one configured repository on the Linux host. Changing its
settings does not retarget existing workers. **Pause** and **Stop**
retain unfinished issue work; inspect errors before **Resume**.
After a failed reviewer launch, select **Resume** on the existing worker.
Forge checks each preparation process and the terminal against their saved
execution owner. It retires the stale tab only after it proves that no command
was dispatched or that the matching supervisor reaped all descendants. The
reviewer keeps its checkout and conversation. The next review uses the current
request head; an old review does not approve a changed head.

The worker card shows **Launch failure** and **Cleanup failure** separately.
Each diagnostic retains bounded error types, error codes and source locations.
Raw exception messages, command output and credentials are omitted.
If an execution is still active, wait for it to finish and select **Resume**.
If a legacy tab has no durable execution binding, preserve the hold until the
original termination evidence is restored or a host reboot changes the boot
identity. Restarting only CloudX cannot prove that its descendants stopped.

After Forge publishes a branch, normal continuations preserve that published
history. The worker commits further changes on the same branch and merges the
current target branch when integration is needed. It must not independently
rebase, amend or reset published commits. Use **Rebase and resolve conflicts**
for Forge-recorded conflict recovery.

If a completed continuation has already rewritten its published history,
**Resume** checks its ancestry and retains the exact completed handoff. The
card shows the original published commit and the completed commit. Select
**Publish completed rewrite** to authorize publication of that saved result.
Forge checks the owned repository and branch, completed attempt, unchanged
local head and original remote head before replacing the branch with an exact
source lease. Changed identities or working files remain blocked. The report,
validation evidence and local files remain available.

If the publication outcome is uncertain, select **Reconcile rewrite
publication**. Forge checks the saved intent before it publishes again. A
restart preserves that intent. The new commit requires fresh Forge review and
passing hosted CI. This recovery does not consume or reset the CI repair budget
and does not start another implementation turn.

If the server stops before the leased push is sent, Forge keeps its original
source and completed handoff. Reconciliation can release the pending execution
after its process ownership proves it ended. The unchanged source can then be
published with the same lease. A delivered push is confirmed without another
push. An active or unproven execution remains blocked.

Closing the issue retires the rewrite's publication authority. Forge keeps its
original and completed commit identities with any retained files and Git
history. If terminal cleanup fails, select **Resume** to finish retirement,
even if the issue has reopened. This does not resume implementation or publish
the retired rewrite. Saved evidence remains available after restart. Recover
the retained files and start a new worker for reopened work.

If a completed issue worker has pushed its commit but has no PR/MR,
select **Check publication**. Forge checks the saved repository, owned
head branch, target branch, pushed commit and completed handoff. It
adopts one matching open request and continues publication and review
without another implementation turn. Ambiguous matches, closed
requests and changed branch identities stay blocked.

If no matching request is visible, the card offers **Create request
after check**. An empty lookup does not prove that the previous create
request never reached the provider. This explicit action authorizes one
new create attempt. Forge records the choice before dispatch and checks
the provider again before posting. Concurrent actions cannot reuse a
consumed authorization. After a restart, Forge checks the provider before dispatch and keeps consumed
authorizations blocked. Use **Check publication** again after
an uncertain recovery attempt.

The card keeps the original sanitized publication failure beside the
recovery state, including transport causes such as `EAI_AGAIN`, request
phase, dispatch certainty, provider identity and time. An unknown write
outcome with no provider HTTP response is shown separately from a
definitive provider HTTP rejection. Publication recovery keeps the
completed conversation, report, handoff, committed branch and validation.
Uncertain review submission still requires inspection before posting
again.

Use the [worker guide](../implementation/forge-workers.md) for
conflicts, permissions, restart recovery, and cleanup behavior. [Forge
diagnostics](../SETUP.md#forge-diagnostics) explains the logs. [Plugin
guide index](README.md).

**Environments** is the shared workspace and container cleanup view.
The [cleanup and evidence guide](../implementation/forge-evidence-retirement.md)
describes retention decisions, durable report downloads and export limits.
