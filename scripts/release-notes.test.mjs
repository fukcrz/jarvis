import { describe, expect, it } from "vitest";
import { formatNotes, noteLine, pickBaseTag } from "./release-notes.mjs";

describe("release notes", () => {
  it("strips the conventional type prefix", () => {    expect(noteLine("fix(sidebar): 路由指向已删除会话时不回写选中 state")).toBe("路由指向已删除会话时不回写选中 state");
    expect(noteLine("feat: 支持按项目过滤")).toBe("支持按项目过滤");
    expect(noteLine("subagent: remove timeline cards")).toBe("remove timeline cards");
    expect(noteLine("side chat: 只读会话不加载 MCP 扩展")).toBe("side chat: 只读会话不加载 MCP 扩展");
  });

  it("drops the release bump and non-visible types", () => {
    expect(noteLine("chore(release): 更新版本至 0.1.32")).toBeUndefined();
    expect(noteLine("docs: 补充发版说明")).toBeUndefined();
    expect(noteLine("test(ui): 补一次冒烟")).toBeUndefined();
    expect(noteLine("chore: 清理临时脚本")).toBeUndefined();
    expect(noteLine("   ")).toBeUndefined();
  });

  it("keeps the highest stable tag below the version as the base", () => {
    const tags = ["v0.1.28-beta.3", "v0.1.29", "v0.1.30", "v0.1.31-beta.1", "v0.1.32", "nightly"];
    expect(pickBaseTag("0.1.33", tags)).toBe("v0.1.32");
    expect(pickBaseTag("0.1.33-beta.1", tags)).toBe("v0.1.32");
    expect(pickBaseTag("0.1.30", tags)).toBe("v0.1.29");
    expect(pickBaseTag("0.1.28", tags)).toBeUndefined();
  });

  it("formats one bullet per subject without duplicates", () => {
    expect(formatNotes(["fix(a): 甲", "chore(release): 更新版本至 0.1.33", "fix(a): 甲", "docs: 乙", "feat: 丙"]))
      .toBe("· 甲\n· 丙");
  });
});
