#!/usr/bin/env python3
"""Local UK AQ livestream capture. Run with the Playwright virtual environment."""

import argparse
import asyncio
from contextlib import contextmanager, suppress
from dataclasses import dataclass
import fcntl
from getpass import GetPassWarning, getpass
import logging
import os
from pathlib import Path
import re
import signal
import stat
import struct
import sys
from urllib.parse import urlsplit
import warnings

from playwright.async_api import async_playwright

from livestream_config import STREAM_KEY, ConfigError, read_config, read_stream_key

LOGGER = logging.getLogger("ukaq.capture")
WIDTH, HEIGHT = 1280, 720
DEVICE_SCALE = 1.5
PNG_SIZE = (1920, 1080)
CAPTURE_PERIOD = 1.0
SCREENSHOT_TIMEOUT_MS = 2500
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


def encoder_arguments(config, output):
    return [
        config.ffmpeg, "-hide_banner", "-loglevel", "error", "-nostats", "-nostdin", "-n",
        "-stats_period", "10", "-progress", "pipe:1",
        "-f", "image2pipe", "-framerate", "1", "-c:v", "png", "-i", "pipe:0",
        "-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=44100",
        "-map", "0:v:0", "-map", "1:a:0", "-vf", "fps=10,format=yuv420p",
        "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-threads:v", "2",
        "-b:v", "6M", "-minrate", "6M", "-maxrate", "6M", "-bufsize", "12M",
        "-g", "20", "-keyint_min", "20", "-sc_threshold", "0",
        "-x264-params", "nal-hrd=cbr:force-cfr=1",
        "-c:a", "aac", "-b:a", "128k", "-ar", "44100", "-shortest",
        *output, "-f", "flv",
    ]


async def open_encoder(config, record_path, stream_key):
    env = dict(os.environ)
    env.pop("FFREPORT", None)
    options = {
        "stdin": asyncio.subprocess.PIPE,
        "stdout": asyncio.subprocess.PIPE,
        "stderr": asyncio.subprocess.DEVNULL,
        "env": env,
    }
    if record_path is not None:
        return await asyncio.create_subprocess_exec(
            *encoder_arguments(config, []), str(record_path), **options,
        )

    options["stderr"] = asyncio.subprocess.PIPE

    process = await asyncio.create_subprocess_exec(
        *encoder_arguments(config, ["-rtmp_playpath", stream_key]),
        config.rtmps_base,
        **options,
    )

    async def report_errors():
        while line := await process.stderr.readline():
            message = line.decode("utf-8", errors="replace")
            for private in (stream_key, config.rtmps_base, urlsplit(config.rtmps_base).hostname):
                message = message.replace(private, "[REDACTED]")
            print("FFmpeg:", message.rstrip(), flush=True)

    process._stderr_task = asyncio.create_task(report_errors())
    return process


async def close_encoder(process):
    if process.stdin:
        process.stdin.close()
    for action, seconds in (("wait", 15), ("terminate", 5), ("kill", 5)):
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


@dataclass
class Source:
    page: object
    frame: bytes


