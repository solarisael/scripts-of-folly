function drag(atlas, pan, dx, dy) {
  if (pan) atlas.pan(dx, dy);
  else atlas.orbit(dx * 0.005, dy * 0.005);
}

function pinch(canvas, atlas, point, other, dx, dy) {
  const x = point.x - other.x, y = point.y - other.y;
  const before = Math.hypot(x, y), after = Math.hypot(x + dx, y + dy);

  if (before && after && before !== after) {
    const rect = canvas.getBoundingClientRect();

    // Pin the old midpoint before translating it to the new one.
    atlas.zoom_at(other.x + x / 2 - rect.left, other.y + y / 2 - rect.top, after / before, true);
  }

  atlas.pan(dx / 2, dy / 2);
}

function glide(atlas, point, time) {
  // One target, not a second animation loop. The native time constant is
  // 100 ms. Fade stale samples and limit a fling to 300 CSS pixels.
  const age = time - point.time;
  const coast = Math.min(100 * (1 - age / 80), 300 / Math.hypot(point.vx, point.vy));

  if (coast > 0) drag(atlas, point.pan, point.vx * coast, point.vy * coast);
}

function wheel_factor(event, mode, height) {
  const unit = mode === 1 ? 16 : 1;
  const pixels = event.deltaY * (mode === 2 ? height : unit);
  const delta = pixels * (event.ctrlKey ? 0.01 : 0.002);

  return Math.exp(-Math.max(-0.5, Math.min(0.5, delta)));
}

export function attach_gestures(canvas, atlas, options, { signal, hover, select, reduced, settle }) {
  const { deadzone = 5, padding = 0, inertia = true, bounds } = options;
  let first, second, panning = false;

  function follow() {
    panning = true;
    if (bounds) atlas.constrain(bounds, reduced() ? 0 : 48);
    atlas.snap();
  }

  function finish() {
    if (panning && bounds && !atlas.disposed) settle();
    panning = false;
  }

  function down(event) {
    const { button, pointerId, pointerType, clientX, clientY, timeStamp } = event;
    const touch = pointerType === "touch";

    if (event.defaultPrevented || button > 2 || (first && (!touch || !first.touch || second))) return;

    try {
      canvas.setPointerCapture(pointerId);
    } catch (error) {
      // The pointer can vanish before a queued down reaches the canvas.
      if (error.name === "NotFoundError") return;
      throw error;
    }

    event.preventDefault();
    hover.cancel();

    const point = {
      id: pointerId, touch, x: clientX, y: clientY, start_x: clientX, start_y: clientY, time: timeStamp,
      pan: button !== 0 || event.shiftKey, click: button === 0, dragging: false,
    };

    if (first) {
      second = point;
      first.paired = second.paired = true;
      hover.clear();
    } else {
      first = point;
      atlas.halt();
      canvas.focus({ preventScroll: true });
    }
  }

  function update(point, event) {
    const started = point.dragging || point.paired;
    if (point.x === event.clientX && point.y === event.clientY) return;

    const dx = event.clientX - (started ? point.x : point.start_x);
    const dy = event.clientY - (started ? point.y : point.start_y);

    if (second) {
      pinch(canvas, atlas, point, point === first ? second : first, dx, dy);
      follow();
    }

    point.x = event.clientX;
    point.y = event.clientY;

    if (point.paired || (!started && Math.hypot(dx, dy) <= deadzone)) return;

    const dt = Math.max(4, event.timeStamp - point.time);
    point.vx = dx / dt;
    point.vy = dy / dt;

    point.time = event.timeStamp;
    point.dragging = true;

    drag(atlas, point.pan, dx, dy);
    if (point.pan) follow();
    else atlas.snap();

    if (!started) hover.clear();
  }

  function active(id) {
    if (first?.id === id) return first;
    if (second?.id === id) return second;
  }

  function move(event) {
    const point = active(event.pointerId);

    if (point) return update(point, event);
    if (first || event.pointerType === "touch" || event.buttons) return;

    const rect = canvas.getBoundingClientRect();
    hover.move(event.clientX - rect.left, event.clientY - rect.top);
  }

  function release(point) {
    if (point && canvas.hasPointerCapture(point.id)) canvas.releasePointerCapture(point.id);
  }

  function up(event) {
    const point = active(event.pointerId);
    if (!point) return;

    // A coalesced move may arrive only as the release position.
    update(point, event);
    if (signal.aborted) return;

    if (point === first) first = second;
    second = undefined;
    release(point);

    if (point.paired) return finish();

    if (point.dragging) {
      if (inertia && !reduced()) glide(atlas, point, event.timeStamp);
      return finish();
    }

    if (!point.click) return;
    const rect = canvas.getBoundingClientRect();
    select(atlas.hit(event.clientX - rect.left, event.clientY - rect.top, padding), event);
  }

  function cancel(event) {
    if (event.pointerId !== undefined && !active(event.pointerId)) return;

    const a = first, b = second;
    first = second = undefined;

    release(a);
    release(b);

    finish();
    hover.clear(signal.aborted);
  }

  function wheel(event) {
    // Some browsers expose different delta units if deltaY is read first.
    const mode = event.deltaMode;
    if (event.defaultPrevented || !event.deltaY) return;

    event.preventDefault();
    if (first) return;

    const rect = canvas.getBoundingClientRect();
    const factor = wheel_factor(event, mode, rect.height);

    atlas.zoom_at(event.clientX - rect.left, event.clientY - rect.top, factor, reduced());
    if (bounds) settle();
  }

  canvas.addEventListener("pointerdown", down, { signal });
  canvas.addEventListener("pointermove", move, { signal });
  canvas.addEventListener("pointerup", up, { signal });

  canvas.addEventListener("pointercancel", cancel, { signal });
  canvas.addEventListener("lostpointercapture", cancel, { signal });
  canvas.addEventListener("pointerleave", () => hover.clear(), { signal });

  canvas.addEventListener("contextmenu", event => event.preventDefault(), { signal });
  canvas.addEventListener("wheel", wheel, { passive: false, signal });

  canvas.ownerDocument.defaultView.addEventListener("blur", cancel, { signal });
  signal.addEventListener("abort", cancel, { once: true });
}
