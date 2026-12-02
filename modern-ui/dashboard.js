(() => {
    const navigation = window.SmokePingNavigation;
    let main = document.querySelector(".main");
    if (!main?.querySelector("h1") || !navigation) return;
    const { element, targetUrl, groupUrl, activeCatalog, loadTargets } = navigation;
    const routeParams = (url) => new URLSearchParams(url.search.slice(1).replaceAll(";", "&"));
    let displayed = new URL(location.href);
    let view = new AbortController();
    let pending;
    let notice;

    mountDashboard(main, view.signal, routeParams(displayed));
    window.SmokePingView = view.signal;

    function monitoringPage(url) {
        return url.origin === location.origin && ["/smokeping/", "/smokeping/smokeping.cgi"].includes(url.pathname);
    }

    async function navigate(url, push, link) {
        if (url.href === displayed.href) {
            pending?.abort();
            pending = null;
            notice?.remove();
            if (link) navigation.selectPage(url, link);
            if (navigation.dismissDrawer()) main.focus({ preventScroll: true });
            return;
        }
        pending?.abort();
        const request = new AbortController();
        pending = request;

        if (!notice?.isConnected) {
            notice = element("p", "dashboard-status", "");
            notice.setAttribute("role", "status");
            main.prepend(notice);
        }
        notice.classList.add("target-loading");
        notice.textContent = "Loading target…";
        try {
            const response = await fetch(url, { cache: "no-store", signal: request.signal });
            if (request.signal.aborted) return;
            if (response.status === 401) {
                location.replace(new URL("/smokeping/admin/login.html?return=" +
                    encodeURIComponent(url.pathname + url.search + url.hash), location.origin));
                return;
            }
            if (!response.ok || !monitoringPage(new URL(response.url))) throw new Error();
            const page = new DOMParser().parseFromString(await response.text(), "text/html");
            const next = page.querySelector(".main");
            if (!next?.querySelector("h1")) throw new Error();
            if (request.signal.aborted) return;
            next.querySelectorAll("script").forEach((script) => script.remove());

            view.abort();
            view = new AbortController();
            const restoreFocus = navigation.dismissDrawer() || !document.activeElement?.closest(".sidebar");
            const keepTraceOpen = main.querySelector("#traceroute-history")?.open;
            if (push) history.pushState(null, "", url);
            displayed = url;
            document.title = page.title;
            next.id = "dashboard-main";
            next.setAttribute("role", "main");
            next.tabIndex = -1;
            main.replaceWith(next);
            main = next;
            navigation.selectPage(url, link);
            mountDashboard(main, view.signal, routeParams(url), keepTraceOpen);
            if (restoreFocus) main.focus({ preventScroll: true });
            if (url.hash === "#traceroute-history") main.querySelector("#traceroute-history")?.scrollIntoView();
            else window.scrollTo(0, 0);
        } catch {
            if (request.signal.aborted) return;
            if (!push) {
                location.reload();
                return;
            }
            notice.classList.remove("target-loading");
            notice.textContent = "This target could not be loaded. Try again.";
        } finally {
            if (pending === request) pending = null;
        }
    }

    navigation.openTarget = (url, link) => {
        if (!monitoringPage(url)) return false;
        const params = routeParams(url);
        const target = params.get("target");
        if (!target || target.startsWith("_") || [...params.keys()].some((key) => key !== "target")) return false;
        navigate(url, true, link);
        return true;
    };

    document.addEventListener("click", (event) => {
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        const link = event.target.closest(".sidebar-menu a[href], .main a[href]");
        if (!link || link.hasAttribute("download") || (link.target && link.target !== "_self")) return;
        if (navigation.openTarget(new URL(link.href), link)) event.preventDefault();
    });

    window.addEventListener("popstate", () => {
        const url = new URL(location.href);
        if (url.pathname === displayed.pathname && url.search === displayed.search) {
            pending?.abort();
            notice?.remove();
            displayed = url;
            if (url.hash === "#traceroute-history") {
                const trace = main.querySelector("#traceroute-history");
                if (trace) trace.open = true;
            }
            return;
        }
        if (!monitoringPage(url) || routeParams(url).has("displaymode")) {
            location.reload();
            return;
        }
        navigate(url, false);
    });

    function mountDashboard(main, viewSignal, pageParams, openTrace = true) {
        const heading = main.querySelector("h1");
        const favoriteKey = "smokeping.home.graphs.v1";
        const ranges = new Map([
            ["10800", "3 hours"],
            ["108000", "30 hours"],
            ["864000", "10 days"],
            ["31104000", "360 days"],
        ]);
        const rankingLabels = new Map([
            ["_charts.loss", "Top Packet Loss"],
            ["_charts.max", "Top Max Roundtrip Time"],
            ["_charts.median", "Top Median Roundtrip Time"],
            ["_charts.stddev", "Top Standard Deviation"],
        ]);
        const sorterMetrics = new Map([
            ["Smokeping::sorters::Max", "max"],
            ["Smokeping::sorters::Median", "median"],
            ["Smokeping::sorters::StdDev", "stddev"],
        ]);
        const latencyLabels = {
            max: "Maximum RTT",
            median: "Median latency",
            stddev: "RTT standard deviation",
        };
        const latencyNumber = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 3 });
        const coverageNumber = new Intl.NumberFormat();
        const percentNumber = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 2 });

        function lossPercentage(value) {
            if (value > 0 && value < 0.01) return `<${percentNumber.format(0.0001)}`;
            if (value > 99.99 && value < 100) return `>${percentNumber.format(0.9999)}`;
            return percentNumber.format(value / 100);
        }

        function readFavorites() {
            try {
                const saved = JSON.parse(localStorage.getItem(favoriteKey));
                return Array.isArray(saved) ? saved.filter((item) =>
                    typeof item?.id === "string" && typeof item?.label === "string") : [];
            } catch {
                return [];
            }
        }

        function saveFavorites(favorites, status) {
            try {
                localStorage.setItem(favoriteKey, JSON.stringify(favorites));
                return true;
            } catch {
                status.textContent = "This browser could not save your dashboard preferences.";
                return false;
            }
        }

        function button(text, action) {
            const control = element("button", "dashboard-action", text);
            control.type = "button";
            control.addEventListener("click", action);
            return control;
        }

        function addFavoriteButton(id, pageHeading = heading) {
            const header = element("div", "dashboard-heading-row", "");
            pageHeading.before(header);
            const actions = element("div", "dashboard-heading-actions", "");
            const status = element("p", "dashboard-status", "");
            status.setAttribute("role", "status");
            const favorite = button("", () => {
                const previous = readFavorites();
                const isFavorite = previous.some((item) => item.id === id);
                const next = isFavorite ? previous.filter((item) => item.id !== id) :
                    [...previous, { id, label: pageHeading.textContent.trim() }];
                if (saveFavorites(next, status)) update();
            });
            function update() {
                const pinned = readFavorites().some((item) => item.id === id);
                favorite.textContent = pinned ? "★ Favorited" : "☆ Favorite";
                favorite.setAttribute("aria-label", isRanking(id) ? "Favorite this chart" : "Favorite this target");
                favorite.setAttribute("aria-pressed", String(pinned));
                status.textContent = "";
            }
            const home = element("a", "dashboard-action", "Home dashboard");
            home.href = targetUrl();
            actions.append(home, favorite);
            header.append(pageHeading, actions);
            header.after(status);
            update();
            window.addEventListener("storage", (event) => {
                if (event.key === favoriteKey) update();
            }, { signal: viewSignal });
        }

        function isRanking(id) {
            return id?.startsWith("_charts.");
        }

        async function fetchPage(source, signal) {
            const response = await fetch(source, { cache: "no-store", signal });
            if (!response.ok) throw new Error("Graph page unavailable");
            return new DOMParser().parseFromString(await response.text(), "text/html");
        }

        async function loadRankings() {
            const source = targetUrl("_charts");
            const page = await fetchPage(source, viewSignal);
            const rankings = new Map();
            for (const link of page.querySelectorAll(".sidebar-menu a[href*='target=_charts.']")) {
                const url = new URL(link.getAttribute("href"), source);
                const id = new URLSearchParams(url.search.slice(1).replaceAll(";", "&")).get("target");
                if (isRanking(id)) rankings.set(id, { id, label: rankingLabels.get(id) ?? link.textContent.trim() });
            }
            return [...rankings.values()];
        }

        function historyLink(id, start, end) {
            const url = targetUrl(id);
            url.searchParams.set("displaymode", "n");
            url.searchParams.set("start", start);
            url.searchParams.set("end", end);
            return url;
        }

        async function monitoring(query, signal) {
            const response = await fetch(new URL("monitor.cgi?" + query, targetUrl()), { signal });
            if (!response.ok) throw new Error("Monitoring results are unavailable.");
            return response.json();
        }

        async function fetchGraphs(id, signal) {
            if (id === "_charts.loss") {
                const result = await monitoring("ranking=loss", signal);
                return result.hosts.map((host) => ({
                    href: historyLink(host.id, result.start, result.end), label: host.label,
                    loss: host.loss_percent,
                    coverage: `${coverageNumber.format(host.samples - host.missing)} of ${coverageNumber.format(host.samples)} intervals`,
                }));
            }
            if (!isRanking(id)) return targetGraphs(id);
            const source = targetUrl(id);
            const page = await fetchPage(source, signal);
            return graphsFromPage(page, source);
        }

        let graphIndex;
        document.addEventListener("smokeping-catalog-changed", () => {
            graphIndex = undefined;
        }, { signal: viewSignal });
        function graphCatalog() {
            graphIndex ??= fetch(new URL("js/target-index.json", targetUrl()), { signal: viewSignal }).then((response) => {
                if (!response.ok) throw new Error("Graph configuration unavailable");
                return response.json();
            }).catch((error) => {
                graphIndex = undefined;
                throw error;
            });
            return graphIndex;
        }

        async function targetGraphs(id) {
            const targets = await graphCatalog();
            const [base, slave] = id.split("~");
            const entry = targets.find((target) => target.id === base);
            if (!entry) return [];
            const sources = entry.graph_sources ?? [{ id: base }];
            const periods = entry.graph_periods?.length ? entry.graph_periods
                : [...ranges].map(([seconds, label]) => ({ seconds, label }));
            const now = Math.floor(Date.now() / 1000);
            return sources.filter((source) => !slave || source.id === id).flatMap((source) =>
                periods.map(({ seconds, label }) => ({
                    seconds: String(seconds), range: ranges.get(String(seconds)) ?? label,
                    target: source.id, source: source.label,
                    targetLabel: entry.label,
                    direct: Boolean(entry.address) && !slave,
                    href: historyLink(source.id, now - Number(seconds), now),
                })));
        }

        function graphsFromPage(page, source) {
            return readGraphs(page.querySelectorAll(".main .overview .panel a[data-graph-seconds]"), source);
        }

        function readGraphs(links, source) {
            return [...links].map((link) => {
                const title = link.closest(".panel").querySelector(".panel-heading h2");
                const metric = sorterMetrics.get(title?.dataset.sorter);
                const value = title?.dataset.rankingValue;
                return {
                    seconds: link.dataset.graphSeconds,
                    label: title?.textContent.trim(),
                    metric,
                    rankingMs: value ? Number(value) * 1000 : null,
                    href: new URL(link.getAttribute("href"), source),
                };
            });
        }

        function chartLink(source, { start, end }) {
            const url = new URL(source);
            url.search = routeParams(url);
            url.searchParams.set("start", start);
            url.searchParams.set("end", end);
            return url;
        }

        const rankingCharts = new WeakMap();

        async function renderRanking(container, graphs, signal) {
            const targets = await graphCatalog().catch(() => []);
            if (viewSignal.aborted || signal?.aborted || !container.isConnected) return;
            const peers = new Map(targets.map(peer => [peer.id, peer]));
            function peerLabel(id, fallback) {
                const [base, slave] = (id ?? "").split("~");
                const peer = peers.get(base);
                if (!peer) return fallback || id || "Open target";
                const source = slave && peer.graph_sources?.find(entry => entry.id === id);
                return [peer.label, peer.group, source?.label || slave].filter(Boolean).join(" · ");
            }
            if (graphs[0]?.loss !== undefined) {
                if (container.contains(document.activeElement)) return;
                const list = element("ol", "loss-ranking", "");
                for (const graph of graphs) {
                    const row = element("li", "", "");
                    const id = routeParams(graph.href).get("target");
                    const link = element("a", "", peerLabel(id, graph.label));
                    link.href = graph.href;
                    row.append(link, element("span", "", `${lossPercentage(graph.loss)} loss across ${graph.coverage}`));
                    list.append(row);
                }
                container.replaceChildren(element("p", "dashboard-status", "Packet loss over the last 3 hours"), list);
                return;
            }
            let list = container.querySelector(".dashboard-ranking");
            if (!list) {
                list = element("div", "dashboard-ranking", "");
                container.replaceChildren(list);
            }
            if (!graphs.length) {
                list.replaceChildren(element("p", "dashboard-status", "No graph data is available for this report."));
                return;
            }
            const active = list.contains(document.activeElement) ? document.activeElement : null;
            const previous = new Map([...list.children].map((item) => [item.dataset.targetUrl, item]));
            // Keep a focused chart in place until the reader moves away.
            if (active && !graphs.some((graph) => graph.href.href === active.closest("article")?.dataset.targetUrl)) {
                return;
            }
            const updates = graphs.map((graph, index) => {
                const key = graph.href.href;
                const target = routeParams(graph.href).get("target");
                let item = previous.get(key);
                if (!item) {
                    item = element("article", "ranking-chart", "");
                    item.dataset.targetUrl = key;
                    const link = element("a", "ranking-peer", "");
                    link.href = graph.href;
                    item.append(element("p", "ranking-caption", ""), link);
                    rankingCharts.set(item, setupMeasurementSummary(item));
                }
                const peer = item.querySelector(".ranking-peer");
                const name = peerLabel(target);
                if (peer.textContent !== name) peer.textContent = name;
                const caption = item.querySelector(".ranking-caption");
                const valid = graph.rankingMs !== null && Number.isFinite(graph.rankingMs) && graph.rankingMs >= 0;
                caption.textContent = graph.metric
                    ? `${latencyLabels[graph.metric]} in the latest probe batch was ${valid ? `${latencyNumber.format(graph.rankingMs)} ms` : "unavailable"}.`
                    : graph.label || "";
                caption.hidden = !caption.textContent;
                if (list.children[index] !== item) list.insertBefore(item, list.children[index] || null);
                previous.delete(key);
                return rankingCharts.get(item)(target, {
                    start: `now-${graph.seconds}s`, end: "now", metric: graph.metric ?? "median",
                }, signal);
            });
            for (const item of previous.values()) item.remove();
            if (active && document.activeElement !== active) active.focus({ preventScroll: true });
            return Promise.allSettled(updates);
        }

        const statusFilters = new Map([
            ["all", "All targets"],
            ["reachable", "Reachable · no loss"],
            ["degraded", "Degraded now"],
            ["unreachable", "Unreachable"],
            ["without-fresh-data", "Without fresh data"],
        ]);

        function category(host) {
            if (host.state !== "Collecting" || host.loss == null) return "without-fresh-data";
            if (host.loss === 100) return "unreachable";
            return host.loss > 0 ? "degraded" : "reachable";
        }

        function reachabilityLabel(host) {
            switch (category(host)) {
                case "degraded": return "Degraded";
                case "unreachable": return "Unreachable";
                case "reachable": return "Reachable";
                default: return host.state === "Collecting" ? "Missing data" : host.state;
            }
        }

        function setupOverview(section, filter, group, memberIds) {
            let incidentType = "active";
            const status = element("p", "dashboard-status", "Loading monitoring status…");
            status.setAttribute("role", "status");
            const results = element("div", "", "");
            const pageSize = 12;
            let page = 0;
            let sortKey = "target";
            let descending = false;
            if (!filter) section.append(element("h2", "", "Monitoring status"));
            const search = navigation.targetSearchForm("overview-filter");
            search.className = "overview-search";
            const searchIds = memberIds && new Set(memberIds);
            navigation.setupTargetSearch(search.elements.filter, viewSignal, searchIds);
            section.append(search, status, results);
            let showAllAttention = false;
            let showRankingDetails = false;
            let ageAtRefresh = 0;
            let refreshedAt = 0;
            const age = element("span", "", "");
            function updateAge() {
                const seconds = Math.max(0, Math.floor(ageAtRefresh + (Date.now() - refreshedAt) / 1000));
                const divisor = seconds < 60 ? 1 : seconds < 3600 ? 60 : seconds < 86400 ? 3600 : 86400;
                const unit = { 1: "second", 60: "minute", 3600: "hour", 86400: "day" }[divisor];
                const value = Math.floor(seconds / divisor);
                age.textContent = value + " " + unit + (value === 1 ? "" : "s") + " ago";
            }
            const timer = setInterval(() => { if (age.isConnected && !document.hidden) updateAge(); }, 1000);
            viewSignal.addEventListener("abort", () => clearInterval(timer), { once: true });

            function peerContext(host) {
                if (!host.exchange && !host.group) return "";
                return element("small", "overview-peer-context", host.exchange || host.group);
            }

            function link(label, href) {
                const control = element("a", "", label);
                control.href = href;
                return control;
            }

            function filterLink(id, label = statusFilters.get(id)) {
                const url = group ? groupUrl(group.id) : targetUrl();
                url.searchParams.set("status", id);
                const control = link(label, url);
                if (filter === id) control.setAttribute("aria-current", "page");
                return control;
            }

            function trendSamples(trend, end, seconds) {
                const start = end - seconds;
                return (trend?.points ?? []).flatMap(([index, latency, loss]) => {
                    const timestamp = Math.min(trend.end, trend.origin + (index + 1) * trend.step);
                    return timestamp <= start || timestamp > end ? [] : [{ index, timestamp, latency, loss }];
                });
            }

            function attentionPanel(hosts, end, seconds) {
                const panel = element("section", "overview-attention", "");
                const rows = [];
                for (const host of hosts) {
                    const samples = trendSamples(host.trend, end, seconds);
                    const cutoff = end - 15 * 60;
                    const baseline = samples.filter(p => p.timestamp <= cutoff && p.latency != null)
                        .map(p => p.latency).sort((a, b) => a - b);
                    const mid = Math.floor(baseline.length / 2);
                    const typical = baseline.length >= 3
                        ? (baseline[mid] + baseline[Math.floor((baseline.length - 1) / 2)]) / 2 : null;
                    const recent = samples.filter(p => p.timestamp > cutoff);
                    const latest = host.state === "Collecting" && host.last_measurement > end - seconds;
                    const measuredLoss = samples.map(p => p.loss).filter(value => value != null);
                    if (latest && host.loss != null) measuredLoss.push(host.loss);
                    const loss = measuredLoss.length ? Math.max(...measuredLoss) : null;
                    const peak = Math.max(0, latest && host.last_measurement > cutoff ? host.latency : 0,
                        ...recent.map(p => p.latency ?? 0));
                    const spike = typical != null && peak >= typical * 1.5 && peak - typical >= 10;
                    const activeLoss = latest && host.loss > 0;
                    let consecutive = 0;
                    if (activeLoss) {
                        for (let i = samples.length - 1; i >= 0 && samples[i].loss > 0; i--) {
                            if (i + 1 < samples.length && samples[i + 1].index !== samples[i].index + 1) break;
                            consecutive++;
                        }
                    }
                    if (loss > 0 || spike) rows.push({ host, loss, peak, typical, spike, consecutive, currentLoss: latest ? host.loss ?? 0 : 0, currentSpike: latest && spike && host.latency >= typical * 1.5 && host.latency - typical >= 10 });
                }
                rows.sort((a, b) => b.currentLoss - a.currentLoss || Number(b.currentSpike) - Number(a.currentSpike) || b.consecutive - a.consecutive || b.loss - a.loss ||
                    (b.spike ? b.peak - b.typical : 0) - (a.spike ? a.peak - a.typical : 0) ||
                    a.host.label.localeCompare(b.host.label));
                panel.append(element("h3", "", "Peers needing attention"));
                if (!rows.length) {
                    panel.append(element("p", "", "No recent loss or qualifying RTT spikes in the available measurements."));
                    return panel;
                }
                function list(entries) {
                    const table = element("table", "attention-table", "");
                    table.setAttribute("aria-label", "Affected peers over the last hour");
                    const header = table.createTHead().insertRow();
                    for (const label of ["Peer", "Latest loss", "Peak loss · 1h"]) {
                        const cell = element("th", "", label);
                        cell.scope = "col";
                        header.append(cell);
                    }
                    const body = table.createTBody();
                    for (const { host, loss, peak, typical, spike, consecutive } of entries) {
                        const row = body.insertRow();
                        const name = element("th", "", "");
                        name.scope = "row";
                        name.append(link(host.label, historyLink(host.id, end - seconds, end)), peerContext(host));
                        if (consecutive > 1) name.append(element("small", "attention-note", `Loss in ${consecutive} consecutive trend intervals`));
                        if (spike) name.append(element("small", "attention-note", `RTT peak ${latencyNumber.format(peak)} ms · baseline ${latencyNumber.format(typical)} ms`));
                        row.append(name);
                        const latest = row.insertCell();
                        latest.dataset.state = category(host);
                        latest.textContent = latest.dataset.state === "without-fresh-data" ? reachabilityLabel(host) : lossPercentage(host.loss);
                        row.insertCell().textContent = loss == null ? "No data" : lossPercentage(loss);
                    }
                    return table;
                }
                panel.append(list(rows.slice(0, 5)));
                if (rows.length > 5) {
                    const more = element("details", "", "");
                    more.open = showAllAttention;
                    more.append(element("summary", "", `More affected peers (${rows.length - 5})`), list(rows.slice(5)));
                    more.addEventListener("toggle", () => { if (more.isConnected) showAllAttention = more.open; });
                    panel.append(more);
                }
                const method = element("details", "attention-method", "");
                method.open = showRankingDetails;
                method.append(element("summary", "", "How peers are ranked"), element("p", "dashboard-status",
                    "Current loss ranks first, followed by current RTT spikes and recent issues. An RTT spike in the last 15 minutes is at least 50% and 10 ms above the median of the preceding 45 minutes (minimum 3 trend points)."));
                method.addEventListener("toggle", () => { if (method.isConnected) showRankingDetails = method.open; });
                panel.append(method);
                return panel;
            }

            function trendChart(points, end, seconds) {
                if (!points.length) return element("span", "overview-no-data", "No trend data");
                const start = end - seconds;
                const width = 128;
                const height = 28;
                const values = points.map(({ latency }) => latency);
                const low = Math.min(...values);
                const high = Math.max(...values);
                const canvas = element("canvas", "overview-trend", "");
                const density = Math.min(window.devicePixelRatio || 1, 2);
                canvas.width = width * density;
                canvas.height = height * density;
                canvas.setAttribute("aria-hidden", "true");
                const bounds = element("span", "overview-trend-bounds", "");
                bounds.append(element("span", "", `Min ${latencyNumber.format(low)} ms`),
                    element("span", "", `Max ${latencyNumber.format(high)} ms`));
                const trend = element("div", "overview-trend-with-bounds", "");
                trend.append(canvas, bounds);
                const ctx = canvas.getContext("2d");
                if (!ctx) return trend;
                ctx.scale(density, density);
                ctx.strokeStyle = ctx.fillStyle = "#2355c7";
                ctx.lineWidth = 1.5;
                let previous;
                for (const point of points) {
                    const x = 2 + (point.timestamp - start) / seconds * (width - 4);
                    const y = high === low ? height / 2 : height - 3 - (point.latency - low) / (high - low) * (height - 6);
                    ctx.beginPath();
                    if (previous && point.index === previous.index + 1) {
                        ctx.moveTo(previous.x, previous.y);
                        ctx.lineTo(x, y);
                        ctx.stroke();
                    } else {
                        ctx.arc(x, y, 1.5, 0, Math.PI * 2);
                        ctx.fill();
                    }
                    previous = { index: point.index, x, y };
                }
                return trend;
            }

            function hostTable(hosts, date, trendEnd, trendSeconds) {
                const panel = element("div", "overview-host-panel", "");
                const table = element("table", "overview-host-table", "");
                table.setAttribute("aria-label", "Monitored targets");
                const columns = [
                    { key: "target", label: "Target", value: ({ label }) => label },
                    { key: "status", label: "Status", value: (host) =>
                        ["unreachable", "degraded", "without-fresh-data", "reachable"].indexOf(category(host)) },
                    { key: "latency", label: "Latest median RTT", value: ({ latency }) => latency, descending: true },
                    { key: "loss", label: "Latest packet loss", value: ({ loss }) => loss, descending: true },
                    { key: "trend", label: "Median RTT · range of plotted averages (1h)", sortLabel: "Average latency over the last hour",
                        value: (_, points) => points.length
                            ? points.reduce((total, point) => total + point.latency, 0) / points.length : null,
                        descending: true },
                ];
                const rows = hosts.map((host) => ({ host, points: trendSamples(host.trend, trendEnd, trendSeconds).filter(point => point.latency != null) }));
                const header = table.createTHead().insertRow();
                const headings = columns.map((column) => {
                    const cell = element("th", "", "");
                    cell.scope = "col";
                    const control = button(column.label, () => changeSort(column.key));
                    control.setAttribute("aria-label", `Sort by ${column.sortLabel ?? column.label}`);
                    const icon = element("span", "overview-sort-icon", "");
                    icon.setAttribute("aria-hidden", "true");
                    control.append(icon);
                    cell.append(control, element("span", "overview-heading-label", column.label));
                    header.append(cell);
                    return { cell, icon, column };
                });
                const body = table.createTBody();
                // Preserve table semantics when the rows reflow as cards on narrow screens.
                table.setAttribute("role", "table");
                for (const group of [table.tHead, body]) group.setAttribute("role", "rowgroup");
                header.setAttribute("role", "row");
                const pagination = element("nav", "overview-pagination", "");
                pagination.setAttribute("aria-label", "Target table pages");
                const position = element("p", "dashboard-status", "");
                position.setAttribute("role", "status");
                const previous = button("Previous", () => renderPage(page - 1));
                const next = button("Next", () => renderPage(page + 1));
                pagination.append(position, previous, next);
                const mobileSort = element("div", "overview-sort-controls", "");
                const sortBy = element("select", "dashboard-select", "");
                sortBy.setAttribute("aria-label", "Sort by");
                sortBy.append(...columns.map(({ key, label, sortLabel }) => new Option(sortLabel ?? label, key)));
                sortBy.addEventListener("change", () => changeSort(sortBy.value));
                const direction = button("", () => changeSort(sortKey));
                direction.setAttribute("aria-label", "Reverse sort order");
                mobileSort.append(element("span", "", "Sort by"), sortBy, direction);
                panel.append(mobileSort, table, pagination);
                let ordered;

                function changeSort(key) {
                    descending = sortKey === key ? !descending : Boolean(columns.find((column) => column.key === key).descending);
                    sortKey = key;
                    applySort(0);
                }

                function applySort(index) {
                    const column = columns.find(({ key }) => key === sortKey);
                    const order = descending ? -1 : 1;
                    ordered = rows.map((row) => ({ ...row, value: column.value(row.host, row.points) })).sort((left, right) => {
                        if (left.value == null || right.value == null) return Number(left.value == null) - Number(right.value == null);
                        const comparison = typeof left.value === "string"
                            ? left.value.localeCompare(right.value) : left.value - right.value;
                        return comparison * order;
                    });
                    for (const { cell, icon, column } of headings) {
                        const active = column.key === sortKey;
                        if (active) cell.setAttribute("aria-sort", descending ? "descending" : "ascending");
                        else cell.removeAttribute("aria-sort");
                        icon.textContent = active ? descending ? "▼" : "▲" : "↕";
                    }
                    sortBy.value = sortKey;
                    direction.textContent = descending ? "Descending" : "Ascending";
                    renderPage(index);
                }

                function renderPage(index) {
                    page = Math.max(0, Math.min(Math.ceil(hosts.length / pageSize) - 1, index));
                    const start = page * pageSize;
                    const visible = ordered.slice(start, start + pageSize);
                    body.replaceChildren();
                    for (const { host, points } of visible) {
                        const row = body.insertRow();
                        row.setAttribute("role", "row");
                        const target = element("th", "", "");
                        target.scope = "row";
                        target.setAttribute("role", "rowheader");
                        target.append(link(host.label, targetUrl(host.id)));
                        const stamp = host.last_measurement == null
                            ? element("span", "overview-no-data", "No measurement")
                            : element("time", "overview-no-data", date.format(host.last_measurement * 1000));
                        if (stamp.tagName === "TIME") stamp.dateTime = new Date(host.last_measurement * 1000).toISOString();
                        target.append(peerContext(host), stamp);
                        if (group) {
                            const trace = targetUrl(host.id);
                            trace.hash = "traceroute-history";
                            target.append(link("Traceroute", trace));
                        }
                        row.append(target);
                        const state = category(host);
                        const badge = element("span", "overview-host-status", reachabilityLabel(host));
                        badge.dataset.state = state;
                        const latency = element("span", "", host.latency == null ? "—" : `${latencyNumber.format(host.latency)} ms`);
                        const loss = element("span", "", host.loss == null ? "—" : lossPercentage(host.loss));
                        [badge, latency, loss, trendChart(points, trendEnd, trendSeconds)].forEach((value, i) => {
                            const cell = row.insertCell();
                            cell.setAttribute("role", "cell");
                            const caption = element("span", "overview-cell-label", columns[i + 1].label);
                            caption.setAttribute("aria-hidden", "true");
                            cell.append(caption, value);
                        });
                    }
                    position.textContent = `${start + 1}–${start + visible.length} of ${hosts.length} targets`;
                    previous.disabled = page === 0;
                    next.disabled = start + visible.length >= hosts.length;
                }

                applySort(page);
                pagination.hidden = hosts.length <= pageSize;
                return panel;
            }

            function incidentList(incidents, hosts, date, now, probe, timezone) {
                const panel = element("section", "overview-incidents", "");
                const select = element("select", "dashboard-select", "");
                select.setAttribute("aria-label", "Filter recent incidents");
                for (const [key, name] of [["active", "Open alerts in retained history"], ["all", "All events"], ["alert", "Alerts and recoveries"], ["route", "Route changes"]]) {
                    select.append(new Option(name, key));
                }
                select.value = incidentType;
                const list = element("ul", "overview-issues", "");
                const empty = element("p", "", "");
                function applyFilter() {
                    incidentType = select.value;
                    empty.textContent = incidentType === "active" ? "No open alerts in retained history." : "No recent events match this filter.";
                    for (const row of list.children) row.hidden = incidentType === "active" ? row.dataset.active !== "true" : incidentType !== "all" && row.dataset.event !== incidentType;
                    empty.hidden = Boolean(list.querySelector("li:not([hidden])"));
                }
                select.addEventListener("change", applyFilter);
                panel.append(element("h3", "", "Recent incidents"), select, list, empty);
                const names = new Map(hosts.map((host) => [host.id, host.label]));
                for (const incident of incidents) {
                    const { target, event, at, window, start, end } = incident;
                    const item = element("li", "", "");
                    item.dataset.event = event;
                    item.dataset.active = String(event !== "route" && end == null);
                    const finish = event === "route" ? at : end ?? now;
                    const graph = historyLink(target, (start ?? at) - window, finish + window);
                    if (event === "route") graph.searchParams.set("route_at", at);
                    if (start != null) graph.searchParams.set("alert_at", start);
                    if (end != null) graph.searchParams.set("recovered_at", end);
                    const label = event === "route" ? incident.observations?.join(" · ") || "Trace observation" : end == null ? "Alert · no recorded recovery" : "Recovered";
                    item.append(element("strong", "", `${label} · ${names.get(target)}`));
                    if (event === "route") {
                        item.append(element("span", "", date.format(at * 1000)));
                    } else {
                        item.append(element("span", "", [incident.rule, incident.metric].filter(Boolean).join(" · ")));
                        const elapsed = Math.max(0, finish - start);
                        const duration = [Math.floor(elapsed / 3600) && Math.floor(elapsed / 3600) + "h",
                            Math.floor(elapsed / 60) % 60 && Math.floor(elapsed / 60) % 60 + "m",
                            elapsed % 60 && elapsed % 60 + "s"].filter(Boolean).join(" ") || "0s";
                        const timing = start == null ? `Recovered ${date.format(end * 1000)} · Start and duration unavailable`
                            : end == null ? `Opened ${date.format(start * 1000)} · ${duration} since alert`
                            : `${date.format(start * 1000)} – ${date.format(end * 1000)} · Duration ${duration}`;
                        item.append(element("span", "", timing));
                        if (["Packet loss", "Median latency"].includes(incident.metric)) {
                            const format = value => incident.metric === "Packet loss" ? lossPercentage(value) : latencyNumber.format(value) + " ms";
                            const peak = incident.peak == null ? "Peak unavailable" : `Peak observed ${incident.metric.toLowerCase()} ${format(incident.peak)}`;
                            item.append(element("span", "", incident.peak == null && incident.trigger != null
                                ? `Peak observed ${incident.metric.toLowerCase()} ≥ ${format(incident.trigger)} (alert sample only)` : peak));
                        }
                    }
                    item.append(link("Open graph", graph));
                    const change = event === "route" ? incident : incident.change;
                    if (change) {
                        const trace = new URL(graph);
                        trace.searchParams.set("change", change.check);
                        trace.searchParams.set("route_at", change.at);
                        trace.hash = "traceroute-history";
                        item.append(" · ", link(change.hops.length ? `Compare changed hops ${change.hops.join(", ")}` : "Compare destination change", trace));
                    } else {
                        item.append(element("span", "", incident.trace_unavailable
                            ? "Traceroute history is temporarily unavailable."
                            : "No retained route change in this time window."));
                    }
                    const preview = element("details", "incident-summary", "");
                    preview.append(element("summary", "", "Share incident summary"));
                    const output = element("textarea", "", "");
                    output.readOnly = true;
                    output.rows = 6;
                    output.setAttribute("aria-label", "Incident summary to copy");
                    const host = hosts.find(entry => entry.id === target);
                    const lines = [label + " · " + names.get(target), [probe || "Probe location unspecified", host?.exchange || host?.group].filter(Boolean).join(" · "),
                        date.format(at * 1000) + " (" + timezone + ")",
                        ...Array.from(item.querySelectorAll("span"), node => node.textContent),
                        change && (change.observations || []).join(", ") + " · hop " + change.hops.join(", "), graph.href].filter(Boolean);
                    output.value = lines.join("\n");
                    preview.addEventListener("toggle", async () => {
                        if (!preview.open || preview.dataset.loaded) return;
                        preview.dataset.loaded = "true";
                        try {
                            const from = start ?? at - window;
                            const to = Math.max(from + 1, Math.min(now, end ?? (event === "route" ? at + window : now)));
                            const data = await measurements({ target, start: from, end: to }, viewSignal);
                            if (data.samples == null) return;
                            const metric = (value, unit) => value == null ? "Unavailable" : latencyNumber.format(value) + unit;
                            output.value = [...lines, date.format(from * 1000) + " – " + date.format(to * 1000) + " (" + timezone + ")",
                                "Average median RTT " + metric(data.latency_ms, " ms") + " (" + data.latency_intervals + "/" + data.samples + " intervals)",
                                "Average loss " + metric(data.loss_percent, "%") + " (" + data.loss_intervals + "/" + data.samples + " intervals)"].join("\n");
                        } catch { delete preview.dataset.loaded; }
                    });
                    const copy = button("Copy summary", async () => {
                        try { await navigator.clipboard.writeText(output.value); copy.textContent = "Copied"; }
                        catch { output.focus(); output.select(); copy.textContent = "Select and copy"; }
                    });
                    preview.append(output, copy);
                    item.append(preview);
                    list.append(item);
                }
                applyFilter();
                return panel;
            }

            async function update(signal) {
                try {
                    const { hosts, incidents, timezone, trend_end, trend_seconds, network_name, asn, probe_location } =
                        await monitoring(new URLSearchParams({ overview: filter ? "targets" : "1", ...(group && { group: group.id }) }), signal);
                    if (signal.aborted || results.contains(document.activeElement)) return;
                    if (searchIds) {
                        searchIds.clear();
                        for (const id of memberIds) searchIds.add(id);
                        for (const host of hosts) searchIds.add(host.id);
                        if (document.activeElement === search.elements.filter) search.elements.filter.dispatchEvent(new Event("input"));
                    }
                    const date = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: timezone });
                    hosts.sort((first, second) => first.label.localeCompare(second.label));
                    if (filter) {
                        const tabs = element("nav", "overview-filters", "");
                        tabs.setAttribute("aria-label", "Target status filters");
                        for (const id of statusFilters.keys()) tabs.append(filterLink(id));
                        const matches = filter === "all" ? hosts : hosts.filter((host) => category(host) === filter);
                        const content = matches.length ? hostTable(matches, date, trend_end, trend_seconds)
                            : element("p", "", "No targets match this status.");
                        results.replaceChildren(link(group ? "Back to group overview" : "Back to Overview", group ? groupUrl(group.id) : targetUrl()), tabs, content);
                    } else if (!hosts.length && !group) {
                        const next = element("p", "", "No monitored hosts yet. ");
                        if (await window.SmokePingAccess === "operator") {
                            next.append(link("Add your first host", "/smokeping/admin/targets.html?view=hosts&add=1"));
                        }
                        if (signal.aborted) return;
                        results.replaceChildren(next);
                    } else {
                        const counts = element("nav", "overview-counts", "");
                        counts.setAttribute("aria-label", "Monitoring status counts");
                        for (const id of ["unreachable", "degraded", "without-fresh-data", "reachable"]) {
                            const count = hosts.filter((host) => category(host) === id).length;
                            const tile = filterLink(id, "");
                            if (count) tile.dataset.state = id;
                            tile.append(element("strong", "", String(count)), " ", element("span", "", statusFilters.get(id)));
                            counts.append(tile);
                        }
                        const recent = Math.max(0, ...hosts.map((host) => host.last_measurement ?? 0));
                        const identity = [network_name, asn && `AS${asn}`].filter(Boolean).join(" · ");
                        const context = [];
                        if (identity) context.push(element("h3", "overview-network", identity));
                        if (probe_location) context.push(element("p", "dashboard-status", `Probe location · ${probe_location}`));
                        const freshness = element("p", "dashboard-status", hosts.length
                            ? "Waiting for the first measurement." : "No monitored hosts in this group.");
                        if (recent) {
                            ageAtRefresh = trend_end - recent;
                            refreshedAt = Date.now();
                            updateAge();
                            const stamp = element("time", "", date.format(recent * 1000));
                            stamp.dateTime = new Date(recent * 1000).toISOString();
                            freshness.replaceChildren("Latest measurement ", age, " · ", stamp, ` (${timezone})`);
                        }
                        results.replaceChildren(...context, counts, freshness, attentionPanel(hosts, trend_end, trend_seconds),
                            incidentList(incidents, hosts, date, trend_end, probe_location || network_name, timezone), filterLink("all", "Browse targets"));
                        if (hosts.length) results.append(hostTable(hosts, date, trend_end, trend_seconds));
                    }
                    status.textContent = "";
                } catch {
                    if (!signal.aborted) status.textContent = "Monitoring status is temporarily unavailable.";
                }
            }
            update(viewSignal);
            document.addEventListener("smokeping-refresh", (event) => {
                event.detail.waitUntil(update(event.detail.signal));
            }, { signal: viewSignal });
        }

        function setupHome() {
            let editing = false;
            const graphs = new Map();
            const header = element("div", "dashboard-heading-row", "");
            const status = element("p", "dashboard-status", "");
            status.setAttribute("role", "status");
            const picker = element("div", "dashboard-picker", "");
            const grid = element("div", "dashboard-grid", "");
            const edit = button("Edit dashboard", () => {
                editing = !editing;
                render();
            });
            edit.setAttribute("aria-controls", "home-dashboard-content");
            const content = element("div", "", "");
            content.id = "home-dashboard-content";
            heading.textContent = "Dashboard";
            header.append(heading, edit);
            const overview = element("section", "dashboard-overview", "");
            setupOverview(overview);
            content.append(overview, picker, grid);
            main.replaceChildren(header, status, content);

            let catalog;
            function graphChoices() {
                catalog ??= Promise.all([
                    loadTargets().catch(() => []),
                    loadRankings().catch(() => []),
                ]).then(([targets, rankings]) => [...rankings, ...targets]);
                return catalog;
            }
            const select = element("select", "dashboard-select", "");
            select.id = "dashboard-target-picker";
            const label = element("label", "", "Add a graph");
            label.htmlFor = select.id;
            const add = button("Add graph", async () => {
                const chosen = select.value;
                const available = await graphChoices();
                const target = available.find(({ id }) => id === chosen);
                const saved = readFavorites();
                if (target && !saved.some(({ id }) => id === chosen)) {
                    commit([...saved, { id: target.id, label: target.label }]);
                    select.focus();
                }
            });
            picker.append(label, select, add);

            function commit(next) {
                if (saveFavorites(next, status)) render();
            }

            function renderCard(favorite, index, saved) {
                const card = element("article", "dashboard-card", "");
                const cardHeader = element("header", "dashboard-card-header", "");
                const title = element("h2", "", "");
                const link = element("a", "", favorite.label);
                link.href = targetUrl(favorite.id);
                title.append(link);
                const controls = element("div", "dashboard-card-controls", "");
                const figure = element("div", "dashboard-card-graph", "Loading graph…");
                cardHeader.append(title, controls);
                card.append(cardHeader, figure);

                if (editing) {
                    function move(step) {
                        const reordered = [...saved];
                        [reordered[index], reordered[index + step]] = [reordered[index + step], reordered[index]];
                        commit(reordered);
                        grid.children[index + step]?.querySelector(".dashboard-card-header a")?.focus();
                    }
                    const earlier = button("Move earlier", () => move(-1));
                    const later = button("Move later", () => move(1));
                    earlier.disabled = index === 0;
                    later.disabled = index === saved.length - 1;
                    const remove = button("Remove", () => {
                        commit(saved.filter(({ id }) => id !== favorite.id));
                        (grid.children[Math.min(index, saved.length - 2)]?.querySelector("a") ?? add).focus();
                    });
                    controls.append(earlier, later, remove);
                }

                if (!graphs.has(favorite.id)) {
                    graphs.set(favorite.id, fetchGraphs(favorite.id, viewSignal).catch(() => []));
                }
                graphs.get(favorite.id).then((available) => {
                    if (!card.isConnected) return;
                    if (!available.length) {
                        figure.textContent = "Graph unavailable.";
                        return;
                    }
                    if (isRanking(favorite.id)) {
                        const limits = [1, 2, 3];
                        let limit = limits.includes(favorite.limit) ? favorite.limit : 3;
                        let ranked = available;
                        const showRanking = (signal) => renderRanking(figure, ranked.slice(0, limit), signal);
                        rankingSources.set(figure, {
                            target: favorite.id,
                            apply(graphs, signal) {
                                ranked = graphs;
                                return showRanking(signal);
                            },
                        });
                        showRanking();
                        if (editing) {
                            const count = element("select", "dashboard-select", "");
                            count.setAttribute("aria-label", `Ranking size for ${favorite.label}`);
                            count.append(...limits.map((value) => new Option(`Top ${value}`, String(value))));
                            count.value = String(limit);
                            count.addEventListener("change", () => {
                                const chosen = Number(count.value);
                                const next = readFavorites().map((item) =>
                                    item.id === favorite.id ? { ...item, limit: chosen } : item);
                                if (saveFavorites(next, status)) {
                                    limit = chosen;
                                    showRanking();
                                } else {
                                    count.value = String(limit);
                                }
                            });
                            controls.prepend(count);
                        } else {
                            controls.textContent = `Top ${limit}`;
                        }
                        return;
                    }
                    const selected = available.find(({ seconds, target }) => seconds === favorite.seconds &&
                        (!favorite.source || target === favorite.source)) ?? available[0];
                    const graphLink = element("a", "", "");
                    graphLink.className = "dashboard-action chart-open-range";
                    graphLink.textContent = "Open custom range";
                    figure.replaceChildren();
                    const update = setupMeasurementSummary(figure);
                    figure.append(graphLink);
                    let selectedGraph;
                    async function show(graph, signal) {
                        selectedGraph = graph;
                        graphLink.href = graph.href;
                        const result = await update(graph.target, { start: "now-" + graph.seconds + "s", end: "now" }, signal);
                        if (result && selectedGraph === graph) graphLink.href = chartLink(graph.href, result);
                    }
                    favoriteSeries.set(figure, (signal) => show(selectedGraph, signal));
                    show(selected);
                    if (editing) {
                        const period = element("select", "dashboard-select", "");
                        period.setAttribute("aria-label", `Time range for ${favorite.label}`);
                        period.append(...available.map(({ range, source }, index) =>
                            new Option(source ? `${source} · ${range}` : range, String(index))));
                        period.value = String(available.indexOf(selected));
                        period.addEventListener("change", () => {
                            const chosen = available[Number(period.value)];
                            if (!chosen) return;
                            const next = readFavorites().map((item) =>
                                item.id === favorite.id ? { ...item, seconds: chosen.seconds, source: chosen.target } : item);
                            if (saveFavorites(next, status)) show(chosen);
                        });
                        controls.prepend(period);
                    } else {
                        controls.textContent = selected.range;
                    }
                });
                return card;
            }

            function render() {
                const saved = readFavorites();
                status.textContent = "";
                edit.textContent = editing ? "Done" : "Edit dashboard";
                edit.setAttribute("aria-expanded", String(editing));
                picker.hidden = !editing;
                if (editing) {
                    select.disabled = add.disabled = true;
                    graphChoices().then((targets) => {
                        if (!editing || !picker.isConnected) return;
                        const pinned = new Set(readFavorites().map(({ id }) => id));
                        const available = targets.filter(({ id }) => !pinned.has(id));
                        const lastChoice = select.value;
                        const rankings = document.createElement("optgroup");
                        rankings.label = "Ranking charts";
                        const individual = document.createElement("optgroup");
                        individual.label = "Individual targets";
                        for (const { id, label, group } of available) {
                            (isRanking(id) ? rankings : individual).append(
                                new Option(group ? `${label} — ${group}` : label, id));
                        }
                        select.replaceChildren(...[rankings, individual].filter((group) => group.children.length));
                        if (available.some(({ id }) => id === lastChoice)) select.value = lastChoice;
                        select.disabled = add.disabled = !available.length;
                    });
                }
                for (const canvas of grid.querySelectorAll("canvas")) chartResize.unobserve(canvas);
                grid.replaceChildren(...saved.map(renderCard));
                if (!saved.length) {
                    grid.append(element("p", "dashboard-empty",
                        "Favorite a target from its page or choose Edit dashboard to add a graph."));
                }
            }

            render();
            window.addEventListener("storage", (event) => {
                if (event.key === favoriteKey) render();
            }, { signal: viewSignal });
        }

        function setupRefresh() {
            const legacy = document.getElementById("refresh-button");
            if (!legacy) return;
            const refresh = legacy instanceof HTMLButtonElement ? legacy : element("button", "", "");
            if (refresh !== legacy) {
                refresh.id = legacy.id;
                refresh.type = "button";
                legacy.replaceWith(refresh);
            }
            let paused = false;
            try {
                paused = Boolean(localStorage.getItem("noRefresh"));
            } catch { /* browser storage may be disabled */ }
            let timer;
            let current;
            let interval = Number(window.options?.step) || 300;

            function schedule() {
                clearTimeout(timer);
                if (!paused && !viewSignal.aborted && !document.hidden) timer = setTimeout(run, interval * 1000);
            }

            async function run() {
                if (paused || document.hidden || current) return;
                const request = new AbortController();
                current = request;
                const work = [refreshGraphs(request.signal)];
                document.dispatchEvent(new CustomEvent("smokeping-refresh", {
                    detail: { signal: request.signal, waitUntil: (promise) => work.push(promise) },
                }));
                await Promise.allSettled(work);
                if (current === request) {
                    current = null;
                    schedule();
                }
            }

            function label() {
                refresh.textContent = paused ? "Resume refresh" : "Pause refresh";
                refresh.title = paused ? "Automatic refresh is paused" : "Automatic refresh is running";
                refresh.dataset.paused = String(paused);
            }

            refresh.addEventListener("click", (event) => {
                event.stopImmediatePropagation();
                paused = !paused;
                try {
                    if (paused) localStorage.setItem("noRefresh", "true");
                    else localStorage.removeItem("noRefresh");
                } catch { /* the current page can still pause or resume */ }
                label();
                clearTimeout(timer);
                if (paused) {
                    current?.abort();
                    current = null;
                } else {
                    run();
                }
            }, { capture: true, signal: viewSignal });

            viewSignal.addEventListener("abort", () => {
                clearTimeout(timer);
                current?.abort();
            }, { once: true });
            document.addEventListener("smokeping-probe-step", (event) => {
                if (event.detail > 0 && event.detail !== interval) {
                    interval = event.detail;
                    if (!current) schedule();
                }
            }, { signal: viewSignal });
            document.addEventListener("visibilitychange", () => {
                if (document.hidden) {
                    clearTimeout(timer);
                    current?.abort();
                    current = null;
                } else {
                    schedule();
                }
            }, { signal: viewSignal });
            label();
            schedule();
        }

        const rankingSources = new WeakMap();
        const favoriteSeries = new WeakMap();

        async function refreshGraphs(signal) {
            const requests = new Map();
            const cards = [...main.querySelectorAll(".dashboard-card-graph, .ranking-overview")];
            await Promise.allSettled(cards.map(async (container) => {
                if (favoriteSeries.has(container)) return favoriteSeries.get(container)(signal);
                const source = rankingSources.get(container);
                if (!source) return;
                if (!requests.has(source.target)) requests.set(source.target, fetchGraphs(source.target, signal));
                const graphs = await requests.get(source.target);
                if (!signal.aborted && container.isConnected && graphs.length) return source.apply(graphs, signal);
            }));
        }

        function setupTargetMonitoring(target) {
            const detail = element("p", "target-monitoring", "");
            const badge = element("strong", "monitor-status", "Checking collection status…");
            badge.setAttribute("role", "status");
            const last = element("span", "", "");
            detail.append(badge, last);
            const anchor = heading.closest(".dashboard-heading-row") || heading;
            anchor.after(detail);
            const endpoint = new URL("monitor.cgi", targetUrl());
            endpoint.searchParams.set("target", target);
            let previous;

            async function update(signal) {
                try {
                    const response = await fetch(endpoint, { signal });
                    if (response.status === 404 && !signal?.aborted) {
                        detail.remove();
                        return;
                    }
                    if (!response.ok) throw new Error();
                    const status = await response.json();
                    if (signal?.aborted) return;
                    document.dispatchEvent(new CustomEvent("smokeping-probe-step", { detail: status.step }));
                    const label = category(status) === "without-fresh-data" ? reachabilityLabel(status)
                        : `${reachabilityLabel(status)} · ${lossPercentage(status.loss)} packet loss`;
                    const signature = `${label}:${status.last_measurement}:${status.timezone}`;
                    if (signature === previous) return;
                    previous = signature;
                    if (badge.textContent !== label) badge.textContent = label;
                    badge.dataset.state = reachabilityLabel(status);
                    last.replaceChildren();
                    if (status.last_measurement !== null) {
                        const date = new Date(status.last_measurement * 1000);
                        const label = new Intl.DateTimeFormat(undefined, {
                            timeZone: status.timezone, dateStyle: "medium", timeStyle: "short",
                        }).format(date);
                        const time = element("time", "", label);
                        time.dateTime = date.toISOString();
                        last.append(" Last measurement ", time, ` (${status.timezone})`);
                    }
                } catch {
                    if (!signal?.aborted && !previous) badge.textContent = "Collection status unavailable.";
                }
            }

            update(viewSignal);
            document.addEventListener("smokeping-refresh", (event) => {
                event.detail.waitUntil(update(event.detail.signal));
            }, { signal: viewSignal });
        }

        async function showGroup(id) {
            const catalog = await activeCatalog();
            if (viewSignal.aborted) return;
            const group = catalog?.groups?.find((entry) => entry.id === id);
            if (!group && !pageParams.has("group")) {
                if (catalog?.hosts?.some((host) => host.id === id && host.address)) setupTargetMonitoring(id);
                return;
            }
            const title = element("h1", "", group?.name ?? "Group unavailable");
            document.title = `${title.textContent} · SmokePing`;
            main.replaceChildren(title);
            if (!group) {
                main.append(element("p", "", catalog ? "This group no longer exists." : "Groups could not be loaded."));
                return;
            }
            const subgroups = catalog.groups.filter((entry) => entry.parent === id);
            const hosts = catalog.hosts.filter((host) => host.groups.includes(id));
            const overview = element("section", "dashboard-overview", "");
            main.append(overview);
            const filter = pageParams.get("status");
            setupOverview(overview, statusFilters.has(filter) ? filter : null, group,
                new Set(hosts.flatMap(host => [host.id, host.archive_id || host.id])));
            if (subgroups.length) {
                const list = element("ul", "group-subgroups", "");
                for (const child of subgroups) {
                    const item = element("li", "", "");
                    const link = element("a", "", child.name);
                    link.href = groupUrl(child.id);
                    item.append(link);
                    list.append(item);
                }
                main.append(element("h2", "", "Subgroups"), list);
            }

            const aggregates = hosts.filter(host => !host.address);
            if (!aggregates.length) return;
            main.append(element("h2", "", "Aggregate graphs"));
            const list = element("ul", "group-hosts", "");
            for (const host of aggregates) {
                const item = element("li", "", "");
                const graph = element("a", "", host.name);
                const canonical = host.archive_id || host.id;
                graph.href = targetUrl(canonical);
                item.append(graph);
                list.append(item);
            }
            main.append(list);
        }

        const memberColors = ["#0068a0", "#ba4600", "#00765a", "#883c88", "#846000", "#bd3978", "#404b58", "#287c93"];
        const memberDashes = [[], [9, 3], [2, 3], [9, 3, 2, 3], [5, 3], [12, 4], [2, 3, 5, 3]];
        function memberStroke(index) {
            return { color: memberColors[index % memberColors.length], dash: memberDashes[index % memberDashes.length] };
        }

        function memberSwatch(index) {
            const { color, dash } = memberStroke(index);
            const ns = "http://www.w3.org/2000/svg";
            const swatch = document.createElementNS(ns, "svg");
            swatch.setAttribute("class", "member-swatch");
            swatch.setAttribute("viewBox", "0 0 38 10");
            swatch.setAttribute("aria-hidden", "true");
            const path = document.createElementNS(ns, "path");
            path.setAttribute("d", "M1 5h36");
            path.setAttribute("stroke", color);
            path.setAttribute("stroke-width", "2.5");
            if (dash.length) path.setAttribute("stroke-dasharray", dash.join(" "));
            swatch.append(path);
            return swatch;
        }
        let peerLegendCount = 0;
        const plotBounds = new WeakMap();
        const rangeDrags = new WeakMap();
        const hasMeasurements = (result) => result?.members
            ? result.members.some(({ measurement }) => measurement?.series?.points.length)
            : Boolean(result?.series?.points.length);

        function drawSeries(canvas, { start, end, timezone, series, members, markers, as_of, latest_measurement, latency_metric, resolution }) {
            const width = canvas.clientWidth;
            const height = canvas.clientHeight;
            if (!width || !height) return;
            const density = Math.min(devicePixelRatio || 1, 2);
            canvas.width = Math.round(width * density);
            canvas.height = Math.round(height * density);
            const ctx = canvas.getContext("2d");
            if (!ctx) return;
            ctx.scale(density, density);
            const lines = members
                ? members.flatMap(({ id, measurement }, index) => measurement?.series && (!canvas.dataset.peer || id === canvas.dataset.peer)
                    ? [{ series: measurement.series, resolution: measurement.resolution, last: measurement.latest_measurement, ...memberStroke(index) }] : [])
                : [{ series, resolution, last: latest_measurement, color: "#2355c7" }];
            const maxLatency = lines.reduce((max, line) =>
                Math.max(max, ...line.series.points.map(([, latency]) => latency ?? -1)), -1);
            const latencyLimit = Math.max(0.1, maxLatency);
            const magnitude = 10 ** Math.floor(Math.log10(latencyLimit));
            const latencyScale = Math.ceil(latencyLimit / magnitude * 2) / 2 * magnitude;
            const peakLoss = lines.reduce((max, line) =>
                Math.max(max, ...line.series.points.map(([, , loss]) => loss ?? -1)), -1);
            const lossScale = peakLoss > 0 ? [1, 5, 10, 25, 50, 100].find(tick => tick >= peakLoss) ?? 100 : 100;
            const number = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 3 });
            const date = new Intl.DateTimeFormat(undefined, end - start > 86400
                ? { timeZone: timezone, month: "short", day: "numeric" }
                : { timeZone: timezone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
            ctx.font = "12px system-ui";
            ctx.textBaseline = "middle";
            const latencyTicks = [0, latencyScale / 2, latencyScale];
            const lossTicks = [0, lossScale / 2, lossScale];
            const labels = [...latencyTicks.map(t => number.format(t) + " ms"), ...lossTicks.map(lossPercentage)];
            const left = Math.max(34, ...labels.map(label => ctx.measureText(label).width + 9));
            const right = width - 8;
            const top = 28;
            const bottom = height - 28;
            const latencyBottom = top + (bottom - top - 42) * .60;
            const lossTop = latencyBottom + 42;
            plotBounds.set(canvas, { left, right });
            if (right <= left) return;
            const x = (at) => left + (right - left) * (at - start) / (end - start);
            const latencyY = value => latencyBottom - (latencyBottom - top) * value / latencyScale;
            const lossY = value => bottom - (bottom - lossTop) * value / lossScale;
            const boundary = (line, index) => Math.min(line.last ?? end, end, Math.max(start, line.series.origin + index * line.series.step));

            if (markers && as_of < end) {
                const from = x(Math.max(start, as_of));
                ctx.fillStyle = "#e7edf4";
                ctx.fillRect(from, top, right - from, latencyBottom - top);
                ctx.fillRect(from, lossTop, right - from, bottom - lossTop);
            }
            function axis(title, ticks, y, format, hasValues) {
                ctx.font = "600 13px system-ui";
                ctx.fillStyle = "#18223a";
                ctx.textAlign = "left";
                ctx.fillText(title, left, y(ticks.at(-1)) - 16);
                ctx.font = "12px system-ui";
                if (!hasValues) {
                    ctx.fillStyle = "#526078";
                    ctx.textAlign = "center";
                    ctx.fillText(as_of <= start ? "Awaiting samples" : "No measurements", (left + right) / 2, y(ticks[1]));
                    return;
                }
                ctx.textAlign = "right";
                for (const tick of ticks) {
                    ctx.strokeStyle = "#dce3ee";
                    ctx.beginPath();
                    ctx.moveTo(left, y(tick));
                    ctx.lineTo(right, y(tick));
                    ctx.stroke();
                    ctx.fillStyle = "#526078";
                    ctx.fillText(format(tick), left - 6, y(tick));
                }
            }
            axis(latencyLabels[latency_metric] ?? latencyLabels.median, latencyTicks, latencyY, t => number.format(t) + " ms", maxLatency >= 0);
            const groupedLoss = lines.some(line => line.series.step > line.resolution);
            axis(groupedLoss ? "Peak loss per plotted interval" : "Packet loss", lossTicks, lossY, lossPercentage, peakLoss >= 0);
            const tickCount = width >= 560 ? 4 : width >= 300 ? 3 : 2;
            ctx.textAlign = "center";
            for (let i = 0; i <= tickCount; i++) {
                const at = start + (end - start) * i / tickCount;
                const label = date.format(at * 1000);
                const margin = ctx.measureText(label).width / 2 + 2;
                ctx.fillText(label, Math.min(width - margin, Math.max(margin, x(at))), bottom + 16);
            }

            function plot(line, field, y, color) {
                const path = new Path2D();
                let previous;
                for (const point of line.series.points) {
                    const [index] = point;
                    if (point[field] == null) continue;
                    const at = x(boundary(line, index + 1));
                    const level = y(point[field]);
                    const adjacent = index === previous + 1;
                    if (field === 2) {
                        const from = x(boundary(line, index));
                        if (adjacent) path.lineTo(from, level);
                        else path.moveTo(from, level);
                        path.lineTo(at, level);
                    } else if (adjacent) {
                        path.lineTo(at, level);
                    } else {
                        path.moveTo(at, level);
                        ctx.beginPath();
                        ctx.fillStyle = color;
                        ctx.arc(at, level, 2, 0, Math.PI * 2);
                        ctx.fill();
                    }
                    previous = index;
                }
                ctx.strokeStyle = color;
                ctx.lineWidth = 2;
                ctx.setLineDash(line.dash ?? []);
                ctx.stroke(path);
            }
            for (const line of lines) {
                plot(line, 1, latencyY, line.color);
                plot(line, 2, lossY, members ? line.color : "#a54d10");
            }
            if (markers && as_of > start && as_of < end && maxLatency >= 0) {
                const from = x(Math.max(start, as_of));
                const label = "Awaiting samples";
                if (right - from > ctx.measureText(label).width + 12) {
                    ctx.fillStyle = "#40536b";
                    ctx.textAlign = "center";
                    ctx.fillText(label, (from + right) / 2, top + 12);
                }
            }
            for (const marker of markers ?? []) {
                ctx.strokeStyle = marker.color;
                ctx.lineWidth = 2;
                ctx.setLineDash(marker.latest ? [3, 3] : []);
                ctx.beginPath();
                ctx.moveTo(x(marker.at), top);
                ctx.lineTo(x(marker.at), latencyBottom);
                ctx.moveTo(x(marker.at), lossTop);
                ctx.lineTo(x(marker.at), bottom);
                ctx.stroke();
            }
            const drag = rangeDrags.get(canvas);
            if (drag) {
                ctx.fillStyle = "#2355c730";
                ctx.fillRect(Math.min(drag.from, drag.to), top, Math.abs(drag.to - drag.from), bottom - top);
            }
        }

        const chartData = new WeakMap();
        const chartResize = new ResizeObserver((entries) => {
            for (const { target } of entries) {
                if (chartData.has(target)) drawSeries(target, chartData.get(target));
            }
        });
        viewSignal.addEventListener("abort", () => chartResize.disconnect(), { once: true });

        function setupPeerLegend(canvas) {
            const field = element("fieldset", "peer-legend", "");
            const title = element("legend", "", "Show on chart");
            const options = element("div", "peer-options", "");
            field.append(title, options);
            canvas.before(field);
            field.hidden = true;
            const name = "chart-peer-" + ++peerLegendCount;
            let signature;
            field.addEventListener("change", event => {
                canvas.dataset.peer = event.target.value;
                const result = chartData.get(canvas);
                if (result) drawSeries(canvas, result);
            });
            return members => {
                field.hidden = !members?.length;
                if (field.hidden) {
                    delete canvas.dataset.peer;
                    signature = undefined;
                    return;
                }
                const keys = JSON.stringify(members.map(({ id, label }) => [id, label]));
                if (keys === signature) return;
                signature = keys;
                if (!members.some(({ id }) => id === canvas.dataset.peer)) delete canvas.dataset.peer;
                const parts = members.map(({ label }) => /^(.*) \(([^()]+)\)$/.exec(label));
                const commonName = parts.every(part => part && part[1] === parts[0][1]);
                title.textContent = commonName ? "Show on chart · " + parts[0][1] : "Show on chart";
                const peerOption = (value, fullName, text, swatch) => {
                    const label = element("label", "", "");
                    const radio = element("input", "", "");
                    radio.type = "radio";
                    radio.name = name;
                    radio.value = value;
                    radio.checked = value === (canvas.dataset.peer || "");
                    radio.setAttribute("aria-label", fullName);
                    label.title = fullName;
                    label.append(radio);
                    if (swatch) label.append(swatch);
                    label.append(element("span", "", text));
                    return label;
                };
                options.replaceChildren(peerOption("", "All peers", "All peers"), ...members.map(({id, label}, index) => {
                    const duplicate = members.some((peer, i) => i !== index && peer.label === label);
                    const fullName = duplicate ? id : label;
                    return peerOption(id, fullName, !duplicate && commonName ? parts[index][2] : fullName, memberSwatch(index));
                }));
            };
        }

        function setupSeries(container, openRange) {
            const figure = element("figure", "measurement-plot", "");
            const legend = element("figcaption", "plot-description", "");
            const canvas = element("canvas", "", "");
            canvas.setAttribute("aria-hidden", "true");
            const annotations = element("div", "measurement-annotations", "");
            figure.append(legend, canvas, annotations);
            const showPeerLegend = setupPeerLegend(canvas);
            figure.hidden = true;
            container.append(figure);
            if (openRange) {
                canvas.classList.add("chart-range-select");
                figure.append(element("p", "measurement-interval",
                    "Drag across the chart to select a time range, or use the range fields."));
                enableRangeSelection(canvas, openRange);
            }
            return (result) => {
                figure.hidden = !hasMeasurements(result) && !result?.markers;
                annotations.replaceChildren();
                if (result?.markers) {
                    const clock = new Intl.DateTimeFormat(undefined, {timeZone: result.timezone, hour: "2-digit",
                        minute: "2-digit", second: "2-digit", timeZoneName: "shortOffset"});
                    for (const marker of result.markers) {
                        const label = element("span", "", marker.label + " · " + clock.format(marker.at * 1000));
                        label.style.borderInlineStart = `3px ${marker.latest ? "dashed" : "solid"} ${marker.color}`;
                        annotations.append(label);
                    }
                    if (result.as_of < result.end) annotations.append(element("span", "awaiting-samples",
                        "Awaiting samples · " + clock.format(Math.max(result.start, result.as_of) * 1000) + " – " + clock.format(result.end * 1000)));
                }
                if (figure.hidden) {
                    chartResize.unobserve(canvas);
                    chartData.delete(canvas);
                } else {
                    showPeerLegend(result.members);
                    const data = result.members ? result.members.map(({ measurement }) => measurement) : [result];
                    const loss = data.some(member => member?.series?.step > member?.resolution)
                        ? "peak packet loss per plotted interval" : "packet loss";
                    legend.textContent = `${latencyLabels[result.latency_metric] ?? latencyLabels.median} in milliseconds and ${loss} in percent on a shared timeline.`;
                    chartData.set(canvas, result);
                    chartResize.observe(canvas);
                    drawSeries(canvas, result);
                }
            };
        }

        function enableRangeSelection(canvas, openRange) {
            const position = (event, { left, right }) =>
                Math.max(left, Math.min(right, event.clientX - canvas.getBoundingClientRect().left));
            canvas.addEventListener("pointerdown", (event) => {
                if (event.button !== 0 || event.pointerType === "touch" || !plotBounds.has(canvas)) return;
                const from = position(event, plotBounds.get(canvas));
                canvas.setPointerCapture(event.pointerId);
                rangeDrags.set(canvas, { pointer: event.pointerId, from, to: from });
            });
            canvas.addEventListener("pointermove", (event) => {
                const drag = rangeDrags.get(canvas);
                const result = chartData.get(canvas);
                if (drag?.pointer !== event.pointerId || !result) return;
                drag.to = position(event, plotBounds.get(canvas));
                drawSeries(canvas, result);
            });
            function clear(event) {
                const drag = rangeDrags.get(canvas);
                if (drag?.pointer !== event.pointerId) return;
                rangeDrags.delete(canvas);
                const result = chartData.get(canvas);
                if (!result) return;
                const bounds = plotBounds.get(canvas);
                const to = position(event, bounds);
                drawSeries(canvas, result);
                if (event.type !== "pointerup" || Math.abs(to - drag.from) < 8 || bounds.right <= bounds.left) return;
                const instant = (x) => result.start + (result.end - result.start) *
                    (x - bounds.left) / (bounds.right - bounds.left);
                const start = Math.floor(instant(Math.min(to, drag.from)));
                const end = Math.ceil(instant(Math.max(to, drag.from)));
                if (start < end) openRange({ start, end });
            }
            canvas.addEventListener("pointerup", clear);
            canvas.addEventListener("pointercancel", clear);
            canvas.addEventListener("lostpointercapture", clear);
        }

        async function measurements(params = {}, signal) {
            const url = new URL("measurements.cgi", targetUrl());
            url.search = new URLSearchParams(params);
            const response = await fetch(url, { signal });
            const result = await response.json();
            if (!response.ok) throw Object.assign(new Error(result.error), { field: result.field });
            return result;
        }

        function setupMemberStats(container, titleTag) {
            const latencyLabel = "Average median latency";
            const lossLabel = "Average packet loss";
            const section = element("section", "measurement-members", "");
            const header = element("div", "measurement-member-header", "");
            header.setAttribute("aria-hidden", "true");
            const columns = element("div", "measurement-member-metrics", "");
            columns.append(element("span", "", latencyLabel), element("span", "", lossLabel));
            header.append(element("span", "", "Host"), columns);
            const list = element("ul", "measurement-member-list", "");
            list.setAttribute("aria-label", "Aggregate graph members");
            section.append(element(titleTag, "", "Per-host statistics"), header, list);
            section.hidden = true;
            container.append(section);

            return (members) => {
                section.hidden = !members?.length;
                if (section.hidden) return;
                const rows = members.map(({ label, measurement }, index) => {
                    const row = element("li", "", "");
                    const host = element("strong", "measurement-member-key", label);
                    host.prepend(memberSwatch(index));
                    row.append(host);
                    if (!measurement) {
                        row.append(element("span", "measurement-member-coverage", "No archive available"));
                        return row;
                    }
                    const metrics = element("dl", "measurement-member-metrics", "");
                    const { latency_ms, loss_percent, latency_intervals, loss_intervals, samples } = measurement;
                    for (const [label, value, count] of [
                        [latencyLabel, latency_ms === null ? null : `${latencyNumber.format(latency_ms)} ms`, latency_intervals],
                        [lossLabel, loss_percent === null ? null : lossPercentage(loss_percent), loss_intervals],
                    ]) {
                        const entry = element("div", "", "");
                        const detail = element("dd", "", "");
                        const coverage = samples
                            ? `${coverageNumber.format(count)} of ${coverageNumber.format(samples)} intervals`
                            : "No completed intervals";
                        detail.append(
                            element("strong", "measurement-member-value", value ?? "No samples"),
                            element("span", "measurement-member-coverage", coverage),
                        );
                        entry.append(element("dt", "", label), detail);
                        metrics.append(entry);
                    }
                    row.append(metrics);
                    return row;
                });
                if (list.textContent !== rows.map((row) => row.textContent).join("")) {
                    list.replaceChildren(...rows);
                }
            };
        }

        function setupMeasurementSummary(container, titleTag = "h3", openRange) {
            let measurementQuery;
            const section = element("section", "measurement-summary", "");
            const title = element(titleTag, "", "Graph summary");
            const status = element("p", "", "Loading measurements…");
            status.setAttribute("role", "status");
            const content = element("div", "measurement-content", "");
            content.hidden = true;
            const range = element("p", "measurement-range", "");
            const stats = element("dl", "measurement-stats", "");
            const latencyTitle = element("dt", "", "");
            const values = [latencyTitle, element("dt", "", "Average packet loss"), element("dt", "", "Peak interval loss")].map((label) => {
                const metric = element("div", "", "");
                const value = element("dd", "", "");
                metric.append(label, value);
                stats.append(metric);
                return value;
            });
            const interval = element("p", "measurement-interval", "");
            const chartNote = element("p", "measurement-interval", "");
            content.append(range, stats, interval, chartNote);
            section.append(title, status, content);
            container.append(section);
            const plot = setupSeries(container, openRange);
            const showMembers = setupMemberStats(container, titleTag);

            function showMessage(message) {
                status.textContent = message;
                content.hidden = true;
                plot(null);
                showMembers();
            }

            return async (target, selected, signal) => {
                if (viewSignal.aborted || signal?.aborted || !container.isConnected) return;
                measurementQuery?.abort();
                const request = new AbortController();
                measurementQuery = request;
                if (!signal) showMessage("Loading measurements…");
                const lifetime = signal ? AbortSignal.any([signal, viewSignal, request.signal])
                    : AbortSignal.any([viewSignal, request.signal]);
                try {
                    const result = await measurements({ target, ...selected, series: 1 }, lifetime);
                    if (lifetime.aborted || !container.isConnected) return;
                    if (result.unavailable) {
                        showMessage("Archived measurements are unavailable for this graph.");
                        return;
                    }

                    const dateOptions = {
                        timeZone: result.timezone, year: "numeric", month: "short", day: "numeric",
                        hour: "2-digit", minute: "2-digit", second: "2-digit",
                    };
                    const date = new Intl.DateTimeFormat(undefined, dateOptions);
                    const withOffset = new Intl.DateTimeFormat(undefined, { ...dateOptions, timeZoneName: "shortOffset" });
                    const start = new Date(result.start * 1000);
                    const end = new Date(result.end * 1000);
                    const offset = (instant) => withOffset.formatToParts(instant).find((part) => part.type === "timeZoneName")?.value;
                    const startOffset = offset(start);
                    const endOffset = offset(end);
                    const timeRange = startOffset === endOffset
                        ? [date.formatRange(start, end), startOffset].filter(Boolean).join(" · ")
                        : `${withOffset.format(start)} – ${withOffset.format(end)}`;
                    if (range.textContent !== timeRange) range.textContent = timeRange;

                    const eventMarkers = openRange ? [["route_at", "Trace observation", "#713fb1"], ["alert_at", "Alert", "#a12d39"],
                        ["recovered_at", "Recovery", "#17704e"], ["check_at", "Traceroute check", "#713fb1"]]
                        .filter(([key]) => /^\d{1,10}$/.test(pageParams.get(key) ?? ""))
                        .map(([key, label, color]) => ({ at: Number(pageParams.get(key)), label, color })) : [];
                    if (eventMarkers.length && result.series) {
                        result.markers = eventMarkers.filter(({ at }) => at >= result.start && at <= result.end);
                        if (result.latest_measurement != null) result.markers.push({ at: result.latest_measurement,
                            label: "Latest measurement in window", color: "#294354", latest: true });
                    }
                    const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
                    const metric = latencyLabels[result.latency_metric] ?? latencyLabels.median;
                    const latencyLabel = `Average ${metric[0].toLowerCase() + metric.slice(1)}`;
                    if (latencyTitle.textContent !== latencyLabel) latencyTitle.textContent = latencyLabel;
                    const aggregate = Boolean(result.members);
                    stats.hidden = interval.hidden = aggregate;
                    if (!aggregate) {
                        const statsForRange = [
                            result.latency_ms == null ? "No measurements" : `${latencyNumber.format(result.latency_ms)} ms`,
                            result.loss_percent == null ? "No measurements" : lossPercentage(result.loss_percent),
                            result.peak_loss_percent == null ? "No measurements" : lossPercentage(result.peak_loss_percent),
                        ];
                        statsForRange.forEach((value, index) => {
                            if (values[index].textContent !== value) values[index].textContent = value;
                        });
                        const elapsed = result.markers ? Math.max(0, Math.floor(Math.min(result.end, result.as_of) / result.resolution)
                            - Math.floor(result.start / result.resolution)) : result.samples;
                        const coverage = count => `${number.format(count)} of ${number.format(elapsed)} ${result.markers ? "elapsed intervals" : "intervals"}`;
                        const cadence = result.resolution < 60 ? `${number.format(result.resolution)} s` : `${number.format(result.resolution / 60)} min`;
                        let detail = result.markers ? "No elapsed archive intervals" : "No completed intervals";
                        if (elapsed) detail = result.latency_intervals === result.loss_intervals
                            ? `Coverage ${coverage(result.loss_intervals)}`
                            : `Latency coverage ${coverage(result.latency_intervals)} · Loss coverage ${coverage(result.loss_intervals)}`;
                        interval.textContent = `${detail} · Archive interval ${cadence}`;
                    }
                    const fallback = selected.metric && selected.metric !== (result.latency_metric ?? "median");
                    chartNote.hidden = !fallback;
                    if (fallback) {
                        chartNote.textContent = "Individual ping timings are unavailable at this resolution. The graph shows median latency and packet loss.";
                    }
                    plot(result);
                    showMembers(result.members);
                    status.textContent = hasMeasurements(result) || (result.markers && result.as_of < result.start) ? "" : "No archived samples in this range.";
                    content.hidden = false;
                    return result;
                } catch (error) {
                    if (!lifetime.aborted) {
                        const message = error.field ? error.message : "The measurement summary is unavailable.";
                        if (signal && !content.hidden) status.textContent = message;
                        else showMessage(message);
                    }
                }
            };
        }

        function setupZoom(container, target) {
            const form = element("form", "chart-range-form", "");
            const help = element("p", "chart-range-help", "Use YYYY-MM-DD HH:mm (24-hour time), an explicit UTC offset, Unix seconds, or now.");
            help.id = "chart-range-help";
            const error = element("p", "chart-range-error", "");
            error.id = "chart-range-error";
            error.setAttribute("role", "alert");
            error.hidden = true;
            const layout = element("div", "chart-range-fields", "");
            const selectedRange = { start: pageParams.get("start") || "now-3h", end: pageParams.get("end") || "now" };
            const fields = new Map();
            for (const [name, label] of [["start", "Start time"], ["end", "End time"]]) {
                const input = element("input", "", "");
                input.id = "chart-" + name;
                input.name = name;
                input.value = selectedRange[name];
                input.required = true;
                input.setAttribute("aria-describedby", help.id);
                fields.set(name, input);
                const wrapper = element("label", "", label);
                wrapper.htmlFor = input.id;
                wrapper.append(input);
                layout.append(wrapper);
            }
            const submit = element("button", "dashboard-action", "Apply range");
            submit.type = "submit";
            layout.append(submit);
            form.append(help, layout, error);
            form.noValidate = true;
            container.append(form);

            function openRange({ start, end }) {
                const next = historyLink(target, start, end);
                for (const key of ["hierarchy", "route_at", "alert_at", "recovered_at", "check_at"]) {
                    if (pageParams.has(key)) next.searchParams.set(key, pageParams.get(key));
                }
                location.assign(next);
            }

            const update = setupMeasurementSummary(container, "h2", openRange);
            measurements({}, viewSignal).then(({ timezone }) => {
                help.textContent = `Time zone: ${timezone}. Use YYYY-MM-DD HH:mm (24-hour time), ` +
                    "a date and time with a UTC offset, Unix seconds, now, or a relative time such as now-3h.";
                const formatter = new Intl.DateTimeFormat("en-CA", {
                    timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
                    hourCycle: "h23", hour: "2-digit", minute: "2-digit", second: "2-digit",
                    timeZoneName: "longOffset",
                });
                for (const [name, input] of fields) {
                    if (input.value !== selectedRange[name] || !/^\d+$/.test(input.value)) continue;
                    const date = Object.fromEntries(formatter.formatToParts(Number(input.value) * 1000)
                        .map(({ type, value }) => [type, value]));
                    const offset = date.timeZoneName.slice(3) || "+00:00";
                    input.value = `${date.year}-${date.month}-${date.day} ${date.hour}:${date.minute}:${date.second}${offset}`;
                }
            }).catch(() => {});
            update(target, selectedRange);
            document.addEventListener("smokeping-refresh", (event) => {
                event.detail.waitUntil(update(target, selectedRange, event.detail.signal));
            }, { signal: viewSignal });

            form.addEventListener("submit", async (event) => {
                event.preventDefault();
                if (submit.disabled) return;
                const submitted = Object.fromEntries([...fields].map(([name, input]) => [name, input.value]));
                const edited = () => [...fields].some(([name, input]) => input.value !== submitted[name]);
                for (const input of fields.values()) {
                    input.removeAttribute("aria-invalid");
                    input.setAttribute("aria-describedby", help.id);
                }
                error.hidden = true;
                submit.disabled = true;
                try {
                    const validated = await measurements({ ...submitted, validate: 1 }, viewSignal);
                    if (!viewSignal.aborted && !edited()) openRange(validated);
                } catch (failure) {
                    if (viewSignal.aborted || edited()) return;
                    const input = fields.get(failure.field);
                    error.textContent = input
                        ? `${input.name === "start" ? "Start time" : "End time"}. ${failure.message}`
                        : "The range could not be checked. Try again.";
                    error.hidden = false;
                    if (input) {
                        input.setAttribute("aria-invalid", "true");
                        input.setAttribute("aria-describedby", `${help.id} ${error.id}`);
                        input.focus();
                    }
                } finally {
                    submit.disabled = false;
                }
            });
        }

        setupRefresh();
        for (const node of main.querySelectorAll("h1, h2, h3")) {
            if (node !== heading && !node.textContent.trim()) node.remove();
        }

        const targetId = pageParams.get("target");
        const statusFilter = pageParams.get("status");
        if (!targetId && !pageParams.has("group") && statusFilters.has(statusFilter)) {
            heading.textContent = statusFilters.get(statusFilter);
            document.title = `${heading.textContent} · SmokePing`;
            const section = element("section", "dashboard-overview", "");
            main.replaceChildren(heading, section);
            setupOverview(section, statusFilter);
            return;
        }
        if (pageParams.has("group")) {
            showGroup(pageParams.get("group"));
            return;
        }
        if (!targetId && !pageParams.has("filter") && !pageParams.has("displaymode")) {
            setupHome();
            return;
        }
        if (!targetId && pageParams.has("filter")) {
            const links = [...document.querySelectorAll(".sidebar-menu a[href*='target=']")].filter((link) => {
                const id = routeParams(new URL(link.href)).get("target");
                return id && !id.startsWith("_");
            });
            const list = element("ul", "group-hosts", "");
            for (const link of links) {
                const item = element("li", "", "");
                item.append(link.cloneNode(true));
                list.append(item);
            }
            heading.textContent = "Matching targets";
            main.replaceChildren(heading, links.length ? list : element("p", "", "No matching targets."));
            return;
        }

        if (!heading.textContent.trim()) {
            if (main.querySelector(".overview h1")) heading.remove();
            else heading.textContent = targetId ? "Monitoring target" : "Monitoring targets";
        }

        if (isRanking(targetId)) {
            const chartHeading = main.querySelector(".overview h1");
            if (chartHeading?.textContent.trim()) addFavoriteButton(targetId, chartHeading);
            if (targetId === "_charts.loss") {
                const wrap = element("div", "ranking-overview dashboard-card-graph", "Loading packet loss ranking…");
                const overview = main.querySelector(".overview");
                for (const panel of overview.querySelectorAll(".panel")) panel.remove();
                overview.append(wrap);
                const apply = (items) => {
                    if (items.length) renderRanking(wrap, items);
                    else wrap.textContent = "No packet loss samples in the last 3 hours.";
                };
                rankingSources.set(wrap, { target: targetId, apply });
                fetchGraphs(targetId, viewSignal).then(apply).catch(() => {
                    if (!viewSignal.aborted) wrap.textContent = "Packet loss ranking is unavailable.";
                });
                return;
            }
            const graphs = graphsFromPage(document, targetUrl(targetId));
            const ranking = main.querySelector(".overview");
            if (ranking) {
                const wrap = element("div", "ranking-overview dashboard-card-graph", "");
                for (const panel of ranking.querySelectorAll(".panel")) panel.remove();
                ranking.append(wrap);
                renderRanking(wrap, graphs);
                rankingSources.set(wrap, { target: targetId, apply: (fresh, signal) => renderRanking(wrap, fresh, signal) });
            }
            return;
        }

        if (targetId === "_charts") {
            const source = targetUrl(targetId);
            const ids = new Map([...rankingLabels].map(([id, label]) => [label, id]));
            const panels = new Map();
            main.querySelector(".overview")?.classList.add("charts-index");

            function chartPanels(root) {
                return [...root.querySelectorAll(".overview .panel")].flatMap((panel) => {
                    const title = panel.querySelector(".panel-heading h2");
                    const id = title?.dataset.chartId ? "_charts." + title.dataset.chartId : ids.get(title?.textContent.trim());
                    return id ? [{ id, panel, title }] : [];
                });
            }

            function previewGraphs(panel) {
                return readGraphs(panel.querySelectorAll("a[data-graph-seconds]"), source)
                    .map((graph) => ({ ...graph, label: "" }));
            }

            for (const { id, panel, title } of chartPanels(main)) {
                const graphs = previewGraphs(panel);
                const link = element("a", "", id === "_charts.loss"
                    ? "View packet loss ranking by percentage" : title.textContent.trim());
                link.href = targetUrl(id);
                title.replaceChildren(link);
                panel.replaceChildren(title.parentElement);
                if (id !== "_charts.loss") {
                    const body = element("div", "panel-body", "");
                    panel.append(body);
                    panels.set(id, body);
                    renderRanking(body, graphs);
                }
            }
            document.addEventListener("smokeping-refresh", (event) => {
                const { signal } = event.detail;
                const refresh = fetchPage(source, signal).then((page) => {
                    if (signal.aborted || viewSignal.aborted) return;
                    return Promise.allSettled(chartPanels(page).map(({ id, panel }) => {
                        const body = panels.get(id);
                        if (body) return renderRanking(body, previewGraphs(panel), signal);
                    }));
                });
                event.detail.waitUntil(refresh);
            }, { signal: viewSignal });
            return;
        }

        if (!targetId) return;
        main.querySelector(".details")?.remove();
        const overview = main.querySelector(".overview");
        if (overview && !overview.textContent.trim() && !overview.firstElementChild) overview.hidden = true;
        const details = element("section", "details dashboard-graphs", "");
        const loading = element("p", "dashboard-status", "Loading graph…");
        loading.setAttribute("role", "status");
        details.append(loading);
        main.append(details);

        targetGraphs(targetId, viewSignal).then((presets) => {
            if (viewSignal.aborted) return;
            if (!presets.length) {
                details.remove();
                showGroup(targetId);
                return;
            }
            loading.remove();
            const breadcrumb = element("p", "dashboard-breadcrumb", "Monitoring / Targets");
            heading.before(breadcrumb);
            addFavoriteButton(targetId);
            setupTargetMonitoring(targetId);
            if (pageParams.get("displaymode") === "n") setupZoom(details, targetId);
            else setupPresets(details, presets);
            if (presets[0].direct) {
                details.dataset.traceReady = "true";
                details.dataset.traceTarget = presets[0].targetLabel || targetId;
                document.dispatchEvent(new CustomEvent("smokeping-target-view", {
                    detail: { signal: viewSignal, openTrace },
                }));
                if (location.hash === "#traceroute-history") main.querySelector("#traceroute-history")?.scrollIntoView();
            }
        }).catch(() => {
            if (!viewSignal.aborted) loading.textContent = "Graph configuration is temporarily unavailable.";
        });

        function setupPresets(details, presets) {
            const toolbar = element("div", "graph-toolbar", "");
            const title = element("h2", "graph-title", "Latency and packet loss");
            const controls = element("div", "graph-ranges", "");
            controls.setAttribute("role", "group");
            controls.setAttribute("aria-label", "Graph time range");
            toolbar.append(title, controls);
            details.prepend(toolbar);

            const chart = element("div", "preset-chart", "");
            const openRange = element("a", "dashboard-action chart-open-range", "Open custom range");
            const buttons = presets.map(({ range, source }, index) => {
                const control = button(source ? `${source} · ${range}` : range, () => selectRange(index));
                control.classList.add("graph-range");
                control.setAttribute("aria-controls", "target-measurement-chart");
                controls.append(control);
                return control;
            });
            chart.id = "target-measurement-chart";
            details.append(chart);
            const update = setupMeasurementSummary(chart);
            chart.append(openRange);
            let selected;

            async function updatePreset(signal) {
                const preset = presets[selected];
                const result = await update(preset.target, { start: "now-" + preset.seconds + "s", end: "now" }, signal);
                if (result && presets[selected] === preset) {
                    openRange.href = chartLink(preset.href, result);
                }
            }

            function selectRange(index) {
                selected = index;
                buttons.forEach((control, number) => {
                    control.setAttribute("aria-pressed", String(number === index));
                });
                openRange.href = presets[index].href;
                updatePreset();
            }
            document.addEventListener("smokeping-refresh", (event) => {
                event.detail.waitUntil(updatePreset(event.detail.signal));
            }, { signal: viewSignal });
            selectRange(0);
        }
    }
})();
