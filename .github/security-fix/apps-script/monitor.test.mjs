// Offline tests for Code.gs: Apps Script services are replaced with small fakes.
// Run with: node --test monitor.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const CODE = fs.readFileSync(fileURLToPath(new URL("./Code.gs", import.meta.url)), "utf8");
const plain = (value) => JSON.parse(JSON.stringify(value));

function load(route = () => ({ code: 404, body: "" }), properties = {}) {
  const requests = [];
  const sheets = {};
  const makeSheet = () => {
    const rows = [];
    const sheet = {
      rows,
      getLastRow: () => rows.length,
      getRange: (row, col, numRows = 1, numCols = 1) => {
        const range = {
          setValues: (values) => {
            values.forEach((value, i) => (rows[row - 1 + i] = value));
            return range;
          },
          getValues: () => rows.slice(row - 1, row - 1 + numRows).map((r) => r.slice(col - 1, col - 1 + numCols)),
          getValue: () => (rows[row - 1] || [])[col - 1] ?? "",
          setValue: (value) => {
            rows[row - 1] = rows[row - 1] || [];
            rows[row - 1][col - 1] = value;
            return range;
          },
          setFontWeight: () => range,
          setNumberFormat: () => range,
        };
        return range;
      },
      clearContents: () => (rows.length = 0, sheet),
      hideSheet: () => sheet,
      setFrozenRows: () => sheet,
      appendRow: (row) => (rows.push(row), sheet),
      deleteRows: () => sheet,
    };
    return sheet;
  };
  const ctx = vm.createContext({
    console: { log: () => {}, warn: () => {} },
    Utilities: {
      sleep: () => {},
      unzip: (blob) => blob.files,
      DigestAlgorithm: { SHA_256: "sha256" },
      Charset: { UTF_8: "utf8" },
      computeDigest: () => Array.from({ length: 32 }, (_, i) => i),
    },
    UrlFetchApp: {
      fetch: (url, options = {}) => {
        requests.push({ url, options });
        const { code = 200, body = "", headers = {}, blob = null } = route(url, options);
        return {
          getResponseCode: () => code,
          getContentText: () => (typeof body === "string" ? body : JSON.stringify(body)),
          getAllHeaders: () => headers,
          getBlob: () => blob,
        };
      },
    },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (key) => properties[key] ?? null }) },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock: () => {} }) },
    ScriptApp: {},
    SpreadsheetApp: {
      flush: () => {},
      getActiveSpreadsheet: () => ({
        getSheetByName: (name) => sheets[name] || null,
        insertSheet: (name) => (sheets[name] = makeSheet()),
      }),
    },
  });
  vm.runInContext(CODE, ctx);
  return { ctx, requests, sheets };
}

const A = "GHSA-aaaa-aaaa-aaaa";
const B = "GHSA-bbbb-bbbb-bbbb";
const NOW = "2026-10-23T12:00:00.000Z";
const hoursAgo = (hours) => new Date(Date.parse(NOW) - hours * 3600 * 1000).toISOString();
// A scan of main only, or of the given branches; null stands for a branch whose scan failed.
const reportOf = (branches, extra = {}) => ({
  scannedAt: NOW,
  branches: Object.fromEntries(Object.entries(branches).map(([branch, ids]) => [branch, { sha: `sha-${branch}`, findings: ids && ids.map((id) => ({ id })) }])),
  listed: null,
  failures: [],
  errors: [],
  ...extra,
});
const report = (ids, extra = {}) => reportOf({ main: ids }, extra);
// A grouped finding as scan_ reports it.
const finding = (id, extra = {}) => ({ id, severity: "high", title: `title ${id}`, url: `https://github.com/advisories/${id}`, packages: ["ws"], patched: ["ws >=8.23.0"], ...extra });
const payloads = (requests) => requests.filter((r) => r.url.endsWith("/dispatches")).map((r) => JSON.parse(r.options.payload));
// The fork's newest fix runs, none of them going, as the monitor reads them before it starts one.
const idle = (url) => (url.includes("/actions/workflows/security-fix-agent.yml/runs?per_page=20") ? { body: { workflow_runs: [{ id: 5, status: "completed" }] } } : null);
const dispatchOk = (url) => (url.endsWith("/dispatches") ? { code: 204 } : idle(url) || { code: 404 });

test("a start is counted per advisory, and older timestamp-only state counts as one attempt", () => {
  const { ctx, requests } = load(dispatchOk);
  const out = ctx.startFixes_(report([A, B]), { fixes: { A: "unused", [A]: hoursAgo(30) } }, { mode: "live", token: "t", preview: false });
  assert.equal(payloads(requests).length, 1);
  assert.deepEqual(payloads(requests)[0], { ref: "main", inputs: { advisories: `${A},${B}`, ref: "main", base_branch: "main", dry_run: "false", force: "false" } });
  assert.deepEqual(plain(out.fixes), { main: { [A]: { lastStartedAt: NOW, attempts: 2, mode: "live" }, [B]: { lastStartedAt: NOW, attempts: 1, mode: "live" } } });
  assert.equal(out.summary, `started for ${A}, ${B} on main (live)`);
});

test("after the last attempt the agent is not started again and one message says so", () => {
  const { ctx, requests } = load(dispatchOk);
  const previous = { fixes: { [A]: { lastStartedAt: hoursAgo(25), attempts: 3 } } };
  const first = ctx.startFixes_(report([A]), previous, { mode: "live", token: "t", preview: false });
  assert.equal(requests.length, 0);
  assert.equal(first.messages.length, 1);
  assert.match(first.messages[0], new RegExp(`^Security fix agent stopped for ${A} on main: it worked on it 3 times and upstream main still reports it\\.`));
  assert.equal(first.summary, `stopped for ${A} on main`);
  const second = ctx.startFixes_(report([A]), { fixes: plain(first.fixes) }, { mode: "live", token: "t", preview: false });
  assert.equal(second.messages.length, 0);
  assert.equal(second.summary, "nothing new");
});

test("the attempt count resets when upstream main stops reporting the advisory", () => {
  const { ctx } = load(dispatchOk);
  const previous = { fixes: { [A]: { lastStartedAt: hoursAgo(25), attempts: 3, stoppedAt: hoursAgo(1) } } };
  const gone = ctx.startFixes_(report([]), previous, { mode: "live", token: "t", preview: false });
  assert.deepEqual(plain(gone.fixes), { main: {} });
  const back = ctx.startFixes_(report([A]), { fixes: plain(gone.fixes) }, { mode: "live", token: "t", preview: false });
  assert.equal(plain(back.fixes).main[A].attempts, 1);
});

