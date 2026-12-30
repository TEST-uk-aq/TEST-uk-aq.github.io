#!/usr/bin/env python3
"""End the YouTube broadcast and start the next one before it reaches 12 hours.

Runs beside capture on the capture Mac. Needs Python 3.9 or later and no packages.
"""

import argparse
import base64
from contextlib import contextmanager, suppress
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
import fcntl
import hashlib
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import logging
from logging.handlers import RotatingFileHandler
import os
from pathlib import Path
import re
import secrets
import stat
import sys
import tempfile
import threading
import time
import urllib.error
from urllib.parse import parse_qs, urlencode, urlsplit
import urllib.request
import webbrowser
from zoneinfo import ZoneInfo

from livestream_config import CHECKOUT, PREFIX, ConfigError, read_config, read_settings

LOGGER = logging.getLogger("ukaq.youtube")
LOG_FORMAT = "%(asctime)s %(levelname)s %(message)s"
YOUTUBE = PREFIX + "YOUTUBE_"
AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth"
TOKEN_URL = "https://oauth2.googleapis.com/token"
API_URL = "https://youtube.googleapis.com/youtube/v3/"
SCOPE = "https://www.googleapis.com/auth/youtube"
BROADCAST_PARTS = "id,snippet,contentDetails,status"
SIGN_IN_SECONDS = 300
CHECK_SECONDS = 300
# Seconds to wait before trying again after a failure. The last value repeats.
RETRY_WAITS = (15, 30, 60, 120)
# Past the limit, how long to keep a broadcast on air while no video is arriving.
GRACE_SECONDS = 300
# How long to watch a broadcast that is starting before checking everything again.
START_SECONDS = 60
# Broadcast IDs kept in the state file.
STATE_LIMIT = 20
NOT_STARTED = ("created", "ready")
ON_AIR = ("liveStarting", "live")
TESTING = ("testStarting", "testing")


class RolloverError(Exception):
    """A message safe to print and log."""


class ApiError(RolloverError):
    """A failed request, described only by its status and reason."""

    def __init__(self, action, status, reason):
        hint = " Run auth again, then restart this program." if reason == "invalid_grant" else ""
        super().__init__(f"Could not {action} ({status or 'no reply'} {reason}).{hint}")
        self.status = status
        self.reason = reason


@dataclass(frozen=True)
class Settings:
    client_id: str
    client_secret: str = field(repr=False)
    refresh_token: str = field(repr=False, default="")
    stream_name: str = ""
    title: str = ""
    description: str = ""
    privacy: str = ""
    category_id: str = ""
    rollover_minutes: int = 710


def check_minutes(value):
    if not 5 <= value <= 710:
        raise ConfigError("The rollover time must be from 5 to 710 minutes.")
    return value


def read_youtube_settings(signing_in=False):
    entries = read_settings()

    def get(name):
        return entries.get("YOUTUBE_" + name, "")

    required = ["CLIENT_ID", "CLIENT_SECRET"]
    if not signing_in:
        required += ["REFRESH_TOKEN", "STREAM_NAME", "TITLE", "PRIVACY"]
    missing = [YOUTUBE + name for name in required if not get(name)]
    if missing:
        raise ConfigError(f"Missing from the checkout's .env: {', '.join(missing)}. See scripts/livestream/env.example.")
    if signing_in:
        return Settings(get("CLIENT_ID"), get("CLIENT_SECRET"))

    try:
        minutes = int(get("ROLLOVER_MINUTES") or 710)
    except ValueError:
        raise ConfigError(f"{YOUTUBE}ROLLOVER_MINUTES must be a whole number.") from None
    title, description = get("TITLE"), get("DESCRIPTION")
    longest_title = title.replace("{started}", "00 Sep 0000, 00:00")
    if len(longest_title) > 100 or any(mark in title for mark in "<>"):
        raise ConfigError(f"{YOUTUBE}TITLE must be at most 100 characters with the date, without < or >.")
    if len(description) > 5000 or any(mark in description for mark in "<>"):
        raise ConfigError(f"{YOUTUBE}DESCRIPTION must be at most 5000 characters, without < or >.")
    if get("PRIVACY") not in ("public", "unlisted", "private"):
        raise ConfigError(f"{YOUTUBE}PRIVACY must be public, unlisted or private.")
    if get("CATEGORY_ID") and not re.fullmatch(r"[0-9]{1,4}", get("CATEGORY_ID")):
        raise ConfigError(f"{YOUTUBE}CATEGORY_ID must be a number.")
    return Settings(
        client_id=get("CLIENT_ID"),
        client_secret=get("CLIENT_SECRET"),
        refresh_token=get("REFRESH_TOKEN"),
        stream_name=get("STREAM_NAME"),
        title=title,
        description=description,
        privacy=get("PRIVACY"),
        category_id=get("CATEGORY_ID"),
        rollover_minutes=check_minutes(minutes),
    )


