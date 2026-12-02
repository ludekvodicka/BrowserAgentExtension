export type FramePoint = { x: number; y: number };
// listen, post and result move a frame point up to the top page; listenDown, probe and where move a top-page point down to the frame that shows it.
export type FrameOffsetStep = { phase: "listen" | "post" | "result" | "listenDown" | "probe" | "where"; nonce: string; origins: string[]; point?: FramePoint; waitMs?: number };
export type FrameOffsetResult = { ok: true; point?: FramePoint; forwarded?: boolean } | { ok: false; message: string };

// Serialized into the isolated world of each frame: every runtime helper stays inside this function.
// A frame point travels up the frame chain by postMessage; each granted parent finds the iframe whose
// window sent it and adds that iframe's content box, so cross-origin frames need no access to each other.
export function frameOffset(step: FrameOffsetStep): FrameOffsetResult | Promise<FrameOffsetResult>
{
  if (window.origin === "null" || !step.origins.includes(window.origin))
    return { ok: false, message: "This frame's exact origin is not granted." };
  type State = { nonce: string; point?: FramePoint; listener: (event: MessageEvent) => void };
  type Down = { nonce: string; point?: FramePoint; forwarded: boolean; listener: (event: MessageEvent) => void };
  const context = globalThis as typeof globalThis & { __browserAgentFrameOffset?: State; __browserAgentFramePoint?: Down };
  const field = "browserAgentFrame";
  const downField = "browserAgentDown";
  const frames = (root: Document | ShadowRoot): HTMLIFrameElement[] => [...root.querySelectorAll("*")].flatMap(element =>
    [...(element instanceof HTMLIFrameElement || element.tagName === "FRAME" ? [element as HTMLIFrameElement] : []),
      ...(element.shadowRoot ? frames(element.shadowRoot) : [])]);
  // A CSS transform scales the iframe's box; its layout size stays in offsetWidth/offsetHeight.
  const contentBox = (frame: HTMLIFrameElement) =>
  {
    const box = frame.getBoundingClientRect();
    const style = getComputedStyle(frame);
    const scaleX = frame.offsetWidth ? box.width / frame.offsetWidth : 1;
    const scaleY = frame.offsetHeight ? box.height / frame.offsetHeight : 1;
    return { left: box.left + (frame.clientLeft + (parseFloat(style.paddingLeft) || 0)) * scaleX,
      top: box.top + (frame.clientTop + (parseFloat(style.paddingTop) || 0)) * scaleY, scaleX, scaleY };
  };
  const finite = (data: Record<string, unknown>) => typeof data.x === "number" && typeof data.y === "number" && Number.isFinite(data.x) && Number.isFinite(data.y);
  // The point is shown by this document, or by the iframe there: then it moves into that frame.
  const descend = (down: Down, point: FramePoint) =>
  {
    let hit = document.elementFromPoint(point.x, point.y);
    while (hit?.shadowRoot)
    {
      const inner = hit.shadowRoot.elementFromPoint(point.x, point.y);
      if (!inner || inner === hit)
        break;
      hit = inner;
    }
    if (hit && (hit instanceof HTMLIFrameElement || hit.tagName === "FRAME") && (hit as HTMLIFrameElement).contentWindow)
    {
      const box = contentBox(hit as HTMLIFrameElement);
      down.forwarded = true;
      (hit as HTMLIFrameElement).contentWindow!.postMessage({ [downField]: down.nonce, x: (point.x - box.left) / box.scaleX, y: (point.y - box.top) / box.scaleY }, "*");
    }
    else down.point = point;
  };
  if (step.phase === "listenDown")
  {
    if (context.__browserAgentFramePoint)
      window.removeEventListener("message", context.__browserAgentFramePoint.listener, true);
    const down: Down = { nonce: step.nonce, forwarded: false, listener: event =>
    {
      const data = event.data as Record<string, unknown> | null;
      if (typeof data !== "object" || data === null || data[downField] !== step.nonce || event.source !== window.parent
        || window.parent === window || down.point || down.forwarded || !finite(data))
        return;
      event.stopImmediatePropagation();
      descend(down, { x: data.x as number, y: data.y as number });
    } };
    context.__browserAgentFramePoint = down;
    window.addEventListener("message", down.listener, true);
    setTimeout(() => window.removeEventListener("message", down.listener, true), 10_000);
    return { ok: true };
  }
  else if (step.phase === "probe")
  {
    const down = context.__browserAgentFramePoint;
    if (!down || down.nonce !== step.nonce || !step.point || window.top !== window)
      return { ok: false, message: "Only the top page starts a point, after listenDown." };
    descend(down, step.point);
    return { ok: true, forwarded: down.forwarded };
  }
  else if (step.phase === "where")
  {
    const down = context.__browserAgentFramePoint;
    if (!down || down.nonce !== step.nonce)
      return { ok: false, message: "No point reached this frame." };
    return down.point || down.forwarded ? { ok: true, point: down.point, forwarded: down.forwarded } : { ok: false, message: "No point reached this frame." };
  }
  else if (step.phase === "listen")
  {
    if (context.__browserAgentFrameOffset)
      window.removeEventListener("message", context.__browserAgentFrameOffset.listener, true);
    const state: State = { nonce: step.nonce, listener: event =>
    {
      const data = event.data as Record<string, unknown> | null;
      if (typeof data !== "object" || data === null || data[field] !== step.nonce || state.point || !finite(data))
        return;
      const frame = frames(document).find(candidate => candidate.contentWindow === event.source);
      if (!frame)
        return;
      event.stopImmediatePropagation();
      const box = contentBox(frame);
      const point = { x: box.left + (data.x as number) * box.scaleX, y: box.top + (data.y as number) * box.scaleY };
      if (window.top === window)
        state.point = point;
      else window.parent.postMessage({ [field]: step.nonce, ...point }, "*");
    } };
    context.__browserAgentFrameOffset = state;
    window.addEventListener("message", state.listener, true);
    setTimeout(() => window.removeEventListener("message", state.listener, true), 10_000);
    return { ok: true };
  }
  else if (step.phase === "post")
  {
    if (!step.point || window.top === window)
      return { ok: false, message: "Only a child frame posts its point." };
    window.parent.postMessage({ [field]: step.nonce, ...step.point }, "*");
    return { ok: true };
  }
  else if (step.phase === "result")
  {
    const state = context.__browserAgentFrameOffset;
    if (!state || state.nonce !== step.nonce)
      return { ok: false, message: "The top page has no frame listener for this operation." };
    const until = Date.now() + (step.waitMs ?? 2000);
    return new Promise(resolve =>
    {
      const poll = () =>
      {
        if (state.point || Date.now() > until)
        {
          window.removeEventListener("message", state.listener, true);
          resolve(state.point ? { ok: true, point: state.point }
            : { ok: false, message: "The frame's position did not reach the top page. Every frame between them must be an approved site." });
        }
        else setTimeout(poll, 20);
      };
      poll();
    });
  }
  else throw new Error("Unknown frame offset phase.");
}