test("within a day of the last start nothing happens; off mode is silent; previews only describe what would happen", () => {
  const { ctx, requests } = load(dispatchOk);
  const recent = { fixes: { [A]: { lastStartedAt: hoursAgo(5), attempts: 3 } } };
  assert.deepEqual(plain(ctx.startFixes_(report([A]), recent, { mode: "live", token: "t", preview: false }).messages), []);
  const used = { fixes: { [A]: { lastStartedAt: hoursAgo(30), attempts: 3 } } };
  assert.equal(ctx.startFixes_(report([A]), used, { mode: "off", token: "t", preview: false }).messages.length, 0);
  const preview = ctx.startFixes_(report([A, B]), used, { mode: "live", token: "t", preview: true });
  assert.equal(preview.summary, `would start for ${B} on main (live); stopped for ${A} on main`);
  assert.equal(preview.messages.length, 1, "a preview shows the stop message it would send");
  assert.equal(payloads(requests).length, 0);
  const { ctx: busy } = load((url) => (url.includes("/runs?per_page=20") ? { body: { workflow_runs: [{ id: 9, status: "in_progress" }] } } : { code: 404 }));
  assert.equal(busy.startFixes_(report([B]), {}, { mode: "live", token: "t", preview: true }).summary, `would wait for run 9: ${B} on main`);
});

test("attempts count per mode, and a failed start leaves the count alone", () => {
  const { ctx, requests } = load(dispatchOk);
  const dryRunUsed = { fixes: { [A]: { lastStartedAt: hoursAgo(30), attempts: 3, mode: "dry-run", stoppedAt: hoursAgo(1) } } };
  const live = ctx.startFixes_(report([A]), dryRunUsed, { mode: "live", token: "t", preview: false });
  assert.deepEqual(plain(live.fixes).main[A], { lastStartedAt: NOW, attempts: 1, mode: "live" });
  assert.equal(payloads(requests).length, 1);
  const { ctx: failing } = load((url) => (url.endsWith("/dispatches") ? { code: 422 } : idle(url) || { code: 404 }));
  const r = report([A]);
  const kept = { fixes: { main: { [A]: { lastStartedAt: hoursAgo(30), attempts: 1, mode: "live" } } } };
  const out = failing.startFixes_(r, kept, { mode: "live", token: "t", preview: false });
  assert.deepEqual(plain(out.fixes), plain(kept.fixes));
  assert.deepEqual(plain(r.errors), ["Fix agent: starting the workflow for main failed with HTTP 422"]);
  assert.equal(out.summary, "start failed for main");
});

function fixRunsRoute(summaries) {
  return (url, options) => {
    if (url.includes("/actions/workflows/security-fix-agent.yml/runs")) {
      return {
        body: {
          workflow_runs: [
            { id: 202, run_started_at: hoursAgo(1), display_title: `Security fix: ${B} (dry run)`, conclusion: "success", html_url: "https://run/202" },
            { id: 201, run_started_at: hoursAgo(2), display_title: `Security fix: ${A}`, conclusion: "failure", html_url: "https://run/201" },
          ],
        },
      };
    }
    if (url.includes("/runs/201/artifacts")) return { body: { artifacts: [] } };
    if (url.includes("/runs/202/artifacts")) return { body: { artifacts: [{ id: 9, name: "security-fix-summary", expired: false }] } };
    if (url.endsWith("/actions/artifacts/9/zip")) {
      assert.equal(options.followRedirects, false);
      return { code: 302, headers: { Location: "https://blob.example/9" } };
    }
    if (url === "https://blob.example/9") {
      assert.equal(options.headers, undefined, "the signed download URL must not receive the GitHub token");
      return { blob: { files: [{ getName: () => "summary.json", getDataAsString: () => JSON.stringify(summaries[202]) }] } };
    }
    return { code: 404 };
  };
}

const summary202 = {
  version: 1,
  runId: 202,
  dryRun: true,
  requested: [B],
  targets: [B],
  status: "pr_open",
  action: "pr",
  title: "Raise b",
  url: "",
  tokens: { total: 524241, uncached: 59776, input: 520962, cachedInput: 464465, output: 3279 },
  agentSeconds: 218,
  reasons: [],
};

test("finished fix runs are recorded once each, oldest first, from their summary files", () => {
  const { ctx, sheets } = load(fixRunsRoute({ 202: summary202 }));
  const r = report([]);
  const out = ctx.recordFixRuns_(r, {}, "fix-token", {}, Date.now());
  assert.deepEqual(plain(r.errors), []);
  assert.equal(out.count, 2);
  assert.deepEqual(plain(out.recorded), [201, 202]);
  const rows = plain(sheets["Fix runs"].rows);
  assert.deepEqual(rows[0], ["Started (UTC)", "Mode", "Advisories", "Outcome", "PR or branch", "Tokens", "Cached input tokens", "Output tokens", "Agent minutes", "Run", "Branch"]);
  assert.deepEqual(rows[1], [hoursAgo(2), "live", A, "failure (no summary)", "", "", "", "", "", "https://run/201", "main"]);
  assert.deepEqual(rows[2], [hoursAgo(1), "dry run", B, "pr_open", "", 59776, 464465, 3279, 3.6, "https://run/202", "main"]);
  const again = ctx.recordFixRuns_(report([]), { fixRunsRecorded: [201, 202] }, "fix-token", {}, Date.now());
  assert.equal(again.count, 0);
  assert.equal(sheets["Fix runs"].rows.length, 3);
});

