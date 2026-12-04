// Investigation controls use the same resolved time window and renderer as the target graph.
window.SmokePingInvestigations = (() => {
    function timeline(data) {
        const events = [];
        if (data.first_loss != null) events.push({ at: data.first_loss, label: "First loss observed in range", color: "#a12d39" });
        if (data.first_clear != null) events.push({ at: data.first_clear, label: "First zero loss after loss", color: "#17704e" });
        for (const change of data.route_events || []) {
            events.push({ at: change.at, label: "Route observation · " + change.label, color: "#713fb1" });
        }
        return events.sort((a, b) => a.at - b.at);
    }

    function summary(target, data) {
        const stamp = at => new Date(at * 1000).toISOString();
        const lines = [target, stamp(data.start) + " – " + stamp(data.end),
            "Loss coverage " + data.loss_intervals + "/" + data.samples + " intervals · " + data.resolution + " s archive",
            "Latency coverage " + data.latency_intervals + "/" + data.samples + " intervals"];
        if (data.loss_percent != null) lines.push("Average loss " + data.loss_percent.toFixed(2) + "%");
        if (data.latency_ms != null) lines.push("Average median RTT " + data.latency_ms.toFixed(2) + " ms");
        for (const event of timeline(data)) lines.push(stamp(event.at) + " · " + event.label);
        if (data.route_history_unavailable) lines.push("Route history unavailable.");
        return lines.join("\n");
    }

    function comparison(container, { element, measurements, monitoring, setupSeries, viewSignal }) {
        const panel = element("details", "peer-comparison", "");
        panel.hidden = true;
        const controls = element("div", "graph-ranges", "");
        const status = element("p", "", "");
        status.setAttribute("role", "status");
        panel.append(element("summary", "", "Compare peers"), controls, status);
        const draw = setupSeries(panel);
        container.append(panel);
        const selectors = ["Comparison peer", "Reference peer"].map(label => {
            const field = element("label", "", label + " ");
            const select = element("select", "dashboard-select", "");
            select.addEventListener("change", refresh);
            field.append(select);
            controls.append(field);
            return select;
        });
        let current, catalog, configured, pending;
        function configure(hosts, target) {
            const base = hosts.find(host => host.id === target.split("~")[0]);
            const peers = hosts.filter(host => host.id !== target.split("~")[0]);
            const related = host => base?.exchange && host.exchange
                ? base.exchange === host.exchange : Boolean(base?.group && base.group === host.group);
            const same = peers.find(related);
            const other = peers.find(host => base?.exchange && host.exchange && host.exchange !== base.exchange)
                || peers.find(host => base?.group && host.group && host.group !== base.group && !related(host));
            selectors.forEach((select, i) => {
                select.replaceChildren(new Option("Choose a peer", ""));
                for (const host of peers) {
                    select.add(new Option([host.label, host.exchange || host.group].filter(Boolean).join(" · "), host.id));
                }
                select.value = (i ? other : same)?.id || "";
            });
            configured = target;
        }
        async function refresh() {
            pending?.abort();
            if (!panel.open || !current || viewSignal.aborted) return;
            pending = new AbortController();
            const signal = AbortSignal.any([viewSignal, pending.signal]);
            const { target, data } = current;
            draw(null);
            status.textContent = "Loading comparison…";
            try {
                catalog ??= monitoring("overview=targets", viewSignal).catch(error => { catalog = null; throw error; });
                const { hosts } = await catalog;
                if (signal.aborted) return;
                if (configured !== target) configure(hosts, target);
                const ids = [...new Set(selectors.map(select => select.value).filter(Boolean))];
                const series = await Promise.all(ids.map(async id => {
                    try {
                        return await measurements({ target: id, start: data.start, end: data.end, series: 1 }, signal);
                    } catch { return null; }
                }));
                if (signal.aborted) return;
                const members = [target, ...ids].map((id, i) => ({
                    id, label: hosts.find(host => host.id === id)?.label || id, measurement: i ? series[i - 1] : data,
                }));
                if (!ids.length) {
                    status.textContent = "Choose a comparison peer with an available archive.";
                    return;
                }
                draw({ ...data, members, markers: undefined });
                status.textContent = members.map(({ label, measurement: m }) => label + " · " +
                    (m?.series ? m.loss_intervals + "/" + m.samples + " loss intervals" : "archive unavailable")).join(" | ");
            } catch { if (!signal.aborted) status.textContent = "Peer comparison unavailable."; }
        }
        panel.addEventListener("toggle", refresh);
        return (target, data) => {
            current = data?.series ? { target, data } : null;
            panel.hidden = !current;
            refresh();
        };
    }

    function alertDecisions(container, target, { element, viewSignal }) {
        const panel = element("details", "alert-decisions", "");
        const content = element("div", "", "");
        panel.append(element("summary", "", "Why did this host alert?"), content);
        container.after(panel);
        const endpoint = "/smokeping/admin/alerts.cgi?" + new URLSearchParams({ explain: target });
        let pending;
        async function refresh() {
            pending?.abort();
            if (!panel.open) return;
            pending = new AbortController();
            const signal = AbortSignal.any([pending.signal, viewSignal]);
            try {
                const response = await fetch(endpoint, { signal });
                if (!response.ok) throw new Error();
                const { decisions } = await response.json();
                if (signal.aborted) return;
                const rows = [];
                for (const decision of decisions) {
                    rows.push(element("strong", "", decision.label + " · " + decision.mode));
                    for (const rule of decision.rules) {
                        const reading = rule.value == null ? "No recent value" : "Latest value " + Number(rule.value.toFixed(2)) + decision.unit;
                        const progress = decision.metric === "missing" ? "elapsed intervals" :
                            (rule.streak ?? 0) + "/" + rule.required + " consecutive samples";
                        const delivery = rule.delivery;
                        const last = delivery ? "Last " + delivery.event + " delivery " + delivery.state + " · " +
                            delivery.channel_name + " · " + new Date(delivery.created * 1000).toISOString() : "No retained delivery";
                        rows.push(element("p", "", [rule.name, reading, "Threshold ≥ " + rule.threshold + decision.unit,
                            progress, rule.firing ? "Firing" : "Idle",
                            rule.evaluated_at ? "Last evaluated sample " + new Date(rule.evaluated_at * 1000).toISOString() : "No recorded evaluation",
                            rule.enabled_channels + " enabled channels", last].join(" · ")));
                    }
                }
                content.replaceChildren(...rows);
            } catch { if (!signal.aborted) content.textContent = "Alert decisions unavailable."; }
        }
        panel.addEventListener("toggle", refresh);
        document.addEventListener("smokeping-refresh", event => event.detail.waitUntil(refresh()), { signal: viewSignal });
    }
    return { comparison, alertDecisions, timeline, summary };
})();
