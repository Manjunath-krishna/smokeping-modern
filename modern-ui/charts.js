// Each dashboard view owns its canvas state and disconnects observers on navigation.
window.createSmokePingCharts = function ({ element, viewSignal, latencyLabels, lossPercentage }) {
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
                const clock = new Intl.DateTimeFormat(undefined, {timeZone: result.timezone, month: "short", day: "numeric", hour: "2-digit",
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

    return { setupSeries, memberSwatch, hasMeasurements, unobserve: canvas => chartResize.unobserve(canvas) };
};
