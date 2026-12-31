import type { ControllerFieldState } from "react-hook-form";

// Keep the control, hint and validation error linked even when an editor
// splits them across multiple columns or wraps an input with extra actions.
export function controlProps(name: string, state: ControllerFieldState, hasHint = false) {
  return {
    id: name,
    "aria-invalid": state.invalid,
    "aria-describedby":
      [hasHint && name + "-hint", state.error && name + "-error"].filter(Boolean).join(" ") ||
      undefined,
  };
}
