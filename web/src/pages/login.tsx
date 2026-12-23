import { useEffect, useState, type ReactNode } from "react";
import { useSearchParams } from "react-router";
import { CircleAlert, KeyRound, UserRound } from "lucide-react";
import { toast } from "sonner";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { useQueryClient } from "@tanstack/react-query";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  buttonVariants,
  Card,
  cn,
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
  Input,
} from "@e412/rnui-react";
import { ApiError } from "../api/client";
import { PasskeyLogin } from "../components/passkeys";
import { AuthLayout } from "../components/auth-layout";
import { authKeys, useLogin } from "../hooks/use-auth";
import { useHealth } from "../hooks/use-stats";
import { totpCodeSchema } from "../lib/schemas";

type Step = "credentials" | "totp";

/** Validate the password and TOTP steps separately. */
const credentialsSchema = z.object({
  username: z.string().min(1, "Username is required"),
  password: z.string().min(1, "Password is required"),
  totpCode: z.string(),
});

const totpChallengeSchema = credentialsSchema.extend({ totpCode: totpCodeSchema });

type LoginFormValues = z.infer<typeof credentialsSchema>;

interface FormError {
  /** True when the error should offer a way to jump to first-run setup. */
  setupRequired: boolean;
  message: string;
}

/**
 * Gives step content a quiet, mechanical settle-in (fade + slight rise) whenever
 * `step` changes, instead of the credentials/TOTP swap just popping.
 */
function useStepTransition(step: Step) {
  const [settled, setSettled] = useState(false);

  // Unsettled again during render rather than from the effect — React's own
  // recipe for adjusting state to a changed prop, and the one that runs
  // before anything is shown rather than after a committed render of the new
  // step already in its final position.
  const [settledFor, setSettledFor] = useState(step);
  if (settledFor !== step) {
    setSettledFor(step);
    setSettled(false);
  }

  useEffect(() => {
    const raf = requestAnimationFrame(() => setSettled(true));
    return () => cancelAnimationFrame(raf);
  }, [step]);

  return settled;
}

/**
 * A rejected submission, said next to the field that was rejected rather than in a
 * banner above the form.
 */
function SubmitError({ children }: { children: ReactNode }) {
  return (
    <p className="flex items-start gap-2 text-sm text-destructive-foreground">
      <CircleAlert className="mt-px size-3.5 shrink-0" aria-hidden />
      <span className="text-pretty">{children}</span>
    </p>
  );
}

