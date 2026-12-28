# UK AQ livestream runbook

Everything here runs on the capture Mac. The same files work for TEST and LIVE. The differences are in the Git-ignored `.env` file of each website checkout, under names starting `UK_AQ_LIVESTREAM_`.

| File | Purpose |
| --- | --- |
| `publish.py` | Copies the page to a release folder and reloads capture. |
| `serve_candidate.py` | Serves the published release and the data proxy on a loopback port. |
| `capture.py` | Captures the page in Chrome and sends it to FFmpeg. |
| `livestream_config.py` | Reads and checks the settings for all three. |
| `env.example` | Example settings, without real values. |

**Never display FFmpeg's arguments.** The stream key is one of them, so do not use `ps` with arguments, Activity Monitor's process details or similar while streaming. Keep the key out of shell history, filenames, logs and every tracked file. Its only stored copy belongs in `.env`.

## Set up once

1. Keep the Python virtual environment outside Dropbox. Capture needs Python 3.11 or later and Playwright. Google Chrome, FFmpeg and `node` must also be installed, with `node` on `PATH`. Publishing and the page server only need Python 3.9 or later.
2. Add the settings in `env.example` to the website checkout's `.env` and fill in every `<...>` value. Use a separate control directory, release directory and port for each environment.
3. Set `UK_AQ_LIVESTREAM_STREAM_KEY` in `.env` to use the same YouTube stream key each time. If it is absent or empty, capture asks for the key at start.

Run every command from the website checkout. The commands use that checkout's `.env`. For the capture commands, set this first:

```bash
python="<virtual environment>/bin/python"
```

`.env` holds secrets and syncs through Dropbox. The page server refuses any path containing a segment that starts with a dot, and `publish.py` never copies `.env`, so neither can expose it. `scripts/uk_aq_sync_github_secrets.sh` skips every `UK_AQ_LIVESTREAM_` entry, so the stream key is not uploaded to GitHub.

## Publish the page

Wait for Dropbox to finish syncing, then run:

```bash
python3 -B scripts/livestream/publish.py
```

It lists the changed files and asks you to type `yes`. It then:

1. copies the active website files to a new folder under `releases/` and checks every copy against the checkout
2. switches the `current` link to the new release
3. reloads capture and waits for the result, if capture is running
4. points the `previous` link at the release it replaced

If the reload fails or does not finish, it switches `current` back, and capture keeps showing the previous page. If capture is not running, the new release is used at the next start.

The copy includes uncommitted and untracked files, but not ignored files, dotfiles, `archive/`, `docs/`, `logs/`, `plans/`, `ref_docs/`, `tests/`, `workers/` or `scripts/livestream/`. Changes to other website pages are therefore listed too.

Old releases are not deleted. Each is about 20 MB. You can remove any folder under `releases/` that neither `current` nor `previous` points to.

## Start

Publish at least once first. Leave the page server running in its own Terminal:

```bash
python3 -B scripts/livestream/serve_candidate.py
```

Start capture in a Screen session. It reads the stream key from `.env`, or asks for it without showing it:

```bash
python="$HOME/uk-aq-livestream-prototype/.capture-venv/bin/python"
screen -S uk-aq-livestream "$python" -B scripts/livestream/capture.py start --rtmps
```

Detach with **Ctrl+A, then D**. Reattach with `screen -r uk-aq-livestream`. To test without streaming, use `start --record "<new file>.flv"`. Recordings grow by about 2.7 GB an hour at 6M, or 1.2 GB at 2500k.

## Check, reload and stop

```bash
"$python" -B scripts/livestream/capture.py status
"$python" -B scripts/livestream/capture.py reload
"$python" -B scripts/livestream/capture.py stop
```

`reload` only loads the page again and swaps it in when it is ready. It does not copy files. Stop capture first, then stop the page server with **Ctrl+C**.

## Dropped connections and the log

If FFmpeg stops, or accepts no frames for 10 seconds, capture closes it and connects again. It waits 2, 5, 10, 20 and 40 seconds, then 60 seconds before every later attempt. The waits start again after a connection that sent at least a minute of video. The page stays loaded, and `reload` and `stop` work during a wait. Recordings do not retry.

Capture never gives up, so a rejected stream key or an ended YouTube event also shows as repeated attempts. `status` shows the connection:

| Value | Meaning |
| --- | --- |
| `stream=connecting` | FFmpeg has started. It first reports progress after about 15 seconds. |
| `stream=sending` | FFmpeg has reported progress. YouTube Studio is the only proof that video is arriving. |
| `stream=waiting` | The connection failed and capture is waiting to try again. |
| `reconnects` | Reconnections since capture started. |

The log is `capture.log` in the control directory, as well as in the Screen session. It gives the reason for each drop, FFmpeg's own messages with the key and ingest address hidden, and why capture ended. At 5 MB it is renamed `capture.log.1`, and three old files are kept.

