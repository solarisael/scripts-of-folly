use alloc::vec::Vec;

use crate::Event;
use crate::MAX_CLOCK_MS;
use crate::math::decay;

mod ink;
use ink::smoothstep;

pub const LOADING_KIND_DOCUMENT: u32 = 0;
pub const LOADING_KIND_PAGE: u32 = 1;
pub const LOADING_KIND_GPU: u32 = 2;
pub const LOADING_KIND_TEXT: u32 = 3;
pub const LOADING_KIND_FONTS: u32 = 4;
pub const LOADING_KIND_IMAGE: u32 = 5;

pub const LOADING_STATE_IDLE: u32 = 0;
pub const LOADING_STATE_WAITING: u32 = 1;
pub const LOADING_STATE_ACTIVE: u32 = 2;
pub const LOADING_STATE_FINISHING: u32 = 3;

// Decorative work shares this deadline, counted from the start of the load.
// Public because an ink overlay outlives the load that started it.
pub const LOADING_MS_REVEAL: u32 = 3000;

const REVEAL_LIMIT_MS: f64 = LOADING_MS_REVEAL as f64;
const TASK_LIMIT_MS: f64 = 10_000.0;
const LINGER_MS: f64 = 160.0;
const SHOW_AFTER_MS: f64 = 1000.0;
const LABEL_AFTER_MS: f64 = 2000.0;
const MIN_SHOWN_MS: f64 = 700.0;
const FILL_END_MS: f64 = 380.0;
const FINISH_MS: f64 = 420.0;
const EASE_MS: f64 = 450.0;
const CREEP_CEILING: f64 = 0.90;
const REAL_CEILING: f64 = 0.98;

const ESTIMATE_WEIGHT: f64 = 0.3;
const ESTIMATE_MIN_MS: f64 = 50.0;
// First guesses, before this device has measured anything.
const DEFAULT_ESTIMATES: [f64; 6] = {
    let mut ms = [0.0; 6];
    ms[LOADING_KIND_DOCUMENT as usize] = 1200.0;
    ms[LOADING_KIND_PAGE as usize] = 700.0;
    ms[LOADING_KIND_GPU as usize] = 900.0;
    ms[LOADING_KIND_TEXT as usize] = 500.0;
    ms[LOADING_KIND_FONTS as usize] = 500.0;
    ms[LOADING_KIND_IMAGE as usize] = 800.0;
    ms
};

const MAX_TASKS: usize = 256;

struct Task {
    id: u32,
    kind: u32,
    start: f64,
    // A reported share of the work. Negative until a source reports one.
    fraction: f64,
    // False once the document was hidden during the task.
    timed: bool,
}

#[derive(Clone, Copy, PartialEq)]
enum Entry {
    Begin,
    Join,
    Navigate,
}

// Every stored time counts visible milliseconds since the load started.
// Hidden time never passes, so no deadline can expire behind the visitor.
pub struct State {
    estimates: [f64; 6],
    // In start order: the first one is the bottleneck.
    tasks: Vec<Task>,
    total: u32,
    serial: u32,
    state: u32,
    // The last host reading. After a hidden spell the next one only rebases.
    last: f64,
    rebase: bool,
    time: f64,
    done_at: f64,
    // Negative when the thread was on screen before this load.
    shown_at: f64,
    finish_at: f64,
    eased_at: f64,
    fill: f32,
    finish_from: f32,
    reduced_motion: bool,
}

impl Default for State {
    fn default() -> Self {
        Self {
            estimates: DEFAULT_ESTIMATES,
            tasks: Vec::new(),
            total: 0,
            serial: 0,
            state: LOADING_STATE_IDLE,
            last: 0.0,
            rebase: false,
            time: 0.0,
            done_at: 0.0,
            shown_at: 0.0,
            finish_at: 0.0,
            eased_at: 0.0,
            fill: 0.0,
            finish_from: 0.0,
            reduced_motion: false,
        }
    }
}

impl State {
    pub fn transition(&mut self, event: Event) {
        match event {
            Event::Hide(_) | Event::Lost | Event::Stop => self.idle(),
            Event::Visibility(true) => {
                self.rebase = true;
                for task in &mut self.tasks {
                    task.timed = false;
                }
            }
            _ => {}
        }
    }

    fn idle(&mut self) {
        self.tasks.clear();
        self.state = LOADING_STATE_IDLE;
        self.fill = 0.0;
    }

    fn visible(&self) -> bool {
        self.state >= LOADING_STATE_ACTIVE
    }

    // Work comes in short chains. A load survives the gaps between them.
    fn running(&self) -> bool {
        !self.tasks.is_empty() || self.time - self.done_at < LINGER_MS
    }

