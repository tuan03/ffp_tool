# Windows Agent connection UI

Normal Windows startup presents a connection form before starting the worker.
It accepts an HTTP(S) server origin, display name and 1–16 concurrent inputs.
Fresh packages suggest `https://ffp.b6-team.com` and one concurrent input. Existing configuration values are
preserved. Auto-connect is opt-in; no completed connection is claimed until the
existing worker protocol receives and reconciles `hello_ack`.

Preferences are atomically saved to `%LOCALAPPDATA%/FFP Amazon Crawler/connection.json`.
A stable per-server copy lives in `connections/<server-scope>.json`. Each running
agent binds its restart/update configuration to that copy, so selecting another
server does not redirect an existing agent's updater or reconnect flow.
A packaged agent uses that user-scoped file before its adjacent `agent.json`.
On first use, it imports portable configuration without modifying the original.
Explicit `--config`, console mode and update/rollback/installer checks remain supported.
Explicit `--config ... --start-minimized` remains a background launch, so an updater
can reconnect the safely paused agent without interrupting its recovery flow.
`AMAZON_COORDINATOR_URL` continues to override the selected origin and is disclosed
in the form. Proxy and relative data paths retain their original absolute location.

Starting with 5.3.21, the Windows Agent ships public certificate authorities and
also loads the machine's trust store for HTTPS and secure WebSockets. Administrators
can specify their own trust store with `SSL_CERT_FILE` or `SSL_CERT_DIR`.

If an older Agent cannot reach the update service, exit it from the system tray,
download the Windows ZIP from Distributed Crawler in a browser, extract it into
a new folder and start `FFPAmazonCrawlerAgent.exe`. An ordinary desktop launch
detects the former public address `https://ffp.b6-team.site` and offers the new
address even when auto-connect was enabled. Select **Kết nối** to save the change.
An existing profile for the new address is reused. In Agent Key mode, a first
connection to the new address requires a key for that address. Work waiting
to be uploaded to the previous address stays in its own local database.

Advanced settings edit thread limits, browser limits, headless mode and an optional
proxy configuration file. Server-managed settings can override these limits; the
dashboard distinguishes selected concurrency from applied concurrency. Existing
server configuration versions are not reset by local edits.

Agent Key enrollment requires HTTPS. Keys entered in the form use the existing
Windows user-scoped DPAPI credential store and are never written to JSON/logs.
Leaving the key blank reuses an enrolled credential for the same server.

**Disconnect / Settings** pauses admission on the worker event loop, then checks
active tasks, pending uploads/cancellations, recovering assignments and storage
health. Busy agents remain connected and display a reason; no task/outbox is deleted.
Idle agents stop before reopening the form. Changing server selects that server's
existing scoped data/identity instead of sharing the previous custom data directory.
Quarantined uploads remain in their old server's store; they do not block an otherwise
safe disconnect. A persisted pause is preserved after reconnecting.

The dashboard has Work, History and Settings tabs, grouped metrics and on-demand
task details. Closing its window still hides it to the system tray. Destructive
cleanup and update actions are placed under a secondary menu and retain safeguards.
