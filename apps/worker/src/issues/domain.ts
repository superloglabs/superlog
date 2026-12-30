import { createHash } from "node:crypto";
import { type IssueSample, environmentFromResourceAttrs, type schema } from "@superlog/db";
import { repeatedLogText } from "@superlog/fingerprint";
import type { GroupingCandidateIncident, GroupingNewIssue } from "../grouping.js";
import { compactDiagnosticText } from "../grouping/domain.js";

export type IssueGroupingState = "grouped" | "pending" | "standalone" | "failed";
export type IssueGroupingSource = "heuristic" | "llm" | "manual" | null;

export type LinkedIncidentIssue = {
  incidentId: string;
  issueId: string;
  title: string;
  service: string | null;
  exceptionType: string;
  message: string | null;
  topFrame: string | null;
  normalizedFrames: string[];
  lastSample: IssueSample | null;
  firstSeen?: Date;
  lastSeen: Date;
  eventCount?: number;
};

export type IncidentMatch = {
  incident: schema.Incident;
  source: Exclude<IssueGroupingSource, "manual" | null>;
  reason: string | null;
};

export function overlapCount(a: string[], b: string[]): number {
  const bset = new Set(b.slice(0, 5));
  return a.slice(0, 5).filter((frame) => bset.has(frame)).length;
}

export function issueSample(issue: schema.Issue): IssueSample | null {
  return (issue.lastSample ?? null) as IssueSample | null;
}

const GROUPING_STACKTRACE_CAP = 4000;

// Log-derived samples carry their traceback in logAttrs['exception.stacktrace']
// (the OTel log-record convention) rather than the sample's own stacktrace
// field — read both so log-kind issues aren't presented traceless.
export function sampleStacktrace(sample: IssueSample | null): string | null {
  const raw = sample?.stacktrace ?? sample?.logAttrs?.["exception.stacktrace"] ?? null;
  return raw ? raw.slice(0, GROUPING_STACKTRACE_CAP) : null;
}

// Everything except the (potentially huge) inline stacktrace — code location,
// route, request ids. Cheap, structured signal for the grouping agent.
export function sampleLogAttrs(sample: IssueSample | null): Record<string, string> | null {
  const attrs = sample?.logAttrs;
  if (!attrs) return null;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(attrs)) {
    if (key === "exception.stacktrace") continue;
    out[key] = String(value).slice(0, 300);
  }
  return Object.keys(out).length ? out : null;
}

const GROUPING_RESOURCE_ATTR_KEYS = [
  "deployment.environment",
  "deployment.environment.name",
  "environment",
  "service.name",
  "service.namespace",
  "service.version",
  "vcs.repository.url.full",
] as const;
const GROUPING_RESOURCE_ATTR_COUNT_CAP = 20;
const GROUPING_RESOURCE_ATTR_KEY_CAP = 120;
const GROUPING_RESOURCE_ATTR_VALUE_CAP = 300;

function compactResourceAttrKey(key: string): string {
  if (key.length <= GROUPING_RESOURCE_ATTR_KEY_CAP) return key;
  const digest = createHash("sha256").update(key).digest("hex").slice(0, 12);
  return `${key.slice(0, GROUPING_RESOURCE_ATTR_KEY_CAP - digest.length - 1)}~${digest}`;
}

export function sampleResourceAttrs(sample: IssueSample | null): Record<string, string> | null {
  const attrs = sample?.resourceAttrs;
  if (!attrs) return null;
  const priority = new Map<string, number>(
    GROUPING_RESOURCE_ATTR_KEYS.map((key, index) => [key, index]),
  );
  const entries = Object.entries(attrs).sort(([left], [right]) => {
    const leftPriority = priority.get(left) ?? GROUPING_RESOURCE_ATTR_KEYS.length;
    const rightPriority = priority.get(right) ?? GROUPING_RESOURCE_ATTR_KEYS.length;
    return leftPriority - rightPriority || left.localeCompare(right);
  });
  const out: Record<string, string> = {};
  for (const [key, value] of entries.slice(0, GROUPING_RESOURCE_ATTR_COUNT_CAP)) {
    out[compactResourceAttrKey(key)] = String(value).slice(0, GROUPING_RESOURCE_ATTR_VALUE_CAP);
  }
  return Object.keys(out).length ? out : null;
}

