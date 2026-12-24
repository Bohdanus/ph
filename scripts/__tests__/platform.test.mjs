import { describe, expect, it, vi } from 'vitest';
import { assertSupportedPlatform, evaluatePlatform, parseGitVersion, versionAtLeast } from '../lib/platform.mjs';
import { classifyFilesystemType, collectPlatformChecks, inspectFilesystem } from '../doctor-platform.mjs';

describe('orchestration platform checks', () => {
  it('rejects Windows-native orchestration with the WSL2/Linux-filesystem fix', () => {
    const result = evaluatePlatform({ platform: 'win32', env: {} });
    expect(result.supported).toBe(false);
    expect(result.message).toContain('WSL2');
    expect(result.message).toContain('/home/<user>/src/ph');
  });

  it('logs the explicit Windows bypass', () => {
    const log = vi.fn();
    expect(assertSupportedPlatform({ platform: 'win32', env: { PH_ALLOW_WIN32: '1' }, log })).toMatchObject({
      supported: true,
      bypassed: true,
    });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('PH_ALLOW_WIN32=1'));
  });

  it('compares Git versions numerically and enforces Git 2.38', () => {
    expect(parseGitVersion('git version 2.38.0.windows.1')).toEqual([2, 38, 0]);
    expect(versionAtLeast([2, 38, 0])).toBe(true);
    expect(versionAtLeast([2, 37, 9])).toBe(false);
    expect(
      collectPlatformChecks({
        platform: 'linux',
        nodeVersion: '24.22.3',
        gitOutput: 'git version 2.37.9',
        perlAvailable: true,
        filesystem: { ok: true, detail: 'ext4' },
      }).checks.find(({ name }) => name === 'git')
    ).toMatchObject({ ok: false });
  });

  it('rejects Windows-mounted and accepts local Linux checkout filesystems', () => {
    const mountInfo = [
      '40 30 8:1 / / rw,relatime - ext4 /dev/sda rw',
      '41 40 0:42 / /mnt/c rw,relatime - 9p C:\\ rw',
    ].join('\n');
    expect(inspectFilesystem({ platform: 'linux', cwd: '/home/dev/src/ph', mountInfo })).toMatchObject({ ok: true });
    expect(inspectFilesystem({ platform: 'linux', cwd: '/mnt/c/ph', mountInfo })).toMatchObject({ ok: false });
  });
});

