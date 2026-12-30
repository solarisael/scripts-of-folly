# Text shaders

[Manual](README.md) · [Effect catalogue](effects.md) · [Rendering](rendering.md) · [Performance checks](performance.md)

Edit the WGSL source, not the generated modules. Start in [the program assembler](../src/gpu/wgsl.js).
It defines the bindings and the short effects. The [effect modules](../src/gpu/effects/) define the longer treatments.
For example, change the speed of a breath in [Whisper](../src/gpu/effects/whisper.wgsl.js).
Change the order of Whisper and Veil in the [paint order](../src/gpu/paint_order.js), not in the author's marker.

## How Folly selects a program

The [registry](../src/gpu/registry.js) excludes `cadence`, `cadence_soft` and `cadence_childlike` from GPU work.
They set type in CSS. The [target resolver](../src/gpu/targets.js) includes GPU text effects from ancestors.
It takes each name once. The closest element that names the effect supplies its settings.
A panel decorates its own box. Its children do not inherit the panel effect.

The [manifest](../src/gpu/shader_manifest.js) defines 26 program keys. The [backend](../src/gpu/backend.js) counts GPU names, not words or marker tokens.
An [ordered sequence](ordered-effects.md) reuses the same programs for each group. `image_blur` filters a group image.
For a sequence with several groups, `image_mix` blends the original letters with the finished image as the effects appear.

| Input | Program | Reason |
| --- | --- | --- |
| `cadence_soft` alone | None | Native type needs no shader. |
| `whisper` alone, or `cadence_soft` with `whisper` | `whisper` | One GPU effect selects its own stages. Each of the 20 GPU text effects has a program. |
| `whisper` with `glow` | `general` | A mixed draw needs several sets of stages. Folly does not build a program for each combination. |
| `drown` alone | `drown` | The shader computes the water field. The reader's `general_drown: true` option selects `general` for comparison. |
| `drown:baked` or `drown:reactive` in the GPU reader | `water` | A texture supplies the field. Both forms use the same shader. |
| `skill_popup` alone | `panel` | The shader draws a border and central light, not the panel text. |
| A Pretext shader transition | `transition` | The transition owns the quad and bypasses the text stages. |

`program_key()` checks transitions first. For other draws, a name count other than one selects `general` before the panel and water checks.
The [reader](../src/book/reader.js) passes banked water as one `drown` name with separate water data.
The [book material rules](../crates/folly-core/src/lib.rs) exclude banked water from stacks.

## How the stages fit together

The [paint order](../src/gpu/paint_order.js) lists every stage by name: `MOTION_ORDER`, then `PAINT_ORDER`. No other file decides the order.
At build time, `ink_program(key)` walks both lists. It keeps the shared stages and every stage of a matching effect. `general` keeps all stages.
Each stage supplies the WGSL parts it needs. A program includes each part once.
The assembler rejects a key without a stage, a stage that the lists do not name, and a name without a stage.
The assembler builds `water`, `transition`, `image_blur` and `image_mix` separately.

An effect can have more than one stage. For example, Glitch moves the sample coordinates and later adds two displaced colors.
Rift lays down pigment in `rift:plume` and changes the letter color in `rift:core`. Chroma paints between them.
Drown bends the sample coordinates in `drown:motion`, before the ink lookup, and shades the result later.
Keep both parts when you change one of these effects.

### Inputs

The [backend](../src/gpu/backend.js) fills group 0. The table excludes the two image programs, which have their own bindings.
The [slot map](../src/gpu/effect_slots.js) indexes two arrays of 21 rows.
Slot order is not paint order. A new capture clears the unused rows. `effect_active(slot)` requires positive intensity.

