import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { check as checkUpdate } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { marked, Marked } from "marked";
import { markedHighlight } from "marked-highlight";
import hljs from "highlight.js";
import markedKatex from "marked-katex-extension";
import mermaid from "mermaid";
import "katex/dist/katex.min.css";

marked.setOptions({ breaks: true, gfm: true });
// hljs.highlightAuto() tries every registered language, which is by far the most
// expensive thing we do per render — measured on a realistic pentest answer it
// is 244-441x the cost of the rest of the markdown pipeline (an 11 KB answer:
// 270ms with highlighting, 0.6ms without). Auto-detecting a huge log is
// pathological and useless, so cap it.
const HL_AUTO_MAX = 20_000;
const highlightCode = (code: string, lang: string) => {
  if (lang === "mermaid") return code;
  if (lang && hljs.getLanguage(lang)) {
    try { return hljs.highlight(code, { language: lang }).value; } catch { /* fall through */ }
  }
  if (code.length > HL_AUTO_MAX) return escapeHtml(code);
  try { return hljs.highlightAuto(code).value; } catch { return code; }
};
// Syntax highlighting (highlight.js) — skip fenced ```mermaid so those survive
// as raw text for the diagram renderer below.
marked.use(markedHighlight({ langPrefix: "hljs language-", highlight: highlightCode }));
// KaTeX math ($…$ and $$…$$).
marked.use(markedKatex({ throwOnError: false, nonStandard: true }));

// --- highlighting inside tool cards --------------------------------------
//
// Markdown fences in an answer were highlighted; tool cards were not. That is
// backwards, because most of the actual code in a session lives in a card: the
// shell line the agent ran, the python it heredoc'd into it, and the JSON that
// came back.
//
// TWO things keep this cheap, and both are load-bearing.
//
// 1. The language is always EXPLICIT. Measured here with the same harness that
//    produced the HL_AUTO_MAX note above: `json` on 265 KB costs 32ms, while
//    highlightAuto on 53 KB costs 533ms -- about 80x worse on a fifth of the
//    input. Auto-detection on tool output is not an option.
// 2. It runs ONCE, when the command finishes. Output arrives as a flood (a
//    nuclei run emits thousands of chunks) and the streaming path appends text
//    nodes batched to one paint per frame precisely to avoid re-rendering the
//    buffer per chunk. Highlighting per delta would re-parse everything each
//    time -- the O(n^2) that append path exists to prevent. So nothing is
//    highlighted while it streams.
const HILITE_MAX = 300_000;

function hiliteHtml(text: string, lang: string): string | null {
  if (!text || text.length > HILITE_MAX || !hljs.getLanguage(lang)) return null;
  try { return hljs.highlight(text, { language: lang }).value; } catch { return null; }
}

/** Paint `text` into `el` highlighted as `lang`, or as plain text if that fails. */
function paintCode(el: HTMLElement, text: string, lang: string | null) {
  const html = lang ? hiliteHtml(text, lang) : null;
  if (html) el.innerHTML = html;
  else el.textContent = text;
}

/** The language of a tool's OUTPUT, when it obviously has one.
 *
 * Deliberately only JSON. Guessing at a scan dump is what highlightAuto does,
 * and it is both wrong and slow; a tool that returns JSON is the case worth
 * detecting because it is structured and the agent reads it constantly. */
