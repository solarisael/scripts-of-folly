#![cfg(any(test, target_arch = "wasm32"))]
#![cfg_attr(target_arch = "wasm32", no_std)]

mod budget;
mod frame;
mod page;
mod route;
mod window;

#[cfg(test)]
mod trials;

struct DocumentEngine {
    route: route::State,
    page: page::State,
    frame: frame::State,
    budget: budget::State,
    window: window::State,
}

impl DocumentEngine {
    const fn new() -> Self {
        Self {
            route: route::State::new(),
            page: page::State::new(),
            frame: frame::State::new(),
            budget: budget::State::new(),
            window: window::State::new(),
        }
    }

    fn step(&mut self, op: u32, a: u32, b: u32, c: u32, d: u32) -> u32 {
        match op {
            1..=49 => self.route.step(op, a, b, c, d),
            50..=99 => self.page.step(op, a, b, c, d),
            100..=149 => self.frame.step(op, a, b, c, d),
            150..=199 => self.budget.step(op, a, b, c, d),
            200..=249 => self.window.step(op, a, b, c, d),
            _ => 0,
        }
    }
}

#[cfg(target_arch = "wasm32")]
#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn step(op: u32, a: u32, b: u32, c: u32, d: u32) -> u32 {
    static mut ENGINE: DocumentEngine = DocumentEngine::new();
    // SAFETY: Each instance has private, single-threaded memory and no imports.
    // JS can re-enter only after it receives the action word by value.
    unsafe { (*(&raw mut ENGINE)).step(op, a, b, c, d) }
}
