import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { execFile } from "node:child_process";

import { PROTECTED_ORG_REPOS, getForkNames, isProtectedOrgRepo } from "../scripts/repo-identity.mjs";
import { enhanceGameEntryHTML } from "../scripts/game-page-seo.mjs";
import { normalizeList } from "../scripts/normalize-list.mjs";
import { DATABASE_FILES, detectRpgMakerProject, flattenEntries, runtimeFiles } from "../scripts/rpgmaker-project.mjs";

const exec = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));
const preload = new URL("helpers/mock-fetch.mjs", import.meta.url).href;
const analytics = '<script defer src="https://insight.ravelloh.com/script.js?siteId=5ace6623-f51b-4571-8f60-e0473ea3317b"></script>';
const entry = { id: "alice-game", title: "Game", owner: "Alice", name: "game", repo: "https://github.com/Alice/game", status: "indexed", forkName: "Alice-game" };

function gameFiles({ engine = "RPG Maker MV", prefix = "", entryName = "index.html", prepared = false } = {}) {
  const runtime = runtimeFiles(engine);
  const html = `<html>\n<head>\n<title>Game</title>\n${(engine === "RPG Maker MZ" ? ["js/main.js"] : runtime).map((name) => `<script src="${name}"></script>`).join("\n")}\n${prepared ? analytics : ""}\n</head>\n</html>`;
  const files = Object.fromEntries(runtime.concat(DATABASE_FILES).map((name) => [prefix + name, name.endsWith(".json") ? "{}" : "// runtime"]));
  files[prefix + "js/main.js"] = engine === "RPG Maker MZ" ? `const scriptUrls = ${JSON.stringify(runtime.filter((name) => name !== "js/main.js"))};` : "SceneManager.run(Scene_Boot);";
  // "prepared" means both analytics and the newly introduced SEO are already present.
  files[prefix + entryName] = prepared
    ? enhanceGameEntryHTML(html, {
      entry, playUrl: "https://webrpg.org/Alice-game/" + (entryName === "index.html" ? "" : entryName), engine,
    }).html
    : html;
  return files;
}

async function workspace(t, list = [entry], fixture = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "webrpg-test-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, "list.json"), JSON.stringify(list));
  const write = async (name, data) => {
    const destination = path.join(dir, name);
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.writeFile(destination, JSON.stringify(data));
  };
  const read = async (name) => JSON.parse(await fs.readFile(path.join(dir, name), "utf8"));
  const run = async (script, env = {}, nextFixture = fixture) => {
    await write("fixture.json", nextFixture);
    const output = await exec(process.execPath, ["--import", preload, path.join(root, "scripts", script)], { cwd: dir, env: { ...process.env, WEBRPG_APP_TOKEN: "mock", WEBRPG_SEARCH_TOKEN: "mock", WEBRPG_FORK_TOKEN: "mock", DRY_RUN: "false", REPO_NAME: "Alice-game", TEST_FIXTURE: path.join(dir, "fixture.json"), TEST_SNAPSHOT: path.join(dir, "snapshot.json"), SEARCH_DELAY_SECONDS: "0", CREATE_DELAY_SECONDS: "0", GITHUB_API_RETRY_BASE_DELAY_MS: "0", RETRY_BASE_DELAY_SECONDS: "0", RETRY_MAX_DELAY_SECONDS: "0", ...env } });
    return { ...output, snapshot: await read("snapshot.json") };
  };
  return { dir, read, write, run };
}

test("names reserve terminal and recorded entries regardless of order", () => {
  const entries = [{ ...entry, owner: "a-b", name: "c", status: "invalid_structure", forkName: "a-b-c" }, { ...entry, id: "second", owner: "a", name: "b-c", forkName: undefined }];
  const names = getForkNames(entries);
  assert.equal(names.get("a-b/c"), "a-b-c");
  assert.notEqual(names.get("a/b-c"), "a-b-c");
  assert.deepEqual(getForkNames([...entries].reverse()), names);
});

test("recorded names win over an earlier computed name", () => {
  const names = getForkNames([{ ...entry, owner: "a", name: "b-c", forkName: undefined }, { ...entry, owner: "a-b", name: "c", forkName: "a-b-c" }]);
  assert.notEqual(names.get("a/b-c"), "a-b-c");
});

test("new sources cannot steal names from older queued sources", () => {
  const older = { ...entry, owner: "a-b", name: "c", forkName: undefined, plannedForkName: "a-b-c" };
  const newcomer = { ...entry, owner: "a", name: "b-c", forkName: undefined };
  const names = getForkNames([newcomer, older]);
  assert.equal(names.get("a-b/c"), "a-b-c");
  assert.notEqual(names.get("a/b-c"), "a-b-c");
});

test("metadata normalization queues verified entries without a public link", () => {
  const [queued, valid, retired] = normalizeList([{ ...entry, status: "verified", pagesUrl: undefined, checkedAt: "old", sourceHeadSha: "old", cover: "old" }, { ...entry, owner: "Bob", status: "verified", pagesUrl: "https://webrpg.org/Bob-game/", invalidReason: "old", deletedAt: "old" }, { ...entry, owner: "Carol", status: "unavailable", pagesUrl: "old", cover: "old" }]);
  assert.equal(queued.status, "indexed");
  assert.equal(queued.checkedAt, undefined);
  assert.equal(queued.sourceHeadSha, undefined);
  assert.equal(valid.invalidReason, undefined);
  assert.equal(valid.deletedAt, undefined);
  assert.equal(retired.pagesUrl, undefined);
});

test("historical root links for non-index entries are corrected", () => {
  const [updated] = normalizeList([{ ...entry, status: "verified", entryPath: "game.html", pagesUrl: "https://webrpg.org/Alice-game/" }]);
  assert.equal(updated.pagesUrl, "https://webrpg.org/Alice-game/game.html");
});

test("structure requires actual startup libraries and database files", () => {
  const contents = gameFiles();
  delete contents["js/main.js"];
  delete contents["data/System.json"];
  const files = Object.keys(contents).map((name) => ({ path: name }));
  const detected = detectRpgMakerProject(files, new Map([["index.html", contents["index.html"]]]), new Map());
  assert.equal(detected.valid, false);
  assert.match(detected.reason, /Missing files/);
});

test("structure rejects references with the wrong case", () => {
  const contents = gameFiles();
  contents["js/Rpg_core.js"] = contents["js/rpg_core.js"];
  delete contents["js/rpg_core.js"];
  const detected = detectRpgMakerProject(Object.keys(contents).map((name) => ({ path: name })), new Map([["index.html", contents["index.html"]]]), new Map([["js/main.js", contents["js/main.js"]]]));
  assert.equal(detected.valid, false);
});

test("flattening requires real project files and preserves outside modes", () => {
  assert.throws(() => flattenEntries([{ path: "README.md", type: "blob", mode: "100644", sha: "r" }], "Game/"), /no files/);
  const result = flattenEntries([{ path: "Game/index.html", type: "blob", mode: "100644", sha: "game" }, { path: "index.html", type: "blob", mode: "100644", sha: "landing" }, { path: "run.sh", type: "blob", mode: "100755", sha: "run" }], "Game/");
  assert.equal(result.find((item) => item.path === "index.html").sha, "game");
  assert.equal(result.find((item) => item.path === "run.sh").mode, "100755");
});

test("flattening refuses file/directory collisions", () => {
  assert.throws(() => flattenEntries([{ path: "Game/img/a.png", type: "blob", sha: "a" }, { path: "img", type: "blob", sha: "b" }], "Game/"), /conflicts/);
});

for (const engine of ["RPG Maker MV", "RPG Maker MZ"]) {
  test(`live ${engine} deployment passes without constant initialization errors`, async (t) => {
    const w = await workspace(t, [entry], { files: gameFiles({ engine, prepared: true }) });
    await w.run("process-fork-repo.mjs");
    const result = await w.read("workflow-results/Alice-game.json");
    assert.equal(result.status, "verified", result.error);
    assert.equal(result.reachable, true);
    assert.equal(result.entryId, entry.id);
  });
}

test("flattening a nested game cannot inject the old landing page", async (t) => {
  const files = { "index.html": "<title>Landing</title>", "README.md": "license and readme", ...gameFiles({ prefix: "Game/" }) };
  const w = await workspace(t, [entry], { files });
  const { snapshot } = await w.run("process-fork-repo.mjs");
  const result = await w.read("workflow-results/Alice-game.json");
  assert.equal(result.status, "verified", result.error);
  assert.match(snapshot.files["index.html"], /<title>Game<\/title>/);
  assert.ok(snapshot.files["index.html"].includes(analytics));
  assert.equal(snapshot.files["README.md"], files["README.md"]);
  assert.equal(result.verificationDeferred, true);
});

