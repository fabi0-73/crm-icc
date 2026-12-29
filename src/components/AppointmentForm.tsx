"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { CalendarPlus, ListChecks, Pencil, Plus, Trash2, X } from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import { Input, Label, Select, Textarea } from "@/components/ui/Field";

/** The client's time zone, as dialers already write it. */
const ZONES = ["EST", "CST", "MST", "PST", "AKST", "HST"];
type Agent = { id: string; name: string };
type EditRow = {
  agent_name: string | null;
  client_first_name: string | null;
  client_last_name: string | null;
  policy_number: string | null;
  client_name: string;
  phone: string;
  appt_date: string;
  appt_time: string;
  appt_tz: string | null;
  dialer_name: string;
  comment?: string | null;
};

/** "Wed, Oct 1, 2026" for a YYYY-MM-DD day. */
function whenDay(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

/** Eastern shift day, YYYY-MM-DD. Booking days follow America/New_York. */
function easternToday(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

/** "Wed, Oct 1, 2026 · 3:30 PM EST" — how create_appointment writes it. */
function whenText(date: string, time: string, tz: string): string {
  const [y, m, d] = date.split("-").map(Number);
  const [hh, mm] = time.split(":").map(Number);
  const day = new Date(y, m - 1, d).toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
  });
  const h12 = hh % 12 === 0 ? 12 : hh % 12;
  const clock = `${h12}:${String(mm).padStart(2, "0")} ${hh < 12 ? "AM" : "PM"}`;
  return `${day} · ${clock}${tz ? ` ${tz}` : ""}`;
}

/**
 * "New appointment": the only way an appointment reaches the Excel export.
 * Each field is stored as typed (create_appointment, migration 0023), and
 * the same call posts the usual readable message in the group. Nothing is
 * posted until the person has seen the preview and confirmed it.
 *
 * The agent is picked from a shared list (migration 0025) so one agent is
 * never spelled three ways; admins and managers keep that list from here.
 *
 * Admins and managers (`dialers` given) may post for any dialer in the
 * group and for an earlier booking day; the post then goes out under the
 * dialer's name with "Booked:" and "Entered by:" lines (migration 0031).
 *
 * With `editMessageId` it corrects a posted appointment instead: the form
 * opens with the stored values, and saving rewrites the stored row and the
 * chat message together (update_appointment, 0027).
 *
 * With `agentGroup` it is the agent group's form (0034): the group is the
 * agent, so there is no agent field, and the client's first and last name
 * are asked for separately.
 */
