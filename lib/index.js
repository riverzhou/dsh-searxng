/**
 * @riverzhou/dsh-searxng — session-aware search router for the DeepSeek Harness web seam.
 *
 * Registers a single search provider (id `searxng`) that routes each query by
 * the current session's LLM provider:
 *   - session model on a local provider (default: `omlx`)
 *       → self-hosted SearXNG over its JSON API (`GET /search?format=json`).
 *         The SearXNG instance must run with `search.formats` including
 *         `json` (see README).
 *   - any other session model (cloud providers, e.g. DeepSeek)
 *       → DeepSeek search via the Messages API + `web_search_20250305`
 *         server tool, using the same credentials channel as the bundled
 *         `deepseek-official` provider (DeepSeek Account sign-in token, or
 *         the `DEEPSEEK_API_KEY` credential).
 *
 * DSH 0.3/0.4 surface: the provider carries a picker `title`/`description` (the
 * built-in Web search settings page lists it from `web/listProviders`), a
 * `ready(llmProvider)` hook that answers whether a search assembled for that
 * chat route would have a credential — so the model step withholds the tool
 * instead of failing on dispatch — and a structural `available()`.
 *
 * The route comes from the explicit `request.llmProvider` that `dsh-tool-web`
 * now passes on every search, with the initiating Agent's latest request
 * context as a compatibility fallback. The cloud branch authenticates through
 * `ctx.deepseekAuth`: it chooses the DeepSeek Account sign-in for an
 * account-billed route or `DEEPSEEK_API_KEY` otherwise, and owns the request
 * headers, HTTP 401 invalidation, and cancellation on account sign-out. When
 * no session context exists, queries take the cloud branch.
 *
 * Endpoint environment fallbacks read the launcher's snapshot
 * (`ctx.get("launchEnvironment")`) before the process environment.
 * Cancellation is forwarded from the web service; the seam owns the final
 * result cap.
 */
import z from "@deepseek-ai/schemastery";

/** Default SearXNG base URL (loopback dev server / granian default port). */
const DEFAULT_SEARXNG_BASE_URL = "http://127.0.0.1:8888";
/** Environment override for the SearXNG base URL. */
const SEARXNG_BASE_URL_ENV = "DSH_SEARXNG_BASE_URL";
/** Stable id this provider registers under in the search registry. */
const PROVIDER_ID = "searxng";
/** Session LLM providers that are treated as local (→ SearXNG). */
const DEFAULT_LOCAL_PROVIDERS = ["omlx", "strata"];

/** Provider title shown by provider pickers (`web/listProviders`). */
const PROVIDER_TITLE = "SearXNG (by model)";
/**
 * Picker description: what this provider suits and what it costs. Localized;
 * `en` is required by the package-manifest contract.
 */
const PROVIDER_DESCRIPTION = Object.freeze({
  en: "Local-model sessions search your self-hosted SearXNG instance with no API key; every other session searches through DeepSeek, reusing the DeepSeek account or API key.",
  zh: "本地模型会话搜索自建 SearXNG 实例，无需 API Key；其余会话走 DeepSeek 搜索，沿用 DeepSeek 账号或 API Key。",
  ja: "ローカルモデルのセッションは API キー不要で自前の SearXNG を検索し、それ以外のセッションは DeepSeek アカウントまたは API キーで DeepSeek 検索を使います。",
});

// DeepSeek search endpoint defaults (kept in sync with deepseek-official).
const DEEPSEEK_SEARCH_BASE_URL_ENV = "DEEPSEEK_SEARCH_BASE_URL";
const DEEPSEEK_DEFAULT_BASE_URL = "https://api.deepseek.com/anthropic/v1";
const DEEPSEEK_SEARCH_MODEL = "deepseek-v4-flash";
const DEEPSEEK_API_VERSION = "2023-06-01";
const DEEPSEEK_MAX_TOKENS = 4096;
const DEEPSEEK_MAX_USES = 5;
const DEEPSEEK_API_KEY_ENV = "DEEPSEEK_API_KEY";

/** Cordis plugin name used by loader diagnostics. */
export const name = "web-search-searxng";
/** The web seam this provider registers into. */
export const inject = ["web"];

