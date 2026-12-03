import "dotenv/config";
import assert from "node:assert/strict";
import { type KeyObject, createHash, generateKeyPairSync, randomBytes, verify } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, afterEach, before, mock, test } from "node:test";
import type { ClickHouseClient } from "@clickhouse/client";
import { closeDb, db, hashToken, runMigrations, schema } from "@superlog/db";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import {
  McpForwardRedirectError,
  forwardMcpRequest,
  mcpForwardAccess,
  parseForwardSigningKey,
  signForwardAssertion,
  workspaceMcpEndpoint,
} from "./forwarding.js";
import { mountMcpPublic } from "./index.js";

const orgIds: string[] = [];
const userIds: string[] = [];
const clientIds: string[] = [];

const signer = generateKeyPairSync("ml-dsa-87");
const signingKeyText = signer.privateKey
  .export({ format: "der", type: "pkcs8" })
  .toString("base64");
const parsedSigningKey = parseForwardSigningKey(signingKeyText);
if (!parsedSigningKey) throw new Error("test signing key did not parse");
const signingKey = parsedSigningKey;

// The claims of an assertion signed by the test key, after checking the
// signature, the header, and that it covers exactly this body.
function verifiedClaims(
  assertion: string | null,
  body: string | Uint8Array,
  { alg, publicKey }: { alg: string; publicKey: KeyObject } = {
    alg: "ML-DSA-87",
    publicKey: signer.publicKey,
  },
): Record<string, unknown> {
  assert.ok(assertion);
  const [header, payload, signature] = assertion.split(".") as [string, string, string];
  assert.deepEqual(JSON.parse(Buffer.from(header, "base64url").toString()), {
    alg,
    typ: "JWT",
  });
  assert.ok(
    verify(
      null,
      Buffer.from(`${header}.${payload}`),
      publicKey,
      Buffer.from(signature, "base64url"),
    ),
  );
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString()) as Record<
    string,
    unknown
  >;
  assert.equal(claims.body, createHash("sha256").update(body).digest("base64url"));
  return claims;
}

before(async () => {
  await runMigrations();
});

afterEach(() => {
  mock.restoreAll();
  Reflect.deleteProperty(process.env, "LEGACY_MCP_FORWARD_SIGNING_KEY");
});

after(async () => {
  try {
    for (const orgId of orgIds) await db.delete(schema.orgs).where(eq(schema.orgs.id, orgId));
    for (const userId of userIds) await db.delete(schema.users).where(eq(schema.users.id, userId));
    for (const clientId of clientIds) {
      await db.delete(schema.mcpOauthClients).where(eq(schema.mcpOauthClients.id, clientId));
    }
  } finally {
    await closeDb();
  }
});

test("forwards read-only access unless the token has the full grant", () => {
  assert.equal(mcpForwardAccess("mcp:read mcp:write", false), "read-write");
  assert.equal(mcpForwardAccess("mcp:read", false), "read");
  assert.equal(mcpForwardAccess("mcp:read mcp:write superlog:telemetry", true), "read");
  // Personal access tokens without a scope keep full access, as they do here.
  assert.equal(mcpForwardAccess(null, false), "read-write");
});

test("reads the signing key only as a base64 PKCS#8 ML-DSA-87 or Ed25519 key", () => {
  assert.equal(parseForwardSigningKey(` ${signingKeyText} `)?.asymmetricKeyType, "ml-dsa-87");
  const ed25519 = generateKeyPairSync("ed25519").privateKey;
  assert.equal(
    parseForwardSigningKey(ed25519.export({ format: "der", type: "pkcs8" }).toString("base64"))
      ?.asymmetricKeyType,
    "ed25519",
  );
  const pkcs8 = (key: KeyObject) => key.export({ format: "der", type: "pkcs8" }).toString("base64");
  for (const value of [
    undefined,
    "",
    "not base64!",
    "forward-secret",
    pkcs8(generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey),
    pkcs8(generateKeyPairSync("ml-dsa-44").privateKey),
    pkcs8(generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey),
  ]) {
    assert.equal(parseForwardSigningKey(value), null, String(value).slice(0, 20));
  }
});

