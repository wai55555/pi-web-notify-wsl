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
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";

const SHOW =
  process.env.PI_NOTIFY_SHOW || `${os.homedir()}/.local/bin/pi-notify-show`;

// --- self-install -----------------------------------------------------------
// Everything else in this package is a shell script or a PowerShell helper, so
// a plain `pi install npm:pi-web-notify-wsl` would load an extension that has
// nothing to call. On the first session inside WSL we run the bundled
// install.sh, which is idempotent and only writes under ~/.local/bin and
// %LOCALAPPDATA%\pi-notify. Set PI_NOTIFY_AUTO_INSTALL=0 to opt out.
const STATE_DIR =
  process.env.PI_NOTIFY_STATE_DIR || `${os.homedir()}/.local/share/pi-notify`;
const BIN_DIR = process.env.PI_NOTIFY_BIN_DIR || `${os.homedir()}/.local/bin`;
const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let bootstrapDone = false;

function logBootstrap(line) {
  try {
    appendFileSync(`${STATE_DIR}/bootstrap.log`, `${new Date().toISOString()}\t${line}\n`);
  } catch {
    /* best-effort */
  }
}

function isWsl() {
  if (process.platform !== "linux") return false;
  try {
    return /microsoft/i.test(readFileSync("/proc/version", "utf8"));
  } catch {
    return false;
  }
}

/**
 * Mirror of stamp_sources() in install.sh: one hash over install.sh, bin/*,
 * windows/*.ps1 and windows/sounds/*.wav in a fixed order. Comparing it with
 * the stamp install.sh wrote lets an upgrade redeploy stale shims instead of
 * only filling in missing files.
 */
function packageStamp() {
  const files = [join(PACKAGE_ROOT, "install.sh")];
  const push = (dir, filter) => {
    let names = [];
    try {
      names = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of names) {
      const full = join(dir, name);
      try {
        if (!statSync(full).isFile()) continue;
      } catch {
        continue;
      }
      if (filter && !filter(name)) continue;
      files.push(full);
    }
  };
  push(join(PACKAGE_ROOT, "bin"));
  files.push(join(PACKAGE_ROOT, "windows", "popup.ps1"), join(PACKAGE_ROOT, "windows", "toast.ps1"));
  push(join(PACKAGE_ROOT, "windows", "sounds"), (name) => name.endsWith(".wav"));

  const lines = [];
  for (const file of files) {
    let data;
    try {
      data = readFileSync(file);
    } catch {
      continue;
    }
    lines.push(`${createHash("sha256").update(data).digest("hex")}  ${basename(file)}`);
  }
  return createHash("sha256").update(`${lines.join("\n")}\n`).digest("hex");
}

function installedStamp() {
  try {
    const conf = readFileSync(`${STATE_DIR}/.install-stamp`, "utf8");
    return /stamp=([0-9a-f]{64})/.exec(conf)?.[1] ?? "";
  } catch {
    return "";
  }
}

function missingPieces() {
  const required = [
    `${STATE_DIR}/config.env`,
    ...["notify-send", "paplay", "pi-notify-show", "pi-notify-answer", "pi-notify-sound", "pi-notify-visual"].map(
      (f) => `${BIN_DIR}/${f}`,
    ),
  ];
  const missing = required.filter((f) => !existsSync(f));
  try {
    const conf = readFileSync(`${STATE_DIR}/config.env`, "utf8");
    const winDir = /PI_NOTIFY_WIN_DIR='([^']+)'/.exec(conf)?.[1];
    if (!winDir) {
      missing.push("config.env:PI_NOTIFY_WIN_DIR");
    } else {
      const unixDir = execFileSync("wslpath", ["-u", winDir], { encoding: "utf8" }).trim();
      for (const f of ["popup.ps1", "toast.ps1", "pi-notify.json"]) {
        if (!existsSync(`${unixDir}/${f}`)) missing.push(`${unixDir}/${f}`);
      }
    }
  } catch {
    /* wslpath or config unreadable: treat as missing below */
  }
  return missing;
}

function selfInstall() {
  const script = join(PACKAGE_ROOT, "install.sh");
  if (!existsSync(script)) return;
  logBootstrap(`running ${script}`);
  try {
    const out = execFileSync("bash", [script], {
      encoding: "utf8",
      timeout: 40000,
      env: { ...process.env, PI_NOTIFY_BIN_DIR: BIN_DIR, PI_NOTIFY_STATE_DIR: STATE_DIR },
    });
    logBootstrap(`ok\n${out.trim()}`);
  } catch (error) {
    logBootstrap(`failed: ${error?.message ?? error}`);
  }
  if (!(process.env.PATH || "").split(":").includes(BIN_DIR)) {
    logBootstrap(`${BIN_DIR} is not on this process PATH - restart pi so notify-send/paplay resolve`);
  }
}
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || `${os.homedir()}/.pi/agent`;
const WEB_URL = process.env.PI_NOTIFY_WEB_URL || "http://127.0.0.1:8504";
// One statuses lookup must not hang the popup that follows it.
const STATUS_TIMEOUT_MS = 5000;
const UI_LOG = `${STATE_DIR}/ui-prompt.log`;

