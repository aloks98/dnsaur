import { systemDialog } from "./system-ui";
import { Fragment, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
} from "@e412/rnui-react";
import { api, ApiError } from "../api/client";
import { authKeys, useMe } from "../hooks/use-auth";

interface OIDCSettings {
  values: Record<string, string>;
  locked: string[];
  has_secret: boolean;
  has_local_admin: boolean;
}

const fields = [
  ["issuer", "Issuer URL", "https://id.example.com"],
  ["dashboard_url", "Dashboard URL", window.location.origin],
  ["client_id", "Client ID", "dnsaur"],
  ["client_secret", "Client secret", ""],
  ["groups_claim", "Groups claim", "groups"],
  ["scopes", "Extra scopes", "profile, groups"],
  ["session_hours", "Session hours", "8"],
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
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent className={systemDialog + " sm:max-w-[640px]"}>
        <DialogHeader>
          <DialogTitle>OpenID Connect</DialogTitle>
          <DialogDescription>
            Manage sign-in for this node. Enforce MFA at the identity provider.
          </DialogDescription>
        </DialogHeader>
        {settings.isPending ? (
          <p>Loading settings…</p>
        ) : settings.isError ? (
          <p role="alert">Couldn’t load OIDC settings.</p>
        ) : (
          <OIDCForm data={settings.data} close={close} />
        )}
      </DialogContent>
    </Dialog>
  );
}

function RecentAuth() {
  return (
    <p className="text-xs text-muted-foreground">
      These changes require provider authentication within the last ten minutes.{" "}
      <a className="underline" href="/api/v1/auth/oidc/start?reauth=1">
        Sign in again
      </a>
    </p>
  );
}

function OIDCForm({ data, close }: { data: OIDCSettings; close: () => void }) {
  const qc = useQueryClient();
  const sso = useMe().data?.auth_method === "oidc";
  const [fallback, setFallback] = useState(false);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const values: Record<string, string> = { auto_provision: "true", ...data.values, ...draft };
  const enabled = values.enabled === "true";
  const locked = (key: string) => data.locked.includes(key);
  const readOnly =
    locked("enabled") && locked("auto_provision") && fields.every(([key]) => locked(key));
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
    const form = new FormData(event.currentTarget);
    update.mutate(String(form.get("current_password") ?? ""));
  }
  function change(key: string, value: string) {
    const next = { ...draft, [key]: value };
    if (value === (data.values[key] ?? (key === "auto_provision" ? "true" : ""))) delete next[key];
    setDraft(next);
  }
  const origin = (values.dashboard_url || window.location.origin).replace(/\/$/, "");
  if (fallback) return <LocalFallback close={close} back={() => setFallback(false)} />;
  return (
    <form onSubmit={save} className="flex flex-col gap-4">
      <label className="flex items-center gap-2 text-sm font-medium">
        <input
          type="checkbox"
          disabled={locked("enabled")}
          checked={enabled}
          onChange={(e) => change("enabled", String(e.target.checked))}
        />
        Enable single sign-on{" "}
        {locked("enabled") && (
          <span className="text-xs text-muted-foreground">Environment override</span>
        )}
      </label>
      <label className="flex items-center gap-2 text-sm font-medium">
        <input
          type="checkbox"
          disabled={locked("auto_provision")}
          checked={values.auto_provision === "true"}
          onChange={(e) => change("auto_provision", String(e.target.checked))}
        />
        Create accounts on first sign-in{" "}
        {locked("auto_provision") && (
          <span className="text-xs text-muted-foreground">Environment override</span>
        )}
      </label>
      <div className="grid gap-3 sm:grid-cols-2">
        {fields.map(([key, label, placeholder]) => {
          const secret = key === "client_secret";
          return (
            <Fragment key={key}>
              {key === "allowed_groups" && (
                <p className="text-xs leading-relaxed text-muted-foreground sm:col-span-2">
                  Separate entries with commas. Users must match an allowed group, verified email or
                  subject. Admin rules grant write access. Leave all allowed lists blank for admins
                  only.
                </p>
              )}
              <div className="flex min-w-0 flex-col gap-1.5">
                <div className="flex items-baseline justify-between gap-1">
                  <label htmlFor={"oidc-" + key} className="text-sm font-medium">
                    {label}
                  </label>
                  {locked(key) && (
                    <span
                      className="text-xs text-muted-foreground"
                      title={"DNSAUR_OIDC_" + key.toUpperCase()}
                    >
                      Environment override
                    </span>
                  )}
                </div>
                <Input
                  id={"oidc-" + key}
                  type={secret ? "password" : "text"}
                  autoComplete={secret ? "new-password" : "off"}
                  value={values[key] ?? ""}
                  disabled={locked(key)}
                  required={
                    enabled &&
                    ["issuer", "dashboard_url", "client_id", "client_secret"].includes(key) &&
                    !(secret && data.has_secret)
                  }
                  placeholder={
                    secret && data.has_secret
                      ? locked(key)
                        ? "Configured"
                        : "Blank keeps current secret"
                      : placeholder
                  }
                  onChange={(e) => change(key, e.target.value)}
                />
              </div>
            </Fragment>
          );
        })}
      </div>
      <div className="flex flex-col gap-1 border border-border bg-muted/30 p-3 text-xs">
        Register this redirect URI at the provider
        <code className="break-all select-all">{origin}/api/v1/auth/oidc/callback</code>
      </div>
      {sso && !data.has_local_admin && (
        <Button type="button" variant="outline" onClick={() => setFallback(true)}>
          Create local administrator
        </Button>
      )}
      {sso && !readOnly && <RecentAuth />}
      {!readOnly && !sso && (
        <label htmlFor="oidc-password" className="flex flex-col gap-1.5 text-sm font-medium">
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
        <p role="alert" className="text-sm text-destructive-foreground">
          {update.error instanceof ApiError ? update.error.message : "Couldn’t save OIDC settings."}
        </p>
      )}
      <DialogFooter>
        <DialogClose render={<Button type="button" variant="outline" />}>
          {readOnly ? "Close" : "Cancel"}
        </DialogClose>
        {!readOnly && (
          <Button type="submit" disabled={update.isPending || Object.keys(draft).length === 0}>
            {update.isPending ? "Saving…" : "Save OIDC"}
          </Button>
        )}
      </DialogFooter>
    </form>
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
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        create.mutate({
          username: String(data.get("username")),
          password: String(data.get("password")),
        });
      }}
    >
      <p className="text-sm">Create a separate administrator for provider outages.</p>
      <RecentAuth />
      <label htmlFor="fallback-user">Local username</label>
      <Input id="fallback-user" name="username" autoComplete="username" required />
      <label htmlFor="fallback-password">Local password</label>
      <Input
        id="fallback-password"
        type="password"
        name="password"
        required
        minLength={8}
        autoComplete="new-password"
      />
      {create.error && (
        <p role="alert">
          {create.error instanceof ApiError ? create.error.message : "Couldn’t create local admin."}
        </p>
      )}
      <DialogFooter>
        <Button type="button" variant="outline" onClick={back}>
          Back
        </Button>
        <Button type="submit" disabled={create.isPending}>
          Create local administrator
        </Button>
      </DialogFooter>
    </form>
  );
}