function outputLang(text: string): string | null {
  const t = text.trim();
  if (!t || t.length > HILITE_MAX || !/^[[{]/.test(t)) return null;
  try { JSON.parse(t); return "json"; } catch { /* maybe JSONL */ }
  // One JSON object per line: an audit log or a findings store read with `cat`.
  // EVERY line has to parse, otherwise a log that merely opens with `{` gets
  // highlighted as something it is not.
  const lines = t.split("\n").filter((l) => l.trim());
  if (lines.length < 2 || lines.length > 20_000) return null;
  try {
    for (const l of lines) JSON.parse(l);
    return "json";
  } catch { return null; }
}

/** The language of a script passed to an interpreter on the command line. */
function scriptLang(invocation: string): string {
  const s = invocation.toLowerCase();
  if (/\bpython3?\b/.test(s)) return "python";
  if (/\bnode\b/.test(s)) return "javascript";
  if (/\bperl\b/.test(s)) return "perl";
  if (/\bruby\b/.test(s)) return "ruby";
  if (/\bjq\b/.test(s)) return "json";
  return "bash";
}

const HEREDOC = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/;

/** A shell command as HTML, with an embedded script body in its OWN language.
 *
 * `python3 - <<'PY' … PY` is one shell command containing a python program, and
 * highlighting the whole thing as bash renders the python as noise. So the
 * heredoc body is split out and highlighted as python (or node/perl/ruby, from
 * the interpreter that opened it). Everything else is bash. */
function commandHtml(cmd: string): string {
  const bash = (t: string) => (t ? hiliteHtml(t, "bash") ?? escapeHtml(t) : "");
  const m = HEREDOC.exec(cmd);
  if (m) {
    const nl = cmd.indexOf("\n", m.index);
    if (nl !== -1) {
      const head = cmd.slice(0, nl + 1);
      const rest = cmd.slice(nl + 1);
      // `<<-TAG` allows the terminator to be indented; plain `<<TAG` does not,
      // but accepting leading whitespace either way costs nothing and avoids
      // rendering the whole tail as a script when a command is indented.
      const close = new RegExp(`^[ \t]*${m[2]}[ \t]*$`, "m").exec(rest);
      const body = close ? rest.slice(0, close.index) : rest;
      const tail = close ? rest.slice(close.index) : "";
      const lang = scriptLang(head);
      const inner = body ? hiliteHtml(body, lang) ?? escapeHtml(body) : "";
      return bash(head) + inner + bash(tail);
    }
  }
  // `python3 -c '…'`: the script is the quoted argument. Only when the quote
  // closes the command, so a `-c` buried mid-pipeline is left as bash rather
  // than guessed at.
  const c = /^(.*?\b(?:python3?|node|perl|ruby)\s+(?:-\S+\s+)*-c\s*)(['"])([\s\S]*)\2\s*$/.exec(cmd);
  if (c) {
    const inner = hiliteHtml(c[3], scriptLang(c[1])) ?? escapeHtml(c[3]);
    return bash(c[1]) + escapeHtml(c[2]) + inner + escapeHtml(c[2]);
  }
  return bash(cmd);
}

// A second, HIGHLIGHT-FREE renderer used for every intermediate repaint while a
// message streams. Streaming re-renders the whole answer each repaint, so
// paying for syntax highlighting on text that is about to be replaced is pure
// waste — it was what pinned the main thread during an engagement. The message
// is re-rendered once through the full pipeline when it finalizes.
const markedFast = new Marked();
markedFast.setOptions({ breaks: true, gfm: true });
markedFast.use(markedKatex({ throwOnError: false, nonStandard: true }));
mermaid.initialize({ startOnLoad: false, securityLevel: "strict" });

// Render any ```mermaid blocks inside a finalized message container to SVG.
let mermaidSeq = 0;
function enhanceMermaid(container: HTMLElement) {
  const blocks = container.querySelectorAll("code.language-mermaid");
  blocks.forEach((code) => {
    const pre = code.closest("pre") ?? code;
    const src = (code.textContent || "").trim();
    if (!src) return;
    const id = `mmd-${++mermaidSeq}`;
    mermaid.render(id, src).then(({ svg }) => {
      const box = document.createElement("div");
      box.className = "mermaid-diagram";
      box.innerHTML = svg;
      pre.replaceWith(box);
    }).catch(() => { /* leave the code block as-is on parse error */ });
  });
}

// Add a Copy button to each code block in a rendered answer (skips mermaid,
// which becomes a diagram). Idempotent — safe to call after re-render/restore.
function enhanceCodeBlocks(container: HTMLElement) {
  container.querySelectorAll("pre").forEach((pre) => {
    if (pre.querySelector(":scope > .code-copy")) return;   // already added
    if (pre.querySelector("code.language-mermaid")) return; // rendered as a diagram
    const code = pre.querySelector("code");
    // Name the language next to the button. An answer here is mostly payloads
    // and commands, and `bash` vs `python` vs `http` decides what you can do
    // with the block — worth saying rather than leaving to inference.
    const lang = (/language-([a-z0-9+#.-]+)/i.exec(code?.className ?? "")?.[1] ?? "").toLowerCase();
    if (lang && lang !== "text") {
      const tag = document.createElement("span");
      tag.className = "code-lang";
      tag.textContent = lang;
      pre.appendChild(tag);
    }
    const btn = document.createElement("button");
    btn.className = "code-copy";
    btn.type = "button";
    btn.title = "Copy code";
    btn.textContent = "Copy";
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      copyWithFeedback((code?.textContent ?? pre.textContent ?? "").replace(/\n$/, ""), btn);
    });
    pre.appendChild(btn);
  });
}

type ProviderInfo = { id: string; display: string };
type Model = {
  id: string;
  display_name: string;
  description: string;
  context_length: number | null;
  supports_vision: boolean;
  prompt_price: string | null;
  reasoning_effort: string;
};
type SettingsView = {
  provider: string;
  has_openrouter_key: boolean;
  has_vercel_key: boolean;
  has_cheaper_inference_key: boolean;
  has_abliteration_key: boolean;
  has_near_ai_key: boolean;
  personality: string | null;
  custom_instructions: string | null;
  working_dir: string;
  kali_mode: boolean;
  runtime: string;
  warn_without_vpn?: boolean;
  limit_runtime_mount?: boolean;
  allow_host_commands?: boolean;
  services_mode?: string;
};
type Notif = { method: string; params: any };

type ResizeDir =
  | "North" | "South" | "East" | "West"
  | "NorthEast" | "NorthWest" | "SouthEast" | "SouthWest";
const RESIZE_DIRS: Record<string, ResizeDir> = {
  n: "North", s: "South", e: "East", w: "West",
  ne: "NorthEast", nw: "NorthWest", se: "SouthEast", sw: "SouthWest",
};

const GREETINGS = [
  "What should we hack?",
  "Got an idea?",
  "What are we testing today?",
  "Where do we start?",
  "What's our target today?",
  "What's on the scope today?",
  "What are we exploiting today?",
  "Ready to find some vulns?",
];
const SUGGESTIONS = [
  { icon: "🛰", label: "Recon a target", text: "Run reconnaissance on the target: " },
  { icon: "🔎", label: "Scan for vulns", text: "Scan this host for vulnerabilities and prioritize findings: " },
  { icon: "🧬", label: "Review a repo", text: "Audit this repository for security issues: " },
  { icon: "💥", label: "Write a PoC", text: "Write a working proof-of-concept exploit for: " },
];

type ItemBlock = {
  root: HTMLElement;
  buffer: string;
  /// `final` is true only for `item/completed`. It matters for commands:
  /// `item/started` reports status `inProgress` too, so the status alone
  /// cannot tell a command still streaming from one left running in the
  /// background after its tool call returned.
  setFinal?: (item: any, final?: boolean) => void;
  appendDelta?: (s: string) => void;
};

/// One process still running after the tool call that started it returned.
type BgJob = {
  /// Keyed by codex's `processId` when it reports one, otherwise by the item
  /// id, so a job is still tracked and shown when the id is absent.
  key: string;
  /// Only set when codex named the process. Without it there is nothing to
  /// pass to `command/exec/terminate`, so the job can be shown but not killed.
  processId?: string;
  command: string;
  startedMs: number;
  /// The card that started it, so the strip can scroll to it and relabel it
  /// once the process is gone.
  card: HTMLElement;
  /// Set while a terminate is in flight, so a second click does not re-send it.
  killing?: boolean;
};

// What `branch_context` extracted for a branch: the file the agent can read,
// a bounded digest to prepend to the first message, and what the cut spans.
interface BranchContext {
  path: string;
  host_path: string;
  inline: string;
  items: number;
  compactions: number;
}

interface Session {
  id: string;
  title: string;
  threadId: string | null;
  // The provider the current codex thread was CREATED under. codex pins a
  // thread to its creation provider (turn/start & thread/resume ignore
  // modelProvider — verified), so a provider switch must start a new thread.
  threadProvider?: string;
  workingDir: string;
  turnsEl: HTMLDivElement;
  blocks: Map<string, ItemBlock>;
  planEl: HTMLUListElement | null;
  running: boolean;
  starting: boolean;
  started: boolean;
  archived: boolean;
  unread: boolean;
  resumed?: boolean;
  // Per-chat composer settings + draft.
  provider: string;
  model: string;
  effort: string;
  mode: "agent" | "ask";
  permission: "full_access" | "ask_approval" | "auto_review" | "read_only";
  auto: boolean;
  role: "default" | "task" | "validate";
  draft: string;
  escalation: number;
  recency: number;
  queue: string[];
  // How many user messages this conversation has, counting the ones scrolled
  // off the top and any that were never rendered. Every rendered user message
  // is tagged with its number, which is how a branch names its cut point to the
  // backend (which counts the same prompts out of the rollout).
  userOrdinal?: number;
  // Set on a branch until its first message carries the extracted context.
  branchContext?: BranchContext;
  // The engagement directory this session records into. Only sessions STARTED
  // after the ledger shipped have one: a chat restored from before keeps
  // working exactly as it did, with no directory and no injected instructions.
  /// Ledger instructions waiting to ride out with the next message.
  pendingLedgerPreamble?: string;
  ledgerDir?: string;
  /// Interval that refreshes the context meter during a turn.
  ctxPoll?: number;
  /// Bounds how long a queued steer waits when no item completes.
  queueTimer?: number;
  /// Set once a rollout lookup has been attempted, so it runs at most once.
  ledgerRecovered?: boolean;
  /// The same directory as the HOST sees it, for display and deletion.
  ledgerHostDir?: string;
  ledgerFindings?: string;
  ledgerNotes?: string;
  cmdSig?: string;
  cmdRepeat?: number;
  /// Processes the agent left running through unified exec, by codex processId.
  /// A unified-exec process outlives the turn that started it, so these are the
  /// only record the UI has of work still happening after a turn ends.
  bgJobs?: Map<string, BgJob>;
  /// Commands and findings recorded in the CURRENT turn, reset on turn/started.
  /// Goal mode uses them to tell a round of work from a turn that stopped just
  /// to write a finding up.
  turnCommands?: number;
  turnFindings?: number;
  /// Every assistant message of the turn in flight, joined. `lastAgentMessage`
  /// is only the final one, so a goal marker written before a closing remark
  /// used to be missed and the goal kept going after it was already met.
  turnAgentText?: string;
  /// An active `/goal`: the session keeps working until it is met.
  goal?: GoalState;
  /// A `/goal` whose instructions have not ridden out yet.
  pendingGoal?: string;
  // Live context usage for this thread, from codex's thread/tokenUsage/updated.
  // The point is to see compaction COMING: codex compacts at a threshold of the
  // model's window, and until now the first sign of it was the conversation
  // silently losing its earlier turns.
  ctxUsed?: number;
  /// Characters seen in this chat, for the estimate used when codex reports
  /// no usage (it stays silent through the OpenCodex proxy).
  ctxChars?: number;
  ctxWindow?: number;
  // When the task was last re-sent after a compaction. Every compaction gets
  // one (a long engagement compacts repeatedly and loses the thread each
  // time); the timestamp only guards against re-anchoring in a tight loop.
  lastAnchorMs?: number;
  // Per-turn: did the model emit ANY output (text, reasoning, or a command)?
  // Used to detect a fully-empty completion (e.g. Anthropic models decline the
  // security persona and return nothing) so the UI surfaces it, without a false
  // positive on a turn that ran commands but produced no final message.
  sawOutputThisTurn?: boolean;
  // Per-turn timing/selection, for the per-answer Info popover. turnStartMs is
  // stamped on turn/started; the answer element is tagged so Info can correlate
  // it to the ocx usage record(s) in that window.
  turnStartMs?: number;
  turnModel?: string;
  lastAnswerEl?: HTMLElement;
  // Last model Auto used in this chat, so we only note a switch when it changes.
  autoModel?: string;
  // Which half of the Auto pipeline this chat is in: recon (investigate and
  // confirm) or exploit. Sticky across turns; see autoPhase.
  phase?: AutoPhase;
  thinkingEl?: HTMLElement;
  thinkTimer?: number;
  // "Still working" heartbeat for a running turn that has gone quiet. The
  // Thinking indicator above only covers the wait BEFORE the first block; once
  // output exists, a long silent gap (a slow tool, a long think between tool
  // calls, a stalled provider) would otherwise look like a frozen UI.
  idleEl?: HTMLElement;
  idleTimer?: number;
  lastActivityMs?: number;
  lastText?: string;
  lastImages?: string[];
  // Shell-style prompt history for this chat (every message you've sent, oldest
  // first). Up/Down in the composer walk it. Seeded from the transcript on resume.
  sentHistory: string[];
}

const app = document.getElementById("app")!;

const state = {
  providers: [] as ProviderInfo[],
  provider: "openrouter",
  models: [] as Model[],
  model: "",
  mode: "agent" as "agent" | "ask",
  auto: false,
  effort: "high",
  permission: "full_access" as "full_access" | "ask_approval" | "auto_review" | "read_only",
  keys: { openrouter: false, vercel: false, cheaperInference: false, abliteration: false, nearAi: false },
  personality: null as string | null,
  customInstructions: "",
  workingDir: "",
  kaliMode: false,
  runtime: "host",
  warnWithoutVpn: true,
  limitRuntimeMount: false,
  allowHostCommands: false,
  sessions: [] as Session[],
  activeSessionId: "",
  attachments: [] as { path: string; name: string; isImage: boolean }[],
};

const IMAGE_RE = /\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i;

// Matching line-icon set (archive box, restore, trash).
const PREV_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
  '<path d="M18 6 9 12l9 6V6Z"/><path d="M6 5v14"/></svg>';
const NEXT_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
  '<path d="m6 6 9 6-9 6V6Z"/><path d="M18 5v14"/></svg>';
const WRAP_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
  '<path d="M4 6h16"/><path d="M4 12h12a3 3 0 0 1 0 6h-3"/><path d="m15 15-2 3 2 3"/><path d="M4 18h4"/></svg>';
const SAVE_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
  '<path d="M12 4v10"/><path d="m8 11 4 4 4-4"/><path d="M5 19h14"/></svg>';
const CHEVRON_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
  '<path d="m9 6 6 6-6 6"/></svg>';
const ARCHIVE_ICON =
  `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8"/><path d="M10 12h4"/></svg>`;
const RESTORE_ICON =
  `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8"/><path d="M12 18v-6"/><path d="M9.5 14.5 12 12l2.5 2.5"/></svg>`;
const DELETE_ICON =
  `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2"/><path d="M6 6v14a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1V6"/><path d="M10 11v6M14 11v6"/></svg>`;
const PIN_ICON =
  `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" x2="12" y1="17" y2="22"/><path d="M5 17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1v4.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24Z"/></svg>`;
const PINNED_ICON =
  `<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" x2="12" y1="17" y2="22"/><path d="M5 17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1v4.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24Z"/></svg>`;
// Sidebar action icons (Lucide-style stroke, matching the archive/pin set).
const IC = (path: string) =>
  `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">${path}</svg>`;
const SEARCH_ICON = IC('<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>');
const ATTACH_ICON = IC('<path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/>');
// A document with a sparkle: the engagement view is the written record —
// findings, notes, the report — and the sparkle marks it as the one the agent
// keeps for you. Monochrome like the rest of the toolbar, and the sparkle is
// kept clear of the page edge: at 17px anything touching it reads as a smudge.
const ENGAGEMENT_ICON = IC(
  '<path d="M5 5h8a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z"/>' +
  '<path d="M6 10h6"/><path d="M6 13.5h6"/><path d="M6 17h3.5"/>' +
  '<path d="M19 3.8c.7 1.6.9 1.8 2.5 2.5-1.6.7-1.8.9-2.5 2.5-.7-1.6-.9-1.8-2.5-2.5 1.6-.7 1.8-.9 2.5-2.5z"/>',
);
const NOTES_ICON = IC('<path d="M15 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M15 3v5h5"/><path d="M9 13h6"/><path d="M9 17h4"/>');
const SETTINGS_ICON = IC('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>');

// Persisted archive / permanently-deleted thread ids (survive restart, since
// Recents is reloaded from disk).
function loadSet(key: string): Set<string> {
  try { return new Set(JSON.parse(localStorage.getItem(key) || "[]")); } catch { return new Set(); }
}
function saveSet(key: string, set: Set<string>) {
  try { localStorage.setItem(key, JSON.stringify([...set])); } catch {}
}
// Chat titles the user renamed, or that were generated for them, keyed by
// THREAD id so they survive a restart. Session ids are per-run, and the
// sidebar rebuilds a restored chat's row from the transcript preview, so
// without this a rename lasted only until the app closed.
function loadTitles(): Map<string, string> {
  try { return new Map(Object.entries(JSON.parse(localStorage.getItem("hacksor-titles") || "{}"))); }
  catch { return new Map(); }
}
const chatTitles = loadTitles();
function saveTitles() {
  try { localStorage.setItem("hacksor-titles", JSON.stringify(Object.fromEntries(chatTitles))); } catch {}
}
/// Remember a title for a thread (and forget it when cleared).
function setChatTitle(tid: string | null | undefined, title: string) {
  if (!tid) return;
  if (title.trim()) chatTitles.set(tid, title.trim()); else chatTitles.delete(tid);
  saveTitles();
}
/// The stored title for a thread, if any.
function storedTitle(tid: string | null | undefined): string | undefined {
  return tid ? chatTitles.get(tid) : undefined;
}

// Two chats called "Nmap Scan" are indistinguishable in the sidebar, so a
// repeat gets a counter: "Nmap Scan 2". Compared case-insensitively against
// every open chat and every stored title, skipping the chat being named.
function uniqueTitle(base: string, selfTid?: string | null, selfId?: string): string {
  const taken = new Set<string>();
  for (const [tid, t] of chatTitles) if (tid !== selfTid) taken.add(t.toLowerCase());
  for (const s of state.sessions) {
    if (s.id === selfId || (selfTid && s.threadId === selfTid)) continue;
    if (s.title) taken.add(s.title.toLowerCase());
  }
  const clean = base.trim() || "Chat";
  if (!taken.has(clean.toLowerCase())) return clean;
  for (let n = 2; n < 500; n++) {
    const candidate = `${clean} ${n}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return clean;
}

// Categories: user-made groups in the sidebar, with chats dragged into them.
// Keyed by THREAD id, like titles and pins, so a group survives a restart.
interface Cat {
  name: string;
  emoji: string;
  color: string;
}

const CAT_COLORS = ["#ff4500", "#f59e0b", "#51da4c", "#38bdf8", "#a78bfa", "#f472b6", "#94a3b8"];

function loadCats(): { list: Cat[]; of: Map<string, string> } {
  try {
    const raw = JSON.parse(localStorage.getItem("hacksor-categories") || "{}");
    // Categories were plain names before they carried an emoji and a colour;
    // read those forward rather than dropping someone's groups.
    const list: Cat[] = (Array.isArray(raw.list) ? raw.list : []).map((c: unknown, i: number) =>
      typeof c === "string"
        ? { name: c, emoji: "", color: CAT_COLORS[i % CAT_COLORS.length] }
        : {
            name: String((c as Cat)?.name ?? ""),
            emoji: String((c as Cat)?.emoji ?? ""),
            color: String((c as Cat)?.color || CAT_COLORS[i % CAT_COLORS.length]),
          },
    ).filter((c: Cat) => c.name);
    return { list, of: new Map(Object.entries(raw.of || {})) };
  } catch { return { list: [], of: new Map() }; }
}
const cats = loadCats();
// Which categories are folded shut. A long sidebar is mostly other people's
// engagements; folding is how the current one stays in view.
const catsClosed = loadSet("hacksor-cats-closed");
function saveCats() {
  try {
    localStorage.setItem("hacksor-categories",
      JSON.stringify({ list: cats.list, of: Object.fromEntries(cats.of) }));
  } catch {}
}
function catByName(name: string | null | undefined): Cat | undefined {
  return name ? cats.list.find((c) => c.name === name) : undefined;
}
function addCategory(name: string, emoji = "", color = CAT_COLORS[0]) {
  const n = name.trim().slice(0, 40);
  if (!n || cats.list.some((c) => c.name.toLowerCase() === n.toLowerCase())) return;
  cats.list.push({ name: n, emoji, color });
  saveCats();
  renderSidebar();
}
function removeCategory(name: string) {
  cats.list = cats.list.filter((c) => c.name !== name);
  for (const [tid, c] of [...cats.of]) if (c === name) cats.of.delete(tid);
  saveCats();
  renderSidebar();
}
function assignCategory(tid: string | null | undefined, name: string | null) {
  if (!tid) return;
  if (name) cats.of.set(tid, name); else cats.of.delete(tid);
  saveCats();
  renderSidebar();
}

// A real dialog for making a category. window.prompt() is a no-op in Tauri's
// webview, which is why the button appeared to do nothing at all.
// The category dialog is the first surface on React + shadcn. The vanilla UI
// still owns the shell and calls into it; surfaces move across one at a time
// rather than in a single rewrite.
function openCategoryDialog() {
  void (async () => {
    const [{ mountOverlay }, { createElement }, { CategoryDialog }] = await Promise.all([
      import("./react/mount"),
      import("react"),
      import("./react/CategoryDialog"),
    ]);
    const close = mountOverlay((done) =>
      createElement(CategoryDialog, {
        onCreate: (name: string, emoji: string, color: string) => addCategory(name, emoji, color),
        onClose: done,
      }),
    );
    void close;
  })();
}

const archivedIds = loadSet("hacksor-archived");
const hiddenIds = loadSet("hacksor-hidden");
const pinnedIds = loadSet("hacksor-pinned"); // by threadId
function togglePin(tid: string | null | undefined) {
  if (!tid) return;
  if (pinnedIds.has(tid)) pinnedIds.delete(tid); else pinnedIds.add(tid);
  saveSet("hacksor-pinned", pinnedIds);
  renderSidebar();
}

// Persist the set of open chats (thread id + title + settings) so they survive
// a restart; their transcripts are resumed lazily on first select.
function persistOpenChats() {
  try {
    const list = state.sessions
      .filter((s) => s.started && !s.archived && s.threadId)
      .map((s) => ({
        threadId: s.threadId, title: s.title, workingDir: s.workingDir,
        provider: s.provider, model: s.model, effort: s.effort,
        mode: s.mode, permission: s.permission, auto: s.auto, role: s.role,
        ledgerDir: s.ledgerDir, ledgerHostDir: s.ledgerHostDir, ledgerFindings: s.ledgerFindings, ledgerNotes: s.ledgerNotes,
        ctxUsed: s.ctxUsed, ctxWindow: s.ctxWindow, ctxChars: s.ctxChars,
        goal: s.goal,
      }));
    localStorage.setItem("hacksor-open-chats", JSON.stringify(list));
  } catch {}
}
function loadOpenChats(): any[] {
  try { return JSON.parse(localStorage.getItem("hacksor-open-chats") || "[]"); } catch { return []; }
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K, cls?: string, html?: string,
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html !== undefined) e.innerHTML = html;
  return e;
}
function escapeHtml(s: string): string {
  return (s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!),
  );
}
function keyBadge(saved: boolean): string {
  return saved
    ? '<span class="saved-badge">✓ Saved</span>'
    : '<span class="unset-badge">Not set</span>';
}
function shortPath(p: string): string {
  if (!p) return "";
  const parts = p.split("/");
  return parts.length > 2 ? "…/" + parts.slice(-2).join("/") : p;
}
function uid(): string {
  return Math.random().toString(36).slice(2, 10);
}

// Persist composer preferences (provider/model/effort/mode/permission/auto).
function savePrefs() {
  try {
    localStorage.setItem("hacksor-prefs", JSON.stringify({
      provider: state.provider, model: state.model, auto: state.auto,
      effort: state.effort, mode: state.mode, permission: state.permission,
    }));
  } catch {}
}
function loadPrefs(): any {
  try { const raw = localStorage.getItem("hacksor-prefs"); if (raw) return JSON.parse(raw); } catch {}
  return null;
}
// Per-chat draft persistence, keyed by the chat's (stable) thread id so an
// unsent draft survives closing the app and reopening that chat from Recents.
function persistDraft(session: Session) {
  if (!session.threadId) return;
  try {
    const raw = localStorage.getItem("hacksor-drafts");
    const map = raw ? JSON.parse(raw) : {};
    if (session.draft) map[session.threadId] = session.draft;
    else delete map[session.threadId];
    localStorage.setItem("hacksor-drafts", JSON.stringify(map));
  } catch {}
}
function loadDraftFor(threadId: string): string {
  try {
    const raw = localStorage.getItem("hacksor-drafts");
    const map = raw ? JSON.parse(raw) : {};
    return map[threadId] || "";
  } catch { return ""; }
}

function providerDisplay(id: string): string {
  return state.providers.find((p) => p.id === id)?.display ?? id;
}

// The Codex-level backend a composer provider maps to. All three (OpenRouter,
// Vercel, OpenCodex) now route through the local OpenCodex proxy — the upstream
// is chosen by the model-id prefix — so switching between them is just a model
// change on the same thread, never a new thread.
function codexBackend(_providerId: string): string {
  return "opencodex";
}

// Copy the current UI selection into the active chat (per-chat settings).
function syncActiveSession() {
  const s = state.sessions.find((x) => x.id === state.activeSessionId);
  if (!s) return;
  s.provider = state.provider;
  s.model = state.model;
  s.effort = state.effort;
  s.mode = state.mode;
  s.permission = state.permission;
  s.auto = state.auto;
}

function applyTheme(theme: string) {
  const dark = theme !== "light";
  document.documentElement.classList.toggle("dark", dark);
  try { localStorage.setItem("hacksor-theme", dark ? "dark" : "light"); } catch {}
}
applyTheme((() => {
  try { return localStorage.getItem("hacksor-theme") || "dark"; } catch { return "dark"; }
})());

// ---------------------------------------------------------------- layout

app.innerHTML = `
  <aside class="sidebar" id="sidebar">
    <div class="top">
      <div class="brand">Hacksor</div>
      <button class="new-chat" id="newchat">
        <svg class="nc-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>
        New chat
      </button>
    </div>
    <div class="sidebar-scroll">
      <div class="section-label section-label-row">
        <span>Recents</span>
        <button class="cat-add" id="catadd" title="New category">+ Category</button>
        <button class="cat-add" id="sessimport" title="Import a session exported from another machine">Import</button>
      </div>
      <div class="chat-list" id="sesslist"></div>
      <div class="chat-list" id="recentslist"></div>
      <div class="section-label archive-head" id="archlabel" hidden>Archive</div>
      <div class="chat-list arch" id="archlist"></div>
    </div>
    <div class="bottom">
      <button class="side-btn" id="searchbtn"><span class="sb-ic">${SEARCH_ICON}</span> Search chats</button>
      <button class="side-btn" id="notesbtn"><span class="sb-ic">${NOTES_ICON}</span> Notes</button>
      <button class="side-btn" id="settingsbtn"><span class="sb-ic">${SETTINGS_ICON}</span> Settings</button>
    </div>
  </aside>
  <div class="main">
    <div class="topbar" data-tauri-drag-region>
      <button class="icon-btn" id="sidetoggle" title="Toggle sidebar (Ctrl+S)">☰</button>
      <div class="grow" data-tauri-drag-region></div>
      <div class="wincontrols">
        <button class="icon-btn win-btn" id="win-min" title="Minimize">─</button>
        <button class="icon-btn win-btn" id="win-max" title="Maximize">□</button>
        <button class="icon-btn win-btn win-close" id="win-close" title="Close">✕</button>
      </div>
    </div>
    <div class="scroll" id="scroll">
      <div class="col"><div id="turnshost"></div></div>
    </div>
    <div class="composer-wrap">
      <button class="jump-latest" id="jumplatest" hidden title="Jump to latest">↓ Latest</button>
      <div class="goalbar" id="goalbar" hidden></div>
      <div class="bgjobs" id="bgjobs" hidden></div>
      <div class="queue" id="queue" hidden></div>
      <div class="composer" id="composer">
        <div class="attachments" id="attachments" hidden></div>
        <textarea id="input" rows="1" placeholder="Ask Hacksor to …"></textarea>
        <div class="toolbar">
          <div class="pill-toggle" id="mode">
            <button data-v="agent" class="active">Agent</button>
            <button data-v="ask">Ask</button>
          </div>
          <button class="tchip" id="modelchip" title="Model & provider">model</button>
          <button class="tchip ctx" id="ctxchip" hidden title="Context used">0%</button>
          <div id="moremount" class="more-wrap"></div>
          <div class="grow"></div>
          <button class="icon-btn eng" id="engagementbtn" hidden title="Findings, report and artifacts for this engagement">${ENGAGEMENT_ICON}</button>
          <button class="icon-btn attach" id="attach" title="Attach files">${ATTACH_ICON}</button>
          <button class="send" id="send" title="Send">↑</button>
        </div>
        <div class="drop-overlay" id="dropoverlay" hidden>${ATTACH_ICON} Drop files to attach</div>
      </div>
      <div class="hint" id="hint"></div>
    </div>
  </div>
  <div class="tooldrawer" id="tooldrawer" hidden>
    <div class="td-head">
      <span class="td-panel">Hacksor's computer</span>
      <div class="grow"></div>
      <button class="icon-btn" id="td-wrap" title="Toggle line wrapping">${WRAP_ICON}</button>
      <button class="icon-btn" id="td-save" title="Save output to a file">${SAVE_ICON}</button>
      <button class="icon-btn" id="td-copy" title="Copy">⧉</button>
      <button class="icon-btn" id="td-close" title="Close">✕</button>
    </div>
    <div class="td-tool" id="td-tool">
      <button class="td-icon" id="td-icon" type="button" title="Show the full command" aria-expanded="false">❯</button>
      <span class="td-title" id="td-title"></span>
    </div>
    <pre class="td-body" id="td-body"></pre>
    <div class="td-foot" id="td-foot" hidden>
      <button class="icon-btn" id="td-prev" title="Previous tool run">${PREV_ICON}</button>
      <button class="icon-btn" id="td-next" title="Next tool run">${NEXT_ICON}</button>
      <span class="td-pos" id="td-pos"></span>
      <div class="grow"></div>
      <button class="td-live" id="td-live" hidden>Jump to live</button>
    </div>
  </div>
`;

const sidebar = document.getElementById("sidebar") as HTMLElement;
const turnsHost = document.getElementById("turnshost") as HTMLDivElement;
const scrollEl = document.getElementById("scroll") as HTMLDivElement;
const jumpBtn = document.getElementById("jumplatest") as HTMLButtonElement;
let stickToBottom = true;
// WHERE our own scrollToBottom() last landed. Position beats a one-shot boolean:
// a bare flag is consumed by whichever scroll event arrives first, so a user
// scrolling up during streaming had their event swallowed as "ours" — follow
// mode stayed on and the next auto-scroll yanked them back down, which felt
// like being unable to scroll up at all.
let programmaticTop = -1;
let lastScrollTop = 0;
jumpBtn.addEventListener("click", () => { stickToBottom = true; scrollToBottom(true); });
// How close to the bottom still counts as "at the bottom".
//
// While an answer is streaming the content grows under the reader, so by the
// time their scroll event is handled the bottom has moved further away: they
// reach the end, more text lands, the gap exceeds the threshold, and following
// never re-arms — the answer runs on below them and the only way back is the
// Latest button. A larger margin during a live turn absorbs that growth.
const BOTTOM_IDLE = 40;
const BOTTOM_LIVE = 160;
const bottomSlack = () => (activeSession()?.running ? BOTTOM_LIVE : BOTTOM_IDLE);
const atBottom = () => scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight < bottomSlack();
const setFollow = (on: boolean) => {
  stickToBottom = on;
  jumpBtn.hidden = on;
  if (!on) refreshJumpLabel();
};

// "Latest" and "Live" are different promises: one scrolls to the end of a
// finished conversation, the other re-attaches to an answer still being
// written. Say which it is, so it is obvious that clicking resumes following.
function refreshJumpLabel() {
  const live = !!activeSession()?.running;
  jumpBtn.textContent = live ? "↓ Live" : "↓ Latest";
  jumpBtn.classList.toggle("live", live);
  jumpBtn.title = live ? "Follow the answer as it arrives" : "Jump to the end";
}
// Gestures are a BACKSTOP for scroll events that get swallowed mid-stream —
// they must never fire while the view is already pinned to the bottom. At the
// bottom a wheel moves nothing, so NO scroll event follows, and the scroll
// handler is the only place that re-arms following: releasing there left the
// answer permanently unfollowed with no way back. So at the bottom, a downward
// nudge re-arms and an upward one is left to the scroll handler (which sees the
// view actually move); away from the bottom, scrolling up releases.
// When the scroll handler runs, it needs to know whether the user caused this
// scroll or the content merely resized under them. Track real input: a scroll
// within this long of a gesture is the user's.
const GESTURE_MS = 500;
let lastGestureMs = 0;
const markGesture = () => { lastGestureMs = Date.now(); };
scrollEl.addEventListener("wheel", (e) => {
  markGesture();
  if (atBottom()) { if (e.deltaY > 0) setFollow(true); return; }
  if (e.deltaY < 0) setFollow(false);
}, { passive: true });
// Dragging the scrollbar or keyboard-scrolling counts too, so arriving at the
// bottom that way also resumes following.
scrollEl.addEventListener("pointerdown", markGesture, { passive: true });
scrollEl.addEventListener("keydown", markGesture);
// Mid-drag the answer is followed exactly while the view sits at the bottom.
// Release-only mid-drag; re-arming is left to touchend, so a drag that merely
// passes through the bottom does not re-pin the view.
scrollEl.addEventListener("touchmove", () => { markGesture(); if (!atBottom()) setFollow(false); }, { passive: true });
scrollEl.addEventListener("touchend", () => { markGesture(); if (atBottom()) setFollow(true); }, { passive: true });
scrollEl.addEventListener("scroll", () => {
  // Ignore the scroll event caused by our own scrollToBottom() — otherwise the
  // auto-scroll during streaming would keep re-asserting "at bottom" and fight
  // the user trying to scroll up. Matched by POSITION, so a user scroll that
  // happens to interleave with ours is still recognised as theirs.
  if (programmaticTop >= 0 && Math.abs(scrollEl.scrollTop - programmaticTop) <= 1) {
    programmaticTop = -1;
    lastScrollTop = scrollEl.scrollTop;
    return;
  }
  programmaticTop = -1;
  const goingUp = scrollEl.scrollTop < lastScrollTop - 1;
  const goingDown = scrollEl.scrollTop > lastScrollTop + 1;
  lastScrollTop = scrollEl.scrollTop;
  const userDriven = Date.now() - lastGestureMs < GESTURE_MS;
  // Any upward move means the user wants to read: stop following immediately.
  if (goingUp) setFollow(false);
  // Reaching the bottom resumes following, so a live answer keeps itself in
  // view with no further scrolling. Content growing or shrinking under the
  // reader also fires scroll events without moving them, and those must never
  // re-arm: a shrink that left the viewport inside the at-bottom threshold
  // switched follow back on and the next scrollToBottom yanked the reader
  // down, which read as scrolling up "snapping back". Both tests here need the
  // position to have actually moved, or a real gesture behind it.
  else if (atBottom() && (goingDown || userDriven)) setFollow(true);
  else jumpBtn.hidden = stickToBottom;
});
const sessList = document.getElementById("sesslist") as HTMLDivElement;
const modelChip = document.getElementById("modelchip") as HTMLButtonElement;
const ctxChip = document.getElementById("ctxchip") as HTMLButtonElement;
const input = document.getElementById("input") as HTMLTextAreaElement;

const PERMS: { v: "full_access" | "ask_approval" | "auto_review" | "read_only"; label: string }[] = [
  { v: "full_access", label: "Full access" },
  { v: "auto_review", label: "Auto-review" },
  { v: "ask_approval", label: "Ask approval" },
  { v: "read_only", label: "Read only" },
];

// Normalized reasoning-effort ladder. "auto" means "don't override" — the
// effort is derived from the model, which keeps it valid across models that
// support different subsets. Explicit levels map to the harness effort values.
const EFFORTS: { v: string; label: string }[] = [
  { v: "minimal", label: "Minimal" },
  { v: "low", label: "Low" },
  { v: "medium", label: "Medium" },
  { v: "high", label: "High" },
  { v: "xhigh", label: "Max" },
];
const sendBtn = document.getElementById("send") as HTMLButtonElement;
const hint = document.getElementById("hint") as HTMLDivElement;

// Runtime provisioning state: while the Docker runtime is pulling/building/
// starting, the composer is blocked and the full build log is accumulated so the
// user can open it from the banner.
let runtimeBusy = false;
let runtimeLog = "";
let buildDrawerOpen = false;
let rtBanner: HTMLElement | null = null;

// Create the runtime banner element once (message row + build-log button +
// progress bar); return it. Both the provisioning-event listener and the
// error handler use it, so a Docker-missing error (which is returned before any
// runtime event fires) still gets a visible banner.
function ensureRuntimeBanner(): HTMLElement {
  if (!rtBanner) {
    rtBanner = el("div", "runtime-banner");
    rtBanner.innerHTML = `<div class="rt-row"><span class="rt-msg"></span><button class="rt-view" type="button">View build output</button><span class="rt-pct"></span></div><div class="rt-bar"><div class="rt-fill"></div></div>`;
    rtBanner.querySelector(".rt-view")!.addEventListener("click", showBuildLog);
    app.appendChild(rtBanner);
  }
  return rtBanner;
}

// Block/unblock the composer and tell the user to wait during a runtime build.
function applyRuntimeLock() {
  const composer = document.getElementById("composer");
  if (!composer) return;
  input.disabled = runtimeBusy;
  sendBtn.disabled = runtimeBusy;
  composer.classList.toggle("locked", runtimeBusy);
  if (runtimeBusy) {
    if (input.dataset.ph === undefined) input.dataset.ph = input.placeholder;
    input.placeholder = "Preparing the runtime environment — please wait until the build finishes…";
  } else if (input.dataset.ph !== undefined) {
    input.placeholder = input.dataset.ph;
    delete input.dataset.ph;
  }
}

// Open the right-side drawer showing the live Docker build output.
function showBuildLog() {
  openToolDrawer("🐳", "Runtime build output", runtimeLog || "Waiting for build output…");
  buildDrawerOpen = true;
  const body = document.getElementById("td-body") as HTMLElement;
  body.scrollTop = body.scrollHeight;
}

function toggleSidebar() {
  sidebar.classList.toggle("collapsed");
}

// A host command the agent asked for, waiting on the user.
//
// The agent runs in a container; this is the one path that reaches the real
// machine, so the prompt shows the EXACT command and never summarises it. "Allow
// for this session" is deliberately session-only — a blanket allow should not
// outlive the window that granted it.
type HostPrompt = { id: string; command: string; cwd?: string | null };

function hostCmdPrompt(req: HostPrompt) {
  const pop = el("div", "host-confirm");
  pop.innerHTML =
    `<div class="hc-head">Run on your machine?</div>` +
    `<div class="hc-cmd"></div>` +
    (req.cwd ? `<div class="hc-cwd"></div>` : "") +
    `<div class="hc-actions">` +
      `<button class="ghost" id="hc-no">Deny</button>` +
      `<button class="ghost" id="hc-session">Allow this session</button>` +
      `<button class="primary danger" id="hc-yes">Run once</button>` +
    `</div>`;
  // textContent, not innerHTML: the command is attacker-influenced text (it can
  // come from a page or a forum post the agent read), and it must be shown as
  // characters rather than parsed as markup.
  (pop.querySelector(".hc-cmd") as HTMLElement).textContent = req.command;
  if (req.cwd) (pop.querySelector(".hc-cwd") as HTMLElement).textContent = `in ${req.cwd}`;
  (document.querySelector(".composer-wrap") ?? app).appendChild(pop);

  const decide = (approve: boolean, remember: boolean) => {
    pop.remove();
    void invoke("host_cmd_decide", { id: req.id, approve, remember }).catch((e) =>
      console.error("host_cmd_decide failed", e),
    );
  };
  (pop.querySelector("#hc-yes") as HTMLButtonElement).onclick = () => decide(true, false);
  (pop.querySelector("#hc-session") as HTMLButtonElement).onclick = () => decide(true, true);
  (pop.querySelector("#hc-no") as HTMLButtonElement).onclick = () => decide(false, false);
  (pop.querySelector("#hc-no") as HTMLButtonElement).focus();

  // The host side stops waiting after two minutes; drop the prompt with it so a
  // stale dialog can never approve a request that has already been refused.
  const expiry = setTimeout(() => pop.remove(), 120_000);
  pop.addEventListener("remove", () => clearTimeout(expiry));
}

void listen<HostPrompt>("host-cmd-request", (e) => hostCmdPrompt(e.payload));
void listen<string>("host-cmd-expired", (e) => {
  document.querySelectorAll(".host-confirm").forEach((n) => {
    if ((n as HTMLElement).dataset.id === e.payload) n.remove();
  });
});

// A link in an answer belongs in the user's own browser, not in this window.
//
// Answers are rendered markdown, so a citation is an ordinary <a href> and a
// click navigated the app's webview: the chat was replaced by the page, with no
// back button and no way to return to the thread. Intercept in the CAPTURE
// phase, before anything else sees the click, and hand the link to the OS.
//
// Only http/https/mailto travel outwards. Anchors the app uses for its own
// behaviour keep working untouched, because they are href="#" or in-page ids
// rather than absolute URLs.
function externalHref(target: EventTarget | null): string | null {
  const el = target as HTMLElement | null;
  const a = el?.closest?.("a") as HTMLAnchorElement | null;
  if (!a) return null;
  const raw = (a.getAttribute("href") ?? "").trim();
  return /^(https?:|mailto:)/i.test(raw) ? raw : null;
}

function openLinkOutside(e: MouseEvent) {
  const href = externalHref(e.target);
  if (!href) return;
  e.preventDefault();
  e.stopPropagation();
  invoke("open_external", { url: href }).catch((err) => {
    console.error("open_external failed", err);
  });
}

document.addEventListener("click", openLinkOutside, true);
// Middle-click is "open in a new tab" everywhere else; there are no tabs here,
// so treat it as the same request.
document.addEventListener(
  "auxclick",
  (e) => {
    if ((e as MouseEvent).button === 1) openLinkOutside(e as MouseEvent);
  },
  true,
);

document.getElementById("sidetoggle")!.addEventListener("click", toggleSidebar);
document.getElementById("win-min")!.addEventListener("click", () => getCurrentWindow().minimize().catch(() => {}));
document.getElementById("win-max")!.addEventListener("click", () => getCurrentWindow().toggleMaximize().catch(() => {}));
document.getElementById("win-close")!.addEventListener("click", () => getCurrentWindow().close().catch(() => {}));
for (const dir of ["n", "s", "e", "w", "ne", "nw", "se", "sw"] as const) {
  const grip = el("div", `resize-grip grip-${dir}`);
  grip.addEventListener("mousedown", (e) => {
    e.preventDefault();
    getCurrentWindow().startResizeDragging(RESIZE_DIRS[dir] as any).catch(() => {});
  });
  app.appendChild(grip);
}

// Ctrl+S toggles the sidebar; Ctrl/⌘+K opens chat search.
window.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
    e.preventDefault();
    toggleSidebar();
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    openSearch();
  }
  // Find inside the open conversation. The transcript is the engagement
  // record and it gets long; browser find cannot help because a restored chat
  // renders only its tail.
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
    e.preventDefault();
    openFindBar();
  }
});

document.getElementById("newchat")!.addEventListener("click", () => newSession());
document.getElementById("catadd")!.addEventListener("click", () => openCategoryDialog());
document.getElementById("sessimport")!.addEventListener("click", () => openImportDialog());
document.getElementById("settingsbtn")!.addEventListener("click", () => openSettings());
document.getElementById("notesbtn")!.addEventListener("click", () => openNotes());
document.getElementById("engagementbtn")!.addEventListener("click", () => openEngagement());
document.getElementById("searchbtn")!.addEventListener("click", () => openSearch());
document.getElementById("td-close")!.addEventListener("click", closeToolDrawer);
// The command is one ellipsised line so the header stays compact, but a tool
// call is often a long JSON argument and the interesting part is past the cut.
// The arrow unfolds it in place rather than making the reader guess or copy it
// out to read it.
document.getElementById("td-icon")!.addEventListener("click", () => {
  const row = document.getElementById("td-tool") as HTMLElement;
  const icon = document.getElementById("td-icon") as HTMLElement;
  const open = row.classList.toggle("expanded");
  icon.setAttribute("aria-expanded", open ? "true" : "false");
  icon.title = open ? "Collapse the command" : "Show the full command";
});
// Columnar tool output (nmap, httpx, ffuf) is unreadable wrapped.
document.getElementById("td-wrap")!.addEventListener("click", () => {
  const body = document.getElementById("td-body") as HTMLElement;
  const off = body.classList.toggle("nowrap");
  (document.getElementById("td-wrap") as HTMLElement).classList.toggle("on", off);
});
// A long scan belongs in the engagement directory, not the clipboard.
document.getElementById("td-save")!.addEventListener("click", () => {
  const body = document.getElementById("td-body") as HTMLElement;
  const name = ((document.getElementById("td-title") as HTMLElement).textContent || "output")
    .replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 60) || "output";
  const blob = new Blob([body.textContent ?? ""], { type: "text/plain" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `${name}.txt`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});
const stepDrawer = (delta: number) => {
  const cards = drawerCards();
  const i = drawerCard ? cards.indexOf(drawerCard) : -1;
  const next = cards[i + delta];
  if (next) { showDrawerCard(next); next.scrollIntoView({ block: "nearest" }); }
};
document.getElementById("td-prev")!.addEventListener("click", () => stepDrawer(-1));
document.getElementById("td-next")!.addEventListener("click", () => stepDrawer(1));
document.getElementById("td-live")!.addEventListener("click", () => {
  const cards = drawerCards();
  const last = cards[cards.length - 1];
  if (last) { showDrawerCard(last); last.scrollIntoView({ block: "nearest" }); }
});
document.getElementById("td-copy")!.addEventListener("click", () => {
  navigator.clipboard?.writeText((document.getElementById("td-body") as HTMLElement).textContent || "").catch(() => {});
});
document.getElementById("attach")!.addEventListener("click", async () => {
  const paths = await invoke<string[]>("pick_files").catch(() => [] as string[]);
  addAttachments(paths);
});

// ---- file attachments (attach button + drag & drop) ----
const attachmentsEl = document.getElementById("attachments") as HTMLDivElement;
const dropOverlay = document.getElementById("dropoverlay") as HTMLDivElement;

function addAttachments(paths: string[]) {
  for (const p of paths) {
    if (!p || state.attachments.some((a) => a.path === p)) continue;
    const name = p.split("/").pop() || p;
    state.attachments.push({ path: p, name, isImage: IMAGE_RE.test(p) });
  }
  renderAttachments();
}
function removeAttachment(path: string) {
  state.attachments = state.attachments.filter((a) => a.path !== path);
  renderAttachments();
}
function renderAttachments() {
  attachmentsEl.innerHTML = "";
  attachmentsEl.hidden = state.attachments.length === 0;
  for (const a of state.attachments) {
    const chip = el("div", "att-chip");
    chip.innerHTML = `<span>${a.isImage ? "🖼" : "📄"}</span><span class="att-name">${escapeHtml(a.name)}</span>`;
    const x = el("button", "att-x", "✕");
    x.onclick = () => removeAttachment(a.path);
    chip.appendChild(x);
    attachmentsEl.appendChild(chip);
  }
}

// ---- clipboard paste (⌘V / ctrl+V) ----
//
// Finder's ⌘C and a screenshot both put something on the clipboard that has no
// path: the webview hands it over as a File it holds in memory. Everything
// downstream — the chips, the harness, codex — deals in paths, so the bytes are
// written to a file first and then attached exactly like a picked one.
//
// Plain text is left entirely alone: the handler only acts when the clipboard
// actually carries files, so normal pasting keeps working, including pasting
// text that happens to sit alongside a file on the clipboard.
// The bytes cross the IPC boundary as a JSON array of numbers, so a very large
// paste would freeze the window while it serialises. Anything this big belongs
// in the engagement directory and is attached by path, not pasted.
const PASTE_MAX_BYTES = 25 * 1024 * 1024;

async function attachClipboardFiles(items: File[]): Promise<number> {
  const saved: string[] = [];
  for (const f of items) {
    try {
      if (f.size > PASTE_MAX_BYTES) {
        addError(activeSession(), `${f.name || "That file"} is too large to paste (${Math.round(f.size / 1048576)} MB). Attach it with the paperclip instead.`);
        continue;
      }
      const bytes = Array.from(new Uint8Array(await f.arrayBuffer()));
      if (!bytes.length) continue;
      // A screenshot arrives as "image.png" or with no name at all; give it one
      // that says where it came from so the chip is readable.
      const name = f.name && f.name !== "image.png"
        ? f.name
        : `pasted-${f.type.split("/")[1] || "bin"}.${(f.type.split("/")[1] || "bin").replace("jpeg", "jpg")}`;
      const path = await invoke<string>("save_pasted_file", { name, bytes });
      if (path) saved.push(path);
    } catch (err) {
      addError(activeSession(), `Could not attach ${f.name || "the pasted item"}: ${String(err)}`);
    }
  }
  if (saved.length) addAttachments(saved);
  return saved.length;
}

function onPasteFiles(e: ClipboardEvent) {
  const dt = e.clipboardData;
  if (!dt) return;
  const files = Array.from(dt.files ?? []);
  if (!files.length) return; // text paste: let the field handle it
  e.preventDefault();
  void attachClipboardFiles(files);
}

input.addEventListener("paste", onPasteFiles);

// Same thing when nothing in particular has focus — the window is in front and
// ⌘V should attach, not be swallowed. Other editable fields (search, rename)
// keep their own paste: a file pasted into those means nothing.
document.addEventListener("paste", (e) => {
  const t = e.target as HTMLElement | null;
  if (t === input) return; // already handled above
  if (t && (t.isContentEditable || /^(input|textarea|select)$/i.test(t.tagName))) return;
  onPasteFiles(e as ClipboardEvent);
});

getCurrentWindow().onDragDropEvent((e) => {
  const t = e.payload.type;
  if (t === "enter" || t === "over") dropOverlay.hidden = false;
  else if (t === "leave") dropOverlay.hidden = true;
  else if (t === "drop") {
    dropOverlay.hidden = true;
    addAttachments((e.payload as any).paths ?? []);
  }
}).catch(() => {});

document.getElementById("mode")!.addEventListener("click", (e) => {
  const t = (e.target as HTMLElement).closest("button");
  if (!t) return;
  state.mode = t.dataset.v as any;
  document.querySelectorAll("#mode button").forEach((b) => b.classList.remove("active"));
  t.classList.add("active");
  updateHint();
  syncActiveSession();
  savePrefs();
});
modelChip.addEventListener("click", openModelMenu);
ctxChip.addEventListener("click", openContextMenu);

// `anthropic/claude-opus-4-5` -> `claude-opus-4-5`. The provider is already
// named under the composer and in the chip's tooltip, so the prefix only ate
// the room the model name needed.
function modelLabel(id: string): string {
  return id.slice(id.lastIndexOf("/") + 1) || id;
}

// Moving between models changes the window the meter is measuring against —
// 200k to 1M is a different answer for the same conversation. The exact figure
// codex reported was for the OLD window, so drop it and fall back to the new
// model's own context length until a fresh turn reports usage again.
function onModelChanged() {
  const session = activeSession();
  if (session) {
    session.ctxWindow = undefined;
    session.ctxUsed = undefined;
    persistOpenChats();
  }
  renderContextMeter(session);
}

// The composer's ⋯ menu is a React/shadcn dropdown; this keeps it in step with
// the vanilla state that still owns effort and permission.
let composerMenuRoot: import("react-dom/client").Root | null = null;
/// What the composer menu shows for this chat's goal.
function goalSummary() {
  const g = activeSession()?.goal;
  if (!g) return undefined;
  const round = g.running
    ? `${g.turns + 1}/${g.max}`
    : ({ achieved: "achieved", impossible: "not possible", input: "needs you", stopped: "stopped", cap: "at cap" }[g.done || "stopped"]);
  return { text: g.text, running: g.running, round };
}

function renderComposerMenu() {
  const host = document.getElementById("moremount");
  if (!host) return;
  void (async () => {
    const [{ createRoot }, { createElement }, { ComposerMenu }] = await Promise.all([
      import("react-dom/client"),
      import("react"),
      import("./react/ComposerMenu"),
    ]);
    composerMenuRoot ??= createRoot(host);
    composerMenuRoot.render(
      createElement(ComposerMenu, {
        efforts: EFFORTS,
        effort: state.effort,
        effortDisabled: state.auto,
        permDisabled: state.mode === "ask",
        onEffort: (v) => { state.effort = v; updateChips(); },
        perms: PERMS,
        permission: state.permission,
        onPermission: (v) => { state.permission = v as typeof state.permission; updateChips(); },
        goal: goalSummary(),
        onGoalNew: promptForGoal,
        onGoalStop: () => { const s = activeSession(); if (s?.goal?.running) { endGoal(s, "stopped"); updateChips(); } },
        onGoalResume: () => { const s = activeSession(); if (s) resumeGoal(s); },
      }),
    );
  })();
}

function updateChips() {
  modelChip.textContent = state.auto ? "✦ Auto" : (modelLabel(state.model) || "model");
  const prov = state.providers.find((p) => p.id === state.provider)?.display ?? "";
  modelChip.title = `${prov}${state.auto ? "" : " · " + state.model}`;
  // The meter measures against the CURRENT model's window, so repaint it
  // whenever the chips change — switching model, Auto, or session.
  renderContextMeter(activeSession());
  // Only offer the engagement view when there is an engagement: on an ordinary
  // chat the button would open nothing and just add noise to the toolbar.
  const engBtn = document.getElementById("engagementbtn");
  if (engBtn) engBtn.hidden = !(activeSession()?.ledgerHostDir || activeSession()?.ledgerDir);
  renderGoalBar(activeSession());
  renderBgJobs(activeSession());
  renderComposerMenu();
  // Effort is auto-managed while Auto is on, so hide the (non-interactive) chip.
  renderContextMeter(activeSession());
  syncScrollLock();
  syncActiveSession();
  savePrefs();
}


// ---- lightweight floating menu (no native selects) ----
let openPanel: HTMLElement | null = null;
function closeMenu() {
  if (openPanel) { openPanel.remove(); openPanel = null; }
  document.removeEventListener("mousedown", onDocDown, true);
  document.removeEventListener("keydown", onMenuEsc, true);
}
function onDocDown(e: MouseEvent) {
  if (openPanel && !openPanel.contains(e.target as Node)) closeMenu();
}
function onMenuEsc(e: KeyboardEvent) {
  if (e.key === "Escape") { e.preventDefault(); closeMenu(); }
}
function popup(anchor: HTMLElement, panel: HTMLElement) {
  closeMenu();
  panel.classList.add("menu");
  document.body.appendChild(panel);
  const r = anchor.getBoundingClientRect();
  const pw = panel.offsetWidth;
  let left = r.left;
  if (left + pw > window.innerWidth - 12) left = window.innerWidth - pw - 12;
  panel.style.left = Math.max(12, left) + "px";
  panel.style.bottom = window.innerHeight - r.top + 8 + "px";
  openPanel = panel;
  setTimeout(() => {
    document.addEventListener("mousedown", onDocDown, true);
    document.addEventListener("keydown", onMenuEsc, true);
  }, 0);
}


const PROVIDER_SUB: Record<string, string> = {
  openrouter: "400+ models · one key",
  vercel: "Vercel's model gateway",
  cheaper_inference: "Low-cost OpenAI-compatible gateway",
  abliteration: "Abliterated models · no refusals",
  near_ai: "Private inference in a TEE",
  opencodex: "Route to any provider via OpenCodex",
};
function openModelMenu() {
  const panel = el("div", "menu-model");
  // Provider chooser — a vertical list (long names never fit a pill row).
  panel.appendChild(el("div", "menu-heading", "Provider"));
  const seg = el("div", "prov-seg");
  const provBtns: { id: string; btn: HTMLElement; display: string }[] = [];
  for (const p of state.providers) {
    const b = el("button", "prov-opt");
    b.onclick = async () => {
      if (p.id === state.provider) return;
      state.provider = p.id;
      syncProviderMarks();
      // Switching upstream invalidates the rows on screen. Show a placeholder so
      // no model from the PREVIOUS provider can be clicked while the new catalog
      // loads — its id would route ocx back to the old upstream.
      list.innerHTML = "";
      list.appendChild(el("div", "menu-empty", `Loading ${p.display} models…`));
      await invoke("save_settings", { args: { provider: state.provider } });
      await loadModels();
      // Re-render in place rather than rebuilding the panel: a rebuild would
      // discard whatever the user has typed into the search box meanwhile.
      renderList(search.value);
    };
    seg.appendChild(b);
    provBtns.push({ id: p.id, btn: b, display: p.display });
  }
  const syncProviderMarks = () => {
    for (const { id, btn, display } of provBtns) {
      const active = id === state.provider;
      btn.classList.toggle("active", active);
      // The blurb is truncated to keep every provider on one row; hover shows it whole.
      const sub = PROVIDER_SUB[id] ?? "";
      btn.title = sub ? `${display} · ${sub}` : display;
      btn.innerHTML =
        `<span class="po-radio">${active ? "●" : "○"}</span>` +
        `<span class="po-text"><span class="po-name">${escapeHtml(display)}</span>` +
        `<span class="po-sub">${escapeHtml(PROVIDER_SUB[id] ?? "")}</span></span>`;
    }
  };
  syncProviderMarks();
  panel.appendChild(seg);

  // auto row
  const autoRow = el("button", "menu-item auto-row" + (state.auto ? " sel" : ""),
    `✦ Auto <span class="hintmini">pick the best model per task</span>`);
  autoRow.onclick = () => { state.auto = true; onModelChanged(); updateChips(); updateHint(); closeMenu(); };
  panel.appendChild(autoRow);

  // search + list
  const search = el("input", "menu-search") as HTMLInputElement;
  search.placeholder = "Search models…";
  panel.appendChild(search);
  const list = el("div", "menu-scroll");
  panel.appendChild(list);

  const renderList = (q: string) => {
    list.innerHTML = "";
    const ql = q.toLowerCase();
    const rows = state.models.filter((m) => !ql || m.id.toLowerCase().includes(ql) || m.display_name.toLowerCase().includes(ql)).slice(0, 200);
    if (!rows.length) { list.appendChild(el("div", "menu-empty", state.models.length ? "No match" : "No models — add a key in Settings")); return; }
    for (const m of rows) {
      const row = el("button", "menu-item" + (!state.auto && m.id === state.model ? " sel" : ""));
      row.innerHTML = `<span class="mi-name">${escapeHtml(m.display_name)}</span><span class="mi-id">${escapeHtml(m.id)}</span>`;
      row.onclick = () => {
        state.auto = false;
        state.model = m.id;
        onModelChanged();
        updateChips();
        updateHint();
        closeMenu();
      };
      list.appendChild(row);
    }
  };
  renderList("");
  search.addEventListener("input", () => renderList(search.value));
  popup(modelChip, panel);
  setTimeout(() => search.focus(), 0);
}
// Shell-style prompt recall: histIdx points into the active session's
// sentHistory (-1 = not navigating); histStash holds whatever was in the box
// before recall started, restored when you arrow back down past the newest.
let histIdx = -1;
let histStash = "";
function autosizeInput() {
  input.style.height = "auto";
  input.style.height = Math.min(input.scrollHeight, 220) + "px";
}
// Set the composer text during history recall WITHOUT resetting the cursor
// (dispatching a real "input" event would clear histIdx).
function setComposer(text: string) {
  input.value = text;
  autosizeInput();
  const s = activeSession();
  if (s) { s.draft = text; persistDraft(s); }
  input.setSelectionRange(text.length, text.length);
}
input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); onSend(); return; }
  const s = activeSession();
  if (e.key === "ArrowUp") {
    // Empty composer, not yet recalling: a queued (not-yet-sent) steer message
    // takes priority, then fall through to prompt history.
    if (histIdx === -1 && input.value === "" && s && s.queue.length) {
      e.preventDefault();
      setComposer(s.queue.pop()!);
      renderQueue(s);
      return;
    }
    // Walk back through prompt history. Engage when the box is empty, or keep
    // walking if we're already recalling (so repeated ArrowUp shows older ones).
    if (s && s.sentHistory.length && (input.value === "" || histIdx >= 0)) {
      e.preventDefault();
      if (histIdx === -1) { histStash = input.value; histIdx = s.sentHistory.length; }
      if (histIdx > 0) { histIdx--; setComposer(s.sentHistory[histIdx]); }
      return;
    }
  }
  if (e.key === "ArrowDown" && histIdx >= 0 && s) {
    e.preventDefault();
    if (histIdx < s.sentHistory.length - 1) { histIdx++; setComposer(s.sentHistory[histIdx]); }
    else { histIdx = -1; setComposer(histStash); } // past the newest → restore draft
    return;
  }
});
input.addEventListener("input", () => {
  histIdx = -1; // typing exits history recall
  autosizeInput();
  const s = activeSession();
  if (s) { s.draft = input.value; persistDraft(s); }
  // Typing a leading "/" is how anyone looks for commands; the hint line below
  // the composer is already there, so it says what there is instead of leaving
  // the only command in the app undiscoverable.
  if (/^\/\S*$/.test(input.value)) {
    hint.textContent = "/goal <objective> \u2014 keep working until it is met, or you stop it";
  } else {
    updateHint();
  }
});
// The click handler is owned by setSendButton(), which swaps it between send
// and stop. A second listener here fired onSend on every click — sending twice
// per press, and sending again when the button was meant to stop a turn.
setSendButton(false);

// ---------------------------------------------------------------- sessions

function activeSession(): Session | undefined {
  return state.sessions.find((s) => s.id === state.activeSessionId);
}
function sessionByThread(threadId?: string): Session | undefined {
  if (!threadId) return activeSession();
  return state.sessions.find((s) => s.threadId === threadId);
}

function currentDir(): string {
  return activeSession()?.workingDir || state.workingDir;
}

function updateHint() {
  const prov = state.providers.find((p) => p.id === state.provider)?.display ?? state.provider;
  const perm = state.mode === "ask" ? "read-only" : state.permission.replace("_", " ");
  const dir = currentDir();
  hint.textContent = `${prov} · ${state.mode} · ${perm} · runs in ${dir || "?"}`;
}

function makeSession(): Session {
  const turnsEl = el("div", "turns");
  turnsEl.hidden = true;
  turnsHost.appendChild(turnsEl);
  return {
    id: uid(), title: "New chat", threadId: null, workingDir: state.workingDir,
    turnsEl, blocks: new Map(), planEl: null,
    running: false, starting: false, started: false, archived: false, unread: false,
    // New chats inherit the current selection as their starting point.
    provider: state.provider, model: state.model, effort: state.effort,
    mode: state.mode, permission: state.permission, auto: state.auto, draft: "",
    role: "default", escalation: 0, phase: "recon", recency: Date.now(), queue: [], sentHistory: [],
  };
}

function newSession(role: "default" | "task" | "validate" = "default") {
  const s = makeSession();
  s.role = role;
  state.sessions.push(s);
  selectSession(s.id);
  renderSidebar();
  const dom = sessionItemEl(s.id);
  if (dom) { dom.classList.add("item-enter"); setTimeout(() => dom.classList.remove("item-enter"), 220); }
  input.focus();
}


function selectSession(id: string) {
  state.activeSessionId = id;
  stickToBottom = true; // opening a chat lands at the latest message
  const active = activeSession();
  if (active) active.unread = false;
  for (const s of state.sessions) s.turnsEl.hidden = s.id !== id;
  if (active) {
    // Load this chat's per-chat composer settings + draft into the UI.
    const providerChanged = state.provider !== active.provider;
    state.provider = active.provider;
    state.model = active.model;
    state.effort = active.effort;
    state.mode = active.mode;
    state.permission = active.permission;
    state.auto = active.auto;
    document.querySelectorAll("#mode button").forEach((b) =>
      b.classList.toggle("active", (b as HTMLElement).dataset.v === state.mode));
      input.value = active.draft;
    histIdx = -1; // reset prompt-history recall for the newly-active chat
    input.style.height = "auto";
    input.style.height = Math.min(input.scrollHeight, 220) + "px";
    updateChips();
    if (providerChanged) loadModels();
    // A chat stored before the directory was persisted still has the work on
    // disk; find it so the engagement view is reachable again.
    void recoverLedger(active);

    // Lazily resume a restored chat's transcript on first open.
    if (active.started && active.threadId && !active.resumed && active.turnsEl.children.length === 0) {
      active.resumed = true;
      const sid = active.id;
      (async () => {
        // read_transcript rebuilds the FULL transcript (incl. thinking and
        // commands, which thread/resume drops) from codex's on-disk rollout —
        // it only reads disk, so it works even before the harness is ready.
        // Fetch only the tail the UI will actually render; earlier messages are
        // pulled on demand (see renderTranscript). Shipping the whole rollout
        // measured 12.46 MB over the IPC bridge to render 1.29 MB of it.
        let tr: Transcript = { items: [], total: 0, prompts: [], chars: 0 };
        try {
          tr = await invoke<Transcript>("read_transcript", { threadId: active.threadId, limit: TRANSCRIPT_CAP });
        } catch { /* handled below */ }
        const items = tr.items;
        const s = state.sessions.find((x) => x.id === sid);
        if (s && items && items.length) { s.turnsEl.innerHTML = ""; s.blocks.clear(); renderTranscript(s, items, false, tr); }
        // Seed the context estimate from the WHOLE stored conversation. Without
        // this a reopened chat counted only what arrived live afterwards, so a
        // long engagement reported a few hundred tokens.
        if (s && (tr.tokens || tr.chars)) {
          // codex records real usage in the rollout even when it never sends
          // the notification, so prefer that; the character estimate is only
          // for a conversation with no usage records at all.
          if (tr.tokens) s.ctxUsed = tr.tokens;
          if (tr.chars) s.ctxChars = Math.max(s.ctxChars ?? 0, tr.chars);
          persistOpenChats();
          if (s.id === state.activeSessionId) renderContextMeter(s);
        }
        // Record the thread's true creation provider (from the rollout) so a
        // later provider switch starts a new thread — codex binds a thread to
        // its creation provider. Only set if we don't already know it.
        if (s && !s.threadProvider && s.threadId) {
          try {
            const tp = await invoke<string>("thread_provider", { threadId: s.threadId });
            if (tp) s.threadProvider = tp;
          } catch { /* leave unknown */ }
        }
        // resume_thread makes the thread live again so it can be continued;
        // also used as a fallback renderer if the rollout couldn't be read.
        try {
          const thread = await invoke<any>("resume_thread", { threadId: active.threadId });
          const s2 = state.sessions.find((x) => x.id === sid);
          if (s2 && (!items || !items.length)) { s2.turnsEl.innerHTML = ""; s2.blocks.clear(); renderHistory(s2, thread); }
        } catch (e) {
          if (!items || !items.length) addError(active, "Could not resume this chat: " + String(e));
        }
      })();
    } else if (active.turnsEl.children.length === 0) {
      renderEmpty(active);
    }
    setSendButton(active.running);
    drainQueue(active);
  }
  updateHint();
  renderSidebar();
  syncScrollLock();
  scrollToBottom();
}

const archList = document.getElementById("archlist") as HTMLDivElement;
const archLabel = document.getElementById("archlabel") as HTMLElement;
const recentsList = document.getElementById("recentslist") as HTMLDivElement;

type Recent = {
  id: string; preview: string; updatedAt?: number; recencyAt?: number;
  // "subagent" when this rollout is a worker `codex exec` rather than a chat.
  // Every worker writes its own rollout into the same store, so one fan-out of
  // 40 subdomains used to put 40 rows in the sidebar and bury the chat that
  // launched them. These are nested under their parent instead.
  kind?: string; parent?: string; role?: string;
};
let recents: Recent[] = [];
// How many chats the sidebar renders before a "Show more" button; grows by a
// page each time it's clicked so the whole history is reachable.
const CHAT_PAGE = 80;
let chatDisplayLimit = CHAT_PAGE;


async function loadRecents() {
  try {
    // Read straight from the on-disk rollouts — always available, no harness /
    // Docker dependency, and returns the FULL history (paged in the sidebar).
    const data = await invoke<Recent[]>("list_recents");
    recents = Array.isArray(data) ? data : [];
    // Re-render the whole sidebar: the Archive section (persisted archived
    // chats) is derived from `recents`, not just the Recents list.
    renderSidebar();
  } catch (err) {
    // Keep whatever is already listed rather than blanking the sidebar, but
    // don't swallow the reason: a silent catch here is why an empty Recents
    // list looked like "my chats are gone" with nothing to go on.
    console.error("list_recents failed:", err);
  }
}

// Open a chat from the on-disk Recents/Archive lists. `keepArchived` opens an
// archived chat for viewing without moving it back to Recents.
function resumeRecent(r: Recent, keepArchived = false) {
  // Already open? just select it.
  const existing = state.sessions.find((s) => s.threadId === r.id);
  if (existing) { if (!keepArchived) existing.archived = false; selectSession(existing.id); return; }

  const s = makeSession();
  s.threadId = r.id;
  s.title = storedTitle(r.id) || (r.preview || "Chat").slice(0, 40);
  s.started = true;
  s.archived = keepArchived;
  s.recency = r.recencyAt ?? r.updatedAt ?? Date.now(); // keep its place in the list
  s.draft = loadDraftFor(r.id); // restore any unsent draft for this chat
  state.sessions.push(s);
  // selectSession lazily resumes the transcript and renders it exactly once
  // (clearing the block cache first), then refreshes the sidebar. Doing the
  // resume here as well would double-render and blank the assistant output.
  selectSession(s.id);
}

function itemText(content: any): string {
  if (Array.isArray(content)) {
    return content.filter((c) => c?.type === "text").map((c) => c.text).join(" ");
  }
  return typeof content === "string" ? content : "";
}

function renderHistory(session: Session, thread: any) {
  const turns = thread?.turns ?? [];
  session.userOrdinal = 0; // this path renders the whole thread
  historyRestoring = true; // restored blocks paint instantly, not animated
  try {
    for (const turn of turns) {
      const items = turn?.items ?? [];
      for (const item of items) {
        if (!item?.type) continue;
        if (item.type === "userMessage") {
          const t = itemText(item.content);
          addUserMessage(session, t);
          session.lastText = t; // remember last user prompt for Try again
          session.lastImages = [];
        } else if (item.type === "hookPrompt") {
          // skip
        } else if (item.id) {
          ensureBlock(session, item.id, item.type).setFinal?.(item);
        }
      }
    }
  } finally {
    historyRestoring = false;
  }
  flushRestoredHighlights(false);
  if (session.turnsEl.children.length === 0) renderEmpty(session);
  scrollToBottom();
}

// Render a flat, ordered transcript (from read_transcript / codex rollout):
// userMessage, agentMessage, reasoning and commandExecution items in sequence.
// Cap how many items a restored transcript renders at once. A long conversation
// can have thousands of items; rendering them all (DOM + markdown per item)
// freezes the UI. Render the most recent ones instantly, with a button to
// expand the rest on demand.
const TRANSCRIPT_CAP = 60;
type Transcript = { items: any[]; total: number; prompts: string[]; chars?: number; tokens?: number | null };

function renderTranscript(session: Session, items: any[], full = false, meta?: Transcript) {
  const start = full ? 0 : Math.max(0, items.length - TRANSCRIPT_CAP);
  // Records that exist but are not on screen: the ones trimmed here, plus any
  // the backend withheld because we only asked for the tail.
  const withheld = Math.max(0, (meta?.total ?? items.length) - items.length);
  const earlier = start + withheld;
  // Prompt history covers the WHOLE chat even when only the tail was fetched,
  // so up-arrow recall still reaches prompts scrolled off the top.
  session.sentHistory = meta?.prompts ? meta.prompts.slice() : [];
  const trackHistory = !meta?.prompts;
  // Number the rendered user messages from where they actually sit in the whole
  // conversation, not from 1: the view starts at a tail, and a branch's cut
  // point is named to the backend by that absolute number. `prompts` is the
  // full prompt list even when only the tail of the transcript was fetched, so
  // it gives the count of the ones not rendered here.
  const renderedUsers = items.slice(start).filter((i) => i?.type === "userMessage").length;
  session.userOrdinal = meta?.prompts
    ? Math.max(0, meta.prompts.length - renderedUsers)
    : items.slice(0, start).filter((i) => i?.type === "userMessage").length;
  historyRestoring = true;
  try {
    if (earlier > 0) {
      const btn = el("button", "transcript-more", `↑ Show ${earlier} earlier message${earlier > 1 ? "s" : ""}`);
      btn.addEventListener("click", async () => {
        // Only now pay for the rest of the transcript.
        let all = items;
        if (withheld > 0 && session.threadId) {
          btn.textContent = "Loading…";
          try {
            const tr = await invoke<Transcript>("read_transcript", { threadId: session.threadId });
            if (tr.items.length) all = tr.items;
          } catch { /* fall back to what we already have */ }
        }
        session.turnsEl.innerHTML = "";
        session.blocks.clear();
        renderTranscript(session, all, true, meta);
        stickToBottom = false;
        scrollEl.scrollTop = 0; // keep the reader near the newly-revealed top
      });
      session.turnsEl.appendChild(btn);
    }
    for (const item of items.slice(start)) {
      if (!item?.type) continue;
      if (item.type === "userMessage") {
        const t = itemText(item.content);
        addUserMessage(session, t);
        session.lastText = t;
        session.lastImages = [];
        if (trackHistory && t && session.sentHistory[session.sentHistory.length - 1] !== t) session.sentHistory.push(t);
      } else if (item.id) {
        ensureBlock(session, item.id, item.type).setFinal?.(item);
      }
    }
    collapseReasoning(session); // fold any trailing reasoning card
  } finally {
    historyRestoring = false;
  }
  // `full` means the reader asked for the earlier history and is sent to the
  // top of it, so that end is the one worth upgrading.
  flushRestoredHighlights(full);
  if (session.turnsEl.children.length === 0) renderEmpty(session);
  if (!full) scrollToBottom(true);
}

function renderSidebar() {
  // Only list chats that have actually sent a message.
  const active = state.sessions.filter((s) => !s.archived && s.started);
  const archived = state.sessions.filter((s) => s.archived && s.started);

  // ONE unified, recency-sorted Recents list: in-memory open chats + on-disk
  // recents merged and de-duped by threadId. Rendering both in a single list
  // (whole row clickable, stable order) fixes the old two-list behavior where
  // opening a recent made it jump to a separate list and clicks missed the row.
  type Row = { key: string; tid: string | null; title: string; sub: string; recency: number; session?: Session };
  const openByThread = new Map<string, Session>();
  for (const s of active) if (s.threadId) openByThread.set(s.threadId, s);

  const rows: Row[] = [];
  for (const s of active) {
    rows.push({ key: s.id, tid: s.threadId, title: s.title, sub: shortPath(s.workingDir), recency: s.recency, session: s });
  }
  // A subagent run is a step INSIDE a conversation, not a conversation, so it
  // never appears here. It is shown on the chat page as a card you can open.
  // Without this filter every worker `codex exec` is its own sidebar row and one
  // fan-out of 40 subdomains buries the chat that launched them.
  for (const r of recents) {
    if (!r.id || archivedIds.has(r.id) || hiddenIds.has(r.id)) continue;
    if (r.kind === "subagent" || openByThread.has(r.id)) continue;
    rows.push({ key: r.id, tid: r.id, title: storedTitle(r.id) || (r.preview || "Untitled chat").slice(0, 60), sub: "", recency: r.recencyAt ?? r.updatedAt ?? 0 });
  }
  // Pinned chats float to the top (still recency-sorted within each group).
  const isPinned = (row: Row) => !!row.tid && pinnedIds.has(row.tid);
  rows.sort((a, b) => (Number(isPinned(b)) - Number(isPinned(a))) || (b.recency - a.recency));

  const rowEl = (row: Row): HTMLElement => {
    const s = row.session;
    const pinned = isPinned(row);
    const item = el("div", "item2" + (s && s.id === state.activeSessionId ? " active" : "") + (pinned ? " pinned" : ""));
    if (s) item.dataset.id = s.id;
    if (row.tid) item.dataset.tid = row.tid;
    const statusCls = s?.running ? "running" : s?.unread ? "unread" : "";
    item.innerHTML =
      `<span class="i2-status ${statusCls}"></span>` +
      `<div class="i2-main"><span class="t">${escapeHtml(row.title)}</span>${row.sub ? `<span class="d">${escapeHtml(row.sub)}</span>` : ""}</div>` +
      `<span class="i2-actions">` +
        `<button class="i2-btn pin" title="${pinned ? "Unpin" : "Pin"}">${pinned ? PINNED_ICON : PIN_ICON}</button>` +
        `<button class="i2-btn" title="Archive chat">${ARCHIVE_ICON}</button>` +
      `</span>`;
    // Rows are one line with an ellipsis, so the tooltip carries the FULL
    // title (it used to show only the working directory, which is the one
    // thing already visible underneath).
    item.title = s ? `${row.title}\n${s.workingDir}` : row.title;
    // Dragging a chat onto a category header files it there; dropping it on
    // "Recents" takes it back out.
    if (row.tid) startRowDrag(item, row.tid, row.title);
    item.addEventListener("click", () => {
      if (s) selectSession(s.id);
      else { const r = recents.find((x) => x.id === row.key); if (r) resumeRecent(r); }
    });
    item.querySelector(".i2-btn.pin")!.addEventListener("click", (e) => { e.stopPropagation(); togglePin(row.tid); });
    item.querySelectorAll(".i2-btn")[1].addEventListener("click", (e) => {
      e.stopPropagation();
      const justArchive = () => {
        if (s) archiveSession(s.id);
        else { archivedIds.add(row.key); saveSet("hacksor-archived", archivedIds); renderSidebar(); }
      };
      openArchiveMenu(
        e.currentTarget as HTMLElement,
        justArchive,
        () => openPurgeDialog(row, s),
        () => openExportDialog(row),
      );
    });
    return item;
  };

  sessList.innerHTML = "";
  recentsList.innerHTML = ""; // unified into sessList now

  // A header that chats can be dropped onto. `name` is null for the
  // uncategorised group, which is also how a chat is taken back out.
  const catHeader = (name: string | null, count: number): HTMLElement => {
    const closed = name ? catsClosed.has(name) : false;
    const h = el("div", "cat-head" + (name ? "" : " cat-none") + (closed ? " closed" : ""));
    const cat = catByName(name);
    if (cat?.color) h.style.setProperty("--cat-color", cat.color);
    h.innerHTML =
      (name ? `<span class="cat-chev">${CHEVRON_ICON}</span>` : "") +
      (cat?.emoji ? `<span class="cat-emoji-dot">${escapeHtml(cat.emoji)}</span>` : "") +
      `<span class="cat-name">${escapeHtml(name ?? "Uncategorised")}</span>` +
      `<span class="cat-count">${count}</span>` +
      (name ? `<button class="cat-x" title="Delete category (chats stay)">✕</button>` : "");
    // Pointer-based drop target; see startRowDrag for why not HTML5 DnD.
    h.dataset.cat = name ?? "";
    h.classList.add("cat-drop");
    h.querySelector(".cat-x")?.addEventListener("click", (e) => { e.stopPropagation(); removeCategory(name!); });
    if (name) {
      h.addEventListener("click", () => {
        if (catsClosed.has(name)) catsClosed.delete(name); else catsClosed.add(name);
        saveSet("hacksor-cats-closed", catsClosed);
        renderSidebar();
      });
    }
    return h;
  };

  const shown = Math.min(rows.length, chatDisplayLimit);
  const visible = rows.slice(0, shown);
  const inCat = (row: Row) => (row.tid ? cats.of.get(row.tid) : undefined);
  // Categories first, in the order they were made; everything else under
  // "Uncategorised", which doubles as the target for dragging a chat back out.
  for (const cat of cats.list) {
    const group = visible.filter((r) => inCat(r) === cat.name);
    sessList.appendChild(catHeader(cat.name, group.length));
    if (catsClosed.has(cat.name)) continue;
    group.forEach((row, i) => {
      const e = rowEl(row);
      ((e) => {
        // Indent and rail: without them a filed chat is indistinguishable from a
        // loose one, and the group reads as a heading with nothing under it.
        e.classList.add("in-cat");
        if (i === group.length - 1) e.classList.add("cat-last");
        if (cat.color) e.style.setProperty("--cat-color", cat.color);
      })(e);
      sessList.appendChild(e);
    });
  }
  const loose = visible.filter((r) => !inCat(r) || !catByName(inCat(r)));
  if (cats.list.length) sessList.appendChild(catHeader(null, loose.length));
  for (const row of loose) sessList.appendChild(rowEl(row));
  // "Show more" when there are more chats than the current cap — reveal the rest
  // in pages so the full history is reachable without an unbounded initial render.
  if (rows.length > shown) {
    const more = el("button", "chat-more", `Show ${Math.min(rows.length - shown, CHAT_PAGE)} more (${rows.length - shown} older)`);
    more.addEventListener("click", () => { chatDisplayLimit += CHAT_PAGE; renderSidebar(); });
    sessList.appendChild(more);
  }

  archList.innerHTML = "";
  for (const s of [...archived].reverse()) {
    const item = el("div", "item2 arch-item");
    item.dataset.id = s.id;
    item.innerHTML =
      `<div class="i2-main"><span class="t">${escapeHtml(s.title)}</span><span class="d">${escapeHtml(shortPath(s.workingDir))}</span></div>` +
      `<span class="i2-actions">` +
        `<button class="i2-btn restore" title="Restore">${RESTORE_ICON}</button>` +
        `<button class="i2-btn danger" title="Delete permanently">${DELETE_ICON}</button>` +
      `</span>`;
    item.title = s.workingDir;
    // Open for viewing but keep it archived; the Restore button un-archives.
    item.querySelector(".i2-main")!.addEventListener("click", () => selectSession(s.id));
    const btns = item.querySelectorAll(".i2-btn");
    btns[0].addEventListener("click", (e) => { e.stopPropagation(); unarchiveSession(s.id, true); });
    btns[1].addEventListener("click", (e) => { e.stopPropagation(); deleteSession(s.id); });
    archList.appendChild(item);
  }

  // Archived chats persisted from earlier runs (from disk Recents).
  const openIds = new Set(state.sessions.map((s) => s.threadId).filter(Boolean));
  const inMemArchivedThreads = new Set(archived.map((s) => s.threadId).filter(Boolean));
  const diskArchived = recents.filter(
    (r) => archivedIds.has(r.id) && !hiddenIds.has(r.id) && !openIds.has(r.id) && !inMemArchivedThreads.has(r.id),
  );
  for (const r of diskArchived) {
    const item = el("div", "item2 arch-item");
    const label = storedTitle(r.id) || (r.preview || "Chat").slice(0, 60);
    item.innerHTML =
      `<div class="i2-main"><span class="t">${escapeHtml(label)}</span></div>` +
      `<span class="i2-actions">` +
        `<button class="i2-btn restore" title="Restore">${RESTORE_ICON}</button>` +
        `<button class="i2-btn danger" title="Delete permanently">${DELETE_ICON}</button>` +
      `</span>`;
    item.title = label;
    const restore = () => { archivedIds.delete(r.id); saveSet("hacksor-archived", archivedIds); renderSidebar(); };
    // Open for viewing while staying archived; the Restore button un-archives.
    item.querySelector(".i2-main")!.addEventListener("click", () => resumeRecent(r, true));
    const btns = item.querySelectorAll(".i2-btn");
    btns[0].addEventListener("click", (e) => { e.stopPropagation(); restore(); });
    btns[1].addEventListener("click", (e) => {
      e.stopPropagation();
      hiddenIds.add(r.id); archivedIds.delete(r.id);
      saveSet("hacksor-hidden", hiddenIds); saveSet("hacksor-archived", archivedIds);
      renderSidebar();
    });
    archList.appendChild(item);
  }

  archLabel.hidden = archived.length === 0 && diskArchived.length === 0;

  persistOpenChats();
}

function sessionItemEl(id: string): HTMLElement | null {
  return document.querySelector(`.item2[data-id="${id}"]`);
}

function renameSession(id: string) {
  const s = state.sessions.find((x) => x.id === id);
  const item = sessionItemEl(id);
  const t = item?.querySelector(".t") as HTMLElement | null;
  if (!s || !t) return;
  const input = el("input", "rename-input") as HTMLInputElement;
  input.value = s.title;
  t.replaceWith(input);
  input.focus();
  input.select();
  let done = false;
  const commit = (save: boolean) => {
    if (done) return;
    done = true;
    const val = input.value.trim();
    if (save && val) {
      s.title = uniqueTitle(val, s.threadId, s.id);
      // Keyed by thread id so the name survives a restart, and so the sidebar
      // uses it instead of rebuilding the row from the transcript preview.
      setChatTitle(s.threadId, s.title);
    }
    renderSidebar();
  };
  input.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter") { e.preventDefault(); commit(true); }
    else if (e.key === "Escape") { e.preventDefault(); commit(false); }
  });
  input.addEventListener("blur", () => commit(true));
  input.addEventListener("click", (e) => e.stopPropagation());
}

function archiveSession(id: string) {
  const s = state.sessions.find((x) => x.id === id);
  if (!s) return;
  const dom = sessionItemEl(id);
  const finish = () => {
    s.archived = true;
    if (s.threadId) { archivedIds.add(s.threadId); saveSet("hacksor-archived", archivedIds); }
    if (state.activeSessionId === id) {
      const nextActive = state.sessions.filter((x) => !x.archived);
      if (nextActive.length) selectSession(nextActive[nextActive.length - 1].id);
      else newSession();
    } else {
      renderSidebar();
    }
  };
  if (dom) { dom.classList.add("item-exit"); setTimeout(finish, 180); } else finish();
}

function unarchiveSession(id: string, select: boolean) {
  const s = state.sessions.find((x) => x.id === id);
  if (!s) return;
  s.archived = false;
  if (s.threadId) { archivedIds.delete(s.threadId); saveSet("hacksor-archived", archivedIds); }
  if (select) selectSession(id);
  else renderSidebar();
}

// Dragging a chat into a category, with pointer events rather than HTML5
// drag-and-drop.
//
// The window runs with `dragDropEnabled: true` so files can be dropped onto the
// composer; that hands drag gestures to Tauri's native handler, and the
// in-page `dragstart`/`drop` pair never fires. Pointer events are not
// intercepted, so they work in the webview and on a trackpad alike.
function startRowDrag(item: HTMLElement, tid: string, title: string) {
  item.addEventListener("pointerdown", (down) => {
    // Left button only, and never from the row's own buttons.
    if (down.button !== 0 || (down.target as HTMLElement).closest(".i2-btn")) return;
    const startX = down.clientX;
    const startY = down.clientY;
    let ghost: HTMLElement | null = null;
    let target: HTMLElement | null = null;

    const dropZoneAt = (x: number, y: number): HTMLElement | null => {
      for (const node of document.elementsFromPoint(x, y)) {
        const zone = (node as HTMLElement).closest?.(".cat-drop") as HTMLElement | null;
        if (zone) return zone;
      }
      return null;
    };

    const move = (e: PointerEvent) => {
      if (!ghost) {
        // A few pixels of slop so a click is still a click.
        if (Math.hypot(e.clientX - startX, e.clientY - startY) < 5) return;
        ghost = el("div", "drag-ghost");
        ghost.textContent = title;
        document.body.appendChild(ghost);
        item.classList.add("dragging");
        document.body.classList.add("dragging-chat");
      }
      ghost.style.transform = `translate(${e.clientX + 12}px, ${e.clientY + 10}px)`;
      const zone = dropZoneAt(e.clientX, e.clientY);
      if (zone !== target) {
        target?.classList.remove("drop");
        target = zone;
        target?.classList.add("drop");
      }
    };

    const finish = (e: PointerEvent) => {
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", finish);
      document.removeEventListener("pointercancel", cancel);
      if (!ghost) return; // never passed the slop: it was a click
      ghost.remove();
      item.classList.remove("dragging");
      document.body.classList.remove("dragging-chat");
      const zone = dropZoneAt(e.clientX, e.clientY);
      zone?.classList.remove("drop");
      target?.classList.remove("drop");
      if (zone) assignCategory(tid, zone.dataset.cat || null);
    };

    const cancel = () => {
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", finish);
      document.removeEventListener("pointercancel", cancel);
      ghost?.remove();
      item.classList.remove("dragging");
      document.body.classList.remove("dragging-chat");
      target?.classList.remove("drop");
    };

    document.addEventListener("pointermove", move);
    document.addEventListener("pointerup", finish);
    document.addEventListener("pointercancel", cancel);
  });
}

// Archiving hides a chat; it leaves the transcript, the engagement directory
// and the note on disk. The button offers both, because "I am done with this"
// and "no trace of this should remain" are different intentions and only the
// second one is irreversible.
const EXPORT_ICON =
  `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="M7 10l5 5 5-5"/><path d="M12 15V3"/></svg>`;

function openArchiveMenu(
  anchorEl: HTMLElement,
  onArchive: () => void,
  onDelete: () => void,
  onExport: () => void,
) {
  document.querySelector(".ctx-pop")?.remove();
  const pop = el("div", "ctx-pop");
  pop.innerHTML =
    `<button class="ctx-item" data-a="archive">${ARCHIVE_ICON}<span>Archive chat</span></button>` +
    `<button class="ctx-item" data-a="export">${EXPORT_ICON}<span>Export session…</span></button>` +
    `<button class="ctx-item danger" data-a="delete">${DELETE_ICON}<span>Delete data…</span></button>`;
  document.body.appendChild(pop);
  const r = anchorEl.getBoundingClientRect();
  pop.style.top = `${Math.min(r.bottom + 4, window.innerHeight - pop.offsetHeight - 8)}px`;
  pop.style.left = `${Math.min(r.left, window.innerWidth - pop.offsetWidth - 8)}px`;
  const close = () => { pop.remove(); document.removeEventListener("mousedown", away, true); };
  const away = (ev: MouseEvent) => { if (!pop.contains(ev.target as Node)) close(); };
  setTimeout(() => document.addEventListener("mousedown", away, true), 0);
  pop.addEventListener("click", (ev) => {
    const b = (ev.target as HTMLElement).closest(".ctx-item") as HTMLElement | null;
    if (!b) return;
    close();
    if (b.dataset.a === "archive") onArchive();
    else if (b.dataset.a === "export") onExport();
    else onDelete();
  });
}

// Report the outcome of an export or import. Both can end with something the
// user must act on — a missing target file, an unencrypted bundle — so neither
// ends silently.
function showResult(title: string, html: string) {
  const bg = el("div", "modal-bg");
  bg.innerHTML = `
    <div class="modal narrow">
      <button class="modal-close" id="r-close" title="Close (Esc)">✕</button>
      <h2>${title}</h2>
      <p>${html}</p>
      <div class="actions">
        <button class="primary" id="r-ok">OK</button>
      </div>
    </div>`;
  app.appendChild(bg);
  const close = () => { document.removeEventListener("keydown", esc); bg.remove(); };
  const esc = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); close(); } };
  document.addEventListener("keydown", esc);
  bg.querySelector("#r-close")!.addEventListener("click", close);
  bg.querySelector("#r-ok")!.addEventListener("click", close);
  bg.addEventListener("mousedown", (e) => { if (e.target === bg) close(); });
}

// Export one chat to a file that another machine can continue from.
//
// Not a summary for a fresh agent to read: the bundle carries the conversation
// itself, so resuming replays the real history, tool calls and results. The
// passphrase is on by default because a pentest transcript routinely contains
// credentials and client data, and this file is made to travel.
async function openExportDialog(row: { key: string; tid?: string | null; title: string }) {
  if (!row.tid) {
    showResult("Nothing to export", "This chat has no stored conversation yet — send a message first.");
    return;
  }
  const bg = el("div", "modal-bg");
  bg.innerHTML = `
    <div class="modal narrow">
      <button class="modal-close" id="x-close" title="Close (Esc)">✕</button>
      <h2>Export session</h2>
      <p>Carries the conversation, the engagement notes, the analysis already
         produced, and a hash of every file in the working directory so the other
         machine can tell it has the same ones. Target files themselves and your
         API keys are not included.</p>
      <label class="purge-row">
        <input type="checkbox" id="x-enc" checked />
        <span><b>Protect with a passphrase</b><em>Encrypts the file (AES-256-GCM). Without this the transcript is readable by anyone who gets the file.</em></span>
      </label>
      <input class="x-pass" id="x-pw" type="password" placeholder="Passphrase" autocomplete="new-password" />
      <p class="purge-msg" id="x-msg" hidden></p>
      <div class="actions">
        <button class="ghost" id="x-cancel">Cancel</button>
        <button class="primary" id="x-go">Choose file…</button>
      </div>
    </div>`;
  app.appendChild(bg);
  const pw = bg.querySelector("#x-pw") as HTMLInputElement;
  const enc = bg.querySelector("#x-enc") as HTMLInputElement;
  const msg = bg.querySelector("#x-msg") as HTMLElement;
  const go = bg.querySelector("#x-go") as HTMLButtonElement;
  const syncPw = () => { pw.hidden = !enc.checked; };
  syncPw();
  enc.addEventListener("change", syncPw);
  const close = () => { document.removeEventListener("keydown", esc); bg.remove(); };
  const esc = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); close(); } };
  document.addEventListener("keydown", esc);
  bg.querySelector("#x-close")!.addEventListener("click", close);
  bg.querySelector("#x-cancel")!.addEventListener("click", close);
  bg.addEventListener("mousedown", (e) => { if (e.target === bg) close(); });

  go.addEventListener("click", async () => {
    if (enc.checked && pw.value.length < 8) {
      msg.hidden = false;
      msg.textContent = "Use at least 8 characters, or turn the passphrase off deliberately.";
      return;
    }
    const safe = (row.title || "session").replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 48);
    const dest = await invoke<string | null>("plugin:dialog|save", {
      options: {
        title: "Export session",
        defaultPath: `${safe}.hacksor`,
        filters: [{ name: "Hacksor session", extensions: ["hacksor"] }],
      },
    }).catch(() => null);
    if (!dest) return;
    go.disabled = true;
    go.textContent = "Exporting…";
    try {
      const out = await invoke<any>("export_session", {
        threadId: row.tid,
        dest,
        passphrase: enc.checked ? pw.value : null,
        title: row.title || null,
      });
      const mb = (out.bytes / 1048576).toFixed(1);
      close();
      showResult(
        "Session exported",
        `${mb} MB${out.encrypted ? ", encrypted" : ", NOT encrypted"} · ${out.manifest.model ?? "model unknown"}<br>` +
          `${out.manifest.counts.rollout_lines} conversation records · ` +
          `${out.manifest.counts.artifacts} analysis file(s) · ` +
          `${out.manifest.counts.workspace_files} file(s) fingerprinted<br>` +
          `<code>${out.path}</code>`,
      );
    } catch (e) {
      msg.hidden = false;
      msg.textContent = String(e);
      go.disabled = false;
      go.textContent = "Choose file…";
    }
  });
}

// Import a bundle and make it a chat here. The imported thread gets a NEW id,
// so it can never overwrite a conversation already on this machine.
async function openImportDialog() {
  const src = await invoke<string | null>("plugin:dialog|open", {
    options: {
      title: "Import session",
      multiple: false,
      directory: false,
      filters: [{ name: "Hacksor session", extensions: ["hacksor"] }],
    },
  }).catch(() => null);
  if (!src) return;
  const path = typeof src === "string" ? src : (src as any)?.path;
  if (!path) return;

  const run = async (passphrase: string | null): Promise<void> => {
    try {
      const out = await invoke<any>("import_session", { src: path, passphrase, targetCwd: null });
      // Name it before the sidebar draws, so it never flashes up as the raw
      // first message of someone else's machine.
      setChatTitle(out.thread_id, out.title);
      await loadRecents();
      renderSidebar();
      const lines = [
        `Saved as <b>${out.title}</b> in Recents.`,
        `Model: <b>${out.model ?? "unknown"}</b> — select it before continuing.`,
        `Working directory here: <code>${out.local_cwd}</code>`,
      ];
      if (out.source_cwd && out.source_cwd !== out.local_cwd) {
        lines.push(`It was <code>${out.source_cwd}</code> on the other machine; the chat has been told.`);
      }
      if (out.missing_files?.length) {
        lines.push(`<b>${out.missing_files.length} file(s)</b> from that work are not on this machine.`);
      }
      if (out.changed_files?.length) {
        lines.push(`<b>${out.changed_files.length} file(s)</b> here differ from the ones analysed.`);
      }
      if (out.restored_artifacts) {
        lines.push(`${out.restored_artifacts} analysis file(s) restored to <code>.hacksor-imported/</code>.`);
      }
      lines.push('Open it in Recents and say <b>"Continue"</b>.');
      showResult("Session imported", lines.join("<br>"));
    } catch (e) {
      const text = String(e);
      if (text.includes("passphrase")) {
        askPassphrase(text.includes("wrong passphrase") ? "That passphrase did not work." : "", run);
        return;
      }
      showResult("Import failed", text);
    }
  };
  await run(null);
}

// Ask for the passphrase of an encrypted bundle.
function askPassphrase(note: string, then: (pw: string) => void) {
  const bg = el("div", "modal-bg");
  bg.innerHTML = `
    <div class="modal narrow">
      <button class="modal-close" id="i-close" title="Close (Esc)">✕</button>
      <h2>Passphrase</h2>
      <p>${note || "This session file is encrypted."}</p>
      <input class="x-pass" id="i-pw" type="password" placeholder="Passphrase" autocomplete="off" />
      <div class="actions">
        <button class="ghost" id="i-cancel">Cancel</button>
        <button class="primary" id="i-go">Import</button>
      </div>
    </div>`;
  app.appendChild(bg);
  const pw = bg.querySelector("#i-pw") as HTMLInputElement;
  const close = () => { document.removeEventListener("keydown", esc); bg.remove(); };
  const esc = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); close(); } };
  document.addEventListener("keydown", esc);
  bg.querySelector("#i-close")!.addEventListener("click", close);
  bg.querySelector("#i-cancel")!.addEventListener("click", close);
  bg.addEventListener("mousedown", (e) => { if (e.target === bg) close(); });
  const submit = () => { const v = pw.value; close(); then(v); };
  bg.querySelector("#i-go")!.addEventListener("click", submit);
  pw.addEventListener("keydown", (e) => { if (e.key === "Enter") submit(); });
  setTimeout(() => pw.focus(), 0);
}

// Choose exactly what to destroy. Nothing is pre-ticked: every box here is a
// one-way door, and the engagement directory in particular is the report.
function openPurgeDialog(row: { key: string; tid?: string | null; title: string }, sess: Session | undefined) {
  const dir = sess?.ledgerHostDir || sess?.ledgerDir || "";
  const note = sess?.ledgerNotes || "";
  const bg = el("div", "modal-bg");
  bg.innerHTML = `
    <div class="modal narrow">
      <button class="modal-close" id="p-close" title="Close (Esc)">✕</button>
      <h2>Delete engagement data</h2>
      <p>This cannot be undone. Pick what should be removed from disk.</p>
      <label class="purge-row">
        <input type="checkbox" id="p-conv" ${row.tid ? "" : "disabled"} />
        <span><b>Stored conversation</b><em>${row.tid ? "The full transcript on disk" : "Nothing stored yet"}</em></span>
      </label>
      <label class="purge-row">
        <input type="checkbox" id="p-dir" ${dir ? "" : "disabled"} />
        <span><b>Engagement directory</b><em>${dir ? escapeHtml(dir) : "This chat has none"}</em></span>
      </label>
      <label class="purge-row">
        <input type="checkbox" id="p-note" ${note ? "" : "disabled"} />
        <span><b>Engagement notes</b><em>${note ? "ENGAGEMENT_NOTES.md (keeps the evidence)" : "This chat has none"}</em></span>
      </label>
      <div class="purge-msg" id="p-msg" hidden></div>
      <div class="actions">
        <button class="ghost" id="p-cancel">Cancel</button>
        <button class="primary danger" id="p-go" disabled>Delete</button>
      </div>
    </div>`;
  app.appendChild(bg);
  const go = bg.querySelector("#p-go") as HTMLButtonElement;
  const boxes = [...bg.querySelectorAll('input[type="checkbox"]')] as HTMLInputElement[];
  const sync = () => { go.disabled = !boxes.some((b) => b.checked); };
  for (const b of boxes) b.addEventListener("change", sync);
  const close = () => { document.removeEventListener("keydown", esc); bg.remove(); };
  const esc = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); close(); } };
  document.addEventListener("keydown", esc);
  bg.querySelector("#p-close")!.addEventListener("click", close);
  bg.querySelector("#p-cancel")!.addEventListener("click", close);
  bg.addEventListener("mousedown", (e) => { if (e.target === bg) close(); });
  go.addEventListener("click", async () => {
    go.disabled = true;
    go.textContent = "Deleting…";
    try {
      const rep = await invoke<{ rollout: boolean; engagement: boolean; notes: boolean; errors: string[] }>(
        "purge_thread",
        {
          threadId: row.tid || null,
          engagementDir: dir || null,
          notesPath: note || null,
          deleteRollout: (bg.querySelector("#p-conv") as HTMLInputElement).checked,
          deleteEngagement: (bg.querySelector("#p-dir") as HTMLInputElement).checked,
          deleteNotes: (bg.querySelector("#p-note") as HTMLInputElement).checked,
        },
      );
      if (rep.errors.length) {
        const msg = bg.querySelector("#p-msg") as HTMLElement;
        msg.hidden = false;
        msg.textContent = rep.errors.join(" · ");
        go.disabled = false;
        go.textContent = "Delete";
        return;
      }
      // The transcript is gone, so the chat must not linger in the list.
      if (rep.rollout && sess) deleteSession(sess.id);
      else if (rep.rollout) { hiddenIds.add(row.key); saveSet("hacksor-hidden", hiddenIds); renderSidebar(); }
      else renderSidebar();
      close();
    } catch (e) {
      const msg = bg.querySelector("#p-msg") as HTMLElement;
      msg.hidden = false;
      msg.textContent = String(e);
      go.disabled = false;
      go.textContent = "Delete";
    }
  });
}

function deleteSession(id: string) {
  const s = state.sessions.find((x) => x.id === id);
  if (!s) return;
  const dom = sessionItemEl(id);
  const finish = () => {
    s.turnsEl.remove();
    if (s.threadId) {
      hiddenIds.add(s.threadId); archivedIds.delete(s.threadId);
      saveSet("hacksor-hidden", hiddenIds); saveSet("hacksor-archived", archivedIds);
    }
    state.sessions = state.sessions.filter((x) => x.id !== id);
    if (state.activeSessionId === id) {
      const active = state.sessions.filter((x) => !x.archived);
      if (active.length) selectSession(active[active.length - 1].id);
      else newSession();
    } else {
      renderSidebar();
    }
  };
  if (dom) { dom.classList.add("item-exit"); setTimeout(finish, 180); } else finish();
}

async function pickWorkingDir() {
  const d = await invoke<string | null>("pick_directory");
  if (!d) return;
  // Set the ACTIVE chat's working dir, and remember it as the default for new chats.
  const s = activeSession();
  if (s) s.workingDir = d;
  state.workingDir = d;
  await invoke("save_settings", { args: { working_dir: d } });
  updateHint();
  renderSidebar();
  // Refresh the greeting path if this chat hasn't started yet.
  if (s && s.turnsEl.querySelector(".empty")) {
    s.turnsEl.innerHTML = "";
    renderEmpty(s);
  }
}

// ---------------------------------------------------------------- boot

// The startup gate: nothing is usable until the runtime and the model list are
// ready, so say so instead of looking idle.
//
// Opening Hacksor starts a container, a proxy, and a model-catalog fetch, which
// together take from a few seconds to a few minutes on a cold machine. The app
// used to sit there looking finished, and typing into it in that state fails in
// confusing ways. This blocks interaction and reports the real phase.
//
// It can always be dismissed. A gate that cannot be escaped turns a slow or
// broken runtime into an unusable app, so the button appears after fifteen
// seconds and immediately on any error.
let gateEl: HTMLElement | null = null;

function showStartupGate(message: string, detail?: string) {
  if (!gateEl) {
    gateEl = el("div", "startup-gate");
    gateEl.innerHTML =
      `<div class="sg-box">` +
      `<div class="sg-spin"></div>` +
      `<div class="sg-msg"></div>` +
      `<div class="sg-sub"></div>` +
      `<button class="ghost sg-skip" type="button" hidden>Continue without waiting</button>` +
      `</div>`;
    app.appendChild(gateEl);
    gateEl.querySelector(".sg-skip")!.addEventListener("click", () => hideStartupGate());
    setTimeout(() => {
      const b = gateEl?.querySelector(".sg-skip") as HTMLElement | undefined;
      if (b) b.hidden = false;
    }, 15000);
  }
  (gateEl.querySelector(".sg-msg") as HTMLElement).textContent = message;
  (gateEl.querySelector(".sg-sub") as HTMLElement).textContent =
    detail ?? "The agent cannot run until the runtime container and the model list are ready.";
}

/// Report a startup failure in the gate and let the user past it at once.
function failStartupGate(message: string) {
  if (!gateEl) showStartupGate(message);
  gateEl?.classList.add("error");
  (gateEl?.querySelector(".sg-msg") as HTMLElement).textContent = "Startup problem";
  (gateEl?.querySelector(".sg-sub") as HTMLElement).textContent = message;
  (gateEl?.querySelector(".sg-spin") as HTMLElement).hidden = true;
  const b = gateEl?.querySelector(".sg-skip") as HTMLElement | undefined;
  if (b) {
    b.hidden = false;
    b.textContent = "Continue anyway";
  }
}

function hideStartupGate() {
  gateEl?.remove();
  gateEl = null;
}

async function boot() {
  showStartupGate("Starting Hacksor…");
  state.providers = await invoke<ProviderInfo[]>("list_providers");
  const s = await invoke<SettingsView>("get_settings");
  state.provider = s.provider;
  state.personality = s.personality;
  state.customInstructions = s.custom_instructions ?? "";
  state.workingDir = s.working_dir;
  state.kaliMode = s.kali_mode;
  state.runtime = s.runtime;
  state.warnWithoutVpn = s.warn_without_vpn !== false;
  state.allowHostCommands = s.allow_host_commands === true;
  state.limitRuntimeMount = !!s.limit_runtime_mount;
  state.keys = { openrouter: s.has_openrouter_key, vercel: s.has_vercel_key, cheaperInference: s.has_cheaper_inference_key, abliteration: s.has_abliteration_key, nearAi: s.has_near_ai_key };

  // Restore saved composer preferences.
  const prefs = loadPrefs();
  if (prefs) {
    if (prefs.provider) state.provider = prefs.provider;
    if (prefs.model) state.model = prefs.model;
    state.auto = !!prefs.auto;
    if (prefs.effort) state.effort = prefs.effort;
    if (prefs.mode) state.mode = prefs.mode;
    if (prefs.permission) state.permission = prefs.permission;
  }
  document.querySelectorAll("#mode button").forEach((b) =>
    b.classList.toggle("active", (b as HTMLElement).dataset.v === state.mode));

  newSession();

  // Restore previously open chats (metadata only; transcript resumes on select).
  for (const c of loadOpenChats()) {
    if (!c.threadId || hiddenIds.has(c.threadId)) continue;
    if (state.sessions.some((s) => s.threadId === c.threadId)) continue;
    const s = makeSession();
    s.threadId = c.threadId;
    s.title = storedTitle(c.threadId) || c.title || "Chat";
    // Absent on chats from before the ledger: they stay as they were.
    s.ledgerDir = c.ledgerDir; s.ledgerHostDir = c.ledgerHostDir; s.ledgerFindings = c.ledgerFindings; s.ledgerNotes = c.ledgerNotes;
    // Usage is only reported live, so without this a reopened chat reads 0%
    // until its next turn — which looks like the meter is broken.
    s.ctxUsed = c.ctxUsed; s.ctxWindow = c.ctxWindow; s.ctxChars = c.ctxChars;
    // A goal is restored STOPPED: the loop drives itself off turn/completed,
    // and a reopened chat has no turn in flight to resume from. The bar shows
    // it with a Resume button rather than quietly starting to send.
    if (c.goal?.text) s.goal = { ...c.goal, running: false };
    s.started = true;
    s.resumed = false;
    s.workingDir = c.workingDir || state.workingDir;
    s.provider = c.provider || state.provider;
    // A restored thread was created under its stored provider; record it so a
    // later provider switch starts a new thread (codex pins provider at creation).
    s.threadProvider = c.provider || undefined;
    s.model = c.model || state.model;
    s.effort = c.effort || state.effort;
    s.mode = c.mode || state.mode;
    s.permission = c.permission || state.permission;
    s.auto = !!c.auto;
    s.role = c.role || "default";
    s.archived = archivedIds.has(c.threadId);
    s.draft = loadDraftFor(c.threadId);
    state.sessions.push(s);
  }

  updateChips();
  updateHint();
  renderSidebar();
  // The chat open at startup never goes through selectSession, so recover its
  // engagement here too.
  const restored = activeSession();
  if (restored) void recoverLedger(restored);
  // Recents FIRST, and deliberately not awaited: list_recents only reads the
  // rollouts on disk, so it has no dependency on the runtime. It used to sit
  // behind `await loadModels()`, which waits out ensure_opencodex (container
  // start + up to 12s for the proxy) and then the catalog discovery poll (up to
  // ~19s) — minutes while Docker provisions. The sidebar stayed empty for all
  // of it, for no reason.
  loadRecents();
  // Before the model list, not after: list_models waits out the container and
  // proxy start anyway, and running this first means those phases are reported
  // while the user waits rather than afterwards.
  prepareRuntime();
  showStartupGate("Starting the runtime…");
  try {
    // Capped. Waiting for models is right, waiting forever is not: a model
    // list that is slow for its own reasons would otherwise hold the whole
    // window, and the user can see the runtime is up in Docker while this
    // still says "please wait". Past the cap the gate lifts and the runtime
    // banner carries the state instead.
    await Promise.race([
      loadModels(),
      new Promise<void>((resolve) => setTimeout(resolve, 45000)),
    ]);
  } catch (e) {
    failStartupGate(String(e));
  }
  if (state.models.length) hideStartupGate();
  else if (state.keys.openrouter || state.keys.vercel) {
    // Still loading when the cap expired, or genuinely empty. Either way the
    // window becomes usable and the model chip shows what is happening.
    hideStartupGate();
    hint.textContent = "Models are still loading — the picker fills in when the proxy answers.";
    void loadModels();
  } else {
    // No key yet: onboarding below is the right next step, not a gate.
    hideStartupGate();
  }
  // First-run onboarding: with no key configured for any provider, open Settings
  // straight away so the user lands on the one thing they must do to begin.
  if (!state.keys.openrouter && !state.keys.vercel) {
    hint.textContent = "Add an API key in Settings to begin.";
    openSettings(true);
  }
  // Last, so it never delays the UI coming up: if this launch is the first
  // after an update, show what changed.
  void showUpdateNotesOnce();
}

// Kick off runtime provisioning (Docker pull/build/start) without blocking the
// UI. The backend is idempotent, so this is safe to call on startup and after a
// runtime switch. Errors surface in the banner (e.g. Docker not installed).
function prepareRuntime() {
  invoke("prepare_runtime").catch((e) => {
    // Provisioning failed (e.g. Docker missing, or the build errored): never leave
    // the composer stuck as blocked. Unblock it and surface the reason in a
    // persistent banner (a Docker-missing error is returned before any runtime
    // event fires, so we must create the banner here).
    runtimeBusy = false;
    applyRuntimeLock();
    const msg = String(e);
    const banner = ensureRuntimeBanner();
    banner.classList.remove("busy");
    banner.classList.add("error");
    (banner.querySelector(".rt-view") as HTMLElement).hidden = true;
    (banner.querySelector(".rt-bar") as HTMLElement).hidden = true;
    (banner.querySelector(".rt-pct") as HTMLElement).textContent = "";
    const msgEl = banner.querySelector(".rt-msg") as HTMLElement;
    // The backend already distinguishes "not installed" from "installed but the
    // daemon isn't running" (see runtime::docker_unavailable_reason) — surface
    // its own wording rather than collapsing both cases into one message, and
    // only offer the Docker Desktop download link when it's actually missing.
    const notInstalled = /docker/i.test(msg) && /not installed/i.test(msg);
    if (notInstalled) {
      msgEl.innerHTML =
        `⚠ Docker is not installed. Install <a class="rt-link" href="https://www.docker.com/products/docker-desktop/" target="_blank" rel="noreferrer">Docker Desktop</a> (docker.com) to use the runtime, or switch Runtime to Host in Settings.`;
    } else {
      msgEl.textContent = "⚠ " + msg;
    }
    if (/docker/i.test(msg)) hint.textContent = msg;
  });
}

function hasKeyFor(prov: string): boolean {
  switch (prov) {
    case "opencodex": return true; // local proxy; keys live in its own config
    case "vercel": return state.keys.vercel;
    // Cheaper Inference fell through to OpenRouter's key here, so sending on it
    // with no key of its own passed the gate (and with no OpenRouter key it
    // opened Settings for the wrong provider).
    case "cheaper_inference": return state.keys.cheaperInference;
    case "abliteration": return state.keys.abliteration;
    case "near_ai": return state.keys.nearAi;
    default: return state.keys.openrouter;
  }
}

const COMPLEX_RE = /exploit|reverse|privilege|escalat|payload|shellcode|deobfus|decompile|analy[sz]|audit|chain|bypass|malware|forensic|crack|kernel|binary|fuzz/i;

// Tiny/limited variants Auto avoids for the STRONG tier (kept for the FAST tier).
const TINY_RE = /fable|flash|mini|nano|lite|air|small|instant|haiku|embed|guard|tts|whisper|:free/i;

// GPT families are excluded from Auto entirely (they flag/decline the offensive
// persona too often). Never route Auto to a GPT/OpenAI model.
const AUTO_EXCLUDE = /(^|[\/-])(gpt-|o[1-9]-)|openai\//i;

// Family priority for COMPLEX tasks (strongest first). Provider-agnostic — Auto
// runs over whatever the SELECTED provider offers. Order (per preference):
// DeepSeek V4.1 Flash → Kimi K3 → Grok 4.6 → GLM 5.3.
const STRONG_PREFS: ((id: string) => boolean)[] = [
  (id) => /deepseek/.test(id) && /v4[.\-_]?1/.test(id) && /flash/.test(id),
  (id) => /kimi-k3/.test(id),
  (id) => /grok-?4\.6|grok-?4|grok-code|grok-latest/.test(id),
  (id) => /glm-5\.3/.test(id) && !TINY_RE.test(id),
];
// Family priority for SIMPLE tasks (fast/cheap first), across providers:
// Claude Haiku → GLM flash/turbo → DeepSeek flash → any light (no GPT).
const FAST_PREFS: ((id: string) => boolean)[] = [
  (id) => /claude-haiku|(^|[\/-])haiku/.test(id),
  (id) => /glm.*(flash|turbo)/.test(id),
  (id) => /deepseek.*flash/.test(id),
  (id) => /flash|mini|fast|lite|air|nano/.test(id),
];

// "Auto" router: pick the best model for the task FROM THE SELECTED PROVIDER's
// live catalog (state.models is already provider-scoped). Strong model for
// complex/offensive tasks, fast one for simple. It PREFERS capable families but
// never excludes the provider's models — so Auto works whether you're on
// OpenRouter, Vercel or OpenCodex (any upstream). Effort ladder cheapest → most.
const EFFORT_LADDER = ["low", "medium", "high", "xhigh"];
const ESCALATE_CAP = 3;

// Ordered model candidates for a task (best-first) plus the baseline effort
// index. Always drawn from the selected provider's catalog; guaranteed non-empty.
function autoCandidates(text: string): { models: string[]; baseEffort: number } {
  // Never route Auto to excluded (GPT) families, even as a fallback — unless the
  // provider offers literally nothing else.
  let all = state.models.map((m) => m.id).filter((id) => !AUTO_EXCLUDE.test(id.toLowerCase()));
  if (!all.length) all = state.models.map((m) => m.id);
  if (!all.length) return { models: [], baseEffort: 2 };
  const complex = text.length > 240 || COMPLEX_RE.test(text);
  const prefs = complex ? STRONG_PREFS : FAST_PREFS;
  const ordered: string[] = [];
  const add = (id: string) => { if (!ordered.includes(id)) ordered.push(id); };
  // 1) preferred families, best-first
  for (const p of prefs) for (const id of all) if (p(id.toLowerCase())) add(id);
  // 2) for complex, any remaining capable (non-tiny) model; for simple, anything
  for (const id of all) if (!complex || !TINY_RE.test(id.toLowerCase())) add(id);
  // 3) finally anything left — guarantees a pick from the selected provider
  for (const id of all) add(id);
  return { models: ordered, baseEffort: complex ? 2 : 0 }; // high vs low
}

// ---------------------------------------------------------------------------
// Auto = a two-model engagement pipeline.
//
// RECON  (MiMo v2.6 Pro)      — enumeration, investigation, and CONFIRMING a
//                               finding is real. All the thinking lives here.
// EXPLOIT (DeepSeek V4.1 Flash) — entered only once the vulnerability is
//                               understood and the context is gathered; it does
//                               the exploitation work and nothing else.
//
// WHO DECIDES THE HANDOVER: a cheap judge model, after each turn, from what the
// engagement has actually established — never from keywords in the user's
// message. Wording is a terrible proxy: "pentest X and exploit what you find"
// states a GOAL, and routing it to the exploitation model on turn 1 left
// DeepSeek rediscovering from nothing, which is precisely what the split exists
// to avoid. The judge promotes to exploit only once a specific vulnerability is
// confirmed and the attack target is known, and hands back to recon the moment
// something is unknown again (new surface, a failed attempt, a lead to verify).
//
// Both phases share ONE codex thread, so whatever recon established is already
// in DeepSeek's context when it takes over — the handover moment is the only
// thing that needs deciding.
//
// The phase is sticky between judgements: an engagement starts in recon, and
// only the judge moves it. If the judge is unavailable (no key for the
// provider, or it errors) the phase simply stays put.
type AutoPhase = "recon" | "exploit";

const RECON_MATCH = (id: string) => /mimo/.test(id) && /2[.\-_]?6/.test(id) && /pro/.test(id);
const EXPLOIT_MATCH = (id: string) => /deepseek/.test(id) && /v?4[.\-_]?1/.test(id) && /flash/.test(id);
// Looser siblings, for a provider that carries the family but not that exact
// build (e.g. mimo-v2.6-flash, or a different DeepSeek point release).
const RECON_FALLBACK = (id: string) => /mimo/.test(id);
const EXPLOIT_FALLBACK = (id: string) => /deepseek/.test(id);

/// The phase this turn runs in. Engagements start in recon; from there the
/// post-turn judge (`maybePhaseHandover`) is the only thing that moves it.
function autoPhase(session: Session): AutoPhase {
  return session.phase ?? "recon";
}

/// The pipeline model for a phase, from the SELECTED provider's catalog.
/// Null when this provider carries neither the model nor a sibling.
function pipelineModel(phase: AutoPhase): string | null {
  const ids = state.models.map((m) => m.id);
  const pick = (f: (id: string) => boolean) => ids.find((id) => f(id.toLowerCase())) ?? null;
  return phase === "exploit"
    ? pick(EXPLOIT_MATCH) ?? pick(EXPLOIT_FALLBACK)
    : pick(RECON_MATCH) ?? pick(RECON_FALLBACK);
}

// Compute-optimal escalation. In the pipeline there are only two models by
// design, so escalation raises EFFORT and never swaps the model out; the phase
// alone decides which of the two runs.
function autoPlan(
  text: string,
  escalation: number,
  session?: Session,
): { model: string; effort: string; phase: AutoPhase } {
  const phase: AutoPhase = session ? autoPhase(session) : "recon";
  const pipeline = pipelineModel(phase);
  if (pipeline) {
    // Recon thinks hard by default; exploitation runs a fast model, so it starts
    // a rung lower and climbs only if the attempt falls short.
    const base = phase === "recon" ? 2 : 1;
    const idx = Math.min(base + escalation, EFFORT_LADDER.length - 1);
    return { model: pipeline, effort: EFFORT_LADDER[idx], phase };
  }
  // This provider has neither model: fall back to the generic family router so
  // Auto still works on a catalog that carries neither MiMo nor DeepSeek.
  const { models, baseEffort } = autoCandidates(text);
  if (!models.length) return { model: state.model, effort: "high", phase };
  const maxEff = EFFORT_LADDER.length - 1;
  let effortIdx = baseEffort + escalation;
  let modelIdx = 0;
  if (effortIdx > maxEff) {
    modelIdx = effortIdx - maxEff;
    effortIdx = maxEff;
  }
  modelIdx = Math.min(modelIdx, models.length - 1);
  return { model: models[modelIdx], effort: EFFORT_LADDER[effortIdx], phase };
}

// A cheap model to judge the recon → exploit handover with. Deliberately NOT
// one of the two pipeline models: the router shouldn't be graded by a model it
// routes to. Falls back to the plain verifier when the catalog offers nothing else.
function judgeModel(): string {
  const light = /flash|mini|fast|lite|nano|haiku|air|small/i;
  const ids = state.models.map((m) => m.id);
  const neutral = (id: string) => {
    const l = id.toLowerCase();
    return !RECON_MATCH(l) && !EXPLOIT_MATCH(l);
  };
  return ids.find((id) => light.test(id) && neutral(id)) ?? ids.find(neutral) ?? verifierModel();
}

// A cheap/fast model from the selected provider's catalog to gate Smart Auto.
function verifierModel(): string {
  const m = state.models.find((x) => /flash|mini|fast|lite|nano|haiku|air/i.test(x.id));
  return m?.id ?? state.model;
}

// Choose a sensible default model. The old fallback used the alphabetically
// first entry, which for an Anthropic/OpenCodex catalog is `claude-fable-5` — a
// small model that also declines the security persona. Instead: skip tiny/lite
// variants, prefer a strong high-reasoning model, and never silently land on
// fable/haiku.
function pickDefaultModel(models: Model[]): string {
  if (!models.length) return "";
  const tiny = /fable|haiku|flash|mini|nano|lite|small|embed|guard|moderation|tts|whisper|instant/i;
  const strong = /grok|opus|gpt-5|sonnet-5|sonnet-4|kimi|deepseek|llama-3\.[1-9]|qwen|mistral-large|command-r-plus/i;
  const capable = models.filter((m) => !tiny.test(m.id));
  const pool = capable.length ? capable : models;
  return (
    pool.find((m) => strong.test(m.id) && m.reasoning_effort === "high")?.id ??
    pool.find((m) => m.reasoning_effort === "high")?.id ??
    pool[0]?.id ??
    models[0].id
  );
}

async function loadModels() {
  // A keyed provider has no models in the proxy until its key is configured, and
  // asking anyway makes the backend wait out its discovery poll for nothing; the
  // OpenCodex selection uses ocx's own upstreams, so it needs no key here.
  if ((state.provider === "vercel" && !state.keys.vercel) ||
      (state.provider === "cheaper_inference" && !state.keys.cheaperInference) ||
      (state.provider === "abliteration" && !state.keys.abliteration) ||
      (state.provider === "near_ai" && !state.keys.nearAi) ||
      (state.provider === "openrouter" && !state.keys.openrouter)) {
    state.models = [];
    updateChips();
    return;
  }
  try {
    state.models = await invoke<Model[]>("list_models", { provider: state.provider });
    if (!state.model || !state.models.some((m) => m.id === state.model)) {
      state.model = pickDefaultModel(state.models);
    }
    updateChips();
    updateHint();
    // The context meter reads the window off the model list, so a chip drawn
    // before this point was measured against a window nobody knew yet.
    renderContextMeter(activeSession());
  } catch (err) {
    const s = String(err);
    // An empty catalog is EXPECTED while the Docker runtime is still coming up
    // (the image downloads/builds, then the container and proxy start) — the
    // startup catalog read races ahead of prepare_runtime by design, so it is
    // not a failure. The runtime banner already reports that progress, and the
    // `ready` event reloads the catalog, so stay quiet instead of stacking a
    // duplicate error bar the user has to read and dismiss.
    const provisioning = /not available yet|downloads\/builds|become ready|isn.t ready|not ready yet|still starting|starting the runtime|container is not running/i.test(s);
    // Never keep the PREVIOUS provider's catalog on screen: the model id decides
    // which upstream ocx routes to, so picking a leftover row would silently run
    // on the old provider (e.g. an openrouter/… id while Cheaper Inference is
    // selected). An empty list is honest; the menu says to check the key.
    state.models = [];
    state.model = "";
    updateChips();
    if (provisioning) return;
    addError(activeSession(), "Could not load models: " + s);
  }
}

// ---------------------------------------------------------------- transcript

function renderEmpty(session: Session) {
  if (session.turnsEl.children.length !== 0) return;
  const g =
    session.role === "task" ? "Delegated security sub-task" :
    session.role === "validate" ? "Independent validation" :
    GREETINGS[Math.floor(Math.random() * GREETINGS.length)];
  const sub =
    session.role === "task" ? "Describe one bounded, authorized security task with clear success criteria." :
    session.role === "validate" ? "Paste the vulnerability candidate to reproduce-or-falsify independently." :
    `Working in <code>${escapeHtml(shortPath(session.workingDir))}</code> — tools run here on your machine.`;
  const box = el("div", "empty");
  box.innerHTML = `<h1>${g}</h1><p>${sub}</p>`;
  const chips = el("div", "chips");
  for (const sg of SUGGESTIONS) {
    const c = el("button", "chip", `<span>${sg.icon}</span> ${escapeHtml(sg.label)}`);
    c.addEventListener("click", () => { input.value = sg.text; input.focus(); input.dispatchEvent(new Event("input")); });
    chips.appendChild(c);
  }
  box.appendChild(chips);

  // Working-directory chooser for this chat, shown at the start of the chat.
  const wdRow = el("div", "wd-choose");
  const wdBtn = el("button", "wd-pill", `📁 ${escapeHtml(shortPath(session.workingDir) || "choose folder")}`);
  wdBtn.title = session.workingDir;
  wdBtn.addEventListener("click", pickWorkingDir);
  wdRow.append(el("span", "wd-label", "Working directory"), wdBtn);
  box.appendChild(wdRow);

  session.turnsEl.appendChild(box);
}

async function onSend() {
  // Runtime still provisioning: don't send, show the user why (the build log).
  if (runtimeBusy) { showBuildLog(); return; }
  let text = input.value.trim();
  const session = activeSession();
  if (!text || !session) return;
  // `/goal <objective>` sends the message as written and puts the session in
  // goal mode, where the end of a turn is not a stopping point. Parsed here,
  // before the queue, so it works whether or not a turn is in flight.
  const goalCmd = /^\/goal\b\s*([\s\S]*)$/i.exec(text);
  if (goalCmd) {
    const objective = goalCmd[1].trim();
    if (!objective) {
      addError(session, "Usage: /goal <what you want achieved> \u2014 the session then keeps working until it is met, you stop it, or it hits the round cap.");
      return;
    }
    text = objective;
    input.value = objective;
    session.pendingGoal = objective;
  }
  // Agent mode reaches the target from this machine; check the way out first.
  if (!(await vpnGate())) return;
  // A turn is in flight: queue the message and let the drain send it at the
  // next boundary.
  //
  // It is deliberately NOT sent straight through. A queued steer is still
  // yours — it shows as a chip and ArrowUp pulls it back into the composer to
  // edit — and dispatching on keypress took that away: the correction was
  // already with the server before you could fix a typo in it.
  //
  // What made queueing feel broken was the drain, which only ran when a SHELL
  // command finished. An MCP tool call is not a commandExecution, so a steer
  // sent during one waited minutes, or until the turn ended. The drain now
  // runs at the end of any item, with a timer behind it for a turn that is
  // thinking rather than acting.
  if (session.running || session.starting) {
    session.queue.push(text);
    input.value = ""; session.draft = ""; persistDraft(session); input.style.height = "auto";
    renderQueue(session);
    // A turn that is thinking rather than acting completes no items, so the
    // drain has nothing to hang off and the steer would sit there. Bound the
    // wait: long enough to edit what you just typed, short enough that a
    // correction still arrives while it matters.
    if (session.queueTimer) clearTimeout(session.queueTimer);
    session.queueTimer = window.setTimeout(() => {
      session.queueTimer = undefined;
      if (session.queue.length && session.running && !session.starting) drainQueue(session);
    }, 12_000);
    return;
  }
  if (!hasKeyFor(state.provider)) return openSettings(true);

  // Resolve model + effort. Auto = escalation-aware plan (fresh task → level 0);
  // otherwise the chat's chosen model + effort.
  let model: string, effort: string;
  if (state.auto) {
    session.escalation = 0;
    const plan = autoPlan(text, 0, session);
    session.phase = plan.phase;
    model = plan.model;
    effort = plan.effort;
  } else {
    model = state.model;
    effort = state.effort;
  }
  if (!model) return addError(session, "Pick a model first, or enable Auto.");

  // Capture and clear attachments for this message.
  const atts = state.attachments.slice();
  state.attachments = [];
  renderAttachments();
  const images = atts.filter((a) => a.isImage).map((a) => a.path);
  const files = atts.filter((a) => !a.isImage);
  let fullText = text;
  if (files.length) {
    fullText += "\n\nAttached files (read them from disk as needed):\n" + files.map((f) => f.path).join("\n");
  }
  // Auxiliary vision: if an image is attached but the chosen model can't see,
  // auto-route this turn to a vision-capable model on the same provider.
  if (images.length && !modelSupportsVision(model)) {
    const vm = state.models.find((m) => m.supports_vision);
    if (vm) {
      addAutoNoteText(session, `🖼 Using ${vm.id} for this message (the selected model can't read images).`);
      model = vm.id;
    } else {
      addAutoNoteText(session, "⚠ Image attached but no vision-capable model is available for this provider — it may be ignored.");
    }
  }

  input.value = "";
  session.draft = "";
  persistDraft(session);
  input.style.height = "auto";
  session.turnsEl.querySelector(".empty")?.remove();
  syncScrollLock();
  if (session.title === "New chat") {
    // The truncated prompt is the placeholder: the row must say something
    // immediately, and it is also the fallback if naming fails.
    session.title = text.slice(0, 40) || "New chat";
    renderSidebar();
    void nameChat(session, text);
  }
  session.lastText = fullText;
  session.lastImages = images;
  // Record in the composer's prompt history (skip consecutive duplicates), and
  // reset the up/down recall cursor so the next ArrowUp starts from the newest.
  if (session.sentHistory[session.sentHistory.length - 1] !== text) session.sentHistory.push(text);
  if (session.sentHistory.length > 200) session.sentHistory.shift();
  histIdx = -1;
  // A session's FIRST message is where its engagement directory is created.
  // Captured before `started` flips, and only for sessions that have none, so
  // chats restored from before the ledger are untouched.
  const firstMessage = !session.started;
  if (!session.started) { session.started = true; renderSidebar(); }
  session.recency = Date.now(); // new activity floats this chat to the top
  stickToBottom = true; // sending always jumps to the latest
  addUserMessage(session, text, atts);
  if (state.auto) addAutoNote(session, model, session.phase);
  // Instant feedback: flip to running and show the thinking indicator *before*
  // the (possibly multi-second) harness spawn + turn round-trip, so the UI never
  // looks frozen after send.
  setSessionRunning(session, true);
  ensureThinking(session);

  try {
    // Set the engagement directory up WITHOUT blocking the turn.
    //
    // Naming it asks the model for a target, which goes through the proxy,
    // which needs the runtime container — and on a first message that
    // container is started by this very turn. Awaiting it here deadlocked the
    // send: the turn waited on a model that was waiting on the turn, and the
    // chat sat on "Still working…" indefinitely.
    //
    // So it runs alongside, and its preamble rides on the NEXT message. The
    // directory and its note still appear during this turn.
    if (firstMessage && !session.ledgerDir && session.role === "default") {
      void openLedger(session, text)
        .then((p) => { if (p) session.pendingLedgerPreamble = p; })
        .catch(() => {});
    }
    fullText = withGoalPreamble(session, fullText);
    // A preamble that was not ready in time goes out with this message.
    if (session.pendingLedgerPreamble) {
      fullText = `${session.pendingLedgerPreamble}\n\n${fullText}`;
      session.pendingLedgerPreamble = undefined;
    }
    // A branch's first message carries the conversation it was cut from: the
    // branch is a fresh thread, so this is the only thing that tells the model
    // any of it happened. Consumed once — later messages are ordinary.
    if (session.branchContext) {
      const bc = session.branchContext;
      session.branchContext = undefined;
      const parts: string[] = [];
      if (bc.inline) parts.push(bc.inline);
      if (bc.path) {
        parts.push(`The full conversation up to the branch point, with command output, is in ${bc.path}. Read it when you need more than the digest above.`);
      }
      if (parts.length) {
        fullText = `${parts.join("\n\n")}\n\n---\nContinue with this next request:\n\n${fullText}`;
      }
    }
    // All composer providers route through the same OpenCodex proxy backend, so
    // switching among them (OpenRouter ↔ Vercel ↔ OpenCodex) is just a per-turn
    // model change on the same thread — no new thread needed. A new thread with
    // carryover is only required when the underlying Codex backend actually
    // differs (kept for forward-compatibility if a non-proxy provider is added).
    if (session.threadId && session.threadProvider && codexBackend(session.threadProvider) !== codexBackend(state.provider)) {
      const from = providerDisplay(session.threadProvider);
      const to = providerDisplay(state.provider);
      let carried = false;
      try {
        const carry = await invoke<string>("build_carryover", { threadId: session.threadId, maxChars: 12000 });
        if (carry && carry.trim()) {
          fullText = `${carry}\n\n---\nContinue with this next request:\n\n${fullText}`;
          carried = true;
        }
      } catch { /* fall back to a clean thread */ }
      session.threadId = null;
      session.resumed = false;
      addAutoNoteText(session, carried
        ? `↪ Switched provider ${from} → ${to}: started a new thread and carried the conversation over (codex binds a thread to one provider).`
        : `↪ Switched provider ${from} → ${to}: started a new thread (a codex thread is bound to one provider; no prior context to carry).`);
    }
    if (!session.threadId) {
      session.starting = true;
      session.threadId = await invoke<string>("start_chat", {
        args: {
          provider: state.provider,
          model,
          mode: state.mode,
          permission: state.permission,
          working_dir: session.workingDir,
          role: session.role,
        },
      });
      session.threadProvider = state.provider;
      session.starting = false;
      // Titles are stored against the THREAD, which only exists now. The name
      // was chosen before this point (placeholder, or an AI title that landed
      // while the thread was being created), so persist it here too — without
      // this a first-message title was never written and vanished on restart.
      if (session.title && session.title !== "New chat") {
        setChatTitle(session.threadId, session.title);
      }
    }
    setSessionRunning(session, true);
    await invoke("send_message", {
      args: {
        thread_id: session.threadId,
        text: fullText,
        working_dir: session.workingDir,
        model,
        provider: state.provider,
        effort,
        mode: state.mode,
        role: session.role,
        images,
      },
    });
  } catch (err) {
    session.starting = false;
    setSessionRunning(session, false);
    addError(session, String(err));
  }
}

const queueEl = document.getElementById("queue") as HTMLDivElement;
// Show the active chat's queued messages as cancelable chips above the composer.
function renderQueue(session: Session) {
  if (session.id !== state.activeSessionId) return;
  queueEl.innerHTML = "";
  queueEl.hidden = session.queue.length === 0;
  session.queue.forEach((q, i) => {
    const chip = el("div", "queue-chip");
    chip.title = "Steer message — click to edit before it's sent";
    chip.innerHTML = `<span class="qq-num">↑</span><span class="qq-text">${escapeHtml(q)}</span><button class="qq-x" title="Remove">✕</button>`;
    // Click the chip body → pull it back into the composer to edit; it'll re-queue on send.
    chip.querySelector(".qq-text")!.addEventListener("click", () => {
      session.queue.splice(i, 1);
      input.value = q;
      input.focus();
      input.dispatchEvent(new Event("input"));
      renderQueue(session);
    });
    chip.querySelector(".qq-x")!.addEventListener("click", () => { session.queue.splice(i, 1); renderQueue(session); });
    queueEl.appendChild(chip);
  });
}
// Flush the next steer/queued message. While a turn is running, send it as a
// mid-turn steer (codex accepts a new turn/start and steers); otherwise it's the
// next normal message. Called when a command completes and at turn end/select.
function drainQueue(session: Session) {
  if (session.id !== state.activeSessionId) return;
  renderQueue(session);
  if (session.starting || !session.queue.length) return;
  const next = session.queue.shift()!;
  if (session.queueTimer) { clearTimeout(session.queueTimer); session.queueTimer = undefined; }
  renderQueue(session);
  if (session.running) {
    steerNow(session, next); // inject into the running turn
  } else {
    input.value = next;
    onSend();
  }
}

// Send a steer message into the currently-running turn (codex accepts mid-turn
// input and adjusts course). Shows it as a user bubble tagged "steer".
async function steerNow(session: Session, text: string, auto = false) {
  if (!session.threadId) { input.value = text; onSend(); return; }
  session.recency = Date.now();
  // An automatic re-anchor is not the user's message: show it as a note, and
  // leave `lastText` alone so "Try again" still retries what they actually sent.
  if (auto) {
    addAutoNoteText(session, "↪ Re-sent the task to the agent after compaction.");
  } else {
    addUserMessage(session, text, [], true);
    session.lastText = text;
  }
  const steerPlan = state.auto ? autoPlan(text, session.escalation, session) : null;
  if (steerPlan) session.phase = steerPlan.phase;
  const model = steerPlan?.model ?? state.model;
  const effort = steerPlan?.effort ?? state.effort;
  try {
    await invoke("send_message", {
      args: {
        thread_id: session.threadId, text: withGoalPreamble(session, text), working_dir: session.workingDir,
        model, provider: state.provider, effort, mode: state.mode, role: session.role, images: [],
      },
    });
  } catch (e) {
    const msg = String(e);
    // codex refuses to steer a turn that is compacting ("cannot steer a compact
    // turn"). That is temporary, so hold the message and let the normal drain
    // deliver it instead of losing it to an error bar.
    if (/compact|no active turn|not steerable/i.test(msg)) {
      session.queue.unshift(text);
      renderQueue(session);
      addAutoNoteText(session, "↪ Held that message until the current step finishes — codex will not steer a turn while it is compacting.");
    } else {
      addError(session, "Steer failed: " + msg);
    }
  }
}

// Doom-loop guard: if the agent runs the SAME command many times in a row it
// may be stuck. This only ever WARNS — it never interrupts the turn. A repeated
// command is often legitimate (polling a scan, retrying a flaky host, walking a
// wordlist), and stopping the run on a guess cost more than it saved. The
// warning repeats every 4 so a genuine loop keeps being visible.
function checkDoomLoop(session: Session, command: string) {
  const sig = command.trim();
  if (!sig) return;
  if (sig === session.cmdSig) session.cmdRepeat = (session.cmdRepeat ?? 1) + 1;
  else { session.cmdSig = sig; session.cmdRepeat = 1; }
  const n = session.cmdRepeat ?? 1;
  if (n >= 4 && n % 4 === 0) {
    session.turnsEl.appendChild(el("div", "errbar warn", `⚠ The agent has run the same command ${n} times — it may be stuck in a loop.`));
    scrollToBottom();
  }
}

function setSessionRunning(session: Session, r: boolean) {
  session.running = r;
  if (r) { session.unread = false; session.cmdSig = undefined; session.cmdRepeat = 0; }
  if (r) startIdleWatch(session); else stopIdleWatch(session);
  if (r) startContextPoll(session); else stopContextPoll(session);
  if (session.id === state.activeSessionId) {
    setSendButton(r);
    // A turn starting while the reader is already at the end means they are
    // watching: follow it. If they had scrolled away to read, leave them
    // there — the button says "Live" and puts them back when they want it.
    if (r && atBottom()) setFollow(true);
    refreshJumpLabel();
  }
  if (!r) drainQueue(session);
  renderSidebar();
}
function setSendButton(r: boolean) {
  sendBtn.textContent = r ? "■" : "↑";
  sendBtn.classList.toggle("stop", r);
  sendBtn.onclick = r ? stopRun : onSend;
}
function stopRun() {
  const s = activeSession();
  if (!s) return;
  // Flip the UI first. The interrupt itself can take as long as whatever the
  // turn is blocked on, and awaiting it left the button looking stuck for the
  // duration of the thing being stopped.
  setSessionRunning(s, false);
  removeThinking(s);
  // Stop means stop: a goal that stayed armed would look stopped and then
  // send the next round the moment anything completed.
  if (s.goal?.running) endGoal(s, "stopped");
  addAutoNoteText(s, "⏹ Stopped.");
  if (s.threadId) void invoke("interrupt", { threadId: s.threadId }).catch(() => {});
  // Stop means stop: `turn/interrupt` unwinds the turn but leaves every
  // unified-exec process alive, so a backgrounded scan kept running in the
  // runtime after the UI said it had stopped.
  void killAllBgJobs(s);
}

function addUserMessage(session: Session, text: string, atts: { name: string; isImage: boolean }[] = [], steer = false) {
  session.ctxChars = (session.ctxChars ?? 0) + text.length;
  const m = el("div", "msg user");
  // Counted here rather than from the DOM: a steer is a user message in the
  // rollout but never enters `sentHistory`, so counting prompt history would
  // drift from what the backend sees.
  session.userOrdinal = (session.userOrdinal ?? 0) + 1;
  m.dataset.uord = String(session.userOrdinal);
  const bubble = el("div", "bubble" + (steer ? " steer" : ""), escapeHtml(text));
  bubble.dataset.copy = text;
  if (steer) bubble.prepend(Object.assign(el("span", "steer-tag", "↪ steer"), {}));
  if (atts.length) {
    const row = el("div", "msg-atts");
    row.innerHTML = atts.map((a) => `<span class="att-chip mini">${a.isImage ? "🖼" : "📄"} ${escapeHtml(a.name)}</span>`).join("");
    bubble.appendChild(row);
  }
  m.appendChild(bubble);
  addMsgActions(session, m, bubble, false);
  session.turnsEl.appendChild(m);
  scrollToBottom();
}

function addMsgActions(session: Session, msgEl: HTMLElement, bubble: HTMLElement, isAssistant: boolean) {
  const row = el("div", "msg-actions");
  const mk = (label: string, fn: (btn: HTMLButtonElement) => void) => {
    const b = el("button", "msg-act", label);
    b.onclick = () => fn(b);
    row.appendChild(b);
  };
  mk("⧉ Copy", (b) => copyWithFeedback(bubble.dataset.copy ?? bubble.innerText, b));
  if (isAssistant) {
    mk("↻ Try again", (b) => {
      if (!session.threadId || !session.lastText) { flash(b, "Nothing to retry"); return; }
      if (session.running || session.starting) { flash(b, "Still running…"); return; }
      regenerate(session);
    });
  } else {
    mk("✎ Edit", (b) => {
      if (!session.threadId) { flash(b, "Send first"); return; }
      if (session.running || session.starting) { flash(b, "Still running…"); return; }
      startEditMessage(session, msgEl, bubble);
    });
  }
  mk("⑃ Branch", (b) => {
    if (!session.threadId) { flash(b, "Send first"); return; }
    branchSession(session, msgEl, isAssistant, b);
  });
  if (isAssistant) {
    // Tag this answer with the turn's time window + selection so Info can pull
    // the authoritative served model/tokens from the ocx usage log.
    if (session.turnStartMs) msgEl.dataset.tstart = String(session.turnStartMs);
    msgEl.dataset.reqModel = state.model || "";
    msgEl.dataset.reqProvider = state.provider || "";
    msgEl.dataset.reqEffort = state.auto ? "auto" : (state.effort || "");
    session.lastAnswerEl = msgEl;
    mk("ⓘ Info", (b) => openAnswerInfo(msgEl, b));
  }
  msgEl.appendChild(row);
}

let openInfoEl: HTMLElement | null = null;
function closeAnswerInfo() { openInfoEl?.remove(); openInfoEl = null; }

// Show "response details" for one answer: which model actually served it
// (authoritative, from the OpenCodex usage log), provider, status, effort,
// duration and token usage. Correlated to the turn by its time window.
async function openAnswerInfo(msgEl: HTMLElement, btn: HTMLButtonElement) {
  closeAnswerInfo();
  const d = msgEl.dataset;
  const tstart = d.tstart ? Number(d.tstart) : 0;
  const tend = d.tend ? Number(d.tend) : Date.now();
  const fmtN = (n: number) => n.toLocaleString();
  const row = (k: string, v: string, hi = false) => `<div class="info-row${hi ? " hi" : ""}"><span>${k}</span><b>${escapeHtml(v)}</b></div>`;

  let recs: any[] = [];
  try { recs = await invoke<any[]>("usage_recent", { limit: 80 }); } catch { /* proxy log unreadable */ }
  // Records the proxy logged during this turn's window (small margin each side).
  const win = recs.filter((r) => {
    const ts = Number(r.timestamp || 0);
    return tstart && ts >= tstart - 4000 && ts <= tend + 4000;
  });
  const last = win[win.length - 1];
  const sum = (f: string) => win.reduce((a, r) => a + Number(r?.usage?.[f] || 0), 0);

  let body: string;
  if (last) {
    const served = last.resolvedModel || last.model || "?";
    const provider = last.provider || (served.includes("/") ? served.split("/")[0] : "?");
    const status = Number(last.status || 0);
    const durMs = Number(last.durationMs || d.durationMs || 0);
    const inTok = sum("inputTokens"), outTok = sum("outputTokens");
    const totTok = sum("totalTokens") || (inTok + outTok);
    const cached = sum("cacheReadInputTokens") || sum("cachedInputTokens");
    body =
      row("Provider", String(provider), true) +
      row("Model (served)", String(served), true) +
      (last.requestedModel && last.requestedModel !== served ? row("Requested", String(last.requestedModel)) : "") +
      row("Status", status ? `${status}${status === 200 ? " OK" : ""}` : "—") +
      (d.reqEffort ? row("Effort", d.reqEffort) : "") +
      (durMs ? row("Duration", durMs >= 1000 ? `${(durMs / 1000).toFixed(1)}s` : `${durMs} ms`) : "") +
      `<div class="info-sep">Tokens</div>` +
      row("Input", fmtN(inTok)) +
      row("Output", fmtN(outTok)) +
      (cached ? row("Cached", fmtN(cached)) : "") +
      row("Total", fmtN(totTok)) +
      `<div class="info-note">Verified from the OpenCodex proxy log — this is the model that actually answered${win.length > 1 ? `, across ${win.length} API calls this turn` : ""}.</div>`;
  } else {
    // No usage record (answer restored from an earlier session, or log cleared).
    body =
      (d.reqProvider ? row("Provider", providerDisplay(d.reqProvider), true) : "") +
      (d.reqModel ? row("Model (requested)", d.reqModel, true) : "") +
      (d.reqEffort ? row("Effort", d.reqEffort) : "") +
      `<div class="info-note">No proxy usage record for this answer — it was restored from an earlier session, or the OpenCodex log was cleared. The values above are the selection at the time it was sent.</div>`;
  }

  const pop = el("div", "info-pop");
  pop.innerHTML = `<div class="info-title">Response details</div>${body}`;
  document.body.appendChild(pop);
  openInfoEl = pop;
  // Position under the button, clamped to the viewport.
  const r = btn.getBoundingClientRect();
  const pr = pop.getBoundingClientRect();
  let top = r.bottom + 6;
  if (top + pr.height > window.innerHeight - 8) top = Math.max(8, r.top - pr.height - 6);
  let left = Math.min(r.left, window.innerWidth - pr.width - 8);
  pop.style.top = `${top}px`;
  pop.style.left = `${Math.max(8, left)}px`;
  // Dismiss on outside click / Escape / scroll.
  setTimeout(() => {
    const onDoc = (e: MouseEvent) => { if (openInfoEl && !openInfoEl.contains(e.target as Node) && e.target !== btn) { closeAnswerInfo(); cleanup(); } };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { closeAnswerInfo(); cleanup(); } };
    const onScroll = () => { closeAnswerInfo(); cleanup(); };
    const cleanup = () => { document.removeEventListener("mousedown", onDoc); document.removeEventListener("keydown", onKey); window.removeEventListener("scroll", onScroll, true); };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    window.addEventListener("scroll", onScroll, true);
  }, 0);
}

// Edit a user message in place, then resend from that point (rolls back the
// turns from here to the end so the conversation re-runs with the new prompt).
function startEditMessage(session: Session, msgEl: HTMLElement, bubble: HTMLElement) {
  const original = bubble.dataset.copy ?? bubble.innerText;
  const editor = el("div", "msg-edit");
  const ta = el("textarea", "msg-edit-area") as HTMLTextAreaElement;
  ta.value = original;
  const bar = el("div", "msg-edit-bar");
  const save = el("button", "primary", "Send") as HTMLButtonElement;
  const cancel = el("button", "ghost", "Cancel") as HTMLButtonElement;
  bar.append(cancel, save);
  editor.append(ta, bar);
  bubble.replaceWith(editor);
  ta.focus();
  ta.style.height = "auto"; ta.style.height = Math.min(ta.scrollHeight, 300) + "px";
  const restore = () => editor.replaceWith(bubble);
  cancel.onclick = restore;
  save.onclick = () => {
    const text = ta.value.trim();
    if (!text) { restore(); return; }
    editResend(session, msgEl, text);
  };
  ta.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { e.preventDefault(); restore(); }
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); save.click(); }
  });
}

