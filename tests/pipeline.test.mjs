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
    const output = await exec(process.execPath, ["--import", preload, path.join(root, "scripts", script)], { cwd: dir, env: { ...process.env, WEBRPG_APP_TOKEN: "mock", WEBRPG_SEARCH_TOKEN: "mock", WEBRPG_FORK_TOKEN: "mock", DRY_RUN: "false", REPO_NAME: "Alice-game", TEST_FIXTURE: path.join(dir, "fixture.json"), TEST_SNAPSHOT: path.join(dir, "snapshot.json"), SEARCH_DELAY_SECONDS: "0", CREATE_DELAY_SECONDS: "0", RETRY_BASE_DELAY_SECONDS: "0", RETRY_MAX_DELAY_SECONDS: "0", ...env } });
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
  for (const [status,message,kind] of [[403,"Resource not accessible by integration","transient"],[422,"Tree SHA does not exist","transient"],[429,"Too Many Requests","transient"],[404,"Not Found","permanent"],[422,"Invalid payload","permanent"]]) {
    await w.run("process-fork-repo.mjs", {}, {failRequest:"/repos/WebRPG-org/Alice-game",failRequestStatus:status,failRequestMessage:message});
    const result=(await fs.readdir(path.join(w.dir,"workflow-results"))).find(name=>name.endsWith(".json"));
    const data=await w.read("workflow-results/"+result);
    assert.equal(data.failureKind,kind,message);
  }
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

test("rejected non-game candidates are cached and skipped with zero blob requests on repeat runs", async (t) => {
  const nonGameHtml = "<html><head><title>Tool Docs</title></head><body>rpg_core.js docs</body></html>";
  const fixture = {
    blobs: { bob1: nonGameHtml, carol1: nonGameHtml },
    searchResults: {
      "rpg_core.js extension:html": [
        searchItem("Carol", "tool", "carol1", "docs/index.html"),
        searchItem("Bob", "tool", "bob1", "index.html"),
      ],
    },
  };
  const w = await workspace(t, [], fixture);
  const first = await w.run("index-github-rpgmaker-repos.mjs", { INDEX_NOW: "2026-01-01T00:00:00.000Z" });
  assert.equal(first.snapshot.requests.filter((item) => item.pathname.includes("/git/blobs/")).length, 2);
  assert.deepEqual(await w.read("list.json"), []);
  assert.deepEqual(await w.read("candidate-queue.json"), []);
  const cacheAfterFirst = await w.read("rejected-candidates.json");
  const rawAfterFirst = await fs.readFile(path.join(w.dir, "rejected-candidates.json"), "utf8");
  assert.deepEqual(Object.keys(cacheAfterFirst), ["bob/tool", "carol/tool"]);
  assert.deepEqual(cacheAfterFirst["bob/tool"].pathShas, [{ path: "index.html", sha: "bob1", engine: "RPG Maker MV", kind: "html" }]);
  assert.deepEqual(cacheAfterFirst["carol/tool"].pathShas, [{ path: "docs/index.html", sha: "carol1", engine: "RPG Maker MV", kind: "html" }]);
  assert.equal(cacheAfterFirst["bob/tool"].rejectedAt, "2026-01-01T00:00:00.000Z");
  assert.equal(cacheAfterFirst["bob/tool"].expiresAt, "2026-01-31T00:00:00.000Z");

  const second = await w.run("index-github-rpgmaker-repos.mjs", { INDEX_NOW: "2026-01-02T00:00:00.000Z" });
  assert.equal(second.snapshot.requests.filter((item) => item.pathname.includes("/git/blobs/")).length, 0);
  assert.deepEqual(await w.read("candidate-queue.json"), []);
  const rawAfterSecond = await fs.readFile(path.join(w.dir, "rejected-candidates.json"), "utf8");
  assert.equal(rawAfterSecond, rawAfterFirst);
});

test("changing a cached blob SHA re-enqueues the repo and clears cache once indexed", async (t) => {
  const nonGameHtml = "<html><head><title>WIP</title></head><body>rpg_core.js</body></html>";
  const validHtml = gameFiles()["index.html"];
  const w = await workspace(t, []);
  await w.run("index-github-rpgmaker-repos.mjs", { INDEX_NOW: "2026-01-01T00:00:00.000Z" }, {
    blobs: { wip1: nonGameHtml },
    searchResults: { "rpg_core.js extension:html": [searchItem("Bob", "wip", "wip1")] },
  });
  assert.ok((await w.read("rejected-candidates.json"))["bob/wip"]);

  const second = await w.run("index-github-rpgmaker-repos.mjs", { INDEX_NOW: "2026-01-02T00:00:00.000Z" }, {
    blobs: { wip2: validHtml },
    searchResults: { "rpg_core.js extension:html": [searchItem("Bob", "wip", "wip2")] },
  });
  assert.equal(second.snapshot.requests.filter((item) => item.pathname.includes("/git/blobs/")).length, 1);
  assert.equal((await w.read("list.json")).length, 1);
  assert.equal((await w.read("list.json"))[0].owner, "Bob");
  assert.deepEqual(await w.read("rejected-candidates.json"), {});
});