test("runs skipped by the workflow's limits produce at most one message a day", () => {
  const limited = { ...summary202, status: "cooldown", tokens: null, agentSeconds: null };
  const { ctx } = load(fixRunsRoute({ 202: limited }));
  const backfill = ctx.recordFixRuns_(report([]), {}, "fix-token", {}, Date.now());
  assert.equal(backfill.messages.length, 0, "runs found on the first recording are history, not a loop");
  const { ctx: later } = load(fixRunsRoute({ 202: limited }));
  const first = later.recordFixRuns_(report([]), { fixRunsRecorded: [201] }, "fix-token", {}, Date.now());
  assert.equal(first.messages.length, 1);
  assert.match(first.messages[0], /^Security fix agent skipped 1 run\(s\) because of its limits/);
  assert.equal(first.limitAlertAt, NOW);
  const { ctx: next } = load(fixRunsRoute({ 202: limited }));
  const quiet = next.recordFixRuns_(report([]), { fixRunsRecorded: [201], fixLimitAlertAt: hoursAgo(3) }, "fix-token", {}, Date.now());
  assert.equal(quiet.messages.length, 0);
  const budget = { ...limited, status: "token_budget" };
  const { ctx: overBudget } = load(fixRunsRoute({ 202: budget }));
  const budgetSkip = overBudget.recordFixRuns_(report([]), { fixRunsRecorded: [201] }, "fix-token", {}, Date.now());
  assert.equal(budgetSkip.messages.length, 0, "the workflow posts its own message when the token budget is used up");
});

test("a GitHub failure while recording is reported as a scan error and records nothing", () => {
  const { ctx, sheets } = load(() => ({ code: 500 }));
  const r = report([]);
  const out = ctx.recordFixRuns_(r, { fixRunsRecorded: [1] }, "fix-token", {}, Date.now());
  assert.equal(out.recorded, null);
  assert.match(r.errors[0], /^Fix runs log: GitHub GET repos\/sahandilshan\/thunder\/actions\/workflows\/security-fix-agent.yml\/runs: HTTP 500$/);
  assert.equal(sheets["Fix runs"], undefined);
  assert.equal(ctx.recordFixRuns_(report([]), {}, "", {}, Date.now()).recorded, null, "nothing is recorded without FIX_DISPATCH_TOKEN");
});

test("job logs are still downloaded through the shared redirect helper", () => {
  const { ctx } = load((url, options) =>
    url.endsWith("/actions/jobs/7/logs") ? { code: 302, headers: { location: "https://blob.example/log" } } : url === "https://blob.example/log" && !options.headers ? { body: "GHSA-aaaa-aaaa-aaaa failed" } : { code: 404 },
  );
  assert.equal(ctx.jobLog_(7, "t"), "GHSA-aaaa-aaaa-aaaa failed");
});

test("one alert per advisory across packages, then a reminder after 12 hours, both mentioning no one", () => {
  const { ctx } = load();
  const main = ctx.groupFindings_([
    { id: A, package: "vite", severity: "high", title: "t", url: "u", patched: ">=8.1.6" },
    { id: A, package: "launch-editor", severity: "high", title: "t", url: "u", patched: ">=2.14.2" },
  ]);
  const at = (hours) => ({ scannedAt: new Date(Date.parse(NOW) + hours * 3600 * 1000).toISOString(), branches: { main: { sha: "abc", findings: main } }, listed: null, failures: [], errors: [] });
  const first = ctx.planNotifications_(at(0), { version: 1 });
  assert.equal(first.messages.length, 1);
  assert.match(first.messages[0], /^Upstream main: HIGH launch-editor, vite/);
  assert.equal(ctx.planNotifications_(at(0.5), plain(first.state)).messages.length, 0);
  const reminder = ctx.planNotifications_(at(12), plain(first.state));
  assert.match(reminder.messages[0], /^Reminder: still not fixed on upstream main\./);
  const changed = ctx.groupFindings_([{ id: A, package: "vite", severity: "critical", title: "t", url: "u", patched: ">=8.1.6" }]);
  const raised = ctx.planNotifications_({ ...at(1), branches: { main: { sha: "abc", findings: changed } } }, plain(first.state));
  assert.match(raised.messages[0], /^Advisory details changed since the last alert\./);
});

test("the limit message comes back after 24 hours", () => {
  const limited = { ...summary202, status: "daily_limit", tokens: null, agentSeconds: null };
  const { ctx } = load(fixRunsRoute({ 202: limited }));
  const out = ctx.recordFixRuns_(report([]), { fixRunsRecorded: [201], fixLimitAlertAt: hoursAgo(25) }, "fix-token", {}, Date.now());
  assert.equal(out.messages.length, 1);
});

test("an advisory a run skipped without the agent gets its attempt back, in that run's mode only", () => {
  const skipped = { ...summary202, dryRun: false, requested: [A, B], targets: [B], status: "pr_open" };
  const { ctx } = load(fixRunsRoute({ 202: skipped }));
  const fixes = {
    main: {
      [A]: { lastStartedAt: hoursAgo(2), attempts: 3, mode: "live", stoppedAt: hoursAgo(1) },
      [B]: { lastStartedAt: hoursAgo(2), attempts: 2, mode: "live" },
    },
  };
  ctx.recordFixRuns_(report([]), {}, "fix-token", fixes, Date.now());
  assert.deepEqual(fixes.main[A], { lastStartedAt: hoursAgo(2), attempts: 2, mode: "live" });
  assert.equal(fixes.main[B].attempts, 2, "the agent ran for B, so its attempt stands");
  const other = { main: { [A]: { lastStartedAt: hoursAgo(2), attempts: 3, mode: "dry-run" } } };
  const { ctx: again } = load(fixRunsRoute({ 202: skipped }));
  again.recordFixRuns_(report([]), {}, "fix-token", other, Date.now());
  assert.equal(other.main[A].attempts, 3, "a live run does not refund a dry-run attempt");
  const budgetSkip = { ...summary202, dryRun: false, requested: [A], targets: [], status: "token_budget", tokens: null };
  const held = { main: { [A]: { lastStartedAt: hoursAgo(2), attempts: 1, mode: "live" } } };
  const { ctx: overBudget } = load(fixRunsRoute({ 202: budgetSkip }));
  overBudget.recordFixRuns_(report([]), {}, "fix-token", held, Date.now());
  assert.equal(held.main[A].attempts, 0, "a run held back by the token budget does not use up an attempt");
  const carriedRun = { ...summary202, dryRun: false, requested: [A, B], targets: [A, B], carried: [A], status: "pr_updated" };
  const both = { main: { [A]: { lastStartedAt: hoursAgo(2), attempts: 2, mode: "live" }, [B]: { lastStartedAt: hoursAgo(2), attempts: 1, mode: "live" } } };
  const { ctx: folded } = load(fixRunsRoute({ 202: carriedRun }));
  folded.recordFixRuns_(report([]), {}, "fix-token", both, Date.now());
  assert.deepEqual([both.main[A].attempts, both.main[B].attempts], [1, 1], "an advisory carried from the open pull request gets its attempt back");
});

