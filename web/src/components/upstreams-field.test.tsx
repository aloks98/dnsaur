import { useState } from "react";
import { expect, test, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { parseUpstreams } from "../lib/upstreams";
import { UpstreamsField } from "./upstreams-field";

// UpstreamsField has no react-query/router dependency (unlike pause-control.tsx), so
// plain `render` is enough — see dnsaur-logo.test.tsx for the same no-providers
// shape.

test("given a plain value, the Plain transport is selected and there is no Server name field", () => {
  render(
    <UpstreamsField value="1.1.1.1:53,1.0.0.1:53" onChange={vi.fn<(next: string) => void>()} />,
  );

  expect(screen.getByLabelText("Transport")).toHaveValue("plain");
  expect(screen.getByLabelText("Transport")).not.toHaveValue("tls");
  expect(screen.queryByLabelText(/server name/i)).not.toBeInTheDocument();
  // The preset row only exists for encrypted transports.
  expect(screen.queryByText(/preset/i)).not.toBeInTheDocument();
});

test("given a tls:// value, DNS-over-TLS is selected and address/name show as separate values", () => {
  render(
    <UpstreamsField
      value="tls://1.1.1.1:853#cloudflare-dns.com"
      onChange={vi.fn<(next: string) => void>()}
    />,
  );

  expect(screen.getByLabelText("Transport")).toHaveValue("tls");
  expect(screen.getByLabelText("Address")).toHaveValue("1.1.1.1:853");
  expect(screen.getByLabelText("Server name")).toHaveValue("cloudflare-dns.com");
});

test("choosing the Cloudflare preset under DNS-over-TLS emits a value parseUpstreams accepts, all tls", () => {
  const onChange = vi.fn<(next: string) => void>();
  render(<UpstreamsField value="" onChange={onChange} />);

  fireEvent.change(screen.getByLabelText("Transport"), { target: { value: "tls" } });
  fireEvent.click(screen.getByRole("button", { name: /^cloudflare$/i }));

  expect(onChange).toHaveBeenCalled();
  const emitted = onChange.mock.calls.at(-1)?.[0] as string;
  const parsed = parseUpstreams(emitted);
  if (!parsed.ok) throw new Error(`emitted value was rejected: ${parsed.error.message}`);
  expect(parsed.entries.every((e) => e.scheme === "tls")).toBe(true);
  expect(parsed.entries).toHaveLength(2);

  const addresses = screen.getAllByLabelText("Address");
  const names = screen.getAllByLabelText("Server name");
  expect(addresses.map((el) => (el as HTMLInputElement).value)).toEqual([
    "1.1.1.1:853",
    "1.0.0.1:853",
  ]);
  expect(names.map((el) => (el as HTMLInputElement).value)).toEqual([
    "cloudflare-dns.com",
    "cloudflare-dns.com",
  ]);
});

test("choosing the Cloudflare preset under DNS-over-HTTPS shows one row with the /dns-query path", () => {
  const onChange = vi.fn<(next: string) => void>();
  render(<UpstreamsField value="" onChange={onChange} />);

  fireEvent.change(screen.getByLabelText("Transport"), { target: { value: "https" } });
  fireEvent.click(screen.getByRole("button", { name: /^cloudflare$/i }));

  const emitted = onChange.mock.calls.at(-1)?.[0] as string;
  const parsed = parseUpstreams(emitted);
  if (!parsed.ok) throw new Error(`emitted value was rejected: ${parsed.error.message}`);
  expect(parsed.entries).toHaveLength(1);
  expect(parsed.entries[0].scheme).toBe("https");

  expect(screen.getAllByLabelText("Address")).toHaveLength(1);
  expect(screen.getByLabelText("Path")).toHaveValue("/dns-query");
  expect(screen.getByLabelText("Server name")).toHaveValue("cloudflare-dns.com");
});

test("typing a hostname into Address under DNS-over-TLS shows the fix-it message and emits a value the schema rejects", () => {
  const onChange = vi.fn<(next: string) => void>();
  render(<UpstreamsField value="" onChange={onChange} />);

  fireEvent.change(screen.getByLabelText("Transport"), { target: { value: "tls" } });
  fireEvent.click(screen.getByRole("button", { name: /^custom$/i }));
  onChange.mockClear();
  fireEvent.change(screen.getByLabelText("Address"), {
    target: { value: "cloudflare-dns.com" },
  });

  expect(
    screen.getByText("Needs an address, not a name. Put the name in Server name."),
  ).toBeInTheDocument();
  expect(screen.getByLabelText("Address")).toHaveAttribute("aria-invalid", "true");

  expect(onChange).toHaveBeenCalled();
  const emitted = onChange.mock.calls.at(-1)?.[0] as string;
  expect(emitted).toContain("cloudflare-dns.com");
  expect(parseUpstreams(emitted).ok).toBe(false);
});

test("correcting a rejected row emits again and clears the row error", () => {
  const onChange = vi.fn<(next: string) => void>();
  function Harness() {
    const [value, setValue] = useState("");
    return (
      <UpstreamsField
        value={value}
        onChange={(next) => {
          onChange(next);
          setValue(next);
        }}
      />
    );
  }
  render(<Harness />);

  fireEvent.change(screen.getByLabelText("Transport"), { target: { value: "tls" } });
  fireEvent.change(screen.getByLabelText("Address"), { target: { value: "dns.google" } });
  const rejected = onChange.mock.calls.at(-1)?.[0] as string;
  expect(rejected).toContain("dns.google");
  expect(parseUpstreams(rejected).ok).toBe(false);

  // The rows survive the invalid value round-tripping back in as `value` —
  // re-deriving from it would collapse the table to one Plain row.
  fireEvent.change(screen.getByLabelText("Server name"), { target: { value: "dns.google" } });
  fireEvent.change(screen.getByLabelText("Address"), { target: { value: "8.8.8.8:853" } });

  expect(screen.getByLabelText("Transport")).toHaveValue("tls");
  expect(
    screen.queryByText("Needs an address, not a name. Put the name in Server name."),
  ).not.toBeInTheDocument();
  const emitted = onChange.mock.calls.at(-1)?.[0] as string;
  const parsed = parseUpstreams(emitted);
  if (!parsed.ok) throw new Error(`emitted value was rejected: ${parsed.error.message}`);
  expect(parsed.entries).toEqual([
    expect.objectContaining({ scheme: "tls", addr: "8.8.8.8:853", verifyName: "dns.google" }),
  ]);
});

test("switching DNS-over-TLS to Plain keeps the addresses and drops the server names", () => {
  const onChange = vi.fn<(next: string) => void>();
  render(
    <UpstreamsField
      value="tls://1.1.1.1:853#cloudflare-dns.com,tls://1.0.0.1:853#cloudflare-dns.com"
      onChange={onChange}
    />,
  );

  fireEvent.change(screen.getByLabelText("Transport"), { target: { value: "plain" } });

  expect(screen.getByText("Server names dropped.")).toBeInTheDocument();
  expect(screen.queryByLabelText(/server name/i)).not.toBeInTheDocument();

  const emitted = onChange.mock.calls.at(-1)?.[0] as string;
  const parsed = parseUpstreams(emitted);
  if (!parsed.ok) throw new Error(`emitted value was rejected: ${parsed.error.message}`);
  expect(parsed.entries.map((e) => e.scheme)).toEqual(["udp", "udp"]);
  expect(parsed.entries.map((e) => e.addr)).toEqual(["1.1.1.1:853", "1.0.0.1:853"]);
});

test("switching Plain with a hostname entry to DNS-over-TLS clears the entries and says so", () => {
  const onChange = vi.fn<(next: string) => void>();
  render(<UpstreamsField value="resolver.lan:5353" onChange={onChange} />);

  fireEvent.change(screen.getByLabelText("Transport"), { target: { value: "tls" } });

  expect(screen.getByText("Entries cleared — they had no address.")).toBeInTheDocument();
  expect(onChange).toHaveBeenCalledWith("");
  // Left with one empty row to fill in, not zero rows and nowhere to type.
  expect(screen.getByLabelText("Address")).toHaveValue("");
});

test("removing a row re-validates and re-emits the remaining ones", () => {
  const onChange = vi.fn<(next: string) => void>();
  render(
    <UpstreamsField
      value="tls://1.1.1.1:853#cloudflare-dns.com,tls://1.0.0.1:853#cloudflare-dns.com"
      onChange={onChange}
    />,
  );

  const removeButtons = screen.getAllByRole("button", { name: /remove/i });
  fireEvent.click(removeButtons[1]);

  const emitted = onChange.mock.calls.at(-1)?.[0] as string;
  const parsed = parseUpstreams(emitted);
  if (!parsed.ok) throw new Error(`emitted value was rejected: ${parsed.error.message}`);
  expect(parsed.entries).toHaveLength(1);
  expect(parsed.entries[0].addr).toBe("1.1.1.1:853");
});

test("Add resolver appends a blank, editable row without emitting a change", () => {
  const onChange = vi.fn<(next: string) => void>();
  render(<UpstreamsField value="1.1.1.1:53" onChange={onChange} />);

  fireEvent.click(screen.getByRole("button", { name: /add resolver/i }));

  expect(screen.getAllByLabelText("Address")).toHaveLength(2);
  expect(onChange).not.toHaveBeenCalled();
});

test("the hint below the table names the actual rule for the selected transport", () => {
  const { rerender } = render(
    <UpstreamsField value="1.1.1.1:53" onChange={vi.fn<(next: string) => void>()} />,
  );
  expect(screen.getByText("Plain UDP, with TCP fallback on truncation.")).toBeInTheDocument();

  rerender(
    <UpstreamsField
      value="tls://1.1.1.1:853#cloudflare-dns.com"
      onChange={vi.fn<(next: string) => void>()}
    />,
  );
  expect(screen.getByText("Use an IP address and port for each resolver.")).toBeInTheDocument();
});

test("plain shows only an Address column, no Server name or Path", () => {
  render(
    <UpstreamsField value="1.1.1.1:53,1.0.0.1:53" onChange={vi.fn<(next: string) => void>()} />,
  );

  const headerRow = screen.getAllByLabelText("Address")[0].closest("div")!;
  expect(within(headerRow).queryByText("Server name")).not.toBeInTheDocument();
  expect(within(headerRow).queryByText("Path")).not.toBeInTheDocument();
});

test("typing a bare % into Server name is rejected in-row rather than thrown", () => {
  const onChange = vi.fn<(next: string) => void>();
  render(<UpstreamsField value="tls://1.1.1.1:853#cloudflare-dns.com" onChange={onChange} />);
  onChange.mockClear();

  expect(() =>
    fireEvent.change(screen.getByLabelText("Server name"), { target: { value: "100%" } }),
  ).not.toThrow();

  expect(screen.getByLabelText("Server name")).toHaveValue("100%");
  expect(screen.getByLabelText("Address")).toHaveAttribute("aria-invalid", "true");
  expect(parseUpstreams(onChange.mock.calls.at(-1)?.[0] as string).ok).toBe(false);
});

test("a stored value with a malformed percent-escape renders instead of throwing", () => {
  expect(() =>
    render(
      <UpstreamsField value="tls://1.1.1.1:853#a%zz" onChange={vi.fn<(next: string) => void>()} />,
    ),
  ).not.toThrow();

  expect(screen.getByLabelText("Transport")).toHaveValue("plain");
  expect(screen.getByLabelText("Address")).toHaveValue("tls://1.1.1.1:853#a%zz");
});

test("clicking Custom after a preset is applied keeps the rows and pins the chip to Custom", () => {
  const onChange = vi.fn<(next: string) => void>();
  render(<UpstreamsField value="" onChange={onChange} />);

  fireEvent.change(screen.getByLabelText("Transport"), { target: { value: "tls" } });
  fireEvent.click(screen.getByRole("button", { name: /^cloudflare$/i }));

  const addressesBefore = screen
    .getAllByLabelText("Address")
    .map((el) => (el as HTMLInputElement).value);
  const namesBefore = screen
    .getAllByLabelText("Server name")
    .map((el) => (el as HTMLInputElement).value);

  fireEvent.click(screen.getByRole("button", { name: /^custom$/i }));

  expect(screen.getAllByLabelText("Address").map((el) => (el as HTMLInputElement).value)).toEqual(
    addressesBefore,
  );
  expect(
    screen.getAllByLabelText("Server name").map((el) => (el as HTMLInputElement).value),
  ).toEqual(namesBefore);
  expect(screen.getByRole("button", { name: /^custom$/i })).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByRole("button", { name: /^cloudflare$/i })).toHaveAttribute(
    "aria-pressed",
    "false",
  );
});

