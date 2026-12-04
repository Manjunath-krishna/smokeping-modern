use strict;
use warnings;
use JSON::MaybeXS qw(encode_json);
use Smokeping ();
use Time::HiRes qw(time);

my ($mode, $path, $temporary) = @ARGV;
die "Expected inventory, rrd, or probe mode" unless defined $mode && $mode =~ /\A(?:inventory|rrd|probe)\z/;
my $config = Smokeping::get_config(Smokeping::get_parser(), $path);
my @inventory;

sub walk {
    my ($tree, $parent) = @_;
    for my $key (sort keys %{$tree}) {
        next if $key =~ /^__/ || ref $tree->{$key} ne "HASH";
        my $node = $tree->{$key};
        my $id = $parent ? "$parent.$key" : $key;
        next if ($node->{hide} // "") eq "yes";
        my $target = $node->{__tree_link} || $node;
        my $host = $target->{host} // "";
        push @inventory, {
            id => $id, parent => $parent, name => $node->{menu} || $key,
            title => $target->{title} // "",
            address => $host =~ m{^/} ? "" : $host,
            kind => $host ? "host" : "group", probe => $target->{probe} // "",
            archive_id => $node->{__real_path} ? join('.', @{$node->{__real_path}}) : $id,
        };
        walk($node, $id);
    }
}

if ($mode eq "inventory") {
    walk($config->{Targets}, "");
    print encode_json(\@inventory), "\n";
    exit;
}

# Use SmokePing's real probe objects, but never initialize RRDs or alerts.
open my $results, ">&", \*STDOUT or die $!;
open STDOUT, ">&", \*STDERR or die $!;
$config->{General}{datadir} = $temporary;
$config->{General}{dyndir} = $temporary;
$config->{General}{imgcache} = $temporary;
my $probes = Smokeping::load_probes($config);
Smokeping::add_targets($config, $probes, $config->{Targets}, $temporary);
if ($mode eq "rrd") {
    $config->{__hierarchies} = {};
    Smokeping::init_alerts($config) if $config->{Alerts};
    my $create = \&RRDs::create;
    no warnings "redefine";
    local *RRDs::create = sub {
        $create->(@_);
        my $error = RRDs::error();
        die "Unable to create RRD template: $error" if $error;
    };
    Smokeping::init_target_tree($config, $probes, $config->{Targets}, $temporary);
    print {$results} encode_json({ ok => 1 }), "\n";
    exit;
}
my $base_interval = $config->{Database}{step};
my @names = sort keys %{$probes};

sub measure {
    my ($names, $interval) = @_;
    my $start = time();
    for my $name (@{$names}) {
        $probes->{$name}->ping();
    }
    return { label => join(", ", @{$names}), seconds => time() - $start, interval => 0 + $interval };
}

my @measurements;
if (($config->{General}{concurrentprobes} // "yes") eq "yes") {
    my %children;
    for my $name (@names) {
        my $pid = fork();
        die "Unable to start probe" unless defined $pid;
        if (!$pid) {
            my $measurement = measure([$name], $probes->{$name}->step());
            open my $file, ">", "$temporary/measurement-$$" or die $!;
            print {$file} encode_json($measurement);
            close $file or die $!;
            exit 0;
        }
        $children{$pid} = 1;
    }
    for my $pid (keys %children) {
        waitpid($pid, 0);
        die "Probe measurement failed" if $?;
        open my $file, "<", "$temporary/measurement-$pid" or die $!;
        local $/;
        push @measurements, JSON::MaybeXS::decode_json(<$file>);
        close $file;
    }
} else {
    push @measurements, measure(\@names, $base_interval);
}
print {$results} encode_json(\@measurements), "\n";
