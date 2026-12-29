import { useForm, useWatch } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { toast } from "sonner";
import {
  Button,
  cn,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
  Form,
  FormField,
  FormItem,
  FormLabel,
  FormControl,
  FormMessage,
  Input,
  NativeSelect,
  Switch,
} from "@e412/rnui-react";
import { ApiError } from "../../api/client";
import type { Group, List } from "../../api/types";
import { useAddClient } from "../../hooks/use-clients";
import { useAddGroup } from "../../hooks/use-groups";
import { PHONE, useMediaQuery } from "../../hooks/use-media-query";
import { isValidIPv4, isValidIPv6, requiredText } from "../../lib/schemas";
import { canonicalMAC, isValidMAC } from "../../lib/mac";
import { Editor, editorSelect, inputStyle } from "./editor";
import { toggleStyle } from "./controls";

/** Everything the add row owns, in one place. */
const addGroupSchema = z.object({
  name: requiredText("Name is required"),
  enabled: z.boolean(),
  listIds: z.array(z.number()).nullable(),
});
type AddGroupValues = z.infer<typeof addGroupSchema>;

export function AddGroupRow({ allLists, onClose }: { allLists: List[]; onClose: () => void }) {
  const addGroup = useAddGroup();
  // All three fields live in the form, not beside it: they are one form,
  // and a reset or a schema change has to reach all of them.
  const form = useForm<AddGroupValues>({
    resolver: zodResolver(addGroupSchema),
    defaultValues: { name: "", enabled: true, listIds: null },
  });

  const listIds = useWatch({ control: form.control, name: "listIds" });
  // Untouched shows what the server would do: every list.
  const chosen = listIds ?? allLists.map((l) => l.id);

  function onSubmit(values: AddGroupValues) {
    addGroup.mutate(
      {
        name: values.name.trim(),
        enabled: values.enabled,
        // Sent only once touched.
        ...(values.listIds === null ? {} : { list_ids: values.listIds }),
      },
      {
        onSuccess: () => {
          toast.success("Group added");
          onClose();
        },
        onError: (err) =>
          toast.error(err instanceof ApiError ? err.message : "Couldn't add the group"),
      },
    );
  }

  return (
    <Form {...form}>
      <Editor
        title="Add group"
        slot="add-group-row"
        pending={addGroup.isPending}
        onClose={onClose}
        onSubmit={form.handleSubmit(onSubmit)}
        columns="xl:grid-cols-[minmax(0,1fr)_100px_minmax(152px,0.7fr)_214px]"
        hint="New groups start with all lists selected. You can change these assignments later."
      >
        <FormField
          control={form.control}
          name="name"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Group name</FormLabel>
              <FormControl>
                <Input {...field} autoComplete="off" placeholder="Office" className={inputStyle} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="enabled"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Enabled</FormLabel>
              <div className="flex h-[42px] items-center">
                <FormControl>
                  <Switch
                    className={toggleStyle}
                    checked={field.value}
                    onCheckedChange={field.onChange}
                  />
                </FormControl>
              </div>
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="listIds"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Filter lists</FormLabel>
              <DropdownMenu>
                <DropdownMenuTrigger
                  disabled={!allLists.length}
                  render={<Button type="button" variant="outline" className={inputStyle} />}
                >
                  {`Lists (${chosen.length})`}
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="start"
                  className="max-h-72 max-w-[calc(100vw-2rem)] overflow-y-auto"
                >
                  {allLists.map((list) => (
                    <DropdownMenuCheckboxItem
                      key={list.id}
                      checked={chosen.includes(list.id)}
                      onCheckedChange={(checked) =>
                        field.onChange(
                          checked ? [...chosen, list.id] : chosen.filter((id) => id !== list.id),
                        )
                      }
                    >
                      {list.name}
                    </DropdownMenuCheckboxItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            </FormItem>
          )}
        />
      </Editor>
    </Form>
  );
}

/** The `mac:` matcher's prefix, as the server spells it. */
const MAC_PREFIX = "mac:";

/** The matcher in the one spelling matching uses. */
function canonicalMatcher(value: string): string {
  const matcher = value.trim();
  if (isValidMAC(matcher)) return MAC_PREFIX + canonicalMAC(matcher);
  if (!matcher.toLowerCase().startsWith(MAC_PREFIX)) return matcher;
  return MAC_PREFIX + canonicalMAC(matcher.slice(MAC_PREFIX.length));
}

const matcherSchema = z
  .string()
  .trim()
  .superRefine((value, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: "custom", message });
    if (!value) return fail("Matcher is required");
    if (isValidMAC(value)) return;
    // Check MAC matchers first to avoid misleading IP or CIDR errors.
    if (value.toLowerCase().startsWith(MAC_PREFIX)) {
      if (isValidMAC(value.slice(MAC_PREFIX.length))) return;
      return fail("Enter a hardware address, e.g. mac:aa:bb:cc:dd:ee:ff");
    }
    const parts = value.split("/");
    if (parts.length > 2) {
      return fail("Enter a single IP address or CIDR range, e.g. 192.168.1.0/24");
    }
    const [addr, prefix] = parts;
    const isV4 = isValidIPv4(addr);
    const isV6 = !isV4 && isValidIPv6(addr, { allowZone: true });
    if (!isV4 && !isV6) {
      return fail("Enter a valid IP address or CIDR range, e.g. 192.168.1.10 or 192.168.1.0/24");
    }
    if (prefix === undefined) return;
    if (isV6 && addr.includes("%")) {
      return fail("Zone IDs can't be combined with a CIDR range — drop the /prefix, or the %zone");
    }
    if (!/^\d+$/.test(prefix)) return fail("CIDR prefix must be a number");
    // netip.ParsePrefix rejects any multi-character prefix not starting
    // 1-9, so "/024" and "/+4" are errors there even though they'd parse
    // as 24 and 4 by themselves. "/0" alone is fine.
    if (prefix.length > 1 && !/^[1-9]/.test(prefix)) {
      return fail("CIDR prefix can't have a leading zero — write /24, not /024");
    }
    const max = isV4 ? 32 : 128;
    if (Number(prefix) > max) return fail(`CIDR prefix must be between 0 and ${max}`);
  });