function editResend(session: Session, msgEl: HTMLElement, text: string) {
  // Count user turns from this message to the end — that's how many turns to
  // roll back on the server before resubmitting the edited prompt.
  const kids = Array.from(session.turnsEl.children);
  const idx = kids.indexOf(msgEl);
  let turns = 0;
  for (let i = idx; i < kids.length; i++) {
    if ((kids[i] as HTMLElement).classList.contains("user")) turns++;
  }
  turns = Math.max(1, turns);
  // Drop everything from the edited message onward from the view.
  for (let i = kids.length - 1; i >= idx; i--) kids[i].remove();
  session.blocks.clear();
  session.lastText = text;
  session.escalation = 0;
  const plan = state.auto ? autoPlan(text, 0, session) : null;
  if (plan) session.phase = plan.phase;
  addUserMessage(session, text);
  setSessionRunning(session, true);
  invoke("regenerate", {
    args: {
      thread_id: session.threadId, text, working_dir: session.workingDir,
      model: plan?.model ?? state.model, provider: state.provider,
      effort: plan?.effort ?? state.effort, mode: state.mode, role: session.role,
      images: [], turns,
    },
  }).catch((e) => { setSessionRunning(session, false); addError(session, String(e)); });
}

function flash(btn: HTMLButtonElement, text: string) {
  const orig = btn.textContent;
  btn.textContent = text;
  setTimeout(() => { btn.textContent = orig; }, 1200);
}

