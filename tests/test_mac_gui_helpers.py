import importlib.util
import pathlib
import sys
import types
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[1]
SCRIPTS_DIR = ROOT / "scripts"


def load_module_with_stub_ctypes(name: str, filename: str):
    fake_cdll = mock.MagicMock()
    fake_util = types.SimpleNamespace(find_library=lambda _name: "/System/Library/Frameworks/Fake.framework/Fake")
    fake_ctypes = types.ModuleType("ctypes")
    fake_ctypes.CDLL = lambda _path: fake_cdll
    fake_ctypes.util = fake_util
    fake_ctypes.Structure = object
    fake_ctypes.c_double = float
    fake_ctypes.c_uint32 = int
    fake_ctypes.c_uint64 = int
    fake_ctypes.c_uint16 = int
    fake_ctypes.c_ulong = int
    fake_ctypes.c_int32 = int
    fake_ctypes.c_size_t = int
    fake_ctypes.c_long = int
    fake_ctypes.c_int = int
    fake_ctypes.c_bool = bool
    class _FakeVoidP:
        @classmethod
        def in_dll(cls, _lib, _name):
            return None

    fake_ctypes.c_void_p = _FakeVoidP
    fake_ctypes.c_char_p = bytes
    fake_ctypes.POINTER = lambda _t: object
    fake_ctypes.byref = lambda _x: None
    fake_ctypes.cast = lambda x, _t: x
    fake_ctypes.create_string_buffer = lambda n: bytearray(n if isinstance(n, int) else len(n))

    spec = importlib.util.spec_from_file_location(name, SCRIPTS_DIR / filename)
    module = importlib.util.module_from_spec(spec)
    sys.path.insert(0, str(SCRIPTS_DIR))
    try:
        with mock.patch.dict(sys.modules, {"ctypes": fake_ctypes, "ctypes.util": fake_util}):
            spec.loader.exec_module(module)
    finally:
        sys.path.pop(0)
    return module


class MacGuiHelpersTest(unittest.TestCase):
    def test_keycodes_and_modifiers_present(self):
        actions = load_module_with_stub_ctypes("mac_gui_actions_test", "mac_gui_actions.py")
        self.assertEqual(actions.KEYCODES["return"], 36)
        self.assertEqual(actions.KEYCODES["escape"], 53)
        self.assertEqual(actions.MODIFIERS["cmd"], 1 << 20)
        self.assertEqual(actions.MODIFIERS["option"], 1 << 19)

    def test_press_key_unknown_raises_system_exit(self):
        actions = load_module_with_stub_ctypes("mac_gui_actions_test2", "mac_gui_actions.py")
        with self.assertRaises(SystemExit):
            actions.press_key("definitely_unknown_key")


if __name__ == "__main__":
    unittest.main()