| Binding | Value | Meaning |
| --- | --- | --- |
| 0 | `frame` | Draw area width and height in CSS pixels, time in seconds, device pixel ratio. |
| 1, 2 | `rect`, `clip` | Left, top, width, height for the quad. Left, top, right, bottom for the clip. |
| 3 | `surface` | Capture width, height and font size in CSS pixels. Input kind: `0` for letters, `1` for a panel, `2` for an earlier group image. |
| 4 | `base` | Ink RGB and the [engine](engine.md) value `awake`. At `0` the shader shows the original letters. At `1` it shows the full effect. |
| 5 | `settings[slot]` | Intensity, motion, speed and font size. |
| 6 | `colors[slot]` | Accent RGB. The fourth value flags a Rift color override. It does not set opacity. |
| 7, 8, 10 | `glyph`, `glyph_sampler`, `soft_glyph` | Sharp ink, linear sampler and soft coverage masks. |
| 9, 11 | `transition`, `travel` | Pretext controls and the travel vector or destination. Only the transition uses these bindings. |
| 12, 13, 14 | `water_bank`, `variation`, `ripple` | Water field, loop selection and live drop. Only `water` uses these bindings. |

[Parameter resolution](../src/gpu/parameters.js) reads the effect setting before the marker setting.
It applies `--site_fx_glow_mult` to intensity and `--site_fx_motion_mult` to both motion and speed.
`--site_fx_NAME_max_intensity` takes precedence over `--site_fx_max_intensity`, where `NAME` is the effect name.
For color, the order is effect, marker, `--site_fx_color`, then `--site_style_accent` or `currentColor`.
The shader's `effect_color()` uses the base ink if all three accent channels are at most `0.0001`.
This includes pure black. Rift also checks its override flag before it replaces its own palette.

### From quad to ink

1. `vs_main` draws two triangles from six vertices. It converts the CSS rectangle to clip space and reverses the vertical axis.
2. `text_motion` changes the texture coordinates at the corners. The GPU interpolates the result across the quad. The rectangle stays in place.
3. `fs_main` returns transparent black outside `clip`. Procedural Drown can now bend each pixel independently.
4. `sample_ink` reads the glyph. It starts with a transparent background, the sampled RGB, a core multiplier of `1` and the sampled alpha.
5. The enabled stages add layers behind the letters or change the core. Blur replaces the core mask. It does not blur every layer.
6. The shader multiplies the core mask by the core multiplier. Flicker can dim that result. The shader puts the core over the background. A panel can add light after this step.

For example, Flicker dims the letters but does not turn off a Glow behind them.
A later stage that replaces the core color can cover an earlier tint.

### Shared math

Maths that reads no binding lives in [src/core/](../src/core/) as plain `.wgsl` modules. A shader takes it with a WGSL `import`, and the build leaves out what it does not use.
Text programs, Vision and Terminal can all import it. A change there can move every shader that imports it, so compare the pictures of all of them.
Share a function only when its body is the same. A shared name proves nothing.
[Ink helpers](../src/gpu/ink.wgsl.js) read the bindings of a text program. They keep geometry, coverage and color separate.

- **Distance:** `uv` runs from 0 to 1. `css_to_uv()` divides a CSS offset by the capture size. Multiply an offset in em by `surface.z` first. This keeps a ring proportional to the type.
- **Coverage:** `soft_mask()` converts the requested radius to CSS pixels. It interpolates between the neighboring [blur radii](../src/gpu/blur_levels.js): 0, 2, 5, 12 and 28. Radius 0 reads sharp alpha. A request beyond 28 uses the widest mask. A sample outside the capture returns zero.
- **Compositing:** `over_straight()` uses straight RGB, not premultiplied. For source alpha `a` and lower alpha `b`, the result has alpha `A = a + b * (1 - a)`. The RGB result is `(source * a + lower * b * (1 - a)) / max(A, 0.00001)`. The function clamps both input alphas.
- **Texture:** `ink_simplex()` evaluates four corners of a 3D simplex. An integer hash selects a gradient at each corner. `ink_fbm()` combines three samples at frequencies 1, 2 and 4, with weights 1, 0.5 and 0.25. It divides by 1.75. The third coordinate can move the field through time.
- **Stable variation:** `hash21()` rounds the input to a 1/64 grid and uses an integer PCG hash. A sine hash can turn a small rounding difference between WebGPU and WebGL2 into a different phase.
- **Page contrast:** Many effects estimate a dark page from light ink with `dark_page(base.rgb)`. They do not sample the page background.

The [frame loop](../src/gpu/frame_loop.js) supplies time in seconds. Reduced motion sets it to zero.
The [runtime](../src/gpu/runtime.js) treats Blur, Chroma, Gradient, Rainbow and the panel as static. A moving stage makes a mixed stack move.

## How the math changes the look

