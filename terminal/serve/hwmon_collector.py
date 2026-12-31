"""Strata hardware monitor collector: CPU per-core usage, temperature, power, RAM, per-GPU stats.
Reads only /proc and /sys plus nvidia-smi; no third-party dependencies.
"""
import os, time, subprocess, threading

_last = {}   # cache key -> (monotonic_time, value) for delta-based rates

def _read(path):
    try:
        with open(path) as f:
            return f.read().strip()
    except Exception:
        return None

def cpu_percent_per_core():
    """Per-logical-CPU usage in percent since previous call; first call returns 0s."""
    raw = _read("/proc/stat")
    if not raw:
        return []
    now = {}
    for line in raw.splitlines():
        if not line.startswith("cpu") or len(line.split()) < 5:
            continue
        parts = line.split()
        cpu = parts[0]
        if cpu == "cpu":
            continue
        vals = list(map(int, parts[1:]))
        idle = vals[3] + (vals[4] if len(vals) > 4 else 0)
        total = sum(vals)
        now[cpu] = (total, idle)
    t = time.monotonic()
    out = []
    prev = _last.get("cpu_cores", {})
    dt = t - _last.get("cpu_t", t)
    for cpu, (total, idle) in now.items():
        if cpu in prev and dt > 0:
            d_total, d_idle = total - prev[cpu][0], idle - prev[cpu][1]
            pct = round(100.0 * (d_total - d_idle) / d_total, 1) if d_total > 0 else 0.0
        else:
            pct = 0.0
        out.append({"cpu": int(cpu[3:]), "pct": max(0.0, min(100.0, pct))})
    _last["cpu_cores"] = now
    _last["cpu_t"] = t
    return sorted(out, key=lambda x: x["cpu"])

def cpu_package_usage():
    raw = _read("/proc/stat")
    if not raw:
        return 0.0
    for line in raw.splitlines():
        parts = line.split()
        if parts and parts[0] == "cpu" and len(parts) >= 5:
            vals = list(map(int, parts[1:]))
            idle = vals[3] + (vals[4] if len(vals) > 4 else 0)
            total = sum(vals)
            t = time.monotonic()
            prev = _last.get("cpu_total")
            if prev:
                d_total, d_idle = total - prev[0], idle - prev[1]
                return round(100.0 * (d_total - d_idle) / d_total, 1) if d_total > 0 else 0.0
            _last["cpu_total"] = (total, idle)
            return 0.0
    return 0.0

def cpu_temp_c():
    # Prefer package temperature; fall back to any thermal zone with a plausible value
    best = None
    import glob
    for zone in glob.glob("/sys/class/thermal/thermal_zone*/"):
        try:
            with open(zone + "type") as f:
                typ = f.read().strip()
            with open(zone + "temp") as f:
                millideg = int(f.read().strip())
            c = millideg / 1000.0
            if 0 < c < 125:
                if "pkg" in typ.lower() or "package" in typ.lower() or "cpu" in typ.lower():
                    return round(c, 1)
                if best is None or c > best:
                    best = c
        except Exception:
            continue
    return round(best, 1) if best is not None else None

def cpu_power_w():
    # Intel RAPL: energy_uj is a cumulative counter; compute watts from delta over time.
    import glob
    paths = sorted(glob.glob("/sys/class/powercap/intel-rapl:*/energy_uj"))
    if not paths:
        return None
    try:
        total = 0
        for p in paths:
            with open(p) as f:
                total += int(f.read().strip())
        t = time.monotonic()
        prev = _last.get("rapl")
        if prev and t > prev[0]:
            watts = (total - prev[1]) / 1e6 / (t - prev[0])
            _last["rapl"] = (t, total)
            return round(watts, 1) if 0 <= watts < 1000 else None
        _last["rapl"] = (t, total)
    except Exception:
        pass
    return None

def cpu_freq_mhz():
    vals = []
    for i in range(256):
        p = f"/sys/devices/system/cpu/cpu{i}/cpufreq/scaling_cur_freq"
        s = _read(p)
        if s is None:
            break
        try:
            vals.append(round(int(s) / 1000))
        except Exception:
            pass
    return round(sum(vals) / len(vals)) if vals else None

def memory():
    info = {}
    try:
        with open("/proc/meminfo") as f:
            for line in f:
                k, _, rest = line.partition(":")
                if k in ("MemTotal", "MemAvailable", "MemFree", "Buffers", "Cached", "SwapTotal", "SwapFree"):
                    info[k] = int(rest.strip().split()[0])  # kB
    except Exception:
        return {}
    total = info.get("MemTotal", 0)
    avail = info.get("MemAvailable", info.get("MemFree", 0))
    used = max(0, total - avail)
    return {
        "total_gib": round(total / 1024 / 1024, 1),
        "used_gib": round(used / 1024 / 1024, 1),
        "available_gib": round(avail / 1024 / 1024, 1),
        "pct": round(100.0 * used / total, 1) if total else 0.0,
        "swap_total_gib": round(info.get("SwapTotal", 0) / 1024 / 1024, 1),
        "swap_used_gib": round((info.get("SwapTotal", 0) - info.get("SwapFree", 0)) / 1024 / 1024, 1),
    }

