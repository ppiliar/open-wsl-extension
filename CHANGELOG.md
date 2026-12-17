## 0.1.0

- Rebrand extension to **Open WSL** (`ppiliar.open-wsl`)
- Harden multi-window WSL server lifecycle using `flock` serialization and detached daemon startup (`setsid`/`nohup`)
- Switch transport to `ManagedResolvedAuthority` over a `wsl.exe` stdio bridge for Windows sleep/hibernate recovery
- Add **Open WSL: Restart Remote Server** command
- Add unit tests for `serverSetup` and `wslBridge`

## 0.0.4

- Fix port forwarding

## 0.0.1

- Initial release