test("an unreadable summary still gets a row, and a run already in the tab is not added again", () => {
  const route = fixRunsRoute({ 202: summary202 });
  const { ctx, sheets } = load((url, options) => (url === "https://blob.example/9" ? { code: 500 } : route(url, options)));
  ctx.recordFixRuns_(report([]), {}, "fix-token", {}, Date.now());
  const rows = plain(sheets["Fix runs"].rows);
  assert.equal(rows.length, 3);
  assert.equal(rows[2][3], "success (summary unreadable)");
  ctx.recordFixRuns_(report([]), {}, "fix-token", {}, Date.now());
  assert.equal(sheets["Fix runs"].rows.length, 3, "the same runs recorded again by mistake are skipped by their link");
});

test("recording stops starting downloads when the run's time budget is spent", () => {
  const { ctx } = load(fixRunsRoute({ 202: summary202 }));
  const out = ctx.recordFixRuns_(report([]), {}, "fix-token", {}, Date.now() - 6 * 60 * 1000);
  assert.equal(out.count, 0);
  assert.deepEqual(plain(out.recorded), []);
});

test("a monitor run saves the fix agent's counters before Chat, so a failed send cannot restart the agent", () => {
  const finding = { id: A, severity: "high", title: "t", url: "https://github.com/advisories/x", packages: ["vite"], patched: ["vite >=8.1.6"] };
  const properties = { GITHUB_TOKEN: "read", GOOGLE_CHAT_SECURITY_WEBHOOK: "https://chat.googleapis.com/v1/spaces/X/messages?key=k", FIX_MODE: "live", FIX_DISPATCH_TOKEN: "fix" };
  const route = (url) => {
    if (url.endsWith("/dispatches")) return { code: 204 };
    if (url.includes("/actions/workflows/security-fix-agent.yml/runs")) return { body: { workflow_runs: [] } };
    if (url.startsWith("https://chat.googleapis.com/")) return { code: 500 };
    return { code: 404 };
  };
  const { ctx, requests, sheets } = load(route, properties);
  ctx.scan_ = () => ({ scannedAt: new Date().toISOString(), branches: { main: { sha: "abc", findings: [finding] } }, listed: ["main"], failures: [], errors: [], deferred: 0 });
  assert.throws(() => ctx.execute_({ dryRun: false }), /Google Chat delivery failed: HTTP 500/);
  const dispatches = () => requests.filter((r) => r.url.endsWith("/dispatches")).length;
  assert.equal(dispatches(), 1);
  const saved = JSON.parse(sheets._monitor_state.rows.map((row) => String(row[0]).slice(1)).join(""));
  assert.equal(saved.fixes.main[A].attempts, 1);
  assert.deepEqual(saved.fixRunsRecorded, []);
  assert.throws(() => ctx.execute_({ dryRun: false }), /Google Chat delivery failed/);
  assert.equal(dispatches(), 1, "the next tick does not start the agent again");
});

test("no monitor message mentions anyone, failures included", () => {
  const properties = { GITHUB_TOKEN: "read", GOOGLE_CHAT_SECURITY_WEBHOOK: "https://chat.googleapis.com/v1/spaces/X/messages?key=k", FIX_MODE: "live", FIX_DISPATCH_TOKEN: "fix" };
  const route = (url) => {
    if (url.endsWith("/dispatches")) return { code: 500 };
    if (url.includes("/actions/workflows/security-fix-agent.yml/runs")) return { body: { workflow_runs: [] } };
    if (url.startsWith("https://chat.googleapis.com/")) return { code: 200 };
    return { code: 404 };
  };
  const { ctx, requests } = load(route, properties);
  ctx.loadState_ = () => ({ version: 1, fixes: { main: { [B]: { lastStartedAt: hoursAgo(25), attempts: 3, mode: "live" } } } });
  ctx.scan_ = () => ({ scannedAt: NOW, branches: { main: { sha: "abc", findings: [finding(A), finding(B)] } }, listed: ["main"], failures: [], errors: [], deferred: 0 });
  ctx.execute_({ dryRun: false });
  const texts = requests.filter((r) => r.url.startsWith("https://chat.googleapis.com/")).map((r) => JSON.parse(r.options.payload).text.replace(/^ThunderID security monitor \[\w+\]\n\n/, ""));
  // Two new advisories, the agent stopped for B, and the failed start for A.
  assert.equal(texts.length, 4);
  assert.equal(texts.filter((text) => text.startsWith("Upstream main: HIGH ws")).length, 2);
  assert.ok(texts.some((text) => text.startsWith(`Security fix agent stopped for ${B} on main:`)));
  assert.ok(texts.some((text) => text.startsWith("Security monitor could not complete all checks:\nFix agent: starting the workflow for main failed with HTTP 500")));
  assert.ok(texts.every((text) => !text.includes("<users/")));
});

test("the release branch turn moves on even when Chat fails, and a failed alert comes back at the branch's next audit", () => {
  const properties = { GITHUB_TOKEN: "read", GOOGLE_CHAT_SECURITY_WEBHOOK: "https://chat.googleapis.com/v1/spaces/X/messages?key=k" };
  let chat = 500;
  const upstream = upstreamRoute({
    branches: ["main", "1.0.x", "1.1.x"],
    commits: { main: "m", "1.0.x": "a", "1.1.x": "b" },
    lockfiles: { m: lockfile("safe@1.0.0"), a: lockfile("ws@8.0.0"), b: lockfile("safe@1.0.0") },
  });
  const { ctx, requests } = load((url, options) => (url.startsWith("https://chat.googleapis.com/") ? { code: chat } : upstream(url, options)), properties);
  const posts = () => requests.filter((q) => q.url.startsWith("https://chat.googleapis.com/")).length;
  const audited = () => {
    const start = requests.length;
    try {
      ctx.execute_({ dryRun: false });
    } catch (error) {
      assert.match(error.message, /Google Chat delivery failed/);
    }
    return requests.slice(start).filter((q) => q.url.includes("/commits/")).map((q) => q.url.split("/").pop());
  };
  assert.deepEqual(audited(), ["main", "1.0.x"]);
  assert.equal(posts(), 1, "the 1.0.x alert failed");
  assert.deepEqual(audited(), ["main", "1.1.x"], "a Chat outage does not hold the other release branches back");
  chat = 200;
  assert.deepEqual(audited(), ["main", "1.0.x"]);
  assert.equal(posts(), 2, "the alert is planned again at 1.0.x's next audit");
  assert.deepEqual(audited(), ["main", "1.1.x"]);
  assert.deepEqual(audited(), ["main", "1.0.x"]);
  assert.equal(posts(), 2, "and sent only once");
});

