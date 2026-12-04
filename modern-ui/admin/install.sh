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
for asset in login.html help.html login.js admin-auth.js index.html admin.js \
    targets.html targets.js rrd-rebuild.html rrd-rebuild.js alerts.html alerts.js; do
    install -m 0644 "$source/$asset" "$web/admin/$asset"
done

for script in auth login-redirect targets rrd-rebuild alerts; do
    install -m 0755 "$source/$script.cgi" "$web/admin/$script.cgi"
done
install -m 0755 "$source/admin.cgi" "$web/admin/settings.cgi"
install -m 0755 "$source/monitor.cgi" "$web/monitor.cgi"

zone=$(cat "$runtime/timezone")
{
    printf 'FcgidInitialEnv TZ %s\n' "$zone"
    for endpoint in monitor admin/settings admin/targets admin/rrd-rebuild admin/alerts admin/auth admin/login-redirect; do
        printf '<Location "/smokeping/%s.cgi">\n    SetHandler cgi-script\n</Location>\n' "$endpoint"
    done
    if [ -n "${SMOKEPING_PUBLIC_ORIGIN:-}" ]; then
        printf 'SetEnv SMOKEPING_PUBLIC_ORIGIN "%s"\n' "$SMOKEPING_PUBLIC_ORIGIN"
    fi
    cat "$source/access.conf"
} > "$staged"
# Keep the stock root redirect on the operator's configured public origin.
sed -i 's|^RewriteRule \^/\$ /smokeping/ \[R\]$|RewriteRule ^/$ /smokeping/admin/login-redirect.cgi?root=1 [PT,L]|' "$apache_config/httpd.conf"
install -m 0644 "$staged" "$site"