test("adding a new matched path across queries invalidates the negative cache", async (t) => {
  const nonGameHtml = "<html><head><title>Tool</title></head><body>docs</body></html>";
  const w = await workspace(t, []);
  await w.run("index-github-rpgmaker-repos.mjs", { INDEX_NOW: "2026-01-01T00:00:00.000Z" }, {
    blobs: { p1: nonGameHtml },
    searchResults: { "rpg_core.js extension:html": [searchItem("Bob", "tool", "p1", "z-old.html")] },
  });

  const second = await w.run("index-github-rpgmaker-repos.mjs", { INDEX_NOW: "2026-01-02T00:00:00.000Z" }, {
    blobs: { p1: nonGameHtml, p2: nonGameHtml },
    searchResults: {
      "rpg_core.js extension:html": [searchItem("Bob", "tool", "p1", "z-old.html")],
      "rmmz_core.js extension:html": [searchItem("Bob", "tool", "p2", "a-new.html")],
    },
  });
  assert.equal(second.snapshot.requests.filter((item) => item.pathname.includes("/git/blobs/")).length, 2);
  const cache = await w.read("rejected-candidates.json");
  assert.deepEqual(cache["bob/tool"].pathShas, [
    { path: "a-new.html", sha: "p2", engine: "RPG Maker MZ", kind: "html" },
    { path: "z-old.html", sha: "p1", engine: "RPG Maker MV", kind: "html" },
  ]);
  assert.equal(cache["bob/tool"].rejectedAt, "2026-01-02T00:00:00.000Z");
});

test("expired negative-cache entries are re-inspected or evicted past TTL", async (t) => {
  const nonGameHtml = "<html><head><title>Tool</title></head><body>docs</body></html>";
  const w = await workspace(t, []);
  await w.run("index-github-rpgmaker-repos.mjs", { INDEX_NOW: "2026-01-01T00:00:00.000Z", REJECTED_CACHE_TTL_DAYS: "7" }, {
    blobs: { bob1: nonGameHtml, gone1: nonGameHtml },
    searchResults: {
      "rpg_core.js extension:html": [
        searchItem("Bob", "tool", "bob1"),
        searchItem("Gone", "tool", "gone1"),
      ],
    },
  });
  const initialCache = await w.read("rejected-candidates.json");
  assert.equal(initialCache["bob/tool"].expiresAt, "2026-01-08T00:00:00.000Z");
  assert.ok(initialCache["gone/tool"]);

  const afterExpiry = await w.run("index-github-rpgmaker-repos.mjs", { INDEX_NOW: "2026-01-09T00:00:00.000Z", REJECTED_CACHE_TTL_DAYS: "7" }, {
    blobs: { bob1: nonGameHtml },
    searchResults: { "rpg_core.js extension:html": [searchItem("Bob", "tool", "bob1")] },
  });
  assert.equal(afterExpiry.snapshot.requests.filter((item) => item.pathname.includes("/git/blobs/")).length, 1);
  const refreshedCache = await w.read("rejected-candidates.json");
  assert.deepEqual(Object.keys(refreshedCache), ["bob/tool"]);
  assert.equal(refreshedCache["bob/tool"].rejectedAt, "2026-01-09T00:00:00.000Z");
  assert.equal(refreshedCache["bob/tool"].expiresAt, "2026-01-16T00:00:00.000Z");
});

test("transient API errors and 404 responses are not cached in rejected-candidates.json", async (t) => {
  const fixture = {
    blobs: {},
    searchResults: { "rpg_core.js extension:html": [searchItem("Bob", "flaky", "flaky1")] },
    failRequest: "/git/blobs/flaky1",
    failRequestStatus: 500,
  };
  const w = await workspace(t, []);
  await w.run("index-github-rpgmaker-repos.mjs", { INDEX_NOW: "2026-01-01T00:00:00.000Z" }, fixture);
  assert.equal((await w.read("candidate-queue.json"))[0].owner, "Bob");
  assert.deepEqual(await w.read("rejected-candidates.json"), {});

  await w.run("index-github-rpgmaker-repos.mjs", { INDEX_NOW: "2026-01-01T01:00:00.000Z" }, {
    blobs: {},
    searchResults: { "rpg_core.js extension:html": [searchItem("Bob", "flaky", "flaky1")] },
  });
  assert.deepEqual(await w.read("candidate-queue.json"), []);
  assert.deepEqual(await w.read("rejected-candidates.json"), {});
});

test("exceeding REJECTED_CACHE_MAX_ENTRIES evicts the oldest rejectedAt entries deterministically", async (t) => {
  const nonGameHtml = "<html><head><title>Tool</title></head><body>docs</body></html>";
  const w = await workspace(t, []);
  await w.write("rejected-candidates.json", {
    "zeta/old": { pathShas: [{ path: "index.html", sha: "z1", engine: "RPG Maker MV", kind: "html" }], rejectedAt: "2026-01-01T00:00:00.000Z", expiresAt: "2026-02-01T00:00:00.000Z" },
    "alpha/mid": { pathShas: [{ path: "index.html", sha: "a1", engine: "RPG Maker MV", kind: "html" }], rejectedAt: "2026-01-02T00:00:00.000Z", expiresAt: "2026-02-02T00:00:00.000Z" },
  });
  await w.run("index-github-rpgmaker-repos.mjs", { INDEX_NOW: "2026-01-03T00:00:00.000Z", REJECTED_CACHE_MAX_ENTRIES: "2" }, {
    blobs: { n1: nonGameHtml },
    searchResults: { "rpg_core.js extension:html": [searchItem("Middle", "new", "n1")] },
  });
  const cache = await w.read("rejected-candidates.json");
  assert.deepEqual(Object.keys(cache), ["alpha/mid", "middle/new"]);
  assert.equal(cache["zeta/old"], undefined);
});

