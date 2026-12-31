#![cfg(any(test, target_arch = "wasm32"))]
#![cfg_attr(target_arch = "wasm32", no_std)]

extern crate alloc;

// The native tests and the browser call the same named methods. Only the
// browser needs the instance-local storage and C calling convention.
macro_rules! engine_api {
    ($(fn $name:ident(&mut $this:ident $(, $arg:ident: $ty:ty)* $(,)?) -> $out:ty $body:block)*) => {
        impl crate::DocumentEngine {
            $(pub(crate) fn $name(&mut $this, $($arg: $ty),*) -> $out $body)*
        }

        #[cfg(target_arch = "wasm32")]
        mod exports {
            $(
                #[unsafe(no_mangle)]
                pub extern "C" fn $name($($arg: $ty),*) -> $out {
                    crate::invoke(|engine| engine.$name($($arg),*))
                }
            )*
        }
    };
}

// Functions of their arguments only. They need no engine and no lock. The
// native tests reach them through the same method names.
macro_rules! pure_api {
    ($(fn $name:ident($($arg:ident: $ty:ty),* $(,)?) -> $out:ty $body:block)*) => {
        #[cfg(test)]
        impl crate::DocumentEngine {
            $(pub(crate) fn $name(&mut self, $($arg: $ty),*) -> $out { pure::$name($($arg),*) })*
        }

        mod pure {
            use super::*;

            $(
                #[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
                pub extern "C" fn $name($($arg: $ty),*) -> $out $body
            )*
        }
    };
}

mod awakening;
mod budget;
mod frame;
mod loading;
mod math;
mod order;
mod page;
mod route;
mod spatial;
mod table;
use table::Table;
mod transition;
mod vram;
mod window;
mod zones;

#[cfg(test)]
mod trials;

// The last host clock reading that counts whole milliseconds exactly.
const MAX_CLOCK_MS: f64 = 9_007_199_254_740_991.0;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Event {
    Swap,
    Swapped,
    Hide(bool),
    Show,
    Visibility(bool),
    Lost,
    Stop,
}

pub struct DocumentEngine {
    spatial: spatial::State,
    awakening: awakening::State,
    route: route::State,
    page: page::State,
    frame: frame::State,
    budget: budget::State,
    window: window::State,
    zones: zones::State,
    transition: transition::State,
    vram: vram::State,
    loading: loading::State,
    stopped: bool,
    hidden: bool,
    document_hidden: bool,
    persisted: bool,
    swapping: bool,
    swap_depth: u32,
}

impl DocumentEngine {
    fn new() -> Self {
        Self {
            spatial: spatial::State::new(),
            awakening: awakening::State::new(),
            route: route::State::new(),
            page: page::State::new(),
            frame: frame::State::new(),
            budget: budget::State::new(),
            window: window::State::new(),
            zones: zones::State::default(),
            transition: transition::State::default(),
            vram: vram::State::default(),
            loading: loading::State::default(),
            stopped: false,
            hidden: false,
            document_hidden: false,
            persisted: false,
            swapping: false,
            swap_depth: 0,
        }
    }

    // No imports or host callbacks during a transition. By the time any
    // listener runs, even a reentrant one sees the new state everywhere.
    fn transition(&mut self, event: Event) {
        self.route.transition(event);
        self.zones.transition(event);
        self.transition.on_event(event);

        self.vram.transition(event);
        self.loading.transition(event);

        self.spatial.transition(event);
        self.awakening.transition(event);

        self.frame.transition(event);
        self.budget.transition(event);
        self.window.transition(event, self.hidden, self.swapping);
        self.page.transition(event, self.hidden);
    }
}

engine_api! {
    fn route_epoch(&mut self) -> u32 { self.route.epoch() }
    fn engine_stopped(&mut self) -> bool { self.stopped }

    fn route_swap(&mut self) -> u32 {
        if self.stopped { return 0; }

        self.swap_depth = self.swap_depth.saturating_add(1);
        self.swapping = true;
        self.transition(Event::Swap);
        self.route.epoch()
    }

    fn route_swapped(&mut self) -> bool {
        if self.stopped || self.swap_depth == 0 { return false; }

        self.swap_depth -= 1;
        if self.swap_depth != 0 { return false; }

        self.swapping = false;
        self.transition(Event::Swapped);
        true
    }

    fn visibility_changed(&mut self, hidden: bool) -> () {
        if self.stopped { return; }

        self.document_hidden = hidden;
        let effective = hidden || self.persisted;
        if self.hidden != effective {
            self.hidden = effective;
            self.transition(Event::Visibility(effective));
        }
    }

    fn page_hide(&mut self, persisted: bool) -> () {
        if self.stopped { return; }

        self.persisted = persisted;
        self.hidden = self.document_hidden || persisted;
        self.transition(Event::Hide(persisted));
    }

    fn page_show(&mut self) -> () {
        if self.stopped { return; }

        self.persisted = false;
        self.hidden = self.document_hidden;
        self.transition(Event::Show);
    }

    fn on_device_lost(&mut self) -> u32 {
        if self.stopped { return 0; }

        self.transition(Event::Lost);
        self.route.recovery()
    }

    fn engine_stop(&mut self) -> () {
        if self.stopped { return; }

        self.stopped = true;
        self.swap_depth = 0;
        self.swapping = false;
        self.transition(Event::Stop);
    }
}

#[cfg(target_arch = "wasm32")]
#[global_allocator]
static ALLOCATOR: dlmalloc::GlobalDlmalloc = dlmalloc::GlobalDlmalloc;

#[cfg(target_arch = "wasm32")]
static INSTANCE: spin::Mutex<Option<DocumentEngine>> = spin::Mutex::new(None);

// One copy of the lock and of the first construction serves every export.
// Inline, that sequence was most of each small export. The lock catches a
// call that enters the engine again: there is only one thread.
//
// SAFETY: `enter` leaks the lock guard. The caller must end the borrow of
// the engine and then call `INSTANCE.force_unlock()` once, before any other
// call to `enter`.
#[cfg(target_arch = "wasm32")]
#[inline(never)]
unsafe fn enter() -> &'static mut DocumentEngine {
    let Some(instance) = INSTANCE.try_lock() else {
        core::arch::wasm32::unreachable()
    };

    spin::MutexGuard::leak(instance).get_or_insert_with(DocumentEngine::new)
}

#[cfg(target_arch = "wasm32")]
fn invoke<T>(command: impl FnOnce(&mut DocumentEngine) -> T) -> T {
    // SAFETY: `invoke` is the only caller of `enter`. It unlocks below,
    // after the borrow of the engine ends with the command.
    let result = command(unsafe { enter() });

    // SAFETY: `enter` took the lock in this call and leaked its guard. The
    // borrow of the engine ended with the command, and panics abort.
    unsafe { INSTANCE.force_unlock() };

    result
}

#[cfg(target_arch = "wasm32")]
#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}
