(() => {
    const form = document.querySelector("#setup-form");
    const fields = form.elements;
    const status = document.querySelector("#setup-status");
    const save = form.querySelector("button[type=submit]");
    const title = document.querySelector("#setup-title");
    const timingNote = document.querySelector("#timing-note");
    const testInterval = document.querySelector("#test-interval");
    let timezones = [];
    let activeHostCount;

    function setupPasswordForm(id, action, onSaved) {
        const passwordForm = document.getElementById(id);
        const errorNotice = passwordForm.querySelector("[role=alert]");
        const successNotice = passwordForm.querySelector("[role=status]");
        const submit = passwordForm.querySelector("button");
        SmokeAdmin.ready.then(() => { passwordForm.closest("details").hidden = false; }).catch(() => {});
        passwordForm.addEventListener("submit", async (event) => {
            event.preventDefault();
            if (submit.disabled) return;
            submit.disabled = true;
            errorNotice.hidden = true;
            if (successNotice) successNotice.hidden = true;
            try {
                const response = await fetch("auth.cgi", {
                    method: "POST", credentials: "same-origin",
                    headers: { "Content-Type": "application/json", "X-SmokePing-Admin": "1" },
                    body: JSON.stringify({ action, ...Object.fromEntries(new FormData(passwordForm)) }),
                });
                const result = await response.json();
                if (!response.ok) throw new Error(result.error || "The password could not be saved.");
                passwordForm.reset();
                onSaved(successNotice);
            } catch (error) {
                errorNotice.textContent = error.message;
                errorNotice.hidden = false;
            } finally {
                submit.disabled = false;
            }
        });
    }

    setupPasswordForm("password-form", "change-password", () => location.replace("login.html?changed=1"));
    setupPasswordForm("viewer-password-form", "set-viewer-password", (notice) => {
        notice.textContent = "Viewer password saved. Existing viewer sessions were signed out.";
        notice.hidden = false;
    });

    const diagnostics = document.getElementById("monitor-diagnostics");
    const diagnosticStatus = diagnostics.querySelector("[role=status]");
    const diagnosticsList = diagnostics.querySelector("ul");
    async function loadDiagnostics() {
        if (!diagnostics.open) return;
        diagnosticStatus.textContent = "Loading worker status…";
        try {
            const response = await fetch("../monitor.cgi?diagnostics=1");
            const result = await response.json();
            if (!response.ok) throw new Error(result.error || "Worker status is unavailable.");
            const size = (bytes) => `${(bytes / 1048576).toLocaleString(undefined, { maximumFractionDigits: 2 })} MiB`;
            const items = [
                `Active ping archives: ${size(result.rrd_bytes)}`,
                `Traceroute database: ${size(result.trace_bytes)} · ${result.retention_days} days of retention`,
                `Queued alert deliveries: ${result.delivery_queue}` +
                    (result.oldest_delivery_seconds === null ? "" : ` · oldest queued ${result.oldest_delivery_seconds}s ago`),
            ];
            if (result.trace) {
                const trace = result.trace;
                items.push(
                    `Traceroute scheduler delay: ${trace.scheduler_delay_seconds}s · ${trace.overdue_targets} overdue`,
                    `Running traces: ${trace.running} · manual queue: ${trace.manual_queue} · skipped cycles: ${trace.skipped_cycles}`,
                );
            } else {
                items.push("Waiting for the traceroute worker’s first status update.");
            }
            diagnosticsList.replaceChildren(...items.map((value) => {
                const row = document.createElement("li");
                row.textContent = value;
                return row;
            }));
            diagnosticStatus.textContent = "";
        } catch (error) {
            diagnosticStatus.textContent = error.message;
        }
    }
    SmokeAdmin.ready.then(() => { diagnostics.hidden = false; }).catch(() => {});
    diagnostics.addEventListener("toggle", loadDiagnostics);

    function showStatus(message, error = false) {
        status.textContent = message;
        status.dataset.error = String(error);
        status.hidden = !message;
    }

    function showSettings(state) {
        title.textContent = state.configured ? "Admin settings" : "Set up SmokePing";
        document.querySelector("#setup-host-link").hidden = !state.configured || state.pending || activeHostCount !== 0;
        document.querySelector("#setup-intro").textContent = state.configured
            ? "Configure how SmokePing collects and displays measurements."
            : "Choose your timezone, save the recommended settings, and restart the container. Then add your first host. Checks run from the container’s Docker network.";
        save.textContent = state.configured ? "Save settings" : "Save setup settings";
        if (Array.isArray(state.timezones)) timezones = state.timezones;
        const savedZone = state.settings.timezone;
        const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        const preferred = !state.configured && !state.pending && timezones.includes(browserZone) ? browserZone : savedZone;
        const names = [...new Set(["Etc/UTC", ...timezones, savedZone])].filter(Boolean);
        fields.timezone.replaceChildren(...names.map((zone) => new Option(zone, zone)));
        fields.timezone.value = preferred;
        for (const name of ["ping_interval", "ping_count", "trace_interval", "retention", "asn"]) {
            fields[name].value = state.settings[name] ?? "";
        }
        fields.ping_interval.readOnly = fields.ping_count.readOnly = state.timing_locked;
        document.querySelector("#timing-rebuild").hidden = !state.timing_locked;
        if (state.timing_locked) {
            timingNote.textContent = "The existing ping interval and count are locked to preserve RRD history or custom configuration.";
        }
        testInterval.hidden = !state.test_interval;
        if (state.test_interval) {
            testInterval.textContent = `This container has a ${state.test_interval}-second test override. Remove it from .env to use the saved interval.`;
        }
        fields.peeringdb_key.value = "";
        fields.clear_peeringdb_key.checked = false;
        fields.peeringdb_key.placeholder = state.settings.has_peeringdb_key ? "Key saved. Enter a new key to replace it." : "";
        document.querySelector("#clear-key-row").hidden = !state.settings.has_peeringdb_key;
        if (state.error) {
            showStatus(`Settings could not be applied. ${state.error}`, true);
        } else if (state.pending) {
            showStatus("Settings saved. Run docker compose restart smokeping from the checkout to apply them.");
        } else if (state.configured) {
            showStatus("Settings are active.");
        } else {
            showStatus("");
        }
        form.hidden = false;
    }

    const originForm = document.getElementById("origin-form");
    const originInput = originForm.elements.origin;
    const originSave = originForm.querySelector("button");
    originForm.addEventListener("submit", async (event) => {
        event.preventDefault();
        originSave.disabled = true;
        const message = originForm.querySelector("[role=status]");
        try {
            const state = await request({
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ action: "save-origin", origin: originInput.value }),
            });
            originInput.value = state.sign_in_origin;
            message.textContent = "Sign-in domain saved. ";
            if (state.sign_in_origin) {
                const link = document.createElement("a");
                link.href = state.sign_in_origin + "/smokeping/";
                link.textContent = "Open SmokePing at the saved domain";
                message.append(link);
            }
        } catch (error) {
            message.textContent = error.message;
        } finally {
            originSave.disabled = false;
        }
    });

    async function request(options) {
        const response = await SmokeAdmin.request("settings.cgi", options);
        const state = await response.json();
        if (!response.ok) throw new Error(state.error || "Admin settings are unavailable.");
        return state;
    }
    SmokeAdmin.ready.then(async () => {
        const state = await request();
        originInput.value = state.sign_in_origin || "";
        originInput.readOnly = originSave.disabled = state.origin_managed;
        if (state.origin_managed) {
            document.getElementById("origin-hint").textContent = "This domain is set by SMOKEPING_PUBLIC_ORIGIN in the container.";
        }
        document.getElementById("origin-section").hidden = false;
        if (state.configured) {
            const catalog = await window.SmokePingNavigation.activeCatalog();
            activeHostCount = catalog?.hosts?.length;
        }
        showSettings(state);
    }).catch((error) => showStatus(error.message, true));

    form.addEventListener("submit", async (event) => {
        event.preventDefault();
        const asn = fields.asn.value.trim().replace(/^AS\s*/i, "");
        if (asn && !/^\d+$/.test(asn)) {
            showStatus("Enter an ASN such as AS64500.", true);
            fields.asn.focus();
            return;
        }
        save.disabled = true;
        try {
            const state = await request({
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    timezone: fields.timezone.value.trim(),
                    ping_interval: Number(fields.ping_interval.value),
                    ping_count: Number(fields.ping_count.value),
                    trace_interval: Number(fields.trace_interval.value),
                    retention: Number(fields.retention.value),
                    asn: asn ? Number(asn) : null,
                    peeringdb_key: fields.peeringdb_key.value.trim(),
                    clear_peeringdb_key: fields.clear_peeringdb_key.checked,
                }),
            });
            showSettings(state);
        } catch (error) {
            showStatus(error.message, true);
        } finally {
            save.disabled = false;
        }
    });
})();
