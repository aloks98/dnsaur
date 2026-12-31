import { Moon, Sun } from "lucide-react";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { useTheme } from "../lib/theme";

export function ThemeToggle() {
  const { theme, toggleTheme } = useTheme();
  const isDark = theme === "dark";
  const label = isDark ? "Switch to light theme" : "Switch to dark theme";

  return (
    <DropdownMenuItem
      closeOnClick={false}
      onClick={toggleTheme}
      className="min-h-10.5 gap-2 px-4 font-medium whitespace-normal"
    >
      {isDark ? <Sun /> : <Moon />}
      {label}
    </DropdownMenuItem>
  );
}
