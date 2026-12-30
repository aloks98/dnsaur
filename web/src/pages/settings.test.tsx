import { delay, http, HttpResponse } from "msw";
import { toast } from "sonner";
import { expect, test, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Link, Route, Routes } from "react-router";
import { server } from "../test/msw-server";
import { dhcpHandlers, replicaHandlers } from "../test/msw-handlers";
import { renderWithProviders } from "../test/render";
import type { Settings } from "../api/types";
import { SettingsPage } from "./settings";

// A full, server-valid snapshot — every key in internal/api/settings_handlers.go's
// editableSettings, matching docs/configuration.md's defaults.
function fullSettings(overrides: Partial<Settings> = {}): Settings {
  return {
    upstreams: "1.1.1.1:53,1.0.0.1:53,9.9.9.9:53",
    "upstream.strategy": "race",
    "blocking.mode": "null-ip",
    "blocking.ttl": "30",
    "cache.min_ttl": "0",
    "cache.max_ttl": "86400",
    "cache.max_entries": "10000",
    "cache.serve_stale_for": "86400",
    "lists.refresh_hours": "24",
    "qlog.retention_days": "90",
    "qlog.privacy": "full",
    "qlog.exclusions": "[]",
    "stats.retention_days": "365",
    "serve.dot.enabled": "false",
    "serve.dot.listen": ":853",
    "serve.doh.enabled": "false",
    "serve.doh.listen": ":443",
    "serve.tls.cert": "",
    "serve.tls.key": "",
    // sync.token and sync.tsig_key_id are deliberately absent: the first is
    // write-only, the second internal, and GET /settings returns neither.
    "sync.peer_url": "",
    "sync.interval_seconds": "30",
    "sync.primary_dns": "",
    "dhcp.domain": "",
    "dhcp.lease_seconds": "3600",
    "dhcp.lease_poll_seconds": "10",
    "dhcp.ha_port": "8000",
    "serve.dhcp_interfaces": "",
    ...overrides,
  };
}

function mockSettings(settings: Settings) {
  server.use(http.get("/api/v1/settings", () => HttpResponse.json(settings)));
}

test("lists settings sections and shows their current values", async () => {
  mockSettings(fullSettings());

  renderWithProviders(<SettingsPage />);

  expect(await screen.findByRole("button", { name: "Upstreams" })).toBeInTheDocument();
  expect(screen.getByText("Blocking")).toBeInTheDocument();
  expect(screen.getByText("Cache")).toBeInTheDocument();
  expect(screen.getByText("Query logging")).toBeInTheDocument();
  expect(screen.getByText("Lists")).toBeInTheDocument();
  expect(screen.getByText("Protocols")).toBeInTheDocument();

  expect(screen.getByLabelText("Transport")).toHaveValue("plain");
  expect(screen.getAllByLabelText("Address").map((el) => (el as HTMLInputElement).value)).toEqual([
    "1.1.1.1:53",
    "1.0.0.1:53",
    "9.9.9.9:53",
  ]);
  // inputMode, not type="number": the value is a string on the wire and a
  // spinner buys nothing on a seconds field.
  expect(screen.getByLabelText(/^blocked response ttl/i)).toHaveValue("30");

  await userEvent.click(screen.getByRole("button", { name: "Blocking" }));
  expect(screen.getByLabelText("Blocking mode")).toHaveValue("null-ip");
  expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
});

test("query log exclusions can be added, edited, disabled and deleted", async () => {
  const user = userEvent.setup();
  let current = fullSettings();
  const writes: unknown[] = [];
  server.use(
    http.get("/api/v1/settings", () => HttpResponse.json(current)),
    http.put("/api/v1/settings", async ({ request }) => {
      const { key, value } = (await request.json()) as { key: string; value: string };
      current = { ...current, [key]: value };
      writes.push({ key, rules: JSON.parse(value) });
      return new HttpResponse(null, { status: 204 });
    }),
  );
  renderWithProviders(<SettingsPage />);
  const save = async (rules: unknown[]) => {
    const button = screen.getByRole("button", { name: "Save changes" });
    const count = writes.length;
    await user.click(button);
    await waitFor(() => expect(button).not.toBeInTheDocument());
    expect(writes).toHaveLength(count + 1);
    expect(writes.at(-1)).toEqual({ key: "qlog.exclusions", rules });
  };

  await user.click(await screen.findByRole("button", { name: "Query logging" }));
  await user.click(await screen.findByRole("button", { name: "Add exclusion" }));
  const rule = {
    domain: "localhost",
    clients: "10.0.1.11, 10.0.1.12, 10.0.1.13, 10.0.1.14",
    qtype: "A",
    rcode: "NOERROR",
  };
  expect(screen.getByLabelText("Response status")).toHaveValue("NOERROR");
  fireEvent.change(screen.getByLabelText("Domain"), { target: { value: rule.domain } });
  fireEvent.change(screen.getByLabelText("Client IP or CIDR"), { target: { value: rule.clients } });
  fireEvent.change(screen.getByLabelText("Query type"), { target: { value: rule.qtype } });
  await save([rule]);

  fireEvent.change(screen.getByLabelText("Domain"), { target: { value: "*.example.org" } });
  await user.click(
    within(screen.getByRole("group", { name: "Exclusion 1" })).getByLabelText("Enabled"),
  );
  await save([{ ...rule, domain: "*.example.org", disabled: true }]);
  await user.click(screen.getByRole("button", { name: "Add exclusion" }));
  await user.click(screen.getByRole("button", { name: "Discard" }));
  expect(screen.getByLabelText("Domain")).toHaveValue("*.example.org");
  await user.click(screen.getByRole("button", { name: "Delete exclusion 1" }));
  await save([]);
});

test("shows a loading skeleton, then the form, once settings arrive", async () => {
  server.use(
    http.get("/api/v1/settings", async () => {
      await delay(30);
      return HttpResponse.json(fullSettings());
    }),
  );

  renderWithProviders(<SettingsPage />);

  expect(screen.queryByRole("button", { name: "Upstreams" })).not.toBeInTheDocument();
  expect(await screen.findByRole("button", { name: "Upstreams" })).toBeInTheDocument();
});

