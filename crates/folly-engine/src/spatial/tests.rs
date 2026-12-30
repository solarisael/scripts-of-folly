use crate::DocumentEngine;
use std::hint::black_box;
use std::time::Instant;

fn atlas() -> (DocumentEngine, u32) {
    let mut e = DocumentEngine::new();
    let h = e.spatial_create();
    assert_ne!(h, 0);
    e.spatial_viewport(h, 1024.0, 768.0, 2.0);
    (e, h)
}

// Check the exported addresses without turning a WASM offset into a native pointer.
fn buffers(e: &mut DocumentEngine, h: u32) -> (&[f32], &[f32]) {
    let np = e.spatial_nodes_ptr(h);
    let ep = e.spatial_edges_ptr(h);
    let mp = e.spatial_matrix_ptr(h);
    let op = e.spatial_origin_ptr(h);
    let sp = e.spatial_slice_ptr(h);
    let nl = e.spatial_nodes_len(h);
    let el = e.spatial_edges_len(h);
    let world = e.spatial.get(h).unwrap();
    assert_eq!(mp, world.camera.matrix().as_ptr() as usize);
    assert_eq!(op, world.camera.origin().as_ptr() as usize);
    assert_eq!(sp, world.camera.slice_params().as_ptr() as usize);
    let (nodes, node_padding) = world.packed_nodes.split_at(nl as usize);
    let (edges, edge_padding) = world.packed_edges.split_at(el as usize);
    let row = super::SPATIAL_LAYOUT_ROW_FLOATS as usize;
    for (len, tail) in [(nodes.len(), node_padding), (edges.len(), edge_padding)] {
        let padding = if len > row {
            len.next_multiple_of(row) - len
        } else {
            0
        };
        assert_eq!(tail.len(), padding);
        assert!(tail.iter().all(|&value| value == 0.0));
    }
    assert_eq!(nl as usize, nodes.len());
    assert_eq!(el as usize, edges.len());
    assert_eq!(np, if nl == 0 { 0 } else { nodes.as_ptr() as usize });
    assert_eq!(ep, if el == 0 { 0 } else { edges.as_ptr() as usize });
    (nodes, edges)
}

fn exact<const N: usize>(row: &[f32], expected: [f32; N]) {
    let actual: &[f32; N] = row.try_into().unwrap();
    assert_eq!(actual.map(f32::to_le_bytes), expected.map(f32::to_le_bytes));
}

#[test]
fn interrupt_a_bounded_pan_without_republishing_geometry() {
    let (mut e, h) = atlas();
    let data = e.spatial_pack(h);
    assert!(e.spatial_pan(h, -200.0, 0.0));
    assert!(e.spatial_constrain(h, -50.0, -50.0, -50.0, 50.0, 50.0, 50.0, 0.0));
    assert!(e.spatial_step(h, 100.0));
    assert!(e.spatial_halt(h));
    let x = e.spatial.get(h).unwrap().camera.origin()[0];
    assert!((31.0..32.0).contains(&x));
    assert!(!e.spatial_step(h, 1000.0));
    assert_eq!(e.spatial_generation(h), data);
}

#[test]
fn zoom_at_world_limit_keeps_center_disc_and_crossing_edge() {
    let (mut e, h) = atlas();
    e.spatial_viewport(h, 800.0, 400.0, 1.0);
    for z in [900_000_000.0, super::LIMIT, -super::LIMIT] {
        assert!(e.spatial_fly_to(h, 0.0, 0.0, z, 20.0, 0.0, 0.0, true));
        for (id, x) in [(1, 0.0), (2, -40.0), (3, 40.0)] {
            assert!(e.spatial_node(h, id, x, 0.0, z, 1.0, u32::MAX, 0, 1.0, 0));
        }
        e.spatial_edge(h, 1, 2, 3, 2.0, 1, 0);
        assert_eq!(e.spatial_hit(h, 420.0, 200.0, 0.0), 1);
        assert_eq!(e.spatial_hit(h, 421.0, 200.0, 0.0), 0);
        e.spatial_pack(h);
        let camera = &e.spatial.get(h).unwrap().camera;
        assert_eq!(*camera.origin(), [0.0, 0.0, z]);
        assert_eq!(camera.matrix()[15], 20.0);
        let (nodes, edges) = buffers(&mut e, h);
        assert_eq!(nodes.len(), 36);
        exact(&nodes[..4], [0.0, 0.0, z, 1.0]);
        exact(edges, [-40.0, 0.0, z, 2.0, 40.0, 0.0, z, 1.0]);
    }
}

