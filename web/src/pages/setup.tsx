import { useState } from "react";
import { useNavigate } from "react-router";
import { CircleCheck, Router, TriangleAlert } from "lucide-react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { useQueryClient } from "@tanstack/react-query";
import { Button, Checkbox } from "@e412/rnui-react";
import { api, ApiError } from "../api/client";
import type { List } from "../api/types";
import {
  AuthError,
  AuthField,
  AuthLayout,
  authLink,
  primaryAction,
  secondaryAction,
} from "../components/auth-layout";
import { authKeys, useSetup, useSetupSignIn } from "../hooks/use-auth";
import { useAddList, useAssignGroupLists } from "../hooks/use-filters";
import { DEFAULT_GROUP_ID } from "../lib/query-rows";

/** The starter lists go to the group every unpinned device resolves in. */
const STARTER_GROUP_ID = DEFAULT_GROUP_ID;

/**
 * Every URL here is fetched on first run, so a dead one is the worst possible first
 * impression: the wizard reports success and the instance filters nothing. hagezi's
 * path is `wildcard/`, not `hosts/`.
 */
const STARTER_LISTS = [
  {
    key: "stevenblack",
    name: "StevenBlack hosts",
    url: "https://raw.githubusercontent.com/StevenBlack/hosts/master/hosts",
    description: "Blocks ads and malware.",
    default: true,
  },
  {
    key: "hagezi",
    name: "HaGeZi Pro",
    url: "https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/pro.txt",
    description: "Stricter filtering. May block sites you use.",
    default: true,
  },
  {
    key: "oisd",
    name: "OISD Small",
    url: "https://small.oisd.nl/",
    description: "Blocks common ads with fewer disruptions.",
    default: true,
  },
  {
    key: "tracking",
    name: "Kids: tracking",
    url: "https://raw.githubusercontent.com/blocklistproject/Lists/master/tracking.txt",
    description: "Adds protection against trackers.",
    default: false,
  },
] as const;

/**
 * The account step's rules, mirroring POST /setup (internal/api's handleSetup
 * rejects an empty username and a password under 8 characters).
 */
const accountFormSchema = z
  .object({
    username: z.string().min(1, "Enter a username."),
    password: z
      .string()
      .min(1, "Enter a password.")
      .min(8, "Password must be at least 8 characters."),
    confirmPassword: z.string().min(1, "Re-enter your password."),
  })
  .superRefine((values, ctx) => {
    if (values.confirmPassword !== values.password) {
      ctx.addIssue({
        code: "custom",
        message: "Passwords don't match.",
        path: ["confirmPassword"],
      });
    }
  });

type AccountFormValues = z.infer<typeof accountFormSchema>;

type ListOutcome =
  | { status: "skipped" }
  | { status: "failed"; saved: number; failed: string[] }
  | { status: "assigned"; count: number; entries?: number; failed: string[] };

type Stage =
  | { name: "welcome" | "admin" | "sign-in" }
  | { name: "lists"; username: string }
  | { name: "done"; username: string; outcome: ListOutcome };

function focusHeading(heading: HTMLHeadingElement | null) {
  heading?.focus();
}

function AdminForm({
  onCreated,
  onSignIn,
}: {
  onCreated: (username: string | null) => void;
  onSignIn: () => void;
}) {
  const setup = useSetup();
  const signIn = useSetupSignIn();
  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<AccountFormValues>({
    resolver: zodResolver(accountFormSchema),
    defaultValues: { username: "", password: "", confirmPassword: "" },
  });

  async function createAccount({ username, password }: AccountFormValues) {
    try {
      await setup.mutateAsync({ username, password });
    } catch {
      // The mutation error is displayed alongside the submit button.
      return;
    }
    try {
      await signIn.mutateAsync({ username, password });
      onCreated(username);
    } catch {
      onCreated(null);
    }
  }

  const conflict = setup.error instanceof ApiError && setup.error.status === 409;
  return (
    <AuthLayout
      title="Create an admin account"
      headingRef={focusHeading}
      step={1}
      description="Next, you can choose blocklists or skip them."
    >
      <form
        className="flex flex-col gap-6 sm:gap-5"
        onSubmit={handleSubmit(createAccount)}
        noValidate
      >
        <div className="flex flex-col gap-[18px]">
          <AuthField
            {...register("username")}
            label="Username"
            autoComplete="username"
            error={errors.username?.message}
          />
          <AuthField
            {...register("password")}
            type="password"
            label="Password"
            hint="At least 8 characters"
            autoComplete="new-password"
            error={errors.password?.message}
          />
          <AuthField
            {...register("confirmPassword")}
            type="password"
            label="Confirm password"
            autoComplete="new-password"
            error={errors.confirmPassword?.message}
          />
        </div>
        {setup.error && (
          <AuthError>
            {conflict
              ? "An admin account already exists."
              : setup.error instanceof ApiError
                ? setup.error.message
                : "Couldn’t create the account. Try again."}
          </AuthError>
        )}
        {conflict ? (
          <Button type="button" className={primaryAction} onClick={onSignIn}>
            Go to sign in
          </Button>
        ) : (
          <Button type="submit" className={primaryAction} disabled={isSubmitting}>
            {isSubmitting ? "Creating account…" : "Create account"}
          </Button>
        )}
      </form>
    </AuthLayout>
  );
}

