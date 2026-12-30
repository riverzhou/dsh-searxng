import assert from "node:assert/strict";
import test, { afterEach } from "node:test";

import { Config, apply, name } from "../lib/index.js";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

/** Mount the provider against the small part of a Cordis context it uses. */
function mount({ values = {}, deepseekAuth, agents, launchEnvironment } = {}) {
  let provider;
  const services = { deepseekAuth, agents, launchEnvironment };
  const ctx = {
    web: {
      registerSearchProvider(candidate) {
        provider = candidate;
        return () => {};
      }
    },
    get(key) {
      return services[key];
    }
  };
  apply(ctx, Config(values));
  assert.ok(provider, "the plugin registers a search provider");
  return { provider, ctx };
}

function jsonResponse(value, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return value;
    }
  };
}

function agentOn(route) {
  return {
    currentInitiator() {
      return {
        session: {
          requestContext() {
            return { provider: route };
          }
        }
      };
    }
  };
}

function messagesResponse(url = "https://result.test/deepseek") {
  return {
    content: [
      {
        type: "web_search_tool_result",
        content: [
          {
            type: "web_search_result",
            url,
            title: "DeepSeek result",
            page_age: "2 days ago"
          }
        ]
      },
      {
        type: "text",
        text: "Summary",
        citations: [{ url, cited_text: "DeepSeek citation" }]
      }
    ]
  };
}

/** A DeepSeekAuth double that records every order/authorization request. */
function mockDeepSeekAuth({
  configured = true,
  authorization = {
    kind: "api-key",
    endpoint: "https://api.deepseek.com/anthropic/v1/messages",
    headers: {
      "x-api-key": "test-key",
      authorization: "Bearer test-key"
    }
  }
} = {}) {
  const seen = [];
  return {
    seen,
    routeKind(route) {
      if (route === "deepseek-account") return "account";
      if (route === "deepseek-official") return "api-key";
      return undefined;
    },
    candidates(request) {
      seen.push({ operation: "candidates", request });
      if (configured === "unresolved") {
        return [{ kind: "api-key", unresolved: "connection", error: new Error("missing") }];
      }
      if (configured === "throws") {
        return [
          {
            kind: "api-key",
            async configured() {
              throw new Error("credential store failed");
            }
          }
        ];
      }
      return [
        {
          kind: "api-key",
          async configured() {
            return configured;
          }
        }
      ];
    },
    async authorize(request, signal) {
      seen.push({ operation: "authorize", request, signal });
      return authorization;
    }
  };
}

test("the package manifest targets the running DSH 0.4 release", async () => {
  const { readFileSync } = await import("node:fs");
  const { version, engines } = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8")
  );
  assert.equal(version, "0.6.0");
  assert.equal(engines.dsh, "^0.3.0-rc.4 || ^0.4.0-rc.2");
});

test("omlx and strata are local by default; other routes need DeepSeek auth", async () => {
  assert.deepEqual(Config({}).localProviders.get(), ["omlx", "strata"]);
  const { provider } = mount();
  assert.equal(await provider.ready("omlx"), true);
  assert.equal(await provider.ready("strata"), true);
  assert.equal(await provider.ready("x9claw"), false);
});

test("request.llmProvider routes strata to SearXNG even when the ambient session is cloud", async () => {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return jsonResponse({
      results: [
        {
          url: "https://result.test/local",
          title: "Local result",
          content: "Local snippet",
          publishedDate: "2026-12-23"
        },
        { url: "https://result.test/local", title: "Duplicate" }
      ]
    });
  };
  const { provider } = mount({ agents: agentOn("x9claw") });
  const signal = new AbortController().signal;
  const result = await provider.search(
    { query: "本地 搜索", llmProvider: "strata", maxResults: 5 },
    signal
  );

  assert.equal(calls.length, 1);
  const requested = new URL(calls[0].url);
  assert.equal(requested.origin, "http://127.0.0.1:8888");
  assert.equal(requested.pathname, "/search");
  assert.equal(requested.searchParams.get("q"), "本地 搜索");
  assert.equal(requested.searchParams.get("format"), "json");
  assert.equal(calls[0].init.signal, signal);
  assert.deepEqual(result, {
    sources: [
      {
        url: "https://result.test/local",
        title: "Local result",
        snippet: "Local snippet",
        publishedAt: "2026-12-23"
      }
    ],
    truncated: false
  });
});

test("an explicit cloud route wins over an ambient local session and uses ctx.deepseekAuth", async () => {
  const auth = mockDeepSeekAuth();
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return jsonResponse(messagesResponse());
  };
  const { provider } = mount({
    values: { baseURL: "http://searx.test", localProviders: ["strata"] },
    agents: agentOn("strata"),
    deepseekAuth: auth
  });
  const signal = new AbortController().signal;
  const result = await provider.search(
    { query: "cloud query", llmProvider: "x9claw" },
    signal
  );

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.deepseek.com/anthropic/v1/messages");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.signal, signal);
  assert.equal(calls[0].init.headers["x-api-key"], "test-key");
  assert.equal(calls[0].init.headers.authorization, "Bearer test-key");
  assert.equal(calls[0].init.headers["anthropic-version"], "2023-06-01");
  assert.equal(JSON.parse(calls[0].init.body).model, "deepseek-v4-flash");
  assert.deepEqual(result, {
    sources: [
      {
        url: "https://result.test/deepseek",
        title: "DeepSeek result",
        snippet: "DeepSeek citation",
        publishedAt: "2 days ago"
      }
    ],
    truncated: false
  });

  assert.equal(auth.seen.length, 1);
  const { operation, request, signal: authSignal } = auth.seen[0];
  assert.equal(operation, "authorize");
  assert.equal(authSignal, signal);
  assert.equal(request.consumer, name);
  assert.deepEqual(request.accepts, ["account", "api-key"]);
  assert.equal(request.billing, "api-key");
  assert.equal(request.route, "x9claw");
  assert.deepEqual(request.destination, {
    url: "https://api.deepseek.com/anthropic/v1/messages"
  });
  assert.deepEqual(request.connections["api-key"], {
    baseURL: "https://api.deepseek.com/anthropic/v1",
    reference: "DEEPSEEK_API_KEY"
  });
  assert.deepEqual(request.apiKeyHeaders, ["x-api-key", "authorization"]);
});

