/**
 * Standalone P2 verification: boots the real EventServer + GraphState, then
 * drives a full run lifecycle over HTTP (and one frame over WebSocket) while
 * asserting the runtime snapshot and the loopback/token security checks.
 *
 *   npm run verify:events
 */
import assert from "node:assert";
import * as http from "node:http";
import { once } from "node:events";
import { WebSocket } from "ws";
import { EventServer } from "../src/core/eventServer";
import {
  GraphState,
  RuntimeSnapshot,
  createTopologyResolver,
} from "../src/core/graphState";
import { AgentFlowEvent, GraphNode } from "../src/shared/protocol";

interface Resp {
  status: number;
  body: string;
}

function request(options: http.RequestOptions, body?: string): Promise<Resp> {
  return new Promise<Resp>((resolve, reject) => {
    const req = http.request(options, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () =>
        resolve({
          status: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString("utf8"),
        }),
      );
    });
    req.on("error", reject);
    if (body != null) {
      req.write(body);
    }
    req.end();
  });
}

function post(
  port: number,
  path: string,
  body: unknown,
  token?: string,
): Promise<Resp> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (token) {
    headers["x-agentflow-token"] = token;
  }
  const data = typeof body === "string" ? body : JSON.stringify(body);
  return request(
    { host: "127.0.0.1", port, path, method: "POST", headers },
    data,
  );
}

function node(id: string): GraphNode {
  return {
    id,
    label: id,
    kind: "agent",
    ecosystem: "copilot",
    declaredChildren: [],
    skills: [],
    userInvocable: true,
    modes: [],
    filePath: `<virtual>/${id}.agent.md`,
    source: "<virtual>",
  };
}

function waitForChange(
  state: GraphState,
  predicate: (snapshot: RuntimeSnapshot) => boolean,
  timeoutMs = 1000,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (predicate(state.snapshot())) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      dispose();
      reject(new Error("timed out waiting for state change"));
    }, timeoutMs);
    const dispose = state.onDidChange((snapshot) => {
      if (predicate(snapshot)) {
        clearTimeout(timer);
        dispose();
        resolve();
      }
    });
  });
}