test("choosing a named preset after Custom clears the pin and re-applies that preset's rows", () => {
  const onChange = vi.fn<(next: string) => void>();
  render(<UpstreamsField value="" onChange={onChange} />);

  fireEvent.change(screen.getByLabelText("Transport"), { target: { value: "tls" } });
  fireEvent.click(screen.getByRole("button", { name: /^cloudflare$/i }));
  fireEvent.click(screen.getByRole("button", { name: /^custom$/i }));

  fireEvent.click(screen.getByRole("button", { name: /^cloudflare$/i }));

  expect(screen.getByRole("button", { name: /^cloudflare$/i })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  expect(screen.getByRole("button", { name: /^custom$/i })).toHaveAttribute(
    "aria-pressed",
    "false",
  );
  const addresses = screen.getAllByLabelText("Address").map((el) => (el as HTMLInputElement).value);
  expect(addresses).toEqual(["1.1.1.1:853", "1.0.0.1:853"]);
});

test("changing transport clears the Custom pin, so a row set that still matches a preset lights it again", () => {
  const onChange = vi.fn<(next: string) => void>();
  render(<UpstreamsField value="" onChange={onChange} />);

  fireEvent.change(screen.getByLabelText("Transport"), { target: { value: "tls" } });
  fireEvent.click(screen.getByRole("button", { name: /^quad9$/i }));
  fireEvent.click(screen.getByRole("button", { name: /^custom$/i }));

  fireEvent.change(screen.getByLabelText("Transport"), { target: { value: "https" } });
  fireEvent.change(screen.getByLabelText("Transport"), { target: { value: "tls" } });

  expect(screen.getAllByLabelText("Address").map((el) => (el as HTMLInputElement).value)).toEqual([
    "9.9.9.9:853",
    "149.112.112.112:853",
  ]);
  expect(screen.getByRole("button", { name: /^quad9$/i })).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByRole("button", { name: /^custom$/i })).toHaveAttribute(
    "aria-pressed",
    "false",
  );
});

