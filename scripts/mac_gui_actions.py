#!/usr/bin/env python3
"""
mac_gui_actions.py — macOS GUI 输入动作、截图、AX 查询与 CLI 命令实现。

依赖同目录的 mac_gui_ffi.py（纯标准库 + ctypes）。
"""
import ctypes
import subprocess
import time
from pathlib import Path

from mac_gui_ffi import (
    CFBOOLEAN_TRUE,
    CGPoint,
    CGSize,
    ax,
    ax_attr,
    ax_children,
    ax_point,
    cf,
    cf2str,
    cfstr,
    cg,
    get_backing_scale,
    get_front_app_info,
    list_windows,
)

SCREENSHOTS = Path(__file__).parent / "screenshots"

# 常用键码
KEYCODES = {
    "return": 36, "enter": 36, "tab": 48, "space": 49, "delete": 51,
    "esc": 53, "escape": 53, "left": 123, "right": 124, "down": 125, "up": 126,
    "home": 115, "end": 119, "pageup": 116, "pagedown": 121,
    "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97,
    "a": 0, "b": 11, "c": 8, "d": 2, "e": 14, "f": 3, "g": 5, "h": 4,
    "i": 34, "j": 38, "k": 40, "l": 37, "m": 46, "n": 45, "o": 31, "p": 35,
    "q": 12, "r": 15, "s": 1, "t": 17, "u": 32, "v": 9, "w": 13, "x": 7,
    "y": 16, "z": 6,
    "0": 29, "1": 18, "2": 19, "3": 20, "4": 21, "5": 23, "6": 22,
    "7": 26, "8": 28, "9": 25,
    "-": 27, "=": 24, "[": 33, "]": 30, ";": 41, "'": 39, ",": 43,
    ".": 47, "/": 44, "\\": 42, "`": 50,
}

MODIFIERS = {
    "cmd": 1 << 20, "command": 1 << 20,
    "shift": 1 << 17,
    "alt": 1 << 19, "option": 1 << 19,
    "ctrl": 1 << 18, "control": 1 << 18,
    "fn": 1 << 23,
}


def mouse_pos():
    p = cg.CGEventGetLocation(cg.CGEventCreate(None))
    return p.x, p.y


def post(ev):
    cg.CGEventPost(0, ev)  # kCGHIDEventTap
    time.sleep(0.02)


def move_to(x, y):
    post(cg.CGEventCreateMouseEvent(None, 5, CGPoint(x, y), 0))  # mouseMoved


def click(x, y, button="left"):
    move_to(x, y)
    time.sleep(0.05)
    if button == "right":
        down, up, btn = 3, 4, 1
    else:
        down, up, btn = 1, 2, 0
    post(cg.CGEventCreateMouseEvent(None, down, CGPoint(x, y), btn))
    post(cg.CGEventCreateMouseEvent(None, up, CGPoint(x, y), btn))


def double_click(x, y):
    move_to(x, y)
    time.sleep(0.05)
    for _ in range(2):
        post(cg.CGEventCreateMouseEvent(None, 1, CGPoint(x, y), 0))
        post(cg.CGEventCreateMouseEvent(None, 2, CGPoint(x, y), 0))
        time.sleep(0.08)


def drag(x1, y1, x2, y2, steps=20):
    move_to(x1, y1)
    time.sleep(0.1)
    post(cg.CGEventCreateMouseEvent(None, 1, CGPoint(x1, y1), 0))
    for i in range(1, steps + 1):
        nx = x1 + (x2 - x1) * i / steps
        ny = y1 + (y2 - y1) * i / steps
        post(cg.CGEventCreateMouseEvent(None, 6, CGPoint(nx, ny), 0))  # leftMouseDragged
    post(cg.CGEventCreateMouseEvent(None, 2, CGPoint(x2, y2), 0))


def scroll(amount, x=None, y=None):
    if x is not None and y is not None:
        move_to(x, y)
        time.sleep(0.05)
    ev = cg.CGEventCreateScrollWheelEvent(None, 1, 1, int(amount))  # 1=line unit
    post(ev)


def type_text(text):
    """逐字符输入，支持中文等非 ASCII（走 Unicode 字符串通道）"""
    for ch in text:
        ev_down = cg.CGEventCreateKeyboardEvent(None, 0, True)
        buf = ctypes.create_string_buffer(ch.encode("utf-16-le"))
        cg.CGEventKeyboardSetUnicodeString(ev_down, 1, ctypes.cast(buf, ctypes.c_void_p))
        cg.CGEventPost(0, ev_down)
        ev_up = cg.CGEventCreateKeyboardEvent(None, 0, False)
        buf2 = ctypes.create_string_buffer(ch.encode("utf-16-le"))
        cg.CGEventKeyboardSetUnicodeString(ev_up, 1, ctypes.cast(buf2, ctypes.c_void_p))
        cg.CGEventPost(0, ev_up)
        time.sleep(0.012)