test("signs with ML-DSA-87, or with EdDSA while an Ed25519 key is configured", () => {
  const forward = {
    access: "read" as const,
    audience: "https://us.example.com",
    email: "member@example.com",
    projectId: "00000000-0000-4000-8000-000000000001",
  };
  const body = new TextEncoder().encode('{"jsonrpc":"2.0","id":1,"method":"ping"}');
  const claims = verifiedClaims(signForwardAssertion({ ...forward, signingKey }, body), body);
  assert.equal(claims.aud, forward.audience);

  const ed25519 = generateKeyPairSync("ed25519");
  verifiedClaims(signForwardAssertion({ ...forward, signingKey: ed25519.privateKey }, body), body, {
    alg: "EdDSA",
    publicKey: ed25519.publicKey,
  });
});

test("sends the assertion only to an HTTPS workspace origin or localhost", () => {
  assert.equal(
    workspaceMcpEndpoint("https://us.example.com")?.toString(),
    "https://us.example.com/api/mcp",
  );
  assert.equal(
    workspaceMcpEndpoint("https://us.example.com/somewhere?x=1")?.toString(),
    "https://us.example.com/api/mcp",
  );
  assert.equal(
    workspaceMcpEndpoint("http://localhost:3000")?.toString(),
    "http://localhost:3000/api/mcp",
  );
  assert.equal(workspaceMcpEndpoint("http://us.example.com"), null);
  assert.equal(workspaceMcpEndpoint("https://user:pass@us.example.com"), null);
  assert.equal(workspaceMcpEndpoint("not a url"), null);
});

test("forwards the JSON-RPC body unchanged and streams the answer back", async () => {
  const body = JSON.stringify({ id: 1, jsonrpc: "2.0", method: "tools/list" });
  let sent: { url: string; init: RequestInit } | undefined;
  const send = async (url: string | URL | Request, init?: RequestInit) => {
    sent = { url: String(url), init: init ?? {} };
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"jsonrpc":"2.0",'));
        controller.enqueue(new TextEncoder().encode('"id":1,"result":{}}'));
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "application/json",
        "mcp-session-id": "session-2",
        "retry-after": "5",
        "set-cookie": "session=1",
        "www-authenticate": "Bearer realm=other",
      },
    });
  };

  const response = await forwardMcpRequest(
    new Request("https://api.example.com/mcp", {
      method: "POST",
      body,
      headers: {
        accept: "application/json, text/event-stream",
        authorization: "Bearer old-token",
        "content-type": "application/json",
        cookie: "session=old",
        "last-event-id": "event-7",
        "mcp-protocol-version": "2025-06-18",
        "mcp-session-id": "session-1",
      },
    }),
    {
      access: "read",
      signingKey,
      email: "ash@example.com",
      endpoint: new URL("https://us.example.com/api/mcp"),
      projectId: "11111111-1111-4111-8111-111111111111",
    },
    send as typeof fetch,
  );

  assert.ok(sent);
  assert.equal(sent.url, "https://us.example.com/api/mcp");
  assert.equal(sent.init.method, "POST");
  assert.equal(new TextDecoder().decode(sent.init.body as ArrayBuffer), body);
  const { "x-legacy-mcp-assertion": assertion, ...sentHeaders } = Object.fromEntries(
    new Headers(sent.init.headers).entries(),
  );
  assert.deepEqual(sentHeaders, {
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
    "last-event-id": "event-7",
    "mcp-protocol-version": "2025-06-18",
    "mcp-session-id": "session-1",
  });
  const claims = verifiedClaims(assertion ?? null, body);
  const { iat, exp, jti, ...rest } = claims as { exp: number; iat: number; jti: string };
  assert.deepEqual(rest, {
    access: "read",
    aud: "https://us.example.com",
    body: createHash("sha256").update(body).digest("base64url"),
    email: "ash@example.com",
    iss: "superlog-legacy-mcp",
    project: "11111111-1111-4111-8111-111111111111",
  });
  assert.ok(Math.abs(iat - Date.now() / 1000) < 5);
  assert.equal(exp - iat, 60);
  assert.match(jti, /^[A-Za-z0-9_-]{22}$/);
  assert.equal(response.status, 200);
  assert.equal(sent.init.redirect, "manual");
  assert.deepEqual(Object.fromEntries(response.headers.entries()), {
    "content-type": "application/json",
    "mcp-session-id": "session-2",
    "retry-after": "5",
  });
  assert.equal(await response.text(), '{"jsonrpc":"2.0","id":1,"result":{}}');
});

