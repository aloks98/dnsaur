import { CopyValue, SettingsEditor, SettingSwitch } from "./settings-editor";
import { LockKeyhole } from "lucide-react";
import { dialogActions, systemDialog } from "./system-ui";
import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { api, ApiError } from "../api/client";
import { authKeys, useMe } from "../hooks/use-auth";

interface OIDCSettings {
  values: Record<string, string>;
  locked: string[];
  has_secret: boolean;
  has_local_admin: boolean;
}

const providerFields = [
  ["issuer", "Issuer URL", "https://id.example.com"],
  ["dashboard_url", "Dashboard URL", window.location.origin],
  ["client_id", "Client ID", "dnsaur"],
  ["client_secret", "Client secret", ""],
  ["groups_claim", "Groups claim", "groups"],
  ["scopes", "Extra scopes", "profile, groups"],
  ["session_hours", "Session hours", "8"],
] as const;
const accessFields = [
  ["allowed_groups", "Allowed groups", "operators, viewers"],
  ["admin_groups", "Admin groups", "operators"],
  ["allowed_emails", "Allowed emails", "Verified addresses"],
  ["admin_emails", "Admin emails", "Verified addresses"],
  ["allowed_subjects", "Allowed subjects", "Exact sub claims"],
  ["admin_subjects", "Admin subjects", "Exact sub claims"],
] as const;

const endpoint = "/settings/oidc";
const queryKey = ["oidc-settings"];

export function OIDCDialog({ close }: { close: () => void }) {
  const settings = useQuery({
    queryKey,
    queryFn: () => api.get<OIDCSettings>(endpoint),
    gcTime: 0,
  });
  if (settings.data) return <OIDCForm data={settings.data} close={close} />;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent className={systemDialog}>
        <DialogTitle>Single sign-on</DialogTitle>
        {settings.isError ? (
          <p role="alert">Couldn’t load sign-in settings.</p>
        ) : (
          <output>Loading settings…</output>
        )}
      </DialogContent>
    </Dialog>
  );
}

function RecentAuth() {
  return (
    <p className="text-sm text-muted-foreground">
      Your provider sign-in must be under 10 minutes old.{" "}
      <a
        className="font-medium text-primary hover:underline"
        href="/api/v1/auth/oidc/start?reauth=1"
      >
        Sign in again
      </a>
    </p>
  );
}

const fields = [...providerFields, ...accessFields];

