import assert from "node:assert/strict";
import test from "node:test";
import type { ClickHouseClient } from "@clickhouse/client";
import {
  countSeries,
  listAttributeKeys,
  listServices,
  queryLogs,
  queryMetrics,
  queryTraces,
} from "./index.js";

function recordingClient(queries: string[]): ClickHouseClient {
  return {
    query: async ({ query }: { query: string }) => {
      queries.push(query);
      return { json: async () => [] };
    },
  } as unknown as ClickHouseClient;
}

test("a service attribute filter with an empty value keeps its raw predicate", async () => {
  const queries: string[] = [];
  const ch = {
    query: async ({ query }: { query: string }) => {
      queries.push(query);
      return { json: async () => (query.startsWith("EXISTS TABLE") ? [{ result: 1 }] : []) };
    },
  } as unknown as ClickHouseClient;
  await countSeries(
    ch,
    "project-1",
    "logs",
    { resourceAttrs: [{ key: "service.name", value: "" }] },
    undefined,
    { n: 1, unit: "HOUR" },
  );
  assert.equal(queries.length, 1);
  assert.match(queries[0] ?? "", /FROM otel_logs/);
  assert.match(queries[0] ?? "", /ServiceName = \{attr_v_0:String\}/);
});

test("raw telemetry queries filter through the materialized project column", async () => {
  const queries: string[] = [];
  const ch = recordingClient(queries);
  const range = {
    since: "2026-07-23T00:00:00.000Z",
    until: "2026-07-23T01:00:00.000Z",
  };

  await queryLogs(ch, "project-1", { range, limit: 10 });
  await queryTraces(ch, "project-1", { range, limit: 10 });
  await queryMetrics(ch, "project-1", { range, limit: 10 });
  await listServices(ch, "project-1", range);
  await listAttributeKeys(ch, "project-1", range);
  await countSeries(ch, "project-1", "logs", { range }, undefined, {
    n: 1,
    unit: "HOUR",
  });

  const logAndTraceQueries = queries.filter((query) => /\bFROM otel_(logs|traces)\b/.test(query));
  assert.ok(logAndTraceQueries.length > 0);
  for (const query of logAndTraceQueries) {
    assert.match(query, /SuperlogProjectId = \{projectId:String\}/);
    assert.doesNotMatch(
      query,
      /ResourceAttributes\['superlog\.project_id'\] = \{projectId:String\}/,
    );
  }

  const metricQueries = queries.filter((query) => /\bFROM otel_metrics_/.test(query));
  assert.ok(metricQueries.length > 0);
  for (const query of metricQueries) {
    assert.match(query, /ResourceAttributes\['superlog\.project_id'\] = \{projectId:String\}/);
  }
});
