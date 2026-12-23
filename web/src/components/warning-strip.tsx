import type { ComponentPropsWithoutRef, ElementType, ReactNode } from "react";
import { cn } from "@e412/rnui-react";

/** Keep warning emphasis consistent across pages. */

const WARNING_STRIP_PADDING = {
  roomy: "px-5 py-2.5",
  tight: "px-2.5 py-1.5",
} as const;

export type WarningStripSize = keyof typeof WARNING_STRIP_PADDING;

export const WARNING_STRIP_TINT = "bg-warning/8 shadow-[inset_3px_0_0_var(--warning)]";

const WARNING_STRIP_TONE: Record<WarningStripSize, string> = {
  roomy: WARNING_STRIP_TINT,
  tight: "bg-warning/8 shadow-[inset_2px_0_0_var(--warning)]",
};

type WarningStripProps<T extends ElementType> = {
  /** The element (and its semantics) the call site needs — e.g. `"div"`
   * for a `role="alert"` banner, `"output"` for a live status notice. */
  as: T;
  size: WarningStripSize;
  children: ReactNode;
} & Omit<ComponentPropsWithoutRef<T>, "as" | "children">;

export function WarningStrip<T extends ElementType = "div">({
  as,
  size,
  className,
  children,
  ...rest
}: WarningStripProps<T>) {
  const Component = as as ElementType;
  return (
    <Component
      className={cn(WARNING_STRIP_TONE[size], WARNING_STRIP_PADDING[size], className)}
      {...rest}
    >
      {children}
    </Component>
  );
}
