import { redact } from "./redact.js";

export class HttpError extends Error {
  override readonly name = "HttpError";

  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export interface JsonRequest {
  method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  headers?: Readonly<Record<string, string>>;
  body?: unknown;
}

export interface JsonResponse {
  status: number;
  headers: Headers;
  body: unknown;
}

export interface HttpOptions {
  /** Shown in errors, e.g. "Sentry". */
  service: string;
  fetch: typeof fetch;
  /** Values to scrub from any error text (API keys). */
  secrets: readonly string[];
  timeoutMs?: number;
}

const SNIPPET_LENGTH = 300;

function hintFor(status: number): string {
  if (status === 401) return " Check that the token is set and still valid.";
  if (status === 403) return " The token may be missing a scope or access to this project.";
  if (status === 404) return " Check the organisation, project or repository name.";
  if (status === 429) return " Rate limited; try again later.";
  return "";
}

/**
 * Sends a JSON request and returns the parsed body. Errors never include
 * request headers, and their text is redacted, so tokens can't leak.
 */
export async function requestJson(url: string, request: JsonRequest, options: HttpOptions): Promise<JsonResponse> {
  const method = request.method ?? "GET";
  const headers: Record<string, string> = { accept: "application/json", ...request.headers };
  if (request.body !== undefined) headers["content-type"] = "application/json";
  const where = `${method} ${new URL(url).pathname}`;
  let response: Response;
  try {
    response = await options.fetch(url, {
      method,
      headers,
      body: request.body === undefined ? undefined : JSON.stringify(request.body),
      signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new HttpError(redact(`${options.service} could not be reached (${where}): ${reason}`, options.secrets), 0);
  }
  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new HttpError(redact(`${options.service} could not read the response (${where}): ${reason}`, options.secrets), response.status);
  }
  if (!response.ok) {
    // Redact before truncating: a cut through a secret would evade exact matching.
    const safeText = redact(text, options.secrets);
    const snippet = safeText.length > SNIPPET_LENGTH ? `${safeText.slice(0, SNIPPET_LENGTH)}…` : safeText;
    const message = `${options.service} answered ${response.status} for ${where}.${hintFor(response.status)}${snippet ? ` Response: ${snippet}` : ""}`;
    throw new HttpError(redact(message, options.secrets), response.status);
  }
  let body: unknown = null;
  if (text.length > 0) {
    try {
      body = JSON.parse(text);
    } catch {
      throw new HttpError(redact(`${options.service} sent a response that isn't JSON (${where})`, options.secrets), response.status);
    }
  }
  return { status: response.status, headers: response.headers, body };
}
