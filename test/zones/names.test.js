import { expect, test } from "bun:test";
import { engine } from "../../src/engine/index.js";
import { names } from "../../src/zones/names.js";
import { ZONE_ACTION } from "../../src/engine/abi.generated.js";

const start = "https://reader.test/";

test("discarded hints never pin URLs; an admitted request retains its identity through churn", () => {
  const { api } = engine();
  const book = names(api, start);
  api.zone_set_network_policy(true, false);

  expect(api.zone_start(1, 3, 4, 2, 0)).toBeTruthy();
  for (let i = 0; i < 4000; i++) book.identify(`${start}blocked/${i}`, 1);
  expect(book.urls.size).toBe(1);

  api.zone_set_network_policy(false, false);
  api.zone_mark_first_paint();
  api.zone_set_idle(true);

  const id = book.identify(`${start}star`, 3);
  expect(api.zone_next()).toBe(ZONE_ACTION.FETCH);
  const token = api.zone_action_token();

  for (let i = 0; i < 4096; i++) book.identify(`${start}planet/${i}`, i);
  expect(book.urls.size).toBeLessThanOrEqual(2 + 256 + 64);
  expect(book.lookup("planet/0", start)).toBe(0);

  expect(book.lookup("star#lens", start)).toBe(id);
  expect(api.zone_navigate(id)).toBe(token);
  expect(api.zone_fetched(id, token, 1)).toBeTruthy();

  expect(api.zone_next()).toBe(ZONE_ACTION.READY);
  expect(api.zone_commit(id, token, 1)).toBeTruthy();
  expect(api.zone_visited(book.lookup("star", start))).toBeTruthy();
});
