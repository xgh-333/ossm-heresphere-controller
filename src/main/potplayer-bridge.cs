// Read-only PotPlayer bridge, compiled at launch by the Windows PowerShell that ships with Windows.
//
// PotPlayer has no network time server. It answers window messages (WM_USER + a command id), and
// returns the file name through WM_COPYDATA. This helper polls those values and prints one ASCII
// JSON object per line on stdout. It never sends a command that changes PotPlayer's state.
//
// PotPlayer refreshes its reported position only about every 500 ms, so the position is polled
// quickly and a line is printed as soon as it changes: that is when the value is accurate.
//
// Must stay compatible with C# 5 (the compiler used by Windows PowerShell 5.1).
using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

public static class PotPlayerBridge
{
    const int WM_USER = 0x0400;
    const int WM_COPYDATA = 0x004A;
    const int GET_TOTAL_TIME = 0x5002;
    const int GET_CURRENT_TIME = 0x5004;
    const int GET_PLAY_STATE = 0x5006;
    const int GET_FILE_NAME = 0x6020;
    const uint SMTO_ABORTIFHUNG = 0x0002;
    const uint MESSAGE_TIMEOUT_MS = 500;
    const int ERROR_ACCESS_DENIED = 5;
    const int POLL_MS = 15;
    const int FILE_NAME_MS = 250;
    const int HEARTBEAT_MS = 500;
    const int SEARCH_MS = 1000;

    [StructLayout(LayoutKind.Sequential)]
    struct COPYDATASTRUCT
    {
        public IntPtr dwData;
        public int cbData;
        public IntPtr lpData;
    }

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr SendMessageTimeout(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam, uint flags, uint timeout, out IntPtr result);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr FindWindow(string className, string windowName);

    [DllImport("user32.dll")]
    static extern bool IsWindow(IntPtr hWnd);

    class PlayerDeniedException : Exception { }
    class PlayerBusyException : Exception { }

    class Receiver : NativeWindow
    {
        public string FileName;

