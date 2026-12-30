# Embed the book reader

[Manual](README.md) · [Write and build a book](writing.md) · [Performance and browser checks](performance.md)

The native Rust compiler turns a chapter into JSON. Two WebAssembly modules have separate roles:

- [folly-runtime](../crates/folly-runtime/src/lib.rs) supplies `Reader`. It tracks the passage and discovered facts. Load `folly_bg.wasm` even for native text.
- The [document engine](engine.md) (`folly-engine`) schedules GPU effects. The package includes it inline. It does not read chapters or save bookmarks.

The JavaScript `mount_reader` function displays the current view. Your page manages storage, the mount and the `Reader`.

## Build output

Follow [Build the sample](writing.md#build-the-sample) first. The [build script](../scripts/build_book.js) writes to `dist/book/` unless you set `FOLLY_BOOK_OUT`. `CARGO_TARGET_DIR` selects the Rust build directory, not the release directory.

| Output | Use |
| --- | --- |
| `book.json` | Version, book ID and chapter file names in reading order. |
| `chapter.json`, `chapter-2.json`, … | One compiled chapter per input file. |
| `folly.js`, `folly_bg.wasm` | Browser bindings and the Rust reader. Keep these files together. Serve the binary as `application/wasm`. |
| `water.bin` | Water animation data for baked and reactive runs. |
| `index.html`, `main.js`, `book.css` | The sample reader page, application and styles. |
| `stress.html`, `stress.js`, `stress.css` | The stress page and its assets. |
| Additional JavaScript chunks | Shared code and programs that the bundles load on demand. |

Serve the entire directory over HTTP. The [package exports](../package.json) include `scripts-of-folly/book` and `scripts-of-folly/styles.css`.
Use `bun run book:build` to generate the book, `folly.js` and `folly_bg.wasm`. You do not need `engine:build` to publish a book.

### Assemble the book

The sample `book.json` contains file names, not chapter objects:

```json
{"version":1,"id":"the-shell","chapters":["chapter.json","chapter-2.json"]}
```

Fetch each file relative to the manifest. Replace each file name with its parsed JSON object. Keep the original order. Pass the assembled book as a JSON **string** to `Reader.from_book()`.

Each chapter has `version: 1` and a `passages` array. A passage contains `id`, `title` and `paragraphs`. Each paragraph is an array of runs. Each run has `text` and `material`. A run can also have `when` or `discover`. For example, the compiler emits this run for the question on the shore:

```json
{"text":"Are you there?","material":"whisper","when":"letter"}
```

The [shared Rust schema](../crates/folly-core/src/lib.rs) rejects unknown fields, unsupported versions, empty books or chapters, invalid IDs and duplicate passage IDs. It also checks titles, paragraphs, materials and discovery labels. The [reader](../crates/folly-runtime/src/lib.rs) checks each `when` against all `discover` values before it opens the book. The build uses this same `Reader.from_book()` check before it writes the manifest.

For one self-contained chapter, use `new Reader(chapterJson)` instead. Pass the chapter JSON string, not the manifest. Each condition needs a matching discovery in that same chapter. For example, the sample `chapter.json` cannot open alone. The second chapter supplies `letter`.

## Mount a book

Give the reader a dedicated element. Put status messages outside it.

```html
<main id="book"></main>
<p id="status" role="status"></p>
```

This example uses a bundler for package imports and CSS. Serve the generated files at `/book/` on the same site. Run the module after the elements exist. Keep the generated `folly.js` as a browser module beside its `.wasm` file.

```js
import "scripts-of-folly/styles.css";
import { mount_reader } from "scripts-of-folly/book";

const root = document.querySelector("#book");
const status = document.querySelector("#status");
const manifest = new URL("/book/book.json", location.href);
const asset = name => new URL(name, manifest).href;

async function json(url) {
  const response = await fetch(url);

  if (!response.ok) throw new Error(`${url}: ${response.status}`);

  return response.json();
}

async function loadBook() {
  const book = await json(manifest);
  book.chapters = await Promise.all(book.chapters.map(name => json(asset(name))));

  return book;
}

async function openReader() {
  const { default: init, Reader } = await import(asset("folly.js"));
  const [book] = await Promise.all([loadBook(), init()]);
  const reader = Reader.from_book(JSON.stringify(book));
  const key = `folly:book:${book.id}`;
  let saved;

  try {
    saved = localStorage.getItem(key);
  } catch {
    status.textContent = "Cannot read storage. Reading without saving.";
  }

  function on_change(view) {
    if (saved === undefined) return;

    try {
      const next = reader.save();

      if (localStorage.getItem(key) !== saved) {
        status.textContent = "Another tab changed your bookmark. Reload to use it.";
        return;
      }

      localStorage.setItem(key, next);
      saved = next;
      status.textContent = `Saved: ${view.passage.title}`;
    } catch {
      status.textContent = "Cannot save your place. You can still read here.";
    }
  }

  let mounted;

  try {
    mounted = mount_reader(root, reader, {
      gpu: true,
      water_url: asset("water.bin"),
      bookmark: saved,
      on_restore_error() {
        saved = undefined;
        status.textContent = "Cannot use this bookmark. Reading without saving.";
      },
      on_change,
    });
  } catch (error) {
    reader.free();
    throw error;
  }

  window.addEventListener("pagehide", event => {
    if (event.persisted) return;

    mounted.dispose();
    reader.free();
  });
}

openReader().catch(error => {
  status.textContent = "The book could not open.";
  console.error(error);
});
```

The [sample entry](../examples/book/main.js) uses `mounted.initial_index + 1` for the opening passage number and `view.index + 1` on subsequent changes. The [sample CSS](../examples/book/book.css) styles the page, focus indicators and discovery buttons. The package stylesheet supplies the Folly effects, not that page design.

### Mount options

| Option | Default | Behavior |
| --- | --- | --- |
| `gpu` | `true` | Installs the GPU text controller and water input. Use `false` for native text or if the host already manages GPU effects on the root. |
| `water_url` | `"water.bin"` | URL of the water bank. The browser resolves a relative URL against the document base, not the manifest. |
| `general_drown` | `false` | Use `true` to compare the general program with the dedicated program for a single `drown` effect. This does not select the water bank. |
| `bookmark` | None | A saved JSON string for `reader.restore()`. Omit it or pass `null` or `undefined` to open the current passage. |
| `on_restore_error` | None | Receives the restore error. Return normally to open the reader's unchanged state. Without a handler, a rejected bookmark throws and nothing mounts. |
| `on_change` | None | Receives the parsed view after a turn or discovery through the mounted controls. It does not run on initial display, bookmark restoration or a water tap. |

With `gpu: false`, the mount still creates effect spans and discovery buttons. It does not provide water fields or wave input to a separate controller. Use the reader's own controller for the bank treatments.

## Reader lifecycle

```mermaid
flowchart TD
    A[Load manifest and chapters] --> C[Open Reader]
    B[Initialize folly-runtime] --> C
    C --> D{Bookmark available?}
    D -->|No| M[Mount current passage]
    D -->|Yes| R[Restore on mount]
    R -->|Valid| M
    R -->|Invalid| P[Keep original bookmark and disable writes]
    P --> M
    M --> I[Wait for input]
    I -->|Turn or discover| V[Resolve view and replace passage]
    V --> S[Call on_change and save if allowed]
    S --> I
    I -->|Leave permanently| X[Dispose mount]
    X --> F[Free Reader]
```

The [DOM adapter](../src/book/reader.js) uses the view returned by `reader.restore(bookmark)` or, without a bookmark, `reader.current()`. The mount's `initial_index` is the zero-based index of that first view. You do not need another `current()` call to number the page.

The adapter appends an article and navigation buttons. It writes the passage ID to `root.dataset.passageId`. It inserts text as text nodes, not HTML. Mounting does not move focus.

A turn or discovery replaces the passage contents with new nodes. The adapter updates the navigation buttons and focuses the new heading. If a focus handler turns again, makes a discovery or disposes the mount, `on_change` skips the superseded view. A late GPU result for an old node cannot replace the new text. The adapter ignores clicks from detached discovery buttons.

On route exit, call `mounted.dispose()` before `reader.free()`. Disposal removes the reader elements and `data-passage-id`. It releases the controller and water input. It leaves other children of the root in place. You can call `dispose()` again. Free the WebAssembly reader only once. On `pagehide` with `event.persisted`, keep both objects alive for the browser's back/forward cache.

## Use the Reader directly

The following methods return JSON strings. Parse them with `JSON.parse()`. Except for `save()`, each returns a complete view on success.

| Method | Result |
| --- | --- |
| `current()` | Reads the current view without a turn. |
| `next()`, `previous()` | Move by one passage. At either end the reader stays on the boundary passage. |
| `go_to(id)` | Moves to a passage ID. An unknown ID throws without a move. |
| `discover(fact)` | Records an available discovery in this passage. An unknown, absent or previously discovered fact throws. |
| `save()` | Returns the bookmark, not a view. |
| `restore(json)` | Replaces the current progress with a valid bookmark. |

A view has a zero-based `index` across the whole book, `has_previous`, `has_next` and `passage`. The passage contains the resolved paragraphs. A locked effect becomes plain text. A locked `plain` run disappears. The reader omits paragraphs with no visible text. Only available actions retain `discover`. See [Discover facts](writing.md#discover-facts).

Direct method calls do not refresh an existing mount or call `on_change`. Make initial moves before mounting. For custom navigation, render the returned views yourself or dispose the old mount before mounting the updated reader.

## Save and restore

The [sample](../examples/book/main.js) uses `localStorage` under `folly:book:<book-id>` on the current origin. For example, after the reader breaks the seal:

```json
{"version":1,"book":"the-shell","passage":"letter","facts":["letter"]}
```

A standalone chapter uses `chapter:` followed by its first passage ID as its save identity. A full book uses its manifest ID. Keep the same constructor and identity across releases. The reader finds a passage by ID even after a change in order. It saves discovered fact names in sorted order.

`restore()` checks the entire save before it changes state. It rejects malformed data, unknown fields, a different version or book, a missing passage, unknown facts and duplicate facts. Success replaces the old facts rather than merging them. Failure leaves the current passage and facts intact. See the [Rust validation cases](../crates/folly-runtime/src/tests.rs).

- Pass the saved string to `mount_reader` as `bookmark` rather than restoring it separately. If the initial storage read or restore fails, the sample opens at the beginning without writing over the bookmark.
- Save after each turn or discovery. A failed write does not stop reading.
- Compare the stored string with the last value read or written by this tab. If another tab changed or removed it, the sample skips the write. Reload to use the stored progress.

The comparison and write are separate operations. Two tabs can both pass the comparison before either writes. The last write then wins. The sample does not lock storage or merge facts across tabs.

### Graphics preference

The [sample graphics helper](../examples/book/graphics.js) handles `?gpu=off` and `?gpu=auto`. `mount_reader` itself does not read the URL. For a shared tab preference, set the same attribute on the reader and stress pages:

```html
<html lang="en" data-gpu-off-key="folly:gpu-off">
```

With this key, `?gpu=off` stores `1` in `sessionStorage`. `?gpu=auto` removes it. Pages on the same origin in this tab can read the preference. Without a key or access to storage, the URL still controls the current page.

## Water files and limits

The [bank generator](../crates/folly-compiler/src/bin/folly-water.rs) packs eight columns of 32 frames. Each tile measures 64 × 64 pixels. The [loader](../src/gpu/water_bank.js) expects exactly 4,194,304 bytes: a 512 × 2048 RGBA texture. Serve `water.bin` unchanged. A missing file or invalid size leaves affected text in native CSS.

The [GPU runtime](../src/gpu/runtime.js) prepares visible or nearby text. The [backend](../src/gpu/backend.js) requests the bank only for baked or reactive water. The loader shares one pending load per URL within that bank. Procedural `drown` does not need the file.

The [water input code](../src/book/water.js) uses the passage ID to shuffle the eight loops. It avoids adjacent repeats even between groups. It also varies the start phase, speed and horizontal direction. A pointer starts a wave at the contact point. **Enter** and **Space** start it at the center of the run. Reduced motion suppresses the input response.

Each bank run holds at most one active drop. A new drop replaces it if the point lies inside the run's rectangle expanded by 280 CSS pixels on each side. The [water shader](../src/gpu/effects/drown.wgsl.js#L205-L234) moves the wave front outward by 260 CSS pixels over 1.2 seconds. It fades the wave as it travels. The input rectangle is not the visible radius.

For coverage, see the [DOM tests](../test/book/reader.test.js), [water tests](../test/book/water.test.js) and [browser check](../scripts/check_book.js). The browser check also turns the page during a delayed bank request. See [Performance and browser checks](performance.md) for commands.
