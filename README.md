# OSSM HereSphere Controller

**Community app by IOmat**

OSSM HereSphere Controller is a free Windows application that connects HereSphere directly to an OSSM through the device's native BLE Streaming mode and plays matching `.funscript` files without requiring Intiface, Buttplug, or MultiFunPlayer. It runs from source with Node.js.

This is an independent community project. It is not officially affiliated with Research & Desire.

## Main features

- Direct HereSphere timestamp reception over the local network.
- Direct BLE connection to a compatible OSSM using native Streaming mode.
- Automatic loading of a matching funscript from a user-selected repository.
- Recursive search inside repository subfolders.
- Optional one-off manual funscript loading.
- Automatic arming when HereSphere, the script, and the OSSM are ready.
- Automatic recovery when HereSphere is closed, restarted, or lost during a session.
- Timestamp outlier quarantine before any large clock jump is accepted.
- Pause and video-stop are handled separately: normal Pause holds position; closing/stopping the video triggers auto-park.
- Optional **Park on pause + gentle re-entry** mode for a controlled return after a pause.
- Intuitive minimum/maximum depth percentages mapped to the native R+D Depth/Stroke limits.
- `Reverse` direction option.
- Optional `Simplified R+D` mode.
- Adjustable motor limits, device buffer, and time offset.
- Optional diagnostic logs, disabled by default and capped automatically.
- Prevents the PC from sleeping while the application is running.
- French, English, Spanish, and Brazilian Portuguese interface.

## Requirements

