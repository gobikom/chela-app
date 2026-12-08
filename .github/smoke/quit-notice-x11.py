"""Find the shutdown dialog on the smoke's private Xvfb and dismiss it with Return."""

import ctypes as c
import time

x11 = c.CDLL("libX11.so.6")
xtest = c.CDLL("libXtst.so.6")
display_ptr = c.c_void_p
window_id = c.c_ulong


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
free = bind(x11, "XFree", c.c_int, c.c_void_p)
focus = bind(x11, "XSetInputFocus", c.c_int, display_ptr, window_id, c.c_int, c.c_ulong)
get_focus = bind(x11, "XGetInputFocus", c.c_int, display_ptr, c.POINTER(window_id), c.POINTER(c.c_int))
keycode = bind(x11, "XKeysymToKeycode", c.c_uint, display_ptr, c.c_ulong)
key = bind(xtest, "XTestFakeKeyEvent", c.c_int, display_ptr, c.c_uint, c.c_int, c.c_ulong)
sync = bind(x11, "XSync", c.c_int, display_ptr, c.c_int)
error_handler = c.CFUNCTYPE(c.c_int, display_ptr, c.c_void_p)
set_error_handler = bind(x11, "XSetErrorHandler", c.c_void_p, error_handler)


def dialog(display):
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
                    if title.value == b"Chela App shutdown warning":
                        return child
                finally:
                    free(title)
    finally:
        free(children)
    return None


display = open_display(None)
if not display:
    raise SystemExit("could not open the private X display")
# The title can appear before mapping, and a Tauri window can vanish while
# being inspected. Retry until the server confirms focus on the named dialog.
ignore_transient_error = error_handler(lambda _display, _event: 0)
set_error_handler(ignore_transient_error)
try:
    deadline = time.monotonic() + 8
    focused, revert = window_id(), c.c_int()
    while True:
        if notice := dialog(display):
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
