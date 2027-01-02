# UK AQ livestream runbook

Everything here runs on the capture Mac. The same files work for TEST and LIVE. The differences are in the Git-ignored `.env` file of each website checkout, under names starting `UK_AQ_LIVESTREAM_`.

| File | Purpose |
| --- | --- |
| `publish.py` | Copies the page to a release folder and reloads capture. |
| `serve_candidate.py` | Serves the published release and the data proxy on a loopback port. |
| `capture.py` | Captures the page in Chrome and sends it to FFmpeg. |
| `youtube_rollover.py` | Ends the YouTube broadcast and starts the next one before 12 hours. |
| `livestream_config.py` | Reads the settings for all four, and checks the capture and publishing ones. |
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

`reload` only loads the page again and swaps it in when it is ready. It does not copy files. Stop capture first, then stop the page server with **Ctrl+C**. If broadcast rollover is running, [stop it before capture](#stop-the-stream-for-good).

## Broadcast rollover

YouTube only keeps a replay of a broadcast shorter than 12 hours. `youtube_rollover.py` ends each broadcast before then and starts the next on the same stream key, so capture keeps running. [When it rolls over](#when-it-rolls-over) is your choice. Each broadcast has its own watch link. The program needs Python 3.9 or later and no packages, and capture does not depend on it.

It only acts on broadcasts bound to the stream key named in `UK_AQ_LIVESTREAM_YOUTUBE_STREAM_NAME`, on the channel you signed in to. That name must belong to the key in `UK_AQ_LIVESTREAM_STREAM_KEY`, or capture sends video to one stream and the program watches another.

### When it rolls over

Set one of these in the checkout's `.env`, or neither. Setting both is an error, so empty one before you fill in the other.

| Setting, after `UK_AQ_LIVESTREAM_YOUTUBE_` | Mode | A broadcast is replaced |
| --- | --- | --- |
| Neither | Age | When it is 710 minutes (11 hours 50 minutes) old. |
| `ROLLOVER_MINUTES`, from 5 to 710 | Age | When it reaches that age. |
| `ROLLOVER_TIMES`, such as `00:00,08:00,16:00` | Clock | At the first of those UK times after it started, or when it is 710 minutes old if that comes first. |

The times are `HH:MM` in Europe/London, separated by commas. Each may be listed once, and no two in a row may be more than 710 minutes apart, including across midnight, so at least three are needed.

In clock mode:

- A time within 30 minutes of a broadcast starting is skipped.
- A rollover that is overdue, for example because the program was stopped, happens as soon as `run` sees it. **Starting `run` with new times can therefore replace the current broadcast at once.**
- On the day the clocks go forward, a time between 01:00 and 01:59 takes place an hour later. On the day they go back, a time that happens twice counts only the first time.
- When the clocks go back, a gap across the change is an hour longer than on the clock, so the 710-minute limit can come before the next time.

Restart `run` after changing either setting.

### Set up Google Cloud and YouTube

Do this once for each environment, in that environment's own Google Cloud project and YouTube channel. No billing is needed.

1. In YouTube Studio, check that live streaming is enabled for the channel, and create a reusable stream key with its own name.
2. In the Google Cloud console, enable **YouTube Data API v3**.
3. Under **Google Auth Platform**, set up the app with an external audience, then publish it so its status is **In production**. In **Testing**, the sign-in stops working after 7 days.
4. Under **Clients**, create an OAuth client of type **Desktop app**.
5. Put the client ID, client secret and the other `UK_AQ_LIVESTREAM_YOUTUBE_` settings from `env.example` in the checkout's `.env`. Do not keep a downloaded client file in the repository.

### Sign in

```bash
python3 -B scripts/livestream/youtube_rollover.py auth
```

Run it on a Mac with a browser, from the website checkout. Choose the account and channel to stream to. Google may warn that it has not verified the app. It writes the refresh token to `.env` and prints the channel's name. **Check that name**, and run `auth` again if it is wrong.

### Run and check

```bash
screen -S uk-aq-youtube python3 -B scripts/livestream/youtube_rollover.py run
```

Detach with **Ctrl+A, then D**. Reattach with `screen -r uk-aq-youtube`. To see the stream, the current broadcast, the rollover mode and when the next rollover is due, without changing anything:

```bash
python3 -B scripts/livestream/youtube_rollover.py status
```

The log is `youtube_rollover.log` in the control directory, rotated like `capture.log`. `youtube_rollover.json` beside it lists the broadcasts the program created, and `youtube_rollover_extras.json` records the extra ones it ended in the last hour.

While `run` is running:

- With video arriving and no broadcast live on the stream, it starts one.
- A broadcast you start by hand on the same stream key is treated as the current one, unless one the program created is also live. Its age counts from when it started.
- If more than one broadcast is live on the stream, it may [end the extra ones](#more-than-one-live-broadcast).
- If no video is arriving when a rollover is due, it waits 5 minutes, then ends the broadcast anyway.
- If it cannot create the next broadcast, the current one stays on air, even past 12 hours. Check the log.

### More than one live broadcast

YouTube can start a broadcast of its own as the program starts one. If more than one is live on the stream and exactly one was created by the program, `run` ends the others, so their replays are kept, and carries on with its own. The log names each one. **This includes a broadcast you started by hand while the program's own is live.** To use yours instead, stop `run` first.

It ends at most 3 in any hour, in case YouTube keeps starting another. Restarting `run` does not reset this.

It changes nothing, and you have to end the extra one in YouTube Studio, when:

- none or more than one of the live broadcasts was created by the program
- another one looks like the program made it, with its title, description and settings, but is not in `youtube_rollover.json`, for example one from a second copy of the program
- the limit of 3 is reached
- `youtube_rollover_extras.json` cannot be read. Delete it if it is damaged.

It also waits while its own broadcast is still starting. `status` says whether `run` would end the others.

`invalid_grant` in the log means the sign-in no longer works. Run `auth` again, then restart `run`.

### Short-cycle test

Use the test channel, with privacy `unlisted` or `private`, while capture is streaming to that channel's stream key.

```bash
python3 -B scripts/livestream/youtube_rollover.py run --rollover-minutes 5
```

A broadcast already older than 5 minutes is rolled over at once. `status` shows the mode and the time to rollover from the `.env` settings, not from this option. Let it roll over at least twice, then check:

- each new broadcast starts, and how long the gap is
- `capture.py status` shows no new `reconnects`
- each finished broadcast has a replay, with the privacy, title and category you chose
- restarting `run` part way through does not create another broadcast

Then stop the stream for good, or restart `run` without the option.

To test clock mode, give times with `--rollover-times` instead. The same rules apply to them, and you cannot give both options. To choose when the next rollover happens, add a time that is still to come and more than 30 minutes after the current broadcast started. This example adds 14:45:

```bash
python3 -B scripts/livestream/youtube_rollover.py run --rollover-times 00:00,08:00,14:45,16:00
```

### Stop the stream for good

1. Stop rollover: reattach its Screen session and press **Ctrl+C**. Otherwise it starts a new broadcast.
2. Stop capture with `capture.py stop`.
3. End the live broadcast in YouTube Studio. Broadcasts the program creates do not end by themselves when the video stops. Delete any unstarted one that is left.
4. Stop the page server with **Ctrl+C**.

## Dropped connections and the log

If FFmpeg stops, or accepts no frames for 10 seconds, capture closes it and connects again. It waits 2, 5, 10, 20 and 40 seconds, then 60 seconds before every later attempt. The waits start again after a connection that sent at least a minute of video. With an [upload buffer](#upload-buffer), it must encode a minute plus the length of the buffer. The page stays loaded, and `reload` and `stop` work during a wait. Recordings do not retry.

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

## Video encoder

`UK_AQ_LIVESTREAM_VIDEO_ENCODER` in `.env` chooses how FFmpeg encodes the video:

- **`libx264`** (default) encodes on the processor and keeps close to the set bitrate all the time.
- **`h264_videotoolbox`** uses the Mac's hardware encoder, which needs less processor time. Chrome's workload does not change.

To switch either way, edit the setting, then stop and start capture. This interrupts the stream. The log shows `Video encoder:` and the name each time capture starts.

The hardware encoder treats the bitrate as a target, not a constant rate. It sends much less while the map is still: about 0.5M of a 4500k target in a test on the MacBook Pro. YouTube Studio may warn that the bitrate is low.

Capture never switches to software encoding by itself. It tests the hardware encoder at start, and stops with an error if the test fails. If the encoder fails later, capture [reconnects](#dropped-connections-and-the-log) with the same encoder, and FFmpeg's error is in the log.

## Upload buffer

`UK_AQ_LIVESTREAM_UPLOAD_BUFFER_SECONDS` in `.env` lets the stream ride through short upload slowdowns. It is a whole number from `0` to `60`, and any other value is an error. The default, `0`, is no queue. Try `30` first. Recordings do not use it.

Above 0, FFmpeg holds up to about that much encoded video and audio while the upload is slow (its `fifo` muxer), then sends it as fast as the upload allows. The queue is empty while the upload keeps up, so it adds no delay. Capture does not start if FFmpeg has no `fifo` muxer.

To change it, edit the setting, then stop and start capture. This interrupts the stream. With the queue on, the log shows `Upload buffer:` and the number of seconds each time capture starts.

With the queue on:

- **The log no longer shows short upload trouble.** `encoder_speed` stays about 1.00x while the queue absorbs it, and FFmpeg does not report how full the queue is.
- `stream=sending` and `FFmpeg is sending` only mean that FFmpeg is encoding. They can appear before it has connected.
- A slowdown longer than the queue still loses video. When the queue is full the encoder waits, and after 10 seconds capture reconnects.
- A hung connection is noticed later, by up to the length of the queue. Ending FFmpeg then takes about 5 seconds longer, and the log shows `Encoder closed (exit=-9)`.
- Video still in the queue is lost when capture stops or reconnects.
- Viewers can still see a pause if a slowdown is longer than what their player holds.

## Background music

In the TEST checkout's Git-ignored `.env` on the capture Mac, set the optional directory to an absolute local path outside the website checkout. Use a folder dedicated to MP3s you have permission to play on YouTube.

```dotenv
UK_AQ_LIVESTREAM_MUSIC_DIRECTORY="/absolute/path/to/offline music"
```

Keep the folder available offline and move only fully downloaded MP3s into it. Capture scans the folder at startup and after each shuffled cycle. It plays each available track once per cycle, avoids repeating the previous track at a cycle boundary when alternatives play, and picks up additions at the next scan. One track can repeat. Subfolders and file symlinks are skipped, as are empty, dataless, unreadable and undecodable files. If nothing plays, capture supplies silence and retries in 30 seconds.

Capture logs track starts and skips. Silence covers decoder startup, gaps and failures while the same encoder keeps sending video. Audio stays AAC stereo at 44.1 kHz and 128 kbps. Playback uses a fixed 6 dB reduction for headroom. Prepare track levels offline if needed. Capture reads the MP3s without changing them. The same music setting applies to local `start --record`. On an encoder reconnect, capture moves on from the interrupted track and keeps the remaining shuffle order.

To enable or disable music, edit the setting and restart capture at an authorised maintenance window. For silence, remove the line or leave its value blank. The page and its published release need no update.

For a separately authorised test on the Pro, use the unlisted TEST broadcast and compare with a silent run at the same video and upload-buffer settings. Check YouTube stream health and copyright notices, capture frame delivery and encoder speed, reconnect count, CPU, fan speed and temperature. Listen across track transitions and a complete cycle, add an offline MP3 during that cycle, and confirm it appears on the next scan. Use an empty or unplayable TEST folder to confirm silent fallback and recovery on the next scan. Restore the silent setting and restart capture if the music trial has to be rolled back.

## Capture rate

`UK_AQ_LIVESTREAM_CAPTURE_FPS` in `.env` sets how many page frames are captured each second, from 1 to 30. The default is 1. The stream and the page's camera run at the same rate, but never below 10 fps, so a value below 10 repeats frames.

To change the rate, edit the setting, then stop and start capture. That is all it takes to go back too. The published page must be recent enough to follow the setting. With an older one, the camera still moves only 10 times a second.

There is a keyframe every 2 seconds at any rate. The bitrate does not change, so at 20 fps each frame gets half as much data as at 10 fps.

- **1** takes a PNG screenshot each second.
- **2 to 30** uses Chrome's screencast, which sends a JPEG each time the page changes. Chrome's workload is about the same from 2 to 10, so there is little to gain from a value between 2 and 9. At 20, Chrome and FFmpeg each need about twice as much processor time as at 10.

Above 1 fps, each frame is sent half a second after Chrome drew it, in the order drawn and at most one for each stream frame. This hides uneven arrival. If no frame is due, the last one is repeated. Frames up to a second late are still sent. The delay is `PLAYOUT_DELAY` in `capture.py`.

The capture log reports these at each log interval. Those from `chrome_fps` down appear only above 1 fps, and cover the interval since the last report:

| Value | Meaning |
| --- | --- |
| `distinct_fps` | Different frames sent each second. The camera is still for part of its cycle, so about 7 is normal at 10 fps and 14 at 20 fps. |
| `moving_fps` | The same, but only while the picture is moving. Expect 9 to 10 at 10 fps, and 18 to 20 at 20 fps. Each move starts and ends slowly, which lowers the average. |
| `encoder_speed` | FFmpeg's speed since the last report. It should stay at about 1.00x. Below that, the stream is running short of video. An [upload buffer](#upload-buffer) hides short upload slowdowns from it. |
| `chrome_fps` | Every frame Chrome sent, each second. Low is normal while the map is still. |
| `chrome_moving_fps` | The same, but only while frames arrive less than half a second apart. |
| `ack_ms` | Average time to tell Chrome that a frame arrived. Chrome holds frames back if this is slow. |
| `events_dropped` | Frames discarded before their page check because too many were waiting. Expect 0. |
| `queue_dropped` | Checked frames discarded because they were over a second late, arrived after a newer one was sent, or did not fit. Expect 0, except after a stall or reconnection. At 2 to 9 fps it is always high while the map moves, because the page draws 10 frames a second. |
| `moving_empty` | Frames repeated during movement because none was due. |
| `buffered_max` | The most checked frames waiting at once, out of 90. Expect about 15 at 30 fps, and more after a stall. |
| `delay_ms` | Average time from Chrome drawing a frame to capture sending it. Expect slightly over 500, or up to about 1500 at 2 to 9 fps while the map moves. |
| `untimed` | Frames without a drawing time from Chrome. Their arrival time is used, so they are smoothed less well. Expect 0. |

If movement is not smooth, compare `chrome_moving_fps` with the capture rate:

- **Well below it, with a low `ack_ms`:** Chrome is producing too few frames, and the buffer cannot replace them. Expect a high `moving_empty`. Lower the rate or free up the processor.
- **Well below it, with `ack_ms` longer than about two frames** (67 ms at 30 fps): the capture program is too slow to answer Chrome.
- **Close to it, with a high `moving_empty`:** each frame Chrome misses still causes one repeat, so 29 of 30 frames means about one repeat for each second of movement. If there are many more, frames are taking over half a second to arrive and pass their page check, or Chrome is drawing them unevenly.
- **`delay_ms` well above 500:** frames are being sent late. Check `writer_late` for FFmpeg stalls.

If `moving_fps` or `encoder_speed` is low, check whether macOS is slowing the processor. `CPU_Speed_Limit` is 100 at full speed:

```bash
pmset -g therm
```

Low Power Mode, heat and other busy apps all reduce it. If it stays low and `moving_fps` or `encoder_speed` drops at 20 fps, go back to 10.

## Broadcast theme

The existing light theme is the default. Add `theme=dark` to the query string of `UK_AQ_LIVESTREAM_SOURCE_URL` to use the website's dark-preview palette, keeping the existing camera and timing parameters. For example, `?motion=tour&pan=layer&theme=dark`. Remove `theme=dark` to return to light mode. The change to the configured source URL requires restarting the page server and capture at an authorised maintenance window. It does not change the stream key, encoding or rollover settings.

Preview the theme without changing capture by opening `/livestream/preview.html?motion=tour&pan=layer&theme=dark` on a separate TEST preview host.

## Camera modes

The query string of `UK_AQ_LIVESTREAM_SOURCE_URL` chooses what the map does. After changing it, restart the page server and capture.

| Query | Map |
| --- | --- |
| None | Pans between Scotland, the south and the full UK. |
| `?motion=regions` | Shows the UK, then each nation and region in turn. |
| `?motion=tour` | Shows the full UK, widens the map over the details panel, then zooms in and works down the map with constituency names and average readings. |

The tour takes about 8 minutes 35 seconds. Change its holds, in whole seconds, with `uk_seconds` for the full map (default 30) and `stop_seconds` for each stop (default 5), such as `?motion=tour&stop_seconds=7`. New readings do not restart it, but a reload does.

While the tour is zoomed in, a small map of the UK in the bottom left corner shows a box around the area on screen. Labels on the main map name the nations and English regions in view. Both are hidden on the full map.

### Sliding layer (on trial)

`?motion=tour&pan=layer` changes how the map moves in the glides between stops. Chrome draws the map, boundaries and names once at the start of each glide, then slides that picture. Without `pan=layer`, it draws the map again at every step. The full map, both zooms, the fades and the stops are the same in both.

The picture moves in whole pixels of the 1920x1080 frame, so names stay sharp. Readings that arrive during a glide show on the main map when it ends, up to about 30 seconds later. The small map updates at once. To go back, remove `&pan=layer` and restart capture.

### Tour stops and labels

The label positions are set by hand, as `AREA_LABELS` in `livestream/tour.js`, for the current stops and the 1280x720 layout. Changing either needs new positions. At other sizes the labels are not shown, and the browser console says so once.

The tour has 24 fixed stops, listed as `STOPS` in `livestream/tour.js`. Each is the centre of a view, counted in hexes from the leftmost and top constituencies, and the page shows them in that order. If a constituency is not fully shown, clear of the legend and the small map, at any stop, the browser console names it in one warning and the stops stay as they are. After changing the size of the map, the legend or the small map, check for that warning.

The tour is still for about 30% of its cycle, so `distinct_fps` is well below the capture rate. Judge smoothness by `moving_fps`.

## When a restart is needed

| Change | Action |
| --- | --- |
| Page, styles, scripts, images or map data | Publish only. |
| `serve.py`, or its own settings in `.env` | Restart `serve_candidate.py`. |
| `serve_candidate.py` | Restart it. |
| `capture.py` | Stop and start capture. This interrupts the stream. |
| `youtube_rollover.py`, or a `UK_AQ_LIVESTREAM_YOUTUBE_` setting | Restart `youtube_rollover.py run` only. |
| `livestream_config.py`, or a `UK_AQ_LIVESTREAM_` setting | Restart both. For the stream key, `UK_AQ_LIVESTREAM_CAPTURE_FPS`, `UK_AQ_LIVESTREAM_VIDEO_BITRATE`, `UK_AQ_LIVESTREAM_VIDEO_ENCODER`, `UK_AQ_LIVESTREAM_UPLOAD_BUFFER_SECONDS` or `UK_AQ_LIVESTREAM_MUSIC_DIRECTORY`, only capture. |

A new third-party script in `livestream/index.html` must also be added to `UK_AQ_LIVESTREAM_ALLOWED_SCRIPT_URLS`, followed by a capture restart. Until then the reload fails and the previous page stays on air.

## Go back to the previous release

This switches to the release before the current one, then reloads. If capture is not running, leave out the last command.

```bash
releases="<release directory>"
ln -sfn "$(readlink "$releases/previous")" "$releases/current"
"$python" -B scripts/livestream/capture.py reload
```

The next publish compares the checkout with that release.