    // A thread already on screen stays there and starts its fill again.
    fn start_load(&mut self, now: f64, hidden: bool) {
        self.shown_at -= self.time;
        self.state = if self.visible() { LOADING_STATE_ACTIVE } else { LOADING_STATE_WAITING };

        self.tasks.clear();
        self.total = 0;

        self.last = now;
        self.rebase = hidden;

        self.time = 0.0;
        self.done_at = 0.0;

        self.eased_at = 0.0;
        self.fill = 0.0;
    }

    // Reads the clock, then drops tasks and loads whose time is over. A
    // backward reading adds no time. An invalid one changes nothing.
    fn observe(&mut self, now: f64, hidden: bool) -> bool {
        if !(0.0..=MAX_CLOCK_MS).contains(&now) {
            return false;
        }

        if now >= self.last {
            if !self.rebase {
                self.time += now - self.last;
            }
            self.last = now;
            self.rebase = hidden;
        }

        let time = self.time;
        let mut done_at = self.done_at;

        self.tasks.retain(|task| {
            let deadline = if task.kind == LOADING_KIND_GPU {
                REVEAL_LIMIT_MS
            } else {
                task.start + TASK_LIMIT_MS
            };

            // Date the end by the deadline. A late tick must not extend a load.
            if time >= deadline {
                done_at = done_at.max(deadline);
            }

            time < deadline
        });
        self.done_at = done_at;

        let over = match self.state {
            LOADING_STATE_WAITING => !self.running(),
            LOADING_STATE_FINISHING => time - self.finish_at >= FINISH_MS,
            _ => false,
        };

        if over {
            self.idle();
        }

        true
    }

    fn add(&mut self, kind: u32, now: f64, hidden: bool, entry: Entry) -> u32 {
        if kind as usize >= self.estimates.len() || !self.observe(now, hidden) {
            return 0;
        }

        let running = matches!(self.state, LOADING_STATE_WAITING | LOADING_STATE_ACTIVE)
            && self.running();

        if entry == Entry::Join && !running {
            return 0;
        }

        if entry == Entry::Navigate || !running {
            self.start_load(now, hidden);
        }

        // Decorative work past its deadline joins no load, by any door.
        if kind == LOADING_KIND_GPU && self.time >= REVEAL_LIMIT_MS {
            return 0;
        }

        if self.tasks.len() >= MAX_TASKS {
            return 0;
        }

        self.serial = self.serial.wrapping_add(1).max(1);
        self.total = self.total.saturating_add(1);

        self.tasks.push(Task {
            id: self.serial,
            kind,
            start: self.time,
            fraction: -1.0,
            timed: !hidden,
        });

        self.serial
    }

    fn end(&mut self, id: u32, now: f64, hidden: bool, ok: bool) -> bool {
        // A bad clock still releases the task, but it cannot measure it. A
        // clock that went back is bad too: it adds no time.
        let backward = now < self.last;
        let measured = self.observe(now, hidden) && !backward;

        let Some(index) = self.tasks.iter().position(|task| task.id == id) else {
            return false;
        };

        let task = self.tasks.remove(index);
        self.done_at = self.time;

        if ok && measured && task.timed {
            if let Some(estimate) = self.estimates.get_mut(task.kind as usize) {
                let next = *estimate + (self.time - task.start - *estimate) * ESTIMATE_WEIGHT;
                *estimate = next.clamp(ESTIMATE_MIN_MS, TASK_LIMIT_MS);
            }
        }

        true
    }

    fn target(&self) -> f32 {
        match self.state {
            LOADING_STATE_IDLE => return 0.0,
            LOADING_STATE_FINISHING => return 1.0,
            _ => {}
        }

        let total = f64::from(self.total.max(1));
        let mut sum = total - self.tasks.len() as f64;

        for task in &self.tasks {
            sum += if task.fraction >= 0.0 {
                task.fraction
            } else {
                let estimate = self.estimates.get(task.kind as usize).copied().unwrap_or(TASK_LIMIT_MS);
                CREEP_CEILING * (1.0 - f64::from(decay((task.start - self.time) / estimate)))
            };
        }

        (sum / total).min(REAL_CEILING) as f32
    }

    fn tick(&mut self, now: f64, hidden: bool) {
        if !self.observe(now, hidden) {
            return;
        }

        self.show_or_finish();
        self.ease();
    }

    // The thread shows only for a slow load. Then it stays long enough to read.
    fn show_or_finish(&mut self) {
        let time = self.time;
        let shown_long = time - self.shown_at >= MIN_SHOWN_MS;

        match self.state {
            LOADING_STATE_WAITING if !self.tasks.is_empty() && time >= SHOW_AFTER_MS => {
                self.state = LOADING_STATE_ACTIVE;
                self.shown_at = time;
                self.eased_at = time;
            }
            LOADING_STATE_ACTIVE if !self.running() && shown_long => self.finish(),
            _ => {}
        }
    }

