import { http, HttpResponse } from "msw";
import { toast } from "sonner";
import { afterEach, expect, test, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { App } from "../app";
import { server } from "../test/msw-server";
import { renderWithProviders } from "../test/render";
import { Login } from "./login";

async function fillCredentials(
  user: ReturnType<typeof userEvent.setup>,
  username = "admin",
  password = "supersecret1",
) {
  await user.type(screen.getByLabelText(/^username$/i), username);
  await user.type(screen.getByLabelText(/^password$/i), password);
  await user.click(screen.getByRole("button", { name: /^sign in$/i }));
}

afterEach(() => vi.restoreAllMocks());

test("bad credentials show one inline error and keep the user on the credentials step", async () => {
  const user = userEvent.setup();
  server.use(
    http.post("/api/v1/auth/login", () =>
      HttpResponse.json({ error: "invalid credentials" }, { status: 401 }),
    ),
  );
  const errorSpy = vi.spyOn(toast, "error");

  renderWithProviders(<Login />);
  await fillCredentials(user, "admin", "wrongpassword");

  expect(await screen.findByText(/incorrect username or password/i)).toBeInTheDocument();
  // Still on the credentials step.
  expect(screen.getByLabelText(/^username$/i)).toBeInTheDocument();
  // Password is cleared after a bad-credentials failure.
  expect(screen.getByLabelText(/^password$/i)).toHaveValue("");
  expect(errorSpy).not.toHaveBeenCalled();
});

test("successful login resolves the mutation and the auth gate swaps from login to the app shell", async () => {
  const user = userEvent.setup();
  let authenticated = false;
  server.use(
    http.get("/api/v1/auth/me", () =>
      authenticated
        ? HttpResponse.json({ id: 1, username: "admin", totp_enabled: false })
        : HttpResponse.json({ error: "authentication required" }, { status: 401 }),
    ),
    http.get("/api/v1/setup", () => HttpResponse.json({ setup_required: false })),
    http.post("/api/v1/auth/login", () => {
      authenticated = true;
      return HttpResponse.json({ status: "ok" });
    }),
  );
  const successSpy = vi.spyOn(toast, "success");

  renderWithProviders(<App />);
  await screen.findByLabelText(/^username$/i);
  await fillCredentials(user);

  await waitFor(() => expect(successSpy).toHaveBeenCalledWith("Signed in"));
  await waitFor(() => expect(screen.getByRole("link", { name: "Query Log" })).toBeInTheDocument());
});

test("TOTP: a 428 on the first submit reveals a verification-code step, and resubmitting with the code succeeds", async () => {
  const user = userEvent.setup();
  const bodies: { username: string; password: string; totp_code?: string }[] = [];
  server.use(
    http.post("/api/v1/auth/login", async ({ request }) => {
      const body = (await request.json()) as {
        username: string;
        password: string;
        totp_code?: string;
      };
      bodies.push(body);
      return bodies.length === 1
        ? HttpResponse.json({ error: "totp code required" }, { status: 428 })
        : HttpResponse.json({ status: "ok" });
    }),
  );
  const successSpy = vi.spyOn(toast, "success");

  renderWithProviders(<Login />);
  await fillCredentials(user);

  const otpInput = await screen.findByLabelText(/6-digit code/i);
  expect(screen.queryByLabelText(/^password$/i)).not.toBeInTheDocument();

  await user.type(otpInput, "123456");
  await user.click(screen.getByRole("button", { name: /verify/i }));

  await waitFor(() => expect(successSpy).toHaveBeenCalledWith("Signed in"));
  expect(bodies).toEqual([
    { username: "admin", password: "supersecret1" },
    { username: "admin", password: "supersecret1", totp_code: "123456" },
  ]);
});

test("TOTP: a rejected code (401) keeps the user on the code step with the password intact", async () => {
  const user = userEvent.setup();
  const bodies: { username: string; password: string; totp_code?: string }[] = [];
  server.use(
    http.post("/api/v1/auth/login", async ({ request }) => {
      bodies.push(
        (await request.json()) as { username: string; password: string; totp_code?: string },
      );
      return bodies.length === 1
        ? HttpResponse.json({ error: "totp code required" }, { status: 428 })
        : HttpResponse.json({ error: "invalid credentials" }, { status: 401 });
    }),
  );
  const errorSpy = vi.spyOn(toast, "error");

  renderWithProviders(<Login />);
  await fillCredentials(user);

  const otpInput = await screen.findByLabelText(/6-digit code/i);
  await user.type(otpInput, "000000");
  await user.click(screen.getByRole("button", { name: /verify/i }));

  expect(await screen.findByText(/that code didn’t match/i)).toBeInTheDocument();
  // Still on the code step, not bounced back to credentials.
  expect(screen.getByLabelText(/6-digit code/i)).toBeInTheDocument();
  expect(screen.queryByLabelText(/^password$/i)).not.toBeInTheDocument();
  expect(errorSpy).not.toHaveBeenCalled();

  // And the password survived: retrying the code re-sends it, so the user
  // never has to retype anything but the code itself.
  await user.type(screen.getByLabelText(/6-digit code/i), "123456");
  await user.click(screen.getByRole("button", { name: /verify/i }));

  await waitFor(() => expect(bodies).toHaveLength(3));
  expect(bodies[2]).toEqual({
    username: "admin",
    password: "supersecret1",
    totp_code: "123456",
  });
});

test("409 (no admin account yet) surfaces a message pointing at first-run setup", async () => {
  const user = userEvent.setup();
  server.use(
    http.post("/api/v1/auth/login", () =>
      HttpResponse.json({ error: "setup required" }, { status: 409 }),
    ),
  );
  const errorSpy = vi.spyOn(toast, "error");

  renderWithProviders(<Login />);
  await fillCredentials(user);

  expect(await screen.findByText(/no admin account yet/i)).toBeInTheDocument();
  expect(screen.getByText(/hasn't been set up yet/i)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: /go to setup/i })).toBeInTheDocument();
  expect(errorSpy).not.toHaveBeenCalled();
});

test("OIDC failure keeps both single sign-on and local credentials available", async () => {
  server.use(
    http.get("/api/v1/auth/me", () => HttpResponse.json({}, { status: 401 })),
    http.get("/api/v1/setup", () =>
      HttpResponse.json({ setup_required: false, oidc_enabled: true }),
    ),
  );
  renderWithProviders(<App />, { route: "/?oidc=failed" });
  expect(await screen.findByRole("link", { name: "Sign in with SSO" })).toHaveAttribute(
    "href",
    "/api/v1/auth/oidc/start",
  );
  expect(screen.getByText(/single sign-on failed/i)).toBeVisible();
  expect(screen.getByLabelText(/^password$/i)).toBeInTheDocument();
});

test("OIDC-only deployment skips setup until the admin adds a local fallback", async () => {
  server.use(
    http.get("/api/v1/auth/me", () => HttpResponse.json({}, { status: 401 })),
    http.get("/api/v1/setup", () =>
      HttpResponse.json({ setup_required: false, oidc_enabled: true, local_enabled: false }),
    ),
  );
  renderWithProviders(<App />);
  expect(await screen.findByRole("link", { name: "Sign in with SSO" })).toBeVisible();
  expect(screen.queryByLabelText(/^password$/i)).not.toBeInTheDocument();
  expect(screen.queryByText(/set up admin account/i)).not.toBeInTheDocument();
});

test("passkey cancellation keeps the local fallback available", async () => {
  const user = userEvent.setup();
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal(
    "PublicKeyCredential",
    class {
      static parseRequestOptionsFromJSON() {
        return {};
      }
      static parseCreationOptionsFromJSON() {
        return {};
      }
      toJSON() {
        return {};
      }
    },
  );
  const original = Object.getOwnPropertyDescriptor(navigator, "credentials");
  Object.defineProperty(navigator, "credentials", {
    configurable: true,
    value: {
      get: vi
        .fn<() => Promise<Credential | null>>()
        .mockRejectedValue(new DOMException("Cancelled", "NotAllowedError")),
    },
  });
  try {
    server.use(
      http.post("/api/v1/auth/passkeys/login/start", () => HttpResponse.json({ publicKey: {} })),
    );
    renderWithProviders(<Login passkeyEnabled />);
    await user.click(screen.getByRole("button", { name: "Sign in with a passkey" }));
    expect(await screen.findByText(/passkey sign-in canceled/i)).toBeInTheDocument();
    expect(screen.getByLabelText("Password")).toBeEnabled();
  } finally {
    vi.unstubAllGlobals();
    if (original) Object.defineProperty(navigator, "credentials", original);
    else Reflect.deleteProperty(navigator, "credentials");
  }
});

test("returning from verification restores the account and hides the password", async () => {
  const user = userEvent.setup();
  server.use(http.post("/api/v1/auth/login", () => HttpResponse.json({}, { status: 428 })));
  renderWithProviders(<Login />);
  await user.click(screen.getByRole("button", { name: "Show password" }));
  expect(screen.getByLabelText("Password")).toHaveAttribute("type", "text");
  await fillCredentials(user);
  const code = await screen.findByLabelText(/6-digit code/i);
  expect(code).toHaveFocus();
  expect(screen.getByText("Signing in as admin")).toBeVisible();
  await user.click(screen.getByText("Lost your authenticator?"));
  expect(screen.getByText(/reset your authenticator/)).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Back to password" }));
  expect(screen.getByLabelText("Username")).toHaveFocus();
  expect(screen.getByLabelText("Username")).toHaveValue("admin");
  expect(screen.getByLabelText("Password")).toHaveAttribute("type", "password");
});

test("a server without a sign-in method offers administrator instructions", async () => {
  const user = userEvent.setup();
  renderWithProviders(<Login localEnabled={false} />);
  expect(screen.getByRole("heading", { name: "Sign-in unavailable" })).toBeVisible();
  await user.click(screen.getByText("Administrator instructions"));
  expect(screen.getByText(/check the single sign-on settings/i)).toBeVisible();
  expect(screen.queryByLabelText("Username")).not.toBeInTheDocument();
});