test("MZ main.js secondary directory probe rejection is not cached when sibling HTML is added later", async (t) => {
  const mzFiles = gameFiles({ engine: "RPG Maker MZ" });
  const mainJs = mzFiles["js/main.js"];
  const w = await workspace(t, []);

  // Run 1: valid MZ js/main.js exists, but no sibling index.html yet.
  await w.run("index-github-rpgmaker-repos.mjs", { INDEX_NOW: "2026-01-01T00:00:00.000Z" }, {
    files: { "js/main.js": mainJs },
    blobs: { mz1: mainJs },
    searchResults: { "rmmz_core.js filename:main.js": [searchItem("Bob", "mz-wip", "mz1", "js/main.js")] },
  });
  assert.deepEqual(await w.read("list.json"), []);
  assert.deepEqual(await w.read("candidate-queue.json"), []);
  assert.deepEqual(await w.read("rejected-candidates.json"), {});

  // Run 2 (within TTL): unchanged js/main.js (same path and SHA) plus newly added index.html.
  await w.run("index-github-rpgmaker-repos.mjs", { INDEX_NOW: "2026-01-02T00:00:00.000Z" }, {
    files: mzFiles,
    blobs: { mz1: mainJs },
    searchResults: { "rmmz_core.js filename:main.js": [searchItem("Bob", "mz-wip", "mz1", "js/main.js")] },
  });
  const list = await w.read("list.json");
  assert.equal(list.length, 1);
  assert.equal(list[0].owner, "Bob");
  assert.equal(list[0].name, "mz-wip");
  assert.equal(list[0].engine, "RPG Maker MZ");
  assert.equal(list[0].sourcePath, "index.html");
  assert.deepEqual(await w.read("rejected-candidates.json"), {});
});

test("stale 404 observations alongside a non-game path are not cached as confirmed negatives", async (t) => {
  const nonGameHtml = "<html><head><title>Docs</title></head><body>rpg_core.js</body></html>";
  const nonMzMain = "// mentions rmmz_core.js in comments only\nconsole.log('not a loader');";
  const w = await workspace(t, []);

  await w.run("index-github-rpgmaker-repos.mjs", { INDEX_NOW: "2026-01-01T00:00:00.000Z" }, {
    blobs: { docs1: nonGameHtml, notmz1: nonMzMain },
    searchResults: {
      "rpg_core.js extension:html": [
        searchItem("Bob", "mixed", "missing1", "stale.html"),
        searchItem("Bob", "mixed", "docs1", "docs.html"),
      ],
      "rmmz_core.js filename:main.js": [
        searchItem("Carol", "not-mz", "notmz1", "js/main.js"),
      ],
    },
  });

  assert.deepEqual(await w.read("list.json"), []);
  assert.deepEqual(await w.read("candidate-queue.json"), []);
  const cache = await w.read("rejected-candidates.json");
  assert.equal(cache["bob/mixed"], undefined);
  assert.deepEqual(cache["carol/not-mz"].pathShas, [{ path: "js/main.js", sha: "notmz1", engine: "RPG Maker MZ", kind: "main" }]);
});

test("MV-only negative cache record does not suppress MZ discovery for the same path and blob SHA", async (t) => {
  // Identical HTML loads js/main.js (valid for MZ) without js/rpg_core.js (false for MV).
  const mzOnlyHtml = "<!doctype html><html><head><title>MZ Entry</title></head><body><!-- rpg_core.js rmmz_core.js --><script src=\"js/main.js\"></script></body></html>";
  const w = await workspace(t, []);

  // Run 1: MV-only crawl rejects and caches (index.html, same1, RPG Maker MV, html).
  const first = await w.run("index-github-rpgmaker-repos.mjs", { INDEX_NOW: "2026-01-01T00:00:00.000Z" }, {
    blobs: { same1: mzOnlyHtml },
    searchResults: {
      "rpg_core.js extension:html": [searchItem("Bob", "mz-entry", "same1", "index.html")],
    },
  });
  assert.equal(first.snapshot.requests.filter((item) => item.pathname.includes("/git/blobs/")).length, 1);
  assert.deepEqual(await w.read("list.json"), []);
  const cacheAfterMv = await w.read("rejected-candidates.json");
  assert.deepEqual(cacheAfterMv["bob/mz-entry"].pathShas, [
    { path: "index.html", sha: "same1", engine: "RPG Maker MV", kind: "html" },
  ]);

  // Run 2 (within TTL): MZ crawl with the identical path/HTML/SHA must miss the MV-only cache and index the game.
  const second = await w.run("index-github-rpgmaker-repos.mjs", { INDEX_NOW: "2026-01-02T00:00:00.000Z" }, {
    blobs: { same1: mzOnlyHtml },
    searchResults: {
      "rmmz_core.js extension:html": [searchItem("Bob", "mz-entry", "same1", "index.html")],
    },
  });
  assert.equal(second.snapshot.requests.filter((item) => item.pathname.includes("/git/blobs/")).length, 1);
  const list = await w.read("list.json");
  assert.equal(list.length, 1);
  assert.equal(list[0].owner, "Bob");
  assert.equal(list[0].name, "mz-entry");
  assert.equal(list[0].engine, "RPG Maker MZ");
  assert.equal(list[0].sourcePath, "index.html");
  assert.deepEqual(await w.read("rejected-candidates.json"), {});
});