test("game registry enriches only the main game entry and leaves other HTML without SEO", async (t) => {
  const files = gameFiles({ engine: "RPG Maker MV" });
  files["index.html"] = files["index.html"].replace("</html>", "<body></body></html>");
  files["bonus.html"] = '<html><head><title>Bonus</title><script src="js/rpg_core.js"></script></head><body>Bonus</body></html>';
  const w = await workspace(t, [entry], { files });
  await w.write("games.json", { registryVersion: 1, games: { demo: {
    originalTitle: "デモゲーム",
    introductions: {
      en: { summary: "English fallback." },
      "zh-Hans": { summary: "中文游戏简介。" },
      ja: { summary: "日本語の紹介。" },
    },
    instances: [{ id: entry.id, type: "internal", title: "Demo 中文版", languages: ["zh-Hans"] }],
  } } });
  const { snapshot } = await w.run("process-fork-repo.mjs");
  const result = await w.read("workflow-results/Alice-game.json");
  assert.equal(result.status, "verified", result.error);
  assert.equal(result.seoStatus, "enhanced");
  assert.equal(result.seoGameSlug, "demo");
  assert.equal(result.seoHtmlLanguage, "zh-Hans");
  assert.equal(result.shellStatus, "enhanced");
  const main = snapshot.files["index.html"];
  assert.match(main, /<html lang="zh-Hans">/);
  assert.match(main, /<title>Demo 中文版 \| WebRPG<\/title>/);
  assert.match(main, /content="在 WebRPG 在线游玩《Demo 中文版》。 中文游戏简介。"/);
  assert.match(main, /href="https:\/\/webrpg.org\/Alice-game\/"/);
  assert.match(main, /en\/game\/demo\/#game/);
  assert.ok(main.includes(analytics));
  assert.match(main, /id="webrpg-shell"/);
  assert.match(main, /id="webrpg-touch-controls"/);
  assert.match(main, /href="https:\/\/webrpg.org\/zh-Hans\/game\/demo\//);
  assert.match(main, /src="https:\/\/cdn.jsdelivr.net\/gh\/WebRPG-org\/toolkit@v1\.1\.0\/shell.js"/);
  assert.match(main, /href="https:\/\/cdn.jsdelivr.net\/gh\/WebRPG-org\/toolkit@v1\.1\.0\/shell.css"/);
  assert.equal(snapshot.files["bonus.html"], files["bonus.html"]);
  assert.ok(!snapshot.files["bonus.html"].includes("WebRPG SEO:START"));
});

test("nested game receives analytics even without an old root page", async (t) => {
  const w = await workspace(t, [entry], { files: gameFiles({ prefix: "www/" }) });
  const { snapshot } = await w.run("process-fork-repo.mjs");
  assert.ok(snapshot.files["index.html"].includes(analytics));
});

test("non-index public links point to the entry being checked", async (t) => {
  const w = await workspace(t, [entry], { files: gameFiles({ entryName: "game.html", prepared: true }) });
  const { snapshot } = await w.run("process-fork-repo.mjs");
  const result = await w.read("workflow-results/Alice-game.json");
  assert.equal(result.status, "verified", result.error);
  assert.equal(result.pagesUrl, "https://webrpg.org/Alice-game/game.html");
  assert.equal(snapshot.requests.find((item) => item.url.startsWith("https://webrpg.org")).url, result.pagesUrl);
});

test("a missing deployed startup resource fails the check", async (t) => {
  const files = gameFiles({ prepared: true });
  const deployedFiles = { ...files };
  delete deployedFiles["js/rpg_objects.js"];
  const w = await workspace(t, [entry], { files, deployedFiles });
  await w.run("process-fork-repo.mjs");
  const result = await w.read("workflow-results/Alice-game.json");
  assert.equal(result.status, "check_error");
  assert.match(result.error, /rpg_objects.js.*404/);
});

test("HTTP 200 bot challenges remain inconclusive", async (t) => {
  const w = await workspace(t, [entry], { files: gameFiles({ prepared: true }), siteResponse: { status: 200, body: "Just a moment", headers: { "cf-mitigated": "challenge" } } });
  await w.run("process-fork-repo.mjs");
  const result = await w.read("workflow-results/Alice-game.json");
  assert.equal(result.status, "verified");
  assert.equal(result.reachable, false);
  assert.match(result.reachabilityDetail, /bot challenge/);
});

test("detached hidden repositories are kept", async (t) => {
  const w = await workspace(t, [{ ...entry, status: "hidden" }], { files: gameFiles() });
  const { snapshot } = await w.run("process-fork-repo.mjs");
  assert.equal((await w.read("workflow-results/Alice-game.json")).status, "hidden");
  assert.equal(snapshot.requests.filter((item) => item.method === "DELETE").length, 0);
});

test("index duplicate recovery initializes its constants before use", async (t) => {
  const w = await workspace(t, [{ ...entry, status: "duplicate_name", duplicateReason: "Repository name already exists in list.json." }]);
  await w.run("index-github-rpgmaker-repos.mjs");
  assert.equal((await w.read("list.json"))[0].status, "indexed");
});

function searchItem(owner, name, sha, filePath = "index.html") {
  return { sha, path: filePath, repository: { full_name: `${owner}/${name}`, name, html_url: `https://github.com/${owner}/${name}`, owner: { login: owner } } };
}

test("same-name candidates survive the per-run budget and are indexed later", async (t) => {
  const html = gameFiles()["index.html"];
  const fixture = { blobs: { bob: html, carol: html }, searchResults: { "rpg_core.js extension:html": [searchItem("Bob", "game", "bob"), searchItem("Carol", "game", "carol")] } };
  const w = await workspace(t, [entry], fixture);
  await w.run("index-github-rpgmaker-repos.mjs", { MAX_CANDIDATES_PER_RUN: "1" });
  assert.equal((await w.read("list.json")).length, 2);
  assert.equal((await w.read("candidate-queue.json"))[0].owner, "Carol");
  await w.run("index-github-rpgmaker-repos.mjs", { MAX_CANDIDATES_PER_RUN: "1" });
  assert.equal((await w.read("list.json")).length, 3);
  assert.deepEqual(await w.read("candidate-queue.json"), []);
});

test("MZ main.js discovery finds its dynamically loaded HTML entry", async (t) => {
  const files = gameFiles({ engine: "RPG Maker MZ" });
  const w = await workspace(t, [], { files, blobs: { mz: files["js/main.js"] }, searchResults: { "rmmz_core.js filename:main.js": [searchItem("Bob", "MZ", "mz", "js/main.js")] } });
  await w.run("index-github-rpgmaker-repos.mjs");
  const list = await w.read("list.json");
  assert.equal(list.length, 1);
  assert.equal(list[0].engine, "RPG Maker MZ");
  assert.equal(list[0].sourcePath, "index.html");
});

test("fork reports record actual names and are emitted even without failures", async (t) => {
  const w = await workspace(t, [entry], { orgRepos: [{ name: "legacy-game", fork: true, parent: { full_name: "Alice/game" } }] });
  await w.run("fork-listed-repos.mjs");
  const report = await w.read("fork-failures/fork-failures.json");
  assert.equal(report.forks[0].forkName, "legacy-game");
  assert.equal(report.forks[0].entryId, entry.id);
  assert.deepEqual(report.failures, []);
  await w.write("workflow-failures/report.json", report);
  await w.run("plan-fork-repos.mjs");
  const plan = await w.read("workflow-plan/plan.json");
  assert.equal(plan.targets[0].repo, "legacy-game");
  assert.equal(plan.targets[0].entryId, entry.id);
});

test("missing results advance failures and the queue even with no artifacts", async (t) => {
  const w = await workspace(t);
  await w.write("workflow-plan/plan.json", { checkedAt: "2026-09-16T01:00:00Z", targets: [{ repo: "Alice-game", entryId: entry.id, indexedSource: "alice/game" }] });
  await w.run("update-list-from-results.mjs");
  const updated = (await w.read("list.json"))[0];
  assert.equal(updated.status, "check_error");
  assert.equal(updated.checkedAt, "2026-09-16T01:00:00Z");
  assert.equal(updated.consecutiveFailures, 1);
  assert.match(updated.lastCheckError, /produced no result/);
  await w.run("update-list-from-results.mjs", { RETRY_LIMIT: "2" });
  assert.equal((await w.read("list.json"))[0].status, "retry_exhausted");
});

test("collision results cannot revive a terminal entry or reach another source", async (t) => {
  const retired = { ...entry, id: "retired", owner: "a-b", name: "c", status: "invalid_structure", forkName: "a-b-c" };
  const active = { ...entry, id: "active", owner: "a", name: "b-c", forkName: undefined };
  const names = getForkNames([retired, active]);
  const forkName = names.get("a/b-c");
  const w = await workspace(t, [retired, active], { orgRepos: [{ name: forkName, fork: false }] });
  await w.run("plan-fork-repos.mjs");
  assert.equal((await w.read("workflow-plan/plan.json")).targets[0].repo, forkName);
  await w.write("workflow-results/result.json", { entryId: "active", indexedSource: "a/b-c", forkName, status: "verified", pagesUrl: `https://webrpg.org/${forkName}/`, entryPath: "index.html", sourceRepo: "root/another-game" });
  await w.run("update-list-from-results.mjs");
  const list = await w.read("list.json");
  assert.equal(list.find((item) => item.id === "retired").status, "invalid_structure");
  assert.equal(list.find((item) => item.id === "active").status, "verified");
  assert.equal(list.find((item) => item.id === "active").owner, "a");
});

test("aggregation processes fork failures even with an empty prepare plan", async (t) => {
  const w = await workspace(t, [{ ...entry, forkName: undefined }]);
  await w.write("workflow-plan/plan.json", { targets: [] });
  await w.write("workflow-failures/report.json", { checkedAt: "2026-09-16T01:00:00Z", failures: [{ source: "Alice/game", kind: "permanent", message: "Not Found" }] });
  await w.run("update-list-from-results.mjs");
  const updated = (await w.read("list.json"))[0];
  assert.equal(updated.status, "unavailable");
  assert.equal(updated.checkedAt, "2026-09-16T01:00:00Z");
});

test("ambiguous App permission and tree races use bounded transient retries", async (t) => {
  const w = await workspace(t, [entry]);
  for (const [status,message,kind] of [
    [403,"Resource not accessible by integration","transient"],
    [422,"Tree SHA does not exist","transient"],
    [422,"Sorry, your request timed out.  It's likely that your input was too large to process.","transient"],
    [429,"Too Many Requests","transient"],
    [404,"Not Found","permanent"],
    [422,"Invalid payload","permanent"],
  ]) {
    await w.run("process-fork-repo.mjs", {}, {failRequest:"/repos/WebRPG-org/Alice-game",failRequestStatus:status,failRequestMessage:message});
    const result=(await fs.readdir(path.join(w.dir,"workflow-results"))).find(name=>name.endsWith(".json"));
    const data=await w.read("workflow-results/"+result);
    assert.equal(data.failureKind,kind,message);
  }
});

test("githubRequest retries transient 5xx and 422 timeout errors until a retry succeeds", async (t) => {
  const files = gameFiles({ prepared: true });
  for (const [status, message] of [
    [502, "Server Error"],
    [503, "Service Unavailable"],
    [504, "Gateway Timeout"],
    [422, "Sorry, your request timed out.  It's likely that your input was too large to process."],
  ]) {
    const w = await workspace(t, [entry]);
    const { snapshot } = await w.run("process-fork-repo.mjs", {}, {
      files,
      failRequest: "/repos/WebRPG-org/Alice-game",
      failRequestStatus: status,
      failRequestMessage: message,
      failRequestTimes: 2,
    });
    const data = await w.read("workflow-results/Alice-game.json");
    assert.equal(data.status, "verified", `HTTP ${status} should recover after retries`);
    const repoGets = snapshot.requests.filter((req) => req.method === "GET" && req.pathname === "/repos/WebRPG-org/Alice-game");
    assert.equal(repoGets.length, 3, `HTTP ${status} should retry twice before succeeding`);
  }
});

test("githubRequest bounds transient retries and does not retry permanent 422 errors", async (t) => {
  const w = await workspace(t, [entry]);
  const transientRun = await w.run("process-fork-repo.mjs", { GITHUB_API_MAX_RETRIES: "2" }, {
    failRequest: "/repos/WebRPG-org/Alice-game",
    failRequestStatus: 502,
    failRequestMessage: "Server Error",
  });
  const transientResult = await w.read("workflow-results/Alice-game.json");
  assert.equal(transientResult.status, "check_error");
  assert.equal(transientResult.failureKind, "transient");
  assert.equal(
    transientRun.snapshot.requests.filter((req) => req.pathname === "/repos/WebRPG-org/Alice-game").length,
    3,
  );

  const permanentRun = await w.run("process-fork-repo.mjs", { GITHUB_API_MAX_RETRIES: "2" }, {
    failRequest: "/repos/WebRPG-org/Alice-game",
    failRequestStatus: 422,
    failRequestMessage: "Invalid payload",
  });
  const permanentResult = await w.read("workflow-results/Alice-game.json");
  assert.equal(permanentResult.status, "check_error");
  assert.equal(permanentResult.failureKind, "permanent");
  assert.equal(
    permanentRun.snapshot.requests.filter((req) => req.pathname === "/repos/WebRPG-org/Alice-game").length,
    1,
  );
});

test("reconciles executed DELETE with lost 504 response instead of replaying into 404", async (t) => {
  const w = await workspace(t, [entry]);
  const { snapshot } = await w.run("process-fork-repo.mjs", { GITHUB_API_MAX_RETRIES: "0" }, {
    files: { "README.md": "not an rpg maker game" },
    repo: { fork: true, parent: { full_name: "Alice/game" } },
    failRequest: "/repos/WebRPG-org/Alice-game",
    failRequestMethod: "DELETE",
    failRequestStatus: 504,
    failRequestMessage: "Gateway Timeout",
    failRequestTimes: 1,
    failRequestAfterExecute: true,
  });
  const data = await w.read("workflow-results/Alice-game.json");
  assert.equal(data.status, "invalid_structure", data.error);
  assert.equal(data.deleted, true);
  assert.ok(data.deletedAt);
  const deletes = snapshot.requests.filter((req) => req.method === "DELETE" && req.pathname === "/repos/WebRPG-org/Alice-game");
  assert.equal(deletes.length, 1, "should not blindly replay DELETE after remote state confirms deletion");
  const deleteIdx = snapshot.requests.findIndex((req) => req.method === "DELETE" && req.pathname === "/repos/WebRPG-org/Alice-game");
  const reconcileGets = snapshot.requests.slice(deleteIdx + 1).filter((req) => req.method === "GET" && req.pathname === "/repos/WebRPG-org/Alice-game");
  assert.equal(reconcileGets.length, 1, "should verify repository state with GET after ambiguous DELETE");
});

test("fails closed on unexecuted ambiguous DELETE instead of replaying after GET", async (t) => {
  const w = await workspace(t, [entry]);
  const { snapshot } = await w.run("process-fork-repo.mjs", { GITHUB_API_MAX_RETRIES: "2", GITHUB_API_RETRY_BASE_DELAY_MS: "20" }, {
    files: { "README.md": "not an rpg maker game" },
    repo: { fork: true, parent: { full_name: "Alice/game" } },
    failRequest: "/repos/WebRPG-org/Alice-game",
    failRequestMethod: "DELETE",
    failRequestStatus: 502,
    failRequestMessage: "Server Error",
    failRequestTimes: 1,
  });
  const data = await w.read("workflow-results/Alice-game.json");
  assert.equal(data.status, "check_error");
  assert.equal(data.failureKind, "transient");
  const deletes = snapshot.requests.filter((req) => req.method === "DELETE" && req.pathname === "/repos/WebRPG-org/Alice-game");
  assert.equal(deletes.length, 1, "ambiguous unexecuted DELETE must fail closed without replaying");
  assert.deepEqual(snapshot.deletedRepos, []);
});

test("reconciles executed PATCH ref and POST pages with lost responses without blind replay", async (t) => {
  const w1 = await workspace(t, [entry]);
  const patchRun = await w1.run("process-fork-repo.mjs", {}, {
    files: gameFiles(),
    failRequest: "/git/refs/heads/main",
    failRequestMethod: "PATCH",
    failRequestStatus: 502,
    failRequestMessage: "Server Error",
    failRequestTimes: 1,
    failRequestAfterExecute: true,
  });
  const patchResult = await w1.read("workflow-results/Alice-game.json");
  assert.equal(patchResult.status, "verified", patchResult.error);
  assert.equal(
    patchRun.snapshot.requests.filter((req) => req.method === "PATCH" && req.pathname.includes("/git/refs/heads/main")).length,
    1,
    "should reconcile updated branch ref without replaying PATCH",
  );

  const w2 = await workspace(t, [entry]);
  const pagesRun = await w2.run("process-fork-repo.mjs", {}, {
    files: gameFiles({ prepared: true }),
    pages: false,
    failRequest: "/pages",
    failRequestMethod: "POST",
    failRequestStatus: 504,
    failRequestMessage: "Gateway Timeout",
    failRequestTimes: 1,
    failRequestAfterExecute: true,
  });
  const pagesResult = await w2.read("workflow-results/Alice-game.json");
  assert.equal(pagesResult.status, "verified", pagesResult.error);
  assert.equal(pagesResult.pagesEnabled, true);
  assert.equal(
    pagesRun.snapshot.requests.filter((req) => req.method === "POST" && req.pathname.endsWith("/pages")).length,
    1,
    "should reconcile enabled Pages via GET without replaying POST into 409",
  );
});

test("retries explicitly idempotent POST /git/trees on HTTP 422 timeout", async (t) => {
  const w = await workspace(t, [entry]);
  const { snapshot } = await w.run("process-fork-repo.mjs", {}, {
    files: gameFiles(),
    failRequest: "/git/trees",
    failRequestMethod: "POST",
    failRequestStatus: 422,
    failRequestMessage: "Sorry, your request timed out.  It's likely that your input was too large to process.",
    failRequestTimes: 2,
  });
  const data = await w.read("workflow-results/Alice-game.json");
  assert.equal(data.status, "verified", data.error);
  const treePosts = snapshot.requests.filter((req) => req.method === "POST" && req.pathname.endsWith("/git/trees"));
  assert.equal(treePosts.length, 3, "content-addressed POST /git/trees should retry twice before succeeding");
});

test("updateBranchRef with force=true fails closed on unapplied PATCH and reconciles thrown response", async (t) => {
  const baseRepo = { id: 1001, fork: true, parent: { full_name: "Alice/game" } };
  const upstreamRule = {
    match: "/repos/Alice/game/git/ref/heads/main",
    method: "GET",
    responses: [{ status: 200, body: { object: { sha: "upstream-new-sha" } } }],
    sticky: true,
  };
  const upstreamCommitRule = {
    match: "/repos/WebRPG-org/Alice-game/git/commits/upstream-new-sha",
    method: "GET",
    responses: [{ status: 200, body: { tree: { sha: "tree" } } }],
    sticky: true,
  };

  // Case 1: concurrent third SHA must stop without replaying force PATCH.
  const wThird = await workspace(t, [entry]);
  const thirdRun = await wThird.run("process-fork-repo.mjs", {}, {
    files: gameFiles({ prepared: true }),
    repo: baseRepo,
    failRequest: "/git/refs/heads/main",
    failRequestMethod: "PATCH",
    failRequestStatus: 502,
    failRequestMessage: "Server Error",
    failRequestTimes: 1,
    apiResponses: [
      upstreamRule,
      {
        match: "/repos/WebRPG-org/Alice-game/git/ref/heads/main",
        method: "GET",
        responses: [
          { status: 200, body: { object: { sha: "head" } } },
          { status: 200, body: { object: { sha: "concurrent-third-sha" } } },
        ],
      },
    ],
  });
  const thirdResult = await wThird.read("workflow-results/Alice-game.json");
  assert.equal(thirdResult.status, "check_error");
  assert.equal(thirdResult.failureKind, "transient");
  assert.equal(
    thirdRun.snapshot.requests.filter((req) => req.method === "PATCH" && req.pathname.includes("/git/refs/heads/main")).length,
    1,
    "force=true PATCH must NOT replay when branch moved to a concurrent third SHA",
  );

  // Case 2: unapplied force PATCH still at original SHA must fail closed without sleeping/replaying.
  const wUnapplied = await workspace(t, [entry]);
  const unappliedRun = await wUnapplied.run("process-fork-repo.mjs", { GITHUB_API_MAX_RETRIES: "2", GITHUB_API_RETRY_BASE_DELAY_MS: "20" }, {
    files: gameFiles({ prepared: true }),
    repo: baseRepo,
    failRequest: "/git/refs/heads/main",
    failRequestMethod: "PATCH",
    failRequestStatus: 502,
    failRequestMessage: "Server Error",
    failRequestTimes: 1,
    apiResponses: [upstreamRule, upstreamCommitRule],
  });
  const unappliedResult = await wUnapplied.read("workflow-results/Alice-game.json");
  assert.equal(unappliedResult.status, "check_error");
  assert.equal(unappliedResult.failureKind, "transient");
  assert.equal(
    unappliedRun.snapshot.requests.filter((req) => req.method === "PATCH" && req.pathname.includes("/git/refs/heads/main")).length,
    1,
    "unapplied force=true PATCH must fail closed instead of replaying after GET",
  );
  assert.equal(unappliedRun.snapshot.head, "head");

  // Case 3: executed force PATCH with thrown transport exception reconciles to target SHA without replay.
  const wThrown = await workspace(t, [entry]);
  const thrownRun = await wThrown.run("process-fork-repo.mjs", { GITHUB_API_MAX_RETRIES: "0" }, {
    files: gameFiles({ prepared: true }),
    repo: baseRepo,
    failRequest: "/git/refs/heads/main",
    failRequestMethod: "PATCH",
    failRequestNetworkError: true,
    failRequestMessage: "ECONNRESET",
    failRequestTimes: 1,
    failRequestAfterExecute: true,
    apiResponses: [upstreamRule, upstreamCommitRule],
  });
  const thrownResult = await wThrown.read("workflow-results/Alice-game.json");
  assert.equal(thrownResult.status, "verified", thrownResult.error);
  assert.equal(
    thrownRun.snapshot.requests.filter((req) => req.method === "PATCH" && req.pathname.includes("/git/refs/heads/main")).length,
    1,
    "executed force=true PATCH with thrown network error should reconcile via GET without replaying",
  );
});

test("deleteForkRepository stops on recreated non-fork or different repo ID/source and reconciles thrown responses", async (t) => {
  const originalRepo = { id: 1001, name: "Alice-game", html_url: "https://github.com/WebRPG-org/Alice-game", default_branch: "main", fork: true, parent: { full_name: "Alice/game" }, size: 10 };

  // Case 1: recreated non-fork with different repo ID must NOT reissue DELETE.
  const wNonFork = await workspace(t, [entry]);
  const nonForkRun = await wNonFork.run("process-fork-repo.mjs", {}, {
    files: { "README.md": "not an rpg maker game" },
    failRequest: "/repos/WebRPG-org/Alice-game",
    failRequestMethod: "DELETE",
    failRequestStatus: 502,
    failRequestMessage: "Server Error",
    failRequestTimes: 1,
    apiResponses: [
      {
        exactPath: "/repos/WebRPG-org/Alice-game",
        method: "GET",
        responses: [
          { status: 200, body: originalRepo },
          { status: 200, body: { ...originalRepo, id: 9999, fork: false, parent: null } },
        ],
      },
    ],
  });
  const nonForkResult = await wNonFork.read("workflow-results/Alice-game.json");
  assert.equal(nonForkResult.status, "check_error");
  assert.equal(
    nonForkRun.snapshot.requests.filter((req) => req.method === "DELETE" && req.pathname === "/repos/WebRPG-org/Alice-game").length,
    1,
    "DELETE must NOT replay when GET returns a recreated non-fork / different repo ID",
  );

  // Case 2: recreated fork with different ID and different parent source must NOT reissue DELETE.
  const wDiffSource = await workspace(t, [entry]);
  const diffSourceRun = await wDiffSource.run("process-fork-repo.mjs", {}, {
    files: { "README.md": "not an rpg maker game" },
    failRequest: "/repos/WebRPG-org/Alice-game",
    failRequestMethod: "DELETE",
    failRequestStatus: 504,
    failRequestMessage: "Gateway Timeout",
    failRequestTimes: 1,
    apiResponses: [
      {
        exactPath: "/repos/WebRPG-org/Alice-game",
        method: "GET",
        responses: [
          { status: 200, body: originalRepo },
          { status: 200, body: { ...originalRepo, id: 2002, fork: true, parent: { full_name: "Bob/other-game" } } },
        ],
      },
    ],
  });
  const diffSourceResult = await wDiffSource.read("workflow-results/Alice-game.json");
  assert.equal(diffSourceResult.status, "check_error");
  assert.equal(
    diffSourceRun.snapshot.requests.filter((req) => req.method === "DELETE" && req.pathname === "/repos/WebRPG-org/Alice-game").length,
    1,
    "DELETE must NOT replay when GET returns a different repo ID/source",
  );

  // Case 3: executed DELETE + thrown transport error reconciles via GET 404 without replay.
  const wThrown = await workspace(t, [entry]);
  const thrownRun = await wThrown.run("process-fork-repo.mjs", { GITHUB_API_MAX_RETRIES: "0" }, {
    files: { "README.md": "not an rpg maker game" },
    repo: { id: 1001, fork: true, parent: { full_name: "Alice/game" } },
    failRequest: "/repos/WebRPG-org/Alice-game",
    failRequestMethod: "DELETE",
    failRequestNetworkError: true,
    failRequestMessage: "socket hang up",
    failRequestTimes: 1,
    failRequestAfterExecute: true,
  });
  const thrownResult = await wThrown.read("workflow-results/Alice-game.json");
  assert.equal(thrownResult.status, "invalid_structure", thrownResult.error);
  assert.equal(thrownResult.deleted, true);
  assert.equal(
    thrownRun.snapshot.requests.filter((req) => req.method === "DELETE" && req.pathname === "/repos/WebRPG-org/Alice-game").length,
    1,
    "executed DELETE with thrown network error should reconcile via GET 404 without replaying",
  );
});

test("reconciles executed PATCH and POST pages on thrown response-body/transport exceptions", async (t) => {
  const wPatch = await workspace(t, [entry]);
  const patchRun = await wPatch.run("process-fork-repo.mjs", { GITHUB_API_MAX_RETRIES: "0" }, {
    files: gameFiles(),
    failRequest: "/git/refs/heads/main",
    failRequestMethod: "PATCH",
    failRequestBodyError: true,
    failRequestMessage: "aborted while reading body",
    failRequestTimes: 1,
    failRequestAfterExecute: true,
  });
  const patchResult = await wPatch.read("workflow-results/Alice-game.json");
  assert.equal(patchResult.status, "verified", patchResult.error);
  assert.equal(
    patchRun.snapshot.requests.filter((req) => req.method === "PATCH" && req.pathname.includes("/git/refs/heads/main")).length,
    1,
    "executed PATCH with thrown response-body error should reconcile via GET without replaying",
  );

  const wPages = await workspace(t, [entry]);
  const pagesRun = await wPages.run("process-fork-repo.mjs", { GITHUB_API_MAX_RETRIES: "0" }, {
    files: gameFiles({ prepared: true }),
    pages: false,
    failRequest: "/pages",
    failRequestMethod: "POST",
    failRequestNetworkError: true,
    failRequestMessage: "ECONNRESET",
    failRequestTimes: 1,
    failRequestAfterExecute: true,
  });
  const pagesResult = await wPages.read("workflow-results/Alice-game.json");
  assert.equal(pagesResult.status, "verified", pagesResult.error);
  assert.equal(pagesResult.pagesEnabled, true);
  assert.equal(
    pagesRun.snapshot.requests.filter((req) => req.method === "POST" && req.pathname.endsWith("/pages")).length,
    1,
    "executed POST /pages with thrown transport error should reconcile via GET without replaying",
  );
});

test("Pages PUT fails closed on unapplied or divergent config and reconciles thrown response", async (t) => {
  // Case 1: concurrent divergent Pages configuration must stop without replaying PUT.
  const wDivergent = await workspace(t, [entry]);
  const divergentRun = await wDivergent.run("process-fork-repo.mjs", {}, {
    files: gameFiles({ prepared: true }),
    pages: { source: { branch: "gh-pages", path: "/" } },
    failRequest: "/pages",
    failRequestMethod: "PUT",
    failRequestStatus: 502,
    failRequestMessage: "Server Error",
    failRequestTimes: 1,
    apiResponses: [
      {
        match: "/repos/WebRPG-org/Alice-game/pages",
        method: "GET",
        responses: [
          { status: 200, body: { source: { branch: "gh-pages", path: "/" } } },
          { status: 200, body: { source: { branch: "docs-branch", path: "/docs" } } },
        ],
      },
    ],
  });
  const divergentResult = await wDivergent.read("workflow-results/Alice-game.json");
  assert.equal(divergentResult.status, "check_error");
  assert.equal(
    divergentRun.snapshot.requests.filter((req) => req.method === "PUT" && req.pathname.endsWith("/pages")).length,
    1,
    "PUT /pages must NOT replay when remote Pages config diverged to a third configuration",
  );

  // Case 2: unapplied PUT /pages still at original config must fail closed without sleeping/replaying.
  const wUnapplied = await workspace(t, [entry]);
  const unappliedRun = await wUnapplied.run("process-fork-repo.mjs", { GITHUB_API_MAX_RETRIES: "2", GITHUB_API_RETRY_BASE_DELAY_MS: "20" }, {
    files: gameFiles({ prepared: true }),
    pages: { source: { branch: "gh-pages", path: "/" } },
    failRequest: "/pages",
    failRequestMethod: "PUT",
    failRequestStatus: 502,
    failRequestMessage: "Server Error",
    failRequestTimes: 1,
  });
  const unappliedResult = await wUnapplied.read("workflow-results/Alice-game.json");
  assert.equal(unappliedResult.status, "check_error");
  assert.equal(unappliedResult.failureKind, "transient");
  assert.equal(
    unappliedRun.snapshot.requests.filter((req) => req.method === "PUT" && req.pathname.endsWith("/pages")).length,
    1,
    "unapplied PUT /pages must fail closed instead of replaying after GET",
  );
  assert.deepEqual(unappliedRun.snapshot.pages, { source: { branch: "gh-pages", path: "/" } });

  // Case 3: executed PUT /pages + thrown transport exception reconciles via GET without replay.
  const wThrown = await workspace(t, [entry]);
  const thrownRun = await wThrown.run("process-fork-repo.mjs", { GITHUB_API_MAX_RETRIES: "0" }, {
    files: gameFiles({ prepared: true }),
    pages: { source: { branch: "gh-pages", path: "/" } },
    failRequest: "/pages",
    failRequestMethod: "PUT",
    failRequestNetworkError: true,
    failRequestMessage: "ETIMEDOUT",
    failRequestTimes: 1,
    failRequestAfterExecute: true,
  });
  const thrownResult = await wThrown.read("workflow-results/Alice-game.json");
  assert.equal(thrownResult.status, "verified", thrownResult.error);
  assert.equal(
    thrownRun.snapshot.requests.filter((req) => req.method === "PUT" && req.pathname.endsWith("/pages")).length,
    1,
    "executed PUT /pages with thrown transport error should reconcile via GET without replaying",
  );
});

test("ambiguous PATCH, DELETE, and Pages writes fail closed when concurrent state changes during backoff (HTTP and thrown failures)", async (t) => {
  const backoffEnv = { GITHUB_API_MAX_RETRIES: "2", GITHUB_API_RETRY_BASE_DELAY_MS: "30" };
  const failureModes = [
    {
      label: "HTTP 502",
      fixture: { failRequestStatus: 502, failRequestMessage: "Bad Gateway" },
    },
    {
      label: "thrown network error",
      fixture: { failRequestNetworkError: true, failRequestMessage: "ECONNRESET" },
    },
    {
      label: "thrown response-body error",
      fixture: { failRequestBodyError: true, failRequestMessage: "aborted while reading body" },
    },
  ];

  // 1. PATCH /git/refs/heads/main (both force=false and force=true):
  //    PATCH(base) -> failure, GET(base) sees base, then concurrent writer advances ref during backoff.
  for (const mode of failureModes) {
    // 1a. Non-force PATCH (commitHtmlUpdates)
    const wPatch = await workspace(t, [entry]);
    const patchRun = await wPatch.run("process-fork-repo.mjs", backoffEnv, {
      files: gameFiles(),
      failRequest: "/git/refs/heads/main",
      failRequestMethod: "PATCH",
      failRequestTimes: 1,
      ...mode.fixture,
      concurrentMutation: {
        exactPath: "/repos/WebRPG-org/Alice-game/git/ref/heads/main",
        method: "GET",
        onHit: 2, // 1st GET is initial read, 2nd GET is post-failure reconciliation read
        setHead: "concurrent-newer-sha",
      },
    });
    const patchResult = await wPatch.read("workflow-results/Alice-game.json");
    assert.equal(patchResult.status, "check_error", `PATCH (force=false) ${mode.label}`);
    assert.equal(patchResult.failureKind, "transient", `PATCH (force=false) ${mode.label}`);
    assert.equal(
      patchRun.snapshot.requests.filter((req) => req.method === "PATCH" && req.pathname.includes("/git/refs/heads/main")).length,
      1,
      `PATCH (force=false) ${mode.label} must not replay after stale GET`,
    );
    assert.equal(
      patchRun.snapshot.head,
      "concurrent-newer-sha",
      `PATCH (force=false) ${mode.label} must not clobber ref advanced during backoff`,
    );

    // 1b. Force PATCH (resetForkToSource)
    const wForce = await workspace(t, [entry]);
    const forceRun = await wForce.run("process-fork-repo.mjs", backoffEnv, {
      files: gameFiles({ prepared: true }),
      repo: { id: 1001, fork: true, parent: { full_name: "Alice/game" } },
      failRequest: "/git/refs/heads/main",
      failRequestMethod: "PATCH",
      failRequestTimes: 1,
      ...mode.fixture,
      apiResponses: [
        {
          match: "/repos/Alice/game/git/ref/heads/main",
          method: "GET",
          responses: [{ status: 200, body: { object: { sha: "upstream-new-sha" } } }],
          sticky: true,
        },
        {
          match: "/repos/WebRPG-org/Alice-game/git/commits/upstream-new-sha",
          method: "GET",
          responses: [{ status: 200, body: { tree: { sha: "tree" } } }],
          sticky: true,
        },
      ],
      concurrentMutation: {
        exactPath: "/repos/WebRPG-org/Alice-game/git/ref/heads/main",
        method: "GET",
        onHit: 2,
        setHead: "concurrent-newer-sha",
      },
    });
    const forceResult = await wForce.read("workflow-results/Alice-game.json");
    assert.equal(forceResult.status, "check_error", `PATCH (force=true) ${mode.label}`);
    assert.equal(forceResult.failureKind, "transient", `PATCH (force=true) ${mode.label}`);
    assert.equal(
      forceRun.snapshot.requests.filter((req) => req.method === "PATCH" && req.pathname.includes("/git/refs/heads/main")).length,
      1,
      `PATCH (force=true) ${mode.label} must not replay after stale GET`,
    );
    assert.equal(
      forceRun.snapshot.head,
      "concurrent-newer-sha",
      `PATCH (force=true) ${mode.label} must not clobber ref advanced during backoff`,
    );

    // 2. DELETE /repos/WebRPG-org/Alice-game:
    //    DELETE -> failure, GET sees original repo id=1001, then repo is concurrently replaced during backoff.
    const wDelete = await workspace(t, [entry]);
    const deleteRun = await wDelete.run("process-fork-repo.mjs", backoffEnv, {
      files: { "README.md": "not an rpg maker game" },
      repo: { id: 1001, fork: true, parent: { full_name: "Alice/game" } },
      failRequest: "/repos/WebRPG-org/Alice-game",
      failRequestMethod: "DELETE",
      failRequestTimes: 1,
      ...mode.fixture,
      concurrentMutation: {
        exactPath: "/repos/WebRPG-org/Alice-game",
        method: "GET",
        onHit: 2,
        setRepo: { id: 9999, fork: false, parent: null },
      },
    });
    const deleteResult = await wDelete.read("workflow-results/Alice-game.json");
    assert.equal(deleteResult.status, "check_error", `DELETE ${mode.label}`);
    assert.equal(deleteResult.failureKind, "transient", `DELETE ${mode.label}`);
    assert.equal(
      deleteRun.snapshot.requests.filter((req) => req.method === "DELETE" && req.pathname === "/repos/WebRPG-org/Alice-game").length,
      1,
      `DELETE ${mode.label} must not replay after stale GET`,
    );
    assert.deepEqual(
      deleteRun.snapshot.deletedRepos,
      [],
      `DELETE ${mode.label} must not delete a concurrently recreated repo`,
    );
    assert.equal(deleteRun.snapshot.repo.id, 9999);

    // 3. PUT /pages:
    //    PUT -> failure, GET sees original config, then concurrent writer updates Pages during backoff.
    const wPagesPut = await workspace(t, [entry]);
    const pagesPutRun = await wPagesPut.run("process-fork-repo.mjs", backoffEnv, {
      files: gameFiles({ prepared: true }),
      pages: { source: { branch: "gh-pages", path: "/" } },
      failRequest: "/pages",
      failRequestMethod: "PUT",
      failRequestTimes: 1,
      ...mode.fixture,
      concurrentMutation: {
        exactPath: "/repos/WebRPG-org/Alice-game/pages",
        method: "GET",
        onHit: 2,
        setPages: { source: { branch: "docs-branch", path: "/docs" } },
      },
    });
    const pagesPutResult = await wPagesPut.read("workflow-results/Alice-game.json");
    assert.equal(pagesPutResult.status, "check_error", `PUT /pages ${mode.label}`);
    assert.equal(pagesPutResult.failureKind, "transient", `PUT /pages ${mode.label}`);
    assert.equal(
      pagesPutRun.snapshot.requests.filter((req) => req.method === "PUT" && req.pathname.endsWith("/pages")).length,
      1,
      `PUT /pages ${mode.label} must not replay after stale GET`,
    );
    assert.deepEqual(
      pagesPutRun.snapshot.pages,
      { source: { branch: "docs-branch", path: "/docs" } },
      `PUT /pages ${mode.label} must not clobber Pages config changed during backoff`,
    );

    // 4. POST /pages:
    //    POST -> failure, GET sees 404, then concurrent writer enables Pages with different config during backoff.
    const wPagesPost = await workspace(t, [entry]);
    const pagesPostRun = await wPagesPost.run("process-fork-repo.mjs", backoffEnv, {
      files: gameFiles({ prepared: true }),
      pages: false,
      failRequest: "/pages",
      failRequestMethod: "POST",
      failRequestTimes: 1,
      ...mode.fixture,
      concurrentMutation: {
        exactPath: "/repos/WebRPG-org/Alice-game/pages",
        method: "GET",
        onHit: 2,
        setPages: { source: { branch: "docs-branch", path: "/docs" } },
      },
    });
    const pagesPostResult = await wPagesPost.read("workflow-results/Alice-game.json");
    assert.equal(pagesPostResult.status, "check_error", `POST /pages ${mode.label}`);
    assert.equal(pagesPostResult.failureKind, "transient", `POST /pages ${mode.label}`);
    assert.equal(
      pagesPostRun.snapshot.requests.filter((req) => req.method === "POST" && req.pathname.endsWith("/pages")).length,
      1,
      `POST /pages ${mode.label} must not replay after stale GET`,
    );
    assert.deepEqual(
      pagesPostRun.snapshot.pages,
      { source: { branch: "docs-branch", path: "/docs" } },
      `POST /pages ${mode.label} must preserve Pages config concurrently created during backoff`,
    );
  }
});

test("inconclusive readback on renamed default branch preserves transient classification and visible catalog state", async (t) => {
  const verifiedEntry = {
    ...entry,
    status: "verified",
    pagesUrl: "https://webrpg.org/Alice-game/",
    entryPath: "index.html",
    cover: "https://webrpg.org/Alice-game/cover.png",
    coverPath: "cover.png",
    validationScore: 100,
    totalSize: 1024,
    dataSize: 512,
    sourceHeadSha: "old-source-sha",
  };
  const modes = [
    {
      label: "HTTP 502",
      patchResponse: { status: 502, message: "Bad Gateway" },
      errorPattern: /GitHub API 502: Bad Gateway \(reconciliation inconclusive: observation returned HTTP 404\)/,
    },
    {
      label: "transport reset",
      patchResponse: { networkError: true, message: "simulated network error: ECONNRESET" },
      errorPattern: /simulated network error: ECONNRESET \(reconciliation inconclusive: observation returned HTTP 404\)/,
    },
  ];

  for (const mode of modes) {
    // 1. PATCH with force=true (resetForkToSource) -> ambiguous failure, then GET old renamed ref -> 404.
    const wForce = await workspace(t, [verifiedEntry]);
    const forceRun = await wForce.run("process-fork-repo.mjs", { GITHUB_API_MAX_RETRIES: "2" }, {
      files: gameFiles({ prepared: true }),
      repo: { default_branch: "master", fork: true, parent: { full_name: "Alice/game" } },
      apiResponses: [
        { exactPath: "/repos/Alice/game", method: "GET", responses: [{ status: 200, body: { default_branch: "main", size: 10 } }] },
        { exactPath: "/repos/Alice/game/git/ref/heads/main", method: "GET", responses: [{ status: 200, body: { object: { sha: "source-head-sha" } } }] },
        {
          exactPath: "/repos/WebRPG-org/Alice-game/git/ref/heads/master",
          method: "GET",
          responses: [
            { status: 200, body: { object: { sha: "head" } } },
            { status: 404, message: "Not Found" },
          ],
          sticky: true,
        },
        {
          exactPath: "/repos/WebRPG-org/Alice-game/git/refs/heads/master",
          method: "PATCH",
          responses: [mode.patchResponse],
          sticky: true,
        },
      ],
    });
    const forceResult = await wForce.read("workflow-results/Alice-game.json");
    assert.equal(forceResult.status, "check_error", `force=true ${mode.label}`);
    assert.equal(forceResult.failureKind, "transient", `force=true ${mode.label} must stay transient`);
    assert.match(forceResult.error, mode.errorPattern, `force=true ${mode.label} must preserve original error and safe observation diagnostic`);
    const forcePatches = forceRun.snapshot.requests.filter((req) => req.method === "PATCH" && req.pathname === "/repos/WebRPG-org/Alice-game/git/refs/heads/master");
    assert.equal(forcePatches.length, 1, `force=true ${mode.label} must not replay PATCH`);
    assert.equal(forcePatches[0].body.force, true);
    const forceRefGets = forceRun.snapshot.requests.filter((req) => req.method === "GET" && req.pathname === "/repos/WebRPG-org/Alice-game/git/ref/heads/master");
    assert.equal(forceRefGets.length, 2, `force=true ${mode.label} should perform initial GET and single reconcile GET`);

    // Cross-layer: update-list-from-results must preserve the verified visible catalog entry.
    await wForce.run("update-list-from-results.mjs");
    const updatedForce = (await wForce.read("list.json"))[0];
    assert.equal(updatedForce.status, "verified", `force=true ${mode.label} must not retire valid fork`);
    assert.equal(updatedForce.pagesUrl, verifiedEntry.pagesUrl);
    assert.equal(updatedForce.cover, verifiedEntry.cover);
    assert.equal(updatedForce.entryPath, verifiedEntry.entryPath);
    assert.equal(updatedForce.validationScore, verifiedEntry.validationScore);
    assert.equal(updatedForce.totalSize, verifiedEntry.totalSize);
    assert.equal(updatedForce.dataSize, verifiedEntry.dataSize);
    assert.equal(updatedForce.invalidReason, undefined);
    assert.equal(updatedForce.consecutiveFailures, 1);
    assert.match(updatedForce.lastCheckError, mode.errorPattern);

    // 2. PATCH with force=false (commit update) -> ambiguous failure, then GET old renamed ref -> 404.
    const wCommit = await workspace(t, [verifiedEntry]);
    const commitRun = await wCommit.run("process-fork-repo.mjs", { GITHUB_API_MAX_RETRIES: "2" }, {
      files: gameFiles(),
      repo: { default_branch: "master" },
      apiResponses: [
        {
          exactPath: "/repos/WebRPG-org/Alice-game/git/ref/heads/master",
          method: "GET",
          responses: [
            { status: 200, body: { object: { sha: "head" } } },
            { status: 404, message: "Not Found" },
          ],
          sticky: true,
        },
        {
          exactPath: "/repos/WebRPG-org/Alice-game/git/refs/heads/master",
          method: "PATCH",
          responses: [mode.patchResponse],
          sticky: true,
        },
      ],
    });
    const commitResult = await wCommit.read("workflow-results/Alice-game.json");
    assert.equal(commitResult.status, "check_error", `force=false ${mode.label}`);
    assert.equal(commitResult.failureKind, "transient", `force=false ${mode.label} must stay transient`);
    assert.match(commitResult.error, mode.errorPattern);
    const commitPatches = commitRun.snapshot.requests.filter((req) => req.method === "PATCH" && req.pathname === "/repos/WebRPG-org/Alice-game/git/refs/heads/master");
    assert.equal(commitPatches.length, 1, `force=false ${mode.label} must not replay PATCH`);
    assert.equal(commitPatches[0].body.force, false);

    await wCommit.run("update-list-from-results.mjs");
    const updatedCommit = (await wCommit.read("list.json"))[0];
    assert.equal(updatedCommit.status, "verified", `force=false ${mode.label} must preserve visible catalog state`);
    assert.equal(updatedCommit.pagesUrl, verifiedEntry.pagesUrl);
    assert.equal(updatedCommit.invalidReason, undefined);
    assert.equal(updatedCommit.consecutiveFailures, 1);
  }

  // 3. Observation throwing non-404 permanent-looking error (403) or transport error during reconcile
  //    must also preserve the underlying ambiguous mutation error without replaying.
  const wObs403 = await workspace(t, [verifiedEntry]);
  const obs403Run = await wObs403.run("process-fork-repo.mjs", { GITHUB_API_MAX_RETRIES: "1" }, {
    files: gameFiles(),
    repo: { default_branch: "master" },
    apiResponses: [
      {
        exactPath: "/repos/WebRPG-org/Alice-game/git/ref/heads/master",
        method: "GET",
        responses: [
          { status: 200, body: { object: { sha: "head" } } },
          { status: 403, message: "Forbidden: secret-detail-should-not-leak" },
        ],
        sticky: true,
      },
      {
        exactPath: "/repos/WebRPG-org/Alice-game/git/refs/heads/master",
        method: "PATCH",
        responses: [{ status: 502, message: "Bad Gateway" }],
        sticky: true,
      },
    ],
  });
  const obs403Result = await wObs403.read("workflow-results/Alice-game.json");
  assert.equal(obs403Result.status, "check_error");
  assert.equal(obs403Result.failureKind, "transient");
  assert.match(obs403Result.error, /GitHub API 502: Bad Gateway \(reconciliation inconclusive: observation returned HTTP 403\)/);
  assert.doesNotMatch(obs403Result.error, /secret-detail-should-not-leak/);
  assert.equal(
    obs403Run.snapshot.requests.filter((req) => req.method === "PATCH" && req.pathname === "/repos/WebRPG-org/Alice-game/git/refs/heads/master").length,
    1,
  );

  // 4. Control: ordinary first-read real 404 still retires the entry as permanent/unavailable.
  const wReal404 = await workspace(t, [verifiedEntry]);
  await wReal404.run("process-fork-repo.mjs", {}, {
    files: gameFiles(),
    failRequest: "/repos/WebRPG-org/Alice-game",
    failRequestMethod: "GET",
    failRequestStatus: 404,
    failRequestMessage: "Not Found",
  });
  const real404Result = await wReal404.read("workflow-results/Alice-game.json");
  assert.equal(real404Result.status, "check_error");
  assert.equal(real404Result.failureKind, "permanent");
  await wReal404.run("update-list-from-results.mjs");
  const retiredEntry = (await wReal404.read("list.json"))[0];
  assert.equal(retiredEntry.status, "unavailable");
  assert.equal(retiredEntry.pagesUrl, undefined);
  assert.equal(retiredEntry.cover, undefined);
  assert.equal(retiredEntry.validationScore, undefined);
  assert.equal(retiredEntry.totalSize, undefined);
  assert.equal(retiredEntry.dataSize, undefined);
  assert.match(retiredEntry.invalidReason, /GitHub API 404/);
});

test("transient failures preserve verified links until the threshold", async (t) => {
  const list = [{ ...entry, status: "verified", pagesUrl: "https://webrpg.org/Alice-game/", cover: "https://webrpg.org/Alice-game/cover.png" }];
  const w = await workspace(t, list);
  await w.write("workflow-results/result.json", { entryId: entry.id, indexedSource: "alice/game", forkName: "Alice-game", status: "check_error", failureKind: "transient", error: "Rate limit" });
  await w.run("update-list-from-results.mjs");
  let updated = (await w.read("list.json"))[0];
  assert.equal(updated.status, "verified");
  assert.ok(updated.pagesUrl);
  assert.ok(updated.cover);
  await w.run("update-list-from-results.mjs");
  await w.run("update-list-from-results.mjs");
  updated = (await w.read("list.json"))[0];
  assert.equal(updated.status, "check_error");
  assert.equal(updated.pagesUrl, undefined);
  assert.equal(updated.cover, undefined);
});

test("successful checks clear errors and stale retirement metadata", async (t) => {
  const w = await workspace(t, [{ ...entry, status: "check_error", invalidReason: "old", deletedAt: "old", duplicateReason: "old", consecutiveFailures: 4 }]);
  await w.write("workflow-results/result.json", { entryId: entry.id, indexedSource: "alice/game", forkName: "Alice-game", status: "verified", pagesUrl: "https://webrpg.org/Alice-game/", entryPath: "index.html", coverPath: "cover.png" });
  await w.run("update-list-from-results.mjs");
  const updated = (await w.read("list.json"))[0];
  for (const field of ["invalidReason", "deletedAt", "duplicateReason", "lastCheckError", "consecutiveFailures"]) assert.equal(updated[field], undefined);
  assert.equal(updated.coverPath, "cover.png");
});

test("a failed candidate is moved behind the remaining queue", async (t) => {
  const html = gameFiles()["index.html"];
  const fixture = { blobs: { bob: html, carol: html }, searchResults: { "rpg_core.js extension:html": [searchItem("Bob", "game", "bob"), searchItem("Carol", "game", "carol")] } };
  const w = await workspace(t, [entry], fixture);
  await w.run("index-github-rpgmaker-repos.mjs", { MAX_CANDIDATES_PER_RUN: "1" }, { ...fixture, failRequest: "/git/blobs/bob", failRequestStatus: 500 });
  assert.equal((await w.read("candidate-queue.json"))[0].owner, "Carol");
  assert.equal((await w.read("candidate-queue.json"))[1].owner, "Bob");
  await w.run("index-github-rpgmaker-repos.mjs", { MAX_CANDIDATES_PER_RUN: "1" });
  assert.ok((await w.read("list.json")).some((item) => item.owner === "Carol"));
});

test("duplicate recovery cannot hide the verified owner when sorted first", () => {
  const verified = { ...entry, status: "verified", pagesUrl: "https://webrpg.org/Alice-game/" };
  const duplicate = { ...entry, id: "duplicate", status: "duplicate_name", duplicateReason: "This repository is already listed." };
  const normalized = normalizeList([duplicate, verified]);
  assert.equal(normalized.find((item) => item.id === entry.id).status, "verified");
  assert.equal(normalized.find((item) => item.id === "duplicate").status, "duplicate_name");
});

test("a wrong-source artifact cannot verify a planned entry", async (t) => {
  const w = await workspace(t);
  await w.write("workflow-plan/plan.json", { targets: [{ entryId: entry.id, indexedSource: "alice/game", repo: "Alice-game" }] });
  await w.write("workflow-results/result.json", { entryId: entry.id, indexedSource: "bob/game", forkName: "Alice-game", status: "verified", pagesUrl: "wrong" });
  await w.run("update-list-from-results.mjs");
  const updated = (await w.read("list.json"))[0];
  assert.equal(updated.status, "check_error");
  assert.equal(updated.pagesUrl, undefined);
});

test("unrelated target repositories are reported instead of claimed", async (t) => {
  const w = await workspace(t, [{ ...entry, forkName: undefined }], { orgRepos: [{ name: "Alice-game", fork: false }] });
  await w.run("fork-listed-repos.mjs");
  const report = await w.read("fork-failures/fork-failures.json");
  assert.deepEqual(report.forks, []);
  assert.equal(report.failures[0].kind, "permanent");
  await w.write("workflow-failures/report.json", report);
  await w.run("plan-fork-repos.mjs");
  assert.deepEqual((await w.read("workflow-plan/plan.json")).targets, []);
});

test("non-rate-limit 403 is not retried and evicts the candidate", async (t) => {
  const html = gameFiles()["index.html"];
  const fixture = {
    blobs: { bob: html, carol: html },
    searchResults: { "rpg_core.js extension:html": [searchItem("Bob", "blocked", "bob"), searchItem("Carol", "game", "carol")] },
    apiResponses: [
      { match: "/git/blobs/bob", responses: [{ status: 403, message: "Repository access blocked" }], sticky: true },
    ],
  };
  const w = await workspace(t, [], fixture);
  const { snapshot } = await w.run("index-github-rpgmaker-repos.mjs", { RETRY_LIMIT: "2" });
  const bobRequests = snapshot.requests.filter((item) => item.pathname.includes("/git/blobs/bob"));
  assert.equal(bobRequests.length, 1);
  assert.deepEqual(await w.read("candidate-queue.json"), []);
  const list = await w.read("list.json");
  assert.equal(list.length, 1);
  assert.equal(list[0].owner, "Carol");
});

test("rate-limit 403 retries boundedly and requeues when exhausted", async (t) => {
  const html = gameFiles()["index.html"];
  const recoveryFixture = {
    blobs: { bob: html },
    searchResults: { "rpg_core.js extension:html": [searchItem("Bob", "game", "bob")] },
    apiResponses: [
      {
        match: "/git/blobs/bob",
        responses: [
          { status: 403, message: "API rate limit exceeded", headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 3600) } },
          { status: 403, message: "Secondary limit", headers: { "retry-after": "120" } },
        ],
      },
    ],
  };
  const w1 = await workspace(t, [], recoveryFixture);
  const { snapshot: snap1 } = await w1.run("index-github-rpgmaker-repos.mjs", { RETRY_LIMIT: "2" });
  assert.equal(snap1.requests.filter((item) => item.pathname.includes("/git/blobs/bob")).length, 3);
  assert.equal((await w1.read("list.json")).length, 1);
  assert.deepEqual(await w1.read("candidate-queue.json"), []);

  const exhaustedFixture = {
    blobs: { bob: html, carol: html },
    searchResults: { "rpg_core.js extension:html": [searchItem("Bob", "game", "bob"), searchItem("Carol", "game", "carol")] },
    apiResponses: [
      {
        match: "/git/blobs/bob",
        responses: [{ status: 403, message: "You have exceeded a secondary rate limit", headers: { "retry-after": "60" } }],
        sticky: true,
      },
    ],
  };
  const w2 = await workspace(t, [], exhaustedFixture);
  const { snapshot: snap2 } = await w2.run("index-github-rpgmaker-repos.mjs", { MAX_CANDIDATES_PER_RUN: "1", RETRY_LIMIT: "2" });
  assert.equal(snap2.requests.filter((item) => item.pathname.includes("/git/blobs/bob")).length, 3);
  const queue = await w2.read("candidate-queue.json");
  assert.deepEqual(queue.map((item) => item.owner), ["Carol", "Bob"]);
});