test("shows an alert when settings fail to load", async () => {
  server.use(
    http.get("/api/v1/settings", () => HttpResponse.json({ error: "boom" }, { status: 500 })),
  );

  renderWithProviders(<SettingsPage />);

  expect(
    await screen.findByText(/couldn't load settings/i, undefined, { timeout: 3000 }),
  ).toBeInTheDocument();
});

// Required test (a): an invalid blocking.mode value is blocked client-side, no PUT.
test("a pre-existing invalid blocking.mode value blocks the whole save, and nothing PUTs", async () => {
  const user = userEvent.setup();
  let putCalled = false;
  mockSettings(fullSettings({ "blocking.mode": "bogus-mode" }));
  server.use(
    http.put("/api/v1/settings", () => {
      putCalled = true;
      return new HttpResponse(null, { status: 204 });
    }),
  );

  renderWithProviders(<SettingsPage />);
  await screen.findByRole("button", { name: "Upstreams" });

  await user.click(screen.getByRole("button", { name: "Query logging" }));
  const retentionInput = screen.getByLabelText(/^retention \(days\)$/i);
  await user.clear(retentionInput);
  await user.type(retentionInput, "45");
  await user.click(screen.getAllByRole("button", { name: /^save changes$/i })[0]);

  expect(await screen.findByText(/pick one of the options/i)).toBeInTheDocument();
  // Give any accidental async PUT a chance to land before asserting it didn't.
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(putCalled).toBe(false);
});

// Required test (b): a valid change PUTs {key,value} and toasts.
test("changing one field PUTs only that key and toasts success", async () => {
  const user = userEvent.setup();
  let requestBody: unknown;
  let putCount = 0;
  mockSettings(fullSettings());
  server.use(
    http.put("/api/v1/settings", async ({ request }) => {
      putCount += 1;
      requestBody = await request.json();
      return new HttpResponse(null, { status: 204 });
    }),
  );
  const successSpy = vi.spyOn(toast, "success");

  renderWithProviders(<SettingsPage />);
  await screen.findByRole("button", { name: "Upstreams" });

  await user.click(screen.getByRole("button", { name: "Blocking" }));
  const ttlInput = screen.getByLabelText(/^blocked response ttl/i);
  await user.clear(ttlInput);
  await user.type(ttlInput, "45");
  await user.click(screen.getAllByRole("button", { name: /^save changes$/i })[0]);

  await waitFor(() => expect(requestBody).toEqual({ key: "blocking.ttl", value: "45" }));
  expect(putCount).toBe(1);
  await waitFor(() => expect(successSpy).toHaveBeenCalledWith("1 setting updated"));
});

test("statistics retention shows its stored value and PUTs its own key", async () => {
  const user = userEvent.setup();
  let requestBody: unknown;
  mockSettings(fullSettings());
  server.use(
    http.put("/api/v1/settings", async ({ request }) => {
      requestBody = await request.json();
      return new HttpResponse(null, { status: 204 });
    }),
  );

  renderWithProviders(<SettingsPage />);
  await screen.findByRole("button", { name: "Upstreams" });

  expect(screen.getByLabelText(/^retention \(days\)$/i)).toHaveValue("90");
  await user.click(screen.getByRole("button", { name: "Query logging" }));
  const statsInput = screen.getByLabelText(/^statistics retention \(days\)$/i);
  expect(statsInput).toHaveValue("365");
  await user.clear(statsInput);
  await user.type(statsInput, "30");
  await user.click(screen.getAllByRole("button", { name: /^save changes$/i })[0]);

  await waitFor(() => expect(requestBody).toEqual({ key: "stats.retention_days", value: "30" }));
});

// The FormItem wrapping one labelled field — the badge, label, control, description
// and message for that setting and nothing else.
function fieldItem(label: string): HTMLElement {
  const item = screen.getByText(label).closest('[data-slot="form-item"]');
  if (!(item instanceof HTMLElement)) throw new Error(`no FormItem found for "${label}"`);
  return item;
}

test("only sections requiring a restart show a badge", async () => {
  mockSettings(fullSettings());

  renderWithProviders(<SettingsPage />);
  await screen.findByRole("button", { name: "Upstreams" });

  const user = userEvent.setup();
  const restartSections = ["Cache", "Lists"];
  const instantSections = ["Upstreams", "Blocking", "Query logging", "Protocols", "Sync"];

  for (const title of restartSections) {
    await user.click(screen.getByRole("button", { name: title }));
    const section = screen.getByRole("heading", { name: title }).closest("section")!;
    expect(within(section).getByText(/needs a restart/i)).toBeInTheDocument();
  }
  for (const title of instantSections) {
    await user.click(screen.getByRole("button", { name: title }));
    const section = screen.getByRole("heading", { name: title }).closest("section")!;
    expect(within(section).queryByText(/needs a restart/i)).not.toBeInTheDocument();
  }

  expect(screen.queryByText(/applies instantly/i)).not.toBeInTheDocument();
});

test("the upstream strategy field doesn't claim the other strategies are unimplemented", async () => {
  mockSettings(fullSettings());

  renderWithProviders(<SettingsPage />);
  await screen.findByRole("button", { name: "Upstreams" });

  const item = fieldItem("Strategy");
  expect(within(item).queryByText(/only race/i)).not.toBeInTheDocument();
  expect(within(item).queryByText(/not implemented|unimplemented/i)).not.toBeInTheDocument();
});

test("a negative cache value is blocked client-side, no PUT", async () => {
  const user = userEvent.setup();
  let putCalled = false;
  mockSettings(fullSettings());
  server.use(
    http.put("/api/v1/settings", () => {
      putCalled = true;
      return new HttpResponse(null, { status: 204 });
    }),
  );

  renderWithProviders(<SettingsPage />);
  await screen.findByRole("button", { name: "Upstreams" });

  await user.click(screen.getByRole("button", { name: "Cache" }));
  const minTtlInput = screen.getByLabelText(/^minimum cache ttl/i);
  await user.clear(minTtlInput);
  await user.type(minTtlInput, "-5");
  await user.click(screen.getAllByRole("button", { name: /^save changes$/i })[0]);

  expect(await screen.findByText(/can.t be negative/i)).toBeInTheDocument();
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(putCalled).toBe(false);
});

test("a rejected PUT surfaces the server's error as a toast and keeps the field editable", async () => {
  const user = userEvent.setup();
  mockSettings(fullSettings());
  server.use(
    http.put("/api/v1/settings", () =>
      HttpResponse.json({ error: "invalid value for blocking.ttl" }, { status: 400 }),
    ),
  );
  const errorSpy = vi.spyOn(toast, "error");

  renderWithProviders(<SettingsPage />);
  await screen.findByRole("button", { name: "Upstreams" });

  await user.click(screen.getByRole("button", { name: "Blocking" }));
  const ttlInput = screen.getByLabelText(/^blocked response ttl/i);
  await user.clear(ttlInput);
  await user.type(ttlInput, "999999999999");
  await user.click(screen.getAllByRole("button", { name: /^save changes$/i })[0]);

  await waitFor(() =>
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringMatching(/invalid value for blocking\.ttl/i),
    ),
  );
  expect(ttlInput).toHaveValue("999999999999");
});