test("the search base URL override is passed to DeepSeekAuth for API-key connections", async () => {
  const auth = mockDeepSeekAuth({
    authorization: {
      kind: "api-key",
      headers: { authorization: "Bearer proxy-key" }
    }
  });
  let fetchedUrl;
  globalThis.fetch = async (url) => {
    fetchedUrl = String(url);
    return jsonResponse(messagesResponse());
  };
  const launchEnvironment = {
    get(key) {
      if (key === "DEEPSEEK_SEARCH_BASE_URL") {
        return { value: "https://proxy.test/anthropic/v1/" };
      }
      return undefined;
    }
  };
  const { provider } = mount({ deepseekAuth: auth, launchEnvironment });
  await provider.search({ query: "proxy query", llmProvider: "x9claw" });

  assert.equal(fetchedUrl, "https://proxy.test/anthropic/v1/messages");
  assert.deepEqual(auth.seen[0].request.destination, {
    url: "https://proxy.test/anthropic/v1/messages"
  });
  assert.equal(auth.seen[0].request.connections["api-key"].baseURL, "https://proxy.test/anthropic/v1");
});

test("ready() checks DeepSeekAuth candidates in order without network calls", async () => {
  const auth = mockDeepSeekAuth({ configured: true });
  globalThis.fetch = async () => {
    throw new Error("ready() must not call fetch");
  };
  const { provider } = mount({ deepseekAuth: auth });
  assert.equal(await provider.ready("x9claw"), true);
  assert.equal(auth.seen.length, 1);
  assert.equal(auth.seen[0].operation, "candidates");
  assert.equal(auth.seen[0].request.billing, "api-key");
  assert.equal(auth.seen[0].request.route, "x9claw");

  const denied = mount({ deepseekAuth: mockDeepSeekAuth({ configured: false }) });
  assert.equal(await denied.provider.ready("x9claw"), false);
  const unresolved = mount({ deepseekAuth: mockDeepSeekAuth({ configured: "unresolved" }) });
  assert.equal(await unresolved.provider.ready("x9claw"), false);
  const failed = mount({ deepseekAuth: mockDeepSeekAuth({ configured: "throws" }) });
  assert.equal(await failed.provider.ready("x9claw"), false);
});

test("DeepSeek Account routes use account credentials first and reject a 401 through the authorization", async () => {
  let rejected = 0;
  const auth = mockDeepSeekAuth({
    authorization: {
      kind: "account",
      headers: { "x-dsh-auth-token": "account-token" },
      async reject() {
        rejected++;
      }
    }
  });
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return jsonResponse({ error: { message: "expired" } }, 401);
  };
  const { provider } = mount({ deepseekAuth: auth });
  await assert.rejects(
    provider.search({ query: "account query", llmProvider: "deepseek-account" }),
    /DeepSeek rejected the account sign-in used for this web search/
  );

  assert.equal(rejected, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.headers["x-dsh-auth-token"], "account-token");
  assert.equal(auth.seen.length, 1);
  const request = auth.seen[0].request;
  assert.equal(request.billing, "auto");
  assert.equal(request.route, "deepseek-account");
  assert.deepEqual(request.accepts, ["account", "api-key"]);
  assert.equal(request.connections["api-key"].baseURL, "https://api.deepseek.com/anthropic/v1");
});

test("account sign-out cancels an in-flight cloud search and reports that cause", async () => {
  const revoked = new AbortController();
  const auth = mockDeepSeekAuth({
    authorization: {
      kind: "account",
      headers: { "x-dsh-auth-token": "account-token" },
      revoked: revoked.signal,
      async reject() {}
    }
  });
  let fetchSignal;
  globalThis.fetch = async (_url, init) => {
    fetchSignal = init.signal;
    return new Promise((_resolve, reject) => {
      init.signal.addEventListener(
        "abort",
        () => reject(new DOMException("Aborted", "AbortError")),
        { once: true }
      );
      if (typeof queueMicrotask === "function") {
        queueMicrotask(() => revoked.abort());
      }
    });
  };
  const { provider } = mount({ deepseekAuth: auth });
  await assert.rejects(
    provider.search({ query: "account query", llmProvider: "deepseek-account" }),
    /DeepSeek account signed out before this web search finished/
  );
  assert.equal(fetchSignal.aborted, true);
});

test("the cloud branch reports a missing DeepSeekAuth service instead of using removed account/credential APIs", async () => {
  let legacyTouched = false;
  const { provider, ctx } = mount();
  const originalGet = ctx.get;
  ctx.get = (key) => {
    if (key === "deepseekAccount" || key === "credentials") legacyTouched = true;
    return originalGet(key);
  };
  await assert.rejects(
    provider.search({ query: "cloud query", llmProvider: "x9claw" }),
    /requires the DeepSeek credential service/
  );
  assert.equal(legacyTouched, false);
});
