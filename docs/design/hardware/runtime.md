# Use the Hardware plugin

## Open Hardware

Open **Hardware** from Add tab. All panels on one CloudX host share the inventory. Closing a panel keeps its items and reservations. Add an SSH or UART item with a name, physical group, connection settings, notes, and capability tags. Put SSH and UART aliases of the same machine in the same physical group.

## Configure host access

Hardware storage, script process ownership, and UART control-line handling require Linux. Install Bash and OpenSSH client tools for SSH/SFTP and `ssh-copy-id`, and Python 3 for Linux UART modem-control operations. Admit explicit local key files, optional known-hosts overrides, UART paths, transfer paths, and custom script directories through `CLOUDX_ALLOWED_ROOTS`. Inventory inspection does not open the endpoint.

SSH defaults to **Current host user**. It uses the CloudX server account's inherited `SSH_AUTH_SOCK` and standard SSH identity files. The browser user's agent is not available to the server. No socket path is required. An explicit socket selects agent-only authentication. Choose **Identity file** to use an admitted private key.

Save a new machine once before setting up a key with a password. In **Edit hardware**, choose **Set up SSH key with password**, enter the one-time password, and select **Set up SSH key**. CloudX creates a dedicated Ed25519 identity, installs its public key with `ssh-copy-id`, and verifies key-only login. The password authorizes installation; it is not used to derive the key. After success, select **Save hardware** to use the verified identity. The private key stays on the CloudX host with owner-only permissions, under `secrets/hardware-ssh` in its data directory. This directory must be within the allowed roots.

New passwords are kept only in host-process memory, expire after 15 minutes, and are never written to the config secret file. Finishing a known key setup discards its temporary password. Restart loses temporary passwords. Existing saved login passwords remain readable until explicitly replaced. Saving key authentication removes the old password when no other item, acquired reservation, or unfinished hardware operation can still need it. The editor reports retained passwords and removal failures. It never displays a saved password.

No known-hosts path is required. SSH uses the host account's normal known-hosts files, saves a new host key on first connection, and rejects a changed key. Explicit file overrides still require an admitted regular file and strict checking.

## Edit and test SSH connections

Select a machine and choose **Edit hardware** to change its host or IP address, port, username, or authentication. An existing password-authenticated machine can use its saved password for key setup when the password field is blank. Entering a replacement stages a one-time password instead of saving a new login password. Complete key setup before saving password-mode connection edits.

For a saved machine, **Test connection** checks the current connection fields, including an unsaved IP address or replacement password. The test does not save the machine. Its result identifies the tested endpoint; changing the connection fields marks that result as outdated. Save a new machine before testing it. The test uses a temporary system-check hold and does not run reservation hooks or grant managed access. Connection edits and tests stay blocked while the resource is held. Use **Inspect hold** to inspect its owner and recovery state before releasing it.

Enabled SSH machines check login every 60 seconds by default. Change the interval in the editor, or disable **Enable automatic SSH login checks**. Checks pause while a physical alias is held, the machine is disabled, or local connection prerequisites are unavailable. **SSH login** reports the latest result and its freshness separately from reservation availability and custom statuses. A failed login can mean rejected authentication, an unreachable endpoint, or a host-key error; inspect the reason. It does not identify a wrong password by itself.

Login checks and custom status checks share time across the machine's physical aliases. The oldest due check runs first, so a short login interval does not prevent another alias's required status from becoming known. A socket connection error such as `ssh: connect to host blocked.example port 22: Permission denied` reports an unreachable server, rather than rejected credentials.

Login checks use bounded execution and close their local processes before clearing the check hold. An observed login failure with confirmed cleanup leaves the machine editable. Unconfirmed cleanup retains a recovery hold. A server restart clears the last login observation and preserves any unfinished check for recovery.

The separate **Register SSH key** action remains available under a user-owned active reservation before opening access. It installs current agent keys or a configured identity-file pair. It requires usable agent identities when no identity file is selected, even if ordinary host-user SSH can use a disk key. Registration does not change saved authentication. Use editor key setup when a password should install a dedicated key. `ssh-copy-id` skips keys that already work. A temporary registration password is discarded after the local operation and cleanup finish.

