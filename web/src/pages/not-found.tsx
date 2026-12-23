import { Link } from "react-router";
import { Button } from "@e412/rnui-react";

/** The catch-all screen. */
export function NotFound() {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3.5 py-10">
      {/* Texture, not content. */}
      <span
        aria-hidden="true"
        className="font-mono text-8xl leading-none font-semibold tracking-widest text-muted-foreground/40 select-none"
      >
        404
      </span>

      <div className="flex max-w-md flex-col items-center gap-2">
        {/* NXDOMAIN is the DNS response code for a name that does not exist. */}
        <h1 className="font-heading text-2xl font-bold tracking-tight">NXDOMAIN</h1>
        <p className="text-center text-sm text-pretty text-muted-foreground">
          This one&apos;s on the app, not the resolver.
        </p>
      </div>

      <Button size="sm" render={<Link to="/" />}>
        Back to dashboard
      </Button>
    </div>
  );
}
