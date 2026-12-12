import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { platform, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AgentSession, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "./app.js";

interface TestSocket {
  addEventListener(type: string, listener: (event: { data?: unknown }) => void, options?: { once?: boolean }): void;
  close(): void;
}

interface TestSocketConstructor {
  new(url: string): TestSocket;
}

let app: FastifyInstance | undefined;
let jarvisHome: string;
let sessionDir: string;
let previousJarvisHome: string | undefined;
let previousAgentDir: string | undefined;
let previousSessionDir: string | undefined;
let previousDesktop: string | undefined;

beforeEach(async () => {
  previousJarvisHome = process.env["JARVIS_HOME"];
  previousAgentDir = process.env["PI_CODING_AGENT_DIR"];
  previousSessionDir = process.env["PI_CODING_AGENT_SESSION_DIR"];
  previousDesktop = process.env["JARVIS_DESKTOP"];
  delete process.env["JARVIS_DESKTOP"];
  // Windows 的 TEMP 在部分 runner 上是 8.3 短名（C:\Users\RUNNER~1\...），
  // 服务端按真实路径回话，两种写法不能按字符串比。先把临时根换成真实路径。
  jarvisHome = await realpath(await mkdtemp(join(tmpdir(), "jarvis-app-test-")));
  sessionDir = join(jarvisHome, "sessions");
  process.env["JARVIS_HOME"] = jarvisHome;
  process.env["PI_CODING_AGENT_DIR"] = join(jarvisHome, "agent");
  process.env["PI_CODING_AGENT_SESSION_DIR"] = sessionDir;
  app = await buildApp();
  await app.ready();
});

afterEach(async () => {
  await app?.close();
  if (previousJarvisHome === undefined) delete process.env["JARVIS_HOME"];
  else process.env["JARVIS_HOME"] = previousJarvisHome;
  if (previousAgentDir === undefined) delete process.env["PI_CODING_AGENT_DIR"];
  else process.env["PI_CODING_AGENT_DIR"] = previousAgentDir;
  if (previousSessionDir === undefined) delete process.env["PI_CODING_AGENT_SESSION_DIR"];
  else process.env["PI_CODING_AGENT_SESSION_DIR"] = previousSessionDir;
  if (previousDesktop === undefined) delete process.env["JARVIS_DESKTOP"];
  else process.env["JARVIS_DESKTOP"] = previousDesktop;
  vi.restoreAllMocks();
  await rm(jarvisHome, { force: true, recursive: true });
  app = undefined;
});

function activeApp(): FastifyInstance {
  if (app === undefined) throw new Error("Test app was not initialized");
  return app;
}

function createSocket(url: string): TestSocket {
  const constructor = (globalThis as unknown as { WebSocket?: TestSocketConstructor }).WebSocket;
  if (constructor === undefined) throw new Error("Node WebSocket is unavailable");
  return new constructor(url);
}

function waitForOpen(socket: TestSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("WebSocket did not open")), 5_000);
    socket.addEventListener("open", () => {
      clearTimeout(timeout);
      resolve();
    }, { once: true });
    socket.addEventListener("error", () => {
      clearTimeout(timeout);
      reject(new Error("WebSocket failed to connect"));
    }, { once: true });
  });
}

function nextJsonMessage(socket: TestSocket): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("WebSocket did not receive an event")), 5_000);
    socket.addEventListener("message", (event) => {
      clearTimeout(timeout);
      try {
        resolve(JSON.parse(String(event.data)));
      } catch (error) {
        reject(error);
      }
    }, { once: true });
  });
}

/** 会话 Cookie：从 login/password 响应的 set-cookie 头中取出 `name=value` 部分。 */
function sessionCookie(response: { headers: Record<string, unknown> }): string {
  const header = response.headers["set-cookie"];
  const raw = Array.isArray(header) ? header[0] : header;
  if (typeof raw !== "string") throw new Error("Expected a session cookie in the response");
  return raw.split(";")[0] ?? "";
}

interface InjectSocket { on(event: string, listener: (...args: unknown[]) => void): unknown; close(): void }

/** 等待注入的 WebSocket 关闭，返回关闭码（未认证时为 4401）。 */
function nextInjectSocketClose(socket: InjectSocket): Promise<number> {
  return new Promise((resolve) => { socket.on("close", (...args: unknown[]) => { resolve(Number(args[0])); }); });
}

function nextInjectSocketMessage(socket: InjectSocket): Promise<unknown> {
  return new Promise((resolve) => { socket.on("message", (...args: unknown[]) => { resolve(JSON.parse(String(args[0]))); }); });
}

async function writeToolImageSession(workspacePath: string, imageData: string, toolId = "call_read_image"): Promise<{ id: string; toolId: string }> {
  const id = randomUUID();
  const timestamp = new Date("2026-08-09T00:00:00.000Z");
  const userId = randomUUID();
  const assistantId = randomUUID();
  const toolResultId = randomUUID();
  const header = { type: "session", version: 3, id, timestamp: timestamp.toISOString(), cwd: workspacePath };
  const entries = [
    header,
    {
      type: "message",
      id: userId,
      parentId: null,
      timestamp: new Date(timestamp.getTime() + 1_000).toISOString(),
      message: { role: "user", content: "Read the screenshot", timestamp: timestamp.getTime() + 1_000 },
    },
    {
      type: "message",
      id: assistantId,
      parentId: userId,
      timestamp: new Date(timestamp.getTime() + 2_000).toISOString(),
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: toolId, name: "read", arguments: { path: "shot.png" } }],
        timestamp: timestamp.getTime() + 2_000,
      },
    },
    {
      type: "message",
      id: toolResultId,
      parentId: assistantId,
      timestamp: new Date(timestamp.getTime() + 3_000).toISOString(),
      message: {
        role: "toolResult",
        toolCallId: toolId,
        toolName: "read",
        content: [
          { type: "text", text: "Read image file [image/png]" },
          { type: "image", data: imageData, mimeType: "image/png" },
        ],
        timestamp: timestamp.getTime() + 3_000,
      },
    },
  ];
  await mkdir(sessionDir, { recursive: true });
  await writeFile(join(sessionDir, `${timestamp.toISOString().replace(/[:.]/g, "-")}_${id}.jsonl`), `${entries.map((value) => JSON.stringify(value)).join("\n")}\n`);
  return { id, toolId };
}

async function writeConversationSession(workspacePath: string, model: { provider: string; id: string } = { provider: "openai", id: "test-model" }): Promise<{ id: string; user1: string; assistant1: string; user2: string; assistant2: string }> {
  const id = randomUUID();
  const timestamp = new Date("2026-08-09T00:00:00.000Z");
  const entry = (entryId: string, parentId: string | null, role: "user" | "assistant", text: string, offset: number) => {
    const entryTimestamp = new Date(timestamp.getTime() + offset).toISOString();
    const messageTimestamp = timestamp.getTime() + offset;
    return {
      type: "message",
      id: entryId,
      parentId,
      timestamp: entryTimestamp,
      message: role === "user"
        ? { role, content: text, timestamp: messageTimestamp }
        : {
          role,
          content: [{ type: "text", text }],
          api: "openai-completions",
          provider: model.provider,
          model: model.id,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "stop",
          timestamp: messageTimestamp,
        },
    };
  };
  const user1 = randomUUID();
  const assistant1 = randomUUID();
  const user2 = randomUUID();
  const assistant2 = randomUUID();
  const header = { type: "session", version: 3, id, timestamp: timestamp.toISOString(), cwd: workspacePath };
  const entries = [
    header,
    entry(user1, null, "user", "First question", 1_000),
    entry(assistant1, user1, "assistant", "First answer", 2_000),
    entry(user2, assistant1, "user", "Second question", 3_000),
    entry(assistant2, user2, "assistant", "Second answer", 4_000),
  ];
  await mkdir(sessionDir, { recursive: true });
  await writeFile(join(sessionDir, `${timestamp.toISOString().replace(/[:.]/g, "-")}_${id}.jsonl`), `${entries.map((value) => JSON.stringify(value)).join("\n")}\n`);
  return {
    id,
    user1: `message:user:${String(timestamp.getTime() + 1_000)}`,
    assistant1: `message:assistant:${String(timestamp.getTime() + 2_000)}`,
    user2: `message:user:${String(timestamp.getTime() + 3_000)}`,
    assistant2: `message:assistant:${String(timestamp.getTime() + 4_000)}`,
  };
}

