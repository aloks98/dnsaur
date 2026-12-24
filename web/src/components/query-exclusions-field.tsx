import { Plus, Trash2 } from "lucide-react";
import { Button, Input } from "@e412/rnui-react";
import { z } from "zod";

const rulesSchema = z.array(
  z.strictObject({
    domain: z.string().optional(),
    clients: z.string().optional(),
    qtype: z.string().optional(),
    rcode: z.string().optional(),
    disabled: z.boolean().optional(),
  }),
);
type Rules = z.infer<typeof rulesSchema>;

function readRules(value: string) {
  try {
    return rulesSchema.parse(JSON.parse(value));
  } catch {
    return null;
  }
}

const fields = [
  { key: "domain", label: "Domain", placeholder: "localhost or *.example.org" },
  { key: "clients", label: "Client IP or CIDR", placeholder: "10.0.1.11, 10.0.1.12" },
  { key: "qtype", label: "Query type", placeholder: "Any" },
  { key: "rcode", label: "Response status", placeholder: "Any" },
] as const;

export function QueryExclusionsField({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  const rules = readRules(value);
  if (!rules) {
    return (
      <p role="alert">Couldn’t read the saved exclusions. Check qlog.exclusions in the API.</p>
    );
  }

  function setRules(next: Rules) {
    onChange(JSON.stringify(next));
  }

  return (
    <div className="grid gap-3">
      <p className="text-xs text-pretty text-muted-foreground">
        Queries still resolve. If all filled fields in any enabled rule match, DNSaur skips the
        query log, live tail and statistics.
      </p>
      {rules.length > 0 && (
        <p className="text-xs text-pretty text-muted-foreground">
          Use *.example.org for subdomains only. Separate clients with commas. Keep NOERROR to see
          failed checks.
        </p>
      )}
      {rules.map((rule, index) => {
        const update = (change: Rules[number]) =>
          setRules(rules.with(index, { ...rule, ...change }));
        return (
          <fieldset
            key={index}
            aria-label={`Exclusion ${index + 1}`}
            className="min-w-0 border border-border"
          >
            <div className="flex items-center gap-4 border-b border-border bg-muted px-3 py-1">
              <span className="text-xs font-medium">Rule {index + 1}</span>
              <label className="flex items-center gap-2 text-xs">
                <input
                  type="checkbox"
                  className="accent-primary"
                  checked={!rule.disabled}
                  onChange={(e) => update({ disabled: !e.target.checked })}
                />
                Enabled
              </label>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="ml-auto"
                aria-label={`Delete exclusion ${index + 1}`}
                onClick={() => setRules(rules.filter((_, i) => i !== index))}
              >
                <Trash2 aria-hidden /> Delete
              </Button>
            </div>
            <div className="grid gap-3 p-3 lg:grid-cols-2 xl:grid-cols-[1.6fr_2fr_1fr_1fr]">
              {fields.map(({ key, label, placeholder }) => (
                <label key={key} className="grid min-w-0 gap-1.5 text-xs">
                  {label}
                  <Input
                    className="font-mono"
                    autoComplete="off"
                    spellCheck={false}
                    value={rule[key] ?? ""}
                    placeholder={placeholder}
                    onChange={(e) => update({ [key]: e.target.value })}
                  />
                </label>
              ))}
            </div>
            {!rule.disabled &&
              !rule.domain?.trim() &&
              !rule.clients?.trim() &&
              !rule.qtype?.trim() &&
              rule.rcode?.trim() && (
                <p className="px-3 pb-3 text-xs text-warning-foreground">
                  This excludes every {rule.rcode.toUpperCase()} response for all domains and
                  clients.
                </p>
              )}
          </fieldset>
        );
      })}
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="justify-self-start"
        onClick={() => setRules([...rules, { rcode: "NOERROR" }])}
      >
        <Plus aria-hidden /> Add exclusion
      </Button>
    </div>
  );
}