test("same path matched by both MV and MZ queries in one crawl preserves both engines without conflating cache evidence", async (t) => {
  const mzOnlyHtml = "<!doctype html><html><head><title>Dual Match MZ</title></head><body><!-- rpg_core.js rmmz_core.js --><script src=\"js/main.js\"></script></body></html>";
  const nonGameHtml = "<!doctype html><html><head><title>Docs</title></head><body>rpg_core.js rmmz_core.js</body></html>";
  const w = await workspace(t, []);

  // Run 1: Both MV and MZ search queries match the exact same path/SHA in a single crawl.
  const first = await w.run("index-github-rpgmaker-repos.mjs", { INDEX_NOW: "2026-01-01T00:00:00.000Z" }, {
    blobs: { mz1: mzOnlyHtml, docs1: nonGameHtml },
    searchResults: {
      "rpg_core.js extension:html": [
        searchItem("Bob", "mz-both", "mz1", "index.html"),
        searchItem("Carol", "docs-both", "docs1", "index.html"),
      ],
      "rmmz_core.js extension:html": [
        searchItem("Bob", "mz-both", "mz1", "index.html"),
        searchItem("Carol", "docs-both", "docs1", "index.html"),
      ],
    },
  });
  // Per-candidate blob memoization avoids fetching the identical SHA twice in the same inspection.
  assert.equal(first.snapshot.requests.filter((item) => item.pathname.includes("/git/blobs/")).length, 2);
  const list = await w.read("list.json");
  assert.equal(list.length, 1);
  assert.equal(list[0].owner, "Bob");
  assert.equal(list[0].engine, "RPG Maker MZ");
  assert.equal(list[0].sourcePath, "index.html");

  const cache = await w.read("rejected-candidates.json");
  assert.equal(cache["bob/mz-both"], undefined);
  assert.deepEqual(cache["carol/docs-both"].pathShas, [
    { path: "index.html", sha: "docs1", engine: "RPG Maker MV", kind: "html" },
    { path: "index.html", sha: "docs1", engine: "RPG Maker MZ", kind: "html" },
  ]);

  // Run 2 (within TTL): Repeat crawl with both queries skips Carol/docs-both with zero blob requests.
  const second = await w.run("index-github-rpgmaker-repos.mjs", { INDEX_NOW: "2026-01-02T00:00:00.000Z" }, {
    blobs: { docs1: nonGameHtml },
    searchResults: {
      "rpg_core.js extension:html": [searchItem("Carol", "docs-both", "docs1", "index.html")],
      "rmmz_core.js extension:html": [searchItem("Carol", "docs-both", "docs1", "index.html")],
    },
  });
  assert.equal(second.snapshot.requests.filter((item) => item.pathname.includes("/git/blobs/")).length, 0);
});

test("legacy path-only negative-cache entries without engine or kind are treated as cache misses", async (t) => {
  const mzOnlyHtml = "<!doctype html><html><head><title>Legacy MZ</title></head><body><script src=\"js/main.js\"></script></body></html>";
  const nonGameHtml = "<!doctype html><html><head><title>Legacy Docs</title></head><body>rpg_core.js</body></html>";
  const w = await workspace(t, []);

  // Pre-seed unexpired legacy path-only entries (no engine or kind).
  await w.write("rejected-candidates.json", {
    "bob/legacy-mz": {
      pathShas: [{ path: "index.html", sha: "mz1" }],
      rejectedAt: "2026-01-01T00:00:00.000Z",
      expiresAt: "2026-01-31T00:00:00.000Z",
    },
    "carol/legacy-docs": {
      pathShas: [{ path: "index.html", sha: "docs1" }],
      rejectedAt: "2026-01-01T00:00:00.000Z",
      expiresAt: "2026-01-31T00:00:00.000Z",
    },
    "dave/unseen-legacy": {
      pathShas: [{ path: "index.html", sha: "old1" }],
      rejectedAt: "2026-01-01T00:00:00.000Z",
      expiresAt: "2026-01-31T00:00:00.000Z",
    },
  });

  const first = await w.run("index-github-rpgmaker-repos.mjs", { INDEX_NOW: "2026-01-02T00:00:00.000Z" }, {
    blobs: { mz1: mzOnlyHtml, docs1: nonGameHtml },
    searchResults: {
      "rmmz_core.js extension:html": [searchItem("Bob", "legacy-mz", "mz1", "index.html")],
      "rpg_core.js extension:html": [searchItem("Carol", "legacy-docs", "docs1", "index.html")],
    },
  });
  assert.equal(first.snapshot.requests.filter((item) => item.pathname.includes("/git/blobs/")).length, 2);
  const list = await w.read("list.json");
  assert.equal(list.length, 1);
  assert.equal(list[0].owner, "Bob");
  assert.equal(list[0].engine, "RPG Maker MZ");

  const upgradedCache = await w.read("rejected-candidates.json");
  assert.deepEqual(Object.keys(upgradedCache), ["carol/legacy-docs"]);
  assert.deepEqual(upgradedCache["carol/legacy-docs"].pathShas, [
    { path: "index.html", sha: "docs1", engine: "RPG Maker MV", kind: "html" },
  ]);

  // Repeat run skips upgraded Carol/legacy-docs with zero blob requests.
  const second = await w.run("index-github-rpgmaker-repos.mjs", { INDEX_NOW: "2026-01-03T00:00:00.000Z" }, {
    blobs: { docs1: nonGameHtml },
    searchResults: {
      "rpg_core.js extension:html": [searchItem("Carol", "legacy-docs", "docs1", "index.html")],
    },
  });
  assert.equal(second.snapshot.requests.filter((item) => item.pathname.includes("/git/blobs/")).length, 0);
});