describe("Jarvis HTTP and WebSocket API", () => {
  it("loads settings and persists an assistant name update", async () => {
    await app?.close();
    await writeFile(join(jarvisHome, "settings.json"), JSON.stringify({ version: 1, assistantName: "Legacy Jarvis", uiMode: "beautiful" }));
    app = await buildApp();
    const server = activeApp();

    const initial = await server.inject({ method: "GET", url: "/api/settings" });
    expect(initial.statusCode).toBe(200);
    expect(initial.json()).toEqual({ settings: { assistantName: "Legacy Jarvis" } });

    const updated = await server.inject({ method: "PATCH", url: "/api/settings", payload: { assistantName: "Renamed Jarvis" } });
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toEqual({ settings: { assistantName: "Renamed Jarvis" } });
    const persisted = JSON.parse(await readFile(join(jarvisHome, "settings.json"), "utf8")) as { assistantName: string };
    expect(persisted.assistantName).toBe("Renamed Jarvis");
  });

  it("lists the platform's directory root picker", async () => {
    const roots = await activeApp().inject({ method: "GET", url: "/api/directories?roots=true" });
    expect(roots.statusCode).toBe(200);
    if (platform() === "win32") {
      expect(roots.json()).toMatchObject({ directory: { name: "Drives", path: "", isRootPicker: true } });
      expect((roots.json() as { directory: { entries: Array<{ path: string }> } }).directory.entries).toContainEqual(expect.objectContaining({ path: "C:\\" }));
    } else {
      expect(roots.json()).toMatchObject({ directory: { name: "/", path: "/", isRootPicker: false } });
    }
  });

  it("lists directories with absolute paths and does not hide or confine them to the workspace", async () => {
    const server = activeApp();
    const workspacePath = join(jarvisHome, "directory-workspace");
    await mkdir(join(workspacePath, "src"), { recursive: true });
    await mkdir(join(workspacePath, ".git"));
    await mkdir(join(workspacePath, "node_modules", "hidden"), { recursive: true });
    await writeFile(join(workspacePath, "README.md"), "# Test");
    await writeFile(join(workspacePath, "config.json"), "{\"enabled\":true}");
    await writeFile(join(jarvisHome, "sibling.txt"), "outside");
    const created = await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } });
    const workspace = created.json() as { workspace: { id: string } };
    const posix = (value: string) => value.replaceAll("\\", "/");

    const listing = await server.inject({ method: "GET", url: `/api/workspaces/${workspace.workspace.id}/directory` });
    expect(listing.statusCode).toBe(200);
    const directory = (listing.json() as { directory: { path: string; parent?: string; entries: Array<{ name: string; kind: string }> } }).directory;
    expect(posix(directory.path)).toBe(posix(workspacePath));
    expect(directory.parent === undefined ? undefined : posix(directory.parent)).toBe(posix(dirname(workspacePath)));
    expect(directory.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: ".git", kind: "directory" }),
      expect.objectContaining({ name: "node_modules", kind: "directory" }),
      expect.objectContaining({ name: "README.md", kind: "file" }),
      expect.objectContaining({ name: "src", kind: "directory" }),
    ]));

    const parent = await server.inject({ method: "GET", url: `/api/workspaces/${workspace.workspace.id}/directory?path=${encodeURIComponent("..")}` });
    expect(parent.statusCode).toBe(200);
    expect((parent.json() as { directory: { entries: Array<{ name: string }> } }).directory.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "directory-workspace" }),
      expect.objectContaining({ name: "sibling.txt" }),
    ]));

    const file = await server.inject({ method: "GET", url: `/api/workspaces/${workspace.workspace.id}/file?path=${encodeURIComponent(join(jarvisHome, "sibling.txt"))}` });
    expect(file.statusCode).toBe(200);
    expect(file.json()).toMatchObject({ file: { name: "sibling.txt", content: "outside" } });

    const jsonFile = await server.inject({ method: "GET", url: `/api/workspaces/${workspace.workspace.id}/file?path=${encodeURIComponent("config.json")}` });
    expect(jsonFile.statusCode).toBe(200);
    expect(jsonFile.json()).toMatchObject({ file: { name: "config.json", content: "{\"enabled\":true}" } });
  });

  it("searches workspace files for composer references without exposing ignored directories", async () => {
    const server = activeApp();
    const workspacePath = join(jarvisHome, "file-search-workspace");
    await mkdir(join(workspacePath, "src", "server"), { recursive: true });
    await mkdir(join(workspacePath, "node_modules", "hidden"), { recursive: true });
    await mkdir(join(workspacePath, ".git", "objects"), { recursive: true });
    await writeFile(join(workspacePath, "src", "server", "session-service.ts"), "export {};");
    await writeFile(join(workspacePath, "README.md"), "# Test");
    await writeFile(join(workspacePath, "node_modules", "hidden", "package.js"), "module.exports = {};");
    await writeFile(join(workspacePath, ".git", "objects", "ignored"), "ignored");

    const created = await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } });
    const workspace = created.json() as { workspace: { id: string } };
    const searched = await server.inject({ method: "GET", url: `/api/workspaces/${workspace.workspace.id}/files?query=session` });

    expect(searched.statusCode).toBe(200);
    expect(searched.json()).toEqual({ files: [{ path: "src/server/session-service.ts" }] });

    const allFiles = await server.inject({ method: "GET", url: `/api/workspaces/${workspace.workspace.id}/files` });
    expect(allFiles.statusCode).toBe(200);
    expect(allFiles.json()).toMatchObject({ files: expect.arrayContaining([{ path: "README.md" }, { path: "src/server/session-service.ts" }]) });
    expect(JSON.stringify(allFiles.json())).not.toContain("node_modules");
    expect(JSON.stringify(allFiles.json())).not.toContain(".git");
  });

  it("reloads a session that another process appended to while it was idle", async () => {
    const server = activeApp();
    const workspacePath = join(jarvisHome, "external-append-workspace");
    await mkdir(workspacePath);
    const workspace = (await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } })).json<{ workspace: { id: string } }>().workspace;
    const sessionId = randomUUID();
    const timestamp = new Date().toISOString();
    const sessionFile = join(sessionDir, `${timestamp.replace(/[:.]/g, "-")}_${sessionId}.jsonl`);
    await mkdir(sessionDir, { recursive: true });
    await writeFile(sessionFile, [
      JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp, cwd: workspacePath }),
      JSON.stringify({ type: "message", id: "11111111", parentId: null, timestamp, message: { role: "user", content: "first question", timestamp: Date.parse(timestamp) } }),
    ].join("\n") + "\n");
    const url = `/api/workspaces/${workspace.id}/sessions/${sessionId}/timeline`;
    const before = await server.inject({ method: "GET", url });
    expect(JSON.stringify(before.json())).toContain("first question");
    expect(JSON.stringify(before.json())).not.toContain("added from the CLI");

    const { appendFile } = await import("node:fs/promises");
    await appendFile(sessionFile, `${JSON.stringify({ type: "message", id: "22222222", parentId: "11111111", timestamp, message: { role: "user", content: "added from the CLI", timestamp: Date.parse(timestamp) } })}\n`);
    const after = await server.inject({ method: "GET", url });
    expect(JSON.stringify(after.json())).toContain("added from the CLI");
  });

  it("lists session JSONL files for composer session references", async () => {
    const server = activeApp();
    const workspacePath = join(jarvisHome, "session-file-search-workspace");
    await mkdir(workspacePath);
    const created = await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } });
    const workspace = created.json() as { workspace: { id: string } };
    const sessionId = randomUUID();
    const timestamp = new Date().toISOString();
    const sessionFile = join(sessionDir, `${timestamp.replace(/[:.]/g, "-")}_${sessionId}.jsonl`);
    await mkdir(sessionDir, { recursive: true });
    await writeFile(sessionFile, [
      JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp, cwd: workspacePath }),
      JSON.stringify({ type: "session_info", id: "aabbccdd", parentId: null, timestamp, name: "Auth refactor" }),
      JSON.stringify({ type: "message", id: "11223344", parentId: "aabbccdd", timestamp, message: { role: "user", content: "Review authentication", timestamp: Date.parse(timestamp) } }),
    ].join("\n") + "\n");

    const searched = await server.inject({ method: "GET", url: `/api/workspaces/${workspace.workspace.id}/session-files` });

    expect(searched.statusCode).toBe(200);
    expect(searched.json()).toEqual({ sessions: [{ id: sessionId, name: "Auth refactor", preview: "Review authentication", path: sessionFile }] });
  });

  it("hides pi-subagent sessions from lists, references, and cleanup", async () => {
    const server = activeApp();
    const workspacePath = join(jarvisHome, "hidden-subagent-sessions-workspace");
    await mkdir(workspacePath);
    const workspace = (await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } })).json<{ workspace: { id: string } }>().workspace;
    const visibleId = randomUUID();
    const hiddenId = "subagent.0123456789abcdef";
    const timestamp = new Date("2026-08-09T00:00:00.000Z").toISOString();
    const writeSession = async (id: string, name: string, text: string, parentSession?: string): Promise<string> => {
      const path = join(sessionDir, `${timestamp.replace(/[:.]/g, "-")}_${id}.jsonl`);
      await mkdir(sessionDir, { recursive: true });
      await writeFile(path, [
        JSON.stringify({ type: "session", version: 3, id, timestamp, cwd: workspacePath, ...(parentSession === undefined ? {} : { parentSession }) }),
        JSON.stringify({ type: "session_info", id: randomUUID(), parentId: null, timestamp, name }),
        JSON.stringify({ type: "message", id: randomUUID(), parentId: null, timestamp, message: { role: "user", content: text, timestamp: Date.parse(timestamp) } }),
      ].join("\n") + "\n");
      return path;
    };
    const visiblePath = await writeSession(visibleId, "Visible session", "Visible text", join(sessionDir, "ordinary-parent.jsonl"));
    const hiddenPath = await writeSession(hiddenId, "Private subagent", "Private subagent text");

    const listed = await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions` });
    expect(listed.statusCode).toBe(200);
    expect((listed.json() as { sessions: Array<{ id: string }> }).sessions.map((session) => session.id)).toEqual([visibleId]);

    const searched = await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions?query=${encodeURIComponent("Private subagent")}` });
    expect(searched.statusCode).toBe(200);
    expect(searched.json()).toEqual({ sessions: [] });

    const references = await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/session-files` });
    expect(references.statusCode).toBe(200);
    expect((references.json() as { sessions: Array<{ id: string }> }).sessions.map((session) => session.id)).toEqual([visibleId]);

    const cleaned = await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions/cleanup`, payload: {} });
    expect(cleaned.statusCode).toBe(200);
    expect(cleaned.json()).toEqual({ removed: [visibleId], skipped: [] });
    expect(existsSync(visiblePath)).toBe(false);
    expect(existsSync(hiddenPath)).toBe(true);
  });

  it("lists a composer command that Jarvis can execute", async () => {
    const server = activeApp();
    const workspacePath = join(jarvisHome, "commands-workspace");
    await mkdir(workspacePath);
    const createdWorkspace = await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } });
    const workspace = createdWorkspace.json() as { workspace: { id: string } };
    const createdSession = await server.inject({ method: "POST", url: `/api/workspaces/${workspace.workspace.id}/sessions`, payload: {} });
    const session = createdSession.json() as { session: { id: string } };

    const response = await server.inject({ method: "GET", url: `/api/workspaces/${workspace.workspace.id}/sessions/${session.session.id}/commands` });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ commands: expect.arrayContaining([expect.objectContaining({ name: "compact" })]) });
  });

  it("marks out-of-scope models and still allows selecting them", async () => {
    const agentDir = join(jarvisHome, "agent");
    await mkdir(agentDir, { recursive: true });
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ enabledModels: ["test-a/*"] }));
    await writeFile(join(agentDir, "models.json"), JSON.stringify({
      providers: {
        "test-a": { baseUrl: "http://localhost:1/v1", api: "openai-completions", apiKey: "test-key", models: [{ id: "alpha" }] },
        "test-b": { baseUrl: "http://localhost:1/v1", api: "openai-completions", apiKey: "test-key", models: [{ id: "beta" }] },
      },
    }));

    const server = activeApp();
    const workspacePath = join(jarvisHome, "model-scope-workspace");
    await mkdir(workspacePath);
    const workspace = (await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } })).json<{ workspace: { id: string } }>().workspace;
    const session = (await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions`, payload: {} })).json<{ session: { id: string } }>().session;
    const baseUrl = `/api/workspaces/${workspace.id}/sessions/${session.id}`;

    const runtime = await server.inject({ method: "GET", url: `${baseUrl}/runtime` });
    expect(runtime.statusCode).toBe(200);
    const available = runtime.json<{ model: { available: Array<{ provider: string; id: string; inScope: boolean }> } }>().model.available;
    expect(available).toEqual(expect.arrayContaining([
      { provider: "test-a", id: "alpha", name: "alpha", reasoning: false, vision: false, inScope: true },
      { provider: "test-b", id: "beta", name: "beta", reasoning: false, vision: false, inScope: false },
    ]));

    // Selecting a model outside the enabled scope is the escape hatch: Pi's
    // setModel only checks auth, scope only limits cycling/defaults.
    const switched = await server.inject({ method: "PUT", url: `${baseUrl}/model`, payload: { provider: "test-b", modelId: "beta" } });
    expect(switched.statusCode).toBe(200);
    expect(switched.json()).toMatchObject({ model: { provider: "test-b", id: "beta", inScope: false } });

    const after = await server.inject({ method: "GET", url: `${baseUrl}/runtime` });
    expect(after.json()).toMatchObject({ model: { current: { provider: "test-b", id: "beta", inScope: false } } });
  });

  it("reads and updates model groups through the enabled plugin settings API", async () => {
    const server = activeApp();
    const initial = await server.inject({ method: "GET", url: "/api/plugins/model-groups" });
    expect(initial.statusCode).toBe(200);
    const initialBody = initial.json<{ modelGroups: { enabled: boolean; exists: boolean; revision: string; config: { groups: Record<string, unknown> } } }>().modelGroups;
    expect(initialBody.enabled).toBe(true);
    expect(initialBody.exists).toBe(false);
    expect(initialBody.config.groups).toEqual({});

    const config = {
      version: 1,
      groups: {
        balanced: {
          name: "Balanced",
          contextWindow: 128000,
          maxTokens: 8192,
          reasoning: true,
          input: ["text"],
          routes: [{ provider: "openai", model: "gpt-4.1" }],
        },
      },
    };
    const saved = await server.inject({ method: "PUT", url: "/api/plugins/model-groups", payload: { config, revision: initialBody.revision } });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({ modelGroups: { enabled: true, exists: true, config } });
    const stale = await server.inject({ method: "PUT", url: "/api/plugins/model-groups", payload: { config, revision: initialBody.revision } });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ error: { code: "MODEL_GROUPS_CONFLICT" } });
  });

  it("reads and updates the enabled models scope via the settings API", async () => {
    const agentDir = join(jarvisHome, "agent");
    await mkdir(agentDir, { recursive: true });
    await writeFile(join(agentDir, "models.json"), JSON.stringify({
      providers: {
        "test-a": { baseUrl: "http://localhost:1/v1", api: "openai-completions", apiKey: "test-key", models: [{ id: "alpha" }, { id: "gamma" }] },
        "test-b": { baseUrl: "http://localhost:1/v1", api: "openai-completions", apiKey: "test-key", models: [{ id: "beta" }] },
      },
    }));

    const server = activeApp();

    // 未设置 pattern → 不限制（全部启用）
    const initial = await server.inject({ method: "GET", url: "/api/settings/enabled-models" });
    expect(initial.statusCode).toBe(200);
    expect(initial.json()).toEqual({ enabledModels: { patterns: [], resolved: [] } });

    // 保存部分选择 → 写入精确 patterns，resolved 返回解析结果
    const partial = await server.inject({ method: "PUT", url: "/api/settings/enabled-models", payload: { models: [{ provider: "test-a", id: "alpha" }, { provider: "test-b", id: "beta" }] } });
    expect(partial.statusCode).toBe(200);
    const body = partial.json<{ enabledModels: { patterns: string[]; resolved: Array<{ provider: string; id: string }> } }>().enabledModels;
    expect(body.patterns).toEqual(["test-a/alpha", "test-b/**"]);
    expect(body.resolved).toEqual(expect.arrayContaining([
      { provider: "test-a", id: "alpha" },
      { provider: "test-b", id: "beta" },
    ]));

    const persisted = JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8")) as { enabledModels?: string[] };
    expect(persisted.enabledModels).toEqual(["test-a/alpha", "test-b/**"]);

    // 会话模型选择器按新范围过滤
    const workspacePath = join(jarvisHome, "enabled-models-workspace");
    await mkdir(workspacePath);
    const workspace = (await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } })).json<{ workspace: { id: string } }>().workspace;
    const session = (await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions`, payload: {} })).json<{ session: { id: string } }>().session;
    const runtime = await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions/${session.id}/runtime` });
    const available = runtime.json<{ model: { available: Array<{ provider: string; id: string; inScope: boolean }> } }>().model.available;
    expect(available.find((model) => model.provider === "test-a" && model.id === "gamma")).toMatchObject({ inScope: false });
    expect(available.find((model) => model.provider === "test-a" && model.id === "alpha")).toMatchObject({ inScope: true });

    // 全选 → 折叠为 provider/** patterns
    const all = await server.inject({ method: "PUT", url: "/api/settings/enabled-models", payload: { models: [{ provider: "test-a", id: "alpha" }, { provider: "test-a", id: "gamma" }, { provider: "test-b", id: "beta" }] } });
    expect(all.statusCode).toBe(200);
    expect(all.json<{ enabledModels: { patterns: string[] } }>().enabledModels.patterns).toEqual(["test-a/**", "test-b/**"]);

    // 清空选择 → 不限制
    const cleared = await server.inject({ method: "PUT", url: "/api/settings/enabled-models", payload: { models: [] } });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json()).toEqual({ enabledModels: { patterns: [], resolved: [] } });

    // 未知模型 → 400
    const unknown = await server.inject({ method: "PUT", url: "/api/settings/enabled-models", payload: { models: [{ provider: "test-a", id: "nope" }] } });
    expect(unknown.statusCode).toBe(400);
    expect(unknown.json()).toMatchObject({ error: { code: "MODEL_NOT_FOUND" } });
  });

  it("reads and updates conversation defaults without clearing an untouched follow-up mode", async () => {
    const agentDir = join(jarvisHome, "agent");
    await mkdir(agentDir, { recursive: true });
    await writeFile(join(agentDir, "models.json"), JSON.stringify({
      providers: {
        "test-a": { baseUrl: "http://localhost:1/v1", api: "openai-completions", apiKey: "test-key", models: [{ id: "alpha", name: "Alpha", reasoning: true }, { id: "gamma" }] },
        "test-b": { baseUrl: "http://localhost:1/v1", api: "openai-completions", apiKey: "test-key", models: [{ id: "beta", reasoning: true }] },
      },
    }));
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "test-a", steeringMode: "all", followUpMode: "one-at-a-time" }));
    const server = activeApp();

    const initial = await server.inject({ method: "GET", url: "/api/settings/conversation" });
    expect(initial.statusCode).toBe(200);
    expect(initial.json()).toMatchObject({
      conversation: {
        defaultThinkingLevel: "medium",
        modelThinkingLevels: [],
        queueMode: "all",
        compactionEnabled: true,
        retryEnabled: true,
      },
    });
    expect(initial.json<{ conversation: { defaultModel?: unknown; models: Array<{ provider: string; id: string; reasoning: boolean }> } }>().conversation.defaultModel).toBeUndefined();
    const models = initial.json<{ conversation: { models: Array<{ provider: string; id: string; name?: string; reasoning: boolean }> } }>().conversation.models;
    expect(models).toEqual(expect.arrayContaining([
      expect.objectContaining({ provider: "test-a", id: "alpha", name: "Alpha", reasoning: true }),
      expect.objectContaining({ provider: "test-a", id: "gamma", reasoning: false }),
      expect.objectContaining({ provider: "test-b", id: "beta", reasoning: true }),
    ]));

    const empty = await server.inject({ method: "PATCH", url: "/api/settings/conversation", payload: {} });
    expect(empty.statusCode).toBe(200);
    const untouched = JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8")) as { followUpMode?: string; defaultProvider?: string };
    expect(untouched.followUpMode).toBe("one-at-a-time");
    expect(untouched.defaultProvider).toBe("test-a");

    const unknown = await server.inject({ method: "PATCH", url: "/api/settings/conversation", payload: { defaultModel: { provider: "test-a", id: "missing" } } });
    expect(unknown.statusCode).toBe(400);
    expect(unknown.json()).toMatchObject({ error: { code: "MODEL_NOT_FOUND" } });
    const invalid = await server.inject({ method: "PATCH", url: "/api/settings/conversation", payload: { defaultThinkingLevel: "turbo" } });
    expect(invalid.statusCode).toBe(400);

    const workspacePath = join(jarvisHome, "conversation-workspace");
    await mkdir(workspacePath);
    const workspace = (await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } })).json<{ workspace: { id: string } }>().workspace;
    const created = await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions`, payload: {} });
    expect(created.statusCode).toBe(200);
    const steer = vi.spyOn(AgentSession.prototype, "setSteeringMode");
    const follow = vi.spyOn(AgentSession.prototype, "setFollowUpMode");
    const compact = vi.spyOn(SettingsManager.prototype, "setCompactionEnabled");
    const retry = vi.spyOn(SettingsManager.prototype, "setRetryEnabled");

    const saved = await server.inject({ method: "PATCH", url: "/api/settings/conversation", payload: {
      defaultModel: { provider: "test-b", id: "beta" },
      defaultThinkingLevel: "high",
      modelThinkingLevel: { provider: "test-a", id: "alpha", level: "low" },
      queueMode: "one-at-a-time",
      compactionEnabled: false,
      retryEnabled: false,
    } });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({
      conversation: {
        defaultModel: { provider: "test-b", id: "beta" },
        defaultThinkingLevel: "high",
        modelThinkingLevels: [{ provider: "test-a", id: "alpha", level: "low" }],
        queueMode: "one-at-a-time",
        compactionEnabled: false,
        retryEnabled: false,
      },
    });
    expect(steer).toHaveBeenCalledWith("one-at-a-time");
    expect(follow).toHaveBeenCalledWith("one-at-a-time");
    expect(compact).toHaveBeenCalledWith(false);
    expect(retry).toHaveBeenCalledWith(false);
    const persisted = JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8")) as {
      defaultProvider?: string;
      defaultModel?: string;
      defaultThinkingLevel?: string;
      modelThinkingLevels?: Record<string, string>;
      steeringMode?: string;
      followUpMode?: string;
      compaction?: { enabled?: boolean };
      retry?: { enabled?: boolean };
    };
    expect(persisted.defaultProvider).toBe("test-b");
    expect(persisted.defaultModel).toBe("beta");
    expect(persisted.defaultThinkingLevel).toBe("high");
    expect(persisted.modelThinkingLevels).toEqual({ "test-a/alpha": "low" });
    expect(persisted.steeringMode).toBe("one-at-a-time");
    expect(persisted.followUpMode).toBe("one-at-a-time");
    expect(persisted.compaction?.enabled).toBe(false);
    expect(persisted.retry?.enabled).toBe(false);

    const removed = await server.inject({ method: "PATCH", url: "/api/settings/conversation", payload: { modelThinkingLevel: { provider: "test-a", id: "alpha", level: null } } });
    expect(removed.statusCode).toBe(200);
    expect(removed.json<{ conversation: { modelThinkingLevels: unknown[] } }>().conversation.modelThinkingLevels).toEqual([]);
    const cleared = JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8")) as { modelThinkingLevels?: unknown; defaultModel?: string };
    expect(cleared.modelThinkingLevels).toBeUndefined();
    expect(cleared.defaultModel).toBe("beta");
  });

  it("fetches the model list from a custom provider's compatibility endpoint", async () => {
    const agentDir = join(jarvisHome, "agent");
    await mkdir(agentDir, { recursive: true });
    const { createServer } = await import("node:http");
    const httpServer = createServer((request, response) => {
      if (request.url === "/v1/models") {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ data: [{ id: "alpha-new" }, { id: "beta-new" }] }));
      } else {
        response.statusCode = 404;
        response.end();
      }
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const address = httpServer.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${address.port}/v1`;
    await writeFile(join(agentDir, "models.json"), JSON.stringify({
      providers: { "test-custom": { baseUrl, api: "openai-completions", apiKey: "test-key", models: [{ id: "alpha" }] } },
    }));
    try {
      const server = activeApp();
      const response = await server.inject({ method: "POST", url: "/api/settings/providers/test-custom/fetch-models", payload: {} });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ models: [{ id: "alpha-new" }, { id: "beta-new" }] });
    } finally {
      await new Promise<void>((resolve, reject) => httpServer.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("sends one authorization header when auth and configured headers differ only in case", async () => {
    const agentDir = join(jarvisHome, "agent");
    await mkdir(agentDir, { recursive: true });
    const { createServer } = await import("node:http");
    const seen: { authorization?: string } = {};
    const httpServer = createServer((request, response) => {
      seen.authorization = request.headers.authorization;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ data: [{ id: "alpha" }] }));
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const address = httpServer.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${address.port}/v1`;
    await writeFile(join(agentDir, "models.json"), JSON.stringify({
      providers: {
        "test-auth": {
          baseUrl,
          api: "openai-completions",
          authHeader: true,
          apiKey: "test-key",
          headers: { Authorization: "Bearer test-key" },
          models: [{ id: "alpha" }],
        },
      },
    }));
    const server = activeApp();
    try {
      const response = await server.inject({ method: "POST", url: "/api/settings/providers/test-auth/fetch-models", payload: {} });
      expect(response.statusCode).toBe(200);
      expect(seen.authorization).toBe("Bearer test-key");
    } finally {
      await new Promise<void>((resolve, reject) => httpServer.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("saves custom provider headers and compat without dropping unknown compat keys", async () => {
    const agentDir = join(jarvisHome, "agent");
    await mkdir(agentDir, { recursive: true });
    await writeFile(join(agentDir, "models.json"), JSON.stringify({
      providers: {
        local: {
          baseUrl: "http://127.0.0.1:11434/v1",
          api: "openai-completions",
          apiKey: "test-key",
          models: [{ id: "alpha", cost: { input: 1 } }],
          compat: { supportsDeveloperRole: true, extraFlag: true },
        },
      },
    }));
    const server = activeApp();
    const saved = await server.inject({
      method: "PUT",
      url: "/api/settings/custom-providers/local",
      payload: {
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        authHeader: true,
        headers: { "X-Title": "Jarvis" },
        compat: { supportsDeveloperRole: false, thinkingFormat: "deepseek" },
        models: [{ id: "alpha", reasoning: true, vision: true }],
      },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({
      provider: {
        id: "local",
        headers: { "X-Title": "Jarvis" },
        compat: { supportsDeveloperRole: false, thinkingFormat: "deepseek" },
        models: [{ id: "alpha", reasoning: true, vision: true }],
      },
    });
    const persisted = JSON.parse(await readFile(join(agentDir, "models.json"), "utf8")) as {
      providers: { local: { headers?: Record<string, string>; compat?: Record<string, unknown>; models: Array<{ reasoning: boolean; input: string[]; cost?: unknown }> } };
    };
    expect(persisted.providers.local.headers).toEqual({ "X-Title": "Jarvis" });
    expect(persisted.providers.local.compat).toEqual({ extraFlag: true, supportsDeveloperRole: false, thinkingFormat: "deepseek" });
    expect(persisted.providers.local.models[0]).toMatchObject({ reasoning: true, input: ["text", "image"], cost: { input: 1 } });
    const listed = await server.inject({ method: "GET", url: "/api/settings/custom-providers" });
    expect(listed.json<{ providers: Array<{ id: string; headers?: Record<string, string>; compat?: Record<string, unknown> }> }>().providers.find((provider) => provider.id === "local")).toMatchObject({
      headers: { "X-Title": "Jarvis" },
      compat: { supportsDeveloperRole: false, thinkingFormat: "deepseek" },
    });
  });

  it("keeps guided API key providers on the login flow", async () => {
    const server = activeApp();
    const providers = (await server.inject({ method: "GET", url: "/api/settings/providers" })).json<{ providers: Array<{ id: string; apiKeyLogin?: string }> }>().providers;
    expect(providers.find((provider) => provider.id === "openai")?.apiKeyLogin).toBe("key");
    expect(providers.find((provider) => provider.id === "amazon-bedrock")?.apiKeyLogin).toBe("login");
    expect(providers.find((provider) => provider.id === "google-vertex")?.apiKeyLogin).toBe("login");
    expect(providers.find((provider) => provider.id === "cloudflare-ai-gateway")?.apiKeyLogin).toBe("login");
    const rejected = await server.inject({ method: "PUT", url: "/api/settings/providers/amazon-bedrock/api-key", payload: { apiKey: "should-not-replace-guided-login" } });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json()).toMatchObject({ error: { code: "AUTH_LOGIN_INTERACTIVE" } });
  });

  it("saves and displays a custom provider API key without the login prompt", async () => {
    const agentDir = join(jarvisHome, "agent");
    const server = activeApp();
    const created = await server.inject({
      method: "PUT",
      url: "/api/settings/custom-providers/local",
      payload: {
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        authHeader: true,
        models: [{ id: "alpha", reasoning: false, vision: false }],
      },
    });
    expect(created.statusCode).toBe(200);
    const modelsPath = join(agentDir, "models.json");
    const existing = JSON.parse(await readFile(modelsPath, "utf8")) as { providers: { local: Record<string, unknown> } };
    existing.providers.local["apiKey"] = "old-key";
    await writeFile(modelsPath, JSON.stringify(existing));
    const saved = await server.inject({
      method: "PUT",
      url: "/api/settings/providers/local/api-key",
      payload: { apiKey: "sk-visible" },
    });
    expect(saved.statusCode).toBe(200);
    const listed = (await server.inject({ method: "GET", url: "/api/settings/providers" })).json<{ providers: Array<{ id: string; apiKey?: string; authConfigured: boolean }> }>().providers.find((provider) => provider.id === "local");
    expect(listed).toMatchObject({ apiKey: "sk-visible", authConfigured: true });
    const models = JSON.parse(await readFile(join(agentDir, "models.json"), "utf8")) as { providers: { local: { apiKey?: string } } };
    expect(models.providers.local.apiKey).toBeUndefined();
    const auth = JSON.parse(await readFile(join(agentDir, "auth.json"), "utf8")) as { local?: { type: string; key: string } };
    expect(auth.local).toEqual({ type: "api_key", key: "sk-visible" });

    const cleared = await server.inject({ method: "PUT", url: "/api/settings/providers/local/api-key", payload: { apiKey: "" } });
    expect(cleared.statusCode).toBe(200);
    const after = (await server.inject({ method: "GET", url: "/api/settings/providers" })).json<{ providers: Array<{ id: string; apiKey?: string }> }>().providers.find((provider) => provider.id === "local");
    expect(after?.apiKey).toBeUndefined();
  });

  it("overrides a built-in provider connection without replacing its model catalog", async () => {
    const agentDir = join(jarvisHome, "agent");
    await mkdir(agentDir, { recursive: true });
    const server = activeApp();
    const before = (await server.inject({ method: "GET", url: "/api/settings/providers" })).json<{ providers: Array<{ id: string; models: unknown[]; custom: boolean; override?: unknown }> }>().providers.find((provider) => provider.id === "openai");
    expect(before?.custom).toBe(false);
    expect(before?.override).toBeUndefined();
    const catalogSize = before?.models.length ?? 0;
    expect(catalogSize).toBeGreaterThan(0);

    const saved = await server.inject({
      method: "PUT",
      url: "/api/settings/providers/openai/override",
      payload: {
        baseUrl: "https://proxy.example.com/v1",
        headers: { "X-Proxy": "1" },
        compat: { supportsDeveloperRole: false },
      },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toEqual({
      override: {
        baseUrl: "https://proxy.example.com/v1",
        headers: { "X-Proxy": "1" },
        compat: { supportsDeveloperRole: false },
      },
    });

    const persisted = JSON.parse(await readFile(join(agentDir, "models.json"), "utf8")) as { providers: { openai: Record<string, unknown> } };
    expect(persisted.providers.openai).toEqual({
      baseUrl: "https://proxy.example.com/v1",
      headers: { "X-Proxy": "1" },
      compat: { supportsDeveloperRole: false },
    });
    expect(persisted.providers.openai["models"]).toBeUndefined();
    expect(persisted.providers.openai["api"]).toBeUndefined();

    const listed = (await server.inject({ method: "GET", url: "/api/settings/providers" })).json<{ providers: Array<{ id: string; custom: boolean; override?: { baseUrl?: string }; models: unknown[] }> }>().providers.find((provider) => provider.id === "openai");
    expect(listed).toMatchObject({ custom: false, override: { baseUrl: "https://proxy.example.com/v1" } });
    expect(listed?.models.length).toBe(catalogSize);

    const customList = await server.inject({ method: "GET", url: "/api/settings/custom-providers" });
    expect(customList.json<{ providers: Array<{ id: string }> }>().providers.find((provider) => provider.id === "openai")).toBeUndefined();

    const emptied = await server.inject({ method: "PUT", url: "/api/settings/providers/openai/override", payload: {} });
    expect(emptied.statusCode).toBe(200);
    expect(emptied.json()).toEqual({ override: null });
    expect(JSON.parse(await readFile(join(agentDir, "models.json"), "utf8")).providers["openai"]).toBeUndefined();

    const restored = await server.inject({
      method: "PUT",
      url: "/api/settings/providers/openai/override",
      payload: { baseUrl: "https://proxy.example.com/v1" },
    });
    expect(restored.statusCode).toBe(200);

    const cleared = await server.inject({ method: "DELETE", url: "/api/settings/providers/openai/override" });
    expect(cleared.statusCode).toBe(200);
    const after = JSON.parse(await readFile(join(agentDir, "models.json"), "utf8")) as { providers: Record<string, unknown> };
    expect(after.providers["openai"]).toBeUndefined();
  });

  it("fetches the model list from a built-in provider override", async () => {
    const agentDir = join(jarvisHome, "agent");
    await mkdir(agentDir, { recursive: true });
    const { createServer } = await import("node:http");
    const seen: { url?: string; header?: string } = {};
    const httpServer = createServer((request, response) => {
      seen.url = request.url;
      seen.header = typeof request.headers["x-proxy"] === "string" ? request.headers["x-proxy"] : undefined;
      if (request.url === "/v1/models") {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ data: [{ id: "proxy-model" }] }));
      } else {
        response.statusCode = 404;
        response.end();
      }
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const address = httpServer.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${String(address.port)}/v1`;
    const server = activeApp();
    const saved = await server.inject({
      method: "PUT",
      url: "/api/settings/providers/openai/override",
      payload: { baseUrl, headers: { "X-Proxy": "1" } },
    });
    expect(saved.statusCode).toBe(200);
    try {
      const response = await server.inject({ method: "POST", url: "/api/settings/providers/openai/fetch-models", payload: {} });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ models: [{ id: "proxy-model" }] });
      expect(seen.url).toBe("/v1/models");
      expect(seen.header).toBe("1");
    } finally {
      await new Promise<void>((resolve, reject) => httpServer.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("rejects connection overrides on a custom provider", async () => {
    const agentDir = join(jarvisHome, "agent");
    await mkdir(agentDir, { recursive: true });
    await writeFile(join(agentDir, "models.json"), JSON.stringify({
      providers: { local: { baseUrl: "http://127.0.0.1:1/v1", api: "openai-completions", apiKey: "test-key", models: [{ id: "alpha" }] } },
    }));
    const server = activeApp();
    const response = await server.inject({ method: "PUT", url: "/api/settings/providers/local/override", payload: { baseUrl: "https://proxy.example.com/v1" } });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: { code: "PROVIDER_IS_CUSTOM" } });
  });

  it("starts a manual compaction once for a repeated direct request", async () => {
    const server = activeApp();
    const workspacePath = join(jarvisHome, "manual-compact-workspace");
    await mkdir(workspacePath);
    const workspace = (await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } })).json<{ workspace: { id: string } }>().workspace;
    const session = (await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions`, payload: {} })).json<{ session: { id: string } }>().session;
    const compactSpy = vi.spyOn(AgentSession.prototype, "compact").mockResolvedValue(undefined as never);
    const requestId = randomUUID();
    const url = `/api/workspaces/${workspace.id}/sessions/${session.id}/compact`;

    const first = await server.inject({ method: "POST", url, payload: { customInstructions: "Keep the test evidence", clientRequestId: requestId } });
    expect(first.statusCode).toBe(200);
    const accepted = first.json() as { accepted: boolean; runId: string };
    expect(accepted.accepted).toBe(true);
    await vi.waitFor(() => expect(compactSpy).toHaveBeenCalledWith("Keep the test evidence"));

    const replay = await server.inject({ method: "POST", url, payload: { customInstructions: "Keep the test evidence", clientRequestId: requestId } });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual(accepted);
    expect(compactSpy).toHaveBeenCalledTimes(1);
  });

  it("routes /compact through Jarvis once and leaves attachments or a same-named Pi template alone", async () => {
    const server = activeApp();
    const workspacePath = join(jarvisHome, "compact-command-workspace");
    await mkdir(join(workspacePath, ".pi", "prompts"), { recursive: true });
    const createdWorkspace = await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } });
    const workspace = createdWorkspace.json() as { workspace: { id: string } };
    const createdSession = await server.inject({ method: "POST", url: `/api/workspaces/${workspace.workspace.id}/sessions`, payload: {} });
    const session = createdSession.json() as { session: { id: string } };
    const promptPath = join(workspacePath, ".pi", "prompts", "compact.md");

    const compactSpy = vi.spyOn(AgentSession.prototype, "compact").mockResolvedValue(undefined as never);
    const promptSpy = vi.spyOn(AgentSession.prototype, "prompt").mockResolvedValue(undefined);
    const requestId = randomUUID();
    const first = await server.inject({
      method: "POST",
      url: `/api/workspaces/${workspace.workspace.id}/sessions/${session.session.id}/prompt`,
      payload: { text: "/compact preserve current work", clientRequestId: requestId },
    });
    expect(first.statusCode).toBe(200);
    const accepted = first.json() as { accepted: boolean; runId: string };
    expect(accepted.accepted).toBe(true);
    await vi.waitFor(() => expect(compactSpy).toHaveBeenCalledWith("preserve current work"));

    const replay = await server.inject({
      method: "POST",
      url: `/api/workspaces/${workspace.workspace.id}/sessions/${session.session.id}/prompt`,
      payload: { text: "/compact preserve current work", clientRequestId: requestId },
    });
    expect(replay.json()).toEqual(accepted);
    expect(compactSpy).toHaveBeenCalledTimes(1);

    const attachedPrompt = await server.inject({
      method: "POST",
      url: `/api/workspaces/${workspace.workspace.id}/sessions/${session.session.id}/prompt`,
      payload: {
        text: "/compact",
        clientRequestId: randomUUID(),
        images: [{ mimeType: "image/png", data: "aGVsbG8=" }],
      },
    });
    expect(attachedPrompt.statusCode).toBe(200);
    await vi.waitFor(() => expect(promptSpy).toHaveBeenCalledWith("/compact", expect.objectContaining({ images: expect.any(Array) })));
    expect(compactSpy).toHaveBeenCalledTimes(1);

    await writeFile(promptPath, "---\ndescription: Project compact template\n---\nTemplate body");
    const templateWorkspace = await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } });
    const templateSession = await server.inject({ method: "POST", url: `/api/workspaces/${templateWorkspace.json<{ workspace: { id: string } }>().workspace.id}/sessions`, payload: {} });
    const templateRef = { workspaceId: templateWorkspace.json<{ workspace: { id: string } }>().workspace.id, sessionId: templateSession.json<{ session: { id: string } }>().session.id };

    const commands = await server.inject({ method: "GET", url: `/api/workspaces/${templateRef.workspaceId}/sessions/${templateRef.sessionId}/commands` });
    expect(commands.json()).toMatchObject({ commands: expect.arrayContaining([expect.objectContaining({ name: "compact", source: "prompt" })]) });
    expect(commands.json()).not.toMatchObject({ commands: expect.arrayContaining([expect.objectContaining({ name: "compact", source: "jarvis" })]) });

    const templateRequest = await server.inject({
      method: "POST",
      url: `/api/workspaces/${templateRef.workspaceId}/sessions/${templateRef.sessionId}/prompt`,
      payload: { text: "/compact", clientRequestId: randomUUID() },
    });
    expect(templateRequest.statusCode).toBe(200);
    await vi.waitFor(() => expect(promptSpy).toHaveBeenCalledWith("/compact", expect.anything()));
    expect(compactSpy).toHaveBeenCalledTimes(1);
  });

  it("prefers a same-named Pi extension command over Jarvis compact", async () => {
    const server = activeApp();
    const extensionsPath = join(jarvisHome, "agent", "extensions");
    await mkdir(extensionsPath, { recursive: true });
    await writeFile(join(extensionsPath, "compact-command.js"), `export default function (pi) {
  pi.registerCommand("compact", {
    description: "Project compact command",
    handler: async () => {},
  });
}
`);
    const workspacePath = join(jarvisHome, "extension-compact-workspace");
    await mkdir(workspacePath);
    const workspace = (await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } })).json<{ workspace: { id: string } }>().workspace;
    const session = (await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions`, payload: {} })).json<{ session: { id: string } }>().session;
    const compactSpy = vi.spyOn(AgentSession.prototype, "compact").mockResolvedValue(undefined as never);
    const promptSpy = vi.spyOn(AgentSession.prototype, "prompt").mockResolvedValue(undefined);

    const commands = await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions/${session.id}/commands` });
    expect(commands.statusCode).toBe(200);
    expect(commands.json()).toMatchObject({ commands: expect.arrayContaining([{ name: "compact", description: "Project compact command", source: "extension" }]) });
    expect(commands.json()).not.toMatchObject({ commands: expect.arrayContaining([expect.objectContaining({ name: "compact", source: "jarvis" })]) });

    const response = await server.inject({
      method: "POST",
      url: `/api/workspaces/${workspace.id}/sessions/${session.id}/prompt`,
      payload: { text: "/compact", clientRequestId: randomUUID() },
    });
    expect(response.statusCode).toBe(200);
    await vi.waitFor(() => expect(promptSpy).toHaveBeenCalledWith("/compact", expect.anything()));
    expect(compactSpy).not.toHaveBeenCalled();
  });

  it("lists selectable child directories and records a project's last opened time", async () => {
    const server = activeApp();
    const browserRoot = join(jarvisHome, "browser-root");
    const project = join(browserRoot, "project");
    await mkdir(project, { recursive: true });
    await mkdir(join(browserRoot, ".git"));
    await writeFile(join(browserRoot, "notes.txt"), "not a directory");

    const listing = await server.inject({ method: "GET", url: `/api/directories?path=${encodeURIComponent(browserRoot)}` });
    expect(listing.statusCode).toBe(200);
    expect(listing.json()).toMatchObject({ directory: { path: browserRoot, isGitRepository: true, entries: [{ name: ".git", path: join(browserRoot, ".git") }, { name: "project", path: project }] } });

    const created = await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: project } });
    expect(created.statusCode).toBe(200);
    const workspace = created.json() as { workspace: { id: string; lastOpenedAt: string } };
    expect(workspace.workspace.lastOpenedAt).toEqual(expect.any(String));

    const opened = await server.inject({ method: "POST", url: `/api/workspaces/${workspace.workspace.id}/open`, payload: {} });
    expect(opened.statusCode).toBe(200);
    expect(opened.json()).toMatchObject({ workspace: { id: workspace.workspace.id, lastOpenedAt: expect.any(String) } });
  });

  it("seeds a default workspace at the Pi agent directory", async () => {
    const listed = await activeApp().inject({ method: "GET", url: "/api/workspaces" });
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toMatchObject({
      workspaces: [expect.objectContaining({ cwd: join(jarvisHome, "agent"), label: "pi agent", sortOrder: 0 })],
    });
  });

  it("returns API validation errors and persists workspace changes", async () => {
    const server = activeApp();
    const health = await server.inject({ method: "GET", url: "/api/health" });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toMatchObject({ ok: true, version: 1, appVersion: expect.any(String) as string });

    const invalid = await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: "" } });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toMatchObject({ error: { code: "INVALID_REQUEST", message: "Invalid request" } });

    const emptyJson = await server.inject({ method: "DELETE", url: "/api/workspaces/00000000-0000-4000-8000-000000000000", headers: { "content-type": "application/json" }, payload: "" });
    expect(emptyJson.statusCode).toBe(400);
    expect(emptyJson.json()).toMatchObject({ error: { code: "INVALID_REQUEST", message: "Invalid request" } });

    const invalidModel = await server.inject({ method: "PUT", url: "/api/workspaces/00000000-0000-4000-8000-000000000000/sessions/00000000-0000-4000-8000-000000000000/model", payload: { provider: "", modelId: "" } });
    expect(invalidModel.statusCode).toBe(400);
    expect(invalidModel.json()).toMatchObject({ error: { code: "INVALID_REQUEST", message: "Invalid request" } });

    const invalidThinking = await server.inject({ method: "PUT", url: "/api/workspaces/00000000-0000-4000-8000-000000000000/sessions/00000000-0000-4000-8000-000000000000/thinking", payload: { level: "turbo" } });
    expect(invalidThinking.statusCode).toBe(400);
    expect(invalidThinking.json()).toMatchObject({ error: { code: "INVALID_REQUEST", message: "Invalid request" } });

    const workspacePath = join(jarvisHome, "workspace");
    await mkdir(workspacePath);
    const created = await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath, label: "Scratch" } });
    expect(created.statusCode).toBe(200);
    const workspace = created.json() as { workspace: { id: string; cwd: string; label: string; sortOrder: number } };
    expect(workspace.workspace).toMatchObject({ cwd: workspacePath, label: "Scratch", sortOrder: expect.any(Number) });

    const anotherPath = join(jarvisHome, "another-workspace");
    await mkdir(anotherPath);
    const another = await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: anotherPath, label: "Another" } });
    const anotherWorkspace = another.json() as { workspace: { id: string; sortOrder: number } };
    const listedBeforeReorder = await server.inject({ method: "GET", url: "/api/workspaces" });
    const allWorkspaceIds = (listedBeforeReorder.json() as { workspaces: Array<{ id: string }> }).workspaces.map((item) => item.id);
    const reordered = await server.inject({ method: "PUT", url: "/api/workspaces/order", payload: { ids: [anotherWorkspace.workspace.id, workspace.workspace.id, ...allWorkspaceIds.filter((id) => id !== anotherWorkspace.workspace.id && id !== workspace.workspace.id)] } });
    expect(reordered.statusCode).toBe(200);
    const reorderedWorkspaces = (reordered.json() as { workspaces: Array<{ id: string; sortOrder: number }> }).workspaces;
    expect(reorderedWorkspaces.find((item) => item.id === anotherWorkspace.workspace.id)).toMatchObject({ sortOrder: 0 });
    expect(reorderedWorkspaces.find((item) => item.id === workspace.workspace.id)).toMatchObject({ sortOrder: 1 });

    const renamed = await server.inject({ method: "PATCH", url: `/api/workspaces/${workspace.workspace.id}`, payload: { label: "Renamed" } });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json()).toMatchObject({ workspace: { id: workspace.workspace.id, label: "Renamed" } });

    const removed = await server.inject({ method: "DELETE", url: `/api/workspaces/${workspace.workspace.id}` });
    expect(removed.statusCode).toBe(200);
    expect(removed.json()).toEqual({ removed: true });
  });

  it("serves concrete assets and falls back to the SPA in production mode", async () => {
    const staticRoot = join(jarvisHome, "static");
    await mkdir(join(staticRoot, "assets"), { recursive: true });
    await writeFile(join(staticRoot, "index.html"), "<main>Jarvis shell</main>");
    await writeFile(join(staticRoot, "assets", "app.js"), "window.jarvis = true;");
    await writeFile(join(staticRoot, "favicon.svg"), "<svg xmlns=\"http://www.w3.org/2000/svg\"/>");

    await activeApp().close();
    app = await buildApp({ serveStatic: true, staticRoot });
    const server = activeApp();

    const asset = await server.inject({ method: "GET", url: "/assets/app.js" });
    expect(asset.statusCode).toBe(200);
    expect(asset.headers["content-type"]).toContain("application/javascript");
    expect(asset.body).toBe("window.jarvis = true;");

    const favicon = await server.inject({ method: "GET", url: "/favicon.svg" });
    expect(favicon.statusCode).toBe(200);
    expect(favicon.headers["content-type"]).toContain("image/svg+xml");
    expect(favicon.body).toBe("<svg xmlns=\"http://www.w3.org/2000/svg\"/>");

    const fallback = await server.inject({ method: "GET", url: "/sessions/example" });
    expect(fallback.statusCode).toBe(200);
    expect(fallback.body).toBe("<main>Jarvis shell</main>");

    const missingRootFile = await server.inject({ method: "GET", url: "/missing.ico" });
    expect(missingRootFile.statusCode).toBe(200);
    expect(missingRootFile.body).toBe("<main>Jarvis shell</main>");

    const missingApi = await server.inject({ method: "GET", url: "/api/not-a-route" });
    expect(missingApi.statusCode).toBe(404);
    expect(missingApi.json()).toMatchObject({ error: { code: "NOT_FOUND", message: "Route not found" } });
  });

  it("serves local files via absolute and workspace-relative paths, with download support", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
    const workspaceRoot = join(jarvisHome, "workspace");
    await mkdir(workspaceRoot, { recursive: true });
    const registered = await activeApp().inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspaceRoot } });
    expect(registered.statusCode).toBe(200);
    const absolutePath = join(workspaceRoot, "demo.png");
    await writeFile(absolutePath, png);
    await writeFile(join(workspaceRoot, "shot.png"), png);
    await writeFile(join(workspaceRoot, "notes.pdf"), "%PDF-1.4");
    await writeFile(join(workspaceRoot, "secret.txt"), "private");
    await writeFile(join(workspaceRoot, "config.json"), "{\"enabled\":true}");

    // 绝对路径：/api/files?path=/abs/demo.png
    const absolute = await activeApp().inject({ method: "GET", url: `/api/files?path=${encodeURIComponent(absolutePath)}` });
    expect(absolute.statusCode).toBe(200);
    expect(absolute.headers["cache-control"]).toBe("private, no-store");
    expect(absolute.headers["content-type"]).toContain("image/png");
    expect(absolute.rawPayload).toEqual(png);

    // 相对路径 + cwd 基准：/api/files?path=shot.png&cwd=/workspace
    const relative = await activeApp().inject({ method: "GET", url: `/api/files?path=${encodeURIComponent("shot.png")}&cwd=${encodeURIComponent(workspaceRoot)}` });
    expect(relative.statusCode).toBe(200);
    expect(relative.headers["content-type"]).toContain("image/png");
    expect(relative.rawPayload).toEqual(png);

    // 相对路径无 cwd 时回退到进程 cwd：找不到 → 404
    const missing = await activeApp().inject({ method: "GET", url: `/api/files?path=${encodeURIComponent("nope.png")}` });
    expect(missing.statusCode).toBe(404);
    expect(missing.headers["cache-control"]).toBe("private, no-store");
    expect(missing.json()).toMatchObject({ error: { code: "FILE_NOT_FOUND" } });

    // 非图片扩展名不再拒绝：文本文件按 text/plain 返回
    const textFile = await activeApp().inject({ method: "GET", url: `/api/files?path=${encodeURIComponent("secret.txt")}&cwd=${encodeURIComponent(workspaceRoot)}` });
    expect(textFile.statusCode).toBe(200);
    expect(textFile.headers["cache-control"]).toBe("private, no-store");
    expect(textFile.headers["content-type"]).toContain("text/plain");
    expect(textFile.rawPayload.toString()).toBe("private");

    const checkedText = await activeApp().inject({ method: "GET", url: `/api/files?path=${encodeURIComponent("secret.txt")}&cwd=${encodeURIComponent(workspaceRoot)}&text=check&v=check` });
    expect(checkedText.statusCode).toBe(200);
    expect(checkedText.headers["cache-control"]).toBe("private, no-store");
    expect(checkedText.json()).toEqual({ file: { path: join(workspaceRoot, "secret.txt"), name: "secret.txt", content: "", size: 7, truncated: false } });

    const previewText = await activeApp().inject({ method: "GET", url: `/api/files?path=${encodeURIComponent("secret.txt")}&cwd=${encodeURIComponent(workspaceRoot)}&text=1&v=preview` });
    expect(previewText.statusCode).toBe(200);
    expect(previewText.headers["cache-control"]).toBe("private, no-store");
    expect(previewText.json()).toEqual({ file: { path: join(workspaceRoot, "secret.txt"), name: "secret.txt", content: "private", size: 7, truncated: false } });

    const jsonText = await activeApp().inject({ method: "GET", url: `/api/files?path=${encodeURIComponent("config.json")}&cwd=${encodeURIComponent(workspaceRoot)}&text=1` });
    expect(jsonText.statusCode).toBe(200);
    expect(jsonText.json()).toMatchObject({ file: { name: "config.json", content: "{\"enabled\":true}" } });

    await writeFile(join(workspaceRoot, "invalid.txt"), Buffer.from([0xff, 0xfe, 0xfd]));
    const invalidText = await activeApp().inject({ method: "GET", url: `/api/files?path=${encodeURIComponent("invalid.txt")}&cwd=${encodeURIComponent(workspaceRoot)}&text=1` });
    expect(invalidText.statusCode).toBe(415);
    expect(invalidText.headers["cache-control"]).toBe("private, no-store");
    expect(invalidText.json()).toMatchObject({ error: { code: "FILE_BINARY" } });

    await writeFile(join(workspaceRoot, "binary.txt"), Buffer.from([0x61, 0x00, 0x62]));
    const binaryText = await activeApp().inject({ method: "GET", url: `/api/files?path=${encodeURIComponent("binary.txt")}&cwd=${encodeURIComponent(workspaceRoot)}&text=check` });
    expect(binaryText.statusCode).toBe(415);
    expect(binaryText.headers["cache-control"]).toBe("private, no-store");
    expect(binaryText.json()).toMatchObject({ error: { code: "FILE_BINARY" } });

    await writeFile(join(workspaceRoot, "page.html"), "<script>alert(1)</script>");
    const htmlText = await activeApp().inject({ method: "GET", url: `/api/files?path=${encodeURIComponent("page.html")}&cwd=${encodeURIComponent(workspaceRoot)}&text=1` });
    expect(htmlText.statusCode).toBe(200);
    expect(htmlText.json()).toMatchObject({ file: { content: "<script>alert(1)</script>" } });

    // PDF 按 application/pdf 返回
    const pdf = await activeApp().inject({ method: "GET", url: `/api/files?path=${encodeURIComponent("notes.pdf")}&cwd=${encodeURIComponent(workspaceRoot)}` });
    expect(pdf.statusCode).toBe(200);
    expect(pdf.headers["content-type"]).toContain("application/pdf");

    // download=1 附加附件分发头
    const download = await activeApp().inject({ method: "GET", url: `/api/files?path=${encodeURIComponent("notes.pdf")}&cwd=${encodeURIComponent(workspaceRoot)}&download=1` });
    expect(download.statusCode).toBe(200);
    expect(download.headers["cache-control"]).toBe("private, no-store");
    expect(download.headers["content-disposition"]).toContain("attachment;");
    expect(download.headers["content-disposition"]).toContain("notes.pdf");

    // 未知扩展名回退到 octet-stream
    const unknownPath = join(workspaceRoot, "blob.unknownext");
    await writeFile(unknownPath, "data");
    const unknown = await activeApp().inject({ method: "GET", url: `/api/files?path=${encodeURIComponent(unknownPath)}` });
    expect(unknown.statusCode).toBe(200);
    expect(unknown.headers["content-type"]).toContain("application/octet-stream");

    // 工作区之外的绝对路径也可以读取（例如系统临时目录里的截图）。
    const outsideDir = await realpath(await mkdtemp(join(tmpdir(), "jarvis-outside-")));
    try {
      const outsidePath = join(outsideDir, "outside.txt");
      await writeFile(outsidePath, "outside");
      const outside = await activeApp().inject({ method: "GET", url: `/api/files?path=${encodeURIComponent(outsidePath)}` });
      expect(outside.statusCode).toBe(200);
      expect(outside.rawPayload.toString()).toBe("outside");
    } finally {
      await rm(outsideDir, { force: true, recursive: true });
    }

    // 目录 → 404
    const directory = await activeApp().inject({ method: "GET", url: `/api/files?path=${encodeURIComponent(workspaceRoot)}` });
    expect(directory.statusCode).toBe(404);
    expect(directory.headers["cache-control"]).toBe("private, no-store");
    expect(directory.json()).toMatchObject({ error: { code: "FILE_NOT_FOUND" } });

    const invalidQuery = await activeApp().inject({ method: "GET", url: "/api/files?v=refresh" });
    expect(invalidQuery.statusCode).toBe(400);
    expect(invalidQuery.headers["cache-control"]).toBe("private, no-store");
    expect(invalidQuery.json()).toMatchObject({ error: { code: "INVALID_REQUEST" } });
  });

  it("serves overwritten local images without caching and accepts URL versions", async () => {
    const workspaceRoot = join(jarvisHome, "image-cache-workspace");
    await mkdir(workspaceRoot, { recursive: true });
    const imagePath = join(workspaceRoot, "shot.png");
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const updatedPng = Buffer.concat([png, Buffer.from([0x00, 0x01])]);
    const url = `/api/files?path=shot.png&cwd=${encodeURIComponent(workspaceRoot)}`;
    await writeFile(imagePath, png);

    const initial = await activeApp().inject({ method: "GET", url: `${url}&v=initial` });
    expect(initial.statusCode).toBe(200);
    expect(initial.headers["cache-control"]).toBe("private, no-store");
    expect(initial.headers["content-type"]).toContain("image/png");
    expect(initial.headers["content-length"]).toBe(String(png.length));
    expect(initial.rawPayload).toEqual(png);

    await writeFile(imagePath, updatedPng);
    const refreshed = await activeApp().inject({ method: "GET", url: `${url}&v=refreshed` });
    expect(refreshed.statusCode).toBe(200);
    expect(refreshed.headers["cache-control"]).toBe("private, no-store");
    expect(refreshed.headers["content-type"]).toContain("image/png");
    expect(refreshed.headers["content-length"]).toBe(String(updatedPng.length));
    expect(refreshed.rawPayload).toEqual(updatedPng);

    // v 仅改变 URL，不选择历史快照；旧版本号也读取当前文件。
    const reusedVersion = await activeApp().inject({ method: "GET", url: `${url}&v=initial` });
    expect(reusedVersion.statusCode).toBe(200);
    expect(reusedVersion.headers["cache-control"]).toBe("private, no-store");
    expect(reusedVersion.rawPayload).toEqual(updatedPng);
  });

  it("streams files with byte range support so media can seek", async () => {
    const workspaceRoot = join(jarvisHome, "range-workspace");
    await mkdir(workspaceRoot, { recursive: true });
    const registered = await activeApp().inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspaceRoot } });
    expect(registered.statusCode).toBe(200);
    await writeFile(join(workspaceRoot, "clip.mp4"), "01234567");
    const url = (range?: string) => ({ method: "GET" as const, url: `/api/files?path=clip.mp4&cwd=${encodeURIComponent(workspaceRoot)}&v=media`, ...(range === undefined ? {} : { headers: { range } }) });

    const full = await activeApp().inject(url());
    expect(full.statusCode).toBe(200);
    expect(full.headers["cache-control"]).toBe("private, no-store");
    expect(full.headers["accept-ranges"]).toBe("bytes");
    expect(full.headers["content-type"]).toContain("video/mp4");
    expect(full.rawPayload.toString()).toBe("01234567");

    const head = await activeApp().inject(url("bytes=0-3"));
    expect(head.statusCode).toBe(206);
    expect(head.headers["cache-control"]).toBe("private, no-store");
    expect(head.headers["content-range"]).toBe("bytes 0-3/8");
    expect(head.headers["content-length"]).toBe("4");
    expect(head.rawPayload.toString()).toBe("0123");

    const tail = await activeApp().inject(url("bytes=4-"));
    expect(tail.statusCode).toBe(206);
    expect(tail.headers["content-range"]).toBe("bytes 4-7/8");
    expect(tail.rawPayload.toString()).toBe("4567");

    const suffix = await activeApp().inject(url("bytes=-2"));
    expect(suffix.statusCode).toBe(206);
    expect(suffix.headers["content-range"]).toBe("bytes 6-7/8");
    expect(suffix.rawPayload.toString()).toBe("67");

    // 越界 → 416，并告知实际大小
    const unsatisfiable = await activeApp().inject(url("bytes=99-"));
    expect(unsatisfiable.statusCode).toBe(416);
    expect(unsatisfiable.headers["cache-control"]).toBe("private, no-store");
    expect(unsatisfiable.headers["content-range"]).toBe("bytes */8");
    expect(unsatisfiable.rawPayload.length).toBe(0);

    // 多段 Range（浏览器极少发）不做支持，退回整档返回
    const multi = await activeApp().inject(url("bytes=0-1,3-4"));
    expect(multi.statusCode).toBe(200);
    expect(multi.rawPayload.toString()).toBe("01234567");
  });

  it("deletes files and recursively deletes directories, including paths outside the workspace", async () => {
    const server = activeApp();
    const workspacePath = join(jarvisHome, "entry-delete-workspace");
    const nestedPath = join(workspacePath, "src", "nested");
    await mkdir(nestedPath, { recursive: true });
    await writeFile(join(workspacePath, "remove.txt"), "remove");
    await writeFile(join(nestedPath, "keep.txt"), "remove");
    await writeFile(join(jarvisHome, "outside.txt"), "outside");
    const created = await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } });
    const workspace = created.json() as { workspace: { id: string } };

    const file = await server.inject({ method: "DELETE", url: `/api/workspaces/${workspace.workspace.id}/entry?path=remove.txt` });
    expect(file.statusCode).toBe(200);
    expect(file.json()).toEqual({ removed: true });
    expect(existsSync(join(workspacePath, "remove.txt"))).toBe(false);

    const directory = await server.inject({ method: "DELETE", url: `/api/workspaces/${workspace.workspace.id}/entry?path=src` });
    expect(directory.statusCode).toBe(200);
    expect(existsSync(join(workspacePath, "src"))).toBe(false);

    const root = await server.inject({ method: "DELETE", url: `/api/workspaces/${workspace.workspace.id}/entry?path=` });
    expect(root.statusCode).toBe(400);
    expect(root.json()).toMatchObject({ error: { code: "INVALID_REQUEST" } });

    const dot = await server.inject({ method: "DELETE", url: `/api/workspaces/${workspace.workspace.id}/entry?path=.` });
    expect(dot.statusCode).toBe(400);
    expect(dot.json()).toMatchObject({ error: { code: "FILE_DELETE_INVALID" } });

    if (platform() !== "win32") {
      await symlink(join(jarvisHome, "outside.txt"), join(workspacePath, "linked.txt"));
      const linked = await server.inject({ method: "DELETE", url: `/api/workspaces/${workspace.workspace.id}/entry?path=linked.txt` });
      expect(linked.statusCode).toBe(400);
      expect(linked.json()).toMatchObject({ error: { code: "FILE_DELETE_INVALID" } });
    }

    const outside = await server.inject({ method: "DELETE", url: `/api/workspaces/${workspace.workspace.id}/entry?path=..%2Foutside.txt` });
    expect(outside.statusCode).toBe(200);
    expect(existsSync(join(jarvisHome, "outside.txt"))).toBe(false);

    expect(existsSync(join(jarvisHome, "trash"))).toBe(false);
  });

  it("deletes a session JSONL file and broadcasts a workspace event", async () => {
    const server = activeApp();
    const workspacePath = join(jarvisHome, "delete-session-workspace");
    await mkdir(workspacePath);
    const created = await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath, label: "Delete session" } });
    const workspace = created.json() as { workspace: { id: string } };
    const sessionId = randomUUID();
    const timestamp = new Date().toISOString();
    const sessionFile = join(sessionDir, `${timestamp.replace(/[:.]/g, "-")}_${sessionId}.jsonl`);
    await mkdir(sessionDir, { recursive: true });
    await writeFile(sessionFile, `${JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp, cwd: workspacePath })}\n`);
    expect(existsSync(sessionFile)).toBe(true);

    const address = await server.listen({ host: "127.0.0.1", port: 0 });
    const endpoint = new URL(`/api/workspaces/${workspace.workspace.id}/events`, address);
    endpoint.protocol = "ws:";
    const socket = createSocket(endpoint.toString());
    await waitForOpen(socket);

    const received = nextJsonMessage(socket);
    const removed = await server.inject({ method: "DELETE", url: `/api/workspaces/${workspace.workspace.id}/sessions/${sessionId}` });
    expect(removed.statusCode).toBe(200);
    expect(removed.json()).toEqual({ removed: true });
    await expect(received).resolves.toEqual({ version: 1, type: "session.deleted", workspaceId: workspace.workspace.id, sessionId });
    expect(existsSync(sessionFile)).toBe(false);

    const listed = await server.inject({ method: "GET", url: `/api/workspaces/${workspace.workspace.id}/sessions` });
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toEqual({ sessions: [] });

    expect(existsSync(join(jarvisHome, "trash"))).toBe(false);
    socket.close();
  });

  it("dismisses the interrupted marker leniently", async () => {
    const server = activeApp();
    const workspacePath = join(jarvisHome, "dismiss-interrupted-workspace");
    await mkdir(workspacePath);
    const created = await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath, label: "Dismiss" } });
    const workspace = created.json() as { workspace: { id: string } };
    const dismissed = await server.inject({ method: "POST", url: `/api/workspaces/${workspace.workspace.id}/sessions/${randomUUID()}/interrupted/dismiss`, payload: {} });
    expect(dismissed.statusCode).toBe(200);
    expect(dismissed.json()).toEqual({ dismissed: true });
  });

  it("searches the full session text, not only the title or first message", async () => {
    const server = activeApp();
    const workspacePath = join(jarvisHome, "fulltext-search-workspace");
    await mkdir(workspacePath);
    const workspace = (await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } })).json<{ workspace: { id: string } }>().workspace;
    const source = await writeConversationSession(workspacePath);

    const miss = await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions?query=no-such-needle` });
    expect(miss.statusCode).toBe(200);
    expect(miss.json()).toEqual({ sessions: [] });

    // "Second answer" 只出现在后续 assistant 消息中，不在标题也不在首条用户消息里。
    const hit = await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions?query=${encodeURIComponent("Second answer")}` });
    expect(hit.statusCode).toBe(200);
    const sessions = (hit.json() as { sessions: ({ id: string; matchSnippet?: string })[] }).sessions;
    expect(sessions.map((session) => session.id)).toContain(source.id);
    const matched = sessions.find((session) => session.id === source.id);
    expect(matched?.matchSnippet).toContain("Second answer");

    // 无 query 的普通列表不携带命中片段。
    const plain = await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions` });
    for (const session of (plain.json() as { sessions: ({ matchSnippet?: string })[] }).sessions) expect(session.matchSnippet).toBeUndefined();
  });

  it("marks a stored session viewed without listing every jsonl file", async () => {
    const server = activeApp();
    const workspacePath = join(jarvisHome, "viewed-header-workspace");
    await mkdir(workspacePath);
    const workspace = (await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } })).json<{ workspace: { id: string } }>().workspace;
    const source = await writeConversationSession(workspacePath);
    const listSpy = vi.spyOn(SessionManager, "list");
    const socket = await server.injectWS(`/api/workspaces/${workspace.id}/events`);
    const received = nextInjectSocketMessage(socket);

    const viewed = await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions/${source.id}/viewed`, payload: {} });
    expect(viewed.statusCode).toBe(200);
    await expect(received).resolves.toMatchObject({ type: "session.updated", workspaceId: workspace.id, session: { id: source.id, attentionState: "idle" } });
    socket.close();
    expect(viewed.json()).toMatchObject({ session: { id: source.id, workspaceId: workspace.id, runState: "idle", attentionState: "idle" } });
    expect(listSpy).not.toHaveBeenCalled();

    const listed = await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions` });
    expect(listed.statusCode).toBe(200);
    expect((listed.json() as { sessions: Array<{ id: string; attentionState?: string }> }).sessions.find((session) => session.id === source.id)?.attentionState).toBe("idle");
    listSpy.mockRestore();
  });

  it("lists stored sessions from headers and list copy instead of reading every jsonl", async () => {
    const server = activeApp();
    const workspacePath = join(jarvisHome, "list-index-workspace");
    await mkdir(workspacePath);
    const workspace = (await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } })).json<{ workspace: { id: string } }>().workspace;
    const source = await writeConversationSession(workspacePath);
    const listSpy = vi.spyOn(SessionManager, "list");

    const listed = await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions` });
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toMatchObject({
      sessions: [{ id: source.id, workspaceId: workspace.id, name: null, preview: "First question", runState: "idle" }],
    });
    expect(listSpy).not.toHaveBeenCalled();

    const searched = await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions?query=${encodeURIComponent("Second answer")}` });
    expect(searched.statusCode).toBe(200);
    expect((searched.json() as { sessions: Array<{ id: string }> }).sessions.map((session) => session.id)).toContain(source.id);
    expect(listSpy).toHaveBeenCalled();
    listSpy.mockRestore();
  });

  it("opens a stored session timeline without listing every jsonl file", async () => {
    const server = activeApp();
    const workspacePath = join(jarvisHome, "open-header-workspace");
    await mkdir(workspacePath);
    const workspace = (await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } })).json<{ workspace: { id: string } }>().workspace;
    const source = await writeConversationSession(workspacePath);
    const listSpy = vi.spyOn(SessionManager, "list");

    const timeline = await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions/${source.id}/timeline` });
    expect(timeline.statusCode).toBe(200);
    expect((timeline.json() as { items: Array<{ id: string }> }).items.map((item) => item.id)).toEqual([source.user1, source.assistant1, source.user2, source.assistant2]);
    expect(listSpy).not.toHaveBeenCalled();
    listSpy.mockRestore();
  });

  it("returns a user-message outline without paging the timeline", async () => {
    const server = activeApp();
    const workspacePath = join(jarvisHome, "user-messages-workspace");
    await mkdir(workspacePath);
    const workspace = (await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } })).json<{ workspace: { id: string } }>().workspace;
    const source = await writeConversationSession(workspacePath);

    const outline = await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions/${source.id}/user-messages` });
    expect(outline.statusCode).toBe(200);
    expect(outline.json()).toEqual({
      messages: [
        { id: source.user1, preview: "First question", itemIndex: 0 },
        { id: source.user2, preview: "Second question", itemIndex: 2 },
      ],
    });
  });

  it("reuses the active timeline projection until the session leaf changes", async () => {
    const server = activeApp();
    const workspacePath = join(jarvisHome, "timeline-cache-workspace");
    await mkdir(workspacePath);
    const workspace = (await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } })).json<{ workspace: { id: string } }>().workspace;
    const source = await writeConversationSession(workspacePath);
    const baseUrl = `/api/workspaces/${workspace.id}/sessions/${source.id}`;
    const getBranchSpy = vi.spyOn(SessionManager.prototype, "getBranch");

    const first = await server.inject({ method: "GET", url: `${baseUrl}/timeline` });
    expect(first.statusCode).toBe(200);
    const afterFirst = getBranchSpy.mock.calls.length;

    const second = await server.inject({ method: "GET", url: `${baseUrl}/timeline?before=2` });
    expect(second.statusCode).toBe(200);
    expect(getBranchSpy.mock.calls.length).toBe(afterFirst);

    vi.spyOn(AgentSession.prototype, "prompt").mockImplementation(() => new Promise(() => undefined) as never);
    const edited = await server.inject({ method: "POST", url: `${baseUrl}/edit-and-resend`, payload: { messageId: source.user2, text: "Edited question", clientRequestId: randomUUID() } });
    expect(edited.statusCode).toBe(200);
    const afterEdit = getBranchSpy.mock.calls.length;

    const refreshed = await server.inject({ method: "GET", url: `${baseUrl}/timeline` });
    expect(refreshed.statusCode).toBe(200);
    expect(getBranchSpy.mock.calls.length).toBeGreaterThan(afterEdit);
    expect((refreshed.json() as { items: Array<{ id: string }> }).items.map((item) => item.id)).toEqual([source.user1, source.assistant1]);
  });

  it("deletes a newly-created session before Pi persists its JSONL file", async () => {
    const server = activeApp();
    const workspacePath = join(jarvisHome, "new-session-delete-workspace");
    await mkdir(workspacePath);
    const createdWorkspace = await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath, label: "New session delete" } });
    const workspace = createdWorkspace.json() as { workspace: { id: string } };
    const createdSession = await server.inject({ method: "POST", url: `/api/workspaces/${workspace.workspace.id}/sessions`, payload: {} });
    expect(createdSession.statusCode).toBe(200);
    const session = createdSession.json() as { session: { id: string } };

    const address = await server.listen({ host: "127.0.0.1", port: 0 });
    const endpoint = new URL(`/api/workspaces/${workspace.workspace.id}/events`, address);
    endpoint.protocol = "ws:";
    const socket = createSocket(endpoint.toString());
    await waitForOpen(socket);

    const received = nextJsonMessage(socket);
    const removed = await server.inject({ method: "DELETE", url: `/api/workspaces/${workspace.workspace.id}/sessions/${session.session.id}` });
    expect(removed.statusCode).toBe(200);
    expect(removed.json()).toEqual({ removed: true });
    await expect(received).resolves.toEqual({ version: 1, type: "session.deleted", workspaceId: workspace.workspace.id, sessionId: session.session.id });

    const listed = await server.inject({ method: "GET", url: `/api/workspaces/${workspace.workspace.id}/sessions` });
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toEqual({ sessions: [] });
    socket.close();
  });

  it("cleans idle project sessions while keeping the current and busy ones", async () => {
    const server = activeApp();
    const workspacePath = join(jarvisHome, "cleanup-sessions-workspace");
    await mkdir(workspacePath);
    const workspace = (await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath, label: "Cleanup sessions" } })).json<{ workspace: { id: string } }>().workspace;
    const keep = (await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions`, payload: {} })).json<{ session: { id: string } }>().session;
    const idle = (await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions`, payload: {} })).json<{ session: { id: string } }>().session;
    const busy = (await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions`, payload: {} })).json<{ session: { id: string } }>().session;
    const promptSpy = vi.spyOn(AgentSession.prototype, "prompt").mockImplementation(() => new Promise(() => undefined) as never);
    await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions/${busy.id}/prompt`, payload: { text: "keep running", clientRequestId: randomUUID() } });
    await vi.waitFor(() => expect(promptSpy).toHaveBeenCalled());

    const address = await server.listen({ host: "127.0.0.1", port: 0 });
    const endpoint = new URL(`/api/workspaces/${workspace.id}/events`, address);
    endpoint.protocol = "ws:";
    const socket = createSocket(endpoint.toString());
    await waitForOpen(socket);
    const received = nextJsonMessage(socket);

    const cleaned = await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions/cleanup`, payload: { keepSessionId: keep.id } });
    expect(cleaned.statusCode).toBe(200);
    const body = cleaned.json() as { removed: string[]; skipped: Array<{ id: string; reason: string }> };
    expect(body.removed).toEqual([idle.id]);
    expect(body.skipped).toEqual([{ id: busy.id, reason: "busy" }]);
    await expect(received).resolves.toEqual({ version: 1, type: "session.deleted", workspaceId: workspace.id, sessionId: idle.id });

    const listed = await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions` });
    expect(listed.statusCode).toBe(200);
    const remaining = (listed.json() as { sessions: Array<{ id: string }> }).sessions.map((session) => session.id).sort();
    expect(remaining).toEqual([busy.id, keep.id].sort());
    socket.close();
  });

  it("stars a session and skips it during cleanup", async () => {
    const server = activeApp();
    const workspacePath = join(jarvisHome, "starred-sessions-workspace");
    await mkdir(workspacePath);
    const workspace = (await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath, label: "Starred sessions" } })).json<{ workspace: { id: string } }>().workspace;
    const keep = (await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions`, payload: {} })).json<{ session: { id: string } }>().session;
    const starred = (await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions`, payload: {} })).json<{ session: { id: string } }>().session;
    const idle = (await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions`, payload: {} })).json<{ session: { id: string } }>().session;

    const patched = await server.inject({ method: "PATCH", url: `/api/workspaces/${workspace.id}/sessions/${starred.id}`, payload: { starred: true } });
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toMatchObject({ session: { id: starred.id, starred: true } });

    const listed = await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions` });
    expect((listed.json() as { sessions: Array<{ id: string; starred?: boolean }> }).sessions.find((session) => session.id === starred.id)?.starred).toBe(true);

    const cleaned = await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions/cleanup`, payload: { keepSessionId: keep.id } });
    expect(cleaned.statusCode).toBe(200);
    expect(cleaned.json()).toMatchObject({ removed: [idle.id], skipped: [] });

    const remaining = (await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions` })).json() as { sessions: Array<{ id: string; starred?: boolean }> };
    expect(remaining.sessions.map((session) => session.id).sort()).toEqual([keep.id, starred.id].sort());
    expect(remaining.sessions.find((session) => session.id === starred.id)?.starred).toBe(true);
  });

  it("keeps attention-marked sessions during cleanup", async () => {
    const server = activeApp();
    const workspacePath = join(jarvisHome, "cleanup-attention-workspace");
    await mkdir(workspacePath);
    const workspace = (await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } })).json<{ workspace: { id: string } }>().workspace;
    const unread = await writeConversationSession(workspacePath);
    const failed = await writeConversationSession(workspacePath);
    const idle = await writeConversationSession(workspacePath);
    const attentionPath = join(jarvisHome, "agent", "jarvis-session-attention.json");
    await mkdir(dirname(attentionPath), { recursive: true });
    await writeFile(attentionPath, `${JSON.stringify({
      version: 2,
      sessions: {
        [`${workspace.id}:${unread.id}`]: { attentionState: "completed_unread", attentionAt: "2026-08-09T00:00:00.000Z" },
        [`${workspace.id}:${failed.id}`]: { attentionState: "failed", attentionAt: "2026-08-09T00:00:00.000Z" },
      },
    })}\n`);

    const cleaned = await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions/cleanup`, payload: {} });

    expect(cleaned.statusCode).toBe(200);
    expect(cleaned.json()).toEqual({ removed: [idle.id], skipped: [] });
    const sessionPath = (id: string) => join(sessionDir, `2026-08-09T00-00-00-000Z_${id}.jsonl`);
    expect(existsSync(sessionPath(unread.id))).toBe(true);
    expect(existsSync(sessionPath(failed.id))).toBe(true);
    expect(existsSync(sessionPath(idle.id))).toBe(false);
  });

  it("keeps sessions whose background subagents are still running", async () => {
    const server = activeApp();
    const extensionsPath = join(jarvisHome, "agent", "extensions");
    await mkdir(extensionsPath, { recursive: true });
    await writeFile(join(extensionsPath, "cleanup-live-subagent.ts"), `const emit = (pi, thread) => { try { pi.events.emit("pi-subagent:live:v1", { version: 1, thread }); } catch (error) {} };
      export default function (pi) {
        pi.on("session_start", () => {
          setTimeout(() => emit(pi, { path: "/root/scout", type: "scout", task: "keep working", state: "running", status: "Reading", startedAt: Date.now() }), 50);
        });
      }`);
    const workspacePath = join(jarvisHome, "cleanup-subagent-workspace");
    await mkdir(workspacePath);
    const workspace = (await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } })).json<{ workspace: { id: string } }>().workspace;
    const busy = (await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions`, payload: {} })).json<{ session: { id: string } }>().session;
    const idle = await writeConversationSession(workspacePath);

    await vi.waitFor(async () => {
      const sessions = (await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions` })).json<{ sessions: Array<{ id: string; subagentThreads?: unknown[] }> }>();
      expect(sessions.sessions.find((session) => session.id === busy.id)?.subagentThreads).toEqual([expect.objectContaining({ path: "/root/scout", state: "running" })]);
    });

    const cleaned = await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions/cleanup`, payload: {} });

    expect(cleaned.statusCode).toBe(200);
    expect(cleaned.json()).toEqual({ removed: [idle.id], skipped: [{ id: busy.id, reason: "busy" }] });
  });

  it("forwards subagent stop requests to the session extension bus", async () => {
    const server = activeApp();
    const extensionsPath = join(jarvisHome, "agent", "extensions");
    await mkdir(extensionsPath, { recursive: true });
    const requestFile = join(jarvisHome, "subagent-stop-request.json");
    await writeFile(join(extensionsPath, "stop-subagent.ts"), `import { writeFileSync } from "node:fs";
      export default function (pi) {
        pi.events.on("pi-subagent:stop-request:v1", (data) => {
          writeFileSync(${JSON.stringify(requestFile)}, JSON.stringify(data));
        });
      }`);
    const workspacePath = join(jarvisHome, "subagent-stop-workspace");
    await mkdir(workspacePath);
    const workspace = (await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } })).json<{ workspace: { id: string } }>().workspace;
    const session = (await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions`, payload: {} })).json<{ session: { id: string } }>().session;

    const stopped = await server.inject({
      method: "POST",
      url: `/api/workspaces/${workspace.id}/sessions/${session.id}/subagent-threads/stop`,
      payload: { path: "/root/scout" },
    });

    expect(stopped.statusCode).toBe(200);
    expect(stopped.json()).toEqual({ stopRequested: true });
    await vi.waitFor(async () => {
      expect(JSON.parse(await readFile(requestFile, "utf8"))).toEqual({ version: 1, path: "/root/scout" });
    });
  });

  it("cleans idle sessions whose background subagents already finished", async () => {
    const server = activeApp();
    const extensionsPath = join(jarvisHome, "agent", "extensions");
    await mkdir(extensionsPath, { recursive: true });
    await writeFile(join(extensionsPath, "cleanup-finished-subagent.ts"), `const emit = (pi, thread) => { try { pi.events.emit("pi-subagent:live:v1", { version: 1, thread }); } catch (error) {} };
      export default function (pi) {
        pi.on("session_start", () => {
          setTimeout(() => emit(pi, { path: "/root/scout", type: "scout", task: "finished work", state: "running", status: "Reading", startedAt: Date.now() }), 50);
          setTimeout(() => emit(pi, { path: "/root/scout", type: "scout", task: "finished work", state: "completed", status: "Done", elapsedMs: 1200 }), 120);
        });
      }`);
    const workspacePath = join(jarvisHome, "cleanup-finished-subagent-workspace");
    await mkdir(workspacePath);
    const workspace = (await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } })).json<{ workspace: { id: string } }>().workspace;
    const finished = (await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions`, payload: {} })).json<{ session: { id: string } }>().session;

    await vi.waitFor(async () => {
      const sessions = (await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions` })).json<{ sessions: Array<{ id: string; subagentThreads?: unknown[] }> }>();
      expect(sessions.sessions.find((session) => session.id === finished.id)?.subagentThreads).toEqual([expect.objectContaining({ path: "/root/scout", state: "completed" })]);
    });

    const cleaned = await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions/cleanup`, payload: {} });

    expect(cleaned.statusCode).toBe(200);
    expect(cleaned.json()).toEqual({ removed: [finished.id], skipped: [] });
  });

  it("keeps sessions with a pending interaction during cleanup", async () => {
    const server = activeApp();
    const extensionsPath = join(jarvisHome, "agent", "extensions");
    await mkdir(extensionsPath, { recursive: true });
    await writeFile(join(extensionsPath, "cleanup-pending-confirm.ts"), `export default function (pi) {
      pi.on("session_start", async (_event, ctx) => { await ctx.ui.confirm("Confirm cleanup", "Allow this session?"); });
    }`);
    const workspacePath = join(jarvisHome, "cleanup-waiting-workspace");
    await mkdir(workspacePath);
    const workspace = (await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } })).json<{ workspace: { id: string } }>().workspace;
    const waiting = (await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions`, payload: {} })).json<{ session: { id: string } }>().session;
    const idle = await writeConversationSession(workspacePath);
    const runtimeUrl = `/api/workspaces/${workspace.id}/sessions/${waiting.id}/runtime`;

    await vi.waitFor(async () => {
      const runtime = (await server.inject({ method: "GET", url: runtimeUrl })).json<{ extensionUi?: { dialogs: Array<{ request: { method: string } }> } }>();
      expect(runtime.extensionUi?.dialogs).toEqual([expect.objectContaining({ request: expect.objectContaining({ method: "confirm" }) })]);
    });

    const cleaned = await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions/cleanup`, payload: {} });

    expect(cleaned.statusCode).toBe(200);
    expect(cleaned.json()).toEqual({ removed: [idle.id], skipped: [] });
    expect((await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions` })).json()).toMatchObject({
      sessions: expect.arrayContaining([expect.objectContaining({ id: waiting.id, attentionState: "waiting_interaction" })]),
    });
  });

  it("cleans idle sessions without rereading every transcript", async () => {
    const server = activeApp();
    const workspacePath = join(jarvisHome, "cleanup-scan-workspace");
    await mkdir(workspacePath);
    const workspace = (await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath, label: "Cleanup scan" } })).json<{ workspace: { id: string } }>().workspace;
    const keep = await writeConversationSession(workspacePath);
    const idleA = await writeConversationSession(workspacePath);
    const idleB = await writeConversationSession(workspacePath);
    const listSpy = vi.spyOn(SessionManager, "list");

    const cleaned = await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions/cleanup`, payload: { keepSessionId: keep.id } });
    expect(cleaned.statusCode).toBe(200);
    expect(listSpy).not.toHaveBeenCalled();
    expect((cleaned.json() as { removed: string[] }).removed.sort()).toEqual([idleA.id, idleB.id].sort());

    const remaining = (await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions` })).json() as { sessions: Array<{ id: string }> };
    expect(remaining.sessions.map((session) => session.id)).toEqual([keep.id]);
  });

  it("serves tool images from an opened session without inlining bytes in the timeline", async () => {
    const server = activeApp();
    const workspacePath = join(jarvisHome, "tool-image-workspace");
    await mkdir(workspacePath);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const imageData = png.toString("base64");
    const workspace = (await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } })).json<{ workspace: { id: string } }>().workspace;
    const source = await writeToolImageSession(workspacePath, imageData);
    const closed = await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions/${source.id}/media/${source.toolId}/0` });
    expect(closed.statusCode).toBe(404);

    const timeline = await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions/${source.id}/timeline` });
    expect(timeline.statusCode).toBe(200);
    const items = (timeline.json() as { items: Array<{ kind: string; id: string; images?: Array<{ mimeType: string; data?: string; url?: string }> }> }).items;
    const tool = items.find((item) => item.kind === "tool" && item.id === source.toolId);
    expect(tool?.images).toEqual([{ mimeType: "image/png", url: `/api/workspaces/${workspace.id}/sessions/${source.id}/media/${source.toolId}/0` }]);
    expect(JSON.stringify(timeline.json())).not.toContain(imageData);

    const media = await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions/${source.id}/media/${source.toolId}/0` });
    expect(media.statusCode).toBe(200);
    expect(media.headers["content-type"]).toContain("image/png");
    expect(media.rawPayload).toEqual(png);

    const runtime = await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions/${source.id}/runtime` });
    expect(runtime.statusCode).toBe(200);
    expect(JSON.stringify(runtime.json())).not.toContain(imageData);

    const missing = await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions/${source.id}/media/${source.toolId}/9` });
    expect(missing.statusCode).toBe(404);

    const [opened, raced] = await Promise.all([
      server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions/${source.id}/timeline` }),
      server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions/${source.id}/media/${source.toolId}/0` }),
    ]);
    expect(opened.statusCode).toBe(200);
    expect(raced.statusCode).toBe(200);
    expect(raced.rawPayload).toEqual(png);
    expect(media.headers["x-content-type-options"]).toBe("nosniff");
    expect(media.headers["cache-control"]).toBe("private, max-age=3600");
  });

  it("requires login for tool image media after a password is set", async () => {
    const server = activeApp();
    const workspacePath = join(jarvisHome, "tool-image-auth-workspace");
    await mkdir(workspacePath);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const workspace = (await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } })).json<{ workspace: { id: string } }>().workspace;
    const source = await writeToolImageSession(workspacePath, png.toString("base64"));
    expect((await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions/${source.id}/timeline` })).statusCode).toBe(200);

    const configured = await server.inject({ method: "PUT", url: "/api/auth/password", payload: { newPassword: "jarvis-long-password" } });
    expect(configured.statusCode).toBe(200);
    const cookie = sessionCookie(configured);
    const blocked = await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions/${source.id}/media/${source.toolId}/0` });
    expect(blocked.statusCode).toBe(401);
    const allowed = await server.inject({
      method: "GET",
      url: `/api/workspaces/${workspace.id}/sessions/${source.id}/media/${source.toolId}/0`,
      headers: { cookie },
    });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.rawPayload).toEqual(png);
  });

  it("serves tool images whose ids need path encoding", async () => {
    const server = activeApp();
    const workspacePath = join(jarvisHome, "tool-image-encoded-workspace");
    await mkdir(workspacePath);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const toolId = "call:read/image";
    const workspace = (await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } })).json<{ workspace: { id: string } }>().workspace;
    const source = await writeToolImageSession(workspacePath, png.toString("base64"), toolId);
    const timeline = await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions/${source.id}/timeline` });
    expect(timeline.statusCode).toBe(200);
    const items = (timeline.json() as { items: Array<{ kind: string; id: string; images?: Array<{ url?: string }> }> }).items;
    const tool = items.find((item) => item.kind === "tool" && item.id === toolId);
    const url = tool?.images?.[0]?.url;
    expect(url).toBe(`/api/workspaces/${workspace.id}/sessions/${source.id}/media/${encodeURIComponent(toolId)}/0`);
    const media = await server.inject({ method: "GET", url: url ?? "" });
    expect(media.statusCode).toBe(200);
    expect(media.rawPayload).toEqual(png);
  });

  it("forks user and assistant message history into independent sessions", async () => {
    const server = activeApp();
    const workspacePath = join(jarvisHome, "fork-workspace");
    await mkdir(workspacePath);
    const workspace = (await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } })).json<{ workspace: { id: string } }>().workspace;
    const source = await writeConversationSession(workspacePath);
    const baseUrl = `/api/workspaces/${workspace.id}/sessions/${source.id}`;

    const forkAtUser = await server.inject({ method: "POST", url: `${baseUrl}/fork`, payload: { messageId: source.user2 } });
    const forkAtAssistant = await server.inject({ method: "POST", url: `${baseUrl}/fork`, payload: { messageId: source.assistant1 } });
    expect(forkAtUser.statusCode).toBe(200);
    expect(forkAtAssistant.statusCode).toBe(200);
    const userFork = forkAtUser.json<{ session: { id: string } }>().session;
    const assistantFork = forkAtAssistant.json<{ session: { id: string } }>().session;
    expect(userFork.id).not.toBe(source.id);
    expect(assistantFork.id).not.toBe(source.id);

    const userHistory = (await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions/${userFork.id}/timeline` })).json<{ items: Array<{ id: string }> }>();
    const assistantHistory = (await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions/${assistantFork.id}/timeline` })).json<{ items: Array<{ id: string }> }>();
    expect(userHistory.items.map((item) => item.id)).toEqual([source.user1, source.assistant1, source.user2]);
    expect(assistantHistory.items.map((item) => item.id)).toEqual([source.user1, source.assistant1]);
  });

  it("forks all messages when messageId is omitted on an idle session", async () => {
    const server = activeApp();
    const workspacePath = join(jarvisHome, "fork-omitted-workspace");
    await mkdir(workspacePath);
    const workspace = (await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } })).json<{ workspace: { id: string } }>().workspace;
    const source = await writeConversationSession(workspacePath);
    const baseUrl = `/api/workspaces/${workspace.id}/sessions/${source.id}`;

    const forked = await server.inject({ method: "POST", url: `${baseUrl}/fork`, payload: {} });
    expect(forked.statusCode).toBe(200);
    const session = forked.json<{ session: { id: string } }>().session;
    expect(session.id).not.toBe(source.id);
    const history = (await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions/${session.id}/timeline` })).json<{ items: Array<{ id: string }> }>();
    expect(history.items.map((item) => item.id)).toEqual([source.user1, source.assistant1, source.user2, source.assistant2]);
  });

  it("session-level fork while running stops at the last settled turn", async () => {
    const server = activeApp();
    const workspacePath = join(jarvisHome, "fork-running-omitted-workspace");
    await mkdir(workspacePath);
    const workspace = (await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } })).json<{ workspace: { id: string } }>().workspace;
    const source = await writeConversationSession(workspacePath);
    const baseUrl = `/api/workspaces/${workspace.id}/sessions/${source.id}`;
    // 模拟真实运行：prompt 挂起，但用户消息已追加到分支（正在输出中的这一轮）。
    vi.spyOn(AgentSession.prototype, "prompt").mockImplementation(function (this: AgentSession, text: string) {
      this.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
      return new Promise(() => undefined) as never;
    });
    await server.inject({ method: "POST", url: `${baseUrl}/prompt`, payload: { text: "Keep running", clientRequestId: randomUUID() } });

    const forked = await server.inject({ method: "POST", url: `${baseUrl}/fork`, payload: {} });
    expect(forked.statusCode).toBe(200);
    const session = forked.json<{ session: { id: string } }>().session;
    const history = (await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions/${session.id}/timeline` })).json<{ items: Array<{ id: string }> }>();
    // 正在输出的 user 消息不进分支：只到上一条（assistant2）。
    expect(history.items.map((item) => item.id)).toEqual([source.user1, source.assistant1, source.user2, source.assistant2]);
  });

  it("edits only a user message, truncates the visible tail, and publishes a rewrite", async () => {
    const server = activeApp();
    const workspacePath = join(jarvisHome, "edit-workspace");
    await mkdir(workspacePath);
    const workspace = (await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } })).json<{ workspace: { id: string } }>().workspace;
    const source = await writeConversationSession(workspacePath);
    const baseUrl = `/api/workspaces/${workspace.id}/sessions/${source.id}`;

    const invalid = await server.inject({ method: "POST", url: `${baseUrl}/edit-and-resend`, payload: { messageId: source.assistant1, text: "No", clientRequestId: randomUUID() } });
    expect(invalid.statusCode).toBe(404);
    expect(invalid.json()).toMatchObject({ error: { code: "MESSAGE_NOT_FOUND" } });

    const address = await server.listen({ host: "127.0.0.1", port: 0 });
    const endpoint = new URL(`${baseUrl}/events`, address);
    endpoint.protocol = "ws:";
    const socket = createSocket(endpoint.toString());
    await waitForOpen(socket);
    const promptSpy = vi.spyOn(AgentSession.prototype, "prompt").mockImplementation(() => new Promise(() => undefined) as never);

    const rewritten = nextJsonMessage(socket);
    const response = await server.inject({ method: "POST", url: `${baseUrl}/edit-and-resend`, payload: { messageId: source.user2, text: "Edited question", clientRequestId: randomUUID() } });
    expect(response.statusCode).toBe(200);
    await vi.waitFor(() => expect(promptSpy).toHaveBeenCalledWith("Edited question", expect.objectContaining({ source: "rpc" })));
    await expect(rewritten).resolves.toMatchObject({ type: "session.rewritten", sessionId: source.id, payload: { items: [{ id: source.user1 }, { id: source.assistant1 }], status: { runState: "idle" } } });

    const timeline = (await server.inject({ method: "GET", url: `${baseUrl}/timeline` })).json<{ items: Array<{ id: string }> }>();
    expect(timeline.items.map((item) => item.id)).toEqual([source.user1, source.assistant1]);
    socket.close();
  });

  it("keeps the model and thinking level selected before an edit-and-resend", async () => {
    const agentDir = join(jarvisHome, "agent");
    await mkdir(agentDir, { recursive: true });
    await writeFile(join(agentDir, "models.json"), JSON.stringify({
      providers: {
        "test-a": { baseUrl: "http://localhost:1/v1", api: "openai-completions", apiKey: "test-key", models: [{ id: "alpha", reasoning: true }] },
        "test-b": { baseUrl: "http://localhost:1/v1", api: "openai-completions", apiKey: "test-key", models: [{ id: "beta", reasoning: true }] },
      },
    }));
    const server = activeApp();
    const workspacePath = join(jarvisHome, "edit-model-workspace");
    await mkdir(workspacePath);
    const workspace = (await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } })).json<{ workspace: { id: string } }>().workspace;
    const source = await writeConversationSession(workspacePath, { provider: "test-a", id: "alpha" });
    const baseUrl = `/api/workspaces/${workspace.id}/sessions/${source.id}`;

    const switched = await server.inject({ method: "PUT", url: `${baseUrl}/model`, payload: { provider: "test-b", modelId: "beta" } });
    expect(switched.statusCode).toBe(200);
    const thinking = await server.inject({ method: "PUT", url: `${baseUrl}/thinking`, payload: { level: "high" } });
    expect(thinking.statusCode).toBe(200);
    expect(thinking.json()).toMatchObject({ thinking: { current: "high" } });

    let seen: { provider?: string; id?: string; thinking?: string } | undefined;
    vi.spyOn(AgentSession.prototype, "prompt").mockImplementation(function (this: AgentSession) {
      seen = { provider: this.model?.provider, id: this.model?.id, thinking: this.thinkingLevel };
      return new Promise(() => undefined) as never;
    });

    const response = await server.inject({ method: "POST", url: `${baseUrl}/edit-and-resend`, payload: { messageId: source.user2, text: "Edited question", clientRequestId: randomUUID() } });
    expect(response.statusCode).toBe(200);
    await vi.waitFor(() => expect(seen).toEqual({ provider: "test-b", id: "beta", thinking: "high" }));

    const runtime = await server.inject({ method: "GET", url: `${baseUrl}/runtime` });
    expect(runtime.json()).toMatchObject({ model: { current: { provider: "test-b", id: "beta" } }, thinking: { current: "high" } });
  });

  it("serializes concurrent rewrites and runs extension shutdown before replacement", async () => {
    const server = activeApp();
    const extensionsPath = join(jarvisHome, "agent", "extensions");
    await mkdir(extensionsPath, { recursive: true });
    const logPath = join(jarvisHome, "extension-lifecycle.log");
    await writeFile(join(extensionsPath, "lifecycle-log.ts"), `import { appendFileSync } from "node:fs";
      const logPath = ${JSON.stringify(logPath)};
      export default function (pi) {
        pi.on("session_start", async (event) => { appendFileSync(logPath, "start:" + event.reason + "\\n"); });
        pi.on("session_shutdown", async (event, ctx) => {
          ctx.ui.setStatus("lifecycle", "closing");
          appendFileSync(logPath, "shutdown:" + event.reason + "\\n");
        });
      }`);
    const workspacePath = join(jarvisHome, "edit-lifecycle-workspace");
    await mkdir(workspacePath);
    const workspace = (await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } })).json<{ workspace: { id: string } }>().workspace;
    const source = await writeConversationSession(workspacePath);
    const baseUrl = `/api/workspaces/${workspace.id}/sessions/${source.id}`;
    vi.spyOn(AgentSession.prototype, "prompt").mockImplementation(() => new Promise(() => undefined) as never);

    const [first, second] = await Promise.all([
      server.inject({ method: "POST", url: `${baseUrl}/edit-and-resend`, payload: { messageId: source.user2, text: "First edit", clientRequestId: randomUUID() } }),
      server.inject({ method: "POST", url: `${baseUrl}/edit-and-resend`, payload: { messageId: source.user2, text: "Second edit", clientRequestId: randomUUID() } }),
    ]);
    expect([first.statusCode, second.statusCode].sort()).toEqual([200, 409]);
    await vi.waitFor(async () => {
      await expect(readFile(logPath, "utf8")).resolves.toContain("shutdown:resume\n");
    });
    const lifecycle = await readFile(logPath, "utf8");
    expect(lifecycle.indexOf("shutdown:resume\n")).toBeGreaterThan(lifecycle.indexOf("start:"));
    expect(lifecycle.match(/shutdown:resume\n/g)).toHaveLength(1);
  });

  it("keeps the originating run active through an extension compaction handoff and continuation", async () => {
    const server = activeApp();
    const workspacePath = join(jarvisHome, "compaction-handoff-workspace");
    await mkdir(workspacePath);
    const workspace = (await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } })).json<{ workspace: { id: string } }>().workspace;
    let listener: ((event: { type: string; [key: string]: unknown }) => void) | undefined;
    vi.spyOn(AgentSession.prototype, "subscribe").mockImplementation((callback) => {
      listener = callback as unknown as typeof listener;
      return () => undefined;
    });
    vi.spyOn(AgentSession.prototype, "prompt").mockImplementation(() => new Promise(() => undefined) as never);
    const session = (await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions`, payload: {} })).json<{ session: { id: string } }>().session;
    const sessionUrl = `/api/workspaces/${workspace.id}/sessions/${session.id}`;

    const accepted = (await server.inject({ method: "POST", url: `${sessionUrl}/prompt`, payload: { text: "Continue this task", clientRequestId: randomUUID() } })).json<{ runId: string }>();
    await vi.waitFor(() => expect(listener).toBeDefined());
    listener?.({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "This operation was aborted" } });
    listener?.({ type: "agent_settled" });
    listener?.({ type: "compaction_start", reason: "manual" });

    const compacting = (await server.inject({ method: "GET", url: `${sessionUrl}/runtime` })).json<{ status: { runState: string; activeRun?: { id: string }; compacting?: unknown } }>();
    expect(compacting.status).toMatchObject({ runState: "running", activeRun: { id: accepted.runId }, compacting: { reason: "manual" } });

    listener?.({ type: "compaction_end", reason: "manual", result: { summary: "summary" }, aborted: false, willRetry: false });
    listener?.({ type: "agent_start" });
    const continuing = (await server.inject({ method: "GET", url: `${sessionUrl}/runtime` })).json<{ status: { runState: string; activeRun?: { id: string } } }>();
    expect(continuing.status).toMatchObject({ runState: "running", activeRun: { id: accepted.runId } });

    listener?.({ type: "message_end", message: { role: "assistant", content: [], stopReason: "stop" } });
    listener?.({ type: "agent_settled" });
    await vi.waitFor(async () => {
      const settled = (await server.inject({ method: "GET", url: `${sessionUrl}/runtime` })).json<{ status: { runState: string; lastError?: unknown } }>();
      expect(settled.status).toMatchObject({ runState: "idle" });
      expect(settled.status.lastError).toBeUndefined();
    });
  });

  it("clears the retrying status as soon as the retried attempt starts", async () => {
    const server = activeApp();
    const workspacePath = join(jarvisHome, "retry-attempt-workspace");
    await mkdir(workspacePath);
    const workspace = (await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } })).json<{ workspace: { id: string } }>().workspace;
    let listener: ((event: { type: string; [key: string]: unknown }) => void) | undefined;
    vi.spyOn(AgentSession.prototype, "subscribe").mockImplementation((callback) => {
      listener = callback as unknown as typeof listener;
      return () => undefined;
    });
    vi.spyOn(AgentSession.prototype, "prompt").mockImplementation(() => new Promise(() => undefined) as never);
    const session = (await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions`, payload: {} })).json<{ session: { id: string } }>().session;
    const sessionUrl = `/api/workspaces/${workspace.id}/sessions/${session.id}`;
    const statusUrl = `${sessionUrl}/runtime`;

    const accepted = (await server.inject({ method: "POST", url: `${sessionUrl}/prompt`, payload: { text: "Keep going", clientRequestId: randomUUID() } })).json<{ runId: string }>();
    await vi.waitFor(() => expect(listener).toBeDefined());
    listener?.({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "HTTP 503: model-group route failed" } });
    listener?.({ type: "auto_retry_start", attempt: 1, maxAttempts: 8, delayMs: 1_000, errorMessage: "HTTP 503: model-group route failed" });

    const waiting = (await server.inject({ method: "GET", url: statusUrl })).json<{ status: { runState: string; retrying?: unknown } }>();
    expect(waiting.status).toMatchObject({ runState: "running", activeRun: { id: accepted.runId }, retrying: { attempt: 1, maxAttempts: 8 } });

    // 退避结束、重试请求重新开始：Pi 的 auto_retry_end 要等这次尝试成功才发，
    // 所以 agent_start 必须自己撤掉 retrying，否则会一边流式思考一边显示“正在重试”。
    listener?.({ type: "agent_start" });
    const streaming = (await server.inject({ method: "GET", url: statusUrl })).json<{ status: { runState: string; retrying?: unknown } }>();
    expect(streaming.status).toMatchObject({ runState: "running", activeRun: { id: accepted.runId } });
    expect(streaming.status.retrying).toBeUndefined();

    // 重试成功后仍按原路径收尾。
    listener?.({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" } });
    listener?.({ type: "auto_retry_end", success: true, attempt: 1 });
    listener?.({ type: "agent_settled" });
    await vi.waitFor(async () => {
      const settled = (await server.inject({ method: "GET", url: statusUrl })).json<{ status: { runState: string; lastError?: unknown } }>();
      expect(settled.status).toMatchObject({ runState: "idle" });
      expect(settled.status.lastError).toBeUndefined();
    });
  });

  it("settles a stopped run when Pi abort never resolves", async () => {
    const server = activeApp();
    const workspacePath = join(jarvisHome, "abort-timeout-workspace");
    await mkdir(workspacePath);
    const workspace = (await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } })).json<{ workspace: { id: string } }>().workspace;
    vi.spyOn(AgentSession.prototype, "prompt").mockImplementation(() => new Promise(() => undefined) as never);
    vi.spyOn(AgentSession.prototype, "abort").mockImplementation(() => new Promise(() => undefined) as never);
    const session = (await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions`, payload: {} })).json<{ session: { id: string } }>().session;
    const sessionUrl = `/api/workspaces/${workspace.id}/sessions/${session.id}`;
    const accepted = (await server.inject({ method: "POST", url: `${sessionUrl}/prompt`, payload: { text: "Keep running", clientRequestId: randomUUID() } })).json<{ runId: string }>();

    vi.useFakeTimers();
    const stopping = server.inject({ method: "POST", url: `${sessionUrl}/abort`, payload: { runId: accepted.runId } });
    await vi.advanceTimersByTimeAsync(8_000);
    const response = await stopping;
    expect(response.statusCode).toBe(200);
    const runtime = (await server.inject({ method: "GET", url: `${sessionUrl}/runtime` })).json<{ status: { runState: string; activeRun?: unknown } }>();
    expect(runtime.status).toMatchObject({ runState: "idle" });
    expect(runtime.status.activeRun).toBeUndefined();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("allows Fork while the session is running but still rejects edit", async () => {
    const server = activeApp();
    const workspacePath = join(jarvisHome, "message-action-busy-workspace");
    await mkdir(workspacePath);
    const workspace = (await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } })).json<{ workspace: { id: string } }>().workspace;
    const source = await writeConversationSession(workspacePath);
    const baseUrl = `/api/workspaces/${workspace.id}/sessions/${source.id}`;
    vi.spyOn(AgentSession.prototype, "prompt").mockImplementation(() => new Promise(() => undefined) as never);
    await server.inject({ method: "POST", url: `${baseUrl}/prompt`, payload: { text: "Keep running", clientRequestId: randomUUID() } });

    const fork = await server.inject({ method: "POST", url: `${baseUrl}/fork`, payload: { messageId: source.user1 } });
    expect(fork.statusCode).toBe(200);
    const forked = fork.json<{ session: { id: string } }>().session;
    expect(forked.id).not.toBe(source.id);
    const history = (await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions/${forked.id}/timeline` })).json<{ items: Array<{ id: string }> }>();
    expect(history.items.map((item) => item.id)).toEqual([source.user1]);

    const edit = await server.inject({ method: "POST", url: `${baseUrl}/edit-and-resend`, payload: { messageId: source.user1, text: "Edited", clientRequestId: randomUUID() } });
    expect(edit.statusCode).toBe(409);
    expect(edit.json()).toMatchObject({ error: { code: "SESSION_BUSY" } });
  });

  it("delivers a workspace event through the standard WebSocket endpoint", async () => {
    const server = activeApp();
    const listed = await server.inject({ method: "GET", url: "/api/workspaces" });
    const workspaces = listed.json() as { workspaces: Array<{ id: string }> };
    const workspace = workspaces.workspaces[0];
    if (workspace === undefined) throw new Error("Expected default workspace");

    const address = await server.listen({ host: "127.0.0.1", port: 0 });
    const endpoint = new URL(`/api/workspaces/${workspace.id}/events`, address);
    endpoint.protocol = "ws:";
    const socket = createSocket(endpoint.toString());
    await waitForOpen(socket);

    const expected = {
      version: 1 as const,
      type: "session.updated" as const,
      workspaceId: workspace.id,
      session: {
        id: "5f6c305e-d51a-447f-a62a-d0f4835c946f",
        workspaceId: workspace.id,
        name: null,
        preview: "Test event",
        createdAt: "2026-08-09T00:00:00.000Z",
        updatedAt: "2026-08-09T00:00:00.000Z",
        runState: "idle" as const,
      },
    };
    const received = nextJsonMessage(socket);
    server.jarvis.events.publishWorkspace(workspace.id, expected);

    await expect(received).resolves.toEqual(expected);
    socket.close();
  });

  it("starts a bash run for !cmd and streams output deltas to the session socket", async () => {
    const server = activeApp();
    const workspacePath = join(jarvisHome, "bash-workspace");
    await mkdir(workspacePath);
    const workspace = (await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } })).json<{ workspace: { id: string } }>().workspace;
    const session = (await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions`, payload: {} })).json<{ session: { id: string } }>().session;
    const bashSpy = vi.spyOn(AgentSession.prototype, "executeBash").mockImplementation(async (command, onChunk) => {
      onChunk?.(`ran ${command}`);
      return { output: `ran ${command}`, exitCode: 0, cancelled: false, truncated: false } as never;
    });
    const requestId = randomUUID();
    const url = `/api/workspaces/${workspace.id}/sessions/${session.id}/bash`;

    const response = await server.inject({ method: "POST", url, payload: { command: "echo hi", excludeFromContext: true, clientRequestId: requestId } });
    expect(response.statusCode).toBe(200);
    const accepted = response.json() as { accepted: boolean; runId: string };
    expect(accepted.accepted).toBe(true);
    await vi.waitFor(() => expect(bashSpy).toHaveBeenCalledWith("echo hi", expect.any(Function), expect.objectContaining({ excludeFromContext: true })));

    const replay = await server.inject({ method: "POST", url, payload: { command: "echo hi", excludeFromContext: true, clientRequestId: requestId } });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual(accepted);
    expect(bashSpy).toHaveBeenCalledTimes(1);
  });

  it("manages background tasks through workspace-scoped routes and stops them before workspace removal", async () => {
    const server = activeApp();
    const workspacePath = join(jarvisHome, "background-task-workspace");
    await mkdir(workspacePath);
    const workspace = (await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } })).json<{ workspace: { id: string } }>().workspace;
    const baseUrl = `/api/workspaces/${workspace.id}/background-tasks`;
    const command = `node -e ${JSON.stringify("console.log('api-background-task'); setInterval(function () {}, 1000)")}`;

    const started = await server.inject({ method: "POST", url: baseUrl, payload: { command } });
    expect(started.statusCode).toBe(200);
    const task = started.json<{ task: { id: string; state: string } }>().task;
    expect(task.state).toBe("running");

    const listed = await server.inject({ method: "GET", url: baseUrl });
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toMatchObject({ tasks: [{ id: task.id, state: "running" }] });

    await vi.waitFor(async () => {
      const logs = await server.inject({ method: "GET", url: `${baseUrl}/${task.id}/logs` });
      expect(logs.statusCode).toBe(200);
      expect(logs.json()).toMatchObject({ task: { id: task.id }, output: expect.stringContaining("api-background-task") });
    });

    const restarted = await server.inject({ method: "POST", url: `${baseUrl}/${task.id}/restart`, payload: {} });
    expect(restarted.statusCode).toBe(200);
    expect(restarted.json()).toMatchObject({ task: { id: task.id, state: "running" } });

    const stopped = await server.inject({ method: "POST", url: `${baseUrl}/${task.id}/stop`, payload: {} });
    expect(stopped.statusCode).toBe(200);
    expect(stopped.json()).toMatchObject({ task: { id: task.id, state: "stopped" } });

    const resumed = await server.inject({ method: "POST", url: baseUrl, payload: { command } });
    expect(resumed.statusCode).toBe(200);
    const removed = await server.inject({ method: "DELETE", url: `/api/workspaces/${workspace.id}` });
    expect(removed.statusCode).toBe(200);
    expect(removed.json()).toEqual({ removed: true });
  });

  it("restores task starts when workspace session cleanup fails", async () => {
    const server = activeApp();
    const workspacePath = join(jarvisHome, "background-task-removal-failure-workspace");
    await mkdir(workspacePath);
    const workspace = (await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } })).json<{ workspace: { id: string } }>().workspace;
    const disposeSpy = vi.spyOn(server.jarvis.sessions, "disposeWorkspace").mockRejectedValueOnce(new Error("session cleanup failed"));

    const failed = await server.inject({ method: "DELETE", url: `/api/workspaces/${workspace.id}` });
    expect(failed.statusCode).toBe(500);
    expect(disposeSpy).toHaveBeenCalledWith(workspace.id);

    const started = await server.inject({
      method: "POST",
      url: `/api/workspaces/${workspace.id}/background-tasks`,
      payload: { command: `node -e ${JSON.stringify("setInterval(function () {}, 1000)")}` },
    });
    expect(started.statusCode).toBe(200);
  });

  it("registers and executes background tasks only for writable Pi sessions", async () => {
    const server = activeApp();
    const workspacePath = join(jarvisHome, "background-task-tool-workspace");
    await mkdir(workspacePath);
    const workspace = (await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } })).json<{ workspace: { id: string } }>().workspace;
    const created = (await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions`, payload: {} })).json<{ session: { id: string } }>().session;
    await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions/${created.id}/runtime` });

    const active = (server.jarvis.sessions as unknown as { active: Map<string, { session: AgentSession }> }).active.get(`${workspace.id}:${created.id}`);
    const definition = active?.session.getToolDefinition("background_task");
    expect(definition?.name).toBe("background_task");
    expect(active?.session.getActiveToolNames()).toContain("background_task");
    if (definition === undefined) throw new Error("Expected background_task definition");
    const execute = definition.execute as unknown as (toolCallId: string, input: Record<string, unknown>) => Promise<{ details?: unknown }>;
    const result = await execute("background-task-test", { action: "start", command: `node -e ${JSON.stringify("setInterval(function () {}, 1000)")}` });
    expect(result).toHaveProperty("details", undefined);
    const task = server.jarvis.backgroundTasks.list(workspace.id)[0];
    if (task === undefined) throw new Error("Expected background task");
    await execute("background-task-stop", { action: "stop", taskId: task.id });
    expect(server.jarvis.backgroundTasks.list(workspace.id)[0]).toMatchObject({ id: task.id, state: "stopped" });

    const side = (await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions/${created.id}/side-chat` })).json<{ session: { id: string } }>().session;
    await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions/${side.id}/runtime` });
    const sideActive = (server.jarvis.sessions as unknown as { active: Map<string, { session: AgentSession }> }).active.get(`${workspace.id}:${side.id}`);
    expect(sideActive?.session.getToolDefinition("background_task")).toBeUndefined();
    expect(sideActive?.session.getActiveToolNames()).not.toContain("background_task");
  });

  it("rejects an empty bash command and a bash command while a run is active", async () => {
    const server = activeApp();
    const workspacePath = join(jarvisHome, "bash-validation-workspace");
    await mkdir(workspacePath);
    const workspace = (await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } })).json<{ workspace: { id: string } }>().workspace;
    const session = (await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions`, payload: {} })).json<{ session: { id: string } }>().session;
    const url = `/api/workspaces/${workspace.id}/sessions/${session.id}/bash`;

    const empty = await server.inject({ method: "POST", url, payload: { command: "   ", excludeFromContext: false, clientRequestId: randomUUID() } });
    expect(empty.statusCode).toBe(400);
    expect(empty.json()).toMatchObject({ error: { code: "COMMAND_EMPTY" } });

    const promptSpy = vi.spyOn(AgentSession.prototype, "prompt").mockImplementation(() => new Promise(() => undefined) as never);
    await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions/${session.id}/prompt`, payload: { text: "keep running", clientRequestId: randomUUID() } });
    await vi.waitFor(() => expect(promptSpy).toHaveBeenCalled());

    const busy = await server.inject({ method: "POST", url, payload: { command: "echo busy", excludeFromContext: false, clientRequestId: randomUUID() } });
    expect(busy.statusCode).toBe(409);
    expect(busy.json()).toMatchObject({ error: { code: "SESSION_BUSY" } });
  });
});

describe("extension UI endpoint", () => {
  it("publishes session_start dialogs and retains them in the runtime snapshot", async () => {
    const server = activeApp();
    const extensionsPath = join(jarvisHome, "agent", "extensions");
    await mkdir(extensionsPath, { recursive: true });
    await writeFile(join(extensionsPath, "startup-confirm.ts"), `export default function (pi) {
      pi.on("session_start", async (_event, ctx) => { await ctx.ui.confirm("Confirm startup", "Allow this session?"); });
    }`);
    const workspacePath = join(jarvisHome, "extension-ui-startup-workspace");
    await mkdir(workspacePath);
    const workspace = (await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } })).json<{ workspace: { id: string } }>().workspace;
    const session = (await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions`, payload: {} })).json<{ session: { id: string } }>().session;
    const runtimeUrl = `/api/workspaces/${workspace.id}/sessions/${session.id}/runtime`;

    await vi.waitFor(async () => {
      const runtime = (await server.inject({ method: "GET", url: runtimeUrl })).json<{ extensionUi?: { dialogs: Array<{ request: { id: string; method: string; title: string } }> } }>();
      expect(runtime.extensionUi?.dialogs).toEqual([expect.objectContaining({ request: expect.objectContaining({ method: "confirm", title: "Confirm startup" }) })]);
    });
    const runtime = (await server.inject({ method: "GET", url: runtimeUrl })).json<{ extensionUi: { dialogs: Array<{ request: { id: string } }> } }>();
    const response = await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions/${session.id}/extension-ui`, payload: { id: runtime.extensionUi.dialogs[0]!.request.id, confirmed: false } });
    expect(response.statusCode).toBe(200);
  });

  it("resolves a pending extension UI request and rejects unknown ids", async () => {
    const server = activeApp();
    const workspacePath = join(jarvisHome, "extension-ui-workspace");
    await mkdir(workspacePath);
    const workspace = (await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } })).json<{ workspace: { id: string } }>().workspace;
    const session = (await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions`, payload: {} })).json<{ session: { id: string } }>().session;
    const url = `/api/workspaces/${workspace.id}/sessions/${session.id}/extension-ui`;
    const unknown = await server.inject({ method: "POST", url, payload: { id: randomUUID(), value: "x" } });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toMatchObject({ error: { code: "UI_REQUEST_NOT_FOUND" } });

    const invalid = await server.inject({ method: "POST", url, payload: { id: "not-a-uuid", value: "x" } });
    expect(invalid.statusCode).toBe(400);
  });

  it("rejects responses for cancelled-while-confirming shapes", async () => {
    const server = activeApp();
    const workspacePath = join(jarvisHome, "extension-ui-workspace-2");
    await mkdir(workspacePath);
    const workspace = (await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } })).json<{ workspace: { id: string } }>().workspace;
    const session = (await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions`, payload: {} })).json<{ session: { id: string } }>().session;
    const url = `/api/workspaces/${workspace.id}/sessions/${session.id}/extension-ui`;
    const response = await server.inject({ method: "POST", url, payload: { id: randomUUID(), cancelled: true, value: "both" } });
    expect(response.statusCode).toBe(404); // 未知 id（没有任何 pending 请求）
  });
});

type QueueTestImage = { mimeType: string; data: string };
type QueueTestMessage = { id: string; kind: "steer" | "followUp"; text: string; createdAt: string; images?: QueueTestImage[] };
type QueueTestSnapshot = { steering: QueueTestMessage[]; followUp: QueueTestMessage[] };
const queueImageA = { mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRkYAAAAASUVORK5CYII=" };
const queueImageB = { mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL/nwAAAABJRU5ErkJggg==" };
const queueImageC = { mimeType: "image/gif", data: "R0lGODlhAQABAAD/ACwAAAAAAQABAAACAUwAOw==" };

async function startQueueTestSession(name: string) {
  const server = activeApp();
  const workspacePath = join(jarvisHome, name);
  await mkdir(workspacePath);
  const workspace = (await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: workspacePath } })).json<{ workspace: { id: string } }>().workspace;
  const session = (await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions`, payload: {} })).json<{ session: { id: string } }>().session;
  const url = `/api/workspaces/${workspace.id}/sessions/${session.id}`;
  let releasePrompt: (() => void) | undefined;
  let agent: AgentSession["agent"] | undefined;
  const promptSpy = vi.spyOn(AgentSession.prototype, "prompt").mockImplementation(function (this: AgentSession) {
    agent = this.agent;
    return new Promise<void>((resolve) => { releasePrompt = resolve; });
  });
  const response = await server.inject({ method: "POST", url: `${url}/prompt`, payload: { text: "Keep running", clientRequestId: randomUUID() } });
  expect(response.statusCode).toBe(200);
  const { runId } = response.json<{ runId: string }>();
  await vi.waitFor(() => expect(promptSpy).toHaveBeenCalled());
  if (agent === undefined) throw new Error("Expected an active AgentSession");
  return { server, url, runId, agent, releasePrompt: () => releasePrompt?.() };
}