// The worst case of the "isError swaps out already-loaded content" family, and the
// reason this page's guard is `data === undefined` rather than `isError`.
test("a failing background refetch after a partial save keeps the form and its dirty value", async () => {
  const user = userEvent.setup();
  let getCount = 0;
  server.use(
    // First load succeeds; every refetch afterwards 500s.
    http.get("/api/v1/settings", () => {
      getCount += 1;
      return getCount === 1
        ? HttpResponse.json(fullSettings())
        : HttpResponse.json({ error: "boom" }, { status: 500 });
    }),
    // blocking.ttl saves; upstreams is rejected, so it stays dirty.
    http.put("/api/v1/settings", async ({ request }) => {
      const body = (await request.json()) as { key: string };
      return body.key === "upstreams"
        ? HttpResponse.json({ error: "nope" }, { status: 400 })
        : new HttpResponse(null, { status: 204 });
    }),
  );
  const errorSpy = vi.spyOn(toast, "error");

  renderWithProviders(<SettingsPage />);
  await screen.findByRole("button", { name: "Upstreams" });

  let removeButtons = screen.getAllByRole("button", { name: /remove/i });
  fireEvent.click(removeButtons[2]);
  removeButtons = screen.getAllByRole("button", { name: /remove/i });
  fireEvent.click(removeButtons[1]);
  fireEvent.change(screen.getByLabelText("Address"), { target: { value: "8.8.8.8:53" } });

  await user.click(screen.getByRole("button", { name: "Blocking" }));
  const ttlInput = screen.getByLabelText(/^blocked response ttl/i);
  await user.clear(ttlInput);
  await user.type(ttlInput, "45");

  await user.click(screen.getAllByRole("button", { name: /^save changes$/i })[0]);

  await waitFor(() =>
    expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/couldn't save upstreams/i)),
  );

  // The refetch the successful PUT triggered has now failed (retry: 1, then error).
  await user.click(await screen.findByRole("button", { name: "Back" }));
  await screen.findByText(/couldn't refresh settings/i, undefined, { timeout: 3000 });
  expect(screen.queryByText(/couldn't load settings/i)).not.toBeInTheDocument();
  expect(screen.getByLabelText("Address")).toHaveValue("8.8.8.8:53");
  // One save bar, and it still counts the one field that failed.
  expect(screen.getByText(/1 unsaved change/i)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: /^save changes$/i })).toBeEnabled();
  // The value that *did* save moved its baseline, so it's no longer dirty
  // but still shows what the admin typed.
  expect(screen.getByLabelText(/^blocked response ttl/i)).toHaveValue("45");
});

/**
 * An msw PUT handler holding a settings store and applying the same cross-field
 * rules the Go handler does, so a request that would 400 in production 400s here.
 */
function settingsPutMirror(
  stored: Record<string, string>,
  certPairs: [string, string][],
  seen: string[],
) {
  const loads = (cert: string, key: string) => certPairs.some(([c, k]) => c === cert && k === key);
  return http.put("/api/v1/settings", async ({ request }) => {
    const { key, value } = (await request.json()) as { key: string; value: string };
    seen.push(key);
    const current = { ...stored };
    await delay(5);
    const reject = (message: string) =>
      HttpResponse.json({ error: `invalid value for ${key}: ${message}` }, { status: 400 });

    if (key === "serve.dot.enabled" || key === "serve.doh.enabled") {
      if (value === "true") {
        const cert = current["serve.tls.cert"] ?? "";
        const certKey = current["serve.tls.key"] ?? "";
        if (cert === "" || certKey === "") {
          return reject("set serve.tls.cert and serve.tls.key first");
        }
        if (!loads(cert, certKey)) return reject("tls: private key does not match public key");
      }
    }
    if (key === "serve.tls.cert" || key === "serve.tls.key") {
      const cert = key === "serve.tls.cert" ? value : (current["serve.tls.cert"] ?? "");
      const certKey = key === "serve.tls.key" ? value : (current["serve.tls.key"] ?? "");
      if (cert === "" || certKey === "") {
        if (current["serve.dot.enabled"] === "true" || current["serve.doh.enabled"] === "true") {
          return reject("turn DNS-over-TLS and DNS-over-HTTPS off before clearing the certificate");
        }
      } else if (!loads(cert, certKey)) {
        return reject("tls: private key does not match public key");
      }
    }
    stored[key] = value;
    return new HttpResponse(null, { status: 204 });
  });
}

const CERT = "/etc/ssl/dnsaur/fullchain.pem";
const KEY = "/etc/ssl/dnsaur/privkey.pem";
const OTHER_KEY = "/etc/ssl/other/privkey.pem";

test("enabling a protocol and setting its certificate saves in one press", async () => {
  const user = userEvent.setup();
  const stored: Record<string, string> = { ...fullSettings() };
  const seen: string[] = [];
  mockSettings(fullSettings());
  server.use(settingsPutMirror(stored, [[CERT, KEY]], seen));
  const successSpy = vi.spyOn(toast, "success");
  const errorSpy = vi.spyOn(toast, "error");
  successSpy.mockClear();
  errorSpy.mockClear();

  renderWithProviders(<SettingsPage />);
  await user.click(await screen.findByRole("button", { name: "Protocols" }));

  await user.type(screen.getByLabelText("Certificate path"), CERT);
  await user.type(screen.getByLabelText("Private key path"), KEY);
  await user.click(screen.getByRole("checkbox", { name: /DNS-over-TLS/ }));
  await user.click(screen.getAllByRole("button", { name: /^save changes$/i })[0]);

  await waitFor(() => expect(successSpy).toHaveBeenCalledWith("3 settings updated"));
  expect(errorSpy).not.toHaveBeenCalled();
  expect(stored["serve.tls.cert"]).toBe(CERT);
  expect(stored["serve.tls.key"]).toBe(KEY);
  expect(stored["serve.dot.enabled"]).toBe("true");
  // The enable must be dispatched after both paths, not merely succeed.
  expect(seen.indexOf("serve.dot.enabled")).toBeGreaterThan(seen.indexOf("serve.tls.cert"));
  expect(seen.indexOf("serve.dot.enabled")).toBeGreaterThan(seen.indexOf("serve.tls.key"));
});

test("a mismatched certificate pair saved in one press is rejected, not stored", async () => {
  const user = userEvent.setup();
  const stored: Record<string, string> = { ...fullSettings() };
  const seen: string[] = [];
  mockSettings(fullSettings());
  server.use(settingsPutMirror(stored, [[CERT, KEY]], seen));
  const errorSpy = vi.spyOn(toast, "error");
  errorSpy.mockClear();

  renderWithProviders(<SettingsPage />);
  await user.click(await screen.findByRole("button", { name: "Protocols" }));

  await user.type(screen.getByLabelText("Certificate path"), CERT);
  await user.type(screen.getByLabelText("Private key path"), OTHER_KEY);
  await user.click(screen.getAllByRole("button", { name: /^save changes$/i })[0]);

  await waitFor(() => expect(errorSpy).toHaveBeenCalled());
  expect(stored["serve.tls.key"]).not.toBe(OTHER_KEY);
  // And the reason reaches the certificate line, where "did I type the
  // right path" is answered.
  expect(await screen.findByText(/private key does not match public key/i)).toBeInTheDocument();
});

// Turning a protocol off and clearing its certificate in the same save.
test("turning a protocol off and clearing its certificate saves in one press", async () => {
  const user = userEvent.setup();
  const initial = fullSettings({
    "serve.dot.enabled": "true",
    "serve.tls.cert": CERT,
    "serve.tls.key": KEY,
  });
  const stored: Record<string, string> = { ...initial };
  const seen: string[] = [];
  mockSettings(initial);
  server.use(settingsPutMirror(stored, [[CERT, KEY]], seen));
  const successSpy = vi.spyOn(toast, "success");
  const errorSpy = vi.spyOn(toast, "error");
  successSpy.mockClear();
  errorSpy.mockClear();

  renderWithProviders(<SettingsPage />);
  await user.click(await screen.findByRole("button", { name: "Protocols" }));

  await user.click(screen.getByRole("checkbox", { name: /DNS-over-TLS/ }));
  await user.clear(screen.getByLabelText("Certificate path"));
  await user.clear(screen.getByLabelText("Private key path"));
  await user.click(screen.getAllByRole("button", { name: /^save changes$/i })[0]);

  await waitFor(() => expect(successSpy).toHaveBeenCalledWith("3 settings updated"));
  expect(errorSpy).not.toHaveBeenCalled();
  expect(stored["serve.dot.enabled"]).toBe("false");
  expect(stored["serve.tls.cert"]).toBe("");
  expect(seen.indexOf("serve.dot.enabled")).toBeLessThan(seen.indexOf("serve.tls.cert"));
});

test("saving a serve.* setting keeps the status polling until the reconcile lands", async () => {
  const user = userEvent.setup();
  let statusReads = 0;
  // Reality lags intent, exactly as it does on the server: the reconcile
  // has not run when the first refetch after the save arrives.
  let reconciled = false;
  mockSettings(fullSettings());
  server.use(
    http.get("/api/v1/resolver/status", () => {
      statusReads += 1;
      return HttpResponse.json({
        encryption_downgraded: false,
        reason: "",
        serving: {
          dot: reconciled
            ? { enabled: true, listening: true, addr: ":853" }
            : { enabled: false, listening: false, addr: "" },
          doh: { enabled: false, listening: false, addr: "" },
        },
      });
    }),
    http.put("/api/v1/settings", () => new HttpResponse(null, { status: 204 })),
  );

  renderWithProviders(<SettingsPage />);
  await user.click(await screen.findByRole("button", { name: "Protocols" }));
  await waitFor(() => expect(statusReads).toBeGreaterThan(0));

  const listen = screen.getByLabelText("DNS-over-TLS listen address");
  await user.clear(listen);
  await user.type(listen, ":8853");
  await user.click(screen.getAllByRole("button", { name: /^save changes$/i })[0]);

  // The save's own invalidation accounts for one extra read.
  const afterSave = statusReads;
  reconciled = true;
  await waitFor(() => expect(statusReads).toBeGreaterThan(afterSave + 1), { timeout: 4000 });
  expect(
    await within(screen.getByRole("group", { name: "DNS-over-TLS" })).findByText(
      "Currently listening on :853",
    ),
  ).toBeInTheDocument();
});

// --- the dirty count, the baseline, and leaving with unsaved work ----------

test("a whitespace-only edit is not counted as a change", async () => {
  const user = userEvent.setup();
  mockSettings(fullSettings());
  let puts = 0;
  server.use(
    http.put("/api/v1/settings", () => {
      puts += 1;
      return new HttpResponse(null, { status: 204 });
    }),
  );

  renderWithProviders(<SettingsPage />);
  await screen.findByRole("button", { name: "Upstreams" });

  await user.click(screen.getByRole("button", { name: "Blocking" }));
  await user.type(screen.getByLabelText(/^blocked response ttl/i), " ");

  expect(screen.queryByText(/unsaved change/i)).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
  expect(puts).toBe(0);
});

test("a refetch with a new value moves a clean field and leaves a dirty one alone", async () => {
  const user = userEvent.setup();
  let current = fullSettings();
  server.use(http.get("/api/v1/settings", () => HttpResponse.json(current)));

  const { queryClient } = renderWithProviders(<SettingsPage />);
  await screen.findByRole("button", { name: "Upstreams" });

  await user.click(screen.getByRole("button", { name: "Blocking" }));
  const ttl = screen.getByLabelText(/^blocked response ttl/i);
  await user.clear(ttl);
  await user.type(ttl, "45");
  expect(screen.getByText("1 unsaved change")).toBeInTheDocument();

  // Another tab saves two keys: one this form has not touched, one it has.
  current = fullSettings({ "qlog.retention_days": "30", "blocking.ttl": "90" });
  await act(async () => {
    await queryClient.invalidateQueries({ queryKey: ["settings"] });
  });

  // The untouched field takes the server's value…
  await waitFor(() => expect(screen.getByLabelText(/^retention \(days\)/i)).toHaveValue("30"));
  // …and the one being edited keeps what was typed, still unsaved.
  expect(ttl).toHaveValue("45");
  expect(screen.getByText("1 unsaved change")).toBeInTheDocument();
});

test("a clean field the server moved is saved back from its new value", async () => {
  const user = userEvent.setup();
  let current = fullSettings();
  const puts: { key: string; value: string }[] = [];
  server.use(
    http.get("/api/v1/settings", () => HttpResponse.json(current)),
    http.put("/api/v1/settings", async ({ request }) => {
      puts.push((await request.json()) as { key: string; value: string });
      return new HttpResponse(null, { status: 204 });
    }),
  );

  const { queryClient } = renderWithProviders(<SettingsPage />);
  await screen.findByRole("button", { name: "Upstreams" });

  current = fullSettings({ "qlog.retention_days": "30" });
  await act(async () => {
    await queryClient.invalidateQueries({ queryKey: ["settings"] });
  });
  await user.click(screen.getByRole("button", { name: "Query logging" }));
  const retention = await screen.findByLabelText(/^retention \(days\)/i);
  await waitFor(() => expect(retention).toHaveValue("30"));

  await user.clear(retention);
  await user.type(retention, "60");
  await user.click(screen.getAllByRole("button", { name: /^save changes$/i })[0]);

  await waitFor(() => expect(puts).toEqual([{ key: "qlog.retention_days", value: "60" }]));
});

/** Settings under a route, with somewhere else to navigate to — the blocker
 * only has something to block when a navigation is actually attempted. */
function renderSettingsWithNav() {
  return renderWithProviders(
    <>
      <Link to="/zones">Zones</Link>
      <Routes>
        <Route path="/settings" element={<SettingsPage />} />
        <Route path="/zones" element={<p>the zones page</p>} />
      </Routes>
    </>,
    { route: "/settings" },
  );
}

// Three changed settings and a click on any nav item used to discard all
// three without a word.
test("leaving with unsaved changes asks first, and Stay keeps them", async () => {
  const user = userEvent.setup();
  mockSettings(fullSettings());

  renderSettingsWithNav();
  await screen.findByRole("button", { name: "Upstreams" });

  await user.click(screen.getByRole("button", { name: "Blocking" }));
  const ttl = screen.getByLabelText(/^blocked response ttl/i);
  await user.clear(ttl);
  await user.type(ttl, "45");

  await user.click(screen.getByRole("link", { name: "Zones" }));

  expect(await screen.findByText("Discard unsaved changes?")).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Keep editing" }));

  await waitFor(() =>
    expect(screen.queryByText("Discard unsaved changes?")).not.toBeInTheDocument(),
  );
  expect(screen.queryByText("the zones page")).not.toBeInTheDocument();
  expect(screen.getByLabelText(/^blocked response ttl/i)).toHaveValue("45");
});

test("Leave goes on to the page that was asked for", async () => {
  const user = userEvent.setup();
  mockSettings(fullSettings());

  renderSettingsWithNav();
  await screen.findByRole("button", { name: "Upstreams" });

  await user.click(screen.getByRole("button", { name: "Blocking" }));
  const ttl = screen.getByLabelText(/^blocked response ttl/i);
  await user.clear(ttl);
  await user.type(ttl, "45");

  await user.click(screen.getByRole("link", { name: "Zones" }));
  await screen.findByText("Discard unsaved changes?");
  await user.click(screen.getByRole("button", { name: "Discard and leave" }));

  expect(await screen.findByText("the zones page")).toBeInTheDocument();
});

test("a form with nothing unsaved navigates without asking", async () => {
  const user = userEvent.setup();
  mockSettings(fullSettings());

  renderSettingsWithNav();
  await screen.findByRole("button", { name: "Upstreams" });

  await user.click(screen.getByRole("link", { name: "Zones" }));

  expect(await screen.findByText("the zones page")).toBeInTheDocument();
  expect(screen.queryByText("Discard unsaved changes?")).not.toBeInTheDocument();
});

test("a cert path that saves and a key path that is rejected keeps only the key dirty", async () => {
  const user = userEvent.setup();
  mockSettings(fullSettings());
  const errorSpy = vi.spyOn(toast, "error");
  server.use(
    http.put("/api/v1/settings", async ({ request }) => {
      const body = (await request.json()) as { key: string };
      return body.key === "serve.tls.key"
        ? HttpResponse.json(
            { error: "tls: private key does not match public key" },
            { status: 400 },
          )
        : new HttpResponse(null, { status: 204 });
    }),
  );

  renderWithProviders(<SettingsPage />);
  await user.click(await screen.findByRole("button", { name: "Protocols" }));

  await user.type(screen.getByLabelText("Certificate path"), "/etc/dnsaur/tls.crt");
  await user.type(screen.getByLabelText("Private key path"), "/etc/dnsaur/other.key");
  await user.click(screen.getAllByRole("button", { name: /^save changes$/i })[0]);

  await waitFor(() =>
    expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/serve\.tls\.key/)),
  );
  // The rejected half stays dirty and retryable; the half that landed does
  // not, so the bar counts one rather than two.
  expect(await screen.findByText("1 unsaved change")).toBeInTheDocument();
  expect(screen.getByLabelText("Private key path")).toHaveValue("/etc/dnsaur/other.key");
  expect(screen.getByText("tls: private key does not match public key")).toBeInTheDocument();
});

