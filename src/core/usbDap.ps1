# One-shot CMSIS-DAP v2 USB bulk exchange for XR vendor commands (Wi-Fi 0x86).
# Input: base64(UTF-8 JSON) on stdin. Output: base64(UTF-8 JSON) on stdout.
# Secrets are sent only over stdin/pipe and USB; nothing is written to disk.

$ErrorActionPreference = 'Stop'
$source = @'
using System;
using System.Text;
using System.Runtime.InteropServices;
using System.ComponentModel;
using Microsoft.Win32.SafeHandles;

public static class XrDapUsbVendor
{
    [StructLayout(LayoutKind.Sequential, Pack = 1)]
    public struct USB_INTERFACE_DESCRIPTOR
    {
        public byte bLength;
        public byte bDescriptorType;
        public byte bInterfaceNumber;
        public byte bAlternateSetting;
        public byte bNumEndpoints;
        public byte bInterfaceClass;
        public byte bInterfaceSubClass;
        public byte bInterfaceProtocol;
        public byte bInterfaceIndex;
    }
    [StructLayout(LayoutKind.Sequential)]
    public struct WINUSB_PIPE_INFORMATION
    {
        public int PipeType;
        public byte PipeId;
        public ushort MaximumPacketSize;
        public byte Interval;
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security,
        uint creation, uint flags, IntPtr template);
    [DllImport("winusb.dll", SetLastError = true)]
    private static extern bool WinUsb_Initialize(SafeFileHandle deviceHandle, out IntPtr interfaceHandle);
    [DllImport("winusb.dll", SetLastError = true)]
    private static extern bool WinUsb_Free(IntPtr interfaceHandle);
    [DllImport("winusb.dll", SetLastError = true)]
    private static extern bool WinUsb_QueryInterfaceSettings(IntPtr interfaceHandle, byte alt,
        out USB_INTERFACE_DESCRIPTOR descriptor);
    [DllImport("winusb.dll", SetLastError = true)]
    private static extern bool WinUsb_QueryPipe(IntPtr interfaceHandle, byte alt, byte pipeIndex,
        out WINUSB_PIPE_INFORMATION pipe);
    [DllImport("winusb.dll", SetLastError = true)]
    private static extern bool WinUsb_SetPipePolicy(IntPtr interfaceHandle, byte pipeId, uint policyType,
        uint valueLength, ref uint value);
    [DllImport("winusb.dll", SetLastError = true)]
    private static extern bool WinUsb_WritePipe(IntPtr interfaceHandle, byte pipeId, byte[] buffer,
        uint length, out uint written, IntPtr overlapped);
    [DllImport("winusb.dll", SetLastError = true)]
    private static extern bool WinUsb_ReadPipe(IntPtr interfaceHandle, byte pipeId, byte[] buffer,
        uint length, out uint read, IntPtr overlapped);
    [DllImport("winusb.dll", SetLastError = true)]
    private static extern bool WinUsb_FlushPipe(IntPtr interfaceHandle, byte pipeId);

    private static Win32Exception Error(string where)
    {
        int code = Marshal.GetLastWin32Error();
        return new Win32Exception(code, where + " failed with Win32 error " + code);
    }