export function AppointmentForm({
  roomId,
  dialerName,
  canManageAgents = false,
  currentUserId,
  dialers,
  editMessageId,
  agentGroup = false,
  onClose,
}: {
  roomId: string;
  /** Prefilled: the person filling the form is normally the dialer. */
  dialerName: string;
  /** Admins and managers: may add and remove names on the agent list. */
  canManageAgents?: boolean;
  currentUserId?: string;
  /** Admins and managers: the group's members, to post for one of them. */
  dialers?: Agent[];
  /** The chat message of the appointment being corrected. */
  editMessageId?: string;
  /** An agent group's appointment: no agent field, first + last name. */
  agentGroup?: boolean;
  onClose: () => void;
}) {
  const supabase = useMemo(() => createClient(), []);
  const [agent, setAgent] = useState("");
  const [policy, setPolicy] = useState("");
  const [client, setClient] = useState("");
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [phone, setPhone] = useState("");
  const [date, setDate] = useState("");
  const [time, setTime] = useState("");
  const [tz, setTz] = useState("EST");
  const [busy, setBusy] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [comment, setComment] = useState("");
  const [agents, setAgents] = useState<Agent[] | null>(null);
  const [managing, setManaging] = useState(false);
  const [newAgent, setNewAgent] = useState("");
  const [listBusy, setListBusy] = useState(false);
  const editing = Boolean(editMessageId);
  /** Posting for someone else / another day is offered (new posts only). */
  const forOthers = Boolean(dialers && currentUserId) && !editing && !agentGroup;
  const [dialerId, setDialerId] = useState(currentUserId ?? "");
  /** Empty = today's shift. */
  const [bookedOn, setBookedOn] = useState("");
  /** Editing: who booked it (the dialer never changes), once loaded. */
  const [bookedBy, setBookedBy] = useState<string | null>(null);
  const [loadingEdit, setLoadingEdit] = useState(editing);
  /** Agent-group only: also post to ICC Appointments Group. */
  const [publishTarget, setPublishTarget] = useState<"agent_icc" | "agent_only">("agent_icc");
  const [mounted, setMounted] = useState(false);

  // The sheet used to render inside the chat composer. On a phone that
  // composer is a short absolute bar inside an overflow-hidden column, so
  // the "fixed" sheet was clipped to that bar and the page jumped. Portal
  // it to the body, and keep the background from scrolling underneath.
  useEffect(() => {
    setMounted(true);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prev;
    };
  }, []);

  const loadAgents = useCallback(async () => {
    const { data, error: rpcError } = await supabase.rpc("appointment_agent_names");
    if (rpcError) {
      setError("Could not load the agent list.");
      return;
    }
    setAgents((data ?? []) as Agent[]);
  }, [supabase]);

  useEffect(() => {
    if (!agentGroup) void loadAgents();
  }, [loadAgents, agentGroup]);

  useEffect(() => {
    if (!editMessageId) return;
    let live = true;
    void (async () => {
      const { data, error: rpcError } = await supabase.rpc("appointment_for_message", {
        p_message: editMessageId,
      });
      if (!live) return;
      setLoadingEdit(false);
      const a = (data as EditRow[] | null)?.[0];
      if (rpcError || !a) {
        setError("Could not load this appointment.");
        return;
      }
      setAgent(a.agent_name ?? "");
      setPolicy(a.policy_number ?? "");
      setClient(
        a.client_name
        || [a.client_first_name, a.client_last_name].filter(Boolean).join(" ")
        || "",
      );
      setFirstName(a.client_first_name ?? a.client_name);
      setLastName(a.client_last_name ?? "");
      setPhone(a.phone);
      setDate(a.appt_date);
      setTime(a.appt_time.slice(0, 5));
      setTz(a.appt_tz ?? "");
      setBookedBy(a.dialer_name);
      setComment(a.comment ?? "");
    })();
    return () => {
      live = false;
    };
  }, [supabase, editMessageId]);

  // An agent since taken off the list stays choosable on an appointment
  // that already has them.
  const agentOptions = useMemo(() => {
    const list = agents ?? [];
    if (!agent || list.some((a) => a.name === agent)) return list;
    return [...list, { id: `kept:${agent}`, name: agent }];
  }, [agents, agent]);
  const shownDialer =
    bookedBy ??
    (forOthers ? (dialers?.find((d) => d.id === dialerId)?.name ?? dialerName) : dialerName);
  const bookedText = bookedOn ? whenDay(bookedOn) : "Today's shift";

  const addAgent = async () => {
    const name = newAgent.trim();
    if (!name || listBusy) return;
    setListBusy(true);
    setError(null);
    const { error: rpcError } = await supabase.rpc("add_appointment_agent", {
      p_name: name,
    });
    if (rpcError) setError(rpcError.message || "Could not add that name.");
    else setNewAgent("");
    await loadAgents();
    setListBusy(false);
  };

  const removeAgent = async (a: Agent) => {
    if (listBusy) return;
    setListBusy(true);
    setError(null);
    const { error: rpcError } = await supabase.rpc("remove_appointment_agent", {
      p_id: a.id,
    });
    if (rpcError) setError(rpcError.message || "Could not remove that name.");
    else if (agent === a.name) setAgent("");
    await loadAgents();
    setListBusy(false);
  };

  // First submit (the browser has checked the required fields): show the
  // preview. Confirm on the preview is what actually posts.
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setReviewing(true);
  };

  const confirm = async () => {
    setBusy(true);
    setError(null);
    const groupFields = {
      p_client: client,
      p_policy: policy,
      p_phone: phone,
      p_date: date,
      p_time: time,
      p_tz: tz,
    };
    const { error: rpcError } = agentGroup
      ? editMessageId
        ? await supabase.rpc("update_group_appointment", {
            p_message: editMessageId,
            ...groupFields,
            p_comment: comment.trim() || null,
          })
        : await supabase.rpc("create_group_appointment", {
            p_room: roomId,
            ...groupFields,
            p_comment: comment.trim() || null,
            p_to_icc: publishTarget === "agent_icc",
          })
      : editMessageId
      ? await supabase.rpc("update_appointment", {
          p_message: editMessageId,
          p_agent: agent,
          p_policy: policy,
          p_client: client,
          p_phone: phone,
          p_date: date,
          p_time: time,
          p_tz: tz,
        })
      : await supabase.rpc("create_appointment", {
          p_room: roomId,
          p_dialer: dialerName,
          p_agent: agent,
          p_policy: policy,
          p_client: client,
          p_phone: phone,
          p_date: date,
          p_time: time,
          p_tz: tz,
          ...(forOthers
            ? {
                p_dialer_id: dialerId && dialerId !== currentUserId ? dialerId : null,
                p_booked_on: bookedOn || null,
              }
            : {}),
        });
    setBusy(false);
    if (rpcError) {
      setError(rpcError.message || "Could not save the appointment.");
      return;
    }
    onClose();
  };

  if (!mounted) return null;

  return createPortal(
    <div className="fixed inset-0 z-[110] flex items-end justify-center bg-black/60 sm:items-center sm:p-4">
      <form
        onSubmit={submit}
        className="max-h-[min(92dvh,var(--vvh,92dvh))] w-full max-w-lg overflow-y-auto overscroll-contain rounded-t-[14px] bg-desk-panel p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] shadow-lift sm:rounded-[14px]"
        role="dialog"
        aria-modal="true"
        aria-labelledby="appt-title"
      >
        <div className="mb-4 flex items-center gap-2.5">
          <span className="flex size-9 items-center justify-center rounded-full bg-desk-accent-soft text-desk-accent-text">
            <CalendarPlus className="size-[18px]" />
          </span>
          <h2 id="appt-title" className="flex-1 text-[17px] font-semibold text-desk-text">
            {managing
              ? "Agent list"
              : reviewing
                ? "Preview"
                : editing
                  ? "Edit appointment"
                  : "New appointment"}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="flex size-8 items-center justify-center rounded-full text-desk-muted hover:bg-desk-hover hover:text-desk-text"
          >
            <X className="size-[18px]" />
          </button>
        </div>

        {managing ? (
          <div>
            <p className="mb-2.5 text-[13px] text-desk-muted">
              Dialers pick the agent from this list. Removing a name keeps the
              appointments already booked with it.
            </p>
            <div className="flex gap-2">
              <Input
                aria-label="New agent name"
                placeholder="Agent's full name"
                value={newAgent}
                onChange={(e) => setNewAgent(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void addAgent();
                  }
                }}
                maxLength={200}
              />
              <button
                type="button"
                onClick={() => void addAgent()}
                disabled={listBusy || !newAgent.trim()}
                className="flex h-10 shrink-0 items-center gap-1.5 self-center rounded-[9px] bg-desk-accent px-4 text-[14px] font-semibold text-desk-on-accent hover:brightness-110 disabled:opacity-50"
              >
                <Plus className="size-4" />
                Add
              </button>
            </div>
            <ul className="mt-3 max-h-[45dvh] divide-y divide-desk-border overflow-y-auto rounded-xl border border-desk-border">
              {(agents ?? []).map((a) => (
                <li key={a.id} className="flex items-center gap-2 py-1.5 pl-3.5 pr-1.5 text-[14px] text-desk-text">
                  <span className="min-w-0 flex-1 truncate">{a.name}</span>
                  <button
                    type="button"
                    onClick={() => void removeAgent(a)}
                    disabled={listBusy}
                    aria-label={`Remove ${a.name}`}
                    title="Remove from the list"
                    className="flex size-8 items-center justify-center rounded-full text-desk-muted hover:bg-desk-danger-soft hover:text-desk-danger-text disabled:opacity-50"
                  >
                    <Trash2 className="size-4" />
                  </button>
                </li>
              ))}
              {agents?.length === 0 && (
                <li className="px-3.5 py-3 text-[13px] text-desk-muted">No agents yet.</li>
              )}
            </ul>
          </div>
        ) : reviewing ? (
          <div>
            <p className="mb-2.5 text-[13px] text-desk-muted">
              {editing
                ? "Check it before the change is saved."
                : "Check it before it goes to the group."}
            </p>
            <dl className="divide-y divide-desk-border rounded-xl border border-desk-border bg-desk-alt text-[14px]">
              {(
                [
                  ["Dialer", shownDialer],
                  ...(forOthers ? ([["Booked", bookedText]] as const) : []),
                  ...(agentGroup ? [] : ([["Agent", agent.trim()]] as const)),
                  ["Policy #", policy.trim() || "—"],
                  ["Client", client.trim()],
                  ["Phone", phone.trim()],
                  ["When", whenText(date, time, tz)],
                  ...(agentGroup && comment.trim()
                    ? ([["Comment", comment.trim()]] as const)
                    : []),
                ] as const
              ).map(([k, v]) => (
                <div key={k} className="flex gap-3 px-3.5 py-2.5">
                  <dt className="w-20 shrink-0 text-desk-muted">{k}</dt>
                  <dd className="min-w-0 flex-1 break-words font-medium text-desk-text">{v}</dd>
                </div>
              ))}
            </dl>
            {agentGroup && !editing && (
              <fieldset className="mt-3 space-y-2">
                <legend className="mb-1 text-[13px] font-medium text-desk-text">
                  Publish to
                </legend>
                <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-desk-border px-3 py-2.5 text-[13px] text-desk-text hover:bg-desk-hover">
                  <input
                    type="radio"
                    name="publish-target"
                    className="mt-0.5"
                    checked={publishTarget === "agent_icc"}
                    onChange={() => setPublishTarget("agent_icc")}
                  />
                  <span>Publish to agent and ICC Group</span>
                </label>
                <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-desk-border px-3 py-2.5 text-[13px] text-desk-text hover:bg-desk-hover">
                  <input
                    type="radio"
                    name="publish-target"
                    className="mt-0.5"
                    checked={publishTarget === "agent_only"}
                    onChange={() => setPublishTarget("agent_only")}
                  />
                  <span>Publish only to agent</span>
                </label>
              </fieldset>
            )}
          </div>
        ) : (
        <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
          <div>
            <Label htmlFor="appt-dialer">Dialer</Label>
            {/* Always the person posting (create_appointment sets it), so
                one person can't appear under two spellings. */}
            {forOthers ? (
              <Select
                id="appt-dialer"
                value={dialerId}
                onChange={(e) => setDialerId(e.target.value)}
                required
              >
                {(dialers ?? []).map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                    {d.id === currentUserId ? " (you)" : ""}
                  </option>
                ))}
              </Select>
            ) : (
              <Input id="appt-dialer" value={shownDialer} readOnly disabled />
            )}
          </div>
          {agentGroup ? (
            <div>
              <Label htmlFor="appt-client-group">Client name</Label>
              <Input
                id="appt-client-group"
                value={client}
                onChange={(e) => setClient(e.target.value)}
                required
                maxLength={200}
                disabled={loadingEdit}
              />
            </div>
          ) : (
          <>
          <div>
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <Label htmlFor="appt-agent" className="!mb-0">
                Agent
              </Label>
              {canManageAgents && (
                <button
                  type="button"
                  onClick={() => {
                    setError(null);
                    setManaging(true);
                  }}
                  className="flex items-center gap-1 text-[12px] font-medium text-desk-accent-text hover:underline"
                >
                  <ListChecks className="size-3.5" />
                  Manage list
                </button>
              )}
            </div>
            <Select
              id="appt-agent"
              value={agent}
              onChange={(e) => setAgent(e.target.value)}
              required
              disabled={agents === null || loadingEdit}
            >
              <option value="" disabled>
                {agents === null || loadingEdit ? "Loading…" : "Choose an agent"}
              </option>
              {agentOptions.map((a) => (
                <option key={a.id} value={a.name}>
                  {a.name}
                </option>
              ))}
            </Select>
          </div>
          <div>
            <Label htmlFor="appt-client">Client name</Label>
            <Input id="appt-client" value={client} onChange={(e) => setClient(e.target.value)} required maxLength={200} />
          </div>
          </>
          )}
          <div>
            <Label htmlFor="appt-phone">Phone number</Label>
            <Input
              id="appt-phone"
              type="tel"
              inputMode="tel"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              required
              maxLength={40}
            />
          </div>
          <div className="sm:col-span-2">
            <Label htmlFor="appt-policy">
              Policy # <span className="font-normal text-desk-muted">(if there is one)</span>
            </Label>
            <Input id="appt-policy" value={policy} onChange={(e) => setPolicy(e.target.value)} maxLength={200} />
          </div>
          {forOthers && (
            <div className="sm:col-span-2">
              <Label htmlFor="appt-booked">
                Booked on <span className="font-normal text-desk-muted">(empty = today&apos;s shift)</span>
              </Label>
              <Input
                id="appt-booked"
                type="date"
                value={bookedOn}
                max={easternToday()}
                onChange={(e) => setBookedOn(e.target.value)}
              />
            </div>
          )}
          <div>
            <Label htmlFor="appt-date">Appointment date</Label>
            <Input id="appt-date" type="date" value={date} onChange={(e) => setDate(e.target.value)} required />
          </div>
          <div className="flex gap-2">
            <div className="min-w-0 flex-1">
              <Label htmlFor="appt-time">Time</Label>
              <Input id="appt-time" type="time" value={time} onChange={(e) => setTime(e.target.value)} required />
            </div>
            <div className="w-24 shrink-0">
              <Label htmlFor="appt-tz">Zone</Label>
              <Select id="appt-tz" value={tz} onChange={(e) => setTz(e.target.value)}>
                {ZONES.map((z) => (
                  <option key={z} value={z}>
                    {z}
                  </option>
                ))}
                <option value="">—</option>
              </Select>
            </div>
          </div>
          {agentGroup && (
            <div className="sm:col-span-2">
              <Label htmlFor="appt-comment">
                Comment <span className="font-normal text-desk-muted">(optional)</span>
              </Label>
              <Textarea
                id="appt-comment"
                value={comment}
                onChange={(e) => setComment(e.target.value)}
                rows={3}
                maxLength={2000}
                placeholder={
                  editing
                    ? "Add or edit a note about this appointment"
                    : "Add a note about this appointment"
                }
              />
            </div>
          )}
        </div>
        )}

        {error && (
          <p className="mt-3.5 rounded-lg bg-red-50 px-3 py-2 text-[13px] text-red-700 dark:bg-red-950/50 dark:text-red-300">
            {error}
          </p>
        )}

        <div className="mt-5 flex justify-end gap-2">
          {managing ? (
            <button
              type="button"
              onClick={() => {
                setError(null);
                setManaging(false);
              }}
              className="h-10 rounded-[9px] bg-desk-accent px-5 text-[14px] font-semibold text-desk-on-accent hover:brightness-110"
            >
              Done
            </button>
          ) : reviewing ? (
            <>
              <button
                type="button"
                onClick={() => setReviewing(false)}
                disabled={busy}
                className="flex h-10 items-center gap-1.5 rounded-[9px] px-4 text-[14px] font-medium text-desk-text hover:bg-desk-hover disabled:opacity-50"
              >
                <Pencil className="size-4" />
                Edit
              </button>
              <button
                type="button"
                onClick={() => void confirm()}
                disabled={busy}
                className="h-10 rounded-[9px] bg-desk-accent px-5 text-[14px] font-semibold text-desk-on-accent hover:brightness-110 disabled:opacity-50"
              >
                {busy
                  ? editing
                    ? "Saving…"
                    : "Posting…"
                  : editing
                    ? "Save changes"
                    : "Confirm & post"}
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={onClose}
                className="h-10 rounded-[9px] px-4 text-[14px] font-medium text-desk-muted hover:bg-desk-hover hover:text-desk-text"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={loadingEdit}
                className="h-10 rounded-[9px] bg-desk-accent px-5 text-[14px] font-semibold text-desk-on-accent hover:brightness-110 disabled:opacity-50"
              >
                Review
              </button>
            </>
          )}
        </div>
      </form>
    </div>,
    document.body,
  );
}
