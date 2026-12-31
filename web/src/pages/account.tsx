import { AuthenticatorCode } from "../components/authenticator-code";
import { useEffect, useState } from "react";
import { ShieldCheck, TriangleAlert, Lock, LogOut } from "lucide-react";
import {
  SystemHeader,
  SignInRow,
  rowAction,
  systemDialog,
  dialogActions,
} from "../components/system-ui";
import { ApiTokens } from "./api-tokens";
import { toast } from "sonner";
import { useForm, type Control, Controller } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { CopyButton } from "@/components/copy-button";
import { Field, FieldLabel, FieldError, FieldDescription } from "@/components/ui/field";
import { controlProps } from "@/lib/field";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { PasskeyList } from "../components/passkeys";
import { ApiError } from "../api/client";
import { useChangePassword, useMe, useRevokeSessions } from "../hooks/use-auth";
import {
  useTotpConfirm,
  useTotpDisable,
  useTotpStart,
  type TotpStartResult,
} from "../hooks/use-totp";
import { totpCodeSchema } from "../lib/schemas";
import { StaleDataAlert } from "../components/stale-data-alert";

// --- shared: copyable secret/token block ------------------------------

/**
 * Manual fallback for authenticators that cannot scan the QR code.
 */
function CopyableCode({ value, label }: { value: string; label: string }) {
  return (
    <div className="flex items-center gap-2 rounded-lg border bg-muted/50 px-3 py-2">
      <code className="min-w-0 flex-1 font-mono text-xs break-all text-foreground select-all">
        {value}
      </code>
      <CopyButton value={value} label={`Copy ${label}`} copiedLabel="Copied!" />
    </div>
  );
}

// --- two-factor authentication -----------------------------------------

// Both TOTP dialogs (enable and disable) ask for the same six digits, so
// they share one schema as well as one field component.
const codeFormSchema = z.object({
  current_password: z.string().min(1, "Enter your current password"),
  code: totpCodeSchema,
});

type CodeFormValues = z.infer<typeof codeFormSchema>;

function FactorPassword({ control }: { control: Control<CodeFormValues> }) {
  return (
    <Controller
      control={control}
      name="current_password"
      render={({ field, fieldState }) => (
        <Field data-invalid={fieldState.invalid}>
          <FieldLabel htmlFor={field.name}>Current password</FieldLabel>

          <Input
            {...field}
            {...controlProps(field.name, fieldState)}
            type="password"
            autoComplete="current-password"
          />

          {fieldState.error && (
            <FieldError id={field.name + "-error"} errors={[fieldState.error]} />
          )}
        </Field>
      )}
    />
  );
}

function CodeField({
  control,
  description,
}: {
  control: Control<CodeFormValues>;
  description?: string;
}) {
  return (
    <Controller
      control={control}
      name="code"
      render={({ field, fieldState }) => (
        <Field data-invalid={fieldState.invalid}>
          <FieldLabel htmlFor={field.name}>Authenticator code</FieldLabel>

          <AuthenticatorCode {...field} {...controlProps(field.name, fieldState, !!description)} />

          {description && (
            <FieldDescription id={field.name + "-hint"}>{description}</FieldDescription>
          )}
          {fieldState.error && (
            <FieldError id={field.name + "-error"} errors={[fieldState.error]} />
          )}
        </Field>
      )}
    />
  );
}

/**
 * Open enrollment only after receiving a fresh TOTP secret. Clear it when the dialog
 * closes.
 */