async function copyWithFeedback(text: string, btn: HTMLButtonElement) {
  let ok = false;
  try {
    await navigator.clipboard.writeText(text);
    ok = true;
  } catch {
    // Fallback for webview contexts where the async clipboard is blocked.
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      ok = document.execCommand("copy");
      ta.remove();
    } catch {}
  }
  flash(btn, ok ? "✓ Copied" : "Copy failed");
}

async function regenerate(session: Session) {
  if (!session.threadId || !session.lastText || session.running || session.starting) return;
  // Remove the last assistant message (and trailing tool cards) from the view.
  const kids = Array.from(session.turnsEl.children);
  for (let i = kids.length - 1; i >= 0; i--) {
    const k = kids[i] as HTMLElement;
    k.remove();
    if (k.classList.contains("msg") && k.classList.contains("assistant")) break;
  }
  session.escalation = 0;
  const plan = state.auto ? autoPlan(session.lastText, 0, session) : null;
  if (plan) session.phase = plan.phase;
  const model = plan?.model ?? state.model;
  const effort = plan?.effort ?? state.effort;
  setSessionRunning(session, true);
  try {
    await invoke("regenerate", {
      args: {
        thread_id: session.threadId,
        text: session.lastText,
        working_dir: session.workingDir,
        model,
        provider: state.provider,
        effort,
        mode: state.mode,
        role: session.role,
        images: session.lastImages ?? [],
      },
    });
  } catch (e) {
    setSessionRunning(session, false);
    addError(session, String(e));
  }
}

