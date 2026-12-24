import { CONNECT_PRIVATE_SYSTEM_TOOL_NAME, createDemoMcpServer, DEMO_TOOL_NAMES } from "./demo-mcp-server";
import { SystemError } from "@/server/system-error";
import { MCP_MAX_REQUEST_BYTES } from "@/server/mcp-limits";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createMcpServer, isPublicMcpUiResourceUri } from "@/server/mcp-server";
import { COMPANION_SCOPE, mcpWwwAuthenticate, requireCompanionAccessToken } from "@/server/mcp-authorization";

const PUBLIC_RPC_METHODS = new Set([
  "server/discover",
  "initialize",
  "notifications/initialized",
  "tools/list",
  "resources/list",
  "resources/templates/list",
  "prompts/list",
  "ping",
]);
const LOGGABLE_RPC_METHOD = /^[a-z][a-z0-9._/-]{0,80}$/;
const ANONYMOUS_TOOL_NAMES = new Set([...DEMO_TOOL_NAMES, CONNECT_PRIVATE_SYSTEM_TOOL_NAME]);
const DISCOVERY_OWNER_ID = "discovery:anonymous";

type McpServer = ReturnType<typeof createMcpServer>;
type McpTransport = WebStandardStreamableHTTPServerTransport;

export type McpHttpOptions = {
  authorize?: typeof requireCompanionAccessToken;
  createDemoServer?: () => Pick<McpServer, "connect" | "close">;
  createPrivateServer?: (ownerId: string, scheduleNativeScene?: (ownerId: string, renderId: string) => void) => Pick<McpServer, "connect" | "close">;
  createTransport?: () => McpTransport;
  scheduleNativeScene?: (ownerId: string, renderId: string) => void;
};

type RequestClassification = {
  anonymousDemo: boolean;
  publicUiResource: boolean;
  rpcMethod: string | undefined;
};

async function classifyRequest(request: Request): Promise<RequestClassification> {
  let body: Record<string, unknown> | undefined;
  if (request.headers.get("content-type")?.includes("application/json")) {
    try {
      const parsed = await request.clone().json();
      if (parsed && !Array.isArray(parsed) && typeof parsed === "object") body = parsed as Record<string, unknown>;
    } catch { /* malformed bodies remain protected */ }
  }

  const suppliedMethod = typeof body?.method === "string" ? body.method : undefined;
  const rpcMethod = suppliedMethod
    ? (LOGGABLE_RPC_METHOD.test(suppliedMethod) ? suppliedMethod : "other")
    : undefined;
  if (request.headers.has("authorization")) return { anonymousDemo: false, publicUiResource: false, rpcMethod };

  // Streamable HTTP clients probe GET for an SSE stream while establishing a
  // connection. Keep that probe anonymous so mixed-auth clients can reach the
  // transport without triggering OAuth; the transport still exposes no Demo or
  // private records through the stream. DELETE and malformed/unknown requests
  // stay behind authorization.
  if (request.method === "GET") return { anonymousDemo: true, publicUiResource: false, rpcMethod };
  if (request.method !== "POST" || body?.jsonrpc !== "2.0") return { anonymousDemo: false, publicUiResource: false, rpcMethod };
  if (suppliedMethod && PUBLIC_RPC_METHODS.has(suppliedMethod)) return { anonymousDemo: true, publicUiResource: false, rpcMethod };
  const params = body.params && typeof body.params === "object" && !Array.isArray(body.params)
    ? body.params as { name?: unknown; uri?: unknown }
    : undefined;
  if (suppliedMethod === "resources/read" && isPublicMcpUiResourceUri(params?.uri)) {
    return { anonymousDemo: true, publicUiResource: true, rpcMethod };
  }
  const toolName = params?.name;
  return { anonymousDemo: suppliedMethod === "tools/call" && typeof toolName === "string" && ANONYMOUS_TOOL_NAMES.has(toolName), publicUiResource: false, rpcMethod };
}

function defaultTransport() {
  return new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true, maxRequestBodySize: MCP_MAX_REQUEST_BYTES });
}

function defaultPrivateServer(ownerId: string, scheduleNativeScene?: (ownerId: string, renderId: string) => void) {
  return createMcpServer(ownerId, undefined, undefined, undefined, undefined, scheduleNativeScene);
}

function safeChallenge() {
  try { return mcpWwwAuthenticate("invalid_token"); }
  catch { return `Bearer scope="${COMPANION_SCOPE}", error="invalid_token"`; }
}