test("with no pin set, hand-editing a preset row away from the preset still moves the chip to Custom on its own", () => {
  const onChange = vi.fn<(next: string) => void>();
  render(<UpstreamsField value="" onChange={onChange} />);

  fireEvent.change(screen.getByLabelText("Transport"), { target: { value: "tls" } });
  fireEvent.click(screen.getByRole("button", { name: /^cloudflare$/i }));

  fireEvent.change(screen.getAllByLabelText("Address")[0], {
    target: { value: "1.1.1.2:853" },
  });

  expect(screen.getByRole("button", { name: /^custom$/i })).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByRole("button", { name: /^cloudflare$/i })).toHaveAttribute(
    "aria-pressed",
    "false",
  );
});

// Rows are keyed by a stable per-row id, not by array index.
test("removing a row leaves focus in the row that was being edited", () => {
  render(
    <UpstreamsField
      value="tls://1.1.1.1:853#a.test,tls://1.0.0.1:853#b.test,tls://9.9.9.9:853#c.test"
      onChange={vi.fn<(next: string) => void>()}
    />,
  );

  const third = screen.getAllByLabelText("Address")[2] as HTMLInputElement;
  expect(third).toHaveValue("9.9.9.9:853");
  third.focus();
  expect(document.activeElement).toBe(third);

  fireEvent.click(screen.getAllByRole("button", { name: "Remove" })[0]);

  expect(screen.getAllByLabelText("Address")).toHaveLength(2);
  expect(document.activeElement).toHaveValue("9.9.9.9:853");
});

