const ttl = 24 * 60 * 60 * 1000;
const stages = ["lease_accepted", "helper_ready", "model_attempt", "gateway_received", "provider_selected", "provider_failed",
  "tool_requested", "model_done", "model_error", "model_http_error", "model_network_error", "completed", "failed", "cancelled"] as const;
export type Stage = typeof stages[number];
type Event = { at: string; source: "gateway" | "client"; stage: Stage; status?: number; provider?: string; call_id?: string };
type Trace = { owner: string; expires: number; events: Event[]; omitted: number };
const providers = ["gemini", "openai", "openrouter", "anthropic", "github"];
export const isCallId = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(v);

export class JobTraces {
  private readonly traces = new Map<string, Trace>();
  constructor(private readonly now = Date.now) {}
  prune() {
    for (const [id, t] of this.traces) {
      if (t.expires > this.now()) break;
      this.traces.delete(id);
    }
  }
  begin(owner: string, id: string) {
    this.prune();
    if (this.traces.has(id)) return;
    if (this.traces.size >= 4096) this.traces.delete(this.traces.keys().next().value!);
    this.traces.set(id, {owner, expires: this.now() + ttl, events: [], omitted: 0});
    this.add(owner, id, "gateway", "lease_accepted");
  }
  add(owner: string, id: string, source: Event["source"], stage: Stage, status?: number, provider?: string, callId?: string) {
    const t = this.traces.get(id);
    if (!t || t.owner !== owner || this.now() >= t.expires) return false;
    const e: Event = {at: new Date(this.now()).toISOString(), source, stage};
    if (status !== undefined && Number.isInteger(status) && status >= 100 && status <= 599) e.status = status;
    if (provider && providers.includes(provider)) e.provider = provider;
    if (isCallId(callId)) e.call_id = callId;
    if (t.events.length >= 128) { t.events.splice(1, 1); t.omitted++; }
    t.events.push(e);
    return true;
  }
  detail(owner: string, id: string) {
    this.prune();
    const t = this.traces.get(id);
    if (!t || t.owner !== owner) return null;
    return {lease_id: id, expires_at: new Date(t.expires).toISOString(), events: t.events, omitted: t.omitted,
      missing_evidence: "unknown", time_basis: "gateway_receipt"};
  }
  purge(owner: string) {
    for (const [id, t] of this.traces) if (t.owner === owner) this.traces.delete(id);
  }
}
export const jobTraces = new JobTraces();
setInterval(() => jobTraces.prune(), 60000).unref();
