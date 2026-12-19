import { runInThisContext } from "node:vm";
import { JSDOM } from "jsdom";
import { expect, it } from "vitest";
import { gmailFilterDialogPage } from "../src/tools/appdata/gmail/gmailFilterDialogPage.ts";
import type { FilterDialogCommand } from "../src/tools/appdata/gmail/gmailFilterDialogPage.ts";
import { gmailFilterWatchPage } from "../src/tools/appdata/gmail/gmailFilterWatchPage.ts";
import type { FilterWatchCommand } from "../src/tools/appdata/gmail/gmailFilterWatchPage.ts";

// Realistic Gmail #settings/filters DOM (Czech labels, matching live capture 2026-12-10).
const settingsTable = `<table>
  <tr class="r7" role="listitem">
    <td class="qV">Shody: <span class="qW">from:(bob@example.com)</span></td>
    <td class="qS"><span id=":s9#1320745449323" class="sA" role="link">upravit</span><span id=":sb#1320745449323" class="sA" role="link">smazat</span></td>
  </tr>
  <tr role="listitem"><td class="rG" colspan="3"><span id=":1kb" class="sA" role="link">Vytvořit nový filtr</span><span id=":1kc" class="sA" role="link">Importovat filtry</span></td></tr>
</table>`;

const step1Html = (mode: "create" | "edit", from = "") => `<div class="ZZ" data-step="1">
  <input type="text" class="ZH nr aQa" value="${from}">
  <input type="text" class="ZH nr aQf" value="">
  <input type="text" class="ZH nr aQd" value="">
  <input type="text" class="ZH nr aQb" value="">
  <input type="text" class="ZH nr aP9" value="">
  <div class="aQi"><div class="J-JN-M-I" role="listbox" data-menu="size-op"><div class="J-JN-M-I-Jm" role="option">větší než</div></div></div>
  <div class="aQh"><input type="text" class="nr" value=""></div>
  <div class="aQj"><div class="J-JN-M-I" role="listbox" data-menu="size-unit"><div class="J-JN-M-I-Jm" role="option">MB</div></div></div>
  <div class="bs2"><input type="checkbox" class="bs1"></div>
  <div class="bs0">
    <button class="UywwFc-I" aria-label="Vyzkoušet vyhledávání"></button>
    <button class="mUIrbf-I" aria-label="${mode === "create" ? "Vytvořit filtr" : "Pokračovat"}" ${from ? "" : "disabled"}></button>
  </div>
</div>`;

const step2Html = (precheck: { delete?: boolean; skipInbox?: boolean; label?: string } = {}) => `<div class="ZZ" data-step="2">
  <div class="btl lY"><div>
    <div class="lZ"><input class="btj" type="checkbox" data-name="skipInbox" ${precheck.skipInbox ? "checked" : ""}></div>
    <div class="lZ"><input class="btj" type="checkbox" data-name="markRead"></div>
    <div class="lZ"><input class="btj" type="checkbox" data-name="star"></div>
    <div class="lZ"><input class="btj" type="checkbox" data-name="label" ${precheck.label ? "checked" : ""}>
      <div class="J-JN-M-I ZE" role="listbox" data-menu="labels"><div class="J-JN-M-I-Jm" role="option">${precheck.label ?? "Zvolte štítek..."}</div></div></div>
    <div class="lZ TGq7Ze"><span class="Z0"><input class="btj" type="checkbox" data-name="forward">
      <div class="J-JN-M-I ZE" role="listbox"><div class="J-JN-M-I-Jm" role="option">Zvolte adresu...</div></div></span>
      <button class="l0"></button></div>
    <div class="lZ"><input class="btj" type="checkbox" data-name="delete" ${precheck.delete ? "checked" : ""}></div>
    <div class="lZ"><input class="btj" type="checkbox" data-name="neverSpam"></div>
    <div class="lZ"><input class="btj" type="checkbox" data-name="alwaysImportant"></div>
    <div class="lZ"><input class="btj" type="checkbox" data-name="neverImportant"></div>
    <div class="lZ"><input class="btj" type="checkbox" data-name="template">
      <div class="J-JN-M-I ZE" role="listbox"><div class="J-JN-M-I-Jm" role="option">Vyberte šablonu…</div></div></div>
    <div class="lZ"><input class="btj" type="checkbox" data-name="category">
      <div class="J-JN-M-I ZE IA" role="listbox"><div class="J-JN-M-I-Jm" role="option">Vyberte kategorii...</div></div></div>
  </div></div>
  <div class="btl bti"><button class="UywwFc-I" aria-label="Vytvořit filtr"></button></div>
  <div class="btl ZQ"><input type="checkbox" class="btj" data-name="apply"></div>
</div>`;