async function main(): Promise<void> {
  const state = new GraphState();
  state.setNodeResolver(
    createTopologyResolver([
      node("mlinz-review"),
      node("mlinz-review-code"),
      node("mlinz-review-tests"),
    ]),
  );

  const server = new EventServer((event: AgentFlowEvent) =>
    state.applyEvent(event),
  );
  const info = await server.start(0);
  const port = info.port;
  console.log(`event server on 127.0.0.1:${port}`);

  let failures = 0;
  const expect = (label: string, fn: () => void): void => {
    try {
      fn();
      console.log(`  PASS  ${label}`);
    } catch (err) {
      failures++;
      console.error(`  FAIL  ${label}: ${(err as Error).message}`);
    }
  };

  // --- security -----------------------------------------------------------
  const health = await request({
    host: "127.0.0.1",
    port,
    path: "/health",
    method: "GET",
  });
  expect("GET /health → 200", () => assert.equal(health.status, 200));

  const noToken = await post(port, "/event", { kind: "run.stop", runId: "x" });
  expect("POST /event without token → 401", () =>
    assert.equal(noToken.status, 401),
  );

  const badToken = await post(
    port,
    "/event",
    { kind: "run.stop", runId: "x", status: "done", ts: Date.now() },
    "not-the-token",
  );
  expect("POST /event with wrong token → 401", () =>
    assert.equal(badToken.status, 401),
  );

  const badRoute = await post(port, "/nope", {}, info.token);
  expect("POST /nope → 404", () => assert.equal(badRoute.status, 404));

  const malformed = await post(port, "/event", { kind: "bogus" }, info.token);
  expect("POST /event invalid payload → 400", () =>
    assert.equal(malformed.status, 400),
  );

  // --- run lifecycle ------------------------------------------------------
  const ok = await post(
    port,
    "/event",
    {
      kind: "run.start",
      runId: "r1",
      harness: "copilot",
      rootAgent: "mlinz-review",
      ts: Date.now(),
    },
    info.token,
  );
  expect("POST /event valid → 202", () => assert.equal(ok.status, 202));
  expect("run.start lights up root (running ×1)", () => {
    const s = state.snapshot()["mlinz-review"];
    assert.equal(s?.status, "running");
    assert.equal(s?.instanceCount, 1);
  });

  await post(
    port,
    "/event",
    {
      kind: "agent.start",
      runId: "r1",
      agentId: "mlinz-review-code",
      instanceId: "i1",
      parentId: "mlinz-review",
      ts: Date.now(),
    },
    info.token,
  );
  await post(
    port,
    "/event",
    {
      kind: "agent.start",
      runId: "r1",
      agentId: "mlinz-review-code",
      instanceId: "i2",
      parentId: "mlinz-review",
      ts: Date.now(),
    },
    info.token,
  );
  expect("two parallel instances → running ×2", () => {
    const s = state.snapshot()["mlinz-review-code"];
    assert.equal(s?.status, "running");
    assert.equal(s?.instanceCount, 2);
    assert.deepEqual(s?.runIds, ["r1"]);
  });

  await post(
    port,
    "/event",
    {
      kind: "tool.use",
      runId: "r1",
      agentId: "mlinz-review-code",
      instanceId: "i1",
      tool: "grep_search",
      phase: "pre",
      ts: Date.now(),
    },
    info.token,
  );
  expect("tool.use(pre) sets currentTool", () =>
    assert.equal(
      state.snapshot()["mlinz-review-code"]?.currentTool,
      "grep_search",
    ),
  );

  await post(
    port,
    "/event",
    {
      kind: "tool.use",
      runId: "r1",
      agentId: "mlinz-review-code",
      instanceId: "i1",
      tool: "grep_search",
      phase: "post",
      ts: Date.now(),
    },
    info.token,
  );
  expect("tool.use(post) clears currentTool", () =>
    assert.equal(state.snapshot()["mlinz-review-code"]?.currentTool, undefined),
  );

  await post(
    port,
    "/event",
    {
      kind: "agent.stop",
      runId: "r1",
      agentId: "mlinz-review-code",
      instanceId: "i1",
      status: "done",
      ts: Date.now(),
    },
    info.token,
  );
  expect("one instance stops → running ×1", () => {
    const s = state.snapshot()["mlinz-review-code"];
    assert.equal(s?.status, "running");
    assert.equal(s?.instanceCount, 1);
  });

  await post(
    port,
    "/event",
    {
      kind: "agent.stop",
      runId: "r1",
      agentId: "mlinz-review-code",
      instanceId: "i2",
      status: "done",
      ts: Date.now(),
    },
    info.token,
  );
  expect("last instance stops → done ×0", () => {
    const s = state.snapshot()["mlinz-review-code"];
    assert.equal(s?.status, "done");
    assert.equal(s?.instanceCount, 0);
  });

  await post(
    port,
    "/event",
    { kind: "run.stop", runId: "r1", status: "done", ts: Date.now() },
    info.token,
  );
  expect("run.stop settles root → done ×0", () => {
    const s = state.snapshot()["mlinz-review"];
    assert.equal(s?.status, "done");
    assert.equal(s?.instanceCount, 0);
  });

  // --- WebSocket ingestion + auth ----------------------------------------
  const wsNoToken = new WebSocket(`ws://127.0.0.1:${port}/`);
  const wsRejected = await new Promise<boolean>((resolve) => {
    wsNoToken.on("open", () => {
      wsNoToken.close();
      resolve(false);
    });
    wsNoToken.on("error", () => resolve(true));
  });
  expect("WS upgrade without token rejected", () => assert.ok(wsRejected));

  const ws = new WebSocket(`ws://127.0.0.1:${port}/?token=${info.token}`);
  await once(ws, "open");
  ws.send(
    JSON.stringify({
      kind: "agent.start",
      runId: "r2",
      agentId: "mlinz-review-tests",
      instanceId: "w1",
      ts: Date.now(),
    }),
  );
  await waitForChange(
    state,
    (s) => s["mlinz-review-tests"]?.status === "running",
  );
  expect("WS frame ingested → tests running", () =>
    assert.equal(state.snapshot()["mlinz-review-tests"]?.status, "running"),
  );
  ws.close();

  await server.dispose();

  if (failures > 0) {
    console.error(`\n${failures} check(s) failed.`);
    process.exit(1);
  }
  console.log("\nP2 event-core verification PASSED.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