test("Discard after a partial failure keeps what was saved", async () => {
  const user = userEvent.setup();
  mockSettings(fullSettings());
  server.use(
    http.put("/api/v1/settings", async ({ request }) => {
      const body = (await request.json()) as { key: string };
      return body.key === "qlog.retention_days"
        ? HttpResponse.json({ error: "nope" }, { status: 400 })
        : new HttpResponse(null, { status: 204 });
    }),
  );
  vi.spyOn(toast, "error");

  renderWithProviders(<SettingsPage />);
  await screen.findByRole("button", { name: "Upstreams" });

  await user.click(screen.getByRole("button", { name: "Blocking" }));
  const ttl = screen.getByLabelText(/^blocked response ttl/i);
  await user.clear(ttl);
  await user.type(ttl, "45");
  await user.click(screen.getByRole("button", { name: "Query logging" }));
  const retention = screen.getByLabelText(/^retention \(days\)/i);
  await user.clear(retention);
  await user.type(retention, "7");
  await user.click(screen.getAllByRole("button", { name: /^save changes$/i })[0]);

  expect(await screen.findByText("1 unsaved change")).toBeInTheDocument();

  await user.click(await screen.findByRole("button", { name: "Back" }));
  await user.click(screen.getAllByRole("button", { name: /^discard$/i })[0]);

  expect(screen.queryByText(/unsaved change/i)).not.toBeInTheDocument();
  // The blocked TTL landed, so Discard leaves it at 45 rather than putting
  // the loaded 30 back.
  expect(screen.getByLabelText(/^blocked response ttl/i)).toHaveValue("45");
  expect(screen.getByLabelText(/^retention \(days\)/i)).toHaveValue("90");
});

