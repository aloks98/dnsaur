import { act, useEffect } from "react";
import { http, HttpResponse } from "msw";
import { expect, test } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useForm, type UseFormReturn } from "react-hook-form";
import { server } from "../test/msw-server";
import { renderWithProviders } from "../test/render";
import type { ResolverStatus } from "../api/types";
import { rhfName } from "../lib/rhf-name";
import { ProtocolsField } from "./protocols-field";

function defaultValues(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    [rhfName("serve.dot.enabled")]: "false",
    [rhfName("serve.dot.listen")]: ":853",
    [rhfName("serve.doh.enabled")]: "false",
    [rhfName("serve.doh.listen")]: ":443",
    [rhfName("serve.tls.cert")]: "",
    [rhfName("serve.tls.key")]: "",
    ...overrides,
  };
}

function Harness({
  values,
  onForm,
}: {
  values: Record<string, string>;
  onForm?: (form: UseFormReturn<Record<string, string>>) => void;
}) {
  const form = useForm<Record<string, string>>({ defaultValues: values });
  useEffect(() => {
    onForm?.(form);
    // Only ever seeded once per test — a fresh Harness mount each time.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return <ProtocolsField control={form.control} />;
}

function mockResolverStatus(status: ResolverStatus) {
  server.use(http.get("/api/v1/resolver/status", () => HttpResponse.json(status)));
}

function baseServing(): ResolverStatus["serving"] {
  return {
    dot: { enabled: false, listening: false, addr: "" },
    doh: { enabled: false, listening: false, addr: "" },
  };
}

function dotGroup(): HTMLElement {
  return screen.getByRole("group", { name: "DNS-over-TLS" });
}

test("a disabled protocol needs no extra off label", async () => {
  mockResolverStatus({
    encryption_downgraded: false,
    reason: "",
    serving: baseServing(),
  });

  renderWithProviders(<Harness values={defaultValues()} />);

  await screen.findByText("No certificate loaded.");
  expect(within(dotGroup()).getByRole("checkbox")).not.toBeChecked();
  expect(within(dotGroup()).queryByText(/off/i)).not.toBeInTheDocument();
});

test.each([":853", "0.0.0.0:853", "[::]:853"])(
  "a healthy wildcard listener at %s only shows the address in its input",
  async (addr) => {
    mockResolverStatus({
      encryption_downgraded: false,
      reason: "",
      serving: {
        ...baseServing(),
        dot: { enabled: true, listening: true, addr },
      },
    });

    renderWithProviders(
      <Harness values={defaultValues({ [rhfName("serve.dot.enabled")]: "true" })} />,
    );

    await screen.findByText("No certificate loaded.");
    expect(within(dotGroup()).getByRole("textbox")).toHaveValue(":853");
    expect(within(dotGroup()).queryByText(/listening on/i)).not.toBeInTheDocument();
  },
);

test("an enabled but failed protocol shows the real bind error, visually distinct from listening", async () => {
  mockResolverStatus({
    encryption_downgraded: false,
    reason: "",
    serving: {
      ...baseServing(),
      dot: {
        enabled: true,
        listening: false,
        addr: ":853",
        error: "listen tcp :853: bind: permission denied",
      },
    },
  });

  renderWithProviders(
    <Harness values={defaultValues({ [rhfName("serve.dot.enabled")]: "true" })} />,
  );

  const line = await within(dotGroup()).findByText(
    "not listening — listen tcp :853: bind: permission denied",
  );
  expect(line).toHaveClass("text-destructive-foreground");
  expect(line).not.toHaveClass("text-success-foreground");
  expect(line).not.toHaveClass("text-muted-foreground");
});

test("both protocol rows show their independent listener states", async () => {
  mockResolverStatus({
    encryption_downgraded: false,
    reason: "",
    serving: {
      dot: {
        enabled: true,
        listening: false,
        addr: ":853",
        error: "listen tcp :853: bind: permission denied",
      },
      doh: { enabled: true, listening: true, addr: ":443" },
    },
  });

  renderWithProviders(
    <Harness
      values={defaultValues({
        [rhfName("serve.dot.enabled")]: "true",
        [rhfName("serve.doh.enabled")]: "true",
      })}
    />,
  );

  expect(await within(dotGroup()).findByText(/not listening/)).toBeInTheDocument();
  const https = within(screen.getByRole("group", { name: "DNS-over-HTTPS" }));
  expect(https.getByRole("textbox")).toHaveValue(":443");
  expect(https.queryByText(/listening/i)).not.toBeInTheDocument();
});

test("clicking a protocol's checkbox flips its enabled setting", async () => {
  mockResolverStatus({ encryption_downgraded: false, reason: "", serving: baseServing() });
  const user = userEvent.setup();
  let latestForm: UseFormReturn<Record<string, string>> | undefined;

  renderWithProviders(<Harness values={defaultValues()} onForm={(form) => (latestForm = form)} />);
  await screen.findByText("No certificate loaded.");

  const checkbox = within(dotGroup()).getByRole("checkbox", { name: /DNS-over-TLS/ });
  expect(checkbox).not.toBeChecked();
  await user.click(checkbox);

  expect(checkbox).toBeChecked();
  expect(within(dotGroup()).getByText("Currently off")).toBeInTheDocument();
  await waitFor(() => expect(latestForm?.getValues(rhfName("serve.dot.enabled"))).toBe("true"));
});

test("the certificate line reads valid when a certificate has loaded and isn't expiring soon", async () => {
  mockResolverStatus({
    encryption_downgraded: false,
    reason: "",
    serving: baseServing(),
    certificate: { not_after: "2026-11-14T00:00:00Z", expiring_soon: false },
  });

  renderWithProviders(<Harness values={defaultValues()} />);

  const line = await screen.findByText("Expires 14 Nov 2026");
  expect(line).toHaveClass("text-muted-foreground");
  expect(screen.queryByText(/expires in/i)).not.toBeInTheDocument();
});

test("the certificate line counts down when it's within the expiry warning window", async () => {
  const notAfter = new Date(Date.now() + 9 * 24 * 60 * 60 * 1000 + 60 * 60 * 1000);
  mockResolverStatus({
    encryption_downgraded: false,
    reason: "",
    serving: baseServing(),
    certificate: { not_after: notAfter.toISOString(), expiring_soon: true },
  });

  renderWithProviders(<Harness values={defaultValues()} />);

  const line = await screen.findByText(/^Expires in 9 days — /);
  expect(line).toHaveClass("text-warning-foreground");
});

test("no certificate loaded is its own state, not an expiry warning", async () => {
  mockResolverStatus({
    encryption_downgraded: false,
    reason: "",
    serving: baseServing(),
    // certificate omitted entirely — nothing has ever loaded.
  });

  renderWithProviders(<Harness values={defaultValues()} />);

  const line = await screen.findByText("No certificate loaded.");
  expect(line).toHaveClass("text-muted-foreground");
  expect(screen.queryByText(/expires/i)).not.toBeInTheDocument();
});

test("an unreadable certificate shows the save-time rejection reason, destructively", async () => {
  mockResolverStatus({
    encryption_downgraded: false,
    reason: "",
    serving: baseServing(),
  });
  let latestForm: UseFormReturn<Record<string, string>> | undefined;

  renderWithProviders(
    <Harness
      values={defaultValues({
        [rhfName("serve.tls.cert")]: "/etc/letsencrypt/live/adam.dns.e412.in/fullchain.pem",
        [rhfName("serve.tls.key")]: "/etc/letsencrypt/live/adam.dns.e412.in/privkey.pem",
      })}
      onForm={(form) => (latestForm = form)}
    />,
  );
  await screen.findByText("No certificate loaded.");

  act(() => {
    latestForm?.setError(rhfName("serve.tls.key"), {
      type: "server",
      message:
        "invalid value for serve.tls.key: open /etc/letsencrypt/live/adam.dns.e412.in/privkey.pem: permission denied",
    });
  });

  const line = await screen.findByText(
    "invalid value for serve.tls.key: open /etc/letsencrypt/live/adam.dns.e412.in/privkey.pem: permission denied",
  );
  expect(line).toHaveClass("text-destructive-foreground");
  expect(screen.queryByText("No certificate loaded.")).not.toBeInTheDocument();

  // Both certificate path inputs flag invalid, not just the one whose save
  // actually failed — a broken pair is a fact about the pair.
  expect(screen.getByLabelText("Certificate path")).toHaveAttribute("aria-invalid", "true");
  expect(screen.getByLabelText("Private key path")).toHaveAttribute("aria-invalid", "true");
});

test("the closing note about certificate order is always shown", async () => {
  mockResolverStatus({ encryption_downgraded: false, reason: "", serving: baseServing() });

  renderWithProviders(<Harness values={defaultValues()} />);

  expect(
    await screen.findByText("Set the certificate before enabling a protocol."),
  ).toBeInTheDocument();
});

// --- I3: a status that never answers must not read as fact --------------

test("a failing status endpoint says so rather than reporting off", async () => {
  server.use(http.get("/api/v1/resolver/status", () => new HttpResponse(null, { status: 500 })));

  // The box is ticked: the setting says DoT is on.
  renderWithProviders(
    <Harness values={defaultValues({ [rhfName("serve.dot.enabled")]: "true" })} />,
  );

  // retry: 1 in lib/query-client.ts, so the error state lands after a
  // backoff — past findBy's default timeout.
  const line = await within(dotGroup()).findByText("status unavailable", undefined, {
    timeout: 3000,
  });
  expect(line).toBeInTheDocument();
  expect(within(dotGroup()).queryByText("off")).not.toBeInTheDocument();
  expect(screen.getByText("Status unavailable.")).toBeInTheDocument();
  expect(screen.queryByText("No certificate loaded.")).not.toBeInTheDocument();
});

test("a save-time certificate rejection still shows while the status is unknown", async () => {
  server.use(http.get("/api/v1/resolver/status", () => new HttpResponse(null, { status: 500 })));

  let form: UseFormReturn<Record<string, string>> | undefined;
  renderWithProviders(<Harness values={defaultValues()} onForm={(f) => (form = f)} />);
  await screen.findByLabelText("Certificate path");

  act(() => {
    form?.setError(rhfName("serve.tls.cert"), {
      type: "server",
      message: "certificate: open /etc/ssl/x.pem: permission denied",
    });
  });

  // The reason came from this form's own save, not from the endpoint that
  // is not answering, so it outranks "Status unavailable."
  expect(await screen.findByText(/permission denied/)).toBeInTheDocument();
});

test("an expired certificate reads as expired, not as expiring in 0 days", async () => {
  mockResolverStatus({
    encryption_downgraded: false,
    reason: "",
    serving: baseServing(),
    certificate: { not_after: "2020-03-04T00:00:00Z", expiring_soon: true },
  });

  renderWithProviders(<Harness values={defaultValues()} />);

  const line = await screen.findByText("Expired — 4 Mar 2020");
  expect(line).toHaveClass("text-destructive-foreground");
});
