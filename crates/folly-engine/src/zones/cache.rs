use super::*;

impl State {
    pub(super) fn ring(&self, id: u32) -> u32 {
        if id == 0 {
            return ZONE_RING_COLD;
        }
        if self.active == id {
            return ZONE_RING_ACTIVE;
        }

        if let Some(entry) = self.cache.iter().find(|entry| entry.id == id) {
            return entry.ring;
        }

        if self.navigation.is_some_and(|job| job.id == id)
            || self.flights.iter().any(|job| job.id == id)
        {
            return ZONE_RING_PREFETCHING;
        }

        ZONE_RING_COLD
    }

    pub(super) fn retain(&mut self, id: u32, ring: u32, bytes: f64, limit: u32) {
        // An unusable estimate must not poison the budget or strand a job.
        if limit == 0 || bytes < 0.0 || !bytes.is_finite() {
            self.releases.push_back(Action::evict(id));
            return;
        }

        let pinned = self.navigation.map_or(0, |job| job.id);
        self.cache.push(Entry { id, ring, bytes });

        if self.cache.iter().filter(|e| e.ring == ring).count() > limit as usize
            && let Some(i) = self.cache.iter().position(|e| e.ring == ring && e.id != pinned)
        {
            self.releases.push_back(Action::evict(self.cache.remove(i).id));
        }

        if self.max_bytes != 0.0 {
            self.trim_bytes(pinned);
        }
    }

    fn trim_bytes(&mut self, pinned: u32) {
        // Reserve the pending restore first, then keep the newest suffix
        // that fits. No running total to drift across park/restore cycles.
        let mut used = self.cache.iter().find(|e| e.id == pinned).map_or(0.0, |e| e.bytes);

        let Some(cutoff) = self.cache.iter().rposition(|entry| {
            if entry.id != pinned {
                used += entry.bytes;
            }

            used > self.max_bytes
        }) else {
            return;
        };

        let mut i = 0;

        self.cache.retain(|entry| {
            let evict = i <= cutoff && entry.id != pinned;
            i += 1;

            if evict {
                self.releases.push_back(Action::evict(entry.id));
            }

            !evict
        });
    }

    pub(super) fn hint(&mut self, id: u32, priority: u32) {
        if self.active == 0 || self.restricted || self.max_warm == 0 || self.max_inflight == 0
            || id == 0 || self.ring(id) != ZONE_RING_COLD
        {
            return;
        }

        if let Some(hint) = self.hints.iter_mut().find(|hint| hint.id == id) {
            hint.priority = hint.priority.max(priority);
            return;
        }

        // Preserve FIFO among equals, including when displacing the
        // newest lowest-priority candidate in a very large atlas.
        if self.hints.len() == MAX_HINTS
            && let Some((i, lowest)) = self.hints.iter().enumerate().rev().min_by_key(|(_, h)| h.priority)
        {
            if priority <= lowest.priority {
                return;
            }

            self.hints.remove(i);
        }

        self.hints.push(Hint { id, priority });
    }

    pub(super) fn prefetch(&mut self, epoch: u32, hidden: bool) -> Option<Action> {
        if hidden || !self.painted || !self.idle || self.restricted
            || self.flights.len() >= self.max_inflight as usize
        {
            return None;
        }

        let (i, _) = self.hints.iter().enumerate().rev().max_by_key(|(_, h)| h.priority)?;
        let token = self.serial.checked_add(1)?;
        self.serial = token;

        let job = Request { id: self.hints.remove(i).id, token, epoch };
        self.flights.push(job);
        Some(job.action(ZONE_ACTION_FETCH))
    }
}
