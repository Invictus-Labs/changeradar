import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * AC-13 durability proof (scripts/durability-proof-pg17.mjs): the script is AUTHORED here and EXECUTED by the QA runner
 * when Docker is free. These are the dry-run checks that need no Docker: the plan, the usage error, and the rule that a
 * machine without Docker reports SKIPPED-no-docker (exit 3) and can never pass.
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const script = join(root, "scripts", "durability-proof-pg17.mjs");
const run = (args: string[], env: NodeJS.ProcessEnv) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env, timeout: 30_000 });

describe("scripts/durability-proof-pg17.mjs (dry run, no Docker needed)", () => {
  it("--plan prints the ten steps and exits 0 without touching anything", () => {
    const res = run(["--plan"], { PATH: "" });
    expect(res.status, res.stderr).toBe(0);
    const plan = JSON.parse(res.stdout) as { image: string; steps: string[] };
    expect(plan.image).toBe("postgres:17-alpine");
    expect(plan.steps).toHaveLength(10);
    expect(plan.steps.join("\n")).toMatch(/kill -9/);
    expect(plan.steps.join("\n")).toMatch(/endpoint hit exactly once/);
    expect(plan.steps.join("\n")).toMatch(/restart PostgreSQL \(stop\/start same container\)/);
    expect(plan.steps.join("\n")).toMatch(/pg_dump/);
  });

  it("without Docker it says SKIPPED-no-docker and exits 3, never 0", () => {
    const res = run([], { PATH: "" });
    expect(res.status).toBe(3);
    expect(res.stdout).toContain("SKIPPED-no-docker");
    expect(res.stdout).not.toMatch(/PASS/);
  });

  it("an unknown argument is a usage error (64)", () => {
    const res = run(["--everything"], { PATH: "" });
    expect(res.status).toBe(64);
  });

  it("the quality gate runs it only when Docker exists and reports the skip by name, and an npm script exists", () => {
    const gate = readFileSync(join(root, "scripts", "verify-quality.sh"), "utf8");
    expect(gate).toMatch(/durability-pg17/);
    expect(gate).toMatch(/SKIPPED-no-docker/);
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(pkg.scripts["durability:pg17"]).toBe("node scripts/durability-proof-pg17.mjs");
  });

  it("the script touches only what it created: one generated container name, removed by exact name", () => {
    const text = readFileSync(script, "utf8");
    expect(text).toMatch(/const container = `changeradar-durability-\$\{suffix\}`/);
    expect(text).toMatch(/\["rm", "-f", container\]/);
    expect(text).not.toMatch(/docker["'], \["(?:kill|stop|rm)["'],[^\]]*\$\(/);
    // Published on loopback only, on a port chosen BEFORE the container exists so it is the same after stop/start.
    expect(text).toMatch(/const pgPort = await freePort\(\)/);
    expect(text).toMatch(/"-p", `127\.0\.0\.1:\$\{pgPort\}:5432`/);
    expect(text).not.toMatch(/"-p", "127\.0\.0\.1::5432"/);
  });

  it("the same container survives a controlled stop and start (bounded commands, no --rm, removed by exact name)", () => {
    const text = readFileSync(script, "utf8");
    expect(text).toMatch(/execFileSync\("docker", \["run", "-d", "--name", container,/);
    expect(text).not.toMatch(/"run", "-d", "--rm"/);
    expect(text).toMatch(/\["rm", "-f", container\]/);
    expect(text).toMatch(/execFileSync\("docker", \["stop", "-t", "2", container\], \{ stdio: "ignore", timeout: 30_000 \}\)/);
    expect(text).toMatch(/execFileSync\("docker", \["start", container\], \{ stdio: "ignore", timeout: 30_000 \}\)/);
    expect(text).not.toMatch(/execFileSync\("docker", \["restart"/);
    expect(text).toMatch(/execFileSync\("docker", \["container", "inspect", "--format", "\{\{\.Id\}\} \{\{\.State\.Status\}\}", container\], \{ encoding: "utf8", timeout: 10_000 \}\)/);
    expect(text).toMatch(/expect\(\/\^\[a-f0-9\]\{64\}\$\/\.test\(id\)/);
    const beforeStop = text.indexOf("const beforeStop = inspectContainer();");
    const stop = text.indexOf('"stop", "-t", "2", container');
    const stopped = text.indexOf("const stopped = inspectContainer();");
    const down = text.indexOf('const down = await health("ready")');
    const start = text.indexOf('"start", container');
    const restarted = text.indexOf("const restarted = inspectContainer();");
    const port = text.indexOf("const restartedPort");
    const order = [beforeStop, stop, stopped, down, start, restarted, port];
    expect(order.every((i) => i > 0)).toBe(true);
    expect(order).toEqual(order.slice().sort((a, b) => a - b));
    expect(text.slice(beforeStop, stop)).toMatch(/expect\(beforeStop\.state === "running"/);
    expect(text.slice(stopped, down)).toMatch(/expect\(stopped\.id === beforeStop\.id && stopped\.state === "exited"/);
    expect(text.slice(restarted, port)).toMatch(/expect\(restarted\.id === beforeStop\.id && restarted\.state === "running"/);
  });

  it("requires a real database-unavailable 503 and live 200 while PostgreSQL is stopped, with both processes still alive", () => {
    const text = readFileSync(script, "utf8");
    const stop = text.indexOf('"stop", "-t", "2", container');
    const start = text.indexOf('"start", container');
    expect(stop).toBeGreaterThan(0);
    expect(start).toBeGreaterThan(stop);
    expect(text).toMatch(/fetch\(`http:\/\/127\.0\.0\.1:\$\{apiPortA\}\/api\/v1\/health\/\$\{endpoint\}`, \{ signal: AbortSignal\.timeout\(15_000\) \}\)/);
    expect(text).toMatch(/retryAfter: res\.headers\.get\("retry-after"\)/);
    expect(text.slice(0, stop)).toMatch(/const before = await health\("ready"\);\s*expect\(before\.status === 200 && before\.json\?\.status === "ready"/);
    const stopped = text.slice(stop, start);
    expect(stopped).toMatch(/await until\("503 NOT_READY \(database_unavailable\) while PostgreSQL is stopped"/);
    expect(stopped).toMatch(/const down = await health\("ready"\);\s*expect\(down\.status === 503 && down\.json\?\.error\?\.code === "NOT_READY" && down\.json\?\.error\?\.message === "Service is not ready \(database_unavailable\)"/);
    expect(stopped).toMatch(/expect\(down\.retryAfter === "5"/);
    expect(stopped).toMatch(/const live = await health\("live"\);\s*expect\(live\.status === 200 && live\.json\?\.status === "ok"/);
    expect(stopped).toMatch(/expect\(serverA\.exitCode === null && serverA\.signalCode === null/);
    expect(stopped).toMatch(/expect\(workerA\.exitCode === null && workerA\.signalCode === null/);
  });

  it("counts five fresh consecutive ready 200s after the start, resetting the count on any failed request or answer", () => {
    const text = readFileSync(script, "utf8");
    const start = text.indexOf('"start", container');
    const count = text.indexOf("let consecutiveReady = 0;");
    const port = text.indexOf("const restartedPort");
    expect(start).toBeGreaterThan(0);
    expect(count).toBeGreaterThan(start);
    expect(port).toBeGreaterThan(count);
    const recovery = text.slice(count, port);
    expect(recovery).toMatch(/await until\("five consecutive ready answers after the start"/);
    expect(recovery).toMatch(/const ready = await health\("ready"\);\s*expect\(ready\.status === 200 && ready\.json\?\.status === "ready"[^;]+;\s*consecutiveReady \+= 1;/);
    expect(recovery).toMatch(/catch \(error\) \{\s*consecutiveReady = 0;\s*throw error;\s*\}/);
    expect(recovery).toMatch(/return consecutiveReady === 5;/);
    expect(text.slice(port, text.indexOf("const afterRestart"))).toMatch(/expect\(restartedPort === pgPort/);
    expect(text.slice(port, text.indexOf("const afterRestart"))).toMatch(/expect\(serverA\.exitCode === null && serverA\.signalCode === null/);
    expect(text.slice(port, text.indexOf("const afterRestart"))).toMatch(/expect\(workerA\.exitCode === null && workerA\.signalCode === null/);
  });

  it("the password never goes on a command line: it reaches the container through a private env file", () => {
    const text = readFileSync(script, "utf8");
    expect(text).toMatch(/"--env-file", envFile/);
    expect(text).toMatch(/writeFileSync\(envFile, `POSTGRES_PASSWORD=\$\{pgPassword\}[^`]*`, \{ mode: 0o600 \}\)/);
    expect(text).not.toMatch(/"-e", `POSTGRES_PASSWORD=/);
  });

  it("an interrupted run cleans up once: SIGINT and SIGTERM handlers, idempotent cleanup, the env file removed, a paused worker resumed before it is killed", () => {
    const text = readFileSync(script, "utf8");
    expect(text).toMatch(/\[\["SIGINT", 130\], \["SIGTERM", 143\]\]/);
    expect(text).toMatch(/process\.on\(signal, \(\) => \{[\s\S]*?cleanup\(\)\.finally\(\(\) => process\.exit\(code\)\)/);
    expect(text).toMatch(/const cleanup = \(\) => \(cleanupPromise \?\?= cleanupBody\(\)\)/);
    expect(text).toMatch(/if \(workerPaused\) child\.kill\("SIGCONT"\);\s*child\.kill\("SIGKILL"\)/);
    expect(text).toMatch(/rmSync\(join\(work, "postgres\.env"\), \{ force: true \}\)/);
    expect(text).toMatch(/finally \{\s*await cleanup\(\);/);
  });

  it("the restart step proves work in flight: the worker is paused, the run is read as QUEUED before and after the restart, then the worker is resumed", () => {
    const text = readFileSync(script, "utf8");
    const before = text.indexOf('process.kill(workerA.pid, "SIGSTOP")');
    const request = text.indexOf("runQueued = requested.json.id");
    const queuedBefore = text.indexOf("beforeRestart === \"QUEUED\"");
    const stop = text.indexOf('"stop", "-t", "2", container');
    const start = text.indexOf('"start", container');
    const queuedAfter = text.indexOf("afterRestart === \"QUEUED\"");
    const resume = text.indexOf('process.kill(workerA.pid, "SIGCONT")');
    const order = [before, request, queuedBefore, stop, start, queuedAfter, resume];
    expect(order.every((i) => i > 0)).toBe(true);
    expect(order).toEqual(order.slice().sort((a, b) => a - b));
    expect(text).toMatch(/the worker died instead of recovering from the PostgreSQL restart/);
  });
});
