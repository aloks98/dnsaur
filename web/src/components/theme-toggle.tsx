import { Moon, Sun } from "lucide-react";
import { DropdownMenuItem } from "@e412/rnui-react";
import { useTheme } from "../lib/theme";

export function ThemeToggle() {
  const { theme, toggleTheme } = useTheme();
  const isDark = theme === "dark";
  const label = isDark ? "Switch to light theme" : "Switch to dark theme";

  return (
    <DropdownMenuItem closeOnClick={false} onClick={toggleTheme} className="whitespace-nowrap">
      {isDark ? <Sun /> : <Moon />}
      {label}
    </DropdownMenuItem>
  );
}
