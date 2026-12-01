(() => {
    document.documentElement.lang ||= "en";
    const helpMain = document.querySelector("main[data-access-help]");
    const adminMain = document.querySelector("main.admin-page");
    let main;
    let sidebar;
    let dismissDrawer = () => false;
    const pageParams = new URLSearchParams(location.search.slice(1).replaceAll(";", "&"));

    const accessEndpoint = "/smokeping/admin/auth.cgi";
    const signIn = new URL("/smokeping/admin/login.html", location.origin);
    signIn.searchParams.set("return", location.pathname + location.search + location.hash);
    window.SmokePingAccess = fetch(accessEndpoint).then(async (response) => {
        if (!response.ok) return null;
        const state = await response.json();
        if (!state.authenticated && !helpMain) location.replace(signIn);
        return state.role;
    }).catch(() => null);
    window.addEventListener("pageshow", (event) => { if (event.persisted) location.reload(); });

    const phone = matchMedia("(max-width: 640px)");

    const sidebarStateKey = "smokeping.sidebar.v1";
    let sidebarState = {};
    try {
        sidebarState = JSON.parse(sessionStorage.getItem(sidebarStateKey)) ?? {};
    } catch { /* the sidebar can still work without browser storage */ }


    function element(tag, className, text) {
        const node = document.createElement(tag);
        node.className = className;
        node.textContent = text;
        return node;
    }

    function normalize(text) {
        return text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
    }

    function prefixDistance(query, label, tolerance) {
        let previous = [];
        for (let index = 0; index <= label.length; index++) previous.push(index);
        for (let i = 0; i < query.length; i++) {
            const row = [i + 1];
            for (let j = 0; j < label.length; j++) {
                row.push(Math.min(row[j] + 1, previous[j + 1] + 1,
                    previous[j] + Number(query[i] !== label[j])));
            }
            previous = row;
        }
        return Math.min(...previous.slice(query.length - tolerance));
    }

    function matchScore(query, rawQuery, { address, name, path, title, category, words }) {
        if (rawQuery === address) return -1;
        if (query === name || query === path) return 0;
        if (name.startsWith(query) || address.startsWith(rawQuery)) return 10;
        if (name.includes(query) || path.includes(query) || address.includes(rawQuery) ||
            title.includes(query) || category.includes(query)) return 20;

        const tolerance = Math.min(2, Math.floor(query.length / 4));
        if (!tolerance) return Infinity;
        const distance = Math.min(...words
            .filter((word) => word.length >= query.length - tolerance)
            .map((word) => prefixDistance(query, word.slice(0, query.length + tolerance), tolerance)));
        return distance <= tolerance ? 30 + distance : Infinity;
    }

    function prepareTarget({ id, label, title = "", group, address = "", probe, step }) {
        const name = normalize(label);
        return {
            id, label, group, probe, step, address: address.toLowerCase(), name,
            path: normalize(id), title: normalize(title), category: normalize(group),
            words: [name, ...label.split(/\s+/).map(normalize)],
        };
    }

    let catalogRequest;
    let catalog;
    let catalogChecked = 0;

    function activeCatalog() {
        if ((!document.hidden || !catalogChecked) && Date.now() - catalogChecked >= 3000 && !catalogRequest) {
            catalogChecked = Date.now();
            catalogRequest = fetch(new URL("admin/targets.cgi?active=1", targetUrl()), { cache: "no-cache" })
                .then((response) => response.ok ? response.json() : null).then((incoming) => {
                    if (incoming && incoming.version !== catalog?.version) {
                        const changed = Boolean(catalog);
                        catalog = incoming;
                        searchCatalog = undefined;
                        if (changed) document.dispatchEvent(new Event("smokeping-catalog-changed"));
                    } else if (incoming) {
                        catalog = incoming;
                    }
                    return catalog;
                }).catch(() => catalog).finally(() => { catalogRequest = undefined; });
        }
        return catalogRequest ?? Promise.resolve(catalog);
    }

    document.addEventListener("smokeping-refresh", activeCatalog);
    document.addEventListener("visibilitychange", activeCatalog);
    window.addEventListener("focus", activeCatalog);

    function groupPaths(groups) {
        const byId = new Map(groups.map((group) => [group.id, group]));
        return function path(id) {
            const names = [];
            const seen = new Set();
            while (byId.has(id) && !seen.has(id)) {
                seen.add(id);
                const group = byId.get(id);
                names.unshift(group.name);
                id = group.parent;
            }
            return names.join(" / ");
        };
    }

    function openAncestors(node) {
        for (let parent = node?.closest("details"); parent; parent = parent.parentElement?.closest("details")) {
            parent.open = true;
        }
    }

    function rememberSidebar(menu) {
        let selection = {};
        menu.addEventListener("click", (event) => {
            if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            const link = event.target.closest('.dashboard-group a[href*="target="]');
            if (!link) return;
            selection = {
                target: new URL(link.href).searchParams.get("target"),
                group: link.closest("details[data-group-id]")?.dataset.groupId,
            };
        });
        window.addEventListener("pagehide", () => {
            if (menu.dataset.catalogReady !== "true") return;
            try {
                const groups = [...menu.querySelectorAll("details[data-group-id][open]")].map((group) => group.dataset.groupId);
                sessionStorage.setItem(sidebarStateKey, JSON.stringify({ groups, scrollTop: menu.scrollTop, ...selection }));
            } catch { /* browser storage is optional */ }
        });
    }

    async function showGroups(menu, menuList) {
        if (!menuList || pageParams.has("filter")) return;
        const catalog = await activeCatalog();
        if (!catalog?.groups || !catalog?.hosts) return;
        const focused = document.activeElement;
        const focusedLink = menuList.contains(focused) && focused instanceof HTMLAnchorElement
            ? new URL(focused.href).searchParams.get("target") : null;
        const fragment = document.createDocumentFragment();
        const route = new URLSearchParams(location.search.slice(1).replaceAll(";", "&"));
        const current = adminMain ? null : route.get("group") || route.get("target");
        const ready = menu.dataset.catalogReady === "true";
        const scrollTop = ready ? menu.scrollTop : sidebarState.scrollTop;
        const openGroups = new Set(ready
            ? [...menuList.querySelectorAll("details[data-group-id][open]")].map((group) => group.dataset.groupId)
            : Array.isArray(sidebarState.groups) ? sidebarState.groups : []);
        const currentLinks = [];
        const hostsByGroup = new Map();
        const children = new Map();
        for (const group of catalog.groups) {
            if (!children.has(group.parent)) children.set(group.parent, []);
            children.get(group.parent).push(group);
        }
        for (const host of catalog.hosts) {
            for (const id of host.groups.length ? host.groups : [""]) {
                if (!hostsByGroup.has(id)) hostsByGroup.set(id, []);
                hostsByGroup.get(id).push(host);
            }
        }
        function appendHosts(list, id) {
            for (const host of hostsByGroup.get(id) ?? []) {
                const item = element("li", "", "");
                const link = element("a", "", host.name);
                link.href = targetUrl(host.archive_id || host.id);
                if (current === host.id || current === host.archive_id) currentLinks.push({ link, group: id });
                item.append(link);
                list.append(item);
            }
        }
        function appendGroups(list, parent) {
            for (const group of children.get(parent) ?? []) {
                const item = element("li", "dashboard-group", "");
                const toggle = element("details", "", "");
                toggle.dataset.groupId = group.id;
                const title = element("summary", "", group.name);
                const nested = element("ul", "menu", "");
                const overview = element("li", "", "");
                const link = element("a", "", "Overview");
                link.href = groupUrl(group.id);
                link.setAttribute("aria-label", `Overview for ${group.name}`);
                if (current === group.id) link.setAttribute("aria-current", "page");
                overview.append(link);
                nested.append(overview);
                appendHosts(nested, group.id);
                appendGroups(nested, group.id);
                toggle.open = openGroups.has(group.id);
                toggle.append(title, nested);
                item.append(toggle);
                list.append(item);
            }
        }
        appendGroups(fragment, "");
        appendHosts(fragment, "");
        const preferred = sidebarState.target === current
            ? currentLinks.find(({ group }) => group === sidebarState.group)
            : null;
        (preferred ?? currentLinks[0])?.link.setAttribute("aria-current", "page");
        openAncestors(fragment.querySelector('[aria-current="page"]'));
        menuList.replaceChildren(fragment);
        menu.dataset.catalogReady = "true";
        if (Number.isFinite(scrollTop)) menu.scrollTop = scrollTop;
        if (focusedLink) {
            const replacement = [...menuList.querySelectorAll("a")].find((link) => {
                const params = new URL(link.href).searchParams;
                return params.get("target") === focusedLink || params.get("group") === focusedLink;
            });
            openAncestors(replacement);
            (replacement || sidebar.querySelector("#filter"))?.focus();
        }
    }

    let searchCatalog;
    function loadTargets() {
        searchCatalog ??= buildSearchCatalog().catch((error) => {
            searchCatalog = undefined;
            throw error;
        });
        return searchCatalog;
    }

    async function buildSearchCatalog() {
        const inventory = await activeCatalog();
        if (Array.isArray(inventory?.groups) && Array.isArray(inventory.hosts)) {
            const groupPath = groupPaths(inventory.groups);
            return inventory.hosts.map((host) => prepareTarget({
                id: host.id,
                label: host.name,
                title: host.title,
                address: host.address, probe: host.probe, step: host.step,
                group: host.groups.map(groupPath).filter(Boolean).join(", "),
            }));
        }

        const index = await fetch(new URL("js/target-index.json", targetUrl())).then((response) =>
            response.ok ? response.json() : null).catch(() => null);
        if (Array.isArray(index)) return index.map(prepareTarget);

        const response = await fetch(new URL("?filter=.*", targetUrl()));
        if (!response.ok) throw new Error("Target list unavailable");
        const page = new DOMParser().parseFromString(await response.text(), "text/html");
        const links = [...page.querySelectorAll(".sidebar-menu a[href*='target=']")];
        const targets = new Map();
        for (const link of links) {
            const id = new URLSearchParams(link.getAttribute("href").slice(1).replaceAll(";", "&")).get("target");
            if (!id || id.startsWith("_")) continue;
            targets.set(id, link.textContent.trim());
        }
        const groups = new Set();
        for (const id of targets.keys()) {
            for (let dot = id.indexOf("."); dot !== -1; dot = id.indexOf(".", dot + 1)) {
                groups.add(id.slice(0, dot));
            }
        }
        return [...targets].filter(([id]) => !groups.has(id)).map(([id, label]) => {
            const parts = id.split(".");
            const group = parts.slice(0, -1).map((part, index) =>
                targets.get(parts.slice(0, index + 1).join(".")) ?? part).join(" / ");
            return prepareTarget({ id, label, group });
        });
    }

    function setupTargetSearch(input, signal, memberIds) {
        const form = input.form;
        input.placeholder = "Name or IP";
        const label = form.querySelector(".filter-label");
        if (label) label.textContent = "Find a target";
        input.autocomplete = "off";
        input.removeAttribute("onchange");
        input.setAttribute("role", "combobox");
        input.setAttribute("aria-label", "Find a target");
        input.setAttribute("aria-autocomplete", "list");
        const listId = input.id === "filter" ? "target-suggestions" : input.id + "-suggestions";
        input.setAttribute("aria-controls", listId);

        const search = element("button", "dashboard-search", "Search");
        search.type = "submit";
        input.after(search);
        const list = element("ul", "target-suggestions", "");
        list.id = listId;
        list.setAttribute("role", "listbox");
        list.setAttribute("aria-label", "Matching targets");
        const status = element("p", "target-search-status", "");
        status.setAttribute("role", "status");
        input.closest(".filter-text").after(list, status);

        let targets;
        let matches = [];
        let active = 0;
        function select(index) {
            active = index;
            [...list.children].forEach((option, position) =>
                option.setAttribute("aria-selected", String(position === active)));
            if (matches.length) input.setAttribute("aria-activedescendant", list.children[active].id);
        }
        function close() {
            list.hidden = true;
            status.textContent = "";
            input.setAttribute("aria-expanded", "false");
            input.removeAttribute("aria-activedescendant");
        }
        function openTarget(target) {
            const url = targetUrl(target.id);
            if (!window.SmokePingNavigation.openTarget?.(url)) location.assign(url);
        }
        function update() {
            const rawQuery = input.value.trim().toLowerCase();
            const query = normalize(rawQuery);
            close();
            matches = [];
            if (!query || !targets) return;
            const ipv4 = /^(?:\d{1,3}\.){3}\d{1,3}$/.test(rawQuery) && rawQuery.split(".").every(part => Number(part) <= 255);
            let lookup = targets;
            if (ipv4) lookup = targets.filter(target => target.address === rawQuery);
            else if (rawQuery.includes(":")) {
                const canonical = value => {
                    try { return new URL("http://[" + value + "]/").hostname; }
                    catch { return null; }
                };
                const address = canonical(rawQuery);
                if (address) lookup = targets.filter(target => target.address.includes(":") && canonical(target.address) === address)
                    .map(target => ({ ...target, address: rawQuery }));
            }
            matches = lookup.map((target) => ({ target, score: matchScore(query, rawQuery, target) }))
                .filter(({ score }) => Number.isFinite(score))
                .sort((a, b) => a.score - b.score ||
                    a.target.label.localeCompare(b.target.label, undefined, { numeric: true }) ||
                    a.target.id.localeCompare(b.target.id))
                .slice(0, 6).map(({ target }) => target);
            list.replaceChildren(...matches.map((target, index) => {
                const option = element("li", "target-option", target.label);
                option.id = `${listId}-option-${index}`;
                option.setAttribute("role", "option");
                const duplicate = target.address && targets.some((entry) => entry !== target && entry.address === target.address);
                const context = [target.address, target.group, duplicate && target.probe,
                    duplicate && target.step && `every ${target.step}s`].filter(Boolean).join(" · ");
                if (context) option.append(element("small", "target-option-group", context));
                option.addEventListener("pointerdown", (event) => event.preventDefault());
                option.addEventListener("click", () => openTarget(target));
                return option;
            }));
            if (!matches.length) {
                status.textContent = "No matching targets.";
                return;
            }
            list.hidden = false;
            input.setAttribute("aria-expanded", "true");
            select(0);
        }
        async function getTargets() {
            if (!targets) {
                const all = await loadTargets().catch(() => undefined);
                targets = memberIds ? all?.filter(target => memberIds.has(target.id)) : all;
            }
        }
        async function suggest() {
            if (!normalize(input.value)) {
                update();
                return;
            }
            if (!targets) status.textContent = "Loading targets…";
            await getTargets();
            if (document.activeElement !== input) return;
            update();
            if (!targets) status.textContent = "Suggestions unavailable. Press Enter to filter.";
        }

        close();
        input.addEventListener("focus", () => { activeCatalog(); suggest(); });
        document.addEventListener("smokeping-catalog-changed", () => {
            targets = undefined;
            if (document.activeElement === input) suggest();
        }, { signal });
        input.addEventListener("input", suggest);
        input.addEventListener("blur", close);
        input.addEventListener("keydown", (event) => {
            if (event.key === "Escape") {
                if (!list.hidden) event.preventDefault();
                close();
            } else if (!list.hidden && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
                event.preventDefault();
                const step = event.key === "ArrowDown" ? 1 : -1;
                select((active + step + matches.length) % matches.length);
                list.children[active].scrollIntoView({ block: "nearest" });
            }
        });
        form.addEventListener("submit", async (event) => {
            event.preventDefault();
            const query = input.value;
            if (!normalize(query)) return;
            if (!targets) await getTargets();
            if (query !== input.value) return;
            if (!targets) {
                HTMLFormElement.prototype.submit.call(form);
                return;
            }
            if (list.hidden) update();
            if (matches.length) openTarget(matches[active]);
        });
    }

    function targetUrl(id) {
        const url = new URL("/smokeping/smokeping.cgi", location.origin);
        if (id) url.searchParams.set("target", id);
        return url;
    }

    function groupUrl(id) {
        const url = targetUrl();
        url.searchParams.set("group", id);
        return url;
    }

    function fillAdminTabs(nav) {
        const path = location.pathname.slice("/smokeping/admin/".length);
        const active = helpMain ? "help" : path === "targets.html"
            ? (pageParams.get("view") === "groups" ? "groups" : "hosts")
            : path.replace(".html", "") || "index";
        const tabs = [
            ["index", "General", "/smokeping/admin/"],
            ["hosts", "Hosts", "/smokeping/admin/targets.html?view=hosts"],
            ["groups", "Groups", "/smokeping/admin/targets.html?view=groups"],
            ["rrd-rebuild", "RRD rebuild", "/smokeping/admin/rrd-rebuild.html"],
            ["alerts", "Alerts", "/smokeping/admin/alerts.html"],
            ["help", "Help", "/smokeping/admin/help.html"],
        ];
        for (const [id, label, address] of tabs) {
            const link = element("a", "", label);
            link.href = address;
            if (id === active) link.setAttribute("aria-current", "page");
            nav.append(link);
        }
    }

    function targetSearchForm(id) {
        const form = element("form", "", "");
        form.action = "/smokeping/smokeping.cgi";
        const filter = element("div", "filter", "");
        const label = element("label", "filter-label", "Find a target");
        label.htmlFor = id;
        const field = element("div", "filter-text", "");
        const input = element("input", "", "");
        input.name = "filter";
        input.id = id;
        field.append(input);
        filter.append(label, field);
        form.append(filter);
        return form;
    }

    function mountAdminNavigation(main) {
        const rail = element("aside", "sidebar", "");
        const header = element("div", "sidebar-header", "");
        const menu = element("div", "sidebar-menu", "");
        const overview = element("ul", "menu", "");
        const overviewItem = element("li", "", "");
        const home = element("a", "", "Overview");
        home.href = "/";
        overviewItem.append(home);
        overview.append(overviewItem);

        const form = targetSearchForm("filter");

        const list = element("ul", "menu", "");
        const report = element("li", "", "");
        const charts = element("a", "", "Charts");
        charts.href = targetUrl("_charts");
        report.append(charts);
        list.append(report);
        menu.append(overview, form, list);
        rail.append(header, menu);

        const navbar = element("div", "navbar", "");
        const toggle = element("div", "navbar-menu", "");
        const layoutButton = element("button", "", "Targets");
        layoutButton.id = "menu-button";
        toggle.append(layoutButton);
        navbar.append(toggle);
        main.before(rail, navbar);
        main.classList.add("main");
        document.body.classList.add("admin-shell");
    }

    function setupNavigation(skip) {
        const legacy = document.getElementById("menu-button");
        if (!legacy) return;
        const narrow = matchMedia("(max-width: 900px)");
        const toggle = element("button", "", "");
        const targetLabel = element("span", "phone-nav-label", "Targets");
        toggle.append(targetLabel);
        toggle.id = legacy.id;
        toggle.type = "button";
        sidebar.id ||= "target-navigation";
        toggle.setAttribute("aria-controls", sidebar.id);
        legacy.replaceWith(toggle);
        const navbar = toggle.closest(".navbar");
        const dashboard = element("a", "navbar-overview-link", "Overview");
        dashboard.href = targetUrl();
        const brand = element("a", "dashboard-brand navbar-brand", "SmokePing");
        brand.href = targetUrl();
        const charts = element("a", "navbar-charts-link", "Charts");
        charts.href = targetUrl("_charts");
        toggle.closest(".navbar-menu").after(brand, dashboard, charts);
        syncToolbarPage(pageParams);
        const phoneHeader = element("header", "phone-header", "");
        const phoneBrand = element("a", "dashboard-brand", "SmokePing");
        phoneBrand.href = targetUrl();
        phoneHeader.append(phoneBrand);
        navbar.after(phoneHeader);
        let adminTab;
        if (adminMain || helpMain) {
            adminTab = element("a", "phone-admin-link", helpMain ? "Help" : "Admin");
            adminTab.href = helpMain ? "/smokeping/admin/help.html" : "/smokeping/admin/";
            adminTab.setAttribute("aria-current", "location");
            navbar.append(adminTab);
        }
        navbar.setAttribute("role", "navigation");
        navbar.setAttribute("aria-label", "Dashboard controls");
        document.body.classList.add("dashboard-shell");
        const scrim = element("div", "sidebar-scrim", "");
        scrim.hidden = true;
        scrim.setAttribute("aria-hidden", "true");
        sidebar.after(scrim);
        scrim.addEventListener("click", close);
        const outside = [skip, document.querySelector(".footer"), phoneHeader, brand, dashboard, charts, adminTab,
            navbar.querySelector(".navbar-refresh")]
            .filter(Boolean);

        function labelToggle(open) {
            targetLabel.textContent = open ? "Close menu" : "Targets";
            toggle.setAttribute("aria-label", phone.matches ? targetLabel.textContent : open ? "Close navigation" : "Open navigation");
        }

        function setOpen(open) {
            document.body.classList.toggle("sidebar-visible", open && narrow.matches);
            document.body.classList.toggle("sidebar-hidden", !open && !narrow.matches);
            sidebar.inert = !open;
            scrim.hidden = !open || !narrow.matches;
            for (const node of [document.querySelector(".main"), ...outside]) {
                if (node) node.inert = open && narrow.matches;
            }
            toggle.setAttribute("aria-expanded", String(open));
            labelToggle(open);
        }
        dismissDrawer = () => {
            if (!narrow.matches || toggle.getAttribute("aria-expanded") !== "true") return false;
            setOpen(false);
            return true;
        };
        function close() {
            setOpen(false);
            toggle.focus();
        }

        setOpen(!narrow.matches && !document.body.classList.contains("sidebar-hidden"));
        toggle.addEventListener("click", (event) => {
            event.stopImmediatePropagation();
            if (toggle.getAttribute("aria-expanded") === "true") {
                close();
            } else {
                setOpen(true);
                if (narrow.matches) {
                    const initial = phone.matches && event.detail > 0 ? ".dashboard-brand" : "#filter";
                    (sidebar.querySelector(initial) || sidebar.querySelector("a"))?.focus();
                }
            }
        }, true);
        narrow.addEventListener("change", () => {
            if (narrow.matches && sidebar.contains(document.activeElement)) close();
            else setOpen(!narrow.matches);
        });
        phone.addEventListener("change", () => {
            labelToggle(toggle.getAttribute("aria-expanded") === "true");
            if (!phone.matches && document.activeElement === dashboard) toggle.focus();
        });
        document.addEventListener("keydown", (event) => {
            if (!narrow.matches || event.defaultPrevented || toggle.getAttribute("aria-expanded") !== "true") return;
            if (event.key === "Escape") {
                event.preventDefault();
                close();
            } else if (event.key === "Tab") {
                const drawerControls = [...sidebar.querySelectorAll("a[href], button, input, summary, [tabindex]")]
                    .filter((node) => !node.disabled && node.tabIndex >= 0 &&
                        !node.parentElement.closest("details:not([open])") &&
                        node.getClientRects().length && getComputedStyle(node).visibility === "visible");
                const first = drawerControls[0] || toggle;
                const last = drawerControls.at(-1) || toggle;
                const active = document.activeElement;
                if (active === toggle) {
                    event.preventDefault();
                    (event.shiftKey ? last : first).focus();
                } else if (active === (event.shiftKey ? first : last)) {
                    event.preventDefault();
                    toggle.focus();
                }
            }
        });
    }

    function syncToolbarPage(route) {
        if (adminMain || helpMain) return;
        const target = route.get("target");
        for (const [selector, active] of [
            [".navbar-overview-link", !target && !route.has("group") && !route.has("filter")],
            [".navbar-charts-link", target === "_charts" || target?.startsWith("_charts.")],
        ]) {
            const link = document.querySelector(selector);
            if (active) link?.setAttribute("aria-current", "page");
            else link?.removeAttribute("aria-current");
        }
    }

    function initializeNavigation() {
        main = document.querySelector(".main");
        sidebar = document.querySelector(".sidebar");
        if (!main || !sidebar) return;
        const brand = sidebar.querySelector(".sidebar-header");
        if (brand) {
            const home = brand.querySelector(".dashboard-brand") ?? element("a", "dashboard-brand", "SmokePing");
            home.href = targetUrl();
            if (!home.isConnected) brand.replaceChildren(home);
        }

        const menu = sidebar.querySelector(".sidebar-menu");
        if (menu) {
            menu.setAttribute("role", "navigation");
            menu.setAttribute("aria-label", "Monitoring");
            const lists = [...menu.querySelectorAll(":scope > ul.menu")];
            const home = menu.querySelector('a[href="/"]');
            if (home) {
                home.href = targetUrl();
                home.textContent = "Overview";
                if (!adminMain && !helpMain && !location.search) home.setAttribute("aria-current", "page");
                home.closest("ul").classList.add("sidebar-overview");
            }
            const targetList = lists.find((list) => list.querySelector('a[href*="target=_charts"]')) || lists.at(-1);
            if (targetList && !targetList.classList.contains("sidebar-overview")) {
                const chart = [...targetList.children].find((item) => item.querySelector('a[href*="target=_charts"]'));
                targetList.before(element("h2", "sidebar-section-title", "Targets"));
                if (chart) {
                    const reports = element("ul", "menu sidebar-reports", "");
                    reports.append(chart);
                    targetList.after(element("h2", "sidebar-section-title", "Reports"), reports);
                }
                rememberSidebar(menu);
                if (sidebarState.scrollTop > 0) menu.classList.add("sidebar-restoring");
                showGroups(menu, targetList).catch(() => {}).finally(() => menu.classList.remove("sidebar-restoring"));
                let catalogChanged = false;
                function updateGroups() {
                    if (!catalogChanged || targetList.contains(document.activeElement)) return;
                    catalogChanged = false;
                    showGroups(menu, targetList).catch(() => {});
                }
                document.addEventListener("smokeping-catalog-changed", () => {
                    catalogChanged = true;
                    updateGroups();
                });
                targetList.addEventListener("focusout", () => setTimeout(updateGroups, 0));
            }

            const account = element("nav", "sidebar-account", "");
            account.setAttribute("aria-label", "Account");
            const accountRole = element("div", "sidebar-account-role", "");
            accountRole.hidden = true;
            const help = element("a", "sidebar-account-link", "Help");
            help.href = "/smokeping/admin/help.html";
            if (helpMain) help.setAttribute("aria-current", "page");
            account.append(accountRole, help);
            sidebar.append(account);
            window.SmokePingAccess.then((role) => {
                if (!role) return;
                const operator = role === "operator";
                accountRole.textContent = operator ? "Operator access" : "Viewer access";
                accountRole.hidden = false;
                const admin = element("a", "sidebar-account-link", operator ? "Admin settings" : "Operator sign-in");
                admin.href = operator ? "/smokeping/admin/" : "/smokeping/admin/login.html?access=operator&return=%2Fsmokeping%2Fadmin%2F";
                if (adminMain) admin.setAttribute("aria-current", "location");
                help.before(admin);
                const logout = element("button", "sidebar-account-link", "Sign out");
                logout.type = "button";
                logout.addEventListener("click", async () => {
                    logout.disabled = true;
                    try {
                        const response = await fetch(accessEndpoint, {
                            method: "POST",
                            headers: { "Content-Type": "application/json", "X-SmokePing-Admin": "1" },
                            body: JSON.stringify({ action: "logout" }),
                        });
                        if (!response.ok) throw new Error();
                        location.replace(signIn);
                    } catch {
                        logout.textContent = "Retry sign-out";
                        logout.disabled = false;
                    }
                });
                account.append(logout);
            });
        }
        sidebar.querySelector(".menulinkactive")?.setAttribute("aria-current", "page");
        const filter = sidebar.querySelector("#filter");
        if (filter?.form) setupTargetSearch(filter);

        main.setAttribute("role", "main");
        main.id = "dashboard-main";
        const skip = element("a", "dashboard-skip", helpMain ? "Skip to Help" : adminMain ? "Skip to Admin settings" : "Skip to monitoring data");
        skip.href = "#dashboard-main";
        document.body.prepend(skip);
        main.tabIndex = -1;
        setupNavigation(skip);
    }

    if (adminMain) {
        mountAdminNavigation(adminMain);
        fillAdminTabs(adminMain.querySelector(".admin-nav"));
    }
    if (helpMain) {
        window.SmokePingAccess.then((role) => {
            if (!role) return;
            document.body.classList.remove("signin-page");
            helpMain.classList.replace("signin-card", "admin-page");
            mountAdminNavigation(helpMain);
            if (role === "operator") {
                const tabs = element("nav", "admin-nav", "");
                tabs.setAttribute("aria-label", "Admin settings");
                fillAdminTabs(tabs);
                helpMain.querySelector("h1").after(tabs);
            }
            initializeNavigation();
        });
    } else {
        initializeNavigation();
    }

    function selectPage(url, preferred) {
        const menu = sidebar.querySelector(".sidebar-menu");
        if (!menu) return;
        const route = new URLSearchParams(url.search.slice(1).replaceAll(";", "&"));
        const field = route.has("group") ? "group" : "target";
        const value = route.get(field);
        let link = value && menu.contains(preferred) ? preferred : null;
        if (!link && value) {
            link = [...menu.querySelectorAll("a[href]")].find((item) =>
                new URLSearchParams(item.search.slice(1).replaceAll(";", "&")).get(field) === value);
        } else if (!link && !url.search) {
            link = menu.querySelector(".sidebar-overview a");
        }
        for (const active of menu.querySelectorAll('[aria-current="page"]')) active.removeAttribute("aria-current");
        if (link) {
            link.setAttribute("aria-current", "page");
            openAncestors(link);
        }
        syncToolbarPage(route);
    }

    window.SmokePingNavigation = {
        element, targetUrl, groupUrl, activeCatalog, loadTargets, phone, selectPage, targetSearchForm, setupTargetSearch,
        dismissDrawer: () => dismissDrawer(),
    };
})();
