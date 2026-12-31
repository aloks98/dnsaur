import { useState, useEffect, useRef, type ReactNode } from "react";
import {
  Check,
  CircleCheck,
  Copy,
  Ellipsis,
  Info,
  KeyRound,
  Plus,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import { toast } from "sonner";
import { useForm, Controller } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import {
  Empty,
  EmptyMedia,
  EmptyHeader,
  EmptyTitle,
  EmptyDescription,
} from "@/components/ui/empty";
import { Field, FieldLabel, FieldError } from "@/components/ui/field";
import { controlProps } from "@/lib/field";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Skeleton } from "@/components/ui/skeleton";
import { ApiError } from "../api/client";
import { API_TOKEN_SCOPES, type ApiToken } from "../api/types";
import { useCreateToken, useRevokeToken, useTokens } from "../hooks/use-tokens";
import { formatDuration, relativeTime } from "../lib/format";
import { requiredText } from "../lib/schemas";
import { StaleDataAlert } from "../components/stale-data-alert";
import { systemDialog, dialogActions, rowAction } from "../components/system-ui";
import { ConfirmDestructiveDialog } from "./dialogs";

const scopes: Record<ApiToken["scope"], string> = {
  read: "REST read-only",
  write: "REST read & write",
  "mcp:read": "MCP read-only",
  "mcp:write": "MCP read & write",
};
// The expiry options, as day counts.
const EXPIRY_OPTIONS: { value: string; label: string; days: number }[] = [
  { value: "never", label: "Never", days: 0 },
  { value: "30", label: "30 days", days: 30 },
  { value: "90", label: "90 days", days: 90 },
  { value: "365", label: "1 year", days: 365 },
];

const DAY_MS = 24 * 60 * 60 * 1000;

/** Unix ms the token should stop working, or undefined for never — the
 * shape POST /tokens takes, where the field is simply absent. */
function expiresAtFor(option: string): number | undefined {
  const days = EXPIRY_OPTIONS.find((o) => o.value === option)?.days ?? 0;
  return days === 0 ? undefined : Date.now() + days * DAY_MS;
}

/** What the Expires column says. `0` is the server's "never", and every
 * token created before the field existed carries it. */
function expiresLabel(expiresAt: number): string {
  if (!expiresAt) return "never";
  const remaining = expiresAt - Date.now();
  return remaining <= 0 ? "expired" : `in ${formatDuration(remaining)}`;
}

const tokenFormSchema = z.object({
  name: requiredText("Name is required"),
  scope: z.enum(API_TOKEN_SCOPES),
  expiresIn: z.string(),
});

type TokenFormValues = z.infer<typeof tokenFormSchema>;

// Default to read access explicitly because omitting the scope grants write access.
function tokenFormDefaults(): TokenFormValues {
  return { name: "", scope: "read", expiresIn: "never" };
}

