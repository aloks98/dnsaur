import { PhoneBrandHeader } from "../components/top-nav";
import { Link } from "react-router";
import { Button } from "@e412/rnui-react";

export function NotFound() {
  return (
    <>
      <PhoneBrandHeader />
      <div className="flex-1 overflow-y-auto">
        <div className="flex min-h-full flex-col items-center justify-center gap-2 px-6 py-10 text-center">
          <span aria-hidden="true" className="font-mono text-muted-foreground">
            404
          </span>
          <h1 className="text-[28px] font-bold tracking-tight sm:text-[32px]">Page not found</h1>
          <p className="text-[15px] text-muted-foreground">
            Check the address or return to your dashboard.
          </p>
          <Button
            className="mt-5 h-11 w-full max-w-[342px] text-[15px] sm:w-auto sm:px-6"
            render={<Link to="/" />}
          >
            Back to dashboard
          </Button>
        </div>
      </div>
    </>
  );
}
