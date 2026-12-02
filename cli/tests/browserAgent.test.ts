import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import type { Socket } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { protocolVersion } from "../../shared/protocol.ts";
import type { PipeRequest, ProfileInfo } from "../../shared/protocol.ts";
import { endpointDirectory, profileEndpoint } from "../../shared/transport.ts";
import { runCli } from "../browserAgent.ts";
import { requestPipe } from "../pipeClient.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { vi.useRealTimers(); cleanup.splice(0).reverse().forEach(fn => fn()); });

async function fakeProfile(silent = false, version = protocolVersion)
{
  const id = randomUUID();
  const profile: ProfileInfo = { instanceId: id, label: null, agentAccess: true, extensionVersion: "0.1.0", protocolVersion: version,
    tools: [{ id: "fixture.session.read", section: "fixture", group: "session", title: "Fixture session", hosts: [], sensitive: true, enabled: true }] };
  const calls: PipeRequest[] = [];
  const sockets = new Set<Socket>();
  const server = createServer(socket =>
  {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let buffer = "";
    socket.on("data", chunk =>
    {
      buffer += chunk.toString();
      if (!buffer.includes("\n"))
        return;
      const request = JSON.parse(buffer.split("\n")[0]) as PipeRequest;
      calls.push(request);
      if (!silent)
        socket.end(JSON.stringify({ ok: true, profile, ...(request.op === "call" ? { value: [{ name: "fixture", value: "invented-cookie-value" }] } : {}) }) + "\n");
    });
  });
  const pipe = profileEndpoint(id);
  if (process.platform === "darwin")
    mkdirSync(endpointDirectory(), { recursive: true, mode: 0o700 });
  server.listen(pipe);
  await once(server, "listening");
  cleanup.push(() => { sockets.forEach(socket => socket.destroy()); server.close(); });
  return { pipe, profile, calls };
}

it("real CLI refuses sensitive output before call and writes only the requested file", async () =>
{
  const fixture = await fakeProfile();
  const args = ["call", fixture.profile.instanceId, "fixture.session.read"];
  expect(await runCli(args)).toMatchObject({ exitCode: 3, output: { code: "output_required" } });
  expect(fixture.calls.filter(request => request.op === "call")).toHaveLength(0);
  const base = fileURLToPath(new URL("../../../.aidocs/temp/", import.meta.url));
  mkdirSync(base, { recursive: true });
  const directory = mkdtempSync(join(base, "browser-agent-cli-"));
  const out = join(directory, "output.json");
  cleanup.push(() => { rmSync(out, { force: true }); rmdirSync(directory); });
  const child = spawn(process.execPath, [fileURLToPath(new URL("../browserAgent.ts", import.meta.url)), ...args, "--out", out]);
  cleanup.push(() => child.kill());
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => stdout += chunk.toString());
  child.stderr.on("data", (chunk: Buffer) => stderr += chunk.toString());
  expect((await once(child, "exit"))[0]).toBe(0);
  expect(JSON.parse(stdout)).toMatchObject({ ok: true, wrote: out });
  expect(stdout + stderr).not.toContain("invented-cookie-value");
  expect(JSON.parse(readFileSync(out, "utf8"))).toEqual([{ name: "fixture", value: "invented-cookie-value" }]);
  expect(fixture.calls.filter(request => request.op === "call")).toEqual([{ op: "call", protocolVersion, tool: "fixture.session.read", caller: "cli" }]);
});

it("list omits an unresponsive pipe after three seconds and retains live unlabeled profiles", async () =>
{
  const live = await fakeProfile();
  const silent = await fakeProfile(true);
  const result = await runCli(["list"]);
  expect(result.exitCode).toBe(0);
  expect(result.output).toEqual(expect.arrayContaining([live.profile]));
  expect(result.output).not.toEqual(expect.arrayContaining([silent.profile]));
  // A real `list` elsewhere on the PC (an agent, another test run) also describes every pipe, so the count is not ours alone.
  expect(silent.calls).toContainEqual({ op: "describe", protocolVersion });
  expect(silent.calls.every(request => request.op === "describe")).toBe(true);
});

it("protocol skew is refused before a tool call", async () =>
{
  const fixture = await fakeProfile(false, 99);
  expect(await requestPipe(fixture.pipe, { op: "describe", protocolVersion })).toMatchObject({ code: "protocol_mismatch" });
  expect(fixture.calls.every(request => request.op === "describe")).toBe(true);
});

it("version 1 peers are refused before a tool call", async () =>
{
  const fixture = await fakeProfile(false, 1);
  expect(await requestPipe(fixture.pipe, { op: "describe", protocolVersion })).toMatchObject({ code: "protocol_mismatch" });
  expect(fixture.calls.every(request => request.op === "describe")).toBe(true);
});

