"""本地语音识别（ASR）前置：把发往 8080 的音频先交给本机 faster-whisper（large-v3-turbo，GPU）转成文字，再喂给 NemoChonk。

两种入口：
1. /v1/chat/completions（以及 /v1/messages）消息里的音频 content part：
   OpenAI：{"type": "input_audio", "input_audio": {"data": "<base64>", "format": "wav"}}
           {"type": "audio", "audio": {"data": "<base64>", "format": "wav"}}
           {"type": "audio_url", "audio_url": {"url": "data:audio/wav;base64,..."}}
   Anthropic：{"type": "audio", "source": {"type": "base64", "media_type": "audio/wav", "data": "..."}}
   转写后替换为 {"type": "text", "text": "[语音转写] ..."}，NemoChonk 只看到文字。
2. /v1/audio/transcriptions 与 /v1/audio/translations（server.py 的 _audio 处理）：直接转写/翻译，OpenAI 兼容。

环境变量：
  STRATA_ASR_OFFLOAD=0      关闭（默认开启）
  STRATA_ASR_URL            sidecar 地址，默认 http://127.0.0.1:8081/v1/audio/transcriptions
  STRATA_ASR_TIMEOUT        单次转写超时秒数，默认 180
  STRATA_ASR_LANGUAGE       强制语种（zh/en/...），默认空=自动检测
  STRATA_ASR_PREFIX         转写文本前缀，默认 "[语音转写] "
"""
from __future__ import annotations

import base64
import email
import hashlib
import json
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

_URL = os.environ.get("STRATA_ASR_URL", "http://127.0.0.1:8081/v1/audio/transcriptions")
_TIMEOUT = float(os.environ.get("STRATA_ASR_TIMEOUT", "180"))
_LANGUAGE = os.environ.get("STRATA_ASR_LANGUAGE", "").strip() or None
_PREFIX = os.environ.get("STRATA_ASR_PREFIX", "[语音转写] ")
MODEL_NAME = os.environ.get("STRATA_ASR_MODEL_NAME", "large-v3-turbo")

_cache: dict[str, str] = {}
_cache_lock = threading.Lock()
_call_lock = threading.Lock()
_FAIL_UNTIL = 0.0
_FAIL_FOR = 10.0


def enabled() -> bool:
    return os.environ.get("STRATA_ASR_OFFLOAD", "1").strip().lower() not in ("0", "false", "off", "no")


def text_field(v) -> str | None:
    """multipart 字段 -> str（None 表示缺省）。"""
    if v is None:
        return None
    if isinstance(v, (bytes, bytearray)):
        return bytes(v).decode("utf-8", "replace").strip()
    return str(v).strip()


def parse_multipart(ctype: str, body: bytes) -> dict[str, bytes]:
    out: dict[str, bytes] = {}
    try:
        msg = email.message_from_bytes(
            b"Content-Type: " + ctype.encode("latin1", "replace") + b"\r\nMIME-Version: 1.0\r\n\r\n" + body)
    except Exception:  # noqa: BLE001
        return out
    if not msg.is_multipart():
        return out
    for part in msg.walk():
        if part.is_multipart():
            continue
        disp = part.get("Content-Disposition") or ""
        if "form-data" not in disp.lower():
            continue
        name = part.get_param("name", header="content-disposition")
        if not name:
            continue
        payload = part.get_payload(decode=True)
        out.setdefault(str(name), payload if payload is not None else b"")
    return out


