# Ordered text effects

[Manual](README.md) · [Effect catalogue](effects.md) · [Text shaders](shaders.md) · [Scene layers](scenes.md)

Suppose the word *seal* shines on a letter. A writer wants the light and the letters to go out of focus together.
In a stack, Blur softens the letters and leaves the halo alone. Use `>` to blur the finished picture instead.

```text
Website Markdown   {{fx:glow>blur}}seal{{/fx}}
```

**Status.** Website Markdown and the GPU text runtime draw sequences. The book compiler does not compile `>` yet.

## Groups and order

A stack without `>` is one **group**. Its effects share one input and the fixed [paint order](shaders.md#how-the-stages-fit-together).
A `>` starts a new group. Read from left to right. Each group draws the finished image of the group before it.
All groups use the time of the same frame.

- `glow|blur` keeps today's material. Blur softens the strokes but leaves the halo alone. Reversing the names changes nothing.
- `glow>blur` draws the glowing word first. Blur then filters the letters and the halo together, with their color.
- `blur>glow` softens the letters first. Glow builds a new halo from the soft image and puts it behind that image.
  The sharp letters of the capture cannot return.
- `glow|float>blur>glitch` moves the halo with the word, softens that picture, then shifts it and adds the displaced color edges.

Split at `>` first. Inside a group, the website uses `|` and a book uses `+`. A `+` in a website group is an error, not a synonym.
Each group keeps its own controls: `name=…` for one effect and `:…` for the group, as in a [stack](effects.md#adjust-a-website-effect).
A name can occur again in a later group, for example `blur>glow>blur`. Duplicates and conflicts count within one group.

### What each position accepts

- **First group:** any inline text effect. It reads the [text capture](rendering.md#record-the-letters). Type applies here, before the capture.
- **Later groups:** `blur`, `glow`, `glitch`, `chroma`, `flicker`, `wiggle`, `float` and `shake`. These have an image rule.
  Every other effect needs letters. The fixed Cadences set type, which exists only before the first image.
- **Never:** a block effect, `drown:baked` or `drown:reactive`. Banked water stands alone.

A sequence holds at most four groups. A fault leaves the whole marker as text. Folly never drops a step.

### Image rules

A later group receives a transparent image with premultiplied color. It never reads the page or the first capture.

| Effect | Rule for an image |
| --- | --- |
| `blur` | A Gaussian filter over color and alpha together. The deviation is `max(DPR, 1) × (1 + 2 × intensity)` CSS pixels, the radius that the glyph rule requests. It filters the input of its group before the other effects of that group draw. |
| `glow` | The glyph stage, with soft masks made from the alpha of the image. The halo sits behind the image. |
| `glitch`, `chroma` | The glyph stages. The displaced colors use the coverage of the image. Glitch also moves it. |
| `flicker` | Dims the whole image. |
| `wiggle`, `float`, `shake` | Move the sample coordinates of the image. They cannot change line breaks. |

## Use it

```js
import { parse_sequence, validate_sequence, format_sequence } from "scripts-of-folly/sequence";

const result = parse_sequence("glow|float>blur>glitch");
// { ok, source, dialect, groups, diagnostics }
```

- `parse_sequence(descriptor, { dialect })` never repairs and never throws on bad text. Each diagnostic has a `code`, a `message`, the zero-based `group`, and `start` and `end` offsets into the descriptor.
- `validate_sequence(descriptor, { dialect })` returns the same result or throws. The error carries the first fault and all `diagnostics`.
- `format_sequence(groups, { dialect })` writes groups back. One group gives a plain stack. Check a reversal or a slice again before use.
- A group is `{ index, start, end, effects, intensity, motion, speed, color }`. An effect has the same four controls and its `name`.
- `SEQUENCE_VERSION` tells a publisher that this reader draws sequences. An older website parser keeps part of a sequence as a stack. Require this export before you publish one.

The [Markdown transform](../src/markdown/text_effects_markdown.js) writes the span of the first group, so its type applies, and one attribute:

```html
<span class="sol__text_fx sol__text_fx_glow sol__text_fx_float sol__text_fx_sequence"
  data-text-fx-sequence="glow|float&gt;blur&gt;glitch">seal</span>
```

`data-text-fx-sequence` alone is the sequence for the renderer: every group and every control. The classes name no effect on this element.
`install_gpu_effects()` finds the span. No other call is needed.

### Read the result

The words keep their native ink until the last image shows. The span then gets `data-folly-sequence="ready"`.
If the sequence cannot draw, the span gets `data-folly-sequence="native"` and keeps its ink. Folly shows no partial result.

```js
import { sequence_report } from "scripts-of-folly/sequence";

root.addEventListener("folly:sequence", (event) => console.log(event.detail));
sequence_report(span); // { state, code, message, group, groups, passes, bytes, width, height, scale, backend }
```

| `code` | Cause |
| --- | --- |
| `invalid` | The attribute fails `parse_sequence`. `message` and `group` give the first fault. |
| `nested` | The span sits inside another effect marker, or holds one. A sequence draws one image of one phrase. |
| `limit` | An image side above 4096 pixels, more than 16 MiB of images for this sequence, or more than 64 MiB for the page. Folly checks before it allocates. |
| `unsupported` | The host gave this span banked water. |
| `failed` | A pass or an allocation failed. |

### Preview a sequence

An editor owns the preview. Folly supplies the renderer and three controls.

- **Step through groups.** Draw `format_sequence(groups.slice(0, count))` beside the full sequence. One group is a plain stack.
- **Pause.** `data-folly-time="1.25"` on the span or an ancestor freezes those targets at that time. An empty value holds the current frame. Plain stacks under it pause too.
- **Reverse.** `data-folly-sequence-order="reverse"` draws the groups in reverse. A reversal that breaks a rule reports `invalid`.

`hydrate_sequences(root, { paused, reverse })` sets the last two on `root` and returns a function that restores it.
Markdown never writes these attributes. With reduced motion and no pause, every group uses time zero.

## How Folly draws it

1. The first group draws the captured letters into a transparent image, with the same program as a plain stack. The letters land on whole pixels at the center.
2. The image is larger than the capture by the reach of the later groups: blur radii, halos and travel. The limit is 96 CSS pixels on each side. The word does not move.
3. Each later group reads the image before it and writes the other of two images. No pass reads its own target. Blur takes two passes per round and up to three rounds.
4. The last pass is an ordinary [atlas](rendering.md#share-the-output-surface) draw. The presenter copies it as it copies any tile.

The images belong to the item. Folly allocates them at the first draw and again when the [budget](rendering.md#read-the-budget) changes the scale. The scale and rate apply to the whole sequence.
A still result, a hidden target and a removed target release their images. All passes of a frame share one submission and one budget item.
The [pass encoder](../src/gpu/sequence_passes.js) holds the limits. The images use the atlas format, so no program compiles twice.

## Not done

- The [book material rules](../crates/folly-core/src/lib.rs) and the chapter compiler reject `>`. The `book` dialect of `parse_sequence` checks names and separators only.
- A sequence does not nest. Neither does it keep the image of a still first group between frames.

## Check a change

Run these after an edit to the grammar, the passes or a shader. Use the tools of [Text shaders](shaders.md#regenerate-and-check-a-change).

```sh
bun run glsl:build && bun run glsl:check && bun run wgsl:check
bun test test/gpu test/webgl2
```

Then look at real pixels in a browser on both backends. Use *seal* at a fixed font, size, accent and `data-folly-time`.

1. Reverse the names in `glow|blur`. Expect the same image. Round-trip `glow|float>blur>glitch` through `parse_sequence` and `format_sequence`.
   Expect located faults for `glow>>blur`, `glow+float|blur>glitch`, `glow>cadence` and `drown:baked>blur`.
2. Compare `glow>blur` with `blur>glow`. In the first, the colored halo outside the strokes is soft and no sharp letter shows. In the second, the halo follows the soft letters.
   For the three-group example, draw the first one and two groups beside it. A sharp copy of the first image must not reappear.
3. Repeat at fractional and whole DPR, at reduced scale and beside a contrasting tile, on light and dark pages. Look for fringes, cut halos and pixels from another tile.
4. Change the attribute while a draw is pending. Only the new result may show. Lose the device. Expect native text, intact focus and `native`.
5. Read `sequence_report(span)` for the backend, passes, bytes and scale. Check that a paused result stops drawing and that removal releases the images.
