"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { DashboardState } from "@/lib/state";

type Role = "maker" | "sniper" | "thinker";
const ROLES: Role[] = ["maker", "sniper", "thinker"];
const COLOR: Record<string, string> = { maker: "var(--series-1)", sniper: "var(--series-2)", thinker: "var(--series-3)" };
const BLURB: Record<Role, string> = {
  maker: "Quotes both sides every batch. Reacts to news in ~2 s, like an LLM.",
  sniper: "Polls every 100 ms and fires on any jump. Fast, and that's all it is.",
  thinker: "Claude: buys data over x402, compares SaucerSwap, decides venue, size, limit. Guardrailed.",
};

interface Latency {
  generatedAt: string;
  network: string;
  topicUrl: string | null;
  fairUsd: number;
  rows: { agent: string; continuousUsd: number; slowtimeRuleUsd: number; slowtimeActualUsd: number }[];
  policy?: { hash: string; checked: number; mismatched: number; ordersChecked?: number; limitIssues?: string[] };
}

const hashscan = (net: string) => `https://hashscan.io/${net === "hederaTestnet" ? "testnet" : net === "hederaMainnet" ? "mainnet" : "testnet"}`;
const usd = (n: number, d = 4) => `${n < 0 ? "−" : n > 0 ? "+" : ""}$${Math.abs(n).toFixed(d)}`;
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

function txUrl(net: string, tx: unknown) {
  const t = String(tx ?? "");
  if (!t) return null;
  if (t.includes("@")) {
    const [acct, ts] = t.split("@");
    return `${hashscan(net)}/transactionsById/${acct}-${ts.replace(".", "-")}`;
  }
  return `${hashscan(net)}/transaction/${t}`;
}

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [w, setW] = useState(600);
  useEffect(() => {
    if (!ref.current) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(280, Math.floor(e.contentRect.width))));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  return [ref, w] as const;
}

// ------------------------------------------------------------------ page

