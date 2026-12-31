#!/usr/bin/env python3
"""Local UK AQ livestream capture. Run with the Playwright virtual environment."""

import argparse
import asyncio
import base64
from bisect import insort
from collections import deque
from contextlib import contextmanager, suppress
from dataclasses import dataclass, field
import fcntl
from getpass import GetPassWarning, getpass
import logging
from logging.handlers import RotatingFileHandler
import math
import os
from pathlib import Path
import random
import re
import signal
import socket
import stat
import struct
import sys
import time
from urllib.parse import urlsplit
import warnings

from playwright.async_api import async_playwright

from livestream_config import PREFIX, STREAM_KEY, ConfigError, read_config, read_stream_key

LOGGER = logging.getLogger("ukaq.capture")
WIDTH, HEIGHT = 1280, 720
DEVICE_SCALE = 1.5
PNG_SIZE = (1920, 1080)
SCREENSHOT_TIMEOUT_MS = 2500
# Used above one frame a second. Chrome sends a JPEG each time the page changes. It only
# sends 1920x1080 if the browser itself, not just the page, uses the device scale.
SCREENCAST = {"format": "jpeg", "quality": 90, "maxWidth": PNG_SIZE[0], "maxHeight": PNG_SIZE[1]}
SCREENCAST_BROWSER = [f"--force-device-scale-factor={DEVICE_SCALE}"]
# The page clock changes every second, so a longer gap means the screencast has stopped.
SCREENCAST_STALLED = 5
# Each frame is sent this many seconds after Chrome drew it, which hides uneven arrival.
PLAYOUT_DELAY = 0.5
# Frames this many seconds past that time are dropped. Shorter lateness is kept.
PLAYOUT_LATE = 1.0
# The most frames Chrome draws each second. The queues are sized for this at every capture
# rate, because a queue that fills before its first frame is due would freeze the picture.
CHROME_MAX_FPS = 60
PLAYOUT_FRAMES = math.ceil((PLAYOUT_DELAY + PLAYOUT_LATE) * CHROME_MAX_FPS)
# Frames not yet checked. A page check fails after SCREENCAST_STALLED seconds.
EVENT_FRAMES = SCREENCAST_STALLED * CHROME_MAX_FPS
# Seconds between different frames. A longer gap means only the page clock is changing.
MOVING_GAP = 0.5
# FFmpeg stops reading frames when it cannot send them.
ENCODER_STALLED = 10
# Seconds to wait before each reconnection. The last value repeats. A connection that has
# sent this many seconds of video counts as recovered, so the waits start again.
RECONNECT_WAITS = (2, 5, 10, 20, 40, 60)
RECOVERED = 60
KEYFRAME_SECONDS = 2
# The audio stream: one AAC packet for every 1024 samples at 44.1 kHz.
AUDIO_RATE = 44100
AUDIO_PACKETS_PER_SECOND = AUDIO_RATE / 1024
# Stereo signed 16-bit PCM, queued in 40 ms blocks before feeding the main encoder.
MUSIC_BLOCK_SAMPLES = AUDIO_RATE // 25
MUSIC_BLOCK_BYTES = MUSIC_BLOCK_SAMPLES * 4
MUSIC_BLOCK_SECONDS = MUSIC_BLOCK_SAMPLES / AUDIO_RATE
MUSIC_SILENCE = bytes(MUSIC_BLOCK_BYTES)
MUSIC_LEAD_SAMPLES = AUDIO_RATE // 4
MUSIC_RESCAN_SECONDS = 30
MUSIC_DECODE_TIMEOUT = 5
# macOS stat.h, including Python builds that do not export this flag.
SF_DATALESS = getattr(stat, "SF_DATALESS", 0x40000000)
FFMPEG_CHECK_TIMEOUT = 15
LOG_FORMAT = "%(asctime)s %(levelname)s %(message)s"
READY = 'html[data-broadcast-ready="true"][data-broadcast-data="fresh"]'


class CaptureError(Exception):
    """A message safe to print in the operator log."""


