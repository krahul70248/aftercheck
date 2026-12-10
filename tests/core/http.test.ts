import { describe, expect, it } from "vitest";
import { HttpError, requestJson } from "../../src/core/http.js";
import { fixtureFetch } from "../helpers/fixture-fetch.js";

const SECRET = "phx_supersecretvalue123";

function htmlFetch(): Promise<Response> {
  return Promise.resolve(new Response("<html>", { status: 200 }));
}

describe("requestJson", () => {
  it("sends JSON and parses the answer", async () => {
    const fake = fixtureFetch([{ method: "POST", url: "https://api.test/v1/x", body: { ok: true } }]);
    const response = await requestJson(
      "https://api.test/v1/x",
      { method: "POST", headers: { authorization: `Bearer ${SECRET}` }, body: { a: 1 } },
      { service: "Test", fetch: fake.fetch, secrets: [SECRET] },
    );
    expect(response.body).toEqual({ ok: true });
    expect(fake.requests[0]?.headers["content-type"]).toBe("application/json");
    expect(fake.requests[0]?.body).toEqual({ a: 1 });
  });

  it("turns HTTP errors into redacted messages with a hint", async () => {
    const fake = fixtureFetch([
      { url: "https://api.test/v1/x", status: 401, body: { detail: `Invalid token ${SECRET}` } },
    ]);
    const error = await requestJson("https://api.test/v1/x?q=1", {}, { service: "Test", fetch: fake.fetch, secrets: [SECRET] }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(HttpError);
    const message = error instanceof Error ? error.message : "";
    expect(message).toContain("Test answered 401 for GET /v1/x");
    expect(message).toContain("Check that the token is set");
    expect(message).not.toContain(SECRET);
    expect(message).not.toContain("q=1");
  });

  it("reports unreachable services without leaking secrets", async () => {
    const failing = (): Promise<Response> => Promise.reject(new Error(`connect failed for ${SECRET}`));
    await expect(requestJson("https://api.test/v1/x", {}, { service: "Test", fetch: failing, secrets: [SECRET] })).rejects.toThrow(
      "Test could not be reached (GET /v1/x): connect failed for [redacted]",
    );
  });

  it("redacts secrets before truncating a long error response", async () => {
    const secret = "unique-example-credential";
    const fake = (): Promise<Response> => Promise.resolve(new Response("x".repeat(290) + secret, { status: 500 }));
    const error = await requestJson("https://api.test/", {}, { service: "Test", fetch: fake, secrets: [secret] }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).message).not.toContain(secret.slice(0, 10));
  });

  it("wraps and redacts errors while reading a response body", async () => {
    const fake = (): Promise<Response> => Promise.resolve(new Response(new ReadableStream({
      start(controller) {
        controller.error(new Error(`read failed for ${SECRET}`));
      },
    }), { status: 502 }));
    await expect(requestJson("https://api.test/", {}, { service: "Test", fetch: fake, secrets: [SECRET] })).rejects.toMatchObject({
      name: "HttpError",
      status: 502,
      message: "Test could not read the response (GET /): read failed for [redacted]",
    });
  });

  it("rejects answers that aren't JSON", async () => {
    await expect(requestJson("https://api.test/", {}, { service: "Test", fetch: htmlFetch, secrets: [] })).rejects.toThrow(/isn't JSON/);
  });
});
