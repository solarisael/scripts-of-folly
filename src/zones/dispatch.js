import { ZONE_ACTION } from "../engine/abi.generated.js";
import { load, discard } from "./residency.js";

// A token owns its request and any unpublished preparation. Only Rust can
// publish it to the resident map, revoke it or choose a victim.
export function dispatcher(view, options, api, pages, urls, transition, hooks) {
  const jobs = new Map();
  let draining = false;

  function retire(job, committed) {
    jobs.delete(job.token);

    if (!committed) {
      job.controller?.abort();
      discard(job.page);
      if (job.resolve) transition.cancel();
    }

    job.resolve?.(committed);
  }

  function failed(job, error) {
    if (!api.zone_failed(job.id, job.token)) return;

    retire(job, false);
    drain();
    if (job.resolve) hooks.error(error, job.url);
  }

  async function fetch_zone(job) {
    const { id, token, controller } = job;
    try {
      if (job.resolve) transition.lead(job.origin);

      const page = await load(view, options, id, urls[id], controller.signal);
      if (!api.zone_fetched(id, token, page.bytes)) {
        discard(page);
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

  function ready(job) {
    function apply() {
      if (!api.zone_pending(job.token)) return;

      try {
        hooks.change(job, () => retire(job, true));
      } catch (error) {
        if (api.zone_pending(job.token)) failed(job, error);
        else hooks.error(error, job.url);
      } finally {
        drain();
      }
    }

    // A cached root must be live before the popstate listener returns.
    if (!job.page) {
      transition.cancel();
      apply();
    } else {
      transition.run(apply, { origin: job.origin }).catch(error => failed(job, error));
    }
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
        if (job) retire(job, false);
        break;

      case ZONE_ACTION.READY:
        ready(job);
        break;

      case ZONE_ACTION.EVICT: {
        const page = pages.get(id);
        pages.delete(id);
        discard(page);
        break;
      }
    }
  }

  function drain() {
    if (draining) return;
    draining = true;

    try {
      for (let action; (action = api.zone_next());)
        dispatch(action, api.zone_action_id() >>> 0, api.zone_action_token() >>> 0);
    } finally {
      draining = false;
    }
  }

  function navigate(id, url, origin, pop) {
    const token = api.zone_navigate(id) >>> 0;
    if (!token) return Promise.resolve(false);

    const { promise, resolve } = Promise.withResolvers();
    jobs.set(token, { token, id, url, origin, pop, resolve });
    drain();

    return promise;
  }

  return { drain, navigate };
}
