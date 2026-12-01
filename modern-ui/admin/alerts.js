(() => {
    const get = (id) => document.getElementById(id);
    const defaultForm = get("default-form");
    const channelForm = get("channel-form");
    const ruleForm = get("rule-form");
    const kind = channelForm.elements.kind;
    const host = new URLSearchParams(location.search).get("host");
    const types = { email: "Email", telegram: "Telegram", teams: "Microsoft Teams", webhook: "Webhook" };
    const metrics = { loss: "Packet loss", latency: "Median latency", missing: "Missing data" };
    const fieldsByKind = {
        email: [
            ["server", "SMTP hostname", "text", "", true],
            ["port", "SMTP port", "number", 587, true],
            ["security", "Connection security", [
                ["starttls", "STARTTLS"], ["tls", "TLS"], ["local", "Plain SMTP (loopback testing)"],
            ], "starttls", true],
            ["sender", "From address", "email", "", true],
            ["recipients", "Recipient addresses, separated by commas", "text", "", true],
            ["username", "SMTP username (optional)", "text", "", false],
            ["password", "SMTP password", "password", "", false],
        ],
        telegram: [
            ["bot_token", "Bot API token", "password", "", true], ["chat_id", "Chat ID or @channel", "text", "", true],
            ["thread_id", "Forum topic ID (optional)", "number", "", false],
        ],
        teams: [
            ["endpoint", "Teams Workflow webhook URL", "password", "", true],
            ["bearer", "Bearer token (optional)", "password", "", false],
        ],
        webhook: [
            ["endpoint", "Webhook URL", "password", "", true], ["bearer", "Bearer token (optional)", "password", "", false],
        ],
    };
    const transportHelp = {
        email: "Use your mail provider’s SMTP settings. Choose STARTTLS or TLS to match the server and port.",
        telegram: "Create a bot with BotFather, then enter the bot token and the destination chat ID or channel username.",
        teams: "Use the URL from a Teams Workflow that receives a webhook and posts an Adaptive Card.",
        webhook: "The endpoint receives a JSON POST with the rendered subject, message, event, and metric values.",
    };
    let previousKind;
    let editingDefaults = false;
    let state;
    let channelId;
    let ruleId;
    let poll;
    let guideChannelId;
    let testingChannelId;
    let guidedRule = false;
    let policyTarget;

    function create(tag, text = "") {
        const node = document.createElement(tag);
        node.textContent = text;
        return node;
    }

    function message(text, failed = false) {
        const status = get("alert-message");
        status.textContent = text;
        status.hidden = !text;
        status.dataset.error = String(failed);
    }

    async function api(data) {
        const options = data ? {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
        } : undefined;
        const query = host && !data ? "?" + new URLSearchParams({ host }) : "";
        const response = await SmokeAdmin.request("alerts.cgi" + query, options);
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || "Could not load alert settings.");
        return result;
    }

    function action(text, listener) {
        const button = create("button", text);
        button.type = "button";
        button.className = "dashboard-action";
        button.addEventListener("click", listener);
        return button;
    }

    function listRow(title, description, ...actions) {
        const row = create("div");
        row.className = "alert-list-row";
        const heading = create("div");
        heading.append(create("strong", title), create("p", description));
        heading.lastChild.className = "admin-hint";
        const controls = create("div");
        controls.className = "trace-controls";
        controls.append(...actions);
        row.append(heading, controls);
        return row;
    }

    function targetName(id) {
        if (!id) return "Global default";
        const target = state.targets.find((item) => item.id === id);
        return target ? [target.label, target.group].filter(Boolean).join(" · ") : id;
    }

    function channelOptions(destination, chosen) {
        destination.replaceChildren(...state.channels.map((candidate) => {
            const label = create("label");
            label.className = "admin-checkbox";
            const input = create("input");
            input.type = "checkbox";
            input.name = "channels";
            input.value = candidate.id;
            input.checked = chosen.includes(candidate.id);
            label.append(input, ` ${candidate.name}${candidate.enabled ? "" : " (disabled)"}`);
            return label;
        }));
    }

    function selectionNames(ids) {
        return ids.map((id) => state.channels.find((channel) => channel.id === id)?.name).filter(Boolean).join(", ");
    }

    function renderPolicy() {
        const section = get("effective-policy");
        section.hidden = !state.policy;
        if (!state.policy) return;
        get("policy-heading").textContent = `Effective alert policy for ${targetName(host)}`;
        const labels = { inherited: "Inherits global rules", override: "Host override", muted: "Muted", unconfigured: "No enabled rule" };
        const list = get("policy-metrics");
        list.replaceChildren();
        for (const [metric, label] of Object.entries(metrics)) {
            const policy = state.policy[metric];
            const description = create("dd", labels[policy.state]);
            if (policy.rules.length) {
                const rules = create("ul");
                for (const rule of policy.rules) {
                    const channels = rule.channels.map((channel) => channel.name).join(", ");
                    rules.append(create("li", `${rule.name} · ${channels || "No enabled destination"}`));
                }
                description.append(rules);
            }
            list.append(create("dt", label), description);
        }
    }

    function guideChannel() {
        return state.channels.find(({ id }) => id === guideChannelId);
    }

    function guideText(id, text) {
        const element = get(id);
        if (element.textContent !== text) element.textContent = text;
    }

    function renderGuide() {
        const picker = get("guide-channel");
        const channel = guideChannel() ?? state.channels.find(({ enabled }) => enabled) ?? state.channels[0];
        guideChannelId = channel?.id;
        const choices = state.channels.map(({ id, name, enabled }) => [String(id), enabled ? name : `${name} (disabled)`]);
        if (JSON.stringify(choices) !== picker.dataset.choices) {
            picker.replaceChildren(...choices.map(([value, name]) => new Option(name, value)));
            picker.dataset.choices = JSON.stringify(choices);
        }
        if (channel) picker.value = channel.id;
        get("guide-channel-picker").hidden = !channel;
        guideText("guide-add-channel", channel ? "Add another channel" : "Add channel");
        guideText("guide-channel-status", channel ? "Add a destination or choose a saved channel below."
            : "Save a destination for notifications.");
        const test = channel?.last_test;
        const failed = test?.state === "failed" || test?.state === "skipped";
        const queued = test?.state === "queued" || (channel && testingChannelId === channel.id);
        const sent = test?.state === "sent" && !queued;
        let testStatus = "Add a channel to send a test.";
        if (channel && !channel.enabled) testStatus = "Enable this channel before setting up alert delivery.";
        else if (queued) testStatus = test?.error ? `Retry scheduled. ${test.error}` : "Test queued. Waiting for delivery.";
        else if (sent) testStatus = "Test accepted by the provider.";
        else if (failed) testStatus = `Test failed. ${test.error || "Check the destination and try again."}`;
        else if (channel) testStatus = "Send a test to confirm this destination.";
        guideText("guide-test-status", testStatus);
        const send = get("guide-send-test");
        send.hidden = !channel?.enabled;
        send.disabled = Boolean(queued);
        send.textContent = failed ? "Retry test" : sent ? "Send another test" : "Send test";
        get("guide-edit-channel").hidden = !channel || (channel.enabled && !failed);
        const ready = Boolean(channel?.enabled && sent);
        const hasRule = ready && state.rules.some((rule) => rule.enabled &&
            (!host || !rule.target || rule.target === host) && rule.transport_mode !== "mute" &&
            (rule.transport_mode === "default" ? state.default_channels : rule.channels).includes(channel.id));
        const createRule = get("guide-create-rule");
        createRule.hidden = !ready;
        createRule.textContent = hasRule ? "Create another rule" : "Create rule";
        guideText("guide-rule-status", hasRule ? `An enabled rule uses ${channel.name}.`
            : ready ? `Create a rule that sends through ${channel.name}.` : "Send a successful test to continue here.");
        const policyLink = get("guide-policy-link");
        policyLink.hidden = !policyTarget;
        if (policyTarget) policyLink.href = "alerts.html?" + new URLSearchParams({ host: policyTarget }) + "#effective-policy";
    }

    async function sendTest(item) {
        if (testingChannelId !== undefined) return;
        guideChannelId = testingChannelId = item.id;
        renderGuide();
        await change({ action: "test-channel", id: item.id });
        testingChannelId = undefined;
        renderGuide();
    }

    function render() {
        renderGuide();
        const channelList = get("channel-list");
        channelList.replaceChildren(...state.channels.map((item) => listRow(item.name,
            `${types[item.kind]}${item.enabled ? "" : " · Disabled"}`,
            action("Edit", () => editChannel(item)), action("Send test", () => sendTest(item)),
            action("Delete", () => remove("channel", item)),
        )));
        if (!state.channels.length) channelList.append(create("p", "Add a channel before creating an alert rule."));
        if (!editingDefaults) channelOptions(get("default-channels"), state.default_channels);
        get("save-defaults").disabled = !state.channels.length;

        renderPolicy();
        const ruleList = get("rule-list");
        const visible = state.rules.filter((item) => !host || !item.target || item.target === host);
        ruleList.replaceChildren(...visible.map((item) => {
            const scope = targetName(item.target);
            const value = item.metric === "loss" ? `${item.threshold}%` : `${item.threshold} ms`;
            const names = item.transport_mode === "default"
                ? `Defaults · ${selectionNames(state.default_channels)}` : selectionNames(item.channels);
            const condition = item.transport_mode === "mute" ? `${metrics[item.metric]} muted`
                : item.metric === "missing" ? `No measurements for ${item.threshold} probe intervals`
                : `${metrics[item.metric]} ≥ ${value} for ${item.consecutive} checks`;
            const detail = [scope, condition, names,
                item.enabled ? (item.firing ? `${item.firing} firing` : "") : "Disabled"].filter(Boolean).join(" · ");
            return listRow(item.name, detail, action("Edit", () => editRule(item)), action("Delete", () => remove("rule", item)));
        }));
        if (!visible.length) ruleList.append(create("p", "No rules configured."));
        if (host) get("rule-heading").textContent = `Alert rules for ${targetName(host)}`;

        const deliveries = get("delivery-list");
        deliveries.replaceChildren();
        get("delivery-empty").hidden = Boolean(state.deliveries.length);
        for (const item of state.deliveries) {
            const row = deliveries.insertRow();
            const label = { sent: "Accepted by provider", queued: item.error ? "Retry scheduled" : "Queued", failed: "Failed", skipped: "Skipped" };
            for (const value of [new Date(item.created * 1000).toLocaleString(), item.event, item.target, item.channel_name, label[item.state]]) {
                row.insertCell().textContent = value;
            }
            if (item.event !== "test" && state.targets.some(({ id }) => id === item.target)) {
                const link = create("a", targetName(item.target));
                const graph = window.SmokePingNavigation.targetUrl(item.target);
                graph.searchParams.set("displaymode", "n");
                const at = item.observed_at ?? item.created;
                graph.searchParams.set("start", at - 900);
                graph.searchParams.set("end", at + 900);
                link.href = graph;
                row.cells[2].replaceChildren(link);
            }
            if (item.error) row.cells[4].append(create("p", item.error));
        }
        get("add-rule").disabled = !state.channels.length && !host;
        clearTimeout(poll);
        scheduleDeliveryPoll();
    }

    function scheduleDeliveryPoll() {
        clearTimeout(poll);
        if (!document.hidden && (state?.deliveries.some(({ state }) => state === "queued") ||
            state?.channels.some(({ last_test }) => last_test?.state === "queued"))) {
            poll = setTimeout(() => refresh(true), 2500);
        }
    }

    document.addEventListener("visibilitychange", scheduleDeliveryPoll);

    async function refresh(quiet = false) {
        const defer = () => quiet && (document.hidden ||
            document.activeElement?.closest("#channel-list, #rule-list, #delivery-list"));
        if (defer()) {
            scheduleDeliveryPoll();
            return;
        }
        try {
            const incoming = await api();
            if (!defer()) {
                state = incoming;
                render();
            }
        } catch (error) {
            if (!quiet) message(error.message, true);
        } finally {
            scheduleDeliveryPoll();
        }
    }

    async function change(data, form) {
        const submit = form?.querySelector('button[type="submit"]');
        if (submit) submit.disabled = true;
        try {
            const result = await api(data);
            if (result.channel_id !== undefined) guideChannelId = result.channel_id;
            if (data.action === "save-rule" && guidedRule) policyTarget = data.target;
            if (form) form.hidden = true;
            message(result.message);
            await refresh();
            if (data.action === "save-channel" || (form === ruleForm && guidedRule)) {
                get("alert-guide-heading").focus({ preventScroll: true });
                get("alert-guide-heading").scrollIntoView({ block: "nearest" });
            }
        } catch (error) {
            message(error.message, true);
        } finally {
            if (submit) submit.disabled = false;
        }
    }

    function remove(type, item) {
        if (window.confirm(`Delete ${item.name}?`)) change({ action: `delete-${type}`, id: item.id });
    }

    function transport(config = {}, saved = []) {
        get("transport-help").textContent = transportHelp[kind.value];
        const container = get("transport-fields").querySelector(".admin-fields");
        container.replaceChildren();
        for (const [name, label, type, defaultValue, required] of fieldsByKind[kind.value]) {
            const wrapper = create("div");
            const control = create(Array.isArray(type) ? "select" : "input");
            control.id = `transport-${name}`;
            control.name = name;
            control.required = required && !saved.includes(name);
            const caption = create("label", label);
            caption.htmlFor = control.id;
            if (Array.isArray(type)) {
                control.append(...type.map(([value, title]) => new Option(title, value)));
            } else {
                control.type = type;
                control.autocomplete = type === "password" ? "new-password" : "off";
                if (type === "number") {
                    control.min = 1;
                    control.max = name === "thread_id" ? 2147483647 : 65535;
                }
            }
            if (saved.includes(name)) control.placeholder = "Saved. Leave blank to keep it.";
            control.value = Array.isArray(config[name]) ? config[name].join(", ") : config[name] ?? defaultValue;
            wrapper.append(caption, control);
            container.append(wrapper);
        }
        if (saved.includes("bearer")) {
            const label = create("label");
            const clear = create("input");
            clear.type = "checkbox";
            clear.name = "clear_bearer";
            label.append(clear, " Remove saved bearer token");
            container.append(label);
        }
    }

    function preview() {
        const variables = state.defaults.sample;
        const replace = (text) => text.replace(/\$\$|\$\{([a-z_]+)\}|\$([a-z_]+)/gi,
            (token, braces, bare) => token === "$$" ? "$" : variables[braces || bare] ?? token);
        get("template-preview").textContent = `${replace(channelForm.elements.subject.value)}\n\n${replace(channelForm.elements.body.value)}`;
    }

    function editChannel(item) {
        if (!state || channelForm.querySelector('button[type="submit"]').disabled) return;
        channelId = item?.id;
        channelForm.reset();
        kind.value = item?.kind || "email";
        kind.disabled = Boolean(item);
        previousKind = kind.value;
        channelForm.elements.name.value = item?.name || "";
        const defaults = state.defaults.templates[kind.value];
        channelForm.elements.subject.value = item?.subject || defaults.subject;
        channelForm.elements.body.value = item?.body || defaults.body;
        channelForm.elements.enabled.checked = item?.enabled ?? true;
        get("template-variables").textContent = "Variables: " + Object.keys(state.defaults.sample).map((key) => "${" + key + "}").join(", ");
        transport(item?.config, item?.saved);
        preview();
        channelForm.hidden = false;
        channelForm.elements.name.focus();
    }

    function ruleMode() {
        const controls = ruleForm.elements;
        const muted = controls.transport_mode.value === "mute";
        const missing = controls.metric.value === "missing";
        const loss = controls.metric.value === "loss";
        get("threshold-label").textContent = missing ? "Missed probe intervals" : loss ? "Threshold (%)" : "Threshold (ms)";
        controls.threshold.min = missing ? 2 : 0.01;
        controls.threshold.max = missing ? 20 : loss ? 100 : 120000;
        controls.threshold.step = missing ? "1" : "any";
        get("rule-threshold-field").hidden = muted;
        get("rule-count-field").hidden = muted || missing;
        controls.threshold.required = !muted;
        controls.threshold.disabled = muted;
        controls.consecutive.required = !muted && !missing;
        controls.consecutive.disabled = muted || missing;
        get("rule-channels").hidden = controls.transport_mode.value !== "custom";
        const summary = get("rule-default-summary");
        summary.hidden = controls.transport_mode.value !== "default";
        summary.textContent = selectionNames(state.default_channels) || "Choose default channels above first.";
        if (controls.transport_mode.value === "default" && !state.default_channels.length) {
            summary.hidden = false;
        }
        const option = [...controls.transport_mode.options].find((entry) => entry.value === "mute");
        option.disabled = !controls.target.value;
        if (option.disabled && muted) {
            controls.transport_mode.value = "custom";
            ruleMode();
        }
    }

    function editRule(item, throughChannel) {
        guidedRule = throughChannel !== undefined;
        ruleId = item?.id;
        ruleForm.reset();
        const controls = ruleForm.elements;
        controls.name.value = item?.name || "";
        controls.target.replaceChildren(new Option("Global default", ""), ...state.targets.map(
            (target) => new Option(targetName(target.id), target.id),
        ));
        if (item?.target && !state.targets.some(({ id }) => id === item.target)) {
            controls.target.append(new Option(`${item.target} (inactive)`, item.target));
        }
        controls.target.value = item?.target ?? (state.targets.some(({ id }) => id === host) ? host : "");
        controls.metric.value = item?.metric || "loss";
        controls.threshold.value = item?.threshold ?? "";
        controls.consecutive.value = item?.consecutive ?? 3;
        controls.enabled.checked = item?.enabled ?? true;
        controls.transport_mode.value = guidedRule ? "custom"
            : item?.transport_mode || (state.default_channels.length ? "default" : "custom");
        channelOptions(get("rule-channels"), guidedRule ? [throughChannel] : item?.channels ?? []);
        ruleMode();
        ruleForm.hidden = false;
        controls.name.focus();
    }

    SmokeAdmin.ready.then(async () => {
        state = await api();
        get("alert-content").hidden = false;
        render();
    }).catch((error) => message(error.message, true));

    kind.addEventListener("change", () => {
        const old = state.defaults.templates[previousKind];
        const current = state.defaults.templates[kind.value];
        for (const key of ["subject", "body"]) {
            if (!channelForm.elements[key].value || channelForm.elements[key].value === old[key]) {
                channelForm.elements[key].value = current[key];
            }
        }
        previousKind = kind.value;
        transport();
        preview();
    });
    channelForm.elements.subject.addEventListener("input", preview);
    channelForm.elements.body.addEventListener("input", preview);
    ruleForm.elements.metric.addEventListener("change", ruleMode);
    ruleForm.elements.transport_mode.addEventListener("change", ruleMode);
    ruleForm.elements.target.addEventListener("change", ruleMode);
    defaultForm.addEventListener("change", () => { editingDefaults = true; });
    defaultForm.addEventListener("submit", async (event) => {
        event.preventDefault();
        const channels = new FormData(defaultForm).getAll("channels").map(Number);
        editingDefaults = false;
        await change({ action: "save-defaults", channels });
    });
    get("add-channel").addEventListener("click", () => editChannel());
    get("add-rule").addEventListener("click", () => editRule());
    get("guide-add-channel").addEventListener("click", () => editChannel());
    get("guide-channel").addEventListener("change", (event) => {
        guideChannelId = Number(event.target.value);
        renderGuide();
    });
    get("guide-edit-channel").addEventListener("click", () => editChannel(guideChannel()));
    get("guide-send-test").addEventListener("click", () => sendTest(guideChannel()));
    get("guide-create-rule").addEventListener("click", () => editRule(undefined, guideChannelId));
    get("cancel-channel").addEventListener("click", () => { channelForm.hidden = true; });
    get("cancel-rule").addEventListener("click", () => { ruleForm.hidden = true; });
    get("refresh-deliveries").addEventListener("click", () => refresh());
    channelForm.addEventListener("submit", (event) => {
        event.preventDefault();
        const data = Object.fromEntries(new FormData(channelForm));
        change({ ...data, action: "save-channel", id: channelId, kind: kind.value,
            enabled: channelForm.elements.enabled.checked, clear_bearer: Boolean(data.clear_bearer), port: Number(data.port), thread_id: data.thread_id ? Number(data.thread_id) : null }, channelForm);
    });
    ruleForm.addEventListener("submit", (event) => {
        event.preventDefault();
        const form = new FormData(ruleForm);
        const data = Object.fromEntries(form);
        change({ ...data, action: "save-rule", id: ruleId, threshold: Number(data.threshold),
            consecutive: Number(data.consecutive), enabled: ruleForm.elements.enabled.checked,
            channels: form.getAll("channels").map(Number) }, ruleForm);
    });
})();
