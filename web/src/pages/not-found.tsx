import { PhoneBrandHeader } from "../components/top-nav";
import { Link } from "react-router";
import { Button } from "@/components/ui/button";

export function NotFound() {
  return (
    <>
      <PhoneBrandHeader />
      <div className="flex-1 overflow-y-auto">
        <div className="flex min-h-full flex-col items-center justify-center gap-2 px-6 py-10 text-center">
          <span aria-hidden="true" className="font-mono text-base text-muted-foreground">
            404
          </span>
          <h1 className="text-3xl font-bold tracking-tight">Page not found</h1>
          <p className="text-base text-muted-foreground">
            Check the address or return to your dashboard.
          </p>
          <Button
            className="mt-5 h-11 w-full max-w-[342px] text-base sm:w-auto sm:px-6"
            render={<Link to="/" />}
          >
            Back to dashboard
          </Button>
        </div>
      </div>
    </>
  );
}