class Capture:
    def __init__(self, config):
        self.config = config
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

    async def capture_frame(self, page, require_fresh=False):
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
        frame = await page.screenshot(type="png", scale="device", animations="disabled", timeout=SCREENSHOT_TIMEOUT_MS)
        if (
            page.url != self.config.source_url or frame[:16] != b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR"
            or struct.unpack(">II", frame[16:24]) != PNG_SIZE
        ):
            raise CaptureError("Frame failed the authorised URL or native 1080p checks.")
        return frame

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
                    '.broadcast-provisional', '#ukaq-site-footer',
                  ];
                  const map = document.querySelector('#hex-map');
                  if (innerWidth !== 1280 || innerHeight !== 720 || !map?.querySelector('polygon')) return false;
                  if (!document.querySelector('#ukaq-site-footer .ukaq-site-footer-source')) return false;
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
                accepted = True
                return Source(page, frame)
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
        deadline = loop.time() + CAPTURE_PERIOD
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
            deadline += CAPTURE_PERIOD
            if loop.time() >= deadline:
                self.capture_late += 1
                deadline = loop.time() + CAPTURE_PERIOD

    async def pace_encoder(self, writer):
        loop = asyncio.get_running_loop()
        deadline = loop.time()
        last_frame = None
        while True:
            await asyncio.sleep(max(0, deadline - loop.time()))
            frame = self.active.frame
            if frame is last_frame:
                self.repeated += 1
            writer.write(frame)
            await asyncio.wait_for(writer.drain(), timeout=10)
            last_frame = frame
            self.written += 1
            deadline += CAPTURE_PERIOD
            if loop.time() >= deadline:
                self.writer_late += 1
                deadline = loop.time() + CAPTURE_PERIOD

    async def read_encoder_progress(self, reader):
        fields = {b"frame", b"drop_frames", b"out_time_us", b"speed"}
        while line := await reader.readline():
            name, _, value = line.strip().partition(b"=")
            if name in fields and re.fullmatch(rb"[0-9. xN/A-]+", value):
                self.encoder_progress[name.decode()] = value.decode()

    async def periodic_log(self):
        while True:
            await asyncio.sleep(self.config.log_interval)
            LOGGER.info(
                "capture=%s late=%s failed=%s sent=%s repeated=%s writer_late=%s reload=%s encoder=%s",
                self.captured, self.capture_late, self.capture_failed, self.written,
                self.repeated, self.writer_late, self.reload_status, self.encoder_progress,
            )


async def run_capture(config, record_path, stream_key):
    capture = Capture(config)
    loop = asyncio.get_running_loop()
    for name in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(name, capture.stop.set)

    with exclusive_control(config):
        server = await asyncio.start_unix_server(capture.handle_control, path=config.socket_path, limit=256)
        try:
            async with server, async_playwright() as playwright:
                browser = await playwright.chromium.launch(channel="chrome", headless=True)
                encoder = None
                progress = None
                tasks = []
                stop_task = asyncio.create_task(capture.stop.wait())
                try:
                    capture.context = await browser.new_context(
                        viewport={"width": WIDTH, "height": HEIGHT}, device_scale_factor=DEVICE_SCALE,
                        reduced_motion="reduce", service_workers="block",
                    )
                    await capture.context.route("**/*", capture.route)
                    startup = asyncio.create_task(capture.candidate())
                    tasks.append(startup)
                    await asyncio.wait((startup, stop_task), return_when=asyncio.FIRST_COMPLETED)
                    if capture.stop.is_set():
                        return
                    capture.active = startup.result()
                    encoder = await open_encoder(config, record_path, stream_key)
                    LOGGER.info("Capturing 1920×1080 at one screenshot/second; 10 fps encoder started")
                    watch = asyncio.create_task(encoder.wait())
                    pace = asyncio.create_task(capture.pace_encoder(encoder.stdin))
                    progress = asyncio.create_task(capture.read_encoder_progress(encoder.stdout))
                    tasks.extend((watch, pace, asyncio.create_task(capture.capture_pages()),
                                  asyncio.create_task(capture.periodic_log())))
                    await asyncio.wait((watch, pace, stop_task), return_when=asyncio.FIRST_COMPLETED)
                    if not capture.stop.is_set():
                        raise CaptureError("Encoder exited or stopped accepting frames; capture stopped.")
                finally:
                    cancellable = [stop_task, *tasks]
                    if capture.reload_task is not None:
                        cancellable.append(capture.reload_task)
                    for task in cancellable:
                        task.cancel()
                    await asyncio.gather(*cancellable, return_exceptions=True)
                    try:
                        if encoder is not None:
                            await close_encoder(encoder)
                    finally:
                        if progress is not None:
                            progress.cancel()
                            await asyncio.gather(progress, return_exceptions=True)
                        with suppress(TimeoutError):
                            await asyncio.wait_for(browser.close(), timeout=8)
        finally:
            config.socket_path.unlink(missing_ok=True)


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

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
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