- Windows 10 or Windows 11, 64-bit Intel/AMD PC.
- [Node.js](https://nodejs.org/) 22.12 or newer (the LTS version is recommended). npm is included with it.
- Internet access for the first launch, to download the dependencies.
- A working Bluetooth Low Energy adapter and Windows Bluetooth driver.
- A compatible OSSM exposing the native OSSM BLE Streaming service.
- HereSphere running on a device reachable from the PC on the same local network.
- HereSphere playback speed set to `1.000x`.
- Matching `.funscript` files for the videos you want to play.

### OSSM compatibility

Device discovery is based on the OSSM BLE service UUID, not only on the advertised device name. An OSSM running compatible firmware with the native Streaming service should appear in the device picker. Compatibility cannot be guaranteed for old firmware, custom firmware, clones, or devices that do not expose the expected OSSM service and characteristics.

## First session: recommended order

### 1. Get the software and run it

1. Install the LTS version of [Node.js](https://nodejs.org/) with its default options.
2. Download this repository: click **Code > Download ZIP** on GitHub and extract it, or clone it:

   ```powershell
   git clone https://github.com/xgh-333/ossm-heresphere-controller.git
   ```

3. In the project folder, double-click:

   ```text
   INSTALL_AND_RUN_SOURCE.bat
   ```

   It downloads the dependencies, checks the project, and starts the application. The first launch takes longer because Electron is downloaded.

For later launches, double-click `start.bat`. After updating the source code, run `INSTALL_AND_RUN_SOURCE.bat` again.

To use a terminal instead, open one in the project folder and run:

```powershell
npm.cmd install
npm.cmd run check
npm.cmd run start
```

### 2. Choose the interface language

On first launch, select French, English, Spanish, or Brazilian Portuguese. The choice is remembered and can be changed later from the top-right language selector.

### 3. Start HereSphere and establish the network connection

Start HereSphere and make sure the headset or playback device is on the same local network as the PC.

In HereSphere, the built-in **Timestamp Server** must be enabled before the controller can receive playback information.

1. Open **User Settings** in HereSphere.
2. Find **Timestamp Server**.
3. Set **Timestamp Server** to **ON**.
4. Keep the default TCP port **23554**.
5. Load a video in HereSphere.
6. Return to OSSM HereSphere Controller. Detection should happen automatically; otherwise click **Search now**.

If HereSphere is not detected even though the Timestamp Server is already enabled, toggle it **OFF**, then **ON** again, and click **Search now**. If necessary, completely restart HereSphere and retry.

For the Windows/PCVR version of HereSphere, HereSphere and the controller may run on the same PC. For a standalone headset, the headset and PC must be reachable on the same local network. Windows Firewall, VPNs, guest Wi-Fi, or client isolation can prevent detection.

The application automatically searches for HereSphere on TCP port `23554`. The last detected address is tried first on future launches. The detected IP address is visible under:

```text
Configuration > HereSphere connection
```

Use **Search now** to force a clean reconnection. The application reconnects automatically unless reconnection has been suspended.

If HereSphere closes or the headset disrupts the timestamp session, the controller keeps the OSSM BLE connection open but stops scheduling new movement commands. A command already transmitted to the OSSM is allowed to finish. The controller first retries the last working HereSphere address, then falls back to network discovery if necessary. No parking, alignment, catch-up movement, or motor-parameter rewrite is triggered merely by HereSphere reconnecting.

After a restored connection, two valid and coherent HereSphere timestamps are required before automatic motion can resume. A single timestamp jump greater than 800 ms is quarantined until the next timestamp confirms it. This confirmation normally lasts only one HereSphere timestamp interval.

### Alternative: follow PotPlayer instead of HereSphere

Open `Configuration > Video player` and choose **PotPlayer**. The choice is remembered. PotPlayer must run on the same PC; it needs no setup, and only one player is followed at a time.

- PotPlayer has no time server. A small helper (`src/main/potplayer-bridge.cs`), run by the Windows PowerShell included in Windows, reads its time, state, and file name. It never controls PotPlayer.
- Stopping or closing the video in PotPlayer triggers the same auto-park as leaving a HereSphere video. Closing PotPlayer itself stops motion without parking, like a lost HereSphere connection.
- PotPlayer does not report its playback speed. It is measured, so changing the speed away from `1.0x` takes about three seconds to disarm motion.
- If PotPlayer runs as administrator, Windows blocks the connection. Start it normally.

### 4. Select the funscript repository

Open:

```text
Configuration > Script folder > Choose folder
```

Select the folder that contains your `.funscript` collection. The application searches only inside that folder and its subfolders. The selected path is remembered.

For automatic matching, use the same base name for the video and script, for example:

```text
My Video.mp4
My Video.funscript
```

The application also supports the full video filename form:

```text
My Video.mp4.funscript
```

The full video filename match has priority. If multiple scripts with the same matching name are found, the application reports an ambiguity instead of choosing one silently.

### 5. Optional: load a script for this session only

To test a file outside the repository, use:

```text
Choose a funscript manually
```

This loads a one-off script for the current session. It does not replace or redefine the saved repository folder.

### 6. Connect the OSSM

Turn on the OSSM, then click:

```text
Connect OSSM
```

Choose the device in the Bluetooth picker. After connection, the application switches the device to native Streaming mode and applies the remembered limits.

Start with conservative speed, minimum depth, maximum depth, and acceleration values. Keep the red **STOP** button accessible and verify operation at low intensity before increasing any limit.

### 7. Check `Reverse`

`Reverse` changes the mapping between funscript positions and the physical OSSM direction:

```text
normal:   script 0 -> OSSM 0,   script 100 -> OSSM 100
reverse:  script 0 -> OSSM 100, script 100 -> OSSM 0
```

It does not modify the funscript file. Leave it enabled if the movement direction matches your setup. Toggle it if the machine moves opposite to the intended script direction.

#### Test mode

To check direction, depth, and limits before using a script, connect the OSSM and open `Configuration > Test mode`. Tick the box, then move the position slider and release it. Each release sends one position with the same command a script uses, so `Reverse` and the mechanical limits apply.

- Scripts and auto-park are stopped while test mode is on. After leaving it, use **Resume automation**.
- If the move time is too short for the current speed and acceleration limits, the firmware cuts the move short.
- **STOP** leaves test mode, but does not interrupt a move already sent.

### 8. Choose classic or `Simplified R+D` playback

Classic mode is the default and sends the complete action list. It is generally more faithful to scripts containing meaningful intermediate speed changes.

`Simplified R+D` keeps mainly direction changes and removes intermediate points along the same direction. It may improve fluidity with unusually dense or noisy scripts, but it can reduce some intentional detail.

For the scripts tested during development, classic mode was stable and often felt more faithful. Use `Simplified R+D` as an advanced compatibility option rather than a mandatory setting.

### 9. Set the usable depth range

The interface exposes the working range directly as percentages of the rail:

```text
Minimum depth: 20%
Maximum depth: 65%
Effective range: 20% – 65%
```

Internally, the controller converts these values to the native R+D depth and stroke settings. The firmware's formula changed in version 1.0.53:

- **1.0.53 and later:** stroke is a percentage of the depth, so 20%–65% is sent as depth 65, stroke 69.
- **Older versions:** some ranges cannot be reached exactly, so the closest range inside your limits is used. `Effective depth range` shows the result once the OSSM is connected.

The OSSM does not report its firmware version. Versions 1.0.49 to 1.0.52 look like newer ones and can go **past the maximum depth**: update them before use. Check the limits with test mode first.

The funscript itself remains unchanged. A script that uses its full 0–100 range is therefore expressed inside the depth range selected by the user. This is useful when the physical setup or toy only allows a smaller comfortable range.

### 10. Choose the pause behavior

By default, **Pause holds the current position**: the scheduler stops, pending movement is cleared, and the last command already transmitted is allowed to finish. No auto-park is generated by a normal Pause.

Optional mode:

```text
Park on pause + gentle re-entry
```

When enabled:

1. Pause remembers the last local maximum already passed in the funscript.
2. The OSSM auto-parks to the **bottom of the rail**. This park target is fixed and does not change with `Reverse`.
3. When Play is pressed, the video resumes immediately but the funscript remains temporarily suspended.
4. The arm moves slowly from the parked position toward the memorized script peak.
5. Once that target is reached, scheduling resumes from the **current** HereSphere timestamp. The part of the script that elapsed during the gentle re-entry is intentionally skipped.

The gentle re-entry speed is adjustable from 10 to 40 percent of rail per second. The existing OSSM speed and acceleration limits remain in force.

Closing or leaving the current video is different from Pause: when HereSphere reports that no video is loaded, the controller triggers the normal auto-park to the bottom of the rail.

### 11. Set the device buffer and time offset

The application uses the device buffer and time offset to compensate for transport and firmware latency.

A reasonable initial test value is:

```text
Time offset: 15 ms
```

Change only one synchronization setting at a time:

- If movement consistently feels late, increase the time offset in small 5 ms steps.
- If movement consistently feels early, decrease it in small 5 ms steps.

Do not use the time offset to compensate for isolated lags or physically impossible script segments.

### 12. Start playback

When all three conditions are ready, the application arms automatically:

- HereSphere connected and sending timestamps;
- a matching funscript loaded;
- OSSM connected.

Start the video in HereSphere. A normal Pause holds position unless **Park on pause + gentle re-entry** is enabled. Leaving/closing the video triggers auto-park. After a HereSphere restart, scheduling resumes only after the new session has supplied two coherent timestamps.

### 13. Stop immediately when required

Use the red **STOP** button to disable automatic motion immediately. Use **Resume automation** only after checking that the situation is safe.

## Diagnostic logs

Detailed diagnostic logs are disabled by default.

Enable them only when investigating a problem:

```text
Diagnostic > Record diagnostic logs
```

When enabled:

- log files are split at approximately 10 MB;
- total detailed log storage is capped at approximately 100 MB;
- older detailed logs are deleted automatically when the cap is exceeded;
- the log folder can be opened from the application;
- logs can be purged from the application.

A very small critical-error log may still be retained when detailed logs are disabled. The application does not intentionally upload logs or analytics. Logs remain on the local PC unless the user shares them manually.

## Safety

This software controls motorized hardware. Use it at your own risk.

- Test at low speed and limited depth range first.
- Keep the hardware emergency stop and the application's red **STOP** button accessible.
- Do not use the machine unattended.
- Confirm that the script, direction, limits, and physical setup are correct before use.
- Stop immediately if motion becomes unexpected, painful, unstable, or mechanically abnormal.

## Known limitations

- Windows x64 only.
- The default Electron icon is used.
- HereSphere playback rates other than `1.000x` are not supported.
- Bluetooth and firmware behavior can vary between PCs and OSSM firmware versions.
- Extremely fast full-stroke script segments may exceed the physical capability of the machine even when every command is transmitted correctly.
- Automatic network discovery still uses the fixed HereSphere timestamp port `23554`.

## Troubleshooting

### The application does not start

- If `npm.cmd` is not recognized, install Node.js, then open a new window and try again.
- If Electron is missing or failed to install, check the internet connection and run `INSTALL_AND_RUN_SOURCE.bat` again.

### HereSphere is not detected

- Confirm that the PC and HereSphere device are on the same local network.
- Confirm that HereSphere is running.
- In HereSphere, confirm `User Settings > Timestamp Server > ON`.
- Use **Search now**.
- Check Windows Firewall if prompted.
- Avoid guest Wi-Fi or client-isolated networks that block communication between devices.

### HereSphere was closed or restarted during playback

- Leave the OSSM connected; the controller should recover the HereSphere session automatically.
- The current OSSM command may finish, but no new movement command is generated while HereSphere is unavailable.
- Wait for the status to return to **Connected** and for two coherent timestamps to be received.
- Use **Search now** to force an immediate clean reconnection if automatic recovery does not complete.
- A transport that remains open but sends no timestamp is cleaned up automatically after five minutes.

### The funscript is not found

- Confirm that the correct repository folder is selected.
- Click **Refresh** after adding or renaming scripts.
- Confirm that the video and funscript base names match.
- Check for duplicate matching filenames in different subfolders.
- Load the file manually to test it.

### The OSSM is not shown

- Confirm that Bluetooth is enabled.
- Confirm that the OSSM is powered on and not already connected to another application or device.
- Close other OSSM, Intiface, or Bluetooth-control applications.
- Confirm that the firmware exposes the native OSSM BLE service.
- Restart Bluetooth or power-cycle the OSSM if necessary.

### Pause or auto-park does not behave as expected

- With **Park on pause + gentle re-entry** disabled, Pause should hold position and must not auto-park.
- With the option enabled, Pause should auto-park to the bottom of the rail, regardless of `Reverse`.
- Leaving or closing the video should auto-park even when the pause option is disabled.
- If gentle re-entry is enabled, Play resumes the video immediately but the funscript remains suspended until the re-entry target is reached.

### Motion feels reversed

Toggle `Reverse`. The setting is remembered.

### Motion feels consistently early or late

Adjust the time offset in 5 ms steps. Keep the same script and other settings while comparing.

### A problem needs investigation

Enable diagnostic logs before reproducing the issue, then use **Open log folder** and share the generated files with the developer or community support contact.

## Credits

Created by **IOmat** for the OSSM community.

The application uses the native OSSM Streaming approach and a funscript scheduling model based on public work and reference behavior published by **Research & Desire**. Research & Desire, OSSM, HereSphere, and other product names remain the property of their respective owners.

This is an independent community project and is not officially affiliated with or endorsed by Research & Desire or HereSphere.

See [NOTICE.md](NOTICE.md) and [NO_LICENSE.md](NO_LICENSE.md) before redistributing, repackaging, modifying, or selling this project.

## Source code

The complete Electron source code is included in this repository. The dependency tree is locked by `package-lock.json`.

See:

- [SECURITY.md](SECURITY.md) for reporting information;
- [CORE_FREEZE_RECORD.txt](CORE_FREEZE_RECORD.txt) for the frozen motor-core hashes;
- [NOTICE.md](NOTICE.md) for project acknowledgements;
- [NO_LICENSE.md](NO_LICENSE.md) for the current redistribution terms.
