(() => {
    const get = (id) => document.getElementById(id);
    const form = get("login-form");
    const button = form.querySelector('button[type="submit"]');
    const { password, confirmation, setup_code: code, role } = form.elements;
    const status = get("login-status");
    const query = new URLSearchParams(location.search);
    const root = "/smokeping/";
    const switchingRole = query.get("access") === "operator";
    let setup = false;
    let submitting = false;

    function notice(text, error = false) {
        status.textContent = text;
        status.hidden = !text;
        status.dataset.error = String(error);
    }

    function goToMonitoring(accountRole, firstSetup = false) {
        const fallback = !firstSetup && accountRole === "operator" ? root + "admin/" : root;
        try {
            const url = new URL(query.get("return") || fallback, location.origin);
            if (url.pathname === "/smokeping") url.pathname = root;
            const needsOperator = url.pathname === root + "admin" || url.pathname.startsWith(root + "admin/");
            const signIn = [root + "admin/login.html", root + "admin/auth.cgi"].includes(url.pathname);
            if (url.origin === location.origin && url.pathname.startsWith(root) && !signIn &&
                (!needsOperator || accountRole === "operator") && !firstSetup) {
                if (!url.hash) url.hash = location.hash;
                location.replace(url);
                return;
            }
        } catch { /* use the role's home page for an invalid return link */ }
        location.replace(fallback);
    }

    async function request(data) {
        const options = data ? {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-SmokePing-Admin": "1" },
            body: JSON.stringify(data),
        } : {};
        const response = await fetch(root + "admin/auth.cgi", options);
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || "Sign-in is unavailable.");
        return result;
    }

    role.addEventListener("change", () => {
        get("role-help").textContent = role.value === "viewer"
            ? "Viewers can inspect measurements and trace history."
            : "Operators can change settings and run traceroutes.";
    });

    async function open() {
        try {
            const state = await request();
            const upgradeAccess = switchingRole && state.role === "viewer";
            if (state.authenticated && !upgradeAccess) return goToMonitoring(state.role);
            setup = !state.initialized;
            const title = setup ? "Set up SmokePing" : upgradeAccess ? "Sign in as operator" : "Sign in to SmokePing";
            get("login-title").textContent = title;
            document.title = title;
            get("login-description").textContent = setup
                ? "Enter a one-time code and choose an operator password with at least 12 characters."
                : upgradeAccess ? "Enter the operator password to open Admin settings."
                    : "Sign in to view this installation’s monitoring data.";
            get("role-field").hidden = setup || upgradeAccess || !state.viewer_available;
            role.disabled = setup || upgradeAccess || !state.viewer_available;
            if (upgradeAccess) role.value = "operator";
            get("setup-code-field").hidden = get("confirm-password-field").hidden = !setup;
            code.required = confirmation.required = setup;
            code.disabled = confirmation.disabled = !setup;
            get("password-label").textContent = setup ? "New operator password" : "Password";
            password.autocomplete = setup ? "new-password" : "current-password";
            password.minLength = setup ? 12 : 1;
            button.textContent = setup ? "Create operator account" : "Sign in";
            notice(query.get("changed") === "1" && !setup ? "Password changed. Sign in with the new password." : "");
            form.hidden = false;
            (setup ? code : password).focus();
        } catch {
            notice("Sign-in is unavailable. Reload the page to try again, or open Help.", true);
        }
    }

    form.addEventListener("submit", async (event) => {
        event.preventDefault();
        if (submitting) return;
        if (setup && password.value !== confirmation.value) {
            notice("The passwords do not match.", true);
            confirmation.focus();
            return;
        }
        submitting = true;
        button.disabled = true;
        try {
            const requestData = { action: setup ? "setup" : "login", password: password.value };
            if (setup) requestData.setup_code = code.value.trim();
            else requestData.role = role.value;
            const account = await request(requestData);
            form.reset();
            goToMonitoring(account.role, setup);
        } catch (error) {
            notice(error.message, true);
        } finally {
            submitting = false;
            button.disabled = false;
        }
    });
    open();
})();
