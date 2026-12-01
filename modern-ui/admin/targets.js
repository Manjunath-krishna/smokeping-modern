(() => {
    const requested = new URLSearchParams(location.search).get("view");
    const view = requested === "groups" ? "groups" : "hosts";
    const pages = {
        hosts: ["Hosts", "Create one monitored host, then assign it to as many groups as needed."],
        groups: ["Groups", "Use groups to organize dashboard targets. Removing a group leaves its hosts in SmokePing."],
    };
    const [title, intro] = pages[view];
    const get = (id) => document.getElementById(id);
    const form = get("target-form");
    const fields = form.elements;
    const editor = get("target-editor");
    const save = form.querySelector('button[type="submit"]');
    const status = get("target-status");
    const discard = get("discard-targets");
    const cancel = get("cancel-target-edit");
    const filter = get("target-filter");
    const measurements = get("target-measurements");
    const table = get("targets-table");
    const rows = table.tBodies[0];
    let inventory = { items: [], groups: [], hosts: [] };
    let selected = {};
    let action = "create";
    let checking = true;
    let actionMessage = "";
    let loaded = false;
    let submitted = false;
    let dirty = false;
    let progressTimer;
    let requestFailed = false;
    const draftKey = `smokeping.admin.${view}.draft`;

    function warnBeforeLeaving(event) {
        event.preventDefault();
        event.returnValue = "";
    }

    function setDirty(value) {
        dirty = value;
        if (value) window.addEventListener("beforeunload", warnBeforeLeaving);
        else window.removeEventListener("beforeunload", warnBeforeLeaving);
        try {
            if (!value) sessionStorage.removeItem(draftKey);
            else sessionStorage.setItem(draftKey, JSON.stringify({
                action, id: selected.id, name: fields.name.value, address: fields.address.value,
                ipv6: fields.ipv6.checked, parent: fields.parent.value, groups: new FormData(form).getAll("groups"),
            }));
        } catch { /* edits remain in the form when storage is unavailable */ }
    }

    function restoreDraft() {
        try {
            const draft = JSON.parse(sessionStorage.getItem(draftKey));
            if (!draft || !["create", "edit"].includes(draft.action)) return;
            const entry = inventory.items.find((item) => item.id === draft.id);
            if (draft.action === "edit" && !entry) return;
            edit(draft.action, { ...entry, ...draft, probe: draft.ipv6 ? "FPing6" : "FPing" });
            setDirty(true);
            editor.open = true;
        } catch { /* stale drafts can be ignored */ }
    }

    document.addEventListener("smokeping-session-expired", () => {
        window.removeEventListener("beforeunload", warnBeforeLeaving);
    });

    document.title = `${title} · SmokePing`;
    get("target-title").textContent = title;
    get("target-intro").textContent = intro;

    function add(text, listener, name) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "dashboard-action";
        button.textContent = text;
        if (name) button.setAttribute("aria-label", name);
        button.addEventListener("click", listener);
        return button;
    }

    function message(text, failed = false) {
        if (status.textContent !== text) status.textContent = text;
        status.hidden = !text;
        status.dataset.error = String(failed);
    }

    function awaitingSample(host) {
        return !host.pending && host.address && (!host.monitoring || host.monitoring.state === "Waiting for data");
    }

    function renderHostNext() {
        if (view !== "hosts") return;
        const waiting = inventory.hosts.filter(awaitingSample);
        const collecting = inventory.hosts.filter((host) => !host.pending && host.monitoring?.state === "Collecting");
        const failure = requestFailed || inventory.state === "rejected";
        const active = collecting[0];
        let title, next;
        if (checking) {
            title = "Checking capacity";
            next = "Wait for the timing check. Active hosts continue to collect while the proposal is checked.";
        } else if (failure) {
            title = "Host change needs attention";
            next = inventory.measurements?.some((check) => check.required > check.interval)
                ? "Review the minimum intervals below. Increase the interval for the affected probe or reduce its workload, then retry. Your host details are still in the form."
                : "Review the message above, correct the host details, and save again.";
        } else if (inventory.pending) {
            title = "Saved · Restart required";
            next = "Restart SmokePing to activate the saved changes, or discard them to keep the current configuration.";
        } else if (waiting.length) {
            title = "Waiting for the first sample";
            const subject = waiting.length === 1 ? `${waiting[0].name} is` : `${waiting.length} hosts are`;
            next = `${subject} awaiting a first check. This page updates when measurements arrive.`;
        } else if (active) {
            title = "First measurement received";
            next = collecting.length === 1 ? `Open the graph for ${active.name} to see its measurements.`
                : "Choose a collecting host below to open its graph.";
        } else {
            title = inventory.hosts.length ? "Review host status" : "Add your first host";
            next = inventory.hosts.length ? "Check the latest measurement below or open a host graph for more detail."
                : "Enter a name and an address in the host form, then save to check capacity.";
        }
        const stage = get("host-stage");
        const instruction = get("host-next-action");
        if (stage.textContent !== title) stage.textContent = title;
        if (instruction.textContent !== next) instruction.textContent = next;
        get("host-next").hidden = false;
        get("activate-hosts").hidden = checking || failure || !inventory.pending;
        get("edit-host-details").hidden = checking || (!failure && inventory.hosts.length > 0);
        get("host-timing").hidden = !failure || !inventory.measurements?.some((check) => check.required > check.interval);
        const graph = get("first-host-graph");
        graph.hidden = title !== "Collecting" || collecting.length !== 1;
        if (!graph.hidden) graph.href = "../?" + new URLSearchParams({ target: active.id });
    }

    function groupPath(id) {
        const names = [];
        const seen = new Set();
        let group = inventory.groups.find((entry) => entry.id === id);
        while (group && !seen.has(group.id)) {
            seen.add(group.id);
            names.unshift(group.name);
            group = inventory.groups.find((entry) => entry.id === group.parent);
        }
        return names.join(" / ");
    }

    function hostLink(cell, item) {
        if (!item.pending) {
            const link = document.createElement("a");
            link.href = "../?" + new URLSearchParams({ target: item.id });
            link.textContent = item.name;
            cell.append(link);
        } else {
            cell.textContent = item.name;
        }
    }

    function renderInventory() {
        const query = filter.value.trim().toLowerCase();
        rows.replaceChildren();
        function row(texts) {
            if (!texts.some((text) => text.toLowerCase().includes(query))) return null;
            return rows.insertRow();
        }
        if (view === "hosts") {
            for (const item of inventory.items.filter(({ kind }) => kind === "host")) {
                const groups = (item.groups ?? []).map(groupPath).join(", ");
                const tr = row([item.name, item.address, groups]);
                if (!tr) continue;
                const host = document.createElement("th");
                host.scope = "row";
                hostLink(host, item);
                tr.append(host);
                const controls = tr.insertCell();
                controls.className = "inventory-actions";
                if (item.editable && !item.removed) controls.append(
                    add("Edit", () => edit("edit", item), `Edit ${item.name}`),
                    add("Delete", () => edit("delete", item), `Delete ${item.name}`),
                );
                if (!item.pending) {
                    const alerts = document.createElement("a");
                    alerts.className = "dashboard-action";
                    alerts.textContent = "Alerts";
                    alerts.href = "alerts.html?" + new URLSearchParams({ host: item.id });
                    alerts.setAttribute("aria-label", `Alerts for ${item.name}`);
                    controls.append(alerts);
                }
                tr.insertCell().textContent = item.address || "—";
                tr.insertCell().textContent = groups || "Ungrouped";
                tr.insertCell().textContent = item.removed ? "Removal pending" : item.pending ? "Pending restart" : "Active";
                const measurement = tr.insertCell();
                if (item.monitoring) {
                    const state = document.createElement("strong");
                    state.className = "monitor-status";
                    state.dataset.state = item.monitoring.state;
                    state.textContent = awaitingSample(item) ? "Waiting for the first sample" : item.monitoring.state;
                    measurement.append(state);
                    if (item.monitoring.last_measurement !== null) {
                        const time = document.createElement("time");
                        const last = new Date(item.monitoring.last_measurement * 1000);
                        time.dateTime = last.toISOString();
                        time.textContent = new Intl.DateTimeFormat(undefined, {
                            timeZone: inventory.timezone, dateStyle: "medium", timeStyle: "short",
                        }).format(last);
                        measurement.append(time);
                    }
                } else {
                    measurement.textContent = item.pending ? "Awaiting activation"
                        : awaitingSample(item) ? "Waiting for the first sample" : "—";
                }
            }
        } else if (view === "groups") {
            for (const group of inventory.groups) {
                const parent = groupPath(group.parent);
                const tr = row([group.name, parent]);
                if (!tr) continue;
                tr.insertCell().textContent = group.name;
                tr.insertCell().textContent = parent || "—";
                tr.insertCell().textContent = inventory.hosts.filter((host) => host.groups.includes(group.id)).length;
                tr.insertCell().append(add("Edit", () => edit("edit", group)), add("Delete", () => edit("delete", group)));
            }
        }
        get("target-empty").hidden = rows.children.length > 0;
    }

    function renderMeasurements(checks) {
        measurements.replaceChildren();
        measurements.hidden = !checks.length;
        for (const check of checks) {
            const item = document.createElement("li");
            const duration = check.incomplete ? "did not finish within" : "took";
            item.textContent = `${check.label} ${duration} ${check.seconds.toFixed(2)} seconds. ` +
                `Interval ${check.interval}s, minimum ${check.incomplete ? "at least " : ""}${check.required}s.`;
            measurements.append(item);
        }
    }

    function setOptions() {
        const parent = fields.parent.value;
        const groups = inventory.groups.map((item) => new Option(groupPath(item.id), item.id));
        fields.parent.replaceChildren(new Option("No parent", ""), ...groups.map((option) => option.cloneNode(true)));
        fields.parent.value = Array.from(fields.parent.options).some(({ value }) => value === parent) ? parent : "";
        const groupContainer = get("host-group-options");
        const checked = new Set(Array.from(groupContainer.querySelectorAll("input:checked"), ({ value }) => value));
        groupContainer.replaceChildren();
        for (const item of inventory.groups) {
            const label = document.createElement("label");
            label.className = "admin-checkbox";
            const box = document.createElement("input");
            box.type = "checkbox";
            box.name = "groups";
            box.value = item.id;
            box.checked = checked.has(item.id);
            label.append(box, ` ${groupPath(item.id)}`);
            groupContainer.append(label);
        }
        if (!inventory.groups.length) groupContainer.textContent = "No groups yet. Create one in Groups.";
    }

    function mode() {
        const deleting = action === "delete";
        const editingHost = view === "hosts" && !deleting;
        const editingGroup = view === "groups" && !deleting;
        get("display-name-field").hidden = deleting;
        get("target-parent-field").hidden = !editingGroup;
        get("address-fields").hidden = !editingHost;
        get("host-groups").hidden = !editingHost;
        fields.name.required = editingHost || editingGroup;
        fields.address.required = editingHost;
        cancel.hidden = action === "create";
        const verb = view === "hosts" ? "host" : "group";
        get("target-summary").textContent = selected.id ? `${deleting ? "Remove" : "Edit"} ${selected.name}` : `Add ${verb}`;
        get("target-action").textContent = selected.id ? selected.name : `New ${verb}`;
        save.textContent = deleting ? `Delete ${verb}` : editingHost ? "Save host" : "Save group";
        get("target-effect").textContent = deleting
            ? (view === "hosts" ? "Monitoring stops after restart. Existing measurement files and traceroute history are kept."
                : "Hosts stay monitored. Child groups move up one level.")
            : editingHost ? "New hosts and address changes must pass the timing check before they can be applied."
                : "";
        save.disabled = checking;
    }

    function edit(next, item = {}) {
        if (dirty && !window.confirm("Discard your unsaved changes?")) return;
        setDirty(false);
        action = next;
        selected = item;
        fields.name.value = item.name || "";
        fields.address.value = item.address || "";
        fields.ipv6.checked = item.probe === "FPing6";
        fields.parent.value = item.parent || "";
        for (const box of get("host-group-options").querySelectorAll("input")) {
            box.checked = (item.groups ?? []).includes(box.value);
        }
        mode();
        if (item.id) {
            editor.open = true;
            editor.scrollIntoView({ block: "nearest" });
            (action === "edit" ? fields.name : save).focus();
        }
    }

    async function api(options, progress = false) {
        const response = await SmokeAdmin.request(progress ? "targets.cgi?progress=1" : "targets.cgi", options);
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || "Inventory is temporarily unavailable.");
        return result;
    }

    function scheduleProgress() {
        clearTimeout(progressTimer);
        if (checking && !document.hidden) progressTimer = setTimeout(checkProgress, 2000);
        else if (view === "hosts" && !document.hidden && inventory.hosts.some(awaitingSample)) {
            progressTimer = setTimeout(checkSamples, 4000);
        }
    }

    async function checkSamples() {
        try {
            const response = await SmokeAdmin.request("../monitor.cgi?overview=targets");
            if (!response.ok || checking || document.hidden || rows.contains(document.activeElement)) return;
            const latest = new Map((await response.json()).hosts.map((host) => [host.id, host]));
            if (checking || document.hidden || rows.contains(document.activeElement)) return;
            for (const host of inventory.hosts) {
                if (latest.has(host.id)) host.monitoring = latest.get(host.id);
            }
            renderInventory();
            renderHostNext();
        } catch {
            // The existing status remains visible until the next successful refresh.
        } finally {
            scheduleProgress();
        }
    }

    async function checkProgress() {
        if (document.hidden || !checking) return;
        try {
            const result = await api(undefined, true);
            if (!["queued", "checking"].includes(result.state)) {
                if (document.hidden || rows.contains(document.activeElement) ||
                    document.activeElement?.closest("#host-group-options, #target-parent")) {
                    message(result.message);
                } else {
                    await load();
                    return;
                }
            }
        } catch (error) {
            message(error.message, true);
        }
        scheduleProgress();
    }

    document.addEventListener("visibilitychange", scheduleProgress);

    async function load() {
        try {
            inventory = await api();
            const draftGroups = dirty ? new Set(new FormData(form).getAll("groups")) : null;
            const draftParent = fields.parent.value;
            setOptions();
            if (draftGroups) {
                fields.parent.value = draftParent;
                for (const box of get("host-group-options").querySelectorAll("input")) box.checked = draftGroups.has(box.value);
            }
            renderInventory();
            renderMeasurements(inventory.measurements);
            checking = ["queued", "checking"].includes(inventory.state);
            discard.hidden = !inventory.pending;
            discard.disabled = checking;
            if (checking) {
                message("Checking the proposed target configuration. This can take a few minutes.");
            } else {
                message(actionMessage || inventory.message, !actionMessage && inventory.state === "rejected");
                actionMessage = "";
            }
            editor.hidden = false;
            renderHostNext();
            scheduleProgress();
            if (submitted && !checking) {
                submitted = false;
                if (inventory.state !== "rejected") {
                    setDirty(false);
                    edit("create");
                }
            }
            if (!loaded) {
                loaded = true;
                const first = view === "hosts" && !inventory.hosts.length;
                get("first-host-help").hidden = !first;
                if (first || new URLSearchParams(location.search).has("add")) editor.open = true;
                restoreDraft();
            }
        } catch (error) {
            message(error.message, true);
            checking = false;
        }
        mode();
    }

    async function submit(payload) {
        requestFailed = false;
        checking = true;
        mode();
        renderHostNext();
        try {
            const result = await api({
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(payload),
            });
            actionMessage = result.message || "";
            submitted = !["delete", "discard"].includes(payload.action);
            await load();
        } catch (error) {
            message(error.message, true);
            checking = false;
            requestFailed = true;
            discard.disabled = false;
            mode();
            renderHostNext();
        }
    }

    if (view === "hosts") {
        get("host-next-controls").append(discard);
        const scroll = get("inventory-table-scroll");
        const hint = get("inventory-scroll-hint");
        scroll.closest(".admin-target-list").classList.add("host-inventory");
        scroll.setAttribute("role", "region");
        scroll.setAttribute("aria-label", "Monitored hosts");
        const resize = new ResizeObserver(() => {
            const overflow = scroll.scrollWidth > scroll.clientWidth;
            hint.hidden = !overflow;
            scroll.tabIndex = overflow ? 0 : -1;
            if (overflow) scroll.setAttribute("aria-describedby", hint.id);
            else scroll.removeAttribute("aria-describedby");
        });
        resize.observe(scroll);
        resize.observe(table);
    }

    const columns = view === "hosts" ? ["Host", "Actions", "Address", "Groups", "Configuration", "Last measurement"]
        : ["Group", "Parent", "Hosts", "Actions"];
    const header = table.tHead.insertRow();
    for (const title of columns) {
        const th = document.createElement("th");
        th.scope = "col";
        th.textContent = title;
        header.append(th);
    }
    form.addEventListener("input", () => setDirty(true));
    get("edit-host-details").addEventListener("click", () => {
        editor.open = true;
        (action === "delete" ? save : fields.name).focus();
    });
    get("example-host").addEventListener("click", () => {
        fields.name.value = "Cloudflare DNS";
        fields.address.value = "1.1.1.1";
        setDirty(true);
        fields.address.focus();
    });
    discard.addEventListener("click", () => submit({ action: "discard" }));
    cancel.addEventListener("click", () => edit("create"));
    filter.addEventListener("input", renderInventory);
    form.addEventListener("submit", (event) => {
        event.preventDefault();
        const kind = view === "hosts" ? "host" : "group";
        const data = { action, kind, id: selected.id, name: fields.name.value, parent: fields.parent.value };
        if (kind === "host") Object.assign(data, {
            address: fields.address.value, ipv6: fields.ipv6.checked, groups: new FormData(form).getAll("groups"),
        });
        submit(data);
    });
    mode();
    SmokeAdmin.ready.then(load).catch((error) => message(error.message, true));
})();
