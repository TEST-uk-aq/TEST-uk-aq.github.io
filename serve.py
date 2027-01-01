#!/usr/bin/env python3
"""UK AQ local development server.

Run from this checkout with ``python3 serve.py``. Static files are served from
the directory containing this script; selected API routes are proxied for local
development only.
"""

import functools
from html import escape as escape_html
import http.server
import json
import os
import subprocess
import urllib.error
import urllib.request
from urllib.parse import unquote, urlsplit


SITE_ROOT = os.path.dirname(os.path.abspath(__file__))
HOST = "127.0.0.1"
PORT = 8080

AQ_API_PREFIX = "/api/aq"
AQ_API_TARGET = "https://test-uk-aq.ukaq.co.uk"
MEDIA_API_ROUTE = "/api/media/articles"
MEDIA_API_TARGET = "https://uk-aq-media-public.uk-aq-media.workers.dev"
UPSTREAM_TIMEOUT_SECONDS = 45

_HOP_BY_HOP_HEADERS = frozenset(
    {
        "connection",
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "te",
        "trailer",
        "transfer-encoding",
        "upgrade",
        "host",
    }
)


def _hop_by_hop_header_names(headers):
    names = set(_HOP_BY_HOP_HEADERS)
    connection_values = headers.get_all("Connection", [])
    for value in connection_values:
        names.update(token.strip().lower() for token in value.split(",") if token.strip())
    return names


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, file_pointer, code, message, headers, new_url):
        return None


_NO_REDIRECT_OPENER = urllib.request.build_opener(_NoRedirectHandler())


def _load_env_file(path):
    values = {}
    try:
        with open(path, encoding="utf-8") as env_file:
            for raw_line in env_file:
                line = raw_line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                key, value = line.split("=", 1)
                key = key.strip()
                value = value.strip()
                if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
                    value = value[1:-1]
                if key:
                    values[key] = value
    except FileNotFoundError:
        pass
    return values


_ENV = _load_env_file(os.path.join(SITE_ROOT, ".env"))
_ENV.update(os.environ)

UKAQ_CF_CLIENT_ID = _ENV.get("UKAQ_CLOUDFLARE_ACCESS_CLIENT_ID", "")
UKAQ_CF_CLIENT_SECRET = _ENV.get("UKAQ_CLOUDFLARE_ACCESS_CLIENT_SECRET", "")

GENERIC_CF_CLIENT_ID = _ENV.get("CLOUDFLARE_ACCESS_CLIENT_ID", "")
GENERIC_CF_CLIENT_SECRET = _ENV.get("CLOUDFLARE_ACCESS_CLIENT_SECRET", "")

if UKAQ_CF_CLIENT_ID and UKAQ_CF_CLIENT_SECRET:
    CF_CLIENT_ID = UKAQ_CF_CLIENT_ID
    CF_CLIENT_SECRET = UKAQ_CF_CLIENT_SECRET
else:
    CF_CLIENT_ID = GENERIC_CF_CLIENT_ID
    CF_CLIENT_SECRET = GENERIC_CF_CLIENT_SECRET
AQ_CACHE_BYPASS_SECRET = _ENV.get("UK_AQ_CACHE_BYPASS_SECRET", "")
TURNSTILE_SITE_KEY = _ENV.get("UK_AQ_TURNSTILE_SITE_KEY", "")
TURNSTILE_PLACEHOLDER = "__UK_AQ_TURNSTILE_SITE_KEY__"
CARTO_API_KEY = _ENV.get("CARTO_API_KEY", "").strip()
CARTO_BASEMAP_TARGET = os.path.join(SITE_ROOT, "dark-preview", "sensor-map", "index.html")
INITIAL_LOADER_SCRIPT = os.path.join(SITE_ROOT, "scripts", "uk_aq_inject_initial_loader.mjs")


