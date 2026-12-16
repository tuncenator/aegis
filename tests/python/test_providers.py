import subprocess
from unittest.mock import MagicMock, patch

import pytest

from classifier.providers import claude, gemini
from classifier.rules import ProviderSpec


def _mock_popen(returncode=0, stdout="", stderr=""):
    proc = MagicMock()
    proc.communicate.return_value = (stdout, stderr)
    proc.returncode = returncode
    proc.pid = 12345
    proc.wait.return_value = returncode
    return proc


# ---------- gemini REST provider ----------

def _reply(text, thought_prefix=None):
    parts = []
    if thought_prefix is not None:
        parts.append({"text": thought_prefix, "thought": True})
    if text is not None:
        parts.append({"text": text})
    return {"candidates": [{"content": {"role": "model", "parts": parts}}]}


def _patch_post(monkeypatch, *outcomes):
    """Patch gemini._post: each call takes the next outcome (a reply dict, or
    an exception to raise); the last outcome repeats. Returns the recorded
    (url, body) calls."""
    monkeypatch.setattr(gemini, "_resolve_api_key", lambda: "fake-key")
    calls = []

    def fake_post(url, key, body, timeout_s):
        calls.append((url, body))
        out = outcomes[min(len(calls), len(outcomes)) - 1]
        if isinstance(out, BaseException):
            raise out
        return out

    monkeypatch.setattr(gemini, "_post", fake_post)
    return calls


def _minimal_unsupported_error():
    return gemini.APIError(400, "Thinking level MINIMAL is not supported for this model. "
                                "Please retry with other thinking level.")


def test_gemini_returns_response_text(monkeypatch):
    calls = _patch_post(monkeypatch, _reply('{"decision": "allow", "reason": "x"}'))
    spec = ProviderSpec("gemini", "model-x", retries=1, timeout_s=5)
    out = gemini.call(spec, system="sys", user="usr")
    assert "allow" in out
    url, body = calls[0]
    assert url.endswith("/v1beta/models/model-x:generateContent")
    assert body["systemInstruction"] == {"parts": [{"text": "sys"}]}
    assert body["contents"] == [{"role": "user", "parts": [{"text": "usr"}]}]
    assert body["generationConfig"] == {"thinkingConfig": {"thinkingLevel": "MINIMAL"}}


def test_gemini_skips_thought_parts(monkeypatch):
    _patch_post(monkeypatch, _reply('{"decision":"allow","reason":"x"}', thought_prefix="hmm"))
    spec = ProviderSpec("gemini", "m", retries=1, timeout_s=5)
    assert gemini.call(spec, system="s", user="u") == '{"decision":"allow","reason":"x"}'


def test_gemini_strips_models_prefix_and_quotes_model(monkeypatch):
    calls = _patch_post(monkeypatch, _reply("ok"))
    gemini.call(ProviderSpec("gemini", "models/gemini-x", retries=1, timeout_s=5), "s", "u")
    gemini.call(ProviderSpec("gemini", "../evil?x", retries=1, timeout_s=5), "s", "u")
    assert calls[0][0].endswith("/models/gemini-x:generateContent")
    assert "/models/..%2Fevil%3Fx:generateContent" in calls[1][0]


def test_gemini_returns_none_without_api_key(monkeypatch):
    monkeypatch.setattr(gemini, "_resolve_api_key", lambda: None)
    spec = ProviderSpec("gemini", "m", retries=1, timeout_s=5)
    assert gemini.call(spec, system="s", user="u") is None


def test_gemini_retries_on_empty_response(monkeypatch):
    calls = _patch_post(monkeypatch, _reply(""), _reply(None), _reply('{"decision":"allow","reason":"x"}'))
    spec = ProviderSpec("gemini", "m", retries=3, timeout_s=5)
    out = gemini.call(spec, system="s", user="u")
    assert "allow" in out
    assert len(calls) == 3


def test_gemini_retries_on_api_error(monkeypatch):
    err = gemini.APIError(500, "boom")
    _patch_post(monkeypatch, err, err, _reply('{"decision":"allow","reason":"ok"}'))
    spec = ProviderSpec("gemini", "m", retries=3, timeout_s=5)
    out = gemini.call(spec, system="s", user="u")
    assert "allow" in out


