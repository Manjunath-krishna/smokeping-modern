(() => {
    const get = (id) => document.getElementById(id);
    const form = get("rrd-form");
    const phase = get("rrd-phase");
    const progress = get("rrd-progress");
    const { operation, interval, archive } = form.elements;
    const previewButton = get("rrd-preview");
    const scheduleButton = get("rrd-schedule");
    const cancel = get("rrd-cancel");
    const planSection = get("rrd-plan");
    let poll;
    let prepared;

    function showError(message) {
        const error = get("rrd-error");
        error.textContent = message;
        error.hidden = !message;
        get("rrd-status").dataset.error = String(Boolean(message));
    }

    function updateFields() {
        const restoring = operation.value === "restore";
        get("rrd-rebuild-fields").hidden = restoring;
        get("rrd-restore-fields").hidden = !restoring;
        interval.disabled = restoring;
        archive.disabled = !restoring;
        archive.required = restoring;
        prepared = null;
        planSection.hidden = true;
    }

    function render({ job, current_interval, supported, archives }) {
        clearTimeout(poll);
        const state = job?.state;
        const running = ["running", "recovery"].includes(state);
        const queued = state === "queued";
        phase.textContent = job ? `${job.phase} · ${job.original_interval}s to ${job.new_interval}s` : "No operation scheduled.";
        get("rrd-current").textContent = `Current interval is ${current_interval} seconds.`;
        get("rrd-restart").hidden = !queued;
        get("rrd-file").textContent = job?.backup ? `Backup saved in ${job.backup}` : job?.file ?? "";
        const hasCount = Number.isInteger(job?.total);
        get("rrd-count").textContent = hasCount ? `${job.done} of ${job.total} files` : "";
        progress.hidden = !running || state === "recovery" && job?.error;
        if (hasCount) {
            progress.max = job.total || 1;
            progress.value = job.done;
        } else {
            progress.removeAttribute("value");
        }
        showError(job?.error || (supported ? "" : "This installation uses a custom or remote RRD configuration."));
        form.hidden = !supported || running || queued;
        cancel.hidden = !queued;
        const backups = get("rrd-backups");
        backups.hidden = !archives.length;
        backups.querySelector("ul").replaceChildren(...archives.map((item) => {
            const row = document.createElement("li");
            const path = document.createElement("code");
            path.textContent = item.path;
            row.append(`${item.old_interval}s → ${item.new_interval}s · `, path);
            return row;
        }));
        const eligible = archives.filter(({ new_interval }) => new_interval === current_interval);
        const selected = archive.value;
        archive.replaceChildren(...eligible.map((item) =>
            new Option(`${item.new_interval}s → ${item.old_interval}s · ${item.id}`, item.id)));
        if (eligible.some(({ id }) => id === selected)) archive.value = selected;
        const restore = [...operation.options].find(({ value }) => value === "restore");
        restore.disabled = !eligible.length;
        const restoreNote = get("rrd-restore-note");
        restoreNote.hidden = !restore.disabled;
        restoreNote.textContent = archives.length
            ? "Existing rebuild archives do not match the current interval."
            : "Restore becomes available after a rebuild creates a compatible archive.";
        if (restore.disabled && operation.value === "restore") operation.value = "rebuild";
        updateFields();
        if ((running || queued) && !document.hidden) poll = setTimeout(read, 1500);
    }

    async function request(data) {
        const options = data ? {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
        } : undefined;
        const response = await SmokeAdmin.request("rrd-rebuild.cgi", options);
        const payload = await response.json();
        if (!response.ok) throw new Error(payload.error || "RRD status is unavailable.");
        return payload;
    }

    document.addEventListener("visibilitychange", () => {
        clearTimeout(poll);
        if (!document.hidden && form.hidden && phase.textContent !== "No operation scheduled.") read();
    });

    async function read() {
        try {
            render(await request());
        } catch {
            phase.textContent = "Waiting for SmokePing to respond…";
            if (!document.hidden) poll = setTimeout(read, 2000);
        }
    }

    async function write(data, onSuccess) {
        previewButton.disabled = scheduleButton.disabled = cancel.disabled = true;
        showError("");
        try {
            onSuccess(await request(data));
        } catch (error) {
            showError(error.message);
            if (data.action === "schedule") updateFields();
        } finally {
            previewButton.disabled = scheduleButton.disabled = cancel.disabled = false;
        }
    }

    form.addEventListener("input", updateFields);
    form.addEventListener("submit", (event) => {
        event.preventDefault();
        if (previewButton.disabled) return;
        const fields = { operation: operation.value };
        if (fields.operation === "restore") fields.archive = archive.value;
        else fields.interval = Number(interval.value);
        write({ ...fields, action: "preview" }, (result) => {
            if (fields.operation !== operation.value || fields.archive && fields.archive !== archive.value ||
                fields.interval && fields.interval !== Number(interval.value)) return;
            prepared = { ...fields, token: result.token };
            get("rrd-plan-summary").textContent =
                `${result.current_interval}s → ${result.new_interval}s. ${result.files.length} existing RRD files affected.`;
            const size = (bytes) => `${(bytes / 1048576).toLocaleString(undefined, { maximumFractionDigits: 2 })} MiB`;
            get("rrd-plan-space").textContent =
                `Files to back up: ${size(result.original_bytes)}. Estimated extra space for backup and replacements: ${size(result.additional_bytes)}.`;
            get("rrd-plan-path").textContent = result.archive;
            const source = get("rrd-plan-source");
            source.hidden = !result.source;
            source.textContent = result.source ? `Restore from archive ${result.source}.` : "";
            const list = get("rrd-plan-files");
            list.hidden = !result.files.length;
            list.querySelector("ul").replaceChildren(...result.files.map((file) => {
                const item = document.createElement("li");
                item.textContent = file;
                return item;
            }));
            scheduleButton.textContent = result.source ? "Schedule restore" : "Schedule rebuild";
            planSection.hidden = false;
            get("rrd-plan-title").focus();
        });
    });
    scheduleButton.addEventListener("click", () => {
        if (prepared && !scheduleButton.disabled) write({ ...prepared, action: "schedule" }, (result) => {
            render(result);
            get("rrd-restart").focus();
        });
    });
    cancel.addEventListener("click", () => write({ action: "cancel" }, render));
    SmokeAdmin.ready.then(read).catch((error) => showError(error.message));
})();
