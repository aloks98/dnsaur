import { useState, type FormEvent, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Fingerprint, Pencil, Trash2 } from "lucide-react";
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
import { toast } from "sonner";
import { api, ApiError } from "../api/client";
import { authKeys, isSessionData, useMe } from "../hooks/use-auth";
import { relativeTime } from "../lib/format";

const endpoint = "/auth/passkeys";
const settings = "/settings/passkeys";
const keysQuery = ["passkeys"];
const configQuery = ["passkey-settings"];
type Key = { id: number; name: string; rp_id: string; created_at: number; last_used: number };
type Config = { values: { enabled?: string; origin?: string }; locked: string[] };
type Proof = { current_password: string; totp_code?: string };

function supported() {
  return (
    window.isSecureContext &&
    typeof PublicKeyCredential !== "undefined" &&
    typeof PublicKeyCredential.parseCreationOptionsFromJSON === "function" &&
    typeof PublicKeyCredential.parseRequestOptionsFromJSON === "function" &&
    typeof PublicKeyCredential.prototype.toJSON === "function"
  );
}

async function signIn() {
  const options = await api.post<{ publicKey: PublicKeyCredentialRequestOptionsJSON }>(
    endpoint + "/login/start",
  );
  const credential = await navigator.credentials.get({
    publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options.publicKey),
  });
  if (!(credential instanceof PublicKeyCredential)) throw new Error();
  await api.post(endpoint + "/login/finish", credential.toJSON());
}

export function PasskeyLogin() {
  const qc = useQueryClient();
  const login = useMutation({
    mutationFn: signIn,
    onSuccess: () => {
      qc.removeQueries({ predicate: (q) => isSessionData(q.queryKey) });
      return qc.invalidateQueries({ queryKey: authKeys.me });
    },
  });
  if (!supported()) return null;
  return (
    <>
      <Button
        type="button"
        variant="outline"
        disabled={login.isPending}
        onClick={() => login.mutate()}
      >
        <Fingerprint aria-hidden />
        {login.isPending ? "Waiting for passkey…" : "Sign in with a passkey"}
      </Button>
      {login.error && (
        <p role="alert" className="text-sm text-destructive-foreground">
          {login.error.name === "NotAllowedError"
            ? "Passkey sign-in canceled. Try again or use your password."
            : "Passkey sign-in failed. Try again or use your password."}
        </p>
      )}
    </>
  );
}

function useConfig() {
  return useQuery({ queryKey: configQuery, queryFn: () => api.get<Config>(settings) });
}

