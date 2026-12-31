import { AuthenticatorCode } from "./authenticator-code";
import { useState, type FormEvent, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { dialogActions, systemDialog } from "./system-ui";
import { ApiError } from "../api/client";
import { useMe } from "../hooks/use-auth";

export type Proof = { current_password: string; totp_code?: string };

export function LocalAdminDialog({
  title,
  description,
  action,
  confirm = true,
  destructive = false,
  close,
  back,
  submit,
  children,
}: {
  title: string;
  description: string;
  action?: string;
  confirm?: boolean;
  destructive?: boolean;
  close: () => void;
  back?: () => void;
  submit: (form: FormData, proof: Proof) => Promise<void>;
  children: ReactNode;
}) {
  const me = useMe().data;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!action || busy) return;
    const data = new FormData(e.currentTarget);
    if (me?.totp_enabled && confirm && String(data.get("code") ?? "").length !== 6) {
      setError("Enter the six-digit authenticator code.");
      return;
    }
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
            : "Could not complete the request.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) (back ?? close)();
      }}
    >
      <DialogContent className={systemDialog}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <form className="flex flex-col gap-4 text-sm" onSubmit={save}>
          {children}
          {action && confirm && (
            <>
              <label htmlFor="local-password" className="grid gap-1">
                Current password
                <Input
                  id="local-password"
                  name="password"
                  type="password"
                  autoComplete="current-password"
                  required
                />
              </label>
              {me?.totp_enabled && (
                <label htmlFor="local-code" className="grid gap-1">
                  Authenticator code
                  <AuthenticatorCode id="local-code" name="code" required minLength={6} />
                </label>
              )}
            </>
          )}
          {error && (
            <p role="alert" className="text-destructive-foreground">
              {error}
            </p>
          )}
          <div className={dialogActions}>
            {back ? (
              <Button type="button" variant="outline" disabled={busy} onClick={back}>
                Back
              </Button>
            ) : (
              <DialogClose render={<Button type="button" variant="outline" disabled={busy} />}>
                {action ? "Cancel" : "Close"}
              </DialogClose>
            )}
            {action && (
              <Button
                type="submit"
                disabled={busy}
                className={
                  destructive
                    ? "bg-destructive text-destructive-solid-foreground hover:bg-destructive/90"
                    : undefined
                }
              >
                {busy ? "Working…" : action}
              </Button>
            )}
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
