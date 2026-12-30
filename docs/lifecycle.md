# GPU lifecycle and recovery

[Manual](README.md) · [Document engine](engine.md) · [Rendering](rendering.md) · [Scene compositions](scenes.md)

Use `dispose()` when a component leaves. Use `swap()` when a router commits a change.
Use `stop()` only to disable the document engine for the rest of the visit. It also stops the zone router.

## Who owns the device?

One Rust [DocumentEngine](engine.md) tracks the route, GPU session, page clients, frame clock and budget.
It updates them together before JavaScript notifies listeners. JavaScript owns the browser resources below.

| Owner | What it controls | When it ends |
| --- | --- | --- |
| [Document admission](../src/gpu/admission.js) | Pending opens and releases, route signals and browser frame callbacks | `stop(error)` ends GPU admission and cancels the callback queue. |
| [Shared session](../src/gpu/shared.js) | One WebGPU device or WebGL2 context and the leases on it | A failed open or cancellation of all callers can end an unpublished session. After the first grant, a stop, a device loss or a non-persisted `pagehide` ends it. |
| [Page renderer](../src/gpu/lifecycle.js) | One lease and a hidden canvas for text and scene compositions | Failure drops the renderer. The page waits 1500 ms after the last client leaves. |
| [Compositor](scenes.md#composed-rendering) | One output canvas and the GPU resources for its inputs | Dispose the compositor or its output layer, or abort its `signal`. |
| [Text controller](../src/gpu/runtime.js) | One root, its observers and its effect items | `dispose()` removes this controller. Other clients can continue. |
| [Effect item](../src/gpu/presentation.js) | One target's draw handle and local canvas, called the presenter | A replacement can reuse the presenter. Removal or failure releases the item. |

A document can have a device without a page renderer. For example, a router can remove the last text controller and then install another one. The new renderer can use the same device.

## Install and replace a root

Use one controller per nonoverlapping root. Do not install a second controller under the document controller from [`scripts-of-folly/auto`](../src/js/index.js).

```html
<article id="passage"><span data-text-fx="whisper">Stay.</span></article>
```

```js
import "scripts-of-folly/styles.css";
import { gpu_lifecycle, install_gpu_effects } from "scripts-of-folly/gpu";

const lifecycle = gpu_lifecycle(document);
let root = document.querySelector("#passage");
let effects = install_gpu_effects({ root });

function commitPassage(next) {
  lifecycle.swap(() => {
    effects.dispose();
    root.replaceWith(next);
    root = next;
    effects = install_gpu_effects({ root });
  });
}
```

Pass a replacement element to `commitPassage` after the router has the new content.
If only the children change, keep the controller. For example, call `lifecycle.swap(() => root.replaceChildren(fragment))`. The controller observes changes inside its root. It does not observe removal of the root from its parent.

`install_gpu_effects()` returns immediately. It uses `document` if you omit `root`.
Call `await effects.refresh()` to rescan the root and recapture targets after an external change, such as a stylesheet change outside the root.
Use `ignore_mutation(record)` only for changes that cannot affect the picture.
See [Rendering](rendering.md) for `effects.budget.report()` and `effects.budget.tune()`.

## Stream static pages as zones

Install the [zone router](zones.md) after the static page paints. Let it call `swap()` for you.
In `mount({ root, id, signal })`, use `zone: id` for the root's text controller, windows and compositions.
The `ZoneId` groups clients. It does not cancel work. Pass `signal` to operations that accept it.

Return a handle with `dispose()` from `mount`. On departure the router aborts the signal and disposes the handle.
A parked root keeps its DOM and last picture. The router calls `mount` again on return.
`router.dispose()` releases the router's resources without stopping the shared device.

## Document admission and scheduling

`gpu_lifecycle(document)` returns the same [admission controller](../src/gpu/admission.js) for that document.
[Rust](../crates/folly-engine/src/route.rs) checks each request against the current route generation (`RouteEpoch`).
JavaScript runs one release or acquisition per browser task. It uses `scheduler.postTask` when available. Otherwise it uses `setTimeout` with a delay of zero.

```mermaid
stateDiagram-v2
    [*] --> ready
    ready --> scheduled : work arrives
    scheduled --> retiring : a release is waiting
    scheduled --> opening : no release and an open is waiting
    scheduled --> ready : all requests cancelled
    retiring --> ready : release returns
    opening --> ready : acquisition settles or caller cancels
    ready --> native : stop
    scheduled --> native : stop
    retiring --> native : stop
    opening --> native : stop
```

The queue takes the oldest release first. It takes the oldest pending open only when no release waits.
Cancellation frees the slot immediately. If the browser finishes later, Folly discards the result.

| Method | Contract |
| --- | --- |
| `signalFor({ persistent, signal })` | Returns a signal for the current route by default. `persistent: true` selects the document visit. An optional caller signal can end either request earlier. |
| `open(start, options)` | Queues `start(signal)`. A queued cancellation rejects without calling `start`. For a late result, admission calls `options.discard(result)` or `result.gpu.dispose()` by default. |
| `retire(release)` | Queues a synchronous release. After `stop`, it calls `release()` immediately. |
| `swap(replace)` | Advances the route epoch and installs the new signal before it aborts the old one. Calls `replace()` synchronously and returns its result. After `stop`, it only calls `replace()`. |
| `stop(error)` | Aborts the visit and route, closes shared leases and their device, and drains pending releases. Later opens reject. `lifecycle.failure` gives the visit's abort reason. |

### Share a browser tick

Call `const id = lifecycle.requestFrame(callback)` for one callback. Call `lifecycle.cancelFrame(id)` to withdraw it. Callbacks on one tick get the same browser timestamp in registration order. A callback can cancel a later callback. A request inside a callback runs on a later tick. A thrown exception does not prevent the other callbacks from running.

Use `lifecycle.requestFrame(callback, { route: true })` to cancel the callback on the next route change. Ordinary callbacks can run across a swap. `stop()` cancels both kinds. Subsequent calls to `requestFrame()` return `0`.

## Open a shared device

For normal use, omit `open_gpu`. The [default opener](../src/gpu/open_gpu.js) tries WebGPU first. An ordinary startup failure permits a WebGL2 attempt. Cancellation and `VGPU-DEVICE-LOST` do not. Set `backend: "webgl2"` to request WebGL2 directly. For text, `backend: "webgpu"` still uses automatic selection. A composition with an explicit backend rejects a different renderer. An effect failure never switches a live device to another backend.

To control selection, pass `open_gpu(kind, request)` to the **first** text install or scene composition. The first client sets the [page renderer options](../src/gpu/lifecycle.js), even if it needs no draw yet.
The [renderer](../src/gpu/renderer.js) passes `"webgl2"` for an explicit WebGL2 request and `"webgpu"` otherwise. It supplies `request.document`, `persistent: true` and `timing` for the frame budget.

This host requests a low-power adapter. It does not try WebGL2 after a WebGPU failure. Use this example instead of the default install above.

```js
import { install_gpu_effects, open_webgpu, shared_gpu } from "scripts-of-folly/gpu";

function open_gpu(kind, request) {
  return shared_gpu(request.document, async (signal) => {
    const api = kind === "webgpu"
      ? await import("vgpu")
      : await import("scripts-of-folly/webgl2");
    signal.throwIfAborted();
    const gpu = kind === "webgpu"
      ? await open_webgpu(api, signal, { powerPreference: "low-power" })
      : await api.init();
    return { kind, api, gpu };
  }, request);
}

const effects = install_gpu_effects({ open_gpu });
```

`shared_gpu(document, start, { signal, persistent })` calls the first `start(signal)` inside admission. Return `{ kind, api, gpu }` or a promise for it. **Do not queue another open inside `start`.** The outer acquisition would wait for its own slot. Later callers join the same session. Their `start` functions do not run. Check the returned `kind` if a client requires a specific backend.

[`open_webgpu(api, signal, options)`](../src/gpu/open_gpu.js) requests timestamps when the chosen adapter supports them. It accepts `powerPreference`, `label`, `requiredFeatures` and `requiredLimits`. The adapter and device requests each have an eight-second limit. The opener destroys a device that arrives after its deadline.
For a host that initializes vgpu itself, `await webgpu_init_options({ timing: true })` returns timestamp feature options when available. `within_gpu_limit(promise, ms, what, discard)` limits a wait. Supply `discard` to release a late result.

### Use a lease

Each successful `shared_gpu` call returns its own `{ kind, api, gpu }`. The text and composition clients together use one such lease through their renderer.

- Use the lease's `api` for allocations and `api.frame(gpu, callback)` for submissions. Use `gpu.device` for textures and buffers that the backend supports.
- Use `gpu.queue.writeTexture` and `gpu.queue.copyExternalImageToTexture` for uploads. The wrappers associate validation errors with the lease.
- Subscribe with `const unsubscribe = gpu.onError(listener)`. Call `unsubscribe()` to remove the listener. Use `await gpu.settled()` to check the submission. Concurrent checks can report the same error.
- Use `gpu.lost` for device loss or a document stop. Do not wait for it to confirm ordinary disposal.
- Call `gpu.dispose()` when the client leaves. The lease releases its tracked resources. Do not destroy the underlying device.

### Cancellation races

A signal controls a **pending request**, not the lifetime of a granted lease.

- If a route and a persistent caller wait together, `swap()` rejects only the route request. The persistent caller can still receive its lease.
- If the last caller cancels before the first grant, the session abandons the open. Folly closes a late device. If cancellation occurs during lease creation, Folly releases the late lease.
- If a route changes after a grant, the host must release the old lease. Check the route signal again after an `await` before attaching the result to the DOM.
- The page renderer requests a persistent lease. If the page has expired when the renderer arrives, Folly releases the lease.

## Page renderer states

The [page state](../crates/folly-engine/src/page.rs) counts clients by zone. A text install waits for a target in capture range. A [composition](../src/scene/compositor.js) requests the renderer during creation. Concurrent requests share one opening promise.

When the last client leaves, Folly holds the renderer and budget for 1500 ms without drawing. A new client cancels the timer. `stop()` and a `pagehide` without a history cache entry bypass the wait.

```mermaid
stateDiagram-v2
    [*] --> idle
    idle --> booting : first demand
    booting --> ready : live renderer arrives
    booting --> suspended : swap or hide
    booting --> failed : open error or early loss
    ready --> failed : device loss while active
    ready --> suspended : non-persisted pagehide
    suspended --> idle : active again
    failed --> idle : refresh, retry or navigation
    idle --> dead : hold expires
    booting --> dead : hold expires
    ready --> dead : hold expires
    suspended --> dead : hold expires
    failed --> dead : hold expires
```

Retiring a renderer advances the **page epoch**, not the route epoch. A late open cannot install a renderer from an old page epoch.
Text capture checks both epochs. The page stops its frame loop and asks each client to release its resources.
It then disposes of the renderer and removes its hidden canvas.

Hiding a tab pauses a ready renderer. Folly restores native text and stops scheduling draws.
[Windows](windows.md#states) release their paintings. Folly waits for an outstanding draw before it uses the same device again.
On return, it requests a new picture. A change to reduced motion also restores the text before the next picture.
Device loss does not require a lost submission to finish.

## From an element to a picture

The following states describe what the reader sees. They are not public API values.

```mermaid
stateDiagram-v2
    [*] --> Native
    Native --> Deferred : outside capture range
    Native --> Preparing : visible target
    Deferred --> Preparing : visible or nearby
    Preparing --> Prepared : upload succeeds
    Prepared --> Presented : visible and first draw succeeds
    Presented --> Prepared : hidden or clipped
    Presented --> Preparing : text or style changes
    Preparing --> Native : no ink or capture fails
    Prepared --> Native : draw fails or item leaves
    Presented --> Native : failure or removal
    Preparing --> Deferred : stale and out of range
```

1. **Discover.** Folly finds [eligible targets](../src/gpu/targets.js) by class or `data-text-fx`. It skips folded content and active Pretext transitions. It excludes text targets with controls or media that it cannot capture. Nested targets prepare first. An outer capture omits the ink of a prepared child.
2. **Check visibility.** Folly checks the padded box against [clipping ancestors](../src/gpu/visibility.js). Visible targets take priority. Preparation can extend one viewport height above and below the screen. Drawing cannot.
3. **Prepare.** Folly captures text or measures a panel. It checks the target again after device startup and upload. A new edit, removal, replacement or old epoch can invalidate the result. Folly releases an unused handle.
4. **Present.** The first successful [draw and copy](../src/gpu/text_frame.js) reveals the presenter. Folly sets `data-folly-gpu-text="ready"` or `data-folly-gpu-panel="ready"`. The [stylesheet](../src/gpu/gpu.css) hides the corresponding native ink or decoration. Do not hide it in advance.
5. **Update or remove.** An unchanged item can keep its upload while offscreen. A replacement of the same kind can keep the last picture during preparation. Folly waits for a draw in progress before it reuses the presenter. Removal releases the handle and removes the presenter.

[The controller](../src/gpu/runtime.js) groups mutations for the next capture. An edit during a refresh can queue another pass. Font load completion or failure marks all targets for capture. Resize checks compare the layout inputs after 120 ms without another resize. Pretext releases affected items before layout and requests discovery after layout.

**Preparation is not presentation.** The document event `folly:gpu-settled` marks the end of a normal refresh pass for a controller. It does not wait for nearby or future scroll targets. It does not certify a successful draw. Neither does `await effects.refresh()`. Check the target's ready attribute for presentation.

## Recover at the right level

| Failure | Result and action |
| --- | --- |
| One capture, draw or copy fails | Folly restores the target's native ink. It splits a rejected multi-item batch to isolate the failure. A failed child draw also invalidates parent pictures that omitted its ink. Correct the target. Call `await effects.refresh()`. |
| One composition fails during a frame | Folly rejects its pending render, clears its [output](../src/scene/composition_gpu.js) and pauses automatic draws. Other clients continue. Correct the input before calling `render()` again. |
| Renderer startup fails but admission is still open | Text stays native. `await effects.refresh()` rearms the failed renderer. By default, composition creation rejects. See [composition recovery](scenes.md#gpu-fields-and-planes) for `on_recover`. |
| The shared device or [WebGL2 context](../src/webgl2/context.js) is lost | Text returns to native CSS. Compositions clear. Admission can resume after 100 ms or on navigation, `pageshow` or a return to a visible tab. An active page schedules one retry after 250 ms. |
| The browser blocks WebAssembly | Text and windows stay native. Compositor creation rejects. `gpu_lifecycle(document).failure` gives the cause. |

## Independent owners

Sharing the browser tick or the device does not register a scene composition. These clients control their own work outside the text and scene budget:

- [DOM hydration](../src/js/index.js) batches marker and style changes with its own animation callback. It does not need a GPU to update the DOM.
- [Pretext shader transitions](../src/pretext/shader_transition.js) own an abortable playback sequence and a separate stage renderer. The default stage uses a persistent shared lease.
- The [terminal](../src/terminal/gpu.js) needs WebGPU storage buffers for glyphs. Its [controller](../src/terminal/runtime.js) uses static output if WebGPU is unavailable.
- [Page transitions](../src/transitions/index.js) synchronize the CSS reveal with a host painter or a 2D ring. They can run without a GPU.
- [Vision](../src/vision/runtime.js) controls banner visibility, timing and its [renderer](../src/vision/renderer.js). The [banner](../src/vision/banner.js) restores the native image on failure.

See [Transitions](transitions.md) for playback controls and [Integration](integration.md) for router integration.
