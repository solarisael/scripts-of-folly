use alloc::vec::Vec;

// Handles normally arrive in increasing order. Keep live entries compact,
// but never expose a movable array index as an identity to the browser.
pub(crate) struct Table<T>(Vec<(u32, T)>);

impl<T> Default for Table<T> {
    fn default() -> Self {
        Self::new()
    }
}

impl<T> Table<T> {
    pub const fn new() -> Self {
        Self(Vec::new())
    }

    fn index(&self, key: &u32) -> Result<usize, usize> {
        self.0.binary_search_by_key(key, |entry| entry.0)
    }

    pub fn get(&self, key: &u32) -> Option<&T> {
        self.0.get(self.index(key).ok()?).map(|entry| &entry.1)
    }

    pub fn get_mut(&mut self, key: &u32) -> Option<&mut T> {
        let index = self.index(key).ok()?;
        self.0.get_mut(index).map(|entry| &mut entry.1)
    }

    pub fn insert(&mut self, key: u32, value: T) -> Option<T> {
        if self.0.last().is_none_or(|entry| entry.0 < key) {
            self.0.push((key, value));
            return None;
        }

        match self.index(&key) {
            Ok(index) => Some(core::mem::replace(&mut self.0.get_mut(index)?.1, value)),
            Err(index) => {
                self.0.insert(index, (key, value));
                None
            }
        }
    }

    pub fn remove(&mut self, key: &u32) -> Option<T> {
        let index = self.index(key).ok()?;
        Some(self.0.remove(index).1)
    }

    pub fn clear(&mut self) {
        self.0.clear();
    }
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
    pub fn contains_key(&self, key: &u32) -> bool {
        self.index(key).is_ok()
    }
    pub fn values_mut(&mut self) -> impl Iterator<Item = &mut T> {
        self.0.iter_mut().map(|entry| &mut entry.1)
    }

    #[cfg(test)]
    pub fn values(&self) -> impl Iterator<Item = &T> {
        self.0.iter().map(|entry| &entry.1)
    }

    #[cfg(test)]
    pub fn keys(&self) -> impl Iterator<Item = &u32> {
        self.0.iter().map(|entry| &entry.0)
    }
}

#[test]
fn removal_and_wrapped_insertion_preserve_identity() {
    let mut table = Table::new();
    table.insert(u32::MAX, 5);
    table.insert(0, 6);
    table.insert(7, 7);
    assert_eq!(table.insert(7, 8), Some(7));
    assert_eq!(table.remove(&7), Some(8));
    assert_eq!(table.get(&7), None);
    assert_eq!(table.get(&0), Some(&6));
    assert_eq!(table.get(&u32::MAX), Some(&5));
}
