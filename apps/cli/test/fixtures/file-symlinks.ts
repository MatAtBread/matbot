import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Why a test that makes a file symlink is skipped here, or false when it can run. Windows lets only an
// administrator, or a machine in developer mode, make one; a junction stands in only for a directory.
export const NO_FILE_SYMLINKS: string | false = (() => {
  const d = mkdtempSync(join(tmpdir(), 'symlink-probe-'));
  try {
    writeFileSync(join(d, 'a'), '');
    symlinkSync(join(d, 'a'), join(d, 'b'));
    return false;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EPERM') throw e;
    return 'file symlinks need an administrator or developer mode here';
  } finally { rmSync(d, { recursive: true, force: true }); }
})();
