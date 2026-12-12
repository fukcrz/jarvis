import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { ArrowLeft, ChevronDown, Folder, FolderPlus, MoreVertical, Pencil, Plus } from "lucide-react";
import type { ComposerCommand, GlobalEvent, ImageAttachment, MessageTimelineItem, ModelDescriptor, RunState, SessionFileReference, SessionRef, SessionSummary, SubagentRecord, ThinkingLevel, Workspace, WorkspaceFile } from "../shared/protocol";
import { api, isSessionConflict, notifyUnauthorized } from "./api";
import { listenDesktopOpenSession } from "./desktop";
import { PromptEditor } from "./components/prompt-editor";
import { ModelSelector } from "./components/model-selector";
import { SubagentStatus } from "./components/subagent-status";
import { ThinkingSelector } from "./components/thinking-selector";
import { Sidebar } from "./components/sidebar";
import { SessionContextMenu, type SessionContextMenuTarget } from "./components/session-context-menu";
import { ProjectContextMenu, type ProjectContextMenuTarget } from "./components/project-context-menu";
import { MobileActionSheet, type MobileActionTarget } from "./components/mobile-action-sheet";
import { MobileSessionSwitcher } from "./components/mobile-navigation";
import { SessionSearchDialog } from "./components/session-search-dialog";
import { Timeline } from "./components/timeline";
import { SettingsPage } from "./components/settings-page";
import { FileBrowser } from "./components/file-browser";
import { SideChatPanel, SideChatToggle } from "./components/side-chat-panel";
import { RightDock, SubagentToggle, persistDockOpenState, persistDockTab, readDockOpenState, readDockTab, type RightDockTab } from "./components/right-dock";
import { SubagentPanel } from "./components/subagent-panel";
import { runningThreadCount, mergeLiveSubagentThreads, subagentPanelThreads, threadFromRecord } from "./lib/subagent-panel";
import { SubagentDetail } from "./components/subagent-detail";
import { ExtensionPanels, ExtensionToasts } from "./components/extension-chrome";
import { ContextButton } from "./components/context-button";
import { Button } from "./components/ui/button";
import { Dialog, DialogContent } from "./components/ui/dialog";
import { WorkspaceDialog } from "./components/workspace-dialog";
import { Tooltip } from "./components/ui/tooltip";
import { installBodyPointerEventsGuard, installTextSelectionGuard, installTouchFocusGuard } from "./lib/pointer-events";
import { installVisualViewportHeight } from "./lib/visual-viewport";
import { isSettingsPath } from "./lib/settings-routes";
import {
  clearIdleAttention,
  mergeSession,
  mergeSessionSnapshots,
  retainSessionListCopy,
  sessionKey,
  withoutDraft,
  withoutKeys,
  withoutSession,
} from "./lib/socket-sync";
import { isChatPath, pathParams, readDrafts, readExpandedWorkspaces, readSessionFocusMode, routeSessionMissing, SESSION_FOCUS_STORAGE_KEY, sessionRouteNeedsSync } from "./lib/app-storage";
import { markSessionUserActivity, mergeWorkspace, sessionCleanupConfirmMessage } from "./lib/session-list";
import { composerImageAttachments, sameImageAttachments } from "./lib/image";
import { mergeQueuedMessagesIntoDraft } from "./lib/composer-draft";
import { errorMessage, isEmptySession, isSessionInFocusWindow, randomUUID, parseBashCommand, reorderById, sessionCleanupTargets, sessionLabel } from "./lib/utils";
import { reportClientIssue, selectionIssueDetail } from "./lib/client-diagnostics";
import { reachSubagentCard } from "./lib/subagents";
import { useIsMobile } from "./hooks/use-is-mobile";
import { useSessionStream } from "./hooks/use-session-stream";
import { SIDEBAR_MAX_WIDTH, SIDEBAR_MIN_WIDTH, useSidebarResize } from "./hooks/use-sidebar-resize";
import { useSideChatResize } from "./hooks/use-side-chat-resize";
import { useWorkspaceEvents } from "./hooks/use-workspace-events";
import { useGlobalEvents } from "./hooks/use-global-events";
import { extensionToastDuration, type ExtensionToast } from "./extension-notifications";

const COMMAND_RETRY_BASE_DELAY_MS = 750;
const COMMAND_RETRY_MAX_DELAY_MS = 10_000;
const EMPTY_COMPOSER_COMMANDS: ComposerCommand[] = [];

