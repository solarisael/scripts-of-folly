# From text to pixels

[Manual](README.md) · [Shader programs](shaders.md) · [Document engine](engine.md) · [Lifecycle](lifecycle.md)

A browser can scroll a sentence without drawing its effect again. Folly keeps three operations separate:

- **Capture** records the shape of the letters after browser layout.
- **Draw** applies the effect to that shape at a specified time.
- **Present** copies the result into a small canvas inside the original element.

Scroll moves the element. Animation changes the image. A new font can change the letters themselves.
Each event needs different work.

## Follow one phrase

```mermaid
flowchart TD
    M[HTML effect mark] --> T[Find the target and inherited effects]
    T --> V{Capture range}
    V -->|Far| Wait[Watch for entry]
    Wait -->|Scroll or layout shift| V
    V -->|Visible first, nearby later| C[Measure text runs]
    C --> Sharp[Sharp glyph mask]
    Sharp -->|Soft effects only| Soft[Blur masks]
    Sharp --> Upload[Upload textures]
    Soft --> Upload
    Upload --> P[Prepare draw with effect parameters]
    P -->|Visible and due| Atlas[Draw a tile in the atlas]
    Atlas --> Present[Copy tile into the element]
    Present -->|Entrance or animation due| Atlas
    Present -->|Text or layout changes| C
```

The [target selector](../src/gpu/targets.js) reads classes and `data-text-fx`. It skips closed content and Folly's own canvases.
A text target can inherit an effect from an ancestor. A panel only decorates its own box.

For example, a sentence has Blur. One word inside it also has Neon. Folly prepares the inner target first.
That word uses both effects. Each effect keeps the settings of the element that names it.
The outer capture omits the word while the inner target owns it. If the child fails, Folly captures the missing text again.
This DOM rule does not permit nested markers in the book grammar.

### Decide when to capture

The [runtime](../src/gpu/runtime.js) checks the viewport, clipping ancestors and space for the halo.
It prepares visible targets before nearby targets. The extra vertical range extends one viewport above and below the screen.
The draw loop uses the actual viewport. Preparation outside it does not require presentation.

A scroll or an intersection change can wake a deferred target. A clean target that leaves the screen can keep its textures.
This saves an upload on return. It also means that the number of visible words does not bound texture memory.
The `folly:gpu-settled` event marks the end of a preparation pass. It does not guarantee a visible first frame for every target.

### Record the letters

[Text capture](../src/gpu/text_capture.js) measures a text node with a DOM `Range`.
One rectangle gives a complete run on a single line. For wrapped text, the capture checks character boundaries to find each new line.
It uses grapheme clusters when `Intl.Segmenter` is available. Pretext supplies its own fragments.

Folly draws the runs on a transparent 2D canvas with room for the effect outside the letters.
The capture uses between 1 and 1.5 device pixels per CSS pixel. A soft effect such as Whisper needs additional masks.
Folly prepares those masks at half the capture density. The sharp mask preserves the edges.

The [backend](../src/gpu/backend.js) uploads the textures and sets the effect parameters. It can then release the source canvases.
A new animation time does not require another measurement of the letters.

## Share the output surface

An atlas is a sheet of output rectangles. It is separate from the input textures that hold each phrase.
The [text frame](../src/gpu/text_frame.js) groups due items by render scale, even when the items use different programs.
It packs rectangles in rows with a two-pixel gap. A row wraps at 4096 pixels. A new batch starts when the rows exceed that height.
An oversized tile can occupy its own batch.

Each tile has its own draw and clipping rectangle. One batch can contain many draws.
The [presenter](../src/gpu/presentation.js) uses `drawImage` to copy each rectangle from the shared output. It does not read the pixels back into JavaScript.
The destination retains the full display size when the render scale decreases.

The presenter stays hidden until the first successful submission. Its canvas has `aria-hidden="true"`. The original text remains in the DOM.
The browser moves and clips the canvas with the element, including in nested scroll areas and sticky elements.
A larger visible area still costs more to copy.

When an item leaves, its handle releases its glyph textures. A reusable draw returns to the pool for its program.
All pools together can retain 32 spare draws. This limit does not restrict live effects.
Idle preparation can add a spare for the last text program. It does not load all programs.

## Follow the frame clock

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Waiting: Deadline is distant
    Waiting --> Queued: Timer wakes
    Idle --> Queued: Work is due soon
    Queued --> Queued: Tick is too early
    Queued --> Drawing: Eligible display tick
    Drawing --> Idle: Submission settles
    Waiting --> Idle: Stop
    Queued --> Idle: Stop
