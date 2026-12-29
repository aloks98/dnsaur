import { createContext, useContext, type ReactNode } from "react";
import { createPortal } from "react-dom";

// Let the active page own its primary action and its editor state, even
// when the action moves to the phone header.
export const PhoneActionTarget = createContext<HTMLElement | null>(null);

export function PageAction({ children }: { children: ReactNode }) {
  const target = useContext(PhoneActionTarget);
  return target ? createPortal(children, target) : children;
}
