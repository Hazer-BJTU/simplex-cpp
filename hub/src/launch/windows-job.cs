// Loaded by system Windows PowerShell on the Hub host. The detached owner
// joins the job before starting any worker code and holds it across Hub death.
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

public static class SimplexWorkerJob {
    [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern SafeFileHandle CreateJobObject(IntPtr security, string name);
    [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern SafeFileHandle OpenJobObject(uint access, bool inherit, string name);
    [DllImport("kernel32", SetLastError = true)]
    static extern bool AssignProcessToJobObject(SafeFileHandle job, IntPtr process);
    [DllImport("kernel32", SetLastError = true)]
    static extern bool IsProcessInJob(IntPtr process, SafeFileHandle job, out bool member);
    [DllImport("kernel32", SetLastError = true)]
    static extern bool TerminateJobObject(SafeFileHandle job, uint code);
    [DllImport("kernel32", SetLastError = true)]
    static extern bool QueryInformationJobObject(SafeFileHandle job, int kind,
        out Accounting data, int size, IntPtr returned);
    [DllImport("kernel32", SetLastError = true)]
    static extern bool SetInformationJobObject(SafeFileHandle job, int kind, ref Limits limits, int size);
    [DllImport("kernel32", SetLastError = true)]
    static extern bool GetProcessTimes(IntPtr process, out long created, out long exited,
        out long kernel, out long user);
    [DllImport("kernel32", SetLastError = true)]
    static extern SafeFileHandle OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32", SetLastError = true)]
    static extern bool ProcessIdToSessionId(int pid, out uint session);
    [DllImport("kernel32", SetLastError = true)]
    static extern uint WaitForSingleObject(SafeFileHandle handle, int milliseconds);
    [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern uint SearchPath(string path, string file, string extension, int size, StringBuilder result, IntPtr part);

    [StructLayout(LayoutKind.Sequential)]
    struct Accounting {
        public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime;
        public uint PageFaults, TotalProcesses, ActiveProcesses, TerminatedProcesses;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint MaxProcesses;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Limits {
        public BasicLimits Basic;
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    static void KillOnOwnerExit(SafeFileHandle job, bool enabled) {
        var limits = new Limits();
        limits.Basic.Flags = enabled ? 0x2000u : 0u; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        Check(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(Limits))));
    }

    static string Name(string id) { return "Simplex-Hub-" + Guid.ParseExact(id, "D"); }
    static void Check(bool success) { if (!success) throw new Win32Exception(); }

    static uint Active(SafeFileHandle job) {
        Accounting data;
        Check(QueryInformationJobObject(job, 1, out data, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero));
        return data.ActiveProcesses;
    }

    static string Stamp(IntPtr process) {
        long created, exited, kernel, user;
        Check(GetProcessTimes(process, out created, out exited, out kernel, out user));
        return created.ToString(CultureInfo.InvariantCulture);
    }

    // Continue draining after a Hub crash closes its log readers. Backpressure
    // while the Hub is connected and the worker's byte streams stay independent.
    static async Task Forward(Stream source, Stream destination) {
        var buffer = new byte[16384];
        int count;
        while ((count = await source.ReadAsync(buffer, 0, buffer.Length)) != 0) {
            if (destination == null) continue;
            try { await destination.WriteAsync(buffer, 0, count); }
            catch (IOException) { destination = null; }
        }
    }

    static void Report(StreamWriter channel, string message) {
        try { channel.WriteLine(message); } catch (IOException) { /* Hub exited. */ }
    }

    public static int Run(string id, string channelName, string file, string arguments, string cwd, string[] environment) {
        using (var pipe = new NamedPipeClientStream(".", channelName, PipeDirection.Out)) {
            pipe.Connect(10000);
            using (var status = new StreamWriter(pipe, new UTF8Encoding(false)) { AutoFlush = true })
            using (var job = CreateJobObject(IntPtr.Zero, @"Global\" + Name(id))) {
                int error = Marshal.GetLastWin32Error();
                if (job.IsInvalid || error == 183) throw new Win32Exception(error);
                KillOnOwnerExit(job, true);
                using (var owner = Process.GetCurrentProcess())
                    Check(AssignProcessToJobObject(job, owner.Handle));
                var start = new ProcessStartInfo(file, arguments) {
                    WorkingDirectory = cwd, UseShellExecute = false,
                    CreateNoWindow = true, RedirectStandardInput = true,
                    RedirectStandardOutput = true, RedirectStandardError = true
                };
                start.EnvironmentVariables.Clear();
                for (int i = 0; i < environment.Length; i += 2)
                    start.EnvironmentVariables[environment[i]] = environment[i + 1];
                Process launched;
                var ownerDirectory = Environment.CurrentDirectory;
                try {
                    // CreateProcess searches relative commands from its caller's
                    // directory. Hold that directory only across process creation.
                    Environment.CurrentDirectory = cwd;
                    // CreateProcess searches its caller's PATH. Resolve bare
                    // commands against the target's cwd and PATH instead.
                    if (Path.GetFileName(file) == file) {
                        var resolved = new StringBuilder(32768);
                        string path = start.EnvironmentVariables["PATH"];
                        // "." names the entire cwd, including literal semicolons.
                        uint length = SearchPath(".", file, ".exe", resolved.Capacity, resolved, IntPtr.Zero);
                        if (length == 0 && !String.IsNullOrEmpty(path))
                            length = SearchPath(path, file, ".exe", resolved.Capacity, resolved, IntPtr.Zero);
                        Check(length > 0 && length < resolved.Capacity);
                        start.FileName = resolved.ToString();
                    }
                    launched = Process.Start(start);
                }
                catch (DirectoryNotFoundException) { Report(status, "error 3"); throw; }
                catch (Win32Exception failure) {
                    Report(status, "error " + failure.NativeErrorCode);
                    throw;
                }
                finally { Environment.CurrentDirectory = ownerDirectory; }
                using (var worker = launched) {
                    worker.StandardInput.Close();
                    Report(status, "started " + worker.Id + " " + Stamp(worker.Handle));
                    var stdout = Forward(worker.StandardOutput.BaseStream, Console.OpenStandardOutput());
                    var stderr = Forward(worker.StandardError.BaseStream, Console.OpenStandardError());
                    worker.WaitForExit();
                    int code = worker.ExitCode;
                    Report(status, "exit " + code);
                    // An exited intermediary can leave live members. Keep the
                    // named job and the original PID handle available for stop.
                    while (Active(job) > 1) Thread.Sleep(100);
                    Task.WaitAll(new[] { stdout, stderr }, 1000);
                    KillOnOwnerExit(job, false);
                    return code;
                }
            }
        }
    }

    // Older owners used their logon session's namespace. They hold the root
    // process handle until all descendants exit, even after the root exits.
    static SafeFileHandle OpenRecordedJob(uint access, string id) {
        var name = Name(id);
        var job = OpenJobObject(access, false, @"Global\" + name);
        if (!job.IsInvalid || Marshal.GetLastWin32Error() != 2) return job;
        job.Dispose();
        return OpenJobObject(access, false, @"Local\" + name);
    }

    // A namespace miss alone cannot establish that a legacy job is empty.
    // Its owner pins the PID, so disappearance or reuse proves it has drained.
    static string MissingJob(int pid, string expected) {
        using (var root = OpenProcess(0x1000, false, pid)) {
            if (root.IsInvalid) return Marshal.GetLastWin32Error() == 87 ? "absent" : "unknown";
            if (Stamp(root.DangerousGetHandle()) != expected) return "absent";
            uint session;
            using (var self = Process.GetCurrentProcess()) {
                // Both possible names were visible in the creating session.
                // An unrelated handle can keep an exited PID alive here.
                return ProcessIdToSessionId(pid, out session) && session == self.SessionId ? "absent" : "unknown";
            }
        }
    }

    // "retained" is a signaled root with a still-populated job. An open
    // process handle alone cannot distinguish it from a completed group.
    public static string InspectOrStop(string id, int pid, string expected, bool terminate) {
        const uint query = 0x0004, stop = 0x0008;
        using (var job = OpenRecordedJob(terminate ? query | stop : query, id)) {
            if (job.IsInvalid) return Marshal.GetLastWin32Error() == 2 ? MissingJob(pid, expected) : "unknown";
            var clock = Stopwatch.StartNew();
            // The owner exits just after the final worker-side member. Join
            // that handoff so an ordinary immediate restart can proceed.
            while (!terminate && Active(job) == 1 && clock.ElapsedMilliseconds < 1200) Thread.Sleep(10);
            if (Active(job) == 0) return "empty";
            // The owner pins the original PID even after root exit while
            // descendants remain. Process enumeration omits such a root.
            using (var root = OpenProcess(0x1000 | 0x100000, false, pid)) {
                if (root.IsInvalid) return Active(job) == 0 ? "empty" : "unknown";
                bool member;
                var handle = root.DangerousGetHandle();
                if (Stamp(handle) != expected || !IsProcessInJob(handle, job, out member) || !member) return "unknown";
                if (!terminate) {
                    uint state = WaitForSingleObject(root, 0);
                    return state == 0 ? "retained" : state == 258 ? "running" : "unknown";
                }
                Check(TerminateJobObject(job, 1));
                clock.Restart();
                while (Active(job) != 0) {
                    if (clock.ElapsedMilliseconds >= 5000) return "unknown";
                    Thread.Sleep(10);
                }
                return WaitForSingleObject(root, 5000) == 0 ? "sent" : "unknown";
            }
        }
    }
}
