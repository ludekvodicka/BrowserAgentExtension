import { afterEach, expect, it, vi } from "vitest";
import { extensionReload } from "../src/tools/browser/extension/extensionReload.ts";

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it("answers with the running version first and reloads the extension after the answer left", async () => {
  vi.useFakeTimers();
  const reload = vi.fn();
  vi.stubGlobal("chrome", { runtime: { getManifest: () => ({ version: "0.7.0" }), reload } });
  expect(await extensionReload.run(undefined)).toEqual({ ok: true, value: { status: "reloading", version: "0.7.0" } });
  expect(reload).not.toHaveBeenCalled();
  vi.advanceTimersByTime(500);
  expect(reload).toHaveBeenCalledOnce();
  expect(await extensionReload.run({ force: true })).toMatchObject({ ok: false, code: "tool_args_invalid" });
});
