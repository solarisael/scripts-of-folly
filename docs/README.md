# Scripts of Folly manual

A writer can change the meaning of a passage without changing its words. Consider the question in [The shore](../examples/book/shore.md).
On the first visit, the question appears in plain text. Break the seal in [The letter](../examples/book/letter.md) and return to the shore. Now the question whispers.
The reader remembers the discovery. The renderer only receives the text and its current treatment.

## Choose a path

| I want to… | Start here |
| --- | --- |
| Write a discovery, reveal text or make water respond to touch | [Write a book](writing.md) |
| Choose a treatment, combine effects or mark a block | [Effect catalogue](effects.md) |
| Apply a filter to the result of another web effect | [Ordered text effects](ordered-effects.md) |
| Connect a site, an editor or a Markdown publisher | [Web integration](integration.md) |
| Compile chapters, embed a reader or keep a bookmark | [Book runtime](reader.md) |
| Trace a decision from the browser to Rust and back | [Document engine](engine.md) |
| Follow a phrase from browser layout to the display | [Rendering and frame budget](rendering.md) |
| Understand the math or change a program | [Shaders](shaders.md) |
| Handle navigation, cancellation, device loss or disposal | [Lifecycle](lifecycle.md) |
| Compose images, fields, planes and backdrops | [Scene layers](scenes.md) |
| Draw a 3D atlas, pick nodes and control the camera | [Spatial scenes](spatial.md) |
| Put a stone, a pane or another scene behind a block of words | [Windows](windows.md) |
| See how one effect is made, and copy it | [Plaque playbook](../src/playbooks/plaque/README.md) |
| Reveal a page or replace a sentence | [Transitions](transitions.md) |
| Prepare nearby pages and restore a parked page on Back | [Zone streaming](zones.md) |
| Keep the pages that the reader left and burn through to the next | [Shadow zones](zones.md#keep-the-zones-in-the-document) |
| Limit GPU memory, cap a frame rate or show a loading thread | [Document engine](engine.md#how-much-gpu-memory-can-the-page-hold) |
| Repeat a measurement or diagnose a pause | [Performance and verification](performance.md) |
| Check JavaScript and WGSL rules | [Lint checks](lint.md) |

## Where the paths meet

```mermaid
flowchart TD
    Loom[Loom editor] -->|Preview| DOM[Browser text and effect marks]
    Loom -->|Published Markdown| Site[Astro and Remark]
    Site --> DOM
    Chapters[Book manuscripts] --> Compiler[Native Rust compiler]
    Compiler -->|Chapter JSON| Reader["folly-runtime: WebAssembly reader"]
    Reader -->|Resolved passage| Host[JavaScript book host]
    Save[Local bookmark] <--> Host
    Host --> DOM
    DOM --> Text[Native text and typography]
    DOM -->|Capture ink| Page[JavaScript text and scene renderer]
    Scenes[Windows and scene layers] --> Page
    Atlas[3D atlas and controls] --> Page
    Router[JavaScript zone router] -->|Replace page content| DOM
    subgraph Engine["folly-engine: inline WebAssembly"]
        State[DocumentEngine]
        State --> Routes[Route epoch and zone residency]
        State --> Frames["Frame clock, budget and awakening"]
        State --> World[Spatial camera and picking]
    end
    Routes <-->|Navigation| Router
    Frames <-->|Frame requests and decisions| Page
    World <-->|World data and input| Atlas
    Page --> GPU[WebGPU or WebGL2]
    GPU -->|Successful text draw| Tiles[Canvas inside each text target]
```

The web plugin converts markers to HTML. Website Markdown supports sequences such as `glow>blur`.
Use `scripts-of-folly/sequence` to check them. The book compiler does not accept `>`.

The optional `folly-runtime` reader resolves discoveries. The book host builds the passage in HTML and stores the bookmark.
Both publication paths use the same text renderer. A GPU failure must not erase a discovery.

The [document engine](engine.md) sets the frame budget and decides when windows wake. JavaScript reads `data-site-fps` and requests browser frames.
A route epoch (`RouteEpoch`) identifies work for the current route. The router keeps the same zone ID (`ZoneId`) when it restores a parked page.
The [atlas](spatial.md) keeps node and edge data on the GPU. Moving only the camera changes the projection without another upload of those records.

## Proposed extensions

**Tear** (Portuguese for *loom*) is the planned independent authoring workstation.
The [editor boundary](integration.md#tear-and-the-engine) explains how a draft and its published version should use the same engine.
The diagram above shows the current Loom. Folly works without either editor.

The [narrative model](narrative-model.md) proposes separate rules for story time, reading order, viewpoint and discovery history.
The book compiler does not accept the proposed syntax.

## Design history

The [book and renderer plan](archive/next_plan.md) and the [scene planes plan](archive/scene_planes_plan.md) are superseded.
Use the guides above for current behavior. For example, zone streaming applies to pages. The sample book loads all chapters when it opens.

[Repository home](../README.md) · [Package entry points](../package.json) · [Live reader](https://solarisael.com/folly/) · [Stress page](https://solarisael.com/folly/stress.html?effect=mixed&voices=32)
