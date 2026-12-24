import { useState, type FormEvent, type ReactNode } from "react";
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
import { ApiError } from "../api/client";
import { useMe } from "../hooks/use-auth";

export type Proof = { current_password: string; totp_code?: string };

export function LocalAdminDialog({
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
    if (!action || busy) return;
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
              <label htmlFor="local-password" className="grid gap-1.5">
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
                <label htmlFor="local-code" className="grid gap-1.5">
                  Authenticator code
                  <Input
                    id="local-code"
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
