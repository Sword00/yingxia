using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

/// <summary>
/// 全窗口同步代理
///
/// 页面内容由 CDP 同步（主程序负责）；本程序负责浏览器界面部分：
/// 装一个全局低级鼠标钩子，当鼠标在主控窗口的「工具栏/标签栏」区域操作时，
/// 把同样的消息 PostMessage 给其他窗口。PostMessage 不改变焦点、不移动真实光标，
/// 所以多个窗口能同时响应，不会闪烁。
///
/// 配置文件（纯文本，避免引入 JSON 库）：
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

    delegate IntPtr HookProc(int nCode, IntPtr wParam, IntPtr lParam);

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
    [DllImport("user32.dll")] static extern bool ScreenToClient(IntPtr h, ref POINT p);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr p);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);

    delegate bool EnumProc(IntPtr h, IntPtr p);

    static IntPtr masterHwnd = IntPtr.Zero;
    static readonly List<IntPtr> targetHwnds = new List<IntPtr>();
    static int chromeHeight = 87;
    static IntPtr hookId = IntPtr.Zero;
    static HookProc proc;            // 必须保持引用，否则会被 GC
    static DateTime lastConfigRead = DateTime.MinValue;
    static string configPath;
    static long forwarded = 0;
    static DateTime lastMove = DateTime.MinValue;
    static readonly List<Overlay> overlays = new List<Overlay>();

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

    [STAThread]
    static void Main(string[] args)
    {
        configPath = args.Length > 0 ? args[0] : "sync-agent.conf";
        LoadConfig();

        proc = HookCallback;
        hookId = SetWindowsHookEx(WH_MOUSE_LL, proc, GetModuleHandle(null), 0);
        if (hookId == IntPtr.Zero)
        {
            MessageBox.Show("鼠标钩子安装失败，可能被安全软件拦截。", "同步代理");
            return;
        }

        // 隐藏窗口 + 定时器：维持消息循环，并周期性重读配置
        Form f = new Form();
        f.WindowState = FormWindowState.Minimized;
        f.ShowInTaskbar = false;
        f.Opacity = 0;
        f.Load += delegate { f.Hide(); };

        BuildOverlays();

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
                if (w != lastConfigRead) { lastConfigRead = w; LoadConfig(); BuildOverlays(); }
            }
            if (masterHwnd == IntPtr.Zero || targetHwnds.Count == 0)
            {
                if (forwarded > 0) Application.Exit();
            }
        };
        t.Start();

        Application.Run(f);
        if (hookId != IntPtr.Zero) UnhookWindowsHookEx(hookId);
    }

    static void BuildOverlays()
    {
        foreach (Overlay o in overlays) { try { o.Close(); } catch { } }
        overlays.Clear();
        // 只给主控窗口画边框：目标窗口用页面右上角的角标区分就够了，
        // 六个窗口都套框反而看不清哪个是主控。
        if (masterHwnd != IntPtr.Zero) overlays.Add(new Overlay(masterHwnd, Color.FromArgb(76, 141, 255)));
        foreach (Overlay o in overlays) { try { o.Show(); } catch { } }
        SyncOverlayBounds();
    }

    /// <summary>让边框窗口始终贴着目标窗口，并紧挨在它上方（不是全局置顶，免得盖住别的程序）</summary>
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
            // 0x0013 = SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE
            SetWindowPos(o.Handle, o.Target, 0, 0, 0, 0, 0x0013);
        }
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
            if (GetWindow(h, 4) != IntPtr.Zero) return true;   // GW_OWNER：跳过子弹出窗口
            RECT r;
            if (!GetWindowRect(h, out r)) return true;
            if (r.Right - r.Left < 300) return true;            // 太窄的不是主窗口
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

                // 鼠标移动限流，否则每个像素都发一轮
                if (msg == WM_MOUSEMOVE)
                {
                    if ((DateTime.Now - lastMove).TotalMilliseconds < 40) return CallNextHookEx(hookId, nCode, wParam, lParam);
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
                        // 只处理工具栏/标签栏区域；页面内容由 CDP 负责，避免重复
                        if (client.y >= 0 && client.y < chromeHeight)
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
        IntPtr lparam = (IntPtr)((client.y << 16) | (client.x & 0xFFFF));
        IntPtr wparam = msg == WM_LBUTTONDOWN || msg == WM_RBUTTONDOWN ? (IntPtr)1 : IntPtr.Zero;
        if (msg == WM_MOUSEWHEEL) wparam = (IntPtr)(int)mouseData;

        for (int i = 0; i < targetHwnds.Count; i++)
        {
            PostMessage(targetHwnds[i], (uint)msg, wparam, lparam);
        }
        forwarded++;
    }
}
