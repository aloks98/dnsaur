import { Component, type ErrorInfo, type ReactNode } from "react";
import { Alert, AlertDescription, AlertTitle, Button } from "@e412/rnui-react";
import { TriangleAlert } from "lucide-react";

// React caches a rejected lazy import. A fresh document loads the current
// asset URLs when a deployment has replaced an open tab's chunks.
export class PageLoadError extends Error {}

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    // eslint-disable-next-line no-console
    console.error("dnsaur: unhandled error in page", error, info.componentStack);
  }

  private reset = () => {
    if (this.state.error instanceof PageLoadError) {
      window.location.reload();
      return;
    }
    this.setState({ error: null });
  };

  render() {
    const { error } = this.state;
    if (!error) {
      return this.props.children;
    }

    return (
      <div className="p-6">
        <Alert variant="destructive">
          <TriangleAlert />
          <AlertTitle>Something went wrong</AlertTitle>
          <AlertDescription>
            <p>{error.message || "This page hit an unexpected error."}</p>
            <Button type="button" variant="outline" size="sm" onClick={this.reset}>
              {error instanceof PageLoadError ? "Reload page" : "Try again"}
            </Button>
          </AlertDescription>
        </Alert>
      </div>
    );
  }
}
