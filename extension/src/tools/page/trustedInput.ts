// CDP Input events for page.input. The browser marks them trusted, unlike events a page script dispatches.

export type KeyEvent = { type: "rawKeyDown" | "keyDown" | "keyUp"; modifiers: number; key: string; code: string;
  windowsVirtualKeyCode?: number; text?: string; unmodifiedText?: string; commands?: string[] };
export type Platform = "mac" | "other";

const modifierKeys = { Alt: { bit: 1, code: "AltLeft", keyCode: 18 }, Control: { bit: 2, code: "ControlLeft", keyCode: 17 },
  Meta: { bit: 4, code: "MetaLeft", keyCode: 91 }, Shift: { bit: 8, code: "ShiftLeft", keyCode: 16 } } as const;
type Modifier = keyof typeof modifierKeys;

const namedKeys: Record<string, { code: string; keyCode: number; text?: string }> = {
  Enter: { code: "Enter", keyCode: 13, text: "\r" }, Tab: { code: "Tab", keyCode: 9 }, Escape: { code: "Escape", keyCode: 27 },
  Backspace: { code: "Backspace", keyCode: 8 }, Delete: { code: "Delete", keyCode: 46 }, Insert: { code: "Insert", keyCode: 45 },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37 }, ArrowUp: { code: "ArrowUp", keyCode: 38 }, ArrowRight: { code: "ArrowRight", keyCode: 39 },
  ArrowDown: { code: "ArrowDown", keyCode: 40 }, Home: { code: "Home", keyCode: 36 }, End: { code: "End", keyCode: 35 },
  PageUp: { code: "PageUp", keyCode: 33 }, PageDown: { code: "PageDown", keyCode: 34 }, Space: { code: "Space", keyCode: 32, text: " " },
  ContextMenu: { code: "ContextMenu", keyCode: 93 },
  ...Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`F${index + 1}`, { code: `F${index + 1}`, keyCode: 112 + index }])),
};

// On macOS the browser, not the page, turns these keys into editing commands, so CDP must name them.
const macCommands: Record<string, string> = { "Meta+a": "selectAll", "Meta+c": "copy", "Meta+x": "cut", "Meta+v": "paste",
  "Meta+z": "undo", "Meta+Shift+z": "redo", "Backspace": "deleteBackward", "Delete": "deleteForward", "ArrowLeft": "moveLeft",
  "ArrowRight": "moveRight", "ArrowUp": "moveUp", "ArrowDown": "moveDown", "Shift+ArrowLeft": "moveLeftAndModifySelection",
  "Shift+ArrowRight": "moveRightAndModifySelection" };

export const keyPattern = new RegExp(`^(?:(?:Control|Alt|Shift|Meta)\\+)*(?:${Object.keys(namedKeys).join("|")}|[^+\\s]|\\+)$`);

// "Control+Shift+E" becomes modifier downs, the key's down and up, then modifier ups in reverse order.
export function keyEvents(combo: string, platform: Platform): KeyEvent[] | null
{
  if (!keyPattern.test(combo))
    return null;
  const parts = combo.endsWith("++") ? [...combo.slice(0, -2).split("+").filter(Boolean), "+"] : combo.split("+");
  const name = parts.at(-1)!;
  const held = parts.slice(0, -1) as Modifier[];
  if (new Set(held).size !== held.length)
    return null;
  const order = (["Control", "Alt", "Shift", "Meta"] as const).filter(modifier => held.includes(modifier));
  const events: KeyEvent[] = [];
  let modifiers = 0;
  for (const modifier of order)
  {
    modifiers |= modifierKeys[modifier].bit;
    events.push({ type: "rawKeyDown", modifiers, key: modifier, code: modifierKeys[modifier].code, windowsVirtualKeyCode: modifierKeys[modifier].keyCode });
  }
  const shift = held.includes("Shift");
  const named = namedKeys[name];
  let key: string;
  let code: string;
  let keyCode: number | undefined;
  let text: string | undefined;
  if (named)
  {
    key = name === "Space" ? " " : name;
    ({ code, keyCode, text } = named);
  }
  else if (/^[a-z]$/i.test(name))
  {
    key = shift ? name.toUpperCase() : name.toLowerCase();
    code = `Key${name.toUpperCase()}`;
    keyCode = name.toUpperCase().charCodeAt(0);
    text = key;
  }
  else if (/^\d$/.test(name))
  {
    key = name;
    code = `Digit${name}`;
    keyCode = 48 + Number(name);
    text = key;
  }
  else
  {
    key = name;
    code = "";
    text = name;
  }
  // A shortcut with Control, Alt or Meta types no character.
  if (held.some(modifier => modifier !== "Shift"))
    text = undefined;
  const command = platform === "mac" ? macCommands[[...order, /^[a-z]$/i.test(name) ? name.toLowerCase() : name].join("+")] : undefined;
  const main = { modifiers, key, code, ...(keyCode === undefined ? {} : { windowsVirtualKeyCode: keyCode }) };
  events.push({ type: text ? "keyDown" : "rawKeyDown", ...main, ...(text ? { text, unmodifiedText: text } : {}), ...(command ? { commands: [command] } : {}) });
  events.push({ type: "keyUp", ...main });
  for (const modifier of [...order].reverse())
  {
    modifiers &= ~modifierKeys[modifier].bit;
    events.push({ type: "keyUp", modifiers, key: modifier, code: modifierKeys[modifier].code, windowsVirtualKeyCode: modifierKeys[modifier].keyCode });
  }
  return events;
}

// Text goes in as IME commits; each line break becomes a real Enter key press between them.
export function typingSteps(text: string, platform: Platform): ({ insert: string } | { keys: KeyEvent[] })[]
{
  const steps: ({ insert: string } | { keys: KeyEvent[] })[] = [];
  text.replace(/\r\n?/g, "\n").split("\n").forEach((line, index) =>
  {
    if (index)
      steps.push({ keys: keyEvents("Enter", platform)! });
    if (line)
      steps.push({ insert: line });
  });
  return steps;
}

export const mouseButtons = { left: 1, right: 2, middle: 4 } as const;
export type MouseButton = keyof typeof mouseButtons;

// Width and height from the start-of-frame segment of a JPEG, so a screenshot can be related to page coordinates.
export function jpegSize(base64: string): { width: number; height: number } | null
{
  const head = base64.slice(0, 16_000);
  const bytes = Uint8Array.from(atob(head.slice(0, head.length - head.length % 4)), char => char.charCodeAt(0));
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8)
    return null;
  for (let index = 2; index + 8 < bytes.length && bytes[index] === 0xff;)
  {
    const marker = bytes[index + 1];
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker))
      return { height: bytes[index + 5] << 8 | bytes[index + 6], width: bytes[index + 7] << 8 | bytes[index + 8] };
    index += 2 + (bytes[index + 2] << 8 | bytes[index + 3]);
  }
  return null;
}

// Width and height from the IHDR chunk of a PNG.
export function pngSize(base64: string): { width: number; height: number } | null
{
  if (base64.length < 32)
    return null;
  const bytes = Uint8Array.from(atob(base64.slice(0, 32)), char => char.charCodeAt(0));
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length < 24 || signature.some((value, index) => bytes[index] !== value)
    || bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52)
    return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  return width > 0 && height > 0 ? { width, height } : null;
}
