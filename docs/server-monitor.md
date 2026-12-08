# Server monitor

Settings → System → **Server monitor** shows an owner or admin what the
server is doing: CPU, memory and disks, what each service uses, and the
memory each WhatsApp number's browser uses on a self-hosted OpenWA
gateway. It is read only: nothing on the screen can change the server.

It is **off until whoever runs the server switches it on**, in two steps:
install the collector, and name the workspace that may see it.

## What the screen shows

| Part             | What it is                                                                                                                                                                                                                                                                                           |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CPU              | Busy share of all cores now, and the core count.                                                                                                                                                                                                                                                     |
| Memory           | In use and total. "In use" is the total minus what the kernel says programs can still take, so file cache does not count.                                                                                                                                                                            |
| System disk      | Free space, with used and total under it. Keep 10 GB free: under 2 GB, numbers linked on an OpenWA gateway that shares the disk are logged out (`docs/openwa.md`).                                                                                                                                   |
| Uptime           | Since the server last started.                                                                                                                                                                                                                                                                       |
| Charts           | CPU (average and peak) and memory in use over the last 24 hours, one point every 5 minutes. A restart of the collector keeps them; a restart of the server empties them.                                                                                                                             |
| Storage          | Every volume the operator listed: used, total, free. A volume that does not answer (a network share that is down) says so.                                                                                                                                                                           |
| Services         | Each Docker container and each listed systemd service: memory (against its own limit when it has one) and CPU as a share of the whole server. The ones the app knows are named ("Database", "WhatsApp gateway", "This app"); the rest are listed under "Other containers".                           |
| WhatsApp numbers | The gateway's memory, and its processes and threads, against its limits; roughly how many more numbers fit; and one row per OpenWA number of the workspace: memory, processes and CPU of its browser, or "Not running". A number saved as linked that has no browser says "Linked, but not running". |