test("never follows the workspace's redirect with the assertion", async () => {
  const elsewhere: string[] = [];
  const other = createServer((req, res) => {
    elsewhere.push(String(req.headers["x-legacy-mcp-assertion"]));
    res.end("{}");
  });
  await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
  const otherPort = (other.address() as AddressInfo).port;
  const workspace = createServer((_req, res) => {
    res.writeHead(307, { location: `http://127.0.0.1:${otherPort}/api/mcp` });
    res.end();
  });
  await new Promise<void>((resolve) => workspace.listen(0, "127.0.0.1", resolve));
  const workspacePort = (workspace.address() as AddressInfo).port;
  try {
    const forward = () =>
      forwardMcpRequest(
        new Request("https://api.example.com/mcp", { method: "POST", body: "{}" }),
        {
          access: "read",
          signingKey,
          email: "ash@example.com",
          endpoint: new URL(`http://localhost:${workspacePort}/api/mcp`),
          projectId: "11111111-1111-4111-8111-111111111111",
        },
      );

    await assert.rejects(forward, McpForwardRedirectError);
    assert.deepEqual(elsewhere, []);
  } finally {
    await Promise.all([
      new Promise((resolve) => workspace.close(resolve)),
      new Promise((resolve) => other.close(resolve)),
    ]);
  }
});

async function listen(handler: Parameters<typeof createServer>[1]) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    endpoint: new URL(`http://localhost:${(server.address() as AddressInfo).port}/api/mcp`),
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

function forwardTo(endpoint: URL, method: string, timeoutMs: number) {
  return forwardMcpRequest(
    new Request("https://api.example.com/mcp", {
      method,
      headers: { accept: "text/event-stream" },
    }),
    {
      access: "read",
      signingKey,
      email: "ash@example.com",
      endpoint,
      projectId: "11111111-1111-4111-8111-111111111111",
    },
    fetch,
    timeoutMs,
  );
}

test("keeps a stream open past the timeout once its headers arrive", async () => {
  const workspace = await listen((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data: one\n\n");
    setTimeout(() => res.end("data: two\n\n"), 300);
  });
  try {
    const response = await forwardTo(workspace.endpoint, "GET", 50);

    assert.equal(response.headers.get("content-type"), "text/event-stream");
    assert.equal(await response.text(), "data: one\n\ndata: two\n\n");
  } finally {
    await workspace.close();
  }
});

test("gives up when the workspace sends no headers in time", async () => {
  const workspace = await listen((_req, res) => {
    setTimeout(() => res.end("{}"), 1_000);
  });
  try {
    await assert.rejects(forwardTo(workspace.endpoint, "POST", 50));
  } finally {
    await workspace.close();
  }
});

async function seedToken(
  input: { cutOverAt?: Date | null; scope?: string; workspaceUrl?: string } = {},
) {
  const tag = `mcp-forward-${Date.now()}-${randomBytes(4).toString("hex")}`;
  const [user] = await db
    .insert(schema.users)
    .values({ email: `${tag}@example.com` })
    .returning();
  if (!user) throw new Error("seed user failed");
  userIds.push(user.id);
  const [org] = await db.insert(schema.orgs).values({ name: tag, slug: tag }).returning();
  if (!org) throw new Error("seed org failed");
  orgIds.push(org.id);
  await db.insert(schema.orgMembers).values({ orgId: org.id, userId: user.id, role: "owner" });
  const [project] = await db
    .insert(schema.projects)
    .values({ orgId: org.id, name: "Default", slug: "default" })
    .returning();
  if (!project) throw new Error("seed project failed");
  const [client] = await db
    .insert(schema.mcpOauthClients)
    .values({ name: tag, redirectUris: ["http://127.0.0.1/callback"] })
    .returning();
  if (!client) throw new Error("seed OAuth client failed");
  clientIds.push(client.id);

  const token = `mcp_${randomBytes(24).toString("hex")}`;
  await db.insert(schema.mcpOauthTokens).values({
    accessHash: hashToken(token),
    clientId: client.id,
    userId: user.id,
    projectId: project.id,
    resource: "http://localhost:4100/mcp",
    scope: input.scope ?? "mcp:read mcp:write",
    accessExpiresAt: new Date(Date.now() + 60_000),
  });
  if (input.cutOverAt !== undefined) {
    await db.insert(schema.projectMigrations).values({
      projectId: project.id,
      workspaceUrl: input.workspaceUrl ?? "https://us.example.com",
      cutOverAt: input.cutOverAt,
    });
  }
  return { email: user.email, projectId: project.id, token };
}