function TotpEnrollment({
  enrollment,
  totpConfirm,
  onDone,
}: {
  enrollment: TotpStartResult;
  totpConfirm: ReturnType<typeof useTotpConfirm>;
  onDone: () => void;
}) {
  const form = useForm<CodeFormValues>({
    resolver: zodResolver(codeFormSchema),
    defaultValues: { current_password: "", code: "" },
  });

  function onSubmit(values: CodeFormValues) {
    totpConfirm.mutate(
      { secret: enrollment.secret, ...values },
      {
        onSuccess: () => {
          toast.success("Two-factor authentication enabled");
          onDone();
        },
        onError: (err) => {
          totpConfirm.reset();
          form.setError("code", {
            message: err instanceof ApiError ? err.message : "Invalid code — try again",
          });
          // `keepError` matters here — resetField clears a field's error by default,
          // which would silently wipe the message just set above in the same tick.
          form.resetField("code", { keepError: true });
        },
      },
    );
  }

  return (
    <form
      className="grid min-w-0 gap-4"
      onSubmit={(e) => void form.handleSubmit(onSubmit)(e)}
      noValidate
    >
      <div className="flex flex-col items-center gap-2">
        {/* A fixed white surface regardless of theme — an inverted
              (light-on-dark) QR isn't reliably scannable by every reader, so
              this deliberately does not follow the app's dark background.
              Sized to the 160px image plus its 12px padding each side. */}
        <div className="flex size-[184px] items-center justify-center border border-border bg-white p-3">
          <img
            src={`data:image/png;base64,${enrollment.qr_png}`}
            alt="QR code for two-factor setup — scan with your authenticator app"
            className="size-40"
          />
        </div>
        <span className="text-sm text-muted-foreground">Scan in your app</span>
      </div>

      <div className="flex min-w-0 flex-col gap-4">
        <div className="flex flex-col gap-1">
          <p className="text-sm font-medium">Or enter this secret manually</p>
          <CopyableCode value={enrollment.secret} label="setup key" />
          <p className="text-xs text-muted-foreground">Confirm within five minutes.</p>
        </div>

        <div className="grid min-w-0 gap-4">
          <FactorPassword control={form.control} />
          <CodeField control={form.control} />
          <div className={dialogActions}>
            <Button
              type="button"
              variant="outline"
              disabled={totpConfirm.isPending}
              onClick={onDone}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={totpConfirm.isPending}>
              {totpConfirm.isPending ? "Confirming…" : "Turn on 2FA"}
            </Button>
          </div>
        </div>
      </div>
    </form>
  );
}

/** Same ownership story as TotpEnrollment above: `totpDisable` is created
 * by TotpCard and reset there when this closes, so the entered code doesn't
 * sit in `totpDisable.variables` afterward. Lower stakes than the shared
 * secret (a TOTP code is single-use and time-limited) but the same leak,
 * and free to close once the pattern is in place. */
