import fs from "node:fs";
import crypto from "node:crypto";

const fixture = JSON.parse(fs.readFileSync(process.env.TEST_FIXTURE, "utf8"));
const requests = [];
const blobs = new Map(Object.entries(fixture.blobs || {}));
const trees = new Map();
const commits = new Map();
let sequence = 0;
let failRequestHits = 0;
let head = "head";
let pages = fixture.pages === false
  ? null
  : (fixture.pages && typeof fixture.pages === "object"
    ? structuredClone(fixture.pages)
    : { source: { branch: "main", path: "/" } });
let currentRepo = {
  id: 1001,
  name: "Alice-game",
  html_url: "https://github.com/WebRPG-org/Alice-game",
  default_branch: "main",
  fork: false,
  size: 10,
  ...fixture.repo,
};
const orgRepos = fixture.orgRepos || [];
const deletedRepos = new Set();
const apiResponses = (fixture.apiResponses || []).map((rule) => ({ ...rule, responses: [...(rule.responses || [])] }));
const concurrentMutations = (fixture.concurrentMutations || (fixture.concurrentMutation ? [fixture.concurrentMutation] : [])).map((m) => ({
  ...m,
  hits: 0,
  applied: false,
}));

function maybeApplyConcurrentMutations(url, method, pathname) {
  for (const mutation of concurrentMutations) {
    if (mutation.applied) continue;
    const pathMatches = mutation.exactPath
      ? pathname === mutation.exactPath
      : (url.includes(mutation.match) || pathname.includes(mutation.match));
    const methodMatches = !mutation.method || mutation.method.toUpperCase() === method.toUpperCase();
    if (!pathMatches || !methodMatches) continue;
    mutation.hits += 1;
    if (mutation.hits < (mutation.onHit ?? 1)) continue;
    mutation.applied = true;
    const apply = () => {
      if (mutation.setHead !== undefined) head = mutation.setHead;
      if (mutation.setPages !== undefined) pages = structuredClone(mutation.setPages);
      if (mutation.setRepo !== undefined) currentRepo = { ...currentRepo, ...mutation.setRepo };
      if (mutation.clearDeletedRepo) deletedRepos.delete(mutation.clearDeletedRepo);
    };
    if (mutation.delayMs > 0) {
      const timer = setTimeout(apply, mutation.delayMs);
      timer.unref?.();
    } else {
      apply();
    }
  }
}

function blobSha(content) {
  return crypto.createHash("sha1").update(`blob ${Buffer.byteLength(content)}\0`).update(content).digest("hex");
}
function makeFiles(contents) {
  return Object.entries(contents || {}).map(([name, content]) => {
    const sha = blobSha(content);
    blobs.set(sha, content);
    return { path: name, mode: "100644", type: "blob", sha, size: Buffer.byteLength(content) };
  });
}
const initialFiles = makeFiles(fixture.files);
trees.set("tree", initialFiles);
commits.set(head, "tree");

function response(data, status = 200, headers = {}) {
  return new Response([204, 304].includes(status) ? null : JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } });
}

