"""Observe the owned shutdown dialog, or dismiss it with Return, on private Xvfb."""

import ctypes as c
import re
import sys
import time

x11 = c.CDLL("libX11.so.6")
xtest = c.CDLL("libXtst.so.6")
display_ptr = c.c_void_p
window_id = c.c_ulong


class WindowAttributes(c.Structure):
    _fields_ = (
        [(name, c.c_int) for name in ("x", "y", "width", "height", "border_width", "depth")]
        + [("visual", c.c_void_p), ("root", window_id)]
        + [(name, c.c_int) for name in ("class", "bit_gravity", "win_gravity", "backing_store")]
        + [("backing_planes", c.c_ulong), ("backing_pixel", c.c_ulong), ("save_under", c.c_int),
           ("colormap", window_id), ("map_installed", c.c_int), ("map_state", c.c_int)]
        + [(name, c.c_long) for name in ("all_event_masks", "your_event_mask", "do_not_propagate_mask")]
        + [("override_redirect", c.c_int), ("screen", c.c_void_p)]
    )


def bind(lib, name, result, *args):
    function = getattr(lib, name)
    function.restype = result
    function.argtypes = args
    return function


open_display = bind(x11, "XOpenDisplay", display_ptr, c.c_char_p)
close_display = bind(x11, "XCloseDisplay", c.c_int, display_ptr)
root_window = bind(x11, "XDefaultRootWindow", window_id, display_ptr)
query_tree = bind(x11, "XQueryTree", c.c_int, display_ptr, window_id,
                  c.POINTER(window_id), c.POINTER(window_id),
                  c.POINTER(c.POINTER(window_id)), c.POINTER(c.c_uint))
fetch_name = bind(x11, "XFetchName", c.c_int, display_ptr, window_id, c.POINTER(c.c_char_p))
attributes = bind(x11, "XGetWindowAttributes", c.c_int, display_ptr, window_id,
                  c.POINTER(WindowAttributes))
atom = bind(x11, "XInternAtom", window_id, display_ptr, c.c_char_p, c.c_int)
get_property = bind(x11, "XGetWindowProperty", c.c_int, display_ptr, window_id, window_id,
                    c.c_long, c.c_long, c.c_int, window_id, c.POINTER(window_id),
                    c.POINTER(c.c_int), c.POINTER(c.c_ulong), c.POINTER(c.c_ulong),
                    c.POINTER(c.c_void_p))
free = bind(x11, "XFree", c.c_int, c.c_void_p)
focus = bind(x11, "XSetInputFocus", c.c_int, display_ptr, window_id, c.c_int, c.c_ulong)
get_focus = bind(x11, "XGetInputFocus", c.c_int, display_ptr, c.POINTER(window_id), c.POINTER(c.c_int))
keycode = bind(x11, "XKeysymToKeycode", c.c_uint, display_ptr, c.c_ulong)
key = bind(xtest, "XTestFakeKeyEvent", c.c_int, display_ptr, c.c_uint, c.c_int, c.c_ulong)
sync = bind(x11, "XSync", c.c_int, display_ptr, c.c_int)
error_handler = c.CFUNCTYPE(c.c_int, display_ptr, c.c_void_p)
set_error_handler = bind(x11, "XSetErrorHandler", c.c_void_p, error_handler)


def belongs_to_app(display, window, expected_pid):
    kind, fmt, count, left, value = window_id(), c.c_int(), c.c_ulong(), c.c_ulong(), c.c_void_p()
    cardinal = 6  # XA_CARDINAL
    status = get_property(display, window, atom(display, b"_NET_WM_PID", 0), 0, 1, 0,
                          cardinal, c.byref(kind), c.byref(fmt), c.byref(count), c.byref(left),
                          c.byref(value))
    try:
        return (status == 0 and kind.value == cardinal and fmt.value == 32 and count.value == 1
                and not left.value and value and c.cast(value, c.POINTER(c.c_ulong))[0] == expected_pid)
    finally:
        if value:
            free(value)


def dialog(display, expected_pid):
    root, parent, count = window_id(), window_id(), c.c_uint()
    children = c.POINTER(window_id)()
    if not query_tree(display, root_window(display), c.byref(root), c.byref(parent),
                      c.byref(children), c.byref(count)):
        raise SystemExit("could not inspect the private X display")
    try:
        for child in children[:count.value]:
            title = c.c_char_p()
            if fetch_name(display, child, c.byref(title)):
                try:
                    if title.value == b"Chela App shutdown warning" and belongs_to_app(display, child, expected_pid):
                        return child
                finally:
                    free(title)
    finally:
        free(children)
    return None


display_name, expected_pid, *mode = sys.argv[1:]
if mode not in ([], ["--observe"]):
    raise SystemExit("expected optional --observe")
if not re.fullmatch(r":[0-9]+", display_name) or not expected_pid.isdecimal():
    raise SystemExit("expected the owned local Xvfb display and app PID")
display = open_display(display_name.encode("ascii"))
if not display:
    raise SystemExit("could not open the private X display")
# The title can appear before mapping, and a Tauri window can vanish while
# being inspected. Retry until the server confirms focus on the named dialog.
ignore_transient_error = error_handler(lambda _display, _event: 0)
set_error_handler(ignore_transient_error)
try:
    deadline = time.monotonic() + 15
    focused, revert = window_id(), c.c_int()
    while True:
        if notice := dialog(display, int(expected_pid)):
            if mode:
                info = WindowAttributes()
                if attributes(display, notice, c.byref(info)) and info.map_state == 2:  # IsViewable
                    raise SystemExit(0)
            else:
                # Xvfb has no window manager. X refuses focus on an unmapped window.
                focus(display, notice, 2, 0)
                get_focus(display, c.byref(focused), c.byref(revert))
                if focused.value == notice:
                    break
        if time.monotonic() >= deadline:
            raise SystemExit("shutdown warning was not viewable and focusable")
        time.sleep(0.05)
    enter = keycode(display, 0xFF0D)  # XK_Return
    if not enter or not key(display, enter, 1, 0) or not key(display, enter, 0, 0):
        raise SystemExit("could not send Return to the shutdown warning")
    sync(display, 0)
finally:
    close_display(display)