it("passes JSON object arguments through the real pipe and returns a compact profile without tools", async () =>
{
  const fixture = await fakeProfile();
  fixture.profile.tools[0].sensitive = false;
  const result = await runCli(["call", fixture.profile.instanceId, "fixture.session.read", "--args", "{\"a\":1}"]);
  expect(result).toMatchObject({ exitCode: 0, output: { ok: true, profile: { instanceId: fixture.profile.instanceId, label: null, extensionVersion: "0.1.0" } } });
  expect((result.output as { profile: Record<string, unknown> }).profile).not.toHaveProperty("tools");
  expect(fixture.calls.filter(request => request.op === "call"))
    .toEqual([{ op: "call", protocolVersion, tool: "fixture.session.read", caller: "cli", args: { a: 1 } }]);
});

it("decodes image dataUrl directly to binary when --out ends with .jpg or .png, omitting dataUrl from stdout", async () =>
{
  const id = randomUUID();
  const profile: ProfileInfo = { instanceId: id, label: null, agentAccess: true, extensionVersion: "0.7.0", protocolVersion,
    tools: [{ id: "page.capture", section: "page", group: "control", title: "Capture", hosts: [], sensitive: true, enabled: true }] };
  const rawBytes = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const dataUrl = `data:image/jpeg;base64,${rawBytes.toString("base64")}`;
  const sockets = new Set<Socket>();
  const server = createServer(socket =>
  {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let buffer = "";
    socket.on("data", chunk =>
    {
      buffer += chunk.toString();
      if (!buffer.includes("\n"))
        return;
      const request = JSON.parse(buffer.split("\n")[0]) as PipeRequest;
      socket.end(JSON.stringify({ ok: true, profile, ...(request.op === "call"
        ? { value: { status: "captured", tabId: 7, mimeType: "image/jpeg", dataUrl, viewport: { width: 1000, height: 500 }, scale: 1 } } : {}) }) + "\n");
    });
  });
  const pipe = profileEndpoint(id);
  if (process.platform === "darwin")
    mkdirSync(endpointDirectory(), { recursive: true, mode: 0o700 });
  server.listen(pipe);
  await once(server, "listening");
  cleanup.push(() => { sockets.forEach(socket => socket.destroy()); server.close(); });
  const base = fileURLToPath(new URL("../../../.aidocs/temp/", import.meta.url));
  mkdirSync(base, { recursive: true });
  const directory = mkdtempSync(join(base, "browser-agent-img-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const jpg = join(directory, "shot.jpg");
  const result = await runCli(["call", id, "page.capture", "--out", jpg]);
  expect(result).toMatchObject({ exitCode: 0, output: { ok: true, wrote: jpg, value: { status: "captured", tabId: 7, mimeType: "image/jpeg", viewport: { width: 1000, height: 500 }, scale: 1 } } });
  expect(JSON.stringify(result.output)).not.toContain("dataUrl");
  expect(readFileSync(jpg).equals(rawBytes)).toBe(true);
  const wrong = join(directory, "shot.png");
  expect(await runCli(["call", id, "page.capture", "--out", wrong])).toMatchObject({ exitCode: 3, output: { code: "tool_args_invalid" } });
});

it("sends each --file by name and base64 content; a missing file exits 2 before discovery", async () =>
{
  const fixture = await fakeProfile();
  fixture.profile.tools[0].sensitive = false;
  const base = fileURLToPath(new URL("../../../.aidocs/temp/", import.meta.url));
  mkdirSync(base, { recursive: true });
  const directory = mkdtempSync(join(base, "browser-agent-cli-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, "a.txt"), "příloha");
  writeFileSync(join(directory, "b.bin"), Buffer.from([0, 255]));
  const call = ["call", fixture.profile.instanceId, "fixture.session.read"];
  expect(await runCli([...call, "--file", join(directory, "a.txt"), "--file", join(directory, "b.bin")])).toMatchObject({ exitCode: 0 });
  expect(fixture.calls.filter(request => request.op === "call")).toEqual([{ op: "call", protocolVersion, tool: "fixture.session.read", caller: "cli",
    files: [{ name: "a.txt", data: Buffer.from("příloha").toString("base64") }, { name: "b.bin", data: "AP8=" }] }]);
  const calls = fixture.calls.length;
  expect(await runCli([...call, "--file", join(directory, "missing.pdf")])).toMatchObject({ exitCode: 2, output: { message: expect.stringContaining("missing.pdf") as unknown } });
  expect(await runCli([...call, "--file", directory])).toMatchObject({ exitCode: 2 });
  expect(fixture.calls).toHaveLength(calls);
});

it.each(["[1]", "not json", "null", "true", "1", "\"text\""])("refuses invalid arguments %s before discovery", async args =>
{
  const fixture = await fakeProfile();
  expect(await runCli(["call", fixture.profile.instanceId, "fixture.session.read", "--args", args]))
    .toMatchObject({ exitCode: 2, output: { code: "usage", message: expect.stringContaining("--args") as unknown } });
  expect(fixture.calls).toEqual([]);
});

it("duplicate labels refuse the call and identify both instances", async () =>
{
  const a = await fakeProfile();
  const b = await fakeProfile();
  const label = `fixture-${randomUUID()}`;
  a.profile.label = label;
  b.profile.label = label.toUpperCase();
  const result = await runCli(["call", label, "fixture.session.read", "--out", "unused.json"]);
  expect(result).toMatchObject({ exitCode: 3, output: { code: "profile_ambiguous" } });
  expect(JSON.stringify(result.output)).toContain(a.profile.instanceId);
  expect(JSON.stringify(result.output)).toContain(b.profile.instanceId);
  expect([...a.calls, ...b.calls].every(request => request.op === "describe")).toBe(true);
});

it("invalid CLI grammar exits 2 before discovery", async () =>
{
  for (const argv of [[], ["unknown"], ["list", "extra"], ["call"], ["call", "work", "tool", "--out"], ["call", "work", "tool", "--bad", "x"]])
    expect(await runCli(argv)).toMatchObject({ exitCode: 2, output: { code: "usage" } });
});

it("writes response.file binary bytes (> 1 MiB) directly to --out, prints metadata only, and writes nothing on refusal", async () =>
{
  const id = randomUUID();
  const profile: ProfileInfo = { instanceId: id, label: null, agentAccess: true, extensionVersion: "0.8.0", protocolVersion,
    tools: [{ id: "page.download", section: "page", group: "control", title: "Download a file from an approved site (file only)", hosts: [], sensitive: true, enabled: true }] };
  const payload = Buffer.alloc(1_200_005);
  for (let i = 0; i < payload.length; i++)
    payload[i] = (i * 17 + 3) & 0xff;
  let mode: "ok" | "too_large" = "ok";
  const sockets = new Set<Socket>();
  const server = createServer(socket =>
  {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let buffer = "";
    socket.on("data", chunk =>
    {
      buffer += chunk.toString();
      if (!buffer.includes("\n"))
        return;
      const request = JSON.parse(buffer.split("\n")[0]) as PipeRequest;
      if (request.op === "describe")
        socket.end(JSON.stringify({ ok: true, profile }) + "\n");
      else if (mode === "too_large")
        socket.end(JSON.stringify({ ok: false, code: "result_too_large", message: "The file exceeds the 25 MB download limit and was not written." }) + "\n");
      else
        socket.end(JSON.stringify({
          ok: true,
          profile,
          value: { url: "https://docs.example/a.docx", finalUrl: "https://docs.example/a.docx", status: 200,
            mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", fileName: "a.docx", bytes: payload.length },
          file: { data: payload.toString("base64") },
        }) + "\n");
    });
  });
  const pipe = profileEndpoint(id);
  if (process.platform === "darwin")
    mkdirSync(endpointDirectory(), { recursive: true, mode: 0o700 });
  server.listen(pipe);
  await once(server, "listening");
  cleanup.push(() => { sockets.forEach(socket => socket.destroy()); server.close(); });

  // Without --out, CLI refuses with output_required before sending a call.
  expect(await runCli(["call", id, "page.download", "--args", "{\"tabId\":7,\"url\":\"https://docs.example/a.docx\"}"]))
    .toMatchObject({ exitCode: 3, output: { code: "output_required" } });

  const base = fileURLToPath(new URL("../../../.aidocs/temp/", import.meta.url));
  mkdirSync(base, { recursive: true });
  const directory = mkdtempSync(join(base, "browser-agent-dl-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));

  const out = join(directory, "report.docx");
  const ok = await runCli(["call", id, "page.download", "--args", "{\"tabId\":7,\"url\":\"https://docs.example/a.docx\"}", "--out", out]);
  expect(ok).toMatchObject({
    exitCode: 0,
    output: {
      ok: true,
      wrote: out,
      value: {
        url: "https://docs.example/a.docx",
        finalUrl: "https://docs.example/a.docx",
        status: 200,
        mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        fileName: "a.docx",
        bytes: payload.length,
      },
    },
  });
  expect(ok.output).not.toHaveProperty("file");
  expect(JSON.stringify(ok.output)).not.toContain(payload.toString("base64").slice(0, 32));
  expect(readFileSync(out).equals(payload)).toBe(true);

  mode = "too_large";
  const missingOut = join(directory, "too-big.docx");
  const refused = await runCli(["call", id, "page.download", "--args", "{\"tabId\":7,\"url\":\"https://docs.example/huge.docx\"}", "--out", missingOut]);
  expect(refused).toMatchObject({ exitCode: 3, output: { code: "result_too_large" } });
  expect(existsSync(missingOut)).toBe(false);
});