Numbers on Whapi or Meta run on the provider's servers and use no memory
here, so they are not listed. A browser on the gateway that belongs to no
number of the workspace (another workspace's number) is only counted, as
"Other numbers on this server".

The screen asks for new figures every 15 seconds while it is open. The
per-number figures are measured about once a minute; when they could not
be measured for more than three rounds, the card says how old they are.

## Who can see it

Two conditions, both checked by the server on every request:

1. The person is an **owner or admin** of their active workspace.
2. That workspace is listed in `SERVER_MONITOR_ACCOUNT_IDS`.

The second exists because the page shows the machine, not a workspace. One
server can hold several workspaces, and an admin of one of them is not the
person who runs the server. The list lives in the server's environment, so
no screen and no database row can change it. An admin of a workspace that
is not listed sees "The server monitor is not switched on for this
workspace" and the server tells them nothing else.

## Switching it on

### 1. Install the collector

The figures come from a small service on the host, not from the app: the
app never reads the process table, never runs a command and never talks to
Docker. The collector writes one file; the app reads it.

```bash
sudo cp scripts/systemd/wacrm-server-monitor.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now wacrm-server-monitor
```

The unit runs `scripts/server-monitor.mjs` from the app's folder
(`/home/ubuntu/wacrm` in the shipped file: if yours is elsewhere, change
`WorkingDirectory`, `ExecStart` and the three paths in `BindReadOnlyPaths`).
It needs Node 22.18 or newer and no npm package.

It runs as root inside a sandbox:

- no network at all, and a list of permitted system calls;
- a read-only file system apart from its own folder under `/run`;
- home folders replaced by empty ones, with only the program's own three
  paths put back. The app's `.env.local`, SSH keys and the gateway's folder
  are not there for it;
- one capability, `CAP_SYS_PTRACE`, because a number's exact memory is
  read from another user's `/proc/<pid>/smaps_rollup`. That capability is
  wider than this one use: its holder could also open another process's
  memory. The system calls that do so are refused and the program takes no
  input from outside, but it is the reason the collector must stay a
  program that only reads kernel files and writes one file.

Root keeps no way round file permissions there, so the program's files and
every folder above a listed volume must belong to root or be open to
everyone (the volume's own folder may be closed: only the folders above it
are passed through).

A mistake in the settings below stops the service and it stays stopped
(it does not restart every few seconds): fix the file, then
`sudo systemctl restart wacrm-server-monitor`. A restart keeps the charts;
a reboot of the server empties them.

Its settings are optional and go in `/etc/wacrm-server-monitor.env`:

| Setting                      | Default                            | Meaning                                                                                                                                                                                                                                                                        |
| ---------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `SERVER_MONITOR_FILE`        | `/run/wacrm-monitor/snapshot.json` | The file it writes. Set the same value for the app if you change it.                                                                                                                                                                                                           |
| `SERVER_MONITOR_INTERVAL_MS` | `15000`                            | How often it samples (5 s to 5 min).                                                                                                                                                                                                                                           |
| `SERVER_MONITOR_VOLUMES`     | `system:/`                         | The disks to show, as `key:path` pairs separated by commas. The screen has names for the keys `system`, `files`, `nas` and `backup`; any other key is shown as written. A path under `/home`, `/root` or `/run/user` cannot be listed: the service does not see those folders. |
| `SERVER_MONITOR_UNITS`       | `wacrm.service`                    | systemd services to list beside the containers, separated by commas.                                                                                                                                                                                                           |
| `SERVER_MONITOR_GATEWAY_DIR` | `/app/data/sessions`               | The folder that holds one `session-<id>` browser profile per number, as the gateway's own processes name it.                                                                                                                                                                   |

Example for a server with uploads on their own volume and a NAS share:

```
SERVER_MONITOR_VOLUMES=system:/,files:/opt/supabase/volumes/storage,nas:/mnt/nas-share
SERVER_MONITOR_UNITS=wacrm.service,wacrm-customer-docs.service,nginx.service
```

Check it: `systemctl status wacrm-server-monitor`, then
`sudo head -c 300 /run/wacrm-monitor/snapshot.json`.

If the app does not run as root, give its user read access to the file:
add `Group=<the app's group>` to the unit (the folder is created with mode
0750 and the file with 0640).

### 2. Name the workspace

In the app's environment (`.env.local`), then restart the app:

```
SERVER_MONITOR_ACCOUNT_IDS=<workspace id>[,<workspace id>...]
```

The workspace id is the `id` of its row in `accounts`.

## What the collector reads

| Figure                           | Source                                                                                                                                                                                     |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| CPU, cores, load, uptime, memory | `/proc/stat`, `/proc/loadavg`, `/proc/uptime`, `/proc/meminfo`                                                                                                                             |
| Volumes                          | `statfs` on each listed path. A network mount that hangs is reported as not answering and never holds up the rest.                                                                         |
| Containers                       | The control group of each Docker container (`/sys/fs/cgroup/system.slice/docker-<id>.scope`); its name from Docker's own `config.v2.json`.                                                 |
| Services                         | The control group of each listed unit.                                                                                                                                                     |
| WhatsApp numbers                 | Every process whose command line names a profile folder under the gateway's sessions folder: its proportional memory (`smaps_rollup`), threads and CPU time. Only the folder's id is kept. |

It never starts a process, opens a socket, or writes anything but the
snapshot file. The file holds numbers and short names only: no command
line, no path, no address.

## If something is wrong

| The screen says                                                            | Cause                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "The server monitor is not switched on for this workspace"                 | `SERVER_MONITOR_ACCOUNT_IDS` is unset, or does not list this workspace, or the app was not restarted after it changed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| "No figures yet"                                                           | The collector is not installed or not running, or the app cannot read its file (see `Group=` above), or the two disagree on `SERVER_MONITOR_FILE`. The app's log says `[server-monitor] the snapshot file was refused: <reason>` once when it found a file it would not accept.                                                                                                                                                                                                                                                                                                                                                                                                                      |
| "These figures are from ...: the collector has stopped"                    | The file exists but is old: `systemctl status wacrm-server-monitor`, `journalctl -u wacrm-server-monitor`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| A number shows "Not running"                                               | Its browser is not running on the gateway: the number is logged out and asleep, or the gateway is down.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| A number shows "Linked, but not running"                                   | The number is saved as linked, but no browser of it was measured: its browser has stopped, or the gateway is down or still starting. Or one of its processes has not answered for three measurements in a row, so its memory cannot be added up (the collector's log says `a read passed its deadline`). If a process of the gateway is not answering when the collector starts, every number reads like this until it does.                                                                                                                                                                                                                                                                         |
| "These figures were measured ... The numbers could not be measured since." | The per-number measurement is being held back: a process of the gateway itself has not answered for three measurements in a row, or six process reads are stuck at once (`process reads held back` in the collector's log). The rest of the page is current, and it ends by itself when the processes answer. If it lasts, look at the gateway (`docker ps`, its log).                                                                                                                                                                                                                                                                                                                               |
| "Other numbers on this server"                                             | Browsers that belong to no OpenWA number this workspace lists: another workspace's numbers, or a session the gateway still runs for a number that was removed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| A volume shows "Not answering"                                             | `statfs` on its path failed or took longer than 3 seconds, or the path is under `/home`, `/root` or `/run/user`, which the service cannot see. A share that has stopped answering holds one of the collector's 24 worker threads until it answers again. At most 6 threads may be held by volumes and 6 by process reads, and a healthy disk is still read meanwhile. If no sample completes for 5 intervals (at least 2 minutes) the collector ends itself and systemd starts it again (the kernel lets a killed program leave a dead NFS or CIFS share). Unmounting such a share can fail with "device is busy" while the collector waits on it: `sudo systemctl stop wacrm-server-monitor` first. |