def test_gemini_downgrades_to_low_when_minimal_unsupported(monkeypatch):
    calls = _patch_post(monkeypatch, _minimal_unsupported_error(), _reply('{"decision":"allow","reason":"ok"}'))
    # retries=1: the downgrade must not spend the only attempt.
    spec = ProviderSpec("gemini", "gemini-3.8-flash", retries=1, timeout_s=5)
    out = gemini.call(spec, system="s", user="u")
    assert "allow" in out
    levels = [b["generationConfig"]["thinkingConfig"]["thinkingLevel"] for _, b in calls]
    assert levels == ["MINIMAL", "LOW"]


def test_gemini_downgrade_happens_only_once(monkeypatch):
    calls = _patch_post(monkeypatch, _minimal_unsupported_error())
    spec = ProviderSpec("gemini", "m", retries=2, timeout_s=5)
    assert gemini.call(spec, system="s", user="u") is None
    # 1 downgrade + 2 counted attempts; no infinite loop.
    assert len(calls) == 3


def test_gemini_returns_none_when_exhausted(monkeypatch):
    _patch_post(monkeypatch, _reply(""))
    spec = ProviderSpec("gemini", "m", retries=2, timeout_s=5)
    assert gemini.call(spec, system="s", user="u") is None


@pytest.mark.parametrize("exc", [
    TimeoutError("deadline"),
    __import__("urllib.error").error.URLError("unreachable"),
    ConnectionResetError("reset"),
    ValueError("bad json"),
    __import__("http.client").client.IncompleteRead(b"partial"),
    __import__("ssl").SSLError("bad record mac"),
])
def test_gemini_handles_transport_errors(monkeypatch, exc):
    _patch_post(monkeypatch, exc)
    spec = ProviderSpec("gemini", "m", retries=1, timeout_s=1)
    assert gemini.call(spec, system="s", user="u") is None


def test_gemini_post_turns_http_error_into_api_error(monkeypatch):
    import io
    import urllib.error

    def boom(req, timeout):
        assert req.get_header("X-goog-api-key") == "k"
        raise urllib.error.HTTPError(req.full_url, 400, "Bad Request", {},
                                     io.BytesIO(b'{"error":{"code":400,"message":"Thinking level MINIMAL is not supported"}}'))

    monkeypatch.setattr(gemini.urllib.request, "urlopen", boom)
    with pytest.raises(gemini.APIError) as ei:
        gemini._post("https://example.invalid/x", "k", {}, 5)
    assert ei.value.code == 400
    assert "Thinking level MINIMAL is not supported" in str(ei.value)


def test_classifier_import_does_not_load_genai_sdk():
    # The hook is a fresh process per tool call; the SDK import alone was ~0.8s.
    import os
    import sys
    root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    r = subprocess.run(
        [sys.executable, "-P", "-c", "import sys, classifier.__main__; print('google.genai' in sys.modules)"],
        capture_output=True, text=True, env={**os.environ, "PYTHONPATH": root},
    )
    assert r.returncode == 0, r.stderr
    assert r.stdout.strip() == "False"


def test_gemini_resolves_key_from_dotenv(monkeypatch, tmp_path):
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.delenv("GOOGLE_API_KEY", raising=False)
    fake_dotenv = tmp_path / ".env"
    fake_dotenv.write_text(f'{"GEMINI_API_KEY"}={"from-file"!r}\n')
    monkeypatch.setattr(gemini, "_DOTENV", fake_dotenv)
    assert gemini._resolve_api_key() == "from-file"


def test_gemini_resolves_key_from_env_first(monkeypatch, tmp_path):
    monkeypatch.setenv("GEMINI_API_KEY", "from-env")
    fake_dotenv = tmp_path / ".env"
    fake_dotenv.write_text('GEMINI_API_KEY=from-file\n')
    monkeypatch.setattr(gemini, "_DOTENV", fake_dotenv)
    assert gemini._resolve_api_key() == "from-env"


# ---------- claude CLI provider (unchanged) ----------

def test_claude_provider_sets_norename_env(monkeypatch):
    captured = {}

    def fake_popen(cmd, **kw):
        captured["env"] = kw.get("env", {})
        return _mock_popen(returncode=0, stdout='{"decision":"allow","reason":"x"}')

    monkeypatch.setattr(subprocess, "Popen", fake_popen)
    spec = ProviderSpec("claude", "claude-haiku-4-5", retries=1, timeout_s=5)
    out = claude.call(spec, system="s", user="u")
    assert out is not None
    assert captured["env"].get("CCSWAP_NORENAME") == "1"
