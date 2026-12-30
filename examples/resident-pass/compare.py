"""Compare a static 8 × 4 chart with its visible Windows client. Keep it unobscured."""
import ctypes as c
from ctypes import wintypes as w
import json
import math
from pathlib import Path
import subprocess
import sys
import time


user = c.windll.user32
user.SetProcessDPIAware()
user.FindWindowExW.argtypes = [w.HWND, w.HWND, w.LPCWSTR, w.LPCWSTR]
user.FindWindowExW.restype = w.HWND
user.GetWindowThreadProcessId.argtypes = [w.HWND, c.POINTER(w.DWORD)]
user.IsWindowVisible.argtypes = [w.HWND]
user.GetClientRect.argtypes = user.GetWindowRect.argtypes = [w.HWND, c.POINTER(w.RECT)]
user.SetWindowPos.argtypes = [w.HWND, w.HWND, c.c_int, c.c_int, c.c_int, c.c_int, w.UINT]
user.ClientToScreen.argtypes = [w.HWND, c.POINTER(w.POINT)]
user.WindowFromPoint.argtypes = [w.POINT]
user.WindowFromPoint.restype = w.HWND
user.GetDC.argtypes = [w.HWND]
user.GetDC.restype = w.HDC
user.ReleaseDC.argtypes = [w.HWND, w.HDC]
pixel = c.windll.gdi32.GetPixel
pixel.argtypes = [w.HDC, c.c_int, c.c_int]
pixel.restype = w.COLORREF


def client(pid):
    owner = w.DWORD()
    window = None
    while window := user.FindWindowExW(None, window, None, "Loop"):
        user.GetWindowThreadProcessId(window, c.byref(owner))
        if owner.value == pid and user.IsWindowVisible(window):
            return window


def sample(window, width, height, points):
    outer, inner = w.RECT(), w.RECT()
    if not (user.GetWindowRect(window, c.byref(outer))
            and user.GetClientRect(window, c.byref(inner))):
        raise c.WinError()
    if (inner.right, inner.bottom) != (width, height):
        # Keep this short-lived test window visible without taking input focus.
        if not user.SetWindowPos(window, -1, 20, 20, outer.right - outer.left + width - inner.right,
                                 outer.bottom - outer.top + height - inner.bottom, 0x10):
            raise c.WinError()
        return None
    origin = w.POINT()
    if not user.ClientToScreen(window, c.byref(origin)):
        return None
    if any(user.WindowFromPoint(w.POINT(origin.x + x, origin.y + y)) != window
           for x, y in points):
        return None
    # A Vulkan swapchain can bypass the GDI backing store of the HWND.
    # Read only verified visible points from the composited desktop.
    dc = user.GetDC(None)
    if not dc:
        raise c.WinError()
    try:
        colors = [pixel(dc, origin.x + x, origin.y + y) for x, y in points]
        if 0xffffffff not in colors:
            return [v.to_bytes(4, "little")[:3] for v in colors]
    finally:
        user.ReleaseDC(None, dc)


def verify(path, host, pin):
    report = json.loads(path.read_bytes())
    if report["hostPlanId"] != host or report["sha256"] != pin:
        raise ValueError("unexpected profile or host")
    return report


def reference():
    # Independent scene-linear reference, ordered by chart row.
    ramp = [0, .001, .01, .18, .5, 1, 2, 8]
    values = [(x * scale,) * 3 for scale in (1, .125, 1) for x in ramp]
    sky = (.25, .5, 1)
    values.append(sky)
    for distance in (100, 20, 5, 0):
        values.append(tuple(s + (v - s) * math.exp(-distance * .1)
                            for s, v in zip(sky, (0, .1, .2))))
    values.extend([(1, 0, 0), (0, 0, 1), (0, 0, 0), (.5,) * 3])

    values.extend([sky, sky])

    def channel(x, hud):
        x *= 1.5
        y = x / (1 + x)
        if hud:
            y = .5 * (1 + y)
        return round(255 * (12.92 * y if y <= .0031308 else 1.055 * y ** (1/2.4) - .055))

    return [bytes(channel(x, i == 32) for x in rgb) for i, rgb in enumerate(values)]


def compare(cli, profile, pin, headless, desktop, output, width, height):
    width, height = int(width), int(height)
    points = [(width * x // 16, height * y // 8)
              for y in range(1, 8, 2) for x in range(1, 16, 2)]
    points.append((width // 2, height // 2))  # half-white crosshair
    horizon = height * 15 // 16
    points.extend([(width // 2, horizon - 1), (width // 2, horizon + 1)])
    out = Path(output)
    out.mkdir()
    base = [cli, "run", profile, "--json", "--offline", "--approve-plan", pin,
            "--gpu-for", "renderer", "--expect-host"]
    capture = out / "chart.rgba"
    with (out / "headless.json").open("xb") as log:
        subprocess.run([*base, headless, "--frames", "1", "--headless", "--rgba", capture],
                       stdout=log, timeout=60, check=True)
    rgba = capture.read_bytes()
    if len(rgba) != width * height * 4:
        raise ValueError("wrong capture size")
    offsets = (4 * (y * width + x) for x, y in points)
    expected = [rgba[i:i+4] for i in offsets]
    # At clear depth v1 leaves transparent black. V2 resolves it to opaque black.
    pipelines = verify(out / "headless.json", headless, pin)["gpu"]["stats"]["pipelineBuilds"]
    for i, p in enumerate(expected):
        if p[3] != (0 if i == 31 and pipelines == 1 else 255):
            raise ValueError(f"unexpected alpha at sample {i}")

    for i, (p, ref) in enumerate(zip(expected, reference(), strict=True)):
        if max(abs(a - b) for a, b in zip(p, ref)) > 1:
            raise ValueError(f"chart sample {i} got {tuple(p)}, expected {tuple(ref)}")

    error = None
    command = [*base, desktop, "--frames", "90", "--target-hz", "30"]
    with (out / "desktop.json").open("xb") as log, subprocess.Popen(command, stdout=log) as proc:
        try:
            deadline = time.monotonic() + 60
            while proc.poll() is None and time.monotonic() < deadline:
                time.sleep(0.1)
                window = client(proc.pid)
                if window and (actual := sample(window, width, height, points)):
                    error = max(abs(a - b) for p, q in zip(expected, actual)
                                for a, b in zip(p[:3], q))
                    if error <= 2:
                        break
            if proc.wait(timeout=10):
                raise subprocess.CalledProcessError(proc.returncode, command)
        finally:
            if proc.poll() is None:
                proc.kill()
    report = verify(out / "desktop.json", desktop, pin)["presentation"]
    if (report["exit"] != "frame-limit" or report["presented"] != 90
            or report["surfaceSize"] != [width, height] or report["outputSize"] != [width, height]):
        raise ValueError("unexpected native output or exit")
    if error is None or error > 2:
        raise ValueError(f"client missing, obscured or mismatched, max error {error}")
    print(f"{width}x{height} 35 samples, max RGB error {error}")


if __name__ == "__main__":
    compare(*sys.argv[1:])
