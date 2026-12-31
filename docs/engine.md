# The document engine

[Manual](README.md) · [Lifecycle](lifecycle.md) · [Rendering](rendering.md) · [Zones](zones.md)

Folly shares one `DocumentEngine` across the GPU clients of a document.
[Rust](../crates/folly-engine/src/lib.rs) decides which work can run.
[JavaScript](../src/engine/index.js) owns browser objects and carries out those decisions.
For example, Rust can reject an old device request. JavaScript releases the device that arrived late.

The package includes the compiled engine. You need no Rust toolchain or separate `.wasm` request to use it.
JavaScript compiles the inline module once and creates a separate instance and memory for each document.
If the browser blocks WebAssembly, text and windows stay native. Compositor creation rejects and the zone router returns `null`.

The [book reader](reader.md) is a different program. `folly-runtime` loads books, follows passages and restores saves.
It ships as `folly.js` and `folly_bg.wasm`. The document engine does not replace it.

## Which work is current?

A route swap, a visibility change, a page hide or show, device loss and `stop()` all enter the same Rust engine.
Rust updates all affected subsystems before JavaScript notifies listeners.
A listener can mount a replacement without giving it the previous owner's pending work.

Three numbers answer different questions. `RouteEpoch` and `ZoneId` describe unsigned 32-bit values, not JavaScript constructors.

| Value | Question | Rule |
| --- | --- | --- |
| `RouteEpoch` | Does this request belong to the current route? | Each `swap()` advances the epoch. Scope `0` lasts for the visit. |
| Page epoch | Can this renderer or capture still be used? | Retiring the renderer invalidates its epoch, even on the same route. |
| `ZoneId` | Which clients belong together? | Pass the same `zone` to clients of one root. The default is `0`. A return can reuse the ID on a new route. |