def fmt_of(data: bytes, hint: str = "") -> str:
    """音频格式（只需给 sidecar 一个 MIME 提示，解码由 PyAV 完成）。"""
    h = (hint or "").strip().lower().lstrip(".")
    if "/" in h:
        h = h.split("/", 1)[1]
    if h in ("jpeg", "jpg", "png", "webp", "gif", "mp4", "mpeg"):
        h = {"jpeg": "mp3", "jpg": "mp3", "png": "wav", "mp4": "m4a", "mpeg": "mp3"}.get(h, h)
    if data[:4] == b"RIFF" and data[8:12] == b"WAVE":
        return "wav"
    if data[:4] == b"OggS":
        return "ogg"
    if data[:4] == b"fLaC":
        return "flac"
    if data[:3] == b"ID3" or (len(data) > 1 and data[0] == 0xFF and (data[1] & 0xE0) == 0xE0):
        return "mp3"
    if len(data) > 12 and data[4:8] == b"ftyp":
        return "m4a"
    if data[:4] == b"\x1a\x45\xdf\xa3":
        return "webm"
    if data[:4] == b"\x30\x26\xb2\x75" or data[:4] == b"\x2e\x52\x60\x36":
        return "wma"
    return h or "wav"


def _decode_b64_data_url(s: str) -> tuple[bytes, str] | None:
    head, sep, payload = s.partition(",")
    if not sep or not head.lower().startswith("data:"):
        return None
    m = re.search(r"audio/([a-z0-9.+-]+)", head, re.I)
    fmt = m.group(1).lower() if m else "wav"
    if ";base64" in head:
        return base64.b64decode(payload), fmt
    return urllib.parse.unquote_to_bytes(payload), fmt


def _extract_audio(part) -> tuple[bytes, str] | None:
    """content part -> (音频字节, 格式)；不是音频返回 None。"""
    if not isinstance(part, dict):
        return None
    t = part.get("type")
    if t not in ("input_audio", "audio", "audio_url"):
        return None
    if t == "audio_url":
        u = part.get("audio_url")
        if isinstance(u, dict):
            u = u.get("url")
        if isinstance(u, str) and u.startswith("data:"):
            return _decode_b64_data_url(u)
        raise ValueError("audio_url must be a data: URL (base64); remote audio URLs are not fetched")
    a = part.get("input_audio")
    if a is None:
        a = part.get("audio")
    if a is None:
        a = part.get("source")          # Anthropic-style {"type":"audio","source":{...}}
    if isinstance(a, str):
        if a.startswith("data:"):
            return _decode_b64_data_url(a)
        return base64.b64decode(a), "wav"
    if isinstance(a, dict):
        data = a.get("data")
        fmt = a.get("format") or a.get("mime_type") or a.get("media_type") or "wav"
        fmt = str(fmt).lower().split("/")[-1] or "wav"
        if isinstance(data, str):
            if data.startswith("data:"):
                return _decode_b64_data_url(data)
            try:
                return base64.b64decode(data, validate=False), fmt
            except Exception as e:  # noqa: BLE001
                raise ValueError(f"audio input_audio.data is not valid base64 ({type(e).__name__})") from None
        if isinstance(data, (bytes, bytearray)):
            return bytes(data), fmt
    raise ValueError("audio part needs input_audio.data (base64) and format")


def _post_asr(data: bytes, fmt: str, language, prompt, task: str) -> dict:
    q = {"response_format": "verbose_json", "task": task}
    if language:
        q["language"] = language
    if prompt:
        q["prompt"] = prompt
    url = _URL + ("&" if "?" in _URL else "?") + urllib.parse.urlencode(q)
    req = urllib.request.Request(url, data=data, method="POST",
                                 headers={"Content-Type": "audio/" + (fmt or "wav"),
                                          "User-Agent": "strata-asr-offload/1.0"})
    with urllib.request.urlopen(req, timeout=_TIMEOUT) as r:
        d = json.loads(r.read().decode("utf-8", "replace"))
    if not isinstance(d, dict):
        raise RuntimeError("ASR sidecar returned a non-object JSON body")
    return d