# Requests to Google. Nothing sent or received is ever printed or logged.

class NoRedirects(urllib.request.HTTPRedirectHandler):
    """Never pass a sign-in header on to another address."""

    def redirect_request(self, *args, **kwargs):
        return None


OPENER = urllib.request.build_opener(NoRedirects)


def safe_code(value):
    return value if isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_.]{1,64}", value) else "unknown"


def send(action, request):
    try:
        with OPENER.open(request, timeout=30) as response:
            reply = json.load(response)
        if not isinstance(reply, dict):
            raise ValueError
        return reply
    except urllib.error.HTTPError as error:
        reason = "unknown"
        with suppress(Exception):
            detail = json.loads(error.read())["error"]
            reason = safe_code(detail if isinstance(detail, str) else detail["errors"][0]["reason"])
        raise ApiError(action, error.code, reason) from None
    except urllib.error.URLError as error:
        raise ApiError(action, None, type(error.reason).__name__) from None
    except (OSError, ValueError, http.client.HTTPException) as error:
        raise ApiError(action, None, type(error).__name__) from None


def token_request(action, settings, fields):
    fields = {"client_id": settings.client_id, "client_secret": settings.client_secret, **fields}
    return send(action, urllib.request.Request(TOKEN_URL, data=urlencode(fields).encode(), method="POST"))


