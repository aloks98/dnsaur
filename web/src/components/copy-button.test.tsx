import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test, vi } from "vitest";
import { renderWithProviders } from "../test/render";
import { CopyButton } from "./copy-button";

test("copying an address provides feedback without submitting the form", async () => {
  const user = userEvent.setup();
  const onSubmit = vi.fn<() => void>();
  renderWithProviders(
    <form onSubmit={onSubmit}>
      <CopyButton label="Copy address" value="192.0.2.2:53" />
    </form>,
  );
  await user.click(screen.getByRole("button", { name: "Copy address" }));
  expect(await navigator.clipboard.readText()).toBe("192.0.2.2:53");
  expect(await screen.findByRole("button", { name: "Copied!" })).toBeVisible();
  expect(onSubmit).not.toHaveBeenCalled();
});

test("the LAN clipboard fallback removes the temporary field and restores focus", async () => {
  const user = userEvent.setup();
  const write = vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("Denied"));
  const copy = vi.fn<(command: string) => boolean>(
    () => (document.activeElement as HTMLTextAreaElement).value === "example.org",
  );
  const original = Object.getOwnPropertyDescriptor(document, "execCommand");
  Object.defineProperty(document, "execCommand", { configurable: true, value: copy });
  try {
    renderWithProviders(<CopyButton label="Copy zone" value="example.org" />);
    const button = screen.getByRole("button", { name: "Copy zone" });
    await user.click(button);
    await screen.findByRole("button", { name: "Copied!" });
    expect(copy).toHaveBeenCalledWith("copy");
    expect(button).toHaveFocus();
    expect(document.querySelector("textarea")).toBeNull();
  } finally {
    write.mockRestore();
    if (original) Object.defineProperty(document, "execCommand", original);
    else Reflect.deleteProperty(document, "execCommand");
  }
});
