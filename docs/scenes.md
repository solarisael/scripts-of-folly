# Scene layers

[Manual](README.md) · [Frame budget](rendering.md) · [Resource lifetime](lifecycle.md)

Import `scene_for` from `scripts-of-folly/scene`.
The utility uses the DOM as its scene graph.
Layer registration creates no canvas, GPU device, or animation loop.

Use one scene for each document.
Register a content layer with `scene.layer(element)`.
Register an independent output with `scene.layer(canvas, { surface: true })`.
A surface contains rendered output, not source text for another effect.

```js
const scene = scene_for(document);
const manuscript = scene.layer(article);
const water = manuscript.add(canvas, { surface: true });
water.own(() => renderer.dispose());
water.set_order(2);
water.set_opacity(0.5);
```

## Composition and ownership

Use `set_order`, `set_transform`, and `set_opacity` to change composition.
These methods preserve the DOM nodes and owned resources.
Order uses native CSS stacking rules.
Position sibling planes, or place them in a flex or grid container.
An order number does not declare a dependency.

Use `add` to register and append a child layer.
The `parent` property follows the registered DOM ancestor.
Reparenting content retains its resources and permits capture invalidation.
New ancestors can change inherited fonts, colors, and layout.

Register resource cleanup with `own(dispose)`.
Call `dispose()` before you remove a layer.
Disposal releases registered descendants and resources once.
Disposal does not remove the DOM nodes.
All resources receive cleanup even when one callback fails.
An `AggregateError` reports cleanup failures.
A disposed layer rejects further changes.

## Invalidation

The Folly GPU runtime uses this utility automatically.
Composition changes on a registered layer do not invalidate text captures.
Style changes that also change fonts or geometry still invalidate captures.
Transforms inside a captured paragraph remain content changes unless that element owns a separate layer.

Registered output surfaces do not trigger capture invalidation for their styles, dimensions, or insertion.
Mixed insertions with source content remain visible to the runtime.
Removal records retain output ownership until the observer processes them.
A reused connected element needs a new registration.

Content changes affect captures in the owning layer and captures that contain that layer.
Unregistered changes retain conservative invalidation.
Global font, theme, and viewport changes remain valid dependencies.

The utility reads styles and ownership only.
It never reads text, captures private content, or changes authorization.

## Composed rendering

Use `await scene.compose(outputCanvas, options)` to create a GPU compositor.
You can also import `create_compositor` from `scripts-of-folly/scene/compositor`.
The compositor takes the context of the output canvas.
On WebGL2 the WebGL2 leg draws each frame into a 2d context of the output.
On WebGPU the output shows each frame through a bitmap renderer.
The first GPU client sets the page backend and the `open_gpu` function.
An explicit composition backend must match the active backend.
The default backend is `auto`. It tries WebGPU and then WebGL2.
`max_pixels` limits each composition. The default is 1,048,576 pixels.
Both implementations of the built-in treatments use the same WGSL source.

Register each image with `compositor.source(layer, image, { rect })`.
Inputs accept browser image sources that the backend can upload.
An existing effect canvas can supply a rendered text block.
The compositor never captures arbitrary DOM.
Do not supply inaccessible or unauthorized content.
Source images remain owned by the caller.

Rectangles use `[x, y, width, height]` in output CSS pixels.
The default source rectangle starts at zero and uses the image dimensions.
Call `input.set_rect(rect)` to move or resize a plane.
Call `layer.set_order(number)` to change its composition order.
Equal order values retain input registration order.
Call `layer.set_opacity(number)` to change its opacity.
Composition uses these explicit values.
It does not infer DOM transforms, ancestor opacity, or CSS stacking contexts.

```js
const compositor = await scene.compose(canvas);
const backgroundInput = compositor.source(backgroundLayer, backgroundImage);
const textInput = compositor.source(textLayer, textEffectCanvas);
const blurInput = compositor.backdrop(blurLayer, {
  rect: [20, 20, 400, 160],
  radius: 12,
});
backgroundLayer.set_order(0);
blurLayer.set_order(1);
textLayer.set_order(2);
await compositor.render({ width: 640, height: 320, pixel_ratio: 1 });
```

The backdrop plane samples the composition below its order.
Its rectangle limits the final blur result.
Higher layers remain sharp.
Move the blur above a text layer to blur that text.
Multiple blur planes each sample the composition available at their position.
The radius accepts values from zero to 64 CSS pixels.
The shader uses two separable passes with nine samples per pass.
Three reusable targets prevent read-write feedback and retain the original image outside the blur region.
Composition uses premultiplied source-over alpha.

