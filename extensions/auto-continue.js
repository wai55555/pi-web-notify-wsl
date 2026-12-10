/**
 * pi-auto-continue — when Pi gives up on a transient provider failure
 * (e.g. `UND_ERR_SOCKET: other side closed`), send a follow-up prompt so the
 * turn resumes without the user typing "続けて" by hand.
 *
 * Pi already retries these errors by itself (`retry` settings). This extension
 * only covers the case where that retry budget is exhausted: it waits a little,
 * then injects one user message, with a cap so a dead provider cannot loop.
 *
 * Disabled by default: auto-sending a prompt spends tokens without a human
 * deciding to. Opt in with <agent dir>/auto-continue.json:
 *   { "enabled": true, "maxAttempts": 3, "delaysMs": [5000, 15000, 30000],
 *     "message": "続けて" }
 * `/auto-continue on` enables it for the current session only.
 */
import { appendFileSync, readFileSync } from "node:fs";
import os from "node:os";

const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || `${os.homedir()}/.pi/agent`;
const CONFIG_PATH = `${AGENT_DIR}/auto-continue.json`;
const LOG_PATH = `${AGENT_DIR}/auto-continue.log`;

const DEFAULTS = {
  enabled: false,
  maxAttempts: 3,
  delaysMs: [5000, 15000, 30000],
  message: "続けて",
};

// Mirrors Pi's own retryable-provider-error pattern (pi-ai utils/retry).
const RETRYABLE =
  /other side closed|UND_ERR_SOCKET|ECONNRESET|ECONNABORTED|ETIMEDOUT|EPIPE|fetch failed|socket hang up|socket connection was closed|network.?(error|closed)|connection.?(error|reset|lost|closed|refused)|terminated|timed? ?out|timeout|overloaded|rate.?limit|too many requests|(?<![a-z0-9])(?:429|500|502|503|504|520|524|525)(?![a-z0-9])|service.?(is )?(temporarily )?unavailable|server.?error|internal.?error|stream (was )?interrupted|ended without|returned an empty response|stream disconnected/i;

function log(line) {
  try {
    appendFileSync(LOG_PATH, `${new Date().toISOString()}\t${line}\n`);
  } catch {
    /* best-effort */
  }
}

function readConfig() {
  try {
    const parsed = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { ...DEFAULTS, ...parsed };
    }
  } catch {
    /* defaults */
  }
  return { ...DEFAULTS };
}

export default function (pi) {
  const state = { attempts: 0, lastError: "", timer: undefined, disabled: false };

  const reset = (why) => {
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
    if (state.attempts > 0) log(`reset (${why}) after ${state.attempts} attempt(s)`);
    state.attempts = 0;
    state.lastError = "";
  };

  pi.on("message_end", (event) => {
    const msg = event?.message;
    if (!msg || msg.role !== "assistant") return;
    if (msg.stopReason === "error") {
      state.lastError = String(msg.errorMessage || "unknown provider error");
      log(`provider error: ${state.lastError.slice(0, 200)}`);
    } else {
      reset("successful assistant response");
    }
  });

  pi.on("input", (event) => {
    // A real (re)prompt from the user or another client supersedes auto-continue.
    if (event?.source !== "extension") reset("external input");
  });

  pi.on("agent_settled", (event) => {
    const cfg = readConfig();
    if (state.disabled || cfg.enabled === false) return;
    if (event?.aborted) return;
    if (!state.lastError) return;
    if (!RETRYABLE.test(state.lastError)) {
      log(`not retryable, skipping: ${state.lastError.slice(0, 120)}`);
      return;
    }
    const max = Number(cfg.maxAttempts ?? DEFAULTS.maxAttempts);
    if (state.attempts >= max) {
      log(`giving up after ${state.attempts} auto-continue attempt(s)`);
      return;
    }
    const delays = Array.isArray(cfg.delaysMs) && cfg.delaysMs.length > 0 ? cfg.delaysMs : DEFAULTS.delaysMs;
    const delay = Number(delays[Math.min(state.attempts, delays.length - 1)] ?? 5000);
    state.attempts += 1;
    const attempt = state.attempts;
    log(`scheduling auto-continue #${attempt}/${max} in ${delay}ms`);
    state.timer = setTimeout(() => {
      state.timer = undefined;
      try {
        log(`sending follow-up #${attempt}: ${JSON.stringify(cfg.message ?? DEFAULTS.message)}`);
        pi.sendUserMessage(String(cfg.message ?? DEFAULTS.message));
      } catch (error) {
        log(`sendUserMessage failed: ${error?.message ?? error}`);
      }
    }, delay);
    state.timer.unref?.();
  });

  pi.registerCommand("auto-continue", {
    description: "Show or toggle automatic resend after provider errors: /auto-continue [on|off|status]",
    handler: (args, ctx) => {
      const action = (args || "").trim();
      if (action === "on") state.disabled = false;
      if (action === "off") state.disabled = true;
      const cfg = readConfig();
      const lines = [
        `auto-continue: ${state.disabled ? "off (this session)" : cfg.enabled === false ? "off (config)" : "on"}`,
        `attempts this run: ${state.attempts}/${cfg.maxAttempts ?? DEFAULTS.maxAttempts}`,
        `delays: ${(cfg.delaysMs ?? DEFAULTS.delaysMs).join(", ")} ms`,
        `message: ${JSON.stringify(cfg.message ?? DEFAULTS.message)}`,
        `config: ${CONFIG_PATH}`,
        `last error: ${state.lastError ? state.lastError.slice(0, 120) : "(none)"}`,
      ];
      ctx.ui?.notify?.(lines.join(" | "), "info");
    },
  });

  log("extension loaded");
}