#[test]
fn coincident_nodes_draw_and_pick_by_id_across_branches() {
    let (mut e, h) = atlas();
    for id in (1..=32).rev() {
        e.spatial_node(h, id, 0.0, 0.0, 0.0, 1.0, u32::MAX, id, 1.0, 0);
    }
    e.spatial_pack(h);
    let (nodes, _) = buffers(&mut e, h);
    assert!(nodes.chunks_exact(12).map(|row| row[8] as u32).eq(1..=32));
    assert_eq!(e.spatial_hit(h, 512.0, 384.0, 0.0), 32);
    assert_eq!(e.spatial_ray(h, 0.0, 0.0, 10.0, 0.0, 0.0, -1.0), 32);
}

#[test]
fn texels_preserve_world_geometry_straight_rgba_ids_and_edge_direction() {
    let (mut e, h) = atlas();
    let id = 0xf123_4567;
    e.spatial_node(h, id, 100.0, 20.0, -10.0, 4.0, 0xff00_8040, 7, 1.5, 0);
    e.spatial_node(h, 1, 0.0, 0.0, 0.0, 3.0, 0x2040_80ff, 13, 2.5, 0);
    e.spatial_edge(h, 1, 1, id, 1.25, 9, 2);
    e.spatial_highlight(h, 1, id);
    e.spatial_slice(h, -5.0, 5.0, 10.0);

    let generation = e.spatial_pack(h);
    assert_eq!(e.spatial_generation(h), generation);
    let camera = &e.spatial.get(h).unwrap().camera;
    let [x, y, _, _] = camera.project([100.0, 20.0, -10.0], 4.0).unwrap();
    assert_eq!(camera.alpha(-10.0), 0.5);
    assert_eq!(*camera.slice_params(), [-5.0, 5.0, 10.0]);

    let (nodes, edges) = buffers(&mut e, h);
    let (first, second) = nodes.split_at(12);
    let b = 128.0 / 255.0;
    let g = 64.0 / 255.0;
    let r = 32.0 / 255.0;
    exact(
        first,
        [0.0, 0.0, 0.0, 3.0, r, g, b, 1.0, 13.0, 2.5, 1.0, 0.0],
    );
    exact(
        second,
        [
            100.0, 20.0, -10.0, 4.0, 1.0, 0.0, b, g, 7.0, 1.5, 17767.0, 61731.0,
        ],
    );
    exact(edges, [0.0, 0.0, 0.0, 1.25, 100.0, 20.0, -10.0, 9.0]);

    assert_eq!(e.spatial_hover_slot(h), 1);
    assert_eq!(e.spatial_selected_slot(h), 2);
    e.spatial_highlight(h, 0, 0);
    assert_eq!(e.spatial_hover_slot(h), 0);
    assert_eq!(e.spatial_selected_slot(h), 0);
    assert_eq!(e.spatial_pack(h), generation);

    e.spatial_slice(h, -5.0, 5.0, 0.0);
    assert_eq!(e.spatial_pack(h), generation);
    assert_eq!(e.spatial_nodes_len(h), 24);
    assert_eq!(e.spatial_edges_len(h), 8);
    assert_eq!(e.spatial_hit(h, x, y, 0.0), 0);
    assert_eq!(e.spatial_ray(h, 100.0, 20.0, 10.0, 0.0, 0.0, -1.0), 0);

    for (lo, hi) in [(0.0, 0.0), (5.0, -5.0), (-5.0, f32::INFINITY)] {
        e.spatial_slice(h, lo, hi, 0.0);
        assert_eq!(e.spatial_hit(h, x, y, 0.0), id);
        assert_eq!(e.spatial_ray(h, 100.0, 20.0, 10.0, 0.0, 0.0, -1.0), id);
        assert_eq!(e.spatial_generation(h), generation);
    }
}

