"""Fan control helper for Strata's monitor page.

Writes NCT6798/6775 PWM ports under /sys/class/hwmon. Manual control of FAN1
(which the gpu-fan-control.service drives) pauses that service first so the
two do not fight; "auto" restores it. All other ports are free to set.
"""
import glob
import os
import subprocess

HWMON_NAMES = {"nct6798", "nct6779", "nct6776", "nct6775", "nct6771", "nct6793", "nct6796"}
SERVICE = "gpu-fan-control.service"
FAN2_BOARD_AUTO = frozenset({2})  # FAN2 stays under motherboard auto control


def base_path():
    for d in glob.glob("/sys/class/hwmon/hwmon*"):
        try:
            with open(os.path.join(d, "name")) as f:
                if f.read().strip() in HWMON_NAMES:
                    return d
        except OSError:
            pass
    return None


def valid_pwm(pwm):
    base = base_path()
    if not base or not isinstance(pwm, int):
        return None
    if not os.path.exists(os.path.join(base, "pwm%d" % pwm)):
        return None
    return base


def service_active():
    try:
        out = subprocess.check_output(["systemctl", "is-active", SERVICE],
                                      stderr=subprocess.DEVNULL, text=True, timeout=5)
        return out.strip() == "active"
    except Exception:
        return False


def apply(pwm, value=None, mode=None):
    """Set one fan. value: 0-100 percent or 0-255 raw. mode: 'auto'|'manual'.

    Returns a dict describing the result, or {'error': ...}.
    """
    if pwm in FAN2_BOARD_AUTO:
        return {"error": "FAN2 is motherboard-controlled and cannot be changed here"}
    base = valid_pwm(pwm)
    if not base:
        return {"error": "invalid pwm id %r" % pwm}
    en_path = os.path.join(base, "pwm%d_enable" % pwm)
    pwm_path = os.path.join(base, "pwm%d" % pwm)

    # Changing FAN1 by hand must not fight the auto temperature service.
    if pwm == 1 and service_active():
        try:
            subprocess.run(["systemctl", "stop", SERVICE],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15)
            paused = True
        except Exception as e:
            return {"error": "cannot pause fan service: %s" % e}
    else:
        paused = False

    try:
        if mode == "auto":
            # Full-speed mode with thermal feedback = 5 (or 2 on some chips)
            written = None
            for v in ("5", "2"):
                try:
                    open(en_path, "w").write(v)
                    written = v
                    break
                except Exception:
                    continue
            if written is None:
                return {"error": "cannot set auto mode"}

            # For FAN1, hand control back to our temperature service.
            if pwm == 1:
                try:
                    subprocess.run(["systemctl", "start", SERVICE],
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15)
                    paused = False
                except Exception:
                    pass
            return {"pwm": pwm, "mode": "auto", "service_paused": paused}

        # manual: force manual mode then write duty
        try:
            open(en_path, "w").write("1")
        except Exception as e:
            return {"error": "cannot set manual mode: %s" % e}

        raw = None
        if value is not None:
            try:
                v = int(value)
            except Exception:
                return {"error": "value must be a number"}
            if 0 <= v <= 100:
                raw = round(v * 255 / 100)
            elif 0 <= v <= 255:
                raw = v
            else:
                return {"error": "value out of range (use 0-100 percent or 0-255 raw)"}
            try:
                open(pwm_path, "w").write(str(raw))
            except Exception as e:
                return {"error": "cannot write pwm: %s" % e}

        got = None
        try:
            got = int(open(pwm_path).read().strip())
        except Exception:
            pass
        return {
            "pwm": pwm, "mode": "manual", "value": raw,
            "pwm_readback": got,
            "duty_pct": round(100.0 * got / 255) if got is not None else None,
            "service_paused": paused,
        }
    except Exception as e:
        return {"error": str(e)}


def restore_all_auto():
    """Give every PWM back to thermal auto control, restart the GPU fan service."""
    base = base_path()
    if not base:
        return {"error": "no supported hwmon"}
    done = []
    for pf in sorted(glob.glob(os.path.join(base, "pwm[0-9]*")),
                     key=lambda x: int("".join(c for c in os.path.basename(x) if c.isdigit()))):
        if "_" in os.path.basename(pf):
            continue
        num = "".join(c for c in os.path.basename(pf) if c.isdigit())
        if not num:
            continue
        if int(num) in FAN2_BOARD_AUTO:
            continue
        try:
            open(os.path.join(base, "pwm%s_enable" % num), "w").write("5")
            done.append(int(num))
        except Exception:
            pass
    if not service_active():
        try:
            subprocess.run(["systemctl", "start", SERVICE],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15)
        except Exception:
            pass
    return {"auto": done, "service": "active" if service_active() else "inactive"}