export function groupingIssueInput(
  issue: schema.Issue,
  opts: { includeLifetimeOccurrenceEvidence?: boolean } = {},
): GroupingNewIssue {
  const sample = issueSample(issue);
  const includeLifetimeOccurrenceEvidence = opts.includeLifetimeOccurrenceEvidence !== false;
  return {
    id: issue.id,
    title: issue.title,
    service: issue.service,
    exceptionType: issue.exceptionType,
    message: compactDiagnosticText(issue.message),
    topFrame: issue.topFrame,
    normalizedFrames: issue.normalizedFrames ?? [],
    ...(includeLifetimeOccurrenceEvidence ? { firstSeen: issue.firstSeen.toISOString() } : {}),
    lastSeen: issue.lastSeen.toISOString(),
    ...(includeLifetimeOccurrenceEvidence ? { eventCount: issue.eventCount } : {}),
    observedAt: issue.lastSeen.toISOString(),
    stacktrace: sampleStacktrace(sample),
    traceId: sample?.traceId ?? null,
    spanId: sample?.spanId ?? null,
    logAttrs: sampleLogAttrs(sample),
    resourceAttrs: sampleResourceAttrs(sample),
  };
}

export function findHeuristicIncidentMatch(
  issue: schema.Issue,
  candidates: schema.Incident[],
  linked: LinkedIncidentIssue[],
): IncidentMatch | null {
  if ((issue.normalizedFrames ?? []).length < 2) return null;

  let best: { incident: schema.Incident; overlap: number; reason: string } | null = null;
  for (const candidate of candidates) {
    const overlaps = linked
      .filter((row) => row.incidentId === candidate.id)
      .map((row) => overlapCount(issue.normalizedFrames ?? [], row.normalizedFrames ?? []));
    const overlap = overlaps.length > 0 ? Math.max(...overlaps) : 0;
    if (overlap < 2) continue;
    if (!best || overlap > best.overlap) {
      best = {
        incident: candidate,
        overlap,
        reason: `Matched existing incident by ${overlap} overlapping stack frames.`,
      };
    }
  }
  if (!best) return null;
  return { incident: best.incident, source: "heuristic", reason: best.reason };
}

// Same trace id ⇒ same request ⇒ same incident. A span exception and its own
// log line, or several log lines from one failed request, are one error
// observed more than once — join them deterministically instead of leaving it
// to the LLM (whose "distinct exception type" heuristic wrongly splits a log,
// whose type is a severity like ERROR, from its span). Trace ids are
// per-request, so this never merges unrelated failures. Returns the most
// recently-seen candidate that shares the issue's trace id.
export function findSameTraceIncidentMatch(
  issue: schema.Issue,
  candidates: schema.Incident[],
  linked: LinkedIncidentIssue[],
): IncidentMatch | null {
  const traceId = issueSample(issue)?.traceId;
  if (!traceId) return null;

  let best: { incident: schema.Incident; lastSeen: number } | null = null;
  for (const candidate of candidates) {
    const shares = linked.some(
      (row) => row.incidentId === candidate.id && row.lastSample?.traceId === traceId,
    );
    if (!shares) continue;
    const lastSeen = candidate.lastSeen.getTime();
    if (!best || lastSeen > best.lastSeen) best = { incident: candidate, lastSeen };
  }
  if (!best) return null;
  return {
    incident: best.incident,
    source: "heuristic",
    reason: `Same request: shares trace id ${traceId} with this incident.`,
  };
}

// How many linked issues a repeated log is compared with, newest first. A burst
// repeats something recent, and an incident can hold tens of thousands of
// issues, so comparing all of them would hold up the worker.
const REPEATED_LOG_SCAN_LIMIT = 2_000;

