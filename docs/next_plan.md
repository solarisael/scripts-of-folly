# Folly next: interactive books and responsive text

Status: design for the `next` branch. No runtime change ships with this plan.

The [book engine](#book-engine) lets an author give a passage different behaviour on a later visit.
The [first renderer experiment](#which-version-to-compare) measures the first cold scroll to Whisper.
It can run without the book engine.
Keep native text readable and controls responsive throughout preparation.
A correct picture after a long pause fails this goal.

## Book engine

An author writes a line that appears in plain text on the first visit.
After the reader discovers a letter in another chapter, the same line whispers on each return.
The book contains both treatments. The reader's save records the discovery.
The renderer only needs to know which treatment to draw.

### Build the engine separately from the book

Use Rust for the proposed native compiler and WebAssembly (WASM) runtime.
Share the rules for scenes, materials and story events between them.
A chapter edit that uses existing features must leave the engine binary unchanged.

```mermaid
flowchart TD
    Core[folly-core] --> Compiler[folly-compiler: native Rust]
    Core --> Runtime[folly-runtime: Rust to WASM]
    Manuscript[Markdown, scenes and assets] --> Compiler
    Effects[WGSL effects] --> Compiler
    Compiler --> Book[Book manifest and chapters]
    Compiler --> Catalogue[Shader catalogue and assets]
    Book --> Runtime
    Runtime <-->|Events and commands| Host[folly-web: JavaScript]
    Catalogue --> Host
    Host <--> Save[Reader save]
    Host --> Text[Native HTML and CSS]
    Host --> GPU[Shared WebGPU or WebGL2 renderer]
```

These names describe proposed responsibilities. The current [package exports](../package.json) stay available to sites that only use effects.

- **`folly-core`** defines stable passage IDs, event rules and valid material descriptions. It has no browser or device dependencies.
- **`folly-compiler`** reads the manuscript and scene rules. It checks references and collects the assets and materials for each chapter.
  Keep the [Markdown integration](../src/markdown/remark.js) as the reference for existing markers.
- **`folly-runtime`** applies reader events in order. It selects the active passages, updates story state and returns a batch of presentation commands.
- **`folly-web`** loads resources and passes input, layout changes and completion events to the runtime.
  The browser owns text layout, selection and accessibility. The host uses the existing clock, device and atlas for GPU text.

### Export and play a book

Start with JSON for book data. Use a separate file for each chapter so the reader can start before all chapters arrive.

| Output | Contents |
| --- | --- |
| `index.html`, `folly.js`, `folly.wasm` | The reader page, browser bindings and reusable engine. |
| `book.json` | The book ID, format version, starting passage and index of chapters, materials and assets. |
| `chapters/*.json` | Passage IDs, text, scene rules and references to materials and assets. |
| `shaders/` | Prepared WGSL and matching GLSL for the selected programs. |
| `fonts/`, `artwork/`, `audio/` | Resources that the book uses. |

Collect materials from all declared outcomes, including passages that the reader has yet to unlock.
In the letter example, include Whisper even though the first visit uses native text.
Use the [program families](#first-program-families) to map many passages to a small set of programs.
Keep a general program available on demand for dynamic stacks that the compiler cannot enumerate.
The browser still builds the final GPU pipeline on the reader's device.

Keep each save separate from the published files.
The runtime records the book ID, save format version, current passage ID and story facts that affect future events.
The host stores the save. Never store DOM nodes, GPU handles or screen coordinates in it.
Check the book ID, version and passage references before restoring a save.
Preserve the original save if the runtime cannot load it.

A resize, a redraw or a late shader completion must never count as another visit.
If the GPU fails, keep the current passage and its controls available in HTML.
The reader can still discover the letter and save progress.

### Check the design with two chapters

1. Open the first chapter. Check that the line uses native text.
2. Discover the letter in the second chapter. Save progress and close the page.
3. Restore the save and return to the first chapter. Check that the line now uses Whisper.
4. Repeat with GPU access off. Check that the story reaches the same state.
5. Change the line without changing its ID. Rebuild the book and compare the engine binaries.
6. Load the original save with the revised book. Check that the new line retains the discovery.

Compare the same events and pictures with the [JavaScript baseline](#which-tools-earn-a-place).
Count the code that each implementation needs for validation, state changes and browser integration.
Include binding code and data copies in the comparison.

### Design references

| Reference | Decision for Folly |
| --- | --- |
| [Godot web export](https://docs.godotengine.org/en/4.5/tutorials/export/exporting_for_web.html) | Publish the engine and book data separately. |
| [Bevy web build](https://github.com/bevyengine/bevy/blob/latest/examples/README.md#wasm) | Target `wasm32-unknown-unknown` with Cargo. Generate browser bindings with `wasm-bindgen`. Measure the effect of `wasm-opt`. |
| [Ink runtime](https://github.com/inkle/ink/blob/master/Documentation/RunningYourInk.md) | Keep the compiled story separate from the state of each playthrough. |
| [Unity shader variants](https://docs.unity3d.com/6000.0/Documentation/Manual/shader-variant-stripping.html) | Omit unused variants only when the build accounts for changes during play. |
| [Godot shader specializations](https://github.com/godotengine/godot/blob/4.5-stable/drivers/gles3/shader_gles3.cpp#L304-L426) | Select features before linking. Measure the link on the actual device. |

Keep vgpu and the current WebGL2 backend for the first comparison.
Evaluate `wgpu` separately if a native reader needs a second graphics host.
The two chapters need neither a custom binary format nor an entity component system.

## Which version to compare

The annotated tag [archive/pre-next](https://github.com/solarisael/scripts-of-folly/tree/archive/pre-next) preserves Folly at `5fb139ddd4f07f21d0c3cc06d577abdfbc40bfac`.
This is the dependency of site build `1f1fde2`. Use it as the release baseline, even if `main` advances.
Keep the previous site build `7c0eb74` with Folly `0c7284b` as a diagnostic control.
Keep the site pinned during development. Do not make it follow a branch.

### What the browser showed

These are maximum gaps between animation frames in milliseconds, one instrumented walk per cell pair.
Firefox 160 used a 1276 × 619 viewport, a GeForce MX150 with Nouveau, and a fresh profile and shader cache per build.
The test served static releases on loopback. It scrolled past the three cards, waited for a footer change, left and returned.

| Mesa | Actual backend | Site | Start | Scroll | Rotation |
| --- | --- | --- | ---: | ---: | ---: |
| 26.1.8 | WebGL2 | 7c0eb74 | 1792 | 130 | 48 |
| 26.1.8 | WebGL2 | 1f1fde2 | 467 | 1856 | 49 |
| 26.1.8 | WebGPU | 7c0eb74 | 2640 | 159 | 17 |
| 26.1.8 | WebGPU | 1f1fde2 | 638 | 2464 | 17 |
| 25.0.7 | WebGL2 after WebGPU refusal | 7c0eb74 | 1643 | 146 | 49 |
| 25.0.7 | WebGL2 after WebGPU refusal | 1f1fde2 | 755 | 1501 | 33 |

The pause moved from startup to the approach. The automatic rotation itself stayed much shorter.
On Mesa 25.0.7, enabling WebGPU exposed the API. The adapter request returned null, even after a restart.
All twelve Nouveau walks completed, including eight automatic rotations. The reported crash remains unexplained.

In the new WebGL2 walk on Mesa 26.1.8, the text program's link status query took 1749 ms.
A separate Intel UHD 620 trace measured 5687 ms in that query. Both lacked `KHR_parallel_shader_compile`.
[The WebGL2 linker](../src/webgl2/programs.js) yields a task without that extension. The next status query can still block the main thread.
A promise or an idle callback alone cannot bound that wait.

Both builds supplied identical text GLSL. The footer did not play Crumble.
Removing the Crumble call alone gave inconsistent results in two compilation orders.
The trace identifies where the caller waited. It cannot attribute all driver work to a single function.
Measure WebGPU separately. A similar frame gap does not identify the same cause.

## Replace the program choice, keep the rendering contract

Write a new material planner and program selector. Use the tagged implementation as the reference for pictures and behaviour.
Keep the [public exports](../package.json), markup, CSS, hydration, capture and presentation contracts.
Preserve the shared clock, admission, budget and per-scale atlas for text and registered scenes.
Independent features keep their [existing owners](../README.md). Do not add a device, loop or canvas per variant.

Today [the backend](../src/gpu/backend.js) selects one shader and pools draws by kind.
[The entry shader](../src/gpu/wgsl.js) branches on slot settings. The compiler sees all reachable paths even for one phrase.
Separate these decisions:

1. **What can run?** Validate the authored stack against [the existing rules](../src/js/text/stack.js).
   Preserve duplicate and conflict checks, channel limits, typography and the public order of effects.
   Derive the rendering stages from current behaviour. Do not sort names or assume that source order equals visual order.
2. **What code does it need?** Resolve the required functions and resources at build time.
   Emit each dependency once in a stable order. Reject cycles, missing functions and incompatible bindings before publication.
   Keep bindings in the entry shader. Pass inputs into shared functions explicitly.
3. **What changes during use?** Keep time, position, colour, intensity, motion, speed and transition progress as data.
   Change glyph textures when text changes. Do not compile a program for a new string, frame or viewport size.

### First program families

- Plain text needs no GPU program. Keep fixed typography in its current layout path.
- Generate one Whisper entry with its actual sampling, masks, motion, clipping and output dependencies.
  Exclude unrelated shading functions and transition code. Check the generated stages as well as the WGSL.
- Keep a bounded general entry for valid dynamic stacks without a dedicated program. Request it only on demand.
  Test Whisper alone, a valid mixed stack, reordered effects, zero intensity and a return to Whisper.
- Separate Pretext transitions from ordinary ink. Preserve dust, fog, free drift, travel and the priority of a well over travel.
  A second concurrent transition still uses native animation. Keep panels distinct where their geometry or output differs.

Use [the shader build](../scripts/build_glsl.js) to generate prepared vgpu modules and matching GLSL from each WGSL entry.
Use the same manifest for generation, validation and program selection. Keep the compiler and reflection parser out of the page.
Set a finite list of variants. Add a variant only for a measured workload with a matching visual fixture.
Do not enumerate slot combinations or compile arbitrary author input at runtime.

## Who owns a program

Keep [document admission](../src/gpu/admission.js) and [the page lifecycle](../src/gpu/lifecycle.js) in charge of device lifetime.
The [shared device](../src/gpu/shared.js) owns backend resources. The material planner never opens a device.
The selector returns a program key and instance data. A client holds a lease, never the device itself.

Scope each cache to its device or context generation.
Key a WebGL2 link by the exact stage pair. Include the binding layout and target state in a WebGPU pipeline key.
Include format, sample count, blend, primitive state and entry points where they vary.
If two variants generate identical code and layout, reuse the compatible program.
Keep textures, tile positions and uniform values out of the program key.
Partition the draw pool by compatible program and layout. Rebind every instance input before reuse.
Keep a total limit across pools. Do not multiply the current spare capacity by the number of programs.

### Proposed transitions

Use one owner for each backend's completion check. Publish the pending entry before any asynchronous work.
Keep readiness of a program separate from successful presentation of a particular phrase.

| State | Event | Decision |
| --- | --- | --- |
| Absent | First request | Reserve one entry and start preparation. |
| Pending | Same key and generation | Join the existing request. Do not start another link. |
| Pending | Completion signal | Enter checking. Read the result once. Completion can still mean failure. |
| Pending | No reliable signal | Use the measured policy below. Never assume success after a delay. |
| Checking | Valid result for a live generation | Publish the program to current clients only. |
| Checking or pending | Failure | Keep native output. Report the key, backend and cause once. |
| Ready | Last release | Drop instance resources. Retain the program for reuse within the device budget. |
| Any live state | Client cancellation | Remove only that waiter. Discard its late instance and keep other leases valid. |
| Any live state | Device loss or final disposal | Invalidate the generation before cleanup. Retire its entries and release their resources once. |
| Retired | Late success, error or duplicate release | Discard any late resource. Never publish it or change the replacement entry. |

Keep failure local to the key unless the device is lost. Allow another attempt only on explicit retry or a new generation.
A route swap cancels route clients. Persistent clients survive. A stopped document cannot open another device.
Respect [the host contract](../README.md): distinguish refusal during admission from loss after admission.

### Where a wait is allowed

- **WebGL2 with parallel compilation:** poll completion between tasks. Read link status only after completion.
  Check both the explicit compile path and the first draw. Do not let a lazy draw bypass the owner.
- **WebGL2 without the extension:** measure a smaller program first. Keep native output when no responsive path exists.
  A GPU fence measures submitted work. Do not treat it as proof that a shader link has finished.
  If a synchronous query still blocks, evaluate a worker that owns the rendering context and presents transferable frames.
  A linked WebGL program cannot move from a worker context into another context.
  Count copies, backpressure and loss handling before adopting this option.
- **WebGPU:** measure pipeline creation, validation, glyph upload, queue settlement and first presentation separately.
  Check what vgpu actually awaits. Compare asynchronous preparation with the current path on the same device.

Keep native ink until the first successful copy for the current target. Never hold loading, navigation or input for decorative work.
Skip distant captures. Preserve the one-viewport approach, full tiles, hidden-tab behaviour and a settled frame for reduced motion.
[Atlas batches](../src/gpu/text_frame.js) can contain different programs. Keep one pass and settlement per compatible batch, including mixed stacks.
Retain the existing split for a failed batch. Never retry a failed tile on every frame.

## Which tools earn a place

Use JavaScript and the existing build tools for the first Whisper experiment.
The [book engine](#book-engine) gives Rust a separate test: share rules between the native compiler and the WASM runtime.
Compare alternatives on the same traces, inputs and pictures.
Use one implementation of each decision in production. Do not require three runtimes for a single state change.

| Candidate | Job | Evidence required to adopt it |
| --- | --- | --- |
| JavaScript and Naga CLI | Generate the first variants and run the existing host integration. | Measure a smaller entry before changing the runtime language. |
| Rust at build time | Use Naga's intermediate representation for dependency closure or binding metadata. | Show a specific gap in the CLI. Remove the duplicate analysis it replaces. |
| Rust compiled to WASM | Process story events and plan presentation in batches. | Demonstrate shared rules with the native compiler or a measured CPU gain. Include download, startup, copies, calls and peak memory. |
| Bend 2 | Prove a pure transition function and export it to JavaScript. | Check the laws, generated output, browser behaviour, module size and transition cost before replacing the JS decision function. |

For the WASM comparison, send a batch of events and receive commands with opaque handles.
Keep DOM objects, browser callbacks and device handles on the host. Validate handle generations at the point of use.
Rust ownership ends at the host boundary. Keep WGSL on the GPU. A language change alone cannot shorten a driver wait.

### First proof worth keeping

State the law before writing the proof: **no draw command may name a retired handle, even after a late completion**.
Represent device generation, lease identity and request identity explicitly. Include reuse of the same slot after cancellation.
Prove that the initial state satisfies the law. Prove preservation for one event. Fold that result over arbitrary finite traces.
Require a live request with a successful completion to produce a usable command. A planner that always refuses must fail.

Example trace: request A, cancel A, reuse its slot for B, finish A, finish B, lose the device, receive a duplicate completion.
Only B may publish, and only before loss. A late result must never release B.

Use a pinned [Bend 2 toolchain](https://github.com/bendlang/bend/blob/v2.0.41/guide/GUIDE.md) for this comparison.
Keep the reviewed specification in `LAWS.bend`. Import the actual decision function in the proof.
Run `bend PROOF.bend --verdict` for the second check. Export the implementation with `-o` and an `.mjs` output path.
Replay the same traces through the emitted module and the host. Reject drift in generated files.
Remove the generation check in a test copy. Require a failing proof or counterexample for the stale completion.

A Bend model alone proves no claim about handwritten JavaScript. The kernel does not validate the browser, emitted code or driver timing.
If the emitted function wins, remove the duplicate JS reducer. Otherwise keep the model only with a conformance test.
If Rust wins, assess [Anneal's supported subset](https://github.com/google/anneal/blob/main/docs/alpha.md) against the actual target before claiming proof coverage.

## Lessons to carry forward

The numbers identify the source rules for maintainers. The checks below are the contract. Public CI needs no private registry.

| Source | Apply here | Test that can reject the change |
| --- | --- | --- |
| Coding 558, 715 | Isolate the suspected cost before changing the stack. | Compare native, cold, already linked and specialized text at identical framing. |
| Coding 628, 629; site 681 | Never make a reader wait for a decorative effect. | Delay or reject compilation during a click. The route and native content must advance. |
| Coding 687, 634; site 729, 731 | Give each fact one owner. Record state before waiting. | Resize during opening. Swap routes before completion. Check the current size and owner. |
| Coding 707–710 | Keep browser access in the host and bindings in entry shaders. | Extend [lint cases](lint.md) with valid and invalid modules. Check implicit binding reads separately. |
| Coding 532, 626; site 547 | Generate both backends from one source. Keep integer hashes. | Check blur row order, transparency and colour over both light and dark backgrounds. |
| Coding 632 | Budget each item and submit compatible tiles together. | Mix slow and fast effects. Check pass counts, quality levels and suspect timestamps. |
| Coding 151, 494, 496, 519, 526, 527 | Pin proof tools and protect the law from implementation changes. | Break retirement on purpose. Check the counterexample and replay it in the browser. |
| Coding 330, 453; site 490 | Preserve vgpu and Pretext. Require a clear owner across language boundaries. | Release a client during preparation. Check that its neighbour still renders. |

Do not restore the historical Three.js fallback. The WebGL2 backend now uses generated GLSL.
Do not generalize a host-specific framework rule to every Folly consumer.
Treat the loader, frame budget and proof checker as separate checks. None can certify the others.

## Order of work and release gates

### 1. Establish the cost before writing a replacement

Add a repeatable Firefox walk beside the [Chromium comparison](../scripts/gpu_compare.js).
Serve the archived build and candidate from loopback with the same content, fonts, viewport, scale and motion settings.
Use dedicated test hosts or isolated boots for driver changes. Never swap kernel drivers on a running shared host.

Run each control with a fresh profile and shader cache. Repeat with the same profile and cache after restart.
Also reuse the old release's cache across a same-origin upgrade. Record browser, driver, adapter, requested backend and actual backend.
Test WebGPU enabled, disabled and refused. Label software devices separately. A fallback is not a WebGPU pass.

1. Load the page and scroll immediately. Repeat after idle time. Include a direct jump and a fast fling.
2. Wait for the counter and phrase to change automatically. Leave the footer and return. Check the actual pixels and position.
3. Repeat with native text alone, then with the unchanged program ready before the scroll. Include preparation time in the trace.
4. Compare a Whisper-only entry with the universal entry. Run the same comparison with the order reversed.
5. Record frame gaps and input delay by phase. Record blocking calls, pending requests, memory, device loss and the first successful copy.

If the stall remains with a ready program, isolate capture, layout, upload and presentation before expanding the rewrite.
If only the wait moves, reject the change. A faster scroll cannot excuse a frozen startup.
Keep failed walks and timeouts in the results. Report them separately from crashes.

### 2. Prove the smallest complete change

Implement Whisper from the planner through both backends. Keep identical source text, frame time and colour inputs for picture comparisons.
Exercise a mixed atlas, stale capture, a transition and a panel before widening coverage.
Compare the universal path and the new path in separate builds. Do not install two renderers on the same page.

Proposed acceptance limits for the first review:

- Run at least five cold and five warm walks per hardware backend. Publish the median and worst result for each phase.
- Reject any reproducible main-thread wait of 50 ms or more for text compilation during interaction.
- Require a smaller worst cold scroll gap than the tag. Reject a new startup or rotation stall against the same control.
- Require no missing or duplicate ink, stale frames, lost clicks, unexpected device opens or extra passes for a compatible batch.
- Track bytes, peak memory and steady frame cost. Require review of any regression before adding more variants.

### 3. Check the package and its consumer

Run the [repository checks](lint.md). Extend `bun run check:text-shader` to validate every generated entry.
Require that check before merging the first variant.
The [current workflow](../.github/workflows/glsl.yml) checks pull requests and selected branches. Add `next` to push checks before runtime work.
Use `bun run gpu:compare --before archive/pre-next --executable "$CHROME_PATH"` for the software WebGL2 comparison.
Use the [hardware checks](../README.md#checks-for-a-change-to-the-gpu-text-runtime) for shared scenes, loss, disposal and both motion modes.

In a separate site checkout, pin the candidate commit and update its lockfile together.
Check all imports, including tests that bypass the package exports. Move those tests to public behaviour before removing internal paths.
Run `bun run check` and `bun run laws:check`. Build the site with the candidate.
Run `bun run gpu:check` and `bun run gpu:resize-check` against that build.

- Check initial load, route swaps, back and forward navigation, a mismatched build, and repeated footer hydration.
- Check `?gpu=off` before the first adapter request. Confirm that `?gpu=auto` restores selection in that tab.
- Preserve host shader modules, custom openers, visit events and the loading overlay's exclusion of text preparation.
- Exercise hidden tabs, nested clips, rapid resize, font changes and cancellation during a warm request.
- Confirm that device loss restores native content for the visit. Do not count a new document as recovery in the old one.

### 4. Cut over once

Expand only the families that pass these checks. Compare the full effect catalogue with the tag before deleting the old selector.
Keep one production path and one public API. Remove temporary selectors, obsolete generated files and superseded pools in the same change.
Publish the package commit before changing the site pin. Record both revisions and the browser results in the release review.
If a release fails, restore the previous site release with its matching assets. Restore its exact Folly pin and lockfile for the next build.
Leave the archive tag fixed.
