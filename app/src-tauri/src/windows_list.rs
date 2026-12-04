//! Lists other apps' visible windows, top-most first, so the cat can sit on them.
//! Only positions and sizes are read: no window titles, no contents, no permissions.
//! Raw system calls (no wrapper crates) so the exact function signatures are known.

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct RawWin {
    pub id: i64,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

/// macOS: points, global, origin at the top-left of the main display.
/// Windows: physical pixels, virtual-screen coordinates.
pub fn list(own_window: isize) -> Vec<RawWin> {
    imp::list(own_window)
}

#[cfg(target_os = "macos")]
mod imp {
    use super::RawWin;
    use std::ffi::{c_char, c_void, CString};

    type CFTypeRef = *const c_void;
    type CFIndex = isize;
    const K_CF_NUMBER_FLOAT64: CFIndex = 6;
    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
    const ON_SCREEN_ONLY: u32 = 1 << 0;
    const EXCLUDE_DESKTOP_ELEMENTS: u32 = 1 << 4;

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFArrayGetCount(array: CFTypeRef) -> CFIndex;
        fn CFArrayGetValueAtIndex(array: CFTypeRef, index: CFIndex) -> CFTypeRef;
        fn CFDictionaryGetValue(dict: CFTypeRef, key: CFTypeRef) -> CFTypeRef;
        fn CFNumberGetValue(number: CFTypeRef, the_type: CFIndex, value: *mut c_void) -> u8;
        fn CFStringCreateWithCString(
            alloc: CFTypeRef,
            c_str: *const c_char,
            encoding: u32,
        ) -> CFTypeRef;
        fn CFRelease(cf: CFTypeRef);
    }
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGWindowListCopyWindowInfo(option: u32, relative_to_window: u32) -> CFTypeRef;
    }

    /// An owned CFString used as a dictionary key; released on drop.
    struct Key(CFTypeRef);
    impl Key {
        fn new(name: &str) -> Key {
            let c = CString::new(name).unwrap_or_default();
            // SAFETY: c is a valid NUL-terminated string; the result is +1 and released in Drop.
            Key(unsafe {
                CFStringCreateWithCString(std::ptr::null(), c.as_ptr(), K_CF_STRING_ENCODING_UTF8)
            })
        }
    }
    impl Drop for Key {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: we own this +1 reference.
                unsafe { CFRelease(self.0) }
            }
        }
    }

    /// Reads a CFNumber value from a CFDictionary as f64.
    /// SAFETY: `dict` must be a valid CFDictionary whose value for `key` (if any) is a CFNumber.
    unsafe fn number(dict: CFTypeRef, key: &Key) -> Option<f64> {
        if key.0.is_null() {
            return None;
        }
        let value = CFDictionaryGetValue(dict, key.0);
        if value.is_null() {
            return None;
        }
        let mut out: f64 = 0.0;
        // Returns false only when the conversion is lossy; the value is still written.
        CFNumberGetValue(
            value,
            K_CF_NUMBER_FLOAT64,
            &mut out as *mut f64 as *mut c_void,
        );
        Some(out)
    }

    pub fn list(_own_window: isize) -> Vec<RawWin> {
        let mut out = Vec::new();
        let pid = std::process::id() as f64;
        let k_layer = Key::new("kCGWindowLayer");
        let k_pid = Key::new("kCGWindowOwnerPID");
        let k_alpha = Key::new("kCGWindowAlpha");
        let k_bounds = Key::new("kCGWindowBounds");
        let k_number = Key::new("kCGWindowNumber");
        let (kx, ky, kw, kh) = (
            Key::new("X"),
            Key::new("Y"),
            Key::new("Width"),
            Key::new("Height"),
        );
        // SAFETY: CGWindowListCopyWindowInfo returns a +1 CFArray of CFDictionary (or null),
        // released below. Every value read from it is borrowed (get rule), never released.
        unsafe {
            let array = CGWindowListCopyWindowInfo(ON_SCREEN_ONLY | EXCLUDE_DESKTOP_ELEMENTS, 0);
            if array.is_null() {
                return out;
            }
            for i in 0..CFArrayGetCount(array) {
                let dict = CFArrayGetValueAtIndex(array, i);
                if dict.is_null() {
                    continue;
                }
                if number(dict, &k_layer).unwrap_or(1.0) != 0.0 {
                    continue; // menu bar, Dock, overlays, ...
                }
                if number(dict, &k_pid) == Some(pid) {
                    continue; // our own overlay
                }
                if number(dict, &k_alpha).unwrap_or(1.0) < 0.1 {
                    continue;
                }
                let bounds = CFDictionaryGetValue(dict, k_bounds.0);
                if bounds.is_null() {
                    continue;
                }
                let (Some(x), Some(y), Some(w), Some(h)) = (
                    number(bounds, &kx),
                    number(bounds, &ky),
                    number(bounds, &kw),
                    number(bounds, &kh),
                ) else {
                    continue;
                };
                if w < 120.0 || h < 80.0 {
                    continue;
                }
                let id = number(dict, &k_number).unwrap_or(-1.0) as i64;
                out.push(RawWin { id, x, y, w, h });
            }
            CFRelease(array);
        }
        out
    }
}