Call `input.update()` after a source canvas changes.
Call `input.update(newImage)` to replace its image.
Only explicit image updates upload source pixels.
Order, opacity, rectangle, and blur changes reuse uploaded images.
An image-only composition skips a render when its inputs and dimensions do not change.
The `stats` property reports frames, source uploads, and render passes.
It does not report presented frames or GPU execution time.

The page loop draws compositions and text effects on one device.
By default, a composition waits for `render()`.
This method requests one page frame and resolves to true after its submission settles, or false for an unchanged image.
Concurrent explicit requests fail instead of accumulating work.
Automatic frames use the dimensions from the last request, or the canvas dimensions by default.

Pass `wants_frame(now)` to request frames while an animation moves.
Return false at rest. The composition then submits no work and takes no budget share.
When all items rest, the loop stops. Call `render()` after an input event to wake it.
The callback controls motion for this composition, including reduced motion.

The `share` option is a positive weight. Its default is 1.
`levels` lists accepted budget indices in increasing order, starting at 0. The default accepts all six levels.
For example, `[0, 2]` accepts full scale and half scale at full rate. `[0]` fixes full quality.
The budget divides time between active compositions and visible text. Each composition submits once per draw.
Its fields and planes receive the same level.
The pixel budget limits the physical target dimensions.
Handle errors from initialization and rendering.
Keep accessible source content available when rendering fails.

Call `input.dispose()` to remove an input and release its uploaded image.
Layer disposal removes its registered inputs.
Call `compositor.dispose()` to release its resources.
After the last client leaves, the document keeps the page renderer for 1500 ms. A new client can reuse it during that time.
Output layer disposal also releases the compositor.
Disposal does not remove or hide the source DOM.

## GPU fields and planes

Use `sky.field(layer, { build, draw, scale, format })` for an intermediate image.
Each field draws into a separate, transparent target before the visible layers.
The compositor never shows that target directly.
The default scale is 1 and the default format is `rgba8unorm`.
The backend must support the requested render target format.
Scale multiplies each output dimension in physical pixels.
The compositor rounds down to whole pixels and keeps at least one pixel on each axis.
The device limit and the pixel budget also apply to each field target.

Use `sky.plane(layer, { build, draw, reads, blend })` for visible output.
Pass an array of field handles from the same compositor in `reads`.
The draw receives their current color textures in the same order.
Dispose a reader before its field. A draw with a missing field fails.

`replace` writes the fragment color. `over` uses premultiplied source-over alpha and is the default.
`add` adds the source color and alpha to the destination.
Use premultiplied colors for visible output.
Create effects and draws with the `api` from `build(gpu, api)` so the compositor can set their pipeline blend.

A plane draws into the shared open pass with `frame.draw(drawable, options)` and cannot open another pass.
Use a field for an intermediate pass, then read its texture from a plane.

### Instanced planes

Use `sky.instanced(layer, { shader, stride, vertices, read })` for repeated geometry.
Supply a positive byte `stride` divisible by 16. `vertices` defaults to six.
On each draw, `read(frame)` returns `{ data, generation, set }`. `data` is a `Float32Array` of complete records. `set` supplies other shader bindings.
Change the unsigned `generation` whenever the data or the count changes. A clean generation reuses its texture. Empty input skips the draw.

If you pad the final row to a multiple of 1024 texels, also return `instances` with the number of records before padding. The renderer then sends the complete rectangle in one transfer.

The default binding `data_tex` is a samplerless `texture_2d<f32>`. Use `textureLoad` to read a texel by index at `(i & 1023, i >> 10)`.
For direct uploads use `DataTexture(gpu, { size })` from `scripts-of-folly/scene`, with `size` in bytes. `write(data)` clears unused words. `write_prefix(data)` writes complete texels without clearing the tail. Call `dispose()` when finished.
See [Spatial scenes](spatial.md) for a built-in node and edge plane.
Adjacent GPU planes need no extra render pass, including after an image or backdrop draw.
The highest image or backdrop and the planes above it draw directly into the output.
A composition with only GPU inputs draws all its visible planes directly into the output.

