# Scripts of Folly

Scripts of Folly adds effects to text on the web. Its optional book reader lets a discovery change how an earlier passage reads.

In [The Shell](https://solarisael.com/folly/), touch the water. Break the seal. Return to the shore and read the question again.

```md
{{fx:whisper?letter}}Are you there?{{/fx}}
```

The reader sees plain words until they discover `letter`. Then the same words whisper. The [two chapters](examples/book/) show both sides of that rule.

## Start here

- **Write a book:** [Build the sample and write a passage](docs/writing.md). Choose from the [effect catalogue](docs/effects.md).
- **Add effects to a site:** [Connect a publisher](docs/integration.md). Use [ordered effects](docs/ordered-effects.md) to blur a word and its glow together.
- **Embed a book:** [Load chapters, keep bookmarks and release the reader](docs/reader.md).
- **Build an interactive atlas:** [Draw and pick nodes in 3D](docs/spatial.md). Import `attach_atlas_controls` from `scripts-of-folly/spatial` for pointer, touch and keyboard input.
- **Navigate between pages:** [Stream zones](docs/zones.md) to prepare nearby pages and restore a parked page on Back.
- **Work on the renderer:** Follow a phrase through [capture and rendering](docs/rendering.md). Check [resource ownership](docs/lifecycle.md) before you change a lifetime.

GPU effects and scenes share an inline WebAssembly [document engine](docs/engine.md). They do not need the separate book reader.

The [manual](docs/README.md) covers the architecture, shader math, scenes, transitions and checks. See [design history](docs/README.md#design-history) for archived plans.
