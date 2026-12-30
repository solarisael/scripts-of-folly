# Write and publish a book

[Manual](README.md) · [Embed the reader](reader.md) · [Text effects](effects.md)

A book contains one or more chapters. Each chapter is a UTF-8 Markdown file. Each passage fills one page of the reader. **Previous** and **Next** follow the order of the passages, even across chapters.

## Build the sample

Use Bun 1.4.4 and rustup. Run these commands from the repository root.
The [toolchain file](../rust-toolchain.toml) selects Rust 1.100.1 and the `wasm32-unknown-unknown` target.
The binding generator must match [the Rust dependency](../Cargo.toml).

```sh
bun install --frozen-lockfile
rustup toolchain install --no-self-update
cargo install wasm-bindgen-cli --version 0.2.121 --locked
bun run book:build
```

Serve `dist/book/` over HTTP. For example, with Python 3:

```sh
python3 -m http.server 8000 --bind 127.0.0.1 --directory dist/book
```

Open `http://127.0.0.1:8000/index.html` in a browser with JavaScript and WebAssembly.
Serve the book reader (`folly_bg.wasm`) as `application/wasm`. The reader needs this file even with GPU effects off.

For [web effects outside a book](effects.md), you do not need Rust or the book reader.
The package includes the prebuilt [document engine](engine.md) (`folly-engine`) as inline WebAssembly. It needs no separate download.

### Read the sample

Start with a fresh bookmark, for example in a new browser profile. The sample uses [shore.md](../examples/book/shore.md) and [letter.md](../examples/book/letter.md).

1. Read **The shore**. The question uses plain text. Only “stay.” uses Whisper.
2. Select **Next** to reach **The landing**.
3. Tap **water**. With GPU effects and motion on, a wave crosses the nearby words.
4. Select **Next** to reach **The letter**.
5. Select **She broke the seal.** The letter appears. The button becomes plain text.
6. Close the page. Open the same URL again. If the browser saved your place, the letter stays open.
7. Select **Previous** twice. The question now uses Whisper too.

