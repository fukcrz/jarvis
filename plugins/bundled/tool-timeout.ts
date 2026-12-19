/**
 * 命令超时兜底：模型调用 bash / powershell 时没传 timeout 就补默认值，
 * 避免交互式程序、等待密码等命令把整轮永远挂住。
 * 子代理会话同样通过 agentDir/extensions 加载本插件。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const DEFAULT_COMMAND_TIMEOUT_SECONDS = 120;
const SHELL_TOOLS = ["bash", "powershell"] as const;

export default function toolTimeoutExtension(pi: ExtensionAPI): void {
  pi.on("tool_call", (event) => {
    const name = event.toolName;
    if (name !== "bash" && name !== "powershell") return;
    const input = event.input as { timeout?: unknown };
    if (input.timeout === undefined || input.timeout === null) {
      input.timeout = DEFAULT_COMMAND_TIMEOUT_SECONDS;
    }
  });

  pi.on("before_agent_start", (event) => {
    const options = event.systemPromptOptions;
    for (const name of SHELL_TOOLS) {
      if (!options.selectedTools.includes(name)) continue;
      const guidelines = options.toolGuidelines[name];
      if (guidelines === undefined) continue;
      const guideline = `Commands time out after ${DEFAULT_COMMAND_TIMEOUT_SECONDS} seconds by default; pass timeout (seconds) for longer commands.`;
      if (!guidelines.includes(guideline)) guidelines.push(guideline);
    }
  });
}