class YouTube:
    def __init__(self, settings, access_token=None):
        self.settings = settings
        self.token = access_token
        self.expires = time.time() + 300 if access_token else 0

    def access_token(self):
        if self.token is None or time.time() >= self.expires:
            reply = token_request("refresh the sign-in", self.settings, {
                "grant_type": "refresh_token", "refresh_token": self.settings.refresh_token,
            })
            token, lifetime = reply.get("access_token"), reply.get("expires_in")
            if not isinstance(token, str) or not isinstance(lifetime, int):
                raise ApiError("refresh the sign-in", 200, "incompleteReply")
            self.token, self.expires = token, time.time() + lifetime - 60
        return self.token

    def call(self, action, method, path, params, body=None):
        url = f"{API_URL}{path}?{urlencode(params)}"
        for attempt in (1, 2):
            headers = {"Authorization": f"Bearer {self.access_token()}"}
            data = None if method == "GET" else b""
            if body is not None:
                headers["Content-Type"] = "application/json"
                data = json.dumps(body).encode()
            try:
                return send(action, urllib.request.Request(url, data=data, headers=headers, method=method))
            except ApiError as error:
                # The access token can stop working before its time. Get another once.
                if error.status != 401 or attempt == 2:
                    raise
                self.token = None

    def list_all(self, action, path, params):
        items, page = [], None
        for _ in range(100):
            reply = self.call(action, "GET", path, {**params, "pageToken": page} if page else params)
            items += reply.get("items", [])
            page = reply.get("nextPageToken")
            if not page:
                return items
        raise RolloverError(f"Could not {action} (too many pages).")

    def channel_name(self):
        items = self.call("read the channel", "GET", "channels", {"part": "snippet", "mine": "true"}).get("items")
        if not items:
            raise RolloverError("The signed-in account has no YouTube channel.")
        return items[0]["snippet"]["title"]

    def streams(self):
        # Never ask for the cdn part. It holds the stream key.
        return self.list_all("list the streams", "liveStreams", {
            "part": "id,snippet,status", "mine": "true", "maxResults": 50,
        })

    def broadcasts(self, status):
        return self.list_all(f"list {status} broadcasts", "liveBroadcasts", {
            "part": BROADCAST_PARTS, "broadcastStatus": status, "maxResults": 50,
        })

    def broadcasts_by_id(self, ids):
        return self.list_all("read broadcasts", "liveBroadcasts", {"part": BROADCAST_PARTS, "id": ",".join(ids)})

    def insert(self, body):
        return self.call("create a broadcast", "POST", "liveBroadcasts", {"part": "snippet,contentDetails,status"}, body)

    def bind(self, broadcast_id, stream_id):
        return self.call("bind the broadcast", "POST", "liveBroadcasts/bind", {
            "id": broadcast_id, "streamId": stream_id, "part": BROADCAST_PARTS,
        })

    def set_privacy(self, broadcast_id, privacy):
        return self.call(
            "set the broadcast's privacy", "PUT", "liveBroadcasts", {"part": "status"},
            {"id": broadcast_id, "status": {"privacyStatus": privacy}},
        )

    def transition(self, broadcast_id, status):
        return self.call(f"make the broadcast {status}", "POST", "liveBroadcasts/transition", {
            "id": broadcast_id, "broadcastStatus": status, "part": BROADCAST_PARTS,
        })


# Sign-in

def save_refresh_token(token):
    """Replace only the refresh token line of .env, keeping the file's permissions."""
    name = (YOUTUBE + "REFRESH_TOKEN").encode()
    entry = name + b"=" + token.encode("ascii")
    try:
        path = (CHECKOUT / ".env").resolve(strict=True)
        original = path.read_bytes()
        mode = stat.S_IMODE(path.stat().st_mode)
        lines = original.splitlines(keepends=True)
        found = False
        for index, line in enumerate(lines):
            key, separator, _ = line.partition(b"=")
            if separator and key.strip() == name:
                lines[index] = entry + line[len(line.rstrip(b"\r\n")):]
                found = True
        if not found:
            newline = b"\r\n" if b"\r\n" in original else b"\n"
            if lines and not lines[-1].endswith((b"\r", b"\n")):
                lines[-1] += newline
            lines.append(entry + newline)
        # The name keeps the temporary file ignored by Git and never published or served.
        handle, temporary = tempfile.mkstemp(prefix=".env.", dir=path.parent)
        try:
            with os.fdopen(handle, "wb") as file:
                os.fchmod(file.fileno(), mode)
                file.write(b"".join(lines))
                file.flush()
                os.fsync(file.fileno())
            if path.read_bytes() != original:
                raise RolloverError(".env changed while it was being updated, so nothing was written. Run auth again.")
            os.replace(temporary, path)
        finally:
            Path(temporary).unlink(missing_ok=True)
    except OSError as error:
        raise RolloverError(f"Cannot update the checkout's .env file ({type(error).__name__}).") from None


