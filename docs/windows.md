# Windows

[Manual](README.md) · [Scene layers](scenes.md) · [Shaders](shaders.md) · [Lifecycle](lifecycle.md)

A window draws a scene behind the words of one element: a stone, a pane of glass, a letter.
The words stay in the page. They show whenever the scene does not.

```js
import "scripts-of-folly/styles.css"; // or only "scripts-of-folly/window/styles.css"
import { letters, open_window } from "scripts-of-folly/window";

const slab = {
  name: "slab",
  inset: [28, 30],
  pictures: { stone: stone_url, ink: letters },
  layers: [{ kind: "plane", shader: slab_shader, blend: "replace" }],
};
const opened = open_window(element, slab);
```

The [plaque](../src/playbooks/plaque/README.md) is a complete window to copy.

`open_window` returns at once. The window opens when the element comes near the screen.
Call `dispose()` before you remove the element.
Call `refresh()` after a change that Folly cannot see, such as a new stylesheet rule.

## The definition

| Key | Meaning |
| --- | --- |
| `name` | Names the window in the page, in messages and in the CSS properties of its effect. |
| `inset` | How far the canvas reaches past the element, `[x, y]` in CSS pixels. |
| `radius` | Becomes `win.frame_radius`. |
| `pictures` | A name and a URL, or a name and a function `(host, win) => canvas`. |
| `layers` | The layers of the scene, in drawing order. |
| `values(panel)` | Extra fields of `win` that never change. It runs once, before Folly measures the element. |
| `motion(canvas, win, wake)` | See [Motion and rest](#motion-and-rest). |
| `still` | The window has no motion of its own. It rests when `motion` rests. |
| `max_pixels`, `levels`, `share` | The options of the [compositor](scenes.md#composed-rendering). |

A layer has a `kind`, `field` or `plane`, and a prepared `shader`. A field also has a `name`.
A plane can read fields: `reads: { sea_field: "sea" }` binds the field `sea` as `sea_field`.
`blend`, `scale` and `format` are the options of a [field or a plane](scenes.md#gpu-fields-and-planes).
Leave `format` out. A plane then follows the output, which differs between machines.
A layer with a vertex shader can set `vertices` and `instances` to draw repeated geometry. Omit both to use a full-screen effect.

`letters` draws the words of the element. Use it as a picture to press, tear or light them.
Folly reads the words again when the words, their look, their size or a font changes.
Pass `ignore_mutation(record)` in the options for words that change all the time.

## What a shader gets

A shader gets the bindings that it declares, by name:

- `win`, a uniform struct. Declare only the fields that you use, in any order.
- Each picture, and each field that the layer reads, as a `texture_2d<f32>`.
- `<name>_sampler` for each of those. URL pictures and fields repeat as a mirror. Drawn pictures stop at their edge.

| Field of `win` | Type | Value |
| --- | --- | --- |
| `resolution` | `vec2f` | The pixels of this layer. |
| `pixel_ratio` | `f32` | Pixels for each CSS pixel. `resolution / pixel_ratio` is the size in CSS pixels. |
| `frame_inset` | `vec2f` | From the edge of the canvas to the element, in CSS pixels. |
| `frame_radius` | `f32` | `radius` from the definition. |
| `time` | `f32` | Seconds since the window opened. Zero with reduced motion. |
| `intensity`, `motion` | `f32` | The authored strength and motion. `motion` is zero with reduced motion. |
| `scheme` | `f32` | 0 on a light page, 1 on a dark page. |
| `accent` | `vec4f` | A colour and its strength. |
| `seed` | `f32` | The same for each window of this name. Set `data-folly-window-seed` to change it. |
| `awake` | `f32` | Declare this field to blend from native ink at 0 to the complete effect at 1. With reduced motion the first value is 1. |
| `ink_box` | `vec4f` | With `letters`: the padding around the words on both axes, then the size of the picture, in CSS pixels. |

## Style

The page sets the look with CSS on the element, or on its `panel`:

| Property | Default |
| --- | --- |
| `--folly_window_scheme` | The colour scheme that the reader prefers |
| `--folly_window_accent` | The colour of the words |
| `--folly_window_accent_strength` | 1 |
| `--folly_window_limit_x`, `--folly_window_limit_y` | No limit. On a screen up to 768 px wide, 0.75rem and 1.5rem |

The limits hold the canvas back where the page has no room beside its words.

A window that draws the words itself hides the native ones. Hide them only while it is live, and never while Folly reads them:

```css
[data-folly-window="slab"][data-folly-window-state="live"]:not([data-folly-capture]) {
  color: transparent;
}
```

## Options of the page

`open_window(element, definition, options)` accepts:

- `pictures`: replaces pictures of the definition by name.
- `open_gpu`: the [device opener](lifecycle.md#open-a-shared-device) of the page.
- `panel`: the element inside that carries the effect marks and the CSS properties. The default is the element.
- `ignore_mutation(record)`: returns true for a change that is not a change of the words.

## Motion and rest

`motion` runs once for each opening. It returns `{ step(seconds), dispose() }`.
Folly calls `step` once for each frame, before the first layer draws. Change the fields of `win` there.
Return true while something still moves.
`pointer_light` from `scripts-of-folly/window` is a ready one: `win.light` follows the pointer.

Windows that declare `win.awake` wait for viewport entry. Folly starts visible effects near the center first.
A `still` window rests when the blend is complete and `step` returns false. Call `wake()` to start it again, for example from a pointer event.
A window without `still` always moves. With reduced motion, no window moves and `step` does not run.

## States

`data-folly-window-state` and the `state` property show one of these:

```mermaid
stateDiagram-v2
    [*] --> waiting
    waiting --> opening : near the screen
    opening --> live : first picture drawn
    opening --> waiting : left the screen
    live --> waiting : away for 450 ms, or forced colours
    opening --> native : failure
    live --> opening : device loss
    live --> native : failure or stop
    waiting --> native : stop
    waiting --> disposed
    opening --> disposed
    live --> disposed
    native --> disposed
```

Only a live window holds a canvas that shows. A waiting window holds no GPU resources.
If the device is lost, native text stays visible until a replacement draws its first picture.
A fatal failure, a browser policy that blocks WebAssembly, or an explicit `stop()` leaves the window native until you call `dispose()`.
One failed window does not stop another. The console names the window and the cause.

`bun run gpu:compare --windows <directory>` checks each of these on both backends.