def press_key(name, mods=None):
    code = KEYCODES.get(name.lower())
    if code is None and name.isdigit():
        code = int(name)
    if code is None:
        raise SystemExit(f"未知按键: {name}")
    flags = 0
    for m in (mods or []):
        flags |= MODIFIERS.get(m.lower(), 0)
    down = cg.CGEventCreateKeyboardEvent(None, code, True)
    up = cg.CGEventCreateKeyboardEvent(None, code, False)
    if flags:
        cg.CGEventSetFlags(down, flags)
        cg.CGEventSetFlags(up, flags)
    post(down)
    post(up)


def cmd_windows():
    wins = list_windows()
    print(f"{'PID':>7}  {'层级':>4}  {'位置/尺寸':<28}  窗口标题  |  所属应用")
    print("-" * 110)
    for w in wins:
        b = f"{int(w.get('x',0))},{int(w.get('y',0))} {int(w.get('width',0))}x{int(w.get('height',0))}"
        name = w.get("name") or "(无标题)"
        print(f"{w.get('pid',0):>7}  {w.get('layer',0):>4}  {b:<28}  {name[:40]:<40} | {w.get('owner','')}")


def cmd_windows_all():
    """全部窗口（含不在屏上的）。"""
    wins = list_windows(all_windows=True)
    print(f"{'PID':>7}  {'层级':>4}  {'在屏':>4}  {'位置/尺寸':<28}  窗口标题  |  所属应用")
    print("-" * 118)
    for w in wins:
        b = f"{int(w.get('x',0))},{int(w.get('y',0))} {int(w.get('width',0))}x{int(w.get('height',0))}"
        name = w.get("name") or "(无标题)"
        on = "是" if w.get("onscreen") else "否"
        print(f"{w.get('pid',0):>7}  {w.get('layer',0):>4}  {on:>4}  {b:<28}  {name[:40]:<40} | {w.get('owner','')}")


def cmd_front():
    wins = list_windows()
    if not wins:
        print("没有可见窗口")
        return
    w = wins[0]
    b = f"{int(w.get('x',0))},{int(w.get('y',0))} {int(w.get('width',0))}x{int(w.get('height',0))}"
    print(f"前台窗口: {w.get('owner','')} | {w.get('name') or '(无标题)'} | PID={w.get('pid')} | {b}")


def cmd_active():
    """当前「活跃应用」——即 ⌘Tab 的那个，也是键盘事件的去处。"""
    try:
        info, err = get_front_app_info()
    except Exception as e:
        print(f"取活跃应用失败: {e}")
        return
    if err or not info:
        print(err or "解析应用信息失败")
        return
    print(f"活跃应用: {info['app']} | 原名={info['name']} | PID={info['pid']} | {info['bundle']}")


