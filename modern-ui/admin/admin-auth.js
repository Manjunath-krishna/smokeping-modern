(() => {
    const login = new URL("login.html", location.href);
    login.searchParams.set("return", location.pathname + location.search + location.hash);

    async function request(path, options = {}) {
        const headers = { ...options.headers };
        if (options.method === "POST") headers["X-SmokePing-Admin"] = "1";
        const response = await fetch(path, { ...options, headers });
        if (response.status === 401) {
            document.dispatchEvent(new Event("smokeping-session-expired"));
            location.replace(login);
            return new Promise(() => {});
        }
        return response;
    }

    async function json(path, options, fallback) {
        const response = await request(path, options);
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || fallback);
        return result;
    }

    async function check() {
        const role = await window.SmokePingAccess;
        if (!role) throw new Error("Admin sign-in is unavailable.");
        if (role !== "operator") {
            location.replace("/smokeping/");
            return new Promise(() => {});
        }
    }

    window.SmokeAdmin = { request, json, ready: check() };
})();
