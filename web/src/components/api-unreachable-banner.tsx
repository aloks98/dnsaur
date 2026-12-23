import { Alert, AlertDescription, AlertTitle, Button } from "@e412/rnui-react";
import { WifiOff } from "lucide-react";

interface ApiUnreachableBannerProps {
  onRetry?: () => void;
}

/** Show this only when the API is unreachable. */
export function ApiUnreachableBanner({ onRetry }: ApiUnreachableBannerProps) {
  return (
    <Alert variant="destructive">
      <WifiOff />
      <AlertTitle>Can&apos;t reach dnsaur</AlertTitle>
      <AlertDescription>
        <p>The API didn&apos;t respond. Check that the dnsaur server is running.</p>
        {onRetry && (
          <Button type="button" variant="outline" size="sm" onClick={onRetry}>
            Retry
          </Button>
        )}
      </AlertDescription>
    </Alert>
  );
}