## Set statuses and hooks

In **Statuses & hooks**, bind a boolean, text, or enum definition to a manual value or host Bash command. Boolean commands use exit codes: zero means `true`, and any normal nonzero exit means `false`. Output is retained for diagnostics and does not set the boolean value. Text and enum commands must exit zero and print one JSON value of their declared type. Set freshness, scheduling, and an exact required value when it gates reservation; `false` is a valid requirement. Before reserve and On release run in their configured host directory with bounded output and a deadline. They receive JSON context on stdin.

New status commands and hooks default to `/` on the CloudX host. Keep this value, or choose an existing directory inside the server's allowed roots. CloudX validates it when saving and again before running. A rejected directory leaves the configuration editable. While a reservation or check holds the resource, **Inspect hold** opens its exact entry in Reservations, including its state and recovery reason.

For a boolean online check, use a bounded ping directly. For example, set a three-second script deadline and use:

```bash
ping -n -c 1 -W 1 -w 2 192.168.8.100
```

The [iputils documentation](https://github.com/iputils/iputils/blob/20240117/doc/ping.xml) defines the exit codes. A reply gives `true`; a normal nonzero exit gives `false`. Inspect the receipt's exit code and captured output for the reason. CloudX directory, launch, and output-limit errors remain errors; timeout, cancellation, and uncertain cleanup retain recovery holds.

This changes the earlier JSON-based boolean contract. A script that prints `false` but exits zero now reports `true`; return a nonzero exit code to report `false`.

## Resolve script credentials

Configure only the references a script needs. Reference `lab-token` resolves the server-startup environment variable `CLOUDX_HARDWARE_CREDENTIAL_LAB_TOKEN`. References normalize punctuation to underscores and letters to uppercase. Restart the server after changing its credential environment. Selected scripts receive the requested variables; captured script diagnostics redact their values. Missing references fail explicitly. Inventory and skills contain reference IDs rather than credential values.

## Use the AI workflow

Use this workflow for hardware registered with the Hardware plugin. If the user requests hardware that is not managed by the plugin, use ordinary SSH, UART, or host tools without registering it or obtaining a Hardware reservation. The Hardware helper is not required for that unmanaged access. Existing host controls and higher-priority instructions still apply.

When checking whether a target is managed, inspect the complete inventory and its known physical aliases. An availability-filtered list can omit a registered item. Disabled, held, ineligible, or unavailable hardware remains managed. A missing helper or failed lookup does not prove that a target is unmanaged. A denied reservation or unknown outcome does not authorize raw access to managed hardware.

New Codex, Claude, and Forge launches receive four system skills: `hardware-discover`, `hardware-reserve`, `hardware-access`, and `hardware-release`. The panel identifies existing executions that need deliberate relaunch before managed access. For registered hardware, an agent discovers candidates, reads notes, reserves an exact item revision, waits for an active claim, rereads notes, then opens managed access. Every mutation records a unique request ID. After a lost response, inspect that original receipt; do not start replacement work.

## Run and transfer

Use SSH Run script, Upload, or Download with explicit deadlines and output bounds. A no-overwrite upload requires the server’s SFTP hard-link extension and filesystem support. Failed transfers can leave a named remote staging directory for inspection. UART reads and writes bounded exact bytes with explicit line endings and RTS/DTR controls. Opening a UART can affect the attached board; use its documented procedure before sensitive work.

A connection failure proven to occur before dispatch keeps its original failed receipt. For a network outage during managed open, Hardware keeps the exact reservation and starts owner-scoped recovery. Rejected host keys, missing credentials, disabled endpoints and ownership conflicts require a specific operator action. Local client preparation failures with no remote dispatch leave the reservation usable for an explicit corrected request. If a legacy command or transfer has unknown effects, it stays held; closing access does not settle those effects.

## Continue work after an outage

Hardware and the active owning terminal show **Offline; waiting**, **Online; reconciling**, **Recovered; continued**, or **Needs your decision**. Recovery shows the node, original operation and failure, owner, last authenticated contact and next check. The owning agent can also run the helper's `context` command to read its exact claims and linked receipts. Browser closure does not stop the server-side checks.

Recovery checks use the acquired endpoint, configured credentials and unchanged host-key verification. They run under the held reservation and physical-resource lane. They do not compete with public connection tests or other aliases. At most two recovery checks run concurrently. Offline checks start after five seconds and increase to a five-minute maximum. One latest diagnostic replaces the previous observation; repeated outages do not create new request receipts or repeated history notifications. Progress is saved in Hardware state and restored after restart only while the same execution remains authorized.

For work that must survive an SSH disconnect, invoke the advertised `ssh.job` operation through managed access. For example, use this `input` with a unique outer request ID and the current reservation reference:

```json
{
  "script": "run-verified-experiment",
  "timeoutMs": 600000,
  "maxOutputBytes": 65536,
  "recovery": {
    "interrupted": "manual",
    "preparation": {
      "checkScript": "verify-model-cache",
      "prepareScript": "restore-verified-model-cache",
      "verifyScript": "verify-model-cache"
    }
  }
}
```

These are remote Bash scripts supplied by the owning workflow. Replace the example commands with its verified preparation. A zero check skips preparation. A nonzero check runs preparation and then verification; both must exit zero before the workload starts. A verified failure saves its stage result and stops the logical job. The operator can approve one new attempt of the same declared preparation after repair. That attempt uses a distinct durable identity, rechecks the cache and still requires successful verification before workload dispatch. The original failure remains retained; this approval covers only the already-declared work. At most eight new preparation attempts are allowed; after that limit, inspect the evidence and use the manual abandonment path. A boot change between verification and dispatch stops continuation for a scoped decision. Retrying that scope rechecks the declared preparation on the new boot.

`ssh.job` requires Linux procfs, a stable `/etc/machine-id`, `/usr/bin/python3`, and private writable state in the remote account's `~/.local/state/cloudx/hardware-jobs`. The job binds its request, reservation generation, script digest, machine and boot to a durable launch receipt. A detached runner bounds output and enforces the original remote deadline. A running job reconnects to the same runner identity and output. A completed job requires its atomic completion receipt and matching output digests. A bare PID, missing output or an output file does not establish completion. Do not use the managed script to start independent detached work.

Use `interrupted: "restart_once"` only when repeating the workload after a verified boot interruption is safe despite prior file writes and external effects. A new boot does not reverse those effects. Hardware records one distinct restart identity and reruns only the declared check/preparation/verification before that restart. An interrupted restart requires a decision. Verified completed reports are consumed without replaying the workload. This recovery does not restore a model cache unless the workflow declared its preparation.

Up to 32 already-declared jobs can wait on one reservation. Legacy `ssh.exec` and file transfers are not replayed or inferred successful. A verified nonzero workload exit saves its result and waiting-work barrier atomically. Only an exact approval of the listed queued operations can continue them; the failed workload is not replayed. The remote store keeps at most 128 job directories and bounded output; capacity exhaustion reports a specific decision. Preserve or remove reviewed remote receipts before submitting more jobs. No automatic deletion discards uncertain evidence.

Original unknown receipts remain unknown. Their `reconciliation` field carries later verified evidence and result. An operator can explicitly acknowledge the possible effects of one named operation and abandon it without claiming success. The approval names the exact generation, hold revision, blocker and already-declared waiting job IDs. It authorizes only that listed continuation despite the abandoned predecessor. Local cleanup and the original live owner are rechecked before continuation. Other unknown operations need separate decisions. Manual force release remains available when ownership, cleanup or evidence cannot support continuation.

## Release and recover

Close access and release after the task, including known failure. Reservations permit broad task work; follow notes such as Do not reboot. Notes are agent guidance. Agents must release explicitly when done; an idle tab, completed turn, lost heartbeat, browser disconnect, or server detach does not release a reservation.

Closing the owning AI tab revokes its claims, including claims from earlier executions of that tab. CloudX cancels managed work, closes access, and runs any pending release hook. Successful cleanup clears the lock even when an earlier operation had an unknown outcome; that operation's receipt and history remain available. Failed or unconfirmed cleanup leaves a recovery hold for manual release. Forge workers retain their separate attempt lifecycle.

The Reservations view shows the owner tab's title and available workspace, plus the exact owner and generation in its details. **Open owner** reveals that existing tab, including a tab outside the current workspace or pane. It does not start a replacement execution. A missing tab is unavailable. Reopening a closed tab requires a new reservation and remains blocked while another owner holds the hardware.

The user can release a hold manually. Force release requires the current hold revision, a reason, and acknowledgement when external activity remains unresolved. A replacement execution cannot inherit the old claim.

## Recover unavailable storage

A failed Hardware save closes admission. Freeing disk space or refreshing the panel does not reopen it. **Hardware storage recovery** stays available above the disabled operational controls. It shows the original errno when available, the failed persistence phase, and the durability boundary. `unchanged` means the failed write did not replace the state file; `unconfirmed` means durability was not confirmed; `confirmed` means the file and directory sync completed before a later failure. A replaced file can differ from the last confirmed in-memory view.

If an open panel receives unavailable state with a lower revision after a server restart, it labels the retained inventory for inspection and disables operations. Recovery controls use the new readiness. After recovery, the panel installs the new confirmed inventory before enabling operations.

Use **Inspect diagnostics** or **Download evidence** before repair. The export includes the last in-memory inventory, exact reservation generations, request identities, outcomes, history, and storage diagnostics. It does not export unreadable source bytes. Preserve the host files separately. These operator actions remain available when startup cannot read Hardware state; an empty unavailable view does not authorize hardware use.

On the CloudX host, identify the configured `CLOUDX_DATA_DIR`. Preserve its `hardware` directory and service journal. Inspect `journalctl --user -u cloudx.service -n 100 --no-pager`. Check available bytes, inodes, filesystem write access, and directory permissions. Repair the reported condition. If another service owns the writer lease, identify and stop that duplicate process. Do not delete `state.json` or `.writer-lock`. For corrupt state, stop CloudX and preserve the original files before reviewed repair. Do not substitute empty state or roll back reservation generations, request receipts, or history.

After repair, select **Reconcile storage**. Only the operator can run this action. It requires the exclusive writer lease, readable valid state, settled local tasks, and a successful durable save. It does not replay operations or hooks. It retains reservations and unknown activity. An idle connection still owned by this process can remain known; a missing or superseded handle remains uncertain. Inspect the current exact generation before release. Unknown activity requires its exact scoped recovery decision or the manual Force release path; storage reconciliation alone does not acknowledge it.

Startup must also discard interrupted SSH registration passwords from the legacy secret file before Hardware admits effects. This cleanup runs under the Hardware writer lease. If it fails, diagnostics and recovery remain available. Repair storage and permissions for `secrets/config-secrets.json`, then select **Reconcile storage** to finish the pending cleanup. A later reconciliation in the same process preserves newly staged in-memory passwords after startup cleanup has succeeded.

When Hardware initialization fails, a failure to save a restored agent's Hardware locator also leaves the server and recovery routes available. Hardware admission stays closed. Hardware reconciliation does not reconnect the failed agent tab. After host repair, use the tab's **Check connection** action to prepare its execution context and verify terminal ownership.

If reconciliation fails, admission stays closed and diagnostics remain available. Repair the reported condition before another explicit attempt. If host repair requires restarting the service, use `systemctl --user restart cloudx.service`, then confirm Hardware readiness and inspect retained holds. Unrepairable storage, a competing writer, corrupt authority, or unsettled local work can prevent recovery. Force release cannot bypass these conditions or a failed durable save.

## Inspect retained outcomes

Completed output and history have default bounds of 30 days and 10,000 entries; completed result payloads also share a 16 MiB budget. The panel shows applied retention settings and explicitly marks pruned output. Live and unknown receipt identities remain retained. Reconciled result output follows the completed-output budget while its original uncertainty and reconciliation proof remain available. Settled job source and preparation input are removed from local Hardware state. The compact request identity and terminal outcome remain available so pruning cannot replay an old operation.

Hardware returns `CAPACITY_EXCEEDED` at 100,000 retained requests or when new work would consume space needed for saved outcomes or cleanup. Receipt inspection remains available. If ordinary cleanup cannot fit, automatic owner cleanup leaves a recovery hold. Inspect the hold and use Force release with explicit acknowledgement of unresolved activity. The store retains old request identities, including across restart; this version has no identity archival command.