All periods below assume speed `1`. The [short stages](../src/gpu/wgsl.js) and the linked modules use the same ink model.

| Treatment | Construction and purpose |
| --- | --- |
| [Glow](../src/gpu/effects/glow.wgsl.js) | Three masks spread light from the strokes. A 4.2-second sine changes the outer light. A displaced outer sample makes heat rise. On paper, an ink-colored accent shifts toward amber. |
| [Neon](../src/gpu/effects/neon.wgsl.js) | Raising coverage to `1.6` pulls the halo close to the tube. A reflected sample below the baseline fades within 1 em. The core brightens toward white on dark pages. |
| [Shadow](../src/gpu/effects/shadow.wgsl.js) | Three samples get softer with distance along a 45-degree ray. The ray swings over nine seconds. The far samples flatten toward the baseline on short lines. |
| Rift | Two noise fields bend a rounded boundary based on `(abs(x)^3 + abs(y)^3)^(1/3)`. Dense ink, a wash and mist soften its edge. Pigment of at least `0.5` switches the letter contrast. |
| Chroma and Glitch | Two colored masks sit on opposite sides of the core. Chroma offsets them by `0.05 em × intensity`. Glitch uses `0.04 em × intensity` and five stepped positions over 1.05 seconds. |
| Gradient and Rainbow | Gradient blends across `uv.x` from slightly lighter base ink to the accent mix. Rainbow uses three cosine waves a third of a turn apart. Neither reads time. |
| Blur and Flicker | Blur requests a mask radius of `max(DPR, 1) × (1 + 2 × intensity)`. Flicker uses unequal linear fades over 1.8 seconds. Motion sets their depth. |
| [Aura](../src/gpu/effects/aura.wgsl.js) | A narrow band of blurred coverage outlines the word. The field moves behind it. A separate mask keeps rising specks away from the letters so they do not look like punctuation. |
| [Etch](../src/gpu/effects/etch.wgsl.js) | Differences between neighboring coverage samples form opposing dark and light edges. Grain and a shaded floor make the letters look cut into stone. The light can swing by 10 degrees over 24 seconds. |
| [Sigil Pulse](../src/gpu/effects/sigil_pulse.wgsl.js) | A fast flash and a half-sine lift share a 2.4-second cycle. Two expanding contours start half a cycle apart. The weaker one trails the first. A clearance mask protects the gaps in the letters. |
| [Veil](../src/gpu/effects/veil.wgsl.js) | Noise controls frost thickness. A diagonal streak crosses in 11 seconds. A minimum core multiplier of `0.72` on paper or `0.6` on dark pages preserves the letter shapes. |
| [Cadence Oracular](../src/gpu/effects/cadence_oracular.wgsl.js) | A Gaussian beam travels for six seconds, rests for 1.5, returns in 3.5 and rests for one. Samples below the rising wisps tie the smoke to the inscription. |
| Wiggle, Float and Shake | Wiggle interpolates a small tilt and vertical shift over 1.3 seconds. Float follows a half sine over 2.8 seconds. Shake steps through four offsets over 0.7 seconds. |
| Panel and [Pretext](../src/gpu/transition_wgsl.js) | The panel uses distance from the edges and center. Pretext instead reads transition progress. Crumble can expand the quad to contain the travel path or well. See [Transitions](transitions.md). |

## Whisper: one breath across a phrase

[Whisper](../src/gpu/effects/whisper.wgsl.js) keeps the sharp strokes in place. It changes their opacity and builds fog behind them.
The reader sees a short interval of clear type move through a longer interval of faint type.
The [CSS](../src/css/text.css) supplies italics and letter spacing before the shader runs.

### Locate the breath

`whisper_shade()` removes the 64 CSS pixels of horizontal padding on each side from the phrase coordinate.
The left edge of the phrase is `x = 0`. The right edge is `x = 1`.
For time `t`, speed `s` and motion `m`, the shader uses these values:

```text
reach   = clamp((m - 0.2) / 0.8, 0, 1.5)
seconds = 5 × fract(t × s / 5)
center  = -0.25 + 1.5 × seconds / 1.6
d       = x - center
band    = exp(-(d / 0.11)²)
wake    = exp(d / 0.28) if d < 0, otherwise 0
```