// Optional, matching the server (internal/store's Client.Name is not validated and
// may be empty).
const clientFormSchema = z.object({
  name: z.string(),
  matcher: matcherSchema,
  groupId: z.string(),
});
type ClientFormValues = z.infer<typeof clientFormSchema>;

export function AddClientRow({
  groups,
  defaultGroupId,
  onAdded,
  onClose,
}: {
  groups: Group[];
  defaultGroupId: number;
  onAdded: (id: number) => void;
  onClose: () => void;
}) {
  const addClient = useAddClient();
  const form = useForm<ClientFormValues>({
    resolver: zodResolver(clientFormSchema),
    defaultValues: { name: "", matcher: "", groupId: String(defaultGroupId) },
  });

  const phone = useMediaQuery(PHONE);
  const selected = useWatch({ control: form.control, name: "groupId" });
  const target = groups.find((g) => g.id === Number(selected));
  function onSubmit(values: ClientFormValues) {
    addClient.mutate(
      {
        name: values.name.trim(),
        matcher: canonicalMatcher(values.matcher),
        group_id: Number(values.groupId),
      },
      {
        onSuccess: () => {
          toast.success("Client added");
          onAdded(Number(values.groupId));
          if (phone) return onClose();
          form.reset({ name: "", matcher: "", groupId: values.groupId });
          form.setFocus("name");
        },
        onError: (err) =>
          toast.error(err instanceof ApiError ? err.message : "Couldn't add the client"),
      },
    );
  }

  return (
    <Form {...form}>
      <Editor
        title="Add client"
        slot="add-client-row"
        pending={addClient.isPending}
        onClose={onClose}
        onSubmit={form.handleSubmit(onSubmit)}
        columns="xl:grid-cols-[1fr_1.32fr_0.76fr_214px]"
        disabled={!target}
        hint={
          !target
            ? "Select a group."
            : target.enabled
              ? `This address will use the lists and rules assigned to ${target.name}.`
              : `${target.name} is disabled. This address won’t be filtered.`
        }
      >
        <FormField
          control={form.control}
          name="name"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Name (optional)</FormLabel>
              <FormControl>
                <Input
                  {...field}
                  aria-label="Client name"
                  autoComplete="off"
                  placeholder="Studio printer"
                  className={inputStyle}
                />
              </FormControl>
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="matcher"
          render={({ field }) => (
            <FormItem>
              <FormLabel>IP, CIDR or MAC address</FormLabel>
              <FormControl>
                <Input
                  {...field}
                  autoComplete="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  placeholder="192.168.1.50"
                  className={cn(inputStyle, "font-mono")}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="groupId"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Group</FormLabel>
              <FormControl>
                <NativeSelect {...field} aria-label="Client group" className={editorSelect}>
                  {!target && <option value={selected}>Select a group</option>}
                  {groups.map((group) => (
                    <option key={group.id} value={String(group.id)}>
                      {group.name}
                    </option>
                  ))}
                </NativeSelect>
              </FormControl>
            </FormItem>
          )}
        />
      </Editor>
    </Form>
  );
}