test("5xx and transport errors retry boundedly and recover or requeue", async (t) => {
  const html = gameFiles()["index.html"];
  const recoverFixture = {
    blobs: { bob: html, carol: html },
    searchResults: { "rpg_core.js extension:html": [searchItem("Bob", "game", "bob"), searchItem("Carol", "game", "carol")] },
    apiResponses: [
      { match: "/git/blobs/bob", responses: [{ status: 502, message: "Bad Gateway" }, { status: 503, message: "Service Unavailable" }] },
      { match: "/git/blobs/carol", responses: [{ networkError: true, message: "ECONNRESET" }, { networkError: true, message: "ETIMEDOUT" }] },
    ],
  };
  const w1 = await workspace(t, [], recoverFixture);
  const { snapshot: snap1 } = await w1.run("index-github-rpgmaker-repos.mjs", { RETRY_LIMIT: "2" });
  assert.equal(snap1.requests.filter((item) => item.pathname.includes("/git/blobs/bob")).length, 3);
  assert.equal(snap1.requests.filter((item) => item.pathname.includes("/git/blobs/carol")).length, 3);
  assert.equal((await w1.read("list.json")).length, 2);
  assert.deepEqual(await w1.read("candidate-queue.json"), []);

  const exhaustedTransportFixture = {
    blobs: { bob: html },
    searchResults: { "rpg_core.js extension:html": [searchItem("Bob", "game", "bob")] },
    apiResponses: [
      { match: "/git/blobs/bob", responses: [{ networkError: true, message: "socket hang up" }], sticky: true },
    ],
  };
  const w2 = await workspace(t, [], exhaustedTransportFixture);
  const { snapshot: snap2 } = await w2.run("index-github-rpgmaker-repos.mjs", { RETRY_LIMIT: "2" });
  assert.equal(snap2.requests.filter((item) => item.pathname.includes("/git/blobs/bob")).length, 3);
  assert.deepEqual((await w2.read("candidate-queue.json")).map((item) => item.owner), ["Bob"]);
});