#[test]
fn camera_motion_and_highlights_never_dirty_the_world_buffers() {
    let (mut e, h) = atlas();
    e.spatial_node(h, 1, 50.0, 40.0, 0.0, 2.0, u32::MAX, 0, 1.0, 0);
    e.spatial_node(h, 2, 1.0, 2.0, 3.0, 4.0, u32::MAX, 0, 1.0, 0);
    e.spatial_edge(h, 1, 1, 2, 1.0, 0, 0);
    assert_eq!(e.spatial_generation(h), 0);
    let generation = e.spatial_pack(h);
    assert_ne!(generation, 0);
    let np = e.spatial_nodes_ptr(h);
    let ep = e.spatial_edges_ptr(h);
    let clean = |e: &mut DocumentEngine| {
        assert_eq!(e.spatial_generation(h), generation);
        assert_eq!(e.spatial_pack(h), generation);
        assert_eq!(e.spatial_nodes_ptr(h), np);
        assert_eq!(e.spatial_edges_ptr(h), ep);
    };

    assert!(e.spatial_zoom_at(h, 562.0, 344.0, 2.0, true));
    assert_eq!(e.spatial_hit(h, 562.0, 344.0, 0.0), 1);
    assert!(!e.spatial_is_awake(h));
    clean(&mut e);

    assert!(e.spatial_pan(h, 40.0, -20.0));
    assert!(e.spatial_orbit(h, 0.5, -0.2));
    assert!(e.spatial_zoom(h, 1.5));
    assert!(e.spatial_viewport(h, 640.0, 480.0, 1.5));
    assert!(e.spatial_highlight(h, 2, 1));
    assert!(e.spatial_slice(h, 20.0, 50.0, 2.0));
    clean(&mut e);

    assert!(e.spatial_step(h, 16.0));
    clean(&mut e);
    assert!(e.spatial_snap(h));
    assert!(!e.spatial_is_awake(h));
    clean(&mut e);

    assert!(e.spatial_fly_to(h, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, false));
    for _ in 0..240 {
        e.spatial_step(h, 16.0);
        clean(&mut e);
    }
    assert!(!e.spatial_is_awake(h));
    let (nodes, edges) = buffers(&mut e, h);
    exact(&nodes[..4], [50.0, 40.0, 0.0, 2.0]);
    exact(edges, [50.0, 40.0, 0.0, 1.0, 1.0, 2.0, 3.0, 0.0]);
}

#[test]
fn edits_invalidate_picks_before_the_next_pack() {
    let (mut e, h) = atlas();
    for id in [3, 1, 2] {
        e.spatial_node(h, id, 0.0, 0.0, 0.0, 3.0, u32::MAX, 0, 1.0, 0);
    }
    let check = |e: &mut DocumentEngine, expected| {
        assert_eq!(e.spatial_hit(h, 512.0, 384.0, 0.0), expected);
        assert_eq!(e.spatial_ray(h, 0.0, 0.0, 100.0, 0.0, 0.0, -1.0), expected);
    };
    e.spatial_pack(h);
    check(&mut e, 3);
    e.spatial_remove_node(h, 3);
    check(&mut e, 2);
    e.spatial_node(h, 2, 32.0, 0.0, 0.0, 3.0, u32::MAX, 0, 1.0, 0);
    check(&mut e, 1);
    e.spatial_node(h, 1, 0.0, 0.0, 0.0, 3.0, u32::MAX, 0, 1.0, 1);
    check(&mut e, 0);
    e.spatial_pack(h);
    assert_eq!(e.spatial_nodes_len(h), 12);
    assert_eq!(e.spatial_hit(h, 544.0, 384.0, 0.0), 2);
}