// A log line that differs from an earlier one only by values such as a duration
// gets its own fingerprint, so one fault can produce thousands of issues. Join
// the open incident that already has the same line instead of asking the model.
// Only logs without a stack trace qualify: their text is their whole identity.
export function findRepeatedLogIncidentMatch(
  issue: schema.Issue,
  candidates: schema.Incident[],
  linked: LinkedIncidentIssue[],
): IncidentMatch | null {
  if (issue.kind !== "log" || (issue.normalizedFrames ?? []).length > 0) return null;
  if (!issue.message?.trim() || sampleStacktrace(issueSample(issue))) return null;

  const open = new Map(candidates.map((candidate) => [candidate.id, candidate]));
  const environment = environmentFromResourceAttrs(issueSample(issue)?.resourceAttrs);
  const recent = linked
    .filter(
      (row) =>
        open.has(row.incidentId) &&
        row.message &&
        row.service === issue.service &&
        row.exceptionType === issue.exceptionType &&
        (row.normalizedFrames ?? []).length === 0 &&
        !sampleStacktrace(row.lastSample) &&
        environmentFromResourceAttrs(row.lastSample?.resourceAttrs) === environment,
    )
    .sort((a, b) => b.lastSeen.getTime() - a.lastSeen.getTime())
    .slice(0, REPEATED_LOG_SCAN_LIMIT);

  const text = repeatedLogText(issue.message);
  const repeat = recent.find((row) => repeatedLogText(row.message ?? "") === text);
  const incident = repeat && open.get(repeat.incidentId);
  if (!incident) return null;
  return {
    incident,
    source: "heuristic",
    reason: "Same log line as an issue already in this incident.",
  };
}

// How many linked issues each candidate carries into inspect_incident. The
// newest ones carry the freshest samples; older siblings add little.
const GROUPING_CANDIDATE_ISSUE_LIMIT = 5;

export function buildGroupingCandidate(
  incident: schema.Incident,
  linked: LinkedIncidentIssue[],
): GroupingCandidateIncident | null {
  const rows = linked
    .filter((row) => row.incidentId === incident.id)
    .sort((a, b) => b.lastSeen.getTime() - a.lastSeen.getTime());
  const representative = rows[0];
  if (!representative) return null;
  return {
    id: incident.id,
    title: incident.title,
    service: incident.service,
    firstSeen: incident.firstSeen.toISOString(),
    lastSeen: incident.lastSeen.toISOString(),
    issueCount: incident.issueCount,
    representative: {
      exceptionType: representative.exceptionType,
      message: representative.message,
      topFrame: representative.topFrame,
      normalizedFrames: representative.normalizedFrames ?? [],
      traceId: representative.lastSample?.traceId ?? null,
      spanId: representative.lastSample?.spanId ?? null,
      resourceAttrs: sampleResourceAttrs(representative.lastSample),
    },
    // Full per-issue context (stack traces, code locations) so the agent can
    // compare root causes instead of message wording. Surfaced by
    // inspect_incident; the index line only uses the first entry.
    issues: rows.slice(0, GROUPING_CANDIDATE_ISSUE_LIMIT).map((row) => {
      // Issue counters are lifetime totals. They are valid evidence for this
      // incident only when the issue itself began in this incident's window;
      // recurrent issues otherwise include occurrences from older incidents.
      const occurrenceEvidenceIsIncidentScoped =
        row.firstSeen !== undefined &&
        row.eventCount !== undefined &&
        row.firstSeen.getTime() >= incident.firstSeen.getTime();
      return {
        id: row.issueId,
        title: row.title,
        service: row.service,
        exceptionType: row.exceptionType,
        message: row.message,
        topFrame: row.topFrame,
        normalizedFrames: row.normalizedFrames ?? [],
        traceId: row.lastSample?.traceId ?? null,
        spanId: row.lastSample?.spanId ?? null,
        logAttrs: sampleLogAttrs(row.lastSample),
        stacktrace: sampleStacktrace(row.lastSample),
        resourceAttrs: sampleResourceAttrs(row.lastSample),
        ...(occurrenceEvidenceIsIncidentScoped
          ? { firstSeen: row.firstSeen?.toISOString(), eventCount: row.eventCount }
          : {}),
        lastSeen: row.lastSeen.toISOString(),
      };
    }),
  };
}
