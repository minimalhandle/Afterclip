# Starts a program with a normal user's rights from an administrator's shell, and prints its process ID.
# GitHub's test machines run everything as administrator with UAC on, and an elevated Afterclip refuses to be a
# test copy, so the tests start it through this there. It keeps this shell's environment, which carries the test
# folder and port. Used only when the tests themselves run as administrator.
param([Parameter(Mandatory)][string]$Program)

Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class Unelevated {
    const uint SAFER_SCOPEID_USER = 2, SAFER_LEVELID_NORMALUSER = 0x20000, SAFER_LEVEL_OPEN = 1;
    const int TokenIntegrityLevel = 25;
    const uint SE_GROUP_INTEGRITY = 0x20;

    [StructLayout(LayoutKind.Sequential)] struct SidAndAttributes { public IntPtr Sid; public uint Attributes; }
    [StructLayout(LayoutKind.Sequential)] struct TokenMandatoryLabel { public SidAndAttributes Label; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct StartupInfo {
        public int cb; public string lpReserved, lpDesktop, lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInformation { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }

    [DllImport("advapi32", SetLastError = true)] static extern bool SaferCreateLevel(uint scope, uint level, uint flags, out IntPtr handle, IntPtr reserved);
    [DllImport("advapi32", SetLastError = true)] static extern bool SaferComputeTokenFromLevel(IntPtr level, IntPtr inToken, out IntPtr outToken, uint flags, IntPtr reserved);
    [DllImport("advapi32", SetLastError = true)] static extern bool SaferCloseLevel(IntPtr level);
    [DllImport("advapi32", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool ConvertStringSidToSid(string text, out IntPtr sid);
    [DllImport("advapi32")] static extern int GetLengthSid(IntPtr sid);
    [DllImport("advapi32", SetLastError = true)] static extern bool SetTokenInformation(IntPtr token, int kind, ref TokenMandatoryLabel label, int length);
    [DllImport("advapi32", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcessAsUser(IntPtr token, string program, string commandLine, IntPtr processAttributes, IntPtr threadAttributes,
        bool inheritHandles, uint flags, IntPtr environment, string directory, ref StartupInfo startup, out ProcessInformation info);
    [DllImport("kernel32")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("advapi32", SetLastError = true)] static extern bool GetTokenInformation(IntPtr token, int kind, out int value, int length, out int returned);

    /// Whether Windows counts this token as elevated, which is what Afterclip checks.
    public static bool Elevated(IntPtr token) {
        int value, returned;
        return GetTokenInformation(token, 20, out value, 4, out returned) && value != 0;
    }

    static void Check(bool ok, string what) { if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error(), what); }

    public static int Start(string program) {
        IntPtr level, token, sid;
        Check(SaferCreateLevel(SAFER_SCOPEID_USER, SAFER_LEVELID_NORMALUSER, SAFER_LEVEL_OPEN, out level, IntPtr.Zero), "SaferCreateLevel");
        try { Check(SaferComputeTokenFromLevel(level, IntPtr.Zero, out token, 0, IntPtr.Zero), "SaferComputeTokenFromLevel"); }
        finally { SaferCloseLevel(level); }
        try {
            // Medium integrity, like any program started normally.
            Check(ConvertStringSidToSid("S-1-16-8192", out sid), "ConvertStringSidToSid");
            var label = new TokenMandatoryLabel { Label = new SidAndAttributes { Sid = sid, Attributes = SE_GROUP_INTEGRITY } };
            Check(SetTokenInformation(token, TokenIntegrityLevel, ref label, Marshal.SizeOf(label) + GetLengthSid(sid)), "SetTokenInformation");
            Console.Error.WriteLine("start-unelevated: the new process counts as elevated: " + Elevated(token));
            var startup = new StartupInfo { cb = Marshal.SizeOf(typeof(StartupInfo)) };
            ProcessInformation info;
            Check(CreateProcessAsUser(token, program, "\"" + program + "\"", IntPtr.Zero, IntPtr.Zero, false, 0, IntPtr.Zero, null, ref startup, out info), "CreateProcessAsUser");
            CloseHandle(info.hThread);
            CloseHandle(info.hProcess);
            return info.dwProcessId;
        } finally { CloseHandle(token); }
    }
}
'@

[Unelevated]::Start($Program)
