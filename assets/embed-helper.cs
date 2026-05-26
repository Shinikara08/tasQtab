// Win32 window-embedding helper for TasQ Tab.
// Stateless CLI: caller (main.js) stores the original style/parent strings
// returned by `attach` so that `detach` can restore them later.
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

class Helper {
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

    [DllImport("user32.dll")]
    static extern int GetWindowTextLength(IntPtr hWnd);

    [DllImport("user32.dll")]
    static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    static extern bool IsWindow(IntPtr hWnd);

    [DllImport("user32.dll", SetLastError = true)]
    static extern IntPtr SetParent(IntPtr hWndChild, IntPtr hWndNewParent);

    [DllImport("user32.dll")]
    static extern IntPtr GetParent(IntPtr hWnd);

    [DllImport("user32.dll", EntryPoint = "GetWindowLong", SetLastError = true)]
    static extern int GetWindowLong32(IntPtr hWnd, int nIndex);

    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtr", SetLastError = true)]
    static extern IntPtr GetWindowLongPtr64(IntPtr hWnd, int nIndex);

    [DllImport("user32.dll", EntryPoint = "SetWindowLong", SetLastError = true)]
    static extern int SetWindowLong32(IntPtr hWnd, int nIndex, int dwNewLong);

    [DllImport("user32.dll", EntryPoint = "SetWindowLongPtr", SetLastError = true)]
    static extern IntPtr SetWindowLongPtr64(IntPtr hWnd, int nIndex, IntPtr dwNewLong);

    [DllImport("user32.dll")]
    static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

    [DllImport("user32.dll")]
    static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll")]
    static extern bool RedrawWindow(IntPtr hWnd, IntPtr lprcUpdate, IntPtr hrgnUpdate, uint flags);

    [DllImport("user32.dll")]
    static extern bool InvalidateRect(IntPtr hWnd, IntPtr lpRect, bool bErase);

    [DllImport("user32.dll")]
    static extern IntPtr SetFocus(IntPtr hWnd);

    [DllImport("user32.dll")]
    static extern bool BringWindowToTop(IntPtr hWnd);

    [DllImport("user32.dll")]
    static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll")]
    static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

