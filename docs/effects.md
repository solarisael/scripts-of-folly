# Text and block effects

[Manual](README.md) · [Write a book](writing.md) · [Integrate a website](integration.md) · [Shader details](shaders.md)

Put `{{fx:whisper}}` before the words. Put `{{/fx}}` after them.
This line from [The shore](../examples/book/shore.md) works in both formats:

```md
From the very last step, a voice said {{fx:whisper}}stay.{{/fx}}
```

Whisper sets *stay.* in italics. A band of clear ink moves through a faint mist.
The italics remain if the GPU cannot draw the mist.
Keep the meaning in the words. Do not make a color or a movement the only clue.

## Choose the right syntax

**Website Markdown** uses a vertical bar to combine effects:

```md
She held the shell up to the {{fx:glow|float}}light{{/fx}}.
```

**Book Markdown** uses a plus sign:

```md
## The shore {#shore}

She held the shell up to the {{fx:glow+float}}light{{/fx}}.
```

Use each name once in a stack. Do not combine `rainbow` with `gradient` or `shake` with `float`.
The shader applies effects in a fixed order. Reversing a valid stack does not reverse the paint order.

- **Website:** Use the [Folly remark plugin](../src/markdown/remark.js) or the [Markdown tree transform](../src/markdown/text_effects_markdown.js). The browser entry alone does not parse Markdown. The website accepts all 23 text effects, 14 block effects and the controls below.
- **Book:** Use the exact lowercase text names below. Keep each run inside one paragraph. Do not nest markers. Do not use blocks, aliases, color values or numeric controls. The [chapter compiler](../crates/folly-compiler/src/compile.rs) and [material rules](../crates/folly-core/src/lib.rs) reject invalid runs.
- **Book only:** Use `!fact` for a discovery and `?fact` for a condition. For example, `{{fx:whisper?letter}}Are you there?{{/fx}}` starts as plain text. `{{fx:plain?letter}}Dear me,{{/fx}}` starts hidden. See [The letter](../examples/book/letter.md) for the discovery.

## Choose a text effect

The [effect contract](../src/js/contract.js) lists the names. The last column shows the website controls that affect each treatment:
**I** = visual intensity, **M** = amount of motion, **S** = speed, **C** = accent color.

| Name | What the reader sees | Controls |
| --- | --- | --- |
| `glow` | A soft light around the letters. The outer light rises like heat. | I M S C |
| `neon` | A bright rim close to the strokes and a faint reflection below them. | I M S C |
| `shadow` | A cast shadow that moves as if a lamp swings above the line. | I M S C |
| `rift` | A moving patch of ink behind the words. The letters change contrast over the dense part. | I C |
| `chroma` | Pink and blue copies on opposite sides of each stroke. No movement. | I |
| `blur` | Soft edges instead of sharp letters. | I |
| `flicker` | The letters dim and recover in short, uneven bursts. | M S |
| `rainbow` | A fixed band of changing hues across the phrase. | I |
| `gradient` | A horizontal blend from lighter ink toward the accent. | I C |
| `aura` | A fine outline around the word, with a wide haze and rising specks. | I M S C |
| `etch` | Grainy, recessed letters with a dark lip and a moving highlight. | I M S |
| `whisper` | Faint, spaced italics. A breath clears the letters from left to right. | I M S C |
| `sigil_pulse` | A flash, a small lift and two fading rings around the word. | I M S C |
| `veil` | A layer of frost with a diagonal streak of light. | I M S C |
| `cadence` | Medium-weight serif italics for a distinct speaking voice. | Fixed type |
| `cadence_soft` | Lighter serif italics with closer spacing. | Fixed type |
| `cadence_oracular` | Small, widely spaced inscription letters. A light crosses the line under rising wisps. | I M S |
| `cadence_childlike` | Upright, handwritten type. | Fixed type |
| `wiggle` | The phrase rocks and bobs in one piece. | I M S |
| `float` | The phrase glides away from the baseline and returns. | I M S |
| `shake` | The phrase jumps between four positions. | I M S |
| `glitch` | Abrupt jumps with pink and blue edges. | I M S |
| `drown` | The ink bends, sinks and comes back through ripples and moving highlights. | I M S C |

Keep `wiggle`, `float`, `shake`, `glitch` and `drown` short. Each moves one inline box.
The [text styles](../src/css/text.css) request Cormorant Garamond for the two italic Cadences, Cinzel for Oracular and Syne Tactile for Childlike.
Supply these fonts on the page if you need the exact faces. Otherwise the browser uses a fallback font.
The three fixed treatments use native type alone. Oracular also uses a shader.

## Adjust a website effect

Start with the name alone. Add values after a colon to change the whole stack.

```md
She said {{fx:whisper:0.7:1:0.5}}stay.{{/fx}}

The {{fx:glow|float:1.2:0.4:0.8:gold}}shell{{/fx}} rose from her palm.

The {{fx:glow=1.4/#fc0|float=1/0.4/0.7}}shell{{/fx}} rose from her palm.
```

1. The first number sets **intensity**. It changes the treatment, not always the brightness. More Whisper makes the resting text fainter.
2. The second number sets **motion**. It can change travel, drift or a change in opacity.
3. The third number sets **speed**. At `0.5`, a Whisper breath repeats every ten seconds instead of five.

Each number defaults to `1`. Use unsigned decimals from `0.2` to `5`.
The parser limits values to this range. `0` becomes `0.2`; it does not turn an effect off.
Empty fields do not reserve a position. To change only speed, use `:1:1:0.5`.
A site can scale or limit these values. See [parameter resolution](../src/gpu/parameters.js).

