import type { BadgeProps } from "@e412/rnui-react";
import type { Zone } from "../../api/types";

/** The badge a zone's type wears, on the list and on its own page. */
export const ZONE_TYPE_VARIANT: Record<Zone["type"], NonNullable<BadgeProps["variant"]>> = {
  primary: "primary-light",
  secondary: "info-light",
  stub: "secondary",
  forwarder: "warning-light",
  internal: "secondary",
};
