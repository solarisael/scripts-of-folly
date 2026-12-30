# Performance and verification

[Manual](README.md) · [Frame budget](rendering.md) · [Shader programs](shaders.md) · [Lint checks](lint.md)

A responsive page can show native text before it shows the effect. Measure both the input delay and the time to the first image.
A smooth frame rate can also hide a reduction in image quality. Record the budget levels with the frame times.

## First use of Whisper

The comparison uses [the archived renderer](https://github.com/solarisael/scripts-of-folly/tree/5fb139ddd4f07f21d0c3cc06d577abdfbc40bfac) and the [specialized renderer](https://github.com/solarisael/scripts-of-folly/tree/3a98aabb19553a6cf90f8072f7571d5d1b804c70).
The archive uses one general program for the phrase. The candidate loads the program for Whisper.

The test page contains an isolated phrase below the viewport. The End key brings it into view.
Each run starts a new browser profile and shader cache. The hardware comparison used Chromium 157, a Radeon RX 9070 XT and reduced motion.
Each cell gives the median of five cold runs in milliseconds. For a gap or delay, each run contributes its largest value during the scroll.

| Backend | Measurement | Archive (ms) | Specialized (ms) |
| --- | --- | ---: | ---: |
| WebGL2 | Frame gap | 263.2 | 30.3 |
| WebGL2 | Input delay | 240.8 | 6.8 |
| WebGPU | Frame gap | 35.5 | 35.6 |
| WebGPU | End key to first effect canvas | 402.6 | 198.3 |

WebGL2 showed a shorter pause. On WebGPU, the frame gap stayed almost the same while the first image appeared earlier.
These measurements apply to this phrase and hardware. They do not measure the frame rate of an entire site.

One Firefox 160 run under Xvfb with llvmpipe gave a cold scroll gap of 1781 ms for the archive and 270 ms for the candidate.
The remaining pause exceeds the 50 ms target. Headless Firefox supplied no GPU for either build in that environment.
First use can still cause long delays. The measurements do not establish the cause of a reported browser crash.

## Repeat the comparison

Run the commands from a checkout with [the required tools](writing.md). Set `CHROME_PATH` to a Chromium executable.
The comparison needs the `archive/pre-next` tag. Fetch it if your checkout lacks the tag.

```sh
git fetch origin tag archive/pre-next
bun install --frozen-lockfile
bun run gpu:whisper --before archive/pre-next --executable "$CHROME_PATH" \
  --backend webgl2 --motion reduced --walks 5 --out dist/walks/webgl2
bun run gpu:whisper --before archive/pre-next --executable "$CHROME_PATH" \
  --backend webgpu --motion reduced --walks 5 --out dist/walks/webgpu
```

Each command requests hardware rendering on Linux. Omit `--backend` for the default Chromium software WebGL2 run.
For Firefox, use `--firefox /path/to/firefox` instead of `--executable`. Use `--headed` for a window.
Check the actual backend in the report. A failed initialization is not a timing result.

The [Whisper comparison](../scripts/whisper_compare.js) includes native text, cold archive, warm archive and cold candidate runs.
The warm archive draws Whisper above the fold first. Check startup as well as scroll time to see where the cost moves.
Use `--reverse` to change the order. Use `--idle 0` to scroll immediately.
Inspect `report.json` and the screenshots in the output directory. Input delay ends at the key handler. The key round trip also includes browser automation time.

## Check the picture and the lifetime

At fixed times, all 48 catalogue cases and six moving transitions matched the archive pixel for pixel on hardware WebGPU, hardware WebGL2 and SwiftShader WebGL2.
The comparison covered both themes and both motion settings. It also exercised device loss and reinstallation.
In a separate SwiftShader replay with an adaptive budget, 35 quality samples differed. Each showed higher quality with the new renderer.
Do not use a fixed-time match to claim identical decisions under changing load.

```sh
bun run gpu:compare --catalogue --executable "$CHROME_PATH"
bun run gpu:compare --catalogue --executable "$CHROME_PATH" --backend webgl2
bun run gpu:compare --catalogue --executable "$CHROME_PATH" --backend webgpu
bun run gpu:compare --before archive/pre-next --executable "$CHROME_PATH"
bun run gpu:compare --shared dist/shared --executable "$CHROME_PATH"
bun run engine:check
bun run gpu:compare --atlas dist/atlas --executable "$CHROME_PATH"
bun run gpu:compare --zones --executable "$CHROME_PATH"
bun run gpu:compare --routes 4 --executable "$CHROME_PATH"
bun run gpu:compare --windows dist/windows --executable "$CHROME_PATH"
cargo test --locked --release -p folly-engine spatial::tests::atlas_10k -- --nocapture --test-threads=1
```

The ordinary replay changes text and styles, adds and removes effects, forces loss, refreshes and disposes the controller.
Add `--stale 10` to count stale captures after late style changes. Add `--bench 10` to time complete recaptures.
Run these separately from `--catalogue`. The shared scene check uses both hardware backends.
For a running browser, use `--browser` with its debugging URL. Forward port 4399 if the browser runs on another machine.
The browser must reach the test server through its own loopback address. See [comparison options](../scripts/gpu_compare.js).

## Measure the atlas and router

`--atlas` uses 10,000 nodes and 5,000 edges. Count `rgba32float` writes at the graphics API, not just calls to `render()`. A complete data edit is the positive control. An orbit must change the picture without a new pack or texture write. The [atlas](spatial.md) still sends small uniforms. At rest it must stop both drawing and uploading.

Separate display cadence from CPU pack time. Headless Chromium can schedule at 60 Hz even on a faster display. Use `--browser` with a visible, hardware-accelerated browser on the target display for a refresh-rate measurement. Compare completed frames with elapsed time. Do not convert CPU time into a frame rate.

`--zones` checks cold page costs, a 25-zone walk, history and recovery. `--routes 4` exercises four rounds of replacement and return under a content security policy. `--windows` checks the host on both backends. Inspect the saved pictures as well as the failure and disposal counters.

### Reference run

Brave (Chromium 159) on Linux used a Radeon RX 9070 XT, RADV 26.1.8 and a 240 Hz display. The visible 960 × 640 atlas at DPR 1 submitted 481 frames per backend during a two-second orbit. These rates describe submissions, not monitor scanout. Browser and display settings affect pacing.

| Backend | Frames/s | Median gap (ms) | p95 gap (ms) | Mean hit (µs) | Mean ray (µs) |
| --- | ---: | ---: | ---: | ---: | ---: |
| WebGPU | 240.32 | 4.165 | 4.345 | 2.1 | 0.7 |
| WebGL2 | 240.08 | 4.165 | 4.280 | 1.8 | 0.8 |

Initial geometry used 640,000 logical bytes (655,360 with row padding). Camera motion, viewport, slice and focus changes caused zero packs and zero data texture writes. All 26 pairs of captures matched exactly, including the settled plaque. Neither backend submitted a frame or an upload during the idle sample.

The optimized native BVH test measured p95 times of 1.62 µs per screen hit and 0.98 µs per ray over 4,096 samples each. `engine:check` measured 80,947 gzip bytes for the combined shell and inline WASM. The debug and optimized engine modules imported no host functions.

## Check the book

```sh
cargo test --locked --workspace
bun run test
bun run book:build
CHROME_PATH="$CHROME_PATH" bun run book:check
```

For a hardware check on Linux, set `BOOK_BACKEND` to `webgpu` or `webgl2`.
Set `BOOK_URL` to an existing deployment with a final slash to check the published files.
See the [book check](../scripts/check_book.js) and the [shader checks](shaders.md) for separate browser and program checks.

Open the [stress page](https://solarisael.com/folly/stress.html?effect=drown:reactive&voices=128) or `stress.html` in your served build.
Select one treatment or select **Mixed** for all 23. Set the number of voices from 1 to 128.
Each word has its own span. Two generated passages pass through the same WASM reader as the sample.

1. Compare general Drown, dedicated Drown, baked water and reactive water.
2. Touch a reactive word. Check that the wave crosses nearby water words and then disappears.
3. Select **Turn 8 times**. The page replaces the passage every 450 ms.
4. Check the words after the last turn. The hardware comparison restored all 128 reactive words on both backends.
5. Select **Stop** to release the reader and keep the last sample.

| Indicator | Meaning |
| --- | --- |
| GPU ready | Successful presentations among words that need the GPU. |
| Native | Fixed typography, pending effects and fallback text. |
| In view | Words in the viewport below the controls. |
| Scaled down | Ready words below full quality. |
| Worst gap | Largest frame gap, including startup and excluding time in a hidden tab. |

Repeat the story with `?gpu=off`. The seal must still open. Reopen the book and return to the shore.
A bookmark must preserve the discovery even when the browser cannot show the animated effect.