@contextmanager
def exclusive_control(config):
    directory = config.control_directory
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise CaptureError("Control directory must be owned by you and private (chmod 700).")
    lock_fd = os.open(directory / "capture.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise CaptureError("A capture controller already holds this control directory.") from None
        socket_path = config.socket_path
        if socket_path.exists() or socket_path.is_symlink():
            info = socket_path.lstat()
            if not stat.S_ISSOCK(info.st_mode) or info.st_uid != os.getuid():
                raise CaptureError("Refusing to replace an unexpected control socket path.")
            socket_path.unlink()
        yield
    finally:
        os.close(lock_fd)


def jpeg_size(data):
    position = 2
    while data[:2] == b"\xff\xd8" and position + 9 <= len(data) and data[position] == 0xFF:
        if data[position + 1] in (0xC0, 0xC1, 0xC2):
            height, width = struct.unpack(">HH", data[position + 5:position + 9])
            return width, height
        position += 2 + int.from_bytes(data[position + 2:position + 4], "big")
    return None


def video_arguments(config, fps, global_header=False):
    bitrate = config.video_bitrate
    keyframe_every = str(KEYFRAME_SECONDS * fps)
    if config.video_encoder == "h264_videotoolbox":
        # Hardware only: without it, FFmpeg fails instead of using software. The Pro's encoder
        # rejects constant_bit_rate, and ignores -maxrate when low_delay is set.
        # A second -flags:v would replace the first, so both flags go in one.
        flags = "+low_delay+global_header" if global_header else "+low_delay"
        return [
            "-c:v", "h264_videotoolbox", "-allow_sw", "0", "-realtime", "1", "-flags:v", flags,
            "-b:v", bitrate, "-g", keyframe_every, "-bf", "0",
        ]
    buffer = f"{2 * int(bitrate[:-1])}{bitrate[-1]}"
    return [
        "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-threads:v", "2",
        "-b:v", bitrate, "-minrate", bitrate, "-maxrate", bitrate, "-bufsize", buffer,
        "-g", keyframe_every, "-keyint_min", keyframe_every, "-sc_threshold", "0",
        "-x264-params", "nal-hrd=cbr:force-cfr=1",
        *(["-flags:v", "+global_header"] if global_header else []),
    ]


def dictionary_value(value):
    """Escape a value inside one of FFmpeg's key=value:key=value options."""
    return re.sub(r"([\\':\s])", r"\\\1", value)


def output_arguments(config, fps, stream_key):
    """FFmpeg's options for its destination. The key is None for a recording."""
    if stream_key is None:
        return ["-f", "flv"]
    if not config.upload_buffer_seconds:
        return ["-rtmp_playpath", stream_key, "-f", "flv"]
    # The queue counts packets, one for each video frame and each audio frame.
    packets = math.ceil(config.upload_buffer_seconds * (fps + AUDIO_PACKETS_PER_SECOND))
    return [
        "-f", "fifo", "-fifo_format", "flv", "-queue_size", str(packets),
        # A full queue makes the encoder wait, and a failed connection ends FFmpeg.
        "-drop_pkts_on_overflow", "0", "-attempt_recovery", "0",
        "-format_opts", f"rtmp_playpath={dictionary_value(stream_key)}",
    ]


def encoder_arguments(config, stream_key=None, audio_fd=None):
    """The FFmpeg command, without the destination that follows it."""
    fps = 30
    #fps = config.stream_fps
    codec, video_filter = "png", f"fps={fps},format=yuv420p"
    if config.capture_fps > 1:
        # JPEG uses the full colour range. Broadcast video uses the limited range, as from PNG.
        codec, video_filter = "mjpeg", f"fps={fps},scale=in_range=full:out_range=limited,format=yuv420p"
    # The fifo muxer does not ask the encoders for the codec headers that FLV needs.
    queued = stream_key is not None and config.upload_buffer_seconds > 0
    audio_input = ["-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=44100"]
    if audio_fd is not None:
        audio_input = [
            "-f", "s16le", "-ar", str(AUDIO_RATE), "-ac", "2",
            "-probesize", "32", "-analyzeduration", "1", "-i", f"pipe:{audio_fd}",
        ]
    return [
        config.ffmpeg, "-hide_banner", "-loglevel", "error", "-nostats", "-nostdin", "-n",
        "-stats_period", "10", "-progress", "pipe:1",
        "-f", "image2pipe", "-framerate", str(config.capture_fps), "-c:v", codec, "-i", "pipe:0",
        *audio_input,
        "-map", "0:v:0", "-map", "1:a:0", "-vf", video_filter,
        *video_arguments(config, fps, global_header=queued),
        "-c:a", "aac", "-b:a", "128k", "-ar", "44100", *(["-flags:a", "+global_header"] if queued else []),
        "-shortest",
        *output_arguments(config, fps, stream_key),
    ]


async def check_hardware_encoder(config):
    """Encode a second of blank video, so that a missing hardware encoder stops capture at start."""
    process = None
    try:
        process = await asyncio.create_subprocess_exec(
            config.ffmpeg, "-hide_banner", "-loglevel", "error", "-nostdin",
            "-f", "lavfi", "-i", f"color=size={PNG_SIZE[0]}x{PNG_SIZE[1]}:rate=30:duration=1",
            "-vf", "format=yuv420p", *video_arguments(config, 30), "-f", "null", "-",
            stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
        )
        working = await asyncio.wait_for(process.wait(), timeout=FFMPEG_CHECK_TIMEOUT) == 0
    except (OSError, TimeoutError):
        working = False
    finally:
        if process is not None and process.returncode is None:
            process.kill()
            await process.wait()
    if not working:
        raise CaptureError(
            "The hardware video encoder (h264_videotoolbox) does not work with this Mac and FFmpeg."
            f" Capture did not start. To use software encoding, set {PREFIX}VIDEO_ENCODER=libx264 in .env."
        )


async def check_fifo_muxer(config):
    """Stop capture at start if FFmpeg cannot queue the upload."""
    process = None
    try:
        process = await asyncio.create_subprocess_exec(
            config.ffmpeg, "-hide_banner", "-muxers",
            stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
        )
        output, _ = await asyncio.wait_for(process.communicate(), timeout=FFMPEG_CHECK_TIMEOUT)
    except (OSError, TimeoutError):
        raise CaptureError("Could not ask FFmpeg for its muxers. Capture did not start.") from None
    finally:
        if process is not None and process.returncode is None:
            process.kill()
            await process.wait()
    if not any(line.split()[1:2] == [b"fifo"] for line in output.splitlines()):
        raise CaptureError(
            "This FFmpeg has no fifo muxer, so it cannot queue the upload. Capture did not start."
            f" To stream without a queue, set {PREFIX}UPLOAD_BUFFER_SECONDS=0 in .env."
        )


def ffmpeg_environment():
    env = dict(os.environ)
    env.pop("FFREPORT", None)
    return env


async def open_encoder(config, record_path, stream_key, audio_fd=None):
    options = {
        "stdin": asyncio.subprocess.PIPE,
        "stdout": asyncio.subprocess.PIPE,
        "stderr": asyncio.subprocess.DEVNULL,
        "env": ffmpeg_environment(),
    }
    if audio_fd is not None:
        options["pass_fds"] = (audio_fd,)
    if record_path is not None:
        return await asyncio.create_subprocess_exec(
            *encoder_arguments(config, audio_fd=audio_fd), str(record_path), **options,
        )

    options["stderr"] = asyncio.subprocess.PIPE

    process = await asyncio.create_subprocess_exec(
        *encoder_arguments(config, stream_key, audio_fd),
        config.rtmps_base,
        **options,
    )

    async def report_errors():
        while line := await process.stderr.readline():
            message = line.decode("utf-8", errors="replace")
            for private in (
                dictionary_value(stream_key), stream_key, config.rtmps_base, urlsplit(config.rtmps_base).hostname,
            ):
                message = message.replace(private, "[REDACTED]")
            LOGGER.warning("FFmpeg: %s", message.rstrip())

    process._stderr_task = asyncio.create_task(report_errors())
    return process


async def close_encoder(process, grace):
    if process.stdin:
        process.stdin.close()
    for action, seconds in (("wait", grace), ("terminate", 5), ("kill", 5)):
        if process.returncode is not None:
            break
        if action != "wait":
            with suppress(ProcessLookupError):
                getattr(process, action)()
        try:
            await asyncio.wait_for(process.wait(), timeout=seconds)
        except TimeoutError:
            continue
    LOGGER.info("Encoder closed (exit=%s)", process.returncode)


def local_music_file(info):
    return (
        stat.S_ISREG(info.st_mode)
        and info.st_size > 0
        and not (getattr(info, "st_flags", 0) & SF_DATALESS)
    )


def open_music_file(path):
    def open_local(name, flags):
        fd = os.open(name, flags | os.O_NOFOLLOW | os.O_NONBLOCK)
        try:
            if not local_music_file(os.fstat(fd)):
                raise OSError("MP3 is unavailable")
        except BaseException:
            os.close(fd)
            raise
        return fd

    # Check the dataless flag before opening. Recheck the opened file before passing it on.
    if not local_music_file(path.lstat()):
        raise OSError("MP3 is unavailable")
    return open(path, "rb", opener=open_local)


class MusicPlaylist:
    """Discover and decode one local track at a time, independently of playout."""

    def __init__(self, directory, ffmpeg):
        self.directory = directory
        self.ffmpeg = ffmpeg
        self.env = ffmpeg_environment()
        self.remaining = deque()
        self.last_track = None
        self.completed_track = False

    def discover(self):
        tracks = []
        try:
            if getattr(self.directory.stat(), "st_flags", 0) & SF_DATALESS:
                raise OSError("MP3 directory is offline")
            with os.scandir(self.directory) as entries:
                for entry in entries:
                    if Path(entry.name).suffix.lower() != ".mp3":
                        continue
                    try:
                        path = Path(entry.path)
                        if local_music_file(entry.stat(follow_symlinks=False)) and os.access(path, os.R_OK):
                            tracks.append(path)
                            continue
                    except OSError:
                        pass
                    LOGGER.warning("Music skipped unavailable file %r", entry.name)
        except (OSError, ValueError):
            LOGGER.warning("Music directory unavailable. Using silence until the next scan")
        return tracks

    async def decode(self, path, blocks):
        process = None
        played = False
        try:
            with await asyncio.to_thread(open_music_file, path) as source:
                process = await asyncio.create_subprocess_exec(
                    self.ffmpeg, "-hide_banner", "-loglevel", "error", "-nostdin", "-xerror",
                    "-f", "mp3", "-i", "pipe:0", "-map", "0:a:0",
                    "-af", "volume=-6dB", "-ac", "2", "-ar", str(AUDIO_RATE),
                    "-c:a", "pcm_s16le", "-f", "s16le", "pipe:1",
                    stdin=source, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
                    env=self.env, limit=2 * MUSIC_BLOCK_BYTES,
                )
            while True:
                try:
                    async with asyncio.timeout(MUSIC_DECODE_TIMEOUT):
                        block = await process.stdout.readexactly(MUSIC_BLOCK_BYTES)
                except asyncio.IncompleteReadError as end:
                    async with asyncio.timeout(MUSIC_DECODE_TIMEOUT):
                        exit_code = await process.wait()
                    if exit_code or (not played and not end.partial):
                        LOGGER.warning("Music could not decode %r", path.name)
                        return
                    block = end.partial
                if block:
                    await blocks.put(block.ljust(MUSIC_BLOCK_BYTES, b"\0"))
                    if not played:
                        LOGGER.info("Music playing %r", path.name)
                        self.last_track = path
                        played = True
                if len(block) < MUSIC_BLOCK_BYTES:
                    self.completed_track = True
                    return
        except (OSError, ValueError, TimeoutError) as error:
            LOGGER.warning("Music skipped %r (%s)", path.name, type(error).__name__)
        finally:
            if process is not None:
                if process.returncode is None:
                    with suppress(ProcessLookupError):
                        process.kill()
                # Drain the bounded stdout pipe even if the decoder already exited.
                await process.communicate()

    async def produce(self, blocks):
        while True:
            if not self.remaining:
                tracks = await asyncio.to_thread(self.discover)
                random.shuffle(tracks)
                self.remaining.extend(tracks)
            while self.remaining:
                # If the shuffled first choice repeats, try another file first. Keep
                # deferring it if that file fails and there are other candidates.
                if len(self.remaining) > 1 and self.remaining[0] == self.last_track:
                    self.remaining.rotate(-1)
                await self.decode(self.remaining.popleft(), blocks)
            if not self.completed_track:
                LOGGER.info("No music track completed. Retrying discovery in %s seconds", MUSIC_RESCAN_SECONDS)
                await asyncio.sleep(MUSIC_RESCAN_SECONDS)
            self.completed_track = False


@dataclass(eq=False)
class Source:
    page: object
    # The frame to send, or the last one sent from the queue.
    frame: bytes = None
    # Only used by the screencast. Events hold frames not yet checked. The queue holds
    # checked frames in the order Chrome drew them. Both give the time each frame is due.
    session: object = None
    events: asyncio.Queue = field(default_factory=lambda: asyncio.Queue(EVENT_FRAMES))
    queue: deque = field(default_factory=deque)
    # Frames due before this are older than one already sent, or than a failed check allows.
    earliest: float = 0.0
    ready: asyncio.Event = field(default_factory=asyncio.Event)
    received: float = 0.0
    acknowledging: set = field(default_factory=set)
    follower: object = None


class Capture:
    def __init__(self, config):
        self.config = config
        self.music = MusicPlaylist(config.music_directory, config.ffmpeg) if config.music_directory else None
        self.context = None
        self.active = None
        self.retired = None
        self.reload_task = None
        self.stop = asyncio.Event()
        self.reload_status = "idle"
        self.captured = 0
        self.capture_late = 0
        self.capture_failed = 0
        self.written = 0
        self.repeated = 0
        self.writer_late = 0
        self.encoder_progress = {}
        self.encoded = (0.0, 0)
        self.stream = "starting"
        self.reconnects = 0
        self.distinct = 0
        # Distinct frames sent during movement, and all frames sent in that time.
        self.moving_distinct = 0
        self.moving_sent = 0
        # Repeats during movement because no frame was due.
        self.moving_empty = 0
        self.dropped = {"events": 0, "queue": 0}
        # Most frames queued since the last log, frames sent from the queue, and the total
        # seconds from drawing to sending them.
        self.buffered = 0
        self.played = 0
        self.played_seconds = 0.0
        self.untimed = 0
        # Every screencast frame from Chrome, and those less than MOVING_GAP after the last.
        self.received = 0
        self.moving_received = 0
        self.moving_seconds = 0.0
        self.acknowledged = 0
        self.acknowledge_seconds = 0.0

    async def route(self, route):
        url = route.request.url
        source = self.config.source_url
        origin = urlsplit(source).netloc
        if route.request.is_navigation_request():
            allowed = url == source
        else:
            target = urlsplit(url)
            allowed = (target.scheme == "http" and target.netloc == origin) or url in self.config.allowed_script_urls
        if allowed:
            await route.continue_()
        else:
            await route.abort()

    async def check_page(self, page, require_fresh=False):
        if page.url != self.config.source_url:
            raise CaptureError("Page left the authorised URL.")
        acceptable = await page.evaluate("""fresh => {
          const root = document.documentElement;
          const ready = root.dataset.broadcastReady === 'true';
          const status = root.dataset.broadcastData;
          const overlays = document.querySelector('#ukaq-initial-loader, #broadcast-loading:not([hidden])');
          return ready && !overlays && (status === 'fresh' || (!fresh && status === 'stale'));
        }""", require_fresh)
        if not acceptable:
            raise CaptureError("Page has no valid broadcast presentation.")

    async def capture_frame(self, page, require_fresh=False):
        await self.check_page(page, require_fresh)
        frame = await page.screenshot(type="png", scale="device", animations="disabled", timeout=SCREENSHOT_TIMEOUT_MS)
        if (
            page.url != self.config.source_url or frame[:16] != b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR"
            or struct.unpack(">II", frame[16:24]) != PNG_SIZE
        ):
            raise CaptureError("Frame failed the authorised URL or native 1080p checks.")
        return frame

    async def start_screencast(self, page):
        source = Source(page, session=await self.context.new_cdp_session(page))
        source.session.on("Page.screencastFrame", lambda event: self.receive(source, event))
        await source.session.send("Page.startScreencast", SCREENCAST)
        source.follower = asyncio.create_task(self.follow_screencast(source))
        await source.ready.wait()
        # Fill the buffer first, or the picture would freeze for the delay after a switch.
        await asyncio.sleep(source.queue[0][0] - asyncio.get_running_loop().time())
        return source

    def receive(self, source, event):
        """Acknowledge a screencast frame at once and keep it for checking."""
        # Chrome pauses if frames are not acknowledged, so this does not wait for the checks.
        task = asyncio.create_task(self.acknowledge(source, event["sessionId"]))
        source.acknowledging.add(task)
        task.add_done_callback(source.acknowledging.discard)
        now = asyncio.get_running_loop().time()
        if self.active is source:
            self.received += 1
            if now - source.received <= MOVING_GAP:
                self.moving_received += 1
                self.moving_seconds += now - source.received
        source.received = now
        drawn = (event.get("metadata") or {}).get("timestamp")
        if drawn is not None:
            # Chrome gives the system time. Never treat a frame as drawn after it arrived.
            drawn = now - max(0, time.time() - drawn)
        else:
            drawn = now
            if self.active is source:
                self.untimed += 1
        if source.events.full():
            source.events.get_nowait()
            self.count_drop(source, "events")
        source.events.put_nowait((drawn + PLAYOUT_DELAY, event))

    async def acknowledge(self, source, session_id):
        loop = asyncio.get_running_loop()
        started = loop.time()
        # If this fails, frames stop and follow_screencast starts the screencast again.
        with suppress(Exception):
            async with asyncio.timeout(SCREENCAST_STALLED):
                await source.session.send("Page.screencastFrameAck", {"sessionId": session_id})
            if self.active is source:
                self.acknowledged += 1
                self.acknowledge_seconds += loop.time() - started

    def count_drop(self, source, name):
        # Nothing takes checked frames from their queue while waiting to reconnect.
        if self.active is source and (name == "events" or self.stream != "waiting"):
            self.dropped[name] += 1

    async def follow_screencast(self, source):
        """Queue valid frames, in the order they were drawn, until the page closes."""
        passed = False
        while not source.page.is_closed():
            try:
                async with asyncio.timeout(SCREENCAST_STALLED):
                    events = [await source.events.get()]
                    while not source.events.empty():
                        events.append(source.events.get_nowait())
                    # This check starts after every one of these frames arrived.
                    await self.check_page(source.page)
                if not passed:
                    # Older frames may show the page as it was when it failed.
                    events = [max(events, key=lambda item: item[0])]
                frames = [(due, base64.b64decode(event["data"])) for due, event in events]
                if any(jpeg_size(frame) != PNG_SIZE for _, frame in frames):
                    raise CaptureError("Screencast frame is not native 1080p.")
                if not passed:
                    source.earliest = max(source.earliest, frames[0][0])
                passed = True
                for due, frame in frames:
                    # Chrome compresses frames in parallel, so they can arrive out of order.
                    if due < source.earliest:
                        self.count_drop(source, "queue")
                        continue
                    if len(source.queue) == PLAYOUT_FRAMES:
                        source.queue.popleft()
                        self.count_drop(source, "queue")
                    insort(source.queue, (due, frame), key=lambda item: item[0])
                    if source.frame is None:
                        # The encoder always has a frame, even if none is due yet.
                        source.frame = frame
                source.ready.set()
                if self.active is source:
                    self.captured += len(frames)
            except Exception:
                passed = False
                if self.active is source:
                    self.capture_failed += 1
                await asyncio.sleep(1)
                # Starting again also makes Chrome send the current page.
                with suppress(Exception):
                    await asyncio.wait_for(source.session.send("Page.startScreencast", SCREENCAST), timeout=4)

    async def close_page(self, page):
        if page.is_closed():
            return True
        try:
            await asyncio.wait_for(page.close(), timeout=5)
        except Exception:
            return page.is_closed()
        return True

    async def candidate(self):
        page = None
        accepted = False
        try:
            async with asyncio.timeout(self.config.reload_timeout):
                page = await self.context.new_page()
                response = await page.goto(self.config.source_url, wait_until="domcontentloaded", timeout=0)
                if response is None or not response.ok or page.url != self.config.source_url:
                    raise CaptureError("Page returned an error or unexpected URL.")
                await page.locator(READY).wait_for(state="attached", timeout=0)
                await page.evaluate("document.fonts.ready.then(() => true)")
                await page.wait_for_function("""() => {
                  const selectors = [
                    '.broadcast-header', '#hex-map', '.legend', '.broadcast-summary',
                    '.broadcast-legal',
                  ];
                  const map = document.querySelector('#hex-map');
                  if (innerWidth !== 1280 || innerHeight !== 720 || !map?.querySelector('polygon')) return false;
                  const fits = selector => {
                    const node = document.querySelector(selector);
                    const b = node?.getBoundingClientRect();
                    return b && b.width > 0 && b.height > 0
                      && b.left >= -0.5 && b.top >= -0.5 && b.right <= 1280.5 && b.bottom <= 720.5;
                  };
                  return selectors.every(fits)
                    && [...document.images].every(image => image.complete && image.naturalWidth > 0);
                }""", timeout=0)
                frame = await self.capture_frame(page, require_fresh=True)
                source = Source(page, frame) if self.config.capture_fps == 1 else await self.start_screencast(page)
                accepted = True
                return source
        finally:
            if page is not None and not accepted and not await self.close_page(page):
                self.retired = page

    async def reload(self):
        self.reload_status = "loading"
        LOGGER.info("Reload requested; capturing the current page")
        try:
            if self.retired is not None:
                if not await self.close_page(self.retired):
                    raise CaptureError("A retired page is still closing; retry reload manually.")
                self.retired = None
            candidate = await self.candidate()
            previous, self.active = self.active, candidate
            self.reload_status = "switched"
            self.retired = previous.page
            LOGGER.info("Reload switched to a validated frame")
            if await self.close_page(self.retired):
                self.retired = None
            else:
                LOGGER.warning("Retired page cleanup will be retried on the next reload")
        except CaptureError as error:
            self.reload_status = "failed"
            LOGGER.warning("Reload failed; previous page retained: %s", error)
        except Exception as error:
            self.reload_status = "failed"
            LOGGER.warning("Reload failed; previous page retained (%s)", type(error).__name__)

    async def handle_control(self, reader, writer):
        try:
            command = (await asyncio.wait_for(reader.readline(), timeout=2)).strip()
            if command == b"reload" and self.active is None:
                reply = "Starting; retry after the initial frame is ready."
            elif command == b"reload" and self.reload_task is not None and not self.reload_task.done():
                reply = "Reload already in progress."
            elif command == b"reload" and not self.stop.is_set():
                self.reload_task = asyncio.create_task(self.reload())
                reply = "Reload accepted. Check the capture log or run status."
            elif command == b"stop":
                self.stop.set()
                reply = "Graceful stop requested."
            elif command == b"status":
                reply = (
                    f"capture={'running' if self.active else 'starting'} reload={self.reload_status}"
                    f" captured={self.captured} capture_late={self.capture_late}"
                    f" sent={self.written} repeated={self.repeated} writer_late={self.writer_late}"
                    f" distinct={self.distinct} stream={self.stream} reconnects={self.reconnects}"
                )
            else:
                reply = "Control command unavailable."
            writer.write(f"{reply}\n".encode())
            await writer.drain()
        except (OSError, ValueError, TimeoutError):
            pass
        finally:
            writer.close()

    async def capture_pages(self):
        loop = asyncio.get_running_loop()
        deadline = loop.time() + 1
        while True:
            await asyncio.sleep(max(0, deadline - loop.time()))
            source = self.active
            try:
                # Bound evaluation as well as the screenshot call.
                frame = await asyncio.wait_for(self.capture_frame(source.page), timeout=4)
                if self.active is source:
                    source.frame = frame
                    self.captured += 1
            except Exception:
                if self.active is source:
                    self.capture_failed += 1
            deadline += 1
            if loop.time() >= deadline:
                self.capture_late += 1
                deadline = loop.time() + 1

    def take_frame(self, source, tick):
        """Move the oldest frame due by this tick to source.frame. Return False if none is due."""
        queue = source.queue
        self.buffered = max(self.buffered, len(queue))
        # After FFmpeg stalls or restarts, skip old frames if there is a newer one to send.
        while len(queue) > 1 and queue[0][0] < tick - PLAYOUT_LATE and queue[1][0] <= tick:
            queue.popleft()
            self.count_drop(source, "queue")
        if not queue or queue[0][0] > tick:
            return False
        source.earliest, source.frame = queue.popleft()
        self.played += 1
        self.played_seconds += asyncio.get_running_loop().time() - source.earliest + PLAYOUT_DELAY
        return True

    async def pace_encoder(self, writer):
        loop = asyncio.get_running_loop()
        period = 1 / self.config.capture_fps
        deadline = loop.time()
        last_frame = None
        since_change = 0
        empty = 0
        while True:
            await asyncio.sleep(max(0, deadline - loop.time()))
            source = self.active
            # The queue is always empty at 1 fps, where capture_pages sets the frame.
            if not self.take_frame(source, deadline):
                empty += 1
            frame = source.frame
            since_change += 1
            if frame is last_frame:
                self.repeated += 1
            elif frame != last_frame:
                self.distinct += 1
                if since_change * period <= MOVING_GAP:
                    self.moving_distinct += 1
                    self.moving_sent += since_change
                    self.moving_empty += empty
                since_change = 0
                empty = 0
            writer.write(frame)
            await asyncio.wait_for(writer.drain(), timeout=ENCODER_STALLED)
            last_frame = frame
            self.written += 1
            deadline += period
            if loop.time() >= deadline:
                self.writer_late += 1
                # Catch up after a short delay, so the encoder is not left short of video.
                if loop.time() >= deadline - period + 1:
                    deadline = loop.time() + period

    async def pace_audio(self, output, first_frame):
        """Keep the encoder's audio input open, even while the playlist is silent."""
        blocks = asyncio.Queue(maxsize=5)
        producer = asyncio.create_task(self.music.produce(blocks))
        loop = asyncio.get_running_loop()
        deadline = loop.time()
        samples = 0
        try:
            while True:
                # PCM timestamps follow the same media clock as the submitted image frames.
                # Allow a small lead so FFmpeg can probe and interleave both pipe inputs.
                video_samples = (self.written - first_frame) * AUDIO_RATE // self.config.capture_fps
                if samples >= video_samples + MUSIC_LEAD_SAMPLES:
                    await asyncio.sleep(MUSIC_BLOCK_SECONDS)
                    continue
                await asyncio.sleep(max(0, deadline - loop.time()))
                try:
                    block = blocks.get_nowait()
                except asyncio.QueueEmpty:
                    block = MUSIC_SILENCE
                await loop.sock_sendall(output, block)
                samples += MUSIC_BLOCK_SAMPLES
                deadline += MUSIC_BLOCK_SECONDS
        except ConnectionError:
            # FFmpeg closed its end. The existing encoder wait handles reconnects.
            pass
        finally:
            producer.cancel()
            result, = await asyncio.gather(producer, return_exceptions=True)
            if isinstance(result, Exception):
                LOGGER.warning("Music decoder stopped (%s)", type(result).__name__)

    async def read_encoder_progress(self, reader):
        fields = {b"frame", b"drop_frames", b"out_time_us", b"speed"}
        while line := await reader.readline():
            name, _, value = line.strip().partition(b"=")
            # FFmpeg also reports once as it closes, with "end".
            if name == b"progress" and value == b"continue" and self.stream != "sending":
                self.stream = "sending"
                LOGGER.info("FFmpeg is sending")
            if name in fields and re.fullmatch(rb"[0-9. xN/A-]+", value):
                self.encoder_progress[name.decode()] = value.decode()
                if name == b"out_time_us" and value.isdigit():
                    self.encoded = (asyncio.get_running_loop().time(), int(value) / 1_000_000)

    async def run_encoder(self, record_path, stream_key):
        """Send frames until capture is stopped or the encoder fails. Return why it failed."""
        self.stream, self.encoder_progress, self.encoded = "connecting", {}, (0.0, 0)
        if self.music is None:
            encoder = await open_encoder(self.config, record_path, stream_key)
            return await self.drive_encoder(encoder, record_path)
        receive, send = socket.socketpair()
        with send:
            send.setblocking(False)
            with receive:
                encoder = await open_encoder(self.config, record_path, stream_key, audio_fd=receive.fileno())
            return await self.drive_encoder(encoder, record_path, audio_socket=send)

    async def drive_encoder(self, encoder, record_path, audio_socket=None):
        progress = asyncio.create_task(self.read_encoder_progress(encoder.stdout))
        pace = asyncio.create_task(self.pace_encoder(encoder.stdin))
        tasks = [pace, asyncio.create_task(encoder.wait()), asyncio.create_task(self.stop.wait())]
        feeders = []
        if audio_socket is not None:
            feeders.append(asyncio.create_task(self.pace_audio(audio_socket, self.written)))
        try:
            await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            error = pace.exception() if pace.done() else None
            if isinstance(error, TimeoutError):
                return f"FFmpeg accepted no frames for {ENCODER_STALLED} seconds, so it could not send"
            if error is not None and not isinstance(error, ConnectionError):
                return f"Sending frames failed ({type(error).__name__})"
            return "FFmpeg stopped by itself"
        finally:
            for task in tasks + feeders:
                task.cancel()
            await asyncio.gather(*tasks, *feeders, return_exceptions=True)
            if audio_socket is not None:
                audio_socket.close()
            # A failed connection cannot send what is left, so do not wait long for it.
            await close_encoder(encoder, 15 if self.stop.is_set() or record_path else 2)
            # Let the last progress and error lines arrive.
            readers = [progress, *filter(None, [getattr(encoder, "_stderr_task", None)])]
            _, unfinished = await asyncio.wait(readers, timeout=2)
            for task in unfinished:
                task.cancel()
            await asyncio.gather(*readers, return_exceptions=True)

    async def send_stream(self, record_path, stream_key):
        failures = 0
        while True:
            reason = await self.run_encoder(record_path, stream_key)
            if self.stop.is_set():
                return
            if record_path is not None:
                raise CaptureError(f"{reason}; capture stopped.")
            # With a queue, up to that much of the encoded video may not have been sent.
            if self.encoded[1] >= RECOVERED + self.config.upload_buffer_seconds:
                failures = 0
            delay = RECONNECT_WAITS[min(failures, len(RECONNECT_WAITS) - 1)]
            failures += 1
            self.reconnects += 1
            self.stream = "waiting"
            LOGGER.warning("%s. Reconnecting in %s seconds (attempt %s)", reason, delay, failures)
            with suppress(TimeoutError):
                await asyncio.wait_for(self.stop.wait(), timeout=delay)
            if self.stop.is_set():
                return

    async def periodic_log(self):
        loop = asyncio.get_running_loop()
        while True:
            started, encoded, reconnects = loop.time(), self.encoded, self.reconnects
            distinct, moving_distinct, moving_sent = self.distinct, self.moving_distinct, self.moving_sent
            received, moving_received, moving_seconds = self.received, self.moving_received, self.moving_seconds
            acknowledged, acknowledge_seconds = self.acknowledged, self.acknowledge_seconds
            dropped, moving_empty, untimed = dict(self.dropped), self.moving_empty, self.untimed
            played, played_seconds = self.played, self.played_seconds
            self.buffered = 0
            await asyncio.sleep(self.config.log_interval)
            moving_sent = self.moving_sent - moving_sent
            moving_fps = self.config.capture_fps * (self.moving_distinct - moving_distinct) / (moving_sent or 1)
            elapsed = self.encoded[0] - encoded[0]
            LOGGER.info(
                "distinct_fps=%.1f moving_fps=%s encoder_speed=%s",
                (self.distinct - distinct) / (loop.time() - started),
                f"{moving_fps:.1f}" if moving_sent else "-",
                f"{(self.encoded[1] - encoded[1]) / elapsed:.2f}x" if encoded[0] and elapsed and reconnects == self.reconnects else "-",
            )
            if self.config.capture_fps > 1:
                moving_seconds = self.moving_seconds - moving_seconds
                acknowledged = self.acknowledged - acknowledged
                played = self.played - played
                LOGGER.info(
                    "chrome_fps=%.1f chrome_moving_fps=%s ack_ms=%s events_dropped=%s queue_dropped=%s"
                    " moving_empty=%s buffered_max=%s delay_ms=%s untimed=%s",
                    (self.received - received) / (loop.time() - started),
                    f"{(self.moving_received - moving_received) / moving_seconds:.1f}" if moving_seconds else "-",
                    f"{1000 * (self.acknowledge_seconds - acknowledge_seconds) / acknowledged:.0f}" if acknowledged else "-",
                    self.dropped["events"] - dropped["events"], self.dropped["queue"] - dropped["queue"],
                    self.moving_empty - moving_empty, self.buffered,
                    f"{1000 * (self.played_seconds - played_seconds) / played:.0f}" if played else "-",
                    self.untimed - untimed,
                )
            LOGGER.info(
                "capture=%s late=%s failed=%s sent=%s repeated=%s writer_late=%s reload=%s stream=%s reconnects=%s"
                " encoder=%s",
                self.captured, self.capture_late, self.capture_failed, self.written,
                self.repeated, self.writer_late, self.reload_status, self.stream, self.reconnects,
                self.encoder_progress,
            )


async def run_capture(config, record_path, stream_key):
    capture = Capture(config)
    loop = asyncio.get_running_loop()
    for name in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(name, capture.stop.set)

    with exclusive_control(config):
        log_file = RotatingFileHandler(config.log_path, maxBytes=5_000_000, backupCount=3, encoding="utf-8")
        log_file.setFormatter(logging.Formatter(LOG_FORMAT))
        LOGGER.addHandler(log_file)
        LOGGER.info("Capture starting")
        LOGGER.info("Video encoder: %s", config.video_encoder)
        if capture.music is not None:
            LOGGER.info("Music enabled. Using silence when no decoded audio is ready")
        if config.video_encoder == "h264_videotoolbox":
            await check_hardware_encoder(config)
        # A recording is written directly, without the queue.
        if record_path is None and config.upload_buffer_seconds:
            await check_fifo_muxer(config)
            LOGGER.info("Upload buffer: %s seconds", config.upload_buffer_seconds)
        server = await asyncio.start_unix_server(capture.handle_control, path=config.socket_path, limit=256)
        try:
            async with server, async_playwright() as playwright:
                browser = await playwright.chromium.launch(
                    channel="chrome", headless=True, args=SCREENCAST_BROWSER if config.capture_fps > 1 else [],
                )
                tasks = []
                stop_task = asyncio.create_task(capture.stop.wait())
                try:
                    capture.context = await browser.new_context(
                        viewport={"width": WIDTH, "height": HEIGHT}, device_scale_factor=DEVICE_SCALE,
                        reduced_motion="reduce", service_workers="block",
                    )
                    await capture.context.route("**/*", capture.route)
                    # Move the page's camera at the same rate as the stream.
                    await capture.context.add_init_script(f"window.ukaqBroadcastFps = {config.stream_fps}")
                    startup = asyncio.create_task(capture.candidate())
                    tasks.append(startup)
                    await asyncio.wait((startup, stop_task), return_when=asyncio.FIRST_COMPLETED)
                    if capture.stop.is_set():
                        return
                    capture.active = startup.result()
                    LOGGER.info(
                        "Capturing 1920×1080 at up to %s fps; streaming at %s fps and %s",
                        config.capture_fps, config.stream_fps, config.video_bitrate,
                    )
                    tasks.append(asyncio.create_task(capture.periodic_log()))
                    if config.capture_fps == 1:
                        tasks.append(asyncio.create_task(capture.capture_pages()))
                    await capture.send_stream(record_path, stream_key)
                finally:
                    cancellable = [stop_task, *tasks]
                    if capture.reload_task is not None:
                        cancellable.append(capture.reload_task)
                    for task in cancellable:
                        task.cancel()
                    await asyncio.gather(*cancellable, return_exceptions=True)
                    with suppress(TimeoutError):
                        await asyncio.wait_for(browser.close(), timeout=8)
        finally:
            config.socket_path.unlink(missing_ok=True)
            LOGGER.info("Capture ended (%s)", "stop requested" if capture.stop.is_set() else "not requested")


async def send_control(config, command):
    try:
        async with asyncio.timeout(3):
            reader, writer = await asyncio.open_unix_connection(config.socket_path)
            try:
                writer.write(f"{command}\n".encode())
                await writer.drain()
                reply = await reader.readline()
                if not reply:
                    raise CaptureError("Capture controller closed the connection without replying.")
                print(reply.decode().strip())
            finally:
                writer.close()
                await writer.wait_closed()
    except (OSError, TimeoutError):
        raise CaptureError("No reachable capture controller for this configuration.") from None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    start = commands.add_parser("start")
    output = start.add_mutually_exclusive_group(required=True)
    output.add_argument("--record", type=Path, metavar="NEW_LOCAL_FLV")
    output.add_argument("--rtmps", action="store_true")
    for command in ("status", "reload", "stop"):
        commands.add_parser(command)
    args = parser.parse_args()

    logging.basicConfig(level=logging.INFO, format=LOG_FORMAT)
    try:
        config = read_config()
        if args.command != "start":
            asyncio.run(send_control(config, args.command))
            return 0
        record_path = args.record.expanduser().absolute() if args.record else None
        stream_key = None
        if record_path is not None and (
            record_path.suffix.lower() != ".flv" or record_path.exists() or record_path.is_symlink()
        ):
            raise CaptureError("Choose a new local .flv file for recording.")
        if args.rtmps:
            stream_key = read_stream_key()
            if stream_key is None:
                if not sys.stdin.isatty():
                    raise CaptureError(f"Set {STREAM_KEY} in .env, or start from an interactive Terminal session.")
                with warnings.catch_warnings():
                    warnings.simplefilter("error", GetPassWarning)
                    stream_key = getpass("Stream key: ").strip()
            if not re.fullmatch(r"[A-Za-z0-9_-]{5,128}", stream_key):
                raise CaptureError("The stream key does not match the supported format.")
        asyncio.run(run_capture(config, record_path, stream_key))
        return 0
    except (CaptureError, ConfigError) as error:
        LOGGER.error("%s", error)
    except KeyboardInterrupt:
        return 130
    except Exception as error:
        LOGGER.error("Capture failed (%s).", type(error).__name__)
    return 1


if __name__ == "__main__":
    sys.exit(main())
