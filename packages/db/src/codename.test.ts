import assert from "node:assert/strict";
import { test } from "node:test";
import { generateCodename } from "./codename.js";

test("generateCodename returns an adjective-animal pair", () => {
  assert.match(generateCodename(), /^[a-z]+-[a-z]+$/);
});

test("a numbered codename adds a number to the pair", () => {
  assert.match(generateCodename({ numbered: true }), /^[a-z]+-[a-z]+-\d{4,6}$/);
});