test("a release branch that keeps failing is reported once, not as recovered between its audits", () => {
  const properties = { GITHUB_TOKEN: "read", GOOGLE_CHAT_SECURITY_WEBHOOK: "https://chat.googleapis.com/v1/spaces/X/messages?key=k" };
  const commits = { main: "m", "1.0.x": "a" };
  const upstream = upstreamRoute({ branches: ["main", "1.0.x", "1.1.x"], commits, lockfiles: { m: lockfile("safe@1.0.0"), a: lockfile("safe@1.0.0"), b: lockfile("safe@1.0.0") } });
  const { ctx, requests } = load((url, options) => (url.startsWith("https://chat.googleapis.com/") ? { code: 200 } : upstream(url, options)), properties);
  const texts = () => requests.filter((q) => q.url.startsWith("https://chat.googleapis.com/")).map((q) => JSON.parse(q.options.payload).text.replace(/^ThunderID security monitor \[\w+\]\n\n/, ""));
  for (let run = 0; run < 5; run++) ctx.execute_({ dryRun: false });
  assert.deepEqual(plain(texts()), ["Security monitor could not complete all checks:\nScan of 1.1.x: GitHub GET repos/thunder-id/thunderid/commits/1.1.x: HTTP 500\nThis is not a clean scan."]);
  commits["1.1.x"] = "b";
  for (let run = 0; run < 2; run++) ctx.execute_({ dryRun: false });
  assert.deepEqual(plain(texts()).slice(1), ["Security monitor recovered: the branch and failed-job checks completed."], "once 1.1.x is audited again");
});

test("a monitor dry run neither records fix runs nor saves state", () => {
  const properties = { GITHUB_TOKEN: "read", FIX_MODE: "live", FIX_DISPATCH_TOKEN: "fix" };
  const { ctx, requests, sheets } = load((url) => idle(url) || { code: 404 }, properties);
  ctx.scan_ = () => ({
    scannedAt: new Date().toISOString(),
    branches: { main: { sha: "abcdef0123", findings: [] }, "1.0.x": { sha: "b", findings: [finding(A)] }, "1.1.x": { sha: null, findings: null } },
    listed: ["main", "1.0.x", "1.1.x"],
    failures: [],
    errors: [],
    deferred: 0,
  });
  ctx.execute_({ dryRun: true });
  assert.deepEqual(
    requests.filter((r) => r.url.includes("/actions/workflows/")).map((r) => r.url.split("/actions/workflows/")[1]),
    ["security-fix-agent.yml/runs?per_page=20"],
    "it only checks for a run in progress: no start, and no finished runs read",
  );
  assert.equal(sheets._monitor_state ? sheets._monitor_state.rows.length : 0, 0);
  const log = plain(sheets["Monitor runs"].rows);
  assert.deepEqual([log[0][10], log[1][2], log[1][3], log[1][10]], ["Release branch findings", "abcdef012", 0, "1.0.x 1, 1.1.x unknown"]);
  assert.match(log[1][9], new RegExp(`^would start for ${A} on 1\\.0\\.x \\(live\\)$`));
});

/** Upstream as the scan reads it: its branch list, each branch's commit and lockfile, and npm's bulk audit. */
function upstreamRoute({ branches, commits, lockfiles, listCode = 200 }) {
  return (url, options) => {
    const path = url.replace("https://api.github.com/", "");
    if (path.startsWith("repos/thunder-id/thunderid/branches?")) return listCode === 200 ? { body: branches.map((name) => ({ name })) } : { code: listCode };
    const commit = path.match(/^repos\/thunder-id\/thunderid\/commits\/(.+)$/);
    if (commit) return commits[commit[1]] ? { body: { sha: commits[commit[1]] } } : { code: 500 };
    const file = path.match(/^repos\/thunder-id\/thunderid\/contents\/(pnpm-lock|pnpm-workspace)\.yaml\?ref=(.+)$/);
    if (file) return { body: file[1] === "pnpm-lock" ? lockfiles[file[2]] : "" };
    if (url === "https://registry.npmjs.org/-/npm/v1/security/advisories/bulk") {
      const request = JSON.parse(options.payload);
      return {
        body: request.ws
          ? { ws: [{ id: 1, severity: "high", title: "ws flaw", url: `https://github.com/advisories/${A}`, vulnerable_versions: ">=8.0.0 <8.23.0" }] }
          : {},
      };
    }
    if (path.includes("/actions/workflows/pr-builder.yml/runs")) return { body: { workflow_runs: [] } };
    return { code: 404 };
  };
}
const lockfile = (pkg) => `lockfileVersion: '9.0'\n\npackages:\n\n  ${pkg}:\n    resolution: {integrity: sha512-x}\n`;

test("each run audits main and the next release branch in version order, and a failed branch is reported", () => {
  const route = upstreamRoute({
    branches: ["feature/x", "1.10.x", "main", "1.2.x", "1.0.x", "release-1.3"],
    commits: { main: "m", "1.0.x": "a", "1.10.x": "t" },
    lockfiles: { m: lockfile("safe@1.0.0"), a: lockfile("ws@8.0.0"), t: lockfile("safe@1.0.0") },
  });
  const { ctx, requests } = load(route);
  const r = ctx.scan_({ token: "t", previous: {}, started: Date.now() });
  assert.deepEqual(plain(r.listed), ["main", "1.0.x", "1.2.x", "1.10.x"], "main, then release branches by version; other branches are not audited");
  assert.deepEqual([Object.keys(r.branches), r.release], [["main", "1.0.x"], "1.0.x"]);
  assert.deepEqual(plain(r.branches.main), { sha: "m", findings: [] });
  assert.deepEqual(plain([r.branches["1.0.x"].sha, r.branches["1.0.x"].findings.map((item) => item.id)]), ["a", [A]]);
  assert.deepEqual(requests.filter((q) => q.url.includes("/commits/")).map((q) => q.url.split("/").pop()), ["main", "1.0.x"], "the other release branches are not read");
  const failed = ctx.scan_({ token: "t", previous: { lastReleaseScan: "1.0.x" }, started: Date.now() });
  assert.deepEqual(plain(failed.branches["1.2.x"]), { sha: null, findings: null });
  assert.deepEqual(plain(failed.errors), ["Scan of 1.2.x: GitHub GET repos/thunder-id/thunderid/commits/1.2.x: HTTP 500"]);
  const next = (last) => ctx.scan_({ token: "t", previous: { lastReleaseScan: last }, started: Date.now() }).release;
  assert.equal(next("1.2.x"), "1.10.x", "1.10.x comes after 1.2.x");
  assert.equal(next("1.10.x"), "1.0.x", "after the newest, the oldest again");
  assert.equal(next("1.1.x"), "1.2.x", "a branch upstream deleted keeps its place in the order");
  assert.equal(next("1.11.x"), "1.0.x");
  assert.equal(ctx.nextReleaseBranch_(["main"], "1.0.x"), null);
});