def receive_code(client_id):
    """Sign in through the browser. Return the code, redirect address and PKCE verifier."""
    verifier = secrets.token_urlsafe(64)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    state = secrets.token_urlsafe(32)
    answer = {}
    received = threading.Event()

    class Callback(BaseHTTPRequestHandler):
        timeout = 10

        def do_GET(self):
            url = urlsplit(self.path)
            query = parse_qs(url.query)
            returned = query.get("state", [""])[0]
            if url.path != "/" or not secrets.compare_digest(returned.encode(), state.encode()):
                self.send_error(404)
                return
            answer["code"] = query.get("code", [""])[0]
            answer["error"] = safe_code(query.get("error", [""])[0])
            message = b"Sign-in received. Close this tab and return to the Terminal."
            try:
                self.send_response(200)
                self.send_header("Content-Type", "text/plain; charset=utf-8")
                self.send_header("Content-Length", str(len(message)))
                self.end_headers()
                self.wfile.write(message)
            finally:
                received.set()

        def log_message(self, *args):
            # Request lines contain the authorisation code.
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Callback)
    server.daemon_threads = True
    server.handle_error = lambda *args: None
    redirect = f"http://127.0.0.1:{server.server_port}"
    url = f"{AUTH_URL}?" + urlencode({
        "client_id": client_id, "redirect_uri": redirect, "response_type": "code", "scope": SCOPE,
        "code_challenge": challenge, "code_challenge_method": "S256", "state": state,
        "access_type": "offline", "prompt": "select_account consent",
    })
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        print("Sign in with the account that owns the YouTube channel. If no browser opens, visit:")
        print(url, flush=True)
        webbrowser.open(url)
        if not received.wait(SIGN_IN_SECONDS):
            raise RolloverError("No sign-in was received. Run auth again.")
    finally:
        server.shutdown()
        server.server_close()
    if not answer.get("code"):
        raise RolloverError(f"Sign-in was refused ({answer.get('error', 'unknown')}).")
    return answer["code"], redirect, verifier


def authorise():
    settings = read_youtube_settings(signing_in=True)
    code, redirect, verifier = receive_code(settings.client_id)
    reply = token_request("complete the sign-in", settings, {
        "grant_type": "authorization_code", "code": code, "code_verifier": verifier, "redirect_uri": redirect,
    })
    token, access = reply.get("refresh_token"), reply.get("access_token")
    if not isinstance(token, str) or not re.fullmatch(r"[A-Za-z0-9._~+/=-]{1,2048}", token) or not access:
        raise RolloverError("Google returned no usable refresh token. Nothing was written.")
    channel = YouTube(settings, access_token=access).channel_name()
    save_refresh_token(token)
    print(f"Signed in to the channel: {channel}")
    print(f"Stored {YOUTUBE}REFRESH_TOKEN in the checkout's .env.")


# Broadcasts

def life(broadcast):
    return broadcast.get("status", {}).get("lifeCycleStatus")


def bound(broadcast):
    return broadcast.get("contentDetails", {}).get("boundStreamId")


def age_of(broadcast):
    """Seconds since YouTube says the broadcast started, or None."""
    started = broadcast.get("snippet", {}).get("actualStartTime")
    if not started:
        return None
    started = datetime.fromisoformat(re.sub(r"\.\d+", "", started).replace("Z", "+00:00"))
    return (datetime.now(timezone.utc) - started).total_seconds()


def duration(seconds):
    minutes, seconds = divmod(max(0, int(seconds)), 60)
    hours, minutes = divmod(minutes, 60)
    return f"{hours}h {minutes:02d}m {seconds:02d}s"


def watch_link(broadcast_id):
    return f"https://www.youtube.com/watch?v={broadcast_id}"


class State:
    """IDs of broadcasts this program created, kept across restarts."""

    def __init__(self, directory):
        self.path = directory / "youtube_rollover.json"

    def ids(self):
        try:
            saved = json.loads(self.path.read_text(encoding="utf-8"))["broadcasts"]
            return [item for item in saved if re.fullmatch(r"[A-Za-z0-9_-]{1,64}", item)]
        except FileNotFoundError:
            return []
        except (ValueError, KeyError, TypeError):
            LOGGER.warning("The state file is not readable, so it is being ignored")
            return []

    def save(self, ids):
        handle, temporary = tempfile.mkstemp(prefix="youtube_rollover.", dir=self.path.parent)
        try:
            with os.fdopen(handle, "w", encoding="utf-8") as file:
                json.dump({"broadcasts": ids[-STATE_LIMIT:]}, file)
                file.flush()
                os.fsync(file.fileno())
            os.replace(temporary, self.path)
        finally:
            Path(temporary).unlink(missing_ok=True)

    def add(self, broadcast_id):
        self.save([item for item in self.ids() if item != broadcast_id] + [broadcast_id])

    def remove(self, broadcast_id):
        self.save([item for item in self.ids() if item != broadcast_id])


