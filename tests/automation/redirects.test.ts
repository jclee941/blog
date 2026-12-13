import { expect, onTestFinished, test } from "bun:test";
import { fetchSource } from "../../automation/collect";
import { WorkerError, request } from "../../automation/http";
import { settings } from "../../automation/config";
import { REQUIRED_ENV } from "./fixture";

const PAGE = `<article><p>${"예약 작업은 동시 실행을 제어해야 합니다. ".repeat(20)}</p></article>`;

function redirectsFixture() {
  const visits: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req): Response {
      const url = new URL(req.url);
      visits.push(url.pathname);
      if (url.pathname === "/final") return new Response(PAGE);
      if (url.pathname === "/cross")
        return Response.redirect("https://example.invalid/blocked", 302);
      if (url.pathname === "/ip") return Response.redirect(`${server.url}final`, 302);
      const step = Number(url.pathname.slice(1));
      return Response.redirect(new URL(step === 3 ? "/final" : `/${step + 1}`, req.url).href, 302);
    },
  });
  onTestFinished(() => server.stop(true));
  const base = server.url.toString().replace("127.0.0.1", "localhost");
  return {
    base,
    visits,
    policy: { timeout: 2000, maxBytes: 50000, signal: new AbortController().signal },
  };
}

test("a news page follows three same-domain redirects and uses the final body", async () => {
  const f = redirectsFixture();
  const source = await fetchSource(
    { url: `${f.base}1`, title: "News", format: "news" },
    settings(REQUIRED_ENV),
    f.policy.signal,
  );
  expect(source.content).toBe("예약 작업은 동시 실행을 제어해야 합니다. ".repeat(20).trim());
  expect(f.visits).toEqual(["/1", "/2", "/3", "/final"]);
});

test.each(["cross", "ip"])(
  "a %s redirect is refused before its destination is requested",
  async (path) => {
    const f = redirectsFixture();
    const failure = await request(`${f.base}${path}`, {
      ...f.policy,
      redirects: "same-domain",
    }).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: "http-redirect-refused" });
    expect(f.visits).toEqual([`/${path}`]);
  },
);

test("a fourth redirect is refused without requesting its destination", async () => {
  const f = redirectsFixture();
  const failure = await request(`${f.base}0`, { ...f.policy, redirects: "same-domain" }).catch(
    (error: unknown) => error,
  );
  expect(failure).toMatchObject({ code: "http-redirect-limit" });
  expect(f.visits).toEqual(["/0", "/1", "/2", "/3"]);
});

test("a body that is not UTF-8 is a candidate-local invalid-external-data error", async () => {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    // "한국" in EUC-KR: invalid as UTF-8.
    fetch: () => new Response(new Uint8Array([0xc7, 0xd1, 0xb1, 0xb9])),
  });
  onTestFinished(() => server.stop(true));
  const policy = { timeout: 2000, maxBytes: 50000, signal: new AbortController().signal };
  const error = await request(server.url.href, policy).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(WorkerError);
  expect(error).toMatchObject({ code: "invalid-external-data", transient: false });
});