test("Back up now writes a backup and says where it went", async () => {
  const user = userEvent.setup();
  mockSettings(fullSettings());
  let posted = 0;
  server.use(
    http.post("/api/v1/backup", () => {
      posted += 1;
      return HttpResponse.json(
        { path: "/var/lib/dnsaur/backups/dnsaur-20260911T140822Z.db", bytes: 2_411_724 },
        { status: 201 },
      );
    }),
  );

  renderWithProviders(<SettingsPage />);

  await user.click(await screen.findByRole("button", { name: "Backup" }));
  await user.click(screen.getByRole("button", { name: /back up now/i }));

  expect(
    await screen.findByText("/var/lib/dnsaur/backups/dnsaur-20260911T140822Z.db"),
  ).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Copy backup path" })).toBeVisible();
  expect(screen.getByText(/2\.3 MB/)).toBeInTheDocument();
  expect(posted).toBe(1);
  // It is an action, not a field: nothing about it belongs to the form's
  // unsaved-changes count.
  expect(screen.queryByText(/unsaved change/i)).not.toBeInTheDocument();
});

// The 409 names the tool to run instead, which is the useful half, so it is
// shown as the server wrote it rather than reworded into "couldn't back up".
test("a postgres install is shown the server's own pg_dump answer", async () => {
  const user = userEvent.setup();
  mockSettings(fullSettings());
  server.use(
    http.post("/api/v1/backup", () =>
      HttpResponse.json(
        { error: "backups are a sqlite feature; use pg_dump for postgres" },
        { status: 409 },
      ),
    ),
  );

  renderWithProviders(<SettingsPage />);

  await user.click(await screen.findByRole("button", { name: "Backup" }));
  await user.click(screen.getByRole("button", { name: /back up now/i }));

  expect(
    await screen.findByText("backups are a sqlite feature; use pg_dump for postgres"),
  ).toBeInTheDocument();
});

// --- replica mode ---------------------------------------------------------

test("a replica keeps the local bands editable and shows the synced ones read-only", async () => {
  mockSettings(fullSettings());
  server.use(...replicaHandlers("https://main.lan"));

  renderWithProviders(<SettingsPage />);

  expect(await screen.findByText("Managed by the main")).toBeInTheDocument();

  // Synced: the main's to change.
  expect(screen.getByLabelText("Blocked response TTL (seconds)")).toBeDisabled();
  expect(screen.getByLabelText("Retention (days)")).toBeDisabled();
  await userEvent.click(screen.getByRole("button", { name: "Query logging" }));
  expect(screen.getByRole("button", { name: "Add exclusion" })).toBeDisabled();

  // Local: still this box's own. The Sync band is the one a replica has to
  // keep, since promotion is the way out of being one.
  expect(screen.getByLabelText("DNS-over-TLS listen address")).toBeEnabled();
  await userEvent.click(screen.getByRole("button", { name: "Sync" }));
  expect(screen.getByRole("button", { name: "Stop following" })).toBeEnabled();
});

test("a main leaves every band editable and shows no notice", async () => {
  mockSettings(fullSettings());

  renderWithProviders(<SettingsPage />);

  expect(await screen.findByLabelText("Blocked response TTL (seconds)")).toBeEnabled();
  expect(screen.queryByText(/^Managed by/)).not.toBeInTheDocument();
});