async function executeRequest(url, parsed, method, pathname, body) {
  if (parsed.hostname === "webrpg.org") {
    const override = fixture.siteResponses?.[pathname] || fixture.siteResponse;
    if (override?.networkError) throw new Error("simulated network error");
    const relative = pathname.replace(/^\/[^/]+\//, "") || "index.html";
    const deployed = fixture.deployedFiles || fixture.files;
    const content = override?.body ?? deployed?.[relative];
    const status = override?.status || (content === undefined ? 404 : 200);
    const type = relative.endsWith(".html") ? "text/html" : relative.endsWith(".json") ? "application/json" : "application/javascript";
    return new Response(method === "HEAD" ? null : (content ?? "Not found"), { status, headers: { "content-type": type, ...override?.headers } });
  }
  if (parsed.hostname !== "api.github.com") throw new Error(`Unexpected host: ${parsed.hostname}`);
  if (pathname === "/search/code") {
    const query = parsed.searchParams.get("q");
    const items = fixture.searchResults?.[query] || [];
    return response({ items });
  }
  if (pathname.startsWith("/orgs/") && pathname.endsWith("/repos")) {
    const start = (Number(parsed.searchParams.get("page")) - 1) * 100;
    return response(orgRepos.slice(start, start + 100));
  }
  if (pathname.endsWith("/forks") && method === "POST") {
    const fork = { name: body.name, fork: true, parent: { full_name: pathname.split("/").slice(2, 4).join("/") } };
    orgRepos.push(fork);
    return response(fork, 202);
  }
  if (pathname.includes("/git/blobs/") && method === "GET") {
    const content = blobs.get(pathname.split("/").at(-1));
    return content === undefined ? response({ message: "Not Found" }, 404) : response({ content: Buffer.from(content).toString("base64"), encoding: "base64" });
  }
  if (pathname.endsWith("/git/blobs") && method === "POST") {
    const content = Buffer.from(body.content, "base64").toString();
    const sha = blobSha(content);
    blobs.set(sha, content);
    return response({ sha }, 201);
  }
  if (pathname.includes("/git/trees/") && method === "GET") {
    const sha = pathname.split("/").at(-1);
    return response({ sha, tree: trees.get(sha), truncated: false });
  }
  if (pathname.endsWith("/git/trees") && method === "POST") {
    const files = new Map((trees.get(body.base_tree) || []).map((item) => [item.path, item]));
    for (const item of body.tree) {
      if (item.type === "tree") {
        for (const nested of trees.get(item.sha) || []) files.set(`${item.path}/${nested.path}`, { ...nested, path: `${item.path}/${nested.path}` });
      } else files.set(item.path, { ...item, size: Buffer.byteLength(blobs.get(item.sha) || "") });
    }
    const sha = `tree-${++sequence}`;
    trees.set(sha, [...files.values()]);
    return response({ sha }, 201);
  }
  if (pathname.includes("/git/commits/") && method === "GET") return response({ tree: { sha: commits.get(pathname.split("/").at(-1)) } });
  if (pathname.endsWith("/git/commits") && method === "POST") {
    const sha = `commit-${++sequence}`;
    commits.set(sha, body.tree);
    return response({ sha }, 201);
  }
  if (pathname.includes("/git/ref/heads/") && method === "GET") return response({ object: { sha: head } });
  if (pathname.includes("/git/refs/heads/") && method === "PATCH") {
    head = body.sha;
    return response({ object: { sha: head } });
  }
  if (pathname.endsWith("/pages")) {
    if (method === "GET") return pages ? response(pages) : response({ message: "Not Found" }, 404);
    if (method === "POST" && pages) return response({ message: "Conflict" }, 409);
    pages = { source: body.source };
    return response(pages, method === "POST" ? 201 : 204);
  }
  if (pathname.includes("/contents/")) {
    const prefix = pathname.split("/contents/")[1];
    const directory = prefix ? `${prefix}/` : "";
    return response(initialFiles.filter((file) => file.path.startsWith(directory) && !file.path.slice(directory.length).includes("/")).map((file) => ({ ...file, type: "file" })));
  }
  if (method === "DELETE") {
    if (deletedRepos.has(pathname)) return response({ message: "Not Found" }, 404);
    deletedRepos.add(pathname);
    return response(null, 204);
  }
  if (/^\/repos\/[^/]+\/[^/]+$/.test(pathname)) {
    if (deletedRepos.has(pathname)) return response({ message: "Not Found" }, 404);
    const repo = orgRepos.find((item) => item.name === pathname.split("/").at(-1));
    return response(repo || currentRepo);
  }
  throw new Error(`Unexpected request: ${method} ${url}`);
}

globalThis.fetch = async (url, options = {}) => {
  const parsed = new URL(url);
  const method = options.method || "GET";
  const pathname = decodeURIComponent(parsed.pathname);
  const body = options.body ? JSON.parse(options.body) : undefined;
  requests.push({ url, pathname, method, body });
  const matchedRule = apiResponses.find((rule) => (
    (rule.exactPath ? pathname === rule.exactPath : (url.includes(rule.match) || pathname.includes(rule.match)))
    && (!rule.method || rule.method.toUpperCase() === method.toUpperCase())
    && rule.responses.length > 0
  ));
  if (matchedRule) {
    const next = matchedRule.responses.length > 1 || !matchedRule.sticky ? matchedRule.responses.shift() : matchedRule.responses[0];
    maybeApplyConcurrentMutations(url, method, pathname);
    if (next.networkError) throw new Error(next.message || "simulated network error");
    if (next.bodyError) {
      return {
        status: next.status ?? 200,
        statusText: "OK",
        headers: new Headers(next.headers || {}),
        text: async () => { throw new Error(next.message || "simulated response body read error"); },
      };
    }
    return response(next.body ?? { message: next.message || "Simulated API response" }, next.status ?? 200, next.headers || {});
  }
  const matchesFailure = Boolean(
    fixture.failRequest
    && pathname.includes(fixture.failRequest)
    && (!fixture.failRequestMethod || fixture.failRequestMethod.toUpperCase() === method.toUpperCase())
    && (fixture.failRequestTimes === undefined || failRequestHits < fixture.failRequestTimes),
  );
  if (matchesFailure && !fixture.failRequestAfterExecute) {
    failRequestHits += 1;
    maybeApplyConcurrentMutations(url, method, pathname);
    if (fixture.failRequestNetworkError) {
      throw new Error(fixture.failRequestMessage || "simulated network error");
    }
    if (fixture.failRequestBodyError) {
      return {
        status: fixture.failRequestStatus || 200,
        statusText: "OK",
        headers: new Headers(fixture.failRequestHeaders || {}),
        text: async () => { throw new Error(fixture.failRequestMessage || "simulated response body read error"); },
      };
    }
    return response({ message: fixture.failRequestMessage || "Simulated API failure" }, fixture.failRequestStatus || 404, fixture.failRequestHeaders || {});
  }
  const res = await executeRequest(url, parsed, method, pathname, body);
  maybeApplyConcurrentMutations(url, method, pathname);
  if (matchesFailure && fixture.failRequestAfterExecute) {
    failRequestHits += 1;
    if (fixture.failRequestNetworkError) {
      throw new Error(fixture.failRequestMessage || "simulated network error");
    }
    if (fixture.failRequestBodyError) {
      return {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
        text: async () => { throw new Error(fixture.failRequestMessage || "simulated response body read error"); },
      };
    }
    return response({ message: fixture.failRequestMessage || "Simulated API failure" }, fixture.failRequestStatus || 504, fixture.failRequestHeaders || {});
  }
  return res;
};

process.on("exit", () => {
  const files = Object.fromEntries((trees.get(commits.get(head)) || initialFiles).map((item) => [item.path, blobs.get(item.sha)]));
  fs.writeFileSync(process.env.TEST_SNAPSHOT, JSON.stringify({
    files,
    requests,
    orgRepos,
    head,
    pages,
    deletedRepos: [...deletedRepos],
    repo: currentRepo,
  }));
});
