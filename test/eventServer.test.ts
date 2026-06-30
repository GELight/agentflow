import { test } from "node:test";
import assert from "node:assert/strict";
import * as http from "node:http";
import { once } from "node:events";
import { WebSocket } from "ws";
import { EventServer } from "../src/core/eventServer";
import { GraphState, createTopologyResolver } from "../src/core/graphState";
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
    if (body != null) req.write(body);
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
  if (token) headers["x-agentflow-token"] = token;
  return request(
    { host: "127.0.0.1", port, path, method: "POST", headers },
    JSON.stringify(body),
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
    filePath: `<virtual>/${id}.md`,
    source: "<virtual>",
  };
}

async function withServer(
  fn: (ctx: {
    port: number;
    token: string;
    state: GraphState;
  }) => Promise<void>,
): Promise<void> {
  const state = new GraphState();
  state.setNodeResolver(createTopologyResolver([node("root"), node("child")]));
  const server = new EventServer((e: AgentFlowEvent) => state.applyEvent(e));
  const info = await server.start(0);
  try {
    await fn({ port: info.port, token: info.token, state });
  } finally {
    await server.dispose();
  }
}

test("health endpoint needs no token", async () => {
  await withServer(async ({ port }) => {
    const res = await request({
      host: "127.0.0.1",
      port,
      path: "/health",
      method: "GET",
    });
    assert.equal(res.status, 200);
  });
});

test("missing / wrong token is rejected with 401", async () => {
  await withServer(async ({ port }) => {
    const none = await post(port, "/event", {
      kind: "run.stop",
      runId: "x",
      status: "done",
      ts: 1,
    });
    assert.equal(none.status, 401);
    const bad = await post(
      port,
      "/event",
      { kind: "run.stop", runId: "x", status: "done", ts: 1 },
      "nope",
    );
    assert.equal(bad.status, 401);
  });
});

test("unknown route → 404, malformed payload → 400", async () => {
  await withServer(async ({ port, token }) => {
    assert.equal((await post(port, "/nope", {}, token)).status, 404);
    assert.equal(
      (await post(port, "/event", { kind: "bogus" }, token)).status,
      400,
    );
  });
});

test("valid event is accepted (202) and applied to the graph", async () => {
  await withServer(async ({ port, token, state }) => {
    const res = await post(
      port,
      "/event",
      {
        kind: "run.start",
        runId: "r",
        harness: "copilot",
        rootAgent: "root",
        ts: Date.now(),
      },
      token,
    );
    assert.equal(res.status, 202);
    assert.equal(state.snapshot().root.status, "running");
  });
});

test("a full lifecycle drives idle → running → done", async () => {
  await withServer(async ({ port, token, state }) => {
    await post(
      port,
      "/event",
      {
        kind: "agent.start",
        runId: "r",
        agentId: "child",
        instanceId: "i1",
        ts: 1,
      },
      token,
    );
    assert.equal(state.snapshot().child.status, "running");
    await post(
      port,
      "/event",
      { kind: "run.stop", runId: "r", status: "done", ts: 2 },
      token,
    );
    assert.equal(state.snapshot().child.status, "done");
  });
});

test("WebSocket without token is rejected; with token ingests events", async () => {
  await withServer(async ({ port, token, state }) => {
    const noToken = new WebSocket(`ws://127.0.0.1:${port}/`);
    const rejected = await new Promise<boolean>((resolve) => {
      noToken.on("open", () => {
        noToken.close();
        resolve(false);
      });
      noToken.on("error", () => resolve(true));
    });
    assert.ok(rejected);

    const ws = new WebSocket(`ws://127.0.0.1:${port}/?token=${token}`);
    await once(ws, "open");
    ws.send(
      JSON.stringify({
        kind: "agent.start",
        runId: "r2",
        agentId: "child",
        instanceId: "w1",
        ts: 1,
      }),
    );
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout")), 1000);
      const stop = state.onDidChange((snap) => {
        if (snap.child?.status === "running") {
          clearTimeout(timer);
          stop();
          resolve();
        }
      });
    });
    assert.equal(state.snapshot().child.status, "running");
    ws.close();
  });
});
