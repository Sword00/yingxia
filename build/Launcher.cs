using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

class Launcher
{
    static Process node;
    static string baseDir;
    static WebView2 web;
    static Form form;
    static readonly string url = "http://127.0.0.1:50325/";

    // 全局热键
    const int WM_HOTKEY = 0x0312;
    const int MOD_ALT = 0x0001;
    const int MOD_CONTROL = 0x0002;
    const int HOTKEY_TILE = 1;
    const int HOTKEY_SYNC = 2;
    const int HOTKEY_TRANSLATE = 3;

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    static extern bool RegisterHotKey(IntPtr hWnd, int id, int mods, int vk);
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    static extern bool UnregisterHotKey(IntPtr hWnd, int id);

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    static extern bool ReleaseCapture();
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);
    const int WM_NCLBUTTONDOWN = 0x00A1;

    /// <summary>能接收 WM_HOTKEY 的主窗口；无系统标题栏，顶部一条区域当标题栏用</summary>
    class HotkeyForm : Form
    {
        public Action<int> OnHotkey;
        public int DragHeight = 58;      // 顶部可拖动高度（和界面 topbar 对齐）
        public int ButtonsWidth = 132;   // 右上角窗口按钮占的宽度，这段不能当标题栏

        const int WM_NCHITTEST = 0x84;
        const int HTCLIENT = 1, HTCAPTION = 2;
        const int HTLEFT = 10, HTRIGHT = 11, HTTOP = 12, HTTOPLEFT = 13, HTTOPRIGHT = 14,
                  HTBOTTOM = 15, HTBOTTOMLEFT = 16, HTBOTTOMRIGHT = 17;

        /// <summary>
        /// 让系统接管一次「拖标题栏」或「拖边框」：
        /// WebView2 是独立的子窗口，鼠标消息到不了窗体的 WM_NCHITTEST，
        /// 所以由界面发消息进来，这里 ReleaseCapture + 发 WM_NCLBUTTONDOWN 骗系统进入拖拽/缩放循环。
        /// </summary>
        public void StartDrag(int hitCode)
        {
            ReleaseCapture();
            SendMessage(Handle, WM_NCLBUTTONDOWN, (IntPtr)hitCode, IntPtr.Zero);
        }

        /// <summary>最大化时别盖住任务栏</summary>
        public void ToggleMaximize()
        {
            if (WindowState == FormWindowState.Maximized)
            {
                WindowState = FormWindowState.Normal;
            }
            else
            {
                MaximizedBounds = Screen.FromControl(this).WorkingArea;
                WindowState = FormWindowState.Maximized;
            }
        }

        /* ---------------- 窗口圆角 ----------------
         * Win11：交给合成器圆角（边缘平滑，DPI 自适应）；
         * Win10 及更早：合成器没有这个能力，退回 SetWindowRgn 切一个圆角矩形（边缘会有点锯齿）。
         * 最大化时不圆角，否则四角会露出桌面。 */

        [System.Runtime.InteropServices.DllImport("dwmapi.dll")]
        static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int value, int size);
        [System.Runtime.InteropServices.DllImport("user32.dll")]
        static extern int SetWindowRgn(IntPtr hWnd, IntPtr hRgn, bool redraw);
        [System.Runtime.InteropServices.DllImport("gdi32.dll")]
        static extern IntPtr CreateRoundRectRgn(int x1, int y1, int x2, int y2, int w, int h);

        const int DWMWA_WINDOW_CORNER_PREFERENCE = 33;
        const int DWMWCP_DONOTROUND = 1;
        const int DWMWCP_ROUND = 2;
        bool regionApplied;

        public void ApplyCorners()
        {
            if (Handle == IntPtr.Zero) return;
            bool max = WindowState == FormWindowState.Maximized;
            int pref = max ? DWMWCP_DONOTROUND : DWMWCP_ROUND;
            int hr = -1;
            try { hr = DwmSetWindowAttribute(Handle, DWMWA_WINDOW_CORNER_PREFERENCE, ref pref, sizeof(int)); }
            catch { }

            if (hr == 0)
            {
                // 合成器负责圆角；清掉可能残留的区域，免得两种方式打架
                if (regionApplied) { SetWindowRgn(Handle, IntPtr.Zero, true); regionApplied = false; }
                return;
            }
            if (max)
            {
                if (regionApplied) { SetWindowRgn(Handle, IntPtr.Zero, true); regionApplied = false; }
                return;
            }
            int r = Math.Max(8, (int)Math.Round(14 * (DeviceDpi / 96.0)));
            IntPtr rgn = CreateRoundRectRgn(0, 0, Width + 1, Height + 1, r * 2, r * 2);
            if (rgn != IntPtr.Zero) { SetWindowRgn(Handle, rgn, true); regionApplied = true; }
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            ApplyCorners();
        }

        protected override void OnResize(EventArgs e)
        {
            base.OnResize(e);
            ApplyCorners();
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == WM_HOTKEY && OnHotkey != null)
            {
                OnHotkey((int)m.WParam);
                return;
            }
            if (m.Msg == WM_NCHITTEST)
            {
                base.WndProc(ref m);
                if ((int)m.Result != HTCLIENT) return;
                long lp = m.LParam.ToInt64();
                int sx = (short)(lp & 0xFFFF);
                int sy = (short)((lp >> 16) & 0xFFFF);
                Point pt = PointToClient(new Point(sx, sy));
                bool normal = WindowState == FormWindowState.Normal;
                const int B = 6;
                bool left = normal && pt.X < B;
                bool right = normal && pt.X > ClientSize.Width - B;
                bool top = normal && pt.Y < B;
                bool bottom = normal && pt.Y > ClientSize.Height - B;
                if (top && left) { m.Result = (IntPtr)HTTOPLEFT; return; }
                if (top && right) { m.Result = (IntPtr)HTTOPRIGHT; return; }
                if (bottom && left) { m.Result = (IntPtr)HTBOTTOMLEFT; return; }
                if (bottom && right) { m.Result = (IntPtr)HTBOTTOMRIGHT; return; }
                if (left) { m.Result = (IntPtr)HTLEFT; return; }
                if (right) { m.Result = (IntPtr)HTRIGHT; return; }
                if (top) { m.Result = (IntPtr)HTTOP; return; }
                if (bottom) { m.Result = (IntPtr)HTBOTTOM; return; }
                // 顶部条当标题栏：拖动移动窗口，双击最大化（系统行为）
                if (pt.Y < DragHeight && pt.X < ClientSize.Width - ButtonsWidth)
                {
                    m.Result = (IntPtr)HTCAPTION;
                    return;
                }
                return;
            }
            base.WndProc(ref m);
        }
    }

    [STAThread]
    static void Main()
    {
        baseDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
        Application.EnableVisualStyles();

        bool created;
        Mutex mutex = new Mutex(true, "FingerprintWorkbench_SingleInstance", out created);
        if (!created)
        {
            // 已经在运行：把已有窗口叫到前面
            IntPtr h = FindWindow(null, "影匣");
            if (h != IntPtr.Zero) { ShowWindow(h, 9); SetForegroundWindow(h); }
            return;
        }

        if (!Ping()) StartNode();

        HotkeyForm hf = new HotkeyForm();
        hf.OnHotkey = HandleHotkey;
        form = hf;
        form.Text = "影匣";
        form.ClientSize = new Size(1280, 820);
        form.MinimumSize = new Size(1000, 640);
        form.StartPosition = FormStartPosition.CenterScreen;
        form.FormBorderStyle = FormBorderStyle.None;   // 去掉系统标题栏，用界面顶部那条
        form.Padding = new Padding(0);
        form.BackColor = Color.FromArgb(15, 17, 21);
        form.Font = new Font("Microsoft YaHei UI", 9f);

        web = new WebView2();
        web.Dock = DockStyle.Fill;
        form.Controls.Add(web);

        form.FormClosing += delegate { UnregisterHotkeys(); StopNode(); };
        form.Shown += delegate { Boot(); RegisterHotkeys(); };

        StartHealthWatch();
        Application.Run(form);
    }

    /* ---------------- 全局热键 ---------------- */

    static void RegisterHotkeys()
    {
        try
        {
            if (form == null || form.Handle == IntPtr.Zero) return;
            bool a = RegisterHotKey(form.Handle, HOTKEY_TILE, MOD_CONTROL | MOD_ALT, 0x5A); // Ctrl+Alt+Z
            bool b = RegisterHotKey(form.Handle, HOTKEY_SYNC, MOD_CONTROL | MOD_ALT, 0x53); // Ctrl+Alt+S
            bool c = RegisterHotKey(form.Handle, HOTKEY_TRANSLATE, MOD_CONTROL | MOD_ALT, 0x41); // Ctrl+Alt+A
            Log("热键注册 Ctrl+Alt+Z=" + a + "  Ctrl+Alt+S=" + b + "  Ctrl+Alt+A=" + c);
        }
        catch (Exception ex) { Log("热键注册失败：" + ex.Message); }
    }

    static void UnregisterHotkeys()
    {
        try
        {
            if (form == null) return;
            UnregisterHotKey(form.Handle, HOTKEY_TILE);
            UnregisterHotKey(form.Handle, HOTKEY_SYNC);
            UnregisterHotKey(form.Handle, HOTKEY_TRANSLATE);
        }
        catch { }
    }

    static void HandleHotkey(int id)
    {
        try
        {
            if (id == HOTKEY_TILE)
            {
                string r = PostApi("/api/windows/tile");
                string msg = Pick(r, "message", "error");
                Log("热键 Ctrl+Alt+Z 排列窗口 -> " + (r == null ? "请求失败" : msg));
                ShowToast(msg ?? "没有正在运行的环境");
            }
            else if (id == HOTKEY_SYNC)
            {
                string r = PostApi("/api/sync/toggle");
                string msg = Pick(r, "message", "error");
                Log("热键 Ctrl+Alt+S 切换同步 -> " + (r == null ? "请求失败" : msg));
                ShowToast(msg ?? "同步操作失败");
            }
            else if (id == HOTKEY_TRANSLATE)
            {
                // 把「前台窗口的 pid」发给服务端，由它反查属于哪个环境
                int pid = ForegroundPid();
                string r = PostApi("/api/translate/active", "{\"pid\":" + pid + "}");
                string msg = Pick(r, "message", "error");
                Log("热键 Ctrl+Alt+A 翻译 -> " + (r == null ? "请求失败" : msg));
                ShowToast(msg ?? "翻译失败");
            }
        }
        catch (Exception ex) { ShowToast("操作失败：" + ex.Message); }
    }

    /// <summary>从返回的 JSON 里取一个字符串字段（优先用服务端给的提示）</summary>
    static string Pick(string json, string firstKey, string secondKey)
    {
        string v = JsonField(json, firstKey);
        if (v == null) v = JsonField(json, secondKey);
        return v;
    }

    static string JsonField(string json, string key)
    {
        if (string.IsNullOrEmpty(json)) return null;
        System.Text.RegularExpressions.Match m = System.Text.RegularExpressions.Regex.Match(
            json, "\"" + key + "\"\\s*:\\s*\"((?:[^\"\\\\]|\\\\.)*)\"");
        if (!m.Success) return null;
        return System.Text.RegularExpressions.Regex.Unescape(m.Groups[1].Value);
    }

    static string PostApi(string path)
    {
        return PostApi(path, "{}");
    }

    static string PostApi(string path, string json)
    {
        try
        {
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url.TrimEnd('/') + path);
            req.Method = "POST";
            req.ContentType = "application/json";
            req.Timeout = 40000;

            // 带上本机服务令牌，否则会被登录校验拦成「未登录」
            try
            {
                string tokenFile = Path.Combine(baseDir, "data", "service.token");
                if (File.Exists(tokenFile))
                {
                    req.Headers["X-Token"] = File.ReadAllText(tokenFile).Trim();
                }
            }
            catch { }

            byte[] body = System.Text.Encoding.UTF8.GetBytes(json == null ? "{}" : json);
            req.ContentLength = body.Length;
            using (Stream s = req.GetRequestStream()) { s.Write(body, 0, body.Length); }
            using (HttpWebResponse res = (HttpWebResponse)req.GetResponse())
            using (StreamReader sr = new StreamReader(res.GetResponseStream(), System.Text.Encoding.UTF8))
            {
                return sr.ReadToEnd();
            }
        }
        catch (WebException we)
        {
            try
            {
                if (we.Response != null)
                {
                    using (StreamReader sr = new StreamReader(we.Response.GetResponseStream(), System.Text.Encoding.UTF8))
                    {
                        return sr.ReadToEnd();
                    }
                }
            }
            catch { }
            return null;
        }
        catch { return null; }
    }

    /// <summary>右下角浮一条短提示</summary>
    static void ShowToast(string text)
    {
        try
        {
            Form t = new Form();
            t.FormBorderStyle = FormBorderStyle.None;
            t.StartPosition = FormStartPosition.Manual;
            t.ShowInTaskbar = false;
            t.TopMost = true;
            t.BackColor = Color.FromArgb(32, 40, 54);

            Label l = new Label();
            l.Text = text;
            l.ForeColor = Color.FromArgb(230, 236, 245);
            l.Font = new Font("Microsoft YaHei UI", 10f);
            l.AutoSize = true;
            l.Padding = new Padding(16, 9, 16, 9);
            t.Controls.Add(l);
            t.ClientSize = new Size(l.PreferredWidth + 6, l.PreferredHeight + 6);

            Rectangle wa = Screen.PrimaryScreen.WorkingArea;
            t.Location = new Point(wa.Right - t.Width - 28, wa.Bottom - t.Height - 28);
            t.Show();
            t.BringToFront();

            System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer();
            timer.Interval = 1700;
            timer.Tick += delegate { timer.Stop(); try { t.Close(); } catch { } };
            timer.Start();
        }
        catch { }
    }

    static int restarts = 0;

    /// <summary>
    /// 看门狗：后端进程挂了但窗口还开着时，自动把服务拉起来并刷新界面。
    /// 否则会出现「窗口在、服务没了、再双击也只是把这个死窗口调到前面」的僵局。
    /// </summary>
    static void StartHealthWatch()
    {
        System.Windows.Forms.Timer t = new System.Windows.Forms.Timer();
        t.Interval = 5000;
        int healthy = 0;
        t.Tick += delegate
        {
            // 服务健康跑满 3 个心跳就把重启计数清零：
            // 这样「软件内更新」触发的正常重启不会把 3 次额度用光
            if (Ping())
            {
                healthy++;
                if (healthy >= 3) restarts = 0;
                return;
            }
            healthy = 0;
            if (restarts >= 3) return;
            if (node != null && !node.HasExited) return; // 进程还在，可能正在启动
            restarts++;
            Log("服务已退出，自动重启第 " + restarts + " 次");
            StartNode();

            System.Windows.Forms.Timer w = new System.Windows.Forms.Timer();
            w.Interval = 1200;
            w.Tick += delegate
            {
                if (!Ping()) return;
                w.Stop();
                try
                {
                    if (web != null && web.CoreWebView2 != null) web.CoreWebView2.Navigate(url);
                }
                catch { }
            };
            w.Start();
        };
        t.Start();
    }

    static async void Boot()
    {
        try
        {
            if (Environment.GetEnvironmentVariable("PB_FORCE_FALLBACK") == "1")
                throw new Exception("forced fallback (测试用)");

            string dataDir = Path.Combine(baseDir, "data");
            Directory.CreateDirectory(dataDir);

            // 优先用随包分发的运行时（零依赖）；没有才回退到系统安装的 Evergreen
            string localRuntime = Path.Combine(baseDir, "runtime\\webview2");
            string browserFolder = Directory.Exists(localRuntime) ? localRuntime : null;

            CoreWebView2Environment env =
                await CoreWebView2Environment.CreateAsync(browserFolder, Path.Combine(dataDir, "webview"));
            await web.EnsureCoreWebView2Async(env);

            web.CoreWebView2.WebMessageReceived += delegate (object o, CoreWebView2WebMessageReceivedEventArgs e)
            {
                string msg = "";
                try { msg = e.TryGetWebMessageAsString() ?? ""; } catch { }
                HotkeyForm hf2 = form as HotkeyForm;
                if (msg == "win-min") form.WindowState = FormWindowState.Minimized;
                else if (msg == "win-max") { if (hf2 != null) hf2.ToggleMaximize(); }
                else if (msg == "win-close") form.Close();
                else if (hf2 != null)
                {
                    if (msg == "drag") hf2.StartDrag(2);   // HTCAPTION
                    else if (msg.StartsWith("resize-") && form.WindowState == FormWindowState.Normal)
                    {
                        int code = 0;
                        switch (msg)
                        {
                            case "resize-left": code = 10; break;
                            case "resize-right": code = 11; break;
                            case "resize-top": code = 12; break;
                            case "resize-topleft": code = 13; break;
                            case "resize-topright": code = 14; break;
                            case "resize-bottom": code = 15; break;
                            case "resize-bottomleft": code = 16; break;
                            case "resize-bottomright": code = 17; break;
                        }
                        if (code != 0) hf2.StartDrag(code);
                    }
                }
            };

            CoreWebView2Settings s = web.CoreWebView2.Settings;
            s.AreDevToolsEnabled = false;
            s.IsStatusBarEnabled = false;
            s.AreDefaultContextMenusEnabled = false;
            s.IsZoomControlEnabled = false;
            s.IsPasswordAutosaveEnabled = false;
            s.IsGeneralAutofillEnabled = false;

            // 等后端就绪（最多 24 秒）
            for (int i = 0; i < 60; i++)
            {
                if (Ping()) break;
                Thread.Sleep(400);
            }
            web.CoreWebView2.Navigate(url);
        }
        catch (Exception ex)
        {
            Log("WebView2 初始化失败：" + ex.Message);
            // 兜底：用随包的指纹内核开一个无边框窗口当界面（不依赖 WebView2）
            if (!OpenWithKernel())
            {
                DialogResult r = MessageBox.Show(
                    "界面初始化失败：" + ex.Message +
                    "\n\n是否改用系统浏览器打开？",
                    "影匣", MessageBoxButtons.YesNo, MessageBoxIcon.Warning);
                if (r == DialogResult.Yes)
                {
                    try { Process.Start(url); } catch { }
                }
            }
        }
    }

    static Process uiProc;

    /// <summary>用 kernel\chrome.exe 的 --app 模式当界面窗口</summary>
    static bool OpenWithKernel()
    {
        try
        {
            string kernel = Path.Combine(baseDir, "kernel\\chrome.exe");
            if (!File.Exists(kernel)) return false;

            for (int i = 0; i < 60; i++)
            {
                if (Ping()) break;
                Thread.Sleep(400);
            }

            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = kernel;
            psi.Arguments =
                "--app=" + url +
                " --user-data-dir=\"" + Path.Combine(baseDir, "data\\ui") + "\"" +
                " --window-size=1280,820 --no-first-run --no-default-browser-check" +
                " --disable-features=Translate,MediaRouter --no-service-autorun";
            psi.WorkingDirectory = baseDir;
            psi.UseShellExecute = false;

            uiProc = Process.Start(psi);
            if (uiProc == null) return false;

            form.Hide();
            System.Windows.Forms.Timer t = new System.Windows.Forms.Timer();
            t.Interval = 1000;
            t.Tick += delegate
            {
                if (uiProc.HasExited) { t.Stop(); form.Close(); }
            };
            t.Start();
            return true;
        }
        catch (Exception ex)
        {
            Log("内核窗口兜底失败：" + ex.Message);
            return false;
        }
    }

    static void StartNode()
    {
        try
        {
            string dataDir = Path.Combine(baseDir, "data");
            if (!Directory.Exists(dataDir)) Directory.CreateDirectory(dataDir);

            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = Path.Combine(baseDir, "runtime\\node.exe");
            psi.Arguments = "server.js";
            psi.WorkingDirectory = baseDir;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardError = true;
            psi.RedirectStandardOutput = true;
            psi.StandardErrorEncoding = System.Text.Encoding.UTF8;
            psi.StandardOutputEncoding = System.Text.Encoding.UTF8;
            // 让服务知道自己的父进程是谁：启动器被强杀时服务能自己退出，
            // 否则会留下孤儿 node 占着 50325，导致下次启动失败
            psi.EnvironmentVariables["PB_PARENT_PID"] = Process.GetCurrentProcess().Id.ToString();

            node = new Process();
            node.StartInfo = psi;
            node.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e)
            {
                if (e.Data != null) Log(e.Data);
            };
            node.OutputDataReceived += delegate(object s, DataReceivedEventArgs e)
            {
                if (e.Data != null) Log(e.Data);
            };
            node.Start();
            node.BeginErrorReadLine();
            node.BeginOutputReadLine();
        }
        catch (Exception ex)
        {
            MessageBox.Show("启动本地服务失败：" + ex.Message +
                "\n请确认 runtime\\node.exe 存在。", "影匣",
                MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }

    static void Log(string line)
    {
        try
        {
            File.AppendAllText(Path.Combine(baseDir, "data\\server.log"),
                DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss ") + line + Environment.NewLine);
        }
        catch { }
    }

    static bool Ping()
    {
        try
        {
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url + "api/status");
            req.Timeout = 1200;
            req.Method = "GET";
            using (HttpWebResponse res = (HttpWebResponse)req.GetResponse())
            {
                return res.StatusCode == HttpStatusCode.OK;
            }
        }
        catch { return false; }
    }

    static void StopNode()
    {
        if (node == null || node.HasExited) return;
        try
        {
            ProcessStartInfo psi = new ProcessStartInfo("taskkill", "/PID " + node.Id + " /T /F");
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            Process.Start(psi);
            node.WaitForExit(4000);
        }
        catch { }
    }

    [System.Runtime.InteropServices.DllImport("user32.dll", CharSet = System.Runtime.InteropServices.CharSet.Auto)]
    static extern IntPtr FindWindow(string cls, string title);
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    static extern bool SetForegroundWindow(IntPtr h);
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    static extern bool ShowWindow(IntPtr h, int cmd);
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    static extern IntPtr GetForegroundWindow();
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);

    /// <summary>前台窗口的进程号（按 Ctrl+Alt+A 时用来判断是哪个环境的窗口）</summary>
    static int ForegroundPid()
    {
        try
        {
            uint pid;
            GetWindowThreadProcessId(GetForegroundWindow(), out pid);
            return (int)pid;
        }
        catch { return 0; }
    }
}
