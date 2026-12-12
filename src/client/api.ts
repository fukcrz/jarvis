import type {
  BashAccepted,
  CompactAccepted,
  ComposerCommand,
  DirectoryListing,
  ImageAttachment,
  ModelDescriptor,
  PromptAccepted,
  QueuedMessage,
  QueuedPromptAccepted,
  SessionFileReference,
  WorkspaceDirectoryListing,
  WorkspaceFileContent,
  SessionCleanupResult,
  SessionRef,
  SessionStreamSnapshot,
  SessionSummary,
  SessionThinkingSnapshot,
  ThinkingLevel,
  TimelinePage,
  UserMessageOutline,
  TunnelInput,
  TunnelSnapshot,
  DroppedPathEntry,
  DroppedPathResolution,
  WorkspaceFile,
  Workspace,
  AppSettings,
  AuthLoginOperation,
  ConversationSettings,
  ConversationSettingsPatch,
  AuthStatus,
  BackgroundTaskSnapshot,
  EnabledModelRef,
  EnabledModelsStatus,
  FetchedModel,
  ManagedProvider,
  ProviderOverride,
  ProviderStatus,
} from "../shared/protocol";
import type { ModelGroupsConfig, ModelGroupsSnapshot, PluginCatalogItem, PluginSnapshot } from "../shared/plugins";
import type { RecoveryNotice } from "../shared/system";
import type { SkillFileContent, SkillFileListing, SkillSnapshot } from "../shared/skills";
import { reportClientIssue } from "./lib/client-diagnostics";

/** 会话失效（HTTP 401 / WebSocket 4401）时广播，由 AuthGate 切回登录页。 */
export const UNAUTHORIZED_EVENT = "jarvis:unauthorized";

export function notifyUnauthorized(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
}

export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    readonly requestId?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** A state race the client can recover from by hydrating the latest session. */
export function isSessionConflict(error: unknown): error is ApiError {
  return error instanceof ApiError
    && error.status === 409
    && (error.code === "SESSION_BUSY" || error.code === "RUN_NOT_ACTIVE");
}

/** Empty drafts are memory-only; a 404 here means the slot is already gone. */
export function isSessionMissing(error: unknown): error is ApiError {
  return error instanceof ApiError && error.status === 404 && error.code === "SESSION_NOT_FOUND";
}

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const headers = new Headers(options?.headers);
  if (options?.body !== undefined && options.body !== null && !headers.has("content-type")) headers.set("content-type", "application/json");
  let response: Response;
  try {
    response = await fetch(path, { ...options, headers });
  } catch (error) {
    const message = networkErrorMessage(error);
    reportClientIssue("api-network", `${options?.method ?? "GET"} ${path}`, message);
    throw new ApiError("NETWORK_ERROR", message, 0);
  }
  if (!response.ok) {
    // 登录态失效：通知外层切回登录页（登录/状态接口自身的 401 不算）。
    if (response.status === 401 && !path.startsWith("/api/auth/")) notifyUnauthorized();
    const body = await response.json().catch(() => undefined) as unknown;
    const error = apiErrorDetails(body);
    const code = error.code ?? "REQUEST_FAILED";
    const message = error.message ?? `Request failed (${String(response.status)})`;
    if (response.status >= 500) reportClientIssue("api-status", `${options?.method ?? "GET"} ${path} ${String(response.status)} ${code}`, message);
    throw new ApiError(
      code,
      formatApiErrorMessage(code, message),
      response.status,
      error.requestId,
    );
  }
  return response.json() as Promise<T>;
}

/** Accept the current API envelope and Fastify's legacy top-level error body. */
function apiErrorDetails(body: unknown): { code?: string; message?: string; requestId?: string } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return {};
  const value = body as Record<string, unknown>;
  const nested = value["error"];
  const source = typeof nested === "object" && nested !== null && !Array.isArray(nested)
    ? nested as Record<string, unknown>
    : value;
  return {
    ...(typeof source["code"] === "string" ? { code: source["code"] } : {}),
    ...(typeof source["message"] === "string" ? { message: source["message"] } : {}),
    ...(typeof source["requestId"] === "string" ? { requestId: source["requestId"] } : {}),
  };
}

