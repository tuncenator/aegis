"""Gemini provider via the Generative Language REST API (stdlib only).

Direct API call (no CLI subprocess), so we avoid the gemini CLI's agentic
loop, tool detection, and Node startup overhead.

Plain urllib instead of the google-genai SDK: importing the SDK costs ~0.8s
per hook run (pydantic model construction), which was half of a typical
classifier verdict. The hook is a fresh process on every tool call, so that
import is paid every time. The request below is what the SDK sends for this
call: POST v1beta/models/<model>:generateContent with x-goog-api-key, and
the reply text is the first candidate's non-thought parts, joined.

Auth: GEMINI_API_KEY (or GOOGLE_API_KEY) from env, with fallback to
~/.gemini/.env where the gemini CLI stores its key.
"""
from __future__ import annotations

import http.client
import json
import os
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

from classifier.providers.base import _log_error
from classifier.rules import ProviderSpec

_DOTENV = Path.home() / ".gemini" / ".env"
_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"


class APIError(Exception):
    """Non-2xx reply from the API; str() carries the API's error message."""

    def __init__(self, code: int, message: str):
        super().__init__(f"{code} {message}")
        self.code = code


def _resolve_api_key() -> str | None:
    key = os.environ.get("GEMINI_API_KEY") or os.environ.get("GOOGLE_API_KEY")
    if key:
        return key
    if _DOTENV.exists():
        try:
            for line in _DOTENV.read_text().splitlines():
                line = line.strip()
                if line.startswith("GEMINI_API_KEY="):
                    return line.split("=", 1)[1].strip().strip('"').strip("'")
        except OSError:
            return None
    return None


def _post(url: str, key: str, body: dict, timeout_s: float) -> dict:
    """POST JSON, return the decoded reply. Raises APIError on HTTP errors."""
    req = urllib.request.Request(
        url,
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json", "x-goog-api-key": key},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout_s) as r:
            return json.loads(r.read().decode("utf-8", errors="replace"))
    except urllib.error.HTTPError as e:
        try:
            msg = json.loads(e.read().decode("utf-8", errors="replace"))["error"]["message"]
        except Exception:
            msg = e.reason
        raise APIError(e.code, str(msg)) from None


def _text(reply: dict) -> str:
    """The first candidate's text, thought parts excluded (as the SDK's .text)."""
    try:
        parts = reply["candidates"][0]["content"]["parts"]
    except (KeyError, IndexError, TypeError):
        return ""
    return "".join(
        p["text"] for p in parts
        if isinstance(p, dict) and isinstance(p.get("text"), str) and p.get("thought") is not True
    )


def call(spec: ProviderSpec, system: str, user: str) -> str | None:
    key = _resolve_api_key()
    if not key:
        _log_error(spec.provider, spec.model, 1, "no GEMINI_API_KEY available")
        return None

    timeout_s = max(10, spec.timeout_s)
    model = spec.model.removeprefix("models/")
    url = _ENDPOINT.format(model=urllib.parse.quote(model, safe=""))

    def _body(level: str) -> dict:
        return {
            "systemInstruction": {"parts": [{"text": system}]},
            "contents": [{"role": "user", "parts": [{"text": user}]}],
            # No temperature/top_p/top_k: ignored since Gemini 3.6 Flash and
            # rejected with 400 by upcoming models.
            "generationConfig": {"thinkingConfig": {"thinkingLevel": level}},
        }

    body = _body("MINIMAL")
    downgraded = False

    attempt = 0
    while attempt < max(1, spec.retries):
        try:
            reply = _post(url, key, body, timeout_s)
        except APIError as e:
            # Newer models (e.g. gemini-3.8-flash) reject MINIMAL with a 400;
            # LOW is their floor. Retry once at LOW without spending an attempt.
            if not downgraded and "Thinking level MINIMAL is not supported" in str(e):
                body = _body("LOW")
                downgraded = True
                continue
            _log_error(spec.provider, spec.model, attempt + 1, f"api_error: {e}")
            attempt += 1
            continue
        # OSError covers timeouts, URLError, connection resets and SSL errors;
        # HTTPException covers a reply cut short (IncompleteRead). Anything
        # uncaught here would crash the classifier and skip the rest of the
        # provider chain.
        except (OSError, http.client.HTTPException, ValueError) as e:
            _log_error(spec.provider, spec.model, attempt + 1, f"{type(e).__name__}: {e}")
            attempt += 1
            continue

        text = _text(reply).strip()
        if not text:
            _log_error(spec.provider, spec.model, attempt + 1, "empty response")
            attempt += 1
            continue
        return text
    return None
