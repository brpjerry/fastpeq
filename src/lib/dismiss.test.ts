// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from "vite-plus/test";
import { dismissable } from "./dismiss";

afterEach(() => {
  document.body.innerHTML = "";
});

function setup(opts: { ignore?: HTMLElement } = {}) {
  const menu = document.createElement("div");
  const outside = document.createElement("div");
  document.body.append(menu, outside);
  const onDismiss = vi.fn();
  const options = { onDismiss, ignore: opts.ignore };
  const detach = dismissable(() => ({ ...options }))(menu); // a new object each time, as in the app
  return { menu, outside, onDismiss, options, detach };
}

const pointerdown = (el: EventTarget) =>
  el.dispatchEvent(new Event("pointerdown", { bubbles: true }));

describe("dismissable", () => {
  it("dismisses on an outside pointerdown", () => {
    const { outside, onDismiss, detach } = setup();
    pointerdown(outside);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    detach();
  });

  it("ignores a pointerdown inside the node", () => {
    const { menu, onDismiss, detach } = setup();
    const child = menu.appendChild(document.createElement("button"));
    pointerdown(child);
    expect(onDismiss).not.toHaveBeenCalled();
    detach();
  });

  it("treats the `ignore` element (the trigger) as inside, so it can toggle", () => {
    const trigger = document.body.appendChild(document.createElement("button"));
    const { onDismiss, detach } = setup({ ignore: trigger });
    pointerdown(trigger);
    expect(onDismiss).not.toHaveBeenCalled();
    detach();
  });

  it("dismisses on Escape", () => {
    const { onDismiss, detach } = setup();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    detach();
  });

  it("ignores non-Escape keys", () => {
    const { onDismiss, detach } = setup();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
    expect(onDismiss).not.toHaveBeenCalled();
    detach();
  });

  it("dismisses on an outer scroll but not a scroll within the node", () => {
    const { menu, onDismiss, detach } = setup();
    document.dispatchEvent(new Event("scroll")); // target = document (outside)
    expect(onDismiss).toHaveBeenCalledTimes(1);
    menu.dispatchEvent(new Event("scroll", { bubbles: true })); // inside
    expect(onDismiss).toHaveBeenCalledTimes(1); // unchanged
    detach();
  });

  it("dismisses on window resize", () => {
    const { onDismiss, detach } = setup();
    window.dispatchEvent(new Event("resize"));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    detach();
  });

  it("stops listening once detached", () => {
    const { outside, onDismiss, detach } = setup();
    detach();
    pointerdown(outside);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    window.dispatchEvent(new Event("resize"));
    expect(onDismiss).not.toHaveBeenCalled();
  });

  // Bugs caught: 0, False positives: 0
  it("uses the latest callback and trigger", () => {
    const oldTrigger = document.body.appendChild(document.createElement("button"));
    const trigger = document.body.appendChild(document.createElement("button"));
    const { options, detach } = setup({ ignore: oldTrigger });
    const next = vi.fn();
    Object.assign(options, { onDismiss: next, ignore: trigger });
    pointerdown(trigger);
    expect(next).not.toHaveBeenCalled();
    pointerdown(oldTrigger);
    expect(next).toHaveBeenCalledTimes(1);
    detach();
  });
});