// The pull secret is minted by pairing (POST /sync/follow writes both keys), so the
// band has no box for it and this page has no way to type one.
test("the Sync band offers no key select, and keeps interval and override under Advanced", async () => {
  const user = userEvent.setup();
  mockSettings(fullSettings());
  server.use(...replicaHandlers("https://main.lan"));

  renderWithProviders(<SettingsPage />);
  await user.click(await screen.findByRole("button", { name: "Sync" }));

  expect(screen.queryByLabelText("Sync key")).not.toBeInTheDocument();
  expect(screen.queryByLabelText("Token")).not.toBeInTheDocument();

  await user.click(screen.getByRole("button", { name: /advanced/i }));
  expect(screen.getByLabelText("Pull interval (seconds)")).toBeEnabled();
  expect(screen.getByLabelText("Primary DNS address (override)")).toBeEnabled();

  // The top bar's replica chip links to /settings#sync, so the band has to
  // be an anchor the browser can actually land on.
  expect(document.getElementById("sync")).toContainElement(
    screen.getByRole("heading", { name: "Sync" }),
  );
});

test("arriving at /settings#sync opens the Sync panel", async () => {
  mockSettings(fullSettings());
  renderWithProviders(<SettingsPage />, { route: "/settings#sync" });
  expect(await screen.findByRole("heading", { name: "Sync" })).toBeVisible();
  expect(screen.getByRole("button", { name: "Sync" })).toHaveAttribute("aria-current", "page");
});

// A message under a control nobody can see is a save that fails for no
// stated reason: the disclosure has to give way to its own field's error.
test("an interval the server would refuse opens Advanced and says why", async () => {
  const user = userEvent.setup();
  mockSettings(fullSettings({ "sync.interval_seconds": "3" }));

  renderWithProviders(<SettingsPage />);
  await user.click(await screen.findByRole("button", { name: "Sync" }));

  expect(screen.getByRole("button", { name: /advanced/i })).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  await user.click(screen.getByRole("button", { name: "Blocking" }));
  const ttl = screen.getByLabelText(/^blocked response ttl/i);
  await user.clear(ttl);
  await user.type(ttl, "60");
  await user.click(screen.getAllByRole("button", { name: /^save changes$/i })[0]);

  expect(await screen.findByText("Must be 5 or more.")).toBeInTheDocument();
  expect(await screen.findByRole("button", { name: /advanced/i })).toHaveAttribute(
    "aria-expanded",
    "true",
  );
});

// The Sync band shows GET /sync/status, which is not a setting and so is not
// invalidated by the settings query — but a save is exactly what moves it.
test("saving a setting re-reads the sync status the band renders", async () => {
  const user = userEvent.setup();
  let statusReads = 0;
  mockSettings(fullSettings());
  server.use(
    http.get("/api/v1/sync/status", () => {
      statusReads += 1;
      return HttpResponse.json({ role: "main" });
    }),
    http.put("/api/v1/settings", () => new HttpResponse(null, { status: 204 })),
  );

  renderWithProviders(<SettingsPage />);
  await user.click(await screen.findByRole("button", { name: "Sync" }));
  await waitFor(() => expect(statusReads).toBe(1));

  await user.click(screen.getByRole("button", { name: "Blocking" }));
  const ttl = screen.getByLabelText(/^blocked response ttl/i);
  await user.clear(ttl);
  await user.type(ttl, "60");
  await user.click(screen.getAllByRole("button", { name: /^save changes$/i })[0]);

  await waitFor(() => expect(statusReads).toBe(2));
});

test("the DHCP band is not on a box with no engine", async () => {
  mockSettings(fullSettings());

  renderWithProviders(<SettingsPage />);

  expect(await screen.findByRole("button", { name: "Upstreams" })).toBeInTheDocument();
  expect(screen.queryByText("DHCP")).not.toBeInTheDocument();
});

test("the DHCP band saves exactly its own five keys", async () => {
  server.use(...dhcpHandlers());
  mockSettings(
    fullSettings({
      "dhcp.domain": "home.lan",
      "dhcp.lease_seconds": "3600",
      "dhcp.lease_poll_seconds": "10",
      "dhcp.ha_port": "8000",
      "serve.dhcp_interfaces": "",
    }),
  );
  const sent: { key: string; value: string }[] = [];
  server.use(
    http.put("/api/v1/settings", async ({ request }) => {
      sent.push((await request.json()) as { key: string; value: string });
      return new HttpResponse(null, { status: 204 });
    }),
  );

  renderWithProviders(<SettingsPage />);
  await userEvent.click(await screen.findByRole("button", { name: "DHCP" }));

  const retype = async (label: RegExp, value: string) => {
    const field = screen.getByLabelText(label);
    await userEvent.clear(field);
    await userEvent.type(field, value);
  };
  await retype(/^lease dns suffix/i, "lan.example");
  await retype(/^lease time/i, "7200");
  await retype(/^lease poll interval/i, "15");
  await retype(/^ha port/i, "8001");
  await retype(/^dhcp interfaces/i, "eth0, eth0.10");

  await userEvent.click(screen.getByRole("button", { name: /^save changes$/i }));

  await waitFor(() => expect(sent).toHaveLength(5));
  expect(Object.fromEntries(sent.map((s) => [s.key, s.value]))).toEqual({
    "dhcp.domain": "lan.example",
    "dhcp.lease_seconds": "7200",
    "dhcp.lease_poll_seconds": "15",
    "dhcp.ha_port": "8001",
    "serve.dhcp_interfaces": "eth0, eth0.10",
  });
});

test("the DHCP band refuses what the server would refuse", async () => {
  server.use(...dhcpHandlers());
  mockSettings(fullSettings({ "dhcp.lease_seconds": "3600", "dhcp.ha_port": "8000" }));
  const sent: string[] = [];
  server.use(
    http.put("/api/v1/settings", async ({ request }) => {
      sent.push(((await request.json()) as { key: string }).key);
      return new HttpResponse(null, { status: 204 });
    }),
  );

  renderWithProviders(<SettingsPage />);
  await userEvent.click(await screen.findByRole("button", { name: "DHCP" }));

  const retype = async (label: RegExp, value: string) => {
    const field = screen.getByLabelText(label);
    await userEvent.clear(field);
    await userEvent.type(field, value);
  };
  await retype(/^lease time/i, "60");
  await retype(/^ha port/i, "70000");
  await retype(/^lease dns suffix/i, "home.lan.");
  await retype(/^dhcp interfaces/i, "eth0, eth 1");

  await userEvent.click(screen.getByRole("button", { name: /^save changes$/i }));

  expect(await screen.findByText("Must be 300 or more.")).toBeInTheDocument();
  expect(screen.getByText("Must be a port number, 1-65535.")).toBeInTheDocument();
  expect(
    screen.getByText("Must be a domain suffix like home.lan, with no trailing dot."),
  ).toBeInTheDocument();
  expect(screen.getByText(/is not an interface name/)).toBeInTheDocument();
  expect(sent).toEqual([]);
});

