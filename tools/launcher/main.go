//go:build windows

// msgbox-hub.exe：双击启动 msgbox hub 的小启动器（Windows）。
//
// 放在 msgbox 仓库根目录时用旁边的文件；单独一个 exe 时释放自带的程序文件到
// %USERPROFILE%\.msgbox\app（见 payload.go）。
//
//  1. 找 PATH 上的 node，要求 24 或更新；没有就弹窗给出下载地址。
//  2. hub 已经在跑（hub.json 里的端口和令牌能访问 /api/hosts）：不再起第二个，弹窗问
//     打开管理页还是停止 hub。
//  3. 没在跑：在后台（无窗口）起 `node bin\msgbox.mjs serve`，等它就绪后打开管理页。
//
// 启动器自己随即退出，hub 留在后台；不设开机自启。
//
// 参数（都可选，给测试和高级用法）：
//
//	--no-ui      不打开管理页；hub 已在跑时也不弹窗，直接退出
//	--stop       停止正在跑的 hub（不弹确认；退出码 0 已停止、3 本来没在跑、1 失败）
//	--no-path    单独一个 exe 首次释放时不改用户 PATH（测试用）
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
	defaultPort  = 47831

	createNoWindow        = 0x08000000
	createNewProcessGroup = 0x00000200
	detachedProcess       = 0x00000008

	mbOK           = 0x00000000
	mbOKCancel     = 0x00000001
	mbYesNoCancel  = 0x00000003
	mbIconQuestion = 0x00000020
	mbDefButton1   = 0x00000000
	mbIconError    = 0x00000010
	mbIconWarning  = 0x00000030
	mbIconInfo     = 0x00000040
	idOK           = 1
	idYes          = 6
	idNo           = 7
)

var (
	user32                     = syscall.NewLazyDLL("user32.dll")
	messageBoxW                = user32.NewProc("MessageBoxW")
	iphlpapi                   = syscall.NewLazyDLL("iphlpapi.dll")
	getExtendedTcpTable        = iphlpapi.NewProc("GetExtendedTcpTable")
	kernel32                   = syscall.NewLazyDLL("kernel32.dll")
	queryFullProcessImageNameW = kernel32.NewProc("QueryFullProcessImageNameW")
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
	_, ok := runningHubPort(dir, port)
	return ok
}

func runningHubPort(dir string, port int) (int, bool) {
	b, err := os.ReadFile(filepath.Join(dir, "hub.json"))
	if err != nil {
		return 0, false
	}
	var c hubConn
	if json.Unmarshal(b, &c) != nil || c.Port == 0 || c.Token == "" {
		return 0, false
	}
	if port != 0 && c.Port != port {
		return 0, false
	}
	req, _ := http.NewRequest("GET", fmt.Sprintf("http://127.0.0.1:%d/api/hosts", c.Port), nil)
	req.Header.Set("Authorization", "Bearer "+c.Token)
	client := &http.Client{Timeout: 2 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return 0, false
	}
	resp.Body.Close()
	return c.Port, resp.StatusCode == 200
}

// 找在 127.0.0.1:port 上监听的进程 pid（IPv4 监听表）。
func listenerPid(port int) uint32 {
	const afInet, tcpTableOwnerPidListener = 2, 3
	var size uint32
	getExtendedTcpTable.Call(0, uintptr(unsafe.Pointer(&size)), 0, afInet, tcpTableOwnerPidListener, 0)
	if size == 0 {
		return 0
	}
	buf := make([]byte, size+1024)
	size = uint32(len(buf))
	r, _, _ := getExtendedTcpTable.Call(uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&size)), 0, afInet, tcpTableOwnerPidListener, 0)
	if r != 0 {
		return 0
	}
	n := *(*uint32)(unsafe.Pointer(&buf[0]))
	for i := uint32(0); i < n; i++ {
		// MIB_TCPROW_OWNER_PID：state, localAddr, localPort, remoteAddr, remotePort, owningPid，各 4 字节
		row := (*[6]uint32)(unsafe.Pointer(&buf[4+i*24]))
		p := row[2] & 0xffff
		p = (p>>8)&0xff | (p&0xff)<<8 // 网络字节序
		if int(p) == port {
			return row[5]
		}
	}
	return 0
}

