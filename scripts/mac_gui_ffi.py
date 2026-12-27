#!/usr/bin/env python3
"""
mac_gui_ffi.py — macOS CoreGraphics / CoreFoundation / ApplicationServices ctypes FFI.

Provides low-level framework bindings, CF/AX helpers, window discovery
(kCGWindowListOptionAll), lsappinfo frontmost app lookup, and display scaling.
Zero third-party dependencies.
"""
import ctypes
import ctypes.util
import os
import re
import subprocess

# ---------------- 框架加载 ----------------
cg = ctypes.CDLL(ctypes.util.find_library("CoreGraphics"))
cf = ctypes.CDLL(ctypes.util.find_library("CoreFoundation"))
ax = ctypes.CDLL(
    ctypes.util.find_library("ApplicationServices")
    or "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices"
)


class CGPoint(ctypes.Structure):
    _fields_ = [("x", ctypes.c_double), ("y", ctypes.c_double)]


class CGSize(ctypes.Structure):
    _fields_ = [("width", ctypes.c_double), ("height", ctypes.c_double)]


class CGRect(ctypes.Structure):
    _fields_ = [("origin", CGPoint), ("size", CGSize)]


# CoreGraphics 事件
cg.CGEventCreate.restype = ctypes.c_void_p
cg.CGEventCreate.argtypes = [ctypes.c_void_p]
cg.CGEventGetLocation.restype = CGPoint
cg.CGEventGetLocation.argtypes = [ctypes.c_void_p]
cg.CGEventCreateMouseEvent.restype = ctypes.c_void_p
cg.CGEventCreateMouseEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint32, CGPoint, ctypes.c_uint32]
cg.CGEventCreateKeyboardEvent.restype = ctypes.c_void_p
cg.CGEventCreateKeyboardEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint16, ctypes.c_bool]
cg.CGEventPost.argtypes = [ctypes.c_uint32, ctypes.c_void_p]
cg.CGEventSetFlags.argtypes = [ctypes.c_void_p, ctypes.c_uint64]
cg.CGEventKeyboardSetUnicodeString.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_void_p]
cg.CGEventCreateScrollWheelEvent.restype = ctypes.c_void_p
cg.CGEventCreateScrollWheelEvent.argtypes = [
    ctypes.c_void_p, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_int32,
]

# 窗口列表
cg.CGWindowListCopyWindowInfo.restype = ctypes.c_void_p
cg.CGWindowListCopyWindowInfo.argtypes = [ctypes.c_uint32, ctypes.c_uint32]

# 显示器（取 Retina 缩放用）
cg.CGMainDisplayID.restype = ctypes.c_uint32
cg.CGMainDisplayID.argtypes = []
cg.CGDisplayBounds.restype = CGRect
cg.CGDisplayBounds.argtypes = [ctypes.c_uint32]
cg.CGDisplayPixelsWide.restype = ctypes.c_size_t
cg.CGDisplayPixelsWide.argtypes = [ctypes.c_uint32]

# CoreFoundation
cf.CFArrayGetCount.restype = ctypes.c_long
cf.CFArrayGetCount.argtypes = [ctypes.c_void_p]
cf.CFArrayGetValueAtIndex.restype = ctypes.c_void_p
cf.CFArrayGetValueAtIndex.argtypes = [ctypes.c_void_p, ctypes.c_long]
cf.CFDictionaryGetValue.restype = ctypes.c_void_p
cf.CFDictionaryGetValue.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
cf.CFStringCreateWithCString.restype = ctypes.c_void_p
cf.CFStringCreateWithCString.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_uint32]
cf.CFStringGetCString.restype = ctypes.c_bool
cf.CFStringGetCString.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_long, ctypes.c_uint32]
cf.CFNumberGetValue.restype = ctypes.c_bool
cf.CFNumberGetValue.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p]
cf.CFRelease.argtypes = [ctypes.c_void_p]
cf.CFGetTypeID.restype = ctypes.c_ulong
cf.CFGetTypeID.argtypes = [ctypes.c_void_p]
cf.CFStringGetTypeID.restype = ctypes.c_ulong
cf.CFStringGetTypeID.argtypes = []
cf.CFBooleanGetTypeID.restype = ctypes.c_ulong
cf.CFBooleanGetTypeID.argtypes = []

# Accessibility
ax.AXIsProcessTrusted.restype = ctypes.c_bool
ax.AXUIElementCreateApplication.restype = ctypes.c_void_p
ax.AXUIElementCreateApplication.argtypes = [ctypes.c_int]
ax.AXUIElementCopyAttributeValue.restype = ctypes.c_int
ax.AXUIElementCopyAttributeValue.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)]
ax.AXUIElementPerformAction.restype = ctypes.c_int
ax.AXUIElementPerformAction.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
ax.AXUIElementSetAttributeValue.restype = ctypes.c_int
ax.AXUIElementSetAttributeValue.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p]
ax.AXValueGetValue.restype = ctypes.c_bool
ax.AXValueGetValue.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_void_p]

