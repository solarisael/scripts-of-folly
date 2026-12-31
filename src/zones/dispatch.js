import { ZONE_ACTION } from "../engine/abi.generated.js";
import { load, discard } from "./residency.js";

// A token owns its request and any unpublished preparation. Only Rust can
// publish it to the resident map, revoke it or choose a victim.
export function dispatcher(view, options, api, pages, urls, transition, hooks) {
  const jobs = new Map();
  let draining = false, stopped = false;

  let owner = 0, promotion;
  let pending = 0, applying = 0;

  function cancel(job) {
    if (owner !== job.token) return;

    owner = 0;
    transition.cancel();
  }

  function retire(job, committed, defer = false) {
    if (!jobs.delete(job.token)) return;
    if (pending === job.token) pending = 0;

    if (!committed) {
      // A successor can take the same cover in this drain or promote a
      // flight just after it. Never cancel the new owner's transition.
      if (defer && job.burn && owner === job.token)
        queueMicrotask(() => cancel(job));
      else cancel(job);
      job.controller?.abort();
      discard(job.page);
    }

    job.resolve?.(committed);
    if (!committed && job.interruption && !stopped) hooks.error(job.interruption, job.url, job.pop);
  }

  function failed(job, error) {
    if (!api.zone_failed(job.id, job.token)) return;

    // Abort handlers can navigate. Keep the next cover off until the report.
    const outer = draining;
    draining = true;

    try {
      retire(job, false);
      if (job.resolve && !stopped) hooks.error(error, job.url, job.pop);
    } finally {
      draining = outer;
      drain();
    }
  }

  async function fetch_zone(job) {
    const { id, token, controller } = job;

    try {
      if (job.resolve) lead(job);
      controller.signal.throwIfAborted();

      const page = await load(view, options, id, urls.get(id).url, controller.signal);

      if (!api.zone_fetched(id, token, page.bytes)) {
        discard(page);

        failed(job, new Error("Zone preparation refused"));
        return;
      }

      if (job.resolve) job.page = page;
      else {
        pages.set(id, page);
        jobs.delete(token);
      }
    } catch (error) {
      failed(job, error);
    } finally {
      drain();
      hooks.idle();
    }
  }

  function claim(job) {
    owner = job.token;
    job.burn = transition.mode() === "burn";
  }

  // A direct burn has no paper to lead with. The old zone stays until the
  // new one is ready under it.
  function lead(job) {
    claim(job);
    if (!(hooks.rooms.direct && job.burn)) transition.lead(job.origin);
  }

  // Returns false when the page did not change or its entry failed. The
  // transition then has nothing to reveal.
  function apply(job) {
    if (stopped || !api.zone_pending(job.token)) return false;

    // A View Transition can call us outside drain. Hold nested dispatch
    // until mount, history and the result all refer to the same commit.
    const outer = draining;
    const current = applying;

    draining = true;
    applying = job.token;

    try {
      const committed = hooks.change(job);
      retire(job, committed);

      return committed;
    } catch (error) {
      if (api.zone_pending(job.token)) failed(job, error);
      else {
        retire(job, false);

        if (!stopped) hooks.error(error, job.url, job.pop);
      }

      return false;
    } finally {
      applying = current;
      draining = outer;
      drain();
    }
  }

  function ready(job) {
    const through = transition.mode() === "burn" ? hooks.rooms.layers(job, hooks.active()) : undefined;

    // A direct burn changes the page before its first await.
    if (job.pop && !job.page && !through) {
      // A cached root must be live before the popstate listener returns.
      owner = 0;
      transition.cancel();
      apply(job);
      return;
    }

    claim(job);
    transition.run(() => apply(job), { origin: job.origin, through }).catch(error => failed(job, error));
  }

  function dispatch(action, id, token) {
    const job = jobs.get(token);

    switch (action) {
      case ZONE_ACTION.FETCH: {
        const request = job ?? { id, token };
        request.controller = new AbortController();
        jobs.set(token, request);
        void fetch_zone(request);
        break;
      }

      case ZONE_ACTION.CANCEL:
        if (job) retire(job, false, !stopped && !job.interruption);
        break;

      case ZONE_ACTION.READY:
        ready(job);
        break;

      case ZONE_ACTION.EVICT: {
        const page = pages.get(id);
        pages.delete(id);
        if (page) hooks.rooms.evict(page);
        break;
      }
    }
  }

  function drain() {
    if (draining || stopped) return;
    draining = true;

    try {
      for (;;) {
        for (let action; !stopped && (action = api.zone_next());)
          dispatch(action, api.zone_action_id() >>> 0, api.zone_action_token() >>> 0);

        // Rust has no physical CANCEL to send for an unissued navigation.
        let retired = false;
        for (const job of jobs.values()) {
          if (stopped) break;
          if (!job.resolve || api.zone_pending(job.token)) continue;

          retired = true;
          retire(job, false, !job.interruption);
        }

        if (stopped || !retired) break;
      }
    } finally {
      draining = false;
    }

    // A promoted flight has no new FETCH to start its cover.
    const job = promotion;
    promotion = undefined;

    if (job && api.zone_pending(job.token)) lead(job);
  }

  function navigate(id, url, origin, pop) {
    const token = api.zone_navigate(id) >>> 0;

    if (!token) return Promise.resolve(false);

    pending = token;
    const { promise, resolve } = Promise.withResolvers();
    const flight = jobs.get(token);

    // Promotion preserves the request object captured by fetch_zone.
    const job = Object.assign(flight ?? { token, id }, { url, origin, pop, resolve });

    if (flight) promotion = job;
    else jobs.set(token, job);

    drain();

    return promise;
  }

  function stop() {
    stopped = true;
    pending = 0;
    promotion = undefined;

    api.zone_stop();

    // Stop can run inside a fetch, mount or cleanup callback. Pull the
    // engine's final releases even while the outer loop is suspended.
    for (let action; (action = api.zone_next());)
      dispatch(action, api.zone_action_id() >>> 0, api.zone_action_token() >>> 0);

    for (const job of jobs.values()) retire(job, false);
  }

  function interrupt(name) {
    // A navigation queued during a swap may never get to claim the veil.
    const job = jobs.get(pending);

    if (!job?.resolve || job.token === applying || api.zone_pending(job.token)) return;

    pending = 0;
    if (name !== "lost") return;
    if (!(job.burn ?? transition.mode() === "burn")) return;

    job.interruption = new Error(`Zone transition interrupted: ${name}`);
    cancel(job);
  }

  return { drain, navigate, interrupt, stop };
}