async function branchSession(session: Session, msgEl: HTMLElement, isAssistant: boolean, btn?: HTMLButtonElement) {
  if (!session.threadId) return addError(session, "Send a message before branching.");
  // Which prompt is the cut point. For an answer it is the prompt that asked
  // for it, with the answer kept (`include_reply`); for a prompt it is itself,
  // and its answer is dropped — branching from a prompt means asking it again
  // differently.
  const ordinal = branchOrdinal(session, msgEl);
  if (!ordinal) {
    if (btn) flash(btn, "No branch point");
    return;
  }
  try {
    const bc = await invoke<BranchContext>("branch_context", {
      threadId: session.threadId,
      userOrdinal: ordinal,
      includeReply: isAssistant,
    });
    const ns = makeSession();
    ns.title = session.title.replace(/ \(branch\)$/, "") + " (branch)";
    ns.workingDir = session.workingDir;
    // A branch is the SAME engagement: same target, same directory, same
    // findings store. Without this the branch had no engagement at all — no
    // button, and an agent with no idea the record existed, quietly writing
    // findings nowhere. The directory is inherited rather than created, so
    // nothing is duplicated on disk.
    ns.ledgerDir = session.ledgerDir;
    ns.ledgerHostDir = session.ledgerHostDir;
    ns.ledgerFindings = session.ledgerFindings;
    ns.ledgerNotes = session.ledgerNotes;
    // It is a fresh codex thread, so it has never seen the ledger
    // instructions. They ride out with its first message, the same way a new
    // engagement's do.
    if (ns.ledgerDir && ns.ledgerFindings && ns.ledgerNotes) {
      ns.pendingLedgerPreamble = ledgerPreamble({
        dir: ns.ledgerDir,
        findings: ns.ledgerFindings,
        notes: ns.ledgerNotes,
      });
    }
    // A FRESH thread, not a codex fork. Forking copies the whole thread with no
    // way to cut it at a message, so a forked chat carried the messages below
    // the branch point as context — the thing a branch exists to avoid. The
    // context comes from the extracted file instead, and because this is an
    // ordinary new chat it runs with the current permission rather than
    // whatever sandbox the old thread was stored with.
    ns.threadId = null;
    ns.started = true;
    ns.branchContext = bc.inline || bc.path ? bc : undefined;
    // Show the conversation up to the cut and nothing after it.
    ns.turnsEl.innerHTML = "";
    for (const node of Array.from(session.turnsEl.children)) {
      const copy = node.cloneNode(true) as HTMLElement;
      // A clone carries no event listeners, so the buttons that came with it
      // are dead. Drop them and give each inherited message a working Copy;
      // the rest (Edit, Try again, Branch) act on a thread this chat does not
      // have, so they are deliberately not offered on inherited messages.
      copy.querySelectorAll(".msg-actions, .code-copy").forEach((r) => r.remove());
      // The inherited numbering belongs to the source conversation; this chat
      // numbers its own prompts from 1, so leaving it on would let a later
      // branch cut at a prompt that is not in this thread's transcript.
      delete copy.dataset.uord;
      const bubble = copy.querySelector<HTMLElement>(".bubble");
      if (copy.classList.contains("msg") && bubble) {
        const row = el("div", "msg-actions");
        const b = el("button", "msg-act", "⧉ Copy");
        b.onclick = () => copyWithFeedback(bubble.dataset.copy ?? bubble.innerText, b);
        row.appendChild(b);
        copy.appendChild(row);
      }
      ns.turnsEl.appendChild(copy);
      if (node === msgEl) break;
    }
    // The branch's own prompts start at 1: its transcript is its own, so that is
    // what a branch OF this branch has to count against.
    ns.userOrdinal = 0;
    ns.sentHistory = session.sentHistory.slice(0, ordinal);
    ns.lastText = ns.sentHistory[ns.sentHistory.length - 1] ?? session.lastText;
    ns.lastImages = [];
    state.sessions.push(ns);
    selectSession(ns.id);
    addAutoNoteText(ns, bc.path
      ? `⑃ Branched at message ${ordinal}. The conversation up to here was written to ${bc.path}${bc.compactions > 0 ? ` (including ${bc.compactions} compaction${bc.compactions > 1 ? "s" : ""} the original chat had already dropped)` : ""} — the first message you send carries it.`
      : `⑃ Branched at message ${ordinal}. No transcript was found on disk, so this chat starts without the earlier context.`);
    const dom = sessionItemEl(ns.id);
    if (dom) { dom.classList.add("item-enter"); setTimeout(() => dom.classList.remove("item-enter"), 220); }
  } catch (e) {
    addError(session, "Branch failed: " + String(e));
  }
}

// The absolute number of the prompt a branch cuts at: the clicked element's own
// tag, else the nearest tagged element above it, else the prompt before the
// first one still on screen (the view starts mid-turn, so what produced this
// answer scrolled off the top).
function branchOrdinal(session: Session, msgEl: HTMLElement): number {
  for (let node: Element | null = msgEl; node; node = node.previousElementSibling) {
    const uord = (node as HTMLElement).dataset?.uord;
    if (uord) return Number(uord) || 0;
  }
  const first = session.turnsEl.querySelector<HTMLElement>("[data-uord]");
  const n = Number(first?.dataset.uord ?? 0) - 1;
  return n > 0 ? n : 0;
}

// Show which model Auto is using. Only prints when it actually CHANGES from the
// previous turn (so it reads as a switch, not repeated noise). Memory is kept —
// switching is a per-turn model override on the same thread.
function addAutoNote(session: Session, model: string, phase?: AutoPhase) {
  if (session.autoModel === model) return; // unchanged — no note
  const first = !session.autoModel;
  // Name the phase so the recon → exploit handover (and the hand-back on new
  // surface) is legible instead of looking like an arbitrary model swap.
  const tag = phase === "exploit" ? " <span class=\"am-keep\">· exploitation</span>"
            : phase === "recon" ? " <span class=\"am-keep\">· recon &amp; confirm</span>"
            : "";
  const html = first
    ? `✦ Auto selected <b>${escapeHtml(model)}</b>${tag}`
    : `✦ Auto switched <span class="am-from">${escapeHtml(session.autoModel!)}</span> → <b>${escapeHtml(model)}</b>${tag} <span class="am-keep">· context kept</span>`;
  session.autoModel = model;
  const note = el("div", "auto-note auto-switch");
  note.innerHTML = html;
  session.turnsEl.appendChild(note);
}
function addAutoNoteText(session: Session, text: string): HTMLElement {
  const node = el("div", "auto-note", escapeHtml(text));
  session.turnsEl.appendChild(node);
  return node;
}

// A model that WRITES its tool call into the message body instead of calling
// the tool. The call never runs, so the turn stalls and the model usually
// retries the same way. Requires both halves of the syntax so an answer that
// merely discusses the shape isn't flagged; `multi_tool_use.parallel` is an
// OpenAI-internal pseudo-tool that some models hallucinate outright.
const TOOL_AS_TEXT_RE = /<function=\w+[\s\S]{0,400}?<parameter=|multi_tool_use\.parallel/;

function noteToolCallAsText(session: Session, requested?: string) {
  const name = requested || session.turnModel || "The model";
  const note = el("div", "auto-note flagged");
  note.innerHTML =
    `<b>${escapeHtml(name)}</b> wrote a tool call as text instead of calling the tool, so nothing ran. ` +
    `That model isn't following the tool protocol reliably here — try another model, or the same one on a different provider.`;
  session.turnsEl.appendChild(note);
  scrollToBottom();
}

// A turn ended with no output at all — the model declined/flagged the request.
// Name the model that flagged (authoritative served model from the ocx usage
// log, falling back to the requested model) so it's clear WHO returned nothing.
async function noteEmptyResponse(session: Session, _sinceMs: number, requested?: string) {
  // Name the model the turn actually used (what we sent = what declined). Don't
  // correlate against the usage log — it can grab a later/unrelated request.
  const name = requested || session.turnModel || "The model";

  // An empty turn and a declined turn look identical from here, and a provider
  // whose stored login needs re-authenticating produces empty turns forever.
  // Blaming the model for that sends the user off changing models while the
  // real cause sits in the credential, so the account is checked first and
  // only a healthy one earns the "it declined" reading.
  try {
    const st = await invoke<OcxAuthState>("ocx_auth_check", { provider: session.provider, repair: false });
    if (st?.needs_reauth) {
      const note = el("div", "auto-note flagged");
      note.innerHTML = `<b>${escapeHtml(name)}</b> returned nothing because your <b>${escapeHtml(session.provider)}</b> login needs re-authenticating${st.detail ? ` (${escapeHtml(st.detail)})` : ""} — the upstream rejected the stored token's refresh. This is not the model declining the request, and another model on the same provider will do the same.`;
      note.appendChild(document.createTextNode(" "));
      note.appendChild(reauthButton(session, session.provider));
      session.turnsEl.appendChild(note);
      scrollToBottom();
      return;
    }
  } catch { /* no opinion: fall through to the decline reading */ }

  const note = el("div", "auto-note flagged");
  note.innerHTML = `<b>${escapeHtml(name)}</b> returned an empty response — it declined this request. Some models refuse the offensive-security persona and reply with nothing; try a different model (or, in Auto, it will move on).`;
  session.turnsEl.appendChild(note);
  scrollToBottom();
}
// OpenCodex refuses a request when the proxy has no usable token for an
// upstream, and the message tells the user to run `ocx login <provider>`. That
// advice is wrong from inside Hacksor: the login is usually still stored (the
// proxy was holding a credential that had since been rotated or had expired),
// and in Docker mode `ocx` lives in the container, not on the user's PATH. So
// catch it, let the backend check and repair it, and say what actually happened.
const OCX_LOGIN_RE = /ocx login\s+([a-z0-9_-]+)|not logged in to\s+([a-z0-9_-]+)|\b([a-z0-9_-]+) oauth token missing/i;

interface OcxAuthState {
  provider: string;
  logged_in: boolean;
  detail: string;
  restarted: boolean;
  needs_reauth: boolean;
  account_id: string;
  proxy_version: string;
  host_version: string;
}

function noteOcxAuthError(session: Session, msg: string): boolean {
  const m = OCX_LOGIN_RE.exec(msg);
  if (!m) return false;
  const provider = (m[1] ?? m[2] ?? m[3] ?? "").toLowerCase();
  const note = el("div", "auto-note flagged");
  note.innerHTML = `OpenCodex refused the request for <b>${escapeHtml(provider)}</b> — checking the stored login…`;
  session.turnsEl.appendChild(note);
  scrollToBottom();
  (async () => {
    let st: OcxAuthState | null = null;
    try {
      st = await invoke<OcxAuthState>("ocx_auth_check", { provider, repair: true });
    } catch { /* fall through to the raw advice */ }
    if (!st) {
      note.innerHTML = `OpenCodex refused the request for <b>${escapeHtml(provider)}</b>: ${escapeHtml(msg)}`;
      return;
    }
    const skew = st.proxy_version && st.host_version && st.proxy_version !== st.host_version
      ? ` The proxy runs ocx ${escapeHtml(st.proxy_version)} while the host CLI is ${escapeHtml(st.host_version)}; both share <code>~/.opencodex</code>, and a refresh by one invalidates the other's token.`
      : "";
    if (st.needs_reauth) {
      // The credential is stored but its refresh was rejected upstream, so no
      // restart and no resend can help: saying "send it again" here is what
      // made this error repeat on every single message.
      note.innerHTML = `Your <b>${escapeHtml(provider)}</b> login needs re-authenticating${st.detail ? ` (${escapeHtml(st.detail)})` : ""}. The stored token is still there but the upstream rejected its refresh, so restarting the proxy and resending cannot fix it — the account has to be signed in again.${skew}`;
      note.appendChild(document.createTextNode(" "));
      note.appendChild(reauthButton(session, provider));
      scrollToBottom();
      return;
    }
    if (st.logged_in && st.restarted) {
      note.innerHTML = `Your <b>${escapeHtml(provider)}</b> login is still stored${st.detail ? ` (${escapeHtml(st.detail)})` : ""}, so this was not a missing login: the proxy was holding a token the upstream had stopped accepting. Restarted it — send the message again.${skew}`;
      const b = el("button", "msg-act", "↻ Resend");
      b.onclick = () => { if (session.lastText) regenerate(session); else flash(b, "Nothing to resend"); };
      note.appendChild(document.createTextNode(" "));
      note.appendChild(b);
    } else if (st.logged_in) {
      note.innerHTML = `Your <b>${escapeHtml(provider)}</b> login is still stored${st.detail ? ` (${escapeHtml(st.detail)})` : ""}, but the proxy did not come back up after the restart. Check it in the OpenCodex dashboard.${skew}`;
      note.appendChild(document.createTextNode(" "));
      note.appendChild(ocxDashboardButton());
    } else {
      note.innerHTML = `OpenCodex has no usable <b>${escapeHtml(provider)}</b> account${st.detail ? ` (${escapeHtml(st.detail)})` : ""}. Log in from the OpenCodex dashboard — <code>ocx login</code> on this machine would not reach the proxy Hacksor uses.${skew}`;
      note.appendChild(document.createTextNode(" "));
      note.appendChild(ocxDashboardButton());
    }
    scrollToBottom();
  })();
  return true;
}

/// Drive `ocx account reauth` from the chat: open the sign-in page, then take
/// the code the browser ends on. The code goes to ocx through stdin, so it
/// never lands in a process listing.
function reauthButton(session: Session, provider: string): HTMLButtonElement {
  const b = el("button", "msg-act", "↻ Sign in again");
  b.onclick = async () => {
    b.disabled = true;
    b.textContent = "Opening sign-in…";
    let url = "";
    try {
      url = await invoke<string>("ocx_reauth_start", { provider });
    } catch (err) {
      b.disabled = false;
      b.textContent = "↻ Sign in again";
      addError(session, `Could not start the ${provider} login: ${String(err)}`);
      return;
    }
    b.remove();

    const box = el("div", "reauth-box");
    const link = el("a", "reauth-link", "Open the sign-in page again") as HTMLAnchorElement;
    link.href = url;
    link.target = "_blank";
    box.appendChild(el("div", "reauth-hint", "Signed in? Paste the code — or the whole redirect URL — from the browser:"));
    box.appendChild(link);
    const row = el("div", "reauth-row");
    const field = el("input", "reauth-code") as HTMLInputElement;
    field.type = "text";
    field.placeholder = "code or redirect URL";
    field.autocomplete = "off";
    field.spellcheck = false;
    const send = el("button", "msg-act", "Finish");
    const submit = async () => {
      const code = field.value.trim();
      if (!code) { flash(send, "Paste the code first"); return; }
      send.disabled = true;
      field.disabled = true;
      send.textContent = "Checking…";
      try {
        await invoke<string>("ocx_reauth_submit", { provider, code });
        box.replaceChildren(el("div", "reauth-hint", `✓ ${provider} is signed in again and the proxy was restarted. Resend your message.`));
        // The code is short-lived and now spent; don't leave it on screen.
        field.value = "";
      } catch (err) {
        send.disabled = false;
        field.disabled = false;
        send.textContent = "Finish";
        addError(session, `${provider} re-authentication failed: ${String(err)}`);
      }
    };
    send.onclick = submit;
    field.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); void submit(); } };
    row.appendChild(field);
    row.appendChild(send);
    box.appendChild(row);
    (b.parentElement ?? session.turnsEl).appendChild(box);
    field.focus();
    scrollToBottom();
  };
  return b;
}

function ocxDashboardButton(): HTMLButtonElement {
  const b = el("button", "msg-act", "⚙ Open OpenCodex");
  b.onclick = () => { invoke("open_opencodex_setup").catch(() => {}); };
  return b;
}

interface SessionLedger {
  dir: string; host_dir: string; findings: string; notes: string; report: string; created: boolean;
}

// The target a session is about, decided by the model.
//
// This used to take a host out of the prompt and fall back to its opening
// words, which named a directory `hey-how-are-u` after a greeting. Whether a
// message names a target at all is a judgement, so the model makes it and may
// answer "nothing here", in which case no directory is created.
async function targetForSession(session: Session, text: string): Promise<string> {
  try {
    // Bounded: this is a convenience, not a prerequisite. If the model is slow
    // or the proxy is still coming up, give up and let the next message try
    // again rather than leaving a request outstanding forever.
    const name = await Promise.race([
      invoke<string>("suggest_target", {
        args: { provider: state.provider, model: session.turnModel || state.model, text },
      }),
      new Promise<string>((r) => setTimeout(() => r(""), 25_000)),
    ]);
    return (name || "").trim();
  } catch {
    return "";
  }
}

// Give a NEW session an engagement directory, and tell the agent to use it.
//
// Why this exists: the context window compacts, and when it does the agent
// loses the map of what it established, what it ruled out and what it was
// about to try — so it repeats dead ends or invents continuity it does not
// have. A directory on disk does not compact. The first message carries the
// paths and the capture rules; everything after that is the agent keeping its
// own record current.
//
// Only sessions started from now on get one. A chat restored from before has
// no ledgerDir, receives no injection, and behaves exactly as it always did.
/// The engagement instructions injected into a thread that has a ledger.
///
/// Shared because a BRANCH is a fresh codex thread: it inherits the
/// engagement directory but knows nothing about it until it is told, and a
/// branch that silently stops recording findings is worse than no branch.
function ledgerPreamble(l: { dir: string; findings: string; notes: string }): string {
  return [
    "<engagement_ledger>",
    `This session's engagement directory is ${l.dir}. It is the record of this`,
    "engagement and it outlives your context window, which WILL compact and take",
    "the rest with it. Keep it current as you work, not at the end.",
    "",
    `- Findings: \`hacksor-findings add --file ${l.findings} -t "<title>" -s <severity> --cvss <n> -u <url> -d "<what>" -e "<evidence>"\`, the moment one is confirmed.`,
    `- The report is generated from that store: \`hacksor-findings report --file ${l.findings} -o ${l.dir}/deliverables/report.md\`. Regenerate it whenever you add or change a finding, so the deliverable is never behind the work.`,
    `- ${l.notes}: rewrite "Current state" as it changes, and append to "Open leads" and "Ruled out". A negative with its boundary is as valuable as a finding: it is what stops the next pass from re-running a dead end.`,
    `- Evidence goes under ${l.dir}/artifacts/<workstream>/ (one directory per workstream: recon, a host, a PoC, a decompile). Anything that must not ship goes to ${l.dir}/_quarantine_not_in_delivery/.`,
    `- Anything you create on the target (accounts, uploads, webhooks, registrations) is appended to ${l.dir}/RESIDUAL_STATE.md when you create it.`,
    "",
    "If you have lost the thread — after a compaction, or on resume — READ the notes",
    "file first and continue from its Current state rather than guessing or starting over.",
    "</engagement_ledger>",
  ].join("\n");
}

async function openLedger(session: Session, firstPrompt: string): Promise<string> {
  if (session.ledgerDir) return "";
  try {
    const target = await targetForSession(session, firstPrompt);
    // No target named: a greeting or a general question is not an engagement,
    // and it must not leave a directory behind.
    if (!target) return "";
    const l = await invoke<SessionLedger>("ledger_init", {
      workingDir: session.workingDir,
      target,
    });
    if (!l?.dir) return "";
    session.ledgerDir = l.dir;
    session.ledgerHostDir = l.host_dir;
    session.ledgerFindings = l.findings;
    session.ledgerNotes = l.notes;
    persistOpenChats();
    const note = addAutoNoteText(session, l.created
      ? `📁 Engagement directory: ${l.host_dir}`
      : `📁 Continuing the existing engagement: ${l.host_dir}`);
    // The note names the directory, so it may as well open it.
    if (note) {
      note.classList.add("clickable");
      note.title = "Open findings, report and artifacts";
      note.addEventListener("click", () => void openEngagement());
    }
    return ledgerPreamble(l);
  } catch {
    return ""; // the engagement proceeds without a ledger rather than failing
  }
}

// Keep the context meter honest while a turn runs.
//
// The meter is driven by thread/tokenUsage/updated, which the OpenCodex proxy
// never forwards: the percentage froze at whatever the transcript said when
// the chat was opened and sat there for the rest of the session. codex does
// record real usage in the rollout, so read it from there instead.
//
// Polled rather than pushed because there is nothing to subscribe to, and
// stopped the moment the turn ends — this exists to track a number that moves
// during a turn.
function startContextPoll(session: Session) {
  if (session.ctxPoll) return;
  const tick = async () => {
    if (!session.running || !session.threadId) { stopContextPoll(session); return; }
    try {
      const n = await invoke<number | null>("context_tokens", { threadId: session.threadId });
      if (n && n > 0 && n !== session.ctxUsed) {
        session.ctxUsed = n;
        persistOpenChats();
        if (session.id === state.activeSessionId) renderContextMeter(session);
      }
    } catch { /* the meter is advisory; a failed read changes nothing */ }
  };
  session.ctxPoll = window.setInterval(tick, 8_000);
  void tick();
}

function stopContextPoll(session: Session) {
  if (session.ctxPoll) { clearInterval(session.ctxPoll); session.ctxPoll = undefined; }
  // One last read: the final usage record lands as the turn finishes.
  if (session.threadId) {
    void invoke<number | null>("context_tokens", { threadId: session.threadId })
      .then((n) => {
        if (n && n > 0) {
          session.ctxUsed = n;
          persistOpenChats();
          if (session.id === state.activeSessionId) renderContextMeter(session);
        }
      })
      .catch(() => {});
  }
}

// Re-attach a chat to its engagement directory when the record has lost it.
//
// The directory is stored with the chat now, but chats that predate that are
// left pointing at nothing: the findings and the report sit on disk with no
// way back to them. The preamble sent at the start of an engagement names the
// path, so the thread's own rollout can be read for it.
//
// Advisory and quiet: a chat with no engagement, or one whose directory has
// since been moved, simply keeps no button.
async function recoverLedger(session: Session) {
  if (session.ledgerDir || session.ledgerHostDir || !session.threadId) return;
  if (session.ledgerRecovered) return;
  session.ledgerRecovered = true;
  try {
    const l = await invoke<SessionLedger | null>("ledger_recover", { threadId: session.threadId });
    if (!l?.dir) return;
    session.ledgerDir = l.dir;
    session.ledgerHostDir = l.host_dir;
    session.ledgerFindings = l.findings;
    session.ledgerNotes = l.notes;
    persistOpenChats();
    if (session === activeSession()) updateChips();
  } catch { /* the chat is fine without it */ }
}

// Move a session onto a different engagement directory, because the chat
// asked for it.
//
// The user says "record this under ~/sec/acme instead"; the agent answers with
// the engagement-directory marker; this repoints the session at it. The marker
// is the SAME line openLedger writes when it creates one, so there is one
// spelling of "the engagement directory is X" for both the UI and the agent to
// use, and nothing new for the model to remember.
//
// The directory is adopted, not reset: switching back to an engagement from
// last week keeps every finding and note already in it.
const ENGAGEMENT_MARK = /^\s*(?:📁\s*)?Engagement directory:\s*(\S.*?)\s*$/mu;