cf.kCFBooleanTrue = None
cf.CFBooleanGetTrue = None
try:
    CFBOOLEAN_TRUE = ctypes.c_void_p.in_dll(cf, "kCFBooleanTrue")
except ValueError:
    CFBOOLEAN_TRUE = None

WINDOW_KEYS = {
    "name": "kCGWindowName",
    "owner": "kCGWindowOwnerName",
    "pid": "kCGWindowOwnerPID",
    "layer": "kCGWindowLayer",
    "bounds": "kCGWindowBounds",
    "number": "kCGWindowNumber",
    "onscreen": "kCGWindowIsOnscreen",
}


def cfstr(s: str):
    return cf.CFStringCreateWithCString(None, s.encode("utf-8"), 0x08000100)  # kCFStringEncodingUTF8


def cfnum(val):
    out = ctypes.c_double()
    cf.CFNumberGetValue(val, 13, ctypes.byref(out))  # kCFNumberDoubleType
    return out.value


def cf2str(val):
    if not val:
        return ""
    if cf.CFGetTypeID(val) != cf.CFStringGetTypeID():
        return ""
    buf = ctypes.create_string_buffer(4096)
    if cf.CFStringGetCString(val, buf, 4096, 0x08000100):
        return buf.value.decode("utf-8", "replace")
    return ""


def ax_attr(el, attr):
    v = ctypes.c_void_p()
    k = cfstr(attr)
    err = ax.AXUIElementCopyAttributeValue(el, k, ctypes.byref(v))
    cf.CFRelease(k)
    if err != 0:
        return None
    return v


def ax_children(el):
    v = ax_attr(el, "AXChildren")
    if not v:
        return []
    n = cf.CFArrayGetCount(v)
    return [cf.CFArrayGetValueAtIndex(v, i) for i in range(n)]


def ax_point(el, attr):
    """读 AXPosition / AXSize，返回 (x, y) 或 (w, h)"""
    v = ax_attr(el, attr)
    if not v:
        return None
    buf = CGPoint()
    if ax.AXValueGetValue(v, 1, ctypes.byref(buf)):  # 1 = kAXValueCGPointType
        return buf.x, buf.y
    buf2 = CGSize()
    if ax.AXValueGetValue(v, 2, ctypes.byref(buf2)):  # 2 = kAXValueCGSizeType
        return buf2.width, buf2.height
    return None


def list_windows(only_layer0=True, all_windows=False):
    # kCGWindowListOptionAll=0（含不在屏上的）/ OnScreenOnly=1 / ExcludeDesktopElements=16
    opts = 0 if all_windows else (1 | 16)
    arr = cg.CGWindowListCopyWindowInfo(opts, 0)
    if not arr:
        return []
    out = []
    n = cf.CFArrayGetCount(arr)
    for i in range(n):
        d = cf.CFArrayGetValueAtIndex(arr, i)
        rec = {}
        for key, cname in WINDOW_KEYS.items():
            k = cfstr(cname)
            v = cf.CFDictionaryGetValue(d, k)
            cf.CFRelease(k)
            if not v:
                continue
            if key == "bounds":
                for sub in ("X", "Y", "Width", "Height"):
                    sk = cfstr(sub)
                    sv = cf.CFDictionaryGetValue(v, sk)
                    cf.CFRelease(sk)
                    rec[sub.lower()] = cfnum(sv) if sv else 0
            elif key in ("pid", "layer", "number", "onscreen"):
                rec[key] = int(cfnum(v))
            else:
                rec[key] = cf2str(v)
        if only_layer0 and rec.get("layer", 1) != 0:
            continue
        out.append(rec)
    cf.CFRelease(arr)
    return out


def get_front_app_info():
    """通过 lsappinfo front -> lsappinfo info <ASN> 解析当前活跃应用。"""
    r = subprocess.run(["lsappinfo", "front"], capture_output=True, text=True, timeout=5)
    m = re.match(r"\s*(ASN:0x[0-9a-f]+-0x[0-9a-f]+:)", r.stdout or "")
    if not m:
        return None, f"解析 lsappinfo 失败: {(r.stdout or '').strip()}"
    info = subprocess.run(
        ["lsappinfo", "info", m.group(1)],
        capture_output=True,
        text=True,
        timeout=5,
    ).stdout or ""
    name = re.search(r'^"([^"]+)"', info, re.M)
    bundle = re.search(r'bundle path="([^"]+)"', info)
    pid = re.search(r'\bpid = (\d+)', info)
    if not (name and bundle):
        return None, "解析应用信息失败"
    app = os.path.basename(bundle.group(1)).replace(".app", "")
    return {
        "app": app,
        "name": name.group(1),
        "pid": pid.group(1) if pid else "?",
        "bundle": bundle.group(1),
    }, None


def get_backing_scale():
    """主显示器的 backing scale factor（Retina 是 2.0）。"""
    did = cg.CGMainDisplayID()
    px = cg.CGDisplayPixelsWide(did)
    bounds = cg.CGDisplayBounds(did)
    pts = bounds.size.width
    if not pts:
        return None
    return px / pts
