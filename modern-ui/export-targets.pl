use strict;
use warnings;
use JSON::MaybeXS qw(encode_json);
use Smokeping ();

# Use the collector's parser so includes and inherited probe settings work.
my $config = Smokeping::get_config(Smokeping::get_parser(), '/etc/smokeping/config');
# Probe constructors can print diagnostic lines. Keep the index valid JSON.
open my $results, ">&", \*STDOUT or die $!;
open STDOUT, ">&", \*STDERR or die $!;
my $probes = Smokeping::load_probes($config);
my @targets;
my @periods = map { { label => $_->[0], seconds => Smokeping::exp2seconds($_->[1]) } }
    @{$config->{Presentation}{detail}{_table} || []};

sub graph_members {
    my ($host) = @_;
    my @members;
    my %seen;
    for my $reference (split /\s+/, $host) {
        next unless $reference =~ m{^/([A-Za-z0-9_-]+(?:/[A-Za-z0-9_-]+)*)(?:~([A-Za-z0-9_-]+))?$};
        my ($path, $slave) = ($1, $2);
        my @parts = split m{/}, $path;
        my $id = join '.', @parts;
        my $member = Smokeping::get_tree($config, \@parts);
        my $label = $member->{menu} || $id;
        my $archive = $member->{__real_path} ? join('.', @{$member->{__real_path}}) : $id;
        if (defined $slave) {
            $id .= "~$slave";
            $archive .= "~$slave";
            $label .= " (" . ($config->{Slaves}{$slave}{display_name} || $slave) . ")";
        }
        push @members, { id => $id, label => $label, archive => $archive } unless $seen{$id}++;
    }
    return \@members;
}

sub collect_targets {
    my ($tree, $path, $groups) = @_;

    for my $key (sort keys %{$tree}) {
        next if $key =~ /^__/ || ref $tree->{$key} ne 'HASH';
        my $node = $tree->{$key};
        my $target = $node->{__tree_link} || $node;
        next if ($target->{hide} // '') eq 'yes';

        my $id = length $path ? "$path.$key" : $key;
        my $label = $target->{menu} || $key;
        my $host = $target->{host};
        if (defined $host && length $host) {
            my $probe = $probes->{$target->{probe} // ''};
            my $aggregate = $host =~ m{^/};
            my @sources = $aggregate || ($target->{nomasterpoll} // 'no') eq 'no'
                ? ({ id => $id }) : ();
            if (!$aggregate) {
                for my $slave (split /\s+/, $target->{slaves} // '') {
                    push @sources, {
                        id => "$id~$slave",
                        label => $config->{Slaves}{$slave}{display_name} || $slave,
                    };
                }
            }
            push @targets, {
                id => $id,
                label => $label,
                title => $target->{title} // '',
                group => join(' / ', @{$groups}),
                address => $aggregate ? '' : $host,
                ($aggregate ? (members => graph_members($host)) : ()),
                graph_sources => \@sources,
                graph_periods => \@periods,
                archive_id => $node->{__real_path} ? join('.', @{$node->{__real_path}}) : $id,
                step => 0 + ($probe ? $probe->step() : $config->{Database}{step}),
            };
        }
        collect_targets($node, $id, [@{$groups}, $label]);
    }
}

collect_targets($config->{Targets}, '', []);
print {$results} encode_json(\@targets), "\n";
