use crate::DocumentEngine;

fn put(e: &mut DocumentEngine, h: u32, id: u32, [x, y, z]: [f32; 3]) -> bool {
    e.spatial_node(h, id, x, y, z, 2.0, 0xffff_ffff, 0, 1.0, 0)
}

fn anchor(e: &mut DocumentEngine, h: u32, id: u32) -> [f32; 3] {
    let ptr = e.spatial_anchor(h, 7, id);
    let point = &e.spatial.get(h).unwrap().anchor;

    assert_eq!(ptr, point.as_ptr() as usize);
    *point
}

#[test]
fn deleting_and_inserting_neighbors_preserves_every_coordinate() {
    let mut e = DocumentEngine::new();
    let h = e.spatial_create();

    assert!(e.spatial_territory(h, 7, 8.0, -3.0, 12.0, 40.0, 0));
    let saved: Vec<_> = (1..=1024).map(|i| anchor(&mut e, h, i * 2)).collect();

    for (i, &position) in saved.iter().enumerate() {
        assert!(put(&mut e, h, 2 * (i as u32 + 1), position));
    }

    for id in (1..2048).step_by(2).rev() {
        assert!(put(&mut e, h, id, [1.0, 2.0, 3.0]));
    }

    for (i, &position) in saved.iter().enumerate() {
        let id = 2 * (i as u32 + 1);
        assert!(!put(&mut e, h, id, position));
        assert_eq!(anchor(&mut e, h, id), position);
    }

    for id in (1..2048).step_by(2) {
        assert!(e.spatial_remove_node(h, id));
    }

    assert!(e.spatial_remove_territory(h, 7));
    assert_eq!(e.spatial_anchor(h, 7, 2), 0);

    let nodes = &e.spatial.get(h).unwrap().nodes;
    assert_eq!(nodes.len(), saved.len());

    for node in nodes {
        assert_eq!(node.id % 2, 0);
        assert_eq!(node.position, saved[node.id as usize / 2 - 1]);
    }
}

#[test]
fn anchors_fill_three_dimensions_and_stay_inside_after_rounding() {
    let mut e = DocumentEngine::new();
    let h = e.spatial_create();

    for center in [0.0, 900_000_000.0] {
        assert!(e.spatial_territory(h, 7, center, center, center, 75.0, 0));
        assert_eq!(e.spatial_anchor(h, 7, 0), 0);

        let mut min = [center; 3];
        let mut max = [center; 3];

        for id in 1..=512 {
            let p = anchor(&mut e, h, id);
            let mut squared = 0.0;

            for i in 0..3 {
                min[i] = min[i].min(p[i]);
                max[i] = max[i].max(p[i]);

                let delta = p[i] as f64 - center as f64;
                squared += delta * delta;
            }

            assert!(squared <= 75.0 * 75.0);
        }

        assert!(min.iter().all(|&v| v < center));
        assert!(max.iter().all(|&v| v > center));
    }
}

#[test]
fn descending_10k_hydration_preserves_ids_endpoints_and_draw_order() {
    const N: u32 = 10_000;
    let mut e = DocumentEngine::new();
    let h = e.spatial_create();
    e.spatial_viewport(h, 800.0, 600.0, 1.0);
    let key = |i| u32::MAX - (N - i);
    let start = std::time::Instant::now();

    for i in (1..=N).rev() {
        let x = (i % 100) as f32;
        let y = (i / 100) as f32;
        assert!(e.spatial_node(h, key(i), x, y, 0.0, 2.0, u32::MAX, i, 1.0, 0));
    }

    for i in (1..=N).rev() {
        assert!(e.spatial_edge(h, key(i), key(i), key(i % N + 1), 1.0, i, 0));
    }

    eprintln!(
        "descending 10k nodes + 10k edges hydration: {:?}",
        start.elapsed()
    );
    let generation = e.spatial_pack(h);
    assert_eq!(e.spatial_nodes_len(h), N * 12);
    assert_eq!(e.spatial_edges_len(h), N * 8);
    let world = e.spatial.get(h).unwrap();

    for i in 0..N as usize {
        let src = i * 12;
        let dst = (i + 1) % N as usize * 12;
        let edge = i * 8;
        let kind = (i + 1) as f32;

        assert_eq!(world.packed_nodes[src + 8], kind);
        let low = world.packed_nodes[src + 10] as u32;
        let high = world.packed_nodes[src + 11] as u32;
        assert_eq!(low | (high << 16), key(i as u32 + 1));

        assert_eq!(world.packed_edges[edge + 7], kind);
        assert_eq!(
            &world.packed_edges[edge..edge + 3],
            &world.packed_nodes[src..src + 3]
        );
        assert_eq!(
            &world.packed_edges[edge + 4..edge + 7],
            &world.packed_nodes[dst..dst + 3]
        );
    }

    assert!(!e.spatial_edge(h, key(N), key(N), key(1), 1.0, N, 0));
    assert_eq!(e.spatial_pack(h), generation);
    assert!(e.spatial_remove_node(h, key(N)));
    assert!(!e.spatial_remove_edge(h, key(N)));
    assert!(!e.spatial_remove_edge(h, key(N - 1)));

    // Both the moved records and their probe-chain neighbors remain addressable.
    for i in 1..N - 1 {
        assert!(!e.spatial_edge(h, key(i), key(i), key(i + 1), 1.0, i, 0));
    }

    assert!(e.spatial_edge(h, key(1), key(2), key(1), 1.0, 1, 0));
    e.spatial_pack(h);
    assert_eq!(e.spatial_edges_len(h), (N - 2) * 8);
    let world = e.spatial.get(h).unwrap();
    assert_eq!(&world.packed_edges[..3], &world.packed_nodes[12..15]);
    assert_eq!(&world.packed_edges[4..7], &world.packed_nodes[..3]);
}

