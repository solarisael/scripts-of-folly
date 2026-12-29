# Scripts of Folly manual

A writer can change the meaning of a passage without changing its words. Consider the question in [The shore](../examples/book/shore.md).
On the first visit, the question appears in plain text. After the reader opens [The letter](../examples/book/letter.md), the question whispers.
The reader remembers the discovery. The renderer only receives the text and its current treatment.

## Choose a path

| I want to… | Start here |
| --- | --- |
| Write a discovery, reveal text or make water respond to touch | [Write a book](writing.md) |
| Choose a treatment, combine effects or mark a block | [Effect catalogue](effects.md) |
| Connect a site, an editor or a Markdown publisher | [Web integration](integration.md) |
| Compile chapters, embed a reader or keep a bookmark | [Book runtime](reader.md) |
| Follow a phrase from browser layout to the display | [Rendering and frame budget](rendering.md) |
| Understand the math or change a program | [Shaders](shaders.md) |
| Handle navigation, cancellation, device loss or disposal | [Lifecycle](lifecycle.md) |
| Compose images, fields, planes and backdrops | [Scene layers](scenes.md) |
| Draw and pick nodes and edges in 3D | [Spatial scenes](spatial.md) |
| Put a stone, a pane or another scene behind a block of words | [Windows](windows.md) |
| See how one effect is made, and copy it | [Plaque playbook](../src/playbooks/plaque/README.md) |
| Reveal a page or replace a sentence | [Transitions](transitions.md) |
| Repeat a measurement or diagnose a pause | [Performance and verification](performance.md) |
| Check JavaScript and WGSL rules | [Lint checks](lint.md) |

## Where the paths meet

```mermaid
flowchart TD
    Loom[Loom editor] -->|Preview| DOM[Browser text and effect marks]
    Loom -->|Published Markdown| Site[Astro and Remark]
    Site --> DOM
    Chapters[Book manuscripts] --> Compiler[Native Rust compiler]
    Compiler --> JSON[Chapter files]
    JSON --> Reader[WebAssembly reader]
    Save[Local bookmark] <--> Reader
    Reader -->|Resolved passage| Host[JavaScript host]
    Host --> DOM
    DOM --> Text[Native text and typography]
    DOM --> Capture[Capture visible and nearby ink]
    Capture --> Page[Shared text and scene renderer]
    Scenes[Active scene compositions] --> Page
    Page --> GPU[WebGPU or WebGL2]
    GPU -->|Successful text draw| Tiles[Canvas inside each text target]
```

The two publication paths accept different inputs. The web plugin converts markers to HTML. The book compiler checks a limited manuscript grammar.
The book host builds fresh elements from a passage. Both paths use the same browser renderer for text effects.

A discovery changes the book state. A ripple changes the image for a short time. A route change replaces content in a document.
These events have different owners. For example, a GPU failure must not erase a discovery.

## Proposed extensions

**Tear** (Portuguese for *loom*) is the planned independent authoring workstation.
The [editor boundary](integration.md#tear-and-the-engine) explains how a draft and its published version should use the same engine.
The diagram above shows the current Loom. Folly works without either editor.

These designs are separate from the release guides. The current parser does not accept the proposed syntax.

- [Ordered effects](ordered-effects.md): distinguish effects on one material from filters that take the previous image as input.
- [Narrative model](narrative-model.md): separate story time, reading order, viewpoint and the history of a discovery.

Folly defines how a manuscript resolves into a view. The editor owns the writing tools. The host owns accounts, sharing and protected delivery.

## Design history

The [book and renderer plan](next_plan.md) and the [scene planes plan](scene_planes_plan.md) record proposals and alternatives.
Use the guides above for behavior in this release. For example, the sample loads all chapter files when it opens the book.
Separate files do not imply chapter streaming.

[Repository home](../README.md) · [Package entry points](../package.json) · [Live reader](https://solarisael.com/folly/) · [Stress page](https://solarisael.com/folly/stress.html?effect=mixed&voices=32)