/**
 * Live plugin config.
 * @property {string} baseURL - SearXNG instance base URL (no trailing slash
 *   required); `/search` is appended by the provider.
 * @property {string[]} localProviders - session LLM provider ids that route
 *   to SearXNG instead of DeepSeek search.
 */
export const Config = z.object({
  baseURL: z.string().default(DEFAULT_SEARXNG_BASE_URL).volatile(),
  localProviders: z.array(z.string()).default(DEFAULT_LOCAL_PROVIDERS).volatile()
});

/**
 * Read one environment value through the launcher's snapshot, falling back to
 * the inherited process environment. Mirrors `launchEnvironmentOf` from
 * @deepseek-ai/dsh-launch-environment without importing a package the profile
 * may resolve to a different release than the running Host.
 * @param ctx - plugin context; `launchEnvironment` is the launcher's slot.
 * @param name - environment variable name.
 * @returns the non-empty value, or undefined.
 */
function launchEnvironmentValue(ctx, name) {
  try {
    const hit = ctx?.get?.("launchEnvironment")?.get?.(name);
    if (hit !== undefined && typeof hit.value === "string" && hit.value.length > 0) {
      return hit.value;
    }
  } catch {
    // fall through to the inherited process environment
  }
  const ambient = process.env[name];
  return typeof ambient === "string" && ambient.length > 0 ? ambient : undefined;
}

/** Resolve the SearXNG base URL for one operation from the live section. */
function searxngBaseURL(ctx, config) {
  const fromConfig = config.baseURL?.get?.();
  const value =
    fromConfig !== void 0 && fromConfig.length > 0
      ? fromConfig
      : launchEnvironmentValue(ctx, SEARXNG_BASE_URL_ENV) ?? DEFAULT_SEARXNG_BASE_URL;
  return String(value).replace(/\/+$/u, "");
}

/** Resolve the local-provider list for one operation. */
function localProvidersOf(config) {
  const value = config.localProviders?.get?.();
  if (Array.isArray(value)) {
    // an explicit (even empty) list is respected; only a missing field
    // falls back to the default
    return value.filter((id) => typeof id === "string" && id.length > 0);
  }
  return DEFAULT_LOCAL_PROVIDERS;
}

/**
 * The current session's LLM provider id, or `null` outside a session
 * context. Mirrors the read used by the bundled deepseek-official provider.
 */
function sessionProviderOf(ctx) {
  try {
    const provider = ctx?.get?.("agents")?.currentInitiator?.()
      ?.session?.requestContext?.()?.provider;
    return typeof provider === "string" && provider.length > 0 ? provider : null;
  } catch {
    return null;
  }
}

/**
 * Prefer the route the web tool passes explicitly with the search. The live
 * session read remains a fallback for callers from releases before that field.
 */
function routeOf(ctx, llmProvider) {
  return typeof llmProvider === "string" && llmProvider.length > 0
    ? llmProvider
    : sessionProviderOf(ctx);
}

/** The DeepSeek search endpoint base (env override, else the default). */
function deepseekSearchBase(ctx) {
  const value = launchEnvironmentValue(ctx, DEEPSEEK_SEARCH_BASE_URL_ENV)
    ?? DEEPSEEK_DEFAULT_BASE_URL;
  return String(value).replace(/\/+$/u, "");
}

/** The DeepSeek Messages endpoint this provider searches through. */
function deepseekSearchEndpoint(ctx) {
  return `${deepseekSearchBase(ctx)}/messages`;
}

/** The DeepSeek credential service (`ctx.deepseekAuth`) when it is mounted. */
function deepseekAuthOf(ctx) {
  return ctx?.get?.("deepseekAuth");
}

/**
 * Build the request `ctx.deepseekAuth` uses to choose one credential.
 *
 * Account-billed conversations prefer the DeepSeek Account sign-in and fall
 * back to the API key; every other route uses only the API key. The API-key
 * connection names this provider's search baseURL so a configured proxy can
 * still read `DEEPSEEK_API_KEY`; the account connection stays owned by the
 * mounted DeepSeek model route.
 * @param ctx - plugin context supplying `deepseekAuth`.
 * @param route - provider route of the model request, when known.
 * @param endpoint - Messages endpoint the search will call.
 * @returns the authorization request for one credential lookup.
 */