#[test]
fn removing_a_node_clears_only_incident_edges_and_its_highlight() {
    let mut e = DocumentEngine::new();
    let h = e.spatial_create();
    e.spatial_viewport(h, 800.0, 600.0, 1.0);

    for id in [20, 30, 40] {
        assert!(put(&mut e, h, id, [id as f32, 0.0, 0.0]));
    }

    assert!(e.spatial_edge(h, 1, 20, 30, 1.0, 0, 0));
    assert!(e.spatial_edge(h, 2, 30, 40, 1.0, 0, 0));
    assert!(e.spatial_edge(h, 3, 40, 20, 1.0, 0, 0));
    assert!(e.spatial_highlight(h, 30, 20));

    e.spatial_pack(h);
    let edges = e.spatial.get(h).unwrap().packed_edges.clone();
    assert_eq!(edges.len(), 24);
    assert_eq!(e.spatial_hover_slot(h), 2);
    assert_eq!(e.spatial_selected_slot(h), 1);

    // Adding a lower ID must not retarget any cached edge.
    assert!(put(&mut e, h, 10, [0.0; 3]));
    e.spatial_pack(h);
    assert_eq!(e.spatial.get(h).unwrap().packed_edges, edges);
    assert_eq!(e.spatial_hover_slot(h), 3);
    assert_eq!(e.spatial_selected_slot(h), 2);

    assert!(e.spatial_target(h, 30, 1.0, 2.0, 3.0));
    assert!(e.spatial_remove_node(h, 30));
    assert!(!e.spatial_is_awake(h));
    assert_eq!(e.spatial_hovered(h), 0);
    assert_eq!(e.spatial_selected(h), 20);

    assert!(!e.spatial_edge(h, 3, 30, 20, 1.0, 0, 0));
    assert!(!e.spatial_highlight(h, 30, 0));
    assert!(put(&mut e, h, 30, [2.0; 3]));
    e.spatial_pack(h);

    assert_eq!(e.spatial.get(h).unwrap().packed_edges, &edges[16..]);
    assert_eq!(e.spatial_hover_slot(h), 0);
    assert_eq!(e.spatial_selected_slot(h), 2);
}

#[test]
fn highlight_slots_follow_visible_ids_without_rounding_or_repacking() {
    let mut e = DocumentEngine::new();
    let h = e.spatial_create();
    let high = u32::MAX;

    for id in [high, 1, high - 1, high - 2] {
        assert!(put(&mut e, h, id, [0.0; 3]));
    }

    let generation = e.spatial_pack(h);
    assert!(e.spatial_highlight(h, high - 1, high));
    assert_eq!(e.spatial_hovered(h), high - 1);
    assert_eq!(e.spatial_selected(h), high);
    assert_eq!(e.spatial_hover_slot(h), 3);
    assert_eq!(e.spatial_selected_slot(h), 4);
    assert_eq!(e.spatial_generation(h), generation);

    assert!(e.spatial_node(h, high - 1, 0.0, 0.0, 0.0, 2.0, u32::MAX, 0, 1.0, 1));
    assert_eq!(e.spatial_generation(h), 0);
    let hidden = e.spatial_pack(h);
    assert_ne!(hidden, generation);
    assert_eq!(e.spatial_hovered(h), high - 1);
    assert_eq!(e.spatial_hover_slot(h), 0);
    assert_eq!(e.spatial_selected_slot(h), 3);

    assert!(put(&mut e, h, high - 1, [0.0; 3]));
    assert_ne!(e.spatial_pack(h), hidden);
    assert_eq!(e.spatial_hover_slot(h), 3);
    assert_eq!(e.spatial_selected_slot(h), 4);

    assert!(e.spatial_highlight(h, high, high));
    assert_eq!(e.spatial_hover_slot(h), 4);
    assert_eq!(e.spatial_selected_slot(h), 4);
    assert!(e.spatial_remove_node(h, high));
    assert_eq!(e.spatial_hovered(h), 0);
    assert_eq!(e.spatial_selected(h), 0);
    assert_eq!(e.spatial_hover_slot(h), 0);
    assert_eq!(e.spatial_selected_slot(h), 0);
}

