import "../agent-run.test-env.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { schema } from "@superlog/db";
import {
  type LinkedIncidentIssue,
  buildGroupingCandidate,
  findHeuristicIncidentMatch,
  findRepeatedLogIncidentMatch,
  findSameTraceIncidentMatch,
  groupingIssueInput,
  overlapCount,
  sampleResourceAttrs,
} from "./domain.js";

test("overlapCount compares only the top five normalized frames", () => {
  assert.equal(overlapCount(["a", "b", "c", "d", "e", "ignored"], ["x", "b", "c"]), 2);
  assert.equal(overlapCount(["ignored"], ["a", "b", "c", "d", "e", "ignored"]), 0);
});

test("findHeuristicIncidentMatch joins the strongest stack-frame match", () => {
  const issue = makeIssue(["svc/a.ts", "svc/b.ts", "svc/c.ts"]);
  const candidates = [makeIncident("inc-1"), makeIncident("inc-2")];
  const linked: LinkedIncidentIssue[] = [
    makeLinkedIssue("inc-1", ["svc/a.ts", "other.ts"]),
    makeLinkedIssue("inc-2", ["svc/a.ts", "svc/b.ts", "svc/c.ts"]),
  ];

  const match = findHeuristicIncidentMatch(issue, candidates, linked);

  assert.equal(match?.incident.id, "inc-2");
  assert.equal(match?.source, "heuristic");
  assert.equal(match?.reason, "Matched existing incident by 3 overlapping stack frames.");
});

test("findSameTraceIncidentMatch joins the incident sharing the issue's trace id", () => {
  // A log observation of an error: no stack-frame overlap and a severity-derived
  // exception type, but the same request (trace id) as an existing incident.
  const issue = {
    ...makeIssue(["svc/log.ts"]),
    exceptionType: "ERROR",
    lastSample: { traceId: "trace-xyz", spanId: "span-1" },
  } as unknown as schema.Issue;
  const candidates = [makeIncident("inc-1"), makeIncident("inc-2")];
  const linked: LinkedIncidentIssue[] = [
    {
      ...makeLinkedIssue("inc-2", ["svc/route.ts"]),
      lastSample: { traceId: "trace-xyz", spanId: "span-9" } as LinkedIncidentIssue["lastSample"],
    },
    {
      ...makeLinkedIssue("inc-1", ["other.ts"]),
      lastSample: { traceId: "trace-other", spanId: "span-2" } as LinkedIncidentIssue["lastSample"],
    },
  ];

  const match = findSameTraceIncidentMatch(issue, candidates, linked);

  assert.equal(match?.incident.id, "inc-2");
  assert.equal(match?.source, "heuristic");
  assert.match(match?.reason ?? "", /trace-xyz/);
});

test("findSameTraceIncidentMatch returns null when the issue has no trace id", () => {
  const issue = makeIssue(["svc/a.ts"]); // lastSample is null
  const candidates = [makeIncident("inc-1")];
  const linked: LinkedIncidentIssue[] = [makeLinkedIssue("inc-1", ["svc/a.ts"])];

  assert.equal(findSameTraceIncidentMatch(issue, candidates, linked), null);
});

function makeLogIssue(message: string, overrides: Record<string, unknown> = {}): schema.Issue {
  return {
    ...makeIssue([]),
    kind: "log",
    service: "api",
    exceptionType: "ERROR",
    message,
    ...overrides,
  } as unknown as schema.Issue;
}

function makeLinkedLog(
  incidentId: string,
  message: string,
  overrides: Partial<LinkedIncidentIssue> = {},
): LinkedIncidentIssue {
  return {
    ...makeLinkedIssue(incidentId, []),
    service: "api",
    exceptionType: "ERROR",
    message,
    ...overrides,
  };
}

test("findRepeatedLogIncidentMatch joins the newest incident with the same log text", () => {
  const match = findRepeatedLogIncidentMatch(
    makeLogIssue("request dropped from queue after 863ms"),
    [makeIncident("inc-1"), makeIncident("inc-2")],
    [
      makeLinkedLog("inc-1", "request dropped from queue after 1200ms", {
        lastSeen: new Date("2026-07-17T09:00:00Z"),
      }),
      makeLinkedLog("inc-2", "request dropped from queue after 90ms", {
        lastSeen: new Date("2026-07-17T10:00:00Z"),
      }),
    ],
  );

  assert.equal(match?.incident.id, "inc-2");
  assert.equal(match?.source, "heuristic");
});