def transcribe_full(data: bytes, fmt: str = "wav", language=None, prompt=None, task: str = "transcribe") -> dict:
    """转写一段音频 -> sidecar 返回的 dict（text/language/duration/segments）。失败抛 RuntimeError/ValueError。"""
    global _FAIL_UNTIL
    if not data:
        raise ValueError("audio: empty audio")
    lang = language if language is not None else _LANGUAGE
    if isinstance(lang, str) and lang.strip().lower() in ("", "auto", "none"):
        lang = None
    key = hashlib.sha256(data).hexdigest() + "|" + task + "|" + (lang or "") + "|" + (prompt or "")
    with _cache_lock:
        hit = _cache.get(key)
    if hit is not None:
        try:
            return json.loads(hit)
        except Exception:  # noqa: BLE001
            pass
    if time.time() < _FAIL_UNTIL:
        raise RuntimeError(f"本地语音识别服务未就绪（{_URL} 最近连接失败，稍后自动重试）")
    t0 = time.time()
    with _call_lock:
        with _cache_lock:
            hit = _cache.get(key)
        if hit is not None:
            try:
                return json.loads(hit)
            except Exception:  # noqa: BLE001
                pass
        try:
            try:
                res = _post_asr(data, fmt, lang, prompt, task)
            except urllib.error.HTTPError as he:
                detail = ""
                try:
                    detail = he.read().decode("utf-8", "replace")[:300]
                except Exception:  # noqa: BLE001
                    pass
                if he.code == 400:
                    raise ValueError(f"audio: 无法识别音频（{detail or 'bad audio'}）") from None
                raise RuntimeError(f"本地语音识别失败（HTTP {he.code}: {detail}）") from None
            except (urllib.error.URLError, ConnectionError, TimeoutError, OSError) as e:
                _FAIL_UNTIL = time.time() + _FAIL_FOR
                raise RuntimeError(f"本地语音识别服务不可用（{_URL}: {e}）") from None
        finally:
            pass
        if not res.get("text") and not res.get("segments"):
            # 没识别到内容也缓存一下结果本身（短音频/静音），避免重复打 sidecar
            pass
        with _cache_lock:
            if len(_cache) >= 64:
                _cache.pop(next(iter(_cache)))
            _cache[key] = json.dumps(res, ensure_ascii=False)
        text = (res.get("text") or "").strip()
        print(f"[strata] asr: {len(data) / 1024:.0f} KB -> {len(text)} chars in {time.time() - t0:.2f}s "
              f"(lang={res.get('language')})", flush=True)
        return res


def transcribe_bytes(data: bytes, fmt: str = "wav", language=None, prompt=None, task: str = "transcribe") -> str:
    res = transcribe_full(data, fmt=fmt, language=language, prompt=prompt, task=task)
    return (res.get("text") or "").strip()


def offload_messages(messages) -> int:
    """把 messages 里的音频 part 就地替换成文字 part；返回处理的音频个数。"""
    if not enabled():
        return 0
    n = 0
    for m in messages or []:
        if not isinstance(m, dict):
            continue
        content = m.get("content")
        if not isinstance(content, list):
            continue
        changed = False
        for i, part in enumerate(content):
            got = _extract_audio(part)
            if got is None:
                continue
            data, fmt = got
            fmt = fmt_of(data, fmt)
            res = transcribe_full(data, fmt=fmt, task="transcribe")
            text = (res.get("text") or "").strip() or "（未识别到语音内容）"
            content[i] = {"type": "text", "text": _PREFIX + text}
            n += 1
            changed = True
        if changed:
            # 合并相邻纯文本 part，保持其它多模态 part 原样
            merged = []
            for part in content:
                if (merged and isinstance(part, dict) and part.get("type") == "text"
                        and isinstance(merged[-1], dict) and merged[-1].get("type") == "text"):
                    merged[-1] = {"type": "text",
                                  "text": str(merged[-1].get("text") or "") + "\n" + str(part.get("text") or "")}
                else:
                    merged.append(part)
            content[:] = merged
    return n


def offload_request(req) -> int:
    """OpenAI / Anthropic 请求 dict 的音频前置；无音频时零开销。"""
    if not isinstance(req, dict):
        return 0
    n = offload_messages(req.get("messages"))
    inp = req.get("input")             # /v1/responses 可能用 input 列表
    if inp:
        offload_messages(inp)
    return n
