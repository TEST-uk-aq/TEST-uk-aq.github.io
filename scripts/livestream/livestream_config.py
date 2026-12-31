"""Read the livestream settings from the checkout's Git-ignored .env file.

Messages name settings but never include their values.
"""

from dataclasses import dataclass
import os
from pathlib import Path
import re
from typing import Optional
from urllib.parse import urlsplit

CHECKOUT = Path(__file__).resolve().parents[2]
PREFIX = "UK_AQ_LIVESTREAM_"
STREAM_KEY = PREFIX + "STREAM_KEY"
VIDEO_ENCODERS = ("libx264", "h264_videotoolbox")
REQUIRED = (
    "SOURCE_URL", "CONTROL_DIRECTORY", "RELEASE_DIRECTORY", "CHECKOUT_REMOTES",
    "FFMPEG", "RTMPS_BASE", "ALLOWED_INGEST_HOSTS", "ALLOWED_SCRIPT_URLS",
)


class ConfigError(Exception):
    """A message safe to show the operator."""


@dataclass(frozen=True)
class Config:
    source_url: str
    control_directory: Path
    ffmpeg: str
    rtmps_base: str
    allowed_script_urls: frozenset
    checkout_remotes: frozenset
    release_directory: Path
    reload_timeout: int
    log_interval: int
    capture_fps: int
    video_bitrate: str
    video_encoder: str
    upload_buffer_seconds: int
    music_directory: Optional[Path] = None

    @property
    def stream_fps(self):
        """Rate of the stream and the page's camera. Slower capture repeats frames."""
        return max(10, self.capture_fps)

    @property
    def socket_path(self):
        return self.control_directory / "capture.sock"

    @property
    def log_path(self):
        return self.control_directory / "capture.log"

    @property
    def port(self):
        return urlsplit(self.source_url).port

    @property
    def current(self):
        """Symbolic link to the published release. Publishing replaces this link."""
        return self.release_directory / "current"


def read_settings():
    """Return only the livestream entries, using the same line format as serve.py."""
    settings = {}
    try:
        with (CHECKOUT / ".env").open(encoding="utf-8") as file:
            for raw_line in file:
                key, separator, value = raw_line.strip().partition("=")
                key, value = key.strip(), value.strip()
                if not separator or not key.startswith(PREFIX):
                    continue
                if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
                    value = value[1:-1]
                settings[key.removeprefix(PREFIX)] = value
    except FileNotFoundError:
        raise ConfigError("The checkout has no .env file. See scripts/livestream/env.example.") from None
    except (OSError, ValueError) as error:
        raise ConfigError(f"Cannot read the checkout's .env file ({type(error).__name__}).") from None
    return settings


def read_stream_key():
    """Return the stream key, or None if it is absent or empty."""
    return read_settings().get("STREAM_KEY") or None


def comma_list(value):
    return frozenset(item.strip() for item in value.split(",") if item.strip())


def read_config():
    settings = read_settings()
    missing = [PREFIX + name for name in REQUIRED if not settings.get(name)]
    if missing:
        raise ConfigError(f"Missing from the checkout's .env: {', '.join(missing)}. See scripts/livestream/env.example.")
    try:
        reload_timeout = int(settings.get("RELOAD_TIMEOUT_SECONDS") or 65)
        log_interval = int(settings.get("LOG_INTERVAL_SECONDS") or 60)
        capture_fps = int(settings.get("CAPTURE_FPS") or 1)
    except ValueError:
        raise ConfigError("The reload timeout, log interval and capture rate must be whole numbers.") from None
    upload_buffer = settings.get("UPLOAD_BUFFER_SECONDS") or "0"
    if not re.fullmatch(r"[0-9]{1,2}", upload_buffer) or int(upload_buffer) > 60:
        raise ConfigError(f"{PREFIX}UPLOAD_BUFFER_SECONDS must be a whole number from 0 to 60.")
    music_directory = settings.get("MUSIC_DIRECTORY", "")

    config = Config(
        source_url=settings["SOURCE_URL"],
        control_directory=Path(settings["CONTROL_DIRECTORY"]).expanduser().absolute(),
        ffmpeg=settings["FFMPEG"],
        rtmps_base=settings["RTMPS_BASE"],
        allowed_script_urls=comma_list(settings["ALLOWED_SCRIPT_URLS"]),
        checkout_remotes=comma_list(settings["CHECKOUT_REMOTES"]),
        release_directory=Path(settings["RELEASE_DIRECTORY"]).expanduser().absolute(),
        reload_timeout=reload_timeout,
        log_interval=log_interval,
        capture_fps=capture_fps,
        video_bitrate=settings.get("VIDEO_BITRATE") or "6M",
        video_encoder=settings.get("VIDEO_ENCODER") or VIDEO_ENCODERS[0],
        upload_buffer_seconds=int(upload_buffer),
        music_directory=CHECKOUT / music_directory if music_directory.strip() else None,
    )
    try:
        source, ingest = urlsplit(config.source_url), urlsplit(config.rtmps_base)
        host = source.hostname or ""
        valid_source = (
            source.scheme == "http"
            and (host in ("localhost", "127.0.0.1") or host.endswith(".localhost"))
            and source.netloc == f"{host}:{source.port}"
            and source.port and source.path == "/livestream/" and not source.fragment
        )
        valid_ingest = (
            ingest.scheme == "rtmps" and ingest.hostname in comma_list(settings["ALLOWED_INGEST_HOSTS"])
            and ingest.netloc == f"{ingest.hostname}:443" and ingest.path == "/live2/"
            and not (ingest.query or ingest.fragment)
        )
    except ValueError:
        valid_source = valid_ingest = False
    if not valid_source or not valid_ingest:
        raise ConfigError("Expected an exact loopback /livestream/ URL and a key-free RTMPS base on an allowed host.")
    if not 5 <= config.reload_timeout <= 180 or not 5 <= config.log_interval <= 3600:
        raise ConfigError("The reload timeout or log interval is out of range.")
    if not 1 <= config.capture_fps <= 30:
        raise ConfigError("The capture rate must be from 1 to 30 frames a second.")
    bitrate = re.fullmatch(r"([1-9][0-9]{0,4})(k|M)", config.video_bitrate)
    if not bitrate or not 500 <= int(bitrate[1]) * (1000 if bitrate[2] == "M" else 1) <= 20_000:
        raise ConfigError("The video bitrate must be a whole number from 500k to 20M, such as 2500k or 6M.")
    if config.video_encoder not in VIDEO_ENCODERS:
        raise ConfigError(f"{PREFIX}VIDEO_ENCODER must be {' or '.join(VIDEO_ENCODERS)}.")
    if len(os.fsencode(config.socket_path)) >= 104:
        raise ConfigError("The control socket path is too long. Use a shorter control directory.")

    # The control directory also holds the capture log.
    for name, directory in (("release", config.release_directory), ("control", config.control_directory)):
        path = directory.resolve()
        if path.is_relative_to(CHECKOUT) or any(
            part.startswith("Dropbox") or part == "CloudStorage" for part in path.parts
        ):
            raise ConfigError(f"The {name} directory must be outside the repository and Dropbox.")
    return config
