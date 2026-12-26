// Windows-only helper. Compile with the .NET Framework C# compiler on the host.
// The trusted worker waits for assignment before it starts the requested command.
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

internal static class WindowsJobSupervisor
{
    const uint KillOnClose = 0x2000, JobMemory = 0x0200, JobMemoryMessage = 10;
    const int ExtendedLimit = 9, BasicAccounting = 1, AssociatePort = 7;
    const int WaitTimeout = 258;

    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimits
    {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct IoCounters { public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes; }
    [StructLayout(LayoutKind.Sequential)]
    struct ExtendedLimits
    {
        public BasicLimits Basic;
        public IoCounters Io;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemory, PeakJobMemory;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Accounting
    {
        public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime;
        public uint PageFaults, TotalProcesses, ActiveProcesses, TerminatedProcesses;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct PortAssociation { public IntPtr Key, Port; }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr CreateIoCompletionPort(IntPtr file, IntPtr existing, UIntPtr key, uint threads);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int info, ref ExtendedLimits value, uint size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int info, ref PortAssociation value, uint size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool QueryInformationJobObject(IntPtr job, int info, out ExtendedLimits value, uint size, IntPtr returned);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool QueryInformationJobObject(IntPtr job, int info, out Accounting value, uint size, IntPtr returned);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetQueuedCompletionStatus(IntPtr port, out uint message, out UIntPtr key, out IntPtr value, uint timeout);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr OpenProcess(uint access, bool inherit, int processId);
    [DllImport("kernel32.dll")]
    static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")]
    static extern int GetCurrentProcessId();
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetProcessTimes(IntPtr process, out long creation, out long exit, out long kernel, out long user);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateJobObject(IntPtr job, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr handle);

    static void Check(bool success, string operation)
    {
        if (!success) throw new Win32Exception(Marshal.GetLastWin32Error(), operation);
    }
    static uint Size<T>() { return (uint)Marshal.SizeOf(typeof(T)); }

    // Quote each argument according to the Windows C runtime argv rules.
    static string Quote(string value)
    {
        StringBuilder b = new StringBuilder("\"");
        int slashes = 0;
        foreach (char c in value)
        {
            if (c == '\\') { slashes++; continue; }
            if (c == '"') { b.Append('\\', slashes * 2 + 1); b.Append('"'); }
            else { b.Append('\\', slashes); b.Append(c); }
            slashes = 0;
        }
        b.Append('\\', slashes * 2);
        b.Append('"');
        return b.ToString();
    }
    static Process Start(string executable, string[] args, int start)
    {
        StringBuilder arguments = new StringBuilder();
        for (int i = start; i < args.Length; i++)
        {
            if (arguments.Length != 0) arguments.Append(' ');
            arguments.Append(Quote(args[i]));
        }
        ProcessStartInfo info = new ProcessStartInfo(executable, arguments.ToString());
        info.UseShellExecute = false;
        // The verifier runs this same trusted executable inside the inherited job.
        info.EnvironmentVariables["PH_E2E_WINDOWS_JOB_HELPER"] = typeof(WindowsJobSupervisor).Assembly.Location;
        Process process = Process.Start(info);
        if (process == null) throw new InvalidOperationException("Process did not start");
        return process;
    }
    static int Worker(string[] args)
    {
        using (EventWaitHandle ready = EventWaitHandle.OpenExisting(args[1]))
        using (EventWaitHandle started = EventWaitHandle.OpenExisting(args[2]))
        {
            if (!ready.WaitOne(TimeSpan.FromSeconds(30))) return 125;
            using (Process child = Start(args[3], args, 4))
            {
                started.Set();
                child.WaitForExit();
                return child.ExitCode;
            }
        }
    }
    static string JsonString(string value)
    {
        if (value == null) return "null";
        StringBuilder b = new StringBuilder("\"");
        foreach (char c in value)
        {
            if (c == '"' || c == '\\') { b.Append('\\'); b.Append(c); }
            else if (c < 32) b.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
            else b.Append(c);
        }
        return b.Append('"').ToString();
    }
    static string Number(ulong? value) { return value.HasValue ? value.Value.ToString(CultureInfo.InvariantCulture) : "null"; }
    static void Receipt(string path, ulong requested, ulong? configured, ulong? peak, int notifications, int? exitCode, bool completed, bool lingering, string error)
    {
        string json = "{\"backend\":\"windows-job-object\",\"metric\":\"job-committed-bytes\","
            + "\"requestedBytes\":" + Number(requested) + ",\"configuredBytes\":" + Number(configured)
            + ",\"peakBytes\":" + Number(peak) + ",\"memoryLimitNotifications\":" + notifications.ToString(CultureInfo.InvariantCulture)
            + ",\"rootExitCode\":" + (exitCode.HasValue ? exitCode.Value.ToString(CultureInfo.InvariantCulture) : "null")
            + ",\"lingeringDescendants\":" + (lingering ? "true" : "false")
            + ",\"completed\":" + (completed ? "true" : "false") + ",\"error\":" + JsonString(error) + "}\n";
        File.WriteAllText(path, json, new UTF8Encoding(false));
    }
    static bool ReadMessage(IntPtr port, uint timeout, ref int memoryNotifications)
    {
        uint message;
        UIntPtr key;
        IntPtr value;
        if (!GetQueuedCompletionStatus(port, out message, out key, out value, timeout))
        {
            int error = Marshal.GetLastWin32Error();
            if (error == WaitTimeout) return false;
            throw new Win32Exception(error, "GetQueuedCompletionStatus");
        }
        // Job messages are best-effort notifications. A missing message is not proof of no refusal.
        if (message == JobMemoryMessage && key.ToUInt64() == 1) memoryNotifications++;
        return true;
    }
    static int Run(ulong requested, string receipt, string[] args, int parentPid)
    {
        IntPtr job = IntPtr.Zero, port = IntPtr.Zero, parent = IntPtr.Zero;
        Process worker = null;
        EventWaitHandle ready = null, started = null;
        ulong? configured = null, peak = null;
        int? rootExit = null;
        int notifications = 0;
        bool assigned = false, completed = false, lingering = false;
        string failure = null;
        try
        {
            if (!Environment.Is64BitProcess) throw new PlatformNotSupportedException("64-bit supervisor required");
            // Keep a handle to the actual wrapper process. A PID alone can be reused.
            // Compare creation times before accepting the handle, then monitor the handle.
            if (parentPid <= 0 || parentPid == GetCurrentProcessId())
                throw new ArgumentException("Invalid wrapper process");
            parent = OpenProcess(0x00100000 | 0x1000, false, parentPid);
            if (parent == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "open wrapper process");
            long parentCreated, selfCreated, ignoredExit, ignoredKernel, ignoredUser;
            Check(GetProcessTimes(parent, out parentCreated, out ignoredExit, out ignoredKernel, out ignoredUser), "query wrapper creation");
            Check(GetProcessTimes(GetCurrentProcess(), out selfCreated, out ignoredExit, out ignoredKernel, out ignoredUser), "query supervisor creation");
            if (parentCreated > selfCreated || WaitForSingleObject(parent, 0) != WaitTimeout)
                throw new InvalidOperationException("Wrapper process has exited or been replaced");
            job = CreateJobObject(IntPtr.Zero, null);
            if (job == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateJobObject");
            ExtendedLimits limits = new ExtendedLimits();
            limits.Basic.Flags = KillOnClose | JobMemory;
            limits.JobMemoryLimit = new UIntPtr(requested);
            Check(SetInformationJobObject(job, ExtendedLimit, ref limits, Size<ExtendedLimits>()), "set job limits");
            Check(QueryInformationJobObject(job, ExtendedLimit, out limits, Size<ExtendedLimits>(), IntPtr.Zero), "query job limits");
            configured = limits.JobMemoryLimit.ToUInt64();
            if ((limits.Basic.Flags & (KillOnClose | JobMemory)) != (KillOnClose | JobMemory)
                || configured.Value == 0 || configured.Value > requested)
                throw new InvalidOperationException("Job limit or kill-on-close was not established");

            port = CreateIoCompletionPort(new IntPtr(-1), IntPtr.Zero, UIntPtr.Zero, 1);
            if (port == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateIoCompletionPort");
            PortAssociation association = new PortAssociation();
            association.Key = new IntPtr(1);
            association.Port = port;
            Check(SetInformationJobObject(job, AssociatePort, ref association, Size<PortAssociation>()), "associate completion port");

            string eventName = "Local\\PhotoEditorJobReady-" + Guid.NewGuid().ToString("N");
            ready = new EventWaitHandle(false, EventResetMode.ManualReset, eventName);
            started = new EventWaitHandle(false, EventResetMode.ManualReset, eventName + "-started");
            string[] workerArgs = new string[args.Length + 3];
            workerArgs[0] = "--worker";
            workerArgs[1] = eventName;
            workerArgs[2] = eventName + "-started";
            Array.Copy(args, 0, workerArgs, 3, args.Length);
            worker = Start(typeof(WindowsJobSupervisor).Assembly.Location, workerArgs, 0);
            // The worker can only wait for the event until assignment succeeds.
            Check(AssignProcessToJobObject(job, worker.Handle), "assign gated worker to job");
            assigned = true;
            ready.Set();

            Stopwatch drain = null;
            for (;;)
            {
                if (WaitForSingleObject(parent, 0) != WaitTimeout)
                    throw new InvalidOperationException("Wrapper process exited");
                ReadMessage(port, 50, ref notifications);
                Accounting accounting;
                Check(QueryInformationJobObject(job, BasicAccounting, out accounting, Size<Accounting>(), IntPtr.Zero), "query active processes");
                if (accounting.ActiveProcesses == 0) break;
                if (!lingering && worker.HasExited)
                {
                    // Job accounting can lag process exit while handles are drained.
                    if (drain == null) drain = Stopwatch.StartNew();
                    if (drain.ElapsedMilliseconds >= 1000)
                    {
                        Check(QueryInformationJobObject(job, BasicAccounting, out accounting, Size<Accounting>(), IntPtr.Zero), "query remaining processes");
                        if (accounting.ActiveProcesses > 0)
                        {
                            lingering = true;
                            Check(TerminateJobObject(job, 125), "terminate lingering descendants");
                        }
                    }
                }
            }
            while (ReadMessage(port, 0, ref notifications)) { }
            Check(QueryInformationJobObject(job, ExtendedLimit, out limits, Size<ExtendedLimits>(), IntPtr.Zero), "query final job peak");
            peak = limits.PeakJobMemory.ToUInt64();
            worker.WaitForExit();
            if (!started.WaitOne(0)) throw new InvalidOperationException("Command did not start");
            rootExit = worker.ExitCode;
            completed = true;
        }
        catch (Exception error)
        {
            failure = error.GetType().Name + ": " + error.Message;
            Console.Error.WriteLine("windows-job-supervisor: " + failure);
        }
        finally
        {
            if (worker != null)
            {
                if (!assigned)
                {
                    try { if (!worker.HasExited) worker.Kill(); } catch { }
                }
                worker.Dispose();
            }
            if (job != IntPtr.Zero) CloseHandle(job);
            if (parent != IntPtr.Zero) CloseHandle(parent);
            if (port != IntPtr.Zero) CloseHandle(port);
            if (started != null) started.Dispose();
            if (ready != null) ready.Dispose();
        }
        try { Receipt(receipt, requested, configured, peak, notifications, rootExit, completed, lingering, failure); }
        catch (Exception error)
        {
            Console.Error.WriteLine("windows-job-supervisor: cannot write receipt: " + error.Message);
            return 125;
        }
        if (!completed || notifications > 0 || lingering) return 125;
        return rootExit.Value;
    }
    static int VerifyJob(ulong requested)
    {
        if (!Environment.Is64BitProcess || requested == 0 || requested > 8589934592UL)
            throw new ArgumentException("Invalid Windows job verification limit");
        bool inJob;
        Check(IsProcessInJob(GetCurrentProcess(), IntPtr.Zero, out inJob), "check job membership");
        if (!inJob) throw new InvalidOperationException("Process is outside a job");
        ExtendedLimits limits;
        Check(QueryInformationJobObject(IntPtr.Zero, ExtendedLimit, out limits, Size<ExtendedLimits>(), IntPtr.Zero), "query current job");
        ulong configured = limits.JobMemoryLimit.ToUInt64();
        const uint Breakaway = 0x0800 | 0x1000;
        if ((limits.Basic.Flags & (KillOnClose | JobMemory)) != (KillOnClose | JobMemory)
            || (limits.Basic.Flags & Breakaway) != 0 || configured == 0 || configured > requested)
            throw new InvalidOperationException("Current job does not enforce the required boundary");
        Console.WriteLine("{\"backend\":\"windows-job-object\",\"metric\":\"job-committed-bytes\",\"memoryMaxBytes\":"
            + configured.ToString(CultureInfo.InvariantCulture) + "}");
        return 0;
    }
    public static int Main(string[] args)
    {
        try
        {
            if (args.Length == 2 && args[0] == "--verify-job")
            {
                ulong verifyLimit;
                if (!UInt64.TryParse(args[1], NumberStyles.None, CultureInfo.InvariantCulture, out verifyLimit))
                    throw new ArgumentException("Invalid Windows job verification limit");
                return VerifyJob(verifyLimit);
            }
            if (args.Length >= 4 && args[0] == "--worker") return Worker(args);
            ulong limit;
            int parentPid;
            if (args.Length < 8 || args[0] != "--parent-pid" || args[2] != "--limit-bytes"
                || args[4] != "--receipt" || args[6] != "--"
                || !Int32.TryParse(args[1], NumberStyles.None, CultureInfo.InvariantCulture, out parentPid)
                || !UInt64.TryParse(args[3], NumberStyles.None, CultureInfo.InvariantCulture, out limit)
                || limit == 0 || limit > 8589934592UL)
                throw new ArgumentException("expected --parent-pid PID --limit-bytes N --receipt PATH -- EXE [ARG...]");
            string[] command = new string[args.Length - 7];
            Array.Copy(args, 7, command, 0, command.Length);
            return Run(limit, args[5], command, parentPid);
        }
        catch (Exception error)
        {
            Console.Error.WriteLine("windows-job-supervisor: " + error.Message);
            return 125;
        }
    }
}
