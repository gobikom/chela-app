//! macOS asks an app to terminate for Cmd+Q, the Quit menu item, Shut Down, Restart and Log Out. All of them end in
//! `[NSApp terminate:]`, which asks the delegate `applicationShouldTerminate:` and, if it says yes, only then tells
//! `applicationWillTerminate:`. tao (0.38) implements the second and not the first, and the second cannot be stopped:
//! Tauri raises no `RunEvent::ExitRequested` for these, only `Exit`, when it is too late to save anything (#483).
//! So the one missing method is added to tao's delegate class: the first request answers "later" and runs the same
//! Quit save as the other exits (`chat_history::quit`: the page closes its open tasks, its chats are written, at most
//! a fixed wait), then replies yes. A second request meanwhile also answers "later"; a finished one answers "now".
//! Not covered, because no program can be: a force quit, a crash, a kill and power loss (chats still open are lost).
use crate::chat_history::quit::{self, Step};
use objc2::ffi::class_addMethod;
use objc2::runtime::{AnyClass, AnyObject, Sel};
use objc2::{msg_send, sel};
use std::sync::OnceLock;
use tauri::{AppHandle, Manager};

const TERMINATE_NOW: usize = 1;
const TERMINATE_LATER: usize = 2;

static HANDLE: OnceLock<AppHandle> = OnceLock::new();

/// What `applicationShouldTerminate:` answers for a step, and the wait to run if it is the first request.
pub(crate) fn reply_for(step: Step) -> (usize, Option<std::sync::mpsc::Receiver<()>>) {
    match step {
        Step::Proceed => (TERMINATE_NOW, None),
        Step::Hold => (TERMINATE_LATER, None),
        Step::Save(done) => (TERMINATE_LATER, Some(done)),
    }
}

extern "C" fn should_terminate(_this: *mut AnyObject, _cmd: Sel, _sender: *mut AnyObject) -> usize {
    let (answer, wait) = reply_for(quit::step(crate::chat_history::supported()));
    if let (Some(done), Some(handle)) = (wait, HANDLE.get().cloned()) {
        std::thread::spawn(move || {
            let page = handle.get_webview_window("chat");
            quit::save(page.as_ref(), &done);
            // `replyToApplicationShouldTerminate:` belongs to the main thread.
            let _ = handle.run_on_main_thread(reply_yes);
        });
    }
    answer
}

fn reply_yes() {
    let Some(class) = AnyClass::get(c"NSApplication") else {
        return;
    };
    // SAFETY: `sharedApplication` and `replyToApplicationShouldTerminate:` are plain NSApplication calls, made on the main thread.
    unsafe {
        let app: *mut AnyObject = msg_send![class, sharedApplication];
        if !app.is_null() {
            let _: () = msg_send![app, replyToApplicationShouldTerminate: true];
        }
    }
}

/// Adds `applicationShouldTerminate:` to the application delegate's class. Call once, on the main thread, after the
/// event loop has set its delegate (the `setup` hook). A missing delegate leaves macOS as it was.
pub(crate) fn install(handle: AppHandle) {
    let _ = HANDLE.set(handle);
    let Some(class) = AnyClass::get(c"NSApplication") else {
        return;
    };
    // SAFETY: the delegate is read on the main thread.
    unsafe {
        let app: *mut AnyObject = msg_send![class, sharedApplication];
        if app.is_null() {
            return;
        }
        let delegate: *mut AnyObject = msg_send![app, delegate];
        if delegate.is_null() {
            return;
        }
        add_to((*delegate).class());
    }
}

/// Adds the method to a delegate class; false if the class already answers it.
fn add_to(target: &AnyClass) -> bool {
    // SAFETY: the method added has the signature `NSApplicationTerminateReply (id self, SEL, NSApplication *)`, encoded `Q@:@`.
    unsafe {
        let imp: unsafe extern "C-unwind" fn() = std::mem::transmute(
            should_terminate as extern "C" fn(*mut AnyObject, Sel, *mut AnyObject) -> usize,
        );
        class_addMethod(
            std::ptr::from_ref(target).cast_mut(),
            sel!(applicationShouldTerminate:),
            imp,
            c"Q@:@".as_ptr(),
        )
        .as_bool()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use objc2::ClassType;
    use objc2::msg_send;
    use objc2::runtime::{ClassBuilder, NSObject};

    #[test]
    fn the_method_is_added_to_a_delegate_class_and_answers_terminate_now_without_history() {
        let builder = ClassBuilder::new(c"ChelaTerminateTestDelegate", NSObject::class())
            .expect("a fresh class name");
        let class = builder.register();
        assert!(add_to(class), "added");
        assert!(!add_to(class), "added once");
        // SAFETY: a plain object of the class just built, asked the one method added.
        let answer: usize = unsafe {
            let object: *mut AnyObject = msg_send![class, new];
            let answer =
                msg_send![object, applicationShouldTerminate: std::ptr::null_mut::<AnyObject>()];
            let _: () = msg_send![object, release];
            answer
        };
        // No history is offered in a test process: macOS may terminate at once.
        assert_eq!(answer, TERMINATE_NOW);
    }

    #[test]
    fn a_terminate_request_takes_the_quit_save_path_once() {
        let gate = quit::Gate::new();
        // Not offered (no history here): macOS terminates at once.
        assert_eq!(reply_for(gate.step(false)).0, TERMINATE_NOW);
        // First request: later, and a wait to run.
        let (answer, wait) = reply_for(gate.step(true));
        assert_eq!(answer, TERMINATE_LATER);
        let done = wait.expect("the first request saves");
        // A second one while saving also waits, and starts no second save.
        let (answer, wait) = reply_for(gate.step(true));
        assert_eq!(answer, TERMINATE_LATER);
        assert!(wait.is_none());
        // The page says it is done: the wait ends; the gate then lets everything through.
        gate.ready();
        assert!(done.recv().is_ok());
        gate.finish();
        assert_eq!(reply_for(gate.step(true)).0, TERMINATE_NOW);
    }
}