function deepseekAuthRequest(ctx, route, endpoint) {
  const auth = deepseekAuthOf(ctx);
  const accountConversation = auth?.routeKind?.(route) === "account";
  return {
    consumer: name,
    accepts: ["account", "api-key"],
    billing: accountConversation ? "auto" : "api-key",
    ...(typeof route === "string" && route.length > 0 ? { route } : {}),
    destination: { url: endpoint },
    connections: {
      "api-key": {
        baseURL: deepseekSearchBase(ctx),
        reference: DEEPSEEK_API_KEY_ENV
      }
    },
    // Official DeepSeek reads x-api-key; Anthropic-compatible proxies may read
    // Authorization. DeepSeekAuth fills both from the same resolved key.
    apiKeyHeaders: ["x-api-key", "authorization"]
  };
}

/**
 * Whether a search assembled for `route` would have a credential to send.
 * Checks configuration only: DeepSeekAuth's ordered candidates are asked
 * whether they are configured, without resolving a value or contacting the
 * endpoint. An unresolved candidate or a failed read answers false, because
 * the search stops there instead of trying the next credential.
 * @param ctx - plugin context supplying `deepseekAuth`.
 * @param route - provider route of the model request being assembled.
 * @returns whether a usable DeepSeek credential is configured for the route.
 */
