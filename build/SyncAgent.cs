using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

/// <summary>
/// 同步代理：单一输入源
///
/// 只做两件事：
///   1. 装全局低级鼠标钩子，把主控窗口里的每一次真实鼠标动作按「客户区坐标」吐给主进程；
///      主进程直接按同一坐标打到各目标窗口的页面上（不做元素查找、不做坐标缩放）。
///   2. 把各目标窗口的尺寸对齐到主控的客户区，坐标才不会漂。
///
/// 键盘不在这里做：输入法组字发生在 Chromium 进程内部，跨进程读不到组字结果，
/// 所以文字由页面侧实时上报（见 lib/sync.js），这里只管指针。
///
/// 标准输出：每行一个 JSON（NDJSON）
///   {"t":"rect","w":1234,"h":567}              主控客户区尺寸
///   {"t":"m","a":"move","x":10,"y":20,"r":"page"}
///   {"t":"m","a":"down","x":10,"y":20,"b":0,"r":"page"}
///   {"t":"m","a":"up",...}  {"t":"m","a":"wheel","dy":100,...}
///   {"t":"bye"}                                  主控窗口没了
/// 标准输入：一行一个命令
///   ALIGN          把目标窗口客户区对齐到主控
///   RECT           重新报一次主控客户区
///   QUIT
/// 配置文件（纯文本）：
///   master=1234
///   targets=2345,3456
///   chrome=87
/// </summary>
class SyncAgent
{
    const int WH_MOUSE_LL = 14;
    const int WM_MOUSEMOVE = 0x0200;
    const int WM_LBUTTONDOWN = 0x0201;
    const int WM_LBUTTONUP = 0x0202;
    const int WM_RBUTTONDOWN = 0x0204;
    const int WM_RBUTTONUP = 0x0205;
    const int WM_MOUSEWHEEL = 0x020A;
    const int WM_LBUTTONDBLCLK = 0x0203;

    const int GWL_OWNER = -8;
    const uint GW_OWNER = 4;
    const uint SWP_NOZORDER = 0x0004;
    const uint SWP_NOACTIVATE = 0x0010;

    delegate IntPtr HookProc(int nCode, IntPtr wParam, IntPtr lParam);
    delegate bool EnumProc(IntPtr h, IntPtr p);

    [StructLayout(LayoutKind.Sequential)]
    struct POINT { public int x; public int y; }

    [StructLayout(LayoutKind.Sequential)]
    struct MSLLHOOKSTRUCT
    {
        public POINT pt;
        public uint mouseData;
        public uint flags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct RECT { public int Left, Top, Right, Bottom; }