test("when upstream's branch list cannot be read, the branches known from the last scan are audited", () => {
  const { ctx } = load(upstreamRoute({ branches: [], listCode: 500, commits: { main: "m", "1.1.x": "b" }, lockfiles: { m: lockfile("safe@1.0.0"), b: lockfile("ws@8.0.0") } }));
  const r = ctx.scan_({ token: "t", previous: { branches: { "1.1.x": {}, main: {} } }, started: Date.now() });
  assert.equal(r.listed, null);
  assert.deepEqual(Object.keys(r.branches), ["main", "1.1.x"]);
  assert.match(r.errors[0], /^Branch list: GitHub GET repos\/thunder-id\/thunderid\/branches: HTTP 500$/);
  const turn = ctx.scan_({ token: "t", previous: { branches: { main: {}, "1.0.x": {}, "1.1.x": {} }, lastReleaseScan: "1.0.x" }, started: Date.now() });
  assert.deepEqual([Object.keys(turn.branches), turn.release], [["main", "1.1.x"], "1.1.x"], "the turn goes on among the known branches");
  const old = ctx.scan_({ token: "t", previous: { main: {} }, started: Date.now() });
  assert.deepEqual(Object.keys(old.branches), ["main"], "state from before branches were audited knows main only");
});

test("one branch starts per run, main first, and the others wait with their attempts unused", () => {
  const { ctx, requests } = load(dispatchOk);
  const r = reportOf({ main: [A], "1.0.x": [A, B], "1.1.x": null }, { listed: ["main", "1.0.x", "1.1.x"] });
  const previous = {
    fixes: {
      main: { [A]: { lastStartedAt: hoursAgo(30), attempts: 2, mode: "live" } },
      "1.1.x": { [A]: { lastStartedAt: hoursAgo(30), attempts: 2, mode: "live" } },
      "0.9.x": { [A]: { lastStartedAt: hoursAgo(30), attempts: 1, mode: "live" } },
    },
  };
  assert.equal(ctx.startFixes_(r, previous, { mode: "live", token: "t", preview: true }).summary, `would start for ${A} on main (live); waiting: ${A}, ${B} on 1.0.x`);
  const out = ctx.startFixes_(r, previous, { mode: "live", token: "t", preview: false });
  assert.deepEqual(payloads(requests).map((payload) => payload.inputs), [{ advisories: A, ref: "main", base_branch: "main", dry_run: "false", force: "false" }]);
  assert.deepEqual(plain(out.fixes), {
    main: { [A]: { lastStartedAt: NOW, attempts: 3, mode: "live" } },
    "1.0.x": {},
    "1.1.x": { [A]: { lastStartedAt: hoursAgo(30), attempts: 2, mode: "live" } },
  }, "a branch whose scan failed keeps its attempts; one upstream deleted is forgotten");
  assert.equal(out.summary, `started for ${A} on main (live); waiting: ${A}, ${B} on 1.0.x`);
  // The next run: main started within the day, so 1.0.x gets the slot.
  const later = ctx.startFixes_(r, { fixes: plain(out.fixes) }, { mode: "live", token: "t", preview: false });
  assert.deepEqual(payloads(requests).at(-1).inputs, { advisories: `${A},${B}`, ref: "1.0.x", base_branch: "1.0.x", dry_run: "false", force: "false" });
  assert.equal(later.summary, `started for ${A}, ${B} on 1.0.x (live)`);
});

test("only a start GitHub refused gives the next branch the slot; after a network or server error the rest wait", () => {
  const route = (failure) => (url, options) => {
    if (!url.endsWith("/dispatches")) return idle(url) || { code: 404 };
    if (JSON.parse(options.payload).inputs.base_branch !== "main") return { code: 204 };
    if (failure === "network") throw new Error("Address unavailable");
    return { code: failure };
  };
  const start = (failure) => {
    const { ctx, requests } = load(route(failure));
    const r = reportOf({ main: [A], "1.0.x": [B] });
    const out = ctx.startFixes_(r, {}, { mode: "dry-run", token: "t", preview: false });
    return { out, errors: plain(r.errors), branches: payloads(requests).map((payload) => payload.inputs.base_branch) };
  };
  const refused = start(422);
  assert.deepEqual(refused.branches, ["main", "1.0.x"]);
  assert.deepEqual(plain(refused.out.fixes), { main: {}, "1.0.x": { [B]: { lastStartedAt: NOW, attempts: 1, mode: "dry-run" } } });
  assert.deepEqual(refused.errors, ["Fix agent: starting the workflow for main failed with HTTP 422"]);
  assert.equal(refused.out.summary, `started for ${B} on 1.0.x (dry-run); start failed for main`);
  // The run may have started despite the error, so 1.0.x waits for the next check.
  const unreachable = start("network");
  assert.deepEqual(unreachable.branches, ["main", "main", "main"], "a network error is tried 3 times");
  assert.deepEqual(plain(unreachable.out.fixes), { main: {}, "1.0.x": {} });
  assert.deepEqual(unreachable.errors, ["Fix agent: starting the workflow for main failed: Request to https://api.github.com failed: Address unavailable"]);
  assert.equal(unreachable.out.summary, `start failed for main; waiting: ${B} on 1.0.x`);
  const serverError = start(502);
  assert.deepEqual(serverError.branches, ["main", "main", "main"]);
  assert.equal(serverError.out.summary, `start failed for main; waiting: ${B} on 1.0.x`);
});