#[test]
fn packing_filters_hidden_edges_and_endpoints_not_offscreen_geometry() {
    let (mut e, h) = atlas();
    for (id, x) in [(1, -900.0), (2, 900.0), (3, 1200.0)] {
        e.spatial_node(h, id, x, 0.0, 0.0, 2.0, u32::MAX, 0, 1.0, 0);
    }
    e.spatial_edge(h, 1, 1, 2, 1.0, 11, 0);
    e.spatial_edge(h, 2, 2, 3, 1.0, 12, 0);
    let generation = e.spatial_pack(h);
    let (nodes, edges) = buffers(&mut e, h);
    assert_eq!(nodes.len(), 36);
    assert_eq!(edges.len(), 16);
    assert_eq!((edges[7], edges[15]), (11.0, 12.0));

    assert!(e.spatial_edge(h, 1, 1, 2, 1.0, 11, 1));
    assert_eq!(e.spatial_generation(h), 0);
    let hidden = e.spatial_pack(h);
    assert_ne!(hidden, generation);
    let (_, edges) = buffers(&mut e, h);
    exact(edges, [900.0, 0.0, 0.0, 1.0, 1200.0, 0.0, 0.0, 12.0]);

    assert!(e.spatial_edge(h, 1, 1, 2, 1.0, 11, 0));
    assert!(e.spatial_node(h, 2, 900.0, 0.0, 0.0, 2.0, 0xffff_ff00, 0, 1.0, 0));
    assert_ne!(e.spatial_pack(h), hidden);
    assert_eq!(e.spatial_nodes_len(h), 24);
    assert_eq!(e.spatial_edges_len(h), 0);
}

fn settle(e: &mut DocumentEngine, h: u32) {
    for _ in 0..240 {
        if !e.spatial_is_awake(h) {
            break;
        }
        e.spatial_step(h, 16.0);
    }
    assert!(!e.spatial_is_awake(h));
    let generation = e.spatial_pack(h);
    assert!(!e.spatial_step(h, 16.0));
    assert_eq!(e.spatial_pack(h), generation);
}

#[test]
fn camera_and_target_settle_on_the_same_packed_and_pickable_picture() {
    let (mut e, h) = atlas();
    e.spatial_node(h, 1, 0.0, 0.0, 0.0, 3.0, u32::MAX, 0, 1.0, 0);
    e.spatial_pan(h, 66.0, -25.0);
    settle(&mut e, h);
    assert_eq!(e.spatial_hit(h, 578.0, 359.0, 0.0), 1);
    for (zoom, band) in [(0.5, 0), (1.0, 1), (3.0, 2)] {
        e.spatial_fly_to(h, 0.0, 0.0, 0.0, zoom, 0.0, 0.0, true);
        assert_eq!(e.spatial_lod(h), band);
    }
    e.spatial_zoom(h, 1.0 / 3.0);
    settle(&mut e, h);
    assert_eq!(e.spatial_lod(h), 1);
    e.spatial_target(h, 1, 0.0, 0.0, 80.0);
    e.spatial_orbit(h, 1.2, 0.3);
    assert!(e.spatial_is_awake(h));
    settle(&mut e, h);
    let matrix = *e.spatial.get(h).unwrap().camera.matrix();
    let clip = |row: usize| matrix[8 + row] * 80.0 + matrix[12 + row];
    let x = 512.0 * (1.0 + clip(0) / clip(3));
    let y = 384.0 * (1.0 - clip(1) / clip(3));
    let (nodes, _) = buffers(&mut e, h);
    exact(&nodes[..4], [0.0, 0.0, 80.0, 3.0]);
    assert!(x < 470.0 && (0.0..=1.0).contains(&(clip(2) / clip(3))));
    assert_eq!(e.spatial_hit(h, x, y, 0.0), 1);
    assert_eq!(e.spatial_hit(h, 512.0, 384.0, 0.0), 0);
    e.spatial_fly_to(h, 0.0, 0.0, 80.0, 1.5, 0.7, -0.4, false);
    assert!(e.spatial_is_awake(h));
    e.spatial_step(h, 16.0);
    assert!(e.spatial_is_awake(h));
    settle(&mut e, h);
    assert_eq!(e.spatial_hit(h, 512.0, 384.0, 0.0), 1);
}

// Nonzero, fixed xorshift32 seeds make query streams replayable in both profiles.
struct Random(u32);

impl Random {
    fn below(&mut self, limit: u32) -> u32 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 17;
        self.0 ^= self.0 << 5;
        self.0 % limit
    }

    fn signed(&mut self, extent: u32) -> f32 {
        self.below(2 * extent + 1) as f32 - extent as f32
    }
}

#[derive(Clone, Copy)]
struct Ball {
    id: u32,
    p: [f32; 3],
    radius: f32,
    visible: bool,
}