test("search abort persists candidates discovered on earlier pages", async (t) => {
  const fixture = {
    apiResponses: [
      {
        match: "per_page=1&page=1",
        responses: [{ status: 200, body: { items: [searchItem("Bob", "game", "bob")] } }],
      },
      {
        match: "per_page=1&page=2",
        responses: [{ status: 500, message: "Internal Server Error" }],
        sticky: true,
      },
    ],
  };
  const w = await workspace(t, [], fixture);
  await assert.rejects(() => w.run("index-github-rpgmaker-repos.mjs", { SEARCH_PER_PAGE: "1", SEARCH_MAX_PAGES: "2", RETRY_LIMIT: "1" }));
  const queue = await w.read("candidate-queue.json");
  assert.equal(queue.length, 1);
  assert.equal(queue[0].owner, "Bob");
  assert.equal(queue[0].name, "game");
});

test("permanent non-404 candidate errors are evicted without retrying", async (t) => {
  for (const status of [409, 410, 422, 451]) {
    const fixture = {
      searchResults: { "rpg_core.js extension:html": [searchItem("Bob", `repo-${status}`, `sha-${status}`)] },
      apiResponses: [
        { match: `/git/blobs/sha-${status}`, responses: [{ status, message: `Permanent ${status}` }], sticky: true },
      ],
    };
    const w = await workspace(t, [], fixture);
    const { snapshot } = await w.run("index-github-rpgmaker-repos.mjs", { RETRY_LIMIT: "2" });
    assert.equal(snapshot.requests.filter((item) => item.pathname.includes(`/git/blobs/sha-${status}`)).length, 1, `status ${status} should not retry`);
    assert.deepEqual(await w.read("candidate-queue.json"), [], `status ${status} should evict candidate`);
    assert.deepEqual(await w.read("list.json"), []);
  }
});