    [DllImport("user32.dll", SetLastError = true)]
    static extern IntPtr SetWindowsHookEx(int idHook, HookProc lpfn, IntPtr hMod, uint dwThreadId);
    [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr hhk);
    [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);
    [DllImport("kernel32.dll")] static extern IntPtr GetModuleHandle(string name);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] static extern bool ScreenToClient(IntPtr h, ref POINT p);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr p);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);

    static IntPtr masterHwnd = IntPtr.Zero;
    static readonly List<IntPtr> targetHwnds = new List<IntPtr>();
    static int chromeHeight = 87;
    static IntPtr hookId = IntPtr.Zero;
    static HookProc proc;
    static DateTime lastConfigRead = DateTime.MinValue;
    static string configPath;
    static long forwarded = 0;
    static int deadTicks = 0;
    static DateTime lastMove = DateTime.MinValue;
    static readonly object wheelLock = new object();
    static int wheelSum = 0;
    static int wheelX = 0, wheelY = 0;
    static DateTime wheelAt = DateTime.MinValue;
    static DateTime lastClick = DateTime.MinValue;
    static int lastClickX = -9999, lastClickY = -9999;
    static int clickSeq = 1;
    static readonly List<Overlay> overlays = new List<Overlay>();
    static readonly object ioLock = new object();

    /// <summary>盖在浏览器窗口上方的彩色边框：透明、点击穿透、不抢焦点</summary>
    class Overlay : Form
    {
        readonly Color color;
        public IntPtr Target;

        public Overlay(IntPtr target, Color c)
        {
            Target = target;
            color = c;
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            TopMost = true;
            StartPosition = FormStartPosition.Manual;
            BackColor = Color.Magenta;
            TransparencyKey = Color.Magenta;
            SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.UserPaint, true);
        }

        protected override bool ShowWithoutActivation { get { return true; } }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                cp.ExStyle |= 0x20;      // WS_EX_TRANSPARENT：鼠标穿透
                cp.ExStyle |= 0x8000000; // WS_EX_NOACTIVATE：不抢焦点
                return cp;
            }
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            base.OnPaint(e);
            using (Pen pen = new Pen(color, 2))
            {
                e.Graphics.DrawRectangle(pen, 1, 1, Width - 3, Height - 3);
            }
        }
    }

    // 钩子回调运行在系统级输入线程上：这里绝不能做可能阻塞的 IO，
    // 否则整机鼠标都会跟着卡。所以只入队，由后台线程写出去。
    static readonly Queue<string> outq = new Queue<string>();

    static void Emit(string json)
    {
        lock (outq)
        {
            // 指针移动是高频事件：后端来不及消费时丢掉旧的，宁可少几帧也不能让内存涨爆
            if (outq.Count > 120 && json.IndexOf("\"a\":\"move\"", StringComparison.Ordinal) >= 0) return;
            outq.Enqueue(json);
            Monitor.Pulse(outq);
        }
    }

    static void WriterLoop()
    {
        while (true)
        {
            string s = null;
            lock (outq)
            {
                while (outq.Count == 0) Monitor.Wait(outq, 500);
                if (outq.Count > 0) s = outq.Dequeue();
            }
            if (s == null) continue;
            try
            {
                lock (ioLock)
                {
                    Console.Out.WriteLine(s);
                    Console.Out.Flush();
                }
            }
            catch { }
        }
    }

    static void EmitRect()
    {
        RECT c;
        if (masterHwnd == IntPtr.Zero || !GetClientRect(masterHwnd, out c)) return;
        Emit("{\"t\":\"rect\",\"w\":" + (c.Right - c.Left) + ",\"h\":" + (c.Bottom - c.Top) + "}");
    }

    [STAThread]
    static void Main(string[] args)
    {
        configPath = args.Length > 0 ? args[0] : "sync-agent.conf";
        LoadConfig();

        Thread writerTh = new Thread(WriterLoop);
        writerTh.IsBackground = true;
        writerTh.Start();

        proc = HookCallback;
        hookId = SetWindowsHookEx(WH_MOUSE_LL, proc, GetModuleHandle(null), 0);
        if (hookId == IntPtr.Zero)
        {
            Emit("{\"t\":\"err\",\"msg\":\"鼠标钩子安装失败（可能被安全软件拦截）\"}");
            return;
        }

        Form f = new Form();
        f.WindowState = FormWindowState.Minimized;
        f.ShowInTaskbar = false;
        f.Opacity = 0;
        f.Load += delegate { f.Hide(); };

        BuildOverlays();
        EmitRect();

        // 命令：主进程通过 stdin 下发（ALIGN / RECT / QUIT）
        Thread cmd = new Thread(delegate()
        {
            try
            {
                string line;
                while ((line = Console.In.ReadLine()) != null)
                {
                    line = line.Trim();
                    if (line.Length == 0) continue;
                    if (line.Equals("QUIT", StringComparison.OrdinalIgnoreCase)) { Environment.Exit(0); return; }
                    if (line.StartsWith("CHROME ", StringComparison.OrdinalIgnoreCase))
                    {
                        int v;
                        if (int.TryParse(line.Substring(7).Trim(), out v) && v > 0) chromeHeight = v;
                        continue;
                    }
                    if (line.Equals("RECT", StringComparison.OrdinalIgnoreCase)) { EmitRect(); continue; }
                    if (line.Equals("ALIGN", StringComparison.OrdinalIgnoreCase)) { AlignTargets(); continue; }
                    if (line.StartsWith("RELOAD", StringComparison.OrdinalIgnoreCase)) { LoadConfig(); BuildOverlays(); EmitRect(); continue; }
                }
            }
            catch { }
            // 主进程没了：跟着退出
            Environment.Exit(0);
        });
        cmd.IsBackground = true;
        cmd.Start();

        int ticks = 0;
        System.Windows.Forms.Timer t = new System.Windows.Forms.Timer();
        t.Interval = 250;
        t.Tick += delegate
        {
            SyncOverlayBounds();
            ticks++;
            if (ticks % 4 != 0) return;
            if (File.Exists(configPath))
            {
                DateTime w = File.GetLastWriteTime(configPath);
                if (w != lastConfigRead) { lastConfigRead = w; LoadConfig(); BuildOverlays(); EmitRect(); }
            }
            // 主控或目标窗口被关掉：连着几次都找不到才退出，避免启动瞬间误判
            if (masterHwnd == IntPtr.Zero || targetHwnds.Count == 0) deadTicks++; else deadTicks = 0;
            if (deadTicks >= 4)
            {
                Emit("{\"t\":\"bye\"}");
                Application.Exit();
            }
        };
        t.Start();

        // 滚轮要跟手：主循环 250ms 太慢，单独用 30ms 的计时器把累加的刻度发出去
        System.Windows.Forms.Timer wt = new System.Windows.Forms.Timer();
        wt.Interval = 30;
        wt.Tick += delegate { FlushWheel(); };
        wt.Start();

        Application.Run(f);
        if (hookId != IntPtr.Zero) UnhookWindowsHookEx(hookId);
    }

    static void BuildOverlays()
    {
        foreach (Overlay o in overlays) { try { o.Close(); } catch { } }
        overlays.Clear();
        if (masterHwnd != IntPtr.Zero) overlays.Add(new Overlay(masterHwnd, Color.FromArgb(76, 141, 255)));
        foreach (IntPtr h in targetHwnds) overlays.Add(new Overlay(h, Color.FromArgb(46, 204, 113)));
        foreach (Overlay o in overlays) { try { o.Show(); } catch { } }
        SyncOverlayBounds();
    }

    static void SyncOverlayBounds()
    {
        for (int i = 0; i < overlays.Count; i++)
        {
            Overlay o = overlays[i];
            if (o.Target == IntPtr.Zero) continue;
            if (!IsWindowVisible(o.Target) || IsIconic(o.Target))
            {
                if (o.Visible) o.Hide();
                continue;
            }
            RECT r;
            if (!GetWindowRect(o.Target, out r)) continue;
            int w = r.Right - r.Left, h = r.Bottom - r.Top;
            if (w <= 0 || h <= 0) continue;
            if (!o.Visible) o.Show();
            if (o.Left != r.Left || o.Top != r.Top || o.Width != w || o.Height != h)
            {
                o.Bounds = new Rectangle(r.Left, r.Top, w, h);
            }
            SetWindowPos(o.Handle, o.Target, 0, 0, 0, 0, SWP_NOSIZE_2 | SWP_NOMOVE_2 | SWP_NOACTIVATE);
        }
    }

    const uint SWP_NOSIZE_2 = 0x0001;
    const uint SWP_NOMOVE_2 = 0x0002;

    /// <summary>把目标窗口的客户区尺寸对齐到主控，页面排版一致后坐标才能直接复用</summary>
    static void AlignTargets()
    {
        RECT mc;
        if (masterHwnd == IntPtr.Zero || !GetClientRect(masterHwnd, out mc)) return;
        int cw = mc.Right - mc.Left, ch = mc.Bottom - mc.Top;
        if (cw <= 0 || ch <= 0) return;

        foreach (IntPtr h in targetHwnds)
        {
            RECT wr, cr;
            if (!GetWindowRect(h, out wr) || !GetClientRect(h, out cr)) continue;
            int frameW = (wr.Right - wr.Left) - (cr.Right - cr.Left);
            int frameH = (wr.Bottom - wr.Top) - (cr.Bottom - cr.Top);
            int wantW = cw + frameW, wantH = ch + frameH;
            if (Math.Abs((wr.Right - wr.Left) - wantW) < 2 && Math.Abs((wr.Bottom - wr.Top) - wantH) < 2) continue;
            // 保持原有位置，只改大小；不激活窗口，避免抢焦点
            SetWindowPos(h, IntPtr.Zero, wr.Left, wr.Top, wantW, wantH, SWP_NOZORDER | SWP_NOACTIVATE);
        }
    }

    /// <summary>滚轮静默 30ms 后把累加的刻度合成一次发出</summary>
    static void FlushWheel()
    {
        int sum, x, y;
        lock (wheelLock)
        {
            if (wheelSum == 0 || (DateTime.Now - wheelAt).TotalMilliseconds < 30) return;
            sum = wheelSum; x = wheelX; y = wheelY;
            wheelSum = 0;
        }
        if (y < 0) return;
        StringBuilder sb = new StringBuilder(96);
        sb.Append("{\"t\":\"m\",\"a\":\"wheel\"");
        sb.Append(",\"x\":").Append(x);
        sb.Append(",\"y\":").Append(y);
        // mouseData 里一个标准刻度是 120，不是 1；一格折成 100 像素，与 Chromium 的手感一致
        sb.Append(",\"dy\":").Append(-(int)Math.Round(sum / 120.0 * 100.0));
        sb.Append(",\"n\":").Append(sum);
        sb.Append('}');
        Emit(sb.ToString());
        forwarded++;
    }

    static void LoadConfig()
    {
        try
        {
            masterHwnd = IntPtr.Zero;
            targetHwnds.Clear();
            foreach (string line in File.ReadAllLines(configPath, Encoding.UTF8))
            {
                int eq = line.IndexOf('=');
                if (eq <= 0) continue;
                string k = line.Substring(0, eq).Trim();
                string v = line.Substring(eq + 1).Trim();
                if (k == "master") masterHwnd = FindMainWindow((uint)ParseInt(v));
                else if (k == "chrome") chromeHeight = ParseInt(v);
                else if (k == "targets")
                {
                    foreach (string s in v.Split(','))
                    {
                        if (s.Trim().Length == 0) continue;
                        IntPtr h = FindMainWindow((uint)ParseInt(s.Trim()));
                        if (h != IntPtr.Zero) targetHwnds.Add(h);
                    }
                }
            }
        }
        catch { }
    }

    static int ParseInt(string s)
    {
        int n;
        return int.TryParse(s, out n) ? n : 0;
    }

    static IntPtr FindMainWindow(uint pid)
    {
        IntPtr found = IntPtr.Zero;
        EnumWindows(delegate(IntPtr h, IntPtr p)
        {
            uint wp;
            GetWindowThreadProcessId(h, out wp);
            if (wp != pid || !IsWindowVisible(h)) return true;
            if (GetWindow(h, GW_OWNER) != IntPtr.Zero) return true;   // 跳过子弹出窗口
            RECT r;
            if (!GetWindowRect(h, out r)) return true;
            if (r.Right - r.Left < 300) return true;                   // 太窄的不是主窗口
            found = h;
            return false;
        }, IntPtr.Zero);
        return found;
    }

    static IntPtr HookCallback(int nCode, IntPtr wParam, IntPtr lParam)
    {
        if (nCode >= 0 && masterHwnd != IntPtr.Zero && targetHwnds.Count > 0)
        {
            int msg = (int)wParam;
            if (msg == WM_MOUSEMOVE || msg == WM_LBUTTONDOWN || msg == WM_LBUTTONUP ||
                msg == WM_RBUTTONDOWN || msg == WM_RBUTTONUP || msg == WM_MOUSEWHEEL)
            {
                MSLLHOOKSTRUCT info = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(MSLLHOOKSTRUCT));

                if (msg == WM_MOUSEMOVE)
                {
                    // 指针同步要跟手，这里只做很轻的合并（12ms≈80Hz）
                    if ((DateTime.Now - lastMove).TotalMilliseconds < 12) return CallNextHookEx(hookId, nCode, wParam, lParam);
                }

                RECT r;
                if (GetWindowRect(masterHwnd, out r))
                {
                    POINT pt = info.pt;
                    bool inside = pt.x >= r.Left && pt.x < r.Right && pt.y >= r.Top && pt.y < r.Bottom;
                    if (inside)
                    {
                        POINT client = pt;
                        ScreenToClient(masterHwnd, ref client);
                        if (client.x >= 0 && client.y >= 0)
                        {
                            if (msg == WM_MOUSEMOVE) lastMove = DateTime.Now;
                            Forward(msg, client, info.mouseData);
                        }
                    }
                }
            }
        }
        return CallNextHookEx(hookId, nCode, wParam, lParam);
    }

    static void Forward(int msg, POINT client, uint mouseData)
    {
        // 滚轮在钩子里是逐刻度来的，自由滚动鼠标一次轻拨会连发十几到几十下；
        // 原样转发到目标端就是一屏到底。这里先累加，静默 30ms 后由 FlushWheel 合成一次发出。
        if (msg == WM_MOUSEWHEEL)
        {
            short notches = (short)((mouseData >> 16) & 0xFFFF);
            lock (wheelLock)
            {
                wheelSum += notches;
                wheelX = client.x;
                wheelY = client.y - chromeHeight;
                wheelAt = DateTime.Now;
            }
            return;
        }

        // 工具栏/标签栏区域（页面之上那一条）浏览器 UI 只认窗口消息，用 PostMessage 复制；
        // 页面区域交给主进程走 CDP，坐标原样复用。
        if (client.y < chromeHeight)
        {
            // 界面区域整条都落在浏览器 UI 上，lparam 直接用客户区坐标，不需要再减界面高度
            IntPtr lparam = (IntPtr)((client.y << 16) | (client.x & 0xFFFF));
            IntPtr wparam = (msg == WM_LBUTTONDOWN || msg == WM_RBUTTONDOWN) ? (IntPtr)1 : IntPtr.Zero;
            for (int i = 0; i < targetHwnds.Count; i++)
                PostMessage(targetHwnds[i], (uint)msg, wparam, lparam);
            // 主进程据此跳过，避免同一次动作被页面侧再打一遍
            Emit("{\"t\":\"m\",\"a\":\"chrome\",\"x\":0,\"y\":0}");
            return;
        }

        // 滚轮在上面已经累加、由 FlushWheel 单独发出，走不到这里
        string a;
        if (msg == WM_MOUSEMOVE) a = "move";
        else if (msg == WM_LBUTTONDOWN || msg == WM_RBUTTONDOWN) a = "down";
        else a = "up";
        StringBuilder sb = new StringBuilder(96);
        sb.Append("{\"t\":\"m\",\"a\":\"").Append(a).Append('"');
        sb.Append(",\"x\":").Append(client.x);
        sb.Append(",\"y\":").Append(client.y - chromeHeight);
        if (msg == WM_RBUTTONDOWN || msg == WM_RBUTTONUP) sb.Append(",\"b\":2");
        else if (msg == WM_LBUTTONDOWN || msg == WM_LBUTTONUP) sb.Append(",\"b\":0");
        else if (msg == WM_LBUTTONDOWN)
        {
            // 双击必须带上正确的 clickCount，否则目标页面只当成两次单击
            DateTime now = DateTime.Now;
            bool again = (now - lastClick).TotalMilliseconds < 500 &&
                         Math.Abs(client.x - lastClickX) < 4 && Math.Abs(client.y - lastClickY) < 4;
            clickSeq = again ? Math.Min(clickSeq + 1, 3) : 1;
            lastClick = now; lastClickX = client.x; lastClickY = client.y;
            sb.Append(",\"c\":").Append(clickSeq);
        }
        sb.Append('}');
        Emit(sb.ToString());
        forwarded++;
    }
}