```bash
tail -n 40 "<control directory>/capture.log"
```

## Video bitrate

`UK_AQ_LIVESTREAM_VIDEO_BITRATE` in `.env` sets the video bitrate as a whole number followed by `k` or `M`, from `500k` to `20M`. The default is `6M`. Audio adds 128k. A lower value needs less upload capacity but shows less detail while the picture moves.

Do not run a speed test on the capture Mac while streaming. `networkQuality` and similar tools fill the connection on purpose and can interrupt the stream.

## Capture rate

`UK_AQ_LIVESTREAM_CAPTURE_FPS` in `.env` sets how many page frames are captured each second, from 1 to 20. The default is 1. The stream and the page's camera run at the same rate, but never below 10 fps, so a value below 10 repeats frames.

To change the rate, edit the setting, then stop and start capture. That is all it takes to go back too. The published page must be recent enough to follow the setting. With an older one, the camera still moves only 10 times a second.

There is a keyframe every 2 seconds at any rate. The bitrate does not change, so at 20 fps each frame gets half as much data as at 10 fps.

- **1** takes a PNG screenshot each second.
- **2 to 20** uses Chrome's screencast, which sends a JPEG each time the page changes. Chrome's workload is about the same from 2 to 10, so there is little to gain from a value between 2 and 9. At 20, Chrome and FFmpeg each need about twice as much processor time as at 10.

The capture log reports these at each log interval:

| Value | Meaning |
| --- | --- |
| `distinct_fps` | Different frames sent each second. The camera is still for part of its cycle, so about 7 is normal at 10 fps and 14 at 20 fps. |
| `moving_fps` | The same, but only while the picture is moving. Expect 9 to 10 at 10 fps, and 18 to 20 at 20 fps. Each move starts and ends slowly, which lowers the average. |
| `encoder_speed` | FFmpeg's speed since the last report. It should stay at about 1.00x. Below that, the stream is running short of video. |

If `moving_fps` or `encoder_speed` is low, check whether macOS is slowing the processor. `CPU_Speed_Limit` is 100 at full speed:

```bash
pmset -g therm
```

Low Power Mode, heat and other busy apps all reduce it. If it stays low and `moving_fps` or `encoder_speed` drops at 20 fps, go back to 10.

## Camera modes

The query string of `UK_AQ_LIVESTREAM_SOURCE_URL` chooses what the map does. After changing it, restart the page server and capture.

| Query | Map |
| --- | --- |
| None | Pans between Scotland, the south and the full UK. |
| `?motion=regions` | Shows the UK, then each nation and region in turn. |
| `?motion=tour` | Shows the full UK, widens the map over the details panel, then zooms in and works down the map with constituency names and average readings. |

The tour takes 3 minutes 30 seconds. Change its holds, in whole seconds, with `uk_seconds` for the full map (default 30) and `stop_seconds` for each stop (default 5), such as `?motion=tour&stop_seconds=7`. New readings do not restart it, but a reload does.

While the tour is zoomed in, a small map of the UK in the bottom left corner shows a box around the area on screen. Labels on the main map name the nations and English regions in view. Both are hidden on the full map.

The label positions are set by hand, as `AREA_LABELS` in `livestream/tour.js`, for the current stops and the 1280x720 layout. Changing either needs new positions. At other sizes the labels are not shown, and the browser console says so once.

The tour has 24 fixed stops, listed as `STOPS` in `livestream/tour.js`. Each is the centre of a view, counted in hexes from the leftmost and top constituencies, and the page shows them in that order. If a constituency is not fully shown, clear of the legend and the small map, at any stop, the browser console names it in one warning and the stops stay as they are. After changing the size of the map, the legend or the small map, check for that warning.

The tour is still for most of its cycle, so expect a `distinct_fps` of about 6 at 20 fps. Judge smoothness by `moving_fps`.

## When a restart is needed

| Change | Action |
| --- | --- |
| Page, styles, scripts, images or map data | Publish only. |
| `serve.py`, or its own settings in `.env` | Restart `serve_candidate.py`. |
| `serve_candidate.py` | Restart it. |
| `capture.py` | Stop and start capture. This interrupts the stream. |
| `livestream_config.py`, or a `UK_AQ_LIVESTREAM_` setting | Restart both. For the stream key, `UK_AQ_LIVESTREAM_CAPTURE_FPS` or `UK_AQ_LIVESTREAM_VIDEO_BITRATE`, only capture. |

A new third-party script in `livestream/index.html` must also be added to `UK_AQ_LIVESTREAM_ALLOWED_SCRIPT_URLS`, followed by a capture restart. Until then the reload fails and the previous page stays on air.

## Go back to the previous release

This switches to the release before the current one, then reloads. If capture is not running, leave out the last command.

```bash
releases="<release directory>"
ln -sfn "$(readlink "$releases/previous")" "$releases/current"
"$python" -B scripts/livestream/capture.py reload
```

The next publish compares the checkout with that release.
