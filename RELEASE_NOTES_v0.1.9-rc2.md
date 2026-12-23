# OSSM HereSphere Controller v0.1.9 RC2

RC2 keeps the resilient HereSphere-session recovery and timestamp safeguards from RC1, and adds the pause/stop behavior requested after community testing.

## Pause and video-stop are now distinct

- A normal HereSphere **Pause** no longer auto-parks by default.
- On Pause, the scheduler stops, pending Streaming movement is discarded, and a command already transmitted is allowed to finish.
- The OSSM therefore holds the resulting position instead of being driven to an end of the rail.
- When HereSphere reports that the current video has been closed/unloaded (`no resource/path/identifier`, zero duration, non-playing state), the normal auto-park is triggered.
- Loading a new video while it is still paused does not cause movement.

## Auto-park target

- Auto-park now has one physical destination: the **bottom of the rail**.
- The park command always uses raw Streaming target `100`.
- `Reverse` continues to affect funscript playback, but it no longer changes the auto-park destination.

## Optional Park on pause + gentle re-entry

A new checkbox enables the previous park-on-pause concept with a safer resume behavior:

1. Pause records the last local maximum already passed in the funscript.
2. The OSSM parks to the bottom of the rail.
3. When Play is pressed, the video resumes immediately, but script scheduling remains suspended.
4. The arm moves slowly toward the memorized script target.
5. When that movement finishes, the scheduler seeks to the **current** HereSphere timestamp and resumes from there. Script motion that elapsed during re-entry is intentionally skipped.

The gentle re-entry speed is adjustable from 10 to 40 percent of rail per second. The existing firmware speed and acceleration limits remain in force.

If no previous local maximum exists, the theoretical script position at the pause timestamp is used as the fallback re-entry target.

## Intuitive depth-range controls

The previous user-facing `Maximum Stroke` / `Maximum Depth` pair is replaced by:

- **Minimum depth (%)**
- **Maximum depth (%)**
- visible **Effective depth range**

The controller converts these values to the native R+D firmware parameters without rewriting the funscript:

```text
Max Depth = Maximum depth
Max Stroke = Maximum depth - Minimum depth
```

Example:

```text
Minimum depth = 20%
Maximum depth = 65%
=> set:depth:65
=> set:stroke:45
```

## HereSphere recovery retained

- Direct reconnection to the last working HereSphere address.
- Discovery fallback if direct reconnection fails.
- Five-minute silent-socket cleanup.
- OSSM BLE connection preserved while HereSphere is unavailable.
- No `go:streaming`, parameter rewrite, parking, alignment, or catch-up command is generated merely by HereSphere loss/reconnection.
- Two coherent timestamps are required before a new HereSphere session can drive motion.

## Timestamp safeguards retained

- Invalid timestamp fields are rejected rather than coerced to zero.
- Any jump of 800 ms or more is quarantined for one additional timestamp.
- A coherent second timestamp confirms a seek; a return to the old timeline resumes immediately.

## Documentation

The README now explicitly explains how to enable the HereSphere Timestamp Server before first connection.
