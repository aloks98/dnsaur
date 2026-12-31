import type { ReactNode } from "react";
import { TriangleAlert } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";

export function StaleDataAlert({
  what,
  onRetry,
  isRetrying,
  // Overridable because settings adds a reassurance the other callers don't
  // need: its form keeps unsaved edits across the failed refetch.
  description = "Showing what last loaded successfully.",
}: {
  /** Names the content in the title: "Couldn't refresh {what}". */
  what: string;
  onRetry: () => void;
  isRetrying: boolean;
  description?: ReactNode;
}) {
  return (
    <Alert variant="warning">
      <TriangleAlert />
      <AlertTitle>Couldn&apos;t refresh {what}</AlertTitle>
      <AlertDescription>
        <p>{description}</p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="text-sm"
          onClick={onRetry}
          disabled={isRetrying}
        >
          {isRetrying ? "Retrying…" : "Try again"}
        </Button>
      </AlertDescription>
    </Alert>
  );
}