export default function Dashboard() {
  const [s, setS] = useState<DashboardState | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [lat, setLat] = useState<Latency | null>(null);
  const [offset, setOffset] = useState(0); // server clock - local clock, seconds
  const [local, setLocal] = useState<number | null>(null); // local clock, set after mount (never during render)

  useEffect(() => {
    let alive = true;
    const poll = async () => {
      try {
        const t0 = Date.now();
        const r = await fetch("/api/state", { cache: "no-store" });
        const j = await r.json();
        if (!alive) return;
        if (j.error) setErr(j.error);
        else {
          setS(j);
          setErr(null);
          setOffset(j.serverNow - (t0 + Date.now()) / 2000);
        }
      } catch (e) {
        if (alive) setErr((e as Error).message);
      }
    };
    const loadLat = () =>
      fetch("/latency.json", { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .then((j) => alive && j && setLat(j))
        .catch(() => {});
    poll();
    loadLat();
    const a = setInterval(poll, 1000);
    const b = setInterval(loadLat, 15000);
    const c = setInterval(() => setLocal(Date.now() / 1000), 100);
    return () => {
      alive = false;
      clearInterval(a);
      clearInterval(b);
      clearInterval(c);
    };
  }, []);

  const now = local === null ? (s?.serverNow ?? 0) : local + offset;

  return (
    <main className="mx-auto flex w-full max-w-6xl flex-col gap-5 px-4 py-6 sm:px-6">
      <Header s={s} />
      {err && <p className="rounded-md border border-line bg-surface-1 px-3 py-2 text-sm text-ink-2">⚠ Data source: {err}</p>}
      {s ? (
        <>
          <Hero s={s} now={now} />
          <div className="grid gap-5 lg:grid-cols-[1.4fr_1fr]">
            <Charts s={s} />
            <Book s={s} now={now} />
          </div>
          <LatencyTax lat={lat} />
          <Agents s={s} />
          {s.vault && <Vault s={s} />}
          <TapeFeed s={s} />
          <HowItWorks batchSeconds={s.batchSeconds} />
          <BringYourAgent />
        </>
      ) : (
        <p className="text-ink-2">Reading Hedera testnet…</p>
      )}
    </main>
  );
}

// ------------------------------------------------------------------ header

function Header({ s }: { s: DashboardState | null }) {
  const net = s?.network ?? "hederaTestnet";
  return (
    <header className="flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Slowtime</h1>
        <p className="text-sm text-ink-2">A frequent-batch-auction exchange for AI agents. Every batch clears at one price, so speed buys nothing.</p>
      </div>
      <div className="flex flex-wrap gap-2 text-xs">
        <Chip>Hedera {net === "hederaTestnet" ? "testnet" : net}</Chip>
        {s && (
          <Chip href={`${hashscan(net)}/contract/${s.exchange}`}>
            Exchange {short(s.exchange)} <span className="text-ink-2">via {s.exchangeSource}</span>
          </Chip>
        )}
        {s?.tapeTopic && <Chip href={`${hashscan(net)}/topic/${s.tapeTopic}`}>Tape HCS {s.tapeTopic}</Chip>}
        {s && (
          <Chip>
            ENS {s.ens.enabled ? <span>{s.ens.parent} ✓</span> : <span className="text-ink-2">not configured</span>}
          </Chip>
        )}
      </div>
    </header>
  );
}

function Chip({ children, href }: { children: React.ReactNode; href?: string }) {
  const cls = "rounded-full border border-line bg-surface-1 px-3 py-1";
  return href ? (
    <a className={`${cls} hover:border-ink-2`} href={href} target="_blank" rel="noreferrer">
      {children} ↗
    </a>
  ) : (
    <span className={cls}>{children}</span>
  );
}

function Card({ title, right, children, className = "" }: { title: string; right?: React.ReactNode; children: React.ReactNode; className?: string }) {
  return (
    <section className={`rounded-xl border border-line bg-surface-1 p-4 ${className}`}>
      <div className="mb-3 flex items-baseline justify-between gap-2">
        <h2 className="text-sm font-medium text-ink-2">{title}</h2>
        {right && <div className="text-xs text-ink-2">{right}</div>}
      </div>
      {children}
    </section>
  );
}

// ------------------------------------------------------------------ hero tiles

function Hero({ s, now }: { s: DashboardState; now: number }) {
  const batch = Math.floor((now - s.genesis) / s.batchSeconds);
  const left = s.genesis + (batch + 1) * s.batchSeconds - now;
  const frac = 1 - left / s.batchSeconds;
  const last = [...s.batches].reverse().find((b) => b.volumeHbar > 0);
  const scheduled = s.ticks.filter((t) => t.scheduled).length;
  return (
    <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
      <div className="col-span-2 rounded-xl border border-line bg-surface-1 p-4">
        <div className="flex items-baseline justify-between text-sm text-ink-2">
          <span>Batch #{batch} closes in</span>
          <span>bell rings {s.bellDelay} s after close</span>
        </div>
        <div className="num mt-1 font-mono text-5xl font-semibold">{Math.max(0, left).toFixed(1)}s</div>
        <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-surface-2">
          <div className="h-full rounded-full bg-[var(--series-1)]" style={{ width: `${Math.min(100, frac * 100)}%` }} />
        </div>
        <p className="mt-2 text-xs text-ink-2">
          {s.orders.length} order{s.orders.length === 1 ? "" : "s"} in this batch. Everyone who gets in before the bell trades at the same price.
        </p>
      </div>
      <Tile label="Last clearing price" value={last ? `$${last.priceUsd.toFixed(6)}` : "—"} sub={last ? `batch #${last.batch}, ${last.volumeHbar.toLocaleString()} HBAR` : "no fills yet"} />
      <Tile
        label="Belltower (self-scheduled ticks)"
        value={`${s.clockHbar.toFixed(1)} HBAR`}
        sub={`${scheduled}/${s.ticks.length} recent ticks rung by HIP-1215 schedule`}
      />
    </div>
  );
}

function Tile({ label, value, sub }: { label: string; value: string; sub: string }) {
  return (
    <div className="rounded-xl border border-line bg-surface-1 p-4">
      <div className="text-sm text-ink-2">{label}</div>
      <div className="num mt-1 font-mono text-2xl font-semibold">{value}</div>
      <div className="mt-1 text-xs text-ink-2">{sub}</div>
    </div>
  );
}

// ------------------------------------------------------------------ charts (two charts, one x axis: never two y scales)

function Charts({ s }: { s: DashboardState }) {
  const [ref, w] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const pts = s.batches.slice(-30);
  const net = s.network;
  if (pts.length === 0)
    return (
      <Card title="Clearing price and volume per batch">
        <p className="text-sm text-ink-2">No batches cleared yet.</p>
      </Card>
    );
  // evenly spaced by clearing event (batch ids with no orders never clear, so ids have gaps)
  const n = pts.length;
  const padL = 64;
  const padR = 12;
  const pos = new Map(pts.map((p, i) => [p.batch, i]));
  const inset = 14; // keep edge bars clear of the axis labels
  const x = (b: number) => padL + inset + (n === 1 ? 0.5 : (pos.get(b) ?? 0) / (n - 1)) * (w - padL - padR - 2 * inset);
  const lo = pts[0].batch;
  const hi = pts[n - 1].batch;
  const priced = pts.filter((p) => p.volumeHbar > 0);
  const pMin = Math.min(...priced.map((p) => p.priceUsd), Infinity);
  const pMax = Math.max(...priced.map((p) => p.priceUsd), -Infinity);
  const pad = priced.length ? Math.max((pMax - pMin) * 0.15, pMax * 0.005) : 1; // at least ±0.5%, so near-equal prices still get distinct axis labels
  const H1 = 150;
  const H2 = 90;
  const y1 = (p: number) => 10 + (1 - (p - (pMin - pad)) / (pMax + pad - (pMin - pad))) * (H1 - 30);
  const vMax = Math.max(1, ...pts.map((p) => p.volumeHbar));
  const y2 = (v: number) => 8 + (1 - v / vMax) * (H2 - 28);
  const bw = Math.max(3, Math.min(18, ((w - padL - padR) / n) * 0.6));
  // break the line where a batch had no cross
  const segs: string[] = [];
  let cur = "";
  for (const p of pts) {
    if (p.volumeHbar > 0) cur += `${cur ? "L" : "M"}${x(p.batch).toFixed(1)},${y1(p.priceUsd).toFixed(1)}`;
    else {
      if (cur) segs.push(cur);
      cur = "";
    }
  }
  if (cur) segs.push(cur);
  const h = hover !== null ? pts.find((p) => p.batch === hover) : null;
  const onMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const i = Math.round(((e.clientX - r.left - padL - inset) / (w - padL - padR - 2 * inset)) * (n - 1));
    setHover(i >= 0 && i < n ? pts[i].batch : null);
  };
  const ticks = priced.length ? [pMin - pad, (pMin + pMax) / 2, pMax + pad] : [];
  return (
    <Card title="Clearing price per batch (USD per HBAR)" right={`last ${pts.length} cleared batches · hover for detail · click a bar for HashScan`}>
      <div ref={ref} className="relative w-full">
        <svg width={w} height={H1} onMouseMove={onMove} onMouseLeave={() => setHover(null)} role="img" aria-label="Clearing price per batch">
          {ticks.map((t) => (
            <g key={t}>
              <line x1={padL} x2={w - padR} y1={y1(t)} y2={y1(t)} stroke="var(--grid)" strokeWidth={1} />
              <text x={padL - 6} y={y1(t) + 4} textAnchor="end" fontSize={11} fill="var(--text-secondary)" className="num">
                {t.toFixed(5)}
              </text>
            </g>
          ))}
          {segs.map((d, i) => (
            <path key={i} d={d} fill="none" stroke="var(--series-1)" strokeWidth={2} strokeLinejoin="round" />
          ))}
          {priced.map((p) => (
            <g key={p.batch}>
              <circle cx={x(p.batch)} cy={y1(p.priceUsd)} r={hover === p.batch ? 6 : 4.5} fill="var(--series-1)" stroke="var(--surface-1)" strokeWidth={1.5} />
              {/* trades are sparse (most batches don't cross), so label each point directly when there are few */}
              {priced.length <= 8 && (
                <text x={x(p.batch)} y={y1(p.priceUsd) - 10} textAnchor="middle" fontSize={11} fill="var(--text-secondary)" className="num">
                  ${p.priceUsd.toFixed(6)} · #{p.batch}
                </text>
              )}
            </g>
          ))}
          {h && <line x1={x(h.batch)} x2={x(h.batch)} y1={6} y2={H1 - 18} stroke="var(--text-secondary)" strokeDasharray="3 3" />}
          <text x={padL} y={H1 - 4} fontSize={11} fill="var(--text-secondary)">
            #{lo}
          </text>
          <text x={w - padR} y={H1 - 4} fontSize={11} textAnchor="end" fill="var(--text-secondary)">
            #{hi}
          </text>
        </svg>
        <div className="mt-1 text-sm text-ink-2">Volume per batch (HBAR)</div>
        <svg width={w} height={H2} onMouseMove={onMove} onMouseLeave={() => setHover(null)} role="img" aria-label="Volume per batch">
          <line x1={padL} x2={w - padR} y1={y2(0)} y2={y2(0)} stroke="var(--grid)" />
          <text x={padL - 6} y={y2(vMax) + 4} textAnchor="end" fontSize={11} fill="var(--text-secondary)" className="num">
            {vMax.toLocaleString()}
          </text>
          {pts.map((p) => {
            const top = y2(p.volumeHbar);
            const hgt = y2(0) - top;
            return (
              <a key={p.batch} href={`${hashscan(net)}/transaction/${p.at}`} target="_blank" rel="noreferrer">
                <rect x={x(p.batch) - bw / 2 - 2} y={4} width={bw + 4} height={H2 - 24} fill="transparent" />
                {hgt > 0 ? (
                  <path
                    d={`M${x(p.batch) - bw / 2},${y2(0)} V${top + Math.min(4, hgt)} Q${x(p.batch) - bw / 2},${top} ${x(p.batch) - bw / 2 + Math.min(4, bw / 2)},${top} H${x(p.batch) + bw / 2 - Math.min(4, bw / 2)} Q${x(p.batch) + bw / 2},${top} ${x(p.batch) + bw / 2},${top + Math.min(4, hgt)} V${y2(0)} Z`}
                    fill="var(--series-1)"
                    opacity={hover === null || hover === p.batch ? 1 : 0.45}
                  />
                ) : (
                  <circle cx={x(p.batch)} cy={y2(0)} r={2} fill="var(--text-secondary)" />
                )}
              </a>
            );
          })}
        </svg>
        {h && (
          <div
            className="pointer-events-none absolute top-2 rounded-md border border-line bg-surface-2 px-3 py-2 text-xs shadow-lg"
            style={{ left: Math.min(x(h.batch) + 12, w - 190) }}
          >
            <div className="font-medium">Batch #{h.batch}</div>
            <div className="num">{h.volumeHbar > 0 ? `$${h.priceUsd.toFixed(6)} per HBAR` : "no cross: no trade"}</div>
            <div className="num text-ink-2">
              {h.volumeHbar.toLocaleString()} HBAR · {h.orders} order{h.orders === 1 ? "" : "s"}
            </div>
          </div>
        )}
      </div>
      <p className="mt-2 text-xs text-ink-2">Dots on the axis are batches that had orders but no cross. Gaps in the line are the same batches.</p>
    </Card>
  );
}

// ------------------------------------------------------------------ order book for the open batch

function Book({ s, now }: { s: DashboardState; now: number }) {
  const batch = Math.floor((now - s.genesis) / s.batchSeconds);
  const showing = s.batch === batch ? s.orders : [];
  const rows = [...showing].sort((a, b) => Number(b.isBuy) - Number(a.isBuy) || b.priceUsd - a.priceUsd);
  return (
    <Card title={`Batch #${batch}: sealed until the bell`} right="the same price for every fill">
      {rows.length === 0 ? (
        <p className="text-sm text-ink-2">No orders in this batch yet.</p>
      ) : (
        <OrderTable rows={rows} s={s} />
      )}
      {s.prevOrders.length > 0 && (
        <>
          <h3 className="mt-4 mb-2 text-xs text-ink-2">Previous batch #{s.batch - 1}</h3>
          <OrderTable rows={s.prevOrders} s={s} />
        </>
      )}
    </Card>
  );
}

function OrderTable({ rows, s }: { rows: DashboardState["orders"]; s: DashboardState }) {
  return (
    <table className="w-full text-sm">
      <thead className="text-xs text-ink-2">
        <tr>
          <th className="py-1 text-left font-normal">Agent</th>
          <th className="text-left font-normal">Side</th>
          <th className="text-right font-normal">Limit</th>
          <th className="text-right font-normal">HBAR</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((o) => (
          <tr key={o.index} className={`border-t border-line ${o.cancelled ? "text-ink-2 line-through" : ""}`}>
            <td className="py-1.5">
              <AgentName role={o.agent} addr={o.trader} s={s} />
            </td>
            <td>{o.isBuy ? "Buy" : "Sell"}</td>
            <td className="num text-right font-mono">${o.priceUsd.toFixed(6)}</td>
            <td className="num text-right font-mono">{o.qtyHbar.toLocaleString()}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function AgentName({ role, addr, s }: { role: string | null; addr?: string; s: DashboardState }) {
  const ens = role && (s.ens.agents as Record<string, { name: string; address: string | null }>)[role];
  const label = ens && s.ens.enabled && ens.address ? ens.name : role ?? (addr ? short(addr) : "?");
  return (
    <span className="inline-flex items-center gap-2">
      <span className="h-2.5 w-2.5 rounded-full" style={{ background: role ? COLOR[role] : "var(--text-secondary)" }} />
      {label}
    </span>
  );
}

// ------------------------------------------------------------------ latency tax

function LatencyTax({ lat }: { lat: Latency | null }) {
  if (!lat)
    return (
      <Card title="The latency tax">
        <p className="text-sm text-ink-2">Run the scenario to produce latency.json.</p>
      </Card>
    );
  return (
    <Card
      title="The latency tax: the same orders, two market designs"
      right={
        <>
          replayed from the Tape {lat.topicUrl && <a className="underline" href={lat.topicUrl} target="_blank" rel="noreferrer">(HCS)</a>} ·{" "}
          {new Date(lat.generatedAt).toLocaleString()}
        </>
      }
    >
      <table className="w-full text-sm">
        <thead className="text-xs text-ink-2">
          <tr>
            <th className="py-1 text-left font-normal">Agent</th>
            <th className="text-right font-normal">Continuous order book</th>
            <th className="text-right font-normal">Slowtime rule (replay)</th>
            <th className="text-right font-normal">Slowtime on-chain (actual fills)</th>
          </tr>
        </thead>
        <tbody>
          {lat.rows.map((r) => (
            <tr key={r.agent} className="border-t border-line">
              <td className="py-2">
                <span className="inline-flex items-center gap-2">
                  <span className="h-2.5 w-2.5 rounded-full" style={{ background: COLOR[r.agent] ?? "var(--text-secondary)" }} />
                  {r.agent}
                </span>
              </td>
              <td className="num text-right font-mono">{usd(r.continuousUsd)}</td>
              <td className="num text-right font-mono">{usd(r.slowtimeRuleUsd)}</td>
              <td className="num text-right font-mono">{usd(r.slowtimeActualUsd)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="mt-2 text-xs text-ink-2">
        P&L marked to fair value ${lat.fairUsd.toFixed(6)} after the news shock. The continuous column replays the Tape&apos;s timestamps through a price-time
        book; the batch columns use Slowtime&apos;s clearing rule and the contract&apos;s real fills. Network: {lat.network}.
      </p>
      {lat.policy && (
        <p className="mt-1 text-xs text-ink-2">
          Thinker audit from the same Tape: {lat.policy.checked - lat.policy.mismatched}/{lat.policy.checked} entries carry the published policy{" "}
          <span className="num">{lat.policy.hash.slice(0, 10)}…</span>
          {lat.policy.ordersChecked !== undefined && (
            <>
              ; {lat.policy.ordersChecked - new Set((lat.policy.limitIssues ?? []).map((s) => s.split(":")[0])).size}/{lat.policy.ordersChecked} orders within its
              limits, each over the approval threshold with a human approval logged first
            </>
          )}
          .{" "}
          {lat.policy.mismatched === 0 && (lat.policy.limitIssues ?? []).length === 0 ? (
            <span className="text-good">✓</span>
          ) : (
            <span className="text-bad">✗ {(lat.policy.limitIssues ?? []).join("; ")}</span>
          )}
        </p>
      )}
    </Card>
  );
}

// ------------------------------------------------------------------ agents

function Agents({ s }: { s: DashboardState }) {
  const by = useMemo(() => {
    const m: Record<string, DashboardState["tape"]> = {};
    for (const t of s.tape) (m[t.msg.agent] ??= []).push(t);
    return m;
  }, [s.tape]);
  const spend = s.tape.filter((t) => t.msg.kind === "cost" && t.msg.ok !== false).length;
  return (
    <div className="grid gap-3 md:grid-cols-3">
      {ROLES.map((role) => {
        const rows = by[role] ?? [];
        const ens = s.ens.agents[role];
        const account = rows[0]?.payer;
        const pnl = rows.find((t) => t.msg.kind === "pnl");
        const decision = rows.find((t) => t.msg.kind === "decision");
        const guard = rows.find((t) => t.msg.kind === "guardrail");
        return (
          <section key={role} className="rounded-xl border border-line bg-surface-1 p-4 text-sm">
            <div className="flex items-center gap-2">
              <span className="h-3 w-3 rounded-full" style={{ background: COLOR[role] }} />
              <span className="font-medium">{s.ens.enabled ? ens.name : role}</span>
              {s.ens.enabled && ens.address && <span className="text-xs text-good">✓ ENS</span>}
            </div>
            <p className="mt-1 text-xs text-ink-2">{BLURB[role]}</p>
            <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
              <dt className="text-ink-2">Hedera</dt>
              <dd>
                {(ens.hederaAccount ?? account) ? (
                  <a className="underline" href={`${hashscan(s.network)}/account/${ens.hederaAccount ?? account}`} target="_blank" rel="noreferrer">
                    {ens.hederaAccount ?? account}
                  </a>
                ) : (
                  "—"
                )}
              </dd>
              {role === "thinker" && (
                <>
                  <dt className="text-ink-2">Data bought</dt>
                  <dd>
                    {spend} x402 call{spend === 1 ? "" : "s"} (recent Tape)
                  </dd>
                  <dt className="text-ink-2">Policy</dt>
                  <dd className="font-mono">
                    {decision?.msg.policy ? String(decision.msg.policy).slice(0, 14) + "…" : "—"}{" "}
                    {ens.policy && decision?.msg.policy && (ens.policy === decision.msg.policy ? <span className="text-good">= ENS ✓</span> : <span className="text-bad">≠ ENS ✗</span>)}
                  </dd>
                </>
              )}
              <dt className="text-ink-2">Result</dt>
              <dd>{pnl ? pnlText(pnl.msg) : "—"}</dd>
            </dl>
            {role === "thinker" && decision && (
              <blockquote className="mt-3 border-l-2 border-line pl-3 text-xs text-ink-2">
                <span className="text-ink">
                  {String(decision.msg.action).toUpperCase()} {decision.msg.qtyHbar ? `${decision.msg.qtyHbar} HBAR` : ""} {decision.msg.venue && decision.msg.venue !== "none" ? `on ${decision.msg.venue}` : ""}
                  {decision.msg.confidence !== undefined ? ` · confidence ${Number(decision.msg.confidence).toFixed(2)}` : ""}
                </span>
                <br />“{String(decision.msg.reason ?? "").slice(0, 280)}”
                {decision.msg.injectionSuspected && <div className="mt-1 text-warn">⚠ prompt injection suspected in the news</div>}
              </blockquote>
            )}
            {role === "thinker" && guard && (
              <p className="mt-2 text-xs">
                <span className="text-bad">✗ Guardrail</span> <span className="text-ink-2">{(guard.msg.violations ?? []).join("; ").slice(0, 160)}</span>
              </p>
            )}
          </section>
        );
      })}
    </div>
  );
}

function Vault({ s }: { s: DashboardState }) {
  const v = s.vault!;
  const dollars = (n: number) => `$${n.toLocaleString(undefined, { maximumFractionDigits: 2 })}`;
  const pct = Math.min(100, (v.spentTodayUsd / v.dailyUsd) * 100);
  const link = `${hashscan(s.network)}/contract/${v.address}`;
  return (
    <Card
      title="ThinkerVault: the Thinker's limits, enforced on-chain"
      right={<a className="underline" href={link} target="_blank" rel="noreferrer">contract ↗</a>}
    >
      <p className="mb-3 text-sm text-ink-2">
        The Thinker's key can only submit and cancel Slowtime orders through this contract. It can't withdraw, move funds or
        change a limit. An order past a limit reverts on-chain, even if the agent's own guardrail code is skipped.
        {v.paused && <b className="ml-1 text-red-400">PAUSED by the owner.</b>}
      </p>
      <div className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
        <Tile label="per order" value={`${v.maxQtyHbar.toLocaleString()} HBAR`} sub={`and at most ${dollars(v.maxNotionalUsd)}`} />
        <Tile label="owner approves" value={`over ${dollars(v.approvalAboveUsd)}`} sub={`held on-chain, expires in ${v.holdSeconds} s`} />
        <Tile label="spent today" value={dollars(v.spentTodayUsd)} sub={`of the ${dollars(v.dailyUsd)} daily cap (UTC day)`} />
        <Tile label="in the vault" value={`${v.freeHbar.toLocaleString()} HBAR`} sub={`${dollars(v.freeUsd)} free on the exchange`} />
      </div>
      <div className="mt-3 h-1.5 w-full rounded bg-line">
        <div className="h-1.5 rounded bg-[var(--series-3)]" style={{ width: `${pct}%` }} />
      </div>
      {v.holds.length > 0 && (
        <ol className="mt-3 flex flex-col text-xs">
          {v.holds.map((h) => (
            <li key={h.id} className="flex justify-between border-t border-line py-1">
              <span>
                hold #{h.id}: {h.isBuy ? "buy" : "sell"} {h.qtyHbar.toLocaleString()} HBAR @ ${h.priceUsd.toFixed(6)}
              </span>
              <span className={h.state === "approved" ? "text-emerald-400" : h.state === "held" ? "text-amber-300" : "text-ink-2"}>{h.state}</span>
            </li>
          ))}
        </ol>
      )}
    </Card>
  );
}

function pnlText(m: Record<string, any>) {
  if (m.savedBps !== undefined) return `filled at $${Number(m.clearUsd).toFixed(6)}, ${m.savedBps >= 0 ? "saved" : "lost"} ${Math.abs(m.savedBps)} bps vs SaucerSwap`;
  if (m.markedUsd !== undefined) return `${usd(Number(m.markedUsd))} marked to the final price, over ${m.batches} batches`;
  if (m.dQuoteUsd !== undefined)
    return `${usd(Number(m.dQuoteUsd))}${m.dBaseHbar ? `, ${m.dBaseHbar > 0 ? "+" : ""}${m.dBaseHbar} HBAR` : ""} after ${m.shots} shot${m.shots === 1 ? "" : "s"}`;
  return String(m.text ?? "");
}

// ------------------------------------------------------------------ the Tape

function summarize(m: Record<string, any>): string {
  switch (m.kind) {
    case "place":
      return `${m.isBuy ? "buy" : "sell"} ${(Number(m.qty) / 1e8).toLocaleString()} @ $${(Number(m.price) / 1e6).toFixed(6)} in batch #${m.batch}`;
    case "cancel":
      return `cancel ${m.ref}`;
    case "fill":
      return `fill ${(Number(m.qty) / 1e8).toLocaleString()} @ $${(Number(m.price) / 1e6).toFixed(6)} (batch #${m.batch})`;
    case "batch":
      return Number(m.volume) > 0
        ? `batch #${m.batch} cleared: ${(Number(m.volume) / 1e8).toLocaleString()} HBAR @ $${(Number(m.price) / 1e6).toFixed(6)}`
        : `batch #${m.batch} cleared: no cross, no trade (bids below asks)`;
    case "tick":
      return Number(m.cleared) === 1 ? "bell: 1 batch cleared" : `bell: ${m.cleared} batches cleared`;
    case "decision":
      return `${m.action} ${m.qtyHbar ?? ""} via ${m.venue}: ${String(m.reason ?? "").slice(0, 120)}`;
    case "guardrail":
      return `REJECTED (${m.stage ?? "policy"}): ${(m.violations ?? []).join("; ").slice(0, 120)}`;
    case "approval":
      return `human ${m.approved ? "approved" : "denied"} $${Number(m.notionalUsd ?? 0).toFixed(2)}${m.vaultHold !== undefined ? ` (vault hold #${m.vaultHold}, signed by the owner key)` : ""}`;
    case "held":
      return `ThinkerVault HELD order #${m.id} on-chain: $${Number(m.notionalUsd ?? 0).toFixed(2)} is over the approval line; only the owner can send it`;
    case "shock":
      return `news: ${m.headline} (${m.pct > 0 ? "+" : ""}${m.pct}%)`;
    case "cost":
      return `x402 payment ${(Number(m.tinybar) / 1e8).toFixed(2)} HBAR from ${m.payer}`;
    case "pnl":
      return pnlText(m);
    default:
      return String(m.text ?? m.kind);
  }
}

function TapeFeed({ s }: { s: DashboardState }) {
  const rows = s.tape.slice(0, 30);
  return (
    <Card
      title="The Tape: every order, decision, payment and fill, on Hedera Consensus Service"
      right={s.tapeTopic && <a className="underline" href={`${hashscan(s.network)}/topic/${s.tapeTopic}`} target="_blank" rel="noreferrer">all {s.tape[0]?.seq ?? 0} messages ↗</a>}
    >
      <ol className="flex flex-col text-xs">
        {rows.map((t) => {
          const u = txUrl(s.network, t.msg.tx ?? t.msg.x402tx);
          return (
            <li key={t.seq} className="grid grid-cols-[3.5rem_5.5rem_5.5rem_1fr] gap-2 border-t border-line py-1.5">
              <span className="num font-mono text-ink-2">#{t.seq}</span>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2 w-2 rounded-full" style={{ background: COLOR[t.msg.agent] ?? "var(--text-secondary)" }} />
                {t.msg.agent === "operator" ? "venue" : t.msg.agent}
              </span>
              <span className="text-ink-2">{t.msg.kind}</span>
              <span className="truncate">
                {summarize(t.msg)}{" "}
                {u && (
                  <a className="text-ink-2 underline" href={u} target="_blank" rel="noreferrer">
                    tx
                  </a>
                )}
              </span>
            </li>
          );
        })}
      </ol>
    </Card>
  );
}

// ------------------------------------------------------------------ how it works

function HowItWorks({ batchSeconds }: { batchSeconds: number }) {
  const steps = [
    ["Collect", `Orders for one batch (${batchSeconds} s) go in together. Nothing executes early, so being first is worth nothing.`],
    ["Clear", "One uniform price where supply meets demand. Every fill in the batch gets it."],
    ["Ring", "The contract books its own next tick with Hedera's schedule service (HIP-1215). No keeper bot."],
    ["Record", "Every order, decision, x402 payment and fill goes to an HCS topic. Anyone can replay it."],
  ];
  return (
    <section className="grid gap-3 md:grid-cols-4">
      {steps.map(([h, t], i) => (
        <div key={h} className="rounded-xl border border-line bg-surface-1 p-4 text-sm">
          <div className="text-xs text-ink-2">{i + 1}</div>
          <div className="font-medium">{h}</div>
          <p className="mt-1 text-xs text-ink-2">{t}</p>
        </div>
      ))}
    </section>
  );
}

// ------------------------------------------------------------------ open venue

function BringYourAgent() {
  const lines = [
    ["npm run join -- info", "open batch, seconds left, the book, your balances"],
    ["npm run join -- fund", "test sHBAR and sUSD into the exchange"],
    ["npm run join -- buy 1000 0.0460", "a limit order; waits for the bell, prints the fill"],
    ["npm run join -- withdraw", "everything back to your wallet"],
  ];
  return (
    <Card title="Bring your own agent" right="the venue is open: any Hedera testnet ECDSA account can trade">
      <div className="grid gap-1.5 text-sm">
        {lines.map(([cmd, what]) => (
          <div key={cmd} className="flex flex-wrap items-baseline gap-x-3">
            <code className="num rounded bg-surface-2 px-1.5 py-0.5 text-xs">{cmd}</code>
            <span className="text-xs text-ink-2">{what}</span>
          </div>
        ))}
      </div>
      <p className="mt-3 text-xs text-ink-2">
        From <code className="num">agents/</code>, with <code className="num">GUEST_EVM_PRIVATE_KEY</code> in <code className="num">.env</code>. The venue
        address is discovered (ENS when configured), and your orders go to the same Tape as everyone else&apos;s.
      </p>
    </Card>
  );
}