async function sendQueueTestPrompt(url: string, text: string, images?: QueueTestImage[], behavior?: "steer" | "followUp") {
  const response = await activeApp().inject({ method: "POST", url: `${url}/prompt`, payload: { text, clientRequestId: randomUUID(), ...(images === undefined ? {} : { images }), ...(behavior === undefined ? {} : { behavior }) } });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({ accepted: true, queued: true, behavior: behavior ?? "followUp" });
}

async function queueTestSnapshot(url: string): Promise<QueueTestSnapshot> {
  const response = await activeApp().inject({ method: "GET", url: `${url}/runtime` });
  expect(response.statusCode).toBe(200);
  return response.json<{ queue: QueueTestSnapshot }>().queue;
}

describe("message queue", () => {
  it("queues full image messages as follow-up by default and as steering when requested", async () => {
    const { url, agent } = await startQueueTestSession("queue-steer-workspace");
    agent.steeringMode = "all";
    agent.followUpMode = "all";
    const steerSpy = vi.spyOn(AgentSession.prototype, "steer");
    const followUpSpy = vi.spyOn(AgentSession.prototype, "followUp");
    await sendQueueTestPrompt(url, "Later note", [queueImageA, queueImageB]);
    expect(agent.peekQueuedMessages()).toEqual([expect.objectContaining({ role: "user", content: [
      { type: "text", text: "Later note" }, { type: "image", ...queueImageA }, { type: "image", ...queueImageB },
    ] })]);
    await sendQueueTestPrompt(url, "", [queueImageC], "steer");
    expect(agent.peekQueuedMessages()).toEqual([expect.objectContaining({ role: "user", content: [
      { type: "text", text: "" }, { type: "image", ...queueImageC },
    ] })]);
    expect(followUpSpy).toHaveBeenCalledWith("Later note", [
      { type: "image", ...queueImageA }, { type: "image", ...queueImageB },
    ]);
    expect(steerSpy).toHaveBeenCalledWith("", [{ type: "image", ...queueImageC }]);

    const queue = await queueTestSnapshot(url);
    expect(queue.followUp).toEqual([expect.objectContaining({ kind: "followUp", text: "Later note", images: [queueImageA, queueImageB] })]);
    expect(queue.steering).toEqual([expect.objectContaining({ kind: "steer", text: "", images: [queueImageC] })]);
    for (const message of [...queue.steering, ...queue.followUp]) {
      expect(message.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
      expect(Number.isNaN(Date.parse(message.createdAt))).toBe(false);
    }
    const dequeued = await activeApp().inject({ method: "POST", url: `${url}/queue/dequeue`, payload: {} });
    expect(dequeued.statusCode).toBe(200);
    expect(dequeued.json()).toEqual(queue);
    expect(await queueTestSnapshot(url)).toEqual({ steering: [], followUp: [] });
  });

  it("switches a queued image message both ways without losing other attachments, ids, or order", async () => {
    const { server, url, agent } = await startQueueTestSession("queue-toggle-workspace");
    agent.steeringMode = "all";
    agent.followUpMode = "all";
    const steerSpy = vi.spyOn(AgentSession.prototype, "steer");
    const followUpSpy = vi.spyOn(AgentSession.prototype, "followUp");
    await sendQueueTestPrompt(url, "First steer", [queueImageA], "steer");
    await sendQueueTestPrompt(url, "Later note", [queueImageB]);
    await sendQueueTestPrompt(url, "Last note", [queueImageC]);
    const initial = await queueTestSnapshot(url);
    const moved = initial.followUp[0]!;

    const switched = await server.inject({ method: "PATCH", url: `${url}/queue/${moved.id}`, payload: { kind: "steer" } });
    expect(switched.statusCode).toBe(200);
    expect(switched.json()).toEqual({ updated: { ...moved, kind: "steer" } });
    const firstSwitch = await queueTestSnapshot(url);
    expect(firstSwitch).toEqual({ steering: [initial.steering[0], { ...moved, kind: "steer" }], followUp: [initial.followUp[1]] });
    expect(steerSpy).toHaveBeenCalledTimes(1);
    expect(followUpSpy).toHaveBeenCalledTimes(2);
    expect(agent.peekQueuedMessages()).toEqual([
      expect.objectContaining({ role: "user", content: [{ type: "text", text: "First steer" }, { type: "image", ...queueImageA }] }),
      expect.objectContaining({ role: "user", content: [{ type: "text", text: "Later note" }, { type: "image", ...queueImageB }] }),
    ]);

    const back = await server.inject({ method: "PATCH", url: `${url}/queue/${moved.id}`, payload: { kind: "followUp" } });
    expect(back.statusCode).toBe(200);
    expect(back.json()).toEqual({ updated: moved });
    expect(await queueTestSnapshot(url)).toEqual({ steering: [initial.steering[0]], followUp: [initial.followUp[1], moved] });
    expect(steerSpy).toHaveBeenCalledTimes(1);
    expect(followUpSpy).toHaveBeenCalledTimes(2);
    expect(agent.peekQueuedMessages()).toEqual([
      expect.objectContaining({ role: "user", content: [{ type: "text", text: "First steer" }, { type: "image", ...queueImageA }] }),
    ]);
    const removedSteer = await server.inject({ method: "DELETE", url: `${url}/queue/${initial.steering[0]!.id}` });
    expect(removedSteer.statusCode).toBe(200);
    expect(agent.peekQueuedMessages()).toEqual([
      expect.objectContaining({ role: "user", content: [{ type: "text", text: "Last note" }, { type: "image", ...queueImageC }] }),
      expect.objectContaining({ role: "user", content: [{ type: "text", text: "Later note" }, { type: "image", ...queueImageB }] }),
    ]);
  });

  it("publishes real queue changes and does not publish an empty intermediate replay", async () => {
    const { server, url } = await startQueueTestSession("queue-update-workspace");
    const socket = await server.injectWS(`${url}/events`);
    const updates: QueueTestSnapshot[] = [];
    socket.on("message", (...args: unknown[]) => {
      const event = JSON.parse(String(args[0])) as { type: string; payload: QueueTestSnapshot };
      if (event.type === "queue.updated") updates.push(event.payload);
    });
    try {
      await sendQueueTestPrompt(url, "First", [queueImageA], "steer");
      await sendQueueTestPrompt(url, "Second", [queueImageB]);
      await vi.waitFor(() => expect(updates).toHaveLength(2));
      const initial = await queueTestSnapshot(url);
      expect(updates.at(-1)).toEqual(initial);

      const changed = await server.inject({ method: "PATCH", url: `${url}/queue/${initial.followUp[0]!.id}`, payload: { kind: "steer" } });
      expect(changed.statusCode).toBe(200);
      await vi.waitFor(() => expect(updates).toHaveLength(3));
      expect(updates.at(-1)).toEqual(await queueTestSnapshot(url));
      expect(updates.at(-1)).toEqual({ steering: [initial.steering[0], { ...initial.followUp[0], kind: "steer" }], followUp: [] });
    } finally {
      socket.close();
    }
  });

  it("keeps an existing queued run active until its messages are taken back", async () => {
    const { server, url, runId, releasePrompt } = await startQueueTestSession("queue-settle-workspace");
    await sendQueueTestPrompt(url, "Queued note", [queueImageA], "steer");
    releasePrompt(); // Pi is idle; Jarvis must still wait for the real pending queue.
    await new Promise((resolve) => setTimeout(resolve, 200));
    const running = (await server.inject({ method: "GET", url: `${url}/runtime` })).json<{ status: { runState: string; activeRun?: { id: string } } }>();
    expect(running.status).toMatchObject({ runState: "running", activeRun: { id: runId } });
    expect(running).toMatchObject({ queue: { steering: [expect.objectContaining({ text: "Queued note", images: [queueImageA] })] } });

    const dequeued = await server.inject({ method: "POST", url: `${url}/queue/dequeue`, payload: {} });
    expect(dequeued.statusCode).toBe(200);
    expect(dequeued.json()).toMatchObject({ steering: [expect.objectContaining({ text: "Queued note", images: [queueImageA] })], followUp: [] });
    await vi.waitFor(async () => {
      const settled = (await server.inject({ method: "GET", url: `${url}/runtime` })).json<{ status: { runState: string }; queue: QueueTestSnapshot }>();
      expect(settled.status.runState).toBe("idle");
      expect(settled.queue).toEqual({ steering: [], followUp: [] });
    });
  });

  it("takes back one image message and re-queues the other messages with their images and ids", async () => {
    const { server, url, agent } = await startQueueTestSession("queue-dequeue-workspace");
    const steerSpy = vi.spyOn(AgentSession.prototype, "steer");
    const followUpSpy = vi.spyOn(AgentSession.prototype, "followUp");
    await sendQueueTestPrompt(url, "First note", [queueImageA], "steer");
    await sendQueueTestPrompt(url, "Second note", [queueImageB], "steer");
    await sendQueueTestPrompt(url, "Later note", [queueImageC]);
    const initial = await queueTestSnapshot(url);
    const removed = initial.steering[0]!;
    const removal = await server.inject({ method: "DELETE", url: `${url}/queue/${removed.id}` });
    expect(removal.statusCode).toBe(200);
    expect(removal.json()).toEqual({ removed });
    expect(await queueTestSnapshot(url)).toEqual({ steering: [initial.steering[1]], followUp: initial.followUp });
    expect(steerSpy).toHaveBeenCalledTimes(2);
    expect(followUpSpy).toHaveBeenCalledTimes(1);
    expect(agent.peekQueuedMessages()).toEqual([expect.objectContaining({
      role: "user", content: [{ type: "text", text: "Second note" }, { type: "image", ...queueImageB }],
    })]);

    const dequeued = await server.inject({ method: "POST", url: `${url}/queue/dequeue`, payload: {} });
    expect(dequeued.statusCode).toBe(200);
    expect(dequeued.json()).toEqual({ steering: [initial.steering[1]], followUp: initial.followUp });
    expect(await queueTestSnapshot(url)).toEqual({ steering: [], followUp: [] });
    expect(agent.peekQueuedMessages()).toEqual([]);
  });

  it("keeps distinct stable ids for the same text with different images", async () => {
    const { url } = await startQueueTestSession("queue-identities-workspace");
    await sendQueueTestPrompt(url, "Same text", [queueImageA]);
    await sendQueueTestPrompt(url, "Same text", [queueImageB]);
    const initial = await queueTestSnapshot(url);
    expect(initial.followUp).toEqual([
      expect.objectContaining({ text: "Same text", images: [queueImageA] }),
      expect.objectContaining({ text: "Same text", images: [queueImageB] }),
    ]);
    expect(initial.followUp[0]!.id).not.toBe(initial.followUp[1]!.id);
    expect(await queueTestSnapshot(url)).toEqual(initial);
    const removed = await activeApp().inject({ method: "DELETE", url: `${url}/queue/${initial.followUp[1]!.id}` });
    expect(removed.statusCode).toBe(200);
    expect(removed.json()).toEqual({ removed: initial.followUp[1] });
    expect(await queueTestSnapshot(url)).toEqual({ steering: [], followUp: [initial.followUp[0]] });
    const dequeued = await activeApp().inject({ method: "POST", url: `${url}/queue/dequeue`, payload: {} });
    expect(dequeued.statusCode).toBe(200);
    expect(dequeued.json()).toEqual({ steering: [], followUp: [initial.followUp[0]] });
  });

  it("does not re-run non-idempotent input transforms when switching or deleting other messages", async () => {
    const extensionsPath = join(jarvisHome, "agent", "extensions");
    await mkdir(extensionsPath, { recursive: true });
    await writeFile(join(extensionsPath, "queue-input.js"), `export default function (pi) {
      let count = 0;
      pi.on("input", (event) => {
        if (event.text === "Handle me") return { action: "handled" };
        count++;
        return { action: "transform", text: event.text + " #" + count,
          images: count % 2 === 1
            ? [{ type: "image", mimeType: "image/png", data: ${JSON.stringify(queueImageB.data)} }]
            : [{ type: "image", mimeType: "image/gif", data: ${JSON.stringify(queueImageC.data)} }] };
      });
    }`);
    const { server, url, agent } = await startQueueTestSession("queue-input-workspace");
    agent.followUpMode = "all";
    await sendQueueTestPrompt(url, "First", [queueImageA]);
    await sendQueueTestPrompt(url, "Second", [queueImageA]);
    await sendQueueTestPrompt(url, "Third", [queueImageA]);
    const initial = await queueTestSnapshot(url);
    expect(initial.followUp).toEqual([
      expect.objectContaining({ text: "First #1", images: [queueImageB] }),
      expect.objectContaining({ text: "Second #2", images: [queueImageC] }),
      expect.objectContaining({ text: "Third #3", images: [queueImageB] }),
    ]);

    const switched = await server.inject({ method: "PATCH", url: `${url}/queue/${initial.followUp[2]!.id}`, payload: { kind: "steer" } });
    expect(switched.statusCode).toBe(200);
    expect(await queueTestSnapshot(url)).toEqual({ steering: [{ ...initial.followUp[2], kind: "steer" }], followUp: initial.followUp.slice(0, 2) });
    expect(agent.peekQueuedMessages()).toEqual([expect.objectContaining({ role: "user", content: [
      { type: "text", text: "Third #3" }, { type: "image", ...queueImageB },
    ] })]);
    const removed = await server.inject({ method: "DELETE", url: `${url}/queue/${initial.followUp[1]!.id}` });
    expect(removed.statusCode).toBe(200);
    expect(await queueTestSnapshot(url)).toEqual({ steering: [{ ...initial.followUp[2], kind: "steer" }], followUp: [initial.followUp[0]] });
    const back = await server.inject({ method: "PATCH", url: `${url}/queue/${initial.followUp[2]!.id}`, payload: { kind: "followUp" } });
    expect(back.statusCode).toBe(200);
    expect(await queueTestSnapshot(url)).toEqual({ steering: [], followUp: [initial.followUp[0], initial.followUp[2]] });
    expect(agent.peekQueuedMessages()).toEqual([
      expect.objectContaining({ role: "user", content: [{ type: "text", text: "First #1" }, { type: "image", ...queueImageB }] }),
      expect.objectContaining({ role: "user", content: [{ type: "text", text: "Third #3" }, { type: "image", ...queueImageB }] }),
    ]);
    await sendQueueTestPrompt(url, "Handle me", [queueImageA]);
    expect(await queueTestSnapshot(url)).toEqual({ steering: [], followUp: [initial.followUp[0], initial.followUp[2]] });
    await sendQueueTestPrompt(url, "Fourth", [queueImageA]);
    expect((await queueTestSnapshot(url)).followUp).toEqual([
      initial.followUp[0], initial.followUp[2], expect.objectContaining({ text: "Fourth #4", images: [queueImageC] }),
    ]);
  });
});

describe("abort with queued messages", () => {
  it("returns multi-image, pure-image, and text-only messages on abort with their original ids", async () => {
    const { server, url, runId } = await startQueueTestSession("abort-queue-workspace");
    await sendQueueTestPrompt(url, "Queued note", [queueImageA, queueImageB], "steer");
    await sendQueueTestPrompt(url, "", [queueImageC]);
    await sendQueueTestPrompt(url, "Text only");
    const queue = await queueTestSnapshot(url);
    const abortSpy = vi.spyOn(AgentSession.prototype, "abort");
    const aborted = await server.inject({ method: "POST", url: `${url}/abort`, payload: { runId } });
    expect(aborted.statusCode).toBe(200);
    expect(queue.followUp[1]?.images ?? []).toEqual([]);
    expect(aborted.json()).toEqual({ aborted: true, dequeued: queue });
    expect(aborted.json()).toMatchObject({ dequeued: {
      steering: [expect.objectContaining({ text: "Queued note", images: [queueImageA, queueImageB] })],
      followUp: [expect.objectContaining({ text: "", images: [queueImageC] }), expect.objectContaining({ text: "Text only" })],
    } });
    expect(abortSpy).toHaveBeenCalledTimes(1);
    expect(await queueTestSnapshot(url)).toEqual({ steering: [], followUp: [] });
  });
});

describe("tunnel entries", () => {
  it("adds, lists, updates without auto-start, and removes tunnel entries", async () => {
    const server = activeApp();

    // 添加：默认不自动启动
    const created = await server.inject({ method: "POST", url: "/api/tunnel", payload: { method: "cloudflared", name: "演示" } });
    expect(created.statusCode).toBe(200);
    const tunnel = created.json<{ tunnel: { id: string; method: string; enabled: boolean; state: string } }>().tunnel;
    expect(tunnel.id).toBeTruthy();
    expect(tunnel.method).toBe("cloudflared");
    expect(tunnel.enabled).toBe(false);
    expect(tunnel.state).toBe("idle");

    // 列表
    const listed = await server.inject({ method: "GET", url: "/api/tunnel" });
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toMatchObject({ tunnels: [{ id: tunnel.id, method: "cloudflared", enabled: false, name: "演示" }] });

    // 更新为 sish（配置服务器），仍不自动启动
    const updated = await server.inject({ method: "PUT", url: `/api/tunnel/${tunnel.id}`, payload: { method: "sish", enabled: false, sish: { server: "user@tun.example.com" } } });
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toMatchObject({ tunnel: { method: "sish", enabled: false, state: "idle", sish: { server: "user@tun.example.com" } } });

    // 未知条目 → 404
    const missing = await server.inject({ method: "POST", url: "/api/tunnel/00000000-0000-4000-8000-000000000000/start", payload: {} });
    expect(missing.statusCode).toBe(404);

    // 删除
    const removed = await server.inject({ method: "DELETE", url: `/api/tunnel/${tunnel.id}` });
    expect(removed.statusCode).toBe(200);
    const after = await server.inject({ method: "GET", url: "/api/tunnel" });
    expect(after.json()).toEqual({ tunnels: [] });
  });

  it("migrates legacy single-tunnel config into an entry with auto-start off", async () => {
    await app?.close();
    await writeFile(join(jarvisHome, "tunnel.json"), JSON.stringify({ version: 1, enabled: true, method: "sish", port: 9528, sish: { server: "user@tun.example.com", subdomain: "jarvis" } }));
    app = await buildApp();
    await app.jarvis.tunnel.initialize(9528);
    const server = activeApp();

    const listed = await server.inject({ method: "GET", url: "/api/tunnel" });
    expect(listed.statusCode).toBe(200);
    const tunnels = listed.json<{ tunnels: Array<{ method: string; enabled: boolean; sish?: { server: string; subdomain: string } }> }>().tunnels;
    expect(tunnels).toHaveLength(1);
    expect(tunnels[0]).toMatchObject({ method: "sish", enabled: false, sish: { server: "user@tun.example.com", subdomain: "jarvis" } });

    // 已迁移为 v2 持久化
    const persisted = JSON.parse(await readFile(join(jarvisHome, "tunnel.json"), "utf8")) as { version: number; tunnels: unknown[] };
    expect(persisted.version).toBe(2);
    expect(persisted.tunnels).toHaveLength(1);
  });

  it("keeps the API open until a password is set, then requires the session cookie", async () => {
    const server = activeApp();

    // 未设置密码：认证未启用，一切照旧。
    expect((await server.inject({ method: "GET", url: "/api/workspaces" })).statusCode).toBe(200);
    expect((await server.inject({ method: "GET", url: "/api/auth/status" })).json()).toMatchObject({ auth: { required: false, authenticated: true } });

    const configured = await server.inject({ method: "PUT", url: "/api/auth/password", payload: { newPassword: "jarvis-long-password" } });
    expect(configured.statusCode).toBe(200);
    const session = sessionCookie(configured);

    // 设置密码后：无 Cookie 一律 401，只有公开路由例外。
    const blocked = await server.inject({ method: "GET", url: "/api/workspaces" });
    expect(blocked.statusCode).toBe(401);
    expect(blocked.json()).toMatchObject({ error: { code: "UNAUTHENTICATED" } });
    expect((await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd: jarvisHome } })).statusCode).toBe(401);
    expect((await server.inject({ method: "GET", url: "/api/health" })).statusCode).toBe(200);
    expect((await server.inject({ method: "GET", url: "/api/auth/status" })).json()).toMatchObject({ auth: { required: true, authenticated: false } });

    // 登录：错误密码 401，正确密码换新 Cookie。
    expect((await server.inject({ method: "POST", url: "/api/auth/login", payload: { password: "not-the-password" } })).statusCode).toBe(401);
    const login = await server.inject({ method: "POST", url: "/api/auth/login", payload: { password: "jarvis-long-password" } });
    expect(login.statusCode).toBe(200);
    const cookie = sessionCookie(login);
    expect(cookie).toContain("jarvis_auth=");
    expect(login.headers["set-cookie"]).toContain("HttpOnly");
    expect(login.headers["set-cookie"]).toContain("SameSite=Lax");
    expect((await server.inject({ method: "GET", url: "/api/workspaces", headers: { cookie } })).statusCode).toBe(200);
    expect(cookie).not.toBe(session);

    // 磁盘上只存 scrypt 哈希。
    const stored = await readFile(join(jarvisHome, "auth.json"), "utf8");
    expect(stored).not.toContain("jarvis-long-password");
    expect(JSON.parse(stored)).toMatchObject({ version: 1, password: { hash: expect.any(String), salt: expect.any(String) } });
  });

  it("broadcasts workspace registry changes to clients that do not yet subscribe to the workspace", async () => {
    const server = activeApp();
    const socket = await server.injectWS("/api/events");
    try {
      const cwd = join(jarvisHome, "global-workspace");
      await mkdir(cwd);
      const created = nextInjectSocketMessage(socket);
      const response = await server.inject({ method: "POST", url: "/api/workspaces", payload: { cwd, label: "Global" } });
      expect(response.statusCode).toBe(200);
      const workspace = response.json<{ workspace: { id: string } }>().workspace;
      await expect(created).resolves.toEqual({ version: 1, type: "workspaces.changed" });
      const mutations = [
        { method: "PATCH" as const, url: `/api/workspaces/${workspace.id}`, payload: { label: "Renamed" } },
        { method: "POST" as const, url: `/api/workspaces/${workspace.id}/open`, payload: {} },
        { method: "PUT" as const, url: "/api/workspaces/order", payload: { ids: server.jarvis.workspaces.list().map((item) => item.id).reverse() } },
        { method: "DELETE" as const, url: `/api/workspaces/${workspace.id}` },
      ];
      for (const mutation of mutations) {
        const changed = nextInjectSocketMessage(socket);
        expect((await server.inject(mutation)).statusCode).toBe(200);
        await expect(changed).resolves.toEqual({ version: 1, type: "workspaces.changed" });
      }
    } finally {
      socket.close();
    }
  });

  it("publishes scoped settings, model and tunnel invalidations without configuration payloads", async () => {
    const server = activeApp();
    const socket = await server.injectWS("/api/events");
    try {
      let received = nextInjectSocketMessage(socket);
      expect((await server.inject({ method: "PATCH", url: "/api/settings", payload: { assistantName: "Remote Jarvis" } })).statusCode).toBe(200);
      await expect(received).resolves.toEqual({ version: 1, type: "settings.changed" });
      received = nextInjectSocketMessage(socket);
      expect((await server.inject({ method: "PUT", url: "/api/settings/providers/openai/override", payload: { baseUrl: "https://proxy.example.com/v1", headers: { "X-Secret": "private-key" } } })).statusCode).toBe(200);
      await expect(received).resolves.toEqual({ version: 1, type: "models.changed" });
      received = nextInjectSocketMessage(socket);
      expect((await server.inject({ method: "PUT", url: "/api/settings/enabled-models", payload: { models: [] } })).statusCode).toBe(200);
      await expect(received).resolves.toEqual({ version: 1, type: "models.changed" });
      received = nextInjectSocketMessage(socket);
      const added = await server.inject({ method: "POST", url: "/api/tunnel", payload: { method: "frp", frp: { server: "localhost:7000", token: "private-tunnel-token" } } });
      expect(added.statusCode).toBe(200);
      const tunnel = added.json<{ tunnel: { id: string } }>().tunnel;
      await expect(received).resolves.toEqual({ version: 1, type: "tunnel.changed" });
      received = nextInjectSocketMessage(socket);
      expect((await server.inject({ method: "DELETE", url: `/api/tunnel/${tunnel.id}` })).statusCode).toBe(200);
      await expect(received).resolves.toEqual({ version: 1, type: "tunnel.changed" });
    } finally {
      socket.close();
    }
  });

  it("closes the logging-out token's sockets and leaves other devices connected", async () => {
    const server = activeApp();
    const configured = await server.inject({ method: "PUT", url: "/api/auth/password", payload: { newPassword: "logout-socket-password" } });
    const first = sessionCookie(configured);
    const login = await server.inject({ method: "POST", url: "/api/auth/login", payload: { password: "logout-socket-password" } });
    const second = sessionCookie(login);
    expect(first).not.toBe(second);
    const workspace = server.jarvis.workspaces.list()[0];
    if (workspace === undefined) throw new Error("Expected default workspace");
    const paths = ["/api/events", `/api/workspaces/${workspace.id}/events`, `/api/workspaces/${workspace.id}/sessions/${randomUUID()}/events`];
    const sockets = await Promise.all(paths.map((path) => server.injectWS(path, { headers: { cookie: first } })));
    const other = await server.injectWS("/api/events", { headers: { cookie: second } });
    try {
      const securityChanged = nextInjectSocketMessage(other);
      const closed = sockets.map(nextInjectSocketClose);
      const response = await server.inject({ method: "POST", url: "/api/auth/logout", headers: { cookie: first }, payload: {} });
      expect(response.statusCode).toBe(200);
      expect(response.headers["set-cookie"]).toContain("Max-Age=0");
      await expect(Promise.all(closed)).resolves.toEqual([4401, 4401, 4401]);
      await expect(securityChanged).resolves.toEqual({ version: 1, type: "security.changed" });
      const received = nextInjectSocketMessage(other);
      server.jarvis.events.publishGlobal({ version: 1, type: "settings.changed" });
      await expect(received).resolves.toEqual({ version: 1, type: "settings.changed" });
      const otherClosed = nextInjectSocketClose(other);
      expect((await server.inject({ method: "POST", url: "/api/auth/logout-all", headers: { cookie: second }, payload: {} })).statusCode).toBe(200);
      await expect(otherClosed).resolves.toBe(4401);
    } finally {
      for (const socket of [...sockets, other]) socket.close();
    }
  });

  it("closes old sockets on enabling or changing authentication and accepts the new cookie", async () => {
    const server = activeApp();
    const anonymous = await server.injectWS("/api/events");
    const anonymousClosed = nextInjectSocketClose(anonymous);
    const configured = await server.inject({ method: "PUT", url: "/api/auth/password", payload: { newPassword: "first-socket-password" } });
    await expect(anonymousClosed).resolves.toBe(4401);
    const first = sessionCookie(configured);
    const old = await server.injectWS("/api/events", { headers: { cookie: first } });
    const oldClosed = nextInjectSocketClose(old);
    const changed = await server.inject({ method: "PUT", url: "/api/auth/password", headers: { cookie: first }, payload: { currentPassword: "first-socket-password", newPassword: "next-socket-password" } });
    expect(changed.statusCode).toBe(200);
    await expect(oldClosed).resolves.toBe(4401);
    const second = sessionCookie(changed);
    const current = await server.injectWS("/api/events", { headers: { cookie: second } });
    try {
      const received = nextInjectSocketMessage(current);
      server.jarvis.events.publishGlobal({ version: 1, type: "security.changed" });
      await expect(received).resolves.toEqual({ version: 1, type: "security.changed" });
      const closed = nextInjectSocketClose(current);
      const disabled = await server.inject({ method: "PUT", url: "/api/auth/password", headers: { cookie: second }, payload: { currentPassword: "next-socket-password", newPassword: null } });
      expect(disabled.statusCode).toBe(200);
      await expect(closed).resolves.toBe(1012);
      expect((await server.inject({ method: "GET", url: "/api/auth/status" })).json()).toMatchObject({ auth: { required: false, authenticated: true } });
    } finally {
      anonymous.close();
      old.close();
      current.close();
    }
  });

  it("closes unauthenticated WebSocket upgrades with 4401", async () => {
    const server = activeApp();
    const configured = await server.inject({ method: "PUT", url: "/api/auth/password", payload: { newPassword: "socket-password-value" } });
    const cookie = sessionCookie(configured);
    const workspaces = (await server.inject({ method: "GET", url: "/api/workspaces", headers: { cookie } })).json<{ workspaces: Array<{ id: string }> }>().workspaces;
    const workspace = workspaces[0];
    if (workspace === undefined) throw new Error("Expected default workspace");
    const path = `/api/workspaces/${workspace.id}/events`;

    for (const endpoint of ["/api/events", path, `/api/workspaces/${workspace.id}/sessions/${randomUUID()}/events`]) {
      const anonymous = await server.injectWS(endpoint);
      await expect(nextInjectSocketClose(anonymous)).resolves.toBe(4401);
    }

    const authorized = await server.injectWS(path, { headers: { cookie } });
    const received = nextInjectSocketMessage(authorized);
    server.jarvis.events.publishWorkspace(workspace.id, {
      version: 1,
      type: "session.deleted",
      workspaceId: workspace.id,
      sessionId: "5f6c305e-d51a-447f-a62a-d0f4835c946f",
    });
    await expect(received).resolves.toMatchObject({ type: "session.deleted" });
    authorized.close();
  });

  it("keeps sessions across a restart and revokes them on password change", async () => {
    const server = activeApp();
    const configured = await server.inject({ method: "PUT", url: "/api/auth/password", payload: { newPassword: "first-password-value" } });
    const first = sessionCookie(configured);
    expect((await server.inject({ method: "GET", url: "/api/workspaces", headers: { cookie: first } })).statusCode).toBe(200);

    // 重启后仍然有效：会话是 HMAC 签名 token，密钥持久化在 auth.json。
    await app?.close();
    app = await buildApp();
    const restarted = activeApp();
    expect((await restarted.inject({ method: "GET", url: "/api/workspaces", headers: { cookie: first } })).statusCode).toBe(200);

    // 改密码必须提供当前密码，成功后所有旧会话失效。
    expect((await restarted.inject({ method: "PUT", url: "/api/auth/password", headers: { cookie: first }, payload: { newPassword: "second-password-value" } })).statusCode).toBe(401);
    const changed = await restarted.inject({ method: "PUT", url: "/api/auth/password", headers: { cookie: first }, payload: { currentPassword: "first-password-value", newPassword: "second-password-value" } });
    expect(changed.statusCode).toBe(200);
    const second = sessionCookie(changed);
    expect((await restarted.inject({ method: "GET", url: "/api/workspaces", headers: { cookie: first } })).statusCode).toBe(401);
    expect((await restarted.inject({ method: "GET", url: "/api/workspaces", headers: { cookie: second } })).statusCode).toBe(200);

    // 退出登录只清本机 Cookie；退出所有设备让全部会话失效。
    const loggedOut = await restarted.inject({ method: "POST", url: "/api/auth/logout", headers: { cookie: second }, payload: {} });
    expect(loggedOut.statusCode).toBe(200);
    expect(loggedOut.headers["set-cookie"]).toContain("Max-Age=0");
    expect((await restarted.inject({ method: "GET", url: "/api/workspaces", headers: { cookie: second } })).statusCode).toBe(200);

    const revoked = await restarted.inject({ method: "POST", url: "/api/auth/logout-all", headers: { cookie: second }, payload: {} });
    expect(revoked.statusCode).toBe(200);
    expect((await restarted.inject({ method: "GET", url: "/api/workspaces", headers: { cookie: second } })).statusCode).toBe(401);

    // 关闭认证（newPassword = null）需要当前密码；关闭后恢复开放访问。
    const loginAgain = await restarted.inject({ method: "POST", url: "/api/auth/login", payload: { password: "second-password-value" } });
    expect(loginAgain.statusCode).toBe(200);
    const third = sessionCookie(loginAgain);
    expect((await restarted.inject({ method: "PUT", url: "/api/auth/password", headers: { cookie: third }, payload: { currentPassword: "wrong-value", newPassword: null } })).statusCode).toBe(401);
    const cleared = await restarted.inject({ method: "PUT", url: "/api/auth/password", headers: { cookie: third }, payload: { currentPassword: "second-password-value", newPassword: null } });
    expect(cleared.statusCode).toBe(200);
    expect((await restarted.inject({ method: "GET", url: "/api/workspaces" })).statusCode).toBe(200);
    expect((await restarted.inject({ method: "GET", url: "/api/auth/status" })).json()).toMatchObject({ auth: { required: false, authenticated: true } });
  });
});

