#!/usr/bin/with-contenv sh
set -eu

source=/usr/local/lib/smokeping-admin
web=/usr/share/webapps/smokeping
runtime=/run/smokeping-admin
apache_config=${SMOKEPING_APACHE_CONFIG:-/config}
site="$apache_config/site-confs/zz-smokeping-admin.conf"
staged=$(mktemp)
trap 'rm -f "$staged"' EXIT
# If initialization fails Apache must not fall back to the upstream public alias.
printf '<LocationMatch "^/smokeping(?:/|$)">\n    Require all denied\n</LocationMatch>\n' > "$site"

if [ "${SMOKEPING_ROLE:-}" != dashboard ]; then
    install -d -o abc -g abc -m 0750 "$runtime"
    if ! find /data -name '*.rrd*' -print -quit | grep -q . &&
        [ ! -e /config/.smokeping-admin/settings.sqlite3 ] &&
        cmp -s /config/Targets /defaults/smoke-conf/Targets; then
        cat > /config/Targets <<'TARGETS'
*** Targets ***

probe = FPing
menu = Top
title = SmokePing
TARGETS
        if [ "${SMOKEPING_RRD_PROFILE:-}" = compact ] && cmp -s /config/Database /defaults/smoke-conf/Database; then
            sed -i -e 's/1008$/576/' -e 's/4320$/1440/' -e 's/720$/365/' /config/Database
        fi
    fi
    s6-setuidgid abc /usr/bin/python3 "$source/settings.py"
    s6-setuidgid abc /usr/bin/python3 "$source/auth.py"
    /usr/bin/python3 "$source/auth.py" validate-origin
    s6-setuidgid abc /usr/bin/python3 "$source/targets.py" apply
    s6-setuidgid abc /usr/bin/python3 "$source/rrd_rebuild.py" prepare
    s6-setuidgid abc /usr/bin/python3 "$source/alerts.py" init
fi
install -m 0755 "$source/session-map.py" /usr/local/bin/smokeping-session-map
install -d -m 0755 "$web/admin"
install -m 0644 "$source/login.html" "$web/admin/login.html"
install -m 0644 "$source/help.html" "$web/admin/help.html"
install -m 0644 "$source/login.js" "$web/admin/login.js"
install -m 0644 "$source/admin-auth.js" "$web/admin/admin-auth.js"
install -m 0755 "$source/auth.cgi" "$web/admin/auth.cgi"
install -m 0755 "$source/login-redirect.cgi" "$web/admin/login-redirect.cgi"
install -m 0755 "$source/monitor.cgi" "$web/monitor.cgi"
install -m 0644 "$source/index.html" "$web/admin/index.html"
install -m 0644 "$source/admin.js" "$web/admin/admin.js"
install -m 0755 "$source/admin.cgi" "$web/admin/settings.cgi"
install -m 0644 "$source/targets.html" "$web/admin/targets.html"
install -m 0644 "$source/targets.js" "$web/admin/targets.js"
install -m 0755 "$source/targets.cgi" "$web/admin/targets.cgi"
install -m 0644 "$source/rrd-rebuild.html" "$web/admin/rrd-rebuild.html"
install -m 0644 "$source/rrd-rebuild.js" "$web/admin/rrd-rebuild.js"
install -m 0755 "$source/rrd-rebuild.cgi" "$web/admin/rrd-rebuild.cgi"
install -m 0644 "$source/alerts.html" "$web/admin/alerts.html"
install -m 0644 "$source/alerts.js" "$web/admin/alerts.js"
install -m 0755 "$source/alerts.cgi" "$web/admin/alerts.cgi"

zone=$(cat "$runtime/timezone")
{
    printf '<Location "/smokeping/monitor.cgi">\n    SetHandler cgi-script\n</Location>\n'
    printf 'FcgidInitialEnv TZ %s\n' "$zone"
    printf '<Location "/smokeping/admin/settings.cgi">\n    SetHandler cgi-script\n</Location>\n'
    printf '<Location "/smokeping/admin/targets.cgi">\n    SetHandler cgi-script\n</Location>\n'
    printf '<Location "/smokeping/admin/rrd-rebuild.cgi">\n    SetHandler cgi-script\n</Location>\n'
    printf '<Location "/smokeping/admin/alerts.cgi">\n    SetHandler cgi-script\n</Location>\n'
    printf '<Location "/smokeping/admin/auth.cgi">\n    SetHandler cgi-script\n</Location>\n'
    printf '<Location "/smokeping/admin/login-redirect.cgi">\n    SetHandler cgi-script\n</Location>\n'
    if [ -n "${SMOKEPING_PUBLIC_ORIGIN:-}" ]; then
        printf 'SetEnv SMOKEPING_PUBLIC_ORIGIN "%s"\n' "$SMOKEPING_PUBLIC_ORIGIN"
    fi
    cat "$source/access.conf"
} > "$staged"
# Keep the stock root redirect on the operator's configured public origin.
sed -i 's|^RewriteRule \^/\$ /smokeping/ \[R\]$|RewriteRule ^/$ /smokeping/admin/login-redirect.cgi?root=1 [PT,L]|' "$apache_config/httpd.conf"
install -m 0644 "$staged" "$site"
