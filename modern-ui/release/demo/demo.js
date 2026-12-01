"use strict";

// All names, addresses, samples and event times are fixtures shipped with the demo.
const minute = 60_000;
const end = Date.UTC(2026, 10, 24, 14, 45);
const startChange = Date.UTC(2026, 10, 24, 14, 8);
const startLoss = startChange + 2 * minute;
const recovery = startLoss + 13 * minute;
const gateway = ["192.0.2.1", "Branch gateway"];
const edge = ["198.51.100.8", "Example transit"];
const original = ["198.51.100.14", "Original upstream"];
const alternate = ["203.0.113.18", "Alternate upstream"];
const targets = {
    dns: { name: "DNS resolver", address: "192.0.2.53", base: 13, swing: 2.1, incident: true },
    gateway: { name: "Branch gateway", address: gateway[0], base: 2.4, swing: .8 },
    web: { name: "Web endpoint", address: "203.0.113.80", base: 27, swing: 4.1 },
};
const rangeHours = [1, 6, 24];
const params = new URLSearchParams(location.search);
const key = Object.hasOwn(targets, params.get("target")) ? params.get("target") : "dns";
const target = targets[key];
const requested = Number(params.get("range"));
let hours = rangeHours.includes(requested) ? requested : 1;
let comparing = target.incident && location.hash === "#route-change";
let rows = [];

const date = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const clock = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "UTC" });
const stamp = (at) => clock.format(at);
const $ = (id) => document.getElementById(id);
const canvas = $("graph");

function node(tag, value, className) {
    const element = document.createElement(tag);
    element.textContent = value;
    if (className) element.className = className;
    return element;
}

function sample(index) {
    const at = end - (1440 - index) * minute;
    const noise = (Math.sin(index * 1.37) + Math.cos(index * .43) * .65 + Math.sin(index * .09) * .95) / 2.6;
    const impaired = target.incident && at >= startChange && at < recovery;
    const spike = impaired ? 21 + Math.abs(Math.sin(index * 2.54)) * 22 : 0;
    const loss = impaired && at >= startLoss ? 5 + (index * 17 % 5) * 5 : 0;
    return { at, latency: Number((target.base + target.swing * noise + spike).toFixed(1)), loss };
}
const samples = Array.from({ length: 1441 }, (_, index) => sample(index));

function chart() {
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (!width || !height) return;
    const density = Math.min(devicePixelRatio || 1, 2);
    canvas.width = Math.round(width * density);
    canvas.height = Math.round(height * density);
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.scale(density, density);
    const left = 34;
    const right = width - 31;
    const top = 10;
    const bottom = height - 27;
    const from = rows[0].at;
    const maxLatency = Math.max(10, Math.ceil(Math.max(...rows.map(({ latency }) => latency)) / 20) * 20);
    const lossScale = 40;
    const x = (at) => left + (right - left) * (at - from) / (end - from);
    const y = (value, max) => bottom - (bottom - top) * value / max;
    ctx.font = "13px system-ui";
    ctx.textBaseline = "middle";

    if (target.incident) {
        ctx.fillStyle = "#fff1df";
        ctx.fillRect(x(startChange), top, Math.max(3, x(recovery) - x(startChange)), bottom - top);
    }
    for (let tick = 0; tick <= 4; tick++) {
        const lineY = y(tick, 4);
        ctx.strokeStyle = "#dce3ee";
        ctx.beginPath();
        ctx.moveTo(left, lineY);
        ctx.lineTo(right, lineY);
        ctx.stroke();
        ctx.fillStyle = "#526078";
        ctx.textAlign = "right";
        ctx.fillText(Number((maxLatency * tick / 4).toFixed(1)), left - 6, lineY);
        ctx.textAlign = "left";
        if (tick > 0) ctx.fillText(lossScale * tick / 4, right + 6, lineY);
    }
    const columns = width > 410 ? 4 : 2;
    ctx.textAlign = "center";
    for (let tick = 0; tick <= columns; tick++) {
        const at = from + (end - from) * tick / columns;
        ctx.fillText(stamp(at), x(at), bottom + 16);
    }

    function path(field, scale) {
        ctx.beginPath();
        rows.forEach((row, index) => {
            if (index === 0) ctx.moveTo(x(row.at), y(row[field], scale));
            else ctx.lineTo(x(row.at), y(row[field], scale));
        });
    }
    path("latency", maxLatency);
    ctx.lineTo(right, bottom);
    ctx.lineTo(left, bottom);
    ctx.closePath();
    const gradient = ctx.createLinearGradient(0, top, 0, bottom);
    gradient.addColorStop(0, "#b9cdf9");
    gradient.addColorStop(1, "#eff4fe");
    ctx.fillStyle = gradient;
    ctx.fill();
    path("latency", maxLatency);
    ctx.strokeStyle = "#2355c7";
    ctx.lineWidth = 2;
    ctx.stroke();
    if (target.incident) {
        path("loss", lossScale);
        ctx.strokeStyle = "#a54d10";
        ctx.setLineDash([4, 3]);
        ctx.stroke();
    }
}

