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
import { collectTabs, runCli } from "../browserAgent.ts";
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

async function serve(tools: ProfileInfo["tools"], reply: (request: Extract<PipeRequest, { op: "call" }>) => unknown, agentAccess = true)
{
  const profile: ProfileInfo = { instanceId: randomUUID(), label: null, agentAccess, extensionVersion: "0.9.0", protocolVersion, tools };
  const calls: Extract<PipeRequest, { op: "call" }>[] = [];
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
      else
      {
        calls.push(request);
        socket.end(JSON.stringify(reply(request)) + "\n");
      }
    });
  });
  const pipe = profileEndpoint(profile.instanceId);
  if (process.platform === "darwin")
    mkdirSync(endpointDirectory(), { recursive: true, mode: 0o700 });
  server.listen(pipe);
  await once(server, "listening");
  cleanup.push(() => { sockets.forEach(socket => socket.destroy()); server.close(); });
  return { pipe, profile, calls };
}

const tool = (id: string, enabled = true) => ({ id, section: "page", group: "control", title: id, hosts: [], sensitive: false, enabled });

async function runProcess(args: string[], stdin?: string)
{
  const child = spawn(process.execPath, [fileURLToPath(new URL("../browserAgent.ts", import.meta.url)), ...args]);
  cleanup.push(() => child.kill());
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => stdout += chunk.toString("utf8"));
  child.stderr.on("data", (chunk: Buffer) => stderr += chunk.toString("utf8"));
  child.stdin.end(stdin);
  const [exitCode] = await once(child, "exit") as [number];
  return { exitCode, stdout, stderr };
}

it("a refusal and a usage error also print one code: message line on stderr; success prints nothing there", async () =>
{
  const fixture = await fakeProfile();
  const refused = await runProcess(["call", fixture.profile.instanceId, "fixture.session.read"]);
  expect(refused.exitCode).toBe(3);
  expect(JSON.parse(refused.stdout)).toMatchObject({ ok: false, code: "output_required" });
  expect(refused.stderr).toMatch(/^output_required: .*requires --out <file>.*\n$/);
  expect(refused.stderr.trim().split("\n")).toHaveLength(1);
  const usage = await runProcess(["call", fixture.profile.instanceId]);
  expect(usage.exitCode).toBe(2);
  expect(usage.stderr).toMatch(/^usage: browser-agent register/);
  const ok = await runProcess(["list"]);
  expect(ok).toMatchObject({ exitCode: 0, stderr: "" });
});

