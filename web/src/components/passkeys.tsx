import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Fingerprint, Pencil, Plus, Trash2 } from "lucide-react";
import { Link } from "react-router";
import { systemDialog, SignInRow, rowAction } from "./system-ui";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { alternativeAction, AuthError } from "./auth-layout";
import { LocalAdminDialog, type Proof } from "./local-admin-dialog";
import { toast } from "sonner";
import { api } from "../api/client";
import { authKeys, isSessionData } from "../hooks/use-auth";
import { relativeTime } from "../lib/format";

const endpoint = "/auth/passkeys";
const settings = "/settings/passkeys";
const keysQuery = ["passkeys"];
const configQuery = ["passkey-settings"];
type Key = { id: number; name: string; rp_id: string; created_at: number; last_used: number };
type Config = { values: { enabled?: string; origin?: string }; locked: string[] };

export function supportsPasskeys() {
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
  return (
    <>
      <Button
        type="button"
        variant="outline"
        className={alternativeAction}
        disabled={login.isPending}
        onClick={() => login.mutate()}
      >
        <Fingerprint aria-hidden />
        {login.isPending ? "Waiting for passkey…" : "Sign in with a passkey"}
      </Button>
      {login.error && (
        <AuthError>
          {login.error.name === "NotAllowedError"
            ? "Passkey sign-in canceled. Try again or use your password."
            : "Passkey sign-in failed. Try again or use your password."}
        </AuthError>
      )}
    </>
  );
}

function useConfig() {
  return useQuery({ queryKey: configQuery, queryFn: () => api.get<Config>(settings) });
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
    <LocalAdminDialog
      title="Passkey sign-in"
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
          <label htmlFor="passkey-origin" className="grid gap-1">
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
    </LocalAdminDialog>
  );
}

type Edit = { mode: "add" } | { mode: "rename" | "remove"; key: Key };

export function PasskeyList() {
  const qc = useQueryClient();
  const config = useConfig();
  const keys = useQuery({ queryKey: keysQuery, queryFn: () => api.get<Key[]>(endpoint) });
  const [manage, setManage] = useState(false);
  const [edit, setEdit] = useState<Edit | null>(null);
  const cfg = config.data?.values;
  const ready =
    cfg?.enabled === "true" &&
    supportsPasskeys() &&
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
    await qc.invalidateQueries({ queryKey: keysQuery });
    toast.success(
      edit.mode === "add"
        ? "Passkey added"
        : edit.mode === "rename"
          ? "Passkey renamed"
          : "Passkey removed",
    );
  }
  const removal = edit?.mode === "remove";
  const count = keys.data?.length ?? 0;
  const disabled = cfg?.enabled !== "true";
  const status =
    keys.isError || config.isError ? (
      <span role="alert">Couldn’t load passkeys.</span>
    ) : config.isPending || keys.isPending ? (
      "Loading…"
    ) : disabled ? (
      "Off for this server"
    ) : !ready ? (
      "Open the configured origin in a browser that supports passkeys."
    ) : count ? (
      count + " " + (count === 1 ? "passkey" : "passkeys")
    ) : (
      "No passkeys yet"
    );
  return (
    <SignInRow title="Passkeys" icon={Fingerprint} status={status}>
      {count > 0 ? (
        <button type="button" className={rowAction} onClick={() => setManage(true)}>
          Manage
        </button>
      ) : ready ? (
        <button type="button" className={rowAction} onClick={() => setEdit({ mode: "add" })}>
          Add passkey
        </button>
      ) : (
        cfg && (
          <Link className={rowAction + " flex items-center"} to="/settings#passkeys">
            Open settings
          </Link>
        )
      )}
      {manage && !edit && (
        <Dialog open onOpenChange={setManage}>
          <DialogContent className={systemDialog + " sm:max-w-[476px]"}>
            <DialogTitle>Your passkeys</DialogTitle>
            <div className="-mx-5 divide-y border-y sm:-mx-6">
              {keys.data?.map((key) => (
                <div key={key.id} className="flex min-h-22 items-center gap-1 px-5 py-3 sm:px-6">
                  <div className="min-w-0 flex-1 wrap-anywhere">
                    <p className="font-medium">{key.name}</p>
                    <p className="mt-1 text-sm text-muted-foreground" title={key.rp_id}>
                      Added {relativeTime(key.created_at)} ·{" "}
                      {key.last_used ? "Used " + relativeTime(key.last_used) : "Never used"}
                    </p>
                  </div>
                  <Button
                    type="button"
                    size="icon"
                    className="w-11"
                    variant="ghost"
                    aria-label={"Rename " + key.name}
                    onClick={() => setEdit({ mode: "rename", key })}
                  >
                    <Pencil />
                  </Button>
                  <Button
                    type="button"
                    size="icon"
                    className="w-11"
                    variant="ghost"
                    aria-label={"Remove " + key.name}
                    onClick={() => setEdit({ mode: "remove", key })}
                  >
                    <Trash2 />
                  </Button>
                </div>
              ))}
              {!count && <p className="p-5">No passkeys yet</p>}
            </div>
            <div className="flex flex-wrap justify-end gap-3 max-sm:[&>*]:grow">
              <Button variant="outline" className="min-w-24" onClick={() => setManage(false)}>
                Done
              </Button>
              {ready ? (
                <Button onClick={() => setEdit({ mode: "add" })}>
                  <Plus />
                  Add passkey
                </Button>
              ) : (
                <Link
                  to="/settings#passkeys"
                  className="flex items-center justify-center font-medium text-primary"
                >
                  Open settings
                </Link>
              )}
            </div>
          </DialogContent>
        </Dialog>
      )}
      {edit && (
        <LocalAdminDialog
          title={
            removal ? "Remove passkey" : edit.mode === "add" ? "Add passkey" : "Rename passkey"
          }
          action={
            removal ? "Remove passkey" : edit.mode === "add" ? "Register passkey" : "Save name"
          }
          destructive={removal}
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
            <label htmlFor="passkey-name" className="grid gap-1">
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
        </LocalAdminDialog>
      )}
    </SignInRow>
  );
}