const menuOptions: Record<string, string[]> = {
  "size-op": ["větší než", "menší než"],
  "size-unit": ["MB", "KB", "Bajtů"],
  labels: ["Zvolte štítek...", "Nový štítek...", "[0-ToDelete]", "[4-Soukrome]/Notifications", "[5-Lide]"],
};

function dialogFixture(precheck: { delete?: boolean; skipInbox?: boolean; label?: string } = {})
{
  const dom = new JSDOM(settingsTable);
  const { window } = dom;
  const { document } = window;
  window.Element.prototype.checkVisibility = function (this: Element) { return !this.closest("[hidden]") && (this as HTMLElement).style.display !== "none"; };
  const log: string[] = [];
  let submitted = false;

  const openMenu = (listbox: HTMLElement) =>
  {
    document.querySelectorAll("div.J-M").forEach(element => element.remove());
    const name = listbox.getAttribute("data-menu")!;
    const menu = document.createElement("div");
    menu.className = "J-M";
    menu.setAttribute("role", "listbox");
    for (const text of menuOptions[name] ?? [])
    {
      const item = document.createElement("div");
      item.className = "J-N";
      item.setAttribute("role", "option");
      item.textContent = text;
      item.addEventListener("mouseup", () =>
      {
        listbox.querySelector(".J-JN-M-I-Jm")!.textContent = text;
        log.push(`pick:${name}:${text}`);
        menu.remove();
      });
      menu.append(item);
    }
    document.body.append(menu);
  };

  document.addEventListener("input", () =>
  {
    const from = document.querySelector<HTMLInputElement>("div.ZZ input.aQa");
    const next = document.querySelector<HTMLButtonElement>("div.ZZ div.bs0 button.mUIrbf-I");
    if (from && next)
      next.disabled = !from.value.trim();
  });
  document.addEventListener("mousedown", event =>
  {
    const listbox = (event.target as Element).closest<HTMLElement>("div.J-JN-M-I[data-menu]");
    if (listbox)
      openMenu(listbox);
  });
  document.addEventListener("click", event =>
  {
    const target = event.target as HTMLElement;
    if (target.id === ":1kb")
    {
      log.push("open:create");
      document.body.insertAdjacentHTML("beforeend", step1Html("create"));
    }
    else if (target.id === ":s9#1320745449323")
    {
      log.push("open:edit");
      document.body.insertAdjacentHTML("beforeend", step1Html("edit", "bob@example.com"));
    }
    else if (target.closest("div.bs0 button.mUIrbf-I"))
    {
      log.push("next:step2");
      document.querySelector("div.ZZ[data-step='1']")?.remove();
      document.body.insertAdjacentHTML("beforeend", step2Html(precheck));
    }
    else if (event.button === 0 && target.closest("div.btl.bti button.UywwFc-I"))
    {
      submitted = true;
      log.push("submit");
      document.querySelector("div.ZZ[data-step='2']")?.remove();
    }
  });

  const run = (runInThisContext(`((document, window, MouseEvent, Event, HTMLElement, HTMLInputElement, getComputedStyle, CSS) => (${gmailFilterDialogPage.toString()}))`) as
    (...args: unknown[]) => (command: FilterDialogCommand) => Promise<unknown>)(document, window, window.MouseEvent, window.Event, window.HTMLElement, window.HTMLInputElement, window.getComputedStyle, { escape: (value: string) => value });
  return { run, document, window, log, submitted: () => submitted };
}

