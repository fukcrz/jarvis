// 发版说明：取上一个正式版标签到当前提交之间的提交标题，生成更新弹窗与 Release 说明用的纯文本。
// 用法：node scripts/release-notes.mjs [--out release-notes.txt] [--version 0.1.33]
// 不指定 --out 时写到标准输出；脚本会通过 GITHUB_OUTPUT 回报 has_notes。
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compareVersions, isPrerelease } from "./desktop-release.mjs";

/** 版本号提交只是发版动作本身，不进更新内容。 */
const RELEASE_SUBJECT = /^chore\(release\)/;
/** 这些约定式类型对使用者没有可见变化。 */
const SILENT_TYPES = new Set(["chore", "docs", "test", "style", "build", "ci"]);
const TYPED_SUBJECT = /^([a-z]+)(?:\([^)]*\))?:\s+/;

/** 提交标题转成一条更新内容；返回 undefined 表示这条不进更新内容。 */
export function noteLine(subject) {
  const text = subject.trim();
  if (text === "" || RELEASE_SUBJECT.test(text)) return undefined;
  const typed = TYPED_SUBJECT.exec(text);
  if (typed === null) return text;
  if (SILENT_TYPES.has(typed[1])) return undefined;
  const description = text.slice(typed[0].length).trim();
  return description === "" ? text : description;
}

function isStableVersion(version) {
  try {
    return !isPrerelease(version);
  } catch {
    return false;
  }
}

/** 起点是比当前版本低的最高正式版标签；没有（首个版本）时返回 undefined。 */
export function pickBaseTag(version, tags) {
  const stable = tags
    .map((tag) => tag.trim())
    .filter((tag) => tag.startsWith("v"))
    .map((tag) => ({ tag, version: tag.slice(1) }))
    .filter((item) => isStableVersion(item.version) && compareVersions(item.version, version) < 0)
    .sort((a, b) => compareVersions(a.version, b.version));
  return stable.at(-1)?.tag;
}

/** 提交标题列表转成一行一条的更新内容；同一条只留一次。 */
export function formatNotes(subjects) {
  const lines = [];
  for (const subject of subjects) {
    const line = noteLine(subject);
    if (line === undefined || lines.includes(line)) continue;
    lines.push(line);
  }
  return lines.map((line) => `· ${line}`).join("\n");
}

function git(args) {
  return execFileSync("git", args, { encoding: "utf8", windowsHide: true }).trim();
}

function main() {
  const args = process.argv.slice(2);
  const option = (name) => {
    const index = args.indexOf(name);
    return index === -1 ? undefined : args[index + 1];
  };
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const declared = option("--version") ?? JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
  const version = String(declared).trim().replace(/^v/, "");
  const tags = git(["tag", "--list"]).split("\n").filter(Boolean);
  const end = tags.includes(`v${version}`) ? `v${version}` : "HEAD";
  const base = pickBaseTag(version, tags);
  const range = base === undefined ? end : `${base}..${end}`;
  const notes = formatNotes(git(["log", "--no-merges", "--pretty=%s", range]).split("\n"));

  const out = option("--out");
  if (out === undefined) process.stdout.write(notes === "" ? "" : `${notes}\n`);
  else writeFileSync(resolve(out), notes === "" ? "" : `${notes}\n`);
  const output = process.env["GITHUB_OUTPUT"];
  if (output !== undefined) appendFileSync(output, `has_notes=${String(notes !== "")}\n`);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