test("switching DNS-over-TLS to DNS-over-HTTPS moves the default port and keeps the names", () => {
  const onChange = vi.fn<(next: string) => void>();
  render(<UpstreamsField value="" onChange={onChange} />);

  fireEvent.change(screen.getByLabelText("Transport"), { target: { value: "tls" } });
  fireEvent.click(screen.getByRole("button", { name: /^cloudflare$/i }));
  onChange.mockClear();

  fireEvent.change(screen.getByLabelText("Transport"), { target: { value: "https" } });

  expect(onChange).toHaveBeenLastCalledWith(
    "https://1.1.1.1:443/dns-query#cloudflare-dns.com," +
      "https://1.0.0.1:443/dns-query#cloudflare-dns.com",
  );
  expect(screen.getAllByLabelText("Address").map((el) => (el as HTMLInputElement).value)).toEqual([
    "1.1.1.1:443",
    "1.0.0.1:443",
  ]);
});

test("switching DNS-over-HTTPS to DNS-over-TLS moves the default port back", () => {
  const onChange = vi.fn<(next: string) => void>();
  render(
    <UpstreamsField value="https://1.1.1.1:443/dns-query#cloudflare-dns.com" onChange={onChange} />,
  );
  onChange.mockClear();

  fireEvent.change(screen.getByLabelText("Transport"), { target: { value: "tls" } });

  expect(onChange).toHaveBeenLastCalledWith("tls://1.1.1.1:853#cloudflare-dns.com");
});

test("a non-default port survives a switch between encrypted transports unchanged", () => {
  const onChange = vi.fn<(next: string) => void>();
  // :8853 is not DoT's default, so it is the operator's choice and stays
  // theirs. Nothing is cleared either way — the addresses are still valid.
  render(<UpstreamsField value="tls://1.1.1.1:8853#dns.example.net" onChange={onChange} />);
  onChange.mockClear();

  fireEvent.change(screen.getByLabelText("Transport"), { target: { value: "https" } });

  expect(onChange).toHaveBeenLastCalledWith("https://1.1.1.1:8853/dns-query#dns.example.net");
  expect(screen.getAllByLabelText("Address").map((el) => (el as HTMLInputElement).value)).toEqual([
    "1.1.1.1:8853",
  ]);
});

test("a bracketed IPv6 address keeps its brackets across an encrypted switch", () => {
  const onChange = vi.fn<(next: string) => void>();
  render(<UpstreamsField value="tls://[2606:4700::1111]:853#one.one" onChange={onChange} />);
  onChange.mockClear();

  fireEvent.change(screen.getByLabelText("Transport"), { target: { value: "https" } });

  expect(onChange).toHaveBeenLastCalledWith("https://[2606:4700::1111]:443/dns-query#one.one");
});
