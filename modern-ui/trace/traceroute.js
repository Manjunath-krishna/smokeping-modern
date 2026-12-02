function mountTraceHistory(viewSignal, openTrace = true) {
    const main = document.querySelector(".main");
    const params = new URLSearchParams(location.search.slice(1).replaceAll(";", "&"));
    const target = params.get("target");
    const incidentCheck = params.get("change");
    if (!main || !target || target.startsWith("_") || main.querySelector("#traceroute-history")) return;

    function element(tag, text = "", className = "") {
        const node = document.createElement(tag);
        node.textContent = text;
        node.className = className;
        return node;
    }

    const panel = element("details", "", "trace-panel");
    panel.id = "traceroute-history";
    const summary = element("summary", "Latest traceroute");
    const configuredTarget = main.querySelector("[data-trace-ready]")?.dataset.traceTarget || target;
    const latest = element("section", "", "trace-latest");
    latest.setAttribute("aria-label", "Latest traceroute");
    latest.hidden = true;
    const body = element("div", "", "trace-body");
    const controls = element("div", "", "trace-controls");
    const collector = element("p", "", "trace-muted");
    const status = element("p", "", "trace-muted");
    status.setAttribute("role", "status");
    const comparison = element("section", "", "trace-comparison");
    comparison.hidden = !incidentCheck;
    const history = element("div", "", "trace-history");
    const sources = element("p", "", "trace-muted trace-sources");
    const endpoint = new URL("trace-history.cgi", location.href);
    endpoint.searchParams.set("target", target);
    const statusText = {
        reached: "Reached destination",
        partial: "Destination did not reply",
        failed: "Trace failed",
    };
    const timestampOptions = {
        year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
        second: "2-digit", timeZoneName: "shortOffset",
    };
    let dateFormat = new Intl.DateTimeFormat(undefined, timestampOptions);
    let rangeFormat = new Intl.DateTimeFormat(undefined, { ...timestampOptions, second: undefined });
    const timeLabel = (at) => dateFormat.format(new Date(at * 1000));
    function historyPeriod(start, end) {
        const first = new Date(start * 1000);
        if (start === end) return rangeFormat.format(first);
        const last = new Date(end * 1000);
        const zone = date => rangeFormat.formatToParts(date).find(part => part.type === "timeZoneName")?.value;
        const lastZone = zone(last);
        if (zone(first) !== lastZone) return `${rangeFormat.format(first)} – ${rangeFormat.format(last)}`;
        const parts = rangeFormat.formatRangeToParts(first, last);
        const range = parts.map(part => part.value).join("");
        return parts.some(part => part.type === "timeZoneName") ? range : `${range} ${lastZone}`;
    }
    function outcome(check) {
        if (check.status === "partial" && check.destination && check.hops.includes(check.destination)) {
            return "Destination returned an error";
        }
        return statusText[check.status] ?? "Result unavailable";
    }
    let checks = [];
    let networks = {};
    let networkSources = {};
    let exchanges = {};
    let ownNetwork = new Set();
    let cursor = null;
    const entries = new Map();
    let pendingPoll;
    let busy = false;
    let displayedLatest = "";

    function button(text, action) {
        const node = element("button", text, "dashboard-action");
        node.type = "button";
        node.addEventListener("click", action);
        return node;
    }

    const run = button("Run traceroute", () => load("POST"));
    run.hidden = true;
    window.SmokePingAccess?.then((role) => {
        run.hidden = role !== "operator";
    });
    const refresh = button("Refresh history", () => load());
    const older = button("Load older checks", () => load("GET", cursor));
    older.hidden = true;
    controls.append(run, refresh);
    body.append(comparison, latest, controls, status, history, older, collector, sources);
    panel.append(summary, body);
    main.append(panel);

    let displayedComparison = "";
    function showIncidentComparison(result) {
        const key = JSON.stringify([result, result?.positions.map(position =>
            [result.previous, result.current].map(check => {
                const ip = check.hops[position - 1];
                return [networks[ip], networkSources[ip], exchanges[ip], ownNetwork.has(ip)];
            }))]);
        if (displayedComparison === key) return;
        const first = !displayedComparison;
        displayedComparison = key;
        const title = element("h3", "Route comparison");
        title.tabIndex = -1;
        comparison.replaceChildren(title);
        if (!result) {
            comparison.append(element("p", "This route comparison is no longer available in the retained history."));
            return;
        }
        const { previous, current, positions } = result;
        if (previous.destination && current.destination && previous.destination !== current.destination) {
            comparison.append(element("p", `Destination IP changed from ${previous.destination} to ${current.destination}.`, "trace-changed"));
        } else {
            comparison.append(element("p", `Destination IP · ${previous.destination ?? "Unknown"} → ${current.destination ?? "Unknown"}`, "trace-muted"));
        }
        for (const [label, check] of [["Earlier", previous], ["Later", current]]) {
            const end = check.hops.length;
            const lastReply = check.hops.findLastIndex(Boolean) + 1;
            if (check.status === "reached" && check.destination && check.hops[end - 1] === check.destination) {
                comparison.append(element("p", `${label} trace reached the destination at hop ${end}.`, "trace-muted"));
            } else if (end > lastReply) {
                const range = lastReply + 1 === end ? `Hop ${end}` : `Hops ${lastReply + 1}–${end}`;
                comparison.append(element("p", `${label} trace: ${range} gave no reply.`, "trace-muted"));
            }
        }
        if (result.measurements) {
            const { before, after } = result.measurements;
            const metrics = element("table");
            metrics.createCaption().textContent = "End-to-end probe measurements";
            const header = metrics.createTHead().insertRow();
            for (const label of ["Metric", "10 min before earlier trace", "10 min after later trace", "Change"]) {
                const cell = element("th", label);
                cell.scope = "col";
                header.append(cell);
            }
            const body = metrics.createTBody();
            const format = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 3 });
            for (const [label, key, count, unit, deltaUnit] of [
                ["Average median RTT", "latency_ms", "latency_intervals", " ms", " ms"],
                ["Average packet loss", "loss_percent", "loss_intervals", "%", " pp"],
            ]) {
                const row = body.insertRow();
                const head = element("th", label);
                head.scope = "row";
                row.append(head);
                for (const period of [before, after]) {
                    const cell = row.insertCell();
                    cell.textContent = period[key] == null ? "No samples" : format.format(period[key]) + unit;
                    if (period.samples) cell.append(element("small", `${period[count]} of ${period.samples} intervals`, "trace-prefix"));
                }
                const delta = before[key] == null || after[key] == null ? null : after[key] - before[key];
                row.insertCell().textContent = delta == null ? "Unavailable" : (delta > 0 ? "+" : "") + format.format(delta) + deltaUnit;
            }
            const block = element("div", "", "trace-table trace-hop-scroll");
            block.tabIndex = 0;
            block.append(metrics);
            comparison.append(block);
            if (Date.now() < after.end * 1000) comparison.append(element("p", "The after window is still collecting samples.", "trace-muted"));
        }
        const table = element("table");
        table.createCaption().textContent = `Changed hops from ${timeLabel(previous.at)} to ${timeLabel(current.at)}`;
        const headers = table.createTHead().insertRow();
        for (const label of ["Hop", "Before change", "After change"]) {
            const cell = element("th", label);
            cell.scope = "col";
            headers.append(cell);
        }
        const rows = table.createTBody();
        function hop(cell, check, position) {
            const address = check.hops[position - 1];
            cell.textContent = address ?? (position > check.hops.length ? "No hop recorded" : "No reply");
            if (!address) return;
            if (check.status === "reached" && address === check.destination && position === check.hops.length) {
                cell.append(element("small", "Destination", "trace-prefix"));
            }
            const network = element("div");
            const exchange = element("div");
            identifyHop(network, exchange, address);
            cell.append(network, exchange);
        }
        for (const position of positions) {
            const row = rows.insertRow();
            const head = element("th", String(position));
            head.scope = "row";
            row.append(head);
            hop(row.insertCell(), previous, position);
            hop(row.insertCell(), current, position);
        }
        const viewport = element("div", "", "trace-table trace-hop-scroll");
        viewport.tabIndex = 0;
        viewport.setAttribute("role", "region");
        viewport.setAttribute("aria-label", "Changed hops comparison");
        viewport.append(table);
        comparison.append(viewport);
        if (first && location.hash === "#traceroute-history" && [document.body, main].includes(document.activeElement)) {
            title.focus({ preventScroll: true });
            title.scrollIntoView({ block: "start" });
        }
    }

    function identifyHop(network, exchange, address) {
        const ix = exchanges[address];
        const source = networkSources[address];
        const label = networks[address];
        if (ix && source !== "PeeringDB interface") {
            network.textContent = "Participant unverified";
            if (label && source) network.append(element("small", `${source} prefix: ${label}`, "trace-prefix"));
        } else {
            network.textContent = address ? label ?? "Unknown network" : "—";
            if (source) network.append(element("small", source, "trace-prefix"));
        }
        if (ownNetwork.has(address)) network.append(element("span", "Your network", "trace-network-tag"));
        if (ix && Number.isInteger(ix.id)) {
            const label = element("a", ix.name);
            label.href = `https://www.peeringdb.com/ix/${ix.id}`;
            exchange.append("Exchange · ", label);
            if (ix.prefix) exchange.append(element("small", ix.prefix, "trace-prefix"));
        }
    }

    function showHops(inspection, check, isLatest) {
        inspection.replaceChildren();
        if (!check) return;
        const time = element("time", timeLabel(check.at));
        time.dateTime = new Date(check.at * 1000).toISOString();
        const heading = element("div", "", "trace-check-meta");
        const graphLink = element("a", "View graph around this check");
        const range = new URL("/smokeping/smokeping.cgi", location.origin);
        range.search = new URLSearchParams({ target, displaymode: "n", check_at: check.at, start: check.at - 900, end: check.at + 900 });
        graphLink.href = range;
        if (isLatest) heading.append(time);
        heading.append(graphLink);
        const result = element("h3", outcome(check), "trace-outcome");
        result.dataset.status = check.status;
        const facts = element("p", "", "trace-facts");
        const count = check.hops.length;
        if (count) facts.append(element("span", `${count} ${count === 1 ? "hop" : "hops"}${check.status === "reached" ? "" : " probed"}`));
        const destinationHop = check.destination ? check.hops.lastIndexOf(check.destination) : -1;
        const destinationRTT = check.timings[destinationHop];
        if (Number.isFinite(destinationRTT)) {
            const rtt = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 3 }).format(destinationRTT);
            const label = check.status === "reached" ? "destination RTT" : "error reply RTT";
            facts.append(element("span", `${rtt} ms ${label}`));
        } else if (check.status !== "failed") {
            facts.append(element("span", "Destination RTT unavailable"));
        }
        inspection.append(result, facts, heading);
        if (!check.hops.length) {
            inspection.append(element("p", "No hop data was recorded for this check."));
            return;
        }

        const table = element("table", "", "trace-hops");
        table.setAttribute("aria-label", "Traceroute hops");
        const header = table.createTHead().insertRow();
        for (const label of ["Hop", "IP address and network", "RTT"]) {
            const cell = element("th", label);
            cell.scope = "col";
            header.append(cell);
        }
        const rows = table.createTBody();
        const hopRows = [];
        check.hops.forEach((address, index) => {
            const row = document.createElement("tr");
            hopRows.push(row);
            const timing = check.timings[index];
            const number = element("th", String(index + 1));
            number.scope = "row";
            row.append(number);
            const ip = row.insertCell();
            ip.append(element("span", address ?? "No reply at hop", "trace-address"));
            if (address) {
                if (address === check.destination && index === destinationHop) {
                    ip.append(element("small", `Configured target · ${configuredTarget}`, "trace-target-label"));
                }
                const network = element("div", "", "trace-hop-network");
                const exchange = element("div", "", "trace-hop-exchange");
                identifyHop(network, exchange, address);
                ip.append(network);
                if (exchange.hasChildNodes()) ip.append(exchange);
            }
            row.insertCell().textContent = timing == null ? "—" : `${timing} ms`;
        });
        for (let index = 0; index < hopRows.length;) {
            let end = index + 1;
            while (check.hops[index] == null && end < hopRows.length && check.hops[end] == null) end++;
            const section = hopRows.slice(index, end);
            if (section.length > 1) {
                const row = rows.insertRow();
                const cell = row.insertCell();
                cell.colSpan = 3;
                const toggle = button(`No reply at hops ${index + 1}–${end}`, () => {
                    const expanded = toggle.getAttribute("aria-expanded") === "true";
                    toggle.setAttribute("aria-expanded", String(!expanded));
                    for (const hop of section) hop.hidden = expanded;
                });
                toggle.setAttribute("aria-expanded", "false");
                cell.append(toggle);
                for (const hop of section) hop.hidden = true;
            }
            rows.append(...section);
            index = end;
        }
        inspection.append(table);
        if (check.hops.includes(null)) {
            inspection.append(element("p", "A router can forward traffic without replying. See the latency and packet loss graph for end-to-end measurements.", "trace-muted"));
        }
    }

    function showSources(payload) {
        sources.replaceChildren();
        if (payload.peeringdb_updated) {
            const pdb = element("a", "PeeringDB");
            pdb.href = "https://www.peeringdb.com/";
            sources.append("Exchange data: ", pdb);
        }
        if (payload.asn_source) {
            if (sources.childNodes.length) sources.append(" · ");
            if (payload.asn_source === "DB-IP") {
                const dbip = element("a", "IP Geolocation by DB-IP");
                dbip.href = "https://db-ip.com/";
                sources.append(dbip);
            } else {
                sources.append("ASN data: ", payload.asn_source);
            }
        }
    }

    function changedHops(check, previous) {
        const positions = [];
        for (let index = 0; index < Math.max(check.hops.length, previous.hops.length); index++) {
            if ((check.hops[index] ?? null) !== (previous.hops[index] ?? null)) positions.push(index + 1);
        }
        return positions;
    }

    const timeline = element("ol", "", "trace-timeline");
    const waiting = element("p", "Loading traceroute history…");
    let loaded = false;
    const historyTitle = element("h3", "Route history");
    historyTitle.hidden = true;
    history.append(historyTitle, waiting, timeline);

    function checkEntry(check) {
        if (entries.has(check.id)) return entries.get(check.id);
        const entry = element("details", "", "trace-check-entry");
        const summary = element("summary", timeLabel(check.at));
        const inspection = element("div", "", "trace-inspection");
        entry.append(summary, inspection);
        entry.addEventListener("toggle", () => {
            if (!entry.open) return;
            showHops(inspection, check, false);
        });
        entries.set(check.id, entry);
        return entry;
    }

    function render() {
        latest.hidden = !checks.length;
        historyTitle.hidden = !checks.length;
        if (checks.length) {
            const newest = checks[0];
            const key = JSON.stringify([newest, timeLabel(newest.at), newest.hops.map(ip =>
                [networks[ip], networkSources[ip], exchanges[ip], ownNetwork.has(ip)])]);
            if (displayedLatest !== key) {
                showHops(latest, newest, true);
                displayedLatest = key;
            }
        }
        const groups = [];
        for (const check of checks) {
            const group = groups.at(-1);
            if (check.route_id != null && group?.[0].route_id === check.route_id && group[0].status === check.status) {
                group.push(check);
            } else {
                groups.push([check]);
            }
        }
        const focused = timeline.contains(document.activeElement) ? document.activeElement : null;
        const existing = new Map([...timeline.children].map((row) => [row.dataset.oldest, row]));
        groups.forEach((group, index) => {
            const check = group[0];
            const key = String(group.at(-1).id);
            const previous = groups.slice(index + 1).find(([other]) => other.route_id != null)?.[0];
            const compared = previous && check.route_id != null;
            const positions = compared ? changedHops(check, previous) : [];
            let row = existing.get(key);
            if (!row) {
                row = group.map((item) => entries.get(item.id)?.closest(".trace-route-group")?.parentElement)
                    .find((candidate) => candidate && existing.has(candidate.dataset.oldest));
            }
            if (row) existing.delete(row.dataset.oldest);
            else {
                row = element("li");
                const details = element("details", "", "trace-route-group");
                details.append(element("summary"), element("div", "", "trace-route-checks"));
                row.append(details);
            }
            row.dataset.oldest = key;
            const firstCheck = group.at(-1);
            const period = historyPeriod(firstCheck.at, check.at);
            const title = group.length > 1 ? ["Same observed route", `${group.length} checks`] : [];
            if (group.length === 1 || check.status !== "reached") title.push(outcome(check));
            title.push(period);
            const summary = row.querySelector(".trace-route-group > summary");
            const text = title.join(" · ");
            if (summary.textContent !== text) summary.textContent = text;
            const list = row.querySelector(".trace-route-checks");
            group.forEach((item, position) => {
                const entry = checkEntry(item);
                if (list.children[position] !== entry) list.insertBefore(entry, list.children[position] || null);
            });
            let change = row.querySelector(".trace-change-summary");
            const destinationChanged = previous?.destination && check.destination && previous.destination !== check.destination;
            if (compared && (positions.length || destinationChanged)) {
                const url = new URL(location.href);
                url.search = new URLSearchParams({ target, change: firstCheck.id, route_at: firstCheck.at, displaymode: "n",
                    start: previous.at - 600, end: firstCheck.at + 600 });
                url.hash = "traceroute-history";
                if (change?.querySelector("a").href !== url.href) {
                    change?.remove();
                    change = element("div", "", "trace-change-summary");
                    change.append(element("strong", "Observed route change"));
                    const reply = (trace, pos) => trace.hops[pos - 1] ?? (pos > trace.hops.length ? "No hop recorded" : "No reply");
                    for (const pos of positions.slice(0, 2)) {
                        change.append(element("div", `Hop ${pos} · ${reply(previous, pos)} → ${reply(check, pos)}`));
                    }
                    if (positions.length > 2) change.append(element("div", `${positions.length - 2} more changed hops`));
                    if (destinationChanged) change.append(element("div", `Destination · ${previous.destination} → ${check.destination}`));
                    const compare = element("a", "Compare route and measurements", "trace-compare-link");
                    compare.href = url;
                    change.append(compare);
                    row.append(change);
                }
            } else {
                change?.remove();
            }
            if (timeline.children[index] !== row) timeline.insertBefore(row, timeline.children[index] || null);
        });
        for (const row of existing.values()) row.remove();
        const retained = new Set(checks.map(({ id }) => id));
        for (const id of entries.keys()) {
            if (!retained.has(id)) {
                entries.get(id).remove();
                entries.delete(id);
            }
        }
        if (focused?.isConnected && document.activeElement !== focused) focused.focus({ preventScroll: true });
        if (loaded) waiting.textContent = "Waiting for the first traceroute.";
        waiting.hidden = checks.length > 0;
        older.hidden = cursor == null;
    }

    async function load(method = "GET", before, polling = false, signal) {
        if (busy || viewSignal.aborted) return;
        busy = true;
        const fromOlder = Boolean(before) && document.activeElement === older;
        if (!signal) run.disabled = refresh.disabled = older.disabled = true;
        const url = new URL(endpoint);
        if (before) url.searchParams.set("before", before);
        if (incidentCheck && method === "GET" && !before) url.searchParams.set("change", incidentCheck);
        const headers = method === "POST" ? { "X-SmokePing-Trace": "request" } : {};
        try {
            const response = await fetch(url, { method, headers, signal: signal ?? viewSignal });
            const payload = await response.json();
            if (signal?.aborted || viewSignal.aborted) return;
            if (!response.ok) throw new Error(payload.error || "Could not load traceroute history.");
            loaded = true;
            if (payload.timezone) {
                try {
                    dateFormat = new Intl.DateTimeFormat(undefined, { ...timestampOptions, timeZone: payload.timezone });
                    rangeFormat = new Intl.DateTimeFormat(undefined, { ...timestampOptions, second: undefined, timeZone: payload.timezone });
                } catch (error) {
                    if (!(error instanceof RangeError)) throw error;
                }
            }
            collector.textContent = `Collector: ${payload.collector}`;
            if (!signal || !sources.contains(document.activeElement)) showSources(payload);
            if (before || signal) {
                const merged = new Map(checks.map((check) => [check.id, check]));
                for (const check of payload.checks) merged.set(check.id, check);
                const overlap = payload.checks.some((check) => checks.some(({ id }) => id === check.id));
                const retainCursor = signal && overlap && checks.length;
                checks = [...merged.values()].sort((first, second) => second.id - first.id);
                if (!retainCursor) cursor = payload.next;
                Object.assign(networks, payload.networks);
                Object.assign(networkSources, payload.network_sources);
                Object.assign(exchanges, payload.exchanges);
                for (const address of payload.own_network ?? []) ownNetwork.add(address);
            } else if (!polling || !payload.queued) {
                checks = payload.checks;
                networks = payload.networks ?? {};
                networkSources = payload.network_sources ?? {};
                exchanges = payload.exchanges ?? {};
                ownNetwork = new Set(payload.own_network ?? []);
                cursor = payload.next;
            }
            if ("comparison" in payload && (!comparison.contains(document.activeElement) || document.activeElement.tagName === "H3")) {
                showIncidentComparison(payload.comparison);
            }
            status.textContent = payload.queued ? "Traceroute queued or running…"
                : method === "POST" ? "A traceroute was just recorded." : "";
            render();
            if (fromOlder && payload.checks.length) {
                const entry = entries.get(payload.checks[0].id);
                const group = entry.closest(".trace-route-group");
                (group.open ? entry : group).querySelector("summary").focus();
            }
            if (signal) return;
            clearTimeout(pendingPoll);
            if (payload.queued && panel.open && !document.hidden) pendingPoll = setTimeout(() => load("GET", null, true), 3000);
        } catch (error) {
            if (!signal && !viewSignal.aborted && !loaded) waiting.hidden = true;
            if (!signal && !viewSignal.aborted) status.textContent = error instanceof SyntaxError ? "Traceroute history is unavailable." : error.message;
        } finally {
            busy = false;
            run.disabled = refresh.disabled = older.disabled = false;
        }
    }

    viewSignal.addEventListener("abort", () => clearTimeout(pendingPoll), { once: true });
    document.addEventListener("visibilitychange", () => {
        clearTimeout(pendingPoll);
        if (!document.hidden && panel.open) load();
    }, { signal: viewSignal });
    panel.addEventListener("toggle", () => {
        if (panel.open) load();
        else clearTimeout(pendingPoll);
    });
    document.addEventListener("smokeping-refresh", (event) => {
        if (panel.open) event.detail.waitUntil(load("GET", null, false, event.detail.signal));
    }, { signal: viewSignal });
    if (openTrace || location.hash === "#traceroute-history") panel.open = true;
}

if (window.SmokePingView && document.querySelector("[data-trace-ready]")) mountTraceHistory(window.SmokePingView);
document.addEventListener("smokeping-target-view", ({ detail }) => mountTraceHistory(detail.signal, detail.openTrace));