// Group assignment refreshes the filters synchronously. An unavailable count
// must not undo the successful assignment in the completion report.
async function readEntryCount(ids: number[]) {
  const lists = await api.get<List[]>("/filters/lists");
  let total = 0;
  for (const id of ids) {
    const list = lists.find((item) => item.id === id);
    if (!list || list.last_status !== "ok") return undefined;
    total += list.entry_count;
  }
  return total;
}

function listCount(n: number) {
  return n === 1 ? "1 blocklist" : n + " blocklists";
}

function Blocklists({ onDone }: { onDone: (outcome: ListOutcome) => void }) {
  const addList = useAddList();
  const assignGroupLists = useAssignGroupLists();
  const [applying, setApplying] = useState(false);
  const [selected, setSelected] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(STARTER_LISTS.map((l) => [l.key, l.default])),
  );
  const chosen = STARTER_LISTS.filter((list) => selected[list.key]);

  async function applyStarterLists() {
    if (applying) return;
    if (!chosen.length) return onDone({ status: "skipped" });
    setApplying(true);
    const created: number[] = [];
    const failed: string[] = [];
    for (const list of chosen) {
      try {
        const res = await addList.mutateAsync({ url: list.url, kind: "block", name: list.name });
        created.push(res.id);
      } catch {
        failed.push(list.name);
      }
    }

    if (!created.length) return onDone({ status: "failed", saved: 0, failed });
    try {
      await assignGroupLists.mutateAsync({ groupId: STARTER_GROUP_ID, listIds: created });
    } catch {
      return onDone({ status: "failed", saved: created.length, failed });
    }
    const entries = await readEntryCount(created).catch(() => undefined);
    onDone({ status: "assigned", count: created.length, entries, failed });
  }

  return (
    <AuthLayout
      title="Choose blocklists"
      step={2}
      wide
      headingRef={focusHeading}
      description="Select what to block for devices in the default group. You can change this later."
    >
      <form
        className="flex flex-col gap-6 sm:gap-5"
        onSubmit={(event) => {
          event.preventDefault();
          void applyStarterLists();
        }}
      >
        <fieldset
          disabled={applying}
          className="divide-y divide-border border-y border-border disabled:opacity-60"
        >
          <legend className="sr-only">Starter blocklists</legend>
          {STARTER_LISTS.map((list) => (
            <label
              htmlFor={"starter-" + list.key}
              key={list.key}
              className="flex cursor-pointer items-center gap-3.5 py-[13px]"
            >
              <Checkbox
                id={"starter-" + list.key}
                className="size-5 rounded-[3px] border-muted-foreground bg-white shadow-none dark:bg-card"
                checked={selected[list.key]}
                onCheckedChange={(next) =>
                  setSelected((prev) => ({ ...prev, [list.key]: next === true }))
                }
              />
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="text-[15px]/[22px] font-medium">{list.name}</span>
                <span className="text-sm text-muted-foreground">{list.description}</span>
              </span>
            </label>
          ))}
        </fieldset>
        <div className="flex flex-col gap-1.5">
          <Button type="submit" className={primaryAction} disabled={applying}>
            {applying
              ? "Adding…"
              : chosen.length
                ? "Add " + listCount(chosen.length)
                : "Continue without blocklists"}
          </Button>
          {chosen.length > 0 && (
            <Button
              type="button"
              variant="ghost"
              className={secondaryAction}
              disabled={applying}
              onClick={() => onDone({ status: "skipped" })}
            >
              Skip for now
            </Button>
          )}
        </div>
      </form>
    </AuthLayout>
  );
}