test("multi-path candidates survive stale blob 404s and remove cleanly if all paths 404", async (t) => {
  const html = gameFiles()["index.html"];
  const partialFixture = {
    blobs: { valid: html },
    searchResults: {
      "rpg_core.js extension:html": [
        searchItem("Bob", "multi", "stale-sha", "old/index.html"),
        searchItem("Bob", "multi", "valid", "game/index.html"),
      ],
    },
  };
  const w1 = await workspace(t, [], partialFixture);
  await w1.run("index-github-rpgmaker-repos.mjs");
  const list1 = await w1.read("list.json");
  assert.equal(list1.length, 1);
  assert.equal(list1[0].owner, "Bob");
  assert.equal(list1[0].sourcePath, "game/index.html");
  assert.deepEqual(await w1.read("candidate-queue.json"), []);

  const allMissingFixture = {
    blobs: {},
    searchResults: {
      "rpg_core.js extension:html": [
        searchItem("Carol", "gone", "missing-1", "a/index.html"),
        searchItem("Carol", "gone", "missing-2", "b/index.html"),
      ],
    },
  };
  const w2 = await workspace(t, [], allMissingFixture);
  const res2 = await w2.run("index-github-rpgmaker-repos.mjs");
  assert.deepEqual(await w2.read("list.json"), []);
  assert.deepEqual(await w2.read("candidate-queue.json"), []);
  assert.match(res2.stdout, /\[candidate-error\] carol\/gone: GitHub API 404/);

  const stalePlusNonGameFixture = {
    blobs: { nongame: "<html><head><title>Docs</title></head><body>rpg_core.js docs</body></html>" },
    searchResults: {
      "rpg_core.js extension:html": [
        searchItem("Eve", "partial-404", "stale-sha", "old/index.html"),
        searchItem("Eve", "partial-404", "nongame", "docs/index.html"),
      ],
    },
  };
  const wPartial = await workspace(t, [], stalePlusNonGameFixture);
  const resPartial = await wPartial.run("index-github-rpgmaker-repos.mjs");
  assert.deepEqual(await wPartial.read("list.json"), []);
  assert.deepEqual(await wPartial.read("candidate-queue.json"), []);
  assert.match(resPartial.stdout, /\[candidate-error\] eve\/partial-404: GitHub API 404/);

  const confirmedNonGameFixture = {
    blobs: { nongame: "<html><head><title>Docs</title></head><body>rpg_core.js docs</body></html>" },
    searchResults: {
      "rpg_core.js extension:html": [
        searchItem("Frank", "confirmed-non-game", "nongame", "docs/index.html"),
      ],
    },
  };
  const wConfirmed = await workspace(t, [], confirmedNonGameFixture);
  const resConfirmed = await wConfirmed.run("index-github-rpgmaker-repos.mjs");
  assert.deepEqual(await wConfirmed.read("list.json"), []);
  assert.deepEqual(await wConfirmed.read("candidate-queue.json"), []);
  assert.doesNotMatch(resConfirmed.stdout, /\[candidate-error\]/);

  const mzFiles = gameFiles({ engine: "RPG Maker MZ" });
  const mzFallbackFixture = {
    files: mzFiles,
    blobs: { staleMain: mzFiles["js/main.js"], validHtml: html },
    searchResults: {
      "rmmz_core.js filename:main.js": [searchItem("Dave", "mz-multi", "staleMain", "removed/js/main.js")],
      "rpg_core.js extension:html": [searchItem("Dave", "mz-multi", "validHtml", "live/index.html")],
    },
    apiResponses: [
      { match: "/contents/removed", responses: [{ status: 404, message: "Not Found" }] },
    ],
  };
  const w3 = await workspace(t, [], mzFallbackFixture);
  await w3.run("index-github-rpgmaker-repos.mjs");
  const list3 = await w3.read("list.json");
  assert.equal(list3.length, 1);
  assert.equal(list3[0].owner, "Dave");
  assert.equal(list3[0].sourcePath, "live/index.html");
  assert.deepEqual(await w3.read("candidate-queue.json"), []);
});

