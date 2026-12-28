# PostShelf Server operations (test builds)

Use matching Server and extension builds, Node.js 24 or later, a separate Chrome profile and fictional data.
Run commands from the extracted Server package. Replace DIR with an absolute private data directory and DB
with the absolute path to library.sqlite inside DIR. Quote paths containing spaces. Use mode 0700 on POSIX
or restrict access to your account on Windows. Do not repeat init on a configured directory.
Run node server/cli.mjs help ja for Japanese instructions.

## Connect and register

1. On the same computer use http://127.0.0.1:17323 and run the following commands.
   For another computer, configure Tailscale Serve to forward to that loopback address. Append
   17323 https://sample.example.ts.net to init, replacing the example with your actual Serve hostname.
   Select that same HTTPS address in Chrome. Do not use a remote IP or public forwarding.

```sh
node server/cli.mjs init DIR
node server/cli.mjs install DIR
node server/cli.mjs status DIR
node server/cli.mjs diagnose DIR
```

2. Open the endpoint in extension settings. Pause local saves, reload and reopen settings.
   If the browser already holds posts, stop and complete migration verification first. Never overwrite that profile.
   Use accounts to find your fixed ID. Only for a new account, replace sample_a with your verified handle and run register.

```sh
node server/db.mjs accounts DB
node server/db.mjs register DB sample_a --confirm
```

3. In an interactive terminal replace ID with the fixed ID and ORIGIN with the chrome-extension:// origin
   shown in settings. This example grants one day of reading, saving and filing. For read-only access use read.

```sh
node server/cli.mjs issue DIR sample_pc browser ID read,save,classify ORIGIN 1 --confirm
```

   Within five minutes enter sample_pc, the fixed ID and the code value. Allow only the selected host.
   Compare counts and generation before confirming. Reload X tabs and check sync in the manager.
   Keep codes, tokens and device lists private.

## Revoke, register again and diagnose

```sh
node server/cli.mjs devices DIR
node server/cli.mjs revoke DIR DEVICE_ID --confirm
```

Use the registration ID for DEVICE_ID. Revoke a lost device immediately. After expiry or revocation, keep
the local copy, check pending operations and conflicts, and forget only the old registration in settings.
Issue a fresh code for the same fixed ID, register again and resolve outstanding changes after sync.
For 401 check registration and X account, for 403 check grants, for 409 check versions, generation and conflicts.

The offline diagnose command checks configuration (local or serve), database (ok), service (running when
installed and started) and backupWarning. If stopped use start DIR, if not-installed use install DIR.
For unknown or unavailable check the OS registration, permissions, storage and free space.
If backupWarning is true, inspect node server/cli.mjs backup-status DIR privately. Diagnostics alone cannot
confirm connectivity or successful backups. Check both versions, the endpoint, Chrome host permission and Serve target.
Version identifies the CLI you ran. If runtimeMatches is false, update the installed copy. Null means not installed.
On Windows running refers to the supervisor, even while retrying. If unavailable, stop the task with stop DIR,
run node server/cli.mjs serve DIR privately to see startup errors and press Ctrl+C before using start DIR.

## Update, recover on another computer or remove

Stop new writes, collection and MCP on all devices. Resolve pending operations and conflicts. Abort if any
device is unverified. Prepare separate private directories BACKUPS and DEST outside the data directory.
Backups are unencrypted. Keep a protected copy of each completed backup directory, including daily backups,
on another machine or external drive. A copy on the same disk cannot protect against disk failure.

```sh
node server/cli.mjs stop DIR
node server/db.mjs backup DB BACKUPS --report
```

Check image and missing counts. A null missing count means no image index. Stop on unexpected results.
To update, run uninstall DIR with the old build, then diagnose DIR with the new one. Only for migration-required
run node server/db.mjs migrate DB BACKUPS. Run install DIR with the new build and update the extension too.

If an update fails, stop the new service. Restore the pre-update backup to a different location with the
matching older build. Never open an upgraded database directly with an older build.
If the original PC is unavailable, isolate it from the network and prevent automatic startup. Use the latest
complete backup you can verify. Later changes are absent. Preserve device copies and pending operations.
Remove the old service offline before reconnecting the old PC. Do not replay changes until reconciled.

For a planned recovery, uninstall the old service and securely transfer the entire directory containing snapshot.sqlite
to the new machine. Backups are unencrypted. Use the absolute path of that directory as SNAPSHOT.

```sh
node server/db.mjs restore SNAPSHOT DEST
```

Use the parent directory of the returned library.sqlite as the new DIR. Repeat init and install.
Restore creates a new generation. For remote access remove the old dedicated Serve rule, configure Serve on
the new PC and append 17323 and the new HTTPS URL to init DIR. A changed endpoint requires a fresh, empty
Chrome profile on each device. Keep old profiles. Register against the new URL. For the same endpoint,
check and record pending operations and conflicts, then forget all old registrations before joining the restored generation.
Check fixed IDs with accounts and issue fresh registrations for all
browsers and any MCP clients. Verify counts, images and sync. Configure daily backups again if required,
for example node server/cli.mjs backup-set DIR BACKUPS 7 2048 --confirm for seven generations and a 2048 MiB reserve.
Do not overwrite an old browser copy. Returning to local storage requires a separate verified rollback. Migration from an existing browser and
rollback to local storage currently require the Japanese guide docs/SERVER_MIGRATION.md.

```sh
node server/cli.mjs uninstall DIR
```

For removal, revoke registrations first and forget them in Chrome. After uninstall, status should return
not-installed. The database, images, backups, archived runtime and device copies remain. Keep them until
recovery has been verified. Remove only the dedicated Serve forwarding rule, preserving unrelated services.
