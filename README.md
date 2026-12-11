# IAP Tunnel

A small desktop app that opens and manages [Google Cloud IAP TCP tunnels](https://cloud.google.com/iap/docs/using-tcp-forwarding)
with one click. Point it at a bastion VM (or a VM port directly) and reach private databases, Redis,
Elasticsearch or any TCP service on `localhost`, without keeping a pile of `gcloud compute ssh ... -L ...`
commands in your shell history.

It is a thin, careful wrapper around the `gcloud` CLI: no credentials are stored or handled by the app.

![IAP Tunnel main window](docs/screenshots/main.png)

<sub>Screenshots use demo data (fake projects and hosts).</sub>

## Features

- **One-click tunnels**: define a tunnel once, then Open / Stop it from a list grouped by environment.
- **Two modes**: SSH port-forward through a bastion (`gcloud compute ssh --tunnel-through-iap … -L`), or
  direct to a VM port (`gcloud compute start-iap-tunnel`).
- **Add / edit / duplicate / delete** tunnels in the app. No config files to hand-edit (but you can).
- **Auto-reconnect** with back-off when a tunnel drops, plus tighter SSH keep-alives.
- **Real health checks**: every 30 s the app talks to the far end through the tunnel (PostgreSQL SSLRequest,
  Redis `PING`, MySQL greeting, Elasticsearch `GET /`, or "stays open" for other TCP) and shows the round-trip
  latency. A tunnel whose process is alive but dead in practice is restarted after 3 failed checks.
- **Discovery from GCP**: "Find my projects" / "Find VMs in project" fill the editor from `gcloud`; picking a VM
  fills its zone.
- **Activity log**: every open (with its reason), drop, restore, failure, idle/auto close and close (with duration)
  is recorded locally in `audit.jsonl`, with a built-in viewer and **CSV export**. Useful for production access reviews.
- **Auto-start and launch at login** for non-production tunnels.
- **Open in default client** (`postgresql://`, `mysql://`, `redis://`, `mongodb://`) for a running tunnel.
- **Friendly errors**: recognises not-logged-in, missing IAP permission, firewall and "Network is unreachable"
  failures and tells you what to do. Full gcloud output is one click away (View log).
- **Auto local port**: leave the local port empty and the app picks a free one.
- **Production guard**: mark a tunnel as production and the app asks for a **reason** (ticket ID, purpose) before
  opening it; the reason is saved in the activity log. Add an **idle timeout** (close after N minutes without
  traffic) and/or a hard **auto-close timer** so forgotten prod tunnels don't stay open.
- **Live connection stats**: a small built-in TCP proxy shows open connections and bytes transferred, and keeps
  your local port stable across reconnects. (gcloud itself listens on a private internal port.)
- **Group actions**: start or stop every tunnel in a group.
- **Menu-bar / tray item** with the number of open tunnels and quick Stop. Closing the window can keep tunnels running.
- **Desktop notifications** when a tunnel drops, is restored, or fails.
- **Copy** `localhost:port` or a connection URL (`postgresql://localhost:5446`, `redis://…`, …).
- **IPv4 workaround**: optional "Force IPv4" for the well-known `Errno 51 / Network is unreachable` failures that
  happen when IPv6 to `tunnel.cloudproxy.app` is broken (typical with VPNs such as Tailscale).
- **Import / export** your tunnel list as JSON to share with teammates.
- Search/filter, collapsible groups, uptime display, light and dark mode.

## Screenshots

| Add or edit a tunnel | Production reason prompt |
| --- | --- |
| ![Tunnel editor](docs/screenshots/editor.png) | ![Production reason prompt](docs/screenshots/prod-reason.png) |

| Activity log |
| --- |
| ![Activity log](docs/screenshots/activity.png) |

## Requirements

- [Google Cloud SDK](https://cloud.google.com/sdk/docs/install) (`gcloud`) installed and logged in
  (`gcloud auth login`, or use the Login button in the app).
- IAM: *IAP-secured Tunnel User* on the target, and SSH access to the bastion for `ssh-forward` mode.
- A firewall rule allowing IAP's range `35.235.240.0/20` to the VM port.
- Node.js 20+ to run from source. macOS is the primary target; Linux should work; Windows is untested.

## Run from source

```bash
npm install
npm start
```

Build an app bundle into `dist/`:

```bash
npm run dist        # macOS, Apple Silicon (local use)
npm run dist:mac    # macOS arm64 + x64
npm run dist:linux  # Linux x64
```

Tagging a version (`git tag v0.4.0 && git push --tags`) runs `.github/workflows/release.yml`, which builds the
macOS and Linux bundles and attaches them to a GitHub release.

The app is unsigned. On first launch right-click it and choose **Open**.

## Configuration

Tunnels live in a JSON file that is **never** part of this repository:

| OS | Location |
| --- | --- |
| macOS | `~/Library/Application Support/iap-tunnel/config.json` |
| Linux | `~/.config/iap-tunnel/config.json` |

The file is created with `0600` permissions. See [`examples/config.example.json`](examples/config.example.json)
for the format, or just use the in-app editor. Fields:

| Field | Meaning |
| --- | --- |
| `label`, `group` | Display name and the group it is listed under |
| `type` | `postgres`, `mysql`, `redis`, `mongodb`, `elasticsearch`, `other` (sets default port and URL scheme) |
| `mode` | `ssh-forward` (via bastion) or `iap-direct` (VM port) |
| `project`, `zone`, `instance` | GCP project ID, zone, and the VM (the bastion in `ssh-forward` mode) |
| `remoteHost`, `remotePort` | Target reachable *from the bastion* (`ssh-forward` only needs the host) |
| `localPort` | Port on your machine; `0` or empty picks a free one |
| `protected` | Ask for confirmation before opening |
| `idleStopMinutes` | Close after N minutes with no data transferred (`0` = never). Open but silent connections count as idle |
| `autoStopMinutes` | Close automatically after N minutes no matter what (`0` = never) |
| `autoStart` | Open when the app starts. Not allowed together with `protected` |

The activity log is `audit.jsonl` in the same folder (rotated at 1 MB). Logs from gcloud are written to `~/Library/Logs/IAP Tunnel/tunnel.log` (macOS) or the app's data folder.

## Security notes

- The app never sees your credentials; it runs `gcloud` as you.
- `gcloud` is started with an argument array, never through a shell. Every config value is validated against a
  strict pattern first, so a malicious imported config cannot inject extra `gcloud`/`ssh` options.
- The renderer is sandboxed with context isolation and a strict Content-Security-Policy; configs are rendered
  as text only.
- Tunnels listen on `localhost` only.
- Imported configs are untrusted data: review them before opening tunnels to production.

- The activity log is local to your machine and never uploaded. CSV exports neutralise spreadsheet formulas.

Please report security issues privately to the maintainers rather than in a public issue.

## Development

```bash
npm test      # unit tests (node:test), no Electron needed
npm run icon  # regenerate build/icon.png and icon.icns (macOS)
```

Layout: `src/core/` holds the testable logic (config validation, command building, the tunnel state machine,
failure diagnosis); `main.js` is the Electron glue; `renderer/` is the UI (plain HTML/CSS/JS, no framework).

## Contributing

Issues and pull requests are welcome, see [CONTRIBUTING.md](CONTRIBUTING.md). Ideas: Windows support
(`gcloud.cmd` handling, process-tree kill), macOS code signing and notarization, auto-update, shared team
configs, tunnel profiles.

## License

[MIT](LICENSE)
