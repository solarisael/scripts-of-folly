# Ordered text effects

[Manual](README.md) · [Effect catalogue](effects.md) · [Text shaders](shaders.md) · [Scene layers](scenes.md)

**Design proposal.** Folly supports simultaneous text effects today. It does not support `>` between effects.

Suppose the word *seal* shines on a letter. A writer wants the light and the letters to go out of focus together.
The current Blur treatment softens the letters. It does not blur the finished picture of the seal.
This proposal adds a way to use that picture as the input to another effect.

## What controls the picture today?

These two [markers](effects.md#choose-the-right-syntax) give the same instructions to the text renderer:

```text
Website Markdown   {{fx:glow|blur}}seal{{/fx}}
Book Markdown      {{fx:glow+blur}}seal{{/fx}}
```

- **List order.** The [text stack editor](scenes.md#authoring-text-stacks) can move a name earlier or later in a list.
  The list records the author's choices. Reversing these two names does not reverse the paint order.
- **Slot number.** The [backend](../src/gpu/backend.js) puts settings and colors in [rows by name](../src/gpu/effect_slots.js).
  Glow uses row 0, Shadow uses row 2 and Blur uses row 4. A row locates data. It does not schedule work.
- **Paint order.** The [shader assembler](../src/gpu/wgsl.js) follows `MOTION` and `FRAGMENT` in source order.
  A mix of GPU text effects selects the `general` program. Shadow paints before Glow despite its higher row number.
  Glow adds light behind the strokes. Blur replaces the core coverage mask. The shader puts the core over the light.
  One effect can have several stages. Glitch moves the sample coordinates and later adds displaced colors.
- **Scene order.** A [scene compositor](scenes.md#composed-rendering) can put a blur plane above a text image.
  That plane samples the composition below it, including any background in the rectangle.
  Moving a plane does not change the [stages inside a word](shaders.md#how-the-stages-fit-together).

## Proposal: keep groups and add a sequence

Keep the current stack as one **material group**. The effects in a group share one input and the fixed paint order.
“Simultaneous” means that the author selects the effects together. It does not require parallel GPU execution.

Use `>` to start a new group. Read from left to right. Each group receives the complete image from its predecessor.
Use the same frame time for all groups. The image comes from this frame, not the previous animation frame.

### Example: the seal on the letter

These are proposed expressions, not working markers. The examples use book notation.

- `glow+blur` keeps the current material. Blur softens the strokes but leaves the halo alone.
- `glow>blur` draws the glowing word first. Blur then filters both the letters and the halo, including their color.
- `blur>glow` softens the letters first. Glow builds a new halo from the soft image's alpha and places it behind that image.
  It must not recover the sharp letters from the original capture.

For `glow+float>blur>glitch`, the writer wants the halo to move with the word before the image loses focus.

```text
Captured letters: seal
    ↓
[Glow + Float]   Move the sample coordinates. Draw the ink and its light together.
    ↓ image A
[Blur]           Soften the whole of A, including the moving light.
    ↓ image B
[Glitch]         Shift B. Use its coverage for the displaced color edges.
    ↓
Final image      Show only this result over the page.
```

### Keep both publication formats

1. Keep each existing parser for expressions without `>`. Do not change the meaning of published text.
   The [web parser](../src/markdown/text_markers/descriptor.js) can drop a bad token and keep a valid one.
   The [book material rules](../crates/folly-core/src/lib.rs) reject an invalid stack.
2. For a sequence, split at `>` first. Read `+` within a book group and `|` within a web group.
   Thus `glow|float>blur>glitch` on the web means the same as `glow+float>blur>glitch` in a book.
   Reject a mix of the two group separators. Do not translate one by simple character replacement.
3. Validate each group before drawing. Reject an empty group, an unknown name, a duplicate or a conflicting pair in a group.
   Report the faulty group and the source position. Never drop a step and publish a different sequence.
4. Keep web controls with their effect or group. Keep book conditions and discoveries on the whole run.
   Do not add web controls to books. Preserve the group boundaries and settings through compilation, editing and export.
   Require support from the destination reader before export. An older parser could keep only part of a sequence.

### Give authors a separate preview

Keep the existing list editor for one material. Give the sequence preview one row per group, with a visible arrow between rows.
Distinguish **Move within group** from **Move group**. Offer keyboard controls for both actions.
Show the original text, the result after a selected group and the final result at the same time and scale.
Let the author pause, step through the groups and compare the reverse order without changing the manuscript.
Use the publication renderer. Show a diagnostic and native text if it cannot draw the sequence.
Do not export preview controls or allocate preview images in the reader.

## Proposed rendering rules

### Specify the input before enabling an effect

- **First group:** Keep the [text capture](rendering.md#record-the-letters), sharp glyphs and soft coverage masks.
  Apply typography before capture. Keep CSS-only Cadence treatments out of GPU passes.
  A later group cannot change line breaks, select another font or recover individual letters from pixels.
- **Later groups:** Use the previous transparent color image, not a fresh glyph mask or a screenshot of the page.
  Derive any new soft masks from that image. Define how each effect uses color, coverage, motion and the phrase bounds.
  Reject an effect in that position until it has an image rule. Do not silently substitute its glyph rule.
- **Special inputs:** Keep `drown:baked` and `drown:reactive` alone. The [water bank](shaders.md#banked-water-drownbaked-and-drownreactive) stores a field, not text opacity.
  Keep ordinary `drown` available in existing materials. Do not treat a scene backdrop or a block as a text group.

### Carry the image between groups

1. Start at the final visible rectangle. Work backwards through the groups to allow for motion, halos and filter radii.
   Keep the phrase origin and bounds separate from this padding. A larger texture must not move the word.
2. Express reach in CSS pixels. Convert bounds to physical pixels at the target density and round outwards.
   Account for device pixel ratio (DPR), capture density and render scale separately. Do not apply DPR twice.
3. Write each intermediate image to a transparent GPU texture. Read and write different targets.
   Reuse a target only after its last reader. Clear reused regions. Return transparent black outside the input bounds.
   Keep samples out of adjacent atlas tiles. Apply the final clip without cutting off samples that contribute inside it.
4. Filter premultiplied RGB and alpha together. Define the color space at each boundary.
   Convert the [straight RGB result](shaders.md#shared-math) once on entry. Match the presenter's alpha convention on exit.
   Do not multiply the color by alpha twice. Never include the page color in an intermediate image.

### Limit cost and own the result

- Keep the single-group path. A `>` specifies an image dependency, not a fixed number of passes.
  A blur can need two passes. Combining two stages can change sampling, rounding, clipping or blending.
  Require comparison with separate passes before combining them. Do not compile a program for every possible list.
- Use the [page clock and budget](rendering.md#read-the-budget). Charge all passes and padded pixels to one item.
  Limit live texture bytes and dimensions before allocation. Reduce scale or rate for the whole sequence, not individual steps.
  Reuse unchanged results. Redraw later groups when an earlier image changes. At reduced motion, use time zero throughout.
- Use the same shader source for WebGPU and WebGL2. Check texture formats, filtering and limits on the active backend.
  If a step fails or exceeds the limits, show native text. Do not switch a live device or show a partial result.
- Give the [text item](lifecycle.md#from-an-element-to-a-picture) ownership of the sequence. Keep native text available until the final draw and copy succeed.
  On replacement, removal, disposal or device loss, cancel pending work and invalidate the old result before cleanup.
  Check ownership after each asynchronous operation. Release late results once. Never release another item's shared program.

## Open decisions

- Which treatments can accept images? Can a later group repeat an effect or use the other member of a conflicting pair?
- How should a web sequence interact with nested markers? How should a publisher identify a reader that supports sequences?
- Which texture formats, color space, error tolerance, group count and memory limits work on both backends?

## Acceptance examples for the proposal

Use *seal* as a non-canon example from *The Shell*. Fix the font, size, accent and clock for each comparison.

1. Reverse the names in each current marker. Expect the same image. Round-trip both proposed three-group forms without losing a boundary.
   Reject `glow>>blur`, `glow+float|blur>glitch`, `glow>cadence` and `drown:baked>blur` with a location.
2. Compare both orders of Glow and Blur against separate reference passes. Inspect the colored halo outside the strokes.
   For the three-group example, compare images A and B and the final edges. A sharp copy of the original seal must not reappear.
3. Repeat on both backends at fractional and whole DPR, at reduced scale and beside a contrasting tile.
   Check light and dark pages, a clipped line and moving edges. Look for fringes, cut halos and pixels from the other tile.
4. Replace a pending preview, draw the new one, then finish the old one. Only the new result may appear.
   Lose the device during a draw. Expect readable native text, intact keyboard focus and no late canvas.
5. Compare [startup and frame cost](performance.md) with one material. Record the actual backend, passes, peak bytes, quality and frame gaps.
   Check that a still result stops drawing and that closing the preview releases its targets.
