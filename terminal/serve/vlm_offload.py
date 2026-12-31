"""把发往 8080（Nano）的图片先交给 8081 的 Qwen3-VL-2B 转写，再把文本喂给 Nano。

这样 8080 上贴图不再触发 Nano 自己的 CPU 视觉编码（1280x960 要 ~50s），
而是 8081 GPU 视觉 0.2~0.5s 转写 + Nano 纯文本推理（长上下文 256K 不受影响）。

开关：环境变量 STRATA_VLM_OFFLOAD=0 关闭；默认开启。
配置：STRATA_VLM_OFFLOAD_URL（默认 http://127.0.0.1:8081/v1/chat/completions）
      STRATA_VLM_OFFLOAD_MODEL（默认 qwen3-vl-2b）
      STRATA_VLM_OFFLOAD_TIMEOUT（默认 180 秒）
      STRATA_VLM_OFFLOAD_MAXTOK（默认 768）
8081 不可用、超时或返回空时保留原图，退回 Nano 自己的视觉（不会让请求失败）。
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import threading
import time
import urllib.error
import urllib.request

_URL = os.environ.get("STRATA_VLM_OFFLOAD_URL", "http://127.0.0.1:8081/v1/chat/completions")
_MODEL = os.environ.get("STRATA_VLM_OFFLOAD_MODEL", "qwen3-vl-2b")
_TIMEOUT = float(os.environ.get("STRATA_VLM_OFFLOAD_TIMEOUT", "180"))
_MAXTOK = int(os.environ.get("STRATA_VLM_OFFLOAD_MAXTOK", "768"))
_PROMPT = (
    "请仔细识别这张图片：\n"
    "1. 完整转写图中所有可辨认的文字（保持原有语言、标题层级、列表/表格/代码结构，不要遗漏）；\n"
    "2. 简要描述非文字的关键视觉内容（界面布局、图表、物体、人物、颜色、数量、位置关系）。\n"
    "只输出识别结果本身，不要寒暄或解释。"
)

_cache: dict[str, str] = {}
_cache_lock = threading.Lock()
_call_lock = threading.Lock()
_FAIL_UNTIL = 0.0


def enabled() -> bool:
    return os.environ.get("STRATA_VLM_OFFLOAD", "1").strip().lower() not in ("0", "false", "off", "no")


def _load_bytes(src: str) -> tuple[bytes, str]:
    """source（data: URL / http(s) / 本地路径）-> (原始字节, mime)。"""
    if src.startswith("data:"):
        head, _, data = src.partition(",")
        mime = head[5:].split(";", 1)[0] or "image/png"
        if ";base64" in head:
            return base64.b64decode(data), mime
        from urllib.parse import unquote_to_bytes
        return unquote_to_bytes(data), mime
    if src.startswith(("http://", "https://")):
        req = urllib.request.Request(src, headers={"User-Agent": "strata-vlm-offload/1.0"})
        with urllib.request.urlopen(req, timeout=30) as r:
            mime = (r.headers.get("Content-Type") or "image/png").split(";")[0]
            return r.read(), mime
    with open(src, "rb") as f:
        return f.read(), "image/png"


def _mime_of(data: bytes, fallback: str) -> str:
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if data[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    return fallback or "image/png"


def _normalize_for_vlm(data: bytes, mime: str) -> tuple[bytes, str]:
    """用 Pillow 解码任意格式（webp/gif/bmp/带 EXIF 的 jpg 等）并统一转成 PNG/JPEG，长边缩到 1600。
    llama.cpp 的 mtmd 对 webp 等格式会解码失败（400 Bad Request）。"""
    try:
        import io
        from PIL import Image, ImageOps
    except Exception:  # noqa: BLE001
        return data, _mime_of(data, mime)
    try:
        im = Image.open(io.BytesIO(data))
        im.seek(0)
        im = ImageOps.exif_transpose(im)
        w, h = im.size
        scale = min(1.0, 1600.0 / max(w, h))
        if scale < 1.0:
            im = im.resize((max(1, int(w * scale)), max(1, int(h * scale))), Image.LANCZOS)
        out = io.BytesIO()
        if im.mode in ("RGBA", "LA", "P"):
            im.convert("RGBA").save(out, format="PNG", optimize=True)
            return out.getvalue(), "image/png"
        im.convert("RGB").save(out, format="JPEG", quality=92)
        return out.getvalue(), "image/jpeg"
    except Exception as e:  # noqa: BLE001
        print(f"[strata] vlm-offload: Pillow 转码失败（{type(e).__name__}: {e}），原样发送", flush=True)
        return data, _mime_of(data, mime)


def _post_vlm(data: bytes, mime: str) -> str:
    global _FAIL_UNTIL
    b64 = base64.b64encode(data).decode()
    body = {
        "model": _MODEL,
        "messages": [{
            "role": "user",
            "content": [
                {"type": "image_url", "image_url": {"url": f"data:{mime};base64,{b64}"}},
                {"type": "text", "text": _PROMPT},
            ],
        }],
        "max_tokens": _MAXTOK,
        "temperature": 0.1,
        "stream": False,
    }
    req = urllib.request.Request(
        _URL, data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=_TIMEOUT) as r:
        d = json.loads(r.read().decode("utf-8", "replace"))
    msg = d["choices"][0]["message"]
    return (msg.get("content") or "").strip()



def _transcribe(data: bytes, mime: str, label: str = "") -> str:
    global _FAIL_UNTIL
    key = hashlib.sha256(data).hexdigest()
    with _cache_lock:
        hit = _cache.get(key)
    if hit:
        return hit
    # 短时间内已经失败过（8081 挂了/正在重启）就直接跳过，别让每个请求都等超时
    if time.time() < _FAIL_UNTIL:
        return ""
    t0 = time.time()
    with _call_lock:
        try:
            with _cache_lock:
                hit = _cache.get(key)
            if hit:
                return hit
            norm, norm_mime = _normalize_for_vlm(data, mime)
            try:
                text = _post_vlm(norm, norm_mime)
            except urllib.error.HTTPError as he:
                detail = ""
                try:
                    detail = he.read().decode("utf-8", "replace")[:300]
                except Exception:  # noqa: BLE001
                    pass
                raise RuntimeError(f"HTTP {he.code}: {detail}") from None
            if not text:
                print(f"[strata] vlm-offload: 8081 返回空内容 ({len(data)/1024:.0f} KB)，保留原图", flush=True)
                return ""
            with _cache_lock:
                if len(_cache) >= 48:
                    _cache.pop(next(iter(_cache)))
                _cache[key] = text
            print(f"[strata] vlm-offload: 图片{label or ''} {len(data)/1024:.0f} KB -> 8081 转写 {len(text)} 字，"
                  f"用时 {time.time()-t0:.2f}s", flush=True)
            return text
        except Exception as e:  # noqa: BLE001
            _FAIL_UNTIL = time.time() + 20
            print(f"[strata] vlm-offload: 调用 8081 失败（{type(e).__name__}: {e}），保留原图走 Nano 自身视觉", flush=True)
            return ""


def offload_images(messages, cancel=None) -> int:
    """把 messages 里的 image part 原地替换为 8081 的转写文本。返回替换的图片数。"""
    if not enabled():
        return 0
    replaced = 0
    for m in messages:
        content = m.get("content")
        if not isinstance(content, list):
            continue
        for part in content:
            if not isinstance(part, dict) or part.get("type") != "image":
                continue
            if cancel is not None and cancel.is_set():
                return replaced
            src = part.get("source")
            if not isinstance(src, str) or not src:
                continue
            try:
                data, mime = _load_bytes(src)
            except Exception as e:  # noqa: BLE001
                print(f"[strata] vlm-offload: 读取图片失败（{type(e).__name__}: {e}），保留原图", flush=True)
                continue
            if not data:
                continue
            text = _transcribe(data, _mime_of(data, mime), f"（第{replaced+1}张）")
            if not text:
                continue
            part.clear()
            part.update({
                "type": "text",
                "text": (
                    "用户发送了一张图片，已由识图模型（Qwen3-VL-2B）在 GPU 上识别/转写，"
                    "结果如下（OCR 文字保持原语言）：\n"
                    "<<<图片识别结果开始>>>\n" + text + "\n<<<图片识别结果结束>>>"
                ),
            })
            replaced += 1
    return replaced