function renderRange(announce = false) {
    rows = samples.slice(-hours * 60 - 1);
    const loss = Math.max(...rows.map((row) => row.loss));
    const latencies = rows.map((row) => row.latency);
    $("latest-latency").textContent = rows.at(-1).latency + " ms";
    $("peak-loss").textContent = loss + "%";
    $("coverage").textContent = rows.length + " of " + rows.length;
    const from = rows[0].at;
    const fromDay = date.format(from);
    const endDay = date.format(end);
    $("range-summary").textContent = fromDay === endDay
        ? fromDay + ", " + stamp(from) + "–" + stamp(end) + " UTC"
        : fromDay + ", " + stamp(from) + " to " + endDay + ", " + stamp(end) + " UTC";
    $("chart-description").textContent = "Median latency ranged from " + Math.min(...latencies) + " to " +
        Math.max(...latencies) + " ms. Peak packet loss was " + loss + "%." +
        (target.incident ? " The shaded period marks the route change and recovery." : "");
    const peak = rows.find((row) => row.loss === loss);
    const latest = rows.slice(-6).reverse();
    const shown = loss > 0 && !latest.includes(peak) ? [peak, ...latest] : latest;
    $("sample-rows").replaceChildren(...shown.map((row) => {
        const line = document.createElement("tr");
        line.append(node("td", stamp(row.at)), node("td", row.latency.toFixed(1)), node("td", row.loss));
        return line;
    }));
    for (const button of document.querySelectorAll("[data-range]")) {
        button.setAttribute("aria-pressed", String(Number(button.dataset.range) === hours));
    }
    if (announce) $("updates").textContent = hours + (hours === 1 ? " hour" : " hours") +
        " selected. " + $("chart-description").textContent;
    chart();
}

function renderIncident() {
    if (!target.incident) {
        $("incident-content").append(node("p", "This target has no incidents in the demo dataset."));
        return;
    }
    const list = document.createElement("ol");
    for (const [at, name] of [[startChange, "Upstream route changed"], [startLoss, "Packet-loss alert triggered"],
        [recovery, "Packet loss recovered"]]) {
        const item = document.createElement("li");
        const time = node("time", stamp(at) + " UTC");
        time.dateTime = new Date(at).toISOString();
        item.append(time, node("strong", name));
        list.append(item);
    }
    const link = node("a", "Inspect the changed hop");
    link.href = "#route-change";
    link.addEventListener("click", (event) => {
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        if (location.hash !== link.hash) window.history.pushState(null, "", link.hash);
        comparing = true;
        renderRoutes();
        $("route-title").focus();
    });
    $("incident-content").append(list, link);
}

function renderRoutes() {
    const destination = [target.address, target.name];
    const latest = key === "gateway" ? [gateway] : [gateway, edge, target.incident ? alternate : original, destination];
    $("route-description").textContent = target.incident
        ? "Hop 3 switched upstream at " + stamp(startChange) + " UTC."
        : "The route stayed stable in the available checks.";
    const compare = $("compare-route");
    compare.hidden = !target.incident;
    compare.setAttribute("aria-expanded", String(Boolean(comparing)));
    compare.textContent = comparing ? "Show latest route" : "Compare routes";
    $("before-heading").hidden = !comparing;
    $("route-caption").textContent = comparing ? "Before " + stamp(startChange) + " UTC and latest trace at " + stamp(end) + " UTC"
        : "Latest trace at " + stamp(end) + " UTC";
    $("route-rows").replaceChildren(...latest.map((hop, index) => {
        const changed = comparing && index === 2;
        const row = document.createElement("tr");
        row.classList.toggle("changed", Boolean(changed));
        const number = node("th", index + 1);
        number.scope = "row";
        row.append(number);
        for (const [address, name] of comparing ? [changed ? original : hop, hop] : [hop]) {
            const cell = node("td", address);
            cell.append(node("span", name, "hop-label"));
            row.append(cell);
        }
        if (changed) row.lastElementChild.append(node("span", "Changed hop", "change-label"));
        return row;
    }));
}

for (const link of document.querySelectorAll("[data-target]")) {
    if (link.dataset.target === key) link.setAttribute("aria-current", "page");
}
$("target-name").textContent = target.name;
$("target-address").textContent = target.address + " · Example target";
$("target-status").textContent = target.incident ? "Recovered" : "Healthy";
document.title = target.name + " · SmokePing Modern demo";
for (const button of document.querySelectorAll("[data-range]")) {
    button.addEventListener("click", () => {
        hours = Number(button.dataset.range);
        params.set("range", hours);
        window.history.replaceState(null, "", "?" + params + location.hash);
        renderRange(true);
    });
}
$("compare-route").addEventListener("click", () => {
    comparing = !comparing;
    renderRoutes();
});
window.addEventListener("hashchange", () => {
    comparing = target.incident && location.hash === "#route-change";
    renderRoutes();
});
renderIncident();
renderRoutes();
$("measurements").hidden = false;
renderRange();
new ResizeObserver(chart).observe(canvas);
if (comparing) $("route-change").scrollIntoView();