async function searchConfigured(ctx, route) {
  const auth = deepseekAuthOf(ctx);
  if (typeof auth?.candidates !== "function") return false;
  let candidates;
  try {
    candidates = auth.candidates(
      deepseekAuthRequest(ctx, route, deepseekSearchEndpoint(ctx))
    );
  } catch {
    return false;
  }
  for (const candidate of Array.isArray(candidates) ? candidates : []) {
    if (candidate === null || typeof candidate !== "object") return false;
    if ("unresolved" in candidate || typeof candidate.configured !== "function") {
      return false;
    }
    try {
      if (await candidate.configured()) return true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Release the headers and lifecycle hooks for one DeepSeek search.
 * @param ctx - plugin context supplying `deepseekAuth`.
 * @param route - provider route of the model request that called the search.
 * @param endpoint - Messages endpoint the request dispatches to.
 * @param signal - optional caller cancellation.
 * @returns the authorization to send and observe.
 */
async function authorizeDeepSeek(ctx, route, endpoint, signal) {
  const auth = deepseekAuthOf(ctx);
  if (typeof auth?.authorize !== "function") {
    throw new Error(
      "DeepSeek search requires the DeepSeek credential service; " +
        "update DSH to a release that mounts @deepseek-ai/dsh-deepseek-auth."
    );
  }
  let authorization;
  try {
    authorization = await auth.authorize(
      deepseekAuthRequest(ctx, route, endpoint),
      signal
    );
  } catch (error) {
    if (signal?.aborted === true) throw new Error("DeepSeek search aborted");
    throw error;
  }
  if (authorization === undefined) {
    throw new Error(
      `DeepSeek search has no usable credential${
        typeof route === "string" && route.length > 0 ? ` for the "${route}" route` : ""
      }; sign in to a DeepSeek-billed account, store ${DEEPSEEK_API_KEY_ENV} ` +
        "through the credentials service (the Web Models page writes it), or export " +
        "it in the launching environment. Sessions on local providers (e.g. omlx, " +
        "strata) use SearXNG and need no key."
    );
  }
  return authorization;
}

/** Run one query against the self-hosted SearXNG instance. */
async function searchSearxng(query, baseURL, signal) {
  const url = `${baseURL}/search?q=${encodeURIComponent(query)}&format=json`;
  let res;
  try {
    res = await fetch(url, {
      signal,
      headers: { accept: "application/json" }
    });
  } catch (error) {
    if (signal?.aborted === true) throw new Error("SearXNG search aborted");
    throw new Error(`SearXNG search request failed: ${String(error)}`);
  }
  if (!res.ok) {
    throw new Error(
      `SearXNG search failed: HTTP ${res.status} from ${baseURL}; ` +
        "check that the instance enables JSON in search.formats (see README)"
    );
  }
  let data;
  try {
    data = await res.json();
  } catch {
    throw new Error(`SearXNG search failed: non-JSON response from ${baseURL}`);
  }
  const results = Array.isArray(data?.results) ? data.results : [];
  const seen = new Set();
  const sources = [];
  for (const r of results) {
    if (!r || typeof r.url !== "string" || r.url.length === 0) {
      continue;
    }
    if (seen.has(r.url)) {
      continue;
    }
    seen.add(r.url);
    sources.push({
      url: r.url,
      ...(typeof r.title === "string" && r.title ? { title: r.title } : {}),
      ...(typeof r.content === "string" && r.content
        ? { snippet: r.content }
        : {}),
      ...(typeof r.publishedDate === "string" && r.publishedDate
        ? { publishedAt: r.publishedDate }
        : {})
    });
  }
  return { sources, truncated: false };
}

/** Join each web_search_result URL to its citation excerpt as a snippet. */
function citationSnippets(blocks) {
  const map = new Map();
  for (const block of blocks) {
    if (block?.type !== "text") continue;
    for (const cite of block.citations ?? []) {
      if (
        cite.url != null &&
        cite.url.length > 0 &&
        cite.cited_text != null &&
        cite.cited_text.length > 0 &&
        !map.has(cite.url)
      ) {
        map.set(cite.url, cite.cited_text);
      }
    }
  }
  return map;
}

/** Map one DeepSeek Messages response to normalized sources (deduped). */
function mapDeepSeekResponse(response, endpoint) {
  const blocks = Array.isArray(response?.content) ? response.content : [];
  const resultBlocks = blocks.filter((block) => block?.type === "web_search_tool_result");
  if (resultBlocks.length === 0) {
    throw new Error(
      `DeepSeek returned no web_search_tool_result blocks from ${endpoint}; ` +
        "the request may not have triggered native web search"
    );
  }
  const snippets = citationSnippets(blocks);
  const seen = new Set();
  const sources = [];
  for (const block of resultBlocks) {
    for (const item of block.content ?? []) {
      if (item?.type !== "web_search_result" || !item.url || seen.has(item.url)) {
        continue;
      }
      seen.add(item.url);
      const snippet = snippets.get(item.url);
      sources.push({
        url: item.url,
        ...(item.title != null && item.title.length > 0 ? { title: item.title } : {}),
        ...(snippet != null && snippet.length > 0 ? { snippet } : {}),
        ...(item.page_age != null && item.page_age.length > 0
          ? { publishedAt: item.page_age }
          : {})
      });
    }
  }
  return { sources, truncated: false };
}

/**
 * Name why a request carrying an authorization ended early: caller
 * cancellation first, then withdrawal of the account credential by sign-out.
 */
function authInterruption(signal, auth) {
  if (signal?.aborted === true) return new Error("DeepSeek search aborted");
  if (auth?.revoked?.aborted === true) {
    return new Error(
      "The DeepSeek account signed out before this web search finished. " +
        "Sign in to DeepSeek again; the search endpoint does not need changing."
    );
  }
  return undefined;
}

/** Run one query through DeepSeek search (Messages API + server tool). */
async function searchDeepSeek(ctx, route, query, signal) {
  const endpoint = deepseekSearchEndpoint(ctx);
  const auth = await authorizeDeepSeek(ctx, route, endpoint, signal);
  if (signal?.aborted === true) throw new Error("DeepSeek search aborted");
  if (auth.revoked?.aborted === true) throw authInterruption(signal, auth);
  const liveSignal =
    signal !== void 0 && auth.revoked !== void 0
      ? AbortSignal.any([signal, auth.revoked])
      : signal ?? auth.revoked;
  const body = {
    model: DEEPSEEK_SEARCH_MODEL,
    max_tokens: DEEPSEEK_MAX_TOKENS,
    messages: [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: `Perform a web search for the query: ${query}`
          }
        ]
      }
    ],
    tools: [
      {
        type: "web_search_20250305",
        name: "web_search",
        max_uses: DEEPSEEK_MAX_USES
      }
    ],
    thinking: { type: "disabled" }
  };
  let response;
  try {
    response = await fetch(endpoint, {
      method: "POST",
      redirect: "error",
      headers: {
        ...auth.headers,
        "anthropic-version": DEEPSEEK_API_VERSION,
        "content-type": "application/json",
        accept: "application/json",
        "user-agent": "deepseek-harness/0.0.1"
      },
      body: JSON.stringify(body),
      ...(liveSignal !== void 0 ? { signal: liveSignal } : {})
    });
  } catch (error) {
    const interrupted = authInterruption(signal, auth);
    if (interrupted !== undefined) throw interrupted;
    throw new Error(`DeepSeek search request failed: ${String(error)}`);
  }
  if (!response.ok) {
    let detail;
    let aborted;
    try {
      const parsed = await response.json();
      detail =
        typeof parsed.error === "string"
          ? parsed.error
          : parsed.error?.message ?? parsed.message;
    } catch {
      // non-JSON error body; the status line below carries the context
      aborted = authInterruption(signal, auth);
    }
    if (response.status === 401 && auth.kind === "account") {
      if (typeof auth.reject === "function") {
        try {
          await auth.reject();
        } catch {
          // Report the original failure even if credential removal fails.
        }
      }
      throw (
        aborted ??
        new Error(
          `DeepSeek API error (HTTP 401) from ${endpoint}` +
            (detail ? `: ${detail}` : "") +
            "\n\nDeepSeek rejected the account sign-in used for this web search. " +
            "Sign in to DeepSeek again; the search endpoint does not need changing."
        )
      );
    }
    if (aborted !== undefined) throw aborted;
    throw new Error(
      `DeepSeek API error (HTTP ${response.status})${
        detail ? `: ${detail}` : ""
      } from ${endpoint}\n\nSearch endpoint configuration is separate from chat; ` +
        "set DEEPSEEK_SEARCH_BASE_URL or web-search-searxng config when a proxy is intended."
    );
  }
  let data;
  try {
    data = await response.json();
  } catch (error) {
    const interrupted = authInterruption(signal, auth);
    if (interrupted !== undefined) throw interrupted;
    if (error instanceof DOMException && error.name === "AbortError") {
      throw new Error("DeepSeek search aborted");
    }
    throw new Error(`DeepSeek returned a non-JSON response from ${endpoint}`);
  }
  return mapDeepSeekResponse(data, endpoint);
}

