# Open WSL

![Open WSL](https://raw.githubusercontent.com/ppiliar/open-wsl-extension/main/docs/images/open-wsl.gif)

Open any folder in the Windows Subsystem for Linux (WSL) from VSCodium and compatible VS Code forks.

## Why Open WSL?

- **Multi-window safe:** Closing one WSL window never disrupts your other open windows.
- **Sleep & hibernate recovery:** Your WSL window reconnects automatically after your PC wakes up.
- **Restart Remote Server command:** Restart a distro's remote server in one click, without shutting down all of WSL.

## Supported Platforms

- Windows 11 with WSL 2
- Windows 10 (May 2021 Update / 21H1 or newer) with WSL 2

## Requirements

- `wget` or `curl` installed in the WSL distro (to download the remote extension host server archive)
- `flock` (included in `util-linux` on standard Linux distros) for safe concurrent window startup

## Proposed API Enablement

This extension uses VS Code's `resolvers` and `contribViewsRemote` proposed APIs.

> **Note:** If you previously used `jeanp413.open-remote-wsl`, uninstall it first so only one extension registers the `wsl` remote authority.

Enable `ppiliar.open-wsl` in `argv.json` via `Preferences: Configure Runtime Arguments` (then fully restart your editor), or allowlist it in your editor's `product.json` under `extensionEnabledApiProposals`:

```json
{
    "enable-proposed-api": [
        "ppiliar.open-wsl"
    ]
}
```

## Configuration

- `remote.WSL.serverDownloadUrlTemplate`: Override the remote extension host (`reh`) server tarball URL template (`${quality}`, `${version}`, `${commit}`, `${os}`, `${arch}`, `${release}`). Useful for custom VS Code forks whose `product.json` does not define `serverDownloadUrlTemplate`.

## Commands

- **Open WSL: Connect to WSL** / **Connect to WSL using Distro...**: Open the default or selected WSL distro in the current or a new window.
- **Open WSL: Restart Remote Server**: Cleanly stops the running remote server for the active or selected WSL distro (and reloads the current window if connected to it).
- **Open WSL: Show Log**: Open the `Open WSL` output channel (adjust verbosity via the Output panel gear icon or `Developer: Set Log Level...`).

## Credits

Open WSL is a fork of [jeanp413/open-remote-wsl](https://github.com/jeanp413/open-remote-wsl) (`v0.0.5`, MIT License), built to address multi-window lifecycle issues and Windows sleep/hibernate recovery. See [LICENSE.txt](LICENSE.txt) for license details.