test("workflow failure path persists valid partial queue with rebase and next ephemeral run recovers", async (t) => {
  const workflowText = await fs.readFile(path.join(root, ".github/workflows/index-github-rpgmaker-repos.yml"), "utf8");
  assert.match(workflowText, /group:\s*index-list-writer/);
  assert.match(workflowText, /cancel-in-progress:\s*false/);
  assert.match(workflowText, /- name:\s*Search GitHub code\n\s+id:\s*search\n/);
  assert.doesNotMatch(workflowText, /continue-on-error:\s*true/);
  assert.match(workflowText, /- name:\s*Commit index updates\n\s+if:\s*steps\.search\.outcome == 'success'/);
  const persistMatch = workflowText.match(
    /- name:\s*Persist partial candidate queue on failure\n\s+if:\s*failure\(\) && steps\.search\.outcome == 'failure'\n\s+run:\s*\|\n((?:[ \t]{10}.*\n?)+)/,
  );
  assert.ok(persistMatch, "workflow must define Persist partial candidate queue on failure step");
  const persistScript = persistMatch[1].replace(/^ {10}/gm, "");

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "webrpg-workflow-test-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const bareRepo = path.join(tmp, "origin.git");
  const seedDir = path.join(tmp, "seed");
  const concurrentDir = path.join(tmp, "concurrent");
  const runner1Dir = path.join(tmp, "runner1");
  const runner2Dir = path.join(tmp, "runner2");

  await exec("git", ["init", "--bare", "--initial-branch=main", bareRepo]);
  await exec("git", ["clone", bareRepo, seedDir]);
  await exec("git", ["config", "user.name", "test"], { cwd: seedDir });
  await exec("git", ["config", "user.email", "test@example.com"], { cwd: seedDir });
  await fs.writeFile(path.join(seedDir, "list.json"), "[]\n", "utf8");
  await fs.writeFile(path.join(seedDir, "candidate-queue.json"), "[]\n", "utf8");
  await exec("git", ["add", "list.json", "candidate-queue.json"], { cwd: seedDir });
  await exec("git", ["commit", "-m", "Initial state"], { cwd: seedDir });
  await exec("git", ["push", "-u", "origin", "main"], { cwd: seedDir });

  // Ephemeral runner 1: search discovers Bob/game on page 1, then aborts on page 2.
  await exec("git", ["clone", "--branch", "main", bareRepo, runner1Dir]);
  const abortFixturePath = path.join(tmp, "abort-fixture.json");
  const abortSnapshotPath = path.join(tmp, "abort-snapshot.json");
  await fs.writeFile(abortFixturePath, JSON.stringify({
    apiResponses: [
      { match: "per_page=1&page=1", responses: [{ status: 200, body: { items: [searchItem("Bob", "game", "bob")] } }] },
      { match: "per_page=1&page=2", responses: [{ status: 500, message: "Internal Server Error" }], sticky: true },
    ],
  }));
  await assert.rejects(() => exec(process.execPath, ["--import", preload, path.join(root, "scripts", "index-github-rpgmaker-repos.mjs")], {
    cwd: runner1Dir,
    env: {
      ...process.env,
      WEBRPG_SEARCH_TOKEN: "mock",
      TEST_FIXTURE: abortFixturePath,
      TEST_SNAPSHOT: abortSnapshotPath,
      SEARCH_DELAY_SECONDS: "0",
      SEARCH_PER_PAGE: "1",
      SEARCH_MAX_PAGES: "2",
      RETRY_LIMIT: "1",
      RETRY_BASE_DELAY_SECONDS: "0",
      RETRY_MAX_DELAY_SECONDS: "0",
    },
  }));
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(runner1Dir, "list.json"), "utf8")), []);

  // Advance origin/main with a concurrent list.json update to exercise the rebase path.
  await exec("git", ["clone", "--branch", "main", bareRepo, concurrentDir]);
  await exec("git", ["config", "user.name", "test"], { cwd: concurrentDir });
  await exec("git", ["config", "user.email", "test@example.com"], { cwd: concurrentDir });
  await fs.writeFile(path.join(concurrentDir, "list.json"), `${JSON.stringify([entry], null, 2)}\n`, "utf8");
  await exec("git", ["add", "list.json"], { cwd: concurrentDir });
  await exec("git", ["commit", "-m", "Concurrent list update"], { cwd: concurrentDir });
  await exec("git", ["push", "origin", "main"], { cwd: concurrentDir });

  // Execute the workflow's failure-path persistence step in runner 1.
  await exec("bash", ["-e", "-c", persistScript], { cwd: runner1Dir });

  // Ephemeral runner 2: fresh checkout from origin/main with empty search results recovers Bob/game from the persisted queue.
  await exec("git", ["clone", "--branch", "main", bareRepo, runner2Dir]);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(runner2Dir, "list.json"), "utf8")).map((item) => item.owner), ["Alice"]);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(runner2Dir, "candidate-queue.json"), "utf8")).map((item) => item.owner), ["Bob"]);

  const recoverFixturePath = path.join(tmp, "recover-fixture.json");
  const recoverSnapshotPath = path.join(tmp, "recover-snapshot.json");
  await fs.writeFile(recoverFixturePath, JSON.stringify({
    blobs: { bob: gameFiles()["index.html"] },
    searchResults: {},
  }));
  await exec(process.execPath, ["--import", preload, path.join(root, "scripts", "index-github-rpgmaker-repos.mjs")], {
    cwd: runner2Dir,
    env: {
      ...process.env,
      WEBRPG_SEARCH_TOKEN: "mock",
      TEST_FIXTURE: recoverFixturePath,
      TEST_SNAPSHOT: recoverSnapshotPath,
      SEARCH_DELAY_SECONDS: "0",
      RETRY_BASE_DELAY_SECONDS: "0",
      RETRY_MAX_DELAY_SECONDS: "0",
    },
  });

  const recoveredList = JSON.parse(await fs.readFile(path.join(runner2Dir, "list.json"), "utf8"));
  assert.deepEqual(recoveredList.map((item) => item.owner).sort(), ["Alice", "Bob"]);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(runner2Dir, "candidate-queue.json"), "utf8")), []);
});