/**
 * Register the session-aware search router with `ctx.web`.
 * @param {object} ctx - plugin context; `ctx.web` is the web capability seam.
 * @param {object} config - live config references for this section.
 */
export function apply(ctx, config) {
  ctx.web.registerSearchProvider({
    id: PROVIDER_ID,
    title: PROVIDER_TITLE,
    description: PROVIDER_DESCRIPTION,
    // Structural only: the router can always attempt a search, and
    // `ready(route)` decides whether a specific chat route can authenticate.
    available: () => true,
    /**
     * Whether a search assembled for `llmProvider` would have what it needs.
     * Local-model routes need only a parseable SearXNG base URL; every other
     * route needs a credential that `ctx.deepseekAuth` can release (the
     * DeepSeek Account sign-in on an account-billed route, or the API key).
     * @param llmProvider - provider route id of the model request, when known.
     * @returns whether the route's search would be able to run.
     */
    async ready(llmProvider) {
      const route = routeOf(ctx, llmProvider);
      if (route === null) return true; // No route to judge; let the search report.
      if (localProvidersOf(config).includes(route)) {
        return URL.canParse(searxngBaseURL(ctx, config));
      }
      return searchConfigured(ctx, route);
    },
    async search(request, signal) {
      const query = request?.query;
      if (typeof query !== "string" || query.trim().length === 0) {
        throw new Error("@riverzhou/dsh-searxng: search request has no query");
      }
      const route = routeOf(ctx, request?.llmProvider);
      if (route !== null && localProvidersOf(config).includes(route)) {
        return searchSearxng(query, searxngBaseURL(ctx, config), signal);
      }
      return searchDeepSeek(ctx, route, query, signal);
    }
  });
}