const tunnelFieldLabels: Record<string, string> = {
  "sish.server": "sish 服务器地址",
  "sish.sshPort": "sish SSH 端口",
  "sish.subdomain": "sish 子域名",
  "frp.server": "frps 服务器地址",
  "frp.remotePort": "frp 远程端口",
  "frp.token": "frp token",
  "frp.domain": "frp 域名",
  port: "目标端口",
};

function networkErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  if (message === "Failed to fetch" || message === "Load failed" || message === "NetworkError when attempting to fetch resource.") {
    return "无法连接服务";
  }
  return message.trim() === "" ? "无法连接服务" : message;
}

/** Converts backend validation details into text suitable for a settings toast. */
function formatApiErrorMessage(code: string, message: string): string {
  if (code === "TUNNEL_SISH_SERVER") return "请填写 sish 服务器地址，例如 user@tun.example.com";
  if (code === "TUNNEL_FRP_SERVER") return "请填写 frps 服务器地址，例如 1.2.3.4:7000";
  if (code === "TUNNEL_INVALID_PORT") return "目标端口必须在 1-65535 之间";
  if (code === "SIDE_CHAT_READ_ONLY") return "侧聊为只读";
  if (code === "SIDE_CHAT_INVALID") return "无法从侧聊再开侧聊";
  if (code === "INVALID_REQUEST") {
    const details = parseValidationDetails(message);
    if (details !== undefined) return details;
  }
  return message;
}

function parseValidationDetails(message: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(message);
    if (!Array.isArray(parsed)) return undefined;
    const issue = parsed.find((item: unknown) => typeof item === "object" && item !== null && !Array.isArray(item)) as Record<string, unknown> | undefined;
    if (issue === undefined) return undefined;
    const path = Array.isArray(issue["path"]) ? issue["path"].filter((part): part is string | number => typeof part === "string" || typeof part === "number").join(".") : "";
    const label = tunnelFieldLabels[path];
    if (issue["code"] === "too_small" && label !== undefined) return `${label}不能为空`;
    if (issue["code"] === "invalid_type" && label !== undefined) return `请填写有效的${label}`;
    return undefined;
  } catch {
    return undefined;
  }
}

export interface SystemInfo {
  snapshotDirectory?: string;
  snapshotKeep?: number;
  snapshots?: Array<{ name: string; size: number }>;
  warnings?: string[];
}

