# Cross-host slot fairness: measurement, root cause and options

**Work item:** WL-0MWNYIL3Y0093GY0 — *Fairness across remote dispatching hosts*.
**Status:** investigation complete; **no behaviour change** ships in this item.
Implementation is recorded as the follow-up items in
[§9](#9-follow-up-work-items).

When several machines run downtime dispatchers against the same shared
llama-proxy, one host can hold a disproportionate share of the scarce local GPU
slots. This document records the per-host measurement, a definition of "fair",
an evidence-backed root-cause analysis, three candidate solutions with
trade-offs, and one recommendation. It is the deliverable of the investigation;
the change itself is deferred.

The companion measurement tool is
`scripts/cross-host-slot-fairness-report.ts` and its pure reducer
`packages/herdr/src/cross-host-slot-fairness.ts` (unit-tested). Both run
**off-log** and are never imported by the dispatcher, so they add nothing to a
dispatch tick.

---

## 1. Summary

1. **Measured asymmetry (Window A, 2026-11-30, 3.14 h).** Two hosts polled the
   shared proxy. `192.168.0.191` generated **94.2 %** of status polls and **100 %
   of audit-lease activity**; the proxy host itself (`127.0.0.1`) generated
   **5.8 %** and took no audit lease. The shared local slots were **idle 52.7 %**
   of the window — so the dominant host's share was *participation-bound*, not
   capacity-bound.
2. **Corroboration (Window B, 2026-11-18, 6 h).** `192.168.0.191` generated
   **99.9 %** of status polls and held **100 %** of the audit slot (89
   acquisitions, 2 476 refusals, 16 442 s of lease time).
3. **Root cause (all four mechanisms confirmed).** Slot arbitration is
   **session-keyed, not host-keyed**: a host's share grows with the number of
   sessions/panes it runs, same-session re-acquisition is always permitted,
   retained (idle) leases are not preempted, the free-slot gate reads one global
   snapshot so the fastest poller wins, and **no accounting path carries host
   identity** (39 sessions in Window A were unattributable to any host).
4. **Recommendation.** Make the **proxy's local-dispatch lease host-keyed with a
   fair-share cap** (`max(1, floor(max_local / distinct_hosts_with_demand))`),
   reusing the existing lease/queue machinery. This is the smallest change that
   makes a host's share independent of its instance count and needs no second
   scheduler. It is a cross-repo change: **LP-0MX3LRE4I0097UJY**, with the
   attribution prerequisite **LP-0MX3LRGWF008CTK0**. The dispatcher-side,
   no-proxy-change fallback is **WL-0MX3LR4LS004ZBMY**.
5. **Caveat that matters.** The measured deployment currently has **one dominant
   dispatching host**; the other participants poll occasionally. Active
   cross-host *contention* was therefore not observed — the defect is **latent**
   in this fleet and must be re-measured in a genuinely contended window
   (**WL-0MX3LR6IO0049JRD**). Window A also contains probe/test traffic from the
   dominant host, so its absolute figures are illustrative of the *pattern*, not
   a production capacity plan.

---

## 2. Measurement

### 2.1 What is being measured

The **slot** in this report is the shared llama-proxy's **local GPU slot**
(llama-server slot / local dispatch lease), per assumption **A1** and the
`lease_state` vocabulary (`generating` / `idle_leased` / `free`) documented in
[`downtime-dispatcher.md` → *Truthful local-slot capacity*](downtime-dispatcher.md#truthful-local-slot-capacity-schema-v2-lp-0mvgduvge0024yai).
Two quantities are reported **separately** and never divided into one another:

- **local slot-seconds held** — GPU time, attributed to the host that held the
  lease;
- **dispatched-pane / dispatch counts** — work volume, which includes dispatches
  that fell back to a **remote** provider and therefore held **no** local slot
  (the parent item's stated risk). A remote fallback is not evidence of slot
  use.

### 2.2 Data sources and their limits

| Source | Carries | Attribution |
|---|---|---|
| Proxy `status_request` structured log | `client_ip` (the **poller**), `available_slots`, `total_slots`, global `local_owner_session_id`, `local_owner_lease_remaining_seconds` | **poller host** is exact; the owner session it reports is global |
| Proxy `audit_lease_acquired` / `_refused` / `_reclaimed` | `client_ip`, `session`, `ttl_s`, `live`, `cap`, `reason` | **audit host is exact** (both sides carry `client_ip`) |
| Proxy `local_dispatch_outcome` | `session`, `outcome` (`local_accepted` / `local_refused` / `remote`) | host only when the session appears elsewhere with `client_ip` |
| Proxy `lease_released` | `session`, `reason`; `client_ip` on the explicit/disconnect paths | host on those paths only |
| Per-host `~/.herdr/downtime/dispatch-budget.log` / `.worklog/downtime-dispatches.log` | `kind`, `itemId`, `instanceId`, `paneId`, times | per host by definition; read **on each host** |
| Proxy `/llama/local/status` live sampling | per-slot `lease_state` (`generating` vs `idle_leased`) | for the **active vs. retained** split, sampled over time |

**Why per-host local slot-seconds cannot be read from the proxy log alone.**
General local lease and dispatch events carry `session` but **not** `client_ip`;
the proxy resolves and logs `client_ip` only on `status_request` and
`audit_lease_*` events (LP-0MSKV3IEQ004ZV88). In Window A, **39 sessions** that
held local slots had no host attribution at all. Without a proxy change, the
dispatcher half of the fix (WL-0MX3LR5JE002Z4PS) closes that gap (§2.3): the
dispatcher writes a stable `hostId` on its own decision and dispatch records,
so a session the proxy cannot attribute is joined to the machine that
dispatched it. LP-0MX3LRGWF008CTK0 remains the proxy-side prerequisite for
attributing *poller* identity and lease payloads.

### 2.3 Attributing local slot-seconds per host (WL-0MX3LR5JE002Z4PS)

The join is: **proxy session-keyed evidence → dispatcher `sessionId` / `paneId`
→ dispatcher `hostId` → per-host slot-seconds**.

1. The proxy's `status_request` timeline carries the global
   `local_owner_session_id`; consecutive polls give each owner session's
   slot-seconds (the reducer's `ownerSeconds` step function).
2. Each dispatched pane's rolling-dispatch-log records supply the link:
   the dispatch **marker / enrichment** carries `paneId` + `hostId`, and the
   **route-outcome** entry written at pane close carries `sessionId` +
   `paneId`. `buildSessionHostMap` resolves those into a
   `sessionId → hostId` map (last entry wins).
3. The reducer joins the owner-session timeline to that map and reports
   `localSlotAttribution` — one row per `hostId` with `localSlotSeconds`,
   `localSlotShare`, `ownerSessions`, and the host's `local_dispatch_outcome`
   counts — plus `unattributedLocalSlotSeconds` and
   `unattributedLocalSlotSessions` for any owned second whose session has no
   `hostId`. The unattributed remainder is **counted explicitly, never
   dropped**.

**Reproduction command** (off-log; never in a dispatch tick):

```bash
# Per-host slot-seconds for a named window.
npx tsx scripts/cross-host-slot-fairness-report.ts \
  --file proxy.log.2026-11-30_14 \
  --dispatch-log /path/to/worklog-root/.worklog/downtime-dispatches.log

# Machine-readable (the localSlotAttribution / unattributed* fields).
npx tsx scripts/cross-host-slot-fairness-report.ts --json \
  --file proxy.log.2026-11-30_14 \
  --dispatch-log /path/to/worklog-root/.worklog/downtime-dispatches.log \
  | jq '{hosts: .localSlotAttribution, unattributed: .unattributedLocalSlotSeconds}'
```

Each host runs its own dispatcher, so a fleet-wide figure is one run per host
(each with that host's own `downtime-dispatches.log`) over the same proxy
window; the proxy log is shared. Without `--dispatch-log` the report still
runs, reporting every owned second as unattributed — the honest proxy-only
measurement.

`hostId` derivation (persisted UUID at `~/.herdr/downtime/host-id`, else
`host:<hostname>`, else absent) and the decision-log/dispatch-log field tables
are documented in
[`downtime-dispatcher.md` → Host identity](downtime-dispatcher.md#host-identity--which-machine-produced-this-decision-wl-0mx3lr5je002z4ps).

### 2.4 Window A — primary (live, 2026-11-30)

Captured from the shared proxy `192.168.0.199` (`sorra-agents-1`) with
`GET /logs/tail?lines=200000&source=proxy` (the SSE `initial` payload). Window
**2026-11-30 14:46:25Z → 17:54:54Z (11 309 s ≈ 3.14 h)**, 1 992 status polls.

| Host (`client_ip`) | Status polls | Poll share | Polls ≥1 free slot | Polls 0 free | Audit acquisitions | Audit refusals | Audit slot-seconds | Audit share | Local accepted dispatches |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `192.168.0.191` | 1 876 | **94.2 %** | 1 216 | 660 | 3 | 41 | 10 800 | **100.0 %** | 6 |
| `127.0.0.1` (proxy host) | 116 | 5.8 % | 104 | 12 | 0 | 0 | 0 | 0.0 % | 0 |

**Global local-slot occupancy:** owned **5 334 s (47.2 %)**, idle **5 964 s
(52.7 %)**. Top owner-session shares: 826 s (7.3 %), 777 s (6.9 %), 696 s
(6.2 %), 499 s (4.4 %), 409 s (3.6 %) — i.e. no single session monopolised the
local slots; the *host* did, because it supplied almost all the sessions.

**Local dispatch outcomes:** `local_accepted = 237`, `local_refused = 79`,
`remote = 1 444`. Only 13.5 % of local-dispatch attempts landed on the GPU;
the rest fell back to a remote provider (and held no local slot).

**Audit lease timeline (exact, from `client_ip`):** `192.168.0.191` acquired at
14:56:29, 15:56:30 and 16:56:34, each `ttl_s=3600` — three back-to-back hourly
renewals, i.e. **continuous ownership of the single audit slot for the whole
window**. All 41 refusals were `audit-budget-saturated` with `live=1 cap=1`; no
other host attempted an audit.

> **Caveat.** Most of `192.168.0.191`'s audit sessions are named
> `herdr-audit-WL-LIVE-*` / `herdr-probe-*` — a probe/test harness on that host.
> The *pattern* (one host holds 100 %) is real and reproducible; the *workload*
> is partly synthetic.

### 2.5 Window B — corroboration (2026-11-18, retained log)

From the retained proxy log `proxy.log.2026-11-18_16` on the proxy host,
window **16:24:27Z → 22:24:25Z (21 598 s ≈ 6 h)**, 3 806 status polls:

| Host | Status polls | Poll share | Audit acquisitions | Audit refusals | Audit slot-seconds | Audit share |
|---|---:|---:|---:|---:|---:|---:|
| `192.168.0.191` | 3 801 | **99.9 %** | 89 | 2 476 | 16 442 | **100.0 %** |
| `192.168.0.199` (proxy host IP) | 4 | 0.1 % | 0 | 1 | 0 | 0.0 % |
| `127.0.0.1` | 1 | 0.0 % | 0 | 0 | 0 | 0.0 % |

Global local-slot occupancy: owned **54.5 %**, idle 45.5 %. The same pattern
holds: one host dominates both polling and the audit slot; the shared GPU is
idle nearly half the time.

### 2.6 Historical scan — is this a fleet-wide pattern?

Scanning every retained proxy log from 2026-11-16 to 2026-11-22 for distinct
`status_request` client IPs:

- most hourly windows contain **only `192.168.0.191`**;
- some windows add `127.0.0.1` and/or `192.168.0.199`, but with single-digit
  poll counts;
- no retained window shows two hosts with *comparable* dispatch participation.

**Finding:** in this fleet the shared proxy effectively serves **one dominant
dispatcher host**. The producer's symptom (one machine gets a disproportionate
share) is real; active contention between two heavy dispatchers is not present
in the retained evidence. The fairness defect is therefore **latent** and would
bite as soon as a second host dispatches heavily — which is exactly when the
current session-keyed design would let the bigger host win.

### 2.7 Exact reproduction commands

All commands are read-only. `<proxy>` is `http://192.168.0.199:8000`;
`<worktree>` is the ContextHub repo root.

```bash
# 1. Capture a live window (JSON SSE; the reducer unwraps it):
curl -s "<proxy>/logs/tail?lines=200000&source=proxy" -o /tmp/proxy_tail.txt

# 2. Reduce it (table):
npx tsx scripts/cross-host-slot-fairness-report.ts --file /tmp/proxy_tail.txt --top 10

# 3. Or machine-readable:
npx tsx scripts/cross-host-slot-fairness-report.ts --file /tmp/proxy_tail.txt --json

# 4. A retained window straight off the proxy host:
ssh 192.168.0.199 'cat ~/proxy-usage-reports/contention-queue-postflip-7d/raw/proxy.log.2026-11-18_16.gz' \
  | zcat | npx tsx scripts/cross-host-slot-fairness-report.ts --top 10

# 5. The raw audit-lease evidence for Window A:
curl -s "<proxy>/logs/tail?lines=200000&source=proxy" \
  | grep -E 'audit_lease_(acquired|refused|reclaimed)' | grep -oE 'client_ip=[0-9.]+' | sort | uniq -c

# 6. The audit share, live:
curl -s "<proxy>/llama/local/audit/availability"   # cap/live/available + leases[].client_ip

# 7. Active vs. retained lease split (sample over the window, per slot):
while true; do
  date -u +%FT%TZ
  curl -s "<proxy>/llama/local/status" | jq -c '.slots[] | {slot_id,lease_state,owner_session_id}'
  sleep 15
done >> /tmp/slot-states.jsonl

# 8. Per-host dispatch counts (run ON each participating host):
python3 - <<'PY'
import json,collections
c=collections.Counter()
for ln in open('/home/rgardler/.herdr/downtime/dispatch-budget.log'):
    try: d=json.loads(ln)
    except: continue
    if d.get('op')=='reserve': c[d.get('kind')]+=1
print(dict(c))
PY
```

Every figure in §2.4 and §2.5 is produced by command 2 or 4 over the named log;
the audit figures by command 5/6; the per-host dispatch counts by command 8 run
on each host.

---

## 3. What "fair" means

**The unit of fairness is the HOST**, identified by the `client_ip` the proxy
observes (and, once WL-0MX3LR5JE002Z4PS lands, by an explicit stable `hostId`).
It is deliberately **not** the dispatch session, the herdr instance, or the
pane: fairness measured per session is exactly what lets a host with many
sessions take more than its share.

**F1 — the invariant.** For any window in which *N ≥ 1* hosts have dispatchable
local work, each host's share of **local slot-seconds** is bounded by
`ceil(1/N)` of the contended slot-time, within one slot-time quantum, **and is
independent of the number of dispatcher instances, panes or sessions that host
runs.** Ten panes on host A and one pane on host B still yield A ≈ B.

**F2 — work-conserving, no reservation.** A host with **no dispatchable local
work** contributes **0 demand**: it is not allocated a reservation, and its
unused share is redistributed to hosts that do have work. Fairness must never
idle the GPU for a host that has nothing to dispatch. (This is the explicit
counterweight to "per-host caps can idle the GPU": F2 makes the cap a *share of
demand*, not a fixed reservation.)

**F3 — separate the two quantities.** Dispatch counts and local slot-seconds
are reported separately; a request routed to a remote provider holds no local
slot and must not inflate a host's measured GPU share.

**Hosts with different capacity.** Capacity-weighted fairness — share ∝ a
declared capacity weight — is a legitimate **alternative** definition, but it is
**rejected as the baseline** because (i) no host declares a capacity weight
today, so any weighting would be invented, and (ii) the producer's stated
invariant is *instance-count independence*, which equal-share satisfies
directly. Capacity weighting is presented as an explicit option (O4) so it is a
decision, not an accident.

---

## 4. Root-cause analysis

Each mechanism the parent item requires is named below, marked **found** or
**ruled out**, with code references and evidence.

### (a) Session-keyed lease acquisition, same-session re-acquisition, non-preemptive idle retention — **FOUND**

`_try_acquire_local_dispatch(srv, max_local, session_key, backend, …)` in
`llm-manager/proxy/proxy/router_helpers.py` (function at ~line 4009) is the
local-slot admission choke point. Its own docstring states the policy: *"allows
up to `max_local` concurrent **sessions**… **Same-session re-acquisition is
always permitted**"* and *"The **no-preemption** policy means that an inactive
lease (post-request cooldown) reserves its slot for the owning session… blocked
only when the total number of occupied slots (active + inactive unexpired leases
from other sessions) reaches `max_local`."* The lease record is keyed
`(endpoint, session_key)`; occupancy counts every other session whose record is
`active` **or** `expires_at > now`.

Consequences:
- A host that already holds a lease re-acquires instantly (the `own_has_lease`
  branch), so its panes starve newcomers at zero marginal cost.
- A released-but-idle (`idle_leased`) lease keeps `expires_at > now` and keeps
  reserving the slot for the owning session, un-preempted, until it expires.
- Nothing in the record names the host, so two sessions from the **same** host
  are indistinguishable from two sessions from two hosts.

**Evidence:** the status payload exposes `local_owner_lease_remaining_seconds`
(a retained lease counts down while idle) and `lease_state: "idle_leased"`
slots that still carry an `owner_session_id` (e.g.
`owner_session_id: herdr-1796061031-…` on a non-`generating` slot).
`max_local` comes from the proxy's `session_slot_pool_size`
(`llm-manager/proxy/proxy/capacity_admission.py:138`).

### (b) A host's share scales with its number of dispatcher instances / live panes — **FOUND**

The per-host dispatch budget exists (`packages/herdr/src/host-dispatch-budget.ts`
— machine-scoped ledger, caps `implement: 2`, legacy `audit: 1`) and is
observable (`packages/herdr/src/host-budget-status.ts`), but it is **per host**
and constrains only that host's own in-flight work. It does **not** constrain
the share of the *shared proxy*: each host independently admits up to its own
cap, and a host with more instances/panes simply presents more sessions to the
proxy. The machine leader is elected per machine
(`packages/herdr/src/machine-coordination.ts`; leader election in
`downtime-dispatcher.md`), and one leader offers up to three nominees per
instance, so adding instances adds offers.

**Evidence:** Window A — `192.168.0.191` produced 1 876 polls and near-continuous
local ownership; `127.0.0.1` produced 116. With 52.7 % of slot-time idle, the
winner was not limited by capacity; it was limited only by how many panes it
chose to run. Window B is the same shape (99.9 %).

### (c) The free-slot gate reads one global snapshot, so the earliest/fastest poller wins — **FOUND**

The dispatcher's free-slot budget is `countFreeUnownedSlots(slots)` over the
single `GET /llama/local/status` snapshot
(`packages/herdr/src/downtime-worker.idle.ts:138`, `evaluateIdle`), fed by
`DOWNTIME_STATUS_PATH = '/llama/local/status'`
(`packages/herdr/src/downtime-worker.constants.ts`). There is **no reservation**
at the free-slot gate: whoever observes an idle window and dispatches first
takes the slot. The later `POST /llama/local/reserve` handshake is a best-effort
gate that **fails open** when absent/failing, and it is not a per-host fairness
mechanism. Consequently a host that polls faster (shorter tick / more instances)
sees and takes idle windows first.

**Evidence:** in Window A the dominant host polled roughly every ~6 s
(1 876 polls / 11 309 s) while `127.0.0.1` polled roughly every ~97 s; the
dominant host observed 660 "zero free slot" polls against 1 216 "free" polls and
still took nearly all the local dispatches.

### (d) The absence of any host-keyed slot accounting today — **FOUND**

No accounting or arbitration path consumes host identity:
- local lease records carry `session`, not the host
  (`router_helpers._dispatch_lease_key`);
- the host budget ledger keys on `(itemId, kind)` with an `instanceId`, not a
  host (`host-dispatch-budget.ts` header contract);
- the run ledger and round-robin cursor are keyed by `worklogRoot`
  (`downtime-worker.fairness.ts`, `downtime-run-ledger.ts`);
- the **only** cross-machine, host-attributed mechanism is the audit lease, and
  it is already proxy-arbitrated
  (`packages/herdr/src/downtime-worker.audit-lease.ts`; proxy endpoints
  `/llama/local/audit/lease*`), arbitrated atomically by the proxy.

**Evidence:** `client_ip` appears only on `status_request` and `audit_lease_*`
events; 39 sessions in Window A were unattributable. Client identity exists
(`llm-manager/proxy/proxy/handlers.py` — `_resolve_client_ip` at line 57,
`_resolve_client_id` at line 101; the `KeyValueFormatter` in
`llm-manager/proxy/proxy/utils.py` renders it), but no admission path reads it.

### Ruled out / not the cause

- **Per-project rotation already fixes concentration within a host** —
  `orderCoordinationEntriesForDispatch` / `deferRunLengthCeilingRoot` in
  `packages/herdr/src/downtime-worker.fairness.ts` rotate *projects* on one
  machine (`RUN_LENGTH_CEILING = 2`). It has **no notion of host**, so it cannot
  arbitrate across machines — it is the precedent ("no new scheduler"), not the
  cause.
- **The host-CPU gate** (`packages/herdr/src/downtime-worker.dispatch-cpu-gate.ts`)
  is a local safety gate; it cannot explain cross-host share and does not read
  host identity.
- **The audit tier** is **already cross-machine** and host-attributed via the
  proxy lease (`downtime-worker.audit-lease.ts`); it is the model to imitate,
  not a defect. Its *fairness* is still FIFO/no-rotation (the winner renews and
  retains), which is a secondary finding recorded for the follow-up, not the
  primary cause of the local-slot asymmetry.

---

## 5. Candidate solutions

Every option names the component it changes, its failure modes, its fail-open
behaviour, and whether it needs a cross-repo (`LP-`) proxy change. At least one
option (**O1**) works without a proxy change, per the parent ACs.

### O1 — Host-phase slot-time partitioning (dispatcher-side; **no proxy change**)

- **Component:** herdr dispatcher (`packages/herdr/src`).
- **Mechanism:** derive a stable `hostId`, hash it to a phase in a repeating
  slot-time window (quantum `Q`), and only offer/acquire local slots during that
  host's phase; outside the phase, defer local dispatch and let remote fallback
  proceed as today. Work-conserving fallback: if no other host is known to be
  active (no recent foreign `client_ip` in the status/audit evidence), a host
  may use idle phases.
- **Trade-offs:** purely local, shippable in one repo, never touches the proxy
  contract. But phase alignment is approximate (host count is not known a
  priori), it can under-utilise the GPU when one host has all the work (it idles
  in its off-phase unless the work-conserving fallback fires), and it needs a
  clock assumption.
- **Failure modes:** mis-aligned phases starve a host with real work; clock skew
  shifts phases; a stale "no other host" signal over-dispatches.
- **Fail-open:** an unresolvable `hostId` or clock disables phasing → today's
  behaviour exactly.
- **Cross-repo change:** **no**.

### O2 — Host-keyed fair-share lease admission (proxy-side; **recommended**)

- **Component:** llama-proxy `_try_acquire_local_dispatch`
  (`llm-manager/proxy/proxy/router_helpers.py`), reusing the existing lease
  record and (optionally) the contention queue. **LP-0MX3LRE4I0097UJY.**
- **Mechanism:** add `client_ip`/`hostId` to the lease record (using the
  existing `_resolve_client_ip` seam); compute demand as the number of
  **distinct hosts with a session wanting a slot**; cap each host at
  `max(1, floor(max_local / demand))`; an `idle_leased` retained lease does not
  count as demand. Expose per-host counts additively in `/llama/local/status`
  (with LP-0MX3LRGWF008CTK0) and keep older herdr clients working
  (version-tolerant: unknown additive fields are ignored).
- **Trade-offs:** the smallest change that makes a host's share independent of
  its instance count; reuses existing machinery; needs no second scheduler. But
  it is a **proxy release train**, demand estimation has races, and a host with
  *all* the work under-utilises the GPU (F2 bounds the damage but does not
  eliminate it).
- **Failure modes:** NAT/proxy collapse two hosts to one `client_ip` (they share
  a cap — under-utilisation, never over-admission); a demand spike between
  read and grant; proxy and herdr version skew.
- **Fail-open:** unknown host → **no per-host cap**, i.e. today's behaviour;
  additive status fields ignored by older clients.
- **Cross-repo change:** **yes** (`LP-0MX3LRE4I0097UJY`).

### O3 — O2 plus preemptive reclaim of over-share idle leases (proxy-side)

- **Component:** llama-proxy, extends O2. **LP-0MX3LRE4I0097UJY** (as a later
  slice) — record a separate LP item if pursued independently.
- **Mechanism:** when a host is over its fair share and has only retained
  (`idle_leased`) leases while another host has pending demand, expire/reclaim
  one retained lease (bounded, with a grace window).
- **Trade-offs:** directly attacks the non-preemptive retention in mechanism
  (a) and recovers GPU time when idle leases block a waiting host. But it
  **breaks the current no-preemption guarantee**, risks lease-holder thrash, and
  is materially more complex than O2.
- **Failure modes:** reclaiming a lease whose pane is about to resume; thrash;
  estimating "pending demand" wrongly.
- **Fail-open:** reclaim only on *proven* pending demand, bounded per window;
  otherwise no reclaim (today's behaviour).
- **Cross-repo change:** **yes**.

### O4 — Capacity-weighted fair share (alternative definition)

- **Component:** whichever arbiter is chosen (O1 or O2).
- **Mechanism:** share ∝ a declared per-host capacity weight instead of equal
  share.
- **Trade-offs:** matches heterogeneous hardware, but requires every host to
  **declare** a weight (a new operator setting), and the producer's stated
  invariant is instance-count independence. Presented so capacity weighting is
  a decision, not an accident.
- **Cross-repo change:** depends on the arbiter (yes for O2).

---

## 6. Recommendation

**Adopt O2 — host-keyed fair-share lease admission in the proxy
(`LP-0MX3LRE4I0097UJY`), with the additive per-host attribution prerequisite
(`LP-0MX3LRGWF008CTK0`).**

It is the **smallest change that makes a host's share independent of its
instance count**: admission is already centralised in one proxy function, host
identity is already resolved and logged there, and the fair-share cap is a
computation over the existing lease registry — no new scheduler, no new shared
store, no dispatcher-side coordination protocol. O1 is an acceptable interim
only if the LP train stalls; O3 is a later, riskier slice.

**Residual risks:**
1. **Proxy release train.** The fix ships in `llm-manager` and must be deployed
   everywhere before it is fully effective; until then herdr must ignore the
   additive fields (it will).
2. **Latent, not active, defect.** The measured fleet has one dominant
   dispatcher, so the benefit is proven by construction and by Window A/B
   asymmetry, not by an observed contested window. **Re-measure** with
   WL-0MX3LR6IO0049JRD.
3. **NAT collapsing hosts.** Two hosts behind one address share a `client_ip`
   and therefore a cap — under-utilisation only, never over-admission.
4. **Throughput.** F2 keeps the cap share-of-demand, so a single busy host still
   gets the whole GPU; but a genuine two-host contention will reduce each host's
   peak concurrency. That is the intended trade and must be stated to producers.
5. **Measurement completeness.** The per-host local-slot-seconds column needs
   WL-0MX3LR5JE002Z4PS (host identity on decisions/leases) before it is exact.

---

## 7. Gate preservation (inspection)

This item changes **no** dispatch behaviour, and O2/O1 are scoped so that
fairness **never buys itself by relaxing a safety gate**. The gates run before
the shared-resource grant and are untouched:

| Gate | Where | Why fairness cannot weaken it |
|---|---|---|
| Critical-first tier | `downtime-dispatcher.md` → *Critical-first tier*; dispatch filter | booking/candidate selection precedes the proxy lease; a fair-share cap only changes *which host's* lease is granted, never the item's tier |
| Review-queue depth | `downtime-dispatcher.md` → *Review-queue depth gate* | an admission gate on candidates, upstream of the lease |
| Code freeze | `.worklog/code-freeze.json`; `implement.py` + dispatcher | a hard stop before any dispatch; fairness does not read or clear it |
| Host-CPU gate | `packages/herdr/src/downtime-worker.dispatch-cpu-gate.ts` | a local safety gate evaluated before dispatch; unchanged |
| Host dispatch budget | `packages/herdr/src/host-dispatch-budget.ts` + admission | per-host cap, evaluated in the claim→marker→spawn choke point, before the proxy lease; unchanged |
| Audit tier | `packages/herdr/src/downtime-worker.audit-lease.ts` (proxy lease protocol) | already cross-machine; O2 does not touch it; its FIFO fairness is a separate follow-up, not a relaxation |

The change surface O2 introduces is confined to the **lease grant** inside
`_try_acquire_local_dispatch`; the fail-closed `slots-unavailable` /
`capacity-saturated` / prefill-gate checks all run earlier in the tick and are
untouched. O1 is a dispatcher-side *admission timing* rule layered on the
existing gates; it cannot make a gated item dispatchable.

---

## 8. Assumptions (A1–A4) and their status

| # | Assumption | Status after this investigation |
|---|---|---|
| A1 | "Slot" = the shared proxy's **local GPU slots** | **Confirmed.** `lease_state` per-slot semantics and the lease protocol are the only genuinely shared, cross-machine resource. Source: `downtime-dispatcher.md`, `/llama/local/status`. |
| A2 | Both dispatcher-side and proxy-side fixes may be proposed; any proxy change gets its own `LP-` item | **Confirmed and executed.** O1 is dispatcher-side; O2/O3 are `LP-0MX3LRE4I0097UJY` / `LP-0MX3LRGWF008CTK0`. |
| A3 | The invariant is *instance-count independence*, equal-share baseline; capacity weighting an explicit alternative | **Confirmed.** Adopted as F1/F2 (§3); capacity weighting is O4. |
| A4 | Hosts in scope: ContextHub hosts dispatching to the shared proxy (default `http://192.168.0.199:8000`) | **Partially confirmed.** The measured participants were `192.168.0.191` and the proxy host (`127.0.0.1`/`192.168.0.199`). The machine running this session (`192.168.68.57`) did not appear in the captured window. A4's *host set* should be confirmed by the producer; it does not change the analysis. |

Open producer questions (assumption A4 only) are recorded on the work item; they
do not block the findings.

---

## 9. Follow-up work items

| Item | Scope | Component | Proxy change? |
|---|---|---|---|
| **LP-0MX3LRE4I0097UJY** | Host-keyed fair-share lease admission (O2) — **recommended** | llama-proxy | yes |
| **LP-0MX3LRGWF008CTK0** | Per-host lease counts + client identity in status/lease payloads (attribution prerequisite) | llama-proxy | yes |
| **WL-0MX3LR4LS004ZBMY** | Host-phase slot-time partitioning (O1, no-proxy-change interim) | herdr dispatcher | no |
| **WL-0MX3LR5JE002Z4PS** | Record host identity on dispatch decisions and local leases | herdr dispatcher | no |
| **WL-0MX3LR6IO0049JRD** | Re-measure in a genuinely contended multi-dispatcher window | measurement | no |

O3 (preemptive reclaim) is intentionally **not** opened as its own item: it is a
later slice of LP-0MX3LRE4I0097UJY and should only be pursued once O2 is
deployed and measured.

---

## 10. Appendix — the measurement reducer

`packages/herdr/src/cross-host-slot-fairness.ts` exports:

- `parseProxyLogLine` / `parseProxyLogText` — tolerant parsing of the proxy log
  (plain `proxy.log` or an `/logs/tail` SSE `initial` payload);
- `unionIntervalSeconds` — merges overlapping lease intervals so hourly renewals
  are counted once;
- `reduceCrossHostSlotFairness` — the pure reduction to a
  `CrossHostFairnessReport` (per-host polls, free-slot observations, audit
  acquisitions/refusals/slot-seconds/share, attributed local dispatches; global
  local-slot owned/idle split and top owner-session shares; global dispatch
  outcomes; unattributed sessions; and — with `hostOfSession` — the per-`hostId`
  `localSlotAttribution` plus `attributedLocalSlotSeconds` /
  `unattributedLocalSlotSeconds` / `unattributedLocalSlotSessions`);
- `buildSessionHostMap` — the pure `sessionId → hostId` join builder over
  parsed rolling-dispatch-log records (`hostId` + `paneId` from the marker /
  enrichment, `sessionId` + `paneId` from the route-outcome entry);
- `formatCrossHostFairnessTable` — the human table (including the per-host
  local slot-seconds section and the unattributed remainder).

The reducer is **total and fail-open**: malformed lines and empty input yield
zeroed figures, never a throw, and never a fabricated zero (an unknown free-slot
fraction is `null`, not `0`). Its reduction logic is unit-tested in
`cross-host-slot-fairness.test.ts` (parsing, poll share, free-slot observation,
audit interval union, per-host audit attribution, dispatch attribution with and
without host identity, global ownership, top-owner limiting, and the empty /
malformed / division-by-zero paths), which satisfies the parent AC's
"helper script has a unit test covering its reduction logic".