test("19/20 physical-path boundary admits MZ interpretation for an already-admitted path without dropping or negative-caching", async (t) => {
  const mzOnlyHtml = "<!doctype html><html><head><title>MZ Boundary Game</title></head><body><!-- rpg_core.js rmmz_core.js --><script src=\"js/main.js\"></script></body></html>";
  const nonGameHtml = "<!doctype html><html><head><title>Docs</title></head><body>rpg_core.js</body></html>";

  for (const distinctCount of [19, 20]) {
    const w = await workspace(t, []);
    const blobs = { mz1: mzOnlyHtml };
    const mvItems = [searchItem("Bob", `mz-${distinctCount}`, "mz1", "index.html")];
    for (let i = 1; i < distinctCount; i += 1) {
      const sha = `doc${i}`;
      blobs[sha] = nonGameHtml;
      mvItems.push(searchItem("Bob", `mz-${distinctCount}`, sha, `docs/p${String(i).padStart(2, "0")}.html`));
    }

    const first = await w.run("index-github-rpgmaker-repos.mjs", { INDEX_NOW: "2026-01-01T00:00:00.000Z" }, {
      blobs,
      searchResults: {
        "rpg_core.js extension:html": mvItems,
        "rmmz_core.js extension:html": [searchItem("Bob", `mz-${distinctCount}`, "mz1", "index.html")],
      },
    });

    const blobRequests = first.snapshot.requests.filter((item) => item.pathname.includes("/git/blobs/"));
    assert.equal(blobRequests.length, distinctCount, `distinctCount=${distinctCount} should fetch each distinct SHA once`);
    assert.equal(blobRequests.filter((item) => item.pathname.endsWith("/mz1")).length, 1);

    const list = await w.read("list.json");
    assert.equal(list.length, 1, `distinctCount=${distinctCount} should index the MZ game`);
    assert.equal(list[0].owner, "Bob");
    assert.equal(list[0].name, `mz-${distinctCount}`);
    assert.equal(list[0].engine, "RPG Maker MZ");
    assert.equal(list[0].sourcePath, "index.html");
    assert.deepEqual(await w.read("rejected-candidates.json"), {});
  }
});

test("20-path non-game caches all interpretations for repeat runs while >20 physical paths never persist confirmed negative", async (t) => {
  const nonGameHtml = "<!doctype html><html><head><title>Docs</title></head><body>rpg_core.js rmmz_core.js</body></html>";
  const w = await workspace(t, []);

  const blobs = {};
  const exact20Mv = [];
  const over20Mv = [];
  for (let i = 0; i < 20; i += 1) {
    const filePath = i === 0 ? "index.html" : `docs/p${String(i).padStart(2, "0")}.html`;
    const exactSha = `e${i}`;
    const overSha = `o${i}`;
    blobs[exactSha] = nonGameHtml;
    blobs[overSha] = nonGameHtml;
    exact20Mv.push(searchItem("Alice", "exact-20", exactSha, filePath));
    over20Mv.push(searchItem("Carol", "over-20", overSha, filePath));
  }
  blobs.extra21 = nonGameHtml;
  blobs.exactExtra21 = nonGameHtml;

  // Run 1: Alice/exact-20 has 20 distinct physical paths (21 interpretations with MZ on index.html);
  // Carol/over-20 has 21 distinct physical paths (20 MV + 21st distinct MZ path).
  const first = await w.run("index-github-rpgmaker-repos.mjs", { INDEX_NOW: "2026-01-01T00:00:00.000Z" }, {
    blobs,
    searchResults: {
      "rpg_core.js extension:html": [...exact20Mv, ...over20Mv],
      "rmmz_core.js extension:html": [
        searchItem("Alice", "exact-20", "e0", "index.html"),
        searchItem("Carol", "over-20", "extra21", "extra/page21.html"),
      ],
    },
  });
  // 20 blobs for Alice/exact-20 (e0 memoized across MV+MZ) + 20 blobs for Carol/over-20 (21st path discarded).
  assert.equal(first.snapshot.requests.filter((item) => item.pathname.includes("/git/blobs/")).length, 40);
  assert.deepEqual(await w.read("list.json"), []);

  const cacheAfterRun1 = await w.read("rejected-candidates.json");
  assert.deepEqual(Object.keys(cacheAfterRun1), ["alice/exact-20"]);
  assert.equal(cacheAfterRun1["alice/exact-20"].pathShas.length, 21);
  assert.equal(cacheAfterRun1["carol/over-20"], undefined);

  // Run 2 (repeat within TTL): Alice/exact-20 is skipped with 0 blob fetches; Carol/over-20 is still re-inspected.
  const second = await w.run("index-github-rpgmaker-repos.mjs", { INDEX_NOW: "2026-01-02T00:00:00.000Z" }, {
    blobs,
    searchResults: {
      "rpg_core.js extension:html": [...exact20Mv, ...over20Mv],
      "rmmz_core.js extension:html": [
        searchItem("Alice", "exact-20", "e0", "index.html"),
        searchItem("Carol", "over-20", "extra21", "extra/page21.html"),
      ],
    },
  });
  const run2Blobs = second.snapshot.requests.filter((item) => item.pathname.includes("/git/blobs/"));
  assert.equal(run2Blobs.filter((item) => item.pathname.includes("/Alice/exact-20/")).length, 0);
  assert.equal(run2Blobs.filter((item) => item.pathname.includes("/Carol/over-20/")).length, 20);
  assert.deepEqual(Object.keys(await w.read("rejected-candidates.json")), ["alice/exact-20"]);

  // Run 3 (within TTL): Alice/exact-20 gains a 21st distinct physical path -> cache miss, re-inspected, stale cache cleared.
  const third = await w.run("index-github-rpgmaker-repos.mjs", { INDEX_NOW: "2026-01-03T00:00:00.000Z" }, {
    blobs,
    searchResults: {
      "rpg_core.js extension:html": [...exact20Mv, searchItem("Alice", "exact-20", "exactExtra21", "extra/new21.html")],
      "rmmz_core.js extension:html": [searchItem("Alice", "exact-20", "e0", "index.html")],
    },
  });
  assert.equal(third.snapshot.requests.filter((item) => item.pathname.includes("/Alice/exact-20/git/blobs/")).length, 20);
  assert.deepEqual(await w.read("rejected-candidates.json"), {});
});

