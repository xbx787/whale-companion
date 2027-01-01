// 卸载旧版小鲸：完整删除旧版程序文件、缓存、快捷方式与注册表项，
// 保留用户个人文档（记忆、人格、会话、附件、头像、配置等）。
// 由 pack-release.ps1 用系统自带 csc.exe 编译为 release\卸载旧版小鲸.exe。
// 支持：--dry-run（只输出计划）、--report <文件>、--install-dir <目录>、--data-root <目录>、--yes。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Windows.Forms;
using Microsoft.Win32;

static class Program
{
    private static readonly string[] KeepDirs = new string[] {
        "memory", "persona", "persona-src", "conversations", "attachments", "avatars",
        "libraries", "inbox", "scheduled", "archive", "claude", "growth", "evolve"
    };
    private static readonly string[] KeepFiles = new string[] {
        "library.json", "workspace.json", "update.json", "onboarding.json",
        "features.json", "voice.json", "phone-api.json"
    };
    private static readonly string[] KeepExtensions = new string[] { ".md", ".txt" };

    [STAThread]
    private static int Main(string[] args)
    {
        bool dryRun = HasFlag(args, "--dry-run");
        bool yes = HasFlag(args, "--yes");
        string reportPath = ValueAfter(args, "--report");
        string installArg = ValueAfter(args, "--install-dir");
        string dataArg = ValueAfter(args, "--data-root");
        StringBuilder log = new StringBuilder();
        List<string> failures = new List<string>();

        string appData = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
        string productRoot = Path.Combine(appData, "小鲸");
        string dataRoot = string.IsNullOrEmpty(dataArg) ? Path.Combine(productRoot, "data") : Path.GetFullPath(dataArg);
        string selfDir = Path.GetFullPath(AppDomain.CurrentDomain.BaseDirectory).TrimEnd('\\');
        List<string> installDirs = FindInstallDirs(installArg, log);
        List<string> targets = new List<string>();
        foreach (string dir in installDirs)
        {
            string full = Path.GetFullPath(dir).TrimEnd('\\');
            if (string.Equals(full, selfDir, StringComparison.OrdinalIgnoreCase) ||
                selfDir.StartsWith(full + "\\", StringComparison.OrdinalIgnoreCase))
            {
                log.AppendLine("[跳过] 不删除卸载工具自身所在目录：" + full);
                continue;
            }
            if (full.StartsWith(dataRoot.TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase) ||
                string.Equals(full, dataRoot.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }
            if (Directory.Exists(full) && !targets.Any(d => string.Equals(d, full, StringComparison.OrdinalIgnoreCase)))
            {
                targets.Add(full);
            }
        }

        log.AppendLine("数据目录：" + dataRoot);
        log.AppendLine("保留的个人文档：memory、persona、conversations、attachments、avatars、libraries、inbox、scheduled、archive、claude、growth、evolve、dsh-home 里的用户配置与技能会话，以及根目录的 library.json / workspace.json / update.json 等设置和 .md/.txt 文档。");
        if (targets.Count == 0) log.AppendLine("旧版安装目录：未自动发现（便携版可用 --install-dir 指定旧版程序目录）。");
        else foreach (string dir in targets) log.AppendLine("将删除旧版安装目录：" + dir);

        List<string> dataDeletes = PlanDataDeletes(dataRoot);
        foreach (string item in dataDeletes) log.AppendLine("将清理数据目录条目：" + item);
        List<string> dshCaches = PlanDshCaches(dataRoot);
        foreach (string item in dshCaches) log.AppendLine("将清理 dsh-home 缓存：" + item);
        List<string> siblingDeletes = PlanSiblingDeletes(productRoot, dataRoot);
        foreach (string item in siblingDeletes) log.AppendLine("将清理应用数据缓存：" + item);
        List<string> shortcuts = PlanShortcuts();
        foreach (string item in shortcuts) log.AppendLine("将删除快捷方式：" + item);
        List<string> regKeys = PlanRegistryKeys();
        foreach (string item in regKeys) log.AppendLine("将删除注册表项：" + item);

        if (dryRun)
        {
            log.AppendLine("DRY-RUN：未删除任何文件或注册表。");
            WriteReport(reportPath, log.ToString());
            return 0;
        }

        if (!yes)
        {
            string message = "将卸载旧版小鲸：\n\n" +
                (targets.Count > 0 ? "删除安装目录：" + string.Join("\n", targets.ToArray()) + "\n\n" : "未自动发现旧版安装目录（便携版请把旧版文件夹路径作为参数传入）。\n\n") +
                "清理旧版缓存、快捷方式和注册表；\n保留个人文档（记忆、人格、会话、附件、头像、设置）。\n\n" +
                "旧版程序会被结束，请先保存好正在编辑的内容。继续吗？";
            DialogResult answer = MessageBox.Show(message, "卸载旧版小鲸", MessageBoxButtons.OKCancel, MessageBoxIcon.Warning);
            if (answer != DialogResult.OK) return 1;
            if (targets.Count == 0)
            {
                using (FolderBrowserDialog dialog = new FolderBrowserDialog())
                {
                    dialog.Description = "选择旧版小鲸的程序目录（便携版解压目录；不选则只清理数据与注册表）";
                    if (dialog.ShowDialog() == DialogResult.OK && !string.IsNullOrEmpty(dialog.SelectedPath))
                    {
                        string picked = Path.GetFullPath(dialog.SelectedPath).TrimEnd('\\');
                        if (string.Equals(picked, selfDir, StringComparison.OrdinalIgnoreCase) || selfDir.StartsWith(picked + "\\", StringComparison.OrdinalIgnoreCase))
                        {
                            MessageBox.Show("不能选择卸载工具自身所在的目录。", "卸载旧版小鲸", MessageBoxButtons.OK, MessageBoxIcon.Information);
                        }
                        else targets.Add(picked);
                    }
                }
            }
        }

        // 1. 结束旧版进程（只结束产品进程名）。
        foreach (Process process in Process.GetProcessesByName("Whale Companion Preview"))
        {
            try { process.Kill(); process.WaitForExit(5000); log.AppendLine("已结束进程：" + process.Id); }
            catch (Exception ex) { failures.Add("结束进程失败：" + ex.Message); }
        }
        System.Threading.Thread.Sleep(500);

        // 2. 旧版安装目录 data 里的个人文档先合并到 %APPDATA%\小鲸\data。
        if (Directory.Exists(dataRoot) == false) Directory.CreateDirectory(dataRoot);
        foreach (string dir in targets)
        {
            string legacyData = Path.Combine(dir, "data");
            if (Directory.Exists(legacyData)) CopyPersonal(legacyData, dataRoot, log);
            if (SafeDeleteDirectory(dir, failures)) log.AppendLine("已删除安装目录：" + dir);
        }

        // 3. 清理数据目录里除个人文档外的全部条目。
        foreach (string item in dataDeletes) DeleteEntry(item, failures, log);
        foreach (string item in dshCaches) DeleteEntry(item, failures, log);
        foreach (string item in siblingDeletes) DeleteEntry(item, failures, log);

        // 4. 快捷方式与注册表。
        foreach (string item in shortcuts)
        {
            try { if (File.Exists(item)) { File.Delete(item); log.AppendLine("已删除快捷方式：" + item); } }
            catch (Exception ex) { failures.Add("删除快捷方式失败：" + item + "：" + ex.Message); }
        }
        foreach (string key in regKeys)
        {
            try { DeleteRegistryKey(key, log); }
            catch (Exception ex) { failures.Add("删除注册表失败：" + key + "：" + ex.Message); }
        }

        log.AppendLine("清理完成。" + (failures.Count == 0 ? "没有失败项。" : "有 " + failures.Count + " 项失败。"));
        foreach (string item in failures) log.AppendLine("失败：" + item);
        WriteReport(reportPath, log.ToString());
        if (string.IsNullOrEmpty(reportPath))
        {
            MessageBox.Show(log.ToString(), "卸载旧版小鲸", MessageBoxButtons.OK, failures.Count == 0 ? MessageBoxIcon.Information : MessageBoxIcon.Warning);
        }
        return failures.Count == 0 ? 0 : 2;
    }

    private static void CopyPersonal(string sourceData, string dataRoot, StringBuilder log)
    {
        foreach (string name in KeepDirs)
        {
            string src = Path.Combine(sourceData, name);
            if (!Directory.Exists(src)) continue;
            try { CopyMissing(src, Path.Combine(dataRoot, name)); log.AppendLine("已保留个人文档：" + name); }
            catch (Exception ex) { log.AppendLine("迁移个人文档失败：" + name + "：" + ex.Message); }
        }
        foreach (string name in KeepFiles)
        {
            string src = Path.Combine(sourceData, name);
            string dst = Path.Combine(dataRoot, name);
            if (!File.Exists(src) || File.Exists(dst)) continue;
            try { File.Copy(src, dst, false); log.AppendLine("已保留个人设置：" + name); }
            catch (Exception ex) { log.AppendLine("迁移个人设置失败：" + name + "：" + ex.Message); }
        }
    }

    private static void CopyMissing(string sourceDir, string targetDir)
    {
        Directory.CreateDirectory(targetDir);
        foreach (string file in Directory.GetFiles(sourceDir))
        {
            string dst = Path.Combine(targetDir, Path.GetFileName(file));
            if (!File.Exists(dst)) File.Copy(file, dst, false);
        }
        foreach (string dir in Directory.GetDirectories(sourceDir))
        {
            FileAttributes attrs = File.GetAttributes(dir);
            if ((attrs & FileAttributes.ReparsePoint) != 0) continue;
            CopyMissing(dir, Path.Combine(targetDir, Path.GetFileName(dir)));
        }
    }

    private static List<string> PlanDataDeletes(string dataRoot)
    {
        List<string> result = new List<string>();
        if (!Directory.Exists(dataRoot)) return result;
        foreach (string dir in Directory.GetDirectories(dataRoot))
        {
            string name = Path.GetFileName(dir);
            if (KeepDirs.Contains(name, StringComparer.OrdinalIgnoreCase)) continue;
            if (string.Equals(name, "dsh-home", StringComparison.OrdinalIgnoreCase)) continue;
            result.Add(dir);
        }
        foreach (string file in Directory.GetFiles(dataRoot))
        {
            string name = Path.GetFileName(file);
            if (KeepFiles.Contains(name, StringComparer.OrdinalIgnoreCase)) continue;
            if (KeepExtensions.Contains(Path.GetExtension(file), StringComparer.OrdinalIgnoreCase)) continue;
            result.Add(file);
        }
        return result;
    }

    private static List<string> PlanDshCaches(string dataRoot)
    {
        List<string> result = new List<string>();
        string home = Path.Combine(dataRoot, "dsh-home");
        foreach (string name in new string[] { "cua-helper", "cache", "logs" })
        {
            string path = Path.Combine(home, name);
            if (Directory.Exists(path)) result.Add(path);
        }
        return result;
    }

    private static List<string> PlanSiblingDeletes(string productRoot, string dataRoot)
    {
        List<string> result = new List<string>();
        if (!Directory.Exists(productRoot)) return result;
        string dataFull = Path.GetFullPath(dataRoot).TrimEnd('\\');
        foreach (string entry in Directory.GetFileSystemEntries(productRoot))
        {
            if (string.Equals(Path.GetFullPath(entry).TrimEnd('\\'), dataFull, StringComparison.OrdinalIgnoreCase)) continue;
            result.Add(entry);
        }
        return result;
    }

    private static List<string> PlanShortcuts()
    {
        List<string> result = new List<string>();
        string desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
        string programs = Environment.GetFolderPath(Environment.SpecialFolder.Programs);
        foreach (string name in new string[] { "小鲸.lnk", "Whale Companion Preview.lnk" })
        {
            string a = Path.Combine(desktop, name);
            if (File.Exists(a)) result.Add(a);
            string b = Path.Combine(programs, name);
            if (File.Exists(b)) result.Add(b);
        }
        if (Directory.Exists(programs))
        {
            foreach (string file in Directory.GetFiles(programs, "*.lnk", SearchOption.AllDirectories))
            {
                string name = Path.GetFileName(file);
                if (name.IndexOf("小鲸", StringComparison.OrdinalIgnoreCase) >= 0 ||
                    name.IndexOf("Whale Companion", StringComparison.OrdinalIgnoreCase) >= 0)
                {
                    if (!result.Contains(file)) result.Add(file);
                }
            }
        }
        return result;
    }

    private static List<string> PlanRegistryKeys()
    {
        List<string> result = new List<string>();
        result.Add(@"HKCU\Software\Classes\AppUserModelId\local.desktop.resident.agent");
        result.Add(@"HKCU\Software\local.desktop.resident.agent");
        try
        {
            using (RegistryKey root = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Uninstall"))
            {
                if (root != null)
                {
                    foreach (string name in root.GetSubKeyNames())
                    {
                        using (RegistryKey key = root.OpenSubKey(name))
                        {
                            if (key == null) continue;
                            string display = Convert.ToString(key.GetValue("DisplayName"));
                            string publisher = Convert.ToString(key.GetValue("Publisher"));
                            string uninstall = Convert.ToString(key.GetValue("UninstallString"));
                            string icon = Convert.ToString(key.GetValue("DisplayIcon"));
                            string all = display + "|" + publisher + "|" + uninstall + "|" + icon;
                            if (all.IndexOf("小鲸", StringComparison.OrdinalIgnoreCase) >= 0 ||
                                all.IndexOf("Whale Companion", StringComparison.OrdinalIgnoreCase) >= 0 ||
                                all.IndexOf("desktop-resident-agent", StringComparison.OrdinalIgnoreCase) >= 0)
                            {
                                result.Add(@"HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\" + name);
                            }
                        }
                    }
                }
            }
        }
        catch { }
        return result;
    }

    private static List<string> FindInstallDirs(string installArg, StringBuilder log)
    {
        List<string> dirs = new List<string>();
        if (!string.IsNullOrEmpty(installArg))
        {
            foreach (string part in installArg.Split(new char[] { ';' }, StringSplitOptions.RemoveEmptyEntries))
            {
                string trimmed = part.Trim().Trim('"');
                if (trimmed.Length > 0) dirs.Add(trimmed);
            }
        }
        try
        {
            using (RegistryKey root = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Uninstall"))
            {
                if (root != null)
                {
                    foreach (string name in root.GetSubKeyNames())
                    {
                        using (RegistryKey key = root.OpenSubKey(name))
                        {
                            if (key == null) continue;
                            string display = Convert.ToString(key.GetValue("DisplayName"));
                            string uninstall = Convert.ToString(key.GetValue("UninstallString"));
                            if (display.IndexOf("小鲸", StringComparison.OrdinalIgnoreCase) < 0 &&
                                display.IndexOf("Whale Companion", StringComparison.OrdinalIgnoreCase) < 0 &&
                                uninstall.IndexOf("Whale Companion", StringComparison.OrdinalIgnoreCase) < 0 &&
                                uninstall.IndexOf("desktop-resident", StringComparison.OrdinalIgnoreCase) < 0) continue;
                            string location = Convert.ToString(key.GetValue("InstallLocation"));
                            if (!string.IsNullOrEmpty(location) && Directory.Exists(location)) dirs.Add(location.Trim('"'));
                            string exePath = ExtractExe(uninstall);
                            if (!string.IsNullOrEmpty(exePath))
                            {
                                string parent = Path.GetDirectoryName(exePath);
                                if (!string.IsNullOrEmpty(parent) && Directory.Exists(parent)) dirs.Add(parent);
                            }
                        }
                    }
                }
            }
        }
        catch { }
        string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        foreach (string name in new string[] { "小鲸", "Whale Companion Preview", "whale-companion" })
        {
            string candidate = Path.Combine(Path.Combine(local, "Programs"), name);
            if (Directory.Exists(candidate)) dirs.Add(candidate);
        }
        return dirs;
    }

    private static string ExtractExe(string command)
    {
        if (string.IsNullOrEmpty(command)) return null;
        string trimmed = command.Trim();
        if (trimmed.StartsWith("\""))
        {
            int end = trimmed.IndexOf('"', 1);
            if (end > 1) return trimmed.Substring(1, end - 1);
        }
        return trimmed;
    }

    private static void DeleteEntry(string path, List<string> failures, StringBuilder log)
    {
        try
        {
            if (Directory.Exists(path))
            {
                if (SafeDeleteDirectory(path, failures)) log.AppendLine("已删除目录：" + path);
            }
            else if (File.Exists(path))
            {
                File.SetAttributes(path, FileAttributes.Normal);
                File.Delete(path);
                log.AppendLine("已删除文件：" + path);
            }
        }
        catch (Exception ex)
        {
            failures.Add("删除失败：" + path + "：" + ex.Message);
        }
    }

    private static bool SafeDeleteDirectory(string path, List<string> failures)
    {
        if (!Directory.Exists(path)) return true;
        bool ok = true;
        try
        {
            foreach (string file in Directory.GetFiles(path))
            {
                try { File.SetAttributes(file, FileAttributes.Normal); File.Delete(file); }
                catch (Exception ex) { failures.Add("删除文件失败：" + file + "：" + ex.Message); ok = false; }
            }
            foreach (string dir in Directory.GetDirectories(path))
            {
                FileAttributes attrs = File.GetAttributes(dir);
                if ((attrs & FileAttributes.ReparsePoint) != 0)
                {
                    try { Directory.Delete(dir, false); }
                    catch (Exception ex) { failures.Add("删除链接失败：" + dir + "：" + ex.Message); ok = false; }
                }
                else
                {
                    if (!SafeDeleteDirectory(dir, failures)) ok = false;
                }
            }
            if (ok)
            {
                try { Directory.Delete(path, false); }
                catch (Exception ex) { failures.Add("删除目录失败：" + path + "：" + ex.Message); ok = false; }
            }
        }
        catch (Exception ex)
        {
            failures.Add("删除目录失败：" + path + "：" + ex.Message);
            ok = false;
        }
        return ok;
    }

    private static void DeleteRegistryKey(string hkcuPath, StringBuilder log)
    {
        string sub = hkcuPath.StartsWith("HKCU\\") ? hkcuPath.Substring(5) : hkcuPath;
        try
        {
            using (RegistryKey key = Registry.CurrentUser.OpenSubKey(sub))
            {
                if (key == null) return;
            }
            Registry.CurrentUser.DeleteSubKeyTree(sub, false);
            log.AppendLine("已删除注册表：" + hkcuPath);
        }
        catch (Exception ex)
        {
            throw new Exception(ex.Message);
        }
    }

    private static bool HasFlag(string[] args, string flag)
    {
        return args.Any(a => string.Equals(a, flag, StringComparison.OrdinalIgnoreCase));
    }

    private static string ValueAfter(string[] args, string flag)
    {
        for (int i = 0; i < args.Length - 1; i++)
        {
            if (string.Equals(args[i], flag, StringComparison.OrdinalIgnoreCase)) return args[i + 1];
        }
        return null;
    }

    private static void WriteReport(string reportPath, string text)
    {
        if (string.IsNullOrEmpty(reportPath)) return;
        try { File.WriteAllText(reportPath, text, new UTF8Encoding(false)); } catch { }
    }
}