test("protected org repository check is case-insensitive and trims whitespace", () => {
  assert.deepEqual([...PROTECTED_ORG_REPOS].sort(), [".github", "index", "toolkit", "webrpg-org.github.io"]);
  for (const name of ["WebRPG-org.github.io", " webrpg-org.github.io ", "INDEX", "Toolkit", ".GITHUB"]) {
    assert.equal(isProtectedOrgRepo(name), true, name);
  }
  for (const name of ["", null, undefined, "Alice-game", "WebRPG-org.github.io-12345678", "index-game"]) {
    assert.equal(isProtectedOrgRepo(name), false, String(name));
  }
});

test("getForkNames allocates a hash-suffixed name when a source collides with a protected org repo", () => {
  const computed = getForkNames([{ ...entry, id: "collider", owner: "WebRPG", name: "org.github.io", forkName: undefined }]);
  const allocated = computed.get("webrpg/org.github.io");
  assert.notEqual(allocated.toLowerCase(), "webrpg-org.github.io");
  assert.match(allocated, /^WebRPG-org\.github\.io-[0-9a-f]{8}$/);

  const unrecordedPlanned = getForkNames([{ ...entry, id: "planned-collider", owner: "WebRPG", name: "org.github.io", forkName: undefined, plannedForkName: "WebRPG-org.github.io" }]);
  assert.equal(unrecordedPlanned.get("webrpg/org.github.io"), allocated);
});