class UkAqLocalHandler(http.server.SimpleHTTPRequestHandler):
    """Serve this UK AQ checkout and its local-only proxy routes."""

    def parse_request(self):
        """Refuse dot-prefixed path segments, such as /.env, for every method."""
        if not super().parse_request():
            return False
        # Split the path as translate_path() does. urlsplit() would treat //.env as a host name.
        path = unquote(self.path.split("?", 1)[0].split("#", 1)[0])
        if any(segment.startswith(".") for segment in path.split("/")):
            self._send_json_error(404, "not_found")
            return False
        return True

    def _request_path(self):
        return unquote(urlsplit(self.path).path)

    def _is_aq_api_route(self):
        path = self._request_path()
        return path == AQ_API_PREFIX or path.startswith(AQ_API_PREFIX + "/")

    def _is_media_api_route(self):
        path = self._request_path()
        return path == MEDIA_API_ROUTE or path.startswith(MEDIA_API_ROUTE + "/")

    def _upstream_path(self, replacement_path=None):
        parsed = urlsplit(self.path)
        path = replacement_path if replacement_path is not None else parsed.path
        return path + ("?" + parsed.query if parsed.query else "")

    def _aq_proxy_headers(self):
        excluded_headers = _hop_by_hop_header_names(self.headers)
        headers = {
            key: value
            for key, value in self.headers.items()
            if key.lower() not in excluded_headers
        }
        if CF_CLIENT_ID and CF_CLIENT_SECRET:
            headers["CF-Access-Client-Id"] = CF_CLIENT_ID
            headers["CF-Access-Client-Secret"] = CF_CLIENT_SECRET
        if AQ_CACHE_BYPASS_SECRET:
            headers["X-CIC-Local-Dev-Token"] = AQ_CACHE_BYPASS_SECRET
        return headers

    def _relay_upstream(self, response):
        status = getattr(response, "status", None) or response.code
        self.send_response(status)
        excluded_headers = _hop_by_hop_header_names(response.headers)
        for key, value in response.headers.items():
            lower_key = key.lower()
            if lower_key not in excluded_headers and lower_key != "cache-control":
                self.send_header(key, value)
        self.send_header("Cache-Control", "no-store")
        self.end_headers()

        if self.command == "HEAD" or status in (204, 304):
            return
        try:
            while True:
                chunk = response.read(64 * 1024)
                if not chunk:
                    break
                self.wfile.write(chunk)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _send_json_error(self, status, code):
        payload = json.dumps({"error": code}).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(payload)

    def _proxy_request(self, upstream_base, upstream_path, headers):
        body = None
        content_length = self.headers.get("Content-Length")
        if content_length:
            try:
                body_length = int(content_length)
            except ValueError:
                self._send_json_error(400, "invalid_content_length")
                return
            if body_length < 0:
                self._send_json_error(400, "invalid_content_length")
                return
            body = self.rfile.read(body_length)

        request = urllib.request.Request(
            upstream_base.rstrip("/") + upstream_path,
            data=body,
            headers=headers,
            method=self.command,
        )
        try:
            with _NO_REDIRECT_OPENER.open(request, timeout=UPSTREAM_TIMEOUT_SECONDS) as response:
                self._relay_upstream(response)
        except urllib.error.HTTPError as error:
            with error:
                self._relay_upstream(error)
        except (urllib.error.URLError, TimeoutError, OSError) as error:
            print(
                "  [proxy] "
                f"{self.command} {self._request_path()} -> unavailable "
                f"({type(error).__name__})"
            )
            self._send_json_error(502, "upstream_unavailable")

    def _proxy_aq_api(self):
        self._proxy_request(AQ_API_TARGET, self._upstream_path(), self._aq_proxy_headers())

    def _proxy_media_articles(self):
        # The public Media endpoint needs no credential. Do not forward browser
        # Authorization, cookies, environment values or other request headers.
        headers = {"Accept": "application/json", "User-Agent": "UK-AQ-LocalDev/1.0"}

        parsed = urlsplit(self.path)
        suffix = parsed.path[len(MEDIA_API_ROUTE):]
        upstream_path = "/articles" + suffix

        self._proxy_request(
            MEDIA_API_TARGET,
            self._upstream_path(upstream_path),
            headers,
        )

    def _maybe_serve_html(self):
        target = self.translate_path(self.path)
        if os.path.isdir(target):
            target = os.path.join(target, "index.html")
        if not target.lower().endswith(".html") or not os.path.isfile(target):
            return False

        try:
            rendered = subprocess.run(
                ["node", INITIAL_LOADER_SCRIPT, "--render-html", SITE_ROOT, target],
                cwd=SITE_ROOT,
                check=True,
                capture_output=True,
            ).stdout
            html = rendered.decode("utf-8")
        except (OSError, UnicodeDecodeError, subprocess.CalledProcessError) as error:
            diagnostic = f"{type(error).__name__}: {error}"
            if isinstance(error, subprocess.CalledProcessError) and error.stderr:
                stderr = error.stderr.decode("utf-8", errors="replace").strip()
                if stderr:
                    diagnostic = f"{diagnostic}\n{stderr}"
            print(f"  [loader] unable to transform {target}\n{diagnostic}")

            payload = b"Local HTML loader transformation failed. See the server console.\n"
            self.send_response(500)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Content-Length", str(len(payload)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(payload)
            return True

        if TURNSTILE_SITE_KEY:
            html = html.replace(TURNSTILE_PLACEHOLDER, TURNSTILE_SITE_KEY)
        # The public tile key is injected only into the dark-preview map, just
        # as the deployed Pages build does. Never write it into tracked files.
        if os.path.realpath(target) == os.path.realpath(CARTO_BASEMAP_TARGET):
            if CARTO_API_KEY and not any(
                ch.isspace() or ord(ch) < 32 or ord(ch) == 127 for ch in CARTO_API_KEY
            ):
                html = html.replace(
                    '<meta name="uk-aq-carto-basemap-key" content="">',
                    f'<meta name="uk-aq-carto-basemap-key" content="{escape_html(CARTO_API_KEY, quote=True)}">',
                    1,
                )
        rendered = html.encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(rendered)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(rendered)
        return True

    def do_GET(self):
        if self._is_media_api_route():
            self._proxy_media_articles()
            return
        if self._is_aq_api_route():
            self._proxy_aq_api()
            return
        if self._maybe_serve_html():
            return
        super().do_GET()

    def do_HEAD(self):
        if self._is_media_api_route() or self._is_aq_api_route():
            self._send_json_error(405, "method_not_allowed")
            return
        if self._maybe_serve_html():
            return
        super().do_HEAD()

    def do_POST(self):
        if self._is_media_api_route():
            self._send_json_error(405, "method_not_allowed")
            return
        if self._is_aq_api_route():
            self._proxy_aq_api()
            return
        self._send_json_error(405, "method_not_allowed")

    def do_OPTIONS(self):
        if self._is_media_api_route():
            self._send_json_error(405, "method_not_allowed")
            return
        if self._is_aq_api_route():
            self.send_response(204)
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header(
                "Access-Control-Allow-Headers",
                "Content-Type, Authorization, CF-Turnstile-Token, X-UK-AQ-Session-Init",
            )
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            return
        self._send_json_error(405, "method_not_allowed")

    def log_message(self, format_string, *args):
        print(f"  {self.address_string()}  {format_string % args}")


class LocalThreadingServer(http.server.ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True


if __name__ == "__main__":
    handler = functools.partial(UkAqLocalHandler, directory=SITE_ROOT)
    with LocalThreadingServer((HOST, PORT), handler) as server:
        print(f"\nUK AQ local server -> http://ukaq.localhost:{PORT}/")
        print(f"  Site root            -> {SITE_ROOT}")
        print(f"  /api/aq/...          -> {AQ_API_TARGET}/api/aq/...")
        print(f"  {MEDIA_API_ROUTE} -> {MEDIA_API_TARGET}/articles")
        print(
            "Cloudflare Access service token:",
            "UKAQ-specific" if UKAQ_CF_CLIENT_ID and UKAQ_CF_CLIENT_SECRET
            else "generic" if CF_CLIENT_ID and CF_CLIENT_SECRET
            else "missing"
        )
        print("  Listening on 127.0.0.1 only. Ctrl+C to stop.\n")
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            print("\nServer stopped.")
