use std::sync::{Condvar, Mutex};

struct State {
    busy: bool,
    foreground_waiting: usize,
}

static STATE: Mutex<State> = Mutex::new(State { busy: false, foreground_waiting: 0 });
static AVAILABLE: Condvar = Condvar::new();

pub(crate) struct Slot;

/// One heavy job at a time: exports, shares, backups, archiving and reels. User-requested work waits its turn and
/// goes ahead of scheduled jobs. Capture, replay saves and library previews never enter this gate; previews only
/// slow down while it's busy.
pub(crate) fn enter() -> Slot {
    let mut state = STATE.lock().unwrap();
    state.foreground_waiting += 1;
    state = AVAILABLE.wait_while(state, |state| state.busy).unwrap();
    state.foreground_waiting -= 1;
    state.busy = true;
    Slot
}

/// For scheduled work, which never waits and never jumps ahead of a user-requested job.
pub(crate) fn try_background() -> Option<Slot> {
    let mut state = STATE.lock().unwrap();
    if state.busy || state.foreground_waiting > 0 { return None; }
    state.busy = true;
    Some(Slot)
}

pub(crate) fn busy() -> bool {
    STATE.lock().unwrap().busy
}

impl Drop for Slot {
    fn drop(&mut self) {
        STATE.lock().unwrap().busy = false;
        AVAILABLE.notify_all();
    }
}
