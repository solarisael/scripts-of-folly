# Web integration, the Loom and Solarisael

[Manual](README.md) · [Effects](effects.md) · [Lifecycle](lifecycle.md)

## Add ink to an HTML page

Use a browser bundler that resolves package exports and CSS imports. Install the library from the repository:

```sh
bun add github:solarisael/scripts-of-folly
```

Keep the resolved revision in your lockfile. Add a marker to the HTML:

```html
<p>From the last step, a voice said <span data-text-fx="whisper">stay.</span></p>
```

Import the styles and the automatic entry in the browser bundle:

```js
import "scripts-of-folly/styles.css";
import "scripts-of-folly/auto";
```

The [automatic entry](../src/js/index.js) processes text, interactions and terminals. It installs Pretext and the GPU controller once.
It observes changes to the document. Leave the original words in the DOM. A visitor must be able to read them without a GPU.

## Control the lifetime yourself

Use explicit imports instead of `auto` when the host controls the document or the GPU policy.
This example installs text effects only. Call the returned function when the host removes the article.

```js
import "scripts-of-folly/styles.css";
import { hydrate_text_effects } from "scripts-of-folly/text";
import { install_gpu_effects } from "scripts-of-folly/gpu";

export function mountArticle(article) {
  hydrate_text_effects(article);
  const ink = install_gpu_effects({ root: article });

  return () => ink.dispose();
}
```

Hydration applies the classes and parameters to the marks. The GPU controller observes the targets and prepares their images.
Call `hydrate_text_effects(fragment)` for new marker content. Do not add a second controller over an existing root.
For document-wide effects, keep the controller across route changes. See [leases and cancellation](lifecycle.md).

## Publish Markdown

Register `remark_text_effects` from `scripts-of-folly/remark` in the Markdown processor. For example, use this in an Astro configuration:

```js
import { defineConfig } from "astro/config";
import { remark_text_effects } from "scripts-of-folly/remark";

export default defineConfig({
  markdown: { remarkPlugins: [remark_text_effects] },
});
```

The [plugin](../src/markdown/remark.js) handles the effect markup during publication. Load the browser entry separately to animate it.
Apply the same HTML policy to the preview and the published page. Only process trusted markup as raw HTML.

## How the Loom uses Folly

The following example describes Solarisael release `c420d98`, which pins Folly `3a98aab`. These host files belong to the site repository.

1. The writer selects words in the Loom. The desk stores a stack of effects on a mark.
2. `src/components/loom/desk/fx.js` reads names, limits and conflicts from `scripts-of-folly/contract`.
3. The desk passes the descriptor to `split_text_fx_markers` from `scripts-of-folly/markdown`. Folly supplies the span attributes.
4. `body_editor.js` schedules text hydration after edits. Toolbar changes alone do not need a new image.
5. `effect_previews.js` hydrates visible samples. The editor and site use the same Folly package revision.

A library commit alone does not update the Loom. The host must update its pin and publish a new build.
The desk supports web effects. It does not build interactive books or interpret the book's `!letter` and `?letter` rules.

## What goes into a release

```mermaid
flowchart LR
    Export[Loom export] --> Entries[Published entries]
    Export --> Private[Sealed fragments]
    Entries --> Astro[Astro build]
    Private --> Render[Same Markdown plugins]
    Render --> Backend[Rendered fragments in the Loom]
    Render --> Probes[Private checks]
    Astro --> Dist[Site output]
    Book[Separate book build] --> Dist
    Dist --> Checks[Publication and browser checks]
    Probes --> Checks
    Checks --> Release[Publish release]
```

`scripts/loom_pull.js` stages published entries for Astro. It also renders sealed fragments and sends their HTML back to the Loom.
The pull writes to the service. Do not use a production pull for a local preview.
`scripts/markdown_pipeline.js` supplies the same plugins for public pages and sealed fragments.
The site checks its public output for private text before publication.

`scripts/build_folly.js` builds the sample in `dist/folly/` after the ordinary site build. The reader owns its document.
The site and sample use `sol_gpu_off` as their common tab preference. Use `?gpu=off` to disable graphics. Use `?gpu=auto` to clear the preference.

**A hidden book passage is not private.** The sample downloads all chapters. A condition only changes what the reader shows.
Keep restricted content on the server until the visitor has access.

## First load and navigation

On a fresh load, `src/scripts/loading/page_ink.js` covers the shell with a temporary sheet of ink.
The loading watch tracks the document, text preparation, eager images, fonts and graphics work during the load.
The reveal has a deadline. A failed reveal leaves the page available.

`src/scripts/monochrome_runtime.js` installs the document controller when graphics are enabled.
It processes interactions and text, installs Pretext and starts the features for this page.
Later navigation uses the Astro router:

```mermaid
sequenceDiagram
    participant A as Astro
    participant S as Site shell
    participant F as Folly
    A->>S: Prepare incoming document
    A->>S: Commit swap
    S->>F: lifecycle.swap(replace)
    F->>F: Cancel pending requests for the old route
    F->>S: Replace the shell synchronously
    A->>S: astro:after-swap
    S->>F: Hydrate the new shell
    F->>F: Retire removed targets and prepare new ink
```

`src/scripts/route_shell.js` replaces `#sol_page_shell` and updates styles and metadata. The menu and the document stay in place.
The [page ring](transitions.md) can join the browser transition. It does not own the swap.
A later scroll can prepare more text without restarting the page reveal.
