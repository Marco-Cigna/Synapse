import { useEffect, useMemo, useState } from "react";
import { Download, Trash2 } from "lucide-react";
import { pick, providerNames, request } from "./state";
import { UsageDialog } from "./DataView";
import {
  ceiling,
  daily,
  full,
  money,
  percent,
  series,
  short,
  tokens,
  total,
  type Report,
  type Totals,
  type UsageRow,
} from "./tokens";

const ranges = { Today: 1, "7 days": 7, "30 days": 30, "90 days": 90 };
const order = ["local", ...Object.keys(providerNames)];
const label = (id: string) => providerNames[id] || "Local models";
const count = (n: number | null) => (n == null ? "—" : full(n));
const date = (day: string) =>
  new Date(day + "T00:00:00").toLocaleDateString([], {
    day: "numeric",
    month: "short",
  });
const moment = (time: number) =>
  new Date(time).toLocaleString(
    [],
    time - Date.now() > 6 * 864e5
      ? { day: "numeric", month: "short" }
      : { weekday: "short", hour: "2-digit", minute: "2-digit" },
  );
const states: Record<string, string> = {
  allowed: "Available",
  allowed_warning: "Nearly used",
  rejected: "Reached",
};
type Checks = Record<string, "waiting" | "done" | Error>;

