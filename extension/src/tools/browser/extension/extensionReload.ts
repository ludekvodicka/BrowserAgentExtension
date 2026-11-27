import { isRecord } from "../../../../../shared/protocol.ts";
import type { BrowserTool } from "../../browserTool.ts";

// The answer must leave through the native port before the reload closes it.
const answerDelayMs = 500;

export const extensionReload: BrowserTool = {
  id: "browser.extension.reload",
  section: "browser",
  group: "extension",
  title: "Reload Browser Agent after a new build",
  hosts: [],
  sensitive: false,
  async run(args) {
    if (args !== undefined && (!isRecord(args) || Object.keys(args).length))
      return { ok: false, code: "tool_args_invalid", message: "browser.extension.reload takes no arguments." };
    const { version } = chrome.runtime.getManifest();
    setTimeout(() => chrome.runtime.reload(), answerDelayMs);
    return { ok: true, value: { status: "reloading", version } };
  },
};