function OIDCForm({ data, close }: { data: OIDCSettings; close: () => void }) {
  const qc = useQueryClient();
  const sso = useMe().data?.auth_method === "oidc";
  const [tab, setTab] = useState("Provider");
  const [step, setStep] = useState<"edit" | "review" | "fallback">("edit");
  const [problem, setProblem] = useState<{ key: string; message: string }>();
  const [draft, setDraft] = useState<Record<string, string>>({});
  const values: Record<string, string> = { auto_provision: "true", ...data.values, ...draft };
  const enabled = values.enabled === "true";
  const locked = (key: string) => data.locked.includes(key);
  const savedSecret = data.has_secret && !("issuer" in draft);
  const update = useMutation({
    gcTime: 0,
    mutationFn: (password: string) =>
      api.put<void>(endpoint, { current_password: sso ? undefined : password, values: draft }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: authKeys.setup });
      if (sso) void qc.invalidateQueries({ queryKey: authKeys.me });
      toast.success(sso ? "Settings saved. Sign in again." : "OIDC settings saved");
      close();
    },
  });
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (update.isPending) return;
    const form = new FormData(event.currentTarget);
    update.mutate(String(form.get("current_password") ?? ""));
  }
  function change(key: string, value: string) {
    const next = { ...draft, [key]: value };
    if (value === (data.values[key] ?? (key === "auto_provision" ? "true" : ""))) delete next[key];
    setProblem(undefined);
    setDraft(next);
  }
  const origin = (values.dashboard_url || window.location.origin).replace(/\/$/, "");
  const callback = origin + "/api/v1/auth/oidc/callback";
  const required = (key: string) =>
    (key === "client_secret" && "issuer" in draft && data.has_secret) ||
    (enabled &&
      ["issuer", "dashboard_url", "client_id", "client_secret"].includes(key) &&
      !(key === "client_secret" && savedSecret));
  const allowed = accessFields.filter(([key]) => key.startsWith("allowed_") && values[key]?.trim());
  const admins = accessFields.filter(([key]) => key.startsWith("admin_") && values[key]?.trim());

  function review() {
    const missing = providerFields.find(([key]) => required(key) && !values[key]?.trim());
    const hours = Number(values.session_hours || 8);
    let issue;
    if (missing) issue = { key: missing[0], message: "Enter a value for " + missing[1] + "." };
    else if (enabled && (!Number.isInteger(hours) || hours < 1 || hours > 720))
      issue = { key: "session_hours", message: "Use 1 to 720 hours." };
    else if (enabled && !allowed.length && !admins.length)
      issue = { key: "allowed_groups", message: "Add at least one access rule." };
    if (issue) {
      setTab(issue.key === "allowed_groups" ? "Access rules" : "Provider");
      setProblem(issue);
      return;
    }
    setStep("review");
  }

  if (step === "fallback") return <LocalFallback close={close} back={() => setStep("edit")} />;
  if (step === "review")
    return (
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open && !update.isPending) {
            update.reset();
            setStep("edit");
          }
        }}
      >
        <DialogContent className={systemDialog}>
          <DialogTitle>Confirm single sign-on changes</DialogTitle>
          <form onSubmit={save} className="grid min-w-0 gap-4 text-sm">
            {enabled ? (
              <div className="grid gap-2 wrap-anywhere">
                <p>
                  {allowed.length
                    ? "People matching an allowed rule can sign in."
                    : "Only administrators can sign in."}{" "}
                  {admins.length > 0 && "Admin rules grant administrator access."}
                </p>
                <dl className="grid gap-1">
                  {fields.map(
                    ([key, label]) =>
                      (((key.startsWith("admin_") || key.startsWith("allowed_")) &&
                        !!values[key]) ||
                        key in draft) && (
                        <div key={key} className="grid grid-cols-[40%_1fr] gap-3">
                          <dt className="font-medium">{label}</dt>
                          <dd>{key === "client_secret" ? "Updated" : values[key] || "Cleared"}</dd>
                        </div>
                      ),
                  )}
                </dl>
                {"auto_provision" in draft && (
                  <p>
                    Account creation on first sign-in is{" "}
                    {values.auto_provision === "true" ? "on" : "off"}.
                  </p>
                )}
              </div>
            ) : (
              <p>Single sign-on will be off. Users will need another way to sign in.</p>
            )}
            {sso ? (
              <RecentAuth />
            ) : (
              <label className="grid gap-1 font-medium" htmlFor="oidc-password">
                Current local password
                <Input
                  id="oidc-password"
                  type="password"
                  name="current_password"
                  autoComplete="current-password"
                  required
                />
              </label>
            )}
            {update.error && (
              <p role="alert" className="text-destructive-foreground">
                {update.error instanceof ApiError
                  ? update.error.message
                  : "Couldn’t save sign-in settings."}
              </p>
            )}
            <div className={dialogActions}>
              <Button
                type="button"
                variant="outline"
                disabled={update.isPending}
                onClick={() => {
                  update.reset();
                  setStep("edit");
                }}
              >
                Back
              </Button>
              <Button type="submit" disabled={update.isPending}>
                {update.isPending ? "Saving…" : "Save changes"}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    );

  function field([key, label, placeholder]: (typeof fields)[number]) {
    const secret = key === "client_secret";
    const error = problem?.key === key ? problem.message : undefined;
    return (
      <div key={key} className="flex min-w-0 flex-col gap-1 text-sm">
        <div className="flex flex-wrap items-center justify-between gap-1">
          <label htmlFor={"oidc-" + key} className="font-medium">
            {label}
          </label>
          {locked(key) && (
            <span
              className="flex items-center gap-1 text-xs text-muted-foreground"
              title={"DNSAUR_OIDC_" + key.toUpperCase()}
            >
              <LockKeyhole size={12} />
              Set by environment
            </span>
          )}
        </div>
        <Input
          id={"oidc-" + key}
          type={secret ? "password" : "text"}
          autoComplete={secret ? "new-password" : "off"}
          value={values[key] ?? ""}
          disabled={locked(key)}
          required={required(key)}
          aria-invalid={!!error}
          aria-describedby={error ? "oidc-problem" : undefined}
          ref={(node) => {
            if (node && error) {
              node.focus();
              node.scrollIntoView?.({ block: "center" });
            }
          }}
          placeholder={
            secret && savedSecret
              ? locked(key)
                ? "Configured"
                : "Leave blank to keep saved secret"
              : placeholder
          }
          onChange={(event) => change(key, event.target.value)}
        />
        {error && (
          <p role="alert" id="oidc-problem" className="text-destructive-foreground">
            {error}
          </p>
        )}
      </div>
    );
  }
  const provider = (
    <div className="grid gap-3">
      <SettingSwitch
        title="Enable OpenID Connect"
        description="Manage multi-factor authentication at your provider."
        locked={locked("enabled")}
        checked={enabled}
        change={(on) => change("enabled", String(on))}
      />
      {providerFields.slice(0, 2).map(field)}
      <div className="grid gap-3 sm:grid-cols-2">{providerFields.slice(2, 4).map(field)}</div>
      <div className="grid gap-3 sm:grid-cols-3">{providerFields.slice(4).map(field)}</div>
      <div className="flex min-w-0 items-center justify-between gap-2 bg-card py-2 pr-1 pl-3">
        <div className="grid min-w-0 gap-1 text-sm font-medium">
          Register this redirect URI at your provider
          <code className="text-sm font-normal wrap-anywhere select-all">{callback}</code>
        </div>
        <CopyValue value={callback} label="Copy redirect URI" />
      </div>
      {sso && !data.has_local_admin && (
        <div className="flex flex-wrap items-center justify-between text-sm">
          <span className="text-muted-foreground">No local administrator</span>
          <button
            type="button"
            className="min-h-11 font-medium text-primary hover:underline"
            onClick={() => setStep("fallback")}
          >
            Create local administrator
          </button>
        </div>
      )}
    </div>
  );
  const access = (
    <div className="grid gap-3">
      <SettingSwitch
        title="Create accounts on first sign-in"
        locked={locked("auto_provision")}
        checked={values.auto_provision === "true"}
        change={(on) => change("auto_provision", String(on))}
      />
      <p className="text-sm text-muted-foreground">
        Separate entries with commas. A match on any allowed list grants access. Leave all three
        blank for admins only.
      </p>
      <div className="grid gap-3 sm:grid-cols-2">{accessFields.map(field)}</div>
    </div>
  );
  return (
    <SettingsEditor
      title="Single sign-on"
      wide
      tab={tab}
      select={setTab}
      dirty={Object.keys(draft).length > 0}
      close={close}
      review={review}
      panels={[
        ["Provider", provider],
        ["Access rules", access],
      ]}
    />
  );
}

