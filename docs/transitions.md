# Page and sentence transitions

[Manual](README.md) · [Host integration](integration.md) · [Lifecycle](lifecycle.md)

Use a page transition when the router replaces a page. Use a Pretext transition when a passage replaces one sentence.
Neither operation requires a shader to be ready before the content changes.
For static pages, the [zone router](zones.md) runs the page transition for you. It skips the animation on a cached Back or Forward visit.
With [shadow isolation](zones.md#keep-the-zones-in-the-document) and the burn mode, a cached visit burns too.

## Reveal a page

The [page controller](../src/transitions/index.js) uses ink by default. In this mode, the View Transitions API keeps the old picture.
A circle reveals the new page. A band of ink covers the edge of the circle.

```js
import { create_page_transition } from "scripts-of-folly/transitions";

const transition = create_page_transition({ mode: () => "ink" });
await transition.run(() => apply_new_state(), { origin: [0.5, 0.35] });
```

`apply_new_state` is the host's update function. The controller calls it once. The origin uses viewport fractions from the top left.
The example starts halfway across the viewport and 35% down the page.

| Mode | Result | Default duration |
| --- | --- | ---: |
| `burn` | Cover the page with paper. Burn through it to show the new page. | `cover_ms`: 220 ms, `reveal_ms`: 340 ms |
| `ink` | Expand the ring from the origin. | `ring_ms`: 1600 ms |
| `fade` | Cross-fade the two pages. | `fade_ms`: 600 ms |
| `off` | Apply the update directly. | No animation |

Reduced motion selects `off`. Only `ink` and `fade` need the View Transitions API. Without it, these modes select `off`.
The page remains clickable during the ring. Give a fixed element its own `view-transition-name` to keep it above the ring.

### Cover the live page

Set `mode: () => "burn"` to use the document engine and a fixed canvas. Set `z_index` to change its stack level (default 50).
The canvas ignores pointer input. If the engine is unavailable or the document is hidden, the controller applies the change directly.

Call `lead(origin)` when a request starts. The paper covers the page and waits without drawing more frames.
Call `run(change, { origin })` when the content is ready. You can also call `run` without a lead.
The controller waits for full cover, calls `change` once and waits for its result before it reveals the new page.
A new request continues the cover or closes the hole in the paper. Only the new request can remove the cover.

Call `end_lead()` or `cancel()` to clear and hide the canvas. Cancellation, replacement, device loss and a hidden page release a waiting update.
The update still runs. Check that the request is current before you change the DOM. A failed update rejects `run`.
Call `dispose()` to release the painters and remove the canvas.

The controller opens a shared GPU painter in the background. It uses a 2D painter until the GPU opens or if it fails.
The GPU painter and its shader load on the first burn or the first `warm()`. They are not part of the first page load.
A burn that starts on the 2D painter changes to the GPU painter only when the paper covers the whole page.
Call `warm()` at idle to draw and clear a transparent frame. Supply `colors: () => colors_of(element)` to change the paper and ink.

To replace the burn painter, supply `open_burn_painter(canvas, { signal })`. The controller aborts the signal when you call `dispose()`.
Return a promise for `{ draw(frame), clear(), dispose() }`. The `kind` property is optional.
You can supply both painters. Only `burn` uses `open_burn_painter`. Only `ink` uses `open_painter`.

Size the backing store in `draw(frame)`. The frame gives the origin (`origin_x`, `origin_y`) and current viewport size (`view_width`, `view_height`) in CSS pixels.
The frame includes an unsigned integer `seed` and `paper` and `ink` RGBA arrays with values from 0 to 1.
For `mode` 0, draw transparent pixels at `progress` 0 and opaque paper at 1. For `mode` 1, reverse these endpoints.
`mode` 2 is the band of a [direct burn](#burn-the-old-page-away).
`clear()` must set all pixels to transparent black immediately. The controller calls it before it hides the canvas.
Both transition events report `detail.mode` as `burn` and `detail.painter` as `gpu`, `soft` or `host`.

The rim and the ragged edge grow with the short side of the viewport, in CSS pixels.
The rim is 2.4% of it, from 18 to 44. The ragged edge is 5.5% of it, from 36 to 96.
Import `edge_sizes(view_width, view_height)` from `scripts-of-folly/transitions/burn` to get both sizes for a custom painter.
On dark paper the edge goes from a deep ember through gold to a line that is almost white. On light paper it stays darker than the paper.

### Burn the old page away

A direct burn has one beat and no paper. Use it when the new page can be in the document under the old page.
Pass `through` to `run`. The controller calls `through.begin()`, then `change`, in the same call and before the first frame.
`change` must put the new page under the old page and keep the old page on top.

```js
await transition.run(() => show_new_page_under(old_page), {
  origin: [0.5, 0.35],
  through: {
    begin() { old_page.inert = true; },
    frame(frame) { old_page.style.clipPath = through_clip(frame, left, top); },
    done() { old_page.remove(); },
  },
});
```

`frame(frame)` runs for each drawn frame. `through_clip(frame, left, top)` from `scripts-of-folly/transitions/burn` returns a `clip-path` that removes the burned part of an element.
`left` and `top` give the viewport position of the element. The canvas draws a band of fire on the same line and nothing else.
`done()` runs one time when the burn ends, also after a cancel, a new transition, device loss or a hidden page.
If `change` returns `false`, or a promise for it, the page did not change. The controller calls `done()` and does not burn.
In the other modes and with reduced motion, the controller calls only `change`. Then the host must put the old page away itself.

The burn lasts `through_ms` (default 580 ms). The frame has `mode` 2 (`TRANSITION_MODE.THROUGH`).
A custom burn painter must draw a band on `through_front(frame)`, from the same module, for this mode, transparent at `progress` 0 and 1.
The band must be opaque on the line, because the line is where the old page ends.

`on_transition_start({ mode, direct, origin })` runs when a burn starts. `origin` is in CSS pixels.
Supply `burn_chrome(frame)` to burn fixed elements of the host, such as a side menu, with the page.
It runs for each frame of a direct burn. Set `element.style.clipPath = frame.clip(left, top)`. It runs with `null` when the burn ends.
With `burn_chrome`, the canvas has a default `z_index` of 70 so that it is above the chrome.
With `burn_chrome` or a `z_index` of 70 or more, the canvas is also a manual popover while it is visible. It is then above an open modal `<dialog>`.
Without popover support, the canvas uses only its `z_index`. A dialog that opens after a direct burn starts stays above the fire.

### Join a transition that the router owns

Call `transition.join(viewTransition, { origin })` during the router's update. Let the router make the change.
Do not await `join` inside the update callback. The browser needs that callback to return before it can paint.
Await the result outside the callback. Both `run` and `join` wait for completion and reject if the update fails.
In `off` and `burn` modes, `join` skips the native animation. The router still owns the update. Use `run` for a burn.

For a slow request in ink mode, call `transition.lead(origin)` before the browser captures the old page.
The next `run` or `join` continues from the drop and uses its origin. Call `transition.end_lead()` if no update follows.
A new `lead`, `run` or `join` interrupts the previous animation.
Use `viewTransition.skipTransition()` to stop the animation without cancelling the update.
Call `transition.dispose()` when the host releases the controller.

### Supply an ink painter

Pass `open_painter(canvas)` to the controller. Return a promise for an object with `draw(frame)` and `dispose()` methods.
Call `transition.warm()` during idle time to prepare the painter.
Until it opens, or after a failure, a 2D canvas draws a soft band.

`frame` contains `x`, `y`, `radius`, `width`, `view_width` and `view_height` in CSS pixels. It also contains `progress` and `seconds`.
`ring_width(view_width, view_height)` returns half the band width. Cover the clip line with opaque ink. Stay within `width * 2` of the line.
Both modes use the body colors by default. Import `colors_of` from `scripts-of-folly/transitions` to supply `colors: () => colors_of(element)` for another reading surface.
`colors_of` blends the root background and then the element background over white, or over near-black for a dark color scheme.
It blends the text color over that paper. For transparent or unreadable text colors, it uses white ink on dark paper or black ink on light paper.

Listen for `folly:transition-started` and `folly:transition-finished` on the document. For the ring, `detail.painter` on the start event identifies `host` or `soft`.

## Replace a sentence

Use [Pretext transitions](../src/pretext/transitions.js) on a Pretext root. Supply trusted HTML for the new content.

```js
import { transition_pretext_content } from "scripts-of-folly/pretext/transitions";

const changed = await transition_pretext_content(root, "The shore fell silent.", {
  effect: "crumble",
  travel: [0, 32],
  signal: route.signal,
});
```

Here `route` is an `AbortController` for the current route. Call `route.abort()` when the reader leaves.
A stopped transition resolves to `false`. It keeps the sentence on the screen at that time.

Choose `dust`, `fog` or `crumble`. The Crumble shader breaks ink into small squares.
Use `travel: [x, y]` to move them by a distance in CSS pixels. Without a direction, each square drifts independently.
Use `well: [x, y]` to send the squares to a point relative to the top left of the root.
The nearest squares fall first. `well` takes priority over `travel`. Clipping ancestors still limit the result.

Call `warm_pretext_transitions()` from the same module to prepare the shader early.
Pass `open_gpu` to both functions if the host controls device selection.
Only one shader transition can play in a document at a time. A second transition uses native animation.
While the shader opens, native animation moves whole fragments instead of individual squares.