```

The [DocumentEngine scheduler](../crates/folly-engine/src/frame.rs) gives text and active [compositions](scenes.md) one clock.
The [browser loop](../src/gpu/frame_loop.js) supplies timers and display ticks. A timer can request a tick, not a draw.
A request during a draw waits for it to finish. Captures can still use the next display tick.
When no client needs another frame, the loop stops.

Set `data-site-fps` on `<html>` for the whole page. Folly uses the first valid value on `<html>`, `<body>`, then registered text roots in installation order.

| Value | Draw schedule |
| --- | --- |
| Positive number, such as `30`, `60` or `120` | Use the first eligible display tick for each target interval. |
| `display` or `refresh` | Follow display ticks. Use the median of up to nine recent tick intervals for the budget. |
| No valid value | Target 60 frames per second. |

The rate applies to draws and copies even during scrolling. A higher target cannot create extra display ticks.
A static effect such as Gradient keeps its picture between changes.

### Start visible effects

Visible text and [windows](windows.md#motion-and-rest) that declare `win.awake` share an [entrance queue](../crates/folly-engine/src/awakening.rs).
Folly starts each new group near the viewport center. Nested targets precede their parents.
Starts are up to 40 ms apart. The last delay is at most 240 ms, even in a dense group.
New arrivals do not restart earlier effects.

`awake` goes from 0 (native ink) to 1 (full treatment) over 320 ms of sampled time.
Each step counts at most 100 ms. A slow load does not consume the entrance.
Text gets its final picture even if the budget would skip that draw.
Set `instant: true` on `install_gpu_effects()` to skip only the entrance.
Reduced motion also sets the text clock to zero. A custom composition controls its own motion with `wants_frame`.

### Respond to changes

| Change | Work that follows |
| --- | --- |
| Scroll | Check visibility. Prepare newly eligible targets. Reuse clean captures. |
| Text edit | Collect changes for the next capture pass. Check nested owners. |
| Window or element resize | Keep the last image during the resize. After 120 ms without another resize, compare layout keys. |
| Font load or error | Mark all targets for a new capture. |
| Pretext layout | Release affected items before layout. Discover the new fragments afterwards. |
| Hidden tab | Stop the clock and restore native text. Request a new picture on return. |

## Read the budget

The [Rust budget](../crates/folly-engine/src/budget.rs) selects a quality level for each active item.
The [browser settings](../src/gpu/budget.js) reserve half of the target frame interval by default.
At 60 frames per second, this gives the group about 8.33 ms.
Each active item gets a fraction proportional to its weight. A stack adds its weights.
A composition gets one `share` for all its fields and planes. A resting composition takes no share.
For example, Drown has weight 2. Glow has weight 1. With only these two active, their allowances are about 5.56 and 2.78 ms.

| Level | Scale on each axis | Draw rate relative to the clock |
| --- | ---: | ---: |
| 0 | 100% | 100% |
| 1 | 75% | 100% |
| 2 | 50% | 100% |
| 3 | 50% | 50% |
| 4 | 50% | 25% |
| 5 | 50% | One still image |

Folly waits for 500 ms of demand before it lowers quality. A higher level of quality requires 3 seconds of headroom.
A new capture of the same stack on the same target keeps its quality level. It still needs a new image.

- **Timestamps:** Folly estimates cost per pixel from individual passes. It rejects timestamps if their sum exceeds the measured interval.
- **Fences:** WebGL2 reports completion for a group of submissions. Folly checks the fence between tasks. The draw loop does not wait for it.
- **Frame gaps:** In the absence of usable GPU measurements, Folly compares the frame interval with the target. Other browser work can affect this measurement.

Only checked timestamps give a cost for an individual effect. With aggregate signals, Folly selects one candidate by weight, area, scale and rate.

Use the controller returned by `install_gpu_effects()` to inspect the last budget decision:

```js
const report = ink.budget.report();
console.log(report.source, report.page_ms, report.fence_ms);
console.table(report.effects);
```

A null `cost_ms` means that the budget has no individual measurement. It does not mean zero cost.
Use `ink.budget.tune({ frame_share: 0.4, shares: { whisper: 2 } })` to change the allocation for the page.
Compare quality levels as well as frame gaps. The [stress page](performance.md) shows both.
