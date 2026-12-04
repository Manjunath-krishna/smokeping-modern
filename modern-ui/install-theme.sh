#!/bin/sh
set -eu

template=/etc/smokeping/basepage.html
sed -i 's/<html>/<html lang="en">/' "$template"
sed -i 's@<##smokelogo##>@<a class="dashboard-brand" href="/smokeping/smokeping.cgi">SmokePing</a>@' "$template"
sed -i 's@<link href="data:image/x-icon;[^"]*" rel="icon" type="image/x-icon" />@<link rel="icon" type="image/png" href="/smokeping/favicon.png">@' "$template"
install -m 0644 /defaults/favicon.png /usr/share/webapps/smokeping/favicon.png
install -m 0644 /defaults/modern-screen.css /usr/share/webapps/smokeping/css/modern-screen.css
install -m 0644 /defaults/navigation.js /usr/share/webapps/smokeping/js/navigation.js
install -m 0644 /defaults/investigations.js /usr/share/webapps/smokeping/js/investigations.js
install -m 0644 /defaults/charts.js /usr/share/webapps/smokeping/js/charts.js
install -m 0644 /defaults/dashboard.js /usr/share/webapps/smokeping/js/dashboard.js
native=/usr/share/webapps/smokeping/js/smokeping.js
if ! grep -q 'dashboard-shell' "$native"; then
    sed -i '/let refresh = setTimeout(function () {/i\       if (!document.body.classList.contains("dashboard-shell")) {' "$native"
    sed -i "/if (\$('zoom') != null) {/i\       }" "$native"
fi
if ! grep -q 'css/modern-screen.css' "$template"; then
    sed -i '/<\/head>/i\    <link rel="stylesheet" href="css/modern-screen.css" media="screen">' "$template"
fi
if ! grep -q 'js/dashboard.js' "$template"; then
    sed -i '/<\/body>/i\    <script src="js/dashboard.js" defer></script>' "$template"
fi

if ! grep -q 'js/navigation.js' "$template"; then
    sed -i '/js\/dashboard.js/i\    <script src="js/navigation.js" defer></script>' "$template"
fi

if ! grep -q 'js/charts.js' "$template"; then
    sed -i '/js\/dashboard.js/i\    <script src="js/charts.js" defer></script>' "$template"
fi

if ! grep -q 'js/investigations.js' "$template"; then
    sed -i '/js\/dashboard.js/i\    <script src="js/investigations.js" defer></script>' "$template"
fi

# Keep the upstream HTML shell and sorters. The dashboard reads measurements directly.
perl -0pi -e '
    my $preview = q^$page .= "<div class=\"".panel_heading_class()."\"><h2>$cfg->{Presentation}{charts}{$chart}{title}</h2></div>\n";^;
    my $preview_with_value = q^my $ranking_value = $charts{$chart}[0] ? 0 + $charts{$chart}[0]{value} : "";
            my $sorter = ref $cfg->{Presentation}{charts}{$chart}{__obj};
            $page .= "<div class=\"".panel_heading_class()."\"><h2 data-chart-id=\"$chart\" data-sorter=\"$sorter\" data-ranking-value=\"$ranking_value\">$cfg->{Presentation}{charts}{$chart}{title}</h2></div>\n";^;
    my $detail = q^$page .= "<div class=\"panel-heading\"><h2>$rank.";^;
    my $detail_with_value = q^my $ranking_value = 0 + $chartentry->{value};
            my $sorter = ref $cfg->{Presentation}{charts}{$chart}{__obj};
            $page .= "<div class=\"panel-heading\"><h2 data-sorter=\"$sorter\" data-ranking-value=\"$ranking_value\">$rank.";^;
    if (!/data-ranking-value/) {
        s/\Q$preview\E/$preview_with_value/ or die "Unsupported native ranking overview";
        s/\Q$detail\E/$detail_with_value/ or die "Unsupported native ranking detail";
    }
    if (!/data-graph-seconds/) {
        my $chart_link = q^$page .= qq{<a data-graph-seconds="3600" href="} . cgiurl($q,$cfg)
            . "?target=" . uri_escape(join(".", @{$chartentry->{open}})) . qq{">Open target</a>};^;
        my $count = s/\$page \.= get_detail\(\$cfg,\$q,\$tree,\$chartentry->\{open\},\x27c\x27\);/$chart_link/g;
        die "Unsupported native chart markup" unless $count == 2;
    }
    if (!/modern_graph_page/) {
        my $detail_call = q^my $getdetailoutput = get_detail( $cfg,$q,$tree,$open_orig );^;
        my $modern_graph_page = q^my $modern_graph_page = ($q->param("displaymode") || "") ne "a";
            my $getdetailoutput = $modern_graph_page ? "" : get_detail( $cfg,$q,$tree,$open_orig );^;
        my $overview_call = q^get_overview( $cfg,$q,$tree,$open)^;
        s/\Q$detail_call\E/$modern_graph_page/ or die "Unsupported native target page";
        s/\Q$overview_call\E/""/ or die "Unsupported native overview page";
    }
' /usr/share/smokeping/Smokeping.pm

# The catalog worker publishes this file atomically after startup.
ln -sf /run/smokeping-admin/target-catalog.json /usr/share/webapps/smokeping/js/target-catalog.json

# Publish only searchable target fields, never the configuration file itself.
index=/usr/share/webapps/smokeping/js/target-index.json
runtime_index=/run/smokeping-admin/target-index.json
if [ "${SMOKEPING_ROLE:-}" = dashboard ]; then
    ln -sf "$runtime_index" "$index"
else
    staged=$(mktemp "${runtime_index}.XXXXXX")
    trap 'rm -f "$staged"' EXIT
    if perl -I /usr/share/smokeping /defaults/export-targets.pl > "$staged"; then
        chown abc:abc "$staged"
        chmod 0644 "$staged"
        mv -f "$staged" "$runtime_index"
        ln -sf "$runtime_index" "$index"
    else
        rm -f "$index"
        echo "SmokePing target index unavailable. Using the built-in target list." >&2
    fi
fi

install -m 0644 /usr/local/lib/smokeping-trace/apache.conf "${SMOKEPING_APACHE_CONFIG:-/config}/site-confs/smokeping-traceroute.conf"
install -m 0755 /usr/local/lib/smokeping-trace/trace-history.cgi /usr/share/webapps/smokeping/trace-history.cgi
install -m 0755 /usr/local/lib/smokeping-trace/measurements.cgi /usr/share/webapps/smokeping/measurements.cgi
install -m 0644 /usr/local/lib/smokeping-trace/traceroute.js /usr/share/webapps/smokeping/js/traceroute.js
if ! grep -q 'js/traceroute.js' "$template"; then
    sed -i '/<\/body>/i\    <script src="js/traceroute.js" defer></script>' "$template"
fi
