#!/usr/bin/env python3
"""
mac_gui.py — macOS 原生 GUI 控制工具（纯 ctypes，零依赖）

依赖系统框架：CoreGraphics / ApplicationServices
所需权限：辅助功能（鼠标键盘）+ 屏幕录制（截图）

用法：
  python3 mac_gui.py windows                 列出所有可见窗口
  python3 mac_gui.py front                   当前前台窗口
  python3 mac_gui.py pos                     当前鼠标位置
  python3 mac_gui.py move X Y                移动鼠标
  python3 mac_gui.py click X Y [left|right]  单击
  python3 mac_gui.py dclick X Y              双击
  python3 mac_gui.py drag X1 Y1 X2 Y2        拖拽
  python3 mac_gui.py scroll N                滚动（正数向上）
  python3 mac_gui.py type "文本"             输入文本（支持中文）
  python3 mac_gui.py key KEY [MOD,...]       按键，如: key return / key t cmd
  python3 mac_gui.py shot [name]             截图（自动缩放到 1600px 便于查看）
  python3 mac_gui.py activate PID            把某进程窗口切到前台
  python3 mac_gui.py axlist PID              列出某进程的 AX 元素树（浅层）
  python3 mac_gui.py axclick PID xpath       点击 AX 元素（如 "0/1/2"）

坐标系：全局屏幕坐标，单位是「点」(point)，原点在左上角。
Retina 屏幕上截图是 2 倍像素，所以 像素坐标 / 2 = 点坐标。
"""
import sys
from pathlib import Path

_SCRIPT_DIR = str(Path(__file__).resolve().parent)
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)

from mac_gui_actions import (  # noqa: E402
    click,
    cmd_activate,
    cmd_active,
    cmd_axclick,
    cmd_axfind,
    cmd_axlist,
    cmd_focused_window,
    cmd_front,
    cmd_scale,
    cmd_shot,
    cmd_windows,
    cmd_windows_all,
    double_click,
    drag,
    mouse_pos,
    move_to,
    press_key,
    scroll,
    type_text,
)
from mac_gui_ffi import ax  # noqa: E402


def main(argv):
    if len(argv) < 2:
        print(__doc__)
        return
    cmd = argv[1]
    a = argv[2:]
    if cmd == "windows":
        cmd_windows()
    elif cmd == "windowsall":
        cmd_windows_all()
    elif cmd == "front":
        cmd_front()
    elif cmd == "active":
        cmd_active()
    elif cmd == "pos":
        x, y = mouse_pos()
        print(f"{x:.0f} {y:.0f}")
    elif cmd == "move":
        move_to(float(a[0]), float(a[1]))
        print(f"鼠标移到 {a[0]},{a[1]}")
    elif cmd == "click":
        click(float(a[0]), float(a[1]), a[2] if len(a) > 2 else "left")
        print(f"点击 {a[0]},{a[1]}")
    elif cmd == "dclick":
        double_click(float(a[0]), float(a[1]))
        print(f"双击 {a[0]},{a[1]}")
    elif cmd == "drag":
        drag(float(a[0]), float(a[1]), float(a[2]), float(a[3]))
        print("拖拽完成")
    elif cmd == "scroll":
        scroll(int(a[0]))
        print(f"滚动 {a[0]}")
    elif cmd == "type":
        type_text(a[0])
        print(f"已输入 {len(a[0])} 个字符")
    elif cmd == "key":
        mods = a[1].split(",") if len(a) > 1 else []
        press_key(a[0], mods)
        print(f"按键 {a[0]} {'+'.join(mods)}")
    elif cmd == "shot":
        cmd_shot(a[0] if a else "shot")
    elif cmd == "axlist":
        cmd_axlist(a[0], a[1] if len(a) > 1 else 4)
    elif cmd == "axclick":
        cmd_axclick(a[0], a[1])
    elif cmd == "axfind":
        cmd_axfind(a[0], a[1])
    elif cmd == "activate":
        cmd_activate(a[0])
    elif cmd == "focusedwin":
        cmd_focused_window(a[0])
    elif cmd == "scale":
        cmd_scale()
    elif cmd == "check":
        print("辅助功能:", "已授权" if ax.AXIsProcessTrusted() else "未授权")
    else:
        print(__doc__)


if __name__ == "__main__":
    main(sys.argv)
