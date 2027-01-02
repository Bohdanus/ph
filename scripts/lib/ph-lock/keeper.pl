#!/usr/bin/env perl
use strict;
use warnings;
use Fcntl qw(:flock O_RDWR O_NOFOLLOW O_NONBLOCK);
use Errno qw(ESRCH EAGAIN EWOULDBLOCK);
use IO::Select;
use IO::Handle;
use JSON::PP qw(decode_json encode_json);
use Time::HiRes qw(time sleep);

# Kernel slots and holder records have different formats. Never interpret slot
# contents as holder JSON, and never create or change a slot during this probe.
if (($ARGV[0] // '') eq '--probe-slot') {
  my $path = $ARGV[1];
  defined($path) or exit 2;
  my @path_before = lstat($path);
  @path_before && !-l $path && -f $path or exit 2;
  sysopen(my $slot_probe, $path, O_RDWR | O_NOFOLLOW | O_NONBLOCK) or exit 2;
  my @path_after = lstat($path);
  my @opened = stat($slot_probe);
  @path_after && !-l $path && -f $slot_probe
    && @opened && $opened[0] == $path_after[0] && $opened[1] == $path_after[1]
    or exit 2;
  if (!flock($slot_probe, LOCK_EX | LOCK_NB)) {
    if ($! == EAGAIN || $! == EWOULDBLOCK) { print "LIVE\n"; exit 0; }
    exit 2;
  }
  close $slot_probe or exit 2;
  print "FREE\n";
  exit 0;
}

if (($ARGV[0] // '') eq '--probe') {
  my $path = $ARGV[1];
  open my $probe, '+<', $path or exit 2;
  if (!flock($probe, LOCK_EX | LOCK_NB)) { print "LIVE\n"; exit 0; }
  seek($probe, 0, 0);
  my $record_text = do { local $/; <$probe> };
  my $record = eval { decode_json($record_text) };
  ref($record) eq 'HASH' or exit 2;
  $| = 1; print 'STALE ' . encode_json($record) . "\n";
  while (defined <STDIN>) { }
  exit 0;
}

if (($ARGV[0] // '') eq '--reap-mutex') {
  my $path = $ARGV[1];
  open my $mutex, '>>', $path or do { print "UNAVAILABLE: cannot open reaper mutex\n"; exit 2; };
  $| = 1; print "WAITING\n";
  flock($mutex, LOCK_EX) or do { print "UNAVAILABLE: cannot acquire reaper mutex\n"; exit 2; };
  print "REAPER_LOCKED\n";
  while (defined <STDIN>) { }
  exit 0;
}

my ($locks_json, $record_path, $metadata_json, $max_hold_ms, $admission_path, $defer_arm) = @ARGV;
# A caller that still has to take more slots sends ARM when its LAST slot is held; until then the max-hold watchdog does not run,
# because it would otherwise kill the waiting caller for time spent queueing.
my $inbox = '';
my $armed = (($defer_arm // '') eq 'defer') ? 0 : 1;
my $locks = decode_json($locks_json);
my $meta = decode_json($metadata_json);
my ($lock_fh, $record_fh, $slot, $pgid, $stop, $released, $acquired_at, $hold_expired) = (undef, undef, undef, undef, 0, 0, undef, 0);
my $selector = IO::Select->new();
$selector->add(\*STDIN);
my $cursor = 0;
$| = 1;
print "WAITING\n";

sub write_record {
  my ($fh, $data) = @_;
  seek($fh, 0, 0); truncate($fh, 0);
  print {$fh} encode_json($data), "\n"; $fh->flush();
}
sub caller_closed {
  return 0 unless $selector->can_read(0);
  my $read = sysread(STDIN, my $discard, 4096);
  return !defined($read) || $read == 0;
}
sub wait_for_lock {
  my ($fh) = @_;
  while (!$stop) {
    return 0 if caller_closed();
    return 1 if flock($fh, LOCK_EX | LOCK_NB);
    sleep 0.1;
  }
  return 0;
}
sub group_identity_matches {
  my $identity = $meta->{groupIdentityToken};
  return 0 unless defined $identity;
  return 0 unless $identity =~ /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  my $line = `LC_ALL=C ps -ww -p $pgid -o pid=,pgid=,command= 2>/dev/null`;
  return $? == 0 && $line =~ /^\s*\Q$pgid\E\s+\Q$pgid\E\s+ph-lock-group-\Q$identity\E\s*$/;
}
sub group_is_absent {
  my ($target_pgid) = @_;
  return 0 if kill 0, -$target_pgid;
  return $! == ESRCH;
}
sub wait_for_group_absence {
  my ($target_pgid, $seconds) = @_;
  my $until = time() + $seconds;
  while (time() < $until) {
    return 1 if group_is_absent($target_pgid);
    sleep 0.1;
  }
  return group_is_absent($target_pgid);
}
sub stop_group {
  if ($pgid && $pgid > 1) {
    return 1 if group_is_absent($pgid);
    # Without a proven leader nothing may be signalled, but a group that is present is not yet a group that stays.
    # The wrapper asks for release as soon as the leader has exited, while members killed with it can still be
    # exiting, or dead and waiting for init to reap them; both count as members. Watch, without signalling, for a
    # bounded time, and keep the record only if the group is still there. The wrapper waits longer than this.
    return wait_for_group_absence($pgid, 5) unless group_identity_matches();
    my $term_sent = kill 'TERM', -$pgid;
    return 0 unless $term_sent || $! == ESRCH;
    return 1 if wait_for_group_absence($pgid, 5);
    # The leader can have exited during the wait (it kills its own group): same rule, watch and do not signal.
    return wait_for_group_absence($pgid, 1) unless group_identity_matches();
    # PH_FAULT is the existing child-only test fault mechanism. Skipping this
    # signal lets the integration test prove that a live group keeps its record.
    if (($ENV{PH_FAULT} // '') ne 'keeper-before-sigkill') {
      my $kill_sent = kill 'KILL', -$pgid;
      return 0 unless $kill_sent || $! == ESRCH;
    }
    # Sending a signal is not proof of exit. Preserve the stale record whenever
    # the group survives, the signal fails, or its state cannot be established.
    return wait_for_group_absence($pgid, 1);
  }
  return unless $hold_expired;
  my $owner_pid = $meta->{pid};
  return unless $owner_pid && $owner_pid > 1;
  kill 'TERM', $owner_pid;
  my $until = time() + 5;
  while (time() < $until) {
    my $alive = kill 0, $owner_pid;
    last unless $alive;
    sleep 0.1;
  }
  kill 'KILL', $owner_pid if kill 0, $owner_pid;
}
$SIG{TERM} = sub { $stop = 1; };
$SIG{HUP} = sub { $stop = 1; };
$SIG{INT} = sub { $stop = 1; };

if (@$locks == 1) {
  my $candidate = $locks->[0];
  open my $try, '>>', $candidate or do { print "UNAVAILABLE: cannot open lock file\n"; exit 2; };
  if (!flock($try, LOCK_EX | LOCK_NB)) {
    print "QUEUED\n";
    if (wait_for_lock($try)) {
      $lock_fh = $try; $slot = $candidate; $acquired_at = time();
    } elsif (!$stop) {
      print "UNAVAILABLE: cannot acquire lock file\n"; exit 2;
    } else {
      close $try;
    }
  } else {
    $lock_fh = $try; $slot = $candidate; $acquired_at = time();
  }
} else {
  my $admission_fh;
  if ($admission_path) {
    open $admission_fh, '>>', $admission_path or do { print "UNAVAILABLE: cannot open admission lock\n"; exit 2; };
    print "QUEUED\n";
    $stop = 1 unless wait_for_lock($admission_fh);
  }
  while (!$lock_fh && !$stop) {
    for my $offset (0 .. $#$locks) {
      my $candidate = $locks->[($cursor + $offset) % scalar(@$locks)];
      open my $try, '>>', $candidate or do { print "UNAVAILABLE: cannot open lock file\n"; exit 2; };
      if (flock($try, LOCK_EX | LOCK_NB)) { $lock_fh = $try; $slot = $candidate; $acquired_at = time(); last; }
      close $try;
    }
    last if $lock_fh;
    $cursor = ($cursor + 1) % scalar(@$locks);
    if ($selector->can_read(0.5 + rand(0.25))) {
      my $read = sysread(STDIN, my $discard, 4096);
      last unless $read;
    }
  }
  close $admission_fh if $admission_fh;
}
exit 0 if !$lock_fh;

open $record_fh, '+>', $record_path or do { print "UNAVAILABLE: cannot create holder record\n"; exit 2; };
flock($record_fh, LOCK_EX | LOCK_NB) or do { print "UNAVAILABLE: cannot lock holder record\n"; exit 2; };
$meta->{keeperPid} = $$;
$meta->{slot} = $slot;
$meta->{acquiredAt} = time();
chmod 0600, $record_path;
write_record($record_fh, $meta);
print "ACQUIRED\n";

while (!$stop && !$released) {
  if ($armed && $max_hold_ms > 0 && (time() - $acquired_at) * 1000 >= $max_hold_ms) {
    print "EXPIRED\n"; $stop = 1; $hold_expired = 1; last;
  }
  next unless $selector->can_read(0.5);
  # sysread, not <STDIN>: a buffered read would pull "ARM\nPGID ..." in one gulp and return only the first line, leaving the second
  # unread (the select sees an empty pipe) until another write arrives.
  my $read = sysread(STDIN, $inbox, 4096, length $inbox);
  if (!$read) { $stop = 1; last; }
  while (!$stop && !$released && $inbox =~ s/^([^\n]*)\n//) {
    my $line = $1;
    if ($line =~ /^PGID\s+(\d+)(?:\s+((?!PHGROUP=).+?))?(?:\s+PHGROUP=([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}))?$/ && $1 > 1) {
      $pgid = 0 + $1; $meta->{pgid} = $pgid;
      $meta->{groupStartToken} = $2 if defined $2;
      $meta->{groupIdentityToken} = $3 if defined $3;
      write_record($record_fh, $meta); print "GROUPED\n";
    } elsif ($line eq 'ARM') {
      $armed = 1; $acquired_at = time();
    } elsif ($line eq 'RELEASE DRAIN') {
      # Managed wrappers request verified group drainage before releasing their slot.
      $stop = 1; print "RELEASING\n";
    } elsif ($line eq 'RELEASE') {
      $released = 1; print "RELEASED\n";
    }
  }
}
my $safe_to_remove = 1;
$safe_to_remove = stop_group() if $stop && !$released && $pgid && $pgid > 1;
stop_group() if $stop && !$released && !$pgid;
close $record_fh if $record_fh;
unlink $record_path if $safe_to_remove && -e $record_path;
exit 0;