        public Receiver()
        {
            CreateParams parameters = new CreateParams();
            parameters.Parent = new IntPtr(-3); // HWND_MESSAGE: invisible, message-only window.
            CreateHandle(parameters);
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == WM_COPYDATA)
            {
                COPYDATASTRUCT data = (COPYDATASTRUCT)Marshal.PtrToStructure(m.LParam, typeof(COPYDATASTRUCT));
                if (data.dwData.ToInt64() == GET_FILE_NAME)
                {
                    int length = Math.Max(0, Math.Min(data.cbData, 65536));
                    byte[] bytes = new byte[length];
                    if (length > 0 && data.lpData != IntPtr.Zero) Marshal.Copy(data.lpData, bytes, 0, length);
                    string text = Encoding.UTF8.GetString(bytes);
                    int end = text.IndexOf('\0');
                    FileName = end >= 0 ? text.Substring(0, end) : text;
                    m.Result = new IntPtr(1);
                    return;
                }
            }
            base.WndProc(ref m);
        }
    }

    static int Query(IntPtr window, int command, IntPtr parameter)
    {
        IntPtr result;
        IntPtr ok = SendMessageTimeout(window, WM_USER, new IntPtr(command), parameter, SMTO_ABORTIFHUNG, MESSAGE_TIMEOUT_MS, out result);
        if (ok == IntPtr.Zero)
        {
            if (Marshal.GetLastWin32Error() == ERROR_ACCESS_DENIED) throw new PlayerDeniedException();
            throw new PlayerBusyException();
        }
        return unchecked((int)result.ToInt64());
    }

    static string QueryFileName(IntPtr window, Receiver receiver)
    {
        receiver.FileName = null;
        Query(window, GET_FILE_NAME, receiver.Handle);
        Stopwatch wait = Stopwatch.StartNew();
        while (receiver.FileName == null && wait.ElapsedMilliseconds < MESSAGE_TIMEOUT_MS)
        {
            Application.DoEvents();
            if (receiver.FileName == null) Thread.Sleep(2);
        }
        return receiver.FileName ?? "";
    }

    static IntPtr FindPlayer()
    {
        IntPtr window = FindWindow("PotPlayer64", null);
        if (window == IntPtr.Zero) window = FindWindow("PotPlayer", null);
        return window;
    }

    static string Quote(string text)
    {
        StringBuilder builder = new StringBuilder("\"");
        foreach (char c in text)
        {
            if (c == '"' || c == '\\') builder.Append('\\').Append(c);
            else if (c < 0x20 || c > 0x7E) builder.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
            else builder.Append(c);
        }
        return builder.Append('"').ToString();
    }

    static string cachedPath = "";
    static long cachedPathAt = -1;
    static int lastState, lastDuration, lastPosition;

    static string ReadSample(IntPtr window, Receiver receiver, Stopwatch clock, out double at)
    {
        at = 0;
        int state = Query(window, GET_PLAY_STATE, IntPtr.Zero);
        if (state <= 0) { cachedPathAt = -1; return "{\"type\":\"idle\""; }
        int duration = Query(window, GET_TOTAL_TIME, IntPtr.Zero);
        int position = Query(window, GET_CURRENT_TIME, IntPtr.Zero);
        at = clock.Elapsed.TotalMilliseconds;

        // The file name costs a round trip; refresh it periodically and whenever the media may have changed.
        bool mediaMayHaveChanged = state != lastState || duration != lastDuration || position < lastPosition;
        if (cachedPathAt < 0 || mediaMayHaveChanged || clock.ElapsedMilliseconds - cachedPathAt >= FILE_NAME_MS)
        {
            cachedPath = QueryFileName(window, receiver);
            cachedPathAt = clock.ElapsedMilliseconds;
        }
        lastState = state;
        lastDuration = duration;
        lastPosition = position;
        if (cachedPath.Trim().Length == 0) return "{\"type\":\"idle\"";
        return string.Format(CultureInfo.InvariantCulture,
            "{{\"type\":\"sample\",\"position\":{0},\"duration\":{1},\"state\":{2},\"path\":{3}",
            position, duration, state, Quote(cachedPath));
    }

    public static void Run()
    {
        StreamWriter output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
        output.AutoFlush = true;
        output.NewLine = "\n";
        Receiver receiver = new Receiver();
        Stopwatch clock = Stopwatch.StartNew();
        IntPtr window = IntPtr.Zero;
        string lastLine = null;
        long lastWrite = 0;

        while (true)
        {
            string line;
            double at = 0;
            int delay = POLL_MS;
            Stopwatch elapsed = Stopwatch.StartNew();
            if (window == IntPtr.Zero || !IsWindow(window)) window = FindPlayer();
            if (window == IntPtr.Zero)
            {
                line = "{\"type\":\"none\"";
                delay = SEARCH_MS;
            }
            else
            {
                try { line = ReadSample(window, receiver, clock, out at); }
                catch (PlayerDeniedException) { line = "{\"type\":\"denied\""; delay = SEARCH_MS; }
                catch (PlayerBusyException) { line = "{\"type\":\"busy\""; }
            }

            // The regular heartbeat also makes a closed pipe (application gone) end the helper.
            long now = clock.ElapsedMilliseconds;
            if (line != lastLine || now - lastWrite >= HEARTBEAT_MS)
            {
                lastLine = line;
                lastWrite = now;
                if (at <= 0) at = clock.Elapsed.TotalMilliseconds;
                try { output.WriteLine(line + ",\"at\":" + at.ToString("F1", CultureInfo.InvariantCulture) + "}"); }
                catch (IOException) { return; }
            }
            Application.DoEvents();
            Thread.Sleep(Math.Max(1, delay - (int)elapsed.ElapsedMilliseconds));
        }
    }
}