export const api = {
  /** 登录状态：assistantName 也一并返回，登录页与欢迎页用同一名字。 */
  authStatus: async (): Promise<{ auth: AuthStatus; assistantName: string }> => request<{ auth: AuthStatus; assistantName: string }>("/api/auth/status"),
  login: async (password: string): Promise<AuthStatus> => (await request<{ auth: AuthStatus }>("/api/auth/login", { method: "POST", body: JSON.stringify({ password }) })).auth,
  logout: async (): Promise<AuthStatus> => (await request<{ auth: AuthStatus }>("/api/auth/logout", { method: "POST", body: "{}" })).auth,
  logoutAll: async (): Promise<AuthStatus> => (await request<{ auth: AuthStatus }>("/api/auth/logout-all", { method: "POST", body: "{}" })).auth,
  /** newPassword = null 关闭认证；已启用认证时必须提供当前密码。 */
  setPassword: async (newPassword: string | null, currentPassword?: string): Promise<AuthStatus> => (await request<{ auth: AuthStatus }>("/api/auth/password", { method: "PUT", body: JSON.stringify({ newPassword, ...(currentPassword === undefined ? {} : { currentPassword }) }) })).auth,
  directory: async (path?: string, roots = false): Promise<DirectoryListing> => {
    const params = new URLSearchParams();
    if (path !== undefined) params.set("path", path);
    if (roots) params.set("roots", "true");
    const query = params.size === 0 ? "" : `?${params.toString()}`;
    return (await request<{ directory: DirectoryListing }>(`/api/directories${query}`)).directory;
  },
  listWorkspaces: async (): Promise<Workspace[]> => (await request<{ workspaces: Workspace[] }>("/api/workspaces")).workspaces,
  addWorkspace: async (cwd: string, label?: string): Promise<Workspace> => (await request<{ workspace: Workspace }>("/api/workspaces", { method: "POST", body: JSON.stringify({ cwd, ...(label === undefined ? {} : { label }) }) })).workspace,
  renameWorkspace: async (workspaceId: string, label: string): Promise<Workspace> => (await request<{ workspace: Workspace }>(`/api/workspaces/${workspaceId}`, { method: "PATCH", body: JSON.stringify({ label }) })).workspace,
  openWorkspace: async (workspaceId: string): Promise<Workspace> => (await request<{ workspace: Workspace }>(`/api/workspaces/${workspaceId}/open`, { method: "POST", body: "{}" })).workspace,
  removeWorkspace: async (workspaceId: string): Promise<void> => { await request(`/api/workspaces/${workspaceId}`, { method: "DELETE" }); },
  reorderWorkspaces: async (ids: string[]): Promise<Workspace[]> => (await request<{ workspaces: Workspace[] }>("/api/workspaces/order", { method: "PUT", body: JSON.stringify({ ids }) })).workspaces,
  backgroundTasks: async (workspaceId: string): Promise<BackgroundTaskSnapshot[]> => (await request<{ tasks: BackgroundTaskSnapshot[] }>(`/api/workspaces/${workspaceId}/background-tasks`)).tasks,
  startBackgroundTask: async (workspaceId: string, command: string, cwd?: string): Promise<BackgroundTaskSnapshot> => (await request<{ task: BackgroundTaskSnapshot }>(`/api/workspaces/${workspaceId}/background-tasks`, { method: "POST", body: JSON.stringify({ command, ...(cwd === undefined ? {} : { cwd }) }) })).task,
  backgroundTaskLogs: async (workspaceId: string, taskId: string): Promise<{ task: BackgroundTaskSnapshot; output: string }> => request(`/api/workspaces/${workspaceId}/background-tasks/${taskId}/logs`),
  stopBackgroundTask: async (workspaceId: string, taskId: string): Promise<BackgroundTaskSnapshot> => (await request<{ task: BackgroundTaskSnapshot }>(`/api/workspaces/${workspaceId}/background-tasks/${taskId}/stop`, { method: "POST", body: "{}" })).task,
  restartBackgroundTask: async (workspaceId: string, taskId: string): Promise<BackgroundTaskSnapshot> => (await request<{ task: BackgroundTaskSnapshot }>(`/api/workspaces/${workspaceId}/background-tasks/${taskId}/restart`, { method: "POST", body: "{}" })).task,
  settings: async (): Promise<AppSettings> => (await request<{ settings: AppSettings }>("/api/settings")).settings,
  updateSettings: async (patch: Partial<Pick<AppSettings, "assistantName">>): Promise<AppSettings> => (await request<{ settings: AppSettings }>("/api/settings", { method: "PATCH", body: JSON.stringify(patch) })).settings,
  conversationSettings: async (): Promise<ConversationSettings> => (await request<{ conversation: ConversationSettings }>("/api/settings/conversation")).conversation,
  updateConversationSettings: async (patch: ConversationSettingsPatch): Promise<ConversationSettings> => (await request<{ conversation: ConversationSettings }>("/api/settings/conversation", { method: "PATCH", body: JSON.stringify(patch) })).conversation,
  plugins: async (): Promise<PluginSnapshot> => (await request<{ plugins: PluginSnapshot }>("/api/plugins")).plugins,
  modelGroups: async (): Promise<ModelGroupsSnapshot> => (await request<{ modelGroups: ModelGroupsSnapshot }>("/api/plugins/model-groups")).modelGroups,
  saveModelGroups: async (config: ModelGroupsConfig, revision?: string): Promise<ModelGroupsSnapshot> => (await request<{ modelGroups: ModelGroupsSnapshot }>("/api/plugins/model-groups", { method: "PUT", body: JSON.stringify({ config, ...(revision === undefined ? {} : { revision }) }) })).modelGroups,
  searchPlugins: async (query: string): Promise<PluginCatalogItem[]> => (await request<{ results: PluginCatalogItem[] }>(`/api/plugins/search?q=${encodeURIComponent(query)}`)).results,
  setBundledPlugin: async (id: string, enabled: boolean): Promise<PluginSnapshot> => (await request<{ plugins: PluginSnapshot }>(`/api/plugins/bundled/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify({ enabled }) })).plugins,
  overwriteBundledPlugin: async (id: string): Promise<PluginSnapshot> => (await request<{ plugins: PluginSnapshot }>(`/api/plugins/bundled/${encodeURIComponent(id)}/overwrite`, { method: "POST", body: "{}" })).plugins,
  setRecommendedPlugin: async (name: string, enabled: boolean): Promise<PluginSnapshot> => (await request<{ plugins: PluginSnapshot }>("/api/plugins/recommended", { method: "PUT", body: JSON.stringify({ name, enabled }) })).plugins,
  installPlugin: async (source: string): Promise<PluginSnapshot> => (await request<{ plugins: PluginSnapshot }>("/api/plugins/install", { method: "POST", body: JSON.stringify({ source }) })).plugins,
  removePlugin: async (source: string): Promise<PluginSnapshot> => (await request<{ plugins: PluginSnapshot }>("/api/plugins/remove", { method: "POST", body: JSON.stringify({ source }) })).plugins,
  updatePlugin: async (source: string): Promise<PluginSnapshot> => (await request<{ plugins: PluginSnapshot }>("/api/plugins/update", { method: "POST", body: JSON.stringify({ source }) })).plugins,
  skills: async (): Promise<SkillSnapshot> => (await request<{ skills: SkillSnapshot }>("/api/skills")).skills,
  setBundledSkill: async (id: string, enabled: boolean): Promise<SkillSnapshot> => (await request<{ skills: SkillSnapshot }>(`/api/skills/bundled/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify({ enabled }) })).skills,
  overwriteBundledSkill: async (id: string): Promise<SkillSnapshot> => (await request<{ skills: SkillSnapshot }>(`/api/skills/bundled/${encodeURIComponent(id)}/overwrite`, { method: "POST", body: "{}" })).skills,
  importSkill: async (path: string): Promise<SkillSnapshot> => (await request<{ skills: SkillSnapshot }>("/api/skills/import", { method: "POST", body: JSON.stringify({ path }) })).skills,
  removeSkill: async (id: string): Promise<SkillSnapshot> => (await request<{ skills: SkillSnapshot }>(`/api/skills/${encodeURIComponent(id)}`, { method: "DELETE" })).skills,
  skillFiles: async (id: string, path = ""): Promise<SkillFileListing> => (await request<{ files: SkillFileListing }>(`/api/skills/${encodeURIComponent(id)}/files?path=${encodeURIComponent(path)}`)).files,
  skillFile: async (id: string, path: string): Promise<SkillFileContent> => (await request<{ file: SkillFileContent }>(`/api/skills/${encodeURIComponent(id)}/file?path=${encodeURIComponent(path)}`)).file,
  providers: async (): Promise<ProviderStatus[]> => (await request<{ providers: ProviderStatus[] }>("/api/settings/providers")).providers,
  enabledModels: async (): Promise<EnabledModelsStatus> => (await request<{ enabledModels: EnabledModelsStatus }>("/api/settings/enabled-models")).enabledModels,
  updateEnabledModels: async (models: EnabledModelRef[]): Promise<EnabledModelsStatus> => (await request<{ enabledModels: EnabledModelsStatus }>("/api/settings/enabled-models", { method: "PUT", body: JSON.stringify({ models }) })).enabledModels,
  fetchProviderModels: async (providerId: string): Promise<FetchedModel[]> => (await request<{ models: FetchedModel[] }>(`/api/settings/providers/${encodeURIComponent(providerId)}/fetch-models`, { method: "POST", body: "{}" })).models,
  customProviders: async (): Promise<ManagedProvider[]> => (await request<{ providers: ManagedProvider[] }>("/api/settings/custom-providers")).providers,
  saveCustomProvider: async ({ id, ...provider }: ManagedProvider): Promise<ManagedProvider> => (await request<{ provider: ManagedProvider }>(`/api/settings/custom-providers/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(provider) })).provider,
  removeCustomProvider: async (providerId: string): Promise<void> => { await request(`/api/settings/custom-providers/${encodeURIComponent(providerId)}`, { method: "DELETE" }); },
  setProviderApiKey: async (providerId: string, apiKey: string): Promise<void> => { await request(`/api/settings/providers/${encodeURIComponent(providerId)}/api-key`, { method: "PUT", body: JSON.stringify({ apiKey }) }); },
  saveProviderOverride: async (providerId: string, override: ProviderOverride): Promise<ProviderOverride | undefined> => {
    const result = await request<{ override: ProviderOverride | null }>(`/api/settings/providers/${encodeURIComponent(providerId)}/override`, { method: "PUT", body: JSON.stringify(override) });
    return result.override ?? undefined;
  },
  removeProviderOverride: async (providerId: string): Promise<void> => { await request(`/api/settings/providers/${encodeURIComponent(providerId)}/override`, { method: "DELETE" }); },
  startLogin: async (providerId: string, type: "api_key" | "oauth"): Promise<AuthLoginOperation> => (await request<{ operation: AuthLoginOperation }>("/api/settings/auth/login", { method: "POST", body: JSON.stringify({ providerId, type }) })).operation,
  loginStatus: async (operationId: string): Promise<AuthLoginOperation> => (await request<{ operation: AuthLoginOperation }>(`/api/settings/auth/${operationId}`)).operation,
  respondLogin: async (operationId: string, value: string): Promise<AuthLoginOperation> => (await request<{ operation: AuthLoginOperation }>(`/api/settings/auth/${operationId}/respond`, { method: "POST", body: JSON.stringify({ value }) })).operation,
  cancelLogin: async (operationId: string): Promise<AuthLoginOperation> => (await request<{ operation: AuthLoginOperation }>(`/api/settings/auth/${operationId}/cancel`, { method: "POST", body: "{}" })).operation,
  logoutProvider: async (providerId: string): Promise<void> => { await request(`/api/settings/auth/${encodeURIComponent(providerId)}/logout`, { method: "POST", body: "{}" }); },
  tunnelList: async (): Promise<TunnelSnapshot[]> => (await request<{ tunnels: TunnelSnapshot[] }>("/api/tunnel")).tunnels,
  tunnelAdd: async (input: TunnelInput): Promise<TunnelSnapshot> => (await request<{ tunnel: TunnelSnapshot }>("/api/tunnel", { method: "POST", body: JSON.stringify(input) })).tunnel,
  tunnelUpdate: async (tunnelId: string, input: TunnelInput): Promise<TunnelSnapshot> => (await request<{ tunnel: TunnelSnapshot }>(`/api/tunnel/${encodeURIComponent(tunnelId)}`, { method: "PUT", body: JSON.stringify(input) })).tunnel,
  tunnelStart: async (tunnelId: string): Promise<TunnelSnapshot> => (await request<{ tunnel: TunnelSnapshot }>(`/api/tunnel/${encodeURIComponent(tunnelId)}/start`, { method: "POST", body: "{}" })).tunnel,
  tunnelStop: async (tunnelId: string): Promise<TunnelSnapshot> => (await request<{ tunnel: TunnelSnapshot }>(`/api/tunnel/${encodeURIComponent(tunnelId)}/stop`, { method: "POST", body: "{}" })).tunnel,
  tunnelRemove: async (tunnelId: string): Promise<void> => { await request(`/api/tunnel/${encodeURIComponent(tunnelId)}`, { method: "DELETE" }); },
  listSessions: async (workspaceId: string, query?: string): Promise<SessionSummary[]> => {
    const params = new URLSearchParams();
    if (query?.trim()) params.set("query", query.trim());
    const suffix = params.size === 0 ? "" : `?${params.toString()}`;
    return (await request<{ sessions: SessionSummary[] }>(`/api/workspaces/${workspaceId}/sessions${suffix}`)).sessions;
  },
  resolveDroppedReferences: async (workspaceId: string, input: { paths?: string[]; entries?: DroppedPathEntry[]; attachImages?: boolean }): Promise<DroppedPathResolution> => request(`/api/workspaces/${workspaceId}/dropped-references`, { method: "POST", body: JSON.stringify(input) }),
  searchFiles: async (workspaceId: string, query?: string): Promise<WorkspaceFile[]> => {
    const params = new URLSearchParams();
    if (query?.trim()) params.set("query", query.trim());
    const suffix = params.size === 0 ? "" : `?${params.toString()}`;
    return (await request<{ files: WorkspaceFile[] }>(`/api/workspaces/${workspaceId}/files${suffix}`)).files;
  },
  searchSessionFiles: async (workspaceId: string, query?: string): Promise<SessionFileReference[]> => {
    const params = new URLSearchParams();
    if (query?.trim()) params.set("query", query.trim());
    const suffix = params.size === 0 ? "" : `?${params.toString()}`;
    return (await request<{ sessions: SessionFileReference[] }>(`/api/workspaces/${workspaceId}/session-files${suffix}`)).sessions;
  },
  workspaceDirectory: async (workspaceId: string, path?: string): Promise<WorkspaceDirectoryListing> => {
    const params = new URLSearchParams();
    if (path !== undefined && path.trim() !== "") params.set("path", path);
    const suffix = params.size === 0 ? "" : `?${params.toString()}`;
    return (await request<{ directory: WorkspaceDirectoryListing }>(`/api/workspaces/${workspaceId}/directory${suffix}`)).directory;
  },
  workspaceFile: async (workspaceId: string, path: string): Promise<WorkspaceFileContent> => {
    const params = new URLSearchParams({ path });
    return (await request<{ file: WorkspaceFileContent }>(`/api/workspaces/${workspaceId}/file?${params.toString()}`)).file;
  },
  textFile: async (path: string, cwd?: string, check = false): Promise<WorkspaceFileContent> => {
    const params = new URLSearchParams({ path, text: check ? "check" : "1" });
    if (cwd !== undefined && cwd !== "") params.set("cwd", cwd);
    return (await request<{ file: WorkspaceFileContent }>(`/api/files?${params.toString()}`)).file;
  },
  removeWorkspaceEntry: async (workspaceId: string, path: string): Promise<void> => {
    const params = new URLSearchParams({ path });
    await request(`/api/workspaces/${workspaceId}/entry?${params.toString()}`, { method: "DELETE" });
  },
  commands: async (ref: SessionRef): Promise<ComposerCommand[]> => (await request<{ commands: ComposerCommand[] }>(`${sessionPath(ref)}/commands`)).commands,
  createSession: async (workspaceId: string): Promise<SessionSummary> => (await request<{ session: SessionSummary }>(`/api/workspaces/${workspaceId}/sessions`, { method: "POST", body: "{}" })).session,
  cleanupSessions: async (workspaceId: string, keepSessionId?: string): Promise<SessionCleanupResult> => request(`/api/workspaces/${workspaceId}/sessions/cleanup`, { method: "POST", body: JSON.stringify(keepSessionId === undefined ? {} : { keepSessionId }) }),
  forkSession: async (ref: SessionRef, messageId?: string): Promise<SessionSummary> => (await request<{ session: SessionSummary }>(`${sessionPath(ref)}/fork`, { method: "POST", body: JSON.stringify(messageId === undefined ? {} : { messageId }) })).session,
  peekSideChat: async (ref: SessionRef): Promise<SessionSummary | null> => (await request<{ session: SessionSummary | null }>(`${sessionPath(ref)}/side-chat`)).session,
  ensureSideChat: async (ref: SessionRef): Promise<SessionSummary> => (await request<{ session: SessionSummary }>(`${sessionPath(ref)}/side-chat`, { method: "POST", body: "{}" })).session,
  resetSideChat: async (ref: SessionRef): Promise<SessionSummary> => (await request<{ session: SessionSummary }>(`${sessionPath(ref)}/side-chat/reset`, { method: "POST", body: "{}" })).session,
  removeSession: async (ref: SessionRef): Promise<void> => { await request(sessionPath(ref), { method: "DELETE" }); },
  renameSession: async (ref: SessionRef, name: string): Promise<SessionSummary> => (await request<{ session: SessionSummary }>(sessionPath(ref), { method: "PATCH", body: JSON.stringify({ name }) })).session,
  setSessionStarred: async (ref: SessionRef, starred: boolean): Promise<SessionSummary> => (await request<{ session: SessionSummary }>(sessionPath(ref), { method: "PATCH", body: JSON.stringify({ starred }) })).session,
  markSessionViewed: async (ref: SessionRef): Promise<SessionSummary> => (await request<{ session: SessionSummary }>(`${sessionPath(ref)}/viewed`, { method: "POST", body: "{}" })).session,
  timeline: async (ref: SessionRef, before?: number, limit?: number): Promise<TimelinePage> => {
    const params = new URLSearchParams();
    if (before !== undefined) params.set("before", String(before));
    if (limit !== undefined) params.set("limit", String(limit));
    const query = params.size === 0 ? "" : `?${params.toString()}`;
    return request(`${sessionPath(ref)}/timeline${query}`);
  },
  subagentTimeline: async (ref: SessionRef, threadSessionId: string, path: string, before?: number, limit?: number): Promise<TimelinePage> => {
    const params = new URLSearchParams({ path });
    if (before !== undefined) params.set("before", String(before));
    if (limit !== undefined) params.set("limit", String(limit));
    return request(`${sessionPath(ref)}/subagent-threads/${encodeURIComponent(threadSessionId)}/timeline?${params.toString()}`);
  },
  stopSubagent: async (ref: SessionRef, path: string): Promise<void> => {
    await request(`${sessionPath(ref)}/subagent-threads/stop`, { method: "POST", body: JSON.stringify({ path }) });
  },
  userMessages: async (ref: SessionRef): Promise<{ messages: UserMessageOutline[] }> => request(`${sessionPath(ref)}/user-messages`),
  runtime: async (ref: SessionRef): Promise<SessionStreamSnapshot> => request(`${sessionPath(ref)}/runtime`),
  setModel: async (ref: SessionRef, model: Pick<ModelDescriptor, "provider" | "id">): Promise<ModelDescriptor> => (await request<{ model: ModelDescriptor }>(`${sessionPath(ref)}/model`, { method: "PUT", body: JSON.stringify({ provider: model.provider, modelId: model.id }) })).model,
  setThinkingLevel: async (ref: SessionRef, level: ThinkingLevel): Promise<SessionThinkingSnapshot> => (await request<{ thinking: SessionThinkingSnapshot }>(`${sessionPath(ref)}/thinking`, { method: "PUT", body: JSON.stringify({ level }) })).thinking,
  prompt: async (ref: SessionRef, text: string, clientRequestId: string, images?: ImageAttachment[], behavior?: "steer" | "followUp"): Promise<PromptAccepted | QueuedPromptAccepted> => request(`${sessionPath(ref)}/prompt`, {
    method: "POST",
    body: JSON.stringify({
      text,
      clientRequestId,
      ...(images === undefined || images.length === 0 ? {} : { images }),
      ...(behavior === undefined ? {} : { behavior }),
    }),
  }),
  dequeueQueue: async (ref: SessionRef): Promise<{ steering: QueuedMessage[]; followUp: QueuedMessage[] }> => request(`${sessionPath(ref)}/queue/dequeue`, { method: "POST", body: "{}" }),
  removeQueued: async (ref: SessionRef, messageId: string): Promise<{ removed?: QueuedMessage }> => request(`${sessionPath(ref)}/queue/${encodeURIComponent(messageId)}`, { method: "DELETE" }),
  setQueuedKind: async (ref: SessionRef, messageId: string, kind: "steer" | "followUp"): Promise<{ updated?: QueuedMessage }> => request(`${sessionPath(ref)}/queue/${encodeURIComponent(messageId)}`, { method: "PATCH", body: JSON.stringify({ kind }) }),
  editAndResend: async (ref: SessionRef, messageId: string, text: string, clientRequestId: string, images?: ImageAttachment[]): Promise<PromptAccepted> => request(`${sessionPath(ref)}/edit-and-resend`, {
    method: "POST",
    body: JSON.stringify({ messageId, text, clientRequestId, ...(images === undefined || images.length === 0 ? {} : { images }) }),
  }),
  compact: async (ref: SessionRef, customInstructions?: string, clientRequestId?: string): Promise<CompactAccepted> => request(`${sessionPath(ref)}/compact`, {
    method: "POST",
    body: JSON.stringify({
      ...(customInstructions === undefined ? {} : { customInstructions }),
      ...(clientRequestId === undefined ? {} : { clientRequestId }),
    }),
  }),
  bash: async (ref: SessionRef, command: string, excludeFromContext: boolean, clientRequestId: string): Promise<BashAccepted> => request(`${sessionPath(ref)}/bash`, {
    method: "POST",
    body: JSON.stringify({ command, excludeFromContext, clientRequestId }),
  }),
  dismissInterrupted: async (ref: SessionRef): Promise<void> => { await request(`${sessionPath(ref)}/interrupted/dismiss`, { method: "POST", body: "{}" }); },
  abort: async (ref: SessionRef, runId?: string): Promise<{ aborted: true; dequeued?: { steering: QueuedMessage[]; followUp: QueuedMessage[] } }> => request(`${sessionPath(ref)}/abort`, { method: "POST", body: JSON.stringify(runId === undefined ? {} : { runId }) }),
  respondExtensionUi: async (ref: SessionRef, id: string, response: { value?: string; confirmed?: boolean; cancelled?: boolean }): Promise<void> => {
    await request(`${sessionPath(ref)}/extension-ui`, { method: "POST", body: JSON.stringify({ id, ...response }) });
  },
  takeRestoredQueue: async (ref: SessionRef): Promise<string[]> => (await request<{ texts: string[] }>(`${sessionPath(ref)}/restored-queue`, { method: "POST", body: "{}" })).texts,
  selfRestart: async (): Promise<{ restarting: boolean }> => request("/api/self/restart", { method: "POST" }),
  systemInfo: async (): Promise<SystemInfo> => request("/api/system/info"),
  recoveries: async (): Promise<RecoveryNotice[]> => (await request<{ recoveries: RecoveryNotice[] }>("/api/system/recoveries")).recoveries,
};

export function sessionPath(ref: SessionRef): string {
  return `/api/workspaces/${ref.workspaceId}/sessions/${ref.sessionId}`;
}

/** 构造 /api/files 的 URL：内联预览或下载本地文件（相对路径以 cwd 为基准）。 */
export function workspaceFileUrl(cwd: string, path: string, options: { download?: boolean } = {}): string {
  const params = new URLSearchParams({ path });
  if (cwd !== "") params.set("cwd", cwd);
  if (options.download === true) params.set("download", "1");
  return `/api/files?${params.toString()}`;
}

export function socketUrl(path: string): string {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}${path}`;
}