def gpus():
    try:
        out = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit",
             "--format=csv,noheader,nounits"], timeout=4, stderr=subprocess.DEVNULL).decode("utf-8", "replace")
    except Exception:
        return []
    result = []
    for line in out.strip().splitlines():
        f = [x.strip() for x in line.split(",")]
        if len(f) < 8:
            continue
        def num(x):
            try:
                return round(float(x), 1)
            except Exception:
                return None
        result.append({
            "index": f[0], "name": f[1], "util_pct": num(f[2]),
            "mem_used_mib": num(f[3]), "mem_total_mib": num(f[4]),
            "temp_c": num(f[5]), "power_w": num(f[6]), "power_limit_w": num(f[7]),
        })
    return result


def storage():
    """NVMe/SSD temperatures from hwmon (temp*_input in millideg C)."""
    import glob, os
    out = []
    for d in sorted(glob.glob("/sys/class/hwmon/hwmon*")):
        try:
            name = open(os.path.join(d, "name")).read().strip()
        except Exception:
            continue
        if name.startswith("nvme"):
            temps = []
            for tf in sorted(glob.glob(os.path.join(d, "temp*_input"))):
                v = _read(tf)
                try:
                    c = int(v) / 1000.0
                    if 0 < c < 125:
                        temps.append(round(c, 1))
                except Exception:
                    pass
            devs = sorted(glob.glob("/sys/class/block/nvme*n1"))
            idx = d.rsplit("hwmon", 1)[-1]
            try:
                dev = os.path.basename(devs[int(idx)])
            except Exception:
                dev = devs[0] if devs else "nvme"
                dev = os.path.basename(dev) if dev else "nvme"
            out.append({"name": dev, "temp_c": temps[0] if temps else None})
    return out


def fans():
    """NCT6798/6775 PWM fans: duty percent, mode (auto/manual), rpm."""
    import glob, os
    HWMON_NAMES = {"nct6798", "nct6779", "nct6776", "nct6775", "nct6771", "nct6793", "nct6796"}
    base = None
    for d in glob.glob("/sys/class/hwmon/hwmon*"):
        try:
            if open(os.path.join(d, "name")).read().strip() in HWMON_NAMES:
                base = d
                break
        except Exception:
            pass
    if not base:
        return []
    labels = {}
    for lf in glob.glob(os.path.join(base, "fan*_label")):
        try:
            v = open(lf).read().strip()
            if v:
                labels[os.path.basename(lf).replace("_label", "")] = v
        except Exception:
            pass
    out = []
    pwmfiles = glob.glob(os.path.join(base, "pwm[0-9]*"))
    pwmfiles = [x for x in pwmfiles if "_" not in os.path.basename(x)]
    pwmfiles.sort(key=lambda x: int("".join(c for c in os.path.basename(x) if c.isdigit())))
    for pf in pwmfiles:
        name = os.path.basename(pf)
        num = "".join(c for c in name if c.isdigit())
        if not num:
            continue
        raw = _read(pf)
        en = _read(os.path.join(base, "pwm%s_enable" % num))
        rpm = _read(os.path.join(base, "fan%s_input" % num))
        def numof(x):
            try:
                return int(x)
            except Exception:
                return None
        pwm = numof(raw)
        if en == "1":
            mode = "manual"
        elif en in ("2", "5"):
            mode = "auto"
        else:
            mode = en or "unknown"
        out.append({
            "id": int(num),
            "label": labels.get("fan%s" % num, "FAN%s" % num),
            "pwm": pwm,
            "duty_pct": round(100.0 * pwm / 255) if pwm is not None else None,
            "rpm": numof(rpm),
            "mode": mode,
        })
    return out

def snapshot():
    cores = cpu_percent_per_core()
    return {
        "at": int(time.time()),
        "cpu": {
            "model": (_read("/proc/cpuinfo") or "").split("model name")[-1].split("\n")[0].split(":")[-1].strip() or None,
            "cores": len(cores),
            "usage_pct": cpu_package_usage(),
            "temp_c": cpu_temp_c(),
            "power_w": cpu_power_w(),
            "freq_mhz": cpu_freq_mhz(),
            "per_core": cores,
        },
        "memory": memory(),
        "gpus": gpus(),
        "storage": storage(),
        "fans": fans(),
    }