#[cfg(target_os = "windows")]
mod imp {
    use super::RawWin;
    use std::ffi::c_void;

    type Hwnd = isize;

    #[repr(C)]
    #[derive(Default)]
    struct Rect {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }

    #[link(name = "user32")]
    extern "system" {
        fn EnumWindows(callback: extern "system" fn(Hwnd, isize) -> i32, lparam: isize) -> i32;
        fn IsWindowVisible(hwnd: Hwnd) -> i32;
        fn IsIconic(hwnd: Hwnd) -> i32;
        fn GetWindowLongPtrW(hwnd: Hwnd, index: i32) -> isize;
        fn GetClassNameW(hwnd: Hwnd, buffer: *mut u16, max_count: i32) -> i32;
    }
    #[link(name = "dwmapi")]
    extern "system" {
        fn DwmGetWindowAttribute(hwnd: Hwnd, attribute: u32, value: *mut c_void, size: u32) -> i32;
    }

    const GWL_EXSTYLE: i32 = -20;
    const WS_EX_TOOLWINDOW: isize = 0x0000_0080;
    const DWMWA_EXTENDED_FRAME_BOUNDS: u32 = 9;
    const DWMWA_CLOAKED: u32 = 14;

    struct Ctx {
        own: Hwnd,
        out: Vec<RawWin>,
    }

    extern "system" fn visit(hwnd: Hwnd, lparam: isize) -> i32 {
        // SAFETY: lparam is the &mut Ctx handed to EnumWindows in `list`, alive for the whole call.
        let ctx = unsafe { &mut *(lparam as *mut Ctx) };
        // SAFETY: plain Win32 queries on a window handle EnumWindows just gave us.
        unsafe {
            if hwnd == ctx.own || IsWindowVisible(hwnd) == 0 || IsIconic(hwnd) != 0 {
                return 1;
            }
            if GetWindowLongPtrW(hwnd, GWL_EXSTYLE) & WS_EX_TOOLWINDOW != 0 {
                return 1;
            }
            let mut cloaked: u32 = 0;
            if DwmGetWindowAttribute(
                hwnd,
                DWMWA_CLOAKED,
                &mut cloaked as *mut u32 as *mut c_void,
                4,
            ) == 0
                && cloaked != 0
            {
                return 1; // hidden UWP windows, other virtual desktops
            }
            let mut buf = [0u16; 64];
            let n = GetClassNameW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
            let class = String::from_utf16_lossy(&buf[..n.max(0) as usize]);
            if matches!(
                class.as_str(),
                "Shell_TrayWnd" | "Shell_SecondaryTrayWnd" | "Progman" | "WorkerW"
            ) {
                return 1;
            }
            let mut r = Rect::default();
            if DwmGetWindowAttribute(
                hwnd,
                DWMWA_EXTENDED_FRAME_BOUNDS,
                &mut r as *mut Rect as *mut c_void,
                std::mem::size_of::<Rect>() as u32,
            ) != 0
            {
                return 1;
            }
            let (w, h) = ((r.right - r.left) as f64, (r.bottom - r.top) as f64);
            if w < 120.0 || h < 80.0 {
                return 1;
            }
            ctx.out.push(RawWin {
                id: hwnd as i64,
                x: r.left as f64,
                y: r.top as f64,
                w,
                h,
            });
        }
        1
    }

    pub fn list(own_window: isize) -> Vec<RawWin> {
        let mut ctx = Ctx {
            own: own_window,
            out: Vec::new(),
        };
        // SAFETY: `visit` only dereferences lparam as the Ctx above, which outlives this call.
        unsafe {
            EnumWindows(visit, &mut ctx as *mut Ctx as isize);
        }
        ctx.out
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
mod imp {
    pub fn list(_own_window: isize) -> Vec<super::RawWin> {
        Vec::new()
    }
}