test("fork-listed-repos permanently rejects protected target names without forking or recording", async (t) => {
  const stale = { ...entry, id: "stale-protected", owner: "WebRPG", name: "org.github.io", forkName: "WebRPG-org.github.io" };
  const w = await workspace(t, [stale], { orgRepos: [{ name: "WebRPG-org.github.io", fork: false }] });
  const { snapshot } = await w.run("fork-listed-repos.mjs");
  const report = await w.read("fork-failures/fork-failures.json");
  assert.deepEqual(report.forks, []);
  assert.equal(report.failures.length, 1);
  assert.equal(report.failures[0].kind, "permanent");
  assert.equal(report.failures[0].status, 409);
  assert.match(report.failures[0].message, /protected organization repository/i);
  assert.equal(snapshot.requests.filter((req) => req.method === "POST").length, 0);
});

test("plan-fork-repos excludes protected org repositories even without fork-failures", async (t) => {
  const stale = { ...entry, id: "stale-protected", owner: "WebRPG", name: "org.github.io", forkName: "WebRPG-org.github.io" };
  const w = await workspace(t, [stale, entry], {
    orgRepos: [
      { name: "WebRPG-org.github.io", fork: false },
      { name: "INDEX", fork: false },
      { name: "Alice-game", fork: true },
    ],
  });
  await w.run("plan-fork-repos.mjs");
  const plan = await w.read("workflow-plan/plan.json");
  assert.deepEqual(plan.targets.map((target) => target.repo), ["Alice-game"]);
});

test("process-fork-repo fails closed at startup for protected org repos with zero API requests", async (t) => {
  const stale = { ...entry, id: "stale-protected", owner: "WebRPG", name: "org.github.io", forkName: "WebRPG-org.github.io" };
  const w = await workspace(t, [stale], { files: gameFiles() });
  await assert.rejects(
    () => w.run("process-fork-repo.mjs", { REPO_NAME: "WebRPG-org.github.io" }),
    /protected organization repository/i,
  );
  const snapshot = await w.read("snapshot.json");
  assert.deepEqual(snapshot.requests, []);
});

test("hidden entries keep hidden status across errors, missing artifacts, and stale fork failures", async (t) => {
  const hiddenEntry = { ...entry, status: "hidden", hiddenReason: "Author request" };
  const w = await workspace(t, [hiddenEntry]);

  // Transient check_error (even past retryLimit) must keep status hidden and advance checkedAt.
  await w.write("workflow-results/result.json", { entryId: entry.id, indexedSource: "alice/game", forkName: "Alice-game", status: "check_error", failureKind: "transient", checkedAt: "2026-09-16T01:00:00Z", error: "Rate limit" });
  await w.run("update-list-from-results.mjs", { RETRY_LIMIT: "1" });
  let updated = (await w.read("list.json"))[0];
  assert.equal(updated.status, "hidden");
  assert.equal(updated.hiddenReason, "Author request");
  assert.equal(updated.checkedAt, "2026-09-16T01:00:00Z");
  assert.equal(updated.consecutiveFailures, 1);
  assert.equal(updated.lastCheckError, "Rate limit");
  assert.equal(updated.deletedAt, undefined);

  // Permanent 404 failure must not overwrite hidden with unavailable.
  await w.write("workflow-results/result.json", { entryId: entry.id, indexedSource: "alice/game", forkName: "Alice-game", status: "check_error", failureKind: "permanent", checkedAt: "2026-09-16T02:00:00Z", error: "GitHub API 404: Not Found" });
  await w.run("update-list-from-results.mjs");
  updated = (await w.read("list.json"))[0];
  assert.equal(updated.status, "hidden");
  assert.equal(updated.hiddenReason, "Author request");
  assert.equal(updated.checkedAt, "2026-09-16T02:00:00Z");
  assert.equal(updated.consecutiveFailures, 2);

  // Missing-artifact planned job must not overwrite hidden with check_error.
  await fs.rm(path.join(w.dir, "workflow-results/result.json"));
  await w.write("workflow-plan/plan.json", { checkedAt: "2026-09-16T03:00:00Z", targets: [{ repo: "Alice-game", entryId: entry.id, indexedSource: "alice/game" }] });
  await w.run("update-list-from-results.mjs", { RETRY_LIMIT: "1" });
  updated = (await w.read("list.json"))[0];
  assert.equal(updated.status, "hidden");
  assert.equal(updated.hiddenReason, "Author request");
  assert.equal(updated.checkedAt, "2026-09-16T03:00:00Z");
  assert.equal(updated.consecutiveFailures, 3);
  assert.match(updated.lastCheckError, /produced no result/);

  // Stale permanent fork failure report must not overwrite hidden with unavailable.
  await w.write("workflow-plan/plan.json", { targets: [] });
  await w.write("workflow-failures/report.json", { checkedAt: "2026-09-16T04:00:00Z", failures: [{ source: "Alice/game", kind: "permanent", message: "Not Found" }] });
  await w.run("update-list-from-results.mjs");
  updated = (await w.read("list.json"))[0];
  assert.equal(updated.status, "hidden");
  assert.equal(updated.hiddenReason, "Author request");
});

test("hidden fork deletion persists deletedAt while detached hidden entries omit it", async (t) => {
  const hiddenEntry = { ...entry, status: "hidden", hiddenReason: "Author request", lastCheckError: "old error", consecutiveFailures: 2, lastFailedAt: "2026-09-16T01:00:00Z" };
  const w = await workspace(t, [hiddenEntry], { repo: { fork: true, parent: { full_name: "Alice/game" } } });
  const { snapshot } = await w.run("process-fork-repo.mjs");
  assert.equal(snapshot.requests.filter((item) => item.method === "DELETE").length, 1);
  const result = await w.read("workflow-results/Alice-game.json");
  assert.equal(result.status, "hidden");
  assert.ok(result.deletedAt);

  await w.run("update-list-from-results.mjs");
  const updated = (await w.read("list.json"))[0];
  assert.equal(updated.status, "hidden");
  assert.equal(updated.hiddenReason, "Author request");
  assert.equal(updated.deletedAt, result.deletedAt);
  assert.equal(updated.lastCheckError, undefined);
  assert.equal(updated.consecutiveFailures, undefined);
  assert.equal(updated.lastFailedAt, undefined);

  // Detached hidden repository (no upstream, not deleted) omits deletedAt.
  const detached = await workspace(t, [{ ...entry, status: "hidden" }], { files: gameFiles() });
  await detached.run("process-fork-repo.mjs");
  await detached.run("update-list-from-results.mjs");
  const detachedUpdated = (await detached.read("list.json"))[0];
  assert.equal(detachedUpdated.status, "hidden");
  assert.equal(detachedUpdated.deletedAt, undefined);
});

test("stale verified or non-hidden worker results cannot resurrect a currently hidden entry", async (t) => {
  const hiddenEntry = { ...entry, status: "hidden", hiddenReason: "Author request", checkedAt: "2026-09-16T00:00:00Z" };
  const w = await workspace(t, [hiddenEntry]);

  // Planned worker finished with a stale verified/available result after list.json was manually hidden.
  await w.write("workflow-plan/plan.json", { checkedAt: "2026-09-16T01:00:00Z", targets: [{ repo: "Alice-game", entryId: entry.id, indexedSource: "alice/game" }] });
  await w.write("workflow-results/result.json", {
    entryId: entry.id,
    indexedSource: "alice/game",
    forkName: "Alice-game",
    status: "verified",
    checkedAt: "2026-09-16T01:05:00Z",
    pagesUrl: "https://webrpg.org/Alice-game/",
    entryPath: "index.html",
    projectRoot: ".",
    cover: "https://webrpg.org/Alice-game/cover.png",
    coverPath: "cover.png",
    reachable: true,
    reachabilityDetail: "HTTP 200",
    validationScore: 100,
    totalSize: 1024,
    dataSize: 512,
  });
  await w.run("update-list-from-results.mjs");
  let updated = (await w.read("list.json"))[0];
  assert.equal(updated.status, "hidden");
  assert.equal(updated.hiddenReason, "Author request");
  assert.equal(updated.checkedAt, "2026-09-16T00:00:00Z");
  assert.equal(updated.deletedAt, undefined);
  for (const field of ["pagesUrl", "entryPath", "projectRoot", "cover", "coverPath", "reachable", "reachabilityDetail", "validationScore", "totalSize", "dataSize"]) {
    assert.equal(updated[field], undefined, field);
  }

  // Existing deletedAt is preserved when a stale verified result arrives.
  const deletedHidden = { ...hiddenEntry, deletedAt: "2026-09-15T12:00:00Z" };
  await w.write("list.json", [deletedHidden]);
  await w.run("update-list-from-results.mjs");
  updated = (await w.read("list.json"))[0];
  assert.equal(updated.status, "hidden");
  assert.equal(updated.deletedAt, "2026-09-15T12:00:00Z");
  assert.equal(updated.pagesUrl, undefined);

  // Stale invalid_structure with deletedAt keeps status hidden and records deletedAt.
  await w.write("list.json", [hiddenEntry]);
  await w.write("workflow-results/result.json", {
    entryId: entry.id,
    indexedSource: "alice/game",
    forkName: "Alice-game",
    status: "invalid_structure",
    checkedAt: "2026-09-16T02:00:00Z",
    invalidReason: "Missing files",
    deletedAt: "2026-09-16T02:00:01Z",
  });
  await w.run("update-list-from-results.mjs");
  updated = (await w.read("list.json"))[0];
  assert.equal(updated.status, "hidden");
  assert.equal(updated.deletedAt, "2026-09-16T02:00:01Z");
  assert.equal(updated.checkedAt, "2026-09-16T02:00:00Z");
});

test("explicit unhide to indexed resists stale hidden results and allows re-verification", async (t) => {
  const unhiddenEntry = { ...entry, status: "indexed", hiddenReason: "Author request", deletedAt: "2026-09-15T12:00:00Z" };
  const w = await workspace(t, [unhiddenEntry]);

  // A stale hidden worker result must not re-hide an explicitly unhidden entry.
  await w.write("workflow-plan/plan.json", { checkedAt: "2026-09-16T01:00:00Z", targets: [{ repo: "Alice-game", entryId: entry.id, indexedSource: "alice/game" }] });
  await w.write("workflow-results/result.json", {
    entryId: entry.id,
    indexedSource: "alice/game",
    forkName: "Alice-game",
    status: "hidden",
    checkedAt: "2026-09-16T01:05:00Z",
    deletedAt: "2026-09-16T01:05:01Z",
  });
  await w.run("update-list-from-results.mjs");
  let updated = (await w.read("list.json"))[0];
  assert.equal(updated.status, "indexed");

  // Once re-verified, the entry transitions to verified and clears hiddenReason and deletedAt.
  await w.write("workflow-results/result.json", {
    entryId: entry.id,
    indexedSource: "alice/game",
    forkName: "Alice-game",
    status: "verified",
    checkedAt: "2026-09-16T02:00:00Z",
    pagesUrl: "https://webrpg.org/Alice-game/",
    entryPath: "index.html",
    reachable: true,
  });
  await w.run("update-list-from-results.mjs");
  updated = (await w.read("list.json"))[0];
  assert.equal(updated.status, "verified");
  assert.equal(updated.pagesUrl, "https://webrpg.org/Alice-game/");
  assert.equal(updated.hiddenReason, undefined);
  assert.equal(updated.deletedAt, undefined);
});
