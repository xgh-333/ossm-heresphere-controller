# Running OSSM HereSphere from source

This repository contains the complete application source.

## Requirements

- Windows 10 or Windows 11, x64
- Node.js 22.12 or newer, with npm available in `PATH`
- Internet access during dependency installation and the first launch

## Verify the source tree

From a Command Prompt or PowerShell opened in the repository folder:

```powershell
npm.cmd run check
```

The expected result is:

```text
Project check V0.1.9 RC2: OK
```

The checker validates the expected project structure, timestamp safeguards, HereSphere session recovery, and BLE arbitration.

## Run from source

The convenience script is:

```text
INSTALL_AND_RUN_SOURCE.bat
```

Equivalent commands:

```powershell
npm.cmd install --no-audit --no-fund
npm.cmd run check
npm.cmd run start
```

## Source layout

```text
src/main/       Electron main process, HereSphere discovery/session recovery, settings and logs
src/renderer/   Interface, BLE control, scheduler and translations
scripts/        Project verification
package.json    Application metadata and scripts
package-lock.json  Exact dependency versions and integrity hashes
```