async function switchLedgerFromMessage(session: Session, text: string) {
  const asked = text.match(ENGAGEMENT_MARK)?.[1]?.replace(/[`*]/g, "").trim();
  if (!asked) return;
  // The agent quoting our own note back — in a summary, or when it just
  // confirms where it is working — must not be read as a request to move.
  if (asked === session.ledgerHostDir || asked === session.ledgerDir) return;
  try {
    const l = await invoke<SessionLedger>("ledger_use", {
      workingDir: session.workingDir,
      dir: asked,
    });
    if (!l?.dir || l.host_dir === session.ledgerHostDir) return;
    session.ledgerDir = l.dir;
    session.ledgerHostDir = l.host_dir;
    session.ledgerFindings = l.findings;
    session.ledgerNotes = l.notes;
    // The agent knows the directory it named; it does NOT know the paths
    // inside it or the capture rules for them. Re-state them on the next
    // message — which also writes the new path into the rollout, so a reopened
    // chat recovers the engagement it moved TO and not the one it left.
    session.pendingLedgerPreamble = ledgerPreamble({
      dir: l.dir, findings: l.findings, notes: l.notes,
    });
    persistOpenChats();
    if (session === activeSession()) updateChips();
    const note = addAutoNoteText(session, l.created
      ? `📁 Engagement moved to ${l.host_dir}`
      : `📁 Engagement switched to ${l.host_dir}`);
    if (note) {
      note.classList.add("clickable");
      note.title = "Open findings, report and artifacts";
      note.addEventListener("click", () => void openEngagement());
    }
  } catch (e) {
    // A path that cannot be used is the user's to fix, so say so plainly
    // instead of leaving the panel pointing at the old directory in silence.
    addError(session, `Could not use that engagement directory: ${String(e)}`);
  }
}

// Name a new chat from its first message.
//
// Keeping the raw prompt made every row a wall of the same opening sentence,
// and a long one was unreadable truncated. Runs in parallel with the turn (the
// title depends on the request, not the answer) so the row settles within a
// second or two, and it is strictly advisory: any failure, or a title the user
// has already changed by hand, leaves the placeholder alone.
async function nameChat(session: Session, text: string) {
  const placeholder = session.title;
  try {
    const suggested = await invoke<string>("suggest_title", {
      args: { provider: state.provider, model: session.turnModel || state.model, text },
    });
    if (!suggested.trim()) return;
    // Do not fight the user: if they renamed the chat while this was in
    // flight, or moved on, keep what is there.
    if (session.title !== placeholder) return;
    session.title = uniqueTitle(suggested, session.threadId, session.id);
    setChatTitle(session.threadId, session.title);
    renderSidebar();
  } catch { /* keep the placeholder */ }
}

// Show how full the model's context is, so compaction stops being a surprise.
//
// codex compacts when the conversation approaches the model's window and
// replaces the earlier turns with a summary. Before this the only signal was
// the chat quietly losing its own history mid-engagement. The chip turns amber
// as the threshold nears and red once compaction is imminent.
// Lock scrolling only when the greeting is genuinely all there is.
//
// The old CSS matched an `.empty` anywhere inside the visible session, so a
// greeting node left beside real content disabled the scrollbar for the whole
// conversation — you had to click through chats until one happened to be
// clean. Requiring it to be the ONLY child makes a stray node harmless, and
// computing it here means the default is always "scrolling works".
function syncScrollLock() {
  const host = activeSession()?.turnsEl;
  const onlyGreeting = !!host && host.children.length === 1 && host.firstElementChild?.classList.contains("empty") === true;
  scrollEl.classList.toggle("no-scroll", onlyGreeting);
}

// What the chip knows, from codex when it reports and from the transcript when
// it does not.
//
// `thread/tokenUsage/updated` never arrives on some provider paths (the
// OpenCodex proxy does not relay it), which left the meter reading 0% for a
// whole engagement. Characters/4 is a rough but honest stand-in, and the real
// figure takes over the moment codex sends one.
function contextUsage(session: Session | undefined): { used: number; win: number; exact: boolean } {
  if (!session) return { used: 0, win: 0, exact: false };
  const modelWin = state.models.find((m) => m.id === (session.model || state.model))?.context_length ?? 0;
  const used = session.ctxUsed || Math.round((session.ctxChars ?? 0) / 4);
  // `ctxWindow` is what codex reported, and it is authoritative — until it
  // contradicts itself. A figure left over from a smaller window (a model
  // switch, or a reading taken before the model list was known) makes the chip
  // read 100% while the breakdown behind it says 6%, because the breakdown is
  // computed later against the model's real window. When the reported window
  // cannot hold what is already in the conversation, it is the stale number.
  let win = session.ctxWindow || modelWin || 0;
  if (modelWin > win && used > win) win = modelWin;
  return { used, win, exact: !!session.ctxUsed };
}

// Rough size of one completed item, for the context estimate. Walks the few
// fields that actually carry text rather than stringifying the whole item,
// which would count ids and metadata as conversation.
function addCtxChars(session: Session, item: Record<string, unknown> | undefined) {
  if (!item) return;
  let n = 0;
  for (const k of ["text", "content", "command", "output", "summary", "aggregated_output"]) {
    const v = item[k];
    if (typeof v === "string") n += v.length;
    else if (Array.isArray(v)) for (const p of v) if (typeof p === "string") n += p.length;
  }
  if (!n) return;
  session.ctxChars = (session.ctxChars ?? 0) + n;
  if (session.id === state.activeSessionId) renderContextMeter(session);
  persistOpenChats();
}

function renderContextMeter(session: Session | undefined) {
  if (!session) { ctxChip.hidden = true; return; }
  const { used, win } = contextUsage(session);
  // Nothing sent yet: there is no context to report, and "0 / 1000k · 0%" is
  // noise on an empty chat. The chip appears with the first message.
  if (!used || !win) {
    ctxChip.hidden = true;
    return;
  }
  ctxChip.hidden = false;
  const pct = Math.min(100, Math.round((used / win) * 100));
  ctxChip.textContent = `${pct}%`;
  ctxChip.classList.toggle("idle", used === 0);
  // codex compacts at a fraction of the window, so "near" starts before 100.
  ctxChip.classList.toggle("warn", pct >= 75 && pct < 90);
  ctxChip.classList.toggle("hot", pct >= 90);
  ctxChip.title = "Context used";
}

// The numbers behind the percentage. The chip has room for one figure, but
// "how much is left" and "when does it compact" are the questions it raises.
function openContextMenu() {
  const session = activeSession();
  const { used, win, exact } = contextUsage(session);
  if (!used || !win) return; // nothing to report on an empty chat
  const k = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
  const panel = el("div", "menu-list ctx-menu");
  if (!win) {
    panel.innerHTML = `<div class="cm-row"><span>Context</span><b>unknown</b></div>`;
  } else {
    const pct = Math.min(100, Math.round((used / win) * 100));
    panel.innerHTML =
      `<div class="cm-row"><span>Used</span><b>${k(used)} / ${k(win)} · ${pct}%</b></div>` +
      `<div class="cm-row"><span>Left</span><b>${k(Math.max(0, win - used))}</b></div>` +
      (exact ? "" : `<div class="cm-row"><span>Source</span><b>estimate</b></div>`) +
      (pct >= 90 ? `<div class="cm-note">Compaction imminent.</div>` : "");
  }
  popup(ctxChip, panel);
}

ctxChip.addEventListener("click", openContextMenu);

// ---------------------------------------------------------------- find in chat

// Find text inside the open conversation (Cmd/Ctrl+F).
//
// The transcript is the engagement record and it gets long: scrolling for a
// host, a parameter or a finding is how most of it gets re-read. Browser find
// cannot help, because a restored chat renders only its tail and the rest is
// fetched on demand, so this searches what is rendered and says so when more
// exists above.
let findBar: HTMLElement | null = null;
let findHits: HTMLElement[] = [];
let findAt = -1;

function clearFindHits() {
  for (const el of document.querySelectorAll(".search-hit")) {
    const parent = el.parentNode;
    if (!parent) continue;
    parent.replaceChild(document.createTextNode(el.textContent ?? ""), el);
    parent.normalize();
  }
  findHits = [];
  findAt = -1;
}

// Wrap every match in the live transcript. Walks text nodes so the existing
// markup (code blocks, links, highlighting) survives untouched.
function markFindHits(term: string): HTMLElement[] {
  clearFindHits();
  const host = activeSession()?.turnsEl;
  if (!host || term.trim().length < 2) return [];
  const needle = term.toLowerCase();
  const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) =>
      n.nodeValue && n.nodeValue.toLowerCase().includes(needle) && n.parentElement?.tagName !== "SCRIPT"
        ? NodeFilter.FILTER_ACCEPT
        : NodeFilter.FILTER_REJECT,
  });
  const texts: Text[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) texts.push(n as Text);
  const out: HTMLElement[] = [];
  for (const node of texts) {
    const value = node.nodeValue ?? "";
    const frag = document.createDocumentFragment();
    let i = 0;
    for (;;) {
      const at = value.toLowerCase().indexOf(needle, i);
      if (at < 0) break;
      if (at > i) frag.appendChild(document.createTextNode(value.slice(i, at)));
      const mark = el("span", "search-hit", escapeHtml(value.slice(at, at + term.length)));
      frag.appendChild(mark);
      out.push(mark);
      i = at + term.length;
    }
    if (i < value.length) frag.appendChild(document.createTextNode(value.slice(i)));
    node.parentNode?.replaceChild(frag, node);
  }
  return out;
}

function gotoFindHit(delta: number, countEl: HTMLElement) {
  if (!findHits.length) { countEl.textContent = "0/0"; return; }
  findHits[findAt]?.classList.remove("current");
  findAt = (findAt + delta + findHits.length) % findHits.length;
  const hit = findHits[findAt];
  hit.classList.add("current");
  // Scrolling to a hit must not re-arm follow mode (see the scroll handler).
  stickToBottom = false;
  jumpBtn.hidden = false;
  hit.scrollIntoView({ block: "center" });
  programmaticTop = scrollEl.scrollTop;
  countEl.textContent = `${findAt + 1}/${findHits.length}`;
}

function openFindBar() {
  const session = activeSession();
  if (!session) return;
  if (findBar) { (findBar.querySelector("input") as HTMLInputElement)?.select(); return; }
  const bar = el("div", "chat-find");
  bar.innerHTML =
    `<input type="search" placeholder="Find in chat" spellcheck="false" />` +
    `<span class="cf-count">0/0</span>` +
    `<button class="cf-prev" title="Previous (Shift+Enter)">↑</button>` +
    `<button class="cf-next" title="Next (Enter)">↓</button>` +
    `<button class="cf-close" title="Close (Esc)">✕</button>`;
  (document.querySelector(".main") ?? document.body).appendChild(bar);
  findBar = bar;
  const input = bar.querySelector("input") as HTMLInputElement;
  const count = bar.querySelector(".cf-count") as HTMLElement;
  const close = () => { clearFindHits(); bar.remove(); findBar = null; };
  const run = () => {
    findHits = markFindHits(input.value);
    findAt = -1;
    if (findHits.length) gotoFindHit(1, count);
    else count.textContent = input.value.trim().length < 2 ? "0/0" : "none";
  };
  input.addEventListener("input", () => run());
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); gotoFindHit(e.shiftKey ? -1 : 1, count); }
    if (e.key === "Escape") { e.preventDefault(); close(); }
  });
  bar.querySelector(".cf-next")!.addEventListener("click", () => gotoFindHit(1, count));
  bar.querySelector(".cf-prev")!.addEventListener("click", () => gotoFindHit(-1, count));
  bar.querySelector(".cf-close")!.addEventListener("click", close);
  input.focus();
}

function modelSupportsVision(id: string): boolean {
  const m = state.models.find((x) => x.id === id);
  // Unknown models: assume capable (don't reroute) — only reroute when we know
  // the selected model lacks vision.
  return m ? m.supports_vision : true;
}

function addVerdictBadge(session: Session, v: { verdict: string; reason: string }) {
  if (!v || v.verdict === "unknown") return;
  const cls = v.verdict === "ok" ? "ok" : v.verdict === "partial" ? "partial" : "fail";
  const icon = v.verdict === "ok" ? "✓" : v.verdict === "partial" ? "~" : "✗";
  const reason = v.reason ? " · " + escapeHtml(v.reason) : "";
  session.turnsEl.appendChild(el("div", "verdict " + cls, `${icon} ${v.verdict}${reason}`));
  scrollToBottom();
}

// Smart Auto loop: after a turn, a lightweight verifier judges the outcome; on
// fail/partial (and under the cap) escalate effort-then-model and continue the
// SAME thread with the failure reason (no destructive re-run). Auto-only.
/// Returns true if it escalated (and therefore already sent another turn).
async function maybeEscalate(session: Session, answer: string | undefined | null): Promise<boolean> {
  if (!session.auto || !session.lastText || !answer) return false;
  if (session.escalation >= ESCALATE_CAP) return false;
  let v: { verdict: string; reason: string };
  try {
    v = await invoke("verify_turn", {
      args: { provider: session.provider, model: verifierModel(), task: session.lastText, answer },
    });
  } catch {
    return false;
  }
  addVerdictBadge(session, v);
  if ((v.verdict === "fail" || v.verdict === "partial") && session.escalation < ESCALATE_CAP) {
    session.escalation++;
    await escalateContinue(session, v.reason || v.verdict);
    return true;
  }
  return false;
}

// Decide which half of the pipeline runs NEXT, from what the engagement has
// established rather than from how the user phrased anything. Runs after the
// turn, so it costs no send latency, and only moves the phase on a clear
// verdict — "unknown" (no key, error, junk reply) leaves it exactly where it is.
async function maybePhaseHandover(session: Session, answer: string | undefined | null) {
  if (!session.auto || !session.lastText || !answer) return;
  // Only meaningful when this provider actually carries both halves; otherwise
  // Auto is on the generic family router and the phase decides nothing.
  if (!pipelineModel("recon") || !pipelineModel("exploit")) return;
  const current = autoPhase(session);
  let v: { phase: string; reason: string };
  try {
    v = await invoke("judge_phase", {
      args: {
        provider: session.provider,
        model: judgeModel(),
        phase: current,
        task: session.lastText,
        answer,
      },
    });
  } catch {
    return;
  }
  if (v.phase !== "recon" && v.phase !== "exploit") return; // unknown ⇒ keep
  if (v.phase === current) return;
  session.phase = v.phase as AutoPhase;
  const next = pipelineModel(session.phase);
  const label = session.phase === "exploit" ? "exploitation" : "recon &amp; confirm";
  const arrow = session.phase === "exploit" ? "⇒" : "⇐";
  const why = v.reason ? ` <span class="am-keep">· ${escapeHtml(v.reason)}</span>` : "";
  const note = el("div", "auto-note auto-switch");
  note.innerHTML =
    `${arrow} Handover → <b>${label}</b>${next ? ` (${escapeHtml(next)})` : ""} on the next message${why}`;
  session.turnsEl.appendChild(note);
  scrollToBottom();
}

// Post-turn Auto housekeeping. The phase judge is skipped when the turn already
// escalated: that sends a follow-up on the SAME task, so re-routing mid-retry
// would swap the model out from under an attempt still in progress.
// ---- Goal mode -------------------------------------------------------------
//
// `/goal <what you want>` starts a session working toward one objective and
// keeps it working: every time a turn ends without the goal being met, the next
// one is sent automatically.
//
// Why this exists: a model ends its turn when it has something presentable,
// which on a long engagement is far short of done — one finding, a short list,
// a question about what to look at next. The persona argues against that;
// goal mode removes the opportunity. The turn boundary stops being a stopping
// point.
//
// The agent ends the goal itself, by saying so in plain text:
//   GOAL ACHIEVED  — met, with what proves it
//   GOAL IMPOSSIBLE — every remaining route is closed, with the boundary
//   GOAL BLOCKED   — it needs a decision only the user can make
// Nothing else ends it but the cap, or the user pressing Stop. A claim of
// achieved or impossible is challenged once against the verifier when one is
// configured, because the first claim of "done" is often the easy one.
type GoalState = {
  text: string;
  /// Continuations sent so far. 0 means the opening message is still running.
  turns: number;
  max: number;
  running: boolean;
  /// Pushbacks spent on a premature "achieved"/"impossible", capped.
  challenges: number;
  /// Turns sent on uncharged because they only recorded a finding and stopped.
  shallow?: number;
  done?: "achieved" | "impossible" | "input" | "stopped" | "cap";
  detail?: string;
};

// High enough that it is not what ends a real engagement, low enough to bound
// a runaway. Reaching it stops and offers more rather than deciding for you.
const GOAL_MAX_TURNS = 40;
const GOAL_MAX_CHALLENGES = 2;
// How many times a goal will send a report-only turn back for depth without
// charging it a round. Past this the turn counts, so a model that answers every
// nudge with one more finding still ends.
const GOAL_MAX_SHALLOW_ROUNDS = 8;

const GOAL_MARKERS: { kind: "achieved" | "impossible" | "input"; re: RegExp }[] = [
  // Anchored to the start of a line, so the same words inside a sentence
  // ("the goal is impossible to achieve without credentials") do not end a run.
  // Leading markdown, quoting and emoji are allowed because models add them.
  { kind: "achieved", re: /^[\s>*_`#✅☑️✔️]*GOAL[\s:：—–-]+ACHIEVED\b[\s:.—–-]*(.*)$/im },
  { kind: "impossible", re: /^[\s>*_`#⛔🚫❌]*GOAL[\s:：—–-]+IMPOSSIBLE\b[\s:.—–-]*(.*)$/im },
  { kind: "input", re: /^[\s>*_`#❓❔🛑]*GOAL[\s:：—–-]+BLOCKED\b[\s:.—–-]*(.*)$/im },
];

function goalMarker(text: string) {
  for (const m of GOAL_MARKERS) {
    const hit = text.match(m.re);
    if (hit) {
      // A bolded marker leaves its closing `**` on the front of the detail.
      const detail = (hit[1] || "").replace(/^[*_`\s:.\u2014\u2013-]+/, "").trim();
      return { kind: m.kind, detail: detail.slice(0, 300) };
    }
  }
  return null;
}

/// The instructions that ride out with the goal's opening message.
function goalPreamble(goal: string, max: number): string {
  return [
    "<goal_mode>",
    `GOAL: ${goal}`,
    "",
    "You are in goal mode. You keep working until this goal is met. The end of a",
    "turn is not a stopping point: if the goal is not met, you will simply be told",
    "to continue, so there is nothing to gain by stopping to report progress or to",
    "ask which direction to take. Decide, and keep going.",
    "",
    "While working toward it:",
    "- Pick the highest-value next action yourself, every time. Never ask which lead to follow.",
    "- A confirmed finding is progress toward the goal, not the goal. Record it and KEEP WORKING",
    "  in the same turn: finding one bug is not a reason to hand back. Go deeper on the surface",
    "  that produced it — its siblings, its parameters, its auth path — and chain it toward the",
    "  goal before you move on. Ending a turn to announce a single finding wastes a round.",
    "- A dead end is information. Record the boundary that closed it and take the next route.",
    "- Long-running work (a scan, a fuzz, a crawl) is started and worked around, not waited on idly.",
    "- Keep the engagement directory current as you go; it is what survives a compaction.",
    "",
    "End the goal by writing ONE of these as its own line, exactly:",
    "- `GOAL ACHIEVED — <what proves it>` when the goal is genuinely met, with evidence.",
    "- `GOAL IMPOSSIBLE — <the boundary that closes every remaining route>` when there is",
    "  nothing left to try. Not 'this is hard' or 'this would take a while' — closed.",
    "- `GOAL BLOCKED — <the single question>` when you need a decision only the operator can",
    "  make: a credential, an authorization, a scope call, or an action that would be",
    "  destructive or affect a real person. Use this sparingly; it costs them a round trip.",
    "",
    "Write none of those and you will be sent on to the next round. A claim of ACHIEVED or",
    `IMPOSSIBLE may be challenged once, so make sure it holds. The run stops after ${max}`,
    "rounds whatever happens.",
    "</goal_mode>",
  ].join("\n");
}

const goalBar = document.getElementById("goalbar") as HTMLDivElement;

function renderGoalBar(session: Session | undefined) {
  if (!session || session.id !== state.activeSessionId) return;
  const g = session.goal;
  if (!g) { goalBar.hidden = true; goalBar.innerHTML = ""; return; }
  goalBar.hidden = false;
  const label = g.running
    ? `Round ${g.turns + 1} of ${g.max}`
    : ({
        achieved: "Achieved",
        impossible: "Not possible",
        input: "Waiting on you",
        stopped: "Stopped",
        cap: `Stopped at ${g.max} rounds`,
      }[g.done || "stopped"]);
  goalBar.className = `goalbar${g.running ? " live" : ` done ${g.done || "stopped"}`}`;
  goalBar.innerHTML =
    `<span class="g-icon">◎</span>` +
    `<span class="g-text" title="${escapeHtml(g.text)}">${escapeHtml(g.text)}</span>` +
    `<span class="g-state">${escapeHtml(label)}</span>` +
    (g.running
      ? `<button class="g-btn" data-a="stop">Stop</button>`
      : `<button class="g-btn" data-a="resume">Resume</button><button class="g-btn" data-a="clear">✕</button>`);
}

goalBar.addEventListener("click", (ev) => {
  const b = (ev.target as HTMLElement).closest(".g-btn") as HTMLElement | null;
  const session = activeSession();
  if (!b || !session?.goal) return;
  if (b.dataset.a === "stop") {
    endGoal(session, "stopped");
  } else if (b.dataset.a === "clear") {
    session.goal = undefined;
    persistOpenChats();
    renderGoalBar(session);
  } else if (b.dataset.a === "resume") {
    resumeGoal(session);
  }
});

/// Prepend a pending goal's instructions to an outgoing message, if any.
///
/// Both send paths go through this: a goal set while the composer is idle
/// rides out with that message, and one set while a turn is running rides out
/// with the steer that carries it.
function withGoalPreamble(session: Session, body: string): string {
  const g = session.pendingGoal;
  if (!g) return body;
  session.pendingGoal = undefined;
  return `${startGoal(session, g)}\n\n${body}`;
}

/// Give a finished goal more rounds.
///
/// The round count restarts, so the cap means the same thing every time it is
/// offered rather than the second run getting whatever was left of the first.
function resumeGoal(session: Session) {
  const g = session.goal;
  if (!g || g.running) return;
  g.running = true;
  g.turns = 0;
  g.challenges = 0;
  g.done = undefined;
  persistOpenChats();
  renderGoalBar(session);
  updateChips();
  addAutoNoteText(session, `\u25ce Resuming the goal for up to ${g.max} more rounds.`);
  void goalContinue(session, goalNudge(g.text, null));
}

/// Put the command in the composer rather than opening a dialog for it.
///
/// Typing the objective is the whole interaction, the composer is already the
/// place for typing, and it leaves `/goal` in front of the user so the next
/// one does not need the menu at all.
function promptForGoal() {
  input.value = "/goal ";
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
  input.dispatchEvent(new Event("input"));
}

/// Start a goal. Returns the preamble to send with the user's message.
function startGoal(session: Session, goal: string): string {
  session.goal = { text: goal, turns: 0, max: GOAL_MAX_TURNS, running: true, challenges: 0 };
  persistOpenChats();
  renderGoalBar(session);
  return goalPreamble(goal, GOAL_MAX_TURNS);
}

function endGoal(session: Session, done: GoalState["done"], detail?: string) {
  const g = session.goal;
  if (!g) return;
  g.running = false;
  g.done = done;
  g.detail = detail;
  persistOpenChats();
  renderGoalBar(session);
  const line = {
    achieved: "◎ Goal achieved",
    impossible: "◎ Goal not reachable",
    input: "◎ Goal paused — the agent needs your decision",
    stopped: "◎ Goal stopped",
    cap: `◎ Goal stopped after ${g.max} rounds — Resume for more`,
  }[done || "stopped"];
  addAutoNoteText(session, detail ? `${line}: ${detail}` : line);
}

/// Decide what happens after a turn that ran under an active goal.
async function goalStep(session: Session, answer: string | undefined | null) {
  const g = session.goal;
  if (!g?.running) return;
  const text = (answer || "").trim();
  // The marker is looked for in the final message first, then across every
  // message of the turn: a model that declares the goal met and then adds a
  // closing remark (or a note about cleanup) puts the marker somewhere other
  // than `lastAgentMessage`, and missing it meant the goal ran on past the
  // point it was already achieved. None of the text Hacksor itself sends ever
  // starts a line with the marker, so widening this does not make it fire on
  // the instructions being quoted back.
  const turnText = (session.turnAgentText || "").trim();
  const hit = (text ? goalMarker(text) : null) ?? (turnText ? goalMarker(turnText) : null);

  if (hit?.kind === "input") { endGoal(session, "input", hit.detail); return; }

  if (hit) {
    // "Done" on the first attempt is the claim most worth testing, and the
    // verifier is a different model looking only at the goal and the result.
    // No verifier configured (no key for this provider) means the claim is
    // taken at face value rather than the feature not working.
    if (g.challenges < GOAL_MAX_CHALLENGES) {
      const v = await goalVerdict(session, text);
      if (v && (v.verdict === "fail" || v.verdict === "partial")) {
        g.challenges++;
        g.turns++;
        persistOpenChats();
        renderGoalBar(session);
        addAutoNoteText(session, `◎ Checked that claim: ${v.reason || v.verdict}. Pushing back.`);
        await goalContinue(session, goalPushback(g.text, hit.kind, v.reason));
        return;
      }
    }
    endGoal(session, hit.kind, hit.detail);
    return;
  }

  // A turn that recorded findings and then stopped is bookkeeping, not a round
  // of work: the model treats writing a finding up as a natural place to hand
  // back, and every one of those used to spend a round out of the budget. The
  // budget is there to bound real rounds, so these are sent on uncharged and
  // told to go deeper instead. Bounded, so a model that only ever reports
  // cannot keep this up forever.
  const findings = session.turnFindings ?? 0;
  const worked = session.turnCommands ?? 0;
  const reportedAndStopped = findings > 0 && worked <= findings;
  if (reportedAndStopped && (g.shallow ?? 0) < GOAL_MAX_SHALLOW_ROUNDS) {
    g.shallow = (g.shallow ?? 0) + 1;
    persistOpenChats();
    renderGoalBar(session);
    addAutoNoteText(
      session,
      `◎ That turn recorded ${findings} finding${findings === 1 ? "" : "s"} and stopped — going deeper on the same surface instead of spending a round.`,
    );
    await goalContinue(session, goalDepthNudge(g.text, findings));
    return;
  }

  if (g.turns + 1 >= g.max) { endGoal(session, "cap"); return; }
  g.turns++;
  persistOpenChats();
  renderGoalBar(session);
  await goalContinue(session, goalNudge(g.text, text));
}

/// Ask the verifier whether the goal is really met. Null when there is none.
async function goalVerdict(session: Session, answer: string) {
  try {
    const v = await invoke<{ verdict: string; reason: string }>("verify_turn", {
      args: {
        provider: session.provider,
        model: verifierModel(),
        task: `GOAL: ${session.goal?.text || ""}\n\nThe agent claims this goal is finished. Judge ONLY whether the goal itself is met with concrete evidence.`,
        answer,
      },
    });
    return v.verdict === "unknown" ? null : v;
  } catch {
    return null;
  }
}

function goalNudge(goal: string, lastAnswer: string | null): string {
  const ended = lastAnswer && lastAnswer.length < 1200
    ? "That turn ended without the goal being met and without anything that needs my input."
    : "That turn ended without the goal being met.";
  return [
    `GOAL (unchanged): ${goal}`,
    "",
    `${ended} Continue now — this is round-after-round work, not a check-in.`,
    "",
    "- Take the highest-value untested surface or the strongest open lead and work it.",
    "- Do not summarise what you have done, do not restate the plan, do not ask which direction to take.",
    "- Record findings, boundaries and residual state in the engagement directory as you go.",
    "",
    "End the goal only with `GOAL ACHIEVED — <proof>`, `GOAL IMPOSSIBLE — <the closed boundary>`,",
    "or `GOAL BLOCKED — <the one question only I can answer>`. Otherwise keep working.",
  ].join("\n");
}

/// Sent when a turn recorded a finding and stopped. The point is depth on the
/// surface that just produced something, not a fresh survey: a finding is
/// evidence that the surface is weak, and the next bug is usually next to it.
function goalDepthNudge(goal: string, findings: number): string {
  return [
    `GOAL (unchanged): ${goal}`,
    "",
    `You recorded ${findings === 1 ? "a finding" : `${findings} findings`} and ended the turn. Recording is not a stopping`,
    "point — it is a side effect of working. Keep going now, in the same turn-length of effort.",
    "",
    "- Go DEEPER on the surface that just produced it before you move anywhere else.",
    "  One finding on an endpoint means that endpoint, its siblings, its parameters and",
    "  its auth path are all worth testing. Exhaust it.",
    "- Chain it: what does this finding give you access to that you did not have before?",
    "  Escalate it toward the goal rather than filing it and starting over somewhere else.",
    "- Only when that surface is genuinely exhausted, take the next highest-value one.",
    "- Do not summarise, do not restate the plan, do not ask which lead to follow.",
    "",
    "End the goal only with `GOAL ACHIEVED — <proof>`, `GOAL IMPOSSIBLE — <the closed boundary>`,",
    "or `GOAL BLOCKED — <the one question only I can answer>`. Otherwise keep working.",
  ].join("\n");
}

function goalPushback(goal: string, kind: "achieved" | "impossible", reason: string): string {
  const head = kind === "achieved"
    ? "You reported the goal as achieved, but that does not hold up on review"
    : "You reported the goal as impossible, but that does not hold up on review";
  return [
    `GOAL (unchanged): ${goal}`,
    "",
    `${head}: ${reason || "the evidence does not demonstrate it"}.`,
    "",
    kind === "achieved"
      ? "Close the gap: demonstrate the goal end to end with evidence, or keep working until you can."
      : "Try a route you have not tried. A boundary you met once with one technique is not a closed boundary — change the technique, the vector, the role, or the asset.",
    "",
    "Do not repeat the same claim without new evidence behind it.",
  ].join("\n");
}

/// Send the next round of a goal on the same thread.
async function goalContinue(session: Session, text: string) {
  if (!session.threadId) { endGoal(session, "stopped"); return; }
  const plan = session.auto ? autoPlan(session.goal?.text || "", session.escalation, session) : null;
  const model = plan?.model ?? session.model ?? state.model;
  const effort = plan?.effort ?? session.effort ?? state.effort;
  if (plan) session.autoModel = plan.model;
  const note = el("div", "auto-note");
  note.innerHTML = `◎ <b>Goal</b> · round ${(session.goal?.turns ?? 0) + 1} of ${session.goal?.max ?? GOAL_MAX_TURNS} <span class="am-keep">· continuing, context kept</span>`;
  session.turnsEl.appendChild(note);
  scrollToBottom();
  setSessionRunning(session, true);
  try {
    await invoke("send_message", {
      args: {
        thread_id: session.threadId,
        text,
        working_dir: session.workingDir,
        model,
        provider: session.provider,
        effort,
        mode: session.mode,
        role: session.role,
        images: [],
      },
    });
  } catch (e) {
    setSessionRunning(session, false);
    addError(session, String(e));
    endGoal(session, "stopped");
  }
}

async function afterTurn(session: Session, answer: string | undefined | null) {
  // A goal owns what happens after a turn: it sends the next round itself, and
  // letting the Auto escalator also decide would mean two continuations racing
  // on one thread.
  if (session.goal?.running) { await goalStep(session, answer); return; }
  const escalated = await maybeEscalate(session, answer);
  if (!escalated) await maybePhaseHandover(session, answer);
}

async function escalateContinue(session: Session, reason: string) {
  if (!session.threadId) return;
  const plan = autoPlan(session.lastText || "", session.escalation, session);
  session.autoModel = plan.model; // keep the switch tracker in sync
  const note = el("div", "auto-note escalate");
  note.innerHTML = `↑ Escalating → <b>${escapeHtml(plan.model)}</b> · ${escapeHtml(plan.effort)} <span class="am-keep">· continuing same task, context kept</span>`;
  session.turnsEl.appendChild(note);
  scrollToBottom();
  const nudge =
    `Your previous attempt did not fully accomplish the task (assessment: ${reason}). ` +
    `Continue on the SAME task with more reasoning budget and finish it. Build on the progress already made; ` +
    `do not repeat completed steps. If you were blocked, try a different technique.`;
  setSessionRunning(session, true);
  try {
    await invoke("send_message", {
      args: {
        thread_id: session.threadId,
        text: nudge,
        working_dir: session.workingDir,
        model: plan.model,
        provider: session.provider,
        effort: plan.effort,
        mode: session.mode,
        role: session.role,
        images: [],
      },
    });
  } catch (e) {
    setSessionRunning(session, false);
    addError(session, String(e));
  }
}
function addError(session: Session | undefined, msg: string) {
  // An OpenCodex auth refusal reaches the UI through several paths (the turn
  // error event, a rejected send, a failed start). Classify here so every one
  // of them gets the repair instead of the raw `ocx login` advice.
  if (session && noteOcxAuthError(session, msg)) return;
  (session?.turnsEl ?? turnsHost).appendChild(el("div", "errbar", escapeHtml(msg)));
  scrollToBottom();
}
// Auto-scroll only while the user is parked at the bottom (see stickToBottom,
// set from the scroll listener near scrollEl). If they scroll up to read during
// a live turn, we stop yanking them down; the "↓ Latest" button jumps back.
function scrollToBottom(force = false) {
  if (!force && !stickToBottom) return;
  const target = scrollEl.scrollHeight - scrollEl.clientHeight;
  // Only flag+move when it actually changes position; a no-op assignment fires
  // no scroll event, which would otherwise leave the flag set and swallow the
  // user's next real scroll.
  if (Math.abs(scrollEl.scrollTop - target) > 1) {
    scrollEl.scrollTop = scrollEl.scrollHeight;
    programmaticTop = scrollEl.scrollTop; // where WE put it (see the handler)
  }
  lastScrollTop = scrollEl.scrollTop;
  jumpBtn.hidden = true;
}

// ---------------------------------------------------------------- item blocks

function ensureThinking(session: Session) {
  // Only skip if an *assistant* block already exists — the user's own message
  // (.msg.user) must not suppress the indicator.
  if (session.thinkingEl || session.turnsEl.querySelector(".msg:not(.user),.card,.plan")) return;
  const e = el("div", "thinking-live", "Thinking");
  session.turnsEl.appendChild(e);
  session.thinkingEl = e;
  // A live elapsed counter turns the pre-token wait into motion + information
  // instead of a frozen spinner.
  const t0 = Date.now();
  session.thinkTimer = window.setInterval(() => {
    const s = Math.round((Date.now() - t0) / 1000);
    e.textContent = s >= 1 ? `Thinking… ${s}s` : "Thinking";
  }, 500);
  scrollToBottom();
}
function removeThinking(session: Session) {
  if (session.thinkTimer) { clearInterval(session.thinkTimer); session.thinkTimer = undefined; }
  if (session.thinkingEl) { session.thinkingEl.remove(); session.thinkingEl = undefined; }
}

// A running turn may go silent for a long time — a slow scan, a long think
// between tool calls, a provider stalling. Without a signal that looks like
// motion, that is indistinguishable from a hung app. After this much quiet,
// show an animated heartbeat with how long the silence has lasted.
const IDLE_HINT_MS = 2500;

/// Any event for this thread means the turn is alive: reset the clock and drop
/// the heartbeat (so it never ends up stranded above later output).
function markActivity(session: Session) {
  session.lastActivityMs = Date.now();
  if (session.idleEl) { session.idleEl.remove(); session.idleEl = undefined; }
}

function startIdleWatch(session: Session) {
  stopIdleWatch(session);
  session.lastActivityMs = Date.now();
  session.idleTimer = window.setInterval(() => {
    if (!session.running) return stopIdleWatch(session);
    // The pre-first-token "Thinking… Ns" indicator already owns this gap.
    if (session.thinkingEl) return;
    const quiet = Date.now() - (session.lastActivityMs ?? Date.now());
    if (quiet < IDLE_HINT_MS) return;
    if (!session.idleEl) {
      const e = el("div", "still-working");
      e.innerHTML = `<span class="dots" aria-hidden="true"><i></i><i></i><i></i></span><span class="sw-text"></span>`;
      e.setAttribute("role", "status");
      session.turnsEl.appendChild(e);
      session.idleEl = e;
      scrollToBottom();
    }
    const t = session.idleEl.querySelector(".sw-text") as HTMLElement | null;
    if (t) t.textContent = `Still working… ${Math.round(quiet / 1000)}s since the last update`;
  }, 500);
}

function stopIdleWatch(session: Session) {
  if (session.idleTimer) { clearInterval(session.idleTimer); session.idleTimer = undefined; }
  if (session.idleEl) { session.idleEl.remove(); session.idleEl = undefined; }
}

// Fold any still-expanded live reasoning card into a "Thought for Ns" summary.
function collapseReasoning(session: Session) {
  session.turnsEl.querySelectorAll(".card.reasoning:not(.collapsed)").forEach((c) => {
    c.classList.add("collapsed");
    const t0 = Number((c as HTMLElement).dataset.t0 || 0);
    const lbl = c.querySelector(".label") as HTMLElement | null;
    // Restored history has no real duration, so just label it "Thoughts".
    if (lbl) lbl.textContent = historyRestoring ? "Thoughts" : (t0 ? `Thought for ${Math.max(1, Math.round((Date.now() - t0) / 1000))}s` : "Thoughts");
  });
}

function ensureBlock(session: Session, id: string, kind: string): ItemBlock {
  removeThinking(session);
  let b = session.blocks.get(id);
  if (b) return b;
  b = createBlock(session, kind);
  session.blocks.set(id, b);
  // Which prompt this block belongs to. Every block carries it, not just the
  // user messages: a tool-heavy turn can fill the whole rendered tail, so an
  // answer often has NO prompt above it on screen (measured on this machine:
  // 2 of the 8 most recent chats render no prompt at all in their last 60
  // items). Walking up for one found nothing and Branch refused with "no
  // branch point". The counter is the off-screen prompt count until the first
  // visible prompt arrives, which is exactly the prompt those items came from.
  if ((session.userOrdinal ?? 0) > 0) b.root.dataset.uord = String(session.userOrdinal);
  session.turnsEl.appendChild(b.root);
  if (kind === "agentMessage") {
    // The model has switched from thinking to answering: fold any live reasoning
    // card into a "Thought for Ns" summary (click the head to re-expand).
    collapseReasoning(session);
    const bubble = b.root.querySelector(".bubble") as HTMLElement;
    if (bubble) addMsgActions(session, b.root, bubble, true);
  }
  scrollToBottom();
  return b;
}

// Full, untrimmed text for a tool card whose <pre> is capped for performance.
// The inline view is bounded so the DOM stays fast; "Open full output" and the
// drawer still get everything.
const fullOutput = new WeakMap<HTMLElement, string>();

function toolCard(icon: string, label: string, extraCls = "") {
  const card = el("div", `card ${extraCls}`.trim());
  const head = el("div", "head",
    `<span class="icon">${icon}</span><span class="label">${escapeHtml(label)}</span><span class="status"></span><button class="card-expand" title="Open full output">⤢</button>`);
  const body = el("div", "body");
  const pre = el("pre");
  body.appendChild(pre);
  card.append(head, body);
  const labelEl = head.querySelector(".label") as HTMLElement;
  head.addEventListener("click", (e) => {
    if ((e.target as HTMLElement).closest(".card-expand")) return;
    card.classList.toggle("collapsed");
  });
  head.querySelector(".card-expand")!.addEventListener("click", (e) => {
    e.stopPropagation();
    openToolDrawer(icon, labelEl.textContent || label, fullOutput.get(pre) ?? pre.textContent ?? "", card);
  });
  return { card, pre, label: labelEl, status: head.querySelector(".status") as HTMLElement };
}

// Right-side drawer showing one tool's full output, larger and copyable.
// Which tool card the drawer is currently showing, so it can step between
// runs. HackerAI's panel has a transport for re-watching what its agent did;
// this is the same idea reduced to what hacksor actually stores — the tool
// runs of this conversation, in order, with a way back to the newest.
let drawerCard: HTMLElement | null = null;

function drawerCards(): HTMLElement[] {
  const session = activeSession();
  if (!session) return [];
  return [...session.turnsEl.querySelectorAll<HTMLElement>(".card")]
    .filter((c) => c.querySelector("pre"));
}

function showDrawerCard(card: HTMLElement) {
  const pre = card.querySelector("pre") as HTMLElement | null;
  // Stepping onto a subagent with the transport must show the WORKER, the same
  // as clicking it would. Otherwise prev/next quietly drops you into the raw
  // stdout buffer of a card that looks like it should show a conversation.
  const sa = card.classList.contains("subagent") ? subagentOf.get(card) : undefined;
  if (sa && pre) { void openSubagentDrawer(sa, pre, card); return; }
  const icon = card.querySelector(".head .icon")?.textContent ?? "❯";
  const label = card.querySelector(".head .label")?.textContent ?? "output";
  openToolDrawer(icon, label, (pre && fullOutput.get(pre)) ?? pre?.textContent ?? "", card);
}

function refreshDrawerTransport() {
  const foot = document.getElementById("td-foot") as HTMLElement;
  const pos = document.getElementById("td-pos") as HTMLElement;
  const live = document.getElementById("td-live") as HTMLElement;
  const prev = document.getElementById("td-prev") as HTMLButtonElement;
  const next = document.getElementById("td-next") as HTMLButtonElement;
  const cards = drawerCards();
  const i = drawerCard ? cards.indexOf(drawerCard) : -1;
  // Only worth a transport when there is more than one run to move between.
  foot.hidden = cards.length < 2 || i < 0;
  if (foot.hidden) return;
  pos.textContent = `${i + 1} of ${cards.length}`;
  prev.disabled = i <= 0;
  next.disabled = i >= cards.length - 1;
  // "Jump to live" means the newest run, and only matters when you are not on
  // it — the same promise HackerAI's button makes.
  live.hidden = i >= cards.length - 1;
  live.classList.toggle("running", !!activeSession()?.running);
}

function openToolDrawer(icon: string, title: string, content: string, card?: HTMLElement) {
  // Moving to another run stops following the previous one. openSubagentDrawer
  // re-arms after calling this.
  stopSubagentFollow();
  buildDrawerOpen = false; // a tool output, not the live build log (the caller re-sets it)
  drawerCard = card ?? null;
  const drawer = document.getElementById("tooldrawer") as HTMLElement;
  (document.getElementById("td-icon") as HTMLElement).textContent = icon;
  (document.getElementById("td-title") as HTMLElement).textContent = title;
  document.getElementById("td-tool")?.classList.remove("expanded");
  document.getElementById("td-icon")?.setAttribute("aria-expanded", "false");
  // The drawer is where a large JSON actually gets read, so highlight it here
  // too. Anything that is not JSON stays plain text, by outputLang's design.
  paintCode(document.getElementById("td-body") as HTMLElement, content, outputLang(content));
  drawer.hidden = false;
  document.getElementById("app")!.classList.add("drawer-open");
  refreshDrawerTransport();
}
function closeToolDrawer() {
  stopSubagentFollow();
  buildDrawerOpen = false;
  (document.getElementById("tooldrawer") as HTMLElement).hidden = true;
  document.getElementById("app")!.classList.remove("drawer-open");
}

// ChatGPT-style smooth reveal: incoming deltas (which arrive in bursts, coupled
// to network/provider cadence) fill `received`; a requestAnimationFrame pump
// drains a proportional slice each frame and repaints at most once per frame.
// This decouples display from arrival so bursts read as fluid typing, and it
// replaces the per-delta full-markdown re-render that caused flicker and jank.
// True only while renderHistory replays a restored transcript, so those blocks
// paint instantly instead of animating dozens of old messages.
let historyRestoring = false;

function makeSmoothReveal(paint: (text: string) => void, scroll = true, onDone?: () => void) {
  let received = "";
  let shown = 0;
  let raf = 0;
  let lastPaint = 0;
  // `paint` re-renders the WHOLE text every call — for a message that means
  // marked + highlight.js + KaTeX over the entire answer, then a full innerHTML
  // swap. Running that once per frame costs O(length) at 60fps and saturates
  // the main thread as the answer grows, which is what made scrolling, chat
  // switching and the rest of the UI unresponsive mid-engagement. ~11 repaints
  // a second still reads as live typing and costs a fraction as much.
  const PAINT_MS = 90;
  // Reveal enough per paint to drain whatever is buffered in about this long,
  // instead of a fixed chars-per-frame rate. The old 22 char/frame ceiling meant
  // a 30 KB answer needed ~23s to finish appearing — long enough to look stuck,
  // then to dump in one go when it finally caught up.
  // Drain the backlog over about this long. A thought that arrives in one
  // buffered chunk (providers that never stream reasoning deltas) otherwise
  // lands in ~600ms, which reads as a pop rather than as thinking; stretching
  // it makes a late arrival look like the live case.
  const DRAIN_MS = 1100;
  const frame = (now: number) => {
    raf = 0;
    const backlog = received.length - shown;
    if (backlog > 0 && now - lastPaint >= PAINT_MS) {
      const step = Math.max(3, Math.ceil(backlog * (PAINT_MS / DRAIN_MS)));
      shown = Math.min(received.length, shown + step);
      lastPaint = now;
      paint(received.slice(0, shown));
      if (scroll) scrollToBottom();
    }
    if (shown < received.length) raf = requestAnimationFrame(frame);
    else onDone?.();
  };
  const kick = () => { if (!raf) raf = requestAnimationFrame(frame); };
  const snap = () => {
    shown = received.length;
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    paint(received);
    if (scroll) scrollToBottom();
    onDone?.();
  };
  return {
    push(s: string) { received += s; kick(); return received; },
    // Finalize. History restore paints instantly. Every LIVE reply — whether it
    // streamed deltas or arrived as one buffered chunk — is animated to the end
    // by the pump (kick), so it never snaps/pops the remaining text.
    finish(full: string) {
      received = full;
      if (historyRestoring) snap();
      else kick();
    },
  };
}

// How much streamed command output the DOM keeps (chars), and how much is kept
// when it overflows. Generous enough that ordinary runs never trim.
const CMD_OUTPUT_DOM_MAX = 240_000;
const CMD_OUTPUT_DOM_KEEP = 160_000;

// Re-render a finished message through the FULL pipeline (syntax highlighting,
// mermaid, code-block actions). The markdown source is already on the element
// as `dataset.copy`, so nothing extra has to be retained.
function upgradeHighlightNow(bubble: HTMLElement): boolean {
  const md = bubble.dataset.copy;
  if (!md) return true;
  // Never replace DOM the user is selecting in. Swapping innerHTML under a live
  // range makes the browser re-anchor it onto the new nodes, which looked like
  // text selecting itself. Leave the message as it is.
  const sel = window.getSelection();
  if (sel && !sel.isCollapsed && sel.anchorNode && bubble.contains(sel.anchorNode)) return false;
  bubble.innerHTML = renderMd(md);
  enhanceMermaid(bubble);
  enhanceCodeBlocks(bubble);
  return true;
}

// Restored messages are upgraded up front, by the restore that created them,
// rather than lazily as they scroll into view. Deferring it put a full marked +
// highlight.js + KaTeX render (up to 270ms for one message) on the scroll path,
// and pacing those one per frame still stalled every frame in a row, so
// scrolling up through a restored chat felt blocked. It also meant messages
// changed height under the reader (a mermaid fence becomes an SVG), which is
// what made scrolling up snap back.
//
// The cost is bounded by upgrading only the messages nearest where the reader
// is put: the tail for an ordinary restore, the head when they expanded the
// earlier history and were sent to the top. Anything past that stays on the
// cheap render — in a transcript long enough to reach the cap, those messages
// are hundreds of messages away from the reader.
const RESTORE_HIGHLIGHT_CAP = 60;
const restoredPending: HTMLElement[] = [];

function flushRestoredHighlights(fromTop: boolean) {
  const picked = fromTop
    ? restoredPending.slice(0, RESTORE_HIGHLIGHT_CAP)
    : restoredPending.slice(-RESTORE_HIGHLIGHT_CAP);
  restoredPending.length = 0;
  for (const bubble of picked) upgradeHighlightNow(bubble);
}

// ---- background jobs: processes that outlive the turn that started them ----
//
// Unified exec hands the model a PTY it can leave running and come back to, so
// `item/completed` can arrive with status `inProgress` and a live `processId`.
// Nothing used to distinguish that from a command the turn was still streaming:
// both read "running…", and after the turn ended the card sat there claiming to
// run with no way to tell whether anything was still happening or to stop it.

const bgJobsBar = document.getElementById("bgjobs") as HTMLDivElement;

function bgJobsOf(session: Session): Map<string, BgJob> {
  if (!session.bgJobs) session.bgJobs = new Map();
  return session.bgJobs;
}

/// Turn a finished-but-still-running command card into a background job card.
function markBackground(session: Session, card: HTMLElement, status: HTMLElement, item: any) {
  const pid: string | undefined = item.processId ? String(item.processId) : undefined;
  const key = pid ?? String(item.id ?? "");
  if (!key) return;

  status.textContent = "background";
  status.className = "status bg";
  card.classList.add("bg-live");

  const jobs = bgJobsOf(session);
  const existing = jobs.get(key);
  if (existing) { existing.card = card; renderBgJobs(session); return; }
  jobs.set(key, { key, processId: pid, command: item.command || "", startedMs: Date.now(), card });

  // Named inside the card too: the strip says how many are running, the card
  // says which command it was. The kill is only offered when codex named the
  // process, because that id is the only thing terminate can address.
  if (!card.querySelector(".bg-note")) {
    const note = el("div", "bg-note");
    note.innerHTML =
      `<span class="bg-dot"></span>` +
      `<span class="bg-msg">Still running in the background${pid ? ` · process ${escapeHtml(pid)}` : ""}</span>`;
    if (pid) {
      const kill = el("button", "bg-kill", "⏹ Stop");
      kill.onclick = (e) => { e.stopPropagation(); void killBgJob(session, key); };
      note.appendChild(kill);
    }
    card.appendChild(note);
  }
  renderBgJobs(session);
}

/// Drop a job once its process is gone, whether it exited or was killed.
function clearBackground(session: Session, processId: string | undefined, card?: HTMLElement) {
  const jobs = session.bgJobs;
  if (!jobs?.size && !card) return;
  // A completed item identifies its job by process id when there is one, but
  // the card is what the non-id case has to match on.
  let key: string | undefined = processId ? String(processId) : undefined;
  if ((!key || !jobs?.has(key)) && card) {
    for (const [k, job] of jobs ?? []) if (job.card === card) { key = k; break; }
  }
  const host = card ?? (key ? jobs?.get(key)?.card : undefined);
  if (host) {
    host.classList.remove("bg-live");
    host.querySelector(".bg-note")?.remove();
  }
  if (key) jobs?.delete(key);
  renderBgJobs(session);
}

/// Ask codex to kill one job. Best effort: `command/exec/terminate` addresses
/// processes by the id codex reported, and a job it never named cannot be
/// stopped from here at all — the UI says so rather than pretending.
async function killBgJob(session: Session, key: string) {
  const job = session.bgJobs?.get(key);
  if (!job || job.killing) return;
  if (!job.processId) {
    addAutoNoteText(session, "⚠ That job has no process id from codex, so it cannot be stopped from here.");
    return;
  }
  job.killing = true;
  const msg = job.card.querySelector(".bg-msg");
  if (msg) msg.textContent = "Stopping…";
  renderBgJobs(session);
  try {
    await invoke("terminate_process", { processId: job.processId });
  } catch (e) {
    job.killing = false;
    if (msg) msg.textContent = `Still running in the background · process ${job.processId}`;
    addError(session, `Could not stop that background job (process ${job.processId}): ${String(e)}`);
    renderBgJobs(session);
    return;
  }
  addAutoNoteText(session, `⏹ Stopped background job: ${job.command || job.processId}`);
  clearBackground(session, job.processId, job.card);
}

/// Terminate every live job of a session. Used by Stop, and reported once
/// rather than once per process. What could not be stopped is named, so a
/// scan still running in the runtime is never silently left behind.
async function killAllBgJobs(session: Session) {
  const jobs = [...(session.bgJobs?.values() ?? [])];
  if (!jobs.length) return;
  let stopped = 0;
  const left: string[] = [];
  for (const job of jobs) {
    if (!job.processId) { left.push(job.command || job.key); continue; }
    try {
      await invoke("terminate_process", { processId: job.processId });
      stopped++;
      clearBackground(session, job.processId, job.card);
    } catch {
      left.push(`${job.command || job.processId} (process ${job.processId})`);
    }
  }
  if (stopped) addAutoNoteText(session, `⏹ Stopped ${stopped} background job${stopped === 1 ? "" : "s"}.`);
  if (left.length) {
    addAutoNoteText(
      session,
      `⚠ ${left.length} background job${left.length === 1 ? "" : "s"} could not be stopped and may still be running: ${left.join(", ")}`,
    );
  }
  renderBgJobs(session);
}

// Keeps the elapsed time honest once the turn is over and no events arrive.
let bgJobsTick = 0;

function renderBgJobs(session: Session | undefined) {
  if (!session || session.id !== state.activeSessionId) return;
  const jobs = [...(session.bgJobs?.values() ?? [])];
  if (!jobs.length) {
    bgJobsBar.hidden = true;
    bgJobsBar.innerHTML = "";
    if (bgJobsTick) { clearInterval(bgJobsTick); bgJobsTick = 0; }
    return;
  }
  if (!bgJobsTick) bgJobsTick = window.setInterval(() => renderBgJobs(activeSession()), 1000);
  bgJobsBar.hidden = false;
  const one = jobs.length === 1 ? jobs[0] : undefined;
  const label = one
    ? `${one.command.slice(0, 80) || one.processId || one.key}${one.killing ? " · stopping…" : ""}`
    : `${jobs.length} background jobs running`;
  bgJobsBar.className = "bgjobs live";
  bgJobsBar.innerHTML =
    `<span class="bg-icon">⏵</span>` +
    `<span class="bg-text" title="${escapeHtml(jobs.map((j) => j.command || j.processId || j.key).join("\n"))}">${escapeHtml(label)}</span>` +
    `<span class="bg-age">${Math.max(1, Math.round((Date.now() - Math.min(...jobs.map((j) => j.startedMs))) / 1000))}s</span>` +
    `<button class="bg-btn" id="bgjobs-stop">⏹ Stop ${jobs.length > 1 ? "all" : ""}</button>`;
  const btn = bgJobsBar.querySelector("#bgjobs-stop") as HTMLButtonElement | null;
  if (btn) btn.onclick = () => void killAllBgJobs(session);
}

// A finding the agent just recorded, pulled out of the `hacksor-findings add`
// it ran. Severity and title are the two things worth seeing at a glance while
// scrolling an engagement; the rest stays in the ledger and the report.
interface ParsedFinding { title: string; severity: string; cvss: string; url: string; }
// ---- subagent runs, surfaced in the conversation that started them -------
//
// A worker is a STEP inside this chat, not a chat of its own, so it belongs
// here rather than in the sidebar: one fan-out of 40 subdomains would otherwise
// add 40 rows and bury the conversation that launched them. The card says what
// was delegated; opening it shows Hacksor's computer on that worker — its live
// output while it runs, its own transcript once it has finished.
type SubagentRun = { mode: "run" | "map"; role: string; task: string };
// What each subagent card represents, so the drawer transport and the card
// itself open the same view rather than two different ones.
const subagentOf = new WeakMap<HTMLElement, SubagentRun>();

function parseSubagent(cmd: string): SubagentRun | null {
  const m = cmd.match(/\bhacksor-subagent\s+(?:[^\s]+\s+)*?(run|map)\b/);
  if (!m) return null;
  const grab = (flag: string): string => {
    const g = cmd.match(new RegExp(`${flag}\\s+(?:"([^"]*)"|'([^']*)'|(\\S+))`));
    return g ? (g[1] ?? g[2] ?? g[3] ?? "") : "";
  };
  let task = grab("--task");
  if (!task) {
    // `run` takes its task as the last positional, which the agent quotes.
    const quoted = [...cmd.matchAll(/"([^"]{10,})"|'([^']{10,})'/g)].map((x) => x[1] ?? x[2]);
    task = quoted[quoted.length - 1] ?? "";
  }
  return { mode: m[1] as "run" | "map", role: grab("--role") || "task", task: task.trim() };
}

// `codex exec` prints this line on start, so the worker's own transcript is
// findable once the run is over. Without it we can still show the live output.
function workerThreadId(buffer: string): string | null {
  const m = buffer.match(/session id:\s*([0-9a-fA-F-]{36})/);
  return m ? m[1] : null;
}

/// Flatten a worker's rollout into readable text for the drawer's <pre>.
function workerTranscriptText(items: any[]): string {
  const out: string[] = [];
  for (const it of items) {
    const t = it?.type;
    if (t === "agentMessage" && it.text) out.push(`\u25b8 worker\n${it.text}\n`);
    else if (t === "reasoning" && it.text) out.push(`\u2217 thinking\n${it.text}\n`);
    else if (t === "commandExecution" && it.command) {
      const code = it.exitCode ?? "";
      out.push(`\u276f ${it.command}${code === "" ? "" : `   (exit ${code})`}`);
      const o = (it.aggregatedOutput ?? "").trim();
      if (o) out.push(o.length > 4000 ? o.slice(0, 4000) + "\n… truncated …" : o);
      out.push("");
    }
  }
  return out.join("\n").trim();
}

// The worker view FOLLOWS the run. A subagent takes minutes, and a snapshot
// meant closing and re-opening the panel to see what it had done since — which
// is the one thing you want from a panel watching an agent work.
let subagentFollow = 0;

function stopSubagentFollow() {
  if (subagentFollow) { clearInterval(subagentFollow); subagentFollow = 0; }
}

/// Open Hacksor's computer on one subagent run, and keep it current.
async function openSubagentDrawer(info: SubagentRun, pre: HTMLElement, card: HTMLElement) {
  const label = info.task ? info.task.slice(0, 70) : info.mode;
  const title = `subagent · ${info.role} — ${label}`;
  const body = () => document.getElementById("td-body") as HTMLElement;
  stopSubagentFollow();
  openToolDrawer("\u2726", title,
                 (fullOutput.get(pre) ?? pre.textContent ?? "") || "(starting the worker…)", card);

  // Keep the scroll pinned to the end only while the reader is already there,
  // so following does not yank them out of something they are reading.
  let lastText = "";
  const paint = (text: string) => {
    if (!text || text === lastText) return;
    const el2 = body();
    const atEnd = el2.scrollHeight - el2.scrollTop - el2.clientHeight < 40;
    el2.textContent = text;
    lastText = text;
    if (atEnd) el2.scrollTop = el2.scrollHeight;
  };

  const tick = async () => {
    // The drawer may have moved to another card, or been closed.
    if (drawerCard !== card || (document.getElementById("tooldrawer") as HTMLElement).hidden) {
      stopSubagentFollow();
      return;
    }
    const live = fullOutput.get(pre) ?? pre.textContent ?? "";
    const tid = workerThreadId(live);
    if (tid) {
      try {
        const tr = await invoke<Transcript>("read_transcript", { threadId: tid, limit: TRANSCRIPT_CAP });
        const text = workerTranscriptText(tr.items ?? []);
        if (text) {
          // Still running: say so, so an unfinished run is not mistaken for a
          // short one that simply stopped talking.
          const running = card.querySelector(".status")?.classList.contains("running");
          paint(text + (running ? "\n\n…the worker is still going." : ""));
          return;
        }
      } catch {
        // The rollout may not exist yet; fall through to the live output.
      }
    }
    paint(live || "(starting the worker…)");
  };

  await tick();
  // Poll rather than subscribe: the worker is a separate codex process writing
  // its own rollout, so there is no event stream of ours to listen to. Stops
  // as soon as the worker is done and the panel has caught up.
  subagentFollow = window.setInterval(() => {
    const running = card.querySelector(".status")?.classList.contains("running");
    void tick().then(() => { if (!running) stopSubagentFollow(); });
  }, 1500);
}

/// Turn a plain command card into a subagent card.
function markSubagentCard(card: HTMLElement, pre: HTMLElement, label: HTMLElement,
                          info: SubagentRun, command: string) {
  if (card.classList.contains("subagent")) return;
  card.classList.add("subagent");
  subagentOf.set(card, info);
  const head = card.querySelector(".head") as HTMLElement;
  (head.querySelector(".icon") as HTMLElement).textContent = "\u2726";
  label.textContent = info.task || command;
  label.title = command;
  const role = el("span", "sa-role", escapeHtml(info.mode === "map" ? `${info.role} ×n` : info.role));
  head.insertBefore(role, head.querySelector(".status"));
  const open = el("button", "sa-open", "open");
  open.title = "Open this subagent in Hacksor's computer";
  open.addEventListener("click", (e) => { e.stopPropagation(); void openSubagentDrawer(info, pre, card); });
  head.insertBefore(open, head.querySelector(".status"));
  // The ⤢ button opens the worker too, not the raw stdout buffer.
  const expand = head.querySelector(".card-expand") as HTMLElement | null;
  if (expand) {
    const fresh = expand.cloneNode(true) as HTMLElement;  // drop the stock handler
    expand.replaceWith(fresh);
    fresh.addEventListener("click", (e) => { e.stopPropagation(); void openSubagentDrawer(info, pre, card); });
  }
}

function parseFindingAdd(cmd: string): ParsedFinding | null {
  if (!/\bhacksor-findings\b[\s\S]*\badd\b/.test(cmd)) return null;
  // Values may be quoted (single or double) or bare.
  const grab = (flags: string[]): string => {
    for (const f of flags) {
      const re = new RegExp(`${f}\\s+(?:"([^"]*)"|'([^']*)'|(\\S+))`);
      const m = cmd.match(re);
      if (m) return (m[1] ?? m[2] ?? m[3] ?? "").trim();
    }
    return "";
  };
  const title = grab(["-t", "--title"]);
  if (!title) return null;
  return {
    title,
    severity: grab(["-s", "--severity"]).toLowerCase(),
    cvss: grab(["--cvss"]),
    url: grab(["-u", "--url"]),
  };
}

function createBlock(session: Session, kind: string): ItemBlock {
  if (kind === "agentMessage") {
    const m = el("div", "msg assistant");
    const bubble = el("div", "bubble");
    m.appendChild(bubble);
    // Stream unhighlighted (cheap); once the message is final and fully
    // revealed, re-render it once through the full pipeline so the finished
    // answer still gets syntax highlighting, mermaid and code-block actions.
    let finalized = false;
    const reveal = makeSmoothReveal(
      // Always cheap: the full-pipeline render happens exactly once, in onDone.
      (t) => { bubble.innerHTML = renderMd(t, true); },
      true,
      () => {
        if (!finalized) return;
        // A restored message is upgraded by the restore itself, not here: see
        // flushRestoredHighlights.
        if (historyRestoring) { restoredPending.push(bubble); return; }
        upgradeHighlightNow(bubble);
      },
    );
    const b: ItemBlock = {
      root: m, buffer: "",
      appendDelta: (s) => { b.buffer = reveal.push(s); bubble.dataset.copy = b.buffer; },
      setFinal: (item) => {
        const full = item.text ?? b.buffer;
        b.buffer = full;
        bubble.dataset.copy = full;
        finalized = true;
        reveal.finish(full);
      },
    };
    return b;
  }
  if (kind === "reasoning") {
    // Start EXPANDED so the thinking phase streams live (no dead time); it is
    // auto-collapsed to a "Thought for Ns" summary the moment the final answer
    // begins (see ensureBlock).
    const { card, pre, label } = toolCard("✳", "Thinking", "reasoning");
    card.dataset.t0 = String(Date.now());
    // Count up while thinking. Some providers never stream reasoning deltas,
    // so the card can sit empty for a long time; a running clock is the
    // difference between "working" and "hung".
    const t0 = Date.now();
    const tick = window.setInterval(() => {
      if (!card.isConnected) { clearInterval(tick); return; }
      label.textContent = `Thinking… ${Math.round((Date.now() - t0) / 1000)}s`;
    }, 1000);
    const reveal = makeSmoothReveal((t) => { pre.textContent = t; });
    const b: ItemBlock = {
      root: card, buffer: "",
      appendDelta: (s) => { b.buffer = reveal.push(s); },
      setFinal: (item) => {
        const full = (item.summary?.join("\n\n") || item.content?.join("\n\n") || b.buffer) ?? "";
        if (!full) return; // item/started carries nothing yet
        clearInterval(tick);
        b.buffer = full;
        reveal.finish(full);
      },
    };
    return b;
  }

function findingCard(f: ParsedFinding): HTMLElement {
  const sev = ["critical", "high", "medium", "low", "info"].includes(f.severity) ? f.severity : "info";
  const card = el("div", `finding-card sev-${sev}`);
  // Severity and score read as one pill ("CRITICAL · 9.8"): the score alone is
  // meaningless to skim and the word alone loses the ranking between two
  // criticals.
  const badge = escapeHtml(sev.toUpperCase()) + (f.cvss ? ` · ${escapeHtml(f.cvss)}` : "");
  card.innerHTML =
    `<div class="fc-main">` +
      `<div class="fc-title">${escapeHtml(f.title)}</div>` +
      (f.url ? `<div class="fc-sub">${escapeHtml(f.url)}</div>` : "") +
    `</div>` +
    `<div class="fc-sev">${badge}</div>`;
  card.title = `${f.title}${f.url ? `\n${f.url}` : ""}`;
  return card;
}

  if (kind === "commandExecution") {
    const { card, pre, label, status } = toolCard("❯", "command");
    status.textContent = "running…"; status.className = "status running";
    // Click the (truncated) command label to reveal it in full; hover shows a tooltip.
    label.classList.add("cmd-label");
    label.addEventListener("click", (e) => { e.stopPropagation(); label.classList.toggle("expanded"); });
    // Tool output arrives as a flood — a nuclei/feroxbuster run emits thousands
    // of chunks. Repainting the whole buffer per chunk was O(n²) and forced a
    // layout each time; append only what's new, batched to one paint per frame.
    let pending = "";
    let raf = 0;
    let domLen = 0;
    // Bound what the DOM holds: megabytes of scan output in one text node makes
    // scrolling and switching chats crawl. The untrimmed text stays available
    // through "Open full output" (fullOutput).
    const setPre = (text: string) => {
      fullOutput.set(pre, text);
      if (text.length <= CMD_OUTPUT_DOM_MAX) {
        pre.textContent = text;
        domLen = text.length;
        return;
      }
      const kept = text.slice(-CMD_OUTPUT_DOM_KEEP);
      const dropped = text.length - kept.length;
      pre.textContent =
        `… ${dropped.toLocaleString()} earlier characters hidden — use ⤢ for the full output …\n${kept}`;
      domLen = kept.length;
    };
    // The one highlighting pass, after the flood has stopped. Only what the DOM
    // actually holds is highlighted: the trimmed head stays a plain notice, and
    // the full text remains available through ⤢ either way.
    const hiliteOutput = () => {
      const text = b.buffer;
      const lang = outputLang(text);
      if (!lang) return;
      if (text.length <= CMD_OUTPUT_DOM_MAX) {
        const html = hiliteHtml(text, lang);
        if (html) pre.innerHTML = html;
        return;
      }
      const kept = text.slice(-CMD_OUTPUT_DOM_KEEP);
      const html = hiliteHtml(kept, lang);
      if (!html) return;
      const dropped = text.length - kept.length;
      pre.innerHTML =
        escapeHtml(`… ${dropped.toLocaleString()} earlier characters hidden — use ⤢ for the full output …\n`)
        + html;
    };
    const flush = () => {
      raf = 0;
      if (!pending) return;
      pre.appendChild(document.createTextNode(pending));
      domLen += pending.length;
      pending = "";
      fullOutput.set(pre, b.buffer);
      if (domLen > CMD_OUTPUT_DOM_MAX) setPre(b.buffer);
      scrollToBottom();
    };
    const b: ItemBlock = {
      root: card, buffer: "",
      appendDelta: (s) => {
        b.buffer += s;
        pending += s;
        if (!raf) raf = requestAnimationFrame(flush);
      },
      setFinal: (item, final) => {
        if (raf) { cancelAnimationFrame(raf); raf = 0; }
        pending = "";
        if (item.command) {
          // Highlighted as a shell line; a heredoc'd script inside it gets its
          // own language. markSubagentCard below replaces this with the task
          // title when the command is a delegation, which is what it should be.
          label.innerHTML = commandHtml(item.command);
          label.title = item.command;
          // Delegating work is worth showing as itself rather than as a shell
          // line: the card names the task and opens the worker.
          const sa = parseSubagent(item.command);
          if (sa) markSubagentCard(card, pre, label, sa, item.command);
          // Recording a finding is the moment worth surfacing: show it as a
          // card above the command instead of leaving it buried in a terminal
          // block the reader has to expand.
          const f = parseFindingAdd(item.command);
          if (f && !card.previousElementSibling?.classList.contains("finding-card")) {
            card.parentElement?.insertBefore(findingCard(f), card);
            card.classList.add("collapsed");
          }
        }
        if (item.aggregatedOutput) { b.buffer = item.aggregatedOutput; setPre(item.aggregatedOutput); }
        hiliteOutput();
        const code = item.exitCode, st = item.status;
        if (st === "failed" || (typeof code === "number" && code !== 0)) { status.textContent = `exit ${code ?? "?"}`; status.className = "status fail"; }
        else if (st === "declined") { status.textContent = "declined"; status.className = "status fail"; }
        // `inProgress` on a COMPLETED item is the background case: the tool
        // call returned and the process is still alive. On `item/started` the
        // same status just means the command is streaming, which is why both
        // used to read "running…" and a backgrounded scan looked identical to
        // one the turn was still waiting on.
        else if (st === "inProgress" && final) markBackground(session, card, status, item);
        else if (st === "inProgress") { status.textContent = "running…"; status.className = "status running"; }
        else { status.textContent = `exit ${code ?? 0}`; status.className = "status ok"; clearBackground(session, item.processId, card); }
      },
    };
    return b;
  }
  if (kind === "fileChange") {
    const { card, pre, label, status } = toolCard("✎", "file change", "diff");
    return {
      root: card, buffer: "",
      setFinal: (item) => {
        const changes = item.changes ?? [];
        label.textContent = changes.map((c: any) => c.path).join(", ") || "file change";
        pre.innerHTML = changes.map((c: any) => renderDiff(c.diff ?? "")).join("\n");
        status.textContent = item.status ?? "";
        status.className = "status" + (item.status === "failed" ? " fail" : " ok");
      },
    };
  }
  if (kind === "webSearch") {
    const { card, pre, label } = toolCard("⌕", "web search", "collapsed");
    return {
      root: card, buffer: "",
      setFinal: (item) => {
        if (item.query) label.textContent = "search: " + item.query;
        paintCode(pre, JSON.stringify(item.results ?? item, null, 2), "json");
      },
    };
  }
  const { card, pre } = toolCard("•", kind, "collapsed");
  // Everything else — an MCP tool call above all — is rendered as JSON, so it
  // is highlighted as JSON rather than guessed at.
  return {
    root: card, buffer: "",
    setFinal: (item) => paintCode(pre, JSON.stringify(item, null, 2), "json"),
  };
}

function renderPlan(session: Session, params: any) {
  const steps = params.plan ?? [];
  if (!session.planEl || session.planEl.parentElement !== session.turnsEl) {
    session.planEl = el("ul", "plan");
    session.turnsEl.appendChild(session.planEl);
  }
  session.planEl.innerHTML = steps.map((s: any) => {
    const status = s.status ?? "pending";
    const mark = status === "completed" ? "✓" : status === "in_progress" ? "▸" : "○";
    return `<li class="${status}"><span class="mark">${mark}</span><span class="txt">${escapeHtml(s.step ?? "")}</span></li>`;
  }).join("");
  scrollToBottom();
}

function renderApproval(session: Session, params: any, kind: "exec" | "patch") {
  const box = el("div", "approval");
  const token = params.token;
  const cmd = kind === "exec"
    ? (Array.isArray(params.command) ? params.command.join(" ") : params.command ?? "")
    : "(file changes)";
  if (kind === "exec") {
    box.appendChild(el("div", "q", `Run this command in <code>${escapeHtml(params.cwd ?? "")}</code>?${params.reason ? "<br>" + escapeHtml(params.reason) : ""}`));
    box.appendChild(el("pre", undefined, escapeHtml(cmd)));
  } else {
    box.appendChild(el("div", "q", `Apply file changes?${params.reason ? "<br>" + escapeHtml(params.reason) : ""}`));
  }
  const done = (approve: boolean) => {
    invoke("submit_approval", { args: { token, approve } }).catch((e) => addError(session, String(e)));
    box.remove();
  };

  // Auto-review mode: a reviewer model decides approve/deny; only genuinely
  // ambiguous actions fall through to the human buttons below.
  if (session.permission === "auto_review") {
    const verdict = el("div", "review-verdict", "⚖ Auto-reviewing…");
    box.appendChild(verdict);
    session.turnsEl.appendChild(box);
    scrollToBottom();
    invoke<{ decision: string; risk: string; reason: string }>("review_action", {
      args: { provider: state.provider, model: reviewerModel(), command: cmd, context: params.reason ?? "" },
    }).then((d) => {
      if (d.decision === "approve") { verdict.textContent = `✓ Auto-approved${d.reason ? " — " + d.reason : ""}`; setTimeout(() => box.remove(), 700); done(true); }
      else if (d.decision === "deny") { verdict.className = "review-verdict deny"; verdict.textContent = `⛔ Auto-denied${d.reason ? " — " + d.reason : ""}`; done(false); }
      else { verdict.textContent = `⚖ Needs your call${d.reason ? " — " + d.reason : ""}`; addApprovalButtons(box, done); }
    }).catch(() => { verdict.textContent = "⚖ Review unavailable — your call:"; addApprovalButtons(box, done); });
    return;
  }

  addApprovalButtons(box, done);
  session.turnsEl.appendChild(box);
  scrollToBottom();
}

function addApprovalButtons(box: HTMLElement, done: (approve: boolean) => void) {
  const row = el("div", "row");
  const yes = el("button", "primary", "Approve");
  const no = el("button", "ghost", "Deny");
  yes.onclick = () => done(true);
  no.onclick = () => done(false);
  row.append(yes, no);
  box.appendChild(row);
}

// Model the reviewer uses: prefer a fast one if present, else the chat's model.
function reviewerModel(): string {
  const fast = state.models.find((m) => /flash|mini|haiku|fast|lite/i.test(m.id));
  return fast?.id ?? state.model;
}

// ---------------------------------------------------------------- events

// Runtime provisioning banner (Docker mode auto-pull/build/start progress).
// Accumulate the Docker build output; update the drawer live if it's open.
listen<{ line: string }>("hacksor://runtime-log", (evt) => {
  runtimeLog += evt.payload.line + "\n";
  if (buildDrawerOpen) {
    const body = document.getElementById("td-body") as HTMLElement;
    body.textContent = runtimeLog;
    body.scrollTop = body.scrollHeight;
  }
});

listen<{ phase: string; message: string; percent?: number }>("hacksor://runtime", (evt) => {
  const { phase, message, percent } = evt.payload;
  if (gateEl) {
    const pct = typeof percent === "number" && phase === "pulling" ? ` — ${percent}%` : "";
    showStartupGate(message + pct, phase === "pulling"
      ? "Downloading the runtime image. This happens once and is several GB."
      : undefined);
  }
  const banner = ensureRuntimeBanner();
  banner.classList.remove("error");
  (banner.querySelector(".rt-bar") as HTMLElement).hidden = false;
  const busy = phase === "building" || phase === "starting" || phase === "pulling";
  runtimeBusy = busy;
  applyRuntimeLock();
  const icon = busy ? "⏳ " : "✓ ";
  (banner.querySelector(".rt-msg") as HTMLElement).textContent = icon + message;
  banner.classList.toggle("busy", busy);
  // The "View build output" button is useful once there's build output to show.
  (banner.querySelector(".rt-view") as HTMLElement).hidden = !(phase === "building" || runtimeLog.length > 0);
  // Show a real progress bar while pulling (percent present); hide it otherwise.
  const hasPct = typeof percent === "number" && phase === "pulling";
  const bar = banner.querySelector(".rt-bar") as HTMLElement;
  const fill = banner.querySelector(".rt-fill") as HTMLElement;
  const pctEl = banner.querySelector(".rt-pct") as HTMLElement;
  bar.hidden = !hasPct;
  if (hasPct) {
    fill.style.width = `${Math.max(0, Math.min(100, percent!))}%`;
    pctEl.textContent = `${percent}%`;
  } else {
    pctEl.textContent = "";
  }
  if (phase === "ready") {
    // The runtime finished downloading/building: the catalog is reachable now,
    // so fill the model picker that the startup read came up empty on.
    loadModels();
    setTimeout(() => { rtBanner?.remove(); rtBanner = null; }, 1800);
  }
});

listen<Notif>("hacksor://event", (evt) => {
  const { method, params } = evt.payload;
  const session = sessionByThread(params?.threadId);
  if (!session) return;
  markActivity(session); // any event = the turn is alive
  switch (method) {
    case "turn/started":
      setSessionRunning(session, true);
      session.sawOutputThisTurn = false;
      session.turnCommands = 0;
      session.turnFindings = 0;
      session.turnAgentText = "";
      session.turnStartMs = Date.now();
      // The model this turn actually used: in Auto it's the auto-picked model
      // (tracked in autoModel), not the composer's state.model.
      session.turnModel = (state.auto ? session.autoModel : state.model) || state.model || undefined;
      session.lastAnswerEl = undefined;
      ensureThinking(session);
      break;
    case "turn/completed":
      // Tag the turn's answer with its time window + duration so the Info
      // popover can correlate it to the ocx usage record(s).
      if (session.lastAnswerEl) {
        session.lastAnswerEl.dataset.tend = String(Date.now());
        const dur = params.turn?.durationMs;
        if (typeof dur === "number") session.lastAnswerEl.dataset.durationMs = String(dur);
      }
      removeThinking(session);
      collapseReasoning(session);
      if (session.id !== state.activeSessionId) session.unread = true;
      setSessionRunning(session, false);
      // Empty completion: the turn ended with no assistant text and no error.
      // Most often the model declined the security persona (Anthropic Claude via
      // OpenCodex returns nothing). Surface it — naming the model that flagged —
      // so the user isn't left staring at silence with no explanation.
      if (session.sawOutputThisTurn === false && !(params.lastAgentMessage || "").trim()) {
        noteEmptyResponse(session, session.turnStartMs || Date.now(), session.turnModel);
      } else if (TOOL_AS_TEXT_RE.test(params.lastAgentMessage || "")) {
        noteToolCallAsText(session, session.turnModel);
      }
      afterTurn(session, params.lastAgentMessage);
      break;
    case "turn/aborted":
      removeThinking(session);
      collapseReasoning(session);
      if (session.id !== state.activeSessionId) session.unread = true;
      setSessionRunning(session, false);
      break;
    case "error": {
      // Retryable stream errors repeat with willRetry:true; ignore those and
      // only surface the terminal failure.
      if (params.willRetry === true) break;
      removeThinking(session);
      setSessionRunning(session, false);
      const msg = params.error?.message ?? params.message ?? "Unknown error";
      addError(session, msg);
      break;
    }
    case "item/agentMessage/delta": session.sawOutputThisTurn = true; ensureBlock(session, params.itemId, "agentMessage").appendDelta?.(params.delta); break;
    case "item/reasoning/summaryTextDelta":
    case "item/reasoning/textDelta": session.sawOutputThisTurn = true; ensureBlock(session, params.itemId, "reasoning").appendDelta?.(params.delta); break;
    // A new summary part is a paragraph boundary, not text. Unhandled, the
    // parts of a long thought ran together into one block.
    case "item/reasoning/summaryPartAdded": {
      const b = ensureBlock(session, params.itemId, "reasoning");
      if (b.buffer) b.appendDelta?.("\n\n");
      break;
    }
    case "item/commandExecution/outputDelta": session.sawOutputThisTurn = true; ensureBlock(session, params.itemId, "commandExecution").appendDelta?.(params.delta); break;
    // Input the agent writes into a process it left running. Unhandled, a
    // background job's card showed output with no sign of what was typed into
    // it, so an interactive session (msfconsole, a shell, sqlmap prompts) read
    // as output appearing from nowhere. Echoed the way a terminal would.
    case "item/commandExecution/terminalInteraction": {
      const b = ensureBlock(session, params.itemId, "commandExecution");
      if (typeof params.stdin === "string" && params.stdin.length) b.appendDelta?.(params.stdin);
      break;
    }
    case "item/started":
    case "item/completed": {
      const item = params.item;
      // User messages are rendered locally on send; skip the echoed item.
      if (!item?.id || !item?.type || item.type === "userMessage" || item.type === "hookPrompt") break;
      // Any rendered item (assistant text, reasoning, a command) counts as a
      // non-empty turn — even a buffered, non-streamed reply.
      session.sawOutputThisTurn = true;
      // Feed the context estimate from what actually passed through this turn:
      // assistant text, reasoning, and tool output all occupy the window.
      addCtxChars(session, item);
      // Only the live path reports completion: a command replayed from a
      // transcript is not still running no matter what its saved status says.
      ensureBlock(session, item.id, item.type).setFinal?.(item, method === "item/completed");
      if (method === "item/completed" && item.type === "commandExecution") {
        checkDoomLoop(session, item.command || "");
        // Counted for goal mode: how much of this turn was work and how much
        // of it was writing findings up. Recording a finding is itself a
        // command, so it is not counted as work.
        if (parseFindingAdd(item.command || "")) session.turnFindings = (session.turnFindings ?? 0) + 1;
        else session.turnCommands = (session.turnCommands ?? 0) + 1;
      }
      // The agent can move the engagement by naming the new directory in its
      // reply; the UI follows so the panel opens what was asked for.
      if (method === "item/completed" && item.type === "agentMessage" && item.text) {
        session.turnAgentText = `${session.turnAgentText ?? ""}\n${item.text}`;
        void switchLedgerFromMessage(session, item.text);
      }
      // Drain at the end of ANY item, not just a shell command: an MCP tool
      // call or a file change is just as good a moment, and waiting only for
      // commandExecution is what used to strand a queued message.
      if (method === "item/completed" && session.running && session.queue.length) {
        drainQueue(session);
      }
      break;
    }
    case "thread/compacted": {
      // codex has replaced the conversation with a summary. The summary keeps
      // the gist and loses the instruction: the task it was given, the state it
      // had reached, and the fact that work is already done. Left alone the
      // agent drifts, re-runs finished steps, or invents continuity — which is
      // why the fix until now was the user retyping the task.
      //
      // Re-anchor it once, immediately, with the original request and a pointer
      // to the engagement notes (which did not compact, unlike the context).
      session.turnsEl.appendChild(
        el("div", "auto-note", "⚘ Context compacted — reminding the agent of the task."));
      scrollToBottom();
      if (Date.now() - (session.lastAnchorMs ?? 0) > 60_000) {
        session.lastAnchorMs = Date.now();
        const task = (session.sentHistory[0] ?? "").trim();
        const lines = [
          "<context_restored>",
          "Your context was just compacted: the earlier turns are now a summary, so treat",
          "anything not restated here as something you must re-read rather than recall.",
        ];
        if (task) lines.push("", `The task you were given is still: ${task.slice(0, 1200)}`);
        if (session.ledgerNotes) {
          lines.push(
            "",
            `Before doing anything else, read ${session.ledgerNotes} and continue from its`,
            "\"Current state\" section. Do NOT restart work already recorded there, and do not",
            "re-run anything under \"Ruled out\".",
          );
        } else {
          lines.push("", "Continue the task above from where you were. Do not start over.");
        }
        lines.push("</context_restored>");
        void steerNow(session, lines.join("\n"), true);
      }
      break;
    }
    case "thread/tokenUsage/updated": {
      // Forwarded verbatim by the harness; shape is { tokenUsage: { total, modelContextWindow } }.
      const u = params.tokenUsage ?? params.usage ?? params;
      const total = Number(u?.total ?? u?.totalTokens ?? 0);
      const win = Number(u?.modelContextWindow ?? u?.contextWindow ?? 0);
      if (total > 0) session.ctxUsed = total;
      if (win > 0) session.ctxWindow = win;
      if (total > 0 || win > 0) persistOpenChats();
      if (session.id === state.activeSessionId) renderContextMeter(session);
      break;
    }
    case "turn/plan/updated": renderPlan(session, params); break;
    case "approval/exec": renderApproval(session, params, "exec"); break;
    case "approval/patch": renderApproval(session, params, "patch"); break;
    default: break;
  }
});

// ------------------------------------------------------------- vpn awareness

interface VpnStatus {
  tunnel: boolean; iface: string; ip: string; country: string; isp: string;
  proxy: boolean; hosting: boolean; exposed: boolean; lookup_error: string;
}

function describeVpn(v: VpnStatus): string {
  const where = v.ip ? `${v.ip}${v.country ? ` \u00b7 ${v.country}` : ""}` : "address unknown";
  if (!v.exposed) {
    const why = v.tunnel ? v.iface : v.proxy ? "proxy exit" : "hosting";
    return `Protected via ${why} \u2014 ${where}.`;
  }
  return `Exposed \u2014 ${where} via ${v.iface || "unknown"}.`;
}

// One gate at a time. Enter in the composer fires onSend, and because the
// confirmation did not take focus a second Enter opened a second copy; a few
// taps left a stack that each needed dismissing.
let vpnGateOpen = false;

// Confirm before a turn goes out over the operator's own connection.
// A small popover above the send button, not a modal: it confirms an action
// that is one keystroke away, so it sits where that keystroke happened.
async function vpnGate(): Promise<boolean> {
  if (!state.warnWithoutVpn || state.mode !== "agent") return true;
  if (vpnGateOpen) return false;
  vpnGateOpen = true;

  // The LOCAL route check decides, and it is instant. The public lookup only
  // adds detail (which address, whose network) and used to be awaited first,
  // which put seconds between pressing Send and seeing the warning.
  let route: VpnStatus;
  try {
    route = await invoke<VpnStatus>("vpn_route");
  } catch {
    vpnGateOpen = false;
    return true; // never block a turn because the check itself broke
  }
  if (!route.exposed) {
    vpnGateOpen = false;
    return true;
  }

  return await new Promise<boolean>((resolve) => {
    const pop = el("div", "vpn-confirm");
    pop.innerHTML =
      `<div class="vc-head">No VPN</div>` +
      `<div class="vc-body" id="vc-detail">Leaving through ${escapeHtml(route.iface || "an unknown interface")}, not a tunnel.</div>` +
      `<div class="vc-actions">` +
        `<button class="ghost" id="vc-no">Cancel</button>` +
        `<button class="primary danger" id="vc-yes">Send anyway</button>` +
      `</div>`;
    (document.querySelector(".composer-wrap") ?? app).appendChild(pop);
    const yes = pop.querySelector("#vc-yes") as HTMLButtonElement;
    yes.focus();

    // Fill in the address once the lookup lands — the dialog is already up and
    // usable, so this only ever adds detail. If it turns out the egress IS
    // protected (a proxy or hosting exit the route check cannot see), the
    // warning was wrong: withdraw it and let the turn through.
    let settled = false;
    void invoke<VpnStatus>("vpn_status").then((full) => {
      if (settled) return;
      if (!full.exposed) { done(true); return; }
      const d = pop.querySelector("#vc-detail");
      if (d) d.textContent = describeVpn(full);
    }).catch(() => {});

    const done = (ok: boolean) => {
      settled = true;
      vpnGateOpen = false;
      document.removeEventListener("keydown", onKey, true);
      pop.remove();
      input.focus();
      resolve(ok);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); done(true); }
      else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); done(false); }
    };
    document.addEventListener("keydown", onKey, true);
    pop.querySelector("#vc-no")!.addEventListener("click", () => done(false));
    yes.addEventListener("click", () => done(true));
  });
}

// ---------------------------------------------------------------- settings

type EngagementViewData = {
  dir: string;
  findings: {
    id: string; title: string; severity: string; cvss: string; cvss_vector: string;
    owasp: string; url: string; description: string; evidence: string;
    remediation: string; status: string;
  }[];
  files: { rel: string; size: number; modified: number; dir: boolean }[];
  has_notes: boolean; has_report: boolean; has_residual: boolean; total_bytes: number;
};

// ----------------------------------------------------------- engagement view

// Show the engagement directory: findings, the report, the evidence.
//
// All of it already sat on disk, but reading any of it meant leaving the app
// for a file manager — which is exactly when you stop checking that the report
// still matches the work.
async function openEngagement() {
  const session = activeSession();
  const dir = session?.ledgerHostDir || session?.ledgerDir;
  if (!dir) {
    alert("This chat has no engagement directory.\n\nOne is created when a chat starts a pentest against a named target.");
    return;
  }
  let view: EngagementViewData;
  try {
    view = await invoke<EngagementViewData>("engagement_view", { dir });
  } catch (e) {
    alert(String(e));
    return;
  }
  const [{ mountOverlay }, { createElement }, { EngagementPanel }] = await Promise.all([
    import("./react/mount"),
    import("react"),
    import("./react/EngagementPanel"),
  ]);
  mountOverlay((done) =>
    createElement(
      "div",
      { className: "modal-bg", onMouseDown: (e: MouseEvent) => { if (e.target === e.currentTarget) done(); } },
      createElement(
        "div",
        { className: "engagement-shell" },
        createElement(EngagementPanel, {
          view,
          onOpenFile: (rel: string) => invoke<string>("engagement_file", { dir, rel }),
          onReveal: (rel?: string) => void invoke("engagement_reveal", { dir, rel: rel ?? null }).catch((e) => alert(String(e))),
          onClose: done,
        }),
      ),
    ),
  );
}

// ---------------------------------------------------------------- notes

type NoteFile = { name: string; content: string };

async function openNotes() {
  const bg = el("div", "modal-bg");
  bg.innerHTML = `
    <div class="modal wide">
      <button class="modal-close" id="n-close" title="Close (Esc)">✕</button>
      <h2>Findings notes</h2>
      <p>Shared with the agent (stored in codex-home/notes). Record findings and methodology here; they persist across chats.</p>
      <div id="n-list" class="notes-list"></div>
      <div class="actions">
        <button id="n-new" class="ghost">＋ New note</button>
      </div>
    </div>`;
  app.appendChild(bg);
  const list = bg.querySelector("#n-list") as HTMLDivElement;
  const close = () => { document.removeEventListener("keydown", esc); bg.remove(); };
  const esc = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); close(); } };
  document.addEventListener("keydown", esc);
  bg.addEventListener("mousedown", (e) => { if (e.target === bg) close(); });
  bg.querySelector("#n-close")!.addEventListener("click", close);

  const render = (notes: NoteFile[]) => {
    list.innerHTML = "";
    if (!notes.length) list.appendChild(el("div", "note-empty", "No notes yet."));
    for (const n of notes) {
      const card = el("div", "note-card");
      card.innerHTML = `<input class="note-name" value="${escapeHtml(n.name.replace(/\.md$/, ""))}" /><textarea class="note-body" rows="4">${escapeHtml(n.content)}</textarea><div class="note-actions"><button class="ghost note-save">Save</button><button class="ghost note-del">Delete</button></div>`;
      const nameI = card.querySelector(".note-name") as HTMLInputElement;
      const body = card.querySelector(".note-body") as HTMLTextAreaElement;
      card.querySelector(".note-save")!.addEventListener("click", async () => {
        await invoke("write_note", { name: nameI.value, content: body.value }).catch(() => {});
        if (n.name && n.name !== (nameI.value.endsWith(".md") ? nameI.value : nameI.value + ".md")) {
          await invoke("delete_note", { name: n.name }).catch(() => {});
        }
        load();
      });
      card.querySelector(".note-del")!.addEventListener("click", async () => {
        if (n.name) await invoke("delete_note", { name: n.name }).catch(() => {});
        load();
      });
      list.appendChild(card);
    }
  };
  const load = async () => {
    const notes = await invoke<NoteFile[]>("read_notes").catch(() => [] as NoteFile[]);
    render(notes);
  };
  bg.querySelector("#n-new")!.addEventListener("click", () => {
    render([{ name: "", content: "" }]);
  });
  load();
}