class Rollover:
    def __init__(self, youtube, settings, state, minutes):
        self.youtube = youtube
        self.settings = settings
        self.state = state
        self.limit = minutes * 60
        self.london = ZoneInfo("Europe/London")
        # Completed by this process. YouTube's lists can lag behind.
        self.finished = set()

    def stream(self):
        name = self.settings.stream_name
        matches = [item for item in self.youtube.streams() if item.get("snippet", {}).get("title") == name]
        if len(matches) != 1:
            # The setting is not shown, in case the key itself was put there by mistake.
            raise RolloverError(
                f"Expected one reusable stream key with the title in {YOUTUBE}STREAM_NAME, but found {len(matches)}."
            )
        return matches[0]

    def current_broadcasts(self):
        """Live broadcasts, and those this program created, by ID."""
        found = {item["id"]: item for item in self.youtube.broadcasts("active")}
        ids = self.state.ids()
        # Asked for by ID too, because a broadcast that is starting may not be listed as active.
        if ids:
            found.update({item["id"]: item for item in self.youtube.broadcasts_by_id(ids)})
        return {key: item for key, item in found.items() if key not in self.finished}

    def broadcast(self, broadcast_id):
        items = self.youtube.broadcasts_by_id([broadcast_id])
        return items[0] if items else {}

    def looks_like_ours(self, broadcast, stream_id):
        """Recognise a broadcast whose ID was never recorded, such as after a lost reply."""
        snippet, content = broadcast.get("snippet", {}), broadcast.get("contentDetails", {})
        pattern = re.escape(self.settings.title).replace(
            re.escape("{started}"), r"\d{1,2} [A-Za-z]{3,4} \d{4}, \d{2}:\d{2}",
        )
        return (
            re.fullmatch(pattern, snippet.get("title", "")) is not None
            and snippet.get("description", "").strip() == self.settings.description.strip()
            and content.get("enableAutoStart") is False
            and content.get("enableAutoStop") is False
            and content.get("monitorStream", {}).get("enableMonitorStream") is False
            and content.get("boundStreamId") in (None, "", stream_id)
        )

    def unstarted(self, stream_id):
        """A broadcast this program created that has not started, or None."""
        ids = set(self.state.ids())
        found = {key: item for key, item in self.current_broadcasts().items() if key in ids}
        for item in self.youtube.broadcasts("upcoming"):
            if item["id"] in ids or self.looks_like_ours(item, stream_id):
                found[item["id"]] = item
        waiting = [item for key, item in found.items() if life(item) in NOT_STARTED and key not in self.finished]
        return max(
            waiting, default=None,
            key=lambda item: (bound(item) == stream_id, item.get("snippet", {}).get("scheduledStartTime", "")),
        )

    def new_broadcast(self):
        now = datetime.now(self.london)
        scheduled = datetime.now(timezone.utc) + timedelta(minutes=1)
        snippet = {
            "title": self.settings.title.replace("{started}", f"{now.day} {now:%b %Y, %H:%M}"),
            "description": self.settings.description,
            "scheduledStartTime": scheduled.strftime("%Y-%m-%dT%H:%M:%SZ"),
        }
        if self.settings.category_id:
            snippet["categoryId"] = self.settings.category_id
        return {
            "snippet": snippet,
            "status": {"privacyStatus": self.settings.privacy, "selfDeclaredMadeForKids": False},
            "contentDetails": {
                "enableAutoStart": False,
                "enableAutoStop": False,
                "enableDvr": True,
                "recordFromStart": True,
                "latencyPreference": "normal",
                "monitorStream": {"enableMonitorStream": False},
            },
        }

    def prepare(self, stream_id):
        """Return the ID of a broadcast that is bound to the stream and ready to start."""
        broadcast = self.unstarted(stream_id)
        reused = broadcast is not None
        if not reused:
            broadcast = self.youtube.insert(self.new_broadcast())
        broadcast_id = broadcast["id"]
        self.state.add(broadcast_id)
        LOGGER.info("%s broadcast %s", "Reusing unstarted" if reused else "Created", broadcast_id)
        privacy = broadcast.get("status", {}).get("privacyStatus")
        if privacy != self.settings.privacy:
            if reused:
                self.youtube.set_privacy(broadcast_id, self.settings.privacy)
                LOGGER.info("Changed its privacy from %s to %s", privacy, self.settings.privacy)
            else:
                LOGGER.warning("YouTube made it %s, not %s", privacy, self.settings.privacy)
        if bound(broadcast) != stream_id:
            self.youtube.bind(broadcast_id, stream_id)
            LOGGER.info("Bound broadcast %s to the stream", broadcast_id)
        return broadcast_id

    def complete(self, broadcast_id):
        try:
            self.youtube.transition(broadcast_id, "complete")
        except ApiError as error:
            done = error.reason == "redundantTransition" or (
                error.reason == "invalidTransition" and life(self.broadcast(broadcast_id)) == "complete"
            )
            if not done:
                raise
        self.finished.add(broadcast_id)
        LOGGER.info("Completed broadcast %s", broadcast_id)
        self.state.remove(broadcast_id)

    def start(self, broadcast_id):
        """Make a broadcast live. Return the seconds until the next check.

        Raises if it is not live in time, so that further attempts are spaced out.
        """
        try:
            self.youtube.transition(broadcast_id, "live")
        except ApiError as error:
            if error.reason != "redundantTransition":
                raise
        deadline = time.monotonic() + START_SECONDS
        while time.monotonic() < deadline:
            time.sleep(5)
            if life(self.broadcast(broadcast_id)) == "live":
                LOGGER.info("Broadcast %s is live: %s", broadcast_id, watch_link(broadcast_id))
                return 10
        raise RolloverError(f"Broadcast {broadcast_id} is not live yet.")

    def check(self):
        """Look at YouTube and do what is due. Return the seconds until the next check."""
        stream = self.stream()
        receiving = stream.get("status", {}).get("streamStatus") == "active"
        here = [item for item in self.current_broadcasts().values() if bound(item) == stream["id"]]
        on_air = [item for item in here if life(item) in ON_AIR]
        if len(on_air) > 1:
            LOGGER.warning(
                "More than one broadcast is live on the stream, so nothing is changed: %s",
                ", ".join(item["id"] for item in on_air),
            )
            return 60
        if not on_air:
            if any(life(item) in TESTING for item in here):
                LOGGER.info("A broadcast on the stream is being tested, so nothing is changed")
                return 60
            if not receiving:
                LOGGER.info("No broadcast is live. Waiting for video to arrive")
                return 60
            return self.start(self.prepare(stream["id"]))

        current = on_air[0]
        age = age_of(current)
        if life(current) == "liveStarting" or age is None:
            LOGGER.info("Broadcast %s is starting", current["id"])
            return 30
        remaining = self.limit - age
        if remaining > 0:
            LOGGER.info(
                "Broadcast %s: age %s, rollover in %s, stream %s",
                current["id"], duration(age), duration(remaining),
                "receiving video" if receiving else "not receiving video",
            )
            if remaining > 600:
                return CHECK_SECONDS
            return 60 if remaining > 60 else max(5, remaining)

        if not receiving:
            left = GRACE_SECONDS + remaining
            if left > 0:
                LOGGER.warning("Rollover is due but no video is arriving. Keeping broadcast %s", current["id"])
                return max(5, min(30, left))
            LOGGER.warning("Still no video. Completing broadcast %s so its replay is kept", current["id"])
            self.complete(current["id"])
            return 30

        LOGGER.info("Rolling over from broadcast %s", current["id"])
        # A failure here leaves the current broadcast on air.
        following = self.prepare(stream["id"])
        self.complete(current["id"])
        return self.start(following)


