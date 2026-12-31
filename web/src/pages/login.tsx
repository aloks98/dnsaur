import { useEffect, useState } from "react";
import { useSearchParams } from "react-router";
import { ArrowLeft, KeyRound } from "lucide-react";
import { toast } from "sonner";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { useQueryClient } from "@tanstack/react-query";
import { Button, buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { ApiError } from "../api/client";
import { PasskeyLogin, supportsPasskeys } from "../components/passkeys";
import {
  AuthError,
  AuthField,
  AuthHelp,
  AuthLayout,
  alternativeAction,
  primaryAction,
  secondaryAction,
} from "../components/auth-layout";
import { authKeys, useLogin } from "../hooks/use-auth";
import { totpCodeSchema } from "../lib/schemas";

const credentialsSchema = z.object({
  username: z.string().min(1, "Enter a username."),
  password: z.string().min(1, "Enter a password."),
  totpCode: z.string(),
});
const totpChallengeSchema = credentialsSchema.extend({
  totpCode: totpCodeSchema.regex(/^\d{6}$/, "Enter the 6-digit code"),
});
type LoginFormValues = z.infer<typeof credentialsSchema>;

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
  const [oidcFailed, setOidcFailed] = useState(params.get("oidc") === "failed");
  useEffect(() => {
    if (params.get("oidc") === "failed") {
      const next = new URLSearchParams(params);
      next.delete("oidc");
      setParams(next, { replace: true });
    }
  }, [params, setParams]);

  const qc = useQueryClient();
  const login = useLogin();
  const [challenge, setChallenge] = useState(false);
  const showPasskey = localEnabled && passkeyEnabled && supportsPasskeys();
  const form = useForm<LoginFormValues>({
    resolver: zodResolver(challenge ? totpChallengeSchema : credentialsSchema),
    defaultValues: { username: "", password: "", totpCode: "" },
  });
  const {
    register,
    formState: { errors },
  } = form;

  useEffect(() => {
    if (challenge) form.setFocus("totpCode");
    else if (form.getValues("username")) form.setFocus("username");
  }, [challenge, form]);

  function onSubmit(values: LoginFormValues) {
    setOidcFailed(false);
    login.mutate(
      {
        username: values.username,
        password: values.password,
        ...(challenge ? { totp_code: values.totpCode } : {}),
      },
      {
        onSuccess: () => toast.success("Signed in"),
        onError: (err) => {
          if (err instanceof ApiError && err.status === 428) {
            form.resetField("totpCode");
            setChallenge(true);
            return;
          }
          if (err instanceof ApiError && err.status === 409) {
            form.setError("root.setup", {
              message: "This dnsaur instance hasn't been set up yet.",
            });
            return;
          }
          const field = challenge ? "totpCode" : "password";
          const message =
            err instanceof ApiError && err.status === 401
              ? challenge
                ? "That code didn’t match. Enter the latest code from your app."
                : "Incorrect username or password. Try again."
              : err instanceof ApiError
                ? err.message
                : "Couldn’t sign in. Try again.";
          form.resetField(field);
          form.setError(field, { type: "server", message }, { shouldFocus: true });
        },
      },
    );
  }

  if (!localEnabled && !oidcEnabled) {
    return (
      <AuthLayout
        title="Sign-in unavailable"
        description="Contact your administrator to restore access."
      >
        <AuthHelp title="Administrator instructions">
          Check the single sign-on settings on this server. If you use local sign-in, make sure a
          local administrator account is configured.
        </AuthHelp>
      </AuthLayout>
    );
  }

  return (
    <AuthLayout
      title={challenge ? "Two-step verification" : "Sign in"}
      description={challenge ? "Signing in as " + form.getValues("username") : undefined}
    >
      {!challenge && (oidcEnabled || showPasskey) && (
        <>
          <div className="flex flex-col gap-3">
            {oidcEnabled && (
              <a
                className={cn(buttonVariants({ variant: "outline" }), alternativeAction)}
                href="/api/v1/auth/oidc/start"
              >
                <KeyRound aria-hidden /> Sign in with SSO
              </a>
            )}
            {oidcFailed && (
              <AuthError>
                Single sign-on failed.{" "}
                {localEnabled
                  ? "Try again or use another sign-in method."
                  : "Check your access with your administrator and try again."}
              </AuthError>
            )}
            {showPasskey && <PasskeyLogin />}
          </div>
          {localEnabled && (
            <div className="flex items-center gap-3 text-sm text-muted-foreground">
              <span className="h-px flex-1 bg-border" />
              or use your password
              <span className="h-px flex-1 bg-border" />
            </div>
          )}
        </>
      )}
      {errors.root?.setup && (
        <div role="alert" className="space-y-2">
          <h2 className="font-medium">No admin account yet</h2>
          <p className="text-sm">{errors.root.setup.message}</p>
          <Button
            variant="outline"
            onClick={() => void qc.invalidateQueries({ queryKey: authKeys.setup })}
          >
            Go to setup
          </Button>
        </div>
      )}
      {localEnabled && (
        <form
          className="flex flex-col gap-6 sm:gap-5"
          onSubmit={form.handleSubmit(onSubmit)}
          noValidate
        >
          {challenge ? (
            <>
              <AuthField
                {...register("totpCode")}
                label="6-digit code from your authenticator app"
                error={errors.totpCode?.message}
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                placeholder="– – – – – –"
                className="h-[54px] border-2 text-center font-mono text-2xl tracking-widest placeholder:tracking-normal md:text-2xl"
              />
              <div className="flex flex-col gap-1">
                <Button type="submit" className={primaryAction} disabled={login.isPending}>
                  {login.isPending ? "Verifying…" : "Verify and sign in"}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  className={secondaryAction}
                  disabled={login.isPending}
                  onClick={() => {
                    form.resetField("totpCode");
                    form.clearErrors();
                    setChallenge(false);
                  }}
                >
                  <ArrowLeft aria-hidden /> Back to password
                </Button>
              </div>
              <div className="border-t border-border pt-2">
                <AuthHelp title="Lost your authenticator?">
                  If you registered a passkey, go back and sign in with it. Otherwise, contact the
                  server administrator to reset your authenticator.
                </AuthHelp>
              </div>
            </>
          ) : (
            <>
              <div className="flex flex-col gap-4">
                <AuthField
                  {...register("username")}
                  label="Username"
                  autoComplete="username"
                  error={errors.username?.message}
                />
                <AuthField
                  {...register("password")}
                  label="Password"
                  type="password"
                  autoComplete="current-password"
                  error={errors.password?.message}
                />
              </div>
              <Button type="submit" className={primaryAction} disabled={login.isPending}>
                {login.isPending ? "Signing in…" : "Sign in"}
              </Button>
            </>
          )}
        </form>
      )}
    </AuthLayout>
  );
}