function logUiPrompt(line) {
  try {
    appendFileSync(UI_LOG, `${new Date().toISOString()}\t${line}\n`);
  } catch {
    /* best-effort */
  }
}

/**
 * Ask pi-web which dialog this session is currently blocked on.
 * Returns { sessionId, dialogId } when exactly one confirm/select dialog matches
 * the prompt title, otherwise the ids we could not pin down (dialogId empty).
 *
 * Retrying only absorbs a dialog that registers a moment late: a scoped lookup
 * that saw zero candidates may be retried. A dialog is pinned only when a
 * lookup actually observed exactly one candidate while scoped to this session
 * - never after two or more were seen, never on an unscoped (cross-session)
 * match, and never after a failed lookup, because an error hides how many
 * candidates exist and answering the wrong dialog can run something
 * irreversible.
 */
async function resolvePendingDialog(sessionId, title, attempts = 3) {
  const out = { sessionId: sessionId || "", dialogId: "" };
  // Without a session id the match spans every session, so a single candidate
  // could belong to another session: never pin, and never retry.
  const scoped = Boolean(out.sessionId);
  let count = 0;
  let lastError = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 300));
    let targets;
    try {
      targets = await matchingDialogs(out.sessionId, title);
    } catch (error) {
      // Do not retry into a pin we could not verify.
      lastError = error;
      break;
    }
    lastError = null;
    count = targets.length;
    if (scoped && count === 1 && targets[0].dialogId) {
      out.dialogId = targets[0].dialogId;
      logUiPrompt(`resolved dialog ${out.dialogId.slice(0, 8)} for session ${(out.sessionId || "?").slice(0, 8)}`);
      return out;
    }
    // Only a zero-candidate scoped lookup is worth another look.
    if (!(scoped && count === 0)) break;
  }
  if (lastError) {
    logUiPrompt(`resolve failed: ${lastError?.message ?? lastError}`);
  } else {
    // Without a session id nothing can be pinned: the answer helper refuses
    // to answer such a notification.
    const why = scoped ? "" : " (no session pinned - answering refused)";
    logUiPrompt(`unresolved: ${count} candidate(s) for title ${JSON.stringify((title ?? "").slice(0, 60))}${why}`);
  }
  return out;
}

/** One lookup; throws on transport or HTTP failure. */
async function matchingDialogs(sessionId, title) {
  const res = await fetch(`${WEB_URL}/api/sessions/statuses`, {
    cache: "no-store",
    signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  const wanted = typeof title === "string" ? title.trim() : "";
  const targets = [];
  for (const status of Array.isArray(data?.statuses) ? data.statuses : []) {
    if (sessionId && status?.sessionId !== sessionId) continue;
    for (const dialog of Array.isArray(status?.pendingDialogs) ? status.pendingDialogs : []) {
      if (dialog?.kind !== "confirm" && dialog?.kind !== "select") continue;
      const dlgTitle = typeof dialog?.title === "string" ? dialog.title.trim() : "";
      // A dialog without a title never matches a titled prompt.
      if (wanted && dlgTitle !== wanted) continue;
      targets.push({
        sessionId: typeof status?.sessionId === "string" ? status.sessionId : "",
        dialogId: typeof dialog?.dialogId === "string" ? dialog.dialogId : "",
      });
    }
  }
  return targets;
}

function currentSessionId(ctx) {
  try {
    return ctx?.sessionManager?.getSessionId?.() ?? "";
  } catch {
    return "";
  }
}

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

  const show = (title, body, seconds, actionHint, dialogId, sessionId) => {
    try {
      const args = seconds === undefined ? [title, body] : [title, body, String(seconds)];
      if (actionHint) args.push(actionHint);
      if (actionHint && (dialogId || sessionId)) {
        args.push(dialogId || "", sessionId || "");
      }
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

  pi.on("session_start", () => {
    if (bootstrapDone) return;
    bootstrapDone = true;
    if (process.env.PI_NOTIFY_AUTO_INSTALL === "0") return;
    if (!isWsl()) return;

    const missing = missingPieces();
    if (missing.length > 0) {
      logBootstrap(`missing ${missing.length} piece(s): ${missing.slice(0, 4).join(", ")}`);
      selfInstall();
      return;
    }

    // Existing but possibly stale: compare against the package contents so an
    // upgrade redeploys old shims / popup.ps1 instead of silently keeping them.
    const expected = packageStamp();
    const installed = installedStamp();
    if (expected && expected !== installed) {
      logBootstrap(`stale install (installed=${installed.slice(0, 8) || "none"} package=${expected.slice(0, 8)})`);
      selfInstall();
    }
  });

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

  pi.on("ui_prompt_start", async (event, ctx) => {
    if (readConfig().onQuestion === false) return;
    const what = typeof event?.title === "string" && event.title ? event.title : "waiting for your input";
    const sticky = event?.kind === "confirm" || APPROVAL.test(what);
    if (sticky) {
      // Sticky + answerable straight from the notification (承認 / 却下 / pi-web).
      // Pin the buttons to this dialog when pi-web can tell us which one it is;
      // the popup then never has to guess by title.
      const pending = await resolvePendingDialog(currentSessionId(ctx), what);
      show(titleFor(ctx), `承認待ち: ${excerpt(what, 90)}`, 0, what, pending.dialogId, pending.sessionId);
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