it("drives the full create dialog including size dropdowns and nested label selection by name", async () =>
{
  const fixture = dialogFixture();
  expect(await fixture.run({ step: "waitReady", filterId: null })).toEqual({ kind: "ready", filterFound: true });
  expect(await fixture.run({ step: "open", filterId: null })).toEqual({ kind: "ok" });
  expect(await fixture.run({
    step: "fillCriteria",
    criteria: { from: "netflix.com", to: "", subject: "Invoice", hasWords: "", doesNotHave: "promo", hasAttachment: true, excludeChats: false,
      size: { amount: "200", operator: "smaller", unitIndex: 1 } },
  })).toEqual({ kind: "ok" });
  expect(fixture.log).toEqual(["open:create", "pick:size-op:menší než", "pick:size-unit:KB", "next:step2"]);

  expect(await fixture.run({
    step: "fillActions",
    actions: { label: "[4-Soukrome]/Notifications", skipInbox: true, markRead: true, star: false, neverSpam: true, neverImportant: false, applyToExisting: true },
  })).toEqual({ kind: "ok" });
  const checked = [...fixture.document.querySelectorAll<HTMLInputElement>("input[type='checkbox']")].filter(box => box.checked).map(box => box.dataset.name);
  expect(checked).toEqual(["skipInbox", "markRead", "label", "neverSpam", "apply"]);

  expect(await fixture.run({ step: "submit" })).toEqual({ kind: "ok", closed: true });
  expect(fixture.submitted()).toBe(true);
  expect(await fixture.run({ step: "userClickWatch", action: "read" })).toEqual({ kind: "waitState", actionsDialogOpen: false, criteriaDialogOpen: false, watching: false,
    trustedClick: null, untrustedClick: null });
});

it("opens edit by filter id and refuses if a forbidden checkbox (delete) is checked", async () =>
{
  const fixture = dialogFixture({ delete: true, skipInbox: true, label: "[5-Lide]" });
  expect(await fixture.run({ step: "waitReady", filterId: "1320745449323" })).toEqual({ kind: "ready", filterFound: true });
  expect(await fixture.run({ step: "open", filterId: "1320745449323" })).toEqual({ kind: "ok" });
  expect(await fixture.run({
    step: "fillCriteria",
    criteria: { from: "bob@example.com OR carol@example.com", to: "", subject: "", hasWords: "", doesNotHave: "", hasAttachment: false, excludeChats: false, size: null },
  })).toEqual({ kind: "ok" });
  expect(await fixture.run({
    step: "fillActions",
    actions: { label: "[5-Lide]", skipInbox: true, markRead: false, star: false, neverSpam: false, neverImportant: false, applyToExisting: false },
  })).toEqual({ kind: "failed", reason: "forbidden_action_checked" });
  expect(fixture.submitted()).toBe(false);
});

it("refuses excludeChats when the dialog has no Don't include chats control", async () =>
{
  const fixture = dialogFixture();
  await fixture.run({ step: "open", filterId: null });
  expect(await fixture.run({
    step: "fillCriteria",
    criteria: { from: "netflix.com", to: "", subject: "", hasWords: "", doesNotHave: "", hasAttachment: false, excludeChats: true, size: null },
  })).toEqual({ kind: "failed", reason: "no_exclude_chats_control" });
});

