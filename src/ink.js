const INK_BASE = "https://xcloud.inknetworks.site/api/ai/v1";
const WEB_ORIGIN = "https://ai.relight.bond";
const MAX_BODY_BYTES = 128 * 1024;

export function withInk(existingWorker) {
  return {
    ...existingWorker,
    async fetch(request, env, ctx) {
      const url = new URL(request.url);
      if (url.pathname === "/api/ink/chat") {
        return serveInk(request, env, ctx, existingWorker);
      }
      if (url.hostname === "ai.relight.bond" && ["GET", "HEAD"].includes(request.method) && env.ASSETS &&
          ["/", "/index.html", "/ai", "/ai/", "/ai/index.html"].includes(url.pathname)) {
        url.pathname = "/index.html";
        return env.ASSETS.fetch(new Request(url, request));
      }
      return existingWorker.fetch(request, env, ctx);
    },
  };
}

async function serveInk(request, env, ctx, existingWorker) {
  const url = new URL(request.url);
  const origin = request.headers.get("Origin");
  const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Vary": "Origin" };
  const reply = (data, status = 200) => Response.json(data, { status, headers });
  const fail = (error, status) => reply({ error }, status);
  if (origin && origin !== url.origin && origin !== WEB_ORIGIN) return fail("Origin not allowed", 403);
  if (origin) headers["Access-Control-Allow-Origin"] = origin;
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: {
      ...headers, "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "Authorization, Content-Type",
    } });
  }
  if (request.method !== "POST") return fail("Method not allowed", 405);
  const authorization = request.headers.get("Authorization");
  if (!authorization || !/^Bearer \S{1,256}$/i.test(authorization)) return fail("A Relight API key is required", 401);

  try {
    // Validate through the existing Worker without a network call or passing Ink credentials.
    const verification = await existingWorker.fetch(new Request(new URL("/v1/models", url), {
      headers: { Authorization: authorization },
    }), env, ctx);
    if ([401, 403].includes(verification.status)) return fail("Invalid or expired Relight API key", 401);
    if (!verification.ok) return fail("Could not verify the Relight API key", 502);
    const catalog = await verification.json();
    if (!catalog.data?.some?.(entry => entry.id === "relight:latest")) return fail("Could not verify the Relight API key", 502);
    if (!env.INK_API) return fail("Ink-Chan is not configured yet", 503);
    const body = await readBody(request);
    const messages = body?.messages;
    if (!Array.isArray(messages) || !messages.length || messages.length > 24 ||
        !messages.every(message => message && ["user", "assistant"].includes(message.role) &&
          typeof message.content === "string" && message.content.trim() && message.content.length <= 32000) ||
        messages.at(-1).role !== "user") {
      return fail("Send a conversation ending with a user message", 400);
    }

    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(60000)]);
    const remoteHeaders = { Authorization: "Bearer " + env.INK_API };
    const model = env.INK_MODEL?.trim() || await discoverModel(remoteHeaders, signal);
    const upstream = await fetch(INK_BASE + "/chat/completions", {
      method: "POST", redirect: "error", signal,
      headers: { ...remoteHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        model, stream: false, max_tokens: 2048,
        messages: messages.map(({ role, content }) => ({ role, content })),
      }),
    });
    if (upstream.status === 429) return fail("Ink-Chan is at its usage limit. Try again shortly.", 429);
    if (!upstream.ok) return fail("Ink-Chan could not answer this request", 502);
    const data = await upstream.json();
    const value = data.choices?.[0]?.message?.content;
    const text = typeof value === "string" ? value.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, "").trim() : "";
    return text ? reply({ response: text, model: "ink-chan" }) : fail("Ink-Chan returned an empty reply", 502);
  } catch (error) {
    return error instanceof InkError ? fail(error.message, error.status) : fail("Ink-Chan is temporarily unavailable", 502);
  }
}

async function readBody(request) {
  const reader = request.body?.getReader();
  if (!reader) throw new InkError("Send a JSON request body", 400);
  const decoder = new TextDecoder();
  let bytes = 0;
  let json = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BODY_BYTES) {
        await reader.cancel();
        throw new InkError("The conversation is too long", 413);
      }
      json += decoder.decode(value, { stream: true });
    }
    return JSON.parse(json + decoder.decode());
  } catch (error) {
    if (error instanceof InkError) throw error;
    throw new InkError("Send a valid JSON request body", 400);
  } finally {
    reader.releaseLock();
  }
}

async function discoverModel(headers, signal) {
  const result = await fetch(INK_BASE + "/models", { headers, signal, redirect: "error" });
  if (result.status === 429) throw new InkError("Ink-Chan is at its usage limit. Try again shortly.", 429);
  if (!result.ok) throw new InkError("Set INK_MODEL to the Ink-Chan model ID", 503);
  const data = await result.json();
  const ids = Array.isArray(data.data) ? data.data.flatMap(entry => typeof entry?.id === "string" ? [entry.id] : []) : [];
  const matching = ids.filter(id => /ink[\s_/-]*chan/i.test(id));
  if (matching.length === 1) return matching[0];
  if (ids.length === 1) return ids[0];
  throw new InkError("Set INK_MODEL to the Ink-Chan model ID", 503);
}

class InkError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}
