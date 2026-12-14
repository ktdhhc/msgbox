//go:build windows

// 自带程序文件：构建时把仓库文件打成 payload.zip 嵌进 exe（build.sh 生成）。
//
// exe 旁边就有 bin\msgbox.mjs（放在仓库根目录、或解压的压缩包里）时直接用旁边的文件，不释放。
// 否则（只下载了一个 exe）释放到 <数据目录>\app（默认 %USERPROFILE%\.msgbox\app），
// 版本对不上就整目录换新；第一次释放后把 app\bin 加进用户 PATH（tools\add-to-path.ps1，幂等）。
// 不放 AppData：Claude 桌面端这类 MSIX 打包应用读写 AppData 会被重定向。
package main

import (
	"archive/zip"
	"bytes"
	_ "embed"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

//go:embed payload.zip
var payload []byte

//go:embed payload.build
var payloadBuild string

var noPath bool // --no-path

const buildMarker = ".msgbox-build"

func buildID() string { return strings.TrimSpace(payloadBuild) }

func hasRepo(dir string) bool {
	_, err := os.Stat(filepath.Join(dir, "bin", "msgbox.mjs"))
	return err == nil
}

func installedBuild(appDir string) string {
	b, err := os.ReadFile(filepath.Join(appDir, buildMarker))
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

func extractTo(dir string) error {
	zr, err := zip.NewReader(bytes.NewReader(payload), int64(len(payload)))
	if err != nil {
		return err
	}
	root := filepath.Clean(dir) + string(os.PathSeparator)
	for _, f := range zr.File {
		target := filepath.Join(dir, filepath.FromSlash(f.Name))
		if !strings.HasPrefix(target, root) {
			return fmt.Errorf("压缩包里有越界路径：%s", f.Name)
		}
		if f.FileInfo().IsDir() {
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
			continue
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return err
		}
		rc, err := f.Open()
		if err != nil {
			return err
		}
		w, err := os.Create(target)
		if err != nil {
			rc.Close()
			return err
		}
		_, err = io.Copy(w, rc)
		rc.Close()
		if cerr := w.Close(); err == nil {
			err = cerr
		}
		if err != nil {
			return err
		}
	}
	return os.WriteFile(filepath.Join(dir, buildMarker), []byte(buildID()+"\n"), 0o644)
}

// 把 src 的内容覆盖进 dst（换目录失败时的退路：有进程占着 app 目录）。
func overlay(src, dst string) error {
	return filepath.Walk(src, func(p string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(src, p)
		t := filepath.Join(dst, rel)
		if info.IsDir() {
			return os.MkdirAll(t, 0o755)
		}
		b, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		return os.WriteFile(t, b, 0o644)
	})
}

// 释放（或换新）到 appDir：先解到 app.new，再整目录替换，旧文件不残留。
func installApp(appDir string) error {
	next := appDir + ".new"
	_ = os.RemoveAll(next)
	if err := extractTo(next); err != nil {
		os.RemoveAll(next)
		return err
	}
	if _, err := os.Stat(appDir); err == nil {
		old := fmt.Sprintf("%s.old-%d", appDir, time.Now().Unix())
		var rerr error
		for i := 0; i < 25; i++ { // hub 刚停时它拉起的 Codex 桥可能还要一两秒才退出
			if rerr = os.Rename(appDir, old); rerr == nil {
				break
			}
			time.Sleep(200 * time.Millisecond)
		}
		if rerr != nil {
			err := overlay(next, appDir)
			os.RemoveAll(next)
			return err
		}
		defer os.RemoveAll(old)
	}
	return os.Rename(next, appDir)
}

func addToPath(appDir string) {
	script := filepath.Join(appDir, "tools", "add-to-path.ps1")
	cmd := exec.Command("powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script)
	hidden(cmd, createNoWindow)
	_ = cmd.Run()
}

// 决定用哪份程序文件。返回目录；需要释放/升级时处理好（升级前要先停 hub）。
func resolveRepo(exeDir, dir string, port int) string {
	if hasRepo(exeDir) {
		return exeDir
	}
	appDir := filepath.Join(dir, "app")
	have := installedBuild(appDir)
	if have == buildID() && hasRepo(appDir) {
		return appDir
	}
	fresh := have == "" || !hasRepo(appDir)
	if !fresh && hubRunning(dir, port) {
		r := msgBox(fmt.Sprintf("这个 msgbox-hub.exe 是新版本（%s），本机装的是 %s。\n\n升级要先停止正在运行的 hub，升级后自动重新启动。\n\n是：停止 hub 并升级\n否：先不升级，继续用现在的版本", buildID(), have), mbYesNoCancel|mbIconQuestion)
		if r != idYes {
			if r == idNo {
				return appDir
			}
			os.Exit(0)
		}
		if _, err := stopHub(dir, port); err != nil {
			fail("停止 hub 失败，没有升级：" + err.Error())
		}
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		fail("建不了目录 " + dir + "：" + err.Error())
	}
	if err := installApp(appDir); err != nil {
		fail("释放程序文件到 " + appDir + " 失败：" + err.Error())
	}
	if fresh && !noPath {
		addToPath(appDir)
	}
	return appDir
}