test("findRepeatedLogIncidentMatch leaves anything but a true repeat to the model", () => {
  const candidates = [makeIncident("inc-1")];
  const text = "request dropped from queue after 863ms";
  const sample = (environment: string) =>
    ({ resourceAttrs: { "deployment.environment": environment } }) as never;
  const linked = [makeLinkedLog("inc-1", text, { lastSample: sample("production") })];
  const match = (issue: schema.Issue, rows = linked) =>
    findRepeatedLogIncidentMatch(issue, candidates, rows);

  assert.equal(
    match(makeLogIssue(text, { lastSample: sample("production") }))?.incident.id,
    "inc-1",
  );
  assert.equal(match(makeLogIssue("request refused after 863ms")), null);
  assert.equal(match(makeLogIssue(text, { service: "billing" })), null);
  assert.equal(match(makeLogIssue(text, { exceptionType: "FATAL" })), null);
  assert.equal(match(makeLogIssue(text, { lastSample: sample("staging") })), null);
  assert.equal(match(makeLogIssue(text, { kind: "span" })), null);
  assert.equal(match(makeLogIssue(text, { normalizedFrames: ["svc/a.ts"] })), null);
  // A stack trace in a format the fingerprint parser cannot read leaves no frames.
  const traced = { logAttrs: { "exception.stacktrace": "Traceback: a.py line 1" } } as never;
  assert.equal(match(makeLogIssue(text, { lastSample: traced })), null);
  assert.equal(
    match(makeLogIssue(text), [makeLinkedLog("inc-1", text, { lastSample: traced })]),
    null,
  );
  assert.equal(match(makeLogIssue("")), null);
  assert.equal(match(makeLogIssue(text), [makeLinkedLog("inc-closed", text)]), null);
});

test("sampleResourceAttrs prioritizes grouping keys and bounds untrusted telemetry", () => {
  const resourceAttrs = Object.fromEntries(
    Array.from({ length: 100 }, (_, index) => [`custom.attribute.${index}`, "x".repeat(1_000)]),
  );
  resourceAttrs["deployment.environment.name"] = "production";
  resourceAttrs["service.version"] = "v1.2.3";

  const compacted = sampleResourceAttrs({ resourceAttrs } as never);

  assert.equal(compacted?.["deployment.environment.name"], "production");
  assert.equal(compacted?.["service.version"], "v1.2.3");
  assert.ok(Object.keys(compacted ?? {}).length <= 20);
  assert.ok(JSON.stringify(compacted).length < 10_000);
});

test("sampleResourceAttrs keeps distinct long attribute keys distinct", () => {
  const sharedPrefix = "custom.attribute.".repeat(10);
  const compacted = sampleResourceAttrs({
    resourceAttrs: {
      [`${sharedPrefix}primary`]: "one",
      [`${sharedPrefix}replica`]: "two",
    },
  } as never);

  assert.equal(Object.keys(compacted ?? {}).length, 2);
  assert.deepEqual(new Set(Object.values(compacted ?? {})), new Set(["one", "two"]));
  assert.ok(Object.keys(compacted ?? {}).every((key) => key.length <= 120));
});

test("groupingIssueInput omits lifetime occurrence evidence for a recurrence", () => {
  const input = groupingIssueInput(makeIssue(["svc/a.ts"]), {
    includeLifetimeOccurrenceEvidence: false,
  });

  assert.equal("firstSeen" in input, false);
  assert.equal("eventCount" in input, false);
  assert.equal(input.lastSeen, "2026-07-17T10:05:00.000Z");
});

test("groupingIssueInput and buildGroupingCandidate keep LLM input shape explicit", () => {
  const issue = {
    ...makeIssue(["svc/a.ts"]),
    eventCount: 2,
    lastSample: {
      traceId: "trace-1",
      spanId: "span-1",
      stacktrace: "stack",
      resourceAttrs: {
        "deployment.environment.name": "prod",
        "service.version": "v1.2.3",
        "vcs.repository.url.full": "https://github.com/acme/api",
      },
    },
  } as unknown as schema.Issue;
  const candidate = buildGroupingCandidate(makeIncident("inc-1"), [
    {
      ...makeLinkedIssue("inc-1", ["svc/a.ts"]),
      firstSeen: new Date("2026-07-17T10:00:00.000Z"),
      lastSeen: new Date("2026-07-17T10:05:00.000Z"),
      eventCount: 2,
      lastSample: {
        traceId: "trace-2",
        spanId: "span-2",
        resourceAttrs: {
          "deployment.environment.name": "prod",
          "service.version": "v1.2.3",
        },
      } as unknown as LinkedIncidentIssue["lastSample"],
    },
  ]);

  assert.deepEqual(groupingIssueInput(issue), {
    id: "issue-1",
    title: "Issue title",
    service: "api",
    exceptionType: "TypeError",
    message: "boom",
    topFrame: "svc/a.ts",
    normalizedFrames: ["svc/a.ts"],
    firstSeen: "2026-07-17T10:00:00.000Z",
    lastSeen: "2026-07-17T10:05:00.000Z",
    eventCount: 2,
    observedAt: "2026-07-17T10:05:00.000Z",
    stacktrace: "stack",
    traceId: "trace-1",
    spanId: "span-1",
    logAttrs: null,
    resourceAttrs: {
      "deployment.environment.name": "prod",
      "service.version": "v1.2.3",
      "vcs.repository.url.full": "https://github.com/acme/api",
    },
  });
  assert.ok(candidate?.representative);
  assert.equal(candidate.representative.traceId, "trace-2");
  assert.deepEqual(candidate.representative.normalizedFrames, ["svc/a.ts"]);
  assert.deepEqual(candidate.representative.resourceAttrs, {
    "deployment.environment.name": "prod",
    "service.version": "v1.2.3",
  });
  // Linked issues now travel with the candidate so inspect_incident can show
  // stack traces and code locations.
  assert.equal(candidate.issues?.length, 1);
  assert.equal(candidate.issues?.[0]?.id, "iss-linked");
  assert.equal(candidate.issues?.[0]?.firstSeen, "2026-07-17T10:00:00.000Z");
  assert.equal(candidate.issues?.[0]?.lastSeen, "2026-07-17T10:05:00.000Z");
  assert.equal(candidate.issues?.[0]?.eventCount, 2);
});