Use `=` after a name for settings that apply to that effect alone. Separate its values with `/`.
In the last example, Glow gets intensity `1.4` and a gold accent. Float gets motion `0.4` and speed `0.7`.
An effect setting replaces the corresponding stack setting. It does not multiply it.

Add one color per set of values. Its position does not change the order of the numbers.
Use a named color such as `gold`, or a hex color with 3, 4, 6 or 8 digits.
The shader uses RGB, not the color's alpha as an opacity control.
The [value parser](../src/markdown/text_markers/values.js) also accepts these site colors:

- `accent` and `accent_alt` use `--site_style_accent` and `--site_style_accent_alt`.
- `albedo`, `citrinitas`, `codex`, `nigredo` and `rubedo` use the corresponding `--color-` property, such as `--color-rubedo`.

Use the color on the effect that needs it. For example, `{{fx:glow=gold|shadow=navy}}seal{{/fx}}` gives each layer a different tint.
A color does not replace every stroke. Whisper tints the mist. Gradient changes the end of the blend.

### If a marker appears as text

Check the closing marker first. Check the stack separator next.
The [website parser](../src/markdown/text_markers/descriptor.js) keeps the first valid name in a conflict.
It can drop a duplicate, an invalid token or an unsupported color. The remark plugin reports these changes when it can keep a valid effect.
If no name survives, the inline marker stays as text. An invalid stack value, a fourth number or a second stack color also leaves the marker as text.

The website accepts dashed names such as `sigil-pulse` and ignores case.
It can [nest inline markers](../src/markdown/text_markers/inline.js) in one text node. Use nesting to change only part of a phrase:

```md
{{fx:shadow}}Someone down there was {{fx:glow=gold}}listening{{/fx}}, too.{{/fx}}
```

For the same words, use a stack instead. Keep the marker and its text together. Markdown formatting can split text into separate nodes.

## Choose water for a book

Use `{{fx:drown}}sink{{/fx}}` for water that the shader calculates as it draws. This form also works on websites and in stacks.
With the ink as the accent, light letters give white water and dark letters give black water.
A distinct accent gives colored water with pale blue highlights.

[The landing in the sample book](../examples/book/shore.md) uses two more forms:

```md
She touched the {{fx:drown:reactive}}water{{/fx}}.

{{fx:drown:baked}}The whole staircase shivered.{{/fx}}
```

Use each form on its own. Both play a stored water loop. Only the reactive word starts a wave.
Tap the word. For keyboard input, focus the word. Press Enter or Space.
The wave crosses nearby baked and reactive words in the same passage.
A new wave replaces the previous wave within reach. Reduced motion keeps the water still.
Without GPU effects, the words remain readable. See [the reader](reader.md) for the water file.

## Choose a website block

Put the opening and closing markers in separate paragraphs. Leave a blank line on each side of the content.
Use ordinary Markdown inside the block. For example, the Quest Log draws a line beside each list item:

```md
{{fx:quest_log:1.2}}

**The shell**

- Find the last step.
- Break the seal.
- Return to the shore.

{{/fx}}
```

Use one block name. Use colon values for the whole panel, not `name=value`.
Intensity affects borders and light. Motion and speed affect animated treatments such as the CSS terminal scan.
Blocks do not accept marker colors. The [block styles](../src/css/overlay.css) use the site theme.
These blocks format your content. They do not create game state or controls.

| Name | Treatment and use |
| --- | --- |
| `terminal` | Monospace output on a dark panel with scan lines. The [terminal renderer](../src/terminal/runtime.js) can draw a separate GPU background. |
| `stat_screen` | Dark rows without bullets. Equal-width digits keep measurements easy to compare. |
| `game_screen` | Light from the upper right. Headings and the first paragraph use capitals. |
| `quest_log` | A vertical accent beside each task in a list. |
| `skill_popup` | A bright upper edge and a pool of light for a new ability. The panel stays in the page. |
| `inventory` | Shaded item rows with equal-width digits for counts. |
| `combat_feed` | Accent bars, highlighted bold text and event labels. Also works inline. |
| `status_effects` | A grid of separated, outlined conditions. |
| `system_warning` | An amber border, a heavier top edge and a capitalized first item. |
| `memory_fragment` | A dashed frame and muted colors for a recollection. |
| `admin_trace` | Dim monospace text against a dark background. |
| `party_roster` | Outlined rows without bullets for names and roles. |
| `map_ping` | A pool of light at the lower center for a location. |
| `plaque` | Words carved into worn marble. Its [playbook](../src/playbooks/plaque/README.md) lights the stone. |

`plaque` can take one word after its name, before any numbers: `{{fx:plaque:remnant:1.2}}`.
Folly writes the word to `data-text-fx-form`. The playbook decides what each form looks like and warns about a word it does not know.

Only `combat_feed` can join an inline text stack:

```md
The tide turned. {{fx:combat_feed|glow=gold}}[BUFF] +2 Resolve{{/fx}}
```

The [combat label formatter](../src/js/text/combat.js) recognizes whole words with or without brackets.
It ignores case. It supports `CRIT`, `MISS`, `BUFF`, `DEBUFF`, `BLOCK`, `DODGE`, `IMMUNE`, `RESIST`, `MEGA_CRIT`, `OVERKILL`, `TRUE_DAMAGE`, `GUARD_BREAK` and `EXECUTE`.
