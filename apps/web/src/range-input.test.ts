import assert from "node:assert/strict";
import test from "node:test";
import { parseRangeInput, parseRangeInputForVisibleRange } from "./design/range-input.ts";

test("parseRangeInput parses a local clock range on the current date", () => {
  const now = new Date(2026, 6, 16, 12, 34, 56, 789);
  const result = parseRangeInput("17:00-19:00", now.getTime());

  assert.deepEqual(result, {
    type: "absolute",
    range: {
      since: new Date(2026, 6, 16, 17, 0).toISOString(),
      until: new Date(2026, 6, 16, 19, 0).toISOString(),
    },
  });
});

test("parseRangeInput preserves relative duration input", () => {
  assert.deepEqual(parseRangeInput("last 30 minutes", Date.now()), {
    type: "relative",
    seconds: 30 * 60,
    label: "Last 30 minutes",
  });
});

{
  const cases: Array<[string, number]> = [
    ["1.1h", 3960],
    ["1.1d", 95040],
    ["0.1m", 6],
    ["1.5h", 5400],
  ];
  for (const [input, seconds] of cases) {
    test(`parseRangeInput rounds ${input} to ${seconds} whole seconds`, () => {
      const result = parseRangeInput(input, Date.now());
      assert.equal(result?.type, "relative");
      assert.equal(result?.type === "relative" ? result.seconds : undefined, seconds);
    });
  }
}

test("parseRangeInput rejects durations that round to zero seconds", () => {
  assert.equal(parseRangeInput("0.1s", Date.now()), null);
  assert.equal(parseRangeInput("0.4s", Date.now()), null);
});

test("clock ranges use the visible historical range date", () => {
  assert.deepEqual(
    parseRangeInputForVisibleRange(
      "17:00-19:00",
      {
        since: "2025-04-03T08:00:00.000Z",
        until: "2025-04-03T10:00:00.000Z",
      },
      new Date(2026, 6, 16, 12).getTime(),
    ),
    {
      type: "absolute",
      range: {
        since: new Date(2025, 3, 3, 17, 0).toISOString(),
        until: new Date(2025, 3, 3, 19, 0).toISOString(),
      },
    },
  );
});

test("clock ranges choose the visible day containing the interval", () => {
  assert.deepEqual(
    parseRangeInputForVisibleRange(
      "09:00-10:00",
      {
        since: new Date(2025, 3, 3, 18).toISOString(),
        until: new Date(2025, 3, 4, 18).toISOString(),
      },
      new Date(2026, 6, 16, 12).getTime(),
    ),
    {
      type: "absolute",
      range: {
        since: new Date(2025, 3, 4, 9).toISOString(),
        until: new Date(2025, 3, 4, 10).toISOString(),
      },
    },
  );
});
