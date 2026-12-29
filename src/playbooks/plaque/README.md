# Plaque

Words carved into a slab of worn marble. Old gold survives in some of the letters.
One light falls across the stone. It follows the pointer and comes to rest when the pointer stops.

```md
{{fx:plaque:remnant}}

Here lies the one who asked.

{{/fx}}
```

```js
import "scripts-of-folly/styles.css";
import { open_window } from "scripts-of-folly/window";
import { plaque } from "scripts-of-folly/playbooks/plaque";

for (const panel of document.querySelectorAll(".sol__block_fx_plaque")) open_window(panel, plaque);
```

The page shows the words on a plain slab first. When the slab comes into view, the marble and gold appear around the same letters.
If the reader prefers reduced motion, the first GPU picture shows the finished carving.
Without a GPU, the plain slab stays in place.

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
- **Another effect:** copy this folder, then add its shader to `scripts/build_glsl.js`, its exports and its `wgsl:check` entry to `package.json`, and its styles to `src/css/index.css`.

The padding above and below the words is `air` in the shader. Change both together.

[Windows](../../../docs/windows.md) explains the definition, the states and what a shader gets.