it("plans and verifies trusted CDP points for criteria, actions, label menu and submit", async () =>
{
  const fixture = dialogFixture({ skipInbox: true, label: "[5-Lide]" });
  fixture.window.HTMLElement.prototype.getBoundingClientRect = () => ({
    left: 100, top: 100, right: 200, bottom: 130, width: 100, height: 30, x: 100, y: 100, toJSON: () => ({}),
  });
  expect(await fixture.run({ step: "openPoint", filterId: "1320745449323" })).toEqual({ kind: "point", x: 150, y: 115 });
  await fixture.run({ step: "open", filterId: "1320745449323" });
  expect(await fixture.run({ step: "waitDialog", which: "criteria", ms: 200 })).toEqual({ kind: "ok" });

  const cCriteria = { from: "bob@example.com OR carol@example.com", to: "", subject: "", hasWords: "", doesNotHave: "", hasAttachment: false, excludeChats: false, size: null };
  expect(await fixture.run({ step: "criteriaPlan", criteria: cCriteria })).toEqual({
    kind: "criteriaPlan",
    fields: [{ name: "from", selector: "input.aQa", value: "bob@example.com OR carol@example.com", clear: true }],
    sizeOperator: null,
    sizeUnit: null,
    clicks: [],
  });
  expect(await fixture.run({ step: "focusCriteriaField", selector: "input.aQa" })).toEqual({ kind: "ok" });
  const fromInput = fixture.document.querySelector<HTMLInputElement>("input.aQa")!;
  fromInput.value = cCriteria.from;
  fromInput.dispatchEvent(new fixture.window.Event("input", { bubbles: true }));
  expect(await fixture.run({ step: "criteriaContinuePoint", criteria: cCriteria })).toEqual({ kind: "point", x: 150, y: 115 });

  fixture.document.querySelector<HTMLButtonElement>("div.bs0 button.mUIrbf-I")!.click();
  expect(await fixture.run({ step: "waitDialog", which: "actions", ms: 200 })).toEqual({ kind: "ok" });

  const wanted = { label: "[4-Soukrome]/Notifications", skipInbox: true, markRead: true, star: false, neverSpam: false, neverImportant: false, applyToExisting: false };
  expect(await fixture.run({ step: "actionPlan", actions: wanted })).toEqual({
    kind: "actionPlan",
    clicks: [{ name: "markRead", x: 150, y: 115 }],
    labelDropdown: { x: 150, y: 115 },
  });
  fixture.document.querySelector<HTMLInputElement>("input[data-name='markRead']")!.click();
  fixture.document.querySelector<HTMLElement>("div.ZE[data-menu='labels']")!.dispatchEvent(new fixture.window.MouseEvent("mousedown", { bubbles: true }));
  expect(await fixture.run({ step: "menuOptionPoint", target: { name: "[4-Soukrome]/Notifications" }, prefix: "label" })).toEqual({ kind: "point", x: 150, y: 115 });
  fixture.document.querySelector<HTMLElement>("div.J-M .J-N:nth-child(4)")!.dispatchEvent(new fixture.window.MouseEvent("mouseup", { bubbles: true }));
  expect(await fixture.run({ step: "verifyActions", actions: wanted })).toEqual({ kind: "ok" });
  expect(await fixture.run({ step: "submitPoint" })).toEqual({ kind: "point", x: 150, y: 115 });
  expect(await fixture.run({ step: "submitButtonInfo" })).toEqual({ kind: "button", label: "Vytvořit filtr" });

  // When creating a new filter with a label (label checkbox initially unchecked), actionPlan ticks label before opening labelDropdown.
  const fresh = dialogFixture();
  fresh.window.HTMLElement.prototype.getBoundingClientRect = () => ({
    left: 100, top: 100, right: 200, bottom: 130, width: 100, height: 30, x: 100, y: 100, toJSON: () => ({}),
  });
  fresh.document.body.insertAdjacentHTML("beforeend", step2Html());
  expect(await fresh.run({ step: "actionPlan", actions: { label: "[4-Soukrome]/Notifications", skipInbox: true, markRead: false, star: false, neverSpam: false, neverImportant: false, applyToExisting: false } })).toEqual({
    kind: "actionPlan",
    clicks: [{ name: "skipInbox", x: 150, y: 115 }, { name: "label", x: 150, y: 115 }],
    labelDropdown: { x: 150, y: 115 },
  });
});