export function App() {
  const location = useLocation();
  const navigate = useNavigate();
  useEffect(() => listenDesktopOpenSession((nextWorkspaceId, nextSessionId) => {
    navigate(`/chat/${nextWorkspaceId}/${nextSessionId}`);
  }), [navigate]);
  const initialPath = pathParams(location.pathname);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  // 会话列表基准快照可能晚于会话事件返回：快照在途时创建/删除的会话以事件流
  // 为准，应用快照时合并而非整体覆盖，避免新建的会话被陈旧快照抹掉。
  const deletedSessionsRef = useRef<Record<string, Set<string>>>({});
  const viewedIdleKeysRef = useRef(new Set<string>());
  const [workspaceId, setWorkspaceId] = useState<string | undefined>(() => initialPath.workspaceId ?? window.localStorage.getItem("jarvis.workspace") ?? undefined);
  const [sessionsByWorkspace, setSessionsByWorkspace] = useState<Record<string, SessionSummary[]>>({});
  const [sessionId, setSessionId] = useState<string | undefined>(() => initialPath.sessionId ?? window.localStorage.getItem("jarvis.session") ?? undefined);
  const [expandedWorkspaceIds, setExpandedWorkspaceIds] = useState<Record<string, boolean>>(() => readExpandedWorkspaces());
  const { sidebarWidth, sidebarResizing, startSidebarResize, resizeSidebarWithKeyboard, stopSidebarResize } = useSidebarResize();
  const { sideChatWidth, sideChatResizing, startSideChatResize, resizeSideChatWithKeyboard, resetSideChatWidth, stopSideChatResize } = useSideChatResize();
  const [focusMode, setFocusMode] = useState(readSessionFocusMode);
  const [focusNow, setFocusNow] = useState(Date.now());
  const [loading, setLoading] = useState(true);
  const [assistantName, setAssistantName] = useState("Jarvis");
  const [settingsRefreshKeys, setSettingsRefreshKeys] = useState({ models: 0, tunnel: 0, security: 0 });
  const [pageError, setPageError] = useState<string | undefined>();
  const [globalExtensionToasts, setGlobalExtensionToasts] = useState<ExtensionToast[]>([]);
  const [sessionNotice, setSessionNotice] = useState<string | undefined>();
  const [workspaceDialogOpen, setWorkspaceDialogOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState<{ workspaceId: string; session: SessionSummary } | undefined>();
  const [renameValue, setRenameValue] = useState("");
  const [projectRenameTarget, setProjectRenameTarget] = useState<Workspace | undefined>();
  const [projectRenameValue, setProjectRenameValue] = useState("");
  const [projectRemoveTarget, setProjectRemoveTarget] = useState<Workspace | undefined>();
  const [projectRemovePending, setProjectRemovePending] = useState(false);
  const [sessionCleanupTarget, setSessionCleanupTarget] = useState<Workspace | undefined>();
  const [sessionCleanupPending, setSessionCleanupPending] = useState(false);
  const [workspaceOrderPending, setWorkspaceOrderPending] = useState(false);
  const workspaceOrderRequestRef = useRef<number | undefined>(undefined);
  const workspaceOrderSequenceRef = useRef(0);
  // Mobile uses the global session list as its home: #/projects and #/chat/:workspaceId/:sessionId.
  const isSettingsPage = isSettingsPath(location.pathname);
  const isChatPage = isChatPath(location.pathname);
  const mobilePage: "sessions" | "chat" | "settings" = isSettingsPage ? "settings" : isChatPage ? "chat" : "sessions";
  const [filesWorkspaceId, setFilesWorkspaceId] = useState<string | undefined>();
  const [sideChatOpenBySession, setSideChatOpenBySession] = useState<Record<string, boolean>>(readDockOpenState);
  const [sideChatRunState, setSideChatRunState] = useState<RunState | undefined>();
  // Prevent repeated clicks from stacking unused sessions in the same workspace.
  const creatingSessionWorkspacesRef = useRef(new Set<string>());
  const previousSessionStatusRef = useRef<{ key?: string; runState?: string }>({});
  const isMobile = useIsMobile();
  const viewingTranscript = !isMobile || isChatPage;


  // The URL is the source of truth for the selected workspace/session.
  useEffect(() => {
    const { workspaceId: pathWorkspaceId, sessionId: pathSessionId } = pathParams(location.pathname);
    if (pathWorkspaceId !== undefined && pathWorkspaceId !== workspaceId) setWorkspaceId(pathWorkspaceId);
    // 路由指向的会话已从列表消失（刚删除）：不要写回 state，交给过期路由校正那次 effect。
    if (routeSessionMissing(pathSessionId, pathWorkspaceId === undefined ? undefined : sessionsByWorkspace[pathWorkspaceId])) return;
    if (isMobile) {
      if (pathSessionId !== sessionId) setSessionId(pathSessionId);
    } else if (pathSessionId !== undefined && pathSessionId !== sessionId) {
      setSessionId(pathSessionId);
    }
  }, [isMobile, location.pathname, workspaceId, sessionId, sessionsByWorkspace]);

  // First visit (empty hash): mobile lands on the global session list; desktop restores its previous workspace.
  useEffect(() => {
    if (location.pathname !== "/") return;
    if (isMobile) {
      navigate("/projects", { replace: true });
      return;
    }
    const restoredWorkspace = window.localStorage.getItem("jarvis.workspace");
    const restoredSession = window.localStorage.getItem("jarvis.session");
    if (restoredWorkspace !== null && restoredSession !== null) navigate(`/chat/${restoredWorkspace}/${restoredSession}`, { replace: true });
    else if (restoredWorkspace !== null) navigate(`/sessions/${restoredWorkspace}`, { replace: true });
    else navigate("/projects", { replace: true });
  }, [isMobile, location.pathname, navigate]);

  const [modelSwitchPending, setModelSwitchPending] = useState(false);
  const [thinkingLevelPending, setThinkingLevelPending] = useState(false);
  const [compactionPending, setCompactionPending] = useState(false);
  const [compactionRequest, setCompactionRequest] = useState<{ runId: string; baselineSeq: number }>();
  const [drafts, setDrafts] = useState<Record<string, string>>(() => readDrafts());
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const [draftNonce, setDraftNonce] = useState(0);
  const [attachmentsBySession, setAttachmentsBySession] = useState<Record<string, ImageAttachment[]>>({});
  const attachmentsBySessionRef = useRef(attachmentsBySession);
  attachmentsBySessionRef.current = attachmentsBySession;
  const [editingMessage, setEditingMessage] = useState<{ id: string; sessionId: string; draft: string; attachments: ImageAttachment[] }>();
  const [editDraftInjection, setEditDraftInjection] = useState<{ text: string; nonce: number }>();
  const [forkTarget, setForkTarget] = useState<Extract<import("../shared/protocol").TimelineItem, { kind: "message" }>>();
  const [forkPending, setForkPending] = useState(false);
  const [sessionMenu, setSessionMenu] = useState<SessionContextMenuTarget | undefined>();
  const [projectMenu, setProjectMenu] = useState<ProjectContextMenuTarget | undefined>();
  const [mobileActionTarget, setMobileActionTarget] = useState<MobileActionTarget | undefined>();
  const [userNavigatorOpen, setUserNavigatorOpen] = useState(false);
  const deletingSessionsRef = useRef(new Set<string>());
  const [composerCommands, setComposerCommands] = useState<{ sessionKey: string; items: ComposerCommand[] } | undefined>();
  // 移动端：非底部输入框聚焦时收起输入栏（见 PromptEditor）。
  const [composerCollapsed, setComposerCollapsed] = useState(false);
  const composerFocusRef = useRef<(() => void) | undefined>(undefined);
  // 桌面端：新建会话（含复用空会话、创建分支）后自动聚焦输入框，PromptEditor 挂载时消费。
  const [newSessionFocusId, setNewSessionFocusId] = useState<string | undefined>();
  const workspacesRef = useRef(workspaces);
  workspacesRef.current = workspaces;
  const sessionsByWorkspaceRef = useRef(sessionsByWorkspace);
  sessionsByWorkspaceRef.current = sessionsByWorkspace;
  const selectionRef = useRef({ workspaceId, sessionId, pathname: location.pathname, navigate });
  selectionRef.current = { workspaceId, sessionId, pathname: location.pathname, navigate };
  const workspaceLoadGenerationRef = useRef(0);
  const sessionLoadGenerationRef = useRef(new Map<string, number>());
  const settingsLoadGenerationRef = useRef(0);
  const workspaceIdsKey = JSON.stringify(workspaces.map((workspace) => workspace.id).sort());

  const selectedWorkspace = workspaces.find((workspace) => workspace.id === workspaceId);
  const selectedSession = selectedWorkspace === undefined
    ? undefined
    : (sessionsByWorkspace[selectedWorkspace.id] ?? []).find((session) => session.id === sessionId);
  const selectedRef = useMemo<SessionRef | undefined>(() => selectedWorkspace === undefined || selectedSession === undefined
    ? undefined
    : { workspaceId: selectedWorkspace.id, sessionId: selectedSession.id }, [selectedWorkspace?.id, selectedSession?.id]);
  // 点击会话后自检用：记录当前真正生效的选中项。
  const appliedSelectionRef = useRef({ selectedWorkspaceId: selectedWorkspace?.id, selectedSessionId: selectedSession?.id });
  appliedSelectionRef.current = { selectedWorkspaceId: selectedWorkspace?.id, selectedSessionId: selectedSession?.id };
  const selectionCheckRef = useRef(0);
  const selectedSessionId = selectedRef?.sessionId;
  const selectedRefKey = selectedRef === undefined ? undefined : `${selectedRef.workspaceId}:${selectedRef.sessionId}`;
  const sideChatOpen = selectedRefKey !== undefined && sideChatOpenBySession[selectedRefKey] === true;
  const [dockTab, setDockTabState] = useState<RightDockTab>(readDockTab);
  const setDockTab = useCallback((tab: RightDockTab) => {
    setDockTabState(tab);
    persistDockTab(tab);
  }, []);
  // 从时间线记录点进来的线程：右侧栏据此直接打开详情，移动端开同一个详情的对话框。
  const [subagentRecordDetail, setSubagentRecordDetail] = useState<SubagentRecord | undefined>();
  useEffect(() => { setSubagentRecordDetail(undefined); }, [selectedRefKey]);
  const setSideChatOpen = useCallback((open: boolean | ((current: boolean) => boolean), ref: SessionRef | undefined = selectedRef) => {
    if (ref === undefined) return;
    const key = `${ref.workspaceId}:${ref.sessionId}`;
    setSideChatOpenBySession((current) => {
      const nextOpen = typeof open === "function" ? open(current[key] === true) : open;
      if (current[key] === nextOpen) return current;
      const next = { ...current, [key]: nextOpen };
      persistDockOpenState(next);
      return next;
    });
  }, [selectedRef]);
  const visibleSessionsByWorkspace = useMemo<Record<string, SessionSummary[]>>(() => {
    if (!focusMode) return sessionsByWorkspace;
    return Object.fromEntries(Object.entries(sessionsByWorkspace).map(([id, sessions]) => [id, sessions.filter((session) => isSessionInFocusWindow(session, focusNow, selectedSessionId))]));
  }, [focusMode, focusNow, selectedSessionId, sessionsByWorkspace]);
  const visibleWorkspaces = useMemo(() => {
    if (!focusMode) return workspaces;
    return workspaces.filter((workspace) => {
      const sessions = visibleSessionsByWorkspace[workspace.id];
      return sessions === undefined || sessions.length > 0;
    });
  }, [focusMode, visibleSessionsByWorkspace, workspaces]);
  const selectedComposerCommands = composerCommands !== undefined && composerCommands.sessionKey === selectedRefKey ? composerCommands.items : EMPTY_COMPOSER_COMMANDS;
  const selectedDraft = selectedSessionId === undefined ? "" : drafts[selectedSessionId] ?? "";
  const updateDraft = useCallback((id: string, value: string, external = false) => {
    if (draftsRef.current[id] === value) return;
    draftsRef.current = { ...draftsRef.current, [id]: value };
    setDrafts((current) => current[id] === value ? current : { ...current, [id]: value });
    if (external) setDraftNonce((nonce) => nonce + 1);
  }, []);
  const updateSelectedDraft = useCallback((value: string, external = false) => {
    if (selectedSessionId !== undefined) updateDraft(selectedSessionId, value, external);
  }, [selectedSessionId, updateDraft]);
  // 服务重启前还在排队、没发出的消息：打开会话时放回输入框（只放一次）。
  useEffect(() => {
    if (selectedRef === undefined) return;
    const ref = selectedRef;
    let disposed = false;
    void api.takeRestoredQueue(ref).then((texts) => {
      if (disposed || texts.length === 0) return;
      const current = draftsRef.current[ref.sessionId] ?? "";
      const missing = texts.filter((text) => !current.includes(text));
      if (missing.length === 0) return;
      updateDraft(ref.sessionId, [current, ...missing].filter((text) => text.trim() !== "").join("\n\n"), true);
      setSessionNotice(`已把重启前没发出的 ${String(missing.length)} 条排队消息放回输入框`);
    }).catch(() => undefined);
    return () => { disposed = true; };
  }, [selectedRef, updateDraft]);
  const selectedAttachments = selectedSessionId === undefined ? [] : attachmentsBySession[selectedSessionId] ?? [];
  const updateSelectedAttachments = useCallback((value: ImageAttachment[]) => {
    if (selectedSessionId === undefined) return;
    attachmentsBySessionRef.current = { ...attachmentsBySessionRef.current, [selectedSessionId]: value };
    setAttachmentsBySession((current) => {
      const existing = current[selectedSessionId] ?? [];
      if (sameImageAttachments(existing, value)) return current;
      return { ...current, [selectedSessionId]: value };
    });
  }, [selectedSessionId]);
  const closeSessionMenu = useCallback(() => { setSessionMenu(undefined); }, []);
  const closeProjectMenu = useCallback(() => { setProjectMenu(undefined); }, []);
  useEffect(() => {
    try {
      window.localStorage.setItem(SESSION_FOCUS_STORAGE_KEY, String(focusMode));
    } catch {
      // The current view still works when browser storage is unavailable.
    }
  }, [focusMode]);
  useEffect(() => {
    if (!focusMode) return;
    setFocusNow(Date.now());
    const timer = window.setInterval(() => setFocusNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, [focusMode]);
  // The stream owns the authoritative runtime model snapshot and realtime changes.
  const stream = useSessionStream(isSettingsPage || !viewingTranscript ? undefined : selectedRef, assistantName, selectedSession?.name ?? undefined);
  useEffect(() => {
    if (isSettingsPage || (filesWorkspaceId !== undefined && !workspaces.some((workspace) => workspace.id === filesWorkspaceId))) {
      setFilesWorkspaceId(undefined);
    }
  }, [filesWorkspaceId, isSettingsPage, workspaces]);
  const recoverSessionConflict = useCallback(async (error: unknown): Promise<boolean> => {
    if (!isSessionConflict(error)) return false;
    setSessionNotice("会话状态已同步");
    await stream.refresh().catch(() => undefined);
    return true;
  }, [stream.refresh]);

  useEffect(() => {
    const restoreBodyPointerEvents = installBodyPointerEventsGuard();
    const removeTouchFocusGuard = installTouchFocusGuard();
    const removeTextSelectionGuard = installTextSelectionGuard();
    return () => {
      restoreBodyPointerEvents();
      removeTouchFocusGuard();
      removeTextSelectionGuard();
    };
  }, []);

  // --vvh follows the visual viewport so mobile layouts shrink under the keyboard.
  // CSS falls back to 100dvh when visualViewport is missing.
  useEffect(() => installVisualViewportHeight(), []);

  // 移动端：其他输入框（扩展输入等）聚焦时收起底部输入栏，
  // 避免键盘顶起后两个输入框竞争垂直空间；失焦后恢复。
  useEffect(() => {
    if (!isMobile) {
      setComposerCollapsed(false);
      return;
    }
    const isEditable = (element: Element | null): boolean =>
      element !== null && (element instanceof HTMLElement && element.isContentEditable || element.matches("input, textarea"));
    const inComposer = (element: Element | null): boolean =>
      element !== null && element.closest(".composer") !== null;
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof Element) || !isEditable(target) || inComposer(target)) return;
      // 仅当聊天页输入栏存在时折叠（会话列表页没有输入栏）。
      if (document.querySelector(".composer") === null) return;
      setComposerCollapsed(true);
    };
    const onFocusOut = () => {
      const active = document.activeElement;
      if (!isEditable(active) || inComposer(active)) setComposerCollapsed(false);
    };
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("focusout", onFocusOut);
    return () => {
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("focusout", onFocusOut);
    };
  }, [isMobile]);

  useEffect(() => {
    setModelSwitchPending(false);
    setThinkingLevelPending(false);
    setCompactionPending(false);
    setCompactionRequest(undefined);
    setEditingMessage(undefined);
    setEditDraftInjection(undefined);
    setForkTarget(undefined);
    setForkPending(false);
    setSessionNotice(undefined);
    setPageError(undefined);
    setComposerCollapsed(false);
    setNewSessionFocusId(undefined);
  }, [selectedRef?.workspaceId, selectedRef?.sessionId]);

  useEffect(() => {
    if (sessionNotice === undefined) return;
    const timer = window.setTimeout(() => setSessionNotice(undefined), 4_000);
    return () => window.clearTimeout(timer);
  }, [sessionNotice]);

  useEffect(() => {
    if (selectedRef === undefined || selectedRefKey === undefined || stream.connection !== "live") return;
    const ref = selectedRef;
    const sessionKey = selectedRefKey;
    let disposed = false;
    let retryTimer: number | undefined;
    let attempt = 0;
    const loadCommands = async () => {
      try {
        const commands = await api.commands(ref);
        if (disposed) return;
        attempt = 0;
        setComposerCommands({ sessionKey, items: commands });
      } catch {
        if (disposed) return;
        const delay = Math.min(COMMAND_RETRY_BASE_DELAY_MS * 2 ** attempt, COMMAND_RETRY_MAX_DELAY_MS);
        attempt += 1;
        retryTimer = window.setTimeout(() => { void loadCommands(); }, delay);
      }
    };
    void loadCommands();
    return () => {
      disposed = true;
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
    };
  }, [selectedRef, selectedRefKey, stream.connection]);

  const clearRemovedSessionState = useCallback((removedIds: ReadonlySet<string>) => {
    if (removedIds.size === 0) return;
    setDrafts((current) => withoutKeys(current, removedIds));
    setAttachmentsBySession((current) => withoutKeys(current, removedIds));
    setRenameTarget((current) => current !== undefined && removedIds.has(current.session.id) ? undefined : current);
    setSessionMenu((current) => current !== undefined && removedIds.has(current.session.id) ? undefined : current);
    setMobileActionTarget((current) => current?.kind === "session" && removedIds.has(current.session.id) ? undefined : current);
    setNewSessionFocusId((current) => current !== undefined && removedIds.has(current) ? undefined : current);
  }, []);

  const applyWorkspaceRegistry = useCallback((values: Workspace[]) => {
    const remainingIds = new Set(values.map((workspace) => workspace.id));
    const removedIds = new Set([
      ...workspacesRef.current.map((workspace) => workspace.id),
      ...Object.keys(sessionsByWorkspaceRef.current),
    ].filter((id) => !remainingIds.has(id)));
    const removedSessionIds = new Set<string>();
    for (const id of removedIds) {
      for (const session of sessionsByWorkspaceRef.current[id] ?? []) removedSessionIds.add(session.id);
      for (const sessionId of deletedSessionsRef.current[id] ?? []) removedSessionIds.add(sessionId);
      delete deletedSessionsRef.current[id];
      sessionLoadGenerationRef.current.delete(id);
      creatingSessionWorkspacesRef.current.delete(id);
    }
    for (const key of viewedIdleKeysRef.current) {
      if (removedIds.has(key.split(":")[0] ?? "")) viewedIdleKeysRef.current.delete(key);
    }
    clearRemovedSessionState(removedSessionIds);
    setSessionsByWorkspace((current) => withoutKeys(current, removedIds));
    setExpandedWorkspaceIds((current) => withoutKeys(current, removedIds));
    setProjectMenu((current) => current !== undefined && removedIds.has(current.workspace.id) ? undefined : current);
    setMobileActionTarget((current) => current?.kind === "project" && removedIds.has(current.workspace.id) ? undefined : current);
    setProjectRenameTarget((current) => current !== undefined && removedIds.has(current.id) ? undefined : current);
    setProjectRemoveTarget((current) => current !== undefined && removedIds.has(current.id) ? undefined : current);
    setSessionCleanupTarget((current) => current !== undefined && removedIds.has(current.id) ? undefined : current);
    setFilesWorkspaceId((current) => current !== undefined && !remainingIds.has(current) ? undefined : current);
    setGlobalExtensionToasts((current) => current.filter((toast) => toast.workspaceId === undefined || remainingIds.has(toast.workspaceId)));
    const selected = selectionRef.current;
    if (selected.workspaceId !== undefined && !remainingIds.has(selected.workspaceId)) {
      setSessionId(undefined);
      setSideChatOpen(false);
      setSideChatRunState(undefined);
    }
    workspacesRef.current = values;
    setWorkspaces(values);
    setWorkspaceId((current) => current !== undefined && remainingIds.has(current) ? current : values[0]?.id);
    const route = pathParams(selected.pathname);
    if (route.workspaceId !== undefined && !remainingIds.has(route.workspaceId)) selected.navigate("/projects", { replace: true });
  }, [clearRemovedSessionState]);

  const loadWorkspaces = useCallback(async () => {
    const generation = ++workspaceLoadGenerationRef.current;
    try {
      const values = await api.listWorkspaces();
      if (generation !== workspaceLoadGenerationRef.current) return undefined;
      applyWorkspaceRegistry(values);
      setLoading(false);
      return values;
    } catch (error) {
      if (generation !== workspaceLoadGenerationRef.current) return undefined;
      setLoading(false);
      throw error;
    }
  }, [applyWorkspaceRegistry]);

  const refreshSettings = useCallback(async () => {
    const generation = ++settingsLoadGenerationRef.current;
    try {
      const settings = await api.settings();
      if (generation === settingsLoadGenerationRef.current) setAssistantName(settings.assistantName);
    } catch (error) {
      if (generation !== settingsLoadGenerationRef.current) return;
      throw error;
    }
  }, []);

  const reorderWorkspaces = useCallback((sourceId: string, targetId: string, placeAfter: boolean): void => {
    if (workspaceOrderRequestRef.current !== undefined) return;
    const previous = workspaces;
    const next = reorderById(previous, sourceId, targetId, placeAfter);
    if (next === undefined) return;
    const requestId = ++workspaceOrderSequenceRef.current;
    workspaceOrderRequestRef.current = requestId;
    setWorkspaceOrderPending(true);
    setWorkspaces(next);
    void api.reorderWorkspaces(next.map((workspace) => workspace.id)).then((saved) => {
      if (workspaceOrderRequestRef.current !== requestId) return;
      setWorkspaces(saved);
    }).catch((error: unknown) => {
      if (workspaceOrderRequestRef.current !== requestId) return;
      setWorkspaces((current) => current.map((workspace) => workspace.id).join() === next.map((workspace) => workspace.id).join() ? previous : current);
      setPageError(errorMessage(error, "工作区排序失败"));
    }).finally(() => {
      if (workspaceOrderRequestRef.current !== requestId) return;
      workspaceOrderRequestRef.current = undefined;
      setWorkspaceOrderPending(false);
    });
  }, [workspaces]);

  const resyncWorkspaceSessions = useCallback(async (workspaceId: string) => {
    if (!workspacesRef.current.some((workspace) => workspace.id === workspaceId)) return;
    const generation = (sessionLoadGenerationRef.current.get(workspaceId) ?? 0) + 1;
    sessionLoadGenerationRef.current.set(workspaceId, generation);
    const baseline = sessionsByWorkspaceRef.current;
    try {
      const sessions = await api.listSessions(workspaceId);
      if (sessionLoadGenerationRef.current.get(workspaceId) !== generation || !workspacesRef.current.some((workspace) => workspace.id === workspaceId)) return;
      setSessionsByWorkspace((current) => ({
        ...current,
        ...mergeSessionSnapshots(current, { [workspaceId]: sessions }, [workspaceId], deletedSessionsRef.current, viewedIdleKeysRef.current, baseline),
      }));
    } catch {
      // 断线、认证失效或工作区刚被删除时，下一次全局恢复会重新读取。
    }
  }, []);

  // 移动端全文搜索：跨项目并行查询，服务端对会话正文做全文匹配。
  const searchSessions = useCallback(async (query: string): Promise<Record<string, SessionSummary[]>> => {
    const entries = await Promise.all(workspaces.map(async (workspace) => [workspace.id, await api.listSessions(workspace.id, query)] as const));
    return Object.fromEntries(entries);
  }, [workspaces]);

  useEffect(() => {
    let disposed = false;
    void loadWorkspaces().catch((error: unknown) => {
      if (!disposed) setPageError(errorMessage(error, "无法加载应用设置"));
    });
    void refreshSettings().catch((error: unknown) => {
      if (!disposed) setPageError(errorMessage(error, "无法加载应用设置"));
    });
    return () => { disposed = true; };
  }, [loadWorkspaces, refreshSettings]);

  useEffect(() => {
    if (workspaces.length === 0) {
      setSessionsByWorkspace({});
      return;
    }
    for (const workspace of workspacesRef.current) void resyncWorkspaceSessions(workspace.id);
  }, [workspaceIdsKey, resyncWorkspaceSessions]);

  const previousSessionsRef = useRef<Record<string, SessionSummary[]>>({});
  useEffect(() => {
    const removedSessionIds = new Set<string>();
    for (const [id, previous] of Object.entries(previousSessionsRef.current)) {
      const currentIds = new Set((sessionsByWorkspace[id] ?? []).map((session) => session.id));
      for (const session of previous) {
        if (currentIds.has(session.id)) continue;
        removedSessionIds.add(session.id);
        viewedIdleKeysRef.current.delete(sessionKey(id, session.id));
      }
    }
    previousSessionsRef.current = sessionsByWorkspace;
    clearRemovedSessionState(removedSessionIds);
  }, [sessionsByWorkspace, clearRemovedSessionState]);

  useEffect(() => {
    const { workspaceId: pathWorkspaceId, sessionId: pathSessionId, files: filesRoute } = pathParams(location.pathname);
    if (filesRoute === true) {
      if (loading) return;
      const targetWorkspaceId = pathWorkspaceId ?? workspaceId ?? workspaces[0]?.id;
      if (targetWorkspaceId === undefined || !workspaces.some((workspace) => workspace.id === targetWorkspaceId)) {
        navigate("/projects", { replace: true });
        return;
      }
      const sessions = sessionsByWorkspace[targetWorkspaceId];
      if (sessions === undefined) return;
      const targetSessionId = sessionId !== undefined && sessions.some((session) => session.id === sessionId)
        ? sessionId
        : sessions[0]?.id;
      setFilesWorkspaceId(targetWorkspaceId);
      navigate(targetSessionId === undefined ? `/sessions/${targetWorkspaceId}` : `/chat/${targetWorkspaceId}/${targetSessionId}`, { replace: true });
      return;
    }
    if (workspaces.length === 0) {
      if (!loading) {
        if (workspaceId !== undefined) setWorkspaceId(undefined);
        if (sessionId !== undefined) setSessionId(undefined);
        // A stale URL (e.g. the last workspace was deleted) must not pin the app.
        if (pathWorkspaceId !== undefined || pathSessionId !== undefined) navigate("/projects", { replace: true });
      }
      return;
    }
    if (!loading && pathWorkspaceId !== undefined && !workspaces.some((workspace) => workspace.id === pathWorkspaceId)) {
      setSessionId(undefined);
      navigate("/projects", { replace: true });
      return;
    }
    // URL 已切到别的项目/会话时，等 state 跟上再判断过期；否则会拿上一个项目的列表把这次导航弹回 /projects。
    if (sessionRouteNeedsSync(pathWorkspaceId, pathSessionId, workspaceId, sessionId)) return;
    const workspace = workspaceId === undefined ? undefined : workspaces.find((candidate) => candidate.id === workspaceId);
    if (workspace === undefined) {
      const fallback = workspaces[0]?.id;
      if (fallback === undefined) return;
      if (pathWorkspaceId === undefined) {
        // Desktop: expanding a project in the sidebar does not navigate.
        setWorkspaceId(fallback);
      } else {
        navigate(isMobile ? "/projects" : `/sessions/${fallback}`, { replace: true });
      }
      return;
    }

    const sessions = sessionsByWorkspace[workspace.id];
    if (sessions === undefined) return;
    if (sessionId !== undefined && sessions.some((session) => session.id === sessionId)) return;
    if (isMobile) {
      if (pathSessionId !== undefined && !sessions.some((session) => session.id === pathSessionId)) {
        // The chat URL carries a stale session id (deleted, other workspace).
        setSessionId(undefined);
        navigate("/projects", { replace: true });
      } else if (pathSessionId === undefined && sessionId !== undefined && !sessions.some((session) => session.id === sessionId)) {
        // Mobile has no implicit first-session fallback; clear a stale pick.
        setSessionId(undefined);
      }
      return;
    }
    const first = sessions[0]?.id;
    if (first === undefined) {
      setSessionId(undefined);
      if (pathSessionId !== undefined) navigate(`/sessions/${workspace.id}`, { replace: true });
      return;
    }
    if (pathWorkspaceId === workspace.id && pathSessionId !== undefined) {
      // The URL points at this workspace with a stale session id: fix the URL.
      navigate(`/chat/${workspace.id}/${first}`, { replace: true });
    } else {
      // Desktop sidebar expansion is UI-only; never navigate for it.
      setSessionId(first);
    }
  }, [workspaces, sessionsByWorkspace, workspaceId, sessionId, loading, location.pathname, navigate, isMobile]);

  useEffect(() => {
    setExpandedWorkspaceIds((current) => {
      const next: Record<string, boolean> = {};
      let changed = Object.keys(current).length !== workspaces.length;
      for (const workspace of workspaces) {
        const value = current[workspace.id] ?? (workspace.id === workspaceId || workspace.id === workspaces[0]?.id);
        next[workspace.id] = value;
        if (current[workspace.id] !== value) changed = true;
      }
      return changed ? next : current;
    });
  }, [workspaces, workspaceId]);

  useEffect(() => {
    if (workspaceId === undefined) window.localStorage.removeItem("jarvis.workspace");
    else window.localStorage.setItem("jarvis.workspace", workspaceId);
  }, [workspaceId]);

  useEffect(() => {
    if (sessionId === undefined) window.localStorage.removeItem("jarvis.session");
    else window.localStorage.setItem("jarvis.session", sessionId);
  }, [sessionId]);

  useEffect(() => {
    window.localStorage.setItem("jarvis.projects.expanded", JSON.stringify(expandedWorkspaceIds));
  }, [expandedWorkspaceIds]);

  useEffect(() => {
    window.localStorage.setItem("jarvis.drafts", JSON.stringify(drafts));
  }, [drafts]);

  useEffect(() => {
    if (globalExtensionToasts.length === 0) return;
    const timers = globalExtensionToasts.map((toast) => window.setTimeout(() => {
      setGlobalExtensionToasts((current) => current.filter((candidate) => candidate.id !== toast.id));
    }, extensionToastDuration(toast.tone)));
    return () => timers.forEach((timer) => window.clearTimeout(timer));
  }, [globalExtensionToasts]);

  useGlobalEvents({
    onEvent: (event: GlobalEvent) => {
      if (event.type === "workspaces.changed") {
        void loadWorkspaces().catch(() => undefined);
      } else if (event.type === "settings.changed") {
        void refreshSettings().catch(() => undefined);
      } else if (event.type === "models.changed") {
        setSettingsRefreshKeys((current) => ({ ...current, models: current.models + 1 }));
        void stream.refresh();
      } else if (event.type === "tunnel.changed") {
        setSettingsRefreshKeys((current) => ({ ...current, tunnel: current.tunnel + 1 }));
      } else {
        setSettingsRefreshKeys((current) => ({ ...current, security: current.security + 1 }));
        // Cookie 续期后，旧 socket 仍可能使用前一 token；其他标签页退出时也核对本端 Cookie。
        void api.authStatus().then(({ auth }) => { if (!auth.authenticated) notifyUnauthorized(); }).catch(() => undefined);
      }
    },
    onResync: () => {
      void loadWorkspaces().then((values) => { values?.forEach((workspace) => resyncWorkspaceSessions(workspace.id)); }).catch(() => undefined);
      void refreshSettings().catch(() => undefined);
      setSettingsRefreshKeys((current) => ({ models: current.models + 1, tunnel: current.tunnel + 1, security: current.security + 1 }));
      void stream.refresh();
    },
  });

  useWorkspaceEvents({
    workspaces,
    deletedSessionsRef,
    viewedIdleKeysRef,
    setSessionsByWorkspace,
    setDrafts,
    setSessionMenu,
    setGlobalExtensionToasts,
    onSocketReconnect: resyncWorkspaceSessions,
  });


  const applyViewedSession = useCallback((session: SessionSummary) => {
    if (!workspacesRef.current.some((workspace) => workspace.id === session.workspaceId) || deletedSessionsRef.current[session.workspaceId]?.has(session.id) === true) return;
    if (session.runState === "idle" && (session.attentionState === undefined || session.attentionState === "idle")) {
      viewedIdleKeysRef.current.add(sessionKey(session.workspaceId, session.id));
    } else {
      viewedIdleKeysRef.current.delete(sessionKey(session.workspaceId, session.id));
    }
    setSessionsByWorkspace((current) => {
      const existing = (current[session.workspaceId] ?? []).find((item) => item.id === session.id);
      return { ...current, [session.workspaceId]: mergeSession(current[session.workspaceId] ?? [], retainSessionListCopy(existing, session), viewedIdleKeysRef.current) };
    });
  }, []);

  const markSessionViewed = useCallback((ref: SessionRef, optimistic?: SessionSummary) => {
    if (optimistic !== undefined && optimistic.runState === "idle") {
      applyViewedSession(clearIdleAttention(optimistic));
    }
    void api.markSessionViewed(ref).then((session) => {
      applyViewedSession(session);
    }).catch(() => undefined);
  }, [applyViewedSession]);

  useEffect(() => {
    if (!viewingTranscript || selectedRef === undefined || selectedRefKey === undefined) return;
    // 只跟选中变化和是否正在看正文走；会话摘要更新（含关注态）不得反复 POST /viewed。
    markSessionViewed(selectedRef, selectedSession);
  }, [selectedRefKey, viewingTranscript]);

  useEffect(() => {
    setUserNavigatorOpen(false);
  }, [selectedRefKey]);

  useEffect(() => {
    const status = stream.transcript.status;
    const key = selectedRefKey;
    const previous = previousSessionStatusRef.current;
    previousSessionStatusRef.current = key === undefined ? {} : { key, runState: status.runState };
    if (status.sessionId === "" || selectedRef === undefined || key === undefined) return;
    setSessionsByWorkspace((current) => {
      const sessions = current[selectedRef.workspaceId] ?? [];
      const index = sessions.findIndex((session) => session.id === status.sessionId);
      if (index === -1) return current;
      const next = [...sessions];
      const session = next[index];
      if (session === undefined || session.runState === status.runState) return current;
      next[index] = { ...session, runState: status.runState };
      return { ...current, [selectedRef.workspaceId]: next };
    });
    // Only clear completed/unread attention on an actual transition to idle while looking at the transcript.
    // session.updated itself changes the status object and must not re-enter this loop.
    if (!viewingTranscript || status.runState !== "idle" || previous.key !== key || previous.runState === undefined || previous.runState === "idle") return;
    markSessionViewed(selectedRef, selectedSession === undefined ? undefined : { ...selectedSession, runState: "idle" });
  }, [stream.transcript.status, selectedRef, selectedRefKey, markSessionViewed, viewingTranscript]);

  const openCreatedSession = (targetWorkspaceId: string, nextSessionId: string) => {
    setExpandedWorkspaceIds((current) => ({ ...current, [targetWorkspaceId]: true }));
    setWorkspaceId(targetWorkspaceId);
    setSessionId(nextSessionId);
    setPageError(undefined);
    setNewSessionFocusId(nextSessionId);
    const target = `/chat/${targetWorkspaceId}/${nextSessionId}`;
    if (location.pathname === target) return;
    if (!isMobile) {
      navigate(target, { replace: true });
      return;
    }
    if (mobilePage === "sessions") {
      navigate(target);
      return;
    }
    navigate(target, { replace: true });
  };

  const createSession = async (targetWorkspaceId = workspaceId) => {
    if (targetWorkspaceId === undefined || creatingSessionWorkspacesRef.current.has(targetWorkspaceId)) return;

    const existingEmpty = (sessionsByWorkspace[targetWorkspaceId] ?? []).find((session) => isEmptySession(session));
    if (existingEmpty !== undefined) {
      if (workspaceId === targetWorkspaceId && sessionId === existingEmpty.id) {
        composerFocusRef.current?.();
        return;
      }
      openCreatedSession(targetWorkspaceId, existingEmpty.id);
      return;
    }

    creatingSessionWorkspacesRef.current.add(targetWorkspaceId);
    try {
      const session = await api.createSession(targetWorkspaceId);
      if (!workspacesRef.current.some((workspace) => workspace.id === targetWorkspaceId)) return;
      setSessionsByWorkspace((current) => ({ ...current, [targetWorkspaceId]: mergeSession(current[targetWorkspaceId] ?? [], session, viewedIdleKeysRef.current) }));
      openCreatedSession(targetWorkspaceId, session.id);
    } catch (error) {
      setPageError(errorMessage(error, "无法创建会话"));
    } finally {
      creatingSessionWorkspacesRef.current.delete(targetWorkspaceId);
    }
  };

  const addWorkspace = async (path: string, label?: string) => {
    const workspace = await api.addWorkspace(path, label);
    ++workspaceLoadGenerationRef.current;
    applyWorkspaceRegistry(mergeWorkspace(workspacesRef.current, workspace));
    setSessionsByWorkspace((current) => current[workspace.id] === undefined ? { ...current, [workspace.id]: [] } : current);
    setExpandedWorkspaceIds((current) => ({ ...current, [workspace.id]: true }));
    setWorkspaceId(workspace.id);
    setSessionId(undefined);
    setPageError(undefined);
  };

  const toggleSessionStarred = async (target: { workspaceId: string; session: SessionSummary }) => {
    try {
      const session = await api.setSessionStarred({ workspaceId: target.workspaceId, sessionId: target.session.id }, target.session.starred !== true);
      if (!workspacesRef.current.some((workspace) => workspace.id === target.workspaceId)) return;
      setSessionsByWorkspace((current) => ({ ...current, [target.workspaceId]: mergeSession(current[target.workspaceId] ?? [], session, viewedIdleKeysRef.current) }));
      setPageError(undefined);
    } catch (error) {
      setPageError(errorMessage(error, "无法更新收藏"));
    }
  };

  const renameSession = async () => {
    const target = renameTarget;
    if (target === undefined) return;
    try {
      const session = await api.renameSession({ workspaceId: target.workspaceId, sessionId: target.session.id }, renameValue);
      if (!workspacesRef.current.some((workspace) => workspace.id === target.workspaceId)) return;
      setSessionsByWorkspace((current) => ({ ...current, [target.workspaceId]: mergeSession(current[target.workspaceId] ?? [], session, viewedIdleKeysRef.current) }));
      setRenameTarget(undefined);
      setPageError(undefined);
    } catch (error) {
      setPageError(errorMessage(error, "无法重命名会话"));
    }
  };

  const renameProject = async () => {
    const target = projectRenameTarget;
    if (target === undefined) return;
    try {
      const workspace = await api.renameWorkspace(target.id, projectRenameValue);
      if (!workspacesRef.current.some((candidate) => candidate.id === target.id)) return;
      ++workspaceLoadGenerationRef.current;
      applyWorkspaceRegistry(mergeWorkspace(workspacesRef.current, workspace));
      setProjectRenameTarget(undefined);
      setPageError(undefined);
    } catch (error) {
      setPageError(errorMessage(error, "无法重命名项目"));
    }
  };

  const removeProject = async () => {
    const target = projectRemoveTarget;
    if (target === undefined || projectRemovePending) return;
    setProjectRemovePending(true);
    try {
      await api.removeWorkspace(target.id);
      ++workspaceLoadGenerationRef.current;
      applyWorkspaceRegistry(workspacesRef.current.filter((workspace) => workspace.id !== target.id));
      setProjectRemoveTarget(undefined);
      setPageError(undefined);
    } catch (error) {
      setPageError(errorMessage(error, "无法移除项目"));
    } finally {
      setProjectRemovePending(false);
    }
  };

  const removeWorkspaceFromSettings = async (target: Workspace) => {
    await api.removeWorkspace(target.id);
    ++workspaceLoadGenerationRef.current;
    applyWorkspaceRegistry(workspacesRef.current.filter((workspace) => workspace.id !== target.id));
  };

  const deleteSession = async (target: { workspaceId: string; session: SessionSummary }) => {
    const key = sessionKey(target.workspaceId, target.session.id);
    if (deletingSessionsRef.current.has(key)) return;
    deletingSessionsRef.current.add(key);
    (deletedSessionsRef.current[target.workspaceId] ??= new Set()).add(target.session.id);
    setSessionsByWorkspace((current) => ({ ...current, [target.workspaceId]: withoutSession(current[target.workspaceId] ?? [], target.session.id) }));
    setDrafts((current) => withoutDraft(current, target.session.id));
    if (workspaceId === target.workspaceId && sessionId === target.session.id) {
      setSessionId(undefined);
      navigate(isMobile ? "/projects" : `/sessions/${target.workspaceId}`, { replace: true });
    }
    try {
      await api.removeSession({ workspaceId: target.workspaceId, sessionId: target.session.id });
      setPageError(undefined);
    } catch (error) {
      deletedSessionsRef.current[target.workspaceId]?.delete(target.session.id);
      setSessionsByWorkspace((current) => ({ ...current, [target.workspaceId]: mergeSession(current[target.workspaceId] ?? [], target.session, viewedIdleKeysRef.current) }));
      setPageError(errorMessage(error, "无法删除会话"));
    } finally {
      deletingSessionsRef.current.delete(key);
    }
  };

  // 桌面端保留当前打开的会话；移动端从列表清理，不保留上次打开的会话。
  const keepSessionIdFor = (projectId: string): string | undefined => isMobile || selectedRef?.workspaceId !== projectId ? undefined : selectedRef.sessionId;

  const openSessionCleanup = (workspace: Workspace) => {
    if (sessionCleanupTargets(sessionsByWorkspace[workspace.id] ?? [], keepSessionIdFor(workspace.id)).length === 0) return;
    setSessionCleanupTarget(workspace);
  };

  const cleanupProjectSessions = async () => {
    const target = sessionCleanupTarget;
    if (target === undefined || sessionCleanupPending) return;
    setSessionCleanupPending(true);
    const keepSessionId = keepSessionIdFor(target.id);
    try {
      const result = await api.cleanupSessions(target.id, keepSessionId);
      setSessionsByWorkspace((current) => {
        let sessions = current[target.id] ?? [];
        for (const id of result.removed) sessions = withoutSession(sessions, id);
        return sessions === (current[target.id] ?? []) ? current : { ...current, [target.id]: sessions };
      });
      setDrafts((current) => {
        let next = current;
        for (const id of result.removed) next = withoutDraft(next, id);
        return next;
      });
      setSessionCleanupTarget(undefined);
      setPageError(undefined);
    } catch (error) {
      setPageError(errorMessage(error, "无法清理会话"));
    } finally {
      setSessionCleanupPending(false);
    }
  };

  /** 会话级分支：空闲会话复制全部消息；运行中截到上一个已结束回合。 */
  const forkSessionFromTarget = async (target: { workspaceId: string; sessionId: string }) => {
    try {
      const session = await api.forkSession(target);
      if (!workspacesRef.current.some((workspace) => workspace.id === target.workspaceId)) return;
      setSessionsByWorkspace((current) => ({ ...current, [target.workspaceId]: mergeSession(current[target.workspaceId] ?? [], session, viewedIdleKeysRef.current) }));
      setPageError(undefined);
      setNewSessionFocusId(session.id);
      chooseSession(target.workspaceId, session.id);
    } catch (error) {
      if (!(await recoverSessionConflict(error))) setPageError(errorMessage(error, "无法创建分支"));
    }
  };

  const searchWorkspaceFiles = useCallback(async (query: string): Promise<WorkspaceFile[]> => {
    if (selectedRef === undefined) return [];
    return api.searchFiles(selectedRef.workspaceId, query);
  }, [selectedRef]);

  const searchSessionFiles = useCallback(async (query: string): Promise<SessionFileReference[]> => {
    if (selectedRef === undefined) return [];
    return (await api.searchSessionFiles(selectedRef.workspaceId, query)).filter((session) => session.id !== selectedRef.sessionId);
  }, [selectedRef]);

  // Stable reference so PromptEditor's paste extension never changes identity
  // (a changing extensions array makes useCodeMirror reconfigure the editor).
  const reportAttachmentError = useCallback((message: string) => { setPageError(message); }, []);

  const submitPrompt = async (text: string, attachments: ImageAttachment[], behavior?: "steer" | "followUp"): Promise<boolean> => {
    if (selectedRef === undefined) return false;
    const edit = editingMessage?.sessionId === selectedRef.sessionId ? editingMessage : undefined;
    // !cmd / !!cmd：直接执行命令而不是发给模型（与 Pi TUI 一致），
    // busy 时也会走 bash 路径（会话忙则明确报错，不误排成消息）。
    if (edit === undefined && attachments.length === 0) {
      const bash = parseBashCommand(text);
      if (bash !== undefined) return submitBash(bash.command, bash.excludeFromContext);
    }
    const clientRequestId = randomUUID();
    const images = composerImageAttachments(attachments);
    if (edit === undefined) stream.addOptimisticUser(clientRequestId, text, images);
    else stream.replaceUserMessage(edit.id, clientRequestId, text, images);
    try {
      if (edit === undefined) {
        const result = await api.prompt(selectedRef, text, clientRequestId, images, behavior);
        if (result.queued === true) {
          // 会话忙：消息已进入排队（steering/follow-up），由 queue.updated
          // 事件驱动排队条展示；乐观消息等投递后由 message.created 落定。
          stream.discardOptimisticUser(clientRequestId);
          setPageError(undefined);
          return true;
        }
      } else {
        await api.editAndResend(selectedRef, edit.id, text, clientRequestId, images);
        setEditingMessage(undefined);
        setEditDraftInjection(undefined);
      }
      setSessionsByWorkspace((current) => ({
        ...current,
        [selectedRef.workspaceId]: markSessionUserActivity(current[selectedRef.workspaceId] ?? [], selectedRef.sessionId, viewedIdleKeysRef.current),
      }));
      setPageError(undefined);
      return true;
    } catch (error) {
      stream.discardOptimisticUser(clientRequestId);
      if (edit !== undefined) await stream.refresh().catch(() => undefined);
      if (await recoverSessionConflict(error)) return false;
      setPageError(errorMessage(error, edit === undefined ? "无法发送消息" : "无法重新生成消息"));
      return false;
    }
  };

  /** 失败卡的「重试」：用同样的文字和图片重新发送这一轮的用户消息（走编辑并重新生成）。 */
  const retryTurn = async (user: MessageTimelineItem): Promise<void> => {
    if (selectedRef === undefined) return;
    const clientRequestId = randomUUID();
    const images = user.images ?? [];
    stream.replaceUserMessage(user.id, clientRequestId, user.text, images);
    try {
      await api.editAndResend(selectedRef, user.id, user.text, clientRequestId, images);
      setPageError(undefined);
    } catch (error) {
      stream.discardOptimisticUser(clientRequestId);
      await stream.refresh().catch(() => undefined);
      if (await recoverSessionConflict(error)) return;
      setPageError(errorMessage(error, "无法重试"));
    }
  };

  /** 失败卡的「继续」：发一句「继续」，让模型接着做。 */
  const continueTurn = async (): Promise<void> => {
    if (selectedRef === undefined) return;
    const clientRequestId = randomUUID();
    stream.addOptimisticUser(clientRequestId, "继续", []);
    try {
      await api.prompt(selectedRef, "继续", clientRequestId, []);
      setPageError(undefined);
    } catch (error) {
      stream.discardOptimisticUser(clientRequestId);
      if (await recoverSessionConflict(error)) return;
      setPageError(errorMessage(error, "无法发送消息"));
    }
  };

  const restoreQueuedMessages = useCallback((
    targetRef: SessionRef,
    messages: readonly { text: string; images?: ImageAttachment[] }[],
  ): void => {
    if (messages.length === 0) return;
    const targetSessionId = targetRef.sessionId;
    const currentAttachments = attachmentsBySessionRef.current[targetSessionId] ?? [];
    const merged = mergeQueuedMessagesIntoDraft(messages, draftsRef.current[targetSessionId] ?? "", currentAttachments);
    const selected = selectionRef.current;
    const isSelected = selected.workspaceId === targetRef.workspaceId && selected.sessionId === targetSessionId;
    updateDraft(targetSessionId, merged.draft, isSelected);
    if (sameImageAttachments(currentAttachments, merged.attachments)) return;
    attachmentsBySessionRef.current = { ...attachmentsBySessionRef.current, [targetSessionId]: merged.attachments };
    setAttachmentsBySession((current) => ({ ...current, [targetSessionId]: merged.attachments }));
  }, [updateDraft]);

  /** 全部取回排队消息并合并进当前草稿（对齐 Pi TUI 的 Alt+Up）。 */
  const dequeueAll = useCallback(async (): Promise<void> => {
    const targetRef = selectedRef;
    if (targetRef === undefined) return;
    try {
      const { steering, followUp } = await api.dequeueQueue(targetRef);
      restoreQueuedMessages(targetRef, [...steering, ...followUp]);
      setPageError(undefined);
    } catch (error) {
      setPageError(errorMessage(error, "无法取回排队消息"));
    }
  }, [restoreQueuedMessages, selectedRef]);

  /** 单条排队消息：移除；restore=true 时文本合并回草稿（取回）。 */
  const removeQueuedMessage = useCallback(async (messageId: string, restore: boolean): Promise<void> => {
    const targetRef = selectedRef;
    if (targetRef === undefined) return;
    try {
      const { removed } = await api.removeQueued(targetRef, messageId);
      if (restore && removed !== undefined) restoreQueuedMessages(targetRef, [removed]);
      setPageError(undefined);
    } catch (error) {
      setPageError(errorMessage(error, "无法移除该排队消息"));
    }
  }, [restoreQueuedMessages, selectedRef]);

  /** 切换排队消息的投递方式：后续 ↔ 紧急（插队）。 */
  const toggleQueuedKind = useCallback(async (messageId: string): Promise<void> => {
    if (selectedRef === undefined) return;
    const message = [...stream.transcript.queue.steering, ...stream.transcript.queue.followUp].find((item) => item.id === messageId);
    if (message === undefined) return;
    try {
      await api.setQueuedKind(selectedRef, messageId, message.kind === "steer" ? "followUp" : "steer");
      setPageError(undefined);
    } catch (error) {
      setPageError(errorMessage(error, "无法切换排队方式"));
    }
  }, [selectedRef, stream.transcript.queue]);

  const editUserMessage = (message: Extract<import("../shared/protocol").TimelineItem, { kind: "message" }>) => {
    if (selectedSessionId === undefined || stream.transcript.status.runState !== "idle") return;
    setEditingMessage((current) => current?.sessionId === selectedSessionId
      ? { ...current, id: message.id }
      : { id: message.id, sessionId: selectedSessionId, draft: selectedDraft, attachments: [...selectedAttachments] });
    setEditDraftInjection({ text: message.text, nonce: Date.now() });
    updateSelectedAttachments(composerImageAttachments(message.images));
    setComposerCollapsed(false);
  };

  const cancelMessageEdit = () => {
    const edit = editingMessage;
    if (edit === undefined || edit.sessionId !== selectedSessionId) return;
    updateSelectedAttachments(edit.attachments);
    setEditDraftInjection({ text: edit.draft, nonce: Date.now() });
    setEditingMessage(undefined);
  };

  const requestForkMessage = (message: Extract<import("../shared/protocol").TimelineItem, { kind: "message" }>) => {
    if (selectedRef === undefined) return;
    setForkTarget(message);
  };

  const confirmForkMessage = async () => {
    const message = forkTarget;
    if (message === undefined || selectedRef === undefined || forkPending) return;
    setForkPending(true);
    try {
      const session = await api.forkSession(selectedRef, message.id);
      if (!workspacesRef.current.some((workspace) => workspace.id === selectedRef.workspaceId)) return;
      setSessionsByWorkspace((current) => ({ ...current, [selectedRef.workspaceId]: mergeSession(current[selectedRef.workspaceId] ?? [], session, viewedIdleKeysRef.current) }));
      setForkTarget(undefined);
      setPageError(undefined);
      setNewSessionFocusId(session.id);
      chooseSession(selectedRef.workspaceId, session.id);
    } catch (error) {
      if (!(await recoverSessionConflict(error))) setPageError(errorMessage(error, "无法创建分支"));
    } finally {
      setForkPending(false);
    }
  };

  const submitBash = async (command: string, excludeFromContext: boolean): Promise<boolean> => {
    if (selectedRef === undefined) return false;
    if (stream.transcript.status.runState !== "idle" || compactionPending) {
      setPageError("当前有任务正在执行，请先停止后再运行命令");
      return false;
    }
    try {
      await api.bash(selectedRef, command, excludeFromContext, randomUUID());
      setSessionsByWorkspace((current) => ({
        ...current,
        [selectedRef.workspaceId]: markSessionUserActivity(current[selectedRef.workspaceId] ?? [], selectedRef.sessionId, viewedIdleKeysRef.current),
      }));
      setPageError(undefined);
      return true;
    } catch (error) {
      if (await recoverSessionConflict(error)) return false;
      setPageError(errorMessage(error, "无法执行命令"));
      return false;
    }
  };

  const abort = async () => {
    const targetRef = selectedRef;
    if (targetRef === undefined) return;
    try {
      const result = await api.abort(targetRef, stream.transcript.status.activeRun?.id);
      // 停止时取回排队消息（对齐 Pi TUI 的 Escape 行为）。
      const dequeued = result.dequeued;
      if (dequeued !== undefined && (dequeued.steering.length > 0 || dequeued.followUp.length > 0)) {
        restoreQueuedMessages(targetRef, [...dequeued.steering, ...dequeued.followUp]);
      }
    } catch (error) {
      if (await recoverSessionConflict(error)) return;
      setPageError(errorMessage(error, "无法停止执行"));
    }
  };

  // ESC 停止当前任务（模型运行 / !cmd 命令 / 压缩）。对话框、菜单和输入框
  // 自动补全打开时不拦截，让它们优先消费 Esc；在捕获阶段检查弹层，避免
  // 弹层自身的 Esc 处理器先一步把 DOM 移除导致误判。
  const abortRef = useRef(abort);
  const statusRef = useRef(stream.transcript.status);
  useEffect(() => { abortRef.current = abort; });
  useEffect(() => { statusRef.current = stream.transcript.status; });
  useEffect(() => {
    if (selectedRefKey === undefined) return;
    const onKeyDownCapture = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (document.querySelector('[role="dialog"], [role="menu"], .extension-operation.pending, .composer-completions, .cm-tooltip-autocomplete, [data-radix-popper-content-wrapper], .side-chat-drawer, .side-chat-sheet') !== null) return;
      if (statusRef.current.runState === "idle") return;
      event.preventDefault();
      event.stopPropagation();
      void abortRef.current();
    };
    window.addEventListener("keydown", onKeyDownCapture, true);
    return () => window.removeEventListener("keydown", onKeyDownCapture, true);
  }, [selectedRefKey]);

  // Ctrl+, / ⌘, 打开设置（输入法组字时不拦）。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.altKey || event.shiftKey || !(event.ctrlKey || event.metaKey) || event.key !== ",") return;
      event.preventDefault();
      if (!isSettingsPage) navigate("/settings");
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isSettingsPage, navigate]);

  const compact = async () => {
    if (selectedRef === undefined || compactionPending) return;
    const baselineSeq = stream.transcript.seq;
    setCompactionPending(true);
    try {
      const accepted = await api.compact(selectedRef, undefined, randomUUID());
      setCompactionRequest({ runId: accepted.runId, baselineSeq });
      setPageError(undefined);
    } catch (error) {
      setCompactionPending(false);
      setCompactionRequest(undefined);
      if (await recoverSessionConflict(error)) return;
      setPageError(errorMessage(error, "无法压缩上下文"));
    }
  };

  useEffect(() => {
    if (!compactionPending || compactionRequest === undefined || selectedRefKey === undefined) return;
    const status = stream.transcript.status;
    const terminal = status.runState === "idle"
      && status.activeRun === undefined
      && status.compacting === undefined
      && stream.transcript.seq > compactionRequest.baselineSeq;
    if (!terminal) return;
    setCompactionPending(false);
    setCompactionRequest(undefined);
  }, [compactionPending, compactionRequest, selectedRefKey, stream.transcript.seq, stream.transcript.status.activeRun?.id, stream.transcript.status.runState]);

  const selectModel = async (model: ModelDescriptor) => {
    if (selectedRef === undefined || modelSwitchPending) return;
    setModelSwitchPending(true);
    try {
      await stream.selectModel(model);
      setPageError(undefined);
    } catch (error) {
      if (!(await recoverSessionConflict(error))) setPageError(errorMessage(error, "无法切换模型"));
    } finally {
      setModelSwitchPending(false);
    }
  };

  const selectThinkingLevel = async (level: ThinkingLevel) => {
    if (selectedRef === undefined || thinkingLevelPending) return;
    setThinkingLevelPending(true);
    try {
      await stream.setThinkingLevel(level);
      setPageError(undefined);
    } catch (error) {
      if (!(await recoverSessionConflict(error))) setPageError(errorMessage(error, "无法切换思考等级"));
    } finally {
      setThinkingLevelPending(false);
    }
  };

  const chooseSession = (nextWorkspaceId: string, nextSessionId: string) => {
    setExpandedWorkspaceIds((current) => ({ ...current, [nextWorkspaceId]: true }));
    setWorkspaceId(nextWorkspaceId);
    setSessionId(nextSessionId);
    const current = (sessionsByWorkspace[nextWorkspaceId] ?? []).find((session) => session.id === nextSessionId);
    markSessionViewed({ workspaceId: nextWorkspaceId, sessionId: nextSessionId }, current);
    const target = `/chat/${nextWorkspaceId}/${nextSessionId}`;
    // 选中是同步的：一会儿还没生效就说明点击被吞或列表里没有这个会话，把现场记进服务端日志。
    // 只检查最后一次点击：连续点两个会话时，前一个已被后一个取代，不算没生效。
    const checkId = ++selectionCheckRef.current;
    window.setTimeout(() => {
      if (selectionCheckRef.current !== checkId) return;
      const applied = appliedSelectionRef.current;
      if (applied.selectedWorkspaceId === nextWorkspaceId && applied.selectedSessionId === nextSessionId) return;
      const hash = window.location.hash.slice(1);
      reportClientIssue("session-select", "点击会话后未选中", selectionIssueDetail({
        targetWorkspaceId: nextWorkspaceId,
        targetSessionId: nextSessionId,
        ...applied,
        path: hash === "" ? "/" : hash,
        listedSessionIds: sessionsByWorkspaceRef.current[nextWorkspaceId]?.map((session) => session.id),
      }));
    }, 1_500);
    if (!isMobile) {
      // Desktop: session selection never enters the history.
      navigate(target, { replace: true });
      return;
    }
    if (mobilePage === "sessions") {
      // Mobile page-level move: session list -> chat.
      navigate(target);
      return;
    }
    navigate(target, { replace: true });
  };

  const openMobileSessionMenu = (workspaceId: string, session: SessionSummary) => {
    const workspace = workspaces.find((item) => item.id === workspaceId);
    if (workspace !== undefined) setMobileActionTarget({ kind: "session", workspaceId, workspaceLabel: workspace.label, session });
  };

  const subagentThreads = useMemo(
    () => mergeLiveSubagentThreads(subagentPanelThreads(stream.transcript.items), selectedSession?.subagentThreads),
    [stream.transcript.items, selectedSession?.subagentThreads],
  );
  const subagentRunning = runningThreadCount(subagentThreads);

  const openSubagentThread = (path: string) => {
    void reachSubagentCard(path, stream.loadEarlierOnce).then((found) => {
      if (!found) setSessionNotice("子代理过程记录不在历史中");
    });
  };

  // 时间线里的子代理记录 → 同一个线程详情：桌面端开右侧栏，移动端开对话框。
  const openSubagentRecord = (record: SubagentRecord) => {
    setSubagentRecordDetail(record);
    if (isMobile) return;
    setDockTab("subagent");
    setSideChatOpen(true, selectedRef);
  };

  const sidebar = <Sidebar
    workspaces={visibleWorkspaces}
    allWorkspaces={workspaces}
    sessionsByWorkspace={visibleSessionsByWorkspace}
    workspaceId={workspaceId}
    selectedSessionId={sessionId}
    expandedWorkspaceIds={expandedWorkspaceIds}
    onToggleWorkspace={(id) => setExpandedWorkspaceIds((current) => ({ ...current, [id]: !current[id] }))}
    onOpenWorkspaceDialog={() => { setWorkspaceDialogOpen(true); }}
    onCreateSession={(id) => { void createSession(id); }}
    onSelectSession={chooseSession}
    onOpenProjectMenu={(workspace, position) => setProjectMenu({ workspace, ...position })}
    onOpenSessionMenu={(targetWorkspaceId, session, position) => setSessionMenu({ workspaceId: targetWorkspaceId, session, ...position })}
    onLongPressProject={(workspace) => setMobileActionTarget({ kind: "project", workspace })}
    onLongPressSession={openMobileSessionMenu}
    onOpenSearch={() => setSearchOpen(true)}
    focusMode={focusMode}
    onToggleFocusMode={() => setFocusMode((current) => !current)}
    assistantName={assistantName}
    onOpenSettings={() => navigate("/settings")}
    onReorderWorkspaces={reorderWorkspaces}
    workspaceOrderPending={workspaceOrderPending}
  />;

  if (loading) return <main className="app-loading">正在打开工作区…</main>;

  const renderChatContent = () => <>
    {pageError === undefined ? null : <div className="page-error" role="alert"><span>{pageError}</span><button type="button" aria-label="关闭错误提示" onClick={() => setPageError(undefined)}>关闭</button></div>}
    {selectedRef === undefined ? <section className="empty-workspace"><FolderPlus size={28} /><h2>未选择会话</h2><Button onClick={() => { void createSession(); }} disabled={workspaceId === undefined}><Plus size={16} /> 新建会话</Button></section> : <div className="chat-stage">
      <Timeline sessionKey={selectedRefKey} localMediaVersion={stream.localMediaVersion} items={stream.transcript.items} streamingMessageId={stream.transcript.streamingMessageId} liveGeneration={stream.transcript.liveGeneration} hasMore={stream.transcript.hasMore} loadingMore={stream.loadingEarlier} onLoadMore={stream.loadEarlier} error={stream.error} notice={sessionNotice} onDismissNotice={() => setSessionNotice(undefined)} status={stream.transcript.status} onRetryCompaction={() => { void compact(); }} onRetryTurn={(user) => { void retryTurn(user); }} onContinue={() => { void continueTurn(); }} onDismissInterrupted={selectedRef === undefined ? undefined : () => { void api.dismissInterrupted(selectedRef).catch(() => undefined); }} onEditUserMessage={stream.transcript.status.runState !== "idle" ? undefined : editUserMessage} onForkMessage={requestForkMessage} onExtensionUiRespond={stream.respondExtensionUi} workspaceCwd={selectedWorkspace?.cwd} navigatorOpen={userNavigatorOpen} onNavigatorOpenChange={setUserNavigatorOpen} outline={stream.userMessages} outlineLoading={stream.userMessagesLoading} onEnsureMessage={stream.loadUntilMessage} onOpenSubagentRecord={openSubagentRecord} />
      <div className="chat-dock">
        <ExtensionPanels panels={stream.extensionPanels} extra={<SubagentStatus threads={selectedSession?.subagentThreads} onOpenThread={openSubagentThread} parentRef={selectedRef} />} />
        <PromptEditor key={selectedRef.sessionId} initialValue={selectedDraft} draftNonce={draftNonce} busy={stream.transcript.status.runState !== "idle" || compactionPending} commands={selectedComposerCommands} searchFiles={searchWorkspaceFiles} searchSessionFiles={searchSessionFiles} onDraftChange={updateSelectedDraft} onSubmit={submitPrompt} onStop={() => { void abort(); }} attachments={selectedAttachments} onAttachmentsChange={updateSelectedAttachments} onAttachmentError={reportAttachmentError} workspaceId={selectedRef.workspaceId} attachDisabled={stream.transcript.model.current?.vision === false} injectedText={stream.extensionPanels.editorText} draftInjection={editDraftInjection} onCancelEdit={editingMessage?.sessionId === selectedRef.sessionId ? cancelMessageEdit : undefined} queue={stream.transcript.queue} onDequeueAll={() => { void dequeueAll(); }} onRemoveQueued={removeQueuedMessage} onToggleKind={toggleQueuedKind} collapsed={isMobile && composerCollapsed} focusRequestRef={composerFocusRef} autoFocus={newSessionFocusId === selectedSessionId} onAutoFocusConsumed={() => setNewSessionFocusId(undefined)} controls={selectedSession === undefined ? undefined : <>
        <ModelSelector model={stream.transcript.model} disabled={stream.connection !== "live" || thinkingLevelPending || compactionPending} pending={modelSwitchPending} onSelect={(model) => { void selectModel(model); }} />
        <ThinkingSelector thinking={stream.transcript.thinking} disabled={stream.connection !== "live" || modelSwitchPending || compactionPending} pending={thinkingLevelPending} onSelect={(level) => { void selectThinkingLevel(level); }} />
        <ContextButton contextUsage={stream.transcript.contextUsage} sessionUsage={stream.transcript.sessionUsage} latestGeneration={stream.transcript.latestGeneration} liveGeneration={stream.transcript.liveGeneration} disabled={stream.connection !== "live"} busy={stream.transcript.status.runState !== "idle" || compactionPending} onCompact={() => { void compact(); }} />
      </>} />
      </div>
    </div>}
  </>;

  return (
    <main className={isSettingsPage && !isMobile ? "app-shell settings-mode" : "app-shell"} style={{ gridTemplateColumns: isSettingsPage && !isMobile ? "minmax(0, 1fr)" : `${String(sidebarWidth)}px minmax(0, 1fr)` }}>
      <ExtensionToasts toasts={globalExtensionToasts} sessionsByWorkspace={sessionsByWorkspace} onOpenSession={(workspaceId, sessionId) => navigate(`/chat/${workspaceId}/${sessionId}`)} onDismiss={(id) => setGlobalExtensionToasts((current) => current.filter((toast) => toast.id !== id))} />
      <div className={`desktop-sidebar${sidebarResizing ? " sidebar-resizing" : ""}`}>
        {sidebar}
        <div
          className="sidebar-resizer"
          role="separator"
          aria-label="调整侧栏宽度"
          aria-orientation="vertical"
          aria-valuemin={SIDEBAR_MIN_WIDTH}
          aria-valuemax={SIDEBAR_MAX_WIDTH}
          aria-valuenow={sidebarWidth}
          tabIndex={0}
          onKeyDown={resizeSidebarWithKeyboard}
          onLostPointerCapture={() => stopSidebarResize()}
          onPointerDown={startSidebarResize}
        />
      </div>
      {!isMobile ? <section className={isSettingsPage ? "main-pane settings-main-pane" : "main-pane"}>
        {isSettingsPage ? null : <header className="chat-header">
          <div className="chat-title-wrap">
            <div className="chat-title">
              <div><h1>{selectedSession === undefined ? "新会话" : sessionLabel(selectedSession.name, selectedSession.preview)}</h1>{selectedSession === undefined || selectedWorkspace === undefined || isEmptySession(selectedSession) ? null : <Tooltip label="重命名会话"><Button variant="ghost" size="icon" aria-label="重命名会话" onClick={() => { setRenameTarget({ workspaceId: selectedWorkspace.id, session: selectedSession }); setRenameValue(selectedSession.name ?? sessionLabel(selectedSession.name, selectedSession.preview)); }}><Pencil size={15} /></Button></Tooltip>}</div>
            </div>
          </div>
          {selectedRef === undefined ? null : <div className="chat-header-actions"><SubagentToggle open={sideChatOpen && dockTab === "subagent"} running={subagentRunning} onClick={() => { setFilesWorkspaceId(undefined); if (sideChatOpen && dockTab === "subagent") { setSideChatOpen(false); return; } setDockTab("subagent"); setSideChatOpen(true); }} /><SideChatToggle open={sideChatOpen && dockTab === "chat"} running={sideChatRunState === "running" || sideChatRunState === "stopping"} onClick={() => { setFilesWorkspaceId(undefined); if (sideChatOpen && dockTab === "chat") { setSideChatOpen(false); return; } setDockTab("chat"); setSideChatOpen(true); }} /><Tooltip label="文件"><Button variant="ghost" size="icon" aria-label="文件" onClick={() => { setSideChatOpen(false); setFilesWorkspaceId(selectedRef.workspaceId); }}><Folder size={16} /></Button></Tooltip></div>}
        </header>}
        {isSettingsPage ? <SettingsPage assistantName={assistantName} refreshKeys={settingsRefreshKeys} onAssistantNameChange={setAssistantName} workspaces={workspaces} onWorkspacesChange={applyWorkspaceRegistry} onAddWorkspace={addWorkspace} onRemoveWorkspace={removeWorkspaceFromSettings} onBack={() => { if (workspaceId !== undefined && sessionId !== undefined) navigate(`/chat/${workspaceId}/${sessionId}`, { replace: true }); else navigate("/projects", { replace: true }); }} /> : renderChatContent()}
      </section> : null}
      {isMobile ? <div className="mobile-app">
        {mobilePage === "settings" ? <SettingsPage assistantName={assistantName} refreshKeys={settingsRefreshKeys} onAssistantNameChange={setAssistantName} workspaces={workspaces} onWorkspacesChange={applyWorkspaceRegistry} onAddWorkspace={addWorkspace} onRemoveWorkspace={removeWorkspaceFromSettings} onBack={() => { if (workspaceId !== undefined && sessionId !== undefined) navigate(`/chat/${workspaceId}/${sessionId}`, { replace: true }); else navigate("/projects", { replace: true }); }} /> : mobilePage === "sessions" ? <MobileSessionSwitcher workspaces={workspaces} sessionsByWorkspace={visibleSessionsByWorkspace} onCreateSession={(targetWorkspaceId) => { void createSession(targetWorkspaceId); }} onSelectSession={chooseSession} onOpenSessionMenu={openMobileSessionMenu} onOpenProjectMenu={(workspace) => setMobileActionTarget({ kind: "project", workspace })} onOpenSearch={() => setSearchOpen(true)} focusMode={focusMode} onToggleFocusMode={() => setFocusMode((current) => !current)} onAddProject={() => { setWorkspaceDialogOpen(true); }} assistantName={assistantName} onOpenSettings={() => navigate("/settings")} /> : <section className="mobile-chat-page">
          <header className="mobile-chat-header">
            <Button variant="ghost" size="icon" aria-label="返回会话列表" onClick={() => { setSideChatOpen(false); navigate("/projects", { replace: true }); }}><ArrowLeft size={16} /></Button>
            <button type="button" className="mobile-chat-session" aria-haspopup="dialog" aria-expanded={userNavigatorOpen} onClick={() => setUserNavigatorOpen(true)}><span>{selectedSession === undefined ? "新会话" : sessionLabel(selectedSession.name, selectedSession.preview)}</span><ChevronDown size={14} /></button>
            {selectedSession === undefined || selectedWorkspace === undefined ? null : <Button variant="ghost" size="icon" aria-label="当前会话操作" onClick={() => openMobileSessionMenu(selectedWorkspace.id, selectedSession)}><MoreVertical size={16} /></Button>}
          </header>
          <div className="mobile-chat-content">{renderChatContent()}</div>
        </section>}
      </div> : null}

      {sessionMenu === undefined ? null : <SessionContextMenu target={sessionMenu} onClose={closeSessionMenu} onStar={(target) => {
        setSessionMenu(undefined);
        void toggleSessionStarred({ workspaceId: target.workspaceId, session: target.session });
      }} onFork={(target) => {
        setSessionMenu(undefined);
        void forkSessionFromTarget({ workspaceId: target.workspaceId, sessionId: target.session.id });
      }} onRename={(target) => {
        setSessionMenu(undefined);
        setRenameTarget({ workspaceId: target.workspaceId, session: target.session });
        setRenameValue(target.session.name ?? sessionLabel(target.session.name, target.session.preview));
      }} onDelete={(target) => {
        setSessionMenu(undefined);
        void deleteSession({ workspaceId: target.workspaceId, session: target.session });
      }} />}
      {projectMenu === undefined ? null : <ProjectContextMenu target={projectMenu} onClose={closeProjectMenu} onCreateSession={(workspace) => {
        setProjectMenu(undefined);
        void createSession(workspace.id);
      }} onCleanupSessions={(workspace) => {
        setProjectMenu(undefined);
        openSessionCleanup(workspace);
      }} onRename={(workspace) => {
        setProjectMenu(undefined);
        setProjectRenameTarget(workspace);
        setProjectRenameValue(workspace.label);
      }} onRemove={(workspace) => {
        setProjectMenu(undefined);
        setProjectRemoveTarget(workspace);
      }} cleanupDisabled={sessionCleanupTargets(sessionsByWorkspace[projectMenu.workspace.id] ?? [], keepSessionIdFor(projectMenu.workspace.id)).length === 0} />}
      <SessionSearchDialog open={searchOpen} onOpenChange={setSearchOpen} workspaces={workspaces} searchSessions={searchSessions} onSelectSession={(workspaceId, sessionId) => { chooseSession(workspaceId, sessionId); }} />
      {selectedRef === undefined || isSettingsPage || (isMobile && mobilePage !== "chat") || isMobile ? null : sideChatOpen ? <RightDock tab={dockTab} onTabChange={setDockTab} onClose={() => { setSideChatOpen(false, selectedRef); }} runningCount={subagentRunning} width={sideChatWidth} resizing={sideChatResizing} onStartResize={startSideChatResize} onResizeWithKeyboard={resizeSideChatWithKeyboard} onResetWidth={resetSideChatWidth} onStopResize={stopSideChatResize} chat={dockTab === "chat" ? <SideChatPanel embedded open onOpenChange={(next) => { setSideChatOpen(next, selectedRef); }} parentRef={selectedRef} assistantName={assistantName} workspaceCwd={selectedWorkspace?.cwd} isMobile={isMobile} onRunStateChange={setSideChatRunState} /> : null} subagent={<SubagentPanel threads={subagentThreads} workspaceCwd={selectedWorkspace?.cwd} parentRef={selectedRef} streams={stream.subagentStreams} onHistory={stream.mergeSubagentStream} onLocate={openSubagentThread} {...(subagentRecordDetail === undefined ? {} : { selectedThread: threadFromRecord(subagentRecordDetail) })} onSelectedThreadChange={() => { setSubagentRecordDetail(undefined); }} />} /> : null}
      {!isMobile || selectedRef === undefined || isSettingsPage || mobilePage !== "chat" ? null : <SideChatPanel open={sideChatOpen} onOpenChange={(open) => { setSideChatOpen(open, selectedRef); }} parentRef={selectedRef} assistantName={assistantName} workspaceCwd={selectedWorkspace?.cwd} isMobile={isMobile} sideChatWidth={sideChatWidth} sideChatResizing={sideChatResizing} startSideChatResize={startSideChatResize} resizeSideChatWithKeyboard={resizeSideChatWithKeyboard} stopSideChatResize={stopSideChatResize} onRunStateChange={setSideChatRunState} />}
      {filesWorkspaceId !== undefined ? <FileBrowser key={filesWorkspaceId} workspaceId={filesWorkspaceId} onClose={() => setFilesWorkspaceId(undefined)} /> : null}
      <MobileActionSheet target={mobileActionTarget} onClose={() => setMobileActionTarget(undefined)} onOpenFiles={(targetWorkspaceId) => { setMobileActionTarget(undefined); setSideChatOpen(false); setFilesWorkspaceId(targetWorkspaceId); }} onOpenSideChat={(targetWorkspaceId, session) => { setMobileActionTarget(undefined); setFilesWorkspaceId(undefined); setSideChatOpen(true, { workspaceId: targetWorkspaceId, sessionId: session.id }); chooseSession(targetWorkspaceId, session.id); }} onRenameProject={(workspace) => {
        setMobileActionTarget(undefined);
        setProjectRenameTarget(workspace);
        setProjectRenameValue(workspace.label);
      }} onCleanupSessions={(workspace) => {
        setMobileActionTarget(undefined);
        openSessionCleanup(workspace);
      }} onRemoveProject={(workspace) => {
        setMobileActionTarget(undefined);
        setProjectRemoveTarget(workspace);
      }} cleanupDisabled={mobileActionTarget?.kind === "project" && sessionCleanupTargets(sessionsByWorkspace[mobileActionTarget.workspace.id] ?? [], keepSessionIdFor(mobileActionTarget.workspace.id)).length === 0} onStarSession={(targetWorkspaceId, session) => {
        setMobileActionTarget(undefined);
        void toggleSessionStarred({ workspaceId: targetWorkspaceId, session });
      }} onRenameSession={(targetWorkspaceId, session) => {
        setMobileActionTarget(undefined);
        setRenameTarget({ workspaceId: targetWorkspaceId, session });
        setRenameValue(session.name ?? sessionLabel(session.name, session.preview));
      }} onForkSession={(targetWorkspaceId, session) => {
        setMobileActionTarget(undefined);
        void forkSessionFromTarget({ workspaceId: targetWorkspaceId, sessionId: session.id });
      }} onDeleteSession={(targetWorkspaceId, session) => {
        setMobileActionTarget(undefined);
        void deleteSession({ workspaceId: targetWorkspaceId, session });
      }} />

      <WorkspaceDialog open={workspaceDialogOpen} onOpenChange={setWorkspaceDialogOpen} onAdd={addWorkspace} />

      <Dialog open={renameTarget !== undefined} onOpenChange={(open) => { if (!open) setRenameTarget(undefined); }}>
        <DialogContent title="重命名会话">
          <form className="rename-form" onSubmit={(event) => { event.preventDefault(); void renameSession(); }}><input value={renameValue} onChange={(event) => setRenameValue(event.target.value)} autoFocus /><Button type="submit" disabled={renameValue.trim() === ""}>保存</Button></form>
        </DialogContent>
      </Dialog>
      <Dialog open={projectRenameTarget !== undefined} onOpenChange={(open) => { if (!open) setProjectRenameTarget(undefined); }}>
        <DialogContent title="重命名项目">
          <form className="rename-form" onSubmit={(event) => { event.preventDefault(); void renameProject(); }}><input value={projectRenameValue} onChange={(event) => setProjectRenameValue(event.target.value)} autoFocus /><Button type="submit" disabled={projectRenameValue.trim() === ""}>保存</Button></form>
        </DialogContent>
      </Dialog>
      <Dialog open={projectRemoveTarget !== undefined} onOpenChange={(open) => { if (!open && !projectRemovePending) setProjectRemoveTarget(undefined); }}>
        <DialogContent title="移除项目">
          <p className="delete-session-message"><strong>{projectRemoveTarget?.label ?? ""}</strong>及其会话历史将保留在磁盘上。</p>
          <div className="dialog-actions"><Button variant="secondary" onClick={() => setProjectRemoveTarget(undefined)} disabled={projectRemovePending}>取消</Button><Button variant="danger" onClick={() => { void removeProject(); }} disabled={projectRemovePending}>{projectRemovePending ? "正在移除…" : "移除项目"}</Button></div>
        </DialogContent>
      </Dialog>
      <Dialog open={sessionCleanupTarget !== undefined} onOpenChange={(open) => { if (!open && !sessionCleanupPending) setSessionCleanupTarget(undefined); }}>
        <DialogContent title="清理会话">
          <p className="delete-session-message">{sessionCleanupConfirmMessage(sessionsByWorkspace[sessionCleanupTarget?.id ?? ""] ?? [], sessionCleanupTarget === undefined ? undefined : keepSessionIdFor(sessionCleanupTarget.id))}</p>
          <div className="dialog-actions"><Button variant="secondary" onClick={() => setSessionCleanupTarget(undefined)} disabled={sessionCleanupPending}>取消</Button><Button variant="danger" onClick={() => { void cleanupProjectSessions(); }} disabled={sessionCleanupPending}>{sessionCleanupPending ? "正在清理…" : "清理会话"}</Button></div>
        </DialogContent>
      </Dialog>

      <Dialog open={isMobile && subagentRecordDetail !== undefined} onOpenChange={(open) => { if (!open) setSubagentRecordDetail(undefined); }}>
        <DialogContent title="子代理">
          {subagentRecordDetail === undefined ? null : <SubagentDetail
            thread={threadFromRecord(subagentRecordDetail)}
            workspaceCwd={selectedWorkspace?.cwd}
            parentRef={selectedRef}
            stream={stream.subagentStreams[subagentRecordDetail.path]}
            onHistory={stream.mergeSubagentStream}
            onLocate={(path) => { setSubagentRecordDetail(undefined); openSubagentThread(path); }}
          />}
        </DialogContent>
      </Dialog>

      <Dialog open={forkTarget !== undefined} onOpenChange={(open) => { if (!open && !forkPending) setForkTarget(undefined); }}>
        <DialogContent title="创建会话分支">
          <p className="delete-session-message">原会话不会受到影响。</p>
          <div className="dialog-actions">
            <Button variant="secondary" onClick={() => setForkTarget(undefined)} disabled={forkPending}>取消</Button>
            <Button className="fork-confirm-button" onClick={() => { void confirmForkMessage(); }} disabled={forkPending}>{forkPending ? "正在创建…" : "创建分支"}</Button>
          </div>
        </DialogContent>
      </Dialog>
    </main>
  );
}