function mcpApp() {
  const app = new Hono();
  mountMcpPublic(app, {} as ClickHouseClient);
  return app;
}

function initialize(app: Hono, token: string) {
  return app.request("/mcp", {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      id: 1,
      jsonrpc: "2.0",
      method: "initialize",
      params: {
        capabilities: {},
        clientInfo: { name: "test", version: "1.0.0" },
        protocolVersion: "2025-06-18",
      },
    }),
  });
}

function stubWorkspace() {
  return mock.method(globalThis, "fetch", async () =>
    Response.json({
      id: 1,
      jsonrpc: "2.0",
      result: { serverInfo: { name: "superlog", version: "workspace" } },
    }),
  );
}

test("serves projects that are not cut over here", async () => {
  process.env.LEGACY_MCP_FORWARD_SIGNING_KEY = signingKeyText;
  const fetch = stubWorkspace();
  const app = mcpApp();

  for (const seeded of [await seedToken(), await seedToken({ cutOverAt: null })]) {
    const response = await initialize(app, seeded.token);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /"version":"0\.1\.0"/);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("forwards a cut-over project's requests as the token owner", async () => {
  process.env.LEGACY_MCP_FORWARD_SIGNING_KEY = signingKeyText;
  const fetch = stubWorkspace();
  const seeded = await seedToken({ cutOverAt: new Date(), scope: "mcp:read" });

  const response = await initialize(mcpApp(), seeded.token);

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    id: 1,
    jsonrpc: "2.0",
    result: { serverInfo: { name: "superlog", version: "workspace" } },
  });
  assert.equal(fetch.mock.callCount(), 1);
  const [url, init] = fetch.mock.calls[0]?.arguments as [URL, RequestInit];
  assert.equal(url.toString(), "https://us.example.com/api/mcp");
  const headers = new Headers(init.headers);
  assert.equal(headers.get("authorization"), null);
  assert.equal(headers.get("x-legacy-mcp-forward-token"), null);
  const claims = verifiedClaims(
    headers.get("x-legacy-mcp-assertion"),
    new Uint8Array(init.body as ArrayBuffer),
  );
  assert.equal(claims.aud, "https://us.example.com");
  assert.equal(claims.project, seeded.projectId);
  assert.equal(claims.email, seeded.email);
  assert.equal(claims.access, "read");
});

test("answers 502 when a cut-over project's workspace redirects", async () => {
  process.env.LEGACY_MCP_FORWARD_SIGNING_KEY = signingKeyText;
  const fetch = mock.method(globalThis, "fetch", async () =>
    Response.redirect("https://elsewhere.example.com/api/mcp", 302),
  );
  const seeded = await seedToken({ cutOverAt: new Date() });

  const response = await initialize(mcpApp(), seeded.token);

  assert.equal(response.status, 502);
  assert.equal(fetch.mock.callCount(), 1);
});

test("fails closed for a cut-over project with an empty or invalid address", async () => {
  process.env.LEGACY_MCP_FORWARD_SIGNING_KEY = signingKeyText;
  const fetch = stubWorkspace();
  const app = mcpApp();

  for (const workspaceUrl of ["", "not a url", "http://us.example.com"]) {
    const seeded = await seedToken({ cutOverAt: new Date(), workspaceUrl });
    const response = await initialize(app, seeded.token);
    assert.equal(response.status, 503, workspaceUrl);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("refuses a cut-over project's requests when forwarding is not configured", async () => {
  const fetch = stubWorkspace();
  const seeded = await seedToken({ cutOverAt: new Date() });

  for (const signingKey of [undefined, "forward-secret"]) {
    if (signingKey === undefined)
      Reflect.deleteProperty(process.env, "LEGACY_MCP_FORWARD_SIGNING_KEY");
    else process.env.LEGACY_MCP_FORWARD_SIGNING_KEY = signingKey;
    const response = await initialize(mcpApp(), seeded.token);
    assert.equal(response.status, 503);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("still rejects an unknown token before looking for a cutover", async () => {
  process.env.LEGACY_MCP_FORWARD_SIGNING_KEY = signingKeyText;
  const fetch = stubWorkspace();

  const response = await initialize(mcpApp(), "mcp_unknown");

  assert.equal(response.status, 401);
  assert.equal(fetch.mock.callCount(), 0);
});