test("a replica may still name its own DHCP interfaces", async () => {
  server.use(...dhcpHandlers({ sync: { role: "replica", peer_url: "https://main.lan" } }));
  mockSettings(fullSettings({ "dhcp.domain": "home.lan", "serve.dhcp_interfaces": "eth0" }));

  renderWithProviders(<SettingsPage />);
  await userEvent.click(await screen.findByRole("button", { name: "DHCP" }));

  expect(screen.getByLabelText(/^lease dns suffix/i)).toBeDisabled();
  expect(screen.getByLabelText(/^dhcp interfaces/i)).toBeEnabled();
});

test("OIDC settings lock env values and preserve the stored secret on save", async () => {
  const user = userEvent.setup();
  mockSettings(fullSettings());
  const saved = vi.fn<(body: unknown) => void>();
  server.use(
    http.get("/api/v1/settings/oidc", () =>
      HttpResponse.json({
        values: {
          issuer: "https://id.example",
          client_id: "web",
          allowed_subjects: "one",
          dashboard_url: "https://dns.example",
          enabled: "true",
        },
        locked: ["issuer"],
        has_secret: true,
      }),
    ),
    http.put("/api/v1/settings/oidc", async ({ request }) => {
      saved(await request.json());
      return new HttpResponse(null, { status: 204 });
    }),
  );
  renderWithProviders(<SettingsPage />);
  await user.click(await screen.findByRole("button", { name: "Single sign-on" }));
  expect(await screen.findByDisplayValue("https://id.example")).toBeDisabled();
  expect(screen.getByText("Set by environment")).toBeVisible();
  expect(screen.getByText("https://dns.example/api/v1/auth/oidc/callback")).toBeInTheDocument();
  expect(screen.getByLabelText("Client secret")).toHaveValue("");
  await user.click(screen.getByRole("tab", { name: "Access rules" }));
  await user.type(screen.getByLabelText("Allowed subjects"), "-two");
  await user.click(screen.getByRole("button", { name: "Review changes" }));
  expect(screen.getByText("one-two")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Back" }));
  expect(screen.getByLabelText("Allowed subjects")).toHaveValue("one-two");
  await user.click(screen.getByRole("button", { name: "Review changes" }));
  await user.type(screen.getByLabelText("Current local password"), "example");
  await user.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() =>
    expect(saved).toHaveBeenCalledWith({
      current_password: "example",
      values: { allowed_subjects: "one-two" },
    }),
  );
});

test("sign-in review returns to the missing provider field and keeps a new secret out of the summary", async () => {
  const user = userEvent.setup();
  mockSettings(fullSettings());
  server.use(
    http.get("/api/v1/settings/oidc", () =>
      HttpResponse.json({
        values: {
          enabled: "true",
          issuer: "https://id.example",
          dashboard_url: "https://dns.example",
          client_id: "web",
          admin_groups: "operators",
        },
        locked: [],
        has_secret: true,
        has_local_admin: true,
      }),
    ),
  );
  renderWithProviders(<SettingsPage />);
  await user.click(await screen.findByRole("button", { name: "Single sign-on" }));
  await user.type(await screen.findByLabelText("Issuer URL"), ".org");
  await user.click(screen.getByRole("tab", { name: "Access rules" }));
  await user.click(screen.getByRole("button", { name: "Review changes" }));
  expect(await screen.findByLabelText("Client secret")).toHaveFocus();
  await user.type(screen.getByLabelText("Client secret"), "new-example-value");
  await user.click(screen.getByRole("button", { name: "Review changes" }));
  const confirmation = await screen.findByRole("dialog", {
    name: "Confirm single sign-on changes",
  });
  expect(confirmation).toHaveTextContent("Only administrators can sign in");
  expect(confirmation).not.toHaveTextContent("new-example-value");
  expect(confirmation).toHaveTextContent("Updated");
});

test("an OIDC admin can create a local fallback and configure role rules without a local password", async () => {
  const user = userEvent.setup();
  mockSettings(fullSettings());
  const saved = vi.fn<(body: unknown) => void>();
  server.use(
    http.get("/api/v1/auth/me", () =>
      HttpResponse.json({
        id: 2,
        username: "alice",
        auth_method: "oidc",
        role: "admin",
        totp_enabled: false,
      }),
    ),
    http.get("/api/v1/settings/oidc", () =>
      HttpResponse.json({
        values: {
          enabled: "true",
          issuer: "https://id.example",
          dashboard_url: "https://dns.example",
          client_id: "web",
          allowed_groups: "staff",
          admin_groups: "operators",
        },
        locked: ["allowed_groups"],
        has_secret: true,
        has_local_admin: false,
      }),
    ),
    http.put("/api/v1/settings/local-admin", async ({ request }) => {
      saved(await request.json());
      return new HttpResponse(null, { status: 204 });
    }),
  );
  renderWithProviders(<SettingsPage />);
  await user.click(await screen.findByRole("button", { name: "Single sign-on" }));
  await user.click(await screen.findByRole("tab", { name: "Access rules" }));
  expect(await screen.findByLabelText("Allowed groups")).toBeDisabled();
  expect(screen.getByLabelText("Admin groups")).toHaveValue("operators");
  expect(screen.getByLabelText("Admin emails")).toBeEnabled();
  expect(screen.queryByLabelText("Current local password")).not.toBeInTheDocument();
  await user.click(screen.getByRole("tab", { name: "Provider" }));
  await user.click(screen.getByRole("button", { name: "Create local administrator" }));
  expect(screen.getByRole("link", { name: "Sign in again" })).toHaveAttribute(
    "href",
    "/api/v1/auth/oidc/start?reauth=1",
  );
  await user.type(screen.getByLabelText("Local username"), "rescue");
  await user.type(screen.getByLabelText("Local password"), "password123");
  await user.click(screen.getByRole("button", { name: "Create administrator" }));
  await waitFor(() =>
    expect(saved).toHaveBeenCalledWith({ username: "rescue", password: "password123" }),
  );
});

test("read-only users cannot edit settings or access OIDC configuration", async () => {
  mockSettings(fullSettings());
  server.use(
    http.get("/api/v1/auth/me", () =>
      HttpResponse.json({
        id: 3,
        username: "viewer",
        auth_method: "oidc",
        role: "read",
        totp_enabled: false,
      }),
    ),
  );
  renderWithProviders(<SettingsPage />);
  await screen.findByRole("button", { name: "Upstreams" });
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "Single sign-on" })).not.toBeInTheDocument(),
  );
  expect(screen.getByLabelText(/^minimum cache ttl/i)).toBeDisabled();
});

test("passkey settings preserve pinned environment fields and require local confirmation", async () => {
  const user = userEvent.setup();
  mockSettings(fullSettings());
  const saved = vi.fn<(body: unknown) => void>();
  server.use(
    http.get("/api/v1/settings/passkeys", () =>
      HttpResponse.json({ values: { origin: "https://dns.example" }, locked: ["origin"] }),
    ),
    http.put("/api/v1/settings/passkeys", async ({ request }) => {
      saved(await request.json());
      return new HttpResponse(null, { status: 204 });
    }),
  );
  renderWithProviders(<SettingsPage />);
  await user.click(await screen.findByRole("button", { name: "Passkeys" }));
  expect(await screen.findByLabelText("Dashboard origin")).toBeDisabled();
  await user.click(screen.getByLabelText("Enable passkeys"));
  await user.type(screen.getByLabelText("Current password"), "password123");
  await user.click(screen.getByRole("button", { name: "Save passkeys" }));
  await waitFor(() =>
    expect(saved).toHaveBeenCalledWith({
      values: { enabled: "true" },
      current_password: "password123",
    }),
  );
});