// ---------------------------------------------------------------- search

function openSearch() {
  const bg = el("div", "modal-bg");
  bg.innerHTML = `
    <div class="modal wide">
      <button class="modal-close" id="q-close" title="Close (Esc)">✕</button>
      <h2>Search chats</h2>
      <input id="q-input" class="search-input" placeholder="Search all chats… (Ctrl/⌘+K)" />
      <div id="q-results" class="search-results"></div>
    </div>`;
  app.appendChild(bg);
  const input2 = bg.querySelector("#q-input") as HTMLInputElement;
  const results = bg.querySelector("#q-results") as HTMLDivElement;
  const close = () => { document.removeEventListener("keydown", esc); bg.remove(); };
  const esc = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); close(); } };
  document.addEventListener("keydown", esc);
  bg.addEventListener("mousedown", (e) => { if (e.target === bg) close(); });
  bg.querySelector("#q-close")!.addEventListener("click", close);
  const openHit = (threadId: string) => {
    const existing = state.sessions.find((s) => s.threadId === threadId);
    if (existing) selectSession(existing.id);
    else {
      const r = recents.find((x) => x.id === threadId) ?? { id: threadId, preview: "" } as Recent;
      resumeRecent(r);
    }
    close();
  };
  let seq = 0;
  const run = async () => {
    const q = input2.value.trim();
    const mine = ++seq;
    results.innerHTML = "";
    if (!q) return;
    // Full-text search across every on-disk chat (rollout files), backend-side.
    let hits: { thread_id: string; title: string; snippet: string }[] = [];
    try { hits = await invoke("search_chats", { query: q }); } catch { /* fall back to loaded */ }
    if (mine !== seq) return; // a newer keystroke superseded this one
    results.innerHTML = "";
    for (const h of hits) {
      const row = el("div", "search-row");
      row.innerHTML = `<div class="sr-title">${escapeHtml(h.title)}</div><div class="sr-snip">${escapeHtml(h.snippet)}</div>`;
      row.addEventListener("click", () => openHit(h.thread_id));
      results.appendChild(row);
    }
    if (!results.children.length) results.appendChild(el("div", "note-empty", "No matches."));
  };
  // Debounce: each keystroke scans every chat on disk, so only search once
  // typing pauses (and skip 1-char queries that match almost everything).
  let debounce: number | undefined;
  input2.addEventListener("input", () => {
    if (debounce) clearTimeout(debounce);
    const q = input2.value.trim();
    if (q.length < 2) { seq++; results.innerHTML = ""; return; } // invalidate in-flight
    debounce = window.setTimeout(run, 180);
  });
  setTimeout(() => input2.focus(), 0);
}

type ServicesStatus = { docker: boolean; proxy_running: boolean; proxy_port: number; browser_running: boolean; browser_port: number; ca_path: string; mode: string };

// Embedded browser: open a full Chromium webview window, or pull page text.
async function exportChat(session: Session) {
  let md = `# ${session.title}\n\n`;
  for (const child of Array.from(session.turnsEl.children) as HTMLElement[]) {
    if (!child.classList.contains("msg")) continue;
    const bubble = child.querySelector(".bubble") as HTMLElement | null;
    if (!bubble) continue;
    const who = child.classList.contains("user") ? "**You:**" : "**Hacksor:**";
    md += `${who}\n\n${bubble.dataset.copy ?? bubble.innerText}\n\n---\n\n`;
  }
  const name = (session.title.replace(/[^\w .-]/g, "_") || "chat") + ".md";
  await invoke("save_text_dialog", { defaultName: name, content: md }).catch((e) => addError(session, String(e)));
}

// Turn a <textarea> into a syntax-highlighted code editor: a highlighted <pre>
// is rendered behind a transparent textarea (caret stays visible, text aligns).
// Returns a refresh() to re-highlight after programmatic value changes.
function attachHighlight(ta: HTMLTextAreaElement, lang: string): () => void {
  const wrap = el("div", "code-edit");
  ta.parentNode!.insertBefore(wrap, ta);
  const pre = el("pre", "code-edit-hl");
  const code = document.createElement("code");
  pre.appendChild(code);
  wrap.appendChild(pre);
  wrap.appendChild(ta);
  ta.classList.add("code-edit-ta");
  const refresh = () => {
    let html: string;
    try { html = hljs.highlight(ta.value, { language: lang }).value; }
    catch { html = escapeHtml(ta.value); }
    code.innerHTML = html + "\n"; // trailing newline keeps heights aligned
  };
  const sync = () => { pre.scrollTop = ta.scrollTop; pre.scrollLeft = ta.scrollLeft; };
  ta.addEventListener("input", refresh);
  ta.addEventListener("scroll", sync);
  refresh();
  return refresh;
}

