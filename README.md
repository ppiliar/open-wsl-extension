# Open Remote - WSL

![Open Remote WSL](https://raw.githubusercontent.com/jeanp413/open-remote-wsl/master/docs/images/open-remote-wsl.gif)

Open any folder in the Windows Subsystem for Linux (WSL) from VSCodium and compatible VS Code forks.

## Supported Platforms

- Windows 11 with WSL 2
- Windows 10 (May 2021 Update / 21H1 or newer) with WSL 2

## Requirements

- `wget` or `curl` installed in the WSL distro (to download the remote extension host server archive)
- `flock` (included in `util-linux` on standard Linux distros) for safe concurrent window startup

## Architecture Highlights

- **Multi-window-safe server lifecycle:** Server installation and startup are serialized per commit with `flock`, and the remote server is launched as a detached daemon (`setsid`/`nohup`) with no window-bound keep-alive loop — closing the first window will not kill other open WSL windows.
- **Sleep/hibernate recovery:** Uses `ManagedResolvedAuthority` over a `wsl.exe` stdio bridge (powered by the remote server's bundled `node` binary) instead of relying on fragile Windows ↔ WSL2 `127.0.0.1` port forwarding, with active server liveness probes and automatic reconnect on wake.

## Proposed API Enablement

This extension uses VS Code's `resolvers` and `contribViewsRemote` proposed APIs.

- **VSCodium (1.82+):** `jeanp413.open-remote-wsl` is allowlisted automatically; no manual configuration is required.
- **Other VS Code forks:** Either allowlist `jeanp413.open-remote-wsl` in your editor's `product.json` under `extensionEnabledApiProposals`, or enable it in `argv.json` via `Preferences: Configure Runtime Arguments`:

```json
{
    "enable-proposed-api": [
        "jeanp413.open-remote-wsl"
    ]
}
```

## Configuration

- `remote.WSL.serverDownloadUrlTemplate`: Override the remote extension host (`reh`) server tarball URL template (`${quality}`, `${version}`, `${commit}`, `${os}`, `${arch}`, `${release}`). Useful for custom VS Code forks whose `product.json` does not define `serverDownloadUrlTemplate`.

## Commands

- **Remote-WSL: Connect to WSL** / **Connect using Distro...**: Open the default or selected WSL distro in the current or a new window.
- **Remote-WSL: Restart Remote Server**: Cleanly stops the running remote server for the active or selected WSL distro (and reloads the current window if connected to it).
- **Remote-WSL: Show Log**: Open the `Remote - WSL` output channel (adjust verbosity via the Output panel gear icon or `Developer: Set Log Level...`).