    public static byte[] Exchange(string serial, byte[] payload, int timeoutMs)
    {
        // The stored serial comes from Windows PnP and may be uppercase. The
        // device-interface path itself is case-insensitive on Windows.
        foreach (char c in serial)
            if (!(Char.IsLetterOrDigit(c) || c == '-' || c == '_' || c == '.'))
                throw new ArgumentException("Invalid USB serial");
        if (payload == null || payload.Length < 1 || payload.Length > 1500)
            throw new ArgumentException("Invalid vendor payload length");
        string path = @"\\?\USB#VID_1D50&PID_6199#" + serial + "#{cdb3b5ad-293b-4663-aa36-1aae46463776}";
        using (SafeFileHandle h = CreateFileW(path, 0xC0000000u, 3u, IntPtr.Zero, 3u, 0x40000000u, IntPtr.Zero))
        {
            if (h == null || h.IsInvalid) throw Error("CreateFile");
            IntPtr w = IntPtr.Zero;
            if (!WinUsb_Initialize(h, out w)) throw Error("WinUsb_Initialize");
            try
            {
                USB_INTERFACE_DESCRIPTOR d;
                if (!WinUsb_QueryInterfaceSettings(w, 0, out d)) throw Error("WinUsb_QueryInterfaceSettings");
                byte outp = 0, inp = 0;
                for (byte i = 0; i < d.bNumEndpoints; i++)
                {
                    WINUSB_PIPE_INFORMATION p;
                    if (!WinUsb_QueryPipe(w, 0, i, out p)) throw Error("WinUsb_QueryPipe");
                    if (p.PipeType == 2 && (p.PipeId & 0x80) == 0) outp = p.PipeId;
                    if (p.PipeType == 2 && (p.PipeId & 0x80) != 0) inp = p.PipeId;
                }
                if (outp == 0 || inp == 0) throw new InvalidOperationException("Bulk endpoints were not found");
                uint raw = 1u;
                if (!WinUsb_SetPipePolicy(w, outp, 7u, 4u, ref raw)) throw Error("WinUsb_SetPipePolicy(RAW_IO)");
                uint timeout = (uint)Math.Max(100, timeoutMs);
                if (!WinUsb_SetPipePolicy(w, outp, 3u, 4u, ref timeout)) throw Error("WinUsb_SetPipePolicy(write timeout)");
                if (!WinUsb_SetPipePolicy(w, inp, 3u, 4u, ref timeout)) throw Error("WinUsb_SetPipePolicy(read timeout)");
                WinUsb_FlushPipe(w, inp);
                int offset = 0;
                while (offset < payload.Length)
                {
                    byte[] part = payload;
                    if (offset > 0)
                    {
                        part = new byte[payload.Length - offset];
                        Array.Copy(payload, offset, part, 0, part.Length);
                    }
                    uint written;
                    if (!WinUsb_WritePipe(w, outp, part, (uint)part.Length, out written, IntPtr.Zero))
                        throw Error("WinUsb_WritePipe");
                    if (written == 0u) throw new InvalidOperationException("USB bulk write made no progress");
                    offset += (int)written;
                }
                byte[] buffer = new byte[4096];
                uint got;
                if (!WinUsb_ReadPipe(w, inp, buffer, (uint)buffer.Length, out got, IntPtr.Zero))
                    throw Error("WinUsb_ReadPipe");
                if (got == 0u) throw new TimeoutException("The probe returned no USB bulk data");
                byte[] result = new byte[(int)got];
                Array.Copy(buffer, result, (int)got);
                return result;
            }
            finally { WinUsb_Free(w); }
        }
    }
}
'@

$response = $null
try {
    $inputText = [Console]::In.ReadToEnd().Trim()
    $requestJson = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($inputText))
    $request = $requestJson | ConvertFrom-Json
    Add-Type -TypeDefinition $source -Language CSharp
    $payload = [Convert]::FromBase64String([string]$request.payloadBase64)
    $raw = [XrDapUsbVendor]::Exchange([string]$request.serial, $payload, [int]$request.timeoutMs)
    $response = @{ ok = $true; rawBase64 = [Convert]::ToBase64String($raw) }
} catch {
    $kind = 'io'
    $detail = [string]$_.Exception.Message
    if ($_.Exception -is [TimeoutException] -or $detail -match 'timed out') { $kind = 'timeout' }
    $response = @{ ok = $false; kind = $kind; message = $detail.Substring(0, [Math]::Min(300, $detail.Length)) }
}
if ($null -eq $response) { $response = @{ ok = $false; kind = 'io'; message = 'no response' } }
$json = $response | ConvertTo-Json -Depth 4 -Compress
[Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json)))