test("no fix run starts while one is going, even one started by hand, and a failed check starts none", () => {
  for (const status of ["queued", "pending", "waiting", "requested", "in_progress"]) {
    const { ctx, requests } = load((url) => {
      if (url.includes("/actions/workflows/security-fix-agent.yml/runs?per_page=20")) return { body: { workflow_runs: [{ id: 9, status }, { id: 8, status: "completed" }] } };
      return url.endsWith("/dispatches") ? { code: 204 } : { code: 404 };
    });
    const out = ctx.startFixes_(report([A]), {}, { mode: "live", token: "t", preview: false });
    assert.equal(payloads(requests).length, 0, status);
    assert.deepEqual(plain(out.fixes), { main: {} }, "the advisory stays due");
    assert.equal(out.summary, `waiting for run 9: ${A} on main`);
  }
  const { ctx, requests } = load((url) => (url.endsWith("/dispatches") ? { code: 204 } : { code: 500 }));
  const r = report([A]);
  const out = ctx.startFixes_(r, {}, { mode: "live", token: "t", preview: false });
  assert.equal(payloads(requests).length, 0);
  assert.deepEqual(plain(r.errors), ["Fix agent: checking for a run in progress failed: GitHub GET repos/sahandilshan/thunder/actions/workflows/security-fix-agent.yml/runs: HTTP 500"]);
  assert.equal(out.summary, `waiting: ${A} on main`);
});

test("a run unfinished for over 2 hours is reported once, and the fix agent's errors stand between a release branch's turns", () => {
  const properties = { GITHUB_TOKEN: "read", GOOGLE_CHAT_SECURITY_WEBHOOK: "https://chat.googleapis.com/v1/spaces/X/messages?key=k", FIX_MODE: "live", FIX_DISPATCH_TOKEN: "fix" };
  let fork = { code: 401 };
  const upstream = upstreamRoute({
    branches: ["main", "1.0.x", "1.1.x", "1.2.x"],
    commits: { main: "m", "1.0.x": "a", "1.1.x": "b", "1.2.x": "c" },
    lockfiles: { m: lockfile("safe@1.0.0"), a: lockfile("ws@8.0.0"), b: lockfile("safe@1.0.0"), c: lockfile("safe@1.0.0") },
  });
  const { ctx, requests } = load((url, options) => {
    if (url.startsWith("https://chat.googleapis.com/")) return { code: 200 };
    if (url.startsWith("https://api.github.com/repos/sahandilshan/thunder/")) {
      if (url.includes("status=completed")) return { body: { workflow_runs: [] } };
      if (url.includes("/runs?per_page=20")) return fork.runs || idle(url);
      if (url.endsWith("/dispatches")) return fork;
    }
    return upstream(url, options);
  }, properties);
  const texts = () => requests.filter((q) => q.url.startsWith("https://chat.googleapis.com/")).map((q) => JSON.parse(q.options.payload).text.replace(/^ThunderID security monitor \[\w+\]\n\n/, ""));
  const errorsPosted = () => texts().filter((text) => !text.startsWith("Upstream "));
  // Only 1.0.x has an advisory, and the fork refuses every start: 1.0.x is due once in three runs.
  for (let run = 0; run < 7; run++) ctx.execute_({ dryRun: false });
  assert.deepEqual(plain(errorsPosted()), ["Security monitor could not complete all checks:\nFix agent: starting the workflow for 1.0.x failed with HTTP 401\nThis is not a clean scan."]);
  // A run that started 3 hours ago is still going.
  const since = new Date(Date.now() - 3 * 3600 * 1000).toISOString();
  fork = { code: 204, runs: { body: { workflow_runs: [{ id: 77, status: "queued", created_at: since }] } } };
  for (let run = 0; run < 4; run++) ctx.execute_({ dryRun: false });
  const stuck = errorsPosted().slice(1);
  assert.equal(stuck.length, 1, "reported once, and not as recovered while 1.0.x waits for its turn");
  assert.equal(
    stuck[0],
    `Security monitor could not complete all checks:\nFix agent: run 77 has not finished since ${since.slice(0, 16).replace("T", " ")} UTC; no fix starts until it finishes or is cancelled\nFix agent: starting the workflow for 1.0.x failed with HTTP 401\nThis is not a clean scan.`,
    "the refused start still stands: no start has been tried since",
  );
  assert.equal(payloads(requests).length, 3, "1.0.x was tried at its turns in runs 1, 4 and 7, and not at its turn while run 77 is going");
  // A run started by hand an hour ago: 1.0.x waits at its turn, and the earlier error still stands.
  const { ctx: recent, requests: sent } = load((url) => {
    if (url.startsWith("https://chat.googleapis.com/")) return { code: 200 };
    if (url.includes("/runs?per_page=20")) return { body: { workflow_runs: [{ id: 78, status: "in_progress", created_at: new Date(Date.now() - 3600 * 1000).toISOString() }] } };
    return { code: 404 };
  }, properties);
  const r = reportOf({ main: [] }, { listed: ["main", "1.0.x"] });
  r.branches["1.0.x"] = { sha: "a", findings: [finding(A)] };
  const fix = recent.startFixes_(r, {}, { mode: "live", token: "fix", preview: false });
  assert.equal(fix.summary, `waiting for run 78: ${A} on 1.0.x`);
  const kept = ["Fix agent: starting the workflow for 1.0.x failed with HTTP 401"];
  const planned = recent.planNotifications_(r, { errors: kept });
  assert.deepEqual(plain(planned.messages.filter((text) => text.startsWith("Security monitor"))), [], "no recovered message while the start waits");
  assert.deepEqual(plain(planned.state.errors), kept);
  assert.equal(sent.length, 1);
});

test("the manual dispatch test fixes main at the past commit", () => {
  const { ctx, requests } = load(dispatchOk, { FIX_DISPATCH_TOKEN: "t" });
  ctx.testFixDispatch();
  assert.deepEqual(payloads(requests)[0].inputs, {
    advisories: "GHSA-8r5x-fm3f-whwj,GHSA-p8wg-vrv2-v86f",
    ref: "f00b0ef6e1b2e7182f75e276352a8f2115ed1510",
    base_branch: "main",
    dry_run: "true",
    force: "true",
  });
});