function KeyDialog({
  title,
  description,
  action,
  confirm = true,
  close,
  submit,
  children,
}: {
  title: string;
  description: string;
  action?: string;
  confirm?: boolean;
  close: () => void;
  submit: (form: FormData, proof: Proof) => Promise<void>;
  children: ReactNode;
}) {
  const me = useMe().data;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    setBusy(true);
    setError("");
    try {
      await submit(data, {
        current_password: String(data.get("password") ?? ""),
        totp_code: data.get("code")?.toString(),
      });
      close();
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.message
          : err instanceof DOMException && err.name === "NotAllowedError"
            ? "Registration canceled."
            : "Could not complete the passkey request.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <form className="flex flex-col gap-4 text-sm" onSubmit={save}>
          {children}
          {action && confirm && (
            <>
              <label htmlFor="passkey-password" className="grid gap-1.5">
                Current password
                <Input
                  id="passkey-password"
                  name="password"
                  type="password"
                  autoComplete="current-password"
                  required
                />
              </label>
              {me?.totp_enabled && (
                <label htmlFor="passkey-code" className="grid gap-1.5">
                  Authenticator code
                  <Input
                    id="passkey-code"
                    name="code"
                    autoComplete="one-time-code"
                    inputMode="numeric"
                    pattern="[0-9]{6}"
                    required
                  />
                </label>
              )}
            </>
          )}
          {error && (
            <p role="alert" className="text-destructive-foreground">
              {error}
            </p>
          )}
          <DialogFooter>
            <DialogClose render={<Button type="button" variant="outline" disabled={busy} />}>
              {action ? "Cancel" : "Close"}
            </DialogClose>
            {action && (
              <Button type="submit" disabled={busy}>
                {busy ? "Working…" : action}
              </Button>
            )}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function PasskeySettings({ close }: { close: () => void }) {
  const qc = useQueryClient();
  const { data, isError } = useConfig();
  const pinned = (key: string) => data?.locked.includes(key);
  const readOnly = pinned("enabled") && pinned("origin");
  async function save(form: FormData, proof: Proof) {
    const values: Config["values"] = {};
    if (!pinned("enabled")) values.enabled = String(form.has("enabled"));
    if (!pinned("origin")) values.origin = String(form.get("origin")).trim();
    await api.put(settings, { values, ...proof });
    void qc.invalidateQueries({ queryKey: configQuery });
    void qc.invalidateQueries({ queryKey: authKeys.setup });
    if (values.enabled === "false") void qc.invalidateQueries({ queryKey: authKeys.me });
    toast.success("Passkey settings saved");
  }
  return (
    <KeyDialog
      title="Passkeys"
      description="Use the HTTPS address of this dashboard. Disabling passkeys signs out passkey sessions and keeps registered keys."
      submit={save}
      close={close}
      action={data && !readOnly ? "Save passkeys" : undefined}
    >
      {data ? (
        <>
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              name="enabled"
              defaultChecked={data.values.enabled === "true"}
              disabled={pinned("enabled")}
            />{" "}
            Enable passkeys
          </label>
          <label htmlFor="passkey-origin" className="grid gap-1.5">
            Dashboard origin
            <Input
              type="url"
              id="passkey-origin"
              name="origin"
              placeholder="https://dns.example.com"
              defaultValue={data.values.origin ?? window.location.origin}
              disabled={pinned("origin")}
            />
          </label>
          {data.locked.length > 0 && (
            <p className="text-xs text-muted-foreground">
              Disabled fields are managed by environment variables.
            </p>
          )}
        </>
      ) : isError ? (
        <p role="alert">Couldn’t load settings.</p>
      ) : (
        <p>Loading…</p>
      )}
    </KeyDialog>
  );
}

type Edit = { mode: "add" } | { mode: "rename" | "remove"; key: Key };

export function PasskeyList() {
  const qc = useQueryClient();
  const config = useConfig();
  const keys = useQuery({ queryKey: keysQuery, queryFn: () => api.get<Key[]>(endpoint) });
  const [edit, setEdit] = useState<Edit | null>(null);
  const cfg = config.data?.values;
  const ready =
    cfg?.enabled === "true" &&
    supported() &&
    cfg.origin &&
    URL.canParse(cfg.origin) &&
    new URL(cfg.origin).origin === window.location.origin;
  async function save(form: FormData, proof: Proof) {
    if (!edit) return;
    const name = String(form.get("name") ?? "").trim();
    if (edit.mode === "add") {
      const options = await api.post<{ publicKey: PublicKeyCredentialCreationOptionsJSON }>(
        endpoint + "/register/start",
        { name, ...proof },
      );
      const credential = await navigator.credentials.create({
        publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options.publicKey),
      });
      if (!(credential instanceof PublicKeyCredential)) throw new Error();
      await api.post(endpoint + "/register/finish", credential.toJSON());
    } else if (edit.mode === "rename") {
      await api.put(endpoint + "/" + edit.key.id, { name });
    } else {
      await api.post(endpoint + "/" + edit.key.id + "/revoke", proof);
    }
    void qc.invalidateQueries({ queryKey: authKeys.setup });
    if (edit.mode === "remove") void qc.invalidateQueries({ queryKey: authKeys.me });
    void qc.invalidateQueries({ queryKey: keysQuery });
  }
  const removal = edit?.mode === "remove";
  return (
    <div className="flex flex-col gap-3 p-5 text-sm">
      {keys.isError || config.isError ? (
        <p role="alert">Couldn’t load passkeys.</p>
      ) : config.isPending || keys.isPending ? (
        <p>Loading…</p>
      ) : ready ? (
        <Button
          type="button"
          variant="outline"
          className="self-end"
          onClick={() => setEdit({ mode: "add" })}
        >
          Add passkey
        </Button>
      ) : (
        <p className="text-muted-foreground">
          {cfg?.enabled === "true"
            ? "Open the configured dashboard origin in a browser that supports passkeys."
            : "Enable passkeys in Settings to register a device."}
        </p>
      )}
      {keys.data?.map((key) => (
        <div key={key.id} className="flex items-center gap-2 border-t border-border pt-3">
          <div className="min-w-0 flex-1">
            <p className="truncate font-medium">{key.name}</p>
            <p className="text-xs text-muted-foreground">
              {key.rp_id} · Created {new Date(key.created_at).toLocaleDateString()} · Last used{" "}
              {relativeTime(key.last_used)}
            </p>
          </div>
          <Button
            variant="ghost"
            type="button"
            size="icon"
            aria-label={"Rename " + key.name}
            onClick={() => setEdit({ mode: "rename", key })}
          >
            <Pencil />
          </Button>
          <Button
            variant="ghost"
            type="button"
            size="icon"
            aria-label={"Remove " + key.name}
            onClick={() => setEdit({ mode: "remove", key })}
          >
            <Trash2 />
          </Button>
        </div>
      ))}
      {edit && (
        <KeyDialog
          title={
            removal ? "Remove passkey" : edit.mode === "add" ? "Add passkey" : "Rename passkey"
          }
          action={
            removal ? "Remove passkey" : edit.mode === "add" ? "Register passkey" : "Save name"
          }
          confirm={edit.mode !== "rename"}
          close={() => setEdit(null)}
          submit={save}
          description={
            edit.mode === "remove"
              ? "Removing " + edit.key.name + " signs out every session that used it."
              : "Choose a name you’ll recognize later."
          }
        >
          {!removal && (
            <label htmlFor="passkey-name" className="grid gap-1.5">
              Passkey name
              <Input
                id="passkey-name"
                name="name"
                maxLength={100}
                required
                defaultValue={edit.mode === "rename" ? edit.key.name : ""}
              />
            </label>
          )}
        </KeyDialog>
      )}
    </div>
  );
}