```js
const dust = sky.field(dustLayer, {
  scale: 0.5,
  format: "rgba16float",
  build: (gpu, api) => api.effect(gpu, dustShader),
  draw: (frame, { state }) => frame.draw(state),
});
sky.plane(skyLayer, {
  reads: [dust],
  blend: "replace",
  build: (gpu, api) => api.effect(gpu, skyShader),
  draw(frame, { state, reads }) {
    state.set({ dust: reads[0] });
    frame.draw(state);
  },
});
await sky.render();
```

`build` can return a value or a promise for that value.
`draw(frame, { state, reads, size, level, now, opacity })` must finish synchronously.
`state` is the build result for this device.
`size` contains the width and height of this target in physical pixels.
`level` is the page budget index for this composition. Level 0 means full quality.
`now` is the page frame time in milliseconds. Pass `now` to `render()` to override the time for that request.
Use `opacity` from the layer in your shader when you need opacity control.
An explicit request draws all GPU inputs even when the current budget rate would skip the frame.

Keep device resources in the build result, not in the input declaration.
Give the result a `dispose()` method to release resources that you own.
On input disposal and device loss, the compositor releases built resources.
It also releases results from asynchronous builds that finish after disposal or loss.
Loss of either device stops the loop and clears all outputs. Keep native content available.
Initialization and explicit render errors reach the caller.
A failed frame clears and pauses only that composition. Other compositions and text keep drawing.
The next explicit request rebuilds that composition's resources.

Pass `on_release(reason)` to hear when the output is cleared: after a failed frame, or when the page loses its device.
An automatic frame has no request that could reject, so this is the only notice for a moving composition.
Show the native content again there. `dispose()` does not call it.
The `format` property gives the texture format of the output.

## Backdrop treatments

Set `effect` to `blur`, `refraction`, or `chroma` when you create a backdrop input.
Call `input.set_effect(name)` to change its treatment.
The input retains its uploaded sources and compiled effects.
The `radius` value controls blur reach, refraction displacement, or chromatic separation in CSS pixels.
Zero strength leaves the composition unchanged.
Refraction and chromatic separation each use one shader pass.
They preserve pixels outside the plane rectangle.
The plane order determines which underlying layers receive the treatment.

## Neon masks and layer stacks

Set `source_effect: "neon"` on a source input to render a baked neon mask.
The RGB channels contain the core, small glow, and wide glow masks.
The source alpha must be opaque so browser uploads preserve the mask channels.
The shader creates a mint halo and a white-hot core with premultiplied alpha.
Call `input.set_source_effect("image")` to restore ordinary image composition.
Styling changes preserve the uploaded source image.

Use `scene.stack(layers)` with a front-to-back list of registered layers.
The stack assigns explicit composition order values.
Call `stack.move(layer, offset)` to change its position.
Negative offsets move toward the front.
Moves beyond either boundary return false.
The stack rejects duplicate, disposed, and foreign-document layers.
It preserves layer resources.
Layers outside the stack retain their order.

Import `create_render_queue` from `scripts-of-folly/scene` to serialize asynchronous rendering.
Pass the draw function and the `report` and `on_error` callbacks.
Repeated requests coalesce and consume current state.
Call the returned function with false to suppress a diagnostic report.
Call its `dispose()` method to stop queued work and reports.
An in-flight draw finishes before the queue stops.
Rendering failures reach `on_error` and stop the queue.

## Authoring text stacks

Import `create_text_stack` and `TEXT_STACK_EFFECTS` from `scripts-of-folly/text/stack`.
This utility owns text effect choices, settings, order, and compatibility rules.
It uses the existing text contract and canonical HTML renderer.
It is separate from scene backdrop planes.

Use `add(name)`, `remove(name)`, and `move(name, offset)` to edit the stack.
Negative offsets move an effect earlier in the listed order.
Use `set(name, channel, value)` for `intensity`, `motion`, `speed`, and supported `color` values.
Numeric values use the existing 0.2–5 authoring range.
Colors accept a six-digit hex value or null.
Null restores the inherited color.
The metadata identifies which controls affect each treatment.
Fixed typography treatments have no numeric knobs.

The utility rejects duplicates and the existing incompatible pairs.
Rejected changes preserve the previous stack.
The `effects` property exposes immutable state.
Call `html(text)` to render the current stack through Folly's existing span builder.
The renderer escapes source text.
An empty stack emits ordinary text.
The utility creates no DOM observer or animation loop.