The center travels from `-0.25` to `1.25` in 1.6 seconds at normal speed. It passes the midpoint at 0.8 seconds.
It continues past the right edge until the five-second cycle starts again. Only the trailing side has a wake.
At motion `0.2`, the clearing stops. The separate fog noise can still change with time.

### Clear the type and leave mist

1. The resting multiplier starts at `0.62 - 0.2125 × (intensity - 1)`. The shader limits it to `0.42` through `0.92`. Three-octave noise varies it across the phrase. A final floor goes from `0.4` to `0.37` as intensity rises from 1 to 2.
2. The clearing amount is `clamp(reach × (band + 0.25 × wake), 0, 1)`. It blends the resting multiplier toward `0.95`. The shader multiplies the incoming core alpha by this result.
3. Simplex noise moves the fog sample sideways. Two masks use radii of `0.6 em` and `0.3 em`, each scaled by `0.8 + 0.2 × intensity`. Raising coverage to `0.6` lifts the weak signal from thin strokes.
4. The fog color starts halfway between the ink and an estimated page color. It moves a quarter of the way toward the accent. A second noise field varies condensation from `0.25` to `1.2`.
5. The fog uses `band + 0.6 × wake` instead of the clearing's `0.25` wake weight. It can double in strength during the breath. The far and near layers use gains of `0.12` and `0.22`. The stronger wake lets mist linger after the letters clear.

## Drown: keep the type live

[The Drown module](../src/gpu/effects/drown.wgsl.js) shares `DROWN_INK_WGSL` between procedural and banked water.
The bank stores motion and light, not pictures of words. Both paths still sample the current glyph, tint it and move it through depth.

### Shared depth and ink

`drown_state()` computes `live = clamp((motion - 0.2) / 0.8, 0, 1.5)`.
At motion `0.2`, the ambient field holds still. The sink starts only above `0.4`.
Its strength reaches the full cycle at `0.55`:

```text
sink = smoothstep(0.4, 0.55, motion) × (0.5 - 0.5 × cos(2π × time × speed / 7))
```

At normal speed the word reaches the bottom at 3.5 seconds and returns at seven seconds.
`drown_refract()` limits the bend vector to `0.07 em` to keep thin strokes intact.
It then adds a downward shift of `0.05 em × sink × min(motion, 1.5)`.
The shader subtracts the offset from the lookup coordinate. Reading from above draws the letter lower.

`drown_ink()` puts a soft copy under the sharp one. Its blur radius in em is `(0.03 × intensity + 0.01) × (1 + 0.35 × sink)`.
A separate `0.4 em` soft mask confines crest light to the word's vicinity.
The core multiplier never falls below `0.6` in this stage. A passing highlight can restore it to `1` on a dark page.

When the accent matches the ink, water follows the contrast estimate: black with dark letters, white with light letters.
An RGB distance from `0.02` to `0.08` blends into colored water and pale blue highlights.
This calculation uses the resolved accent, not a test for a color token in the manuscript.

### Procedural water: `drown` and `general`

`drown_motion()` works in em from the center of the capture. It adds three expanding drops to a slow two-axis noise field.
The drops share a 3.6-second cycle. Their phases differ by one third. A hash of size, lane and cycle selects each landing inside the phrase.

For drop phase `p`, the radius runs from `0.12` to `2.4 em` with travel `1 - (1 - p)²`.
For signed distance `d` from the ring, `sin(16.5 × d) × exp(-(d / 0.25)²)` gives a crest and trough.
The ring starts quickly, slows and fades. The shader sums the radial pushes but keeps the strongest crest.
It scales the pushes by `0.045 × live × clamp(intensity, 0.5, 1.5)` and the slow sway by `0.015 × live`.

After refraction, `drown_shade()` evaluates crest light only near the word.
On covered pixels it takes the brighter of two moving simplex samples. `smoothstep(0.55, 0.85, light)` isolates small highlights, or caustics.
The shader passes those highlights and the crest to `drown_ink()`.

### Banked water: `drown:baked` and `drown:reactive`

The [Rust baker](../crates/folly-compiler/src/bin/folly-water.rs) generates eight different loops.
It combines a periodic 8 × 8 drift grid, a 16 × 16 light grid and two offset drops per loop.
The rings wrap at the tile boundary. The baker samples 32 equally spaced times without duplicating the end of the loop.
This field differs from the three-drop procedural field. It is not a recording of that shader.

