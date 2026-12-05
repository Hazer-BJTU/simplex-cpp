/** Complete-tree replacement with rollback and recovery under a destination lock. */
import { createHash, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, readdir, readFile, realpath, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, parse, resolve, relative, sep } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { acquireLock, atomicWrite, exists, syncDirectory } from './files.ts';
import { windowsDestination, windowsInstall } from './windows.ts';

const windowsIndex = '.simplex-install-v2';
const windowsLongIndex = '.simplex-install-v2-long';
const entrySuffix = '.simplex';

// A directory keeps its Windows volume and file ID through a rename.
async function directoryId(path: string): Promise<string | null> {
    try {
        const entry = await lstat(path, { bigint: true });
        if (!entry.isDirectory() || entry.ino === 0n) throw new Error(`Cannot identify installation directory: ${path}`);
        return `${entry.dev}:${entry.ino}`;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
    }
}

interface InstallationJournal {
    hadDestination: boolean;
    attempt?: string;
    target?: { parent: string; name: string };
    trees?: { prepared: string; previous: string | null };
}

function validJournalAttempt({ attempt, trees }: InstallationJournal): boolean {
    if (attempt === undefined) return true; // The earliest journals used the workspace directly.
    if (typeof attempt !== 'string') return false;
    const match = /^attempt-(v2-)?[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.exec(attempt);
    return match !== null && (!match[1] || (process.platform === 'win32' && trees !== undefined));
}

function windowsWorkspace(destination: string): string {
    const name = basename(destination);
    // Both forms are long names, so the index's independent DOS short aliases
    // cannot select another entry. Keep a full 255-code-unit leaf representable.
    return name.length + entrySuffix.length <= 255
        ? join(dirname(destination), windowsIndex, name + entrySuffix)
        : join(dirname(destination), windowsLongIndex, name);
}

/** Stop before creating staging files for dangerous or symlinked destinations. */
export async function destinationPath(input: string, home = homedir()): Promise<string> {
    if (!input || /[\x00-\x1f\x7f]/.test(input)) throw new Error('Installation directory must be a non-empty path without control characters');
    const windows = process.platform === 'win32';
    const requested = resolve(windows ? windowsDestination(input) : input);
    // Resolve existing ancestors, even when the final parent does not yet exist.
    let ancestor = requested;
    const missing: string[] = [];
    while (!(await exists(ancestor))) {
        if (ancestor === dirname(ancestor)) throw new Error(`Installation volume is unavailable: ${ancestor}`);
        missing.unshift(basename(ancestor));
        ancestor = dirname(ancestor);
    }
    if (windows) {
        if (missing.some(part => /~\d+(?:\.|$)/.test(part))) {
            throw new Error('Use the long name for a missing Windows installation directory');
        }
        for (let dir = ancestor; dir !== dirname(dir); dir = dirname(dir)) {
            if ((await lstat(dir)).isSymbolicLink()) throw new Error(`Installation directory contains a symlink or junction: ${dir}`);
        }
    }
    const canonical = resolve(await realpath(ancestor), ...missing);
    if (windows && canonical.split(sep).some(part => [windowsIndex, windowsLongIndex].includes(part.toLowerCase())
        || /^\.simplex-install-[0-9a-f]{16}$/i.test(part))) {
        throw new Error('Installation destination is inside a reserved installer workspace');
    }
    if (await exists(requested) && (await lstat(requested)).isSymbolicLink()) {
        throw new Error('Installation destination must not be a symlink');
    }
    const actualHome = await realpath(home);
    const within = (child: string, parent: string) => {
        const path = relative(parent, child);
        return !path || (!path.startsWith(`..${sep}`) && path !== '..' && !isAbsolute(path));
    };
    const protectedPaths = ['/', '/bin', '/sbin', '/lib', '/lib64', '/usr', '/usr/bin', '/usr/sbin',
        '/usr/lib', '/usr/lib64', '/usr/libexec', '/usr/share', '/usr/local', '/usr/local/bin',
        '/usr/local/sbin', '/usr/local/lib', '/usr/local/share', '/etc', '/var', '/opt', '/tmp',
        '/home', '/root', '/srv', '/dev', '/proc', '/sys', '/run'];
    const windowsProtected = windows && (canonical === parse(canonical).root
        || [process.env.SystemRoot, process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramData, tmpdir()]
            .some(dir => dir && within(dir, canonical))
        || (process.env.SystemRoot && within(canonical, process.env.SystemRoot)));
    if (windowsProtected || (!windows && protectedPaths.includes(canonical))
        || within(actualHome, canonical) || within(await realpath(process.cwd()), canonical)) {
        throw new Error(`Refusing dangerous installation target: ${canonical}`);
    }
    if (await exists(canonical) && !(await lstat(canonical)).isDirectory()) {
        throw new Error('Installation destination exists and is not a directory');
    }
    return canonical;
}

export class InstallationTransaction {
    readonly destination: string;
    readonly work: string;
    /** Unique per invocation: obsolete, undeletable trees cannot occupy the next staging/backup slots. */
    readonly preparation: string;
    readonly prepared: string;
    private readonly backup: string;
    private readonly journal: string;
    private readonly warn: (message: string) => void;
    private readonly removeObsolete: (path: string) => Promise<void>;
    private releaseLock: (() => Promise<void>) | undefined;

    constructor(destination: string,
        warn: (message: string) => void = () => {},
        removeObsolete: (path: string) => Promise<void> =
            path => rm(path, { recursive: true, force: true })) {
        this.destination = destination;
        this.warn = warn;
        this.removeObsolete = removeObsolete;
        this.work = process.platform === 'win32' ? windowsWorkspace(destination)
            : join(dirname(destination), '.simplex-install-' + createHash('sha256').update(destination).digest('hex').slice(0, 16));
        // Older Windows readers validate the attempt name before rollback and ignore extra JSON fields.
        const prefix = process.platform === 'win32' ? 'attempt-v2-' : 'attempt-';
        this.preparation = join(this.work, prefix + randomUUID());
        this.prepared = join(this.preparation, 'prepared');
        this.backup = join(this.preparation, 'previous');
        this.journal = join(this.work, 'transaction.json');
    }

    /** Recover under the destination lock; obsolete cleanup failures are warnings, not recovery failures. */
    async open(): Promise<void> {
        await mkdir(dirname(this.destination), { recursive: true });
        let legacy: string | undefined;
        if (process.platform === 'win32') {
            // Exclude v1 exclusive installers, while distinct v2 destinations
            // can share the compatibility handle and take separate private locks.
            const oldKey = createHash('sha256').update(this.destination.toUpperCase()).digest('hex').slice(0, 16);
            legacy = join(dirname(this.destination), '.simplex-install-' + oldKey);
            await windowsInstall('Prepare', this.work);
        } else {
            await mkdir(this.work, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
                if (error.code !== 'EEXIST') throw error;
            });
            const stat = await lstat(this.work);
            if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o022)) {
                throw new Error(`Installer workspace must be a private owned directory: ${this.work}`);
            }
            await chmod(this.work, 0o700);
        }
        this.releaseLock = await acquireLock(join(this.work, 'lock'), legacy);
        try {
            if (legacy && await exists(join(legacy, 'transaction.json'))) {
                throw new Error(`Recovery journal has no verified destination; inspect ${join(legacy, 'transaction.json')}`);
            }
            await this.recover();
            await this.cleanupObsolete();
        } catch (error) {
            await this.close();
            throw error;
        }
    }

    private async windowsTarget() {
        const directory = await stat(dirname(this.destination), { bigint: true });
        const entry = basename(await realpath(this.work));
        const name = basename(dirname(this.work)) === windowsLongIndex ? entry : entry.slice(0, -entrySuffix.length);
        return { parent: directory.dev + ':' + directory.ino, name };
    }

    private async recoveryEntries(record: InstallationJournal, backup: string, prepared: string) {
        const paths = [this.destination, backup, prepared];
        if (process.platform !== 'win32') {
            const [live, saved, pending] = await Promise.all(paths.map(exists));
            return { live, saved, pending };
        }
        const [live, saved, pending] = await Promise.all(paths.map(directoryId));
        const entries = { live: live !== null, saved: saved !== null, pending: pending !== null };
        const trees = record.trees;
        if (trees !== undefined) {
            const valid = (id: unknown) => typeof id === 'string' && /^\d+:[1-9]\d*$/.test(id);
            if (!trees || !valid(trees.prepared) || (record.hadDestination ? !valid(trees.previous) : trees.previous !== null)
                || trees.previous === trees.prepared) throw new Error('Invalid installation tree identities in journal');
            // Before the backup rename (or after undoing it), the original must
            // still occupy the destination. Once published, our candidate left prepared/.
            const expectedLive = record.hadDestination && saved === null ? trees.previous
                : pending === null ? trees.prepared : null;
            if ((saved === null || saved === trees.previous) && (pending === null || pending === trees.prepared)
                && (live === null || live === expectedLive)) return entries;
        } else if (live === null && (saved === null || record.hadDestination)) {
            // Older target-bound journals can restore a private backup into a vacant name.
            return entries;
        }
        throw new Error(`Installation recovery conflict at ${this.destination}. Inspect the installation and retained recovery files in ${this.work}`);
    }

    /**
     * A durable journal means publication was not committed. Restore the old
     * tree if present. Without a journal, an orphan backup is only old garbage
     * from an already committed publication and must not replace the live tree.
     */
    async recover(): Promise<void> {
        if (!(await exists(this.journal))) return;
        const stat = await lstat(this.journal);
        const sizeLimit = process.platform === 'win32' ? 4096 : 1024;
        if (!stat.isFile() || stat.size > sizeLimit) throw new Error('Invalid installation recovery journal');
        const record = JSON.parse(await readFile(this.journal, 'utf8')) as InstallationJournal;
        if (!record || typeof record.hadDestination !== 'boolean' || !validJournalAttempt(record)) {
            throw new Error('Invalid installation recovery journal');
        }
        if (process.platform === 'win32') {
            const target = await this.windowsTarget();
            if (!record.target || record.target.parent !== target.parent || record.target.name !== target.name) {
                throw new Error(`Unverified installation recovery destination; inspect ${this.journal}`);
            }
        }
        // Older PR revisions wrote prepared/previous directly under work.
        const recovery = record.attempt ? join(this.work, record.attempt) : this.work;
        if (!(await lstat(recovery)).isDirectory()) throw new Error('Invalid installation recovery directory');
        const backup = join(recovery, 'previous');
        const prepared = join(recovery, 'prepared');
        const entries = await this.recoveryEntries(record, backup, prepared);
        if (entries.saved) {
            if (!(await lstat(backup)).isDirectory()) throw new Error('Invalid installation backup');
            // A running Windows image may prevent a directory rename. Keep
            // the whole tree intact for retry instead of deleting it piecemeal.
            if (entries.live) await rename(this.destination, join(recovery, `discard-${randomUUID()}`));
            await rename(backup, this.destination);
            await syncDirectory(dirname(this.destination));
            await syncDirectory(recovery);
        } else if (!record.hadDestination && !entries.pending) {
            // Fresh installation was published but never committed.
            if (entries.live) await rename(this.destination, join(recovery, `discard-${randomUUID()}`));
            await syncDirectory(dirname(this.destination));
        } else if (record.hadDestination && !entries.live) {
            throw new Error(`Cannot recover installation automatically; inspect ${this.work}`);
        }
        await rm(this.journal);
        await syncDirectory(this.work);
    }

    /** The journal protects the old tree until optional final-location verification succeeds. */
    async replace(tree: string, beforePublish?: () => Promise<void>,
        verifyPublished?: (directory: string) => Promise<void>): Promise<void> {
        await mkdir(this.preparation, { mode: 0o700, recursive: true });
        await rename(tree, this.prepared);
        const record: InstallationJournal = { hadDestination: await exists(this.destination), attempt: basename(this.preparation) };
        if (process.platform === 'win32') {
            const prepared = await directoryId(this.prepared);
            const previous = await directoryId(this.destination);
            if (prepared === null || record.hadDestination !== (previous !== null)) {
                throw new Error('Installation directories changed while preparing the transaction');
            }
            record.target = await this.windowsTarget();
            record.trees = { prepared, previous };
        }
        await atomicWrite(this.journal, `${JSON.stringify(record)}\n`);
        try {
            if (record.hadDestination) await rename(this.destination, this.backup);
            await syncDirectory(dirname(this.destination));
            await syncDirectory(this.preparation);
            await beforePublish?.();
            await rename(this.prepared, this.destination);
            await syncDirectory(dirname(this.destination));
            await syncDirectory(this.preparation);
            await verifyPublished?.(this.destination);
            // Removing the journal commits publication. Orphan backup cleanup is
            // intentionally left to close()/the next lock holder after this point.
            await rm(this.journal);
            await syncDirectory(this.work);
        } catch (error) {
            try { await this.recover(); }
            catch (rollback) {
                throw new Error(`Installation failed: ${(error as Error).message}; rollback failed: ${(rollback as Error).message}; recovery files retained in ${this.work}`);
            }
            throw error;
        }
    }

    /**
     * No journal means these entries are obsolete, including a committed old
     * backup. A deletion failure retains its path and only emits a warning.
     * The next invocation retries cleanup and uses a different attempt directory.
     */
    private async cleanupObsolete(): Promise<void> {
        let entries: string[];
        try {
            entries = await readdir(this.work);
        } catch (error) {
            this.warn(`Could not inspect obsolete installer files in ${this.work}: ${(error as Error).message}`);
            return;
        }
        for (const entry of entries) {
            if (entry === 'lock' || entry === 'transaction.json') continue;
            const path = join(this.work, entry);
            try {
                await this.removeObsolete(path);
            } catch (error) {
                this.warn(`Could not remove obsolete installer files; retained at ${path}: ${(error as Error).message}`);
            }
        }
    }

    /** Preserve genuine recovery files on rollback failure; obsolete cleanup never fails the installation. */
    async close(): Promise<void> {
        if (!this.releaseLock) return;
        try {
            if (!(await exists(this.journal))) {
                await this.cleanupObsolete();
            }
        } finally {
            const release = this.releaseLock;
            this.releaseLock = undefined;
            await release();
        }
    }
}
