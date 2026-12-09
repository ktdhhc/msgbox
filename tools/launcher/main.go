//go:build windows

// msgbox-hub.exe：双击启动 msgbox hub 的小启动器（Windows）。
//
// 放在 msgbox 仓库根目录（和 bin\、src\ 同级）。双击后：
//  1. 找 PATH 上的 node，要求 24 或更新；没有就弹窗给出下载地址。
//  2. hub 已经在跑（hub.json 里的端口和令牌能访问 /api/hosts）：不再起第二个，只打开管理页。
//  3. 没在跑：在后台（无窗口）起 `node bin\msgbox.mjs serve`，等它就绪后打开管理页。
//
// 启动器自己随即退出，hub 留在后台；不设开机自启。停止 hub 见 docs/reference.md「启动与常驻」。
//
// 参数（都可选，给测试和高级用法）：
//
//	--no-ui      不打开管理页
//	--port N     传给 serve 的端口（默认 hub 自己的 47831）
//
// 数据目录与 hub 一致：MSGBOX_DATA_DIR，否则 %USERPROFILE%\.msgbox。
package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

const (
	title        = "msgbox hub"
	minNode      = 24
	nodeDownload = "https://nodejs.org/zh-cn/download"
	readyTimeout = 30 * time.Second

	createNoWindow        = 0x08000000
	createNewProcessGroup = 0x00000200
	detachedProcess       = 0x00000008

	mbOK          = 0x00000000
	mbOKCancel    = 0x00000001
	mbIconError   = 0x00000010
	mbIconWarning = 0x00000030
	mbIconInfo    = 0x00000040
	idOK          = 1
)

var (
	user32      = syscall.NewLazyDLL("user32.dll")
	messageBoxW = user32.NewProc("MessageBoxW")
)

func msgBox(text string, flags uintptr) int {
	t, _ := syscall.UTF16PtrFromString(text)
	c, _ := syscall.UTF16PtrFromString(title)
	r, _, _ := messageBoxW.Call(0, uintptr(unsafe.Pointer(t)), uintptr(unsafe.Pointer(c)), flags)
	return int(r)
}

func fail(text string) {
	msgBox(text, mbOK|mbIconError)
	os.Exit(1)
}

func hidden(cmd *exec.Cmd, flags uint32) {
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: flags}
}

func dataDir() string {
	if d := os.Getenv("MSGBOX_DATA_DIR"); d != "" {
		return d
	}
	home, err := os.UserHomeDir()
	if err != nil {
		home = os.Getenv("USERPROFILE")
	}
	return filepath.Join(home, ".msgbox")
}

// 找 node 并检查主版本号。
func findNode() (string, string) {
	node, err := exec.LookPath("node")
	if err != nil {
		return "", ""
	}
	cmd := exec.Command(node, "-v")
	hidden(cmd, createNoWindow)
	out, err := cmd.Output()
	if err != nil {
		return node, ""
	}
	return node, strings.TrimSpace(string(out))
}

func nodeMajor(v string) int {
	m := regexp.MustCompile(`^v(\d+)\.`).FindStringSubmatch(v)
	if m == nil {
		return 0
	}
	n, _ := strconv.Atoi(m[1])
	return n
}

type hubConn struct {
	Port  int    `json:"port"`
	Token string `json:"token"`
}

// hub 是否在跑：读 hub.json，带令牌访问 /api/hosts，200 即在跑。
// 只看端口不够：别的程序占着端口、或 hub.json 是上次留下的，都不算。
func hubRunning(dir string, port int) bool {
	b, err := os.ReadFile(filepath.Join(dir, "hub.json"))
	if err != nil {
		return false
	}
	var c hubConn
	if json.Unmarshal(b, &c) != nil || c.Port == 0 || c.Token == "" {
		return false
	}
	if port != 0 && c.Port != port {
		return false
	}
	req, _ := http.NewRequest("GET", fmt.Sprintf("http://127.0.0.1:%d/api/hosts", c.Port), nil)
	req.Header.Set("Authorization", "Bearer "+c.Token)
	client := &http.Client{Timeout: 2 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return false
	}
	resp.Body.Close()
	return resp.StatusCode == 200
}