fn insert(e: &mut DocumentEngine, h: u32, id: u32, rng: &mut Random) -> Ball {
    let p = [rng.signed(180), rng.signed(140), rng.signed(75)];
    let radius = 2.0 + rng.below(11) as f32;
    let hide = rng.below(13);
    let color = if hide == 1 { 0xffff_ff00 } else { u32::MAX };
    let [x, y, z] = p;
    e.spatial_node(h, id, x, y, z, radius, color, id, 1.0, u32::from(hide == 0));
    Ball {
        id,
        p,
        radius,
        visible: hide > 1,
    }
}

// Nearest disc wins independently of packed order, with larger IDs winning ties.
fn screen_hit(discs: &[(u32, [f32; 4])], x: f32, y: f32, pad: f32) -> u32 {
    discs
        .iter()
        .filter(|&&(_, [cx, cy, radius, _])| {
            let dx = f64::from(x) - f64::from(cx);
            let dy = f64::from(y) - f64::from(cy);
            dx * dx + dy * dy <= f64::from(radius + pad).powi(2)
        })
        .min_by(|a, b| a.1[3].total_cmp(&b.1[3]).then(b.0.cmp(&a.0)))
        .map_or(0, |row| row.0)
}

// Linear, double-precision closest-point oracle. Rays start above the cloud.
fn ray_hit(balls: &[Ball], direction: [f32; 3]) -> u32 {
    let [x, y, z] = direction.map(f64::from);
    let norm = (x * x + y * y + z * z).sqrt();
    let (x, y, z) = (x / norm, y / norm, z / norm);
    let mut nearest = f64::INFINITY;
    let mut id = 0;
    for ball in balls {
        let [a, b, c] = ball.p.map(f64::from);
        let c = c - 500.0;
        let t = a * x + b * y + c * z;
        let d2 = (a - t * x).powi(2) + (b - t * y).powi(2) + (c - t * z).powi(2);
        let r2 = f64::from(ball.radius).powi(2);
        if d2 <= r2 && t >= 0.0 {
            let entry = t - (r2 - d2).sqrt();
            if entry <= nearest {
                nearest = entry;
                id = ball.id;
            }
        }
    }
    id
}

#[test]
fn randomized_edits_match_linear_picks_and_world_records() {
    let (mut e, h) = atlas();
    let mut rng = Random(0x53ce_1a29);
    let mut balls: Vec<_> = (1..=192)
        .map(|id| insert(&mut e, h, id, &mut rng))
        .collect();
    for id in (1..192).step_by(2) {
        e.spatial_edge(h, id, id, id + 1, 2.0, id, 0);
    }
    for frame in 0..48 {
        for ball in balls.iter_mut().skip(frame % 8).step_by(8) {
            *ball = insert(&mut e, h, ball.id, &mut rng);
        }
        let yaw = rng.signed(70) * 0.01;
        let pitch = rng.signed(45) * 0.01;
        e.spatial_fly_to(h, 0.0, 0.0, 0.0, 1.0, yaw, pitch, true);
        let lo = rng.signed(25) - 40.0;
        let hi = lo + 80.0;
        e.spatial_slice(h, lo, hi, 0.0);
        let visible = |b: &Ball| b.visible && (lo..=hi).contains(&b.p[2]);
        let live: Vec<_> = balls.iter().copied().filter(visible).collect();
        let camera = &e.spatial.get(h).unwrap().camera;
        let draw: Vec<_> = live
            .iter()
            .map(|b| (b.id, camera.project(b.p, b.radius).unwrap()))
            .collect();

        // Query before packing too: a new view or edit may invalidate a previous index.
        for i in 0..32 {
            let [x, y, _, _] = draw[rng.below(draw.len() as u32) as usize].1;
            let (x, y) = (x + rng.signed(12) * 0.97, y + rng.signed(12) * 0.91);
            let pad = rng.below(5) as f32;
            let expected = screen_hit(&draw, x, y, pad);
            assert_eq!(e.spatial_hit(h, x, y, pad), expected, "frame={frame} i={i}");
            let [a, b, c] = live[rng.below(live.len() as u32) as usize].p;
            let d = [a + rng.signed(9), b + rng.signed(9), c - 500.0];
            let hit = e.spatial_ray(h, 0.0, 0.0, 500.0, d[0], d[1], d[2]);
            assert_eq!(hit, ray_hit(&live, d), "frame={frame} i={i}");
        }
        let generation = e.spatial_pack(h);
        let (nodes, edges) = buffers(&mut e, h);
        let mut rows = nodes.chunks_exact(12);
        for ball in balls.iter().filter(|b| b.visible) {
            let [x, y, z] = ball.p;
            let r = ball.radius;
            let id = ball.id as f32;
            exact(
                rows.next().unwrap(),
                [x, y, z, r, 1.0, 1.0, 1.0, 1.0, id, 1.0, id, 0.0],
            );
        }
        assert!(rows.next().is_none() && rows.remainder().is_empty());

        let mut rows = edges.chunks_exact(8);
        for pair in balls
            .chunks_exact(2)
            .filter(|p| p[0].visible && p[1].visible)
        {
            let [x, y, z] = pair[0].p;
            let [a, b, c] = pair[1].p;
            exact(
                rows.next().unwrap(),
                [x, y, z, 2.0, a, b, c, pair[0].id as f32],
            );
        }
        assert!(rows.next().is_none() && rows.remainder().is_empty());
        assert_eq!(e.spatial_pack(h), generation);
    }
}

