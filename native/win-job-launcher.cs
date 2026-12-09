// MBA native Windows job launcher: a kill-on-close Job Object that manages process lifetime (not a security sandbox).
//
// MBA compiles this file once with the .NET Framework 4 C# compiler (csc.exe, shipped with Windows) into its data
// folder, keyed by the SHA-256 of this source. It is never run through a shell.
//
// What it does, in order:
//   1. Reads one spec frame from stdin: the provider command and its arguments (never argv, so no quoting by cmd.exe).
//   2. Creates a Job Object with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE and no breakaway flags. The handle is
//      non-inheritable and held only by this process.
//   3. Creates the provider suspended and already inside that job (STARTUPINFOEX + PROC_THREAD_ATTRIBUTE_JOB_LIST),
//      inheriting only its three stdio pipe ends (PROC_THREAD_ATTRIBUTE_HANDLE_LIST). If Windows rejects either
//      attribute, CreateProcess fails and no process exists. Job membership is double-checked before resume.
//   4. Resumes it, relays stdin (framed), stdout and stderr, and exits with the provider's exit code.
//   5. Terminates the whole job when MBA asks (a 'K' frame) or when its own stdin reaches EOF (MBA exited or
//      crashed). If this helper is itself killed, the kernel closes the job handle and kill-on-close ends the tree.
//
// Control protocol on stdin: frames of [1 byte type][4 byte little-endian length][payload].
//   'S' spec (first frame only): u32 pauseBeforeResumeMs (test hook, 0 in production), u32 count, then count x
//       (u32 byte length + UTF-8 string); the first string is the absolute executable path.
//   'D' data for the provider's stdin.  'E' close the provider's stdin.  'K' terminate the job.
// Status lines go to stderr as "\x1e" + "MBA-LAUNCH " + JSON + "\n" (created / error / exit).
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

static class MbaJobLauncher
{
    const string Version = "1";
    const int LaunchFailure = 125;

