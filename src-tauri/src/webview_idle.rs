//! 仅主窗口启用。窗口状态转换和 COM 操作都在 UI 线程，计时线程只负责等待。
#[cfg(any(windows, test))]
#[derive(Default)]
struct Idle {
    generation: u64,
    pending: bool,
    sleeping: bool,
    busy: bool,
}

#[cfg(any(windows, test))]
#[derive(Debug, PartialEq)]
enum Action {
    Wait(u64),
    Wake,
    None,
}

#[cfg(any(windows, test))]
#[derive(Debug, Clone, Copy)]
pub(crate) enum Event {
    Show,
    WindowChanged,
    Busy(bool),
}

#[cfg(any(windows, test))]
impl Idle {
    fn update(&mut self, hidden: bool, event: Event) -> Action {
        if let Event::Busy(busy) = event {
            self.busy = busy;
        }
        if matches!(event, Event::Show) || !hidden || self.busy {
            self.pending = false;
            self.generation = self.generation.wrapping_add(1);
            if std::mem::take(&mut self.sleeping) {
                return Action::Wake;
            }
        } else if !self.pending && !self.sleeping {
            self.pending = true;
            return Action::Wait(self.generation);
        }
        Action::None
    }

    fn expire(&mut self, generation: u64, hidden: bool) -> bool {
        if !self.pending || generation != self.generation {
            return false;
        }
        self.pending = false;
        self.sleeping = hidden && !self.busy;
        self.sleeping
    }
}

#[cfg(windows)]
mod windows_idle {
    use super::{Action, Event, Idle};
    use std::sync::Mutex;
    use tauri::{Manager, WebviewWindow};
    use webview2_com::{
        Microsoft::Web::WebView2::Win32::{
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL, ICoreWebView2_3, ICoreWebView2_19,
        },
        TrySuspendCompletedHandler,
    };
    use windows_core::Interface;

    static STATE: Mutex<Idle> = Mutex::new(Idle {
        generation: 0,
        pending: false,
        sleeping: false,
        busy: false,
    });

    fn hidden(w: &WebviewWindow) -> bool {
        matches!(w.is_visible(), Ok(false)) || matches!(w.is_minimized(), Ok(true))
    }

    fn apply(w: &WebviewWindow, sleep: bool) {
        let _ = w.with_webview(move |webview| {
            // SAFETY: 平台控制器仅在主线程回调内使用，接口版本均在运行时查询。
            unsafe {
                let controller = webview.controller();
                let Ok(core) = controller.CoreWebView2() else {
                    return;
                };
                let Ok(suspend) = core.cast::<ICoreWebView2_3>() else {
                    return;
                };
                if !sleep {
                    let _ = suspend.Resume();
                    let _ = controller.SetIsVisible(true);
                }
                if let Ok(memory) = core.cast::<ICoreWebView2_19>() {
                    let _ = memory.SetMemoryUsageTargetLevel(if sleep {
                        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
                    } else {
                        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
                    });
                }
                if sleep && controller.SetIsVisible(false).is_ok() {
                    let handler =
                        TrySuspendCompletedHandler::create(Box::new(move |status, success| {
                            if status.is_err() || !success {
                                log::debug!("WebView2 suspend declined");
                            }
                            Ok(())
                        }));
                    if let Err(error) = suspend.TrySuspend(&handler) {
                        log::debug!("WebView2 suspend unavailable: {error}");
                    }
                }
            }
        });
    }

    pub(crate) fn update(w: &WebviewWindow, event: Event) {
        if crate::WEBVIEW2_BASE_BROWSER_ARGS.contains("--remote-debugging-port") {
            return;
        }
        let hidden_now = hidden(w);
        let Ok(action) = STATE
            .lock()
            .map(|mut state| state.update(hidden_now, event))
        else {
            return;
        };
        match action {
            Action::None => (),
            Action::Wake => apply(w, false),
            Action::Wait(generation) => {
                let app = w.app_handle().clone();
                if let Err(error) = std::thread::Builder::new()
                    .name("webview-idle".into())
                    .spawn(move || {
                        std::thread::sleep(std::time::Duration::from_secs(8));
                        let handle = app.clone();
                        let _ = app.run_on_main_thread(move || {
                            let Some(window) = handle.get_webview_window("main") else {
                                return;
                            };
                            let still_hidden = hidden(&window);
                            if STATE
                                .lock()
                                .is_ok_and(|mut state| state.expire(generation, still_hidden))
                            {
                                apply(&window, true);
                            }
                        });
                    })
                {
                    log::warn!("WebView idle timer unavailable: {error}");
                    if let Ok(mut state) = STATE.lock() {
                        state.expire(generation, false);
                    }
                }
            }
        }
    }
}
#[cfg(windows)]
pub(crate) use windows_idle::update;

#[tauri::command]
pub(crate) fn webview_set_idle_busy(window: tauri::WebviewWindow, busy: bool) {
    #[cfg(windows)]
    if window.label() == "main" {
        update(&window, Event::Busy(busy));
    }
    #[cfg(not(windows))]
    let _ = (window, busy);
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn hidden_window_events_during_suspension_do_not_consume_the_wakeup() {
        let mut idle = Idle::default();
        assert_eq!(idle.update(true, Event::WindowChanged), Action::Wait(0));
        assert!(idle.expire(0, true));
        // WebView2 隐藏控制器时可同步引发焦点事件，此时宿主窗口仍在托盘。
        assert_eq!(idle.update(true, Event::WindowChanged), Action::None);
        assert_eq!(idle.update(true, Event::WindowChanged), Action::None);
        assert_eq!(idle.update(true, Event::Show), Action::Wake);
        assert_eq!(idle.update(false, Event::WindowChanged), Action::None);
    }

    #[test]
    fn wake_and_writes_invalidate_old_timers() {
        let mut idle = Idle::default();
        assert_eq!(idle.update(true, Event::WindowChanged), Action::Wait(0));
        assert_eq!(idle.update(true, Event::WindowChanged), Action::None);
        assert_eq!(idle.update(false, Event::WindowChanged), Action::None);
        assert_eq!(idle.update(true, Event::WindowChanged), Action::Wait(1));
        assert!(!idle.expire(0, true));
        assert_eq!(idle.update(true, Event::Busy(true)), Action::None);
        assert!(!idle.expire(1, true));
        assert_eq!(idle.update(true, Event::WindowChanged), Action::None);
        assert_eq!(idle.update(true, Event::Busy(false)), Action::Wait(3));
        assert!(idle.expire(3, true));
        assert_eq!(idle.update(true, Event::Busy(true)), Action::Wake);
        assert_eq!(idle.update(true, Event::Busy(false)), Action::Wait(4));
        assert!(!idle.expire(4, false));
        assert_eq!(idle.update(true, Event::WindowChanged), Action::Wait(4));
        assert!(idle.expire(4, true));
        assert_eq!(idle.update(false, Event::WindowChanged), Action::Wake);
        assert_eq!(idle.update(false, Event::WindowChanged), Action::None);
    }
}
