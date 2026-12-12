import { useEffect, useState } from "react";
import { Square } from "lucide-react";
import type { SessionRef, SubagentThreadRow } from "../../shared/protocol";
import { api } from "../api";
import { revealSubagentThread, subagentElapsed, subagentStatusLabel } from "../lib/subagents";
import { Button } from "./ui/button";
import { Dialog, DialogContent } from "./ui/dialog";
import { Tooltip } from "./ui/tooltip";

interface SubagentStatusProps {
  /** 未结束的子代理线程；空或缺失时整颗胶囊不出现。 */
  threads?: SubagentThreadRow[];
  /** 点线程行：定位到它的卡片。不给就自己滚一下。 */
  onOpenThread?: (path: string) => void;
  /** 给了才显示停止按钮：停止请求要回到该会话。 */
  parentRef?: SessionRef;
}

/**
 * 扩展面板里的一个状态胶囊：还有几个子代理在跑。点开看是哪些线程。
 * 只表达当前会话；别的会话靠侧栏的状态点。
 */
export function SubagentStatus({ threads, onOpenThread, parentRef }: SubagentStatusProps) {
  const [open, setOpen] = useState(false);
  const [stopTarget, setStopTarget] = useState<SubagentThreadRow | undefined>();
  const [stopping, setStopping] = useState(false);
  const [stopFailed, setStopFailed] = useState(false);
  const label = subagentStatusLabel(threads);
  if (label === undefined || threads === undefined) return null;
  const close = () => {
    if (stopping) return;
    setOpen(false);
    setStopTarget(undefined);
    setStopFailed(false);
  };
  const stop = async (path: string) => {
    if (parentRef === undefined) return;
    setStopping(true);
    setStopFailed(false);
    try {
      await api.stopSubagent(parentRef, path);
      setStopTarget(undefined);
    } catch {
      setStopFailed(true);
    } finally {
      setStopping(false);
    }
  };
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) close(); }}>
      <button type="button" className="extension-status subagent-status" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
        <span className="subagent-status-dot" aria-hidden="true" />
        <span className="subagent-status-text">{label}</span>
      </button>
      <DialogContent className="selector-sheet subagent-status-sheet" title={stopTarget === undefined ? "子代理" : "停止子代理"}>
        {stopTarget === undefined
          ? <SubagentStatusList
            threads={threads}
            stoppable={parentRef !== undefined}
            onReveal={(path) => { setOpen(false); if (onOpenThread === undefined) void revealSubagentThread(path); else onOpenThread(path); }}
            onStop={(thread) => { setStopFailed(false); setStopTarget(thread); }}
          />
          : <>
            <p className="delete-session-message">{stopTarget.type} 当前回答不再继续，已生成的内容保留。</p>
            {stopFailed ? <p className="delete-session-message">没能停掉，再试一次。</p> : null}
            <div className="dialog-actions">
              <Button variant="secondary" disabled={stopping} onClick={close}>取消</Button>
              <Button variant="danger" disabled={stopping} onClick={() => { void stop(stopTarget.path); }}>{stopping ? "正在停止…" : "停止"}</Button>
            </div>
          </>}
      </DialogContent>
    </Dialog>
  );
}

function SubagentStatusList({ threads, stoppable, onReveal, onStop }: { threads: SubagentThreadRow[]; stoppable: boolean; onReveal: (path: string) => void; onStop: (thread: SubagentThreadRow) => void }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, []);
  const outstanding = threads.filter((thread) => thread.state === "running" || thread.state === "paused");
  return <ul className="subagent-status-list">
    {outstanding.map((thread) => {
      const elapsed = subagentElapsed(thread, now);
      return <li key={thread.path} className="subagent-status-item">
        <button type="button" className="subagent-status-row" onClick={() => onReveal(thread.path)}>
          <span className="subagent-status-kind">
            <span className="subagent-status-type">{thread.type}</span>
            {thread.state === "paused" ? <span className="subagent-status-state">已暂停</span> : null}
          </span>
          <span className="subagent-status-line">{thread.line}</span>
          {elapsed === undefined ? null : <span className="subagent-status-elapsed">{elapsed}</span>}
        </button>
        {stoppable ? <Tooltip label="停止"><Button variant="ghost" size="icon" aria-label={`停止 ${thread.type}`} onClick={() => { onStop(thread); }}><Square size={13} /></Button></Tooltip> : null}
      </li>;
    })}
  </ul>;
}
