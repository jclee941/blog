import { expect, setSystemTime, test } from "bun:test";
import { run } from "../../automation/worker";
import { fixture } from "./fixture";
import { DIDIMDOL, JEONSE, didimdol, jeonse, refusal, stocked } from "./opendata-samples";
import { telegram } from "./telegram-fixture";

test("a block alerts once per outage and reports its own last successful WordPress publication", async () => {
  const f = await stocked();
  const t = await telegram({ files: true });
  const env = {
    ...f.env,
    TELEGRAM_DIR: t.env.TELEGRAM_DIR,
    TELEGRAM_API_URL: t.env.TELEGRAM_API_URL,
  };
  const publish = () => run({ command: "opendata" }, env);
  const at = (hour: number) => new Date(Date.UTC(2026, 11, 2, hour));

  setSystemTime(at(1));
  f.opendata.documents[DIDIMDOL] = refusal("30");
  await publish();
  expect(t.messages).toHaveLength(1);
  expect(t.messages[0]?.text).toContain("loan-didimdol");
  expect(t.messages[0]?.text).toContain("data-go-kr-refused-30");
  expect(t.messages[0]?.text).toContain("기록 없음");
  const stored = f.wp.data["loan-jeonse"];
  expect(stored).toContain('data-rate="4.44"');

  setSystemTime(at(2));
  f.opendata.documents[DIDIMDOL] = refusal("31");
  f.opendata.documents[JEONSE] = refusal("30");
  await publish();
  expect(t.messages).toHaveLength(2);
  expect(t.messages[1]?.text).toContain("loan-jeonse");
  expect(t.messages[1]?.text).toContain("data-go-kr-refused-30");
  expect(t.messages[1]?.text).toContain("마지막 성공  2026-12-02 10:00:00 KST");
  expect(t.messages[1]?.text).toContain("발생  2026-12-02 11:00:00 KST");
  expect(f.wp.data["loan-jeonse"]).toBe(stored);

  setSystemTime(at(3));
  f.opendata.documents[DIDIMDOL] = didimdol;
  await publish();
  expect(t.messages).toHaveLength(3);
  expect(t.messages[2]?.text).toContain("loan-didimdol");
  expect(t.messages[2]?.text).toContain("복구");

  setSystemTime(at(4));
  f.opendata.documents[JEONSE] = jeonse({ 광주은행: "4.73" });
  await publish();
  await publish();
  expect(t.messages).toHaveLength(4);
  expect(t.messages[3]?.text).toContain("loan-jeonse");
  expect(t.messages[3]?.text).toContain("복구");
  expect(t.messages[3]?.text).toContain("갱신 성공  2026-12-02 13:00:00 KST");
  expect(t.messages[3]?.text).toContain("이전 오류  data-go-kr-refused-30");
  expect(f.wp.data["loan-jeonse"]).toContain('data-rate="4.73"');

  setSystemTime(at(5));
  f.wp.authorized = false;
  const total = await publish().then(
    () => null,
    (error: unknown) => error,
  );
  expect(total).toMatchObject({ code: "opendata-unavailable" });
  expect(t.messages.slice(4)).toHaveLength(4);
  for (const message of t.messages.slice(4)) {
    expect(message.text).toContain("wordpress-auth-failed");
    expect(message.text).toContain("2026-12-02 13:00:00 KST");
  }
});

test("the opendata CLI retries rejected Telegram alerts across runs, even when the block has already recovered", async () => {
  const f = await fixture();
  const response = { files: true, status: 200, ok: false };
  const t = await telegram(response);
  const cli = async () => {
    const child = Bun.spawn([process.execPath, "automation/cli.ts", "opendata"], {
      env: {
        ...process.env,
        ...Object.fromEntries(Object.entries(f.env).map(([key, value]) => [key, String(value)])),
        TELEGRAM_DIR: t.env.TELEGRAM_DIR,
        TELEGRAM_API_URL: t.env.TELEGRAM_API_URL,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exit, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(stdout + stderr).not.toContain("fixture-token");
    return { exit, stderr };
  };
  const forBlock = (block: string) =>
    t.messages.filter(({ text }) => text.includes(block)).map(({ text }) => text);

  f.opendata.documents[DIDIMDOL] = refusal("31");
  f.opendata.documents[JEONSE] = refusal("30");
  const total = await cli();
  expect(total.exit).toBe(1);
  expect(total.stderr).toContain("opendata-unavailable");
  for (const [block, code] of [
    ["housing-schedule", "opendata-empty"],
    ["housing-scores", "opendata-empty"],
    ["loan-didimdol", "data-go-kr-refused-31"],
    ["loan-jeonse", "data-go-kr-refused-30"],
  ] as const) {
    expect(forBlock(block)).toHaveLength(1);
    expect(forBlock(block)[0]).toContain(code);
  }
  expect(f.wp.data).toEqual({});

  response.ok = true;
  f.opendata.documents[JEONSE] = jeonse({ 광주은행: "4.44" });
  expect((await cli()).exit).toBe(0);
  const attempts = forBlock("loan-jeonse");
  expect(attempts).toHaveLength(3);
  expect(attempts[1]).toBe(attempts[0]);
  expect(attempts[2]).toContain("복구");
  expect(forBlock("loan-didimdol")).toHaveLength(2);
  expect(f.wp.data["loan-jeonse"]).toContain('data-rate="4.44"');

  f.opendata.documents[DIDIMDOL] = didimdol;
  response.status = 503;
  expect((await cli()).exit).toBe(0);
  expect(forBlock("loan-didimdol")).toHaveLength(3);
  expect(forBlock("loan-didimdol")[2]).toContain("복구");

  response.status = 200;
  expect((await cli()).exit).toBe(0);
  expect((await cli()).exit).toBe(0);
  const recoveries = forBlock("loan-didimdol");
  expect(recoveries).toHaveLength(4);
  expect(recoveries[3]).toBe(recoveries[2]);
  expect(forBlock("loan-jeonse")).toEqual(attempts);
});