it("watches Gmail's waa, reauth, st/s and i/s save calls through PerformanceResourceTiming without mutating network APIs", () =>
{
  let now = 100;
  const entries: { name: string; startTime: number; responseStatus: number }[] = [
    { name: "https://mail.google.com/sync/u/0/i/s?hl=en", startTime: 50, responseStatus: 200 },
  ];
  const perf = { now: () => now, getEntriesByType: (type: string) => type === "resource" ? entries : [] };
  const win: Record<string, unknown> = {};
  const run = (runInThisContext(`((window, performance) => (${gmailFilterWatchPage.toString()}))`) as
    (...args: unknown[]) => (command: FilterWatchCommand) => unknown[])(win, perf);

  expect(run("start")).toEqual([]);
  now = 150;
  entries.push(
    { name: "https://mail.google.com/mail/u/0/waa", startTime: 105, responseStatus: 200 },
    { name: "https://mail.google.com/mail/u/0/reauthchallenge", startTime: 108, responseStatus: 200 },
    { name: "https://mail.google.com/sync/u/0/st/s?hl=en", startTime: 110, responseStatus: 200 },
    { name: "https://mail.google.com/sync/u/0/i/s?hl=en&c=0", startTime: 130, responseStatus: 200 },
  );
  expect(run("read")).toEqual([
    { kind: "waa", status: 200, elapsedMs: 5 },
    { kind: "reauth", status: 200, elapsedMs: 8 },
    { kind: "abuse", status: 200, elapsedMs: 10 },
    { kind: "sync", status: 200, elapsedMs: 30 },
  ]);
  expect(run("stop")).toEqual([
    { kind: "waa", status: 200, elapsedMs: 5 },
    { kind: "reauth", status: 200, elapsedMs: 8 },
    { kind: "abuse", status: 200, elapsedMs: 10 },
    { kind: "sync", status: 200, elapsedMs: 30 },
  ]);
  expect(win.__browserAgentFilterWatch).toBeUndefined();
});

it("captures save-button clicks in capture phase, survives dialog re-render and distinguishes isTrusted", async () =>
{
  const fixture = dialogFixture();
  fixture.document.body.insertAdjacentHTML("beforeend", step2Html());
  const started = await fixture.run({ step: "userClickWatch", action: "start" });
  expect(started).toEqual({ kind: "waitState", actionsDialogOpen: true, criteriaDialogOpen: false, watching: true, trustedClick: null, untrustedClick: null });

  // Clicking outside the Save button, right-clicking Save, or dragging from outside onto Save must not count.
  fixture.document.querySelector<HTMLInputElement>("input[data-name='skipInbox']")!.click();
  const button = fixture.document.querySelector<HTMLButtonElement>("div.btl.bti button.UywwFc-I")!;
  button.dispatchEvent(new fixture.window.MouseEvent("click", { bubbles: true, button: 2 }));
  fixture.document.body.dispatchEvent(new fixture.window.MouseEvent("pointerdown", { bubbles: true, button: 0 }));
  button.dispatchEvent(new fixture.window.MouseEvent("pointerup", { bubbles: true, button: 0 }));
  expect(await fixture.run({ step: "userClickWatch", action: "read" })).toEqual({
    kind: "waitState", actionsDialogOpen: true, criteriaDialogOpen: false, watching: true, trustedClick: null, untrustedClick: null,
  });

  // Gmail removing and re-rendering the dialog by itself must not record any click, and listeners survive re-render.
  fixture.document.querySelector("div.ZZ[data-step='2']")!.remove();
  expect(await fixture.run({ step: "userClickWatch", action: "read" })).toEqual({
    kind: "waitState", actionsDialogOpen: false, criteriaDialogOpen: false, watching: true, trustedClick: null, untrustedClick: null,
  });
  fixture.document.body.insertAdjacentHTML("beforeend", step2Html());
  expect(await fixture.run({ step: "userClickWatch", action: "ensure" })).toEqual({
    kind: "waitState", actionsDialogOpen: true, criteriaDialogOpen: false, watching: true, trustedClick: null, untrustedClick: null,
  });

  // A synthetic DOM click on the re-rendered Save button has isTrusted:false and stays out of trustedClick.
  const rerenderedButton = fixture.document.querySelector<HTMLButtonElement>("div.btl.bti button.UywwFc-I")!;
  rerenderedButton.dispatchEvent(new fixture.window.MouseEvent("click", { bubbles: true, button: 0 }));
  expect(await fixture.run({ step: "userClickWatch", action: "stop" })).toMatchObject({
    kind: "waitState", watching: false, trustedClick: null, untrustedClick: { type: "click", isTrusted: false },
  });
});