function openSettings(force = false) {
  const bg = el("div", "modal-bg");
  const personalities = ["", "cynic", "robot", "nerd", "mentor"];
  bg.innerHTML = `
    <div class="modal">
      <button class="modal-close" id="s-close" title="Close (Esc)">✕</button>
      <h2>Settings</h2>
      <div class="tab-bar" id="s-tabs">
        <button class="tab-btn active" data-tab="general">General</button>
        <button class="tab-btn" data-tab="providers">Providers</button>
        <button class="tab-btn" data-tab="agent">Agent</button>
        <button class="tab-btn" data-tab="security">Security</button>
        <button class="tab-btn" data-tab="advanced">Advanced</button>
      </div>

      <div class="tab-pane active" data-pane="general">
        <div class="field">
          <label>Version <span id="s-ver-badge" class="unset-badge">checking…</span></label>
          <div class="row">
            <input id="s-ver" value="Hacksor" readonly />
            <button id="s-ver-check" class="ghost">Check again</button>
            <button id="s-ver-notes" class="ghost">What's new</button>
          </div>
          <p id="s-ver-note" style="margin:6px 0 0"></p>
        </div>
        <div class="field">
          <label>Runtime <span id="s-rt-status" class="unset-badge"></span></label>
          <select id="s-runtime">
            <option value="host" ${state.runtime !== "docker" ? "selected" : ""}>Host (requires codex installed)</option>
            <option value="docker" ${state.runtime === "docker" ? "selected" : ""}>Docker (bundled — full toolset; needs only Docker)</option>
          </select>
          <div class="row" style="margin-top:8px">
            <input id="s-img" value="Runtime image" readonly />
            <button id="s-img-pull" class="ghost">Pull latest</button>
          </div>
          <p id="s-img-note" style="margin:6px 0 0;opacity:.8"></p>
          <p style="margin:6px 0 0">Docker mode bundles the whole hacking environment (nmap, nuclei, sqlmap, mitmproxy, wordlists…). Everything — image build, container, proxy, and vuln-intel updates — happens automatically on your first message; it's torn down when you quit.</p>
        </div>
        <div class="field">
          <label>Working directory (where tools run)</label>
          <div class="row">
            <input id="s-dir" value="${escapeHtml(state.workingDir)}" />
            <button id="s-pick" class="ghost">Browse</button>
          </div>
        </div>
        <div class="field">
          <label>Theme</label>
          <select id="s-theme">
            <option value="dark" ${document.documentElement.classList.contains("dark") ? "selected" : ""}>Dark</option>
            <option value="light" ${!document.documentElement.classList.contains("dark") ? "selected" : ""}>Light</option>
          </select>
        </div>
        <div class="field">
          <label>Runtime services</label>
          <select id="s-services-mode">
            <option value="on_demand">On demand — start when first used (less RAM)</option>
            <option value="always_on">Always on — pre-start with the container (no warm-up)</option>
          </select>
          <div id="s-services" class="svc-list" style="margin-top:8px"><span class="unset-badge">Checking…</span></div>
          <p style="margin:6px 0 0">The intercepting proxy and Camoufox stealth browser. <b>On demand</b> keeps the heavy browser (Firefox) out of RAM until the agent actually browses; the proxy starts on first capture. <b>Always on</b> trades ~300–800&nbsp;MB of idle RAM for zero first-use latency.</p>
        </div>
      </div>

      <div class="tab-pane" data-pane="providers">
        <p style="margin:0 0 12px;opacity:.75">Every provider runs through the local OpenCodex proxy. The composer's <b>OpenRouter</b>, <b>Vercel</b>, <b>Cheaper Inference</b>, <b>abliteration.ai</b> and <b>NEAR AI Cloud</b> selections are just filtered views over the upstreams you configure here — set their keys below, or add any of 40+ other upstreams via OpenCodex. Saving a key restarts the proxy so it takes effect.</p>
        <div class="field">
          <label>OpenRouter API key ${keyBadge(state.keys.openrouter)}</label>
          <div class="key-row">
            <input id="s-or" class="${state.keys.openrouter ? "saved" : ""}" type="password" placeholder="${state.keys.openrouter ? "•••••••••••••• — leave blank to keep" : "sk-or-..."}" />
            ${state.keys.openrouter ? '<button class="key-clear" id="s-or-clear" title="Remove key">Remove</button>' : ""}
          </div>
        </div>
        <div class="field">
          <label>Vercel AI Gateway API key ${keyBadge(state.keys.vercel)}</label>
          <div class="key-row">
            <input id="s-vc" class="${state.keys.vercel ? "saved" : ""}" type="password" placeholder="${state.keys.vercel ? "•••••••••••••• — leave blank to keep" : "vck_..."}" />
            ${state.keys.vercel ? '<button class="key-clear" id="s-vc-clear" title="Remove key">Remove</button>' : ""}
          </div>
        </div>
        <div class="field">
          <label>Cheaper Inference API key ${keyBadge(state.keys.cheaperInference)}</label>
          <div class="key-row">
            <input id="s-ci" class="${state.keys.cheaperInference ? "saved" : ""}" type="password" placeholder="${state.keys.cheaperInference ? "•••••••••••••• — leave blank to keep" : "ci_..."}" />
            ${state.keys.cheaperInference ? '<button class="key-clear" id="s-ci-clear" title="Remove key">Remove</button>' : ""}
          </div>
        </div>
        <div class="field">
          <label>abliteration.ai API key ${keyBadge(state.keys.abliteration)}</label>
          <div class="key-row">
            <input id="s-ab" class="${state.keys.abliteration ? "saved" : ""}" type="password" placeholder="${state.keys.abliteration ? "•••••••••••••• — leave blank to keep" : "abliteration.ai key"}" />
            ${state.keys.abliteration ? '<button class="key-clear" id="s-ab-clear" title="Remove key">Remove</button>' : ""}
          </div>
          <p style="margin:6px 0 0;opacity:.75">Abliterated (refusal-suppressed) models, served OpenAI- and Anthropic-compatible from <code>api.abliteration.ai</code>.</p>
        </div>
        <div class="field">
          <label>NEAR AI Cloud API key ${keyBadge(state.keys.nearAi)}</label>
          <div class="key-row">
            <input id="s-na" class="${state.keys.nearAi ? "saved" : ""}" type="password" placeholder="${state.keys.nearAi ? "•••••••••••••• — leave blank to keep" : "NEAR AI Cloud key"}" />
            ${state.keys.nearAi ? '<button class="key-clear" id="s-na-clear" title="Remove key">Remove</button>' : ""}
          </div>
          <p style="margin:6px 0 0;opacity:.75">OpenAI-compatible, from <code>cloud-api.near.ai</code>. NEAR's own models (GLM, Qwen, Kimi, gpt-oss) run inside Trusted Execution Environments, so prompts and outputs stay private to the enclave. The OpenAI, Anthropic and Gemini models it also lists are relayed to those providers and do <b>not</b> get that guarantee.</p>
        </div>
        <div class="field">
          <label>Other providers via OpenCodex <span id="s-ocx-status" class="unset-badge"></span></label>
          <p style="margin:0 0 10px">One wrapper for 40+ upstreams (Anthropic, OpenAI, Gemini, Groq, DeepSeek, Together, local Ollama…). Add a key, then pick <b>OpenCodex (any provider)</b> in the composer. Subscription/OAuth logins (ChatGPT / Claude Pro) use the dashboard.</p>
          <div id="s-prov-list" class="prov-list"></div>
          <div class="row" style="margin-top:10px">
            <button id="s-ocx-setup" class="ghost">Open provider dashboard (OAuth / advanced)</button>
          </div>
        </div>
      </div>

      <div class="tab-pane" data-pane="agent">
        <div class="field">
          <label>Personality</label>
          <select id="s-pers">
            ${personalities.map((p) => `<option value="${p}" ${state.personality === p || (!state.personality && p === "") ? "selected" : ""}>${p === "" ? "Default" : p[0].toUpperCase() + p.slice(1)}</option>`).join("")}
          </select>
        </div>
        <div class="field">
          <label>Your standing instructions <span class="unset-badge">optional</span></label>
          <p style="margin:0 0 8px">Short, always-on notes about <b>you and how you work</b> — added to every chat so you don't repeat them. This is <i>not</i> the system prompt (that's below); it's your personal preferences layered on top. Leave blank if you have none.</p>
          <textarea id="s-custom" rows="5" placeholder="Examples:
• My handle is operator; sign reports as such.
• Rules of engagement: only touch in-scope hosts; never run destructive payloads without asking.
• Prefer nuclei + httpx-toolkit; avoid noisy full-port masscan unless I say so.
• Report findings as: severity, evidence, repro, impact, fix.">${escapeHtml(state.customInstructions)}</textarea>
          <p style="margin:6px 0 0;opacity:.7">Followed on every turn unless it conflicts with the core security mandate.</p>
        </div>
        <div class="field">
          <label>System prompt <span id="s-persona-badge" class="unset-badge"></span></label>
          <p style="margin:0 0 8px">The full cybersecurity-agent system prompt. Edit it to tune behaviour, add methodology, or document new CLI tools you bundled. Applies to the next message. <b>Reset</b> restores the built-in default.</p>
          <textarea id="s-persona" class="mono-edit" rows="14" spellcheck="false" placeholder="Loading…"></textarea>
          <div class="row" style="margin-top:8px">
            <button id="s-persona-save" class="ghost">Save system prompt</button>
            <button id="s-persona-reset" class="ghost">Reset to default</button>
          </div>
        </div>
      </div>

      <div class="tab-pane" data-pane="security"><div id="s-security-mount"></div></div>
      <div class="tab-pane" data-pane="advanced">
        <div class="field">
          <label class="check-row"><input type="checkbox" id="s-kali" ${state.kaliMode ? "checked" : ""} /> <span><b>Kali container mode</b> <span id="s-kali-status" class="unset-badge"></span></span></label>
          <p style="margin:6px 0 0">When on, the Kali container starts <b>automatically</b> and the agent runs tools via <code>docker exec hacksor-kali</code> (working dir mounted). Requires Docker.</p>
        </div>
        <div class="field">
          <label>Runtime Dockerfile <span id="s-df-badge" class="unset-badge"></span></label>
          <p style="margin:0 0 8px">The recipe for the bundled runtime image. Add packages / CLI tools here, then <b>Rebuild</b> to bake them in (a few minutes). Remember to document new tools in the System prompt (Agent tab) so the agent uses them. <b>Reset</b> restores the built-in default.</p>
          <textarea id="s-dockerfile" class="mono-edit" rows="16" spellcheck="false" placeholder="Loading…"></textarea>
          <div class="row" style="margin-top:8px">
            <button id="s-df-save" class="ghost">Save Dockerfile</button>
            <button id="s-df-reset" class="ghost">Reset to default</button>
            <button id="s-rt-build" class="ghost">Rebuild image now</button>
          </div>
          <p style="margin:6px 0 0">In Docker mode the image otherwise downloads/builds automatically at startup. Rebuild recreates the container on the new image.</p>
        </div>
        <div class="field">
          <label>Vulnerability intel <span id="s-intel-status" class="unset-badge"></span></label>
          <p style="margin:6px 0 0">nuclei templates + Exploit-DB refresh <b>automatically</b> each session; the agent also pulls live CVE intel (NVD, cvemap/KEV, EPSS, GitHub PoCs) on demand and can craft a PoC from a CVE.</p>
        </div>
      </div>

      <div class="actions">
        ${force ? "" : '<button id="s-cancel" class="ghost">Cancel</button>'}
        <button id="s-save" class="primary">Save</button>
      </div>
    </div>`;
  app.appendChild(bg);
  const orInput = bg.querySelector("#s-or") as HTMLInputElement;
  const vcInput = bg.querySelector("#s-vc") as HTMLInputElement;
  const ciInput = bg.querySelector("#s-ci") as HTMLInputElement;
  const abInput = bg.querySelector("#s-ab") as HTMLInputElement;
  const naInput = bg.querySelector("#s-na") as HTMLInputElement;
  const persSel = bg.querySelector("#s-pers") as HTMLSelectElement;
  const dirInput = bg.querySelector("#s-dir") as HTMLInputElement;
  bg.querySelector("#s-pick")!.addEventListener("click", async () => {
    const d = await invoke<string | null>("pick_directory");
    if (d) dirInput.value = d;
  });
  const clearKey = async (which: "openrouter_api_key" | "vercel_api_key" | "cheaper_inference_api_key" | "abliteration_api_key" | "near_ai_api_key") => {
    await invoke("save_settings", { args: { [which]: "" } });
    const s = await invoke<SettingsView>("get_settings");
    state.keys = { openrouter: s.has_openrouter_key, vercel: s.has_vercel_key, cheaperInference: s.has_cheaper_inference_key, abliteration: s.has_abliteration_key, nearAi: s.has_near_ai_key };
    // A key decides whether a gated provider is listed, so re-read the list.
    state.providers = await invoke<ProviderInfo[]>("list_providers");
    bg.remove();
    document.removeEventListener("keydown", onEsc);
    openSettings(force);
    loadModels();
  };
  bg.querySelector("#s-or-clear")?.addEventListener("click", () => clearKey("openrouter_api_key"));
  bg.querySelector("#s-vc-clear")?.addEventListener("click", () => clearKey("vercel_api_key"));
  bg.querySelector("#s-ci-clear")?.addEventListener("click", () => clearKey("cheaper_inference_api_key"));
  bg.querySelector("#s-ab-clear")?.addEventListener("click", () => clearKey("abliteration_api_key"));
  bg.querySelector("#s-na-clear")?.addEventListener("click", () => clearKey("near_ai_api_key"));
  // Enter in a key field saves just that key and shows it as set (badge → Saved,
  // masked placeholder), without discarding other unsaved fields in the modal.
  const saveKeyInline = async (which: "openrouter_api_key" | "vercel_api_key" | "cheaper_inference_api_key" | "abliteration_api_key" | "near_ai_api_key", inputEl: HTMLInputElement) => {
    const val = inputEl.value.trim();
    if (!val) return;
    inputEl.disabled = true;
    try {
      await invoke("save_settings", { args: { [which]: val } });
      const s = await invoke<SettingsView>("get_settings");
      state.keys = { openrouter: s.has_openrouter_key, vercel: s.has_vercel_key, cheaperInference: s.has_cheaper_inference_key, abliteration: s.has_abliteration_key, nearAi: s.has_near_ai_key };
      // A key decides whether a gated provider is listed, so re-read the list.
      state.providers = await invoke<ProviderInfo[]>("list_providers");
      inputEl.value = "";
      inputEl.classList.add("saved");
      inputEl.placeholder = "•••••••••••••• — leave blank to keep";
      const badge = inputEl.closest(".field")?.querySelector(".unset-badge, .saved-badge") as HTMLElement | null;
      if (badge) { badge.textContent = "✓ Saved"; badge.className = "saved-badge"; }
      loadModels();
    } catch (e) {
      alert(String(e));
    } finally {
      inputEl.disabled = false;
    }
  };
  orInput.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); saveKeyInline("openrouter_api_key", orInput); } });
  vcInput.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); saveKeyInline("vercel_api_key", vcInput); } });
  ciInput.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); saveKeyInline("cheaper_inference_api_key", ciInput); } });
  abInput.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); saveKeyInline("abliteration_api_key", abInput); } });
  naInput.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); saveKeyInline("near_ai_api_key", naInput); } });
  // Theme (live-applies on change; persisted by applyTheme).
  bg.querySelector("#s-theme")?.addEventListener("change", (e) =>
    applyTheme((e.target as HTMLSelectElement).value));
  // Runtime services: mode selector + read-only status.
  const svcModeSel = bg.querySelector("#s-services-mode") as HTMLSelectElement;
  const svcEl = bg.querySelector("#s-services") as HTMLElement;
  const dot = (on: boolean) => `<span class="svc-dot ${on ? "on" : ""}"></span>`;
  const svcState = (running: boolean, port: number, mode: string) =>
    running ? `running · 127.0.0.1:${port}` : (mode === "always_on" ? "stopped" : "starts on first use");
  const refreshServices = async () => {
    const s = await invoke<ServicesStatus>("services_status").catch(() => null);
    if (!s) { svcEl.innerHTML = `<span class="unset-badge">Unavailable</span>`; return; }
    svcModeSel.value = s.mode === "always_on" ? "always_on" : "on_demand";
    if (!s.docker) {
      svcEl.innerHTML = `<span class="unset-badge">Docker runtime only — switch Runtime to Docker to run these.</span>`;
      return;
    }
    svcEl.innerHTML =
      `<div class="svc-row">${dot(s.proxy_running)}<b>Intercepting proxy</b>` +
      `<span class="svc-state">${svcState(s.proxy_running, s.proxy_port, s.mode)}</span></div>` +
      `<div class="svc-row">${dot(s.browser_running)}<b>Stealth browser</b>` +
      `<span class="svc-state">${svcState(s.browser_running, s.browser_port, s.mode)}</span></div>`;
  };
  // Persist the mode immediately on change (no restart; affects next runtime prep).
  svcModeSel?.addEventListener("change", async () => {
    await invoke("save_settings", { args: { services_mode: svcModeSel.value } }).catch((e) => alert(String(e)));
  });
  // Security tab: React + shadcn. Mounted into its pane while the rest of the
  // dialog is still vanilla — Settings converts a tab at a time.
  void (async () => {
    const host = bg.querySelector("#s-security-mount");
    if (!host) return;
    const [{ createRoot }, { createElement }, { SecurityTab }] = await Promise.all([
      import("react-dom/client"),
      import("react"),
      import("./react/settings/SecurityTab"),
    ]);
    const root = createRoot(host as HTMLElement);
    // createElement, NOT SecurityTab({...}): calling a component directly runs
    // its hooks outside React's render phase, which throws and leaves the pane
    // blank.
    root.render(
      createElement(SecurityTab, {
        warnWithoutVpn: state.warnWithoutVpn,
        onWarnChange: (v) => {
          state.warnWithoutVpn = v;
          void invoke("save_settings", { args: { warn_without_vpn: v } }).catch((e) => alert(String(e)));
        },
        limitRuntimeMount: state.limitRuntimeMount,
        onMountChange: (v) => {
          state.limitRuntimeMount = v;
          void invoke("save_settings", { args: { limit_runtime_mount: v } }).catch((e) => alert(String(e)));
        },
        allowHostCommands: state.allowHostCommands,
        onHostCommandsChange: (v) => {
          state.allowHostCommands = v;
          void invoke("save_settings", { args: { allow_host_commands: v } }).catch((e) => alert(String(e)));
        },
        checkVpn: () => invoke<VpnStatus>("vpn_status"),
        describeVpn,
      }),
    );
    bg.addEventListener("hacksor:closed", () => setTimeout(() => root.unmount(), 0), { once: true });
  })();

  refreshServices();
  // Tab switching.
  bg.querySelectorAll(".tab-btn").forEach((tb) => tb.addEventListener("click", () => {
    const tab = (tb as HTMLElement).dataset.tab;
    bg.querySelectorAll(".tab-btn").forEach((x) => x.classList.toggle("active", x === tb));
    bg.querySelectorAll(".tab-pane").forEach((p) => (p as HTMLElement).classList.toggle("active", (p as HTMLElement).dataset.pane === tab));
  }));
  const kaliStatusEl = bg.querySelector("#s-kali-status") as HTMLElement;
  const refreshKali = async () => {
    const st = await invoke<{ docker: boolean; running: boolean }>("kali_status").catch(() => ({ docker: false, running: false }));
    kaliStatusEl.textContent = !st.docker ? "· Docker not found" : st.running ? "· running (auto)" : "· starts on first message";
    kaliStatusEl.className = st.running ? "saved-badge" : "unset-badge";
  };
  refreshKali();
  // Version + update check. A failed check reports WHY instead of claiming the
  // app is up to date, which is the one answer that must never be guessed.
  const verEl = bg.querySelector("#s-ver") as HTMLInputElement;
  const verBadge = bg.querySelector("#s-ver-badge") as HTMLElement;
  const verNote = bg.querySelector("#s-ver-note") as HTMLElement;
  let latestUrl = "";
  let latestNotes = "";
  const refreshVersion = async () => {
    verBadge.textContent = "checking…";
    verBadge.className = "unset-badge";
    verNote.textContent = "";
    const st = await invoke<UpdateStatus>("check_update").catch((e) => ({
      current: "", latest: "", up_to_date: false, url: "", notes: "", error: String(e),
    } as UpdateStatus));
    verEl.value = `Hacksor ${st.current || "?"}`;
    latestUrl = st.url;
    latestNotes = st.notes;
    if (st.error) {
      verBadge.textContent = "· check failed";
      verBadge.className = "unset-badge";
      verNote.textContent = st.error;
      return;
    }
    if (st.up_to_date) {
      verBadge.textContent = "· up to date";
      verBadge.className = "saved-badge";
      return;
    }
    verBadge.textContent = `· ${st.latest} available`;
    verBadge.className = "unset-badge";
    verNote.innerHTML = `<b>${escapeHtml(st.latest)}</b> is out. <a href="#" id="s-ver-get">See what changed and download</a>.`;
    verNote.querySelector("#s-ver-get")?.addEventListener("click", (e) => {
      e.preventDefault();
      openReleaseNotes(`Hacksor ${st.latest}`, `You are running ${st.current}.`, latestNotes || "See the release page for details.", latestUrl);
    });
  };
  refreshVersion();
  bg.querySelector("#s-ver-check")!.addEventListener("click", () => { void refreshVersion(); });
  bg.querySelector("#s-ver-notes")!.addEventListener("click", async () => {
    const rn = await invoke<ReleaseNotes>("current_release_notes").catch(() => null);
    if (rn && rn.notes.trim()) openReleaseNotes(`What's new in ${rn.version}`, "", rn.notes);
    else openReleaseNotes("Release notes", "", "No notes are bundled with this build (a local build between releases).");
  });

  // Runtime image freshness. Hacksor pulls a newer image automatically on
  // startup; this is the manual lever and the explanation.
  const imgEl = bg.querySelector("#s-img") as HTMLInputElement;
  const imgNote = bg.querySelector("#s-img-note") as HTMLElement;
  const imgBtn = bg.querySelector("#s-img-pull") as HTMLButtonElement;
  interface RuntimeImageStatus {
    image: string; local: string; remote: string;
    up_to_date: boolean; update_available: boolean; error: string;
  }
  const short = (d: string) => (d.startsWith("sha256:") ? d.slice(7, 19) : d.slice(0, 12));
  const refreshImg = async () => {
    imgNote.textContent = "Checking the registry…";
    const st = await invoke<RuntimeImageStatus>("runtime_image_check").catch(() => null);
    if (!st) { imgNote.textContent = "Could not check the runtime image."; return; }
    imgEl.value = st.image || "Runtime image (built locally)";
    imgBtn.hidden = !st.image;
    if (st.error) {
      imgNote.textContent = `Could not check for a newer image: ${st.error}. The image you have keeps working.`;
    } else if (!st.image) {
      imgNote.textContent = "This build has no prebuilt image configured, so the runtime is built from the Dockerfile.";
    } else if (st.update_available) {
      imgNote.textContent = st.local
        ? `A newer image is available (${short(st.remote)}, you have ${short(st.local)}). Hacksor downloads it in the background and uses it next time you start.`
        : `Your image was not pulled by Hacksor, so its contents are unknown. ${short(st.remote)} is downloading in the background, or pull it now.`;
    } else {
      imgNote.textContent = `Up to date (${short(st.local)}).`;
    }
  };
  refreshImg();
  imgBtn.addEventListener("click", async () => {
    const label = imgBtn.textContent;
    imgBtn.textContent = "Pulling… (watch the banner)";
    imgBtn.disabled = true;
    try {
      await invoke("pull_runtime_update");
      imgNote.textContent = "Downloaded. Quit and relaunch Hacksor to run on it.";
    } catch (e) {
      imgNote.textContent = String(e);
    } finally {
      imgBtn.textContent = label;
      imgBtn.disabled = false;
      refreshImg();
    }
  });

  const rtStatusEl = bg.querySelector("#s-rt-status") as HTMLElement;
  const refreshRt = async () => {
    const st = await invoke<{ docker: boolean; image: boolean; running: boolean }>("runtime_status").catch(() => ({ docker: false, image: false, running: false }));
    rtStatusEl.textContent = !st.docker ? "· Docker not found" : st.running ? "· container running" : st.image ? "· image built" : "· image not built";
    rtStatusEl.className = st.image ? "saved-badge" : "unset-badge";
  };
  refreshRt();
  bg.querySelector("#s-rt-build")!.addEventListener("click", async (e) => {
    const btn = e.target as HTMLButtonElement;
    const label = btn.textContent;
    btn.textContent = "Rebuilding… (a few minutes)";
    btn.disabled = true;
    try {
      await invoke("rebuild_runtime");
      btn.textContent = label;
    } catch (err) {
      rtStatusEl.textContent = "· " + String(err).slice(0, 80);
    } finally {
      btn.disabled = false;
      refreshRt();
    }
  });

  // Editable Dockerfile + system prompt. Load current content, and wire
  // Save/Reset. Empty content on save reverts to the built-in default.
  type Editable = { text: string; is_custom: boolean };
  const wireEditor = (cmd: string, saveCmd: string, ta: HTMLTextAreaElement, badge: HTMLElement, saveBtn: HTMLElement, resetBtn: HTMLElement, lang?: string) => {
    const setBadge = (custom: boolean) => {
      badge.textContent = custom ? "· customized" : "· default";
      badge.className = custom ? "saved-badge" : "unset-badge";
    };
    const hl = lang ? attachHighlight(ta, lang) : null;
    const load = () =>
      invoke<Editable>(cmd)
        .then((v) => { ta.value = v.text; setBadge(v.is_custom); hl?.(); })
        .catch(() => { ta.value = ""; ta.placeholder = "(failed to load)"; });
    load();
    saveBtn.addEventListener("click", async () => {
      const t = saveBtn.textContent;
      saveBtn.textContent = "Saved ✓";
      try { await invoke(saveCmd, { content: ta.value }); setBadge(!!ta.value.trim()); }
      catch (err) { saveBtn.textContent = "Save failed"; console.error(err); }
      setTimeout(() => (saveBtn.textContent = t), 1200);
    });
    resetBtn.addEventListener("click", async () => {
      await invoke(saveCmd, { content: "" }).catch(() => {});
      await load();
    });
  };
  wireEditor("get_dockerfile", "save_dockerfile",
    bg.querySelector("#s-dockerfile") as HTMLTextAreaElement,
    bg.querySelector("#s-df-badge") as HTMLElement,
    bg.querySelector("#s-df-save") as HTMLElement,
    bg.querySelector("#s-df-reset") as HTMLElement,
    "dockerfile");
  wireEditor("get_persona", "save_persona",
    bg.querySelector("#s-persona") as HTMLTextAreaElement,
    bg.querySelector("#s-persona-badge") as HTMLElement,
    bg.querySelector("#s-persona-save") as HTMLElement,
    bg.querySelector("#s-persona-reset") as HTMLElement);
  const ocxStatusEl = bg.querySelector("#s-ocx-status") as HTMLElement;
  const refreshOcx = async () => {
    const st = await invoke<{ installed: boolean; running: boolean }>("opencodex_status").catch(() => ({ installed: false, running: false }));
    ocxStatusEl.textContent = !st.installed ? "· not installed" : st.running ? "· running" : "· installed (stopped)";
    ocxStatusEl.className = st.running ? "saved-badge" : "unset-badge";
  };
  refreshOcx();
  bg.querySelector("#s-ocx-setup")!.addEventListener("click", async () => {
    await invoke("open_opencodex_setup").catch((e) => { ocxStatusEl.textContent = "· " + e; });
    setTimeout(refreshOcx, 1500);
  });

  // Provider wrapper: add a key for any upstream via OpenCodex.
  const OCX_PROVIDERS: { id: string; name: string; hint: string; keyless?: boolean }[] = [
    // OpenRouter + Vercel have their own key fields above; not repeated here.
    { id: "openai", name: "OpenAI (GPT)", hint: "sk-..." },
    { id: "anthropic", name: "Anthropic (Claude)", hint: "sk-ant-..." },
    { id: "google", name: "Google Gemini", hint: "AIza..." },
    { id: "groq", name: "Groq", hint: "gsk_..." },
    { id: "deepseek", name: "DeepSeek", hint: "sk-..." },
    { id: "together", name: "Together AI", hint: "..." },
    { id: "xai", name: "xAI (Grok)", hint: "xai-..." },
    { id: "ollama", name: "Ollama (local)", hint: "no key needed", keyless: true },
  ];
  const provList = bg.querySelector("#s-prov-list") as HTMLElement;
  provList.innerHTML = "";
  for (const p of OCX_PROVIDERS) {
    const row = el("div", "prov-row");
    row.innerHTML =
      `<span class="prov-name">${escapeHtml(p.name)}</span>` +
      (p.keyless
        ? `<span class="prov-note">${escapeHtml(p.hint)}</span>`
        : `<input class="prov-key" type="password" placeholder="${escapeHtml(p.hint)}" />`) +
      `<button class="prov-add ghost">Add</button>`;
    const btn = row.querySelector(".prov-add") as HTMLButtonElement;
    btn.addEventListener("click", async () => {
      const key = (row.querySelector(".prov-key") as HTMLInputElement | null)?.value?.trim() ?? "";
      if (!p.keyless && !key) { btn.textContent = "Enter key"; setTimeout(() => (btn.textContent = "Add"), 1200); return; }
      btn.textContent = "Adding…"; btn.disabled = true;
      try {
        await invoke("ocx_add_provider", { provider: p.id, key });
        btn.textContent = "✓ Added";
        const inp = row.querySelector(".prov-key") as HTMLInputElement | null; if (inp) inp.value = "";
        refreshOcx();
      } catch (e) {
        btn.textContent = "Failed"; row.title = String(e);
      } finally {
        btn.disabled = false;
        setTimeout(() => (btn.textContent = "Add"), 1600);
      }
    });
    provList.appendChild(row);
  }
  const close = () => {
    document.removeEventListener("keydown", onEsc);
    bg.remove();
  };
  const onEsc = (e: KeyboardEvent) => {
    if (e.key === "Escape") { e.preventDefault(); close(); }
  };
  document.addEventListener("keydown", onEsc);
  bg.addEventListener("mousedown", (e) => { if (e.target === bg) close(); });
  bg.querySelector("#s-close")!.addEventListener("click", close);
  bg.querySelector("#s-cancel")?.addEventListener("click", close);
  bg.querySelector("#s-save")!.addEventListener("click", async () => {
    const prevRuntime = state.runtime;
    const newRuntime = (bg.querySelector("#s-runtime") as HTMLSelectElement).value;
    await invoke("save_settings", {
      args: {
        openrouter_api_key: orInput.value ? orInput.value : null,
        vercel_api_key: vcInput.value ? vcInput.value : null,
        cheaper_inference_api_key: ciInput.value ? ciInput.value : null,
        abliteration_api_key: abInput.value ? abInput.value : null,
        near_ai_api_key: naInput.value ? naInput.value : null,
        personality: persSel.value,
        custom_instructions: (bg.querySelector("#s-custom") as HTMLTextAreaElement).value,
        working_dir: dirInput.value || null,
        kali_mode: (bg.querySelector("#s-kali") as HTMLInputElement).checked,
        runtime: newRuntime,
      },
    });
    const s = await invoke<SettingsView>("get_settings");
    state.keys = { openrouter: s.has_openrouter_key, vercel: s.has_vercel_key, cheaperInference: s.has_cheaper_inference_key, abliteration: s.has_abliteration_key, nearAi: s.has_near_ai_key };
    // A key decides whether a gated provider is listed, so re-read the list.
    state.providers = await invoke<ProviderInfo[]>("list_providers");
    state.personality = s.personality;
    state.customInstructions = s.custom_instructions ?? "";
    state.workingDir = s.working_dir;
    state.kaliMode = s.kali_mode;
    state.runtime = s.runtime;
    updateHint();
    close();
    loadRecents(); // disk-only; don't make it wait on the catalog either
    await loadModels();
    // Provision the runtime up front (download/build + start) so it's ready
    // before the first message. Idempotent, so safe whenever Docker is selected.
    void prevRuntime;
    if (state.runtime === "docker") prepareRuntime();
  });
}

// ---------------------------------------------------------------- version + updates

interface UpdateStatus {
  current: string;
  latest: string;
  up_to_date: boolean;
  url: string;
  notes: string;
  error: string;
}
interface ReleaseNotes { version: string; notes: string; previous: string; }

// Show a release-notes panel. Used both for "what changed in the version you
// just launched" and for "what a newer version brings".
function openReleaseNotes(title: string, sub: string, markdown: string, download?: string) {
  const bg = el("div", "modal-bg");
  bg.innerHTML = `
    <div class="modal wide">
      <button class="modal-close" id="rn-close" title="Close (Esc)">✕</button>
      <h2>${escapeHtml(title)}</h2>
      ${sub ? `<p>${escapeHtml(sub)}</p>` : ""}
      <div class="rn-body" id="rn-body"></div>
      <div class="actions">
        ${download ? `<button id="rn-get" class="primary">Download</button>` : ""}
        <button id="rn-ok" class="ghost">Close</button>
      </div>
    </div>`;
  app.appendChild(bg);
  (bg.querySelector("#rn-body") as HTMLElement).innerHTML = renderMd(markdown);
  const close = () => { document.removeEventListener("keydown", esc); bg.remove(); };
  const esc = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); close(); } };
  document.addEventListener("keydown", esc);
  bg.addEventListener("mousedown", (e) => { if (e.target === bg) close(); });
  bg.querySelector("#rn-close")!.addEventListener("click", close);
  bg.querySelector("#rn-ok")!.addEventListener("click", close);
  if (download) {
    const get = bg.querySelector("#rn-get") as HTMLButtonElement;
    get.addEventListener("click", async () => {
      // Install in place when this build has the updater configured (release
      // builds do; a local build does not), and fall back to the download page
      // otherwise rather than leaving the button dead.
      get.disabled = true;
      const was = get.textContent;
      try {
        const up = await checkUpdate();
        if (up) {
          get.textContent = "Downloading…";
          await up.downloadAndInstall((p) => {
            if (p.event === "Progress") get.textContent = "Downloading…";
            if (p.event === "Finished") get.textContent = "Restarting…";
          });
          await relaunch();
          return;
        }
      } catch { /* not configured, offline, or unsigned: fall through */ }
      get.disabled = false;
      get.textContent = was;
      invoke("open_release_page", { url: download }).catch(() => {});
    });
  }
}

// On the first launch after an update, show what changed. The backend returns
// nothing on a fresh install (there is no "before") and nothing once the
// version has been acknowledged, so this fires exactly once per update.
async function showUpdateNotesOnce() {
  try {
    const rn = await invoke<ReleaseNotes | null>("pending_release_notes");
    if (!rn || !rn.notes.trim()) return;
    openReleaseNotes(`What's new in ${rn.version}`, `Updated from ${rn.previous}.`, rn.notes);
    // Acknowledge only once it is actually on screen: a crash before this point
    // means the notes are shown again next launch rather than lost.
    await invoke("ack_version").catch(() => {});
  } catch { /* never block startup on this */ }
}

// ---------------------------------------------------------------- render helpers

/// `fast` skips syntax highlighting — use it for streaming repaints, where the
/// output is replaced again milliseconds later (see markedFast).
function renderMd(s: string, fast = false): string {
  return (fast ? markedFast : marked).parse(s) as string;
}
function renderDiff(diff: string): string {
  return diff.split("\n").map((line) => {
    const e = escapeHtml(line);
    if (line.startsWith("+")) return `<span class="add">${e}</span>`;
    if (line.startsWith("-")) return `<span class="del">${e}</span>`;
    if (line.startsWith("@@")) return `<span class="hunk">${e}</span>`;
    return e;
  }).join("\n");
}

// ---------------------------------------------------------------- custom right-click menu

function popupAt(x: number, y: number, panel: HTMLElement) {
  closeMenu();
  panel.classList.add("menu");
  document.body.appendChild(panel);
  const pw = panel.offsetWidth, ph = panel.offsetHeight;
  panel.style.left = Math.min(x, window.innerWidth - pw - 12) + "px";
  panel.style.top = Math.min(y, window.innerHeight - ph - 12) + "px";
  openPanel = panel;
  setTimeout(() => {
    document.addEventListener("mousedown", onDocDown, true);
    document.addEventListener("keydown", onMenuEsc, true);
  }, 0);
}

window.addEventListener("contextmenu", (e) => {
  e.preventDefault();
  const target = e.target as HTMLElement;
  const panel = el("div", "menu-list");
  const add = (label: string, fn: () => void, danger = false) => {
    const b = el("button", "menu-item ctx" + (danger ? " danger" : ""), label);
    b.onclick = () => { closeMenu(); fn(); };
    panel.appendChild(b);
  };
  const sess = target.closest(".item2") as HTMLElement | null;
  const bubble = target.closest(".bubble") as HTMLElement | null;
  const editable = target.closest("textarea, input") as HTMLElement | null;

  if (editable) {
    add("Paste", async () => {
      try {
        const t = await navigator.clipboard.readText();
        const ta = editable as HTMLTextAreaElement;
        const start = ta.selectionStart ?? ta.value.length;
        ta.value = ta.value.slice(0, start) + t + ta.value.slice(ta.selectionEnd ?? start);
        ta.dispatchEvent(new Event("input"));
      } catch {}
    });
    add("Select all", () => (editable as HTMLTextAreaElement).select());
  } else if (sess) {
    const s = state.sessions.find((x) => x.id === sess.dataset.id);
    add("New chat", () => newSession());
    if (s?.archived) {
      add("Restore", () => unarchiveSession(sess.dataset.id!, true));
      add("Delete permanently", () => deleteSession(sess.dataset.id!), true);
    } else if (s) {
      const tid = sess.dataset.tid;
      add(tid && pinnedIds.has(tid) ? "Unpin" : "Pin", () => togglePin(tid));
      add("Rename", () => renameSession(s.id));
      add("Export to Markdown", () => exportChat(s));
      // Markdown is for reading elsewhere; this is for CONTINUING elsewhere.
      add("Export session (portable)…", () =>
        openExportDialog({ key: s.id, tid: s.threadId, title: s.title }));
      add("Archive chat", () => archiveSession(s.id));
    } else {
      const tid = sess.dataset.tid;
      add(tid && pinnedIds.has(tid) ? "Unpin" : "Pin", () => togglePin(tid));
      if (tid) {
        add("Export session (portable)…", () =>
          openExportDialog({
            key: tid,
            tid,
            title: storedTitle(tid) || sess.querySelector(".chat-title")?.textContent?.trim() || "session",
          }));
      }
      if (tid) add("Archive chat", () => { archivedIds.add(tid); saveSet("hacksor-archived", archivedIds); renderSidebar(); });
    }
  } else if (bubble) {
    add("Copy", () => navigator.clipboard?.writeText(bubble.innerText).catch(() => {}));
    add("New chat", () => newSession());
  } else {
    add("New chat", () => newSession());
    add("New security sub-task", () => newSession("task"));
    add("New validation task", () => newSession("validate"));
    add("Toggle sidebar", () => toggleSidebar());
    add("Settings", () => openSettings());
  }
  popupAt(e.clientX, e.clientY, panel);
});

boot().catch((e) => addError(activeSession(), String(e)));