function Chart({ report, days }: { report: Report; days: number }) {
  const [at, point] = useState<number>();
  const list = useMemo(() => daily(report, days), [report, days]),
    top = ceiling(Math.max(...list.map((d) => d.total))),
    used = order.filter((k) => list.some((d) => d.parts[k])),
    day = at == null ? undefined : list[at];
  return (
    <section className="chart">
      <div className="between">
        <h2>Tokens per day</h2>
        {used.length > 1 && (
          <div className="legend">
            {used.map((k) => (
              <span key={k}>
                <i className={"swatch c-" + k} />
                {label(k)}
              </span>
            ))}
          </div>
        )}
      </div>
      <div className="plot">
        {[top, top / 2, 0].map((n) => (
          <small key={n} style={{ bottom: (n / top) * 100 + "%" }}>
            {short(n)}
          </small>
        ))}
        <div
          className="bars"
          tabIndex={0}
          role="group"
          aria-label="Tokens per day. Use the arrow keys to read each day."
          onPointerLeave={() => point(undefined)}
          onBlur={() => point(undefined)}
          onKeyDown={(e) => {
            const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
            if (!step) return;
            e.preventDefault();
            point(
              Math.min(
                days - 1,
                Math.max(0, (at ?? (step > 0 ? -1 : days)) + step),
              ),
            );
          }}
        >
          {list.map((d, i) => (
            <div
              key={d.day}
              className={i === at ? "active" : ""}
              onPointerEnter={() => point(i)}
            >
              {used.map(
                (k) =>
                  d.parts[k] > 0 && (
                    <i
                      key={k}
                      className={"c-" + k}
                      style={{ height: (d.parts[k] / top) * 100 + "%" }}
                    />
                  ),
              )}
            </div>
          ))}
        </div>
        {day && (
          <div
            className="tip"
            role="status"
            style={
              at! < days / 2
                ? { left: ((at! + 1) / days) * 100 + "%" }
                : { right: (1 - at! / days) * 100 + "%" }
            }
          >
            <small>{date(day.day)}</small>
            <strong>{full(day.total)} tokens</strong>
            {used
              .filter((k) => day.parts[k])
              .map((k) => (
                <span key={k}>
                  <i className={"swatch c-" + k} />
                  {label(k)}
                  <b>{full(day.parts[k])}</b>
                </span>
              ))}
          </div>
        )}
      </div>
      <div className="between ticks">
        {[0, Math.floor((days - 1) / 2), days - 1].map((i) => (
          <small key={i}>{i === days - 1 ? "Today" : date(list[i].day)}</small>
        ))}
      </div>
      <details>
        <summary>Daily figures</summary>
        <div className="wide">
          <table>
            <thead>
              <tr>
                <th scope="col">Day</th>
                {used.map((k) => (
                  <th scope="col" key={k}>
                    {label(k)}
                  </th>
                ))}
                <th scope="col">Total</th>
              </tr>
            </thead>
            <tbody>
              {list
                .filter((d) => d.total)
                .reverse()
                .map((d) => (
                  <tr key={d.day}>
                    <th scope="row">{date(d.day)}</th>
                    {used.map((k) => (
                      <td key={k}>{full(d.parts[k] || 0)}</td>
                    ))}
                    <td>{full(d.total)}</td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      </details>
    </section>
  );
}

export function UsageView({
  notify,
  clis,
  busy,
}: {
  notify: (s: string) => void;
  clis: string[];
  busy: boolean;
}) {
  const [asking, ask] = useState(false),
    [version, refresh] = useState(0);
  const [days, range] = useState(30),
    [report, load] = useState<Report & { days: number; checks: Checks }>(),
    [checks, check] = useState<Checks>(() =>
      Object.fromEntries(clis.map((id) => [id, "waiting"])),
    );
  useEffect(() => {
    for (const provider of clis) {
      const end = (result: "done" | Error) =>
        check((all) => ({ ...all, [provider]: result }));
      request("limits", { provider }).then(() => end("done"), end);
    }
  }, []);
  useEffect(() => {
    let live = true;
    request<Report>("usage", { days })
      .then((r) => live && load({ ...r, days, checks }))
      .catch((e) => notify(e.message));
    return () => {
      live = false;
    };
  }, [days, checks, version]);
  async function save(format: "csv" | "json") {
    try {
      const path = await pick({
        save: `Synapse usage ${report!.today}.${format}`,
        kinds: [[format.toUpperCase(), format]],
      });
      if (!path) return;
      await request("export", { kind: "usage", path });
      notify("Exported to " + path);
    } catch (e) {
      notify((e as Error).message);
    }
  }
  if (!report) return <div className="scroll" />;
  const sum = total(report.rows),
    groups = new Map<string, UsageRow[]>();
  for (const r of report.rows) {
    const key = r.provider + "\n" + r.model;
    groups.set(key, [...(groups.get(key) || []), r]);
  }
  const models = [...groups.values()]
    .map((rows) => ({ ...rows[0], ...total(rows) }) as UsageRow & Totals)
    .sort((a, b) => tokens(b) - tokens(a));
  const place = (id: string) => order.indexOf(id),
    limits = report.limits
      .slice()
      .sort((a, b) => place(a.provider) - place(b.provider)),
    waiting = order.filter((id) => report.checks[id] === "waiting"),
    notes = Object.values(report.checks).flatMap((x) =>
      x instanceof Error ? x.message : [],
    );
  if (waiting.length)
    notes.unshift(`Checking ${waiting.map(label).join(", ")}…`);
  const tile = (name: string, value: string, note?: string | false | null) => (
    <div>
      <small>{name}</small>
      <strong>{value}</strong>
      <small>{note}</small>
    </div>
  );
  return (
    <div className="scroll">
      <div className="page settings usage">
        <div className="between">
          <h1>Token usage</h1>
          <div className="ranges" role="group" aria-label="Period">
            {Object.entries(ranges).map(([name, n]) => (
              <button
                key={n}
                aria-pressed={days === n}
                onClick={() => range(n)}
              >
                {name}
              </button>
            ))}
          </div>
        </div>
        {!models.length ? (
          <p className="muted">
            Nothing recorded in this period. Every reply adds its token counts
            here. Prompts and replies are never part of this record.
          </p>
        ) : (
          <>
            <div className="tiles">
              {tile("Requests", count(sum.requests))}
              {tile(
                "Input tokens",
                sum.input == null ? "—" : short(sum.input),
                !!sum.input &&
                  sum.cached != null &&
                  percent(sum.cached / sum.input) + " from cache",
              )}
              {tile(
                "Output tokens",
                sum.output == null ? "—" : short(sum.output),
                !!sum.reasoning && short(sum.reasoning) + " reasoning",
              )}
              {sum.cost != null &&
                tile("Cost", money(sum.cost), "Estimated by the CLI")}
            </div>
            {report.days > 1 && <Chart report={report} days={report.days} />}
            <section>
              <h2>By model</h2>
              <div className="wide">
                <table>
                  <thead>
                    <tr>
                      {["Model", "Requests", "Input", "Cached", "Output"].map(
                        (x) => (
                          <th scope="col" key={x}>
                            {x}
                          </th>
                        ),
                      )}
                      {sum.cost != null && <th scope="col">Cost</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {models.map((r) => (
                      <tr key={r.provider + r.model}>
                        <th scope="row">
                          <i className={"swatch c-" + series(r)} />
                          {r.model || "Account default"}
                          <small>{label(r.provider)}</small>
                        </th>
                        <td>{count(r.requests)}</td>
                        <td>{count(r.input)}</td>
                        <td>{count(r.cached)}</td>
                        <td>{count(r.output)}</td>
                        {sum.cost != null && (
                          <td>{r.cost == null ? "—" : money(r.cost)}</td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          </>
        )}
        {!!(limits.length + notes.length) && (
          <section>
            <h2>Plan limits</h2>
            {limits.map((l) => (
              <div className="limit" key={l.provider + l.kind}>
                <span>
                  {label(l.provider)} · {l.kind}
                </span>
                <div className="bar" aria-hidden="true">
                  {!!l.used && (
                    <i
                      className={
                        l.status === "allowed" ? "c-" + l.provider : "c-warning"
                      }
                      style={{ width: Math.min(1, l.used) * 100 + "%" }}
                    />
                  )}
                </div>
                <small>
                  {[
                    l.used != null && percent(l.used) + " used",
                    (l.status !== "allowed" || l.used == null) &&
                      (states[l.status] || l.status),
                    l.resets && "resets " + moment(l.resets * 1000),
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </small>
              </div>
            ))}
            <div role="status">
              {notes.map((x) => (
                <p className="muted" key={x}>
                  {x}
                </p>
              ))}
            </div>
          </section>
        )}
        <p className="muted">
          Counts come from each provider's own reports. Input includes cached
          tokens. A dash means the provider reported nothing. Only counts,
          limits and times are stored, on this PC.
        </p>
        <div className="line actions">
          <button className="soft" onClick={() => save("csv")}>
            <Download />
            Export CSV
          </button>
          <button className="soft" onClick={() => save("json")}>
            <Download />
            Export JSON
          </button>
          <button className="red" onClick={() => ask(true)}>
            <Trash2 />
            Delete records…
          </button>
        </div>
      </div>
      {asking && (
        <UsageDialog
          busy={busy}
          close={() => ask(false)}
          done={(warning) => {
            ask(false);
            refresh(version + 1);
            notify(warning || "Usage records deleted");
          }}
        />
      )}
    </div>
  );
}
