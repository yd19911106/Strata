"""Manual GPU power limit / core & memory clock offset control for the Monitor page."""
import os, re, shutil, subprocess

DEFAULT = {"power_limit": 250, "core_offset": 90, "mem_offset": 2400}
UNIT = "/etc/systemd/system/gpu-oc.service"
LOCK_UNIT = "/etc/systemd/system/lock-gpu-power.service"
RESUME_UNIT = "/etc/systemd/system/lock-gpu-power-resume.service"


def _run(cmd, timeout=8):
    try:
        env = dict(os.environ, DISPLAY=":0")
        return subprocess.check_output(cmd, shell=True, text=True, stderr=subprocess.STDOUT,
                                       timeout=timeout, env=env)
    except Exception:
        return ""


def snapshot():
    out = _run("nvidia-smi --query-gpu=index,name,power.limit,power.draw,power.min_limit,power.max_limit,"
               "clocks.max.graphics,clocks.max.mem,temperature.gpu --format=csv,noheader,nounits", 6)
    gpus = []
    for line in out.strip().splitlines():
        f = [x.strip() for x in line.split(",")]
        if len(f) < 9:
            continue
        try:
            gpus.append({"index": int(f[0]), "name": f[1], "power_limit": float(f[2]),
                         "power_draw": float(f[3]), "power_min": float(f[4]), "power_max": float(f[5]),
                         "max_core": int(f[6]), "max_mem": int(f[7]), "temp": float(f[8])})
        except ValueError:
            continue
    q = _run("nvidia-settings -q '[gpu:0]/GPUGraphicsClockOffset[3]' -q '[gpu:1]/GPUGraphicsClockOffset[3]'"
             " -q '[gpu:0]/GPUMemoryTransferRateOffset[3]' -q '[gpu:1]/GPUMemoryTransferRateOffset[3]'", 6)
    offsets = {}
    for m in re.finditer(r"Attribute '(GPUGraphicsClockOffset|GPUMemoryTransferRateOffset)' \([^)]*\[gpu:(\d+)\]\):\s*(-?\d+)", q):
        key = "core_offset" if m.group(1) == "GPUGraphicsClockOffset" else "mem_offset"
        offsets.setdefault(int(m.group(2)), {})[key] = int(m.group(3))
    for g in gpus:
        g.update(offsets.get(g["index"], {}))
    return {"gpus": gpus, "default": DEFAULT}


def _persist(pl, co, mo):
    """Keep the systemd boot units in sync so the panel's values survive reboot."""
    for path in (UNIT, LOCK_UNIT, RESUME_UNIT):
        if os.path.isfile(path) and not os.path.exists(path + ".bak-gpuoc-ui"):
            shutil.copy2(path, path + ".bak-gpuoc-ui")
    if os.path.isfile(UNIT):
        s = open(UNIT, encoding="utf-8").read()
        lines = s.splitlines()
        for i, ln in enumerate(lines):
            if ln.startswith("Description="):
                lines[i] = (f"Description=GPU settings: both GPUs CORE {co:+d} MHz, MEM {mo:+d} MHz, "
                            f"PL {pl:g}W (set from Monitor)")
            elif ln.startswith("ExecStart="):
                lines[i] = ("ExecStart=/bin/bash -c 'set -e; for g in 0 1; do for p in 0 1 2 3 4 5; do "
                            f"/usr/bin/nvidia-settings -a \"[gpu:$g]/GPUGraphicsClockOffset[$p]={co}\" >/dev/null 2>&1 || true; "
                            f"/usr/bin/nvidia-settings -a \"[gpu:$g]/GPUMemoryTransferRateOffset[$p]={mo}\" >/dev/null 2>&1 || true; "
                            f"done; done; /usr/bin/nvidia-smi -pm 1; /usr/bin/nvidia-smi -i 0 -pl {pl:g}; "
                            f"/usr/bin/nvidia-smi -i 1 -pl {pl:g}; "
                            "/usr/bin/nvidia-smi --query-gpu=index,clocks.max.graphics,clocks.max.mem,power.limit --format=csv,noheader'")
        open(UNIT, "w", encoding="utf-8").write("\n".join(lines) + "\n")
    for path in (LOCK_UNIT, RESUME_UNIT):
        if os.path.isfile(path):
            s = open(path, encoding="utf-8").read()
            lines = s.splitlines()
            for i, ln in enumerate(lines):
                if ln.startswith("Description="):
                    lines[i] = re.sub(r"\b\d+W\b", f"{pl:g}W", ln)
                elif ln.startswith("ExecStart="):
                    lines[i] = re.sub(r"-pl\s+\d+", f"-pl {pl:g}", ln)
            open(path, "w", encoding="utf-8").write("\n".join(lines) + "\n")
    _run("systemctl daemon-reload", 6)


def apply(req):
    pl, co, mo = req.get("power_limit"), req.get("core_offset"), req.get("mem_offset")
    target = req.get("gpu", "all")
    persist = req.get("persist", True)
    vals = {}
    if pl is not None:
        try:
            vals["power_limit"] = float(pl)
        except (TypeError, ValueError):
            return {"error": "power_limit must be a number"}
        if not (100 <= vals["power_limit"] <= 325):
            return {"error": "power_limit must be 100-325 W"}
    if co is not None:
        try:
            vals["core_offset"] = int(co)
        except (TypeError, ValueError):
            return {"error": "core_offset must be an integer"}
        if not (-300 <= vals["core_offset"] <= 300):
            return {"error": "core_offset must be -300..300 MHz"}
    if mo is not None:
        try:
            vals["mem_offset"] = int(mo)
        except (TypeError, ValueError):
            return {"error": "mem_offset must be an integer"}
        if not (-2000 <= vals["mem_offset"] <= 5000):
            return {"error": "mem_offset must be -2000..5000 MHz"}
    if not vals:
        return {"error": "nothing to apply"}
    snap = snapshot()
    gpus = snap["gpus"]
    present = [g["index"] for g in gpus]
    try:
        idxs = present if target in ("all", None, "") else [int(target)]
    except (TypeError, ValueError):
        return {"error": "invalid gpu index"}
    if any(i not in present for i in idxs):
        return {"error": "GPU index not found"}
    _run("/usr/bin/nvidia-smi -pm 1", 6)
    for i in idxs:
        if "power_limit" in vals:
            r = _run(f"/usr/bin/nvidia-smi -i {i} -pl {vals['power_limit']:g}", 8)
            if "ERROR" in r.upper():
                return {"error": f"GPU {i} power limit failed: {r.strip()[:200]}"}
        for p in range(6):
            if "core_offset" in vals:
                _run(f"/usr/bin/nvidia-settings -a '[gpu:{i}]/GPUGraphicsClockOffset[{p}]={vals['core_offset']}'", 6)
            if "mem_offset" in vals:
                _run(f"/usr/bin/nvidia-settings -a '[gpu:{i}]/GPUMemoryTransferRateOffset[{p}]={vals['mem_offset']}'", 6)
    if persist and gpus:
        g0 = gpus[0]
        _persist(vals.get("power_limit", g0["power_limit"]),
                 vals.get("core_offset", g0.get("core_offset", DEFAULT["core_offset"])),
                 vals.get("mem_offset", g0.get("mem_offset", DEFAULT["mem_offset"])))
    return snapshot()
