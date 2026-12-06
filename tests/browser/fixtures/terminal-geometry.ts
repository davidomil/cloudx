import { expect, type Locator } from "@playwright/test";

export async function expectTerminalToFit(panel: Locator) {
  await expect
    .poll(
      () =>
        panel.evaluate((panel) => {
          const element = panel.querySelector(".xterm")!;
          const screen = element
            .querySelector(".xterm-screen")!
            .getBoundingClientRect();
          const bounds = panel.getBoundingClientRect();
          const padding = getComputedStyle(element);
          const row = element
            .querySelector(".xterm-rows > div")!
            .getBoundingClientRect();
          return Math.max(
            bounds.top + parseFloat(padding.paddingTop) - screen.top,
            screen.bottom - (bounds.bottom - parseFloat(padding.paddingBottom)),
            bounds.left + parseFloat(padding.paddingLeft) - screen.left,
            screen.right - (bounds.right - parseFloat(padding.paddingRight)),
            bounds.bottom -
              parseFloat(padding.paddingBottom) -
              screen.bottom -
              row.height,
          );
        }),
      { message: "Terminal screen fits inside its padded panel" },
    )
    .toBeLessThanOrEqual(1);
}