function TotpDisableDialog({
  open,
  onOpenChange,
  totpDisable,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  totpDisable: ReturnType<typeof useTotpDisable>;
}) {
  const form = useForm<CodeFormValues>({
    resolver: zodResolver(codeFormSchema),
    defaultValues: { current_password: "", code: "" },
  });

  useEffect(() => {
    if (open) form.reset({ current_password: "", code: "" });
  }, [open, form]);

  function onSubmit(values: CodeFormValues) {
    totpDisable.mutate(values, {
      onSuccess: () => {
        toast.success("Two-factor authentication disabled");
        onOpenChange(false);
      },
      onError: (err) => {
        totpDisable.reset();
        form.setError("code", {
          message: err instanceof ApiError ? err.message : "Invalid code — try again",
        });
        // `keepError` matters here — resetField clears a field's error by default,
        // which would silently wipe the message just set above in the same tick.
        form.resetField("code", { keepError: true });
      },
    });
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!totpDisable.isPending) onOpenChange(next);
      }}
    >
      <DialogContent className={systemDialog}>
        <DialogHeader>
          <DialogTitle>Disable two-factor authentication?</DialogTitle>
          <DialogDescription>
            Password sign-ins will no longer require a code. To switch authenticators, set up 2FA
            again afterward.
          </DialogDescription>
        </DialogHeader>

        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => void form.handleSubmit(onSubmit)(e)}
          noValidate
        >
          <FactorPassword control={form.control} />
          <CodeField control={form.control} />
          <DialogFooter className="m-0 flex-row flex-wrap justify-end border-0 bg-transparent p-0">
            <DialogClose render={<Button type="button" variant="outline" />}>Cancel</DialogClose>
            {/* Use a solid background for this destructive action. */}
            <Button
              type="submit"
              className="bg-destructive text-destructive-solid-foreground hover:bg-destructive/90"
              disabled={totpDisable.isPending}
            >
              {totpDisable.isPending ? "Disabling…" : "Disable 2FA"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function TotpCard({ enabled }: { enabled: boolean }) {
  // All three TOTP mutations are owned here, not inside the dialogs that
  // use them, so this component can reset() the exact instances that hold
  // the secret once a flow ends — see onEnableOpenChange.
  const totpStart = useTotpStart();
  const totpConfirm = useTotpConfirm();
  const totpDisable = useTotpDisable();
  const [enrollment, setEnrollment] = useState<TotpStartResult | null>(null);
  const [disableOpen, setDisableOpen] = useState(false);

  function onStartEnroll() {
    totpStart.mutate(undefined, {
      onSuccess: (data) => {
        setEnrollment(data);
      },
      onError: (err) =>
        toast.error(err instanceof ApiError ? err.message : "Couldn't start setup — try again"),
    });
  }

  function onEnableOpenChange(next: boolean) {
    if (!next) {
      // The secret lives only for the flow's duration — dropped the moment the
      // dialog closes, whether that's a successful confirm, Cancel, Escape, or a
      // click outside.
      setEnrollment(null);
      totpStart.reset();
      totpConfirm.reset();
    }
  }

  function onDisableOpenChange(next: boolean) {
    setDisableOpen(next);
    // Same reasoning, one step down in stakes: drops the entered code from
    // totpDisable.variables rather than leaving it in mutation state.
    if (!next) totpDisable.reset();
  }

  return (
    <SignInRow
      title="Two-factor authentication"
      icon={ShieldCheck}
      status={enabled ? "On" : enrollment ? "Setting up" : "Off"}
    >
      {enabled ? (
        <button className={rowAction} onClick={() => setDisableOpen(true)} aria-label="Disable 2FA">
          Disable
        </button>
      ) : (
        <button
          className={rowAction}
          onClick={onStartEnroll}
          disabled={totpStart.isPending}
          aria-label="Set up 2FA"
        >
          {totpStart.isPending ? "Starting…" : "Set up"}
        </button>
      )}
      {enrollment && (
        <Dialog
          open
          onOpenChange={(next) => {
            if (!totpConfirm.isPending) onEnableOpenChange(next);
          }}
        >
          <DialogContent className={systemDialog}>
            <DialogTitle>Set up two-factor authentication</DialogTitle>
            <TotpEnrollment
              enrollment={enrollment}
              totpConfirm={totpConfirm}
              onDone={() => onEnableOpenChange(false)}
            />
          </DialogContent>
        </Dialog>
      )}
      <TotpDisableDialog
        open={disableOpen}
        onOpenChange={onDisableOpenChange}
        totpDisable={totpDisable}
      />
    </SignInRow>
  );
}

// --- password ------------------------------------------------------------

// Mirrors the server: an 8-character minimum (auth.minPasswordLen), checked here
// only so a too-short password fails before the round trip.
const passwordFormSchema = z
  .object({
    current: z.string().min(1, "Enter your current password"),
    next: z.string().min(8, "Password must be at least 8 characters"),
    confirm: z.string().min(1, "Confirm your new password"),
  })
  .superRefine((values, ctx) => {
    if (values.confirm !== values.next) {
      ctx.addIssue({ code: "custom", message: "Passwords don't match", path: ["confirm"] });
    }
  });

type PasswordFormValues = z.infer<typeof passwordFormSchema>;

function PasswordCard() {
  const [open, setOpen] = useState(false);
  const changePassword = useChangePassword();
  const revokeSessions = useRevokeSessions();
  const form = useForm<PasswordFormValues>({
    resolver: zodResolver(passwordFormSchema),
    defaultValues: { current: "", next: "", confirm: "" },
  });

  function close() {
    setOpen(false);
    form.reset();
    changePassword.reset();
  }
  function onSubmit(values: PasswordFormValues) {
    changePassword.mutate(
      { current_password: values.current, new_password: values.next },
      {
        onSuccess: () => {
          toast.success("Password changed. Other sessions signed out.");
          close();
        },
        onError: (err) => {
          // The only 400 that can still reach here is a wrong current
          // password: length and confirmation are checked above, before
          // anything is sent. Everything else (429 from the shared login
          // throttle, 503) is about the request rather than a field.
          if (err instanceof ApiError && err.status === 400) {
            form.setError("current", { message: err.message });
            form.resetField("current", { keepError: true });
            return;
          }
          toast.error(err instanceof ApiError ? err.message : "Couldn't change the password");
        },
      },
    );
  }

  function onSignOutOthers() {
    revokeSessions.mutate(undefined, {
      onSuccess: () => toast.success("Other sessions signed out"),
      onError: (err) =>
        toast.error(err instanceof ApiError ? err.message : "Couldn't sign the other sessions out"),
    });
  }

  return (
    <>
      <SignInRow title="Password" icon={Lock}>
        <button className={rowAction} onClick={() => setOpen(true)}>
          Change
        </button>
      </SignInRow>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!next && !changePassword.isPending) close();
        }}
      >
        <DialogContent className={systemDialog}>
          <DialogTitle>Change password</DialogTitle>
          <DialogDescription>Changing your password signs out other browsers.</DialogDescription>

          <form
            className="grid gap-4"
            onSubmit={(e) => void form.handleSubmit(onSubmit)(e)}
            noValidate
          >
            <Controller
              control={form.control}
              name="current"
              render={({ field, fieldState }) => (
                <Field data-invalid={fieldState.invalid}>
                  <FieldLabel htmlFor={field.name}>Current password</FieldLabel>

                  <Input
                    {...field}
                    {...controlProps(field.name, fieldState)}
                    type="password"
                    autoComplete="current-password"
                  />

                  {fieldState.error && (
                    <FieldError id={field.name + "-error"} errors={[fieldState.error]} />
                  )}
                </Field>
              )}
            />
            <Controller
              control={form.control}
              name="next"
              render={({ field, fieldState }) => (
                <Field data-invalid={fieldState.invalid}>
                  <FieldLabel htmlFor={field.name}>New password</FieldLabel>

                  <Input
                    {...field}
                    {...controlProps(field.name, fieldState, true)}
                    type="password"
                    autoComplete="new-password"
                  />

                  <FieldDescription id={field.name + "-hint"}>
                    At least 8 characters.
                  </FieldDescription>
                  {fieldState.error && (
                    <FieldError id={field.name + "-error"} errors={[fieldState.error]} />
                  )}
                </Field>
              )}
            />
            <Controller
              control={form.control}
              name="confirm"
              render={({ field, fieldState }) => (
                <Field data-invalid={fieldState.invalid}>
                  <FieldLabel htmlFor={field.name}>Confirm new password</FieldLabel>

                  <Input
                    {...field}
                    {...controlProps(field.name, fieldState)}
                    type="password"
                    autoComplete="new-password"
                  />

                  {fieldState.error && (
                    <FieldError id={field.name + "-error"} errors={[fieldState.error]} />
                  )}
                </Field>
              )}
            />
            <div className={dialogActions}>
              <Button
                type="button"
                variant="outline"
                onClick={close}
                disabled={changePassword.isPending}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={changePassword.isPending}>
                {changePassword.isPending ? "Changing…" : "Change password"}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
      <SignInRow title="Browser sessions" icon={LogOut}>
        <button className={rowAction} onClick={onSignOutOthers} disabled={revokeSessions.isPending}>
          {revokeSessions.isPending ? "Signing out…" : "Sign out others"}
        </button>
      </SignInRow>
    </>
  );
}

