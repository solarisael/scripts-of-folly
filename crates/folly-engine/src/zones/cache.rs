use super::*;

// Keep the most recent distinct visits and facts independently of GPU residency.
pub(super) fn remember(keys: &mut Vec<u32>, id: u32, value: bool, limit: usize) {
    if let Some(i) = keys.iter().position(|&key| key == id) {
        keys.remove(i);
    }
    if value {
        if keys.len() == limit {
            keys.remove(0);
        }
        keys.push(id);
    }
}

impl State {
    pub(super) fn ring(&self, id: u32) -> u32 {
        if id == 0 {
            return ZONE_RING_COLD;
        }
        if self.active == id {
            return ZONE_RING_ACTIVE;
        }

        if let Some(entry) = self.cache.iter().find(|entry| entry.id == id) {
            return if entry.occluded { ZONE_RING_OCCLUDED } else { entry.ring };
        }

        if self.navigation.as_ref().is_some_and(|nav| nav.job.id == id)
            || self.flights.iter().any(|job| job.id == id)
        {
            return ZONE_RING_PREFETCHING;
        }

        ZONE_RING_COLD
    }

    pub(super) fn retain(&mut self, id: u32, ring: u32, bytes: f64, limit: u32) {
        if limit != 0 && (0.0..u64::MAX as f64).contains(&bytes) {
            // Round charges up, never down into an undersized budget.
            let whole = bytes as u64;
            let charge = whole + u64::from((whole as f64) < bytes);
            if self.make_room(ring, charge, limit) {
                self.cache.push(Entry { id, ring, bytes: charge, occluded: false });
                return;
            }
        }

        self.releases.push(Action::evict(id));
    }

    fn make_room(&mut self, ring: u32, bytes: u64, limit: u32) -> bool {
        let pinned = self.navigation.as_ref().map_or(0, |nav| nav.job.id);
        let mut remaining = self.max_bytes;

        if remaining != UNLIMITED {
            if pinned != 0 {
                remaining -= self.cache.iter().find(|e| e.id == pinned).map_or(0, |e| e.bytes);
            }

            let Some(rest) = remaining.checked_sub(bytes) else { return false };
            remaining = rest;
        }

        // Check both limits before removing even one valid resident.
        if self.cache.iter().filter(|e| e.ring == ring).count() == limit as usize {
            let Some(i) = self.cache.iter().position(|e| e.ring == ring && e.id != pinned) else {
                return false;
            };

            self.releases.push(Action::evict(self.cache.remove(i).id));
        }

        if self.max_bytes != UNLIMITED {
            self.trim_bytes(pinned, remaining);
        }

        true
    }

    fn trim_bytes(&mut self, pinned: u32, mut remaining: u64) {
        // Reserve the newest suffix that fits, excluding the already charged pin.
        let Some(cutoff) = self.cache.iter().rposition(|entry| {
            if entry.id == pinned {
                return false;
            }
            let Some(rest) = remaining.checked_sub(entry.bytes) else { return true };
            remaining = rest;
            false
        }) else { return };

        let mut kept = 0;
        for i in 0..self.cache.len() {
            let entry = self.cache[i];

            if i <= cutoff && entry.id != pinned {
                self.releases.push(Action::evict(entry.id));
            } else {
                self.cache[kept] = entry;
                kept += 1;
            }
        }
        self.cache.truncate(kept);
    }

    pub(super) fn hint(&mut self, id: u32, priority: u32) -> bool {
        if self.active == 0 || self.restricted || self.max_warm == 0 || self.max_inflight == 0
            || id == 0 || self.ring(id) != ZONE_RING_COLD
        {
            return false;
        }

        if let Some(hint) = self.hints.iter_mut().find(|hint| hint.id == id) {
            hint.priority = hint.priority.max(priority);
            return true;
        }

        // Preserve FIFO among equals, including when displacing the
        // newest lowest-priority candidate in a very large atlas.
        if self.hints.len() == MAX_HINTS
            && let Some((i, lowest)) = self.hints.iter().enumerate().rev().min_by_key(|(_, h)| h.priority)
        {
            if priority <= lowest.priority {
                return false;
            }

            self.hints.remove(i);
        }

        self.hints.push(Hint { id, priority });
        true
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