func openUI(node, repo string) {
	cmd := exec.Command(node, filepath.Join(repo, "bin", "msgbox.mjs"), "ui")
	cmd.Dir = repo
	hidden(cmd, createNoWindow)
	_ = cmd.Run()
}

func main() {
	noUI := false
	port := 0
	args := os.Args[1:]
	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "--no-ui":
			noUI = true
		case "--port":
			if i+1 < len(args) {
				port, _ = strconv.Atoi(args[i+1])
				i++
			}
		}
	}

	exe, err := os.Executable()
	if err != nil {
		fail("找不到启动器自己的位置。")
	}
	if real, err := filepath.EvalSymlinks(exe); err == nil {
		exe = real
	}
	repo := filepath.Dir(exe)
	script := filepath.Join(repo, "bin", "msgbox.mjs")
	if _, err := os.Stat(script); err != nil {
		fail("没找到 bin\\msgbox.mjs。\n\n请把 msgbox-hub.exe 放在 msgbox 仓库（或解压出的 msgbox 文件夹）的根目录再双击。\n\n当前位置：" + repo)
	}

	node, ver := findNode()
	if node == "" || nodeMajor(ver) < minNode {
		have := "没找到 Node.js"
		if node != "" {
			have = "当前 Node.js 版本是 " + ver
		}
		if msgBox(have+"。\n\nmsgbox 需要 Node.js 24 或更新版本（安装时勾选加入 PATH）。\n\n点“确定”打开下载页，装好后再双击本程序。", mbOKCancel|mbIconWarning) == idOK {
			c := exec.Command("rundll32.exe", "url.dll,FileProtocolHandler", nodeDownload)
			_ = c.Start()
		}
		os.Exit(1)
	}

	dir := dataDir()
	if hubRunning(dir, port) {
		if !noUI {
			openUI(node, repo)
		}
		return
	}

	// 后台起 hub：无窗口、独立进程组，启动器退出后它照常运行。
	// serve 的运行日志 hub 自己写在数据目录的 logs\ 里；这里只把 stdout/stderr 留一份，方便查启动失败。
	logDir := filepath.Join(dir, "logs")
	_ = os.MkdirAll(logDir, 0o700)
	outPath := filepath.Join(logDir, "launcher-serve.txt")
	out, _ := os.Create(outPath)
	serveArgs := []string{script, "serve"}
	if port != 0 {
		serveArgs = append(serveArgs, "--port", strconv.Itoa(port))
	}
	cmd := exec.Command(node, serveArgs...)
	cmd.Dir = repo
	if out != nil {
		cmd.Stdout = out
		cmd.Stderr = out
	}
	hidden(cmd, createNoWindow|createNewProcessGroup|detachedProcess)
	if err := cmd.Start(); err != nil {
		fail("启动 hub 失败：" + err.Error())
	}
	exited := make(chan error, 1)
	go func() { exited <- cmd.Wait() }()

	deadline := time.Now().Add(readyTimeout)
	for time.Now().Before(deadline) {
		select {
		case <-exited:
			if out != nil {
				out.Close()
			}
			detail, _ := os.ReadFile(outPath)
			fail("hub 启动后马上退出了。常见原因：端口 47831 被别的程序占用，或已有一个 hub 在别处运行。\n\n输出：\n" + strings.TrimSpace(string(detail)) + "\n\n日志目录：" + logDir)
		case <-time.After(300 * time.Millisecond):
		}
		if hubRunning(dir, port) {
			if !noUI {
				openUI(node, repo)
			}
			return
		}
	}
	fail("等了 30 秒 hub 还没就绪。它可能仍在后台启动，稍后可再双击本程序打开管理页。\n\n日志目录：" + logDir)
}
