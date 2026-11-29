# File IO utilities

## Windows x64

The native backend uses wide filesystem paths and non-inheritable handles.
Persistence child names use UTF-8. Child-path resolution rejects Windows
filename control characters (U+0000 through U+001F). Atomic writes validate
the destination name before creating parent directories or calling the writer.
The Windows tests exercise local NTFS.
Publication requires a writable parent directory and support for flushing
that directory. A candidate starts with a protected owner-only DACL. It is
created exclusively in the opened parent and renamed relative to that same
handle. Unpublished candidates are deleted by handle during unwinding.

`StagedWrite` flushes the completed file before publication. `NewFile` uses a
rename that fails if a destination already exists. After a successful rename,
the library flushes the directory with `FlushFileBuffers`. If this call fails,
`AtomicWriteError::published()` is true and the new contents are already
visible. A conflicting Windows sharing mode can reject the rename before
publication. Crash durability depends on the filesystem and storage device.

An edit records the original file's volume and 128-bit file ID, attributes,
link count, size and change/write timestamps. It verifies original bytes and
copies the owner's SID, group and DACL before replacing the entry. The
replacement preserves ACE order, DACL protection and the auto-inherited flag.
Editing
rejects EFS-encrypted files and refuses to publish over additional named data
streams, including `Zone.Identifier`. Streaming
verification uses bounded buffers; copying a prefix reads it through a
separate handle to preserve the scan cursor.

Session leases use a nonblocking byte-range lock on a stable file. Directory
locking starts at the volume root and takes each ancestor's shared lease before
opening its child. An exclusive owner can therefore remove descendants during
contention. The deepest existing directory is locked exclusively. Both drive
paths and their extended-length spellings use the same volume and directory
IDs for the named kernel objects. Reparse points are rejected.
Readers share one event. An exclusive holder creates a mutex in the same
namespace and requires the name to be unused. Closing the last handle,
including on process exit, releases the lease. The scheme coordinates
cooperating processes on one Windows host.

## Interfaces and POSIX behavior

`fileio/base64.hpp` converts arbitrary binary bytes between standard padded
Base64 and their original form. `base64_encode_file(path)` reads a regular file
and returns its Base64 text; `base64_decode_file(text, path)` validates the
encoding and atomically writes the decoded bytes. Neither function guesses a
media type or adds a data-URL prefix. Empty files produce empty strings.
Decoding rejects whitespace, URL-safe characters, malformed padding, and
nonzero unused bits. These convenience functions hold their input and result in
memory, so callers should set their own size limits before using them with
untrusted, potentially large files or strings. Reading does not guarantee a
snapshot if another process edits the file concurrently. The decoder inherits
`atomic_write`'s destination and publication behavior.

```cpp
#include "fileio/base64.hpp"

const auto encoded = fileio::base64_encode_file("image.png");
fileio::base64_decode_file(encoded, "image-copy.png");
```

`test_base64` compares encodings against OpenSSL, checks standard test vectors
and malformed input, and round-trips valid PNG, GIF, PDF, ZIP, and UTF-8 files
plus a larger arbitrary binary file.

`fileio/replace_existing.hpp` provides bounded in-memory reads and replacement of
an existing single-link regular file. It remains the whole-file API; text editing
uses `StagedReplacement` so a large file is never buffered. It refuses the final
symlink and special mode bits, compares initially read identity and bytes before publication,
preserves owner/group/POSIX mode, and reports a conflict if the file changed.
Unlike `atomic_write`, it does not create parent directories and does not
replace a symlink. It does not preserve ACLs or extended attributes. The
replacement has the same published-versus-not-published directory-sync error
contract as `atomic_write`.

`fileio/streaming.hpp` provides `SequentialFile`, one fixed-buffer scan of an
opened regular file. `next()` returns the next bytes as a borrowed view and an
empty view at EOF; interrupted reads are retried and the descriptor is checked
after a nonblocking open, so a substituted FIFO cannot block the caller.
`observed_bytes()` counts only what the scan actually returned, which is what a
caller enforces its own byte limit with — metadata from open never authorizes
more reading. The scan is not a snapshot: bytes another actor writes after they
were read are not seen. Memory is the fixed buffer (4 bytes to 1 MiB, 64 KiB by
default) plus caller state.

`fileio/staged_replace.hpp` provides `StagedReplacement`, the streaming
counterpart of `replace_existing_file`. Construction applies the editable-file
policy and records the opened identity; the private mode-0600 candidate in the
destination directory is created on first use, so a scan that produces nothing
leaves no temporary file behind. The caller scans the source with
`next_source()`, copies the untouched prefix with `copy_prefix()` once the
match is known, and appends the generated bytes with `write()`. `publish()`
finishes the candidate, checks that the source is still the file it scanned,
reopens it, and compares it against the original reconstructed from the
candidate: the shared prefix, the caller's exact matched span, then the suffix
through EOF. Only then does it rename and sync the directory. Every other exit —
a failed check, an exception, or destruction — discards the candidate and leaves
the destination untouched. The source is read at most twice and the candidate
once, all with fixed buffers. `copy_prefix()` copies in the kernel where the
platform supports `copy_file_range`, so the prefix does not cost a third source
read; the portable fallback reads it instead.