| `water.bin` field | Layout |
| --- | --- |
| File | Raw `rgba8unorm`, 512 × 2048 texels, 4,194,304 bytes. No header. |
| Columns and rows | Eight loop columns, 32 frame rows. Each tile has 64 × 64 texels and covers 5 × 5 em. |
| R, G | Horizontal and vertical bend. Decode each sampled value `v` as `2 × v - 1`. |
| B, A | Light fleck and crest strength. Alpha is data, not opacity. |

The [bank loader](../src/gpu/water_bank.js) shares one load per URL within a backend.
It checks the HTTP result and byte count. It uploads bytes with `writeTexture` to avoid color conversion and alpha premultiplication.
The [runtime](../src/gpu/runtime.js) can prepare a word in or near the viewport. A passage without banked words needs no bank request.
A failed preparation leaves native text visible.

[The reader](../src/book/water.js) seeds a shuffle from the passage ID.
It assigns one column to each banked run in order. It uses all eight before it refills the pool. The first choice after a refill cannot repeat the last choice.
The resulting `variation` contains the column, a phase offset in cycles, a speed factor from `0.9` to below `1.1` and a horizontal sign of `-1` or `1`.
The sequence stays stable across reflow and return visits for the same passage ID and run order.

`water_field()` repeats the tile every 5 em. It samples between texel centers `0.5` and `63.5`.
The last row and column repeat the first ones. Linear filtering stays inside the tile.
The shader reflects both the sample position and the horizontal bend when the sign is negative.

```text
frame = 32 × fract(time × speed × variation.z × live / 3.6 + variation.y)
```

The shader blends `floor(frame)` with the next frame. Frame 31 blends back to frame 0.
`drown_single()` adds any live drop before it calls the shared refraction and ink functions.

### Reactive water: one wave across several words

With GPU effects on, [the reader](../src/book/reader.js) gives a reactive span keyboard focus and a button role unless it already triggers a discovery.
[Water input](../src/book/water.js) uses the click position for a pointer. Enter or Space uses the word center. A held key does not repeat the drop.
Reduced motion suppresses new drops.

`disturb()` records one start time. It checks each banked word in the passage against its rectangle extended by 280 CSS pixels on each side.
For each match it stores the origin relative to that word's center. Scrolling carries the wave with the words.
The latest drop replaces the previous one on those words only. Procedural words do not participate.

The [backend](../src/gpu/backend.js) sends `ripple = [x, y, elapsedSeconds, strength]`.
The shader uses CSS pixels for travel so words of different sizes share a front. It uses em for the bend so each letter keeps its shape.

- `age = elapsedSeconds / 1.2`. The radius is `260 × age` CSS pixels. The shader ignores pixels 24 CSS pixels or more from the front.
- A smooth envelope rises over the first `0.04` of the lifetime. It fades from `0.64` to `1`. A sine displaces the ink. A cosine lights the crest.
- The tap adds up to `0.075 em` of bend before the shared limit. A blue-green glint also colors the core. Adding white alone would scarcely change light text.
- After 1.2 seconds the backend clears the drop. The [text frame](../src/gpu/text_frame.js) allows a final draw even at still quality. This prevents a frozen ripple.

## Paper burn

[Paper burn](../src/transitions/paper_burn.wgsl) draws a veil from the click in CSS pixels.
The cover passes the farthest corner. On reveal, the low parts of a fixed PCG stain break first.
Both backends write premultiplied colour at half resolution. The two beats meet at opaque paper,
regardless of the palette alpha. The painter uses at least one CSS pixel per viewport axis.
WebGPU transfers the offscreen frame to a `bitmaprenderer`. WebGL2 copies its rows from a shared bitmap.

Run this check in a browser with hardware acceleration. On both backends it tests the live page controller
from a cold 2D start through a GPU hold, swap and interrupted reveal. It resizes the viewport mid-burn
and checks every pixel for opaque paper at the hold and transparent black after each completed reveal.
It also triggers a real GPU device or context loss and checks that the next burn uses the 2D painter.
The check compares 22 painter frames per backend.
The output directory contains middle frames and `metrics.json` with device names, pixel counts and `live` results.

