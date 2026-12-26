import fs from "node:fs/promises";
import path from "node:path";

import { shortHash, sourceKey } from "./repo-identity.mjs";
import { normalizeList } from "./normalize-list.mjs";
import { getScriptSources, getStartupScripts, looksLikeRpgMakerEntry, resolveRepoReference } from "./rpgmaker-project.mjs";

const apiBase = "https://api.github.com";
const token = process.env.WEBRPG_SEARCH_TOKEN || process.env.GH_TOKEN || process.env.GITHUB_TOKEN || "";
const listPath = process.env.LIST_PATH || "list.json";
const searchMaxPages = parsePositiveInt(process.env.SEARCH_MAX_PAGES || "10");
const searchPerPage = parsePositiveInt(process.env.SEARCH_PER_PAGE || "100");
const searchDelayMs = parseNonNegativeInt(process.env.SEARCH_DELAY_SECONDS || "8") * 1000;
const retryLimit = parseNonNegativeInt(process.env.RETRY_LIMIT || "4");
const retryBaseDelayMs = parseNonNegativeInt(process.env.RETRY_BASE_DELAY_SECONDS || "5") * 1000;
const retryMaxDelayMs = parseNonNegativeInt(process.env.RETRY_MAX_DELAY_SECONDS || "300") * 1000;
const permanentCandidateStatuses = new Set([403, 404, 409, 410, 422, 451]);
const queuePath = process.env.CANDIDATE_QUEUE_PATH || "candidate-queue.json";
const candidateLimit = parsePositiveInt(process.env.MAX_CANDIDATES_PER_RUN || "32");
const skipOrg = process.env.SKIP_ORG || "WebRPG-org";
const now = new Date().toISOString();
const queries = [
  { query: "rpg_core.js extension:html", engine: "RPG Maker MV" },
  { query: "rmmz_core.js extension:html", engine: "RPG Maker MZ" },
  { query: "rmmz_core.js filename:main.js", engine: "RPG Maker MZ", kind: "main" },
];

if (!token) {
  throw new Error("WEBRPG_SEARCH_TOKEN, GH_TOKEN, or GITHUB_TOKEN is required.");
}

const list = JSON.parse(await fs.readFile(listPath, "utf8"));
const existingRepoKeys = new Set(list.map((entry) => `${entry.owner}/${entry.name}`.toLowerCase()));
const pending = JSON.parse(await fs.readFile(queuePath, "utf8").catch((error) => {
  if (error.code === "ENOENT") return "[]";
  throw error;
}));
const candidates = new Map(pending.filter((item) => !existingRepoKeys.has(sourceKey(item))).map((item) => [sourceKey(item), item]));

try {
  for (const { query, engine, kind = "html" } of queries) {
    for (let page = 1; page <= searchMaxPages; page += 1) {
      const search = await githubRequest(`/search/code?q=${encodeURIComponent(query)}&per_page=${searchPerPage}&page=${page}`);
      const items = search.items || [];
      console.log(`[search] ${query} page ${page}: ${items.length}`);

      for (const item of items) {
        const repo = item.repository;
        const fullName = repo.full_name;
        const repoKey = fullName.toLowerCase();

        if (existingRepoKeys.has(repoKey)) {
          continue;
        }

        // Skip repositories that belong to our own organization to avoid
        // indexing and re-forking repos that we already host.
        if (repo.owner.login.toLowerCase() === skipOrg.toLowerCase()) {
          continue;
        }

        if (!candidates.has(repoKey)) {
          candidates.set(repoKey, { owner: repo.owner.login, name: repo.name, repo: repo.html_url, discoveredAt: now, paths: [] });
        }
        const candidate = candidates.get(repoKey);
        candidate.paths ||= [{ path: candidate.path, sha: candidate.sha, engine: candidate.engine, kind: "html" }];
        const previous = candidate.paths.find((entry) => entry.path === item.path);
        if (previous) Object.assign(previous, { sha: item.sha, engine, kind });
        if (candidate.paths.length < 20 && !previous) {
          candidate.paths.push({ path: item.path, sha: item.sha, engine, kind });
        }
      }

      if (items.length < searchPerPage) {
        break;
      }

      await sleep(searchDelayMs);
    }
  }
} finally {
  // Queue candidates before fetching blobs. A finite request budget must defer
  // work to a later run, rather than permanently excluding same-name games.
  await saveQueue();
}
const additions = [];
const usedIds = new Set(list.map((entry) => entry.id));
for (const [key, candidate] of [...candidates].slice(0, candidateLimit)) {
  try {
    const entry = await inspectCandidate(candidate);
    if (entry) {
      let id = makeEntryId(candidate.owner, candidate.name);
      if (usedIds.has(id)) id = `${id}-${shortHash(key)}`;
      usedIds.add(id);
      additions.push({ id, title: extractTitle(entry.html) || candidate.name, repo: candidate.repo, owner: candidate.owner, name: candidate.name, engine: entry.engine, status: "indexed", discoveredAt: candidate.discoveredAt || now, source: "github-code-search", sourcePath: entry.path });
    }
    candidates.delete(key);
  } catch (error) {
    candidates.delete(key);
    if (!isPermanentCandidateError(error)) candidates.set(key, candidate);
    console.log(`[candidate-error] ${key}: ${error.message}`);
  }
}
await saveQueue();