describe('doctor filesystem truth from synthetic mount tables (PEWORK-1275)', () => {
  const row = (id, parent, mountpoint, type, source = 'src') =>
    `${id} ${parent} 0:${id} / ${mountpoint} rw,relatime - ${type} ${source} rw`;
  const ROOT = row(30, 1, '/', 'ext4', '/dev/sda');
  const inspect = (cwd, ...rows) => inspectFilesystem({ platform: 'linux', cwd, mountInfo: rows.join('\n') });

  it.each(['nfs', 'nfs4', 'cifs', 'smbfs', 'smb3', '9p', 'v9fs', 'drvfs', 'virtiofs', 'vboxsf'])(
    'refuses a checkout on the network or shared-folder type %s',
    (type) => {
      const result = inspect('/work/ph', ROOT, row(40, 30, '/work', type));
      expect(result.ok).toBe(false);
      expect(result.detail).toContain(type);
      expect(result.detail).toContain('use a local POSIX filesystem');
    }
  );

  it.each(['fuse.sshfs', 'fuse.rclone', 'fuse.s3fs', 'fuse.gcsfuse', 'fuse.davfs2', 'fuse.vmhgfs-fuse'])(
    'refuses the explicitly remote FUSE type %s',
    (type) => {
      const result = inspect('/work/ph', ROOT, row(40, 30, '/work', type));
      expect(result.ok).toBe(false);
      expect(result.detail).toContain(type);
    }
  );

  it.each(['unknownfs', 'fuse', 'fuseblk', 'fuse.mergerfs', 'ntfs3', 'vfat', 'squashfs'])(
    'does not pass an unrecognised type %s as a local filesystem, and does not call it remote either',
    (type) => {
      const result = inspect('/work/ph', ROOT, row(40, 30, '/work', type));
      expect(result.ok).toBe(false);
      expect(result.detail).toContain('not recognised as a local POSIX filesystem');
      expect(result.detail).toContain(type);
    }
  );

  it.each(['ext2', 'ext3', 'ext4', 'xfs', 'btrfs', 'zfs', 'f2fs', 'tmpfs', 'overlay'])(
    'still accepts the ordinary local type %s',
    (type) => {
      expect(inspect('/work/ph', ROOT, row(40, 30, '/work', type))).toEqual({
        ok: true,
        detail: '/work/ph is on ' + type,
      });
    }
  );

  it('classifies types by their own name only, ignoring case and surrounding blanks', () => {
    expect(classifyFilesystemType(' EXT4 ')).toBe('local');
    expect(classifyFilesystemType('NFS4')).toBe('remote');
    expect(classifyFilesystemType('fuse.sshfs')).toBe('remote');
    expect(classifyFilesystemType('fuse')).toBe('unknown');
    expect(classifyFilesystemType('')).toBe('unknown');
    expect(classifyFilesystemType(undefined)).toBe('unknown');
    expect(classifyFilesystemType('ext4 ')).toBe('local');
    expect(classifyFilesystemType('xnfs')).toBe('unknown');
  });

  it('treats a row with no type after the separator as unknown, not as local', () => {
    expect(inspect('/work/ph', ROOT, '40 30 0:40 / /work rw,relatime - ').ok).toBe(false);
  });

  describe('stacked mounts on one path', () => {
    const lower = (type) => row(40, 30, '/mnt/work', type);
    const upper = (type) => row(50, 40, '/mnt/work', type);

    it('takes the top of the stack from the parent ids, whichever order the lines come in', () => {
      for (const rows of [
        [ROOT, lower('ext4'), upper('9p')],
        [ROOT, upper('9p'), lower('ext4')],
      ]) {
        const result = inspect('/mnt/work/ph', ...rows);
        expect(result.ok).toBe(false);
        expect(result.detail).toContain('9p');
        expect(result.detail).not.toContain('several mounts');
      }
      for (const rows of [
        [ROOT, lower('9p'), upper('ext4')],
        [ROOT, upper('ext4'), lower('9p')],
      ]) {
        expect(inspect('/mnt/work/ph', ...rows)).toEqual({ ok: true, detail: '/mnt/work/ph is on ext4' });
      }
    });

    it('follows a three-deep chain to its single top, and a local top over a remote middle passes', () => {
      const chain = (a, b, c) => [
        ROOT,
        row(40, 30, '/mnt/work', a),
        row(50, 40, '/mnt/work', b),
        row(60, 50, '/mnt/work', c),
      ];
      for (const rows of [chain('ext4', '9p', 'ext4'), chain('ext4', '9p', 'ext4').reverse()]) {
        expect(inspect('/mnt/work/ph', ...rows).ok).toBe(true);
      }
      expect(inspect('/mnt/work/ph', ...chain('ext4', 'ext4', 'nfs4')).ok).toBe(false);
    });

    it('reports an unknown, nonqualifying mount when the ids do not single out the top and the types differ', () => {
      const siblings = [row(40, 30, '/mnt/work', 'ext4'), row(50, 30, '/mnt/work', '9p')];
      for (const rows of [siblings, [...siblings].reverse()]) {
        const result = inspect('/mnt/work/ph', ROOT, ...rows);
        expect(result.ok).toBe(false);
        expect(result.detail).toContain('several mounts stacked on /mnt/work');
        expect(result.detail).toContain('ext4');
        expect(result.detail).toContain('9p');
        expect(result.detail).toContain('cannot be established');
      }
    });

    it('does the same when the ids are missing or garbled', () => {
      const result = inspect(
        '/mnt/work/ph',
        ROOT,
        'x y 0:1 / /mnt/work rw - ext4 src rw',
        'x y 0:2 / /mnt/work rw - 9p src rw'
      );
      expect(result.ok).toBe(false);
      expect(result.detail).toContain('several mounts stacked');
    });

    it('does not invent ambiguity when the stacked entries agree on the type or are all local', () => {
      expect(inspect('/mnt/work/ph', ROOT, row(40, 30, '/mnt/work', 'ext4'), row(50, 30, '/mnt/work', 'ext4')).ok).toBe(
        true
      );
      expect(inspect('/mnt/work/ph', ROOT, row(40, 30, '/mnt/work', 'ext4'), row(50, 30, '/mnt/work', 'xfs')).ok).toBe(
        true
      );
      expect(inspect('/mnt/work/ph', ROOT, row(40, 30, '/mnt/work', '9p'), row(50, 30, '/mnt/work', 'nfs4')).ok).toBe(
        false
      );
    });

    it('treats stacked entries of unrecognised and local type as ambiguous when the ids are silent', () => {
      const result = inspect('/mnt/work/ph', ROOT, row(40, 30, '/mnt/work', 'ext4'), row(50, 30, '/mnt/work', 'fuse'));
      expect(result.ok).toBe(false);
      expect(result.detail).toContain('several mounts stacked');
    });
  });

  describe('nested mounts and path boundaries', () => {
    const rows = [ROOT, row(41, 30, '/mnt/c', '9p'), row(42, 41, '/mnt/c/native', 'ext4')];

    it('keeps the longest matching mountpoint for nested mounts', () => {
      expect(inspect('/mnt/c/native/ph', ...rows)).toEqual({ ok: true, detail: '/mnt/c/native/ph is on ext4' });
      expect(inspect('/mnt/c/other/ph', ...rows).ok).toBe(false);
      expect(inspect('/mnt/c', ...rows).ok).toBe(false);
    });

    it('does not let /mnt/c claim /mnt/case or /mnt/c2', () => {
      expect(inspect('/mnt/case/ph', ...rows).ok).toBe(true);
      expect(inspect('/mnt/c2/ph', ...rows).ok).toBe(true);
    });

    it('decodes octal escapes in mountpoints, including spaces', () => {
      const spaced = [ROOT, row(40, 30, '/mnt/my\\040drive', '9p')];
      expect(inspect('/mnt/my drive/ph', ...spaced).ok).toBe(false);
      expect(inspect('/mnt/my/ph', ...spaced).ok).toBe(true);
    });
  });

  describe('malformed and unavailable tables', () => {
    it('ignores malformed and relative rows and still resolves from the good ones', () => {
      const result = inspect(
        '/work/ph',
        'garbage',
        'no separator here',
        '1 2 3 - ext4',
        '40 30 0:40 / relative/path rw - 9p src rw',
        ROOT
      );
      expect(result).toEqual({ ok: true, detail: '/work/ph is on ext4' });
    });

    it('reports that no filesystem could be found for an empty or fully malformed table', () => {
      expect(inspect('/work/ph', '')).toEqual({
        ok: false,
        detail: 'could not find the filesystem containing /work/ph',
      });
      expect(inspect('/work/ph', 'garbage').ok).toBe(false);
    });

    it('reports an unsupported platform as nonqualifying with the reason', () => {
      const result = inspectFilesystem({ platform: 'freebsd', cwd: '/work/ph' });
      expect(result).toEqual({ ok: false, detail: 'filesystem check is unsupported on freebsd' });
    });

    it('reports a mount table that cannot be read as nonqualifying with the reason', () => {
      const unreadable = {
        toString() {
          throw new Error('mount table vanished');
        },
      };
      expect(inspectFilesystem({ platform: 'linux', cwd: '/work/ph', mountInfo: unreadable })).toEqual({
        ok: false,
        detail: 'could not inspect the checkout filesystem: mount table vanished',
      });
      expect(inspectFilesystem({ platform: 'darwin', cwd: '/work/ph', mountOutput: unreadable }).ok).toBe(false);
    });
  });

  describe('macOS mount output keeps its local and remote meaning', () => {
    const ROOT_MAC = '/dev/disk3s1 on / (apfs, local, journaled)';
    const SHARE = '//user@host/share on /Volumes/share (smbfs, nodev, nosuid, mounted by user)';
    const mac = (cwd, ...lines) => inspectFilesystem({ platform: 'darwin', cwd, mountOutput: lines.join('\n') });

    it('accepts a local volume and refuses a network share, including the nested case', () => {
      expect(mac('/Users/dev/ph', ROOT_MAC, SHARE)).toEqual({ ok: true, detail: '/Users/dev/ph is on local' });
      expect(mac('/Volumes/share/ph', ROOT_MAC, SHARE).ok).toBe(false);
    });

    it('does not read the word local out of the mount user name', () => {
      const share = '//u@h/s on /Volumes/s (smbfs, nodev, nosuid, mounted by localadmin)';
      expect(mac('/Volumes/s/ph', ROOT_MAC, share).ok).toBe(false);
      expect(mac('/Users/dev/ph', ROOT_MAC, share).ok).toBe(true);
    });

    it('refuses a path stacked with a local and a remote mount, in either order', () => {
      const local = '/dev/disk4s1 on /Volumes/x (apfs, local)';
      const remote = '//host/x on /Volumes/x (nfs, nodev)';
      for (const lines of [
        [ROOT_MAC, local, remote],
        [ROOT_MAC, remote, local],
      ]) {
        const result = mac('/Volumes/x/ph', ...lines);
        expect(result.ok).toBe(false);
        expect(result.detail).toContain('several mounts stacked');
      }
      expect(mac('/Volumes/x/ph', ROOT_MAC, local, local).ok).toBe(true);
    });
  });

  it('turns a nonqualifying filesystem into a failed doctor check with the detail intact', () => {
    const filesystem = inspect('/mnt/c/ph', ROOT, row(41, 30, '/mnt/c', 'fuse.sshfs'));
    const report = collectPlatformChecks({
      platform: 'linux',
      nodeVersion: '24.1.0',
      gitOutput: 'git version 2.43.0',
      perlAvailable: true,
      filesystem,
    });
    expect(report.ok).toBe(false);
    expect(report.checks.find(({ name }) => name === 'filesystem')).toEqual({
      name: 'filesystem',
      ok: false,
      detail: filesystem.detail,
    });
  });
});