func processImage(h syscall.Handle) string {
	buf := make([]uint16, 1024)
	size := uint32(len(buf))
	r, _, _ := queryFullProcessImageNameW.Call(uintptr(h), 0, uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&size)))
	if r == 0 {
		return ""
	}
	return syscall.UTF16ToString(buf[:size])
}

// 停掉 hub：找监听 hub 端口（--port，否则 hub.json 里的端口，否则 47831）的进程，
// 确认是 node.exe 再结束它（Codex 桥看到 hub 没了会自己退出）。没有进程在监听算“本来就没在跑”。
func stopHub(dir string, port int) (bool, error) {
	p := port
	if p == 0 {
		if b, err := os.ReadFile(filepath.Join(dir, "hub.json")); err == nil {
			var c hubConn
			if json.Unmarshal(b, &c) == nil {
				p = c.Port
			}
		}
	}
	if p == 0 {
		p = defaultPort
	}
	pid := listenerPid(p)
	if pid == 0 {
		return false, nil
	}
	const processTerminate, processQueryLimited = 0x0001, 0x1000
	h, err := syscall.OpenProcess(processTerminate|processQueryLimited, false, pid)
	if err != nil {
		return false, fmt.Errorf("打不开进程 %d：%v", pid, err)
	}
	defer syscall.CloseHandle(h)
	if img := processImage(h); !strings.EqualFold(filepath.Base(img), "node.exe") {
		return false, fmt.Errorf("端口 %d 上的进程不是 node.exe（%s），没有动它", p, img)
	}
	if err := syscall.TerminateProcess(h, 0); err != nil {
		return false, fmt.Errorf("结束进程 %d 失败：%v", pid, err)
	}
	for i := 0; i < 50; i++ {
		if listenerPid(p) == 0 {
			return true, nil
		}
		time.Sleep(100 * time.Millisecond)
	}
	return false, fmt.Errorf("已结束进程 %d，但端口 %d 仍被占用", pid, p)
}

func openUI(node, repo string) {
	cmd := exec.Command(node, filepath.Join(repo, "bin", "msgbox.mjs"), "ui")
	cmd.Dir = repo
	hidden(cmd, createNoWindow)
	_ = cmd.Run()
}

func main() {
	noUI := false
	stop := false
	port := 0
	args := os.Args[1:]
	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "--no-ui":
			noUI = true
		case "--stop":
			stop = true
		case "--no-path":
			noPath = true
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
	exeDir := filepath.Dir(exe)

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
	if stop {
		// 不弹窗，结果看退出码：0 已停止，3 本来就没在跑，1 失败（失败会弹窗说明）。
		stopped, err := stopHub(dir, port)
		if err != nil {
			fail("停止 hub 失败：" + err.Error())
		}
		if !stopped {
			os.Exit(3)
		}
		return
	}

	// 用 exe 旁边的仓库文件；只有一个 exe 时释放自带的文件（首次或升级）。
	repo := resolveRepo(exeDir, dir, port)
	script := filepath.Join(repo, "bin", "msgbox.mjs")
	if hubRunning(dir, port) {
		if noUI {
			return
		}
		switch msgBox("hub 已经在运行。\n\n是：打开管理页\n否：停止 hub\n取消：什么也不做", mbYesNoCancel|mbIconQuestion|mbDefButton1) {
		case idYes:
			openUI(node, repo)
		case idNo:
			if _, err := stopHub(dir, port); err != nil {
				fail("停止 hub 失败：" + err.Error())
			}
			msgBox("hub 已停止。", mbOK|mbIconInfo)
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
