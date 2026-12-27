import { useId, useState, type ComponentProps, type ReactNode, type Ref } from "react";
import { ChevronDown, CircleAlert, Eye, EyeOff } from "lucide-react";
import { cn, Input } from "@e412/rnui-react";
import { DnsaurLogo } from "./dnsaur-logo";

interface AuthLayoutProps {
  title: string;
  description?: string;
  step?: 1 | 2;
  wide?: boolean;
  headingRef?: Ref<HTMLHeadingElement>;
  children: ReactNode;
}

export function AuthLayout({
  title,
  description,
  step,
  wide,
  headingRef,
  children,
}: AuthLayoutProps) {
  return (
    <main className="flex min-h-dvh bg-background p-6">
      <div
        className={cn(
          "m-auto flex w-full min-w-0 flex-col gap-6 sm:bg-card sm:p-8 sm:ring-1 sm:ring-foreground/10 sm:dark:ring-[#37443d]",
          wide ? "max-w-[532px]" : "max-w-[464px]",
        )}
      >
        <div className="flex h-9 items-center justify-between">
          <div className="flex items-center gap-[9px] text-[22px]/7 font-bold tracking-[-0.85px] text-primary">
            <span aria-hidden>
              <DnsaurLogo size={32} />
            </span>
            dnsaur
          </div>
          {step && <span className="text-sm text-muted-foreground">Step {step} of 2</span>}
        </div>
        <header className="space-y-2 sm:space-y-1.5">
          <h1
            ref={headingRef}
            tabIndex={-1}
            className="font-heading text-[28px]/[34px] font-bold tracking-[-0.96px] outline-none sm:leading-9 sm:tracking-[-0.85px]"
          >
            {title}
          </h1>
          {description && (
            <p className="text-[15px]/[22px] wrap-anywhere text-muted-foreground">{description}</p>
          )}
        </header>
        <div className="flex flex-col gap-6 sm:gap-5">{children}</div>
      </div>
    </main>
  );
}

export const primaryAction = "h-[46px] w-full text-base font-medium tracking-[-0.15px]";
export const secondaryAction = "h-11 w-full text-[15px] font-medium text-primary";
export const alternativeAction =
  "h-[46px] w-full gap-2.5 border-muted-foreground bg-white text-[15px] font-medium text-primary dark:border-muted-foreground dark:bg-card [&_svg]:size-[19px]";
export const authLink = "text-sm font-medium text-primary underline underline-offset-4";

export function AuthError({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <p
      id={id}
      role="alert"
      className="flex items-start gap-[7px] text-sm text-destructive-foreground"
    >
      <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
      {children}
    </p>
  );
}

interface AuthFieldProps extends ComponentProps<typeof Input> {
  label: string;
  hint?: string;
  error?: string;
}

export function AuthField({ label, hint, error, type, className, ...props }: AuthFieldProps) {
  const id = useId();
  const [revealed, setRevealed] = useState(false);
  const password = type === "password";
  const VisibilityIcon = revealed ? EyeOff : Eye;
  return (
    <div
      className={cn(
        "flex flex-col",
        props.autoComplete === "one-time-code" ? "gap-2.5" : "gap-[7px]",
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-2">
        <label htmlFor={id} className="text-[15px]/[22px] font-medium">
          {label}
        </label>
        {hint && (
          <span id={id + "-hint"} className="text-sm text-muted-foreground">
            {hint}
          </span>
        )}
      </div>
      <div className="relative">
        <Input
          {...props}
          id={id}
          type={password && revealed ? "text" : type}
          aria-invalid={!!error}
          aria-describedby={
            [hint && id + "-hint", error && id + "-error"].filter(Boolean).join(" ") || undefined
          }
          className={cn(
            "h-[46px] border-muted-foreground bg-white px-3 text-base shadow-none md:text-base dark:bg-card",
            "focus-visible:border-primary focus-visible:ring-ring/25 aria-invalid:ring-0 dark:aria-invalid:border-destructive aria-invalid:focus-visible:ring-3",
            password && "pr-12",
            className,
          )}
        />
        {password && (
          <button
            type="button"
            className="absolute inset-y-px right-px grid w-11 cursor-pointer place-items-center text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            aria-label={(revealed ? "Hide " : "Show ") + label.toLowerCase()}
            onClick={() => setRevealed(!revealed)}
          >
            <VisibilityIcon className="size-[18px]" aria-hidden />
          </button>
        )}
      </div>
      {error && <AuthError id={id + "-error"}>{error}</AuthError>}
    </div>
  );
}

export function AuthHelp({ title, children }: { title: string; children: ReactNode }) {
  return (
    <details className="group">
      <summary
        className={cn(
          authLink,
          "flex min-h-11 w-fit cursor-pointer list-none items-center gap-2 [&::-webkit-details-marker]:hidden",
        )}
      >
        {title}
        <ChevronDown className="size-4 group-open:rotate-180" aria-hidden />
      </summary>
      <p className="mt-1.5 text-[15px]/[22px] text-muted-foreground">{children}</p>
    </details>
  );
}