fn report(label: &str, samples: &mut [f64]) -> f64 {
    samples.sort_unstable_by(f64::total_cmp);
    let n = samples.len();
    let average = samples.iter().sum::<f64>() / n as f64;
    let p50 = samples[n / 2];
    let p95 = samples[n * 95 / 100];
    let p99 = samples[n * 99 / 100];
    eprintln!("{label} n={n} ms: mean={average:.6} p50={p50:.6} p95={p95:.6} p99={p99:.6}");
    p95
}

fn time_ms<T>(operation: impl FnOnce() -> T) -> (T, f64) {
    let start = Instant::now();
    let result = black_box(operation());
    (result, start.elapsed().as_secs_f64() * 1000.0)
}

#[test]
fn atlas_10k_inside_cloud() {
    let (mut e, h) = atlas();
    let mut rng = Random(0xb10c_5eed);
    for id in 1..=10_000 {
        let (x, y, z) = (rng.signed(250), rng.signed(250), rng.signed(250));
        e.spatial_node(h, id, x, y, z, 1.0, u32::MAX, id, 1.0, 0);
    }
    // The eye is only 38.4 units from the center, well inside this cloud.
    e.spatial_fly_to(h, 0.0, 0.0, 0.0, 20.0, 0.5, -0.3, true);
    let n = if cfg!(debug_assertions) { 128 } else { 2048 };
    for (label, slice) in [("inside cloud", 0.0), ("sliced cloud", 60.0)] {
        e.spatial_slice(h, -slice, slice, 10.0);
        e.spatial_pack(h);
        assert_eq!(e.spatial_nodes_len(h), 120_000);
        let world = e.spatial.get(h).unwrap();
        let camera = &world.camera;
        let draw: Vec<_> = world
            .nodes
            .iter()
            .filter(|n| camera.alpha(n.position[2]) > 0.0)
            .filter_map(|n| Some((n.id, camera.project(n.position, n.radius)?)))
            .collect();
        assert!(!draw.is_empty());
        let mut samples = Vec::with_capacity(n);
        for i in 0..n {
            let (x, y) = if i % 2 == 0 {
                let [x, y, _, _] = draw[rng.below(draw.len() as u32) as usize].1;
                (x, y)
            } else {
                (rng.below(1024) as f32, rng.below(768) as f32)
            };
            let pad = rng.below(5) as f32;
            let expected = screen_hit(&draw, x, y, pad);
            let (id, ms) = time_ms(|| e.spatial_hit(h, x, y, pad));
            assert_eq!(id, expected);
            samples.push(ms);
        }
        let p95 = report(label, &mut samples);
        if !cfg!(debug_assertions) {
            assert!(p95 < 0.5, "{label} p95={p95} ms");
        }
    }
}

