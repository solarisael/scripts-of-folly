import { expect, test } from "bun:test";
import { compile_law } from "scripts-of-folly/qualification";

test("qualifying for a report never moves that report before the witness", () => {
  const sight = Object.freeze({ method: "Witnessed", source: "shore" });
  const report = Object.freeze({ method: "Learned", source: "friend" });
  const history = Object.freeze([sight, report]);
  const knows = compile_law({ mode: "at-least", method: "Learned" });
  const heard = compile_law({ mode: "specifically", method: "Learned" });

  expect(knows(history).event).toBe(sight);
  expect(heard(history).event).toBe(report);
  expect(knows([report, sight]).event).toBe(report);
  expect(heard([sight])).toBeNull();
});

test("a local hierarchy can remove a shortcut and add a different route", () => {
  const condition = { mode: "at-least", method: "Learned" };
  const usual = compile_law(condition);
  const local = compile_law({
    ...condition,
    hierarchy: { Learned: [], Witnessed: [], Dreamed: ["Revealed"], Revealed: ["Learned"] },
  });
  const sight = { method: "Witnessed", source: "shore" };
  const dream = { method: "Dreamed", source: "sleep" };

  expect(local([sight])).toBeNull();
  expect(local([sight, dream]).path).toEqual(["Dreamed", "Revealed", "Learned"]);
  expect(usual([sight]).event).toBe(sight);
});

test("an exact match cannot hide an invalid branch of the same hierarchy", () => {
  const condition = { mode: "specifically", method: "Learned" };

  for (const hierarchy of [
    { Learned: [], Dreamed: ["Unknown"] },
    { Learned: [], Dreamed: ["Revealed"], Revealed: ["Dreamed"] },
  ]) {
    expect(() => compile_law({ ...condition, hierarchy })).toThrow();
  }
});
