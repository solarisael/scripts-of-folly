# Scripts of Folly

Scripts of Folly adds effects to text on the web. Its optional book reader lets a discovery change how an earlier passage reads.

In [The Shell](https://solarisael.com/folly/), touch the water. Break the seal. Return to the shore and read the question again.

```md
{{fx:whisper?letter}}Are you there?{{/fx}}
```

The reader sees plain words until they discover `letter`. Then the same words whisper. The [two chapters](examples/book/) show both sides of that rule.

## Start here

- **Write a book:** [Build the sample and write a passage](docs/writing.md). Choose from the [effect catalogue](docs/effects.md).
- **Add effects to a site:** [Install Folly and connect a publisher](docs/integration.md). GPU effects include a small inline WebAssembly engine. They do not need the book reader.
- **Embed a book:** [Load chapters, keep bookmarks and release the reader](docs/reader.md).
- **Build an interactive atlas:** [Draw and pick a spatial scene](docs/spatial.md) with the shared camera, frame clock and GPU.
- **Work on the engine:** Follow a phrase through [capture and rendering](docs/rendering.md). Check [resource ownership](docs/lifecycle.md) before you change a lifetime.

The [manual](docs/README.md) includes the architecture, shader math, scenes, transitions, benchmarks and checks. It separates current behavior from design proposals.