def cmd_shot(name="shot"):
    SCREENSHOTS.mkdir(parents=True, exist_ok=True)
    path = SCREENSHOTS / f"{name}.png"
    subprocess.run(["screencapture", "-x", "-C", str(path)], check=False)
    if not path.exists():
        print("截图失败：检查屏幕录制权限")
        return
    small = SCREENSHOTS / f"{name}_s.png"
    subprocess.run(
        ["sips", "-Z", "1600", str(path), "--out", str(small)],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    print(f"已保存: {path}")
    print(f"缩略:   {small}")


def ax_walk(el, depth, path, max_depth):
    role = cf2str(ax_attr(el, "AXRole"))
    title = cf2str(ax_attr(el, "AXTitle"))
    desc = cf2str(ax_attr(el, "AXDescription"))
    value = cf2str(ax_attr(el, "AXValue"))
    label = title or desc or value
    if role or label:
        print(f"{'  ' * depth}{path} {role}  {label[:60]}")
    if depth >= max_depth:
        return
    for i, child in enumerate(ax_children(el)):
        ax_walk(child, depth + 1, f"{path}/{i}", max_depth)


def cmd_axlist(pid, max_depth=4):
    app = ax.AXUIElementCreateApplication(int(pid))
    if not app:
        print("无法创建 AX 元素，检查辅助功能权限")
        return
    print(f"=== PID {pid} 的 AX 元素树（深度 {max_depth}）===")
    ax_walk(app, 0, "0", int(max_depth))


def cmd_axclick(pid, xpath):
    app = ax.AXUIElementCreateApplication(int(pid))
    if not app:
        print("无法创建 AX 元素，检查辅助功能权限")
        return
    el = app
    parts = xpath.split("/")[1:]
    for idx_str in parts:
        try:
            idx = int(idx_str)
        except ValueError:
            print(f"无效的 AX 路径索引: {idx_str}")
            return
        kids = ax_children(el)
        if idx < 0 or idx >= len(kids):
            print(f"AX 路径索引越界: {idx} (共 {len(kids)} 个子元素)")
            return
        el = kids[idx]
    k = cfstr("AXPress")
    err = ax.AXUIElementPerformAction(el, k)
    cf.CFRelease(k)
    print("AXPress 结果:", "成功" if err == 0 else f"失败({err})")


def ax_find(el, needle, path="0", out=None, depth=0, max_depth=12):
    if out is None:
        out = []
    if depth > max_depth:
        return out
    role = cf2str(ax_attr(el, "AXRole"))
    parts = [
        cf2str(ax_attr(el, "AXTitle")),
        cf2str(ax_attr(el, "AXDescription")),
        cf2str(ax_attr(el, "AXValue")),
        cf2str(ax_attr(el, "AXHelp")),
        cf2str(ax_attr(el, "AXPlaceholderValue")),
    ]
    label = " | ".join(p for p in parts if p)
    if needle.lower() in label.lower():
        pos = ax_point(el, "AXPosition")
        size = ax_point(el, "AXSize")
        out.append((path, role, label, pos, size))
    for i, child in enumerate(ax_children(el)):
        ax_find(child, needle, f"{path}/{i}", out, depth + 1, max_depth)
    return out


def cmd_axfind(pid, needle):
    app = ax.AXUIElementCreateApplication(int(pid))
    hits = ax_find(app, needle)
    if not hits:
        print("没找到匹配元素")
        return
    for path, role, label, pos, size in hits:
        p = f"({pos[0]:.0f},{pos[1]:.0f})" if pos else "(?)"
        s = f"{size[0]:.0f}x{size[1]:.0f}" if size else ""
        cx = f"  中心=({pos[0]+size[0]/2:.0f},{pos[1]+size[1]/2:.0f})" if pos and size else ""
        print(f"{path:<14} {role:<18} {p} {s}{cx}  {label[:50]}")


def cmd_activate(pid):
    app = ax.AXUIElementCreateApplication(int(pid))
    k = cfstr("AXFrontmost")
    err = ax.AXUIElementSetAttributeValue(app, k, CFBOOLEAN_TRUE)
    cf.CFRelease(k)
    print("切换到前台:", "成功" if err == 0 else f"失败({err})")


def cmd_focused_window(pid):
    """某进程当前获得焦点的窗口（AXFocusedWindow）。"""
    app = ax.AXUIElementCreateApplication(int(pid))
    k = cfstr("AXFocusedWindow")
    v = ctypes.c_void_p()
    err = ax.AXUIElementCopyAttributeValue(app, k, ctypes.byref(v))
    cf.CFRelease(k)
    if err != 0 or not v.value:
        print(f"取焦点窗口失败: err={err}")
        return
    pk = cfstr("AXPosition")
    pv = ctypes.c_void_p()
    ax.AXUIElementCopyAttributeValue(v, pk, ctypes.byref(pv))
    cf.CFRelease(pk)
    sk = cfstr("AXSize")
    sv = ctypes.c_void_p()
    ax.AXUIElementCopyAttributeValue(v, sk, ctypes.byref(sv))
    cf.CFRelease(sk)
    x = y = w = h = 0
    if pv.value:
        pt = CGPoint()
        if ax.AXValueGetValue(pv, 1, ctypes.byref(pt)):  # kAXValueCGPointType
            x, y = pt.x, pt.y
    if sv.value:
        sz = CGSize()
        if ax.AXValueGetValue(sv, 2, ctypes.byref(sz)):  # kAXValueCGSizeType
            w, h = sz.width, sz.height
    tk = cfstr("AXTitle")
    tv = ctypes.c_void_p()
    ax.AXUIElementCopyAttributeValue(v, tk, ctypes.byref(tv))
    cf.CFRelease(tk)
    title = cf2str(tv.value) if tv.value else ""
    print(f"焦点窗口: {title or '(无标题)'} | {x:.0f},{y:.0f} {w:.0f}x{h:.0f} | PID={pid}")


def cmd_scale():
    scale = get_backing_scale()
    if scale is None:
        print("取显示器尺寸失败")
        return
    print(f"{scale:.4f}")