test("MCP settings respect deployment overrides and confirm local changes with both factors", async () => {
  const user = userEvent.setup();
  mockSettings(fullSettings());
  const save = vi.fn<(values: unknown) => void>();
  server.use(
    http.get("/api/v1/auth/me", () =>
      HttpResponse.json({
        id: 1,
        username: "admin",
        auth_method: "local",
        role: "admin",
        totp_enabled: true,
      }),
    ),
    http.get("/api/v1/settings/mcp", () =>
      HttpResponse.json({
        values: { enabled: true, allow_writes: false, allow_logs: false, allow_oauth: false },
        oidc_ready: true,
        locked: ["enabled"],
        replica: false,
        logging: true,
        tools: { read: ["get_status"], write: ["create_record"], logs: ["get_recent_queries"] },
      }),
    ),
    http.put("/api/v1/settings/mcp", async ({ request }) => {
      save(await request.json());
      return new HttpResponse(null, { status: 204 });
    }),
  );
  renderWithProviders(<SettingsPage />);
  await user.click(await screen.findByRole("button", { name: "MCP server" }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(await dialog.findByLabelText("Enable MCP")).toHaveAttribute("aria-disabled", "true");
  expect(dialog.getByText("Available tools (1)")).toBeInTheDocument();
  await user.click(dialog.getByLabelText("Allow query logs and analytics"));
  await user.click(dialog.getByText("Available tools (2)"));
  expect(dialog.getByText("get_recent_queries")).toBeVisible();
  expect(dialog.queryByText("create_record")).not.toBeInTheDocument();
  await user.click(dialog.getByRole("tab", { name: "Client setup" }));
  expect(dialog.getByRole("link", { name: /account/i })).toHaveAttribute("href", "/account");
  expect(dialog.getByText(/bearer_token_env_var/)).toBeVisible();
  await user.selectOptions(dialog.getByLabelText("MCP client"), "Claude Code");
  expect(dialog.getByText(/Bearer \$\{DNSAUR_API_TOKEN\}/)).toBeVisible();
  await user.selectOptions(dialog.getByLabelText("MCP client"), "Cursor");
  expect(dialog.getByText(/Bearer \$\{env:DNSAUR_API_TOKEN\}/)).toBeVisible();
  await user.click(dialog.getByRole("tab", { name: "Permissions" }));
  await user.click(dialog.getByLabelText("Allow OAuth sign-in"));
  await user.click(dialog.getByRole("tab", { name: "Client setup" }));
  expect(dialog.getByLabelText("MCP client")).toHaveValue("Cursor");
  await user.selectOptions(dialog.getByLabelText("MCP authentication"), "OAuth with SSO");
  expect(dialog.getByText(/one hour/i)).toBeVisible();
  for (const client of ["Cursor", "Claude Code", "Codex"]) {
    await user.selectOptions(dialog.getByLabelText("MCP client"), client);
    const config = dialog.getByText(/mcp_servers|mcpServers/);
    expect(config).toHaveTextContent("/mcp");
    expect(config).not.toHaveTextContent(/DNSAUR_API_TOKEN|Bearer|headers|bearer_token_env_var/);
  }
  await user.selectOptions(dialog.getByLabelText("MCP authentication"), "MCP token");
  expect(dialog.getByText(/bearer_token_env_var/)).toBeVisible();
  await user.click(dialog.getByRole("button", { name: "Review changes" }));
  const proof = within(await screen.findByRole("dialog", { name: "Confirm MCP changes" }));
  await user.type(proof.getByLabelText("Current password"), "password123");
  await user.type(proof.getByLabelText("Authenticator code"), "123456");
  await user.click(proof.getByRole("button", { name: "Save MCP settings" }));
  await waitFor(() =>
    expect(save).toHaveBeenCalledWith({
      values: { allow_logs: true, allow_oauth: true },
      current_password: "password123",
      totp_code: "123456",
    }),
  );
});

test("MCP settings explain missing replica writes and disabled query logging", async () => {
  const user = userEvent.setup();
  mockSettings(fullSettings());
  server.use(
    http.get("/api/v1/settings/mcp", () =>
      HttpResponse.json({
        values: { enabled: true, allow_writes: true, allow_logs: true, allow_oauth: true },
        oidc_ready: false,
        locked: ["enabled", "allow_writes", "allow_logs"],
        replica: true,
        logging: false,
        tools: { read: ["get_status"], write: ["create_record"], logs: ["get_recent_queries"] },
      }),
    ),
  );
  renderWithProviders(<SettingsPage />);
  await user.click(await screen.findByRole("button", { name: "MCP server" }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(await dialog.findByText("Available tools (1)")).toBeVisible();
  expect(dialog.getByText(/configure OIDC/i)).toBeVisible();
  expect(dialog.queryByLabelText("MCP authentication")).not.toBeInTheDocument();
  expect(dialog.getByText(/replicas always/i)).toBeVisible();
  expect(dialog.getByText(/query logging is off/i)).toBeVisible();
  expect(dialog.queryByLabelText("Current password")).not.toBeInTheDocument();
});

test("retrying a partial save only resubmits failed settings and explains a restart", async () => {
  const user = userEvent.setup();
  const settings = fullSettings();
  const writes: string[] = [];
  let failCache = true;
  server.use(
    http.get("/api/v1/settings", () => HttpResponse.json(settings)),
    http.put("/api/v1/settings", async ({ request }) => {
      const { key, value } = (await request.json()) as { key: string; value: string };
      writes.push(key);
      if (key === "cache.max_entries" && failCache)
        return HttpResponse.json({ error: "temporarily unavailable" }, { status: 503 });
      settings[key] = value;
      return new HttpResponse(null, { status: 204 });
    }),
  );
  renderWithProviders(<SettingsPage />);
  await user.selectOptions(await screen.findByLabelText("Strategy"), "failover");
  await user.click(screen.getByRole("button", { name: "Cache" }));
  fireEvent.change(screen.getByLabelText("Maximum cache entries"), { target: { value: "5000" } });
  await user.click(screen.getByRole("button", { name: "Save changes" }));
  expect(
    await screen.findByRole("dialog", { name: /1 change still needs attention/i }),
  ).toHaveTextContent("Maximum cache entries");
  failCache = false;
  await user.click(screen.getByRole("button", { name: "Retry save" }));
  expect(await screen.findByRole("dialog", { name: "Settings saved" })).toHaveTextContent(
    "Restart dnsaur",
  );
  expect(writes.filter((key) => key === "upstream.strategy")).toHaveLength(1);
  expect(writes.filter((key) => key === "cache.max_entries")).toHaveLength(2);
  expect(settings["cache.max_entries"]).toBe("5000");
  await user.click(screen.getByRole("button", { name: "Done" }));
  expect(screen.queryByText(/unsaved change/i)).toBeNull();
});
