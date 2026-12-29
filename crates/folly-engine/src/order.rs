use core::cmp::Ordering;

// Sort and BVH median selection share the same partition. A budget of
// twice the tree height bounds recursion even on adversarial input.
pub(crate) fn sort_by<T: Copy>(items: &mut [T], cmp: impl Fn(&T, &T) -> Ordering) {
    order(items, None, depth(items.len()), &cmp);
}

pub(crate) fn select_by<T: Copy>(items: &mut [T], mid: usize, cmp: impl Fn(&T, &T) -> Ordering) {
    order(items, Some(mid), depth(items.len()), &cmp);
}

fn depth(len: usize) -> u32 {
    2 * (usize::BITS - len.leading_zeros())
}

fn order<T: Copy>(
    items: &mut [T],
    target: Option<usize>,
    remaining: u32,
    cmp: &impl Fn(&T, &T) -> Ordering,
) {
    if items.len() <= 12 {
        for end in 1..items.len() {
            let mut i = end;
            while i > 0 && cmp(&items[i], &items[i - 1]).is_lt() {
                items.swap(i, i - 1);
                i -= 1;
            }
        }
        return;
    }
    if remaining == 0 {
        return heap_sort(items, cmp);
    }

    let split = partition(items, cmp);
    let (left, right) = items.split_at_mut(split);
    if target.is_none_or(|k| k < split) {
        order(left, target, remaining - 1, cmp);
    }
    if target.is_none_or(|k| k >= split) {
        order(right, target.map(|k| k - split), remaining - 1, cmp);
    }
}

fn partition<T: Copy>(items: &mut [T], cmp: &impl Fn(&T, &T) -> Ordering) -> usize {
    let mut lo = 0;
    let mut hi = items.len() - 1;
    let mid = items.len() / 2;
    for (a, b) in [(lo, mid), (mid, hi), (lo, mid)] {
        if cmp(&items[a], &items[b]).is_gt() {
            items.swap(a, b);
        }
    }
    let pivot = items[mid];

    loop {
        while cmp(&items[lo], &pivot).is_lt() {
            lo += 1;
        }
        while cmp(&items[hi], &pivot).is_gt() {
            hi -= 1;
        }
        if lo >= hi {
            return lo;
        }

        items.swap(lo, hi);
        lo += 1;
        hi -= 1;
    }
}

fn heap_sort<T>(items: &mut [T], cmp: &impl Fn(&T, &T) -> Ordering) {
    let mut root = items.len() / 2;
    let mut end = items.len();
    while end > 1 {
        if root > 0 {
            root -= 1;
        } else {
            end -= 1;
            items.swap(0, end);
        }

        let mut i = root;
        while i < end / 2 {
            let mut child = 2 * i + 1;
            if child + 1 < end && cmp(&items[child], &items[child + 1]).is_lt() {
                child += 1;
            }
            if !cmp(&items[i], &items[child]).is_lt() {
                break;
            }
            items.swap(i, child);
            i = child;
        }
    }
}

#[test]
fn selection_and_fallback_agree_with_sorted_order() {
    for len in 0..96 {
        let input: Vec<_> = (0..len).map(|i| (i * 313 + len) % 17).collect();
        let mut expected = input.clone();
        expected.sort();
        let mut data = input.clone();
        sort_by(&mut data, Ord::cmp);
        assert_eq!(data, expected);
        data.reverse();
        heap_sort(&mut data, &Ord::cmp);
        assert_eq!(data, expected);
        for (k, &value) in expected.iter().enumerate() {
            data.clone_from(&input);
            select_by(&mut data, k, Ord::cmp);
            assert_eq!(data[k], value);
            assert!(data[..k].iter().all(|&x| x <= value));
            assert!(data[k..].iter().all(|&x| x >= value));
        }
    }
}
