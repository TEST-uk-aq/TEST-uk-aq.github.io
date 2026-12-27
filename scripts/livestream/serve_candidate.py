#!/usr/bin/env python3
"""Serve the published livestream release using the website checkout's server handler."""

import argparse
import importlib.util
from functools import partial
import shutil
import subprocess

from livestream_config import CHECKOUT, ConfigError, read_config


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.parse_args()
    try:
        config = read_config()
    except ConfigError as error:
        parser.error(str(error))

    # Keep the link unresolved so that a publish takes effect without a restart.
    site = config.current
    origin = subprocess.run(
        ["git", "-C", str(CHECKOUT), "config", "--get", "remote.origin.url"], text=True, capture_output=True,
    ).stdout.strip()
    if origin not in config.checkout_remotes:
        parser.error("This checkout's remote is not in UK_AQ_LIVESTREAM_CHECKOUT_REMOTES.")
    if not (site / "livestream/index.html").is_file():
        parser.error("No published release. Run publish.py first.")
    if (site / ".env").exists() or (site / ".env").is_symlink():
        parser.error("Keep developer configuration in the original checkout.")
    if shutil.which("node") is None:
        parser.error("node must be on PATH to serve HTML pages.")

    # The data proxy and its settings still come from the checkout, read once at start.
    spec = importlib.util.spec_from_file_location("ukaq_dev_server", CHECKOUT / "serve.py")
    serve = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(serve)
    if config.port == serve.PORT or config.port < 1024:
        parser.error("Choose a separate loopback port in UK_AQ_LIVESTREAM_SOURCE_URL.")
    serve.SITE_ROOT = str(site)
    serve.INITIAL_LOADER_SCRIPT = str(site / "scripts/uk_aq_inject_initial_loader.mjs")
    handler = partial(serve.UkAqLocalHandler, directory=str(site))
    with serve.LocalThreadingServer(("127.0.0.1", config.port), handler) as server:
        print("Serving the livestream page at UK_AQ_LIVESTREAM_SOURCE_URL.", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
