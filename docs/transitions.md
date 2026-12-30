# Page and sentence transitions

[Manual](README.md) · [Host integration](integration.md) · [Lifecycle](lifecycle.md)

Use a page transition when the router replaces a page. Use a Pretext transition when a passage replaces one sentence.
Neither operation requires a shader to be ready before the content changes.
For static pages, the [zone router](zones.md) runs the page transition for you. It skips the animation on a cached Back or Forward visit.

## Reveal a page

The [page controller](../src/transitions/index.js) uses the View Transitions API. The browser keeps the old picture.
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
| `ink` | Expand the ring from the origin. | `ring_ms`: 1600 ms |
| `fade` | Cross-fade the two pages. | `fade_ms`: 600 ms |
| `off` | Apply the update directly. | No animation |

Reduced motion or missing View Transitions support selects `off`. The page remains clickable during the ring.
Give a fixed element its own `view-transition-name` to keep it above the ring.

### Join a transition that the router owns

Call `transition.join(viewTransition, { origin })` during the router's update. Let the router make the change.
Do not await `join` inside the update callback. The browser needs that callback to return before it can paint.
Await the result outside the callback. Both `run` and `join` wait for completion and reject if the update fails.
In `off` mode, `join` skips the animation. The router still owns the update.

For a slow request, call `transition.lead(origin)` before the browser captures the old page.
The next `run` or `join` continues from the drop and uses its origin. Call `transition.end_lead()` if no update follows.
A new `lead`, `run` or `join` interrupts the previous animation.
Use `viewTransition.skipTransition()` to stop the animation without cancelling the update.
Call `transition.dispose()` when the host releases the controller.

### Supply a painter

Pass `open_painter(canvas)` to the controller. Return a promise for an object with `draw(frame)` and `dispose()` methods.
Call `transition.warm()` during idle time to prepare the painter.
Until it opens, or after a failure, a 2D canvas draws a soft band.

`frame` contains `x`, `y`, `radius`, `width`, `view_width` and `view_height` in CSS pixels. It also contains `progress` and `seconds`.
`ring_width(view_width, view_height)` returns half the band width. Cover the clip line with opaque ink. Stay within `width * 2` of the line.
The fallback uses the body colors. Import `colors_of` from `scripts-of-folly/transitions` to supply `colors: () => colors_of(element)` for another reading surface.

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