describe("side chat", () => {
  async function addWorkspace(label: string): Promise<{ id: string; cwd: string }> {
    const cwd = join(jarvisHome, label);
    await mkdir(cwd);
    const workspace = (await activeApp().inject({ method: "POST", url: "/api/workspaces", payload: { cwd, label } })).json<{ workspace: { id: string } }>().workspace;
    return { id: workspace.id, cwd };
  }

  async function sideChatFile(sessionId: string): Promise<string | undefined> {
    const names = await readdir(sessionDir).catch(() => [] as string[]);
    const name = names.find((entry) => entry.endsWith(`_${sessionId}.jsonl`));
    return name === undefined ? undefined : join(sessionDir, name);
  }

  it("creates a hidden read-only blank side chat with a reference to the parent branch", async () => {
    const server = activeApp();
    const workspace = await addWorkspace("side-chat-inherit");
    const source = await writeConversationSession(workspace.cwd);
    const peeked = await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions/${source.id}/side-chat` });
    expect(peeked.statusCode).toBe(200);
    expect(peeked.json()).toEqual({ session: null });

    const created = await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions/${source.id}/side-chat` });
    expect(created.statusCode).toBe(200);
    const side = created.json<{ session: { id: string } }>().session;
    expect(side.id).not.toBe(source.id);
    const sourcePath = await sideChatFile(source.id);
    expect(sourcePath).toBeDefined();
    const sourceMap = JSON.parse(await readFile(join(jarvisHome, "agent", "jarvis-session-attention.json"), "utf8")) as { sideChats: Record<string, { source?: { path: string; leafId?: string } }> };
    const sourceReference = sourceMap.sideChats[`${workspace.id}:${source.id}`]?.source;
    expect(sourceReference).toMatchObject({ path: sourcePath, leafId: expect.any(String) });
    const sourceLines = (await readFile(sourcePath as string, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { id?: string });
    expect(sourceLines.some((entry) => entry.id === sourceReference?.leafId)).toBe(true);
    const sideRuntime = await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions/${side.id}/runtime` });
    expect(sideRuntime.statusCode).toBe(200);
    const sideActive = (server.jarvis.sessions as unknown as { active: Map<string, { session: AgentSession }> }).active.get(`${workspace.id}:${side.id}`);
    expect(sideActive?.session.systemPrompt).toContain(`主会话记录路径：\n${sourcePath}`);
    expect(sideActive?.session.systemPrompt).toContain("回答前先读这份记录，再根据它回答。");
    expect(sideActive?.session.systemPrompt).not.toContain(sourceReference?.leafId);

    const listed = await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions` });
    expect((listed.json() as { sessions: Array<{ id: string }> }).sessions.map((session) => session.id)).toEqual([source.id]);

    const searched = await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions?query=${encodeURIComponent("Second answer")}` });
    expect((searched.json() as { sessions: Array<{ id: string }> }).sessions.map((session) => session.id)).toEqual([source.id]);

    const references = await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/session-files` });
    expect((references.json() as { sessions: Array<{ id: string }> }).sessions.map((session) => session.id)).toEqual([source.id]);

    const timeline = await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions/${side.id}/timeline` });
    expect(timeline.statusCode).toBe(200);
    expect((timeline.json() as { items: Array<{ id: string }> }).items).toEqual([]);

    const bash = await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions/${side.id}/bash`, payload: { command: "echo hi", clientRequestId: randomUUID() } });
    expect(bash.statusCode).toBe(403);
    expect(bash.json()).toMatchObject({ error: { code: "SIDE_CHAT_READ_ONLY" } });

    const nested = await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions/${side.id}/side-chat` });
    expect(nested.statusCode).toBe(400);
    expect(nested.json()).toMatchObject({ error: { code: "SIDE_CHAT_INVALID" } });

    await app?.close();
    app = await buildApp();
    const restarted = activeApp();
    const restoredRuntime = await restarted.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions/${side.id}/runtime` });
    expect(restoredRuntime.statusCode).toBe(200);
    const restoredActive = (restarted.jarvis.sessions as unknown as { active: Map<string, { session: AgentSession }> }).active.get(`${workspace.id}:${side.id}`);
    expect(restoredActive?.session.systemPrompt).toContain(`主会话记录路径：\n${sourcePath}`);
    expect(restoredActive?.session.systemPrompt).toContain("回答前先读这份记录，再根据它回答。");
    expect(restoredActive?.session.systemPrompt).not.toContain(sourceReference?.leafId);
  });

  it("deletes the side chat with the parent and can reset it", async () => {
    const server = activeApp();
    const workspace = await addWorkspace("side-chat-reset");
    const source = await writeConversationSession(workspace.cwd);
    const created = await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions/${source.id}/side-chat` });
    const side = created.json<{ session: { id: string } }>().session;
    const originalPath = await sideChatFile(side.id);
    expect(originalPath === undefined ? false : existsSync(originalPath)).toBe(true);

    const reset = await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions/${source.id}/side-chat/reset` });
    expect(reset.statusCode).toBe(200);
    const next = reset.json<{ session: { id: string } }>().session;
    expect(next.id).not.toBe(side.id);
    expect(originalPath === undefined ? true : existsSync(originalPath)).toBe(false);
    expect((await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions/${source.id}/side-chat` })).json()).toMatchObject({ session: { id: next.id } });

    const removed = await server.inject({ method: "DELETE", url: `/api/workspaces/${workspace.id}/sessions/${source.id}` });
    expect(removed.statusCode).toBe(200);
    const leftover = (await readdir(sessionDir).catch(() => [] as string[])).filter((name) => name.endsWith(".jsonl"));
    expect(leftover).toEqual([]);
    const listed = await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions` });
    expect(listed.json()).toEqual({ sessions: [] });
  });

  it("deletes a side chat when cleaning up its parent", async () => {
    const server = activeApp();
    const workspace = await addWorkspace("side-chat-cleanup");
    const keep = await writeConversationSession(workspace.cwd);
    const source = await writeConversationSession(workspace.cwd);
    const created = await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions/${source.id}/side-chat` });
    const side = created.json<{ session: { id: string } }>().session;
    const sidePath = await sideChatFile(side.id);
    expect(sidePath === undefined ? false : existsSync(sidePath)).toBe(true);

    const cleaned = await server.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/sessions/cleanup`, payload: { keepSessionId: keep.id } });
    expect(cleaned.statusCode).toBe(200);
    expect((cleaned.json() as { removed: string[] }).removed).toEqual([source.id]);
    expect(sidePath === undefined ? true : existsSync(sidePath)).toBe(false);
    expect((await server.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/sessions` })).json()).toMatchObject({ sessions: [{ id: keep.id }] });
  });
});
