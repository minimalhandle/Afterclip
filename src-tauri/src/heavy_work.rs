use std::sync::{Condvar, Mutex};

struct State {
    busy: bool,
    foreground_waiting: usize,
}

static STATE: Mutex<State> = Mutex::new(State { busy: false, foreground_waiting: 0 });
static AVAILABLE: Condvar = Condvar::new();

pub(crate) struct Slot;

/// User-requested exports go ahead of previews and scheduled jobs. Capture and replay saves never enter this gate.
pub(crate) fn enter(foreground: bool) -> Slot {
    let mut state = STATE.lock().unwrap();
    if foreground { state.foreground_waiting += 1; }
    state = AVAILABLE.wait_while(state, |state| state.busy || (!foreground && state.foreground_waiting > 0)).unwrap();
    if foreground { state.foreground_waiting -= 1; }
    state.busy = true;
    Slot
}

pub(crate) fn try_background() -> Option<Slot> {
    let mut state = STATE.lock().unwrap();
    if state.busy || state.foreground_waiting > 0 { return None; }
    state.busy = true;
    Some(Slot)
}

impl Drop for Slot {
    fn drop(&mut self) {
        STATE.lock().unwrap().busy = false;
        AVAILABLE.notify_all();
    }
}