#[test]
fn rejected_edits_leave_the_published_buffers_and_generation_intact() {
    let mut e = DocumentEngine::new();
    let h = e.spatial_create();
    e.spatial_viewport(h, 800.0, 600.0, 1.0);

    assert!(put(&mut e, h, 1, [0.0; 3]));
    assert!(put(&mut e, h, 2, [10.0; 3]));
    assert!(e.spatial_edge(h, 3, 1, 2, 1.0, 0, 0));

    let generation = e.spatial_pack(h);
    let nodes = e.spatial_nodes_ptr(h);
    let edges = e.spatial_edges_ptr(h);

    assert!(!put(&mut e, h, 0, [1.0; 3]));
    assert!(!put(&mut e, h, 1, [f32::NAN; 3]));
    assert!(!e.spatial_target(h, 2, 0.0, f32::INFINITY, 0.0));

    assert!(!e.spatial_edge(h, 3, 2, 1, 0.0, 0, 0));
    assert!(!e.spatial_remove_edge(h, 4));
    assert!(!e.spatial_is_awake(h));

    assert_eq!(e.spatial_pack(h), generation);
    assert_eq!(e.spatial_nodes_ptr(h), nodes);
    assert_eq!(e.spatial_edges_ptr(h), edges);

    assert_eq!(e.spatial_nodes_len(h), 24);
    assert_eq!(e.spatial_edges_len(h), 8);

    assert!(e.spatial_remove_edge(h, 3));
    assert_eq!(e.spatial_generation(h), 0);
    assert_ne!(e.spatial_pack(h), generation);
    assert_eq!(e.spatial_edges_len(h), 0);
}

#[test]
fn attribute_only_edits_publish_new_data_without_moving_nodes() {
    let mut e = DocumentEngine::new();
    let h = e.spatial_create();
    assert!(put(&mut e, h, 1, [0.0; 3]));
    assert!(put(&mut e, h, 2, [1.0; 3]));
    assert!(e.spatial_edge(h, 1, 1, 2, 1.0, 0, 0));
    let mut generation = e.spatial_pack(h);

    for (radius, color, kind, weight) in [
        (3.0, u32::MAX, 0, 1.0),
        (3.0, 0xff00_ffff, 0, 1.0),
        (3.0, 0xff00_ffff, 1, 1.0),
        (3.0, 0xff00_ffff, 1, 2.0),
    ] {
        assert!(e.spatial_node(h, 1, 0.0, 0.0, 0.0, radius, color, kind, weight, 0));
        assert_eq!(e.spatial_generation(h), 0);
        let next = e.spatial_pack(h);
        assert_ne!(next, generation);
        generation = next;
    }

    assert!(e.spatial_edge(h, 1, 1, 2, 4.0, 0, 0));
    assert_eq!(e.spatial_generation(h), 0);
    assert_ne!(e.spatial_pack(h), generation);
    let world = e.spatial.get(h).unwrap();
    assert_eq!(
        &world.packed_nodes[3..10],
        &[3.0, 1.0, 0.0, 1.0, 1.0, 1.0, 2.0]
    );
    assert_eq!(world.packed_edges[3], 4.0);
}

#[test]
fn tiny_steps_accumulate_until_motion_settles() {
    let mut e = DocumentEngine::new();
    let h = e.spatial_create();

    // Just outside the snap threshold. Each tick's decay alone rounds to 1.0.
    assert!(put(&mut e, h, 1, [0.0001000001, 0.0, 0.0]));
    assert!(e.spatial_target(h, 1, 0.0, 0.0, 0.0));
    assert!(!e.spatial_step(h, 0.000001));
    assert!(e.spatial_is_awake(h));

    for _ in 0..128 {
        e.spatial_step(h, 0.000001);
    }

    assert_eq!(e.spatial.get(h).unwrap().nodes[0].position, [0.0; 3]);
    assert!(!e.spatial_is_awake(h));
    assert!(!e.spatial_step(h, 0.000001));
}

#[test]
fn large_coordinates_settle_even_when_a_step_rounds_to_the_same_float() {
    let mut e = DocumentEngine::new();
    let h = e.spatial_create();
    let x = 900_000_000.0_f32;
    let goal = x.next_up();

    assert!(put(&mut e, h, 1, [x, 0.0, 0.0]));
    let generation = e.spatial_pack(h);
    assert!(e.spatial_target(h, 1, goal, 0.0, 0.0));
    assert!(!e.spatial_step(h, 1.0));
    assert!(e.spatial_is_awake(h));
    assert_eq!(e.spatial_generation(h), generation);

    for _ in 0..120 {
        e.spatial_step(h, 16.0);
    }

    assert_eq!(e.spatial_generation(h), 0);
    assert_ne!(e.spatial_pack(h), generation);
    assert_eq!(e.spatial.get(h).unwrap().packed_nodes[0], goal);
    assert!(!e.spatial_is_awake(h));
    assert!(!e.spatial_step(h, 16.0));
}