function BlocklistStatus({ outcome }: { outcome: ListOutcome }) {
  const manageGroups = outcome.status === "failed" && outcome.saved > 0;
  return (
    <div className="flex flex-col items-start gap-[7px] text-sm text-muted-foreground">
      <h2 className="flex items-center gap-2 text-[15px]/[22px] font-medium text-foreground">
        {outcome.status === "skipped" ? (
          "No blocklists selected"
        ) : outcome.status === "assigned" ? (
          <>
            <CircleCheck aria-hidden className="size-[18px] text-success" />
            {listCount(outcome.count)} assigned
          </>
        ) : (
          <>
            <TriangleAlert aria-hidden className="h-6 w-[19px] shrink-0 text-warning" />
            Blocklists weren’t applied
          </>
        )}
      </h2>
      {outcome.status === "assigned" && (
        <p>
          {outcome.entries === undefined ? (
            "The domain count is unavailable."
          ) : (
            <>
              {outcome.entries.toLocaleString()} {outcome.entries === 1 ? "domain" : "domains"} in{" "}
              {outcome.count === 1 ? "this list" : "these lists"}.
            </>
          )}
        </p>
      )}
      {manageGroups && (
        <p>
          {outcome.saved === 1
            ? "Your list was saved. Assign it to the default group to start filtering."
            : `Your ${outcome.saved} lists were saved. Assign them to the default group to start filtering.`}
        </p>
      )}
      {outcome.status !== "skipped" && outcome.failed.length > 0 && (
        <p className="text-warning-foreground">Couldn’t add {outcome.failed.join(", ")}.</p>
      )}
      <a className={authLink} href={manageGroups ? "/filtering/clients" : "/filtering/lists"}>
        {manageGroups
          ? "Manage group assignments"
          : outcome.status === "skipped"
            ? "Choose blocklists"
            : "View blocklists"}
      </a>
    </div>
  );
}

export function Setup() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [stage, setStage] = useState<Stage>({ name: "welcome" });

  function goToSignIn() {
    void qc.invalidateQueries({ queryKey: authKeys.setup });
  }

  switch (stage.name) {
    case "welcome":
      return (
        <AuthLayout
          title="Set up dnsaur"
          description="Create an admin account, then choose whether to block ads and trackers."
        >
          <section className="space-y-2.5 text-[15px]/[22px]">
            <h2 className="flex min-h-6 items-center gap-[9px] font-medium">
              <Router aria-hidden className="size-5" />
              Connecting your network
            </h2>
            <p className="text-muted-foreground">
              You’ll need access to your router’s DNS settings. You can do this after setup.
            </p>
          </section>
          <Button className={primaryAction} onClick={() => setStage({ name: "admin" })}>
            Set up admin account
          </Button>
        </AuthLayout>
      );
    case "admin":
      return (
        <AdminForm
          onSignIn={goToSignIn}
          onCreated={(username) =>
            setStage(username === null ? { name: "sign-in" } : { name: "lists", username })
          }
        />
      );
    case "sign-in":
      return (
        <AuthLayout
          title="Admin account created"
          headingRef={focusHeading}
          description="Automatic sign-in failed. Sign in to finish setting up dnsaur."
        >
          <Button className={primaryAction} onClick={goToSignIn}>
            Go to sign in
          </Button>
        </AuthLayout>
      );
    case "lists":
      return (
        <Blocklists
          onDone={(outcome) => setStage({ name: "done", username: stage.username, outcome })}
        />
      );
    case "done":
      return (
        <AuthLayout
          title="Account ready"
          headingRef={focusHeading}
          description={"You’re signed in as " + stage.username + "."}
        >
          <BlocklistStatus outcome={stage.outcome} />
          <hr className="border-border" />
          <section className="space-y-2">
            <h2 className="text-xl/[26px] font-bold tracking-tight">Connect your network</h2>
            <p className="text-[15px]/[22px]">
              In your router’s DNS settings, enter the local IP address of the server running
              dnsaur.
            </p>
            <p className="text-sm text-muted-foreground">
              If you changed the DNS port, check that your router supports it.
            </p>
          </section>
          <Button
            className={primaryAction}
            onClick={() => {
              void navigate("/");
              void qc.invalidateQueries({ queryKey: authKeys.me });
            }}
          >
            Open dashboard
          </Button>
        </AuthLayout>
      );
  }
}