function AccountSkeleton() {
  return (
    <div className="flex flex-col" aria-hidden="true">
      {Array.from({ length: 2 }).map((_, i) => (
        <Skeleton key={i} className="m-5 h-12" />
      ))}
    </div>
  );
}

// --- page ------------------------------------------------------------------

export function Account() {
  const me = useMe();

  return (
    <>
      <SystemHeader />
      <div className="system-form min-h-0 flex-1 overflow-y-auto text-base">
        {me.isPending && <AccountSkeleton />}

        {me.isError && me.data === undefined && (
          <div className="p-5">
            <Alert variant="destructive">
              <TriangleAlert />
              <AlertTitle>Couldn&apos;t load your account</AlertTitle>
              <AlertDescription>Try refreshing the page.</AlertDescription>
            </Alert>
          </div>
        )}

        {/* `data !== undefined`, not `isSuccess` — a failed background
          refetch (every TOTP mutation invalidates `me`) flips isSuccess
          false while data is still perfectly good, and unmounting these
          sections mid-flow would throw away the enrollment dialog's state
          along with them. */}
        {me.data !== undefined && (
          <>
            {me.isError && (
              <div className="shrink-0 border-b border-border p-3">
                <StaleDataAlert
                  what="your account"
                  onRetry={() => void me.refetch()}
                  isRetrying={me.isFetching}
                />
              </div>
            )}
            {me.data.auth_method === "oidc" ? (
              <div className="p-5">
                <Alert variant="info">
                  <AlertTitle>
                    {me.data.role === "read" ? "Read-only" : "Administrator"} · Single sign-on
                  </AlertTitle>
                  <AlertDescription>
                    Your identity provider manages your password and multi-factor authentication.
                  </AlertDescription>
                </Alert>
              </div>
            ) : (
              <>
                <section>
                  <div className="flex min-h-17 items-center justify-between gap-3 px-4 sm:px-6 lg:px-16">
                    <h2 className="shrink-0 text-xl font-bold tracking-tight">Sign-in</h2>
                    <span className="text-right text-sm wrap-anywhere text-muted-foreground">
                      {me.data.username} · {me.data.role === "read" ? "Read-only" : "Administrator"}
                    </span>
                  </div>
                  <TotpCard enabled={me.data.totp_enabled} />
                  <PasskeyList />
                  <PasswordCard />
                </section>
                <ApiTokens />
              </>
            )}
          </>
        )}
      </div>
    </>
  );
}