# Commands

@contextmanager
def single_instance(directory):
    """Two copies running together could create two broadcasts."""
    lock = os.open(directory / "youtube_rollover.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise RolloverError("The rollover program is already running with this control directory.") from None
        yield
    finally:
        os.close(lock)


def control_directory():
    directory = read_config().control_directory
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise RolloverError("Control directory must be owned by you and private (chmod 700).")
    return directory


def show_status():
    settings = read_youtube_settings()
    rollover = Rollover(YouTube(settings), settings, State(control_directory()), settings.rollover_minutes)
    stream = rollover.stream()
    receiving = stream.get("status", {}).get("streamStatus") == "active"
    print(f"Stream {settings.stream_name!r}: {'receiving video' if receiving else 'not receiving video'}")
    current = [
        item for item in rollover.current_broadcasts().values()
        if bound(item) == stream["id"] and life(item) in ON_AIR + TESTING
    ]
    if not current:
        print("Broadcast: none live on this stream")
    for item in current:
        print(f"Broadcast: {item['id']} ({life(item)}) {item.get('snippet', {}).get('title', '')}")
        print(f"Link: {watch_link(item['id'])}")
        age = age_of(item)
        if age is not None:
            remaining = rollover.limit - age
            due = f"in {duration(remaining)}" if remaining > 0 else "due now"
            print(f"Age: {duration(age)}. Rollover {due} (at {settings.rollover_minutes} minutes).")
    if len(current) > 1:
        print("More than one broadcast is live, so run changes nothing until only one is.")


def run(minutes):
    settings = read_youtube_settings()
    minutes = settings.rollover_minutes if minutes is None else check_minutes(minutes)
    directory = control_directory()
    with single_instance(directory):
        log_file = RotatingFileHandler(
            directory / "youtube_rollover.log", maxBytes=5_000_000, backupCount=3, encoding="utf-8",
        )
        log_file.setFormatter(logging.Formatter(LOG_FORMAT))
        LOGGER.addHandler(log_file)
        rollover = Rollover(YouTube(settings), settings, State(directory), minutes)
        LOGGER.info("Rollover running: each broadcast ends at %s minutes", minutes)
        failures = 0
        try:
            while True:
                try:
                    delay = rollover.check()
                    failures = 0
                except Exception as error:
                    delay = RETRY_WAITS[min(failures, len(RETRY_WAITS) - 1)]
                    failures += 1
                    reason = str(error) if isinstance(error, RolloverError) else f"Check failed ({type(error).__name__})."
                    LOGGER.warning("%s Trying again in %s seconds", reason, delay)
                time.sleep(delay)
        finally:
            LOGGER.info("Rollover stopped. A live broadcast stays live until it is ended")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("auth", help="sign in to the YouTube channel and store the refresh token in .env")
    commands.add_parser("status", help="show the stream and the current broadcast without changing them")
    running = commands.add_parser("run", help="stay running and roll broadcasts over")
    running.add_argument(
        "--rollover-minutes", type=int, metavar="N",
        help="roll over at this age instead of the .env setting, from 5 to 710",
    )
    args = parser.parse_args()

    logging.basicConfig(level=logging.INFO, format=LOG_FORMAT)
    # Only error types are printed for unexpected failures. Their messages could hold a token.
    try:
        if args.command == "auth":
            authorise()
        elif args.command == "status":
            show_status()
        else:
            run(args.rollover_minutes)
        return 0
    except (RolloverError, ConfigError) as error:
        LOGGER.error("%s", error)
    except KeyboardInterrupt:
        return 130
    except Exception as error:
        LOGGER.error("The %s command failed (%s).", args.command, type(error).__name__)
    return 1


if __name__ == "__main__":
    sys.exit(main())