    [DllImport("user32.dll")]
    static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("user32.dll")]
    static extern IntPtr SetActiveWindow(IntPtr hWnd);

    delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    const int GWL_STYLE = -16;
    const long WS_CHILD = 0x40000000L;
    const long WS_POPUP = unchecked((long)0x80000000UL);
    const long WS_CAPTION = 0x00C00000L;
    const long WS_THICKFRAME = 0x00040000L;
    const long WS_SYSMENU = 0x00080000L;
    const long WS_MINIMIZEBOX = 0x00020000L;
    const long WS_MAXIMIZEBOX = 0x00010000L;
    const long WS_CLIPCHILDREN = 0x02000000L;
    const uint SWP_FRAMECHANGED = 0x0020;
    const uint SWP_SHOWWINDOW = 0x0040;
    const uint SWP_NOZORDER = 0x0004;
    const uint SWP_NOMOVE = 0x0002;
    const uint SWP_NOSIZE = 0x0001;
    const uint SWP_NOACTIVATE = 0x0010;
    const uint RDW_INVALIDATE = 0x0001;
    const uint RDW_ERASE = 0x0004;
    const uint RDW_ALLCHILDREN = 0x0080;
    const uint RDW_UPDATENOW = 0x0100;
    const int SW_SHOW = 5;
    const uint WM_ACTIVATE = 0x0006;
    const uint WM_NCACTIVATE = 0x0086;
    const uint WM_SETFOCUS = 0x0007;
    const int WA_ACTIVE = 1;
    const int WA_CLICKACTIVE = 2;

    static IntPtr GetWL(IntPtr h, int idx) {
        return IntPtr.Size == 8 ? GetWindowLongPtr64(h, idx) : new IntPtr(GetWindowLong32(h, idx));
    }
    static void SetWL(IntPtr h, int idx, long val) {
        if (IntPtr.Size == 8) SetWindowLongPtr64(h, idx, new IntPtr(val));
        else SetWindowLong32(h, idx, (int)val);
    }

    static int Main(string[] args) {
        if (args.Length == 0) { Console.Error.WriteLine("usage: embed-helper <command> [args...]"); return 2; }
        try {
            switch (args[0]) {
                case "find": return CmdFind(args);
                case "list": return CmdList(args);
                case "attach": return CmdAttach(args);
                case "move": return CmdMove(args);
                case "focus": return CmdFocus(args);
                case "detach": return CmdDetach(args);
                default:
                    Console.Error.WriteLine("unknown command: " + args[0]);
                    return 2;
            }
        } catch (Exception ex) {
            Console.Error.WriteLine("error: " + ex.Message);
            return 1;
        }
    }

    static int CmdFind(string[] args) {
        if (args.Length < 2) { Console.Error.WriteLine("find <title-substring>"); return 2; }
        var needle = args[1].ToLowerInvariant();
        IntPtr found = IntPtr.Zero;
        string foundTitle = "";
        EnumWindows((h, _) => {
            if (!IsWindowVisible(h)) return true;
            int len = GetWindowTextLength(h);
            if (len == 0) return true;
            var sb = new StringBuilder(len + 2);
            GetWindowText(h, sb, sb.Capacity);
            var title = sb.ToString();
            if (title.ToLowerInvariant().Contains(needle)) {
                found = h;
                foundTitle = title;
                return false;
            }
            return true;
        }, IntPtr.Zero);
        if (found == IntPtr.Zero) { Console.Out.WriteLine("NONE"); return 0; }
        Console.Out.WriteLine(found.ToInt64().ToString() + "\t" + foundTitle);
        return 0;
    }

    static int CmdList(string[] args) {
        var matches = new List<string>();
        EnumWindows((h, _) => {
            if (!IsWindowVisible(h)) return true;
            int len = GetWindowTextLength(h);
            if (len == 0) return true;
            var sb = new StringBuilder(len + 2);
            GetWindowText(h, sb, sb.Capacity);
            matches.Add(h.ToInt64().ToString() + "\t" + sb.ToString());
            return true;
        }, IntPtr.Zero);
        foreach (var m in matches) Console.Out.WriteLine(m);
        return 0;
    }

    static int CmdAttach(string[] args) {
        if (args.Length < 7) { Console.Error.WriteLine("attach <child> <parent> <x> <y> <w> <h>"); return 2; }
        var child = new IntPtr(long.Parse(args[1]));
        var parent = new IntPtr(long.Parse(args[2]));
        int x = int.Parse(args[3]);
        int y = int.Parse(args[4]);
        int w = int.Parse(args[5]);
        int h = int.Parse(args[6]);
        if (!IsWindow(child)) { Console.Error.WriteLine("child window does not exist"); return 1; }
        if (!IsWindow(parent)) { Console.Error.WriteLine("parent window does not exist"); return 1; }

        long origStyle = GetWL(child, GWL_STYLE).ToInt64();
        long origParent = GetParent(child).ToInt64();

        long newStyle = (origStyle | WS_CHILD)
            & ~WS_POPUP & ~WS_CAPTION & ~WS_THICKFRAME
            & ~WS_SYSMENU & ~WS_MINIMIZEBOX & ~WS_MAXIMIZEBOX;

        // Ensure the parent has WS_CLIPCHILDREN so it doesn't overdraw the
        // embed area. Chromium's BrowserWindow doesn't set this by default.
        long parentStyle = GetWL(parent, GWL_STYLE).ToInt64();
        if ((parentStyle & WS_CLIPCHILDREN) == 0) {
            SetWL(parent, GWL_STYLE, parentStyle | WS_CLIPCHILDREN);
            SetWindowPos(parent, IntPtr.Zero, 0, 0, 0, 0,
                SWP_FRAMECHANGED | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
        }

        SetWL(child, GWL_STYLE, newStyle);
        SetParent(child, parent);
        // HWND_TOP = 0. Place the embedded child at the top of its parent's
        // z-order so it draws above any sibling child windows.
        SetWindowPos(child, IntPtr.Zero, x, y, w, h, SWP_FRAMECHANGED | SWP_SHOWWINDOW);
        ShowWindow(child, SW_SHOW);
        // Force the parent to repaint excluding the child rect, and force the
        // child to repaint its content. Some Electron-based child apps stop
        // painting after reparenting until they get an explicit invalidation.
        RedrawWindow(parent, IntPtr.Zero, IntPtr.Zero, RDW_INVALIDATE | RDW_ERASE | RDW_ALLCHILDREN);
        InvalidateRect(child, IntPtr.Zero, true);
        RedrawWindow(child, IntPtr.Zero, IntPtr.Zero, RDW_INVALIDATE | RDW_ERASE | RDW_ALLCHILDREN | RDW_UPDATENOW);

        // Fix the common "first click works then input dies" problem when
        // embedding Electron apps (Hubstaff, etc.). The child's input queue
        // gets disconnected from the parent's once reparented. AttachThreadInput
        // shares the input state so focus / mouse / keyboard route correctly.
        // Then we explicitly hand focus + activation to the child.
        uint pPid; uint cPid;
        uint parentTid = GetWindowThreadProcessId(parent, out pPid);
        uint childTid = GetWindowThreadProcessId(child, out cPid);
        if (parentTid != 0 && childTid != 0 && parentTid != childTid) {
            AttachThreadInput(childTid, parentTid, true);
        }
        BringWindowToTop(child);
        SetActiveWindow(child);
        SetFocus(child);
        SendMessage(child, WM_ACTIVATE, new IntPtr(WA_ACTIVE), IntPtr.Zero);
        SendMessage(child, WM_NCACTIVATE, new IntPtr(1), IntPtr.Zero);
        // Output: origStyle and origParent (caller stores these for detach).
        Console.Out.WriteLine(origStyle.ToString() + "\t" + origParent.ToString());
        return 0;
    }

    static int CmdMove(string[] args) {
        if (args.Length < 6) { Console.Error.WriteLine("move <child> <x> <y> <w> <h>"); return 2; }
        var child = new IntPtr(long.Parse(args[1]));
        int x = int.Parse(args[2]);
        int y = int.Parse(args[3]);
        int w = int.Parse(args[4]);
        int h = int.Parse(args[5]);
        if (!IsWindow(child)) { Console.Error.WriteLine("child window gone"); return 1; }
        SetWindowPos(child, IntPtr.Zero, x, y, w, h, SWP_NOZORDER);
        Console.Out.WriteLine("ok");
        return 0;
    }

    static int CmdFocus(string[] args) {
        if (args.Length < 2) { Console.Error.WriteLine("focus <child>"); return 2; }
        var child = new IntPtr(long.Parse(args[1]));
        if (!IsWindow(child)) { Console.Error.WriteLine("child window gone"); return 1; }
        BringWindowToTop(child);
        SetActiveWindow(child);
        SetFocus(child);
        SendMessage(child, WM_ACTIVATE, new IntPtr(WA_CLICKACTIVE), IntPtr.Zero);
        SendMessage(child, WM_NCACTIVATE, new IntPtr(1), IntPtr.Zero);
        Console.Out.WriteLine("ok");
        return 0;
    }

    static int CmdDetach(string[] args) {
        if (args.Length < 4) { Console.Error.WriteLine("detach <child> <origStyle> <origParent>"); return 2; }
        var child = new IntPtr(long.Parse(args[1]));
        long origStyle = long.Parse(args[2]);
        long origParent = long.Parse(args[3]);
        if (!IsWindow(child)) { Console.Out.WriteLine("ok-gone"); return 0; }
        IntPtr newParent = origParent == 0 ? IntPtr.Zero : new IntPtr(origParent);
        SetParent(child, newParent);
        SetWL(child, GWL_STYLE, origStyle);
        SetWindowPos(child, IntPtr.Zero, 0, 0, 0, 0,
            SWP_FRAMECHANGED | 0x0001 /*NOSIZE*/ | 0x0002 /*NOMOVE*/ | SWP_SHOWWINDOW | SWP_NOZORDER);
        ShowWindow(child, SW_SHOW);
        Console.Out.WriteLine("ok");
        return 0;
    }
}