#[test]
fn spring_retargets_from_current_position_then_stops_dirtying_the_pack() {
    let mut e = DocumentEngine::new();
    let h = e.spatial_create();
    e.spatial_viewport(h, 800.0, 600.0, 1.0);

    assert!(put(&mut e, h, 1, [0.0; 3]));
    assert!(put(&mut e, h, 2, [2.0; 3]));
    assert!(e.spatial_edge(h, 1, 2, 1, 1.0, 0, 0));
    let first = e.spatial_pack(h);

    assert!(e.spatial_target(h, 1, 100.0, 0.0, 0.0));
    assert!(put(&mut e, h, 1, [0.0; 3]));
    assert!(!e.spatial_is_awake(h));
    assert_eq!(e.spatial_generation(h), first);
    assert!(e.spatial_target(h, 1, 100.0, 0.0, 0.0));

    for dt in [0.0, -10.0, f64::NAN, f64::INFINITY] {
        assert!(!e.spatial_step(h, dt));
        assert_eq!(e.spatial_pack(h), first);
    }

    assert!(e.spatial_step(h, 16.0));
    assert_eq!(e.spatial_generation(h), 0);
    let moving = e.spatial_pack(h);
    assert_ne!(moving, first);
    let world = e.spatial.get(h).unwrap();
    let x = world.nodes[0].position[0];
    assert!(x > 0.0 && x < 100.0);
    assert_eq!(world.packed_nodes[0], x);
    assert_eq!(world.packed_edges[4], x);

    assert!(e.spatial_target(h, 1, -10.0, 4.0, 2.0));
    assert!(!e.spatial_target(h, 1, -10.0, 4.0, 2.0));
    assert!(e.spatial_step(h, 1.0));

    let next_x = e.spatial.get(h).unwrap().nodes[0].position[0];
    assert!(next_x > 0.0 && next_x < x);

    for _ in 0..120 {
        e.spatial_step(h, 16.0);
    }

    let settled = e.spatial_pack(h);
    assert_ne!(settled, moving);
    let world = e.spatial.get(h).unwrap();
    assert_eq!(&world.packed_nodes[..3], &[-10.0, 4.0, 2.0]);
    assert_eq!(&world.packed_edges[4..7], &[-10.0, 4.0, 2.0]);
    assert!(!e.spatial_is_awake(h));

    assert!(!e.spatial_step(h, 16.0));
    assert_eq!(e.spatial_pack(h), settled);
}

#[test]
fn standalone_worlds_survive_gpu_and_route_events_but_not_disposal_or_stop() {
    let mut e = DocumentEngine::new();
    let h = e.spatial_create();
    assert_ne!(e.spatial_pack(h), 0);

    assert!(put(&mut e, h, 1, [1.0; 3]));
    let generation = e.spatial_pack(h);

    e.on_device_lost();
    e.page_hide(true);
    e.page_show();

    e.page_hide(false);
    e.route_swap();
    let other = e.spatial_create();
    e.route_swapped();

    assert!(put(&mut e, other, 1, [2.0; 3]));
    assert_eq!(e.spatial_pack(h), generation);
    assert_eq!(e.spatial.get(h).unwrap().nodes[0].position, [1.0; 3]);

    assert!(e.spatial_dispose(h));
    assert_ne!(e.spatial_create(), h);
    assert!(!e.spatial_dispose(h));

    assert!(!put(&mut e, h, 1, [3.0; 3]));
    assert_eq!(e.spatial_pack(h), 0);
    assert_eq!(e.spatial_matrix_ptr(h), 0);
    assert_eq!(e.spatial_slice_ptr(h), 0);
    assert_eq!(e.spatial_generation(h), 0);
    assert_eq!(e.spatial_hovered(h), 0);
    assert_eq!(e.spatial_selected(h), 0);
    assert_eq!(e.spatial_hover_slot(h), 0);
    assert_eq!(e.spatial_selected_slot(h), 0);
    assert!(!e.spatial_zoom_at(h, 12.0, 5.0, 1.1, true));
    assert!(!e.spatial_snap(h));
    assert_eq!(e.spatial.get(other).unwrap().nodes[0].position, [2.0; 3]);

    e.engine_stop();
    assert_eq!(e.spatial_create(), 0);
    assert_eq!(e.spatial_pack(other), 0);
    assert!(!e.spatial_dispose(other));
}