function NewTokenDialog({ onClose }: { onClose: (id?: number) => void }) {
  const create = useCreateToken();
  const [confirm, setConfirm] = useState(false);
  const [copy, setCopy] = useState<"idle" | "copied" | "failed">("idle");
  const form = useForm<TokenFormValues>({
    resolver: zodResolver(tokenFormSchema),
    defaultValues: tokenFormDefaults(),
  });

  function submit(values: TokenFormValues) {
    if (create.isPending || create.data) return;
    create.mutate({
      name: values.name.trim(),
      scope: values.scope,
      expires_at: expiresAtFor(values.expiresIn),
    });
  }
  function finish() {
    onClose(create.data?.id);
    // useCreateToken has gcTime 0. Release its only reference to the plaintext.
    create.reset();
  }
  async function copyToken(secret: string) {
    try {
      await navigator.clipboard.writeText(secret);
      setCopy("copied");
      toast.success("Token copied");
    } catch {
      setCopy("failed");
      toast.error("Couldn't copy the token");
    }
  }
  const result = create.data;
  const actionRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (result) actionRef.current?.focus();
  }, [result, confirm]);
  const input = create.variables;
  const saved = (
    <Button
      type="button"
      variant={copy === "copied" || confirm ? "default" : "outline"}
      onClick={finish}
    >
      I&apos;ve saved it
    </Button>
  );
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (open || create.isPending) return;
        if (result) setConfirm(!confirm);
        else finish();
      }}
    >
      <DialogContent
        className={cn(systemDialog, result && !confirm && "sm:max-w-[480px]")}
        showCloseButton={!create.isPending && (!result || confirm)}
      >
        {confirm ? (
          <>
            <DialogTitle>Have you saved the token?</DialogTitle>
            <p>Once you close this dialog, you can’t view the token again.</p>
            <div className={dialogActions}>
              <Button
                type="button"
                variant="outline"
                ref={actionRef}
                onClick={() => setConfirm(false)}
              >
                Back to token
              </Button>
              {saved}
            </div>
          </>
        ) : result && input ? (
          <>
            <DialogTitle className="flex items-center gap-2">
              <CircleCheck className="text-success" size={21} /> API token created
            </DialogTitle>
            <div className="wrap-anywhere">
              <p className="font-medium">{input.name}</p>
              <p className="mt-1 text-sm text-muted-foreground">
                {scopes[input.scope]} ·{" "}
                {input.expires_at ? "Expires " + expiresLabel(input.expires_at) : "Never expires"}
              </p>
            </div>
            <div>
              <p>Save this token now. You won’t be able to view it again.</p>
              <code className="mt-3 block border border-input bg-white p-3 text-sm break-all select-all dark:bg-card">
                {result.token}
              </code>
              {copy === "failed" && (
                <p role="alert" className="mt-2 text-sm text-destructive-foreground">
                  Select the token above and copy it manually.
                </p>
              )}
            </div>
            <div className={dialogActions}>
              <Button
                type="button"
                ref={actionRef}
                variant={copy === "copied" ? "outline" : "default"}
                onClick={() => void copyToken(result.token)}
              >
                {copy === "copied" ? (
                  <>
                    <Check /> Copied
                  </>
                ) : (
                  <>
                    <Copy /> Copy token
                  </>
                )}
              </Button>
              {saved}
            </div>
          </>
        ) : (
          <>
            <DialogTitle>New API token</DialogTitle>

            <form onSubmit={form.handleSubmit(submit)} noValidate>
              <fieldset disabled={create.isPending} className="grid min-w-0 gap-5">
                <Controller
                  control={form.control}
                  name="name"
                  render={({ field, fieldState }) => (
                    <Field data-invalid={fieldState.invalid}>
                      <FieldLabel htmlFor={field.name}>Token name</FieldLabel>

                      <Input
                        {...field}
                        {...controlProps(field.name, fieldState)}
                        placeholder="Home Assistant"
                        autoComplete="off"
                      />

                      {fieldState.error && (
                        <FieldError id={field.name + "-error"} errors={[fieldState.error]} />
                      )}
                    </Field>
                  )}
                />
                <Controller
                  control={form.control}
                  name="scope"
                  render={({ field, fieldState }) => (
                    <Field data-invalid={fieldState.invalid}>
                      <FieldLabel htmlFor={field.name}>Scope</FieldLabel>

                      <NativeSelect {...field} {...controlProps(field.name, fieldState)}>
                        {API_TOKEN_SCOPES.map((scope) => (
                          <NativeSelectOption key={scope} value={scope}>
                            {scopes[scope]}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    </Field>
                  )}
                />
                <Controller
                  control={form.control}
                  name="expiresIn"
                  render={({ field, fieldState }) => (
                    <Field data-invalid={fieldState.invalid}>
                      <FieldLabel htmlFor={field.name}>Expires</FieldLabel>

                      <NativeSelect {...field} {...controlProps(field.name, fieldState)}>
                        {EXPIRY_OPTIONS.map((o) => (
                          <NativeSelectOption key={o.value} value={o.value}>
                            {o.label}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    </Field>
                  )}
                />
                <p className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Info size={17} className="shrink-0" />
                  Copy the token when it appears. You’ll only see it once.
                </p>
                {create.error && (
                  <p role="alert" className="text-sm text-destructive-foreground">
                    {create.error instanceof ApiError
                      ? create.error.message
                      : "Couldn't create the token"}
                  </p>
                )}
                <div className={dialogActions}>
                  <Button type="button" variant="outline" onClick={finish}>
                    Cancel
                  </Button>
                  <Button type="submit">{create.isPending ? "Creating…" : "Create token"}</Button>
                </div>
              </fieldset>
            </form>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

const grid =
  "md:grid md:grid-cols-[minmax(0,1.5fr)_minmax(9rem,1.2fr)_0.75fr_0.9fr_0.85fr_4rem] md:items-center md:gap-3";
const gutter = "px-4 sm:px-6 lg:px-16";

function TokenDetails({
  token,
  close,
  revoke,
}: {
  token: ApiToken;
  close: () => void;
  revoke: () => void;
}) {
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent className={systemDialog}>
        <DialogTitle>{token.name}</DialogTitle>
        <dl className="grid grid-cols-[auto_1fr] gap-4 text-sm [&>dt]:text-muted-foreground [&>dd]:text-right [&>dd]:font-medium">
          <dt>Scope</dt>
          <dd>{scopes[token.scope]}</dd>
          <dt>Created</dt>
          <dd>{new Date(token.created_at).toLocaleString()}</dd>
          <dt>Last used</dt>
          <dd>{token.last_used ? new Date(token.last_used).toLocaleString() : "Never"}</dd>
          <dt>Expires</dt>
          <dd>{token.expires_at ? new Date(token.expires_at).toLocaleString() : "Never"}</dd>
        </dl>
        <button
          className="flex items-center gap-3 border-t pt-4 font-medium text-destructive-foreground"
          onClick={revoke}
        >
          <Trash2 size={16} />
          Revoke token
        </button>
      </DialogContent>
    </Dialog>
  );
}

export function ApiTokens() {
  const tokens = useTokens();
  const revoke = useRevokeToken();
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<number>();
  const [details, setDetails] = useState<ApiToken | null>(null);
  const [target, setTarget] = useState<ApiToken | null>(null);
  let body: ReactNode;
  if (tokens.isPending) body = <Skeleton className="h-20" />;
  else if (!tokens.data)
    body = (
      <Alert variant="destructive">
        <TriangleAlert />
        <AlertTitle>Couldn't load API tokens</AlertTitle>
        <AlertDescription>Try refreshing the page.</AlertDescription>
      </Alert>
    );
  else if (!tokens.data.length)
    body = (
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <KeyRound />
          </EmptyMedia>
          <EmptyTitle>No API tokens yet</EmptyTitle>
          <EmptyDescription>
            Create a token to let a script or tool call the dnsaur API on your behalf.
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  else
    body = (
      <>
        <div
          className={cn(
            grid,
            gutter,
            "hidden min-h-10 border-y bg-card text-xs font-medium text-muted-foreground",
          )}
        >
          <span>Token name</span>
          <span>Scope</span>
          <span>Created</span>
          <span>Last used</span>
          <span>Expires</span>
        </div>
        {tokens.data.map((t) => (
          <div
            data-slot="token-row"
            key={t.id}
            className={cn(
              grid,
              gutter,
              "relative min-h-15.5 border-b py-4 text-sm max-md:pr-16 md:py-2",
              t.id === created && "bg-accent",
            )}
          >
            <p className="text-sm font-medium wrap-anywhere max-md:mb-1">{t.name}</p>
            <p>{scopes[t.scope]}</p>
            <span
              className="hidden text-muted-foreground md:block"
              title={new Date(t.created_at).toLocaleString()}
            >
              {relativeTime(t.created_at)}
            </span>
            <span
              className="text-xs text-muted-foreground md:text-sm"
              title={t.last_used ? new Date(t.last_used).toLocaleString() : undefined}
            >
              {t.last_used > 0 && <span className="md:hidden">Used </span>}
              {t.last_used ? (
                relativeTime(t.last_used)
              ) : (
                <>
                  Never<span className="md:hidden"> used</span>
                </>
              )}
            </span>
            <span
              className="text-xs text-muted-foreground md:text-sm md:text-foreground"
              title={t.expires_at ? new Date(t.expires_at).toLocaleString() : undefined}
            >
              <span className="md:hidden">
                {" "}
                · {expiresLabel(t.expires_at).startsWith("in ") ? "Expires " : ""}
              </span>
              {t.expires_at ? (
                expiresLabel(t.expires_at)
              ) : (
                <>
                  Never<span className="md:hidden"> expires</span>
                </>
              )}
            </span>
            <button
              type="button"
              className={cn(
                rowAction,
                "hidden justify-self-end text-destructive-foreground md:block md:-mr-3",
              )}
              aria-label={"Revoke " + t.name}
              onClick={() => setTarget(t)}
            >
              Revoke
            </button>
            <button
              type="button"
              className="absolute top-1/2 right-4 grid size-11 -translate-y-1/2 place-items-center text-primary md:hidden"
              aria-label={"Details for " + t.name}
              onClick={() => setDetails(t)}
            >
              <Ellipsis size={18} />
            </button>
          </div>
        ))}
      </>
    );
  return (
    <section>
      <div
        className={cn(gutter, "flex min-h-16.5 items-center justify-between gap-3 max-md:min-h-19")}
      >
        <h2 className="text-xl font-bold tracking-tight">API tokens</h2>
        <Button type="button" className="px-5" onClick={() => setCreating(true)}>
          <Plus />
          New token
        </Button>
      </div>
      {tokens.isError && tokens.data && (
        <StaleDataAlert
          what="API tokens"
          onRetry={() => void tokens.refetch()}
          isRetrying={tokens.isFetching}
        />
      )}
      {body}
      {creating && (
        <NewTokenDialog
          onClose={(id) => {
            setCreating(false);
            if (id) setCreated(id);
          }}
        />
      )}
      {details && (
        <TokenDetails
          token={details}
          close={() => setDetails(null)}
          revoke={() => {
            setDetails(null);
            setTarget(details);
          }}
        />
      )}
      <ConfirmDestructiveDialog
        open={!!target}
        onOpenChange={(open) => {
          if (!open) setTarget(null);
        }}
        title="Revoke this token?"
        description={
          target && (
            <>
              <strong className="wrap-anywhere">{target.name}</strong> stops working immediately.
              Anything using it needs a new token.
            </>
          )
        }
        confirmLabel="Revoke token"
        pendingLabel="Revoking…"
        isPending={revoke.isPending}
        onConfirm={() =>
          target &&
          revoke.mutate(target.id, {
            onSuccess: () => {
              toast.success("Token revoked");
              setTarget(null);
            },
            onError: () => toast.error("Couldn't revoke " + target.name),
          })
        }
      />
    </section>
  );
}