test("buildGroupingCandidate omits lifetime counts that predate a recurrence window", () => {
  const candidate = buildGroupingCandidate(
    {
      ...makeIncident("inc-recurrence"),
      firstSeen: new Date("2026-07-18T10:00:00.000Z"),
    },
    [
      {
        ...makeLinkedIssue("inc-recurrence", ["svc/a.ts"]),
        firstSeen: new Date("2026-07-17T10:00:00.000Z"),
        lastSeen: new Date("2026-07-18T10:05:00.000Z"),
        eventCount: 99,
      },
    ],
  );

  assert.equal("firstSeen" in (candidate?.issues?.[0] ?? {}), false);
  assert.equal("eventCount" in (candidate?.issues?.[0] ?? {}), false);
});

test("groupingIssueInput compacts an oversized generated-code frame without losing diagnostics", () => {
  const headline =
    'Internal server error: Failed to resolve import "./missing.png" from "app/feature.tsx".';
  const stackTail = "at TransformPluginContext.error\nat normalizeUrl";
  const generatedLine = `1 | ${"jsxDEV(path, generatedMetadata);".repeat(25_000)}`;
  const message = `${headline}\nPlugin: vite:import-analysis\n${generatedLine}\n${stackTail}`;
  const issue = { ...makeIssue([]), message } as schema.Issue;

  const input = groupingIssueInput(issue);

  assert.ok(message.length > 600_000);
  assert.ok((input.message?.length ?? 0) <= 12_000);
  assert.match(input.message ?? "", /Failed to resolve import/);
  assert.match(input.message ?? "", /omitted [\d,]+ chars/);
  assert.match(input.message ?? "", /at normalizeUrl/);
});

test("buildGroupingCandidate reads log-sample stacktraces and strips them from logAttrs", () => {
  const candidate = buildGroupingCandidate(makeIncident("inc-1"), [
    {
      ...makeLinkedIssue("inc-1", []),
      lastSample: {
        logAttrs: {
          "exception.stacktrace": "Traceback (most recent call last): boom",
          "code.file.path": "/app/x.py",
        },
      } as unknown as LinkedIncidentIssue["lastSample"],
    },
  ]);
  assert.equal(candidate?.issues?.[0]?.stacktrace, "Traceback (most recent call last): boom");
  assert.deepEqual(candidate?.issues?.[0]?.logAttrs, { "code.file.path": "/app/x.py" });
});

function makeIssue(normalizedFrames: string[]): schema.Issue {
  return {
    id: "issue-1",
    title: "Issue title",
    service: "api",
    exceptionType: "TypeError",
    message: "boom",
    topFrame: normalizedFrames[0] ?? null,
    normalizedFrames,
    firstSeen: new Date("2026-07-17T10:00:00.000Z"),
    lastSeen: new Date("2026-07-17T10:05:00.000Z"),
    lastSample: null,
  } as schema.Issue;
}

function makeIncident(id: string): schema.Incident {
  return {
    id,
    title: `Incident ${id}`,
    service: "api",
    firstSeen: new Date(0),
    lastSeen: new Date(1),
    issueCount: 1,
  } as schema.Incident;
}

function makeLinkedIssue(incidentId: string, normalizedFrames: string[]): LinkedIncidentIssue {
  return {
    incidentId,
    issueId: "iss-linked",
    service: null,
    title: "Linked issue",
    exceptionType: "TypeError",
    message: "boom",
    topFrame: normalizedFrames[0] ?? null,
    normalizedFrames,
    lastSample: null,
    firstSeen: new Date(0),
    lastSeen: new Date(1),
    eventCount: 1,
  };
}