    const uint CREATE_SUSPENDED = 0x00000004;
    const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
    const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
    const uint CREATE_NO_WINDOW = 0x08000000;
    const int STARTF_USESTDHANDLES = 0x00000100;
    static readonly IntPtr PROC_THREAD_ATTRIBUTE_HANDLE_LIST = (IntPtr)0x00020002;
    static readonly IntPtr PROC_THREAD_ATTRIBUTE_JOB_LIST = (IntPtr)0x0002000D;
    const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
    const int JobObjectBasicAccountingInformation = 1;
    const int JobObjectExtendedLimitInformation = 9;
    const uint HANDLE_FLAG_INHERIT = 0x00000001;
    const uint INFINITE = 0xFFFFFFFF;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO
    {
        public int cb; public IntPtr lpReserved; public IntPtr lpDesktop; public IntPtr lpTitle;
        public int dwX; public int dwY; public int dwXSize; public int dwYSize;
        public int dwXCountChars; public int dwYCountChars; public int dwFillAttribute; public int dwFlags;
        public short wShowWindow; public short cbReserved2; public IntPtr lpReserved2;
        public IntPtr hStdInput; public IntPtr hStdOutput; public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct STARTUPINFOEX { public STARTUPINFO StartupInfo; public IntPtr lpAttributeList; }

    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION { public IntPtr hProcess; public IntPtr hThread; public int dwProcessId; public int dwThreadId; }

    [StructLayout(LayoutKind.Sequential)]
    struct SECURITY_ATTRIBUTES { public int nLength; public IntPtr lpSecurityDescriptor; public int bInheritHandle; }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit; public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize; public uint ActiveProcessLimit;
        public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct IO_COUNTERS
    {
        public ulong ReadOperationCount; public ulong WriteOperationCount; public ulong OtherOperationCount;
        public ulong ReadTransferCount; public ulong WriteTransferCount; public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation; public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit; public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_BASIC_ACCOUNTING_INFORMATION
    {
        public long TotalUserTime; public long TotalKernelTime; public long ThisPeriodTotalUserTime; public long ThisPeriodTotalKernelTime;
        public uint TotalPageFaultCount; public uint TotalProcesses; public uint ActiveProcesses; public uint TotalTerminatedProcesses;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, uint length);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool QueryInformationJobObject(IntPtr hJob, int infoClass, out JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info, uint length, IntPtr returnLength);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateJobObject(IntPtr hJob, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr returnSize);
    [DllImport("kernel32.dll")]
    static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcessW(string application, StringBuilder commandLine, IntPtr processAttributes, IntPtr threadAttributes,
        bool inheritHandles, uint flags, IntPtr environment, string currentDirectory, ref STARTUPINFOEX startupInfo, out PROCESS_INFORMATION info);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CreatePipe(out IntPtr read, out IntPtr write, ref SECURITY_ATTRIBUTES attributes, uint size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateProcess(IntPtr process, uint exitCode);
    [DllImport("kernel32.dll")]
    static extern IntPtr GetCurrentProcess();

    static readonly object errLock = new object();
    static Stream ownErr;
    static IntPtr job = IntPtr.Zero;

    static string Json(string s)
    {
        var sb = new StringBuilder("\"");
        foreach (char c in s)
        {
            if (c == '"' || c == '\\') sb.Append('\\').Append(c);
            else if (c < 0x20) sb.AppendFormat("\\u{0:x4}", (int)c);
            else sb.Append(c);
        }
        return sb.Append('"').ToString();
    }

    static void Status(string json)
    {
        byte[] bytes = Encoding.UTF8.GetBytes("\u001eMBA-LAUNCH " + json + "\n");
        lock (errLock) { try { ownErr.Write(bytes, 0, bytes.Length); ownErr.Flush(); } catch { } }
    }

    static int Fail(string stage, string message)
    {
        int code = Marshal.GetLastWin32Error();
        Status("{\"event\":\"error\",\"stage\":" + Json(stage) + ",\"win32\":" + code + ",\"message\":" + Json(message) + "}");
        return LaunchFailure;
    }

    // MSVCRT / CommandLineToArgvW quoting.
    static string Quote(string arg)
    {
        if (arg.Length > 0 && arg.IndexOfAny(new[] { ' ', '\t', '\n', '\v', '"' }) < 0) return arg;
        var sb = new StringBuilder("\"");
        for (int i = 0; i < arg.Length; i++)
        {
            int slashes = 0;
            while (i < arg.Length && arg[i] == '\\') { slashes++; i++; }
            if (i == arg.Length) { sb.Append('\\', slashes * 2); break; }
            if (arg[i] == '"') { sb.Append('\\', slashes * 2 + 1); sb.Append('"'); }
            else { sb.Append('\\', slashes); sb.Append(arg[i]); }
        }
        return sb.Append('"').ToString();
    }

    static bool ReadExact(Stream s, byte[] buffer, int count)
    {
        int read = 0;
        while (read < count)
        {
            int n = s.Read(buffer, read, count - read);
            if (n <= 0) return false;
            read += n;
        }
        return true;
    }

    // Returns false on EOF. Payloads are capped at 64 MiB.
    static bool ReadFrame(Stream s, out byte type, out byte[] payload)
    {
        type = 0; payload = null;
        var head = new byte[5];
        if (!ReadExact(s, head, 5)) return false;
        type = head[0];
        int length = BitConverter.ToInt32(head, 1);
        if (length < 0 || length > 64 * 1024 * 1024) return false;
        payload = new byte[length];
        return ReadExact(s, payload, length);
    }

    static void Pump(Stream from, Stream to, bool isErr)
    {
        var buffer = new byte[16384];
        try
        {
            int n;
            while ((n = from.Read(buffer, 0, buffer.Length)) > 0)
            {
                if (isErr) { lock (errLock) { to.Write(buffer, 0, n); to.Flush(); } }
                else { to.Write(buffer, 0, n); to.Flush(); }
            }
        }
        catch { }
    }

    static uint ActiveProcesses()
    {
        JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info;
        if (!QueryInformationJobObject(job, JobObjectBasicAccountingInformation, out info, (uint)Marshal.SizeOf(typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION)), IntPtr.Zero)) return 0;
        return info.ActiveProcesses;
    }

    static int Main(string[] argv)
    {
        ownErr = Console.OpenStandardError();
        if (argv.Length == 1 && argv[0] == "--version")
        {
            bool inJob;
            IsProcessInJob(GetCurrentProcess(), IntPtr.Zero, out inJob);
            Console.Out.Write("{\"launcher\":\"mba-win-job\",\"version\":\"" + Version + "\",\"inJob\":" + (inJob ? "true" : "false") + "}\n");
            return 0;
        }
        if (argv.Length != 0) return Fail("usage", "mba-win-job takes no arguments; the command comes on stdin.");

        Stream input = Console.OpenStandardInput();
        Stream output = Console.OpenStandardOutput();

        byte type; byte[] spec;
        if (!ReadFrame(input, out type, out spec) || type != (byte)'S') return Fail("spec", "Missing launch spec.");
        uint pauseMs; string[] parts;
        try
        {
            pauseMs = BitConverter.ToUInt32(spec, 0);
            int count = BitConverter.ToInt32(spec, 4);
            if (count < 1 || count > 4096) return Fail("spec", "Bad argument count.");
            parts = new string[count];
            int offset = 8;
            for (int i = 0; i < count; i++)
            {
                int length = BitConverter.ToInt32(spec, offset); offset += 4;
                parts[i] = Encoding.UTF8.GetString(spec, offset, length); offset += length;
            }
        }
        catch { return Fail("spec", "Malformed launch spec."); }
        string application = parts[0];
        if (!Path.IsPathRooted(application)) return Fail("spec", "The executable path must be absolute.");
        var commandLine = new StringBuilder(Quote(application));
        for (int i = 1; i < parts.Length; i++) commandLine.Append(' ').Append(Quote(parts[i]));
        if (commandLine.Length >= 32767) return Fail("spec", "Command line is too long for Windows.");

        // 2. Job: kill on close, no BREAKAWAY_OK / SILENT_BREAKAWAY_OK. Unnamed, non-inheritable handle.
        job = CreateJobObjectW(IntPtr.Zero, null);
        if (job == IntPtr.Zero) return Fail("job", "CreateJobObject failed.");
        var limits = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref limits, (uint)Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION))))
            return Fail("job", "SetInformationJobObject(KILL_ON_JOB_CLOSE) failed.");

        // Pipes: the child's ends are inheritable, ours are not; the handle list limits inheritance to the three ends.
        var sa = new SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)), bInheritHandle = 1 };
        IntPtr inRead, inWrite, outRead, outWrite, errRead, errWrite;
        if (!CreatePipe(out inRead, out inWrite, ref sa, 0) || !CreatePipe(out outRead, out outWrite, ref sa, 0) || !CreatePipe(out errRead, out errWrite, ref sa, 0))
            return Fail("pipes", "CreatePipe failed.");
        SetHandleInformation(inWrite, HANDLE_FLAG_INHERIT, 0);
        SetHandleInformation(outRead, HANDLE_FLAG_INHERIT, 0);
        SetHandleInformation(errRead, HANDLE_FLAG_INHERIT, 0);

        // 3. Attribute list: JOB_LIST + HANDLE_LIST.
        IntPtr size = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref size);
        IntPtr attributes = Marshal.AllocHGlobal(size);
        IntPtr jobList = Marshal.AllocHGlobal(IntPtr.Size);
        IntPtr handleList = Marshal.AllocHGlobal(IntPtr.Size * 3);
        Marshal.WriteIntPtr(jobList, job);
        Marshal.WriteIntPtr(handleList, 0, inRead);
        Marshal.WriteIntPtr(handleList, IntPtr.Size, outWrite);
        Marshal.WriteIntPtr(handleList, IntPtr.Size * 2, errWrite);
        if (!InitializeProcThreadAttributeList(attributes, 2, 0, ref size)) return Fail("attributes", "InitializeProcThreadAttributeList failed.");
        if (!UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST, jobList, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero))
            return Fail("attributes", "PROC_THREAD_ATTRIBUTE_JOB_LIST is not available (needs Windows 10 or later); no process was created.");
        if (!UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handleList, (IntPtr)(IntPtr.Size * 3), IntPtr.Zero, IntPtr.Zero))
            return Fail("attributes", "PROC_THREAD_ATTRIBUTE_HANDLE_LIST failed; no process was created.");

        var si = new STARTUPINFOEX();
        si.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
        si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        si.StartupInfo.hStdInput = inRead;
        si.StartupInfo.hStdOutput = outWrite;
        si.StartupInfo.hStdError = errWrite;
        si.lpAttributeList = attributes;
        PROCESS_INFORMATION pi;
        // bInheritHandles must be TRUE for HANDLE_LIST to apply; only the listed pipe ends are inherited.
        bool created = CreateProcessW(application, commandLine, IntPtr.Zero, IntPtr.Zero, true,
            EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT, IntPtr.Zero, null, ref si, out pi);
        DeleteProcThreadAttributeList(attributes);
        if (!created) return Fail("create", "CreateProcess with the job attribute failed; no process was created.");
        CloseHandle(inRead); CloseHandle(outWrite); CloseHandle(errWrite);

        bool member;
        if (!IsProcessInJob(pi.hProcess, job, out member) || !member)
        {
            TerminateProcess(pi.hProcess, 1);
            return Fail("verify", "The new process is not in MBA's job; it was terminated before it ran.");
        }

        var childIn = new FileStream(new SafeFileHandle(inWrite, true), FileAccess.Write, 4096, false);
        var childOut = new FileStream(new SafeFileHandle(outRead, true), FileAccess.Read, 4096, false);
        var childErr = new FileStream(new SafeFileHandle(errRead, true), FileAccess.Read, 4096, false);

        // Control channel runs before resume, so an EOF while suspended still ends the job.
        var control = new Thread(() =>
        {
            try
            {
                byte t; byte[] payload;
                while (ReadFrame(input, out t, out payload))
                {
                    if (t == (byte)'D') { try { childIn.Write(payload, 0, payload.Length); childIn.Flush(); } catch { } }
                    else if (t == (byte)'E') { try { childIn.Close(); } catch { } }
                    else if (t == (byte)'K') { TerminateJobObject(job, 1); }
                }
            }
            catch { }
            // EOF: MBA closed our stdin or died. End the whole tree, then exit.
            TerminateJobObject(job, 1);
            Environment.Exit(1);
        });
        control.IsBackground = true;
        control.Start();

        Status("{\"event\":\"created\",\"pid\":" + pi.dwProcessId + ",\"helperPid\":" + System.Diagnostics.Process.GetCurrentProcess().Id + "}");
        if (pauseMs > 0) Thread.Sleep((int)Math.Min(pauseMs, 600000u));

        var outPump = new Thread(() => Pump(childOut, output, false)); outPump.IsBackground = true; outPump.Start();
        var errPump = new Thread(() => Pump(childErr, ownErr, true)); errPump.IsBackground = true; errPump.Start();

        if (ResumeThread(pi.hThread) == 0xFFFFFFFF)
        {
            TerminateJobObject(job, 1);
            return Fail("resume", "ResumeThread failed; the job was terminated.");
        }
        CloseHandle(pi.hThread);

        WaitForSingleObject(pi.hProcess, INFINITE);
        uint exitCode;
        GetExitCodeProcess(pi.hProcess, out exitCode);
        // Helpers of the provider get one second to exit after it (same grace as the macOS path).
        uint survivors = 0;
        for (int i = 0; i < 20; i++)
        {
            survivors = ActiveProcesses();
            if (survivors == 0) break;
            Thread.Sleep(50);
        }
        if (survivors > 0) TerminateJobObject(job, 1);
        outPump.Join(3000);
        errPump.Join(3000);
        try { output.Flush(); } catch { }
        Status("{\"event\":\"exit\",\"code\":" + unchecked((int)exitCode) + ",\"survivors\":" + survivors + "}");
        return unchecked((int)exitCode);
    }
}