// cargo test --locked --release -p folly-engine spatial::tests::atlas_10k -- --nocapture --test-threads=1
#[test]
fn atlas_10k() {
    let (mut e, h) = atlas();
    let mut rng = Random(0xf00d_1234);
    for id in 1..=10_000 {
        let (x, y, z) = (rng.signed(390), rng.signed(280), rng.signed(100));
        let radius = 1.0 + rng.below(3) as f32;
        e.spatial_node(h, id, x, y, z, radius, u32::MAX, 0, 1.0, 0);
    }
    for id in 1..=5_000 {
        e.spatial_edge(h, id, 2 * id - 1, 2 * id, 1.0, 0, 0);
    }
    let (mut generation, cold_pack) = time_ms(|| e.spatial_pack(h));
    assert!(!e.spatial.get(h).unwrap().index_dirty);
    let (nodes, edges) = buffers(&mut e, h);
    assert_eq!(nodes.len(), 10_000 * 12);
    assert_eq!(edges.len(), 5_000 * 8);
    let bytes = std::mem::size_of_val(nodes) + std::mem::size_of_val(edges);
    eprintln!(
        "10000 nodes + 5000 edges, packed payload={bytes} bytes, first pack={cold_pack:.6} ms"
    );

    // Alternate disc centers and uniform viewport samples, not one repeated cache hit.
    let n = if cfg!(debug_assertions) { 256 } else { 4096 };
    let world = e.spatial.get(h).unwrap();
    let queries: Vec<_> = (0..n)
        .map(|i| {
            if i % 2 == 0 {
                let node = &world.nodes[rng.below(10_000) as usize];
                let [x, y, _, _] = world.camera.project(node.position, node.radius).unwrap();
                (x, y)
            } else {
                (rng.below(1024) as f32, rng.below(768) as f32)
            }
        })
        .collect();
    let mut screen = Vec::with_capacity(n);
    let mut ray = Vec::with_capacity(n);
    let mut misses = (0, 0);
    for (i, (x, y)) in queries.into_iter().enumerate() {
        let (a, screen_ms) = time_ms(|| e.spatial_hit(h, x, y, 0.0));
        let (b, ray_ms) =
            time_ms(|| e.spatial_ray(h, 0.0, 0.0, 768.0, x - 512.0, 384.0 - y, -768.0));
        if i % 2 == 0 {
            assert_ne!(a, 0);
            assert_ne!(b, 0);
        }
        misses.0 += usize::from(a == 0);
        misses.1 += usize::from(b == 0);
        screen.push(screen_ms);
        ray.push(ray_ms);
    }
    assert!(misses.0 > 0 && misses.1 > 0);
    eprintln!(
        "first screen={:.6} ms, first ray={:.6} ms, misses={misses:?}",
        screen[0], ray[0]
    );
    let screen_p95 = report("screen", &mut screen);
    let ray_p95 = report("ray", &mut ray);

    // Measure the camera fast path separately from real dirty packing.
    let frames = if cfg!(debug_assertions) { 3 } else { 100 };
    let mut clean = Vec::with_capacity(frames);
    let mut packs = Vec::with_capacity(frames);
    for i in 0..frames {
        let x = if i % 2 == 0 { 2.0 } else { -2.0 };
        assert!(e.spatial_fly_to(h, x, 0.0, 0.0, 1.0, 0.0, 0.0, true));
        let (current, ms) = time_ms(|| e.spatial_generation(h));
        assert_eq!(current, generation);
        clean.push(ms);

        assert!(e.spatial_node(h, 1, x, 0.0, 0.0, 4.0, u32::MAX, 0, 1.0, 0));
        assert_eq!(e.spatial_generation(h), 0);
        let (next, ms) = time_ms(|| e.spatial_pack(h));
        assert_ne!(next, generation);
        generation = next;
        assert_eq!(e.spatial_nodes_len(h), 120_000);
        assert_eq!(e.spatial_edges_len(h), 40_000);
        packs.push(ms);
    }
    report("camera generation", &mut clean);
    report("dirty pack", &mut packs);
    if !cfg!(debug_assertions) {
        assert!(screen_p95 < 0.5, "screen p95={screen_p95} ms");
        assert!(ray_p95 < 0.5, "ray p95={ray_p95} ms");
    }
}
