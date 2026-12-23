import { useReadOnly } from "../hooks/use-auth";
export function ManagedNotice() {
  const viewer = useReadOnly();
  return (
    <output className="text-[11.5px] leading-none text-muted-foreground">
      {viewer ? "Read-only account" : "Managed by the main"}
    </output>
  );
}
