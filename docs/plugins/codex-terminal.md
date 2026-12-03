# Codex Terminal

[All plugins](README.md)

## What it does

**Codex Terminal** (`codex-terminal`, **CDX**) runs the interactive
Codex CLI in a project directory. Keep it beside Files and Terminal
panes to inspect changes and run your project’s checks while working
with the assistant.

![Codex Terminal desktop demo with a synthetic implementation conversation.](../screenshots/cloudx-plugin-codex-terminal.png)

_Codex Terminal with a synthetic demonstration transcript; no live agent request was sent._

![Choose a project and template, start or resume Codex, then review files and run checks.](diagrams/codex-terminal.png)

_A Codex session works in the directory chosen for its tab._

## Before you start

Install and authenticate Codex on the CloudX server host. The terminal
service must be running, and the project directory must be inside a
configured allowed root. Follow the installation guide for service
configuration.

CloudX starts Codex with its shared launch configuration. The current
default includes `--yolo`; review the configured Codex permissions
before using a sensitive checkout. A personality template supplies the
session’s rules, skills, and Codex settings.

## Start a desktop session

1.  Open **New tab**, select **Codex Terminal**, and set **Directory**
    to the checkout you want the assistant to work in.

2.  If templates are available, choose **Template**, or keep the
    inherited selection. Leave **Session** at **New session** and select
    **Create**.

3.  Enter a concrete task in the terminal, including the intended result
    and checks to run. Use **Split columns** or **Split rows** to add a
    **Files** or **Terminal** tab for the same directory.

4.  To add a screenshot to the prompt, paste a PNG, JPEG, WebP, or GIF
    image into the Codex terminal. CloudX saves it under
    `.cloudx/pasted-images/` in the tab directory and inserts an `@`
    file reference.

## Goal images

Goal attachment uploads support complete requests up to 32 MiB after base64
encoding, including JSON and file-path overhead. Images upload individually;
the limit applies to each request. The bridge pauses incoming traffic while
native stdin drains and bounds pending input to 64 MiB and 64 queued messages.

If CloudX shows an attachment-size error, keep the client open. Press **Up**
in the terminal to recall the editable goal draft. Resize or remove the image,
then submit the goal again. The alert clears when a native turn starts.

Requests above the separate 128 MiB transport ceiling still close the native
client. Goal uploads need client preflight or streaming reception to handle
that case without losing the in-memory draft. Resize very large images before
attaching them. This limitation also applies before a new conversation has a
saved transcript.

## Resume and lifecycle

Choose **Resume picker** to select a saved conversation, **Resume last**
for the latest one, or **Resume ID** and enter a saved session UUID or
name. Picker and last modes can include **All directories** and
**Include exec sessions**.

Resume picker, Resume last and recovery default to the original CloudX
workspace and canonical directory. Conversation ownership is recorded
separately from cwd, so named workspaces sharing a directory and linked
Forge worktrees remain distinct.

**All directories** explicitly broadens browsing. **Include exec
sessions** independently includes exec conversations. Older
conversations without CloudX ownership records remain accessible through
All directories or exact-ID resume. Selecting an exact conversation
preserves its authoritative native binding and original ownership.

Recovery keeps the request attached to its original workspace while it
is in flight, even if the active workspace changes. The recovery panel
exposes scope and exec inclusion separately.

Browser reloads and CloudX web-server restarts can reattach the existing
terminal while the independent terminal service stays running. Stopping
that service or rebooting stops its processes. Resuming a saved
conversation starts Codex from its history; it does not restore a
running shell process.

Closing the terminal tab stops its process. Use [Files](file-browser.md)
to review the resulting changes and [Terminal](standard-terminal.md) for
independent commands. [Rules & Skills](rules-skills.md) explains
personality templates.

## Provider safety or access stops

Native work details show a redacted incident when the native protocol
reports a provider error. Typed safety and access codes take priority over
message keywords. An error without a supported code remains unclassified.
The incident keeps the failed execution, conversation and turn, timestamp,
available request ID and model. A later client restart does not replace
that origin. Closing the details only hides them; use the native work
details control to inspect them again.

Check the linked [OpenAI support guidance](https://help.openai.com/en/articles/20001326-additional-safety-checks-for-biological-and-cybersecurity-requests-in-chatgpt-codex-and-the-api)
and [Daybreak access guidance](https://help.openai.com/en/articles/20001259-daybreak-trusted-access-troubleshooting).
After resolving access with the provider, continue in the same terminal.
**Prepare same-conversation resume** restarts only the local client and
sends no prompt. If the saved goal is blocked, enter `/goal resume`
explicitly to retain its objective, budget and accounting. Neither a
restart nor a manual request proves restored access. CloudX confirms
recovery only after a subsequent observed native turn completes.

These observations cover the native events CloudX receives. CloudX does
not infer hidden delegated-agent failures from terminal text.
