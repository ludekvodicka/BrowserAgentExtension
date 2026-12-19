import type { ToolFailure } from "../../browserTool.ts";

type JsonType = "string" | "number" | "boolean" | "array";
export type ArgRule = { type: JsonType; expected: string; valid: (value: unknown) => boolean; nullable?: boolean };
export type GmailArgs = Record<string, unknown>;

export const addressPattern = /^[^\s@<>,;"]+@[^\s@<>,;"]+$/;
// The same rule as gmailThreadPage, which repeats it because a page function cannot import.
export const threadIdPattern = /^thread-(f:|a:r-?)\d{1,30}$/;

export const isTabId = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
export const isAddress = (value: unknown): value is string => typeof value === "string" && addressPattern.test(value);

export const accountRule: ArgRule = { type: "string", expected: "the signed-in Gmail address from an earlier Gmail value, such as \"name@example.com\"", valid: isAddress };
export const tabIdRule: ArgRule = { type: "number", expected: "a tab number from page.tabs or an earlier Gmail value", valid: isTabId };
export const threadIdRule: ArgRule = { type: "string", expected: "a conversation id from appdata.gmail.search, such as \"thread-f:1881129396247803696\"",
  valid: value => typeof value === "string" && threadIdPattern.test(value) };
export const booleanRule = (expected: string): ArgRule => ({ type: "boolean", expected, valid: value => typeof value === "boolean" });

const typeOf = (value: unknown) => value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
const article = (type: string) => type === "null" ? "null" : `${/^[aeiou]/.test(type) ? "an" : "a"} ${type}`;

export const invalidArgs = (problem: string, usage: string): ToolFailure => ({ ok: false, code: "tool_args_invalid", message: `${problem}. ${usage}` });

// The tool's --args when every key is known and its value fits its rule; otherwise a refusal that names the first wrong key, what it
// takes and what it got. The value itself is not repeated: a body can be long.
export function gmailArgs(args: unknown, rules: Record<string, ArgRule>, usage: string): GmailArgs | ToolFailure
{
  if (args === undefined)
    return {};
  if (typeof args !== "object" || args === null || Array.isArray(args))
    return invalidArgs(`--args must be a JSON object, not ${article(typeOf(args))}`, usage);
  for (const [key, value] of Object.entries(args))
  {
    const rule = Object.hasOwn(rules, key) ? rules[key] : undefined;
    if (!rule)
      return invalidArgs(`Unknown key "${key.slice(0, 40)}"; this tool takes ${Object.keys(rules).join(", ")}`, usage);
    if (value !== undefined && !(rule.nullable && value === null) && !rule.valid(value))
    {
      const type = typeOf(value);
      const wanted = `${article(rule.type)}${rule.nullable ? " or null" : ""}`;
      return invalidArgs(`"${key}" must be ${wanted}: ${rule.expected}; got ${type === rule.type ? `${article(type)} that does not fit` : article(type)}`, usage);
    }
  }
  return args as GmailArgs;
}

export const isFailure = (value: object): value is ToolFailure => "ok" in value && value.ok === false;
