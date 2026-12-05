// Loaded by the npm Hub with the system Windows PowerShell and .NET Framework.
using System;
using System.ComponentModel;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text.RegularExpressions;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;

public static class SimplexWorkerInstaller {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern SafeFileHandle CreateFile(string path, uint access, uint sharing, IntPtr security,
        uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateDirectory(string path, IntPtr security);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetFileInformationByHandleEx(SafeFileHandle file, int kind, out uint flags, uint size);
    [StructLayout(LayoutKind.Sequential)]
    struct FileId { public ulong Volume, Low, High; }
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetFileInformationByHandleEx(SafeFileHandle file, int kind, out FileId id, uint size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetFileInformationByHandle(SafeFileHandle file, int kind, ref uint flags, uint size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool FlushFileBuffers(SafeFileHandle file);
    [DllImport("kernel32.dll")]
    static extern uint SetErrorMode(uint mode);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr SendMessageTimeout(IntPtr window, uint message, IntPtr wparam, string lparam,
        uint flags, uint timeout, out IntPtr result);

    static void OrdinaryPath(string path) {
        for (var entry = new DirectoryInfo(path); entry != null; entry = entry.Parent) {
            try {
                if ((File.GetAttributes(entry.FullName) & FileAttributes.ReparsePoint) != 0)
                    throw new IOException("Installer path contains a reparse point: " + entry.FullName);
            } catch (DirectoryNotFoundException) { }
            catch (FileNotFoundException) { }
        }
    }

    static uint CaseFlags(string path) {
        using (var handle = CreateFile(path, 0x80, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero)) {
            if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
            uint flags;
            if (GetFileInformationByHandleEx(handle, 23 /* FileCaseSensitiveInfo */, out flags, 4)) return flags;
            var error = Marshal.GetLastWin32Error();
            if (error == 1 || error == 50 || error == 87) return 0;
            throw new Win32Exception(error);
        }
    }

    // Let the filesystem match target names under the same case rules as the
    // destination parent, including NTFS directories with per-directory case sensitivity.
    static void PrepareIndex(string index) {
        var flags = CaseFlags(Path.GetDirectoryName(index));
        var created = CreateDirectory(index, IntPtr.Zero);
        if (!created) {
            var error = Marshal.GetLastWin32Error();
            if (error != 183) throw new Win32Exception(error);
        }
        OrdinaryPath(index);
        if (CaseFlags(index) == flags) return;
        if (!created) throw new IOException("Installer index case sensitivity differs from its parent: " + index);
        using (var handle = CreateFile(index, 0x100, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero)) {
            if (handle.IsInvalid || !SetFileInformationByHandle(handle, 23, ref flags, 4))
                throw new Win32Exception(Marshal.GetLastWin32Error());
        }
    }

    // Create the protected DACL together with the directory. Inspect an
    // existing workspace before opening its lock or consuming its journal.
    public static void Prepare(string path) {
        OrdinaryPath(path);
        PrepareIndex(Path.GetDirectoryName(path));
        PreparePrivateDirectory(path);
    }

    static void PreparePrivateDirectory(string path) {
        OrdinaryPath(path);
        var user = WindowsIdentity.GetCurrent().User;
        var acl = new DirectorySecurity();
        acl.SetOwner(user);
        acl.SetAccessRuleProtection(true, false);
        var inherit = InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit;
        acl.AddAccessRule(new FileSystemAccessRule(user, FileSystemRights.FullControl,
            inherit, PropagationFlags.None, AccessControlType.Allow));
        var existing = Directory.CreateDirectory(path, acl).GetAccessControl();
        var rules = existing.GetAccessRules(true, true, typeof(SecurityIdentifier));
        var rule = rules.Count == 1 ? (FileSystemAccessRule)rules[0] : null;
        if (!existing.GetOwner(typeof(SecurityIdentifier)).Equals(user) || !existing.AreAccessRulesProtected
            || rule == null || !rule.IdentityReference.Equals(user) || rule.AccessControlType != AccessControlType.Allow
            || rule.FileSystemRights != FileSystemRights.FullControl || rule.InheritanceFlags != inherit
            || rule.PropagationFlags != PropagationFlags.None || rule.IsInherited)
            throw new IOException("Installer workspace requires a private owner-only inheritable DACL: " + path);
    }

    static SafeFileHandle OpenLock(string path, uint sharing) {
        OrdinaryPath(path);
        var handle = CreateFile(path, 0xc0000000, sharing, IntPtr.Zero, 4 /* OPEN_ALWAYS */, 0x80, IntPtr.Zero);
        if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
        return handle;
    }

    public static void Lock(string path, string legacy) {
        var hasLegacy = !String.IsNullOrEmpty(legacy);
        if (hasLegacy) PreparePrivateDirectory(legacy);
        using (var compatibility = hasLegacy ? OpenLock(Path.Combine(legacy, "lock"), 3) : null)
        using (var handle = OpenLock(path, 0)) {
            Console.Write("locked\n");
            Console.Out.Flush();
            Console.OpenStandardInput().CopyTo(Stream.Null);
        }
    }

    public static void SyncDirectory(string path) {
        // FILE_FLAG_BACKUP_SEMANTICS permits opening a directory for a flush.
        using (var handle = CreateFile(path, 0x40000000, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero)) {
            if (handle.IsInvalid || !FlushFileBuffers(handle)) throw new Win32Exception(Marshal.GetLastWin32Error());
        }
    }

    public static void Probe(string directory) {
        SetErrorMode(0x0001 | 0x0002 | 0x8000);
        var bin = Path.Combine(directory, "bin");
        foreach (var command in new[] {
            new[] {"simplex.exe", "run --help"}, new[] {"simplex_worker.exe", "--version"},
            new[] {"simplex_manager.exe", "--help"} }) {
            var start = new ProcessStartInfo(Path.Combine(bin, command[0]), command[1]);
            start.UseShellExecute = false;
            start.CreateNoWindow = true;
            start.EnvironmentVariables["PATH"] = Environment.SystemDirectory;
            using (var child = Process.Start(start)) {
                if (!child.WaitForExit(10000)) {
                    child.Kill();
                    child.WaitForExit();
                    throw new TimeoutException(command[0] + " startup check timed out");
                }
                if (child.ExitCode != 0)
                    throw new IOException(command[0] + " exited with status 0x" + child.ExitCode.ToString("X8"));
            }
        }
    }

    static bool SameBin(string entry, string bin) {
        var path = entry.Trim('"').TrimEnd('\\', '/').Replace('/', '\\');
        if (String.Equals(path, bin, StringComparison.Ordinal)) return true;
        if (!String.Equals(path, bin, StringComparison.OrdinalIgnoreCase)) return false;
        using (var first = CreateFile(path, 0x80, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero))
        using (var second = CreateFile(bin, 0x80, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero)) {
            FileId a, b;
            return !first.IsInvalid && !second.IsInvalid
                && GetFileInformationByHandleEx(first, 18 /* FileIdInfo */, out a, 24)
                && GetFileInformationByHandleEx(second, 18, out b, 24)
                && (a.Low != 0 || a.High != 0) && a.Volume == b.Volume && a.Low == b.Low && a.High == b.High;
        }
    }

    // Retain other PATH entries and REG_EXPAND_SZ expressions byte-for-byte.
    // Read the user's value, never the process's merged system and user PATH.
    public static string UserPathWithBin(string text, RegistryValueKind kind, string bin) {
        if (bin.Contains(";")) throw new ArgumentException("A semicolon in this directory cannot be represented in PATH");
        if (kind != RegistryValueKind.String && kind != RegistryValueKind.ExpandString)
            throw new IOException("User PATH has an unsupported registry type");
        if (kind == RegistryValueKind.ExpandString && Regex.IsMatch(bin, "%[^%]+%"))
            throw new IOException("User PATH would expand an environment variable in the directory name");
        var entries = new List<string> { bin };
        if (text.Length != 0) foreach (string entry in text.Split(';')) {
            var value = kind == RegistryValueKind.ExpandString ? Environment.ExpandEnvironmentVariables(entry) : entry;
            if (!SameBin(value, bin)) entries.Add(entry);
        }
        return String.Join(";", entries);
    }

    public static void UpdatePath(string bin) {
        using (var key = Registry.CurrentUser.CreateSubKey("Environment")) {
            var previous = key.GetValue("Path", null, RegistryValueOptions.DoNotExpandEnvironmentNames);
            var kind = previous == null ? RegistryValueKind.ExpandString : key.GetValueKind("Path");
            if (previous != null && !(previous is string)) throw new IOException("User PATH must be a string");
            var text = (string)previous ?? "";
            var updated = UserPathWithBin(text, kind, bin);
            if (updated == text) return;
            key.SetValue("Path", updated, kind);
            key.Flush();
        }
        IntPtr ignored;
        SendMessageTimeout(new IntPtr(0xffff), 0x001A, IntPtr.Zero, "Environment", 2, 1000, out ignored);
    }
}