/** Login screen with an optional TOTP second step. */
export function Login({
  passkeyEnabled = false,
  oidcEnabled = false,
  localEnabled = true,
}: {
  passkeyEnabled?: boolean;
  oidcEnabled?: boolean;
  localEnabled?: boolean;
}) {
  const [params, setParams] = useSearchParams();
  const [oidcFailed] = useState(params.get("oidc") === "failed");
  useEffect(() => {
    if (params.get("oidc") === "failed") setParams({}, { replace: true });
  }, [params, setParams]);
  const qc = useQueryClient();
  const login = useLogin();
  const health = useHealth();
  const [step, setStep] = useState<Step>("credentials");
  const [formError, setFormError] = useState<FormError | null>(null);
  const settled = useStepTransition(step);

  const form = useForm<LoginFormValues>({
    resolver: zodResolver(step === "totp" ? totpChallengeSchema : credentialsSchema),
    defaultValues: { username: "", password: "", totpCode: "" },
  });

  // Focus the code the moment the step reveals it.
  useEffect(() => {
    if (step === "totp") form.setFocus("totpCode");
  }, [step, form]);

  function goToSetup() {
    void qc.invalidateQueries({ queryKey: authKeys.setup });
  }

  function backToCredentials() {
    setFormError(null);
    form.resetField("totpCode");
    setStep("credentials");
    form.setFocus("username");
  }

  function onSubmit(values: LoginFormValues) {
    setFormError(null);
    login.mutate(
      {
        username: values.username,
        password: values.password,
        ...(step === "totp" ? { totp_code: values.totpCode } : {}),
      },
      {
        onSuccess: () => toast.success("Logged in"),
        // Rejections are said once, inline, and nowhere else.
        onError: (err) => {
          if (err instanceof ApiError && err.status === 428) {
            form.resetField("totpCode");
            setStep("totp");
            return;
          }
          // A missing code returns 428. On 401, let the user retry the code without retyping the password.
          if (err instanceof ApiError && err.status === 401 && step === "totp") {
            // Says only that the code was wrong.
            const message = "That code didn't match.";
            setFormError({ setupRequired: false, message });
            form.resetField("totpCode");
            return;
          }
          if (err instanceof ApiError && err.status === 409) {
            setFormError({
              setupRequired: true,
              message: "This dnsaur instance hasn't been set up yet.",
            });
            return;
          }
          const message =
            err instanceof ApiError && err.status === 401
              ? "Username or password is wrong."
              : err instanceof ApiError
                ? err.message
                : "Couldn't log in — try again.";
          setFormError({ setupRequired: false, message });
          form.resetField("password");
          setStep("credentials");
          form.setFocus("password");
        },
      },
    );
  }

  const onCredentials = step === "credentials";
  // A rejected submission, as opposed to the 409 that gets its own banner.
  const rejected = formError !== null && !formError.setupRequired;

  return (
    <AuthLayout
      eyebrow={onCredentials ? "Welcome back" : "Step 2 of 2"}
      title={onCredentials ? "Log in to dnsaur" : "Enter your code"}
      footer={
        onCredentials ? (
          <>{health.data ? `dnsaur v${health.data.version.replace(/^v/, "")}` : "dnsaur"}</>
        ) : (
          <>Lost your authenticator? You&apos;ll need shell access to reset it.</>
        )
      }
    >
      <Card className="gap-4 p-5">
        {onCredentials && oidcFailed && !formError && (
          <Alert variant="destructive">
            <CircleAlert />
            <AlertTitle>Single sign-on failed</AlertTitle>
            <AlertDescription>
              {localEnabled
                ? "Try again or use your local password."
                : "Check your access with your administrator and try again."}
            </AlertDescription>
          </Alert>
        )}
        {onCredentials && oidcEnabled && (
          <>
            <a className={buttonVariants({ variant: "outline" })} href="/api/v1/auth/oidc/start">
              <KeyRound aria-hidden /> Sign in with SSO
            </a>
            {localEnabled && (
              <div className="flex items-center gap-3 text-xs text-muted-foreground">
                <span className="h-px flex-1 bg-border" />
                or use your local account
                <span className="h-px flex-1 bg-border" />
              </div>
            )}
          </>
        )}
        {onCredentials && localEnabled && passkeyEnabled && <PasskeyLogin />}
        {onCredentials && !oidcEnabled && !localEnabled && (
          <p className="text-sm text-pretty text-muted-foreground">
            Sign-in is unavailable. Check the OIDC configuration or provision a local administrator.
          </p>
        )}

        {formError?.setupRequired && (
          <Alert variant="info">
            <CircleAlert />
            <AlertTitle>No admin account yet</AlertTitle>
            <AlertDescription>
              <p>{formError.message}</p>
              <Button type="button" variant="outline" size="sm" onClick={goToSetup}>
                Go to setup
              </Button>
            </AlertDescription>
          </Alert>
        )}

        {localEnabled && (
          <Form {...form}>
            <form
              className={cn(
                "flex flex-col gap-4 motion-safe:transition-all motion-safe:duration-200 motion-safe:ease-out",
                settled ? "translate-y-0 opacity-100" : "translate-y-1 opacity-0",
              )}
              onSubmit={(e) => void form.handleSubmit(onSubmit)(e)}
              noValidate
            >
              {onCredentials ? (
                <>
                  <FormField
                    control={form.control}
                    name="username"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Username</FormLabel>
                        <FormControl>
                          <Input {...field} autoComplete="username" />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <FormField
                    control={form.control}
                    name="password"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Password</FormLabel>
                        <FormControl>
                          <Input
                            {...field}
                            type="password"
                            autoComplete="current-password"
                            aria-invalid={rejected || undefined}
                          />
                        </FormControl>
                        <FormMessage />
                        {rejected && <SubmitError>{formError.message}</SubmitError>}
                      </FormItem>
                    )}
                  />
                  <Button type="submit" disabled={login.isPending}>
                    {login.isPending ? "Logging in…" : "Log in"}
                  </Button>
                </>
              ) : (
                <>
                  {/* Who the code is for. On the second step the username is
                    off screen, and a code typed against the wrong account
                    fails with no hint as to why. */}
                  <div className="flex items-center gap-2.5 border border-border bg-background p-2.5">
                    <UserRound className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="min-w-0 flex-1 truncate font-mono text-sm">
                      {form.getValues("username")}
                    </span>
                  </div>

                  <FormField
                    control={form.control}
                    name="totpCode"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>6-digit code</FormLabel>
                        <FormControl>
                          <Input
                            {...field}
                            // Not type="number": a leading zero is significant
                            // and spinners are nonsense here. inputMode gets
                            // the numeric keypad on a phone without either.
                            inputMode="numeric"
                            autoComplete="one-time-code"
                            maxLength={6}
                            placeholder="000000"
                            aria-invalid={rejected || undefined}
                            className="h-11 text-center font-mono text-2xl tracking-widest"
                          />
                        </FormControl>
                        <FormMessage />
                        {/* No hint. "6-digit code" over a 000000 placeholder
                          on a 2FA prompt does not need explaining to someone
                          who set 2FA up. */}
                        {rejected && <SubmitError>{formError.message}</SubmitError>}
                      </FormItem>
                    )}
                  />

                  <div className="flex flex-col gap-2">
                    <Button type="submit" disabled={login.isPending}>
                      {login.isPending ? "Verifying…" : "Verify and sign in"}
                    </Button>
                    <Button type="button" variant="ghost" onClick={backToCredentials}>
                      Back to password
                    </Button>
                  </div>
                </>
              )}
            </form>
          </Form>
        )}
      </Card>
    </AuthLayout>
  );
}