function failureResponse(error: unknown, phase: "authorization" | "request") {
  let status = 500;
  let message = "Bunch could not process this MCP request.";
  let challenge = false;

  if (phase === "authorization") {
    if (error instanceof SystemError && error.code === "UNAUTHORIZED") {
      status = 401;
      message = "Authentication required.";
      challenge = true;
    } else if (error instanceof SystemError && error.code === "FORBIDDEN") {
      status = 403;
      message = error.userMessage;
    } else if (error instanceof SystemError && error.code === "RATE_LIMITED") {
      status = 429;
      message = error.userMessage;
    }
  }

  const headers = new Headers({ "Cache-Control": "no-store" });
  if (challenge) headers.set("WWW-Authenticate", safeChallenge());
  return Response.json({ error: message }, { status, headers });
}

/** Buffer the body up to the limit, so nothing downstream reads an unbounded one. Null means too large. */
async function withBoundedBody(request: Request): Promise<Request | null> {
  if (!request.body) return request;
  if (Number(request.headers.get("content-length")) > MCP_MAX_REQUEST_BYTES) {
    await request.body.cancel().catch(() => undefined);
    return null;
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    total += next.value.byteLength;
    if (total > MCP_MAX_REQUEST_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(next.value);
  }
  return new Request(request.url, { method: request.method, headers: request.headers, body: Buffer.concat(chunks), signal: request.signal });
}

function requestTooLargeResponse() {
  return Response.json(
    { jsonrpc: "2.0", error: { code: -32000, message: `Request body exceeds the ${MCP_MAX_REQUEST_BYTES}-byte limit.` }, id: null },
    { status: 413, headers: { "Cache-Control": "no-store" } },
  );
}

export async function handleMcpRequest(incoming: Request, options: McpHttpOptions = {}) {
  let request: Request;
  try {
    const bounded = await withBoundedBody(incoming);
    if (!bounded) {
      console.warn("[mcp] rejected oversized request", { httpMethod: incoming.method });
      return requestTooLargeResponse();
    }
    request = bounded;
  } catch (error) {
    console.warn("[mcp] request failed", { httpMethod: incoming.method, reason: "BODY_READ_FAILED" });
    return failureResponse(error, "request");
  }
  const classification = await classifyRequest(request);

  const authorize = options.authorize ?? requireCompanionAccessToken;
  let ownerId: string | null = null;
  if (!classification.anonymousDemo) {
    try {
      ownerId = await authorize(request);
    } catch (error) {
      console.warn("[mcp] rejected authorization", {
        httpMethod: request.method,
        rpcMethod: classification.rpcMethod,
        reason: error instanceof SystemError ? error.code : "AUTHORIZATION_FAILED",
      });
      return failureResponse(error, "authorization");
    }
  }

  const createTransport = options.createTransport ?? defaultTransport;
  const createDemoServer = options.createDemoServer ?? createDemoMcpServer;
  const createPrivateServer = options.createPrivateServer ?? defaultPrivateServer;
  if (ownerId === null && classification.rpcMethod === "tools/list") {
    return handleAnonymousToolCatalog(request, createDemoServer, createPrivateServer, createTransport, options.scheduleNativeScene);
  }
  let server: Pick<McpServer, "connect" | "close"> | undefined;
  let response: Response | undefined;
  let requestFailure: unknown;

  try {
    const transport = createTransport();
    server = ownerId === null
      ? (classification.publicUiResource ? createPrivateServer(DISCOVERY_OWNER_ID, options.scheduleNativeScene) : createDemoServer())
      : createPrivateServer(ownerId, options.scheduleNativeScene);
    await server.connect(transport);
    response = await transport.handleRequest(request);
    response = await addOAuthSecuritySchemes(response);
    console.info("[mcp] handled request", { httpMethod: request.method, rpcMethod: classification.rpcMethod, status: response.status });
  } catch (error) {
    requestFailure = error;
    console.warn("[mcp] request failed", { httpMethod: request.method, rpcMethod: classification.rpcMethod, reason: "REQUEST_FAILED" });
  } finally {
    if (server) {
      try { await server.close(); }
      catch {
        console.warn("[mcp] cleanup failed", { httpMethod: request.method, rpcMethod: classification.rpcMethod, reason: "CLEANUP_FAILED" });
      }
    }
  }

  return requestFailure || !response ? failureResponse(requestFailure, "request") : response;
}

async function handleAnonymousToolCatalog(
  request: Request,
  createDemoServer: NonNullable<McpHttpOptions["createDemoServer"]>,
  createPrivateServer: NonNullable<McpHttpOptions["createPrivateServer"]>,
  createTransport: NonNullable<McpHttpOptions["createTransport"]>,
  scheduleNativeScene?: McpHttpOptions["scheduleNativeScene"],
) {
  const servers: Array<Pick<McpServer, "connect" | "close">> = [];
  try {
    const demoServer = createDemoServer();
    const privateServer = createPrivateServer(DISCOVERY_OWNER_ID, scheduleNativeScene);
    servers.push(demoServer, privateServer);

    const demoTransport = createTransport();
    const privateTransport = createTransport();
    await demoServer.connect(demoTransport);
    await privateServer.connect(privateTransport);

    const [demoResponse, privateResponse] = await Promise.all([
      demoTransport.handleRequest(request.clone()),
      privateTransport.handleRequest(request.clone()),
    ]);
    const response = await mergeToolCatalogs(demoResponse, privateResponse);
    const decorated = await addOAuthSecuritySchemes(response);
    console.info("[mcp] handled request", { httpMethod: request.method, rpcMethod: "tools/list", status: decorated.status });
    return decorated;
  } catch (error) {
    console.warn("[mcp] request failed", { httpMethod: request.method, rpcMethod: "tools/list", reason: "REQUEST_FAILED" });
    return failureResponse(error, "request");
  } finally {
    for (const server of servers) {
      try { await server.close(); }
      catch {
        console.warn("[mcp] cleanup failed", { httpMethod: request.method, rpcMethod: "tools/list", reason: "CLEANUP_FAILED" });
      }
    }
  }
}

async function mergeToolCatalogs(demoResponse: Response, privateResponse: Response) {
  const [demoPayload, privatePayload] = await Promise.all([demoResponse.json(), privateResponse.json()]);
  if (!hasToolList(demoPayload) || !hasToolList(privatePayload)) throw new Error("Invalid MCP tool catalog response.");

  const tools = [...demoPayload.result.tools];
  const names = new Set(tools.flatMap((tool) => tool && typeof tool === "object" && !Array.isArray(tool) && typeof (tool as { name?: unknown }).name === "string"
    ? [(tool as { name: string }).name]
    : []));
  for (const tool of privatePayload.result.tools) {
    const name = tool && typeof tool === "object" && !Array.isArray(tool) ? (tool as { name?: unknown }).name : undefined;
    if (typeof name === "string" && names.has(name)) continue;
    tools.push(tool);
    if (typeof name === "string") names.add(name);
  }

  const headers = new Headers(demoResponse.headers);
  headers.delete("content-length");
  return new Response(JSON.stringify({ ...demoPayload, result: { ...demoPayload.result, tools } }), {
    status: demoResponse.status,
    statusText: demoResponse.statusText,
    headers,
  });
}

function hasToolList(payload: unknown): payload is { result: { tools: unknown[] } } {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const result = (payload as { result?: unknown }).result;
  return Boolean(result && typeof result === "object" && !Array.isArray(result) && Array.isArray((result as { tools?: unknown }).tools));
}

export async function addOAuthSecuritySchemes(response: Response) {
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  const unchanged = () => new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  if (!headers.get("content-type")?.includes("application/json")) return unchanged();

  let payload: unknown;
  try { payload = await response.clone().json(); }
  catch { return unchanged(); }
  if (!hasToolList(payload)) return unchanged();

  payload.result.tools = payload.result.tools.map((tool) => {
    if (!tool || typeof tool !== "object" || Array.isArray(tool)) return tool;
    const descriptor = tool as Record<string, unknown>;
    const securitySchemes = typeof descriptor.name === "string" && DEMO_TOOL_NAMES.has(descriptor.name)
      ? [{ type: "noauth" }]
      : [{ type: "oauth2", scopes: [COMPANION_SCOPE] }];
    const meta = descriptor._meta && typeof descriptor._meta === "object" && !Array.isArray(descriptor._meta)
      ? descriptor._meta as Record<string, unknown>
      : {};
    return {
      ...descriptor,
      securitySchemes,
      _meta: { ...meta, securitySchemes },
    };
  });
  headers.delete("content-length");
  return new Response(JSON.stringify(payload), { status: response.status, statusText: response.statusText, headers });
}