test("pending-queue merging enforces 20 physical paths while admitting extra interpretations and preserving truncation", async (t) => {
  const mzOnlyHtml = "<!doctype html><html><head><title>Queued MZ</title></head><body><!-- rpg_core.js rmmz_core.js --><script src=\"js/main.js\"></script></body></html>";
  const mvGameHtml = gameFiles()["index.html"];
  const nonGameHtml = "<!doctype html><html><head><title>Docs</title></head><body>rpg_core.js</body></html>";
  const w = await workspace(t, []);

  const blobs = { qmz0: mzOnlyHtml, qmv20: mvGameHtml };
  const queuedBobPaths = [{ path: "index.html", sha: "qmz0", engine: "RPG Maker MV", kind: "html" }];
  for (let i = 1; i < 20; i += 1) {
    const sha = `bob${i}`;
    blobs[sha] = nonGameHtml;
    queuedBobPaths.push({ path: `docs/p${String(i).padStart(2, "0")}.html`, sha, engine: "RPG Maker MV", kind: "html" });
  }

  // Carol has 19 distinct physical paths but 20 interpretations (p01.html has both MV and MZ).
  const queuedCarolPaths = [];
  for (let i = 1; i <= 19; i += 1) {
    const sha = `carol${i}`;
    blobs[sha] = nonGameHtml;
    queuedCarolPaths.push({ path: `docs/p${String(i).padStart(2, "0")}.html`, sha, engine: "RPG Maker MV", kind: "html" });
  }
  queuedCarolPaths.push({ path: "docs/p01.html", sha: "carol1", engine: "RPG Maker MZ", kind: "html" });

  // Dave has 20 distinct non-game MV paths; discovering a 21st distinct path must mark pathsTruncated in the queue.
  const queuedDavePaths = [];
  for (let i = 0; i < 20; i += 1) {
    const sha = `dave${i}`;
    blobs[sha] = nonGameHtml;
    queuedDavePaths.push({ path: `docs/p${String(i).padStart(2, "0")}.html`, sha, engine: "RPG Maker MV", kind: "html" });
  }
  blobs.daveExtra = nonGameHtml;

  await w.write("candidate-queue.json", [
    { owner: "Bob", name: "queued-20-mz", repo: "https://github.com/Bob/queued-20-mz", discoveredAt: "2026-01-01T00:00:00.000Z", paths: queuedBobPaths },
    { owner: "Carol", name: "queued-19-plus-mz", repo: "https://github.com/Carol/queued-19-plus-mz", discoveredAt: "2026-01-01T00:00:00.000Z", paths: queuedCarolPaths },
    { owner: "Dave", name: "queued-20-truncated", repo: "https://github.com/Dave/queued-20-truncated", discoveredAt: "2026-01-01T00:00:00.000Z", paths: queuedDavePaths },
  ]);

  // Run 1 (MAX_CANDIDATES_PER_RUN=2): inspects Bob and Carol, defers Dave in candidate-queue.json with pathsTruncated=true.
  await w.run("index-github-rpgmaker-repos.mjs", {
    INDEX_NOW: "2026-01-02T00:00:00.000Z",
    MAX_CANDIDATES_PER_RUN: "2",
  }, {
    blobs,
    searchResults: {
      "rpg_core.js extension:html": [
        searchItem("Carol", "queued-19-plus-mz", "qmv20", "game/index.html"),
        searchItem("Dave", "queued-20-truncated", "daveExtra", "extra/page21.html"),
      ],
      "rmmz_core.js extension:html": [
        searchItem("Bob", "queued-20-mz", "qmz0", "index.html"),
      ],
    },
  });

  const listAfterRun1 = await w.read("list.json");
  assert.deepEqual(
    listAfterRun1.map((item) => ({ owner: item.owner, engine: item.engine, sourcePath: item.sourcePath })).sort((a, b) => a.owner.localeCompare(b.owner)),
    [
      { owner: "Bob", engine: "RPG Maker MZ", sourcePath: "index.html" },
      { owner: "Carol", engine: "RPG Maker MV", sourcePath: "game/index.html" },
    ],
  );
  const remainingQueue = await w.read("candidate-queue.json");
  assert.equal(remainingQueue.length, 1);
  assert.equal(remainingQueue[0].owner, "Dave");
  assert.equal(remainingQueue[0].paths.length, 20);
  assert.equal(remainingQueue[0].pathsTruncated, true);
  assert.deepEqual(await w.read("rejected-candidates.json"), {});

  // Run 2: drains Dave from candidate-queue.json with no new search matches; truncated candidate must NOT persist confirmed negative.
  await w.run("index-github-rpgmaker-repos.mjs", { INDEX_NOW: "2026-01-03T00:00:00.000Z" }, {
    blobs,
    searchResults: {},
  });
  assert.deepEqual(await w.read("candidate-queue.json"), []);
  assert.deepEqual(await w.read("rejected-candidates.json"), {});
});