    // The fill follows its target and never goes back.
    fn ease(&mut self) {
        let time = self.time;

        if self.state == LOADING_STATE_FINISHING {
            let t = smoothstep(0.0, FILL_END_MS as f32, (time - self.finish_at) as f32);
            self.fill = (1.0 - (1.0 - self.finish_from) * (1.0 - t)).max(self.fill);
        }

        if self.state != LOADING_STATE_ACTIVE {
            return;
        }

        let target = self.target();

        if target > self.fill {
            let step = 1.0 - decay((self.eased_at - time) / EASE_MS);
            self.fill = (self.fill + (target - self.fill) * step).min(target);
        }

        self.eased_at = time;
    }

    fn finish(&mut self) {
        self.state = LOADING_STATE_FINISHING;
        self.finish_at = self.time;
        self.finish_from = self.fill;
    }

    fn adopt(&mut self, progress: f32, now: f64, hidden: bool) -> bool {
        if !(0.0..=1.0).contains(&progress) || !self.observe(now, hidden) || self.visible() {
            return false;
        }

        let running = self.state == LOADING_STATE_WAITING;

        if !running {
            self.start_load(now, hidden);
        }

        self.state = LOADING_STATE_ACTIVE;
        self.fill = progress.min(REAL_CEILING as f32);

        self.shown_at = self.time - MIN_SHOWN_MS;
        self.eased_at = self.time;

        if !running {
            self.finish();
        }

        true
    }
}

engine_api! {
    // Joins the running load, or starts one dated from `now_ms`.
    fn loading_begin(&mut self, kind: u32, now_ms: f64) -> u32 {
        if self.stopped { return 0; }
        self.loading.add(kind, now_ms, self.hidden, Entry::Begin)
    }
    // Only joins a running load: a shader that a menu opens is not page loading.
    fn loading_join(&mut self, kind: u32, now_ms: f64) -> u32 {
        if self.stopped { return 0; }
        self.loading.add(kind, now_ms, self.hidden, Entry::Join)
    }
    // Always starts a new load and abandons the running one.
    fn loading_navigate(&mut self, kind: u32, now_ms: f64) -> u32 {
        if self.stopped { return 0; }
        self.loading.add(kind, now_ms, self.hidden, Entry::Navigate)
    }
    fn loading_report(&mut self, id: u32, fraction: f64) -> bool {
        if !(0.0..f64::INFINITY).contains(&fraction) { return false; }
        let Some(task) = self.loading.tasks.iter_mut().find(|task| task.id == id) else {
            return false;
        };
        task.fraction = task.fraction.max(fraction.min(REAL_CEILING));
        true
    }
    fn loading_end(&mut self, id: u32, now_ms: f64, ok: bool) -> bool {
        self.loading.end(id, now_ms, self.hidden, ok)
    }
    fn loading_tick(&mut self, now_ms: f64) -> u32 {
        self.loading.tick(now_ms, self.hidden);
        self.loading.state
    }
    // Takes over a thread that CSS already drew up to `progress`.
    fn loading_adopt(&mut self, progress: f32, now_ms: f64) -> bool {
        !self.stopped && self.loading.adopt(progress, now_ms, self.hidden)
    }

    fn loading_state(&mut self) -> u32 { self.loading.state }
    fn loading_progress(&mut self) -> f32 { self.loading.fill }
    fn loading_target(&mut self) -> f32 { self.loading.target() }
    fn loading_visible(&mut self) -> bool { self.loading.visible() }
    fn loading_label_visible(&mut self) -> bool {
        let state = &self.loading;
        state.state == LOADING_STATE_ACTIVE
            && !state.tasks.is_empty()
            && state.time >= LABEL_AFTER_MS
    }
    // The kind of the oldest open task, u32::MAX when none is open.
    fn loading_bottleneck(&mut self) -> u32 {
        self.loading.tasks.first().map_or(u32::MAX, |task| task.kind)
    }
    fn loading_pending(&mut self) -> u32 { self.loading.tasks.len() as u32 }

    fn loading_seed_estimate(&mut self, kind: u32, ms: f64) -> () {
        if !(ms > 0.0 && ms < f64::INFINITY) { return; }
        if let Some(estimate) = self.loading.estimates.get_mut(kind as usize) {
            *estimate = ms.clamp(ESTIMATE_MIN_MS, TASK_LIMIT_MS);
        }
    }
    fn loading_estimate(&mut self, kind: u32) -> f64 {
        self.loading.estimates.get(kind as usize).copied().unwrap_or(0.0)
    }
    // Old task ids stay dead, and the motion preference stays set.
    fn loading_reset(&mut self) -> () {
        self.loading.idle();
        self.loading.estimates = DEFAULT_ESTIMATES;
    }
    fn loading_set_reduced_motion(&mut self, reduced: bool) -> () {
        self.loading.reduced_motion = reduced;
    }
}

#[cfg(test)]
mod tests;
