# Scripts of Folly

Collection of text and overlay effects for digital books and novels.

See the [development roadmap](docs/next_plan.md#development-roadmap) for the proposed work on `next` and the checks before release.
The [book engine design](docs/next_plan.md#book-engine) describes how Folly can play interactive stories.

## Play a book on `next`

The example uses a native Rust compiler and a WebAssembly reader.
The compiler writes one JSON file per chapter. The reader starts at the saved passage or the first passage.
The browser displays the text and the Previous and Next buttons.
The existing effects API does not require Rust or WebAssembly.

Use Bun 1.4.4 and Rust 1.95 or later. Install the matching version of the binding generator.

```sh
bun install --frozen-lockfile
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.121 --locked
bun run book:build
```

Serve `dist/book/` over HTTP. Use the MIME type `application/wasm` for the WASM file.
Open `index.html` to read [the first chapter](examples/book/shore.md) and [the letter](examples/book/letter.md).
Touch the water. Break the seal. Close the page, open it again and return to the shore.
The question now whispers. The browser keeps your place and discoveries on this device.
If the reader cannot use a bookmark, it leaves the bookmark unchanged.
Add `?gpu=off` to use native text only.
To share a tab preference, set `data-gpu-off-key` on the `html` element of both pages.
The reader stores `1` under this key in session storage. Add `?gpu=auto` to remove it.
Run `CHROME_PATH=/path/to/chromium bun run book:check` to check both modes with the sample.
Set `BOOK_BACKEND` to `webgpu` or `webgl2` for a hardware check on Linux.
Set `BOOK_URL` to a published sample URL with a final slash to check that release.

Use a level-two heading for each passage. End the heading with a unique ID such as `{#shore}`.
Start the ID with a lowercase ASCII letter. Use only lowercase ASCII letters, digits and hyphens in the ID.
Separate paragraphs with blank lines. Use `{{fx:whisper}}stay.{{/fx}}` for a Whisper run.
Use any of the 23 [text effect names](src/js/contract.js). Join names with `+` for a stack, as in `{{fx:glow+float}}light{{/fx}}`.
Do not repeat a name, nest markers or combine Rainbow with Gradient or Shake with Float.
Use baked and reactive water on their own.

- `{{fx:rift!letter}}seal{{/fx}}` gives the reader a button. Select it to discover the fact `letter`. The button becomes plain text.
- `{{fx:whisper?letter}}Are you there?{{/fx}}` keeps the text plain until the reader discovers the letter.
- `{{fx:plain?letter}}Dear me,{{/fx}}` hides the text until that discovery.

Use the passage ID rules for fact names. Each fact needs a discovery in the book.
Keep the book ID, passage IDs and fact names stable when you change the prose.

Run `FOLLY_BOOK_ID=my-book bun run book:build one.md two.md` to build your own book.
The order of the files sets the chapter order. Use a unique passage ID across all chapters.
The build checks references with the WASM reader. It writes the chapter list to `book.json`.
Use `FOLLY_BOOK_OUT` to select another output directory. Use a separate directory for each release.
To update only the text, run the compiler separately. Replace `chapter.json` only after the command succeeds.

```sh
cargo run --locked --release -p folly-compiler -- chapter.md > chapter.new.json && mv chapter.new.json dist/book/chapter.json
```

To embed the reader, import `mount_reader` from `scripts-of-folly/book` and load the Folly styles.
Initialize the generated `folly.js` module. Pass the chapter JSON string to `new Reader(json)`.
For a book, replace the file names in `book.chapters` with the parsed chapters. Call `Reader.from_book(JSON.stringify(book))` instead.
Call `reader.restore(save)` before you mount the reader. The method rejects invalid saves without changing the reader.
Call `mount_reader(root, reader, { gpu: true, on_change })` with a dedicated element.
Use the optional `on_change(view)` callback to store `reader.save()` after a turn or discovery.
If the page already installs GPU effects on that element, use `gpu: false` to avoid a second controller.
Call `dispose()` on the returned view before you call `reader.free()`.
See [the browser entry](examples/book/main.js) for an example.

### Water in a chapter

- `{{fx:drown}}sink{{/fx}}` computes the water as the text moves.
- `{{fx:drown:baked}}sea{{/fx}}` plays a loop from the water bank.
- `{{fx:drown:reactive}}touch{{/fx}}` also starts a wave when the reader taps the word or presses Enter or Space.

The wave crosses nearby baked and reactive words in the passage. The latest tap replaces the previous wave within reach.
Reduced motion keeps a still picture. With GPU effects off, the text stays readable.

The build writes `water.bin` beside the reader. The browser requests it only for visible or nearby words that need the bank.
If you embed the reader, pass `water_url` to `mount_reader` when the file is outside the page directory.
The bank holds eight loops. A passage uses each loop once before it repeats a loop.
The passage ID and the order of water words keep the selection stable across visits and changes to the layout.

### Stress the reader

Open `stress.html` in the same build. Choose a text effect or select Mixed to cycle through all 23 effects. Select 1 to 128 voices.
Each word uses a separate effect span. For example, open `stress.html?effect=rift&voices=128` to start with 128 Rifts.
The page generates two passages in memory and sends them through the WASM reader.
Use the Drown menu to compare the general program, the dedicated procedural program, the bank and the reactive bank.
Open `stress.html?effect=drown:reactive&voices=128` to try the wave at full load.
Use **Turn 8 times** to replace the passage every 450 ms. Use **Stop** to release the reader and keep the last sample.

**GPU ready** counts successful presentations against the words that need the GPU.
**Native** includes fixed typography, pending words and fallback text. **In view** counts all words in the viewport below the controls.
**Scaled down** counts ready words below full quality. The browser frame rate can stay high while Folly reduces effect quality.
**Worst gap** includes startup for the selected load. It excludes time in a hidden tab.

## Text and overlay effects

The Drown shader uses white water with light text and black water with dark text.
This default follows the page ink for dark and light themes.
Explicit effect colors keep their colored water and pale blue highlights.

Scene compositions and GPU text effects share one animation callback, budget, and device per document.
The text runtime packs visible effects into an atlas for each render scale.
It copies each tile to a small canvas inside its target.
These canvases follow document scrolling, nested scrolling, fixed elements, and sticky elements between shader frames.
DOM ancestors apply clipping to the canvases.

The effect FPS setting limits rendering and canvas copies, including during scrolling.
Copies use `drawImage` without CPU pixel readback.
Copy cost increases with the visible effect area.
The runtime removes each canvas when its effect ends.
Reduced motion uses a settled frame.

Three fixed Cadence treatments use native text. Each of the 20 other text effects has its own WGSL program.
Mixed GPU stacks use the general program. Panels, transitions and the water bank have separate programs.
The browser loads a program on first use.
All text programs share the device, atlas and limit for spare draws.
On WebGPU, vgpu runs the WGSL.
vgpu 0.6 takes only prepared shaders (ShaderSource v2).
`prepareShader()` from `@vgpu/wgsl/prepare` prepares each shader at build time, so a page never loads the WGSL parser.
Without WebGPU, the WebGL2 leg in `src/webgl2/` runs the same shader.
Naga converts the WGSL to GLSL for this leg.

After a change to a shader, run `bun run glsl:build` and commit the `wgsl.generated.js` and `glsl.generated.js` files.
This needs naga-cli 30.0.1 on PATH: `cargo install naga-cli --version 30.0.1`.
`bun run glsl:check` fails when a generated file does not match its WGSL.
After a change to `src/terminal/terminal.wgsl`, run `bun run build:terminal-shader`; `bun run check:terminal-shader` fails when `terminal_shader.js` does not match.
Both terminal scripts validate the shader on a WebGPU device.

The WebGL2 leg mirrors the part of the vgpu API that Folly and its host pages use.
Import it from `scripts-of-folly/webgl2`.
Pair each prepared shader (a `.wgsl` import through the vgpu loader) with its GLSL through `shader_module()`.
It returns the shader itself and keeps the GLSL for the WebGL2 leg.
A host can pass `open_gpu(kind, request)` to the first text install or scene composition.
Later clients use that page device. Disposing one client leaves the others running.
A failed text effect keeps its native ink. A failed composition clears its output.
Other effects keep drawing. Loss of either device returns all text to native CSS and clears all compositions.

Import `shared_gpu` and `gpu_lifecycle` from `scripts-of-folly/gpu` to share a document's renderer with Folly.
A custom opener calls `shared_gpu(document, start, { signal, persistent })`.
The first `start(signal)` returns `{ kind, api, gpu }` or a promise for it.
It runs inside admission: do not queue another open there.
`open_webgpu(api, signal, options)` opens a WebGPU device with timestamps when supported.
Later effects use the same device or WebGL2 context, even across route changes.

Each caller receives its own `{ kind, api, gpu }` lease.
Use its `api` for allocations and frames, and `gpu.queue` for `writeTexture` and `copyExternalImageToTexture` uploads.
Call `gpu.dispose()` when the effect leaves.
It releases that effect's resources, not the shared device.
Use `gpu.onError` and `await gpu.settled()` for local failures and `gpu.lost` for device loss.

Use `const lifecycle = gpu_lifecycle(document)` for route and frame scheduling.
`lifecycle.requestFrame(callback)` and `lifecycle.cancelFrame(id)` share one browser tick.
When the router commits a change, `lifecycle.swap(replace)` cancels pending route requests and calls `replace()` synchronously.
Use `persistent: true` for clients that span routes, and `signal` to cancel an individual request.
If the last waiter leaves before the device arrives, Folly closes the late device.
`lifecycle.stop(error)` closes all leases and the device, then blocks further opens for that document.

The text effect CSS sets layout and fonts only.
The GPU draws all colour, glow, shadow, and motion.
Without a GPU, the text shows as plain text.
The runtime sends `folly:gpu-settled` on the document when all the effects are prepared.
Keep native text visible during preparation. Folly switches each effect to its canvas only after its first successful draw.

Active compositions and visible text effects share half of each frame on the GPU by default.
Each effect gets a part of that time in proportion to its share.
An effect over its part steps down: a lower render scale, then a lower frame rate, then a still.
The budget checks the sum of all GPU timestamps against the time between consecutive frames.
If the sum exceeds that time, the budget ignores timestamps for the rest of the session.
On WebGL2, a fence measures the time until the GPU finishes the submissions.
The budget checks the fence between tasks without waiting in the draw loop.
Without either measurement, the budget compares frame gaps with the target interval.
Repeated misses lower the most expensive share. Three seconds at the target rate permit one step up.
`install_gpu_effects()` returns `budget`.
`budget.report()` shows the measurement source, the last fence time, and each visible effect's level and share.
Only checked timestamps give a cost for an individual effect.
`budget.tune({ frame_share, shares })` changes the numbers while the page runs.

See [Scene layers](src/scene/README.md#composed-rendering) for composition demand, shares, levels, and explicit draws.
A resting composition takes no share and submits no GPU work.

The shared clock covers text captures and registered compositions, not every use of animation frames:

- DOM hydration batches marker and style changes without a GPU.
- Pretext shader transitions keep their abortable playback clock and stage device.
- The terminal owns a WebGPU device for glyph storage buffers and falls back to static output.
- Page transitions synchronize the CSS reveal with a host painter or a 2D ring, even without a GPU.
- Vision owns the banner image, visibility clock, renderer, and image fallback.

These independent APIs do not register scene compositions. A repository-wide frame or device ownership rule would reject them.

See [Lint checks](docs/lint.md) for the JavaScript rules, the WGSL check, and the rule tests.

## Checks for a change to the GPU text runtime

Run `bun run test` for the JavaScript tests.
Run `cargo test --locked --workspace` for the chapter compiler and runtime tests.
Run `bun run check:text-shader` to validate all text programs on a WebGPU device.

Run `bun run gpu:whisper --before archive/pre-next --executable "$CHROME_PATH" --out dist/walks` to compare first use.
This compares native text, cold and ready general programs, and cold Whisper in separate profiles.
The default Chromium run uses software WebGL2. Add `--backend webgl2` or `--backend webgpu` to request native Vulkan on Chromium.
Use `--firefox /path/to/firefox` instead of `--executable` for Firefox. The report shows the actual backend.
Use `--reverse` to reverse the order. Compare the startup and scroll gaps together.

Run `bun run gpu:compare --catalogue --executable "$CHROME_PATH"` to compare the catalogue with `archive/pre-next`.
Add `--backend webgpu` or `--backend webgl2` for a hardware check on Linux.

Run `bun run gpu:compare --before <revision>` to compare this tree with an earlier commit in a real browser.
The script builds one test page from each tree.
It does the same steps on each page: text changes, style changes, new and removed effects, a lost GPU, `refresh()`, and `dispose()`.
After each step it compares the state and the picture of each effect.

Give the script a browser.
`--executable <path>` starts a Chromium browser with software WebGL2.
`--browser <url>` uses a browser that already runs, for example one with WebGPU on another machine.
That browser must load the page from its own `127.0.0.1`, so forward port 4399 to it.

`--stale <rounds>` counts the captures that are out of date after a late style change.
`--bench <rounds>` gives the time of a full recapture and the longest gap between two frames.
The head of `scripts/gpu_compare.js` lists all options.
`bun run gpu:compare --shared <directory> --executable <path>` checks a mixed page on hardware WebGPU and WebGL2.
It checks visible screenshots, accepted budget levels, device counts, and recovery after forced loss.

## Page transitions

Import page transitions from `scripts-of-folly/transitions`.
A transition grows one ring of ink from the clicked link, and the new page shows inside the ring.

```js
import { create_page_transition } from "scripts-of-folly/transitions";

const transition = create_page_transition({ mode: () => "ink" });
await transition.run(() => apply_new_state(), { origin: [0.5, 0.35] });
```

The mode can be `ink`, `fade`, or `off`.
The `ink` mode uses the View Transitions API.
The browser keeps a picture of the old page, and the ring clips the live new page over it.
The ring is a band of ink, and the clip line of the new page runs through its middle.
The ring takes `ring_ms` (1600 ms by default).
`ring_width(view_width, view_height)` gives half the band in CSS pixels.
The `fade` mode cross-fades the two pages in `fade_ms` (600 ms by default).
Reduced motion, and a browser without View Transitions, always use `off`.

A host can draw the band with its own look.
Pass `open_painter(canvas)`, which resolves to `{ draw(frame), dispose() }`.
The frame holds `x`, `y`, `radius`, `width`, `progress`, `seconds`, `view_width`, and `view_height`, in CSS pixels.
`draw` must cover the line with opaque ink and stay within `width * 2` of the line.
`warm()` opens the painter before the first transition.
A transition never waits for the painter.
Until the painter is open, and after it fails, the ring is a soft band on a 2D canvas.
The 2D band uses the text colour of `document.body` by default.
Pass `colors: () => colors_of(element)` to use the element that holds the reading text.
`folly:transition-started` tells which surface drew the ring: `detail.painter` is `host` or `soft`.

`run(change, { origin })` starts a view transition and calls `change` once.
If the host already started one, call `join(viewTransition, { origin })` during its update instead.
The host still owns the page change. In `off` mode, `run` calls `change` directly and `join` skips the animation.
Both promises settle when the update and transition finish, and reject if the update fails.
Do not await `join` inside the update callback: the browser needs the callback to return before it can paint.

`origin` is a pair of viewport fractions measured from the top left.
For a slow request, call `lead(origin)` before the browser captures the old page.
The drop grows at that point and the next ink `run` or `join` continues from it, overriding the supplied origin.
Call `end_lead()` if the request ends without an update.
After joining, the host can call `viewTransition.skipTransition()` to stop the animation without cancelling the update.
A new `lead`, `run`, or `join` interrupts the previous transition.
`dispose()` stops painting and releases the canvases and host painter.
The page stays clickable during the ring.
The transition sends `folly:transition-started` and `folly:transition-finished` on the document.
A host can give a fixed element its own `view-transition-name` to keep it above the ring.

The Pretext sentence transitions are at `scripts-of-folly/pretext/transitions`.
Pass an `AbortSignal` as `signal` to `transition_pretext_content()` to stop playback when leaving a page.
A stopped transition resolves to `false` and keeps whichever sentence is on screen.
The `effect` option is `dust`, `fog`, or `crumble`.
`crumble` breaks the text into small squares of its ink.
Set `travel: [x, y]` in CSS pixels to make the crumbs flow that distance in that direction.
Without `travel`, each crumb drifts in its own direction until it is gone.
Set `well: [x, y]` to make the crumbs fall into one point.
The point is in CSS pixels from the top left of the root.
The nearest crumbs fall first, each crumb starts slowly, and it is gone at the well.
`well` has priority over `travel`.
The crumbs do not go out of an ancestor that clips its overflow.
A transition never waits for its shader.
Until the shader is open, a transition plays a native animation and opens the shader for the next one.
Call `warm_pretext_transitions()` to open the shader before the first transition.
A host with its own GPU seam passes it as `open_gpu` to `warm_pretext_transitions()` and `transition_pretext_content()`.
One shader transition plays at a time in a document; a second one plays the native animation.