const merged = normalizeList([...list, ...additions]);
merged.sort((left, right) => left.title.localeCompare(right.title, "zh-Hans") || left.repo.localeCompare(right.repo, "en"));
await fs.writeFile(listPath, `${JSON.stringify(merged, null, 2)}\n`, "utf8");

const duplicateCount = merged.filter((entry) => entry.status === "duplicate_name").length;
console.log(`New entries added: ${additions.length}`);
console.log(`Entries marked duplicate_name: ${duplicateCount}`);

await writeStepSummary([
  "# GitHub RPG Maker index",
  "",
  `New entries added: \`${additions.length}\``,
  `Entries marked duplicate_name: \`${duplicateCount}\``,
  `Search queries: \`${queries.map((item) => item.query).join("`, `")}\``,
]);

async function saveQueue() {
  const payload = `${JSON.stringify([...candidates.values()], null, 2)}\n`;
  const tempPath = `${queuePath}.tmp-${process.pid}`;
  await fs.writeFile(tempPath, payload, "utf8");
  await fs.rename(tempPath, queuePath);
}

async function inspectCandidate(candidate) {
  let notFoundError = null;
  for (const location of candidate.paths || []) {
    const repoPath = `/repos/${encodeURIComponent(candidate.owner)}/${encodeURIComponent(candidate.name)}`;
    let blob;
    try {
      blob = await githubRequest(`${repoPath}/git/blobs/${location.sha}`);
    } catch (error) {
      if (error?.status === 404) {
        notFoundError = error;
        continue;
      }
      throw error;
    }
    const content = Buffer.from(blob.content, blob.encoding).toString("utf8");
    if (location.kind !== "main") {
      if (looksLikeRpgMakerEntry(content, location.engine)) return { html: content, path: location.path, engine: location.engine };
      continue;
    }
    if (!getStartupScripts("", content).dynamic.some((src) => /(?:^|\/)rmmz_core\.js(?:[?#]|$)/i.test(src))) continue;
    const projectRoot = path.posix.dirname(path.posix.dirname(location.path));
    const directory = projectRoot === "." ? "" : projectRoot.split("/").map(encodeURIComponent).join("/");
    let files;
    try {
      files = await githubRequest(`${repoPath}/contents/${directory}`);
    } catch (error) {
      if (error?.status === 404) {
        notFoundError = error;
        continue;
      }
      throw error;
    }
    for (const file of Array.isArray(files) ? files : []) {
      if (file.type !== "file" || !file.path.toLowerCase().endsWith(".html")) continue;
      let htmlBlob;
      try {
        htmlBlob = await githubRequest(`${repoPath}/git/blobs/${file.sha}`);
      } catch (error) {
        if (error?.status === 404) {
          notFoundError = error;
          continue;
        }
        throw error;
      }
      const html = Buffer.from(htmlBlob.content, htmlBlob.encoding).toString("utf8");
      if (getScriptSources(html).some((src) => resolveRepoReference(file.path, src) === location.path)) {
        return { html, path: file.path, engine: "RPG Maker MZ" };
      }
    }
  }
  if (notFoundError) {
    throw notFoundError;
  }
  return null;
}

function extractTitle(html) {
  const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]
    .replace(/\s+/g, " ")
    .trim();

  return decodeHtmlEntities(title || "");
}

function decodeHtmlEntities(value) {
  return value
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'");
}

function isPermanentCandidateError(error) {
  return !error?.rateLimited && permanentCandidateStatuses.has(error?.status);
}

function isRateLimitResponse(response, message) {
  if (response.status === 429) {
    return true;
  }

  if (response.status !== 403) {
    return false;
  }

  if (response.headers.get("x-ratelimit-remaining")?.trim() === "0") {
    return true;
  }

  if (response.headers.get("retry-after")?.trim()) {
    return true;
  }

  return /abuse|rate limit|secondary|submitted too quickly|try again later/i.test(message || "");
}

function getRetryDelayMs(response, attempt) {
  const retryAfter = Number.parseInt(response?.headers?.get("retry-after") || "", 10);
  if (Number.isFinite(retryAfter) && retryAfter > 0) {
    return Math.min(retryAfter * 1000, retryMaxDelayMs);
  }

  const reset = Number.parseInt(response?.headers?.get("x-ratelimit-reset") || "", 10);
  if (Number.isFinite(reset) && reset > 0) {
    const resetDelayMs = reset * 1000 - Date.now() + 5000;
    if (resetDelayMs > 0) {
      return Math.min(Math.max(resetDelayMs, retryBaseDelayMs), retryMaxDelayMs);
    }
  }

  return Math.min(retryBaseDelayMs * (2 ** attempt), retryMaxDelayMs);
}

async function githubRequest(path, options = {}) {
  for (let attempt = 0; attempt <= retryLimit; attempt += 1) {
    let response;
    let text;
    try {
      response = await fetch(`${apiBase}${path}`, {
        method: options.method || "GET",
        headers: {
          Accept: "application/vnd.github+json",
          // GitHub rejects requests without a User-Agent. Node 22 does not send one.
          "User-Agent": "WebRPG-index/1.0",
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        body: options.body ? JSON.stringify(options.body) : undefined,
      });
      text = await response.text();
    } catch (error) {
      if (attempt >= retryLimit) {
        throw error;
      }

      const waitMs = getRetryDelayMs(null, attempt);
      console.log(`[retry] GitHub API transport error (${error.message}); waiting ${Math.ceil(waitMs / 1000)}s`);
      await sleep(waitMs);
      continue;
    }

    const data = parseResponseBody(text);

    if (response.ok) {
      return data;
    }

    const message = data?.message || response.statusText;
    const rateLimited = isRateLimitResponse(response, message);
    const retryable = rateLimited || response.status >= 500;

    if (!retryable || attempt >= retryLimit) {
      throw Object.assign(new Error(`GitHub API ${response.status}: ${message}`), {
        status: response.status,
        rateLimited,
      });
    }

    const waitMs = getRetryDelayMs(response, attempt);
    console.log(`[retry] GitHub API ${response.status}; waiting ${Math.ceil(waitMs / 1000)}s`);
    await sleep(waitMs);
  }

  throw new Error("Unexpected GitHub retry exhaustion.");
}

function makeEntryId(owner, name) {
  const base = `${owner}-${name}`.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return base || `repo-${shortHash(`${owner}/${name}`)}`;
}

function parseResponseBody(text) {
  if (!text) {
    return null;
  }

  try {
    return JSON.parse(text);
  } catch {
    return { message: text };
  }
}

function parsePositiveInt(value) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Expected a positive integer, got ${value}.`);
  }

  return parsed;
}

function parseNonNegativeInt(value) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Expected a non-negative integer, got ${value}.`);
  }

  return parsed;
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function writeStepSummary(lines) {
  if (!process.env.GITHUB_STEP_SUMMARY) {
    return;
  }

  await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`);
}