it("takes tool arguments from --args-file or stdin with line breaks and diacritics; a conflict or unreadable source exits 2", async () =>
{
  const fixture = await serve([tool("fixture.echo")], request => ({ ok: true, profile: fixture.profile, value: request.args }));
  const base = fileURLToPath(new URL("../../../.aidocs/temp/", import.meta.url));
  mkdirSync(base, { recursive: true });
  const directory = mkdtempSync(join(base, "browser-agent-args-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const args = { subject: "Žluťoučký kůň", body: "První řádek\nDruhý řádek \"v uvozovkách\"" };
  const file = join(directory, "args.json");
  writeFileSync(file, "﻿" + JSON.stringify(args), "utf8");
  const call = ["call", fixture.profile.instanceId, "fixture.echo"];
  expect(await runCli([...call, "--args-file", file])).toMatchObject({ exitCode: 0, output: { ok: true, value: args } });
  const piped = await runProcess([...call, "--args", "-"], JSON.stringify(args, null, 2));
  expect(piped.exitCode).toBe(0);
  expect(JSON.parse(piped.stdout)).toMatchObject({ ok: true, value: args });
  expect(fixture.calls.map(request => request.args)).toEqual([args, args]);
  expect(await runCli([...call, "--args-file", file, "--args", "{}"])).toMatchObject({ exitCode: 2, output: { code: "usage", message: expect.stringContaining("once") as unknown } });
  expect(await runCli([...call, "--args-file", join(directory, "missing.json")])).toMatchObject({ exitCode: 2, output: { message: expect.stringContaining("missing.json") as unknown } });
  writeFileSync(file, "[1]");
  expect(await runCli([...call, "--args-file", file])).toMatchObject({ exitCode: 2, output: { code: "usage" } });
  const badStdin = await runProcess([...call, "--args", "-"], "not json");
  expect(badStdin.exitCode).toBe(2);
  expect(fixture.calls).toHaveLength(2);
});

it("wait-access polls until the approval, stops on a final status and times out while pending", async () =>
{
  let statuses = ["pending_approval", "approved"];
  const fixture = await serve([tool("page.accessStatus"), tool("debug.requestAccess")], request =>
    ({ ok: true, profile: fixture.profile, value: { status: statuses.length > 1 ? statuses.shift() : statuses[0],
      ...(request.tool === "page.accessStatus" ? { origin: "https://support.example" } : {}) } }));
  const id = fixture.profile.instanceId;
  expect(await runCli(["wait-access", id, "--url", "https://support.example/a", "--timeout", "2"]))
    .toMatchObject({ exitCode: 0, output: { ok: true, value: { status: "approved", origin: "https://support.example" } } });
  expect(fixture.calls.map(request => [request.tool, request.args]))
    .toEqual([["page.accessStatus", { url: "https://support.example/a" }], ["page.accessStatus", { url: "https://support.example/a" }]]);
  statuses = ["denied"];
  expect(await runCli(["wait-access", id, "--debug", "Find why the meeting tab is missing"]))
    .toMatchObject({ exitCode: 3, output: { ok: false, code: "access_not_granted", status: "denied" } });
  expect(fixture.calls.at(-1)).toMatchObject({ tool: "debug.requestAccess", args: { reason: "Find why the meeting tab is missing" } });
  statuses = ["pending_approval"];
  const started = Date.now();
  expect(await runCli(["wait-access", id, "--url", "https://support.example", "--timeout", "1"]))
    .toMatchObject({ exitCode: 3, output: { ok: false, code: "wait_timeout", status: "pending_approval" } });
  expect(Date.now() - started).toBeGreaterThanOrEqual(900);
  for (const argv of [["wait-access", id], ["wait-access", id, "--url", "u", "--debug", "r"], ["wait-access", id, "--url", "u", "--timeout", "0"],
    ["wait-access", id, "--url", "u", "--timeout", "1801"], ["wait-access", "--url", "u"], ["tabs", "--bad", "x"], ["tabs", "--url"]])
    expect(await runCli(argv)).toMatchObject({ exitCode: 2, output: { code: "usage" } });
});

it("tabs lists page tabs of every profile, filtered by URL, and calls no profile whose access or switch is off", async () =>
{
  const tabs = [{ tabId: 1, url: "https://Support.example/ticket/7", title: "Ticket" }, { tabId: 2, url: "https://mail.example/", title: "Mail" }];
  const refuse = () => ({ ok: false, code: "extension_error", message: "This profile must not be called." });
  const on = await serve([tool("page.tabs")], () => ({ ok: true, profile: on.profile, value: { tabs } }));
  const off = await serve([tool("page.tabs", false)], refuse);
  const closed = await serve([tool("page.tabs")], refuse, false);
  const old = await serve([], refuse);
  const denied = await serve([tool("page.tabs")], () => ({ ok: false, code: "permission_missing", message: "fixture: no grant" }));
  const profiles = [on, off, closed, old, denied].map(({ pipe, profile }) => ({ pipe, profile }));
  const summary = (profile: ProfileInfo) => ({ instanceId: profile.instanceId, label: null, extensionVersion: "0.9.0" });
  expect(await collectTabs(profiles, "support.EXAMPLE", "claude")).toEqual([
    { profile: summary(on.profile), tabs: [tabs[0]] },
    { profile: summary(off.profile), code: "tool_denied", message: "page.tabs is off in this profile." },
    { profile: summary(closed.profile), code: "access_off", message: "Agent access is off in this profile." },
    { profile: summary(old.profile), code: "tool_unknown", message: "This extension build has no page.tabs." },
    { profile: summary(denied.profile), code: "permission_missing", message: "fixture: no grant" },
  ]);
  expect(await collectTabs([profiles[0]], undefined, "claude")).toEqual([{ profile: summary(on.profile), tabs }]);
  expect(on.calls).toEqual([{ op: "call", protocolVersion, tool: "page.tabs", caller: "claude" }, { op: "call", protocolVersion, tool: "page.tabs", caller: "claude" }]);
  expect([...off.calls, ...closed.calls, ...old.calls]).toEqual([]);
});

it("forwards --timeout and tool maxTimeoutSeconds as timeoutMs on call", async () =>
{
  const fixture = await serve([{ ...tool("fixture.wait"), maxTimeoutSeconds: 620 }, tool("fixture.fast")],
    request => ({ ok: true, profile: fixture.profile, value: { timeoutMs: request.timeoutMs ?? null } }));
  const id = fixture.profile.instanceId;
  expect(await runCli(["call", id, "fixture.wait"])).toMatchObject({ exitCode: 0, output: { ok: true, value: { timeoutMs: 620_000 } } });
  expect(await runCli(["call", id, "fixture.fast", "--timeout", "120"])).toMatchObject({ exitCode: 0, output: { ok: true, value: { timeoutMs: 140_000 } } });
  expect(await runCli(["call", id, "fixture.fast"])).toMatchObject({ exitCode: 0, output: { ok: true, value: { timeoutMs: null } } });
  expect(await runCli(["call", id, "fixture.fast", "--timeout", "0"])).toMatchObject({ exitCode: 2, output: { code: "usage" } });
  expect(await runCli(["call", id, "fixture.fast", "--timeout", "601"])).toMatchObject({ exitCode: 2, output: { code: "usage" } });
});