function LocalFallback({ close, back }: { close: () => void; back: () => void }) {
  const create = useMutation({
    gcTime: 0,
    mutationFn: (values: { username: string; password: string }) =>
      api.put<void>("/settings/local-admin", values),
    onSuccess: () => {
      toast.success("Local administrator created");
      close();
    },
  });
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !create.isPending) back();
      }}
    >
      <DialogContent className={systemDialog}>
        <DialogTitle>Create local administrator</DialogTitle>
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (create.isPending) return;
            const data = new FormData(e.currentTarget);
            create.mutate({
              username: String(data.get("username")),
              password: String(data.get("password")),
            });
          }}
        >
          <p className="text-sm">Use this account if the sign-in provider is unavailable.</p>
          <label htmlFor="fallback-user">Local username</label>
          <Input id="fallback-user" name="username" autoComplete="username" required />
          <label htmlFor="fallback-password">Local password</label>
          <Input
            id="fallback-password"
            type="password"
            name="password"
            required
            placeholder="At least 8 characters"
            minLength={8}
            autoComplete="new-password"
          />
          <RecentAuth />
          {create.error && (
            <p role="alert">
              {create.error instanceof ApiError
                ? create.error.message
                : "Couldn’t create local admin."}
            </p>
          )}
          <div className={dialogActions}>
            <Button type="button" variant="outline" disabled={create.isPending} onClick={back}>
              Back
            </Button>
            <Button type="submit" disabled={create.isPending}>
              {create.isPending ? "Creating…" : "Create administrator"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