[Admission](../crates/folly-engine/src/route.rs) gives releases priority over opens.
It checks the route before it grants a pending lease or runs a route callback.
A swap does not release a granted lease. [Dispose it](lifecycle.md#use-a-lease) when its owner leaves.

[Page membership](../crates/folly-engine/src/page.rs) counts text controllers and compositions by zone.
The last departure from a zone parks its entry. Eviction can remove an empty entry without closing the device.
Only the last departure from the whole page starts the 1500 ms renderer hold.
A zone does not get its own device, clock or budget.

## When does the page draw?

1. The [scheduler](../crates/folly-engine/src/frame.rs) combines requests. A timer can wake the page early, but only a display tick can start a draw.
2. The [browser loop](../src/gpu/frame_loop.js) runs pending captures and checks the deadline. A capture need not wait for a draw to finish.
3. The [draw loop](../src/gpu/draw_frame.js) collects visible text and compositions that request a frame. It submits no work for an empty set.
4. The [budget](../crates/folly-engine/src/budget.rs) assigns quality levels to active items. An explicit composition render bypasses the rate check, not the scale limit.
5. The page finishes the draw before it starts another. Without further demand, the clock stops.

Set `data-site-fps` on `<html>` to a positive rate, such as `30` or `60`, or use `display` or `refresh` to follow browser ticks.
The default is 60. The page budget uses half the target interval by default.
See [Rendering](rendering.md#follow-the-frame-clock) for precedence, timing signals and quality levels.

## How does an effect start?

[Awakening](../crates/folly-engine/src/awakening.rs) gives visible text and participating windows a shared entrance order.
The [host](../src/engine/awakening.js) measures distance from the viewport center and keeps children ahead of their parents.
Each item starts its own `awake` value at 0 on first sample. Loading time does not advance it.
At 1 the entrance ends. Reduced motion skips the entrance.

[Window gates](../crates/folly-engine/src/window.rs) check attachment, proximity, visibility and forced colors.
Each opening has a token. Only the current opening can replace native ink with a finished picture.
A [window](windows.md#motion-and-rest) can rest after the entrance and wake on input.

## Worlds and routes

[Spatial worlds](../crates/folly-engine/src/spatial/) keep the camera, records and picking index in Rust.
The [atlas](spatial.md) draws through the scene compositor. Its GPU resources belong to the current device, not to the world.
A device replacement can reuse the world. A route change disposes the route's atlas.

[Zone policy](../crates/folly-engine/src/zones.rs) controls prefetch, navigation and eviction.
The [cache](../crates/folly-engine/src/zones/) tracks retained pages separately from GPU client counts.
The [router](zones.md) owns requests, DOM roots, history and prepared resources.
Parking a root keeps its last picture, not a running animation.

## When can the page change?

The [burn transition](../crates/folly-engine/src/transition.rs) gives each navigation a token.
Only the current token can advance the animation or commit a swap.
The engine waits for both full cover and the incoming page. If a tick requests both `DRAW` and `SWAP`, draw first.
After the DOM swap, commit the token to start the reveal. Remove the cover on `HIDE`.

A new request during the reveal closes the opening before the next swap.
Device loss, page hide or an engine stop cancels the transition.
Hiding the document cancels it in every phase, even if a swap is in progress.

A [direct burn](transitions.md#burn-the-old-page-away) starts with `transition_start_reveal`. It has one beat in the `THROUGH` mode.
It never requests `SWAP`, because the new page is already in the document. It ends with `HIDE`.
A direct burn takes the canvas from a paper burn in any phase. A paper cover that starts during a direct burn grows from nothing.
While the document is hidden or the page is in the back-forward cache, a start returns `0` and a commit returns `HIDE`.
Run the change without drawing when the token is `0`.
A stopped engine refuses new starts. Device loss alone does not prevent a new start.

## How much GPU memory can the page hold?

The [governor](../crates/folly-engine/src/vram.rs) counts GPU bytes that its clients report. It does not measure the driver.
Import `create_vram_governor` from `scripts-of-folly/gpu/vram`. It reads the limits of the adapter or the WebGL2 context, `navigator.deviceMemory` and a mobile check.
From these it selects a tier. No single limit fits all devices.
All governors of a document share the limits. A governor without a known limit keeps the limits of an earlier governor.

| Tier | When | Soft floor | Hard ceiling |
| --- | --- | ---: | ---: |
| `CONSTRAINED` | Mobile, 4 GB of memory or less, or a buffer limit of 256 MiB or less | 64 MiB | 256 MiB |
| `DESKTOP` | All other devices | 128 MiB | 512 MiB |
| `DISCRETE` | Not constrained, and a buffer limit of 1 GiB or more or 16 GB of memory or more | 256 MiB | 1024 MiB |

`set_pressure` keeps three quarters of both limits at `MODERATE` and half at `CRITICAL`.
`reserve(bytes, { zone, priority, visible, on_evict })` returns a lease, or `null` above the ceiling.
Before it refuses, the governor evicts hidden leases to make room. `lease.resize(bytes)` does the same when a lease grows. A lease that is visible is never a victim.
Above the floor, `tick(now)` evicts hidden leases until the total is at the floor. Then it waits 2500 ms, unless the pressure is critical.
The order is lowest priority first, then the lease that was visible longest ago.
`on_evict` must free the memory synchronously. The governor releases the lease after the callback.
Zone occlusion hides all the leases of a zone. The renderer reports visibility again after the zone wakes.
Device loss, a stop and a page hide that is not for the back-forward cache drop all leases without callbacks.

## Pace a consumer and share a breath

`create_frame_pacer()` from `scripts-of-folly/gpu/frame-pacer` caps one consumer of a display clock. Up to 64 consumers have independent caps.
Call `pacer.due(now, max_fps, resizing)` in each display tick and draw on `true`. `Infinity` follows the display.
A late tick does not move the cadence. A resize pauses the consumer, and the next tick is due at once.

`create_breath({ period_ms })` gives a phase from 0 to 1 and back, one time in each period. It has no state.
All consumers that pass the same clock get the same phase. Reduced motion holds 0.5.
`resonance(distance, near, far)` is 1 inside the near radius and 0 beyond the far radius, for motion or sound that depends on distance.

## What is the page waiting for?

The [loading kernel](../crates/folly-engine/src/loading.rs) tracks tasks by kind: document, page, GPU, text, fonts and image.
Import `create_loading` from `scripts-of-folly/loading`. `watch(kind, promise)` opens a task and closes it when the promise settles. A value that is not a promise opens no task.
Call `tick(now)` once per frame. It returns `{ state, progress, visible, label, bottleneck, pending }`.

The thread stays hidden for the first 1000 ms of a load. The label shows after 2000 ms. A visible thread stays for 700 ms or more.
Estimates alone fill the thread to 0.90. Real completions fill it to 0.98. Only the finish reaches 1.
The finish takes 420 ms, and the fill reaches 1 after 380 ms of it. A task holds the load for 10 s at most, and a GPU task for 3 s from the start of the load.
Hidden time does not count. The kernel learns a duration for each kind with a weight of 0.3. `persist()` saves these estimates. A document reads them back once, before its first measurement.
The same module gives the numbers of the ink reveal, its sigils and its contours, so that a host canvas only draws them.

## Change the engine

Use [Rust 1.100.1](../rust-toolchain.toml) with the `wasm32-unknown-unknown` target.
The engine uses `no_std`, [local math](../crates/folly-engine/src/math.rs) and no `libm` or Binaryen step.
Both debug and optimized builds must have zero WebAssembly imports.

1. Edit `crates/folly-engine/src/`. The `engine_api!` macro exposes the same methods to native tests and WebAssembly.
2. Run `bun run engine:build`. The [generator](../scripts/build_engine.js) writes the inline payload to `src/engine/wasm.generated.js` and the Rust constants to [abi.generated.js](../src/engine/abi.generated.js). Do not edit either output.
3. Run `bun run engine:check`. It checks imports and required exports in debug and the release-based `engine` profile. It also checks both generated files, the single inline payload and the compressed size limit.

Read borrowed arrays synchronously. An allocation can replace storage, and even `memory.grow(0)` can detach a view.
Get a fresh view after a call that can change memory. Copy only data that must outlive the borrow.