`publish()` optionally takes a `SourceObserver`: every verified byte outside the
replaced span is reported with its absolute offset, which lets a caller rebuild
bounded row coordinates from the pass that already happens.
`restart_source()` rewinds the scan for callers that need a second pass without
publishing (an unchanged edit still returns previews).

`fileio/read_prefix.hpp` provides `read_prefix(path, max_bytes)` for bounded
binary inspection of regular files. It follows symlinks, checks the opened
descriptor's type and uses nonblocking open so a FIFO does not wait for a
writer. Regular-file reads are synchronous, retry interrupted reads, stop at
EOF and return no more than `max_bytes`. A fixed-size scratch buffer grows the
returned string only as bytes arrive; a small file does not allocate its entire
maximum read allowance. The descriptor is close-on-exec and
closed on every exit. Errors throw; no text decoding or snapshot guarantee is
provided. `textedit` uses this primitive for advisory UTF-8 sampling.

Link `fileio_lib` and include `fileio/atomic_write.hpp` to write a destination
through a synchronous stream callback:

```cpp
#include "fileio/atomic_write.hpp"
#include <ostream>

fileio::atomic_write("./data/report.txt", [](std::ostream& output) {
    output << "Complete report\n";
});
```

The utility accepts arbitrary bytes and has no dependency on `load`, dataclasses,
JSON, or logging. POSIX descriptor ownership, temporary-file cleanup, and buffered
stream output are private implementation details in `src/atomic_write.cpp`.
Application code supplies only its rendering operation and destination.

Missing parent directories are created. An exclusively created, mode-0600
close-on-exec temporary file in the destination directory receives the output. The utility
flushes, syncs, and closes it before rename, then syncs the parent directory.
Callback exceptions propagate unchanged. A stream failure or a callback failure
does not publish partial contents; the temporary file is removed during exception
unwinding. An empty callback is rejected before filesystem changes.

Replacement overwrites destination permissions with mode 0600 and replaces a
destination symlink instead of following it. If syncing the parent fails after
rename, `AtomicWriteError::published()` is true: the new file is visible but
crash durability is uncertain. POSIX failures retain their error code through
this `std::system_error` subclass. Other utility failures occur before publication;
callback exceptions retain their original type and belong to the callback. Newly
created ancestor directories are not individually synced. Forced termination
may leave `.simplex-write-*` temporary files; there is no automatic scavenger.
Callers must coordinate simultaneous writers to the same file and serialize the
callback's reads with mutations of any data being exported.

The release installer includes the shared utility library through the project's
normal target discovery. `test_atomic_write` checks binary output spanning buffer
boundaries, empty/replacement writes, exception cleanup, stream failure, rename
failure, symlink replacement, and close-on-exec descriptors independently of application serialization.

`test_persistence_publication` injects file and directory sync failures to verify
publication flags, destination contents, and propagation through the load API.

## Persistence paths, directory locks and session leases

`fileio/child_path.hpp` resolves a nonempty relative persistence child below a
root and rejects absolute paths, embedded NULs and parent traversal. Validation
is lexical only; a caller that needs a filesystem boundary must check it
separately.

`fileio/directory_tree_lock.hpp` takes a shared `flock` on every existing
ancestor and an exclusive one on the target directory. It requires a normalized
absolute path and refuses a symlinked ancestor (reported as `ELOOP` or
`ENOTDIR`) with an error naming the offending component, so a caller never
silently locks a different tree.

`fileio/session_lock.hpp` implements nonblocking advisory ownership of a stable
lock file. Exclusive mode opens it read-write and creates it; shared mode opens
it read-only, so inspection works on a readable session directory whose lock
file already exists, and creates it only when it does not exist yet. Errors name
the requested mode.

### Deferred atomic publication

`fileio::StagedWrite` renders and synchronizes a private same-directory file in
its constructor, then `publish()` performs the atomic rename and directory sync.
Destruction removes an unpublished temporary file. This lets a caller stage a
secondary artifact before an authoritative commit without exposing it on failure.
The two publications are not one transaction; callers must handle a postcommit
publication failure explicitly. `atomic_write()` uses the same implementation
for immediate publication. As with other filesystem operations, coroutine users
should construct, publish and destroy staged writes on their storage executor.

### Cooperative cancellation of streaming replacements

`StagedReplacement` accepts an optional final `std::stop_token`, retained across
moves. It checks between bounded reads, writes, prefix copies and verification
chunks, and immediately before rename. `operation_canceled` means publication
was not attempted; destruction removes the candidate. Once the final rename
phase is entered, late stops do not mask success or `AtomicWriteError::published()`.
File and directory sync remain blocking OS operations. This API never detaches
work: coroutine callers should use a blocking executor and join settlement before
releasing ownership. Cancellation does not change exact comparisons, source
scan counts, metadata preservation or directory-durability semantics.

Streaming replacement scratch buffers are fixed-size heap allocations, not
large automatic arrays. This keeps verification and prefix-copy fallback safe
on small pthread stacks (including musl defaults), without changing the 64 KiB
IO chunk size, cancellation checkpoints or scan budget. `test_edit_small_stack`
exercises exact edits on an explicit 128 KiB pthread stack on every build host.
