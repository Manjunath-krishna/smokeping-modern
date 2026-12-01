#!/bin/sh
set -eu

# The collector owns bootstrap, scheduled jobs and the runtime snapshots.
export SMOKEPING_ROLE=dashboard SMOKEPING_APACHE_CONFIG=/run/dashboard-apache
while [ ! -s /run/smokeping-admin/timezone ] || [ ! -s /config/site-confs/smokeping.conf ]; do
    sleep 1
done
user_id=${PUID:-911}
group_id=${PGID:-911}
if [ "$(id -g abc)" != "$group_id" ]; then groupmod -o -g "$group_id" abc; fi
if [ "$(id -u abc)" != "$user_id" ]; then usermod -o -u "$user_id" abc; fi
install -d -o abc -g abc /run/apache2 /var/cache/smokeping
mkdir -p "$SMOKEPING_APACHE_CONFIG/site-confs"
cp /config/httpd.conf "$SMOKEPING_APACHE_CONFIG/httpd.conf"
cp /config/site-confs/*.conf "$SMOKEPING_APACHE_CONFIG/site-confs/"
sed -i "s|/config/site-confs/|$SMOKEPING_APACHE_CONFIG/site-confs/|g" "$SMOKEPING_APACHE_CONFIG/httpd.conf"
ln -sf "$SMOKEPING_APACHE_CONFIG/httpd.conf" /etc/apache2/httpd.conf
ln -sfn /usr/share/webapps/smokeping /var/www/localhost/smokeping
ln -sfn /var/cache/smokeping /usr/share/webapps/smokeping/cache
ln -sf /config/smokeping_secrets /etc/smokeping/smokeping_secrets
sed -i 's|smokeping_cgi /etc/config|smokeping_cgi /etc/smokeping/config|' /usr/share/webapps/smokeping/smokeping.cgi
install -m 0755 /defaults/tcpping /usr/bin/tcpping
/usr/bin/python3 /usr/local/lib/smokeping-admin/auth.py validate-origin
sh /custom-cont-init.d/25-modern-admin
sh /custom-cont-init.d/30-modern-theme
/usr/sbin/httpd -t
exec /usr/sbin/httpd -D FOREGROUND
