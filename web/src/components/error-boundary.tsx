import { Component, type ErrorInfo, type ReactNode } from "react";
import { Button } from "@e412/rnui-react";
import { RefreshCw } from "lucide-react";

// React caches a rejected lazy import. A fresh document loads the current
// asset URLs when a deployment has replaced an open tab's chunks.
export class PageLoadError extends Error {}

interface ErrorBoundaryProps {
  children: ReactNode;
  pageName?: string;
  header?: ReactNode;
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

    const reload = error instanceof PageLoadError;
    const { pageName, header } = this.props;
    return (
      <>
        {header}
        <div
          className={
            pageName
              ? "flex min-h-0 flex-1 flex-col overflow-y-auto px-6 py-10"
              : "flex min-h-dvh flex-col px-6 py-10"
          }
        >
          <div className="mx-auto my-auto w-full max-w-md" role="alert">
            <h1 className="text-[26px] font-bold tracking-tight">
              {reload
                ? "Reload this page"
                : pageName
                  ? `Couldn’t display ${pageName}`
                  : "Something went wrong"}
            </h1>
            <p className="mt-3 text-[15px] text-muted-foreground">
              {reload
                ? "The files for this page couldn’t load. Reload to get the latest version."
                : "Try again. If this keeps happening, check the technical details below."}
            </p>
            <div className="mt-7 flex flex-col gap-3 sm:flex-row">
              <Button className="h-11 px-6 text-[15px]" onClick={this.reset}>
                <RefreshCw size={16} /> {reload ? "Reload page" : "Try again"}
              </Button>
              <Button
                render={<a href="/" aria-label="Back to dashboard" />}
                variant="outline"
                className="h-11 px-6 text-[15px] max-sm:border-transparent max-sm:bg-transparent"
              >
                Back to dashboard
              </Button>
            </div>
            {!reload && (
              <details className="mt-4 text-sm text-muted-foreground">
                <summary className="cursor-pointer py-2">Technical details</summary>
                <p>
                  {error.name} while rendering {pageName ?? "the application"}. See the browser
                  console for details.
                </p>
              </details>
            )}
          </div>
        </div>
      </>
    );
  }
}