```sh
bun run gpu:compare --burn /tmp/folly_burn_proof --executable "$(which brave)"
```

## Regenerate and check a change

Use the repository root. Install Bun dependencies and Naga CLI 30.0.1. Put `naga` on `PATH`.

```sh
bun install --frozen-lockfile
cargo install naga-cli --version 30.0.1 --locked
```

After a change to a shader, shared module, paint order, binding or manifest, run:

```sh
bun run wgsl:check
bun run glsl:build
bun run glsl:check
```

- [The WGSL source check](../scripts/check_wgsl_purity.js) keeps bindings in entry modules, not helper strings.
- [The generator](../scripts/build_glsl.js) assembles each key. [The resolver](../scripts/resolve_wgsl.js) replaces the imports. It names modules by their path in the repository, so the output is the same in every checkout. [Preparation](../scripts/prepared_shader.js) runs `prepareShader()` from `@vgpu/wgsl/prepare` at build time. vgpu 0.6 receives a frozen `ShaderSource` v2. The page does not load the WGSL parser.
- Naga translates `fs_main` and, if present, `vs_main` to GLSL ES 3.00 for WebGL2. Programs without a vertex stage use a full-screen triangle.
- `glsl:check` compares fresh output with the repository files. It reports missing or stale files without updating them.

[The generator](../scripts/build_glsl.js) also processes Scene, Vision, Terminal, the spatial atlas, paper burn and playbooks.
For each affected family below, run the [validation script](../scripts/check_shader.js) on a WebGPU device.
It runs `vgpu check --require-validation` on the resolved WGSL.
On Linux, the validator needs `libvulkan.so.1` on the library search path and a Vulkan driver for the GPU.

| Source | Command |
| --- | --- |
| [Text programs](../src/gpu/wgsl.js) | `bun run check:text-shader` |
| [Atlas](../src/spatial/atlas.wgsl) | `bun run check:atlas-shader` |
| [Paper burn](../src/transitions/paper_burn.wgsl) | `bun run check:burn-shader` |
| Playbooks, including [Plaque](../src/playbooks/plaque/plaque.wgsl) | `bun run check:playbook-shaders` |
| [Terminal](../src/terminal/terminal.wgsl) | `bun run check:terminal-shader` |

Terminal reads a storage buffer. It has no WebGL2 program. Commit [terminal_shader.js](../src/terminal/terminal_shader.js) if it changes.
For changes to the Rust data layout, run `bun run engine:build` and `bun run engine:check` as well. See [engine checks](lint.md).

Commit each changed `wgsl.generated.js` and `glsl.generated.js` pair with the source.
The `general` pair lives in `src/gpu/`. Each other key has its own directory there.
Include [the generated loader](../src/gpu/text_shaders.generated.js) if it changes.
On first use it imports both modules for the selected key. [The pairing function](../src/webgl2/shader_module.js) returns the prepared shader unchanged and associates its GLSL with it.
The backend compiles the draw for the target format. Build-time preparation does not replace device compilation.

### Check a water change

Use the [book setup](writing.md) for the Rust and WebAssembly tools. `bun run book:build` runs the baker and writes `water.bin` beside the reader.
To make only the bank in the current directory, use:

```sh
cargo run --locked --release -p folly-compiler --bin folly-water -- water.bin
```

Keep the baker, [upload dimensions](../src/gpu/water_bank.js), [variation selector](../src/book/water.js) and [shader sampling](../src/gpu/effects/drown.wgsl.js) in agreement.
Rebuild the sample after a change. Set `CHROME_PATH` to a Chromium executable before the browser check.

```sh
cargo test --locked -p folly-compiler --bin folly-water
bun test test/book/water.test.js
bun run book:build
bun run book:check
```

The baker tests cover tile edges, the time seam and distinct columns. [The reader tests](../test/book/water.test.js) cover the shuffle, drop origins and reduced motion.
[The browser check](../scripts/check_book.js) checks native and GPU reading, bank requests and a page turn during a download.
To inspect the wave, open the sample at **The landing**. Activate **water**. Check the neighboring sentence with normal and reduced motion.
For a picture comparison on both backends or a Whisper startup comparison, use the [performance checks](performance.md).