Add `?gpu=off` to the URL to read with native text. You can still open the letter. The sample keeps bookmarks in this browser for this site. If a bookmark does not fit the book, the sample leaves it unchanged. See [bookmark handling](reader.md#save-and-restore).

## Write two chapters

Save this text as `one.md`:

```md
## The gate {#gate}

A {{fx:glow+float}}light{{/fx}} moved above the gate.

{{fx:whisper?key}}Come in.{{/fx}}
```

Save this text as `two.md`:

```md
## The well {#well}

A key lay under the {{fx:drown:reactive}}water{{/fx}}.

{{fx:rift!key}}Take the key.{{/fx}}

{{fx:plain?key}}Go back to the gate.{{/fx}}
```

Build the chapters in reading order:

```sh
FOLLY_BOOK_ID=the-gate FOLLY_BOOK_OUT=dist/the-gate bun run book:build one.md two.md
```

Serve `dist/the-gate/` instead of `dist/book/`. Take the key at the well. Return to the gate to see the change in “Come in.”

The [build script](../scripts/build_book.js) uses the sample chapters only when you give it no files. `FOLLY_BOOK_OUT` defaults to `dist/book/`. `FOLLY_BOOK_ID` defaults to `the-shell` for the sample. For other books, it defaults to the first file name without its final extension. Set the ID explicitly to keep it independent of file names and chapter order.

## Passage and marker rules

- Start each passage with a level-two heading, for example `## The landing {#landing}`. Give it a title and at least one paragraph with text. Do not put prose before the first heading.
- Use the same ID rules for books, passages and facts. Start with a lowercase ASCII letter. After that, use only lowercase ASCII letters, digits and hyphens. Each passage ID must be unique across the book.
- Separate paragraphs with blank lines. A single line break can continue a paragraph. Do not use Markdown hard breaks, such as two spaces before a line break.
- Use plain text. The [chapter compiler](../crates/folly-compiler/src/compile.rs) rejects Markdown formatting such as emphasis, links, lists, code and HTML. Use `\*` for a literal asterisk where Markdown would start emphasis.
- Put a marker around a nonempty text run: `{{fx:whisper}}stay.{{/fx}}`. Close it in the same paragraph. Do not nest markers. Keep `{{` and `}}` for markers only. Do not use markers in titles.
- Use one of the 23 [text effect names](../crates/folly-core/text_effects.json). Join names with `+` without spaces, as in `{{fx:glow+float}}light{{/fx}}`. Do not repeat a name. Do not combine `rainbow` with `gradient` or `shake` with `float`.
- Use [ordered sequences](ordered-effects.md) and block markers such as `plaque` on web pages only. The book compiler does not accept them.
- Use `plain`, `drown:baked` and `drown:reactive` alone, not in a stack. The ordinary `drown` effect can join a stack.

## Discover facts

A fact records a discovery. Put one `!fact` or `?fact` after the effect name or stack. Do not put both on one run.

| Run | Before discovery | After discovery |
| --- | --- | --- |
| `{{fx:rift!letter}}Break the seal.{{/fx}}` | A button with Rift | Plain text, no button |
| `{{fx:whisper?letter}}Are you there?{{/fx}}` | Plain text | Text with Whisper |
| `{{fx:plain?letter}}Dear me,{{/fx}}` | No text | Plain text |

Give each discovery button a label with visible text. Provide at least one `!letter` in the book for every use of `?letter`. The discovery can come in a later chapter. One discovery changes all runs that use that fact, including other buttons for the same fact. It does not turn the page.

The reader omits a paragraph if only white space remains. Put the whole paragraph inside `plain?letter` to hide it, including its punctuation. Keep the instructions for finding the button visible. Facts change the text, not which passages the reader can visit.

## Choose water

| Marker | What the reader does |
| --- | --- |
| `{{fx:drown}}sink{{/fx}}` | Computes the water as the text moves. |
| `{{fx:drown:baked}}sea{{/fx}}` | Plays a loop from `water.bin`. |
| `{{fx:drown:reactive}}touch{{/fx}}` | Plays a loop and accepts input to start a wave. |

Tap or click reactive text. For keyboard input, focus the text and press **Enter** or **Space**. The wave crosses nearby baked and reactive runs in this passage only. A new wave replaces the previous wave on each run within reach. Baked text cannot start a wave. If you add `!fact` to reactive text, the button discovers the fact instead of starting a wave.

The bank has eight loops. The reader uses each loop once per group of eight runs. The passage ID and the order of the displayed water runs determine the selection. A change in line wrapping does not change it. Reduced motion keeps a still picture. With GPU effects off, the words remain readable. See [water files and limits](reader.md#water-files-and-limits).

## Update a release

Keep the book ID, passage IDs and fact names stable when you revise the prose. A bookmark uses IDs, not page numbers. An unrelated book on the same site needs a different book ID.

For a full release, build into a new directory. The build checks the assembled book with the WebAssembly reader. It catches duplicate passage IDs across chapters and missing discoveries. Publish the [complete output](reader.md#build-output) only after the build succeeds.

For a prose-only change, you can replace one chapter without rebuilding the reader. For example, to update `one.md` in the two-chapter book:

```sh
cargo run --locked --release -p folly-compiler -- one.md > dist/the-gate/chapter.new.json && \
  mv dist/the-gate/chapter.new.json dist/the-gate/chapter.json
```

The first file maps to `chapter.json`. The second maps to `chapter-2.json`. Check `book.json` for the order. Never redirect compiler output directly to a live chapter. The shell empties the file before compilation starts.

The [compiler](../crates/folly-compiler/src/main.rs) reports source errors as `file:line: message`. It checks only one chapter. Run the full build after changes to IDs, facts, chapter order or file count. See [performance and browser checks](performance.md) for the sample and stress page.