test("an advisory the branches audited in one run report is one alert naming them, with state kept per branch", () => {
  // planNotifications_ groups whatever one run audited; scan_ audits main and one release branch.
  const { ctx } = load();
  const fingerprint = JSON.stringify(["high", ["ws >=8.23.0"]]);
  // State from before release branches were audited: main's advisories under `main`.
  const previous = { version: 1, main: { [A]: { fingerprint, firstReportedAt: hoursAgo(1), notifiedAt: hoursAgo(1) } } };
  const scan = (hours, branches, listed = Object.keys(branches)) => ({
    scannedAt: new Date(Date.parse(NOW) + hours * 3600 * 1000).toISOString(),
    branches: Object.fromEntries(Object.entries(branches).map(([branch, ids]) => [branch, { sha: `sha-${branch}`, findings: ids && ids.map((id) => finding(id)) }])),
    listed,
    failures: [],
    errors: [],
  });
  const first = ctx.planNotifications_(scan(0, { main: [A], "1.0.x": [A, B], "1.1.x": [A, B] }), previous);
  assert.equal(first.messages.length, 2, "main already announced A; A and B are new on both release branches");
  assert.equal(
    first.messages[0],
    `Upstream 1.0.x, 1.1.x: HIGH ws\ntitle ${A}\nhttps://github.com/advisories/${A}\nAdvisory patch range: ws >=8.23.0 (publication and compatibility not verified)\n` +
      `Commit on 1.0.x: https://github.com/thunder-id/thunderid/commit/sha-1.0.x\nCommit on 1.1.x: https://github.com/thunder-id/thunderid/commit/sha-1.1.x`,
  );
  assert.match(first.messages[1], new RegExp(`^Upstream 1\\.0\\.x, 1\\.1\\.x: HIGH ws\\ntitle ${B}\\n`));
  assert.deepEqual(Object.keys(first.state.branches), ["main", "1.0.x", "1.1.x"]);
  assert.equal(first.state.main, undefined, "the old place of main's state is dropped");
  assert.equal(first.state.branches.main[A].firstReportedAt, hoursAgo(1));

  const reminder = ctx.planNotifications_(scan(12, { main: [A], "1.0.x": [A, B], "1.1.x": [A, B] }), plain(first.state));
  assert.equal(reminder.messages.length, 2, "reminders due together are one message per advisory");
  assert.match(reminder.messages[0], new RegExp(`^Reminder: still not fixed on upstream main, 1\\.0\\.x, 1\\.1\\.x\\. First reported 2026-10-23 11:00 UTC\\.\\n\\nUpstream main, 1\\.0\\.x, 1\\.1\\.x: HIGH ws\\ntitle ${A}\\n`));
  assert.match(reminder.messages[1], new RegExp(`^Reminder: still not fixed on upstream 1\\.0\\.x, 1\\.1\\.x\\. First reported 2026-10-23 12:00 UTC\\.\\n\\nUpstream 1\\.0\\.x, 1\\.1\\.x: HIGH ws\\ntitle ${B}\\n`));

  // 1.0.x fixed A; 1.1.x could not be scanned; 1.2.x is new and clean; 0.9.x is gone from the state.
  const withOld = { ...plain(first.state), branches: { ...plain(first.state).branches, "0.9.x": { [A]: { fingerprint, firstReportedAt: hoursAgo(9), notifiedAt: hoursAgo(9) } } } };
  const later = ctx.planNotifications_(scan(1, { main: [A], "1.0.x": [B], "1.1.x": null, "1.2.x": [] }), withOld);
  assert.deepEqual(plain(later.messages), [`No longer reported by upstream 1.0.x's configured audit: ${A}. This can reflect a fix or an upstream ignore change.`]);
  assert.deepEqual(Object.keys(later.state.branches).sort(), ["1.0.x", "1.1.x", "1.2.x", "main"]);
  assert.deepEqual(plain(later.state.branches["1.1.x"]), plain(first.state.branches["1.1.x"]), "a branch whose scan failed keeps its state");
  const unlisted = ctx.planNotifications_({ ...scan(1, { main: [A] }), listed: null }, withOld);
  assert.ok(unlisted.state.branches["0.9.x"], "without upstream's branch list nothing is forgotten");
});

test("fix runs are recorded and refunded on their own branch, and an older tab gets the Branch heading", () => {
  const skipped = { ...summary202, dryRun: false, baseBranch: "1.0.x", requested: [A], targets: [], status: "pr_exists" };
  const route = fixRunsRoute({ 202: skipped });
  const { ctx, sheets } = load((url, options) => {
    if (url.includes("/actions/workflows/security-fix-agent.yml/runs")) {
      return { body: { workflow_runs: [{ id: 202, run_started_at: hoursAgo(1), display_title: `Security fix: ${A} on 1.0.x`, conclusion: "success", html_url: "https://run/202" }, { id: 203, run_started_at: hoursAgo(1), display_title: `Security fix: ${B} on 1.2.x (dry run)`, conclusion: "failure", html_url: "https://run/203" }] } };
    }
    if (url.includes("/runs/203/artifacts")) return { body: { artifacts: [] } };
    return route(url, options);
  });
  // A tab from before the Branch column, with one row.
  const header = ["Started (UTC)", "Mode", "Advisories", "Outcome", "PR or branch", "Tokens", "Cached input tokens", "Output tokens", "Agent minutes", "Run"];
  ctx.SpreadsheetApp.getActiveSpreadsheet().insertSheet("Fix runs").rows.push(header, [hoursAgo(40), "live", B, "pr_open", "", 1, 1, 1, 1, "https://run/100"]);
  const fixes = { main: { [A]: { lastStartedAt: hoursAgo(2), attempts: 1, mode: "live" } }, "1.0.x": { [A]: { lastStartedAt: hoursAgo(2), attempts: 1, mode: "live" } } };
  ctx.recordFixRuns_(report([]), { fixRunsRecorded: [100] }, "fix-token", fixes, Date.now());
  assert.deepEqual([fixes.main[A].attempts, fixes["1.0.x"][A].attempts], [1, 0], "only the run's own branch gets the attempt back");
  const rows = plain(sheets["Fix runs"].rows);
  assert.equal(rows[0][10], "Branch");
  assert.deepEqual(rows.slice(2).map((row) => [row[9], row[10]]), [["https://run/203", "1.2.x"], ["https://run/202", "1.0.x"]], "from the summary, or the run title without one");
});
