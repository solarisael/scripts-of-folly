# Plaque

Plaque draws carved letters in marble. A light follows the pointer.
Use this block marker in [web Markdown](../../../docs/integration.md), not in a book chapter:

```md
{{fx:plaque:remnant}}

Here lies the one who asked.

{{/fx}}
```

```js
import "scripts-of-folly/styles.css";
import { open_window } from "scripts-of-folly/window";
import { plaque } from "scripts-of-folly/playbooks/plaque";

const plaques = Array.from(document.querySelectorAll(".sol__block_fx_plaque"),
  panel => open_window(panel, plaque));
```

Call `dispose()` on each handle before you remove the panels.

The page shows native text until the first GPU frame is ready.
The [document engine](../../../docs/engine.md) drives `win.awake` from `0` (plain panel) to `1` (finished carving).
Reduced motion skips the fade. A restored [zone](../../../docs/zones.md) with a saved window image starts at `1`.
When the carving and light settle, the window stops requesting frames.
If WebAssembly or GPU rendering is unavailable, the native text stays visible.

## What is in this folder

| File | What it does |
| --- | --- |
| [index.js](index.js) | The definition: pictures, layers, light. Start here. |
| [forms.js](forms.js) | The named shapes. It loads no shader, so an editor can list them. |
| [plaque.wgsl](plaque.wgsl) | The stone, the carving and the light. |
| [styles.css](styles.css) | The slab without a GPU, and when the native letters hide. |
| `stone.webp` | The marble. |
| [bake_stone.py](bake_stone.py) | Makes the marble in Blender. |
| `*.generated.js` | Written by `bun run glsl:build`. Do not edit them. |

## Forms

`worn` is the default. `remnant` lost its top. `shard` is a piece from the middle of a larger stone.
A form is a few numbers in [forms.js](forms.js). The comment there explains each one. The same numbers always cut the same stone.

To add a form, add an entry to `PLAQUE_FORMS`. Its name works in the marker at once.

## How the stone is made

The shader builds one height for each point, in CSS pixels, and lights the slope.

1. **The marble** is a baked picture. Red is how dark the vein is, green is the warm ore beside it, blue is the height of the polish.
2. **The letters** are the words of the page. The shader reads them as a picture and cuts them into the height.
3. **The worn passages** above and below are the same letters, turned, slid apart and almost flat. Nobody can read them.
4. **The breaks** are flat faces that meet at sharp ridges. A wound deeper than the slab goes through it and changes the outline.
5. **The light** is the morning and the pointer. The surface is honed and not polished: only the gold glints.

## Change it

- **Another stone:** pass `{ pictures: { stone: url } }` to `open_window`. Keep the three channels.
- **Another font or size:** set `--folly_plaque_font` and `--folly_plaque_size`.
- **Another marble:** edit [bake_stone.py](bake_stone.py), then run it from the repository root:
  `blender -b --factory-startup --python-exit-code 1 -P src/playbooks/plaque/bake_stone.py`

Keep the vertical padding in [styles.css](styles.css) equal to `air` in the shader.

## Check the shader

Use the [shader build tools](../../../docs/shaders.md#regenerate-and-check-a-change) from the repository root.
Edit [plaque.wgsl](plaque.wgsl) for both WebGPU and WebGL2.

```sh
bun run wgsl:check
bun run glsl:build
bun run glsl:check
bun run check:playbook-shaders
```

The last command needs a WebGPU device. To compare the finished plaque on both backends, set `CHROME_PATH` and run `bun run gpu:compare --atlas`.

For a new playbook, register its shader in `PLAYBOOK_SHADERS` in [build_glsl.js](../../../scripts/build_glsl.js).
Add its exports and `wgsl:check` entry to [package.json](../../../package.json). Import its styles in [index.css](../../css/index.css).
See [Windows](../../../docs/windows.md) for the window states and shader inputs.
