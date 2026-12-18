import { tide } from "./relay.js";
import { plot, type Dial } from "./transform.js";
import type { Relay } from "./session.js";

// Host-owned illustrations. Interpolate only numbers from the checked model and fixed strings.
export function rosette(dial: Dial) {
  const ink = "#103c3b";
  const red = "#db4625";
  const paths = plot(dial).map((path, index) => {
    const points = path.map(([x, y]) => `${x.toFixed(2)},${y.toFixed(2)}`).join(" ");
    return `<polygon stroke="${index < 17 ? ink : red}" points="${points}"/>`;
  });
  const ticks = Array.from({ length: 120 }, (_, i) =>
    `<path transform="rotate(${i * 3})" d="M0 -115v${i % 10 === 0 ? 4 : 1.4}"/>`);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-123 -123 246 246" width="984" height="984" role="img" aria-label="Rosette with ${dial.lobes} lobes and twist ${dial.twist}">
    <rect x="-123" y="-123" width="246" height="246" fill="#fcf7e6"/>
    <g fill="none" stroke="${ink}" stroke-width=".35">
      <circle r="117"/><circle r="110" stroke-dasharray=".2 1.6" stroke-linecap="round"/>
      ${ticks.join("")}
      <path d="M-5 0H5 M0 -5V5"/><circle r="2.5" stroke="${red}"/>
      ${paths.join("")}
    </g>
  </svg>`;
}

export function charts({ hour, log, stream }: Relay) {
  const x = (i: number) => 38 + 40 * i;
  const y = (cm: number) => 137 - cm * .46;
  const grid = tide.map((_, i) => `<path d="M${x(i)} 45V137"/>`).join("");
  const axis = tide.map((_, i) => i % 2 === 0 ? `<text x="${x(i)}" y="157">${String(i).padStart(2, "0")}</text>` : "").join("");
  const source = tide.map((cm, i) => `${x(i)},${y(cm)}`).join(" ");
  const tracks = (["north", "south"] as const).map((key, index) => {
    const recorder = stream?.[key];
    const color = index ? "#ff9568" : "#a7e1cd";
    const title = index ? "South" : "North";
    const hits = log.filter(entry => entry[key]);
    const points = hits.map(entry => `${x(entry.hour)},${y(entry.cm)}`).join(" ");
    const marks = log.map(entry => entry[key]
      ? `<circle cx="${x(entry.hour)}" cy="${y(entry.cm)}" r="4" fill="${color}"/>`
      : `<path transform="translate(${x(entry.hour)} ${y(entry.cm)})" d="M-5 -5L5 5M5 -5L-5 5" stroke="${color}" stroke-width="3"/>`);
    return `<g transform="translate(0 ${index * 171})">
      <text x="26" y="27" font-weight="700" font-size="20">${title}</text>
      <text x="485" y="27" text-anchor="end" fill="${color}">${!recorder ? "No grant" : recorder.listening ? "Live" : "Revoked"} · ${recorder?.total ?? 0} received</text>
      <g fill="none" stroke="#48726e" stroke-width=".8">${grid}<path d="M38 45H478M38 91H478M38 137H478"/></g>
      <path d="M${x(hour)} 39V140" stroke="#fcf7e6" stroke-width="1.5"/>
      <polyline points="${source}" fill="none" stroke="#abbbb1" stroke-width="1.5" stroke-dasharray="4 5"/>
      ${hits.length ? `<polygon points="38,137 ${points} ${x(hits.at(-1)!.hour)},137" fill="${color}" opacity=".16"/>
      <polyline points="${points}" fill="none" stroke="${color}" stroke-width="3"/>` : ""}
      ${marks.join("")}
      <g text-anchor="middle" fill="#d1ddd1">${axis}<text x="18" y="52">200</text><text x="18" y="96">cm</text><text x="18" y="140">0</text></g>
    </g>`;
  });
  const summary = stream
    ? `North: ${stream.north.total} received. South: ${stream.south.total} received, ${stream.south.listening ? "live" : "revoked"}. ${log.filter(entry => !entry.south).length} denied on this pass.`
    : "Neither station has a grant. No readings sent.";
  return `<svg viewBox="0 0 516 342" role="img" aria-label="Hourly deliveries. ${summary}" fill="#fcf7e6" font-size="16">
    ${tracks.join("")}
  </svg>`;
}
