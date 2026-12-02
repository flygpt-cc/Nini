//! In-app WebView snapshot (QA / verification hook).
//!
//! macOS gates `screencapture` and `CGWindowListCreateImage` behind the Screen
//! Recording TCC permission, which a terminal-launched agent usually lacks.
//! `WKWebView.takeSnapshot` renders the page **inside our own process**, so it
//! needs no permission and still proves what the window displays.
//!
//! Enabled by `NINI_DESKTOP_SNAPSHOT=/path/to.png` at launch, or via the
//! `nini_desktop_snapshot` command.

use std::path::Path;

use tauri::WebviewWindow;

#[cfg(target_os = "macos")]
pub fn capture(window: &WebviewWindow, path: &Path) -> Result<(), String> {
    use tauri::Manager;

    let view = window.ns_view().map_err(|error| error.to_string())? as usize;
    let target = path.to_string_lossy().to_string();
    window
        .app_handle()
        .run_on_main_thread(move || unsafe { capture_on_main(view, target) })
        .map_err(|error| error.to_string())
}

#[cfg(target_os = "macos")]
unsafe fn capture_on_main(view_address: usize, target: String) {
    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::runtime::AnyObject;
    use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSImage, NSView};
    use objc2_foundation::{NSDictionary, NSError, NSString};

    let view = unsafe { &*(view_address as *const NSView) };
    let Some(webview) = (unsafe { find_webview(view) }) else {
        eprintln!("[nini-desktop] snapshot: no WKWebView under the window view");
        return;
    };

    let block = RcBlock::new(move |image: *mut NSImage, error: *mut NSError| {
        if !error.is_null() {
            let message = unsafe { (*error).localizedDescription() };
            eprintln!("[nini-desktop] snapshot failed: {message}");
            return;
        }
        if image.is_null() {
            eprintln!("[nini-desktop] snapshot returned no image");
            return;
        }
        unsafe {
            let image = &*image;
            let Some(tiff) = image.TIFFRepresentation() else {
                eprintln!("[nini-desktop] snapshot: TIFFRepresentation failed");
                return;
            };
            let Some(rep) = NSBitmapImageRep::imageRepWithData(&tiff) else {
                eprintln!("[nini-desktop] snapshot: NSBitmapImageRep failed");
                return;
            };
            let props: Retained<NSDictionary<objc2_app_kit::NSBitmapImageRepPropertyKey, AnyObject>> =
                NSDictionary::new();
            let Some(png) = rep.representationUsingType_properties(
                NSBitmapImageFileType::PNG,
                &props,
            ) else {
                eprintln!("[nini-desktop] snapshot: PNG encode failed");
                return;
            };
            let written = png.writeToFile_atomically(&NSString::from_str(&target), true);
            eprintln!("[nini-desktop] snapshot written={written} path={target}");
        }
    });

    unsafe {
        webview.takeSnapshotWithConfiguration_completionHandler(None, &block);
    }
    // The completion handler is copied by WebKit (ObjC copy convention), so our
    // handle can go away; leaking one block per snapshot just keeps this simple.
    std::mem::forget(block);
}

#[cfg(target_os = "macos")]
unsafe fn find_webview(view: &objc2_app_kit::NSView) -> Option<objc2::rc::Retained<objc2_web_kit::WKWebView>> {
    use objc2::rc::Retained;
    use objc2::runtime::AnyObject;
    use objc2::ClassType;
    use objc2_app_kit::NSView;
    use objc2_web_kit::WKWebView;

    let object: &AnyObject = unsafe { &*(view as *const NSView as *const AnyObject) };
    let is_webview: bool = unsafe { objc2::msg_send![object, isKindOfClass: WKWebView::class()] };
    if is_webview {
        return unsafe { Retained::retain(view as *const NSView as *mut WKWebView) };
    }
    let subviews = view.subviews();
    for subview in subviews.iter() {
        if let Some(found) = unsafe { find_webview(&subview) } {
            return Some(found);
        }
    }
    None
}

#[cfg(not(target_os = "macos"))]
pub fn capture(_window: &WebviewWindow, _path: &Path) -> Result<(), String> {
    Err("snapshot is only implemented on macOS".to_string())
}
