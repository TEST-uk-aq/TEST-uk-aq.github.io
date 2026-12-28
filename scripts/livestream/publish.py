#!/usr/bin/env python3
"""Publish the livestream page from this checkout to the release folder, then reload capture."""

import argparse
from datetime import datetime
import fcntl
import hashlib
import os
from pathlib import Path, PurePosixPath
import shutil
import socket
import subprocess
import sys
import time
from urllib.error import URLError
from urllib.request import ProxyHandler, build_opener

from livestream_config import CHECKOUT, ConfigError, read_config

# The page builds some asset paths at run time, so copy the whole active site rather than a file list.
EXCLUDED_ROOTS = {"archive", "docs", "logs", "plans", "ref_docs", "tests", "workers"}
REQUIRED_FILES = {
    "livestream/index.html", "scripts/uk_aq_inject_initial_loader.mjs",
    # Shows viewers where to read the data sources and legal notices.
    "images/ukaq.co.uk-v1.svg",
}
MARKER = "livestream-release.txt"


class PublishError(Exception):
    """A message safe to show the operator."""


def site_files():
    listed = subprocess.run(
        ["git", "-C", str(CHECKOUT), "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
        capture_output=True,
    )
    if listed.returncode:
        raise PublishError("Cannot list the website files with git.")
    files = set()
    for name in os.fsdecode(listed.stdout).split("\0"):
        path = PurePosixPath(name)
        if (
            not name or path.parts[0].lower() in EXCLUDED_ROOTS
            # Never publish .env or a conflicted copy of it, whichever way the copy is named.
            or any(part.startswith(".") or part.lower().endswith(".env") for part in path.parts)
            or path.is_relative_to("scripts/livestream")
        ):
            continue
        if (CHECKOUT / name).is_symlink():
            raise PublishError(f"Symbolic links cannot be published: {name}")
        if (CHECKOUT / name).is_file():
            files.add(name)
    if missing := REQUIRED_FILES - files:
        raise PublishError(f"Missing from the checkout: {', '.join(sorted(missing))}")
    return files


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def checkout_digests():
    return {name: digest(CHECKOUT / name) for name in site_files()}


def release_digests(release):
    return {
        path.relative_to(release).as_posix(): digest(path)
        for path in release.rglob("*") if path.is_file() and path != release / MARKER
    }


def show_changes(old, new):
    added, removed = new.keys() - old.keys(), old.keys() - new.keys()
    changed = {name for name in new.keys() & old.keys() if new[name] != old[name]}
    if not old:
        print(f"First release: {len(new)} files.")
        return True
    for label, names in (("Added", added), ("Changed", changed), ("Removed", removed)):
        for name in sorted(names):
            print(f"  {label:<8}{name}")
    if "serve.py" in changed:
        print("serve.py has changed. Restart serve_candidate.py after publishing to use its new version.")
    return bool(added or removed or changed)


def control(config, command):
    """Return the controller's reply, or None if no controller is running."""
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
        client.settimeout(5)
        try:
            client.connect(str(config.socket_path))
        except (FileNotFoundError, ConnectionRefusedError):
            return None
        except OSError as error:
            raise PublishError(f"Cannot contact the capture controller ({type(error).__name__}).") from None
        try:
            client.sendall(f"{command}\n".encode())
            with client.makefile() as replies:
                reply = replies.readline().strip()
        except OSError as error:
            raise PublishError(f"The capture controller did not answer ({type(error).__name__}).") from None
    if not reply:
        raise PublishError("The capture controller closed the connection without answering.")
    return reply


def capture_status(config):
    reply = control(config, "status")
    if reply is None:
        return None
    status = dict(field.split("=", 1) for field in reply.split() if "=" in field)
    if not {"capture", "reload"} <= status.keys():
        raise PublishError("The capture controller gave an unexpected status.")
    return status


def capture_is_running(config):
    status = capture_status(config)
    if status is None:
        return False
    if status["capture"] != "running" or status["reload"] == "loading":
        raise PublishError("Capture is starting or reloading. Try again when it has finished.")
    return True


def check_server(config, release):
    """Check that the page server is serving this release through the current link."""
    origin = f"http://127.0.0.1:{config.port}"
    try:
        with build_opener(ProxyHandler({})).open(f"{origin}/{MARKER}", timeout=10) as response:
            served = response.read(200).decode("utf-8", errors="replace").strip()
    except (URLError, OSError):
        served = None
    if served != release.name:
        raise PublishError(
            f"The page server is not serving release {release.name}. "
            "Stop capture, restart serve_candidate.py from this checkout, then start capture."
        )


def copy_release(config, expected):
    commit = subprocess.run(
        ["git", "-C", str(CHECKOUT), "rev-parse", "--short", "HEAD"], text=True, capture_output=True,
    ).stdout.strip()
    release = config.release_directory / "releases" / f"{datetime.now():%Y%m%d-%H%M%S}-{commit or 'unknown'}"
    release.mkdir(parents=True)
    try:
        for name in sorted(expected):
            target = release / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(CHECKOUT / name, target)
        if release_digests(release) != expected or checkout_digests() != expected:
            raise PublishError("The files changed while copying, or the copy is incomplete. Run publish again.")
        (release / MARKER).write_text(f"{release.name}\n")
    except BaseException:
        shutil.rmtree(release, ignore_errors=True)
        raise
    return release


def point(link, release):
    """Point a link at a release in one step, or remove it if there is no release."""
    if release is None:
        link.unlink(missing_ok=True)
        return
    temporary = link.with_name(f".{link.name}.new")
    temporary.unlink(missing_ok=True)
    temporary.symlink_to(Path("releases") / release.name)
    os.replace(temporary, link)


def reload_capture(config):
    reply = control(config, "reload")
    if reply is None:
        raise PublishError("Capture stopped before the reload.")
    if not reply.startswith("Reload accepted"):
        raise PublishError(f"Reload was not accepted: {reply}")
    print("Reload accepted. Waiting for the new page.", flush=True)
    # The controller may also need up to 10 seconds to close old pages.
    deadline = time.monotonic() + config.reload_timeout + 20
    while time.monotonic() < deadline:
        time.sleep(2)
        status = capture_status(config)
        if status is None:
            raise PublishError("Capture stopped during the reload.")
        if status["reload"] == "switched":
            return
        if status["reload"] == "failed":
            raise PublishError("Reload failed. Capture is still showing the previous page. See the capture log.")
    raise PublishError("Reload did not finish in time. Check the capture status and log.")


def publish(config):
    current = config.current
    if current.is_symlink() and not current.is_dir():
        raise PublishError("The current link points to a missing release.")
    if current.exists() and not current.is_symlink():
        raise PublishError("The current release is not a link created by this script.")
    old_release = current.resolve() if current.is_symlink() else None

    running = capture_is_running(config)
    if running:
        if old_release is None:
            raise PublishError("Capture is running without a published release. Stop it before the first publish.")
        check_server(config, old_release)

    print(f"Checkout: {CHECKOUT}")
    new = checkout_digests()
    if not show_changes(release_digests(old_release) if old_release else {}, new):
        print("Nothing to publish.")
        return
    print("Capture is running and will reload." if running else "Capture is not running. This is for the next start.")
    if input("Publish? Type yes to continue: ").strip().lower() != "yes":
        print("Cancelled. Nothing was changed.")
        return

    release = copy_release(config, new)
    print(f"Copied and verified {len(new)} files.")
    switched = False
    try:
        # Capture may have started or stopped while the question was open.
        running = capture_is_running(config)
        switched = True
        point(current, release)
        if running:
            check_server(config, release)
            reload_capture(config)
    except BaseException:
        if switched:
            point(current, old_release)
            print("Restored the previous release." if old_release else "Removed the unpublished release link.",
                  file=sys.stderr)
        raise
    if old_release:
        point(config.release_directory / "previous", old_release)
    print(f"Published {release.name}." + (" Capture is showing it." if running else " Capture will use it at the next start."))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.parse_args()
    try:
        config = read_config()
        config.release_directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        with (config.release_directory / "publish.lock").open("w") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise PublishError("Another publish is already running.") from None
            publish(config)
        return 0
    except (ConfigError, PublishError) as error:
        print(f"Not published: {error}", file=sys.stderr)
    except (EOFError, KeyboardInterrupt):
        print("\nNot published: interrupted.", file=sys.stderr)
    except OSError as error:
        # The full message could include a path from .env.
        print(f"Not published: {error.strerror or type(error).__name__}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
