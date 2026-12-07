/**
 * pi-web-notify-wsl — visual notifications for Pi on WSL, drawn on Windows.
 *
 * - title carries the *Pi session name* (falls back to the workspace directory)
 * - body is a short excerpt of the assistant reply, so the popup is informative
 * - approvals stay on screen until clicked and can be answered from the popup
 *   (承認 / 却下), which needs pi-web's local API
 * - sounds are handled by pi-notify itself (through the paplay shim), so this
 *   extension never plays audio
 */
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import os from "node:os";

const SHOW =
  process.env.PI_NOTIFY_SHOW || `${os.homedir()}/.local/bin/pi-notify-show`;
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || `${os.homedir()}/.pi/agent`;
const DEFAULTS = {
  onComplete: true,
  onQuestion: true,
  onError: false,
  minWorkMs: 2000,
};

function readConfig() {
  for (const dir of [AGENT_DIR, `${os.homedir()}/.pi/agents`]) {
    try {
      const parsed = JSON.parse(readFileSync(`${dir}/settings.json`, "utf8"));
      const notify = parsed?.notify;
      if (notify && typeof notify === "object" && !Array.isArray(notify)) {
        return { ...DEFAULTS, ...notify };
      }
    } catch {
      /* try next */
    }
  }
  return { ...DEFAULTS };
}

/** Turn the last assistant reply into one short line that fits the popup. */
function excerpt(raw, max = 110) {
  let t = String(raw ?? "");
  t = t.replace(/```[\s\S]*?```/g, " ");          // fenced code
  t = t.replace(/^\s*\|.*$/gm, " ");                // table rows
  t = t.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");    // links
  t = t.replace(/^\s{0,3}#{1,6}\s*/gm, "");          // headings
  t = t.replace(/[*_`>~]/g, "");                    // inline markers
  t = t.replace(/\s+/g, " ").trim();
  if (!t) return "";
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function assistantText(message) {
  const content = message?.content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const block of content) {
    if (block?.type === "text" && typeof block.text === "string") out += block.text;
  }
  return out;
}

function formatDuration(ms) {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
}

export default function (pi) {
  const state = { turnStart: 0, toolCalls: 0, errored: false, lastReply: "" };

  const show = (title, body, seconds, actionHint) => {
    try {
      const args = seconds === undefined ? [title, body] : [title, body, String(seconds)];
      if (actionHint) args.push(actionHint);
      execFile(SHOW, args, () => {});
    } catch {
      /* best-effort */
    }
  };

  const titleFor = (ctx) => {
    let name = "";
    try {
      name = pi.getSessionName?.() ?? "";
    } catch {
      name = "";
    }
    if (name) return `Pi (${name})`;
    const dir = ctx?.cwd ? basename(ctx.cwd) : "";
    return dir ? `Pi (${dir})` : "Pi";
  };

  pi.on("message_end", (event) => {
    const msg = event?.message;
    if (!msg || msg.role !== "assistant") return;
    const text = assistantText(msg);
    if (text.trim()) state.lastReply = text;
  });

  pi.on("turn_start", () => {
    state.turnStart = Date.now();
    state.toolCalls = 0;
    state.errored = false;
    state.lastReply = "";
  });

  pi.on("tool_result", (event, ctx) => {
    state.toolCalls += 1;
    if (!event?.isError) return;
    if (state.errored) return;
    state.errored = true;
    if (readConfig().onError !== true) return;
    show(titleFor(ctx), "An error occurred");
  });

  // Approvals (git-guard etc.) must not vanish before the user sees them, so
  // those stay on screen until clicked; plain questions still auto-hide.
  const APPROVAL = /承認|許可|approve|permission|confirm|実行して|push|merge|force/i;

  pi.on("ui_prompt_start", (event, ctx) => {
    if (readConfig().onQuestion === false) return;
    const what = typeof event?.title === "string" && event.title ? event.title : "waiting for your input";
    const sticky = event?.kind === "confirm" || APPROVAL.test(what);
    if (sticky) {
      // Sticky + answerable straight from the notification (承認 / 却下 / pi-web).
      show(titleFor(ctx), `承認待ち: ${excerpt(what, 90)}`, 0, what);
      return;
    }
    show(titleFor(ctx), `Question: ${what}`);
  });

  pi.on("agent_settled", (event, ctx) => {
    const cfg = readConfig();
    if (cfg.onComplete === false) return;
    if (event?.aborted) return;
    if (state.errored) return;
    const dur = state.turnStart ? Date.now() - state.turnStart : 0;
    if (dur < (cfg.minWorkMs ?? 2000) && state.toolCalls === 0) return;
    const body = excerpt(state.lastReply) || "Task complete";
    show(titleFor(ctx), body);
  });

  pi.registerCommand("notify-visual", {
    description: "Show how popups are titled for this session: /notify-visual [test]",
    handler: (args, ctx) => {
      const title = titleFor(ctx);
      if ((args || "").trim() === "test") {
        show(title, excerpt(state.lastReply) || "visual notification test");
        ctx.ui?.notify?.(`Popup dispatched as "${title}"`, "info");
        return;
      }
      ctx.ui?.notify?.(`Popups for this session are titled "${title}"`, "info");
    },
  });

  pi.registerCommand("notify-approval-test", {
    description: "承認ボタンの動作確認（何も実行しません）: /notify-approval-test",
    handler: async (_args, ctx) => {
      const ok = await ctx.ui.confirm(
        "承認ボタンのテスト",
        "このダイアログに、通知の「承認」「却下」ボタンで答えてください。何も実行されません。",
      );
      ctx.ui?.notify?.(ok ? "承認されました（テスト）" : "却下されました（テスト）", "info");
    },
  });
}