test("incomplete search discovery persists page-1 candidates across bare-remote runners without writing negative cache", async (t) => {
  const workflowText = await fs.readFile(path.join(root, ".github/workflows/index-github-rpgmaker-repos.yml"), "utf8");
  const persistMatch = workflowText.match(
    /- name:\s*Persist partial candidate queue on failure\n\s+if:\s*failure\(\) && steps\.search\.outcome == 'failure'\n\s+run:\s*\|\n((?:[ \t]{10}.*\n?)+)/,
  );
  assert.ok(persistMatch, "workflow must define Persist partial candidate queue on failure step");
  const persistScript = persistMatch[1].replace(/^ {10}/gm, "");

  const nonGameHtml = "<html><head><title>Docs</title></head><body>rpg_core.js docs</body></html>";
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "webrpg-negative-cache-abort-test-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const bareRepo = path.join(tmp, "origin.git");
  const seedDir = path.join(tmp, "seed");
  const concurrentDir = path.join(tmp, "concurrent");
  const runner1Dir = path.join(tmp, "runner1");
  const runner2Dir = path.join(tmp, "runner2");
  const runner3Dir = path.join(tmp, "runner3");
  const runner4Dir = path.join(tmp, "runner4");

  await exec("git", ["init", "--bare", "--initial-branch=main", bareRepo]);
  await exec("git", ["clone", bareRepo, seedDir]);
  await exec("git", ["config", "user.name", "test"], { cwd: seedDir });
  await exec("git", ["config", "user.email", "test@example.com"], { cwd: seedDir });
  await fs.writeFile(path.join(seedDir, "list.json"), "[]\n", "utf8");
  await fs.writeFile(path.join(seedDir, "candidate-queue.json"), "[]\n", "utf8");
  await exec("git", ["add", "list.json", "candidate-queue.json"], { cwd: seedDir });
  await exec("git", ["commit", "-m", "Initial state"], { cwd: seedDir });
  await exec("git", ["push", "-u", "origin", "main"], { cwd: seedDir });

  // Runner 1 (no rejected-candidates.json yet): page 1 discovers Bob/game + Carol/docs, page 2 fails with 500.
  await exec("git", ["clone", "--branch", "main", bareRepo, runner1Dir]);
  const abortFixturePath = path.join(tmp, "abort-fixture.json");
  const abortSnapshotPath = path.join(tmp, "abort-snapshot.json");
  await fs.writeFile(abortFixturePath, JSON.stringify({
    apiResponses: [
      {
        match: "per_page=2&page=1",
        responses: [{
          status: 200,
          body: {
            items: [
              searchItem("Bob", "game", "bob1"),
              searchItem("Carol", "docs", "carol1", "docs/index.html"),
            ],
          },
        }],
      },
      {
        match: "per_page=2&page=2",
        responses: [{ status: 500, message: "Internal Server Error" }],
        sticky: true,
      },
    ],
  }));
  await assert.rejects(() => exec(process.execPath, ["--import", preload, path.join(root, "scripts", "index-github-rpgmaker-repos.mjs")], {
    cwd: runner1Dir,
    env: {
      ...process.env,
      WEBRPG_SEARCH_TOKEN: "mock",
      TEST_FIXTURE: abortFixturePath,
      TEST_SNAPSHOT: abortSnapshotPath,
      INDEX_NOW: "2026-01-01T00:00:00.000Z",
      SEARCH_DELAY_SECONDS: "0",
      SEARCH_PER_PAGE: "2",
      SEARCH_MAX_PAGES: "2",
      RETRY_LIMIT: "1",
      RETRY_BASE_DELAY_SECONDS: "0",
      RETRY_MAX_DELAY_SECONDS: "0",
    },
  }));
  assert.deepEqual(
    JSON.parse(await fs.readFile(path.join(runner1Dir, "candidate-queue.json"), "utf8")).map((item) => item.owner),
    ["Bob", "Carol"],
  );
  await assert.rejects(() => fs.access(path.join(runner1Dir, "rejected-candidates.json")), { code: "ENOENT" });

  // Advance origin/main concurrently to exercise failure-path rebase.
  await exec("git", ["clone", "--branch", "main", bareRepo, concurrentDir]);
  await exec("git", ["config", "user.name", "test"], { cwd: concurrentDir });
  await exec("git", ["config", "user.email", "test@example.com"], { cwd: concurrentDir });
  await fs.writeFile(path.join(concurrentDir, "list.json"), `${JSON.stringify([entry], null, 2)}\n`, "utf8");
  await exec("git", ["add", "list.json"], { cwd: concurrentDir });
  await exec("git", ["commit", "-m", "Concurrent list update"], { cwd: concurrentDir });
  await exec("git", ["push", "origin", "main"], { cwd: concurrentDir });

  // Run workflow failure-path persistence step and verify only candidate-queue.json is committed.
  await exec("bash", ["-e", "-c", persistScript], { cwd: runner1Dir });
  const { stdout: committedFiles1 } = await exec("git", ["show", "--name-only", "--pretty=format:", "HEAD"], { cwd: runner1Dir });
  assert.deepEqual(committedFiles1.trim().split("\n").filter(Boolean), ["candidate-queue.json"]);

  // Runner 2 (fresh checkout): sees queued candidates, no negative cache yet, then completes inspection.
  await exec("git", ["clone", "--branch", "main", bareRepo, runner2Dir]);
  assert.deepEqual(
    JSON.parse(await fs.readFile(path.join(runner2Dir, "candidate-queue.json"), "utf8")).map((item) => item.owner),
    ["Bob", "Carol"],
  );
  await assert.rejects(() => fs.access(path.join(runner2Dir, "rejected-candidates.json")), { code: "ENOENT" });

  const recoverFixturePath = path.join(tmp, "recover-fixture.json");
  const recoverSnapshotPath = path.join(tmp, "recover-snapshot.json");
  await fs.writeFile(recoverFixturePath, JSON.stringify({
    blobs: { bob1: gameFiles()["index.html"], carol1: nonGameHtml },
    searchResults: {},
  }));
  await exec(process.execPath, ["--import", preload, path.join(root, "scripts", "index-github-rpgmaker-repos.mjs")], {
    cwd: runner2Dir,
    env: {
      ...process.env,
      WEBRPG_SEARCH_TOKEN: "mock",
      TEST_FIXTURE: recoverFixturePath,
      TEST_SNAPSHOT: recoverSnapshotPath,
      INDEX_NOW: "2026-01-01T01:00:00.000Z",
      SEARCH_DELAY_SECONDS: "0",
      RETRY_BASE_DELAY_SECONDS: "0",
      RETRY_MAX_DELAY_SECONDS: "0",
    },
  });
  assert.deepEqual(
    JSON.parse(await fs.readFile(path.join(runner2Dir, "list.json"), "utf8")).map((item) => item.owner).sort(),
    ["Alice", "Bob"],
  );
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(runner2Dir, "candidate-queue.json"), "utf8")), []);
  const cacheAfterRecover = JSON.parse(await fs.readFile(path.join(runner2Dir, "rejected-candidates.json"), "utf8"));
  assert.deepEqual(Object.keys(cacheAfterRecover), ["carol/docs"]);

  // Commit tracked rejected-candidates.json (including an expired entry) to verify incomplete discovery does not rewrite it.
  const trackedCache = {
    ...cacheAfterRecover,
    "old/expired": {
      pathShas: [{ path: "index.html", sha: "old1", engine: "RPG Maker MV", kind: "html" }],
      rejectedAt: "2025-11-01T00:00:00.000Z",
      expiresAt: "2025-12-01T00:00:00.000Z",
    },
  };
  const trackedCacheRaw = `${JSON.stringify(trackedCache, null, 2)}\n`;
  await fs.writeFile(path.join(runner2Dir, "rejected-candidates.json"), trackedCacheRaw, "utf8");
  await exec("git", ["config", "user.name", "test"], { cwd: runner2Dir });
  await exec("git", ["config", "user.email", "test@example.com"], { cwd: runner2Dir });
  await exec("git", ["add", "list.json", "candidate-queue.json", "rejected-candidates.json"], { cwd: runner2Dir });
  await exec("git", ["commit", "-m", "Persist recovered index and rejected cache"], { cwd: runner2Dir });
  await exec("git", ["push", "origin", "main"], { cwd: runner2Dir });

  // Runner 3: page 1 discovers new Dave/new-game + cached Carol/docs, page 2 fails; cache file remains untouched.
  await exec("git", ["clone", "--branch", "main", bareRepo, runner3Dir]);
  const abort2FixturePath = path.join(tmp, "abort2-fixture.json");
  const abort2SnapshotPath = path.join(tmp, "abort2-snapshot.json");
  await fs.writeFile(abort2FixturePath, JSON.stringify({
    apiResponses: [
      {
        match: "per_page=2&page=1",
        responses: [{
          status: 200,
          body: {
            items: [
              searchItem("Dave", "new-game", "dave1"),
              searchItem("Carol", "docs", "carol1", "docs/index.html"),
            ],
          },
        }],
      },
      {
        match: "per_page=2&page=2",
        responses: [{ status: 500, message: "Internal Server Error" }],
        sticky: true,
      },
    ],
  }));
  await assert.rejects(() => exec(process.execPath, ["--import", preload, path.join(root, "scripts", "index-github-rpgmaker-repos.mjs")], {
    cwd: runner3Dir,
    env: {
      ...process.env,
      WEBRPG_SEARCH_TOKEN: "mock",
      TEST_FIXTURE: abort2FixturePath,
      TEST_SNAPSHOT: abort2SnapshotPath,
      INDEX_NOW: "2026-01-02T00:00:00.000Z",
      SEARCH_DELAY_SECONDS: "0",
      SEARCH_PER_PAGE: "2",
      SEARCH_MAX_PAGES: "2",
      RETRY_LIMIT: "1",
      RETRY_BASE_DELAY_SECONDS: "0",
      RETRY_MAX_DELAY_SECONDS: "0",
    },
  }));
  assert.deepEqual(
    JSON.parse(await fs.readFile(path.join(runner3Dir, "candidate-queue.json"), "utf8")).map((item) => item.owner),
    ["Dave"],
  );
  assert.equal(await fs.readFile(path.join(runner3Dir, "rejected-candidates.json"), "utf8"), trackedCacheRaw);

  await exec("bash", ["-e", "-c", persistScript], { cwd: runner3Dir });
  const { stdout: committedFiles3 } = await exec("git", ["show", "--name-only", "--pretty=format:", "HEAD"], { cwd: runner3Dir });
  assert.deepEqual(committedFiles3.trim().split("\n").filter(Boolean), ["candidate-queue.json"]);

  // Runner 4 (fresh checkout): sees Dave/new-game queued and rejected-candidates.json untouched.
  await exec("git", ["clone", "--branch", "main", bareRepo, runner4Dir]);
  assert.deepEqual(
    JSON.parse(await fs.readFile(path.join(runner4Dir, "candidate-queue.json"), "utf8")).map((item) => item.owner),
    ["Dave"],
  );
  assert.equal(await fs.readFile(path.join(runner4Dir, "rejected-candidates.json"), "utf8"), trackedCacheRaw);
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
